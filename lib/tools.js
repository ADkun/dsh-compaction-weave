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
import { codePointLength, sliceCodePointsEnd, sliceCodePointsStart } from './tool-preview.js';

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
  const recallTracker = createTurnRecallTracker();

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
        execute: (args, exec) => runTool(spec.name, store, args ?? {}, exec, recallTracker),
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

const HISTORY_TOOL_NAMES = new Set(HISTORY_TOOLS.map((spec) => spec.name));
const MAX_TRACKED_SESSIONS = 256;
const DEFAULT_TURN_IDLE_RESET_MS = 30000;
const MAX_SESSION_SCAN_EVENTS = 2048;

function resolveSessionObject(exec) {
  for (const cand of [exec?.session, exec?.agent?.session, exec?.context?.session]) {
    if (cand && typeof cand === 'object') return cand;
  }
  return null;
}

function resolveSessionBounds(session) {
  if (!session || typeof session !== 'object') return { count: 0, getAt: null };
  if (typeof session.eventAt === 'function' && Number.isSafeInteger(session.seq) && session.seq >= 0) {
    return { count: session.seq, getAt: (i) => session.eventAt(i) };
  }
  if (Array.isArray(session.events)) {
    return { count: session.events.length, getAt: (i) => session.events[i] };
  }
  return { count: 0, getAt: null };
}

function resolveLatestSessionSeq(session) {
  const { count, getAt } = resolveSessionBounds(session);
  if (!getAt || count <= 0) return null;
  const ev = getAt(count - 1);
  if (ev && Number.isSafeInteger(ev.seq)) return ev.seq;
  return count - 1;
}

function resolveTurnKey(exec, session) {
  if (typeof exec?.turn === 'string' && exec.turn.trim().length > 0) return `turn:${exec.turn.trim()}`;
  if (Number.isSafeInteger(exec?.turn)) return `turn:${exec.turn}`;
  if (typeof exec?.turnId === 'string' && exec.turnId.trim().length > 0) return `turnId:${exec.turnId.trim()}`;
  if (Number.isSafeInteger(exec?.turnId)) return `turnId:${exec.turnId}`;
  const { count, getAt } = resolveSessionBounds(session);
  if (!getAt || count <= 0) return null;
  const minIdx = Math.max(0, count - MAX_SESSION_SCAN_EVENTS);
  for (let i = count - 1; i >= minIdx; i -= 1) {
    const ev = getAt(i);
    if (ev?.type === 'user/message') {
      return `user:${Number.isSafeInteger(ev.seq) ? ev.seq : i}`;
    }
  }
  return null;
}

function resolveArchiveVersion(session) {
  if (Number.isSafeInteger(session?.surface?.replaceGeneration)) {
    return `gen:${session.surface.replaceGeneration}`;
  }
  const { count, getAt } = resolveSessionBounds(session);
  if (getAt && count > 0) {
    const minIdx = Math.max(0, count - 512);
    for (let i = count - 1; i >= minIdx; i -= 1) {
      const ev = getAt(i);
      if (ev?.type === 'compaction/end') {
        return `cmp:${Number.isSafeInteger(ev.seq) ? ev.seq : i}`;
      }
    }
  }
  return 'gen:0';
}

function extractNonHistoryToolNameFromEvent(ev) {
  if (!ev || typeof ev !== 'object') return false;
  if (ev.type === 'tool/call' || ev.type === 'tool/result') {
    const name = ev.data?.name ?? ev.data?.toolName ?? ev.name ?? ev.toolName;
    if (typeof name === 'string' && name.length > 0) {
      return !HISTORY_TOOL_NAMES.has(name);
    }
    return false;
  }
  if (ev.type === 'assistant/message') {
    const blocks = Array.isArray(ev.data?.message?.content)
      ? ev.data.message.content
      : Array.isArray(ev.blocks)
        ? ev.blocks
        : null;
    if (blocks) {
      for (const blk of blocks) {
        if (!blk || typeof blk !== 'object') continue;
        if ((blk.type === 'tool-call' || blk.type === 'tool_use' || blk.type === 'toolCall') && typeof blk.name === 'string' && blk.name.length > 0) {
          if (!HISTORY_TOOL_NAMES.has(blk.name)) return true;
        }
      }
    }
  }
  return false;
}

function hasNonHistoryToolActivitySince(session, lastEventSeq) {
  if (!Number.isSafeInteger(lastEventSeq)) return false;
  const { count, getAt } = resolveSessionBounds(session);
  if (!getAt || count <= 0) return false;
  const minIdx = Math.max(0, count - 512);
  for (let i = count - 1; i >= minIdx; i -= 1) {
    const ev = getAt(i);
    if (!ev) continue;
    const seq = Number.isSafeInteger(ev.seq) ? ev.seq : i;
    if (seq <= lastEventSeq) break;
    if (extractNonHistoryToolNameFromEvent(ev)) return true;
  }
  return false;
}

const SEARCH_MAX_QUERIES = 6;

function normalizeSearchQueryArgs(args) {
  const a = args && typeof args === 'object' ? args : {};
  const hasQuery = a.query !== undefined && a.query !== null;
  const hasQueries = a.queries !== undefined && a.queries !== null;
  if (hasQuery && hasQueries) {
    return { ok: false, queries: [], canonicalKeys: [], error: 'history_search cannot combine query and queries.' };
  }
  if (!hasQuery && !hasQueries) {
    return { ok: false, queries: [], canonicalKeys: [], error: 'history_search requires query or non-empty queries.' };
  }
  let rawList;
  if (hasQuery) {
    if (typeof a.query !== 'string' || a.query.trim().length === 0) {
      return { ok: false, queries: [], canonicalKeys: [], error: 'history_search requires a non-empty query.' };
    }
    rawList = [a.query];
  } else {
    if (!Array.isArray(a.queries) || a.queries.length === 0) {
      return {
        ok: false,
        queries: [],
        canonicalKeys: [],
        error: 'history_search queries must be a non-empty array of 1..6 strings.',
      };
    }
    if (a.queries.length > SEARCH_MAX_QUERIES) {
      return {
        ok: false,
        queries: [],
        canonicalKeys: [],
        error: `history_search queries accepts at most ${SEARCH_MAX_QUERIES} queries.`,
      };
    }
    rawList = a.queries;
  }
  const queries = [];
  const canonicalKeys = [];
  const seen = new Set();
  for (const item of rawList) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      return { ok: false, queries: [], canonicalKeys: [], error: 'history_search queries must contain non-blank strings.' };
    }
    const normalized = item.trim().replace(/\s+/g, ' ');
    const canonical = normalized.toLowerCase();
    if (!seen.has(canonical)) {
      seen.add(canonical);
      queries.push(normalized);
      canonicalKeys.push(canonical);
    }
  }
  return { ok: true, queries, canonicalKeys, error: null };
}

