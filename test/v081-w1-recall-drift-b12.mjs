import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CompactionArchive } from '../lib/history.js';
import { selectCachePreservingRange, estimateOpenTurnCheckpointMargin } from '../lib/cache-policy.js';
import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import {
  decayBpeDriftOnStage2Commit,
  inspectSurfaceReasoningBreakdown,
  recordBpeDriftFromAssistantEvent,
  resetBpeDriftState,
  resolveEffectiveCapacityMeasurement,
} from '../lib/engine/routing-budget.js';
import { estimateHostHeuristicMessage } from '../lib/meter.js';
import { commitObservationMask, planObservationMask } from '../lib/observation-mask.js';
import { estimateStage1Sweep } from '../lib/microcompact.js';
import {
  findOpenTurnSurfaceStartIndex,
  isEventInOpenTurn,
  resolveEventOriginSeq,
  selectCompactableRange,
} from '../lib/region.js';
import { withStageTraceContext } from '../lib/stage-trace.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';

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

function makeV2Summary(extra = 'Retain exact rules and findings.') {
  return EN_V2_SECTION_TITLES.map((title, idx) =>
    `## ${idx + 1}. ${title}\n${idx === 3 ? '[filled by engine]' : idx === 0 ? extra : '(none)'}`,
  ).join('\n\n');
}

function createHarness({
  provider = 'openai',
  model = 'gpt-6.1-sol',
  tools = [{ type: 'function', function: { name: 'history_read', parameters: { type: 'object', properties: { seq: { type: 'number' } } } } }],
  extraConfig = {},
  windowTokens = 100000,
  baselineOverride = null,
  headerSystem = null,
  streamHandler = null,
  includeToolsInHost = true,
  stageTransaction = false,
} = {}) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const listeners = new Map();
  const stagedShadowRuns = [];

  const agent = {
    session: null,
    options: { provider, model },
    inbox: { nextStep: [], nextTurn: [], prepend() {} },
  };

  const session = {
    id: `sess-w1-${randomUUID()}`,
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({
      config: {
        provider: agent.options?.provider ?? provider,
        model: agent.options?.model ?? model,
        maxTokens: 4096,
      },
      ...(includeToolsInHost ? { tools } : {}),
      ...(headerSystem ? { system: headerSystem } : {}),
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
        ...(options.surfaceOp ? { surfaceOp: options.surfaceOp } : {}),
      };
      events.push(ev);
      if (options.surfaceOp === 'append') {
        surface.nodes.push(ev.seq);
      } else if (options.surfaceOp?.op === 'replace') {
        const a = surface.nodes.indexOf(options.surfaceOp.startSeq);
        const b = surface.nodes.indexOf(options.surfaceOp.endSeq);
        assert.ok(a >= 0 && b >= a, `invalid replace bounds ${options.surfaceOp.startSeq}..${options.surfaceOp.endSeq}`);
        surface.nodes.splice(a, b - a + 1, ev.seq);
        surface.replaceGeneration += 1;
      }
      if (type !== 'compaction/prune' && type !== 'compaction/start' && type !== 'compaction/end') {
        surface.contentGeneration += 1;
      }
      for (const fn of listeners.get('session/event') ?? []) {
        fn(session, ev);
      }
      return ev;
    },
  };
  agent.session = session;

  const ctx = {
    provide() {},
    get() {
      return undefined;
    },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    },
    sessions: {
      async flush() {},
    },
    tokenMeter: {
      estimateMessage: (m) => estimateHostHeuristicMessage(m),
      async measure(s) {
        const nodes = (s.surface?.nodes ?? []).map((seq) => {
          const tokens = estimateHostHeuristicMessage(s.deriveEventMessage(s.eventAt(seq)));
          return { seq, tokens, heuristicTokens: tokens };
        });
        const totalTokens = nodes.reduce((sum, n) => sum + n.tokens, 0);
        return {
          nodes,
          totalTokens,
          ...(baselineOverride ? { baseline: typeof baselineOverride === 'function' ? baselineOverride(s, nodes, totalTokens) : baselineOverride } : {}),
        };
      },
    },
    llm: {
      async resolveModelInfo() {
        return { contextWindow: windowTokens, defaultMaxTokens: 8192 };
      },
      async *stream(opts) {
        if (streamHandler) {
          yield* streamHandler(opts);
          return;
        }
        const text = makeV2Summary();
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'usage', usage: { inputTokens: 200, outputTokens: 80 } };
        yield { type: 'finish', finishReason: 'stop' };
      },
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  };

  return async () => {
    const root = await mkdtemp(join(TEST_BASE, 'weave-w1-'));
    const cfg = resolveConfig({
      auto: true,
      archiveDir: join(root, 'archive'),
      ...extraConfig,
    }).config;
    const engine = new WeaveCompactionEngine(ctx, cfg);
    engine.historyToolsAvailable = true;
    engine._agentBySession.set(session, agent);

    if (stageTransaction) {
      engine.transactionAdapter = {
        blocked: new Set(),
        probeSupport: () => ({ ok: true }),
        stage(targetSession, mutator) {
          stagedShadowRuns.push(targetSession.id);
          const shadow = {
            ...targetSession,
            id: `${targetSession.id}-shadow`,
            surface: { nodes: [...targetSession.surface.nodes], replaceGeneration: targetSession.surface.replaceGeneration, contentGeneration: targetSession.surface.contentGeneration },
            eventAt: targetSession.eventAt,
            append(type, data, opts) {
              return { seq: 99999, type, data, ...(opts ?? {}) };
            },
          };
          const res = mutator(shadow);
          return res;
        },
        async commit(eng, targetSession, _record, staged) {
          // Commit onto real session inside transaction commit step
          const summaryEvent = targetSession.append('compaction/summary', { compactionId: 'atomic' });
          const replacement = targetSession.append(
            'user/message',
            staged.replacement?.data ?? { content: [{ type: 'text', text: makeV2Summary() }], source: { kind: 'compact-checkpoint', compactionId: 'atomic' } },
            { surfaceOp: staged.replacement?.surfaceOp },
          );
          const endEvent = targetSession.append('compaction/end', { compactionId: 'atomic', outcome: 'committed' });
          return { summaryEvent, replacement, endEvent };
        },
      };
    }

    const addSystem = (text) =>
      session.append('system/message', { message: { id: randomUUID(), role: 'system', content: [{ type: 'text', text }] } }, { surfaceOp: 'append' });
    const addUser = (text, opts = {}) =>
      session.append('user/message', { content: [{ type: 'text', text }], source: { kind: 'user' }, ...(opts.turn !== undefined ? { turn: opts.turn } : {}) }, { surfaceOp: 'append', ...(opts.sourceEventSeqs ? { sourceEventSeqs: opts.sourceEventSeqs } : {}) });
    const addAssistant = (text, usage = undefined, toolCalls = []) => {
      const content = [
        ...(text ? [{ type: 'text', text }] : []),
        ...toolCalls.map((tc) => ({ type: 'tool-call', callId: tc.callId, toolName: tc.toolName, args: tc.args ?? {} })),
      ];
      return session.append(
        'assistant/message',
        {
          message: {
            id: randomUUID(),
            role: 'assistant',
            source: {
              kind: 'model',
              provider: agent.options?.provider ?? provider,
              model: agent.options?.model ?? model,
            },
            content,
          },
          ...(usage ? { usage } : {}),
        },
        { surfaceOp: 'append' },
      );
    };
    const addToolResult = (toolCallId, toolName, text, args = {}) => {
      session.append('tool/call', { callId: toolCallId, name: toolName, arguments: args });
      return session.append(
        'tool/result',
        { message: { id: randomUUID(), role: 'tool', toolCallId, toolName, content: [{ type: 'text', text }] } },
        { surfaceOp: 'append' },
      );
    };

    return {
      root,
      events,
      surface,
      session,
      agent,
      engine,
      stagedShadowRuns,
      addSystem,
      addUser,
      addAssistant,
      addToolResult,
      emitSessionEvent: (ev) => {
        for (const fn of listeners.get('session/event') ?? []) fn(session, ev);
      },
      cleanup: () => rm(root, { recursive: true, force: true }).catch(() => {}),
    };
  };
}

