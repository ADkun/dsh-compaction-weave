import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { WeaveCompactionEngine } from '../lib/engine.js';
import {
  activeTransactions,
  isGlobalSessionBusy,
  markGlobalSessionBusy,
  unmarkGlobalSessionBusy,
} from '../lib/engine/shared.js';
import { resolveConfig } from '../lib/config.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import { reconstructDisputedLines } from '../lib/reconstruct.js';
import { classifyEventChannel } from '../lib/source-provenance.js';
import {
  DEFAULT_MAX_WAVE_CHUNK_TOKENS,
  DEFAULT_MAX_WAVE_CHUNK_USER_MESSAGES,
  planSummaryRange,
} from '../lib/summary-budget.js';
import { assertNoRelativeImports, computeBundleSourceSha256 } from '../scripts/build-bundles.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SHARED_SYMBOL = Symbol.for('dsh-compaction-weave.sharedState.v1');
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

function makeStructuredSummary(bodyMap = {}) {
  const headings = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);
  assert.equal(headings.length, 4, 'expected 4 v2 checkpoint headings');
  return headings
    .map((h, idx) => {
      if (idx === 3) return `${h}\n[filled by engine]`;
      return `${h}\n${bodyMap[idx + 1] ?? 'Preserved historical details.'}`;
    })
    .join('\n\n');
}

function makeMockSession() {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0 };
  const session = {
    id: 'sess-v072-wave',
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => events,
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    toolHistory: () => [],
    deriveEventMessage(event) {
      if (!event) return undefined;
      if (event.type === 'system/message') return event.data?.message;
      if (event.type === 'assistant/message') return event.data?.message;
      if (event.type === 'user/message') return event.data;
      if (event.type === 'tool/result') {
        const msg = event.data?.message ?? event.data;
        return {
          role: 'tool',
          toolCallId: msg.toolCallId,
          content: msg.content,
          ...(msg.isError ? { isError: true } : {}),
        };
      }
      return undefined;
    },
    append(type, data, options = {}) {
      const ev = { seq: events.length, type, data };
      events.push(ev);
      if (options.surfaceOp === 'append') surface.nodes.push(ev.seq);
      return ev;
    },
  };
  return { session, events, surface };
}

function make1MCapacity() {
  return {
    shrinkLimit: 8_000_000,
    shrinkTokenLimit: 815_000,
    targets: [
      {
        provider: 'p',
        model: 'm',
        window: 1_000_000,
        output: 8192,
        margin: 33_000,
        inputRatio: 0.85,
        maxInputBytes: 8_000_000,
        scale: 1,
      },
    ],
  };
}

// ── 1. Issue #35: Self-contained bundles + simulated HMR reloads + shared singleton state ──

