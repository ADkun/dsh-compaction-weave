import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveCompactSpec, resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import {
  estimateStage1Sweep,
  planMicrocompact,
  resolvePressureMicrocompactKeepRecentTools,
} from '../lib/microcompact.js';
import { MAX_MASK_STAGE_REFS, planObservationMask, resolveStage1Watermarks } from '../lib/observation-mask.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import {
  projectSummaryMessage,
  resolveSummaryProjectionOptions,
  stripUnsignedReasoningBlocks,
} from '../lib/reference-input.js';
import { buildSummarizationInput } from '../lib/region.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import { withStageTraceContext } from '../lib/stage-trace.js';
import { measureSummaryRange, planSummaryRange } from '../lib/summary-budget.js';

const TEST_BASE = process.env.WEAVE_TEST_ROOT ?? tmpdir();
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

function makeV2Summary(extra = 'Maintain strict accuracy.') {
  const headings = buildCompactionInstruction('en')
    .split('\n')
    .filter((l) => /^## [1-4]\./.test(l));
  assert.equal(headings.length, 4);
  return headings
    .map((h, i) => `${h}\n${i === 3 ? '[filled by engine]' : i === 0 ? extra : `## ${EN_V2_SECTION_TITLES[i]} OK.`}`)
    .join('\n\n');
}

async function createHarness({
  extraConfig = {},
  windowTokens = 100000,
  thresholdRatio = 0.8,
  streamHandler = null,
  measureOverride = null,
} = {}) {
  const root = await mkdtemp(join(TEST_BASE, 'weave-v080-b1-'));
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const calls = [];
  const session = {
    id: `sess-b1-${randomUUID()}`,
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({
      config: { provider: 'p', model: 'm', maxTokens: 4096 },
      tools: [{ name: 'history_read' }],
    }),
    toolHistory: () => [],
    deriveEventMessage(event) {
      if (!event) return undefined;
      if (event.type === 'system/message' || event.type === 'assistant/message') return event.data?.message;
      if (event.type === 'user/message') return { role: 'user', content: event.data.content, source: event.data.source };
      if (event.type === 'tool/result') {
        const msg = event.data?.message ?? event.data;
        return {
          role: 'tool',
          toolCallId: msg.toolCallId,
          content: msg.content,
          ...(msg.isError ? { isError: true } : {}),
        };
      }
      return undefined;
    },
    append(type, data, options = {}) {
      const ev = {
        seq: events.length,
        time: Date.now(),
        type,
        data,
        ...(Array.isArray(options.sourceEventSeqs) ? { sourceEventSeqs: [...options.sourceEventSeqs] } : {}),
      };
      events.push(ev);
      if (options.surfaceOp?.op === 'replace') {
        const s = surface.nodes.indexOf(options.surfaceOp.startSeq);
        const e = surface.nodes.indexOf(options.surfaceOp.endSeq);
        assert.ok(s >= 0 && e >= s, 'invalid surfaceOp replace');
        surface.nodes.splice(s, e - s + 1, ev.seq);
        surface.replaceGeneration += 1;
      } else if (options.surfaceOp === 'append') {
        surface.nodes.push(ev.seq);
        surface.contentGeneration += 1;
      }
      return ev;
    },
  };

  const defaultMeasure = () => {
    const nodes = surface.nodes.map((seq) => ({
      seq,
      tokens: approxTokens(blocksToText(session.deriveEventMessage(events[seq])?.content)),
    }));
    return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
  };
  const measure = measureOverride ? () => measureOverride({ session, surface, events, defaultMeasure }) : defaultMeasure;

  const engine = new WeaveCompactionEngine(
    {
      on() {},
      logger: { info() {}, warn() {}, error() {} },
      sessions: { async flush() {} },
      tokenMeter: { measure },
      llm: {
        resolveModelInfo: async () => ({ contextWindow: windowTokens, defaultMaxTokens: 4096 }),
        async *stream(opts) {
          calls.push(opts);
          const out =
            typeof streamHandler === 'function' ? await streamHandler(opts, calls.length) : makeV2Summary();
          yield { type: 'text-delta', text: out };
          yield { type: 'usage', usage: { inputTokens: 800, outputTokens: 150, totalTokens: 950 } };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    },
    resolveConfig({
      archiveDir: join(root, 'archive'),
      thresholdRatio,
      retainRatio: 0.1,
      headroomTokens: 0,
      summaryRetryCount: 0,
      microcompactKeepRecentTools: 4,
      observationMaskThresholdChars: 2000,
      microcompactThresholdChars: 2000,
      ...extraConfig,
    }).config,
  );
  engine.historyToolsAvailable = true;

  const agent = {
    session,
    options: { provider: 'p', model: 'm', maxTokens: 4096 },
    runMaintenance: async (fn) => fn(new AbortController().signal),
  };

  const addSystem = (text) =>
    session.append('system/message', { message: { id: randomUUID(), role: 'system', content: [{ type: 'text', text }] } }, { surfaceOp: 'append' });
  const addUser = (text) =>
    session.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  const addToolPair = (name, argsObj, outputText, sourceEventSeqs) => {
    const callId = `tc-${randomUUID().slice(0, 8)}`;
    const call = session.append(
      'assistant/message',
      { message: { id: randomUUID(), role: 'assistant', content: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(argsObj) }] } },
      { surfaceOp: 'append' },
    );
    const res = session.append(
      'tool/result',
      { message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: outputText }] } },
      { surfaceOp: 'append', ...(sourceEventSeqs ? { sourceEventSeqs } : {}) },
    );
    return { call, res };
  };
  const addAssistantText = (text) =>
    session.append('assistant/message', { message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text }] } }, { surfaceOp: 'append' });

  const cleanup = async () => {
    engine.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  };

  return { root, session, events, surface, calls, engine, agent, measure, addSystem, addUser, addToolPair, addAssistantText, cleanup };
}

