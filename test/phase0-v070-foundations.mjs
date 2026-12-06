import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selectCachePreservingRange } from '../lib/cache-policy.js';
import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { validateSessionMemoryReuse } from '../lib/engine/fallback-guards.js';
import {
  buildSpanCheckpointWithMetadata,
  generateValidatedPrecomputedSpan,
} from '../lib/engine/parallel-fold.js';
import { memorySourceRefs } from '../lib/memory-policy.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import { selectSessionMemory } from '../lib/region.js';
import {
  computeSessionMemoryPolicyFingerprint,
  computeSessionMemorySourceHash,
} from '../lib/session-memory.js';
import { withStageTraceContext } from '../lib/stage-trace.js';
import { resolveSummaryCapacity } from '../lib/summary-budget.js';
import { summarizeWithChain, summarizeWithTarget } from '../lib/summary.js';

const results = [];
const cleanups = [];
const roots = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error?.stack || error?.message || String(error) });
  }
}

function makeScratch(prefix = 'weave-phase0-') {
  const dir = mkdtempSync(join(process.env.WEAVE_TEST_ROOT ?? tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

const HEADINGS_EN = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);

function validSummaryEn(notes = 'Archived engineering notes.', userBody = '[filled by engine]') {
  return HEADINGS_EN.map((heading, idx) => `${heading}\n${idx === 3 ? userBody : notes}`).join('\n\n');
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(configOverrides = {}) {
  const root = makeScratch();
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const sessionId = `sess-${randomUUID()}`;
  const llmCalls = [];
  const listeners = new Map();

  const session = {
    id: sessionId,
    surface,
    header: { cwd: root },
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    toolHistory: () => [],
    deriveEventMessage: (event) => (event?.type === 'user/message' ? event.data : event?.data?.message),
    append(type, data, options = {}) {
      const event = { seq: events.length, time: Date.now(), type, data, ...options };
      events.push(event);
      if (options.surfaceOp === 'append') {
        surface.nodes.push(event.seq);
      } else if (options.surfaceOp?.op === 'replace') {
        const a = surface.nodes.indexOf(options.surfaceOp.startSeq);
        const b = surface.nodes.indexOf(options.surfaceOp.endSeq);
        assert.ok(a >= 0 && b >= a, `invalid replace range ${options.surfaceOp.startSeq}..${options.surfaceOp.endSeq}`);
        surface.nodes.splice(a, b - a + 1, event.seq);
        surface.replaceGeneration += 1;
        surface.contentGeneration += 1;
      } else if (type === 'image/offload') {
        surface.contentGeneration += 1;
      }
      for (const cb of listeners.get('session/event') ?? []) {
        cb(session, event);
      }
      return event;
    },
  };

  const addMessage = (role, text, extra = {}) => {
    const content = Array.isArray(text) ? text : [{ type: 'text', text }];
    const message = {
      id: randomUUID(),
      role: role === 'tool' ? 'toolResult' : role,
      content,
      ...(extra.toolCallId ? { toolCallId: extra.toolCallId } : {}),
      source:
        role === 'assistant'
          ? { kind: 'model', provider: 'p', model: 'm' }
          : role === 'tool'
            ? { kind: 'tool-result', callId: extra.toolCallId ?? 'call-1', toolName: extra.toolName ?? 'bash' }
            : role === 'system'
              ? { kind: 'system-prompt' }
              : { kind: 'user' },
    };
    const eventType = role === 'tool' ? 'tool/result' : `${role}/message`;
    return session.append(eventType, role === 'user' ? message : { message }, { surfaceOp: 'append' });
  };

  const addCheckpoint = (text, shadowedSeqs, sourceExtras = {}) => {
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: {
        kind: 'compact-checkpoint',
        compactionId: `cp-${events.length}`,
        shadowedSeqs,
        ...sourceExtras,
      },
    };
    return session.append('user/message', message, {
      surfaceOp: { op: 'replace', startSeq: shadowedSeqs[0], endSeq: shadowedSeqs.at(-1) },
    });
  };

  let streamHandler = null;
  const ctx = {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    emit(event, ...args) {
      for (const cb of listeners.get(event) ?? []) {
        cb(...args);
      }
    },
    provide() {},
    logger: { info() {}, warn() {} },
    sessions: {
      get: (id) => (id === session.id ? session : null),
      async flush() {
        return true;
      },
    },
    tokenMeter: {
      measure() {
        const nodes = surface.nodes.map((seq) => {
          const msg = session.deriveEventMessage(events[seq]);
          return { seq, tokens: approxTokens(blocksToText(msg?.content)) };
        });
        return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
      },
    },
    llm: {
      async resolveModelInfo() {
        return { contextWindow: 120000, maxTokens: 8192 };
      },
      async *stream(req) {
        llmCalls.push(req);
        if (streamHandler) {
          yield* streamHandler(req, llmCalls.length);
          return;
        }
        yield { type: 'text-delta', text: validSummaryEn() };
        yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 } };
        yield { type: 'finish', kind: 'stop' };
      },
    },
  };

  const { config } = resolveConfig({
    archiveDir: join(root, 'archive'),
    language: 'en',
    summaryRetryCount: 0,
    summaryRetryDelayMs: 0,
    sessionMemoryEnabled: false,
    ...configOverrides,
  });
  const engine = new WeaveCompactionEngine(ctx, config);
  engine.historyToolsAvailable = true;
  cleanups.push(() => engine.dispose());
  const agent = {
    session,
    options: { provider: 'p', model: 'm' },
    runMaintenance: (fn) => fn(new AbortController().signal),
  };
  return {
    root,
    events,
    surface,
    session,
    ctx,
    engine,
    agent,
    llmCalls,
    addMessage,
    addCheckpoint,
    setStreamHandler(fn) {
      streamHandler = fn;
    },
  };
}

