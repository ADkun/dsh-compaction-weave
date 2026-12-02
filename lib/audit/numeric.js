// Layer 1: unit normalization, explicit machine-grade scalar extraction, and 100x decimal/percent tamper detection.
// Imports ONLY from Layer 0 (./normalize.js). Long multi-number narrative prose is intentionally excluded.

import {
  EN_STOPWORDS,
  normalize,
  stripExplicitValueCorrection,
  stripListPrefix,
  stripSeqCitations,
} from './normalize.js';

export const UNIT_NORM = new Map([
  ['s', 's'], ['sec', 's'], ['second', 's'], ['seconds', 's'], ['秒', 's'],
  ['ms', 'ms'], ['毫秒', 'ms'],
  ['m', 'min'], ['min', 'min'], ['minute', 'min'], ['minutes', 'min'], ['分', 'min'], ['分钟', 'min'],
  ['h', 'h'], ['hour', 'h'], ['hours', 'h'], ['小时', 'h'],
  ['d', 'd'], ['day', 'd'], ['days', 'd'], ['天', 'd'],
  ['week', 'w'], ['weeks', 'w'], ['周', 'w'], ['星期', 'w'],
  ['month', 'mo'], ['months', 'mo'], ['个月', 'mo'],
  ['yr', 'y'], ['yrs', 'y'], ['year', 'y'], ['years', 'y'], ['年', 'y'],
  ['b', 'b'], ['byte', 'b'], ['bytes', 'b'], ['字节', 'b'],
  ['kb', 'kb'], ['kib', 'kib'], ['mb', 'mb'], ['mib', 'mib'], ['g', 'gb'], ['gb', 'gb'], ['gib', 'gib'], ['tb', 'tb'], ['tib', 'tib'],
  ['%', '%'], ['个', ''], ['次', ''], ['条', ''], ['份', '份'],
]);

export const UNIT_BASE_FACTOR = new Map([
  ['ms', { family: 'duration', factor: 1 }],
  ['s', { family: 'duration', factor: 1000 }],
  ['min', { family: 'duration', factor: 60000 }],
  ['h', { family: 'duration', factor: 3600000 }],
  ['d', { family: 'duration', factor: 86400000 }],
  ['w', { family: 'duration', factor: 604800000 }],
  ['b', { family: 'size', factor: 1 }],
  ['kb', { family: 'size', factor: 1024 }],
  ['kib', { family: 'size', factor: 1024 }],
  ['mb', { family: 'size', factor: 1048576 }],
  ['mib', { family: 'size', factor: 1048576 }],
  ['gb', { family: 'size', factor: 1073741824 }],
  ['gib', { family: 'size', factor: 1073741824 }],
  ['tb', { family: 'size', factor: 1099511627776 }],
  ['tib', { family: 'size', factor: 1099511627776 }],
]);

export const LOC_REF_RE = /(?<![a-z0-9_./-])([a-z0-9_./-]{1,120}\.[a-z]{1,6}):(\d+(?:-\d+)?)/gi;
export const NON_QUANTITY_NUM_RE = /\b(?:v\d+(?:\.\d+)+|https?:\/\/\S+|sha-?256|utf-?8|http\/?\d+(?:\.\d+)?|40[0134]|413|422|429|50[0234])\b|^\s*\|\s*\d+(?:\.\d+)?\s*(?=\|)|(?<!\d)\d{1,2}:\d{2}(?::\d{2})?(?!\d)/gi;
export const SIZE_CONTEXT_RE =
  /(?:内存|显存|硬盘|磁盘|存储|空间|容量|体积|大小|字节|上限|下限|最大|最小|配额|限额|限制|缓存|缓冲|备份|文件|\b(?:ram|vram|mem(?:ory)?|disk|storage|space|size|bytes?|cap(?:acity)?|limit|quota|backup|cache|buffer|heap|max|min)\b)/i;

const stripNumCommas = (text) => String(text ?? '').replace(/(\d),(?=\d{3}(?!\d))/g, '$1');

