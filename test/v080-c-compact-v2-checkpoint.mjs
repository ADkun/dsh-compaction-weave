import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CHECKPOINT_TEMPLATE_VERSION,
  compileAndValidateCheckpoint,
  getCheckpointVersionIdentity,
} from '../lib/checkpoint-compile.js';
import {
  DEFAULT_CONFIG,
  DEFAULT_MAX_SINGLE_QUOTE_BYTES,
  DEFAULT_PRESERVE_RECENT_MAX_BYTES,
  resolveCompactSpec,
  resolveConfig,
  resolveEffectivePreserveUserTokens,
  resolveMaxSingleQuoteTokens,
  resolvePreserveQuoteByteLimits,
} from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { boundMemoryQuotes, selectMemoryMessages } from '../lib/memory-policy.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import {
  INTERMEDIATE_SUMMARY_TARGET_CHARS,
  SUMMARY_TARGET_CHARS,
  buildCompactionInstruction,
} from '../lib/prompt.js';
import { reconstructDisputedLines } from '../lib/reconstruct.js';
import {
  buildCheckpointBlocks,
  collectRecentUserMessages,
  preservedForSource,
  renderArchivePointer,
  selectSessionMemory,
} from '../lib/region.js';
import {
  SessionMemoryStore,
  computeSessionMemoryPolicyFingerprint,
  computeSessionMemorySourceHash,
  readValidSessionMemory,
} from '../lib/session-memory.js';
import {
  EN_V2_SECTION_TITLES,
  ZH_V2_SECTION_TITLES,
  detectCheckpointFormat,
  materializeUserMessageSection,
  stripMaterializedUserSection,
  validateSummaryStructure,
  validateUserMessageSection,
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
  const fallback = language === 'zh' ? '历史背景已记录。' : 'Historical background recorded.';
  return headings
    .map((h, i) => `${h}\n${i === 5 ? placeholder : (sections[i + 1] ?? fallback)}`)
    .join('\n\n');
}

function makeV2Summary(sections = {}, language = 'en') {
  const titles = language === 'zh' ? ZH_V2_SECTION_TITLES : EN_V2_SECTION_TITLES;
  const placeholder = language === 'zh' ? '[由引擎填充]' : '[filled by engine]';
  const fallback = language === 'zh' ? '已记录当前进展与事实。' : 'Recorded current facts and state.';
  return titles
    .map((t, i) => `## ${i + 1}. ${t}\n${i === 3 ? (sections[4] ?? placeholder) : (sections[i + 1] ?? fallback)}`)
    .join('\n\n');
}

