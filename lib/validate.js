// 摘要与检查点的**提交前确定性校验**。
//
// 为什么必须有这一层：模板里写满"必须九节""必须列出每一条用户消息"，
// 但那些只是给模型的请求。模型回一句 `Done.`，模板一个字都不管用 ——
// 校验缺失时它会照样被当成合格摘要提交，用户原话就此消失。
// 这类损失不可逆：surface 一旦替换，原文只剩归档，模型再也读不到。
//
// 两层检查的可信来源不同：
//   1. `validateSummaryStructure` 只能检查**模型给的**摘要正文 ——
//      九个小节必须齐全、必须按编号顺序、每个编号只能出现一次。
//   2. `validateCheckpointCoverage` 检查**我们自己拼出来的**完整检查点 ——
//      被压区间里每一条用户原话都必须逐字出现在里面。
//      这条不依赖模型守规矩：原话是 `collectRecentUserMessages` 直接从事件里
//      取的，模型再怎么概括也改不掉它。校验时还会额外核对"来源全集"，
//      避免"选错了保留列表"时自己跟自己对得上。
//
// 任何一条不通过就抛错，让事务走"安全失败"路径：不替换 surface，保留原上下文。

import { detectForeignBiliSummaryOutput } from './foreign-fold.js';

/** 与 `prompt.js` 的 EN_SECTIONS / ZH_SECTIONS 一一对应。 */
const EN_SECTION_TITLES = [
  'Primary Request and Intent',
  'Key Technical Concepts',
  'Files and Code Sections',
  'Errors and Fixes',
  'Problem Solving',
  'All User Messages',
  'Pending Tasks',
  'Work Completed',
  'Context for Continuing Work',
];

const ZH_SECTION_TITLES = [
  '用户的核心请求与意图',
  '关键技术概念',
  '涉及的文件与代码',
  '错误与修复',
  '问题解决过程',
  '全部用户消息',
  '待办任务',
  '已完成的工作',
  '继续工作所需的上下文',
];

/**
 * Curated allowlist of natural Chinese heading variants per section (1..9).
 * Covers canonical `ZH_SECTION_TITLES` plus observed natural Chinese phrasings
 * (e.g. from DeepSeek Flash on code-heavy Chinese sessions) without ever
 * permitting arbitrary or unverified section titles.
 */
const ZH_SECTION_TITLE_VARIANTS = [
  ['用户的核心请求与意图', '用户核心请求与意图', '核心请求与意图', '主要请求与意图', '主要请求和意图', '用户的核心请求和意图', '核心请求和意图', '用户主要请求与意图'],
  ['关键技术概念', '核心技术概念'],
  ['涉及的文件与代码', '涉及的文件和代码', '文件与代码段', '文件和代码段', '文件与代码部分', '文件与代码', '相关文件与代码'],
  ['错误与修复', '错误和修复', '错误及修复'],
  ['问题解决过程', '问题解决', '问题解决与排查', '问题排查与解决'],
  ['全部用户消息', '所有用户消息', '全部用户原话', '所有用户原话', '[由引擎填充]', '由引擎填充', '[filled by engine]', 'filled by engine', '[engine-filled]', 'engine-filled'],
  ['待办任务', '待处理任务', '未完成任务'],
  ['已完成的工作', '已完成工作', '已完成任务'],
  ['继续工作所需的上下文', '继续工作上下文', '继续工作的上下文', '继续工作所需上下文', '后续工作上下文'],
];

const ACCEPTED_SECTION_TITLES = EN_SECTION_TITLES.map((enTitle, index) =>
  new Set([enTitle, ZH_SECTION_TITLES[index], ...ZH_SECTION_TITLE_VARIANTS[index]]),
);

export const EN_V2_SECTION_TITLES = Object.freeze([
  'Active Constraints and Parameters',
  'Verified State and Artifacts',
  'Decisions, Open Issues and Next',
  'Verbatim User Anchors',
]);

export const ZH_V2_SECTION_TITLES = Object.freeze([
  '活跃约束与参数',
  '已核实状态与产物',
  '关键决策与下一步',
  '近期关键原话锚点',
]);

const V2_SECTION_TITLE_VARIANTS = [
  [
    'Active Constraints and Parameters',
    'Active Constraints & Parameters',
    'Active Constraints and Red Lines',
    'Active Constraints and Hard Rules',
    '活跃约束与参数',
    '活跃约束和参数',
    '活动约束与参数',
    '当前约束与参数',
    '有效约束与参数',
  ],
  [
    'Verified State and Artifacts',
    'Verified State & Artifacts',
    '已核实状态与产物',
    '已核实状态和产物',
    '已验证状态与产物',
    '已确认状态与产物',
    '已核实的状态与产物',
  ],
  [
    'Decisions, Open Issues and Next',
    'Decisions, Open Issues, and Next',
    'Decisions, Open Issues & Next',
    'Decisions and Next',
    'Decisions & Next',
    '关键决策与下一步',
    '关键决策、未决问题与下一步',
    '关键决策、待决问题与下一步',
    '决策、未决问题与下一步',
    '决策、遗留问题与下一步',
    '关键决策、遗留问题与下一步',
    '关键决策和下一步',
  ],
  [
    'Verbatim User Anchors',
    'Recent Verbatim User Anchors',
    'User Anchors',
    '近期关键原话锚点',
    '关键原话锚点',
    '近期原话锚点',
    '用户原话锚点',
    '逐字用户锚点',
    '[由引擎填充]',
    '由引擎填充',
    '[filled by engine]',
    'filled by engine',
    '[engine-filled]',
    'engine-filled',
  ],
];

const ACCEPTED_V2_SECTION_TITLES = EN_V2_SECTION_TITLES.map((enTitle, index) =>
  new Set([enTitle, ZH_V2_SECTION_TITLES[index], ...V2_SECTION_TITLE_VARIANTS[index]]),
);

/** 第 6 节（All User Messages）在九节里的下标（0 基）。 */
const USER_MESSAGE_SECTION = 5;
/** 第 4 节（Verbatim User Anchors）在 v2 四节里的下标（0 基）。 */
const V2_USER_MESSAGE_SECTION = 3;

/** 模型可能把第六节占位符写进标题而不是正文；两种位置都按“待引擎填充”处理。 */
const ENGINE_PLACEHOLDER_RE = /^\[?\s*(?:由引擎填充|filled\s+by\s+engine|engine[-\s]?filled)\s*\]?$/iu;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const TRAILING_HEADING_NOTE_RE = /^(.*?)\s*(?:\(([^()（）\r\n]{1,48})\)|（([^()（）\r\n]{1,48})）)$/;
const normalizedTitleSetCache = new WeakMap();