// ---------------------------------------------------------------------------
// Task 1: Sink summary dispatch accounting to actual ctx.llm.stream calls
// ---------------------------------------------------------------------------

await test('task1-reasoning-fallback-beforeRequest-per-stream-dispatch', async () => {
  const beforeEvents = [];
  const afterEvents = [];
  const streamEfforts = [];

  const llm = {
    async *stream(opts) {
      streamEfforts.push(opts.reasoningEffort ?? '(omitted)');
      if (opts.reasoningEffort === 'high') {
        yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
        yield {
          type: 'finish',
          kind: 'error',
          failure: { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'unsupported effort high' },
        };
        return;
      }
      yield { type: 'text-delta', text: 'Accepted downgraded summary.' };
      yield { type: 'usage', usage: { inputTokens: 42, outputTokens: 11, totalTokens: 53 } };
      yield { type: 'finish', kind: 'stop' };
    },
  };

  const res = await summarizeWithTarget({
    ctx: { llm },
    agent: { session: { id: 't1-per-stream' } },
    input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }] },
    target: { provider: 'p', model: 'm-downgrade' },
    options: {
      maxTokens: 2048,
      timeoutMs: 5000,
      language: 'en',
      reasoningEffortPolicy: 'high',
      beforeRequest: async (meta) => {
        beforeEvents.push(meta);
      },
      afterRequest: async (meta) => {
        afterEvents.push(meta);
      },
    },
    signal: new AbortController().signal,
  });

  assert.deepEqual(streamEfforts, ['high', 'medium']);
  assert.equal(beforeEvents.length, 2, 'beforeRequest must run before each stream dispatch');
  assert.equal(afterEvents.length, 2, 'afterRequest must run after each stream dispatch');
  assert.equal(res.streamDispatches, 2);

  assert.equal(afterEvents[0].requestStarted, true);
  assert.equal(afterEvents[0].completed, false);
  assert.equal(afterEvents[0].usage, null, 'failed stream with synthetic 0 usage must record null');
  assert.equal(afterEvents[0].errorCode, 'UNSUPPORTED_REASONING_EFFORT');

  assert.equal(afterEvents[1].requestStarted, true);
  assert.equal(afterEvents[1].completed, true);
  assert.deepEqual(afterEvents[1].usage, { inputTokens: 42, outputTokens: 11, totalTokens: 53 });
});

await test('task1-maxCalls-1-blocks-reasoning-downgrade-second-stream', async () => {
  // 1A: Direct summarizeWithChain enforcement with maxCalls = 1
  let callsUsed = 0;
  let actualStreamDispatches = 0;
  const afterLog = [];

  const llm = {
    async *stream() {
      actualStreamDispatches += 1;
      yield {
        type: 'finish',
        kind: 'error',
        failure: { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'unsupported effort high' },
      };
    },
  };

  await assert.rejects(
    () =>
      summarizeWithChain({
        ctx: { llm },
        agent: { session: { id: 't1-cap-chain' } },
        input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'Cap test' }] }] },
        chain: { targets: [{ provider: 'p', model: 'capped-model' }], source: 'test' },
        options: {
          maxTokens: 2048,
          timeoutMs: 5000,
          language: 'en',
          retryCount: 1,
          reasoningEffortPolicy: 'high',
          beforeRequest: async () => {
            if (callsUsed >= 1) {
              throw Object.assign(new Error('session memory max calls (1) reached'), { code: 'SESSION_MEMORY_MAX_CALLS' });
            }
            callsUsed += 1;
          },
          afterRequest: async (meta) => {
            afterLog.push(meta);
          },
        },
        signal: new AbortController().signal,
      }),
    (err) => err?.code === 'SESSION_MEMORY_MAX_CALLS',
  );

  assert.equal(callsUsed, 1);
  assert.equal(actualStreamDispatches, 1, 'downgraded second effort MUST NOT fire ctx.llm.stream once cap=1 is reached');
  assert.equal(afterLog.length, 2);
  assert.equal(afterLog[0].requestStarted, true);
  assert.equal(afterLog[1].requestStarted, false);
  assert.equal(afterLog[1].errorCode, 'SESSION_MEMORY_MAX_CALLS');

  // 1B: End-to-end SessionMemoryManager + SessionMemoryStore with maxCalls = 1
  const h = createHarness({
    sessionMemoryEnabled: true,
    sessionMemoryMinTokens: 4096,
    sessionMemoryCooldownMs: 0,
    sessionMemoryMaxCallsPerSession: 1,
    summaryReasoningEffort: 'high',
    retainTokens: 20,
  });
  h.addMessage('system', 'System prompt.');
  h.addMessage('user', 'Keep timeout fixed at 30s.');
  h.addMessage('assistant', 'Verbose trace engineering log '.repeat(900));
  h.addMessage('user', 'Follow-up turn.');
  h.addMessage('assistant', 'More trace context '.repeat(200));
  h.addMessage('user', 'Recent turn.');

  let smStreamCalls = 0;
  h.setStreamHandler(async function* () {
    smStreamCalls += 1;
    yield {
      type: 'finish',
      kind: 'error',
      failure: { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'unsupported effort high' },
    };
  });

  const traceEvents = [];
  const sched = await withStageTraceContext(
    { enabled: true, memoryOnly: true, onEvent: (ev) => traceEvents.push(ev) },
    () => h.engine.sessionMemory.maybeSchedule({ session: h.session, agent: h.agent }),
  );
  assert.equal(sched.scheduled, true);
  const outcome = await sched.promise;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'SESSION_MEMORY_MAX_CALLS');
  assert.equal(smStreamCalls, 1, 'SessionMemoryManager must block fallback stream call when maxCalls=1');
  assert.equal(h.engine.sessionMemory._store().read(h.session.id).callsUsed, 1);
  assert.equal(h.engine.sessionMemory.status(h.session.id).ready, false);
  assert.ok(
    traceEvents.some((ev) => ev.stage === 'sessionMemorySchedule' && ev.reason === 'budget-exhausted'),
    'must emit budget-exhausted stage trace when maxCalls blocks fallback',
  );
});