// ── Test 1: Multi-batch early-exit fix + hysteresis sweep + no-progress guard ──

await test('b1-stage1-full-pool-accounting-hysteresis-sweep-and-no-progress-exit', async () => {
  // 1A. planObservationMask tracks full-pool totalCandidateTokensSaved beyond maxBatchRefs
  const hPool = await createHarness();
  try {
    hPool.addSystem('Sys.');
    hPool.addUser('Rule: validate outputs.');
    for (let i = 0; i < 6; i += 1) {
      hPool.addToolPair('bash', { command: `cat f${i}.log` }, `output-${i} `.repeat(450));
    }
    hPool.addAssistantText('Done.');
    const meas = await hPool.measure();
    const boundedPlan = planObservationMask(hPool.session, meas, 100, {
      compactionId: 'cmp-pool',
      thresholdChars: 2000,
      maxBatchRefs: 2,
    });
    assert.ok(boundedPlan);
    assert.equal(boundedPlan.hasMore, true);
    assert.equal(boundedPlan.targets.length, 2);
    assert.ok(
      boundedPlan.totalCandidateTokensSaved > boundedPlan.totalTokensSaved * 2,
      `expected full pool (${boundedPlan.totalCandidateTokensSaved}) > 2x single batch (${boundedPlan.totalTokensSaved})`,
    );
  } finally {
    await hPool.cleanup();
  }

  // 1B. Sweep where pass 0 microcompact alone only trims ~14% (above 95% ceiling) while full pool crosses lowWatermark (68%)
  // Total threshold = 80,000; exitCeiling = 76,000; lowWatermark = 54,400.
  const hSweep = await createHarness({
    windowTokens: 100000,
    thresholdRatio: 0.8,
  });
  try {
    hSweep.addSystem('Sys.');
    hSweep.addUser('Keep WAL active.');
    // First 2 repeated read_file calls (~4.5k each) -> microcompact saves ~4.5k (below exitCeiling gap);
    // remaining 12 bash steps push live total into [80,000, 95,904) and allow full Stage-1 sweep <= lowWatermark.
    hSweep.addToolPair('read_file', { path: 'a.js' }, 'A'.repeat(18000));
    hSweep.addToolPair('read_file', { path: 'a.js' }, 'A'.repeat(18000));
    for (let i = 0; i < 12; i += 1) {
      hSweep.addToolPair('bash', { command: `step-${i}`, cwd: `/w/sub-${i}` }, `step ${i} log `.repeat(2400));
    }
    hSweep.addUser('Continue.');
    const m0 = await hSweep.measure();
    const spec = resolveCompactSpec(hSweep.engine.config, 100000, 4096);
    const { lowWatermark, exitCeiling } = resolveStage1Watermarks(spec);
    assert.equal(lowWatermark, Math.floor(spec.thresholdTokens * 0.68));
    assert.equal(exitCeiling, Math.min(spec.thresholdTokens - 1, Math.floor(spec.thresholdTokens * 0.95)));
    assert.ok(m0.totalTokens >= spec.thresholdTokens && m0.totalTokens < spec.messageBudgetTokens);

    hSweep.session.append('turn/start', { turn: 1 });
    const traceEvents = [];
    const res = await withStageTraceContext(
      { enabled: true, onEvent: (ev) => traceEvents.push(ev) },
      () => hSweep.engine.compactIfNeeded(hSweep.agent, 'pressure', new AbortController().signal),
    );
    hSweep.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

    assert.equal(hSweep.calls.length, 0, 'Stage-1 hysteresis sweep must exit with 0 LLM calls');
    assert.equal(res?.stagePath, 's1-mask');
    const afterMeas = await hSweep.measure();
    assert.ok(afterMeas.totalTokens <= lowWatermark, `expected sweep <= lowWatermark (${lowWatermark}), got ${afterMeas.totalTokens}`);
    assert.ok(traceEvents.some((e) => e.stage === 'compactionTelemetry' && e.stagePath === 's1-mask'));
  } finally {
    await hSweep.cleanup();
  }

  // 1C. Candidate exhaustion above lowWatermark yet <= exitCeiling exits cleanly with s1-mask;
  // candidate savings insufficient to reach <= exitCeiling skips Stage-1 and goes straight to Stage-2.
  const hCleanMid = await createHarness({ windowTokens: 100000, thresholdRatio: 0.8 });
  try {
    hCleanMid.addSystem('Sys.');
    hCleanMid.addUser('Rule 1.');
    // Un-maskable prose (~52k) + maskable 23k tool + retained tail (~12.8k > 10% retainTokens ~8.8k) = ~87.8k -> after mask ~65k (54.4k..76k)
    hCleanMid.addAssistantText('Important analytical prose paragraph. '.repeat(5500));
    hCleanMid.addToolPair('bash', { command: 'build' }, 'X'.repeat(92000));
    hCleanMid.addAssistantText('Tail analytical summary note. '.repeat(1700));
    hCleanMid.addUser('Next.');
    hCleanMid.session.append('turn/start', { turn: 1 });
    const resMid = await hCleanMid.engine.compactIfNeeded(hCleanMid.agent, 'pressure', new AbortController().signal);
    hCleanMid.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    assert.equal(hCleanMid.calls.length, 0);
    assert.equal(resMid?.stagePath, 's1-mask');
    const afterMid = await hCleanMid.measure();
    assert.ok(afterMid.totalTokens > 54400 && afterMid.totalTokens <= 76000);
  } finally {
    await hCleanMid.cleanup();
  }

  const hInsufficient = await createHarness({ windowTokens: 100000, thresholdRatio: 0.8, extraConfig: { continuationEnabled: false } });
  try {
    hInsufficient.addSystem('Sys.');
    hInsufficient.addUser('Rule 1.');
    for (let i = 0; i < 20; i += 1) {
      hInsufficient.addAssistantText('Dense analytical log prose content. '.repeat(450)); // ~4k each = ~80k
    }
    hInsufficient.addToolPair('bash', { command: 'small-build' }, 'Y'.repeat(12000)); // ~3k maskable -> still > exitCeiling 76k
    hInsufficient.addAssistantText('Recent tail note. '.repeat(1800));
    hInsufficient.addUser('Next.');
    hInsufficient.session.append('turn/start', { turn: 1 });
    const resStage2 = await hInsufficient.engine.compactIfNeeded(hInsufficient.agent, 'pressure', new AbortController().signal);
    hInsufficient.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    assert.ok(hInsufficient.calls.length >= 1, 'insufficient Stage-1 candidates (> exitCeiling) must enter Stage-2 LLM compaction');
    assert.ok(resStage2);
  } finally {
    await hInsufficient.cleanup();
  }

  // 1D. No-progress guard breaks immediately without infinite loop when meter does not shrink
  const hNoProg = await createHarness({
    windowTokens: 100000,
    thresholdRatio: 0.8,
    extraConfig: { continuationEnabled: false },
    measureOverride: ({ session, defaultMeasure }) => {
      const m = defaultMeasure();
      return { nodes: m.nodes, totalTokens: Math.max(92000, m.totalTokens) };
    },
  });
  try {
    hNoProg.addSystem('Sys.');
    hNoProg.addUser('Rule.');
    for (let i = 0; i < 6; i += 1) {
      hNoProg.addToolPair('bash', { command: `step-${i}`, cwd: `/dir-${i}` }, 'Z'.repeat(56000));
    }
    hNoProg.addUser('Go.');
    hNoProg.session.append('turn/start', { turn: 1 });
    await hNoProg.engine.compactIfNeeded(hNoProg.agent, 'pressure', new AbortController().signal);
    hNoProg.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    assert.ok(hNoProg.calls.length >= 1, 'no-progress Stage-1 exits loop and falls through to Stage-2');
  } finally {
    await hNoProg.cleanup();
  }
});

