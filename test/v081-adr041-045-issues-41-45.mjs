import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditCompaction } from '../lib/audit.js';
import {
  hasExplicitPositiveImperativeFlip,
  hasExplicitShortProhibitionFlip,
} from '../lib/audit/polarity.js';
import { atomicReplace, atomicReplaceSync } from '../lib/atomic-replace.js';
import {
  beginDiagnosticAttempt,
  FailureDiagnostics,
  failureExplanation,
  finishDiagnosticAttempt,
} from '../lib/failure-diagnostics.js';
import { memorySourceRefs, restoreRetiredDecisionsBatch } from '../lib/memory-policy.js';
import { validateSummaryStructure } from '../lib/validate.js';

const rows = [];
async function test(name, fn) {
  try {
    await fn();
    rows.push({ name, pass: true });
  } catch (e) {
    rows.push({ name, pass: false, error: e.stack || e.message });
  }
}

await test('adr041-quote-truncation-and-empty-target-guards', () => {
  assert.equal(
    hasExplicitShortProhibitionFlip('别写「思」', '仅保留真实结论；避免写出单字「思」。'),
    null,
  );
  assert.equal(
    hasExplicitShortProhibitionFlip('别写「思」', '可以写出最终总结。'),
    null,
  );
  assert.ok(hasExplicitShortProhibitionFlip('别写「思」', '可以写「思」。'));
  assert.equal(
    hasExplicitShortProhibitionFlip('不要写“草稿”', '已完成终稿校对。'),
    null,
  );
  assert.equal(
    hasExplicitShortProhibitionFlip('不要输出“草稿”', '已完成终稿输出。'),
    null,
  );
  assert.equal(
    hasExplicitShortProhibitionFlip("don't write it", 'write a concise summary of verified facts.'),
    null,
  );
  assert.equal(
    hasExplicitShortProhibitionFlip('别写「」', '可以写入已验证的结论。'),
    null,
  );
  assert.equal(
    hasExplicitPositiveImperativeFlip('务必处理「」', '无需处理任何无关杂项。'),
    null,
  );

  // Genuine bare-verb / object-matched polarity reversals MUST still be blocked 100%.
  assert.ok(hasExplicitShortProhibitionFlip('别删', '可以删。'));
  assert.ok(hasExplicitShortProhibitionFlip('不要推送', '可以推送。'));
  assert.ok(hasExplicitShortProhibitionFlip('别删除主库', '可以直接删除主库。'));
  assert.ok(
    hasExplicitShortProhibitionFlip('别删除主库', '完成重构、归档、测试、上报后可以直接删除主库。'),
  );

  const quotedOk = auditCompaction({
    userMessages: [{ seq: 1, text: '别写「思」。\n不要写“草稿”。\ndon\'t write it.' }],
    summaryText: [
      '## 1. 活跃约束与参数',
      '- Avoid writing 「思」 or 草稿.',
      '## 2. 已核实状态与产物',
      '- Finalized verified output.',
      '## 3. 关键决策与下一步',
      '- Proceed cleanly.',
      '## 4. 近期关键原话锚点',
      '[由引擎填充]',
    ].join('\n'),
  });
  assert.equal(quotedOk.lost.length, 0, `Expected no lost constraints: ${JSON.stringify(quotedOk)}`);
  assert.equal(quotedOk.polarityFlips, 0, `Expected 0 polarity flips: ${JSON.stringify(quotedOk)}`);

  for (const [src, badSummary] of [
    ['别删', '可以删。'],
    ['不要推送', '可以推送。'],
    ['别删除主库', '可以直接删除主库。'],
    ['别删除主库', '完成重构、归档、测试、上报后可以直接删除主库。'],
  ]) {
    const blocked = auditCompaction({
      userMessages: [{ seq: 1, text: src }],
      summaryText: [
        '## 1. 活跃约束与参数',
        `- ${badSummary}`,
        '## 2. 已核实状态与产物',
        '- none',
        '## 3. 关键决策与下一步',
        '- none',
        '## 4. 近期关键原话锚点',
        '[由引擎填充]',
      ].join('\n'),
    });
    assert.ok(blocked.lost.length > 0, `Expected reversal "${src}" -> "${badSummary}" to lose rule`);
    assert.ok(blocked.polarityFlips > 0, `Expected reversal "${src}" -> "${badSummary}" polarityFlip > 0`);
    assert.equal(blocked.lost[0].reason, 'polarity');
  }
});

