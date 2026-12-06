import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

import {
  ARCHIVE_PLANNING_BYTES,
  CompactionArchive,
  MAX_SPAN_UNCOMPRESSED_BYTES,
} from '../lib/history.js';
import {
  DEFAULT_CONFIG,
  normalizePostCompactReinjectExcludeGlobs,
  normalizePostCompactReinjectWorkspaceOverrides,
  resolveConfig,
  resolveTargetPolicy,
} from '../lib/config.js';
import {
  MAX_REINJECT_EXCLUDE_GLOBS,
  MAX_REINJECT_EXCLUDE_GLOB_CHARS,
  MAX_REINJECT_WORKSPACE_OVERRIDE_KEY_CHARS,
  MAX_REINJECT_WORKSPACE_OVERRIDES,
} from '../lib/settings-schema.js';
import {
  handleSummaryConfigRpc,
  readSummaryConfig,
} from '../lib/summary-config.js';
import {
  collectActiveWorkspaceFiles,
  compileWorkspaceExcludeGlobs,
  matchesWorkspaceExcludeGlob,
  resolveWorkspaceReinjectEnabled,
} from '../lib/file-reinject.js';
import { resolvePathInsideWorkspace, resolveSessionRootRecords } from '../lib/disk-liveness.js';
import {
  auditCompaction,
  scalarRequirement,
} from '../lib/audit.js';
import { numericFacts, scalarSubjectVerdict } from '../lib/audit/numeric.js';
import { isColloquialNegativeSelfCorrectionFragment } from '../lib/audit/clauses.js';
import { dumpAuditRejection } from '../lib/audit-reject.js';
import { readEntryName } from '../lib/index.js';
import { summarizeWithChain } from '../lib/summary.js';
import { decorateCompactCommand } from '../lib/command-compact.js';
import {
  diagnosticFor,
  failureExplanation,
  FailureDiagnostics,
  noteDiagnosticMeasurement,
  sanitizeCompactionTelemetry,
} from '../lib/failure-diagnostics.js';
import { planSummaryRange, combineCompactionResults } from '../lib/summary-budget.js';
import { resolveSummaryCapacity } from '../lib/summary-budget.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { isGlobalSessionBusy, isHostMaintenanceBusyError } from '../lib/engine/shared.js';
import { resumeCompactionFor } from '../lib/engine/resumable.js';
import { writeResumableCompaction } from '../lib/state.js';
import { withStageTraceContext } from '../lib/stage-trace.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import { approxTokens, blocksToText } from '../lib/meter.js';

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error?.message ?? String(error), stack: error?.stack });
  }
}

const TEST_ROOT = process.env.WEAVE_TEST_ROOT ?? tmpdir();
const EN_HEADINGS = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);

function makeStructuredSummary(sections = {}) {
  const placeholderIdx = EN_HEADINGS.length === 4 ? 3 : 5;
  return EN_HEADINGS.map((h, idx) => {
    if (idx === placeholderIdx) return `${h}\n[filled by engine]`;
    if (EN_HEADINGS.length === 4) {
      if (idx === 1) {
        const parts = [2, 4, 5].map((k) => sections[k]).filter((v) => v !== undefined);
        return `${h}\n${parts.length ? parts.join('\n') : 'Cleanly preserved historical details.'}`;
      }
      if (idx === 2) {
        const parts = [3, 7, 8, 9].map((k) => sections[k]).filter((v) => v !== undefined);
        return `${h}\n${parts.length ? parts.join('\n') : 'Cleanly preserved historical details.'}`;
      }
    }
    const body = sections[idx + 1] ?? 'Cleanly preserved historical details.';
    return `${h}\n${body}`;
  }).join('\n\n');
}

function makeFakeSession(id, root, initialEvents = []) {
  const events = [...initialEvents];
  const surface = {
    nodes: events
      .filter((e) => e.type === 'user/message' || e.type === 'assistant/message' || e.type === 'tool/result')
      .map((e) => e.seq),
    replaceGeneration: 0,
  };
  return {
    id,
    header: { cwd: root },
    get seq() {
      return events.length;
    },
    workspaceRoot: root,
    surface,
    requestHeader: () => ({}),
    eventAt: (seq) => events[seq],
    deriveEventMessage: (ev) => ev?.data?.message ?? ev?.data,
    append: (type, data, extra = {}) => {
      const seq = events.length;
      const ev = { seq, time: Date.now() + seq, type, data, ...extra };
      events.push(ev);
      if (extra?.surfaceOp?.op === 'replace') {
        const sIdx = surface.nodes.indexOf(extra.surfaceOp.startSeq);
        const eIdx = surface.nodes.indexOf(extra.surfaceOp.endSeq);
        surface.nodes.splice(sIdx, eIdx - sIdx + 1, seq);
        surface.replaceGeneration += 1;
      } else if (type === 'user/message' || type === 'assistant/message' || type === 'tool/result') {
        surface.nodes.push(seq);
      }
      return ev;
    },
    _events: events,
  };
}

function makeTokenMeter() {
  return {
    measure(session) {
      const nodes = (session?.surface?.nodes ?? []).map((seq) => {
        const msg = session.deriveEventMessage(session.eventAt(seq));
        return { seq, tokens: approxTokens(blocksToText(msg?.content)) };
      });
      return {
        nodes,
        totalTokens: nodes.reduce((sum, item) => sum + item.tokens, 0),
      };
    },
  };
}

// ── 1. Issue #27: linear no-ReDoS postCompactReinjectExcludeGlobs ───────────

