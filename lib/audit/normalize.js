// Layer 0: pure lexical normalization, masking, negation, and token coverage helpers.
// Zero internal imports (strict DAG root).

export const NON_NEGATIVE_AVOID_RE =
  /(?:\b(?:(?:in\s+order|so\s+as)\s+to\s+avoid|(?<!\b(?:is|are|was|were|be|been|being|required|need(?:s|ed)?|hav(?:e|ing)|has|had|ought|supposed|expected|asked|told|instructed|advised|reminded|meant|aim(?:s|ed|ing)?|try(?:ing)?|tr(?:ies|ied)|remember(?:s|ed|ing)?|forget(?:s|ting)?|forgot|ensure|sure|important|best|better|necessary|essential|critical|prefer(?:s|red)?|want(?:s|ed)?|wish(?:es|ed)?|decid(?:e|es|ed)|agre(?:e|es|ed)|promis(?:e|es|ed)|commit(?:s|ted)?|plan(?:s|ned)?|intended|bound|obliged|obligated|forced|compelled|designed|configured|continue(?:s|d)?|striv(?:e|es|ed|ing)|tend(?:s|ed)?|choos(?:e|es|ing)|chose|going|able|unable|fail(?:s|ed)?|refus(?:e|es|ed)|how|not)\s+)to\s+avoid)\b|(?:不可|不能|难以|难于|无法|无从|并非|不是|不必|不用|无需|不要|不得|别)避免|避免(?:不了|不得|不掉)|(?:为(?:了)?|以)(?:避免|杜绝))/g;
export const INEVITABILITY_MODAL_RE =
  /(?:(?:不可|不能|难以|难于|无法|无从)避免(?:地|的)?|避免(?:不了|不得|不掉)(?:的)?|不得不)/g;

