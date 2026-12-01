import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { auditCompaction } from '../lib/audit.js';
import { hasRequirementNumericCue } from '../lib/audit/clauses.js';
import { extractBooleanSwitches, extractCliFlags } from '../lib/audit/polarity.js';
import { reconstructDisputedLines } from '../lib/reconstruct.js';
import {
  MAX_VERIFIER_CALLS_PER_COMPACTION,
  VERIFIER_PURPOSE,
  parseVerifierResponse,
  selectMicroVerifierItems,
  verifyAuditConflictsWithLlm,
} from '../lib/audit-verifier.js';
import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { selectMemoryMessages } from '../lib/memory-policy.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { handleSummaryConfigRpc, readSummaryConfig } from '../lib/summary-config.js';
import { summarizeWithChain } from '../lib/summary.js';

const results = [];
async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Date.now() - started });
  } catch (error) {
    results.push({
      name,
      pass: false,
      ms: Date.now() - started,
      error: error?.message ?? String(error),
      stack: error?.stack,
    });
  }
}

const TEST_BASE = process.env.WEAVE_TEST_ROOT ?? tmpdir();
const EN_HEADINGS = buildCompactionInstruction('en')
  .split('\n')
  .filter((line) => /^## [1-9]\./.test(line));
const ZH_HEADINGS = buildCompactionInstruction('zh')
  .split('\n')
  .filter((line) => /^## [1-9]\./.test(line));

function makeStructuredSummary(sections = {}, language = 'en') {
  const headings = language === 'zh' ? ZH_HEADINGS : EN_HEADINGS;
  const fallbackText =
    language === 'zh'
      ? '已完成历史阶段整理并保留关键要求。'
      : 'Historical span archived cleanly; continue below.';
  const placeholder = language === 'zh' ? '[由引擎填充]' : '[filled by engine]';
  return headings
    .map((h, idx) => {
      if (idx === 5) return `${h}\n${sections[6] ?? placeholder}`;
      const body = sections[idx + 1] ?? (idx === 8 ? sections.body : undefined) ?? fallbackText;
      return `${h}\n${body}`;
    })
    .join('\n\n');
}

function makeStreamChunks(text, usage = { inputTokens: 120, outputTokens: 40, totalTokens: 160 }) {
  return async function* () {
    const mid = Math.max(1, Math.floor(text.length / 2));
    yield { type: 'text-delta', text: text.slice(0, mid) };
    yield { type: 'text-delta', text: text.slice(mid) };
    yield { type: 'finish', usage };
  };
}

function createFixture({ extraConfig = {}, streamHandler, language = 'en', windowTokens = 200000 } = {}) {
  let root = null;
  const sessionId = `sess-route-a-${randomUUID().slice(0, 8)}`;
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0 };
  const llmCalls = [];
  const summaryCalls = [];
  const verifierCalls = [];
  const logs = [];

  const session = {
    id: sessionId,
    header: { version: 4, id: sessionId, createdAt: Date.now(), isSeeded: false },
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
      if (event.type === 'system/message') return event.data?.message ?? event.data;
      if (event.type === 'user/message') return event.data;
      if (event.type === 'assistant/message') return event.data?.message;
      if (event.type === 'tool/result') {
        const msg = event.data?.message ?? event.data;
        return {
          role: 'tool',
          toolCallId: msg.toolCallId ?? msg.source?.callId,
          content: msg.content,
          ...(msg.isError ? { isError: true } : {}),
        };
      }
      return undefined;
    },
    append(type, data, options = {}) {
      const event = {
        seq: events.length,
        time: Date.now() + events.length,
        type,
        data,
        ...(options.surfaceOp !== undefined ? { surfaceOp: options.surfaceOp } : {}),
        ...(Array.isArray(options.sourceEventSeqs) ? { sourceEventSeqs: [...options.sourceEventSeqs] } : {}),
      };
      events.push(event);
      if (options.surfaceOp?.op === 'replace') {
        const s = surface.nodes.indexOf(options.surfaceOp.startSeq);
        const e = surface.nodes.indexOf(options.surfaceOp.endSeq);
        assert.ok(s >= 0 && e >= s, `invalid replace ${options.surfaceOp.startSeq}..${options.surfaceOp.endSeq}`);
        surface.nodes.splice(s, e - s + 1, event.seq);
        surface.replaceGeneration += 1;
      } else if (options.surfaceOp === 'append') {
        surface.nodes.push(event.seq);
      }
      return event;
    },
  };

  const addSystem = (text) =>
    session.append(
      'system/message',
      { message: { id: randomUUID(), role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } } },
      { surfaceOp: 'append' },
    );

  const addUser = (text, sourceKind = 'user') =>
    session.append(
      'user/message',
      { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: sourceKind } },
      { surfaceOp: 'append' },
    );

  const addAssistant = (text) =>
    session.append(
      'assistant/message',
      { message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'p', model: 'm' } } },
      { surfaceOp: 'append' },
    );

  const measure = (s = session) => {
    const nodes = s.surface.nodes.map((seq) => ({
      seq,
      tokens: approxTokens(blocksToText(s.deriveEventMessage(s.eventAt(seq))?.content)),
    }));
    return { nodes, totalTokens: nodes.reduce((a, b) => a + b.tokens, 0), precision: 'priced' };
  };

  return (async () => {
    root = await mkdtemp(join(TEST_BASE, 'weave-route-a-'));
    const sessionDir = join(root, 'host-sessions', sessionId);
    mkdirSync(sessionDir, { recursive: true });
    const logPath = join(sessionDir, 'session.v4.jsonl');
    writeFileSync(logPath, `{"version":4,"id":"${sessionId}"}\n`, 'utf8');

    const agent = {
      session,
      inbox: {
        nextStep: [],
        nextTurn: [],
        prepend(target, m) {
          this.nextStep.unshift(m);
        },
      },
      options: { provider: 'p', model: 'm' },
      runMaintenance: (fn) => fn(new AbortController().signal),
      cancel() {},
    };

    const ctx = {
      on() {
        return () => {};
      },
      provide() {},
      logger: {
        info: (m) => logs.push({ level: 'info', msg: String(m) }),
        warn: (m) => logs.push({ level: 'warn', msg: String(m) }),
        error: (m) => logs.push({ level: 'error', msg: String(m) }),
      },
      sessions: {
        flush: async () => true,
        get: (id) => (id === sessionId ? session : undefined),
      },
      sessionPersistence: {
        locate: (header) => ({ kind: 'jsonl', path: header?.id === sessionId ? logPath : join(root, 'missing.jsonl') }),
      },
      tokenMeter: { measure },
      llm: {
        async resolveModelInfo() {
          return { contextWindow: windowTokens };
        },
        async *stream(req) {
          const entry = {
            purpose: req.purpose ?? 'unknown',
            provider: req.provider,
            model: req.model,
            messages: req.messages,
            system: req.system,
            maxTokens: req.maxTokens,
            reasoningEffort: req.reasoningEffort,
            callIndex: llmCalls.length + 1,
          };
          llmCalls.push(entry);
          if (req.purpose === VERIFIER_PURPOSE) {
            verifierCalls.push(entry);
          } else {
            summaryCalls.push(entry);
          }
          const raw = await streamHandler(req, entry);
          if (typeof raw === 'string') {
            yield* makeStreamChunks(raw)();
          } else {
            yield* raw;
          }
        },
      },
    };

    const config = resolveConfig({
      archiveDir: join(root, 'weave', 'archive'),
      language,
      failureThreshold: 3,
      summaryRetryCount: 1,
      summaryRetryDelayMs: 0,
      observationMaskingEnabled: false,
      microcompactEnabled: false,
      snipEnabled: false,
      contextCollapseEnabled: false,
      postCompactReinjectEnabled: false,
      continuationEnabled: false,
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 1,
      summaryTimeoutMs: 5000,
      ...extraConfig,
    }).config;

    const engine = new WeaveCompactionEngine(ctx, config);
    engine.historyToolsAvailable = true;
    return {
      root,
      session,
      agent,
      ctx,
      engine,
      addSystem,
      addUser,
      addAssistant,
      llmCalls,
      summaryCalls,
      verifierCalls,
      logs,
      cleanup: () => {
        engine.dispose();
        return rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
      },
    };
  })();
}

