import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { auditCompaction } from '../lib/audit.js';
import { dumpAuditRejection } from '../lib/audit-reject.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import {
  decorateCompactCommand,
  parseCompactSubcommand,
} from '../lib/command-compact.js';
import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { failureExplanation } from '../lib/failure-diagnostics.js';
import {
  apply as mountGate,
  countEngineRows,
  hasReplaceableEngine,
  injectBesideOfficial,
  renameOfficialRows,
  SUMMARY_RPC_PATH,
} from '../lib/index.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import {
  isReferenceContextKind,
  withReferencePolicy,
} from '../lib/source-provenance.js';
import { summarizeWithChain } from '../lib/summary.js';
import {
  HOST_FINGERPRINTS,
  HOST_NORMALIZED_FINGERPRINTS,
  normalizeHostMethodSource,
} from '../lib/transaction-host.js';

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

const EN_HEADINGS = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);

function makeSummary(section1 = 'Keep invariant active.', section6 = '[filled by engine]') {
  return EN_HEADINGS.map((h, idx) => {
    if (idx === 0) return `${h}\n${section1}`;
    if (idx === 5) return `${h}\n${section6}`;
    return `${h}\nHistorical context condensed cleanly.`;
  }).join('\n\n');
}

function makeRpcResponse() {
  const headers = {};
  const chunks = [];
  return {
    statusCode: 200,
    headers,
    setHeader(name, value) {
      headers[String(name).toLowerCase()] = value;
    },
    end(body = '') {
      if (body) chunks.push(String(body));
    },
    json() {
      return JSON.parse(chunks.join(''));
    },
  };
}