async function createHarness({ extraConfig = {}, windowTokens = 160000, streamHandler = null } = {}) {
  const root = await mkdtemp(join(TEST_BASE, 'weave-v080-c-'));
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const calls = [];
  const session = {
    id: `sess-${randomUUID()}`,
    header: { version: 4, id: 'hdr', createdAt: Date.now(), isSeeded: false },
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    toolHistory: () => [],
    deriveEventMessage(event) {
      if (!event) return undefined;
      if (event.type === 'system/message') return event.data?.message;
      if (event.type === 'assistant/message') return event.data?.message;
      if (event.type === 'user/message') return event.data;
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
      const event = {
        seq: events.length,
        time: Date.now(),
        type,
        data,
        ...(Array.isArray(options.sourceEventSeqs) ? { sourceEventSeqs: [...options.sourceEventSeqs] } : {}),
      };
      events.push(event);
      if (options.surfaceOp?.op === 'replace') {
        const startIdx = surface.nodes.indexOf(options.surfaceOp.startSeq);
        const endIdx = surface.nodes.indexOf(options.surfaceOp.endSeq);
        assert.ok(startIdx >= 0 && endIdx >= startIdx, 'invalid surfaceOp replace');
        surface.nodes.splice(startIdx, endIdx - startIdx + 1, event.seq);
        surface.replaceGeneration += 1;
      } else if (options.surfaceOp === 'append') {
        surface.nodes.push(event.seq);
        surface.contentGeneration += 1;
      }
      return event;
    },
  };

  const measure = () => {
    const nodes = surface.nodes.map((seq) => ({
      seq,
      tokens: approxTokens(blocksToText(session.deriveEventMessage(events[seq])?.content)),
    }));
    return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
  };

  const engine = new WeaveCompactionEngine(
    {
      on() {},
      logger: { info() {}, warn() {}, error() {} },
      sessions: { async flush() {} },
      tokenMeter: { measure },
      llm: {
        resolveModelInfo: async () => ({ contextWindow: windowTokens, defaultMaxTokens: 8192 }),
        async *stream(opts) {
          calls.push(opts);
          const outText =
            typeof streamHandler === 'function'
              ? await streamHandler(opts, calls.length)
              : makeV2Summary({}, 'en');
          yield { type: 'text-delta', text: outText };
          yield { type: 'usage', usage: { inputTokens: 900, outputTokens: 220, totalTokens: 1120 } };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    },
    resolveConfig({
      archiveDir: join(root, 'archive'),
      retainTokens: 256,
      summaryRetryCount: 1,
      auditExhaustionPolicy: 'block',
      ...extraConfig,
    }).config,
  );
  engine.historyToolsAvailable = true;

  const addSystem = (text) =>
    session.append(
      'system/message',
      { message: { id: randomUUID(), role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } } },
      { surfaceOp: 'append' },
    );
  const addUser = (text, kind = 'user', extra = {}) =>
    session.append(
      'user/message',
      { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind }, ...extra },
      { surfaceOp: 'append' },
    );
  const addAssistant = (text) =>
    session.append(
      'assistant/message',
      { message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'p', model: 'm' } } },
      { surfaceOp: 'append' },
    );

  const agent = {
    session,
    options: { provider: 'p', model: 'm', maxTokens: 8192 },
    runMaintenance: async (fn) => fn(new AbortController().signal),
  };

  const cleanup = async () => rm(root, { recursive: true, force: true });
  return { root, session, events, surface, calls, engine, agent, addSystem, addUser, addAssistant, measure, cleanup };
}

// ── Group 1: v2 defaults, EN/ZH strict 4-section writes & Section 4 caps ─────