/** Normalize punctuation/conjunctions per section without widening free-form headings. */
function normalizeHeadingTitle(title) {
  const s = String(title ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (!s) return '';
  if (/[\u4e00-\u9fff]/.test(s)) {
    return s
      .replace(/\s+/g, '')
      .replace(/[和及与、&]/g, '与')
      .replace(/的/g, '');
  }
  return s
    .toLowerCase()
    .replace(/\s*&\s*/g, ' and ')
    .replace(/,\s+and\b/g, ' and')
    .replace(/\s+/g, ' ')
    .trim();
}

function getNormalizedTitleSet(allowed) {
  let cached = normalizedTitleSetCache.get(allowed);
  if (!cached) {
    cached = new Set([...allowed].map((item) => normalizeHeadingTitle(item)).filter(Boolean));
    normalizedTitleSetCache.set(allowed, cached);
  }
  return cached;
}

function matchesHeadingTitleSet(allowed, candidate) {
  if (allowed instanceof Set) {
    if (allowed.has(candidate)) return true;
    const normCand = normalizeHeadingTitle(candidate);
    return Boolean(normCand) && getNormalizedTitleSet(allowed).has(normCand);
  }
  if (candidate === allowed) return true;
  const normAllowed = normalizeHeadingTitle(allowed);
  return Boolean(normAllowed) && normalizeHeadingTitle(candidate) === normAllowed;
}

function isAcceptedHeadingTitle(number, title, titleSets = ACCEPTED_SECTION_TITLES) {
  if (number < 1 || number > titleSets.length) return false;
  const allowed = titleSets[number - 1];
  if (matchesHeadingTitleSet(allowed, title)) return true;
  if (typeof title !== 'string') return false;
  const noteMatch = TRAILING_HEADING_NOTE_RE.exec(title);
  if (!noteMatch) return false;
  const noteBody = (noteMatch[2] ?? noteMatch[3] ?? '').trim();
  if (!noteBody) return false;
  const baseTitle = noteMatch[1].trim();
  return baseTitle.length > 0 && matchesHeadingTitleSet(allowed, baseTitle);
}

/**
 * 扫出所有 `## N. <title>` 形态的标题行，附带它在正文里的偏移。
 *
 * ⚠️ 不能用"每个标题单独 `regex.test`"来判齐全。那样只看得到"存在"，
 * 看不到"在第几位、出现了几次"：把九节按 9→1 倒着写、每节只写 `(none)`，
 * 九个正则全部命中，一份完全颠倒的空壳照样通过。顺序和唯一性必须单独查。
 *
 * @param {string} text
 * @param {readonly (string | ReadonlySet<string>)[]} [titleSets]
 * @returns {{ index: number, title: string, at: number, bodyAt: number }[]}
 */
function isClosingFence(line, fence) {
  if (!fence) return false;
  const trimmed = line.replace(/^ {0,3}/, '').replace(/[ \t]+$/, '');
  if (trimmed.length < fence.length) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== fence.ch) return false;
  }
  return true;
}

function findHeadings(text, titleSets = ACCEPTED_SECTION_TITLES) {
  const found = [];
  let fence = null;
  const lines = text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  let offset = 0;
  for (const raw of lines) {
    const line = raw.replace(/(?:\r\n|\r|\n)$/, '');
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      if (isClosingFence(line, fence)) fence = null;
    } else if (marker && !(marker[1][0] === '`' && line.slice(marker[0].length).includes('`'))) {
      fence = { ch: marker[1][0], length: marker[1].length };
    } else {
      const match = /^ {0,3}##[ \t]+(\d+)\.\s*(.*?)\s*$/.exec(line);
      if (match) {
        const number = Number(match[1]);
        if (isAcceptedHeadingTitle(number, match[2], titleSets)) {
          found.push({ index: number, title: match[2], at: offset, bodyAt: offset + line.length });
        }
      }
    }
    offset += raw.length;
  }
  return found;
}

function scanRawNumberedHeadings(text, limit = 12, maxTitleChars = 80) {
  const detected = [];
  let fence = null;
  const lines = String(text ?? '').match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  for (const raw of lines) {
    const line = raw.replace(/(?:\r\n|\r|\n)$/, '');
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      if (isClosingFence(line, fence)) fence = null;
      continue;
    }
    if (marker && !(marker[1][0] === '`' && line.slice(marker[0].length).includes('`'))) {
      fence = { ch: marker[1][0], length: marker[1].length };
      continue;
    }
    const match = /^ {0,3}##[ \t]+(\d+)\.\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const rawTitle = match[2].replace(/\s+/g, ' ').trim();
    const bounded = rawTitle.length > maxTitleChars ? `${rawTitle.slice(0, maxTitleChars)}...` : rawTitle;
    detected.push(`${match[1]}. ${bounded}`);
    if (detected.length >= limit) break;
  }
  return detected;
}

function findExactBacktickRun(line, startIdx, tickLen) {
  let i = startIdx;
  while (i < line.length) {
    if (line[i] === '`') {
      let len = 1;
      while (line[i + len] === '`') len += 1;
      if (len === tickLen) return i;
      i += len;
      continue;
    }
    i += 1;
  }
  return -1;
}

function hasClosingBacktickInParagraph(lines, lineIdx, tickLen) {
  for (let j = lineIdx + 1; j < lines.length; j += 1) {
    const nextLine = lines[j];
    if (nextLine.trim() === '') return false;
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(nextLine);
    if (marker && !(marker[1][0] === '`' && nextLine.slice(marker[0].length).includes('`'))) {
      return false;
    }
    if (findExactBacktickRun(nextLine, 0, tickLen) !== -1) return true;
  }
  return false;
}

function scanLineSlotTokens(line, initialBacktickLen = 0, canOpenMultilineBacktick = null) {
  let backtickLen = initialBacktickLen;
  const tokens = [];
  let i = 0;
  while (i < line.length) {
    if (backtickLen > 0) {
      if (line[i] === '`') {
        let len = 1;
        while (line[i + len] === '`') len += 1;
        if (len === backtickLen) backtickLen = 0;
        i += len;
        continue;
      }
      i += 1;
      continue;
    }

    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let len = 1;
      while (line[i + len] === '`') len += 1;
      const sameLineEnd = findExactBacktickRun(line, i + len, len);
      if (sameLineEnd !== -1) {
        i = sameLineEnd + len;
      } else if (typeof canOpenMultilineBacktick === 'function' && canOpenMultilineBacktick(len)) {
        backtickLen = len;
        i += len;
      } else {
        i += len;
      }
      continue;
    }
    if (ch === '"' || (ch === "'" && (i === 0 || !/[a-z0-9]/i.test(line[i - 1])))) {
      const end = line.indexOf(ch, i + 1);
      if (end !== -1) {
        i = end + 1;
        continue;
      }
    }
    if (ch === '<') {
      const tagMatch = /^<(\/?)weave_s([1-3])>/i.exec(line.slice(i));
      if (tagMatch) {
        tokens.push({
          kind: tagMatch[1] ? 'close' : 'open',
          slotNum: Number(tagMatch[2]),
          index: i,
          length: tagMatch[0].length,
        });
        i += tagMatch[0].length;
        continue;
      }
    }
    i += 1;
  }
  return { tokens, endBacktickLen: backtickLen };
}

