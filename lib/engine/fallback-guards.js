// Emergency guards, idle resume tiers, session-memory validation, constraint audit,
// and automatic pressure/overflow compaction loop extracted from WeaveCompactionEngine.
// Every exported function takes `engine` as its first argument and NEVER imports `../engine.js`.

import { randomUUID } from 'node:crypto';
import { DEFAULT_CONFIG, resolveEffectivePreserveUserTokens, resolveMaxSingleQuoteTokens, resolvePreserveQuoteByteLimits } from '../config.js';
import { redactCredentials } from '../redact.js';
import { clearResumableCompaction, readResumableCompaction } from '../state.js';
import {
  buildSummarizationInput,
  collectArchivedFiles,
  collectChildArchiveIds,
  findOpenTurnSurfaceStartIndex,
  inspectCompactionEntryState,
  selectCompactableRange,
  selectSessionMemory,
  systemHead,
  validateSurfaceRegion,
} from '../region.js';
import { spanEntries } from '../history.js';
import { commitObservationMask, planObservationMask } from '../observation-mask.js';
import { commitMicrocompact, estimateStage1Sweep, planMicrocompact, resolveStage1Watermarks } from '../microcompact.js';
import { planSnip, commitSnip } from '../snip.js';
import { selectContextCollapseSpan, shouldSkipFullIdleSummaryAfterCollapse } from '../context-collapse.js';
import { estimateDynamicCheckpointComponents, estimateOpenTurnCheckpointMargin, selectCachePreservingRange } from '../cache-policy.js';
import { idleResumeDue } from '../idle-compaction.js';
import {
  continuationEligible,
  hasContinuation,
  planContinuationMemory,
  residentConstraints,
  selectContinuationRange,
} from '../continuation.js';
import { clearPendingContinuation, readPendingContinuation } from '../continuation-pending.js';
import {
  collectProgressFacts,
  isExternalScriptCheckpoint,
  progressSourceRefs,
  validateProgressFacts,
} from '../progress-facts.js';
import { collectWorkReport, scopeWorkReport, workReportRef } from '../work-report.js';
import {
  deduplicateNotes,
  memoryDecisionsForSource,
  memoryRequirements,
  memorySourceRefs,
  retiredMemoryPresent,
} from '../memory-policy.js';
import { preservedForSource } from '../region.js';
import { isExternalFoldEvent } from '../foreign-fold.js';
import { noteDiagnosticMeasurement } from '../failure-diagnostics.js';
import { withReferencePolicy } from '../source-provenance.js';
import { traceStagePoint } from '../stage-trace.js';
import {
  AUDIT_KERNEL_VERSION,
  LIFECYCLE_RULES_VERSION,
  buildValidatedReuseKey,
  computeDeferralIdentity,
  computeSourceIdentityHash,
  evaluateCheckpointAuditGate,
  precheckRequiredCheckpointFloor,
  splitAuditFindings,
} from '../checkpoint-compile.js';
import { approxTokens } from '../meter.js';
import {
  detectCheckpointFormat,
  materializeUserMessageSection,
  validateCheckpointCoverage,
  validateSummaryStructure,
  validateUserMessageSection,
} from '../validate.js';
import { auditInstructionProvenance, summarizeProvenanceFailures } from '../audit.js';
import { auditMemorySelection, collectReferenceMessages } from '../constraint-scope.js';
import {
  MAX_AUDIT_FALLBACK_CONFLICTS,
  buildAuditFallbackPayloadDetailed,
  classifyBlockingAuditLost,
  diagnoseHeuristicFallbackVerdict,
} from '../audit-fallback.js';
import {
  activeTransactions,
  COMPACT_CHECKPOINT_KIND,
  canonicalMessageBytes,
  combineBatchResults,
  estimateBulkChunkCount,
  isAbortError,
  nextCompactionId,
  resolveBulkFoldThreshold,
  resolveParallelContinuation,
} from './shared.js';
import { resolveEffectiveCapacityMeasurement } from './routing-budget.js';

function effectiveView(engine, session, raw, agent = null) {
  if (!raw) return raw;
  return resolveEffectiveCapacityMeasurement(engine, session, raw, agent).effectiveMeasurement ?? raw;
}

function openTurnRangeOptions(measurement, spec, targetTokens) {
  return {
    protectOpenTurn: true,
    currentTotalTokens: measurement?.totalTokens,
    targetTokens,
    minimumReductionRatio: spec?.policy?.minimumReductionRatio,
    estimatedCheckpointMargin: estimateOpenTurnCheckpointMargin(spec?.policy, spec),
  };
}

function isSessionLockBusy(engine, session) {
  const transactionKey = `${engine.sessionState.root}:${JSON.stringify(session.id)}`;
  return {
    transactionKey,
    busy: Boolean(
      engine._busy.has(session) ||
        activeTransactions.has(transactionKey) ||
        engine.progressTracker?.hasActiveRun?.(session.id),
    ),
  };
}

/**
 * Last-resort zero-LLM emergency Snip rescue invoked ONLY at the hard budget
 * wall, pressure-wall failure (>= 95% budget), or context-overflow (413).
 * @param {object} engine
 * @param {object} agent
 * @param {object} spec
 * @param {AbortSignal|undefined} signal
 * @param {string} [reason='budget-wall']
 */
export async function emergencySnip(engine, agent, spec, signal, reason = 'budget-wall') {
  if (engine._disposed) return null;
  const session = agent?.session;
  if (!session || signal?.aborted || isSessionLockBusy(engine, session).busy) return null;
  const policy = spec?.policy ?? engine._resolvePolicy(agent);
  if (
    (policy.snipEnabled ?? DEFAULT_CONFIG.snipEnabled) === false ||
    !policy.archiveEnabled ||
    !engine.historyToolsAvailable
  ) {
    return null;
  }
  if (engine._recoveryBlocked.has(engine._keyOf(session))) return null;
  const entryState = inspectCompactionEntryState(session);
  if (entryState.openTurn === null) return null;
  if (
    entryState.unmatchedCompactionStart !== null &&
    (entryState.latestEndSeedSeq === null || entryState.unmatchedCompactionStart > entryState.latestEndSeedSeq)
  ) {
    return null;
  }
  if (readPendingContinuation(engine.sessionState, session)) return null;

  const snipSig = `${entryState.openTurn}:${session.surface?.replaceGeneration ?? 0}:${session.surface?.nodes?.length ?? 0}`;
  if (engine._snipAttemptedAt.get(session) === snipSig) return null;
  engine._snipAttemptedAt.set(session, snipSig);

  const rawMeasurement = await engine._measure(session);
  const lockAfterMeasure = isSessionLockBusy(engine, session);
  if (!rawMeasurement || engine._disposed || signal?.aborted || lockAfterMeasure.busy) {
    if (lockAfterMeasure.busy && engine._snipAttemptedAt.get(session) === snipSig) {
      engine._snipAttemptedAt.delete(session);
    }
    return null;
  }
  const measurement = effectiveView(engine, session, rawMeasurement, agent);
  if (!spec || !Number.isFinite(spec.messageBudgetTokens) || spec.messageBudgetTokens <= 1) return null;

  const budgetTarget = Math.max(1, spec.messageBudgetTokens);
  let targetTokens = budgetTarget;
  if (measurement.totalTokens < budgetTarget) {
    if (reason === 'pressure-wall') {
      targetTokens = Math.min(
        budgetTarget,
        Number.isFinite(spec.thresholdTokens) && spec.thresholdTokens > 0
          ? Math.min(spec.thresholdTokens, Math.max(1, measurement.totalTokens - 1))
          : Math.max(1, Math.floor(measurement.totalTokens * 0.8)),
      );
    } else if (reason === 'context-overflow') {
      targetTokens = Math.min(budgetTarget, Math.max(1, Math.floor(measurement.totalTokens * 0.8)));
    }
  }

  const plan = withReferencePolicy(policy, () =>
    planSnip(session, measurement, {
      targetTokens,
      keepRecentTurns: policy.snipKeepRecentTurns,
      keepRecentTokens: policy.snipKeepRecentTokens,
      minSavingsTokens: policy.snipMinSavingsTokens,
      maxSpansPerRescue: policy.snipMaxSpansPerRescue,
      allowAdaptiveMaxSpans: true,
      compactionIdPrefix: 'weave-snip',
    }),
  );
  if (!plan || !Array.isArray(plan.spans) || plan.spans.length === 0) return null;

  const projected = Number.isFinite(plan.projectedRemainingTokens)
    ? plan.projectedRemainingTokens
    : Math.max(0, measurement.totalTokens - (plan.totalTokensSaved ?? 0));
  if (measurement.totalTokens >= spec.messageBudgetTokens) {
    if (projected >= spec.messageBudgetTokens) {
      engine.log(
        'warn',
        `emergency snip (${reason}) aborted before write: planned pruning (${plan.totalTokensSaved ?? 0} tok) leaves ${projected} tok >= budget ${spec.messageBudgetTokens}`,
      );
      return null;
    }
  } else if (!((plan.totalTokensSaved ?? 0) > 0 && projected < measurement.totalTokens && projected < spec.messageBudgetTokens)) {
    engine.log(
      'warn',
      `emergency snip (${reason}) aborted before write: insufficient projected savings (${measurement.totalTokens} -> ${projected} tok)`,
    );
    return null;
  }

  const flushSession = typeof engine.ctx.sessions?.flush === 'function'
    ? (targetSession) => engine._flushSession(targetSession)
    : null;

  const lock = isSessionLockBusy(engine, session);
  if (engine._disposed || signal?.aborted || lock.busy) {
    if (engine._snipAttemptedAt.get(session) === snipSig) engine._snipAttemptedAt.delete(session);
    return null;
  }

  engine.sessionMemory?.cancel?.(session.id);
  engine._busy.add(session);
  activeTransactions.add(lock.transactionKey);
  let committed = null;
  try {
    committed = await commitSnip({
      session,
      plan,
      archive: engine.archive,
      log: (lvl, msg) => engine.log(lvl, msg),
      flushSession,
      signal,
    });
  } catch (error) {
    if (isAbortError(error, signal) || error?.surfaceMutated) throw error;
    engine.log('warn', `emergency snip (${reason}) aborted before surface mutation: ${error?.message ?? error}`);
    return null;
  } finally {
    activeTransactions.delete(lock.transactionKey);
    engine._busy.delete(session);
  }
  if (!committed) return null;

  engine._invalidateSessionMemory(session.id);
  traceStagePoint('emergencySnip', {
    count: committed.shadowedSeqs.length,
    total: committed.shadowedTokenCount,
    reason,
  });
  engine.log(
    'warn',
    `emergency snip (${reason}) pruned ${committed.snippedSpans.length} span(s) ` +
      `(${committed.shadowedSeqs.length} node(s), ~${committed.shadowedTokenCount} tok) with 0 LLM calls; archives preserved`,
  );
  return committed;
}

/**
 * Run Tier-2 idle expired-TTL context collapse without warming prefix cache or failing on unshrinkable spans.
 * @param {object} engine
 * @param {object} agent
 * @param {object} plan
 * @param {object} policy
 * @param {AbortSignal|undefined} signal
 * @param {number|null} [beforeTokens=null]
 */
export async function runContextCollapse(engine, agent, plan, policy, signal, beforeTokens = null) {
  const session = agent?.session;
  if (!session || !plan || !Array.isArray(plan.seqs) || plan.seqs.length === 0) return null;
  if (isSessionLockBusy(engine, session).busy) return null;
  signal?.throwIfAborted?.();
  const collapsePolicy = { ...policy, cachePreservePrefix: false };
  const preHook = await engine._runPreCompactHook({
    session,
    trigger: 'idle',
    manual: false,
    focusInstruction: '',
    totalTokens: beforeTokens,
    range: { start: plan.startSeq, end: plan.endSeq },
    continuation: false,
    signal,
  });
  if (preHook.cancelled) return null;
  if (engine._disposed || signal?.aborted || isSessionLockBusy(engine, session).busy) return null;
  const effectiveFocus = preHook.effectiveFocus;
  const additionalContext = preHook.additionalContext;
  const prevLastTotal = engine._lastTotal.get(session);
  engine._busy.add(session);
  engine._agentBySession.set(session, agent);
  let collapseResult = null;
  try {
    collapseResult = await engine._withProgressScope(
      session,
      plan.seqs,
      { beforeTokens: beforeTokens ?? plan.totalTokens ?? 0 },
      (progressScope) =>
        engine._trackRun(
          session,
          {
            trigger: 'idle',
            phase: 'planning',
            beforeTokens: beforeTokens ?? plan.totalTokens ?? null,
            currentTokens: beforeTokens ?? plan.totalTokens ?? null,
            overallPercent: 10,
            overallProcessedNodes: 0,
            overallTotalNodes: progressScope.totalNodes,
            overallProcessedTokens: 0,
            overallTotalTokens: progressScope.totalTokens,
          },
          (runId) =>
            engine._runWithCancel(session, runId, signal, async (runSignal) => {
              try {
                return await engine._compactRegionCore(plan.startSeq, plan.endSeq, agent, runSignal, {
                  manual: false,
                  policy: collapsePolicy,
                  maxTokens: collapsePolicy.maxTokens,
                  idle: true,
                  trigger: 'idle',
                  skipUnshrinkable: true,
                  checkpointMeta: { contextCollapse: true },
                  ...(effectiveFocus ? { focusInstruction: effectiveFocus } : {}),
                  ...(additionalContext ? { additionalContext } : {}),
                  softenCoverageForFocus: false,
                });
              } catch (err) {
                if (err?.code === 'SUMMARY_NOT_SMALLER' && err?.localCapacityRejection) {
                  engine.log('info', 'idle context collapse span is not locally shrinkable; skipping Tier 2 collapse');
                  if (session?.id) engine.progressTracker?.clear?.(session.id);
                  return null;
                }
                throw err;
              }
            }),
        ),
    );
  } finally {
    engine._busy.delete(session);
  }
  if (collapseResult != null) {
    if ((policy.idleFullSummaryEnabled ?? DEFAULT_CONFIG.idleFullSummaryEnabled) === false) {
      const afterCollapse = await engine._measure(session).catch(() => null);
      const spec = afterCollapse ? await engine._resolveSpec(agent, afterCollapse, signal).catch(() => null) : null;
      if (afterCollapse && spec && afterCollapse.totalTokens >= spec.thresholdTokens) {
        if (prevLastTotal === undefined) engine._lastTotal.delete(session);
        else engine._lastTotal.set(session, prevLastTotal);
      }
    }
    await engine._runPostCompactHook({
      session,
      trigger: 'idle',
      manual: false,
      focusInstruction: '',
      result: collapseResult,
      signal,
    });
  }
  return collapseResult;
}

