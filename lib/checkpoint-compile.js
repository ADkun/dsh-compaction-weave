// Shared checkpoint compilation, structural validation, size-reduction checks,
// cache reuse key verification, and unconditional hard-redline audit gates.

import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { auditInstructionProvenance, summarizeProvenanceFailures } from './audit.js';
import { DEFAULT_CONFIG } from './config.js';
import { auditMemorySelection } from './constraint-scope.js';
import { deduplicateNotes, retiredMemoryPresent } from './memory-policy.js';
import { approxTokens } from './meter.js';
import { validateProgressFacts } from './progress-facts.js';
import { sourceKindOf } from './source-provenance.js';
import { canonicalMessageBytes } from './summary-budget.js';
import {
  detectCheckpointFormat,
  materializeUserMessageSection,
  summaryProse,
  validateCheckpointCoverage,
  validateSummaryStructure,
  validateUserMessageSection,
} from './validate.js';

export const CHECKPOINT_TEMPLATE_VERSION = 2;
export const AUDIT_KERNEL_VERSION = 2;
export const LIFECYCLE_RULES_VERSION = 2;

export function getCheckpointVersionIdentity() {
  return {
    checkpointTemplateVersion: CHECKPOINT_TEMPLATE_VERSION,
    auditKernelVersion: AUDIT_KERNEL_VERSION,
    lifecycleRulesVersion: LIFECYCLE_RULES_VERSION,
  };
}

const sha256Hex = (v) => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');
const normBudget = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : null);

function itemParts(item) {
  if (!item || typeof item !== 'object') return [];
  if (Array.isArray(item.blocks) && item.blocks.length > 0) return item.blocks.map((b) => (typeof b?.text === 'string' ? b.text : ''));
  return [typeof item.text === 'string' ? item.text : ''];
}

export function computePinnedRulesHash(pinnedRulesBlock) {
  return sha256Hex(typeof pinnedRulesBlock === 'string' ? pinnedRulesBlock : '');
}

export function computeSourceIdentityHash({ shadowedSeqs = [], preserved = [], memorySelection = null } = {}) {
  const mapList = (list) =>
    Array.isArray(list)
      ? list.map((i) => ({ seq: Number.isSafeInteger(i?.seq) ? i.seq : null, sourceKind: typeof i?.sourceKind === 'string' ? i.sourceKind : null, parts: itemParts(i) }))
      : [];
  const decisions = Array.isArray(memorySelection?.decisions)
    ? memorySelection.decisions.map((d) => ({
        seq: Number.isSafeInteger(d?.seq) ? d.seq : null,
        status: typeof d?.status === 'string' ? d.status : null,
        by: Number.isSafeInteger(d?.by) ? d.by : null,
        reason: typeof d?.reason === 'string' ? d.reason : null,
        sha256: typeof d?.sha256 === 'string' ? d.sha256 : null,
      }))
    : [];
  return sha256Hex({
    shadowedSeqs: Array.isArray(shadowedSeqs) ? shadowedSeqs.filter(Number.isSafeInteger) : [],
    preserved: Array.isArray(preserved) ? preserved.map((i) => ({ seq: Number.isSafeInteger(i?.seq) ? i.seq : null, parts: itemParts(i) })) : [],
    active: mapList(memorySelection?.active),
    retained: mapList(memorySelection?.retained),
    decisions,
  });
}

export function buildValidatedReuseKey({
  rawText,
  surfaceNodes = null,
  replaceGeneration = 0,
  pinnedRulesBlock = '',
  format = 'v1',
  sourceIdentityHash = '',
  localCheckpointBudgetTokens = null,
} = {}) {
  const resolvedFormat = format === 'v1' || format === 'v2' ? format : detectCheckpointFormat(rawText) === 'v2' ? 'v2' : 'v1';
  return {
    rawText: typeof rawText === 'string' ? rawText : '',
    surfaceNodes: Array.isArray(surfaceNodes) ? [...surfaceNodes] : null,
    replaceGeneration: Number.isFinite(replaceGeneration) ? replaceGeneration : 0,
    pinnedRulesHash: computePinnedRulesHash(pinnedRulesBlock),
    format: resolvedFormat,
    sourceIdentityHash: String(sourceIdentityHash ?? ''),
    localCheckpointBudgetTokens: normBudget(localCheckpointBudgetTokens),
  };
}

