// Layer 4: Constraint coverage, polarity, numeric, and provenance compaction audit.

import { actionState } from '../action-state.js';
import { instructionText, isReferencePrefixOnly, isSystemReminderOnly } from '../instruction-source.js';
import { isReferenceContextKind } from '../source-provenance.js';
import { summaryProse } from '../validate.js';
import {
  ASCII_TOKEN_RE,
  CN_MODAL,
  COMMAND,
  EN_MODAL,
  candidateSeqCitations,
  cjkBigramsOf,
  coverageOf,
  coverageTokens,
  normalize,
  proseOnly,
  ruleNegative,
  stripCodeAndCommentBlocks,
  stripExplicitValueCorrection,
  stripNegAndModal,
  stripNumbersForTopic,
  stripQuantityTokens,
  stripSeqCitations,
} from './normalize.js';
import {
  canonicalFactToken,
  canonicalNumsKey,
  hasSameFamilyNumericMagnitudeDiff,
  identifierImpliedUnits,
  isBoundHistoricalValue,
  isPercentUnitOnlyDiff,
  numericFacts,
  numericFactsEquivalent,
  scalarRequirement,
  scalarSubjectVerdict,
  singleNumericFactMatches,
  splitNumUnit,
} from './numeric.js';
import {
  LOWER_BOUND_RE,
  STRICT_LOWER_BOUND_RE,
  STRICT_UPPER_BOUND_RE,
  UPPER_BOUND_RE,
  conditionParts,
  equivalentAntonymPolarity,
  equivalentNumericBoundPolarity,
  exceptionTarget,
  hasRequirementNumericCue,
  inheritSemicolonNegation,
  isInstructionLine,
  localPolaritySegments,
  namespacePrefixOf,
  scopesCompatible,
  scopeSetOf,
  sourceEvidenceSentences,
  splitContrastClausesWithEnclosing,
  stripPurposeAvoidClause,
  stripStaticSkillCatalogs,
} from './clauses.js';
import {
  DISABLE_ENABLE_CUE_RE,
  EQUIV_NECESSITY_COND_RE,
  GENERIC_NECESSITY_PRED_RE,
  NORMATIVE_OR_CURRENT_CLAIM_RE,
  clauseMatchesSource,
  conflictForPair,
  extractBooleanSwitches,
  extractCliFlags,
  hasRangeDirectionConflict,
  isEligibleKeyOverrideLine,
  laterScopeDominates,
  lineFactsPreservedIn,
  normativeSourceSegments,
  preposedCnThresholdSatisfied,
  queryFeatureTokens,
  sharesPreservedCliOrBoolPolarity,
  subQueriesForLine,
} from './polarity.js';
import { auditInstructionProvenance } from './provenance.js';

const ACTIVE_FILES_TAG_RE = /<active-workspace-files\b[^>]*>[\s\S]*?<\/active-workspace-files>/gi;
const EXCLUSIVE_SCOPE_RE = /(?:仅(?:限|在|对|针对)?|只(?:限|在|对|针对)?|仅仅|专门|单独|\b(?:only|solely|exclusively)\b)/i;
const STRIP_SCOPE_TOKENS_RE =
  /\b(?:production|prod|staging|development|dev|testing|test)\b|生产|测试|预发布|预发|(?:服务器|批次?|第|阶段|轮|组|步)\s*\d+|\b(?:phase|stage|round|cycle|batch|step|turn|iteration)\s*#?\d+\b/gi;
const ENV_CANON_KEYS = ['env:prod', 'env:staging', 'env:dev', 'env:test'];

function canonicalEnvScopeKey(scope) {
  switch (scope) {
    case 'production':
    case '生产':
      return 'env:prod';
    case 'staging':
    case '预发布':
      return 'env:staging';
    case 'development':
      return 'env:dev';
    case 'test':
    case '测试':
      return 'env:test';
    default:
      return scope;
  }
}

function envScopePatternFor(canonKey) {
  switch (canonKey) {
    case 'env:prod':
      return /(?:\bprod(?:uction)?\b|生产)/i;
    case 'env:staging':
      return /(?:\bstaging\b|预发布|预发)/i;
    case 'env:dev':
      return /(?:\bdev(?:elopment)?\b|开发环境)/i;
    case 'env:test':
      return /(?:\btest(?:ing|s)?\b|测试)/i;
    default:
      return null;
  }
}

function hasTargetScope(scopeSet) {
  for (const s of scopeSet) {
    if (s.startsWith('target:')) return true;
  }
  return false;
}

function extractCanonEnvAndNumScopes(scopeSet) {
  const out = new Set();
  for (const s of scopeSet) {
    if (s.startsWith('target:')) continue;
    const ck = canonicalEnvScopeKey(s);
    if (ck.startsWith('env:')) out.add(ck);
  }
  return out;
}

function detectAllCanonScopes(text, scopeSet) {
  const out = extractCanonEnvAndNumScopes(scopeSet);
  for (const ek of ENV_CANON_KEYS) {
    if (envScopePatternFor(ek).test(text)) out.add(ek);
  }
  return out;
}

function clauseCoversRequiredScopes(
  reqScopes,
  reqCanonEnvNum,
  reqNs,
  candText,
  candNorm,
  candScopes,
  candCanonEnvNum,
  candNs,
  isExclusive,
) {
  if (reqNs && candNs !== reqNs && !(candNs === null && candNorm.includes(reqNs))) return false;
  for (const s of reqScopes) {
    if (s.startsWith('target:')) {
      const bare = s.slice(7);
      if (!candScopes.has(s) && (!bare || !candNorm.includes(bare))) return false;
      continue;
    }
    const ck = canonicalEnvScopeKey(s);
    if (ck.startsWith('env:')) {
      if (candCanonEnvNum.has(ck)) continue;
      const re = envScopePatternFor(ck);
      if (!re || !re.test(candText)) return false;
      if (ck === 'env:test') {
        for (const other of candCanonEnvNum) {
          if (other.startsWith('env:') && !reqCanonEnvNum.has(other)) return false;
        }
      }
      continue;
    }
  }
  if (isExclusive) {
    for (const s of candCanonEnvNum) {
      if (!reqCanonEnvNum.has(s)) return false;
    }
  }
  return true;
}

function hasStrictSupersetScope(candCanonEnvNum, reqCanonEnvNum) {
  if (reqCanonEnvNum.size === 0 || candCanonEnvNum.size <= reqCanonEnvNum.size) return false;
  for (const s of reqCanonEnvNum) {
    if (!candCanonEnvNum.has(s)) return false;
  }
  return true;
}

function resolveSafePurposeMain(line) {
  const purposeMain = stripPurposeAvoidClause(line);
  if (!purposeMain || !isInstructionLine(purposeMain)) return null;
  if (conditionParts(line) !== null && conditionParts(purposeMain) === null) return null;
  const idx = line.indexOf(purposeMain);
  const removedPart = idx >= 0 ? `${line.slice(0, idx)} ${line.slice(idx + purposeMain.length)}`.trim() : line;
  if (hasRequirementNumericCue(removedPart)) return null;
  if (numericFacts(line).length > numericFacts(purposeMain).length) return null;
  const lineScopes = scopeSetOf(line);
  const mainScopes = scopeSetOf(purposeMain);
  for (const s of lineScopes) {
    if (!mainScopes.has(s)) return null;
  }
  if (namespacePrefixOf(line) !== namespacePrefixOf(purposeMain)) return null;
  return purposeMain;
}

function pushIndexEntry(map, key, value, deduplicate = false) {
  let arr = map.get(key);
  if (!arr) {
    arr = [];
    map.set(key, arr);
  }
  if (!deduplicate || !arr.includes(value)) arr.push(value);
}

function numberedScopesList(text) {
  const out = [];
  for (const scope of scopeSetOf(text)) {
    if (/\d/.test(scope)) out.push(scope);
  }
  return out;
}

function numberedScopesListCompatible(sourceScopes, candidateScopes) {
  return sourceScopes.length === 0 || candidateScopes.length === 0 ||
    (sourceScopes.length === candidateScopes.length && sourceScopes.every((scope) => candidateScopes.includes(scope)));
}

function sameTokenSet(a, b) {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const tok of a) {
    if (!b.has(tok)) return false;
  }
  return true;
}

function getVerifiedExactOwnerIds(ci, cm, memo) {
  if (cm.verifiedExactOwnerIds !== null) return cm.verifiedExactOwnerIds;
  const rawOwners = cm.exactOwnerLineIds;
  if (!rawOwners || rawOwners.length === 0) {
    cm.verifiedExactOwnerIds = [];
    return cm.verifiedExactOwnerIds;
  }
  const verified = [];
  for (let i = 0; i < rawOwners.length; i += 1) {
    const ownerId = rawOwners[i];
    if (memo.getConflict(ownerId, ci) === null) verified.push(ownerId);
  }
  cm.verifiedExactOwnerIds = verified;
  return verified;
}