function scanRawSlotTags(text, limit = 12) {
  const detected = [];
  let fence = null;
  let inlineBacktickLen = 0;
  const lines = (String(text ?? '').match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? []).map((raw) =>
    raw.replace(/(?:\r\n|\r|\n)$/, ''),
  );
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      if (isClosingFence(line, fence)) fence = null;
      continue;
    }
    if (marker && !(marker[1][0] === '`' && line.slice(marker[0].length).includes('`'))) {
      fence = { ch: marker[1][0], length: marker[1].length };
      inlineBacktickLen = 0;
      continue;
    }
    if (line.trim() === '') inlineBacktickLen = 0;
    const { tokens, endBacktickLen } = scanLineSlotTokens(
      line,
      inlineBacktickLen,
      (len) => hasClosingBacktickInParagraph(lines, lineIdx, len),
    );
    inlineBacktickLen = endBacktickLen;
    for (const tok of tokens) {
      const tag = tok.kind === 'open' ? `<weave_s${tok.slotNum}>` : `</weave_s${tok.slotNum}>`;
      if (tok.kind === 'open' || /^ {0,3}<\/weave_s[1-3]>[ \t]*$/i.test(line)) {
        detected.push(`slot ${tag}`);
        if (detected.length >= limit) return detected;
      }
    }
  }
  return detected;
}

/**
 * Analyze and optionally compile `<weave_s1>...</weave_s3>` ASCII slot blocks into canonical
 * `## 1.`–`## 4.` v2 Markdown. Distinguishes zero slot tags (`kind: 'none'`, seamless legacy
 * fallback) from malformed/partial/duplicate/reordered/empty slot output (`kind: 'malformed'`).
 */
export function analyzeCheckpointSlots(rawText, { language = 'auto' } = {}) {
  if (typeof rawText !== 'string') return { kind: 'none', text: rawText, detectedSlots: [] };
  if (detectForeignBiliSummaryOutput(rawText)) return { kind: 'none', text: rawText, detectedSlots: [] };

  const normalized = rawText.replace(/\r\n|\r/g, '\n');
  const lines = normalized.split('\n');
  const slotOrder = [];
  const strayCloses = [];
  const slotLines = new Map();
  let activeSlot = null;
  let fence = null;
  let inlineBacktickLen = 0;
  let malformed = false;

  const pushToSlot = (slotNum, text) => {
    const arr = slotLines.get(slotNum);
    if (arr) arr.push(text);
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    if (fence !== null) {
      if (isClosingFence(line, fence)) fence = null;
      if (activeSlot !== null) pushToSlot(activeSlot, line);
      continue;
    }
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (marker && !(marker[1][0] === '`' && line.slice(marker[0].length).includes('`'))) {
      fence = { ch: marker[1][0], length: marker[1].length };
      inlineBacktickLen = 0;
      if (activeSlot !== null) pushToSlot(activeSlot, line);
      continue;
    }

    if (line.trim() === '') inlineBacktickLen = 0;
    const { tokens, endBacktickLen } = scanLineSlotTokens(
      line,
      inlineBacktickLen,
      (len) => hasClosingBacktickInParagraph(lines, lineIdx, len),
    );

    const startsWithOpen =
      tokens.length > 0 &&
      tokens[0].kind === 'open' &&
      line.slice(0, tokens[0].index).trim() === '' &&
      tokens[0].index <= 3;

    if (activeSlot === null && !startsWithOpen) {
      const strayClose = tokens.length > 0 ? /^ {0,3}(<\/weave_s[1-3]>)[ \t]*$/i.exec(line) : null;
      if (strayClose) {
        malformed = true;
        strayCloses.push(`slot ${strayClose[1].toLowerCase()}`);
      }
      inlineBacktickLen = endBacktickLen;
      continue;
    }

    let pos = 0;
    let pushedAnySegment = false;
    for (const tok of tokens) {
      if (tok.kind === 'open') {
        const before = line.slice(pos, tok.index);
        if (activeSlot !== null) {
          const trimmed = pos === 0 ? before.trimEnd() : before.trim();
          if (trimmed.length > 0) {
            pushToSlot(activeSlot, trimmed);
            pushedAnySegment = true;
          }
        }
        slotOrder.push(tok.slotNum);
        if (!slotLines.has(tok.slotNum)) slotLines.set(tok.slotNum, []);
        activeSlot = tok.slotNum;
        pos = tok.index + tok.length;
        continue;
      }

      // Close token: treat as structural only when trailing remainder is whitespace or opens another slot.
      const restAfter = line.slice(tok.index + tok.length).trim();
      const structuralClose = restAfter.length === 0 || /^<weave_s[1-3]>/i.test(restAfter);
      if (!structuralClose) continue;

      if (activeSlot === tok.slotNum) {
        const before = line.slice(pos, tok.index);
        const trimmed = pos === 0 ? before.trimEnd() : before.trim();
        if (trimmed.length > 0) {
          pushToSlot(activeSlot, trimmed);
          pushedAnySegment = true;
        }
        activeSlot = null;
        pos = tok.index + tok.length;
      } else {
        malformed = true;
        strayCloses.push(`slot </weave_s${tok.slotNum}>`);
        pos = tok.index + tok.length;
      }
    }

    if (activeSlot !== null) {
      if (pos === 0 && !pushedAnySegment) {
        pushToSlot(activeSlot, line);
      } else {
        const tail = line.slice(pos).replace(/^[ \t]+/, '');
        if (tail.length > 0) pushToSlot(activeSlot, tail);
      }
      inlineBacktickLen = endBacktickLen;
    } else {
      inlineBacktickLen = 0;
    }
  }

  const detectedSlots = [
    ...slotOrder.map((n) => `slot <weave_s${n}>`),
    ...strayCloses,
  ];
  if (slotOrder.length === 0 && !malformed) {
    return { kind: 'none', text: rawText, detectedSlots: [] };
  }
  if (
    malformed ||
    slotOrder.length !== 3 ||
    slotOrder[0] !== 1 ||
    slotOrder[1] !== 2 ||
    slotOrder[2] !== 3
  ) {
    return { kind: 'malformed', text: rawText, detectedSlots, reason: 'malformed_slots' };
  }

  const cleanBody = (rawLines, slotNum) => {
    const arr = [...(rawLines ?? [])];
    while (arr.length > 0 && arr[0].trim() === '') arr.shift();
    while (arr.length > 0 && arr[arr.length - 1].trim() === '') arr.pop();
    if (arr.length > 0) {
      const hm = /^ {0,3}##[ \t]+([1-3])\.[ \t]+(.+?)[ \t]*$/.exec(arr[0]);
      if (hm && Number(hm[1]) === slotNum && isAcceptedHeadingTitle(slotNum, hm[2], ACCEPTED_V2_SECTION_TITLES)) {
        arr.shift();
        while (arr.length > 0 && arr[0].trim() === '') arr.shift();
      }
    }
    return arr.join('\n').trim();
  };

  const bodies = [1, 2, 3].map((n) => cleanBody(slotLines.get(n), n));
  if (bodies.every((b) => b.length === 0)) {
    return { kind: 'malformed', text: rawText, detectedSlots, reason: 'empty_slots' };
  }

  const resolvedLang =
    language === 'zh' || language === 'en'
      ? language
      : /[\u4e00-\u9fff]/.test(bodies.join('\n'))
        ? 'zh'
        : 'en';
  const emptyMarker = resolvedLang === 'zh' ? '（无）' : '(none)';
  const filledBodies = bodies.map((b) => (b.length > 0 ? b : emptyMarker));
  const titles = resolvedLang === 'zh' ? ZH_V2_SECTION_TITLES : EN_V2_SECTION_TITLES;
  const anchorPlaceholder = resolvedLang === 'zh' ? '[由引擎填充]' : '[filled by engine]';

  const compiled = [
    `## 1. ${titles[0]}\n${filledBodies[0]}`,
    `## 2. ${titles[1]}\n${filledBodies[1]}`,
    `## 3. ${titles[2]}\n${filledBodies[2]}`,
    `## 4. ${titles[3]}\n${anchorPlaceholder}`,
  ].join('\n\n');
  return { kind: 'compiled', text: compiled, detectedSlots };
}

