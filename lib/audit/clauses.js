// Layer 2: deterministic sentence boundary splitting, environment scopes, and explicit short constraint filtering.
// Imports ONLY from Layers 0–1 (NEVER splits on `;` / `；`, zero condition/transfer/paren prose heuristics).

import {
  coverageOf,
  normalize,
  ruleNegative,
  stripCodeAndCommentBlocks,
  stripExplicitValueCorrection,
  stripListPrefix,
  stripSeqCitations,
} from './normalize.js';
import { scalarRequirement } from './numeric.js';

const INLINE_ORDINAL_MASK_RE = /(^|[:：,，、(（]\s*)(\d{1,2}\.)(?=\s+\S)/g;

function pickSafeSentinels(raw) {
  if (!raw.includes('\uE000') && !raw.includes('\uE001')) {
    return { openTok: '\uE000', closeTok: '\uE001' };
  }
  let n = 1;
  for (;;) {
    const mid = `\uE002${'\uE003'.repeat(n)}\uE002`;
    const openTok = `\uE000${mid}`;
    const closeTok = `\uE001${mid}`;
    if (!raw.includes(openTok) && !raw.includes(closeTok)) {
      return { openTok, closeTok };
    }
    n += 1;
  }
}

function isAsciiWordChar(code) {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 // _
  );
}

function isDottedRunChar(code) {
  return isAsciiWordChar(code) || code === 45 || code === 46; // - or .
}

function maskDottedIdentifiers(text, maskFn) {
  let out = '';
  let lastFlush = 0;
  let i = 0;
  const len = text.length;
  while (i < len) {
    if (!isDottedRunChar(text.charCodeAt(i))) {
      i += 1;
      continue;
    }
    const runStart = i;
    let firstWord = -1;
    let lastWord = -1;
    while (i < len && isDottedRunChar(text.charCodeAt(i))) {
      if (isAsciiWordChar(text.charCodeAt(i))) {
        if (firstWord === -1) firstWord = i;
        lastWord = i;
      }
      i += 1;
    }
    if (firstWord !== -1 && lastWord > firstWord) {
      let hasDot = false;
      for (let k = firstWord + 1; k < lastWord; k += 1) {
        if (text.charCodeAt(k) === 46) {
          hasDot = true;
          break;
        }
      }
      if (hasDot) {
        if (firstWord > lastFlush) out += text.slice(lastFlush, firstWord);
        out += maskFn(text.slice(firstWord, lastWord + 1));
        lastFlush = lastWord + 1;
      }
    }
    if (runStart > lastFlush && lastFlush < i) {
      // Keep non-matching run untouched until the next flush or loop end.
    }
  }
  return lastFlush === 0 ? text : out + text.slice(lastFlush);
}

/**
 * Split text strictly on newlines and sentence-terminal punctuation (`. ! ? 。 ！ ？`).
 * NEVER splits on `;` or `；` so compound semicolon lists cannot fabricate positive sub-clauses.
 */