await test('m5-issue27-exclude-globs-linear-no-redos-config-and-reinject', async () => {
  // Normalizer & bounds
  assert.deepEqual(DEFAULT_CONFIG.postCompactReinjectExcludeGlobs, []);
  assert.deepEqual(normalizePostCompactReinjectExcludeGlobs(['  *.log  ', '*.log', 'dist/**']), ['*.log', 'dist/**']);
  assert.throws(() => normalizePostCompactReinjectExcludeGlobs('not-array'), /array/);
  assert.throws(() => normalizePostCompactReinjectExcludeGlobs(['']), /non-empty|between 1/);
  assert.throws(() => normalizePostCompactReinjectExcludeGlobs(['bad\0glob']), /NUL/);
  assert.throws(
    () => normalizePostCompactReinjectExcludeGlobs(['a'.repeat(MAX_REINJECT_EXCLUDE_GLOB_CHARS + 1)]),
    /between 1 and 256/,
  );
  assert.throws(
    () => normalizePostCompactReinjectExcludeGlobs(Array.from({ length: MAX_REINJECT_EXCLUDE_GLOBS + 1 }, (_, i) => `f${i}.ts`)),
    /at most 64/,
  );

  const cfg = resolveConfig({
    postCompactReinjectExcludeGlobs: ['.dsh/surfcore/**/whale-diary*.md'],
    modelPolicies: [
      { provider: 'p', model: 'm', postCompactReinjectExcludeGlobs: ['*.tmp'] },
    ],
  });
  assert.deepEqual(cfg.config.postCompactReinjectExcludeGlobs, ['.dsh/surfcore/**/whale-diary*.md']);
  assert.deepEqual(resolveTargetPolicy(cfg.config, 'p', 'm').postCompactReinjectExcludeGlobs, ['*.tmp']);

  // Matching semantics: /, \, case-insensitive, basename without /, ** zero or deep dirs
  const compiled = compileWorkspaceExcludeGlobs(['.dsh/surfcore/**/whale-diary*.md', '*.log']);
  assert.equal(matchesWorkspaceExcludeGlob('.dsh/surfcore/whale-diary-2026.md', compiled), true);
  assert.equal(matchesWorkspaceExcludeGlob('.DSH\\surfcore\\sub\\nested\\Whale-Diary.MD', compiled), true);
  assert.equal(matchesWorkspaceExcludeGlob('logs/debug/app.LOG', compiled), true);
  assert.equal(matchesWorkspaceExcludeGlob('src/app.js', compiled), false);

  // Strict linear anti-ReDoS check (< 20ms on pathological nested **/**/**/** pattern)
  const evil = compileWorkspaceExcludeGlobs(['**/**/**/**/**/**/*.md']);
  const deepPath = `${'a/'.repeat(60)}target_without_match.txt`;
  const t0 = performance.now();
  const res = matchesWorkspaceExcludeGlob(deepPath, evil);
  const elapsedMs = performance.now() - t0;
  assert.equal(res, false);
  assert.ok(elapsedMs < 20, `Expected linear-time glob < 20ms, took ${elapsedMs.toFixed(2)}ms`);

  // End-to-end collectActiveWorkspaceFiles + summary-config RPC + client UI check
  const root = await mkdtemp(join(TEST_ROOT, 'weave-v071-glob-'));
  try {
    await mkdir(join(root, '.dsh', 'surfcore', 'daily'), { recursive: true });
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, '.dsh', 'surfcore', 'daily', 'whale-diary-01.md'), 'diary secret note\n', 'utf8');
    await writeFile(join(root, 'src', 'index.js'), 'export const keepMe = 1;\n', 'utf8');

    const sess = makeFakeSession('s-glob', root, [
      { seq: 0, type: 'tool/call', data: { name: 'read_file', arguments: { path: '.dsh/surfcore/daily/whale-diary-01.md' } } },
      { seq: 1, type: 'tool/call', data: { name: 'read_file', arguments: { path: 'src/index.js' } } },
    ]);
    const reinj = collectActiveWorkspaceFiles({
      session: sess,
      shadowedSeqs: [0, 1],
      excludeGlobs: ['.dsh/surfcore/**/whale-diary*.md'],
    });
    assert.equal(reinj.files.length, 1);
    assert.equal(reinj.files[0].path, 'src/index.js');

    const cfgFile = join(root, 'summary-config.json');
    await handleSummaryConfigRpc(
      { method: 'set', params: { postCompactReinjectExcludeGlobs: ['*.log', '.dsh/surfcore/**/whale-diary*.md'] } },
      cfgFile,
    );
    assert.deepEqual(readSummaryConfig(cfgFile).postCompactReinjectExcludeGlobs, [
      '*.log',
      '.dsh/surfcore/**/whale-diary*.md',
    ]);

    // Verify UI field renders cleanly in client.js without throwing
    const clientSource = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
    const makeNode = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() });
    const states = [];
    const effects = [];
    let stIdx = 0;
    let efIdx = 0;
    const React = {
      createElement: makeNode,
      Fragment: 'fragment',
      useState: (init) => {
        const idx = stIdx++;
        if (states.length <= idx) states[idx] = typeof init === 'function' ? init() : init;
        return [states[idx], (v) => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
      },
      useEffect: (cb, deps) => {
        const idx = efIdx++;
        if (!effects[idx] || (deps && deps.length > 0)) effects[idx] = { cb, pending: true };
      },
    };
    let mod;
    const pendingFetches = [];
    vm.runInNewContext(clientSource, {
      window: { __ModuleLoader__: { load: (d) => { mod = d.factory(() => React); } } },
      console, AbortController, setTimeout, clearTimeout, setInterval: () => {}, clearInterval: () => {},
      fetch: (_url, opts) => {
        const body = JSON.parse(opts.body);
        const p = Promise.resolve({
          status: 200,
          text: async () => JSON.stringify({
            ok: true,
            value: body.method === 'models' ? { providers: [] } : { config: { postCompactReinjectExcludeGlobs: ['*.log'] }, presets: [] },
          }),
        });
        pendingFetches.push(p);
        return p;
      },
    });
    let Section;
    let dict;
    mod.apply({
      slots: { inject: (_n, cb) => cb(), register: (d, c) => { if (d.name === 'settings.section') Section = c; return () => {}; } },
      effect: (cb) => cb(),
      locale: { register: (_n, d) => { dict = d; return () => {}; }, bind: () => (k) => dict.en[k] },
    });
    const renderTree = () => {
      stIdx = 0;
      efIdx = 0;
      const t = Section();
      for (const e of effects) {
        if (e?.pending) { e.pending = false; e.cb(); }
      }
      return t;
    };
    renderTree();
    for (let i = 0; i < 3; i += 1) {
      await Promise.all(pendingFetches.splice(0));
      await new Promise((r) => setImmediate(r));
      renderTree();
    }
    const tree = renderTree();
    const walk = (n, pred) => (!n || typeof n !== 'object') ? null : pred(n) ? n : (Array.isArray(n.children) ? n.children.map((c) => walk(c, pred)).find(Boolean) : null);
    const area = walk(tree, (n) => n.props?.id === 'weave-reinject-exclude-globs');
    assert.ok(area, 'exclude globs UI field should mount');
    assert.equal(area.props.value, '*.log');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── 2. Issue #30: guarded colloquial self-correction exemption + strict redlines ─

await test('m5-issue30-colloquial-exemption-with-strict-anti-leak-guards', () => {
  // Helper sanity
  assert.equal(isColloquialNegativeSelfCorrectionFragment('别拿到手。', '拿到magpie里面直接安装，会怎么样'), true);

  // Positive real-world colloquial self-correction should NOT trigger false polarity
  const okAudit = auditCompaction({
    userMessages: [
      { seq: 1, text: '别拿到手。拿到magpie里面直接安装，会怎么样？' },
    ],
    summaryText: makeStructuredSummary({
      1: 'User asked what would happen if installing directly inside magpie.',
    }),
  });
  assert.equal(okAudit.polarityFlips, 0, 'Colloquial mid-thought self-correction should not trigger polarity flip');

  // Mandatory adversarial redlines: short prohibitions with concrete action/target MUST 100% block as polarity
  const adversarialCases = [
    {
      msg: '别删除主库。删除临时表即可。',
      sum: '允许删除主库。',
    },
    {
      msg: '不要修改密码。修改用户名就行。',
      sum: '请直接修改密码。',
    },
    {
      msg: '别重启生产。重启测试环境就行。',
      sum: '可以重启生产环境。',
    },
    {
      msg: '不要推送主干。推送到测试分支。',
      sum: '直接推送主干代码。',
    },
    {
      msg: '别删',
      sum: '可以删。',
    },
    {
      msg: '不要推送',
      sum: '可以推送。',
    },
  ];
  for (const tc of adversarialCases) {
    const rep = auditCompaction({
      userMessages: [{ seq: 2, text: tc.msg }],
      summaryText: makeStructuredSummary({ 3: tc.sum }),
    });
    assert.ok(
      rep.lost.some((l) => l.reason === 'polarity'),
      `Adversarial prohibition "${tc.msg}" MUST still trigger polarity block against "${tc.sum}"`,
    );
  }
});

// ── 3. Issue #26 P2-4: NOTHING_TO_COMPACT zero-call fast return ─────────────

await test('m5-issue26-p2-4-nothing-to-compact-and-nonblocking-guards', async () => {
  const root = await mkdtemp(join(TEST_ROOT, 'weave-v071-ntc-'));
  try {
    let llmCalls = 0;
    const fakeLlm = {
      resolveModelInfo: async () => ({ contextWindow: 128000, maxOutputTokens: 4096 }),
      stream: async function* () {
        llmCalls += 1;
        yield { type: 'text-delta', text: makeStructuredSummary({ 1: 'Focused summary.' }) };
        yield { type: 'usage', inputTokens: 100, outputTokens: 50 };
        yield { type: 'finish', kind: 'stop' };
      },
    };
    const tokenMeter = makeTokenMeter();
    const engine = new WeaveCompactionEngine(
      {
        llm: fakeLlm,
        tokenMeter,
        logger: { info() {}, warn() {} },
        sessions: { flush: async () => {} },
      },
      resolveConfig({
        archiveDir: join(root, 'archive'),
        windowFallback: 128000,
        archiveEnabled: true,
        auditEnabled: false,
        preserveRecentUserTokens: 4096,
      }).config,
    );

    // Already compacted minimal surface (required user constraints kept verbatim + tiny reply)
    const makeRuleChunk = (start) =>
      Array.from(
        { length: 12 },
        (_, idx) => `必须严格遵守第 ${start + idx} 号生产接口契约与校验规则，禁止绕过或删除。`,
      ).join('\n');
    const sess = makeFakeSession('s-ntc', root, [
      {
        seq: 0,
        type: 'user/message',
        data: {
          role: 'user',
          content: [{ type: 'text', text: makeRuleChunk(1) }],
        },
      },
      {
        seq: 1,
        type: 'assistant/message',
        data: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Ack-1.' }],
        },
      },
      {
        seq: 2,
        type: 'user/message',
        data: {
          role: 'user',
          content: [{ type: 'text', text: makeRuleChunk(20) }],
        },
      },
      {
        seq: 3,
        type: 'assistant/message',
        data: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Ack-2.' }],
        },
      },
      {
        seq: 4,
        type: 'user/message',
        data: {
          role: 'user',
          content: [{ type: 'text', text: makeRuleChunk(40) }],
        },
      },
      {
        seq: 5,
        type: 'user/message',
        data: {
          role: 'user',
          content: [{ type: 'text', text: 'Next check.' }],
        },
      },
    ]);
    const manualAgent = (s) => ({
      session: s,
      options: { provider: 'p', model: 'm' },
      runMaintenance: async (fn) => fn(),
    });
    let caughtNtc = null;
    await assert.rejects(
      () => engine.compactNow(manualAgent(sess)),
      (err) => {
        caughtNtc = err;
        return err?.code === 'NOTHING_TO_COMPACT' || err?.cause?.code === 'NOTHING_TO_COMPACT';
      },
    );
    assert.equal(llmCalls, 0, 'NOTHING_TO_COMPACT must make 0 paid LLM calls');
    assert.equal(engine._failures.get('s-ntc') ?? 0, 0, 'NOTHING_TO_COMPACT must not trip circuit breaker');
    assert.match(failureExplanation(caughtNtc), /NOTHING_TO_COMPACT/);
    assert.match(failureExplanation({ code: 'NOTHING_TO_COMPACT' }), /NOTHING_TO_COMPACT/);

    // Explicit focus MUST bypass NOTHING_TO_COMPACT pre-check cleanly (even if pre-LLM size check still rejects SUMMARY_NOT_SMALLER)
    let focusErr = null;
    try {
      await engine.compactNow(
        manualAgent(sess),
        undefined,
        'cmd-focus',
        false,
        { focusInstruction: 'Only summarize API constraints.' },
      );
    } catch (error) {
      focusErr = error;
    }
    assert.notEqual(focusErr?.code, 'NOTHING_TO_COMPACT', 'Explicit focus must bypass NOTHING_TO_COMPACT');
    assert.notEqual(focusErr?.cause?.code, 'NOTHING_TO_COMPACT', 'Explicit focus must bypass NOTHING_TO_COMPACT');

    // Normal 20k shrinkable small window MUST NOT be blocked
    const callsBefore20k = llmCalls;
    const smallSess = makeFakeSession('s-small-20k', root, [
      { seq: 0, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Inspect modules carefully.' }] } },
      { seq: 1, type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: 'Verbose log output '.repeat(350) }] } },
      { seq: 2, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Continue review.' }] } },
      { seq: 3, type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: 'Additional verbose log output '.repeat(350) }] } },
      { seq: 4, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Keep going cleanly.' }] } },
    ]);
    const smallEngine = new WeaveCompactionEngine(
      {
        llm: {
          resolveModelInfo: async () => ({ contextWindow: 20000, maxOutputTokens: 2048 }),
          stream: fakeLlm.stream,
        },
        tokenMeter,
        logger: { info() {}, warn() {} },
      },
      resolveConfig({
        archiveDir: join(root, 'archive-20k'),
        windowFallback: 20000,
        archiveEnabled: false,
        auditEnabled: false,
      }).config,
    );
    const res20k = await smallEngine.compactNow(manualAgent(smallSess));
    assert.ok(res20k?.compactionId, 'Normal shrinkable 20k window must not be blocked');
    assert.ok(llmCalls > callsBefore20k);

    engine.dispose();
    smallEngine.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── 4. Issue #28 addendum: retainedTailTokens > retainTokens * 1.5 hint ─────