function buildSummaryIndex(summaryClauseEntries, limit) {
  const clauseCount = summaryClauseEntries.length;
  const useCandidateIndex = clauseCount >= 12 && limit >= 0.25;
  const clausesByFeat = useCandidateIndex ? new Map() : null;
  const clausesByScalarSubject = useCandidateIndex ? new Map() : null;
  const clausesByActionKey = useCandidateIndex ? new Map() : null;
  const clausesByBoolKey = useCandidateIndex ? new Map() : null;
  const clausesByFlagStem = useCandidateIndex ? new Map() : null;
  const clausesByCanonFact = useCandidateIndex ? new Map() : null;
  const clausesByCanonScope = new Map();
  const alwaysCheckClauses = useCandidateIndex ? [] : null;
  const disableEnableClauses = useCandidateIndex ? [] : null;
  const exactClauseIndicesByNorm = new Map();
  const enclosingNumsCache = new Map();

  const clauseMeta = summaryClauseEntries.map((entry, ci) => {
    const text = typeof entry === 'string' ? entry : entry.text;
    const enclosingSentence = typeof entry === 'string' ? entry : (entry.enclosingSentence ?? entry.text);
    const norm = normalize(text);
    const clean = stripSeqCitations(text).replace(/^\s*(?:>\s*)+/, '');
    const cleanNorm = normalize(clean);
    const featSet = useCandidateIndex ? queryFeatureTokens(cleanNorm || norm) : null;
    const cNums = numericFacts(text);
    let enclosingNums = cNums;
    if (enclosingSentence !== text) {
      enclosingNums = enclosingNumsCache.get(enclosingSentence);
      if (!enclosingNums) {
        enclosingNums = numericFacts(enclosingSentence);
        enclosingNumsCache.set(enclosingSentence, enclosingNums);
      }
    }
    const cScopeSet = scopeSetOf(text);
    const cCanonEnvNumScopes = extractCanonEnvAndNumScopes(cScopeSet);
    const cAllCanonScopes = detectAllCanonScopes(text, cScopeSet);
    const cNamespacePrefix = namespacePrefixOf(text);
    if (cleanNorm) pushIndexEntry(exactClauseIndicesByNorm, cleanNorm, ci, true);
    if (norm && norm !== cleanNorm) pushIndexEntry(exactClauseIndicesByNorm, norm, ci, true);
    for (const sk of cAllCanonScopes) pushIndexEntry(clausesByCanonScope, sk, ci, true);
    if (useCandidateIndex) {
      if (norm.length === 0 || norm.length > 2048) {
        alwaysCheckClauses.push(ci);
      } else if (DISABLE_ENABLE_CUE_RE.test(norm)) {
        disableEnableClauses.push(ci);
      }
      for (const feat of featSet) pushIndexEntry(clausesByFeat, feat, ci);
      const cStripped = stripExplicitValueCorrection(clean.replace(/^\s*(?:[-*•+]|\d+[.)])\s+/, '').trim());
      const cScalar = scalarRequirement(cStripped);
      if (cScalar?.subject) pushIndexEntry(clausesByScalarSubject, cScalar.subject, ci);
      const cAct = actionState(text) ?? actionState(clean);
      if (cAct?.key) pushIndexEntry(clausesByActionKey, cAct.key, ci);
      for (const seg of localPolaritySegments(text)) {
        const segAct = actionState(seg);
        if (segAct?.key) pushIndexEntry(clausesByActionKey, segAct.key, ci, true);
      }
      for (const k of extractBooleanSwitches(text).keys()) pushIndexEntry(clausesByBoolKey, k, ci);
      for (const stem of extractCliFlags(text).keys()) pushIndexEntry(clausesByFlagStem, stem, ci);
      for (const tok of cNums) {
        const cf = canonicalFactToken(tok);
        if (cf.includes(':')) pushIndexEntry(clausesByCanonFact, cf, ci, true);
      }
    }
    return {
      text,
      enclosingSentence,
      enclosingNums,
      norm,
      clean,
      cleanNorm,
      featSet,
      cleanTokSet: null,
      cNums,
      scopeSet: cScopeSet,
      canonEnvNumScopes: cCanonEnvNumScopes,
      namespacePrefix: cNamespacePrefix,
      numberedScopes: numberedScopesList(text),
      exactOwnerLineIds: null,
      verifiedExactOwnerIds: null,
      seqs: candidateSeqCitations(text),
      hasNormativeOrCurrentClaim:
        CN_MODAL.test(norm) ||
        EN_MODAL.test(norm) ||
        COMMAND.test(norm) ||
        NORMATIVE_OR_CURRENT_CLAIM_RE.test(norm),
      neg: ruleNegative(text),
      numsKey: canonicalNumsKey(text),
    };
  });

  return {
    clauseCount,
    clauseMeta,
    useCandidateIndex,
    exactClauseIndicesByNorm,
    clausesByFeat,
    clausesByScalarSubject,
    clausesByActionKey,
    clausesByBoolKey,
    clausesByFlagStem,
    clausesByCanonFact,
    clausesByCanonScope,
    alwaysCheckClauses,
    disableEnableClauses,
    candHitCounts: useCandidateIndex ? new Uint16Array(clauseCount) : null,
    candQueued: useCandidateIndex ? new Uint8Array(clauseCount) : null,
    candTouched: useCandidateIndex ? [] : null,
    candPool: useCandidateIndex ? [] : null,
  };
}

function allNumericFactsPreserved(requiredFacts, availableFacts, reqText, availText) {
  if (!requiredFacts.length) return true;
  if (availableFacts.length < requiredFacts.length) return false;
  const reqImplied = identifierImpliedUnits(reqText);
  const availImplied = identifierImpliedUnits(availText);
  const used = new Uint8Array(availableFacts.length);
  for (const rTok of requiredFacts) {
    let matched = -1;
    for (let j = 0; j < availableFacts.length; j += 1) {
      if (!used[j] && singleNumericFactMatches(rTok, availableFacts[j], reqImplied, availImplied)) {
        matched = j;
        break;
      }
    }
    if (matched < 0) return false;
    used[matched] = 1;
  }
  return true;
}

const CONDITIONAL_CUE_FOR_FALLBACK_RE =
  /\b(?:if|unless|when|whenever|only\s+(?:if|when|after)|provided\s+that|in\s+case|as\s+long\s+as)\b|如果|倘若|假如|除非|只有|仅当|一旦|每当|若|当(?![前天今时下中])|(?:情况下|前提下|条件下)/i;
const TEMPORAL_BEFORE_RE = /\b(?:before|prior\s+to)\b|之前|以前/i;
const TEMPORAL_AFTER_RE = /\b(?:after|once|following)\b|之后|以后/i;
const CN_NUMERAL_THRESHOLD_RE =
  /[零〇一二两三四五六七八九十百]{1,6}\s*(?:天|日|周|个?月|年|个?小时|分钟?|秒|次|个|条|项|元|%)/;

function isConflictHeuristicFallbackEligible(conflict, { line, lm, cm, ci, lineId, memo, limit }) {
  if (!conflict) return false;
  if (conflict.reason === 'condition') {
    if (conditionParts(cm.text) === null && !CONDITIONAL_CUE_FOR_FALLBACK_RE.test(cm.text)) {
      return false;
    }
    if ((/\bunless\b|除非/i.test(line)) !== (/\bunless\b|除非/i.test(cm.text))) {
      return false;
    }
    if (hasRangeDirectionConflict(line, cm.text)) {
      return false;
    }
    const sHasLow = LOWER_BOUND_RE.test(line) || STRICT_LOWER_BOUND_RE.test(line);
    const sHasHigh = UPPER_BOUND_RE.test(line) || STRICT_UPPER_BOUND_RE.test(line);
    const cHasLow = LOWER_BOUND_RE.test(cm.text) || STRICT_LOWER_BOUND_RE.test(cm.text);
    const cHasHigh = UPPER_BOUND_RE.test(cm.text) || STRICT_UPPER_BOUND_RE.test(cm.text);
    if ((sHasLow && !sHasHigh && cHasHigh && !cHasLow) || (sHasHigh && !sHasLow && cHasLow && !cHasHigh)) {
      return false;
    }
    const sCond = conditionParts(line);
    const cCond = conditionParts(cm.text);
    if (sCond && cCond) {
      const sBefore = TEMPORAL_BEFORE_RE.test(sCond.predicate);
      const cBefore = TEMPORAL_BEFORE_RE.test(cCond.predicate);
      const sAfter = TEMPORAL_AFTER_RE.test(sCond.predicate);
      const cAfter = TEMPORAL_AFTER_RE.test(cCond.predicate);
      if ((sBefore && !sAfter && cAfter && !cBefore) || (sAfter && !sBefore && cBefore && !cAfter)) {
        return false;
      }
      const sNeg = ruleNegative(sCond.predicate);
      const cNeg = ruleNegative(cCond.predicate);
      if (sNeg !== cNeg && !equivalentAntonymPolarity(sCond.predicate, cCond.predicate, sNeg, cNeg, limit)) {
        return false;
      }
    }
    if (lm.sNums.length > 0 && !allNumericFactsPreserved(lm.sNums, cm.cNums, line, cm.text)) {
      return false;
    }
    if (lm.sNums.length === 0 && cm.cNums.length > 0 && CN_NUMERAL_THRESHOLD_RE.test(line)) {
      return false;
    }
    return true;
  }
  if (conflict.reason === 'value') {
    if (memo.getScalarMatch(lineId, ci) === 'mismatch') return false;
    if (lm.sNums.length < 2) return false;
    if (cm.cNums.length <= lm.sNums.length) return false;
    return allNumericFactsPreserved(lm.sNums, cm.cNums, line, cm.text);
  }
  return false;
}

function createLineInterner() {
  const lineIdByText = new Map();
  const lineMeta = [];
  const internLine = (line) => {
    let id = lineIdByText.get(line);
    if (id !== undefined) return id;
    id = lineMeta.length;
    lineIdByText.set(line, id);
    const lineNoCorrection = stripExplicitValueCorrection(line);
    const strippedBullet = stripSeqCitations(line).replace(/^\s*(?:[-*•+]|\d+[.)])\s+/, '').trim();
    const sScalar = scalarRequirement(stripExplicitValueCorrection(strippedBullet));
    const norm = normalize(line);
    const lineToks = coverageTokens(line);
    const lineUniqueLen = new Set(lineToks).size;
    const scopeSet = scopeSetOf(line);
    lineMeta.push({
      line,
      norm,
      lineNoCorrection,
      srcNeg: ruleNegative(line),
      lineIsScalar: sScalar !== null,
      scalarSubject: sScalar?.subject ?? null,
      sNums: numericFacts(line),
      numsKey: canonicalNumsKey(line),
      scopeSet,
      canonEnvNumScopes: extractCanonEnvAndNumScopes(scopeSet),
      namespacePrefix: namespacePrefixOf(line),
      isExclusiveScope: EXCLUSIVE_SCOPE_RE.test(line),
      purposeMain: resolveSafePurposeMain(line),
      numberedScopes: numberedScopesList(line),
      tokSet: null,
      minPeerNeeded: lineToks.length === 0 ? 0 : Math.max(1, Math.ceil(0.75 * lineToks.length) - (lineToks.length - lineUniqueLen)),
      factsPreservedInSummary: null,
      matchedIndices: null,
    });
    return id;
  };
  return { lineMeta, internLine };
}