// ── Test 2: 3-site Stage-1 planner parity (foreground skip vs background session-memory) ──

await test('b1-stage1-planner-parity-between-foreground-and-session-memory', async () => {
  const h = await createHarness({
    windowTokens: 100000,
    thresholdRatio: 0.8,
    extraConfig: { sessionMemoryEnabled: true, sessionMemoryMode: 'jit' },
  });
  try {
    h.addSystem('Sys.');
    h.addUser('Keep schema strict.');
    // Push live session past high-water (and pressure threshold) via redundant file reads + tool outputs
    h.addToolPair('read_file', { path: 'big.json' }, 'J'.repeat(24000));
    h.addToolPair('read_file', { path: 'big.json' }, 'J'.repeat(24000));
    for (let i = 0; i < 10; i += 1) {
      h.addToolPair('bash', { command: `run-${i}`, cwd: `/repo-${i}` }, 'L'.repeat(28000));
    }
    h.addUser('Finish.');
    const meas = await h.measure();
    const spec = resolveCompactSpec(h.engine.config, 100000, 4096);

    const sweepPreview = estimateStage1Sweep({
      session: h.session,
      measurement: meas,
      retainTokens: spec.retainTokens,
      policy: h.engine.config,
      spec,
      mode: 'pressure',
      previewOnly: true,
    });
    assert.equal(sweepPreview.sufficient, true);

    // Check background SessionMemoryManager skips with `stage1-sufficient` (0 LLM calls)
    const bgTrace = [];
    await withStageTraceContext({ enabled: true, onEvent: (e) => bgTrace.push(e) }, async () => {
      await h.engine.sessionMemory.maybeSchedule({ session: h.session, agent: h.agent, triggerSource: 'agent-idle' });
      await h.engine.sessionMemory?.whenIdle?.();
    });
    assert.equal(h.calls.length, 0);
    assert.ok(
      bgTrace.some((e) => e.stage === 'sessionMemorySchedule' && e.reason === 'stage1-sufficient'),
      `expected sessionMemorySchedule=stage1-sufficient, got ${JSON.stringify(bgTrace)}`,
    );

    // Check foreground pressure compaction agrees (`sessionMemorySkip=stage1-sufficient`, commits Stage-1 with 0 LLM calls)
    const fgTrace = [];
    h.session.append('turn/start', { turn: 1 });
    const res = await withStageTraceContext(
      { enabled: true, onEvent: (e) => fgTrace.push(e) },
      () => h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal),
    );
    h.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    assert.equal(h.calls.length, 0);
    assert.equal(res?.stagePath, 's1-mask');
    assert.ok(
      fgTrace.some((e) => e.stage === 'sessionMemorySkip' && e.reason === 'stage1-sufficient'),
      `expected sessionMemorySkip=stage1-sufficient, got ${JSON.stringify(fgTrace)}`,
    );
  } finally {
    await h.cleanup();
  }
});

