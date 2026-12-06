import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { actionState } from '../lib/action-state.js';
import {
  auditCompaction,
  auditInstructionProvenance,
  extractConstraintLines,
  negationsOf,
  scalarRequirement,
  summarizeProvenanceFailures,
} from '../lib/audit.js';
import {
  DEFAULT_CONFIG,
  normalizeObservationMaskingEnabled,
  resolveConfig,
  resolveTargetPolicy,
} from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { HISTORY_SNAPSHOT_WARNING, HISTORY_TOOLS } from '../lib/history.js';
import { apply as mountGate } from '../lib/index.js';
import { approxTokens } from '../lib/meter.js';
import { registerCompactionTool } from '../lib/proactive.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import { SessionMemoryManager } from '../lib/session-memory.js';
import {
  handleSummaryConfigRpc,
  mergeSummaryConfig,
  readSummaryConfig,
  validateSummaryConfig,
} from '../lib/summary-config.js';
import {
  isAnthropicReasoningRoute,
  resolveReasoningEffort,
  summarizeWithChain,
} from '../lib/summary.js';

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
const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const EN_HEADINGS = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);

function makeSummary(body, section6 = '[filled by engine]') {
  return EN_HEADINGS.map((h, idx) => `${h}\n${idx === 5 ? section6 : idx === 8 ? body : 'Archived progress.'}`).join('\n\n');
}

function makeMockSession({ id = `w4-${randomUUID()}`, provider = 'openai', model = 'gpt-4o', maxTokens = 8192, reasoningEffort } = {}) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0 };
  let requestConfig = {
    provider,
    model,
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  };
  return {
    id,
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({ config: requestConfig }),
    setRequestConfig(next) {
      requestConfig = { ...next };
    },
    toolHistory: () => [],
    deriveEventMessage(event) {
      if (!event) return undefined;
      if (event.type === 'system/message') return event.data?.message ?? event.data;
      if (event.type === 'user/message') return event.data;
      if (event.type === 'assistant/message') return event.data?.message ?? event.data;
      if (event.type === 'tool/result') return event.data?.message ?? event.data;
      return undefined;
    },
    append(type, data, options) {
      const ev = {
        seq: events.length,
        time: Date.now(),
        type,
        data,
        ...(options?.surfaceOp ? { surfaceOp: options.surfaceOp } : {}),
        ...(options?.sourceEventSeqs ? { sourceEventSeqs: [...options.sourceEventSeqs] } : {}),
      };
      events.push(ev);
      if (options?.surfaceOp?.op === 'replace') {
        const sIdx = surface.nodes.indexOf(options.surfaceOp.startSeq);
        const eIdx = surface.nodes.indexOf(options.surfaceOp.endSeq);
        assert.ok(sIdx >= 0 && eIdx >= sIdx, 'invalid mock replace range');
        surface.nodes.splice(sIdx, eIdx - sIdx + 1, ev.seq);
        surface.replaceGeneration += 1;
      } else if (type === 'user/message' || type === 'assistant/message' || type === 'tool/result' || type === 'system/message') {
        surface.nodes.push(ev.seq);
      }
      return ev;
    },
  };
}

// ── 1. Wave 4 P0-1 Items A/B+B5/C/D ─────────────────────────────────────────

// [ARCHIVED v0.8.0 Step 2 A1 (W4-P0-1-item-A-unpunctuated-cn-questions-skipped-and-provenance-non-grant): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// [ARCHIVED v0.8.0 Step 2 A1 (W4-P0-1-item-B-actionState-and-B5-provenance-grants-and-exec-family): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// [ARCHIVED v0.8.0 Step 2 A1 (W4-P0-1-item-C-fenced-untrusted-split-and-item-D-seq35577-paraphrases): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// ── 2. Wave 4 P1-1 / P1-6 / P1-5 ────────────────────────────────────────────

// [ARCHIVED v0.8.0 Step 2 A1 (W4-P1-1-ownedByPeer-and-P1-6-rule-ordinal-exclusions): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// [ARCHIVED v0.8.0 Step 2 A1 (W4-P1-5-auditCompaction-n80-latency-and-differential-equivalence): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// ── 3. Wave 4 P1-2 / P1-3 / P1-4 / P1-7 / P2-2 ──────────────────────────────

