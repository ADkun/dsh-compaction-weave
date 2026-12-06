import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decorateCompactCommand } from '../lib/command-compact.js';
import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import {
  FailureDiagnostics,
  diagnosticContext,
  failureExplanation,
  sanitizeCompactionTelemetry,
  sanitizeWindowLookupFailure,
} from '../lib/failure-diagnostics.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import { withStageTraceContext } from '../lib/stage-trace.js';
import { capacityLimit, resolveSummaryCapacity } from '../lib/summary-budget.js';
import { lockWindow, lookupProviderWindow, resetWindowCache } from '../lib/window.js';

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

function validV2Summary(rule = 'Preserve invariants.', body = 'Completed check cleanly.') {
  const headings = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);
  return headings
    .map((h, i) => {
      if (i === 0) return `${h}\n${rule}`;
      if (i === 1) return `${h}\n${body}`;
      if (i === 3) return `${h}\n[filled by engine]`;
      return `${h}\nContinue safely.`;
    })
    .join('\n\n');
}

function makeSessionHarness(root, { provider = 'p', model = 'm', resolveModelInfo = async () => ({}), extraConfig = {}, logs = [] } = {}) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const session = {
    id: `i36-${randomUUID()}`,
    surface,
    get seq() { return events.length; },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({ config: { provider, model, maxTokens: 4096 }, tools: [] }),
    toolHistory: () => [],
    deriveEventMessage(e) {
      if (!e) return undefined;
      if (e.type === 'system/message') return e.data?.message;
      if (e.type === 'assistant/message') return e.data?.message;
      if (e.type === 'user/message') return e.data;
      return undefined;
    },
    append(type, data, options = {}) {
      const ev = { seq: events.length, time: Date.now(), type, data };
      events.push(ev);
      const op = options.surfaceOp;
      if (op?.op === 'replace') {
        const a = surface.nodes.indexOf(op.startSeq);
        const b = surface.nodes.indexOf(op.endSeq);
        surface.nodes.splice(a, b - a + 1, ev.seq);
        surface.replaceGeneration += 1;
      } else if (op === 'append') {
        surface.nodes.push(ev.seq);
      }
      return ev;
    },
  };
  session.append('turn/start', { turn: 1 });
  const add = (role, text, kind) =>
    session.append(
      `${role}/message`,
      role === 'user'
        ? { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: kind ?? 'user' } }
        : { message: { id: randomUUID(), role, content: [{ type: 'text', text }], source: { kind: kind ?? (role === 'system' ? 'system-prompt' : 'model') } } },
      { surfaceOp: 'append' },
    );

  const measure = () => {
    const nodes = surface.nodes.map((seq) => ({
      seq,
      tokens: approxTokens(blocksToText(session.deriveEventMessage(events[seq])?.content)),
    }));
    return { nodes, totalTokens: nodes.reduce((a, b) => a + b.tokens, 0) };
  };

  const engine = new WeaveCompactionEngine(
    {
      on() {},
      provide() {},
      logger: {
        info: (m) => logs.push({ level: 'info', msg: String(m) }),
        warn: (m) => logs.push({ level: 'warn', msg: String(m) }),
        error: (m) => logs.push({ level: 'error', msg: String(m) }),
      },
      sessions: { async flush() {} },
      tokenMeter: { measure },
      llm: {
        ...(resolveModelInfo ? { resolveModelInfo } : {}),
        async *stream() {
          yield { type: 'text-delta', text: validV2Summary() };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    },
    resolveConfig({
      archiveDir: join(root, 'archive'),
      language: 'en',
      sessionMemoryMode: 'off',
      preserveRecentMessages: 1,
      ...extraConfig,
    }).config,
  );
  engine.historyToolsAvailable = true;
  const agent = { session, options: { provider, model, maxTokens: 4096 }, runMaintenance: (fn) => fn(new AbortController().signal) };
  return { engine, session, agent, add, measure, logs };
}

// ── 1. windowProviderMap Key Sanitization & Slash-Safe Lookup ────────────────

await test('windowProviderMap-sanitizes-invalid-keys-and-handles-slash-routes', () => {
  const { config } = resolveConfig({
    windowProviderMap: {
      '': 128000,
      '*': 128000,
      '*/*': 128000,
      '/*': 128000,
      '*/model': 128000,
      'anthropic/claude-*': 128000,
      ' p/m ': 128000,
      provider: 128000,
      'p//': 128000,
      '/m': 128000,
      'p/': 128000,
      'openrouter//*': 128000,
      'anthropic/*': 200_000,
      'anthropic/claude-opus-4': 1_000_000,
      'openrouter/us/*': 256_000,
      'openrouter/us/model': 512_000,
    },
  });

  const keys = Object.keys(config.windowProviderMap).sort();
  assert.deepEqual(keys, ['anthropic/*', 'anthropic/claude-opus-4', 'openrouter/us/*', 'openrouter/us/model']);

  // Direct invalid key passed to lookupProviderWindow cannot match wildcard or masquerade as config
  assert.equal(lookupProviderWindow({ '*': 999_999, '*/*': 999_999, 'anthropic/claude-*': 999_999 }, 'anthropic', 'claude-sonnet'), null);

  assert.deepEqual(lookupProviderWindow(config.windowProviderMap, 'anthropic', 'claude-opus-4'), {
    value: 1_000_000,
    matchKind: 'exact',
  });
  assert.deepEqual(lookupProviderWindow(config.windowProviderMap, 'anthropic', 'claude-sonnet'), {
    value: 200_000,
    matchKind: 'provider-wildcard',
  });
  assert.deepEqual(lookupProviderWindow(config.windowProviderMap, 'openrouter/us', 'model'), {
    value: 512_000,
    matchKind: 'exact',
  });
  assert.deepEqual(lookupProviderWindow(config.windowProviderMap, 'openrouter', 'us/model'), {
    value: 512_000,
    matchKind: 'exact',
  });
  assert.deepEqual(lookupProviderWindow(config.windowProviderMap, 'openrouter/us', 'other'), {
    value: 256_000,
    matchKind: 'provider-wildcard',
  });
});

// ── 2. Tiered Priority & Conservative Safety Min (ADR 2) ─────────────────────

await test('lockWindow-and-summary-capacity-tier-priority-and-conservative-min', async () => {
  resetWindowCache();
  // Case 1: provider/*: 1M + adapter: 128k -> window = 128k, safetyWindow = 128k, source = 'adapter' (must not inflate to 1M)
  const map1M = resolveConfig({ windowProviderMap: { 'acme/*': 1_000_000 } }).config.windowProviderMap;
  const r1 = lockWindow({
    session: { id: 'i36-r1' },
    provider: 'acme',
    model: 'mini-128k',
    adapterWindow: 128_000,
    providerMap: map1M,
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(r1.window, 128_000);
  assert.equal(r1.safetyWindow, 128_000);
  assert.equal(r1.source, 'adapter');

  // Case 2: provider/*: 200k + adapter: 1M -> safetyWindow = 200k (tightens inflated adapter)
  const map200k = resolveConfig({ windowProviderMap: { 'acme/*': 200_000 } }).config.windowProviderMap;
  const r2 = lockWindow({
    session: { id: 'i36-r2' },
    provider: 'acme',
    model: 'proxy-inflated',
    adapterWindow: 1_000_000,
    providerMap: map200k,
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(r2.window, 1_000_000);
  assert.equal(r2.safetyWindow, 200_000);
  assert.equal(r2.source, 'adapter');

  // Case 3: provider/*: 128k + provider/big: 1M + adapter: undefined -> window = 1M, safetyWindow = 1M (exact beats wildcard)
  const mapBoth = resolveConfig({ windowProviderMap: { 'acme/*': 128_000, 'acme/big': 1_000_000 } }).config.windowProviderMap;
  const r3 = lockWindow({
    session: { id: 'i36-r3' },
    provider: 'acme',
    model: 'big',
    adapterWindow: undefined,
    providerMap: mapBoth,
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(r3.window, 1_000_000);
  assert.equal(r3.safetyWindow, 1_000_000);
  assert.equal(r3.source, 'config');

  // Case 4: provider/*: 1M + adapter: undefined -> window = 1M, safetyWindow = 1M, source = 'config' & zero missing-window
  const r4 = lockWindow({
    session: { id: 'i36-r4' },
    provider: 'acme',
    model: 'custom-1m',
    adapterWindow: undefined,
    providerMap: map1M,
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(r4.window, 1_000_000);
  assert.equal(r4.safetyWindow, 1_000_000);
  assert.equal(r4.source, 'config');

  const capWildcard = await resolveSummaryCapacity(
    { llm: { resolveModelInfo: async () => ({}) } },
    { targets: [{ provider: 'acme', model: 'custom-1m' }] },
    resolveConfig({ windowProviderMap: { 'acme/*': 1_000_000 } }).config,
  );
  assert.equal(capWildcard.targets[0].window, 1_000_000);
  assert.equal(capWildcard.targets[0].source, 'target-metadata/config');
  assert.equal(capWildcard.windowLookupFailure, undefined);
});

// ── 3. missing-window First-Class Status, Zero-Noise on Match & Guidance Text ─

await test('missing-window-surfaces-on-fallback-only-and-cites-cordis-patch', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-i36-missing-'));
  try {
    // 3A. resolveModelInfo returns {} with no mapping -> missing-window on both session-window and summary-capacity
    const hFallback = makeSessionHarness(root, { provider: 'custom', model: 'unknown-x', resolveModelInfo: async () => ({}) });
    const traceEvents = [];
    const specFallback = await withStageTraceContext(
      { enabled: true, onEvent: (e) => traceEvents.push(e) },
      () => hFallback.engine._resolveSpec(hFallback.agent, null, new AbortController().signal),
    );
    assert.equal(specFallback.windowSource, 'fallback');
    assert.equal(specFallback.windowLookupFailure?.reason, 'missing-window');
    assert.equal(specFallback.windowLookupFailure?.source, 'session-window');
    assert.equal(specFallback.windowLookupFailure?.usedFallback, true);
    assert.equal(hFallback.engine._diagnosticContext(hFallback.agent).windowLookupFailure?.reason, 'missing-window');

    const rwTrace = traceEvents.find((e) => e.stage === 'resolveWindow');
    assert.ok(rwTrace);
    assert.equal(rwTrace.windowSource, 'fallback');
    assert.equal(rwTrace.windowLookupReason, 'missing-window');
    assert.equal(rwTrace.fallbackWindow, 200_000);

    const capMissingWin = await resolveSummaryCapacity(
      { llm: { resolveModelInfo: async () => ({}) } },
      { targets: [{ provider: 'custom', model: 'unknown-x' }] },
      resolveConfig({}).config,
    );
    assert.equal(capMissingWin.targets[0].source, 'configured-fallback');
    assert.equal(capMissingWin.windowLookupFailure?.reason, 'missing-window');
    assert.equal(capMissingWin.windowLookupFailure?.source, 'summary-capacity');
    assert.equal(capMissingWin.windowLookupFailure?.usedFallback, true);

    const msgCap = failureExplanation(
      Object.assign(new Error('too big'), { code: 'CONTEXT_WINDOW_EXCEEDED', localCapacityRejection: true, windowLookupFailure: capMissingWin.windowLookupFailure }),
    );
    assert.match(msgCap, /missing-window/);
    assert.match(msgCap, /cordis\.patch\.yml/);
    assert.doesNotMatch(msgCap, /在设置中通过/);

    const sanitizedMissing = sanitizeWindowLookupFailure({
      reason: 'missing-window',
      provider: 'custom',
      model: 'unknown-x',
      fallbackWindow: 200_000,
      source: 'session-window',
      usedFallback: true,
    });
    assert.equal(sanitizedMissing?.reason, 'missing-window');

    // 3B. provider/* hit -> zero missing-window noise
    const hMapped = makeSessionHarness(root, {
      provider: 'custom',
      model: 'unknown-x',
      resolveModelInfo: async () => ({}),
      extraConfig: { archiveDir: join(root, 'arch-mapped'), windowProviderMap: { 'custom/*': 128_000 } },
    });
    const specMapped = await hMapped.engine._resolveSpec(hMapped.agent, null, new AbortController().signal);
    assert.equal(specMapped.windowSource, 'config');
    assert.equal(specMapped.lockedWindow, 128_000);
    assert.equal(specMapped.windowLookupFailure, undefined);
    assert.equal(hMapped.engine._diagnosticContext(hMapped.agent).windowLookupFailure, undefined);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ── 4. budgetOnly Pre-Step Cache Regression ──────────────────────────────────

await test('budgetOnly-cache-hit-preserves-_lastWindowLookupFailure', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-i36-cachebug-'));
  try {
    const h = makeSessionHarness(root, { provider: 'custom', model: 'no-meta', resolveModelInfo: async () => ({}) });
    h.add('system', 'Sys.');
    h.add('user', 'Hello');
    const measured = h.measure();

    await h.engine._preStepCache.run({ measures: new Map(), specs: new Map() }, async () => {
      const full = await h.engine._resolveSpec(h.agent, measured, new AbortController().signal, { budgetOnly: false });
      assert.equal(full.windowLookupFailure?.reason, 'missing-window');
      assert.equal(h.engine._lastWindowLookupFailure?.get(h.session)?.reason, 'missing-window');

      const budget = await h.engine._resolveSpec(h.agent, measured, new AbortController().signal, { budgetOnly: true });
      assert.equal(budget.windowLookupFailure?.reason, 'missing-window');
      assert.equal(
        h.engine._lastWindowLookupFailure?.get(h.session)?.reason,
        'missing-window',
        'budgetOnly cache hit after fullSpec must not delete _lastWindowLookupFailure',
      );
    });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ── 5. Tier 2 Bounded Dedup Log & /compact Fallback Receipt Footnote ─────────

await test('dedup-fallback-log-and-compact-receipt-footnote', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-i36-tier2-'));
  try {
    const h = makeSessionHarness(root, { provider: 'custom', model: 'unknown-m', resolveModelInfo: async () => ({}), extraConfig: { manualRetainTokens: 0 } });
    h.add('system', 'System prompt.');
    h.add('user', 'Preserve invariants.');
    h.add('assistant', 'Detailed analysis block. '.repeat(400));
    h.add('user', 'Tail check.');
    h.session.append('turn/end', { turn: 1 });

    // Repeated _resolveSpec on same session+route emits only 1 fallback warning
    await h.engine._resolveSpec(h.agent, null, new AbortController().signal);
    await h.engine._resolveSpec(h.agent, null, new AbortController().signal);
    const fbLogs = h.logs.filter((l) => l.msg.includes('using fallbackWindow=200000'));
    assert.equal(fbLogs.length, 1);

    // Bounded set caps at 256 across many routes
    for (let i = 0; i < 300; i += 1) {
      const sTmp = { ...h.session, id: `s-${i}` };
      await h.engine._resolveSpec({ ...h.agent, session: sTmp, options: { provider: 'custom', model: `m-${i}`, maxTokens: 4096 } }, null, new AbortController().signal);
    }
    assert.ok(h.engine._loggedFallbackWindowRoutes.size <= 256, `expected <=256 bounded entries, got ${h.engine._loggedFallbackWindowRoutes.size}`);

    // /compact manual receipt appends brief fallback footnote ONLY on fallback window
    const decorated = decorateCompactCommand(
      {
        name: 'compact',
        handler: async (inv) => {
          await h.engine.compactNow(inv.agent, inv.signal, inv.commandId);
          return { kind: 'success', text: 'Compaction completed.' };
        },
      },
      h.engine,
    );
    const fallbackRes = await decorated.handler({ agent: h.agent, signal: new AbortController().signal, commandId: 'cmd-fb' });
    assert.equal(fallbackRes.kind, 'success', fallbackRes.text);
    assert.match(fallbackRes.text, /窗口来源：回退上限 200000/);
    assert.match(fallbackRes.text, /cordis\.patch\.yml/);

    // Known adapter window produces ZERO fallback footnote and ZERO windowSource telemetry
    assert.equal(sanitizeCompactionTelemetry({ stagePath: 's2-llm', windowSource: 'adapter', fallbackWindow: 200000 }).windowSource, undefined);

    const hKnown = makeSessionHarness(root, {
      provider: 'known',
      model: 'm-128k',
      resolveModelInfo: async () => ({ contextWindow: 128_000 }),
      extraConfig: { archiveDir: join(root, 'arch-known'), manualRetainTokens: 0 },
    });
    hKnown.add('system', 'System prompt.');
    hKnown.add('user', 'Preserve invariants.');
    hKnown.add('assistant', 'Detailed analysis block. '.repeat(400));
    hKnown.add('user', 'Tail check.');
    hKnown.session.append('turn/end', { turn: 1 });
    const decoratedKnown = decorateCompactCommand(
      {
        name: 'compact',
        handler: async (inv) => {
          await hKnown.engine.compactNow(inv.agent, inv.signal, inv.commandId);
          return { kind: 'success', text: 'Compaction completed.' };
        },
      },
      hKnown.engine,
    );
    const knownRes = await decoratedKnown.handler({ agent: hKnown.agent, signal: new AbortController().signal, commandId: 'cmd-known' });
    assert.equal(knownRes.kind, 'success', knownRes.text);
    assert.doesNotMatch(knownRes.text, /回退上限/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ── 6. Multi-Target Primary-Target Isolation (ADR 4) ─────────────────────────

await test('multi-target-backup-fallback-never-pollutes-primary-diagnostics-or-singleTarget', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-i36-adr4-'));
  try {
    const cfg = resolveConfig({}).config;
    const chain = {
      targets: [
        { provider: 'big', model: 'primary-1m' },
        { provider: 'backup', model: 'unknown-backup' },
      ],
    };
    const ctx = {
      llm: {
        resolveModelInfo: async (provider, model) => {
          if (provider === 'big' && model === 'primary-1m') return { contextWindow: 1_000_000 };
          throw Object.assign(new Error('backup lookup failed'), { code: 'UNKNOWN_MODEL' });
        },
      },
    };

    // singleTarget: true resolves ONLY primary -> 1M capacity, zero lookup failure
    const singleCap = await resolveSummaryCapacity(ctx, chain, cfg, undefined, { singleTarget: true });
    assert.equal(singleCap.targets.length, 1);
    assert.equal(singleCap.targets[0].window, 1_000_000);
    assert.equal(singleCap.windowLookupFailure, undefined);
    assert.ok(capacityLimit(singleCap) > 400_000);

    // Explicit multi-target API still resolves backup in targets[1] WITHOUT polluting capacity.windowLookupFailure or FailureDiagnostics scope
    const diag = new FailureDiagnostics(join(root, 'diag'));
    const session = { id: 'adr4-sess' };
    await assert.rejects(
      diag.run(session, { trigger: 'manual', reportContext: diagnosticContext({ session, options: { provider: 'big', model: 'primary-1m' } }, cfg) }, async () => {
        const multiCap = await resolveSummaryCapacity(ctx, chain, cfg, undefined, { singleTarget: false });
        assert.equal(multiCap.targets.length, 2);
        assert.equal(multiCap.targets[0].window, 1_000_000);
        assert.equal(multiCap.targets[1].window, 200_000);
        assert.equal(multiCap.targets[1].windowLookupFailure?.code, 'UNKNOWN_MODEL');
        assert.equal(multiCap.windowLookupFailure, undefined, 'secondary target fallback must not set primary windowLookupFailure');
        throw Object.assign(new Error('force log write'), { code: 'UNKNOWN' });
      }),
    );
    const diagFiles = await (await import('node:fs/promises')).readdir(diag.root);
    const log = JSON.parse(await readFile(join(diag.root, diagFiles.find((f) => f.endsWith('.json'))), 'utf8'));
    assert.equal(log.context.windowLookupFailure, undefined, 'backup target lookup failure must not pollute global diagnostic context');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