// ── Test 3: microcompact cwd isolation & pressure keepRecentTools shrink (4 -> 2) ──

await test('b1-microcompact-cwd-isolation-and-pressure-tail-shrink', async () => {
  const h = await createHarness();
  try {
    h.addSystem('Sys.');
    h.addUser('Inspect two repos and tail.');
    // Different cwd -> must NOT deduplicate!
    const a1 = h.addToolPair('bash', { command: 'git status', cwd: '/repo-a/' }, 'on branch main\n'.repeat(220));
    const b1 = h.addToolPair('bash', { command: 'git status', cwd: '/repo-b' }, 'on branch feature\n'.repeat(220));
    // Same cwd again (normalized slash/trailing slash) -> SHOULD supersede a1!
    const a2 = h.addToolPair('bash', { command: 'git status', cwd: '\\repo-a' }, 'on branch main clean\n'.repeat(160));
    // Push a2 & b1 out of keepRecentTools=2 tail using 2 fresh recent tools
    h.addToolPair('bash', { command: 'pwd', cwd: '/repo-c' }, 'recent 1');
    h.addToolPair('bash', { command: 'date', cwd: '/repo-c' }, 'recent 2');
    h.session.append('turn/start', { turn: 1 });

    const meas = await h.measure();
    assert.equal(resolvePressureMicrocompactKeepRecentTools(resolveConfig({}).config), 2);
    assert.equal(resolvePressureMicrocompactKeepRecentTools(resolveConfig({ microcompactKeepRecentTools: 1 }).config), 1);

    const plan = planMicrocompact(h.session, meas, {
      compactionId: 'cmp-cwd',
      keepRecentTools: resolvePressureMicrocompactKeepRecentTools(h.engine.config),
      thresholdChars: 20000,
      repeatedReadMinChars: 2000,
    });
    assert.ok(plan);
    const seqs = plan.targets.map((t) => t.seq);
    assert.equal(plan.repeatedReadCount, 1);
    assert.equal(plan.maskedToolCount, 0);
    assert.ok(seqs.includes(a1.res.seq), 'older git status in /repo-a must be superseded by later /repo-a git status');
    assert.equal(seqs.includes(b1.res.seq), false, 'git status in /repo-b must NOT be deduped against /repo-a');
    assert.equal(plan.targets.find((t) => t.seq === a1.res.seq)?.nextContent?.[0]?.text.includes('/repo-a'), false);
    assert.match(plan.targets.find((t) => t.seq === a1.res.seq)?.nextContent?.[0]?.text ?? '', /superseded by seq/);

    // Explicit microcompactEnabled: false skips microcompact in estimateStage1Sweep even under pressure
    const sweepOff = estimateStage1Sweep({
      session: h.session,
      measurement: meas,
      retainTokens: 200,
      policy: resolveConfig({ microcompactEnabled: false, observationMaskingEnabled: false }).config,
      spec: resolveCompactSpec(h.engine.config, 100000, 4096),
      mode: 'pressure',
    });
    assert.equal(sweepOff.microPlan, null);
    assert.equal(sweepOff.maskPlan, null);
    assert.equal(sweepOff.hasCandidates, false);
  } finally {
    await h.cleanup();
  }
});