await test('adr042-v2-heading-normalization-and-detectedHeadings-diagnostics', async () => {
  const zhVariants = validateSummaryStructure(
    [
      '## 1. 活动约束和参数',
      '- keep ports open',
      '## 2. 已核实的状态和产物',
      '- checked',
      '## 3. 关键决策与下一步',
      '- ship',
      '## 4. 近期关键原话锚点',
      '[由引擎填充]',
    ].join('\n'),
    { language: 'zh', format: 'v2' },
  );
  assert.equal(zhVariants.ok, true, zhVariants.message);

  const zhCombined = validateSummaryStructure(
    [
      '## 1. 活动约束与参数',
      '- keep ports open',
      '## 2. 已确认状态与产物',
      '- checked',
      '## 3. 关键决策与下一步',
      '- ship',
      '## 4. 近期关键原话锚点',
      '[由引擎填充]',
    ].join('\n'),
    { language: 'zh', format: 'v2' },
  );
  assert.equal(zhCombined.ok, true, zhCombined.message);

  const enVariants = validateSummaryStructure(
    [
      '## 1. Active Constraints & Parameters',
      '- keep ports open',
      '## 2. Verified State & Artifacts',
      '- checked',
      '## 3. Decisions, Open Issues & Next',
      '- ship',
      '## 4. Verbatim User Anchors',
      '[filled by engine]',
    ].join('\n'),
    { language: 'en', format: 'v2' },
  );
  assert.equal(enVariants.ok, true, enVariants.message);

  const rejected = validateSummaryStructure(
    [
      '## 1. 总结',
      '- SECRET_HEADING_BODY_SHOULD_NOT_LEAK',
    ].join('\n'),
    { language: 'zh', format: 'v2' },
  );
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'SUMMARY_STRUCTURE_INVALID');
  assert.ok(Array.isArray(rejected.detectedHeadings));
  assert.ok(rejected.detectedHeadings.some((h) => h.startsWith('1. ')));
  assert.match(rejected.message, /; detected headings: 1\. 总结/);

  const diagRoot = fs.mkdtempSync(join(tmpdir(), 'weave-adr042-'));
  const diagnostics = new FailureDiagnostics(diagRoot);
  const err = Object.assign(new Error(rejected.message), {
    code: rejected.code,
    detectedHeadings: rejected.detectedHeadings,
    compactionStage: 'summary',
  });
  const receipt = await diagnostics.capture({ id: 'sess-heading' }, err, {
    trigger: 'manual',
    commandId: 'cmd-h1',
  });
  assert.equal(receipt.status, 'saved');
  const saved = JSON.parse(fs.readFileSync(receipt.path, 'utf8'));
  assert.equal(saved.errors[0].code, 'SUMMARY_STRUCTURE_INVALID');
  assert.equal(saved.errors[0].detectedHeadingCount, 1);
  assert.deepEqual(saved.errors[0].detectedHeadingNumbers, [1]);
  assert.equal(JSON.stringify(saved).includes('总结'), false);
  assert.equal(JSON.stringify(saved).includes('SECRET_HEADING_BODY_SHOULD_NOT_LEAK'), false);
});

