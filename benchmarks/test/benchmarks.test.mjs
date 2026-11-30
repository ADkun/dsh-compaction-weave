import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  aggregateBillingEvents,
  assertBudgetAvailable,
  materializeBilling,
  readBillingEvents,
  recordBillingEvent,
} from '../lib/billing.mjs';
import { computeUsd, loadCuratedManifest, resolveBenchmarkConfig } from '../lib/config.mjs';
import {
  buildB06EvalPlan,
  encryptCanaryString,
  extractFallbackAtomsFromHistory,
  normalizeBrowseCompRow,
  resolveB06DockerImage,
  resolveB07DockerImage,
  resolveB08DockerImage,
} from '../lib/dataset-utils.mjs';
import { parsePytestPartialCredit, wrapDockerCommand } from '../lib/docker-agent.mjs';
import {
  assertMacroRetentionInvariants,
  classifyFloorBenchmark,
  computePairedArmMetrics,
  extractPartialCredit,
} from '../lib/metrics.mjs';
import { callModelWithRetry, createOpenAiWire, normUsage, parseSseOrJson } from '../lib/openai-wire.mjs';
import { generateReport } from '../lib/report.mjs';
import { selectTaskIds } from '../lib/sampling.mjs';
import { runConcurrentJobs } from '../lib/scheduler.mjs';
import { appendJsonl, classifySessionError, loadBenchRecords } from '../lib/session-runner.mjs';
import { summarizeBenchmarkRecords } from '../lib/summarize.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCHMARKS_ROOT = path.resolve(HERE, '..');

test('Metrics v2: paired Macro Ratio, Attempted Retention, 2x2 Flip, Continuous 4-bucket, Partial Credit, Floor vs Low-Base', () => {
  // Binary benchmark with 1 incomplete arm run, 1 rescue, 1 keep, 1 regress
  const recs = [
    { taskId: 't1', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100 },
    { taskId: 't2', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100 },
    { taskId: 't3', arm: 'uncompressed', status: 'completed', passed: 0, total: 1, accuracyPct: 0 },
    { taskId: 't4', arm: 'uncompressed', status: 'completed', passed: 0, total: 1, accuracyPct: 0 },

    { taskId: 't1', arm: 'weave', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, partialCredit: { passed: 4, total: 4, pct: 100 } },
    { taskId: 't2', arm: 'weave', status: 'completed', passed: 0, total: 1, accuracyPct: 0, compactionTriggered: true, partialCredit: { passed: 3, total: 4, pct: 75 } },
    { taskId: 't3', arm: 'weave', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, partialCredit: { passed: 4, total: 4, pct: 100 } },
    { taskId: 't4', arm: 'weave', status: 'failed', passed: 0, total: 1, accuracyPct: 0, errorCode: 'COMPACTION_CAPACITY_BLOCKED' },
  ];

  const m = computePairedArmMetrics(recs, 'weave');
  assert.equal(m.attemptedCount, 4);
  assert.equal(m.completedCount, 3);
  assert.equal(m.incompleteCount, 1);
  assert.equal(m.completionRatePct, 75);
  assert.equal(m.pairedCount, 3);
  assert.ok(Math.abs(m.completedAccuracyPct - 66.666667) < 1e-5);
  assert.equal(m.attemptedAccuracyPct, 50);
  // Attempted retention: 50 / 50 * 100 = 100%
  assert.equal(m.attemptedRetentionPct, 100);
  // Paired Completed: arm=66.67 vs base=66.67 => macro=100, deltaPp=0
  assert.equal(m.deltaPp, 0);
  assert.ok(Math.abs(m.macroRetentionPct - 100) < 1e-6);
  assert.equal(m.scoringMode, 'binary');
  assert.deepEqual(m.pairedFlip, { keep: 1, regress: 1, rescue: 1, floor: 0, baselineSolvedDenom: 2 });
  assert.equal(m.baselineSolvedFidelityPct, 50);
  assert.ok(Math.abs(m.partialCreditAvgPct - 91.67) < 0.02);

  // Floor benchmark: baseline 0%, arm has 1 rescue => macroRetentionPct MUST be null, isFloorPaired === true
  const floorRecs = [
    { taskId: 'f1', arm: 'uncompressed', status: 'completed', passed: 0, total: 1, accuracyPct: 0 },
    { taskId: 'f2', arm: 'uncompressed', status: 'completed', passed: 0, total: 1, accuracyPct: 0 },
    { taskId: 'f1', arm: 'weave', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true },
    { taskId: 'f2', arm: 'weave', status: 'completed', passed: 0, total: 1, accuracyPct: 0, compactionTriggered: true },
  ];
  const mf = computePairedArmMetrics(floorRecs, 'weave');
  assert.equal(mf.isFloorPaired, true);
  assert.equal(mf.macroRetentionPct, null);
  assert.equal(mf.deltaPp, 50);
  assert.equal(mf.baselineSolvedFidelityPct, null);
  assert.equal(classifyFloorBenchmark(floorRecs.filter((r) => r.arm === 'uncompressed')).band, 'floor');

  // Low-Base (0 < pairedBaseAcc < 15) + continuous 4-bucket
  const lowBaseRecs = [
    { taskId: 'c1', arm: 'uncompressed', status: 'completed', passed: 1, total: 10, accuracyPct: 10 },
    { taskId: 'c2', arm: 'uncompressed', status: 'completed', passed: 0, total: 10, accuracyPct: 0 },
    { taskId: 'c1', arm: 'weave', status: 'completed', passed: 2, total: 10, accuracyPct: 20, compactionTriggered: true },
    { taskId: 'c2', arm: 'weave', status: 'completed', passed: 1, total: 10, accuracyPct: 10, compactionTriggered: true },
  ];
  const mc = computePairedArmMetrics(lowBaseRecs, 'weave');
  assert.equal(mc.lowBaseFlag, true);
  assert.equal(mc.macroRetentionPct, 300);
  assert.equal(mc.deltaPp, 10);
  assert.equal(mc.scoringMode, 'continuous');
  assert.deepEqual(mc.pairedFlip, { improved: 2, tied: 0, degraded: 0, zeroBase: 0, zeroBaseTotal: 1 });
  assert.equal(classifyFloorBenchmark(lowBaseRecs.filter((r) => r.arm === 'uncompressed')).band, 'low-base');

  // extractPartialCredit fallback from verifierTail
  const pcFromTail = extractPartialCredit({ details: { verifierTail: '=== 3 passed, 1 failed in 0.42s ===' } });
  assert.deepEqual(pcFromTail, { passed: 3, total: 4, pct: 75 });
});