/**
 * Compile `<weave_s1>...</weave_s3>` ASCII slot blocks into canonical `## 1.`–`## 4.` v2 Markdown.
 * Returns `rawText` unchanged when zero slot tags are present (seamless legacy Markdown fallback)
 * or when tags are malformed (fail closed downstream).
 */
export function compileCheckpointSlots(rawText, { language = 'auto' } = {}) {
  const analysis = analyzeCheckpointSlots(rawText, { language });
  return analysis.kind === 'compiled' ? analysis.text : rawText;
}

/** Render originals deterministically; arbitrary headings/fences in user text remain data. */
export function renderVerbatimUserMessages(messages) {
  if (!messages.length) return 'No user messages in this span.';
  return messages.map((item, index) => {
    const blocks = Array.isArray(item.blocks) ? item.blocks : [{ type: 'text', text: item.text ?? '' }];
    return `### User message ${index + 1} (seq ${item.seq})\n` + blocks.map((block, i) => {
      const text = String(block.text ?? '');
      let longest = 2;
      for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
      const fence = '`'.repeat(longest + 1);
      return `Block ${i + 1}\n${fence}text\n${text}\n${fence}`;
    }).join('\n\n');
  }).join('\n\n');
}

/** Section six (v1) or four (v2) is generated from the independent source set, never trusted to model copying. */
export function materializeUserMessageSection(text, expected, language = 'en', options = {}) {
  const formatOption = options?.format === 'v1' || options?.format === 'v2' ? options.format : 'auto';
  const check = validateSummaryStructure(text, { language, format: formatOption });
  if (!check.ok) { const e = new Error(check.message); e.code = check.code; throw e; }
  if (check.format === 'v2') {
    const headings = findHeadings(text, ACCEPTED_V2_SECTION_TITLES);
    const fourth = headings.find((h) => h.index === 4);
    if (ENGINE_PLACEHOLDER_RE.test(String(fourth.title ?? ''))) {
      const isZh = language === 'zh' || /[\u4e00-\u9fff]/.test(headings.map((h) => h.title ?? '').join(''));
      const canonical = `## 4. ${isZh ? ZH_V2_SECTION_TITLES[3] : EN_V2_SECTION_TITLES[3]}`;
      return text.slice(0, fourth.at) + canonical + '\n\n' + renderVerbatimUserMessages(expected);
    }
    return text.slice(0, fourth.bodyAt) + '\n\n' + renderVerbatimUserMessages(expected);
  }
  const headings = findHeadings(text, ACCEPTED_SECTION_TITLES);
  const sixth = headings.find(h => h.index === 6), seventh = headings.find(h => h.index === 7);
  // 第六节标题允许模型写成占位符（如「[由引擎填充]」）；仅此时改回规范标题，
  // 保留「## 6. 所有用户消息」等合法非占位符标题不被 language='en' 误改。
  if (ENGINE_PLACEHOLDER_RE.test(String(sixth.title ?? ''))) {
    const isZh = language === 'zh' || /[\u4e00-\u9fff]/.test(`${sixth.title ?? ''}${seventh?.title ?? ''}`);
    const canonical = `## 6. ${isZh ? ZH_SECTION_TITLES[5] : EN_SECTION_TITLES[5]}`;
    return text.slice(0, sixth.at) + canonical + '\n\n' + renderVerbatimUserMessages(expected) + '\n\n' + text.slice(seventh.at);
  }
  return text.slice(0, sixth.bodyAt) + '\n\n' + renderVerbatimUserMessages(expected) + '\n\n' + text.slice(seventh.at);
}

/**
 * Strip materialized verbatim user messages from the anchor section (Section 6 in v1,
 * Section 4 in v2) down to a compact engine placeholder while keeping all section
 * headings intact (so SessionMemory stores stay bounded and anchors re-materialize on reuse).
 */
export function stripMaterializedUserSection(text, language = 'en', options = {}) {
  const src = String(text ?? '');
  const resolvedFormat =
    options?.format === 'v1' || options?.format === 'v2' ? options.format : detectCheckpointFormat(src);
  if (resolvedFormat === 'v2') {
    const headings = findHeadings(src, ACCEPTED_V2_SECTION_TITLES);
    const fourth = headings.find((h) => h.index === 4);
    if (!fourth) return src;
    const isZh = language === 'zh' || /[\u4e00-\u9fff]/.test(headings.map((h) => h.title ?? '').join(''));
    const canonical = `## 4. ${isZh ? ZH_V2_SECTION_TITLES[3] : EN_V2_SECTION_TITLES[3]}`;
    const placeholder = isZh ? '[由引擎填充]' : '[filled by engine]';
    return src.slice(0, fourth.at) + canonical + '\n\n' + placeholder;
  }
  if (resolvedFormat === 'continuation') return src;
  const headings = findHeadings(src, ACCEPTED_SECTION_TITLES);
  const sixth = headings.find(h => h.index === 6), seventh = headings.find(h => h.index === 7);
  if (!sixth || !seventh || seventh.at <= sixth.at) return src;
  const isZh = language === 'zh' || /[\u4e00-\u9fff]/.test(`${sixth.title ?? ''}${seventh.title ?? ''}`);
  const canonical = `## 6. ${isZh ? ZH_SECTION_TITLES[5] : EN_SECTION_TITLES[5]}`;
  const placeholder = isZh ? '[由引擎填充]' : '[filled by engine]';
  return src.slice(0, sixth.at) + canonical + '\n\n' + placeholder + '\n\n' + src.slice(seventh.at);
}