export function canReuseValidatedCheckpoint(validated, expected) {
  if (!validated || !expected) return false;
  if (validated.rawText !== expected.rawText) return false;
  if ((validated.replaceGeneration ?? 0) !== (expected.replaceGeneration ?? 0)) return false;
  if (!Array.isArray(validated.surfaceNodes) || !Array.isArray(expected.surfaceNodes)) return false;
  if (validated.surfaceNodes.length !== expected.surfaceNodes.length) return false;
  for (let i = 0; i < validated.surfaceNodes.length; i += 1) {
    if (validated.surfaceNodes[i] !== expected.surfaceNodes[i]) return false;
  }
  return (
    Boolean(validated.pinnedRulesHash) &&
    validated.pinnedRulesHash === expected.pinnedRulesHash &&
    (validated.format ?? 'v1') === (expected.format ?? 'v1') &&
    Boolean(validated.sourceIdentityHash) &&
    validated.sourceIdentityHash === expected.sourceIdentityHash &&
    (validated.localCheckpointBudgetTokens ?? null) === (expected.localCheckpointBudgetTokens ?? null)
  );
}

export function isHardConstraintConflict(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.reason === 'polarity' || item.reason === 'scope') return true;
  if (item.reason === 'value' && item.scalarSubjectMismatch === true) return true;
  return item.reason === 'range' || item.reason === 'relation' || item.reason === 'exception';
}

export function splitAuditFindings(lost, policy) {
  const polarity = []; const provenance = []; const hardConflicts = [];
  const softConflicts = []; const conflictOther = []; const coverageOther = []; const other = [];
  for (const item of lost ?? []) {
    if (item?.reason === 'polarity') polarity.push(item);
    else if (item?.reason === 'provenance') provenance.push(item);
    else {
      other.push(item);
      if (item?.reason === 'coverage') coverageOther.push(item);
      else { conflictOther.push(item); (isHardConstraintConflict(item) ? hardConflicts : softConflicts).push(item); }
    }
  }
  const provenanceSummary = provenance.length ? summarizeProvenanceFailures(provenance) : null;
  const provenanceBlocked = Boolean(provenanceSummary && (provenanceSummary.hardProvenance.length > 0 || policy?.auditProvenanceBlock !== false));
  return { polarity, provenance, hardConflicts, softConflicts, conflictOther, coverageOther, coverageOnly: coverageOther, other, provenanceSummary, provenanceBlocked };
}

function collectSourceKindMeta(session, items) {
  const firstSeq = items[0]?.seq ?? null;
  const sourceKind = items[0]?.sourceKind ?? (session ? sourceKindOf(session, firstSeq) : null) ?? 'user';
  const nonUserSourceKinds = [
    ...new Set(
      items
        .map((i) => i?.sourceKind ?? (session ? sourceKindOf(session, i?.seq) : null))
        .filter((k) => typeof k === 'string' && k && k !== 'user' && k !== 'compact-checkpoint'),
    ),
  ];
  return { firstSeq, sourceKind, nonUserSourceKinds };
}