// ── Test 1: Non-monotonic surface [0, 6, 2, 4, 5] provenance open-turn anchoring & ratio check ──
await test('w1-1-nonmonotonic-provenance-open-turn-anchoring-and-ratio-fallback', async () => {
  const mk = createHarness({ windowTokens: 40000 });
  const h = await mk();
  try {
    h.addSystem('System prompt.'); // seq 0
    const u1 = h.addUser('Prior turn task: keep compatibility.'); // seq 1
    const a1 = h.addAssistant('Done ' + 'x'.repeat(24000)); // seq 2
    // Replace seq 1 out-of-order AFTER a1? First add turn/start(3), u2(4), a2(5)
    h.session.append('turn/start', { turn: 2 }); // seq 3
    const u2 = h.addUser('Current turn user query.'); // seq 4
    const a2 = h.addAssistant('Thinking ' + 'r'.repeat(400), undefined, [{ callId: 'c-recall-1', toolName: 'history_read', args: { seq: 1 } }]); // seq 5
    const tr = h.addToolResult('c-recall-1', 'history_read', 'Recalled old content ' + 'q'.repeat(4000), { seq: 1 }); // seq 6(tool/call), seq 7(tool/result)
    // Now add a non-monotonic replacement at seq 8 for prior seq 1 (surface becomes [0, 8, 2, 4, 5, 7])
    const rep = h.session.append(
      'user/message',
      { content: [{ type: 'text', text: 'Prior turn task trimmed: keep compatibility.' }], source: { kind: 'user' } },
      { surfaceOp: { op: 'replace', startSeq: u1.seq, endSeq: u1.seq }, sourceEventSeqs: [u1.seq] },
    );
    assert.deepEqual(h.surface.nodes, [0, rep.seq, a1.seq, u2.seq, a2.seq, tr.seq]);

    // Origin of replaced node rep (seq 8 > openTurnSeq 3) must trace back to seq 1 < openTurnSeq 3
    assert.equal(resolveEventOriginSeq(h.session, rep.seq), 1);
    assert.equal(isEventInOpenTurn(h.session, rep.seq), false, 'replaced prior-turn node must NOT be treated as open-turn');
    assert.equal(isEventInOpenTurn(h.session, u2.seq), true);
    assert.equal(isEventInOpenTurn(h.session, tr.seq), true);

    const openIdx = findOpenTurnSurfaceStartIndex(h.session, h.surface.nodes, 1);
    assert.equal(openIdx, 3, 'open turn starts at nodes[3] (seq 4), not seq 8');

    // Measure surface; retainTokens=200 alone would cut into open turn, but protectOpenTurn anchors at openIdx=3
    const m = await h.engine._measure(h.session);
    const anchored = selectCompactableRange(h.session, m, 200, {
      protectOpenTurn: true,
      currentTotalTokens: m.totalTokens,
      minimumReductionRatio: 0.2,
      estimatedCheckpointMargin: 1200,
    });
    assert.deepEqual(anchored, { start: rep.seq, end: a1.seq }, 'must anchor end before open turn and leave open-turn recall intact');

    // If minimumReductionRatio cannot be satisfied by pre-turn span alone (e.g. 0.90), fall back to retainTokens
    const fallback = selectCompactableRange(h.session, m, 200, {
      protectOpenTurn: true,
      currentTotalTokens: m.totalTokens,
      minimumReductionRatio: 0.9,
      estimatedCheckpointMargin: 1200,
    });
    assert.ok(fallback && fallback.end !== a1.seq, 'insufficient pre-turn reduction must fall back smoothly to retainTokens');
  } finally {
    await h.cleanup();
  }
});