// ---------------------------------------------------------------------------
// Task 2: Structured rejection / fallback reason codes & redaction
// ---------------------------------------------------------------------------

await test('task2-cache-policy-all-five-rejection-reasons-and-metrics', async () => {
  const collectTrace = (fn) => {
    const evs = [];
    const res = withStageTraceContext({ enabled: true, memoryOnly: true, onEvent: (ev) => evs.push(ev) }, fn);
    const endEv = evs.findLast((ev) => ev.stage === 'selectCachePreservingRange' && ev.phase === 'end');
    return { res, endEv };
  };

  // 2.1 checkpoint-cap
  {
    const h = createHarness({ cacheMaxCheckpoints: 2 });
    h.addMessage('system', 'Sys');
    const u1 = h.addMessage('user', 'U1');
    const a1 = h.addMessage('assistant', 'A1 '.repeat(120));
    h.addCheckpoint('cp1', [u1.seq, a1.seq], { preserved: [], memorySources: [] });
    const u2 = h.addMessage('user', 'U2');
    const a2 = h.addMessage('assistant', 'A2 '.repeat(120));
    h.addCheckpoint('cp2', [u2.seq, a2.seq]);
    h.addMessage('user', 'Tail');
    const m = h.ctx.tokenMeter.measure();
    const { res, endEv } = collectTrace(() => selectCachePreservingRange(h.session, m, 10, h.engine.config, 50));
    assert.equal(res, null);
    assert.equal(endEv.reason, 'checkpoint-cap');
    assert.equal(endEv.checkpoints, 2);
  }

  // 2.2 insufficient-saving
  {
    const h = createHarness({ cacheMaxCheckpoints: 4, cacheMinSavingsTokens: 50000, retainTokens: 5, preserveRecentUserTokens: 4096 });
    h.addMessage('system', 'Sys');
    const u1 = h.addMessage('user', 'U1');
    const a1 = h.addMessage('assistant', 'A1');
    h.addCheckpoint('cp1', [u1.seq, a1.seq], { preserved: [], memorySources: [] });
    h.addMessage('user', 'U2 keep rule A.');
    h.addMessage('assistant', 'A2 details '.repeat(50));
    h.addMessage('user', 'Latest.');
    const m = h.ctx.tokenMeter.measure();
    const { res, endEv } = collectTrace(() => selectCachePreservingRange(h.session, m, 5, h.engine.config, 100));
    assert.equal(res, null);
    assert.equal(endEv.reason, 'insufficient-saving');
    assert.ok(Number.isFinite(endEv.candidateTokens) && endEv.candidateTokens > 0);
    assert.ok(Number.isFinite(endEv.expectedCheckpointTokens) && endEv.expectedCheckpointTokens > 0);
    assert.ok(Number.isFinite(endEv.savingNeededTokens) && endEv.savingNeededTokens >= 50000);
  }

  // 2.3 retired-prefix (older checkpoint carries requirement explicitly cancelled post-checkpoint)
  {
    const h = createHarness({
      cacheMaxCheckpoints: 4,
      cacheMinSavingsTokens: 4096,
      retainTokens: 100,
      maxTokens: 128,
      preserveRecentUserTokens: 128,
      minimumReductionRatio: 0.1,
    });
    h.addMessage('system', 'Stable system.');
    const orig = h.addMessage('user', 'Do not delete records.');
    const aOrig = h.addMessage('assistant', 'Ack rule.');
    const origMsg = { seq: orig.seq, text: 'Do not delete records.', blocks: [{ type: 'text', text: 'Do not delete records.' }] };
    h.addCheckpoint('Stable checkpoint; Do not delete records.', [orig.seq, aOrig.seq], {
      memorySources: memorySourceRefs([origMsg], h.session),
      preserved: [],
    });
    h.addMessage('assistant', 'Detailed evidence trace. '.repeat(2600));
    h.addMessage('user', '取消上一条');
    h.addMessage('assistant', 'Acknowledged cancellation.');
    h.addMessage('user', 'Tail check details for retain window. '.repeat(25));
    const m = h.ctx.tokenMeter.measure();
    const { res, endEv } = collectTrace(() =>
      selectCachePreservingRange(h.session, m, 100, h.engine.config, m.totalTokens - 4096),
    );
    assert.equal(res, null);
    assert.equal(endEv.reason, 'retired-prefix');
    assert.ok(Number.isFinite(endEv.candidateTokens));
    assert.ok(Number.isFinite(endEv.expectedCheckpointTokens));
    assert.ok(Number.isFinite(endEv.savingNeededTokens));
  }

  // 2.4 unbalanced (checkpoint sits inside an open tool-call/result pair so post-checkpoint start is unbalanced)
  {
    const h = createHarness({ cacheMaxCheckpoints: 4, cacheMinSavingsTokens: 100, retainTokens: 5, maxTokens: 512, preserveRecentUserTokens: 256, minimumReductionRatio: 0.1 });
    h.addMessage('system', 'Sys');
    h.addMessage('assistant', [{ type: 'tool-call', id: 'c_split', name: 'bash', arguments: '{}' }]);
    const u1 = h.addMessage('user', 'U1');
    const a1 = h.addMessage('assistant', 'A1');
    h.addCheckpoint('cp1', [u1.seq, a1.seq], { preserved: [], memorySources: [] });
    h.session.append('tool/result', {
      message: { id: randomUUID(), role: 'toolResult', content: [{ type: 'text', text: 'x'.repeat(8000) }], source: { kind: 'tool-result', callId: 'c_split', toolName: 'bash' } },
    }, { surfaceOp: 'append' });
    h.addMessage('user', 'Tail message long enough to exceed retainTokens=5.');
    const m = h.ctx.tokenMeter.measure();
    const { res, endEv } = collectTrace(() => selectCachePreservingRange(h.session, m, 5, h.engine.config, m.totalTokens - 500));
    assert.equal(res, null);
    assert.equal(endEv.reason, 'unbalanced');
    assert.ok(Number.isFinite(endEv.candidateTokens));
    assert.ok(Number.isFinite(endEv.expectedCheckpointTokens));
    assert.ok(Number.isFinite(endEv.savingNeededTokens));
  }

  // 2.5 continuation-envelope
  {
    const h = createHarness({ cacheMaxCheckpoints: 4, cacheMinSavingsTokens: 50, retainTokens: 5, maxTokens: 512, preserveRecentUserTokens: 256, minimumReductionRatio: 0.1 });
    h.addMessage('system', 'Sys');
    const u1 = h.addMessage('user', 'U1');
    const a1 = h.addMessage('assistant', 'A1');
    h.addCheckpoint('cp1', [u1.seq, a1.seq], { preserved: [], memorySources: [] });
    h.addMessage('user', 'Must keep rule X strictly active ' + 'detail '.repeat(15000) + '.');
    h.addMessage('assistant', 'Ack.');
    h.addMessage('user', 'Tail message long enough to exceed retainTokens=5.');
    const m = h.ctx.tokenMeter.measure();
    const tightPolicy = {
      ...h.engine.config,
      windowClampMin: 4000,
      windowFallback: 4000,
      preserveRecentUserTokens: 100,
      retainTokens: 5,
    };
    const { res, endEv } = collectTrace(() =>
      selectCachePreservingRange(h.session, m, 5, tightPolicy, m.totalTokens - 500, { continuation: true }),
    );
    assert.equal(res, null);
    assert.equal(endEv.reason, 'continuation-envelope');
    assert.ok(Number.isFinite(endEv.candidateTokens));
    assert.ok(Number.isFinite(endEv.expectedCheckpointTokens));
    assert.ok(Number.isFinite(endEv.savingNeededTokens));
  }
});