export function splitNumUnit(token) {
  const m = /^(-?\d+(?:\.\d+)?)([a-z%个次条]*)$/.exec(String(token ?? ''));
  return m ? { val: m[1], unit: m[2] } : null;
}

export function unitFamily(rawUnit) {
  const u = UNIT_NORM.get(String(rawUnit ?? '').toLowerCase()) ?? String(rawUnit ?? '').toLowerCase();
  if (['ms', 's', 'min', 'h', 'd', 'w', 'mo', 'y'].includes(u)) return { family: 'duration', unit: u };
  if (['b', 'kb', 'kib', 'mb', 'mib', 'gb', 'gib', 'tb', 'tib'].includes(u)) return { family: 'size', unit: u };
  if (u === '%') return { family: 'percent', unit: '%' };
  return u ? { family: `unit:${u}`, unit: u } : { family: 'scalar', unit: '' };
}

export function isNonQuantityTechTerm(numText, space, rawUnit, contextText) {
  if (space || !rawUnit) return false;
  if (/^[DSMH]$/.test(rawUnit) && !/^\d{2,}$/.test(numText) &&
      !/(?:超时|等待|保留|时长|持续|\b(?:timeout|wait|retention|duration|delay|expire|expiry|ttl|time)\b)/i.test(contextText)) return true;
  if (rawUnit === 'B' && !SIZE_CONTEXT_RE.test(contextText)) return true;
  if (rawUnit === 'G' && /^[2-6]$/.test(numText) && !SIZE_CONTEXT_RE.test(contextText)) return true;
  return false;
}

export function canonicalQuantity(numStr, unit) {
  const spec = UNIT_BASE_FACTOR.get(unit);
  if (!spec) return null;
  const n = Number(numStr);
  if (!Number.isFinite(n)) return null;
  return { family: spec.family, baseValue: n * spec.factor };
}

export function canonicalValuesEqual(a, b) {
  return Math.abs(a - b) <= Math.max(1e-9, Math.max(Math.abs(a), Math.abs(b)) * 1e-12);
}

export function canonicalFactToken(token) {
  const parts = splitNumUnit(token);
  if (!parts) return String(token ?? '');
  const canon = canonicalQuantity(parts.val, parts.unit);
  if (!canon) return token;
  const rounded =
    Math.abs(canon.baseValue - Math.round(canon.baseValue)) <= 1e-9
      ? Math.round(canon.baseValue)
      : Number(canon.baseValue.toPrecision(12));
  return `${canon.family}:${rounded}`;
}

export function numericFacts(text) {
  const scrubbed = stripNumCommas(stripExplicitValueCorrection(stripSeqCitations(String(text ?? ''))))
    .replace(LOC_REF_RE, ' ')
    .replace(NON_QUANTITY_NUM_RE, ' ');
  const facts = [];
  const UNIT_RE =
    /(?<![a-zA-Z_])(-?\d+(?:\.\d+)?)\s*(ms|msec|milliseconds?|sec|seconds?|s|min|minutes?|m|hours?|h|days?|d|weeks?|months?|yrs?|years?|kib|mib|gib|tib|kb|mb|gb|tb|bytes?|b|g|%|秒|毫秒|分钟|分|小时|天|周|星期|个月|年|字节|个|次|条|份|[a-zA-Z]+)?/gi;
  for (const m of scrubbed.matchAll(UNIT_RE)) {
    const num = m[1];
    const rawUnit = m[2] ?? '';
    if (isNonQuantityTechTerm(num, false, rawUnit, scrubbed)) continue;
    const normUnit = rawUnit ? (UNIT_NORM.get(rawUnit.toLowerCase()) ?? rawUnit.toLowerCase()) : '';
    if (normUnit === '%' || UNIT_NORM.has(rawUnit.toLowerCase()) || !rawUnit) {
      facts.push(`${num}${normUnit}`);
    }
  }
  return facts;
}

export function canonicalNumsKey(text) {
  return numericFacts(text).map(canonicalFactToken).join(',');
}