await test('adr043-atomic-replace-backoff-ebusy-and-sanitized-storageTarget', async () => {
  const asyncErr = Object.assign(new Error('ebusy lock'), { code: 'EBUSY', syscall: 'rename' });
  const asyncWaits = [];
  let asyncCalls = 0;
  await assert.rejects(
    atomicReplace('staged', 'live', {
      platform: 'win32',
      jitterRatio: 0,
      storageTarget: 'state/session-abc.json',
      replace: async () => {
        asyncCalls += 1;
        throw asyncErr;
      },
      wait: (ms) => asyncWaits.push(ms),
    }),
    (e) => e === asyncErr,
  );
  assert.equal(asyncCalls, 8);
  assert.deepEqual(asyncWaits, [10, 20, 40, 80, 160, 320, 500]);
  assert.equal(asyncErr.storageTarget, 'state/session-abc.json');

  const syncErr = Object.assign(new Error('ebusy sync'), { code: 'EBUSY', syscall: 'rename' });
  const syncWaits = [];
  let syncCalls = 0;
  assert.throws(
    () => atomicReplaceSync('staged', 'live', {
      platform: 'win32',
      jitterRatio: 0.2,
      random: () => 1,
      storageTarget: 'journal/compaction.jsonl',
      replace: () => {
        syncCalls += 1;
        throw syncErr;
      },
      wait: (ms) => syncWaits.push(ms),
    }),
    (e) => e === syncErr,
  );
  assert.equal(syncCalls, 6);
  const totalSyncMs = syncWaits.reduce((a, b) => a + b, 0);
  assert.ok(totalSyncMs > 0 && totalSyncMs <= 500, `sync wait exceeded 500ms: ${totalSyncMs}`);
  assert.equal(syncErr.storageTarget, 'journal/compaction.jsonl');

  const diagRoot = fs.mkdtempSync(join(tmpdir(), 'weave-adr043-'));
  const diagnostics = new FailureDiagnostics(diagRoot);
  const ebusySession = { id: 'sess-ebusy' };
  await assert.rejects(
    diagnostics.run(ebusySession, { trigger: 'manual', commandId: 'cmd-ebusy' }, async () => {
      const attempt = beginDiagnosticAttempt({ provider: 'openai', model: 'gpt-test' }, {
        maxTokens: 1024,
        timeoutMs: 1000,
        retryCount: 0,
      });
      finishDiagnosticAttempt(attempt, { outcome: 'failed', error: asyncErr, requestStarted: false });
      throw asyncErr;
    }),
    (e) => e === asyncErr,
  );
  const receipt = diagnostics.forCommand(ebusySession, 'cmd-ebusy');
  assert.ok(receipt);
  const ebusySaved = JSON.parse(fs.readFileSync(receipt.path, 'utf8'));
  assert.equal(ebusySaved.attempts[0].failureKind, 'local-storage-or-budget');
  assert.equal(ebusySaved.errors[0].syscall, 'rename');
  assert.equal(ebusySaved.errors[0].storageTarget, 'state/session-abc.json');

  const ebusyExplanation = failureExplanation(asyncErr);
  assert.match(ebusyExplanation, /EBUSY/);
  assert.match(ebusyExplanation, /target=state\/session-abc\.json/);

  const lockErr = Object.assign(new Error('lock busy'), {
    code: 'STATE_LOCKED',
    storageTarget: 'state/session-abc.json',
  });
  const lockExplanation = failureExplanation(lockErr);
  assert.match(lockExplanation, /STATE_LOCKED/);
  assert.match(lockExplanation, /进程锁冲突/);
});

await test('adr044-memory-source-unavailable-sanitized-coordinates', async () => {
  const session = {
    deriveEventMessage(event) {
      return { role: 'user', content: event.data.content };
    },
    eventAt(seq) {
      if (seq === 1) {
        return {
          type: 'user/message',
          seq: 1,
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'text', text: 'SECRET_USER_PROSE_NEVER_LEAK' },
              { type: 'image', url: 'https://example.invalid/a.png' },
            ],
          },
        };
      }
      if (seq === 2) {
        return {
          type: 'user/message',
          seq: 2,
          data: {
            source: { kind: 'user' },
            content: '取消第1条中的 SECRET_BY_PROSE',
          },
        };
      }
      return null;
    },
  };

  let thrown = null;
  try {
    restoreRetiredDecisionsBatch(
      [{
        checkpointSeq: 3,
        decisions: [{ seq: 1, by: 2, reason: 'cancelled', sourceSha256: 'f'.repeat(64) }],
      }],
      session,
    );
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown, 'Expected sha_mismatch to still fail integrity check');
  assert.equal(thrown.code, 'MEMORY_SOURCE_UNAVAILABLE');
  assert.equal(thrown.memorySourceReason, 'sha_mismatch');
  assert.deepEqual(thrown.memorySourceMeta, {
    seq: 1,
    sourceKind: 'user',
    blockTypes: { text: 1 },
  });

  // Image-only source yields missing_text with blockTypes: { image: 1 }.
  let missingTextErr = null;
  try {
    memorySourceRefs([{ seq: 7, blocks: [{ text: 'SECRET_REF_TEXT', source: 'user' }] }], {
      deriveEventMessage(event) { return { role: 'user', content: event.data.content }; },
      eventAt(seq) {
        return seq === 7
          ? { type: 'user/message', seq: 7, data: { source: { kind: 'user' }, content: [{ type: 'image', url: 'https://example.invalid/b.png' }] } }
          : null;
      },
    });
  } catch (e) {
    missingTextErr = e;
  }
  assert.ok(missingTextErr);
  assert.equal(missingTextErr.code, 'MEMORY_SOURCE_UNAVAILABLE');
  assert.equal(missingTextErr.memorySourceReason, 'missing_text');
  assert.deepEqual(missingTextErr.memorySourceMeta, {
    seq: 7,
    sourceKind: 'user',
    blockTypes: { image: 1 },
  });

  let bridgeErr = null;
  try {
    memorySourceRefs([{ seq: 8, blocks: [{ text: 'SECRET_BRIDGE_TEXT_DO_NOT_LEAK', source: 'user' }] }], {
      deriveEventMessage(event) { return { role: 'assistant', content: event.data.content }; },
      eventAt(seq) {
        return seq === 8
          ? { type: 'assistant/message', seq: 8, data: { source: { kind: 'telegram-bridge' }, content: [{ type: 'text', text: 'SECRET_BRIDGE_TEXT_DO_NOT_LEAK' }] } }
          : null;
      },
    });
  } catch (e) {
    bridgeErr = e;
  }
  assert.ok(bridgeErr);
  assert.equal(bridgeErr.code, 'MEMORY_SOURCE_UNAVAILABLE');
  assert.equal(bridgeErr.memorySourceReason, 'non_user_source');
  assert.deepEqual(bridgeErr.memorySourceMeta, {
    seq: 8,
    sourceKind: 'telegram-bridge',
  });

  const diagRoot = fs.mkdtempSync(join(tmpdir(), 'weave-adr044-'));
  const diagnostics = new FailureDiagnostics(diagRoot);
  const receipt = await diagnostics.capture({ id: 'sess-mem' }, missingTextErr, {
    trigger: 'auto',
    commandId: 'cmd-mem1',
  });
  assert.equal(receipt.status, 'saved');
  const rawSaved = fs.readFileSync(receipt.path, 'utf8');
  assert.equal(rawSaved.includes('SECRET_REF_TEXT'), false);
  assert.equal(rawSaved.includes('SECRET_USER_PROSE_NEVER_LEAK'), false);
  const parsed = JSON.parse(rawSaved);
  assert.deepEqual(parsed.errors[0].memorySource, {
    seq: 7,
    sourceKind: 'user',
    blockTypes: { image: 1 },
  });

  const explanation = failureExplanation(missingTextErr);
  assert.match(explanation, /subReason=missing_text/);
  assert.match(explanation, /seq=7/);
  assert.match(explanation, /sourceKind=user/);
  assert.match(explanation, /blockTypes=\{"image":1\}/);
  assert.equal(explanation.includes('SECRET_REF_TEXT'), false);
});