async function runIdleMicrocompactPasses(engine, agent, session, policy, interval, signal) {
  if (
    !session ||
    engine._busy.has(session) ||
    engine.progressTracker?.hasActiveRun?.(session.id) ||
    (policy.microcompactEnabled ?? DEFAULT_CONFIG.microcompactEnabled) === false ||
    !policy.archiveEnabled ||
    !engine.historyToolsAvailable ||
    inspectCompactionEntryState(session).openTurn === null
  ) {
    return { beforeMeasure: null, afterMicro: null, microResult: null };
  }
  const transactionKey = `${engine.sessionState.root}:${JSON.stringify(session.id)}`;
  if (activeTransactions.has(transactionKey)) {
    return { beforeMeasure: null, afterMicro: null, microResult: null };
  }
  engine._busy.add(session);
  activeTransactions.add(transactionKey);
  try {
    const beforeMeasure = await engine._measure(session);
    const flushSession = typeof engine.ctx.sessions?.flush === 'function'
      ? (targetSession) => engine._flushSession(targetSession)
      : null;
    const microIds = [];
    let totalMaskedCount = 0;
    let totalRepeatedReads = 0;
    let totalMaskedTools = 0;
    let totalMicroSaved = 0;
    for (let pass = 0; pass < 4; pass += 1) {
      signal?.throwIfAborted?.();
      const passMeasure = pass === 0 ? beforeMeasure : await engine._measure(session);
      const microPlan = planMicrocompact(session, passMeasure, {
        compactionId: nextCompactionId(),
        keepRecentTools: policy.microcompactKeepRecentTools,
        thresholdChars: policy.microcompactThresholdChars,
        headChars: policy.microcompactHeadChars,
        tailChars: policy.microcompactTailChars,
        repeatedReadMinChars: policy.microcompactRepeatedReadMinChars,
      });
      if (!microPlan) break;
      let committed;
      try {
        committed = await commitMicrocompact({
          session,
          plan: microPlan,
          archive: engine.archive,
          log: (lvl, msg) => engine.log(lvl, msg),
          flushSession,
          signal,
        });
      } catch (microError) {
        if (!isAbortError(microError, signal)) engine._recordFailure(agent, session, microError);
        throw microError;
      }
      if (!committed) break;
      microIds.push(committed.compactionId);
      totalMaskedCount += microPlan.targets.length;
      totalRepeatedReads += committed.repeatedReadCount ?? microPlan.repeatedReadCount ?? 0;
      totalMaskedTools += committed.maskedToolCount ?? microPlan.maskedToolCount ?? 0;
      totalMicroSaved += committed.shadowedTokenCount ?? microPlan.totalTokensSaved ?? 0;
      if (!microPlan.hasMore) break;
    }
    if (microIds.length === 0) {
      return { beforeMeasure, afterMicro: null, microResult: null };
    }
    engine._invalidateSessionMemory(session.id);
    const microResult = {
      compactionId: microIds[0],
      compactionIds: microIds,
      maskedCount: totalMaskedCount,
      repeatedReadCount: totalRepeatedReads,
      maskedToolCount: totalMaskedTools,
      shadowedTokenCount: totalMicroSaved,
    };
    const afterMicro = await engine._measure(session);
    const s1Before = beforeMeasure?.totalTokens ?? 0;
    const s1After = afterMicro?.totalTokens ?? Math.max(0, s1Before - totalMicroSaved);
    const s1Ratio = s1After > 0 && s1Before > 0 ? Number((s1Before / s1After).toFixed(2)) : 1;
    const s1Breakdown = Object.freeze({ proseBytes: 0, verbatimUserBytes: 0, reinjectBytes: 0, metadataBytes: 0 });
    Object.assign(microResult, {
      beforeTokens: s1Before,
      afterTokens: s1After,
      compressionRatio: s1Ratio,
      checkpointBreakdownBytes: s1Breakdown,
      stagePath: 's1-microcompact',
      summaryInputMode: 'none',
      auditRejectCount: 0,
      auditFallbackUsed: false,
    });
    engine.log(
      'info',
      `idle microcompact after ${Math.floor(interval.elapsedMs / 60000)} minute(s): ` +
        `folded ${totalMaskedCount} tool output(s) (${totalRepeatedReads} repeated read(s), ${totalMaskedTools} oversized), ` +
        `saved ~${totalMicroSaved} tok (0 LLM calls)`,
    );
    return { beforeMeasure, afterMicro, microResult };
  } finally {
    activeTransactions.delete(transactionKey);
    engine._busy.delete(session);
  }
}

/**
 * Tiered idle-resume pipeline: Tier 1 Microcompact -> Tier 2 Context Collapse -> Tier 3 Full Idle Summary.
 * @param {object} engine
 * @param {object} agent
 * @param {AbortSignal|undefined} extSignal
 * @param {Array} messages
 */
export async function compactBeforeResume(engine, agent, extSignal, messages) {
  return engine._runWithActiveSignal(extSignal, async (signal) => {
    const interval = idleResumeDue(agent.session, messages, engine.config.idleCompactionMinutes);
    if (!interval) return null;
    signal?.throwIfAborted?.();
    engine._restoreState(agent.session);
    if (engine._stopped.has(engine._keyOf(agent.session))) {
      engine.log('warn', 'idle compaction skipped because circuit breaker is active for this session');
      return null;
    }

    const policy = engine._resolvePolicy(agent);
    const session = agent.session;
    engine.sessionMemory?.cancel?.(session.id);

    let { beforeMeasure, afterMicro, microResult } = await runIdleMicrocompactPasses(
      engine,
      agent,
      session,
      policy,
      interval,
      signal,
    );

    if (microResult && microResult.maskedCount > 0) {
      const microSpec = afterMicro ? await engine._resolveSpec(agent, afterMicro, signal).catch(() => null) : null;
      if (
        shouldSkipFullIdleSummaryAfterCollapse({
          beforeTokens: beforeMeasure?.totalTokens,
          beforeMicroTokens: beforeMeasure?.totalTokens,
          afterTokens: afterMicro?.totalTokens,
          policy: { ...policy, idleFullSummaryEnabled: true },
          microResult,
          collapseResult: null,
          thresholdTokens: microSpec?.thresholdTokens,
        })
      ) {
        engine.log('info', 'idle microcompact reduced context cleanly; skipping full idle summary');
        const microTel = {
          stagePath: 's1-microcompact',
          summaryInputMode: 'none',
          beforeTokens: microResult.beforeTokens ?? 0,
          afterTokens: microResult.afterTokens ?? 0,
          compressionRatio: microResult.compressionRatio ?? 1,
          proseBytes: 0,
          verbatimUserBytes: 0,
          reinjectBytes: 0,
          metadataBytes: 0,
          auditRejectCount: 0,
          auditFallbackUsed: false,
        };
        traceStagePoint('compactionTelemetry', microTel);
        noteDiagnosticMeasurement(
          {
            ...microTel,
            checkpointBreakdownBytes: { proseBytes: 0, verbatimUserBytes: 0, reinjectBytes: 0, metadataBytes: 0 },
          },
          { stage: 'telemetry' },
        );
        return { status: 'microcompacted', result: microResult };
      }
    }

    let collapseResult = null;
    let afterCollapse = afterMicro ?? beforeMeasure;
    if (policy.contextCollapseEnabled === true) {
      signal?.throwIfAborted?.();
      if (!beforeMeasure) {
        beforeMeasure = await engine._measure(session);
        afterCollapse = beforeMeasure;
      }
      const preCollapseMeasure = afterMicro ?? beforeMeasure;
      const beforeCollapseTokens = preCollapseMeasure?.totalTokens ?? null;
      const collapsePlan = selectContextCollapseSpan(
        session,
        session.surface?.nodes ?? [],
        policy,
        preCollapseMeasure ? { measurement: preCollapseMeasure } : undefined,
      );
      if (collapsePlan && collapsePlan.seqs.length > 0) {
        const collapsed = await engine.diagnostics.run(
          session,
          { trigger: 'idle', signal, reportContext: engine._diagnosticContext(agent) },
          () => engine._runContextCollapse(agent, collapsePlan, policy, signal, beforeCollapseTokens),
        );
        signal?.throwIfAborted?.();
        if (collapsed) {
          collapseResult = collapsed;
          afterCollapse = await engine._measure(session);
          engine.log(
            'info',
            `idle context collapse after ${Math.floor(interval.elapsedMs / 60000)} minute(s): ` +
              `collapsed ${collapsePlan.seqs.length} node(s) (${collapsePlan.startSeq}..${collapsePlan.endSeq}), ` +
              `protected ${collapsePlan.protectedTailSeqs.length} tail node(s)`,
          );
        }
      }
    }

    if ((policy.idleFullSummaryEnabled ?? DEFAULT_CONFIG.idleFullSummaryEnabled) === false) {
      if (collapseResult) return { status: 'collapsed', result: collapseResult, ...(microResult ? { microResult } : {}) };
      return microResult ? { status: 'microcompacted', result: microResult } : { status: 'skipped', result: null };
    }
    if (microResult || collapseResult) {
      const postTier2Measure = afterCollapse ?? (await engine._measure(session));
      const spec = postTier2Measure ? await engine._resolveSpec(agent, postTier2Measure, signal).catch(() => null) : null;
      const skipTier3 = shouldSkipFullIdleSummaryAfterCollapse({
        beforeTokens: (afterMicro ?? beforeMeasure)?.totalTokens ?? beforeMeasure?.totalTokens,
        beforeMicroTokens: beforeMeasure?.totalTokens,
        afterTokens: postTier2Measure?.totalTokens,
        policy,
        microResult,
        collapseResult,
        thresholdTokens: spec?.thresholdTokens,
      });
      if (skipTier3) {
        if (collapseResult) {
          engine.log('info', 'idle context collapse reduced context cleanly; skipping full idle summary');
          return { status: 'collapsed', result: collapseResult, ...(microResult ? { microResult } : {}) };
        }
        engine.log('info', 'idle microcompact reduced context cleanly; skipping full idle summary');
        const microTel = {
          stagePath: 's1-microcompact',
          summaryInputMode: 'none',
          beforeTokens: microResult.beforeTokens ?? 0,
          afterTokens: microResult.afterTokens ?? 0,
          compressionRatio: microResult.compressionRatio ?? 1,
          proseBytes: 0,
          verbatimUserBytes: 0,
          reinjectBytes: 0,
          metadataBytes: 0,
          auditRejectCount: 0,
          auditFallbackUsed: false,
        };
        traceStagePoint('compactionTelemetry', microTel);
        noteDiagnosticMeasurement(
          {
            ...microTel,
            checkpointBreakdownBytes: { proseBytes: 0, verbatimUserBytes: 0, reinjectBytes: 0, metadataBytes: 0 },
          },
          { stage: 'telemetry' },
        );
        return { status: 'microcompacted', result: microResult };
      }
    }

    const result = await engine.diagnostics.run(
      session,
      { trigger: 'idle', signal, reportContext: engine._diagnosticContext(agent) },
      () => engine._compactManual(agent, signal, undefined, false, true, { idle: true }),
    );
    signal?.throwIfAborted?.();
    engine.log('info', `idle resume after ${Math.floor(interval.elapsedMs / 60000)} minute(s): ${result ? 'compaction committed' : 'no shrinkable history'}`);
    if (!result && collapseResult) {
      return { status: 'collapsed', result: collapseResult, ...(microResult ? { microResult } : {}) };
    }
    if (!result && microResult) {
      return { status: 'microcompacted', result: microResult };
    }
    return {
      status: result ? 'compacted' : 'skipped',
      result,
      ...(collapseResult ? { collapseResult } : {}),
      ...(microResult ? { microResult } : {}),
    };
  });
}

/**
 * Check whether an idle continuation checkpoint can shrink the selected span.
 * @param {object} engine
 * @param {object} session
 * @param {{start:number,end:number}} range
 * @param {object} policy
 */
export function idleContinuationCanShrink(engine, session, range, policy) {
  const nodes = session.surface.nodes;
  const seqs = nodes.slice(nodes.indexOf(range.start), nodes.indexOf(range.end) + 1);
  const selection = selectSessionMemory(session, seqs, {
    maxMessages: policy.preserveRecentMessages,
    maxTokens: policy.preserveRecentUserTokens,
    approxTokens,
  });
  const progress = collectProgressFacts(session, seqs);
  const workReport = scopeWorkReport(collectWorkReport(session, seqs), progress);
  const preserved = residentConstraints(selection.active, session);
  let base;
  try {
    ({ base } = planContinuationMemory(preserved, policy, { workReport, progress }));
  } catch (error) {
    if (error.code === 'CONTINUATION_REQUIREMENTS_TOO_LARGE') return false;
    throw error;
  }
  const blocks = [{ type: 'text', text: base }];
  const source = seqs.map((seq) => session.deriveEventMessage(session.eventAt(seq))).filter(Boolean);
  return (
    canonicalMessageBytes([{ role: 'user', content: blocks }]) < canonicalMessageBytes(source) &&
    engine._estimateCheckpointTokens(blocks) < engine._shadowedTokens(session, seqs)
  );
}

/** Split audit losses into polarity, provenance, hard conflict, soft conflict, and coverage buckets. */
export function splitAuditLost(_engine, lost, policy) {
  return splitAuditFindings(lost, policy);
}

/** Build structured provenance failure payload and message. */
export function buildProvenanceError(_engine, provenanceSummary, baseMessage) {
  const message =
    `${baseMessage} (reason=provenance, kind=${provenanceSummary.provenanceKind}, ` +
    `line="${provenanceSummary.provenanceLine}")`;
  return {
    message,
    meta: {
      code: 'CONSTRAINT_LOST',
      constraintReason: 'provenance',
      provenanceLine: provenanceSummary.provenanceLine,
      provenanceKind: provenanceSummary.provenanceKind,
    },
  };
}

/**
 * Audit a candidate summary/checkpoint against source user constraints.
 * @param {object} engine
 * @param {object} session
 * @param {number[]} shadowedSeqs
 * @param {string} summaryTextValue
 * @param {string} compactionId
 * @param {Array} checkpointBlocks
 * @param {object} [policy]
 */
export function audit(engine, session, shadowedSeqs, summaryTextValue, compactionId, checkpointBlocks, policy = engine.config) {
  return withReferencePolicy(policy ?? engine.config, () => {
    let selection;
    try {
      const effectiveBudgetSpec = engine._getBudgetSpec(session);
      const effectivePreserveTokens = resolveEffectivePreserveUserTokens({ policy, spec: effectiveBudgetSpec });
      const maxSingleQuoteTokens = resolveMaxSingleQuoteTokens({ policy, effectivePreserveTokens });
      selection = selectSessionMemory(session, shadowedSeqs, {
        approxTokens,
        maxMessages: policy?.preserveRecentMessages,
        maxTokens: effectivePreserveTokens,
        ...(Number.isFinite(maxSingleQuoteTokens) ? { maxSingleQuoteTokens } : {}),
        coverageMaxMessages: policy?.preserveRecentMessages,
        coverageMaxTokens: effectivePreserveTokens,
        ...(Number.isFinite(maxSingleQuoteTokens) ? { coverageMaxSingleQuoteTokens: maxSingleQuoteTokens } : {}),
        includeRecentDirectSpan: true,
      });
    } catch (error) {
      const failure = new Error(redactCredentials(`compaction: constraint audit could not read source messages: ${error?.message ?? error}`));
      failure.code = 'AUDIT_UNAVAILABLE';
      failure.cause = error;
      throw failure;
    }

    const report = auditMemorySelection({
      selection,
      summaryText: summaryTextValue,
      checkpointText: Array.isArray(checkpointBlocks)
        ? checkpointBlocks.filter((block) => block?.type === 'text').map((block) => block.text).join('\n')
        : undefined,
      threshold: policy.auditCoverageThreshold,
      coverageScope: policy?.auditCoverageScope ?? DEFAULT_CONFIG.auditCoverageScope,
      includeAllConflicts: true,
      referenceMessages: collectReferenceMessages(session, session.surface.nodes),
    });

    const flips = report.lost.filter((item) => item.reason === 'polarity');
    if (report.lost.length > 0) {
      engine.log(
        'warn',
        `constraint audit ${compactionId}: ${report.lost.length}/${report.checked} source sentence(s) failed audit ` +
          `(${flips.length} polarity reversal(s), worst coverage ${report.worstCoverage}); ` +
          `seq=${report.lost[0].seq}, reason=${report.lost[0].reason}; source: ${JSON.stringify(redactCredentials(report.lost[0].line).slice(0, 120))}; ` +
          `candidate: ${JSON.stringify(redactCredentials(report.lost[0].candidate)?.slice(0, 120) ?? null)}`,
      );
    } else if (report.softCoverageCount > 0) {
      engine.log(
        'warn',
        `constraint audit ${compactionId}: ${report.softCoverageCount} out-of-window (${report.coverageScope}) ordinary coverage gap(s) allowed without blocking`,
      );
    } else if (report.checked > 0 && engine.config.debug) {
      engine.log('info', `constraint audit ${compactionId}: all ${report.checked} source sentence(s) preserved`);
    }
    return report;
  });
}

/**
 * Build the controlled heuristic-audit exhaustion fallback callback for a span.
 * @param {object} engine
 * @param {object} params
 */