const NUM_UNITS_RE_SRC = 'ms|msec|sec|seconds?|s|min|minutes?|m|h|hours?|d|days?|weeks?|wks?|months?|yrs?|years?|kib|mib|gib|tib|kb|mb|gb|tb|bytes?|g|b|%|秒|毫秒|分钟|小时|天|年|个月|周|字节|个|次|条|份';
const KEY_ASSIGN_GLOBAL_RE = new RegExp(
  `(?<![a-z0-9_.-])\`?(?:--([a-z][a-z0-9-]{1,32})|([a-z][a-z0-9_.-]{1,40}))(?:\\s*=\\s*|[:：]\\s*)\`?(-?\\d+(?:\\.\\d+)?)\\s*(${NUM_UNITS_RE_SRC})?\`?(?=($|[\\s,;.!?、，。；！？)）\\]\`~+*/-]))`,
  'gi',
);
const CLI_NUM_FLAG_GLOBAL_RE = new RegExp(
  `(?<![a-z0-9_-])--([a-z][a-z0-9-]{1,32})\\s+\`?(-?\\d+(?:\\.\\d+)?)\\s*(${NUM_UNITS_RE_SRC})?\`?(?=($|[\\s,;.!?、，。；！？)）\\]\`~+*/-]))`,
  'gi',
);
const BACKTICK_SPACE_SCALAR_RE = new RegExp(
  `\`([a-z][a-z0-9_.-]{1,40})\\s+(-?\\d+(?:\\.\\d+)?)\\s*(${NUM_UNITS_RE_SRC})?\``,
  'gi',
);
const KEY_VERB_SCALAR_RE = new RegExp(
  `\\b(?:set|change|update|adjust)\\s+\`?([a-z][a-z0-9_.-]{1,40})\`?\\s+(?:from\\s+-?\\d+(?:\\.\\d+)?\\s*(?:${NUM_UNITS_RE_SRC})?\\s+)?to\\s+\`?(-?\\d+(?:\\.\\d+)?)\\s*(${NUM_UNITS_RE_SRC})?\`?(?=($|[\\s,;.!?、，。；！？)）\\]\`]))`,
  'gi',
);
const RANGE_OR_ARITH_AFTER_RE = /^(?:\s*(?:~|\.\.|\*\*|[-+*/]\s*\d|\+\s*\(|to\s+-?\d)|-\d)/i;
const RANGE_SPACE_BIND_RE = /(?<![a-z0-9_.-])([a-z][a-z0-9_.-]{1,40})\s+-?\d+(?:\.\d+)?(?:\s*(?:~|\.\.|\*\*|\s+to\s+|-)\s*\d|\s*[+*/]\s*-?[\d(])/gi;

const SINGLE_SUBJECT_SCALAR_RE = new RegExp(
  `^\\s*([a-zA-Z\\u4e00-\\u9fff][a-zA-Z0-9_.\\u4e00-\\u9fff\\s-]{0,36}?)\\s*(must\\s+(?:be|use|stay)|shall\\s+(?:be|use)|should\\s+be|be|at|to|=|is|use|stay|为|至少|至多|最大|最小|最多|最少|不超过|保持在|保持|改为|改成|调整为|更新为|变更为|设为)?\\s*(?<![a-zA-Z_])(-?\\d+(?:\\.\\d+)?)(?!\\s*-\\s*[a-z])\\s*(${NUM_UNITS_RE_SRC})?(?:\\s*(?:bytes?|rows?|日志|备份|字节|条|项))?\\s*[,.。!！，]?\\s*$`,
  'i',
);
const HISTORICAL_SCALAR_RE = /\b(?:previously|formerly|originally|initially|was|were|superseded|deprecated|retired)\b|原为|曾为|旧值(?:为)?/i;
const ACTIVE_STILL_RE = /\b(?:still|remains?)\b|仍|现行/i;
const PROGRESS_INDEX_RE = /^(?:phase|step|seq|round|stage|attempt|turn|v|第)\b/i;

function normalizeSubjectKey(raw) {
  return normalize(raw)
    .replace(/^(?:(?:must|shall|always)\s+)?(?:keep|set|use|enforce|maintain|require|the|a|an|至少|至多|保持|设置|将|把)\s+/g, '')
    .trim();
}

function makeScalarEntry(subject, valStr, rawUnit, { explicitKey = false, rangeOrExpr = false } = {}) {
  const subj = subject.toLowerCase();
  if (explicitKey && EN_STOPWORDS.has(subj)) return null;
  const num = Number(valStr);
  if (!Number.isFinite(num) && !rangeOrExpr) return null;
  const normU = rawUnit ? (UNIT_NORM.get(rawUnit.toLowerCase()) ?? rawUnit.toLowerCase()) : '';
  const entry = { subject: subj, family: unitFamily(normU).family, value: num, unit: normU };
  Object.defineProperties(entry, {
    explicitKey: { value: explicitKey },
    token: { value: rangeOrExpr ? `${subject}:range` : `${num}${normU}` },
    ...(rangeOrExpr ? { rangeOrExpr: { value: true } } : {}),
  });
  return entry;
}

/**
 * Extract all deterministic machine-grade scalar requirements from a sentence (`key=value`,
 * `--flag value`, backticked `` `key val` ``, or short single-subject scalar <= 90 chars).
 */
export function extractScalarRequirements(text) {
  const raw = String(text ?? '');
  if (raw.length > 512) return [];
  const clean = stripNumCommas(stripExplicitValueCorrection(stripListPrefix(stripSeqCitations(raw.trim()))));
  if (!clean) return [];

  const out = [];
  const histExempt = HISTORICAL_SCALAR_RE.test(clean) && !ACTIVE_STILL_RE.test(clean);

  for (const m of clean.matchAll(KEY_ASSIGN_GLOBAL_RE)) {
    const key = m[1] ?? m[2];
    const after = clean.slice(m.index + m[0].length, m.index + m[0].length + 24);
    const rangeOrExpr = RANGE_OR_ARITH_AFTER_RE.test(after);
    if (histExempt && !rangeOrExpr) continue;
    const entry = makeScalarEntry(key, m[3], m[4] ?? '', { explicitKey: true, rangeOrExpr });
    if (entry) out.push(entry);
  }
  for (const m of clean.matchAll(CLI_NUM_FLAG_GLOBAL_RE)) {
    const after = clean.slice(m.index + m[0].length, m.index + m[0].length + 24);
    const entry = makeScalarEntry(m[1], m[2], m[3] ?? '', { explicitKey: true, rangeOrExpr: RANGE_OR_ARITH_AFTER_RE.test(after) });
    if (entry) out.push(entry);
  }
  for (const m of clean.matchAll(BACKTICK_SPACE_SCALAR_RE)) {
    const entry = makeScalarEntry(m[1], m[2], m[3] ?? '', { explicitKey: true });
    if (entry) out.push(entry);
  }
  if (!histExempt) {
    for (const m of clean.matchAll(KEY_VERB_SCALAR_RE)) {
      const entry = makeScalarEntry(m[1], m[2], m[3] ?? '', { explicitKey: true });
      if (entry) out.push(entry);
    }
  }
  for (const m of clean.matchAll(RANGE_SPACE_BIND_RE)) {
    if (/^(?:from|between|of|by|in|at|to)$/i.test(m[1])) continue;
    const entry = makeScalarEntry(m[1], '0', '', { explicitKey: true, rangeOrExpr: true });
    if (entry) out.push(entry);
  }
  if (out.length > 0) return out;

  if (clean.length > 90 || histExempt) return [];
  const headClause = /[，,]\s*(?:替代|取代|而非|而不是|previously|replacing|instead\s+of)/i.test(clean)
    ? clean.split(/[，,]/)[0].trim()
    : clean;
  const facts = numericFacts(headClause);
  if (facts.length !== 1) return [];
  const sm = SINGLE_SUBJECT_SCALAR_RE.exec(headClause);
  if (!sm) return [];
  if (!sm[2] && ((!sm[4] && !/^(?:must|shall|always)\s+(?:use|keep|set)\b/i.test(sm[1].trim())) || /\.[a-z0-9]{1,6}$/i.test(sm[1].trim()))) return [];
  const subject = normalizeSubjectKey(sm[1]).replace(/\s*(?:改为|改成|调整为|更新为|变更为|保持在?|设为|至少|至多|必须为?)$/g, '').trim();
  if (!subject || PROGRESS_INDEX_RE.test(subject)) return [];
  const single = makeScalarEntry(subject, sm[3], sm[4] ?? '', { explicitKey: false });
  return single ? [single] : [];
}

export function scalarRequirement(text) {
  const list = extractScalarRequirements(text);
  return list.find((item) => !item.rangeOrExpr) ?? null;
}

function inferredSubjectUnit(subject) {
  if (/(?:milliseconds?|msec|_ms)$/i.test(subject)) return 'ms';
  if (/(?:seconds?|secs?|_s)$/i.test(subject)) return 's';
  if (/(?:minutes?|mins?|_min)$/i.test(subject)) return 'min';
  if (/(?:hours?|hrs?|_h)$/i.test(subject)) return 'h';
  if (/(?:bytes?|_b)$/i.test(subject)) return 'b';
  if (/(?:pct|percent|_pct)$/i.test(subject)) return '%';
  return '';
}

function scalarsMatchValue(a, b) {
  let ua = a.unit;
  let ub = b.unit;
  if (!ua && a.explicitKey) ua = inferredSubjectUnit(a.subject);
  if (!ub && b.explicitKey) ub = inferredSubjectUnit(b.subject);
  if (ua !== ub) {
    const qa = canonicalQuantity(String(a.value), ua);
    const qb = canonicalQuantity(String(b.value), ub);
    if (qa && qb && qa.family === qb.family) return canonicalValuesEqual(qa.baseValue, qb.baseValue);
    if (a.unit === '%' || b.unit === '%') return false;
    return false;
  }
  return canonicalValuesEqual(a.value, b.value);
}

/**
 * Compare explicit scalar requirements (`key=val`, `--flag val`, or short single-subject rule)
 * and detect numeric tampering or 100x decimal-vs-percent confusion (`0.2` vs `0.2%`).
 * Returns `{ verdict: 'match' | 'conflict' | 'none', percentUnitOnlyDiff?: boolean }`.
 */
export function scalarSubjectVerdict(activeSource, candidate) {
  const s = typeof activeSource === 'object' ? activeSource : scalarRequirement(activeSource);
  const c = typeof candidate === 'object' ? candidate : scalarRequirement(candidate);
  if (!s || !c) return { verdict: 'none' };
  const sSubj = s.subject;
  const cSubj = c.subject;
  const containsBounded = (a, b) => { const i = a.indexOf(b); return i >= 0 && (!/[a-z0-9_]$/.test(b) || i + b.length === a.length || !/[a-z0-9_]/.test(a[i + b.length])) && (!/^[a-z0-9_]/.test(b) || i === 0 || !/[a-z0-9_]/.test(a[i - 1])); };
  const sameSubject =
    sSubj === cSubj ||
    (!(s.explicitKey && c.explicitKey) && sSubj.length >= 3 && cSubj.length >= 3 && (containsBounded(sSubj, cSubj) || containsBounded(cSubj, sSubj)));
  if (!sameSubject) return { verdict: 'none' };
  if (c.rangeOrExpr || s.rangeOrExpr) return { verdict: 'conflict', percentUnitOnlyDiff: false };
  if (scalarsMatchValue(s, c)) return { verdict: 'match' };
  const percentUnitOnlyDiff =
    (s.unit === '%' || c.unit === '%') &&
    s.unit !== c.unit &&
    canonicalValuesEqual(s.value, c.value);
  return { verdict: 'conflict', percentUnitOnlyDiff };
}
