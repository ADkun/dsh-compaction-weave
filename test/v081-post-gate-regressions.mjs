import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import {
  recordBpeDriftFromAssistantEvent,
  resolveEffectiveCapacityMeasurement,
} from '../lib/engine/routing-budget.js';
import { hasContinuation } from '../lib/continuation.js';
import { estimateHostHeuristicMessage } from '../lib/meter.js';
import { OBSERVATION_MASK_MARKER } from '../lib/observation-mask.js';
import { withStageTraceContext } from '../lib/stage-trace.js';
import {
  EN_V2_SECTION_TITLES,
  ZH_V2_SECTION_TITLES,
  detectCheckpointFormat,
  validateSummaryStructure,
} from '../lib/validate.js';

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

function cjkWeightedEstimateMessage(msg) {
  const content = Array.isArray(msg?.content)
    ? msg.content
    : typeof msg?.content === 'string'
      ? [{ type: 'text', text: msg.content }]
      : [];
  let tokens = 4;
  for (const block of content) {
    const raw =
      typeof block?.text === 'string'
        ? block.text
        : typeof block?.thinking === 'string'
          ? block.thinking
          : typeof block?.reasoning === 'string'
            ? block.reasoning
            : typeof block?.summary === 'string'
              ? block.summary
              : '';
    for (const ch of raw) {
      tokens += /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 1.2 : 0.3;
    }
  }
  return Math.max(4, Math.ceil(tokens));
}

