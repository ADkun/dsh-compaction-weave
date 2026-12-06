import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SummaryAssembler, approxTokens, blocksToText } from '../lib/meter.js';
import {
  getReasoningRouteHint,
  hasToolIsolationRoute,
  isReasoningExhaustedError,
  rememberReasoningRouteHint,
  rememberToolIsolationRoute,
  summarizeWithChain,
  summarizeWithTarget,
} from '../lib/summary.js';
import {
  assertSummaryCapacity,
  buildSummaryRequest,
  deriveRequestCapacityForMaxTokens,
  resolveSummaryCapacity,
  tokenRequestLimit,
} from '../lib/summary-budget.js';
import { flattenToolInputForIsolation } from '../lib/region.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import { FailureDiagnostics, diagnosticFor, failureExplanation } from '../lib/failure-diagnostics.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { resolveConfig } from '../lib/config.js';
import { RouteCacheHealthTracker } from '../lib/cache-health.js';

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

function validV2Summary(body = 'Summarized prior steps cleanly.') {
  const headings = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);
  return headings
    .map((h, i) => {
      if (i === 0) return `${h}\nKeep existing session constraints.`;
      if (i === 1) return `${h}\n${body}`;
      if (i === 3) return `${h}\n[filled by engine]`;
      return `${h}\nProceed carefully.`;
    })
    .join('\n\n');
}

function makeChainArgs({ stream, resolveModelInfo, extraOptions = {}, extraInput = {}, toolHistory = () => [{ id: 'hist-1' }] } = {}) {
  const calls = [];
  const llm = {
    ...(resolveModelInfo ? { resolveModelInfo } : {}),
    async *stream(req) {
      calls.push(req);
      yield* stream(req, calls.length);
    },
  };
  return {
    calls,
    llm,
    args: {
      ctx: { llm },
      agent: { session: { id: `sess-${randomUUID()}`, toolHistory } },
      input: {
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Initial constraint: never mutate ledger rows.' }] }],
        ...extraInput,
      },
      chain: { targets: [{ provider: 'p', model: 'm' }], source: 'session' },
      options: {
        maxTokens: 8192,
        timeoutMs: 120000,
        language: 'en',
        retryCount: 2,
        retryDelayMs: 0,
        summaryReasoningEffort: 'auto',
        primary: { provider: 'p', model: 'm', reasoningEffort: 'low' },
        ...extraOptions,
      },
      signal: new AbortController().signal,
    },
  };
}

await test('SummaryAssembler-block-end-no-double-count-finish-usage-and-tool-call', async () => {
  // 1) deltas + identical block-end must NOT double count reasoningChars
  const a1 = new SummaryAssembler();
  a1.push({ type: 'reasoning-delta', index: 0, text: 'x'.repeat(300) });
  a1.push({ type: 'reasoning-delta', index: 0, text: 'y'.repeat(200) });
  const endChange = a1.push({
    type: 'block-end',
    index: 0,
    block: { type: 'reasoning', text: 'x'.repeat(300) + 'y'.repeat(200) },
  });
  assert.equal(a1.reasoningChars, 500, 'identical block-end text must not double count deltas');
  assert.equal(endChange.reasoningChanged, false);

  // 2) block-end-only reasoning/thinking block still counts full length
  const a2 = new SummaryAssembler();
  a2.push({ type: 'block-start', index: 0, blockType: 'thinking' });
  const c2 = a2.push({ type: 'block-end', index: 0, block: { type: 'thinking', thinking: 'z'.repeat(420) } });
  assert.equal(c2.reasoningChanged, true);
  assert.equal(a2.reasoningChars, 420);

  // 3) usage + finish.usage merge cleanly
  a2.push({ type: 'usage', usage: { inputTokens: 200, outputTokens: 10 } });
  a2.push({ type: 'finish', kind: 'stop', usage: { reasoning_tokens: 1500, cache_read_input_tokens: 80 } });
  assert.equal(a2.usage.inputTokens, 200);
  assert.equal(a2.usage.outputTokens, 10);
  assert.equal(a2.usage.reasoningTokens, 1500);
  assert.equal(a2.usage.cacheReadTokens, 80);

  // 4) tool call without visible text throws SUMMARY_TOOL_CALL in throwIfFailed() before completed=true
  for (const variant of [
    [{ type: 'block-start', index: 0, blockType: 'tool-call' }, { type: 'finish', kind: 'stop' }],
    [{ type: 'tool-call-delta', index: 0, delta: '{}' }, { type: 'finish', kind: 'tool-calls' }],
    [{ type: 'reasoning-delta', index: 0, text: 'pondering tool' }, { type: 'block-end', index: 1, block: { type: 'tool_use', name: 'bash' } }, { type: 'finish', kind: 'tool_use' }],
  ]) {
    const at = new SummaryAssembler();
    for (const ch of variant) at.push(ch);
    assert.equal(at.sawToolCall, true);
    assert.throws(() => at.throwIfFailed(), (err) => err?.code === 'SUMMARY_TOOL_CALL');
  }
});