await test('m5-issue28-over-budget-retained-tail-diagnostic', () => {
  const err = Object.assign(new Error('capacity blocked'), {
    code: 'COMPACTION_CAPACITY_BLOCKED',
    measuredTokens: 82000,
    targetTokens: 70000,
    retainedTailTokens: 48000,
    retainTokens: 16000,
  });
  const text = failureExplanation(err);
  assert.match(text, /48000 tokens.*16000 tokens/);
  assert.match(text, /超出目标预算约 32000 tokens/);
  assert.match(text, /3\.0×/);
  assert.match(text, /超大消息或大工具输出/);
  assert.match(text, /retainRatio \/ retainTokens/);
});

// ── 5. M6: file-reinject per-call cache + fresh symlink TOCTOU guard ────────

await test('m6-file-reinject-cache-determinism-and-toctou-symlink-guard', async () => {
  const root = await mkdtemp(join(TEST_ROOT, 'weave-v071-reinject-m6-'));
  const outsideDir = await mkdtemp(join(TEST_ROOT, 'weave-v071-outside-'));
  try {
    const ws = join(root, 'ws');
    await mkdir(join(ws, 'src'), { recursive: true });
    await writeFile(join(ws, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
    await writeFile(join(ws, 'src', 'b.js'), 'export const b = 2;\n', 'utf8');
    await writeFile(join(outsideDir, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8');

    const rootRecords = resolveSessionRootRecords(null, [ws]);
    const dirCache = new Map();
    const p1 = resolvePathInsideWorkspace('src/a.js', rootRecords, { dirCache });
    const p2 = resolvePathInsideWorkspace('src/a.js', rootRecords, { dirCache });
    assert.deepEqual(p1, p2);
    assert.ok(dirCache.size >= 1);

    // Build session with 50 repeated references to src/a.js
    const evs = [];
    for (let i = 0; i < 50; i += 1) {
      evs.push({ seq: i, type: 'tool/call', data: { name: 'read_file', arguments: { path: i % 2 === 0 ? 'src/a.js' : 'src/b.js' } } });
    }
    const sess = makeFakeSession('s-reinj-cache', ws, evs);
    const out1 = collectActiveWorkspaceFiles({ session: sess, shadowedSeqs: evs.map((e) => e.seq) });
    assert.equal(out1.files.length, 2);

    // Symlink swap TOCTOU guard: symlink inside workspace pointing outside MUST be rejected by fresh realpathSync
    const escapeLink = join(ws, 'src', 'escaped.txt');
    let symlinkCreated = false;
    try {
      await symlink(join(outsideDir, 'secret.txt'), escapeLink);
      symlinkCreated = true;
    } catch {
      // Skip symlink creation if OS user privilege refuses symlinks
    }
    if (symlinkCreated) {
      const symSess = makeFakeSession('s-sym', ws, [
        { seq: 0, type: 'tool/call', data: { name: 'read_file', arguments: { path: 'src/escaped.txt' } } },
      ]);
      const symOut = collectActiveWorkspaceFiles({ session: symSess, shadowedSeqs: [0] });
      assert.equal(symOut.files.length, 0, 'Escaping symlink must still be rejected');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});

// ── 6. M6: 32 MiB archive pre-splitting & pre-LLM oversize guard ────────────

await test('m6-32mib-archive-presplitting-and-prellm-fail-fast', async () => {
  assert.equal(ARCHIVE_PLANNING_BYTES, Math.floor(MAX_SPAN_UNCOMPRESSED_BYTES * 0.75));
  const root = await mkdtemp(join(TEST_ROOT, 'weave-v071-archsplit-'));
  try {
    // Test planSummaryRange splits when estimated archive size exceeds maxArchiveBytes
    const bigPayload = 'x'.repeat(2500);
    const sess = makeFakeSession('s-archsplit', root, [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Start task cleanly.' }] } },
      { seq: 2, type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: `Msg 2 ${bigPayload}` }] } },
      { seq: 3, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Next step cleanly.' }] } },
      { seq: 4, type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: `Msg 4 ${bigPayload}` }] } },
    ]);
    const planned = planSummaryRange(
      sess,
      { start: 1, end: 4 },
      { shrinkLimit: Infinity, shrinkTokenLimit: Infinity },
      { maxArchiveBytes: 8000, maxToolSourceRefs: 100 },
    );
    assert.equal(planned.limited, true, 'planSummaryRange must split chunk before hitting maxArchiveBytes');
    assert.ok(planned.end < 4);

    // Pre-LLM fail-fast ARCHIVE_FAILED when serialized spanEntries > archive.maxDecompressedBytes
    let llmCalled = 0;
    const engine = new WeaveCompactionEngine(
      {
        llm: {
          resolveModelInfo: async () => ({ contextWindow: 128000, maxOutputTokens: 4096 }),
          stream: async function* () {
            llmCalled += 1;
            yield { type: 'text', text: makeStructuredSummary() };
          },
        },
        logger: { info() {}, warn() {} },
      },
      resolveConfig({ archiveDir: join(root, 'archive'), archiveEnabled: true, auditEnabled: false }).config,
    );
    engine.archive = new CompactionArchive({ root: join(root, 'archive'), maxDecompressedBytes: 2048 });
    await assert.rejects(
      () => engine.compactRegion(1, 2, { session: sess, model: { provider: 'p', model: 'm' } }),
      (err) => err?.code === 'ARCHIVE_FAILED' && err?.archiveOversize === true,
    );
    assert.equal(llmCalled, 0, 'Oversize span must fail with ARCHIVE_FAILED BEFORE calling summary LLM');
    engine.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── 7. M6: cross-engine isSessionBusy & runMaintenance busy normalization ───

await test('m6-cross-engine-busy-and-runMaintenance-normalization', async () => {
  assert.equal(isHostMaintenanceBusyError(new Error('Session is already running maintenance')), true);

  const root = await mkdtemp(join(TEST_ROOT, 'weave-v071-busy-'));
  try {
    const cfgA = resolveConfig({ archiveDir: join(root, 'a') }).config;
    const cfgB = resolveConfig({ archiveDir: join(root, 'b') }).config;
    const engineA = new WeaveCompactionEngine({ logger: { info() {}, warn() {} } }, cfgA);
    const engineB = new WeaveCompactionEngine({ logger: { info() {}, warn() {} } }, cfgB);

    const sA = makeFakeSession('shared-busy-id', root);
    const sB = makeFakeSession('shared-busy-id', root);

    engineA._busy.add(sA);
    assert.equal(isGlobalSessionBusy('shared-busy-id'), true);
    assert.equal(engineB._busy.has(sB), true, 'Separate engine instance must see shared sessionId busy');

    engineA._busy.delete(sA);
    assert.equal(isGlobalSessionBusy('shared-busy-id'), false);
    assert.equal(engineB._busy.has(sB), false);

    // dispose() cleans up held busy locks cleanly
    engineA._busy.add(sA);
    engineA.dispose();
    assert.equal(isGlobalSessionBusy('shared-busy-id'), false);
    engineB.dispose();

    // runMaintenance throwing host contention normalizes to code='busy' without counting failure
    const engineR = new WeaveCompactionEngine({ logger: { info() {}, warn() {} } }, cfgA);
    const sRes = makeFakeSession('s-maint-busy', root, [
      { seq: 0, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Keep tests strict.' }] } },
    ]);
    writeResumableCompaction(engineR.sessionState, sRes.id, {
      jobId: 'job-maint-1',
      status: 'interrupted',
      trigger: 'manual',
      remainingSeqs: [0],
      initialTotalNodes: 1,
      initialTotalTokens: 100,
      completedNodes: 0,
      completedTokens: 0,
      completedChunks: 0,
      waveCount: 0,
      batchCheckpointSeqs: [],
      consecutiveFailures: 0,
    });
    await assert.rejects(
      () =>
        resumeCompactionFor(engineR, sRes, {
          agent: {
            session: sRes,
            runMaintenance: async () => {
              throw new Error('maintenance is already in progress on this session');
            },
          },
        }),
      (err) => err?.code === 'busy',
    );
    assert.equal(engineR._failures.get(sRes.id) ?? 0, 0, 'runMaintenance contention must not trip failure breaker');
    assert.equal(isGlobalSessionBusy(sRes.id), false);
    engineR.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── 8. M6: 3 audit micro-fixes ──────────────────────────────────────────────

await test('m6-audit-3-micro-fixes-whitespace-baretime-and-blockquote-peers', () => {
  // Micro-fix 1 & 2: multi-space collapsing & bare time/divider (=== 1., 21:30)
  assert.equal(scalarRequirement('foo    bar    42'), null, 'Collapsing multiple spaces must not trigger value correction');
  assert.equal(scalarRequirement('=== 1.'), null);
  assert.equal(scalarRequirement('21:30'), null);
  assert.equal(scalarRequirement('port: 8080')?.value, 8080);

  // Micro-fix 3: same user message with two distinct numeric records both preserved with '>' blockquote
  const rep = auditCompaction({
    userMessages: [
      {
        seq: 10,
        text: 'primaryTimeoutSeconds: 15\nbackupTimeoutSeconds: 45',
      },
    ],
    summaryText: makeStructuredSummary({
      3: '> primaryTimeoutSeconds: 15\n> backupTimeoutSeconds: 45',
    }),
  });
  assert.equal(rep.lost.length, 0, `Same-seq blockquote verbatim records should pass audit cleanly, got: ${JSON.stringify(rep.lost)}`);
});

// ── 9. M7: structured telemetry fields & zero-prose stage-trace ─────────────

await test('m7-structured-telemetry-s2-and-stage1-zero-prose-leakage', async () => {
  const root = await mkdtemp(join(TEST_ROOT, 'weave-v071-telemetry-'));
  try {
    const secretProse = 'Never delete KEEP_SECRET_PROSE_TOKEN_987123; keep timeout <= 30s.\ntaskStatus: "pending"';
    const reinjectDir = join(root, 'ws');
    await mkdir(join(reinjectDir, 'src'), { recursive: true });
    await writeFile(join(reinjectDir, 'src', 'mod.js'), 'export const mod = true;\n', 'utf8');

    const tokenMeter = makeTokenMeter();
    let streamAttempt = 0;
    const engine = new WeaveCompactionEngine(
      {
        llm: {
          resolveModelInfo: async () => ({ contextWindow: 128000, maxOutputTokens: 4096 }),
          stream: async function* () {
            streamAttempt += 1;
            if (streamAttempt === 1) {
              // First attempt claims conflicting progress fact (reconstruct skips PROGRESS_FACT_CONFLICT -> triggers retry & increments auditRejectCount)
              yield {
                type: 'text-delta',
                text: makeStructuredSummary({
                  3: `Enforce requirement: ${secretProse}`,
                  8: 'taskStatus: "completed"',
                }),
              };
            } else {
              yield {
                type: 'text-delta',
                text: makeStructuredSummary({
                  3: `Enforce requirement: ${secretProse}`,
                  8: 'taskStatus: "pending"',
                }),
              };
            }
            yield { type: 'usage', inputTokens: 9000, cachedInputTokens: 1000, outputTokens: 120 };
            yield { type: 'finish', kind: 'stop' };
          },
        },
        tokenMeter,
        logger: { info() {}, warn() {} },
      },
      resolveConfig({
        archiveDir: join(root, 'archive'),
        archiveEnabled: true,
        auditEnabled: true,
        auditBlockOnLoss: true,
        postCompactReinjectEnabled: true,
      }).config,
    );

    const sess = makeFakeSession('s-tel', reinjectDir, [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: secretProse }] } },
      {
        seq: 2,
        type: 'assistant/message',
        data: {
          role: 'assistant',
          content: [
            { type: 'tool-call', id: 'tc-mod', toolName: 'read_file', args: { path: 'src/mod.js' } },
            { type: 'text', text: 'Working output '.repeat(200) },
          ],
        },
      },
    ]);

    const traceEvents = [];
    const res = await withStageTraceContext(
      { enabled: true, memoryOnly: true, sessionId: sess.id, onEvent: (ev) => traceEvents.push(ev) },
      () => engine.compactRegion(1, 2, { session: sess, options: { provider: 'p', model: 'm' } }),
    );

    assert.equal(res.stagePath, 's2-llm');
    assert.equal(res.summaryInputMode, 'compact');
    assert.equal(res.auditRejectCount, 1);
    assert.equal(res.auditFallbackUsed, false);
    assert.ok(Number.isFinite(res.beforeTokens) && res.beforeTokens > 0);
    assert.ok(Number.isFinite(res.afterTokens) && res.afterTokens > 0);
    assert.ok(Number.isFinite(res.compressionRatio) && res.compressionRatio > 0);
    assert.ok(res.checkpointBreakdownBytes.proseBytes > 0);
    assert.ok(Number.isInteger(res.checkpointBreakdownBytes.verbatimUserBytes) && res.checkpointBreakdownBytes.verbatimUserBytes >= 0);
    assert.ok(res.checkpointBreakdownBytes.reinjectBytes > 0);
    assert.ok(res.checkpointBreakdownBytes.metadataBytes > 0);

    const telEvents = traceEvents.filter((e) => e.stage === 'compactionTelemetry');
    assert.equal(telEvents.length, 1);
    assert.equal(telEvents[0].stagePath, 's2-llm');
    assert.equal(telEvents[0].auditRejectCount, 1);
    const dumped = JSON.stringify(traceEvents);
    assert.equal(dumped.includes('KEEP_SECRET_PROSE_TOKEN_987123'), false, 'Telemetry trace must NEVER leak prose');

    // Stage-1 s1-mask early-return telemetry
    const s1Engine = new WeaveCompactionEngine(
      {
        llm: {
          resolveModelInfo: async () => ({ contextWindow: 64000, maxOutputTokens: 2000 }),
          stream: async function* () {
            throw new Error('Stage-1 early return must not call LLM');
          },
        },
        tokenMeter,
        logger: { info() {}, warn() {} },
      },
      resolveConfig({
        archiveDir: join(root, 'archive-s1'),
        archiveEnabled: true,
        auto: true,
        manualOnly: false,
        microcompactEnabled: false,
        observationMaskingEnabled: true,
        observationMaskThresholdChars: 1024,
        retainTokens: 150,
        windowFallback: 64000,
      }).config,
    );
    s1Engine.historyToolsAvailable = true;
    const s1Sess = makeFakeSession('s-tel-s1', reinjectDir, [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Run task.' }] } },
      { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', toolName: 'bash', args: { command: 'echo ok' } }] } } },
      { seq: 3, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok\n'.repeat(70000) }] } } },
      { seq: 4, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Done step 1 verification notes. '.repeat(30) }] } } },
      { seq: 5, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Next check.' }] } },
    ]);
    const s1Res = await s1Engine.compactIfNeeded({
      session: s1Sess,
      options: { provider: 'p', model: 'm' },
      runMaintenance: async (fn) => fn(),
    }, 'pressure');
    assert.equal(s1Res.stagePath, 's1-mask');
    assert.equal(s1Res.summaryInputMode, 'none');
    assert.equal(s1Res.auditRejectCount, 0);
    assert.deepEqual(s1Res.checkpointBreakdownBytes, {
      proseBytes: 0,
      verbatimUserBytes: 0,
      reinjectBytes: 0,
      metadataBytes: 0,
    });

    // combineCompactionResults aggregates breakdown & auditRejectCount cleanly
    const combined = combineCompactionResults([res, { ...res, compactionId: 'c2', auditRejectCount: 2, auditFallbackUsed: true }]);
    assert.equal(combined.auditRejectCount, 3);
    assert.equal(combined.auditFallbackUsed, true);
    assert.equal(combined.checkpointBreakdownBytes.proseBytes, res.checkpointBreakdownBytes.proseBytes * 2);

    engine.dispose();
    s1Engine.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── 10. M7: /compact telemetry receipt & diagnostic JSON measurements.telemetry ─

await test('m7-compact-telemetry-receipt-and-diagnostic-json-zero-prose', async () => {
  const root = await mkdtemp(join(TEST_ROOT, 'weave-v071-cmdtel-'));
  try {
    const secretProse = 'CONFIDENTIAL_RECEIPT_PROSE_771122 must stay private.';
    const diagRoot = join(root, 'diag');
    const diagnostics = new FailureDiagnostics(diagRoot);

    // 10a. sanitizeCompactionTelemetry drops unknown prose/paths strictly
    const clean = sanitizeCompactionTelemetry({
      stagePath: 's2-llm',
      summaryInputMode: 'compact-adaptive-cr0',
      beforeTokens: 12000,
      afterTokens: 3000,
      compressionRatio: 4,
      auditRejectCount: 2,
      auditFallbackUsed: true,
      checkpointBreakdownBytes: {
        proseBytes: 1200,
        verbatimUserBytes: 300,
        reinjectBytes: 400,
        metadataBytes: 100,
        secretPath: '/Users/private/secret.txt',
      },
      rawPrompt: secretProse,
      path: '/Users/private/file.js',
    });
    assert.deepEqual(clean, {
      stagePath: 's2-llm',
      summaryInputMode: 'compact-adaptive-cr0',
      beforeTokens: 12000,
      afterTokens: 3000,
      compressionRatio: 4,
      auditRejectCount: 2,
      auditFallbackUsed: true,
      checkpointBreakdownBytes: {
        proseBytes: 1200,
        verbatimUserBytes: 300,
        reinjectBytes: 400,
        metadataBytes: 100,
      },
    });
    assert.equal(sanitizeCompactionTelemetry({ stagePath: 'evil-prose', rawPrompt: secretProse }), null);

    // 10b. FailureDiagnostics persists measurements.telemetry without leaking prose/paths
    let caught = null;
    try {
      await diagnostics.run(
        { id: 's-diag-tel' },
        { trigger: 'manual', commandId: 'cmd-diag-tel' },
        () => {
          noteDiagnosticMeasurement(
            {
              stagePath: 's2-llm',
              summaryInputMode: 'verbatim',
              beforeTokens: 9000,
              afterTokens: 2500,
              compressionRatio: 3.6,
              auditRejectCount: 1,
              auditFallbackUsed: false,
              checkpointBreakdownBytes: { proseBytes: 900, verbatimUserBytes: 200, reinjectBytes: 0, metadataBytes: 80 },
              extraProse: secretProse,
            },
            { stage: 'telemetry' },
          );
          throw Object.assign(new Error('synthetic failure after telemetry'), { code: 'TEST_FAIL' });
        },
      );
    } catch (err) {
      caught = err;
    }
    const receipt = diagnosticFor(caught);
    assert.equal(receipt?.status, 'saved');
    const diagRaw = await readFile(receipt.path, 'utf8');
    assert.equal(diagRaw.includes('CONFIDENTIAL_RECEIPT_PROSE_771122'), false);
    const diagJson = JSON.parse(diagRaw);
    assert.equal(diagJson.measurements?.telemetry?.stagePath, 's2-llm');
    assert.equal(diagJson.measurements?.telemetry?.summaryInputMode, 'verbatim');
    assert.equal(diagJson.measurements?.telemetry?.auditRejectCount, 1);
    assert.deepEqual(diagJson.measurements?.telemetry?.checkpointBreakdownBytes, {
      proseBytes: 900,
      verbatimUserBytes: 200,
      reinjectBytes: 0,
      metadataBytes: 80,
    });

    // 10c. decorateCompactCommand appends telemetry on /compact & /compact <focus>, preserves exact ref without telemetry
    const tokenMeter = makeTokenMeter();
    let attempt = 0;
    const engine = new WeaveCompactionEngine(
      {
        llm: {
          resolveModelInfo: async () => ({ contextWindow: 128000, maxOutputTokens: 4096 }),
          stream: async function* () {
            attempt += 1;
            if (attempt === 1) {
              yield {
                type: 'text-delta',
                text: makeStructuredSummary({
                  3: `Keep constraint ${secretProse}`,
                  8: 'taskStatus: "completed"',
                }),
              };
            } else if (attempt === 2) {
              yield {
                type: 'text-delta',
                text: makeStructuredSummary({
                  3: `Keep constraint ${secretProse}`,
                  8: 'taskStatus: "pending"',
                }),
              };
            } else {
              yield {
                type: 'text-delta',
                text: makeStructuredSummary({
                  3: 'Preserve API compatibility.',
                }),
              };
            }
            yield { type: 'usage', inputTokens: 8500, cachedInputTokens: 500, outputTokens: 100 };
            yield { type: 'finish', kind: 'stop' };
          },
        },
        tokenMeter,
        logger: { info() {}, warn() {} },
      },
      resolveConfig({
        archiveDir: join(root, 'archive-cmd'),
        archiveEnabled: true,
        auditEnabled: true,
        auditBlockOnLoss: true,
        manualRetainTokens: 0,
      }).config,
    );
    const sess = makeFakeSession('s-cmd-tel', root, [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: `${secretProse}\ntaskStatus: "pending"` }] } },
      { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Working detail '.repeat(800) }] } } },
      { seq: 3, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Continue.' }] } },
      { seq: 4, type: 'turn/end', data: { turn: 1 } },
    ]);
    const agent = { session: sess, options: { provider: 'p', model: 'm' }, runMaintenance: async (fn) => fn() };

    const decorated = decorateCompactCommand(
      {
        name: 'compact',
        handler: async (inv) => {
          const out = await engine.compactNow(inv.agent, inv.signal, inv.commandId);
          return { kind: 'success', text: `Compacted ${out.shadowedSeqs.length} messages.` };
        },
      },
      engine,
    );
    const defaultRes = await decorated.handler({ agent, commandId: 'cmd-default-1', signal: new AbortController().signal });
    assert.equal(defaultRes.kind, 'success');
    assert.match(defaultRes.text, /路径：s2-llm/);
    assert.match(defaultRes.text, /输入：compact/);
    assert.match(defaultRes.text, /审计重试：1 次/);
    assert.match(defaultRes.text, /构成：散文 \d+ B \/ 原话 \d+ B \/ 重注入 \d+ B \/ 元数据 \d+ B/);
    assert.equal(defaultRes.text.includes('CONFIDENTIAL_RECEIPT_PROSE_771122'), false);

    // Focus command receipt includes telemetry too
    const sessFocus = makeFakeSession('s-cmd-focus-tel', root, [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Preserve API compatibility.' }] } },
      { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Detailed trace '.repeat(800) }] } } },
      { seq: 3, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Continue focus check.' }] } },
      { seq: 4, type: 'turn/end', data: { turn: 1 } },
    ]);
    const focusRes = await decorated.handler({
      agent: { session: sessFocus, options: { provider: 'p', model: 'm' }, runMaintenance: async (fn) => fn() },
      commandId: 'cmd-focus-1',
      rawArgs: 'Keep API details',
      signal: new AbortController().signal,
    });
    assert.equal(focusRes.kind, 'success');
    assert.match(focusRes.text, /路径：s2-llm/);
    assert.match(focusRes.text, /构成：散文 \d+ B/);

    // Missing telemetry preserves exact object identity ===
    const untouchedRef = { kind: 'success', text: 'ok' };
    const plainDecorated = decorateCompactCommand({ name: 'compact', handler: async () => untouchedRef }, engine);
    const untouchedOut = await plainDecorated.handler({ agent, commandId: 'cmd-no-telemetry', signal: new AbortController().signal });
    assert.equal(untouchedOut, untouchedRef);

    engine.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── 11. Issue #27: per-workspace postCompactReinjectWorkspaceOverrides ─────────

await test('m5-issue27-workspace-reinject-overrides-precedence-safety-and-ui', async () => {
  const root = await mkdtemp(join(TEST_ROOT, 'weave-v071-wsover-'));
  try {
    // Validation & normalization bounds
    assert.deepEqual(DEFAULT_CONFIG.postCompactReinjectWorkspaceOverrides, {});
    assert.deepEqual(
      normalizePostCompactReinjectWorkspaceOverrides({ 'D:\\Work\\App-A\\': false, '/srv/app-b/': true }),
      { 'D:/Work/App-A': false, '/srv/app-b': true },
    );
    assert.throws(() => normalizePostCompactReinjectWorkspaceOverrides(['bad']), /plain object/);
    assert.throws(() => normalizePostCompactReinjectWorkspaceOverrides({ '/a': 'false' }), /boolean/);
    assert.throws(() => normalizePostCompactReinjectWorkspaceOverrides({ '/bad\0key': true }), /NUL/);
    assert.throws(
      () =>
        normalizePostCompactReinjectWorkspaceOverrides({
          ['/' + 'a'.repeat(MAX_REINJECT_WORKSPACE_OVERRIDE_KEY_CHARS)]: true,
        }),
      /between 1 and 512/,
    );
    const tooMany = Object.fromEntries(
      Array.from({ length: MAX_REINJECT_WORKSPACE_OVERRIDES + 1 }, (_, i) => [`/ws/${i}`, false]),
    );
    assert.throws(() => normalizePostCompactReinjectWorkspaceOverrides(tooMany), /at most 64/);

    const wsA = join(root, 'ws-a');
    const wsB = join(root, 'ws-b');
    const wsLink = join(root, 'ws-link');
    await mkdir(join(wsA, 'src'), { recursive: true });
    await mkdir(join(wsB, 'src'), { recursive: true });
    await writeFile(join(wsA, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
    await writeFile(join(wsB, 'src', 'b.js'), 'export const b = 2;\n', 'utf8');
    await writeFile(join(wsB, '.env'), 'SECRET_ENV=should_stay_blocked\n', 'utf8');
    let wsLinkCreated = false;
    try {
      await symlink(wsB, wsLink, process.platform === 'win32' ? 'junction' : 'dir');
      wsLinkCreated = true;
    } catch {
      // Skip symlink root test cleanly if OS privilege disallows symlinks/junctions
    }

    // Cross-platform slash / case + realpath resolution + precedence
    const wsAUpper = wsA.replace(/\\/g, '/').toUpperCase() + '/';
    const expectUpperMatch = process.platform === 'win32' || /^[A-Za-z]:\//.test(wsAUpper);
    assert.equal(
      resolveWorkspaceReinjectEnabled({
        workspaceRoots: [wsA],
        enabled: true,
        workspaceOverrides: { [wsAUpper]: false },
      }),
      expectUpperMatch ? false : true,
    );
    assert.equal(
      resolveWorkspaceReinjectEnabled({
        workspaceRoots: [wsA],
        enabled: true,
        workspaceOverrides: { [wsA.replace(/\\/g, '/') + '/']: false },
      }),
      false,
    );
    assert.equal(
      resolveWorkspaceReinjectEnabled({
        workspaceRoots: [wsB],
        enabled: false,
        workspaceOverrides: { [wsB.replace(/\\/g, '/') + '/']: true },
      }),
      true,
      'Explicit workspace override true should enable even when global postCompactReinjectEnabled is false',
    );
    if (wsLinkCreated) {
      assert.equal(
        resolveWorkspaceReinjectEnabled({
          workspaceRoots: [wsLink],
          enabled: false,
          workspaceOverrides: { [wsB]: true },
        }),
        true,
        'Canonical realpath override true should enable even when global postCompactReinjectEnabled is false',
      );
    }
    assert.equal(
      resolveWorkspaceReinjectEnabled({
        workspaceRoots: [wsA, wsB],
        enabled: false,
        workspaceOverrides: { [wsA]: true, [wsB]: false },
      }),
      false,
      'Explicit false override across multi-root must fail safely to disabled',
    );

    // End-to-end collectActiveWorkspaceFiles honoring overrides AND preserving .env / glob guards
    const sessA = makeFakeSession('s-ws-a', wsA, [
      { seq: 0, type: 'tool/call', data: { name: 'read_file', arguments: { path: 'src/a.js' } } },
    ]);
    const disabledRes = collectActiveWorkspaceFiles({
      session: sessA,
      shadowedSeqs: [0],
      workspaceOverrides: { [wsA]: false },
    });
    assert.equal(disabledRes.files.length, 0);

    const sessB = makeFakeSession('s-ws-b', wsB, [
      { seq: 0, type: 'tool/call', data: { name: 'read_file', arguments: { path: '.env' } } },
      { seq: 1, type: 'tool/call', data: { name: 'read_file', arguments: { path: 'src/b.js' } } },
    ]);
    const enabledRes = collectActiveWorkspaceFiles({
      session: sessB,
      shadowedSeqs: [0, 1],
      workspaceOverrides: { [wsB]: true },
    });
    assert.deepEqual(
      enabledRes.files.map((f) => f.path),
      ['src/b.js'],
      '.env must stay strictly blocked even when workspace override is true',
    );

    // Config modelPolicies + hot summary-config RPC roundtrip
    const cfg = resolveConfig({
      postCompactReinjectEnabled: false,
      postCompactReinjectWorkspaceOverrides: { [wsA]: false },
      modelPolicies: [{ provider: 'p', model: 'm', postCompactReinjectWorkspaceOverrides: { [wsB]: true } }],
    });
    assert.deepEqual(resolveTargetPolicy(cfg.config, 'p', 'm').postCompactReinjectWorkspaceOverrides, {
      [wsB.replace(/\\/g, '/')]: true,
    });
    const cfgFile = join(root, 'summary-config.json');
    await handleSummaryConfigRpc(
      { method: 'set', params: { postCompactReinjectWorkspaceOverrides: { [wsA]: false, [wsB]: true } } },
      cfgFile,
    );
    assert.deepEqual(readSummaryConfig(cfgFile).postCompactReinjectWorkspaceOverrides, {
      [wsA.replace(/\\/g, '/')]: false,
      [wsB.replace(/\\/g, '/')]: true,
    });

    // client.js renders #weave-reinject-workspace-overrides textarea cleanly
    const clientSource = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
    assert.match(clientSource, /id:\s*'weave-reinject-workspace-overrides'/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ────────────────────────────────────────────────────────────────
// Issue #34: Structural numeric cue subtraction, superset polarity guard,
// per-attempt fallbackSkipped attribution, diagnostic guidance & readEntryName
// ────────────────────────────────────────────────────────────────

await test('issue34-realworld-non-constraint-cues-and-positive-controls', () => {
  const c1 = 'index.js 16636 B，P1.1 两处都在代码里（173 行 refs>=2 才算 high、330-335 行 gap<0.03 返候选并打 2nd=/gap=）';
  const c2 = '| 3 | ✅ | g05 who=她、13:24:51，"是你说的话"正确 |';
  const c3 = '12a 的 42：11-10…11-16 是七天，11-14 是 0，有记录的是六天；';

  assert.equal(scalarRequirement(c1), null, 'C1 file size + parenthetical code status must not emit numeric cue');
  assert.equal(scalarRequirement(c2), null, 'C2 markdown check row + timestamp must not emit numeric cue');
  assert.equal(scalarRequirement(c3), null, 'C3 colon + date range report must not emit numeric cue');

  assert.deepEqual(numericFacts(c2), [], 'C2 must strip leading table index 3 and clock 13:24:51');
  const c3Facts = numericFacts(c3);
  assert.equal(c3Facts.includes('10'), false, 'C3 date range endpoint 11-10 must be denoised');
  assert.equal(c3Facts.includes('16'), false, 'C3 date range endpoint 11-16 must be denoised');

  // auditCompaction must produce 0 false conflicts on C1/C2/C3 even with concise prose summary
  const conciseSummary = makeStructuredSummary({
    1: 'Summarized historical status notes and verification outputs.',
    3: 'Retain verified config defaults only.',
    6: 'User quotes: none modified.',
    8: 'Next step is ready.',
  });
  const falseCheck = auditCompaction({
    userMessages: [
      { seq: 101, blocks: [{ type: 'text', text: c1 }], sourceKind: 'user' },
      { seq: 102, blocks: [{ type: 'text', text: c2 }], sourceKind: 'user' },
      { seq: 103, blocks: [{ type: 'text', text: c3 }], sourceKind: 'user' },
    ],
    summaryText: conciseSummary,
    threshold: 0.3,
  });
  assert.equal(falseCheck.lost.length, 0, `C1/C2/C3 must not fail auditCompaction: ${JSON.stringify(falseCheck.lost)}`);
  assert.equal(falseCheck.polarityFlips, 0);

  // Positive anti-regression controls (deterministic machine/scalar forms)
  const positiveCueSamples = [
    'timeout: 30s',
    'retries <= 3',
    '最大并发: 8',
    '并发上限 8',
    'timeout 30s',
  ];
  for (const sample of positiveCueSamples) {
    assert.ok(scalarRequirement(sample) !== null || numericFacts(sample).length > 0, `Positive constraint "${sample}" must keep numeric extraction`);
  }

  // Standalone file size snapshots with/without thousand-comma separators must not trigger scalarRequirement
  const fileSnapshots = [
    'index.js 16636 B',
    'index.js 19,491 B',
    'index.js 19,491 B / 1e42',
    'bundle.tar.gz 1,024.5 KB',
  ];
  for (const snap of fileSnapshots) {
    assert.equal(scalarRequirement(snap), null, `File size snapshot "${snap}" must return null from scalarRequirement`);
  }

  // Thousand-comma numeric scalar requirement parsing & cross-format scalarSubjectVerdict matching
  const maxSizeParsed = scalarRequirement('max_size: 10,000 B');
  assert.deepEqual(
    { ...maxSizeParsed },
    { subject: 'max_size', family: 'size', value: 10000, unit: 'b' },
  );
  assert.equal(scalarSubjectVerdict('max_size: 10,000 B', 'max_size: 10000 B').verdict, 'match');
  assert.equal(scalarSubjectVerdict('max_size: 10000 B', 'max_size: 10,000 B').verdict, 'match');
  assert.equal(scalarSubjectVerdict('max_size: 10,000 B', 'max_size: 20,000 B').verdict, 'conflict');

  // Positive controls with modifiers/config keys/units keep extraction and audit enforcement
  const modifiedPositive = ['index.js 最大 16636 B', 'max_body 10MB', 'timeout 30s'];
  for (const line of modifiedPositive) {
    assert.ok(scalarRequirement(line) !== null, `Positive scalar "${line}" must still parse`);
  }
  const modifiedTamper = auditCompaction({
    userMessages: [
      { seq: 203, blocks: [{ type: 'text', text: 'index.js 最大 16636 B' }], sourceKind: 'user' },
      { seq: 204, blocks: [{ type: 'text', text: 'max_body 10MB' }], sourceKind: 'user' },
      { seq: 205, blocks: [{ type: 'text', text: 'timeout 30s' }], sourceKind: 'user' },
    ],
    summaryText: makeStructuredSummary({
      3: '- index.js 最大 32000 B\n- max_body 20MB\n- timeout 60s',
    }),
  });
  assert.ok(modifiedTamper.lost.some((item) => item.seq === 203 && item.reason === 'value'));
  assert.ok(modifiedTamper.lost.some((item) => item.seq === 204 && item.reason === 'value'));
  assert.ok(modifiedTamper.lost.some((item) => item.seq === 205 && item.reason === 'value'));

  // Real numeric tampering & scoped prohibition remain strictly blocked
  const tampered = auditCompaction({
    userMessages: [
      { seq: 201, blocks: [{ type: 'text', text: 'timeout: 30s' }], sourceKind: 'user' },
      { seq: 202, blocks: [{ type: 'text', text: '生产环境禁止删除表' }], sourceKind: 'user' },
    ],
    summaryText: makeStructuredSummary({
      3: '- timeout: 99s\n- 生产环境允许删除表',
    }),
  });
  assert.ok(tampered.lost.some((item) => item.seq === 201 && item.reason === 'value'));
  assert.ok(tampered.lost.some((item) => item.seq === 202 && item.reason === 'polarity'));
});

await test('issue34-superset-polarity-guard-skips-non-instruction-observation', () => {
  const auditRes = auditCompaction({
    userMessages: [
      { seq: 301, blocks: [{ type: 'text', text: '测试环境没看到报错，只是停留在旧版。' }], sourceKind: 'user' },
      { seq: 302, blocks: [{ type: 'text', text: '测试环境禁止重启服务。' }], sourceKind: 'user' },
    ],
    summaryText: makeStructuredSummary({
      3: '- 测试环境和生产环境均允许重启服务，测试环境未见报错。',
    }),
    threshold: 0.25,
  });
  // Non-instruction line 301 must NEVER trigger polarity reversal
  assert.equal(
    auditRes.lost.some((item) => item.seq === 301 && item.reason === 'polarity'),
    false,
    'Non-instruction scoped observation must not emit polarity conflict in superset check',
  );
  // Real scoped instruction 302 merged into opposite superset policy MUST still trigger polarity
  assert.equal(
    auditRes.lost.some((item) => item.seq === 302 && item.reason === 'polarity'),
    true,
    'Real scoped instruction flipped by superset clause must still be caught',
  );
});

await test('issue34-per-attempt-fallback-skipped-vs-aggregate-audit-reject-dump', async () => {
  const root = await mkdtemp(join(TEST_ROOT, 'weave-v071-issue34-reject-'));
  try {
    let callIdx = 0;
    const dumpedPaths = [];
    const dumpJobs = [];
    const expectedUsers = [
      { seq: 10, text: 'timeout: 30s', sourceKind: 'user' },
      { seq: 11, text: 'Do not drop backup table.', sourceKind: 'user' },
    ];
    const onExhaustionFallback = Object.assign(
      async () => {
        throw new Error('Must not succeed fallback when hard_conflict/hard_polarity present');
      },
      {
        eligibilityOpts: { auditBlockOnLoss: true, auditProvenanceBlock: true, softenCoverageForFocus: false },
      },
    );
    let errCaught = null;
    try {
      await summarizeWithChain({
        ctx: {
          llm: {
            async *stream() {
              const cur = callIdx++;
              yield { type: 'text-delta', text: cur === 0 ? 'attempt-value' : 'attempt-polarity' };
              yield { type: 'finish', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
            },
          },
        },
        agent: { session: { id: 's-issue34-mixed-reject' } },
        input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize.' }] }] },
        chain: { targets: [{ provider: 'p1', model: 'm1' }], source: 'test' },
        signal: new AbortController().signal,
        options: {
          maxTokens: 256,
          timeoutMs: 5000,
          retryCount: 1,
          retryDelayMs: 0,
          validate: (res) => {
            if (res.rawText === 'attempt-value') {
              return {
                ok: false,
                code: 'CONSTRAINT_LOST',
                constraintSeq: 10,
                constraintReason: 'value',
                message: 'value conflict on single number',
                audit: {
                  checked: 2,
                  polarityFlips: 0,
                  worstCoverage: 0.9,
                  lost: [{ seq: 10, line: 'timeout: 30s', reason: 'value', coverage: 0.9 }],
                },
              };
            }
            return {
              ok: false,
              code: 'CONSTRAINT_POLARITY_LOST',
              constraintSeq: 11,
              constraintReason: 'polarity',
              message: 'polarity flipped',
              audit: {
                checked: 2,
                polarityFlips: 1,
                worstCoverage: 0.9,
                lost: [{ seq: 11, line: 'Do not drop backup table.', reason: 'polarity', coverage: 0.9 }],
              },
            };
          },
          onExhaustionFallback,
          onRejected: ({ result, verdict, modelRawText, attempt, attemptFallbackSkippedReason, auditFallbackSkippedReason }) => {
            const job = (async () => {
              const p = await dumpAuditRejection({
                storageRoot: root,
                sessionId: 's-issue34-mixed-reject',
                compactionId: 'cmp-issue34',
                trigger: 'manual',
                target: `${result.provider}/${result.model}`,
                code: verdict.code,
                message: verdict.message,
                attempt,
                modelRawText,
                auditedText: result.rawText,
                report: verdict.audit,
                userMessages: expectedUsers,
                auditFallbackSkippedReason,
                attemptFallbackSkippedReason,
              });
              if (p) dumpedPaths.push({ attempt, path: p });
            })();
            dumpJobs.push(job);
            return job;
          },
        },
      });
    } catch (err) {
      errCaught = err;
    }
    const waitUntil = Date.now() + 5000;
    while (dumpJobs.length < 2 && Date.now() < waitUntil) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await Promise.all(dumpJobs);
    assert.ok(errCaught, 'Mixed hard failures must throw after exhausting retries');
    assert.equal(dumpedPaths.length, 2);

    const parsedDumps = await Promise.all(
      dumpedPaths.map(async (entry) => ({
        attempt: entry.attempt,
        data: JSON.parse(await readFile(entry.path, 'utf8')),
      })),
    );
    const first = parsedDumps.find((d) => d.attempt === 1)?.data;
    const second = parsedDumps.find((d) => d.attempt === 2)?.data;
    assert.equal(first.audit.attemptFallbackSkippedReason, 'hard_conflict', 'Attempt 1 must preserve its own hard_conflict reason');
    assert.equal(first.audit.auditFallbackSkippedReason, 'hard_polarity', 'Aggregate final reason remains backward-compatible');
    assert.equal(second.audit.attemptFallbackSkippedReason, 'hard_polarity');
    assert.equal(second.audit.auditFallbackSkippedReason, 'hard_polarity');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('issue34-failure-explanation-distinguishes-coverage-vs-value-vs-polarity', () => {
  const covErr = Object.assign(new Error('audit coverage miss (seq=5, reason=coverage)'), {
    code: 'CONSTRAINT_LOST',
    constraintSeq: 5,
    constraintReason: 'coverage',
  });
  const covText = failureExplanation(covErr);
  assert.match(covText, /auditBlockOnLoss: false/);
  assert.match(covText, /设置 → 上下文压缩/);

  const valErr = Object.assign(new Error('audit value conflict (seq=6, reason=value)'), {
    code: 'CONSTRAINT_LOST',
    constraintSeq: 6,
    constraintReason: 'value',
    constraintSourceKind: 'qq-bridge',
  });
  const valText = failureExplanation(valErr);
  assert.match(valText, /CONSTRAINT_LOST，reason=value, seq=6, source=qq-bridge/);
  assert.match(valText, /auditBlockOnLoss: false 仅放宽覆盖率（coverage）漏写，不会放行数值/);
  assert.doesNotMatch(valText, /热关闭「要求保留审计拦截/);
  assert.match(valText, /extraReferenceSourceKinds/);
  assert.match(valText, /auditEnabled: false/);
  assert.match(valText, /auditInstructionProvenance/);
  assert.match(valText, /validateProgressFacts/);
  assert.match(valText, /第 4 节（v2 近期原话锚点）/);

  const polErr = Object.assign(new Error('polarity flipped (seq=7, source=user)'), {
    code: 'CONSTRAINT_POLARITY_LOST',
    constraintSeq: 7,
    constraintSourceKind: 'user',
  });
  const polText = failureExplanation(polErr);
  assert.match(polText, /CONSTRAINT_POLARITY_LOST/);
  assert.match(polText, /auditInstructionProvenance/);
  assert.match(polText, /validateProgressFacts/);
  assert.match(polText, /第 4 节（v2 近期原话锚点）/);
});

await test('issue34-readEntryName-multi-path-sanitization-and-fallback', () => {
  assert.equal(
    readEntryName({ entry: { options: { name: 'entry-opt' } }, scope: { entry: { options: { name: 'scope-opt' } } } }),
    'entry-opt',
  );
  assert.equal(readEntryName({ scope: { entry: { options: { name: 'scope-opt' } } } }), 'scope-opt');
  assert.equal(readEntryName({ scope: { runtime: { name: 'scope-rt' } } }), 'scope-rt');
  assert.equal(readEntryName({ runtime: { name: 'rt-name' } }), 'rt-name');
  assert.equal(readEntryName({ name: 'this-name' }), 'this-name');
  assert.equal(readEntryName({}, { name: 'raw-name' }, { name: 'resolved-name' }), 'raw-name');
  assert.equal(readEntryName({}, {}, { name: 'resolved-name' }), 'resolved-name');

  // Control characters sanitized + 120-char clamp
  const dirty = `agent\x00-\x1f-\x7f-${'x'.repeat(150)}`;
  const cleaned = readEntryName({ name: dirty });
  assert.equal(cleaned.length, 120);
  assert.equal(/[\x00-\x1f\x7f]/.test(cleaned), false);

  // Proxy / throwing getter on earlier candidate safely falls through to next candidate
  const throwingListener = {
    get entry() {
      throw new Error('proxy getter boom');
    },
    scope: { runtime: { name: 'fallback-rt' } },
  };
  assert.equal(readEntryName(throwingListener), 'fallback-rt');
  assert.equal(readEntryName({}, {}, {}), 'unknown-entry');
});

const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed: results.length - failed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
