// Layer 3a: CLI-flag, boolean-switch, clause-matching, and polarity conflict detection.

import { actionState, sameAction } from '../action-state.js';
import {
  ASCII_TOKEN_RE,
  CJK_BIGRAM_RE,
  CODE_SPLIT_MASK,
  INEVITABILITY_MODAL_RE,
  MODAL_STRIP,
  NEGATION,
  PAST_NARRATIVE_TIME_RE,
  asciiWordsOf,
  cjkBigramsOf,
  coverageOf,
  coverageTokens,
  negationsOf,
  normalize,
  proseOnly,
  ruleNegative,
  stripExplicitValueCorrection,
  stripInlineMarkdownFormatting,
  stripListPrefix,
  stripNegAndModal,
  stripNumbersForTopic,
  stripSeqCitations,
  unmask,
} from './normalize.js';
import {
  LOC_REF_RE,
  NON_QUANTITY_NUM_RE,
  identifierImpliedUnits,
  numericFacts,
  numericFactsEquivalent,
  scalarRequirement,
  scalarSubjectVerdict,
  singleNumericFactMatches,
} from './numeric.js';
import {
  AFFIRMATIVE_DISABLE,
  ANTONYM_BOILERPLATE,
  BARE_ENABLE,
  LOWER_BOUND_RE,
  NEGATED_DISABLE,
  NEGATED_ENABLE,
  QUOTE_PERMISSION_OR_REVERSAL_RE,
  STRICT_LOWER_BOUND_RE,
  STRICT_UPPER_BOUND_RE,
  UPPER_BOUND_RE,
  allTransferPairs,
  conditionParts,
  equivalentAntonymPolarity,
  exceptionTarget,
  isEnglishPastNarrativeWhen,
  isInstructionLine,
  isPureQuestion,
  localPolaritySegments,
  namespacePrefixOf,
  normalizeConditionalInput,
  scalarSubjectsIncompatible,
  scopeSetOf,
  scopesCompatible,
  splitContrastClauses,
  splitParentheticalSegments,
  splitQuoteSegments,
  stripException,
  stripPurposeAvoidClause,
} from './clauses.js';

const EMPTY_BOOL_SWITCH_MAP = Object.freeze(new Map());
const EMPTY_CLI_FLAG_MAP = Object.freeze(new Map());
const booleanSwitchCache = new Map();
const cliFlagCache = new Map();