function createHarness({
  provider = 'openai',
  model = 'gpt-6.1-sol',
  tools = [{ type: 'function', function: { name: 'history_read', parameters: { type: 'object', properties: { seq: { type: 'number' } } } } }],
  extraConfig = {},
  windowTokens = 100000,
  headerMaxTokens = 4096,
  baselineOverride = null,
  headerSystem = null,
  streamHandler = null,
  includeToolsInHost = true,
  estimateMessageFn = null,
  measureOverride = null,
} = {}) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const listeners = new Map();
  const llmCalls = [];

  const agent = {
    session: null,
    options: { provider, model },
    inbox: { nextStep: [], nextTurn: [], prepend() {} },
    runMaintenance: (fn) => fn(new AbortController().signal),
  };

  const session = {
    id: `sess-post-gate-${randomUUID()}`,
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
        maxTokens: headerMaxTokens,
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

  const estFn = estimateMessageFn ?? estimateHostHeuristicMessage;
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
      estimateMessage: estFn,
      async measure(s) {
        if (measureOverride) return measureOverride(s, estFn);
        const nodes = (s.surface?.nodes ?? []).map((seq) => {
          const tokens = estFn(s.deriveEventMessage(s.eventAt(seq)));
          return { seq, tokens, heuristicTokens: tokens };
        });
        const totalTokens = nodes.reduce((sum, n) => sum + n.tokens, 0);
        return {
          nodes,
          totalTokens,
          ...(baselineOverride
            ? { baseline: typeof baselineOverride === 'function' ? baselineOverride(s, nodes, totalTokens) : baselineOverride }
            : {}),
        };
      },
    },
    llm: {
      async resolveModelInfo() {
        return { contextWindow: windowTokens, defaultMaxTokens: headerMaxTokens };
      },
      async *stream(opts) {
        llmCalls.push(opts);
        if (streamHandler) {
          yield* streamHandler(opts, llmCalls.length);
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
    const root = await mkdtemp(join(TEST_BASE, 'weave-post-gate-'));
    const cfg = resolveConfig({
      auto: true,
      summaryRetryDelayMs: 0,
      archiveDir: join(root, 'archive'),
      ...extraConfig,
    }).config;
    const engine = new WeaveCompactionEngine(ctx, cfg);
    engine.historyToolsAvailable = true;
    engine._agentBySession.set(session, agent);

    const addSystem = (text) =>
      session.append('system/message', { message: { id: randomUUID(), role: 'system', content: [{ type: 'text', text }] } }, { surfaceOp: 'append' });
    const addUser = (text, opts = {}) =>
      session.append('user/message', { content: [{ type: 'text', text }], source: opts.source ?? { kind: 'user' }, ...(opts.turn !== undefined ? { turn: opts.turn } : {}) }, { surfaceOp: 'append', ...(opts.sourceEventSeqs ? { sourceEventSeqs: opts.sourceEventSeqs } : {}) });
    const addAssistant = (text, usage = undefined, toolCalls = [], reasoningBlocks = []) => {
      const content = [
        ...reasoningBlocks,
        ...(text ? [{ type: 'text', text }] : []),
        ...toolCalls.map((tc) => ({ type: 'tool-call', callId: tc.callId, toolName: tc.toolName, args: tc.args ?? {} })),
      ];
      return session.append(
        'assistant/message',
        {
          message: {
            id: randomUUID(),
            role: 'assistant',
            content,
            source: { kind: 'model', provider, model },
            ...(usage ? { usage } : {}),
          },
          ...(usage ? { usage } : {}),
        },
        { surfaceOp: 'append' },
      );
    };
    const addToolResult = (callId, text) =>
      session.append(
        'tool/result',
        { toolCallId: callId, content: [{ type: 'text', text }] },
        { surfaceOp: 'append' },
      );

    return {
      root,
      session,
      agent,
      ctx,
      engine,
      events,
      surface,
      llmCalls,
      addSystem,
      addUser,
      addAssistant,
      addToolResult,
      async cleanup() {
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
      },
    };
  };
}

// ── Test 1 (Bug A): CJK-weighted tokenMeter parity prevents false BPE drift ──
await test('bug-a-cjk-weighted-token-meter-parity-prevents-false-bpe-drift', async () => {
  const mk = createHarness({
    provider: 'openai',
    model: 'gpt-6.1-sol',
    windowTokens: 120000,
    includeToolsInHost: false,
    estimateMessageFn: cjkWeightedEstimateMessage,
  });
  const h = await mk();
  try {
    h.addSystem('系统提示基线。');
    const cjkPayload = '上下文压缩门禁验证中文文本记录。'.repeat(1600); // 24,000 CJK chars => ~28,800 weighted vs ~12,000 heuristic
    const u1 = h.addUser(cjkPayload);
    const heurTokens = estimateHostHeuristicMessage(h.session.deriveEventMessage(u1));
    const weightedTokens = cjkWeightedEstimateMessage(h.session.deriveEventMessage(u1));
    assert.ok(weightedTokens > heurTokens * 2, `expected CJK weighted (${weightedTokens}) >> heuristic (${heurTokens})`);

    // wireInputTokens = 24,000: smaller than grossMeasurement (~28,800), yet > 1.25x heuristic (~12,000)
    h.addAssistant('已完成处理。', {
      inputTokens: 24000,
      outputTokens: 120,
      totalTokens: 24120,
    });

    const raw = await h.engine._measure(h.session);
    assert.ok(raw.totalTokens > 24000, `gross measurement (${raw.totalTokens}) exceeds wire 24000`);
    const cap = resolveEffectiveCapacityMeasurement(h.engine, h.session, raw, h.agent);
    assert.equal(cap.bpeDriftFactor, 1.0, 'must NOT trigger false BPE drift against CJK-weighted meter');
    assert.equal(cap.effectiveCapacityMode, 'gross');
  } finally {
    await h.cleanup();
  }

  // Also check prior-turn unsigned reasoning deduction uses the same weighted tokenMeter unit on official DeepSeek route
  const mkDs = createHarness({
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    windowTokens: 120000,
    includeToolsInHost: false,
    estimateMessageFn: cjkWeightedEstimateMessage,
  });
  const hDs = await mkDs();
  try {
    hDs.addSystem('System baseline.');
    hDs.addUser('请保留全部校验规则。'.repeat(1500)); // ~16,500 chars * 1.2 = 19,800 weighted
    hDs.addAssistant(
      '已完成第一步。',
      undefined,
      [],
      [{ type: 'thinking', thinking: '这是旧回合内部中文推理过程。'.repeat(800) }], // ~11,200 chars * 1.2 = 13,440 weighted vs 2,800 heur
    );
    hDs.addUser('继续第二步。');
    // Server sees 19,800 (prior user, since prior unsigned reasoning is stripped on official deepseek-reasoner)
    const a2 = hDs.addAssistant('收到，正在核对。', {
      inputTokens: 19800,
      outputTokens: 50,
      totalTokens: 19850,
    });
    const st = recordBpeDriftFromAssistantEvent(hDs.engine, hDs.session, a2, hDs.agent);
    assert.equal(st.factor, 1.0, 'weighted prior-turn reasoning deduction must prevent unit mismatch drift');
  } finally {
    await hDs.cleanup();
  }
});

// ── Test 2 (Gate D): 16K small window adaptive minLocal triggers drift; 80K stays guarded ──
await test('gate-d-small-window-16k-adaptive-min-local-triggers-drift-while-80k-stays-guarded', async () => {
  // 2A: 16K threshold window with ~8,000 local tokens (< 12,000 old floor, >= 5,600 adaptive floor)
  const mk16 = createHarness({
    provider: 'openai',
    model: 'gpt-6.1-sol',
    windowTokens: 20000,
    headerMaxTokens: 1024,
    includeToolsInHost: false,
    extraConfig: {
      thresholdRatio: 0.8,
      headroomTokens: 0,
      retainTokens: 1000,
      observationMaskingEnabled: false,
      microcompactEnabled: false,
    },
  });
  const h16 = await mk16();
  try {
    h16.addSystem('Sys');
    h16.addUser('d'.repeat(1000));
    await h16.engine.compactIfNeeded(h16.agent, 'pressure', new AbortController().signal); // seeds _lastSpec.thresholdTokens = 16000
    assert.equal(h16.engine._lastSpec.get(h16.session)?.thresholdTokens, 16000);

    h16.addUser('a'.repeat(31000)); // total local ~8,000 tokens
    h16.addAssistant('reply', { inputTokens: 14000, outputTokens: 100, totalTokens: 14100 }); // 1.75x drift
    const raw16 = await h16.engine._measure(h16.session);
    const cap16 = resolveEffectiveCapacityMeasurement(h16.engine, h16.session, raw16, h16.agent);
    assert.ok(cap16.bpeDriftFactor > 1.0, `expected 16K window at 8K local tokens to calibrate drift, got ${cap16.bpeDriftFactor}`);
    assert.equal(cap16.effectiveCapacityMode, 'bpe-drift-calibrated');
  } finally {
    await h16.cleanup();
  }

  // 2B: 80K threshold window with ~20,000 local tokens (< 28,000 = 80k * 0.35) must NOT trigger
  const mk80 = createHarness({
    provider: 'openai',
    model: 'gpt-6.1-sol',
    windowTokens: 100000,
    headerMaxTokens: 4096,
    includeToolsInHost: false,
    extraConfig: {
      thresholdRatio: 0.8,
      headroomTokens: 0,
      retainTokens: 4000,
      observationMaskingEnabled: false,
      microcompactEnabled: false,
    },
  });
  const h80 = await mk80();
  try {
    h80.addSystem('Sys');
    h80.addUser('d'.repeat(1000));
    await h80.engine.compactIfNeeded(h80.agent, 'pressure', new AbortController().signal); // seeds _lastSpec.thresholdTokens = 80000
    assert.equal(h80.engine._lastSpec.get(h80.session)?.thresholdTokens, 80000);

    h80.addUser('b'.repeat(79000)); // total local ~20,000 tokens (< 28,000)
    h80.addAssistant('reply', { inputTokens: 35000, outputTokens: 100, totalTokens: 35100 });
    const raw80 = await h80.engine._measure(h80.session);
    const cap80 = resolveEffectiveCapacityMeasurement(h80.engine, h80.session, raw80, h80.agent);
    assert.equal(cap80.bpeDriftFactor, 1.0, '80K window with 20K (< 28K) local tokens must stay uncalibrated');
    assert.equal(cap80.effectiveCapacityMode, 'gross');
  } finally {
    await h80.cleanup();
  }
});

// ── Test 3 (Bug B1): Infeasible tiny localBudget (e.g. 356) is omitted without killing summary ──
await test('bug-b1-infeasible-tiny-local-budget-omitted-without-killing-summary', async () => {
  const seqTokens = new Map();
  const mkExact = createHarness({
    windowTokens: 25000,
    headerMaxTokens: 2048, // messageBudgetTokens = 22,952
    extraConfig: {
      thresholdRatio: 0.8, // thresholdTokens = 20,000
      headroomTokens: 0,
      retainTokens: 11000,
      minimumReductionRatio: 0.2,
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 100,
      observationMaskingEnabled: false,
      microcompactEnabled: false,
      continuationEnabled: true,
    },
    measureOverride: (s) => {
      const nodes = s.surface.nodes.map((seq) => {
        const tok = seqTokens.get(seq) ?? estimateHostHeuristicMessage(s.deriveEventMessage(s.eventAt(seq)));
        return { seq, tokens: tok, heuristicTokens: tok };
      });
      return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
    },
  });
  const h2 = await mkExact();
  try {
    const padA = 'Historical task evidence line for compaction verification. '.repeat(145);
    const padB = 'Historical assistant diagnostic trace output block entry. '.repeat(145);
    const sys = h2.addSystem('System baseline.');
    const u1 = h2.addUser(padA);
    const a1 = h2.addAssistant(padB);
    h2.session.append('turn/start', { turn: 2 });
    const uOpen = h2.addUser('Inspect archive in current open turn.');
    const aOpen = h2.addAssistant('Reading history.', undefined, [{ callId: 'call-read-1', toolName: 'history_read', args: { seq: 1 } }]);
    const tOpen = h2.addToolResult('call-read-1', 'Open-turn history_read payload must stay intact.');

    // Total = 20,000 (>= threshold 20,000, < messageBudget 22,952).
    // reductionTarget = floor(20,000 * 0.8) = 16,000.
    // Open turn + system (unreplaced) = 100 + 5,000 + 5,000 + 5,544 = 15,644.
    // localBudget = 16,000 - 15,644 = 356 (< minFeasibleLocalBudget)!
    // Compactable prefix [u1, a1] = 2,178 + 2,178 = 4,356 (> 4,096 bytes & >> valid v2 checkpoint ~280 tok).
    seqTokens.set(sys.seq, 100);
    seqTokens.set(u1.seq, 2178);
    seqTokens.set(a1.seq, 2178);
    seqTokens.set(uOpen.seq, 5000);
    seqTokens.set(aOpen.seq, 5000);
    seqTokens.set(tOpen.seq, 5544);

    const traceEvents = [];
    const res = await withStageTraceContext(
      { enabled: true, onEvent: (ev) => traceEvents.push(ev) },
      () => h2.engine.compactIfNeeded(h2.agent, 'pressure', new AbortController().signal),
    );
    assert.ok(res && typeof res.replacementSeq === 'number', 'prefix compaction must succeed without crashing on infeasible 356-tok budget');
    assert.equal(h2.llmCalls.length, 1, 'must succeed in 1 summary LLM call without SUMMARY_NOT_SMALLER retry failure');
    const summaryReqText = JSON.stringify(h2.llmCalls[0].messages);
    assert.equal(summaryReqText.includes('356 tokens'), false, 'must NOT inject infeasible 356-token localCheckpointBudget prompt');
    assert.equal(hasContinuation(h2.session), false, 'must NOT switch to zero-tail continuation');
    assert.ok(h2.surface.nodes.includes(tOpen.seq), 'open-turn tool result must remain intact on surface');
    assert.equal(
      traceEvents.some((e) => e.reason === 'SUMMARY_NOT_SMALLER'),
      false,
      'must not trigger spurious SUMMARY_NOT_SMALLER',
    );
  } finally {
    await h2.cleanup();
  }
});

// ── Test 4 (Bug B2 Tier 1): After prefix compaction measured < thresholdTokens with open turn -> returns directly, 0 continuation ──
await test('bug-b2-tier1-open-turn-below-threshold-returns-prefix-without-continuation', async () => {
  const seqTokens = new Map();
  const mk = createHarness({
    windowTokens: 25000,
    headerMaxTokens: 2048, // messageBudgetTokens = 22,952
    extraConfig: {
      thresholdRatio: 0.8, // thresholdTokens = 20,000
      headroomTokens: 0,
      retainTokens: 11500,
      minimumReductionRatio: 0.2,
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 100,
      observationMaskingEnabled: false,
      microcompactEnabled: false,
      continuationEnabled: true,
      archiveEnabled: true,
    },
    measureOverride: (s) => {
      const nodes = s.surface.nodes.map((seq) => {
        const tok = seqTokens.get(seq) ?? estimateHostHeuristicMessage(s.deriveEventMessage(s.eventAt(seq)));
        return { seq, tokens: tok, heuristicTokens: tok };
      });
      return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
    },
  });
  const h = await mk();
  try {
    const padUser = 'Earlier finished conversation context item for Tier 1 test. '.repeat(140);
    const padAst = 'Earlier finished diagnostic answer entry for Tier 1 test. '.repeat(140);
    const sys = h.addSystem('System baseline.');
    const u1 = h.addUser(padUser);
    const a1 = h.addAssistant(padAst);
    h.session.append('turn/start', { turn: 2 });
    const uOpen = h.addUser('Analyze active bug.');
    const aOpen = h.addAssistant('Calling history_read.', undefined, [{ callId: 'call-tier1', toolName: 'history_read', args: { seq: 1 } }]);
    const tOpen = h.addToolResult('call-tier1', 'Critical open-turn history_read evidence.');

    // Total = 100 + 2000 + 2000 + 5900 + 5500 + 5500 = 21,000 (>= threshold 20,000, < messageBudget 22,952).
    // reductionTarget = floor(21,000 * 0.8) = 16,800.
    // Compacting [u1, a1] yields total ~17,300 (< threshold 20,000, > reductionTarget 16,800) with open turn present!
    seqTokens.set(sys.seq, 100);
    seqTokens.set(u1.seq, 2000);
    seqTokens.set(a1.seq, 2000);
    seqTokens.set(uOpen.seq, 5900);
    seqTokens.set(aOpen.seq, 5500);
    seqTokens.set(tOpen.seq, 5500);

    const traceEvents = [];
    const res = await withStageTraceContext(
      { enabled: true, onEvent: (ev) => traceEvents.push(ev) },
      () => h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal),
    );
    assert.ok(res && typeof res.replacementSeq === 'number', 'expected prefix compaction result');
    assert.equal(res.continuation, undefined, 'Tier 1 must return prefix result directly without continuation');
    assert.equal(hasContinuation(h.session), false, 'session surface must NOT contain continuation checkpoint');
    assert.equal(h.llmCalls.length, 1, 'only 1 prefix summary LLM call expected');
    assert.ok(h.surface.nodes.includes(tOpen.seq), 'open-turn history_read result must remain live');
    const deferredEv = traceEvents.find(
      (e) => e.stage === 'autoBatchSoftTargetDeferred' && e.reason === 'open-turn-below-threshold',
    );
    assert.ok(deferredEv, 'expected autoBatchSoftTargetDeferred telemetry with reason open-turn-below-threshold');
  } finally {
    await h.cleanup();
  }
});

