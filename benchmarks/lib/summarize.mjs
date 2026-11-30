import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from './file-lock.mjs';
import { classifyFloorBenchmark, computePairedArmMetrics, extractPartialCredit } from './metrics.mjs';

export function normalizeModelSlug(rec) {
  return String(rec.modelId ?? rec.model ?? 'default');
}

export function loadDedupRecords(jsonlPath) {
  if (!fs.existsSync(jsonlPath)) return [];
  const byKey = new Map();
  for (const line of fs.readFileSync(jsonlPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      const modelKey = normalizeModelSlug(obj);
      const k = `${obj.taskId}::${modelKey}::${obj.arm}`;
      const prev = byKey.get(k);
      if (!prev || obj.status === 'completed' || prev.status !== 'completed') {
        byKey.set(k, { ...obj, modelId: modelKey });
      }
    } catch {}
  }
  return [...byKey.values()];
}

function fixOpenLoopWireSkew(records) {
  for (const r of records) {
    if (
      r.compactionTriggered &&
      Array.isArray(r.compactionSnapshots) &&
      r.compactionSnapshots.length > 0 &&
      r.wireAfterCompactionInput !== null &&
      r.wireAfterCompactionInput !== undefined &&
      r.wireAfterCompactionInput < r.compactionSnapshots[0].afterMeasure * 0.55
    ) {
      const s2Snap = r.compactionSnapshots.find((s) => !s.stage1Only && s.afterMeasure > 0);
      const snap = s2Snap ?? r.compactionSnapshots[0];
      if (snap && snap.beforeMeasure > 0 && snap.afterMeasure > 0) {
        r.rawWireAfterCompactionInput = r.wireAfterCompactionInput;
        r.wireBeforeInput = snap.beforeMeasure;
        r.wireAfterCompactionInput = snap.afterMeasure;
        r.compressionRatio = Math.round((snap.beforeMeasure / snap.afterMeasure) * 1000) / 1000;
        r.effectiveCompressionPct = Math.round(((snap.beforeMeasure - snap.afterMeasure) / snap.beforeMeasure) * 10000) / 100;
        r.compressionRatioSource = s2Snap ? 'stage2-snapshot' : 'stage1-snapshot';
      }
    }
  }
}

/**
 * Summarize a single benchmark's `.jsonl` records using Metrics v2 (strictly paired macro ratios,
 * attempted accuracy/retention, 2x2 flip / continuous 4-bucket, partial credit, and floor classification).
 */