function makeRpcRequest({ method = 'POST', headers = {}, body = '{}' } = {}) {
  const req = new PassThrough();
  req.method = method;
  req.headers = {
    host: '127.0.0.1:4100',
    'content-type': 'application/json',
    ...headers,
  };
  req.socket = { remoteAddress: '127.0.0.1', encrypted: false };
  process.nextTick(() => {
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  return req;
}

await test('issue31-skip-command-compact-rewrite-without-replaceable-engine', () => {
  const thirdPartyPreset = [
    {
      id: 'preset-claude',
      name: '@deepseek-ai/dsh-agent-preset',
      config: {
        id: 'claude',
        plugins: [
          {
            id: 'compaction',
            name: 'cordis:group',
            config: [
              { id: 'claude-engine', name: 'dsh-claude-preset/compaction' },
              { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
            ],
          },
        ],
      },
    },
  ];
  assert.equal(hasReplaceableEngine(thirdPartyPreset), false);
  assert.equal(countEngineRows(thirdPartyPreset), 0);
  assert.equal(renameOfficialRows(thirdPartyPreset, {}), null);
  assert.equal(injectBesideOfficial(thirdPartyPreset, {}), null);

  const officialPreset = [
    {
      id: 'preset-standard',
      name: '@deepseek-ai/dsh-agent-preset',
      config: {
        id: 'standard',
        plugins: [
          {
            id: 'compaction',
            name: 'cordis:group',
            config: [
              { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
              { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
            ],
          },
        ],
      },
    },
  ];
  assert.equal(hasReplaceableEngine(officialPreset), true);
  assert.equal(countEngineRows(officialPreset), 2);
  const replaced = renameOfficialRows(officialPreset, {});
  assert.ok(replaced);
  assert.equal(replaced.rewritten, 1);
  assert.equal(
    replaced.plugins[0].config.plugins[0].config[0].name,
    'dsh-compaction-weave/engine',
  );
  assert.equal(
    replaced.plugins[0].config.plugins[0].config[1].name,
    'dsh-compaction-weave/command-compact',
  );

  const injected = injectBesideOfficial(officialPreset, {});
  assert.ok(injected);
  assert.equal(injected.rewritten, 1);
  assert.equal(
    injected.plugins[0].config.plugins[0].config[2].name,
    'dsh-compaction-weave/command-compact',
  );

  // Mixed tree: sibling official preset must NOT leak replaceability into third-party preset.
  const mixed = [
    officialPreset[0],
    thirdPartyPreset[0],
  ];
  assert.equal(countEngineRows(mixed), 2);
  const mixedReplaced = renameOfficialRows(mixed, {});
  assert.ok(mixedReplaced);
  assert.equal(mixedReplaced.rewritten, 1);
  assert.equal(
    mixedReplaced.plugins[0].config.plugins[0].config[1].name,
    'dsh-compaction-weave/command-compact',
  );
  assert.equal(
    mixedReplaced.plugins[1].config.plugins[0].config[1].name,
    '@deepseek-ai/dsh-command-compact',
  );

  const mixedInjected = injectBesideOfficial(mixed, {});
  assert.ok(mixedInjected);
  assert.equal(
    mixedInjected.plugins[1].config.plugins[0].config[1].name,
    '@deepseek-ai/dsh-command-compact',
  );
});

await test('issue28-surface-unregistered-sourceKind-and-guide-extraReferenceSourceKinds', async () => {
  // 1. Built-in allowlist must NOT include third-party `memory-surface`.
  assert.equal(isReferenceContextKind('memory-surface'), false);

  const messages = [
    { seq: 1, text: 'Always run npm test before push.', sourceKind: 'user' },
    { seq: 2, text: 'Never deploy staging database changes automatically.', sourceKind: 'memory-surface' },
  ];

  // 2. Default fail-closed behavior catches coverage & polarity loss and surfaces sourceKind.
  const coverageAudit = auditCompaction({
    userMessages: messages,
    summaryText: makeSummary('Run npm test before push.'),
    threshold: 0.6,
  });
  assert.ok(coverageAudit.lost.some((item) => item.seq === 2 && item.sourceKind === 'memory-surface'));

  const polarityAudit = auditCompaction({
    userMessages: messages,
    summaryText: makeSummary('Run npm test before push. Deploy staging database changes automatically.'),
    threshold: 0.6,
  });
  assert.ok(
    polarityAudit.lost.some((item) => item.seq === 2 && item.reason === 'polarity' && item.sourceKind === 'memory-surface'),
  );

  // 3. audit-reject preserves unregistered `memory-surface` in `audit.sourceKinds`, `audit.lost`, and `userMessages`.
  const root = mkdtempSync(join(tmpdir(), 'weave-issue28-'));
  try {
    const rejectFile = await dumpAuditRejection({
      storageRoot: root,
      sessionId: 'sess-28',
      compactionId: 'cmp-28',
      trigger: 'manual',
      target: 'p/m',
      code: 'CONSTRAINT_LOST',
      message: 'summary failed source constraint audit (seq=2, reason=coverage)',
      modelRawText: makeSummary('Run npm test before push.'),
      auditedText: makeSummary('Run npm test before push.'),
      checkpointBlocks: [],
      report: coverageAudit,
      userMessages: messages,
    });
    assert.ok(rejectFile && existsSync(rejectFile));
    const dumped = JSON.parse(readFileSync(rejectFile, 'utf8'));
    assert.deepEqual(dumped.audit.sourceKinds, ['memory-surface']);
    assert.equal(dumped.audit.lost[0].sourceKind, 'memory-surface');
    assert.equal(dumped.userMessages[1].sourceKind, 'memory-surface');

    // 4. failureExplanation points out `memory-surface` and `extraReferenceSourceKinds` without leaking prose.
    const lossExplain = failureExplanation(
      Object.assign(new Error('summary failed source constraint audit (seq=2, reason=coverage)'), {
        code: 'CONSTRAINT_LOST',
        constraintSeq: 2,
        constraintSourceKind: 'memory-surface',
        constraintSourceKinds: ['memory-surface'],
      }),
    );
    assert.match(lossExplain, /memory-surface/);
    assert.match(lossExplain, /extraReferenceSourceKinds/);
    assert.ok(!lossExplain.includes('staging database'));

    const polExplain = failureExplanation(
      Object.assign(new Error('summary contradicts a source constraint (seq=2, source=memory-surface, reason=polarity)'), {
        code: 'CONSTRAINT_POLARITY_LOST',
        constraintSeq: 2,
        constraintSourceKind: 'memory-surface',
        constraintSourceKinds: ['memory-surface'],
      }),
    );
    assert.match(polExplain, /memory-surface/);
    assert.match(polExplain, /extraReferenceSourceKinds/);

    // End-to-end through summarizeWithChain: validator verdict carries `constraintSourceKinds` -> final error + explanation.
    await assert.rejects(
      () =>
        summarizeWithChain({
          ctx: {
            llm: {
              async resolveModelInfo() {
                return { contextWindow: 200000, maxOutputTokens: 4096 };
              },
              async *stream() {
                yield { type: 'text-delta', text: makeSummary('Run npm test before push.') };
                yield { type: 'finish', kind: 'stop' };
              },
            },
          },
          agent: { session: { id: 'sess-28' }, options: { provider: 'p', model: 'm' } },
          input: {
            messages: [
              { role: 'user', content: [{ type: 'text', text: messages[0].text }] },
              { role: 'user', content: [{ type: 'text', text: messages[1].text }] },
            ],
            tools: [],
          },
          chain: {
            targets: [{ provider: 'p', model: 'm', source: 'session' }],
            source: 'session',
          },
          options: {
            maxTokens: 2048,
            timeoutMs: 5000,
            language: 'en',
            retryCount: 0,
            retryDelayMs: 0,
            validate() {
              return {
                ok: false,
                code: 'CONSTRAINT_LOST',
                audit: coverageAudit,
                constraintSeq: 2,
                constraintSourceKind: 'memory-surface',
                constraintSourceKinds: ['memory-surface'],
                message: 'summary failed source constraint audit (seq=2, reason=coverage)',
              };
            },
          },
        }),
      (err) => {
        const msg = failureExplanation(err);
        assert.equal(err.constraintSourceKind, 'memory-surface');
        assert.deepEqual(err.constraintSourceKinds, ['memory-surface']);
        assert.match(msg, /memory-surface/);
        assert.match(msg, /extraReferenceSourceKinds/);
        return true;
      },
    );

    // 5. With `extraReferenceSourceKinds: ['memory-surface']`, third-party channel is bypassed while real user flips stay blocked.
    withReferencePolicy({ extraReferenceSourceKinds: ['memory-surface'] }, () => {
      const okAudit = auditCompaction({
        userMessages: messages,
        summaryText: makeSummary('Always run npm test before push.'),
        threshold: 0.6,
      });
      assert.equal(okAudit.lost.filter((x) => x.seq === 2).length, 0);

      const userFlipAudit = auditCompaction({
        userMessages: messages,
        summaryText: makeSummary('Never run npm test before push.'),
        threshold: 0.6,
      });
      assert.ok(userFlipAudit.lost.some((x) => x.seq === 1 && x.reason === 'polarity'));
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test('dsh-0.2.3-alpha2-command-compact-arg-only-rawInput', async () => {
  assert.deepEqual(parseCompactSubcommand({ rawInput: 'migrate' }), { kind: 'migrate' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: 'backups' }), { kind: 'backups' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: 'restore bk-1' }), { kind: 'restore', backupId: 'bk-1' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: 'resume' }), { kind: 'resume' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: 'cancel' }), { kind: 'cancel' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: 'discard' }), { kind: 'discard' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: 'reset' }), { kind: 'reset' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: '-- keep API details' }), {
    kind: 'focus',
    focusInstruction: 'keep API details',
  });
  assert.deepEqual(parseCompactSubcommand({ rawInput: '/compact migrate' }), { kind: 'migrate' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: '' }), { kind: 'default' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: '/other migrate' }), { kind: 'default' });

  let defaultCalls = 0;
  let seenHeartbeatInput = null;
  const decorated = decorateCompactCommand(
    {
      name: 'compact',
      async handler(inv) {
        defaultCalls += 1;
        seenHeartbeatInput = inv.rawInput;
        return { kind: 'success', text: 'host ok' };
      },
    },
    {
      async compactNow(_agent, _signal, _cmdId, _force, opts) {
        return {
          chunks: 1,
          shadowedTokenCount: 200,
          checkpointTokens: 80,
          shadowedSeqs: [1, 2],
          focus: opts?.focusInstruction,
        };
      },
    },
  );
  const focusRes = await decorated.handler({
    rawInput: '-- keep API protocol',
    commandId: 'cmd-1',
    signal: new AbortController().signal,
    agent: { session: { id: 's-cmd' } },
  });
  assert.equal(focusRes.kind, 'success');
  assert.match(focusRes.text, /keep API protocol/);
  assert.equal(defaultCalls, 0);

  const defRes = await decorated.handler({
    rawInput: '',
    commandId: 'cmd-2',
    signal: new AbortController().signal,
    agent: { session: { id: 's-cmd' } },
  });
  assert.equal(defRes.kind, 'success');
  assert.equal(defaultCalls, 1);
  assert.equal(seenHeartbeatInput, '');
});

await test('dsh-0.2.3-alpha2-webserver-hostPeer-admission-and-csrf-guards', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-hostpeer-'));
  try {
    let routeHandler = null;
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      effect: (fn) => fn(),
      get: () => undefined,
      inject: (deps, fn) => {
        if (Array.isArray(deps) && deps.includes('webServer')) {
          return fn({
            effect: (cb) => cb(),
            webServer: {
              host: '127.0.0.1',
              port: 4100,
              register(def) {
                if (def.path === SUMMARY_RPC_PATH) routeHandler = def.handler;
                return () => {};
              },
            },
          });
        }
        return undefined;
      },
      provide() {},
      on() {},
    };
    mountGate(ctx, { engine: { summaryConfigPath: join(root, 'summary-config.json') } });
    assert.equal(typeof routeHandler, 'function');

    // 1. DSH 0.2.3-alpha.2 passes admitted owner `peer` with no `Origin` header -> 200 OK
    const ownerRes = makeRpcResponse();
    await routeHandler(
      makeRpcRequest({ body: { method: 'get' } }),
      ownerRes,
      { principal: { kind: 'owner', id: 'local-owner' } },
    );
    assert.equal(ownerRes.statusCode, 200);
    assert.equal(ownerRes.json().ok, true);

    // 2. Non-owner peer -> 403 owner role required
    const guestRes = makeRpcResponse();
    await routeHandler(
      makeRpcRequest({ body: { method: 'get' } }),
      guestRes,
      { principal: { kind: 'guest', id: 'viewer' } },
    );
    assert.equal(guestRes.statusCode, 403);
    assert.match(guestRes.json().error.message, /owner role required/);

    // 3. Cross-site request must STILL be rejected even with owner peer
    const csrfRes = makeRpcResponse();
    await routeHandler(
      makeRpcRequest({
        headers: { 'sec-fetch-site': 'cross-site' },
        body: { method: 'get' },
      }),
      csrfRes,
      { principal: { kind: 'owner' } },
    );
    assert.equal(csrfRes.statusCode, 403);
    assert.match(csrfRes.json().error.message, /cross-site/);

    // 4. Cross-origin Origin header must STILL be rejected even with owner peer
    const crossOriginRes = makeRpcResponse();
    await routeHandler(
      makeRpcRequest({
        headers: { origin: 'https://evil.example' },
        body: { method: 'get' },
      }),
      crossOriginRes,
      { principal: { kind: 'owner' } },
    );
    assert.equal(crossOriginRes.statusCode, 403);
    assert.match(crossOriginRes.json().error.message, /origin does not match/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test('dsh-0.2.3-alpha2-session-presetForSession-projection', () => {
  let runtime = null;
  let activePresetReturn = 'standard';
  let shouldThrow = false;
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    effect: (fn) => fn(),
    get(name) {
      if (name === 'agentPresets') {
        return {
          presetForSession() {
            if (shouldThrow) throw new Error('projection unavailable');
            return activePresetReturn;
          },
        };
      }
      return undefined;
    },
    inject: () => undefined,
    provide(name, svc) {
      if (name === 'compactionWeaveRuntime') runtime = svc;
    },
    on() {},
  };
  mountGate(ctx, {});
  assert.ok(runtime);

  const session = { header: { agentPreset: 'standard' } };
  const engineStandard = {
    ctx: { presetName: 'standard' },
    _lastPriced: new WeakMap([[session, { totalTokens: 1000 }]]),
  };
  const enginePtc = {
    ctx: { presetName: 'ptc' },
  };
  runtime.registerEngine(engineStandard);
  runtime.registerEngine(enginePtc);

  // 1. Live projection overrides header.agentPreset ('standard' -> 'ptc')
  activePresetReturn = 'ptc';
  assert.equal(runtime.getEngineForSession(session), enginePtc);

  // 2. Switched to a third-party preset without Weave -> MUST return null, never stale engineStandard!
  activePresetReturn = 'claude-code';
  assert.equal(runtime.getEngineForSession(session), null);

  // 3. Projection returning null or throwing falls back cleanly to session.header.agentPreset
  activePresetReturn = null;
  assert.equal(runtime.getEngineForSession(session), engineStandard);
  shouldThrow = true;
  assert.equal(runtime.getEngineForSession(session), engineStandard);
});

await test('dsh-0.2.3-alpha2-transaction-host-open-dual-fingerprints', () => {
  const rcOpenRaw = '4a9b09f882a15c402bc07809aadd56a5c56338d146065d8bc9ba6fa58816d450';
  const alpha2OpenRaw = '79c988dfadfdd41153169f9d40aceefd658b9ad938b7ccdc6449e9713fb0f49e';
  const rcOpenNorm = '7e60b89db746a6afd206d96b3bc5e745ef0994b6e2eec3a61bd9b5f3ca00482e';
  const alpha2OpenNorm = 'e1d95bed4f91a193a1717c14fd87fbd4fa29a35392a9b0c7079f3d1e86caf8c8';

  assert.ok(Array.isArray(HOST_FINGERPRINTS.backend.open));
  assert.ok(HOST_FINGERPRINTS.backend.open.includes(rcOpenRaw));
  assert.ok(HOST_FINGERPRINTS.backend.open.includes(alpha2OpenRaw));
  assert.ok(Array.isArray(HOST_NORMALIZED_FINGERPRINTS.backend.open));
  assert.ok(HOST_NORMALIZED_FINGERPRINTS.backend.open.includes(rcOpenNorm));
  assert.ok(HOST_NORMALIZED_FINGERPRINTS.backend.open.includes(alpha2OpenNorm));

  const tamperedHash = createHash('sha256').update(normalizeHostMethodSource('async open() { return null; }')).digest('hex');
  assert.equal(HOST_NORMALIZED_FINGERPRINTS.backend.open.includes(tamperedHash), false);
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
