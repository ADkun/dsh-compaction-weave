import assert from 'node:assert/strict';

import {
  CONSECUTIVE_MISS_THRESHOLD,
  MIN_CACHE_PROBE_INPUT_TOKENS,
  RouteCacheHealthTracker,
  buildCacheHealthRouteKey,
  extractCacheReadTokens,
  extractCacheWriteTokens,
  extractComparableInputTokens,
  resolveCompactionPlanDecision,
} from '../lib/cache-health.js';
import {
  buildSummarizationInput,
  selectCompactableRange,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from '../lib/region.js';
import { traceStagePoint, withStageTraceContext } from '../lib/stage-trace.js';

const results = [];

async function test(name, fn) {
  const started = performance.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Math.round((performance.now() - started) * 100) / 100 });
  } catch (error) {
    results.push({ name, pass: false, error: error?.stack ?? String(error) });
    process.exitCode = 1;
  }
}

function makeSession(rawEvents) {
  const events = rawEvents.map((ev, seq) => ({ seq, ...ev }));
  const nodes = events
    .filter((ev) => ev.type === 'system/message' || ev.type === 'user/message' || ev.type === 'assistant/message' || ev.type === 'tool/result')
    .map((ev) => ev.seq);
  return {
    id: 'de-test-session',
    seq: events.length,
    surface: { nodes },
    eventAt: (seq) => events[seq],
    deriveEventMessage: (ev) => {
      if (!ev) return undefined;
      if (ev.type === 'user/message') return ev.data;
      if (ev.type === 'system/message' || ev.type === 'assistant/message' || ev.type === 'tool/result') {
        return ev.data?.message;
      }
      return undefined;
    },
    requestHeader: () => ({ config: { provider: 'openai', model: 'gpt-main' } }),
  };
}

function sysMsg(text) {
  return {
    type: 'system/message',
    data: { message: { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] } },
  };
}

function userMsg(text) {
  return {
    type: 'user/message',
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  };
}

function assistantMsg(content) {
  return {
    type: 'assistant/message',
    data: { message: { role: 'assistant', source: { kind: 'model' }, content } },
  };
}

function toolCallEv(callId, name = 'read_file') {
  return { type: 'tool/call', data: { callId, name } };
}

function toolResultEv(callId, text) {
  return {
    type: 'tool/result',
    data: { message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, content: [{ type: 'text', text }] } },
  };
}