await test('issue35-single-file-bundles-hmr-reload-and-shared-singleton-state', async () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/);
  assert.equal(pkg.main, './lib/bundle-index.mjs');
  assert.equal(pkg.exports['.'], './lib/bundle-index.mjs');
  assert.equal(pkg.exports['./engine'], './lib/bundle-engine.mjs');
  assert.equal(pkg.dependencies, undefined);

  const indexBundlePath = join(REPO_ROOT, 'lib/bundle-index.mjs');
  const engineBundlePath = join(REPO_ROOT, 'lib/bundle-engine.mjs');
  const liveSha = computeBundleSourceSha256(REPO_ROOT);

  for (const [entry, bundlePath] of [
    ['lib/index.js', indexBundlePath],
    ['lib/engine-entry.js', engineBundlePath],
  ]) {
    const code = readFileSync(bundlePath, 'utf8');
    assertNoRelativeImports(code, entry);
    assert.ok(code.includes(`// @weave-bundle entry=${entry} sourceSha256=${liveSha}`));
  }

  const indexUrl = pathToFileURL(indexBundlePath).href;
  const engineUrl = pathToFileURL(engineBundlePath).href;

  const idx1 = await import(`${indexUrl}?reload=1`);
  const idx2 = await import(`${indexUrl}?reload=2`);
  const eng1 = await import(`${engineUrl}?reload=1`);
  const eng2 = await import(`${engineUrl}?reload=2`);

  assert.equal(idx1.name, 'compaction-weave');
  assert.equal(idx2.name, 'compaction-weave');
  assert.equal(typeof idx1.apply, 'function');
  assert.equal(typeof idx2.default?.apply, 'function');
  assert.equal(typeof idx1.SUMMARY_RPC_PATH, 'string');

  assert.equal(eng1.name, 'compaction-weave-engine');
  assert.equal(eng2.name, 'compaction-weave-engine');
  assert.equal(typeof eng1.apply, 'function');
  assert.equal(typeof eng2.default?.apply, 'function');

  // Singleton slot in globalThis strictly shared across bundle-index, bundle-engine, and source shared.js
  const slot = globalThis[SHARED_SYMBOL];
  assert.ok(slot && slot.activeTransactions instanceof Set && slot.globalBusySessionCounts instanceof Map);
  assert.equal(slot.activeTransactions, activeTransactions);

  // Mount bundle-engine across two simulated HMR reloads and verify busy lock / transaction sharing
  const root = mkdtempSync(join(process.env.WEAVE_TEST_ROOT ?? tmpdir(), 'weave-v072-hmr-'));
  try {
    const mountEngineFromBundle = (engMod, label) => {
      let registeredEngine = null;
      const runtime = {
        progressTracker: null,
        backupStore: null,
        hookBus: null,
        registerEngine: (e) => {
          registeredEngine = e;
        },
        unregisterEngine: () => {},
      };
      const fakeCtx = {
        logger: { info() {}, warn() {}, error() {} },
        on() {},
        provide() {},
        inject(deps, cb) {
          if (Array.isArray(deps) && deps.includes('compactionWeaveRuntime')) {
            return cb({ compactionWeaveRuntime: runtime });
          }
          return () => {};
        },
        llm: { resolveModelInfo: async () => ({ contextWindow: 128000 }), async *stream() {} },
        tokenMeter: { measure: () => ({ nodes: [], totalTokens: 0 }) },
        sessions: { async flush() {} },
      };
      const dispose = engMod.apply(fakeCtx, { archiveDir: join(root, `arch-${label}`) });
      return { engine: registeredEngine, dispose };
    };

    const m1 = mountEngineFromBundle(eng1, 'r1');
    const m2 = mountEngineFromBundle(eng2, 'r2');
    assert.ok(m1.engine && m2.engine, 'both HMR-reloaded bundle-engine instances must mount');
    assert.notEqual(m1.engine, m2.engine, 'different reloads create distinct engine instances');

    // Cross-reload busy session visibility through shared globalThis singleton
    const fakeSess = { id: 'shared-hmr-sess', surface: { nodes: [], replaceGeneration: 0 }, eventAt: () => null };
    m1.engine._busy.add(fakeSess);
    assert.equal(isGlobalSessionBusy('shared-hmr-sess'), true);
    assert.equal(m2.engine._busy.has(fakeSess), true, 'engine reload #2 sees busy state set by reload #1');

    // Busy lock must also reject concurrent compactNow on reload #2 using different session wrapper same id
    await assert.rejects(
      () =>
        m2.engine.compactNow(
          { session: { id: 'shared-hmr-sess', surface: { nodes: [], replaceGeneration: 0 } }, runMaintenance: async (fn) => fn() },
          undefined,
        ),
      (err) => (err?.code ?? err?.cause?.code) === 'busy',
    );

    m1.engine._busy.delete(fakeSess);
    assert.equal(isGlobalSessionBusy('shared-hmr-sess'), false);

    // Transaction lock shared across bundle-index & bundle-engine & reloads
    const txKey = 'shared-hmr-sess:1:10';
    activeTransactions.add(txKey);
    assert.equal(slot.activeTransactions.has(txKey), true);
    activeTransactions.delete(txKey);
    markGlobalSessionBusy('hmr-sess-count');
    assert.equal(isGlobalSessionBusy('hmr-sess-count'), true);
    unmarkGlobalSessionBusy('hmr-sess-count');
    assert.equal(isGlobalSessionBusy('hmr-sess-count'), false);

    // Mount bundle-index reload #1 and reload #2 cleanly with zero errors
    const idxCtx = { logger: { info() {}, warn() {}, error() {} }, on() {}, provide() {}, inject() {} };
    const dIdx1 = idx1.apply(idxCtx, {});
    const dIdx2 = idx2.apply(idxCtx, {});
    if (typeof dIdx1 === 'function') dIdx1();
    if (typeof dIdx2 === 'function') dIdx2();
    m1.dispose?.();
    m2.dispose?.();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── 2. Issue #34: boundedWave 160k tokens + 48 user messages cap on 1M window ─

await test('issue34-1M-window-boundedWave-tokens-user-count-and-single-unit-floor', () => {
  assert.equal(DEFAULT_MAX_WAVE_CHUNK_TOKENS, 160000);
  assert.equal(DEFAULT_MAX_WAVE_CHUNK_USER_MESSAGES, 48);

  const capacity = make1MCapacity();

  // 2A. Token cap (~360k tokens across 12 balanced turns; fits 815k 1M budget, splits at <=160k under boundedWave)
  {
    const fx = makeMockSession();
    fx.session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'Sys.' }] } }, { surfaceOp: 'append' });
    const turnBody = 'verbose execution trace entry alpha beta gamma delta. '.repeat(2200); // ~27k tok
    let firstSeq = null;
    for (let i = 0; i < 12; i += 1) {
      const u = fx.session.append('user/message', { role: 'user', content: [{ type: 'text', text: `User turn ${i}: keep rule ${i}.` }], source: { kind: 'user' } }, { surfaceOp: 'append' });
      if (firstSeq === null) firstSeq = u.seq;
      fx.session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: turnBody }] } }, { surfaceOp: 'append' });
    }
    const range = { start: firstSeq, end: fx.surface.nodes.at(-1) };
    const unbounded = planSummaryRange(fx.session, range, capacity, { maxInputBytes: Infinity, boundedWave: false });
    assert.equal(unbounded.limited, false, 'unbounded 1M single-span accepts full 360k input');

    const bounded = planSummaryRange(fx.session, range, capacity, { maxInputBytes: Infinity, boundedWave: true });
    assert.equal(bounded.limited, true, 'boundedWave must split before 160k token cap');
    assert.ok(bounded.inputTokens <= DEFAULT_MAX_WAVE_CHUNK_TOKENS, `expected inputTokens <= 160000, got ${bounded.inputTokens}`);
    assert.ok(bounded.end < range.end);
  }

  // 2B. 48 verified user messages cap (ignoring system, tool/result, checkpoint, and wechat reference channel)
  {
    const fx = makeMockSession();
    fx.session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'Sys.' }] } }, { surfaceOp: 'append' });
    let firstSeq = null;
    for (let i = 0; i < 60; i += 1) {
      const u = fx.session.append(
        'user/message',
        { role: 'user', content: [{ type: 'text', text: `Check step ${i}.` }], source: { kind: 'user' } },
        { surfaceOp: 'append' },
      );
      if (firstSeq === null) firstSeq = u.seq;
      if (i % 5 === 0) {
        // External IM reference channel + checkpoint must NOT count toward the 48 user-message cap
        fx.session.append('user/message', { role: 'user', content: [{ type: 'text', text: `Wechat bridge msg ${i}` }], source: { kind: 'wechat' } }, { surfaceOp: 'append' });
        fx.session.append('user/message', { role: 'user', content: [{ type: 'text', text: `Legacy cp ${i}` }], source: { kind: 'compact-checkpoint', preserved: [] } }, { surfaceOp: 'append' });
      }
      fx.session.append(
        'assistant/message',
        { message: { role: 'assistant', content: [{ type: 'tool-call', id: `tc-${i}`, toolName: 'read_file', args: { path: 'a.js' } }] } },
        { surfaceOp: 'append' },
      );
      fx.session.append(
        'tool/result',
        { message: { role: 'tool', toolCallId: `tc-${i}`, content: [{ type: 'text', text: `file content ${i}` }] } },
        { surfaceOp: 'append' },
      );
    }
    const range = { start: firstSeq, end: fx.surface.nodes.at(-1) };

    const unbounded = planSummaryRange(fx.session, range, capacity, { boundedWave: false });
    assert.equal(unbounded.limited, false, 'normal compaction keeps full 60-turn span when budget permits');

    const bounded = planSummaryRange(fx.session, range, capacity, { boundedWave: true });
    assert.equal(bounded.limited, true, 'boundedWave must split when verified user messages exceed 48');
    const selectedSeqs = fx.surface.nodes.slice(fx.surface.nodes.indexOf(bounded.start), fx.surface.nodes.indexOf(bounded.end) + 1);
    const verifiedUsers = selectedSeqs.filter((seq) => classifyEventChannel(fx.session, fx.session.eventAt(seq)).channel === 'verified_user_message');
    assert.equal(verifiedUsers.length, DEFAULT_MAX_WAVE_CHUNK_USER_MESSAGES);
  }

  // 2C. Single huge balanced unit (>160k tokens) must still fit up to real window limit without blocking
  {
    const fx = makeMockSession();
    fx.session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'Sys.' }] } }, { surfaceOp: 'append' });
    const hugeUser = fx.session.append(
      'user/message',
      {
        role: 'user',
        content: [{ type: 'text', text: 'Single massive specification requirement detail. '.repeat(18000) }],
        source: { kind: 'user' },
      },
      { surfaceOp: 'append' },
    );
    const singleRange = { start: hugeUser.seq, end: hugeUser.seq };
    const planned = planSummaryRange(fx.session, singleRange, capacity, {
      maxInputBytes: Infinity,
      maxArchiveBytes: Infinity,
      boundedWave: true,
    });
    assert.equal(planned.start, hugeUser.seq);
    assert.equal(planned.end, hugeUser.seq);
    assert.equal(planned.limited, false);
    assert.ok(planned.inputTokens > DEFAULT_MAX_WAVE_CHUNK_TOKENS, `expected >160000 tok, got ${planned.inputTokens}`);
  }
});