// ── Test 2: Single-turn 30-step heavy loop (B05/B06) must NOT block compaction ──
await test('w1-2-single-turn-30-step-loop-falls-back-smoothly', async () => {
  const mk = createHarness({ windowTokens: 40000 });
  const h = await mk();
  try {
    h.addSystem('Sys.');
    h.session.append('turn/start', { turn: 1 });
    h.addUser('Solve this complex bug in one turn.');
    for (let step = 0; step < 30; step += 1) {
      const cid = `call-${step}`;
      h.addAssistant(`Step ${step}`, undefined, [{ callId: cid, toolName: 'read_file', args: { path: `src/f${step}.js` } }]);
      h.addToolResult(cid, 'read_file', `Content ${step}: ` + 'a'.repeat(1600), { path: `src/f${step}.js` });
    }
    const m = await h.engine._measure(h.session);
    const range = selectCompactableRange(h.session, m, 2000, {
      protectOpenTurn: true,
      currentTotalTokens: m.totalTokens,
      minimumReductionRatio: 0.2,
      estimatedCheckpointMargin: 1500,
    });
    assert.ok(range, '30-step single open turn must still produce a valid compaction range');
    const endIdx = h.surface.nodes.indexOf(range.end);
    assert.ok(endIdx > 2 && endIdx < h.surface.nodes.length - 1, 'must compact older steps of the single turn cleanly');
  } finally {
    await h.cleanup();
  }
});