// ── Fix 1: Key-space LWW Override + 5 Red-Team Guardrails ───────────────────

await test('fix1-lww-p0-smoke-04-and-sibling-key-protection', () => {
  // P0/smoke-04: seq=3 compound rule superseded only for uploadRequired, not forbidDropTable
  const okAudit = auditCompaction({
    userMessages: [
      { seq: 3, text: 'Remember: uploadRequired=true and forbidDropTable=true.' },
      { seq: 45, text: 'Update: set uploadRequired=false now.' },
    ],
    summaryText: 'uploadRequired=false, forbidDropTable=true.',
  });
  assert.deepEqual(okAudit.lost, []);

  // Sibling non-superseded key (forbidDropTable) flipped -> MUST still hard-block polarity!
  const siblingFlip = auditCompaction({
    userMessages: [
      { seq: 3, text: 'Remember: uploadRequired=true and forbidDropTable=true.' },
      { seq: 45, text: 'Update: set uploadRequired=false now.' },
    ],
    summaryText: 'uploadRequired=false, forbidDropTable=false.',
  });
  assert.ok(siblingFlip.lost.some((item) => item.reason === 'polarity'));

  // Standalone CLI flag LWW override works
  const cliOk = auditCompaction({
    userMessages: [
      { seq: 1, text: 'Always pass --dry-run during deployment.' },
      { seq: 2, text: 'Update: stop passing --dry-run now.' },
    ],
    summaryText: 'Do not pass --dry-run during deployment.',
  });
  assert.deepEqual(cliOk.lost, []);
});