export const CN_MODAL =
  /不允许|不应(?:当|该)?|不(?=修改|删除|运行|调用|安装|部署|上传|下载|发送|联网|覆盖|发布|写入|写库|重启|终止|降低|改)|必须|不要(?!求)|不能|不得|禁止|(?<![紫不严违封查解开弛门囚监幽软拘犯])(?<!不自)禁(?=[ \t]*[a-zA-Z0-9_]|(?![用忌区令闭锢制止城])[\u4e00-\u9fff`"'“‘「【(（])|记得|务必|只能|一定要|(?<![分区识个特级差类性鉴告离甄辨判派])别(?!的|人)|需要|请(?!勿)|注意|不可(?!逆(?:转)?|或缺|避免|变|见|达|靠|控|思议|分割|替代|动摇|预知|预计|预测|抗力|恢复|再生|估量|多得|胜数|名状|一世|开交|磨灭|置否|逾越)|无需|不准|不许|严禁|(?:切|请)?勿|(?<!为了?|以)杜绝|免于|(?<!不可|不能|难以|难于|无法|无从|并非|不是|不必|不用|无需|不要|不得|别|为了?|以)避免(?!不了|不得|不掉)|只有|仅当|如果|除非|每当|一旦/;
export const EN_MODAL =
  /\b(?:must|shall|never|always|only|ensure|remember|required(?:\s+to)?|forbid(?:s|den|ding)?|disallow(?:s|ed|ing)?|ban(?:s|ned|ning)?|prohibit(?:s|ed|ing)?(?:\s+from)?|ought\s+(?:not\s+)?to|avoid(?:s|ed|ing)?|should|shouldn't|mustn't|cannot|can't|won't|wouldn't|please|unless|if|whenever|when)\b|\b(?:may\s+not|do\s+not|don't|will\s+not|would\s+not|can\s+not|should\s+not)\b/i;
export const COMMAND =
  /^(?:you\s+)?(?:use|run|keep|retain|preserve|delete|remove|restart|deploy|copy|move|sync|transfer|output|format|enable|disable)\b|^(?:保留|删除|运行|使用|发布|重启|复制|输出|(?:取消|撤销|解除)?(?:禁用|停用|启用)|跑\s)/;
export const LABEL =
  /^(?:output(?:\s+format)?|format|port|timeout|retention|limit|输出格式|输出|端口|超时|保留时间|限制)\s*[:：]/;

export const NEGATION =
  /不允许|不应(?:当|该)?|不要(?!求)|不能|不得|不必|不用|禁止|(?<![紫不严违封查解开弛门囚监幽软拘犯])(?<!不自)禁(?=[ \t]*[a-zA-Z0-9_]|(?![用忌区令闭锢制止城])[\u4e00-\u9fff`"'“‘「【(（])|(?<![分区识个特级差类性鉴告离甄辨判派])别(?!的|人)|无需|不可(?!逆(?:转)?|或缺|避免|变|见|达|靠|控|思议|分割|替代|动摇|预知|预计|预测|抗力|恢复|再生|估量|多得|胜数|名状|一世|开交|磨灭|置否|逾越)|不准|不许|严禁|(?:切|请)?勿|(?<!为了?|以)杜绝|免于|(?:取消|撤销|解除)(?=(?:禁用|停用|关闭|阻断))|(?<!不可|不能|难以|难于|无法|无从|并非|不是|不必|不用|无需|不要|不得|别|为了?|以)避免(?!不了|不得|不掉)|没有|尚未|并未|未曾|不(?:实际|直接|擅自)|不(?![同仅但过论管断少足安便光止久妨料然如至禁]|自禁|得不|可(?:逆(?:转)?|或缺|避免|变|见|达|靠|控|思议|分割|替代|动摇|预知|预计|预测|抗力|恢复|再生|估量|多得|胜数|名状|一世|开交|磨灭|置否|逾越))(?=[\u4e00-\u9fff])|未(?=执行|运行|调用|修改|删除|写入|安装|重启|强停|改|降|提|kill|restart|append)|\b(?:must\s+not|mustn't|shall\s+not|may\s+not|ought\s+not\s+to|prohibited\s+from|do\s+not|don't|does\s+not|doesn't|did\s+not|didn't|is\s+not|isn't|are\s+not|aren't|was\s+not|wasn't|were\s+not|weren't|has\s+not|hasn't|have\s+not|haven't|had\s+not|hadn't|cannot|can't|can\s+not|should\s+not|shouldn't|won't|will\s+not|wouldn't|would\s+not|never|forbid(?:s|den|ding)?|disallow(?:s|ed|ing)?|ban(?:s|ned|ning)?|prohibit(?:s|ed|ing)?|avoid(?:s|ed|ing)?|without\s+(?:exposing|leaking|revealing|disclosing|modifying|altering|changing|deleting|removing|dropping|overwriting|restarting|running|executing|calling|sending|uploading|printing|logging|bypassing|ignoring|touching|breaking|skip(?:ping|s)?|omit(?:ting|s)?)|(?:stop|cease|quit|halt)(?=\s+\w+ing\b)|no(?!-op\b|-ops\b)|not)\b/g;

export const CJK_RUN = /[\u4e00-\u9fff\u3400-\u4dbf]{2,}/g;
export const CONDITIONAL_PREFIX_RE =
  /^(?:(?:说明|注意|另外|后续|以后|其实|因此|当前)[^,，。；;\n]{0,12}?)?(?:(only\s+)?(if|when|whenever|unless)\s+(.+?)|(只有当|只有|只要|仅当|如果|倘若|假如|除非|若|每当|一旦|当)(.+?))[,，]\s*(.+)$/i;
export const TEMPORAL_CONDITIONAL_PREFIX_RE =
  /^(?:(?:说明|注意|另外|后续|以后|其实|因此|当前)[^,，。；;\n]{0,12}?)?(?:(在)([^,，。；;\n]{2,80}?(?:完毕(?:之|以)?后|完成(?:之|以)?后|结束(?:之|以)?后|之后|以后|之前|以前|的时候|(?<![超实及暂随同定临长短])时))|(等到?)([^,，。；;\n]{2,80}?(?:完毕(?:之|以)?后|完成(?:之|以)?后|结束(?:之|以)?后|之后|以后|的时候|(?<![超实及暂随同定临长短])时|后)))[,，]\s*(.+)$/;
export const PAST_NARRATIVE_TIME_RE =
  /(?:昨天|前天|昨晚|刚才|刚刚|上次|上回|上周|上个月|去年|那天|那时|当时|此前|先前|曾经|当初|今天(?:早上|上午|中午|下午|晚上)|\d{4}\s*[-/年]\s*\d{1,2}(?:\s*[-/月]\s*\d{1,2})?)/;
export const CONDITIONAL_SUFFIX_RE =
  /^(?:>\s*)*(?:only\s+)?(.+?)\s+(?:only\s+)?(if|when|whenever|unless)\s+([^.,;!?\n]+)[.!?;]*$/i;

/**
 * Linear-time O(n) inline backtick span replacement (never spans newlines and
 * never backtracks catastrophically on long unclosed backtick runs).
 */
export function replaceInlineBackticks(text, replacer, { exactTickCount = false, maxInnerChars = Infinity } = {}) {
  const src = String(text ?? '');
  if (!src.includes('`')) return src;
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const nextTick = src.indexOf('`', i);
    if (nextTick < 0) {
      out += src.slice(i);
      break;
    }
    if (nextTick > i) {
      out += src.slice(i, nextTick);
      i = nextTick;
    }
    let openEnd = i;
    while (openEnd < n && src[openEnd] === '`') openEnd += 1;
    const tickCount = openEnd - i;
    const lineEndRaw = src.indexOf('\n', openEnd);
    const lineEnd = lineEndRaw < 0 ? n : lineEndRaw;
    const searchLimit = Number.isFinite(maxInnerChars)
      ? Math.min(lineEnd, openEnd + maxInnerChars + tickCount + 8)
      : lineEnd;

    let matchCloseStart = -1;
    let matchCloseEnd = -1;
    let scan = openEnd;
    while (scan < searchLimit) {
      const cand = src.indexOf('`', scan);
      if (cand < 0 || cand >= searchLimit) break;
      let candEnd = cand;
      while (candEnd < lineEnd && src[candEnd] === '`') candEnd += 1;
      const candLen = candEnd - cand;
      if (!exactTickCount) {
        if (!Number.isFinite(maxInnerChars) || cand - openEnd <= maxInnerChars) {
          matchCloseStart = cand;
          matchCloseEnd = candEnd;
          break;
        }
      } else if (candLen === tickCount && cand > openEnd && cand - openEnd <= maxInnerChars) {
        matchCloseStart = cand;
        matchCloseEnd = candEnd;
        break;
      }
      scan = candEnd;
    }

    if (matchCloseStart >= 0) {
      const full = src.slice(i, matchCloseEnd);
      const inner = src.slice(openEnd, matchCloseStart);
      out += replacer(full, inner, src.slice(i, openEnd));
      i = matchCloseEnd;
    } else {
      out += src.slice(i, openEnd);
      i = openEnd;
    }
  }
  return out;
}

export const CODE_SPLIT_MASK = (text, literals) => {
  const ticksMasked = replaceInlineBackticks(String(text ?? ''), (part) => {
    literals.push(part);
    return `\uE000${literals.length - 1}\uE001`;
  });
  return ticksMasked.replace(
    /(?:[a-z]:[/\\]|https?:\/\/)[^\s`，。；（）]*[^\s`，。；（）.!?]|(?<![\w.])\d+(?:[.,]\d+)+(?:[a-z%]+(?![\w])|(?![\w]|\.\d))|\b[a-z_]\w*(?:\.[a-z0-9_-]+)+\b/gi,
    (part) => {
      literals.push(part);
      return `\uE000${literals.length - 1}\uE001`;
    },
  );
};

export function unmask(text, literals) {
  return text.replace(/\uE000(\d+)\uE001/g, (_, idx) => literals[Number(idx)] ?? '');
}

// Affirmative reminders retain any negation on the action that follows them.
const AFFIRMATIVE_REMINDER_RE = /\b(?:do\s+not|don't|never)\s+forget(?:\s+to)?\b|(?:不要|别)忘(?:记|了)/gi;

export function proseOnly(text) {
  const unticked = replaceInlineBackticks(String(text ?? '').replace(AFFIRMATIVE_REMINDER_RE, ' '), (_value, inner) =>
    /^(?:do\s+not\s+|must\s+|shall\s+|may\s+not\s+|ought\s+|never\s+|always\s+|不要(?!求)|必须|不能)/i.test(inner)
      ? inner
      : ' ',
  );
  return unticked.replace(/--[a-z][\w-]*|\bnot\s+null\b/gi, ' ');
}

const normalizeCache = new Map();

export function normalize(text) {
  const raw = String(text ?? '');
  if (raw.length <= 512) {
    const cached = normalizeCache.get(raw);
    if (cached !== undefined) return cached;
  }
  const out = raw
    .replace(AFFIRMATIVE_REMINDER_RE, ' ')
    .replace(/\\([_*])/g, '$1')
    .normalize('NFC')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  if (raw.length <= 512) {
    if (normalizeCache.size >= 4096) normalizeCache.clear();
    normalizeCache.set(raw, out);
  }
  return out;
}

export function negationsOf(line) {
  const text = proseOnly(line).toLowerCase().replace(NON_NEGATIVE_AVOID_RE, ' ');
  return [...new Set([...text.matchAll(NEGATION)].map((m) => m[0]))];
}

export const DOUBLE_NEGATION_RE =
  /(?:不要|不能|不得|不可(?!逆(?:转)?|或缺|避免|变|见|达|靠|控|思议|分割|替代|动摇|预知|预计|预测|抗力|恢复|再生|估量|多得|胜数|名状|一世|开交|磨灭|置否|逾越)|切勿|严禁|(?<![分区识个特级差类性鉴告离甄辨判派])别)\s*(?:不(?![同仅但过论管断少足安便光止久妨料然如至])|没(?:有)?|未)|不得不|\b(?:do\s+not|don't|must\s+not|shall\s+not|may\s+not|ought\s+not\s+to|never|cannot|can't)\s+(?:avoid\s+\w+ing\b|not\b|fail\s+to\b)/i;

const DOUBLE_NEGATION_GLOBAL_RE = new RegExp(DOUBLE_NEGATION_RE.source, 'gi');

export const UNIT_SUFFIX_OPT_RE =
  '(?:\\s*(?:ms|s|sec|seconds?|months?|m|min|minutes?|h|hours?|d|days?|weeks?|years?|yrs?|gb|gib|mb|mib|kb|kib|tb|tib|bytes?|b|g|%|毫秒|秒|分钟?|小时|天|个月|周|星期|年|字节|个|次|条))?';
export const EXPLICIT_PAREN_DISAVOWAL_RE = new RegExp(
  `[（(]\\s*(?:(?:不是|并非|而非|而不是|非|不再用|不是之前的|不是原先的|不是旧的|\\b(?:not|instead\\s+of|rather\\s+than)\\b)\\s*-?\\d+(?:\\.\\d+)?${UNIT_SUFFIX_OPT_RE}|(?:was|previously|formerly|originally|原(?:为|是)?|旧(?:值)?(?:为)?)\\s*-?\\d+(?:\\.\\d+)?${UNIT_SUFFIX_OPT_RE}\\s*[,，;]\\s*(?:replaced\\s+by|updated\\s+to|changed\\s+to|superseded\\s+by|now|(?:已|现)?(?:改为|改成|替换为|替代为))\\s*-?\\d+(?:\\.\\d+)?${UNIT_SUFFIX_OPT_RE})\\s*[)）]`,
  'gi',
);
export const EXPLICIT_INLINE_DISAVOWAL_RE = new RegExp(
  `(?:[，,;；]\\s*(?:不是|并非|而非|而不是|不再用|不是之前的|不是原先的|不是旧的|\\bnot\\b)|(?:而非|而不是)|(?:,\\s*|\\s+)(?:instead\\s+of|rather\\s+than)\\b)\\s*-?\\d+(?:\\.\\d+)?${UNIT_SUFFIX_OPT_RE}(?=$|[\\s，,。；;！!？?)）])`,
  'gi',
);

export function stripExplicitValueCorrection(text) {
  const raw = String(text ?? '');
  if (!raw) return raw;
  const stripped = raw
    .replace(EXPLICIT_PAREN_DISAVOWAL_RE, ' ')
    .replace(EXPLICIT_INLINE_DISAVOWAL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped || raw.trim();
}

export const QUOTE_REVOCATION_PREFIX_RE =
  /(?:取消|撤销|废除|解除|终止|停止|放弃|免除|放开|松绑|打破|突破|不再|不(?:需要|必|用)?再|别再|不要再|不能再|不得再|禁止再|无需再)[^。！？;；\n「『]{0,12}$/i;
export const OUTER_PROHIBIT_BEFORE_REVOCATION_RE =
  /(?:不允许|不应(?:当|该)?|不要(?!求)|不能|不得|不可(?!逆(?:转)?|或缺|避免|变|见|达|靠|控|思议|分割|替代|动摇|预知|预计|预测|抗力|恢复|再生|估量|多得|胜数|名状|一世|开交|磨灭|置否|逾越)|禁止|严禁|切勿|勿|(?<![分区识个特级差类性鉴告离甄辨判派])别(?!的|人))\s*(?:取消|撤销|废除|解除|终止|停止|放弃|免除|放开|松绑)/;
export const QUOTE_RESTRICTION_HEAD_RE = /^(?:的)?(?:限制|约束|禁令|门禁|封锁)/;

export function ruleNegative(line) {
  const text = proseOnly(stripExplicitValueCorrection(line)).toLowerCase();
  const scrubbed = text
    .replace(DOUBLE_NEGATION_GLOBAL_RE, ' ')
    .replace(/(?:取消|撤销|解除)(?:禁止|严禁|不许|不得)/g, ' ');
  if (/[「『][^」』]{1,80}[」』]/.test(scrubbed) && !OUTER_PROHIBIT_BEFORE_REVOCATION_RE.test(scrubbed)) {
    const quoteMatch = /[「『]([^」』]{1,80})[」』]/.exec(scrubbed);
    if (quoteMatch) {
      const beforeQuote = scrubbed.slice(0, quoteMatch.index).trimEnd();
      const afterQuote = scrubbed.slice(quoteMatch.index + quoteMatch[0].length);
      if (QUOTE_REVOCATION_PREFIX_RE.test(beforeQuote)) {
        const innerNeg = ruleNegative(quoteMatch[1]);
        const isRestrictionLift = /放开|松绑|打破/.test(beforeQuote) || QUOTE_RESTRICTION_HEAD_RE.test(afterQuote);
        if (innerNeg || isRestrictionLift) {
          const remainder = `${beforeQuote.replace(QUOTE_REVOCATION_PREFIX_RE, ' ')} ${afterQuote}`.trim();
          return remainder ? negationsOf(remainder).length > 0 : false;
        }
        return true;
      }
    }
  }
  return negationsOf(scrubbed).length > 0;
}

export function tokens(text) {
  return normalize(text)
    .split(/[\s,.;:!?()[\]{}"'`/\\|<>+=*&^%$#@~…，。、；：！？（）【】《》「」『』“”]+/)
    .filter((token) => token.length > 0);
}

const coverageTokenCache = new Map();
export const ASCII_TOKEN_RE = /^[a-zA-Z0-9_]+$/;
export const ASCII_WORD_RUN_RE = /[a-zA-Z0-9_]+/g;
export const asciiWordCache = new Map();

/**
 * Tokenize for constraint coverage checks: keep `tokens()` intact for
 * descriptor matching while splitting unpunctuated CJK runs (>= 3 chars)
 * into overlapping 2-char bigrams.
 */
export function coverageTokens(text) {
  const key = String(text ?? '');
  const cached = coverageTokenCache.get(key);
  if (cached) return cached;
  const base = tokens(key);
  const out = [];
  for (const token of base) {
    let last = 0;
    let expanded = false;
    for (const match of token.matchAll(CJK_RUN)) {
      const run = match[0];
      if (run.length < 3 && run.length === token.length) continue;
      expanded = true;
      if (match.index > last) out.push(token.slice(last, match.index));
      if (run.length < 3) {
        out.push(run);
      } else {
        for (let i = 0; i < run.length - 1; i += 1) {
          out.push(run.slice(i, i + 2));
        }
      }
      last = match.index + run.length;
    }
    if (!expanded) out.push(token);
    else if (last < token.length) out.push(token.slice(last));
  }
  if (coverageTokenCache.size >= 4096) coverageTokenCache.clear();
  const frozen = Object.freeze(out);
  coverageTokenCache.set(key, frozen);
  return frozen;
}

export const CJK_BIGRAM_RE = /^[\u4e00-\u9fff\u3400-\u4dbf]{2}$/;
const cjkBigramCache = new Map();
const coverageMemo = new Map();
const MAX_COVERAGE_CACHE_CHARS = 65536;

export function asciiWordsOf(text) {
  const cacheable = text.length <= MAX_COVERAGE_CACHE_CHARS;
  let words = cacheable ? asciiWordCache.get(text) : null;
  if (!words) {
    const matches = text.match(ASCII_WORD_RUN_RE);
    words = matches ? new Set(matches.map((w) => w.toLowerCase())) : new Set();
    if (cacheable) {
      if (asciiWordCache.size >= 2048) asciiWordCache.delete(asciiWordCache.keys().next().value);
      asciiWordCache.set(text, words);
    }
  }
  return words;
}

export function cjkBigramsOf(text) {
  const cacheable = text.length <= MAX_COVERAGE_CACHE_CHARS;
  let bigrams = cacheable ? cjkBigramCache.get(text) : null;
  if (!bigrams) {
    bigrams = new Set();
    for (const m of text.matchAll(CJK_RUN)) {
      const run = m[0];
      for (let i = 0; i < run.length - 1; i += 1) {
        bigrams.add(run.slice(i, i + 2));
      }
    }
    if (cacheable) {
      if (cjkBigramCache.size >= 2048) cjkBigramCache.delete(cjkBigramCache.keys().next().value);
      cjkBigramCache.set(text, bigrams);
    }
  }
  return bigrams;
}

export function coverageOf(line, summaryNormalized) {
  const lineKey = String(line ?? '');
  const haystack = String(summaryNormalized ?? '');
  const memoizable = lineKey.length <= 2048 && haystack.length <= MAX_COVERAGE_CACHE_CHARS;
  let innerMemo;
  if (memoizable) {
    innerMemo = coverageMemo.get(haystack);
    if (innerMemo) {
      const hitScore = innerMemo.get(lineKey);
      if (hitScore !== undefined) return hitScore;
    }
  }
  const parts = coverageTokens(lineKey);
  if (parts.length === 0) return 1;
  const seen = new Map();
  let asciiWords = null;
  let cjkBigrams = null;
  let hit = 0;
  for (const token of parts) {
    let matched = seen.get(token);
    if (matched === undefined) {
      if (ASCII_TOKEN_RE.test(token)) {
        asciiWords ??= asciiWordsOf(haystack);
        matched = asciiWords.has(token.toLowerCase());
      } else if (CJK_BIGRAM_RE.test(token) && haystack.length <= MAX_COVERAGE_CACHE_CHARS) {
        cjkBigrams ??= cjkBigramsOf(haystack);
        matched = cjkBigrams.has(token);
      } else {
        const startDigit = token.charCodeAt(0) >= 48 && token.charCodeAt(0) <= 57;
        const endDigit = token.charCodeAt(token.length - 1) >= 48 && token.charCodeAt(token.length - 1) <= 57;
        if (!startDigit && !endDigit) {
          matched = haystack.includes(token);
        } else {
          matched = false;
          let pos = haystack.indexOf(token);
          while (pos !== -1) {
            const prev = pos > 0 ? haystack.charCodeAt(pos - 1) : 0;
            const next = pos + token.length < haystack.length ? haystack.charCodeAt(pos + token.length) : 0;
            if ((!startDigit || prev < 48 || prev > 57) && (!endDigit || next < 48 || next > 57)) {
              matched = true;
              break;
            }
            pos = haystack.indexOf(token, pos + 1);
          }
        }
      }
      seen.set(token, matched);
    }
    if (matched) hit += 1;
  }
  const score = hit / parts.length;
  if (memoizable) {
    if (!innerMemo) {
      if (coverageMemo.size >= 512) coverageMemo.delete(coverageMemo.keys().next().value);
      innerMemo = new Map();
      coverageMemo.set(haystack, innerMemo);
    }
    if (innerMemo.size >= 2048) innerMemo.delete(innerMemo.keys().next().value);
    innerMemo.set(lineKey, score);
  }
  return score;
}

export const SEQ_CITATION_RE =
  /(?:\[\s*seqs?\s+\d+(?:\s*[-–,]\s*\d+)*\s*\]|[（(]\s*seqs?\s+\d+(?:\s*[-–,]\s*\d+)*\s*[)）]|\bseqs?\s*#?\s*\d+(?:\s*[-–,]\s*\d+)*\b|\bseqs?\s*[=:]\s*\d+\b|\bphase\s*#?\d+\b|>\s*user source\s*\(seq\s+\d+\),\s*verbatim:)/gi;

export const stripSeqCitations = (text) => String(text ?? '').replace(SEQ_CITATION_RE, ' ');

export const LEADING_COLON_INDEX_RE =
  /^\s*(?:L)?\d{1,5}\s*[:：]\s+(?!\d+(?:\.\d+)?(?=$|[\s,，。；;！!？?)）]))/;
export const LINE_COLON_INDEX_TOKEN_RE =
  /(?:^|\n)\s*(?:L)?\d{1,5}\s*[:：](?=\s+(?!\d+(?:\.\d+)?(?=$|[\s,，。；;！!？?)）])))/g;

export function stripListPrefix(text) {
  let out = String(text ?? '');
  for (let pass = 0; pass < 2; pass += 1) {
    const next = out
      .replace(/^\s*(?:[-*•+]|\d+[.)])\s+/, '')
      .replace(LEADING_COLON_INDEX_RE, '')
      .trim();
    if (next === out.trim()) {
      out = next;
      break;
    }
    out = next;
  }
  return out.trim();
}

export function stripMarkdownEmphasis(text, replacement = '') {
  return String(text ?? '').replace(/\*\*|__/g, replacement);
}

export const OUTER_QUOTE_PAIRS = [
  ['「', '」'],
  ['『', '』'],
  ['“', '”'],
  ['"', '"'],
  ["'", "'"],
];

export function stripOuterQuotes(text) {
  let out = String(text ?? '').trim();
  for (let pass = 0; pass < 3; pass += 1) {
    const core = out.replace(/[。.!！;；]+$/, '').trim();
    let stripped = false;
    for (const [open, close] of OUTER_QUOTE_PAIRS) {
      if (core.startsWith(open) && core.endsWith(close) && core.length > open.length + close.length) {
        const inner = core.slice(open.length, core.length - close.length).trim();
        // Do not unwrap when multiple quoted items share one line (e.g. 「cond」「rule2」).
        if (!inner.includes(close)) {
          out = inner;
          stripped = true;
          break;
        }
      }
      if (
        (open === '「' || open === '『' || open === '“') &&
        core.startsWith(open) &&
        !core.includes(close) &&
        core.length > open.length
      ) {
        out = core.slice(open.length).trim();
        stripped = true;
        break;
      }
    }
    if (!stripped) break;
  }
  return out;
}

export function stripInlineMarkdownFormatting(text) {
  return replaceInlineBackticks(
    String(text ?? ''),
    (_full, inner) => ` ${inner} `,
    { exactTickCount: true, maxInnerChars: 256 },
  ).replace(/(?<![a-z0-9_])(\*\*|__)([^\n]{1,160}?)\1(?![a-z0-9_])/gi, (full, marker, inner) =>
    /^\s|\s$/.test(inner) || inner.includes(marker) ? full : ` ${inner} `,
  );
}

export function stripFencedCodeBlocks(text) {
  const value = String(text ?? '');
  if (!/```|~~~/.test(value)) return value;
  const lines = value.split(/\r?\n/);
  const out = [];
  let fence = null;
  for (const line of lines) {
    if (!fence) {
      const open = /^\s*(`{3,}|~{3,})/.exec(line);
      if (open) {
        const char = open[1][0];
        const len = open[1].length;
        const rest = line.slice(open.index + open[0].length);
        // Keep single-line inline triple-backtick spans intact.
        if (char === '`' && rest.includes('`'.repeat(len))) {
          out.push(line);
          continue;
        }
        fence = { char, len };
        continue;
      }
      out.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (trimmed.length >= fence.len && trimmed === fence.char.repeat(trimmed.length)) {
      fence = null;
    }
  }
  return out.join('\n');
}

const NATURAL_DIRECTIVE_LEAD_RE =
  /^(?:[-*•+]|\d+[.)]|>|#{1,6}\s|(?:never|do\s+not|don't|must|shall|always|please|keep|retain|run|use|不要|严禁|禁止|必须|务必|请|保留|运行)\b)/i;
const PYTHON_IF_HEADER_RE =
  /^\s*(?:if|elif|while)\s+(?:[A-Za-z_][\w.]*\s*\([^)]*\)|[A-Za-z_][\w.[\]]*)\s*(?:==|!=|<=|>=|<|>|\bis(?:\s+not)?\b|\bin\b|\bnot\s+in\b).+:\s*$/;
const PYTHON_TERNARY_ASSIGN_RE =
  /^\s*(?:self\.|this\.)?[A-Za-z_][\w.]*\s*=\s*.+\s+\bif\b\s+.+\s+\belse\b\s+.+$/;
const MEMBER_ASSIGN_RE =
  /^\s*(?:self|this)\.[A-Za-z_][\w.]*\s*(?:[+\-*/%&|^]?=)\s*\S+/;
const CODE_DECL_SIGNATURE_RE =
  /^\s*(?:export\s+(?:default\s+|async\s+)?)?(?:(?:const|let|var)\s+(?:[A-Za-z_$][\w$]*|\{[^}]*\}|\[[^\]]*\])\s*=|(?:async\s+)?function(?:\s*\*|\s+[A-Za-z_$][\w$]*)?\s*\(|(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(|class\s+[A-Za-z_$][\w$]*(?:\s+extends\s+[\w$.]+|\s*\([^)]*\))?\s*[{:])/;
const STANDALONE_EXCEPTION_LINE_RE =
  /^\s*[A-Za-z_][\w.]*(?:Error|Exception|Warning|Interrupt|Exit)(?::\s+.+|\s*)$/;
const JS_IF_HEAD_RE = /^(?:else\s+)?if\s*\(/;
const JS_IF_TAIL_ACTION_RE =
  /^(?:return(?:\s+[^;\n]+)?|continue|break|throw(?:\s+[^;\n]+)?|[A-Za-z_$][\w$.]*\s*(?:\([^;\n]*\)|[+\-*/%&|^]?=[^;\n]+|\+\+|--))\s*;?$/;
const JS_IF_CODE_COND_RE =
  /(?:===|!==|&&|\|\||>=|<=|\.(?:includes|some|every|has|test|match|startsWith|endsWith|indexOf|find)\s*\()/;

function isJsSingleLineControlStatement(line) {
  const s = String(line ?? '').trim();
  const head = JS_IF_HEAD_RE.exec(s);
  if (!head) return false;
  const openIdx = head[0].length - 1;
  let depth = 0;
  let quote = null;
  let escaped = false;
  let closeIdx = -1;
  for (let i = openIdx; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\' && quote !== '`') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx < 0) return false;
  const cond = s.slice(openIdx + 1, closeIdx);
  const after = s.slice(closeIdx + 1).trim();
  if (JS_IF_TAIL_ACTION_RE.test(after)) return true;
  if ((after === '' || after === '{') && JS_IF_CODE_COND_RE.test(cond)) return true;
  return false;
}

const JS_BOOL_EXPR_CODE_LINE_RE =
  /^\s*(?:[!?~]*\s*(?:Number|Array|Object|String|Math|Buffer|JSON|Promise|Set|Map|RegExp|Error|Date|process|console)\.[A-Za-z_$][\w$]*\s*\([^)]*\)|(?:[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$.]*|[A-Za-z_$][\w$]*\s*\([^)]*\)))\s*(?:&&|\|\||===|!==|>=|<=|>|<|\?)\s*.+$/;
const JS_LOGICAL_CHAIN_RE =
  /^\s*[!?~]*[A-Za-z_$][\w$.]*\s*(?:&&|\|\|)\s*.+(?:&&|\|\||===|!==|<|>|\()/;
const CODE_LINE_GUTTER_RE = /^\s*(?:L)?\d{1,6}\s*[:|]\s?(.*)$/;

function unwrapLineNumberGutter(line) {
  const raw = String(line ?? '');
  const m = CODE_LINE_GUTTER_RE.exec(raw);
  return m ? { hasGutter: true, body: m[1] } : { hasGutter: false, body: raw };
}

export function isSingleLineCodeStatement(line) {
  const { hasGutter, body } = unwrapLineNumberGutter(line);
  const unescaped = body.replace(/\\([_*])/g, '$1').trim();
  if (!unescaped) return false;
  if (NATURAL_DIRECTIVE_LEAD_RE.test(unescaped)) return false;
  if (
    hasGutter &&
    /^\s*(?:[?:]\s+\S.*|[A-Za-z_$][\w$]*\s*:\s*[^,\n]+,)\s*$/.test(body)
  ) {
    return true;
  }
  return (
    PYTHON_IF_HEADER_RE.test(unescaped) ||
    PYTHON_TERNARY_ASSIGN_RE.test(unescaped) ||
    MEMBER_ASSIGN_RE.test(unescaped) ||
    CODE_DECL_SIGNATURE_RE.test(unescaped) ||
    STANDALONE_EXCEPTION_LINE_RE.test(unescaped) ||
    isJsSingleLineControlStatement(unescaped) ||
    JS_BOOL_EXPR_CODE_LINE_RE.test(unescaped) ||
    JS_LOGICAL_CHAIN_RE.test(unescaped) ||
    /^\s*(?:await\s+)?[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+(?:\s*\([^;\n]*\))\s*;\s*$/.test(unescaped)
  );
}

const TRACEBACK_HEADER_RE = /^\s*Traceback\s*\(most recent call last\):\s*$/;
const PY_FRAME_RE = /^\s*File\s+["'][^"']+["'],\s*line\s+\d+(?:,\s*in\s+\S+)?/;
const PY_TRACE_NOTE_RE =
  /^\s*(?:During handling of the above exception, another exception occurred:|The above exception was the direct cause of the following exception:)\s*$/;
const PY_CARET_RE = /^\s*[~^]+(?:\s*[~^]+)*\s*$/;
const JS_STACK_FRAME_RE =
  /^\s*at\s+(?:async\s+)?(?:[\w$.<>[\]]+\s+\([^)]+:\d+(?::\d+)?\)|(?:file:\/\/|\/|[A-Za-z]:[\\/])[^:\s]+:\d+(?::\d+)?|\S+:\d+:\d+)\s*$/;
const STACK_MORE_RE = /^\s*(?:Caused by:\s+.+|\.\.\.\s+\d+\s+more)\s*$/;
const LINE_COMMENT_RE = /^\s*\/\/(?:\s|$|[-=*#/])/;
const STRUCTURED_LOG_BRACKET_RE =
  /^\s*(?:\[[^\]]{1,80}\]\s+(?:PASS|FAIL|FAILED|OK|SKIP|SKIPPED|PENDING|INFO|WARN|WARNING|ERROR|DEBUG|TRACE)\b|(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s+\[?(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|PASS|FAIL|OK)\]?(?:\s|$))/i;
const STRUCTURED_LOG_STATUS_LEAD_RE = /^\s*(?:PASS|FAIL|FAILED|OK|SKIP)\s+\S/i;
const STRUCTURED_LOG_KV_RE = /\b[a-z_][a-z0-9_.-]*=[^\s,;]+/gi;

function isStructuredLogLine(line) {
  if (STRUCTURED_LOG_BRACKET_RE.test(line)) return true;
  if (!STRUCTURED_LOG_STATUS_LEAD_RE.test(line)) return false;
  let count = 0;
  STRUCTURED_LOG_KV_RE.lastIndex = 0;
  while (STRUCTURED_LOG_KV_RE.exec(line) !== null) {
    count += 1;
    if (count >= 2) return true;
  }
  return false;
}

const JSON_KV_LINE_RE = /^\s*"(?:[^"\\]|\\.)[^"\\]*(?:\\.[^"\\]*)*"\s*:\s*(?:["\[{\-0-9tfn]|$)/;
const JSON_INDENTED_KV_LINE_RE = /^(?:\s{2,}|\t)"(?:[^"\\]|\\.)[^"\\]*(?:\\.[^"\\]*)*"\s*:\s*(?:["\[{\-0-9tfn]|$)/;
const JSON_STRUCT_ONLY_RE = /^\s*(?:\{|\}|\[|\]|[}\]],?)\s*$/;
const JSON_ARRAY_ITEM_RE = /^\s+(?:"[^"\\]*(?:\\.[^"\\]*)*"|-?\d+(?:\.\d+)?|true|false|null)\s*,?\s*$/;

function findBlockCommentOpen(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length - 1; i += 1) {
    const ch = line[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\' && quote !== '`') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') {
      return -1;
    }
    if (ch === '/' && line[i + 1] === '*') {
      const prev = i > 0 ? line[i - 1] : '';
      const next = i + 2 < line.length ? line[i + 2] : '';
      if (
        (i === 0 || /[\s;{(,=!]/.test(prev)) &&
        next !== '/'
      ) {
        return i;
      }
    }
  }
  return -1;
}

function scanCodeBracketDelta(line) {
  let delta = 0;
  let opened = 0;
  let closed = 0;
  let quote = null;
  let escaped = false;
  let inRegex = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (inRegex) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '/') inRegex = false;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') {
      delta += 1;
      opened += 1;
    } else if (ch === '}' || ch === ']' || ch === ')') {
      delta -= 1;
      closed += 1;
    }
  }
  return { delta, opened, closed };
}

function isStrongCodeLine(rawLine, hasGutter = false) {
  const s = String(rawLine ?? '').replace(/\\([_*])/g, '$1').trim();
  if (!s) return false;
  if (NATURAL_DIRECTIVE_LEAD_RE.test(s)) return false;
  if (/^\s*(?:import\s+(?:\*|\{|type\b|[A-Za-z_$][\w$]*(?:\s*,|\s+from\b)|['"])|from\s+['".A-Za-z_][\w.]*\s+import\b)/.test(s)) {
    return true;
  }
  if (/^\s*export\s+(?:default\b|async\b|function\b|class\b|const\b|let\b|var\b|\{|\*)/.test(s)) {
    return true;
  }
  if (
    CODE_DECL_SIGNATURE_RE.test(s) ||
    PYTHON_IF_HEADER_RE.test(s) ||
    PYTHON_TERNARY_ASSIGN_RE.test(s) ||
    MEMBER_ASSIGN_RE.test(s) ||
    isJsSingleLineControlStatement(s) ||
    JS_BOOL_EXPR_CODE_LINE_RE.test(s) ||
    JS_LOGICAL_CHAIN_RE.test(s)
  ) {
    return true;
  }
  if (/^\s*(?:if|elif|else\s+if|while|for(?:\s+await)?|switch|catch)\s*\(.*\)\s*\{\s*$/.test(s)) return true;
  if (/^\s*(?:if|elif|while|for)\b.+:\s*$/.test(s) && !/^if\s+[^:=]+:\s*$/i.test(s)) return true;
  if (/^\s*\}\s*(?:else(?:\s+if\b.*)?|catch\b.*|finally\b)\s*\{?\s*$/.test(s)) return true;
  if (/^\s*(?:try|else|finally)\s*[{:]\s*$/.test(s)) return true;
  if (/^\s*[A-Za-z_$][\w$.]*\s*(?:\+\+|--|\?\?=|\|\|=|&&=|[+\-*/]=)\s*/.test(s)) return true;
  if (/^\s*(?:const|let|var|return|throw|yield|await)\b/.test(s) && /[{}\[\]();=>?:]/.test(s)) return true;
  if (/^\s*(?:await\s+)?[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+(?:\s*\([^;\n]*\))\s*;\s*$/.test(s)) return true;
  if (/=>\s*\{\s*$/.test(s)) return true;
  if (/^\s*(?:case\s+[^:]+:|default\s*:)\s*$/.test(s)) return true;
  if (/^\s*(?:\{|\}|\]|\)|\}\s*;|\)\s*;|\]\s*;|[}\])]+,\s*|\}\)?\s*,\s*)$/.test(s)) return true;
  if (
    hasGutter &&
    (/^\s*(?:[?:]\s+\S.*|[A-Za-z_$][\w$]*\s*:\s*[^,\n]+,)\s*$/.test(rawLine) ||
      /^\s*(?:await\s+)?[A-Za-z_$][\w$]*\s*\([^;\n]*\)\s*;\s*$/.test(s) ||
      /^\s*[A-Za-z_$][\w$.]*\s*(?:[+\-*/%&|^]?=)\s*(?:true|false|null|undefined|-?\d+(?:\.\d+)?|['"`][^'"`\n]*['"`]|[A-Za-z_$][\w$.]*(?:\([^;\n]*\))?)\s*;\s*$/.test(
        rawLine,
      ) ||
      /^\s*(?:else\s+)?if\s*\([^;\n]*$/.test(s))
  ) {
    return true;
  }
  return false;
}

function isContinuationCodeLine(rawLine, openDepth, inGutterRun = false) {
  const s = String(rawLine ?? '').replace(/\\([_*])/g, '$1').trim();
  if (!s) return false;
  if (openDepth > 0) {
    // Indented block elements, properties, array items, args, or braced bodies inside unclosed code.
    if (/^\s+/.test(rawLine)) return true;
    if (/^(?:['"`.\]},);]|\.\.\.|[A-Za-z_$][\w$]*\s*:)/.test(s)) return true;
    if (/[{}\[\]();=>\\]$/.test(s)) return true;
    return isStrongCodeLine(rawLine, inGutterRun);
  }
  if (isStrongCodeLine(rawLine, inGutterRun)) return true;
  // Trailing semicolons/dots/chained calls or ternary branches when indented
  if (/^\s+(?:\.[A-Za-z_$]|['"`].*['"`]\s*[,+;]?|[?:]\s+\S|[A-Za-z_$][\w$.]*\([^)]*\)\s*;?)\s*$/.test(rawLine)) {
    return true;
  }
  if (
    inGutterRun &&
    !NATURAL_DIRECTIVE_LEAD_RE.test(s) &&
    (/^\s+(?:['"`.\]},);?:]|[A-Za-z_$][\w$]*[,;)\]]|[A-Za-z_$][\w$]*\s*:\s*[^,\n]+,?$|\S.*['"`];?\s*$|\S.*(?:&&|\|\|)\s*)/.test(rawLine) ||
      /^[A-Za-z0-9_./-]*['"`];\s*$/.test(s))
  ) {
    return true;
  }
  return false;
}

function hasNearbyGutterLine(rawLines, idx) {
  const lo = Math.max(0, idx - 5);
  const hi = Math.min(rawLines.length - 1, idx + 5);
  for (let j = lo; j <= hi; j += 1) {
    if (j === idx) continue;
    const raw = typeof rawLines[j] === 'string' ? rawLines[j] : rawLines[j]?.raw ?? '';
    if (CODE_LINE_GUTTER_RE.test(raw)) return true;
  }
  return false;
}

function isJsonBlockCandidateLine(body) {
  return JSON_KV_LINE_RE.test(body) || JSON_STRUCT_ONLY_RE.test(body) || JSON_ARRAY_ITEM_RE.test(body);
}

function markStructuredLogsAndJsonBlocks(entries) {
  const n = entries.length;
  const drop = new Uint8Array(n);

  // Phase B1: Strip contiguous structured test / diagnostic log runs (>= 3 matches).
  let i = 0;
  while (i < n) {
    if (!isStructuredLogLine(entries[i].body)) {
      i += 1;
      continue;
    }
    let end = i;
    let matches = 0;
    let gap = 0;
    for (let j = i; j < n; j += 1) {
      const t = entries[j].body.trim();
      if (!t) {
        gap += 1;
        if (gap > 1) break;
        continue;
      }
      if (isStructuredLogLine(entries[j].body)) {
        matches += 1;
        end = j;
        gap = 0;
      } else {
        break;
      }
    }
    if (matches >= 3) {
      for (let k = i; k <= end; k += 1) drop[k] = 1;
      i = end + 1;
    } else {
      i += 1;
    }
  }

  // Phase B2a: Strip explicit brace/bracket-opened multi-line JSON objects/arrays (>= 3 non-empty lines).
  i = 0;
  while (i < n) {
    if (drop[i]) {
      i += 1;
      continue;
    }
    const startTrim = entries[i].body.trim();
    if (startTrim !== '{' && startTrim !== '[') {
      i += 1;
      continue;
    }
    let depth = startTrim === '{' || startTrim === '[' ? 1 : 0;
    let nonEmpty = 1;
    let kvCount = 0;
    let arrayItems = 0;
    let gap = 0;
    let end = i;
    for (let j = i + 1; j < n; j += 1) {
      if (drop[j]) break;
      const b = entries[j].body;
      const t = b.trim();
      if (!t) {
        gap += 1;
        if (gap > 4) break;
        continue;
      }
      if (!isJsonBlockCandidateLine(b)) break;
      gap = 0;
      nonEmpty += 1;
      end = j;
      if (JSON_KV_LINE_RE.test(b)) kvCount += 1;
      else if (JSON_ARRAY_ITEM_RE.test(b)) arrayItems += 1;
      let inStr = false;
      let esc = false;
      for (const ch of t) {
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') {
          inStr = true;
          continue;
        }
        if (ch === '{' || ch === '[') depth += 1;
        else if (ch === '}' || ch === ']') depth -= 1;
      }
      if (depth <= 0) break;
    }
    const balancedOrTruncatedJson = depth <= 0 || (end === n - 1 && kvCount >= 5);
    if (nonEmpty >= 3 && (kvCount >= 1 || arrayItems >= 2) && balancedOrTruncatedJson) {
      for (let k = i; k <= end; k += 1) drop[k] = 1;
      i = end + 1;
    } else {
      i += 1;
    }
  }

  // Phase B2b: Strip indented multi-line JSON property runs even when outer braces were deduped.
  i = 0;
  while (i < n) {
    if (drop[i] || !JSON_INDENTED_KV_LINE_RE.test(entries[i].body)) {
      i += 1;
      continue;
    }
    let nonEmpty = 0;
    let kvCount = 0;
    let gap = 0;
    let end = i;
    for (let j = i; j < n; j += 1) {
      if (drop[j]) break;
      const b = entries[j].body;
      const t = b.trim();
      if (!t) {
        gap += 1;
        if (gap > 4) break;
        continue;
      }
      if (JSON_INDENTED_KV_LINE_RE.test(b) || JSON_STRUCT_ONLY_RE.test(b) || JSON_ARRAY_ITEM_RE.test(b)) {
        gap = 0;
        nonEmpty += 1;
        end = j;
        if (JSON_INDENTED_KV_LINE_RE.test(b)) kvCount += 1;
      } else {
        break;
      }
    }
    if (nonEmpty >= 3 && kvCount >= 2) {
      for (let k = i; k <= end; k += 1) drop[k] = 1;
      i = end + 1;
    } else {
      i += 1;
    }
  }

  return drop;
}

function scanLinesWithOffsets(text) {
  const src = String(text ?? '');
  const lines = [];
  let start = 0;
  while (start <= src.length) {
    const lf = src.indexOf('\n', start);
    const endRaw = lf < 0 ? src.length : lf;
    const contentEnd = endRaw > start && src[endRaw - 1] === '\r' ? endRaw - 1 : endRaw;
    lines.push({ start, contentEnd, raw: src.slice(start, contentEnd) });
    if (lf < 0) break;
    start = lf + 1;
  }
  return lines;
}

function analyzeNonProseLines(text) {
  const src = String(text ?? '');
  const lines = scanLinesWithOffsets(src);
  const droppedOrig = new Uint8Array(lines.length);
  const fencedOrig = new Uint8Array(lines.length);

  // Fence detection matching stripFencedCodeBlocks exact semantics.
  if (/```|~~~/.test(src)) {
    let fence = null;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].raw;
      if (!fence) {
        const open = /^\s*(`{3,}|~{3,})/.exec(line);
        if (open) {
          const char = open[1][0];
          const len = open[1].length;
          const rest = line.slice(open.index + open[0].length);
          if (!(char === '`' && rest.includes('`'.repeat(len)))) {
            fence = { char, len };
            fencedOrig[i] = 1;
            droppedOrig[i] = 1;
          }
        }
      } else {
        fencedOrig[i] = 1;
        droppedOrig[i] = 1;
        const trimmed = line.trim();
        if (trimmed.length >= fence.len && trimmed === fence.char.repeat(trimmed.length)) {
          fence = null;
        }
      }
    }
  }

  const unfenced = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!fencedOrig[i]) unfenced.push({ origIdx: i, raw: lines[i].raw });
  }

  // Phase A: Strip /* ... */ block comments, standalone // comments, orphaned guttered JSDoc, tracebacks, and JS stacks.
  const phaseA = [];
  let inBlockComment = false;
  let inTraceback = false;
  let inJsStack = false;
  for (let i = 0; i < unfenced.length; i += 1) {
    const origIdx = unfenced[i].origIdx;
    const origRaw = unfenced[i].raw;
    const { hasGutter, body: initBody } = unwrapLineNumberGutter(origRaw);
    if (hasGutter && !initBody.trim() && hasNearbyGutterLine(unfenced, i)) {
      phaseA.push({ origIdx, raw: '', hasGutter: true, body: '' });
      continue;
    }
    let lineBody = initBody;
    if (inBlockComment) {
      const closeIdx = lineBody.indexOf('*/');
      if (closeIdx < 0) {
        droppedOrig[origIdx] = 1;
        continue;
      }
      inBlockComment = false;
      lineBody = lineBody.slice(closeIdx + 2);
      if (!lineBody.trim()) {
        droppedOrig[origIdx] = 1;
        continue;
      }
    }

    let keptBody = lineBody;
    let openedHere = false;
    for (;;) {
      const openIdx = findBlockCommentOpen(keptBody);
      if (openIdx < 0) break;
      const closeIdx = keptBody.indexOf('*/', openIdx + 2);
      if (closeIdx >= 0) {
        keptBody = `${keptBody.slice(0, openIdx)} ${keptBody.slice(closeIdx + 2)}`;
        continue;
      }
      keptBody = keptBody.slice(0, openIdx);
      inBlockComment = true;
      openedHere = true;
      break;
    }
    if (openedHere && !keptBody.trim()) {
      droppedOrig[origIdx] = 1;
      continue;
    }

    if (LINE_COMMENT_RE.test(keptBody)) {
      droppedOrig[origIdx] = 1;
      continue;
    }
    if (
      hasGutter &&
      (/^\s+\*(?:\s|\/|$)/.test(keptBody) || /^\s*\*\/\s*$/.test(keptBody)) &&
      hasNearbyGutterLine(unfenced, i)
    ) {
      droppedOrig[origIdx] = 1;
      continue;
    }

    if (TRACEBACK_HEADER_RE.test(keptBody)) {
      inTraceback = true;
      droppedOrig[origIdx] = 1;
      continue;
    }
    if (!inTraceback && PY_FRAME_RE.test(keptBody)) {
      inTraceback = true;
      droppedOrig[origIdx] = 1;
      continue;
    }
    if (inTraceback) {
      if (!keptBody.trim() || PY_FRAME_RE.test(keptBody) || PY_CARET_RE.test(keptBody) || /^\s{2,}\S/.test(keptBody)) {
        droppedOrig[origIdx] = 1;
        continue;
      }
      if (PY_TRACE_NOTE_RE.test(keptBody)) {
        droppedOrig[origIdx] = 1;
        continue;
      }
      if (STANDALONE_EXCEPTION_LINE_RE.test(keptBody.replace(/\\_/g, '_'))) {
        inTraceback = false;
        droppedOrig[origIdx] = 1;
        continue;
      }
      inTraceback = false;
    }

    if (JS_STACK_FRAME_RE.test(keptBody)) {
      if (
        !inJsStack &&
        phaseA.length > 0 &&
        STANDALONE_EXCEPTION_LINE_RE.test(phaseA.at(-1).body.replace(/\\_/g, '_'))
      ) {
        const popped = phaseA.pop();
        droppedOrig[popped.origIdx] = 1;
      }
      inJsStack = true;
      droppedOrig[origIdx] = 1;
      continue;
    }
    if (inJsStack) {
      if (!keptBody.trim() || STACK_MORE_RE.test(keptBody)) {
        droppedOrig[origIdx] = 1;
        continue;
      }
      inJsStack = false;
    }

    const keptRaw = !hasGutter && keptBody === origRaw ? origRaw : hasGutter && keptBody === initBody ? origRaw : keptBody;
    phaseA.push({ origIdx, raw: keptRaw, hasGutter, body: keptBody });
  }

  // Phase B1 & B2: Structured logs & un-fenced JSON blocks.
  const b12Drop = markStructuredLogsAndJsonBlocks(phaseA);
  const phaseB2 = [];
  for (let i = 0; i < phaseA.length; i += 1) {
    if (b12Drop[i]) {
      droppedOrig[phaseA[i].origIdx] = 1;
    } else {
      phaseB2.push(phaseA[i]);
    }
  }

  // Phase B3: Strip contiguous un-fenced code blocks (plain >= 3 non-empty lines or guttered strong code >= 2 lines).
  const out = [];
  let codeRun = [];
  let strongCount = 0;
  let nonEmptyCount = 0;
  let openDepth = 0;
  let openedBlockCount = 0;
  let closedBlockCount = 0;
  let blankGap = 0;

  const flushCodeRun = () => {
    if (codeRun.length === 0) return;
    const isGutteredRun = Boolean(codeRun[0]?.hasGutter);
    const isCodeBlock =
      (nonEmptyCount >= 3 || (isGutteredRun && nonEmptyCount >= 2 && strongCount >= 2)) &&
      (strongCount >= 2 || (strongCount >= 1 && openedBlockCount > 0 && closedBlockCount > 0));
    if (!isCodeBlock) {
      for (const item of codeRun) out.push(item.raw);
    } else {
      let lastNonEmpty = -1;
      for (let c = codeRun.length - 1; c >= 0; c -= 1) {
        if (codeRun[c].body.trim()) {
          lastNonEmpty = c;
          break;
        }
      }
      for (let c = 0; c <= lastNonEmpty; c += 1) {
        droppedOrig[codeRun[c].origIdx] = 1;
      }
    }
    codeRun = [];
    strongCount = 0;
    nonEmptyCount = 0;
    openDepth = 0;
    openedBlockCount = 0;
    closedBlockCount = 0;
    blankGap = 0;
  };

  for (const item of phaseB2) {
    const line = item.body;
    const trimmed = line.trim();
    if (!trimmed) {
      if (codeRun.length > 0) {
        blankGap += 1;
        const maxGap = codeRun[0]?.hasGutter ? 4 : openDepth > 0 ? 2 : 1;
        if (blankGap <= maxGap) {
          codeRun.push(item);
        } else {
          flushCodeRun();
          out.push(item.raw);
        }
      } else {
        out.push(item.raw);
      }
      continue;
    }

    const strong = isStrongCodeLine(line, item.hasGutter);
    if (codeRun.length === 0) {
      if (strong) {
        codeRun.push(item);
        strongCount = 1;
        nonEmptyCount = 1;
        blankGap = 0;
        const { delta, opened, closed } = scanCodeBracketDelta(line);
        openDepth = Math.max(0, delta);
        openedBlockCount += opened;
        closedBlockCount += closed;
      } else {
        out.push(item.raw);
      }
      continue;
    }

    const inGutterRun = Boolean(codeRun[0]?.hasGutter && item.hasGutter);
    const unindentedNaturalBreak =
      (blankGap > 0 || (inGutterRun && NATURAL_DIRECTIVE_LEAD_RE.test(trimmed))) &&
      !/^\s/.test(line) &&
      (NATURAL_DIRECTIVE_LEAD_RE.test(trimmed) || (!strong && openDepth <= 0 && !inGutterRun));
    const unindentedNonCodeInUnclosed =
      blankGap > 0 && openDepth > 0 && !/^\s/.test(line) && !strong && !isContinuationCodeLine(line, 0, inGutterRun);

    if (!unindentedNaturalBreak && !unindentedNonCodeInUnclosed && isContinuationCodeLine(line, openDepth, inGutterRun)) {
      codeRun.push(item);
      nonEmptyCount += 1;
      if (strong) strongCount += 1;
      blankGap = 0;
      const { delta, opened, closed } = scanCodeBracketDelta(line);
      openDepth = Math.max(0, openDepth + delta);
      openedBlockCount += opened;
      closedBlockCount += closed;
    } else {
      flushCodeRun();
      if (strong) {
        codeRun.push(item);
        strongCount = 1;
        nonEmptyCount = 1;
        blankGap = 0;
        const { delta, opened, closed } = scanCodeBracketDelta(line);
        openDepth = Math.max(0, delta);
        openedBlockCount += opened;
        closedBlockCount += closed;
      } else {
        out.push(item.raw);
      }
    }
  }
  flushCodeRun();

  return { lines, droppedOrig, strippedText: out.join('\n') };
}