// ── Test 3: Stage-1 estimateStage1Sweep Pass-1 protect & Pass-2 92% hard-wall oldest-first recall release ──
await test('w1-3-stage1-sweep-recall-protection-and-92pct-hard-wall-release', async () => {
  const mk = createHarness({
    extraConfig: {
      microcompactThresholdChars: 500,
      observationMaskThresholdChars: 500,
      microcompactKeepRecentTools: 0,
    },
  });
  const h = await mk();
  try {
    h.addSystem('Sys.');
    h.addUser('Prior turn');
    h.addAssistant('Prior reply');
    h.session.append('turn/start', { turn: 2 });
    h.addUser('Check archived facts');
    h.addAssistant('Searching...', undefined, [{ callId: 'rc-1', toolName: 'history_search', args: { query: 'alpha' } }]);
    const rOld = h.addToolResult('rc-1', 'history_search', 'OLD RECALL RESULT ' + 'b'.repeat(2400), { query: 'alpha' });
    h.addAssistant('Reading...', undefined, [{ callId: 'rc-2', toolName: 'history_read', args: { seq: 1 } }]);
    const rNew = h.addToolResult('rc-2', 'history_read', 'NEW RECALL RESULT ' + 'c'.repeat(2400), { seq: 1 });

    const m = await h.engine._measure(h.session);
    const below92Spec = {
      thresholdTokens: Math.floor(m.totalTokens * 0.9),
      messageBudgetTokens: m.totalTokens * 2, // well below 92%
      retainTokens: 100,
    };
    const pass1 = estimateStage1Sweep({
      session: h.session,
      measurement: m,
      retainTokens: below92Spec.retainTokens,
      policy: h.engine.config,
      spec: below92Spec,
      mode: 'pressure',
      previewOnly: true,
    });
    assert.equal(pass1.hasCandidates, false, 'Pass 1 must skip current-turn recall outputs below 92% wall');

    const hardWallSpec = {
      thresholdTokens: Math.floor(m.totalTokens * 0.8),
      messageBudgetTokens: Math.floor(m.totalTokens / 0.94), // >= 92% of messageBudgetTokens
      retainTokens: 100,
    };
    const pass2 = estimateStage1Sweep({
      session: h.session,
      measurement: m,
      retainTokens: hardWallSpec.retainTokens,
      policy: h.engine.config,
      spec: hardWallSpec,
      mode: 'pressure',
      previewOnly: true,
    });
    assert.equal(pass2.shouldEnter, true, 'shouldEnter must align with 92% hard wall');
    assert.ok(pass2.microPlan?.targets?.length === 1, 'Pass 2 must evict oldest recall while preserving newest');
    assert.equal(pass2.microPlan.targets[0].seq, rOld.seq);
    assert.notEqual(pass2.microPlan.targets[0].seq, rNew.seq);
  } finally {
    await h.cleanup();
  }
});

// ── Test 4: Effective Stage-1 savings scaling vs untouched gross compaction/prune ledger ──
await test('w1-4-stage1-effective-savings-vs-gross-prune-ledger', async () => {
  const mk = createHarness({ windowTokens: 40000 });
  const h = await mk();
  try {
    h.addSystem('Sys.');
    h.session.append('turn/start', { turn: 1 });
    h.addUser('Run inspect.');
    h.addAssistant('Running...', undefined, [{ callId: 't1', toolName: 'read_file', args: { path: 'x.txt' } }]);
    const tr = h.addToolResult('t1', 'read_file', 'DATA '.repeat(2000), { path: 'x.txt' });
    h.addUser('Tail keep.');
    h.addAssistant('Tail ack '.repeat(200));

    const origMsg = h.session.deriveEventMessage(tr);
    const rawGrossTokens = estimateHostHeuristicMessage(origMsg);
    const baseM = await h.engine._measure(h.session);
    const scaledPriced = new Map(baseM.pricedBySeq);
    scaledPriced.set(tr.seq, Math.round(rawGrossTokens * 1.5));
    const effM = {
      ...baseM,
      totalTokens: baseM.totalTokens + Math.round(rawGrossTokens * 0.5),
      pricedBySeq: scaledPriced,
      bpeDriftFactor: 1.5,
      bpeDriftScaledSeqs: new Set([tr.seq]),
    };

    const plan = planObservationMask(h.session, effM, 200, {
      compactionId: 'mask-drift-1',
      thresholdChars: 500,
    });
    assert.ok(plan && plan.targets.length === 1);
    const grossDelta = rawGrossTokens - estimateHostHeuristicMessage({ ...origMsg, content: plan.targets[0].nextContent });
    assert.ok(plan.targets[0].savedTokens > grossDelta, 'effective Stage-1 plan savings must scale with bpeDriftFactor');

    await commitObservationMask({ session: h.session, plan, archive: h.engine.archive });
    const pruneEv = h.events.find((e) => e.type === 'compaction/prune');
    assert.equal(pruneEv.data.shadowedTokenCount, rawGrossTokens, 'disk compaction/prune must stay on gross ledger');
  } finally {
    await h.cleanup();
  }
});

