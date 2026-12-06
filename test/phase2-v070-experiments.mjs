import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

import { selectCachePreservingRange } from '../lib/cache-policy.js';
import {
  DEFAULT_CONFIG,
  SESSION_MEMORY_MODES,
  resolveConfig,
  resolveSessionMemoryMode,
  resolveTargetPolicy,
} from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { DEFAULT_DYNAMIC_CHECKPOINT_ESTIMATE } from '../lib/engine/fallback-guards.js';
import { buildSpanCheckpointWithMetadata } from '../lib/engine/parallel-fold.js';
import { CompactionArchive } from '../lib/history.js';
import { buildCacheHealthRouteKey } from '../lib/cache-health.js';
import { JIT_HIGH_WATER_RATIO } from '../lib/session-memory.js';
import pluginDefault from '../lib/index.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import {
  DEFAULT_PERSISTED_OUTPUT_CATEGORY_THRESHOLDS,
  DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS,
  PERSISTED_OUTPUT_CATEGORY_CANDIDATE_CHARS,
  classifyPersistedOutputCategory,
  commitPersistedOutput,
  planPersistedOutput,
} from '../lib/persisted-output.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import { preservedForSource } from '../lib/region.js';
import { EXPERIENCE_PRESETS, EXPERIENCE_PRESET_KEYS } from '../lib/settings-schema.js';
import { withStageTraceContext } from '../lib/stage-trace.js';
import { handleSummaryConfigRpc, mergeSummaryConfig, readSummaryConfig } from '../lib/summary-config.js';
import { sourceEntries } from '../scripts/files.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(THIS_DIR, '..');
const testBaseRoot = process.env.WEAVE_TEST_ROOT ?? tmpdir();

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error?.message ?? String(error), stack: error?.stack });
  }
}

function validSummaryText(extra = 'Maintain strict accuracy.') {
  const headings = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);
  const placeholderIdx = headings.length === 4 ? 3 : 5;
  return headings
    .map((h, i) => {
      if (i === placeholderIdx) return `${h}\n[filled by engine]`;
      if (i === 0) return `${h}\n${extra}`;
      return `${h}\nVerified concise summary details.`;
    })
    .join('\n\n');
}