await test('cache-health-comparable-input-denominator-and-cold-write-exclusion', () => {
  assert.equal(extractCacheWriteTokens({ cache_creation_input_tokens: 12000 }), 12000);
  assert.equal(extractCacheReadTokens({ cache_read_input_tokens: 9000 }), 9000);

  // Anthropic style: input_tokens excludes cache read & cache creation
  const anthropicTotal = extractComparableInputTokens(
    { input_tokens: 500, cache_read_input_tokens: 8000, cache_creation_input_tokens: 2000 },
    9999,
  );
  assert.equal(anthropicTotal, 10500);

  // OpenAI / DeepSeek style: prompt_tokens already includes cached_tokens
  const openaiTotal = extractComparableInputTokens(
    { prompt_tokens: 20000, prompt_tokens_details: { cached_tokens: 16000 } },
    19000,
  );
  assert.equal(openaiTotal, 20000);

  // Fallback when usage omits positive input tokens
  assert.equal(extractComparableInputTokens({ cacheReadTokens: 0 }, 15000), 15000);

  const tracker = new RouteCacheHealthTracker({ ttlMs: 60_000 });
  const route = buildCacheHealthRouteKey({ provider: 'anthropic', model: 'claude-main' });
  const t0 = 5_000_000;

  // Cold cache write: cacheRead=0 with cacheWrite>0 MUST NOT count as miss or degrade
  for (let i = 0; i < CONSECUTIVE_MISS_THRESHOLD + 2; i += 1) {
    const cold = tracker.recordObservation(route, {
      inputTokens: 1000,
      usage: { input_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 12000 },
      preservePrefixCache: true,
      now: t0 + i * 100,
    });
    assert.equal(cold.ignoredReason, 'cold-cache-write');
    assert.equal(cold.missKind, null);
    assert.equal(cold.consecutiveMisses, 0);
    assert.equal(cold.adapted, false);
    assert.equal(cold.comparableInputTokens, 12500);
  }
  assert.equal(tracker.shouldAdaptCompact(route, t0 + 1000), false);

  // Genuine low-hit (<5%) vs zero-hit miss classification & recovery/TTL expiry
  const lowHit = tracker.recordObservation(route, {
    inputTokens: 20000,
    usage: { input_tokens: 19700, cache_read_input_tokens: 300, cache_creation_input_tokens: 0 },
    preservePrefixCache: true,
    now: t0 + 2000,
  });
  assert.equal(lowHit.missKind, 'low-hit');
  assert.equal(lowHit.consecutiveMisses, 1);
  assert.equal(lowHit.adapted, false);

  const zeroHit = tracker.recordObservation(route, {
    inputTokens: 20000,
    usage: { input_tokens: 20000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    preservePrefixCache: true,
    now: t0 + 2100,
  });
  assert.equal(zeroHit.missKind, 'zero-hit');
  assert.equal(zeroHit.consecutiveMisses, 2);
  assert.equal(zeroHit.adapted, true);
  assert.equal(tracker.shouldAdaptCompact(route, t0 + 2200), true);
  assert.equal(tracker.shouldAdaptCompact(route, t0 + 2100 + 60_001), false);
});

await test('cache-health-route-key-isolates-endpoints-and-adapters-safely', () => {
  const bare = buildCacheHealthRouteKey({ provider: 'openai', model: 'gpt-main' });
  assert.equal(bare, 'openai/gpt-main');

  const routeA = buildCacheHealthRouteKey(
    { provider: 'openai', model: 'gpt-main', baseURL: 'https://relay-a.invalid/v1/' },
  );
  const routeANorm = buildCacheHealthRouteKey(
    { provider: 'openai', model: 'gpt-main' },
    { baseUrl: 'https://relay-a.invalid/v1' },
  );
  const routeB = buildCacheHealthRouteKey(
    { provider: 'openai', model: 'gpt-main', baseURL: 'https://relay-b.invalid/v1', apiFormat: 'anthropic' },
  );
  assert.equal(routeA, routeANorm);
  assert.notEqual(routeA, bare);
  assert.notEqual(routeA, routeB);
  assert.ok(!routeA.includes('relay-a.invalid'), 'routeKey must hash endpoints instead of exposing URLs');

  const tracker = new RouteCacheHealthTracker({ ttlMs: 60_000 });
  const t0 = 10_000_000;
  for (let i = 0; i < CONSECUTIVE_MISS_THRESHOLD; i += 1) {
    tracker.recordObservation(routeA, {
      inputTokens: MIN_CACHE_PROBE_INPUT_TOKENS + 5000,
      usage: { cacheReadTokens: 0 },
      preservePrefixCache: true,
      now: t0 + i * 10,
    });
  }
  assert.equal(tracker.shouldAdaptCompact(routeA, t0 + 50), true);
  assert.equal(tracker.shouldAdaptCompact(routeB, t0 + 50), false);
  assert.equal(tracker.shouldAdaptCompact(bare, t0 + 50), false);
});

await test('unified-plan-decision-priority-profiles-and-cr0-unsigned-stripping', () => {
  const toolSess = makeSession([
    sysMsg('System prompt.'),
    userMsg('Prefix question'),
    assistantMsg([{ type: 'text', text: 'Prefix answer' }]),
    userMsg('Inspect repository'),
    assistantMsg([{ type: 'tool-call', callId: 'c1', name: 'read_file' }]),
    toolCallEv('c1'),
    toolResultEv('c1', 'T'.repeat(2500)),
  ]);
  const measurement = {
    nodes: toolSess.surface.nodes.map((seq) => ({ seq, tokens: seq * 100 + 50 })),
  };
  const targets = { targets: [{ provider: 'openai', model: 'gpt-main', baseURL: 'https://relay.invalid/v1' }] };
  const durable = { provider: 'openai', model: 'gpt-main' };
  const tracker = new RouteCacheHealthTracker({ ttlMs: 60_000 });
  const seqs = [3, 4, 6];

  assert.equal(
    resolveCompactionPlanDecision({ session: toolSess, seqs, precomputed: true, targets, durable, verbatimFits: true }).cacheHealthReason,
    'precomputed',
  );
  assert.equal(
    resolveCompactionPlanDecision({ session: toolSess, seqs, continuation: true, targets, durable, verbatimFits: true }).cacheHealthReason,
    'continuation',
  );
  assert.equal(
    resolveCompactionPlanDecision({ session: toolSess, seqs, idle: true, targets, durable, verbatimFits: true }).cacheHealthReason,
    'idle',
  );
  assert.equal(
    resolveCompactionPlanDecision({ session: toolSess, seqs, policy: { cachePreservePrefix: false }, targets, durable, verbatimFits: true }).cacheHealthReason,
    'prefix-preserve-disabled',
  );
  assert.equal(
    resolveCompactionPlanDecision({ session: toolSess, seqs, targets, durable: { provider: 'anthropic', model: 'other' }, verbatimFits: true }).cacheHealthReason,
    'heterogeneous-route',
  );

  const verbatimDecision = resolveCompactionPlanDecision({
    session: toolSess,
    seqs,
    targets,
    durable,
    cacheHealth: tracker,
    verbatimFits: true,
    measurement,
  });
  assert.equal(verbatimDecision.workloadProfile, 'tool_heavy');
  assert.equal(verbatimDecision.summaryInputMode, 'verbatim');
  assert.equal(verbatimDecision.preservePrefixCache, true);
  assert.equal(verbatimDecision.stripUnsignedReasoning, false);
  assert.equal(verbatimDecision.earliestMutatedSeq, 3);
  assert.equal(verbatimDecision.preservedPrefixTokens, 50 + 150 + 250); // nodes 0, 1, and 2 before seq 3

  // Over-capacity fallback
  const overCap = resolveCompactionPlanDecision({
    session: toolSess,
    seqs,
    targets,
    durable,
    cacheHealth: tracker,
    verbatimFits: false,
    measurement,
  });
  assert.equal(overCap.summaryInputMode, 'compact');
  assert.equal(overCap.stripUnsignedReasoning, true);
  assert.equal(overCap.cacheHealthReason, 'verbatim-over-capacity');

  // Degrade route -> compact-adaptive-cr0 must force stripUnsignedReasoning: true and strip unsigned reasoning only
  const routeKey = buildCacheHealthRouteKey(targets.targets[0], toolSess.requestHeader().config);
  const t0 = Date.now();
  for (let i = 0; i < CONSECUTIVE_MISS_THRESHOLD; i += 1) {
    tracker.recordObservation(routeKey, {
      inputTokens: 20000,
      usage: { cacheReadTokens: 0 },
      preservePrefixCache: true,
      now: t0 + i,
    });
  }

  const reasoningSess = makeSession([
    sysMsg('System.'),
    userMsg('Analyze issue'),
    assistantMsg([
      { type: 'reasoning', text: 'unsigned scratchpad '.repeat(80) },
      { type: 'reasoning', text: 'signed thought', signature: 'sig_abc123' },
      { type: 'redacted_thinking', data: 'opaque' },
      { type: 'text', text: 'Final concise answer.' },
    ]),
  ]);
  const rSeqs = [1, 2];
  const degraded = resolveCompactionPlanDecision({
    session: reasoningSess,
    seqs: rSeqs,
    targets,
    durable,
    cacheHealth: tracker,
    verbatimFits: true,
  });
  assert.equal(degraded.workloadProfile, 'reasoning_heavy');
  assert.equal(degraded.summaryInputMode, 'compact-adaptive-cr0');
  assert.equal(degraded.preservePrefixCache, false);
  assert.equal(degraded.stripUnsignedReasoning, true);

  const projected = buildSummarizationInput(reasoningSess, rSeqs, {
    preservePrefixCache: degraded.preservePrefixCache,
    stripUnsignedReasoning: degraded.stripUnsignedReasoning,
  });
  const assistantBlocks = projected.messages.find((m) => m.role === 'assistant')?.content ?? [];
  assert.ok(!assistantBlocks.some((b) => typeof b.text === 'string' && b.text.includes('unsigned scratchpad')));
  assert.ok(assistantBlocks.some((b) => b.signature === 'sig_abc123'));
  assert.ok(assistantBlocks.some((b) => b.type === 'redacted_thinking'));
});

await test('stage-trace-allowlist-accepts-new-fields-and-strips-secrets-and-prose', () => {
  const captured = [];
  withStageTraceContext(
    { enabled: true, memoryOnly: true, sessionId: 'sess-de-privacy', onEvent: (ev) => captured.push(ev) },
    () => {
      traceStagePoint('compactionPlanDecision', {
        workloadProfile: 'tool_heavy',
        summaryInputMode: 'compact-adaptive-cr0',
        cacheHealthReason: 'cache-health-degraded',
        missKind: 'zero-hit',
        boundaryAligned: true,
        earliestMutatedSeq: 4,
        preservedPrefixTokens: 1200,
        mainInputTokens: 45000,
        summaryInputTokens: 12000,
        rawUserPrompt: 'secret-' + 'prose-fixture-must-not-leak',
        localPath: '/srv/fixture/repo/file.pem',
      });
    },
  );
  assert.equal(captured.length, 1);
  const ev = captured[0];
  assert.equal(ev.stage, 'compactionPlanDecision');
  assert.equal(ev.workloadProfile, 'tool_heavy');
  assert.equal(ev.summaryInputMode, 'compact-adaptive-cr0');
  assert.equal(ev.cacheHealthReason, 'cache-health-degraded');
  assert.equal(ev.missKind, 'zero-hit');
  assert.equal(ev.boundaryAligned, true);
  assert.equal(ev.earliestMutatedSeq, 4);
  assert.equal(ev.preservedPrefixTokens, 1200);
  assert.equal(ev.mainInputTokens, 45000);
  assert.equal(ev.summaryInputTokens, 12000);
  assert.equal(ev.rawUserPrompt, undefined);
  assert.equal(ev.localPath, undefined);
});

await test('stage2-boundary-alignment-snaps-to-completed-assistant-within-invariants', () => {
  // 1. Cut lands right after user/message (idx=2); completed assistant is at idx=1 (1 balanced step back, >=70% tokens retained)
  const sess1 = makeSession([
    sysMsg('sys'),                                   // seq 0
    userMsg('u1 ' + 'a'.repeat(400)),                // seq 1 (idx 1)
    assistantMsg([{ type: 'text', text: 'a1 ' + 'b'.repeat(400) }]), // seq 2 (idx 2)
    userMsg('u2 small'),                             // seq 3 (idx 3) -> naive cut puts u2 inside span
    assistantMsg([{ type: 'text', text: 'tail ' + 'z'.repeat(200) }]), // seq 4 (idx 4)
  ]);
  const measure = (sess) => {
    const nodes = sess.surface.nodes.map((seq) => {
      const m = sess.deriveEventMessage(sess.eventAt(seq));
      const chars = (m?.content ?? []).reduce((n, b) => n + (b.text?.length ?? 0), 0);
      return { seq, tokens: Math.max(10, Math.ceil(chars / 4)) };
    });
    return { nodes, totalTokens: nodes.reduce((n, x) => n + x.tokens, 0) };
  };
  const m1 = measure(sess1);
  const retain = 40; // retains seq 4 (52 tokens) -> naive cut puts u2 (seq 3) inside compactable span [1..3]
  const unaligned = selectCompactableRange(sess1, m1, retain);
  assert.deepEqual(unaligned, { start: 1, end: 3 });

  const aligned = selectCompactableRange(sess1, m1, retain, { alignToCompletedAssistantBoundary: true });
  assert.deepEqual(aligned, { start: 1, end: 2 });
  assert.equal(toolPairingBalancedBefore(sess1, aligned.start), true);
  assert.equal(toolPairingBalancedAfter(sess1, aligned.end), true);

  // 2. Refuses snap when alignment would shrink span below 70% (or become null)
  const sessSmallSpan = makeSession([
    sysMsg('sys'),
    assistantMsg([{ type: 'text', text: 'tiny' }]),  // ~10 tok
    userMsg('huge user turn ' + 'x'.repeat(800)),    // ~204 tok
    assistantMsg([{ type: 'text', text: 'tail' }]), // ~10 tok
  ]);
  const mSmall = measure(sessSmallSpan);
  const keptLarge = selectCompactableRange(sessSmallSpan, mSmall, 10, { alignToCompletedAssistantBoundary: true });
  assert.deepEqual(keptLarge, { start: 1, end: 2 });

  // Would become null if userMsg is at firstIdx -> keeps non-null { start: 1, end: 1 }
  const sessNeverNull = makeSession([
    sysMsg('sys'),
    userMsg('first user turn'),
    assistantMsg([{ type: 'text', text: 'tail' }]),
  ]);
  const neverNull = selectCompactableRange(sessNeverNull, measure(sessNeverNull), 5, { alignToCompletedAssistantBoundary: true });
  assert.deepEqual(neverNull, { start: 1, end: 1 });

  // 3. Respects <= 2 balanced step limit and skips open tool pairs safely
  const sessTools = makeSession([
    sysMsg('sys'),                                   // seq 0
    userMsg('u1 ' + 'a'.repeat(400)),                // seq 1
    assistantMsg([{ type: 'text', text: 'a1' }]),    // seq 2 (completed assistant, 3 balanced steps back from end=6)
    userMsg('u2'),                                   // seq 3
    assistantMsg([{ type: 'tool-call', callId: 't1', name: 'bash' }]), // seq 4 (surface idx 4)
    toolCallEv('t1'),                                // seq 5 (non-surface)
    toolResultEv('t1', 'ok'),                        // seq 6 (surface idx 5)
    userMsg('u3'),                                   // seq 7 (surface idx 6)
    assistantMsg([{ type: 'text', text: 'tail ' + 'z'.repeat(200) }]), // seq 8 (surface idx 7)
  ]);
  // Cut at retain=40 retains only seq 8 (52 tokens), putting u3 (seq 7) inside span [1..7].
  // Stepping back: idx 6 (after toolResult seq 6) is balanced step #1; idx 5 is inside t1 pair (unbalanced -> skipped);
  // idx 4 (after userMsg u2 seq 3) is balanced step #2 -> stops at step limit without reaching completed assistant a1 (seq 2).
  const mTools = measure(sessTools);
  assert.deepEqual(selectCompactableRange(sessTools, mTools, 40), { start: 1, end: 7 });
  const resTools = selectCompactableRange(sessTools, mTools, 40, { alignToCompletedAssistantBoundary: true });
  assert.deepEqual(resTools, { start: 1, end: 7 });
  assert.equal(toolPairingBalancedAfter(sessTools, resTools.end), true);
});

console.log(JSON.stringify(results, null, 2));
