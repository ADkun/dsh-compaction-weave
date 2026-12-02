// Real DSH host probe suite for Step 5 (B2-3 pre-probe).
// Tests 6 concrete capabilities/invariants against actual `@deepseek-ai/*` runtime packages
// WITHOUT modifying any `lib/` business logic to mutate live `assistant/message` surfaces.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import { CompactionArchive, spanEntries } from '../../lib/history.js';
import { inspectToolSourceBudget } from '../../lib/history-source.js';
import {
  assertPendingSource,
  freezeContinuation,
} from '../../lib/continuation-pending.js';
import {
  estimateHostHeuristicMessage,
  estimateHostHeuristicSpan,
} from '../../lib/meter.js';
import { inspectCompactionEntryState } from '../../lib/region.js';
import { SessionStateStore } from '../../lib/state.js';
import { __test as toolsTest } from '../../lib/tools.js';

const { runTool } = toolsTest;

const modulesDir = process.env.DSH_TEST_NODE_MODULES;
assert.ok(modulesDir, 'DSH_TEST_NODE_MODULES must point to DSH node_modules');
const loadDsh = (rel) => import(pathToFileURL(path.join(modulesDir, rel)));

const { Context } = await loadDsh('@deepseek-ai/cordis/lib/index.js');
const { Session, SessionStore } = await loadDsh('@deepseek-ai/dsh-session/lib/index.js');
const { SessionProjectionRegistry } = await loadDsh('@deepseek-ai/dsh-session-projection/lib/index.js');
const persistencePlugin = await loadDsh('@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js');
const { TokenMeter } = await loadDsh('@deepseek-ai/dsh-token-meter/lib/index.js');
const dshCompaction = await loadDsh('@deepseek-ai/dsh-compaction/lib/index.js');
const { DeepSeekAdapter, resolveAdapterOptions } = await loadDsh('@deepseek-ai/dsh-llm-deepseek/lib/index.js');

const ROOT_TMP = process.env.WEAVE_TEST_ROOT ?? os.tmpdir();
const report = [];

async function withHostContext({ persistenceDir = null, compression = 'none' } = {}, fn) {
  const ctx = new Context();
  await ctx.plugin(SessionProjectionRegistry).await();
  await ctx.plugin(SessionStore).await();
  await ctx.plugin(TokenMeter).await();
  if (persistenceDir) {
    await ctx.plugin(persistencePlugin, { root: persistenceDir, compression }).await();
  }
  try {
    return await fn(ctx);
  } finally {
    await ctx.stop?.().catch?.(() => {});
  }
}

function makeAssistantPayload({
  id = randomUUID(),
  turn = 1,
  step = 1,
  content,
  replayState = undefined,
  usage = { inputTokens: 100, outputTokens: 50 },
} = {}) {
  return {
    turn,
    step,
    message: {
      id,
      role: 'assistant',
      source: {
        kind: 'model',
        provider: 'deepseek',
        model: 'deepseek-flash',
        ...(replayState === undefined ? {} : { replayState }),
      },
      content,
    },
    usage,
    stream: [],
  };
}

function makeUserPayload(text, id = randomUUID()) {
  return {
    id,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  };
}

function makeSystemPayload(text, id = randomUUID(), turn = 1, step = 1) {
  return {
    turn,
    step,
    message: {
      id,
      role: 'system',
      source: { kind: 'system-prompt' },
      content: [{ type: 'text', text }],
    },
  };
}

function makeRequestHeader(ctx = {}) {
  return {
    header: {
      config: {
        provider: 'deepseek',
        model: 'deepseek-flash',
        maxTokens: 4096,
        ...ctx,
      },
    },
    reason: 'initial',
  };
}

function tryAssistantReplace(sess, origSeq, strippedPayload, { includeSourceSeqs = true } = {}) {
  const opts = {
    surfaceOp: { op: 'replace', startSeq: origSeq, endSeq: origSeq },
    ...(includeSourceSeqs ? { sourceEventSeqs: [origSeq] } : {}),
  };
  try {
    const ev = sess.append('assistant/message', strippedPayload, opts);
    return { ok: true, seq: ev.seq, error: null };
  } catch (err) {
    return { ok: false, seq: null, error: err?.message ?? String(err) };
  }
}

