import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  CONSECUTIVE_MISS_THRESHOLD,
  MIN_CACHE_PROBE_INPUT_TOKENS,
  RouteCacheHealthTracker,
  extractCacheReadTokens,
} from '../lib/cache-health.js';
import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { CompactionArchive, HISTORY_SNAPSHOT_WARNING, HISTORY_TOOLS } from '../lib/history.js';
import { boundMemoryQuotes, selectMemoryMessages } from '../lib/memory-policy.js';
import { planMicrocompact } from '../lib/microcompact.js';
import { buildCompactionInstruction, buildCompactionRepairBlock } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import { SessionMemoryManager } from '../lib/session-memory.js';
import { handleSummaryConfigRpc } from '../lib/summary-config.js';
import { buildSummaryRequest } from '../lib/summary-budget.js';
import { __test as toolsTest } from '../lib/tools.js';

const { runTool, createTurnRecallTracker } = toolsTest;
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(THIS_DIR, '..');
const baseRoot = process.env.WEAVE_TEST_ROOT ?? tmpdir();

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error?.message ?? String(error), stack: error?.stack });
  }
}

async function rmWithRetry(dir) {
  for (let i = 0; i < 6; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (i === 5 || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(err?.code)) throw err;
      await new Promise((r) => setTimeout(r, 80 * (i + 1)));
    }
  }
}

function makeFakeSession(eventsList, id = `s-${randomUUID()}`) {
  const bySeq = new Map(eventsList.map((e) => [e.seq, e]));
  const nodes = eventsList.map((e) => e.seq);
  return {
    id,
    seq: nodes.length > 0 ? Math.max(...nodes) + 1 : 0,
    surface: {
      nodes,
      replaceGeneration: 0,
      contentGeneration: 0,
    },
    eventAt: (seq) => bySeq.get(seq),
    deriveEventMessage: (event) => event?.data?.message ?? null,
    requestHeader: () => ({}),
  };
}

function makeMeasurement(session, defaultTokensPerNode = 1000) {
  const nodes = session.surface.nodes.map((seq) => {
    const ev = session.eventAt(seq);
    const txt = Array.isArray(ev?.data?.message?.content)
      ? ev.data.message.content.map((b) => b?.text ?? '').join('\n')
      : String(ev?.data?.message?.content ?? '');
    const tokens = Math.max(defaultTokensPerNode, Math.ceil(txt.length / 4));
    return { seq, tokens };
  });
  return {
    nodes,
    totalTokens: nodes.reduce((s, n) => s + n.tokens, 0),
    precision: 'heuristic',
  };
}

const HEADINGS_EN = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);

function validSummaryEn(extra = 'Recorded state.', userBody = '[filled by engine]') {
  const placeholderIdx = HEADINGS_EN.length === 4 ? 3 : 5;
  return HEADINGS_EN.map((h, i) => `${h}\n${i === placeholderIdx ? userBody : extra}`).join('\n\n');
}

// ── M1: history_read batch seqs, throughput caps & full:true guard, history_search ─