await test('group1-v2-contracts-and-en-zh-compact-section4-quotas', async () => {
  assert.equal(CHECKPOINT_TEMPLATE_VERSION, 2);
  assert.deepEqual(getCheckpointVersionIdentity(), {
    checkpointTemplateVersion: 2,
    auditKernelVersion: 2,
    lifecycleRulesVersion: 2,
  });
  assert.equal(SUMMARY_TARGET_CHARS, 2000);
  assert.equal(INTERMEDIATE_SUMMARY_TARGET_CHARS, 1400);
  assert.equal(DEFAULT_CONFIG.preserveRecentMessages, 4);
  assert.equal(DEFAULT_CONFIG.preserveRecentUserTokens, 600);
  assert.equal(DEFAULT_PRESERVE_RECENT_MAX_BYTES, 4096);
  assert.equal(DEFAULT_MAX_SINGLE_QUOTE_BYTES, 1536);

  const enInstr = buildCompactionInstruction('en');
  const zhInstr = buildCompactionInstruction('zh');
  for (let i = 0; i < 4; i += 1) {
    assert.ok(enInstr.includes(`## ${i + 1}. ${EN_V2_SECTION_TITLES[i]}`));
    assert.ok(zhInstr.includes(`## ${i + 1}. ${ZH_V2_SECTION_TITLES[i]}`));
  }
  assert.equal(enInstr.includes('## 5.'), false);
  assert.equal(zhInstr.includes('## 5.'), false);
  assert.ok(zhInstr.includes('不要用生成额度抄写原话'));

  for (const lang of ['en', 'zh']) {
    const h = await createHarness({
      streamHandler: () =>
        makeV2Summary(
          {
            1: lang === 'zh' ? '1. 必须启用 WAL 持久化；禁用生产删库；超时保持 15s。' : '1. Must enable WAL durability; never delete production DB; keep 15s timeout.',
            2: lang === 'zh' ? '已完成 v2 模块重构与单元测试验证。' : 'Completed v2 refactor and unit verification.',
            3: lang === 'zh' ? '下一步：继续跑回归测试并收尾。' : 'Next: run remaining regression checks.',
          },
          lang,
        ),
    });
    try {
      h.addSystem(lang === 'zh' ? '系统指令' : 'System instruction');
      for (let i = 1; i <= 8; i += 1) {
        if (i === 5) {
          // Oversized single message (>256 tok & >1536 B) must be skipped by Section 4 display
          const bigNote = (lang === 'zh' ? `第${i}条超长规范内容需要截断排查细节。` : `Turn ${i} oversized specification payload detail block. `).repeat(42);
          h.addUser(bigNote);
        } else {
          h.addUser(lang === 'zh' ? `用户第 ${i} 条简短要求：保持接口兼容-${i}。` : `Short user requirement ${i}: keep API contract-${i} intact.`);
        }
        h.addAssistant((lang === 'zh' ? `第 ${i} 轮执行日志与分析详情输出。` : `Turn ${i} verbose diagnostic execution output log entry. `).repeat(70));
      }
      await h.engine.compactNow(h.agent, new AbortController().signal);
      const cpEvent = h.surface.nodes
        .map((seq) => h.session.eventAt(seq))
        .find((e) => e?.data?.source?.kind === 'compact-checkpoint');
      assert.ok(cpEvent, `${lang}: checkpoint event must exist`);
      const cpText = blocksToText(h.session.deriveEventMessage(cpEvent).content);
      assert.equal(detectCheckpointFormat(cpText), 'v2');

      const struct = validateSummaryStructure(cpText, { language: lang, format: 'v2' });
      assert.equal(struct.ok, true, `${lang}: must satisfy strict v2 structure`);
      assert.equal(struct.userSectionNumber, 4);

      const kept = cpEvent.data.source.preserved;
      assert.ok(kept.length >= 1 && kept.length <= 4, `${lang}: Section 4 count must be <= 4, got ${kept.length}`);
      let totalBytes = 0;
      let totalTok = 0;
      for (const item of kept) {
        const itemText = item.text ?? blocksToText(item.blocks);
        const bytes = Buffer.byteLength(itemText, 'utf8');
        const tok = approxTokens(itemText);
        totalBytes += bytes;
        totalTok += tok;
        assert.ok(bytes <= DEFAULT_MAX_SINGLE_QUOTE_BYTES, `${lang}: item bytes ${bytes} > 1536`);
        assert.ok(tok <= 256, `${lang}: item tokens ${tok} > 256`);
        assert.ok(cpText.includes(itemText), `${lang}: kept item must remain whole and verbatim`);
      }
      assert.ok(totalBytes <= DEFAULT_PRESERVE_RECENT_MAX_BYTES);
      assert.ok(totalTok <= 600);
      assert.ok(approxTokens(cpText) < 2400, `${lang}: checkpoint tokens (${approxTokens(cpText)}) should stay compact (<2400)`);
      // Verify oversized turn 5 was not truncated into Section 4
      assert.equal(kept.some((m) => approxTokens(m.text ?? blocksToText(m.blocks)) > 256), false);

      // Token reduction vs comparable v1 scaffold
      const cpSummaryInner = cpText.split('<compacted-summary>\n')[1]?.split('\n</compacted-summary>')[0] ?? cpText;
      const v1Sample = materializeUserMessageSection(
        makeV1Summary({ 1: 'Historical goal', 9: 'Next step' }, lang),
        kept.map((m) => ({ seq: m.seq, text: m.text ?? blocksToText(m.blocks) })),
        lang,
      );
      assert.ok(approxTokens(stripMaterializedUserSection(cpSummaryInner, lang)) < approxTokens(stripMaterializedUserSection(v1Sample, lang)));
    } finally {
      await h.cleanup();
    }
  }
});

// ── Group 2: Write-path rejects 9-section v1 & reconstructs v2 disputes ───────

