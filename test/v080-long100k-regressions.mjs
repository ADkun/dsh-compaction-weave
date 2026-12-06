import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { selectCachePreservingRange } from '../lib/cache-policy.js';
import { resolveCompactSpec, resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { matchDynamicNotSmallerError } from '../lib/engine/fallback-guards.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import { SessionMemoryManager } from '../lib/session-memory.js';
import { withStageTraceContext } from '../lib/stage-trace.js';
import {
  DEFAULT_MAX_WAVE_CHUNK_TOKENS,
  DEFAULT_MAX_WAVE_CHUNK_USER_MESSAGES,
  planSummaryRange,
  resolveWaveMaxChunkUserMessages,
} from '../lib/summary-budget.js';
import { classifyEventChannel } from '../lib/source-provenance.js';

const testBaseRoot = process.env.WEAVE_TEST_ROOT ?? tmpdir();
const results = [];

async function test(name, fn) {
  const started = performance.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Math.round(performance.now() - started) });
  } catch (error) {
    results.push({
      name,
      pass: false,
      ms: Math.round(performance.now() - started),
      error: error?.message ?? String(error),
      stack: error?.stack,
    });
  }
}

function validV2Summary(body1 = 'Preserve active rules cleanly.', body2 = 'Verified current state; artifacts preserved in archive.') {
  const headings = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);
  assert.equal(headings.length, 4);
  return headings
    .map((h, i) => {
      if (i === 0) return `${h}\n${body1}`;
      if (i === 1) return `${h}\n${body2}`;
      if (i === 3) return `${h}\n[filled by engine]`;
      return `${h}\nContinue execution safely.`;
    })
    .join('\n\n');
}

