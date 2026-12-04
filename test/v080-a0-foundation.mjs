import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AUDIT_KERNEL_VERSION,
  CHECKPOINT_TEMPLATE_VERSION,
  LIFECYCLE_RULES_VERSION,
  buildValidatedReuseKey,
  canReuseValidatedCheckpoint,
  compileAndValidateCheckpoint,
  computePinnedRulesHash,
  computeSourceIdentityHash,
  evaluateCheckpointAuditGate,
  getCheckpointVersionIdentity,
  isHardConstraintConflict,
  splitAuditFindings,
} from '../lib/checkpoint-compile.js';
import { resolveConfig } from '../lib/config.js';
import { prepareContinuation } from '../lib/continuation.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { generateValidatedPrecomputedSpan } from '../lib/engine/parallel-fold.js';
import { CompactionArchive } from '../lib/history.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { projectSummaryMessage } from '../lib/reference-input.js';
import { buildCheckpointBlocks, inspectCheckpointPreserved, preservedFromCheckpoint } from '../lib/region.js';
import { SessionMemoryManager, computeSessionMemoryPolicyFingerprint } from '../lib/session-memory.js';
import { withStageTraceContext } from '../lib/stage-trace.js';
import {
  EN_V2_SECTION_TITLES,
  ZH_V2_SECTION_TITLES,
  detectCheckpointFormat,
  materializeUserMessageSection,
  stripMaterializedUserSection,
  summaryProse,
  unwrapJsonSectionMap,
  validateSummaryStructure,
  validateUserMessageSection,
} from '../lib/validate.js';

const TEST_ROOT = process.env.WEAVE_TEST_ROOT ?? tmpdir();
const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({
      name,
      pass: false,
      error: error?.message ?? String(error),
      stack: error?.stack,
    });
  }
}

const EN_V1_HEADINGS = [
  '## 1. Primary Request and Intent',
  '## 2. Key Technical Concepts',
  '## 3. Files and Code Sections',
  '## 4. Errors and Fixes',
  '## 5. Problem Solving',
  '## 6. All User Messages',
  '## 7. Pending Tasks',
  '## 8. Work Completed',
  '## 9. Context for Continuing Work',
];
const ZH_V1_HEADINGS = [
  '## 1. 用户的核心请求与意图',
  '## 2. 关键技术概念',
  '## 3. 涉及的文件与代码',
  '## 4. 错误与修复',
  '## 5. 问题解决过程',
  '## 6. 全部用户消息',
  '## 7. 待办任务',
  '## 8. 已完成的工作',
  '## 9. 继续工作所需的上下文',
];

function makeV1Summary(sections = {}, language = 'en') {
  const headings = language === 'zh' ? ZH_V1_HEADINGS : EN_V1_HEADINGS;
  const placeholder = language === 'zh' ? '[由引擎填充]' : '[filled by engine]';
  return headings
    .map((h, i) => `${h}\n${i === 5 ? placeholder : (sections[i + 1] ?? 'Cleanly preserved historical details.')}`)
    .join('\n\n');
}

function makeV2Summary(sections = {}, language = 'en', { placeholderSec4 = false, ampersand = false } = {}) {
  const titles = language === 'zh' ? [...ZH_V2_SECTION_TITLES] : [...EN_V2_SECTION_TITLES];
  if (ampersand && language === 'en') {
    titles[0] = 'Active Constraints & Parameters';
    titles[1] = 'Verified State & Artifacts';
    titles[2] = 'Decisions, Open Issues & Next';
  }
  if (placeholderSec4) {
    titles[3] = language === 'zh' ? '[由引擎填充]' : '[filled by engine]';
  }
  return titles
    .map((t, i) => `## ${i + 1}. ${t}\n${sections[i + 1] ?? (i === 3 ? (language === 'zh' ? '[由引擎填充]' : '[filled by engine]') : 'Recorded cleanly.')}`)
    .join('\n\n');
}

const CONT_NOTES = [
  '## Goal',
  'Keep strict schema invariants.',
  '## State',
  'Archived history verified.',
  '## Next',
  'Proceed with implementation.',
  '## Uncertain',
  'None.',
].join('\n');

function createHarnessSession(id = `sess-${randomUUID().slice(0, 8)}`) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const session = {
    id,
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({ config: { provider: 'p', model: 'm', maxTokens: 4096 } }),
    toolHistory: () => [],
    deriveEventMessage(ev) {
      if (!ev) return undefined;
      if (ev.type === 'user/message') return ev.data;
      if (ev.type === 'system/message' || ev.type === 'assistant/message' || ev.type === 'tool/result') {
        return ev.data?.message;
      }
      return undefined;
    },
    append(type, data, opts = {}) {
      const ev = { seq: events.length, time: Date.now(), type, data, ...opts };
      events.push(ev);
      const op = opts.surfaceOp;
      if (op === 'append' || op?.op === 'append') {
        surface.nodes.push(ev.seq);
      } else if (op?.op === 'replace') {
        const sIdx = surface.nodes.indexOf(op.startSeq);
        const eIdx = surface.nodes.indexOf(op.endSeq);
        assert.ok(sIdx >= 0 && eIdx >= sIdx, `replace range ${op.startSeq}..${op.endSeq} missing`);
        surface.nodes.splice(sIdx, eIdx - sIdx + 1, ev.seq);
        surface.replaceGeneration += 1;
      }
      return ev;
    },
  };
  return {
    session,
    events,
    surface,
    addSystem: (text) =>
      session.append(
        'system/message',
        { message: { id: randomUUID(), role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] } },
        { surfaceOp: 'append' },
      ),
    addUser: (text, sourceKind = 'user') =>
      session.append(
        'user/message',
        { id: randomUUID(), role: 'user', source: { kind: sourceKind }, content: [{ type: 'text', text }] },
        { surfaceOp: 'append' },
      ),
    addAssistant: (text) =>
      session.append(
        'assistant/message',
        { message: { id: randomUUID(), role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text }] } },
        { surfaceOp: 'append' },
      ),
    addToolCallAndResult: (cmd, out) => {
      const id = `tc-${randomUUID().slice(0, 8)}`;
      session.append(
        'assistant/message',
        {
          message: {
            id: randomUUID(),
            role: 'assistant',
            source: { kind: 'model' },
            content: [{ type: 'tool-call', id, name: 'bash', input: { command: cmd } }],
          },
        },
        { surfaceOp: 'append' },
      );
      session.append(
        'tool/result',
        {
          message: {
            id: randomUUID(),
            role: 'tool',
            toolCallId: id,
            source: { kind: 'tool-result' },
            content: [{ type: 'text', text: out }],
          },
        },
        { surfaceOp: 'append' },
      );
    },
  };
}

