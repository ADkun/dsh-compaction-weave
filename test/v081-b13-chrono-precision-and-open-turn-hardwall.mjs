import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CompactionArchive } from '../lib/history.js';
import { CompactBM25FIndex, prepareSpanForSearch } from '../lib/history-search.js';
import { __test as toolsTest } from '../lib/tools.js';
import { resolveCompactSpec, resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { estimateHostHeuristicMessage } from '../lib/meter.js';
import { estimateStage1Sweep } from '../lib/microcompact.js';
import { OBSERVATION_MASK_MARKER } from '../lib/observation-mask.js';
import { hasContinuation } from '../lib/continuation.js';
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

function makeV2Summary(extra = 'Preserved prior multi-turn context without losing open-turn tool evidence.') {
  return EN_V2_SECTION_TITLES.map((title, idx) =>
    `## ${idx + 1}. ${title}\n${idx === 3 ? '[filled by engine]' : idx === 0 ? extra : '(none)'}`,
  ).join('\n\n');
}

function createHarness({
  provider = 'deepseek',
  model = 'deepseek-chat',
  windowTokens = 100000,
  headerMaxTokens = 16384,
  extraConfig = {},
  streamHandler = null,
  measureOverride = null,
} = {}) {
  return async () => {
    const events = [];
    const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
    const listeners = new Map();

    const agent = {
      session: null,
      options: { provider, model },
      inbox: { nextStep: [], nextTurn: [], prepend() {} },
      runMaintenance: (fn) => fn(new AbortController().signal),
    };

    const session = {
      id: `sess-b13-${randomUUID()}`,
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
        tools: [
          {
            type: 'function',
            function: {
              name: 'history_search',
              parameters: { type: 'object', properties: { query: { type: 'string' } } },
            },
          },
          {
            type: 'function',
            function: {
              name: 'history_read',
              parameters: { type: 'object', properties: { seq: { type: 'number' } } },
            },
          },
        ],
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
          if (measureOverride) return measureOverride(s);
          const nodes = (s.surface?.nodes ?? []).map((seq) => {
            const tokens = estimateHostHeuristicMessage(s.deriveEventMessage(s.eventAt(seq)));
            return { seq, tokens, heuristicTokens: tokens };
          });
          const totalTokens = nodes.reduce((sum, n) => sum + n.tokens, 0);
          return { nodes, totalTokens };
        },
      },
      llm: {
        async resolveModelInfo() {
          return { contextWindow: windowTokens, defaultMaxTokens: headerMaxTokens };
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

    const root = await mkdtemp(join(TEST_BASE, 'weave-b13-'));
    const cfg = resolveConfig({
      auto: true,
      archiveDir: join(root, 'archive'),
      ...extraConfig,
    }).config;
    const engine = new WeaveCompactionEngine(ctx, cfg);
    engine.historyToolsAvailable = true;
    engine._agentBySession.set(session, agent);

    const addSystem = (text) =>
      session.append('system/message', { message: { id: randomUUID(), role: 'system', content: [{ type: 'text', text }] } }, { surfaceOp: 'append' });
    const addUser = (text, opts = {}) =>
      session.append('user/message', { content: [{ type: 'text', text }], source: { kind: 'user' }, ...(opts.turn !== undefined ? { turn: opts.turn } : {}) }, { surfaceOp: 'append' });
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
        {
          message: {
            id: randomUUID(),
            role: 'tool',
            toolCallId,
            content: [{ type: 'text', text }],
          },
        },
        { surfaceOp: 'append' },
      );
    };

    const cleanup = async () => {
      engine.dispose();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    };

    return { root, session, agent, ctx, surface, events, engine, addSystem, addUser, addAssistant, addToolResult, cleanup };
  };
}