test('Metrics v2: 3 mandatory assertions accept valid entries & abort on each violation class', () => {
  // Valid cases pass
  const count = assertMacroRetentionInvariants([
    { label: 'floor-ok', pairedCount: 2, pairedBaseAccRaw: 0, pairedArmAccRaw: 50, macroRetentionPct: null },
    { label: 'tie-ok', pairedCount: 2, pairedBaseAccRaw: 50, pairedArmAccRaw: 50, macroRetentionPct: 100 },
    { label: 'gain-ok', pairedCount: 2, pairedBaseAccRaw: 50, pairedArmAccRaw: 75, macroRetentionPct: 150 },
  ]);
  assert.equal(count, 3);

  // Rule 1 violation: pairedBaseAcc === 0 but macroRetentionPct !== null (fake 100%)
  assert.throws(
    () => assertMacroRetentionInvariants([
      { label: 'bad-floor', pairedCount: 2, pairedBaseAccRaw: 0, pairedArmAccRaw: 0, macroRetentionPct: 100 },
    ]),
    /ASSERTION_FAILED \[bad-floor\].*null/,
  );

  // Rule 2 violation: tie but macro !== 100
  assert.throws(
    () => assertMacroRetentionInvariants([
      { label: 'bad-tie', pairedCount: 2, pairedBaseAccRaw: 50, pairedArmAccRaw: 50, macroRetentionPct: 99.5 },
    ]),
    /ASSERTION_FAILED \[bad-tie\].*100/,
  );

  // Rule 3 violation: arm > base + eps but macro <= 100
  assert.throws(
    () => assertMacroRetentionInvariants([
      { label: 'bad-gain', pairedCount: 2, pairedBaseAccRaw: 50, pairedArmAccRaw: 60, macroRetentionPct: 100 },
    ]),
    /ASSERTION_FAILED \[bad-gain\].*> 100/,
  );
});

