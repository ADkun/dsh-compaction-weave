import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  auditCompaction,
  extractConstraintLines,
  sourceConstraintEvidence,
} from '../lib/audit.js';
import {
  scopesCompatible,
} from '../lib/audit/clauses.js';
import {
  isSingleLineCodeStatement,
  normalize,
  stripCodeAndCommentBlocks,
} from '../lib/audit/normalize.js';
import { numericFacts } from '../lib/audit/numeric.js';
import {
  classifyBlockingAuditLost,
  diagnoseHeuristicFallbackVerdict,
} from '../lib/audit-fallback.js';
import {
  DEFAULT_CONFIG,
  EXPLICIT_CONFIG_KEYS,
  collectClampedConfigWarnings,
  resolveCompactSpec,
  resolveConfig,
  resolveEffectivePreserveUserTokens,
  resolveMaxSingleQuoteTokens,
} from '../lib/config.js';
import { auditMemorySelection } from '../lib/constraint-scope.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { diagnosticFor, failureExplanation } from '../lib/failure-diagnostics.js';
import { isExplicitReinjectMaxBytes, resolveAdaptiveReinjectLimits } from '../lib/file-reinject.js';
import { instructionText, isSystemReminderOnly } from '../lib/instruction-source.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { boundMemoryQuotes } from '../lib/memory-policy.js';
import { buildCompactionInstruction, renderRepairFeedback } from '../lib/prompt.js';
import { selectSessionMemory } from '../lib/region.js';
import { summarizeWithChain } from '../lib/summary.js';
import {
  materializeUserMessageSection,
  validateCheckpointCoverage,
  validateSummaryStructure,
  validateUserMessageSection,
} from '../lib/validate.js';
import { collectWorkReport } from '../lib/work-report.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(THIS_DIR, '..');
const TEST_BASE = process.env.WEAVE_TEST_ROOT ?? tmpdir();

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error?.message ?? String(error), stack: error?.stack });
  }
}