function normalizeSearchOrderArg(rawOrder) {
  if (rawOrder === undefined || rawOrder === null) {
    return { ok: true, order: 'relevance', error: null };
  }
  if (typeof rawOrder !== 'string') {
    return { ok: false, order: 'relevance', error: 'history_search order must be "relevance" or "chronological".' };
  }
  const trimmed = rawOrder.trim();
  if (trimmed === '' || trimmed === 'relevance') {
    return { ok: true, order: 'relevance', error: null };
  }
  if (trimmed === 'chronological') {
    return { ok: true, order: 'chronological', error: null };
  }
  return { ok: false, order: 'relevance', error: 'history_search order must be "relevance" or "chronological".' };
}

function normalizeRecallCallSignature(toolName, args, archiveVersion) {
  const a = args && typeof args === 'object' ? args : {};
  if (toolName === 'history_list') {
    return `${archiveVersion}|history_list|${JSON.stringify({ limit: clampInt(a.limit, 20, 1, 100) })}`;
  }
  if (toolName === 'history_search') {
    const parsed = normalizeSearchQueryArgs(a);
    const parsedOrder = normalizeSearchOrderArg(a.order);
    const canonicalQueries = parsed.ok
      ? parsed.canonicalKeys
      : (a.queries !== undefined ? a.queries : a.query !== undefined ? [String(a.query)] : []);
    return `${archiveVersion}|history_search|${JSON.stringify({
      queries: canonicalQueries,
      order: parsedOrder.ok ? parsedOrder.order : String(a.order),
      limit: clampInt(a.limit, 20, 1, 100),
      contextChars: a.contextChars !== undefined && a.contextChars !== null ? clampInt(a.contextChars, 240, 120, 1200) : null,
      inlineShortEntries: a.inlineShortEntries !== false,
    })}`;
  }
  if (toolName === 'history_read') {
    let seqs = null;
    if (Array.isArray(a.seqs) && a.seqs.length > 0) {
      const seen = new Set();
      seqs = [];
      for (const s of a.seqs) {
        if (Number.isSafeInteger(s) && s >= 0 && !seen.has(s)) {
          seen.add(s);
          seqs.push(s);
        }
      }
      if (seqs.length === 0) seqs = null;
    }
    const raw = a.raw === true;
    return `${archiveVersion}|history_read|${JSON.stringify({
      compactionId: typeof a.compactionId === 'string' ? a.compactionId.trim() : '',
      seq: Number.isSafeInteger(a.seq) && a.seq >= 0 ? a.seq : null,
      seqs,
      attachmentId: typeof a.attachmentId === 'string' && a.attachmentId.trim() ? a.attachmentId.trim() : null,
      rawBase64: a.rawBase64 === true,
      byteOffset: a.byteOffset === undefined ? 0 : a.byteOffset,
      byteLimit: a.byteLimit === undefined ? 32768 : a.byteLimit,
      offset: a.offset ?? null,
      limit: a.limit ?? null,
      lineStart: a.lineStart ?? null,
      lineEnd: a.lineEnd ?? null,
      pattern: typeof a.pattern === 'string' && a.pattern.length > 0 ? a.pattern : null,
      raw,
      charOffset: a.charOffset ?? null,
      charLimit: a.charLimit ?? null,
      full: a.full === true,
    })}`;
  }
  return `${archiveVersion}|${toolName}|${JSON.stringify(a)}`;
}

/**
 * Pure in-memory LRU tracker for per-turn consecutive history recall counts and
 * archive-versioned duplicate short-circuiting (zero disk persistence, zero config).
 */
