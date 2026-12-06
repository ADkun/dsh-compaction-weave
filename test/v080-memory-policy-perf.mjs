import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { CompactionArchive } from '../lib/history.js';
import {
  memoryDecisionsForSource,
  memorySourceRefs,
  restoreMemorySource,
  restoreRetiredDecisions,
  restoreRetiredDecisionsBatch,
  selectMemoryMessages,
} from '../lib/memory-policy.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import { commitSnip, planSnip } from '../lib/snip.js';

const results = [];
async function test(name, fn) {
  const start = performance.now();
  try {
    const extra = await fn();
    results.push({
      name,
      pass: true,
      ms: Math.round(performance.now() - start),
      ...(extra && typeof extra === 'object' ? extra : {}),
    });
  } catch (error) {
    results.push({
      name,
      pass: false,
      ms: Math.round(performance.now() - start),
      error: error?.message ?? String(error),
      stack: error?.stack,
    });
  }
}

const msg = (seq, text, sourceKind = 'user', extra = {}) => ({
  seq,
  text,
  sourceKind,
  blocks: [{ type: 'text', text }],
  ...extra,
});

const retired = (selection) => selection.decisions.filter((d) => ['cancelled', 'superseded'].includes(d.reason));

await test('scale-5000-distinct-sentences-sub-500ms', () => {
  const messages = [];
  for (let i = 0; i < 2500; i++) {
    const text =
      i % 2 === 0
        ? `Keep service-${i} isolated on shard-${i % 19}. Preserve audit trail entry-${i} across restarts.`
        : `保持模块 ${i} 的配置快照不可变。确保记录编号 ${i} 在归档后可完整追溯。`;
    messages.push(msg(i, text));
  }
  const dupTargetSeq = messages.length;
  messages.push(msg(dupTargetSeq, 'Keep service-10 isolated on shard-10.'));
  const overrideOldSeq = messages.length;
  messages.push(msg(overrideOldSeq, 'Timeout must be 30 seconds.'));
  const overrideNewSeq = messages.length;
  messages.push(msg(overrideNewSeq, 'Timeout must be 90 seconds.'));
  const cancelTargetSeq = messages.length;
  messages.push(msg(cancelTargetSeq, '请生成全量迁移审计报告。'));
  const cancelBySeq = messages.length;
  messages.push(msg(cancelBySeq, '取消生成全量迁移。'));

  const t0 = performance.now();
  const selection = selectMemoryMessages(messages, { maxMessages: Infinity, maxTokens: Infinity });
  const elapsedMs = Number((performance.now() - t0).toFixed(2));

  assert.ok(elapsedMs < 500, `5000+ sentence selectMemoryMessages took ${elapsedMs}ms (>= 500ms)`);
  assert.equal(selection.active.length, 2502);
  assert.ok(!selection.active.some((m) => m.seq === overrideOldSeq));
  assert.ok(selection.active.some((m) => m.seq === overrideNewSeq && m.text.includes('90 seconds')));
  assert.ok(!selection.active.some((m) => m.seq === cancelTargetSeq || m.seq === cancelBySeq));
  assert.equal(selection.active.find((m) => m.seq === 10).text.trim(), 'Preserve audit trail entry-10 across restarts.');
  assert.ok(selection.decisions.some((d) => d.reason === 'duplicate' && d.seq === 10 && d.by === dupTargetSeq));
  assert.ok(selection.decisions.some((d) => d.reason === 'superseded' && d.seq === overrideOldSeq && d.by === overrideNewSeq));
  assert.ok(selection.decisions.some((d) => d.reason === 'cancelled' && d.seq === cancelTargetSeq && d.by === cancelBySeq));
  return { elapsedMs };
});

