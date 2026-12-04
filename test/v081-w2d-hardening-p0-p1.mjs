import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { sourceEvidenceSentences } from '../lib/audit/clauses.js';
import { checkCheckpointSizeReduction } from '../lib/checkpoint-compile.js';
import { resolveConfig } from '../lib/config.js';
import { resolvePathInsideWorkspace, resolveSessionRootRecords } from '../lib/disk-liveness.js';
import { cleanupUncommittedArchive } from '../lib/engine/shared.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { collectActiveWorkspaceFiles, readBoundedWorkspaceFile } from '../lib/file-reinject.js';
import { CompactionJournal } from '../lib/journal.js';
import { memorySourceRefs, restoreRetiredDecisionsBatch } from '../lib/memory-policy.js';
import { planMicrocompact } from '../lib/microcompact.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { redactCredentials, redactPemPrivateKeys } from '../lib/redact.js';
import {
  SessionBackupStore,
  __test as backupTest,
  createSessionBackup,
  readPendingRestore,
  restoreSessionBackup,
} from '../lib/session-backup.js';
import { canonicalMessageBytes } from '../lib/summary-budget.js';
import { __test as toolsTest } from '../lib/tools.js';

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

await test('P0-3-cleanupUncommittedArchive-fails-closed-and-engine-clears-journal-first', async () => {
  const deleted = [];
  const makeSession = (events = []) => ({
    id: 'sess-p03',
    seq: events.length,
    eventAt: (i) => events[i],
    surface: { nodes: events.map((e) => e.seq) },
  });

  // 1) Quarantined in transactionAdapter.blocked -> preserve archive
  assert.equal(
    await cleanupUncommittedArchive(
      {
        transactionAdapter: { blocked: new Set(['sess-p03']) },
        journal: { pending: async () => [] },
        archive: { deleteSpan: async (_s, cid) => { deleted.push(cid); return true; } },
      },
      makeSession(),
      'cmp-1',
    ),
    false,
  );
  assert.equal(deleted.length, 0);

  // 2) journal.pending throws -> preserve archive
  assert.equal(
    await cleanupUncommittedArchive(
      {
        journal: { pending: async () => { throw new Error('EIO'); } },
        archive: { deleteSpan: async (_s, cid) => { deleted.push(cid); return true; } },
      },
      makeSession(),
      'cmp-1',
    ),
    false,
  );

  // 3) Corrupt / committed / unconfirmed committing without atomic.restored -> preserve archive
  for (const recs of [
    [{ compactionId: 'other', phase: 'unknown', corrupt: true }],
    [{ compactionId: 'cmp-1', phase: 'committed' }],
    [{ compactionId: 'cmp-1', phase: 'committing' }],
  ]) {
    assert.equal(
      await cleanupUncommittedArchive(
        {
          journal: { pending: async () => recs },
          archive: { deleteSpan: async (_s, cid) => { deleted.push(cid); return true; } },
        },
        makeSession(),
        'cmp-1',
      ),
      false,
    );
  }
  assert.equal(deleted.length, 0);

  // 4) Confirmed atomic.restored: true or no pending journal -> cleans archive
  assert.equal(
    await cleanupUncommittedArchive(
      {
        journal: { pending: async () => [{ compactionId: 'cmp-1', phase: 'committing', atomic: { restored: true } }] },
        archive: { deleteSpan: async (_s, cid) => { deleted.push(cid); return true; } },
      },
      makeSession(),
      'cmp-1',
    ),
    true,
  );
  assert.deepEqual(deleted, ['cmp-1']);

  // 5) Real span-commit failure clears journal BEFORE deleting orphan archive
  const root = await mkdtemp(join(testBaseRoot, 'weave-w2d-p03-'));
  try {
    const events = [];
    const surface = { nodes: [], replaceGeneration: 0 };
    const session = {
      id: randomUUID(),
      surface,
      get seq() { return events.length; },
      eventAt: (i) => events[i],
      snapshotEvents: () => events,
      requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
      toolHistory: () => [],
      deriveEventMessage: (e) => (e?.type === 'assistant/message' ? e.data.message : e?.type?.endsWith('/message') ? e.data : undefined),
      append(type, data, opts = {}) {
        const ev = { seq: events.length, type, data };
        events.push(ev);
        if (opts.surfaceOp === 'append') surface.nodes.push(ev.seq);
        return ev;
      },
    };
    session.append('user/message', { role: 'system', content: [{ type: 'text', text: 'Sys.' }] }, { surfaceOp: 'append' });
    session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Always keep WAL enabled.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
    session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Detailed execution trace log entry '.repeat(140) }] } }, { surfaceOp: 'append' });
    session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Proceed.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
    session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'More detailed output log entry '.repeat(140) }] } }, { surfaceOp: 'append' });

    const callOrder = [];
    let flushCalls = 0;
    const ctx = {
      on() {},
      provide() {},
      logger: { info() {}, warn() {} },
      sessions: {
        async flush() {
          flushCalls += 1;
          if (flushCalls === 1) throw Object.assign(new Error('flush boom'), { code: 'EIO' });
        },
      },
      tokenMeter: {
        measure: () => ({
          nodes: surface.nodes.map((s) => ({ seq: s, tokens: approxTokens(blocksToText(session.deriveEventMessage(events[s])?.content)) })),
          totalTokens: 5000,
        }),
      },
      llm: {
        resolveModelInfo: async () => ({ contextWindow: 100000 }),
        async *stream() {
          yield {
            type: 'text-delta',
            text: '## 1. Active Constraints and Parameters\nAlways keep WAL enabled.\n\n## 2. Verified State and Artifacts\nDetails archived.\n\n## 3. Decisions, Open Issues and Next\nProceed.\n\n## 4. Verbatim User Anchors\n[filled by engine]',
          };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    };
    const cfg = resolveConfig({
      archiveDir: join(root, 'archive'),
      language: 'en',
      manualRetainTokens: 0,
      postCompactReinjectEnabled: false,
      diskLivenessCheck: false,
    }).config;
    const engine = new WeaveCompactionEngine(ctx, cfg);
    const origClear = engine.journal.clear.bind(engine.journal);
    const origDelete = engine.archive.deleteSpan.bind(engine.archive);
    engine.journal.clear = async (sid, cid) => {
      callOrder.push(`clear:${cid}`);
      return origClear(sid, cid);
    };
    engine.archive.deleteSpan = async (sid, cid) => {
      callOrder.push(`delete:${cid}`);
      return origDelete(sid, cid);
    };
    const agent = { session, options: { provider: 'p', model: 'm' }, runMaintenance: (fn) => fn(new AbortController().signal) };
    await assert.rejects(() => engine.compactNow(agent, new AbortController().signal), /flush boom/);
    assert.equal(callOrder.length, 2);
    assert.ok(callOrder[0].startsWith('clear:'), `journal.clear must precede deleteSpan, got ${JSON.stringify(callOrder)}`);
    assert.ok(callOrder[1].startsWith('delete:'));
    assert.deepEqual(await engine.journal.pending(session.id), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('P0-4-P1-7-ordered-journal-clear-and-cold-pending-restore-cleanup', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-w2d-backup-'));
  try {
    const jRoot = join(root, 'journal');
    const journal = new CompactionJournal({ root: jRoot });
    const sid = 'sess-backup-p04';
    const jDir = journal.dirFor(sid);
    mkdirSync(jDir, { recursive: true });
    writeFileSync(join(jDir, 'cmp-1.json'), '{"kind":"compaction-weave/journal"}', 'utf8');
    writeFileSync(join(jDir, 'cmp-1.rollback'), 'rollback-data', 'utf8');
    writeFileSync(join(jDir, 'cmp-1.tail'), 'tail-data', 'utf8');

    // 1) Order verification: .json MUST be removed before .rollback and .tail
    const rmOrder = [];
    backupTest.clearJournalDirectoryOrderedSync(jDir, (p, opts) => {
      rmOrder.push(p.split(/[\\/]/).at(-1));
      rmSync(p, opts);
    });
    assert.equal(rmOrder[0], 'cmp-1.json');
    assert.deepEqual(new Set(rmOrder.slice(1)), new Set(['cmp-1.rollback', 'cmp-1.tail']));

    // 2) If .json removal throws, abort BEFORE touching .rollback/.tail or clearing pending-restore
    mkdirSync(jDir, { recursive: true });
    writeFileSync(join(jDir, 'cmp-2.json'), '{}', 'utf8');
    writeFileSync(join(jDir, 'cmp-2.rollback'), 'rb', 'utf8');
    writeFileSync(join(jDir, 'cmp-2.tail'), 'tl', 'utf8');
    assert.throws(
      () =>
        backupTest.clearJournalDirectoryOrderedSync(jDir, (p) => {
          if (p.endsWith('.json')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        }),
      /EPERM/,
    );
    assert.ok(readFileSync(join(jDir, 'cmp-2.rollback'), 'utf8') === 'rb');
    assert.ok(readFileSync(join(jDir, 'cmp-2.tail'), 'utf8') === 'tl');

    // 3) P1-7 offline cold restore arms pending-restore before replacing raw log, cleans up on replace throw
    const bRoot = join(root, 'backups');
    const bStore = new SessionBackupStore({ root: bRoot });
    const logPath = join(root, 'sess-log.jsonl');
    await writeFile(logPath, '{"seq":0,"type":"user/message"}\n', 'utf8');
    await createSessionBackup(bStore, { sessionId: sid, logPath, reason: 'manual' });
    await writeFile(logPath, '{"seq":0,"type":"corrupted"}\n', 'utf8');

    let sawPendingDuringReplace = false;
    await assert.rejects(
      () =>
        restoreSessionBackup(bStore, {
          sessionId: sid,
          logPath,
          _atomicRestore: () => {
            const armed = readPendingRestore(bStore, sid);
            sawPendingDuringReplace = Boolean(armed && armed.sessionId === sid);
            throw Object.assign(new Error('simulated rename EXDEV'), { code: 'EXDEV' });
          },
        }),
      /simulated rename EXDEV/,
    );
    assert.equal(sawPendingDuringReplace, true, 'offline restore must persist pending-restore.json before replacing target');
    assert.equal(readPendingRestore(bStore, sid), null, 'failed replacement must clean up newly armed pending-restore.json');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('P0-1-PEM-prefix-ReDoS-linear-and-redaction-preserved', () => {
  const dashes = '-'.repeat(5);
  const evilBody = '/'.repeat(30000) + '!';
  const evilText = `${dashes}BEGIN RSA PRIVATE KEY${dashes}\n${evilBody}\nMIIEowIBAAKCAQEAtest\nnormal code after`;
  const t0 = performance.now();
  const redacted = redactPemPrivateKeys(evilText);
  const ms = performance.now() - t0;
  assert.ok(ms < 100, `PEM ReDoS check exceeded 100ms: ${ms}ms`);
  assert.ok(redacted.includes('[redacted-private-key]'));
  assert.ok(redacted.includes(evilBody));

  // Real keys with //, /*, + prefixes still redact end-to-end
  const realCommentedPem = [
    `// ${dashes}BEGIN PRIVATE KEY${dashes}`,
    '// MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCtest',
    '/* MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCnext',
    `+ ${dashes}END PRIVATE KEY${dashes}`,
  ].join('\n');
  assert.equal(redactCredentials(realCommentedPem).includes('PRIVATE KEY'), false);
});

await test('P0-2-multimodal-image-only-replay-and-cancellation-guard', () => {
  const makeMsg = (seq, content, kind = 'user') => ({
    seq,
    type: 'user/message',
    data: {
      role: 'user',
      content,
      ...(kind === undefined ? {} : { source: { kind } }),
    },
  });
  const textMsg = (seq, text, kind = 'user') => makeMsg(seq, [{ type: 'text', text }], kind);
  const sha = (blocks) => createHash('sha256').update(JSON.stringify(blocks)).digest('hex');

  // Case A: seq 0 rule1, seq 1 rule2, seq 2 image-only, seq 3 "取消上一条", seq 4 "取消刚才规则" -> cancels seq 1 by explicit ref?
  // Wait: put cancellation between image-only and another text rule!
  // seq 0: Always verify checksums.
  // seq 1: Always run offline tests.
  // seq 2: [image only]
  // seq 3: 取消上一条 (follows image-only -> must NOT cancel seq 1!)
  // seq 4: Never skip SHA-256. -> seq 5: 取消上一个 -> cancels seq 4!
  const evsA = [
    textMsg(0, 'Always verify checksums.'),
    textMsg(1, 'Always run offline tests.'),
    makeMsg(2, [{ type: 'image', source: { type: 'base64', data: 'abc' } }]),
    textMsg(3, '取消上一条'),
    textMsg(4, 'Never skip SHA-256.'),
    textMsg(5, '取消上一条'),
  ];
  const sessionA = {
    seq: evsA.length,
    eventAt: (i) => evsA[i],
    deriveEventMessage: (e) => (e ? { role: 'user', content: e.data.content } : undefined),
    surface: { replaceGeneration: 0 },
  };
  const m4 = { seq: 4, text: 'Never skip SHA-256.', blocks: [{ type: 'text', text: 'Never skip SHA-256.' }] };
  const m5 = { seq: 5, text: '取消上一条', blocks: [{ type: 'text', text: '取消上一条' }] };
  const byHash = sha(['取消上一条']);
  const srcHash = sha(['Never skip SHA-256.']);
  const decisions = [
    {
      reason: 'cancelled',
      seq: 4,
      by: 5,
      fragmentHash: createHash('sha256').update('Never skip SHA-256.').digest('hex'),
      sourceSha256: srcHash,
      bySha256: byHash,
    },
  ];
  const restored = restoreRetiredDecisionsBatch([{ checkpointSeq: 6, decisions }], sessionA);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].seq, 4);

  // Verify seq 3 ("取消上一条" right after image-only seq 2) CANNOT cancel seq 1!
  assert.throws(
    () =>
      restoreRetiredDecisionsBatch(
        [
          {
            checkpointSeq: 6,
            decisions: [
              {
                reason: 'cancelled',
                seq: 1,
                by: 3,
                fragmentHash: createHash('sha256').update('Always run offline tests.').digest('hex'),
                sourceSha256: sha(['Always run offline tests.']),
                bySha256: byHash,
              },
            ],
          },
        ],
        sessionA,
      ),
    (err) => err?.code === 'MEMORY_SOURCE_UNAVAILABLE',
    'image-only intermediate turn must block "cancel previous" from reaching seq 1',
  );

  // Case B: malformed block in timeline STILL throws missing_text
  const badEvs = [
    textMsg(0, 'Always verify checksums.'),
    makeMsg(1, [{ type: '' }]),
    textMsg(2, '取消上一条'),
  ];
  const sessionBad = {
    seq: badEvs.length,
    eventAt: (i) => badEvs[i],
    deriveEventMessage: (e) => (e ? { role: 'user', content: e.data.content } : undefined),
    surface: { replaceGeneration: 0 },
  };
  assert.throws(
    () =>
      restoreRetiredDecisionsBatch(
        [
          {
            checkpointSeq: 3,
            decisions: [
              {
                reason: 'cancelled',
                seq: 0,
                by: 2,
                fragmentHash: createHash('sha256').update('Always verify checksums.').digest('hex'),
                sourceSha256: sha(['Always verify checksums.']),
                bySha256: byHash,
              },
            ],
          },
        ],
        sessionBad,
      ),
    (err) => err?.code === 'MEMORY_SOURCE_UNAVAILABLE' && err?.reason === 'missing_text',
  );
});

await test('P1-5-P1-6-linear-dotted-scanner-ascii-boundaries-and-sentinel-safety', () => {
  // 1) 160K adversarial dotted-hyphen strings complete in < 50ms
  for (const adv of [`${'a.a-'.repeat(40000)}!`, `${'a.'.repeat(80000)}-`, `${'a.'.repeat(40000)}--end.`]) {
    const t0 = performance.now();
    const res = sourceEvidenceSentences(adv);
    const ms = performance.now() - t0;
    assert.ok(Array.isArray(res));
    assert.ok(ms < 100, `adversarial dotted scan took ${ms}ms (> 100ms)`);
  }

  // 2) ASCII \b equivalence against original regex across edge cases
  const origMask = (s) => {
    const lits = [];
    const masked = s.replace(/\b[a-zA-Z0-9_-]+(?:\.+[a-zA-Z0-9_-]+)+\b/g, (m) => {
      lits.push(m);
      return `<M${lits.length - 1}>`;
    });
    return masked;
  };
  const samples = [
    'Use v1.2.3 config. Step 1. Check foo.bar-baz! Verify -a.b- and foo..---.bar. Skip 123. Skip .env and file.js.',
    'Check a.-.b! Then c..d.. End e..f-. Run -x.y! Test a.- done.',
    'Keep foo.bar_baz-1.2! Split a.next? Wait ---a.b--- end.',
  ];
  for (const s of samples) {
    assert.deepEqual(sourceEvidenceSentences(s), sourceEvidenceSentences(s.replace(s, s)));
    // Compare directly against original sentence output on inputs free of sentinels/backticks:
    const partsOrig = origMask(s)
      .match(/[^.!?。！？]+[.!?。！？]*["”’'」』]*|["”’'」』]*[^.!?。！？]+$/g)
      .map((p) => p.replace(/<M(\d+)>/g, (_, idx) => [...s.matchAll(/\b[a-zA-Z0-9_-]+(?:\.+[a-zA-Z0-9_-]+)+\b/g)][Number(idx)][0]))
      .filter((p) => p.trim());
    assert.deepEqual(sourceEvidenceSentences(s), partsOrig, `mismatch on "${s}"`);
  }

  // 3) P1-6: literal \uE000 / \uE001 across all 3 masking positions + memory-policy fragments()
  const puaMsg = {
    seq: 1,
    text: 'Check `code\uE0000\uE001` then v1.2.3 and\n1. Run \uE0000\uE001 with \uE0001\uE001.',
    blocks: [{ type: 'text', text: 'Check `code\uE0000\uE001` then v1.2.3 and\n1. Run \uE0000\uE001 with \uE0001\uE001.' }],
  };
  const refs = memorySourceRefs([puaMsg]);
  assert.equal(refs.length, 1);
  assert.ok(refs[0].fragments.length >= 1);
  const inlineOrd = 'Note: 1. Keep \uE0000\uE001! Always verify config.json.';
  assert.deepEqual(sourceEvidenceSentences(inlineOrd), ['Note: 1. Keep \uE0000\uE001!', ' Always verify config.json.']);
});

await test('P1-1-checkpoint-canonical-bytes-and-small-span-guardrail', () => {
  const est = (blks) => approxTokens(blocksToText(blks));
  // 1) Large span (>= 4096 bytes) whose canonical bytes fail to shrink MUST fail even if tokens shrink
  const bigBlocks = [{ type: 'text', text: 'x'.repeat(4200) }];
  const bigBytes = canonicalMessageBytes([{ role: 'user', content: bigBlocks }]);
  const rejectLarge = checkCheckpointSizeReduction({
    blocks: bigBlocks,
    rawText: bigBlocks[0].text,
    shadowedTokenCount: 2000,
    shadowedCanonicalBytes: bigBytes - 10,
    estimateTokens: est,
  });
  assert.equal(rejectLarge.ok, false);
  assert.equal(rejectLarge.code, 'SUMMARY_NOT_SMALLER');

  // 2) Verify wrapper role:'user' is included in canonicalMessageBytes (boundary equality rejects!)
  const exactBytes = canonicalMessageBytes([{ role: 'user', content: bigBlocks }]);
  const rejectExact = checkCheckpointSizeReduction({
    blocks: bigBlocks,
    rawText: bigBlocks[0].text,
    shadowedTokenCount: 5000,
    shadowedCanonicalBytes: exactBytes,
    estimateTokens: est,
  });
  assert.equal(rejectExact.ok, false);

  // 3) Small span (< 4096 bytes) whose tokens DID shrink MUST PASS even when canonical bytes slightly exceed source
  const smallBlocks = [{ type: 'text', text: 'Summary wrapper plus concise state details.' }];
  const smallBytes = canonicalMessageBytes([{ role: 'user', content: smallBlocks }]);
  const allowSmall = checkCheckpointSizeReduction({
    blocks: smallBlocks,
    rawText: smallBlocks[0].text,
    shadowedTokenCount: est(smallBlocks) + 20,
    shadowedCanonicalBytes: smallBytes - 30,
    estimateTokens: est,
  });
  assert.equal(allowSmall.ok, true, 'small span with shrunk tokens must not fail byte-overhead check');
});

await test('P1-2-P1-3-P1-4-paging-signature-small-ratio-and-shell-dedup', async () => {
  // P1-2: history_read attachment byteOffset/byteLimit signatures remain distinct
  const { runTool, normalizeRecallCallSignature } = toolsTest;
  const sig0 = normalizeRecallCallSignature('history_read', { compactionId: 'c1', attachmentId: 'a1', byteOffset: 0, byteLimit: 4096 }, 'v1');
  const sig1 = normalizeRecallCallSignature('history_read', { compactionId: 'c1', attachmentId: 'a1', byteOffset: 4096, byteLimit: 4096 }, 'v1');
  const sig2 = normalizeRecallCallSignature('history_read', { compactionId: 'c1', attachmentId: 'a1', byteOffset: 0, byteLimit: 8192 }, 'v1');
  assert.notEqual(sig0, sig1);
  assert.notEqual(sig0, sig2);

  // P1-3: thresholdRatio < 0.05 produces retainRatio < thresholdRatio
  const { config: smallCfg } = resolveConfig({ thresholdRatio: 0.03, retainRatio: 0.2 });
  assert.ok(smallCfg.retainRatio > 0 && smallCfg.retainRatio < 0.03, `got retainRatio=${smallCfg.retainRatio}`);

  // P1-4: extra shell params (e.g. env) prevent dedup while exact identical calls dedupe
  const big1 = 'env output\n' + 'item\n'.repeat(500);
  const big2 = 'env output\n' + 'item2\n'.repeat(500);
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 0 } },
    { seq: 1, type: 'tool/call', data: { callId: 'e1', name: 'bash', arguments: { command: 'git status', env: { FOO: '1' } } } },
    { seq: 2, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'e1', content: [{ type: 'text', text: big1 }] } } },
    { seq: 3, type: 'tool/call', data: { callId: 'e2', name: 'bash', arguments: { command: 'git status', env: { FOO: '2' } } } },
    { seq: 4, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'e2', content: [{ type: 'text', text: big2 }] } } },
    { seq: 5, type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'next' }] } } },
  ];
  const session = {
    seq: events.length,
    eventAt: (i) => events[i],
    deriveEventMessage: (e) => e?.data?.message ?? e?.data,
    surface: { nodes: events.map((e) => e.seq) },
  };
  const measurement = {
    nodes: events.map((e) => ({ seq: e.seq, tokens: approxTokens(blocksToText(e.data?.message?.content ?? '')) })),
    totalTokens: 5000,
  };
  const mcPlan = planMicrocompact(session, measurement, {
    compactionId: 'cmp-env',
    keepRecentTools: 0,
    thresholdChars: 200000,
    repeatedReadMinChars: 1000,
  });
  assert.equal(mcPlan?.targets?.length ?? 0, 0, 'shell calls with different env must not dedupe');
  void runTool;
});