// ── Test 5 (Bug B2 Tier 2): Open turn >= thresholdTokens after prefix exhaustion relaxes protectOpenTurn to retainTokens ──
await test('bug-b2-tier2-open-turn-over-threshold-relaxes-to-retain-tokens-before-continuation', async () => {
  const seqTokens = new Map();
  const mk = createHarness({
    windowTokens: 52000,
    headerMaxTokens: 2048, // messageBudgetTokens = 49,952
    extraConfig: {
      thresholdRatio: 0.55, // thresholdTokens = 28,600
      headroomTokens: 0,
      retainTokens: 5000,
      minimumReductionRatio: 0.15,
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 100,
      observationMaskingEnabled: false,
      microcompactEnabled: false,
      continuationEnabled: true,
      archiveEnabled: true,
    },
    measureOverride: (s) => {
      const nodes = s.surface.nodes.map((seq) => {
        const ev = s.eventAt(seq);
        if (ev?.data?.source?.kind === 'compact-checkpoint') {
          return { seq, tokens: 4500, heuristicTokens: 4500 };
        }
        const tok = seqTokens.get(seq) ?? estimateHostHeuristicMessage(s.deriveEventMessage(ev));
        return { seq, tokens: tok, heuristicTokens: tok };
      });
      return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
    },
  });
  const h = await mk();
  try {
    const padPrefix = 'Closed prefix historical work block for Tier 2 test. '.repeat(220);
    const padStep = 'Open turn history_read result payload block for Tier 2 test. '.repeat(220);
    const sys = h.addSystem('System baseline.');
    const u0 = h.addUser(padPrefix);
    const a0 = h.addAssistant(padPrefix);

    h.session.append('turn/start', { turn: 2 });
    const u1 = h.addUser(padPrefix);
    const a1 = h.addAssistant('Read 1.', undefined, [{ callId: 'c1', toolName: 'history_read', args: { seq: 1 } }]);
    const t1 = h.addToolResult('c1', padStep);
    const a2 = h.addAssistant('Read 2.', undefined, [{ callId: 'c2', toolName: 'history_read', args: { seq: 2 } }]);
    const t2 = h.addToolResult('c2', padStep);
    const a3 = h.addAssistant('Read 3.', undefined, [{ callId: 'c3', toolName: 'history_read', args: { seq: 3 } }]);
    const t3 = h.addToolResult('c3', 'Newest retained tool result 3');

    // Attempt 1: total = 44,600 (prefix [u0,a0]=20,000, openTurn=24,500, sys=100; threshold=28,600).
    // reductionTarget (28,599) - unreplaced (24,600) = 3,999 >= margin (~3,240) => protectOpenTurn selects [u0, a0]!
    // Prefix replacement measures 4,500 => after Attempt 1 total = 100 + 4,500 + 24,500 = 29,100 (>= 28,600 threshold)!
    // Attempt 2: no more prefix span while still >= thresholdTokens => relaxes protectOpenTurn to retainTokens=5000,
    // compacting older open-turn steps and keeping newest [a3, t3] intact (0 continuation)!
    seqTokens.set(sys.seq, 100);
    seqTokens.set(u0.seq, 10000);
    seqTokens.set(a0.seq, 10000);
    seqTokens.set(u1.seq, 2000);
    seqTokens.set(a1.seq, 5500);
    seqTokens.set(t1.seq, 5500);
    seqTokens.set(a2.seq, 3750);
    seqTokens.set(t2.seq, 3750);
    seqTokens.set(a3.seq, 1500);
    seqTokens.set(t3.seq, 2500);

    const traceEvents = [];
    const res = await withStageTraceContext(
      { enabled: true, onEvent: (ev) => traceEvents.push(ev) },
      () => h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal),
    );
    assert.ok(res && typeof res.replacementSeq === 'number', 'Tier 2 relaxed selection must commit checkpoint');
    assert.equal(res.continuation, undefined, 'Tier 2 must NOT fall into zero-tail continuation when retainTokens selection succeeds');
    assert.equal(hasContinuation(h.session), false);
    assert.ok(h.surface.nodes.includes(a3.seq) && h.surface.nodes.includes(t3.seq), 'newest retained open-turn tool pair must stay intact');
    assert.equal(h.surface.nodes.includes(t1.seq), false, 'older open-turn tool result must have been compacted');
    const relaxedEv = traceEvents.find((e) => e.stage === 'openTurnProtectionRelaxed');
    assert.ok(relaxedEv, 'expected openTurnProtectionRelaxed stage trace point');
  } finally {
    await h.cleanup();
  }
});