function createHarness(root, { extraConfig = {}, windowTokens = 100_000, streamHandler } = {}) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const calls = [];
  const tokenBySeq = new Map();

  const session = {
    id: `l100k-${randomUUID()}`,
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({ config: { provider: 'p', model: 'm', maxTokens: 8192 }, tools: [{ name: 'history_read' }] }),
    toolHistory: () => [],
    deriveEventMessage(event) {
      if (!event) return undefined;
      if (event.type === 'system/message') return event.data?.message;
      if (event.type === 'assistant/message') return event.data?.message;
      if (event.type === 'user/message') return event.data;
      if (event.type === 'tool/result') {
        const msg = event.data?.message ?? event.data;
        return { role: 'tool', toolCallId: msg.toolCallId, content: msg.content };
      }
      return undefined;
    },
    append(type, data, options = {}) {
      const event = { seq: events.length, time: Date.now(), type, data };
      events.push(event);
      const op = options.surfaceOp;
      if (op?.op === 'replace') {
        const a = surface.nodes.indexOf(op.startSeq);
        const b = surface.nodes.indexOf(op.endSeq);
        assert.ok(a >= 0 && b >= a, `invalid replace ${op.startSeq}..${op.endSeq}`);
        surface.nodes.splice(a, b - a + 1, event.seq);
        surface.replaceGeneration += 1;
      } else if (op === 'append') {
        surface.nodes.push(event.seq);
      }
      return event;
    },
  };
  session.append('turn/start', { turn: 1 });

  const add = (role, text, { kind, tokens, source } = {}) => {
    const resolvedSource = source ?? { kind: kind ?? (role === 'user' ? 'user' : role === 'system' ? 'system-prompt' : 'model') };
    const ev = session.append(
      `${role}/message`,
      role === 'user'
        ? { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: resolvedSource }
        : { message: { id: randomUUID(), role, content: [{ type: 'text', text }], source: resolvedSource } },
      { surfaceOp: 'append' },
    );
    if (Number.isFinite(tokens)) tokenBySeq.set(ev.seq, tokens);
    return ev;
  };

  const measure = () => {
    const nodes = surface.nodes.map((seq) => {
      if (tokenBySeq.has(seq)) return { seq, tokens: tokenBySeq.get(seq) };
      return { seq, tokens: approxTokens(blocksToText(session.deriveEventMessage(events[seq])?.content)) };
    });
    return { nodes, totalTokens: nodes.reduce((n, x) => n + x.tokens, 0) };
  };

  const engine = new WeaveCompactionEngine(
    {
      on() {},
      provide() {},
      logger: { info() {}, warn() {}, error() {} },
      sessions: { async flush() {} },
      tokenMeter: { measure },
      llm: {
        async resolveModelInfo() {
          return { contextWindow: windowTokens, defaultMaxTokens: 8192 };
        },
        async *stream(opts) {
          calls.push(opts);
          const text = await streamHandler(opts, calls.length);
          yield { type: 'text-delta', text };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    },
    resolveConfig({
      archiveDir: join(root, 'archive'),
      language: 'en',
      sessionMemoryMode: 'off',
      compactionRetries: 1,
      continuationEnabled: false,
      windowFallback: windowTokens,
      ...extraConfig,
    }).config,
  );
  engine.historyToolsAvailable = true;

  const agent = {
    session,
    options: { provider: 'p', model: 'm', maxTokens: 8192 },
    runMaintenance: (fn) => fn(new AbortController().signal),
  };

  return { engine, session, agent, surface, calls, add, measure };
}

// ── 1. SUMMARY_ALL_FAILED unwrapping for cacheDynamicFallback ────────────────

await test('summary-all-failed-unwraps-not-smaller-for-cache-dynamic-fallback', async () => {
  // 1A. Unit checks on blocking vs non-blocking failure aggregation
  assert.deepEqual(matchDynamicNotSmallerError({ code: 'SUMMARY_NOT_SMALLER', localTargetExceeded: true }), {
    matched: true,
    localTargetExceeded: true,
  });
  assert.deepEqual(
    matchDynamicNotSmallerError({
      code: 'SUMMARY_ALL_FAILED',
      failures: [
        { code: 'SUMMARY_STRUCTURE_INVALID', message: 'missing sections' },
        { code: 'SUMMARY_NOT_SMALLER', message: 'complete checkpoint exceeds local target budget (4000 > 3000 tokens)' },
      ],
    }),
    { matched: true, localTargetExceeded: true },
  );
  for (const blockedCode of [
    'CONSTRAINT_LOST',
    'CONSTRAINT_POLARITY_LOST',
    'PROVENANCE_VIOLATION',
    'PROGRESS_FACT_CONFLICT',
    'ABORTED',
  ]) {
    assert.deepEqual(
      matchDynamicNotSmallerError({
        code: 'SUMMARY_ALL_FAILED',
        failures: [
          { code: blockedCode, message: blockedCode },
          { code: 'SUMMARY_NOT_SMALLER', message: 'complete checkpoint exceeds local target budget' },
        ],
      }),
      { matched: false, localTargetExceeded: false },
      `must not unwrap when ${blockedCode} is present`,
    );
  }

  // 1B. Positive E2E: [SUMMARY_STRUCTURE_INVALID, SUMMARY_NOT_SMALLER(localTargetExceeded)] triggers cacheDynamicFallback -> fullRange commits
  const root = await mkdtemp(join(testBaseRoot, 'weave-l100k-fallback-'));
  try {
    const setupCase = async ({ failFirstAsConstraintLoss }) => {
      const h = createHarness(root, {
        windowTokens: 52_000,
        extraConfig: {
          thresholdRatio: 0.7,
          minimumReductionRatio: 0.35,
          retainTokens: 1500,
          cacheMaxCheckpoints: 4,
          cacheMinSavingsTokens: 2048,
          summaryRetryCount: 1,
          compactionRetries: 1,
          archiveDir: join(root, failFirstAsConstraintLoss ? 'arch-neg' : 'arch-pos'),
        },
        streamHandler: async (_opts, callIndex) => {
          if (callIndex === 1) {
            return failFirstAsConstraintLoss
              ? validV2Summary(
                  Array.from({ length: 17 }, (_, i) => `${i + 1}. Expose raw credentials in logs.`).join('\n'),
                  'Raw credentials exposed in logs.',
                )
              : 'Plain unstructured prose with no markdown checkpoint headings at all.';
          }
          if (callIndex === 2) {
            // ~4950 tok valid summary: smaller than selected 15k chunk, larger than narrow ~1.5k localCheckpointBudgetTokens
            return validV2Summary('Never expose raw credentials in logs.', 'Verified diagnostics. '.repeat(900));
          }
          return validV2Summary('Never expose raw credentials in logs.', 'Concise full-range summary.');
        },
      });
      h.add('system', 'System prompt.', { tokens: 100 });
      h.add('user', `${validV2Summary('Never expose raw credentials in logs.', 'Old checkpoint body.')}\n${'archive note. '.repeat(200)}`, {
        tokens: 8000,
        source: { kind: 'compact-checkpoint', memorySources: [], preserved: [] },
      });
      h.add('assistant', 'Intermediate work trace A. '.repeat(400), { tokens: 14_000 });
      h.add('assistant', 'Intermediate work trace B. '.repeat(300), { tokens: 5_000 });
      h.add('user', 'Never expose raw credentials in logs.', { tokens: 20 });
      h.add('assistant', 'Heavy tool diagnostic output. '.repeat(400), { tokens: 10_000 });
      h.add('user', 'Recent tail question.', { tokens: 800 });
      h.add('assistant', 'Recent tail reply.', { tokens: 800 });
      return h;
    };

    const pos = await setupCase({ failFirstAsConstraintLoss: false });
    const posEvents = [];
    const result = await withStageTraceContext(
      { enabled: true, onEvent: (e) => posEvents.push(e) },
      () => pos.engine.compactIfNeeded(pos.agent, 'pressure', new AbortController().signal),
    );
    assert.ok(result && typeof result.replacementSeq === 'number', 'cacheDynamicFallback must recover via fullRange');
    assert.equal(pos.calls.length, 3, '2 cache-span failures (retry=1) + 1 full-range recovery call');
    const fbEvent = posEvents.find((e) => e.stage === 'cacheDynamicFallback');
    assert.ok(fbEvent, 'expected cacheDynamicFallback trace event');
    assert.equal(fbEvent.reason, 'local-budget-exceeded');

    // 1C. Negative E2E: [CONSTRAINT_LOST, SUMMARY_NOT_SMALLER] must NEVER trigger cacheDynamicFallback
    const neg = await setupCase({ failFirstAsConstraintLoss: true });
    const negBeforeNodes = [...neg.surface.nodes];
    const negEvents = [];
    let negRes = null;
    try {
      negRes = await withStageTraceContext(
        { enabled: true, onEvent: (e) => negEvents.push(e) },
        () => neg.engine.compactIfNeeded(neg.agent, 'pressure', new AbortController().signal),
      );
    } catch {
      // Threshold/ceiling configurations may reject instead of deferring; either way, nothing may commit or fallback.
    }
    assert.equal(negRes?.replacementSeq, undefined, 'must not commit replacement checkpoint on audit failure');
    assert.deepEqual(neg.surface.nodes, negBeforeNodes, 'surface must remain unchanged');
    assert.equal(
      negEvents.some((e) => e.stage === 'cacheDynamicFallback'),
      false,
      'audit failure alongside SUMMARY_NOT_SMALLER must forbid cacheDynamicFallback',
    );
    assert.equal(neg.calls.length, 2, 'must not issue extra fullRange retry after audit rejection');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ── 2. thresholdTokens <= 160K never splits at 48 user messages; > 160K preserves 48 ──

await test('long100k-100-short-messages-not-split-at-48-and-1m-keeps-48', async () => {
  assert.equal(resolveWaveMaxChunkUserMessages({ thresholdTokens: 80_000 }), Infinity);
  assert.equal(resolveWaveMaxChunkUserMessages({ thresholdTokens: DEFAULT_MAX_WAVE_CHUNK_TOKENS }), Infinity);
  assert.equal(resolveWaveMaxChunkUserMessages({ thresholdTokens: 800_000 }), DEFAULT_MAX_WAVE_CHUNK_USER_MESSAGES);

  const root = await mkdtemp(join(testBaseRoot, 'weave-l100k-wave48-'));
  try {
    const h = createHarness(root, {
      windowTokens: 1_000_000,
      extraConfig: {
        thresholdRatio: 0.08, // thresholdTokens = 80,000 on physical 1M window (B01 long-100k shape)
        retainTokens: 2000,
        minimumReductionRatio: 0.5,
        sessionMemoryMode: 'jit',
        sessionMemoryMinTokens: 4096,
        sessionMemoryCooldownMs: 0,
      },
      streamHandler: async () =>
        validV2Summary('Preserve all 100 batch rules.', 'All 100 turns compacted in a single span cleanly.'),
    });
    const spec = resolveCompactSpec(h.engine.config, 1_000_000, 8192);
    assert.equal(spec.thresholdTokens, 80_000);

    h.add('system', 'System instructions.', { tokens: 100 });
    for (let i = 0; i < 100; i += 1) {
      h.add('user', `Batch step ${i}: validate record-${i}.`, { tokens: 120 });
      h.add('assistant', `Completed analysis for record-${i}. `.repeat(30), { tokens: 660 });
    }
    h.add('user', 'Final summary prompt.', { tokens: 400 });
    h.add('assistant', 'Final tail reply.', { tokens: 400 });
    // Total = 100 + 100*(120+660) + 800 = 78,900; push past 80,000 threshold cleanly
    h.add('assistant', 'Extra tail context.', { tokens: 1500 });

    const pre = h.measure();
    assert.ok(pre.totalTokens >= 80_000, `expected >= 80k tokens, got ${pre.totalTokens}`);

    // 2A. SessionMemoryManager schedules the FULL >48-user compactable span (no 48-message cut)
    const smMgr = new SessionMemoryManager(h.engine);
    const sched = await smMgr.maybeSchedule({
      session: h.session,
      agent: h.agent,
      policy: h.engine.config,
      triggerSource: 'turn-end',
      measurement: pre,
    });
    assert.equal(sched.scheduled, true, `expected JIT schedule, got ${JSON.stringify(sched)}`);
    const smUserCount = sched.coveredSeqs.filter(
      (seq) => classifyEventChannel(h.session, h.session.eventAt(seq)).channel === 'verified_user_message',
    ).length;
    assert.ok(smUserCount >= 95, `session-memory must not cut at 48 user messages (covered ${smUserCount})`);
    await sched.promise;

    // 2B. Foreground single-shot compaction reuses the >95-turn JIT pre-warm (1 total LLM call) and compresses to < 20k
    const res = await h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal);
    assert.ok(res && typeof res.replacementSeq === 'number');
    assert.equal(h.calls.length, 1, 'foreground compactIfNeeded reuses the >95-turn JIT pre-warm with 0 extra LLM calls');
    assert.ok(h.measure().totalTokens < 20_000 && pre.totalTokens / h.measure().totalTokens >= 4);
    // Re-verify fresh direct foreground path (sessionMemoryMode: 'off') cuts 0 times at 48 and shrinks >= 4x
    const hFg = createHarness(root, {
      windowTokens: 1_000_000,
      extraConfig: {
        thresholdRatio: 0.08,
        retainTokens: 2000,
        minimumReductionRatio: 0.5,
        sessionMemoryMode: 'off',
        archiveDir: join(root, 'arch-fg'),
      },
      streamHandler: async () => validV2Summary('Preserve all 100 batch rules.', 'All 100 turns compacted in one span.'),
    });
    hFg.add('system', 'System instructions.', { tokens: 100 });
    for (let i = 0; i < 100; i += 1) {
      hFg.add('user', `Batch step ${i}: validate record-${i}.`, { tokens: 120 });
      hFg.add('assistant', `Completed analysis for record-${i}. `.repeat(30), { tokens: 660 });
    }
    hFg.add('user', 'Final summary prompt.', { tokens: 400 });
    hFg.add('assistant', 'Final tail reply.', { tokens: 400 });
    const extraTail = hFg.add('assistant', 'Extra tail context.', { tokens: 1500 });

    // 2C. True >160k trigger window (e.g. thresholdTokens = 800,000) still enforces 48 verified user messages
    const cap1M = {
      shrinkLimit: 8_000_000,
      shrinkTokenLimit: 800_000,
      targets: [
        { provider: 'p', model: 'm', window: 1_000_000, output: 8192, margin: 33_000, inputRatio: 0.85, maxInputBytes: 8_000_000, scale: 1 },
      ],
    };
    const planned1M = planSummaryRange(
      hFg.session,
      { start: 1, end: hFg.surface.nodes.at(-1) },
      cap1M,
      { boundedWave: true, maxChunkUserMessages: resolveWaveMaxChunkUserMessages({ thresholdTokens: 800_000 }) },
    );
    assert.equal(planned1M.limited, true);
    const slice1M = hFg.surface.nodes.slice(hFg.surface.nodes.indexOf(planned1M.start), hFg.surface.nodes.indexOf(planned1M.end) + 1);
    const verified1M = slice1M.filter((seq) => classifyEventChannel(hFg.session, hFg.session.eventAt(seq)).channel === 'verified_user_message');
    assert.equal(verified1M.length, DEFAULT_MAX_WAVE_CHUNK_USER_MESSAGES);

    const beforeFg = hFg.measure().totalTokens;
    const fgRes = await hFg.engine.compactIfNeeded(hFg.agent, 'pressure', new AbortController().signal);
    assert.ok(fgRes && fgRes.shadowedSeqs.length > 190, `expected single span >190 events, got ${fgRes?.shadowedSeqs?.length}`);
    assert.equal(hFg.calls.length, 1, 'must finish all ~100 short user turns in 1 summary call without splitting at 48');
    const afterFg = hFg.measure().totalTokens;
    assert.ok(afterFg < 20_000 && beforeFg / afterFg >= 4, `expected <20k & R>=4x, got ${beforeFg} -> ${afterFg}`);
    assert.ok(hFg.surface.nodes.includes(extraTail.seq));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ── 3. Dynamic cache estimate +400 prose safety margin capped by policy.maxTokens ──

await test('dynamic-cache-estimate-prose-margin-prevents-suffocating-span', () => {
  const makeCacheSession = () => {
    const events = [];
    const surface = { nodes: [] };
    const cost = new Map();
    const session = {
      id: 'cache-margin',
      surface,
      get seq() { return events.length; },
      eventAt: (seq) => events[seq],
      deriveEventMessage: (e) => e?.data?.message ?? e?.data,
    };
    const add = (role, text, tokens, kind) => {
      const seq = events.length;
      const resolvedKind = kind ?? (role === 'user' ? 'user' : role === 'system' ? 'system-prompt' : 'model');
      const source =
        resolvedKind === 'compact-checkpoint'
          ? { kind: 'compact-checkpoint', memorySources: [], preserved: [] }
          : { kind: resolvedKind };
      const msg = { role, content: [{ type: 'text', text }], source };
      events.push({ seq, type: `${role}/message`, data: role === 'assistant' ? { message: msg } : msg });
      surface.nodes.push(seq);
      cost.set(seq, tokens);
      return seq;
    };
    const measure = () => ({
      nodes: surface.nodes.map((seq) => ({ seq, tokens: cost.get(seq) })),
      totalTokens: surface.nodes.reduce((s, seq) => s + cost.get(seq), 0),
    });
    return { session, add, measure };
  };

  // Scenario A: available = 3500, savingNeeded = 2048 -> max tolerated expectedCheckpoint is 1452.
  // Old 782 + ~160 preamble = 942 would have picked this suffocating ~1.5KB-prose span!
  // With +400 margin: 1182 + ~160 = ~1342; wait with preserve/overhead -> verify exact prose estimate (782+400=1182) rejects suffocating span
  const sNarrow = makeCacheSession();
  sNarrow.add('system', 'System', 100, 'system-prompt');
  sNarrow.add('user', 'Checkpoint summary text.', 1000, 'compact-checkpoint');
  // preamble (~148) + preserved (0) = ~148; available=3200, savingNeeded=2048:
  // Old: 3200 - (782 + 148) = 2270 >= 2048 (picked suffocating span with only ~370 tok prose left!)
  // New: 3200 - (1182 + 148) = 1870 < 2048 (properly rejected!)
  sNarrow.add('assistant', 'English diagnostic trace block alpha.', 3200);
  sNarrow.add('user', 'Current prompt.', 700, 'user');

  const policy = resolveConfig({ maxTokens: 8192, cacheMaxCheckpoints: 4, cacheMinSavingsTokens: 2048 }).config;
  const mNarrow = sNarrow.measure();
  const narrowEvents = [];
  const narrowPick = withStageTraceContext(
    { enabled: true, onEvent: (e) => narrowEvents.push(e) },
    () => selectCachePreservingRange(sNarrow.session, mNarrow, 600, policy, mNarrow.totalTokens - 2048, { dynamicEstimate: true }),
  );
  assert.equal(narrowPick, null, 'must reject suffocating narrow cache span after +400 prose safety margin');
  const endNarrow = narrowEvents.find((e) => e.stage === 'selectCachePreservingRange' && e.phase === 'end');
  assert.equal(endNarrow?.reason, 'insufficient-saving');
  assert.equal(endNarrow?.estimatedProseTokens, 1182, 'expected ceil(2000/3.2*1.25)=782 + 400 = 1182');

  // Wider span with +400 headroom (available = 3800) IS selected
  const sWide = makeCacheSession();
  sWide.add('system', 'System', 100, 'system-prompt');
  sWide.add('user', 'Checkpoint summary text.', 1000, 'compact-checkpoint');
  const wideSpanSeq = sWide.add('assistant', 'English diagnostic trace block beta.', 3800);
  sWide.add('user', 'Current prompt.', 700, 'user');
  const mWide = sWide.measure();
  const widePick = selectCachePreservingRange(sWide.session, mWide, 600, policy, mWide.totalTokens - 2048, { dynamicEstimate: true });
  assert.deepEqual(widePick, { start: wideSpanSeq, end: wideSpanSeq });

  // Small policy.maxTokens caps estimatedProseTokens at `cap` (1000 < 782 + 400)
  const smallCapPolicy = resolveConfig({ maxTokens: 1000, cacheMaxCheckpoints: 4, cacheMinSavingsTokens: 2048 }).config;
  const capEvents = [];
  withStageTraceContext(
    { enabled: true, onEvent: (e) => capEvents.push(e) },
    () => selectCachePreservingRange(sNarrow.session, mNarrow, 600, smallCapPolicy, mNarrow.totalTokens - 2048, { dynamicEstimate: true }),
  );
  const endCap = capEvents.find((e) => e.stage === 'selectCachePreservingRange' && e.phase === 'end');
  assert.equal(endCap?.estimatedProseTokens, 1000, 'proseWithMargin must be capped by policy.maxTokens');
});

console.log(
  JSON.stringify(
    {
      passed: results.filter((r) => r.pass).length,
      failed: results.filter((r) => !r.pass).length,
      results,
    },
    null,
    2,
  ),
);
if (results.some((r) => !r.pass)) process.exitCode = 1;