await test('task2-session-memory-trace-reasons-and-redaction-no-disk', async () => {
  const sentinelProse = 'UNIQUE_PROSE_SENTINEL_V070_CONFIDENTIAL';
  const h = createHarness({
    sessionMemoryEnabled: true,
    sessionMemoryMinTokens: 4096,
    sessionMemoryCooldownMs: 0,
    sessionMemoryMaxCallsPerSession: 1,
    observationMaskingEnabled: true,
    observationMaskThresholdChars: 200,
    observationMaskHeadChars: 40,
    observationMaskTailChars: 40,
    retainTokens: 20,
    thresholdRatio: 0.1,
    auto: true,
    manualOnly: false,
  });
  h.session.append('turn/start', { turn: 1 });
  h.session.append('step/start', { turn: 1, step: 1 });
  h.addMessage('system', 'Sys.');
  const u1 = h.addMessage('user', `Keep ${sentinelProse} unchanged.`);
  h.addMessage('assistant', [{ type: 'tool-call', id: 'tc_big', name: 'bash', arguments: '{}' }]);
  h.addMessage('tool', `LONG_TOOL_${sentinelProse}_` + 'x'.repeat(55000), { toolCallId: 'tc_big', toolName: 'bash' });
  h.addMessage('assistant', 'Checked.');
  h.addMessage('user', 'Follow-up.');
  h.addMessage('assistant', 'Continuing.');
  h.addMessage('user', 'Latest follow-up message padding for retain tail. '.repeat(4));

  const events = [];
  await withStageTraceContext(
    { enabled: true, memoryOnly: true, onEvent: (ev) => events.push(ev) },
    async () => {
      h.engine._busy.add(h.session);
      h.engine._scheduleSessionMemory(h.session, h.agent);
      h.engine._busy.delete(h.session);

      const store = h.engine.sessionMemory._store();
      const policyFp = computeSessionMemoryPolicyFingerprint(h.engine.config);
      store.saveMemory(h.session.id, {
        sourceHash: 'a'.repeat(64),
        policyFingerprint: policyFp,
        coveredSeqs: [u1.seq],
        coveredThroughSeq: u1.seq,
        range: { start: u1.seq, end: u1.seq },
        rawText: validSummaryEn(),
        language: 'en',
        provider: 'p',
        model: 'm',
        tokens: 20,
        updatedAt: new Date().toISOString(),
      });
      assert.equal(h.engine.sessionMemory.matchForSpan(h.session, [u1.seq], h.engine.config), null);

      await h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal);
    },
  );

  assert.ok(events.some((ev) => ev.stage === 'sessionMemorySchedule' && ev.reason === 'foreground-active'));
  assert.ok(events.some((ev) => ev.stage === 'sessionMemoryReuse' && ev.reason === 'hash-mismatch'));
  assert.ok(events.some((ev) => ev.stage === 'sessionMemorySkip' && ev.reason === 'stage1-sufficient'));
  assert.equal(existsSync(join(h.root, 'stage-trace.jsonl')), false, 'memoryOnly trace must never write stage-trace.jsonl');
  const serialized = JSON.stringify(events);
  assert.ok(!serialized.includes(sentinelProse), 'trace events must never contain raw conversation prose');
});