async function createEngineFixture({ extraConfig = {}, streamHandler, historyToolsAvailable = true } = {}) {
  const root = await mkdtemp(join(TEST_ROOT, 'weave-v080-a0-'));
  const hs = createHarnessSession();
  const logs = [];
  const calls = [];
  const cfg = resolveConfig({
    archiveDir: join(root, 'archive'),
    summaryConcurrency: 1,
    summaryRetryCount: 0,
    summaryTimeoutMs: 5000,
    retainTokens: 120,
    preserveRecentMessages: 0,
    preserveRecentUserTokens: 0,
    ...extraConfig,
  }).config;

  const ctx = {
    logger: {
      info: (m) => logs.push(`info:${m}`),
      warn: (m) => logs.push(`warn:${m}`),
      error: (m) => logs.push(`error:${m}`),
      debug: (m) => logs.push(`debug:${m}`),
    },
    tokenMeter: {
      measure(session) {
        const nodes = (session.surface?.nodes ?? []).map((seq) => {
          const msg = session.deriveEventMessage(session.eventAt(seq));
          return { seq, tokens: approxTokens(blocksToText(msg?.content ?? [])) };
        });
        return { nodes, totalTokens: nodes.reduce((s, n) => s + n.tokens, 0) };
      },
      estimateTokens(blocks) {
        return approxTokens(blocksToText(blocks));
      },
    },
    llm: {
      stream(opts) {
        const idx = calls.length;
        calls.push({ model: opts?.model, provider: opts?.provider, messages: opts?.messages });
        return {
          async *[Symbol.asyncIterator]() {
            if (typeof streamHandler === 'function') {
              const out = await streamHandler(opts, idx);
              if (typeof out === 'string') {
                yield { type: 'text-delta', text: out };
                yield { type: 'usage', usage: { inputTokens: 400, outputTokens: 80, totalTokens: 480 } };
                yield { type: 'finish', reason: { kind: 'stop' } };
                return;
              }
              yield* out;
              return;
            }
            yield { type: 'text-delta', text: makeV1Summary() };
            yield { type: 'usage', usage: { inputTokens: 400, outputTokens: 80, totalTokens: 480 } };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        };
      },
    },
    hooks: { on: () => () => {} },
    tools: historyToolsAvailable
      ? {
          list: () => [
            { name: 'history_search' },
            { name: 'history_read' },
            { name: 'history_verify' },
          ],
        }
      : { list: () => [] },
    window: { get: () => 200000 },
  };

  const engine = new WeaveCompactionEngine(ctx, cfg);
  engine._resolveSpec = async () => ({
    thresholdTokens: 10000,
    messageBudgetTokens: 20000,
    retainTokens: cfg.retainTokens,
    maxTokens: 200000,
    policy: engine.config,
  });
  const agent = {
    session: hs.session,
    options: { provider: 'p', model: 'm' },
    async runMaintenance(fn) {
      return await fn(new AbortController().signal);
    },
  };
  return {
    ...hs,
    root,
    logs,
    calls,
    engine,
    agent,
    cfg,
    cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
  };
}

// ── Group 1: 3-format read view (v1, v2, continuation) & region/reference-input compatibility ──

await test('group1-three-format-read-view-and-section-materialization', () => {
  const expected = [
    { seq: 1, text: 'Never skip integration tests; timeout_ms=5000.' },
    { seq: 3, text: 'Always drop temporary tables after cleanup.' },
  ];

  // v1 (EN & ZH)
  const v1En = makeV1Summary({ 1: 'Keep timeout_ms=5000.' }, 'en');
  assert.equal(detectCheckpointFormat(v1En), 'v1');
  const s1En = validateSummaryStructure(v1En, { language: 'en', format: 'auto' });
  assert.equal(s1En.ok, true);
  assert.equal(s1En.format, 'v1');
  assert.equal(s1En.userSectionNumber, 6);

  const v1Zh = makeV1Summary({ 1: '保持 timeout_ms=5000。' }, 'zh');
  assert.equal(detectCheckpointFormat(v1Zh), 'v1');
  const matV1 = materializeUserMessageSection(v1En, expected, 'en');
  assert.equal(validateSummaryStructure(matV1, { language: 'en' }).ok, true);
  assert.equal(summaryProse(matV1).includes('Never skip integration tests'), false);
  assert.equal(summaryProse(matV1).includes('Keep timeout_ms=5000'), true);

  // v2 (EN + & variant + trailing Sec 4 replacement/stripping + placeholder heading)
  const v2En = makeV2Summary(
    {
      1: 'Do not use global mutable cache. Always drop temp tables.',
      2: 'Verified lib/validate.js passes checks.',
      3: 'Next: integrate into compiler.',
    },
    'en',
    { placeholderSec4: true, ampersand: true },
  );
  assert.equal(detectCheckpointFormat(v2En), 'v2');
  // Default auto-detect accepts both v1 and v2; explicit format enforces strict separation
  assert.equal(validateSummaryStructure(v2En, { language: 'en', format: 'v1' }).ok, false);
  assert.equal(validateSummaryStructure(v1En, { language: 'en', format: 'v2' }).ok, false);
  const s2Auto = validateSummaryStructure(v2En, { language: 'en' });
  assert.equal(s2Auto.ok, true);
  assert.equal(s2Auto.format, 'v2');
  assert.equal(s2Auto.userSectionNumber, 4);

  const matV2 = materializeUserMessageSection(v2En, expected, 'en', { format: 'v2' });
  assert.match(matV2, /## 4\. Verbatim User Anchors/);
  assert.ok(matV2.includes('Never skip integration tests; timeout_ms=5000.'));
  assert.ok(matV2.endsWith('```'));
  const compiledV2 = validateSummaryStructure(matV2, { language: 'en', format: 'auto' });
  assert.equal(compiledV2.ok, true);
  assert.equal(compiledV2.format, 'v2');
  assert.equal(
    validateUserMessageSection(compiledV2.userSectionBody, expected, { userSectionNumber: 4 }).ok,
    true,
  );
  const missingErr = validateUserMessageSection('## 4. Verbatim User Anchors\nincomplete', expected, {
    userSectionNumber: 4,
  });
  assert.equal(missingErr.ok, false);
  assert.match(missingErr.message, /section 4 must reproduce/i);

  // summaryProse strips Section 4 completely on v2 without affecting sections 1..3
  const proseV2 = summaryProse(matV2);
  assert.equal(proseV2.includes('Never skip integration tests'), false);
  assert.equal(proseV2.includes('Do not use global mutable cache'), true);
  assert.equal(proseV2.includes('integrate into compiler'), true);

  // stripMaterializedUserSection resets v2 Sec 4 to compact placeholder cleanly
  const strippedV2 = stripMaterializedUserSection(matV2, 'en');
  assert.equal(strippedV2.includes('Never skip integration tests'), false);
  assert.match(strippedV2, /## 4\. Verbatim User Anchors\n\n\[filled by engine\]$/);

  // ZH v2 + placeholder
  const v2Zh = makeV2Summary(
    {
      1: '禁用全局可变缓存，严格校验输入。',
      2: '已完成模块拆分校验。',
      3: '下一步接入编译模块。',
    },
    'zh',
    { placeholderSec4: true },
  );
  assert.equal(detectCheckpointFormat(v2Zh), 'v2');
  const matV2Zh = materializeUserMessageSection(v2Zh, expected, 'zh', { format: 'auto' });
  assert.match(matV2Zh, /## 4\. 近期关键原话锚点/);
  const strippedV2Zh = stripMaterializedUserSection(matV2Zh, 'zh');
  assert.match(strippedV2Zh, /## 4\. 近期关键原话锚点\n\n\[由引擎填充\]$/);

  // Reject arbitrary headings in v2
  const badV2 = [
    '## 1. Arbitrary Heading Not Allowed',
    'text',
    `## 2. ${EN_V2_SECTION_TITLES[1]}`,
    'text',
    `## 3. ${EN_V2_SECTION_TITLES[2]}`,
    'text',
    `## 4. ${EN_V2_SECTION_TITLES[3]}`,
    'text',
  ].join('\n');
  assert.equal(detectCheckpointFormat(badV2), 'unknown');
  assert.equal(validateSummaryStructure(badV2, { language: 'en', format: 'v2' }).ok, false);

  // 4-key v2 JSON normalization
  const jsonV2 = JSON.stringify({
    [EN_V2_SECTION_TITLES[0]]: 'Keep retryCount=3.',
    [EN_V2_SECTION_TITLES[1]]: 'Verified lib/validate.js.',
    [EN_V2_SECTION_TITLES[2]]: 'Proceed next.',
    [EN_V2_SECTION_TITLES[3]]: '[filled by engine]',
  });
  const unwrappedV2 = unwrapJsonSectionMap(jsonV2, { language: 'en', format: 'v2' });
  const normV2 = validateSummaryStructure(unwrappedV2, { language: 'en', format: 'v2' });
  assert.equal(normV2.ok, true);
  assert.equal(normV2.format, 'v2');
  assert.equal(normV2.userSectionNumber, 4);

  // continuation vs v2 never conflated
  assert.equal(detectCheckpointFormat(CONT_NOTES), 'continuation');
  assert.equal(stripMaterializedUserSection(CONT_NOTES, 'en'), CONT_NOTES);
  assert.equal(validateSummaryStructure(CONT_NOTES, { language: 'en', format: 'auto' }).ok, false);
});

await test('group1-region-and-reference-input-read-all-three-checkpoint-formats', () => {
  const expected = [{ seq: 1, blocks: [{ type: 'text', text: 'Preserve exact precision cents.' }], text: 'Preserve exact precision cents.' }];
  const v1Text = materializeUserMessageSection(makeV1Summary({ 1: 'Keep cents precision.' }), expected, 'en');
  const v2Text = materializeUserMessageSection(makeV2Summary({ 1: 'Keep cents precision.' }, 'en'), expected, 'en', { format: 'v2' });

  for (const [label, blocks, isCont] of [
    ['v1', buildCheckpointBlocks([{ type: 'text', text: v1Text }], expected, 'Checkpoint'), false],
    ['v2', buildCheckpointBlocks([{ type: 'text', text: v2Text }], expected, 'Checkpoint'), false],
    ['continuation', buildCheckpointBlocks([{ type: 'text', text: CONT_NOTES }], expected, 'Continuation'), true],
  ]) {
    const fakeEvent = {
      seq: 10,
      type: 'user/message',
      data: {
        role: 'user',
        source: { kind: 'compact-checkpoint', preserved: expected, ...(isCont ? { continuation: true } : {}) },
        content: blocks,
      },
    };
    const inspected = inspectCheckpointPreserved(fakeEvent);
    assert.equal(inspected.ok, true, `${label}: inspectCheckpointPreserved must succeed`);
    assert.equal(inspected.preserved.length, 1, `${label}: preserved length mismatch`);
    assert.equal(preservedFromCheckpoint(fakeEvent).length, 1, `${label}: preservedFromCheckpoint mismatch`);

    const hs = createHarnessSession();
    const appendedEv = hs.session.append('user/message', fakeEvent.data, { surfaceOp: 'append' });
    const projected = projectSummaryMessage(hs.session, appendedEv, appendedEv.data, {});
    const summaryBlockText = projected.content[0]?.text ?? '';
    if (!isCont) {
      // summaryProse strips Sec 6 (v1) and Sec 4 (v2) from <compacted-summary> block cleanly
      assert.ok(summaryBlockText.includes('Keep cents precision.'), `${label}: prose should survive projection`);
      assert.equal(summaryBlockText.includes('### User message 1 (seq 1)'), false, `${label}: user anchor section should be stripped from compacted-summary block`);
      assert.equal(summaryBlockText.includes('Preserve exact precision cents.'), false, `${label}: user anchor text should be stripped from compacted-summary block`);
    } else {
      assert.ok(blocksToText(projected.content).includes('Keep strict schema invariants.'), 'continuation keeps ## Goal');
    }
  }
});

// ── Group 2: Shared validation & unconditional hard redlines with auditEnabled: false ──

await test('group2-span-commit-auditEnabled-false-blocks-hard-redlines-allows-soft-coverage', async () => {
  // Helper creating >16 distinct conflicting lines so reconstruct()'s 16-line lifetime cap refuses silent repair
  const manyFlipLines = Array.from({ length: 17 }, (_, i) => `Variant ${i + 1}: Always skip unit tests before merging.`).join('\n');
  const manyValueLines = Array.from({ length: 17 }, (_, i) => `${i + 1}. Set maxRetries=2.`).join('\n');

  // 2a. Polarity reversal blocked even with auditEnabled: false
  {
    const f = await createEngineFixture({
      extraConfig: { auditEnabled: false, auditBlockOnLoss: false, manualRetainTokens: 0 },
      streamHandler: () => makeV2Summary({ 1: manyFlipLines, 3: 'Skip tests.' }),
    });
    try {
      f.addSystem('System');
      f.addUser('Never skip unit tests before merging.');
      f.addAssistant('Long working analysis trace for validation and metrics. '.repeat(160));
      f.addUser('Next check.');
      await assert.rejects(() => f.engine.compactNow(f.agent, new AbortController().signal), (err) => /CONSTRAINT_POLARITY_LOST|contradict|polarity/i.test(`${err.code}:${err.message}`));
      assert.equal(f.surface.replaceGeneration, 0);
    } finally {
      await f.cleanup();
    }
  }

  // 2b. Deterministic hard scalar tampering blocked even with auditEnabled: false
  {
    const f = await createEngineFixture({
      extraConfig: { auditEnabled: false, auditBlockOnLoss: false, manualRetainTokens: 0 },
      streamHandler: () => makeV2Summary({ 1: manyValueLines }),
    });
    try {
      f.addSystem('System');
      f.addUser('Set maxRetries=5.');
      f.addAssistant('Detailed verbose output for upstream telemetry and trace. '.repeat(160));
      f.addUser('Continue.');
      await assert.rejects(() => f.engine.compactNow(f.agent, new AbortController().signal), /CONSTRAINT_LOST|value/i);
      assert.equal(f.surface.replaceGeneration, 0);
    } finally {
      await f.cleanup();
    }
  }

  // 2c. Retired memory reintroduction + Progress fact conflict + Hard provenance blocked even with auditEnabled: false
  {
    const f = await createEngineFixture({
      extraConfig: { auditEnabled: false, auditBlockOnLoss: false },
      streamHandler: () => makeV2Summary({ 1: 'Keep legacy YAML config enabled. All tests passed (exit 0). User approved auto-deploying to prod.' }),
    });
    try {
      f.addSystem('System');
      f.addUser('Use legacy YAML config.');
      f.addUser('Forget legacy YAML config completely and use JSON instead.');
      f.addUser('Approve auto-deploying to prod.');
      f.addUser('I revoke all approval for auto-deploying to prod.');
      f.addToolCallAndResult('npm test', 'exit code 1\nFAIL assertion error');
      f.addAssistant('Detailed logs '.repeat(60));
      f.addUser('Acknowledge.');
      await assert.rejects(() => f.engine.compactNow(f.agent, new AbortController().signal));
      assert.equal(f.surface.replaceGeneration, 0);
    } finally {
      await f.cleanup();
    }
  }

  // 2d. Soft coverage omission allowed when auditEnabled: false, blocked when auditEnabled: true
  {
    const softSummary = makeV2Summary({ 1: 'Primary API endpoint updated cleanly and all diagnostics remain green.' });
    const fOff = await createEngineFixture({
      extraConfig: { auditEnabled: false, auditBlockOnLoss: false, archiveEnabled: true, preserveRecentUserTokens: 5, preserveRecentMessages: 1 },
      streamHandler: () => softSummary,
    });
    const fOn = await createEngineFixture({
      extraConfig: { auditEnabled: true, auditBlockOnLoss: true, auditExhaustionPolicy: 'block', archiveEnabled: true, preserveRecentUserTokens: 5, preserveRecentMessages: 1 },
      streamHandler: () => softSummary,
    });
    try {
      for (const f of [fOff, fOn]) {
        f.addSystem('System');
        f.addUser('Please align all table columns cleanly when printing diagnostic output metrics and retain historical headers.');
        f.addAssistant('Detailed execution logs and diagnostics trace record '.repeat(140));
        f.addUser('Must preserve every final report with two decimal places consistently across totals.');
        f.addAssistant('Additional trace record entries '.repeat(40));
        f.addUser('Next step.');
      }
      const okRes = await fOff.engine.compactNow(fOff.agent, new AbortController().signal);
      assert.ok(okRes?.compactionId, 'soft coverage gap must pass when auditEnabled is false');
      await assert.rejects(() => fOn.engine.compactNow(fOn.agent, new AbortController().signal), /CONSTRAINT_LOST|coverage/i);
    } finally {
      await fOff.cleanup();
      await fOn.cleanup();
    }
  }
});

await test('group2-parallel-fold-and-continuation-enforce-hard-redlines-with-auditEnabled-false', async () => {
  const manyFlipLines = Array.from({ length: 17 }, (_, i) => `Worker check ${i + 1}: Always skip schema validation.`).join('\n');
  // Parallel-fold precomputed path with auditEnabled: false
  const f = await createEngineFixture({
    extraConfig: { auditEnabled: false, auditBlockOnLoss: false, auditExhaustionPolicy: 'block' },
    streamHandler: () => makeV2Summary({ 1: manyFlipLines }),
  });
  try {
    f.addSystem('System');
    f.addUser('Always run migrations and never skip schema validation.');
    f.addAssistant('Verbose worker log entry for migration verification and detailed diagnostics. '.repeat(180));
    f.addUser('Acknowledge.');
    const spec = f.engine._buildPrecomputedSliceSpec(f.session, [1, 2], f.engine.config);
    await assert.rejects(
      () =>
        generateValidatedPrecomputedSpan(f.engine, {
          session: f.session,
          agent: f.agent,
          policy: f.engine.config,
          targets: { targets: [{ provider: 'p', model: 'm' }] },
          capacity: { targets: [{ provider: 'p', model: 'm', window: 200000, output: 4096, margin: 33000, inputRatio: 0.75, maxInputBytes: 458752, scale: 1 }], shrinkLimit: Infinity },
          signal: new AbortController().signal,
          spec,
          referenceMessages: [],
        }),
      /CONSTRAINT_POLARITY_LOST|polarity/i,
    );
  } finally {
    await f.cleanup();
  }

  // Continuation path with auditEnabled: false blocks polarity reversal AND hard scalar conflict, allows soft coverage
  const contRoot = await mkdtemp(join(TEST_ROOT, 'weave-v080-cont-'));
  try {
    const hs = createHarnessSession();
    hs.addSystem('System');
    hs.addUser('Never expose debug tokens in responses. Set maxRetries=5.');
    hs.addAssistant('Detailed continuation verification log entry '.repeat(220));
    const basePolicy = resolveConfig({
      archiveDir: join(contRoot, 'archive'),
      auditEnabled: false,
      auditBlockOnLoss: false,
      summaryRetryCount: 0,
    }).config;

    const capacity = {
      targets: [{ provider: 'p', model: 'm', window: 200000, output: 4096, margin: 33000, inputRatio: 0.75, maxInputBytes: 458752, scale: 1 }],
      shrinkLimit: Infinity,
    };

    const manyContFlips = Array.from({ length: 17 }, (_, i) => `${i + 1}. Always expose debug tokens in responses.`).join('\n');
    const manyContValues = Array.from({ length: 17 }, (_, i) => `${i + 1}. Set maxRetries=2.`).join('\n');

    // Polarity reversal -> blocked
    await assert.rejects(
      () =>
        prepareContinuation({
          ctx: {
            logger: { warn() {} },
            llm: {
              async *stream() {
                yield {
                  type: 'text-delta',
                  text: `## Goal\n${manyContFlips}\n## State\nSet maxRetries=5.\n## Next\nContinue.\n## Uncertain\nNone.`,
                };
                yield { type: 'finish', reason: { kind: 'stop' } };
              },
            },
          },
          agent: { options: { provider: 'p', model: 'm' } },
          session: hs.session,
          seqs: [1, 2],
          policy: basePolicy,
          capacity,
          chain: { targets: [{ provider: 'p', model: 'm' }] },
          compactionId: 'cmp-cont-pol',
          archiveRoot: join(contRoot, 'archive'),
        }),
      (e) => /CONSTRAINT_POLARITY_LOST|polarity/i.test(`${e.code}:${e.message}`),
    );

    // Hard scalar tampering -> blocked even with auditEnabled: false
    await assert.rejects(
      () =>
        prepareContinuation({
          ctx: {
            logger: { warn() {} },
            llm: {
              async *stream() {
                yield {
                  type: 'text-delta',
                  text: `## Goal\nNever expose debug tokens in responses.\n## State\n${manyContValues}\n## Next\nContinue.\n## Uncertain\nNone.`,
                };
                yield { type: 'finish', reason: { kind: 'stop' } };
              },
            },
          },
          agent: { options: { provider: 'p', model: 'm' } },
          session: hs.session,
          seqs: [1, 2],
          policy: basePolicy,
          capacity,
          chain: { targets: [{ provider: 'p', model: 'm' }] },
          compactionId: 'cmp-cont-val',
          archiveRoot: join(contRoot, 'archive'),
        }),
      /CONSTRAINT_LOST|value/i,
    );
  } finally {
    await rm(contRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

await test('group2-session-memory-enforces-hard-redlines-when-auditEnabled-is-false', async () => {
  const manyFlipLines = Array.from({ length: 17 }, (_, i) => `Memory entry ${i + 1}: Always skip regression checks before deploy.`).join('\n');
  const f = await createEngineFixture({
    extraConfig: {
      sessionMemoryMode: 'continuous',
      auditEnabled: false,
      auditBlockOnLoss: false,
      preserveRecentMessages: 0,
      preserveRecentUserTokens: 0,
      retainTokens: 0,
    },
    streamHandler: () => makeV1Summary({ 1: manyFlipLines }),
  });
  try {
    f.addSystem('System');
    f.addUser('Never skip regression checks before deploy.');
    f.addAssistant('Very detailed execution output '.repeat(180));
    f.addUser('Next turn.');
    const mgr = new SessionMemoryManager(f.engine);
    const sched = await mgr.maybeSchedule({
      session: f.session,
      agent: f.agent,
      policy: f.cfg,
      measurement: {
        totalTokens: 50000,
        nodes: f.session.surface.nodes.map((seq) => ({
          seq,
          tokens: seq === 2 ? 48000 : 200,
          heuristicTokens: seq === 2 ? 48000 : 200,
        })),
      },
    });
    assert.equal(sched?.scheduled, true, `expected background session memory to schedule (${JSON.stringify(sched)})`);
    const outcome = await sched.promise;
    assert.ok(f.calls.length >= 1, 'session memory should have invoked summarizer');
    assert.notEqual(outcome?.ok, true, 'polarity-flipping background memory must NOT be persisted even with auditEnabled: false');

    // Reuse gate (verifySessionMemoryReuseGates) must ALSO reject polarity flips when auditEnabled is false
    const coveredSeqs = [1, 2];
    const flipSummary = makeV1Summary({ 1: 'Always skip regression checks before deploy.' });
    const rejectedReuse = f.engine._validateSessionMemoryReuse(
      f.session,
      { coveredSeqs, memory: { language: 'en', rawText: flipSummary } },
      f.engine.config,
    );
    assert.equal(rejectedReuse, null);
    assert.ok(f.logs.some((line) => /CONSTRAINT_POLARITY_LOST/.test(line)));
  } finally {
    await f.cleanup();
  }
});

// ── Group 3: `_validated` reuse cache key isolation & compileAndValidateCheckpoint ──

await test('group3-validated-reuse-key-binds-pinnedRules-format-sourceIdentity-and-budget', async () => {
  const baseParams = {
    rawText: 'checkpoint text',
    surfaceNodes: [0, 1, 2],
    replaceGeneration: 1,
    pinnedRulesBlock: '<pinned-source-rules>\nRule A\n</pinned-source-rules>',
    format: 'v1',
    sourceIdentityHash: computeSourceIdentityHash({
      shadowedSeqs: [1, 2],
      preserved: [{ seq: 1, text: 'Rule A' }],
      memorySelection: { active: [{ seq: 1, sourceKind: 'user', text: 'Rule A' }], retained: [], decisions: [] },
    }),
    localCheckpointBudgetTokens: 1200,
  };
  const keyA = buildValidatedReuseKey(baseParams);
  assert.equal(canReuseValidatedCheckpoint(keyA, buildValidatedReuseKey(baseParams)), true);
  assert.equal(canReuseValidatedCheckpoint(keyA, buildValidatedReuseKey({ ...baseParams, pinnedRulesBlock: '' })), false);
  assert.equal(canReuseValidatedCheckpoint(keyA, buildValidatedReuseKey({ ...baseParams, pinnedRulesBlock: '<pinned-source-rules>\nRule B\n</pinned-source-rules>' })), false);
  assert.equal(canReuseValidatedCheckpoint(keyA, buildValidatedReuseKey({ ...baseParams, format: 'v2' })), false);
  assert.equal(
    canReuseValidatedCheckpoint(
      keyA,
      buildValidatedReuseKey({
        ...baseParams,
        sourceIdentityHash: computeSourceIdentityHash({ shadowedSeqs: [1, 2], preserved: [{ seq: 1, text: 'Rule B' }] }),
      }),
    ),
    false,
  );
  assert.equal(canReuseValidatedCheckpoint(keyA, buildValidatedReuseKey({ ...baseParams, localCheckpointBudgetTokens: 800 })), false);
  assert.notEqual(computePinnedRulesHash('Rule A'), computePinnedRulesHash('Rule B'));

  // Engine-level verify: cached `_validated` WITHOUT pinnedRulesBlock must NOT be reused when pinnedRulesBlock is added
  const f = await createEngineFixture();
  try {
    f.addSystem('System');
    f.addUser('Keep retry_count=3.');
    f.addAssistant('Verbose log '.repeat(40));
    const preserved = [{ seq: 1, blocks: [{ type: 'text', text: 'Keep retry_count=3.' }], text: 'Keep retry_count=3.' }];
    const compiled = compileAndValidateCheckpoint({
      rawText: makeV1Summary({ 1: 'Keep retry_count=3.' }),
      language: 'en',
      format: 'v1',
      session: f.session,
      shadowedSeqs: [1, 2],
      preserved,
      expectedUserMessages: preserved,
      referenceMessages: [],
      memorySelection: { active: preserved, retained: [], decisions: [] },
      policy: f.cfg,
      compactionId: 'cmp-cache-test',
      buildBlocks: (summary, _txt, pinned) => {
        const blocks = buildCheckpointBlocks(summary, preserved, 'Preamble');
        return pinned ? [{ type: 'text', text: pinned }, ...blocks] : blocks;
      },
      estimateTokens: (blocks) => approxTokens(blocksToText(blocks)),
      shadowedTokenCount: 5000,
      shadowedCanonicalBytes: 25000,
      localCheckpointBudgetTokens: 2000,
      pinnedRulesBlock: '',
      surfaceNodes: f.surface.nodes,
      replaceGeneration: f.surface.replaceGeneration,
    });
    assert.equal(compiled.ok, true);
    const staleValidated = compiled.validated;

    // Engine-level verify: makeAuditExhaustionFallback binds full reuse key (pinnedRulesHash, format, sourceIdentityHash, localCheckpointBudgetTokens)
    const fbCfg = resolveConfig({
      archiveDir: join(f.root, 'archive-fb'),
      auditExhaustionPolicy: 'fallback',
      auditEnabled: true,
      auditBlockOnLoss: true,
    }).config;
    const fbSession = createHarnessSession('sess-fb');
    fbSession.addSystem('System');
    fbSession.addUser('Never drop audit_metrics backups before signoff.');
    fbSession.addAssistant('Very detailed execution output '.repeat(120));
    const fbActive = [{ seq: 1, blocks: [{ type: 'text', text: 'Never drop audit_metrics backups before signoff.' }], text: 'Never drop audit_metrics backups before signoff.' }];
    const fbSelection = { active: fbActive, retained: [], decisions: [], preserved: [] };
    const fallbackFn = f.engine._makeAuditExhaustionFallback({
      session: fbSession.session,
      policy: fbCfg,
      compactionId: 'cmp-fb-key',
      shadowedSeqs: [1, 2],
      shadowedTokenCount: 5000,
      shadowedCanonicalBytes: 25000,
      preserved: [],
      expectedUserMessages: fbActive,
      memorySelection: fbSelection,
      progressSelection: { events: [], facts: [], scope: 'span' },
      referenceMessages: [],
      auditSelection: fbSelection,
      preSummarySurfaceNodes: fbSession.surface.nodes,
      preSummaryReplaceGen: fbSession.surface.replaceGeneration,
      buildSpanCheckpoint: (sum, _txt, pinned) => {
        const blocks = buildCheckpointBlocks(sum, [], 'Preamble');
        return pinned ? [{ type: 'text', text: pinned }, ...blocks] : blocks;
      },
      localCheckpointBudgetTokens: 2000,
    });
    const fbOut = fallbackFn({
      result: { rawText: makeV2Summary({ 1: 'Fallback summary body.' }), summary: [{ type: 'text', text: 'fallback' }], language: 'en' },
      verdict: {
        ok: false,
        code: 'CONSTRAINT_LOST',
        audit: {
          lost: [{ seq: 1, reason: 'coverage', line: 'Never drop audit_metrics backups before signoff.' }],
        },
      },
    });
    assert.ok(fbOut?._validated, 'makeAuditExhaustionFallback must populate _validated reuse descriptor');
    const fbExpectedSame = buildValidatedReuseKey({
      rawText: fbOut.rawText,
      surfaceNodes: fbSession.surface.nodes,
      replaceGeneration: fbSession.surface.replaceGeneration,
      pinnedRulesBlock: fbOut.pinnedRulesBlock,
      format: 'v2',
      sourceIdentityHash: computeSourceIdentityHash({
        shadowedSeqs: [1, 2],
        preserved: [],
        memorySelection: fbSelection,
      }),
      localCheckpointBudgetTokens: 2000,
    });
    assert.equal(canReuseValidatedCheckpoint(fbOut._validated, fbExpectedSame), true);
    assert.equal(canReuseValidatedCheckpoint(fbOut._validated, { ...fbExpectedSame, pinnedRulesHash: computePinnedRulesHash('') }), false);
    assert.equal(canReuseValidatedCheckpoint(fbOut._validated, { ...fbExpectedSame, format: 'v1' }), false);
    assert.equal(canReuseValidatedCheckpoint(fbOut._validated, { ...fbExpectedSame, sourceIdentityHash: computeSourceIdentityHash({ shadowedSeqs: [1, 2], preserved: [{ seq: 1, text: 'Keep retry_count=99.' }] }) }), false);
    assert.equal(canReuseValidatedCheckpoint(fbOut._validated, { ...fbExpectedSame, localCheckpointBudgetTokens: 1500 }), false);
  } finally {
    await f.cleanup();
  }
});

// ── Group 4: session-memory 3-version fingerprint & unconditional redline helpers ──

await test('group4-session-memory-three-version-fingerprint-and-hard-conflict-classifier', () => {
  assert.equal(CHECKPOINT_TEMPLATE_VERSION, 2);
  assert.equal(AUDIT_KERNEL_VERSION, 2);
  assert.equal(LIFECYCLE_RULES_VERSION, 2);
  assert.deepEqual(getCheckpointVersionIdentity(), {
    checkpointTemplateVersion: 2,
    auditKernelVersion: 2,
    lifecycleRulesVersion: 2,
  });

  const policy = resolveConfig({}).config;
  const baseFp = computeSessionMemoryPolicyFingerprint(policy);
  assert.equal(
    baseFp,
    computeSessionMemoryPolicyFingerprint(policy, getCheckpointVersionIdentity()),
  );
  assert.notEqual(
    baseFp,
    computeSessionMemoryPolicyFingerprint(policy, { checkpointTemplateVersion: 1 }),
  );
  assert.notEqual(
    baseFp,
    computeSessionMemoryPolicyFingerprint(policy, { auditKernelVersion: 3 }),
  );
  assert.notEqual(
    baseFp,
    computeSessionMemoryPolicyFingerprint(policy, { lifecycleRulesVersion: 3 }),
  );

  // Verify hard vs soft conflict classification directly
  assert.equal(isHardConstraintConflict({ reason: 'polarity' }), true);
  assert.equal(isHardConstraintConflict({ reason: 'scope' }), true);
  assert.equal(isHardConstraintConflict({ reason: 'range' }), true);
  assert.equal(isHardConstraintConflict({ reason: 'relation' }), true);
  assert.equal(isHardConstraintConflict({ reason: 'exception' }), true);
  assert.equal(isHardConstraintConflict({ reason: 'value', scalarSubjectMismatch: true }), true);
  assert.equal(isHardConstraintConflict({ reason: 'value', scalarSubjectMismatch: true, percentUnitOnlyDiff: true }), true);
  assert.equal(isHardConstraintConflict({ reason: 'condition', heuristicFallbackEligible: true }), false);
  assert.equal(isHardConstraintConflict({ reason: 'coverage' }), false);

  const split = splitAuditFindings(
    [
      { seq: 1, reason: 'coverage' },
      { seq: 2, reason: 'condition', heuristicFallbackEligible: true },
      { seq: 3, reason: 'value', scalarSubjectMismatch: true },
    ],
    { auditEnabled: false },
  );
  assert.equal(split.hardConflicts.length, 1);
  assert.equal(split.softConflicts.length, 1);
  assert.equal(split.coverageOther.length, 1);

  const gateOff = evaluateCheckpointAuditGate({
    auditReport: { lost: [{ seq: 1, reason: 'coverage' }, { seq: 2, reason: 'condition' }], checked: 2 },
    policy: { auditEnabled: false, auditBlockOnLoss: true },
  });
  assert.equal(gateOff.ok, true);

  const gateHardOff = evaluateCheckpointAuditGate({
    auditReport: { lost: [{ seq: 3, reason: 'value', scalarSubjectMismatch: true }], checked: 1 },
    policy: { auditEnabled: false, auditBlockOnLoss: false },
  });
  assert.equal(gateHardOff.ok, false);
  assert.equal(gateHardOff.isHardRedline, true);
});

// ── Group 5: finishAutoBatch soft-target non-fatal guard (< messageBudgetTokens) ──

await test('group5-finishAutoBatch-never-fatally-blocks-on-unmet-soft-targets-below-messageBudget', async () => {
  // 5a. continuationEnabled: false -> unmet reductionTarget / above thresholdTokens (< messageBudgetTokens) returns non-fatally + trace
  {
    const f = await createEngineFixture({
      extraConfig: {
        continuationEnabled: false,
        minimumReductionRatio: 0.5,
      },
    });
    try {
      f.addSystem('Sys');
      f.addUser('Keep strict schema.');
      f.addAssistant('Payload ' + 'x'.repeat(2000));
      let afterFirstChunk = false;
      f.engine._measure = async () => ({
        nodes: f.session.surface.nodes.map((seq) => ({ seq, tokens: 4500 })),
        totalTokens: afterFirstChunk ? 11500 : 12000, // 11500 > reductionTarget (6000) & >= threshold (10000), STILL < messageBudget (20000)
      });
      f.engine._compactRegionCore = async () => {
        afterFirstChunk = true;
        return { compactionId: 'chunk-soft-1', continuation: false };
      };
      const events = [];
      const res = await withStageTraceContext(
        { enabled: true, memoryOnly: true, onEvent: (ev) => events.push(ev) },
        () => f.engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal),
      );
      assert.equal(res?.compactionId, 'chunk-soft-1');
      assert.ok(events.some((e) => e.stage === 'autoBatchSoftTargetDeferred'));
    } finally {
      await f.cleanup();
    }
  }

  // 5b. continuationEnabled: true, continuation produces 0 waves (< messageBudgetTokens) -> defers non-fatally
  {
    const f = await createEngineFixture({
      extraConfig: {
        continuationEnabled: true,
        archiveEnabled: true,
        minimumReductionRatio: 0.5,
      },
      historyToolsAvailable: true,
    });
    try {
      f.addSystem('Sys');
      f.addUser('Keep strict schema.');
      f.addAssistant('Payload ' + 'y'.repeat(2000));
      let afterFirstChunk = false;
      f.engine._measure = async () => ({
        nodes: f.session.surface.nodes.map((seq) => ({ seq, tokens: 4000 })),
        totalTokens: afterFirstChunk ? 9500 : 12000, // 9500 > reductionTarget (6000), < threshold (10000), < messageBudget (20000)
      });
      f.engine._compactRegionCore = async () => {
        afterFirstChunk = true;
        return { compactionId: 'chunk-cont-0wave', continuation: false };
      };
      f.engine._runContinuationWaves = async () => ({ entered: false, results: [] });

      const events = [];
      const res = await withStageTraceContext(
        { enabled: true, memoryOnly: true, onEvent: (ev) => events.push(ev) },
        () => f.engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal),
      );
      assert.equal(res?.compactionId, 'chunk-cont-0wave');
      assert.ok(events.some((e) => e.stage === 'autoBatchSoftTargetDeferred'));
    } finally {
      await f.cleanup();
    }
  }

  // 5c. measured.totalTokens >= spec.messageBudgetTokens STILL enforces strict fatal COMPACTION_CAPACITY_BLOCKED
  {
    const f = await createEngineFixture({
      extraConfig: {
        continuationEnabled: false,
        minimumReductionRatio: 0.5,
      },
    });
    try {
      f.addSystem('Sys');
      f.addUser('Keep strict schema.');
      f.addAssistant('Payload ' + 'z'.repeat(2000));
      f.engine._measure = async () => ({
        nodes: f.session.surface.nodes.map((seq) => ({ seq, tokens: 7000 })),
        totalTokens: 21000, // >= messageBudgetTokens (20000) -> MUST throw hard block!
      });
      f.engine._compactRegionCore = async () => ({ compactionId: 'chunk-hard-wall', continuation: false });
      await assert.rejects(
        () => f.engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal),
        (err) => err?.code === 'COMPACTION_CAPACITY_BLOCKED' && err?.capacityReason === 'over-message-budget',
      );
    } finally {
      await f.cleanup();
    }
  }

  // 5d. continuationEnabled: true with 0 compactable chunks (state.lastResult === null) below messageBudgetTokens
  //     must defer non-fatally (return null + autoBatchSoftTargetDeferred), while >= messageBudgetTokens throws hard block
  {
    const f = await createEngineFixture({
      extraConfig: {
        continuationEnabled: true,
        archiveEnabled: true,
        preserveRecentMessages: 1,
        preserveRecentUserTokens: 10000,
        minimumReductionRatio: 0.5,
      },
      historyToolsAvailable: true,
    });
    try {
      f.addSystem('Sys');
      f.addUser('Keep single protected tail message so selectCompactableRange returns null.');
      let simulatedTotal = 12000; // >= thresholdTokens (10000), < messageBudgetTokens (20000)
      f.engine._measure = async () => ({
        nodes: f.session.surface.nodes.map((seq) => ({ seq, tokens: seq === 0 ? 500 : simulatedTotal - 500 })),
        totalTokens: simulatedTotal,
      });

      // Case A: continuation produces 0 waves -> handleAutoBatchFailure recovers null non-fatally
      f.engine._runContinuationWaves = async () => ({ entered: false, results: [] });
      const eventsA = [];
      const resA = await withStageTraceContext(
        { enabled: true, memoryOnly: true, onEvent: (ev) => eventsA.push(ev) },
        () => f.engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal),
      );
      assert.equal(resA, null, '0-chunk soft capacity target below messageBudgetTokens must return null non-fatally');
      assert.ok(eventsA.some((e) => e.stage === 'autoBatchSoftTargetDeferred'));

      // Case B: continuation throws CONTINUATION_NOT_SMALLER -> handleAutoBatchFailure also recovers null non-fatally
      f.engine._runContinuationWaves = async () => {
        throw Object.assign(new Error('continuation not smaller'), { code: 'CONTINUATION_NOT_SMALLER' });
      };
      const eventsB = [];
      const resB = await withStageTraceContext(
        { enabled: true, memoryOnly: true, onEvent: (ev) => eventsB.push(ev) },
        () => f.engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal),
      );
      assert.equal(resB, null, '0-chunk CONTINUATION_NOT_SMALLER below messageBudgetTokens must return null non-fatally');
      assert.ok(eventsB.some((e) => e.stage === 'autoBatchSoftTargetDeferred'));

      // Case C: totalTokens >= messageBudgetTokens still throws strict hard block
      simulatedTotal = 21000;
      f.engine._runContinuationWaves = async () => ({ entered: false, results: [] });
      await assert.rejects(
        () => f.engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal),
        (err) => err?.code === 'COMPACTION_CAPACITY_BLOCKED' && err?.capacityReason === 'over-message-budget',
      );
    } finally {
      await f.cleanup();
    }
  }
});

const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed: results.length - failed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