test('Deterministic sampling: random same-seed reproducibility, different seeds differ, curated & custom checks', () => {
  const manifest = loadCuratedManifest();
  const pool = Array.from({ length: 30 }, (_, i) => `task-${String(i).padStart(2, '0')}`);

  const rA1 = selectTaskIds({ benchId: 'B01', poolIds: pool, mode: 'random', seed: 2026, limit: 6, manifest });
  const rA2 = selectTaskIds({ benchId: 'B01', poolIds: [...pool].reverse(), mode: 'random', seed: 2026, limit: 6, manifest });
  const rB = selectTaskIds({ benchId: 'B01', poolIds: pool, mode: 'random', seed: 9999, limit: 6, manifest });

  assert.deepEqual(rA1.taskIds, rA2.taskIds);
  assert.equal(rA1.taskIds.length, 6);
  assert.notDeepEqual(rA1.taskIds, rB.taskIds);

  const cur = selectTaskIds({ benchId: 'B01', poolIds: manifest.benchmarks.B01.curatedTaskIds, mode: 'curated', manifest, profile: 'quick' });
  assert.equal(cur.taskIds.length, 4);
  assert.deepEqual(cur.taskIds, manifest.benchmarks.B01.curatedTaskIds.slice(0, 4));

  const cus = selectTaskIds({ benchId: 'B01', poolIds: pool, mode: 'custom', customTasks: ['task-03', 'task-11'], manifest });
  assert.deepEqual(cus.taskIds, ['task-03', 'task-11']);

  assert.throws(
    () => selectTaskIds({ benchId: 'B01', poolIds: pool, mode: 'custom', customTasks: ['nonexistent'], manifest }),
    /not found in B01 dataset pool/,
  );
});