await test('group2-write-path-rejects-v1-and-reconstructs-v2', async () => {
  const v1Text = makeV1Summary({ 1: 'Keep WAL enabled.' }, 'en');
  const strictV2 = validateSummaryStructure(v1Text, { language: 'en', format: 'v2' });
  assert.equal(strictV2.ok, false);
  assert.equal(strictV2.code, 'SUMMARY_STRUCTURE_INVALID');

  const autoCompat = validateSummaryStructure(v1Text, { language: 'en', format: 'auto' });
  assert.equal(autoCompat.ok, true);
  assert.equal(autoCompat.format, 'v1');

  const h = await createHarness({
    extraConfig: { summaryRetryCount: 0 },
    streamHandler: () => v1Text,
  });
  try {
    h.addSystem('System');
    h.addUser('Never drop production tables.');
    h.addAssistant('Verbose log trace '.repeat(120));
    h.addUser('Proceed with verification.');
    h.addAssistant('More verbose trace '.repeat(120));
    await assert.rejects(
      () => h.engine.compactNow(h.agent, new AbortController().signal),
      /SUMMARY_STRUCTURE_INVALID|target/i,
      'write path must reject 9-section v1 LLM output under v2 contract',
    );
  } finally {
    await h.cleanup();
  }

  for (const lang of ['en', 'zh']) {
    const disputed =
      lang === 'zh'
        ? makeV2Summary({ 1: '可以随便删除生产日志。' }, 'zh')
        : makeV2Summary({ 1: 'Delete production logs freely.' }, 'en');
    const sourceRule = lang === 'zh' ? '绝不要删除生产日志。' : 'Never delete production logs.';
    const audit = {
      lost: [
        {
          seq: 1,
          reason: 'polarity',
          line: sourceRule,
          candidate: lang === 'zh' ? '可以随便删除生产日志。' : 'Delete production logs freely.',
        },
      ],
    };
    const rebuilt = reconstructDisputedLines({
      text: disputed,
      userMessages: [{ seq: 1, text: sourceRule }],
      audit,
      language: lang,
      format: 'v2',
    });
    assert.ok(rebuilt?.text, `${lang}: reconstructDisputedLines must repair v2 summary`);
    assert.ok(rebuilt.text.includes(`> ${sourceRule}`));
    assert.equal(validateSummaryStructure(rebuilt.text, { language: lang, format: 'v2' }).ok, true);
  }
});

// ── Group 3: Source ledger vs Section 4 display decoupling ───────────────────

await test('group3-source-ledger-decoupled-from-section4-display-quotas', async () => {
  const h = await createHarness({
    streamHandler: () =>
      makeV2Summary(
        {
          // Deliberately OMIT early constraint seq=1 ("Never expose raw credentials") -> audit must catch it!
          1: 'Keep API timeout at 10s.',
          2: 'State verified.',
          3: 'Continue.',
        },
        'en',
      ),
  });
  try {
    h.addSystem('System');
    h.addUser('Never expose raw credentials in logs.');
    h.addAssistant('Initial trace '.repeat(80));
    for (let i = 2; i <= 10; i += 1) {
      h.addUser(`Constraint ${i}: require deterministic JSON schema version ${i}.`);
      h.addAssistant(`Trace ${i} `.repeat(70));
    }

    const spanSeqs = h.surface.nodes.slice(1, -2);
    const fullCollected = collectRecentUserMessages(h.session, spanSeqs, {
      maxMessages: Infinity,
      maxTokens: Infinity,
      approxTokens,
    });
    assert.ok(fullCollected.length >= 8, `lossless collectRecentUserMessages must retain full user ledger, got ${fullCollected.length}`);
    assert.equal(fullCollected.some((m) => m.text.includes('Never expose raw credentials')), true);

    const sel = selectSessionMemory(h.session, spanSeqs, {
      maxMessages: 4,
      maxTokens: 600,
      maxBytes: 4096,
      maxSingleQuoteTokens: 256,
      maxSingleQuoteBytes: 1536,
      approxTokens,
    });
    assert.ok(sel.preserved.length <= 4, 'Section 4 display capped at 4');
    assert.ok(sel.active.length >= 8, 'active ledger stays lossless for audit & memorySources');

    // Engine compaction must block when evicted rule seq=1 is flipped or omitted in Sections 1-3 despite <=4 Sec4 display
    const hFlip = await createHarness({
      extraConfig: { summaryRetryCount: 0, auditExhaustionPolicy: 'block' },
      streamHandler: () =>
        makeV2Summary(
          {
            1: Array.from({ length: 17 }, (_, i) => `${i + 1}. Expose raw credentials in logs.`).join('\n'),
          },
          'en',
        ),
    });
    try {
      hFlip.addSystem('System');
      hFlip.addUser('Never expose raw credentials in logs.');
      hFlip.addAssistant('Log '.repeat(120));
      for (let i = 2; i <= 6; i += 1) {
        hFlip.addUser(`Turn ${i}: continue validation check ${i}.`);
        hFlip.addAssistant('Work '.repeat(120));
      }
      await assert.rejects(
        () => hFlip.engine.compactNow(hFlip.agent, new AbortController().signal),
        /CONSTRAINT_POLARITY_LOST|CONSTRAINT_LOST|audit/i,
      );
    } finally {
      await hFlip.cleanup();
    }
  } finally {
    await h.cleanup();
  }
});

