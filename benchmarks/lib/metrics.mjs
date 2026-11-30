const round2 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const round6 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 1e6) / 1000000);
const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);

export const ASSERT_EPS = 1e-6;

/**
 * Extract partial-credit subtest progress (`{ passed, total, pct }`) from a record when available.
 */
export function extractPartialCredit(rec) {
  if (!rec || typeof rec !== 'object') return null;
  if (rec.partialCredit && typeof rec.partialCredit.pct === 'number' && Number.isFinite(rec.partialCredit.pct)) {
    return rec.partialCredit;
  }
  const d = rec.details;
  if (!d || typeof d !== 'object') return null;
  if (typeof d.f2pMatched === 'number' && typeof d.f2pTotal === 'number' && d.f2pTotal > 0) {
    return { passed: d.f2pMatched, total: d.f2pTotal, pct: round2((d.f2pMatched / d.f2pTotal) * 100) };
  }
  if (typeof d.f2pPassed === 'number' && typeof d.f2pTotal === 'number' && d.f2pTotal > 0) {
    return { passed: d.f2pPassed, total: d.f2pTotal, pct: round2((d.f2pPassed / d.f2pTotal) * 100) };
  }
  if (typeof d.sgcPassCount === 'number' && typeof d.sgcTotal === 'number' && d.sgcTotal > 0) {
    return { passed: d.sgcPassCount, total: d.sgcTotal, pct: round2((d.sgcPassCount / d.sgcTotal) * 100) };
  }
  if (typeof d.verifierTail === 'string') {
    const passed = Number(/(\d+)\s+passed\b/i.exec(d.verifierTail)?.[1] ?? 0);
    const failed = Number(/(\d+)\s+failed\b/i.exec(d.verifierTail)?.[1] ?? 0);
    const errors = Number(/(\d+)\s+error(?:s)?\b/i.exec(d.verifierTail)?.[1] ?? 0);
    const total = passed + failed + errors;
    if (total > 0) return { passed, total, pct: round2((passed / total) * 100) };
  }
  return null;
}

/**
 * Compute paired macro-retention, completed/attempted accuracy, attempted retention,
 * 2x2 flip / continuous 4-bucket distribution, baseline-solved fidelity, and partial credit.
 */