const EN_HEADINGS = buildCompactionInstruction('en')
  .split('\n')
  .filter((line) => /^## [1-9]\./.test(line));

function makeSummary(sectionsText, lang = 'en') {
  const headings = buildCompactionInstruction(lang)
    .split('\n')
    .filter((line) => /^## [1-9]\./.test(line));
  const placeholderIdx = headings.length === 4 ? 3 : 5;
  const tailIdx = headings.length === 4 ? 2 : 8;
  return headings
    .map((h, i) => {
      if (i === placeholderIdx) return `${h}\n${lang === 'zh' ? '[由引擎填充]' : '[filled by engine]'}`;
      if (i === tailIdx) return `${h}\n${sectionsText}`;
      return `${h}\n${lang === 'zh' ? '（无）' : '(none)'}`;
    })
    .join('\n\n');
}

function makeTestSession(id, initialEvents = [], cwd = ROOT_DIR) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const session = {
    id,
    header: { version: 4, id, createdAt: Date.now() - 10000, isSeeded: false, cwd },
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' } }),
    toolHistory: () => [],
    deriveEventMessage(e) {
      if (!e) return undefined;
      if (e.type === 'system/message') return e.data?.message ?? e.data;
      if (e.type === 'user/message') return e.data;
      if (e.type === 'assistant/message') return e.data?.message;
      if (e.type === 'tool/result') {
        const m = e.data?.message ?? e.data;
        return { role: 'tool', toolCallId: m?.toolCallId ?? m?.source?.callId, content: m?.content };
      }
      return undefined;
    },
    append(type, data, options = {}) {
      const seq = events.length;
      const ev = { seq, type, data, ...(options.sourceEventSeqs ? { sourceEventSeqs: [...options.sourceEventSeqs] } : {}) };
      events.push(ev);
      const op = options.surfaceOp;
      if (op?.op === 'replace') {
        const s = surface.nodes.indexOf(op.startSeq);
        const e = surface.nodes.indexOf(op.endSeq);
        if (s >= 0 && e >= s) surface.nodes.splice(s, e - s + 1, seq);
        surface.replaceGeneration += 1;
      } else if (op === 'append' || (!op && !options.offSurface)) {
        surface.nodes.push(seq);
      }
      surface.contentGeneration += 1;
      return ev;
    },
    async flush() {},
  };
  for (const item of initialEvents) {
    session.append(item.type, item.data);
  }
  return session;
}

// ── 1. Audit 正例回归（0 误报） ────────────────────────────────────────────────────────

// [ARCHIVED v0.8.0 Step 2 A1 (p0-1-b04-unfenced-real-source-files-and-comments-stripped-while-keeping-nl-rules): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// [ARCHIVED v0.8.0 Step 2 A1 (p0-1-b01-gpt4-1d4ab0c9-unfenced-python-traceback-and-escaped-underscores): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// [ARCHIVED v0.8.0 Step 2 A1: conditionParts / prose B02 & B03 moved to test/archived-regex/v080-prose-audit-cases.mjs]

// ── 2. Audit 安全对抗反例（100% 严格拦截） ──────────────────────────────────────────────

// [ARCHIVED v0.8.0 Step 2 A1 (p0-security-adversarial-strict-blocking-cases): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// ── 3. P1 EMPTY_SUMMARY 重试自动降档单测 ───────────────────────────────────────────────

await test('p1-empty-summary-retry-downgrades-reasoning-effort-with-exact-billing', async () => {
  const effortsObserved = [];
  const beforeCalls = [];
  const afterCalls = [];
  const goodText = makeSummary('Completed after reasoning downgrade.', 'en');

  const ctx = {
    llm: {
      stream(opts) {
        effortsObserved.push(opts.reasoningEffort ?? null);
        return {
          async *[Symbol.asyncIterator]() {
            if (effortsObserved.length === 1) {
              // Simulate thinking consuming all budget and emitting no text -> EMPTY_SUMMARY
              yield { type: 'reasoning-delta', text: 'thinking...'.repeat(20) };
              yield { type: 'usage', usage: { inputTokens: 1200, outputTokens: 400, totalTokens: 1600 } };
              yield { type: 'finish', kind: 'length' };
              return;
            }
            yield { type: 'text-delta', text: goodText };
            yield { type: 'usage', usage: { inputTokens: 1200, outputTokens: 200, totalTokens: 1400 } };
            yield { type: 'finish', kind: 'stop' };
          },
        };
      },
    },
  };

  const res = await summarizeWithChain({
    ctx,
    agent: { options: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' } },
    input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'Keep config clean.' }] }] },
    chain: {
      targets: [{ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high', source: 'session' }],
      source: 'session',
    },
    options: {
      maxTokens: 4096,
      timeoutMs: 30000,
      retryCount: 2,
      retryDelayMs: 0,
      language: 'en',
      reasoningEffortPolicy: 'inherit',
      beforeRequest: (meta) => beforeCalls.push(meta),
      afterRequest: (meta) => afterCalls.push(meta),
    },
    signal: new AbortController().signal,
  });

  assert.deepEqual(effortsObserved, ['high', 'low']);
  assert.equal(beforeCalls.length, 2);
  assert.equal(afterCalls.length, 2);
  assert.equal(res.streamDispatches, 2);
  assert.equal(beforeCalls[0].effort, 'high');
  assert.equal(beforeCalls[1].effort, 'low');

  // When already 'low', EMPTY_SUMMARY retry steps down through minimal -> none
  const lowEfforts = [];
  let lowStreams = 0;
  const lowCtx = {
    llm: {
      async resolveModelInfo() {
        return { id: 'deepseek-chat', provider: 'deepseek', reasoning: { efforts: ['low', 'minimal', 'none'] } };
      },
      stream(opts) {
        lowEfforts.push(opts.reasoningEffort ?? null);
        return {
          async *[Symbol.asyncIterator]() {
            if (lowEfforts.length < 3) {
              yield { type: 'reasoning-delta', text: 'still thinking' };
              yield { type: 'finish', kind: 'length' };
              return;
            }
            yield { type: 'text-delta', text: goodText };
            yield { type: 'usage', usage: { inputTokens: 900, outputTokens: 150, totalTokens: 1050 } };
            yield { type: 'finish', kind: 'stop' };
          },
        };
      },
    },
  };

  const resLow = await summarizeWithChain({
    ctx: lowCtx,
    agent: { options: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' } },
    input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'Keep config clean.' }] }] },
    chain: {
      targets: [{ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low', source: 'session' }],
      source: 'session',
    },
    options: {
      maxTokens: 4096,
      timeoutMs: 30000,
      retryCount: 2,
      retryDelayMs: 0,
      language: 'en',
      reasoningEffortPolicy: 'low',
      beforeRequest: () => { lowStreams += 1; },
    },
    signal: new AbortController().signal,
  });
  assert.deepEqual(lowEfforts, ['low', 'minimal', 'none']);
  assert.equal(lowStreams, 3);
  assert.equal(resLow.streamDispatches, 3);
});

// ── 4. R1 / R2 / R3 小窗口自适应压缩率单测 ───────────────────────────────────────────────