export function createTurnRecallTracker({
  maxSessions = MAX_TRACKED_SESSIONS,
  idleResetMs = DEFAULT_TURN_IDLE_RESET_MS,
  now = () => Date.now(),
} = {}) {
  const cap = Number.isSafeInteger(maxSessions) && maxSessions > 0 ? maxSessions : MAX_TRACKED_SESSIONS;
  const sessions = new Map();

  const touchState = (sessionId, turnKey, archiveVersion, latestSeq, tNow) => {
    let state = sessions.get(sessionId);
    if (state) {
      sessions.delete(sessionId);
      sessions.set(sessionId, state);
      const turnChanged = state.turnKey !== turnKey;
      const archiveChanged = state.archiveVersion !== archiveVersion;
      const idleExpired = turnKey === null && tNow - state.lastCallMs > idleResetMs;
      if (turnChanged || archiveChanged || idleExpired) {
        state.turnKey = turnKey;
        state.archiveVersion = archiveVersion;
        state.consecutiveCount = 0;
        state.inFlightCount = 0;
        state.totalTurnCalls = 0;
        state.seenCalls.clear();
        state.cachedSummaries.clear();
        state.lastEventSeq = latestSeq;
      }
      return state;
    }
    if (sessions.size >= cap) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey !== undefined) sessions.delete(oldestKey);
    }
    state = {
      turnKey,
      archiveVersion,
      consecutiveCount: 0,
      inFlightCount: 0,
      totalTurnCalls: 0,
      seenCalls: new Map(),
      cachedSummaries: new Map(),
      lastEventSeq: latestSeq,
      lastCallMs: tNow,
    };
    sessions.set(sessionId, state);
    return state;
  };

  return {
    beforeCall({ sessionId, toolName, args, exec }) {
      const session = resolveSessionObject(exec);
      const turnKey = resolveTurnKey(exec, session);
      const archiveVersion = resolveArchiveVersion(session);
      const latestSeq = resolveLatestSessionSeq(session);
      const tNow = now();
      const state = touchState(sessionId, turnKey, archiveVersion, latestSeq, tNow);
      if (hasNonHistoryToolActivitySince(session, state.lastEventSeq)) {
        state.consecutiveCount = 0;
        if (latestSeq !== null) state.lastEventSeq = latestSeq;
      }
      const sig = normalizeRecallCallSignature(toolName, args, archiveVersion);
      if (state.seenCalls.has(sig)) {
        state.lastCallMs = tNow;
        if (latestSeq !== null) state.lastEventSeq = latestSeq;
        return {
          duplicate: true,
          priorCallNum: state.seenCalls.get(sig),
          cachedSummary: state.cachedSummaries.get(sig) ?? '',
          consecutiveCount: state.consecutiveCount,
        };
      }
      state.inFlightCount += 1;
      return {
        duplicate: false,
        projectedStreak: state.consecutiveCount + state.inFlightCount,
        sig,
        turnKey,
        archiveVersion,
        session,
        latestSeq,
        tNow,
      };
    },
    afterSuccess(sessionId, prep, outputText = '') {
      if (!prep || prep.duplicate) return 0;
      const tNow = now();
      const postSeq = resolveLatestSessionSeq(prep.session) ?? prep.latestSeq;
      const state = touchState(sessionId, prep.turnKey, prep.archiveVersion, postSeq, tNow);
      if (hasNonHistoryToolActivitySince(prep.session, state.lastEventSeq)) {
        state.consecutiveCount = 0;
      }
      state.inFlightCount = Math.max(0, state.inFlightCount - 1);
      state.consecutiveCount += 1;
      state.totalTurnCalls += 1;
      state.seenCalls.set(prep.sig, state.totalTurnCalls);
      state.cachedSummaries.set(prep.sig, extractCachedRecallSummary(outputText));
      state.lastCallMs = tNow;
      if (postSeq !== null) state.lastEventSeq = postSeq;
      return state.consecutiveCount;
    },
    afterFailure(sessionId, prep) {
      if (!prep || prep.duplicate) return;
      const tNow = now();
      const postSeq = resolveLatestSessionSeq(prep.session) ?? prep.latestSeq;
      const state = touchState(sessionId, prep.turnKey, prep.archiveVersion, postSeq, tNow);
      state.inFlightCount = Math.max(0, state.inFlightCount - 1);
      state.lastCallMs = tNow;
      if (postSeq !== null) state.lastEventSeq = postSeq;
    },
  };
}

function extractCachedRecallSummary(outputText) {
  const raw = typeof outputText === 'string' ? outputText.trim() : '';
  if (!raw) return '';
  const coords = [];
  const seenCoords = new Set();
  for (const m of raw.matchAll(/\[([^\]\s]+)\s+seq=(\d+)[^\]]*\](?:\s*\([^)]*\))?|\#\s*(\S+)\s+seq\s+(\d+)|--- seq (\d+)/g)) {
    const cid = m[1] ?? m[3] ?? '';
    const seq = m[2] ?? m[4] ?? m[5] ?? '';
    if (!seq) continue;
    const coord = cid ? `${cid}#seq=${seq}` : `seq=${seq}`;
    if (!seenCoords.has(coord)) {
      seenCoords.add(coord);
      coords.push(coord);
      if (coords.length >= 6) break;
    }
  }
  const lineMatches = [];
  const seenLines = new Set();
  for (const m of raw.matchAll(/\bL(\d+)\b/g)) {
    const tag = `L${m[1]}`;
    if (!seenLines.has(tag)) {
      seenLines.add(tag);
      lineMatches.push(tag);
      if (lineMatches.length >= 6) break;
    }
  }
  const cleanPreview = raw
    .replace(/^This is historical archive data[^\n]*\n+/i, '')
    .replace(/\s+/g, ' ')
    .slice(0, 200);
  const coordPart = coords.length > 0 ? `coords=${coords.join(', ')}` : '';
  const linePart = lineMatches.length > 0 ? `lines=${lineMatches.join(', ')}` : '';
  const meta = [coordPart, linePart].filter(Boolean).join('; ');
  return meta ? `${meta} | summary: ${cleanPreview}` : `summary: ${cleanPreview}`;
}

async function runTool(toolName, store, args, exec, tracker = null) {
  const sessionId = resolveSessionId(exec);
  if (sessionId === null) {
    return 'history tools are only available inside an agent session.';
  }

  let prep = null;
  if (tracker) {
    prep = tracker.beforeCall({ sessionId, toolName, args, exec });
    if (prep.duplicate) {
      const cached = typeof prep.cachedSummary === 'string' && prep.cachedSummary.length > 0
        ? ` Cached coords/summary: ${prep.cachedSummary}`
        : '';
      return `[Already retrieved in this turn (call #${prep.priorCallNum}); reuse the earlier result above.${cached}]`;
    }
  }

  let outcome;
  try {
    outcome = await executeToolCore(toolName, store, args, exec, sessionId, { suppressTip: (prep?.projectedStreak ?? 0) >= 3 });
  } catch (error) {
    tracker?.afterFailure?.(sessionId, prep);
    throw error;
  }
  const { text, ok, jsonPayload } = outcome;
  if (!tracker) return text;
  if (!ok) {
    tracker.afterFailure?.(sessionId, prep);
    return text;
  }
  const body = typeof text === 'string' ? text : '';
  const streak = tracker.afterSuccess(sessionId, prep, body);
  if (streak >= 3 && !jsonPayload && typeof text === 'string') {
    return `${text}\n\n[Recall loop guard: ${streak} consecutive history lookups in this turn. Answer now from the retrieved facts rather than spending further turns on additional reads, or fetch remaining exact values in ONE batched history_read({ seqs: [...] }) call.]`;
  }
  return text;
}