function evaluateAuditGateCore({
  auditReport,
  policy,
  session = null,
  softenCoverageForFocus = false,
  compactionId = '',
  splitLost = null,
  log = null,
  continuation = false,
  allowAcceptedFallback = false,
  maxAuditFallbackConflicts = 3,
}) {
  const lost = auditReport?.lost ?? [];
  const split = typeof splitLost === 'function' ? splitLost(lost, policy) : splitAuditFindings(lost, policy);
  const hardConflicts = split?.hardConflicts ?? [];
  const softConflicts = split?.softConflicts ?? [];
  const coverageItems = split?.coverageOnly ?? split?.coverageOther ?? [];
  const softCoverageCount = auditReport?.softCoverageCount ?? 0;

  if (softCoverageCount > 0 && lost.length === 0 && typeof log === 'function') {
    const scope = auditReport?.coverageScope ?? DEFAULT_CONFIG.auditCoverageScope;
    const prefix = continuation ? 'continuation constraint audit' : 'constraint audit';
    log('warn', `${prefix} ${compactionId}: ${softCoverageCount} out-of-window (${scope}) ordinary coverage gap(s) allowed without blocking`);
  }

  if (split.polarity.length > 0) {
    const { firstSeq, sourceKind, nonUserSourceKinds } = collectSourceKindMeta(session, split.polarity);
    return {
      ok: false, isHardRedline: true, split, audit: auditReport,
      code: 'CONSTRAINT_POLARITY_LOST', constraintSeq: firstSeq, constraintSourceKind: sourceKind,
      ...(nonUserSourceKinds.length > 0 ? { constraintSourceKinds: nonUserSourceKinds } : {}),
      message: continuation
        ? `Continuation notes reverse a source requirement polarity (seq=${firstSeq ?? 'unknown'}, source=${sourceKind}).`
        : `summary contradicts a source constraint (seq=${firstSeq ?? 'unknown'}, source=${sourceKind}, reason=polarity)`,
    };
  }

  if (split.provenanceBlocked) {
    const p = split.provenanceSummary;
    const isHard = (p?.hardProvenance?.length ?? 0) > 0;
    if (!(continuation && allowAcceptedFallback && policy?.auditExhaustionPolicy !== 'block' && !isHard && split.provenance.length <= maxAuditFallbackConflicts)) {
      return {
        ok: false, isHardRedline: isHard, split, audit: auditReport,
        code: 'CONSTRAINT_LOST', constraintReason: 'provenance',
        provenanceLine: p.provenanceLine, provenanceKind: p.provenanceKind,
        message: continuation
          ? `Continuation notes make an approval/instruction claim without a verified user source (${p.provenanceKind}).`
          : `Generated instructions or permissions have no matching user source. (reason=provenance, kind=${p.provenanceKind}, line="${p.provenanceLine}")`,
      };
    }
  } else if (split.provenanceSummary && typeof log === 'function') {
    log('warn', `soft provenance warning allowed by auditProvenanceBlock: false (kind=${split.provenanceSummary.provenanceKind})`);
  }

  if (hardConflicts.length > 0) {
    const first = hardConflicts[0];
    const { firstSeq, sourceKind, nonUserSourceKinds } = collectSourceKindMeta(session, hardConflicts);
    return {
      ok: false, isHardRedline: true, split, audit: auditReport,
      code: 'CONSTRAINT_LOST', constraintSeq: firstSeq, constraintReason: first?.reason ?? null, constraintSourceKind: sourceKind,
      ...(nonUserSourceKinds.length > 0 ? { constraintSourceKinds: nonUserSourceKinds } : {}),
      message: continuation
        ? `Continuation notes lost or altered a hard source constraint (seq=${firstSeq ?? 'unknown'}, reason=${first?.reason}).`
        : `summary failed source constraint audit (seq=${firstSeq}, reason=${first?.reason})`,
    };
  }

  if (policy?.auditEnabled === false) return { ok: true, audit: auditReport, split };

  const enforcedSoft = [...softConflicts, ...(policy?.auditBlockOnLoss !== false ? coverageItems : [])];
  if (enforcedSoft.length > 0) {
    if (softenCoverageForFocus === true && softConflicts.length === 0) {
      if (typeof log === 'function') {
        log('warn', `focus-mode constraint audit ${compactionId}: softened ${coverageItems.length}/${auditReport?.checked ?? 0} non-polarity coverage gap(s) (worst coverage ${auditReport?.worstCoverage}) during explicit manual /compact <focus>`);
      }
      return { ok: true, audit: auditReport, split };
    }
    if (
      continuation &&
      allowAcceptedFallback &&
      policy?.auditExhaustionPolicy !== 'block' &&
      enforcedSoft.every((i) => i?.reason === 'coverage') &&
      enforcedSoft.length <= maxAuditFallbackConflicts
    ) {
      return { ok: true, audit: auditReport, split };
    }
    const first = softConflicts[0] ?? coverageItems[0];
    const { firstSeq, sourceKind, nonUserSourceKinds } = collectSourceKindMeta(session, enforcedSoft);
    return {
      ok: false, isHardRedline: false, split, audit: auditReport,
      code: 'CONSTRAINT_LOST', constraintSeq: firstSeq, constraintReason: first?.reason ?? null, constraintSourceKind: sourceKind,
      ...(nonUserSourceKinds.length > 0 ? { constraintSourceKinds: nonUserSourceKinds } : {}),
      message: continuation
        ? `Continuation notes lost source constraint (seq=${firstSeq ?? 'unknown'}, reason=${first?.reason ?? 'coverage'}).`
        : `summary failed source constraint audit (seq=${firstSeq}, reason=${first?.reason})`,
    };
  }
  return { ok: true, audit: auditReport, split };
}

export function evaluateCheckpointAuditGate(args) {
  return evaluateAuditGateCore({ ...args, continuation: false });
}