export function makeAuditExhaustionFallback(
  engine,
  {
    session, policy, compactionId, shadowedSeqs, shadowedTokenCount, shadowedCanonicalBytes,
    preserved, expectedUserMessages, memorySelection, progressSelection, referenceMessages,
    softenCoverageForFocus = false, auditSelection = null, preSummarySurfaceNodes = null,
    preSummaryReplaceGen = null, buildSpanCheckpoint, localCheckpointBudgetTokens = null,
  },
) {
  if ((policy?.auditExhaustionPolicy ?? DEFAULT_CONFIG.auditExhaustionPolicy) === 'block') return null;
  const eligibilityOpts = {
    auditBlockOnLoss: policy?.auditBlockOnLoss !== false,
    auditProvenanceBlock: policy?.auditProvenanceBlock !== false,
    softenCoverageForFocus,
  };
  const fallbackFn = ({ result, verdict, recordSkip } = {}) => {
    const skip = (skippedReason, blockingCount = 0) => {
      try { recordSkip?.({ skippedReason, blockingCount, maxConflicts: MAX_AUDIT_FALLBACK_CONFLICTS }); } catch {}
      return null;
    };
    const verdictDiag = diagnoseHeuristicFallbackVerdict(verdict, eligibilityOpts);
    if (!verdictDiag.eligible) return skip(verdictDiag.skippedReason, verdictDiag.blockingCount);

    const language = result?.language ?? (policy?.language === 'zh' ? 'zh' : 'en');
    if (!validateSummaryStructure(result?.rawText ?? '', { language, format: 'v2' }).ok) return skip('structure_invalid', verdictDiag.blockingCount);
    if (retiredMemoryPresent(result.rawText, memorySelection)) return skip('retired_memory', verdictDiag.blockingCount);

    result.modelRawOutput ??= result.summary;
    const rawText = materializeUserMessageSection(deduplicateNotes(result.rawText, preserved), preserved, language, { format: 'v2' });
    const summary = [{ type: 'text', text: rawText }];
    const compiled = validateSummaryStructure(rawText, { language, format: 'v2' });
    if (!compiled.ok || !validateUserMessageSection(compiled.userSectionBody, preserved, { userSectionNumber: compiled.userSectionNumber }).ok) {
      return skip('structure_invalid', verdictDiag.blockingCount);
    }

    const baseBlocks = buildSpanCheckpoint(summary, rawText, '', { suppressTelemetry: true });
    const provenance = auditInstructionProvenance({
      userMessages: memorySelection?.provenanceUserMessages ?? expectedUserMessages,
      retiredDecisions: memorySelection?.provenanceRetiredDecisions ?? memorySelection?.decisions,
      summaryText: rawText,
      referenceMessages,
    });
    if (provenance.length > 0 && summarizeProvenanceFailures(provenance).hardProvenance.length > 0) {
      return skip('hard_provenance', verdictDiag.blockingCount);
    }

    const baseAudit = auditSelection
      ? auditMemorySelection({
          selection: auditSelection, summaryText: rawText,
          checkpointText: baseBlocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n'),
          threshold: policy.auditCoverageThreshold,
          coverageScope: policy?.auditCoverageScope ?? DEFAULT_CONFIG.auditCoverageScope,
          includeAllConflicts: true, referenceMessages,
        })
      : engine._audit(session, shadowedSeqs, rawText, compactionId, baseBlocks, policy);
    const combinedLost = [...(baseAudit?.lost ?? [])];
    const seen = new Set(combinedLost.map((i) => `${i?.reason ?? ''}\0${i?.seq ?? ''}\0${i?.line ?? ''}`));
    for (const p of provenance) {
      const k = `${p?.reason ?? ''}\0${p?.seq ?? ''}\0${p?.line ?? ''}`;
      if (!seen.has(k)) { seen.add(k); combinedLost.push(p); }
    }

    const combinedSplit = splitAuditFindings(combinedLost, policy);
    if (combinedSplit.hardConflicts.length > 0) return skip('hard_conflict', combinedSplit.hardConflicts.length);
    const { polarity, hardProvenance, blockingLost } = classifyBlockingAuditLost(combinedLost, eligibilityOpts);
    if (hardProvenance.length > 0) return skip('hard_provenance', blockingLost.length);
    if (polarity.length > 0) return skip('hard_polarity', blockingLost.length);
    if (blockingLost.length === 0) return skip('ineligible_verdict', 0);
    if (blockingLost.length > MAX_AUDIT_FALLBACK_CONFLICTS) return skip('exceeds_max_conflicts', blockingLost.length);

    const built = buildAuditFallbackPayloadDetailed({ blockingLost, session, userMessages: expectedUserMessages, language });
    if (!built.ok) return skip(built.skippedReason, built.blockingCount);
    const payload = built.payload;

    let reinjectInfo = null;
    const blocks = buildSpanCheckpoint(summary, rawText, payload.pinnedRulesBlock, {
      suppressTelemetry: true,
      onReinjectMeasured: (info) => { reinjectInfo = info; },
    });
    if (!validateCheckpointCoverage(blocks, preserved, { expected: preserved }).ok) return skip('structure_invalid', blockingLost.length);
    const checkpointTokens = engine._estimateCheckpointTokens(blocks);
    const checkpointBytes = canonicalMessageBytes([{ role: 'user', content: blocks }]);
    const localBudget = Number.isFinite(localCheckpointBudgetTokens) && localCheckpointBudgetTokens > 0 ? Math.floor(localCheckpointBudgetTokens) : null;
    if (checkpointTokens >= shadowedTokenCount || checkpointBytes >= shadowedCanonicalBytes || (localBudget !== null && checkpointTokens > localBudget)) {
      return skip('not_smaller', blockingLost.length);
    }
    if (!validateProgressFacts(rawText, progressSelection).ok) return skip('progress_conflict', blockingLost.length);

    const curCount = engine.progressTracker?.snapshot?.(session?.id)?.auditFallbackCount ?? 0;
    engine._trackUpdate(session, { auditFallbackCount: curCount + (payload.auditFallback.pinnedCount || payload.auditFallback.count || 1) });
    engine.log('warn', `audit exhaustion fallback activated for ${compactionId} (codes=${payload.auditFallback.codes.join(',')}, seqs=${payload.auditFallback.seqs.join(',')}, pinned=${payload.auditFallback.pinnedCount}, bytes=${payload.auditFallback.bytes})`);

    return {
      ...result, rawText, summary, pinnedRulesBlock: payload.pinnedRulesBlock, pinnedRules: payload.pinnedRules, auditFallback: payload.auditFallback,
      _validated: {
        ...buildValidatedReuseKey({
          rawText,
          surfaceNodes: Array.isArray(preSummarySurfaceNodes) ? preSummarySurfaceNodes : null,
          replaceGeneration: preSummaryReplaceGen ?? 0,
          pinnedRulesBlock: payload.pinnedRulesBlock,
          format: detectCheckpointFormat(rawText) === 'v2' ? 'v2' : 'v1',
          sourceIdentityHash: computeSourceIdentityHash({ shadowedSeqs, preserved, memorySelection }),
          localCheckpointBudgetTokens: localBudget,
        }),
        blocks, reinjectInfo,
      },
    };
  };
  fallbackFn.eligibilityOpts = eligibilityOpts;
  fallbackFn.onSkipped = (m) => engine.log('warn', `audit exhaustion fallback skipped for ${compactionId} (reason=${m.skippedReason}, blocking=${m.blockingCount}, max=${m.maxConflicts})`);
  return fallbackFn;
}

function verifySessionMemoryReuseGates(
  engine,
  {
    session, coveredSeqs, rawText, preserved, expectedUserMessages, provenanceUserMessages,
    provenanceRetiredDecisions, referenceMessages, progressSelection, policy, compactionId,
    checkpointBlocks, shadowedTokenCount, shadowedCanonicalBytes, localCheckpointBudgetTokens = null,
  },
) {
  const reject = (traceData, logMsg) => {
    traceStagePoint('sessionMemoryReuse', traceData);
    engine.log('warn', `session memory reuse rejected (${logMsg}); falling back to live LLM summary`);
    return null;
  };
  const coverage = validateCheckpointCoverage(checkpointBlocks, preserved, { expected: preserved });
  if (!coverage.ok) return reject({ reason: 'coverage-invalid', code: coverage.code }, coverage.code);
  const checkpointTokens = engine._estimateCheckpointTokens(checkpointBlocks);
  const checkpointBytes = canonicalMessageBytes([{ role: 'user', content: checkpointBlocks }]);
  if (checkpointTokens >= shadowedTokenCount || checkpointBytes >= shadowedCanonicalBytes) {
    return reject({ reason: 'not-smaller', tokens: checkpointTokens, limit: shadowedTokenCount }, 'SUMMARY_NOT_SMALLER');
  }
  if (Number.isFinite(localCheckpointBudgetTokens) && localCheckpointBudgetTokens > 0 && checkpointTokens > Math.floor(localCheckpointBudgetTokens)) {
    return reject({ reason: 'exceeds-local-budget', checkpointTokens, localCheckpointBudgetTokens: Math.floor(localCheckpointBudgetTokens) }, `checkpoint ${checkpointTokens} > local target budget ${Math.floor(localCheckpointBudgetTokens)}`);
  }
  const progressVerdict = validateProgressFacts(rawText, progressSelection);
  if (!progressVerdict.ok) return reject({ reason: 'progress-conflict', code: progressVerdict.code }, progressVerdict.code);

  const provenance = auditInstructionProvenance({
    userMessages: provenanceUserMessages ?? expectedUserMessages,
    retiredDecisions: provenanceRetiredDecisions,
    summaryText: rawText,
    referenceMessages,
  });
  if (provenance.length > 0) {
    const p = summarizeProvenanceFailures(provenance);
    if (p.hardProvenance.length > 0 || policy.auditProvenanceBlock !== false) {
      return reject({ reason: 'provenance-rejected', kind: p.provenanceKind }, `provenance kind=${p.provenanceKind}`);
    }
    engine.log('warn', `session memory reuse soft provenance warning allowed by auditProvenanceBlock: false (kind=${p.provenanceKind})`);
  }
  let report;
  try { report = engine._audit(session, coveredSeqs, rawText, compactionId, checkpointBlocks, policy); }
  catch (err) { return reject({ reason: 'audit-rejected', code: err?.code ?? 'AUDIT_ERROR' }, `audit error: ${err?.message ?? err}`); }

  const gate = evaluateCheckpointAuditGate({ auditReport: report, policy, session, softenCoverageForFocus: false, compactionId, log: (l, m) => engine.log(l, m) });
  if (!gate.ok) {
    if (gate.constraintReason === 'provenance') return reject({ reason: 'provenance-rejected', kind: gate.provenanceKind }, `audit provenance kind=${gate.provenanceKind}`);
    return reject({ reason: 'audit-rejected', code: gate.code }, gate.code === 'CONSTRAINT_POLARITY_LOST' ? 'CONSTRAINT_POLARITY_LOST' : `CONSTRAINT_LOST seq=${gate.constraintSeq}`);
  }
  let archiveEntries = [];
  if (policy.archiveEnabled) {
    try { archiveEntries = spanEntries(session, coveredSeqs); }
    catch (err) { return reject({ reason: 'archive-rejected' }, `archive entries error: ${err?.message ?? err}`); }
    const selected = archiveEntries.filter((e) => e?.snapshot?.scope === 'selected');
    if (selected.length !== coveredSeqs.length || selected.some((e, i) => e.seq !== coveredSeqs[i])) {
      return reject({ reason: 'archive-rejected' }, 'archive span mismatch');
    }
  }
  return { archiveEntries };
}

/**
 * Validate a cached session-memory entry against foreground gates before zero-LLM commit.
 * @param {object} engine
 * @param {object} session
 * @param {object} match
 * @param {object} policy
 * @param {object} [options={}]
 */
export function validateSessionMemoryReuse(engine, session, match, policy, options = {}) {
  if (!session || !match || !Array.isArray(match.coveredSeqs) || match.coveredSeqs.length === 0) {
    return null;
  }
  const coveredSeqs = [...match.coveredSeqs];
  try {
    validateSurfaceRegion(session, coveredSeqs[0], coveredSeqs.at(-1));
  } catch (err) {
    traceStagePoint('sessionMemoryReuse', { reason: 'invalid-region' });
    engine.log(
      'warn',
      `session memory reuse skipped (invalid surface region: ${err?.message ?? err}); falling back to live LLM summary`,
    );
    return null;
  }

  const compactionId = nextCompactionId();
  const shadowedTokenCount = engine._shadowedTokens(session, coveredSeqs);
  const shadowedCanonicalBytes = canonicalMessageBytes(
    coveredSeqs.map((seq) => session.deriveEventMessage(session.eventAt(seq))).filter(Boolean),
  );
  const shadowedTokenPrecision = engine._lastPrecision?.get(session) ?? 'unknown';
  const input = buildSummarizationInput(session, coveredSeqs, { preservePrefixCache: false, policy });
  const progressSelection = input.progress;
  const resolvedBudgetSpec = engine._getBudgetSpec(session, options.budgetSpec);
  const effectivePreserveTokens = resolveEffectivePreserveUserTokens({ policy, spec: resolvedBudgetSpec });
  const maxSingleQuoteTokens = resolveMaxSingleQuoteTokens({ policy, effectivePreserveTokens });
  const { maxBytes: preserveMaxBytes, maxSingleQuoteBytes } = resolvePreserveQuoteByteLimits({ policy, effectivePreserveTokens });
  const memorySelection = selectSessionMemory(session, coveredSeqs, {
    maxMessages: policy.preserveRecentMessages, maxTokens: effectivePreserveTokens, approxTokens,
    ...(Number.isFinite(preserveMaxBytes) ? { maxBytes: preserveMaxBytes } : {}),
    ...(Number.isFinite(maxSingleQuoteTokens) ? { maxSingleQuoteTokens } : {}),
    ...(Number.isFinite(maxSingleQuoteBytes) ? { maxSingleQuoteBytes } : {}),
  });
  if (memorySelection.decisions.some((d) => d.reason === 'oldest-quote-evicted') && !policy.archiveEnabled) {
    traceStagePoint('sessionMemoryReuse', { reason: 'archive-required' });
    engine.log(
      'warn',
      'session memory reuse skipped (archive required for evicted quotes); falling back to live LLM summary',
    );
    return null;
  }

  const expectedUserMessages = [...memorySelection.active, ...memorySelection.retained];
  const referenceMessages = collectReferenceMessages(session, session.surface?.nodes ?? []);
  const preserved = memorySelection.preserved;
  const archivedFiles = collectArchivedFiles(session, coveredSeqs);
  const childArchiveIds = policy.archiveEnabled && engine.historyToolsAvailable
    ? collectChildArchiveIds(session, coveredSeqs)
    : [];

  const language = match.memory.language ?? (policy.language === 'zh' ? 'zh' : 'en');
  const originalRawText = match.memory.rawText;
  const structure = validateSummaryStructure(originalRawText, { language });
  if (!structure.ok) {
    traceStagePoint('sessionMemoryReuse', { reason: 'structure-invalid', code: structure.code });
    engine.log('warn', `session memory reuse rejected (${structure.code}); falling back to live LLM summary`);
    return null;
  }
  const retired = retiredMemoryPresent(originalRawText, memorySelection);
  if (retired) {
    traceStagePoint('sessionMemoryReuse', { reason: 'retired-memory', seq: retired.seq });
    engine.log(
      'warn',
      `session memory reuse rejected (RETIRED_MEMORY_REINTRODUCED seq=${retired.seq}); falling back to live LLM summary`,
    );
    return null;
  }
  const rawText = materializeUserMessageSection(deduplicateNotes(originalRawText, preserved), preserved, language, { format: structure.format });
  const summaryBlocks = [{ type: 'text', text: rawText }];
  const compiled = validateSummaryStructure(rawText, { language, format: structure.format });
  if (!compiled.ok) {
    traceStagePoint('sessionMemoryReuse', { reason: 'structure-invalid', code: compiled.code });
    engine.log('warn', `session memory reuse rejected (${compiled.code}); falling back to live LLM summary`);
    return null;
  }
  const listed = validateUserMessageSection(compiled.userSectionBody, preserved, { userSectionNumber: compiled.userSectionNumber });
  if (!listed.ok) {
    traceStagePoint('sessionMemoryReuse', { reason: 'user-section-invalid', code: listed.code });
    engine.log('warn', `session memory reuse rejected (${listed.code}); falling back to live LLM summary`);
    return null;
  }

  let lastReinjectMeasured = null;
  const checkpointBlocks = engine._buildSpanCheckpointWithMetadata({
    session,
    shadowedSeqs: coveredSeqs,
    policy,
    compactionId,
    summaryBlocks,
    summaryText: rawText,
    preserved,
    workReport: input.workReport,
    progress: progressSelection,
    shadowedTokenCount,
    shadowedCanonicalBytes,
    archivedFiles,
    childArchiveIds,
    budgetSpec: engine._getBudgetSpec(session, options.budgetSpec),
    suppressTelemetry: true,
    onReinjectMeasured: (info) => { lastReinjectMeasured = info; },
    ...(Number.isFinite(options?.localCheckpointBudgetTokens) && options.localCheckpointBudgetTokens > 0
      ? { localCheckpointBudgetTokens: options.localCheckpointBudgetTokens }
      : {}),
  });

  const verified = verifySessionMemoryReuseGates(engine, {
    session,
    coveredSeqs,
    rawText,
    preserved,
    expectedUserMessages,
    provenanceUserMessages: memorySelection?.provenanceUserMessages ?? expectedUserMessages,
    provenanceRetiredDecisions: memorySelection?.provenanceRetiredDecisions ?? memorySelection?.decisions,
    referenceMessages,
    progressSelection,
    policy,
    compactionId,
    checkpointBlocks,
    shadowedTokenCount,
    shadowedCanonicalBytes,
    localCheckpointBudgetTokens: options?.localCheckpointBudgetTokens ?? null,
  });
  if (!verified) return null;

  const workReport = collectWorkReport(session, coveredSeqs);
  const sourceMemory = {
    progressFacts: progressSourceRefs(progressSelection),
    summaryScope: progressSelection?.scope,
    workReport: workReportRef(workReport),
    memoryRequirements: preservedForSource(memoryRequirements(memorySelection.active)) ?? [],
    memorySources: memorySourceRefs(memorySelection.active, session),
    memoryDecisions: memoryDecisionsForSource(memorySelection.decisions, session),
  };

  const summarized = {
    summary: summaryBlocks,
    rawText,
    modelRawOutput: [{ type: 'text', text: originalRawText }],
    provider: match.memory.provider ?? 'session-memory',
    model: match.memory.model ?? 'cached',
    maxTokens: options.maxTokens ?? policy.maxTokens ?? DEFAULT_CONFIG.maxTokens,
    language,
    usage: match.memory.usage ?? null,
    fromSessionMemory: true,
    sessionMemoryMode: match.mode,
  };

  return {
    compactionId,
    shadowedSeqs: coveredSeqs,
    shadowedTokenCount,
    shadowedTokenPrecision,
    summarized,
    preserved,
    checkpointBlocks,
    memorySelection,
    progressSelection,
    sourceMemory,
    archiveEntries: verified.archiveEntries,
    archivePath: null,
    archivePending: true,
    fromSessionMemory: true,
    sessionMemoryMode: match.mode,
    reinjectMeasurement: lastReinjectMeasured,
  };
}