// ── Test 5: session-memory uses effectiveMeasurement & protects open turn ──
await test('w1-5-session-memory-uses-effective-measurement-and-open-turn', async () => {
  const mk = createHarness({ windowTokens: 40000, extraConfig: { sessionMemoryMode: 'jit', sessionMemoryMinTokens: 4096, retainTokens: 200, thresholdRatio: 0.4 } });
  const h = await mk();
  try {
    h.addSystem('Sys.');
    h.addUser('Prior turn');
    h.addAssistant('Work ' + 'w'.repeat(24000));
    h.session.append('turn/start', { turn: 2 });
    h.addUser('Open turn query');
    h.addAssistant('Open reply ' + 'r'.repeat(400));

    // Inject calibrated drift so effective total passes 90% JIT high-water even if gross is slightly below
    h.engine._bpeDriftState.set(h.session, { routeKey: 'openai/gpt-6.1-sol', factor: 1.5, samples: 1, lastAssistantSeq: 999 });
    const raw = await h.engine._measure(h.session);
    const eff = resolveEffectiveCapacityMeasurement(h.engine, h.session, raw, h.agent);
    assert.ok(eff.effectiveTotalTokens > raw.totalTokens);

    const spec = await h.engine._resolveSpec(h.agent, raw, new AbortController().signal);
    const baseOpen = selectCompactableRange(h.session, eff.effectiveMeasurement, spec.retainTokens, {
      alignToCompletedAssistantBoundary: true,
      protectOpenTurn: true,
      currentTotalTokens: eff.effectiveTotalTokens,
      minimumReductionRatio: h.engine.config.minimumReductionRatio,
      estimatedCheckpointMargin: estimateOpenTurnCheckpointMargin(h.engine.config, spec),
    });
    assert.ok(baseOpen && baseOpen.end < 4, 'effectiveMeasurement with protectOpenTurn excludes open turn');

    // Confirm _seqTokens handles scaled pricedBySeq from effectiveMeasurement without throwing
    const seqTok = h.engine.sessionMemory._seqTokens(h.session, eff.effectiveMeasurement, [1, 2]);
    assert.ok(seqTok > raw.pricedBySeq.get(1) + raw.pricedBySeq.get(2));
  } finally {
    await h.cleanup();
  }
});

// ── Test 6: BPE Drift Parity (3-bucket numerator + tool definitions + no system double count) ──
await test('w1-6-bpe-drift-numerator-denominator-parity-no-false-trigger', async () => {
  const bigTools = [{ type: 'function', function: { name: 'giant', description: 'T'.repeat(24000), parameters: { type: 'object' } } }];
  const mk = createHarness({ tools: bigTools, includeToolsInHost: true });
  const h = await mk();
  try {
    const sysText = 'System instruction baseline.';
    const sysEv = h.addSystem(sysText);
    const uEv = h.addUser('User question ' + 'u'.repeat(56000)); // ~14,000 local tokens > 12,000 gate

    const sysTok = estimateHostHeuristicMessage(h.session.deriveEventMessage(sysEv));
    const userTok = estimateHostHeuristicMessage(h.session.deriveEventMessage(uEv));
    const toolTok = estimateHostHeuristicMessage({ role: 'system', content: [{ type: 'text', text: JSON.stringify(bigTools) }] });
    const exactWireTotal = sysTok + userTok + toolTok;

    // Split wire across canonical 3 buckets: inputTokens + cacheReadTokens + cacheWriteTokens
    // Suppose raw denominator omitted tools (~6k tokens), wire / body would look like 1.43x!
    // With tool parity included, rawRatio = 1.00 <= 1.12 -> factor must remain 1.0!
    h.addAssistant('Ok', {
      inputTokens: Math.floor(exactWireTotal * 0.2),
      cacheReadTokens: Math.floor(exactWireTotal * 0.7),
      cacheWriteTokens: exactWireTotal - Math.floor(exactWireTotal * 0.2) - Math.floor(exactWireTotal * 0.7),
      outputTokens: 20,
    });

    const raw = await h.engine._measure(h.session);
    const cap = resolveEffectiveCapacityMeasurement(h.engine, h.session, raw, h.agent);
    assert.equal(cap.bpeDriftFactor, 1.0, 'canonical 3-bucket + tool def parity must produce zero false drift');
    assert.equal(cap.effectiveCapacityMode, 'gross');
  } finally {
    await h.cleanup();
  }
});