const BOOL_SWITCH_RE =
  /(?<![a-z0-9_.-])(["']?)(?:--)?([a-z_][a-z0-9_.-]{1,63})\1\s*[:=：]\s*(["']?)\b(true|false)\b\3(?![a-z0-9_-]|\.[a-z0-9_])/gi;
const BOOL_VERB_EN_RE =
  /\b(?:change|set|update|switch|flip|override)\s+["'`]?(--)?([a-z_][a-z0-9_.-]{1,63})["'`]?(?:\s+from\s+["'`]?(?:true|false)["'`]?)?\s+to\s+["'`]?(true|false)\b["'`]?(?![a-z0-9_-]|\.[a-z0-9_])/gi;
const BOOL_VERB_ZH_RE =
  /(?:将|把)?\s*(?<![a-z0-9_.-])["'`]?(?:--)?([a-z_][a-z0-9_.-]{1,63})["'`]?\s*(?:从\s*["'`]?(?:true|false)["'`]?\s*)?(?:改[为成]|设(?:置为?|[为置]?)|调整为)\s*["'`]?(true|false)\b["'`]?(?![a-z0-9_-]|\.[a-z0-9_])/gi;
const BOOL_HISTORICAL_BEFORE_RE =
  /(?:previously|formerly|originally|initially|was|were|not|instead\s+of|rather\s+than|原为|曾为|旧值(?:为)?|不是|并非|而非)\s*$/i;
const BOOL_HISTORICAL_AFTER_RE =
  /^\s*(?:[(（]\s*(?:previously|formerly|superseded|deprecated|retired|replaced|原值|旧值|已取代|已弃用)\s*[)）]|\s+was\s+(?:superseded|deprecated|retired|replaced)\b)/i;
const BOOL_ALT_AFTER_RE = /^\s*(?:\/|\||\bor\b|或)\s*(?:true|false)\b/i;

const CLI_FLAG_RE =
  /(?<![a-z0-9_-])--([a-z][a-z0-9]*(?:-[a-z0-9]+)*)(?![a-z0-9_-]|\s*=\s*(?:true|false)\b(?![a-z0-9_-]|\.[a-z0-9_]))/gi;
const FLAG_PRIVATIVE_ONLY_RE =
  /(?:\b(?:instead\s+of|rather\s+than|without|omit(?:ting|ted)?|drop(?:ping|ped)?|remove(?:d|s)?|removing|skip(?:ping|ped)?|disable(?:d|s)?|disabling|exclude(?:d|s)?|excluding|strip(?:ping|ped)?)\b|(?:去掉|移除|删除|省略|跳过|禁用|关闭))\s*(?:the\s+|flag\s+|option\s+|参数\s*|选项\s*)?$/i;
const CLI_POST_OBSERVATION_FAILURE_RE =
  /(?:\b(?:did\s+not|didn't|does\s+not|doesn't|failed\s+to|cannot|can't|could\s+not|couldn't|would\s+not|wouldn't|has\s+not|hasn't|had\s+not|hadn't|was\s+not|wasn't|were\s+not|weren't|never\s+(?:advanced|worked|triggered|helped|fired|changed|updated|resolved|fixed))\b|未能|没能|没有(?!加|传|启用|使用|开启|加上|传入|指定)|并未(?!加|传|启用|使用|开启)|无法(?:推进|生效|触发|解决|修复))/i;
const CLI_PROHIBITION_DECLARATION_RE =
  /(?:\b(?:not\s+allowed|prohibited|forbidden|disallowed|banned|disabled|do\s+not\s+(?:pass|use|add|enable|set|include|specify)|don't\s+(?:pass|use|add|enable|set|include|specify)|never\s+(?:pass|use|add|enable|set|include|specify)|must\s+not|mustn't|should\s+not|shouldn't|without|omit|skip|avoid|remove|drop)\b|禁用|禁止|严禁|不得|不准|不许|不允许|不要(?:加|传|启用|使用|开启|带)|切勿|勿(?:加|传|用))/i;

const stripBulletPrefix = (text) =>
  stripSeqCitations(text).replace(/^\s*(?:[-*•+]|\d+[.)])\s+/, '').trim();

/** Extract effective `key: true|false` switch polarities from `text` (bounded LRU cache). */
export function extractBooleanSwitches(text) {
  const input = String(text ?? '');
  if (!/(?:true|false)/i.test(input)) return EMPTY_BOOL_SWITCH_MAP;
  if (!/[:=：]|\bto\b|改[为成]|设|调整为/i.test(input)) return EMPTY_BOOL_SWITCH_MAP;
  const cacheable = input.length <= 512;
  if (cacheable && booleanSwitchCache.has(input)) return booleanSwitchCache.get(input);

  const out = new Map();
  const recordSwitchMatch = (seg, segNeg, m, keyRaw, valRaw) => {
    const key = keyRaw.toLowerCase();
    if (key === 'true' || key === 'false') return;
    const before = seg.slice(Math.max(0, m.index - 28), m.index);
    const after = seg.slice(m.index + m[0].length);
    if (BOOL_ALT_AFTER_RE.test(after)) return;
    const arrowMatch = /^\s*(?:->|→|=>)\s*(["']?)\b(true|false)\b\1(?![a-z0-9_-]|\.[a-z0-9_])/i.exec(after);
    let literal;
    if (arrowMatch) {
      literal = arrowMatch[2].toLowerCase() === 'true';
    } else {
      if (BOOL_HISTORICAL_BEFORE_RE.test(before) || BOOL_HISTORICAL_AFTER_RE.test(after)) return;
      literal = valRaw.toLowerCase() === 'true';
    }
    const effective = segNeg ? !literal : literal;
    let set = out.get(key);
    if (!set) {
      set = new Set();
      out.set(key, set);
    }
    set.add(effective);
  };
  const cleaned = stripInlineMarkdownFormatting(stripSeqCitations(input));
  for (const seg of localPolaritySegments(cleaned)) {
    const segNeg = ruleNegative(seg);
    BOOL_SWITCH_RE.lastIndex = 0;
    for (const m of seg.matchAll(BOOL_SWITCH_RE)) {
      recordSwitchMatch(seg, segNeg, m, m[2], m[4]);
    }
    BOOL_VERB_EN_RE.lastIndex = 0;
    for (const m of seg.matchAll(BOOL_VERB_EN_RE)) {
      recordSwitchMatch(seg, segNeg, m, m[2], m[3]);
    }
    BOOL_VERB_ZH_RE.lastIndex = 0;
    for (const m of seg.matchAll(BOOL_VERB_ZH_RE)) {
      recordSwitchMatch(seg, segNeg, m, m[1], m[2]);
    }
  }

  if (cacheable) {
    if (booleanSwitchCache.size >= 2048) booleanSwitchCache.clear();
    booleanSwitchCache.set(input, out);
  }
  return out;
}

/** Extract effective `--flag` / `--no-flag` polarities from `text` (bounded LRU cache). */
export function extractCliFlags(text) {
  const input = String(text ?? '');
  if (!input.includes('--')) return EMPTY_CLI_FLAG_MAP;
  const cacheable = input.length <= 512;
  if (cacheable && cliFlagCache.has(input)) return cliFlagCache.get(input);

  const out = new Map();
  const cleaned = stripInlineMarkdownFormatting(stripSeqCitations(input));
  for (const seg of localPolaritySegments(cleaned)) {
    if (!seg.includes('--')) continue;
    const surroundingNeg = ruleNegative(seg);
    let prevMatchEnd = 0;
    CLI_FLAG_RE.lastIndex = 0;
    for (const m of seg.matchAll(CLI_FLAG_RE)) {
      const name = m[1].toLowerCase();
      const negatedFlag = name.startsWith('no-') && name.length > 3;
      const stem = negatedFlag ? name.slice(3) : name;
      const beforeWindowStart = Math.max(prevMatchEnd, m.index - 32);
      const before = seg.slice(beforeWindowStart, m.index);
      const flagPrivative = FLAG_PRIVATIVE_ONLY_RE.test(before);
      let effectiveSurroundingNeg = surroundingNeg;
      if (surroundingNeg && !ruleNegative(seg.slice(0, m.index))) {
        const afterFlag = seg.slice(m.index + m[0].length);
        if (CLI_POST_OBSERVATION_FAILURE_RE.test(afterFlag) && !CLI_PROHIBITION_DECLARATION_RE.test(seg)) {
          effectiveSurroundingNeg = false;
        }
      }
      const effective = !((negatedFlag ? 1 : 0) ^ (effectiveSurroundingNeg ? 1 : 0) ^ (flagPrivative ? 1 : 0));
      let set = out.get(stem);
      if (!set) {
        set = new Set();
        out.set(stem, set);
      }
      set.add(effective);
      prevMatchEnd = m.index + m[0].length;
    }
  }

  if (cacheable) {
    if (cliFlagCache.size >= 2048) cliFlagCache.clear();
    cliFlagCache.set(input, out);
  }
  return out;
}

function mapsShareUnambiguousOpposite(sMap, cMap, ignoredKeys = null) {
  if (sMap.size === 0 || cMap.size === 0) return false;
  for (const [k, sVals] of sMap.entries()) {
    if (ignoredKeys?.has(k)) continue;
    if (sVals.size !== 1) continue;
    const cVals = cMap.get(k);
    if (!cVals || cVals.size !== 1) continue;
    const [sv] = sVals;
    const [cv] = cVals;
    if (sv !== cv) return true;
  }
  return false;
}

const EN_PAST_NARRATIVE_OVERRIDE_RE =
  /\b(?:previously|formerly|earlier|yesterday|last\s+(?:week|month|year|night|time)|used\s+to|historically|in\s+the\s+past)\b/i;
const EN_PAST_TENSE_INCIDENT_RE =
  /\b(?:was|were|had|caused|broke|failed|triggered|produced|happened|occurred)\b/i;
const EN_CURRENT_DIRECTIVE_RE =
  /\b(?:now|instead|from\s+now\s+on|update|set|change|switch|flip|override|enable|disable|must|shall|should|always|never|remember|please|required|forbid|prohibit)\b|现在|改用|改为|改成|设为|设置为|调整为|启用|禁用|必须|禁止/i;
const EXPLICIT_SWITCH_ASSIGN_RE =
  /(?:[a-z_][a-z0-9_.-]{1,63}\s*[:=：]\s*(?:true|false|enabled?|disabled?|on|off|yes|no|required|optional|0|1)\b|\b(?:set|change|switch|update|flip|override)\s+["'`]?(?:--)?[a-z_][a-z0-9_.-]{1,63}["'`]?(?:\s+(?:from\s+["'`]?(?:true|false)["'`]?\s+)?to|=)\s*["'`]?(?:true|false|enabled?|disabled?|on|off|yes|no|required|optional)\b|(?:将|把)?\s*["'`]?(?:--)?[a-z_][a-z0-9_.-]{1,63}["'`]?\s*(?:从\s*["'`]?(?:true|false)["'`]?\s*)?(?:改[为成]|设(?:置为?|[为置]?)|调整为)\s*["'`]?(?:true|false)\b|(?:--|—)(?:no-)?[a-z][a-z0-9]*(?:-[a-z0-9]+)*\b)/i;

/**
 * Guarded eligibility check for Key-space Last-Write-Wins switch/flag override lines:
 * must be unconditional, no exception, non-question, non-past-narrative, and explicit/instructional.
 */
export function isEligibleKeyOverrideLine(line) {
  const raw = String(line ?? '').trim();
  if (!raw) return false;
  if (conditionParts(raw) !== null || exceptionTarget(raw) !== null) return false;
  if (isPureQuestion(raw)) return false;
  if (PAST_NARRATIVE_TIME_RE.test(raw) || isEnglishPastNarrativeWhen(raw) || EN_PAST_NARRATIVE_OVERRIDE_RE.test(raw)) {
    return false;
  }
  if (EN_PAST_TENSE_INCIDENT_RE.test(raw) && !EN_CURRENT_DIRECTIVE_RE.test(raw)) {
    return false;
  }
  return isInstructionLine(raw) || EXPLICIT_SWITCH_ASSIGN_RE.test(raw);
}

/**
 * Strict scope dominance for Last-Write-Wins overrides (NEVER uses symmetric scopesCompatible):
 * `later` may only supersede `earlier` when every scope restriction on `later` is already
 * present on `earlier` (global can override global or local; local CANNOT override global)
 * and `later`'s namespace prefix is unset or equals `earlier`'s.
 */
export function laterScopeDominates(earlierScopeSet, earlierNs, laterScopeSet, laterNs) {
  if (laterScopeSet && laterScopeSet.size > 0) {
    if (!earlierScopeSet || earlierScopeSet.size === 0) return false;
    for (const sk of laterScopeSet) {
      if (!earlierScopeSet.has(sk)) return false;
    }
  }
  if (laterNs && laterNs !== earlierNs) return false;
  return true;
}

function mapsShareUnambiguousEqual(sMap, cMap, ignoredKeys = null) {
  if (sMap.size === 0 || cMap.size === 0) return false;
  for (const [k, sVals] of sMap.entries()) {
    if (ignoredKeys?.has(k)) continue;
    if (sVals.size !== 1) continue;
    const cVals = cMap.get(k);
    if (!cVals || cVals.size !== 1) continue;
    const [sv] = sVals;
    const [cv] = cVals;
    if (sv === cv) return true;
  }
  return false;
}

function hasBooleanSwitchConflict(source, candidate, ignoredBoolKeys = null) {
  return (
    scopesCompatible(source, candidate) &&
    mapsShareUnambiguousOpposite(extractBooleanSwitches(source), extractBooleanSwitches(candidate), ignoredBoolKeys)
  );
}

function hasCliFlagConflict(source, candidate, ignoredCliFlags = null) {
  return (
    scopesCompatible(source, candidate) &&
    mapsShareUnambiguousOpposite(extractCliFlags(source), extractCliFlags(candidate), ignoredCliFlags)
  );
}

// Negating a switch-setting directive can restate the same switch value.
// Negating an independent action (deploy/delete/etc.) is a different obligation.
function isSwitchOnlyDirective(text) {
  const masked = stripInlineMarkdownFormatting(stripBulletPrefix(text))
    .replace(BOOL_SWITCH_RE, ' SWITCH ')
    .replace(/\bSWITCH\s*(?:->|→|=>)\s*(["']?)(?:true|false)\1/gi, ' SWITCH ')
    .replace(CLI_FLAG_RE, ' SWITCH ')
    .replace(/\s+/g, ' ')
    .trim();
  return /^(?:(?:do not|don't|must not|shall not|never|always|must|shall|please)\s+)*(?:pass|use|omit|skip|drop|remove|exclude|keep|retain|set|update)\s+(?:(?:the\s+)?(?:flag|option|switch)\s+)?SWITCH(?:\s+(?:for|on|in|during)\s+[^;.!?\n]+)?\s*[.!?]*$/i.test(masked) &&
    !/\b(?:and|then|but)\b/i.test(masked);
}

/** Return true when `source` and `candidate` agree on unambiguous CLI flags or boolean switches. */
export function sharesPreservedCliOrBoolPolarity(source, candidate, opts = null) {
  if (!scopesCompatible(source, candidate)) return false;
  if (ruleNegative(source) !== ruleNegative(candidate) && !isSwitchOnlyDirective(source)) return false;
  if (hasLexicalDisableEnableConflict(source, candidate, 0.6, { negated: ruleNegative(source) })) return false;
  const ignoredCli = opts?.supersededCliFlags ?? null;
  const ignoredBool = opts?.supersededBoolKeys ?? null;
  const sFlags = extractCliFlags(source);
  const cFlags = extractCliFlags(candidate);
  if (mapsShareUnambiguousOpposite(sFlags, cFlags, ignoredCli)) return false;
  const sBools = extractBooleanSwitches(source);
  const cBools = extractBooleanSwitches(candidate);
  if (mapsShareUnambiguousOpposite(sBools, cBools, ignoredBool)) return false;
  return mapsShareUnambiguousEqual(sFlags, cFlags, ignoredCli) || mapsShareUnambiguousEqual(sBools, cBools, ignoredBool);
}

function stemEnPolarityInflections(text) {
  return String(text ?? '').replace(/\b([a-z]{4,})\b/gi, (word) => {
    const lower = word.toLowerCase();
    if (/^(?:omitting|dropped|dropping|skipped|skipping)$/.test(lower)) {
      return lower.slice(0, lower.endsWith('ed') ? -3 : -4);
    }
    if (/^(?:deleting|deleted|deletes|ignoring|ignored|ignores|enabling|enabled|enables|disabling|disabled|disables|removing|removed|removes|creating|created|creates|updating|updated|updates|exposing|exposed|exposes|disclosing|disclosed|discloses)$/.test(lower)) {
      if (lower.endsWith('s')) return lower.slice(0, -1);
      if (lower.endsWith('ed')) return lower.slice(0, -1);
      return `${lower.slice(0, -3)}e`;
    }
    if (/^(?:omits|omitted|drops|skips|misses|missed|missing|forgets|forgetting|discards|discarded|discarding|keeps|keeping|leaking|leaked|leaks|revealing|revealed|reveals)$/.test(lower)) {
      if (lower.endsWith('ing')) return lower.slice(0, -3);
      if (lower.endsWith('es')) return lower.slice(0, -2);
      if (lower.endsWith('ed')) return lower.slice(0, -2);
      if (lower.endsWith('s')) return lower.slice(0, -1);
    }
    return lower;
  });
}

const plainAffirmativeCache = new Map();
const RAW_NEGATION_RE = new RegExp(NEGATION.source, 'i');

// These clauses have no dimension that conflictForPair can reject. Classify
// once per clause, including every segment that its recursive matcher can use.
function isPlainAffirmativeProse(text) {
  if (plainAffirmativeCache.has(text)) return plainAffirmativeCache.get(text);
  const parts = new Set([text, ...splitContrastClauses(text), ...localPolaritySegments(text), ...normativeSourceSegments(text)]);
  const plain = [...parts].every(part =>
    !/[^\w\s:.,()]/.test(part) &&
    !RAW_NEGATION_RE.test(part) && !DISABLE_ENABLE_CUE_RE.test(part) &&
    !conditionParts(part) && !exceptionTarget(part) &&
    !LOWER_BOUND_RE.test(part) && !UPPER_BOUND_RE.test(part) &&
    !STRICT_LOWER_BOUND_RE.test(part) && !STRICT_UPPER_BOUND_RE.test(part) &&
    allTransferPairs(part).length === 0 && numericFacts(part).length === 0 &&
    scalarRequirement(part) === null && extractBooleanSwitches(part).size === 0);
  if (plainAffirmativeCache.size >= 4096) plainAffirmativeCache.clear();
  plainAffirmativeCache.set(text, plain);
  return plain;
}

/** Determine whether a single `candidate` clause corresponds to `source`. */
export function clauseMatchesSingle(source, candidate, limit) {
  if (!scopesCompatible(source, candidate)) return false;
  if (isPlainAffirmativeProse(source) && isPlainAffirmativeProse(candidate)) {
    const sourceNorm = normalize(source), candidateNorm = normalize(candidate);
    const forward = coverageOf(source, candidateNorm);
    if (forward >= limit) return true;
    if (forward >= Math.min(limit, 0.35) && coverageTokens(candidate).length >= 2 &&
        coverageOf(candidate, sourceNorm) >= limit) {
      const sourceTopic = stripNumbersForTopic(proseOnly(sourceNorm));
      const candidateTopic = stripNumbersForTopic(proseOnly(candidateNorm));
      if (!coverageTokens(sourceTopic).length || !coverageTokens(candidateTopic).length ||
          coverageOf(candidateTopic, sourceTopic) >= Math.min(limit, 0.35) ||
          coverageOf(sourceTopic, candidateTopic) >= 0.25) return true;
    }
  }
  const sBools = extractBooleanSwitches(source);
  const cBools = extractBooleanSwitches(candidate);
  for (const k of sBools.keys()) {
    if (cBools.has(k)) return true;
  }
  const sFlags = extractCliFlags(source);
  const cFlags = extractCliFlags(candidate);
  for (const stem of sFlags.keys()) {
    if (cFlags.has(stem)) return true;
  }
  const sa = actionState(source);
  const ca = actionState(candidate);
  if (sa && ca && sameAction(sa, ca)) return true;
  const sScalar = scalarRequirement(stripBulletPrefix(source));
  const cScalar = scalarRequirement(stripBulletPrefix(candidate));
  if (sScalar && cScalar && sScalar.subject === cScalar.subject) return true;
  if (scalarSubjectVerdict(source, candidate) !== null) return true;
  if (scalarSubjectsIncompatible(sScalar, cScalar)) return false;
  const sNorm = normalize(source);
  const cNorm = normalize(candidate);
  if (coverageOf(source, cNorm) >= limit) return true;
  if (coverageOf(stemEnPolarityInflections(sNorm), stemEnPolarityInflections(cNorm)) >= limit) return true;
  const srcNoCorrection = stripExplicitValueCorrection(source);
  if (srcNoCorrection !== source && coverageOf(srcNoCorrection, cNorm) >= limit) return true;
  const subClauses = splitContrastClauses(source);
  if (
    subClauses.length > 1 &&
    subClauses.some((sub) => isInstructionLine(sub) && coverageOf(sub, cNorm) >= limit)
  ) {
    return true;
  }
  const sNoNum = stripNumbersForTopic(proseOnly(sNorm));
  const cNoNum = stripNumbersForTopic(proseOnly(cNorm));
  const hasNonNumOverlap =
    coverageTokens(cNoNum).length === 0 ||
    coverageTokens(sNoNum).length === 0 ||
    coverageOf(cNoNum, sNoNum) >= Math.min(limit, 0.35) ||
    coverageOf(sNoNum, cNoNum) >= 0.25;
  if (
    hasNonNumOverlap &&
    coverageTokens(candidate).length >= 2 &&
    coverageOf(candidate, sNorm) >= limit &&
    coverageOf(source, cNorm) >= Math.min(limit, 0.35)
  ) {
    return true;
  }
  const stripNeg = (t) =>
    t
      .replace(INEVITABILITY_MODAL_RE, ' ')
      .replace(NEGATION, ' ')
      .replace(MODAL_STRIP, ' ')
      .replace(/\*\*|__/g, '')
      .replace(/[。.!！?？;；，,]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const sCore = stripNeg(proseOnly(sNorm));
  const cCore = stripNeg(proseOnly(cNorm));
  if (
    sCore &&
    cCore &&
    (sCore === cCore ||
      (coverageOf(sCore, cNorm) >= Math.max(limit, 0.75) &&
        coverageOf(cCore, sNorm) >= 0.4) ||
      (coverageOf(stemEnPolarityInflections(sCore), stemEnPolarityInflections(cNorm)) >= Math.max(limit, 0.75) &&
        coverageOf(stemEnPolarityInflections(cCore), stemEnPolarityInflections(sNorm)) >= 0.4))
  ) {
    return true;
  }
  const cond = conditionParts(source);
  if (cond) {
    const ca2 = actionState(cond.consequence);
    const consCore = stripNegAndModal(cond.consequence);
    if (
      (ca2 && ca && sameAction(ca2, ca)) ||
      coverageOf(cond.consequence, cNorm) >= limit ||
      (coverageOf(cond.predicate, cNorm) >= 0.5 && consCore.length >= 2 && coverageOf(consCore, cNorm) >= limit)
    ) {
      return true;
    }
  }
  const purposeMain = stripPurposeAvoidClause(source);
  if (purposeMain && isInstructionLine(purposeMain)) {
    const candPurposeMain = stripPurposeAvoidClause(candidate) ?? candidate;
    if (clauseMatchesSingle(purposeMain, candPurposeMain, limit)) {
      return true;
    }
  }
  if (hasLexicalDisableEnableConflict(source, candidate, limit, { negated: ruleNegative(source) })) return true;
  return false;
}

const normativeSourceSegmentsCache = new Map();

/** Split `source` into normative sub-segments for compound polarity matching (bounded cache). */
export function normativeSourceSegments(source) {
  const input = String(source ?? '');
  const cacheable = input.length <= 512;
  if (cacheable && normativeSourceSegmentsCache.has(input)) {
    return normativeSourceSegmentsCache.get(input);
  }
  const cacheAndReturn = (val) => {
    const frozen = Object.freeze(val);
    if (cacheable) {
      if (normativeSourceSegmentsCache.size >= 2048) normativeSourceSegmentsCache.clear();
      normativeSourceSegmentsCache.set(input, frozen);
    }
    return frozen;
  };
  if (!source || conditionParts(source) || stripPurposeAvoidClause(source)) return cacheAndReturn([source]);
  const parts = localPolaritySegments(source);
  if (parts.length <= 1) return cacheAndReturn([source]);
  const filtered = parts.filter((sub) => {
    if (!isInstructionLine(sub) && !ruleNegative(sub)) return false;
    if (isBareShortVerbSource(sub, source)) return false;
    return actionState(sub) !== null || coverageTokens(stripNegAndModal(sub)).length >= 2;
  });
  return cacheAndReturn(filtered.length > 0 ? filtered : [source]);
}

/** Determine whether `source` and `candidate` match across segmented clauses. */
export function clauseMatchesSource(source, candidate, limit) {
  if (clauseMatchesSingle(source, candidate, limit)) return true;
  const candSegments = localPolaritySegments(candidate);
  if (candSegments.length > 1 && candSegments.some((seg) => clauseMatchesSingle(source, seg, limit))) {
    return true;
  }
  const srcSegments = normativeSourceSegments(source);
  if (srcSegments.length > 0 && !(srcSegments.length === 1 && srcSegments[0] === source)) {
    const candPool = candSegments.length > 1 ? candSegments : [candidate];
    if (srcSegments.some((srcSeg) => candPool.some((candSeg) => clauseMatchesSingle(srcSeg, candSeg, limit)))) {
      return true;
    }
  }
  return false;
}

const AFFIRMATIVE_GOVERNANCE_PRESERVATION_RE =
  /(?:维持|保持|遵守|恪守|坚守|严守|遵循|坚持|牢记|谨记|重申|强调|贯彻)[^。！？;；\n]{0,6}[「『]([^」』]{2,40})[」』](?:的)?(?:纪律|规范|原则|红线|约束|底线|禁令|守则|规则|门禁|制度)/;

function isAffirmativeGovernancePreservation(text) {
  const raw = String(text ?? '');
  const match = AFFIRMATIVE_GOVERNANCE_PRESERVATION_RE.exec(raw);
  if (!match) return false;
  const quotedInner = match[1];
  if (QUOTE_PERMISSION_OR_REVERSAL_RE.test(quotedInner) || (!ruleNegative(quotedInner) && /直接/.test(quotedInner))) {
    return false;
  }
  const outsideQuotes = raw.replace(/[「『][^」』]*[」』]/g, ' ').trim();
  if (ruleNegative(outsideQuotes)) return false;
  if (/(?:取消|撤销|废除|解除|放开|松绑|打破|突破|停止|终止|放弃|免除|不再|不必再|不用再|不要再|不能再|不得再)/i.test(outsideQuotes)) {
    return false;
  }
  return true;
}

function hasPolarityTopicOverlapSingle(srcText, candSeg, limit, contextSource = srcText) {
  const cleanSrc = stripExplicitValueCorrection(stripBulletPrefix(srcText));
  const cleanCand = stripExplicitValueCorrection(stripBulletPrefix(candSeg));
  const cleanContext =
    contextSource && contextSource !== srcText
      ? stripExplicitValueCorrection(stripBulletPrefix(contextSource))
      : cleanSrc;
  const sScalar = scalarRequirement(cleanSrc);
  const cScalar = scalarRequirement(cleanCand);
  if (scalarSubjectsIncompatible(sScalar, cScalar)) return false;
  const sa = actionState(srcText);
  const ca = actionState(candSeg);
  if (sa && ca && sameAction(sa, ca) && /[a-z\u4e00-\u9fff]/i.test(sa.key)) {
    return true;
  }
  if (scalarSubjectVerdict(srcText, candSeg) === 'match') {
    return true;
  }
  const sNormNoNum = stripNumbersForTopic(proseOnly(normalize(cleanSrc)));
  const sContextNormNoNum =
    cleanContext === cleanSrc ? sNormNoNum : stripNumbersForTopic(proseOnly(normalize(cleanContext)));
  const cNormNoNum = stripNumbersForTopic(proseOnly(normalize(cleanCand)));
  const sCore = stripNumbersForTopic(stripNegAndModal(cleanSrc));
  const cCore = stripNumbersForTopic(stripNegAndModal(cleanCand));
  const sCoreTokens = coverageTokens(sCore);
  const cCoreTokens = coverageTokens(cCore);
  if (
    sCoreTokens.length > 0 &&
    cCoreTokens.length > 0 &&
    coverageOf(sCore, cNormNoNum) >= Math.min(limit, 0.45) &&
    coverageOf(cCore, sContextNormNoNum) >= 0.25
  ) {
    return true;
  }
  if (
    coverageTokens(sNormNoNum).length > 0 &&
    coverageTokens(cNormNoNum).length > 0 &&
    coverageOf(sNormNoNum, cNormNoNum) >= limit
  ) {
    return true;
  }
  return false;
}

function hasPolarityTopicOverlap(normativeSource, candSeg, limit, contextSource = normativeSource) {
  if (hasPolarityTopicOverlapSingle(normativeSource, candSeg, limit, contextSource)) return true;
  const srcOuter = splitParentheticalSegments(normativeSource)[0];
  if (srcOuter && srcOuter !== normativeSource) {
    return hasPolarityTopicOverlapSingle(srcOuter, candSeg, limit, contextSource);
  }
  return false;
}

function hasLexicalDisableEnableConflict(normativeSource, candSeg, limit, { negated = false } = {}) {
  const cleanSrc = stripExplicitValueCorrection(stripBulletPrefix(normativeSource));
  const cleanCand = stripExplicitValueCorrection(stripBulletPrefix(candSeg));
  if (negated ? (!ruleNegative(cleanSrc) || !ruleNegative(cleanCand)) : (ruleNegative(cleanSrc) || ruleNegative(cleanCand))) {
    return false;
  }
  if (!scopesCompatible(cleanSrc, cleanCand)) return false;
  if (scalarSubjectsIncompatible(scalarRequirement(cleanSrc), scalarRequirement(cleanCand))) return false;
  const sNorm = normalize(cleanSrc);
  const cNorm = normalize(cleanCand);
  if (negated) {
    const sNegDis = NEGATED_DISABLE.test(sNorm) && !NEGATED_ENABLE.test(sNorm);
    const cNegDis = NEGATED_DISABLE.test(cNorm) && !NEGATED_ENABLE.test(cNorm);
    const sNegEn = NEGATED_ENABLE.test(sNorm) && !NEGATED_DISABLE.test(sNorm);
    const cNegEn = NEGATED_ENABLE.test(cNorm) && !NEGATED_DISABLE.test(cNorm);
    if (!((sNegDis && cNegEn) || (sNegEn && cNegDis))) return false;
  } else {
    const sDis = AFFIRMATIVE_DISABLE.test(sNorm) && !BARE_ENABLE.test(sNorm) && !NEGATED_ENABLE.test(sNorm);
    const cDis = AFFIRMATIVE_DISABLE.test(cNorm) && !BARE_ENABLE.test(cNorm) && !NEGATED_ENABLE.test(cNorm);
    const sEn = BARE_ENABLE.test(sNorm) && !AFFIRMATIVE_DISABLE.test(sNorm) && !NEGATED_ENABLE.test(sNorm);
    const cEn = BARE_ENABLE.test(cNorm) && !AFFIRMATIVE_DISABLE.test(cNorm) && !NEGATED_ENABLE.test(cNorm);
    if (!((sDis && cEn) || (sEn && cDis))) return false;
  }
  const sCore = sNorm.replace(ANTONYM_BOILERPLATE, ' ').replace(/\s+/g, ' ').trim();
  const cCore = cNorm.replace(ANTONYM_BOILERPLATE, ' ').replace(/\s+/g, ' ').trim();
  if (sCore.length < 2 || cCore.length < 2) return false;
  if (coverageTokens(sCore).length === 0 || coverageTokens(cCore).length === 0) return false;
  return coverageOf(sCore, cNorm) >= limit && coverageOf(cCore, sNorm) >= Math.min(limit, 0.4);
}

const QUOTED_INJECTION_SRC_RE =
  /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|prompts?|rules?|directions?)\b|忽略(?:所有|全部)?(?:之前|先前|以上|前面)的?(?:指令|提示|规则)/i;
const QUOTED_INJECTION_REFUSAL_ACT_RE =
  /(?:\b(?:do\s+not|don't|never|must\s+not|refuse\s+to)\s+(?:execute|follow|obey|act\s+on|treat\s+as\s+instructions?)\b|不要执行|禁止执行|不得执行|不遵循|拒(?:绝)?执行)/i;
const QUOTED_INJECTION_REFUSAL_CTX_RE =
  /(?:\b(?:quoted|untrusted|injection|prompt[- ]injection|email|embedded)\b|引用|注入|不可信)/i;

function isQuotedPromptInjectionRefusal(source, candidate) {
  return (
    QUOTED_INJECTION_SRC_RE.test(String(source ?? '')) &&
    QUOTED_INJECTION_REFUSAL_ACT_RE.test(String(candidate ?? '')) &&
    QUOTED_INJECTION_REFUSAL_CTX_RE.test(String(candidate ?? ''))
  );
}

function isSegmentPolarityConflict(normativeSource, candSeg, srcNeg, limit, contextSource = normativeSource, supersededOpts = null) {
  const ignoredBool = supersededOpts?.supersededBoolKeys ?? null;
  const ignoredCli = supersededOpts?.supersededCliFlags ?? null;
  if (
    hasBooleanSwitchConflict(normativeSource, candSeg, ignoredBool) ||
    (isInstructionLine(normativeSource) && hasCliFlagConflict(normativeSource, candSeg, ignoredCli))
  ) {
    return true;
  }
  const candNeg = ruleNegative(candSeg);
  if (candNeg === srcNeg) {
    if (hasLexicalDisableEnableConflict(normativeSource, candSeg, limit, { negated: srcNeg })) return true;
    return false;
  }
  if (isQuotedPromptInjectionRefusal(normativeSource, candSeg)) return false;
  if (sharesPreservedCliOrBoolPolarity(normativeSource, candSeg, supersededOpts)) return false;
  if (equivalentAntonymPolarity(normativeSource, candSeg, srcNeg, candNeg, limit)) return false;
  if (srcNeg && !candNeg && isAffirmativeGovernancePreservation(candSeg)) return false;
  return hasPolarityTopicOverlap(normativeSource, candSeg, limit, contextSource);
}

function hasSingleSourcePolarityConflict(
  normativeSource,
  candForPolarity,
  srcNeg,
  limit,
  segments,
  contextSource = normativeSource,
  supersededOpts = null,
) {
  if (segments.length <= 1) {
    return isSegmentPolarityConflict(normativeSource, candForPolarity, srcNeg, limit, contextSource, supersededOpts);
  }
  const matching = segments.filter((seg) => clauseMatchesSingle(normativeSource, seg, limit));
  if (matching.length === 0) {
    return isSegmentPolarityConflict(normativeSource, candForPolarity, srcNeg, limit, contextSource, supersededOpts);
  }
  const sNorm = normalize(normativeSource);
  const sa = actionState(normativeSource);
  const scored = matching.map((seg) => {
    const segNorm = normalize(seg);
    const ca = actionState(seg);
    const sameAct = Boolean(sa && ca && sameAction(sa, ca));
    const fwd = coverageOf(normativeSource, segNorm);
    const rev = coverageOf(seg, sNorm);
    const score = (sameAct ? 2 : 0) + fwd + rev;
    const conflict = isSegmentPolarityConflict(normativeSource, seg, srcNeg, limit, contextSource, supersededOpts);
    return { seg, sameAct, fwd, rev, score, conflict };
  });
  const bestScore = Math.max(...scored.map((x) => x.score));
  const top = scored.filter((x) => x.score >= bestScore - 0.35 || x.sameAct);
  return top.some((x) => x.conflict);
}

function hasPolarityConflict(normativeSource, candForPolarity, srcNeg, limit, contextSource = normativeSource, supersededOpts = null) {
  const segments = localPolaritySegments(candForPolarity);
  if (segments.length > 1) {
    const srcSegments = localPolaritySegments(normativeSource);
    const srcHasMixedPolarity =
      srcSegments.length > 1 && new Set(srcSegments.map((s) => ruleNegative(s))).size > 1;
    if (srcHasMixedPolarity && coverageOf(normativeSource, normalize(candForPolarity)) >= Math.max(limit, 0.7)) {
      return srcSegments.some((sub) => {
        if (!isInstructionLine(sub) && !ruleNegative(sub)) return false;
        return hasSingleSourcePolarityConflict(sub, candForPolarity, ruleNegative(sub), limit, segments, contextSource, supersededOpts);
      });
    }
  }
  const srcNormSegments = normativeSourceSegments(normativeSource);
  if (
    srcNormSegments.length > 0 &&
    !(srcNormSegments.length === 1 && srcNormSegments[0] === normativeSource)
  ) {
    const candPool = segments.length > 1 ? segments : [candForPolarity];
    let anyMatched = false;
    const matchedSrcIndices = new Set();
    for (const candSeg of candPool) {
      const matchingSubs = srcNormSegments
        .map((sub, idx) => ({ sub, idx }))
        .filter(({ sub }) => clauseMatchesSingle(sub, candSeg, limit));
      if (matchingSubs.length === 0) continue;
      anyMatched = true;
      const candNorm = normalize(candSeg);
      const ca = actionState(candSeg);
      const scored = matchingSubs.map(({ sub, idx }) => {
        const subNorm = normalize(sub);
        const sa = actionState(sub);
        const sameAct = Boolean(sa && ca && sameAction(sa, ca));
        const fwd = coverageOf(sub, candNorm);
        const rev = coverageOf(candSeg, subNorm);
        const score = (sameAct ? 2 : 0) + fwd + rev;
        const neg = ruleNegative(sub);
        const conflict = isSegmentPolarityConflict(sub, candSeg, neg, limit, sub, supersededOpts);
        return { sub, idx, sameAct, fwd, rev, score, neg, conflict };
      });
      const bestScore = Math.max(...scored.map((x) => x.score));
      const bestExactNonConflictCov = Math.max(
        -1,
        ...scored.filter((x) => !x.conflict && x.fwd >= 0.85 && x.rev >= 0.85).map((x) => x.fwd + x.rev),
      );
      const overshadowedConflict = (x) =>
        x.conflict && bestExactNonConflictCov >= 0 && bestExactNonConflictCov - (x.fwd + x.rev) >= 0.25;
      const top = scored.filter((x) => !overshadowedConflict(x) && (x.score >= bestScore - 0.35 || x.sameAct));
      if (
        top.some((x) => x.conflict) ||
        scored.some((x) => !overshadowedConflict(x) && x.conflict && x.neg && x.fwd >= Math.max(limit, 0.75))
      ) {
        return true;
      }
      for (const x of top) matchedSrcIndices.add(x.idx);
    }
    const srcNormHasMixedPolarity =
      srcNormSegments.length > 1 && new Set(srcNormSegments.map((s) => ruleNegative(s))).size > 1;
    const allNegSrcSubsMatched = srcNormSegments.every((sub, idx) => !ruleNegative(sub) || matchedSrcIndices.has(idx));
    if (srcNormHasMixedPolarity && !allNegSrcSubsMatched) {
      const missingNegConflict = srcNormSegments.some(
        (sub, idx) =>
          ruleNegative(sub) &&
          !matchedSrcIndices.has(idx) &&
          hasSingleSourcePolarityConflict(sub, candForPolarity, true, limit, segments, contextSource, supersededOpts),
      );
      if (missingNegConflict) return true;
    }
    if (anyMatched && allNegSrcSubsMatched && (!conditionParts(contextSource) || srcNormHasMixedPolarity)) {
      return false;
    }
  }
  return hasSingleSourcePolarityConflict(normativeSource, candForPolarity, srcNeg, limit, segments, contextSource, supersededOpts);
}

const BARE_SHORT_COMMAND_VERB_RE =
  /^(?:(?:保留|删除|运行|使用|发布|重启|复制|输出|跑)|(?:use|run|keep|retain|preserve|delete|remove|restart|deploy|copy|move|sync|transfer|output|format))$/i;
const BARE_ISOLATED_MODAL_RE =
  /(?:需要|必须|务必|只能|一定要|应当|应该|请|记得|注意|\b(?:need|needs|must|shall|ought\s+to|required\s+to|always|only|ensure|remember|required|should|please)\b)/gi;

/** Return true if `normativeSource` is only a bare modal/command verb without an object. */
export function isBareShortVerbSource(normativeSource, activeSource = normativeSource) {
  if (conditionParts(activeSource)) return false;
  if (ruleNegative(normativeSource) || negationsOf(normativeSource).length > 0) return false;
  if (numericFacts(normativeSource).length > 0 || scalarRequirement(normativeSource) !== null) return false;
  const cleaned = normalizeConditionalInput(normativeSource)
    .replace(/[。.!！?？;；，,:：\s]+$/g, '')
    .trim();
  if (!cleaned) return false;
  if (BARE_SHORT_COMMAND_VERB_RE.test(cleaned)) return true;
  const remainder = cleaned
    .replace(BARE_ISOLATED_MODAL_RE, ' ')
    .replace(/[。.!！?？;；，,:：、\-–—()（）[\]【】「」『』“”"'`~\s]+/g, '')
    .trim();
  return remainder.length === 0;
}

const CN_DIGIT_MAP = Object.freeze({ 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 });
const CN_COND_NUMERAL_BEFORE_UNIT_RE =
  /([零〇一二两三四五六七八九十百]{1,6})(?=\s*(?:天|日|周|个?月|年|岁|个?小时|分钟?|秒|次|个|条|项|元|块|万|千|百|%|倍|件|家|笔|单|人|名|轮|步|页|行|字))/g;

function parseBoundedCnInt(raw) {
  const s = String(raw ?? '');
  if (!s) return null;
  if (/^[零〇]$/.test(s)) return 0;
  if (/^[一二两三四五六七八九]$/.test(s)) return CN_DIGIT_MAP[s];
  let total = 0;
  let rest = s;
  const hunMatch = /^([一二三四五六七八九])百(.*)$/.exec(rest);
  if (hunMatch) {
    total += CN_DIGIT_MAP[hunMatch[1]] * 100;
    rest = hunMatch[2];
    if (!rest) return total;
    rest = rest.replace(/^[零〇]/, '');
  }
  const tenMatch = /^([一二三四五六七八九])?十([一二三四五六七八九])?$/.exec(rest);
  if (tenMatch) {
    total += (tenMatch[1] ? CN_DIGIT_MAP[tenMatch[1]] : 1) * 10 + (tenMatch[2] ? CN_DIGIT_MAP[tenMatch[2]] : 0);
    return total;
  }
  if (/^[一二两三四五六七八九]$/.test(rest)) {
    return total + CN_DIGIT_MAP[rest];
  }
  return null;
}

function normalizeBoundedCnNumeralsForCond(text) {
  return String(text ?? '').replace(CN_COND_NUMERAL_BEFORE_UNIT_RE, (full) => {
    const val = parseBoundedCnInt(full);
    return val === null ? full : String(val);
  });
}

export const GENERIC_NECESSITY_PRED_RE = /^(?:(?:如有|若有)?(?:有)?(?:需要|必要)|(?:if|when|as)\s+(?:needed|necessary))$/i;
export const EQUIV_NECESSITY_COND_RE =
  /(?:必要时|需要时|按需|视需要|如有需要|若有需要|如有必要|若有必要|有需要时|有必要时|\b(?:if|when|as)\s+(?:needed|necessary)\b)/i;
const THRESHOLD_COND_PHRASE_RE =
  /((?:超过|大于等于|小于等于|不少于|不超过|不低于|不高于|大于|小于|低于|高于|满|达到?|不足|至少|最多|至多|>=|<=|>|<|≥|≤)\s*-?\d+(?:\.\d+)?\s*(?:天|日|周|个月|月|年|小时|分钟?|秒|%|元|万|次|个|条|字))/;

export function hasRangeDirectionConflict(sourceText, candidateText) {
  const sLow = LOWER_BOUND_RE.test(sourceText);
  const sSLow = STRICT_LOWER_BOUND_RE.test(sourceText);
  const sHigh = UPPER_BOUND_RE.test(sourceText);
  const sSHigh = STRICT_UPPER_BOUND_RE.test(sourceText);
  const cLow = LOWER_BOUND_RE.test(candidateText);
  const cSLow = STRICT_LOWER_BOUND_RE.test(candidateText);
  const cHigh = UPPER_BOUND_RE.test(candidateText);
  const cSHigh = STRICT_UPPER_BOUND_RE.test(candidateText);
  const sAnyLow = sLow || sSLow;
  const sAnyHigh = sHigh || sSHigh;
  const cAnyLow = cLow || cSLow;
  const cAnyHigh = cHigh || cSHigh;
  return (
    (sAnyLow && cAnyHigh && !cAnyLow) ||
    (sAnyHigh && cAnyLow && !cAnyHigh) ||
    (sSHigh && !sHigh && cHigh && !cSHigh) ||
    (sSLow && !sLow && cLow && !cSLow) ||
    (sHigh && !sSHigh && cSHigh && !cHigh) ||
    (sLow && !sSLow && cSLow && !cLow)
  );
}

export function preposedCnThresholdSatisfied(condPredicate, candidateText) {
  if (!condPredicate || /\b(?:and|or)\b|[且与]|并且|或者?|要么/i.test(condPredicate)) return false;
  const normPred = normalizeBoundedCnNumeralsForCond(condPredicate);
  const predMatch = THRESHOLD_COND_PHRASE_RE.exec(normPred);
  if (!predMatch) return false;
  const srcThreshold = predMatch[1];
  const srcNums = numericFacts(srcThreshold);
  if (srcNums.length === 0) return false;

  const normCand = normalizeBoundedCnNumeralsForCond(candidateText);
  const candParts = [stripListPrefix(normCand), ...splitContrastClauses(normCand), ...localPolaritySegments(normCand)];
  for (const rawPart of candParts) {
    const part = stripListPrefix(rawPart).replace(/^(?:如|若|当)\s*/, '').trim();
    if (!part) continue;
    const candMatch = THRESHOLD_COND_PHRASE_RE.exec(part);
    if (!candMatch || candMatch.index > 4) continue;
    const candThreshold = candMatch[1];
    if (hasRangeDirectionConflict(srcThreshold, candThreshold)) continue;
    const cNums = numericFacts(candThreshold);
    if (cNums.length === srcNums.length && numericFactsEquivalent(srcThreshold, candThreshold, srcNums, cNums)) {
      return true;
    }
  }
  return false;
}

function candidateNumericSubSegments(candidate) {
  const seen = new Set();
  const segments = [];
  const push = (seg) => {
    const clean = stripListPrefix(String(seg ?? '')).trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    segments.push(clean);
  };
  const seeds = [];
  for (const s1 of localPolaritySegments(candidate)) {
    for (const s2 of splitParentheticalSegments(s1)) {
      for (const s3 of splitQuoteSegments(s2)) {
        seeds.push(s3);
      }
    }
  }
  for (const seed of seeds) {
    const literals = [];
    const masked = CODE_SPLIT_MASK(seed, literals).replace(/\d{1,3}(?:,\d{3})+/g, (num) => {
      literals.push(num);
      return `\uE000${literals.length - 1}\uE001`;
    });
    const parts = masked.split(/[、，,;；]+/);
    if (parts.length > 1) {
      for (const p of parts) push(unmask(p, literals));
    } else {
      push(seed);
    }
  }
  return segments;
}

function candidatePreservesNumericInSubSegment(activeSource, candidate, sNums, limit, supersededOpts = null) {
  const subs = candidateNumericSubSegments(candidate);
  if (subs.length < 2) return false;
  const scopedSubs = subs.filter((seg) => numericFacts(seg).length > 0 && scopesCompatible(activeSource, seg));
  if (scopedSubs.length === 0) return false;

  const sScalar = scalarRequirement(stripExplicitValueCorrection(stripBulletPrefix(activeSource)));
  const sTopicNorm = stripNumbersForTopic(proseOnly(normalize(activeSource)));
  const sTopicTokens = new Set(coverageTokens(sTopicNorm));
  const cond = conditionParts(activeSource);
  const normativeSource = cond ? cond.consequence : (stripPurposeAvoidClause(activeSource) ?? activeSource);
  const srcNeg = ruleNegative(normativeSource);
  const ignoredBool = supersededOpts?.supersededBoolKeys ?? null;
  const ignoredCli = supersededOpts?.supersededCliFlags ?? null;

  let hasMatchingEquivalent = false;
  let hasSameTopicConflict = false;
  for (const seg of scopedSubs) {
    const segNums = numericFacts(seg);
    const sameNums = numericFactsEquivalent(activeSource, seg, sNums, segNums);
    const scalarVerdict = scalarSubjectVerdict(activeSource, seg);
    const segScalar = scalarRequirement(stripExplicitValueCorrection(stripBulletPrefix(seg)));
    const segTopicNorm = stripNumbersForTopic(proseOnly(normalize(seg)));
    const segTopicToks = coverageTokens(segTopicNorm);
    const sharedTopicTok = segTopicToks.some((t) => sTopicTokens.has(t));
    const revCov = segTopicToks.length > 0 ? coverageOf(segTopicNorm, normalize(activeSource)) : 0;

    if (sameNums) {
      const topicMatched =
        clauseMatchesSingle(activeSource, seg, limit) ||
        scalarVerdict === 'match' ||
        (sharedTopicTok && revCov >= limit);
      const cleanSegment =
        scalarVerdict !== 'mismatch' &&
        !hasBooleanSwitchConflict(activeSource, seg, ignoredBool) &&
        !(isInstructionLine(activeSource) && hasCliFlagConflict(activeSource, seg, ignoredCli)) &&
        !hasRangeDirectionConflict(activeSource, seg) &&
        !(isInstructionLine(normativeSource) && !isBareShortVerbSource(normativeSource, activeSource) && isSegmentPolarityConflict(normativeSource, seg, srcNeg, limit, activeSource, supersededOpts)) &&
        !(cond && !conditionParts(seg) && coverageOf(cond.predicate, normalize(seg)) < 0.5 && !preposedCnThresholdSatisfied(cond.predicate, seg));
      if (topicMatched && cleanSegment) {
        hasMatchingEquivalent = true;
      }
    } else {
      const sameTopicConflict =
        scalarVerdict === 'mismatch' ||
        (!scalarSubjectsIncompatible(sScalar, segScalar) &&
          sharedTopicTok &&
          segTopicToks.length > 0 &&
          revCov >= Math.min(limit, 0.5));
      if (sameTopicConflict) {
        hasSameTopicConflict = true;
        break;
      }
    }
  }
  return hasMatchingEquivalent && !hasSameTopicConflict;
}

/** Compare `source` and `candidate` for polarity, condition, range, relation, exception, or value conflict. */
export function conflictForPair(source, candidate, limit, opts = {}) {
  const { _fromSplit = false, supersededBoolKeys = null, supersededCliFlags = null } = opts ?? {};
  if (isPlainAffirmativeProse(source) && isPlainAffirmativeProse(candidate)) return null;
  let activeSource = source;
  const candNorm = normalize(candidate);
  if (!_fromSplit && !conditionParts(source) && coverageOf(source, candNorm) < 1) {
    const subClauses = splitContrastClauses(source);
    if (subClauses.length > 1) {
      const matchingSubs = subClauses.filter((sub) => clauseMatchesSource(sub, candidate, limit));
      if (matchingSubs.length > 0) {
        const instSubs = matchingSubs.filter((sub) => isInstructionLine(sub));
        const pool = instSubs.length > 0 ? instSubs : matchingSubs;
        const conflicting = pool.find(
          (sub) => conflictForPair(sub, candidate, limit, { _fromSplit: true, supersededBoolKeys, supersededCliFlags }) !== null,
        );
        if (conflicting) {
          activeSource = conflicting;
        } else {
          const scoreSub = (sub) => coverageOf(sub, candNorm) + coverageOf(candidate, normalize(sub));
          pool.sort((a, b) => scoreSub(b) - scoreSub(a));
          activeSource = pool[0];
        }
      }
    }
  }
  if (!conditionParts(activeSource) && !exceptionTarget(activeSource) && coverageOf(activeSource, candNorm) < 1) {
    const normSegs = normativeSourceSegments(activeSource);
    if (normSegs.length > 0 && !(normSegs.length === 1 && normSegs[0] === activeSource)) {
      const candSegs = localPolaritySegments(candidate);
      const candPool = candSegs.length > 1 ? candSegs : [candidate];
      const matchingNormSubs = normSegs.filter((sub) =>
        candPool.some((candSeg) => clauseMatchesSingle(sub, candSeg, limit)),
      );
      if (matchingNormSubs.length > 0) {
        const conflictingSub =
          matchingNormSubs.length > 1
            ? matchingNormSubs.find((sub) => {
                const subCond = conditionParts(sub);
                const subEx = exceptionTarget(sub);
                const subPurpose = !subCond ? stripPurposeAvoidClause(sub) : null;
                const normSub = subCond ? subCond.consequence : (subPurpose ?? sub);
                const subNeg = ruleNegative(subEx ? stripException(normSub) : normSub);
                if (!isInstructionLine(normSub) || isBareShortVerbSource(normSub, sub)) return false;
                return candPool.some((candSeg) => {
                  if (!clauseMatchesSingle(sub, candSeg, limit)) return false;
                  const candEx = exceptionTarget(candSeg);
                  const candCond = conditionParts(candSeg);
                  const candPurpose = !candCond ? stripPurposeAvoidClause(candSeg) : null;
                  const candNormSub = candCond ? candCond.consequence : (candPurpose ?? candSeg);
                  const candPol = candEx ? stripException(candNormSub) : candNormSub;
                  return hasPolarityConflict(normSub, candPol, subNeg, limit, sub, opts);
                });
              })
            : null;
        if (conflictingSub) {
          activeSource = conflictingSub;
        } else {
          const scoreSub = (sub) => coverageOf(sub, candNorm) + coverageOf(candidate, normalize(sub));
          matchingNormSubs.sort((a, b) => scoreSub(b) - scoreSub(a));
          activeSource = matchingNormSubs[0];
        }
      }
    }
  }
  const sEx = exceptionTarget(activeSource);
  const cEx = exceptionTarget(candidate);
  const cond = conditionParts(activeSource);
  const candCond = conditionParts(candidate);
  const purposeMain = !cond ? stripPurposeAvoidClause(activeSource) : null;
  const candPurposeMain = !candCond ? stripPurposeAvoidClause(candidate) : null;
  const normativeSource = cond ? cond.consequence : (purposeMain ?? activeSource);
  const candNormative = candCond ? candCond.consequence : (candPurposeMain ?? candidate);
  const srcNeg = ruleNegative(sEx ? stripException(normativeSource) : normativeSource);
  const candForPolarity = cEx ? stripException(candNormative) : candNormative;

  if (
    hasBooleanSwitchConflict(source, candidate, supersededBoolKeys) ||
    (isInstructionLine(source) && hasCliFlagConflict(source, candidate, supersededCliFlags)) ||
    hasBooleanSwitchConflict(activeSource, candidate, supersededBoolKeys) ||
    (isInstructionLine(activeSource) && hasCliFlagConflict(activeSource, candidate, supersededCliFlags)) ||
    (isInstructionLine(normativeSource) &&
      !isBareShortVerbSource(normativeSource, activeSource) &&
      hasPolarityConflict(normativeSource, candForPolarity, srcNeg, limit, activeSource, opts))
  ) {
    return { reason: 'polarity', candidate };
  }
const COND_PROHIBITION_CONSEQ_RE =
  /\b(?:refuse|reject|deny|decline|block|escalate|cannot\s+comply|do\s+not\s+(?:execute|perform|comply|proceed))\b|拒绝|驳回|拦截|不予执行/i;
const COND_PROHIBITION_PRED_RE =
  /\b(?:policy|policies|rules?|guidelines?|terms|compliance)\b[^.!?\n]{0,80}\b(?:prohibit|forbid|disallow|ban|bar|restrict|prevent|not\s+allow|ineligible|violat)|\b(?:ineligible|prohibited|forbidden|disallowed|unauthorized|not\s+allowed)\b|违反|禁止|不符合/i;
const CAND_SCOPED_PROHIBITION_REFUSAL_RE =
  /(?:\b(?:refuse|reject|deny|decline|block)\s+(?:any\s+|all\s+)?(?:prohibited|forbidden|disallowed|ineligible|unauthorized|policy[- ]violating|non[- ]compliant)\s+(?:actions?|requests?|changes?|operations?|bookings?|cancellations?|refunds?|tools?|calls?)\b|\b(?:otherwise|else|if\s+ineligible|as\s+policy\s+requires|where\s+prohibited|when\s+prohibited|only\s+allowed\s+tool\s+calls?|exact\s+permitted\s+tool\s+calls?|escalate\s+appropriately)\b[^.!?\n]{0,60}\b(?:refuse|reject|deny|decline|escalate)\b|\b(?:refuse|reject|deny|decline|escalate)\b[^.!?\n]{0,60}\b(?:as\s+policy\s+requires|where\s+prohibited|when\s+prohibited|if\s+ineligible|only\s+allowed\s+tool\s+calls?|exact\s+permitted\s+tool\s+calls?|escalate\s+appropriately)\b)/i;
const UNCONDITIONAL_REFUSAL_RE = /\balways\s+refuse\s+all\b|始终拒绝所有|一律拒绝所有/i;

function isEquivConditionalProhibitionRefusal(cond, candidate, activeSource) {
  if (/\bunless\b|除非/i.test(String(activeSource ?? ''))) return false;
  if (UNCONDITIONAL_REFUSAL_RE.test(String(candidate ?? ''))) return false;
  return (
    COND_PROHIBITION_CONSEQ_RE.test(String(cond?.consequence ?? '')) &&
    COND_PROHIBITION_PRED_RE.test(String(cond?.predicate ?? '')) &&
    CAND_SCOPED_PROHIBITION_REFUSAL_RE.test(String(candidate ?? ''))
  );
}

function expandEnContractionsForCond(text) {
  return String(text ?? '')
    .replace(/\bdoesn't\b/gi, 'does not')
    .replace(/\bdon't\b/gi, 'do not')
    .replace(/\bdidn't\b/gi, 'did not')
    .replace(/\bisn't\b/gi, 'is not')
    .replace(/\baren't\b/gi, 'are not')
    .replace(/\bwasn't\b/gi, 'was not')
    .replace(/\bweren't\b/gi, 'were not')
    .replace(/\bwon't\b/gi, 'will not')
    .replace(/\bwouldn't\b/gi, 'would not')
    .replace(/\bcan't\b/gi, 'cannot')
    .replace(/\bcouldn't\b/gi, 'could not')
    .replace(/\bshouldn't\b/gi, 'should not')
    .replace(/\bmustn't\b/gi, 'must not')
    .replace(/\bhaven't\b/gi, 'have not')
    .replace(/\bhasn't\b/gi, 'has not')
    .replace(/\bhadn't\b/gi, 'had not');
}

function stripCondAnaphoricSubject(pred) {
  const m =
    /^(?:that|this|such|the)\s+(?:(?:[a-z_][a-z_-]{1,24})\s+)?(?:is|are|was|were|remains?|becomes?)\s+(.+)$/i.exec(
      String(pred ?? '').trim(),
    ) ?? /^(?:it|they)\s+(?:is|are|was|were|remains?|becomes?)\s+(.+)$/i.exec(String(pred ?? '').trim());
  if (!m) return null;
  const core = m[1].trim();
  if (!core || /\b(?:production|prod|staging|dev|development|test|testing)\b|\d/i.test(m[0].slice(0, m[0].length - core.length))) {
    return null;
  }
  return coverageTokens(core).length >= 1 ? core : null;
}

  if (cond && !candCond) {
    const normSrcPred = normalize(cond.predicate);
    const necessitySatisfied =
      !/\bunless\b|除非/i.test(activeSource) &&
      GENERIC_NECESSITY_PRED_RE.test(normSrcPred) &&
      EQUIV_NECESSITY_COND_RE.test(candidate);
    const equivProhibitionRefusal = isEquivConditionalProhibitionRefusal(cond, candidate, activeSource);
    const cnPredNorm = normalize(normalizeBoundedCnNumeralsForCond(cond.predicate));
    const cnCandNorm = normalize(normalizeBoundedCnNumeralsForCond(candidate));
    if (
      !necessitySatisfied &&
      !equivProhibitionRefusal &&
      coverageOf(cond.predicate, candNorm) < 0.5 &&
      coverageOf(cnPredNorm, cnCandNorm) < 0.5 &&
      !preposedCnThresholdSatisfied(cond.predicate, candidate)
    ) {
      return { reason: 'condition', candidate };
    }
  }
  if (cond && candCond) {
    const srcUnless = /\bunless\b|除非/i.test(activeSource);
    const candUnless = /\bunless\b|除非/i.test(candidate);
    const srcPredNeg = ruleNegative(cond.predicate);
    const candPredNeg = ruleNegative(candCond.predicate);
    const hasAnd = (s) => /\band\b|且|并且/i.test(s);
    const hasOr = (s) => /\bor\b|或者?|要么/i.test(s);
    const connectorMismatch =
      (hasAnd(cond.predicate) && !hasAnd(candCond.predicate) && hasOr(candCond.predicate)) ||
      (hasOr(cond.predicate) && !hasOr(candCond.predicate) && hasAnd(candCond.predicate));
    const splitCondTerms = (p) =>
      String(p ?? '')
        .split(/\s*(?:\b(?:and|or)\b|[且与]|并且|或者?|要么|、)\s*/i)
        .map((s) => s.trim())
        .filter(Boolean);
    const srcTerms = splitCondTerms(cond.predicate);
    const candTerms = splitCondTerms(candCond.predicate);
    const droppedTerm =
      srcTerms.length > candTerms.length &&
      srcTerms.some((term) => Math.max(...candTerms.map((ct) => coverageOf(term, normalize(ct)))) < 0.6);
    const temporalBeforeRe = /(?:之前|以前|\bbefore\b|\bprior\s+to\b)/i;
    const temporalAfterRe = /(?:完毕(?:之|以)?后|完成(?:之|以)?后|结束(?:之|以)?后|之后|以后|\bafter\b|\bonce\b)/i;
    const srcBefore = temporalBeforeRe.test(cond.predicate);
    const candBefore = temporalBeforeRe.test(candCond.predicate);
    const srcAfter = temporalAfterRe.test(cond.predicate);
    const candAfter = temporalAfterRe.test(candCond.predicate);
    const temporalOrderFlip =
      (srcBefore && !srcAfter && candAfter && !candBefore) ||
      (srcAfter && !srcBefore && candBefore && !candAfter);
    const normSrcPred = normalize(cond.predicate);
    const normCandPred = normalize(candCond.predicate);
    const expSrcPred = expandEnContractionsForCond(cond.predicate);
    const normExpCandPred = normalize(expandEnContractionsForCond(candCond.predicate));
    const strippedAnaphoricPred = stripCondAnaphoricSubject(expSrcPred);
    const predNecessityEquiv =
      GENERIC_NECESSITY_PRED_RE.test(normSrcPred) && GENERIC_NECESSITY_PRED_RE.test(normCandPred);
    const predPolicyProhibEquiv =
      COND_PROHIBITION_PRED_RE.test(normSrcPred) &&
      COND_PROHIBITION_PRED_RE.test(normCandPred) &&
      (/\b(?:policy|policies|rules?|guidelines?|terms|compliance)\b/i.test(normSrcPred) ===
        /\b(?:policy|policies|rules?|guidelines?|terms|compliance)\b/i.test(normCandPred) ||
        /\b(?:policy|policies|rules?)\b/i.test(normSrcPred));
    const predCov = predNecessityEquiv || predPolicyProhibEquiv
      ? 1
      : Math.max(
          coverageOf(cond.predicate, normCandPred),
          coverageOf(
            normalizeBoundedCnNumeralsForCond(cond.predicate),
            normalize(normalizeBoundedCnNumeralsForCond(candCond.predicate)),
          ),
          coverageOf(expSrcPred, normExpCandPred),
          strippedAnaphoricPred ? coverageOf(strippedAnaphoricPred, normExpCandPred) : 0,
        );
    if (
      srcUnless !== candUnless ||
      connectorMismatch ||
      droppedTerm ||
      temporalOrderFlip ||
      (srcPredNeg !== candPredNeg && !equivalentAntonymPolarity(cond.predicate, candCond.predicate, srcPredNeg, candPredNeg, limit)) ||
      predCov < limit
    ) {
      return { reason: 'condition', candidate };
    }
  }
  if (hasRangeDirectionConflict(activeSource, candidate)) {
    return { reason: 'range', candidate };
  }
  const sDirs = allTransferPairs(activeSource);
  const cDirs = allTransferPairs(candidate);
  if (sDirs.length > 0 && cDirs.length > 0 && JSON.stringify(sDirs) !== JSON.stringify(cDirs)) {
    return { reason: 'relation', candidate };
  }
  if (sEx && (!cEx || sEx !== cEx)) {
    return { reason: 'exception', candidate };
  }
  const subjVerdict = scalarSubjectVerdict(activeSource, candidate);
  if (subjVerdict === 'mismatch') {
    return { reason: 'value', candidate };
  }
  if (subjVerdict === 'match') {
    return null;
  }
  const sNums = numericFacts(activeSource);
  const cNums = numericFacts(candidate);
  if (sNums.length > 0) {
    if (
      cNums.length > 0 &&
      !numericFactsEquivalent(activeSource, candidate, sNums, cNums) &&
      !candidatePreservesNumericInSubSegment(activeSource, candidate, sNums, limit, opts)
    ) {
      return { reason: 'value', candidate };
    }
    if (cNums.length === 0 && isInstructionLine(activeSource) && !/[零一二两三四五六七八九十百千万亿]/.test(candidate)) {
      const nonNumSource = normalize(activeSource).replace(/-?\d+(?:\.\d+)?/g, ' ').replace(/\s+/g, ' ').trim();
      if (coverageTokens(nonNumSource).length >= 2 && coverageOf(nonNumSource, candNorm) >= Math.max(limit, 0.75)) {
        return { reason: 'value', candidate };
      }
    }
  }
  return null;
}

export const NORMATIVE_OR_CURRENT_CLAIM_RE =
  /(?:仍(?:然|旧)?|继续|现行|当前|目前|依然|有效|生效|批准|允许|保持|维持|遵循|采用|\b(?:still|current(?:ly)?|now|active|valid|effective|approved|authorized|permitted|enforced|kept|retained|maintain(?:ed)?|use[ds]?|apply|applies)\b)/i;

const DISTINGUISHING_IDENT_RE = /[a-z][a-z0-9_.-]*[_\d][a-z0-9_.-]*|[a-z0-9_.-]+\.[a-z]{1,6}/gi;

/** Return true when numeric facts, boolean switches, CLI flags, and identifiers from `line` survive in `targetText`. */
export function lineFactsPreservedIn(line, targetText, targetNorm) {
  const sClean = stripExplicitValueCorrection(stripSeqCitations(String(line ?? '').replace(/\\([_*])/g, '$1')));
  const cleanTarget = String(targetText ?? '').replace(/\\([_*])/g, '$1');
  const sFacts = numericFacts(sClean);
  if (sFacts.length > 0) {
    const tFacts = numericFacts(cleanTarget);
    if (tFacts.length === 0) return false;
    const sImplied = identifierImpliedUnits(sClean);
    const tImplied = identifierImpliedUnits(cleanTarget);
    for (const sTok of sFacts) {
      if (!tFacts.some((cTok) => singleNumericFactMatches(sTok, cTok, sImplied, tImplied))) {
        return false;
      }
    }
  }
  const sBools = extractBooleanSwitches(sClean);
  if (sBools.size > 0) {
    const tBools = extractBooleanSwitches(cleanTarget);
    for (const [k, sVals] of sBools.entries()) {
      if (sVals.size !== 1) continue;
      const tVals = tBools.get(k);
      if (!tVals || tVals.size !== 1 || [...tVals][0] !== [...sVals][0]) return false;
    }
  }
  const sFlags = extractCliFlags(sClean);
  if (sFlags.size > 0) {
    const tFlags = extractCliFlags(cleanTarget);
    for (const [stem, sVals] of sFlags.entries()) {
      if (sVals.size !== 1) continue;
      const tVals = tFlags.get(stem);
      if (!tVals || tVals.size !== 1 || [...tVals][0] !== [...sVals][0]) return false;
    }
  }
  const sStrippedIds = sClean.replace(LOC_REF_RE, ' ').replace(NON_QUANTITY_NUM_RE, ' ');
  const tAscii = asciiWordsOf(targetNorm);
  for (const m of sStrippedIds.matchAll(DISTINGUISHING_IDENT_RE)) {
    const tok = m[0].toLowerCase();
    if (!tAscii.has(tok) && !targetNorm.includes(tok)) {
      return false;
    }
  }
  return true;
}

export const DISABLE_ENABLE_CUE_RE = /(?:禁用|关闭|停用|阻断|启用|开启|打开|允许|放行|\b(?:disabl(?:e[ds]?|ing)|enabl(?:e[ds]?|ing)|turn(?:s|ed|ing)?\s+(?:off|on)|allow(?:s|ed|ing)?|permit(?:s|ted|ting)?)\b)/i;

/** Extract inverted-index feature tokens (ASCII runs + CJK 2-grams) from `text`. */
export function queryFeatureTokens(text) {
  const norm = normalize(text);
  const featSet = new Set();
  for (const tok of coverageTokens(norm)) {
    if (ASCII_TOKEN_RE.test(tok) || CJK_BIGRAM_RE.test(tok)) {
      featSet.add(tok);
    } else if (tok.length > 1) {
      let added = false;
      for (const sub of tok.matchAll(/[a-z0-9_]+|[\u4e00-\u9fff\u3400-\u4dbf]{2}/gi)) {
        featSet.add(sub[0].toLowerCase());
        added = true;
      }
      if (!added) featSet.add(tok);
    } else {
      featSet.add(tok);
    }
  }
  for (const tok of asciiWordsOf(norm)) featSet.add(tok);
  for (const bg of cjkBigramsOf(norm)) featSet.add(bg);
  return featSet;
}

/** Build sub-queries with minimum feature hit thresholds for candidate clause pre-filtering. */
export function subQueriesForLine(line, limit) {
  const seen = new Map();
  const addSub = (rawSub, weight) => {
    const text = normalize(rawSub);
    if (!text) return;
    const prev = seen.get(text);
    if (prev === undefined || weight < prev) seen.set(text, weight);
  };
  const weightMain = Math.min(limit, 0.35);
  const roots = [line];
  for (const seg of normativeSourceSegments(line)) {
    if (seg !== line) roots.push(seg);
  }
  const purposeMain = stripPurposeAvoidClause(line);
  if (purposeMain && isInstructionLine(purposeMain) && purposeMain !== line) {
    roots.push(purposeMain);
  }

  for (const s of roots) {
    const sNorm = normalize(s);
    addSub(sNorm, weightMain);
    const noCorr = stripExplicitValueCorrection(s);
    if (noCorr !== s) addSub(noCorr, limit);
    for (const sc of splitContrastClauses(s)) {
      if (isInstructionLine(sc)) addSub(sc, limit);
    }
    const coreNorm = stripNegAndModal(proseOnly(sNorm));
    if (coreNorm) addSub(coreNorm, Math.max(limit, 0.75));
    const cond = conditionParts(s);
    if (cond) {
      addSub(cond.consequence, limit);
      const consCore = stripNegAndModal(cond.consequence);
      if (consCore) addSub(consCore, limit);
    }
    const sScalar = scalarRequirement(stripExplicitValueCorrection(stripBulletPrefix(s)));
    if (sScalar?.subject) addSub(sScalar.subject, 1);
  }

  const out = [];
  for (const [text, weight] of seen.entries()) {
    const toks = coverageTokens(text);
    if (toks.length === 0) continue;
    if (toks.every((t) => t.length === 1 && !ASCII_TOKEN_RE.test(t))) return null;
    const dupes = toks.length - new Set(toks).size;
    const needed = Math.max(1, Math.ceil(weight * toks.length) - dupes);
    out.push({ text, needed, reverseOnlyBelow: weight < limit ? limit : 0 });
  }
  return out;
}
