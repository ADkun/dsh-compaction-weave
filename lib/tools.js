// 三个回查工具的注册。
//
// 压缩会把原文从 surface 上换掉，但原文已经落盘（lib/history.js）。这三个
// 工具让模型自己把丢掉的东西捞回来 —— 这是 Claude Code「摘要里带 transcript
// 路径」那条思路在 DSH 里的等价物。
//
// 注册走宿主注入的 `ctx.tools`，不 import `@deepseek-ai/dsh-tools`：
// 插件目录按真实路径解析，裸导入会在加载期失败。

import { CompactionArchive, HISTORY_TOOLS, HISTORY_SNAPSHOT_WARNING } from './history.js';
import { formatInlineDateGrounding } from './date-grounding.js';
import { redactErrorText } from './redact.js';
import { codePointLength, sliceCodePointsStart } from './tool-preview.js';

function formatSafeToolError(error) {
  if (error && typeof error === 'object' && typeof error.code === 'string' && typeof error.syscall === 'string' && (error.path || error.dest)) {
    return `${error.code} (${error.syscall} failed)`;
  }
  const raw = typeof error === 'string' ? error : error?.message ?? String(error ?? 'unknown error');
  return redactErrorText(raw, 0)
    .replace(/`[^`\r\n]*(?:[A-Za-z]:[\\/]|\\\\|\/)[^`\r\n]*`/g, '`<redacted-path>`')
    .replace(/'[^'\r\n]*(?:[A-Za-z]:[\\/]|\\\\|\/)[^'\r\n]*'/g, "'<redacted-path>'")
    .replace(/"[^"\r\n]*(?:[A-Za-z]:[\\/]|\\\\|\/)[^"\r\n]*"/g, '"<redacted-path>"')
    .replace(/[A-Za-z]:[\\/][^\r\n'"`,;()<>|*?\]]*\.[A-Za-z0-9]{1,10}(?=$|[\s'"`,;:\].)])/g, '<redacted-path>')
    .replace(/[A-Za-z]:[\\/][^\r\n'"`,;)}\]]*[\\/][^\s'"`,;)}\]]+/g, '<redacted-path>')
    .replace(/[A-Za-z]:[\\/][^\s'"`,;)}\]]+/g, '<redacted-path>')
    .replace(/\\\\[^\r\n'"`,;()<>|*?\]]*\.[A-Za-z0-9]{1,10}(?=$|[\s'"`,;:\].)])/g, '<redacted-path>')
    .replace(/\\\\[^\r\n'"`,;)}\]]*[\\/][^\s'"`,;)}\]]+/g, '<redacted-path>')
    .replace(/\\\\[^\s'"`,;)}\]]+/g, '<redacted-path>')
    .replace(/(^|[\s'"`(,=])(?!\/\/)\/[^\r\n'"`,;()<>|*?\]]*\.[A-Za-z0-9]{1,10}(?=$|[\s'"`,;:\].)])/g, '$1<redacted-path>')
    .replace(/(^|[\s'"`(,=])(?!\/\/)\/[^\r\n'"`,;)}\]]*\/[^\s'"`,;)}\]]+/g, '$1<redacted-path>')
    .replace(/(^|[\s'"`(,=])(?!\/\/)\/[^\s'"`,;):.\]]+/g, '$1<redacted-path>')
    .slice(0, 500);
}

/**
 * @param {object} ctx
 * @param {Readonly<Record<string, any>>} config
 * @param {CompactionArchive} [archive]
 */
export function registerHistoryTools(ctx, config, archive) {
  const tools = ctx?.tools;
  if (!tools || typeof tools.register !== 'function') return false;
  if (!config?.archiveEnabled) return false;

  const store = archive ?? new CompactionArchive({ root: config?.archiveDir });

  let registered = 0;
  for (const spec of HISTORY_TOOLS) {
    try {
      tools.register({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        // 宿主的 `register()` 强制要求 `output.render` 是函数，否则直接抛
        // `tool "x" must declare output { schema, render, presentationMeta? }`。
        // 少了它三个工具会全部注册失败，而且只在日志里留一行 warn —— 用户
        // 侧表现就是"装了但模型看不到 history_* 工具"。
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : String(value ?? '') }],
        },
        timeoutMs: 15000,
        execute: (args, exec) => runTool(spec.name, store, args ?? {}, exec),
      });
      registered += 1;
    } catch (error) {
      ctx.logger?.warn?.(`[compaction-weave] failed to register ${spec.name}: ${error?.message ?? error}`);
    }
  }

  if (registered > 0) {
    ctx.logger?.info?.(`[compaction-weave] registered ${registered} history tool(s)`);
  }
  return registered === HISTORY_TOOLS.length;
}

async function runTool(toolName, store, args, exec) {
  const sessionId = resolveSessionId(exec);
  if (sessionId === null) {
    return 'history tools are only available inside an agent session.';
  }

  if (toolName === 'history_list') {
    const limit = clampInt(args.limit, 20, 1, 100);
    let spans;
    try { spans = await store.listSpans(sessionId); } catch (error) { return `Archive listing incomplete: ${formatSafeToolError(error)}`; }
    if (spans.length === 0) return 'No archived compaction spans in this session yet.';
    return spans
      .slice(0, limit)
      .map((span) => {
        const parts = [span.compactionId, span.modified ?? '?', `bytes=${span.bytes ?? '?'}`];
        if (Number.isSafeInteger(span.startSeq) && Number.isSafeInteger(span.endSeq)) {
          parts.push(`seq=${span.startSeq}-${span.endSeq}`);
        }
        if (Array.isArray(span.files) && span.files.length > 0) {
          parts.push(`files=${span.files.join(',')}`);
        }
        if (typeof span.label === 'string' && span.label.length > 0) {
          parts.push(`label=${JSON.stringify(span.label)}`);
        }
        return parts.join('  ');
      })
      .join('\n');
  }

  if (toolName === 'history_read') {
    const seqOmitted =
      args.seq === undefined ||
      args.seq === null ||
      (typeof args.seq === 'string' && args.seq.trim().length === 0);
    // Validate `seq` upfront whether `compactionId` is given or omitted.
    if (!seqOmitted && (!Number.isSafeInteger(args.seq) || args.seq < 0)) {
      return 'history_read seq must be a non-negative safe integer.';
    }
    const onlySeq = seqOmitted ? null : args.seq;
    let compactionId = typeof args.compactionId === 'string' ? args.compactionId.trim() : '';
    const raw = args.raw === true;
    const full = args.full === true;
    const hasLineStart = args.lineStart !== undefined && args.lineStart !== null;
    const hasLineEnd = args.lineEnd !== undefined && args.lineEnd !== null;
    const patternOmitted =
      args.pattern === undefined ||
      args.pattern === null ||
      (typeof args.pattern === 'string' && args.pattern.length === 0);
    const hasPattern = !patternOmitted;
    const hasExplicitCharOffset =
      args.charOffset !== undefined &&
      args.charOffset !== null &&
      !(args.charOffset === 0 && !raw);
    const hasExplicitCharLimit =
      args.charLimit !== undefined &&
      args.charLimit !== null &&
      !(args.charLimit === 60000 && !raw);
    const rawAttachmentId = args.attachmentId;
    const attachmentOmitted =
      rawAttachmentId === undefined ||
      rawAttachmentId === null ||
      (typeof rawAttachmentId === 'string' && rawAttachmentId.trim().length === 0);
    if (!attachmentOmitted) {
      if (hasLineStart || hasLineEnd || hasPattern) {
        return 'history_read lineStart/lineEnd/pattern cannot be combined with attachmentId.';
      }
      if (compactionId.length === 0) {
        return 'history_read requires a compactionId when reading an attachmentId (see history_list).';
      }
      try {
        if (typeof rawAttachmentId !== 'string') throw new Error('attachmentId must be a string');
        const attachmentId = rawAttachmentId.trim();
        if (args.rawBase64 !== true && typeof store.inspectAttachment === 'function') {
          const meta = await store.inspectAttachment(sessionId, compactionId, attachmentId, exec?.signal);
          if (meta?.type === 'image') {
            return JSON.stringify({
              ...meta,
              encoding: 'metadata-only',
              note: 'Image base64 payload omitted by default. Pass rawBase64: true with the same compactionId and attachmentId if raw base64 chunks are explicitly required.',
            });
          }
        }
        return JSON.stringify(await store.readAttachment(sessionId, compactionId, attachmentId, args.byteOffset ?? 0, args.byteLimit ?? 32768, exec?.signal));
      } catch (error) { return `Cannot read archived attachment: ${formatSafeToolError(error)}`; }
    }
    if (compactionId.length === 0 && onlySeq === null) {
      return 'history_read requires a compactionId (or a seq to locate its archived span; see history_list).';
    }
    const hasSliceArgs = hasLineStart || hasLineEnd || hasPattern;
    if (hasSliceArgs) {
      const sliceError = validateSliceArgs({
        onlySeq,
        raw,
        hasCharOffset: hasExplicitCharOffset,
        hasCharLimit: hasExplicitCharLimit,
        hasLineStart,
        hasLineEnd,
        hasPattern,
        lineStart: args.lineStart,
        lineEnd: args.lineEnd,
        pattern: args.pattern,
      });
      if (sliceError) return sliceError;
    }
    // `raw` 一定要分页：结构化原文没有体积上限，一次全给会直接把上下文撑爆。
    const limit = raw
      ? clampInt(args.limit, 20, 1, RAW_PAGE_LIMIT)
      : clampInt(args.limit, 40, 1, 200);
    let result;
    if (compactionId.length === 0) {
      let located;
      try {
        if (typeof store.findSpanBySeq === 'function') {
          located = await store.findSpanBySeq(sessionId, onlySeq);
        } else {
          const spans = await store.listSpans(sessionId);
          const unreadable = [];
          located = { found: false, unreadable };
          for (const span of spans) {
            if (span.present === false) {
              unreadable.push({ compactionId: span.compactionId, reason: 'missing' });
              continue;
            }
            const spanRes = await store.readSpan(sessionId, span.compactionId);
            if (!spanRes?.ok) {
              unreadable.push({ compactionId: span.compactionId, reason: spanRes?.reason ?? 'unknown' });
            }
            if (Array.isArray(spanRes?.entries) && spanRes.entries.some((entry) => entry?.seq === onlySeq)) {
              located = { found: true, compactionId: span.compactionId, result: spanRes, unreadable };
              break;
            }
          }
        }
      } catch (error) {
        return `Cannot locate seq ${onlySeq}: ${formatSafeToolError(error)}`;
      }
      if (!located?.found) {
        const unreadable = Array.isArray(located?.unreadable) ? located.unreadable : [];
        const caveat = unreadable.length === 0
          ? ''
          : `\n\n⚠️ ${unreadable.length} archived span(s) could not be read completely (${unreadable
              .map((item) => `${item.compactionId}: ${formatSafeToolError(item.reason)}`)
              .join(', ')}); seq ${onlySeq} may exist in the unreadable part.`;
        return `No archived span contains seq ${onlySeq} (see history_list).${caveat}`;
      }
      compactionId = located.compactionId;
      result = located.result;
    } else {
      try {
        result = await store.readSpan(sessionId, compactionId);
      } catch (error) {
        return `Cannot read ${compactionId}: ${formatSafeToolError(error)}`;
      }
    }
    const entries = Array.isArray(result?.entries) ? result.entries : [];
    // ⚠️ 归档不完整时必须**说出来**，不能只给能读到的那部分。
    // 回查的人是在补记忆，他不知道原文有多少条；悄悄少几条，他就会把"部分"
    // 当"全部"，比直接报错危险得多。
    const warning = result?.ok ? '' : formatDamage(compactionId, result);
    if (entries.length === 0) {
      return warning.length > 0 ? warning : `No entries found for ${compactionId}.`;
    }

    if (onlySeq !== null) {
      const matched = entries.filter((entry) => entry?.seq === onlySeq);
      if (matched.length === 0) {
        const available = entries.map((entry) => entry?.seq).filter((seq) => typeof seq === 'number');
        const range = available.length === 0 ? '?' : `${Math.min(...available)}..${Math.max(...available)}`;
        return `No entry with seq ${onlySeq} in ${compactionId} (this span holds seq ${range}; ${entries.length} entries).${warning}`;
      }
      const entry = matched[0];
      if (hasSliceArgs) {
        return formatSlicedEntry(entry, {
          compactionId,
          seq: onlySeq,
          totalEntries: entries.length,
          warning,
          lineStart: hasLineStart ? args.lineStart : null,
          lineEnd: hasLineEnd ? args.lineEnd : null,
          pattern: hasPattern ? args.pattern : null,
        });
      }
      const json = JSON.stringify(entry);
      if (raw || json.length > 60000 || hasExplicitCharOffset || hasExplicitCharLimit) {
        const offset = clampInt(args.charOffset, 0, 0, json.length);
        const length = clampInt(args.charLimit, 60000, 1, 60000);
        const next = Math.min(offset + length, json.length);
        // Valid JSON envelope at every page boundary, even in the middle of a record.
        return JSON.stringify({ compactionId, seq: onlySeq, verified: result.ok === true, warning, snapshotKind:'historical-session-event',currentFileVersion:'not-checked',snapshotWarning:HISTORY_SNAPSHOT_WARNING, encoding: 'JSON text; concatenate jsonChunk values then JSON.parse', charOffset: offset, totalChars: json.length, nextCharOffset: next < json.length ? next : null, jsonChunk: json.slice(offset, next) });
      }
      return `${HISTORY_SNAPSHOT_WARNING}\n\n${warning}# ${compactionId} seq ${onlySeq} (1 of ${entries.length} entries)\n\n${formatEntry(entry, { compactionId, raw, full })}`;
    }

    const offset = clampInt(args.offset, 0, 0, 100000);
    const page = entries.slice(offset, offset + limit);
    if (page.length === 0) {
      return `No entries for ${compactionId} at offset ${offset} (total ${entries.length}).${warning}`;
    }
    const header = `${HISTORY_SNAPSHOT_WARNING}\n\n# ${compactionId} (entries ${offset + 1}-${offset + page.length} of ${entries.length})${raw ? ' [raw]' : ''}`;
    const rendered = [];
    let chars = 0;
    for (const entry of page) {
      const text = formatEntry(entry, { compactionId, raw, full });
      if (text.length > RAW_CHAR_BUDGET) {
        rendered.push(`Entry seq ${entry.seq} exceeds the page budget. Read history_read compactionId=${compactionId} seq=${entry.seq} raw=true charOffset=0 charLimit=60000 and follow nextCharOffset; no record has been cut.`);
      } else if (chars + text.length <= RAW_CHAR_BUDGET) {
        rendered.push(text); chars += text.length;
      } else break;
    }
    const nextOffset = offset + rendered.length;
    const more = nextOffset < entries.length ? `\n\nNext page: offset=${nextOffset} (whole records only).` : '';
    return `${warning}${header}\n\n${rendered.join('\n\n')}${more}`;
  }

  if (toolName === 'history_search') {
    const query = typeof args.query === 'string' ? args.query : '';
    if (query.trim().length === 0) return 'history_search requires a non-empty query.';
    const limit = clampInt(args.limit, 20, 1, 100);
    let result;
    try { result = await store.search(sessionId, query, { limit }); } catch (error) { return `Archive search incomplete: ${formatSafeToolError(error)}. The query may exist in unreadable history.`; }
    const hits = Array.isArray(result?.hits) ? result.hits : Array.isArray(result) ? result : [];
    // ⚠️ "没搜到"只有在**所有归档都完整读进来**时才能当结论。
    // 有归档读不完整时，那一段里完全可能就有这条 —— 此时说
    // `No archived span contains "X"` 是在用一个更糟的错误回答
    // 用户的补记忆请求：他会以为这条约束从来没存在过。
    const unreadable = Array.isArray(result?.unreadable) ? result.unreadable : [];
    const caveat = unreadable.length === 0
      ? ''
      : `\n\n⚠️ ${unreadable.length} archived span(s) could not be read completely (${unreadable
          .map((item) => `${item.compactionId}: ${formatSafeToolError(item.reason)}`)
          .join(', ')}); the query may exist in the unreadable part.`;
    if (hits.length === 0) {
      return unreadable.length === 0
        ? `No archived span contains "${query}".`
        : `No readable archived span contains "${query}".${caveat}`;
    }
    return (
      hits
        .map((hit) => {
          const mark = hit.incomplete ? ' ⚠️(incomplete archive)' : '';
          const updateTag = hit.newerUpdate ? ' [newer update]' : '';
          const hintTag =
            typeof hit.contextHint === 'string' && hit.contextHint.length > 0
              ? ` (context: ${hit.contextHint})`
              : '';
          return `[${hit.compactionId} seq=${hit.seq ?? '?'} ${hit.role ?? ''}]${mark}${updateTag} ${hit.excerpt}${hintTag}`;
        })
        .join('\n\n') + caveat
    );
  }

  return `Unknown tool: ${toolName}`;
}

function resolveSessionId(exec) {
  const candidates = [
    exec?.session?.id,
    exec?.agent?.session?.id,
    exec?.context?.session?.id,
    exec?.sessionId,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

function formatEntry(entry, options = {}) {
  const seq = entry?.seq ?? '?';
  const type = entry?.type ?? 'event';
  const text = typeof entry?.text === 'string' && entry.text.length > 0 ? entry.text : '(no textual content)';
  const extra = [];
  // 工具调用与结果必须能重新配对：压缩之后 surface 上已经没有原始事件，
  // 归档里只留一句 `[tool-call foo]` 的话，"这次调用返回了什么"就永久丢失了。
  if (Array.isArray(entry?.tool)) {
    for (const ref of entry.tool) {
      if (!ref || typeof ref !== 'object') continue;
      const id = ref.callId ?? '?';
      if (ref.kind === 'call') extra.push(`tool-call ${ref.name ?? '?'} id=${id}`);
      else if (ref.kind === 'result') extra.push(`tool-result id=${id}`);
    }
  }
  // 非文本块（图片 / reasoning / 附件）在 `text` 里只剩占位符，
  // 这里把它们的真实结构列出来，否则"原文"其实缺了这些内容却看不出来。
  if (Array.isArray(entry?.blocks)) {
    for (const block of entry.blocks) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text') continue;
      const detail = nonTextSummary(block, { ...options, seq });
      if (detail !== null) extra.push(detail);
    }
  }
  const grounding = formatInlineDateGrounding(entry?.text ?? '', entry?.event?.time ?? entry?.time, options);
  if (grounding) extra.push(`date-grounding: ${grounding}`);
  const meta = extra.length === 0 ? '' : `\n(${extra.join('; ')})`;
  const head = `--- seq ${seq} [${type}] ---\n${text}${meta}`;
  return options.raw === true ? `${head}\n${rawRecord(entry)}` : head;
}

/** 默认视图里 reasoning 正文最多内联这么多字符，超出的走 `seq=` 精确读取。 */
const INLINE_TEXT_LIMIT = 1000;
/** `raw: true` 时一次最多返回这么多条 —— 结构化原文没有体积上限，必须设桩。 */
const RAW_PAGE_LIMIT = 20;
/** `raw: true` 时单次响应的结构化 JSON 总字符预算。 */
const RAW_CHAR_BUDGET = 120000;

const SLICE_MAX_LINES = 200;
const SLICE_MAX_CHARS = 16000;
const SLICE_SINGLE_LINE_MAX_CHARS = 4000;
const PATTERN_MAX_LENGTH = 200;
const PATTERN_CONTEXT_LINES = 2;
const PATTERN_MAX_HITS = 20;
const PATTERN_MAX_SCAN_LINES = 50000;
const PATTERN_MAX_SCAN_CHARS = 4 * 1024 * 1024;
const PATTERN_MAX_RESPONSE_CHARS = 16000;

function validateSliceArgs({
  onlySeq,
  raw,
  hasCharOffset,
  hasCharLimit,
  hasLineStart,
  hasLineEnd,
  hasPattern,
  lineStart,
  lineEnd,
  pattern,
}) {
  if (onlySeq === null) {
    return 'history_read lineStart/lineEnd/pattern require a target seq.';
  }
  if (raw) {
    return 'history_read lineStart/lineEnd/pattern cannot be combined with raw=true.';
  }
  if (hasCharOffset || hasCharLimit) {
    return 'history_read lineStart/lineEnd/pattern cannot be combined with charOffset or charLimit.';
  }
  if (hasLineStart && (!Number.isSafeInteger(lineStart) || lineStart < 1)) {
    return 'history_read lineStart must be a positive safe integer (>= 1).';
  }
  if (hasLineEnd && (!Number.isSafeInteger(lineEnd) || lineEnd < 1)) {
    return 'history_read lineEnd must be a positive safe integer (>= 1).';
  }
  if (hasLineStart && hasLineEnd && lineEnd < lineStart) {
    return 'history_read lineEnd must be greater than or equal to lineStart.';
  }
  if (hasPattern) {
    if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > PATTERN_MAX_LENGTH) {
      return `history_read pattern must be a non-empty string up to ${PATTERN_MAX_LENGTH} characters.`;
    }
  }
  return null;
}

function splitEntryPhysicalLines(rawText) {
  if (typeof rawText !== 'string' || rawText.length === 0) return [];
  const raw = rawText.split('\n');
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i].endsWith('\r')) raw[i] = raw[i].slice(0, -1);
  }
  return raw;
}

function clipSliceLine(lineText, lineNo, maxCodePoints = SLICE_SINGLE_LINE_MAX_CHARS) {
  const cpLen = codePointLength(lineText);
  if (cpLen <= maxCodePoints) return lineText;
  const prefix = sliceCodePointsStart(lineText, maxCodePoints);
  return `${prefix}... (+${cpLen - maxCodePoints} chars omitted on L${lineNo})`;
}

function formatSlicedEntry(entry, { compactionId, seq, totalEntries, warning, lineStart, lineEnd, pattern }) {
  const type = entry?.type ?? 'event';
  const lines = splitEntryPhysicalLines(typeof entry?.text === 'string' ? entry.text : '');
  const totalLines = lines.length;
  const start = lineStart ?? 1;

  if (totalLines === 0) {
    return `${HISTORY_SNAPSHOT_WARNING}\n\n${warning}# ${compactionId} seq ${seq} [${type}] (1 of ${totalEntries} entries; 0 physical lines)\n\n(entry has no textual lines to slice).`;
  }
  if (start > totalLines) {
    return `${HISTORY_SNAPSHOT_WARNING}\n\n${warning}# ${compactionId} seq ${seq} [${type}] (1 of ${totalEntries} entries; ${totalLines} physical lines)\n\nRequested lineStart=${start} exceeds totalLines=${totalLines} (nextLineStart=null).`;
  }

  if (typeof pattern === 'string' && pattern.length > 0) {
    return formatPatternSlicedEntry({
      lines,
      totalLines,
      compactionId,
      seq,
      type,
      totalEntries,
      warning,
      scanStart: start,
      scanEnd: Math.min(lineEnd ?? totalLines, totalLines),
      pattern,
    });
  }

  const requestedEnd = Math.min(lineEnd ?? totalLines, totalLines);
  const maxEndByCount = Math.min(requestedEnd, start + SLICE_MAX_LINES - 1);
  const rendered = [];
  let bodyChars = 0;
  for (let lineNo = start; lineNo <= maxEndByCount; lineNo += 1) {
    const row = `L${lineNo}: ${clipSliceLine(lines[lineNo - 1], lineNo)}`;
    const sep = rendered.length > 0 ? 1 : 0;
    if (rendered.length > 0 && bodyChars + sep + row.length > SLICE_MAX_CHARS) break;
    rendered.push(row);
    bodyChars += sep + row.length;
  }

  const actualEnd = start + rendered.length - 1;
  const truncated = actualEnd < requestedEnd;
  const nextLineStart = actualEnd < totalLines ? actualEnd + 1 : null;
  const metaParts = [`lines ${start}-${actualEnd} of ${totalLines} (1-based physical lines)`];
  if (truncated) metaParts.push('truncated=true');
  metaParts.push(nextLineStart !== null ? `nextLineStart=${nextLineStart}` : 'nextLineStart=null');
  const header = `# ${compactionId} seq ${seq} [${type}] ${metaParts.join(' | ')} (1 of ${totalEntries} entries)`;
  const footer =
    nextLineStart !== null
      ? `\n\nNext slice: history_read({ compactionId: ${JSON.stringify(compactionId)}, seq: ${seq}, lineStart: ${nextLineStart} })`
      : '';
  return `${HISTORY_SNAPSHOT_WARNING}\n\n${warning}${header}\n\n${rendered.join('\n')}${footer}`;
}

function formatPatternSlicedEntry({
  lines,
  totalLines,
  compactionId,
  seq,
  type,
  totalEntries,
  warning,
  scanStart,
  scanEnd,
  pattern,
}) {
  const needleLower = pattern.toLowerCase();
  const hits = [];
  let scannedLines = 0;
  let scannedChars = 0;
  let scanStoppedAt = null;
  let hitCappedAt = null;

  for (let lineNo = scanStart; lineNo <= scanEnd; lineNo += 1) {
    const raw = lines[lineNo - 1];
    if (scannedLines >= PATTERN_MAX_SCAN_LINES || (scannedLines > 0 && scannedChars + raw.length > PATTERN_MAX_SCAN_CHARS)) {
      scanStoppedAt = lineNo;
      break;
    }
    scannedLines += 1;
    scannedChars += raw.length;
    if (raw.toLowerCase().includes(needleLower)) {
      hits.push(lineNo);
      if (hits.length >= PATTERN_MAX_HITS) {
        if (lineNo < scanEnd) hitCappedAt = lineNo;
        break;
      }
    }
  }

  let nextLineStart = null;
  if (scanStoppedAt !== null) nextLineStart = scanStoppedAt;
  else if (hitCappedAt !== null) nextLineStart = hitCappedAt + 1;
  else if (scanEnd < totalLines) nextLineStart = scanEnd + 1;

  if (hits.length === 0) {
    const meta = `pattern=${JSON.stringify(pattern)} | scanned lines ${scanStart}-${scanStoppedAt !== null ? scanStoppedAt - 1 : scanEnd} of ${totalLines} | 0 hits | nextLineStart=${nextLineStart ?? 'null'}`;
    const header = `# ${compactionId} seq ${seq} [${type}] ${meta} (1 of ${totalEntries} entries)`;
    const nextHint =
      nextLineStart !== null
        ? `\n\nNext slice: history_read({ compactionId: ${JSON.stringify(compactionId)}, seq: ${seq}, pattern: ${JSON.stringify(pattern)}, lineStart: ${nextLineStart} })`
        : '';
    return `${HISTORY_SNAPSHOT_WARNING}\n\n${warning}${header}\n\nNo lines contained literal ${JSON.stringify(pattern)} in scanned range.${nextHint}`;
  }

  const hunks = [];
  for (const hitLine of hits) {
    const winStart = Math.max(scanStart, hitLine - PATTERN_CONTEXT_LINES);
    const winEnd = Math.min(scanEnd, hitLine + PATTERN_CONTEXT_LINES);
    const prev = hunks[hunks.length - 1];
    if (prev && winStart <= prev.end + 1) {
      prev.end = Math.max(prev.end, winEnd);
      prev.matchSet.add(hitLine);
    } else {
      hunks.push({ start: winStart, end: winEnd, matchSet: new Set([hitLine]) });
    }
  }

  const renderedHunks = [];
  let totalChars = 0;
  let omittedHunkStart = null;
  for (const hunk of hunks) {
    const hunkRows = [];
    for (let lineNo = hunk.start; lineNo <= hunk.end; lineNo += 1) {
      const marker = hunk.matchSet.has(lineNo) ? '*' : '';
      hunkRows.push(`L${lineNo}${marker}: ${clipSliceLine(lines[lineNo - 1], lineNo)}`);
    }
    const block = hunkRows.join('\n');
    const sep = renderedHunks.length > 0 ? 5 : 0; // '\n---\n'
    if (renderedHunks.length > 0 && totalChars + sep + block.length > PATTERN_MAX_RESPONSE_CHARS) {
      omittedHunkStart = hunk.start;
      break;
    }
    if (renderedHunks.length === 0 && block.length > PATTERN_MAX_RESPONSE_CHARS) {
      // Keep matching lines inside tight budget if full ±2 context exceeds cap.
      const compactRows = [];
      let compactChars = 0;
      for (const hitLine of Array.from(hunk.matchSet).sort((a, b) => a - b)) {
        const row = `L${hitLine}*: ${clipSliceLine(lines[hitLine - 1], hitLine)}`;
        if (compactRows.length > 0 && compactChars + 1 + row.length > PATTERN_MAX_RESPONSE_CHARS) {
          omittedHunkStart = hitLine;
          break;
        }
        compactRows.push(row);
        compactChars += (compactRows.length > 1 ? 1 : 0) + row.length;
      }
      renderedHunks.push(compactRows.join('\n'));
      totalChars += compactChars;
      if (omittedHunkStart !== null) break;
    } else {
      renderedHunks.push(block);
      totalChars += sep + block.length;
    }
  }

  if (omittedHunkStart !== null) {
    nextLineStart = nextLineStart !== null ? Math.min(nextLineStart, omittedHunkStart) : omittedHunkStart;
  }

  const meta = `pattern=${JSON.stringify(pattern)} | hits=${hits.length}${hitCappedAt !== null ? ` (capped at ${PATTERN_MAX_HITS})` : ''} | lines 1..${totalLines} | nextLineStart=${nextLineStart ?? 'null'}`;
  const header = `# ${compactionId} seq ${seq} [${type}] ${meta} (1 of ${totalEntries} entries)`;
  const nextHint =
    nextLineStart !== null
      ? `\n\nNext slice: history_read({ compactionId: ${JSON.stringify(compactionId)}, seq: ${seq}, pattern: ${JSON.stringify(pattern)}, lineStart: ${nextLineStart} })`
      : '';
  return `${HISTORY_SNAPSHOT_WARNING}\n\n${warning}${header}\n\n${renderedHunks.join('\n---\n')}${nextHint}`;
}

/**
 * 给非文本块一句能追溯的摘要（类型 + 关键定位字段 + 可回查正文）。
 *
 * ⚠️ 两条历史教训都写在这里：
 * 1. 宿主的 `ImageBlock` 是 `{ type:'image', attachment: {...} }`，真实引用在
 *    **`block.attachment`** 下；只查顶层字段会让一张图退化成 `non-text block: image`，
 *    回查的人拿着这句话既找不到文件、也不知道它多大。
 * 2. `ReasoningBlock` 的正文就在 `block.text`，以前被换成 `text=23 chars` ——
 *    推理内容恰恰是回查时最需要的一句"模型当时怎么想的"，只给长度等于丢失。
 *
 * 顶层字段仍然照旧输出（有些插件把 `mimeType`/`url` 直接写在块顶上），
 * 所以老的断言形状不变；附件字段随后追加，长度/尺寸用数字原样给。
 *
 * @param {object} block
 * @param {{ compactionId?: string, seq?: number|string, full?: boolean }} [options]
 * @returns {string|null}
 */
function nonTextSummary(block, options = {}) {
  const type = typeof block.type === 'string' ? block.type : 'block';
  const bits = [];
  for (const key of ['mimeType', 'mediaType', 'url', 'path', 'filename', 'name', 'attachmentId', 'id']) {
    const value = block[key];
    if (typeof value === 'string' && value.length > 0) bits.push(`${key}=${value}`);
  }

  // 宿主规范：图片/文件的真实引用在 `block.attachment` 下。
  const attachment = block.attachment;
  if (attachment !== null && typeof attachment === 'object' && !Array.isArray(attachment)) {
    for (const key of ['attachmentId', 'mediaType', 'name', 'bytes', 'width', 'height']) {
      const value = attachment[key];
      if (typeof value === 'string' && value.length > 0) bits.push(`attachment.${key}=${value}`);
      else if (typeof value === 'number' && Number.isFinite(value)) bits.push(`attachment.${key}=${value}`);
    }
  }

  // 正文必须给出来（reasoning 的思维链、附件的提取文本都在这里）。
  // 只给长度是 V8-09 的原始形态：回查的人拿不到内容，等于没归档。
  if (typeof block.text === 'string' && block.text.length > 0) {
    const text = block.text;
    if (options.full === true || text.length <= INLINE_TEXT_LIMIT) {
      bits.push(`text=${JSON.stringify(text)}`);
    } else {
      // 截断时必须给**精确读取入口**，否则"给个长度"这件事只是换了个说法。
      const pointer = options.compactionId
        ? ` (full text: history_read compactionId=${options.compactionId} seq=${options.seq} full=true)`
        : '';
      bits.push(`text=${JSON.stringify(text.slice(0, INLINE_TEXT_LIMIT))}+${text.length - INLINE_TEXT_LIMIT} more chars${pointer}`);
    }
  }

  return bits.length === 0 ? `non-text block: ${type}` : `non-text block: ${type} (${bits.join(', ')})`;
}

/**
 * 一条归档记录的完整结构化形态（含 `blocks` / `source` / `tool`）。
 * 用缩进 JSON 输出，便于回查时逐字段核对，而不是只看到被 formatEntry 压平的那一行。
 */
function rawRecord(entry) {
  const record = { seq: entry?.seq ?? null, type: entry?.type ?? null, role: entry?.role ?? null };
  if (entry?.blocks !== undefined) record.blocks = entry.blocks;
  if (entry?.source !== undefined) record.source = entry.source;
  if (entry?.event !== undefined) record.event = entry.event;
  if (entry?.tool !== undefined) record.tool = entry.tool;
  if (typeof entry?.text === 'string') record.text = entry.text;
  return '```json\n' + JSON.stringify(record, null, 2) + '\n```';
}

/**
 * 把 `readSpan` 的损坏状态翻译成给人看的一句话。
 * 每种原因都要说清"缺的是什么"，而不是统一一句"读取失败"。
 */
function formatDamage(compactionId, result) {
  const reason = result?.reason;
  const head = `⚠️ Archive ${compactionId} is INCOMPLETE — the text below is only part of the original span.\n`;
  if (reason === 'missing') return `${head}The file does not exist (it may have been deleted or never written).\n\n`;
  if (reason === 'unreadable') return `${head}The file exists but could not be read (permissions or I/O error).\n\n`;
  if (reason === 'damaged') {
    const lines = Array.isArray(result?.damaged) ? result.damaged.slice(0, 20).join(', ') : '?';
    return `${head}${result.damaged?.length ?? '?'} line(s) are not valid JSON and were skipped (line ${lines}).\n\n`;
  }
  if (reason === 'truncated') {
    return `${head}The file records ${result.expected} entries but only ${result.actual} are present — it was cut short.\n\n`;
  }
  if (reason === 'checksum') {
    return `${head}Entries do not match the checksum in the header — the content was modified after it was written.\n\n`;
  }
  if (reason === 'version') {
    return `${head}The header declares format version ${String(result?.actual)} but this build reads version ${String(result?.expected)} — the file may come from a different release, so its fields cannot be interpreted safely.\n\n`;
  }
  if (reason === 'identity') {
    return `${head}The header says this span belongs to ${String(result?.actual?.sessionId)}/${String(result?.actual?.compactionId)}, not to the span you asked for (${String(result?.expected?.sessionId)}/${String(result?.expected?.compactionId)}) — the file was moved or renamed.\n\n`;
  }
  if (reason === 'bytes') {
    return `${head}The header records ${String(result?.expected)} bytes but the entries occupy ${String(result?.actual)} — the body was rewritten.\n\n`;
  }
  return `${head}No integrity header is present, so completeness cannot be verified.\n\n`;
}

function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const v = Math.round(value);
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

/**
 * 只给测试用的入口。三个 handler 是纯函数（store, args, exec → string），
 * 直接单测比去合成一个宿主 tools 服务靠谱得多 —— 后者测的是桩，不是逻辑。
 */
export const __test = { runTool };
