import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_CONFIG,
  EXPLICIT_CONFIG_KEYS,
  resolveConfig,
  resolveManualRetainTokens,
  resolveTargetPolicy,
} from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { decorateCompactCommand, parseCompactSubcommand } from '../lib/command-compact.js';
import { CompactionArchive } from '../lib/history.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';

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

function validV2Summary(body = 'Compressed earlier context cleanly.') {
  const headings = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);
  return headings
    .map((h, i) => {
      if (i === 0) return `${h}\nKeep existing session constraints.`;
      if (i === 1) return `${h}\n${body}`;
      if (i === 3) return `${h}\n[filled by engine]`;
      return `${h}\nProceed carefully.`;
    })
    .join('\n\n');
}

function makeManualFixture(root, { extraConfig = {}, windowTokens = 128000, streamHandler, measureAdjust } = {}) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const llmCalls = [];
  const session = {
    id: `w2b-${randomUUID()}`,
    surface,
    get seq() { return events.length; },
    eventAt: seq => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({ config: { provider: 'p', model: 'm', maxTokens: 4096 }, tools: [] }),
    toolHistory: () => [],
    deriveEventMessage(e) {
      if (!e) return undefined;
      if (e.type === 'system/message') return e.data?.message ?? e.data;
      if (e.type === 'assistant/message') return e.data?.message ?? e.data;
      if (e.type === 'tool/result') {
        const msg = e.data?.message ?? e.data;
        return { role: 'tool', toolCallId: msg?.toolCallId, toolName: msg?.toolName, content: msg?.content };
      }
      if (e.type === 'user/message') return e.data;
      return undefined;
    },
    append(type, data, options = {}) {
      const ev = { seq: events.length, time: Date.now(), type, data };
      events.push(ev);
      const op = options.surfaceOp;
      if (op?.op === 'replace') {
        const a = surface.nodes.indexOf(op.startSeq);
        const b = surface.nodes.indexOf(op.endSeq);
        assert.ok(a >= 0 && b >= a, `invalid replace range ${op.startSeq}..${op.endSeq}`);
        surface.nodes.splice(a, b - a + 1, ev.seq);
        surface.replaceGeneration += 1;
        surface.contentGeneration += 1;
      } else if (op === 'append') {
        surface.nodes.push(ev.seq);
        surface.contentGeneration += 1;
      }
      return ev;
    },
  };

  const addSystem = text =>
    session.append('system/message', { message: { id: randomUUID(), role: 'system', content: [{ type: 'text', text }] } }, { surfaceOp: 'append' });
  const addUser = text =>
    session.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  const addAssistant = (contentBlocks, id = randomUUID()) =>
    session.append('assistant/message', { message: { id, role: 'assistant', content: contentBlocks } }, { surfaceOp: 'append' });
  const addToolResult = (toolCallId, toolName, text, args = {}) => {
    session.append('tool/call', { callId: toolCallId, name: toolName, arguments: args });
    return session.append(
      'tool/result',
      { message: { id: randomUUID(), role: 'tool', toolCallId, toolName, content: [{ type: 'text', text }] } },
      { surfaceOp: 'append' },
    );
  };

  const measure = () => {
    const rawNodes = surface.nodes.map(seq => {
      const msg = session.deriveEventMessage(events[seq]);
      return { seq, tokens: Math.max(1, approxTokens(blocksToText(msg?.content))) };
    });
    const nodes = typeof measureAdjust === 'function'
      ? measureAdjust({ nodes: rawNodes, surface, events })
      : rawNodes;
    return { nodes, totalTokens: nodes.reduce((n, x) => n + x.tokens, 0) };
  };

  const ctx = {
    on: () => () => {},
    provide: () => {},
    logger: { info: () => {}, warn: () => {} },
    sessions: { flush: async () => {} },
    tokenMeter: { measure },
    llm: {
      async resolveModelInfo() { return { contextWindow: windowTokens }; },
      async *stream(req) {
        llmCalls.push(req);
        const text = typeof streamHandler === 'function' ? await streamHandler(req, llmCalls.length) : validV2Summary();
        yield { type: 'text-delta', text };
        yield { type: 'finish', kind: 'stop' };
      },
    },
  };

  const config = resolveConfig({
    archiveDir: join(root, 'archive'),
    language: 'en',
    summaryRetryCount: 0,
    summaryRetryDelayMs: 0,
    observationMaskingEnabled: false,
    microcompactEnabled: false,
    sessionMemoryMode: 'off',
    proactiveEnabled: false,
    continuationEnabled: false,
    ...extraConfig,
  }).config;

  const engine = new WeaveCompactionEngine(ctx, config);
  engine.historyToolsAvailable = true;
  const agent = { session, options: { provider: 'p', model: 'm' }, runMaintenance: fn => fn(new AbortController().signal) };
  return {
    root,
    session,
    agent,
    engine,
    events,
    surface,
    llmCalls,
    addSystem,
    addUser,
    addAssistant,
    addToolResult,
    cleanup: async () => {
      engine.dispose();
    },
  };
}