function buildPeerLineIndex(allTrustedEntries, entryLineIds, lineMeta, clauseCount) {
  const uniqueLineCount = lineMeta.length;
  const usePeerEntryIndex = uniqueLineCount >= 12 && clauseCount >= 12;
  const lineIdsByFeat = usePeerEntryIndex ? new Map() : null;
  const alwaysCheckLineIds = usePeerEntryIndex ? [] : null;
  let minPeerNeededFloor = Infinity;
  if (usePeerEntryIndex) {
    for (let lid = 0; lid < uniqueLineCount; lid += 1) {
      const lm = lineMeta[lid];
      if (lm.norm.length === 0 || lm.norm.length > 2048 || lm.minPeerNeeded <= 0) {
        alwaysCheckLineIds.push(lid);
        continue;
      }
      const lineToks = coverageTokens(lm.line);
      if (lineToks.every((t) => t.length === 1 && !ASCII_TOKEN_RE.test(t))) {
        alwaysCheckLineIds.push(lid);
        continue;
      }
      if (lm.minPeerNeeded < minPeerNeededFloor) minPeerNeededFloor = lm.minPeerNeeded;
      for (const feat of queryFeatureTokens(lm.norm)) {
        pushIndexEntry(lineIdsByFeat, feat, lid);
      }
    }
  }
  const lineEntriesByLineId = usePeerEntryIndex ? Array.from({ length: uniqueLineCount }, () => []) : null;
  if (usePeerEntryIndex) {
    for (let pi = 0; pi < allTrustedEntries.length; pi += 1) {
      lineEntriesByLineId[entryLineIds[pi]].push(pi);
    }
  }
  return {
    usePeerEntryIndex,
    lineIdsByFeat,
    alwaysCheckLineIds,
    minPeerNeededFloor: Number.isFinite(minPeerNeededFloor) ? minPeerNeededFloor : 1,
    lineEntriesByLineId,
    peerLineHitCounts: usePeerEntryIndex ? new Uint16Array(uniqueLineCount) : null,
    peerLineQueued: usePeerEntryIndex ? new Uint8Array(uniqueLineCount) : null,
    peerLineTouched: usePeerEntryIndex ? [] : null,
    peerLinePool: usePeerEntryIndex ? [] : null,
  };
}

function createPairMemo(lineMeta, clauseMeta, limit) {
  const clauseCount = clauseMeta.length;
  const totalSlots = lineMeta.length * clauseCount;
  const useFlatMemo = totalSlots > 0 && totalSlots <= 250000;

  const conflictFlat = useFlatMemo ? new Array(totalSlots).fill(false) : null;
  const conflictSparse = useFlatMemo ? null : new Map();
  const scopeFlat = useFlatMemo ? new Uint8Array(totalSlots) : null;
  const scopeSparse = useFlatMemo ? null : new Map();
  const scalarFlat = useFlatMemo ? new Uint8Array(totalSlots) : null;
  const scalarSparse = useFlatMemo ? null : new Map();
  const covLineInNormFlat = useFlatMemo ? new Float64Array(totalSlots).fill(-1) : null;
  const covLineInNormSparse = useFlatMemo ? null : new Map();
  const covLineInCleanFlat = useFlatMemo ? new Float64Array(totalSlots).fill(-1) : null;
  const covLineInCleanSparse = useFlatMemo ? null : new Map();
  const covCleanInLineFlat = useFlatMemo ? new Float64Array(totalSlots).fill(-1) : null;
  const covCleanInLineSparse = useFlatMemo ? null : new Map();

  const memoFloat = (flat, sparse, slot, compute) => {
    if (useFlatMemo) {
      const cached = flat[slot];
      if (cached >= 0) return cached;
      const v = compute();
      flat[slot] = v;
      return v;
    }
    if (sparse.has(slot)) return sparse.get(slot);
    const v = compute();
    sparse.set(slot, v);
    return v;
  };

  return {
    getConflict(lineId, ci) {
      const slot = lineId * clauseCount + ci;
      if (useFlatMemo) {
        const cached = conflictFlat[slot];
        if (cached !== false) return cached;
        const computed = conflictForPair(lineMeta[lineId].line, clauseMeta[ci].text, limit);
        conflictFlat[slot] = computed;
        return computed;
      }
      if (conflictSparse.has(slot)) return conflictSparse.get(slot);
      const computed = conflictForPair(lineMeta[lineId].line, clauseMeta[ci].text, limit);
      conflictSparse.set(slot, computed);
      return computed;
    },
    getScopes(lineId, ci) {
      const slot = lineId * clauseCount + ci;
      if (useFlatMemo) {
        const cached = scopeFlat[slot];
        if (cached !== 0) return cached === 2;
        const ok = scopesCompatible(lineMeta[lineId].line, clauseMeta[ci].text);
        scopeFlat[slot] = ok ? 2 : 1;
        return ok;
      }
      if (scopeSparse.has(slot)) return scopeSparse.get(slot);
      const ok = scopesCompatible(lineMeta[lineId].line, clauseMeta[ci].text);
      scopeSparse.set(slot, ok);
      return ok;
    },
    getScalarMatch(lineId, ci) {
      const slot = lineId * clauseCount + ci;
      if (useFlatMemo) {
        const cached = scalarFlat[slot];
        if (cached !== 0) return cached === 2 ? 'match' : cached === 3 ? 'mismatch' : null;
        const v = scalarSubjectVerdict(lineMeta[lineId].line, clauseMeta[ci].text);
        scalarFlat[slot] = v === 'match' ? 2 : v === 'mismatch' ? 3 : 1;
        return v;
      }
      if (scalarSparse.has(slot)) return scalarSparse.get(slot);
      const v = scalarSubjectVerdict(lineMeta[lineId].line, clauseMeta[ci].text);
      scalarSparse.set(slot, v);
      return v;
    },
    getCovLineInNorm: (lineId, ci) =>
      memoFloat(covLineInNormFlat, covLineInNormSparse, lineId * clauseCount + ci, () =>
        coverageOf(lineMeta[lineId].line, clauseMeta[ci].norm),
      ),
    getCovLineInClean: (lineId, ci) =>
      memoFloat(covLineInCleanFlat, covLineInCleanSparse, lineId * clauseCount + ci, () =>
        coverageOf(lineMeta[lineId].line, clauseMeta[ci].cleanNorm),
      ),
    getCovCleanInLine: (lineId, ci) =>
      memoFloat(covCleanInLineFlat, covCleanInLineSparse, lineId * clauseCount + ci, () =>
        coverageOf(clauseMeta[ci].clean, lineMeta[lineId].norm),
      ),
  };
}

// A match needs `needed` hits among the present postings: absent features have
// zero hits. It must hit one of the P - needed + 1 shortest present lists.
function selectiveFeaturePostings(features, minRequiredHits, index) {
  const needed = Math.max(1, Math.ceil(minRequiredHits));
  const lists = [];
  for (const feature of features) {
    const list = index.get(feature);
    if (list?.length) lists.push(list);
  }
  if (lists.length < needed) return { lists: [], skipped: needed };
  lists.sort((a, b) => a.length - b.length);
  return { lists: lists.slice(0, lists.length - needed + 1), skipped: needed - 1 };
}

function featureCoverage(text, features, normalizedHaystack) {
  const tokens = coverageTokens(text);
  let hits = 0;
  for (const token of tokens) {
    if (ASCII_TOKEN_RE.test(token) ? features.has(token) : coverageOf(token, normalizedHaystack) === 1) hits++;
  }
  return tokens.length ? hits / tokens.length : 1;
}

const POLARITY_INFLECTION_RE = /\b(?:[a-z]+ing|[a-z]+ed|deletes|ignores|enables|disables|removes|creates|updates|omits|drops|skips|misses|forgets|discards|keeps)\b/i;

function canMatchReverseCoverage(text, features, clause, forwardLimit, limit) {
  // Inflection matching has its own normalization; retain those candidates.
  if (POLARITY_INFLECTION_RE.test(text) || POLARITY_INFLECTION_RE.test(clause.text)) return true;
  const forward = featureCoverage(text, clause.featSet, clause.norm);
  if (forward >= forwardLimit) return true;
  const reverseMinimum = Math.min(limit, 0.35);
  if (forward >= reverseMinimum && featureCoverage(clause.text, features, text) >= limit) return true;
  const segments = clause.matchSegments ??= localPolaritySegments(clause.text).map(seg => ({
    text: normalize(seg), features: queryFeatureTokens(seg),
  }));
  return segments.some(seg =>
    featureCoverage(text, seg.features, seg.text) >= reverseMinimum &&
    featureCoverage(seg.text, features, text) >= limit);
}

function collectCandidateClauseIndices(lm, idx, limit) {
  if (!idx.useCandidateIndex || lm.norm.length > 2048) {
    return null;
  }
  const subQueries = subQueriesForLine(lm.line, limit);
  if (!subQueries || subQueries.length === 0) return null;
  const { candPool, candQueued, candHitCounts, candTouched } = idx;
  candPool.length = 0;
  const queueList = (list) => {
    if (!list) return;
    for (let i = 0; i < list.length; i += 1) {
      const ci = list[i];
      if (!candQueued[ci]) {
        candQueued[ci] = 1;
        candPool.push(ci);
      }
    }
  };

  queueList(idx.alwaysCheckClauses);
  if (DISABLE_ENABLE_CUE_RE.test(lm.norm)) queueList(idx.disableEnableClauses);
  if (lm.scalarSubject) queueList(idx.clausesByScalarSubject.get(lm.scalarSubject));
  const checkAction = (actText) => {
    const act = actionState(actText);
    if (act?.key) queueList(idx.clausesByActionKey.get(act.key));
  };
  checkAction(lm.line);
  const cond = conditionParts(lm.line);
  if (cond?.consequence) checkAction(cond.consequence);
  for (const seg of normativeSourceSegments(lm.line)) checkAction(seg);
  for (const k of extractBooleanSwitches(lm.line).keys()) queueList(idx.clausesByBoolKey.get(k));
  for (const stem of extractCliFlags(lm.line).keys()) queueList(idx.clausesByFlagStem.get(stem));
  for (const tok of lm.sNums) {
    const cf = canonicalFactToken(tok);
    if (cf.includes(':')) queueList(idx.clausesByCanonFact.get(cf));
  }

  for (let qi = 0; qi < subQueries.length; qi += 1) {
    const { text, needed, reverseOnlyBelow } = subQueries[qi];
    const feats = queryFeatureTokens(text);
    if (feats.size === 0) continue;
    candTouched.length = 0;
    const postings = selectiveFeaturePostings(feats, needed, idx.clausesByFeat);
    const selectiveNeeded = Math.max(1, needed - postings.skipped);
    for (const list of postings.lists) {
      for (let i = 0; i < list.length; i += 1) {
        const ci = list[i];
        const next = candHitCounts[ci] + 1;
        if (next === 1) candTouched.push(ci);
        candHitCounts[ci] = next;
      }
    }
    for (let i = 0; i < candTouched.length; i += 1) {
      const ci = candTouched[i];
      if (candHitCounts[ci] >= selectiveNeeded && !candQueued[ci]) {
        const cm = idx.clauseMeta[ci];
        // The low forward threshold exists only for the reverse-coverage
        // branch. Common framing alone cannot satisfy that branch.
        if (reverseOnlyBelow && !canMatchReverseCoverage(text, feats, cm, reverseOnlyBelow, limit)) {
          candHitCounts[ci] = 0;
          continue;
        }
        candQueued[ci] = 1;
        candPool.push(ci);
      }
      candHitCounts[ci] = 0;
    }
  }
  for (let i = 0; i < candPool.length; i += 1) candQueued[candPool[i]] = 0;
  candPool.sort((a, b) => a - b);
  return candPool;
}