await test('all-noncancel-non4xx-exits-attach-telemetry-while-cancel-and-4xx-do-not', async () => {
  const exitCases = [
    {
      name: 'EMPTY_SUMMARY',
      async *stream() {
        yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4200) };
        yield { type: 'finish', kind: 'stop', usage: { reasoningTokens: 1100 } };
      },
      expectedCode: 'EMPTY_SUMMARY',
    },
    {
      name: 'PI_AI_ERROR',
      async *stream() {
        yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4100) };
        yield { type: 'finish', kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'stream failed after thinking' } };
      },
      expectedCode: 'PI_AI_ERROR',
    },
    {
      name: 'STREAM_ERROR',
      async *stream() {
        yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4100) };
        yield { type: 'finish', kind: 'error', failure: { code: 'STREAM_ERROR', message: 'broken stream' } };
      },
      expectedCode: 'STREAM_ERROR',
    },
    {
      name: 'MAX_TOKENS',
      async *stream() {
        yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4100) };
        yield { type: 'finish', kind: 'max-tokens', usage: { reasoningTokens: 1200 } };
      },
      expectedCode: 'MAX_TOKENS',
    },
    {
      name: 'INCOMPLETE',
      async *stream() {
        yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4100) };
        yield { type: 'finish', kind: 'incomplete', failure: { code: 'INCOMPLETE', message: 'max-tokens hit' } };
      },
      expectedCode: 'INCOMPLETE',
    },
  ];

  for (const tc of exitCases) {
    const f = makeChainArgs({
      stream: tc.stream,
      extraOptions: { retryCount: 0 },
    });
    let err;
    try {
      await summarizeWithTarget({
        ctx: f.args.ctx,
        agent: f.args.agent,
        input: f.args.input,
        target: f.args.chain.targets[0],
        options: f.args.options,
        signal: f.args.signal,
      });
    } catch (e) {
      err = e;
    }
    assert.equal(err?.code, tc.expectedCode, tc.name);
    assert.equal(err?.zeroTextReasoning, true, `${tc.name} zeroTextReasoning`);
    assert.equal(err?.textChars, 0, `${tc.name} textChars`);
    assert.ok(err?.reasoningChars >= 4100, `${tc.name} reasoningChars`);
    assert.equal(err?.attemptedMaxTokens, 8192, `${tc.name} attemptedMaxTokens`);
    assert.equal(err?.effectiveReasoningEffort, 'low', `${tc.name} effectiveReasoningEffort`);
    assert.equal(isReasoningExhaustedError(err), true, `${tc.name} isReasoningExhaustedError`);
  }

  // SUMMARY_TIMEOUT exit (via fast stall timer in unit test)
  const ft = makeChainArgs({
    stream() {
      return {
        [Symbol.asyncIterator]() {
          let i = 0;
          return {
            next() {
              if (i === 0) {
                i += 1;
                return Promise.resolve({ done: false, value: { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4500) } });
              }
              return new Promise(() => {});
            },
            return() {
              return Promise.resolve({ done: true });
            },
          };
        },
      };
    },
    extraOptions: { retryCount: 0, stallTimeoutMs: 110, timeoutMs: 15000 },
  });
  let tErr;
  try {
    await summarizeWithTarget({
      ctx: ft.args.ctx,
      agent: ft.args.agent,
      input: ft.args.input,
      target: ft.args.chain.targets[0],
      options: ft.args.options,
      signal: ft.args.signal,
    });
  } catch (e) {
    tErr = e;
  }
  assert.equal(tErr?.code, 'SUMMARY_TIMEOUT');
  assert.equal(tErr?.zeroTextReasoning, true);
  assert.equal(tErr?.textChars, 0);
  assert.equal(tErr?.reasoningChars, 4500);
  assert.equal(tErr?.attemptedMaxTokens, 8192);
  assert.equal(tErr?.effectiveReasoningEffort, 'low');
  assert.equal(isReasoningExhaustedError(tErr), true);

  // Caller cancel & explicit HTTP 4xx MUST NOT mark reasoningExhausted or rescue
  const ac = new AbortController();
  const fc = makeChainArgs({
    async *stream() {
      yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(5000) };
      ac.abort(new Error('user cancel'));
      yield { type: 'finish', kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'aborted' } };
    },
  });
  fc.args.signal = ac.signal;
  await assert.rejects(
    () => summarizeWithChain(fc.args),
    (e) => {
      assert.equal(isReasoningExhaustedError(e), false);
      assert.equal(e.reasoningExhausted, undefined);
      return true;
    },
  );
  assert.equal(fc.calls.length, 1);

  const f400 = makeChainArgs({
    async *stream() {
      yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(5000) };
      throw Object.assign(new Error('Bad Request 400'), { code: 'HTTP_ERROR', status: 400 });
    },
  });
  await assert.rejects(
    () => summarizeWithChain(f400.args),
    (e) => {
      assert.equal(isReasoningExhaustedError(e), false);
      return true;
    },
  );
  assert.equal(f400.calls.length, 1);
});