await test('config-manual-retain-validation-explicit-tracking-and-target-policy-merge', () => {
  assert.equal(DEFAULT_CONFIG.manualRetainRatio, null);
  assert.equal(DEFAULT_CONFIG.manualRetainTokens, null);

  // Supports 0 and >= thresholdRatio without coupling to auto retainRatio < thresholdRatio check
  const zeroRatio = resolveConfig({ manualRetainRatio: 0, thresholdRatio: 0.8 }).config;
  assert.equal(zeroRatio.manualRetainRatio, 0);
  assert.equal(zeroRatio.manualRetainTokens, null);
  assert.equal(zeroRatio[EXPLICIT_CONFIG_KEYS].has('manualRetainRatio'), true);
  assert.equal(zeroRatio[EXPLICIT_CONFIG_KEYS].has('manualRetainTokens'), false);

  const highManualRatio = resolveConfig({ manualRetainRatio: 0.95, thresholdRatio: 0.8 }).config;
  assert.equal(highManualRatio.manualRetainRatio, 0.95);

  const fixedTokens = resolveConfig({ manualRetainTokens: 0 }).config;
  assert.equal(fixedTokens.manualRetainTokens, 0);
  assert.equal(fixedTokens[EXPLICIT_CONFIG_KEYS].has('manualRetainTokens'), true);

  // Invalid inputs & mutual exclusion throw clear errors
  assert.throws(() => resolveConfig({ manualRetainRatio: -0.1 }));
  assert.throws(() => resolveConfig({ manualRetainRatio: 1.0 }));
  assert.throws(() => resolveConfig({ manualRetainRatio: NaN }));
  assert.throws(() => resolveConfig({ manualRetainTokens: -1 }));
  assert.throws(() => resolveConfig({ manualRetainTokens: 12.5 }));
  assert.throws(() => resolveConfig({ manualRetainRatio: 0.1, manualRetainTokens: 1000 }));
  assert.throws(() =>
    resolveConfig({
      modelPolicies: [{ provider: 'p', model: 'm', manualRetainRatio: 0.1, manualRetainTokens: 1000 }],
    }),
  );

  // modelPolicies array supports one-way overrides and explicit null reset
  const baseWithGlobal = resolveConfig({
    manualRetainTokens: 6000,
    modelPolicies: [
      { provider: 'p', model: 'ratio-model', manualRetainRatio: 0.25 },
      { provider: 'p', model: 'reset-model', manualRetainTokens: null },
      { provider: 'p', model: 'auto-tokens-model', retainTokens: 2000 },
    ],
  }).config;

  const pRatio = resolveTargetPolicy(baseWithGlobal, 'p', 'ratio-model');
  assert.equal(pRatio.manualRetainRatio, 0.25);
  assert.equal(pRatio.manualRetainTokens, null);
  assert.equal(pRatio[EXPLICIT_CONFIG_KEYS].has('manualRetainRatio'), true);

  const pReset = resolveTargetPolicy(baseWithGlobal, 'p', 'reset-model');
  assert.equal(pReset.manualRetainTokens, null);
  assert.equal(pReset.manualRetainRatio, null);

  // Fixed retainTokens in modelPolicies deletes merged.retainRatio: verify resolveManualRetainTokens avoids NaN!
  const pAutoTokens = resolveTargetPolicy(baseWithGlobal, 'p', 'auto-tokens-model');
  assert.equal(pAutoTokens.retainRatio, undefined);
  assert.equal(
    resolveManualRetainTokens({
      policy: { ...pAutoTokens, manualRetainTokens: null },
      budgetSpec: { retainTokens: 2000, messageBudgetTokens: 100000 },
      currentTokens: 5000,
    }),
    800,
  );
  assert.equal(
    resolveManualRetainTokens({
      policy: { ...pAutoTokens, manualRetainTokens: null },
      budgetSpec: { retainTokens: 2000, messageBudgetTokens: 100000 },
      currentTokens: 50000,
    }),
    2000,
  );
});

