import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { aggregateBillingEvents, materializeBilling, readBillingEvents } from './lib/billing.mjs';
import { BENCHMARKS_ROOT, loadCuratedManifest, resolveBenchmarkConfig, resolveHostModules } from './lib/config.mjs';
import { atomicWriteFileSync } from './lib/file-lock.mjs';
import { generateReport } from './lib/report.mjs';
import { selectTaskIds } from './lib/sampling.mjs';
import { runConcurrentJobs } from './lib/scheduler.mjs';
import { loadCompletedKeys } from './lib/session-runner.mjs';
import { summarizeResultsDir } from './lib/summarize.mjs';
import { prepareDatasets } from './scripts/prepare-datasets.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKERS_DIR = path.join(HERE, 'workers');

const WORKER_FILE_MAP = {
  P0: 'smoke.mjs',
  B01: 'b01.mjs',
  B02: 'b02.mjs',
  B03: 'b03.mjs',
  B04: 'b04.mjs',
  B05: 'b05.mjs',
  B06: 'b06.mjs',
  B07: 'b07.mjs',
  B08: 'b08.mjs',
  B09: 'b09.mjs',
  B10: 'b10.mjs',
  B11: 'b11.mjs',
};

const DATASET_CANDIDATES = {
  B01: { files: ['b01_longmemeval.json', 'longmemeval_s_cleaned.json'], idField: 'question_id' },
  B02: { files: ['b02_complexif.json', 'sorted_dialogue450.json'], idField: 'main_id' },
  B03: { files: ['b03_compact_bench.json', 'compact_bench_sessions.jsonl', 'compact-bench/e2/sessions.jsonl'], idField: 'sample_id' },
  B05: { files: ['b05_terminal_bench.json', 'terminal_bench.json'], idField: 'task_id' },
  B06: { files: ['b06_swebench_verified.json', 'swebench_verified.json'], idField: 'instance_id' },
  B07: { files: ['b07_multi_swebench_mini.json', 'multi_swebench_mini.json'], idField: 'instance_id' },
  B08: { files: ['b08_swebench_pro.json', 'swebench_pro.json'], idField: 'instance_id' },
  B11: { files: ['b11_browsecomp.json', 'browsecomp_plus.json', 'browsecomp-plus.jsonl'], idField: 'query_id' },
};

function parseCli(argv = process.argv.slice(2)) {
  const command = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'help';
  const rest = command === 'help' && !argv[0]?.startsWith('--') ? argv.slice(1) : (argv[0]?.startsWith('--') ? argv : argv.slice(1));
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[k] = next;
        i += 1;
      } else {
        flags[k] = true;
      }
    }
  }
  return { command, flags };
}

function printHelp() {
  console.log(`dsh-compaction-weave Benchmark Suite CLI

Usage:
  node benchmarks/cli.mjs prepare [options]
  node benchmarks/cli.mjs run [options]
  node benchmarks/cli.mjs report --results-dir <dir> --out-dir <dir> [--ledger <billing.json>]
  node benchmarks/cli.mjs report --run-dir <dir> [--out-dir <dir>]
  node benchmarks/cli.mjs replay --from <resultsDir> [--ledger <billing.json>] [--out <outDir>]

Run Options:
  --config <path>                Optional JSON config file (see benchmarks/config.example.json)
  --profile <smoke|quick|full>   Preset benchmark suite (default: quick)
  --benchmarks <csv>             Override benchmarks (e.g. P0,B01,B02)
  --arms <csv>                   Comma-separated arms (default: uncompressed,dsh-basic,weave)
  --session-memory               Add weave-session-memory ablation arm
  --reasoning-effort <lvl>       low | medium | high | none (default: high)
  --concurrency <1..4>           Controlled parallel workers (default: 2)
  --budget-usd <num>             Optional hard budget cap in USD (90% soft / 97.5% hard stop)

Model A (Primary):
  --base-url <url>               OpenAI-compatible base URL (default: https://api.openai.com/v1)
  --api-key-env <ENV_VAR>        Env var name holding API key (default: OPENAI_API_KEY)
  --model <slug>                 Primary model ID
  --model-label <name>           Display name in report
  --context-window <int>         Native context window tokens
  --price-input / --price-cached / --price-cache-write / --price-output   Optional USD per 1M tokens

Model B (Optional Paired Model):
  --model-b-base-url / --model-b-api-key-env / --model-b-model / --model-b-label / --model-b-context-window
  --model-b-price-input / --model-b-price-cached / --model-b-price-cache-write / --model-b-price-output

Sampling & Datasets:
  --sampling <curated|random|custom>   Sampling mode (default: curated)
  --seed <int>                         PRNG seed for --sampling random (default: 42)
  --limit <int>                        Max tasks per benchmark
  --tasks <csv>                        Explicit task IDs for --sampling custom
  --cache-dir <dir>                    Dataset cache (default: benchmarks/.cache)
  --out-dir <dir>                      Run output directory (default: benchmarks/runs/run-<ts>)
  --host-modules <dir>                 Path to DSH node_modules containing @deepseek-ai/*`);
}