function recordTop2Peer(top, line, val) {
  if (top.length > 0 && top[0].line === line) {
    if (val > top[0].val) top[0].val = val;
    return;
  }
  if (top.length > 1 && top[1].line === line) {
    if (val > top[1].val) top[1].val = val;
    if (top[1].val > top[0].val) {
      const tmp = top[0];
      top[0] = top[1];
      top[1] = tmp;
    }
    return;
  }
  if (top.length === 0 || val > top[0].val) {
    top.unshift({ line, val });
    if (top.length > 2) top.length = 2;
  } else if (top.length === 1 || val > top[1].val) {
    top[1] = { line, val };
  }
}

function buildPeerIndexForClause(ci, { clauseMeta, allTrustedEntries, entryLineIds, lineMeta, peerIdx, memo, limit }) {
  const explicitMinCov = Math.max(limit, 0.75);
  const cm = clauseMeta[ci];
  const candSeqs = cm.seqs;
  const verifiedExactOwners = getVerifiedExactOwnerIds(ci, cm, memo);
  if (verifiedExactOwners.length > 0 && peerIdx.lineEntriesByLineId) {
    const explicitEntries = [];
    const topForward = [];
    const topReverse = [];
    let ownersHaveValidExact = true;
    for (let oi = 0; oi < verifiedExactOwners.length; oi += 1) {
      const ownerId = verifiedExactOwners[oi];
      const ownerCov = memo.getCovLineInClean(ownerId, ci);
      const candInOwner = memo.getCovCleanInLine(ownerId, ci);
      if (ownerCov < 0.85 || candInOwner < 0.85) {
        ownersHaveValidExact = false;
        break;
      }
      const entryIndices = peerIdx.lineEntriesByLineId[ownerId];
      for (let j = 0; j < entryIndices.length; j += 1) {
        const peerEntry = allTrustedEntries[entryIndices[j]];
        if (candSeqs.size > 0 && candSeqs.has(peerEntry.seq) && ownerCov >= explicitMinCov) {
          explicitEntries.push({ seq: peerEntry.seq, line: peerEntry.line });
        }
        recordTop2Peer(topForward, peerEntry.line, ownerCov);
        recordTop2Peer(topReverse, peerEntry.line, candInOwner);
      }
    }
    if (ownersHaveValidExact && (candSeqs.size === 0 || explicitEntries.length > 0 || topForward.length >= 2)) {
      return { explicitEntries, topForward, topReverse };
    }
  }
  const explicitEntries = [];
  const topForward = [];
  const topReverse = [];

  const checkPeerEntry = (pi) => {
    const pLineId = entryLineIds[pi];
    if (!memo.getScopes(pLineId, ci)) return;
    const peerCov = memo.getCovLineInClean(pLineId, ci);
    const candInPeer = memo.getCovCleanInLine(pLineId, ci);
    const peerEntry = allTrustedEntries[pi];
    const needExplicit = candSeqs.size > 0 && candSeqs.has(peerEntry.seq) && peerCov >= explicitMinCov;
    const needForward = peerCov >= 0.85;
    const needReverse = candInPeer >= 0.85;
    if (!needExplicit && !needForward && !needReverse) return;
    if (memo.getConflict(pLineId, ci) !== null) return;
    if (needExplicit) explicitEntries.push({ seq: peerEntry.seq, line: peerEntry.line });
    if (needForward) recordTop2Peer(topForward, peerEntry.line, peerCov);
    if (needReverse) recordTop2Peer(topReverse, peerEntry.line, candInPeer);
  };

  const cleanToks = coverageTokens(cm.clean);
  const canFilterPeers =
    peerIdx.usePeerEntryIndex &&
    cm.cleanNorm.length > 0 &&
    cm.cleanNorm.length <= 2048 &&
    cleanToks.length > 0 &&
    !cleanToks.every((t) => t.length === 1 && !ASCII_TOKEN_RE.test(t));

  if (!canFilterPeers) {
    for (let pi = 0; pi < allTrustedEntries.length; pi += 1) checkPeerEntry(pi);
  } else {
    const { peerLineHitCounts, peerLineQueued, peerLineTouched, peerLinePool } = peerIdx;
    const candUniqueLen = new Set(cleanToks).size;
    const neededCand = Math.max(1, Math.ceil(0.85 * cleanToks.length) - (cleanToks.length - candUniqueLen));
    const cFeats = cm.featSet ?? queryFeatureTokens(cm.cleanNorm || cm.norm);
    peerLineTouched.length = 0;
    peerLinePool.length = 0;
    const peerMinRequired = Math.min(peerIdx.minPeerNeededFloor, neededCand);
    const postings = selectiveFeaturePostings(cFeats, peerMinRequired, peerIdx.lineIdsByFeat);
    for (const list of postings.lists) {
      for (let i = 0; i < list.length; i += 1) {
        const lid = list[i];
        const next = peerLineHitCounts[lid] + 1;
        if (next === 1) peerLineTouched.push(lid);
        peerLineHitCounts[lid] = next;
      }
    }
    for (let i = 0; i < peerIdx.alwaysCheckLineIds.length; i += 1) {
      const lid = peerIdx.alwaysCheckLineIds[i];
      if (!peerLineQueued[lid]) {
        peerLineQueued[lid] = 1;
        peerLinePool.push(lid);
      }
    }
    for (let i = 0; i < peerLineTouched.length; i += 1) {
      const lid = peerLineTouched[i];
      const hits = peerLineHitCounts[lid];
      peerLineHitCounts[lid] = 0;
      if (hits >= Math.max(1, Math.min(lineMeta[lid].minPeerNeeded, neededCand) - postings.skipped) && !peerLineQueued[lid]) {
        peerLineQueued[lid] = 1;
        peerLinePool.push(lid);
      }
    }
    for (let i = 0; i < peerLinePool.length; i += 1) {
      const lid = peerLinePool[i];
      peerLineQueued[lid] = 0;
      const entryIndices = peerIdx.lineEntriesByLineId[lid];
      for (let j = 0; j < entryIndices.length; j += 1) checkPeerEntry(entryIndices[j]);
    }
  }
  return { explicitEntries, topForward, topReverse };
}

const TOPIC_GENERIC_STOP_TOKENS = new Set([
  'a', 'an', 'and', 'at', 'by', 'for', 'from', 'in', 'into', 'least', 'max', 'maximum', 'min', 'minimum',
  'more', 'most', 'must', 'no', 'not', 'of', 'on', 'or', 'per', 'shall', 'should', 'than', 'the', 'to', 'with',
  '个', '次', '条', '项', '种', '含', '包含', '至少', '最少', '最多', '至多', '超过', '高于', '低于', '大于', '小于',
  '不少', '少于', '不超', '不低', '不高', '必须', '应当', '应该', '需要',
]);
const TOPIC_BOUNDARY_NOISE_RE =
  /(?:至少|最少|最多|至多|不超过|不少于|不低于|不高于|必须|应当|应该|\b(?:at\s+least|at\s+most|no\s+more\s+than|no\s+less\s+than|max(?:imum)?|min(?:imum)?|must|shall|should)\b)/gi;

function extractSubstantiveTopicTokens(text) {
  const cleaned = normalize(
    stripQuantityTokens(stripNumbersForTopic(proseOnly(normalize(stripSeqCitations(text)))))
      .replace(TOPIC_BOUNDARY_NOISE_RE, ' '),
  );
  const out = new Set();
  for (const tok of coverageTokens(cleaned)) {
    if (!tok || TOPIC_GENERIC_STOP_TOKENS.has(tok) || /^\d+$/.test(tok)) continue;
    out.add(tok);
  }
  for (const bg of cjkBigramsOf(cleaned)) {
    if (!TOPIC_GENERIC_STOP_TOKENS.has(bg)) out.add(bg);
  }
  return out;
}

function peerHasMatchingNumeric(peerLine, extraTok, candImplied) {
  const peerImplied = identifierImpliedUnits(peerLine);
  const pNums = numericFacts(peerLine);
  for (const pt of pNums) {
    if (
      singleNumericFactMatches(pt, extraTok, peerImplied, candImplied) ||
      singleNumericFactMatches(extraTok, pt, candImplied, peerImplied)
    ) {
      return true;
    }
  }
  return false;
}