await test('resolveManualRetainTokens-handles-fullFold-zero-NaN-and-no-4096-floor', () => {
  assert.equal(
    resolveManualRetainTokens({
      policy: { manualRetainTokens: 8000, retainRatio: 0.2 },
      budgetSpec: { retainTokens: 8000, messageBudgetTokens: 100000 },
      currentTokens: 50000,
      fullFold: true,
    }),
    0,
  );
  assert.equal(
    resolveManualRetainTokens({
      policy: { manualRetainTokens: 0, retainRatio: 0.2 },
      budgetSpec: { retainTokens: 8000, messageBudgetTokens: 100000 },
      currentTokens: 50000,
    }),
    0,
  );
  assert.equal(
    resolveManualRetainTokens({
      policy: { manualRetainRatio: 0, retainRatio: 0.2 },
      budgetSpec: { retainTokens: 8000, messageBudgetTokens: 100000 },
      currentTokens: 50000,
    }),
    0,
  );
  assert.equal(
    resolveManualRetainTokens({
      policy: { manualRetainTokens: 1234.9 },
      currentTokens: 50000,
    }),
    1234,
  );
  // No 4096 floor on small sessions
  assert.equal(
    resolveManualRetainTokens({
      policy: { retainRatio: 0.16, manualRetainRatio: null, manualRetainTokens: null },
      budgetSpec: { retainTokens: 16000, messageBudgetTokens: 100000 },
      currentTokens: 2000,
    }),
    320,
  );
  // NaN / Infinity / negative guards
  for (const bad of [NaN, Infinity, -Infinity, -100, undefined, null]) {
    assert.equal(
      resolveManualRetainTokens({
        policy: { retainRatio: 0.16, manualRetainRatio: null, manualRetainTokens: null },
        budgetSpec: { retainTokens: 16000, messageBudgetTokens: 100000 },
        currentTokens: bad,
      }),
      0,
    );
  }
  // Explicit manualRetainRatio caps against messageBudgetTokens * ratio (not policy.retainTokens)
  assert.equal(
    resolveManualRetainTokens({
      policy: { manualRetainRatio: 0.3, retainTokens: 1000 },
      budgetSpec: { messageBudgetTokens: 100000, retainTokens: 1000 },
      currentTokens: 50000,
    }),
    15000,
  );
  assert.equal(
    resolveManualRetainTokens({
      policy: { manualRetainRatio: 0.3 },
      budgetSpec: { messageBudgetTokens: 100000 },
      currentTokens: 200000,
    }),
    30000,
  );
});