// ── Group 4: Dual-format migration (v1 checkpoint + v1 disk cache) ───────────

await test('group4-v1-checkpoint-and-stale-v1-session-memory-seamless-migration', async () => {
  const h = await createHarness({
    streamHandler: () =>
      makeV2Summary(
        {
          1: 'Never disable strict TLS checks.',
          2: 'Migrated prior v1 checkpoint cleanly into v2.',
          3: 'Proceed with release packaging.',
        },
        'en',
      ),
  });
  try {
    h.addSystem('System');
    const origRule = h.addUser('Never disable strict TLS checks.');
    const origAsst = h.addAssistant('Initial legacy span analysis. '.repeat(60));
    const legacyPreserved = [{ seq: origRule.seq, blocks: [{ type: 'text', text: 'Never disable strict TLS checks.' }], text: 'Never disable strict TLS checks.' }];
    const legacyV1Text = materializeUserMessageSection(
      makeV1Summary({ 1: 'Never disable strict TLS checks.', 9: 'Verify TLS.' }, 'en'),
      legacyPreserved,
      'en',
    );
    h.session.append(
      'user/message',
      {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: legacyV1Text }],
        source: {
          kind: 'compact-checkpoint',
          preserved: preservedForSource(legacyPreserved),
        },
      },
      { surfaceOp: { op: 'replace', startSeq: origRule.seq, endSeq: origAsst.seq } },
    );
    for (let i = 0; i < 4; i += 1) {
      h.addUser(`Post-upgrade turn ${i}: keep metrics exact.`);
      h.addAssistant('Post-upgrade diagnostic output. '.repeat(90));
    }

    const res = await h.engine.compactNow(h.agent, new AbortController().signal);
    assert.ok(res?.compactionId, 'upgrading from v1 checkpoint to v2 must succeed cleanly');
    const newCp = h.surface.nodes
      .map((s) => h.session.eventAt(s))
      .find((e) => e?.data?.source?.kind === 'compact-checkpoint');
    assert.ok(newCp);
    const newText = blocksToText(h.session.deriveEventMessage(newCp).content);
    assert.equal(detectCheckpointFormat(newText), 'v2');
    assert.equal(
      newCp.data.source.memorySources?.some((m) => m?.seq === origRule.seq) ?? false,
      true,
      'prior v1 checkpoint user rule seq must stay in upgraded memorySources ledger',
    );
    const upgradedLedger = collectRecentUserMessages(h.session, [newCp.seq], {
      maxMessages: Infinity,
      maxTokens: Infinity,
      approxTokens,
    });
    assert.equal(
      upgradedLedger.some((m) => m.text.includes('Never disable strict TLS checks.')),
      true,
      'upgraded v2 checkpoint retains lossless access to prior v1 constraint in source ledger',
    );

    // Stale v1 SessionMemoryStore cache stamped with checkpointTemplateVersion: 1 must miss safely without losing billing state
    const store = new SessionMemoryStore(join(h.root, 'sm-migrate'));
    const policy = resolveConfig({}).config;
    const fpV1 = computeSessionMemoryPolicyFingerprint(policy, { checkpointTemplateVersion: 1 });
    const fpV2 = computeSessionMemoryPolicyFingerprint(policy);
    assert.notEqual(fpV1, fpV2);
    const seqs = h.surface.nodes.filter((s) => s > 0);
    store.saveMemory('migrated-sess', {
      sourceHash: computeSessionMemorySourceHash(h.session, seqs),
      policyFingerprint: fpV1,
      coveredSeqs: seqs,
      coveredThroughSeq: seqs[seqs.length - 1] ?? 0,
      range: { start: seqs[0] ?? 1, end: seqs[seqs.length - 1] ?? 1 },
      rawText: makeV1Summary({ 1: 'Old v1 cached summary' }, 'en'),
      language: 'en',
      updatedAt: new Date().toISOString(),
    });
    const fakeSess = { ...h.session, id: 'migrated-sess' };
    const cached = readValidSessionMemory(store, fakeSess, seqs, policy);
    assert.equal(cached, null, 'stale v1 disk session-memory must cleanly miss under v2 policy fingerprint');
  } finally {
    await h.cleanup();
  }
});