await test('m1-history-read-batch-seqs-and-cross-span-cache', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-v071-m1-batch-'));
  try {
    const archive = new CompactionArchive({ root: join(root, 'archive') });
    const sid = 'session-batch';
    await archive.writeSpan({
      sessionId: sid,
      compactionId: 'cmp-1',
      entries: [
        { seq: 10, type: 'user/message', role: 'user', text: 'First rule alpha' },
        { seq: 11, type: 'assistant/message', role: 'assistant', text: 'Ack alpha' },
        { seq: 12, type: 'tool/result', role: 'tool', text: 'Tool result twelve' },
      ],
    });
    await archive.writeSpan({
      sessionId: sid,
      compactionId: 'cmp-2',
      entries: [
        { seq: 20, type: 'user/message', role: 'user', text: 'Second rule beta' },
        { seq: 21, type: 'tool/result', role: 'tool', text: 'Tool result twenty-one' },
      ],
    });

    let readCalls = 0;
    const wrappedStore = {
      listSpans: (...a) => archive.listSpans(...a),
      readSpan: async (s, cid, ...rest) => {
        readCalls += 1;
        return archive.readSpan(s, cid, ...rest);
      },
      findSpanBySeq: (s, q) => wrappedStoreFind(s, q),
    };
    async function wrappedStoreFind(s, q) {
      const spans = await archive.listSpans(s);
      for (const sp of spans) {
        const res = await wrappedStore.readSpan(s, sp.compactionId);
        if (res.entries.some((e) => e.seq === q)) {
          return { found: true, compactionId: sp.compactionId, result: res, unreadable: [] };
        }
      }
      return { found: false, unreadable: [] };
    }

    // Single-span batch with duplicates preserves order & deduplicates, shares 1 warning header
    const singleSpanOut = await runTool(
      'history_read',
      wrappedStore,
      { compactionId: 'cmp-1', seqs: [12, 10, 12] },
      { session: { id: sid } },
    );
    assert.equal(readCalls, 1, 'same-span batch must read span once');
    const warningOccurrences = singleSpanOut.split(HISTORY_SNAPSHOT_WARNING).length - 1;
    assert.equal(warningOccurrences, 1, 'batch output must share one HISTORY_SNAPSHOT_WARNING header');
    assert.match(singleSpanOut, /batch read \(2\/2 seqs\)/);
    assert.ok(singleSpanOut.indexOf('seq 12 [tool/result]') < singleSpanOut.indexOf('seq 10 [user/message]'));

    // Cross-span batch without compactionId caches loaded spans across seqs
    readCalls = 0;
    const crossOut = await runTool(
      'history_read',
      wrappedStore,
      { seqs: [10, 21, 11, 999] },
      { session: { id: sid } },
    );
    assert.match(crossOut, /batch read \(3\/4 seqs\)/);
    assert.match(crossOut, /First rule alpha/);
    assert.match(crossOut, /Tool result twenty-one/);
    assert.match(crossOut, /Ack alpha/);
    assert.match(crossOut, /seq 999: not found/);
    const callsAfterFirst = readCalls;
    assert.ok(callsAfterFirst <= 6, `expected bounded span reads, got ${callsAfterFirst}`);

    // Damaged span warning surfaced in batch mode
    const damagedStore = {
      readSpan: async () => ({
        ok: false,
        reason: 'truncated',
        expected: 5,
        actual: 1,
        entries: [{ seq: 10, type: 'user/message', role: 'user', text: 'Partial recovered entry' }],
      }),
    };
    const damagedOut = await runTool(
      'history_read',
      damagedStore,
      { compactionId: 'cmp-dmg', seqs: [10, 11] },
      { session: { id: sid } },
    );
    assert.match(damagedOut, /INCOMPLETE/);
    assert.match(damagedOut, /Partial recovered entry/);
    assert.match(damagedOut, /seq 11: not found/);

    // Batch budget truncation preserves preview + slice hint
    const bigText = Array.from({ length: 400 }, (_, i) => `LINE_${i}: ${'x'.repeat(50)}`).join('\n');
    await archive.writeSpan({
      sessionId: sid,
      compactionId: 'cmp-big',
      entries: [
        { seq: 50, type: 'tool/result', role: 'tool', text: bigText },
        { seq: 51, type: 'user/message', role: 'user', text: 'Short tail note after big entry' },
      ],
    });
    const bigBatch = await runTool(
      'history_read',
      archive,
      { compactionId: 'cmp-big', seqs: [50, 51] },
      { session: { id: sid } },
    );
    assert.ok(bigBatch.length <= 32500, `batch response must honor hard cap, got ${bigBatch.length}`);
    assert.match(bigBatch, /truncated to fit batch budget/);
    assert.match(bigBatch, /Slice hint: history_read/);
    assert.match(bigBatch, /Short tail note after big entry/);

    // Empty seqs: [] treated as omitted (GPT strict schema compatibility)
    const emptySeqsSpan = await runTool(
      'history_read',
      archive,
      { compactionId: 'cmp-1', seqs: [], charOffset: 0, charLimit: 16000, pattern: '', attachmentId: '' },
      { session: { id: sid } },
    );
    assert.match(emptySeqsSpan, /# cmp-1 \(entries 1-3 of 3\)/);

    // Parameter mutual exclusions and max-8 cap
    assert.match(
      await runTool('history_read', archive, { compactionId: 'cmp-1', seq: 10, seqs: [10, 11] }, { session: { id: sid } }),
      /seqs cannot be combined with seq/,
    );
    assert.match(
      await runTool('history_read', archive, { compactionId: 'cmp-1', raw: true, seqs: [10] }, { session: { id: sid } }),
      /seqs cannot be combined with raw=true/,
    );
    assert.match(
      await runTool('history_read', archive, { compactionId: 'cmp-1', seqs: [10], pattern: 'foo' }, { session: { id: sid } }),
      /seqs cannot be combined with lineStart\/lineEnd\/pattern/,
    );
    assert.match(
      await runTool('history_read', archive, { compactionId: 'cmp-1', seqs: [1, 2, 3, 4, 5, 6, 7, 8, 9] }, { session: { id: sid } }),
      /at most 8 unique seqs/,
    );
    assert.match(
      await runTool('history_read', archive, { compactionId: 'cmp-1', seqs: [-1] }, { session: { id: sid } }),
      /non-negative safe integers/,
    );

    const readDef = HISTORY_TOOLS.find((t) => t.name === 'history_read');
    assert.equal(readDef.parameters.properties.limit.maximum, 40);
    assert.equal(readDef.parameters.properties.charLimit.maximum, 24000);
    assert.ok(readDef.parameters.properties.seqs);
  } finally {
    await rmWithRetry(root);
  }
});