// ── Test 6 (Bug C): validateSummaryStructure accepts harmless trailing parenthetical notes and rejects invalid titles ──
await test('bug-c-validate-summary-accepts-harmless-parenthetical-heading-notes-and-rejects-invalid', async () => {
  const validEnWithNote = EN_V2_SECTION_TITLES.map((title, idx) => {
    const heading = idx === 1 ? `## 2. ${title} (historical snapshots)` : `## ${idx + 1}. ${title}`;
    return `${heading}\n${idx === 3 ? '[filled by engine]' : 'Observed state recorded.'}`;
  }).join('\n\n');
  assert.equal(detectCheckpointFormat(validEnWithNote), 'v2');
  assert.equal(validateSummaryStructure(validEnWithNote, { language: 'en', format: 'v2' }).ok, true);

  const validZhWithNote = ZH_V2_SECTION_TITLES.map((title, idx) => {
    const heading = idx === 1 ? `## 2. ${title}（历史快照）` : `## ${idx + 1}. ${title}`;
    return `${heading}\n${idx === 3 ? '[由引擎填充]' : '已记录核实状态。'}`;
  }).join('\n\n');
  assert.equal(detectCheckpointFormat(validZhWithNote), 'v2');
  assert.equal(validateSummaryStructure(validZhWithNote, { language: 'zh', format: 'v2' }).ok, true);

  const buildFrom = (headings) =>
    headings.map((h, i) => `${h}\n${i === headings.length - 1 ? '[filled by engine]' : 'Body text.'}`).join('\n\n');

  const missingSection = buildFrom([
    `## 1. ${EN_V2_SECTION_TITLES[0]}`,
    `## 2. ${EN_V2_SECTION_TITLES[1]} (historical snapshots)`,
    `## 4. ${EN_V2_SECTION_TITLES[3]}`,
  ]);
  const outOfOrder = buildFrom([
    `## 2. ${EN_V2_SECTION_TITLES[1]} (historical snapshots)`,
    `## 1. ${EN_V2_SECTION_TITLES[0]}`,
    `## 3. ${EN_V2_SECTION_TITLES[2]}`,
    `## 4. ${EN_V2_SECTION_TITLES[3]}`,
  ]);
  const tooLongNote = buildFrom([
    `## 1. ${EN_V2_SECTION_TITLES[0]}`,
    `## 2. ${EN_V2_SECTION_TITLES[1]} (${'x'.repeat(49)})`,
    `## 3. ${EN_V2_SECTION_TITLES[2]}`,
    `## 4. ${EN_V2_SECTION_TITLES[3]}`,
  ]);
  const nestedNote = buildFrom([
    `## 1. ${EN_V2_SECTION_TITLES[0]}`,
    `## 2. ${EN_V2_SECTION_TITLES[1]} (outer (inner))`,
    `## 3. ${EN_V2_SECTION_TITLES[2]}`,
    `## 4. ${EN_V2_SECTION_TITLES[3]}`,
  ]);
  const doubleNote = buildFrom([
    `## 1. ${EN_V2_SECTION_TITLES[0]}`,
    `## 2. ${EN_V2_SECTION_TITLES[1]} (first) (second)`,
    `## 3. ${EN_V2_SECTION_TITLES[2]}`,
    `## 4. ${EN_V2_SECTION_TITLES[3]}`,
  ]);
  const emptyNote = buildFrom([
    `## 1. ${EN_V2_SECTION_TITLES[0]}`,
    `## 2. ${EN_V2_SECTION_TITLES[1]} (   )`,
    `## 3. ${EN_V2_SECTION_TITLES[2]}`,
    `## 4. ${EN_V2_SECTION_TITLES[3]}`,
  ]);
  const wrongMainTitle = buildFrom([
    `## 1. ${EN_V2_SECTION_TITLES[0]}`,
    '## 2. Tampered Summary Section (historical snapshots)',
    `## 3. ${EN_V2_SECTION_TITLES[2]}`,
    `## 4. ${EN_V2_SECTION_TITLES[3]}`,
  ]);

  for (const [label, sample] of [
    ['missingSection', missingSection],
    ['outOfOrder', outOfOrder],
    ['tooLongNote', tooLongNote],
    ['nestedNote', nestedNote],
    ['doubleNote', doubleNote],
    ['emptyNote', emptyNote],
    ['wrongMainTitle', wrongMainTitle],
  ]) {
    const res = validateSummaryStructure(sample, { language: 'en', format: 'v2' });
    assert.equal(res.ok, false, `expected ${label} to fail validation`);
    assert.equal(res.code, 'SUMMARY_STRUCTURE_INVALID', `expected SUMMARY_STRUCTURE_INVALID for ${label}`);
  }
});