export function computePairedArmMetrics(modelRecs, armName, { triggeredOnly = false } = {}) {
  const recs = Array.isArray(modelRecs) ? modelRecs : [];
  const baseCompletedByTask = new Map();
  const baseAttemptedByTask = new Map();
  for (const r of recs) {
    if (r.arm === 'uncompressed') {
      baseAttemptedByTask.set(r.taskId, r);
      if (r.status === 'completed') baseCompletedByTask.set(r.taskId, r);
    }
  }

  const armRecs = recs.filter((r) => r.arm === armName);
  const completedAll = armRecs.filter((r) => r.status === 'completed');
  const sliceRecs = triggeredOnly ? completedAll.filter((r) => r.compactionTriggered) : completedAll;

  const completedAccuracyPct = sliceRecs.length
    ? round6(mean(sliceRecs.map((r) => Number(r.accuracyPct ?? 0))))
    : null;

  const attemptedCount = armRecs.length;
  const completedCount = completedAll.length;
  const incompleteCount = attemptedCount - completedCount;
  const completionRatePct = attemptedCount > 0 ? round2((completedCount / attemptedCount) * 100) : null;

  const attemptedAccuracyPct = attemptedCount > 0
    ? round6(mean(armRecs.map((r) => (r.status === 'completed' ? Number(r.accuracyPct ?? 0) : 0))))
    : null;

  // Attempted paired retention (every attempted task weighted equally; incomplete = 0)
  const attemptedPaired = [];
  for (const r of armRecs) {
    const base = baseAttemptedByTask.get(r.taskId);
    if (base) attemptedPaired.push({ base, arm: r });
  }
  const attBaseRaw = attemptedPaired.length
    ? mean(attemptedPaired.map((p) => (p.base.status === 'completed' ? Number(p.base.accuracyPct ?? 0) : 0)))
    : null;
  const attArmRaw = attemptedPaired.length
    ? mean(attemptedPaired.map((p) => (p.arm.status === 'completed' ? Number(p.arm.accuracyPct ?? 0) : 0)))
    : null;
  const attemptedDeltaPp = attemptedPaired.length ? round2(attArmRaw - attBaseRaw) : null;
  const attemptedRetentionPct = attemptedPaired.length && attBaseRaw > 0
    ? round6((attArmRaw / attBaseRaw) * 100)
    : null;

  // Completed paired intersection
  const pairedTasks = [];
  for (const r of sliceRecs) {
    const base = baseCompletedByTask.get(r.taskId);
    if (base) pairedTasks.push({ taskId: r.taskId, base, arm: r });
  }

  const pairedCount = pairedTasks.length;
  const pairedBaseAccRaw = pairedCount > 0 ? mean(pairedTasks.map((p) => Number(p.base.accuracyPct ?? 0))) : null;
  const pairedArmAccRaw = pairedCount > 0 ? mean(pairedTasks.map((p) => Number(p.arm.accuracyPct ?? 0))) : null;
  const pairedBaseAcc = round2(pairedBaseAccRaw);
  const pairedArmAcc = round2(pairedArmAccRaw);
  const deltaPp = pairedCount > 0 ? round2(pairedArmAccRaw - pairedBaseAccRaw) : null;

  let macroRetentionPct = null;
  if (pairedCount > 0 && pairedBaseAccRaw > 0) {
    macroRetentionPct = round6((pairedArmAccRaw / pairedBaseAccRaw) * 100);
  }

  const lowBaseFlag = pairedCount > 0 && pairedBaseAccRaw > 0 && pairedBaseAccRaw < 15;
  const isFloorPaired = pairedCount > 0 && pairedBaseAccRaw === 0;

  let scoringMode = 'continuous';
  let pairedFlip = null;
  let baselineSolvedFidelityPct = null;

  if (pairedCount > 0) {
    const isBinary = pairedTasks.every(
      ({ base, arm }) =>
        (base.total ?? 1) === 1 &&
        (arm.total ?? 1) === 1 &&
        (base.accuracyPct === 0 || base.accuracyPct === 100) &&
        (arm.accuracyPct === 0 || arm.accuracyPct === 100),
    );
    if (isBinary) {
      scoringMode = 'binary';
      let keep = 0;
      let regress = 0;
      let rescue = 0;
      let floor = 0;
      for (const { base, arm } of pairedTasks) {
        const bOk = Number(base.accuracyPct) === 100;
        const aOk = Number(arm.accuracyPct) === 100;
        if (bOk && aOk) keep += 1;
        else if (bOk && !aOk) regress += 1;
        else if (!bOk && aOk) rescue += 1;
        else floor += 1;
      }
      const denom = keep + regress;
      baselineSolvedFidelityPct = denom > 0 ? round2((keep / denom) * 100) : null;
      pairedFlip = { keep, regress, rescue, floor, baselineSolvedDenom: denom };
    } else {
      scoringMode = 'continuous';
      let improved = 0;
      let degraded = 0;
      let tied = 0;
      let zeroBase = 0;
      let zeroBaseTotal = 0;
      for (const { base, arm } of pairedTasks) {
        const b = Number(base.accuracyPct ?? 0);
        const a = Number(arm.accuracyPct ?? 0);
        if (b === 0) zeroBaseTotal += 1;
        if (a > b + ASSERT_EPS) improved += 1;
        else if (a < b - ASSERT_EPS) degraded += 1;
        else if (b === 0 && a === 0) zeroBase += 1;
        else tied += 1;
      }
      pairedFlip = { improved, tied, degraded, zeroBase, zeroBaseTotal };
    }
  }

  const pcVals = sliceRecs.map((r) => extractPartialCredit(r)?.pct).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const partialCreditAvgPct = pcVals.length ? round2(mean(pcVals)) : null;

  return {
    armName,
    triggeredOnly,
    sliceCount: sliceRecs.length,
    attemptedCount,
    completedCount,
    incompleteCount,
    completionRatePct,
    completedAccuracyPct,
    attemptedAccuracyPct,
    attemptedRetentionPct,
    attemptedDeltaPp,
    pairedCount,
    pairedBaseAcc,
    pairedArmAcc,
    deltaPp,
    macroRetentionPct,
    lowBaseFlag,
    isFloorPaired,
    scoringMode,
    pairedFlip,
    baselineSolvedFidelityPct,
    partialCreditAvgPct,
    _raw: { pairedBaseAccRaw, pairedArmAccRaw, attBaseRaw, attArmRaw },
  };
}