await test('m1-history-read-throughput-caps-and-full-true-guard', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-v071-m1-caps-'));
  try {
    const archive = new CompactionArchive({ root: join(root, 'archive') });
    const sid = 'session-caps';
    const entries = [];
    for (let i = 1; i <= 50; i += 1) {
      entries.push({ seq: i, type: 'user/message', role: 'user', text: `Msg ${i} ${'a'.repeat(1800)}` });
    }
    const hugeReasoning = Array.from({ length: 1200 }, (_, i) => `R_STEP_${i}: reasoning line ${'z'.repeat(60)}`).join('\n');
    entries.push({
      seq: 51,
      type: 'assistant/message',
      role: 'assistant',
      text: 'Main final answer',
      blocks: [
        { type: 'reasoning', text: hugeReasoning },
        { type: 'text', text: 'Main final answer' },
      ],
    });
    const hugeText = Array.from({ length: 500 }, (_, i) => `BIG_${i}: ${'w'.repeat(60)}`).join('\n');
    entries.push({ seq: 52, type: 'tool/result', role: 'tool', text: hugeText });

    await archive.writeSpan({ sessionId: sid, compactionId: 'cmp-cap', entries });

    // Non-raw limit defaults to 12 and caps at 40; RAW_CHAR_BUDGET=24000 triggers early stop + nextOffset
    const pageDefault = await runTool('history_read', archive, { compactionId: 'cmp-cap', limit: 200 }, { session: { id: sid } });
    assert.match(pageDefault, /# cmp-cap \(entries 1-40 of 52\)/);
    assert.ok(pageDefault.length <= 26500, `page must stop near 24000 RAW_CHAR_BUDGET, got ${pageDefault.length}`);
    assert.match(pageDefault, /Next page: offset=13/);

    // raw=true caps limit at RAW_PAGE_LIMIT=10
    const rawPage = await runTool('history_read', archive, { compactionId: 'cmp-cap', raw: true, limit: 50 }, { session: { id: sid } });
    assert.match(rawPage, /# cmp-cap \(entries 1-10 of 52\) \[raw\]/);
    assert.ok(rawPage.length <= 26500);

    // onlySeq + full=true with huge reasoning block returns bounded head+tail preview instead of dumping 80k+
    const fullDump = await runTool('history_read', archive, { compactionId: 'cmp-cap', seq: 51, full: true }, { session: { id: sid } });
    assert.ok(fullDump.length < 15000, `onlySeq+full=true must return bounded preview, got ${fullDump.length}`);
    assert.match(fullDump, /rendered chars > 24000 cap, full=true/);
    assert.match(fullDump, /lineStart\/lineEnd/);

    // onlySeq + full=false over 16000 chars returns bounded preview
    const textDump = await runTool('history_read', archive, { compactionId: 'cmp-cap', seq: 52 }, { session: { id: sid } });
    assert.ok(textDump.length < 15000, `onlySeq > 16000 must return preview, got ${textDump.length}`);
    assert.match(textDump, /500 physical lines/);

    // GPT strict Schema compat: passing pattern/lineStart with default charOffset:0 & charLimit:16000|60000 and raw:false works
    for (const defaultLimit of [16000, 24000, 60000]) {
      const sliced = await runTool(
        'history_read',
        archive,
        { compactionId: 'cmp-cap', seq: 52, pattern: 'BIG_12:', raw: false, charOffset: 0, charLimit: defaultLimit, seqs: [] },
        { session: { id: sid } },
      );
      assert.match(sliced, /L13\*: BIG_12:/, `strict defaults with charLimit=${defaultLimit} must not trigger false conflict`);
    }

    // Explicit raw jsonChunk defaults to charLimit <= 24000
    const rawJsonChunk = JSON.parse(await runTool('history_read', archive, { compactionId: 'cmp-cap', seq: 52, raw: true, charLimit: 60000 }, { session: { id: sid } }));
    assert.equal(rawJsonChunk.jsonChunk.length, 24000);
    assert.equal(rawJsonChunk.nextCharOffset, 24000);
  } finally {
    await rmWithRetry(root);
  }
});

await test('m1-history-search-inline-short-line-numbers-batch-tip-and-safe-errors', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-v071-m1-search-'));
  try {
    const archive = new CompactionArchive({ root: join(root, 'archive') });
    const sid = 'session-search';
    const longHit = Array.from({ length: 120 }, (_, i) => `log line ${i} ${i === 42 ? 'CRITICAL_ANCHOR_BETA=7788' : 'filler padding text value here'}`).join('\n');
    await archive.writeSpan({
      sessionId: sid,
      compactionId: 'cmp-s',
      entries: [
        { seq: 1, type: 'user/message', role: 'user', text: 'CRITICAL_ANCHOR_ALPHA=9911 must stay enabled in staging.' },
        { seq: 2, type: 'tool/result', role: 'tool', text: longHit, tool: [{ kind: 'result', callId: 'c2' }] },
        { seq: 3, type: 'user/message', role: 'user', text: `Another long note with CRITICAL_ANCHOR_BETA ${'x'.repeat(2000)}` },
      ],
    });

    // Short hit is inlined cleanly with [complete entry; no follow-up history_read needed]
    const shortOut = await runTool('history_search', archive, { query: 'CRITICAL_ANCHOR_ALPHA' }, { session: { id: sid } });
    assert.match(shortOut, /\(L1\/1\)/);
    assert.match(shortOut, /\[complete entry; no follow-up history_read needed\]/);
    assert.match(shortOut, /CRITICAL_ANCHOR_ALPHA=9911 must stay enabled in staging\./);
    assert.doesNotMatch(shortOut, /Tip: fetch multiple hits/);

    // Long non-inlined hits report L<line>/<totalLines> and batch Tip
    const longOut = await runTool('history_search', archive, { query: 'CRITICAL_ANCHOR_BETA', contextChars: 400 }, { session: { id: sid } });
    assert.match(longOut, /\(L43\/120\)/);
    assert.match(longOut, /Tip: fetch multiple hits in one call with history_read\(\{ seqs: \[2, 3\] \}\)/);
    assert.ok(longOut.length <= 16500);

    // Search error must redact Windows/POSIX paths cleanly without leaking host path
    const errStore = {
      search: async () => {
        throw new Error('ENOENT open D:\\secret\\private\\repo\\file.jsonl failed');
      },
    };
    const errOut = await runTool('history_search', errStore, { query: 'anything' }, { session: { id: sid } });
    assert.match(errOut, /<redacted-path>/);
    assert.ok(!errOut.includes('D:\\secret\\private'));
  } finally {
    await rmWithRetry(root);
  }
});

// ── M2: microcompact read-only command dedup & memory-policy boilerplate dedup ─