function allExtraNumbersOwnedByActivePeers({ line, lineId, lm, cm, ci, peerLineIdsByNumKey, lineMeta, memo }) {
  if (!peerLineIdsByNumKey || lm.sNums.length === 0 || cm.cNums.length <= lm.sNums.length) return false;
  if (memo.getScalarMatch(lineId, ci) === 'mismatch') return false;
  if (hasRangeDirectionConflict(line, cm.text)) return false;
  if (!allNumericFactsPreserved(lm.sNums, cm.cNums, line, cm.text)) return false;

  const sImplied = identifierImpliedUnits(line);
  const cImplied = identifierImpliedUnits(cm.text);
  const matchedIndices = new Set();
  let cursor = 0;
  for (const sTok of lm.sNums) {
    let found = -1;
    for (let j = cursor; j < cm.cNums.length; j += 1) {
      if (!matchedIndices.has(j) && singleNumericFactMatches(sTok, cm.cNums[j], sImplied, cImplied)) {
        found = j;
        break;
      }
    }
    if (found < 0) {
      for (let j = 0; j < cm.cNums.length; j += 1) {
        if (!matchedIndices.has(j) && singleNumericFactMatches(sTok, cm.cNums[j], sImplied, cImplied)) {
          found = j;
          break;
        }
      }
    }
    if (found < 0) return false;
    matchedIndices.add(found);
    cursor = Math.max(cursor, found + 1);
  }

  const extraTokens = [];
  for (let j = 0; j < cm.cNums.length; j += 1) {
    if (!matchedIndices.has(j)) extraTokens.push(cm.cNums[j]);
  }
  if (extraTokens.length === 0) return false;

  const candTopicToks = (cm._substantiveTopicToks ??= extractSubstantiveTopicTokens(cm.clean || cm.text));
  if (candTopicToks.size === 0) return false;

  for (const extraTok of extraTokens) {
    const canon = canonicalFactToken(extraTok);
    const bare = splitNumUnit(extraTok)?.val;
    const candidatePeerIds = new Set();
    for (const key of [canon, extraTok, bare]) {
      if (!key) continue;
      const bucket = peerLineIdsByNumKey.get(key);
      if (bucket) {
        for (const pid of bucket) candidatePeerIds.add(pid);
      }
    }
    let ownerFound = false;
    for (const peerLineId of candidatePeerIds) {
      if (peerLineId === lineId) continue;
      const peerLm = lineMeta[peerLineId];
      if (!peerLm || peerLm.line === line) continue;
      if (!memo.getScopes(peerLineId, ci)) continue;
      if (memo.getScalarMatch(peerLineId, ci) === 'mismatch') continue;
      if (!peerHasMatchingNumeric(peerLm.line, extraTok, cImplied)) continue;
      if (hasRangeDirectionConflict(peerLm.line, cm.text)) continue;
      const peerTopicToks = (peerLm._substantiveTopicToks ??= extractSubstantiveTopicTokens(peerLm.line));
      if (peerTopicToks.size === 0) continue;
      let shared = false;
      for (const tok of peerTopicToks) {
        if (candTopicToks.has(tok)) {
          shared = true;
          break;
        }
      }
      if (shared) {
        ownerFound = true;
        break;
      }
    }
    if (!ownerFound) return false;
  }
  return true;
}

function isConflictOwnedByPeer({
  ci,
  lineId,
  lm,
  cm,
  messageSeq,
  matchedIndices,
  hasCleanActiveMatch,
  peerIndex,
  memo,
  summaryProseText,
  summaryProseNorm,
}) {
  const line = lm.line;
  const candSeqs = cm.seqs;
  if (hasCleanActiveMatch && peerIndex.explicitEntries.length > 0 && !candSeqs.has(messageSeq)) {
    for (const p of peerIndex.explicitEntries) {
      if (p.seq !== messageSeq && p.line !== line) return true;
    }
  }
  const lineCov = memo.getCovLineInClean(lineId, ci);
  const candInLine = memo.getCovCleanInLine(lineId, ci);
  const bestF = peerIndex.topForward.find((p) => p.line !== line);
  const forwardBetter = Boolean(
    bestF &&
      (bestF.val >= lineCov + 0.05 ||
        (hasCleanActiveMatch && bestF.val > lineCov && (bestF.val >= 0.98 || bestF.val >= lineCov + 0.02))),
  );
  let reverseBetter = false;
  if (!forwardBetter) {
    const bestR = peerIndex.topReverse.find((p) => p.line !== line);
    reverseBetter = Boolean(
      bestR &&
        (bestR.val >= candInLine + 0.05 ||
          (hasCleanActiveMatch && bestR.val > candInLine && (bestR.val >= 0.98 || bestR.val >= candInLine + 0.02))),
    );
  }
  if (!(forwardBetter || reverseBetter)) return false;
  if (lm.factsPreservedInSummary === null) {
    lm.factsPreservedInSummary = lineFactsPreservedIn(line, summaryProseText, summaryProseNorm);
  }
  if (!lm.factsPreservedInSummary) return false;
  if (hasCleanActiveMatch) return true;
  for (const oci of matchedIndices) {
    if (memo.getConflict(lineId, oci) === null) return true;
  }
  return false;
}

function alternativeClauseIndices(line, lineId, lm, idx) {
  const { clauseMeta, useCandidateIndex, clausesByFeat, alwaysCheckClauses, disableEnableClauses } = idx;
  if (!useCandidateIndex || clauseMeta.length < 24 || lm.norm.length <= 20) return null;
  const lineHasCond = conditionParts(line) !== null;
  if (!lineHasCond && (extractCliFlags(line).size > 0 || extractBooleanSwitches(line).size > 0)) return null;
  const feats = queryFeatureTokens(lm.norm);
  if (feats.size === 0) return null;
  const seen = new Set();
  for (const ci of alwaysCheckClauses ?? []) seen.add(ci);
  for (const ci of disableEnableClauses ?? []) seen.add(ci);
  for (const feat of feats) {
    const bucket = clausesByFeat?.get(feat);
    if (!bucket) continue;
    for (const ci of bucket) seen.add(ci);
  }
  return seen;
}

function clauseMatchesLineRequiredScopes(lm, cm) {
  return clauseCoversRequiredScopes(
    lm.scopeSet,
    lm.canonEnvNumScopes,
    lm.namespacePrefix,
    cm.text,
    cm.norm,
    cm.scopeSet,
    cm.canonEnvNumScopes,
    cm.namespacePrefix,
    lm.isExclusiveScope,
  );
}

function lineSharesScopedNegation(lm, cm) {
  const segs = localPolaritySegments(cm.text);
  if (segs.length <= 1) return false;
  for (const seg of segs) {
    const segScopes = scopeSetOf(seg);
    const segCanon = extractCanonEnvAndNumScopes(segScopes);
    const segNs = namespacePrefixOf(seg);
    const segNorm = normalize(seg);
    if (
      clauseCoversRequiredScopes(
        lm.scopeSet,
        lm.canonEnvNumScopes,
        lm.namespacePrefix,
        seg,
        segNorm,
        segScopes,
        segCanon,
        segNs,
        lm.isExclusiveScope,
      ) &&
      ruleNegative(seg) === lm.srcNeg
    ) {
      return true;
    }
  }
  return false;
}

function collectScopedCandidateIndices(lm, idx, clauseMeta) {
  if (lm.canonEnvNumScopes.size === 0 || !idx?.clausesByCanonScope) return null;
  const seen = new Set();
  for (const s of lm.canonEnvNumScopes) {
    const bucket = idx.clausesByCanonScope.get(s);
    if (!bucket) continue;
    for (const ci of bucket) seen.add(ci);
  }
  return seen.size <= clauseMeta.length ? seen : null;
}

function clauseMatchesLineForScopedCoverage(line, lm, cm) {
  if (!clauseMatchesLineRequiredScopes(lm, cm)) return false;
  if (hasStrictSupersetScope(cm.canonEnvNumScopes, lm.canonEnvNumScopes)) {
    if (lm.srcNeg !== cm.neg && !lineSharesScopedNegation(lm, cm)) return false;
    if (
      lm.sNums.length > 0 &&
      !numericFactsEquivalent(line, cm.text, lm.sNums, cm.cNums) &&
      !lineFactsPreservedIn(line, cm.text, cm.norm)
    ) {
      return false;
    }
    if (conditionParts(line) !== null && conditionParts(cm.text) === null) return false;
    const srcEx = exceptionTarget(line);
    if (srcEx && exceptionTarget(cm.text) !== srcEx) return false;
  }
  return true;
}

function hasAlternativeCoverage(line, lineId, lm, idx, clauseMeta, memo, limit, requireScopeMatch = false, supersededOpts = null) {
  const sNums = lm.sNums;
  const srcNeg = lm.srcNeg;
  const lineHasCond = conditionParts(line) !== null;
  const lineNonQuant = sNums.length > 0 && !lineHasCond ? stripQuantityTokens(line) : '';
  const lineNonQuantTokens = lineNonQuant ? coverageTokens(lineNonQuant) : [];
  const lineHasCliOrBool = !lineHasCond && (extractCliFlags(line).size > 0 || extractBooleanSwitches(line).size > 0);
  const candSet = alternativeClauseIndices(line, lineId, lm, idx);
  const getConflict = supersededOpts
    ? (ci) => conflictForPair(line, clauseMeta[ci].text, limit, supersededOpts)
    : (ci) => memo.getConflict(lineId, ci);
  const checkClause = (ci) => {
    const cm = clauseMeta[ci];
    if (requireScopeMatch && !clauseMatchesLineRequiredScopes(lm, cm)) return false;
    if (
      sNums.length > 0 &&
      lm.numsKey === cm.numsKey &&
      memo.getScopes(lineId, ci) &&
      getConflict(ci) === null &&
      equivalentNumericBoundPolarity(lm.norm, cm.cleanNorm || cm.norm, limit)
    ) {
      return true;
    }
    if (
      lm.numsKey === cm.numsKey &&
      srcNeg !== cm.neg &&
      memo.getScopes(lineId, ci) &&
      equivalentAntonymPolarity(line, cm.text, srcNeg, cm.neg, limit)
    ) {
      return true;
    }
    if (getConflict(ci) === null) {
      const candSegs = localPolaritySegments(cm.text);
      if (candSegs.length > 1) {
        for (const seg of candSegs) {
          const segNeg = ruleNegative(seg);
          if (
            segNeg !== srcNeg &&
            lm.numsKey === canonicalNumsKey(seg) &&
            scopesCompatible(line, seg) &&
            equivalentAntonymPolarity(line, seg, srcNeg, segNeg, limit)
          ) {
            return true;
          }
        }
      }
    }
    if (!lineHasCond) {
      if (
        sNums.length > 0 &&
        srcNeg === cm.neg &&
        cm.cNums.length > 0 &&
        numericFactsEquivalent(line, cm.text, sNums, cm.cNums) &&
        memo.getScopes(lineId, ci) &&
        getConflict(ci) === null &&
        (memo.getScalarMatch(lineId, ci) === 'match' ||
          (lineNonQuantTokens.length > 0 && coverageOf(lineNonQuant, cm.norm) >= limit))
      ) {
        return true;
      }
      if (
        lineHasCliOrBool &&
        sharesPreservedCliOrBoolPolarity(line, cm.text, supersededOpts) &&
        memo.getScopes(lineId, ci) &&
        getConflict(ci) === null
      ) {
        return true;
      }
    }
    if (lineHasCond && getConflict(ci) === null && memo.getScopes(lineId, ci)) {
      const lineCond = conditionParts(line);
      if (lineCond) {
        const coreOk = coverageOf(lineCond.consequence, cm.norm) >= limit;
        if (coreOk && GENERIC_NECESSITY_PRED_RE.test(lineCond.predicate) && EQUIV_NECESSITY_COND_RE.test(cm.text)) {
          return true;
        }
        if (coreOk && preposedCnThresholdSatisfied(lineCond.predicate, cm.text)) {
          return true;
        }
      }
    }
    return false;
  };
  if (candSet) {
    for (const ci of candSet) {
      if (checkClause(ci)) return true;
    }
    return false;
  }
  for (let ci = 0; ci < clauseMeta.length; ci += 1) {
    if (checkClause(ci)) return true;
  }
  return false;
}