export function checkCheckpointSizeReduction({
  blocks,
  rawText,
  shadowedTokenCount,
  shadowedCanonicalBytes,
  estimateTokens,
  localCheckpointBudgetTokens = null,
}) {
  const checkpointTokens = estimateTokens(blocks);
  const checkpointBytes = canonicalMessageBytes([{ role: 'user', content: blocks }]);
  const localBudget = normBudget(localCheckpointBudgetTokens);
  const hasTokenCap = Number.isFinite(shadowedTokenCount) && shadowedTokenCount > 0;
  const hasByteCap = Number.isFinite(shadowedCanonicalBytes) && shadowedCanonicalBytes > 0;
  const effTokenLimit = localBudget !== null ? (hasTokenCap ? Math.min(shadowedTokenCount - 1, localBudget) : localBudget) : (hasTokenCap ? shadowedTokenCount - 1 : Infinity);
  const localTargetExceeded = localBudget !== null && checkpointTokens > localBudget;
  const tokensExceeded = hasTokenCap && checkpointTokens >= shadowedTokenCount;
  const SMALL_SPAN_BYTE_GUARD_FLOOR = 4096;
  const enforceByteCap =
    hasByteCap &&
    (shadowedCanonicalBytes >= SMALL_SPAN_BYTE_GUARD_FLOOR || !hasTokenCap || tokensExceeded);
  const bytesExceeded = enforceByteCap && checkpointBytes >= shadowedCanonicalBytes;
  if (checkpointTokens > effTokenLimit || tokensExceeded || bytesExceeded) {
    const proseBytes = Buffer.byteLength(summaryProse(rawText), 'utf8');
    const fixedBytes = Math.max(0, checkpointBytes - proseBytes);
    const maxFromCanonical = hasByteCap ? Math.max(0, shadowedCanonicalBytes - fixedBytes - 1) : Math.max(0, proseBytes - 1);
    let maxFromTokens = maxFromCanonical;
    if (Number.isFinite(effTokenLimit) && checkpointTokens > effTokenLimit) {
      const excess = Math.max(0, checkpointTokens - effTokenLimit);
      const proseTok = approxTokens(summaryProse(rawText));
      maxFromTokens = Math.max(0, Math.min(Math.max(512, proseBytes - excess * 3), Math.max(512, Math.floor((effTokenLimit - Math.max(0, checkpointTokens - proseTok)) * 2.8))));
    }
    const maxSummaryBytes = Math.min(maxFromCanonical, maxFromTokens);
    const reduceBy = Math.max(1, proseBytes - maxSummaryBytes);
    const message =
      checkpointTokens > effTokenLimit || tokensExceeded
        ? localTargetExceeded
          ? `complete checkpoint exceeds local target budget (${checkpointTokens} > ${localBudget} tokens; maxSummaryBytes=${maxSummaryBytes}, reduce summary prose by at least ${reduceBy} UTF-8 bytes)`
          : `complete checkpoint is not smaller than its source span (${checkpointTokens} >= ${shadowedTokenCount} tokens, ${checkpointBytes}/${shadowedCanonicalBytes} bytes; maxSummaryBytes=${maxSummaryBytes}, reduce summary prose by at least ${reduceBy} UTF-8 bytes)`
        : `complete checkpoint does not reduce canonical UTF-8 message bytes (${checkpointBytes} >= ${shadowedCanonicalBytes} bytes; maxSummaryBytes=${maxSummaryBytes}, reduce summary prose by at least ${reduceBy} UTF-8 bytes)`;
    return { ok: false, code: 'SUMMARY_NOT_SMALLER', ...(localTargetExceeded ? { localTargetExceeded: true } : {}), message, maxSummaryBytes };
  }
  return { ok: true, checkpointTokens, checkpointBytes };
}