await test('m2-microcompact-readonly-command-dedup-with-safety-exclusions', async () => {
  const bigOk1 = 'status ok\n' + 'M src/a.js\n'.repeat(300);
  const bigOk2 = 'status ok\n' + 'M src/b.js\n'.repeat(300);
  const bigErr = 'fatal: Error: AssertionError on src/c.js\n' + 'stack\n'.repeat(350);
  const bigNonZero = 'output ok looking lines\n'.repeat(260) + '\n[exit code: 1]';
  const bigWrite1 = 'wrote output '.repeat(260);
  const bigWrite2 = 'wrote output '.repeat(260);
  const bigHot = 'recent status '.repeat(260);

  const session = makeFakeSession([
    { seq: 0, type: 'turn/start', data: { turn: 0 } },
    // Pair 1: identical `git status` -> seq 2 superseded by seq 4 (not in hot tail)
    { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: { command: 'git status' } } },
    { seq: 2, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: bigOk1 }] } } },
    { seq: 3, type: 'tool/call', data: { callId: 'c2', name: 'bash', arguments: { command: 'git status' } } },
    { seq: 4, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: bigOk2 }] } } },

    // Pair 2: first call failed (isError / AssertionError) -> NEVER superseded by later identical call
    { seq: 5, type: 'tool/call', data: { callId: 'c3', name: 'rg', arguments: { pattern: 'foo', path: 'lib' } } },
    { seq: 6, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c3', isError: true, content: [{ type: 'text', text: bigErr }] } } },
    { seq: 7, type: 'tool/call', data: { callId: 'c4', name: 'rg', arguments: { path: 'lib', pattern: 'foo' } } },
    { seq: 8, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c4', content: [{ type: 'text', text: bigOk1 }] } } },
    { seq: 9, type: 'tool/call', data: { callId: 'c5', name: 'rg', arguments: { path: 'lib', pattern: 'foo' } } },
    { seq: 10, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c5', content: [{ type: 'text', text: bigOk2 }] } } },

    // Non-zero exit code with isError: false -> NEVER superseded
    { seq: 11, type: 'tool/call', data: { callId: 'c6', name: 'bash', arguments: { command: 'git diff' } } },
    { seq: 12, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c6', isError: false, content: [{ type: 'text', text: bigNonZero }] } } },
    { seq: 13, type: 'tool/call', data: { callId: 'c7', name: 'bash', arguments: { command: 'git diff' } } },
    { seq: 14, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c7', content: [{ type: 'text', text: bigOk2 }] } } },

    // Chained/mutating shell command -> NEVER deduped
    { seq: 15, type: 'tool/call', data: { callId: 'c8', name: 'bash', arguments: { command: 'ls && touch x' } } },
    { seq: 16, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c8', content: [{ type: 'text', text: bigWrite1 }] } } },
    { seq: 17, type: 'tool/call', data: { callId: 'c9', name: 'bash', arguments: { command: 'ls && touch x' } } },
    { seq: 18, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c9', content: [{ type: 'text', text: bigWrite2 }] } } },

    // Hot tail read-only commands (seq 20, 22, 24 are within last 4 successful tools; openTurn needs last user/assistant)
    { seq: 19, type: 'tool/call', data: { callId: 'c10', name: 'ls', arguments: { path: 'src' } } },
    { seq: 20, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c10', content: [{ type: 'text', text: bigHot }] } } },
    { seq: 21, type: 'tool/call', data: { callId: 'c11', name: 'ls', arguments: { path: 'src' } } },
    { seq: 22, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c11', content: [{ type: 'text', text: bigHot }] } } },
    { seq: 23, type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'continue' }] } } },
  ]);

  const measurement = makeMeasurement(session);
  const plan = planMicrocompact(session, measurement, {
    compactionId: 'cmp-mc',
    keepRecentTools: 4,
    thresholdChars: 200000, // disable Pass B so only Pass A runs cleanly
    repeatedReadMinChars: 2000,
  });

  assert.ok(plan);
  const targetedSeqs = new Set(plan.targets.map((t) => t.seq));
  assert.ok(targetedSeqs.has(2), 'earlier identical `git status` must be superseded');
  assert.ok(!targetedSeqs.has(4), 'latest `git status` must stay');
  assert.ok(!targetedSeqs.has(6), 'error output seq 6 must never be superseded');
  assert.ok(targetedSeqs.has(8), 'earlier successful `rg` seq 8 superseded by seq 10');
  assert.ok(!targetedSeqs.has(12), 'non-zero exit code seq 12 must NEVER be superseded');
  assert.ok(!targetedSeqs.has(16), 'chained/mutating shell command seq 16 must NEVER be deduped');
  assert.ok(!targetedSeqs.has(20), 'hot tail protected seq 20 must remain intact');

  const stub2 = plan.targets.find((t) => t.seq === 2).nextContent[0].text;
  assert.match(stub2, /Earlier read-only command \(git status\) at seq 2 superseded by seq 4/);
  assert.match(stub2, /history_read\(/);

  // Commands differing only by quoted whitespace must NOT dedupe
  const quoteSession = makeFakeSession([
    { seq: 0, type: 'turn/start', data: { turn: 0 } },
    { seq: 1, type: 'tool/call', data: { callId: 'q1', name: 'bash', arguments: { command: 'rg "foo  bar" lib' } } },
    { seq: 2, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'q1', content: [{ type: 'text', text: bigOk1 }] } } },
    { seq: 3, type: 'tool/call', data: { callId: 'q2', name: 'bash', arguments: { command: 'rg "foo bar" lib' } } },
    { seq: 4, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'q2', content: [{ type: 'text', text: bigOk2 }] } } },
    { seq: 5, type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'continue' }] } } },
  ]);
  const quotePlan = planMicrocompact(quoteSession, makeMeasurement(quoteSession), {
    compactionId: 'cmp-mc-quote',
    keepRecentTools: 0,
    thresholdChars: 200000,
    repeatedReadMinChars: 2000,
  });
  assert.equal(quotePlan?.targets?.length ?? 0, 0, 'quoted whitespace differences must NOT be deduped');
});

await test('m2-memory-policy-verbatim-boilerplate-dedup-preserves-differing-constraints', () => {
  const repeatedCatalog =
    '<available_skills>\n' +
    Array.from({ length: 10 }, (_, i) => `- skill_${i}: deterministic verification skill number ${i}`).join('\n') +
    '\n</available_skills>';
  const repeatedCheck = Array.from({ length: 78 }, (_, i) => `Policy Audit Check #${i + 1}: must verify checksum batch_${i + 1}.`).join('\n');

  const messages = [
    { seq: 1, text: repeatedCatalog, blocks: [{ type: 'text', text: repeatedCatalog }], sourceKind: 'user' },
    { seq: 2, text: 'Always set timeoutMs to 5000 in prod.', blocks: [{ type: 'text', text: 'Always set timeoutMs to 5000 in prod.' }], sourceKind: 'user' },
    { seq: 3, text: repeatedCheck, blocks: [{ type: 'text', text: repeatedCheck }], sourceKind: 'user' },
    { seq: 4, text: 'Always set timeoutMs to 6000 in staging.', blocks: [{ type: 'text', text: 'Always set timeoutMs to 6000 in staging.' }], sourceKind: 'user' },
    { seq: 5, text: repeatedCatalog, blocks: [{ type: 'text', text: repeatedCatalog }], sourceKind: 'user' },
    { seq: 6, text: repeatedCheck, blocks: [{ type: 'text', text: repeatedCheck }], sourceKind: 'user' },
  ];

  const sel = selectMemoryMessages(messages, { maxMessages: 32, maxTokens: 32000 });
  const keptSeqs = sel.preserved.map((m) => m.seq);
  assert.ok(!keptSeqs.includes(1), 'older duplicate skill catalog must be deduplicated');
  assert.ok(!keptSeqs.includes(3), 'older duplicate 78-line checklist must be deduplicated');
  assert.ok(keptSeqs.includes(2), 'unique constraint seq 2 must survive');
  assert.ok(keptSeqs.includes(4), 'differing staging constraint seq 4 must survive');
  assert.ok(keptSeqs.includes(5), 'latest skill catalog seq 5 must stay');
  assert.ok(keptSeqs.includes(6), 'latest checklist seq 6 must stay');
  assert.ok(sel.decisions.some((d) => d.reason === 'duplicate' && d.seq === 3 && d.by === 6));
});