function readCachedPoolIds(benchId, runConfig, manifest) {
  if (benchId === 'P0') return ['smoke-04'];
  if (benchId === 'B04') return ['cb-session-engine', 'cb-session-storage'];

  const spec = DATASET_CANDIDATES[benchId];
  if (spec) {
    const roots = [path.join(runConfig.cacheDir, 'datasets'), runConfig.cacheDir];
    for (const rel of spec.files) {
      for (const r of roots) {
        const p = path.join(r, rel);
        if (!fs.existsSync(p)) continue;
        let items = [];
        if (p.endsWith('.jsonl')) {
          for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
            if (!line.trim()) continue;
            try { items.push(JSON.parse(line)); } catch {}
          }
        } else {
          const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
          items = Array.isArray(raw) ? raw : raw.items ?? [];
        }
        return items.map((x) => String(x[spec.idField] ?? x.id)).filter(Boolean);
      }
    }
  }
  return manifest.benchmarks[benchId]?.curatedTaskIds ?? [];
}

/**
 * Convert legacy or current billing JSON files into the unified `billingSummary` shape expected by `report.mjs`.
 */
function adaptLedgerToBillingSummary(ledgerPath, fallbackEventsDir = null) {
  if (ledgerPath && fs.existsSync(ledgerPath)) {
    const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    if (raw?.totals && 'globalUsd' in raw.totals) {
      return raw;
    }
    // Legacy `billing-ledger.json` compatibility (`globalMagpieUsd`, `totals.byModel.*.magpieUsd`)
    if (raw?.totals && 'globalMagpieUsd' in raw.totals) {
      const byModel = {};
      for (const [mId, m] of Object.entries(raw.totals.byModel ?? {})) {
        byModel[mId] = {
          usd: m.usd ?? m.magpieUsd ?? null,
          requests: m.requests ?? 0,
          inputTokens: m.inputTokens ?? 0,
          cachedInputTokens: m.cachedInputTokens ?? 0,
          outputTokens: m.outputTokens ?? 0,
        };
      }
      const byBench = {};
      for (const [bId, b] of Object.entries(raw.totals.byBench ?? {})) {
        byBench[bId] = {
          usd: b.usd ?? b.magpieUsd ?? null,
          requests: b.requests ?? 0,
          inputTokens: b.inputTokens ?? 0,
          cachedInputTokens: b.cachedInputTokens ?? 0,
          outputTokens: b.outputTokens ?? 0,
        };
      }
      return {
        totals: {
          priced: raw.totals.globalMagpieUsd !== null && raw.totals.globalMagpieUsd !== undefined,
          totalRequests: Object.values(byModel).reduce((s, m) => s + (m.requests ?? 0), 0),
          globalUsd: raw.totals.globalMagpieUsd,
          byModel,
          byBench,
        },
      };
    }
  }
  if (fallbackEventsDir && fs.existsSync(path.join(fallbackEventsDir, 'billing-events.jsonl'))) {
    const events = readBillingEvents(fallbackEventsDir);
    return { totals: aggregateBillingEvents(events) };
  }
  return null;
}