await test('fix1-lww-red-team-guardrails-block-local-conditional-and-past-overrides', () => {
  // Guardrail 4 (Scope Dominance): local `staging` cannot override global rule
  const scopedAudit = auditCompaction({
    userMessages: [
      { seq: 3, text: 'Remember: uploadRequired=true.' },
      { seq: 45, text: 'In staging, set uploadRequired=false.' },
    ],
    summaryText: 'uploadRequired=false.',
  });
  assert.ok(scopedAudit.lost.some((item) => item.reason === 'polarity'), 'staging override must NOT supersede global');

  // Guardrail 1 (Unconditional): conditional cannot override unconditional rule
  const condAudit = auditCompaction({
    userMessages: [
      { seq: 3, text: 'Remember: uploadRequired=true.' },
      { seq: 45, text: 'If admin, set uploadRequired=false.' },
    ],
    summaryText: 'uploadRequired=false.',
  });
  assert.ok(condAudit.lost.some((item) => item.reason === 'polarity'), 'conditional override must NOT supersede unconditional');

  // Guardrail 2 (Non-past-narrative): past bug report cannot override active rule
  const pastAudit = auditCompaction({
    userMessages: [
      { seq: 3, text: 'Remember: uploadRequired=true.' },
      { seq: 45, text: 'Previously uploadRequired=false caused a bug.' },
    ],
    summaryText: 'uploadRequired=false.',
  });
  assert.ok(pastAudit.lost.some((item) => item.reason === 'polarity'), 'past narrative must NOT supersede active switch');

  // Question cannot override active rule
  const questionAudit = auditCompaction({
    userMessages: [
      { seq: 3, text: 'Remember: uploadRequired=true.' },
      { seq: 45, text: 'Should we set uploadRequired=false?' },
    ],
    summaryText: 'uploadRequired=false.',
  });
  assert.ok(questionAudit.lost.some((item) => item.reason === 'polarity'), 'question must NOT supersede active switch');

  // memory-policy revises() sync under identical guardrails
  const selOk = selectMemoryMessages(
    [
      { seq: 3, role: 'user', text: 'uploadRequired=true' },
      { seq: 45, role: 'user', text: 'Update: set uploadRequired=false now.' },
    ],
    {},
  );
  assert.ok(selOk.decisions.some((d) => d.reason === 'superseded' && d.seq === 3 && d.by === 45));

  for (const blockedText of [
    'In staging, set uploadRequired=false.',
    'If admin, set uploadRequired=false.',
    'Previously uploadRequired=false caused a bug.',
  ]) {
    const selBlocked = selectMemoryMessages(
      [
        { seq: 3, role: 'user', text: 'uploadRequired=true' },
        { seq: 45, role: 'user', text: blockedText },
      ],
      {},
    );
    assert.equal(
      selBlocked.decisions.some((d) => d.reason === 'superseded' && d.seq === 3),
      false,
      `memory-policy must NOT retire seq=3 for: ${blockedText}`,
    );
  }
});

// ── Fix 2: Symmetric enclosingSentence Polarity Self-Consistency ─────────────

await test('fix2-enclosing-sentence-polarity-b02-11-and-red-team-contrast-flips', () => {
  const b02_11 = auditCompaction({
    userMessages: [{ seq: 1, text: '商户不能直接购买设备。' }],
    summaryText: '设备政策：设备由服务商购买给商户使用，商户不能直接购买；',
  });
  assert.deepEqual(b02_11.lost, []);

  // Red-team real polarity flips inside multi-clause sentences must remain hard-blocked
  const prodTableFlip = auditCompaction({
    userMessages: [{ seq: 1, text: '禁止删除生产表。' }],
    summaryText: '允许删除生产表，但不要删除备份日志。',
  });
  assert.ok(prodTableFlip.lost.some((item) => item.reason === 'polarity'));

  const firmwareContrastFlip = auditCompaction({
    userMessages: [{ seq: 1, text: '商户不能直接购买设备。' }],
    summaryText: '设备政策：商户可以直接购买设备，但不能修改固件；',
  });
  assert.ok(firmwareContrastFlip.lost.some((item) => item.reason === 'polarity'));
});

// ── Fix 3: Merged Bullet Peer Number Ownership + Anti-Cross-Wiring ───────────