/**
 * Return sorted non-overlapping `[start, end)` UTF-16 ranges in `text` for
 * fenced code, comments, tracebacks/stacks, structured logs, multi-line JSON,
 * and un-fenced or line-numbered code runs.
 */
export function nonProseBlockRanges(text) {
  const src = String(text ?? '');
  if (!src) return [];
  const { lines, droppedOrig } = analyzeNonProseLines(src);
  // Bridge a single blank separator line between two contiguous non-prose runs
  // (e.g. a file-header comment `// === foo.js ===` followed by blank + code).
  for (let i = 1; i < lines.length - 1; i += 1) {
    if (!droppedOrig[i] && !lines[i].raw.trim() && droppedOrig[i - 1] && droppedOrig[i + 1]) {
      droppedOrig[i] = 1;
    }
  }
  const ranges = [];
  let runStart = -1;
  let runEnd = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (droppedOrig[i]) {
      if (runStart < 0) runStart = lines[i].start;
      runEnd = lines[i].contentEnd;
    } else if (runStart >= 0) {
      if (runEnd > runStart) ranges.push({ start: runStart, end: runEnd });
      runStart = -1;
      runEnd = -1;
    }
  }
  if (runStart >= 0 && runEnd > runStart) {
    ranges.push({ start: runStart, end: runEnd });
  }
  return ranges;
}