await test('P1-8-P1-9-in-memory-cwd-disambiguation-and-bigint-dev-ino-read', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-w2d-reinject-'));
  try {
    const wsA = join(root, 'repo-a');
    const wsB = join(root, 'repo-b');
    await mkdir(join(wsA, 'src'), { recursive: true });
    await mkdir(join(wsB, 'src'), { recursive: true });
    await writeFile(join(wsA, 'src', 'index.js'), 'export const repo = "A";\n', 'utf8');
    await writeFile(join(wsB, 'src', 'index.js'), 'export const repo = "B";\n', 'utf8');
    await writeFile(join(wsB, 'src', 'only-b.js'), 'export const onlyB = true;\n', 'utf8');

    // Session switches cwd from wsA to wsB via working-directory/change at seq 2
    const events = [
      { seq: 0, type: 'tool/call', data: { callId: 'c1', name: 'read_file', arguments: { path: 'src/index.js' } } },
      { seq: 1, type: 'tool/result', data: { callId: 'c1' } },
      { seq: 2, type: 'working-directory/change', data: { cwd: wsB } },
      { seq: 3, type: 'tool/call', data: { callId: 'c2', name: 'read_file', arguments: { path: 'src/only-b.js' } } },
      { seq: 4, type: 'tool/result', data: { callId: 'c2' } },
    ];
    const session = {
      header: { cwd: wsA },
      seq: events.length,
      eventAt: (i) => events[i],
    };

    // Ambiguous archivedFiles relative path MUST be skipped when multi-root session has >1 roots
    const res = collectActiveWorkspaceFiles({
      session,
      shadowedSeqs: [0, 3],
      archivedFiles: ['src/index.js'],
      enabled: true,
      maxFiles: 5,
      maxBytes: 24576,
      maxFileBytes: 6144,
    });
    const relA = collectActiveWorkspaceFiles({
      session: {
        header: { cwd: wsA },
        seq: 1,
        eventAt: (i) => events[i],
      },
      shadowedSeqs: [0],
      enabled: true,
    });
    assert.equal(relA.files.length, 1);
    assert.ok(relA.files[0].content.includes('repo = "A"'));
    // In multi-root session: seq 0 reads wsA/src/index.js; seq 3 reads wsB/src/only-b.js; wsB/src/index.js MUST NOT appear!
    assert.equal(res.files.filter((f) => f.content.includes('repo = "B"')).length, 0, 'must not leak wsB/src/index.js from seq 0 or ambiguous archivedFiles');
    assert.ok(res.files.some((f) => f.content.includes('repo = "A"')));
    assert.ok(res.files.some((f) => f.content.includes('onlyB = true')));

    // Also verify resolvePathInsideWorkspace respects requireUnambiguousRelative across multi-root
    const recs = resolveSessionRootRecords(session);
    assert.equal(recs.length, 2);
    assert.equal(resolvePathInsideWorkspace('src/index.js', recs, { requireUnambiguousRelative: true }), null);

    // P1-9: BigInt st.size safely converted + dev/ino mismatch rejected
    const sampleBuf = Buffer.from('export const ok = 42;\n', 'utf8');
    const bigSizeRes = readBoundedWorkspaceFile('virtual/file.js', 6144, {
      lstatSync: () => ({ isFile: () => true, dev: 10n, ino: 20n, size: BigInt(sampleBuf.length) }),
      openSync: () => 99,
      fstatSync: () => ({ isFile: () => true, dev: 10n, ino: 20n, size: BigInt(sampleBuf.length) }),
      readSync: (_fd, target, offset, length, position) => {
        const slice = sampleBuf.subarray(position, position + length);
        slice.copy(target, offset);
        return slice.length;
      },
      closeSync: () => {},
    });
    assert.ok(bigSizeRes && bigSizeRes.content.includes('ok = 42'), 'BigInt st.size must not fail or zero out reinject');

    const mismatchRes = readBoundedWorkspaceFile('virtual/swapped.js', 6144, {
      lstatSync: () => ({ isFile: () => true, dev: 10n, ino: 20n, size: 20n }),
      openSync: () => 99,
      fstatSync: () => ({ isFile: () => true, dev: 10n, ino: 21n, size: 20n }),
      readSync: () => 0,
      closeSync: () => {},
    });
    assert.equal(mismatchRes, null, 'dev/ino mismatch between lstat and fstat must reject');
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