// ── M3: Retry trailing content block, cR=0 observer, UI lightweight model tip ─

await test('m3-retry-places-repair-feedback-in-trailing-content-block', () => {
  const baseInput = {
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Keep port=8080 and retries=3.' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Understood.' }] },
    ],
  };
  const sharedOpts = {
    language: 'en',
    userMessages: [{ seq: 1, text: 'Keep port=8080 and retries=3.' }],
    previousSummary: null,
    targetChars: 3600,
    focusInstruction: 'preserve network config',
  };

  const req1 = buildSummaryRequest(baseInput, { ...sharedOpts, repairFeedback: null });
  const req2 = buildSummaryRequest(baseInput, {
    ...sharedOpts,
    repairFeedback: {
      code: 'CONSTRAINT_LOST',
      message: 'Missing retries=3',
      issues: [{ seq: 1, reason: 'value', line: 'retries=3' }],
    },
  });
  const req3 = buildSummaryRequest(baseInput, {
    ...sharedOpts,
    repairFeedback: { code: 'SUMMARY_NOT_SMALLER', message: 'Exceeds budget by 400 bytes', issues: [] },
  });

  // Never emit adjacent role:'user' messages
  for (let i = 1; i < req2.messages.length; i += 1) {
    assert.notEqual(`${req2.messages[i - 1].role}:${req2.messages[i].role}`, 'user:user');
  }
  const tail1 = req1.messages.at(-1);
  const tail2 = req2.messages.at(-1);
  const tail3 = req3.messages.at(-1);
  assert.equal(tail1.content.length, 1);
  assert.equal(tail2.content.length, 2);
  assert.equal(tail3.content.length, 2);
  assert.equal(tail2.content[0].text, tail1.content[0].text, 'Attempt 2 content[0] must be byte-identical to Attempt 1');
  assert.equal(tail3.content[0].text, tail1.content[0].text, 'Attempt 3 content[0] must be byte-identical to Attempt 1');
  assert.match(tail2.content[1].text, /previous attempt/i);
  assert.match(tail3.content[1].text, /SIZE BUDGET CONSTRAINT/);

  // Direct buildCompactionInstruction default compatibility preserved
  const inlineDirect = buildCompactionInstruction('en', {
    repairFeedback: { code: 'CONSTRAINT_LOST', message: 'm', issues: [] },
  });
  assert.match(inlineDirect, /previous attempt/i);
  assert.ok(buildCompactionRepairBlock({ repairFeedback: { code: 'SUMMARY_NOT_SMALLER', message: 'too big' } }).includes('SIZE BUDGET CONSTRAINT'));
});

await test('m3-cr0-adaptive-compact-observer-4-guards', () => {
  const tracker = new RouteCacheHealthTracker({ ttlMs: 60_000 });
  const route = 'relay-x/model-y';
  const t0 = 1_000_000;

  assert.equal(extractCacheReadTokens(undefined), null);
  assert.equal(extractCacheReadTokens({ inputTokens: 12000 }), null);
  assert.equal(extractCacheReadTokens({ prompt_tokens_details: { cached_tokens: 500 } }), 500);

  // Guard 1: short inputs < 8192 tokens ignored even with cacheRead=0
  tracker.recordObservation(route, {
    inputTokens: MIN_CACHE_PROBE_INPUT_TOKENS - 1,
    usage: { cacheReadTokens: 0 },
    preservePrefixCache: true,
    now: t0,
  });
  tracker.recordObservation(route, {
    inputTokens: 4000,
    usage: { cacheReadTokens: 0 },
    preservePrefixCache: true,
    now: t0 + 10,
  });
  assert.equal(tracker.shouldAdaptCompact(route, t0 + 20), false);

  // Guard 2: undefined cacheReadTokens field ignored (never triggers miss)
  tracker.recordObservation(route, {
    inputTokens: 20000,
    usage: { inputTokens: 20000, outputTokens: 500 },
    preservePrefixCache: true,
    now: t0 + 30,
  });
  tracker.recordObservation(route, {
    inputTokens: 20000,
    usage: { inputTokens: 20000, outputTokens: 500 },
    preservePrefixCache: true,
    now: t0 + 40,
  });
  assert.equal(tracker.shouldAdaptCompact(route, t0 + 50), false);

  // Guard 3: single cR=0 miss does NOT trigger; positive cache hit resets counter
  tracker.recordObservation(route, {
    inputTokens: 20000,
    usage: { cacheReadTokens: 0 },
    preservePrefixCache: true,
    now: t0 + 60,
  });
  assert.equal(tracker.shouldAdaptCompact(route, t0 + 70), false);
  tracker.recordObservation(route, {
    inputTokens: 20000,
    usage: { cacheReadTokens: 12000 },
    preservePrefixCache: true,
    now: t0 + 80,
  });
  assert.equal(tracker.shouldAdaptCompact(route, t0 + 90), false);

  // Consecutive >= 2 misses on large verbatim input triggers adapt
  for (let k = 0; k < CONSECUTIVE_MISS_THRESHOLD; k += 1) {
    tracker.recordObservation(route, {
      inputTokens: 25000,
      usage: { cacheReadTokens: 0 },
      preservePrefixCache: true,
      now: t0 + 100 + k * 10,
    });
  }
  assert.equal(tracker.shouldAdaptCompact(route, t0 + 120), true);

  // Guard 4: expires automatically after TTL so route can re-probe
  assert.equal(tracker.shouldAdaptCompact(route, t0 + 110 + 60_000 + 1), false);
});