await test('reasoningExhausted-precedes-retryableSummaryError-accounts-budget-and-preserves-legacy-ladder', async () => {
  // 1) PI_AI_ERROR with reasoningChars >= 4000 triggers 4-step self-healing BEFORE retryableSummaryError,
  // appends brake hint, consumes extraGenerationBudget, and preserves >360s timeoutMs!
  const budget = { used: 0, max: 1 };
  const timeoutsSeen = [];
  const f1 = makeChainArgs({
    stream(req, n) {
      return (async function* () {
        if (n === 1) {
          yield { type: 'reasoning-delta', index: 0, text: 't'.repeat(4200) };
          yield { type: 'finish', kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'server hiccup during reasoning' } };
          return;
        }
        yield { type: 'text-delta', index: 0, text: 'accepted summary' };
        yield { type: 'finish', kind: 'stop' };
      })();
    },
    extraOptions: {
      timeoutMs: 480000,
      extraGenerationBudget: budget,
      afterRequest: (meta) => {
        if (meta?.requestStarted) timeoutsSeen.push(meta?.effort);
      },
    },
  });
  const res1 = await summarizeWithChain(f1.args);
  assert.equal(res1.rawText, 'accepted summary');
  assert.equal(f1.calls.length, 2);
  assert.equal(budget.used, 1, 'reasoningExhausted rescue must account in extraGenerationBudget');
  assert.equal(f1.calls[0].reasoningEffort, 'low');
  assert.equal(f1.calls[0].maxTokens, 8192);
  assert.equal(f1.calls[1].reasoningEffort, 'none');
  assert.equal(f1.calls[1].maxTokens, 24576);
  const lastMsgText = blocksToText(f1.calls[1].messages.at(-1).content);
  assert.match(lastMsgText, /internal reasoning/i);

  // Verify timeout escalation formula keeps >360s unchanged while doubling 120s -> 240s and clamping 250s -> 360s
  const f2 = makeChainArgs({
    async *stream(_req, n) {
      if (n === 1) {
        yield { type: 'reasoning-delta', index: 0, text: 't'.repeat(4100) };
        yield { type: 'finish', kind: 'error', failure: { code: 'STREAM_ERROR', message: 'stream cut off' } };
        return;
      }
      yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'finish', kind: 'stop' };
    },
    resolveModelInfo: async () => ({ id: 'm', provider: 'p', maxOutputTokens: 28000, reasoning: { efforts: ['low', 'minimal'] } }),
    extraOptions: { timeoutMs: 480000 },
  });
  const diagRoot = await mkdtemp(join(testBaseRoot, 'weave-w2c-tmo-'));
  try {
    const diag = new FailureDiagnostics(diagRoot);
    await diag.run(f2.args.agent.session, { trigger: 'manual' }, () => summarizeWithChain(f2.args));
    const files = await readdir(diag.root);
    assert.equal(files.length, 1);
    const report = JSON.parse(await readFile(join(diag.root, files[0]), 'utf8'));
    assert.equal(report.attempts[0].timeoutMs, 480000);
    assert.equal(report.attempts[1].timeoutMs, 480000, '>360s timeout must never be shortened');
    assert.equal(report.attempts[1].maxTokens, 24576);
    assert.equal('reasoningEffort' in f2.calls[1], false, 'unsupported "none" omits reasoningEffort instead of throwing');
  } finally {
    await rm(diagRoot, { recursive: true, force: true });
  }

  // Double timeout check on 120s -> 240s
  const f3 = makeChainArgs({
    async *stream(_req, n) {
      if (n === 1) {
        yield { type: 'reasoning-delta', index: 0, text: 't'.repeat(4100) };
        yield { type: 'finish', kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'fail' } };
        return;
      }
      yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'finish', kind: 'stop' };
    },
    extraOptions: { timeoutMs: 120000 },
  });
  const diagRoot2 = await mkdtemp(join(testBaseRoot, 'weave-w2c-tmo2-'));
  try {
    const diag2 = new FailureDiagnostics(diagRoot2);
    await diag2.run(f3.args.agent.session, { trigger: 'manual' }, () => summarizeWithChain(f3.args));
    const files = await readdir(diag2.root);
    const report = JSON.parse(await readFile(join(diag2.root, files[0]), 'utf8'));
    assert.equal(report.attempts[0].timeoutMs, 120000);
    assert.equal(report.attempts[1].timeoutMs, 240000);
  } finally {
    await rm(diagRoot2, { recursive: true, force: true });
  }
});