await test('semantic-equivalence-and-boundary-cases', () => {
  // 1. cancel.previous variants
  const adjPrev = selectMemoryMessages(
    [msg(0, '生成发布清单。'), msg(1, '取消上一条')],
    { maxMessages: Infinity, maxTokens: Infinity },
  );
  assert.deepEqual(adjPrev.active, []);
  assert.ok(adjPrev.decisions.some((d) => d.reason === 'cancelled' && d.seq === 0 && d.by === 1));
  assert.ok(adjPrev.decisions.some((d) => d.reason === 'cancellation-applied' && d.seq === 1));

  const prevEmpty = selectMemoryMessages(
    [msg(0, '生成发布清单。'), msg(1, '继续'), msg(2, '取消上一条')],
    { maxMessages: Infinity, maxTokens: Infinity },
  );
  assert.deepEqual(prevEmpty.active.map((m) => m.seq), [0]);
  assert.ok(prevEmpty.decisions.some((d) => d.reason === 'empty-continuation' && d.seq === 1));
  assert.ok(prevEmpty.decisions.some((d) => d.reason === 'cancellation-applied' && d.seq === 2));

  const missingPrevSeq = selectMemoryMessages(
    [msg(5, '算了。', 'user', { previousUserSeq: 2 }), msg(6, 'Keep tests green.')],
    { maxMessages: Infinity, maxTokens: Infinity },
  );
  assert.deepEqual(missingPrevSeq.active.map((m) => m.seq), [6]);
  assert.ok(missingPrevSeq.decisions.some((d) => d.reason === 'cancellation-applied' && d.seq === 5));

  const sameRowCancel = selectMemoryMessages(
    [msg(0, '保留环境变量配置。'), msg(1, '生成临时报告。算了，不用做了。')],
    { maxMessages: Infinity, maxTokens: Infinity },
  );
  assert.deepEqual(sameRowCancel.active.map((m) => m.seq), [0]);
  assert.ok(sameRowCancel.decisions.some((d) => d.reason === 'cancelled' && d.seq === 1 && d.by === 1));

  // 2. uniquePrefixPart: unique succeeds, ambiguous does not, conditional same-act causes ambiguity, 1-char exact only
  const uniquePrefix = selectMemoryMessages(
    [msg(0, '请将配置同步到生产网关服务器。'), msg(1, '取消请将配置同步到')],
    { maxMessages: Infinity, maxTokens: Infinity },
  );
  assert.deepEqual(uniquePrefix.active, []);

  const ambiguousPrefix = selectMemoryMessages(
    [msg(0, '同步配置到东区集群。'), msg(1, '同步配置到西区集群。'), msg(2, '取消同步配置到')],
    { maxMessages: Infinity, maxTokens: Infinity },
  );
  assert.deepEqual(ambiguousPrefix.active.map((m) => m.seq), [0, 1, 2]);
  assert.equal(retired(ambiguousPrefix).length, 0);

  // Conditional entry whose `act === cancel.target` MUST still count toward uniquePrefix ambiguity.
  const condAmbiguity = selectMemoryMessages(
    [msg(0, '当需要时，同步状态'), msg(1, '同步状态到灰度集群'), msg(2, '取消当需要时，同步状态')],
    { maxMessages: Infinity, maxTokens: Infinity },
  );
  // Also test exact act match on conditional line blocking an unconditional extension of the same target.
  const condExactAmbiguity = selectMemoryMessages(
    [msg(0, 'deploy build, if approved'), msg(1, 'deploy build, if approved extra'), msg(2, 'cancel deploy build, if approved')],
    { maxMessages: Infinity, maxTokens: Infinity },
  );
  assert.deepEqual(condAmbiguity.active.map((m) => m.seq), [0, 1, 2]);
  assert.deepEqual(condExactAmbiguity.active.map((m) => m.seq), [0, 1, 2]);

  const singleCharExact = selectMemoryMessages(
    [msg(0, '写'), msg(1, '写入日志'), msg(2, '取消写')],
    { maxMessages: Infinity, maxTokens: Infinity },
  );
  assert.deepEqual(singleCharExact.active.map((m) => m.seq), [1]);
  assert.deepEqual(retired(singleCharExact).map((d) => d.seq), [0]);

  // 3. sameAction canonical cancellation via byAction
  const canonicalCancel = selectMemoryMessages(
    [msg(0, 'Please build cache'), msg(1, 'Cancel the build cache')],
    { maxMessages: Infinity, maxTokens: Infinity },
  );
  assert.deepEqual(canonicalCancel.active, []);
  assert.deepEqual(retired(canonicalCancel).map((d) => [d.seq, d.by, d.reason]), [[0, 1, 'cancelled']]);

  // 4. Duplicate dedup semantics (!mayRevise vs mayRevise)
  const dupMixed = selectMemoryMessages(
    [msg(0, 'Keep API compatible.', 'user'), msg(1, 'Keep API compatible.', 'plugin:x')],
    { maxMessages: Infinity, maxTokens: Infinity },
  );
  assert.deepEqual(dupMixed.active.map((m) => [m.seq, m.sourceKind]), [[0, 'user']]);
  assert.deepEqual(dupMixed.decisions, [{ reason: 'duplicate', seq: 1, by: 0 }]);

  const dupPlugins = selectMemoryMessages(
    [msg(0, 'Run smoke suite.', 'plugin:x'), msg(1, 'Run smoke suite.', 'plugin:x')],
    { maxMessages: Infinity, maxTokens: Infinity },
  );
  assert.deepEqual(dupPlugins.active.map((m) => [m.seq, m.sourceKind]), [[1, 'plugin:x']]);
  assert.deepEqual(dupPlugins.decisions, [{ reason: 'duplicate', seq: 0, by: 1 }]);

  // 5. Overrides (sw with ineligible older question, cli, sc, fld) & chronological decision ordering
  const overrides = selectMemoryMessages(
    [
      msg(0, 'Should telemetry=true?'),
      msg(1, '--dry-run=true'),
      msg(2, 'Timeout must be 30 seconds.'),
      msg(3, 'log_level: info'),
      msg(4, 'telemetry=false'),
      msg(5, '--dry-run=false'),
      msg(6, 'Timeout must be 45 seconds.'),
      msg(7, 'log_level: debug'),
    ],
    { maxMessages: Infinity, maxTokens: Infinity },
  );
  assert.deepEqual(overrides.active.map((m) => m.seq), [4, 5, 6, 7]);
  assert.deepEqual(
    retired(overrides).map((d) => [d.seq, d.by, d.reason]),
    [
      [0, 4, 'superseded'],
      [1, 5, 'superseded'],
      [2, 6, 'superseded'],
      [3, 7, 'superseded'],
    ],
  );

  // Multi-bucket chronological order: seq 1 matches via byKey, seq 0 matches via byActionText; sorting by `order` preserves [0, 1] order.
  const multiOrder = selectMemoryMessages(
    [
      msg(0, 'Please build cache', 'user'),
      msg(1, 'Cancel build cache', 'plugin:x'),
      msg(2, 'Cancel build cache', 'user'),
    ],
    { maxMessages: Infinity, maxTokens: Infinity },
  );
  assert.deepEqual(multiOrder.active, []);
  assert.deepEqual(
    multiOrder.decisions.map((d) => [d.reason, d.seq, d.by]),
    [
      ['cancelled', 0, 2],
      ['duplicate', 1, 2],
      ['cancellation-applied', 2, undefined],
    ],
  );
});