await test('task2-parallel-fold-optional-tail-tiers-and-dispatches', async () => {
  const scratchDir = makeScratch('weave-tiers-');
  const fileA = join(scratchDir, 'notesA.txt');
  const fileB = join(scratchDir, 'notesB.txt');
  const fileC = join(scratchDir, 'notesC.txt');
  writeFileSync(fileA, 'alpha\n'.repeat(420), 'utf8'); // ~2.5 KB
  writeFileSync(fileB, 'bravo\n'.repeat(420), 'utf8'); // ~2.5 KB
  writeFileSync(fileC, 'charlie\n'.repeat(320), 'utf8'); // ~2.5 KB

  const h = createHarness({
    postCompactReinjectEnabled: true,
    postCompactReinjectMaxFiles: 5,
    postCompactReinjectMaxBytes: 12000,
    postCompactReinjectMaxFileBytes: 4000,
    diskLivenessCheck: false,
  });
  h.session.header = { cwd: scratchDir };
  h.addMessage('system', 'Sys.');
  const u1 = h.addMessage('user', 'Inspect files.');
  const a1 = h.addMessage('assistant', [
    { type: 'tool-call', id: 'c1', name: 'read_file', arguments: JSON.stringify({ path: fileA }) },
    { type: 'tool-call', id: 'c2', name: 'read_file', arguments: JSON.stringify({ path: fileB }) },
    { type: 'tool-call', id: 'c3', name: 'read_file', arguments: JSON.stringify({ path: fileC }) },
  ]);
  const t1 = h.addMessage('tool', 'contentA ' + 'a'.repeat(400), { toolCallId: 'c1', toolName: 'read_file' });
  const t2 = h.addMessage('tool', 'contentB ' + 'b'.repeat(400), { toolCallId: 'c2', toolName: 'read_file' });
  const t3 = h.addMessage('tool', 'contentC ' + 'c'.repeat(400), { toolCallId: 'c3', toolName: 'read_file' });
  const a2 = h.addMessage('assistant', 'Analyzed.');
  const shadowedSeqs = [u1.seq, a1.seq, t1.seq, t2.seq, t3.seq, a2.seq];
  const preserved = [];
  const summaryText = validSummaryEn('Notes.');
  const summaryBlocks = [{ type: 'text', text: summaryText }];
  const baseBytes = Buffer.byteLength(JSON.stringify([{ role: 'user', content: summaryBlocks }]), 'utf8');

  const runTier = (shadowedTokenCount, shadowedCanonicalBytes, archiveEnabled = false) => {
    const evs = [];
    withStageTraceContext({ enabled: true, memoryOnly: true, onEvent: (ev) => evs.push(ev) }, () => {
      buildSpanCheckpointWithMetadata(h.engine, {
        session: h.session,
        shadowedSeqs,
        policy: { ...h.engine.config, archiveEnabled, diskLivenessCheck: false },
        compactionId: 'tier-cp',
        summaryBlocks,
        summaryText,
        preserved,
        workReport: null,
        progress: null,
        shadowedTokenCount,
        shadowedCanonicalBytes,
        archivedFiles: ['notesA.txt', 'notesB.txt', 'notesC.txt'],
      });
    });
    return evs.find((e) => e.stage === 'checkpointOptionalTail')?.tier;
  };

  assert.equal(runTier(50000, 200000, false), 'full-active');

  const fullBlocks = buildSpanCheckpointWithMetadata(h.engine, {
    session: h.session,
    shadowedSeqs,
    policy: { ...h.engine.config, archiveEnabled: false, diskLivenessCheck: false },
    compactionId: 'tier-cp',
    summaryBlocks,
    summaryText,
    preserved,
    workReport: null,
    progress: null,
    shadowedTokenCount: 50000,
    shadowedCanonicalBytes: 200000,
    archivedFiles: ['notesA.txt', 'notesB.txt', 'notesC.txt'],
    suppressTelemetry: true,
  });
  const fullBytes = Buffer.byteLength(JSON.stringify([{ role: 'user', content: fullBlocks }]), 'utf8');
  assert.equal(runTier(50000, fullBytes - 20, false), 'shrunk-active');

  const noActiveBlocks = buildSpanCheckpointWithMetadata(h.engine, {
    session: h.session,
    shadowedSeqs,
    policy: { ...h.engine.config, postCompactReinjectEnabled: false, archiveEnabled: true, diskLivenessCheck: false },
    compactionId: 'tier-cp',
    summaryBlocks,
    summaryText,
    preserved,
    workReport: null,
    progress: null,
    shadowedTokenCount: 50000,
    shadowedCanonicalBytes: 200000,
    archivedFiles: ['notesA.txt', 'notesB.txt', 'notesC.txt'],
    suppressTelemetry: true,
  });
  const noActiveBytes = Buffer.byteLength(JSON.stringify([{ role: 'user', content: noActiveBlocks }]), 'utf8');
  assert.equal(runTier(50000, noActiveBytes + 50, true), 'no-active');
  assert.equal(runTier(1, baseBytes, true), 'bare');

  let mockCalls = 0;
  h.setStreamHandler(async function* (req) {
    mockCalls += 1;
    if (mockCalls === 1 && req.reasoningEffort === 'high') {
      yield { type: 'finish', kind: 'error', failure: { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'no high' } };
      return;
    }
    yield { type: 'text-delta', text: validSummaryEn('Condensed trace.', '1. [user] Inspect files.') };
    yield { type: 'usage', usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } };
    yield { type: 'finish', kind: 'stop' };
  });
  h.addMessage('assistant', 'Extra filler '.repeat(1200));
  const foldSeqs = shadowedSeqs;
  const sliceSpec = {
    start: foldSeqs[0],
    end: foldSeqs.at(-1),
    shadowedSeqs: foldSeqs,
    shadowedTokenCount: 50000,
    shadowedCanonicalBytes: 200000,
    shadowedTokenPrecision: 'exact',
    input: {
      messages: foldSeqs.map((s) => h.session.deriveEventMessage(h.events[s])),
      progress: null,
      workReport: null,
    },
    previousSummary: null,
    memorySelection: selectSessionMemory(h.session, foldSeqs, { approxTokens }),
    progressSelection: null,
    archivedFiles: [],
    childArchiveIds: [],
    archiveEntries: [],
    sourceMemory: {},
  };
  const dispatchEvents = [];
  const pfPolicy = { ...h.engine.config, summaryReasoningEffort: 'high', auditEnabled: false, archiveEnabled: false };
  const pfTargets = { targets: [{ provider: 'p', model: 'm-pf' }], source: 'test' };
  const resolvedCapacity = await resolveSummaryCapacity(
    h.ctx,
    pfTargets,
    pfPolicy,
    new AbortController().signal,
    { singleTarget: true },
  );
  await withStageTraceContext(
    { enabled: true, memoryOnly: true, onEvent: (ev) => dispatchEvents.push(ev) },
    () =>
      generateValidatedPrecomputedSpan(h.engine, {
        session: h.session,
        agent: h.agent,
        policy: pfPolicy,
        targets: pfTargets,
        capacity: resolvedCapacity,
        maxTokens: 2048,
        signal: new AbortController().signal,
        spec: sliceSpec,
        referenceMessages: [],
        trigger: 'manual',
      }),
  );
  const pfDispatch = dispatchEvents.find((ev) => ev.stage === 'parallelFoldDispatch');
  assert.equal(pfDispatch?.dispatches, 2, 'parallelFoldDispatch must reflect 2 actual stream dispatches across downgrade');
});