await test('output-cap-uses-local-tokenRequestLimit-and-route-cache-writes-only-after-validate', async () => {
  // 1) Request-local capacity derives real tokenRequestLimit without mutating shared capacity
  const baseCap = await resolveSummaryCapacity(
    { llm: { resolveModelInfo: async () => ({ contextWindow: 40000 }) } },
    { targets: [{ provider: 'p', model: 'm' }] },
    resolveConfig({}).config,
  );
  const beforeOut = baseCap.targets[0].output;
  const beforeLimit = tokenRequestLimit(baseCap.targets[0]);
  const derivedCap = deriveRequestCapacityForMaxTokens(baseCap, { provider: 'p', model: 'm' }, 24576);
  assert.equal(baseCap.targets[0].output, beforeOut, 'shared capacity must remain unmutated');
  assert.equal(tokenRequestLimit(baseCap.targets[0]), beforeLimit);
  assert.equal(derivedCap.targets[0].output, 24576);
  assert.ok(tokenRequestLimit(derivedCap.targets[0]) < beforeLimit);

  // Input fits 8192 output cap (window 40k, margin 8k, ratio 0.85 -> 20298 tok)
  // but exceeds 24576 output cap (window 40k - 24576 = 15424, margin 7712 -> 6555 tok)!
  const midInput = { messages: [{ role: 'user', content: [{ type: 'text', text: 'word '.repeat(9000) }] }] };
  const fitBase = buildSummaryRequest(midInput, { language: 'en' });
  assertSummaryCapacity(fitBase, baseCap, { provider: 'p', model: 'm' });
  assert.throws(
    () => assertSummaryCapacity(fitBase, derivedCap, { provider: 'p', model: 'm' }),
    (err) => err?.code === 'CONTEXT_WINDOW_EXCEEDED' && err?.localCapacityRejection === true,
  );

  // 2) Route cache must NOT be written when validate() rejects rescue output!
  const rejF = makeChainArgs({
    async *stream(_req, n) {
      if (n === 1) {
        yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4200) };
        yield { type: 'finish', kind: 'error', failure: { code: 'EMPTY_SUMMARY', message: 'empty' } };
        return;
      }
      yield { type: 'text-delta', index: 0, text: 'bad invalid prose' };
      yield { type: 'finish', kind: 'stop' };
    },
    extraOptions: {
      validate: () => ({ ok: false, code: 'CONSTRAINT_LOST', message: 'missing rule' }),
    },
  });
  await assert.rejects(() => summarizeWithChain(rejF.args));
  assert.equal(getReasoningRouteHint(rejF.llm, 'p/m'), null, 'unvalidated output must NOT pollute route cache');

  // 3) Route cache writes ONLY after validate() passes, caps at 128 routes, and expires after 60m
  const okF = makeChainArgs({
    async *stream(_req, n) {
      if (n === 1) {
        yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4200) };
        yield { type: 'finish', kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'err' } };
        return;
      }
      yield { type: 'text-delta', index: 0, text: 'accepted clean summary' };
      yield { type: 'finish', kind: 'stop' };
    },
    extraOptions: {
      validate: (r) => ({ ok: r.rawText === 'accepted clean summary' }),
    },
  });
  await summarizeWithChain(okF.args);
  const cachedHint = getReasoningRouteHint(okF.llm, 'p/m');
  assert.deepEqual({ preferEffortNone: cachedHint?.preferEffortNone, minMaxTokens: cachedHint?.minMaxTokens }, { preferEffortNone: true, minMaxTokens: 24576 });

  // Expired after 60 min
  const t0 = Date.now();
  assert.equal(getReasoningRouteHint(okF.llm, 'p/m', t0 + 61 * 60 * 1000), null);

  // Bounded at 128 routes
  const boundLlm = { id: 'bounded-llm' };
  for (let i = 0; i < 140; i += 1) {
    rememberReasoningRouteHint(boundLlm, `p/model-${i}`, { preferEffortNone: true, minMaxTokens: 24576 }, t0 + i);
  }
  assert.equal(getReasoningRouteHint(boundLlm, 'p/model-0', t0 + 200), null, 'oldest route beyond 128 cap must be evicted');
  assert.ok(getReasoningRouteHint(boundLlm, 'p/model-139', t0 + 200), 'newest route within 128 cap must remain cached');

  // 4) Large first-attempt span with cached minMaxTokens falls back cleanly to options.maxTokens instead of self-rejecting
  const fallbackCalls = [];
  const fbLlm = {
    async resolveModelInfo() {
      return { contextWindow: 40000, maxOutputTokens: 16384 };
    },
    async *stream(req) {
      fallbackCalls.push(req);
      yield { type: 'text-delta', index: 0, text: 'large span summary' };
      yield { type: 'finish', kind: 'stop' };
    },
  };
  rememberReasoningRouteHint(fbLlm, 'p/m', { preferEffortNone: true, minMaxTokens: 24576 });
  const fbRes = await summarizeWithTarget({
    ctx: { llm: fbLlm },
    agent: { session: { id: `sess-${randomUUID()}`, toolHistory: () => [] } },
    input: midInput,
    target: { provider: 'p', model: 'm' },
    options: { maxTokens: 8192, timeoutMs: 120000, language: 'en', capacity: baseCap, summaryReasoningEffort: 'auto' },
    signal: new AbortController().signal,
  });
  assert.equal(fbRes.rawText, 'large span summary');
  assert.equal(fallbackCalls[0].maxTokens, 8192, 'must fall back cleanly to options.maxTokens when cached minMaxTokens shrinks local request limit below input');

  // 5) Reasoning rescue accounts for reasoningBrakeHint overhead when selecting candidate maxTokens
  // On 40k window with 24576 output cap, tokenRequestLimit is 6555. Craft input ~6530 tokens so attempt 1 (8192)
  // fits, adding reasoningBrakeHint (+~49 tok) pushes retry > 6555 under 24576, so rescue MUST step down to 16384!
  const brakeCap = await resolveSummaryCapacity(
    { llm: { resolveModelInfo: async () => ({ contextWindow: 40000 }) } },
    { targets: [{ provider: 'p', model: 'm' }] },
    resolveConfig({}).config,
  );
  const req24kLimit = tokenRequestLimit(deriveRequestCapacityForMaxTokens(brakeCap, { provider: 'p', model: 'm' }, 24576).targets[0]);
  let padWords = 9000;
  let brakeBoundaryInput;
  while (padWords < 20000) {
    brakeBoundaryInput = { messages: [{ role: 'user', content: [{ type: 'text', text: 'w '.repeat(padWords) }] }] };
    const probe = buildSummaryRequest(brakeBoundaryInput, { language: 'en' });
    if (probe.inputTokens >= req24kLimit - 15) break;
    padWords += Math.max(10, Math.floor((req24kLimit - probe.inputTokens) * 1.5));
  }
  const reqNoBrake = buildSummaryRequest(brakeBoundaryInput, { language: 'en' });
  const reqWithBrake = buildSummaryRequest(brakeBoundaryInput, { language: 'en', reasoningBrakeHint: true });
  assert.ok(reqNoBrake.inputTokens <= req24kLimit && reqWithBrake.inputTokens > req24kLimit, `fixture must straddle ${req24kLimit}: noBrake=${reqNoBrake.inputTokens}, withBrake=${reqWithBrake.inputTokens}`);
  const rescueF = makeChainArgs({
    extraInput: brakeBoundaryInput,
    extraOptions: { capacity: brakeCap, retryCount: 1 },
    async *stream(_req, n) {
      if (n === 1) {
        yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4200) };
        yield { type: 'finish', kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'starved' } };
        return;
      }
      yield { type: 'text-delta', index: 0, text: 'rescued at 16384' };
      yield { type: 'finish', kind: 'stop' };
    },
  });
  const rescueRes = await summarizeWithChain(rescueF.args);
  assert.equal(rescueRes.rawText, 'rescued at 16384');
  assert.deepEqual(rescueF.calls.map((c) => c.maxTokens), [8192, 16384]);
});