await test('manual-compact-retains-tail-unifies-cachePreservePrefix-and-throws-NOTHING_TO_COMPACT', async () => {
  // Check compactNow signature stops at continuation = false (3 positional before defaulted params) and accepts 5th options param
  assert.equal(WeaveCompactionEngine.prototype.compactNow.length, 3);

  const root = await mkdtemp(join(testBaseRoot, 'weave-w2b-manual-'));
  try {
    // 1) Medium session across cachePreservePrefix: true and false retains tail and protects latest messages
    for (const cachePreservePrefix of [true, false]) {
      const f = makeManualFixture(root, {
        extraConfig: { cachePreservePrefix, manualRetainTokens: 1200 },
      });
      try {
        f.addSystem('System baseline.');
        f.addUser('Keep production safety checks. ' + 'oldlog '.repeat(600));
        f.addAssistant([{ type: 'text', text: 'Old work done. ' + 'oldbody '.repeat(600) }]);
        const recentU = f.addUser('Recent turn detail kept verbatim in tail. ' + 'tail '.repeat(250));
        const recentA = f.addAssistant([{ type: 'text', text: 'Recent assistant answer kept in tail. ' + 'ans '.repeat(250) }]);

        const res = await f.engine.compactNow(f.agent, new AbortController().signal);
        assert.ok(res, `expected partial manual compaction with cachePreservePrefix=${cachePreservePrefix}`);
        assert.equal(f.llmCalls.length, 1);
        assert.equal(f.surface.nodes.includes(recentU.seq), true, 'recent user must remain retained on surface');
        assert.equal(f.surface.nodes.includes(recentA.seq), true, 'recent assistant must remain retained on surface');
        assert.equal(res.shadowedSeqs.includes(recentU.seq), false);
      } finally {
        await f.cleanup();
      }
    }

    // 2) Small session fitting within manual tail throws NOTHING_TO_COMPACT with 0 LLM calls, whereas fullFold: true folds it
    const fSmall = makeManualFixture(root, {
      extraConfig: { manualRetainTokens: 10000 },
    });
    try {
      fSmall.addSystem('Sys.');
      fSmall.addUser('First user instruction to retain.');
      fSmall.addAssistant([{ type: 'text', text: 'Detailed earlier notes. ' + 'note '.repeat(450) }]);
      fSmall.addUser('Second follow-up.');

      await assert.rejects(
        () => fSmall.engine.compactNow(fSmall.agent, new AbortController().signal),
        err => (err?.cause?.code ?? err?.code) === 'NOTHING_TO_COMPACT',
      );
      assert.equal(fSmall.llmCalls.length, 0);

      // Explicit fullFold: true bypasses manual tail retention and commits cleanly
      const fullRes = await fSmall.engine.compactNow(fSmall.agent, new AbortController().signal, undefined, false, { fullFold: true });
      assert.ok(fullRes);
      assert.equal(fSmall.llmCalls.length, 1);
      assert.ok(fullRes.shadowedSeqs.length >= 2);
    } finally {
      await fSmall.cleanup();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('manual-stage1-premask-early-return-does-not-throw-NOTHING_TO_COMPACT', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-w2b-s1-'));
  try {
    let tailUserSeq = -1;
    const f = makeManualFixture(root, {
      windowTokens: 120000,
      extraConfig: {
        observationMaskingEnabled: true,
        observationMaskThresholdChars: 1000,
        manualRetainTokens: 8000,
        retainTokens: 8000,
      },
      measureAdjust: ({ nodes, surface }) => {
        if (surface.replaceGeneration === 0 && tailUserSeq >= 0) {
          return nodes.map((n) => (n.seq === tailUserSeq ? { ...n, tokens: 8500 } : n));
        }
        return nodes;
      },
    });
    try {
      f.addSystem('System baseline.');
      // Turn 1 (completed): giant tool output inside compactable range
      f.session.append('turn/start', { turn: 1 });
      f.addUser('Inspect huge log file cleanly.');
      f.addAssistant([{ type: 'tool-call', id: 'tc-big', toolCallId: 'tc-big', name: 'bash', toolName: 'bash', input: { cmd: 'cat huge.log' } }]);
      f.addToolResult('tc-big', 'bash', 'LOG_LINE_DATA '.repeat(26000), { cmd: 'cat huge.log' }); // >> 65536 tok, so Stage-1 pre-masking activates
      f.addAssistant([{ type: 'text', text: 'Reviewed log.' }]);
      f.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      // Turn 2 (open so Stage-1 entry condition is satisfied, and kept in manual tail)
      f.session.append('turn/start', { turn: 2 });
      const tailUser = f.addUser('Recent small tail question.');
      tailUserSeq = tailUser.seq;

      const res = await f.engine.compactNow(f.agent, new AbortController().signal);
      assert.ok(res, 'Stage-1 pre-masking must return early s1-mask receipt when remaining range becomes empty');
      assert.equal(res.stagePath, 's1-mask');
      assert.equal(f.llmCalls.length, 0);
      assert.equal(f.surface.nodes.includes(tailUser.seq), true);
    } finally {
      await f.cleanup();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('parseCompactSubcommand-and-decorateCompactCommand-handle-all-variants-and-escape', async () => {
  assert.deepEqual(parseCompactSubcommand('--all'), { kind: 'full-fold' });
  assert.deepEqual(parseCompactSubcommand('  --ALL  '), { kind: 'full-fold' });
  assert.deepEqual(parseCompactSubcommand('--all --'), { kind: 'focus-empty' });
  assert.deepEqual(parseCompactSubcommand('--all -- keep DB port'), { kind: 'full-fold', focusInstruction: 'keep DB port' });
  assert.deepEqual(parseCompactSubcommand('--all keep DB port'), { kind: 'full-fold', focusInstruction: 'keep DB port' });
  // Leading `--` always escapes subcommands and flags (including `--all`)
  assert.deepEqual(parseCompactSubcommand('-- --all'), { kind: 'focus', focusInstruction: '--all' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: '/compact --all -- keep API contract' }), {
    kind: 'full-fold',
    focusInstruction: 'keep API contract',
  });

  const calls = [];
  let hostCalls = 0;
  const cmd = decorateCompactCommand(
    {
      name: 'compact',
      input: {},
      async handler() {
        hostCalls += 1;
        return { kind: 'success', text: 'host default' };
      },
    },
    {
      async compactNow(agent, signal, commandId, continuation, options) {
        calls.push({ agent, signal, commandId, continuation, options });
        return {
          chunks: 1,
          shadowedTokenCount: 12000,
          checkpointTokens: 900,
          shadowedSeqs: [1, 2, 3],
          provider: 'p',
          model: 'm',
          summarySeq: 4,
        };
      },
    },
  );

  assert.match(cmd.input.hint, /--all/);
  const agent = { session: { id: 'sess-cmd' } };

  const resAll = await cmd.handler({ rawInput: '/compact --all', agent, commandId: 'c1' });
  assert.equal(resAll.kind, 'success');
  assert.deepEqual(calls[0].options, { fullFold: true });
  assert.equal(calls[0].continuation, false);
  assert.equal(resAll.sourceEventSeq, 4);

  const resAllFocus = await cmd.handler({ rawInput: '/compact --all -- keep errors', agent, commandId: 'c2' });
  assert.equal(resAllFocus.kind, 'success');
  assert.deepEqual(calls[1].options, { fullFold: true, focusInstruction: 'keep errors' });

  const resEscape = await cmd.handler({ rawInput: '/compact -- --all', agent, commandId: 'c3' });
  assert.equal(resEscape.kind, 'success');
  assert.deepEqual(calls[2].options, { focusInstruction: '--all' });

  const resEmpty = await cmd.handler({ rawInput: '/compact --all --', agent, commandId: 'c4' });
  assert.equal(resEmpty.kind, 'error');
  assert.equal(calls.length, 3);
  assert.equal(hostCalls, 0);
});

await test('history-index-jsonl-records-surface-bounds-and-preserves-legacy-compat', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-w2b-idx-'));
  try {
    const archive = new CompactionArchive({ root });
    const sid = 'sess-idx-bounds';

    // 1) Monotonic span
    await archive.writeSpan({
      sessionId: sid,
      compactionId: 'cmp-mono',
      entries: [
        { seq: 1, role: 'user', kind: 'user', text: 'first monotonic' },
        { seq: 4, role: 'assistant', kind: 'assistant', text: 'second monotonic' },
      ],
    });
    // 2) Non-monotonic replaced-surface span: [0, 8, 2, 5] -> startSeq=0, endSeq=8, firstSurfaceSeq=0, lastSurfaceSeq=5, nonMonotonicSeqs=true
    await archive.writeSpan({
      sessionId: sid,
      compactionId: 'cmp-nonmono',
      entries: [
        { seq: 0, role: 'user', kind: 'user', text: 'root note' },
        { seq: 8, role: 'user', kind: 'user', text: 'checkpoint inserted earlier' },
        { seq: 2, role: 'user', kind: 'user', text: 'earlier tail surviving' },
        { seq: 5, role: 'assistant', kind: 'assistant', text: 'last on surface' },
      ],
    });

    // 3) Append a legacy index.jsonl row missing firstSurfaceSeq/lastSurfaceSeq/nonMonotonicSeqs
    const dir = archive.dirFor(sid);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'cmp-legacy.jsonl'), '{"seq":10,"role":"user","text":"legacy entry"}\n', 'utf8');
    await appendFile(
      join(dir, 'index.jsonl'),
      JSON.stringify({ compactionId: 'cmp-legacy', file: join(dir, 'cmp-legacy.jsonl'), entries: 1, startSeq: 10, endSeq: 10, at: '2026-01-01T00:00:00Z' }) + '\n',
      'utf8',
    );

    const spans = await archive.listSpans(sid);
    const byId = new Map(spans.map(s => [s.compactionId, s]));

    const mono = byId.get('cmp-mono');
    assert.equal(mono.startSeq, 1);
    assert.equal(mono.endSeq, 4);
    assert.equal(mono.firstSurfaceSeq, 1);
    assert.equal(mono.lastSurfaceSeq, 4);
    assert.equal(mono.nonMonotonicSeqs, undefined);

    const nonmono = byId.get('cmp-nonmono');
    assert.equal(nonmono.startSeq, 0);
    assert.equal(nonmono.endSeq, 8);
    assert.equal(nonmono.firstSurfaceSeq, 0);
    assert.equal(nonmono.lastSurfaceSeq, 5);
    assert.equal(nonmono.nonMonotonicSeqs, true);

    const legacy = byId.get('cmp-legacy');
    assert.equal(legacy.startSeq, 10);
    assert.equal(legacy.endSeq, 10);
    assert.equal(legacy.firstSurfaceSeq, undefined);
    assert.equal(legacy.lastSurfaceSeq, undefined);
    assert.equal(legacy.nonMonotonicSeqs, undefined);

    const rawIndex = (await readFile(join(dir, 'index.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    const idxNonMono = rawIndex.find(r => r.compactionId === 'cmp-nonmono');
    assert.equal(idxNonMono.startSeq, 0);
    assert.equal(idxNonMono.endSeq, 8);
    assert.equal(idxNonMono.firstSurfaceSeq, 0);
    assert.equal(idxNonMono.lastSurfaceSeq, 5);
    assert.equal(idxNonMono.nonMonotonicSeqs, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

let passed = 0;
let failed = 0;
for (const r of results) {
  if (r.pass) {
    passed += 1;
  } else {
    failed += 1;
    console.error(`  FAIL ${r.name}: ${r.error}`);
    if (r.stack) console.error(r.stack);
  }
}

console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