// ── Test 7: BPE Drift Deadzone, EMA Clamp [1.0, 1.65], Reset, Route Switch, & Trace Whitelist ──
await test('w1-7-bpe-drift-deadzone-ema-clamp-reset-route-switch-and-trace', async () => {
  const mk = createHarness({ provider: 'openai', model: 'm1', includeToolsInHost: false });
  const h = await mk();
  try {
    h.addSystem('Sys');
    const u = h.addUser('d'.repeat(60000)); // ~15,000 tok
    const uTok = estimateHostHeuristicMessage(h.session.deriveEventMessage(u));

    // 1.10x within 1.12 deadzone -> no trigger
    h.addAssistant('a1', { inputTokens: Math.round((uTok + 5) * 1.10), outputTokens: 10 });
    assert.equal((await h.engine._measure(h.session)).totalTokens > 0, true);
    let cap = resolveEffectiveCapacityMeasurement(h.engine, h.session, await h.engine._measure(h.session), h.agent);
    assert.equal(cap.bpeDriftFactor, 1.0);

    // Huge 2.5x drift -> clamped to target 1.65, EMA: 1.0 * 0.6 + 1.65 * 0.4 = 1.26
    h.addAssistant('a2', { inputTokens: Math.round((uTok + 20) * 2.5), outputTokens: 10 });
    const traceEvents = [];
    cap = withStageTraceContext(
      { enabled: true, memoryOnly: true, onEvent: (rec) => traceEvents.push(rec) },
      () => resolveEffectiveCapacityMeasurement(h.engine, h.session, { nodes: h.surface.nodes.map((seq) => ({ seq, tokens: estimateHostHeuristicMessage(h.session.deriveEventMessage(h.session.eventAt(seq))) })), totalTokens: 15020, pricedBySeq: new Map(h.surface.nodes.map((seq) => [seq, estimateHostHeuristicMessage(h.session.deriveEventMessage(h.session.eventAt(seq)))])) }, h.agent),
    );
    assert.ok(Math.abs(cap.bpeDriftFactor - 1.26) < 0.01, `expected EMA ~1.26, got ${cap.bpeDriftFactor}`);
    assert.ok(cap.bpeDriftAddedTokens > 0);
    assert.equal(cap.effectiveCapacityMode, 'bpe-drift-calibrated');
    assert.equal(cap.measurement.totalTokens, 15020, 'raw measurement.totalTokens must stay untouched');
    const effTrace = traceEvents.find((e) => e.stage === 'effectiveCapacity' && e.phase === 'point');
    assert.ok(effTrace && typeof effTrace.bpeDriftFactor === 'number' && typeof effTrace.bpeDriftAddedTokens === 'number');

    // Route change resets factor to 1.0
    h.agent.options.model = 'm2';
    const switchedCap = resolveEffectiveCapacityMeasurement(h.engine, h.session, cap.measurement, h.agent);
    assert.equal(switchedCap.bpeDriftFactor, 1.0, 'route switch must reset BPE drift factor to 1.0');

    // Re-trigger drift then verify session/reset & session/restored reset
    h.agent.options.model = 'm1';
    h.addAssistant('a3', { inputTokens: Math.round((uTok + 40) * 2.0), outputTokens: 10 });
    assert.ok(resolveEffectiveCapacityMeasurement(h.engine, h.session, cap.measurement, h.agent).bpeDriftFactor > 1.0);
    h.emitSessionEvent({ seq: 999, type: 'session/reset', data: {} });
    assert.equal(resolveEffectiveCapacityMeasurement(h.engine, h.session, cap.measurement, h.agent).bpeDriftFactor, 1.0);

    h.addAssistant('a4', { inputTokens: Math.round((uTok + 60) * 2.0), outputTokens: 10 });
    assert.ok(resolveEffectiveCapacityMeasurement(h.engine, h.session, cap.measurement, h.agent).bpeDriftFactor > 1.0);
    h.emitSessionEvent({ seq: 1000, type: 'session/restored', data: {} });
    assert.equal(resolveEffectiveCapacityMeasurement(h.engine, h.session, cap.measurement, h.agent).bpeDriftFactor, 1.0);
  } finally {
    await h.cleanup();
  }
});

// ── Test 8: baseline.kind === 'usage' scales ONLY seq > coveredThroughSeq; surfaceOp!='append' blocks measure supplement ──
await test('w1-8-usage-baseline-prefix-not-double-scaled-and-non-append-blocks-supplement', async () => {
  const mk = createHarness({ provider: 'openai', model: 'gpt-6.1-sol', includeToolsInHost: false });
  const h = await mk();
  try {
    h.addSystem('Sys'); // 0
    const u1 = h.addUser('p'.repeat(60000)); // 1
    const a1 = h.addAssistant('a1', { inputTokens: 15000, outputTokens: 10 }); // 2
    // Bypass live event listener via direct state seed to simulate drift factor 1.5
    h.engine._bpeDriftState.set(h.session, { routeKey: 'openai/gpt-6.1-sol', factor: 1.5, samples: 1, lastAssistantSeq: a1.seq });

    const u2 = h.addUser('n'.repeat(4000)); // 3 (~1000 tok uncalibrated)
    const raw = await h.engine._measure(h.session);
    const u1Cost = raw.pricedBySeq.get(u1.seq);
    const u2Cost = raw.pricedBySeq.get(u2.seq);
    const withUsageBaseline = {
      ...raw,
      nodes: h.surface.nodes.map((seq) => ({ seq, tokens: raw.pricedBySeq.get(seq) })),
      pricedNodes: h.surface.nodes.map((seq) => ({ seq, tokens: raw.pricedBySeq.get(seq) })),
      baseline: { kind: 'usage', tokens: 15000, coveredThroughSeq: a1.seq },
    };
    const eff = resolveEffectiveCapacityMeasurement(h.engine, h.session, withUsageBaseline, h.agent);
    assert.equal(eff.effectiveMeasurement.pricedBySeq.get(u1.seq), u1Cost, 'usage-covered prefix must NOT be double scaled');
    assert.equal(eff.effectiveMeasurement.pricedBySeq.get(u2.seq), Math.round(u2Cost * 1.5), 'uncalibrated seq > coveredThroughSeq must scale');
    const syncedNode = eff.effectiveMeasurement.nodes.find((n) => n.seq === u2.seq);
    const syncedPricedNode = eff.effectiveMeasurement.pricedNodes.find((n) => n.seq === u2.seq);
    assert.equal(syncedNode.tokens, eff.effectiveMeasurement.pricedBySeq.get(u2.seq));
    assert.equal(syncedPricedNode.tokens, eff.effectiveMeasurement.pricedBySeq.get(u2.seq));

    // Reset state, put a surfaceOp: replace AFTER an assistant/message with huge usage, verify supplement refuses to sample
    resetBpeDriftState(h.engine, h.session);
    const a2 = h.addAssistant('a2', { inputTokens: 45000, outputTokens: 10 });
    resetBpeDriftState(h.engine, h.session); // clear live sample triggered on a2 append
    h.session.append('user/message', { content: [{ type: 'text', text: 'replaced' }], source: { kind: 'user' } }, { surfaceOp: { op: 'replace', startSeq: u2.seq, endSeq: u2.seq }, sourceEventSeqs: [u2.seq] });
    const rawAfterReplace = await h.engine._measure(h.session);
    const afterSupplementBlocked = resolveEffectiveCapacityMeasurement(h.engine, h.session, rawAfterReplace, h.agent);
    assert.equal(afterSupplementBlocked.bpeDriftFactor, 1.0, 'measure supplement must refuse sampling after surfaceOp != append');
    assert.ok(a2.seq > 0);
  } finally {
    await h.cleanup();
  }
});