export function stripCodeAndCommentBlocks(text) {
  return analyzeNonProseLines(text).strippedText;
}

export const QUANTITY_WITH_UNIT_TOKEN_RE =
  /(?<![a-z0-9_-])-?\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds?|months?|m|min|minutes?|h|hours?|d|days?|weeks?|years?|yrs?|gb|gib|mb|mib|kb|kib|tb|tib|bytes?|b|g|%|毫秒|秒|分钟?|小时|天|个月|周|星期|年|字节)(?![a-z0-9_-])/gi;

export function stripQuantityTokens(text) {
  return normalize(String(text ?? '').replace(QUANTITY_WITH_UNIT_TOKEN_RE, ' '));
}

export const CANDIDATE_SEQ_CITE_RE =
  /(?:\[\s*seqs?\s+([\d\s,–-]+)\s*\]|[（(]\s*seqs?\s+([\d\s,–-]+)\s*[)）]|\bseqs?\s*[:#=]?\s*(\d+)\b)/gi;

export function candidateSeqCitations(text) {
  const out = new Set();
  const str = String(text ?? '');
  for (const m of str.matchAll(CANDIDATE_SEQ_CITE_RE)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? '';
    for (const num of raw.matchAll(/\d+/g)) {
      const n = Number(num[0]);
      if (Number.isSafeInteger(n) && n >= 0) out.add(n);
    }
  }
  return out;
}

export const MODAL_STRIP =
  /(?:必须|务必|应当|应该|需要|可以|允许|请|先|\bmust\b|\bshall\b|\bought\s+to\b|\brequired\s+to\b|\bshould\b|\bcan\b|\bmay\b|\bplease\b)/gi;

export const stripNegAndModal = (t) =>
  proseOnly(normalize(t))
    .replace(INEVITABILITY_MODAL_RE, ' ')
    .replace(NEGATION, ' ')
    .replace(MODAL_STRIP, ' ')
    .replace(/[「」『』。.!！?？;；，,]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export function stripNumbersForTopic(text) {
  return String(text ?? '')
    .replace(/(?<![a-z0-9_])-?\d+(?:\.\d+)?(?![a-z0-9_])/gi, ' ')
    .replace(/\*\*|__/g, ' ')
    .replace(/[「」『』。.!！?？;；，,:=×+\-*/()（）[\]{}]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