async function prepareAutoCompaction(engine, agent, session, trigger, signal) {
  engine._restoreState(session);
  const stopped = engine._stopped.has(engine._keyOf(session));
  if (signal?.aborted || isSessionLockBusy(engine, session).busy) return null;
  let pendingContinuation = readPendingContinuation(engine.sessionState, session);
  if (pendingContinuation) {
    await engine.recoverPending(session);
    pendingContinuation = readPendingContinuation(engine.sessionState, session);
  }

  const grossMeasurement = await engine._measure(session);
  if (!grossMeasurement) return null;

  let spec;
  try {
    spec = await engine._resolveSpec(agent, grossMeasurement, signal);
  } catch (error) {
    if (!stopped && !isAbortError(error, signal)) engine._recordFailure(agent, session, error);
    throw error;
  }
  if (!spec) return null;

  const { effectiveMeasurement: measurement } = resolveEffectiveCapacityMeasurement(
    engine,
    session,
    grossMeasurement,
    agent,
  );
  const total = measurement.totalTokens;
  noteDiagnosticMeasurement(grossMeasurement, { thresholdTokens: spec.thresholdTokens });
  if (stopped) {
    const state = engine._restoreState(session);
    if (pendingContinuation || (trigger === 'pressure' && total >= spec.thresholdTokens)) {
      const action = engine.config.pressureBreakerAction ?? 'confirm';
      const bypassed = state?.breakerBypassed === true;
      const canBypass =
        !pendingContinuation &&
        trigger === 'pressure' &&
        total < spec.messageBudgetTokens &&
        (action === 'degrade' || (action === 'confirm' && bypassed));
      if (canBypass) {
        engine.log(
          'warn',
          `pressure compaction skipped under active circuit breaker (action=${action}, bypassed=${bypassed}, total=${total} < budget=${spec.messageBudgetTokens})`,
        );
        return null;
      }
      throw engine._automaticFailure(session, { code: 'COMPACTION_STOPPED' });
    }
    return null;
  }
  if (trigger === 'pressure' && !pendingContinuation) {
    if (total < spec.thresholdTokens) return null;
    if (measurement.precision !== 'priced' && engine.config.debug) {
      engine.log('info', `token measurement is ${measurement.precision} (not exact); total ${total} vs threshold ${spec.thresholdTokens}`);
    }
    if (engine.config.debug) {
      engine.log(
        'info',
        `capacity: window ${spec.contextWindow}, reserved output ${spec.contextWindow - spec.messageBudgetTokens}, ` +
          `message budget ${spec.messageBudgetTokens}, headroom ${spec.messageBudgetTokens - spec.pressureBudgetTokens}, ` +
          `trigger at ${spec.thresholdTokens}, current input ${total}`,
      );
    }
    if (engine.config.minGrowthTokens > 0) {
      const last = engine._lastTotal.get(session);
      const prevThreshold = engine._lastThreshold?.get(session);
      const windowShrank = typeof prevThreshold === 'number' && spec.thresholdTokens < prevThreshold;
      if (
        !windowShrank &&
        typeof last === 'number' &&
        last < spec.thresholdTokens &&
        total < spec.messageBudgetTokens &&
        total - last < engine.config.minGrowthTokens
      ) {
        return null;
      }
    }
    engine._lastThreshold?.set(session, spec.thresholdTokens);
  }

  engine._assertNoActiveBiliConflict(session, trigger);

  const initialReductionTarget = Math.min(spec.thresholdTokens - 1, Math.floor(measurement.totalTokens * (1 - (spec.policy.minimumReductionRatio ?? 0.2))));
  noteDiagnosticMeasurement(measurement, { thresholdTokens: spec.thresholdTokens, targetTokens: initialReductionTarget });
  const entryTurn = inspectCompactionEntryState(session).openTurn;
  const initialSurfaceNodes = session.surface?.nodes ?? [];
  if (!pendingContinuation && trigger === 'pressure' && total < spec.messageBudgetTokens && !spec.policy.continuationEnabled) {
    let weaveCheckpoints = 0;
    let shrinkableNonCheckpoint = 0;
    for (let i = 0; i < initialSurfaceNodes.length; i += 1) {
      const seq = initialSurfaceNodes[i];
      if (i === 0 && systemHead(session, seq)) continue;
      const ev = session.eventAt(seq);
      if (isExternalFoldEvent(ev, session) || isExternalScriptCheckpoint(ev)) continue;
      if (ev?.type === 'user/message' && ev?.data?.source?.kind === COMPACT_CHECKPOINT_KIND) weaveCheckpoints += 1;
      else shrinkableNonCheckpoint += 1;
    }
    if (weaveCheckpoints <= 1 && shrinkableNonCheckpoint === 0) {
      traceStagePoint('secondaryPrecheck', { precheck: true, reason: 'checkpoint-only', checkpointCount: weaveCheckpoints });
      engine.log('info', 'pressure compaction skipped: surface has only the latest checkpoint with no new shrinkable history');
      return null;
    }
  }

  if (engine._disposed || signal?.aborted || isSessionLockBusy(engine, session).busy) return null;

  engine._busy.add(session);
  try {
    engine._agentBySession.set(session, agent);
    if (trigger === 'context-overflow' || pendingContinuation || spec.policy?.sessionMemoryEnabled !== true) {
      engine.sessionMemory?.cancel?.(session.id);
    }
    let initialTargetRange = pendingContinuation
      ? { start: pendingContinuation.seqs[0], end: pendingContinuation.seqs.at(-1) }
      : (selectCachePreservingRange(session, measurement, spec.retainTokens, spec.policy, initialReductionTarget, { spec, protectOpenTurn: true }) ??
          selectCompactableRange(session, measurement, spec.retainTokens, { alignToCompletedAssistantBoundary: true, ...openTurnRangeOptions(measurement, spec, initialReductionTarget) }));
    if (!initialTargetRange) {
      try { initialTargetRange = selectContinuationRange(session); } catch { initialTargetRange = null; }
    }
    const preHookResult = await engine._runPreCompactHook({
      session,
      trigger,
      manual: false,
      focusInstruction: '',
      totalTokens: measurement.totalTokens,
      range: initialTargetRange,
      continuation: Boolean(pendingContinuation),
      signal,
    });
    if (preHookResult.cancelled) {
      engine._busy.delete(session);
      return null;
    }
    const initialTargetSeqs = initialTargetRange
      ? initialSurfaceNodes.slice(initialSurfaceNodes.indexOf(initialTargetRange.start), initialSurfaceNodes.indexOf(initialTargetRange.end) + 1)
      : initialSurfaceNodes.filter((seq, idx) => !(idx === 0 && systemHead(session, seq)));
    return {
      measurement,
      spec,
      pendingContinuation,
      initialReductionTarget,
      entryTurn,
      preHookResult,
      initialTargetRange,
      initialTargetSeqs,
    };
  } catch (err) {
    engine._busy.delete(session);
    throw err;
  }
}

async function runAutoStage1Masking(
  engine,
  {
    agent,
    session,
    spec,
    trigger,
    pendingContinuation,
    currentMeasurement,
    initialReductionTarget,
    initialTargetRange,
    initialTargetSeqs,
    effectiveFocus,
    additionalContext,
    progressScope,
    runSignal,
  },
) {
  let measurement = currentMeasurement;
  let reductionTarget = initialReductionTarget;
  let skipStage1ForSessionMemory = false;
  const stage1ToggleEnabled =
    spec.policy.observationMaskingEnabled !== false || spec.policy.microcompactEnabled !== false;
  const stage1Capable = Boolean(stage1ToggleEnabled && spec.policy.archiveEnabled && engine.historyToolsAvailable);
  if (trigger === 'pressure' && !pendingContinuation && spec.policy?.sessionMemoryEnabled === true && !effectiveFocus) {
    const preview = stage1Capable
      ? estimateStage1Sweep({
          session,
          measurement,
          retainTokens: spec.retainTokens,
          policy: spec.policy,
          spec,
          mode: 'pressure',
          compactionId: 'preview-mask-check',
          previewOnly: true,
        })
      : null;
    if (preview?.sufficient) {
      traceStagePoint('sessionMemorySkip', {
        reason: 'stage1-sufficient',
        tokens: measurement.totalTokens,
        saved: preview.estimatedTotalSaved,
        target: preview.watermarks.exitCeiling,
      });
      engine.sessionMemory?.cancel?.(session.id);
    } else {
      if (engine.sessionMemory?.inFlight?.has?.(session.id)) {
        await engine._awaitOrCancelSessionMemory(session, spec.policy, runSignal, {
          trigger,
          continuation: false,
          focusInstruction: effectiveFocus,
          additionalContext,
          expectedStartSeq: initialTargetRange?.start,
        });
      }
      if (
        initialTargetSeqs.length > 0 &&
        engine.sessionMemory?.matchForSpan?.(session, initialTargetSeqs, spec.policy, { allowPrefixSplit: true })
      ) {
        skipStage1ForSessionMemory = true;
      }
    }
  }
  if (!skipStage1ForSessionMemory && !pendingContinuation && stage1Capable) {
    const stage1StartTokens = measurement?.totalTokens ?? 0;
    const { lowWatermark, exitCeiling } = resolveStage1Watermarks(spec);
    const flushSession = typeof engine.ctx.sessions?.flush === 'function' ? (targetSession) => engine._flushSession(targetSession) : null;
    let totalMaskedCount = 0;
    let totalMaskedSaved = 0;
    let lastMasked = null;
    const maskedIds = [];
    for (let maskPass = 0; maskPass < 6; maskPass += 1) {
      runSignal?.throwIfAborted?.();
      const sweep = estimateStage1Sweep({
        session,
        measurement,
        retainTokens: spec.retainTokens,
        policy: spec.policy,
        spec,
        mode: 'pressure',
        compactionId: nextCompactionId(),
      });
      if (!sweep.hasCandidates) break;
      if (maskPass === 0 && trigger === 'pressure') {
        if (!sweep.shouldEnter) break;
      } else if (maskPass > 0 && measurement.totalTokens <= lowWatermark) {
        break;
      }
      const activePlan = sweep.microPlan ?? sweep.maskPlan;
      const commitStage1 = sweep.microPlan ? commitMicrocompact : commitObservationMask;
      engine._trackUpdate(session, {
        phase: 'masking',
        overallPercent: Math.min(11, 6 + maskPass),
        maskedCount: totalMaskedCount,
        maskedTokensSaved: totalMaskedSaved,
        overallProcessedTokens: totalMaskedSaved,
        currentTokens: measurement.totalTokens,
        targetTokens: lowWatermark,
      });
      let masked;
      try {
        masked = await commitStage1({
          session,
          plan: activePlan,
          archive: engine.archive,
          log: (level, msg) => engine.log(level, msg),
          flushSession,
          signal: runSignal,
        });
      } catch (error) {
        if (!isAbortError(error, runSignal)) engine._recordFailure(agent, session, error);
        throw error;
      }
      if (!masked) break;
      engine._invalidateSessionMemory(
        session.id,
        Array.isArray(masked.maskedSeqs) && masked.maskedSeqs.length > 0
          ? { session, affectedSeqs: masked.maskedSeqs, reason: 'stage1-mask' }
          : { force: true, reason: 'stage1-mask' },
      );
      lastMasked = masked;
      maskedIds.push(masked.compactionId);
      totalMaskedCount += activePlan.targets.length;
      totalMaskedSaved += masked.shadowedTokenCount ?? activePlan.totalTokensSaved;
      const prevTokens = measurement.totalTokens;
      const rawAfterMask = await engine._measure(session);
      const afterMask = effectiveView(engine, session, rawAfterMask, agent);
      if (!afterMask) break;
      measurement = afterMask;
      engine._lastTotal.set(session, afterMask.totalTokens);
      reductionTarget = Math.min(
        spec.thresholdTokens - 1,
        Math.floor(measurement.totalTokens * (1 - (spec.policy.minimumReductionRatio ?? 0.2))),
      );
      noteDiagnosticMeasurement(measurement, { thresholdTokens: spec.thresholdTokens, targetTokens: reductionTarget });
      engine._trackUpdate(session, {
        phase: 'masking',
        overallPercent: Math.min(12, 7 + maskPass),
        maskedCount: totalMaskedCount,
        maskedTokensSaved: totalMaskedSaved,
        overallProcessedTokens: totalMaskedSaved,
        currentTokens: afterMask.totalTokens,
        targetTokens: lowWatermark,
      });
      if (afterMask.totalTokens >= prevTokens) break;
      if (measurement.totalTokens <= lowWatermark) break;
    }
    if (
      totalMaskedCount > 0 &&
      lastMasked &&
      measurement.totalTokens <= exitCeiling &&
      measurement.totalTokens < spec.messageBudgetTokens
    ) {
      const earlyBase = maskedIds.length > 1
        ? { ...lastMasked, compactionIds: maskedIds, shadowedTokenCount: totalMaskedSaved }
        : lastMasked;
      const earlyBefore = stage1StartTokens > 0 ? stage1StartTokens : (measurement.totalTokens + totalMaskedSaved);
      const earlyRatio = measurement.totalTokens > 0 && earlyBefore > 0 ? Number((earlyBefore / measurement.totalTokens).toFixed(2)) : 1;
      const earlyReturn = {
        ...earlyBase,
        beforeTokens: earlyBefore,
        afterTokens: measurement.totalTokens,
        compressionRatio: earlyRatio,
        checkpointBreakdownBytes: { proseBytes: 0, verbatimUserBytes: 0, reinjectBytes: 0, metadataBytes: 0 },
        stagePath: 's1-mask',
        summaryInputMode: 'none',
        auditRejectCount: 0,
        auditFallbackUsed: false,
      };
      traceStagePoint('compactionTelemetry', {
        stagePath: 's1-mask',
        summaryInputMode: 'none',
        beforeTokens: earlyBefore,
        afterTokens: measurement.totalTokens,
        compressionRatio: earlyRatio,
        proseBytes: 0,
        verbatimUserBytes: 0,
        reinjectBytes: 0,
        metadataBytes: 0,
        auditRejectCount: 0,
        auditFallbackUsed: false,
      });
      noteDiagnosticMeasurement(earlyReturn, { stage: 'telemetry' });
      return {
        hasEarlyReturn: true,
        earlyReturn,
      };
    }
    if (totalMaskedCount > 0) {
      const postMaskNodes = session.surface?.nodes ?? [];
      const postMaskRange =
        selectCachePreservingRange(session, measurement, spec.retainTokens, spec.policy, reductionTarget, { spec, protectOpenTurn: true }) ??
        selectCompactableRange(session, measurement, spec.retainTokens, { alignToCompletedAssistantBoundary: true, ...openTurnRangeOptions(measurement, spec, reductionTarget) });
      const postMaskSeqs = postMaskRange
        ? postMaskNodes.slice(postMaskNodes.indexOf(postMaskRange.start), postMaskNodes.indexOf(postMaskRange.end) + 1)
        : postMaskNodes.filter((seq, idx) => !(idx === 0 && systemHead(session, seq)));
      engine._syncProgressScopeAfterMask(progressScope, session, postMaskSeqs, totalMaskedSaved);
    }
  }
  return { hasEarlyReturn: false, currentMeasurement: measurement, reductionTarget };
}