async function executeToolCore(toolName, store, args, exec, sessionId, { suppressTip = false } = {}) {
  const fail = (text) => ({ text, ok: false, jsonPayload: false });
  const pass = (text, jsonPayload = false) => ({ text, ok: true, jsonPayload });

  if (toolName === 'history_list') {
    const limit = clampInt(args.limit, 20, 1, 100);
    let spans;
    try { spans = await store.listSpans(sessionId); } catch (error) { return fail(`Archive listing incomplete: ${formatSafeToolError(error)}`); }
    if (spans.length === 0) return pass('No archived compaction spans in this session yet.');
    return pass(
      spans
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
        .join('\n'),
    );
  }

  if (toolName === 'history_read') {
    const seqOmitted =
      args.seq === undefined ||
      args.seq === null ||
      (typeof args.seq === 'string' && args.seq.trim().length === 0);
    // Validate `seq` upfront whether `compactionId` is given or omitted.
    if (!seqOmitted && (!Number.isSafeInteger(args.seq) || args.seq < 0)) {
      return fail('history_read seq must be a non-negative safe integer.');
    }
    const onlySeq = seqOmitted ? null : args.seq;
    const seqsOmitted =
      args.seqs === undefined ||
      args.seqs === null ||
      (Array.isArray(args.seqs) && args.seqs.length === 0);
    let batchSeqs = null;
    if (!seqsOmitted) {
      if (!Array.isArray(args.seqs)) {
        return fail('history_read seqs must be an array of non-negative safe integers.');
      }
      const deduped = [];
      const seen = new Set();
      for (const item of args.seqs) {
        if (!Number.isSafeInteger(item) || item < 0) {
          return fail('history_read seqs must contain only non-negative safe integers.');
        }
        if (!seen.has(item)) {
          seen.add(item);
          deduped.push(item);
        }
      }
      if (deduped.length > BATCH_MAX_SEQS) {
        return fail(`history_read seqs supports at most ${BATCH_MAX_SEQS} unique seqs per call.`);
      }
      batchSeqs = deduped;
    }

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
      !(
        (args.charLimit === SINGLE_CHAR_LIMIT_DEFAULT ||
          args.charLimit === SINGLE_CHAR_LIMIT_MAX ||
          args.charLimit === 60000) &&
        !raw
      );
    const rawAttachmentId = args.attachmentId;
    const attachmentOmitted =
      rawAttachmentId === undefined ||
      rawAttachmentId === null ||
      (typeof rawAttachmentId === 'string' && rawAttachmentId.trim().length === 0);
    if (batchSeqs !== null) {
      if (onlySeq !== null) return fail('history_read seqs cannot be combined with seq.');
      if (!attachmentOmitted) return fail('history_read seqs cannot be combined with attachmentId.');
      if (raw) return fail('history_read seqs cannot be combined with raw=true.');
      if (hasLineStart || hasLineEnd || hasPattern) {
        return fail('history_read seqs cannot be combined with lineStart/lineEnd/pattern.');
      }
      if (hasExplicitCharOffset || hasExplicitCharLimit) {
        return fail('history_read seqs cannot be combined with charOffset or charLimit.');
      }
      return pass(await readBatchSeqs({ store, sessionId, compactionId, seqs: batchSeqs, full, signal: exec?.signal }));
    }
    if (!attachmentOmitted) {
      if (hasLineStart || hasLineEnd || hasPattern) {
        return fail('history_read lineStart/lineEnd/pattern cannot be combined with attachmentId.');
      }
      if (compactionId.length === 0) {
        return fail('history_read requires a compactionId when reading an attachmentId (see history_list).');
      }
      try {
        if (typeof rawAttachmentId !== 'string') throw new Error('attachmentId must be a string');
        const attachmentId = rawAttachmentId.trim();
        if (args.rawBase64 !== true && typeof store.inspectAttachment === 'function') {
          const meta = await store.inspectAttachment(sessionId, compactionId, attachmentId, exec?.signal);
          if (meta?.type === 'image') {
            return pass(JSON.stringify({
              ...meta,
              encoding: 'metadata-only',
              note: 'Image base64 payload omitted by default. Pass rawBase64: true with the same compactionId and attachmentId if raw base64 chunks are explicitly required.',
            }), true);
          }
        }
        return pass(JSON.stringify(await store.readAttachment(sessionId, compactionId, attachmentId, args.byteOffset ?? 0, args.byteLimit ?? 32768, exec?.signal)), true);
      } catch (error) { return fail(`Cannot read archived attachment: ${formatSafeToolError(error)}`); }
    }
    if (compactionId.length === 0 && onlySeq === null) {
      return fail('history_read requires a compactionId (or a seq to locate its archived span; see history_list).');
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
      if (sliceError) return fail(sliceError);
    }
    // `raw` 一定要分页：结构化原文没有体积上限，一次全给会直接把上下文撑爆。
    const limit = raw
      ? clampInt(args.limit, RAW_PAGE_LIMIT, 1, RAW_PAGE_LIMIT)
      : clampInt(args.limit, DEFAULT_PAGE_LIMIT, 1, MAX_PAGE_LIMIT);
    let result;
    if (compactionId.length === 0) {
      let located;
      try {
        located = await locateSpanForSeq(store, sessionId, onlySeq);
      } catch (error) {
        return fail(`Cannot locate seq ${onlySeq}: ${formatSafeToolError(error)}`);
      }
      if (!located?.found) {
        const unreadable = Array.isArray(located?.unreadable) ? located.unreadable : [];
        const caveat = unreadable.length === 0
          ? ''
          : `\n\n⚠️ ${unreadable.length} archived span(s) could not be read completely (${unreadable
              .map((item) => `${item.compactionId}: ${formatSafeToolError(item.reason)}`)
              .join(', ')}); seq ${onlySeq} may exist in the unreadable part.`;
        return pass(`No archived span contains seq ${onlySeq} (see history_list).${caveat}`);
      }
      compactionId = located.compactionId;
      result = located.result;
    } else {
      try {
        result = await store.readSpan(sessionId, compactionId);
      } catch (error) {
        return fail(`Cannot read ${compactionId}: ${formatSafeToolError(error)}`);
      }
    }
    const entries = Array.isArray(result?.entries) ? result.entries : [];
    // ⚠️ 归档不完整时必须**说出来**，不能只给能读到的那部分。
    // 回查的人是在补记忆，他不知道原文有多少条；悄悄少几条，他就会把"部分"
    // 当"全部"，比直接报错危险得多。
    const warning = result?.ok ? '' : formatDamage(compactionId, result);
    if (entries.length === 0) {
      return pass(warning.length > 0 ? warning : `No entries found for ${compactionId}.`);
    }

    if (onlySeq !== null) {
      const matched = entries.filter((entry) => entry?.seq === onlySeq);
      if (matched.length === 0) {
        const available = entries.map((entry) => entry?.seq).filter((seq) => typeof seq === 'number');
        const range = available.length === 0 ? '?' : `${Math.min(...available)}..${Math.max(...available)}`;
        return pass(`No entry with seq ${onlySeq} in ${compactionId} (this span holds seq ${range}; ${entries.length} entries).${warning}`);
      }
      const entry = matched[0];
      if (hasSliceArgs) {
        return pass(formatSlicedEntry(entry, {
          compactionId,
          seq: onlySeq,
          totalEntries: entries.length,
          warning,
          lineStart: hasLineStart ? args.lineStart : null,
          lineEnd: hasLineEnd ? args.lineEnd : null,
          pattern: hasPattern ? args.pattern : null,
        }));
      }
      if (raw || hasExplicitCharOffset || hasExplicitCharLimit) {
        const json = JSON.stringify(entry);
        const offset = clampInt(args.charOffset, 0, 0, json.length);
        const length = clampInt(args.charLimit, SINGLE_CHAR_LIMIT_DEFAULT, 1, SINGLE_CHAR_LIMIT_MAX);
        const next = Math.min(offset + length, json.length);
        // Valid JSON envelope at every page boundary, even in the middle of a record.
        return pass(JSON.stringify({ compactionId, seq: onlySeq, verified: result.ok === true, warning, snapshotKind:'historical-session-event',currentFileVersion:'not-checked',snapshotWarning:HISTORY_SNAPSHOT_WARNING, encoding: 'JSON text; concatenate jsonChunk values then JSON.parse', charOffset: offset, totalChars: json.length, nextCharOffset: next < json.length ? next : null, jsonChunk: json.slice(offset, next) }), true);
      }
      const formatted = formatEntry(entry, { compactionId, raw: false, full });
      const singleCap = full ? ONLY_SEQ_FULL_MAX_CHARS : ONLY_SEQ_TEXT_MAX_CHARS;
      if (formatted.length > singleCap) {
        return pass(formatOverBudgetSinglePreview({
          compactionId,
          seq: onlySeq,
          entry,
          formatted,
          totalEntries: entries.length,
          warning,
          budgetCap: singleCap,
          full,
        }));
      }
      return pass(`${HISTORY_SNAPSHOT_WARNING}\n\n${warning}# ${compactionId} seq ${onlySeq} (1 of ${entries.length} entries)\n\n${formatted}`);
    }

    const offset = clampInt(args.offset, 0, 0, 100000);
    const page = entries.slice(offset, offset + limit);
    if (page.length === 0) {
      return pass(`No entries for ${compactionId} at offset ${offset} (total ${entries.length}).${warning}`);
    }
    const header = `${HISTORY_SNAPSHOT_WARNING}\n\n# ${compactionId} (entries ${offset + 1}-${offset + page.length} of ${entries.length})${raw ? ' [raw]' : ''}`;
    const rendered = [];
    let chars = 0;
    for (const entry of page) {
      const text = formatEntry(entry, { compactionId, raw, full });
      if (text.length > RAW_CHAR_BUDGET) {
        rendered.push(`Entry seq ${entry.seq} exceeds the page budget (${RAW_CHAR_BUDGET} chars). Use history_read({ compactionId: ${JSON.stringify(compactionId)}, seq: ${entry.seq}, lineStart: 1, lineEnd: 80 }) or pattern, or raw=true charOffset=0 charLimit=${SINGLE_CHAR_LIMIT_DEFAULT} and follow nextCharOffset; no record has been cut.`);
      } else if (chars + text.length <= RAW_CHAR_BUDGET) {
        rendered.push(text); chars += text.length;
      } else break;
    }
    const nextOffset = offset + rendered.length;
    const more = nextOffset < entries.length ? `\n\nNext page: offset=${nextOffset} (whole records only).` : '';
    return pass(`${warning}${header}\n\n${rendered.join('\n\n')}${more}`);
  }

  if (toolName === 'history_search') {
    const parsed = normalizeSearchQueryArgs(args);
    if (!parsed.ok) return fail(parsed.error);
    const parsedOrder = normalizeSearchOrderArg(args.order);
    if (!parsedOrder.ok) return fail(parsedOrder.error);
    const order = parsedOrder.order;
    const queries = parsed.queries;
    const limit = clampInt(args.limit, 20, 1, 100);
    const contextChars =
      args.contextChars !== undefined && args.contextChars !== null
        ? clampInt(args.contextChars, 240, 120, 1200)
        : undefined;
    const inlineShortEntries = args.inlineShortEntries !== false;
    let searchOutcomes;
    try {
      searchOutcomes = await Promise.all(
        queries.map(async (q) => ({
          query: q,
          result: await store.search(sessionId, q, {
            limit,
            order,
            ...(queries.length > 1 && order !== 'chronological' ? { includeScores: true } : {}),
            ...(contextChars !== undefined ? { contextChars } : {}),
          }),
        })),
      );
    } catch (error) {
      return fail(`Archive search incomplete: ${formatSafeToolError(error)}. The query may exist in unreadable history.`);
    }

    const sortByRelevance = (a, b) =>
      (b.newerUpdate ? 1 : 0) - (a.newerUpdate ? 1 : 0) ||
      (typeof b.score === 'number' ? b.score : 0) - (typeof a.score === 'number' ? a.score : 0);
    const perQueryHits = searchOutcomes.map(({ query: q, result }) => {
      const items = (Array.isArray(result?.hits) ? result.hits : Array.isArray(result) ? result : [])
        .filter((h) => h && typeof h === 'object');
      if (queries.length > 1 && order !== 'chronological') items.sort(sortByRelevance);
      const totalMatches = Number.isSafeInteger(result?.totalMatches) && result.totalMatches >= 0
        ? result.totalMatches
        : items.length;
      return { query: q, items, totalMatches };
    });
    const unreadable = [];
    const seenUnreadable = new Set();
    const totalByQuery = new Map(perQueryHits.map(({ query: q, totalMatches }) => [q, totalMatches]));
    const dedupHits = new Map();
    if (order === 'chronological') {
      for (const { query: q, items } of perQueryHits) {
        for (const hit of items) {
          const key = Number.isSafeInteger(hit.seq) && typeof hit.compactionId === 'string'
            ? `${hit.compactionId}\0${hit.seq}`
            : `${dedupHits.size}\0unique`;
          const prev = dedupHits.get(key);
          if (!prev) {
            dedupHits.set(key, {
              ...hit,
              matchedQueries: [q],
            });
          } else if (!prev.matchedQueries.includes(q)) {
            prev.matchedQueries.push(q);
          }
        }
      }
    } else {
      const maxHitsPerQuery = Math.max(0, ...perQueryHits.map(({ items }) => items.length));
      for (let rank = 0; rank < maxHitsPerQuery; rank += 1) {
        for (const { query: q, items } of perQueryHits) {
          if (rank >= items.length) continue;
          const hit = items[rank];
          const key = Number.isSafeInteger(hit.seq) && typeof hit.compactionId === 'string'
            ? `${hit.compactionId}\0${hit.seq}`
            : `${dedupHits.size}\0unique`;
          const prev = dedupHits.get(key);
          if (!prev) {
            dedupHits.set(key, {
              ...hit,
              matchedQueries: [q],
            });
          } else {
            if (!prev.matchedQueries.includes(q)) prev.matchedQueries.push(q);
            const prevScore = typeof prev.score === 'number' ? prev.score : 0;
            const nextScore = typeof hit.score === 'number' ? hit.score : 0;
            if (nextScore > prevScore) {
              dedupHits.set(key, {
                ...hit,
                matchedQueries: prev.matchedQueries,
              });
            }
          }
        }
      }
    }
    for (const { result } of searchOutcomes) {
      const badList = Array.isArray(result?.unreadable) ? result.unreadable : [];
      for (const item of badList) {
        if (!item?.compactionId || seenUnreadable.has(item.compactionId)) continue;
        seenUnreadable.add(item.compactionId);
        unreadable.push(item);
      }
    }

    const hits = [...dedupHits.values()];
    if (order === 'chronological') {
      hits.sort((a, b) => {
        const aSeq = Number.isSafeInteger(a.seq) ? a.seq : Infinity;
        const bSeq = Number.isSafeInteger(b.seq) ? b.seq : Infinity;
        if (aSeq !== bSeq) return aSeq - bSeq;
        return String(a.compactionId ?? '').localeCompare(String(b.compactionId ?? ''));
      });
    }
    const caveat = unreadable.length === 0
      ? ''
      : `\n\n⚠️ ${unreadable.length} archived span(s) could not be read completely (${unreadable
          .map((item) => `${item.compactionId}: ${formatSafeToolError(item.reason)}`)
          .join(', ')}); the query may exist in the unreadable part.`;
    if (hits.length === 0) {
      const label = queries.length === 1 ? `"${queries[0]}"` : queries.map((q) => `"${q}"`).join(', ');
      return pass(
        unreadable.length === 0
          ? `No literal match for ${label} (not proof it was never mentioned; retry with queries: [...] combining entity/person names, specific terms, or synonyms).`
          : `No readable archived span contains ${label}.${caveat}`,
      );
    }
    const maxResponseChars = Math.min(36000, SEARCH_MAX_RESPONSE_CHARS + (queries.length - 1) * 4000);
    return pass(
      formatSearchHits({
        hits,
        order,
        inlineShortEntries,
        caveat,
        queries,
        totalByQuery,
        maxResponseChars,
        showMatchedQueries: queries.length > 1,
        suppressTip,
      }),
    );
  }

  return fail(`Unknown tool: ${toolName}`);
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
const DEFAULT_PAGE_LIMIT = 12;
const MAX_PAGE_LIMIT = 40;
/** `raw: true` 时一次最多返回这么多条 —— 结构化原文没有体积上限，必须设桩。 */
const RAW_PAGE_LIMIT = 10;
/** `history_read` 整页渲染字符预算（控制单次工具吐出避免触发二次压缩）。 */
const RAW_CHAR_BUDGET = 24000;
const SINGLE_CHAR_LIMIT_DEFAULT = 16000;
const SINGLE_CHAR_LIMIT_MAX = 24000;
const ONLY_SEQ_TEXT_MAX_CHARS = 16000;
const ONLY_SEQ_FULL_MAX_CHARS = 24000;
const OVER_BUDGET_PREVIEW_HEAD_CODEPOINTS = 2000;
const OVER_BUDGET_PREVIEW_TAIL_CODEPOINTS = 2000;
const BATCH_MAX_SEQS = 8;
const BATCH_CHAR_BUDGET = 24000;
const BATCH_CHAR_HARD_CAP = 32000;
const BATCH_PREVIEW_HEAD_CODEPOINTS = 800;
const BATCH_PREVIEW_TAIL_CODEPOINTS = 800;
const SEARCH_MAX_RESPONSE_CHARS = 16000;
const SEARCH_INLINE_SHORT_MAX_CHARS = 1200;

async function locateSpanForSeq(store, sessionId, seq) {
  if (typeof store.findSpanBySeq === 'function') {
    return store.findSpanBySeq(sessionId, seq);
  }
  const spans = await store.listSpans(sessionId);
  const unreadable = [];
  for (const span of spans) {
    if (span.present === false) {
      unreadable.push({ compactionId: span.compactionId, reason: 'missing' });
      continue;
    }
    const spanRes = await store.readSpan(sessionId, span.compactionId);
    if (!spanRes?.ok) {
      unreadable.push({ compactionId: span.compactionId, reason: spanRes?.reason ?? 'unknown' });
    }
    if (Array.isArray(spanRes?.entries) && spanRes.entries.some((entry) => entry?.seq === seq)) {
      return { found: true, compactionId: span.compactionId, result: spanRes, unreadable };
    }
  }
  return { found: false, unreadable };
}

function buildOverBudgetPreviewBody(formatted, headCodePoints, tailCodePoints) {
  const head = sliceCodePointsStart(formatted, headCodePoints);
  const tail = sliceCodePointsEnd(formatted, tailCodePoints);
  const totalCp = codePointLength(formatted);
  const omittedCp = Math.max(0, totalCp - codePointLength(head) - codePointLength(tail));
  return `${head}\n\n[... ${omittedCp} code points (${formatted.length} total chars) omitted to stay within history_read budget ...]\n\n${tail}`;
}

function formatOverBudgetSinglePreview({ compactionId, seq, entry, formatted, totalEntries, warning, budgetCap, full }) {
  const physicalLines = splitEntryPhysicalLines(typeof entry?.text === 'string' ? entry.text : '').length;
  const header = `# ${compactionId} seq ${seq} (1 of ${totalEntries} entries; ${physicalLines} physical lines, ${formatted.length} rendered chars > ${budgetCap} cap${full ? ', full=true' : ''})`;
  const preview = buildOverBudgetPreviewBody(formatted, OVER_BUDGET_PREVIEW_HEAD_CODEPOINTS, OVER_BUDGET_PREVIEW_TAIL_CODEPOINTS);
  const guidance =
    `Use history_read({ compactionId: ${JSON.stringify(compactionId)}, seq: ${seq}, pattern: "..." }) or lineStart/lineEnd (e.g. lineStart: 1, lineEnd: 80) for targeted slices, ` +
    `or pass raw: true, charOffset: 0, charLimit: ${SINGLE_CHAR_LIMIT_DEFAULT} if paginated JSON is explicitly required.`;
  return `${HISTORY_SNAPSHOT_WARNING}\n\n${warning}${header}\n\n${preview}\n\n${guidance}`;
}

async function readBatchSeqs({ store, sessionId, compactionId, seqs, full }) {
  const spanCache = new Map();
  const damagedSpans = new Map();
  const unreadableExtra = [];

  const recordResult = (cid, res) => {
    spanCache.set(cid, res);
    if (res && res.ok !== true && !damagedSpans.has(cid)) {
      damagedSpans.set(cid, formatDamage(cid, res));
    }
  };

  if (compactionId.length > 0) {
    let result;
    try {
      result = await store.readSpan(sessionId, compactionId);
    } catch (error) {
      return `Cannot read ${compactionId}: ${formatSafeToolError(error)}`;
    }
    recordResult(compactionId, result);
  }

  const resolvedItems = [];
  for (const seq of seqs) {
    if (compactionId.length > 0) {
      const result = spanCache.get(compactionId);
      const entries = Array.isArray(result?.entries) ? result.entries : [];
      const entry = entries.find((item) => item?.seq === seq) ?? null;
      resolvedItems.push({ seq, compactionId, entry, totalEntries: entries.length });
      continue;
    }

    let foundItem = null;
    for (const [cachedCid, cachedRes] of spanCache.entries()) {
      const entries = Array.isArray(cachedRes?.entries) ? cachedRes.entries : [];
      const entry = entries.find((item) => item?.seq === seq);
      if (entry) {
        foundItem = { seq, compactionId: cachedCid, entry, totalEntries: entries.length };
        break;
      }
    }
    if (foundItem) {
      resolvedItems.push(foundItem);
      continue;
    }

    let located;
    try {
      located = await locateSpanForSeq(store, sessionId, seq);
    } catch (error) {
      return `Cannot locate seq ${seq}: ${formatSafeToolError(error)}`;
    }
    if (Array.isArray(located?.unreadable)) {
      for (const bad of located.unreadable) {
        if (!bad?.compactionId) continue;
        if (!unreadableExtra.some((u) => u.compactionId === bad.compactionId)) {
          unreadableExtra.push(bad);
        }
      }
    }
    if (!located?.found) {
      resolvedItems.push({ seq, compactionId: '', entry: null, totalEntries: 0 });
      continue;
    }
    recordResult(located.compactionId, located.result);
    const entries = Array.isArray(located.result?.entries) ? located.result.entries : [];
    const entry = entries.find((item) => item?.seq === seq) ?? null;
    resolvedItems.push({ seq, compactionId: located.compactionId, entry, totalEntries: entries.length });
  }

  const foundCount = resolvedItems.filter((item) => item.entry !== null).length;
  const warningText = [...damagedSpans.values()].join('');
  const unreadableCaveat = unreadableExtra.length === 0
    ? ''
    : `⚠️ ${unreadableExtra.length} archived span(s) could not be read completely (${unreadableExtra
        .map((item) => `${item.compactionId}: ${formatSafeToolError(item.reason)}`)
        .join(', ')}); missing seq(s) may exist in the unreadable part.\n\n`;

  const prefix = `${HISTORY_SNAPSHOT_WARNING}\n\n${warningText}${unreadableCaveat}# batch read (${foundCount}/${seqs.length} seqs)`;
  const blocks = [];
  let budgetUsed = prefix.length + 2;
  const targetBudget = Math.min(BATCH_CHAR_BUDGET, BATCH_CHAR_HARD_CAP);

  for (const item of resolvedItems) {
    let blockText;
    if (!item.entry) {
      blockText = item.compactionId
        ? `- seq ${item.seq}: not found in ${item.compactionId} (${item.totalEntries} entries)`
        : `- seq ${item.seq}: not found in archived spans`;
    } else {
      const physicalLines = splitEntryPhysicalLines(typeof item.entry.text === 'string' ? item.entry.text : '').length;
      const metaHead = `[compactionId=${item.compactionId} | ${physicalLines} physical lines]`;
      const fullFormatted = `${metaHead}\n${formatEntry(item.entry, { compactionId: item.compactionId, raw: false, full })}`;
      const remaining = targetBudget - budgetUsed - 2;
      if (fullFormatted.length <= remaining && fullFormatted.length <= ONLY_SEQ_FULL_MAX_CHARS && budgetUsed + fullFormatted.length + 2 <= BATCH_CHAR_HARD_CAP) {
        blockText = fullFormatted;
      } else {
        const preview = buildOverBudgetPreviewBody(fullFormatted, BATCH_PREVIEW_HEAD_CODEPOINTS, BATCH_PREVIEW_TAIL_CODEPOINTS);
        const hint = `Slice hint: history_read({ compactionId: ${JSON.stringify(item.compactionId)}, seq: ${item.seq}, lineStart: 1, lineEnd: 80 }) or pattern`;
        const compactBlock = `${metaHead} [truncated to fit batch budget; ${fullFormatted.length} chars, ${physicalLines} lines]\n${preview}\n${hint}`;
        if (budgetUsed + compactBlock.length + 2 <= BATCH_CHAR_HARD_CAP || blocks.length === 0) {
          blockText = compactBlock;
        } else {
          blockText = `${metaHead} seq ${item.seq} omitted due to batch budget (${fullFormatted.length} chars, ${physicalLines} lines). ${hint}`;
        }
      }
    }
    blocks.push(blockText);
    budgetUsed += blockText.length + 2;
  }

  return `${prefix}\n\n${blocks.join('\n\n')}`;
}

function formatSearchHits({
  hits,
  order = 'relevance',
  inlineShortEntries,
  caveat,
  queries = [],
  totalByQuery = null,
  maxResponseChars = SEARCH_MAX_RESPONSE_CHARS,
  showMatchedQueries = false,
  suppressTip = false,
}) {
  const rendered = [];
  const followUpSeqs = [];
  const followUpSeen = new Set();
  const shownByQuery = new Map(queries.map((q) => [q, 0]));
  const reserveChars = caveat.length + 180 + (queries.length > 1 ? 180 : 0);
  const maxBodyChars = Math.max(2000, maxResponseChars - reserveChars);
  let bodyChars = 0;

  for (const hit of hits) {
    const mark = hit.incomplete ? ' ⚠️(incomplete archive)' : '';
    const updateTag = hit.newerUpdate ? ' [newer update]' : '';
    const queryTag =
      showMatchedQueries && Array.isArray(hit.matchedQueries) && hit.matchedQueries.length > 0
        ? ` [matched: ${hit.matchedQueries.join(', ')}]`
        : '';
    const lineParts = [];
    if (Number.isSafeInteger(hit.matchLine) && hit.matchLine > 0) {
      lineParts.push(`L${hit.matchLine}${Number.isSafeInteger(hit.totalLines) && hit.totalLines > 0 ? `/${hit.totalLines}` : ''}`);
    } else if (Number.isSafeInteger(hit.totalLines) && hit.totalLines > 0) {
      lineParts.push(`${hit.totalLines}L`);
    }
    const lineTag = lineParts.length > 0 ? ` (${lineParts.join(' ')})` : '';
    const hintTag =
      typeof hit.contextHint === 'string' && hit.contextHint.length > 0
        ? ` (context: ${hit.contextHint})`
        : '';

    const canInline =
      inlineShortEntries &&
      typeof hit.fullText === 'string' &&
      hit.fullText.length > 0 &&
      hit.fullText.length <= SEARCH_INLINE_SHORT_MAX_CHARS;

    const inlineBlock = canInline
      ? `[${hit.compactionId} seq=${hit.seq ?? '?'} ${hit.role ?? ''}]${mark}${updateTag}${queryTag}${lineTag} [complete entry; no follow-up history_read needed]\n${hit.fullText}${hintTag}`
      : null;
    const excerptBlock = `[${hit.compactionId} seq=${hit.seq ?? '?'} ${hit.role ?? ''}]${mark}${updateTag}${queryTag}${lineTag} ${hit.excerpt}${hintTag}`;

    let chosen = excerptBlock;
    let wasInlined = false;
    const sep = rendered.length > 0 ? 2 : 0;
    if (inlineBlock && bodyChars + sep + inlineBlock.length <= maxBodyChars) {
      chosen = inlineBlock;
      wasInlined = true;
    } else if (rendered.length > 0 && bodyChars + sep + excerptBlock.length > maxBodyChars) {
      if (Number.isSafeInteger(hit.seq) && hit.seq >= 0 && !followUpSeen.has(hit.seq)) {
        followUpSeen.add(hit.seq);
        followUpSeqs.push(hit.seq);
      }
      continue;
    }

    rendered.push({
      seq: Number.isSafeInteger(hit.seq) ? hit.seq : Infinity,
      idx: rendered.length,
      text: chosen,
    });
    bodyChars += sep + chosen.length;
    for (const q of hit.matchedQueries ?? []) {
      shownByQuery.set(q, (shownByQuery.get(q) ?? 0) + 1);
    }

    if (!wasInlined && Number.isSafeInteger(hit.seq) && hit.seq >= 0 && !followUpSeen.has(hit.seq)) {
      followUpSeen.add(hit.seq);
      followUpSeqs.push(hit.seq);
    }
  }

  if (queries.length > 1) {
    rendered.sort((a, b) => a.seq - b.seq || a.idx - b.idx);
  }

  const orderSuffix = order === 'chronological' ? ', chronological' : '';
  const searchHeader =
    queries.length > 1
      ? `Batch search (${queries.length} queries${orderSuffix}): ${queries
          .map((q) => `"${q}"=${shownByQuery.get(q) ?? 0}/${totalByQuery?.get(q) ?? 0}`)
          .join(', ')}\n\n`
      : queries.length === 1
        ? `Search ("${queries[0]}"${orderSuffix}): ${rendered.length}/${totalByQuery?.get(queries[0]) ?? rendered.length} matches\n\n`
        : '';
  const tip =
    !suppressTip && followUpSeqs.length > 0
      ? `\n\nTip: fetch multiple hits in one call with history_read({ seqs: [${followUpSeqs.slice(0, BATCH_MAX_SEQS).join(', ')}] }) (only if the excerpts above are insufficient).`
      : '';

  return searchHeader + rendered.map((item) => item.text).join('\n\n') + tip + caveat;
}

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
export const __test = { runTool, createTurnRecallTracker, normalizeSearchQueryArgs, normalizeSearchOrderArg, normalizeRecallCallSignature };