// ── Test 7 (Fix 1): Indivisible parallel open-turn tool burst rescues oldest-first via Stage-1 without continuation wipe ──
await test('fix1-open-turn-indivisible-parallel-tool-burst-rescued-oldest-first-without-continuation', async () => {
  const mk = createHarness({
    windowTokens: 56000,
    headerMaxTokens: 2048, // messageBudgetTokens = 53,952
    extraConfig: {
      thresholdRatio: 0.5, // thresholdTokens = 28,000
      headroomTokens: 0,
      retainTokens: 4000,
      minimumReductionRatio: 0.2,
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 100,
      observationMaskingEnabled: true,
      observationMaskThresholdChars: 4000,
      observationMaskHeadChars: 300,
      observationMaskTailChars: 300,
      microcompactEnabled: false,
      continuationEnabled: true,
      archiveEnabled: true,
    },
  });
  const h = await mk();
  try {
    h.addSystem('System baseline.');
    h.addUser('Historical task prefix prompt: ' + 'archived_context_entry '.repeat(600)); // ~3,500 tokens
    h.addAssistant('Historical task prefix reply: ' + 'archived_reply_entry '.repeat(600)); // ~3,200 tokens

    h.session.append('turn/start', { turn: 2 });
    h.addUser('Execute 4 parallel history_read lookups in the current open turn.');
    const calls = [1, 2, 3, 4].map((i) => ({
      callId: `call-burst-${i}`,
      toolName: 'history_read',
      args: { seq: i },
    }));
    h.addAssistant('Issuing parallel history_read batch.', undefined, calls);

    const addDshToolResult = (callId, text) =>
      h.session.append(
        'tool/result',
        {
          turn: 2,
          step: 1,
          message: {
            id: randomUUID(),
            role: 'tool',
            toolCallId: callId,
            source: { kind: 'tool', callId },
            content: [{ type: 'text', text }],
          },
        },
        { surfaceOp: 'append' },
      );

    // 4 parallel tool/result payloads (~10,000 heuristic tokens each => ~40,000 total inside one indivisible tool group)
    const t1 = addDshToolResult('call-burst-1', 'READ_PAYLOAD_1 ' + 'evidence_alpha_line '.repeat(2000));
    const t2 = addDshToolResult('call-burst-2', 'READ_PAYLOAD_2 ' + 'evidence_bravo_line '.repeat(2000));
    const t3 = addDshToolResult('call-burst-3', 'READ_PAYLOAD_3 ' + 'evidence_charlie_line '.repeat(2000));
    const t4 = addDshToolResult('call-burst-4', 'READ_PAYLOAD_4 ' + 'evidence_delta_line '.repeat(2000));

    const preMeasure = await h.engine._measure(h.session);
    assert.ok(preMeasure.totalTokens >= 45000, `expected >= 45k tokens before compaction, got ${preMeasure.totalTokens}`);

    const traceEvents = [];
    const res = await withStageTraceContext(
      { enabled: true, onEvent: (ev) => traceEvents.push(ev) },
      () => h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal),
    );
    assert.ok(res, 'expected open-turn tool burst compaction/rescue result');
    assert.equal(res.continuation, undefined, 'must NOT escalate to zero-tail continuation');
    assert.equal(hasContinuation(h.session), false, 'session surface must NOT contain continuation checkpoint');

    const rescueEv = traceEvents.find((e) => e.stage === 'openTurnToolRescueCommitted');
    assert.ok(rescueEv, 'expected openTurnToolRescueCommitted telemetry event');
    assert.equal(rescueEv.count, 2, 'must mask only the oldest 2 necessary tool/results to dip below 28k threshold');
    assert.ok(rescueEv.afterTokens < 28000, `expected afterTokens < 28000, got ${rescueEv.afterTokens}`);

    const postMeasure = await h.engine._measure(h.session);
    assert.ok(postMeasure.totalTokens < 28000, `expected final surface < 28000, got ${postMeasure.totalTokens}`);

    // Verify newest 2 tool results stay verbatim on surface while oldest 2 were masked into stubs
    const liveTexts = h.surface.nodes.map((seq) => {
      const ev = h.session.eventAt(seq);
      const msg = h.session.deriveEventMessage(ev);
      return typeof msg?.content?.[0]?.text === 'string' ? msg.content[0].text : '';
    });
    const combinedLive = liveTexts.join('\n');
    assert.equal(combinedLive.includes('READ_PAYLOAD_3'), true, '3rd (newer) history_read payload must stay verbatim');
    assert.equal(combinedLive.includes('READ_PAYLOAD_4'), true, '4th (newest) history_read payload must stay verbatim');
    assert.equal(combinedLive.includes(OBSERVATION_MASK_MARKER), true, 'masked older tool results must carry stub marker');
    assert.equal(h.surface.nodes.includes(t1.seq), false, 'oldest tool result seq must be replaced');
    assert.equal(h.surface.nodes.includes(t2.seq), false, 'second-oldest tool result seq must be replaced');
    assert.equal(h.surface.nodes.includes(t3.seq), true, 'third tool result seq must stay live unreplaced');
    assert.equal(h.surface.nodes.includes(t4.seq), true, 'newest tool result seq must stay live unreplaced');
  } finally {
    await h.cleanup();
  }
});