function estimateRetainedTailTokens(session, measured) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes) || !measured || typeof measured !== 'object') return null;
  const tokensBySeq = new Map();
  if (measured.pricedBySeq instanceof Map) {
    for (const [seq, tokens] of measured.pricedBySeq) {
      if (typeof seq === 'number' && Number.isFinite(tokens) && tokens >= 0) tokensBySeq.set(seq, tokens);
    }
  }
  if (Array.isArray(measured.nodes)) {
    for (const node of measured.nodes) {
      if (node && typeof node === 'object' && typeof node.seq === 'number' && typeof node.tokens === 'number' && Number.isFinite(node.tokens) && node.tokens >= 0) {
        tokensBySeq.set(node.seq, node.tokens);
      }
    }
  }
  if (Array.isArray(measured.pricedNodes)) {
    for (const node of measured.pricedNodes) {
      if (node && typeof node === 'object' && typeof node.seq === 'number' && typeof node.tokens === 'number' && Number.isFinite(node.tokens) && node.tokens >= 0) {
        tokensBySeq.set(node.seq, node.tokens);
      }
    }
  }
  const firstIdx = nodes.length > 0 && systemHead(session, nodes[0]) !== undefined ? 1 : 0;
  let tailStartIdx = firstIdx;
  for (let i = nodes.length - 1; i >= firstIdx; i -= 1) {
    const event = typeof session?.eventAt === 'function' ? session.eventAt(nodes[i]) : undefined;
    if (
      event?.type === 'compact/checkpoint' ||
      event?.data?.source?.kind === 'compact-checkpoint' ||
      event?.data?.message?.source?.kind === 'compact-checkpoint'
    ) {
      tailStartIdx = i + 1;
      break;
    }
  }
  if (tailStartIdx >= nodes.length) return tailStartIdx > firstIdx ? 0 : null;
  let sum = 0;
  let counted = 0;
  for (let i = tailStartIdx; i < nodes.length; i += 1) {
    const t = tokensBySeq.get(nodes[i]);
    if (typeof t === 'number' && Number.isFinite(t) && t >= 0) {
      sum += t;
      counted += 1;
    }
  }
  return counted > 0 ? Math.max(0, Math.round(sum)) : null;
}

function buildCapacityBlockedMeta(session, spec, state, measured, capacityReason) {
  const nonNegInt = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
  const measuredTokens = nonNegInt(measured?.totalTokens);
  const targetTokens = nonNegInt(state?.reductionTarget);
  const messageBudgetTokens = nonNegInt(spec?.messageBudgetTokens);
  const thresholdTokens = nonNegInt(spec?.thresholdTokens);
  const retainTokens = nonNegInt(spec?.retainTokens);
  const retainedTailTokens = estimateRetainedTailTokens(session, measured);
  const minRed = spec?.policy?.minimumReductionRatio;
  return {
    capacityReason,
    ...(measuredTokens !== null ? { measuredTokens } : {}),
    ...(targetTokens !== null ? { targetTokens } : {}),
    ...(messageBudgetTokens !== null ? { messageBudgetTokens } : {}),
    ...(thresholdTokens !== null ? { thresholdTokens } : {}),
    ...(retainTokens !== null ? { retainTokens } : {}),
    ...(retainedTailTokens !== null ? { retainedTailTokens } : {}),
    ...(typeof minRed === 'number' && Number.isFinite(minRed) && minRed >= 0 && minRed <= 1
      ? { minimumReductionRatio: minRed }
      : {}),
    committedChunks: Array.isArray(state?.chunkResults) ? state.chunkResults.length : 0,
  };
}

function finishAutoBatch(engine, session, spec, state, measured, batchCause = null) {
  const canSwitchToContinuation = Boolean(
    spec.policy.continuationEnabled && spec.policy.archiveEnabled && engine.historyToolsAvailable,
  );
  if (state.lastResult && measured && measured.totalTokens < spec.messageBudgetTokens && measured.totalTokens > state.reductionTarget) {
    const surfaceNodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
    const firstIdx = surfaceNodes.length > 0 && systemHead(session, surfaceNodes[0]) ? 1 : 0;
    if (
      batchCause === null &&
      state.trigger === 'pressure' &&
      measured.totalTokens < spec.thresholdTokens &&
      findOpenTurnSurfaceStartIndex(session, surfaceNodes, firstIdx) !== null
    ) {
      traceStagePoint('autoBatchSoftTargetDeferred', {
        reason: 'open-turn-below-threshold',
        measuredTokens: measured.totalTokens,
        targetTokens: state.reductionTarget,
        thresholdTokens: spec.thresholdTokens,
        messageBudgetTokens: spec.messageBudgetTokens,
      });
      engine.log(
        'warn',
        `compaction soft reduction target unmet with open turn (${measured.totalTokens} > ${state.reductionTarget}, below threshold ${spec.thresholdTokens}); keeping committed prefix without continuation`,
      );
      if (state.resumableJob) {
        try { clearResumableCompaction(engine.sessionState, session.id); } catch {}
        state.resumableJob = null;
      }
      return state.lastResult;
    }
    if (canSwitchToContinuation) {
      throw Object.assign(new Error('Compaction leaves too little headroom for stable prefix reuse; switching to bounded continuation.'), {
        code: 'COMPACTION_CAPACITY_BLOCKED',
        softCapacityTarget: batchCause === null,
        softFallbackResult: state.lastResult,
        ...buildCapacityBlockedMeta(session, spec, state, measured, 'reduction-target-not-met'),
        ...(batchCause ? { cause: batchCause } : {}),
      });
    }
    traceStagePoint('autoBatchSoftTargetDeferred', {
      reason: 'reduction-target-not-met',
      measuredTokens: measured.totalTokens,
      targetTokens: state.reductionTarget,
      messageBudgetTokens: spec.messageBudgetTokens,
    });
    engine.log(
      'warn',
      `compaction soft reduction target unmet (${measured.totalTokens} > ${state.reductionTarget}, within message budget ${spec.messageBudgetTokens}); continuing non-fatally`,
    );
    if (state.resumableJob) {
      try { clearResumableCompaction(engine.sessionState, session.id); } catch {}
      state.resumableJob = null;
    }
    return state.lastResult;
  }
  if (measured && (measured.totalTokens >= spec.messageBudgetTokens || (canSwitchToContinuation && measured.totalTokens >= spec.thresholdTokens))) {
    const overMessageBudget = measured.totalTokens >= spec.messageBudgetTokens;
    const limitDesc = overMessageBudget
      ? `${spec.messageBudgetTokens} message budget`
      : `${spec.thresholdTokens} compaction threshold (message budget ${spec.messageBudgetTokens})`;
    const suffix = batchCause?.message ? ` (cause: ${batchCause.message})` : '';
    const error = new Error(
      `compaction cannot fit the next main request: ${measured.totalTokens} estimated input tokens >= ${limitDesc}; ${state.chunkResults.length} chunks committed, remaining history retained; use /compact or a larger-capacity target${suffix}`,
    );
    error.code = 'COMPACTION_CAPACITY_BLOCKED';
    error.compactionIds = [...state.chunkResults, ...state.foldResults].flatMap((r) => r.compactionIds ?? [r.compactionId]);
    Object.assign(
      error,
      buildCapacityBlockedMeta(session, spec, state, measured, overMessageBudget ? 'over-message-budget' : 'over-threshold'),
    );
    if (!overMessageBudget && batchCause === null) {
      error.softCapacityTarget = true;
      error.softFallbackResult = state.lastResult ?? null;
    }
    if (batchCause) error.cause = batchCause;
    throw error;
  }
  if (measured && measured.totalTokens < spec.messageBudgetTokens && measured.totalTokens >= spec.thresholdTokens && !canSwitchToContinuation) {
    traceStagePoint('autoBatchSoftTargetDeferred', {
      reason: 'over-threshold',
      measuredTokens: measured.totalTokens,
      thresholdTokens: spec.thresholdTokens,
      messageBudgetTokens: spec.messageBudgetTokens,
    });
    engine.log(
      'warn',
      `compaction still above soft threshold (${measured.totalTokens} >= ${spec.thresholdTokens}, within message budget ${spec.messageBudgetTokens}) without continuation; continuing non-fatally`,
    );
  }
  if (state.resumableJob) {
    try { clearResumableCompaction(engine.sessionState, session.id); } catch {}
    state.resumableJob = null;
  }
  if (!state.lastResult && session?.id) engine.progressTracker?.clear?.(session.id);
  return state.lastResult;
}

export const DEFAULT_DYNAMIC_CHECKPOINT_ESTIMATE = true;

function measureSeqsTokens(engine, session, measured, seqs) {
  const bySeq = new Map();
  if (measured?.pricedBySeq instanceof Map) {
    for (const [seq, tok] of measured.pricedBySeq) {
      if (typeof seq === 'number' && Number.isFinite(tok) && tok >= 0) bySeq.set(seq, tok);
    }
  }
  for (const list of [measured?.nodes, measured?.pricedNodes]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item && typeof item === 'object' && typeof item.seq === 'number') {
        const tok = item.tokens ?? item.heuristicTokens;
        if (typeof tok === 'number' && Number.isFinite(tok) && tok >= 0) bySeq.set(item.seq, tok);
      }
    }
  }
  let sum = 0;
  for (const seq of seqs) {
    const tok = bySeq.get(seq);
    sum += typeof tok === 'number' ? tok : engine._shadowedTokens(session, [seq]);
  }
  return Math.max(0, Math.round(sum));
}

function resolveFeasibleLocalBudget({
  session,
  spanSeqs,
  spanTokens,
  freshTotalTokens,
  reductionTarget,
  policy,
  spec,
  precomputedSelection = null,
}) {
  if (!Number.isFinite(reductionTarget) || !Number.isFinite(spanTokens) || spanTokens <= 0) return null;
  const unreplacedTokens = Math.max(0, freshTotalTokens - spanTokens);
  const localBudget = Math.max(0, Math.floor(reductionTarget - unreplacedTokens));
  if (!(localBudget > 0 && localBudget < spanTokens)) return null;
  const { deterministicRequiredTokens } = estimateDynamicCheckpointComponents(
    session,
    spanSeqs,
    policy,
    0,
    precomputedSelection,
    spec,
  );
  const rawMinFeasible = Math.max(1200, deterministicRequiredTokens + 450);
  const minFeasibleLocalBudget =
    spanTokens < 2400
      ? Math.min(rawMinFeasible, Math.floor(spanTokens * 0.75))
      : rawMinFeasible;
  return localBudget >= minFeasibleLocalBudget ? localBudget : null;
}

const DYNAMIC_FALLBACK_BLOCKING_FAILURE_CODES = new Set([
  'CONSTRAINT_LOST',
  'CONSTRAINT_POLARITY_LOST',
  'PROVENANCE_VIOLATION',
  'PROGRESS_FACT_CONFLICT',
  'ABORTED',
]);

export function matchDynamicNotSmallerError(error) {
  if (error?.code === 'SUMMARY_NOT_SMALLER') {
    return { matched: true, localTargetExceeded: Boolean(error?.localTargetExceeded) };
  }
  if (
    error?.code === 'SUMMARY_ALL_FAILED' &&
    Array.isArray(error.failures) &&
    error.failures.some((f) => f?.code === 'SUMMARY_NOT_SMALLER') &&
    !error.failures.some((f) => DYNAMIC_FALLBACK_BLOCKING_FAILURE_CODES.has(f?.code))
  ) {
    const localTargetExceeded = Boolean(
      (error.cause?.code === 'SUMMARY_NOT_SMALLER' && error.cause?.localTargetExceeded) ||
        error.failures.some(
          (f) =>
            f?.code === 'SUMMARY_NOT_SMALLER' &&
            (f?.localTargetExceeded || /exceeds local target budget/i.test(String(f?.message ?? ''))),
        ),
    );
    return { matched: true, localTargetExceeded };
  }
  return { matched: false, localTargetExceeded: false };
}