// ---------------------------------------------------------------------------
// Task 3: Unified coveredSeqs-scoped invalidation across all 3 paths
// ---------------------------------------------------------------------------

function seedSessionWithTail(h) {
  h.session.append('turn/start', { turn: 1 });
  h.session.append('step/start', { turn: 1, step: 1 });
  h.addMessage('system', 'System prompt.');
  const u1 = h.addMessage('user', 'Keep port 9443 fixed.');
  const a1 = h.addMessage('assistant', 'Working on covered prefix details '.repeat(900));
  const u2 = h.addMessage('user', 'Run diagnostics on covered prefix.');
  const a2 = h.addMessage('assistant', 'Diagnostics collected on covered prefix '.repeat(900));
  h.session.append('step/end', { turn: 1, step: 1 });
  h.session.append('turn/end', { turn: 1 });

  // Open turn 2 in the tail strictly after covered seqs [u1..a2]
  h.session.append('turn/start', { turn: 2 });
  h.session.append('step/start', { turn: 2, step: 1 });
  const uTail = h.addMessage('user', 'Inspect recent build log.');
  const tcTail = h.addMessage('assistant', [{ type: 'tool-call', id: 'tc_tail', name: 'bash', arguments: '{}' }]);
  const trTail = h.addMessage('tool', 'TAIL_LOG\n' + 'L'.repeat(16000), { toolCallId: 'tc_tail', toolName: 'bash' });
  return { coveredRangeEnd: a2.seq, prefixSeqs: [u1.seq, a1.seq, u2.seq, a2.seq], u1, a1, u2, a2, uTail, tcTail, trTail };
}