export function summarizeBenchmarkRecords(
  benchId,
  rawRecords,
  { name = benchId, samplingMeta = null, billingBench = null, tauMetricsOverride = null } = {},
) {
  const records = rawRecords.map((r) => {
    const cloned = { ...r, modelId: normalizeModelSlug(r) };
    // Never keep legacy per-task `relativeRetentionPct` — rename for strict hygiene
    if ('relativeRetentionPct' in cloned) {
      if (cloned.relativeRetentionPct !== null && cloned.legacyPerTaskRetentionPct === undefined) {
        cloned.legacyPerTaskRetentionPct = cloned.relativeRetentionPct;
      }
      delete cloned.relativeRetentionPct;
    }
    const pc = extractPartialCredit(cloned);
    if (pc && !cloned.partialCredit) cloned.partialCredit = pc;
    return cloned;
  });

  fixOpenLoopWireSkew(records);

  const modelIds = [...new Set(records.map((r) => r.modelId))];
  const byModel = {};

  for (const modelId of modelIds) {
    const modelRecs = records.filter((r) => r.modelId === modelId);
    const baselineByTask = new Map();
    for (const r of modelRecs) {
      if (r.arm === 'uncompressed' && r.status === 'completed') baselineByTask.set(r.taskId, r);
    }
    for (const r of modelRecs) {
      const base = baselineByTask.get(r.taskId);
      if (base && r.status === 'completed' && base.totalSteps > 0) {
        r.stepsDeltaPct = Math.round(((r.totalSteps - base.totalSteps) / base.totalSteps) * 1000) / 10;
      }
    }

    const armNames = [...new Set(modelRecs.map((r) => r.arm))];
    // Sort canonical arm order first: uncompressed, dsh-basic, weave*, rest
    const rankArm = (a) => (a === 'uncompressed' ? 0 : a === 'dsh-basic' ? 1 : a === 'weave' ? 2 : a.startsWith('weave') ? 3 : 4);
    armNames.sort((a, b) => rankArm(a) - rankArm(b) || a.localeCompare(b));

    const arms = {};
    for (const armName of armNames) {
      const armRecs = modelRecs.filter((r) => r.arm === armName);
      const completed = armRecs.filter((r) => r.status === 'completed');
      const triggered = completed.filter((r) => r.compactionTriggered);

      const agg = (arr, paired) => {
        if (!arr.length) return null;
        const avg = (fn) => {
          const vals = arr.map(fn).filter((v) => typeof v === 'number' && Number.isFinite(v));
          return vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100 : null;
        };
        const sum = (fn) => arr.reduce((a, r) => a + (Number(fn(r)) || 0), 0);
        const totIn = sum((r) => r.totalInputTokens);
        const totCached = sum((r) => r.totalCachedInputTokens);
        const usdVals = armRecs.map((r) => r.usd ?? r.magpieUsd).filter((v) => typeof v === 'number' && Number.isFinite(v));
        const completedUsdVals = arr.map((r) => r.usd ?? r.magpieUsd).filter((v) => typeof v === 'number' && Number.isFinite(v));

        return {
          count: arr.length,
          passedSum: sum((r) => r.passed),
          totalSum: sum((r) => r.total),
          completedAccuracyPct: paired.completedAccuracyPct,
          attemptedAccuracyPct: paired.attemptedAccuracyPct,
          attemptedRetentionPct: paired.attemptedRetentionPct,
          attemptedDeltaPp: paired.attemptedDeltaPp,
          completionRatePct: paired.completionRatePct,
          pairedCount: paired.pairedCount,
          pairedBaseAcc: paired.pairedBaseAcc,
          pairedArmAcc: paired.pairedArmAcc,
          deltaPp: paired.deltaPp,
          macroRetentionPct: paired.macroRetentionPct,
          lowBaseFlag: paired.lowBaseFlag,
          isFloorPaired: paired.isFloorPaired,
          scoringMode: paired.scoringMode,
          pairedFlip: paired.pairedFlip,
          baselineSolvedFidelityPct: paired.baselineSolvedFidelityPct,
          partialCreditAvgPct: paired.partialCreditAvgPct,
          _raw: paired._raw,
          avgWireBeforeInput: avg((r) => r.wireBeforeInput),
          avgWireAfterCompactionInput: avg((r) => r.wireAfterCompactionInput),
          avgEffectiveCompressionPct: avg((r) => r.effectiveCompressionPct),
          avgCompressionRatio: avg((r) => r.compressionRatio),
          compactionCountSum: sum((r) => r.compactionCount),
          stage1OnlyCountSum: sum((r) => r.stage1OnlyCount),
          stage2SummaryCountSum: sum((r) => r.stage2SummaryCount),
          avgStage1WallMs: avg((r) => r.stage1WallMs),
          avgStage2WallMs: avg((r) => r.stage2WallMs),
          avgTotalCompactionWallMs: avg((r) => r.totalCompactionWallMs),
          avgEndToEndWallMs: avg((r) => r.endToEndWallMs),
          avgCompactionSelfPct: avg((r) => r.compactionSelfPct),
          avgR1Pct: avg((r) => r.R1Pct),
          avgR2ToR6SteadyPct: avg((r) => r.R2ToR6SteadyPct),
          totalInputTokens: totIn,
          totalCachedInputTokens: totCached,
          overallCacheHitPct: totIn > 0 ? Math.round((totCached / totIn) * 10000) / 100 : null,
          totalOutputTokens: sum((r) => r.totalOutputTokens),
          avgPeakMeterTokens: avg((r) => r.peakMeterTokens),
          avgPeakWireInputTokens: avg((r) => r.peakWireInputTokens),
          usd: completedUsdVals.length ? Math.round(completedUsdVals.reduce((a, b) => a + b, 0) * 1e7) / 1e7 : null,
          allAttemptedUsd: usdVals.length ? Math.round(usdVals.reduce((a, b) => a + b, 0) * 1e7) / 1e7 : null,
          avgSteps: avg((r) => r.totalSteps),
          avgStepsDeltaPct: avg((r) => r.stepsDeltaPct),
          historyListCalls: sum((r) => r.historyToolsCalled?.history_list ?? 0),
          historySearchCalls: sum((r) => r.historyToolsCalled?.history_search ?? 0),
          historyReadCalls: sum((r) => r.historyToolsCalled?.history_read ?? 0),
          historyHits: sum((r) => r.historyToolsCalled?.hits ?? 0),
          auditRejectCountSum: sum((r) => r.auditRejectCount),
          auditRetryCountSum: sum((r) => r.auditRetryCount),
          protocolErrorCountSum: sum((r) => r.protocolErrorCount),
        };
      };

      const pairedAll = computePairedArmMetrics(modelRecs, armName, { triggeredOnly: false });
      const pairedTrig = computePairedArmMetrics(modelRecs, armName, { triggeredOnly: true });
      const tauMetrics = tauMetricsOverride?.[modelId]?.[armName] ?? (benchId === 'B10' ? computeTauMetrics(armRecs) : undefined);

      arms[armName] = {
        attemptedCount: pairedAll.attemptedCount,
        completedCount: pairedAll.completedCount,
        incompleteCount: pairedAll.incompleteCount,
        completionRatePct: pairedAll.completionRatePct,
        triggeredCount: triggered.length,
        completedAccuracyPct: pairedAll.completedAccuracyPct,
        attemptedAccuracyPct: pairedAll.attemptedAccuracyPct,
        attemptedRetentionPct: pairedAll.attemptedRetentionPct,
        nonCompletedStatuses: armRecs.filter((r) => r.status !== 'completed').map((r) => ({ taskId: r.taskId, status: r.status, errorCode: r.errorCode })),
        allSamples: agg(completed, pairedAll),
        compactionTriggeredOnly: agg(triggered, pairedTrig),
        ...(tauMetrics ? { tauMetrics } : {}),
      };
    }

    const baseCompleted = modelRecs.filter((r) => r.arm === 'uncompressed' && r.status === 'completed');
    const display = modelRecs.find((r) => r.modelDisplay)?.modelDisplay ?? modelId;
    byModel[modelId] = {
      modelId,
      modelDisplay: display,
      floorClassification: classifyFloorBenchmark(baseCompleted),
      arms,
    };
  }

  return {
    benchId,
    name,
    generatedAt: new Date().toISOString(),
    samplingMeta,
    billing: billingBench,
    byModel,
    records,
  };
}