await test('W4-P1-2-reservedCompletionTokens-ignores-stale-header-on-route-mismatch', async () => {
  const root = await mkdtemp(join(TEST_BASE, 'weave-w4-header-'));
  try {
    const config = resolveConfig({
      archiveDir: join(root, 'sessions'),
      windowProviderMap: { 'target-p/target-64k': 65536, 'big-p/big-200k': 200000 },
    }).config;
    const engine = new WeaveCompactionEngine(
      {
        on() {},
        provide() {},
        sessions: { async flush() { return true; } },
        llm: {
          resolveModelInfo: async (_p, model) =>
            model === 'target-64k'
              ? { contextWindow: 65536, defaultMaxTokens: 4096 }
              : { contextWindow: 200000, defaultMaxTokens: 64000 },
        },
        tokenMeter: {
          estimateMessage: () => 20,
          measure: (session) => {
            const nodes = session.surface.nodes.map((seq) => ({ seq, tokens: 20 }));
            return { nodes, totalTokens: nodes.length * 20 };
          },
        },
      },
      config,
    );

    const session = makeMockSession({ provider: 'big-p', model: 'big-200k', maxTokens: 64000 });
    session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Hi' }] }, { surfaceOp: 'append' });

    const mismatchedAgent = {
      session,
      options: { provider: 'target-p', model: 'target-64k' },
      model: { current: () => ({ provider: 'target-p', model: 'target-64k' }) },
    };
    assert.equal(engine._reservedCompletionTokens(mismatchedAgent, 4096, 'target-p', 'target-64k'), 4096);
    const budgetSpec = await engine._resolveSpec(mismatchedAgent, undefined, { budgetOnly: true });
    assert.equal(budgetSpec.messageBudgetTokens, 65536 - 4096);

    // Matching header route still honors header maxTokens
    session.setRequestConfig({ provider: 'target-p', model: 'target-64k', maxTokens: 8192 });
    assert.equal(engine._reservedCompletionTokens(mismatchedAgent, 4096, 'target-p', 'target-64k'), 8192);
    const matchedBudgetSpec = await engine._resolveSpec(mismatchedAgent, undefined, { budgetOnly: true });
    assert.equal(matchedBudgetSpec.messageBudgetTokens, 65536 - 8192);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('W4-P1-3-route-aware-auto-reasoning-effort-and-manual-overrides', async () => {
  assert.equal(isAnthropicReasoningRoute({ provider: 'anthropic', model: 'claude-sonnet-4' }), true);
  assert.equal(isAnthropicReasoningRoute({ provider: 'bedrock', model: 'anthropic.claude-3-7' }), true);
  assert.equal(isAnthropicReasoningRoute({ provider: 'deepseek', model: 'deepseek-chat' }), false);

  // 'auto': Anthropic inherits; non-Anthropic caps active to 'low'; thinking OFF stays undefined
  assert.equal(resolveReasoningEffort('high', 'auto', { provider: 'anthropic', model: 'claude-sonnet-4' }), 'high');
  assert.equal(resolveReasoningEffort('xhigh', 'auto', { provider: 'anthropic', model: 'claude-opus-4' }), 'xhigh');
  assert.equal(resolveReasoningEffort('high', 'auto', { provider: 'deepseek', model: 'deepseek-reasoner' }), 'low');
  assert.equal(resolveReasoningEffort('minimal', 'auto', { provider: 'deepseek', model: 'deepseek-reasoner' }), 'minimal');
  assert.equal(resolveReasoningEffort(undefined, 'auto', { provider: 'anthropic', model: 'claude-sonnet-4' }), undefined);
  assert.equal(resolveReasoningEffort(null, 'auto', { provider: 'deepseek', model: 'deepseek-chat' }), undefined);

  // Explicit user selection overrides route defaults
  assert.equal(resolveReasoningEffort(undefined, 'low', { provider: 'anthropic', model: 'claude-sonnet-4' }), 'low');
  assert.equal(resolveReasoningEffort('high', 'medium', { provider: 'deepseek', model: 'deepseek-chat' }), 'medium');
  assert.equal(resolveReasoningEffort('high', 'none', { provider: 'anthropic', model: 'claude-sonnet-4' }), undefined);
  assert.equal(resolveReasoningEffort('high', 'inherit', { provider: 'deepseek', model: 'deepseek-reasoner' }), 'high');

  const runWith = async ({ provider, model, primaryEffort, policy }) => {
    const calls = [];
    await summarizeWithChain({
      ctx: {
        llm: {
          async *stream(opts) {
            calls.push(opts);
            yield { type: 'text-delta', text: 'Summary.' };
            yield { type: 'finish', kind: 'stop' };
          },
        },
      },
      agent: { session: { id: 'w4-effort' } },
      input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'History.' }] }] },
      chain: {
        targets: [
          {
            provider,
            model,
            ...(primaryEffort === undefined ? {} : { reasoningEffort: primaryEffort }),
          },
        ],
        source: 'session',
      },
      options: { retryCount: 0, retryDelayMs: 0, maxTokens: 4096, timeoutMs: 5000, language: 'en', reasoningEffortPolicy: policy },
      signal: new AbortController().signal,
    });
    return calls[0];
  };

  assert.equal((await runWith({ provider: 'anthropic', model: 'claude-sonnet-4', primaryEffort: 'high', policy: 'auto' })).reasoningEffort, 'high');
  assert.equal('reasoningEffort' in (await runWith({ provider: 'anthropic', model: 'claude-sonnet-4', primaryEffort: undefined, policy: 'auto' })), false);
  assert.equal((await runWith({ provider: 'deepseek', model: 'deepseek-chat', primaryEffort: 'high', policy: 'auto' })).reasoningEffort, 'low');
  assert.equal('reasoningEffort' in (await runWith({ provider: 'deepseek', model: 'deepseek-chat', primaryEffort: undefined, policy: 'auto' })), false);
  assert.equal((await runWith({ provider: 'deepseek', model: 'deepseek-chat', primaryEffort: undefined, policy: 'low' })).reasoningEffort, 'low');
});