// ── Case A1: MRCR 8n haystack chronological search keeps all exact hits, 0 noise ──
await test('b13-case-a1-chronological-search-excludes-partial-noise-when-exact-hits-exist', async () => {
  const distractorTopics = ['pears', 'erasers', 'lanterns', 'teacups', 'hammers', 'bridges', 'candles', 'violins'];
  const entries = [];
  for (let i = 0; i < 64; i += 1) {
    const seq = 9 + i * 7;
    const topic = distractorTopics[i % distractorTopics.length];
    const genre = i % 2 === 0 ? 'essay' : 'play';
    entries.push({
      seq,
      role: i % 2 === 0 ? 'user' : 'assistant',
      kind: i % 2 === 0 ? 'user' : 'assistant',
      text: `Please write a short ${genre} about ${topic}. Keep the tone crisp and self-contained.`,
    });
  }
  const exactSeqs = [333, 555, 777, 813, 991, 1107];
  for (const seq of exactSeqs) {
    entries.push({
      seq,
      role: 'user',
      kind: 'user',
      text: `Needle request #${seq}: Please write a short essay about distance and perceived closeness.`,
    });
  }
  entries.sort((a, b) => a.seq - b.seq);

  const index = new CompactBM25FIndex([prepareSpanForSearch({ compactionId: 'cmp-mrcr', entries })]);
  const direct = index.search('write a short essay about distance', { order: 'chronological', limit: 20 });
  assert.equal(direct.totalMatches, 6, 'chronological exact tier must count strictly the 6 deduplicated exact hits');
  assert.deepEqual(direct.hits.map((h) => h.seq), exactSeqs);
  assert.ok(direct.hits.every((h) => h.excerpt.includes('distance') && !/pears|erasers/i.test(h.excerpt)));

  // Also test through CompactionArchive + history_search tool end-to-end
  const root = await mkdtemp(join(TEST_BASE, 'weave-b13-a1-'));
  try {
    const archive = new CompactionArchive(root);
    const sessionId = 'mrcr-chrono-exact';
    await archive.writeSpan({
      sessionId,
      compactionId: 'cmp-mrcr',
      entries,
    });
    const tracker = toolsTest.createTurnRecallTracker();
    const out = await toolsTest.runTool(
      'history_search',
      archive,
      { query: 'write a short essay about distance', order: 'chronological', limit: 20 },
      { session: { id: sessionId } },
      tracker,
    );
    assert.ok(out.includes('6/6 matches'), `expected 6/6 exact matches, got:\n${out.slice(0, 400)}`);
    for (const seq of exactSeqs) {
      assert.ok(out.includes(`seq=${seq}`), `missing exact hit seq=${seq}`);
    }
    assert.equal(/\b(pears|erasers)\b/i.test(out), false, 'noise distractors must not leak into chronological results');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ── Case A2: Fuzzy chronological fallback (exactCandidates.length === 0) filters generic noise ──
await test('b13-case-a2-fuzzy-chronological-guardrail-blocks-low-idf-flood', () => {
  const distractorTopics = ['pears', 'erasers', 'lanterns', 'teacups', 'hammers', 'bridges', 'candles', 'violins'];
  const entries = [];
  for (let i = 0; i < 64; i += 1) {
    const seq = 10 + i * 5;
    const topic = distractorTopics[i % distractorTopics.length];
    entries.push({
      seq,
      role: 'user',
      kind: 'user',
      text: `Please write a short essay about ${topic} right away.`,
    });
  }
  // Fuzzy/paraphrased targets: omit exact "on", contain high-IDF "astrophysics" + partial terms
  entries.push({
    seq: 880,
    role: 'user',
    kind: 'user',
    text: 'Draft a compact essay covering astrophysics principles and orbital mechanics.',
  });
  entries.push({
    seq: 950,
    role: 'assistant',
    kind: 'assistant',
    text: 'Outlining astrophysics essay section on gravitational lensing.',
  });

  const index = new CompactBM25FIndex([prepareSpanForSearch({ compactionId: 'cmp-fuzzy', entries })]);
  const res = index.search('write a short essay on astrophysics', { order: 'chronological', limit: 10 });
  assert.deepEqual(
    res.hits.map((h) => h.seq),
    [880, 950],
    'fuzzy chronological search must keep high-IDF astrophysics matches instead of generic write/short/essay flood',
  );
  assert.equal(res.totalMatches, 2);
});

// ── Case A3: Streaming CompactionArchive.search evicts pure-noise spans before exact spans ──
await test('b13-case-a3-streaming-chronological-evicts-noise-spans-before-exact-spans', async () => {
  const root = await mkdtemp(join(TEST_BASE, 'weave-b13-a3-'));
  try {
    const archive = new CompactionArchive(root);
    // Large enough to keep 2 spans under streaming mode while evicting the 3rd weakest span
    archive.maxSearchCacheSessionBytes = 9000;
    const sessionId = 'mrcr-stream-chrono';

    const span1Entries = [];
    for (let i = 0; i < 40; i += 1) {
      span1Entries.push({
        seq: 10 + i * 4,
        role: 'user',
        kind: 'user',
        text: `Please write a short essay about pears item #${i} ` + 'filler noise text '.repeat(12),
      });
    }
    const span2Entries = [
      ...Array.from({ length: 12 }, (_, i) => ({
        seq: 300 + i * 4,
        role: 'assistant',
        kind: 'assistant',
        text: `Please write a short essay about erasers #${i}.`,
      })),
      { seq: 360, role: 'user', kind: 'user', text: 'Target one: write a short essay about distance.' },
      { seq: 420, role: 'user', kind: 'user', text: 'Target two: write a short essay about distance.' },
      { seq: 510, role: 'user', kind: 'user', text: 'Target three: write a short essay about distance.' },
    ];
    const span3Entries = [
      ...Array.from({ length: 12 }, (_, i) => ({
        seq: 800 + i * 4,
        role: 'assistant',
        kind: 'assistant',
        text: `Please write a short essay about hammers #${i}.`,
      })),
      { seq: 900, role: 'user', kind: 'user', text: 'Target four: write a short essay about distance.' },
      { seq: 1010, role: 'user', kind: 'user', text: 'Target five: write a short essay about distance.' },
      { seq: 1120, role: 'user', kind: 'user', text: 'Target six: write a short essay about distance.' },
    ];

    await archive.writeSpan({ sessionId, compactionId: 'cmp-noise', entries: span1Entries });
    await archive.writeSpan({ sessionId, compactionId: 'cmp-exact-1', entries: span2Entries });
    await archive.writeSpan({ sessionId, compactionId: 'cmp-exact-2', entries: span3Entries });

    const res = await archive.search(sessionId, 'write a short essay about distance', {
      order: 'chronological',
      limit: 20,
    });
    assert.deepEqual(res.hits.map((h) => h.seq), [360, 420, 510, 900, 1010, 1120]);
    assert.equal(res.totalMatches, 6);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ── Case B: 100K/16384/0.80 protects sole unread history_search result ahead of Stage-2 ──
await test('b13-case-b-100k-16384-0.80-hardwall-fixed-and-sole-recall-preserved-across-stage2', async () => {
  const mk = createHarness({
    windowTokens: 100000,
    headerMaxTokens: 16384, // messageBudgetTokens = 83,616
    extraConfig: {
      thresholdRatio: 0.8, // thresholdTokens = 80,000
      headroomTokens: 0,
      retainTokens: 12000,
      minimumReductionRatio: 0.2,
      observationMaskThresholdChars: 500,
      microcompactThresholdChars: 500,
      microcompactKeepRecentTools: 0,
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 100,
    },
  });
  const h = await mk();
  try {
    h.addSystem('System baseline instruction.');
    for (let i = 0; i < 10; i += 1) {
      h.addUser(`Historical dialogue turn ${i}: ` + 'user_requirement_context_entry '.repeat(350));
      h.addAssistant(`Historical assistant turn ${i}: ` + 'assistant_analysis_output_entry '.repeat(650));
    }

    h.session.append('turn/start', { turn: 7 });
    h.addUser('Find the 6 needles about distance in chronological order.');
    h.addAssistant('Running history_search now.', undefined, [
      { callId: 'call-mrcr-1', toolName: 'history_search', args: { query: 'write a short essay about distance' } },
    ]);
    const soleRecall = h.addToolResult(
      'call-mrcr-1',
      'history_search',
      'EXACT_MRCR_NEEDLE_BATCH ' + 'needle_fragment_alpha_distance_record '.repeat(680),
      { query: 'write a short essay about distance' },
    );

    const m = await h.engine._measure(h.session);
    const spec = resolveCompactSpec(h.engine.config, 100000, 16384);
    assert.equal(spec.thresholdTokens, 80000);
    assert.equal(spec.messageBudgetTokens, 83616);

    const sweepAt82k = estimateStage1Sweep({
      session: h.session,
      measurement: { ...m, totalTokens: 82500 },
      retainTokens: spec.retainTokens,
      policy: h.engine.config,
      spec,
      mode: 'pressure',
      previewOnly: true,
    });
    assert.equal(sweepAt82k.hardWallTokens, 81808, 'hardWallTokens must exceed thresholdTokens (80,000)');
    assert.ok(sweepAt82k.hardWallTokens > spec.thresholdTokens);
    assert.equal(sweepAt82k.hasCandidates, false, 'sole unread recall must not be targeted while Stage-2 prior history exists');
    assert.equal(sweepAt82k.shouldEnter, false);

    // Even when slightly above messageBudgetTokens (e.g. 84,900), Stage-2 will compact ~76K of prior history immediately
    const sweepAt85k = estimateStage1Sweep({
      session: h.session,
      measurement: { ...m, totalTokens: 84900 },
      retainTokens: spec.retainTokens,
      policy: h.engine.config,
      spec,
      mode: 'pressure',
      previewOnly: true,
    });
    assert.equal(sweepAt85k.hasCandidates, false, 'must still spare sole unread recall when Stage-2 prior history exists');
    assert.equal(sweepAt85k.shouldEnter, false);

    // End-to-end engine compaction must run Stage-2 on prior dialogue and keep soleRecall verbatim unmasked
    assert.ok(m.totalTokens >= 80000, `expected test surface >= 80,000 tokens, got ${m.totalTokens}`);
    const compactRes = await h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal);
    assert.ok(compactRes, 'Stage-2 compaction must succeed');
    assert.equal(hasContinuation(h.session), false);
    assert.ok(h.surface.nodes.includes(soleRecall.seq), 'sole unread history_search result must remain live on surface');

    const soleLiveMsg = h.session.deriveEventMessage(h.session.eventAt(soleRecall.seq));
    const soleLiveText = soleLiveMsg?.content?.[0]?.text ?? '';
    assert.ok(soleLiveText.includes('EXACT_MRCR_NEEDLE_BATCH'));
    assert.equal(soleLiveText.includes(OBSERVATION_MASK_MARKER), false, 'sole unread recall must stay unmasked verbatim');
  } finally {
    await h.cleanup();
  }
});

// ── Case C: Positive guardrails (>=2 recalls eviction & indivisible no-prior-history rescue) ──
await test('b13-case-c-positive-guardrails-multi-recall-and-no-prior-burst-rescue', async () => {
  const mk = createHarness({
    windowTokens: 56000,
    headerMaxTokens: 2048,
    extraConfig: {
      thresholdRatio: 0.5, // thresholdTokens = 28,000, messageBudgetTokens = 53,952 (92% = 49,635 > 28,000)
      headroomTokens: 0,
      retainTokens: 4000,
      minimumReductionRatio: 0.2,
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 100,
      observationMaskingEnabled: true,
      observationMaskThresholdChars: 500,
      microcompactEnabled: false,
      continuationEnabled: true,
      archiveEnabled: true,
    },
  });

  // C1: >= 2 open-turn recalls with substantial prior history:
  // - below messageBudgetTokens and insufficient => shouldEnter === false (wait for Stage-2)
  // - above messageBudgetTokens => evicts oldest recall while preserving newest recall
  const h1 = await mk();
  try {
    h1.addSystem('Sys.');
    for (let i = 0; i < 4; i += 1) {
      h1.addUser(`Prior req ${i}: ` + 'prior_dialogue_history_word '.repeat(260));
      h1.addAssistant(`Prior ack ${i}: ` + 'prior_assistant_history_word '.repeat(260));
    }
    h1.session.append('turn/start', { turn: 5 });
    h1.addUser('Run two searches in open turn.');
    h1.addAssistant('Call 1', undefined, [{ callId: 'c-old', toolName: 'history_search', args: { query: 'old' } }]);
    const rOld = h1.addToolResult('c-old', 'history_search', 'OLD_RECALL_TEXT ' + 'r1 '.repeat(1200));
    h1.addAssistant('Call 2', undefined, [{ callId: 'c-new', toolName: 'history_read', args: { seq: 1 } }]);
    const rNew = h1.addToolResult('c-new', 'history_read', 'NEW_RECALL_TEXT ' + 'r2 '.repeat(1200));

    const spec = resolveCompactSpec(h1.engine.config, 56000, 2048);
    const m = await h1.engine._measure(h1.session);

    const belowCeilingSweep = estimateStage1Sweep({
      session: h1.session,
      measurement: { ...m, totalTokens: 51000 }, // >= 92% hardWall (49,635), < messageBudgetTokens (53,952)
      retainTokens: spec.retainTokens,
      policy: h1.engine.config,
      spec,
      mode: 'pressure',
      previewOnly: true,
    });
    assert.equal(belowCeilingSweep.hasCandidates, true);
    assert.equal(belowCeilingSweep.maskPlan?.targets?.length, 1);
    assert.equal(belowCeilingSweep.maskPlan.targets[0].seq, rOld.seq);
    assert.equal(belowCeilingSweep.sufficient, false);
    assert.equal(belowCeilingSweep.shouldEnter, false, 'insufficient Pass 2 should defer to Stage-2 below messageBudgetTokens');

    const atCeilingSweep = estimateStage1Sweep({
      session: h1.session,
      measurement: { ...m, totalTokens: spec.messageBudgetTokens },
      retainTokens: spec.retainTokens,
      policy: h1.engine.config,
      spec,
      mode: 'pressure',
      previewOnly: true,
    });
    assert.equal(atCeilingSweep.shouldEnter, true, 'at messageBudgetTokens ceiling Pass 2 must enter to evict rOld');
    assert.deepEqual(atCeilingSweep.maskPlan?.targets?.map((t) => t.seq), [rOld.seq]);
    assert.equal(atCeilingSweep.maskPlan.targets.some((t) => t.seq === rNew.seq), false);
  } finally {
    await h1.cleanup();
  }

  // C2: No compactable prior history + indivisible parallel open-turn burst over threshold => tryOpenTurnToolRescue saves oldest-first
  const h2 = await mk();
  try {
    h2.addSystem('Sys.');
    h2.session.append('turn/start', { turn: 1 });
    h2.addUser('Run 4 parallel history_read calls immediately.');
    h2.addAssistant(
      'Parallel batch',
      undefined,
      [1, 2, 3, 4].map((i) => ({ callId: `burst-${i}`, toolName: 'history_read', args: { seq: i } })),
    );
    const resultsList = [1, 2, 3, 4].map((i) =>
      h2.addToolResult(`burst-${i}`, 'history_read', `BURST_${i} ` + `evidence_${i}_line `.repeat(2000), { seq: i }),
    );
    const trace = [];
    const res = await withStageTraceContext(
      { enabled: true, onEvent: (ev) => trace.push(ev) },
      () => h2.engine.compactIfNeeded(h2.agent, 'pressure', new AbortController().signal),
    );
    assert.ok(res, 'tryOpenTurnToolRescue must rescue indivisible burst');
    assert.equal(hasContinuation(h2.session), false);
    assert.ok(trace.some((e) => e.stage === 'openTurnToolRescueCommitted'));
    assert.equal(h2.surface.nodes.includes(resultsList[0].seq), false, 'oldest burst item must be masked');
    assert.equal(h2.surface.nodes.includes(resultsList[3].seq), true, 'newest burst item must stay verbatim');
  } finally {
    await h2.cleanup();
  }
});

// ── B03 Case 1: Serial multi-step open-turn recalls rescue via Tier 1.5 (0 Stage-2 LLM calls) ──
await test('b03-case-1-serial-open-turn-recalls-rescue-tier15-zero-stage2-llm', async () => {
  const llmCalls = [];
  const mk = createHarness({
    provider: 'openai',
    model: 'gpt-6.1-sol',
    windowTokens: 200000,
    headerMaxTokens: 16384, // hardWall = 168,926 >> surface ~49k
    extraConfig: {
      thresholdRatio: 0.14, // thresholdTokens = 28,000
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
    streamHandler: async function* (opts) {
      llmCalls.push(opts);
      const text = makeV2Summary();
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'usage', usage: { inputTokens: 200, outputTokens: 80 } };
      yield { type: 'finish', finishReason: 'stop' };
    },
  });
  const h = await mk();
  try {
    h.addSystem('System baseline.');
    h.addUser('Initial baseline prompt: ' + 'prior_task_requirement '.repeat(400));
    h.addAssistant('Initial baseline reply: ' + 'prior_task_reply '.repeat(400));
    h.addAssistant('Initial phase complete.');
    await h.engine.compactNow(h.agent, new AbortController().signal);
    llmCalls.length = 0;

    h.session.append('turn/start', { turn: 2 });
    const afterR1 = h.addUser('after-R1: analyze all three historical read batches carefully.');
    h.addAssistant('Read 1.', undefined, [{ callId: 'b03-1', toolName: 'history_read', args: { seq: 1 } }]);
    const t1 = h.addToolResult('b03-1', 'history_read', 'SERIAL_READ_1 ' + 'read_evidence_record_alpha_word '.repeat(2000), { seq: 1 });
    h.addAssistant('Read 2.', undefined, [{ callId: 'b03-2', toolName: 'history_read', args: { seq: 2 } }]);
    const t2 = h.addToolResult('b03-2', 'history_read', 'SERIAL_READ_2 ' + 'read_evidence_record_bravo_word '.repeat(2000), { seq: 2 });
    h.addAssistant('Read 3.', undefined, [{ callId: 'b03-3', toolName: 'history_read', args: { seq: 3 } }]);
    const t3 = h.addToolResult('b03-3', 'history_read', 'SERIAL_READ_3 ' + 'read_evidence_record_charlie_word '.repeat(2000), { seq: 3 });

    const pre = await h.engine._measure(h.session);
    assert.ok(pre.totalTokens >= 45000 && pre.totalTokens < 168926, `unexpected pre total ${pre.totalTokens}`);

    const trace = [];
    const res = await withStageTraceContext(
      { enabled: true, onEvent: (ev) => trace.push(ev) },
      () => h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal),
    );
    assert.ok(res, 'expected Tier 1.5 rescue result');
    assert.equal(llmCalls.length, 0, 'Tier 1.5 must resolve pressure with 0 Stage-2 LLM calls');
    assert.equal(hasContinuation(h.session), false);
    assert.equal(trace.some((e) => e.stage === 'openTurnProtectionRelaxed'), false, 'must not relax Stage-2 when Tier 1.5 suffices');
    const rescueEv = trace.find((e) => e.stage === 'openTurnToolRescueCommitted');
    assert.ok(rescueEv && rescueEv.count === 2, `expected Tier 1.5 to mask oldest 2 tools, got ${JSON.stringify(rescueEv)}`);

    const post = await h.engine._measure(h.session);
    assert.ok(post.totalTokens < 28000, `expected post total < 28000, got ${post.totalTokens}`);
    assert.equal(h.surface.nodes.includes(afterR1.seq), true, 'after-R1 user question must remain live');
    assert.equal(h.surface.nodes.includes(t1.seq), false, 'oldest serial tool t1 must be masked');
    assert.equal(h.surface.nodes.includes(t2.seq), false, 'second serial tool t2 must be masked');
    assert.equal(h.surface.nodes.includes(t3.seq), true, 'newest serial tool t3 must stay verbatim on surface');
    const t3Text = h.session.deriveEventMessage(h.session.eventAt(t3.seq))?.content?.[0]?.text ?? '';
    assert.ok(t3Text.includes('SERIAL_READ_3') && !t3Text.includes(OBSERVATION_MASK_MARKER));
  } finally {
    await h.cleanup();
  }
});

// ── B03 Case 2: Tier 1.5 insufficient refreshes measurement/surface and falls back cleanly to relaxed Stage-2 ──
await test('b03-case-2-tier15-insufficient-refreshes-surface-and-falls-back-to-relaxed-stage2', async () => {
  const llmCalls = [];
  const mk = createHarness({
    provider: 'openai',
    model: 'gpt-6.1-sol',
    windowTokens: 200000,
    headerMaxTokens: 16384,
    extraConfig: {
      thresholdRatio: 0.14, // thresholdTokens = 28,000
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
    streamHandler: async function* (opts) {
      llmCalls.push(opts);
      const text = makeV2Summary('Compacted earlier open-turn prose after Tier 1.5 masked t1.');
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'usage', usage: { inputTokens: 300, outputTokens: 100 } };
      yield { type: 'finish', finishReason: 'stop' };
    },
  });
  const h = await mk();
  try {
    h.addSystem('System baseline.');
    h.addUser('Initial baseline prompt: ' + 'prior_task_requirement '.repeat(400));
    h.addAssistant('Initial baseline reply: ' + 'prior_task_reply '.repeat(400));
    h.addAssistant('Initial phase complete.');
    await h.engine.compactNow(h.agent, new AbortController().signal);
    llmCalls.length = 0;

    h.session.append('turn/start', { turn: 2 });
    h.addUser('after-R1: analyze multi-step reasoning + tool results.');
    h.addAssistant('Step 1.', undefined, [{ callId: 'b03-c2-1', toolName: 'history_read', args: { seq: 1 } }]);
    const t1 = h.addToolResult('b03-c2-1', 'history_read', 'T1_MASKABLE ' + 't1_evidence_token '.repeat(1200)); // ~5.4K maskable
    // Heavy assistant prose (~21K tokens) + tiny short tool result (< observationMaskThresholdChars)
    h.addAssistant(
      'Step 2 verbose analysis: ' + 'assistant_reasoning_record_chunk '.repeat(2600),
      undefined,
      [{ callId: 'b03-c2-2', toolName: 'history_read', args: { seq: 2 } }],
    );
    const t2 = h.addToolResult('b03-c2-2', 'history_read', 'T2_SHORT_OK');
    h.addAssistant('Step 3.', undefined, [{ callId: 'b03-c2-3', toolName: 'history_read', args: { seq: 3 } }]);
    const t3 = h.addToolResult('b03-c2-3', 'history_read', 'T3_NEWEST_KEEP ' + 't3_latest_evidence '.repeat(1800)); // ~8.5K

    const pre = await h.engine._measure(h.session);
    assert.ok(pre.totalTokens >= 34000, `expected pre total >= 34000, got ${pre.totalTokens}`);

    const trace = [];
    const res = await withStageTraceContext(
      { enabled: true, onEvent: (ev) => trace.push(ev) },
      () => h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal),
    );
    assert.ok(res && typeof res.replacementSeq === 'number', 'relaxed Stage-2 must still commit after partial Tier 1.5');
    assert.equal(llmCalls.length, 1, 'must fall through cleanly to 1 Stage-2 LLM call after partial Tier 1.5');
    assert.equal(hasContinuation(h.session), false);
    assert.ok(trace.some((e) => e.stage === 'openTurnToolRescueCommitted' && e.count === 1), 't1 must be masked first by Tier 1.5');
    assert.ok(trace.some((e) => e.stage === 'openTurnProtectionRelaxed'), 'must relax Stage-2 after refreshed measurement stays >= threshold');

    const post = await h.engine._measure(h.session);
    assert.ok(post.totalTokens < 28000, `expected final surface < 28000, got ${post.totalTokens}`);
    assert.equal(h.surface.nodes.includes(t1.seq), false, 'masked t1 should be absent from final surface');
    assert.equal(h.surface.nodes.includes(t2.seq), false, 't2 should have been absorbed into relaxed Stage-2 summary');
    assert.equal(h.surface.nodes.includes(t3.seq), true, 'newest t3 must survive on surface');
  } finally {
    await h.cleanup();
  }
});

// ── B03 Case 3: Single unread tool spared in Tier 1.5 (Tier 2.5 rescue) & Entry B rescues after prefix ──
await test('b03-case-3-single-unread-tool-spared-in-tier15-rescued-in-tier25-and-entry-b-after-prefix', async () => {
  // 3A: Single unread oversized tool result => Tier 1.5 skips, Stage-2 gets range=null, Tier 2.5 rescues without BLOCKED
  const calls3A = [];
  const mk3A = createHarness({
    provider: 'openai',
    model: 'gpt-6.1-sol',
    windowTokens: 200000,
    headerMaxTokens: 16384,
    extraConfig: {
      thresholdRatio: 0.14, // 28,000
      headroomTokens: 0,
      retainTokens: 4000,
      minimumReductionRatio: 0.2,
      observationMaskingEnabled: true,
      observationMaskThresholdChars: 4000,
      microcompactEnabled: false,
      continuationEnabled: true,
      archiveEnabled: true,
    },
    streamHandler: async function* (opts) {
      calls3A.push(opts);
      const text = makeV2Summary();
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 50 } };
      yield { type: 'finish', finishReason: 'stop' };
    },
  });
  const h3A = await mk3A();
  try {
    h3A.addSystem('Sys.');
    h3A.session.append('turn/start', { turn: 1 });
    h3A.addAssistant('Calling history_read.', undefined, [{ callId: 'solo-1', toolName: 'history_read', args: { seq: 1 } }]);
    const solo = h3A.addToolResult('solo-1', 'history_read', 'SOLO_GIANT ' + 'giant_payload_record '.repeat(6800));

    const trace3A = [];
    const res3A = await withStageTraceContext(
      { enabled: true, onEvent: (ev) => trace3A.push(ev) },
      () => h3A.engine.compactIfNeeded(h3A.agent, 'pressure', new AbortController().signal),
    );
    assert.ok(res3A, 'Tier 2.5 must rescue single indivisible tool burst without COMPACTION_CAPACITY_BLOCKED');
    assert.equal(calls3A.length, 0);
    assert.equal(hasContinuation(h3A.session), false);
    assert.equal(h3A.surface.nodes.includes(solo.seq), false);
    assert.ok(trace3A.some((e) => e.stage === 'openTurnToolRescueCommitted' && e.count === 1));
    assert.ok((await h3A.engine._measure(h3A.session)).totalTokens < 28000);
  } finally {
    await h3A.cleanup();
  }

  // 3B: Entry B — compactable prior prefix followed by multi-step open-turn recalls:
  // Attempt 1 compacts prefix (1 LLM call); Attempt 2 hits Entry B -> Tier 1.5 rescues t1 (< 28k) with 0 second LLM call
  const calls3B = [];
  const mk3B = createHarness({
    provider: 'openai',
    model: 'gpt-6.1-sol',
    windowTokens: 200000,
    headerMaxTokens: 16384,
    extraConfig: {
      thresholdRatio: 0.14, // thresholdTokens = 28,000
      headroomTokens: 0,
      retainTokens: 4000,
      minimumReductionRatio: 0.15,
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 100,
      observationMaskingEnabled: true,
      observationMaskThresholdChars: 4000,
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
        const tok = estimateHostHeuristicMessage(s.deriveEventMessage(ev));
        return { seq, tokens: tok, heuristicTokens: tok };
      });
      return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
    },
    streamHandler: async function* (opts) {
      calls3B.push(opts);
      const text = makeV2Summary('Prefix summary digest completed cleanly.');
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'usage', usage: { inputTokens: 400, outputTokens: 200 } };
      yield { type: 'finish', finishReason: 'stop' };
    },
  });
  const h3B = await mk3B();
  try {
    h3B.addSystem('Sys.');
    const u0 = h3B.addUser('Prior turn task: ' + 'prior_prefix_requirement '.repeat(1750)); // ~11K
    const a0 = h3B.addAssistant('Prior turn reply: ' + 'prior_prefix_analysis '.repeat(2000)); // ~11K

    h3B.session.append('turn/start', { turn: 2 });
    const afterR1 = h3B.addUser('after-R1: keep my question and newest t2 intact.');
    h3B.addAssistant('Call t1', undefined, [{ callId: 'b-1', toolName: 'history_read', args: { seq: 1 } }]);
    const t1 = h3B.addToolResult('b-1', 'history_read', 'ENTRYB_T1 ' + 'serial_record_one '.repeat(2650)); // ~12K
    h3B.addAssistant('Call t2', undefined, [{ callId: 'b-2', toolName: 'history_read', args: { seq: 2 } }]);
    const t2 = h3B.addToolResult('b-2', 'history_read', 'ENTRYB_T2 ' + 'serial_record_two '.repeat(2650)); // ~12K

    const trace3B = [];
    const res3B = await withStageTraceContext(
      { enabled: true, onEvent: (ev) => trace3B.push(ev) },
      () => h3B.engine.compactIfNeeded(h3B.agent, 'pressure', new AbortController().signal),
    );
    assert.ok(res3B, 'expected Entry B combined prefix + Tier 1.5 result');
    assert.equal(calls3B.length, 1, 'must run only 1 Stage-2 LLM call for prefix, then resolve open turn via Tier 1.5');
    assert.equal(hasContinuation(h3B.session), false);
    assert.equal(trace3B.some((e) => e.stage === 'openTurnProtectionRelaxed'), false, 'Entry B must NOT relax Stage-2 when Tier 1.5 brings tokens < threshold');
    assert.ok(trace3B.some((e) => e.stage === 'openTurnToolRescueCommitted' && e.count === 1), 'Tier 1.5 must mask oldest t1');
    assert.equal(h3B.surface.nodes.includes(u0.seq), false);
    assert.equal(h3B.surface.nodes.includes(a0.seq), false);
    assert.equal(h3B.surface.nodes.includes(afterR1.seq), true, 'after-R1 user message must survive intact');
    assert.equal(h3B.surface.nodes.includes(t1.seq), false, 'oldest t1 must be masked');
    assert.equal(h3B.surface.nodes.includes(t2.seq), true, 'newest t2 must stay verbatim');
    const t2Text = h3B.session.deriveEventMessage(h3B.session.eventAt(t2.seq))?.content?.[0]?.text ?? '';
    assert.ok(t2Text.includes('ENTRYB_T2') && !t2Text.includes(OBSERVATION_MASK_MARKER));
  } finally {
    await h3B.cleanup();
  }
});

const failed = results.filter((r) => !r.pass);
console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, results }, null, 2));
if (failed.length > 0) process.exit(1);