await test('task3-disjoint-tail-spill-preserves-inflight-and-stored-memory', async () => {
  const h = createHarness({
    sessionMemoryEnabled: false,
    sessionMemoryMinTokens: 4096,
    sessionMemoryCooldownMs: 0,
    sessionMemoryMaxCallsPerSession: 4,
    persistedOutputThresholdChars: 2048,
    persistedOutputHeadChars: 400,
    persistedOutputTailChars: 400,
    retainTokens: 150,
    thresholdRatio: 0.1,
    auto: true,
    manualOnly: false,
    auditEnabled: false,
    archiveEnabled: true,
  });
  const { trTail } = seedSessionWithTail(h);
  h.engine.config = { ...h.engine.config, sessionMemoryEnabled: true, sessionMemoryMode: 'continuous' };

  const streamGate = deferred();
  const streamStarted = deferred();
  let llmInvocationCount = 0;
  h.setStreamHandler(async function* () {
    llmInvocationCount += 1;
    streamStarted.resolve();
    await streamGate.promise;
    yield { type: 'text-delta', text: validSummaryEn('Keep port 9443 fixed.', '1. [user] Keep port 9443 fixed.\n2. [user] Run diagnostics on covered prefix.') };
    yield { type: 'usage', usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 } };
    yield { type: 'finish', kind: 'stop' };
  });

  const sched = await h.engine.sessionMemory.maybeSchedule({ session: h.session, agent: h.agent });
  assert.equal(sched.scheduled, true);
  await streamStarted.promise;
  const entry = h.engine.sessionMemory.inFlight.get(h.session.id);
  assert.ok(entry && entry.coveredThroughSeq < trTail.seq, `coveredThroughSeq ${entry?.coveredThroughSeq} must precede tail ${trTail.seq}`);

  const traceEvents = [];
  await withStageTraceContext({ enabled: true, memoryOnly: true, onEvent: (ev) => traceEvents.push(ev) }, async () => {
    const spilled = await h.engine._spillTailToolOutputs(h.agent, new AbortController().signal);
    assert.ok(spilled && spilled.maskedSeqs.includes(trTail.seq));
    assert.ok(h.session.surface.replaceGeneration > entry.surfaceGeneration);

    streamGate.resolve();
    const waitRes = await h.engine.sessionMemory.waitForWithin(h.session.id, { timeoutMs: 2000, session: h.session });
    assert.equal(waitRes.status, 'completed');
    assert.equal(waitRes.result?.ok, true);
  });

  assert.equal(h.engine.sessionMemory.status(h.session.id).ready, true);
  assert.ok(
    traceEvents.some((ev) => ev.stage === 'sessionMemoryInvalidate' && ev.outcome === 'preserved'),
    'disjoint tail spill must trace preserved outcome',
  );

  // Stored memory + second disjoint tail spill + foreground reuse without calling LLM (keep turn 2 open)
  h.addMessage('assistant', [{ type: 'tool-call', id: 'tc_tail2', name: 'bash', arguments: '{}' }]);
  const trTail2 = h.addMessage('tool', 'SECOND_TAIL\n' + 'M'.repeat(12000), { toolCallId: 'tc_tail2', toolName: 'bash' });
  const spilled2 = await h.engine._spillTailToolOutputs(h.agent, new AbortController().signal);
  assert.ok(spilled2 && spilled2.maskedSeqs.includes(trTail2.seq));
  assert.equal(h.engine.sessionMemory.status(h.session.id).ready, true, 'stored memory remains ready after disjoint tail spill');

  const callsBeforeReuse = llmInvocationCount;
  h.setStreamHandler(async function* () {
    llmInvocationCount += 1;
    yield { type: 'text-delta', text: validSummaryEn('Keep port 9443 fixed.') };
    yield { type: 'finish', kind: 'stop' };
  });
  h.engine.config = {
    ...h.engine.config,
    thresholdRatio: 0.1,
    observationMaskingEnabled: false,
  };
  const compactRes = await h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal);
  assert.ok(compactRes?.compactionId, 'pressure compaction must succeed via cached session memory');
  assert.equal(llmInvocationCount, callsBeforeReuse, 'reusing preserved session memory must make 0 additional LLM calls');
});

await test('task3-overlapping-mutation-inside-coveredSeqs-invalidates-preserving-callsUsed', async () => {
  const h = createHarness({
    sessionMemoryEnabled: false,
    sessionMemoryMinTokens: 4096,
    sessionMemoryCooldownMs: 0,
    sessionMemoryMaxCallsPerSession: 5,
    retainTokens: 50,
    auditEnabled: false,
  });
  h.session.append('turn/start', { turn: 1 });
  h.session.append('step/start', { turn: 1, step: 1 });
  h.addMessage('system', 'System prompt.');
  h.addMessage('user', 'Keep rule alpha.');
  h.addMessage('assistant', [{ type: 'tool-call', id: 'c_in', name: 'bash', arguments: '{}' }]);
  const t1 = h.addMessage('tool', 'LARGE_TOOL_INSIDE_COVERED_' + 'q'.repeat(24000), { toolCallId: 'c_in', toolName: 'bash' });
  h.addMessage('assistant', 'Done.');
  h.addMessage('user', 'Follow-up inside window.');
  h.addMessage('assistant', 'Notes.');
  h.session.append('step/end', { turn: 1, step: 1 });
  h.session.append('turn/end', { turn: 1 });
  h.addMessage('user', 'Latest tail context padding outside covered span. '.repeat(12));
  h.engine.config = { ...h.engine.config, sessionMemoryEnabled: true, sessionMemoryMode: 'continuous' };

  const sched = await h.engine.sessionMemory.maybeSchedule({ session: h.session, agent: h.agent });
  assert.equal(sched.scheduled, true);
  assert.ok(sched.coveredSeqs.includes(t1.seq), 't1 must be inside coveredSeqs');
  const done = await sched.promise;
  assert.equal(done.ok, true);
  assert.equal(h.engine.sessionMemory.status(h.session.id).ready, true);
  const callsBefore = h.engine.sessionMemory._store().read(h.session.id).callsUsed;
  assert.equal(callsBefore, 1);

  h.session.append(
    'tool/result',
    { message: { id: randomUUID(), role: 'toolResult', content: [{ type: 'text', text: '[masked]' }], source: { kind: 'tool-result', callId: 'c_in', toolName: 'bash' } } },
    { surfaceOp: { op: 'replace', startSeq: t1.seq, endSeq: t1.seq } },
  );

  assert.equal(h.engine.sessionMemory.status(h.session.id).ready, false, 'overlapping mutation must invalidate stored memory');
  assert.equal(h.engine.sessionMemory._store().read(h.session.id).callsUsed, 1, 'invalidation must NEVER reset callsUsed');
});