// ── Group 5: Empty annex omission, minimal locator, and user overrides ───────

await test('group5-empty-annex-omission-minimal-locator-and-explicit-overrides', async () => {
  const blocks = buildCheckpointBlocks(
    [{ type: 'text', text: makeV2Summary({}, 'en') }],
    [],
    '',
    { progressFacts: [], workReport: null, archive: { compactionId: 'cmp-1', startSeq: 1, endSeq: 8 } },
  );
  const fullText = blocksToText(blocks);
  assert.equal(fullText.includes('### Recent Progress'), false, 'empty progressFacts annex must be omitted');
  assert.equal(fullText.includes('### Workspace & Delivery'), false, 'empty workReport annex must be omitted');
  assert.ok(fullText.includes('history_read({ seqs: [...] })'), 'full archive locator retains batched history_read');
  assert.ok(fullText.includes('Skip history_list'));

  const minimalArchive = renderArchivePointer({ compactionId: 'cmp-1', startSeq: 1, endSeq: 8, minimal: true });
  assert.equal(minimalArchive, 'History archive: cmp-1 (seq 1-8).', 'minimal archive locator omits verbose boilerplate');

  const spec200k = resolveCompactSpec(DEFAULT_CONFIG, 200000, 8192);
  assert.equal(resolveEffectivePreserveUserTokens({ policy: DEFAULT_CONFIG, spec: spec200k }), 600);
  const explicit = resolveConfig({ preserveRecentMessages: 10, preserveRecentUserTokens: 8192 }).config;
  assert.equal(explicit.preserveRecentMessages, 10);
  assert.equal(resolveEffectivePreserveUserTokens({ policy: explicit, spec: spec200k }), 8192);
  assert.equal(resolveMaxSingleQuoteTokens({ policy: explicit, effectivePreserveTokens: 8192 }), 1024);

  const defaultByteLim = resolvePreserveQuoteByteLimits({ policy: DEFAULT_CONFIG });
  assert.equal(defaultByteLim.maxBytes, DEFAULT_PRESERVE_RECENT_MAX_BYTES);
  assert.equal(defaultByteLim.maxSingleQuoteBytes, DEFAULT_MAX_SINGLE_QUOTE_BYTES);
  const explicitByteLim = resolvePreserveQuoteByteLimits({ policy: explicit });
  assert.equal(explicitByteLim.maxBytes, Infinity);
  assert.equal(explicitByteLim.maxSingleQuoteBytes, Infinity);

  // Explicit preserveRecentMessages: 10 keeps >4 messages when user explicitly opts in
  const manyMsgs = Array.from({ length: 7 }, (_, i) => ({ seq: i + 1, text: `Explicit keep rule ${i + 1}.` }));
  const boundedDefault = boundMemoryQuotes(manyMsgs, { approxTokens });
  assert.equal(boundedDefault.preserved.length, 4);
  const boundedExplicit = boundMemoryQuotes(manyMsgs, {
    maxMessages: explicit.preserveRecentMessages,
    maxTokens: 8192,
    approxTokens,
  });
  assert.equal(boundedExplicit.preserved.length, 7);

  // archiveEnabled: false still enforces MEMORY_ARCHIVE_REQUIRED on default eviction
  const hNoArch = await createHarness({ extraConfig: { archiveEnabled: false } });
  try {
    hNoArch.addSystem('Sys');
    hNoArch.addUser(`Keep huge specification unarchived: ${'alpha '.repeat(400)}`);
    hNoArch.addAssistant('Output '.repeat(80));
    hNoArch.addUser('Continue.');
    hNoArch.addAssistant('More output '.repeat(80));
    await assert.rejects(
      () => hNoArch.engine.compactNow(hNoArch.agent, new AbortController().signal),
      (err) =>
        err?.code === 'MEMORY_ARCHIVE_REQUIRED' ||
        err?.cause?.code === 'MEMORY_ARCHIVE_REQUIRED' ||
        /MEMORY_ARCHIVE_REQUIRED|verified source archive/i.test(String(err?.message)),
    );
  } finally {
    await hNoArch.cleanup();
  }
});

const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