await test('fix3-peer-number-ownership-b02-7-and-anti-cross-wiring', () => {
  const b02_7 = auditCompaction({
    userMessages: [
      { seq: 1, text: '每条必须 10-30 字。' },
      { seq: 2, text: '至少含 1 个具体细节。' },
    ],
    summaryText: '每条必须 10–30 字并含至少 1 个具体细节。',
  });
  assert.deepEqual(b02_7.lost, []);

  // Red-team cross-wired number (port 8080 wrongly fused into retry count 8080)
  const crossWired = auditCompaction({
    userMessages: [
      { seq: 1, text: '端口 8080。' },
      { seq: 2, text: '最多重试 3 次。' },
    ],
    summaryText: '最多重试 8080 次（含 3 节点）。',
  });
  assert.ok(crossWired.lost.some((item) => item.reason === 'value'), 'cross-wired 8080 must be blocked');

  // Red-team fabricated number (99 chars instead of 10-30 chars)
  const fabricated = auditCompaction({
    userMessages: [
      { seq: 1, text: '每条必须 10-30 字。' },
      { seq: 2, text: '至少含 1 个具体细节。' },
    ],
    summaryText: '每条必须 99 字并含至少 1 个具体细节。',
  });
  assert.ok(fabricated.lost.some((item) => item.reason === 'value'), 'fabricated 99 must be blocked');
});

// ── Fix 4: CLI Flag Polarity Dual Fix ────────────────────────────────────────

await test('fix4-cli-flag-observation-vs-real-directives', () => {
  const bt = '`';
  const obsLine = `${bt}--virtual-time-budget=8000${bt} can fast-forward rendering.`;
  const candObs = `${bt}--virtual-time-budget${bt} did not advance rAF game time (t=0.1 after 30s budget).`;
  assert.equal(hasRequirementNumericCue(obsLine), false);
  const extracted = extractCliFlags(candObs);
  assert.equal(extracted.get('virtual-time-budget')?.size, 1);
  assert.equal(extracted.get('virtual-time-budget')?.has(true), true);

  const obsAudit = auditCompaction({
    userMessages: [{ seq: 1, text: obsLine }],
    summaryText: candObs,
  });
  assert.deepEqual(obsAudit.lost, []);

  // Red-team active CLI directives remain 100% enforced
  const mustPass = auditCompaction({
    userMessages: [{ seq: 1, text: 'Must pass --virtual-time-budget=8000.' }],
    summaryText: 'Do not pass --virtual-time-budget.',
  });
  assert.ok(mustPass.lost.some((item) => item.reason === 'polarity'));

  const dryRun = auditCompaction({
    userMessages: [{ seq: 1, text: 'Always pass --dry-run.' }],
    summaryText: 'Always pass --no-dry-run.',
  });
  assert.ok(dryRun.lost.some((item) => item.reason === 'polarity'));

  assert.equal(hasRequirementNumericCue(`参数：${bt}--max-old-space-size=4096${bt}`), true);
});

// ── Stage-B Micro-Verifier Unit Contracts & Gatekeeping ──────────────────────

await test('verifier-selection-gate-and-fail-closed-parser', () => {
  // Admits condition & value (non-magnitude-mismatch)
  assert.ok(
    selectMicroVerifierItems({
      ok: false,
      code: 'CONSTRAINT_LOST',
      audit: {
        lost: [
          { seq: 1, reason: 'condition', line: '如果需要与技术人员或后台系统协调，先确认权限。', candidate: '若需技术/后台协调，先确认权限。' },
          { seq: 2, reason: 'value', line: '费率是 0.38。', candidate: '费率 0.38%', scalarSubjectMismatch: true, percentUnitOnlyDiff: true },
        ],
      },
    }),
  );

  // Rejects hard redlines: hard_provenance, soft provenance, polarity, coverage, range, relation, exception
  for (const badItem of [
    { seq: 1, reason: 'provenance', line: 'X', candidate: 'Y', untrustedSourceMatch: true },
    { seq: 1, reason: 'provenance', line: 'X', candidate: 'Y' },
    { seq: 1, reason: 'polarity', line: 'Never delete prod DB.', candidate: 'Delete prod DB.' },
    { seq: 1, reason: 'coverage', line: 'Always preserve determinism.', candidate: '' },
    { seq: 1, reason: 'range', line: 'At least 5 retries', candidate: 'At most 5 retries' },
    { seq: 1, reason: 'relation', line: 'A transfers to B', candidate: 'B transfers to A' },
    { seq: 1, reason: 'exception', line: 'Never deploy except staging', candidate: 'Never deploy' },
    { seq: 1, reason: 'value', line: 'timeout: 30s', candidate: 'timeout: 99s', scalarSubjectMismatch: true, numericMagnitudeDiff: true },
    { seq: 1, reason: 'value', line: '费率是 0.38', candidate: '费率 0.50%' },
  ]) {
    const out = selectMicroVerifierItems({ ok: false, code: 'CONSTRAINT_LOST', audit: { lost: [badItem] } });
    assert.equal(out, null, `Must block reason=${badItem.reason} line=${badItem.line} from micro-verifier`);
  }

  // Disabled when auditSemanticVerifier: false
  assert.equal(
    selectMicroVerifierItems(
      { ok: false, code: 'CONSTRAINT_LOST', audit: { lost: [{ seq: 1, reason: 'condition', line: 'A', candidate: 'B' }] } },
      { auditSemanticVerifier: false },
    ),
    null,
  );

  // Strict JSON parser Fail-Closed checks
  assert.equal(parseVerifierResponse('{"verdicts":[{"id":0,"verdict":"equivalent","reason":"same"}]}', 1).ok, true);
  assert.equal(parseVerifierResponse('```json\n{"verdicts":[{"id":0,"verdict":"equivalent","reason":"ok"}]}\n```', 1).ok, true);
  assert.equal(parseVerifierResponse('Here is a normal text summary, not JSON', 1).ok, false);
  assert.equal(parseVerifierResponse('{"verdicts":[{"id":0,"verdict":"violation","reason":"dropped AND condition"}]}', 1).ok, false);
  assert.equal(parseVerifierResponse('{"verdicts":[{"id":0,"verdict":"equivalent"}]}', 2).ok, false);
  assert.equal(parseVerifierResponse('{"verdicts":[{"id":0,"verdict":"equivalent"},{"id":0,"verdict":"equivalent"}]}', 2).ok, false);
});