await test('task3-post-coverage-cancellation-blocked-by-validateSessionMemoryReuse', async () => {
  const h = createHarness({
    sessionMemoryEnabled: true,
    sessionMemoryMinTokens: 4096,
    sessionMemoryCooldownMs: 0,
    retainTokens: 50,
    archiveEnabled: false,
    auditEnabled: true,
  });
  h.addMessage('system', 'System.');
  const u1 = h.addMessage('user', 'Keep port 9443 active.');
  const a1 = h.addMessage('assistant', 'Port 9443 enabled. '.repeat(260));
  const coveredSeqs = [u1.seq, a1.seq];
  const staleRawText = validSummaryEn('Keep port 9443 active.', '1. [user] Keep port 9443 active.');
  const sourceHash = computeSessionMemorySourceHash(h.session, coveredSeqs);
  const store = h.engine.sessionMemory._store();
  store.saveMemory(h.session.id, {
    sourceHash,
    policyFingerprint: computeSessionMemoryPolicyFingerprint(h.engine.config),
    coveredSeqs,
    coveredThroughSeq: coveredSeqs.at(-1),
    range: { start: coveredSeqs[0], end: coveredSeqs.at(-1) },
    rawText: staleRawText,
    language: 'en',
    provider: 'p',
    model: 'm',
    tokens: 40,
    updatedAt: new Date().toISOString(),
  });

  h.addMessage('user', '取消上一条');
  h.addMessage('assistant', 'Understood, previous requirement cancelled.');

  const match = h.engine.sessionMemory.matchForSpan(h.session, coveredSeqs, h.engine.config);
  assert.ok(match, 'matchForSpan matches unchanged source prefix');

  const traceEvents = [];
  const reused = withStageTraceContext({ enabled: true, memoryOnly: true, onEvent: (ev) => traceEvents.push(ev) }, () =>
    validateSessionMemoryReuse(h.engine, h.session, match, h.engine.config),
  );
  assert.equal(reused, null, 'validateSessionMemoryReuse must block stale memory invalidated by later user cancellation');
  assert.ok(
    traceEvents.some((ev) => ev.stage === 'sessionMemoryReuse' && ev.reason === 'retired-memory'),
    'must emit retired-memory trace when blocking stale cancelled requirement',
  );
});

await test('task3-session-reset-and-restored-full-invalidation-keep-callsUsed', async () => {
  for (const evType of ['session/reset', 'session/restored']) {
    const h = createHarness({
      sessionMemoryEnabled: true,
      sessionMemoryMinTokens: 4096,
      sessionMemoryCooldownMs: 0,
      sessionMemoryMaxCallsPerSession: 4,
      retainTokens: 20,
      auditEnabled: false,
    });
    h.addMessage('system', 'Sys.');
    h.addMessage('user', 'Keep rule.');
    h.addMessage('assistant', 'Detailed engineering context '.repeat(900));
    h.addMessage('user', 'Middle turn.');
    h.addMessage('assistant', 'More context '.repeat(200));
    h.addMessage('user', 'Tail message long enough to exceed retainTokens=5.');

    const gate = deferred();
    const started = deferred();
    h.setStreamHandler(async function* () {
      started.resolve();
      await gate.promise;
      yield { type: 'text-delta', text: validSummaryEn() };
      yield { type: 'finish', kind: 'stop' };
    });
    const sched = await h.engine.sessionMemory.maybeSchedule({ session: h.session, agent: h.agent });
    assert.equal(sched.scheduled, true);
    await started.promise;

    const traceEvents = [];
    withStageTraceContext({ enabled: true, memoryOnly: true, onEvent: (ev) => traceEvents.push(ev) }, () => {
      h.ctx.emit('session/event', h.session, { type: evType });
    });
    gate.resolve();
    await sched.promise;

    assert.equal(h.engine.sessionMemory.status(h.session.id).ready, false, `${evType} must clear stored memory`);
    assert.equal(
      h.engine.sessionMemory._store().read(h.session.id).callsUsed,
      1,
      `${evType} must NEVER reset callsUsed billing counter`,
    );
    assert.ok(
      traceEvents.some((ev) => ev.stage === 'sessionMemoryInvalidate' && ev.reason === 'scope-invalidated' && ev.mode === 'full'),
    );
  }
});

for (const engineDispose of cleanups) {
  try { engineDispose(); } catch {}
}
for (const dir of roots) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
}

console.log(JSON.stringify({ passed: results.filter((r) => r.pass).length, failed: results.filter((r) => !r.pass).length, results }, null, 2));
if (results.some((r) => !r.pass)) process.exitCode = 1;