async function runAutoSingleChunkAndFold(
  engine,
  {
    agent,
    session,
    spec,
    trigger,
    runSignal,
    cancelController,
    fresh,
    range,
    pendingBefore,
    capacityContext,
    maxAttempts,
    maxWaves,
    foldThreshold,
    canFallbackContinuation,
    effectiveFocus,
    additionalContext,
    softenCoverageForFocus,
    syncAutoResumable,
    singleSpanAutoBudget = null,
    dynamicEstimateUsed = false,
    cacheRangeSelected = false,
    retainTokens = spec.retainTokens,
    state,
  },
) {
  let chunkResult;
  let madeProgress = false;
  try {
    chunkResult = await engine._compactRegionCore(range.start, range.end, agent, runSignal, {
      manual: false,
      trigger,
      maxTokens: spec.maxTokens,
      policy: spec.policy,
      budgetSpec: spec,
      capacityContext,
      ...(singleSpanAutoBudget ? { singleSpanAutoBudget } : {}),
      ...(effectiveFocus ? { focusInstruction: effectiveFocus } : {}),
      ...(additionalContext ? { additionalContext } : {}),
      softenCoverageForFocus,
      deferCapacityFailureRecord: canFallbackContinuation,
    });
    if (chunkResult) {
      state.chunkResults.push(chunkResult);
      if (typeof chunkResult.replacementSeq === 'number') {
        state.batchCheckpointSeqs.push(chunkResult.replacementSeq);
      }
      state.lastResult = combineBatchResults(state.chunkResults, state.foldResults);
      const liveNow = new Set(session.surface.nodes);
      state.pendingOriginals = state.pendingOriginals.filter((seq) => liveNow.has(seq));
      madeProgress = state.pendingOriginals.length < pendingBefore;
      syncAutoResumable(state.pendingOriginals, state.chunkResults.length, state.waveCount, state.batchCheckpointSeqs);
    }
  } catch (error) {
    const dynamicNotSmaller = matchDynamicNotSmallerError(error);
    if (
      dynamicEstimateUsed &&
      cacheRangeSelected &&
      !error?.surfaceMutated &&
      dynamicNotSmaller.matched &&
      !runSignal?.aborted &&
      !state.disableDynamicEstimate
    ) {
      const fullRange = selectCompactableRange(
        session,
        fresh,
        retainTokens,
        state.openTurnProtectionRelaxed
          ? { alignToCompletedAssistantBoundary: true }
          : { alignToCompletedAssistantBoundary: true, ...openTurnRangeOptions(fresh, spec, state.reductionTarget) },
      );
      if (fullRange && (fullRange.start !== range.start || fullRange.end !== range.end)) {
        traceStagePoint('cacheDynamicFallback', {
          reason: dynamicNotSmaller.localTargetExceeded ? 'local-budget-exceeded' : 'not-smaller',
          localCheckpointBudgetTokens: singleSpanAutoBudget?.localCheckpointBudgetTokens ?? null,
        });
        engine.log(
          'warn',
          `dynamic checkpoint estimate range ${range.start}-${range.end} did not shrink enough (${error.message}); falling back to full range`,
        );
        state.disableDynamicEstimate = true;
        state.pendingOriginals = undefined;
        return { done: false };
      }
    }

function attachAutoPartialCommitFields(err, { session, state, fallbackCauseCode = null, retryableOverride = null }) {
  if (!err || typeof err !== 'object' || !Array.isArray(state?.chunkResults) || state.chunkResults.length === 0) {
    return err;
  }
  const liveNodes = new Set(session?.surface?.nodes ?? []);
  const remainingSeqsCount = Array.isArray(state.pendingOriginals)
    ? state.pendingOriginals.filter((seq) => liveNodes.has(seq)).length
    : 0;
  const causeCode =
    typeof fallbackCauseCode === 'string' && fallbackCauseCode
      ? fallbackCauseCode
      : (typeof err.causeCode === 'string' && err.causeCode ? err.causeCode : (typeof err.code === 'string' && err.code ? err.code : null));
  err.partialCommit = true;
  err.committedChunks = state.chunkResults.length;
  err.remainingSeqsCount = remainingSeqsCount;
  err.causeCode = causeCode;
  err.retryable = retryableOverride !== null ? retryableOverride : causeCode !== 'RECOVERY_REQUIRED';
  if (!Array.isArray(err.compactionIds) || err.compactionIds.length === 0) {
    err.compactionIds = [...state.chunkResults, ...state.foldResults].flatMap((r) => r.compactionIds ?? [r.compactionId]);
  }
  return err;
}

    if (runSignal?.aborted) {
      if (state.resumableJob) {
        engine._persistResumableInterrupted(session, state.resumableJob, error, runSignal, {
          userCancelled: cancelController.signal.aborted,
        });
      }
      if (cancelController.signal.aborted) {
        attachAutoPartialCommitFields(error, { session, state, fallbackCauseCode: error?.code ?? 'cancelled', retryableOverride: true });
        throw error;
      }
      return { done: true, result: state.lastResult };
    }
    const message = error?.message ?? String(error);
    if (/not a balanced boundary|not found in surface/.test(message)) {
      engine.log('warn', `range rejected by the surface (${message}); keeping remaining history`);
      return { done: true, result: finishAutoBatch(engine, session, spec, state, await engine._measure(session)) };
    }
    if (error?.code === 'RECOVERY_REQUIRED') {
      attachAutoPartialCommitFields(error, { session, state, fallbackCauseCode: 'RECOVERY_REQUIRED', retryableOverride: false });
      throw error;
    }
    try {
      finishAutoBatch(engine, session, spec, state, effectiveView(engine, session, await engine._measure(session), agent), error);
    } catch (blocked) {
      blocked.cause = error;
      if (error?._deferredFailureRecord) blocked._deferredFailureRecord = true;
      attachAutoPartialCommitFields(blocked, {
        session,
        state,
        fallbackCauseCode: error?.code ?? blocked?.code ?? null,
        retryableOverride: blocked?.code !== 'RECOVERY_REQUIRED' && error?.code !== 'RECOVERY_REQUIRED',
      });
      throw blocked;
    }
    if (state.chunkResults.length) {
      const rawCauseCode = typeof error?.code === 'string' && error.code ? error.code : null;
      error.message = `${state.chunkResults.length} summary chunk(s) committed; remaining history retained: ${error.message}`;
      error.compactionIds = [...state.chunkResults, ...state.foldResults].flatMap((r) => r.compactionIds ?? [r.compactionId]);
      attachAutoPartialCommitFields(error, { session, state, fallbackCauseCode: rawCauseCode });
    }
    throw error;
  }

  const after = effectiveView(engine, session, await engine._measure(session), agent);
  if (!after) return { done: true, result: state.lastResult };
  engine._lastTotal.set(session, after.totalTokens);
  engine._trackUpdate(session, { currentTokens: after.totalTokens, stream: null, retryReasonCode: null });
  if (
    after.totalTokens <= state.reductionTarget ||
    (after.totalTokens < spec.thresholdTokens && (!state.pendingOriginals.length || !madeProgress))
  ) {
    return { done: true, result: finishAutoBatch(engine, session, spec, state, after) };
  }

  const liveSet = new Set(session.surface.nodes);
  const rawRemaining = Array.isArray(state.pendingOriginals) && state.pendingOriginals.some((seq) => liveSet.has(seq));
  const serialFoldThreshold = Math.max(
    foldThreshold,
    resolveBulkFoldThreshold(
      spec.policy,
      state.chunkResults.length + estimateBulkChunkCount(session, state.pendingOriginals, spec.policy, capacityContext.current),
    ),
  );
  if (state.batchCheckpointSeqs.length >= serialFoldThreshold && rawRemaining && state.waveCount < maxWaves && state.attempts < maxAttempts) {
    state.waveCount += 1;
    const folded = await engine._tryHierarchicalFold({
      session,
      agent,
      signal: runSignal,
      batchCheckpointSeqs: state.batchCheckpointSeqs,
      policy: spec.policy,
      budgetSpec: spec,
      manual: false,
      maxTokens: spec.maxTokens,
      capacityContext,
      waveIndex: state.waveCount,
      focusInstruction: effectiveFocus,
      additionalContext,
      softenCoverageForFocus,
    });
    if (folded) {
      state.foldResults.push(folded);
      state.batchCheckpointSeqs = typeof folded.replacementSeq === 'number' ? [folded.replacementSeq] : [];
      state.lastResult = combineBatchResults(state.chunkResults, state.foldResults);
      syncAutoResumable(state.pendingOriginals, state.chunkResults.length, state.waveCount, state.batchCheckpointSeqs);
      const afterFold = effectiveView(engine, session, await engine._measure(session), agent);
      if (afterFold) {
        engine._lastTotal.set(session, afterFold.totalTokens);
        engine._trackUpdate(session, { currentTokens: afterFold.totalTokens, stream: null, retryReasonCode: null });
        if (
          afterFold.totalTokens <= state.reductionTarget ||
          (afterFold.totalTokens < spec.thresholdTokens && !state.pendingOriginals.length)
        ) {
          return { done: true, result: finishAutoBatch(engine, session, spec, state, afterFold) };
        }
      }
    } else {
      state.batchCheckpointSeqs = [];
    }
  }
  return { done: false };
}

function canAttemptOpenTurnRescue(spec, engine) {
  return (
    spec.policy.archiveEnabled !== false &&
    spec.policy.observationMaskingEnabled !== false &&
    Boolean(engine.historyToolsAvailable)
  );
}

/**
 * Oldest-first Stage-1 observation mask rescue for over-threshold open-turn
 * tool bursts: runs with `preserveNewest` ahead of Stage-2 relaxation, and
 * falls back to full rescue before escalating to zero-tail continuation.
 */
async function tryOpenTurnToolRescue(
  engine,
  {
    agent,
    session,
    spec,
    fresh,
    currentSurfaceNodes,
    openTurnIdx,
    runSignal,
    state,
    preserveNewest = false,
    finishWhenStillOverThreshold = true,
  },
) {
  if (preserveNewest) state.openTurnOldToolRescueAttempted = true;
  else state.openTurnToolRescueAttempted = true;

  const openToolSeqs = [];
  for (let i = openTurnIdx; i < currentSurfaceNodes.length; i += 1) {
    const seq = currentSurfaceNodes[i];
    const ev = typeof session?.eventAt === 'function' ? session.eventAt(seq) : undefined;
    if (
      ev?.type === 'tool/result' &&
      ev.data?.message?.isError !== true &&
      ev.data?.isError !== true
    ) {
      openToolSeqs.push(seq);
    }
  }
  if (preserveNewest) {
    if (openToolSeqs.length < 2) return { handled: false };
  } else if (openToolSeqs.length === 0) {
    return { handled: false };
  }

  const candidateSeqs = preserveNewest ? openToolSeqs.slice(0, -1) : openToolSeqs;
  const fullPlan = planObservationMask(session, fresh, 0, {
    compactionId: nextCompactionId(),
    onlySeqs: new Set(candidateSeqs),
    thresholdChars: spec.policy.observationMaskThresholdChars,
    headChars: spec.policy.observationMaskHeadChars,
    tailChars: spec.policy.observationMaskTailChars,
  });
  if (!fullPlan || !Array.isArray(fullPlan.targets) || fullPlan.targets.length === 0) {
    return { handled: false };
  }

  const selectedTargets = [];
  let accSaved = 0;
  for (const target of fullPlan.targets) {
    selectedTargets.push(target);
    accSaved += target.savedTokens;
    if (fresh.totalTokens - accSaved < spec.thresholdTokens) break;
  }
  const rescuePlan = {
    ...fullPlan,
    targets: selectedTargets,
    totalTokensSaved: accSaved,
    range: { start: selectedTargets[0].seq, end: selectedTargets.at(-1).seq },
  };

  const flushSession =
    typeof engine.ctx.sessions?.flush === 'function'
      ? (targetSession) => engine._flushSession(targetSession)
      : null;
  let masked = null;
  try {
    masked = await commitObservationMask({
      session,
      plan: rescuePlan,
      archive: engine.archive,
      log: (level, msg) => engine.log(level, msg),
      flushSession,
      signal: runSignal,
    });
  } catch (error) {
    if (!isAbortError(error, runSignal)) engine._recordFailure(agent, session, error);
    throw error;
  }
  if (!masked) return { handled: false };

  engine._invalidateSessionMemory(
    session.id,
    Array.isArray(masked.maskedSeqs) && masked.maskedSeqs.length > 0
      ? { session, affectedSeqs: masked.maskedSeqs, reason: 'stage1-mask' }
      : { force: true, reason: 'stage1-mask' },
  );
  const rawAfterRescue = await engine._measure(session);
  const afterRescue = effectiveView(engine, session, rawAfterRescue, agent);
  const afterTokens =
    afterRescue?.totalTokens ??
    Math.max(0, fresh.totalTokens - (masked.shadowedTokenCount ?? accSaved));
  if (afterRescue) {
    engine._lastTotal.set(session, afterRescue.totalTokens);
    engine._trackUpdate(session, { currentTokens: afterRescue.totalTokens, stream: null, retryReasonCode: null });
  }
  traceStagePoint('openTurnToolRescueCommitted', {
    count: masked.maskedSeqs.length,
    beforeTokens: fresh.totalTokens,
    afterTokens,
    thresholdTokens: spec.thresholdTokens,
  });

  const rescueResult = {
    ...masked,
    beforeTokens: fresh.totalTokens,
    afterTokens,
    compressionRatio:
      afterTokens > 0 && fresh.totalTokens > 0
        ? Number((fresh.totalTokens / afterTokens).toFixed(2))
        : 1,
    checkpointBreakdownBytes: { proseBytes: 0, verbatimUserBytes: 0, reinjectBytes: 0, metadataBytes: 0 },
    stagePath: 's1-mask',
    summaryInputMode: 'none',
    auditRejectCount: 0,
    auditFallbackUsed: false,
  };
  state.chunkResults.push(rescueResult);
  state.lastResult = combineBatchResults(state.chunkResults, state.foldResults);
  const belowSafeThreshold = Boolean(
    afterRescue &&
      afterRescue.totalTokens < spec.thresholdTokens &&
      (!Number.isFinite(spec?.messageBudgetTokens) || afterRescue.totalTokens < spec.messageBudgetTokens),
  );
  if (belowSafeThreshold) {
    if (state.resumableJob) {
      try { clearResumableCompaction(engine.sessionState, session.id); } catch {}
      state.resumableJob = null;
    }
    return { handled: true, result: state.lastResult };
  }
  if (!finishWhenStillOverThreshold) {
    return { handled: false, mutated: true, afterRescue: afterRescue ?? fresh };
  }
  return { handled: true, result: finishAutoBatch(engine, session, spec, state, afterRescue ?? fresh) };
}