await test('m3-ui-lightweight-model-tip-shows-only-when-following-session', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-v071-ui-'));
  try {
    const file = join(root, 'summary-config.json');
    await handleSummaryConfigRpc({ method: 'set', params: { provider: '', model: '', language: 'en' } }, file);

    let mod;
    let Section;
    let dictionaries;
    const states = [];
    const effects = [];
    let si = 0;
    let ei = 0;
    const React = {
      createElement: (type, props, ...children) => ({
        type,
        props: props ?? {},
        children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true),
      }),
      useState: (init) => {
        const idx = si++;
        if (!(idx in states)) states[idx] = init;
        return [states[idx], (v) => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
      },
      useEffect: (cb, deps) => {
        const idx = ei++;
        if (!effects[idx] || (deps && deps.length > 0)) effects[idx] = { cb, pending: true };
      },
    };
    const sandbox = {
      window: { __ModuleLoader__: { load: (d) => { mod = d.factory(() => React); } } },
      console,
      AbortController,
      setTimeout,
      clearTimeout,
      setInterval: () => {},
      clearInterval: () => {},
      fetch: async (_u, opts) => {
        const payload = JSON.parse(opts.body);
        const value = payload.method === 'models'
          ? { providers: [{ provider: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat' }] }] }
          : await handleSummaryConfigRpc(payload, file);
        return { status: 200, text: async () => JSON.stringify({ ok: true, value }) };
      },
    };
    vm.runInNewContext(readFileSync(join(ROOT_DIR, 'lib', 'client.js'), 'utf8'), sandbox);
    mod.apply({
      slots: { inject: (_n, cb) => cb(), register: (d, c) => { if (d.name === 'settings.section') Section = c; return () => {}; } },
      effect: (cb) => cb(),
      locale: { register: (_n, d) => { dictionaries = d; return () => {}; }, bind: () => (k) => dictionaries.en[k] },
    });

    const flush = async () => {
      si = 0;
      ei = 0;
      const tree = Section();
      for (const eff of effects) {
        if (eff?.pending) {
          eff.pending = false;
          eff.cb();
        }
      }
      await new Promise((r) => setTimeout(r, 25));
      si = 0;
      ei = 0;
      return Section();
    };
    const findById = (node, id) => {
      if (!node || typeof node !== 'object') return null;
      if (node.props?.id === id) return node;
      if (Array.isArray(node.children)) {
        for (const ch of node.children) {
          const hit = findById(ch, id);
          if (hit) return hit;
        }
      }
      return null;
    };

    let tree = await flush();
    await new Promise((r) => setTimeout(r, 25));
    tree = await flush();
    assert.ok(findById(tree, 'weave-lightweight-model-tip'), 'recommendation tip must appear when provider is following session');

    // Switch provider to independent model -> banner disappears
    const provSelect = findById(tree, 'weave-summary-provider');
    provSelect.props.onChange({ target: { value: 'deepseek' } });
    tree = await flush();
    assert.equal(findById(tree, 'weave-lightweight-model-tip'), null, 'recommendation tip must hide when independent provider is selected');
  } finally {
    await rmWithRetry(root);
  }
});

// ── M4: sessionMemoryMode: 'jit' lifecycle ──────────────────────────────────

await test('m4-jit-short-session-zero-calls-and-prefix-reuse-and-inflight', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-v071-m4-jit-'));
  try {
    let llmCalls = 0;
    const events = [
      { seq: 1, type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'Always keep strict_flag=true in runtime config.' }] } } },
      { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Acknowledged ' + 'detail '.repeat(350) }] } } },
      { seq: 3, type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'Next step: prepare deployment checklist.' }] } } },
      { seq: 4, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Prepared ' + 'steps '.repeat(350) }] } } },
      { seq: 5, type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'Proceed now.' }] } } },
    ];
    const session = makeFakeSession(events);
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      sessions: { async flush() {} },
      llm: {
        async resolveModelInfo() { return { contextWindow: 12000 }; },
        async *stream() {
          llmCalls += 1;
          yield { type: 'text-delta', text: validSummaryEn() };
          yield { type: 'finish', kind: 'stop', usage: { inputTokens: 100, outputTokens: 80 } };
        },
      },
      tokenMeter: {
        measure(s) {
          return makeMeasurement(s ?? session, 800);
        },
      },
    };
    const cfg = resolveConfig({
      archiveDir: join(root, 'archive'),
      sessionMemoryMode: 'jit',
      sessionMemoryCooldownMs: 0,
      thresholdRatio: 0.8,
      maxTokens: 1000,
      retainRatio: 0.15,
      language: 'en',
    }).config;

    const engine = new WeaveCompactionEngine(ctx, cfg);
    const agent = {
      session,
      options: { provider: 'p', model: 'm' },
      inbox: { nextStep: [], nextTurn: [] },
      status: 'idle',
    };

    // 1. Short session below high water (0.85 * threshold) -> 0 LLM calls
    const lowMeasure = { nodes: session.surface.nodes.map((seq) => ({ seq, tokens: 300 })), totalTokens: 1500, precision: 'heuristic' };
    const lowSched = await engine.sessionMemory.maybeSchedule({
      session,
      agent,
      measurement: lowMeasure,
      policy: cfg,
      triggerSource: 'agent-idle',
    });
    assert.equal(lowSched.scheduled, false);
    assert.equal(lowSched.reason, 'below-high-water');
    assert.equal(llmCalls, 0);

    // 2. Hit high-water -> schedules 1 background run; audit-reject silently falls back
    const hwMeasure = { nodes: session.surface.nodes.map((seq) => ({ seq, tokens: 1700 })), totalTokens: 8500, precision: 'heuristic' };
    const hwSched = await engine.sessionMemory.maybeSchedule({
      session,
      agent,
      measurement: hwMeasure,
      policy: cfg,
      triggerSource: 'turn-end',
    });
    assert.equal(hwSched.scheduled, true);
    const hwOut = await hwSched.promise;
    assert.equal(hwOut.ok, true);
    assert.equal(llmCalls, 1);

    // Append 1 small tail turn after JIT finished -> matchForSpan allowPrefixSplit: true matches 'prefix'
    events.push({ seq: 6, type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'Quick follow-up question?' }] } } });
    session.surface.nodes.push(6);
    const candidateSeqs = session.surface.nodes.slice(0, session.surface.nodes.length);
    const prefixMatch = engine.sessionMemory.matchForSpan(session, candidateSeqs, cfg, { allowPrefixSplit: true });
    assert.ok(prefixMatch && prefixMatch.mode === 'prefix');

    const preparedPrefix = engine._validateSessionMemoryReuse(session, prefixMatch, cfg, {
      budgetSpec: await engine._resolveSpec(agent, makeMeasurement(session, 800)),
    });
    assert.ok(preparedPrefix && preparedPrefix.fromSessionMemory === true);

    // 3. Concurrent in-flight JIT + waitForWithin while engine._busy holds session: must NOT self-abort!
    const mgr2 = new SessionMemoryManager(engine, { rateLimitCooldownMs: 0 });
    let resolvedCalls2 = 0;
    const fakeEntry = {
      controller: new AbortController(),
      cleared: false,
      session,
      sourceHash: prefixMatch.memory.sourceHash,
      policyFingerprint: prefixMatch.memory.policyFingerprint,
      coveredSeqs: [1, 2, 3, 4],
      startSeq: 1,
      coveredThroughSeq: 4,
      surfaceGeneration: session.surface.replaceGeneration,
      contentGeneration: session.surface.contentGeneration,
      promise: null,
    };
    fakeEntry.promise = new Promise((resolve) => {
      setTimeout(() => {
        resolvedCalls2 += 1;
        resolve({ ok: true });
      }, 25);
    });
    mgr2.inFlight.set('s-wait', fakeEntry);
    engine._busy.add(session);
    try {
      const waitRes = await mgr2.waitForWithin('s-wait', { timeoutMs: 500, expectedStartSeq: 1, session });
      assert.equal(waitRes.status, 'completed');
      assert.equal(resolvedCalls2, 1);
    } finally {
      engine._busy.delete(session);
      engine.dispose();
    }
  } finally {
    await rmWithRetry(root);
  }
});