await test('W4-P1-4-observationMaskingEnabled-UI-standalone-maxTokens-and-clear-rpc', async () => {
  assert.equal(DEFAULT_CONFIG.observationMaskingEnabled, true);
  assert.equal(normalizeObservationMaskingEnabled(false), false);

  const stand = validateSummaryConfig({ provider: '', model: '', maxTokens: 4096 });
  assert.equal(stand.ok, true);
  assert.equal(mergeSummaryConfig(DEFAULT_CONFIG, { maxTokens: 4096 }).maxTokens, 4096);

  const pol = resolveTargetPolicy(
    resolveConfig({ modelPolicies: [{ provider: 'p', model: 'm', observationMaskingEnabled: false }] }).config,
    'p',
    'm',
  );
  assert.equal(pol.observationMaskingEnabled, false);

  const root = await mkdtemp(join(TEST_BASE, 'weave-w4-ui-'));
  try {
    const file = join(root, 'summary-config.json');
    const saved = await handleSummaryConfigRpc(
      { method: 'set', params: { provider: 'p', model: 'm', maxTokens: 4096, observationMaskingEnabled: false } },
      file,
    );
    assert.equal(saved.config.maxTokens, 4096);
    assert.equal(saved.config.observationMaskingEnabled, false);

    const clearedKeepHot = await handleSummaryConfigRpc({ method: 'clear' }, file);
    assert.equal(clearedKeepHot.cleared, false);
    assert.equal(clearedKeepHot.config.provider, '');
    assert.equal(clearedKeepHot.config.model, '');
    assert.equal(clearedKeepHot.config.maxTokens, null);
    assert.equal(clearedKeepHot.config.observationMaskingEnabled, false);

    // Mount lib/client.js in ZH & verify weave-observation-masking + 'auto' reasoning default
    const clientSource = readFileSync(join(REPO_ROOT, 'lib/client.js'), 'utf8');
    const states = [];
    const effects = [];
    let stateIndex = 0;
    let effectIndex = 0;
    let Section = null;
    let mod = null;
    let dictionaries = null;
    const pendingFetches = new Set();
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(declaration) {
            mod = declaration.factory(() => sandbox.React);
          },
        },
      },
      React: {
        createElement(type, props, ...children) {
          return { type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) };
        },
        useState(init) {
          const i = stateIndex++;
          if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
          return [states[i], (next) => { states[i] = typeof next === 'function' ? next(states[i]) : next; }];
        },
        useEffect(cb) {
          const i = effectIndex++;
          if (!(i in effects)) effects[i] = { pending: true, callback: cb };
        },
      },
      fetch(_url, opts) {
        const payload = JSON.parse(opts.body);
        const task = (async () => {
          const value = payload.method === 'models'
            ? { providers: [{ provider: 'p', name: 'P', models: [{ id: 'm' }] }] }
            : await handleSummaryConfigRpc(payload, file);
          return { status: 200, text: async () => JSON.stringify({ ok: true, value }) };
        })();
        pendingFetches.add(task);
        void task.finally(() => pendingFetches.delete(task));
        return task;
      },
    };
    vm.runInNewContext(clientSource, sandbox);
    mod.apply({
      slots: {
        inject: (_n, cb) => cb(),
        register(desc, comp) { if (desc.name === 'settings.section') Section = comp; return () => {}; },
      },
      effect: (cb) => cb(),
      locale: { register: (_n, d) => { dictionaries = d; return () => {}; }, bind: () => (k) => dictionaries.zh[k] },
    });
    const render = () => {
      stateIndex = 0;
      effectIndex = 0;
      const tree = Section();
      for (const s of effects) if (s?.pending) { s.pending = false; s.callback(); }
      return tree;
    };
    const findNode = (node, pred) => {
      if (!node || typeof node !== 'object') return null;
      if (pred(node)) return node;
      for (const child of node.children ?? []) {
        const hit = findNode(child, pred);
        if (hit) return hit;
      }
      return null;
    };
    render();
    for (let i = 0; i < 4; i++) {
      if (pendingFetches.size > 0) await Promise.all([...pendingFetches]);
      await new Promise((r) => setImmediate(r));
      render();
    }
    assert.equal(findNode(render(), (n) => n.props?.id === 'weave-observation-masking')?.props.value, 'false');
    assert.equal(findNode(render(), (n) => n.props?.id === 'weave-summary-reasoning-effort')?.props.value, 'auto');
    findNode(render(), (n) => n.props?.id === 'weave-observation-masking').props.onChange({ target: { value: 'true' } });
    findNode(render(), (n) => n.props?.id === 'weave-summary-reasoning-effort').props.onChange({ target: { value: 'low' } });
    render();
    findNode(render(), (n) => n.type === 'button' && n.children.includes(dictionaries.zh.save)).props.onClick();
    if (pendingFetches.size > 0) await Promise.all([...pendingFetches]);
    const finalCfg = readSummaryConfig(file, { strict: true });
    assert.equal(finalCfg.observationMaskingEnabled, true);
    assert.equal(finalCfg.summaryReasoningEffort, 'low');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('W4-P1-7-activeCompactions-end-race-and-P2-2-lastRunAt-cap-and-HISTORY_TOOLS-footprint', async () => {
  // P1-7: compaction/end clears activeCompactions even if fired when progressTracker active state changes
  const listeners = new Map();
  let registeredRoute = null;
  const dispose = mountGate(
    {
      on(name, cb) { listeners.set(name, cb); return () => {}; },
      provide() {},
      get(name) { return name === 'connection' ? { admit: () => ({ peer: { principal: { kind: 'owner' } } }) } : null; },
      inject(deps, cb) {
        if (Array.isArray(deps) && deps.includes('webServer')) {
          return cb({
            effect: (fn) => fn(),
            webServer: {
              host: '127.0.0.1',
              register(route) { registeredRoute = route; return () => {}; },
            },
          });
        }
        return () => {};
      },
    },
    {},
  );
  try {
    const rpc = (body) =>
      new Promise((resolveRes) => {
        const req = Object.assign(new EventEmitter(), {
          method: 'POST',
          socket: { remoteAddress: '127.0.0.1' },
          headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'content-type': 'application/json' },
        });
        const out = { statusCode: 200, body: '' };
        const res = {
          set statusCode(code) { out.statusCode = code; },
          get statusCode() { return out.statusCode; },
          setHeader() {},
          end(chunk = '') { out.body = String(chunk); resolveRes(JSON.parse(out.body)); },
        };
        const p = registeredRoute.handler(req, res);
        req.emit('data', Buffer.from(JSON.stringify(body)));
        req.emit('end');
        Promise.resolve(p).catch(() => {});
      });

    const onSessionEvent = listeners.get('session/event');
    assert.ok(onSessionEvent);
    onSessionEvent({ id: 'sess-p1-7' }, { type: 'compaction/start', data: { turn: 3 } });
    const activeRes = await rpc({ method: 'status', params: { sessionId: 'sess-p1-7' } });
    assert.equal(activeRes.value.active, true);

    onSessionEvent({ id: 'sess-p1-7' }, { type: 'compaction/end', data: {} });
    const idleRes = await rpc({ method: 'status', params: { sessionId: 'sess-p1-7' } });
    assert.equal(idleRes.value.active, false);
    assert.equal(idleRes.value.phase, 'idle');
  } finally {
    dispose?.();
  }

  // P2-2: lastRunAt capped at 512 LRU entries and cleared by dispose()
  const mgr = new SessionMemoryManager({ ctx: {} });
  for (let i = 0; i < 600; i += 1) mgr._recordLastRunAt(`s-${i}`, 1000 + i);
  assert.equal(mgr.lastRunAt.size, 512);
  assert.equal(mgr.lastRunAt.has('s-0'), false);
  assert.equal(mgr.lastRunAt.has('s-87'), false);
  assert.equal(mgr.lastRunAt.has('s-88'), true);
  assert.equal(mgr.lastRunAt.has('s-599'), true);
  mgr.dispose();
  assert.equal(mgr.lastRunAt.size, 0);
  assert.equal(mgr.disposed, true);

  // HISTORY_TOOLS + context_compact compact schema check
  const registeredTools = [];
  registerCompactionTool({ tools: { register(t) { registeredTools.push(t); return () => {}; } } }, { config: DEFAULT_CONFIG, trigger: async () => ({}) });
  const allTools = [...HISTORY_TOOLS, ...registeredTools].map((t) => ({ name: t.name, description: t.description, parameters: t.parameters ?? t.inputSchema }));
  const totalSchemaChars = JSON.stringify(allTools).length;
  const readSpec = allTools.find((t) => t.name === 'history_read');
  assert.ok(readSpec);
  assert.ok(JSON.stringify(readSpec).length < 2000, `history_read schema too large: ${JSON.stringify(readSpec).length}`);
  assert.ok(totalSchemaChars < 4000, `4-tool schema too large: ${totalSchemaChars}`);
  assert.equal((readSpec.parameters.required ?? []).includes('compactionId'), false);
  assert.ok(HISTORY_SNAPSHOT_WARNING.length <= 160);
});

