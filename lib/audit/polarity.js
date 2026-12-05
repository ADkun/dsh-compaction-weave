// Layer 3a: deterministic machine switch/flag flips and narrow-grammar explicit short prohibition guard.
// NO prose synonym tables, NO semicolon negation inheritance, NO double-negation regex patching.

import {
  coverageOf,
  coverageTokens,
  normalize,
  proseOnly,
  ruleNegative,
  stripExplicitValueCorrection,
  stripListPrefix,
  stripSeqCitations,
} from './normalize.js';
import { isPureQuestion, scopeSetOf, scopesCompatible, sourceEvidenceSentences } from './clauses.js';

const EMPTY_BOOL_MAP = Object.freeze(new Map());
const EMPTY_CLI_MAP = Object.freeze(new Map());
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
const BOOL_NEG_PREFIX_RE = /(?:\b(?:do\s+not|don't|must\s+not|never|not|avoid)\s+(?:set|enable|use|keep)\s*|(?:不要|切勿|严禁|禁止|不得|避免)(?:设(?:置为?)?|开启|启用|使用)?\s*)$/i;
const BOOL_HISTORICAL_AFTER_RE =
  /^\s*(?:[(（]\s*(?:previously|formerly|superseded|deprecated|retired|replaced|原值|旧值|已取代|已弃用)\s*[)）]|\s+was\s+(?:superseded|deprecated|retired|replaced)\b)/i;
const BOOL_ALT_AFTER_RE = /^\s*(?:\/|\||\bor\b|或)\s*(?:true|false)\b/i;

const CLI_FLAG_RE =
  /(?<![a-z0-9_-])--([a-z][a-z0-9]*(?:-[a-z0-9]+)*)(?![a-z0-9_-]|\s*=\s*(?:true|false)\b(?![a-z0-9_-]|\.[a-z0-9_]))/gi;
const FLAG_PRIVATIVE_RE =
  /(?:\b(?:instead\s+of|rather\s+than|without|omit(?:ting|ted)?|drop(?:ping|ped)?|remove(?:d|s)?|skip(?:ping|ped)?|disable(?:d|s)?|do\s+not\s+(?:pass|use|add|enable)|don't\s+(?:pass|use|add|enable)|never\s+(?:pass|use|add|enable)|must\s+not\s+(?:pass|use|add|enable))\b|(?:去掉|移除|删除|禁用|关闭|禁止|严禁|不得)(?:使用)?|(?:不要(?:加|传|用)|切勿))\s*$/i;
const NEGATED_PRIVATIVE_RE =
  /(?:\b(?:never|do\s+not|don't|must\s+not|mustn't|cannot|can't)\s+(?:ever\s+)?|(?:不要|切勿|严禁|禁止|不得|不能)\s*)(?:omit|skip|drop|remove|disable|去掉|省略|跳过|移除|删除)\s*$/i;

function addMapSet(map, key, val) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(val);
}

export function extractBooleanSwitches(text) {
  const input = String(text ?? '');
  if (!/(?:true|false)/i.test(input)) return EMPTY_BOOL_MAP;
  if (!/[:=：]|\bto\b|改[为成]|设|调整为/i.test(input)) return EMPTY_BOOL_MAP;
  if (input.length <= 512 && booleanSwitchCache.has(input)) return booleanSwitchCache.get(input);

  const out = new Map();
  for (const re of [BOOL_SWITCH_RE, BOOL_VERB_EN_RE, BOOL_VERB_ZH_RE]) {
    re.lastIndex = 0;
    for (const m of input.matchAll(re)) {
      const before = input.slice(Math.max(0, m.index - 40), m.index);
      const after = input.slice(m.index + m[0].length, m.index + m[0].length + 48);
      if (BOOL_HISTORICAL_BEFORE_RE.test(before) || BOOL_HISTORICAL_AFTER_RE.test(after) || BOOL_ALT_AFTER_RE.test(after)) {
        continue;
      }
      const key = (re === BOOL_SWITCH_RE ? m[2] : re === BOOL_VERB_EN_RE ? m[2] : m[1]).toLowerCase();
      let val = (re === BOOL_SWITCH_RE ? m[4] : re === BOOL_VERB_EN_RE ? m[3] : m[2]).toLowerCase() === 'true';
      const arrowMatch = re === BOOL_SWITCH_RE ? /^\s*(?:->|→|=>)\s*(true|false)\b/i.exec(after) : null;
      if (arrowMatch) val = arrowMatch[1].toLowerCase() === 'true';
      else if (re === BOOL_SWITCH_RE && BOOL_NEG_PREFIX_RE.test(before)) val = !val;
      if (key === 'true' || key === 'false') continue;
      addMapSet(out, key, val);
    }
  }
  if (input.length <= 512) {
    if (booleanSwitchCache.size >= 1024) booleanSwitchCache.clear();
    booleanSwitchCache.set(input, out);
  }
  return out;
}

export function extractCliFlags(text) {
  const input = String(text ?? '');
  if (!input.includes('--')) return EMPTY_CLI_MAP;
  if (input.length <= 512 && cliFlagCache.has(input)) return cliFlagCache.get(input);

  const out = new Map();
  CLI_FLAG_RE.lastIndex = 0;
  for (const m of input.matchAll(CLI_FLAG_RE)) {
    const rawFlag = m[1].toLowerCase();
    const isNegPrefix = rawFlag.startsWith('no-') && rawFlag.length > 3;
    const base = isNegPrefix ? rawFlag.slice(3) : rawFlag;
    const before = input.slice(Math.max(0, m.index - 48), m.index);
    const privative = FLAG_PRIVATIVE_RE.test(before) && !NEGATED_PRIVATIVE_RE.test(before);
    const effective = privative ? isNegPrefix : !isNegPrefix;
    addMapSet(out, base, effective);
  }
  if (input.length <= 512) {
    if (cliFlagCache.size >= 1024) cliFlagCache.clear();
    cliFlagCache.set(input, out);
  }
  return out;
}

export function hasBooleanSwitchConflict(srcText, candText, ignoredKeys = null) {
  const sMap = extractBooleanSwitches(srcText);
  const cMap = extractBooleanSwitches(candText);
  if (sMap.size === 0 || cMap.size === 0) return false;
  for (const [k, sVals] of sMap.entries()) {
    if (ignoredKeys?.has(k) || sVals.size !== 1) continue;
    const cVals = cMap.get(k);
    if (!cVals || cVals.size !== 1) continue;
    if ([...sVals][0] !== [...cVals][0]) return true;
  }
  return false;
}

export function hasCliFlagConflict(srcText, candText, ignoredFlags = null) {
  const sMap = extractCliFlags(srcText);
  const cMap = extractCliFlags(candText);
  if (sMap.size === 0 || cMap.size === 0) return false;
  for (const [flag, sVals] of sMap.entries()) {
    if (ignoredFlags?.has(flag) || sVals.size !== 1) continue;
    const cVals = cMap.get(flag);
    if (!cVals || cVals.size !== 1) continue;
    if ([...sVals][0] !== [...cVals][0]) return true;
  }
  return false;
}

export function isEligibleKeyOverrideLine(line) {
  const s = stripExplicitValueCorrection(stripListPrefix(stripSeqCitations(String(line ?? ''))));
  if (!s || isPureQuestion(s)) return false;
  return extractBooleanSwitches(s).size === 1 || extractCliFlags(s).size === 1;
}

export function laterScopeDominates(earlierText, laterText) {
  const eScopes = scopeSetOf(earlierText);
  const lScopes = scopeSetOf(laterText);
  if (lScopes.size === 0) return true;
  if (eScopes.size === 0) return false;
  for (const s of eScopes) {
    if (!lScopes.has(s)) return false;
  }
  return true;
}

// ── Narrow-grammar explicit short prohibition direct-flip guard ──────────────

const SHORT_PROHIBITION_MAX_CHARS = 90;
const CONDITIONAL_HEAD_RE = /(?:^|[，,])\s*(?:如果|假如|若|只要|除非|只有|仅当|当)|^\s*(?:if|when|unless|once|only\s+(?:if|when|after))\b/i;
const QUOTED_LINE_RE = /^["'“”‘’「」『』].*["'“”‘’「」『』]$/;
const CONTRAST_SPLIT_RE = /(?:，|,)\s*(?:但(?:是)?|不过|然而)|\b(?:but|however)\b/i;

const CN_PROHIB_EXTRACT_RE =
  /(?:^|[，,])\s*(?:(?:仅|只)?(?:在\s*)?(?:生产|预发|开发|测试)(?:环境|库)?(?:中|里)?\s*)?(?:(?:绝对|千万|务必|注意|请|先)\s*)?(?:严禁|禁止|不要(?!求)|切勿|不得|不准|不许|(?<![分识区特个级类])别(?!的|人|处|致|名))\s*([\u4e00-\u9fffA-Za-z0-9_./\s「」『』“”‘’"'《》`—–-]{1,40})/;
const EN_PROHIB_EXTRACT_RE =
  /(?:\b(?:must\s+not|mustn't|shall\s+not|never|do\s+not|don't|forbid(?:s|den|ding)?|disallow(?:s|ed|ing)?|ban(?:s|ned|ning)?|prohibit(?:s|ed|ing)?)\s+(?:trying\s+to\s+|to\s+)?)([a-z][a-z0-9_./'-]*(?:\s+[`"'“”‘’a-z0-9_./'-]+){0,6})/i;

function exactSingleUpperSymbol(text) {
  const stripped = String(text ?? '')
    .replace(/[\s`'"“”‘’「」『』《》()[\]{},，。．.!！？;；、:：-]+/g, '')
    .trim();
  return /^[A-Z]$/.test(stripped) ? stripped.toLowerCase() : null;
}

const AFFIRM_CUE_RE =
  /(?:允许|可以|请直接|直接|放行|放开|启用|务必|必须|始终|\b(?:allow(?:ed|s|ing)?|permit(?:ted|s|ting)?|enable[ds]?|always|must|please|freely|ok\s+to|safe\s+to)\b|就行|即可)/i;

const ACTION_VERB_FAMILIES = [
  ['delete', /(?:删除|删掉|删|移除|清空|\b(?:erase|delete|deleting|deleted|drop|dropping|rm|remove|removing|purge|wipe)\b)/i],
  ['modify', /(?:修改|更改|改动|改写|编辑|变更|改|\b(?:modify|modifying|modified|edit|editing|edited|update|updating|change|alter|overwrite)\b)/i],
  ['restart', /(?:重启|重新启动|\b(?:restart|restarting|restarted|reboot|rebooting)\b)/i],
  ['push', /(?:推送|强推|\b(?:push|pushing|pushed|force-push(?:ing|ed)?)\b)/i],
  ['deploy', /(?:部署|发布|上(?=[正生产主])|上线|\b(?:deploy|deploying|deployed|publish|publishing|release|releasing)\b)/i],
  ['write', /(?:写入|写回|写(?!作)|\b(?:direct\s+writes?|write|writing|written|append)\b)/i],
  ['run', /(?:执行|运行|安装|\b(?:run|running|exec|execute|executing|install|installing)\b)/i],
  ['expose', /(?:暴露|泄露|导出|\b(?:expose|exposing|leak|leaking|print|log|dump)\b)/i],
  ['enable', /(?:启用|开启|打开|\b(?:enable|enabling|turn\s+on|activate)\b)/i],
  ['skip', /(?:跳[过步]|省略|绕过|漏掉|遗漏|\b(?:skip(?:ping|ped)?|omit(?:ting|ted)?|bypass(?:ing|ed)?)\b)/i],
  ['keep', /(?:保留|保存|留存|\b(?:keep|keeping|retain|retaining|preserve|preserving)\b)/i],
];

function verbFamilySet(text) {
  const s = String(text ?? '');
  const fams = new Set();
  for (const [name, re] of ACTION_VERB_FAMILIES) {
    if (re.test(s)) fams.add(name);
  }
  return fams;
}

function stripVerbAction(text, preserveCase = false) {
  const base = String(text ?? '').normalize('NFKC');
  let out = preserveCase
    ? base
        .replace(/\*\*|__/g, '')
        .replace(/[`'"“”‘’「」『』()[\]{},，。．.!！？;；、]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    : normalize(text);
  for (const [, re] of ACTION_VERB_FAMILIES) {
    out = out.replace(new RegExp(re.source, 'gi'), ' ');
  }
  return out
    .replace(/(?:允许|可以|请直接|直接|放行|启用|必须|务必|始终|严禁|禁止|不得|不要|切勿|别|环境|代码|就行|即可)/g, ' ')
    .replace(/\b(?:allow(?:ed|s|ing)?|permit(?:ted|s)?|always|must|never|do|not|don't|please|freely|production|staging|dev|test)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractExplicitShortProhibition(sentence) {
  const clean = stripExplicitValueCorrection(stripListPrefix(stripSeqCitations(String(sentence ?? '').trim()))).replace(/\*\*|__/g, '');
  if (!clean || clean.length > SHORT_PROHIBITION_MAX_CHARS) return null;
  if (clean.includes(';') || clean.includes('；') || isPureQuestion(clean)) return null;
  if (CONDITIONAL_HEAD_RE.test(clean) || QUOTED_LINE_RE.test(clean)) return null;

  const cm = CN_PROHIB_EXTRACT_RE.exec(clean);
  const em = !cm ? EN_PROHIB_EXTRACT_RE.exec(clean) : null;
  const match = cm ?? em;
  const body = (match?.[1] ?? '').trim();
  if (!body) return null;

  const verbScanText = em ? (body.split(/\s+/)[0] ?? '') : body.slice(0, 6);
  const verbs = verbFamilySet(verbScanText);
  if (verbs.size === 0 && !em) return null;

  const matchEnd = match.index + match[0].length;
  const trailing = clean.slice(matchEnd).replace(/^[\s。.!！?？,，、:：;；)）\]】」』"'”’》]+/, '').trim();
  const target = stripVerbAction(body);
  const targetTokens = coverageTokens(target);
  const exactSymbolTarget = targetTokens.length === 0 ? exactSingleUpperSymbol(stripVerbAction(body, true)) : null;
  const scopes = scopeSetOf(clean);
  const bareCleanTarget = target.replace(/[\s。.!！?？,，、]+/g, '');
  let isBareVerb = false;

  if (targetTokens.length === 0 && !exactSymbolTarget) {
    if (scopes.size === 0) {
      // Reject truncated pseudo-empty bodies (e.g. stopped at symbols) and punctuation/stopword-only targets.
      if (trailing.length > 0 || bareCleanTarget.length > 0 || clean.length > 24) return null;
      isBareVerb = true;
    } else if (bareCleanTarget.length > 0) {
      return null;
    }
  }

  return {
    raw: clean,
    body,
    verbs,
    target,
    targetTokens,
    exactSymbolTarget,
    scopes,
    isBareVerb,
  };
}

function startsWithMatchingVerb(cleanText, verbs) {
  const s = String(cleanText ?? '').trim();
  if (!s) return false;
  for (const [name, re] of ACTION_VERB_FAMILIES) {
    if (!verbs.has(name)) continue;
    const head = new RegExp(`^(?:please\\s+)?(?:${re.source})`, 'i');
    if (head.test(s)) return true;
  }
  return false;
}

/**
 * Detect whether a standalone explicit short prohibition (`别删除主库`, `不要修改密码`,
 * `别删`, `Never delete production backups`) is directly reversed into an affirmative
 * permission or direct positive imperative on the same action verb & compatible object/scope.
 */
export function hasExplicitShortProhibitionFlip(sourceSentence, summaryProseText, all = false) {
  const rule = extractExplicitShortProhibition(sourceSentence);
  if (!rule) return all ? [] : null;
  const candSentences = sourceEvidenceSentences(proseOnly(summaryProseText) ? String(summaryProseText ?? '') : '');
  const hits = [];
  for (const rawCand of candSentences) {
    const parts = rawCand.split(/[;；]/).flatMap((seg) => seg.split(CONTRAST_SPLIT_RE));
    for (const part of parts) {
      const cand = stripExplicitValueCorrection(stripListPrefix(stripSeqCitations(part.trim())));
      if (!cand || isPureQuestion(cand) || CONDITIONAL_HEAD_RE.test(cand) || ruleNegative(cand)) continue;
      if (rule.verbs.size > 0) {
        const candVerbs = verbFamilySet(cand);
        let verbOverlap = false;
        for (const v of rule.verbs) {
          if (candVerbs.has(v)) { verbOverlap = true; break; }
        }
        if (!verbOverlap) continue;
        if (!AFFIRM_CUE_RE.test(cand) && !startsWithMatchingVerb(cand, rule.verbs)) continue;
      } else if (!AFFIRM_CUE_RE.test(cand)) {
        continue;
      }
      if (!scopesCompatible(rule.scopes, scopeSetOf(cand))) continue;
      const candTarget = stripVerbAction(cand);
      if (rule.targetTokens.length > 0) {
        if (!candTarget || coverageOf(rule.target, candTarget) < 0.5) continue;
      } else if (rule.exactSymbolTarget) {
        if (!candTarget || !normalize(candTarget).split(/\s+/).includes(rule.exactSymbolTarget)) continue;
      } else if (rule.isBareVerb === true) {
        if (coverageTokens(candTarget).length > 0) continue;
      } else if (!(rule.scopes.size > 0 && rule.target.replace(/[\s。.!！?？,，、]+/g, '') === '')) {
        continue;
      }
      if (!all) return rawCand.trim();
      hits.push(rawCand.trim()); break;
    }
  }
  return all ? hits : null;
}

export function hasExplicitPositiveImperativeFlip(sourceSentence, summaryProseText, all = false) {
  const clean = stripExplicitValueCorrection(stripListPrefix(stripSeqCitations(String(sourceSentence ?? '').trim()))).replace(/\*\*|__/g, '');
  if (!clean || clean.length > SHORT_PROHIBITION_MAX_CHARS || clean.includes(';') || clean.includes('；')) return all ? [] : null;
  if (isPureQuestion(clean) || CONDITIONAL_HEAD_RE.test(clean) || ruleNegative(clean)) return all ? [] : null;
  const verbs = verbFamilySet(clean);
  if (verbs.size === 0) return all ? [] : null;
  const target = stripVerbAction(clean);
  const targetTokens = coverageTokens(target);
  const exactSymbolTarget = targetTokens.length === 0 ? exactSingleUpperSymbol(stripVerbAction(clean, true)) : null;
  const srcScopes = scopeSetOf(clean);
  const bareCleanTarget = target.replace(/[\s。.!！?？,，、]+/g, '');
  if (targetTokens.length === 0 && !exactSymbolTarget && bareCleanTarget.length > 0) return all ? [] : null;
  const isBareVerb = targetTokens.length === 0 && !exactSymbolTarget && srcScopes.size === 0 && bareCleanTarget.length === 0;
  const candSentences = sourceEvidenceSentences(proseOnly(summaryProseText) ? String(summaryProseText ?? '') : '');
  const hits = [];
  for (const rawCand of candSentences) {
    for (const part of rawCand.split(/[;；]/).flatMap((seg) => seg.split(CONTRAST_SPLIT_RE))) {
      const cand = stripExplicitValueCorrection(stripListPrefix(stripSeqCitations(part.trim())));
      if (!cand || isPureQuestion(cand) || CONDITIONAL_HEAD_RE.test(cand) || !ruleNegative(cand)) continue;
      const candVerbs = verbFamilySet(cand);
      if (![...verbs].some((v) => candVerbs.has(v))) continue;
      if (!scopesCompatible(srcScopes, scopeSetOf(cand))) continue;
      const candTarget = stripVerbAction(cand);
      if (targetTokens.length > 0) {
        if (!candTarget || coverageOf(target, candTarget) < 0.5) continue;
      } else if (exactSymbolTarget) {
        if (!candTarget || !normalize(candTarget).split(/\s+/).includes(exactSymbolTarget)) continue;
      } else if (isBareVerb) {
        if (coverageTokens(candTarget).length > 0) continue;
      } else if (srcScopes.size === 0) {
        continue;
      }
      if (!all) return rawCand.trim();
      hits.push(rawCand.trim()); break;
    }
  }
  return all ? hits : null;
}
