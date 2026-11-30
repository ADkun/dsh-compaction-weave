import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, withFileLock } from './file-lock.mjs';

export function billingEventsPath(runDir) {
  return path.join(runDir, 'billing-events.jsonl');
}

export function billingSummaryPath(runDir) {
  return path.join(runDir, 'billing-summary.json');
}

/**
 * Append a single API call telemetry/cost event safely under multi-process concurrency.
 */
export function recordBillingEvent(runDir, event) {
  const p = billingEventsPath(runDir);
  const line = JSON.stringify({
    ...event,
    timestamp: event.timestamp ?? new Date().toISOString(),
  }) + '\n';
  withFileLock(p, () => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.appendFileSync(p, line, 'utf8');
  });
}

/**
 * Read all append-only billing events without mutating anything.
 */
export function readBillingEvents(runDir) {
  const p = billingEventsPath(runDir);
  if (!fs.existsSync(p)) return [];
  const events = [];
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch {}
  }
  return events;
}

/**
 * Compute aggregate token & optional USD totals from `events`.
 */
export function aggregateBillingEvents(events) {
  let priced = false;
  let globalUsd = 0;
  const byModel = {};
  const byBench = {};

  const ensureModel = (id) => {
    if (!byModel[id]) {
      byModel[id] = {
        usd: null,
        requests: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
      };
    }
    return byModel[id];
  };

  for (const ev of events) {
    const mId = String(ev.modelId ?? ev.model ?? 'unknown');
    const bId = String(ev.benchId ?? 'UNKNOWN');
    const m = ensureModel(mId);
    m.requests += 1;
    m.inputTokens += Number(ev.inputTokens ?? 0);
    m.cachedInputTokens += Number(ev.cachedInputTokens ?? 0);
    m.cacheWriteTokens += Number(ev.cacheWriteTokens ?? 0);
    m.outputTokens += Number(ev.outputTokens ?? 0);

    if (!byBench[bId]) {
      byBench[bId] = { usd: null, requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, byModel: {} };
    }
    const bb = byBench[bId];
    bb.requests += 1;
    bb.inputTokens += Number(ev.inputTokens ?? 0);
    bb.cachedInputTokens += Number(ev.cachedInputTokens ?? 0);
    bb.outputTokens += Number(ev.outputTokens ?? 0);
    if (!bb.byModel[mId]) bb.byModel[mId] = { usd: null, requests: 0 };
    bb.byModel[mId].requests += 1;

    if (typeof ev.usd === 'number' && Number.isFinite(ev.usd)) {
      priced = true;
      globalUsd += ev.usd;
      m.usd = (m.usd ?? 0) + ev.usd;
      bb.usd = (bb.usd ?? 0) + ev.usd;
      bb.byModel[mId].usd = (bb.byModel[mId].usd ?? 0) + ev.usd;
    }
  }

  const r7 = (v) => (v === null ? null : Math.round(v * 1e7) / 1e7);
  for (const m of Object.values(byModel)) m.usd = r7(m.usd);
  for (const bb of Object.values(byBench)) {
    bb.usd = r7(bb.usd);
    for (const bm of Object.values(bb.byModel)) bm.usd = r7(bm.usd);
  }

  return {
    priced,
    globalUsd: priced ? r7(globalUsd) : null,
    totalRequests: events.length,
    byModel,
    byBench,
  };
}

/**
 * Materialize `billing-events.jsonl` -> `billing-summary.json` atomically.
 */
export function materializeBilling(runDir, { budget = null, benchStatus = {} } = {}) {
  const events = readBillingEvents(runDir);
  const totals = aggregateBillingEvents(events);
  const summary = {
    version: 1,
    updatedAt: new Date().toISOString(),
    budget,
    benchStatus,
    totals,
  };
  atomicWriteFileSync(billingSummaryPath(runDir), JSON.stringify(summary, null, 2) + '\n');
  return summary;
}

/**
 * Enforce soft warning (90%) and hard stop (97.5%) when both budget & USD pricing are configured.
 */
export function assertBudgetAvailable(runDir, budget) {
  if (!budget || typeof budget.totalUsd !== 'number') return { skipped: true };
  const events = readBillingEvents(runDir);
  const totals = aggregateBillingEvents(events);
  if (!totals.priced || totals.globalUsd === null) return { skipped: true };
  const softUsd = budget.softUsd ?? budget.totalUsd * (budget.softRatio ?? 0.9);
  const hardUsd = budget.hardUsd ?? budget.totalUsd * (budget.hardRatio ?? 0.975);
  if (totals.globalUsd >= hardUsd) {
    const err = new Error(`BUDGET_HARD_STOP: spent $${totals.globalUsd.toFixed(4)} >= hard stop $${hardUsd.toFixed(2)} (limit $${budget.totalUsd.toFixed(2)})`);
    err.code = 'BUDGET_HARD_STOP';
    throw err;
  }
  if (totals.globalUsd >= softUsd) {
    console.warn(`[BUDGET SOFT WARNING] spent $${totals.globalUsd.toFixed(4)} >= $${softUsd.toFixed(2)} (hard stop $${hardUsd.toFixed(2)})`);
  }
  return { globalUsd: totals.globalUsd, hardUsd, remainingUsd: Math.max(0, hardUsd - totals.globalUsd) };
}