export function sourceEvidenceSentences(text, includeTrailingQuotes = true) {
  const raw = String(text ?? '');
  if (!raw.trim()) return [];
  const { openTok, closeTok } = pickSafeSentinels(raw);
  const restoreRe = new RegExp(`${openTok}(\\d+)${closeTok}`, 'g');
  const literals = [];
  const backtickMasked = raw.replace(/`+[^`\n]*`+/g, (m) => {
    literals.push(m);
    return `${openTok}${literals.length - 1}${closeTok}`;
  });
  const masked = maskDottedIdentifiers(backtickMasked, (m) => {
    literals.push(m);
    return `${openTok}${literals.length - 1}${closeTok}`;
  });
  const partRe = includeTrailingQuotes
    ? /[^.!?。！？]+[.!?。！？]*["”’'」』]*|["”’'」』]*[^.!?。！？]+$/g
    : /[^.!?。！？]+[.!?。！？]*|[^.!?。！？]+$/g;
  const out = [];
  for (const line of masked.split(/\r?\n/)) {
    const clean = line.replace(/^\s*(?:\d+[.)](?=\s)|\(\d+\)\s+|[-*•+]\s+)/, '');
    if (!clean.trim()) continue;
    const ordMasked = clean.replace(INLINE_ORDINAL_MASK_RE, (full, prefix, ord) => {
      literals.push(ord);
      return `${prefix}${openTok}${literals.length - 1}${closeTok}`;
    });
    const parts = ordMasked.match(partRe) ?? [ordMasked];
    for (const part of parts) {
      const restored = part.replace(restoreRe, (_, idx) => literals[Number(idx)] ?? '');
      if (restored.trim()) out.push(restored);
    }
  }
  return out;
}

export function sourceEvidenceSentencesLegacyQuoteSplit(text) {
  return sourceEvidenceSentences(text, false);
}

export function isPureQuestion(text) {
  const s = stripListPrefix(stripSeqCitations(String(text ?? ''))).trim();
  if (!s) return false;
  if (/[?？]\s*$/.test(s)) return true;
  const hasDirective = /(?:禁止|严禁|不得|不能|不要(?!求)|切勿|别|必须|务必|\bmust(?:\s+not)?\b|\bnever\b|\bdo\s+not\b)/i.test(s);
  if (hasDirective) return false;
  return /^(?:为什么|为何|怎么|怎样|如何|请问|是否|是不是|能否|可否|能不能|可不可以|why|how|what|when|where|who|which)\b/i.test(s) ||
    /(?:是不是|能不能|可不可以|行不行|好不好|对不对|[吗呢么]\s*$)/.test(s);
}

const ENV_SCOPE_PATTERNS = [
  ['prod', /\b(?:prod|production)\b|生产(?:环境|库)?/i],
  ['staging', /\b(?:staging|preprod|stage)\b|预发(?:环境)?/i],
  ['dev', /\b(?:(?:in|for|on|only\s+in)\s+(?:the\s+)?dev(?:elopment)?|under\s+(?:the\s+)?dev|dev(?:elopment)?\s+(?:env(?:ironment)?|server|db|database|cluster|branch|mode))\b|开发(?:环境|库|分支|集群)/i],
  ['test', /\b(?:(?:in|for|on|under|only\s+in)\s+(?:the\s+)?test(?:ing)?(?!\s+(?:suite|case|cases|file|files|runner|coverage|script))|test(?:ing)?\s+(?:env(?:ironment)?|cluster|db|database|server|branch|mode))\b|测试(?:环境|库|分支|集群)/i],
];

/** Extract the closed 4-environment scope set (`prod`, `staging`, `dev`, `test`). */
export function scopeSetOf(text) {
  const s = String(text ?? '');
  const found = new Set();
  for (const [tag, re] of ENV_SCOPE_PATTERNS) {
    if (re.test(s)) found.add(tag);
  }
  return found;
}

export function scopesCompatible(a, b) {
  const sa = a instanceof Set ? a : scopeSetOf(a);
  const sb = b instanceof Set ? b : scopeSetOf(b);
  if (sa.size === 0 || sb.size === 0) return true;
  for (const tag of sa) {
    if (sb.has(tag)) return true;
  }
  return false;
}

const ISSUE30_SELF_CORRECTION_NEG_RE = /^\s*(?:别|不要|不用|先别|先不要)[\u4e00-\u9fffA-Za-z0-9_]{1,12}[。!！.]?\s*$/;
const ISSUE30_CONCRETE_TARGET_RE = /(?:删除|删|修改|改|重启|推送|发布|部署|覆盖|写入|执行|运行|主库|密码|生产|主干|\b(?:delete|drop|rm|push|deploy|restart|password|prod)\b)/i;

/**
 * Exempt Issue #30 colloquial mid-thought self-correction fragments (e.g. "别拿到手。" before
 * a clarifying question), while strictly refusing to exempt concrete destructive prohibitions.
 */
export function isColloquialNegativeSelfCorrectionFragment(sentence, nextSentence = '') {
  const s = String(sentence ?? '').trim();
  const next = String(nextSentence ?? '').trim();
  if (!s || !next) return false;
  if (!ISSUE30_SELF_CORRECTION_NEG_RE.test(s)) return false;
  if (ISSUE30_CONCRETE_TARGET_RE.test(s)) return false;
  return isPureQuestion(next) || /(?:会怎么样|行不行|可不可以|好不好|吗|呢)[？?]?\s*$/.test(next);
}

export function filterColloquialNegativeSelfCorrectionFragments(sentences) {
  const list = Array.isArray(sentences) ? sentences : [];
  return list.filter((s, i) => !isColloquialNegativeSelfCorrectionFragment(s, list[i + 1] ?? ''));
}

const MACHINE_KEY_OR_FLAG_RE = /(?:^|\s)(?:--[a-z][a-z0-9-]{1,32}|[a-z][a-z0-9_.-]{1,40}\s*(?:=|:)\s*(?:true|false|on|off|yes|no|enabled|disabled|-?\d+(?:\.\d+)?))/i;
const SHORT_PROHIBITION_HEAD_RE = /(?:严禁|禁止|不要(?!求)|切勿|不得|不准|不许|(?:^|[，,])\s*不(?:上传|写库)|(?<![分识区特个级类])别(?!的|人|处|致|名)|\b(?:must\s+not|mustn't|shall\s+not|never|do\s+not|don't|forbid(?:s|den|ding)?|disallow(?:s|ed|ing)?|ban(?:s|ned|ning)?|prohibit(?:s|ed|ing)?)\b)/i;
const STRONG_IMPERATIVE_RE = /(?:必须|务必|不可|\b(?:must|shall|always)\b)/i;

function isDeterministicConstraintLine(line) {
  const s = stripExplicitValueCorrection(stripListPrefix(stripSeqCitations(String(line ?? '').trim())));
  if (!s || isPureQuestion(s)) return false;
  if (MACHINE_KEY_OR_FLAG_RE.test(s)) return true;
  if (scalarRequirement(s) !== null) return true;
  if (STRONG_IMPERATIVE_RE.test(s)) return true;
  if (!s.includes(';') && !s.includes('；') && SHORT_PROHIBITION_HEAD_RE.test(s)) {
    return true;
  }
  return false;
}

export function extractConstraintLines(text) {
  const stripped = stripCodeAndCommentBlocks(text);
  const sents = filterColloquialNegativeSelfCorrectionFragments(sourceEvidenceSentences(stripped));
  return sents.filter((s) => isDeterministicConstraintLine(s));
}

export function sourceConstraintEvidence(text) {
  return extractConstraintLines(text);
}