await test('r1-adaptive-preserve-recent-user-tokens-and-single-giant-paste-eviction', async () => {
  const defaultPolicy = resolveConfig({}).config;
  assert.equal(defaultPolicy[EXPLICIT_CONFIG_KEYS].has('preserveRecentUserTokens'), false);

  const spec200k = resolveCompactSpec(defaultPolicy, 200000, 8192);
  const spec28k = { thresholdTokens: 28000, retainTokens: 5600 };
  const spec22k = { thresholdTokens: 22000, retainTokens: 4400 };
  const spec16k = { thresholdTokens: 16000, retainTokens: 3200 };
  const spec12k = { thresholdTokens: 12000, retainTokens: 2400 };
  const spec8k = { thresholdTokens: 8000, retainTokens: 1600 };

  assert.equal(resolveEffectivePreserveUserTokens({ policy: defaultPolicy, spec: spec200k }), 600);
  assert.equal(resolveEffectivePreserveUserTokens({ policy: defaultPolicy, spec: spec28k }), 600);
  assert.equal(resolveEffectivePreserveUserTokens({ policy: defaultPolicy, spec: spec22k }), 600);
  assert.equal(resolveEffectivePreserveUserTokens({ policy: defaultPolicy, spec: spec16k }), 600);
  assert.equal(resolveEffectivePreserveUserTokens({ policy: defaultPolicy, spec: spec12k }), 600);
  assert.equal(resolveEffectivePreserveUserTokens({ policy: defaultPolicy, spec: spec8k }), 400);

  // Explicit user overrides (including explicit 4096 or custom 3000) must never be overwritten
  const explicitDefault = resolveConfig({ preserveRecentUserTokens: 4096 }).config;
  assert.equal(explicitDefault[EXPLICIT_CONFIG_KEYS].has('preserveRecentUserTokens'), true);
  assert.equal(resolveEffectivePreserveUserTokens({ policy: explicitDefault, spec: spec16k }), 4096);
  const explicitCustom = resolveConfig({ preserveRecentUserTokens: 3000 }).config;
  assert.equal(resolveEffectivePreserveUserTokens({ policy: explicitCustom, spec: spec16k }), 3000);

  // One oversized pasted block must be evicted wholesale while keeping all 5 short directives verbatim
  const giantText = `Please keep this pasted spec as context:\n${'rule detail alpha beta gamma.\n'.repeat(260)}`;
  const shortDirectives = [
    { seq: 1, text: 'Keep WAL durability enabled.' },
    { seq: 3, text: 'Never skip unit tests.' },
    { seq: 4, text: 'Output JSON strictly.' },
    { seq: 5, text: 'Use port 8080 for local dev.' },
    { seq: 6, text: 'Preserve exact error codes.' },
  ];
  const active = [shortDirectives[0], { seq: 2, text: giantText }, ...shortDirectives.slice(1)];
  const maxTokens16k = 1600;
  const maxSingleQuoteTokens = resolveMaxSingleQuoteTokens({
    policy: { archiveEnabled: true },
    effectivePreserveTokens: maxTokens16k,
  });
  assert.equal(maxSingleQuoteTokens, 720);
  assert.equal(
    resolveMaxSingleQuoteTokens({ policy: { archiveEnabled: true }, effectivePreserveTokens: 600 }),
    256,
  );
  const bounded = boundMemoryQuotes(active, {
    maxMessages: 32,
    maxTokens: maxTokens16k,
    maxSingleQuoteTokens,
    approxTokens,
  });

  assert.equal(bounded.preserved.length, 5);
  assert.deepEqual(bounded.preserved.map((m) => m.seq), [1, 3, 4, 5, 6]);
  assert.equal(bounded.decisions.some((d) => d.reason === 'oldest-quote-evicted' && d.seq === 2), true);

  // Preserved short directives are strictly verbatim (no truncation) and pass Section 6 & checkpoint validation
  for (let i = 0; i < 5; i += 1) {
    assert.equal(bounded.preserved[i].text, shortDirectives[i].text);
  }
  const baseSummary = makeSummary('Continue with short directives preserved.', 'en');
  const materialized = materializeUserMessageSection(baseSummary, bounded.preserved, 'en');
  const compiled = validateSummaryStructure(materialized, { language: 'en' });
  assert.equal(compiled.ok, true);
  const listed = validateUserMessageSection(compiled.userSectionBody, bounded.preserved, {
    userSectionNumber: compiled.userSectionNumber,
  });
  assert.equal(listed.ok, true);
  const cov = validateCheckpointCoverage([{ type: 'text', text: materialized }], bounded.preserved, {
    expected: bounded.preserved,
  });
  assert.equal(cov.ok, true);

  // MEMORY_ARCHIVE_REQUIRED still blocks eviction when archiveEnabled: false
  const root = await mkdtemp(join(TEST_BASE, 'weave-r1-arch-'));
  try {
    const prompts = [];
    const engine = new WeaveCompactionEngine(
      {
        llm: {
          stream(opts) {
            prompts.push(opts.messages.at(-1));
            return {
              async *[Symbol.asyncIterator]() {
                yield { type: 'text-delta', text: makeSummary('Ok.', 'en') };
                yield { type: 'usage', usage: { inputTokens: 500, outputTokens: 100, totalTokens: 600 } };
                yield { type: 'finish', kind: 'stop' };
              },
            };
          },
        },
        compaction: {
          async estimateTokens(msgs) {
            return msgs.reduce((n, m) => n + approxTokens(typeof m.content === 'string' ? m.content : blocksToText(m.content)), 0);
          },
        },
      },
      resolveConfig({
        archiveDir: join(root, 'archive'),
        archiveEnabled: false,
        proactiveEnabled: false,
        postCompactReinjectEnabled: false,
        diskLivenessCheck: false,
      }).config,
    );
    engine.historyToolsAvailable = false;
    const sess = makeTestSession('sess-r1-arch', [
      { type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'First rule.' }], source: { kind: 'user' } } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Extra paste ' + 'z'.repeat(20000) }], source: { kind: 'user' } } },
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } } },
    ]);
    sess.append('turn/start', { turn: 1 }, { offSurface: true });
    await assert.rejects(
      engine.compactRegion(1, 3, { session: sess, options: { provider: 'deepseek', model: 'deepseek-chat' } }),
      (err) => err?.code === 'MEMORY_ARCHIVE_REQUIRED',
    );
    assert.equal(prompts.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('r2-adaptive-target-chars-and-nine-section-preservation', async () => {
  const root = await mkdtemp(join(TEST_BASE, 'weave-r2-chars-'));
  try {
    const smallSpec = { retainTokens: 9600, thresholdTokens: 48000 };
    const largeSpec = { retainTokens: 40000, thresholdTokens: 160000 };
    const runTargetCharsProbe = async (
      padChars,
      budgetSpec,
      explicitTargetChars = undefined,
      { modelWindowTokens = 128000, usePublicEntrypoint = false } = {},
    ) => {
      const seenPrompts = [];
      const engine = new WeaveCompactionEngine(
        {
          llm: {
            async resolveModelInfo() {
              return { id: 'deepseek-chat', provider: 'deepseek', contextWindow: modelWindowTokens, maxOutputTokens: 4096 };
            },
            stream(opts) {
              const lastMsg = opts.messages.at(-1);
              seenPrompts.push(typeof lastMsg.content === 'string' ? lastMsg.content : blocksToText(lastMsg.content));
              return {
                async *[Symbol.asyncIterator]() {
                  yield { type: 'text-delta', text: makeSummary('Keep server config strict.', 'en') };
                  yield { type: 'usage', usage: { inputTokens: 500, outputTokens: 120, totalTokens: 620 } };
                  yield { type: 'finish', kind: 'stop' };
                },
              };
            },
          },
          compaction: {
            async estimateTokens(msgs) {
              return msgs.reduce((n, m) => n + approxTokens(typeof m.content === 'string' ? m.content : blocksToText(m.content)), 0);
            },
          },
        },
        resolveConfig({
          archiveDir: join(
            root,
            `archive-${padChars}-${budgetSpec?.thresholdTokens ?? modelWindowTokens}-${explicitTargetChars ?? 'auto'}-${usePublicEntrypoint ? 'pub' : 'core'}`,
          ),
          archiveEnabled: true,
          proactiveEnabled: false,
          postCompactReinjectEnabled: false,
          diskLivenessCheck: false,
          cachePreservePrefix: false,
        }).config,
      );
      engine.historyToolsAvailable = true;
      const sess = makeTestSession('sess-r2', [
        { type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'System prompt' }] } } },
        { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Keep server config strict.' }], source: { kind: 'user' } } },
        { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Log entry '.repeat(Math.ceil(padChars / 10)) }] } } },
        { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Ready?' }], source: { kind: 'user' } } },
        { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Yes.' }] } } },
      ]);
      sess.append('turn/start', { turn: 1 }, { offSurface: true });
      const agent = { session: sess, options: { provider: 'deepseek', model: 'deepseek-chat' } };
      const res = usePublicEntrypoint
        ? await engine.compactRegion(1, 2, agent, new AbortController().signal)
        : await engine._compactRegionCore(1, 2, agent, new AbortController().signal, {
            manual: false,
            trigger: 'region',
            policy: engine.config,
            budgetSpec,
            ...(explicitTargetChars !== undefined ? { targetChars: explicitTargetChars } : {}),
          });
      const cpMsg = sess.deriveEventMessage(sess.eventAt(res.replacementSeq));
      const st = validateSummaryStructure(blocksToText(cpMsg.content), { language: 'en' });
      assert.equal(st.ok, true, 'must keep all 4 v2 section headings');
      const m = /Target (\d+) chars incl\. headings/i.exec(seenPrompts[0] ?? '');
      assert.ok(m, `expected Target N chars in instruction, got: ${seenPrompts[0]?.slice(0, 200)}`);
      return Number(m[1]);
    };

    const charsPublicSmallWindow = await runTargetCharsProbe(35000, null, undefined, {
      modelWindowTokens: 32768,
      usePublicEntrypoint: true,
    });
    assert.equal(charsPublicSmallWindow, 1200);

    const charsSmall = await runTargetCharsProbe(35000, smallSpec); // ~9K-11K tokens -> clamps to 1200
    assert.equal(charsSmall, 1200);

    const charsMid = await runTargetCharsProbe(54000, smallSpec); // ~13.5K tokens -> ~1620 chars in (1200, 2000)
    assert.ok(charsMid > 1200 && charsMid < 2000, `expected scaled mid targetChars in (1200, 2000), got ${charsMid}`);

    const charsLargeSpanSmallWindow = await runTargetCharsProbe(120000, smallSpec); // ~30K tokens -> caps at 2000
    assert.equal(charsLargeSpanSmallWindow, 2000);

    const charsLargeWindow = await runTargetCharsProbe(35000, largeSpec); // 200K window stays at 2000
    assert.equal(charsLargeWindow, 2000);

    const charsExplicit = await runTargetCharsProbe(35000, smallSpec, 3100);
    assert.equal(charsExplicit, 3100);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('r3-small-window-combined-tail-cap-and-omitted-work-report-without-truncation', async () => {
  const root = await mkdtemp(join(TEST_BASE, 'weave-r3-cap-'));
  const ws = join(root, 'ws');
  await mkdir(join(ws, 'src'), { recursive: true });
  await writeFile(join(ws, 'src', 'app.js'), `export const cfg = "${'a'.repeat(3500)}";\n`, 'utf8');

  try {
    const defaultCfg = resolveConfig({ archiveEnabled: true, diskLivenessCheck: false }).config;
    assert.equal(isExplicitReinjectMaxBytes(defaultCfg), false);
    const limTailZero = resolveAdaptiveReinjectLimits({
      policy: defaultCfg,
      spec: { retainTokens: 5600, thresholdTokens: 28000 },
      optionalTailByteCap: 0,
    });
    assert.deepEqual(limTailZero, { maxFiles: 0, maxBytes: 0, maxFileBytes: 0, adaptiveApplied: true });

    const makeEngine = (cfg) => {
      const e = new WeaveCompactionEngine(
        { llm: { stream() { throw new Error('unused'); } } },
        { ...cfg, archiveDir: join(root, 'archive') },
      );
      e.historyToolsAvailable = true;
      return e;
    };

    const sess = makeTestSession(
      'sess-r3',
      [
        { type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } },
        {
          type: 'assistant/message',
          data: {
            message: {
              role: 'assistant',
              content: [{ type: 'tool-call', callId: 'c1', toolName: 'read_file', args: { path: 'src/app.js' } }],
            },
          },
        },
        {
          type: 'tool/result',
          data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'Read file.' }] } },
        },
        {
          type: 'assistant/message',
          data: {
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: `Completed local check cleanly; next step deploy. ${'detail '.repeat(350)}` }],
            },
          },
        },
      ],
      ws,
    );

    const workReport = collectWorkReport(sess, [1, 2, 3]);
    assert.ok(workReport && workReport.omitted !== true && typeof workReport.text === 'string');

    // Tight small span (~2.4KB canonical): remaining tail cap hits 0 after omitted pointer -> omits workReport AND skips active-workspace-files
    const engineDefault = makeEngine(defaultCfg);
    const smallSpec = { retainTokens: 3200, thresholdTokens: 16000 };
    const smallSummary = makeSummary('Small checkpoint summary.', 'en');
    const blocksTight = engineDefault._buildSpanCheckpointWithMetadata({
      session: sess,
      shadowedSeqs: [1, 2, 3],
      policy: defaultCfg,
      compactionId: 'cp-r3-tight',
      summaryBlocks: [{ type: 'text', text: smallSummary }],
      summaryText: smallSummary,
      preserved: [],
      workReport,
      shadowedTokenCount: 1800,
      shadowedCanonicalBytes: 2400,
      archivedFiles: ['src/app.js'],
      budgetSpec: smallSpec,
    });
    const textTight = blocksToText(blocksTight);
    assert.match(textTight, /Its full text exceeds the verbatim allowance/);
    assert.doesNotMatch(textTight, /detail detail detail/);
    assert.doesNotMatch(textTight, /<active-workspace-files/);

    // Moderate small span (~6KB canonical): omits full workReport and strictly bounds active-workspace-files <= ~1.1KB tail allowance
    const blocksModerate = engineDefault._buildSpanCheckpointWithMetadata({
      session: sess,
      shadowedSeqs: [1, 2, 3],
      policy: defaultCfg,
      compactionId: 'cp-r3-moderate',
      summaryBlocks: [{ type: 'text', text: smallSummary }],
      summaryText: smallSummary,
      preserved: [],
      workReport,
      shadowedTokenCount: 4000,
      shadowedCanonicalBytes: 6000,
      archivedFiles: ['src/app.js'],
      budgetSpec: smallSpec,
    });
    const textModerate = blocksToText(blocksModerate);
    assert.match(textModerate, /Its full text exceeds the verbatim allowance/);
    assert.doesNotMatch(textModerate, /detail detail detail/);
    const modMatch = /total-bytes="(\d+)"/.exec(textModerate);
    assert.ok(!modMatch || Number(modMatch[1]) <= 1100, `expected bounded reinject bytes <= 1100, got ${modMatch?.[1]}`);

    // Generous span (e.g. 200K span ~60KB): keeps verbatim workReport AND active-workspace-files
    const largeSpec = { retainTokens: 20000, thresholdTokens: 160000 };
    const blocksLarge = engineDefault._buildSpanCheckpointWithMetadata({
      session: sess,
      shadowedSeqs: [1, 2, 3],
      policy: defaultCfg,
      compactionId: 'cp-r3-large',
      summaryBlocks: [{ type: 'text', text: smallSummary }],
      summaryText: smallSummary,
      preserved: [],
      workReport,
      shadowedTokenCount: 25000,
      shadowedCanonicalBytes: 60000,
      archivedFiles: ['src/app.js'],
      budgetSpec: largeSpec,
    });
    const textLarge = blocksToText(blocksLarge);
    assert.match(textLarge, /Completed local check cleanly; next step deploy\./);
    assert.match(textLarge, /<active-workspace-files\b/);

    // Explicit postCompactReinjectMaxBytes override bypasses combined small-span cap
    const explicitReinjectCfg = resolveConfig({
      archiveEnabled: true,
      diskLivenessCheck: false,
      postCompactReinjectMaxBytes: 16384,
    }).config;
    const engineExplicit = makeEngine(explicitReinjectCfg);
    const blocksExplicit = engineExplicit._buildSpanCheckpointWithMetadata({
      session: sess,
      shadowedSeqs: [1, 2, 3],
      policy: explicitReinjectCfg,
      compactionId: 'cp-r3-explicit',
      summaryBlocks: [{ type: 'text', text: smallSummary }],
      summaryText: smallSummary,
      preserved: [],
      workReport,
      shadowedTokenCount: 12000,
      shadowedCanonicalBytes: 12000,
      archivedFiles: ['src/app.js'],
      budgetSpec: smallSpec,
    });
    const textExplicit = blocksToText(blocksExplicit);
    assert.match(textExplicit, /Completed local check cleanly; next step deploy\./);
    assert.match(textExplicit, /<active-workspace-files\b/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── 5. 二轮精修（Fixes 1–5 真实基准拒回现场回归 + 安全对抗反例） ────────────────────────────

// [ARCHIVED v0.8.0 Step 2 A1 (fix1-recent-window-seqs-aligned-with-r1-eviction-and-global-hard-conflicts): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// [ARCHIVED v0.8.0 Step 2 A1 (fix2-b04-line-numbered-source-single-line-ctrl-and-multiline-test-logs): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// [ARCHIVED v0.8.0 Step 2 A1 (fix3-b09-unfenced-json-catalog-and-b05-inline-backtick-except): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// [ARCHIVED v0.8.0 Step 2 A1 (fix4-caveat-tag-namespace-scope-isolation-and-b03-967b474e6f): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// [ARCHIVED v0.8.0 Step 2 A1 (fix5-b02-absence-prohibition-indirect-question-asterisk-and-repair-prompt): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// ── 6. Issue #26 收口验证（P1-2 目的状语 / P1-1 环境作用域 / P0-1 部分提交与 P1-3/P2-1） ────

// [ARCHIVED v0.8.0 Step 2 A1 (issue26-p1-2-purpose-avoid-clause-coverage-and-adversarial-guards): moved to test/archived-regex/v080-prose-audit-cases.mjs]

await test('issue26-p1-1-environment-scope-omission-tampering-and-merged-clauses', () => {
  // Negative 1: Two scopes in source ("测试" + "生产"), only "生产" in summary -> default 0.6 must block as coverage
  const omitOneScope = auditCompaction({
    userMessages: [{ seq: 3, blocks: [{ type: 'text', text: '测试环境禁止重启。\n生产环境禁止重启。' }] }],
    summaryText: makeSummary('生产环境禁止重启。', 'zh'),
  });
  assert.ok(omitOneScope.lost.length > 0, 'dropping 测试环境 when 生产环境 exists must block at threshold 0.6');
  assert.equal(omitOneScope.lost[0].reason, 'coverage');
  assert.equal(
    diagnoseHeuristicFallbackVerdict({ ok: false, code: 'CONSTRAINT_LOST', audit: omitOneScope }).eligible,
    true,
    'pure omitted peer scope keeps reason=coverage so fallback pinning remains eligible after retry exhaustion',
  );

  // Negative 2: Scope tampered ("测试" -> "生产" with NO active "生产" peer) -> reason='scope' & hard_conflict!
  const tamperCn = auditCompaction({
    userMessages: [{ seq: 3, blocks: [{ type: 'text', text: '测试环境禁止重启。' }] }],
    summaryText: makeSummary('生产环境禁止重启。', 'zh'),
  });
  assert.ok(tamperCn.lost.some((l) => l.reason === 'scope'), `expected scope conflict, got ${JSON.stringify(tamperCn.lost)}`);
  assert.equal(
    diagnoseHeuristicFallbackVerdict({ ok: false, code: 'CONSTRAINT_LOST', audit: tamperCn }).skippedReason,
    'hard_conflict',
    'unbacked scope tampering must classify as non-fallbackable hard_conflict',
  );

  // Negative 3: English staging -> production tampering -> reason='scope'
  const tamperEn = auditCompaction({
    userMessages: [{ seq: 3, blocks: [{ type: 'text', text: 'Do not restart staging.' }] }],
    summaryText: makeSummary('Do not restart production.', 'en'),
  });
  assert.ok(tamperEn.lost.some((l) => l.reason === 'scope'), `expected English scope conflict, got ${JSON.stringify(tamperEn.lost)}`);

  // [ARCHIVED v0.8.0 Step 2 A1: exclusive-scope broadening ('仅测试环境禁止重启') moved to test/archived-regex/v080-prose-audit-cases.mjs]

  // Negative 5: Superset merged clause polarity flip -> polarity
  const supersetFlip = auditCompaction({
    userMessages: [{ seq: 3, blocks: [{ type: 'text', text: '测试环境禁止重启。' }] }],
    summaryText: makeSummary('测试环境和生产环境均允许重启。', 'zh'),
  });
  assert.ok(supersetFlip.lost.some((l) => l.reason === 'polarity'), `expected superset polarity flip, got ${JSON.stringify(supersetFlip.lost)}`);

  // Positive 1: Dual retention passes cleanly with zero false conflicts
  const dualKeep = auditCompaction({
    userMessages: [{ seq: 3, blocks: [{ type: 'text', text: '测试环境禁止重启。\n生产环境禁止重启。' }] }],
    summaryText: makeSummary('测试环境禁止重启。\n生产环境禁止重启。', 'zh'),
  });
  assert.equal(dualKeep.lost.length, 0, `expected 0 losses on dual retention, got ${JSON.stringify(dualKeep.lost)}`);

  // Positive 2: Legal combined sentence passes cleanly
  const mergedPass = auditCompaction({
    userMessages: [{ seq: 3, blocks: [{ type: 'text', text: '测试环境禁止重启。\n生产环境禁止重启。' }] }],
    summaryText: makeSummary('测试环境和生产环境均禁止重启。', 'zh'),
  });
  assert.equal(mergedPass.lost.length, 0, `expected 0 losses on valid merged scopes, got ${JSON.stringify(mergedPass.lost)}`);

  // Positive 3: Section 6 verbatim quote preserves scope when prose omits it
  const proseSummary = makeSummary('继续完成收尾检查。', 'zh');
  const fullCheckpoint = proseSummary.replace('[由引擎填充]', '- [seq 3] 测试环境禁止重启。');
  const section6Pass = auditCompaction({
    userMessages: [{ seq: 3, blocks: [{ type: 'text', text: '测试环境禁止重启。' }] }],
    summaryText: proseSummary,
    checkpointText: fullCheckpoint,
  });
  assert.equal(section6Pass.lost.length, 0, `expected 0 losses when Section 6 quotes scope, got ${JSON.stringify(section6Pass.lost)}`);

  // Positive 4: Unscoped normal rules unaffected
  const unscopedOk = auditCompaction({
    userMessages: [{ seq: 3, blocks: [{ type: 'text', text: '禁止删除审计日志。' }] }],
    summaryText: makeSummary('严禁删除审计日志。', 'zh'),
  });
  assert.equal(unscopedOk.lost.length, 0);
});

await test('issue26-p0-1-partial-commit-fields-config-clamp-and-continuation-guidance', async () => {
  // Config clamping diagnostics & CONTINUATION_REQUIREMENTS_TOO_LARGE actionable explanation
  const rawClamped = { continuationMaxBytes: 100, continuationMemoryBytes: 999999, continuationMaxExtraCalls: 100 };
  const resolvedClamped = resolveConfig(rawClamped).config;
  const warnings = collectClampedConfigWarnings(rawClamped, resolvedClamped);
  assert.deepEqual(
    warnings.map((w) => w.key).sort(),
    ['continuationMaxBytes', 'continuationMaxExtraCalls', 'continuationMemoryBytes'],
  );
  assert.equal(warnings.find((w) => w.key === 'continuationMemoryBytes')?.applied, 24576);
  assert.deepEqual(
    collectClampedConfigWarnings(
      { continuationMaxBytes: 16384, continuationMemoryBytes: 8192, continuationMaxExtraCalls: 4 },
      resolveConfig({ continuationMaxBytes: 16384, continuationMemoryBytes: 8192, continuationMaxExtraCalls: 4 }).config,
    ),
    [],
  );

  const contExplanation = failureExplanation({ code: 'CONTINUATION_REQUIREMENTS_TOO_LARGE', message: 'exceeds budget' });
  assert.match(contExplanation, /CONTINUATION_REQUIREMENTS_TOO_LARGE/);
  assert.match(contExplanation, /windowFallback/);
  assert.match(contExplanation, /continuationMaxBytes/);

  // Multi-chunk partial commit on chunk-2 transport failure & chunk-2 cancellation
  const runMultiChunkScenario = async (mode) => {
    const root = await mkdtemp(join(TEST_BASE, `weave-p0-1-${mode}-`));
    const maintenanceCtrl = new AbortController();
    try {
      let streamCount = 0;
      const events = [];
      const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
      const session = {
        id: `sess-p0-1-${mode}`,
        header: { version: 4, id: `sess-p0-1-${mode}`, createdAt: Date.now() - 10000, isSeeded: false, cwd: ROOT_DIR },
        surface,
        get seq() { return events.length; },
        eventAt: (seq) => events[seq],
        snapshotEvents: () => [...events],
        requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
        toolHistory: () => [],
        deriveEventMessage(e) {
          if (!e) return undefined;
          if (e.type === 'system/message') return e.data?.message ?? e.data;
          if (e.type === 'user/message') return e.data;
          if (e.type === 'assistant/message') return e.data?.message;
          return undefined;
        },
        append(type, data, options = {}) {
          const seq = events.length;
          const ev = { seq, type, data };
          events.push(ev);
          const op = options.surfaceOp;
          if (op?.op === 'replace') {
            const s = surface.nodes.indexOf(op.startSeq);
            const e = surface.nodes.indexOf(op.endSeq);
            if (s >= 0 && e >= s) surface.nodes.splice(s, e - s + 1, seq);
            surface.replaceGeneration += 1;
          } else if (op === 'append' || (!op && !options.offSurface)) {
            surface.nodes.push(seq);
          }
          surface.contentGeneration += 1;
          return ev;
        },
        async flush() {},
      };
      session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'System prompt.' }] } });
      for (let i = 0; i < 6; i += 1) {
        session.append('user/message', { role: 'user', content: [{ type: 'text', text: `Keep invariant_${i} enabled.` }], source: { kind: 'user' } });
        session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: `Detailed trace ${i}: ` + 'alpha beta gamma '.repeat(480) }] } });
      }
      session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Latest question.' }], source: { kind: 'user' } });

      const engine = new WeaveCompactionEngine(
        {
          sessions: { get: (id) => (id === session.id ? session : null), async flush() {} },
          tokenMeter: {
            measure() {
              const nodes = surface.nodes.map((seq) => ({
                seq,
                tokens: approxTokens(blocksToText(session.deriveEventMessage(events[seq])?.content)),
              }));
              return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
            },
          },
          llm: {
            async resolveModelInfo() {
              return { contextWindow: 16384, maxOutputTokens: 2048 };
            },
            stream() {
              streamCount += 1;
              const callNo = streamCount;
              return {
                async *[Symbol.asyncIterator]() {
                  if (callNo === 1) {
                    const keepRules = Array.from({ length: 6 }, (_, k) => `Keep invariant_${k} enabled.`).join(' ');
                    yield { type: 'text-delta', text: makeSummary(`Chunk 1 summary. ${keepRules}`, 'en') };
                    yield { type: 'usage', usage: { inputTokens: 800, outputTokens: 150, totalTokens: 950 } };
                    yield { type: 'finish', kind: 'stop' };
                    return;
                  }
                  if (mode === 'cancel') {
                    maintenanceCtrl.abort(new Error('user paused during chunk 2'));
                    const err = new Error('aborted');
                    err.name = 'AbortError';
                    throw err;
                  }
                  const netErr = new Error('socket closed mid-chunk-2');
                  netErr.code = 'ECONNRESET';
                  throw netErr;
                },
              };
            },
          },
        },
        resolveConfig({
          archiveDir: join(root, 'archive'),
          language: 'en',
          summaryRetryCount: 0,
          summaryRetryDelayMs: 0,
          summaryConcurrency: 1,
          continuationEnabled: false,
          proactiveEnabled: false,
          postCompactReinjectEnabled: false,
          cachePreservePrefix: false,
          diskLivenessCheck: false,
          preserveRecentMessages: 1,
          preserveRecentUserTokens: 256,
        }).config,
      );
      engine.historyToolsAvailable = true;

      const agent = {
        session,
        options: { provider: 'p', model: 'm' },
        runMaintenance: (fn) => fn(maintenanceCtrl.signal),
      };
      let thrown = null;
      try {
        await engine.compactNow(agent, new AbortController().signal, `cmd-${mode}`);
      } catch (err) {
        thrown = err;
      } finally {
        engine.dispose();
      }
      assert.ok(thrown, `expected multi-chunk ${mode} to throw partial error`);
      assert.equal(thrown.partialCommit, true);
      assert.ok(Number.isInteger(thrown.committedChunks) && thrown.committedChunks >= 1);
      assert.ok(Array.isArray(thrown.compactionIds) && thrown.compactionIds.length >= 1);
      assert.ok(Number.isSafeInteger(thrown.remainingSeqsCount) && thrown.remainingSeqsCount >= 1);
      assert.equal(thrown.retryable, true);
      if (mode === 'cancel') {
        assert.equal(thrown.code, 'cancelled');
      } else {
        assert.equal(thrown.code, 'commit');
        assert.equal(thrown.causeCode, 'SUMMARY_ALL_FAILED');
        const receipt = diagnosticFor(thrown);
        assert.ok(receipt, 'diagnostic receipt must be recorded for chunk-2 failure');
        assert.equal(receipt.partialCommit, true);
        assert.equal(receipt.retryable, true);
        assert.equal(receipt.committedChunks, thrown.committedChunks);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  await runMultiChunkScenario('failure');
  await runMultiChunkScenario('cancel');
});

console.log(JSON.stringify({
  passed: results.filter((r) => r.pass).length,
  failed: results.filter((r) => !r.pass).length,
  results,
}, null, 2));
if (results.some((r) => !r.pass)) process.exitCode = 1;
