// Layer 0: pure lexical normalization, code-fence stripping, token coverage, and negative cue detection.
// Zero internal imports (leaf module of the audit kernel).

export const SEQ_CITATION_RE =
  /(?:[（(\[]\s*)?(?:\bin\s+)?\bseqs?\s*#?\s*\d+(?:\s*[-–,]\s*\d+)*(?:\s*[）)\]])?/gi;

export const EN_MODAL =
  /\b(?:must|should|need|ought|have|has|had|can|could|may|might|will|would|shall|do|does|did|let)\b/i;

export const CN_MODAL = /(?:必须|务必|应当|应该|需要|可以|能够|请|得|要)/;

export const EN_STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'when', 'while', 'with', 'without',
  'for', 'from', 'into', 'onto', 'upon', 'of', 'in', 'on', 'at', 'by', 'to', 'as', 'is',
  'are', 'was', 'were', 'be', 'been', 'being', 'it', 'its', 'this', 'that', 'these', 'those',
  'we', 'you', 'they', 'he', 'she', 'must', 'should', 'can', 'could', 'may', 'might', 'will',
  'would', 'shall', 'do', 'does', 'did', 'not', 'no', 'never', 'always', 'only',
]);

const NEGATION_CUES_RE =
  /(?:\b(?:must\s+not|mustn't|shall\s+not|do\s+not|don't|does\s+not|doesn't|did\s+not|didn't|cannot|can't|can\s+not|should\s+not|shouldn't|would\s+not|wouldn't|won't|will\s+not|may\s+not|never|forbid(?:s|den|ding)?|prohibit(?:s|ed|ing)?|disallow(?:s|ed|ing)?|ban(?:s|ned|ning)?|disable[ds]?|avoid(?:s|ed|ing)?|no)\b|严禁|禁止|不得|不能|不要(?!求)|切勿|不准|不许|不允许|不可(?!逆|或缺|避免|替代|恢复|分割|动摇)|(?<![分识区特个级类])别(?!的|人|处|致|名)|勿|禁用|关闭|停用)/giu;

const NEG_AND_MODAL_STRIP_RE =
  /(?:\b(?:must(?:\s+not)?|mustn't|shall(?:\s+not)?|do(?:\s+not)?|don't|should(?:\s+not)?|shouldn't|can(?:not|\s+not)?|can't|may(?:\s+not)?|will(?:\s+not)?|won't|would(?:\s+not)?|wouldn't|never|always|please|forbid(?:s|den)?|prohibit(?:s|ed)?|allow(?:ed|s|ing)?|enable[ds]?|no|not)\b|严禁|禁止|不得|不能|不要(?!求)|切勿|不准|不许|不允许|不可|(?<![分识区特个级类])别(?!的|人|处)|勿|必须|务必|应该|应当|需要|可以|允许|请|直接)/giu;

export function stripFencedCodeBlocks(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const out = [];
  let fenceChar = '';
  let fenceLen = 0;
  for (const line of lines) {
    const trimmed = line.replace(/^[ ]{0,3}/, '');
    if (fenceChar) {
      let closeLen = 0;
      while (closeLen < trimmed.length && trimmed[closeLen] === fenceChar) closeLen += 1;
      if (closeLen >= fenceLen && /^[ \t]*$/.test(trimmed.slice(closeLen))) {
        fenceChar = '';
        fenceLen = 0;
      }
      out.push('');
      continue;
    }
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const ch = trimmed[0];
      let openLen = 0;
      while (openLen < trimmed.length && trimmed[openLen] === ch) openLen += 1;
      if (ch === '~' || !trimmed.slice(openLen).includes('`')) {
        fenceChar = ch;
        fenceLen = openLen;
        out.push('');
        continue;
      }
    }
    out.push(line);
  }
  return out.join('\n');
}

export function stripCodeAndCommentBlocks(text) {
  return stripFencedCodeBlocks(text)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/^\s*\/\/[^\n]*$/gm, '');
}