await test('stall-timer-keeps-active-stream-alive-and-aborts-silent-hang', async () => {
  // Active slow stream every 45ms for 225ms with stallTimeoutMs=110 must succeed
  const activeF = makeChainArgs({
    async *stream() {
      for (let i = 0; i < 5; i += 1) {
        await new Promise((r) => setTimeout(r, 45));
        yield { type: 'reasoning-delta', index: 0, text: `step-${i} ` };
      }
      yield { type: 'text-delta', index: 1, text: 'completed active stream' };
      yield { type: 'finish', kind: 'stop' };
    },
    extraOptions: { stallTimeoutMs: 110, timeoutMs: 10000 },
  });
  const res = await summarizeWithTarget({
    ctx: activeF.args.ctx,
    agent: activeF.args.agent,
    input: activeF.args.input,
    target: activeF.args.chain.targets[0],
    options: activeF.args.options,
    signal: activeF.args.signal,
  });
  assert.equal(res.rawText, 'completed active stream');

  // Silent hang after chunk aborts at stallTimeoutMs=100ms
  const hangF = makeChainArgs({
    stream() {
      return {
        [Symbol.asyncIterator]() {
          let first = true;
          return {
            next() {
              if (first) {
                first = false;
                return Promise.resolve({ done: false, value: { type: 'reasoning-delta', index: 0, text: 'initial' } });
              }
              return new Promise(() => {});
            },
            return() {
              return Promise.resolve({ done: true });
            },
          };
        },
      };
    },
    extraOptions: { stallTimeoutMs: 100, timeoutMs: 15000, retryCount: 0 },
  });
  const t0 = performance.now();
  await assert.rejects(
    () =>
      summarizeWithTarget({
        ctx: hangF.args.ctx,
        agent: hangF.args.agent,
        input: hangF.args.input,
        target: hangF.args.chain.targets[0],
        options: hangF.args.options,
        signal: hangF.args.signal,
      }),
    (e) => e?.code === 'SUMMARY_TIMEOUT' && /stalled/i.test(e.message),
  );
  assert.ok(performance.now() - t0 < 2000, 'stall timer must abort long before 15s total deadline');
});