export function compileAndValidateCheckpoint({
  rawText, language = 'en', format = 'v2', session = null, shadowedSeqs = [], preserved = [],
  expectedUserMessages = [], referenceMessages = [], memorySelection = null, progressSelection = null,
  policy = DEFAULT_CONFIG, compactionId = '', buildBlocks, estimateTokens,
  shadowedTokenCount, shadowedCanonicalBytes, localCheckpointBudgetTokens = null,
  pinnedRulesBlock = '', surfaceNodes = null, replaceGeneration = 0, softenCoverageForFocus = false,
  runAudit = null, auditSelection = null, splitLost = null, log = null,
}) {
  const structure = validateSummaryStructure(rawText ?? '', { language, format });
  if (!structure.ok) return structure;
  const retired = memorySelection ? retiredMemoryPresent(rawText, memorySelection) : null;
  if (retired) {
    return { ok: false, code: 'RETIRED_MEMORY_REINTRODUCED', message: `Remove the ${retired.reason} request from seq ${retired.seq}; it is no longer active.` };
  }
  const compiledRawText = materializeUserMessageSection(deduplicateNotes(rawText, preserved), preserved, language, { format: structure.format });
  const summary = [{ type: 'text', text: compiledRawText }];
  const compiled = validateSummaryStructure(compiledRawText, { language, format: structure.format });
  if (!compiled.ok) return compiled;
  const listed = validateUserMessageSection(compiled.userSectionBody, preserved, { userSectionNumber: compiled.userSectionNumber });
  if (!listed.ok) return listed;

  let reinjectInfo = null;
  const blocks = buildBlocks(summary, compiledRawText, pinnedRulesBlock, { suppressTelemetry: true, onReinjectMeasured: (info) => { reinjectInfo = info; } });
  const coverage = validateCheckpointCoverage(blocks, preserved, { expected: preserved });
  if (!coverage.ok) return coverage;

  const sizeVerdict = checkCheckpointSizeReduction({ blocks, rawText: compiledRawText, shadowedTokenCount, shadowedCanonicalBytes, estimateTokens, localCheckpointBudgetTokens });
  if (!sizeVerdict.ok) return { ...sizeVerdict, rawText: compiledRawText, summary };

  if (progressSelection) {
    const pv = validateProgressFacts(compiledRawText, progressSelection);
    if (!pv.ok) return { ...pv, rawText: compiledRawText, summary };
  }

  const provenance = auditInstructionProvenance({
    userMessages: memorySelection?.provenanceUserMessages ?? expectedUserMessages,
    retiredDecisions: memorySelection?.provenanceRetiredDecisions ?? memorySelection?.decisions,
    summaryText: compiledRawText,
    referenceMessages,
  });
  if (provenance.length > 0) {
    const p = summarizeProvenanceFailures(provenance);
    if (p.hardProvenance.length > 0 || policy?.auditProvenanceBlock !== false) {
      return {
        ok: false, code: 'CONSTRAINT_LOST', constraintReason: 'provenance', provenanceLine: p.provenanceLine, provenanceKind: p.provenanceKind,
        message: `Generated instructions or permissions have no matching user source. (reason=provenance, kind=${p.provenanceKind}, line="${p.provenanceLine}")`,
        audit: { lost: provenance }, rawText: compiledRawText, summary,
      };
    }
    log?.('warn', `soft provenance warning allowed by auditProvenanceBlock: false (kind=${p.provenanceKind})`);
  }

  const checkpointText = Array.isArray(blocks) ? blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : undefined;
  const auditReport = typeof runAudit === 'function'
    ? runAudit({ rawText: compiledRawText, blocks })
    : auditSelection
      ? auditMemorySelection({
          selection: auditSelection, summaryText: compiledRawText, checkpointText,
          threshold: policy?.auditCoverageThreshold ?? DEFAULT_CONFIG.auditCoverageThreshold,
          coverageScope: policy?.auditCoverageScope ?? DEFAULT_CONFIG.auditCoverageScope,
          includeAllConflicts: true, referenceMessages,
        })
      : null;

  const sourceIdentityHash = computeSourceIdentityHash({ shadowedSeqs, preserved, memorySelection });
  const validatedEntry = {
    ...buildValidatedReuseKey({ rawText: compiledRawText, surfaceNodes, replaceGeneration, pinnedRulesBlock, format: compiled.format, sourceIdentityHash, localCheckpointBudgetTokens }),
    blocks, reinjectInfo,
  };
  if (auditReport) {
    const gate = evaluateAuditGateCore({ auditReport, policy, session, softenCoverageForFocus, compactionId, splitLost, log, continuation: false });
    if (!gate.ok) {
      return {
        ok: false, code: gate.code, audit: gate.audit,
        ...(gate.constraintSeq !== undefined ? { constraintSeq: gate.constraintSeq } : {}),
        ...(gate.constraintReason !== undefined ? { constraintReason: gate.constraintReason } : {}),
        ...(gate.constraintSourceKind !== undefined ? { constraintSourceKind: gate.constraintSourceKind } : {}),
        ...(gate.constraintSourceKinds !== undefined ? { constraintSourceKinds: gate.constraintSourceKinds } : {}),
        ...(gate.provenanceLine !== undefined ? { provenanceLine: gate.provenanceLine } : {}),
        ...(gate.provenanceKind !== undefined ? { provenanceKind: gate.provenanceKind } : {}),
        message: gate.message, rawText: compiledRawText, summary, blocks, reinjectInfo,
        pendingValidated: gate.isHardRedline ? null : validatedEntry,
      };
    }
  }
  return { ok: true, listed, format: compiled.format, userSectionNumber: compiled.userSectionNumber, rawText: compiledRawText, summary, blocks, reinjectInfo, sourceIdentityHash, validated: validatedEntry, audit: auditReport };
}