await test('writespan-abort-timeout-and-attribution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-writespan-abort-'));
  try {
    const archive = new CompactionArchive({ root: join(root, 'arch-abort') });
    const sampleEntries = [{ seq: 0, type: 'user/message', role: 'user', text: 'hello' }];

    // 1. Pre-aborted AbortController rejects directly and writes nothing
    const ac = new AbortController();
    const abortErr = Object.assign(new Error('user cancelled'), { code: 'ABORTED' });
    ac.abort(abortErr);
    await assert.rejects(
      () => archive.writeSpan({ sessionId: 's-abort', compactionId: 'c-abort', entries: sampleEntries, signal: ac.signal }),
      (err) => err === abortErr,
    );
    assert.equal(existsSync(join(root, 'arch-abort')), false);

    // 2. TimeoutError rejects directly (not null)
    const timeoutErr = new DOMException('The operation was timed out', 'TimeoutError');
    const timeoutSignal = AbortSignal.abort(timeoutErr);
    await assert.rejects(
      () => archive.writeSpan({ sessionId: 's-timeout', compactionId: 'c-timeout', entries: sampleEntries, signal: timeoutSignal }),
      (err) => err === timeoutErr && err.name === 'TimeoutError',
    );

    // 3. Normal failures still return null
    const smallArchive = new CompactionArchive({ root: join(root, 'arch-small'), maxDecompressedBytes: 64 });
    assert.equal(
      await smallArchive.writeSpan({
        sessionId: 's-small',
        compactionId: 'c-small',
        entries: [{ seq: 0, type: 'user/message', role: 'user', text: 'x'.repeat(500) }],
      }),
      null,
    );
    const blockingFile = join(root, 'not-a-dir');
    await writeFile(blockingFile, 'occupied');
    const badRootArchive = new CompactionArchive({ root: blockingFile });
    assert.equal(
      await badRootArchive.writeSpan({ sessionId: 's-io', compactionId: 'c-io', entries: sampleEntries }),
      null,
    );

    // 4. span-commit / engine must not misattribute aborted real archive.writeSpan as ARCHIVE_FAILED
    const VALID_SUMMARY = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`)
      .map((h, i) => `${h}\n${i === 3 ? '[filled by engine]' : 'Verified diagnostics archived.'}`)
      .join('\n\n');

    const events = [];
    const surface = { nodes: [], replaceGeneration: 0 };
    const session = {
      id: `sess-${randomUUID()}`,
      surface,
      get seq() { return events.length; },
      eventAt: (seq) => events[seq],
      snapshotEvents: () => [...events],
      requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
      toolHistory: () => [],
      deriveEventMessage(e) {
        return e?.type === 'assistant/message' ? e.data.message : e?.type.endsWith('/message') ? e.data : undefined;
      },
      append(type, data, options = {}) {
        const e = { seq: events.length, type, data };
        events.push(e);
        if (options.surfaceOp === 'append') surface.nodes.push(e.seq);
        return e;
      },
    };
    const add = (text, role = 'user') =>
      session.append(
        `${role}/message`,
        role === 'assistant'
          ? { message: { id: randomUUID(), role, content: [{ type: 'text', text }], source: { kind: 'fixture' } } }
          : { id: randomUUID(), role, content: [{ type: 'text', text }], source: { kind: 'user' } },
        { surfaceOp: 'append' },
      );
    add('System.', 'system');
    add('Keep logs intact.');
    add('evidence '.repeat(1500), 'assistant');

    const measure = () => {
      const nodes = surface.nodes.map((seq) => ({
        seq,
        tokens: approxTokens(blocksToText(session.deriveEventMessage(events[seq])?.content)),
      }));
      return { nodes, totalTokens: nodes.reduce((n, x) => n + x.tokens, 0) };
    };
    const engine = new WeaveCompactionEngine(
      {
        on() {},
        provide() {},
        logger: { info() {}, warn() {} },
        sessions: { async flush() {} },
        tokenMeter: { measure },
        llm: {
          async resolveModelInfo() { return { contextWindow: 1000000 }; },
          async *stream() {
            yield { type: 'text-delta', text: VALID_SUMMARY };
            yield { type: 'finish', kind: 'stop' };
          },
        },
      },
      resolveConfig({ archiveDir: join(root, 'eng-arch'), language: 'en', preserveRecentMessages: 1 }).config,
    );
    engine.historyToolsAvailable = true;

    const acCompact = new AbortController();
    const realWriteSpan = engine.archive.writeSpan.bind(engine.archive);
    const abortMidWrite = Object.assign(new Error('compaction timed out during writeSpan'), { name: 'TimeoutError' });
    engine.archive.writeSpan = async (args) => {
      acCompact.abort(abortMidWrite);
      return realWriteSpan(args);
    };
    await assert.rejects(
      engine._compactRegionCore(surface.nodes[1], surface.nodes.at(-1), { session, options: { provider: 'p', model: 'm' } }, acCompact.signal, {
        manual: true,
        policy: engine.config,
      }),
      (err) => err === abortMidWrite && err.code !== 'ARCHIVE_FAILED',
    );
    engine.archive.writeSpan = async () => null;
    await assert.rejects(
      engine._compactRegionCore(surface.nodes[1], surface.nodes.at(-1), { session, options: { provider: 'p', model: 'm' } }, new AbortController().signal, {
        manual: true,
        policy: engine.config,
      }),
      (err) => err?.code === 'ARCHIVE_FAILED',
    );
    engine.dispose();

    // 5. commitSnip preserves surfaceMutated: true when writeSpan throws abort on span 2
    const sEvents = [];
    const sSurface = { nodes: [], replaceGeneration: 0 };
    const sSession = {
      id: `snip-${randomUUID()}`,
      surface: sSurface,
      get seq() { return sEvents.length; },
      eventAt: (seq) => sEvents[seq],
      snapshotEvents: () => [...sEvents],
      deriveEventMessage(e) {
        if (!e) return undefined;
        if (e.type === 'system/message') return e.data?.message;
        if (e.type === 'user/message') return e.data;
        if (e.type === 'assistant/message') return e.data?.message;
        if (e.type === 'tool/result') return e.data?.message;
        return undefined;
      },
      append(type, data, options = {}) {
        const event = {
          seq: sEvents.length,
          type,
          data,
          ...(Array.isArray(options.sourceEventSeqs) ? { sourceEventSeqs: [...options.sourceEventSeqs] } : {}),
        };
        sEvents.push(event);
        const op = options.surfaceOp;
        if (op?.op === 'replace') {
          const a = sSurface.nodes.indexOf(op.startSeq);
          const b = sSurface.nodes.indexOf(op.endSeq);
          sSurface.nodes.splice(a, b - a + 1, event.seq);
          sSurface.replaceGeneration += 1;
        } else if (op === 'append') {
          sSurface.nodes.push(event.seq);
        }
        return event;
      },
    };
    const tok = (n) => 'word '.repeat(n);
    sSession.append('turn/start', { turn: 1 });
    sSession.append('system/message', { message: { id: randomUUID(), role: 'system', content: [{ type: 'text', text: 'System' }], source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' });
    sSession.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Keep rule 1.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
    const call1Id = randomUUID();
    sSession.append('assistant/message', { message: { id: randomUUID(), role: 'assistant', content: [{ type: 'tool-call', id: call1Id, name: 'read_file', arguments: {} }] } }, { surfaceOp: 'append' });
    sSession.append('tool/result', { message: { id: randomUUID(), role: 'tool', toolCallId: call1Id, content: [{ type: 'text', text: tok(2500) }] } }, { surfaceOp: 'append' });
    sSession.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Keep rule 2.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
    const call2Id = randomUUID();
    sSession.append('assistant/message', { message: { id: randomUUID(), role: 'assistant', content: [{ type: 'tool-call', id: call2Id, name: 'bash', arguments: {} }] } }, { surfaceOp: 'append' });
    sSession.append('tool/result', { message: { id: randomUUID(), role: 'tool', toolCallId: call2Id, content: [{ type: 'text', text: tok(2500) }] } }, { surfaceOp: 'append' });
    sSession.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: `Tail 1 ${tok(3000)}` }], source: { kind: 'user' } }, { surfaceOp: 'append' });
    sSession.append('assistant/message', { message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text: `Reply 1 ${tok(3000)}` }] } }, { surfaceOp: 'append' });
    sSession.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: `Tail 2 ${tok(3000)}` }], source: { kind: 'user' } }, { surfaceOp: 'append' });
    sSession.append('assistant/message', { message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text: `Reply 2 ${tok(3000)}` }] } }, { surfaceOp: 'append' });

    const sMeasure = {
      nodes: sSurface.nodes.map((seq) => ({ seq, tokens: approxTokens(blocksToText(sSession.deriveEventMessage(sEvents[seq])?.content)) })),
      totalTokens: sSurface.nodes.reduce((n, seq) => n + approxTokens(blocksToText(sSession.deriveEventMessage(sEvents[seq])?.content)), 0),
    };
    const plan = planSnip(sSession, sMeasure, { keepRecentTurns: 2, keepRecentTokens: 8192 });
    assert.ok(plan && plan.spans.length === 2);

    const acSnip = new AbortController();
    const realSnipArchive = new CompactionArchive({ root: join(root, 'snip-arch') });
    let spanWrites = 0;
    const snipAbortErr = Object.assign(new Error('snip aborted on span 2'), { name: 'AbortError' });
    const abortOnSecondArchive = {
      writeSpan(args) {
        spanWrites += 1;
        if (spanWrites === 2) acSnip.abort(snipAbortErr);
        return realSnipArchive.writeSpan(args);
      },
      deleteSpan: (sid, cid) => realSnipArchive.deleteSpan(sid, cid),
    };
    await assert.rejects(
      commitSnip({ session: sSession, plan, archive: abortOnSecondArchive, signal: acSnip.signal }),
      (err) => err === snipAbortErr && err.surfaceMutated === true,
    );
    assert.ok(existsSync(join(root, 'snip-arch')), 'first committed span archive should exist');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

await test('multi-gen-projected-source-part-coordinates-survive-retired-replay', () => {
  const buildMiniSession = (seqEntries) => {
    const events = new Map(
      seqEntries.map(([seq, text]) => [
        seq,
        { seq, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } },
      ]),
    );
    return {
      eventAt: (seq) => events.get(seq),
      deriveEventMessage: (ev) => ev?.data,
    };
  };

  // Case A: Gen-1 duplicate trims leading sentence -> Gen-2 supersedes trailing sentence
  {
    const text1 = 'Keep API v1 compatible. Timeout must be 35 seconds.';
    const text2 = 'Keep API v1 compatible.';
    const text3 = 'Timeout must be 55 seconds.';
    const session = buildMiniSession([
      [1, text1],
      [2, text2],
      [3, text3],
    ]);
    const orig1 = msg(1, text1);
    const sel1 = selectMemoryMessages([orig1, msg(2, text2)], { maxMessages: Infinity, maxTokens: Infinity });
    const refs = memorySourceRefs(sel1.active, session);
    const ref1 = refs.find((r) => r.seq === 1);
    assert.ok(ref1, 'Gen-1 trimmed seq 1 must remain in active source refs');

    const restored1 = restoreMemorySource(orig1, ref1);
    const expectedStart = text1.indexOf(restored1.text);
    assert.ok(expectedStart > 0, 'Gen-1 trim must shift surviving sentence offset after start of message');

    const sel2 = selectMemoryMessages([restored1, msg(3, text3)], { maxMessages: Infinity, maxTokens: Infinity });
    const sup = sel2.decisions.find((d) => d.reason === 'superseded' && d.seq === 1 && d.by === 3);
    assert.ok(sup, 'Gen-2 must emit superseded decision for seq 1');
    assert.deepEqual(sup.sourcePart, { block: 0, start: expectedStart, end: text1.length });

    const persisted = memoryDecisionsForSource(sel2.decisions, session);
    const replayedBatch = restoreRetiredDecisionsBatch([{ checkpointSeq: 4, decisions: persisted }], session);
    const replayedSingle = restoreRetiredDecisions(persisted, session, 4);
    assert.equal(replayedBatch.length, 1);
    assert.equal(replayedBatch[0].seq, 1);
    assert.equal(replayedBatch[0].text, text1.slice(expectedStart));
    assert.equal(replayedSingle[0].text, text1.slice(expectedStart));
  }

  // Case B: Gen-1 duplicate trims leading sentence -> Gen-2 cancels trailing sentence
  {
    const text1 = '保持接口兼容。生成灰度报告。';
    const text2 = '保持接口兼容。';
    const text3 = '取消生成灰度报告。';
    const session = buildMiniSession([
      [1, text1],
      [2, text2],
      [3, text3],
    ]);
    const orig1 = msg(1, text1);
    const sel1 = selectMemoryMessages([orig1, msg(2, text2)], { maxMessages: Infinity, maxTokens: Infinity });
    const refs = memorySourceRefs(sel1.active, session);
    const ref1 = refs.find((r) => r.seq === 1);
    assert.ok(ref1, 'Gen-1 trimmed seq 1 must remain in active source refs');

    const restored1 = restoreMemorySource(orig1, ref1);
    const expectedStart = text1.indexOf('生成灰度报告。');
    assert.ok(expectedStart > 0);

    const sel2 = selectMemoryMessages([restored1, msg(3, text3)], { maxMessages: Infinity, maxTokens: Infinity });
    const cancelled = sel2.decisions.find((d) => d.reason === 'cancelled' && d.seq === 1 && d.by === 3);
    assert.ok(cancelled, 'Gen-2 must emit cancelled decision for seq 1');
    assert.deepEqual(cancelled.sourcePart, { block: 0, start: expectedStart, end: text1.length });

    const persisted = memoryDecisionsForSource(sel2.decisions, session);
    const replayedBatch = restoreRetiredDecisionsBatch([{ checkpointSeq: 4, decisions: persisted }], session);
    const replayedSingle = restoreRetiredDecisions(persisted, session, 4);
    assert.equal(replayedBatch.length, 1);
    assert.equal(replayedBatch[0].seq, 1);
    assert.equal(replayedBatch[0].text, '生成灰度报告。');
    assert.equal(replayedSingle[0].text, '生成灰度报告。');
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