await test('foreground-single-span-decompress-uses-stripUnsignedReasoning-once-and-ignores-continuation', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-w2c-decomp-'));
  try {
    const events = [];
    const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
    const calls = [];
    const session = {
      id: `decomp-${randomUUID()}`,
      surface,
      get seq() { return events.length; },
      eventAt: (seq) => events[seq],
      snapshotEvents: () => [...events],
      requestHeader: () => ({ config: { provider: 'p', model: 'm', maxTokens: 4096 }, tools: [] }),
      toolHistory: () => [],
      deriveEventMessage(e) {
        if (!e) return undefined;
        if (e.type === 'system/message' || e.type === 'assistant/message') return e.data?.message ?? e.data;
        if (e.type === 'user/message') return e.data;
        return undefined;
      },
      append(type, data, opts = {}) {
        const ev = { seq: events.length, time: Date.now(), type, data };
        events.push(ev);
        if (opts.surfaceOp?.op === 'replace') {
          const a = surface.nodes.indexOf(opts.surfaceOp.startSeq);
          const b = surface.nodes.indexOf(opts.surfaceOp.endSeq);
          surface.nodes.splice(a, b - a + 1, ev.seq);
          surface.replaceGeneration += 1;
        } else if (opts.surfaceOp === 'append') {
          surface.nodes.push(ev.seq);
        }
        return ev;
      },
    };
    const add = (role, content, kind = role) =>
      session.append(
        `${role}/message`,
        role === 'user'
          ? { id: randomUUID(), role, content, source: { kind: kind === 'user' ? 'user' : kind } }
          : { message: { id: randomUUID(), role, content } },
        { surfaceOp: 'append' },
      );

    add('system', [{ type: 'text', text: 'Sys.' }]);
    add('user', [{ type: 'text', text: 'Always keep database checksum verification enabled.' }]);
    add('assistant', [
      { type: 'reasoning', text: 'unsigned old chain of thought '.repeat(1200) },
      { type: 'text', text: 'Work summary step 1. ' + 'detail '.repeat(400) },
    ]);
    add('user', [{ type: 'text', text: 'Continue with step 2.' }]);
    add('assistant', [
      { type: 'reasoning', text: 'more unsigned thoughts '.repeat(1200) },
      { type: 'text', text: 'Work summary step 2. ' + 'detail '.repeat(400) },
    ]);
    add('user', [{ type: 'text', text: 'Tail question.' }]);

    let phase = 0;
    const ctx = {
      on: () => () => {},
      provide: () => {},
      logger: { info: () => {}, warn: () => {} },
      sessions: { flush: async () => {} },
      tokenMeter: {
        measure: () => {
          const nodes = surface.nodes.map((seq) => {
            const msg = session.deriveEventMessage(events[seq]);
            const raw = (msg?.content ?? []).map((b) => b.text ?? '').join('\n');
            return { seq, tokens: Math.max(1, approxTokens(raw)) };
          });
          return { nodes, totalTokens: nodes.reduce((n, x) => n + x.tokens, 0) };
        },
      },
      llm: {
        async resolveModelInfo() { return { contextWindow: 200000 }; },
        async *stream(req) {
          calls.push(req);
          phase += 1;
          const hasUnsigned = JSON.stringify(req.messages).includes('unsigned old chain of thought') ||
            JSON.stringify(req.messages).includes('more unsigned thoughts');
          // Calls 1 & 2 (initial + rescue) fail with zero-text reasoningExhausted while unsigned reasoning is present;
          // Call 3 happens after foreground decompression reselect strips unsigned reasoning!
          if (phase <= 2 && hasUnsigned) {
            yield { type: 'reasoning-delta', index: 0, text: 'x'.repeat(4200) };
            yield { type: 'finish', kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'thinking exhausted' } };
            return;
          }
          yield { type: 'text-delta', index: 0, text: validV2Summary() };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    };
    const cfg = resolveConfig({
      archiveDir: join(root, 'archive'),
      language: 'en',
      cachePreservePrefix: true,
      summaryRetryCount: 2,
      summaryRetryDelayMs: 0,
      manualRetainTokens: 0,
      continuationEnabled: false,
      auditBlockOnLoss: false,
    }).config;
    const engine = new WeaveCompactionEngine(ctx, cfg);
    engine.historyToolsAvailable = true;
    const agent = { session, options: { provider: 'p', model: 'm', reasoningEffort: 'low' }, runMaintenance: (fn) => fn(new AbortController().signal) };

    const res = await engine.compactNow(agent, new AbortController().signal);
    assert.ok(res?.compactionId);
    assert.equal(calls.length, 3, '2 failed calls + 1 decompressed foreground retry');
    assert.ok(JSON.stringify(calls[0].messages).includes('unsigned old chain of thought'), 'first attempt uses verbatim prefix');
    assert.equal(JSON.stringify(calls[2].messages).includes('unsigned old chain of thought'), false, 'decompressed retry must force stripUnsignedReasoning: true');
    assert.equal(JSON.stringify(calls[2].messages).includes('more unsigned thoughts'), false);

    // At most 1 decompression even if decompressed retry STILL fails with reasoningExhausted
    const callsAlwaysFail = [];
    const ctxFail = {
      ...ctx,
      llm: {
        async resolveModelInfo() { return { contextWindow: 200000 }; },
        async *stream(req) {
          callsAlwaysFail.push(req);
          yield { type: 'reasoning-delta', index: 0, text: 'x'.repeat(4200) };
          yield { type: 'finish', kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'still exhausted' } };
        },
      },
    };
    const surfaceFail = { nodes: [...events.map((e) => e.seq)], replaceGeneration: 0, contentGeneration: 0 };
    const sessFail = { ...session, id: `decomp-fail-${randomUUID()}`, surface: surfaceFail };
    const engFail = new WeaveCompactionEngine(ctxFail, cfg);
    engFail.historyToolsAvailable = true;
    await assert.rejects(() =>
      engFail.compactNow({ session: sessFail, options: { provider: 'p', model: 'm', reasoningEffort: 'low' }, runMaintenance: (fn) => fn(new AbortController().signal) }, new AbortController().signal),
    );
    // Attempt 0: initial + rescue (2 calls), Decompress Attempt 1: initial + rescue (at most 2 calls) = 4 total max (no 2nd decompression!)
    assert.ok(callsAlwaysFail.length <= 4, `expected at most 4 calls across initial + 1 decompression, got ${callsAlwaysFail.length}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('summary-tool-call-isolates-input-removes-tools-and-toolHistory-and-never-poisons-cacheHealth', async () => {
  const sampleTools = [{ name: 'bash', description: 'run command', parameters: { type: 'object' } }];
  const input = {
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'System prompt.' }] },
      { role: 'user', content: [{ type: 'text', text: 'Run test.' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'tc-1', name: 'bash', arguments: '{"cmd":"npm test"}' }] },
      { role: 'tool', toolCallId: 'tc-1', toolName: 'bash', content: [{ type: 'text', text: 'ALL 10 TESTS PASSED' }] },
      { role: 'user', content: [{ type: 'text', text: 'Proceed.' }] },
    ],
    tools: sampleTools,
  };

  // Pure flattenToolInputForIsolation keeps role alternation valid & removes tools/toolCallId
  const flat = flattenToolInputForIsolation(input);
  assert.equal('tools' in flat, false);
  assert.equal(flat.messages.some((m) => m.role === 'tool'), false);
  assert.equal(flat.messages[2].content[0].text.includes('[Historical tool call: bash id=tc-1'), true);
  // Tool result (turned user) + following user merged cleanly into single user message
  assert.equal(flat.messages.length, 4);
  assert.equal(flat.messages[3].role, 'user');
  assert.match(blocksToText(flat.messages[3].content), /\[Historical tool result tool=bash id=tc-1\]/);
  assert.match(blocksToText(flat.messages[3].content), /ALL 10 TESTS PASSED/);
  assert.match(blocksToText(flat.messages[3].content), /Proceed\./);

  const cacheHealth = new RouteCacheHealthTracker();
  const observedEvents = [];
  const f = makeChainArgs({
    extraInput: input,
    async *stream(req, n) {
      if (n === 1 && Array.isArray(req.tools) && req.tools.length > 0) {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index: 0, delta: '{"cmd":"ls"}' };
        yield { type: 'finish', kind: 'tool-calls', usage: { inputTokens: 10000, outputTokens: 20, cacheReadTokens: 0 } };
        return;
      }
      yield { type: 'text-delta', index: 0, text: 'clean text summary' };
      yield { type: 'usage', usage: { inputTokens: 12000, outputTokens: 40, cacheReadTokens: 0 } };
      yield { type: 'finish', kind: 'stop' };
    },
    extraOptions: {
      preservePrefixCache: true,
      rebuildIsolatedInput: () => flattenToolInputForIsolation(input),
      onUsageObserved: (evt) => {
        observedEvents.push(evt);
        if (evt.isolatedTranscript === true) return;
        cacheHealth.recordObservation(evt.routeKey, { inputTokens: evt.inputTokens, usage: evt.usage, preservePrefixCache: evt.preservePrefixCache });
      },
    },
  });

  const res1 = await summarizeWithChain(f.args);
  assert.equal(res1.rawText, 'clean text summary');
  assert.equal(res1.isolatedTranscript, true);
  assert.equal(f.calls.length, 2);
  // Call 1 had tools & toolHistory; Call 2 (isolated retry) omitted BOTH tools and toolHistory!
  assert.ok(Array.isArray(f.calls[0].tools) && f.calls[0].tools.length === 1);
  assert.ok(Array.isArray(f.calls[0].toolHistory));
  assert.equal('tools' in f.calls[1], false, 'isolated retry must omit tools');
  assert.equal('toolHistory' in f.calls[1], false, 'isolated retry must omit toolHistory');
  assert.equal(hasToolIsolationRoute(f.llm, 'p/m'), true, 'SUMMARY_TOOL_CALL must populate 30m route cache');
  assert.equal(observedEvents.length, 1);
  assert.equal(observedEvents[0].isolatedTranscript, true);
  assert.equal(cacheHealth.shouldAdaptCompact('p/m'), false, 'isolated retry must NEVER poison cacheHealth');

  // Subsequent call within 30m hits route cache immediately on attempt 1 without hitting tools
  f.calls.length = 0;
  const res2 = await summarizeWithChain(f.args);
  assert.equal(res2.isolatedTranscript, true);
  assert.equal(f.calls.length, 1);
  assert.equal('tools' in f.calls[0], false);
  assert.equal('toolHistory' in f.calls[0], false);

  // Non-isolated call with preservePrefixCache: true must forward preservePrefixCache: true to onUsageObserved
  const verbatimObs = [];
  const vf = makeChainArgs({
    stream: async function* () {
      yield { type: 'text-delta', index: 0, text: 'verbatim summary' };
      yield { type: 'finish', kind: 'stop', usage: { inputTokens: 1200, outputTokens: 80, cacheReadTokens: 900 } };
    },
    extraOptions: {
      preservePrefixCache: true,
      onUsageObserved: (obs) => verbatimObs.push(obs),
    },
  });
  await summarizeWithChain(vf.args);
  assert.equal(verbatimObs.length, 1);
  assert.equal(verbatimObs[0].isolatedTranscript, false);
  assert.equal(verbatimObs[0].preservePrefixCache, true);
});

await test('localCheckpointBudgetTokens-single-span-trailing-fixedText-and-diagnostics-explanations', async () => {
  // 1) localCheckpointBudgetTokens appended in fixedText, NOT when instruction (continuation) is supplied
  const input = { messages: [{ role: 'user', content: [{ type: 'text', text: 'History item.' }] }] };
  const reqSingle = buildSummaryRequest(input, { language: 'en', localCheckpointBudgetTokens: 1850 });
  const reqCont = buildSummaryRequest(input, { language: 'en', instruction: 'Continue pages.', localCheckpointBudgetTokens: 1850 });
  assert.match(blocksToText(reqSingle.messages.at(-1).content), /roughly 1850 tokens/);
  assert.doesNotMatch(blocksToText(reqCont.messages.at(-1).content), /1850 tokens/);

  // 2) FailureDiagnostics numericKeys, attempts[].effort, SUMMARY_TOOL_CALL, and timeout explanation precedence
  const diagRoot = await mkdtemp(join(testBaseRoot, 'weave-w2c-diag-'));
  try {
    const diag = new FailureDiagnostics(diagRoot);
    const f = makeChainArgs({
      async *stream() {
        yield { type: 'reasoning-delta', index: 0, text: 't'.repeat(4200) };
        yield { type: 'finish', kind: 'error', failure: { code: 'SUMMARY_TIMEOUT', message: 'timeout' } };
      },
      extraOptions: { retryCount: 1 },
    });
    let thrown;
    try {
      await diag.run(f.args.agent.session, { trigger: 'manual' }, () => summarizeWithChain(f.args));
    } catch (e) {
      thrown = e;
    }
    const receipt = diagnosticFor(thrown);
    assert.ok(receipt?.path);
    const report = JSON.parse(await readFile(receipt.path, 'utf8'));
    assert.equal(report.attempts[0].effort, 'low');
    assert.equal(report.attempts[1].effort, 'none');
    assert.equal(report.attempts[0].progress.attemptedMaxTokens, 8192);
    assert.equal(report.attempts[1].progress.attemptedMaxTokens, 24576);
    assert.match(receipt.explanation, /内部推理|summaryReasoningEffort/);

    // Direct failureExplanation checks
    const toolErr = Object.assign(new Error('tool call attempted'), { code: 'SUMMARY_TOOL_CALL' });
    assert.match(failureExplanation(toolErr), /SUMMARY_TOOL_CALL/);

    // scope.attempts fallback triggers zero-text reasoning timeout explanation even when outer error lacks reasoningChars
    const plainTimeout = Object.assign(new Error('timed out after 120000ms'), { code: 'SUMMARY_TIMEOUT', timeoutMs: 120000 });
    const explainedFromScope = failureExplanation(plainTimeout, null, [
      { effort: 'low', maxTokens: 8192, zeroTextReasoning: true, progress: { textChars: 0, reasoningChars: 5100 } },
    ]);
    assert.match(explainedFromScope, /5100/);
    assert.match(explainedFromScope, /effort=low/);
  } finally {
    await rm(diagRoot, { recursive: true, force: true });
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