await test('recall-loop-guard-progressive-brake-dedup-interleaving-and-archive-bump', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-v071-recall-guard-'));
  try {
    const archive = new CompactionArchive({ root: join(root, 'archive') });
    const sid = 'sess-recall-guard';
    const makeHit = (seq, tag) => ({
      seq,
      type: 'tool/result',
      role: 'tool',
      text: Array.from({ length: 80 }, (_, idx) => `row ${idx} ${idx === 10 ? tag : 'padding details here'}`).join('\n'),
      tool: [{ kind: 'result', callId: `call-${seq}` }],
    });
    await archive.writeSpan({
      sessionId: sid,
      compactionId: 'cmp-rg-1',
      entries: [
        { seq: 1, type: 'user/message', role: 'user', text: 'initial request' },
        makeHit(2, 'NEEDLE_A=101'),
        makeHit(3, 'NEEDLE_B=202'),
        makeHit(4, 'NEEDLE_C=303'),
        makeHit(5, 'NEEDLE_D=404'),
        makeHit(6, 'NEEDLE_E=505'),
        makeHit(7, 'NEEDLE_F=606'),
        { seq: 8, type: 'user/message', role: 'user', text: 'NEEDLE_SEARCH HIT_ONE ' + 'z'.repeat(1800) },
        { seq: 9, type: 'user/message', role: 'user', text: 'NEEDLE_SEARCH HIT_TWO ' + 'z'.repeat(1800) },
      ],
    });

    const events = [
      { seq: 0, type: 'user/message', data: { text: 'turn 1 question' } },
      { seq: 1, type: 'assistant/message', data: {} },
    ];
    const surface = { nodes: [0, 1], replaceGeneration: 1 };
    const session = {
      id: sid,
      surface,
      get seq() {
        return events.length;
      },
      eventAt: (i) => events[i],
    };
    const tracker = createTurnRecallTracker();

    // Call 1: search with multiple hits -> keeps Tip + suffix "(only if the excerpts above are insufficient)." and NO brake
    const c1 = await runTool('history_search', archive, { query: 'NEEDLE_SEARCH', contextChars: 200 }, { session }, tracker);
    assert.match(c1, /Tip: fetch multiple hits in one call with history_read\(\{ seqs: \[8, 9\] \}\) \(only if the excerpts above are insufficient\)\./);
    assert.doesNotMatch(c1, /\[Recall (budget|loop guard):/);

    // Duplicate exact search in same turn & archive version -> short-circuits cleanly with cached coords/summary
    const c1Dup = await runTool('history_search', archive, { query: '  needle_search ', contextChars: 200 }, { session }, tracker);
    assert.match(c1Dup, /^\[Already retrieved in this turn \(call #1\); reuse the earlier result above\./);
    assert.match(c1Dup, /Cached coords\/summary:/);

    // Call 2: distinct read -> zero recall brake, keeps clean tool result
    const c2 = await runTool('history_read', archive, { compactionId: 'cmp-rg-1', seq: 2, lineStart: 1, lineEnd: 20 }, { session }, tracker);
    assert.doesNotMatch(c2, /\[Recall (?:budget|loop guard):/);

    // Duplicate exact read -> short-circuits referencing call #2 with cached coords
    const c2Dup = await runTool('history_read', archive, { compactionId: 'cmp-rg-1', seq: 2, lineStart: 1, lineEnd: 20 }, { session }, tracker);
    assert.match(c2Dup, /^\[Already retrieved in this turn \(call #2\);/);
    assert.match(c2Dup, /Cached coords\/summary:/);

    // Call 3 -> single threshold loop guard fires at streak >= 3
    const c3 = await runTool('history_search', archive, { query: 'NEEDLE_A', contextChars: 200 }, { session }, tracker);
    assert.match(c3, /\[Recall loop guard: 3 consecutive history lookups in this turn\./);
    assert.doesNotMatch(c3, /Tip: fetch multiple hits/);

    const c4 = await runTool('history_read', archive, { compactionId: 'cmp-rg-1', seq: 3, lineStart: 1, lineEnd: 20 }, { session }, tracker);
    assert.match(c4, /\[Recall loop guard: 4 consecutive history lookups in this turn\./);

    const c5 = await runTool('history_read', archive, { compactionId: 'cmp-rg-1', seq: 4, lineStart: 1, lineEnd: 20 }, { session }, tracker);
    assert.match(c5, /\[Recall loop guard: 5 consecutive history lookups in this turn\./);
    assert.match(c5, /NEEDLE_C=303/);

    // Call 6 -> streak=6 still appends loop guard
    const c6 = await runTool('history_read', archive, { compactionId: 'cmp-rg-1', seq: 6, lineStart: 1, lineEnd: 20 }, { session }, tracker);
    assert.match(c6, /\[Recall loop guard: 6 consecutive history lookups in this turn\./);
    assert.match(c6, /NEEDLE_E=505/);

    // Guardrail 1: intervening non-history tool call resets consecutive streak back to 0!
    events.push({ seq: 2, type: 'tool/call', data: { name: 'bash', arguments: { command: 'npm test' } } });
    const cAfterBiz = await runTool('history_read', archive, { compactionId: 'cmp-rg-1', seq: 5, lineStart: 1, lineEnd: 20 }, { session }, tracker);
    assert.doesNotMatch(cAfterBiz, /\[Recall (budget|loop guard):/);
    assert.match(cAfterBiz, /NEEDLE_D=404/);

    // Guardrail 2: mid-turn archive version bump (replaceGeneration += 1) invalidates dedup & resets streak
    surface.replaceGeneration = 2;
    const c1AfterCompact = await runTool('history_read', archive, { compactionId: 'cmp-rg-1', seq: 2, lineStart: 1, lineEnd: 20 }, { session }, tracker);
    assert.doesNotMatch(c1AfterCompact, /Already retrieved in this turn/);
    assert.match(c1AfterCompact, /NEEDLE_A=101/);

    // New user/message turn resets counter and dedup set cleanly
    events.push({ seq: 3, type: 'user/message', data: { text: 'turn 2 question' } });
    const cNewTurn = await runTool('history_read', archive, { compactionId: 'cmp-rg-1', seq: 2, lineStart: 1, lineEnd: 20 }, { session }, tracker);
    assert.doesNotMatch(cNewTurn, /Already retrieved in this turn/);
    assert.doesNotMatch(cNewTurn, /\[Recall (budget|loop guard):/);
    assert.match(cNewTurn, /NEEDLE_A=101/);

    // 0-hit clean search uses non-authoritative guidance while unreadable archive keeps unreadable caveat verbatim
    const zeroClean = await runTool('history_search', archive, { query: 'NON_EXISTENT_ZZZ' }, { session }, tracker);
    assert.match(zeroClean, /^No literal match for "NON_EXISTENT_ZZZ" \(not proof it was never mentioned; retry with queries: \[\.\.\.\] combining entity\/person names, specific terms, or synonyms\)\.$/);

    const unreadableStore = {
      search: async () => ({
        hits: [],
        unreadable: [{ compactionId: 'cmp-broken', reason: 'checksum mismatch' }],
      }),
    };
    const zeroBroken = await runTool('history_search', unreadableStore, { query: 'NON_EXISTENT_UNREADABLE' }, { session }, tracker);
    assert.match(zeroBroken, /^No readable archived span contains "NON_EXISTENT_UNREADABLE"\./);
    assert.match(zeroBroken, /cmp-broken: checksum mismatch/);
    assert.doesNotMatch(zeroBroken, /try at most one distinct keyword/);
  } finally {
    await rmWithRetry(root);
  }
});

await test('recall-loop-guard-parallel-calls-increment-streak-atomically', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-v071-recall-parallel-'));
  try {
    const baseArchive = new CompactionArchive({ root: join(root, 'archive') });
    const sid = 'sess-recall-parallel';
    const makeHit = (seq, tag) => ({
      seq,
      type: 'tool/result',
      role: 'tool',
      text: Array.from({ length: 40 }, (_, idx) => `line ${idx} ${idx === 5 ? tag : 'parallel payload'}`).join('\n'),
      tool: [{ kind: 'result', callId: `pcall-${seq}` }],
    });
    await baseArchive.writeSpan({
      sessionId: sid,
      compactionId: 'cmp-par-1',
      entries: [
        { seq: 1, type: 'user/message', role: 'user', text: 'start parallel lookup' },
        makeHit(2, 'PAR_NEEDLE_2'),
        makeHit(3, 'PAR_NEEDLE_3'),
        makeHit(8, 'needle_parallel'),
        makeHit(9, 'needle_parallel'),
      ],
    });
    // Force overlapped async execution across all 3 calls launched simultaneously via Promise.all
    const delayedStore = {
      listSpans: (...a) => baseArchive.listSpans(...a),
      readSpan: async (...a) => {
        await new Promise((r) => setTimeout(r, 15));
        return baseArchive.readSpan(...a);
      },
      search: async (...a) => {
        await new Promise((r) => setTimeout(r, 15));
        return baseArchive.search(...a);
      },
    };
    const session = {
      id: sid,
      surface: { replaceGeneration: 1 },
      events: [{ seq: 1, type: 'user/message', data: { text: 'turn 1' } }],
    };
    const tracker = createTurnRecallTracker();
    const [r1, r2, r3] = await Promise.all([
      runTool('history_read', delayedStore, { compactionId: 'cmp-par-1', seq: 2, lineStart: 1, lineEnd: 20 }, { session }, tracker),
      runTool('history_read', delayedStore, { compactionId: 'cmp-par-1', seq: 3, lineStart: 1, lineEnd: 20 }, { session }, tracker),
      runTool('history_search', delayedStore, { query: 'needle_parallel', contextChars: 200 }, { session }, tracker),
    ]);
    assert.match(r1, /PAR_NEEDLE_2/);
    assert.match(r2, /PAR_NEEDLE_3/);
    assert.match(r3, /needle_parallel/);
    const brakes = [r1, r2, r3];
    assert.equal(brakes.filter((out) => /\[Recall loop guard: 3 consecutive history lookups/.test(out)).length, 1);
  } finally {
    await rmWithRetry(root);
  }
});

const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