/** Exclude only the source-verified verbatim user section (Sec 6 in v1, Sec 4 in v2) from prose contradiction checks. */
export function summaryProse(text) {
  text = String(text ?? '');
  const headings = findHeadings(text, ACCEPTED_SECTION_TITLES);
  const sixth = headings.find(h => h.index === 6), seventh = headings.find(h => h.index === 7);
  if (sixth && seventh && seventh.at > sixth.at) return text.slice(0, sixth.at) + text.slice(seventh.at);
  const v2Headings = findHeadings(text, ACCEPTED_V2_SECTION_TITLES);
  if (
    v2Headings.length === 4 &&
    v2Headings.every((h, idx) => h.index === idx + 1)
  ) {
    return text.slice(0, v2Headings[3].at);
  }
  return text;
}

const CONTINUATION_SECTION_TITLES = ['Goal', 'State', 'Next', 'Uncertain'];

function collectUnfencedContHeadings(text) {
  const headings = [];
  let fence = null;
  for (const raw of String(text ?? '').split(/\r\n|\r|\n/)) {
    if (fence !== null) {
      if (isClosingFence(raw, fence)) fence = null;
      continue;
    }
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
    if (marker && !(marker[1][0] === '`' && raw.slice(marker[0].length).includes('`'))) {
      fence = { ch: marker[1][0], length: marker[1].length };
      continue;
    }
    const m = /^ {0,3}##[ \t]+(.+?)[ \t]*$/.exec(raw);
    if (m) headings.push(`## ${m[1]}`);
  }
  return headings;
}

/**
 * Explicitly identify checkpoint/summary Markdown format without conflating
 * v1 (9 numbered sections), v2 (4 numbered sections), and continuation (## Goal/State/Next/Uncertain).
 * @param {string} text
 * @returns {'v1' | 'v2' | 'continuation' | 'unknown'}
 */
export function detectCheckpointFormat(text) {
  const src = String(text ?? '');
  if (!src.trim()) return 'unknown';
  const v1 = findHeadings(src, ACCEPTED_SECTION_TITLES);
  if (v1.length === 9 && v1.every((h, idx) => h.index === idx + 1)) {
    return 'v1';
  }
  const v2 = findHeadings(src, ACCEPTED_V2_SECTION_TITLES);
  if (v2.length === 4 && v2.every((h, idx) => h.index === idx + 1)) {
    return 'v2';
  }
  const contHeadings = collectUnfencedContHeadings(src);
  const expectedContHeadings = CONTINUATION_SECTION_TITLES.map((t) => `## ${t}`);
  if (
    contHeadings.length === expectedContHeadings.length &&
    contHeadings.every((h, idx) => h === expectedContHeadings[idx])
  ) {
    return 'continuation';
  }
  return 'unknown';
}

function topLevelJsonKeys(source) {
  let depth = 0;
  let inString = false;
  let escape = false;
  let expectKey = false;
  let captureStart = -1;
  const keys = [];
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') {
        inString = false;
        if (captureStart >= 0) {
          keys.push(JSON.parse(source.slice(captureStart, i + 1)));
          captureStart = -1;
        }
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      if (depth === 1 && expectKey) {
        captureStart = i;
        expectKey = false;
      }
      continue;
    }
    if (ch === '{' || ch === '[') {
      if (depth === 0 && ch === '{') {
        depth = 1;
        expectKey = true;
      } else {
        depth += 1;
      }
      continue;
    }
    if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) break;
      continue;
    }
    if (ch === ',' && depth === 1) expectKey = true;
  }
  return keys;
}

/**
 * Unwraps a strict top-level JSON dictionary matching the 9 required checkpoint
 * headings (or 4 continuation headings) in exact order back into Markdown.
 */