test('Concurrency & Billing: 8 parallel subprocesses writing billing-events.jsonl & results JSONL without corruption + unpriced mode + hard stop', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-bench-lock-'));
  try {
    const billingUrl = pathToFileURL(path.join(BENCHMARKS_ROOT, 'lib/billing.mjs')).href;
    const runnerUrl = pathToFileURL(path.join(BENCHMARKS_ROOT, 'lib/session-runner.mjs')).href;
    const resultsDir = path.join(tmpDir, 'results');

    const childScript = `
      import { recordBillingEvent } from ${JSON.stringify(billingUrl)};
      import { appendJsonl } from ${JSON.stringify(runnerUrl)};
      const workerId = Number(process.argv[1]);
      const runDir = process.argv[2];
      const resultsDir = process.argv[3];
      for (let i = 0; i < 10; i++) {
        recordBillingEvent(runDir, {
          benchId: 'B01',
          taskId: 't-' + workerId,
          modelId: 'm-test',
          model: 'test-model',
          arm: 'weave',
          inputTokens: 1000,
          cachedInputTokens: 500,
          outputTokens: 100,
          usd: 0.01,
        });
        appendJsonl(resultsDir, 'B01', {
          taskId: 'w' + workerId + '-t' + i,
          modelId: 'm-test',
          arm: 'weave',
          status: 'completed',
          passed: 1,
          total: 1,
          accuracyPct: 100,
        });
      }
    `;

    const children = [];
    for (let w = 0; w < 8; w++) {
      children.push(new Promise((resolve, reject) => {
        const c = spawn(process.execPath, ['--input-type=module', '-e', childScript, String(w), tmpDir, resultsDir], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        let errOut = '';
        c.stderr.on('data', (d) => { errOut += d.toString(); });
        c.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`child ${w} exited ${code}: ${errOut}`));
        });
      }));
    }

    await Promise.all(children);
    const events = readBillingEvents(tmpDir);
    assert.equal(events.length, 80);
    const recs = loadBenchRecords(resultsDir, 'B01');
    assert.equal(recs.length, 80);

    const bil = materializeBilling(tmpDir, { budget: { totalUsd: 1.0, softUsd: 0.9, hardUsd: 0.975 } });
    assert.equal(bil.totals.totalRequests, 80);
    assert.equal(bil.totals.priced, true);
    assert.ok(Math.abs(bil.totals.globalUsd - 0.8) < 1e-6);

    assert.throws(
      () => assertBudgetAvailable(tmpDir, { totalUsd: 0.5, softUsd: 0.45, hardUsd: 0.4875 }),
      (err) => err.code === 'BUDGET_HARD_STOP',
    );

    assert.equal(computeUsd({ inputTokens: 1000, outputTokens: 200 }, null), null);
    const unpricedDir = path.join(tmpDir, 'unpriced');
    recordBillingEvent(unpricedDir, { benchId: 'P0', taskId: 'smoke-04', modelId: 'local', inputTokens: 2000, cachedInputTokens: 1500, outputTokens: 200, usd: null });
    const unpricedSummary = aggregateBillingEvents(readBillingEvents(unpricedDir));
    assert.equal(unpricedSummary.priced, false);
    assert.equal(unpricedSummary.globalUsd, null);
    assert.equal(unpricedSummary.byModel.local.usd, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('OpenAI Wire & Retry: reasoning_effort high/none, auto-strip on 400, 429 rate-limit signal + backoff, SSE cached_tokens', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-wire-test-'));
  const observedRequests = [];
  let mode = 'normal';
  let attemptCount = 0;

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(Buffer.from(init.body).toString('utf8'));
    observedRequests.push(body);
    attemptCount += 1;

    if (mode === 'reject_reasoning_once' && 'reasoning_effort' in body) {
      return new Response(
        JSON.stringify({ error: { message: 'Unsupported parameter: reasoning_effort is not allowed for this model' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    if (mode === 'rate_limit_once' && attemptCount === 1) {
      return new Response(
        JSON.stringify({ error: { message: 'RATE_LIMIT: slow down' } }),
        { status: 429, headers: { 'content-type': 'application/json' } },
      );
    }

    const sseBody =
      `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: 'OK' } }] })}\n\n` +
      `data: ${JSON.stringify({ model: body.model, choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1200, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 900 } } })}\n\n` +
      'data: [DONE]\n\n';
    return new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  // Minimal mock host BlockAssembler
  class MockBlockAssembler {
    constructor() { this.text = ''; this.finish = { kind: 'unknown' }; this.usage = null; }
    push(ev) {
      if (ev.type === 'text-delta') this.text += ev.text;
      if (ev.type === 'usage') this.usage = ev.usage;
      if (ev.type === 'finish') this.finish = ev.reason;
    }
    blocks() { return [{ type: 'text', text: this.text }]; }
  }
  const mockHost = { BlockAssembler: MockBlockAssembler };

  const mkMockAdapter = (wire) => ({
    async *stream(params) {
      const payload = {
        model: params.model,
        messages: params.messages,
        stream: true,
        ...(params.reasoningEffort ? { reasoning_effort: params.reasoningEffort } : {}),
      };
      const resp = await wire.dispatch({
        method: 'POST',
        url: '/r/test/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (resp.status >= 400) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: String(resp.status), message: resp.bodyText } } };
        return;
      }
      const p = parseSseOrJson(resp.bodyText, resp.headers['content-type'] ?? '');
      const u = normUsage(p.rawUsage);
      if (p.outputText) yield { type: 'text-delta', index: 0, text: p.outputText };
      yield { type: 'usage', usage: { inputTokens: u.inputTokens, cacheReadTokens: u.cachedInputTokens, outputTokens: u.outputTokens } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });

  try {
    // 1. reasoningEffort=high transmitted, 400 auto-stripped & retried immediately
    const specHigh = {
      id: 'm1',
      baseUrl: 'https://mock.upstream.local/v1',
      apiKeyEnv: 'OPENAI_API_KEY',
      model: 'custom-model',
      reasoningEffort: 'high',
      pricing: null,
    };
    const wire1 = createOpenAiWire({
      benchId: 'P0',
      taskId: 't1',
      modelSpec: specHigh,
      armName: 'weave',
      apiKey: 'sk-test-123456',
      runDir: tmpDir,
      fetchImpl: mockFetch,
    });
    const adapter1 = mkMockAdapter(wire1);

    mode = 'reject_reasoning_once';
    attemptCount = 0;
    const res1 = await callModelWithRetry(
      mockHost,
      adapter1,
      { model: 'custom-model', reasoningEffort: 'high', sessionId: 's1', messages: [{ role: 'user', content: 'hi' }], purpose: 'chat' },
      { modelSpec: specHigh, stripReasoningModels: wire1.stripReasoningModels },
    );
    await wire1.flushWire();
    wire1.close();

    assert.equal(res1.attempts, 2);
    assert.ok('reasoning_effort' in observedRequests[0]);
    assert.equal(observedRequests[0].reasoning_effort, 'high');
    assert.ok(!('reasoning_effort' in observedRequests[1]));
    assert.equal(wire1.wireCalls[1].usage.cachedInputTokens, 900);
    assert.equal(wire1.wireCalls[1].usage.cacheHitRate, 0.75);

    // 2. reasoningEffort='none' never sends reasoning_effort
    observedRequests.length = 0;
    const specNone = { ...specHigh, reasoningEffort: 'none' };
    const wire2 = createOpenAiWire({
      benchId: 'P0',
      taskId: 't2',
      modelSpec: specNone,
      armName: 'weave',
      apiKey: 'sk-test-123456',
      runDir: tmpDir,
      fetchImpl: mockFetch,
    });
    mode = 'normal';
    attemptCount = 0;
    await callModelWithRetry(
      mockHost,
      mkMockAdapter(wire2),
      { model: 'custom-model', reasoningEffort: 'none', sessionId: 's2', messages: [{ role: 'user', content: 'hi' }], purpose: 'chat' },
      { modelSpec: specNone, stripReasoningModels: wire2.stripReasoningModels },
    );
    await wire2.flushWire();
    wire2.close();
    assert.ok(!('reasoning_effort' in observedRequests[0]));

    // 3. HTTP 429 triggers rate-limit-signal.json + exponential backoff retry succeeds
    mode = 'rate_limit_once';
    attemptCount = 0;
    let rlFired = false;
    const wire3 = createOpenAiWire({
      benchId: 'P0',
      taskId: 't3',
      modelSpec: specNone,
      armName: 'weave',
      apiKey: 'sk-test-123456',
      runDir: tmpDir,
      fetchImpl: mockFetch,
      onRateLimit: () => { rlFired = true; },
    });
    const res3 = await callModelWithRetry(
      mockHost,
      mkMockAdapter(wire3),
      { model: 'custom-model', sessionId: 's3', messages: [{ role: 'user', content: 'hi' }], purpose: 'chat' },
      { modelSpec: specNone, stripReasoningModels: wire3.stripReasoningModels },
    );
    await wire3.flushWire();
    wire3.close();
    assert.equal(res3.attempts, 2);
    assert.equal(rlFired, true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'rate-limit-signal.json')), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Tier-2 helpers, default reasoningEffort=high config, and report generator end-to-end', () => {
  const cmd = wrapDockerCommand('which go && cargo --version');
  assert.match(cmd, /\/root\/\.cargo\/bin/);
  assert.match(cmd, /\/usr\/local\/go\/bin/);
  assert.match(cmd, /\/root\/\.cargo\/env/);

  assert.deepEqual(parsePytestPartialCredit('== 12 passed, 3 failed, 1 error in 2.4s =='), {
    passed: 12,
    total: 16,
    pct: 75,
  });

  const cfg = resolveBenchmarkConfig({ model: 'gpt-4.1' });
  assert.equal(cfg.reasoningEffort, 'high');
  assert.equal(cfg.concurrency, 2);
  assert.equal(cfg.models[0].pricing, null);

  // Full report generation on synthetic summarized benchmarks passes 1e-6 self-check cleanly
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-report-test-'));
  try {
    const b08 = summarizeBenchmarkRecords('B08', [
      { taskId: 'x1', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 0, total: 1, accuracyPct: 0, partialCredit: { passed: 2, total: 10, pct: 20 } },
      { taskId: 'x1', modelId: 'm1', arm: 'weave', status: 'completed', passed: 0, total: 1, accuracyPct: 0, compactionTriggered: true, compressionRatio: 3.2, partialCredit: { passed: 5, total: 10, pct: 50 } },
    ], { name: 'SWE-bench Pro', samplingMeta: { mode: 'curated', taskIds: ['x1'] } });
    const out = generateReport({
      outDir,
      benchmarks: { B08: b08 },
      runConfig: { profile: 'quick', reasoningEffort: 'high', concurrency: 2, sampling: { mode: 'curated' } },
      samplingMap: { B08: { mode: 'curated', taskIds: ['x1'] } },
    });
    const md = fs.readFileSync(out.reportPath, 'utf8');
    assert.match(md, /\[SELF-CHECK PASS\]/);
    assert.match(md, /N\/A \(Floor\)/);
    assert.doesNotMatch(md, /\| B08 \| Floor \(0%\) \| `weave` .* \| 100\.00% \|/);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('P0-1 Scheduler: dual-model concurrency=2 reaches peak=2 without starving Model B and isolates worker failures', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-sched-test-'));
  try {
    const modelA = { id: 'model-a', model: 'm-a' };
    const modelB = { id: 'model-b', model: 'm-b' };
    const runConfig = {
      concurrency: 2,
      outDir,
      budget: null,
      manifest: { benchmarks: { B01: { requiresDocker: false } } },
      models: [modelA, modelB],
    };
    // Intentionally cluster all model-a jobs before model-b jobs
    const jobs = [
      { benchId: 'B01', taskId: 't1', modelSpec: modelA, armName: 'weave', workerPath: 'dummy.mjs' },
      { benchId: 'B01', taskId: 't2', modelSpec: modelA, armName: 'weave', workerPath: 'dummy.mjs' },
      { benchId: 'B01', taskId: 't3', modelSpec: modelA, armName: 'weave', workerPath: 'dummy.mjs' },
      { benchId: 'B01', taskId: 't1', modelSpec: modelB, armName: 'weave', workerPath: 'dummy.mjs' },
      { benchId: 'B01', taskId: 't2', modelSpec: modelB, armName: 'weave', workerPath: 'dummy.mjs' },
      { benchId: 'B01', taskId: 't3', modelSpec: modelB, armName: 'weave', workerPath: 'dummy.mjs' },
    ];

    let activeGlobal = 0;
    let peakGlobal = 0;
    const activeByModel = { 'model-a': 0, 'model-b': 0 };
    const peakByModel = { 'model-a': 0, 'model-b': 0 };
    const ran = [];

    const mockSpawn = async ({ job }) => {
      activeGlobal += 1;
      peakGlobal = Math.max(peakGlobal, activeGlobal);
      activeByModel[job.modelSpec.id] += 1;
      peakByModel[job.modelSpec.id] = Math.max(peakByModel[job.modelSpec.id], activeByModel[job.modelSpec.id]);
      await new Promise((r) => setTimeout(r, 35));
      try {
        if (job.modelSpec.id === 'model-a' && job.taskId === 't2') {
          throw new Error('simulated worker crash on A/t2');
        }
        ran.push(`${job.modelSpec.id}/${job.taskId}`);
      } finally {
        activeByModel[job.modelSpec.id] -= 1;
        activeGlobal -= 1;
      }
    };

    const res = await runConcurrentJobs({
      runConfig,
      configFilePath: path.join(outDir, 'cfg.json'),
      jobs,
      spawnFn: mockSpawn,
    });

    assert.equal(peakGlobal, 2, 'dual-model pool must achieve true global concurrency 2 even when Model A tasks are clustered');
    assert.equal(peakByModel['model-a'], 1);
    assert.equal(peakByModel['model-b'], 1);
    assert.equal(ran.length, 5);
    assert.equal(res.failures.length, 1);
    assert.equal(res.failures[0].modelId, 'model-a');
    assert.equal(res.failures[0].taskId, 't2');
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('P0-3 & P1-1 Report Replay: --results-dir stays 100% read-only and Pareto Mean Macro % excludes Low-Base benchmarks', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-ro-report-'));
  try {
    const resultsDir = path.join(tmpDir, 'results');
    const outDir = path.join(tmpDir, 'new-report');
    fs.mkdirSync(resultsDir, { recursive: true });

    // B01: Signal bench (50% -> 60%, Macro = 120.00%, delta = +10.00 pp)
    const b01Lines = [
      { taskId: 's1', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100 },
      { taskId: 's2', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 0, total: 1, accuracyPct: 0 },
      { taskId: 's1', modelId: 'm1', arm: 'weave', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 3.0 },
      { taskId: 's2', modelId: 'm1', arm: 'weave', status: 'completed', passed: 0, total: 1, accuracyPct: 0, compactionTriggered: true, compressionRatio: 3.0 },
      { taskId: 's3', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 0, total: 1, accuracyPct: 0 },
      { taskId: 's4', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100 },
      { taskId: 's3', modelId: 'm1', arm: 'weave', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 3.0 },
      { taskId: 's4', modelId: 'm1', arm: 'weave', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 3.0 },
    ];
    // B01: 50% -> 75% (Macro = 150.00%, delta = +25.00 pp); B02 Low-Base: 5% -> 50% (Macro = 1000.00% [Low-Base], delta = +45.00 pp)
    const b02Lines = [
      { taskId: 'c1', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 1, total: 20, accuracyPct: 5 },
      { taskId: 'c1', modelId: 'm1', arm: 'weave', status: 'completed', passed: 10, total: 20, accuracyPct: 50, compactionTriggered: true, compressionRatio: 2.0 },
    ];

    fs.writeFileSync(path.join(resultsDir, 'B01.jsonl'), b01Lines.map((x) => JSON.stringify(x)).join('\n') + '\n');
    fs.writeFileSync(path.join(resultsDir, 'B02.jsonl'), b02Lines.map((x) => JSON.stringify(x)).join('\n') + '\n');

    const beforeFiles = fs.readdirSync(resultsDir).sort();
    const beforeMtimes = Object.fromEntries(beforeFiles.map((f) => [f, fs.statSync(path.join(resultsDir, f)).mtimeMs]));

    execFileSync(
      process.execPath,
      [path.join(BENCHMARKS_ROOT, 'cli.mjs'), 'report', '--results-dir', resultsDir, '--out-dir', outDir],
      { encoding: 'utf8', windowsHide: true },
    );

    const afterFiles = fs.readdirSync(resultsDir).sort();
    assert.deepEqual(afterFiles, beforeFiles, 'report --results-dir must never create *-summary.json in read-only resultsDir');
    for (const f of afterFiles) {
      assert.equal(fs.statSync(path.join(resultsDir, f)).mtimeMs, beforeMtimes[f]);
    }

    const md = fs.readFileSync(path.join(outDir, 'report.md'), 'utf8');
    assert.match(md, /\[SELF-CHECK PASS\]/);
    assert.match(md, /`\[Low-Base\]`/);
    // In Pareto table, Signal Benches = 2, Mean Macro % = 150.00% (Low-Base 1000% excluded!), Mean Delta pp = (+25 + +45) / 2 = +35.00 pp
    assert.match(md, /\| `weave` \| 2 \| 100\.00% \| 150\.00% \| 575\.00% \| \+35\.00 pp \|/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-2, P0-4, P1-2: B06 non-Django pytest routing, B07/B08 image fallback, B11 XOR canary decrypt, B03 fallback atoms, BUDGET_HARD_STOP class', () => {
  // B06 Django vs SymPy/Pytest dispatch
  const djangoPlan = buildB06EvalPlan({
    repo: 'django/django',
    test_patch: '+++ b/tests/queries/tests.py\n',
    FAIL_TO_PASS: JSON.stringify(['test_foo (queries.tests.QueryTests)']),
    PASS_TO_PASS: JSON.stringify(['test_bar (queries.tests.QueryTests)']),
  });
  assert.equal(djangoPlan.runner, 'django');
  assert.match(djangoPlan.testCmd, /tests\/runtests\.py/);
  assert.equal(djangoPlan.checkTestOk('test_foo (queries.tests.QueryTests) ... ok\n', 'test_foo (queries.tests.QueryTests)'), true);

  const sympyPlan = buildB06EvalPlan({
    repo: 'sympy/sympy',
    instance_id: 'sympy__sympy-12419',
    test_patch: '+++ b/sympy/matrices/expressions/tests/test_matexpr.py\n',
    FAIL_TO_PASS: JSON.stringify(['sympy/matrices/expressions/tests/test_matexpr.py::test_identity_sum']),
    PASS_TO_PASS: JSON.stringify(['sympy/matrices/expressions/tests/test_matexpr.py::test_basic']),
  });
  assert.equal(sympyPlan.runner, 'pytest');
  assert.match(sympyPlan.testCmd, /-m pytest -v --tb=short -rA 'sympy\/matrices\/expressions\/tests\/test_matexpr\.py'/);
  assert.doesNotMatch(sympyPlan.testCmd, /runtests\.py/);
  const pytestOut =
    'sympy/matrices/expressions/tests/test_matexpr.py::test_identity_sum PASSED [ 50%]\n' +
    'PASSED sympy/matrices/expressions/tests/test_matexpr.py::test_basic\n';
  assert.equal(sympyPlan.checkTestOk(pytestOut, 'sympy/matrices/expressions/tests/test_matexpr.py::test_identity_sum'), true);
  assert.equal(sympyPlan.checkTestOk(pytestOut, 'sympy/matrices/expressions/tests/test_matexpr.py::test_basic'), true);
  assert.equal(sympyPlan.checkTestOk(pytestOut, 'sympy/matrices/expressions/tests/test_matexpr.py::test_missing'), false);

  // B06 / B07 / B08 docker image derivation & explicit missing errors
  assert.equal(
    resolveB06DockerImage({ instance_id: 'sympy__sympy-12419' }),
    'swebench/sweb.eval.x86_64.sympy_1776_sympy-12419:latest',
  );
  assert.equal(
    resolveB07DockerImage({ org: 'BurntSushi', repo: 'ripgrep', number: 723, instance_id: 'BurntSushi__ripgrep-723' }),
    'mswebench/burntsushi_m_ripgrep:pr-723',
  );
  assert.throws(() => resolveB07DockerImage({ instance_id: 'bad' }), /missing `docker_image`/i);
  assert.equal(
    resolveB08DockerImage({ repo: 'ansible/ansible', instance_id: 'instance_ansible__ansible-1234' }),
    'jefzda/sweap-images:ansible.ansible-ansible__ansible-1234',
  );
  assert.throws(() => resolveB08DockerImage({ instance_id: 'only_id' }), /missing `docker_image_full`/i);

  // B11 XOR canary decryption + gold/evidence/negative doc merging + empty rejection
  const encRow = {
    query_id: '769',
    query: encryptCanaryString('Which repository won the benchmark?'),
    answer: encryptCanaryString('example/repo'),
    gold_docs: [{ docid: encryptCanaryString('g1'), url: encryptCanaryString('https://example.org/g1'), text: encryptCanaryString('Official result for example/repo.') }],
    evidence_docs: [{ docid: encryptCanaryString('e1'), url: encryptCanaryString('https://example.org/e1'), text: encryptCanaryString('Supporting evidence note.') }],
    negative_docs: [{ docid: encryptCanaryString('n1'), url: encryptCanaryString('https://example.org/n1'), text: encryptCanaryString('Unrelated distractor page.') }],
  };
  const normRow = normalizeBrowseCompRow(encRow);
  assert.equal(normRow.query_id, '769');
  assert.equal(normRow.query, 'Which repository won the benchmark?');
  assert.equal(normRow.answer, 'example/repo');
  assert.equal(normRow.docs.length, 3);
  assert.equal(normRow.docs[0].is_gold, true);
  assert.equal(normRow.docs[1].is_gold, true);
  assert.equal(normRow.docs[2].is_gold, false);
  assert.throws(() => normalizeBrowseCompRow({ query_id: '999', query: 'plain q', answer: 'a' }), /0 valid documents/);

  // B03 fallback atom extraction when pre-extracted `atoms` is absent
  const fallbackAtoms = extractFallbackAtomsFromHistory([
    { role: 'user', content: 'Check commit a1b2c3d4 in src/engine/compaction_runner.mjs' },
    { role: 'assistant', content: [{ type: 'tool_use', name: 'read_file', input: { path: 'lib/audit/span_commit.js' } }] },
  ]);
  const vals = fallbackAtoms.map((a) => a.value);
  assert.ok(vals.includes('src/engine/compaction_runner.mjs'));
  assert.ok(vals.includes('lib/audit/span_commit.js'));
  assert.ok(vals.includes('a1b2c3d4'));

  // P1-2 BUDGET_HARD_STOP classification through nested Error cause chain
  const nestedErr = Object.assign(new Error('compaction cannot fit next request'), {
    code: 'COMPACTION_CAPACITY_BLOCKED',
    cause: Object.assign(new Error('BUDGET_HARD_STOP: spent $39.00'), { code: 'BUDGET_HARD_STOP' }),
  });
  assert.deepEqual(classifySessionError(nestedErr), { status: 'budget-capped', errorCode: 'BUDGET_HARD_STOP' });
  assert.deepEqual(
    classifySessionError(new Error('wrapped upstream: BUDGET_HARD_STOP reached')),
    { status: 'budget-capped', errorCode: 'BUDGET_HARD_STOP' },
  );
  assert.deepEqual(
    classifySessionError(Object.assign(new Error('other capacity failure'), { code: 'COMPACTION_CAPACITY_BLOCKED' })),
    { status: 'failed', errorCode: 'COMPACTION_CAPACITY_BLOCKED' },
  );
});