export function classifyFloorBenchmark(uncompressedCompletedRecs) {
  const recs = Array.isArray(uncompressedCompletedRecs) ? uncompressedCompletedRecs.filter((r) => r.status === 'completed') : [];
  if (recs.length === 0) {
    return { isFloorBench: false, band: 'empty', baseAccPct: null, count: 0 };
  }
  const baseAccPct = round2(mean(recs.map((r) => Number(r.accuracyPct ?? 0))));
  if (baseAccPct === 0) {
    return { isFloorBench: true, band: 'floor', baseAccPct: 0, count: recs.length };
  }
  if (baseAccPct < 15) {
    return { isFloorBench: false, band: 'low-base', baseAccPct, count: recs.length };
  }
  return { isFloorBench: false, band: 'signal', baseAccPct, count: recs.length };
}

/**
 * Mandatory pre-report assertions (1e-6 floating-point tolerance):
 * 1) pairedBaseAcc === 0 -> macroRetentionPct === null
 * 2) pairedBaseAcc > 0 && |pairedArmAcc - pairedBaseAcc| < 1e-6 -> |macroRetentionPct - 100| < 1e-6
 * 3) pairedBaseAcc > 0 && pairedArmAcc > pairedBaseAcc + 1e-6 -> macroRetentionPct > 100
 */
export function assertMacroRetentionInvariants(entries) {
  const list = Array.isArray(entries) ? entries : [];
  for (const entry of list) {
    const label = entry?.label ?? 'unknown';
    const pairedCount = entry?.pairedCount ?? 0;
    if (pairedCount <= 0) continue;
    const baseRaw = entry?.pairedBaseAccRaw ?? entry?._raw?.pairedBaseAccRaw;
    const armRaw = entry?.pairedArmAccRaw ?? entry?._raw?.pairedArmAccRaw;
    const macro = entry?.macroRetentionPct;
    if (typeof baseRaw !== 'number' || typeof armRaw !== 'number') {
      throw new Error(`ASSERTION_FAILED [${label}]: missing raw paired accuracies`);
    }
    if (baseRaw === 0 && macro !== null) {
      throw new Error(`ASSERTION_FAILED [${label}]: pairedBaseAcc === 0 must yield macroRetentionPct === null, got ${macro}`);
    }
    if (baseRaw > 0 && Math.abs(armRaw - baseRaw) < ASSERT_EPS) {
      if (typeof macro !== 'number' || Math.abs(macro - 100) >= ASSERT_EPS) {
        throw new Error(`ASSERTION_FAILED [${label}]: |pairedArmAcc - pairedBaseAcc| < 1e-6 must yield |macroRetentionPct - 100| < 1e-6, got ${macro}`);
      }
    }
    if (baseRaw > 0 && armRaw > baseRaw + ASSERT_EPS) {
      if (typeof macro !== 'number' || !(macro > 100)) {
        throw new Error(`ASSERTION_FAILED [${label}]: pairedArmAcc (${armRaw}) > pairedBaseAcc (${baseRaw}) must yield macroRetentionPct > 100, got ${macro}`);
      }
    }
  }
  return list.length;
}