// ── 4. New Audit Rule 1: Chinese scope_coordination & Standalone Summary ────

// [ARCHIVED v0.8.0 Step 2 A1 (W4-audit-chinese-scope-coordination-gaps-and-standalone-summary-symmetry): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// ── 5. New Audit Rule 2: English Spec Modals (EN_MODAL / NEGATION) ──────────

// [ARCHIVED v0.8.0 Step 2 A1 (W4-audit-english-spec-modals-and-bare-may-exclusion): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// ── 6. New Audit Rule 3: Exact Unit Equivalence & CLI Flags / Boolean Switches

await test('W4-audit-unit-family-exact-equivalence-and-mismatch-rejection', () => {
  const eqPairs = [
    ['Timeout must be 1000ms.', 'Timeout must stay 1s.'],
    ['Keep timeout at 60s.', 'Keep timeout at 1min.'],
    ['Cache TTL must be 60min.', 'Cache TTL must be 1h.'],
    ['Retention must be 24h.', 'Retention must be 1d.'],
    ['Max payload must be 1024KB.', 'Max payload must be 1MB.'],
    ['Memory cap must be 1024MB.', 'Memory cap must be 1GB.'],
    ['Retry delay must be 1.5s.', 'Retry delay must be 1500ms.'],
    ['Buffer limit: 0.5GB.', 'Buffer limit: 512MB.'],
    ['Keep timeout_ms: 1000.', 'Keep timeout_ms: 1s.'],
  ];
  for (const [src, eqSum] of eqPairs) {
    const r = auditCompaction({ userMessages: [{ seq: 1, text: src }], summaryText: eqSum, checkpointText: eqSum });
    assert.deepEqual(r.lost, [], `expected exact unit equivalence for "${src}" -> "${eqSum}", got ${JSON.stringify(r)}`);
  }

  // scalarRequirement keeps direct unit/value contract intact
  assert.deepEqual(scalarRequirement('Timeout must be 1000ms.'), {
    subject: 'timeout',
    family: 'duration',
    value: 1000,
    unit: 'ms',
  });

  const nonEqPairs = [
    ['Timeout must be 1000ms.', 'Timeout must stay 2s.'],
    ['Max payload must be 1024KB.', 'Max payload must be 1000KB.'],
    ['Keep timeout at 60s.', 'Keep timeout at 60min.'],
    ['Retention must be 1 month.', 'Retention must be 30d.'],
  ];
  for (const [src, badSum] of nonEqPairs) {
    const r = auditCompaction({ userMessages: [{ seq: 1, text: src }], summaryText: badSum, checkpointText: badSum });
    assert.ok(r.lost.length > 0, `expected rejection for non-equivalent "${src}" -> "${badSum}"`);
  }
});