export function unwrapJsonSectionMap(rawText, options = {}) {
  if (typeof rawText !== 'string') return rawText;
  let candidate = rawText.trim();
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(candidate);
  if (fenced) candidate = fenced[1].trim();
  if (!candidate.startsWith('{') || !candidate.endsWith('}')) return rawText;

  let rawKeys;
  let parsed;
  try {
    rawKeys = topLevelJsonKeys(candidate);
    parsed = JSON.parse(candidate);
  } catch {
    return rawText;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return rawText;
  const entries = Object.entries(parsed);
  if (
    rawKeys.length !== entries.length ||
    new Set(rawKeys).size !== rawKeys.length ||
    rawKeys.includes('__proto__') ||
    rawKeys.some((k, idx) => k !== entries[idx][0])
  ) {
    return rawText;
  }

  const normalizeBody = (val) => {
    const norm = (s) => s.replace(/\r\n|\r/g, '\n').trim();
    if (typeof val === 'string') return norm(val);
    if (Array.isArray(val) && val.every((item) => typeof item === 'string')) return val.map((item) => norm(item)).join('\n');
    return null;
  };

  const visitUnfencedLines = (bodyText, onLine) => {
    let fence = null;
    for (const raw of String(bodyText ?? '').split(/\r\n|\r|\n/)) {
      if (fence !== null) {
        if (isClosingFence(raw, fence)) fence = null;
        continue;
      }
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
      if (marker && !(marker[1][0] === '`' && raw.slice(marker[0].length).includes('`'))) {
        fence = { ch: marker[1][0], length: marker[1].length };
        if (onLine) onLine(null);
        continue;
      }
      if (onLine && onLine(raw) === false) return false;
    }
    return fence === null;
  };

  const hasBalancedFences = (bodyText) => visitUnfencedLines(bodyText, null);

  const hasBalancedFencesAndNoLevel2Heading = (bodyText) => {
    let prevNonBlank = false;
    return visitUnfencedLines(bodyText, (raw) => {
      if (raw === null) {
        prevNonBlank = false;
        return true;
      }
      if (/^ {0,3}#{1,2}(?:[ \t]+|$)/.test(raw)) return false;
      if (prevNonBlank && /^ {0,3}(?:=+|-+)[ \t]*$/.test(raw)) return false;
      prevNonBlank = raw.trim().length > 0 && !/^ {0,3}(?:>|\*(?:\s*\*){2,}\s*$)/.test(raw);
      return true;
    });
  };

  const extractContHeadings = (bodyText) => {
    const headings = [];
    const balanced = visitUnfencedLines(bodyText, (raw) => {
      if (raw === null) return true;
      const m = /^ {0,3}##[ \t]+(.+?)[ \t]*$/.exec(raw);
      if (m) headings.push(`## ${m[1]}`);
      return true;
    });
    return balanced ? headings : null;
  };

  const expectedContHeadings = CONTINUATION_SECTION_TITLES.map((t) => `## ${t}`);

  if (entries.length === 1 && typeof entries[0][1] === 'string') {
    const rawInner = entries[0][1].replace(/\r\n|\r/g, '\n').trim();
    if (!hasBalancedFences(rawInner)) return rawText;
    const allowV2 = options?.format === 'v2' || options?.format === 'auto' || options?.format === undefined;
    if (allowV2) {
      const slotAnalysis = analyzeCheckpointSlots(rawInner, { language: options?.language ?? 'auto' });
      if (slotAnalysis.kind === 'malformed') return rawText;
      const compiledInner = slotAnalysis.kind === 'compiled' ? slotAnalysis.text : rawInner;
      const verifiedV2 = findHeadings(compiledInner, ACCEPTED_V2_SECTION_TITLES).map((h) => h.index);
      if (
        validateSummaryStructure(compiledInner, { ...options, format: 'v2' }).ok === true &&
        JSON.stringify(verifiedV2) === JSON.stringify([1, 2, 3, 4])
      ) {
        return compiledInner;
      }
    }
    const inner = rawInner;
    if (options?.format !== 'v2') {
      const verified = findHeadings(inner).map((h) => h.index);
      if (
        validateSummaryStructure(inner, options).ok === true &&
        JSON.stringify(verified) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8, 9])
      ) {
        return inner;
      }
    }
    const contHeadings = extractContHeadings(inner);
    if (contHeadings && JSON.stringify(contHeadings) === JSON.stringify(expectedContHeadings)) {
      return inner;
    }
    return rawText;
  }

  if (entries.length === ACCEPTED_V2_SECTION_TITLES.length && (options?.format === 'v2' || options?.format === 'auto')) {
    const sections = [];
    let matchedV2 = true;
    for (let i = 0; i < ACCEPTED_V2_SECTION_TITLES.length; i += 1) {
      const [key, value] = entries[i];
      const keyMatch = /^(?:##[ \t]+)?(\d+)\.\s*(.*?)\s*$/.exec(String(key).trim());
      const validKey =
        keyMatch !== null &&
        Number(keyMatch[1]) === i + 1 &&
        isAcceptedHeadingTitle(i + 1, keyMatch[2], ACCEPTED_V2_SECTION_TITLES);
      const body = validKey ? normalizeBody(value) : null;
      if (body === null || !hasBalancedFencesAndNoLevel2Heading(body)) {
        matchedV2 = false;
        break;
      }
      sections.push(`## ${i + 1}. ${keyMatch[2]}\n${body}`);
    }
    if (matchedV2) {
      const assembled = sections.join('\n\n');
      if (validateSummaryStructure(assembled, { ...options, format: 'v2' }).ok === true) {
        const verifiedV2 = findHeadings(assembled, ACCEPTED_V2_SECTION_TITLES).map((h) => h.index);
        if (JSON.stringify(verifiedV2) === JSON.stringify([1, 2, 3, 4])) return assembled;
      }
    }
  }

  if (entries.length === ACCEPTED_SECTION_TITLES.length && options?.format !== 'v2') {
    const sections = [];
    for (let i = 0; i < ACCEPTED_SECTION_TITLES.length; i += 1) {
      const [key, value] = entries[i];
      const keyMatch = /^(?:##[ \t]+)?(\d+)\.\s*(.*?)\s*$/.exec(String(key).trim());
      const validKey =
        keyMatch !== null &&
        Number(keyMatch[1]) === i + 1 &&
        isAcceptedHeadingTitle(i + 1, keyMatch[2]);
      const body = validKey ? normalizeBody(value) : null;
      if (body === null || !hasBalancedFencesAndNoLevel2Heading(body)) return rawText;
      sections.push(`## ${i + 1}. ${keyMatch[2]}\n${body}`);
    }
    const assembled = sections.join('\n\n');
    if (validateSummaryStructure(assembled, options).ok !== true) return rawText;
    const verified = findHeadings(assembled).map((h) => h.index);
    if (JSON.stringify(verified) !== JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8, 9])) return rawText;
    return assembled;
  }

  if (entries.length === CONTINUATION_SECTION_TITLES.length) {
    const contSections = [];
    let isCont = true;
    for (let i = 0; i < CONTINUATION_SECTION_TITLES.length; i += 1) {
      const [key, value] = entries[i];
      const headingRe = new RegExp(`^(?:##[ \\t]+)?${escapeRegExp(CONTINUATION_SECTION_TITLES[i])}$`);
      const body = headingRe.test(String(key).trim()) ? normalizeBody(value) : null;
      if (body === null || !hasBalancedFencesAndNoLevel2Heading(body)) {
        isCont = false;
        break;
      }
      contSections.push(`## ${CONTINUATION_SECTION_TITLES[i]}\n${body}`);
    }
    if (isCont) {
      const assembled = contSections.join('\n\n');
      const contHeadings = extractContHeadings(assembled);
      if (contHeadings && JSON.stringify(contHeadings) === JSON.stringify(expectedContHeadings)) {
        return assembled;
      }
    }

    if (options?.format === 'v2' || options?.format === 'auto' || options?.format === undefined) {
      const v2Sections = [];
      let isV2 = true;
      for (let i = 0; i < ACCEPTED_V2_SECTION_TITLES.length; i += 1) {
        const [key, value] = entries[i];
        const keyMatch = /^(?:##[ \t]+)?(?:(\d+)\.\s*)?(.*?)\s*$/.exec(String(key).trim());
        const numOk = keyMatch !== null && (keyMatch[1] === undefined || Number(keyMatch[1]) === i + 1);
        const title = keyMatch?.[2] ?? '';
        const validKey = numOk && isAcceptedHeadingTitle(i + 1, title, ACCEPTED_V2_SECTION_TITLES);
        const body = validKey ? normalizeBody(value) : null;
        if (body === null || !hasBalancedFencesAndNoLevel2Heading(body)) {
          isV2 = false;
          break;
        }
        v2Sections.push(`## ${i + 1}. ${title}\n${body}`);
      }
      if (isV2) {
        const assembled = v2Sections.join('\n\n');
        if (validateSummaryStructure(assembled, { ...options, format: 'v2' }).ok === true) {
          const verified = findHeadings(assembled, ACCEPTED_V2_SECTION_TITLES).map((h) => h.index);
          if (JSON.stringify(verified) === JSON.stringify([1, 2, 3, 4])) return assembled;
        }
      }
    }
  }

  return rawText;
}

/**
 * Validate summary Markdown section structure:
 * - `'v1'` (default): 9 numbered sections with non-empty Section 6
 * - `'v2'`: 4 numbered sections with non-empty Section 4 (no 5th section)
 * - `'auto'`: detect and validate against `'v1'` or `'v2'`
 *
 * @param {string} summaryText 模型返回的摘要正文
 * @param {{ language?: 'zh'|'en', format?: 'v1'|'v2'|'auto' }} [options]
 * @returns {{ ok: true, sections: number, format: 'v1'|'v2', userSectionNumber: 6|4, userSectionBody: string } | { ok: false, code: string, message: string, format?: 'v1'|'v2' }}
 */
export function validateSummaryStructure(summaryText, options = {}) {
  const text = typeof summaryText === 'string' ? summaryText : '';
  if (text.trim().length === 0) {
    return { ok: false, code: 'EMPTY_SUMMARY', message: 'the summary is empty' };
  }
  const foreignBiliFormat = detectForeignBiliSummaryOutput(text);
  if (foreignBiliFormat !== null) {
    return {
      ok: false,
      code: 'SUMMARY_FOREIGN_BILI_FORMAT',
      foreignBiliFormat,
      message: `the summary emitted legacy billion-context format (${foreignBiliFormat}) instead of the required Weave Markdown checkpoint`,
    };
  }

  let targetFormat = options.format === 'v2' ? 'v2' : 'v1';
  if (options.format === 'auto' || options.format === undefined) {
    const detected = detectCheckpointFormat(text);
    if (detected === 'v2') {
      targetFormat = 'v2';
    } else if (detected === 'v1') {
      targetFormat = 'v1';
    } else {
      const v1Hits = findHeadings(text, ACCEPTED_SECTION_TITLES);
      const v2Hits = findHeadings(text, ACCEPTED_V2_SECTION_TITLES);
      const strongV2 = v2Hits.some((h) => h.index <= 3) && !v1Hits.some((h) => h.index <= 5 || h.index >= 7);
      targetFormat = strongV2 || (v2Hits.length > 0 && v1Hits.length === 0) ? 'v2' : 'v1';
    }
  }

  const isV2 = targetFormat === 'v2';
  if (isV2 || options.format === 'auto' || options.format === undefined) {
    const slotCheck = analyzeCheckpointSlots(text, { language: options.language ?? 'auto' });
    if (slotCheck.kind === 'malformed') {
      const detectedHeadings = slotCheck.detectedSlots.length > 0 ? slotCheck.detectedSlots : scanRawSlotTags(text);
      const detectedNote = detectedHeadings.length > 0 ? detectedHeadings.join(' | ') : '(none)';
      return {
        ok: false,
        format: 'v2',
        code: 'SUMMARY_STRUCTURE_INVALID',
        detectedHeadings,
        message: `the summary emitted malformed slot blocks (${slotCheck.reason ?? 'invalid_slots'}); detected headings: ${detectedNote}`,
      };
    }
  }
  const titleSets = isV2 ? ACCEPTED_V2_SECTION_TITLES : ACCEPTED_SECTION_TITLES;
  const preferredTitles = isV2
    ? (options.language === 'zh' ? ZH_V2_SECTION_TITLES : EN_V2_SECTION_TITLES)
    : (options.language === 'zh' ? ZH_SECTION_TITLES : EN_SECTION_TITLES);
  const userSecIdx = isV2 ? V2_USER_MESSAGE_SECTION : USER_MESSAGE_SECTION;
  const userSecNum = userSecIdx + 1;
  const headings = findHeadings(text, titleSets);

  const seen = new Map();
  const duplicates = [];
  for (const heading of headings) {
    const count = (seen.get(heading.index) ?? 0) + 1;
    seen.set(heading.index, count);
    if (count === 2) duplicates.push(heading.index);
  }

  const missing = [];
  for (let number = 1; number <= preferredTitles.length; number += 1) {
    if (!seen.has(number)) missing.push(`${number}. ${preferredTitles[number - 1]}`);
  }

  if (missing.length > 0) {
    const rawHeadings = scanRawNumberedHeadings(text);
    const detectedHeadings = rawHeadings.length > 0 ? rawHeadings : scanRawSlotTags(text);
    const detectedNote = detectedHeadings.length > 0 ? detectedHeadings.join(' | ') : '(none)';
    return {
      ok: false,
      format: targetFormat,
      code: 'SUMMARY_STRUCTURE_INVALID',
      detectedHeadings,
      message: `the summary is missing ${missing.length} required section(s): ${missing.join('; ')}; detected headings: ${detectedNote}`,
    };
  }
  if (duplicates.length > 0) {
    const detectedHeadings = scanRawNumberedHeadings(text);
    const detectedNote = detectedHeadings.length > 0 ? detectedHeadings.join(' | ') : '(none)';
    return {
      ok: false,
      format: targetFormat,
      code: 'SUMMARY_STRUCTURE_INVALID',
      detectedHeadings,
      message: `the summary repeats section(s) ${duplicates.join(', ')}; each section must appear exactly once; detected headings: ${detectedNote}`,
    };
  }

  // 顺序：第一次出现的编号序列必须严格递增。
  const order = headings.map((heading) => heading.index);
  for (let position = 1; position < order.length; position += 1) {
    if (order[position] <= order[position - 1]) {
      const detectedHeadings = scanRawNumberedHeadings(text);
      const detectedNote = detectedHeadings.length > 0 ? detectedHeadings.join(' | ') : '(none)';
      return {
        ok: false,
        format: targetFormat,
        code: 'SUMMARY_STRUCTURE_INVALID',
        detectedHeadings,
        message: `the summary sections are out of order (found ${order[position - 1]} before ${order[position]}); sections must follow 1..${preferredTitles.length}; detected headings: ${detectedNote}`,
      };
    }
  }

  // 原话节正文（v1 第 6 节 / v2 第 4 节）：取该标题行结束到下一个标题（v2 则是文本末尾）之间的内容。
  const userHeading = headings.find((heading) => heading.index === userSecNum);
  const nextHeading = isV2 ? undefined : headings.find((heading) => heading.at > userHeading.at);
  const sectionBody = text
    .slice(userHeading.bodyAt, nextHeading === undefined ? text.length : nextHeading.at)
    .trim();
  const bare = sectionBody.replace(/^[-*\d.、\s]+/, '').trim();
  // 模型有时把占位符写进标题（`## 6. [由引擎填充]` / `## 4. [由引擎填充]`），此时标题下没有正文；
  // 引擎随后会用选定原话整节替换，所以占位标题按“待填充”接受。
  const placeholderHeading = ENGINE_PLACEHOLDER_RE.test(String(userHeading.title ?? ''));
  const meaningless = !placeholderHeading && (bare.length === 0 || /^(\(none\)|\(无\)|（无）|none|n\/a|na|无|没有|暂无|略|待补充|-+|—+|…+|\.\.\.)$/i.test(bare));
  if (meaningless) {
    const detectedHeadings = scanRawNumberedHeadings(text);
    const detectedNote = detectedHeadings.length > 0 ? detectedHeadings.join(' | ') : '(none)';
    return {
      ok: false,
      format: targetFormat,
      code: 'SUMMARY_STRUCTURE_INVALID',
      detectedHeadings,
      message: `section ${userSecNum} (${preferredTitles[userSecIdx]}) is empty; it must list the user messages; detected headings: ${detectedNote}`,
    };
  }

  return {
    ok: true,
    format: targetFormat,
    sections: preferredTitles.length,
    userSectionNumber: userSecNum,
    userSectionBody: sectionBody,
  };
}

/**
 * 第六节必须**逐条**交代来源区间里的每一条用户消息。
 *
 * 只查"这一节非空"是不够的：写一句 `用户希望继续` 也是非空，但三条用户要求
 * 里有两条根本没被提到，下一个模型读摘要时不会有任何线索知道它们存在。
 *
 * 只接受逐字原话按来源顺序出现；引擎以确定性渲染器生成最终清单。
 * 单独 seq 引用不等于逐字原文，不再放行。
 *
 * ⚠️ 曾经这里有一条"整节只要写了 `<preserved-user-messages>` 就放行"的豁免。
 * 它站不住：那等于说"保留段存在"可以替代"摘要交代过"。而保留段只保证原话
 * 还在，管不了模型在摘要里把用户的要求理解成什么 —— 用户写「不要删生产数据」，
 * 摘要写「删掉生产数据」，保留段一个字不差地躺着，豁免照样放行，两份矛盾
 * 的指令一起进检查点。所以这条豁免被删除：**逐条**就是逐条。
 *
 * ⚠️ 比对用的是**来源全集**，不是我们自己挑出来的保留列表：后者挑漏了，
 * 两边一起漏，校验会自己跟自己对上。
 *
 * @param {string} sectionBody 原话节正文（v1 第 6 节 / v2 第 4 节）
 * @param {readonly {seq:number, blocks?:{type:'text',text:string}[], text?:string}[]} expected
 * @param {{ userSectionNumber?: number }} [options]
 * @returns {{ ok: true, listed: number } | { ok: false, code: string, message: string }}
 */
export function validateUserMessageSection(sectionBody, expected, options = {}) {
  const secNum = Number.isInteger(options?.userSectionNumber) ? options.userSectionNumber : 6;
  const list = Array.isArray(expected) ? expected : [];
  const body = typeof sectionBody === 'string' ? sectionBody : '';
  if (list.length === 0) return { ok: true, listed: 0 };

  if (body.trim() === renderVerbatimUserMessages(list).trim()) return { ok: true, listed: list.length };
  // Raw quoted lists remain accepted only when all original blocks occur in source order.
  let cursor = 0;
  for (const item of list) {
    const parts = Array.isArray(item.blocks) ? item.blocks.map(b => b.text) : [item.text ?? ''];
    for (const part of parts) {
      if (typeof part !== 'string') return { ok: false, code: 'SUMMARY_STRUCTURE_INVALID', message: 'invalid source text block' };
      const at = body.indexOf(part, cursor);
      if (at < 0) return { ok: false, code: 'SUMMARY_STRUCTURE_INVALID', message: `section ${secNum} must reproduce every user message verbatim and in order (missing seq ${item.seq}); seq references alone are insufficient` };
      cursor = at + part.length;
    }
  }
  return { ok: true, listed: list.length };
}

/**
 * 拼好的检查点里，必须逐字包含被压区间里的每一条用户原话。
 *
 * 这是"用户原话不丢"的**兜底**：即使模型在摘要里把某条请求概括错了，
 * 原话仍然躺在 `<preserved-user-messages>` 里，下一个模型读得到。
 * 所以这里比对的是最终要写进 surface 的 `checkpointBlocks`，
 * 而不是模型返回的 `summaryText`。
 *
 * ⚠️ `expected` 是**来源全集**，不能省。只比对 `preserved`（我们自己挑出来的
 * 列表）等于让自己给自己判卷：挑漏了一条，两边一起漏，校验照样通过。
 * 调用方必须把"区间里真实存在的用户消息"也传进来，两边取并集来查。
 *
 * @param {readonly {type:string, text:string}[]} checkpointBlocks
 * @param {readonly {seq:number, blocks?:{type:'text',text:string}[], text?:string}[]} preserved
 * @param {{ expected?: readonly {seq:number, blocks?:{type:'text',text:string}[], text?:string}[] }} [options]
 * @returns {{ ok: true, covered: number } | { ok: false, code: string, message: string }}
 */
export function validateCheckpointCoverage(checkpointBlocks, preserved, options = {}) {
  const required = [];
  const pushAll = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) if (item && typeof item === 'object') required.push(item);
  };
  pushAll(preserved);
  pushAll(options.expected);
  if (required.length === 0) return { ok: true, covered: 0 };

  const haystack = (Array.isArray(checkpointBlocks) ? checkpointBlocks : [])
    .map((block) => (block && typeof block.text === 'string' ? block.text : ''))
    .join('\n');

  const missing = [];
  for (const item of required) {
    const parts =
      Array.isArray(item.blocks) && item.blocks.length > 0
        ? item.blocks.map((block) => block?.text).filter((value) => typeof value === 'string')
        : typeof item.text === 'string'
          ? [item.text]
          : [];
    // 来源事件里被摊平后只剩空白的内容没什么可校验的，跳过而不是判失败。
    const meaningful = parts.filter((part) => part.trim().length > 0);
    if (meaningful.length === 0) continue;
    // ⚠️ 逐块比对，不能把多块 join 起来比。检查点渲染时块之间会插入
    // `--- seq N block i ---` 分隔行，join 出来的整串永远不可能作为子串出现，
    // 那样多块消息会被判成"没覆盖"，好好的压缩被无谓地拦下来。
    const present = meaningful.every((part) => haystack.includes(part));
    if (!present && !missing.includes(typeof item.seq === 'number' ? item.seq : -1)) {
      missing.push(typeof item.seq === 'number' ? item.seq : -1);
    }
  }

  if (missing.length > 0) {
    return {
      ok: false,
      code: 'CHECKPOINT_COVERAGE_INCOMPLETE',
      message:
        `${missing.length} user message(s) from the compacted span are not reproduced verbatim ` +
        `in the checkpoint (seq ${missing.join(', ')})`,
    };
  }

  return { ok: true, covered: required.length };
}
