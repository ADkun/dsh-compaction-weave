import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  auditCompaction,
  extractConstraintLines,
  negationsOf,
  scalarRequirement,
  sourceConstraintEvidence,
} from '../lib/audit.js';
import { dumpAuditRejection } from '../lib/audit-reject.js';
import { CompactionArchive } from '../lib/history.js';
import { CompactionJournal } from '../lib/journal.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';

const results = [];
async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Date.now() - started });
  } catch (error) {
    results.push({ name, pass: false, ms: Date.now() - started, error: error.message, stack: error.stack });
  }
}

const EN_HEADINGS = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);

function makeSummary(body = 'Preserved details.') {
  return EN_HEADINGS.map((h, i) => `${h}\n${i === 5 ? '[filled by engine]' : body}`).join('\n\n');
}

// [ARCHIVED v0.8.0 Step 2 A1: issue17 bare-modals & issue16-a0 avoid/double-neg moved to test/archived-regex/v080-prose-audit-cases.mjs]

// ────────────────────────────────────────────────── 3. Issue #16 A3: Duration units & Chinese date/ordinal exclusion

// [ARCHIVED v0.8.0 Step 2 A1: issue16-a3 duration months/years prose heuristics moved to test/archived-regex/v080-prose-audit-cases.mjs]

// ────────────────────────────────────────────────── 4. Issue #16 S1/S2 & H2: File modes & best-effort dir fsync

await test('issue16-s1-s2-h2-storage-modes-and-archive-dir-fsync', async () => {
  const root = await mkdtemp(join(process.env.WEAVE_TEST_ROOT ?? tmpdir(), 'weave-issue16-storage-'));
  try {
    // S1: audit-reject
    const rejectFile = await dumpAuditRejection({
      storageRoot: root,
      sessionId: 'sess-issue16-perm',
      compactionId: 'cmp-perm-1',
      code: 'CONSTRAINT_LOST',
      message: 'test reject record',
      modelRawText: 'raw candidate',
      auditedText: 'audited text',
      report: { kind: 'requirements', checked: 1, polarityFlips: 0, worstCoverage: 0, lost: [] },
      userMessages: [{ seq: 1, text: 'Keep rule A.' }],
    });
    assert.ok(rejectFile && rejectFile.endsWith('.json'));
    const rejectDir = dirname(rejectFile);

    // S2: journal async & sync
    const journal = new CompactionJournal({ root: join(root, 'journal') });
    const jAsyncFile = await journal.record({
      sessionId: 'sess-issue16-perm',
      compactionId: 'cmp-async-1',
      phase: 'started',
      startSeq: 0,
      endSeq: 5,
    });
    const jSyncFile = journal.recordSync({
      sessionId: 'sess-issue16-perm',
      compactionId: 'cmp-sync-1',
      phase: 'committing',
      startSeq: 0,
      endSeq: 5,
    });

    // H2: archive writeSpan + readSpan roundtrip (best-effort dir fsync never fails on Windows or POSIX)
    const archive = new CompactionArchive({ root: join(root, 'sessions') });
    const spanFile = await archive.writeSpan({
      sessionId: 'sess-issue16-perm',
      compactionId: 'cmp-span-1',
      entries: [
        { seq: 1, type: 'user/message', role: 'user', text: 'Preserve logs for 3 years.' },
      ],
    });
    assert.ok(spanFile && spanFile.endsWith('.jsonl.zstd'));
    const readBack = await archive.readSpan('sess-issue16-perm', 'cmp-span-1');
    assert.equal(readBack.ok, true);
    assert.equal(readBack.entries.length, 1);

    // On POSIX, verify actual on-disk 0o700 dirs and 0o600 files
    if (process.platform !== 'win32') {
      assert.equal((await stat(rejectDir)).mode & 0o777, 0o700);
      assert.equal((await stat(rejectFile)).mode & 0o777, 0o600);
      assert.equal((await stat(dirname(jAsyncFile))).mode & 0o777, 0o700);
      assert.equal((await stat(jAsyncFile)).mode & 0o777, 0o600);
      assert.equal((await stat(jSyncFile)).mode & 0o777, 0o600);
      assert.equal((await stat(dirname(spanFile))).mode & 0o777, 0o700);
      assert.equal((await stat(spanFile)).mode & 0o777, 0o600);
    }

    // Also assert source-level mode arguments across Windows & POSIX CI
    const [auditRejectSrc, journalSrc, historySrc] = await Promise.all([
      readFile(new URL('../lib/audit-reject.js', import.meta.url), 'utf8'),
      readFile(new URL('../lib/journal.js', import.meta.url), 'utf8'),
      readFile(new URL('../lib/history.js', import.meta.url), 'utf8'),
    ]);
    assert.match(auditRejectSrc, /mkdir\(dir,\s*\{\s*recursive:\s*true,\s*mode:\s*0o700\s*\}\)/);
    assert.match(auditRejectSrc, /writeFile\(file,\s*jsonText,\s*\{\s*encoding:\s*'utf8',\s*mode:\s*0o600\s*\}\)/);
    assert.match(journalSrc, /mkdir\(dir,\s*\{\s*recursive:\s*true,\s*mode:\s*0o700\s*\}\)/);
    assert.match(journalSrc, /open\(temp,\s*'wx',\s*0o600\)/);
    assert.match(journalSrc, /mkdirSync\(dirname\(file\),\s*\{\s*recursive:\s*true,\s*mode:\s*0o700\s*\}\)/);
    assert.match(journalSrc, /openSync\(temp,\s*'wx',\s*0o600\)/);
    assert.match(historySrc, /syncDirBestEffort/);
    assert.match(historySrc, /handle\.sync\(\)/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

console.log(
  JSON.stringify(
    {
      passed: results.filter((r) => r.pass).length,
      failed: results.filter((r) => !r.pass).length,
      results,
    },
    null,
    2,
  ),
);
if (results.some((r) => !r.pass)) process.exitCode = 1;