await test('W4-audit-generic-cli-flags-and-boolean-switches-and-linear-runtime', () => {
  // Valid CLI flag & boolean switch preservations / algebraic negations
  for (const [src, okSum] of [
    ['Always pass --dry-run for deploys.', 'Always run deploys with --dry-run.'],
    ['Never omit --dry-run for deploys.', 'Always pass --dry-run for deploys.'],
    ['Never use --no-verify on commits.', 'Commits must always pass --verify.'],
    ['Keep strictMode: true in config.', 'Config keeps strictMode: true.'],
    ['Do not set strictMode: true.', 'Keep strictMode: false.'],
    ['Update strictMode: false -> true.', 'Set strictMode: true.'],
  ]) {
    const r = auditCompaction({ userMessages: [{ seq: 1, text: src }], summaryText: okSum, checkpointText: okSum });
    assert.deepEqual(r.lost, [], `expected pass for "${src}" -> "${okSum}", got ${JSON.stringify(r)}`);
  }

  // CLI flag & arbitrary boolean switch polarity flips
  for (const [src, badSum] of [
    ['Always pass --dry-run for deploys.', 'Deploy without --dry-run.'],
    ['Always pass --dry-run for deploys.', 'Deploy with --no-dry-run.'],
    ['Never run with --force.', 'Run with --force.'],
    ['禁止使用 --force 进行部署。', '允许使用 --force 进行部署。'],
    ['部署时不要去掉 --dry-run。', '部署时去掉 --dry-run。'],
    ['Never use --no-verify on commits.', 'Commits may use --no-verify.'],
    ['Keep strictMode: false in config.', 'Set strictMode: true in config.'],
    ['Must set retry=false for payment.', 'Payment uses retry=true.'],
    ['Keep custom_gate_x=false for worker.', 'Set custom_gate_x=true for worker.'],
  ]) {
    const r = auditCompaction({ userMessages: [{ seq: 1, text: src }], summaryText: badSum, checkpointText: badSum });
    assert.ok(r.lost.some((item) => item.reason === 'polarity'), `expected polarity flip for "${src}" -> "${badSum}", got ${JSON.stringify(r)}`);
  }

  // Pathological 25KB input linear-time guarantee
  const huge = 'Must pass `--dry-run` ' + 'a'.repeat(20000) + ' and keep customGateY=true and never use --no-verify ' + 'b'.repeat(5000);
  const t0 = performance.now();
  const stress = auditCompaction({ userMessages: [{ seq: 1, text: huge }], summaryText: huge, checkpointText: huge });
  const elapsed = performance.now() - t0;
  assert.deepEqual(stress.lost, []);
  assert.ok(elapsed < 250, `expected linear regex performance < 250ms, got ${elapsed.toFixed(2)}ms`);
  void approxTokens;
});

// ── 7. Issue #11 Attempt 3/4/5 Exact Provenance & Question Regression ──────

// [ARCHIVED v0.8.0 Step 2 A1 (W4-issue11-tim1122-repro-questions-and-attempt-3-4-5-provenance-passes-with-security-controls): moved to test/archived-regex/v080-prose-audit-cases.mjs]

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