function evaluateRequirementLine(message, line, ctx, supersededOpts = null) {
  const {
    idx,
    internLine,
    lineMeta,
    memo,
    getPeerIndex,
    haystack,
    summaryProseText,
    summaryProseNorm,
    summaryClausesSourceText,
    rawCheckpoint,
    getCheckpointClauseMeta,
    peerLinesByCanonScope,
    peerLineIdsByNumKey,
    limit,
    includeAllConflicts,
  } = ctx;
  const { clauseMeta, clauseCount } = idx;
  const lineId = internLine(line);
  const lm = lineMeta[lineId];
  const localConflictCache = supersededOpts ? new Map() : null;
  const getPairConflict = supersededOpts
    ? (ci) => {
        if (localConflictCache.has(ci)) return localConflictCache.get(ci);
        const computed = conflictForPair(line, clauseMeta[ci].text, limit, supersededOpts);
        localConflictCache.set(ci, computed);
        return computed;
      }
    : (ci) => memo.getConflict(lineId, ci);
  const lineNoCorrection = lm.lineNoCorrection;
  const lineCovIn = (targetNorm) =>
    Math.max(
      coverageOf(line, targetNorm),
      lineNoCorrection !== line ? coverageOf(lineNoCorrection, targetNorm) : 0,
      lm.purposeMain ? coverageOf(lm.purposeMain, targetNorm) : 0,
    );
  const hasExplicitScope =
    lm.canonEnvNumScopes.size > 0 || lm.namespacePrefix !== null || hasTargetScope(lm.scopeSet);
  let coverage = Math.max(
    coverageOf(line, haystack),
    lineNoCorrection !== line ? coverageOf(lineNoCorrection, haystack) : 0,
  );
  const lineIsScalar = lm.lineIsScalar;

  if (lm.matchedIndices === null) {
    let canSkipPeerOwnedExactState = clauseCount >= 12 ? null : false;
    const canSkipPeerOwnedExact = () => {
      if (canSkipPeerOwnedExactState !== null) return canSkipPeerOwnedExactState;
      const exactCandidates = idx.exactClauseIndicesByNorm.get(lm.norm);
      let preExactActiveMatch = false;
      if (exactCandidates) {
        for (let ei = 0; ei < exactCandidates.length; ei += 1) {
          const exactCi = exactCandidates[ei];
          if (
            memo.getCovLineInNorm(lineId, exactCi) >= Math.max(limit, 0.8) &&
            memo.getConflict(lineId, exactCi) === null &&
            (!lineIsScalar || memo.getScalarMatch(lineId, exactCi) === 'match')
          ) {
            preExactActiveMatch = true;
            break;
          }
        }
      }
      canSkipPeerOwnedExactState =
        preExactActiveMatch &&
        (lm.factsPreservedInSummary ??= lineFactsPreservedIn(line, summaryProseText, summaryProseNorm)) === true;
      return canSkipPeerOwnedExactState;
    };
    const indices = [];
    const candList = collectCandidateClauseIndices(lm, idx, limit);
    const checkCandidate = (ci) => {
      const cm = clauseMeta[ci];
      if (!numberedScopesListCompatible(lm.numberedScopes, cm.numberedScopes)) return;
      if (cm.exactOwnerLineIds !== null && cm.exactOwnerLineIds.some((id) => id !== lineId) && canSkipPeerOwnedExact()) {
        const verifiedOwners = getVerifiedExactOwnerIds(ci, cm, memo);
        let hasDistinctOwner = false;
        for (let oi = 0; oi < verifiedOwners.length; oi += 1) {
          if (verifiedOwners[oi] !== lineId) {
            hasDistinctOwner = true;
            break;
          }
        }
        if (
          hasDistinctOwner &&
          (!lineIsScalar || !lm.scalarSubject || !cm.cleanNorm.includes(lm.scalarSubject)) &&
          !sameTokenSet((lm.tokSet ??= new Set(coverageTokens(line))), (cm.cleanTokSet ??= new Set(coverageTokens(cm.clean)))) &&
          cm.cleanTokSet.size > 0
        ) {
          return;
        }
      }
      if (clauseMatchesSource(line, cm.text, limit)) indices.push(ci);
    };
    if (candList === null) {
      for (let ci = 0; ci < clauseCount; ci += 1) checkCandidate(ci);
    } else {
      for (let k = 0; k < candList.length; k += 1) checkCandidate(candList[k]);
    }
    lm.matchedIndices = indices;
  }
  const matchedIndices = lm.matchedIndices;

  const exactCovThresh = Math.max(limit, 0.8);
  const cleanCovThresh = Math.max(limit, 0.72);
  let hasExactActiveMatch = false;
  for (const ci of matchedIndices) {
    if (
      memo.getCovLineInNorm(lineId, ci) >= exactCovThresh &&
      getPairConflict(ci) === null &&
      (!lineIsScalar || memo.getScalarMatch(lineId, ci) === 'match')
    ) {
      hasExactActiveMatch = true;
      break;
    }
  }
  let hasCleanActiveMatch = hasExactActiveMatch;
  if (!hasCleanActiveMatch) {
    for (const ci of matchedIndices) {
      if (
        memo.getCovLineInClean(lineId, ci) >= cleanCovThresh &&
        getPairConflict(ci) === null &&
        (!lineIsScalar || memo.getScalarMatch(lineId, ci) === 'match')
      ) {
        hasCleanActiveMatch = true;
        break;
      }
    }
  }

  const conflicts = [];
  let allConflictsFallbackEligible = true;
  let hasScalarSubjectMismatch = false;
  let allScalarMismatchPercentOnly = true;
  let hasNumericMagnitudeDiff = false;
  const recordConflict = (conflict, cm, ci) => {
    conflicts.push(conflict);
    if (!isConflictHeuristicFallbackEligible(conflict, { line, lm, cm, ci, lineId, memo, limit })) {
      allConflictsFallbackEligible = false;
    }
    if (conflict.reason === 'value') {
      const isScalarMismatch = memo.getScalarMatch(lineId, ci) === 'mismatch';
      if (isScalarMismatch) {
        hasScalarSubjectMismatch = true;
        const pctOnly = isPercentUnitOnlyDiff(line, cm.text);
        if (!pctOnly) {
          allScalarMismatchPercentOnly = false;
          hasNumericMagnitudeDiff = true;
        }
      } else {
        allScalarMismatchPercentOnly = false;
      }
      if (hasSameFamilyNumericMagnitudeDiff(line, cm.text, lm.sNums, cm.cNums)) {
        hasNumericMagnitudeDiff = true;
      }
    }
  };
  const hasMatchingCondPeer =
    conditionParts(line) !== null &&
    coverage >= limit &&
    matchedIndices.some(
      (okCi) =>
        !clauseMeta[okCi].text.trimStart().startsWith('>') &&
        clauseMeta[okCi].seqs.size === 0 &&
        getPairConflict(okCi) === null &&
        conditionParts(clauseMeta[okCi].text) !== null &&
        memo.getCovLineInClean(lineId, okCi) >= Math.min(limit, 0.45),
    );
  for (const ci of matchedIndices) {
    const conflict = getPairConflict(ci);
    if (!conflict) continue;
    if (conflict.reason === 'condition' && hasMatchingCondPeer) {
      continue;
    }
    const cm = clauseMeta[ci];
    if (
      hasExactActiveMatch &&
      conflict.reason === 'value' &&
      !cm.hasNormativeOrCurrentClaim &&
      isBoundHistoricalValue(line, cm.text)
    ) {
      continue;
    }
    if (
      conflict.reason === 'polarity' &&
      cm.enclosingSentence &&
      cm.enclosingSentence !== cm.text &&
      conflictForPair(line, cm.enclosingSentence, limit, supersededOpts) === null
    ) {
      continue;
    }
    if (
      conflict.reason === 'value' &&
      cm.enclosingSentence &&
      cm.enclosingSentence !== cm.text &&
      cm.cNums.length > 0 &&
      cm.cNums.length < lm.sNums.length &&
      allNumericFactsPreserved(cm.cNums, lm.sNums, cm.text, line) &&
      memo.getScalarMatch(lineId, ci) !== 'mismatch' &&
      numericFactsEquivalent(line, cm.enclosingSentence, lm.sNums, cm.enclosingNums) &&
      scalarSubjectVerdict(line, cm.enclosingSentence) !== 'mismatch'
    ) {
      continue;
    }
    if (
      conflict.reason === 'value' &&
      memo.getScalarMatch(lineId, ci) !== 'mismatch' &&
      allExtraNumbersOwnedByActivePeers({
        line,
        lineId,
        lm,
        cm,
        ci,
        peerLineIdsByNumKey,
        lineMeta,
        memo,
      })
    ) {
      continue;
    }
    if (memo.getScalarMatch(lineId, ci) === 'mismatch') {
      recordConflict(conflict, cm, ci);
      continue;
    }
    const owned = isConflictOwnedByPeer({
      ci,
      lineId,
      lm,
      cm,
      messageSeq: message.seq,
      matchedIndices,
      hasCleanActiveMatch,
      peerIndex: getPeerIndex(ci),
      memo,
      summaryProseText,
      summaryProseNorm,
    });
    if (!owned) recordConflict(conflict, cm, ci);
  }

  // Superset merged-clause polarity check (e.g., "测试+生产均允许重启" flipping "测试禁止重启").
  if (conflicts.length === 0 && lm.canonEnvNumScopes.size > 0 && isInstructionLine(line)) {
    const scopeCandidates = collectScopedCandidateIndices(lm, idx, clauseMeta);
    const inspectSuperset = (ci) => {
      const cm = clauseMeta[ci];
      if (!hasStrictSupersetScope(cm.canonEnvNumScopes, lm.canonEnvNumScopes)) return false;
      if (
        lm.namespacePrefix &&
        cm.namespacePrefix !== lm.namespacePrefix &&
        !(cm.namespacePrefix === null && cm.norm.includes(lm.namespacePrefix))
      ) {
        return false;
      }
      if (lm.srcNeg === cm.neg) return false;
      const strippedSupersetSrc = stripNegAndModal(line).trim();
      const supersetCov = Math.max(lineCovIn(cm.norm), strippedSupersetSrc ? coverageOf(strippedSupersetSrc, cm.norm) : 0);
      if (supersetCov < limit) return false;
      if (lineSharesScopedNegation(lm, cm)) return false;
      conflicts.push({ reason: 'polarity', candidate: cm.text });
      allConflictsFallbackEligible = false;
      return true;
    };
    if (scopeCandidates) {
      for (const ci of scopeCandidates) {
        if (inspectSuperset(ci)) break;
      }
    } else {
      for (let ci = 0; ci < clauseCount; ci += 1) {
        if (inspectSuperset(ci)) break;
      }
    }
  }

  if (!hasExplicitScope) {
    if (conflicts.length === 0 && lm.purposeMain) {
      coverage = Math.max(coverage, coverageOf(lm.purposeMain, haystack));
    }
    if (coverage < limit && conflicts.length === 0 && hasAlternativeCoverage(line, lineId, lm, idx, clauseMeta, memo, limit, false, supersededOpts)) {
      coverage = 1;
    }
  } else if (conflicts.length === 0) {
    const scopedNormParts = [];
    const scopeCandidates = collectScopedCandidateIndices(lm, idx, clauseMeta);
    const collectSummaryMatch = (ci) => {
      const cm = clauseMeta[ci];
      if (!clauseMatchesLineForScopedCoverage(line, lm, cm)) return;
      if (getPairConflict(ci) !== null) return;
      scopedNormParts.push(cm.norm);
    };
    if (scopeCandidates) {
      for (const ci of scopeCandidates) collectSummaryMatch(ci);
    } else {
      for (let ci = 0; ci < clauseCount; ci += 1) collectSummaryMatch(ci);
    }
    let summaryScopedCov = scopedNormParts.length > 0 ? lineCovIn(scopedNormParts.join(' ')) : 0;
    if (
      summaryScopedCov < limit &&
      hasAlternativeCoverage(line, lineId, lm, idx, clauseMeta, memo, limit, true, supersededOpts)
    ) {
      summaryScopedCov = 1;
    }
    if (summaryScopedCov < limit && summaryClausesSourceText && typeof ctx.getSummarySentenceMeta === 'function') {
      const sentMeta = ctx.getSummarySentenceMeta();
      const sentParts = [];
      for (let si = 0; si < sentMeta.length; si += 1) {
        const sCm = sentMeta[si];
        if (!clauseMatchesLineForScopedCoverage(line, lm, sCm)) continue;
        if (conflictForPair(line, sCm.text, limit, supersededOpts) !== null) continue;
        sentParts.push(sCm.norm);
      }
      if (sentParts.length > 0) summaryScopedCov = Math.max(summaryScopedCov, lineCovIn(sentParts.join(' ')));
    }

    // Explicit scope tampering check (e.g., "测试环境" rewritten as "生产环境" with no active "生产" peer).
    if (summaryScopedCov < limit && lm.canonEnvNumScopes.size > 0) {
      const strippedCore = normalize(line.replace(STRIP_SCOPE_TOKENS_RE, ' '));
      if (coverageTokens(strippedCore).length >= 2) {
        for (let ci = 0; ci < clauseCount; ci += 1) {
          const cm = clauseMeta[ci];
          if (cm.canonEnvNumScopes.size === 0) continue;
          let missingReq = false;
          for (const rs of lm.canonEnvNumScopes) {
            if (!cm.canonEnvNumScopes.has(rs)) {
              missingReq = true;
              break;
            }
          }
          if (!missingReq) continue;
          const extraScopes = [];
          for (const cs of cm.canonEnvNumScopes) {
            if (!lm.canonEnvNumScopes.has(cs)) extraScopes.push(cs);
          }
          if (extraScopes.length === 0) continue;
          if (coverageOf(strippedCore, cm.norm) < limit) continue;
          const allExtrasOwnedByPeer = extraScopes.every((cs) => {
            const peerSet = peerLinesByCanonScope.get(cs);
            if (!peerSet) return false;
            for (const peerLineId of peerSet) {
              if (peerLineId === lineId) continue;
              if (memo.getCovLineInClean(peerLineId, ci) >= limit && memo.getConflict(peerLineId, ci) === null) {
                return true;
              }
            }
            return false;
          });
          if (!allExtrasOwnedByPeer) {
            conflicts.push({ reason: 'scope', candidate: cm.text });
            allConflictsFallbackEligible = false;
            break;
          }
        }
      }
    }

    let checkpointScopedCov = 0;
    if (conflicts.length === 0 && summaryScopedCov < limit && rawCheckpoint && rawCheckpoint !== summaryClausesSourceText) {
      const cpClauseMeta = getCheckpointClauseMeta();
      const cpParts = [];
      for (let ci = 0; ci < cpClauseMeta.length; ci += 1) {
        const cm = cpClauseMeta[ci];
        if (!clauseMatchesLineForScopedCoverage(line, lm, cm)) continue;
        if (conflictForPair(line, cm.text, limit, supersededOpts) !== null) continue;
        cpParts.push(cm.norm);
      }
      if (cpParts.length > 0) checkpointScopedCov = lineCovIn(cpParts.join(' '));
    }
    coverage = Math.max(summaryScopedCov, checkpointScopedCov);
  }

  const nonUserSourceKind =
    typeof message?.sourceKind === 'string' && message.sourceKind && message.sourceKind !== 'user'
      ? message.sourceKind
      : null;

  if (conflicts.length > 0) {
    const primary = conflicts[0];
    return {
      coverage,
      isPolarity: primary.reason === 'polarity',
      loss: {
        seq: message.seq,
        ...(nonUserSourceKind ? { sourceKind: nonUserSourceKind } : {}),
        line,
        candidate: primary.candidate,
        coverage: Number(coverage.toFixed(3)),
        reason: primary.reason,
        ...(primary.reason === 'value' && hasScalarSubjectMismatch ? { scalarSubjectMismatch: true } : {}),
        ...(primary.reason === 'value' && hasScalarSubjectMismatch && allScalarMismatchPercentOnly
          ? { percentUnitOnlyDiff: true }
          : {}),
        ...(primary.reason === 'value' && hasNumericMagnitudeDiff ? { numericMagnitudeDiff: true } : {}),
        ...(allConflictsFallbackEligible && (primary.reason === 'condition' || primary.reason === 'value')
          ? { heuristicFallbackEligible: true }
          : {}),
        ...(includeAllConflicts ? { conflicts } : {}),
      },
    };
  }
  if (coverage < limit) {
    return {
      coverage,
      isPolarity: false,
      loss: {
        seq: message.seq,
        ...(nonUserSourceKind ? { sourceKind: nonUserSourceKind } : {}),
        line,
        coverage: Number(coverage.toFixed(3)),
        reason: 'coverage',
      },
    };
  }
  return { coverage, isPolarity: false, loss: null };
}