function computeTauMetrics(armRecs) {
  const completed = armRecs.filter((r) => r.status === 'completed');
  const byBase = new Map();
  for (const r of completed) {
    const b = String(r.taskId).replace(/_t[12]$/, '');
    if (!byBase.has(b)) byBase.set(b, []);
    byBase.get(b).push(r);
  }
  const pass1 = completed.length ? Math.round((completed.filter((r) => r.passed === 1).length / completed.length) * 1000) / 10 : null;
  const pairs = [...byBase.values()].filter((arr) => arr.length === 2);
  const pass2 = pairs.length ? Math.round((pairs.filter((arr) => arr.every((r) => r.passed === 1)).length / pairs.length) * 1000) / 10 : null;
  const flips = completed.filter((r) => r.details?.policyFlip).length;
  return {
    pass1Pct: pass1,
    pass2Pct: pass2,
    policyFlips: flips,
    policyZeroFlipPct: completed.length ? Math.round(((completed.length - flips) / completed.length) * 1000) / 10 : null,
  };
}

export function summarizeResultsDir({
  resultsDir,
  manifest = null,
  samplingMap = {},
  billingSummary = null,
  writePerBenchDir = null,
}) {
  if (!fs.existsSync(resultsDir)) {
    throw new Error(`Results directory not found: ${resultsDir}`);
  }
  const files = fs.readdirSync(resultsDir).filter((f) => f.endsWith('.jsonl') && !/-pre/i.test(f));
  const order = ['P0', 'B01', 'B02', 'B03', 'B04', 'B05', 'B06', 'B07', 'B08', 'B09', 'B10', 'B11'];
  const benchIds = files
    .map((f) => f.replace(/\.jsonl$/, ''))
    .sort((a, b) => {
      const ia = order.indexOf(a);
      const ib = order.indexOf(b);
      if (ia >= 0 && ib >= 0) return ia - ib;
      if (ia >= 0) return -1;
      if (ib >= 0) return 1;
      return a.localeCompare(b);
    });

  const summaries = {};
  if (writePerBenchDir) {
    fs.mkdirSync(writePerBenchDir, { recursive: true });
  }
  for (const bid of benchIds) {
    const recs = loadDedupRecords(path.join(resultsDir, `${bid}.jsonl`));
    if (!recs.length) continue;
    const summary = summarizeBenchmarkRecords(bid, recs, {
      name: manifest?.benchmarks?.[bid]?.name ?? bid,
      samplingMeta: samplingMap[bid] ?? { benchId: bid, taskIds: [...new Set(recs.map((r) => r.taskId))] },
      billingBench: billingSummary?.totals?.byBench?.[bid] ?? null,
    });
    summaries[bid] = summary;
    if (writePerBenchDir) {
      atomicWriteFileSync(path.join(writePerBenchDir, `${bid}-summary.json`), JSON.stringify(summary, null, 2) + '\n');
    }
  }
  return summaries;
}