async function runAutoSummaryBatchLoop(
  engine,
  {
    agent,
    session,
    spec,
    trigger,
    currentMeasurement,
    progressScope,
    runSignal,
    cancelController,
    capacityContext,
    effectiveFocus,
    additionalContext,
    softenCoverageForFocus,
    syncAutoResumable,
    state,
  },
) {
  let retainTokens = spec.retainTokens;
  const maxAttempts = engine.config.maxSummaryChunks;
  const maxWaves = 8;
  const foldThreshold = Math.max(2, spec.policy.cacheMaxCheckpoints ?? 4);
  const canFallbackContinuation = Boolean(spec.policy.continuationEnabled && spec.policy.archiveEnabled && engine.historyToolsAvailable);

  while (state.attempts < maxAttempts) {
    state.attempts += 1;
    if (runSignal?.aborted) {
      if (state.resumableJob) {
        engine._persistResumableInterrupted(session, state.resumableJob, runSignal.reason, runSignal, {
          userCancelled: cancelController.signal.aborted,
        });
      }
      if (cancelController.signal.aborted) throw runSignal.reason ?? Object.assign(new Error('compaction cancelled by user'), { code: 'ABORTED', userCancelled: true });
      return state.lastResult;
    }

    let fresh = state.attempts === 1
      ? currentMeasurement
      : effectiveView(engine, session, await engine._measure(session), agent);
    if (!fresh) return state.lastResult;
    if (fresh.totalTokens <= state.reductionTarget && state.lastResult !== null) {
      return finishAutoBatch(engine, session, spec, state, fresh);
    }

    const useDynamicEstimate =
      !state.disableDynamicEstimate &&
      state.chunkResults.length === 0 &&
      !state.hadPendingContinuationAtEntry &&
      (typeof engine._dynamicCheckpointEstimateOverride === 'boolean'
        ? engine._dynamicCheckpointEstimateOverride
        : typeof spec.policy?._dynamicCheckpointEstimate === 'boolean'
          ? spec.policy._dynamicCheckpointEstimate
          : DEFAULT_DYNAMIC_CHECKPOINT_ESTIMATE);

    let range;
    let cacheRangeSelected = false;
    let currentSurfaceNodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
    let surfaceFirstIdx = currentSurfaceNodes.length > 0 && systemHead(session, currentSurfaceNodes[0]) ? 1 : 0;
    let openTurnIdx = findOpenTurnSurfaceStartIndex(session, currentSurfaceNodes, surfaceFirstIdx);
    let stillOverThreshold =
      fresh.totalTokens >= spec.thresholdTokens ||
      (Number.isFinite(spec?.messageBudgetTokens) && fresh.totalTokens >= spec.messageBudgetTokens);
    const refreshAfterRescue = (nextMeasure) => {
      fresh = nextMeasure ?? fresh;
      currentSurfaceNodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
      surfaceFirstIdx = currentSurfaceNodes.length > 0 && systemHead(session, currentSurfaceNodes[0]) ? 1 : 0;
      openTurnIdx = findOpenTurnSurfaceStartIndex(session, currentSurfaceNodes, surfaceFirstIdx);
      stillOverThreshold =
        fresh.totalTokens >= spec.thresholdTokens ||
        (Number.isFinite(spec?.messageBudgetTokens) && fresh.totalTokens >= spec.messageBudgetTokens);
    };
    if (Array.isArray(state.pendingOriginals)) {
      const live = new Set(currentSurfaceNodes);
      state.pendingOriginals = state.pendingOriginals.filter((seq) => live.has(seq));
      if (!state.pendingOriginals.length) {
        if (
          stillOverThreshold &&
          openTurnIdx !== null &&
          state.selectedWithOpenTurnProtection &&
          !state.openTurnProtectionRelaxed
        ) {
          if (!state.openTurnOldToolRescueAttempted && canAttemptOpenTurnRescue(spec, engine)) {
            const rescue = await tryOpenTurnToolRescue(engine, {
              agent,
              session,
              spec,
              fresh,
              currentSurfaceNodes,
              openTurnIdx,
              runSignal,
              state,
              preserveNewest: true,
              finishWhenStillOverThreshold: false,
            });
            if (rescue.handled) return rescue.result;
            if (rescue.mutated) refreshAfterRescue(rescue.afterRescue);
          }
          if (!stillOverThreshold) {
            return finishAutoBatch(engine, session, spec, state, fresh);
          }
          state.pendingOriginals = undefined;
          state.openTurnProtectionRelaxed = true;
          state.selectedWithOpenTurnProtection = false;
        } else {
          if (
            stillOverThreshold &&
            openTurnIdx !== null &&
            !state.openTurnToolRescueAttempted &&
            canAttemptOpenTurnRescue(spec, engine)
          ) {
            const rescue = await tryOpenTurnToolRescue(engine, {
              agent,
              session,
              spec,
              fresh,
              currentSurfaceNodes,
              openTurnIdx,
              runSignal,
              state,
            });
            if (rescue.handled) return rescue.result;
          }
          return finishAutoBatch(engine, session, spec, state, fresh);
        }
      } else {
        range = { start: state.pendingOriginals[0], end: state.pendingOriginals.at(-1) };
      }
    }
    if (!state.pendingOriginals) {
      if (!state.openTurnProtectionRelaxed) {
        const cacheRange = selectCachePreservingRange(
          session,
          fresh,
          retainTokens,
          spec.policy,
          state.reductionTarget,
          { dynamicEstimate: useDynamicEstimate, spec, protectOpenTurn: true },
        );
        cacheRangeSelected = Boolean(cacheRange);
        range =
          cacheRange ??
          selectCompactableRange(session, fresh, retainTokens, {
            alignToCompletedAssistantBoundary: true,
            ...openTurnRangeOptions(fresh, spec, state.reductionTarget),
          });
        if (range && openTurnIdx !== null && currentSurfaceNodes.indexOf(range.end) < openTurnIdx) {
          state.selectedWithOpenTurnProtection = true;
        }
      }
      const rangeCrossesOpenTurn = Boolean(
        range && openTurnIdx !== null && currentSurfaceNodes.indexOf(range.end) >= openTurnIdx,
      );
      if (
        (!range || rangeCrossesOpenTurn) &&
        stillOverThreshold &&
        openTurnIdx !== null &&
        !state.openTurnProtectionRelaxed &&
        !state.openTurnOldToolRescueAttempted &&
        canAttemptOpenTurnRescue(spec, engine)
      ) {
        const rescue = await tryOpenTurnToolRescue(engine, {
          agent,
          session,
          spec,
          fresh,
          currentSurfaceNodes,
          openTurnIdx,
          runSignal,
          state,
          preserveNewest: true,
          finishWhenStillOverThreshold: false,
        });
        if (rescue.handled) return rescue.result;
        if (rescue.mutated) {
          refreshAfterRescue(rescue.afterRescue);
          range = null;
          cacheRangeSelected = false;
        }
      }
      if (!range && stillOverThreshold && openTurnIdx !== null) {
        const relaxedCacheRange = selectCachePreservingRange(
          session,
          fresh,
          retainTokens,
          spec.policy,
          state.reductionTarget,
          { dynamicEstimate: useDynamicEstimate, spec, protectOpenTurn: false },
        );
        const relaxedCandidate =
          relaxedCacheRange ??
          selectCompactableRange(session, fresh, retainTokens, { alignToCompletedAssistantBoundary: true });
        state.openTurnProtectionRelaxed = true;
        state.selectedWithOpenTurnProtection = false;
        if (relaxedCandidate && currentSurfaceNodes.indexOf(relaxedCandidate.end) >= openTurnIdx) {
          cacheRangeSelected = Boolean(relaxedCacheRange);
          range = relaxedCandidate;
          traceStagePoint('openTurnProtectionRelaxed', {
            reason: 'over-threshold-no-prefix-range',
            thresholdTokens: spec.thresholdTokens,
            startSeq: range.start,
            endSeq: range.end,
          });
        }
      }
    }
    if (range && !state.pendingOriginals?.length) {
      const currentNodes = session.surface.nodes;
      state.pendingOriginals = currentNodes.slice(currentNodes.indexOf(range.start), currentNodes.indexOf(range.end) + 1);
    }
    if (!range) {
      if (
        stillOverThreshold &&
        openTurnIdx !== null &&
        !state.openTurnToolRescueAttempted &&
        canAttemptOpenTurnRescue(spec, engine)
      ) {
        const rescue = await tryOpenTurnToolRescue(engine, {
          agent,
          session,
          spec,
          fresh,
          currentSurfaceNodes,
          openTurnIdx,
          runSignal,
          state,
        });
        if (rescue.handled) return rescue.result;
      }
      return finishAutoBatch(engine, session, spec, state, fresh);
    }

    if (Number.isFinite(spec?.messageBudgetTokens) && fresh.totalTokens >= spec.messageBudgetTokens) {
      engine._deferredCompactions?.delete?.(session.id);
    } else if (trigger === 'pressure' && state.chunkResults.length === 0 && Array.isArray(state.pendingOriginals) && state.pendingOriginals.length > 0) {
      const ctx = buildDeferralContextForSeqs(session, spec, state.pendingOriginals);
      state.lastDeferralContext = ctx;
      const existing = engine._deferredCompactions?.get?.(session.id);
      if (
        existing &&
        existing.sourceHash === ctx.sourceHash &&
        existing.policyFingerprint === ctx.policyFingerprint &&
        Array.isArray(existing.shadowedSeqs) &&
        existing.shadowedSeqs.length === ctx.shadowedSeqs.length &&
        existing.shadowedSeqs.every((s, i) => s === ctx.shadowedSeqs[i])
      ) {
        traceStagePoint('autoCompactionDeferred', { reason: existing.reasonCode, reusedCooldown: true, measuredTokens: fresh.totalTokens, messageBudgetTokens: spec.messageBudgetTokens });
        if (state.resumableJob && (state.resumableJob.completedChunks ?? 0) === 0) {
          try { clearResumableCompaction(engine.sessionState, session.id); } catch {}
          state.resumableJob = null;
        }
        return { deferred: true, reasonCode: existing.reasonCode, identity: existing.identity, reusedCooldown: true };
      }
      if (!canFallbackContinuation) {
        const spanTokensPre = measureSeqsTokens(engine, session, fresh, ctx.shadowedSeqs);
        const preservedFloor = ctx.preMemory.preserved.reduce((s, item) => s + approxTokens(typeof item?.text === 'string' ? item.text : (Array.isArray(item?.blocks) ? item.blocks.map((b) => b?.text ?? '').join('\n') : '')), 0);
        const feasiblePreLocalBudget = resolveFeasibleLocalBudget({
          session,
          spanSeqs: ctx.shadowedSeqs,
          spanTokens: spanTokensPre,
          freshTotalTokens: fresh.totalTokens,
          reductionTarget: state.reductionTarget,
          policy: spec.policy,
          spec,
          precomputedSelection: ctx.preMemory,
        });
        const floorCheck = precheckRequiredCheckpointFloor({
          shadowedTokens: spanTokensPre,
          requiredFloorTokens: preservedFloor + 120,
          targetBudgetTokens: feasiblePreLocalBudget,
          messageBudgetTokens: spec.messageBudgetTokens,
        });
        if (!floorCheck.feasible) {
          return recordDeferralEntry(engine, session, spec, state, ctx, floorCheck.reason, fresh.totalTokens, {
            requiredFloorTokens: floorCheck.requiredFloorTokens,
            shadowedTokens: spanTokensPre,
          });
        }
      }
    }

    let singleSpanAutoBudget = null;
    if (
      state.chunkResults.length === 0 &&
      !state.hadPendingContinuationAtEntry &&
      Array.isArray(state.pendingOriginals) &&
      state.pendingOriginals.length > 0 &&
      Number.isFinite(state.reductionTarget)
    ) {
      const spanTokens = measureSeqsTokens(engine, session, fresh, state.pendingOriginals);
      const cachedPreMemory =
        state.lastDeferralContext?.shadowedSeqs?.length === state.pendingOriginals.length &&
        state.lastDeferralContext.shadowedSeqs.every((s, i) => s === state.pendingOriginals[i])
          ? state.lastDeferralContext.preMemory
          : null;
      const feasibleLocalBudget = resolveFeasibleLocalBudget({
        session,
        spanSeqs: state.pendingOriginals,
        spanTokens,
        freshTotalTokens: fresh.totalTokens,
        reductionTarget: state.reductionTarget,
        policy: spec.policy,
        spec,
        precomputedSelection: cachedPreMemory,
      });
      if (feasibleLocalBudget !== null) {
        singleSpanAutoBudget = {
          expectedStart: range.start,
          expectedEnd: range.end,
          localCheckpointBudgetTokens: feasibleLocalBudget,
        };
      }
    }

    if (!state.resumableJob && Array.isArray(state.pendingOriginals) && state.pendingOriginals.length > 0) {
      state.resumableJob = engine._persistResumableRunning(session, {
        jobId: `job-${randomUUID().slice(0, 12)}`,
        trigger,
        status: 'running',
        remainingSeqs: [...state.pendingOriginals],
        initialTotalNodes: progressScope.totalNodes || state.pendingOriginals.length,
        completedNodes: 0,
        initialTotalTokens: progressScope.totalTokens || fresh.totalTokens,
        completedTokens: 0,
        completedChunks: 0,
        waveCount: 0,
        batchCheckpointSeqs: [],
        allowForeignFallback: false,
        checkpointMeta: null,
        originalBackupId: null,
        consecutiveFailures: 0,
      });
    }

    const pendingBefore = state.pendingOriginals.length;
    const requestedConcurrency = Number.isInteger(spec.policy.summaryConcurrency)
      ? Math.max(1, Math.min(6, spec.policy.summaryConcurrency))
      : 1;
    if (state.chunkResults.length >= 1 && requestedConcurrency > 1 && Array.isArray(state.pendingOriginals) && state.pendingOriginals.length >= 2) {
      const remainingSlots = Math.max(0, maxAttempts - state.attempts + 1);
      if (remainingSlots >= 2) {
        const bulkFoldThreshold = Math.max(
          foldThreshold,
          resolveBulkFoldThreshold(
            spec.policy,
            state.chunkResults.length + estimateBulkChunkCount(session, state.pendingOriginals, spec.policy, capacityContext.current),
          ),
        );
        const concurrentOutcome = await engine._compactChunksConcurrent({
          session,
          agent,
          signal: runSignal,
          pending: state.pendingOriginals,
          policy: spec.policy,
          budgetSpec: spec,
          manual: false,
          trigger,
          maxTokens: spec.maxTokens,
          capacityContext,
          maxSlices: remainingSlots,
          results: state.chunkResults,
          foldResults: state.foldResults,
          batchCheckpointSeqs: state.batchCheckpointSeqs,
          waveCount: state.waveCount,
          maxWaves,
          foldThreshold: bulkFoldThreshold,
          stopBelowTokens: state.reductionTarget + 1,
          focusInstruction: effectiveFocus,
          additionalContext,
          softenCoverageForFocus,
          deferCapacityFailureRecord: canFallbackContinuation,
          onAfterCommit: ({ pending: nextPending, waveCount: nextWave, batchCheckpointSeqs: nextCps }) => {
            state.pendingOriginals = nextPending;
            state.waveCount = nextWave;
            state.batchCheckpointSeqs = nextCps;
            state.lastResult = combineBatchResults(state.chunkResults, state.foldResults);
            syncAutoResumable(state.pendingOriginals, state.chunkResults.length, state.waveCount, state.batchCheckpointSeqs);
          },
        });
        if (concurrentOutcome.used) {
          const madeProgress = concurrentOutcome.pending.length < pendingBefore;
          state.pendingOriginals = concurrentOutcome.pending;
          state.waveCount = concurrentOutcome.waveCount;
          state.batchCheckpointSeqs = concurrentOutcome.batchCheckpointSeqs;
          state.attempts += Math.max(0, concurrentOutcome.committedCount - 1);
          if (state.chunkResults.length) state.lastResult = combineBatchResults(state.chunkResults, state.foldResults);
          const afterConcurrent = effectiveView(engine, session, await engine._measure(session), agent);
          if (afterConcurrent) {
            engine._lastTotal.set(session, afterConcurrent.totalTokens);
            engine._trackUpdate(session, { currentTokens: afterConcurrent.totalTokens, stream: null });
            if (
              afterConcurrent.totalTokens <= state.reductionTarget ||
              (afterConcurrent.totalTokens < spec.thresholdTokens && (!state.pendingOriginals.length || !madeProgress))
            ) {
              return finishAutoBatch(engine, session, spec, state, afterConcurrent);
            }
          }
          continue;
        }
      }
    }

    engine._trackUpdate(session, {
      phase: 'planning',
      chunkIndex: state.attempts,
      chunkTotal: null,
      waveIndex: state.waveCount > 0 ? state.waveCount + 1 : null,
      retryReasonCode: null,
      currentTokens: fresh.totalTokens,
      targetTokens: state.reductionTarget,
      ...engine._computeCompressionProgress(session, [], 0),
    });

    const step = await runAutoSingleChunkAndFold(engine, {
      agent,
      session,
      spec,
      trigger,
      runSignal,
      cancelController,
      fresh,
      range,
      pendingBefore,
      capacityContext,
      maxAttempts,
      maxWaves,
      foldThreshold,
      canFallbackContinuation,
      effectiveFocus,
      additionalContext,
      softenCoverageForFocus,
      syncAutoResumable,
      singleSpanAutoBudget,
      dynamicEstimateUsed: useDynamicEstimate && cacheRangeSelected,
      cacheRangeSelected,
      retainTokens,
      state,
    });
    if (step.done) return step.result;
  }

  const after = effectiveView(engine, session, await engine._measure(session), agent);
  if (after && after.totalTokens >= spec.thresholdTokens) {
    engine.log(
      'warn',
      `compaction still above threshold after ${state.attempts} attempt(s) (${after.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
    );
  }
  return finishAutoBatch(engine, session, spec, state, after);
}

function buildDeferralContextForSeqs(session, spec, seqs) {
  const list = Array.isArray(seqs) ? [...seqs] : [];
  if (list.length === 0) return null;
  const effectivePreserve = resolveEffectivePreserveUserTokens({ policy: spec.policy, spec });
  const maxSingleQuote = resolveMaxSingleQuoteTokens({ policy: spec.policy, effectivePreserveTokens: effectivePreserve });
  const { maxBytes: preserveMaxBytes, maxSingleQuoteBytes } = resolvePreserveQuoteByteLimits({ policy: spec.policy, effectivePreserveTokens: effectivePreserve });
  const preMemory = selectSessionMemory(session, list, {
    maxMessages: spec.policy.preserveRecentMessages, maxTokens: effectivePreserve, approxTokens,
    ...(Number.isFinite(preserveMaxBytes) ? { maxBytes: preserveMaxBytes } : {}),
    ...(Number.isFinite(maxSingleQuote) ? { maxSingleQuoteTokens: maxSingleQuote } : {}),
    ...(Number.isFinite(maxSingleQuoteBytes) ? { maxSingleQuoteBytes } : {}),
  });
  const sourceHash = computeSourceIdentityHash({ shadowedSeqs: list, preserved: preMemory.preserved, memorySelection: preMemory });
  const policyFingerprint = JSON.stringify([AUDIT_KERNEL_VERSION, LIFECYCLE_RULES_VERSION, spec.policy.preserveRecentMessages, spec.policy.preserveRecentUserTokens]);
  return { shadowedSeqs: list, sourceHash, policyFingerprint, preMemory };
}

function recordDeferralEntry(engine, session, spec, state, ctx, reasonCode, liveTokens, extra = {}) {
  const identity = computeDeferralIdentity({
    shadowedSeqs: ctx.shadowedSeqs,
    sourceHash: ctx.sourceHash,
    reasonCode,
    policyFingerprint: ctx.policyFingerprint,
  });
  engine._deferredCompactions?.set?.(session.id, {
    identity,
    reasonCode,
    shadowedSeqs: ctx.shadowedSeqs,
    sourceHash: ctx.sourceHash,
    policyFingerprint: ctx.policyFingerprint,
    atMs: Date.now(),
  });
  traceStagePoint('autoCompactionDeferred', {
    reason: reasonCode,
    reusedCooldown: false,
    measuredTokens: liveTokens,
    messageBudgetTokens: spec.messageBudgetTokens,
    ...extra,
  });
  if (state.resumableJob && (state.resumableJob.completedChunks ?? 0) === 0) {
    try { clearResumableCompaction(engine.sessionState, session.id); } catch {}
    state.resumableJob = null;
  }
  return { deferred: true, reasonCode, identity, ...extra };
}

const WRAPPER_ERROR_CODES = new Set(['COMPACTION_CAPACITY_BLOCKED', 'SUMMARIZATION_FAILED']);
const DEFERRABLE_AUTO_ERROR_CODES = new Set([
  'SUMMARY_NOT_SMALLER',
  'EMPTY_SUMMARY',
  'CONTINUATION_TOO_LARGE',
  'CONSTRAINT_LOST',
  'CONSTRAINT_POLARITY_LOST',
  'PROGRESS_FACT_CONFLICT',
  'RETIRED_MEMORY_REINTRODUCED',
  'CONTINUATION_NOT_SMALLER',
]);
const FATAL_AUTO_ERROR_CODES = new Set([
  'RECOVERY_REQUIRED',
  'SUMMARY_STRUCTURE_INVALID',
  'SUMMARY_INVALID',
  'CONTINUATION_CALL_BUDGET',
  'CONTINUATION_PENDING_POLICY_CHANGED',
  'CONTINUATION_PENDING_SOURCE_MUTATED',
  'CONTINUATION_PENDING_RANGE_MISMATCH',
  'COMPACTION_STOPPED',
]);

/**
 * Unwrap nested auto-compaction error causes (`error -> error.cause -> error.cause.cause`)
 * and return a deferrable reason code only when it belongs to DEFERRABLE_AUTO_ERROR_CODES.
 */
export function resolveDeferralReasonCode(error) {
  const seen = new Set();
  let cur = error;
  for (let depth = 0; depth < 6 && cur && typeof cur === 'object' && !seen.has(cur); depth += 1) {
    seen.add(cur);
    if (cur.code === 'SUMMARY_ALL_FAILED' && Array.isArray(cur.failures) && cur.failures.length > 0) {
      for (let i = cur.failures.length - 1; i >= 0; i -= 1) {
        const fc = cur.failures[i]?.code;
        if (typeof fc === 'string' && DEFERRABLE_AUTO_ERROR_CODES.has(fc)) return fc;
      }
    }
    if (typeof cur.code === 'string' && cur.code && !WRAPPER_ERROR_CODES.has(cur.code)) {
      if (DEFERRABLE_AUTO_ERROR_CODES.has(cur.code)) return cur.code;
      return null;
    }
    cur = cur.cause;
  }
  return typeof error?.code === 'string' && DEFERRABLE_AUTO_ERROR_CODES.has(error.code) ? error.code : null;
}

async function handleAutoBatchFailure(
  engine,
  {
    error, agent, session, spec, trigger, runSignal, cancelController, capacityContext,
    continuationBudget, effectiveFocus, additionalContext, softenCoverageForFocus,
    syncAutoResumable, hadPendingContinuationAtEntry, state,
  },
) {
  let enteredContinuation = false;
  let finalErr = error;
  if (!error?.surfaceMutated && spec.policy.continuationEnabled && spec.policy.archiveEnabled && engine.historyToolsAvailable && continuationEligible(error) && !runSignal?.aborted) {
    try {
      const contRun = await engine._runContinuationWaves({
        session, agent, policy: spec.policy, maxTokens: spec.maxTokens, signal: runSignal,
        capacityContext, manual: false, trigger, stopBelowTokens: spec.thresholdTokens,
        continuationBudgetFor: continuationBudget, recordSelectionFailure: true,
        focusInstruction: effectiveFocus, additionalContext, softenCoverageForFocus,
        onWaveCommitted: () => {
          if (state.resumableJob) {
            const liveNow = session.surface?.nodes ?? [];
            const rem = liveNow.filter((seq, idx) => !(idx === 0 && systemHead(session, seq)));
            syncAutoResumable(rem, (state.resumableJob.completedChunks ?? 0) + 1, (state.resumableJob.waveCount ?? 0) + 1, []);
          }
        },
      });
      enteredContinuation = contRun.entered;
      if (contRun.results.length > 0) {
        try { clearResumableCompaction(engine.sessionState, session.id); } catch {}
        state.resumableJob = null;
        return state.chunkResults.length === 0 && state.foldResults.length === 0 && contRun.results.length === 1
          ? contRun.results[0]
          : combineBatchResults([...state.chunkResults, ...contRun.results], state.foldResults);
      }
    } catch (contErr) {
      enteredContinuation = true;
      finalErr = contErr;
      if (!hadPendingContinuationAtEntry && state.chunkResults.length > 0) {
        const afterRollover = effectiveView(engine, session, await engine._measure(session).catch(() => null), agent);
        if (afterRollover && afterRollover.totalTokens < spec.thresholdTokens) {
          try {
            const cur = readPendingContinuation(engine.sessionState, session);
            if (cur && engine._readPendingContinuationAcceptedPages(session, cur) === 0) clearPendingContinuation(engine.sessionState, session.id);
          } catch {}
        }
      }
    }
  }

  // Outer single-exit invariant: under trigger === 'pressure' and strictly below
  // messageBudgetTokens, defer non-fatal audit/shrinkage failures (preserving pending continuation).
  if (
    trigger === 'pressure' &&
    !runSignal?.aborted &&
    !isAbortError(finalErr, runSignal) &&
    !finalErr?.surfaceMutated
  ) {
    const afterFail = effectiveView(engine, session, await engine._measure(session).catch(() => null), agent);
    const liveTokens = afterFail?.totalTokens ?? finalErr?.measuredTokens ?? error?.measuredTokens;
    if (Number.isFinite(liveTokens) && Number.isFinite(spec?.messageBudgetTokens) && liveTokens < spec.messageBudgetTokens) {
      if (
        error?.softCapacityTarget === true &&
        (finalErr === error ||
          finalErr?.code === 'CONTINUATION_NOT_SMALLER' ||
          (finalErr?.code === 'CONTINUATION_TOO_LARGE' && error?.capacityReason === 'over-threshold'))
      ) {
        if (!state.lastResult) {
          traceStagePoint('autoBatchSoftTargetDeferred', { reason: 'over-threshold', measuredTokens: liveTokens, thresholdTokens: spec.thresholdTokens, messageBudgetTokens: spec.messageBudgetTokens });
          engine.log('warn', `compaction still above soft threshold (${liveTokens} >= ${spec.thresholdTokens}, within message budget ${spec.messageBudgetTokens}) with 0 chunks; continuing non-fatally`);
          if (session?.id) engine.progressTracker?.clear?.(session.id);
        }
        try { clearResumableCompaction(engine.sessionState, session.id); } catch {}
        state.resumableJob = null;
        return error.softFallbackResult ?? (state.chunkResults.length > 0 ? combineBatchResults(state.chunkResults, state.foldResults) : null);
      }
      const reasonCode = FATAL_AUTO_ERROR_CODES.has(finalErr?.code)
        ? null
        : (resolveDeferralReasonCode(finalErr) ?? resolveDeferralReasonCode(error));
      if (state.chunkResults.length === 0 && reasonCode) {
        const fallbackSeqs =
          state.lastDeferralContext?.shadowedSeqs ??
          (Array.isArray(state.pendingOriginals) && state.pendingOriginals.length > 0
            ? state.pendingOriginals
            : (session.surface?.nodes ?? []).filter((seq, idx) => !(idx === 0 && systemHead(session, seq))));
        const ctx = state.lastDeferralContext ?? buildDeferralContextForSeqs(session, spec, fallbackSeqs);
        if (ctx) {
          engine.log('warn', `auto compaction deferred (${reasonCode}; ${liveTokens} < ${spec.messageBudgetTokens} message budget)`);
          return recordDeferralEntry(engine, session, spec, state, ctx, reasonCode, liveTokens);
        }
      }
    }
    engine._deferredCompactions?.delete?.(session.id);
  }

  if (state.resumableJob) {
    engine._persistResumableInterrupted(session, state.resumableJob, finalErr, runSignal, {
      userCancelled: cancelController.signal.aborted,
    });
  }
  if (!enteredContinuation && (error?._deferredFailureRecord || error?.cause?._deferredFailureRecord) && !isAbortError(error, runSignal)) {
    engine._recordFailure(agent, session, error?.cause?._deferredFailureRecord ? error.cause : error);
  }
  throw finalErr;
}

async function tryAutoContinuationRegion(
  engine,
  { agent, session, spec, trigger, pendingContinuation, currentMeasurement, continuationBudget, capacityContext, effectiveFocus, additionalContext, softenCoverageForFocus, runSignal, state },
) {
  let range = pendingContinuation
    ? { start: pendingContinuation.seqs[0], end: pendingContinuation.seqs.at(-1) }
    : (selectCachePreservingRange(session, currentMeasurement, spec.retainTokens, spec.policy, state.reductionTarget, { continuation: true }) ??
        selectContinuationRange(session));
  if (!range) return { handled: false };
  let budget;
  const preflight = (candidate) => {
    const nodes = session.surface.nodes;
    const seqs = nodes.slice(nodes.indexOf(candidate.start), nodes.indexOf(candidate.end) + 1);
    const selected = selectSessionMemory(session, seqs, { approxTokens });
    const progress = collectProgressFacts(session, seqs);
    planContinuationMemory(residentConstraints(selected.active, session), spec.policy, {
      budgetTokens: budget,
      estimateTokens: (blocks) => engine._estimateCheckpointTokens(blocks),
      workReport: scopeWorkReport(collectWorkReport(session, seqs), progress),
      progress,
    });
  };
  try {
    budget = pendingContinuation?.budgetTokens ?? (await continuationBudget(range));
    if (!pendingContinuation) preflight(range);
  } catch (error) {
    if (pendingContinuation || !['CONTINUATION_TOO_LARGE', 'CONTINUATION_REQUIREMENTS_TOO_LARGE'].includes(error.code)) {
      throw error;
    }
    const full = selectContinuationRange(session);
    if (!full || (full.start === range.start && full.end === range.end)) throw error;
    range = full;
    budget = await continuationBudget(range);
    preflight(range);
  }
  const contDone = await engine._compactRegionCore(range.start, range.end, agent, runSignal, {
    manual: false,
    trigger,
    policy: spec.policy,
    budgetSpec: spec,
    continuation: true,
    parallelContinuation: resolveParallelContinuation(spec.policy),
    continuationBudgetTokens: budget,
    capacityContext,
    ...(effectiveFocus ? { focusInstruction: effectiveFocus } : {}),
    ...(additionalContext ? { additionalContext } : {}),
    softenCoverageForFocus,
  });
  try { clearResumableCompaction(engine.sessionState, session.id); } catch {}
  return { handled: true, result: contDone };
}

/**
 * Core automatic pressure / context-overflow compaction implementation.
 * @param {object} engine
 * @param {object} agent
 * @param {'pressure'|'context-overflow'} trigger
 * @param {AbortSignal|undefined} signal
 */
export async function compactIfNeededInner(engine, agent, trigger, signal) {
  const session = agent?.session;
  if (!session) return null;
  const prep = await prepareAutoCompaction(engine, agent, session, trigger, signal);
  if (!prep) return null;

  let autoResult;
  try {
    const {
      measurement: currentMeasurementStart,
      spec,
      pendingContinuation,
      initialReductionTarget,
      entryTurn,
      preHookResult,
      initialTargetRange,
      initialTargetSeqs,
    } = prep;
    const { effectiveFocus, additionalContext } = preHookResult;
    const softenCoverageForFocus = false;
    const progressScope = engine._buildProgressScope(session, initialTargetSeqs, {
      beforeTokens: currentMeasurementStart.totalTokens,
    });

    autoResult = await engine._trackRun(
    session,
    {
      trigger,
      phase: 'detecting',
      turn: entryTurn,
      beforeTokens: currentMeasurementStart.totalTokens,
      currentTokens: currentMeasurementStart.totalTokens,
      targetTokens: initialReductionTarget,
      overallPercent: 2,
      overallProcessedNodes: 0,
      overallTotalNodes: progressScope.totalNodes,
      overallProcessedTokens: 0,
      overallTotalTokens: progressScope.totalTokens,
    },
    (runId) => engine._progressScope.run(progressScope, () => engine._runWithCancel(session, runId, signal, async (runSignal, cancelController) => {
      const capacityContext = {};
      const hadPendingContinuationAtEntry = Boolean(pendingContinuation);
      const state = {
        trigger,
        attempts: 0,
        lastResult: null,
        pendingOriginals: undefined,
        batchCheckpointSeqs: [],
        waveCount: 0,
        resumableJob: null,
        chunkResults: [],
        foldResults: [],
        reductionTarget: initialReductionTarget,
        hadPendingContinuationAtEntry,
        disableDynamicEstimate: false,
        selectedWithOpenTurnProtection: false,
        openTurnProtectionRelaxed: false,
        openTurnOldToolRescueAttempted: false,
        openTurnToolRescueAttempted: false,
      };
      const continuationBudget = async (range) => {
        const rawFresh = await engine._measure(session);
        const fresh = effectiveView(engine, session, rawFresh, agent);
        const nodes = session.surface.nodes;
        const rangeSeqs = nodes.slice(nodes.indexOf(range.start), nodes.indexOf(range.end) + 1);
        const archivedTokens = fresh && fresh !== rawFresh
          ? measureSeqsTokens(engine, session, fresh, rangeSeqs)
          : engine._shadowedTokens(session, rangeSeqs);
        const retainedTokens = Math.max(0, (fresh?.totalTokens ?? currentMeasurementStart.totalTokens) - archivedTokens);
        const available = Math.min(Math.floor(spec.thresholdTokens / 2), state.reductionTarget - retainedTokens);
        if (available <= 0) {
          throw Object.assign(new Error('Protected system context leaves insufficient room for the requested minimum reduction.'), {
            code: 'CONTINUATION_TOO_LARGE',
          });
        }
        return available;
      };
      const syncAutoResumable = (remaining, chunksCount, wavesCount, batchCps) => {
        if (!state.resumableJob) return;
        const liveSet = new Set(session.surface?.nodes ?? []);
        const liveRem = (remaining ?? []).filter((seq) => liveSet.has(seq));
        state.resumableJob.remainingSeqs = liveRem;
        state.resumableJob.completedNodes = Math.max(state.resumableJob.completedNodes, Math.max(0, state.resumableJob.initialTotalNodes - liveRem.length));
        state.resumableJob.completedTokens = Math.max(state.resumableJob.completedTokens, progressScope.doneTokens);
        state.resumableJob.completedChunks = chunksCount;
        state.resumableJob.waveCount = wavesCount;
        state.resumableJob.batchCheckpointSeqs = (batchCps ?? []).filter((seq) => liveSet.has(seq));
        if (liveRem.length > 0) {
          state.resumableJob = engine._persistResumableRunning(session, state.resumableJob);
        } else {
          try { clearResumableCompaction(engine.sessionState, session.id); } catch {}
          state.resumableJob = null;
        }
      };
      try {
        const stage1 = await runAutoStage1Masking(engine, {
          agent,
          session,
          spec,
          trigger,
          pendingContinuation,
          currentMeasurement: currentMeasurementStart,
          initialReductionTarget,
          initialTargetRange,
          initialTargetSeqs,
          effectiveFocus,
          additionalContext,
          progressScope,
          runSignal,
        });
        if (stage1.hasEarlyReturn) return stage1.earlyReturn;
        let currentMeasurement = stage1.currentMeasurement;
        state.reductionTarget = stage1.reductionTarget;

        if (trigger === 'context-overflow' && !pendingContinuation) {
          await engine._pruneToolResults(session);
          const afterPrune = effectiveView(engine, session, await engine._measure(session), agent);
          if (afterPrune) {
            currentMeasurement = afterPrune;
            state.reductionTarget = Math.min(spec.thresholdTokens - 1, Math.floor(currentMeasurement.totalTokens * (1 - (spec.policy.minimumReductionRatio ?? 0.2))));
            noteDiagnosticMeasurement(currentMeasurement, { thresholdTokens: spec.thresholdTokens, targetTokens: state.reductionTarget });
            engine._trackUpdate(session, { currentTokens: afterPrune.totalTokens, targetTokens: state.reductionTarget });
          }
        }
        if (pendingContinuation || (spec.policy.continuationEnabled && hasContinuation(session))) {
          const contOutcome = await tryAutoContinuationRegion(engine, {
            agent,
            session,
            spec,
            trigger,
            pendingContinuation,
            currentMeasurement,
            continuationBudget,
            capacityContext,
            effectiveFocus,
            additionalContext,
            softenCoverageForFocus,
            runSignal,
            state,
          });
          if (contOutcome.handled) return contOutcome.result;
        }
        return await runAutoSummaryBatchLoop(engine, {
          agent,
          session,
          spec,
          trigger,
          currentMeasurement,
          progressScope,
          runSignal,
          cancelController,
          capacityContext,
          effectiveFocus,
          additionalContext,
          softenCoverageForFocus,
          syncAutoResumable,
          state,
        });
      } catch (error) {
        return await handleAutoBatchFailure(engine, {
          error,
          agent,
          session,
          spec,
          trigger,
          runSignal,
          cancelController,
          capacityContext,
          continuationBudget,
          effectiveFocus,
          additionalContext,
          softenCoverageForFocus,
          syncAutoResumable,
          hadPendingContinuationAtEntry,
          state,
        });
      }
    })),
    );
  } finally {
    engine._busy.delete(session);
  }
  if (autoResult != null && autoResult?.deferred !== true) {
    await engine._runPostCompactHook({ session, trigger, manual: false, focusInstruction: '', result: autoResult, signal });
  }
  return autoResult;
}