// ── Test 4: Unsigned reasoning projection, signature preservation, role alternation & budget/send parity ──

await test('b1-unsigned-reasoning-projection-signatures-alternation-and-budget-parity', async () => {
  // 4A. resolveSummaryProjectionOptions gating
  assert.equal(resolveSummaryProjectionOptions({ preservePrefixCache: true }).stripUnsignedReasoning, false);
  assert.equal(resolveSummaryProjectionOptions({ preservePrefixCache: false }).stripUnsignedReasoning, true);
  assert.equal(
    resolveSummaryProjectionOptions({ policy: { cachePreservePrefix: false } }).stripUnsignedReasoning,
    true,
  );
  assert.equal(resolveSummaryProjectionOptions({ stripUnsignedReasoning: true }).stripUnsignedReasoning, true);
  assert.equal(
    resolveSummaryProjectionOptions({ preservePrefixCache: true, stripUnsignedReasoning: true }).stripUnsignedReasoning,
    false,
  );

  // 4B. Assistant message with tool-call + unsigned reasoning strips ONLY unsigned reasoning, never mutating source event
  const h = await createHarness();
  try {
    h.addSystem('Sys.');
    const u1 = h.addUser('Analyze logs.');
    const unsignedText = 'huge unsigned chain-of-thought reasoning '.repeat(60);
    const tcAssistant = h.session.append(
      'assistant/message',
      {
        message: {
          id: 'a-tc',
          role: 'assistant',
          content: [
            { type: 'reasoning', text: unsignedText },
            { type: 'thinking', thinking: unsignedText },
            { type: 'thinking', thinking: 'signed thought', thinkingSignature: 'sig-1' },
            { type: 'reasoning', text: 'thought sig', thoughtSignature: 'tsig-2' },
            { type: 'reasoning', text: 'sig field', signature: 's-3' },
            { type: 'reasoning', text: 'enc', encrypted: 'blob-4' },
            { type: 'reasoning', text: 'encC', encryptedContent: 'blob-5' },
            { type: 'reasoning', text: 'enc_c', encrypted_content: 'blob-6' },
            { type: 'thinking', thinking: 'redacted bool', redacted: true },
            { type: 'redacted_thinking', data: 'opaque-7' },
            { type: 'tool-call', id: 'call-9', name: 'bash', arguments: '{"command":"ls"}' },
          ],
        },
      },
      { surfaceOp: 'append' },
    );
    h.session.append(
      'tool/result',
      { message: { role: 'tool', toolCallId: 'call-9', content: [{ type: 'text', text: 'file.txt' }] } },
      { surfaceOp: 'append' },
    );
    // Pure unsigned reasoning assistant message sandwiched between user turns
    h.addUser('What next?');
    const pureUnsigned = h.session.append(
      'assistant/message',
      {
        message: {
          id: 'a-pure-reason',
          role: 'assistant',
          content: [{ type: 'reasoning', text: 'unsigned only reasoning '.repeat(50) }],
        },
      },
      { surfaceOp: 'append' },
    );
    const uEnd = h.addUser('Proceed.');
    const rawSnapshotBefore = JSON.stringify(h.session.snapshotEvents());

    // Non-prefix-cache projection strips unsigned blocks while preserving signatures, tool-call, and role alternation
    const nonCacheInput = buildSummarizationInput(h.session, h.surface.nodes, {
      preservePrefixCache: false,
      policy: h.engine.config,
    });
    assert.equal(JSON.stringify(h.session.snapshotEvents()), rawSnapshotBefore, 'live session events must never mutate');

    const projTc = nonCacheInput.messages.find((m) => m.id === 'a-tc');
    assert.ok(projTc);
    assert.equal(projTc.content.length, 9, '2 unsigned blocks stripped, 8 protected + 1 tool-call preserved');
    assert.ok(projTc.content.some((b) => b.type === 'tool-call' && b.id === 'call-9'));
    assert.ok(projTc.content.some((b) => b.thinkingSignature === 'sig-1'));
    assert.ok(projTc.content.some((b) => b.thoughtSignature === 'tsig-2'));
    assert.ok(projTc.content.some((b) => b.signature === 's-3'));
    assert.ok(projTc.content.some((b) => b.encrypted === 'blob-4'));
    assert.ok(projTc.content.some((b) => b.encryptedContent === 'blob-5'));
    assert.ok(projTc.content.some((b) => b.encrypted_content === 'blob-6'));
    assert.ok(projTc.content.some((b) => b.redacted === true));
    assert.ok(projTc.content.some((b) => b.type === 'redacted_thinking'));

    // Pure unsigned reasoning assistant message becomes placeholder instead of merging consecutive user messages
    const projPure = nonCacheInput.messages.find((m) => m.id === 'a-pure-reason');
    assert.deepEqual(projPure?.content, [{ type: 'text', text: '[reasoning omitted for summary]' }]);
    for (let i = 1; i < nonCacheInput.messages.length; i += 1) {
      assert.equal(
        nonCacheInput.messages[i - 1].role === 'user' && nonCacheInput.messages[i].role === 'user',
        false,
        'role alternation must remain unbroken (no consecutive user messages)',
      );
    }

    // Prefix-cache mode keeps unsigned reasoning intact verbatim
    const cacheInput = buildSummarizationInput(h.session, h.surface.nodes, {
      preservePrefixCache: true,
      policy: h.engine.config,
    });
    const cachedTc = cacheInput.messages.find((m) => m.id === 'a-tc');
    assert.equal(cachedTc.content.length, 11, 'preservePrefixCache: true must preserve every block untouched');

    // Verify selectFittableSpan / planSummaryRange & measureSummaryRange match buildSummarizationInput under preservePrefixCache: false
    const spanSeqs = [u1.seq, tcAssistant.seq, tcAssistant.seq + 1, pureUnsigned.seq - 1, pureUnsigned.seq, uEnd.seq];
    const measured = measureSummaryRange(
      h.session,
      { start: spanSeqs[0], end: spanSeqs.at(-1) },
      { preservePrefixCache: false, policy: h.engine.config },
    );
    const rebuilt = buildSummarizationInput(h.session, spanSeqs, {
      preservePrefixCache: false,
      policy: h.engine.config,
    });
    const serializeProjected = (msgs) =>
      Buffer.byteLength(
        JSON.stringify(
          msgs.map((m) => ({ role: m.role, content: m.content, ...(m.toolCallId === undefined ? {} : { toolCallId: m.toolCallId }) })),
        ),
        'utf8',
      );
    // Exact byte parity between measureSummaryRange projection check (strip happens on the non-system messages) and buildSummarizationInput
    const rebuiltNoSys = rebuilt.messages.filter((m) => m.role !== 'system');
    assert.ok(
      measured.sourceBytes > serializeProjected(rebuiltNoSys),
      'raw sourceBytes should exceed stripped projected request bytes',
    );
    assert.equal(
      projectSummaryMessage(
        h.session,
        h.session.eventAt(tcAssistant.seq),
        h.session.deriveEventMessage(h.session.eventAt(tcAssistant.seq)),
        { stripUnsignedReasoning: true },
      ).content.length,
      9,
    );
    // Parity inside planSummaryRange capacity fit: choose tiny budget that fits stripped (~500 tok) but would reject raw (~1,500+ tok)
    const strippedBytes = serializeProjected(rebuiltNoSys) + 2000;
    const cap = {
      shrinkLimit: Infinity,
      shrinkTokenLimit: Infinity,
      targets: [
        {
          provider: 'p',
          model: 'm',
          window: 32000,
          output: 1024,
          margin: 1000,
          inputRatio: 0.9,
          maxInputBytes: strippedBytes + 8000,
          scale: 1,
        },
      ],
    };
    const planned = planSummaryRange(
      h.session,
      { start: tcAssistant.seq, end: pureUnsigned.seq },
      cap,
      { preservePrefixCache: false, policy: h.engine.config, repairFeedbackHeadroomBytes: 0 },
    );
    assert.equal(planned.limited, false, 'planSummaryRange must see stripped unsigned reasoning identically to buildSummarizationInput');
    assert.equal(stripUnsignedReasoningBlocks({ role: 'user', content: [{ type: 'reasoning', text: 'x' }] }).content.length, 1);
  } finally {
    await h.cleanup();
  }
});

const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