// ── Test 8 (Fix 2): Tight-window threshold <= 16k clamps infeasible localBudget up to minFeasibleLocalBudget ──
await test('fix2-tight-window-8k-threshold-clamps-infeasible-local-budget-to-min-feasible-floor', async () => {
  const seqTokens = new Map();
  const mk = createHarness({
    windowTokens: 16000,
    headerMaxTokens: 2048, // messageBudgetTokens = 13,952
    extraConfig: {
      maxTokens: 2048,
      thresholdRatio: 0.5, // thresholdTokens = 8,000 (<= 16,000)
      headroomTokens: 0,
      retainTokens: 4500,
      minimumReductionRatio: 0.33, // reductionTarget = floor(9,400 * 0.67) = 6,298 => localBudget = 898 < minFeasible (1200)
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 100,
      observationMaskingEnabled: false,
      microcompactEnabled: false,
      continuationEnabled: true,
    },
    measureOverride: (s) => {
      const nodes = s.surface.nodes.map((seq) => {
        const tok = seqTokens.get(seq) ?? estimateHostHeuristicMessage(s.deriveEventMessage(s.eventAt(seq)));
        return { seq, tokens: tok, heuristicTokens: tok };
      });
      return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
    },
  });
  const h = await mk();
  try {
    const padA = 'Tight window archived user prompt section entry. '.repeat(100); // > 4096 bytes
    const padB = 'Tight window archived assistant diagnostic entry. '.repeat(100);
    const sys = h.addSystem('System.');
    const u1 = h.addUser(padA);
    const a1 = h.addAssistant(padB);
    h.session.append('turn/start', { turn: 2 });
    const uOpen = h.addUser('Open turn message.');
    const aOpen = h.addAssistant('Open turn call.', undefined, [{ callId: 'c-tight', toolName: 'history_read', args: { seq: 1 } }]);
    const tOpen = h.addToolResult('c-tight', 'Open turn result.');

    // Total = 9,400 (< 9,488 messageBudget, >= 8,000 threshold), spanTokens = 4,000, unreplaced = 5,400.
    // Raw localBudget = 6,298 - 5,400 = 898 (< 1,200 minFeasibleLocalBudget).
    // Tight-window clamp forces localCheckpointBudgetTokens = 1200 (>= 1200 and < spanTokens 4000).
    seqTokens.set(sys.seq, 100);
    seqTokens.set(u1.seq, 2000);
    seqTokens.set(a1.seq, 2000);
    seqTokens.set(uOpen.seq, 1800);
    seqTokens.set(aOpen.seq, 1750);
    seqTokens.set(tOpen.seq, 1750);

    const res = await h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal);
    assert.ok(res && typeof res.replacementSeq === 'number', 'tight-window compaction must commit cleanly');
    assert.equal(h.llmCalls.length, 1, 'must succeed in 1 summary LLM call without SUMMARY_NOT_SMALLER or CONTINUATION_TOO_LARGE');
    assert.equal(hasContinuation(h.session), false);

    const promptText = JSON.stringify(h.llmCalls[0].messages);
    const match = /within roughly (\d+) tokens/i.exec(promptText);
    assert.ok(match, `expected clamped local checkpoint budget prompt, got: ${promptText.slice(-300)}`);
    const emittedBudget = Number(match[1]);
    assert.ok(emittedBudget >= 1200 && emittedBudget < 4000, `expected 1200 <= clamped budget < 4000, got ${emittedBudget}`);
    assert.notEqual(emittedBudget, 898, 'raw infeasible 898 budget must be clamped upward to minFeasibleLocalBudget');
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