export function validateContinuationAuditGate({
  text, checkpoint, selection, referenceMessages = [], session = null, policy = DEFAULT_CONFIG,
  compactionId = '', allowAcceptedFallback = false, softenCoverageForFocus = false,
  auditCoverageScope = DEFAULT_CONFIG.auditCoverageScope, onSoftAuditWarning = null,
  logger = null, maxAuditFallbackConflicts = 3,
}) {
  const auditReport = auditMemorySelection({
    selection, summaryText: text, checkpointText: checkpoint, threshold: policy.auditCoverageThreshold,
    coverageScope: auditCoverageScope, includeAllConflicts: true, referenceMessages,
  });
  if (!auditReport.lost.length) {
    if (auditReport.softCoverageCount > 0) {
      logger?.warn?.(`[compaction-weave] continuation constraint audit ${compactionId}: ${auditReport.softCoverageCount} out-of-window (${auditReport.coverageScope}) ordinary coverage gap(s) allowed without blocking`);
    }
    return { ok: true, audit: auditReport };
  }
  const gate = evaluateAuditGateCore({
    auditReport, policy, session, softenCoverageForFocus, compactionId,
    log: logger ? (_, m) => logger.warn(`[compaction-weave] ${m}`) : null,
    continuation: true, allowAcceptedFallback, maxAuditFallbackConflicts,
  });
  if (gate.ok && gate.split?.provenanceSummary && !gate.split.provenanceBlocked) onSoftAuditWarning?.(gate.split.provenanceSummary);
  if (!gate.ok) {
    const kept = gate.split ? [...gate.split.polarity, ...gate.split.provenance, ...gate.split.hardConflicts, ...gate.split.softConflicts, ...(policy.auditBlockOnLoss !== false ? gate.split.coverageOnly : [])] : auditReport.lost;
    return {
      ok: false, code: gate.code,
      ...(gate.constraintSeq !== undefined ? { constraintSeq: gate.constraintSeq } : {}),
      ...(gate.constraintReason !== undefined ? { constraintReason: gate.constraintReason } : {}),
      ...(gate.constraintSourceKind !== undefined ? { constraintSourceKind: gate.constraintSourceKind } : {}),
      ...(gate.provenanceKind !== undefined ? { provenanceKind: gate.provenanceKind } : {}),
      ...(gate.provenanceLine !== undefined ? { provenanceLine: gate.provenanceLine } : {}),
      message: gate.message, audit: { ...auditReport, lost: kept },
    };
  }
  return { ok: true, audit: auditReport };
}

export function precheckRequiredCheckpointFloor({
  shadowedTokens, requiredFloorTokens, targetBudgetTokens = null, messageBudgetTokens = null,
} = {}) {
  const span = Number.isFinite(shadowedTokens) ? shadowedTokens : 0;
  const floor = Number.isFinite(requiredFloorTokens) ? requiredFloorTokens : 0;
  if (floor > 0 && span > 0 && floor >= span) {
    return { feasible: false, reason: 'floor-exceeds-span', requiredFloorTokens: floor, shadowedTokens: span };
  }
  if (Number.isFinite(targetBudgetTokens) && targetBudgetTokens > 0 && floor > targetBudgetTokens) {
    return { feasible: false, reason: 'floor-exceeds-target-budget', requiredFloorTokens: floor, targetBudgetTokens, messageBudgetTokens };
  }
  return { feasible: true, requiredFloorTokens: floor, shadowedTokens: span };
}

export function computeDeferralIdentity({ shadowedSeqs = [], sourceHash = '', reasonCode = '', policyFingerprint = '' } = {}) {
  return sha256Hex({
    shadowedSeqs: Array.isArray(shadowedSeqs) ? shadowedSeqs.filter(Number.isSafeInteger) : [],
    sourceHash: String(sourceHash ?? ''), reasonCode: String(reasonCode ?? ''), policyFingerprint: String(policyFingerprint ?? ''),
  });
}