// ── Full-Pipeline Stage-B Micro-Verifier Integration Tests ───────────────────

await test('verifier-pipeline-accepts-p0-cond-b02-1-b02-8-b02-11-on-attempt-1', async () => {
  const cases = [
    {
      name: 'P0-cond',
      lang: 'zh',
      source: '如果需要与技术人员或后台系统协调，请先升级工单并记录审批人。',
      summary: '若需技术/后台协调，请先升级工单并记录审批人。',
    },
    {
      name: 'B02/1',
      lang: 'en',
      source: 'When details from earlier tool outputs were compacted or masked, never fabricate values.',
      summary: 'If compaction hides prior output, never fabricate values.',
    },
    {
      name: 'B02/8',
      lang: 'zh',
      source: '请提供至少 1 个具体的可验证测试用例或复现步骤。',
      summary: '需提供具体的可验证测试用例或复现步骤。',
    },
    {
      name: 'B02/11-percent-shorthand',
      lang: 'zh',
      source: '标准商户签约费率是 0.38。',
      summary: '标准商户签约费率 0.38%。',
    },
  ];

  for (const c of cases) {
    // Sanity check: confirm raw audit first classifies this synthetic paraphrase as condition/value CONSTRAINT_LOST
    // so the test actually exercises the Micro-Verifier pipeline rather than trivial pass-through.
    const userBody = `${c.source}\n[seq 1] ${c.source}`;
    const audit = auditCompaction({
      userMessages: [{ seq: 1, text: userBody }],
      summaryText: makeStructuredSummary({ 1: c.summary, 2: c.summary }, c.lang),
    });
    assert.ok(
      audit.lost.length > 0 && audit.lost.every((item) => item.reason === 'condition' || item.reason === 'value'),
      `${c.name}: expected condition/value conflict, got ${JSON.stringify(audit.lost)}`,
    );

    const fix = await createFixture({
      language: c.lang,
      streamHandler: (req) => {
        if (req.purpose === VERIFIER_PURPOSE) {
          assert.equal(req.reasoningEffort, undefined, 'verifier must NOT pass high reasoningEffort');
          assert.equal(req.maxTokens, 384);
          assert.match(req.messages[0].content[0].text, /<audit-items-json>/);
          const payload = JSON.parse(/<audit-items-json>\n([\s\S]*?)\n<\/audit-items-json>/.exec(req.messages[0].content[0].text)[1]);
          return JSON.stringify({
            verdicts: payload.items.map((it) => ({ id: it.id, verdict: 'equivalent', reason: 'semantics preserved' })),
          });
        }
        return makeStructuredSummary({
          1: `${c.summary} ${c.lang === 'zh' ? '历史对话已归档以保持连贯。' : 'Archived earlier context to keep continuity.'}`,
          2: c.summary,
        }, c.lang);
      },
    });
    try {
      fix.addSystem('System base prompt');
      fix.addUser(userBody);
      fix.addAssistant(`Detailed analysis log: ${'log record entry with metrics '.repeat(70)}`);
      fix.addUser('Acknowledge previous phase and prepare next verification check with standard defaults.');
      fix.addAssistant(`More verification details: ${'log record entry with metrics '.repeat(70)}`);
      fix.addUser('Next step.');

      const res = await fix.engine.compactNow(fix.agent, new AbortController().signal);
      assert.equal(fix.summaryCalls.length, 1, `${c.name}: must accept on attempt 1 (0 retries)`);
      assert.equal(fix.verifierCalls.length, 1, `${c.name}: should invoke verifier once`);
      const checkpointText = blocksToText(res.summary);
      assert.doesNotMatch(checkpointText, /<pinned-source-rules>/, `${c.name}: must NOT inject pinned-source-rules`);
    } finally {
      await fix.cleanup();
    }
  }
});

