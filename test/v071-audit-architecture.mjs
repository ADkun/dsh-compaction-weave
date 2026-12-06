import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { auditCompaction, scalarRequirement } from '../lib/audit.js';
import { extractBooleanSwitches, extractCliFlags } from '../lib/audit/polarity.js';
import { reconstructDisputedLines } from '../lib/reconstruct.js';
import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { selectMemoryMessages } from '../lib/memory-policy.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES, ZH_V2_SECTION_TITLES } from '../lib/validate.js';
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
const EN_HEADINGS = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);
const ZH_HEADINGS = ZH_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);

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
          summaryCalls.push(entry);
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

  // Guardrail 1 (Unconditional) free-prose conditional test archived to v080-prose-audit-cases.mjs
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

  // memory-policy revises() sync under deterministic guardrails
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

// [ARCHIVED v0.8.0 Step 2 A1 (fix2 & fix3 free-prose enclosing-sentence / peer number ownership): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// ── Fix 4: CLI Flag Polarity Dual Fix ────────────────────────────────────────

await test('fix4-cli-flag-observation-vs-real-directives', () => {
  const bt = '`';
  const candObs = `${bt}--virtual-time-budget${bt} did not advance rAF game time (t=0.1 after 30s budget).`;
  const extracted = extractCliFlags(candObs);
  assert.equal(extracted.get('virtual-time-budget')?.size, 1);
  assert.equal(extracted.get('virtual-time-budget')?.has(true), true);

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

  assert.ok(scalarRequirement(`参数：${bt}--max-old-space-size=4096${bt}`) !== null);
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
  ]) {
    const blocked = auditCompaction({ userMessages: redlineMsgs, summaryText: summaryFalse });
    assert.ok(
      blocked.lost.some((item) => item.reason === 'polarity' || item.reason === 'value'),
      `security redline reversal must be blocked: ${JSON.stringify(redlineMsgs)}`,
    );
  }
});

// [ARCHIVED v0.8.0 Step 2 A1 (mixed-polarity compound & lexical-without prose heuristics): moved to test/archived-regex/v080-prose-audit-cases.mjs]

const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