function createHarness(root, { extraConfig = {}, windowTokens = 100000, thresholdRatio = 0.8, streamHandler = null } = {}) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const hooks = new Map();
  const calls = [];
  const session = {
    id: `p2-${randomUUID()}`,
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({
      config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 4096 },
      tools: [{ name: 'history_read' }, { name: 'context_compact' }],
    }),
    toolHistory: () => [],
    deriveEventMessage(event) {
      if (!event) return undefined;
      if (event.type === 'assistant/message') return event.data.message;
      if (event.type === 'tool/result') {
        const m = event.data.message;
        return { role: 'tool', toolCallId: m.toolCallId, content: m.content, ...(m.isError ? { isError: true } : {}) };
      }
      if (event.type === 'system/message') return event.data.message;
      if (event.type === 'user/message') return { role: 'user', content: event.data.content, source: event.data.source };
      return undefined;
    },
    append(type, data, extra = {}) {
      const event = {
        seq: events.length,
        type,
        data,
        ...(extra.sourceEventSeqs ? { sourceEventSeqs: extra.sourceEventSeqs } : {}),
        ...(extra.surfaceOp ? { surfaceOp: extra.surfaceOp } : {}),
      };
      events.push(event);
      if (extra.surfaceOp === 'append') {
        surface.nodes.push(event.seq);
      } else if (extra.surfaceOp && typeof extra.surfaceOp === 'object' && extra.surfaceOp.op === 'replace') {
        const s = surface.nodes.indexOf(extra.surfaceOp.startSeq);
        const e = surface.nodes.indexOf(extra.surfaceOp.endSeq);
        if (s < 0 || e < s) throw new Error('invalid replace span');
        surface.nodes.splice(s, e - s + 1, event.seq);
        surface.replaceGeneration += 1;
      }
      return event;
    },
  };

  const measure = () => {
    const nodes = surface.nodes.map((seq) => ({
      seq,
      tokens: approxTokens(blocksToText(session.deriveEventMessage(events[seq])?.content)),
    }));
    return { nodes, totalTokens: nodes.reduce((a, b) => a + b.tokens, 0) };
  };

  const ctx = {
    on(name, fn) {
      hooks.set(name, fn);
    },
    provide() {},
    waterfall: (_n, _p, fb) => fb(),
    logger: { info() {}, warn() {} },
    sessions: { async flush() { return true; } },
    tokenMeter: { measure },
    llm: {
      resolveModelInfo: async () => ({ contextWindow: windowTokens, maxOutputTokens: 8192 }),
      async *stream(opts) {
        calls.push(opts);
        if (streamHandler) {
          const res = await streamHandler(opts, calls.length);
          if (res?.error) throw res.error;
          const text = typeof res === 'string' ? res : (res?.text ?? validSummaryText());
          yield { type: 'text-delta', text };
          yield { type: 'usage', usage: { inputTokens: res?.inputTokens ?? 900, outputTokens: res?.outputTokens ?? 180, totalTokens: 1080 } };
          yield { type: 'finish', kind: 'stop' };
          return;
        }
        yield { type: 'text-delta', text: validSummaryText() };
        yield { type: 'usage', usage: { inputTokens: 900, outputTokens: 180, totalTokens: 1080 } };
        yield { type: 'finish', kind: 'stop' };
      },
    },
  };

  const config = resolveConfig({
    archiveDir: join(root, 'archive'),
    language: 'en',
    auto: true,
    windowFallback: windowTokens,
    thresholdRatio,
    minimumReductionRatio: 0.2,
    headroomTokens: 4000,
    retainRatio: 0.12,
    maxTokens: 8192,
    preserveRecentUserTokens: 4096,
    summaryRetryCount: 1,
    summaryRetryDelayMs: 0,
    auditEnabled: false,
    postCompactReinjectEnabled: false,
    observationMaskingEnabled: false,
    persistedOutputEnabled: true,
    ...extraConfig,
  }).config;

  const engine = new WeaveCompactionEngine(ctx, config);
  engine.historyToolsAvailable = true;
  const agent = {
    session,
    inbox: { nextStep: [], nextTurn: [] },
    status: 'idle',
    options: { provider: 'deepseek', model: 'deepseek-chat', tools: [] },
    runMaintenance: (fn) => fn(new AbortController().signal),
  };

  const addSystem = (text) =>
    session.append('system/message', { message: { id: randomUUID(), role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' });
  const addUser = (text) =>
    session.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  const addAssistant = (text) =>
    session.append('assistant/message', { message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' } } }, { surfaceOp: 'append' });
  const addCheckpoint = (text) => {
    const orig = session.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Keep core constraint.' }], source: { kind: 'user' } });
    const cpId = `cp-${randomUUID().slice(0, 8)}`;
    const cp = session.append(
      'user/message',
      {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: {
          kind: 'compact-checkpoint',
          compactionId: cpId,
          preserved: preservedForSource([{ seq: orig.seq, blocks: orig.data.content }]),
          progressFacts: { version: 2, sources: [] },
        },
      },
      { surfaceOp: 'append' },
    );
    session.append('compaction/summary', { compactionId: cpId, shadowedSeqs: [orig.seq] });
    return cp;
  };
  const addToolPair = (toolName, target, body, { isError = false } = {}) => {
    const callId = `call-${randomUUID()}`;
    const argsObj = toolName === 'bash' ? { command: target } : { path: target };
    const callEvent = session.append('tool/call', { callId, name: toolName, arguments: JSON.stringify(argsObj) });
    session.append(
      'assistant/message',
      {
        message: {
          id: randomUUID(),
          role: 'assistant',
          content: [{ type: 'tool-call', callId, toolName, args: argsObj }],
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
        },
      },
      { surfaceOp: 'append' },
    );
    const resultEvent = session.append(
      'tool/result',
      {
        message: {
          role: 'tool',
          toolCallId: callId,
          content: [{ type: 'text', text: body }],
          ...(isError ? { isError: true } : {}),
          source: { kind: 'tool-result', callId },
        },
      },
      { surfaceOp: 'append', sourceEventSeqs: [callEvent.seq] },
    );
    return { callEvent, resultEvent };
  };

  return {
    session,
    surface,
    hooks,
    calls,
    engine,
    agent,
    measure,
    emitHook: async (name, ...args) => hooks.get(name)?.(...args),
    addSystem,
    addUser,
    addAssistant,
    addCheckpoint,
    addToolPair,
  };
}

async function settleSessionMemory(engine, sessionId) {
  for (let i = 0; i < 30; i += 1) {
    const scheduling = engine.sessionMemory._scheduling.has(sessionId);
    const entry = engine.sessionMemory.inFlight.get(sessionId);
    if (!scheduling && !entry) break;
    if (entry?.promise) await entry.promise.catch(() => {});
    else await new Promise((r) => setImmediate(r));
  }
}

// ── Module 1 Tests: Dynamic Single-Span Checkpoint Estimate & Trace ok:false ──

await test('module1-dynamic-estimate-single-span-selection-respects-gates-and-trace-ok', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-p2-m1-'));
  try {
    const h = createHarness(root, {
      windowTokens: 52000,
      thresholdRatio: 0.7,
      extraConfig: { cacheMaxCheckpoints: 4, cacheMinSavingsTokens: 2048 },
    });
    h.addSystem('System');
    h.addCheckpoint('## 1. Primary Request and Intent\nOld checkpoint.\n' + 'x'.repeat(2000));
    h.addUser('Keep requirement A.');
    h.addAssistant('Done A. '.repeat(600));
    h.addUser('Short follow up 1.');
    h.addAssistant('Out1. '.repeat(4000));
    h.addUser('Short follow up 2.');
    h.addAssistant('Out2. '.repeat(4000));
    h.addUser('Short follow up 3.');
    h.addAssistant('Out3. '.repeat(4000));
    h.addUser('Tail prompt');
    h.addAssistant('Tail response.');

    const before = h.measure();
    const reductionTarget = before.totalTokens - 8000;
    const baseEvents = [];
    const baseRange = withStageTraceContext(
      { enabled: true, onEvent: (e) => baseEvents.push(e) },
      () => selectCachePreservingRange(h.session, before, 1500, h.engine.config, reductionTarget, { dynamicEstimate: false }),
    );
    const dynEvents = [];
    const dynRange = withStageTraceContext(
      { enabled: true, onEvent: (e) => dynEvents.push(e) },
      () => selectCachePreservingRange(h.session, before, 1500, h.engine.config, reductionTarget, { dynamicEstimate: true }),
    );

    const endBase = baseEvents.find((e) => e.stage === 'selectCachePreservingRange' && e.phase === 'end');
    assert.equal(baseRange, null);
    assert.equal(endBase?.ok, false);
    assert.equal(endBase?.reason, 'insufficient-saving');

    assert.ok(dynRange, 'dynamic single-span estimate should rescue medium-span cache preservation');
    const endDyn = dynEvents.find((e) => e.stage === 'selectCachePreservingRange' && e.phase === 'end');
    assert.equal(endDyn?.ok, true);
    assert.equal(endDyn?.estimateMode, 'dynamic');
    assert.equal(endDyn?.optionalTailFloorTokens, 0);

    // Continuation must ignore dynamicEstimate even if passed
    const contEvents = [];
    const contRange = withStageTraceContext(
      { enabled: true, onEvent: (e) => contEvents.push(e) },
      () =>
        selectCachePreservingRange(h.session, before, 1500, h.engine.config, reductionTarget, {
          dynamicEstimate: true,
          continuation: true,
        }),
    );
    assert.equal(contRange, null);
    assert.equal(contEvents.find((e) => e.stage === 'selectCachePreservingRange' && e.phase === 'end')?.ok, false);

    // Checkpoint cap still strictly rejects under dynamicEstimate
    h.addCheckpoint('cp 2');
    h.addCheckpoint('cp 3');
    h.addCheckpoint('cp 4');
    const capEvents = [];
    const capRange = withStageTraceContext(
      { enabled: true, onEvent: (e) => capEvents.push(e) },
      () => selectCachePreservingRange(h.session, h.measure(), 1500, h.engine.config, 1000, { dynamicEstimate: true }),
    );
    assert.equal(capRange, null);
    assert.equal(capEvents.find((e) => e.stage === 'selectCachePreservingRange' && e.phase === 'end')?.reason, 'checkpoint-cap');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('module1-local-checkpoint-budget-sheds-optional-reinject-tails-before-user-constraints', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-p2-m1b-'));
  try {
    const h = createHarness(root);
    const workFile = join(root, 'big-context.js');
    await writeFile(workFile, 'export const data = "' + 'z'.repeat(5500) + '";\n', 'utf8');
    const u = h.addUser(`Please inspect ${workFile} and ALWAYS preserve Rule X9.`);
    h.addAssistant('Inspected carefully. '.repeat(300));
    const traceEvents = [];
    let measuredInfo = null;
    const builtBlocks = withStageTraceContext({ enabled: true, onEvent: (e) => traceEvents.push(e) }, () =>
      buildSpanCheckpointWithMetadata(h.engine, {
        session: h.session,
        shadowedSeqs: [u.seq, u.seq + 1],
        policy: { ...h.engine.config, postCompactReinjectEnabled: true, diskLivenessCheck: false },
        compactionId: 'cmp-tight-1',
        summaryBlocks: [{ type: 'text', text: validSummaryText('Always preserve Rule X9.') }],
        summaryText: validSummaryText('Always preserve Rule X9.'),
        preserved: preservedForSource([{ seq: u.seq, blocks: u.data.content }]),
        workReport: null,
        progress: null,
        shadowedTokenCount: 2000,
        shadowedCanonicalBytes: 8000,
        onReinjectMeasured: (info) => { measuredInfo = info; },
        localCheckpointBudgetTokens: 280,
      }),
    );
    assert.ok(Array.isArray(builtBlocks) && builtBlocks.length >= 1);
    assert.ok(measuredInfo && measuredInfo.checkpointTokens < 2000);
    const cpText = blocksToText(builtBlocks);
    assert.match(cpText, /Always preserve Rule X9\./);
    const foldEv = traceEvents.find((e) => e.stage === 'checkpointOptionalTail');
    assert.ok(foldEv);
    assert.ok(['shrunk-active', 'no-active', 'bare'].includes(foldEv.tier));
    assert.equal(h.engine.config.postCompactReinjectEnabled !== undefined, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── Module 2 Tests: sessionMemoryMode, JIT Pre-Warm, & Slow-Compaction Nudge ─

await test('module2-session-memory-mode-ssot-migration-and-presets', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-p2-m2cfg-'));
  try {
    assert.equal(DEFAULT_CONFIG.sessionMemoryMode, 'jit');
    assert.equal(DEFAULT_CONFIG.sessionMemoryEnabled, true);
    assert.deepEqual(SESSION_MEMORY_MODES, ['off', 'jit', 'continuous']);
    assert.equal(resolveSessionMemoryMode({}), 'jit');
    assert.equal(resolveSessionMemoryMode({ sessionMemoryEnabled: false }), 'off');
    assert.equal(resolveSessionMemoryMode({ sessionMemoryMode: 'off' }), 'off');
    assert.equal(resolveSessionMemoryMode({ sessionMemoryEnabled: true }), 'continuous');
    assert.equal(resolveSessionMemoryMode({ sessionMemoryMode: 'jit', sessionMemoryEnabled: false }), 'jit');

    // Legacy file with only sessionMemoryEnabled: true migrates to 'continuous' while staying sparse on disk until explicitly touched
    const file = join(root, 'summary-config.json');
    await writeFile(file, JSON.stringify({ version: 1, sessionMemoryEnabled: true }), 'utf8');
    const disk = readSummaryConfig(file, { strict: true });
    assert.equal(disk.sessionMemoryEnabled, true);
    const merged = mergeSummaryConfig({}, disk);
    assert.equal(merged.sessionMemoryMode, 'continuous');
    assert.equal(merged.sessionMemoryEnabled, true);

    // Explicitly setting sessionMemoryMode: 'jit' updates both cleanly
    await handleSummaryConfigRpc({ method: 'set', params: { sessionMemoryMode: 'jit' } }, file);
    const afterJit = readSummaryConfig(file, { strict: true });
    assert.equal(afterJit.sessionMemoryMode, 'jit');
    assert.equal(afterJit.sessionMemoryEnabled, true);

    // Experience presets alignment
    assert.equal(EXPERIENCE_PRESET_KEYS.length, 14);
    const byId = Object.fromEntries(EXPERIENCE_PRESETS.map((p) => [p.id, p]));
    assert.equal(byId.balanced.hasBackgroundCost, true);
    assert.equal(byId.balanced.values.sessionMemoryMode, 'jit');
    assert.equal(byId.balanced.values.sessionMemoryEnabled, true);
    assert.equal(byId['cost-control'].hasBackgroundCost, false);
    assert.equal(byId['cost-control'].values.sessionMemoryMode, 'off');
    assert.equal(byId['cost-control'].values.sessionMemoryEnabled, false);
    assert.equal(byId['fast-long'].values.sessionMemoryMode, 'jit');
    assert.equal(byId['fast-long'].values.sessionMemoryEnabled, true);

    // Policy override sync via modelPolicies & resolveConfig
    const resolvedJit = resolveConfig({ sessionMemoryMode: 'jit' }).config;
    assert.equal(resolvedJit.sessionMemoryMode, 'jit');
    assert.equal(resolvedJit.sessionMemoryEnabled, true);
    const pol = resolveTargetPolicy(
      { ...DEFAULT_CONFIG, modelPolicies: [{ provider: 'deepseek', model: 'deepseek-chat', sessionMemoryMode: 'jit' }] },
      'deepseek',
      'deepseek-chat',
    );
    assert.equal(pol.sessionMemoryMode, 'jit');
    assert.equal(pol.sessionMemoryEnabled, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('module2-jit-gates-trigger-filter-stage1-shortcircuit-stream-cap-cooldown-and-scoped-invalidation', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-p2-m2jit-'));
  try {
    // A. Trigger filter, pending-input, below high-water, and turn/end + UNSUPPORTED_REASONING_EFFORT strict 1-stream cap
    let attempt = 0;
    const h = createHarness(root, {
      windowTokens: 100000,
      thresholdRatio: 0.8,
      extraConfig: {
        sessionMemoryMode: 'jit',
        sessionMemoryMinTokens: 10000,
        sessionMemoryCooldownMs: 0,
        sessionMemoryMaxCallsPerSession: 8,
        summaryReasoningEffort: 'high',
      },
      streamHandler: () => {
        attempt += 1;
        if (attempt === 1) {
          const err = new Error('unsupported effort');
          err.code = 'UNSUPPORTED_REASONING_EFFORT';
          throw err;
        }
        return validSummaryText('Keep CRC32.');
      },
    });
    h.addSystem('System');
    h.addUser('Rule: keep CRC32 intact.');
    h.addAssistant('Initial work. '.repeat(800));

    // 1. Below 90% high-water -> 0 calls on idle
    const traceLow = [];
    await withStageTraceContext({ enabled: true, onEvent: (e) => traceLow.push(e) }, async () => {
      await h.emitHook('agent/status', { agent: h.agent, status: 'idle' });
      await settleSessionMemory(h.engine, h.session.id);
    });
    assert.equal(h.calls.length, 0);
    assert.equal(traceLow.some((e) => e.stage === 'sessionMemorySchedule' && e.reason === 'below-high-water'), true);

    // Grow above 90% high-water (threshold = 80,000, highWater = 72,000)
    while (h.measure().totalTokens < 73000) {
      h.addUser('Continue work.');
      h.addAssistant('Verbose working output. '.repeat(900));
    }

    // 2. agent/post-step MUST still be blocked in jit mode (avoid duplicate trigger with step/end)
    const traceStep = [];
    await withStageTraceContext({ enabled: true, onEvent: (e) => traceStep.push(e) }, async () => {
      await h.emitHook('agent/post-step', { agent: h.agent, session: h.session });
      await settleSessionMemory(h.engine, h.session.id);
    });
    assert.equal(h.calls.length, 0);
    assert.equal(traceStep.filter((e) => e.stage === 'sessionMemorySchedule' && e.reason === 'jit-trigger-blocked').length, 1);

    // 3. pending-input blocks schedule cleanly
    h.agent.inbox.nextStep.push({ role: 'user', content: [{ type: 'text', text: 'queued' }] });
    const traceInbox = [];
    await withStageTraceContext({ enabled: true, onEvent: (e) => traceInbox.push(e) }, async () => {
      await h.emitHook('agent/status', { agent: h.agent, status: 'idle' });
      await settleSessionMemory(h.engine, h.session.id);
    });
    assert.equal(h.calls.length, 0);
    assert.equal(traceInbox.some((e) => e.reason === 'pending-input'), true);
    h.agent.inbox.nextStep.length = 0;

    // 4. turn/end triggers JIT once; UNSUPPORTED_REASONING_EFFORT counts 1 stream call and blocks retry fallback!
    await h.emitHook('session/event', h.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    await settleSessionMemory(h.engine, h.session.id);
    assert.equal(h.calls.length, 1, 'JIT strict 1-stream-call cap must prevent reasoning fallback 2nd dispatch');
    assert.equal(h.engine.sessionMemoryStatusFor(h.session.id).mode, 'jit');
    assert.equal(h.engine.sessionMemoryStatusFor(h.session.id).maxCalls, 1);

    // B. Stage-1 short-circuit (0 LLM calls when observation-mask alone reaches reductionTarget)
    const rootB = join(root, 'stage1');
    await mkdir(rootB, { recursive: true });
    const hStage1 = createHarness(rootB, {
      windowTokens: 100000,
      thresholdRatio: 0.8,
      extraConfig: {
        sessionMemoryMode: 'jit',
        observationMaskingEnabled: true,
        observationMaskThresholdChars: 4000,
      },
    });
    hStage1.addSystem('System');
    hStage1.addUser('Rule: validate outputs.');
    for (let t = 0; t < 20; t += 1) {
      hStage1.session.append('turn/start', { turn: t + 1 });
      hStage1.addUser(`Step ${t}`);
      hStage1.addToolPair('bash', 'npm test', `PASS suite ${t}\n` + 'x'.repeat(16000));
      hStage1.addAssistant(`Done ${t}`);
    }
    const traceS1 = [];
    await withStageTraceContext({ enabled: true, onEvent: (e) => traceS1.push(e) }, async () => {
      await hStage1.emitHook('agent/status', { agent: hStage1.agent, status: 'idle' });
      await settleSessionMemory(hStage1.engine, hStage1.session.id);
    });
    assert.equal(hStage1.calls.length, 0);
    assert.equal(traceS1.some((e) => e.stage === 'sessionMemorySchedule' && e.reason === 'stage1-sufficient'), true);

    // C. Tail-spill outside coveredSeqs preserves warm JIT candidate & reuses it on compaction
    const rootC = join(root, 'spill');
    await mkdir(rootC, { recursive: true });
    const hReuse = createHarness(rootC, {
      windowTokens: 100000,
      thresholdRatio: 0.8,
      extraConfig: { sessionMemoryMode: 'jit', sessionMemoryCooldownMs: 0, retainRatio: 0.1 },
    });
    hReuse.addSystem('System');
    hReuse.addUser('Rule: keep checksums.');
    while (hReuse.measure().totalTokens < 72000) {
      hReuse.addUser(`Turn ${hReuse.surface.nodes.length}`);
      hReuse.addAssistant('Analysis block. '.repeat(900));
    }
    await hReuse.emitHook('agent/status', { agent: hReuse.agent, status: 'idle' });
    await settleSessionMemory(hReuse.engine, hReuse.session.id);
    assert.equal(hReuse.calls.length, 1);
    assert.equal(hReuse.engine.sessionMemoryStatusFor(hReuse.session.id).ready, true);

    // Now spill oversized tail tool output strictly AFTER coveredSeqs -> candidate must stay ready and get reused!
    hReuse.session.append('turn/start', { turn: 99 });
    hReuse.addToolPair('bash', 'npm run build', Array.from({ length: 40 }, (_, k) => `dist/chunk-${k}.js built`).join('\n') + '\n' + 'b'.repeat(33500));
    await hReuse.engine._spillTailToolOutputs(hReuse.agent, new AbortController().signal);
    assert.equal(hReuse.engine.sessionMemoryStatusFor(hReuse.session.id).ready, true);
    while (hReuse.measure().totalTokens < 82500) {
      hReuse.addUser('Finish step.');
      hReuse.addAssistant('Tail growth. '.repeat(900));
    }
    const callsBeforeCompact = hReuse.calls.length;
    const compactRes = await hReuse.engine.compactIfNeeded(hReuse.agent, 'pressure');
    assert.ok(['exact', 'prefix'].includes(compactRes?.sessionMemoryReused), `expected sessionMemoryReused, got ${compactRes?.sessionMemoryReused}`);
    assert.equal(hReuse.calls.length, callsBeforeCompact, 'reusing JIT candidate must require 0 extra foreground LLM calls');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('module2-slow-compaction-nudge-rpc-gating-and-client-zh-en-actions', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-p2-nudge-'));
  try {
    const cfgPath = join(root, 'summary-config.json');
    const archiveDir = join(root, 'archive');
    const rpcs = new Map();
    const hooks = new Map();
    const mockSession = {
      id: 'sess-nudge-1',
      surface: { nodes: [], replaceGeneration: 0 },
      snapshotEvents: () => [],
    };
    const mockCtx = {
      get(name) {
        if (name === 'sessions') return { get: (id) => (id === mockSession.id ? mockSession : null) };
        if (name === 'webServer') {
          return {
            register: (route) => {
              rpcs.set(route.path, route.handler);
              return () => {};
            },
          };
        }
        return undefined;
      },
      inject(deps, cb) {
        const services = {};
        for (const dep of deps) {
          services[dep] = this.get(dep);
        }
        const host = {
          ...this,
          ...services,
          effect: (ef) => ef(),
        };
        if (Object.values(services).every((v) => v !== undefined)) {
          return cb(host);
        }
        return () => {};
      },
      effect: (ef) => ef(),
      on(name, fn) { hooks.set(name, fn); },
      provide() {},
      logger: { info() {}, warn() {} },
    };

    const dispose = pluginDefault.apply(mockCtx, {
      configPath: cfgPath,
      archiveDir,
      disableHook: true,
    });
    try {
      const rpcHandler = rpcs.get('/plugins/dsh-compaction-weave/rpc');
      assert.ok(rpcHandler, 'expected plugin HTTP RPC route');

      // Inspect CompactionProgressCard in client.js in both zh & en
      const clientSource = readFileSync(join(ROOT_DIR, 'lib/client.js'), 'utf8');
      for (const language of ['zh', 'en']) {
        let stateIndex = 0;
        let effectIndex = 0;
        const states = [];
        const effects = [];
        let DockCard = null;
        let dicts = null;
        const rpcCalls = [];
        let statusStub = {
          active: false,
          phase: 'done',
          trigger: 'pressure',
          elapsedMs: 14500,
          reusedSessionMemory: false,
          sessionMemory: { mode: 'off', enabled: false, ready: false, inFlight: false, callsUsed: 0, maxCalls: 8, lastReason: null },
          slowCompactionNudge: { elapsedMs: 14500, elapsedSec: '15' },
          engineActive: true,
        };

        const ReactMock = {
          createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
          useState: (init) => {
            const idx = stateIndex++;
            if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
            return [states[idx], (v) => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
          },
          useEffect: (cb, deps) => {
            const idx = effectIndex++;
            const prev = effects[idx];
            const changed =
              !prev ||
              !Array.isArray(deps) ||
              !Array.isArray(prev.deps) ||
              deps.length !== prev.deps.length ||
              deps.some((d, j) => !Object.is(d, prev.deps[j]));
            if (changed) effects[idx] = { cb, deps: Array.isArray(deps) ? [...deps] : null, pending: true };
          },
        };
        let mod;
        const pending = new Set();
        vm.runInNewContext(clientSource, {
          window: {
            __ModuleLoader__: {
              load: (decl) => {
                mod = decl.factory(() => ReactMock);
              },
            },
          },
          console,
          AbortController,
          setTimeout: () => 1,
          clearTimeout: () => {},
          fetch: (_url, opts) => {
            const payload = JSON.parse(opts.body);
            rpcCalls.push(payload);
            const p = (async () => {
              if (payload.method === 'status') {
                return { status: 200, text: async () => JSON.stringify({ ok: true, value: statusStub }) };
              }
              const value = await handleSummaryConfigRpc(payload, cfgPath);
              return { status: 200, text: async () => JSON.stringify({ ok: true, value }) };
            })();
            pending.add(p);
            void p.finally(() => pending.delete(p));
            return p;
          },
        });
        mod.apply({
          slots: {
            inject: (_n, cb) => cb(),
            register: (desc, comp) => {
              if (desc.id === 'compaction-weave-progress') DockCard = comp;
              return () => {};
            },
          },
          effect: (cb) => cb(),
          locale: {
            register: (_ns, values) => { dicts = values; return () => {}; },
            bind: () => (k) => dicts[language][k],
          },
        });
        const renderDock = () => {
          stateIndex = 0;
          effectIndex = 0;
          const tree = DockCard({ sessionId: mockSession.id });
          for (const ef of effects) {
            if (ef?.pending) { ef.pending = false; ef.cb(); }
          }
          return tree;
        };
        const settleDock = async () => {
          for (let i = 0; i < 4; i += 1) {
            if (pending.size > 0) await Promise.all([...pending]);
            await new Promise((r) => setImmediate(r));
            renderDock();
          }
          return renderDock();
        };
        const findAll = (n, pred, acc = []) => {
          if (!n || typeof n !== 'object') return acc;
          if (Array.isArray(n)) {
            for (const c of n) findAll(c, pred, acc);
            return acc;
          }
          if (pred(n)) acc.push(n);
          for (const c of n.children ?? []) findAll(c, pred, acc);
          return acc;
        };
        const textOf = (n) => {
          if (typeof n === 'string' || typeof n === 'number') return String(n);
          if (Array.isArray(n)) return n.map(textOf).join(' ');
          return (n?.children ?? []).map(textOf).join(' ');
        };

        const tree = await settleDock();
        const row = findAll(tree, (n) => n.props?.['data-compaction-section'] === 'slow-nudge')[0];
        assert.ok(row, `slow-nudge row must render for ${language}`);
        const rowText = textOf(row);
        if (language === 'zh') {
          assert.match(rowText, /本次压缩耗时 15 秒.*临门单次预热.*可能增加 API 用量/);
        } else {
          assert.match(rowText, /This compaction took 15s.*Just-in-time single pre-warm.*may increase API usage/);
        }

        // Click 1-click JIT enable button
        const enableBtn = findAll(row, (n) => n.props?.['data-action'] === 'enable-session-memory-jit')[0];
        assert.ok(enableBtn);
        enableBtn.props.onClick();
        const afterClickTree = await settleDock();
        assert.equal(findAll(afterClickTree, (n) => n.props?.['data-compaction-section'] === 'slow-nudge').length, 0);
        const disk = readSummaryConfig(cfgPath, { strict: true });
        assert.equal(disk.sessionMemoryMode, 'jit');
        assert.equal(disk.sessionMemoryEnabled, true);
        assert.equal(disk.slowCompactionNudgeDismissed, true);

        // Reset disk config for second pass
        await writeFile(cfgPath, JSON.stringify({ version: 1 }), 'utf8');
      }

      // Verify permanent dismiss button persists slowCompactionNudgeDismissed without enabling JIT
      let stIdx = 0;
      let efIdx = 0;
      const dStates = [];
      const dEffects = [];
      let DockDismiss = null;
      const dPending = new Set();
      let dMod;
      vm.runInNewContext(clientSource, {
        window: {
          __ModuleLoader__: {
            load: (decl) => {
              dMod = decl.factory(() => ({
                createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
                useState: (init) => {
                  const idx = stIdx++;
                  if (!(idx in dStates)) dStates[idx] = typeof init === 'function' ? init() : init;
                  return [dStates[idx], (v) => { dStates[idx] = typeof v === 'function' ? v(dStates[idx]) : v; }];
                },
                useEffect: (cb, deps) => {
                  const idx = efIdx++;
                  const prev = dEffects[idx];
                  const changed =
                    !prev ||
                    !Array.isArray(deps) ||
                    !Array.isArray(prev.deps) ||
                    deps.length !== prev.deps.length ||
                    deps.some((d, j) => !Object.is(d, prev.deps[j]));
                  if (changed) dEffects[idx] = { cb, deps: Array.isArray(deps) ? [...deps] : null, pending: true };
                },
              }));
            },
          },
        },
        console,
        AbortController,
        setTimeout: () => 1,
        clearTimeout: () => {},
        fetch: (_url, opts) => {
          const payload = JSON.parse(opts.body);
          const p = (async () => {
            if (payload.method === 'status') {
              return {
                status: 200,
                text: async () =>
                  JSON.stringify({
                    ok: true,
                    value: {
                      active: false,
                      phase: 'done',
                      trigger: 'pressure',
                      elapsedMs: 15000,
                      reusedSessionMemory: false,
                      sessionMemory: { mode: 'off', enabled: false, ready: false, inFlight: false, callsUsed: 0, maxCalls: 8 },
                      slowCompactionNudge: { elapsedMs: 15000, elapsedSec: '15' },
                      engineActive: true,
                    },
                  }),
              };
            }
            const value = await handleSummaryConfigRpc(payload, cfgPath);
            return { status: 200, text: async () => JSON.stringify({ ok: true, value }) };
          })();
          dPending.add(p);
          void p.finally(() => dPending.delete(p));
          return p;
        },
      });
      let dDicts = null;
      dMod.apply({
        slots: {
          inject: (_n, cb) => cb(),
          register: (desc, comp) => { if (desc.id === 'compaction-weave-progress') DockDismiss = comp; return () => {}; },
        },
        effect: (cb) => cb(),
        locale: { register: (_ns, v) => { dDicts = v; return () => {}; }, bind: () => (k) => dDicts.en[k] },
      });
      const renderDismiss = () => {
        stIdx = 0; efIdx = 0;
        const tree = DockDismiss({ sessionId: mockSession.id });
        for (const ef of dEffects) { if (ef?.pending) { ef.pending = false; ef.cb(); } }
        return tree;
      };
      for (let i = 0; i < 4; i += 1) {
        renderDismiss();
        if (dPending.size > 0) await Promise.all([...dPending]);
        await new Promise((r) => setImmediate(r));
      }
      const dTree = renderDismiss();
      const findBtn = (n) => {
        if (!n || typeof n !== 'object') return null;
        if (Array.isArray(n)) {
          for (const c of n) { const f = findBtn(c); if (f) return f; }
          return null;
        }
        if (n.props?.['data-action'] === 'dismiss-slow-nudge') return n;
        for (const c of n.children ?? []) { const f = findBtn(c); if (f) return f; }
        return null;
      };
      const dismissBtn = findBtn(dTree);
      assert.ok(dismissBtn);
      dismissBtn.props.onClick();
      if (dPending.size > 0) await Promise.all([...dPending]);
      await new Promise((r) => setImmediate(r));
      const dismissedDisk = readSummaryConfig(cfgPath, { strict: true });
      assert.equal(dismissedDisk.slowCompactionNudgeDismissed, true);
      assert.equal(dismissedDisk.sessionMemoryMode, undefined);
    } finally {
      dispose?.();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── Module 3 Tests: persisted-output Categories & DSH Exit-Code Guardrails ───

await test('module3-persisted-output-categories-dsh-exit-codes-explicit-override-and-zero-prefix-bust', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-p2-m3-'));
  try {
    // 1. Default thresholds stay conservatively at 32768 across every category
    for (const val of Object.values(DEFAULT_PERSISTED_OUTPUT_CATEGORY_THRESHOLDS)) {
      assert.equal(val, DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS);
    }

    const passLog = Array.from({ length: 120 }, (_, i) => `PASS test/suite-${i}.mjs (14ms)`).join('\n') + '\n' + ' '.repeat(25000);
    const buildLog = Array.from({ length: 480 }, (_, i) => `Compiling module-${i} -> dist/chunk-${i}.js (21.4 KiB)`).join('\n');
    const searchLog = Array.from({ length: 120 }, (_, i) => `src/module-${i}/index.ts:${i + 1}:matched symbol`).join('\n') + '\n' + 's'.repeat(23000);
    const dshFailZeroFlag = `${passLog.slice(0, 25000)}\n[exit code: 1]`;
    const zeroExitHiddenFail = `AssertionError: expected 1 to equal 2\nFAIL test/auth.mjs\n${'x'.repeat(25000)}\n[exit code: 0]`;
    const zeroExitUnknown = `${'plain output '.repeat(2100)}\n[exit code: 0]`;
    const codeText = Array.from({ length: 140 }, (_, i) => `export function fn_${i}(x) {\n  return x + ${i};\n}`).join('\n') + ' '.repeat(22000);

    assert.equal(classifyPersistedOutputCategory(passLog, { toolName: 'bash', isError: false }).category, 'test-pass-flood');
    assert.equal(classifyPersistedOutputCategory(buildLog, { toolName: 'bash', isError: false }).category, 'build-log');
    assert.equal(classifyPersistedOutputCategory(searchLog, { toolName: 'grep', isError: false }).category, 'search-list');
    assert.equal(classifyPersistedOutputCategory(passLog, { toolName: 'bash', isError: true }).category, 'error-or-failure');
    assert.equal(classifyPersistedOutputCategory(dshFailZeroFlag, { toolName: 'bash', isError: false }).category, 'error-or-failure');
    assert.equal(classifyPersistedOutputCategory(zeroExitHiddenFail, { toolName: 'bash', isError: false }).category, 'error-or-failure');
    assert.equal(classifyPersistedOutputCategory(zeroExitUnknown, { toolName: 'bash', isError: false }).category, 'unknown');
    assert.equal(classifyPersistedOutputCategory(codeText, { toolName: 'read_file', isError: false }).category, 'code');

    const h = createHarness(root);
    h.addSystem('System');
    const oldUser = h.addUser('Earlier user turn');
    h.session.append('turn/start', { turn: 1 });
    h.addToolPair('bash', 'npm test', passLog);
    // Emit a single assistant multi-tool batch at the unsent tail containing pass flood + failed command + code
    const cPass = h.session.append('tool/call', { callId: 'c-pass', name: 'bash', arguments: '{"command":"npm test"}' });
    const cFail = h.session.append('tool/call', { callId: 'c-fail', name: 'bash', arguments: '{"command":"npm test"}' });
    const cCode = h.session.append('tool/call', { callId: 'c-code', name: 'read_file', arguments: '{"path":"index.js"}' });
    h.session.append(
      'assistant/message',
      {
        message: {
          id: randomUUID(),
          role: 'assistant',
          content: [
            { type: 'tool-call', callId: 'c-pass', toolName: 'bash', args: { command: 'npm test' } },
            { type: 'tool-call', callId: 'c-fail', toolName: 'bash', args: { command: 'npm test' } },
            { type: 'tool-call', callId: 'c-code', toolName: 'read_file', args: { path: 'index.js' } },
          ],
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
        },
      },
      { surfaceOp: 'append' },
    );
    const tailPass = {
      resultEvent: h.session.append(
        'tool/result',
        { message: { role: 'tool', toolCallId: 'c-pass', content: [{ type: 'text', text: passLog }], source: { kind: 'tool-result', callId: 'c-pass' } } },
        { surfaceOp: 'append', sourceEventSeqs: [cPass.seq] },
      ),
    };
    const tailFail = {
      resultEvent: h.session.append(
        'tool/result',
        { message: { role: 'tool', toolCallId: 'c-fail', content: [{ type: 'text', text: dshFailZeroFlag }], source: { kind: 'tool-result', callId: 'c-fail' } } },
        { surfaceOp: 'append', sourceEventSeqs: [cFail.seq] },
      ),
    };
    const tailCode = {
      resultEvent: h.session.append(
        'tool/result',
        { message: { role: 'tool', toolCallId: 'c-code', content: [{ type: 'text', text: codeText }], source: { kind: 'tool-result', callId: 'c-code' } } },
        { surfaceOp: 'append', sourceEventSeqs: [cCode.seq] },
      ),
    };
    assert.ok(tailCode.resultEvent.seq > tailFail.resultEvent.seq);

    // Conservative default (32768): none of the ~28K outputs spill
    const defaultPlan = planPersistedOutput(h.session, {
      compactionId: 'cmp-p2-m3',
      thresholdChars: DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS,
    });
    assert.equal(defaultPlan, null);

    // Explicit config override must override category experiment unconditionally
    const expThresholds = {
      ...DEFAULT_PERSISTED_OUTPUT_CATEGORY_THRESHOLDS,
      'test-pass-flood': PERSISTED_OUTPUT_CATEGORY_CANDIDATE_CHARS,
      'build-log': PERSISTED_OUTPUT_CATEGORY_CANDIDATE_CHARS,
      'search-list': PERSISTED_OUTPUT_CATEGORY_CANDIDATE_CHARS,
    };
    const explicitPlan = planPersistedOutput(h.session, {
      compactionId: 'cmp-p2-m3',
      thresholdChars: DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS,
      explicitThreshold: true,
      categoryThresholds: expThresholds,
    });
    assert.equal(explicitPlan, null);

    // Experiment mode (explicitThreshold: false) spills ONLY tailPass (~28K >= 24576), preserves old + tailFail + tailCode
    const expPlan = planPersistedOutput(h.session, {
      compactionId: 'cmp-p2-m3',
      thresholdChars: DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS,
      explicitThreshold: false,
      categoryThresholds: expThresholds,
    });
    assert.ok(expPlan);
    assert.equal(expPlan.targets.length, 1);
    assert.equal(expPlan.targets[0].seq, tailPass.resultEvent.seq);
    assert.equal(expPlan.entriesTelemetry[0].category, 'test-pass-flood');
    assert.ok(expPlan.entriesTelemetry[0].originalChars > 24576);
    assert.ok(expPlan.entriesTelemetry[0].originalBytes >= expPlan.entriesTelemetry[0].originalChars);
    assert.ok(expPlan.entriesTelemetry[0].originalEstimatedTokens > 5000);
    assert.equal(tailFail.resultEvent.seq > tailPass.resultEvent.seq, true);

    // Prefix cache untouched on commitPersistedOutput
    const prefixSnapBefore = h.surface.nodes.slice(0, h.surface.nodes.indexOf(tailPass.resultEvent.seq));
    const archive = new CompactionArchive({ root: join(root, 'archive') });
    const commitRes = await withStageTraceContext({ enabled: true, onEvent: () => {} }, () =>
      commitPersistedOutput({ session: h.session, plan: expPlan, archive }),
    );
    assert.equal(commitRes?.maskedCount, 1);
    assert.deepEqual(commitRes?.maskedSeqs, [tailPass.resultEvent.seq]);
    const prefixSnapAfter = h.surface.nodes.slice(0, prefixSnapBefore.length);
    assert.deepEqual(prefixSnapAfter, prefixSnapBefore, 'persisted-output must never mutate warm prefix before spilled tail');
    assert.equal(h.session.eventAt(oldUser.seq).seq, oldUser.seq);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── Module 4 Test: Paired Live Harness Self-Test (Offline) ──────────────────

await test('module4-paired-live-harness-selftest-and-tools-parity-enforcement', async () => {
  // Release sourceEntries must strictly exclude dev/eval scripts
  assert.equal(sourceEntries.includes('scripts'), false);
  assert.equal(sourceEntries.includes('scripts/acon-prompt-eval.mjs'), false);
  assert.equal(sourceEntries.includes('scripts/phase2-v070-experiments.mjs'), false);

  const harnessPath = resolve(ROOT_DIR, 'scripts/phase2-v070-experiments.mjs');
  if (!existsSync(harnessPath)) {
    return;
  }
  const { computeUntouchedPrefixMetrics, runSelfTest: runExperimentsSelfTest } = await import(
    pathToFileURL(harnessPath).href
  );
  const selfTest = await runExperimentsSelfTest();
  assert.equal(selfTest.passed, 1);
  assert.equal(selfTest.failed, 0);
  assert.equal(selfTest.offlineOnly, true);
  assert.equal(selfTest.toolsParityEnforced, true);
  assert.equal(selfTest.liveExp1GeometryVerified, '6/6');

  // Verify computeUntouchedPrefixMetrics includes [cpIdx+1 .. selectedRange.start-1] retained prefix nodes
  const beforeNodes = [0, 1, 2, 3, 4, 5];
  const beforeMeasurement = {
    nodes: [
      { seq: 0, tokens: 100 },
      { seq: 1, tokens: 500 }, // cpIdx = 1
      { seq: 2, tokens: 700 }, // retained after cpIdx before selectedRange.start
      { seq: 3, tokens: 800 }, // selectedRange.start = 3
      { seq: 4, tokens: 900 },
      { seq: 5, tokens: 200 },
    ],
  };
  const prefixMetrics = computeUntouchedPrefixMetrics(beforeNodes, beforeMeasurement, 1, { start: 3, end: 4 });
  assert.equal(prefixMetrics.startIdx, 3);
  assert.equal(prefixMetrics.prefixEndIdx, 3);
  assert.equal(prefixMetrics.prefixTokensBefore, 1300); // 100 + 500 + 700 (includes [cpIdx+1 .. start-1])
});

await test('phase3-evidence-locked-defaults-verification', () => {
  assert.equal(DEFAULT_DYNAMIC_CHECKPOINT_ESTIMATE, true, 'Exp 1 passed gate and is promoted to default true');
  assert.equal(DEFAULT_CONFIG.sessionMemoryMode, 'jit', 'v0.8.0 pre-exam default sessionMemoryMode promoted to jit');
  assert.equal(JIT_HIGH_WATER_RATIO, 0.90, 'v0.8.0 JIT high-water ratio raised to 0.90');
  const costControl = EXPERIENCE_PRESETS.find((p) => p.id === 'cost-control');
  assert.equal(costControl?.values?.sessionMemoryMode, 'off', 'cost-control preset keeps sessionMemoryMode off');
  for (const cat of ['error-or-failure', 'code', 'unknown', 'test-pass-flood', 'build-log', 'search-list']) {
    assert.equal(
      DEFAULT_PERSISTED_OUTPUT_CATEGORY_THRESHOLDS[cat],
      DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS,
      `Exp 3 conservative default retains 32768 for ${cat}`,
    );
  }
});

await test('jit-v080-90pct-boundary-step-end-b2-dual-view-cachehealth-and-429-backoff', async () => {
  assert.equal(JIT_HIGH_WATER_RATIO, 0.90);

  // 1. Exact 90% boundary: thresholdTokens = 80,000 - 4,000 - 8,192 = 67,808 -> highWater = Math.ceil(0.9 * 67808) = 61,028
  const root1 = await mkdtemp(join(testBaseRoot, 'weave-p2-jit90-'));
  try {
    const h = createHarness(root1, {
      windowTokens: 80000,
      thresholdRatio: 1.0,
      extraConfig: { sessionMemoryMinTokens: 4096, sessionMemoryCooldownMs: 0, retainRatio: 0.1 },
    });
    h.addSystem('System');
    h.addUser('Keep rule Z9.');
    h.addAssistant('Work.');
    const spec = await h.engine._resolveSpec(h.agent);
    const hw = Math.ceil(0.90 * spec.thresholdTokens);
    const below89 = Math.floor(0.89 * spec.thresholdTokens);

    // 89% -> skipped with below-high-water
    const res89 = await h.engine.sessionMemory.maybeSchedule({
      session: h.session,
      agent: h.agent,
      measurement: { totalTokens: below89, nodes: h.session.surface.nodes.map((seq) => ({ seq, tokens: Math.floor(below89 / 3) })) },
      triggerSource: 'agent-idle',
    });
    assert.equal(res89.scheduled, false);
    assert.equal(res89.reason, 'below-high-water');
    assert.equal(h.calls.length, 0);

    // 90% on step-end WITH agent.status='running' and self session in _activeForegroundSessions -> succeeds end-to-end
    while (h.measure().totalTokens < hw) {
      h.addUser(`Step ${h.surface.nodes.length}`);
      h.addAssistant('Dense analytical body '.repeat(600));
    }
    h.agent.status = 'running';
    h.engine._activeForegroundSessions.add(h.session.id);

    // Confirm another foreground session still strictly blocks!
    h.engine._activeForegroundSessions.add('other-foreground-session');
    const blockedOther = h.engine._scheduleSessionMemory(h.session, h.agent, null, { triggerSource: 'step-end' });
    assert.equal(blockedOther, null);
    h.engine._activeForegroundSessions.delete('other-foreground-session');

    // Confirm _busy strictly blocks
    h.engine._busy.add(h.session);
    assert.equal(h.engine._scheduleSessionMemory(h.session, h.agent, null, { triggerSource: 'step-end' }), null);
    h.engine._busy.delete(h.session);

    // Confirm progressTracker.hasActiveRun strictly blocks
    const origHasActiveRun = h.engine.progressTracker.hasActiveRun.bind(h.engine.progressTracker);
    h.engine.progressTracker.hasActiveRun = (sid) => (sid === h.session.id ? true : origHasActiveRun(sid));
    assert.equal(h.engine._scheduleSessionMemory(h.session, h.agent, null, { triggerSource: 'step-end' }), null);
    h.engine.progressTracker.hasActiveRun = origHasActiveRun;

    // Confirm pending inbox strictly blocks
    h.agent.inbox.nextStep.push({ role: 'user', content: [{ type: 'text', text: 'next' }] });
    assert.equal(h.engine._scheduleSessionMemory(h.session, h.agent, null, { triggerSource: 'step-end' }), null);
    h.agent.inbox.nextStep.length = 0;

    // Self running + step-end -> schedules and passes beforeRequest cleanly
    await h.emitHook('session/event', h.session, { type: 'step/end' });
    await settleSessionMemory(h.engine, h.session.id);
    assert.equal(h.calls.length, 1);
    assert.equal(h.engine.sessionMemoryStatusFor(h.session.id).ready, true);
  } finally {
    await rm(root1, { recursive: true, force: true });
  }

  // 2. B2-2 alignment: official DeepSeek prior-turn unsigned reasoning makes gross >= 90% while effective < 90% -> NO JIT trigger
  const root2 = await mkdtemp(join(testBaseRoot, 'weave-p2-b2jit-'));
  try {
    const hB2 = createHarness(root2, {
      windowTokens: 80000,
      thresholdRatio: 1.0,
      extraConfig: { sessionMemoryMinTokens: 4096, sessionMemoryCooldownMs: 0, retainRatio: 0.1 },
    });
    hB2.addSystem('System');
    hB2.addUser('Turn 1 question');
    hB2.session.append(
      'assistant/message',
      {
        message: {
          id: randomUUID(),
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
          content: [
            { type: 'reasoning', text: 'prior unsigned reasoning '.repeat(3500) },
            { type: 'text', text: 'Turn 1 short answer.' },
          ],
        },
      },
      { surfaceOp: 'append' },
    );
    hB2.addUser('Turn 2 recent prompt');
    hB2.addAssistant('Turn 2 work '.repeat(500));
    const m = hB2.measure();
    const spec = await hB2.engine._resolveSpec(hB2.agent, m);
    const hw = Math.ceil(0.90 * spec.thresholdTokens);
    // Construct realistic host gross measurement (node seq 2 includes its ~21,888 reasoning tokens)
    const reasoningSeq = m.nodes[2].seq;
    const adjustedNodes = m.nodes.map((n, idx) =>
      n.seq === reasoningSeq
        ? { ...n, tokens: 22000 }
        : idx === m.nodes.length - 1
          ? { ...n, tokens: hw - 17000 }
          : n,
    );
    const grossMeasurement = {
      nodes: adjustedNodes,
      totalTokens: adjustedNodes.reduce((sum, n) => sum + n.tokens, 0),
      baseline: { kind: 'none' },
    };
    assert.ok(grossMeasurement.totalTokens >= hw, 'gross tokens must exceed 90% high-water');
    const resB2 = await hB2.engine.sessionMemory.maybeSchedule({
      session: hB2.session,
      agent: hB2.agent,
      measurement: grossMeasurement,
      triggerSource: 'agent-idle',
    });
    assert.equal(resB2.scheduled, false);
    assert.equal(resB2.reason, 'below-high-water');
    assert.equal(hB2.calls.length, 0);
  } finally {
    await rm(root2, { recursive: true, force: true });
  }

  // 3. cacheHealth degraded alignment strips unsigned reasoning + keeps signed/redacted, while 429 cooldown backs off cleanly
  const root3 = await mkdtemp(join(testBaseRoot, 'weave-p2-chjit-'));
  try {
    let return429 = false;
    const hCh = createHarness(root3, {
      windowTokens: 80000,
      thresholdRatio: 1.0,
      extraConfig: { sessionMemoryMinTokens: 4096, sessionMemoryCooldownMs: 0, retainRatio: 0.1 },
      streamHandler: () => {
        if (return429) {
          throw Object.assign(new Error('rate limited'), { status: 429, code: 'RATE_LIMITED' });
        }
        return validSummaryText('Keep checksum.');
      },
    });
    hCh.addSystem('System');
    hCh.addUser('Turn 1');
    hCh.session.append(
      'assistant/message',
      {
        message: {
          id: randomUUID(),
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
          content: [
            { type: 'reasoning', text: 'unsigned-scratchpad-to-strip '.repeat(120) },
            { type: 'reasoning', text: 'signed thought kept', signature: 'sig_xyz' },
            { type: 'redacted_thinking', data: 'opaque' },
            { type: 'text', text: 'Detailed analysis '.repeat(350) },
          ],
        },
      },
      { surfaceOp: 'append' },
    );
    while (hCh.measure().totalTokens < 64000) {
      const k = hCh.surface.nodes.length;
      hCh.addUser(`Step ${k}`);
      hCh.addAssistant(`Step ${k} analysis `.repeat(950));
    }
    hCh.addUser('Turn 2');
    hCh.addAssistant('Tail response.');

    const headerCfg = hCh.session.requestHeader().config;
    const routeKey = buildCacheHealthRouteKey({ provider: 'deepseek', model: 'deepseek-chat' }, headerCfg);
    hCh.engine.cacheHealth.recordObservation(routeKey, { inputTokens: 20000, usage: { cacheReadTokens: 0 }, preservePrefixCache: true, now: Date.now() });
    hCh.engine.cacheHealth.recordObservation(routeKey, { inputTokens: 20000, usage: { cacheReadTokens: 0 }, preservePrefixCache: true, now: Date.now() + 1 });
    assert.equal(hCh.engine.cacheHealth.shouldAdaptCompact(routeKey), true);

    await hCh.emitHook('agent/status', { agent: hCh.agent, status: 'idle' });
    await settleSessionMemory(hCh.engine, hCh.session.id);
    assert.equal(hCh.calls.length, 1);
    const serializedPrompt = JSON.stringify(hCh.calls[0].messages);
    assert.equal(serializedPrompt.includes('unsigned-scratchpad-to-strip'), false);
    assert.equal(serializedPrompt.includes('sig_xyz'), true);
    assert.equal(serializedPrompt.includes('redacted_thinking'), true);

    // Trigger 429 rate-limit-cooldown backoff on a fresh pre-warm cycle and confirm silent backoff across sessions
    return429 = true;
    const s429 = {
      id: `s429-${randomUUID()}`,
      surface: { nodes: [...hCh.session.surface.nodes], replaceGeneration: 0, contentGeneration: 0 },
      eventAt: hCh.session.eventAt,
      deriveEventMessage: hCh.session.deriveEventMessage,
      requestHeader: hCh.session.requestHeader,
    };
    await hCh.engine.sessionMemory.maybeSchedule({
      session: s429,
      agent: { ...hCh.agent, session: s429 },
      triggerSource: 'turn-end',
    });
    await settleSessionMemory(hCh.engine, s429.id);
    const callsAfter429 = hCh.calls.length;
    const cooldownRes = await hCh.engine.sessionMemory.maybeSchedule({
      session: s429,
      agent: { ...hCh.agent, session: s429 },
      policy: { sessionMemoryMode: 'continuous' },
      triggerSource: 'turn-end',
    });
    assert.equal(cooldownRes.scheduled, false);
    assert.equal(cooldownRes.reason, 'rate-limit-cooldown');
    assert.equal(hCh.calls.length, callsAfter429);
  } finally {
    await rm(root3, { recursive: true, force: true });
  }
});

const failed = results.filter((r) => !r.pass);
console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, results }, null, 2));
if (failed.length > 0) process.exit(1);