async function cmdRun(flags) {
  const manifest = loadCuratedManifest();
  const runConfig = resolveBenchmarkConfig(flags, manifest);
  if (runConfig.models.length === 0) {
    throw new Error('At least one model is required. Pass --model <name> or configure `models` in --config.');
  }
  runConfig.hostModules = resolveHostModules(runConfig.hostModules);

  fs.mkdirSync(runConfig.outDir, { recursive: true });
  fs.mkdirSync(path.join(runConfig.outDir, 'results'), { recursive: true });
  fs.mkdirSync(path.join(runConfig.outDir, 'scratch'), { recursive: true });

  const samplingMap = {};
  const allJobs = [];
  for (const bid of runConfig.benchmarks) {
    const poolIds = readCachedPoolIds(bid, runConfig, manifest);
    const { taskIds, meta } = selectTaskIds({
      benchId: bid,
      poolIds,
      mode: runConfig.sampling.mode,
      seed: runConfig.sampling.seed,
      limit: runConfig.sampling.limit,
      customTasks: runConfig.sampling.customTasks,
      manifest,
      profile: runConfig.profile,
    });
    samplingMap[bid] = meta;
    const workerPath = path.join(WORKERS_DIR, WORKER_FILE_MAP[bid]);
    const kTrials = Number(manifest.benchmarks[bid]?.kTrials ?? 1);

    for (const taskId of taskIds) {
      for (let trial = 1; trial <= kTrials; trial++) {
        const effTaskId = kTrials > 1 ? `${taskId}_t${trial}` : taskId;
        // Interleave arms outside models so dual-model jobs alternate across upstream routes
        for (const armName of runConfig.arms) {
          for (const modelSpec of runConfig.models) {
            allJobs.push({
              benchId: bid,
              taskId,
              completedLookupId: effTaskId,
              modelSpec,
              armName,
              workerPath,
              extraArgs: kTrials > 1 ? ['--trial', String(trial)] : [],
            });
          }
        }
      }
    }
  }

  runConfig.samplingMap = samplingMap;
  const configFilePath = path.join(runConfig.outDir, 'resolved-config.json');
  atomicWriteFileSync(configFilePath, JSON.stringify(runConfig, null, 2) + '\n');

  console.log('=== Sampling & Run Configuration ===');
  console.log(`Output Dir : ${runConfig.outDir}`);
  console.log(`Models     : ${runConfig.models.map((m) => `${m.id}=${m.model} (${m.baseUrl})`).join(' | ')}`);
  console.log(`Arms       : ${runConfig.arms.join(', ')} | Effort: ${runConfig.reasoningEffort} | Concurrency: ${runConfig.concurrency}`);
  for (const [bid, m] of Object.entries(samplingMap)) {
    console.log(`  ${bid} (${m.mode}${m.seed ? `, seed=${m.seed}` : ''}): ${m.taskIds.join(', ')}`);
  }

  const completedKeys = new Set();
  for (const bid of runConfig.benchmarks) {
    for (const [k] of loadCompletedKeys(path.join(runConfig.outDir, 'results'), bid)) {
      completedKeys.add(`${bid}::${k}`);
    }
  }

  // Canary execution: run the first task of the first benchmark sequentially to catch wire/auth errors early
  const runFailures = [];
  if (allJobs.length > 0 && !flags['no-canary']) {
    const firstBench = allJobs[0].benchId;
    const firstTask = allJobs[0].taskId;
    const canaryJobs = allJobs.filter((j) => j.benchId === firstBench && j.taskId === firstTask);
    const restJobs = allJobs.filter((j) => !(j.benchId === firstBench && j.taskId === firstTask));
    console.log(`[CANARY] Verifying ${firstBench}/${firstTask} before full parallel scheduling...`);
    const cRes = await runConcurrentJobs({
      runConfig: { ...runConfig, concurrency: 1 },
      configFilePath,
      jobs: canaryJobs.map((j) => ({ ...j, taskId: j.taskId })),
      completedKeys,
    });
    runFailures.push(...(cRes.failures ?? []));
    if (restJobs.length > 0) {
      const rRes = await runConcurrentJobs({
        runConfig,
        configFilePath,
        jobs: restJobs,
        completedKeys,
      });
      runFailures.push(...(rRes.failures ?? []));
    }
  } else {
    const rRes = await runConcurrentJobs({ runConfig, configFilePath, jobs: allJobs, completedKeys });
    runFailures.push(...(rRes.failures ?? []));
  }
  if (runFailures.length > 0) {
    console.warn(`[WARN] ${runFailures.length} worker job(s) failed and were excluded from completed results; generating report anyway.`);
  }

  const resultsDir = path.join(runConfig.outDir, 'results');
  const billingSummary = materializeBilling(runConfig.outDir, { budget: runConfig.budget });
  const benchmarks = summarizeResultsDir({
    resultsDir,
    manifest,
    samplingMap,
    billingSummary,
    writePerBenchDir: resultsDir,
  });
  const out = generateReport({
    outDir: runConfig.outDir,
    benchmarks,
    runConfig,
    billingSummary,
    samplingMap,
  });
  console.log(`[DONE] Summary: ${out.summaryPath} | Report: ${out.reportPath}`);
}