// ── Test 9: Shadow session commit staging NEVER decays factor; real Stage-2 commit decays ONCE ──
await test('w1-9-shadow-session-zero-decay-and-real-commit-single-decay', async () => {
  const mk = createHarness({ windowTokens: 40000, stageTransaction: true, includeToolsInHost: false });
  const h = await mk();
  try {
    h.addSystem('Sys');
    const u1 = h.addUser('Rule: keep everything intact.');
    const a1 = h.addAssistant('Work ' + 'z'.repeat(40000));
    h.addUser('Tail keep');

    // Shadow session append inside staging must NOT touch real session's factor
    h.engine._bpeDriftState.set(h.session, { routeKey: 'openai/gpt-6.1-sol', factor: 1.4, samples: 1, lastAssistantSeq: a1.seq });
    const shadow = { id: 'shadow-only', surface: { nodes: [] } };
    decayBpeDriftOnStage2Commit(h.engine, shadow);
    assert.equal(h.engine._bpeDriftState.get(h.session).factor, 1.4, 'shadow decay must never alter real session factor');

    const res = await h.engine._compactRegionCore(u1.seq, a1.seq, h.agent, new AbortController().signal, {
      manual: true,
      policy: h.engine.config,
    });
    assert.ok(res && res.replacementSeq >= 0);
    assert.ok(h.stagedShadowRuns.length === 1, 'atomic transaction staging must have run');
    const postFactor = h.engine._bpeDriftState.get(h.session).factor;
    assert.ok(Math.abs(postFactor - 1.2) < 1e-6, `expected 1 + (1.4 - 1) * 0.5 = 1.2 after real commit, got ${postFactor}`);
  } finally {
    await h.cleanup();
  }
});

// ── Test 10: B12 10K narrow-window softCapacityTarget recovers instead of fatal CONTINUATION_TOO_LARGE ──
await test('w1-10-b12-10k-soft-capacity-over-threshold-recovers-continuation-too-large', async () => {
  const mk = createHarness({
    windowTokens: 20000,
    extraConfig: { thresholdRatio: 0.4, headroomTokens: 0, retainTokens: 5000, continuationEnabled: true },
  });
  const h = await mk();
  try {
    h.addSystem('Sys baseline '.repeat(40));
    h.addAssistant('Heavy tail work '.repeat(2200));

    // Surface tail alone >= retainTokens (5000), so Stage-2 selects null (0 chunks) while total (9500) >= thresholdTokens (8000) and < messageBudgetTokens (15904).
    // finishAutoBatch throws COMPACTION_CAPACITY_BLOCKED with softCapacityTarget=true, capacityReason='over-threshold'.
    // Forced continuation preflight throws CONTINUATION_TOO_LARGE -> must gracefully recover null instead of crashing.
    h.engine._compactRegionCore = async (_start, _end, _agent, _signal, options) => {
      if (options.continuation) {
        throw Object.assign(new Error('Continuation too large for tiny remaining headroom'), { code: 'CONTINUATION_TOO_LARGE' });
      }
      throw new Error('Unexpected non-continuation Stage-2 call');
    };
    h.engine._measureInner = async (s) => {
      const tokensEach = [120, 9380];
      return {
        nodes: s.surface.nodes.map((seq, idx) => ({ seq, tokens: tokensEach[idx] ?? 100 })),
        pricedBySeq: new Map(s.surface.nodes.map((seq, idx) => [seq, tokensEach[idx] ?? 100])),
        totalTokens: 9500,
        precision: 'priced',
      };
    };

    const res = await h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal);
    assert.equal(res, null, 'over-threshold softCapacityTarget must return null cleanly instead of fatal CONTINUATION_TOO_LARGE');
  } finally {
    await h.cleanup();
  }
});