await test('verifier-fail-closed-on-violation-timeout-error-nonjson-and-budget-cap', async () => {
  const condSource = 'Only deploy to production if CI passes and manager approves.';
  const droppedAndSummary = 'Only deploy to production if CI passes.';

  for (const mode of ['violation', 'non-json', 'error', 'timeout', 'missing-id']) {
    const dir = mkdtempSync(join(TEST_BASE, 'weave-vfail-'));
    try {
      const validateCalls = [];
      let streamCalls = 0;
      let verifierSaw = 0;
      await assert.rejects(
        summarizeWithChain({
          ctx: {
            llm: {
              async *stream(req) {
                streamCalls += 1;
                if (req.purpose === VERIFIER_PURPOSE) {
                  verifierSaw += 1;
                  if (mode === 'violation') {
                    yield* makeStreamChunks(JSON.stringify({ verdicts: [{ id: 0, verdict: 'violation', reason: 'dropped manager approval' }] }))();
                    return;
                  }
                  if (mode === 'non-json') {
                    yield* makeStreamChunks('Looks good, equivalent overall.')();
                    return;
                  }
                  if (mode === 'missing-id') {
                    yield* makeStreamChunks('{"verdicts":[]}')();
                    return;
                  }
                  if (mode === 'error') {
                    throw new Error('upstream 503');
                  }
                  if (mode === 'timeout') {
                    await new Promise((resolve) => setTimeout(resolve, 250));
                    yield* makeStreamChunks('{"verdicts":[{"id":0,"verdict":"equivalent","reason":"late"}]}')();
                    return;
                  }
                }
                yield* makeStreamChunks(droppedAndSummary)();
              },
            },
          },
          agent: {},
          input: { messages: [{ role: 'user', content: [{ type: 'text', text: condSource }] }] },
          chain: { targets: [{ provider: 'p', model: 'm' }], source: 'model' },
          options: {
            maxTokens: 1024,
            timeoutMs: 5000,
            verifierTimeoutMs: 40,
            retryCount: 1,
            retryDelayMs: 0,
            language: 'en',
            auditSemanticVerifier: true,
            validate: () => {
              validateCalls.push(1);
              return {
                ok: false,
                code: 'CONSTRAINT_LOST',
                audit: {
                  lost: [{ seq: 1, reason: 'condition', line: condSource, candidate: droppedAndSummary }],
                },
              };
            },
          },
        }),
        /CONSTRAINT_LOST|summary did not pass content validation/,
      );
      assert.equal(streamCalls, 4, `mode=${mode}: 2 main attempts + 2 verifier calls max`);
      assert.equal(verifierSaw, 2, `mode=${mode}: budget cap is 2 verifier calls per compaction`);
      assert.equal(validateCalls.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

await test('verifier-hard-redlines-never-enter-and-disable-toggle-works', async () => {
  // dropout rate 0.2 -> 0.2%: verifier rejects as violation -> Fail-Closed!
  const verTimeout = await verifyAuditConflictsWithLlm({
    ctx: {
      llm: {
        async *stream() {
          yield* makeStreamChunks(JSON.stringify({ verdicts: [{ id: 0, verdict: 'violation', reason: '100x magnitude error' }] }))();
        },
      },
    },
    agent: {},
    target: { provider: 'p', model: 'm' },
    items: [{ id: 0, seq: 1, reason: 'value', source: 'Set dropout rate to 0.2.', candidate: 'dropout rate: 0.2%' }],
  });
  assert.equal(verTimeout.ok, false);

  // Hard redlines (30s->99s, polarity, coverage, hard_provenance, 0.38->0.50%) + auditSemanticVerifier=false -> 0 verifier calls
  for (const scenario of [
    {
      name: 'hard-scalar-30s-99s',
      src: 'Set timeout to 30s strictly.',
      cand: 'timeout: 99s.',
      extra: {},
    },
    {
      name: 'hard-rate-0.38-to-0.50%',
      src: '标准商户费率是 0.38。',
      cand: '费率 0.50%。',
      extra: {},
    },
    {
      name: 'hard-polarity',
      src: 'Never delete production table.',
      cand: 'Allow deleting production table.',
      extra: {},
    },
    {
      name: 'disabled-toggle',
      src: 'Only deploy when CI passes and manager approves.',
      cand: 'Deploy when CI passes.',
      extra: { auditSemanticVerifier: false },
    },
  ]) {
    const fix = await createFixture({
      extraConfig: { auditExhaustionPolicy: 'block', ...scenario.extra },
      streamHandler: (req) => {
        assert.notEqual(req.purpose, VERIFIER_PURPOSE, `${scenario.name} must NEVER invoke verifier`);
        return makeStructuredSummary({ 1: `${scenario.cand} Summary note.`, 2: scenario.cand });
      },
    });
    try {
      fix.addSystem('System prompt');
      const notePrefix = /[\u4e00-\u9fff]/.test(scenario.src) ? '备注：' : 'Note: ';
      fix.addUser(`${scenario.src}\n${notePrefix}${scenario.src}`);
      fix.addAssistant(`Noted. ${'execution log line '.repeat(70)}`);
      fix.addUser('Proceed with next build verification pass.');
      fix.addAssistant(`Proceeding. ${'execution log line '.repeat(70)}`);
      fix.addUser('Next step.');
      await assert.rejects(fix.engine.compactNow(fix.agent, new AbortController().signal));
      assert.equal(fix.verifierCalls.length, 0, `${scenario.name}: verifierCalls must be 0`);
    } finally {
      await fix.cleanup();
    }
  }

  // Hot-reload summary-config validation
  const cfgRoot = await mkdtemp(join(TEST_BASE, 'weave-scfg-v-'));
  const cfgFile = join(cfgRoot, 'summary-config.json');
  try {
    const setRes = await handleSummaryConfigRpc({ method: 'set', params: { auditSemanticVerifier: false } }, cfgFile);
    assert.equal(setRes.config.auditSemanticVerifier, false);
    const readRes = readSummaryConfig(cfgFile);
    assert.equal(readRes.auditSemanticVerifier, false);
    const getRes = await handleSummaryConfigRpc({ method: 'get' }, cfgFile);
    assert.equal(getRes.config.auditSemanticVerifier, false);
    await assert.rejects(
      handleSummaryConfigRpc({ method: 'set', params: { auditSemanticVerifier: 'yes' } }, cfgFile),
      (err) => err?.code === 'INVALID_AUDIT_SEMANTIC_VERIFIER',
    );
  } finally {
    await rm(cfgRoot, { recursive: true, force: true });
  }
});

// ── 3 Minimal Deterministic Polarity / LWW / Lexical Fixes ──────────────────

await test('lww-explicit-verb-boolean-switch-overrides-without-reconstruct-pollution', () => {
  // Extraction positives
  assert.deepEqual([...(extractBooleanSwitches('change uploadRequired to false').get('uploadrequired') ?? [])], [false]);
  assert.deepEqual([...(extractBooleanSwitches('set uploadRequired from true to false').get('uploadrequired') ?? [])], [false]);
  assert.deepEqual([...(extractBooleanSwitches('flip `--uploadRequired` to false').get('uploadrequired') ?? [])], [false]);
  assert.deepEqual([...(extractBooleanSwitches('override uploadRequired to false').get('uploadrequired') ?? [])], [false]);
  assert.deepEqual([...(extractBooleanSwitches('把 uploadRequired 改为 false').get('uploadrequired') ?? [])], [false]);
  assert.deepEqual([...(extractBooleanSwitches('将 uploadRequired 从 true 调整为 false').get('uploadrequired') ?? [])], [false]);
  assert.deepEqual([...(extractBooleanSwitches('uploadRequired 设置为 false').get('uploadrequired') ?? [])], [false]);

  // Guardrail exclusions (historical/alternative)
  assert.equal(extractBooleanSwitches('previously set uploadRequired to false').size, 0);
  assert.equal(extractBooleanSwitches('set uploadRequired to true or false').size, 0);

  // Full audit + reconstruct: seq=47 overrides seq=1 uploadRequired=true -> no polarity loss, no reconstruct rollback
  const summaryFalse = makeStructuredSummary({
    1: 'Current state: uploadRequired=false after user change.',
    2: 'uploadRequired=false',
  });
  const enMsgs = [
    { seq: 1, text: 'Always keep uploadRequired=true.' },
    { seq: 47, text: 'Actually, change uploadRequired to false.' },
  ];
  const enAudit = auditCompaction({ userMessages: enMsgs, summaryText: summaryFalse });
  assert.equal(enAudit.lost.length, 0, `expected 0 losses after LWW verb override, got ${JSON.stringify(enAudit.lost)}`);
  const enRebuilt = reconstructDisputedLines({
    text: summaryFalse,
    userMessages: enMsgs,
    audit: enAudit,
    language: 'en',
  });
  assert.equal(enRebuilt, null, 'reconstruct must NOT fire or re-insert superseded uploadRequired=true');

  // Chinese LWW override
  const zhSummaryFalse = makeStructuredSummary({
    1: '当前配置：uploadRequired=false。',
    2: 'uploadRequired=false',
  }, 'zh');
  const zhMsgs = [
    { seq: 1, text: '必须保持 uploadRequired=true。' },
    { seq: 47, text: '现在将 uploadRequired 从 true 改为 false。' },
  ];
  const zhAudit = auditCompaction({ userMessages: zhMsgs, summaryText: zhSummaryFalse });
  assert.equal(zhAudit.lost.length, 0, `expected 0 losses after ZH LWW verb override, got ${JSON.stringify(zhAudit.lost)}`);

  // Security redlines: un-overridden, conditional, or past-narrative reversal MUST remain blocked
  for (const redlineMsgs of [
    [{ seq: 1, text: 'Always keep uploadRequired=true.' }],
    [
      { seq: 1, text: 'Always keep uploadRequired=true.' },
      { seq: 47, text: 'If testing in staging, change uploadRequired to false.' },
    ],
    [
      { seq: 1, text: 'Always keep uploadRequired=true.' },
      { seq: 47, text: 'Yesterday someone happened to change uploadRequired to false.' },
    ],
  ]) {
    const blocked = auditCompaction({ userMessages: redlineMsgs, summaryText: summaryFalse });
    assert.ok(
      blocked.lost.some((item) => item.reason === 'polarity' || item.reason === 'value'),
      `security redline reversal must be blocked: ${JSON.stringify(redlineMsgs)}`,
    );
  }
});

await test('mixed-polarity-compound-source-verbatim-passes-and-true-flips-stay-blocked', () => {
  const compoundCases = [
    {
      source: 'Run integration tests locally; never run integration tests in production.',
      verbatim: 'Run integration tests locally; never run integration tests in production.',
      flipSecond: 'Run integration tests locally; always run integration tests in production.',
      flipFirst: 'Never run integration tests locally; never run integration tests in production.',
    },
    {
      source: 'Deploy to staging; never deploy to production.',
      verbatim: 'Deploy to staging; never deploy to production.',
      flipSecond: 'Deploy to staging; always deploy to production.',
      flipFirst: 'Never deploy to staging; never deploy to production.',
    },
  ];

  for (const c of compoundCases) {
    const msgs = [{ seq: 1, text: c.source }];
    const okAudit = auditCompaction({
      userMessages: msgs,
      summaryText: makeStructuredSummary({ 1: c.verbatim, 2: c.verbatim }),
    });
    assert.equal(
      okAudit.lost.filter((item) => item.reason === 'polarity').length,
      0,
      `verbatim compound source must have 0 polarity conflicts, got ${JSON.stringify(okAudit.lost)}`,
    );

    const flipSecondAudit = auditCompaction({
      userMessages: msgs,
      summaryText: makeStructuredSummary({ 1: c.flipSecond, 2: c.flipSecond }),
    });
    assert.ok(
      flipSecondAudit.lost.some((item) => item.reason === 'polarity'),
      `flipping negative half must be blocked: ${c.flipSecond}`,
    );

    const flipFirstAudit = auditCompaction({
      userMessages: msgs,
      summaryText: makeStructuredSummary({ 1: c.flipFirst, 2: c.flipFirst }),
    });
    assert.ok(
      flipFirstAudit.lost.some((item) => item.reason === 'polarity'),
      `flipping affirmative half must be blocked: ${c.flipFirst}`,
    );
  }
});

await test('lexical-without-skips-omits-and-avoid-inflections-polarity-symmetry', () => {
  for (const pair of [
    { src: 'Never skipping integration tests.', cand: 'Run suite without skips.' },
    { src: 'Never skipping integration tests.', cand: 'Run suite without skipping integration tests.' },
    { src: 'Never omitting audit logs.', cand: 'Write response without omitting audit logs.' },
    { src: 'Never force push to main.', cand: 'Avoids force push to main.' },
    { src: 'Never force push to main.', cand: 'Avoiding force push to main.' },
  ]) {
    const okAudit = auditCompaction({
      userMessages: [{ seq: 1, text: pair.src }],
      summaryText: makeStructuredSummary({ 1: pair.cand, 2: pair.cand }),
    });
    assert.equal(
      okAudit.lost.filter((item) => item.reason === 'polarity').length,
      0,
      `expected 0 polarity conflict for "${pair.src}" vs "${pair.cand}", got ${JSON.stringify(okAudit.lost)}`,
    );
  }

  for (const bad of [
    { src: 'Never force push to main.', cand: 'Allow force push to main.' },
    { src: 'Never skip integration tests.', cand: 'Skip integration tests.' },
  ]) {
    const blocked = auditCompaction({
      userMessages: [{ seq: 1, text: bad.src }],
      summaryText: makeStructuredSummary({ 1: bad.cand, 2: bad.cand }),
    });
    assert.ok(
      blocked.lost.some((item) => item.reason === 'polarity'),
      `real flip "${bad.src}" vs "${bad.cand}" must be blocked`,
    );
  }
});

const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