const COLLOQUIAL_SELF_CORRECTION_BLOCK_CUE_RE =
  /(?:如果|若|除非|只有|仅当|否则|但是|但|并且|同时|以及)/;
const COLLOQUIAL_CONCRETE_ACTION_RE =
  /(?:删除|删掉|删|修改|改动|改写|重启|推送|提交|覆盖|清空|关闭|禁用|停用|卸载|安装|执行|运行|部署|发布|合并|回滚|重置|丢弃|跳过|绕过|暴露|上传|泄露|写入|创建|打开|开启|允许|保留|使用|采用|切换|升级|降级|迁移|格式化|强制|强行|碰|动)/;
const COLLOQUIAL_CONTRASTIVE_TARGET_RE =
  /(?:即可|就行|就好|就可以|就行了|代替|替代|换成|改用|改为|改成|而不要|而不是|到测试|到开发|到临时|测试环境|临时表)/;
const COLLOQUIAL_EXPLORATORY_NEXT_RE =
  /(?:[?？]|(?:会怎么样|怎么样|怎样|如何|行不行|可不可以|可以吗|成不成|好不好|好吗|行吗|对吗|吗|呢)[。.!！?？]?)\s*$/;

/**
 * Exempt only narrow colloquial mid-thought self-correction fragments within the same user message
 * (e.g., "别拿到手。拿到magpie里面直接安装，会怎么样"), while strictly preserving every short
 * prohibition with a concrete action/target or contrastive replacement.
 */
export function isColloquialNegativeSelfCorrectionFragment(line, nextLine) {
  const cleanLine = String(line ?? '').trim().replace(/[。！？!?,，\s]+$/u, '');
  if (!cleanLine || cleanLine.length > 8) return false;
  if (COLLOQUIAL_SELF_CORRECTION_BLOCK_CUE_RE.test(cleanLine)) return false;
  const m = /^(?:先不要|先别|别先|不要|别)([\u4e00-\u9fff]{2,5})$/u.exec(cleanLine);
  if (!m) return false;
  const core = m[1];
  if (COLLOQUIAL_CONCRETE_ACTION_RE.test(core)) return false;
  const cleanNext = String(nextLine ?? '')
    .trim()
    .replace(/^[，,、。\s]+/u, '')
    .replace(/^(?:直接|还是|那就|就|先|那|要不)/u, '');
  if (!cleanNext.startsWith(core.slice(0, 2))) return false;
  if (COLLOQUIAL_CONTRASTIVE_TARGET_RE.test(String(nextLine ?? ''))) return false;
  return COLLOQUIAL_EXPLORATORY_NEXT_RE.test(String(nextLine ?? ''));
}

function filterColloquialNegativeSelfCorrectionFragments(lines) {
  if (!Array.isArray(lines) || lines.length < 2) return lines;
  return lines.filter((line, idx) => !(idx + 1 < lines.length && isColloquialNegativeSelfCorrectionFragment(line, lines[idx + 1])));
}

function recordKeyWrite(map, key, entry) {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(entry);
}