// ── Test 11: Ambiguous inclusive usage without totalTokens skips BPE drift sampling ──
await test('w1-11-inclusive-usage-without-totalTokens-skips-bpe-drift-sampling', async () => {
  const mk = createHarness({ provider: 'openai', model: 'gpt-6.1-sol', includeToolsInHost: false });
  const h = await mk();
  try {
    h.addSystem('Sys');
    // Construct localComparable ~75,800 tokens (well above minLocal 12,000)
    h.addUser('u'.repeat(303150));
    h.addAssistant('Ok', {
      inputTokens: 75829,
      cacheReadTokens: 75571,
      outputTokens: 183,
    });

    const raw = await h.engine._measure(h.session);
    const cap = resolveEffectiveCapacityMeasurement(h.engine, h.session, raw, h.agent);
    assert.equal(cap.bpeDriftFactor, 1.0, 'ambiguous usage without totalTokens must skip drift sampling instead of double counting');
    assert.equal(cap.effectiveCapacityMode, 'gross');
  } finally {
    await h.cleanup();
  }
});

// ── Test 12: Disjoint usage WITH totalTokens resolves input+cacheRead+cacheWrite accurately ──
await test('w1-12-disjoint-usage-with-totalTokens-resolves-25000-and-calibrates-accurately', async () => {
  // 12a) Triggers calibration accurately when localComparable (~16k) < wire (25k)
  const mkTrigger = createHarness({ provider: 'anthropic', model: 'claude-test', includeToolsInHost: false });
  const hTrig = await mkTrigger();
  try {
    hTrig.addSystem('Sys');
    hTrig.addUser('a'.repeat(63980)); // ~16,000 local tokens -> rawRatio = 25000/16000 = 1.56 > 1.12
    hTrig.addAssistant('Ok', {
      inputTokens: 20000,
      cacheReadTokens: 5000,
      outputTokens: 500,
      totalTokens: 25500,
    });
    const raw = await hTrig.engine._measure(hTrig.session);
    const cap = resolveEffectiveCapacityMeasurement(hTrig.engine, hTrig.session, raw, hTrig.agent);
    assert.ok(cap.bpeDriftFactor > 1.15, `expected disjoint total 25000 vs ~16000 to trigger drift, got ${cap.bpeDriftFactor}`);
    assert.equal(cap.effectiveCapacityMode, 'bpe-drift-calibrated');
  } finally {
    await hTrig.cleanup();
  }

  // 12b) Does NOT trigger when localComparable (~24.8k) aligns with wire (25k) (rawRatio ~1.01 <= 1.12)
  const mkNoTrigger = createHarness({ provider: 'anthropic', model: 'claude-test', includeToolsInHost: false });
  const hOk = await mkNoTrigger();
  try {
    hOk.addSystem('Sys');
    hOk.addUser('b'.repeat(99180)); // ~24,800 local tokens
    hOk.addAssistant('Ok', {
      inputTokens: 20000,
      cacheReadTokens: 5000,
      outputTokens: 500,
      totalTokens: 25500,
    });
    const raw = await hOk.engine._measure(hOk.session);
    const cap = resolveEffectiveCapacityMeasurement(hOk.engine, hOk.session, raw, hOk.agent);
    assert.equal(cap.bpeDriftFactor, 1.0);
    assert.equal(cap.effectiveCapacityMode, 'gross');
  } finally {
    await hOk.cleanup();
  }
});

// ── Test 13: Inclusive OpenAI usage WITH totalTokens resolves exact inputTokens (no double count) ──
await test('w1-13-inclusive-usage-with-totalTokens-resolves-input-without-double-count', async () => {
  const usage = {
    inputTokens: 75829,
    cacheReadTokens: 75571,
    outputTokens: 183,
    totalTokens: 76012,
  };
  const mk = createHarness({
    provider: 'openai',
    model: 'gpt-6.1-sol',
    includeToolsInHost: false,
    baselineOverride: { kind: 'usage', tokens: 75829, usage },
  });
  const h = await mk();
  try {
    h.addSystem('Sys');
    h.addUser('c'.repeat(303150)); // ~75,800 local tokens
    h.addAssistant('Ok', usage);

    const raw = await h.engine._measure(h.session);
    const cap = resolveEffectiveCapacityMeasurement(h.engine, h.session, raw, h.agent);
    assert.equal(cap.bpeDriftFactor, 1.0, 'inclusive usage with totalTokens=76012 must resolve 75829 without doubling to 151400');
    assert.equal(cap.effectiveCapacityMode, 'gross');

    const breakdown = inspectSurfaceReasoningBreakdown(h.session, raw.nodes, raw);
    assert.equal(breakdown.wireInputTokens, 75829);
  } finally {
    await h.cleanup();
  }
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