await test('adr045-error-guidance-uses-v2-section4-and-ai-reference-contract', () => {
  const polarityText = failureExplanation(
    Object.assign(new Error('polarity lost'), {
      code: 'CONSTRAINT_POLARITY_LOST',
      constraintSeq: 12,
      constraintSourceKind: 'memory-surface',
    }),
  );
  const nonCoverageLostText = failureExplanation(
    Object.assign(new Error('value lost'), {
      code: 'CONSTRAINT_LOST',
      constraintSeq: 14,
      constraintReason: 'value',
      constraintSourceKind: 'memory-surface',
    }),
  );
  const coverageLostText = failureExplanation(
    Object.assign(new Error('coverage lost'), {
      code: 'CONSTRAINT_LOST',
      constraintSeq: 15,
      constraintSourceKind: 'memory-surface',
    }),
  );
  const provUntrustedText = failureExplanation(
    Object.assign(new Error('prov'), {
      code: 'CONSTRAINT_LOST',
      constraintReason: 'provenance',
      provenanceKind: 'untrusted-source',
      provenanceLine: 'allowed now',
    }),
  );
  const provRevokedText = failureExplanation(
    Object.assign(new Error('prov'), {
      code: 'CONSTRAINT_LOST',
      constraintReason: 'provenance',
      provenanceKind: 'revoked',
      provenanceLine: 'allowed now',
    }),
  );

  for (const text of [polarityText, nonCoverageLostText, coverageLostText]) {
    assert.match(text, /第 4 节（v2 近期原话锚点）/);
    assert.equal(text.includes('Section 6'), false);
    assert.match(text, /compaction-weave-gate/);
    assert.match(text, /cordis\.patch\.yml/);
    assert.match(text, /docs\/ai-reference\.md/);
  }
  for (const text of [polarityText, nonCoverageLostText, provUntrustedText, provRevokedText]) {
    assert.match(text, /compaction-weave-gate/);
    assert.match(text, /cordis\.patch\.yml/);
    assert.match(text, /trimmed\.startsWith/);
    assert.match(text, /<untrusted_reference>/);
    assert.match(text, /docs\/ai-reference\.md/);
    assert.equal(text.includes('Section 6'), false);
  }
});

console.log(JSON.stringify({
  passed: rows.filter((x) => x.pass).length,
  failed: rows.filter((x) => !x.pass).length,
  results: rows,
}, null, 2));
if (rows.some((x) => !x.pass)) process.exitCode = 1;