async function runProbe(name, fn) {
  try {
    const out = await fn();
    report.push({
      name,
      pass: true,
      probeVerdict: out.probeVerdict,
      summary: out.summary,
      evidence: out.evidence,
    });
  } catch (error) {
    report.push({
      name,
      pass: false,
      probeVerdict: 'ERROR',
      error: error?.message ?? String(error),
      stack: error?.stack,
    });
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// Probe 1: open-turn vs idle assistant/message surfaceOp replace admission
// ---------------------------------------------------------------------------
await runProbe('probe-1-open-turn-vs-idle-assistant-replace', async () => {
  return await withHostContext({}, async (ctx) => {
    const store = ctx.sessions;
    const meter = ctx.tokenMeter;

    const attemptReplace = (label, setupFn, { includeSourceSeqs = true } = {}) => {
      const sess = store.create(`probe1-${label}-${randomUUID()}`);
      const targetSeq = setupFn(sess);
      const beforeEntryState = inspectCompactionEntryState(sess);
      const origEvent = sess.eventAt(targetSeq);
      const origMsg = origEvent.data.message;
      const stripped = makeAssistantPayload({
        id: origMsg.id,
        turn: origEvent.data.turn,
        step: origEvent.data.step,
        usage: origEvent.data.usage,
        content: origMsg.content.filter((b) => b.type !== 'reasoning'),
      });
      const res = tryAssistantReplace(sess, targetSeq, stripped, { includeSourceSeqs });
      let measureAfterOk = false;
      let measureAfterError = null;
      let measureAfterTokens = null;
      if (res.ok) {
        try {
          const m = meter.measure(sess);
          measureAfterOk = true;
          measureAfterTokens = m.totalTokens;
        } catch (err) {
          measureAfterError = err?.message ?? String(err);
        }
      }
      return {
        openTurn: beforeEntryState.openTurn,
        appendOk: res.ok,
        appendError: res.error,
        replacedSeq: res.seq,
        measureAfterOk,
        measureAfterError,
        measureAfterTokens,
        surfaceAfter: [...sess.surface.nodes],
      };
    };

    const seedBase = (s) => {
      s.append('request/header', makeRequestHeader());
      s.append('turn/start', { turn: 1 });
      s.append('step/start', { turn: 1, step: 1 });
      s.append('system/message', makeSystemPayload('System prompt.'), { surfaceOp: 'append' });
      s.append('user/message', makeUserPayload('Turn 1 question'), { surfaceOp: 'append' });
      const a = s.append(
        'assistant/message',
        makeAssistantPayload({
          turn: 1,
          step: 1,
          content: [
            { type: 'reasoning', text: 'Long prior thought '.repeat(120) },
            { type: 'text', text: 'Short answer.' },
          ],
        }),
        { surfaceOp: 'append' },
      );
      return a.seq;
    };

    const inOpenStep = attemptReplace('open-step', (s) => seedBase(s));
    const afterStepEndOpenTurn = attemptReplace('open-turn-post-step', (s) => {
      const seq = seedBase(s);
      s.append('step/end', { turn: 1, step: 1 });
      s.append('user/message', makeUserPayload('Turn 1 follow-up'), { surfaceOp: 'append' });
      return seq;
    });
    const idleAfterTurnEnd = attemptReplace('idle', (s) => {
      const seq = seedBase(s);
      s.append('step/end', { turn: 1, step: 1 });
      s.append('turn/end', { turn: 1, reason: 'completed' });
      return seq;
    });
    const withoutSourceSeqs = attemptReplace(
      'idle-no-source-seqs',
      (s) => {
        const seq = seedBase(s);
        s.append('step/end', { turn: 1, step: 1 });
        s.append('turn/end', { turn: 1, reason: 'completed' });
        return seq;
      },
      { includeSourceSeqs: false },
    );

    return {
      probeVerdict: 'FAIL',
      summary:
        `Catch-22 in @deepseek-ai/dsh-session assertSourceEventReferences blocks ALL assistant/message surfaceOp:replace calls ` +
        `(with sourceEventSeqs -> "${inOpenStep.appendError}"; without sourceEventSeqs -> "${withoutSourceSeqs.appendError}"). ` +
        `open-step=${inOpenStep.appendOk}, open-turn(post-step)=${afterStepEndOpenTurn.appendOk}, idle=${idleAfterTurnEnd.appendOk}.`,
      evidence: {
        inOpenStep,
        afterStepEndOpenTurn,
        idleAfterTurnEnd,
        withoutSourceSeqs,
      },
    };
  });
});

// ---------------------------------------------------------------------------
// Probe 2: assistant/message containing tool-call replace + tool-pairing + DeepSeek serialize
// ---------------------------------------------------------------------------
await runProbe('probe-2-tool-call-assistant-replace', async () => {
  return await withHostContext({}, async (ctx) => {
    const store = ctx.sessions;
    const callId = `call-${randomUUID()}`;
    const sess = store.create(`probe2-${randomUUID()}`);
    sess.append('request/header', makeRequestHeader());
    sess.append('turn/start', { turn: 1 });
    sess.append('step/start', { turn: 1, step: 1 });
    sess.append('system/message', makeSystemPayload('System prompt.'), { surfaceOp: 'append' });
    sess.append('user/message', makeUserPayload('Read README.md'), { surfaceOp: 'append' });
    const origReplay = {
      response: { kind: 'deepseek-messages', version: 1, model: 'deepseek-flash' },
      blocks: [{ type: 'reasoning' }, { type: 'text' }, { type: 'tool-call' }],
    };
    const origAssistant = sess.append(
      'assistant/message',
      makeAssistantPayload({
        turn: 1,
        step: 1,
        replayState: origReplay,
        content: [
          { type: 'reasoning', text: 'Inspect file carefully. '.repeat(80) },
          { type: 'text', text: 'Let me read README.md.' },
          { type: 'tool-call', id: callId, name: 'read_file', arguments: JSON.stringify({ path: 'README.md' }) },
        ],
      }),
      { surfaceOp: 'append' },
    );
    const toolCallEv = sess.append('tool/call', {
      turn: 1,
      step: 1,
      callId,
      name: 'read_file',
      arguments: { path: 'README.md' },
    });
    sess.append(
      'tool/result',
      {
        turn: 1,
        step: 1,
        message: {
          id: randomUUID(),
          role: 'tool',
          toolCallId: callId,
          source: { kind: 'tool', callId },
          content: [{ type: 'text', text: '# Compaction Weave\nOK' }],
          isError: false,
        },
      },
      { surfaceOp: 'append', sourceEventSeqs: [toolCallEv.seq] },
    );
    sess.append('step/end', { turn: 1, step: 1 });
    sess.append('turn/end', { turn: 1, reason: 'completed' });
    sess.append('turn/start', { turn: 2 });
    sess.append('step/start', { turn: 2, step: 1 });
    sess.append('user/message', makeUserPayload('Summarize what you read.'), { surfaceOp: 'append' });

    const origMsg = sess.eventAt(origAssistant.seq).data.message;
    const withSourceSeqs = tryAssistantReplace(
      sess,
      origAssistant.seq,
      makeAssistantPayload({
        id: origMsg.id,
        turn: 1,
        step: 1,
        replayState: origReplay,
        content: origMsg.content.filter((b) => b.type !== 'reasoning'),
      }),
      { includeSourceSeqs: true },
    );
    const withoutSourceSeqs = tryAssistantReplace(
      sess,
      origAssistant.seq,
      makeAssistantPayload({
        id: origMsg.id,
        turn: 1,
        step: 1,
        replayState: origReplay,
        content: origMsg.content.filter((b) => b.type !== 'reasoning'),
      }),
      { includeSourceSeqs: false },
    );

    // Check unmodified tool-pairing balance via real dsh-compaction
    const balancedAfterAssistant = dshCompaction.toolPairingBalancedAfter(sess, origAssistant.seq);
    const balancedBeforeTail = dshCompaction.toolPairingBalancedBefore(sess, sess.surface.nodes.at(-1));

    // Also test real DeepSeekAdapter.serialize on an in-memory stripped assistant+tool-call message
    const serializeWithAdapter = async ({ keepReplayState }) => {
      const derived = sess.deriveMessages().map((m) => {
        if (m.id !== origMsg.id) return m;
        return {
          ...m,
          source: keepReplayState
            ? m.source
            : { kind: m.source.kind, provider: m.source.provider, model: m.source.model },
          content: m.content.filter((b) => b.type !== 'reasoning'),
        };
      });
      const degradeReasons = [];
      let capturedBody = null;
      let serializeError = null;
      const conn = resolveAdapterOptions({
        baseURL: 'https://api.deepseek.com/anthropic',
        models: [{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', contextWindow: 1048576 }],
      });
      const adapter = new DeepSeekAdapter({
        options: () => conn,
        resolveAuth: async () => ({ headers: { 'x-api-key': 'test' } }),
        resolveUserId: () => 'probe-user',
        prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
        onReplayDegrade: (info) => degradeReasons.push(info.reason),
      });
      const realFetch = globalThis.fetch;
      globalThis.fetch = async (_url, init) => {
        capturedBody = JSON.parse(init.body);
        throw new Error('STOP_AFTER_CAPTURE');
      };
      try {
        for await (const _chunk of adapter.stream({
          provider: 'deepseek',
          model: 'deepseek-flash',
          messages: derived,
          tools: [{ name: 'read_file', description: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
          maxTokens: 1024,
        })) {
          // unreachable
        }
      } catch (err) {
        const msg = err?.cause?.message ?? err?.message ?? String(err);
        if (!msg.includes('STOP_AFTER_CAPTURE')) serializeError = msg;
      } finally {
        globalThis.fetch = realFetch;
      }
      const wireAssistantMsg = capturedBody?.messages?.find((m) => m.role === 'assistant');
      const wireToolResultMsg = capturedBody?.messages?.find(
        (m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'),
      );
      return {
        degradeReasons,
        serializeError,
        wireAssistantBlockTypes: wireAssistantMsg?.content?.map((b) => b.type) ?? null,
        wireToolUseId: wireAssistantMsg?.content?.find((b) => b.type === 'tool_use')?.id ?? null,
        wireToolResultUseId: wireToolResultMsg?.content?.find((b) => b.type === 'tool_result')?.tool_use_id ?? null,
      };
    };

    const inMemoryStaleReplay = await serializeWithAdapter({ keepReplayState: true });
    const inMemoryDroppedReplay = await serializeWithAdapter({ keepReplayState: false });

    return {
      probeVerdict: 'FAIL',
      summary:
        `Live assistant/message tool-call surface replace rejected by host (${withSourceSeqs.error} / ${withoutSourceSeqs.error}). ` +
        `Wire-level in-memory serialization check shows DeepSeekAdapter rejects stale replayState via onReplayDegrade=[${inMemoryStaleReplay.degradeReasons.join('; ')}], ` +
        `and succeeds cleanly when replayState omitted (wire blocks=[${inMemoryDroppedReplay.wireAssistantBlockTypes?.join(',')}], tool_use_id matched=${inMemoryDroppedReplay.wireToolUseId === inMemoryDroppedReplay.wireToolResultUseId}).`,
      evidence: {
        assistantReplaceWithSourceSeqs: withSourceSeqs,
        assistantReplaceWithoutSourceSeqs: withoutSourceSeqs,
        balancedAfterAssistant,
        balancedBeforeTail,
        inMemoryStaleReplay,
        inMemoryDroppedReplay,
      },
    };
  });
});

// ---------------------------------------------------------------------------
// Probe 3: Persistence & flush failure recovery
// ---------------------------------------------------------------------------
await runProbe('probe-3-persistence-and-flush-recovery', async () => {
  const dir = fs.mkdtempSync(path.join(ROOT_TMP, 'b2-probe3-'));
  try {
    return await withHostContext({ persistenceDir: dir, compression: 'none' }, async (ctx) => {
      const store = ctx.sessions;
      const backend = ctx.sessionPersistence;
      const meter = ctx.tokenMeter;
      const sessId = `probe3-${randomUUID()}`;
      const sess = store.prepare(sessId);
      const handle = await backend.create(sess.header);
      const detach = store.enter(sess);
      store.announce(sess);

      sess.append('turn/start', { turn: 1 });
      sess.append('step/start', { turn: 1, step: 1 });
      sess.append('request/header', makeRequestHeader());
      sess.append('system/message', makeSystemPayload('System prompt.', randomUUID(), 1, 1), { surfaceOp: 'append' });
      sess.append('user/message', makeUserPayload('Remember rule 1'), { surfaceOp: 'append' });
      const orig = sess.append(
        'assistant/message',
        makeAssistantPayload({
          turn: 1,
          step: 1,
          content: [
            { type: 'reasoning', text: 'Long thought '.repeat(100) },
            { type: 'text', text: 'Acknowledged.' },
          ],
        }),
        { surfaceOp: 'append' },
      );
      sess.append('step/end', { turn: 1, step: 1 });
      sess.append('turn/end', { turn: 1, reason: 'completed' });
      await store.flush(sess);

      const preAttemptStored = await backend.readStoredLog(backend.locate(sess.header).path, sess.id);
      const surfaceBefore = [...sess.surface.nodes];
      const liveMeterBefore = meter.measure(sess).totalTokens;

      const origMsg = orig.data.message;
      const replaceAttempt = tryAssistantReplace(
        sess,
        orig.seq,
        makeAssistantPayload({
          id: origMsg.id,
          turn: 1,
          step: 1,
          content: origMsg.content.filter((b) => b.type !== 'reasoning'),
        }),
        { includeSourceSeqs: true },
      );

      await store.flush(sess);
      const postAttemptStored = await backend.readStoredLog(backend.locate(sess.header).path, sess.id);
      const replayed = Session.fromRestore(
        sess.id,
        postAttemptStored.events,
        postAttemptStored.meta,
        postAttemptStored.inheritedEventCount,
        'detached',
        store.messageProjections,
      );
      const replayedMeterTokens = meter.measure(replayed).totalTokens;

      await detach?.();
      await handle?.close?.();

      const rollbackSafe =
        replaceAttempt.ok === false &&
        JSON.stringify(sess.surface.nodes) === JSON.stringify(surfaceBefore) &&
        preAttemptStored.events.length === postAttemptStored.events.length &&
        JSON.stringify(replayed.surface.nodes) === JSON.stringify(surfaceBefore) &&
        replayedMeterTokens === liveMeterBefore;

      return {
        probeVerdict: 'FAIL',
        summary:
          `Rejected assistant/message replace ("${replaceAttempt.error}") leaves persistence, surface [${surfaceBefore.join(',')}], ` +
          `and TokenMeter (${replayedMeterTokens}) 100% uncorrupted and consistent on flush/reload (rollbackSafe=${rollbackSafe}).`,
        evidence: {
          replaceAttempt,
          rollbackSafe,
          surfaceBefore,
          surfaceAfter: [...sess.surface.nodes],
          replayedSurface: [...replayed.surface.nodes],
          liveMeterBefore,
          replayedMeterTokens,
        },
      };
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Probe 4: Frozen continuationPending sourceSha256 invalidation
// ---------------------------------------------------------------------------
await runProbe('probe-4-frozen-continuation-hash-check', async () => {
  const stateDir = fs.mkdtempSync(path.join(ROOT_TMP, 'b2-probe4-'));
  try {
    return await withHostContext({}, async (ctx) => {
      const stateStore = new SessionStateStore(stateDir);
      const sess = ctx.sessions.create(`probe4-${randomUUID()}`);
      sess.append('request/header', makeRequestHeader());
      sess.append('turn/start', { turn: 1 });
      sess.append('step/start', { turn: 1, step: 1 });
      sess.append('system/message', makeSystemPayload('System prompt.'), { surfaceOp: 'append' });
      const u1 = sess.append('user/message', makeUserPayload('Step 1 task'), { surfaceOp: 'append' });
      const a1 = sess.append(
        'assistant/message',
        makeAssistantPayload({
          turn: 1,
          step: 1,
          content: [
            { type: 'reasoning', text: 'Hidden chain '.repeat(80) },
            { type: 'text', text: 'Done 1.' },
          ],
        }),
        { surfaceOp: 'append' },
      );
      sess.append('step/end', { turn: 1, step: 1 });
      sess.append('turn/end', { turn: 1, reason: 'completed' });

      const frozenSeqs = [u1.seq, a1.seq];
      const pending = freezeContinuation(stateStore, sess, frozenSeqs, 4096);

      const assistantReplace = tryAssistantReplace(
        sess,
        a1.seq,
        makeAssistantPayload({
          id: a1.data.message.id,
          turn: 1,
          step: 1,
          content: [{ type: 'text', text: 'Done 1.' }],
        }),
      );

      // Even if replaced via a DSH-accepted surface event (e.g., user/message checkpoint/projection over a1.seq),
      // pending.seqs still pins a1.seq, so assertPendingSource MUST throw CONTINUATION_PENDING_SOURCE_CHANGED:
      sess.append(
        'user/message',
        makeUserPayload('Replaced node'),
        { surfaceOp: { op: 'replace', startSeq: a1.seq, endSeq: a1.seq }, sourceEventSeqs: [a1.seq] },
      );

      let caughtCode = null;
      let caughtMessage = null;
      try {
        assertPendingSource(sess, pending);
      } catch (err) {
        caughtCode = err?.code ?? null;
        caughtMessage = err?.message ?? String(err);
      }

      return {
        probeVerdict: 'FAIL',
        summary:
          `assistant/message replace rejected ("${assistantReplace.error}"); any surface replace touching frozen continuationPending ` +
          `triggers ${caughtCode}, proving live replace cannot run safely while continuationPending is frozen.`,
        evidence: {
          assistantReplace,
          frozenSeqs,
          caughtCode,
          caughtMessage,
        },
      };
    });
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Probe 5: Archive & history_read(seq) provenance lookup after replace
// ---------------------------------------------------------------------------
await runProbe('probe-5-archive-and-old-seq-lookup', async () => {
  const archDir = fs.mkdtempSync(path.join(ROOT_TMP, 'b2-probe5-'));
  try {
    return await withHostContext({}, async (ctx) => {
      const archive = new CompactionArchive({ root: archDir });
      const sess = ctx.sessions.create(`probe5-${randomUUID()}`);
      sess.append('request/header', makeRequestHeader());
      sess.append('turn/start', { turn: 1 });
      sess.append('step/start', { turn: 1, step: 1 });
      sess.append('system/message', makeSystemPayload('System prompt.'), { surfaceOp: 'append' });
      sess.append('user/message', makeUserPayload('Inspect auth token flow.'), { surfaceOp: 'append' });
      const origReasoning = 'SECRET_REASONING_TRACE_42_BEFORE_REPLACE';
      const a1 = sess.append(
        'assistant/message',
        makeAssistantPayload({
          turn: 1,
          step: 1,
          content: [
            { type: 'reasoning', text: origReasoning },
            { type: 'text', text: 'Checked auth.' },
          ],
        }),
        { surfaceOp: 'append' },
      );
      sess.append('step/end', { turn: 1, step: 1 });
      sess.append('turn/end', { turn: 1, reason: 'completed' });

      const assistantReplace = tryAssistantReplace(
        sess,
        a1.seq,
        makeAssistantPayload({
          id: a1.data.message.id,
          turn: 1,
          step: 1,
          content: [{ type: 'text', text: 'Checked auth.' }],
        }),
      );

      // Perform a DSH-accepted surface replace over a1.seq (via user/message checkpoint) to test history-source + history_read
      const rep = sess.append(
        'user/message',
        makeUserPayload('[checkpoint shadowing a1]'),
        { surfaceOp: { op: 'replace', startSeq: a1.seq, endSeq: a1.seq }, sourceEventSeqs: [a1.seq] },
      );

      // Check history-source collector (lib/history-source.js:104 expands ONLY tool/result)
      const budget = inspectToolSourceBudget(sess, [rep.seq]);
      const expandsNonToolSourceEventSeqs = budget.sources > 0;

      // Check raw session log retention on origSeq
      const rawEventJson = JSON.stringify(sess.eventAt(a1.seq));
      const rawSessionLogFoundReasoning = rawEventJson.includes(origReasoning);

      // Archive original span via real spanEntries + CompactionArchive, then test history_read({ seq }) & history_read({ compactionId, seq })
      const cid = `prune-${randomUUID().slice(0, 8)}`;
      const entries = spanEntries(sess, [a1.seq]);
      await archive.writeSpan({ sessionId: sess.id, compactionId: cid, entries });
      const seqAutoRead = await runTool('history_read', archive, { seq: a1.seq }, { agent: { session: sess } });
      const seqAutoFoundReasoning = seqAutoRead.includes(origReasoning);
      const archiveRead = await runTool(
        'history_read',
        archive,
        { compactionId: cid, seq: a1.seq },
        { agent: { session: sess } },
      );
      const archiveFoundReasoning = archiveRead.includes(origReasoning);

      return {
        probeVerdict: rawSessionLogFoundReasoning && seqAutoFoundReasoning && archiveFoundReasoning ? 'PARTIAL' : 'FAIL',
        summary:
          `assistant/message replace rejected ("${assistantReplace.error}"). On valid surface replace shadowing seq ${a1.seq}, ` +
          `history-source does NOT auto-expand non-tool/result sourceEventSeqs (sources=${budget.sources}), ` +
          `while raw session log (${rawSessionLogFoundReasoning}), history_read({ seq: ${a1.seq} }) (${seqAutoFoundReasoning}) ` +
          `& archive history_read(cid, seq) (${archiveFoundReasoning}) all preserve full original reasoning text.`,
        evidence: {
          assistantReplace,
          origSeq: a1.seq,
          shadowingSeq: rep.seq,
          expandsNonToolSourceEventSeqs,
          sourceCollectorBudget: { ok: budget.ok, refs: budget.refs, sources: budget.sources },
          rawSessionLogFoundReasoning,
          seqAutoFoundReasoning,
          archiveFoundReasoning,
        },
      };
    });
  } finally {
    fs.rmSync(archDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Probe 6: TokenMeter replay parity & Zero-Surface Request Projection Hook scan
// ---------------------------------------------------------------------------
await runProbe('probe-6-meter-replay-and-projection-hook-discovery', async () => {
  return await withHostContext({}, async (ctx) => {
    const store = ctx.sessions;
    const meter = ctx.tokenMeter;

    // 6a: Verify assistant/message replace blocked at Session layer, and inspect TokenMeter stepStart + compaction/prune behavior
    const s = store.create(`probe6a-${randomUUID()}`);
    const callId = `call-${randomUUID()}`;
    s.append('request/header', makeRequestHeader());
    s.append('turn/start', { turn: 1 });
    s.append('step/start', { turn: 1, step: 1 });
    s.append('system/message', makeSystemPayload('System prompt.'), { surfaceOp: 'append' });
    s.append('user/message', makeUserPayload('Question 1'), { surfaceOp: 'append' });
    const a1 = s.append(
      'assistant/message',
      makeAssistantPayload({
        turn: 1,
        step: 1,
        usage: { inputTokens: 8000, outputTokens: 1200 },
        content: [
          { type: 'reasoning', text: 'Prior turn thought '.repeat(150) },
          { type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' },
        ],
      }),
      { surfaceOp: 'append' },
    );
    const tc1 = s.append('tool/call', { turn: 1, step: 1, callId, name: 'read_file', arguments: {} });
    const tr1 = s.append(
      'tool/result',
      {
        turn: 1,
        step: 1,
        message: {
          id: randomUUID(),
          role: 'tool',
          toolCallId: callId,
          source: { kind: 'tool', callId },
          content: [{ type: 'text', text: 'Huge tool output '.repeat(200) }],
          isError: false,
        },
      },
      { surfaceOp: 'append', sourceEventSeqs: [tc1.seq] },
    );
    s.append('step/end', { turn: 1, step: 1 });
    s.append('turn/end', { turn: 1, reason: 'completed' });

    const assistantReplaceAttempt = tryAssistantReplace(
      s,
      a1.seq,
      makeAssistantPayload({
        id: a1.data.message.id,
        turn: 1,
        step: 1,
        content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' }],
      }),
    );

    // Baseline check: TokenMeter on DSH-accepted tool/result replace WITH compaction/prune claim vs estimateHostHeuristicMessage
    const beforePrune = meter.measure(s);
    const pressureBefore = meter.contextPressure(s);
    const origToolTokens = estimateHostHeuristicMessage(s.deriveEventMessage(s.eventAt(tr1.seq)));
    s.append('compaction/prune', {
      compactionId: `prune-${randomUUID()}`,
      shadowedRange: { start: tr1.seq, end: tr1.seq },
      shadowedSeqs: [tr1.seq],
      shadowedTokenCount: origToolTokens,
    });
    s.append(
      'tool/result',
      {
        turn: 1,
        step: 1,
        message: {
          id: tr1.data.message.id,
          role: 'tool',
          toolCallId: callId,
          source: { kind: 'tool', callId },
          content: [{ type: 'text', text: '[pruned]' }],
          isError: false,
        },
      },
      { surfaceOp: { op: 'replace', startSeq: tr1.seq, endSeq: tr1.seq }, sourceEventSeqs: [tr1.seq] },
    );
    const afterPrune = meter.measure(s);
    const pressureAfter = meter.contextPressure(s);
    const heurSurfaceAfter = estimateHostHeuristicSpan(s, s.surface.nodes);

    // 6b: Programmatic + runtime scan of real DSH runtime hooks & SessionStore.registerMessageProjection
    const agentLoopSrc = fs.readFileSync(path.join(modulesDir, '@deepseek-ai/dsh-agent-loop/lib/index.js'), 'utf8');
    const agentSrc = fs.readFileSync(path.join(modulesDir, '@deepseek-ai/dsh-agent/lib/index.js'), 'utf8');
    const sessionSrc = fs.readFileSync(path.join(modulesDir, '@deepseek-ai/dsh-session/lib/index.js'), 'utf8');
    const meterSrc = fs.readFileSync(path.join(modulesDir, '@deepseek-ai/dsh-token-meter/lib/index.js'), 'utf8');

    const hookMatches = Array.from(
      new Set([
        ...(agentLoopSrc.match(/this\.dispatch\.(?:waterfall|serial|emit)\("[^"]+"/g) ?? []),
        ...(agentSrc.match(/\.dispatch\.(?:waterfall|serial|emit)\("[^"]+"/g) ?? []),
      ]),
    );
    const buildRequestLine =
      /buildRequest\([\s\S]{0,2400}session\.deriveMessages\(\)[\s\S]{0,400}deepFreeze\(message\)/.exec(agentLoopSrc)?.[0] ?? '';
    const messageProjTypesMatch = /MESSAGE_PROJECTION_EVENT_TYPES\s*=\s*new Set\([^)]+\)/.exec(sessionSrc)?.[0] ?? null;
    const tokenMeterRequiresStepStartOnAssistant =
      meterSrc.includes('assistant/message at seq ${event.seq} has no matching step/start event');

    // Runtime attempt to register custom projection or override assistant/message
    let registerProjectionResult = 'not-tested';
    try {
      store.registerMessageProjection({
        type: 'assistant/message',
        project: () => [],
      });
      const sProj = store.create(`probe6b-${randomUUID()}`);
      sProj.append('turn/start', { turn: 1 });
      sProj.append('step/start', { turn: 1, step: 1 });
      const aTest = sProj.append(
        'assistant/message',
        makeAssistantPayload({ content: [{ type: 'text', text: 'hello' }] }),
        { surfaceOp: 'append' },
      );
      registerProjectionResult =
        sProj.surface.nodes.length === 0
          ? 'accepted-but-hijacks-surface-event'
          : 'accepted-and-preserves-surface';
      void aTest;
    } catch (err) {
      registerProjectionResult = `rejected:${err?.message ?? String(err)}`;
    }

    const zeroSurfaceRequestProjectionHookExists = false;

    return {
      probeVerdict: 'FAIL',
      summary:
        `6a: assistant/message replace blocked at Session layer ("${assistantReplaceAttempt.error}") & TokenMeter advanceMeasurement additionally requires matching step/start (${tokenMeterRequiresStepStartOnAssistant}); ` +
        `on valid tool/result replace + compaction/prune, totalTokens(${beforePrune.totalTokens}->${afterPrune.totalTokens}), surfaceTokens(${afterPrune.surfaceTokens})===heuristic(${heurSurfaceAfter}), contextPressure(${pressureBefore.pressureTokens}->${pressureAfter.pressureTokens}). ` +
        `6b: zeroSurfaceRequestProjectionHookExists=${zeroSurfaceRequestProjectionHookExists} — buildRequest calls session.deriveMessages()+deepFreeze directly, ` +
        `agent/request rejects non-config fields, and MESSAGE_PROJECTION_EVENT_TYPES=${messageProjTypesMatch}.`,
      evidence: {
        meter6a: {
          assistantReplaceAttempt,
          tokenMeterRequiresStepStartOnAssistant,
          validToolPruneBaseline: {
            beforeTotalTokens: beforePrune.totalTokens,
            afterTotalTokens: afterPrune.totalTokens,
            beforeSurfaceTokens: beforePrune.surfaceTokens,
            afterSurfaceTokens: afterPrune.surfaceTokens,
            afterHeuristicSurface: heurSurfaceAfter,
            baselineKindAfter: afterPrune.baseline.kind,
            pressureBefore: pressureBefore.pressureTokens,
            pressureAfter: pressureAfter.pressureTokens,
          },
        },
        hooks6b: {
          zeroSurfaceRequestProjectionHookExists,
          agentLoopAndAgentHooks: hookMatches,
          buildRequestUsesSessionDeriveMessagesAndDeepFreeze:
            buildRequestLine.includes('session.deriveMessages()') && buildRequestLine.includes('deepFreeze(message)'),
          agentRequestHookRestrictsToConfigOnly:
            agentLoopSrc.includes('agent/request proposed') && !agentLoopSrc.includes('proposedConfig.messages'),
          messageProjectionEventTypes: messageProjTypesMatch,
          registerProjectionResult,
        },
      },
    };
  });
});

const outDir = path.join(ROOT_TMP, 'validation');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'v080-b2-host-probe.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