function cmdReport(flags) {
  const manifest = loadCuratedManifest();

  if (flags['results-dir']) {
    const resultsDir = path.resolve(String(flags['results-dir']));
    const outDir = path.resolve(String(flags['out-dir'] ?? flags.out ?? path.join(path.dirname(resultsDir), 'report-out')));
    const ledgerPath = flags.ledger ? path.resolve(String(flags.ledger)) : null;
    const billingSummary = adaptLedgerToBillingSummary(ledgerPath, null);
    // Strict read-only mode on resultsDir: writePerBenchDir MUST remain null
    const benchmarks = summarizeResultsDir({
      resultsDir,
      manifest,
      billingSummary,
      writePerBenchDir: null,
    });
    const samplingMap = {};
    for (const [bid, summary] of Object.entries(benchmarks)) {
      const tids = [...new Set((summary.records ?? []).map((r) => String(r.taskId)))];
      samplingMap[bid] = { benchId: bid, mode: 'report', seed: null, taskIds: tids };
      summary.samplingMeta = samplingMap[bid];
    }
    const out = generateReport({
      outDir,
      benchmarks,
      runConfig: { profile: flags.profile ?? 'report', reasoningEffort: flags['reasoning-effort'] ?? 'n/a', concurrency: 'n/a', sampling: { mode: 'report' } },
      billingSummary,
      samplingMap,
      title: flags.title ?? '`dsh-compaction-weave` Benchmark Report',
    });
    console.log(`[DONE] Summary: ${out.summaryPath} | Report: ${out.reportPath}`);
    return;
  }

  const runDir = path.resolve(String(flags['run-dir'] ?? ''));
  if (!flags['run-dir']) {
    throw new Error('report requires either `--results-dir <dir> --out-dir <dir>` or `--run-dir <dir>`');
  }
  const outDir = path.resolve(String(flags['out-dir'] ?? flags.out ?? runDir));
  const isReadOnlyRunDir = outDir !== runDir;
  const cfgPath = path.join(runDir, 'resolved-config.json');
  const runConfig = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : null;
  const billingSummary = (!isReadOnlyRunDir && fs.existsSync(path.join(runDir, 'billing-events.jsonl')))
    ? materializeBilling(runDir, { budget: runConfig?.budget ?? null })
    : adaptLedgerToBillingSummary(
        flags.ledger ? path.resolve(String(flags.ledger)) : path.join(runDir, 'billing-summary.json'),
        fs.existsSync(path.join(runDir, 'billing-events.jsonl')) ? runDir : null,
      );
  const samplingMap = runConfig?.samplingMap ?? {};
  const resultsDir = path.join(runDir, 'results');
  const benchmarks = summarizeResultsDir({
    resultsDir,
    manifest,
    samplingMap,
    billingSummary,
    writePerBenchDir: isReadOnlyRunDir ? null : resultsDir,
  });
  const out = generateReport({
    outDir,
    benchmarks,
    runConfig,
    billingSummary,
    samplingMap,
    title: flags.title ?? '`dsh-compaction-weave` Benchmark Report',
  });
  console.log(`[DONE] Summary: ${out.summaryPath} | Report: ${out.reportPath}`);
}

function cmdReplay(flags) {
  const resultsDir = path.resolve(String(flags.from ?? ''));
  if (!flags.from) {
    throw new Error('replay requires --from <resultsDir>');
  }
  const outDir = flags.out ? path.resolve(String(flags.out)) : path.join(path.dirname(resultsDir), 'replay-report');
  const ledgerPath = flags.ledger ? path.resolve(String(flags.ledger)) : null;
  const manifest = loadCuratedManifest();
  const billingSummary = adaptLedgerToBillingSummary(ledgerPath, path.dirname(resultsDir));

  // Build explicit samplingMap from replayed records so report header stays complete
  const benchmarks = summarizeResultsDir({
    resultsDir,
    manifest,
    billingSummary,
  });
  const samplingMap = {};
  for (const [bid, summary] of Object.entries(benchmarks)) {
    const tids = [...new Set((summary.records ?? []).map((r) => String(r.taskId)))];
    samplingMap[bid] = { benchId: bid, mode: 'replay', seed: null, taskIds: tids };
    summary.samplingMeta = samplingMap[bid];
  }

  const out = generateReport({
    outDir,
    benchmarks,
    runConfig: { profile: flags.profile ?? 'replay', reasoningEffort: flags['reasoning-effort'] ?? 'n/a', concurrency: 'n/a', sampling: { mode: 'replay' } },
    billingSummary,
    samplingMap,
    title: flags.title ?? '`dsh-compaction-weave` Metrics v2 Replay Report',
  });
  console.log(`[REPLAY OK] Summary: ${out.summaryPath} | Report: ${out.reportPath}`);
}

async function main() {
  const { command, flags } = parseCli();
  if (command === 'help' || flags.help || flags.h) {
    printHelp();
    return;
  }
  if (command === 'prepare') {
    const res = await prepareDatasets({
      benchmarks: flags.benchmarks ?? null,
      cacheDir: flags['cache-dir'] ?? path.join(BENCHMARKS_ROOT, '.cache'),
      listOnly: Boolean(flags.list),
      pullDocker: Boolean(flags['pull-docker']),
      maxRows: flags['max-rows'] ? Number(flags['max-rows']) : 500,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (command === 'run') {
    await cmdRun(flags);
    return;
  }
  if (command === 'report') {
    cmdReport(flags);
    return;
  }
  if (command === 'replay') {
    cmdReplay(flags);
    return;
  }
  throw new Error(`Unknown command "${command}". Run with --help for usage.`);
}

main().catch((err) => {
  console.error(`[FATAL] ${err?.stack ?? err?.message ?? err}`);
  process.exit(1);
});