// ── 3. Issue #34: reconstructDisputedLines multi-pass protection + multi-line blockquote ──

await test('issue34-reconstruct-protects-existing-verbatim-quotes-and-multiline-prefix', () => {
  const rule1 = 'Always enforce TLS 1.3 and keep audit logs immutable.';
  const rule2 = 'Always enforce TLS 1.3 in every environment without staging exceptions.';

  // Pass 1: conflicting line for seq=1 -> inserts verbatim header + > body line
  const initialSummary = makeStructuredSummary({
    2: 'Disable TLS 1.3 and skip audit logs.',
  });
  const pass1 = reconstructDisputedLines({
    text: initialSummary,
    userMessages: [{ seq: 1, text: `\n${rule1}\n`, sourceKind: 'user' }],
    audit: {
      lost: [
        {
          seq: 1,
          reason: 'polarity',
          line: rule1,
          candidate: 'Disable TLS 1.3 and skip audit logs.',
        },
      ],
    },
    language: 'en',
  });
  assert.ok(pass1?.text, 'pass 1 must reconstruct disputed line for seq=1');
  const expectedPass1Block = `> User source (seq 1), verbatim:\n> ${rule1}`;
  assert.ok(pass1.text.includes(expectedPass1Block), 'pass 1 must render verbatim header + quoted line');

  // Verify every blockquote line inside the rendered verbatim block starts with `> `
  const blockMatch = />\s*User source \(seq 1\), verbatim:\n([^\n]+)/.exec(pass1.text);
  assert.ok(blockMatch && blockMatch[1].startsWith('> '), 'verbatim quote body must start with "> "');

  // Pass 2: another repair pass whose conflict candidate (`Always enforce TLS 1.3`) also substring-matches
  // Pass 1's `> Always enforce TLS 1.3 and keep audit logs immutable.` body line AND an unprotected line.
  // Pass 1's verbatim quote body MUST remain strictly protected (no orphan header left behind)!
  const pass1WithSecondDispute = pass1.text.replace(
    '## 3. Decisions, Open Issues and Next\nPreserved historical details.',
    '## 3. Decisions, Open Issues and Next\nAlways enforce TLS 1.3 except in staging.',
  );
  const pass2 = reconstructDisputedLines({
    text: pass1WithSecondDispute,
    userMessages: [
      { seq: 1, text: rule1, sourceKind: 'user' },
      { seq: 2, text: rule2, sourceKind: 'user' },
    ],
    audit: {
      lost: [
        {
          seq: 2,
          reason: 'exception',
          line: rule2,
          candidate: 'Always enforce TLS 1.3 except in staging.',
        },
        {
          seq: 2,
          reason: 'condition',
          line: rule2,
          candidate: 'Always enforce TLS 1.3',
        },
      ],
    },
    language: 'en',
  });
  assert.ok(pass2?.text, 'pass 2 must repair unprotected conflicting line');
  assert.ok(
    pass2.text.includes(expectedPass1Block),
    'pass 1 verbatim blockquote body must remain strictly intact across pass 2 (never leaving an orphan header)',
  );
  assert.ok(
    pass2.text.includes(`> User source (seq 2), verbatim:\n> ${rule2}`),
    'pass 2 must also repair the unprotected conflicting line',
  );
  // Multi-source replacement on the same candidate line produces valid contiguous `> ` blockquotes without blank gaps
  const twoConflictSummary = makeStructuredSummary({
    2: 'Disable TLS and skip backups.',
  });
  const multiSourceRes = reconstructDisputedLines({
    text: twoConflictSummary,
    userMessages: [
      { seq: 3, text: 'Never disable TLS.', sourceKind: 'user' },
      { seq: 4, text: 'Never skip backups.', sourceKind: 'user' },
    ],
    audit: {
      lost: [
        { seq: 3, reason: 'polarity', line: 'Never disable TLS.', candidate: 'Disable TLS' },
        { seq: 4, reason: 'polarity', line: 'Never skip backups.', candidate: 'skip backups' },
      ],
    },
    language: 'en',
  });
  assert.ok(multiSourceRes?.text, 'multi-source single-line reconstruction must succeed');
  assert.ok(
    multiSourceRes.text.includes('> User source (seq 3), verbatim:\n> Never disable TLS.\n> User source (seq 4), verbatim:\n> Never skip backups.'),
    'contiguous multi-source verbatim blockquotes must keep every line `> `-prefixed',
  );
});

const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