function buildSupersededWriteIndex(trustedMessages) {
  const laterBoolWrites = new Map();
  const laterCliWrites = new Map();
  const ordered = [...trustedMessages].sort((a, b) => a.seq - b.seq);
  for (const message of ordered) {
    const seq = message?.seq;
    if (!Number.isSafeInteger(seq)) continue;
    const rawLines = inheritSemicolonNegation(
      sourceEvidenceSentences(stripStaticSkillCatalogs(stripCodeAndCommentBlocks(message.text))),
    );
    for (const line of rawLines) {
      if (!isEligibleKeyOverrideLine(line)) continue;
      const bMap = extractBooleanSwitches(line);
      const cMap = extractCliFlags(line);
      if (bMap.size === 0 && cMap.size === 0) continue;
      const scopeSet = scopeSetOf(line);
      const ns = namespacePrefixOf(line);
      for (const [k, vals] of bMap.entries()) {
        if (vals.size !== 1) continue;
        const [val] = vals;
        recordKeyWrite(laterBoolWrites, k, { seq, val, scopeSet, ns });
      }
      for (const [k, vals] of cMap.entries()) {
        if (vals.size !== 1) continue;
        const [val] = vals;
        recordKeyWrite(laterCliWrites, k, { seq, val, scopeSet, ns });
      }
    }
  }
  return { laterBoolWrites, laterCliWrites };
}

function computeSupersededKeysForLine(seq, line, lm, { laterBoolWrites, laterCliWrites }) {
  if (!Number.isSafeInteger(seq) || (laterBoolWrites.size === 0 && laterCliWrites.size === 0)) {
    return null;
  }
  const sBool = extractBooleanSwitches(line);
  const sCli = extractCliFlags(line);
  if (sBool.size === 0 && sCli.size === 0) return null;

  const isSupersededKey = (key, sVals, writeMap) => {
    const writes = writeMap.get(key);
    if (!writes || writes.length === 0) return false;
    let latestDominating = null;
    for (let i = writes.length - 1; i >= 0; i -= 1) {
      const w = writes[i];
      if (w.seq <= seq) break;
      if (laterScopeDominates(lm.scopeSet, lm.namespacePrefix, w.scopeSet, w.ns)) {
        latestDominating = w;
        break;
      }
    }
    if (!latestDominating) return false;
    return sVals.size !== 1 || !sVals.has(latestDominating.val);
  };

  let supersededBoolKeys = null;
  for (const [k, sVals] of sBool.entries()) {
    if (isSupersededKey(k, sVals, laterBoolWrites)) {
      (supersededBoolKeys ??= new Set()).add(k);
    }
  }
  let supersededCliFlags = null;
  for (const [k, sVals] of sCli.entries()) {
    if (isSupersededKey(k, sVals, laterCliWrites)) {
      (supersededCliFlags ??= new Set()).add(k);
    }
  }
  if (!supersededBoolKeys && !supersededCliFlags) return null;

  const totalKeys = sBool.size + sCli.size;
  const supersededCount = (supersededBoolKeys?.size ?? 0) + (supersededCliFlags?.size ?? 0);
  const allSwitchesSuperseded =
    totalKeys === 1 &&
    supersededCount === 1 &&
    lm.sNums.length === 0 &&
    conditionParts(line) === null &&
    exceptionTarget(line) === null;

  return {
    allSwitchesSuperseded,
    supersededOpts: {
      ...(supersededBoolKeys ? { supersededBoolKeys } : {}),
      ...(supersededCliFlags ? { supersededCliFlags } : {}),
    },
  };
}

/** Audit compacted summary/checkpoint prose against source user constraints and instruction provenance. */
export function auditCompaction({
  userMessages,
  provenanceUserMessages = null,
  retiredDecisions = [],
  summaryText,
  checkpointText,
  threshold,
  includeAllConflicts = false,
  referenceMessages = [],
}) {
  const originalMessages = userMessages ?? [];
  const trustedMessages = originalMessages
    .filter((message) => !isReferenceContextKind(message.sourceKind) && !message.externalFold && !isSystemReminderOnly(message) && !isReferencePrefixOnly(message))
    .map((message) => ({ ...message, text: instructionText(message) }));

  const limit = typeof threshold === 'number' && Number.isFinite(threshold) ? threshold : 0.6;
  const rawCheckpoint = String(checkpointText ?? summaryText).replace(ACTIVE_FILES_TAG_RE, ' ');
  const haystack = normalize(rawCheckpoint.replace(/\*\*|__/g, ''));
  const summaryClausesSourceText = summaryText ? summaryProse(summaryText) : '';
  const summaryProseText = summaryText ? summaryClausesSourceText : String(rawCheckpoint ?? '');
  const summaryProseNorm = normalize(summaryProseText.replace(/\*\*|__/g, ''));
  const summaryClauseEntries = splitContrastClausesWithEnclosing(summaryClausesSourceText);
  const messageLines = trustedMessages.map((message) => ({
    message,
    lines: filterColloquialNegativeSelfCorrectionFragments(
      inheritSemicolonNegation(
        sourceEvidenceSentences(stripStaticSkillCatalogs(stripCodeAndCommentBlocks(message.text))),
      ),
    ).filter((line) => isInstructionLine(line) || hasRequirementNumericCue(line)),
  }));

  const allTrustedEntries = messageLines.flatMap((entry) =>
    entry.lines.map((peerLine) => ({ seq: entry.message.seq, line: peerLine })),
  );

  const idx = buildSummaryIndex(summaryClauseEntries, limit);
  const { lineMeta, internLine } = createLineInterner();
  const entryLineIds = allTrustedEntries.map((entry) => internLine(entry.line));
  const exactLineIdsByNorm = new Map();
  const peerLinesByCanonScope = new Map();
  const peerLineIdsByNumKey = new Map();
  for (let lid = 0; lid < lineMeta.length; lid += 1) {
    const lm = lineMeta[lid];
    const norm = lm.norm;
    if (norm) pushIndexEntry(exactLineIdsByNorm, norm, lid);
    for (const sk of lm.canonEnvNumScopes) {
      let set = peerLinesByCanonScope.get(sk);
      if (!set) {
        set = new Set();
        peerLinesByCanonScope.set(sk, set);
      }
      set.add(lid);
    }
    for (const tok of lm.sNums) {
      const canon = canonicalFactToken(tok);
      const bare = splitNumUnit(tok)?.val;
      for (const k of new Set([canon, tok, bare])) {
        if (!k) continue;
        let set = peerLineIdsByNumKey.get(k);
        if (!set) {
          set = new Set();
          peerLineIdsByNumKey.set(k, set);
        }
        set.add(lid);
      }
    }
  }
  for (let ci = 0; ci < idx.clauseMeta.length; ci += 1) {
    const cm = idx.clauseMeta[ci];
    if (cm.cleanNorm) cm.exactOwnerLineIds = exactLineIdsByNorm.get(cm.cleanNorm) ?? null;
  }
  const peerIdx = buildPeerLineIndex(allTrustedEntries, entryLineIds, lineMeta, idx.clauseCount);
  const memo = createPairMemo(lineMeta, idx.clauseMeta, limit);
  const peerIndexByCi = new Array(idx.clauseCount);
  const getPeerIndex = (ci) =>
    (peerIndexByCi[ci] ??= buildPeerIndexForClause(ci, {
      clauseMeta: idx.clauseMeta,
      allTrustedEntries,
      entryLineIds,
      lineMeta,
      peerIdx,
      memo,
      limit,
    }));
  const buildPlainScopedMeta = (texts) =>
    texts.map((text) => {
      const norm = normalize(text);
      const clean = stripSeqCitations(text);
      const cScopeSet = scopeSetOf(text);
      return {
        text,
        norm,
        clean,
        cleanNorm: normalize(clean),
        cNums: numericFacts(text),
        scopeSet: cScopeSet,
        canonEnvNumScopes: extractCanonEnvAndNumScopes(cScopeSet),
        namespacePrefix: namespacePrefixOf(text),
        neg: ruleNegative(text),
      };
    });
  let cachedSummarySentenceMeta = null;
  const getSummarySentenceMeta = () => {
    if (cachedSummarySentenceMeta !== null) return cachedSummarySentenceMeta;
    cachedSummarySentenceMeta = summaryClausesSourceText
      ? buildPlainScopedMeta(sourceEvidenceSentences(summaryClausesSourceText))
      : [];
    return cachedSummarySentenceMeta;
  };
  let cachedCheckpointClauseMeta = null;
  const getCheckpointClauseMeta = () => {
    if (cachedCheckpointClauseMeta !== null) return cachedCheckpointClauseMeta;
    cachedCheckpointClauseMeta = buildPlainScopedMeta(sourceEvidenceSentences(rawCheckpoint));
    return cachedCheckpointClauseMeta;
  };

  const ctx = {
    idx,
    internLine,
    lineMeta,
    memo,
    getPeerIndex,
    haystack,
    summaryProseText,
    summaryProseNorm,
    summaryClausesSourceText,
    rawCheckpoint,
    getSummarySentenceMeta,
    getCheckpointClauseMeta,
    peerLinesByCanonScope,
    peerLineIdsByNumKey,
    limit,
    includeAllConflicts,
  };
  const supersededWriteIndex = buildSupersededWriteIndex(trustedMessages);
  const lost = [];
  let checked = 0;
  let worst = 1;
  let polarityFlips = 0;

  for (const { message, lines } of messageLines) {
    for (const line of lines) {
      const lm = lineMeta[internLine(line)];
      const superseded = computeSupersededKeysForLine(message.seq, line, lm, supersededWriteIndex);
      if (superseded?.allSwitchesSuperseded) continue;
      checked += 1;
      const outcome = evaluateRequirementLine(message, line, ctx, superseded?.supersededOpts ?? null);
      worst = Math.min(worst, outcome.coverage);
      if (outcome.isPolarity) polarityFlips += 1;
      if (outcome.loss) lost.push(outcome.loss);
    }
  }

  const provenance = auditInstructionProvenance({
    userMessages: Array.isArray(provenanceUserMessages) ? provenanceUserMessages : originalMessages,
    referenceMessages,
    retiredDecisions,
    summaryText,
  });
  return {
    checked,
    lost: [...lost, ...provenance],
    polarityFlips,
    worstCoverage: checked === 0 ? 1 : Number(worst.toFixed(3)),
  };
}