export function replaceInlineBackticks(text, replacer = ' ') {
  return String(text ?? '').replace(/`+[^`\n]*`+/g, replacer);
}

export function stripSeqCitations(text) {
  return String(text ?? '').replace(SEQ_CITATION_RE, ' ').replace(/\s+/g, ' ').trim();
}

export function stripListPrefix(text) {
  return String(text ?? '').replace(/^\s*(?:[-*•+]|\d+[.)、]|\(\d+\))\s+/, '');
}

export function stripMarkdownEmphasis(text) {
  return String(text ?? '').replace(/\*\*|__/g, '');
}

export function stripOuterQuotes(text) {
  let s = String(text ?? '').trim();
  const pairs = [['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』']];
  for (const [open, close] of pairs) {
    if (s.startsWith(open) && s.endsWith(close) && s.length > open.length + close.length) {
      s = s.slice(open.length, s.length - close.length).trim();
    }
  }
  return s;
}

export function stripExplicitValueCorrection(text) {
  return String(text ?? '')
    .replace(/[（(]\s*(?:was|previously|formerly|old\s*:|原为|之前为|此前为|旧值(?:为)?)\s*[^)）]{1,40}[)）]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function candidateSeqCitations(text) {
  const seqs = [];
  const seen = new Set();
  for (const m of String(text ?? '').matchAll(/\bseqs?\s*#?\s*(\d+(?:\s*[-–,]\s*\d+)*)/gi)) {
    for (const part of m[1].split(',')) {
      const range = /(\d+)\s*[-–]\s*(\d+)/.exec(part);
      if (range) {
        const a = Number.parseInt(range[1], 10);
        const b = Number.parseInt(range[2], 10);
        if (Number.isSafeInteger(a) && Number.isSafeInteger(b) && b >= a && b - a <= 32) {
          for (let n = a; n <= b; n += 1) {
            if (!seen.has(n)) { seen.add(n); seqs.push(n); }
          }
        }
      } else {
        const n = Number.parseInt(part.trim(), 10);
        if (Number.isSafeInteger(n) && !seen.has(n)) { seen.add(n); seqs.push(n); }
      }
    }
  }
  return seqs;
}

export function normalize(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\*\*|__/g, '')
    .replace(/[`'"“”‘’「」『』()\[\]{},，。．.!！？;；、]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function proseOnly(text) {
  return normalize(replaceInlineBackticks(stripCodeAndCommentBlocks(text), ' '));
}

export function coverageTokens(text) {
  const norm = normalize(text);
  if (!norm) return [];
  const tokens = [];
  const seen = new Set();
  const push = (t) => {
    if (t && !seen.has(t)) {
      seen.add(t);
      tokens.push(t);
    }
  };
  for (const m of norm.matchAll(/[a-z0-9][a-z0-9_.=:/-]*|[\u4e00-\u9fff]+/g)) {
    const seg = m[0];
    if (/^[\u4e00-\u9fff]+$/.test(seg)) {
      if (seg.length === 1) {
        push(seg);
      } else {
        for (let i = 0; i < seg.length - 1; i += 1) push(seg.slice(i, i + 2));
      }
    } else if (!EN_STOPWORDS.has(seg) && (seg.length >= 2 || /\d/.test(seg))) {
      push(seg);
    }
  }
  return tokens;
}

export function coverageOf(source, target) {
  const srcTokens = coverageTokens(source);
  if (srcTokens.length === 0) return 1;
  const tgtSet = new Set(coverageTokens(target));
  let hits = 0;
  for (const tok of srcTokens) {
    if (tgtSet.has(tok)) hits += 1;
  }
  return hits / srcTokens.length;
}

export function negationsOf(text) {
  const clean = stripOuterQuotes(stripSeqCitations(String(text ?? '')));
  if (!clean) return [];
  const matches = clean.match(NEGATION_CUES_RE);
  return matches ? matches.map((s) => s.trim().toLowerCase()) : [];
}

export function ruleNegative(text) {
  const clean = stripOuterQuotes(stripSeqCitations(String(text ?? '')));
  if (!clean) return false;
  NEGATION_CUES_RE.lastIndex = 0;
  return NEGATION_CUES_RE.test(clean);
}

export function stripNegAndModal(text) {
  return normalize(String(text ?? '').replace(NEG_AND_MODAL_STRIP_RE, ' '));
}

export function isSingleLineCodeStatement(line) {
  const s = String(line ?? '').trim();
  if (!s || s.includes('\n')) return false;
  return /^(?:const|let|var|function|import|export|return|throw|class)\b/.test(s) && /[;{]$/.test(s);
}
