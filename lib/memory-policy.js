// Deterministic working-memory lifecycle selection, explicit cancellation/LWW override,
// legacy `decisions` replay, quote bounding, and safe retired-memory guard.

import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { actionState, sameAction } from './action-state.js';
import { extractConstraintLines, scalarRequirement, sourceConstraintEvidence, sourceEvidenceSentences, sourceEvidenceSentencesLegacyQuoteSplit } from './audit.js';
import { scopeSetOf } from './audit/clauses.js';
import { isSingleLineCodeStatement } from './audit/normalize.js';
import { extractBooleanSwitches, extractCliFlags, isEligibleKeyOverrideLine, laterScopeDominates } from './audit/polarity.js';
import { copyInstructionBoundaries, instructionRanges, instructionText, isReferencePrefixOnly, isSystemReminderOnly, projectInstructionBoundaries } from './instruction-source.js';
import { getExtraReferenceContextKey, isExternalFoldEvent, isReferenceContextKind } from './source-provenance.js';
import { projectSourceLayout, restoreSourceLayout, sourceLayout, sourcePartCoordinates } from './source-refs.js';
import { traceStageSync } from './stage-trace.js';
import { summaryProse } from './validate.js';

const SHA256_RE = /^[a-f0-9]{64}$/;
function summarizeBlockTypes(content) {
  if (typeof content === 'string') return { text: 1 };
  if (!Array.isArray(content)) return null;
  const counts = {};
  for (const block of content) {
    const rawType = typeof block?.type === 'string' && /^[a-z0-9_-]{1,24}$/i.test(block.type.trim())
      ? block.type.trim().toLowerCase()
      : 'unknown';
    counts[rawType] = (counts[rawType] ?? 0) + 1;
  }
  return Object.keys(counts).length > 0 ? counts : { empty: 0 };
}
function sanitizeMemorySourceMeta(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const out = {};
  if (Number.isSafeInteger(meta.seq) && meta.seq >= 0) out.seq = meta.seq;
  if (typeof meta.sourceKind === 'string' && /^[a-z0-9_.:-]{1,48}$/i.test(meta.sourceKind.trim())) {
    out.sourceKind = meta.sourceKind.trim();
  }
  if (meta.blockTypes && typeof meta.blockTypes === 'object' && !Array.isArray(meta.blockTypes)) {
    const cleaned = {};
    for (const [k, v] of Object.entries(meta.blockTypes).slice(0, 12)) {
      if (/^[a-z0-9_-]{1,24}$/i.test(k) && Number.isSafeInteger(v) && v >= 0) cleaned[k] = v;
    }
    if (Object.keys(cleaned).length > 0) out.blockTypes = cleaned;
  }
  return Object.keys(out).length > 0 ? out : null;
}
const memorySourceError = (message, reason, meta = null) => {
  const safeMeta = sanitizeMemorySourceMeta(meta);
  return Object.assign(new Error(message), {
    code: 'MEMORY_SOURCE_UNAVAILABLE',
    memorySourceReason: reason,
    reason,
    ...(safeMeta ? { memorySourceMeta: safeMeta } : {}),
  });
};
const key = (text) => String(text ?? '').normalize('NFC').trim().replace(/\s+/g, ' ');
const action = (text) => key(text).toLowerCase().replace(/^['"“‘「『](.*)['"”’」』]$/, '$1').replace(/[。.!！?？;；，,]+$/g, '').replace(/^(?:并且|然后|并)\s*/, '').replace(/^(?:(?:请|帮我|麻烦|必须|务必|现在)\s*|(?:please|must)\s+)+/, '').trim();
const conditional = (text) => /如果|除非|只有|仅当|(?:^|[，,])\s*(?:若|当)|\b(?:if|when|unless|only\s+(?:if|when|after))\b/i.test(text);
const scopesKey = (text) => { const s = scopeSetOf(text); return s.size ? JSON.stringify([...s].sort()) : null; };
const identifiers = (text) => JSON.stringify([...String(text ?? '').matchAll(/`[^`]+`|(?:[a-z]:[/\\]|https?:\/\/)[^\s，。；]+|(?<![a-z0-9_.-])[a-z_][a-z0-9_.-]*\d[a-z0-9_.-]*|(?:服务器|文件|目录|模型|角色|项目|实例|设备|节点|任务|第)\s*\d+/gi)].map((m) => m[0]));
const fragmentHash = (text) => createHash('sha256').update(key(text)).digest('hex');

const KEY_UPDATE_CN_RE = /^(?:[^。；;\n]{0,30}[，,:：]\s*)?(?:请|请将|请把|把|将|现将|现在把)?\s*([A-Za-z_][A-Za-z0-9_.-]{1,63})\s*(?:的值|设置为|设为)?(?:从\s*[^，,。；;\n]{1,32}\s*)?(?:改为|改成|设为|设置为|调整为|更新为|变更为)\s*([^\s，,。；;（(]{1,48})/i;
const KEY_UPDATE_EN_RE = /^(?:please\s+)?(?:set|change|update)\s+([A-Za-z_][A-Za-z0-9_.-]{1,63})\s+(?:from\s+\S{1,32}\s+)?to\s+([^\s,;()]{1,48})/i;
const field = (text) => (/^[a-z]:[/\\]/i.test(String(text ?? '').trim()) ? null : /^\s*([\p{L}_][\p{L}\p{N}_ ./-]{1,40})\s*[:=：]\s*(.+)$/u.exec(text));
const fieldOrKeyAssign = (text) => {
  const t = String(text ?? '').trim();
  if (!t) return null;
  if (t.length <= 512) {
    const direct = KEY_UPDATE_CN_RE.exec(t) ?? KEY_UPDATE_EN_RE.exec(t);
    if (direct) return [t, direct[1], direct[2]];
  }
  return field(t);
};
const normalizeAssignVal = (val) => key(String(val ?? '')).toLowerCase().replace(/[（(][^()（）]{0,48}[)）]\s*$/u, '').replace(/[。.!！?？;；，,]+$/g, '').replace(/^["'“‘](.*)["'”’]$/, '$1').trim();

function cancellation(text) {
  const v = action(text);
  if (/^(?:算了|不用了|取消上一条|撤销上一条|never mind|cancel that)$/.test(v)) return { previous: true };
  if (/^(?:算了[，,]?\s*)?(?:(?:取消|撤销)(?:刚才|前面|上面|上一条|这个|那个)(?:的)?(?:请求|任务|操作)?|(?:这个|那个|刚才的)?(?:不用|不必)做了?)$/.test(v)) return { previous: true };
  const m = /^(?:取消|撤销|不用再|不必再|不要再|别再|cancel\s+)(.+?)(?:了)?$/i.exec(v) ?? /^(?:不用|不必|不要)(.+?)了$/.exec(v);
  return m ? { target: action(m[1]).replace(/的(?:任务|请求|操作)$/, '') } : null;
}

const addBucket = (map, k, entry) => { let s = map.get(k); if (!s) { s = new Set(); map.set(k, s); } s.add(entry); };
const delBucket = (map, k, entry) => { const s = map.get(k); if (s) { s.delete(entry); if (!s.size) map.delete(k); } };
const singleMapEntry = (map) => { if (map.size !== 1) return null; const [[k, vals]] = map; return vals.size === 1 ? [k, vals.values().next().value] : null; };

function makeLiveEntry(order, row, part) {
  const text = part.text, cond = conditional(text), singleLineCode = isSingleLineCodeStatement(text);
  const overrideKeys = [];
  let sw = null, cli = null, scalar = null, fieldAssign = null;
  if (!singleLineCode && !cond) {
    sw = singleMapEntry(extractBooleanSwitches(text));
    if (sw) overrideKeys.push(`sw:${sw[0]}`);
    cli = singleMapEntry(extractCliFlags(text));
    if (cli) overrideKeys.push(`cli:${cli[0]}`);
    scalar = scalarRequirement(text);
    if (scalar) overrideKeys.push(`sc:${scalar.subject}\0${scalar.family}`);
    const fa = fieldOrKeyAssign(text);
    if (fa) { const fk = key(fa[1]); fieldAssign = [fk, normalizeAssignVal(fa[2])]; overrideKeys.push(`fld:${fk}`); }
  }
  return { order, row, part, partKey: key(text), act: action(text), cond, singleLineCode, actState: actionState(text), sw, cli, scalar, fieldAssign, overrideKeys, scopesKey: undefined, identifiers: undefined, eligibleOverride: undefined };
}

function explicitKeyUpdateSupersedes(older, newer) {
  if (older.singleLineCode || newer.singleLineCode || older.cond || newer.cond) return false;
  if (
    ((older.sw && newer.sw && older.sw[0] === newer.sw[0] && older.sw[1] !== newer.sw[1]) ||
      (older.cli && newer.cli && older.cli[0] === newer.cli[0] && older.cli[1] !== newer.cli[1])) &&
    (newer.eligibleOverride ??= isEligibleKeyOverrideLine(newer.part.text)) &&
    laterScopeDominates(older.part.text, newer.part.text)
  ) return true;
  const a = older.scopesKey !== undefined ? older.scopesKey : (older.scopesKey = scopesKey(older.part.text));
  const b = newer.scopesKey !== undefined ? newer.scopesKey : (newer.scopesKey = scopesKey(newer.part.text));
  if (a && b && a !== b) return false;
  if ((older.identifiers ??= identifiers(older.part.text)) !== (newer.identifiers ??= identifiers(newer.part.text))) return false;
  const oScalar = older.scalar, nScalar = newer.scalar;
  if (oScalar && nScalar && oScalar.subject === nScalar.subject && oScalar.family === nScalar.family) {
    return oScalar.value !== nScalar.value || oScalar.unit !== nScalar.unit;
  }
  return Boolean(older.fieldAssign && newer.fieldAssign && older.fieldAssign[0] === newer.fieldAssign[0] && older.fieldAssign[1] !== newer.fieldAssign[1]);
}

function fragments(message, splitSentences = sourceEvidenceSentences) {
  const blocks = message.blocks?.length ? message.blocks : [{ type: 'text', text: message.text ?? '' }];
  return blocks.flatMap((block, blockIndex) => {
    const text = String(block.text ?? '');
    if (/```|~~~/.test(text)) return [{ text, blockIndex, start: 0, end: text.length, hash: fragmentHash(text), keep: true }];
    let cursor = 0;
    return splitSentences(text).map((part) => {
      const start = text.indexOf(part, cursor);
      if (start < 0) throw new Error('Memory fragment must be an exact source substring.');
      cursor = start + part.length;
      return { text: part, blockIndex, start, end: cursor, hash: fragmentHash(part), keep: true };
    });
  });
}

const BING_SPLIT_RE = /^([\u4e00-\u9fffA-Za-z0-9_./-]{3,}?)((?<![兼合归吞])并(?:上传|发送|推送|发布|部署|删除|写入|修改|重启|执行|运行|生成|导出|保存|保留)[\u4e00-\u9fffA-Za-z0-9_./-].*)$/;
const splitConjunction = (chunk) => { const m = BING_SPLIT_RE.exec(chunk); return m ? [m[1], m[2]] : [chunk]; };

function policyParts(text) {
  if (text.length <= 2048 && !conditional(text) && !/```|~~~/.test(text)) {
    const semis = text.match(/[^；;]+[；;]\s*|[^；;]+$/g);
    if (semis?.length > 1 && semis.join('') === text && semis.every((p) => fieldOrKeyAssign(p) || scalarRequirement(p) || extractBooleanSwitches(p).size > 0 || cancellation(p))) {
      return semis.flatMap(splitConjunction);
    }
    const parts = text.match(/[^，,]+[，,]\s*|[^，,]+$/g);
    if (parts?.length > 1 && parts.join('') === text && parts.every((p) => scalarRequirement(p) || /^\s*(?:取消|撤销|cancel\s)/i.test(p))) return parts.flatMap(splitConjunction);
    const comma = /[，,]\s*/.exec(text);
    if (comma) {
      const left = text.slice(0, comma.index + comma[0].length), right = text.slice(comma.index + comma[0].length);
      if (cancellation(left) && right.trim() && !cancellation(right)) return [left, ...policyParts(right)];
      if (cancellation(right) && right.trim() && !cancellation(left)) return [left, right];
    }
    const bing = splitConjunction(text);
    if (bing.length > 1) return bing;
  }
  return [text];
}

function policyFragments(message, splitSentences = sourceEvidenceSentences) {
  const ranges = instructionRanges(message);
  return fragments(message, splitSentences).flatMap((parent) =>
    ranges[parent.blockIndex].flatMap((range) => {
      const start = Math.max(parent.start, range.start), end = Math.min(parent.end, range.end);
      if (end <= start) return [];
      const source = parent.text.slice(start - parent.start, end - parent.start);
      if (range.reference) return [{ ...parent, text: source, start, end, hash: fragmentHash(source), parentHash: parent.hash, reference: true, systemReminder: Boolean(range.systemReminder), referencePrefix: Boolean(range.referencePrefix), emptyContinuation: false }];
      const chunks = parent.text !== source && !/```|~~~/.test(source) ? splitSentences(source) : [source];
      let cur = 0;
      return chunks.flatMap((chunk) => {
        const found = source.indexOf(chunk, cur);
        if (found < 0) return [];
        cur = found + chunk.length;
        let offset = start + found;
        return policyParts(chunk).map((text) => {
          const part = { ...parent, text, start: offset, end: offset + text.length, hash: fragmentHash(text), parentHash: parent.hash, reference: false, systemReminder: false, referencePrefix: false, emptyContinuation: false };
          offset = part.end;
          return part;
        });
      });
    }),
  );
}

export function hasPreviousCancellation(message) {
  return /取消|撤销|算了|不用|不必|never mind|cancel that/i.test(message?.text ?? '') && policyFragments(message).some((p) => !p.reference && cancellation(p.text)?.previous);
}

function filteredMessage(message, parts) {
  if (parts.every((p) => p.keep)) return message;
  const sourceBlocks = message.blocks?.length ? message.blocks : [{ type: 'text', text: message.text ?? '' }];
  const layouts = [];
  const blocks = sourceBlocks.flatMap((block, index) => {
    let text = String(block.text ?? '');
    const deleted = parts.filter((p) => p.blockIndex === index && !p.keep), slices = [];
    let cursor = 0;
    for (const part of deleted) { if (part.start > cursor) slices.push({ block: index, start: cursor, end: part.start }); cursor = part.end; }
    if (cursor < text.length) slices.push({ block: index, start: cursor, end: text.length });
    for (const p of [...deleted].reverse()) text = text.slice(0, p.start) + text.slice(p.end);
    const blockParts = parts.filter((p) => p.blockIndex === index);
    if (!text.trim() || (deleted.length > 0 && blockParts.every((p) => !p.keep) && !/[\p{L}\p{N}]/u.test(text))) return [];
    layouts.push({ parts: slices });
    return [{ type: 'text', text }];
  });
  if (!blocks.length) return null;
  const selected = { ...message, blocks, text: blocks.map((b) => b.text).join('\n') };
  projectSourceLayout(selected, message, { blocks: layouts });
  return projectInstructionBoundaries(selected, message, { blocks: layouts });
}

export function memorySourceRefs(messages, session) {
  return messages.map((m) => {
    const ref = { seq: m.seq, fragments: fragments(m).map((p) => p.hash) };
    if (!session) return ref;
    const event = session.eventAt(m.seq);
    if (!event) throw memorySourceError('Cannot resolve checkpoint memory source.', 'missing_event', { seq: m?.seq });
    if (event.type !== 'user/message') {
      throw memorySourceError('Cannot resolve checkpoint memory source.', 'non_user_source', {
        seq: event?.seq ?? m?.seq,
        sourceKind: event?.data?.source?.kind ?? event?.type,
      });
    }
    const msg = session.deriveEventMessage(event);
    const blocks = Array.isArray(msg?.content) ? msg.content.filter((b) => b?.type === 'text') : typeof msg?.content === 'string' ? [{ type: 'text', text: msg.content }] : [];
    if (!blocks.length) {
      throw memorySourceError('Cannot resolve checkpoint memory source.', 'missing_text', {
        seq: event?.seq ?? m?.seq,
        sourceKind: event?.data?.source?.kind ?? event?.type,
        blockTypes: summarizeBlockTypes(msg?.content),
      });
    }
    return { ...ref, layout: sourceLayout(m, { seq: m.seq, blocks }) };
  });
}

export function restoreMemorySource(message, ref) {
  if (ref.layout) { const restored = restoreSourceLayout(message, ref.layout); return restored && projectInstructionBoundaries(restored, message, ref.layout); }
  if (!Array.isArray(ref.fragments) || ref.fragments.some((h) => typeof h !== 'string' || !SHA256_RE.test(h))) throw new Error('Invalid memory source fragment references.');
  const counts = new Map();
  for (const h of ref.fragments) counts.set(h, (counts.get(h) ?? 0) + 1);
  const ranges = instructionRanges(message);
  const tryMatch = (parts) => {
    for (const [h, cnt] of counts) {
      const matching = parts.filter((p) => p.hash === h);
      if (matching.length === 0) return { ok: false, reason: 'fragment_mismatch' };
      const scopes = new Set(matching.map((part) => JSON.stringify(ranges[part.blockIndex].flatMap((r) => {
        const start = Math.max(part.start, r.start), end = Math.min(part.end, r.end), t = part.text.slice(start - part.start, end - part.start);
        return end > start && t.trim() ? [[r.reference, key(t)]] : [];
      }))));
      if (matching.length < cnt || (matching.length > cnt && scopes.size > 1)) return { ok: false, reason: 'legacy_occurrence_ambiguous' };
    }
    const rem = new Map(counts);
    for (const part of [...parts].reverse()) { const c = rem.get(part.hash) ?? 0; part.keep = c > 0; if (c) rem.set(part.hash, c - 1); }
    return { ok: true, restored: filteredMessage(message, parts) };
  };
  const restoreMeta = {
    seq: message?.seq,
    sourceKind: message?.sourceKind ?? message?.source?.kind,
    blockTypes: summarizeBlockTypes(message?.content ?? message?.blocks),
  };
  for (const cand of [tryMatch(fragments(message)), tryMatch(fragments(message, sourceEvidenceSentencesLegacyQuoteSplit))]) {
    if (cand.ok) return cand.restored;
    if (cand.reason === 'legacy_occurrence_ambiguous') throw memorySourceError('Legacy memory source occurrence is ambiguous.', 'legacy_occurrence_ambiguous', restoreMeta);
  }
  throw memorySourceError('Compaction source fragment identity failed verification.', 'fragment_mismatch', restoreMeta);
}

const sourceHash = (message) => createHash('sha256').update(JSON.stringify(message.blocks.map((b) => b.text))).digest('hex');

function extractTextBlocks(
  session,
  event,
  actor = false,
  missingMsg = 'Retirement source is not an original user message.',
  { allowEmptyText = false, seqHint = null } = {},
) {
  if (!event) throw memorySourceError('Retirement source event is missing.', 'missing_event', { seq: seqHint });
  const kind = event.data?.source?.kind;
  if (event.type !== 'user/message' || kind === 'compact-checkpoint' || isExternalFoldEvent(event, session) || (actor && kind !== undefined && kind !== 'user')) {
    throw memorySourceError(missingMsg, 'non_user_source', {
      seq: event?.seq ?? seqHint,
      sourceKind: kind ?? event?.type,
    });
  }
  const content = session.deriveEventMessage(event)?.content;
  const blocks = typeof content === 'string'
    ? [{ type: 'text', text: content }]
    : Array.isArray(content) && !content.some((b) => !b || typeof b !== 'object' || typeof b.type !== 'string' || !b.type)
      ? content.filter((b) => b.type === 'text')
      : null;
  if (!blocks || blocks.some((b) => typeof b.text !== 'string')) {
    throw memorySourceError('Retirement source text is unavailable.', 'missing_text', {
      seq: event?.seq ?? seqHint,
      sourceKind: kind ?? event?.type,
      blockTypes: summarizeBlockTypes(content),
    });
  }
  if (blocks.length === 0) {
    if (allowEmptyText && Array.isArray(content)) return { kind, msg: null, nonTextUser: true };
    throw memorySourceError('Retirement source text is unavailable.', 'missing_text', {
      seq: event?.seq ?? seqHint,
      sourceKind: kind ?? event?.type,
      blockTypes: summarizeBlockTypes(content),
    });
  }
  return { kind, msg: { seq: event.seq, ...(kind === undefined ? {} : { sourceKind: kind }), blocks, text: blocks.map((b) => b.text).join('\n') } };
}

function decisionSource(session, seq, actor = false) {
  const event = session.eventAt(seq);
  if (isReferenceContextKind(event?.data?.source?.kind)) {
    throw memorySourceError('Retirement source is not an original user message.', 'non_user_source', {
      seq: event?.seq ?? seq,
      sourceKind: event?.data?.source?.kind ?? event?.type,
    });
  }
  return extractTextBlocks(session, event, actor, undefined, { seqHint: seq }).msg;
}

function inspectRetiredSource(session, seq) {
  const { kind, msg } = extractTextBlocks(session, session.eventAt(seq), false, undefined, { seqHint: seq });
  const migratedRefChannel = isReferenceContextKind(kind);
  return { msg, hash: sourceHash(msg), migratedRefChannel, migratedRefPrefix: !migratedRefChannel && (isReferencePrefixOnly(msg) || isSystemReminderOnly(msg)) };
}

function hasVerifiedSourcePartSlice(msg, decision, { requireNonReference = false } = {}) {
  const sp = decision?.sourcePart;
  if (!sp || !Number.isSafeInteger(sp.block) || !Number.isSafeInteger(sp.start) || !Number.isSafeInteger(sp.end)) return false;
  const blockText = msg?.blocks?.[sp.block]?.text;
  if (typeof blockText !== 'string' || sp.block < 0 || sp.start < 0 || sp.end <= sp.start || sp.end > blockText.length) return false;
  const slice = blockText.slice(sp.start, sp.end);
  if (!slice.trim() || fragmentHash(slice) !== decision.fragmentHash) return false;
  return !requireNonReference || (instructionRanges(msg)?.[sp.block] ?? []).some((r) => !r.reference && r.start <= sp.start && r.end >= sp.end);
}

export function memoryDecisionsForSource(decisions, session) {
  return (decisions ?? []).map(({ text, ...decision }) =>
    ['cancelled', 'superseded'].includes(decision.reason)
      ? { ...decision, sourceSha256: sourceHash(decisionSource(session, decision.seq)), bySha256: sourceHash(decisionSource(session, decision.by, true)) }
      : decision,
  );
}

const replayCacheBySession = new WeakMap();
const LEGACY_QUOTE_END_RE = /[.!?。！？；;][」』”’"']/;

function buildReplayTimeline(session, maxBy, onScan) {
  const messages = [], seqTextHash = new Map();
  let previousUserWasNonText = false;
  for (let seq = 0; seq <= maxBy; seq += 1) {
    onScan?.();
    const event = session.eventAt(seq), kind = event?.data?.source?.kind;
    if (event?.type !== 'user/message' || kind === 'compact-checkpoint' || isReferenceContextKind(kind) || isExternalFoldEvent(event, session)) continue;
    const { msg, nonTextUser } = extractTextBlocks(
      session,
      event,
      false,
      'Retired instruction evidence is unavailable; original context retained.',
      { allowEmptyText: true },
    );
    const isUserActor = kind === undefined || kind === 'user';
    if (!msg && nonTextUser) {
      if (isUserActor) previousUserWasNonText = true;
      continue;
    }
    if (isUserActor) {
      if (previousUserWasNonText) msg.previousUserWasNonText = true;
      previousUserWasNonText = false;
    }
    seqTextHash.set(seq, sourceHash(msg));
    messages.push(msg);
  }
  return { sortedMessages: messages.sort((a, b) => a.seq - b.seq), seqTextHash };
}

function buildReplayByMap(sortedMessages, splitSentences = sourceEvidenceSentences) {
  const byMap = new Map();
  for (const item of selectMemoryMessagesWithParser(sortedMessages, { maxMessages: Infinity, maxTokens: Infinity }, splitSentences).decisions) {
    if (item.by === undefined) continue;
    let b = byMap.get(item.by);
    if (!b) { b = []; byMap.set(item.by, b); }
    b.push(item);
  }
  return byMap;
}

const matchReplay = (bucket, d) => (bucket ?? []).filter((x) => x.reason === d.reason && x.seq === d.seq && x.by === d.by && x.fragmentHash === d.fragmentHash && (!d.byFragmentHash || x.byFragmentHash === d.byFragmentHash) && (!d.sourcePart || (x.sourcePart.block === d.sourcePart.block && x.sourcePart.start === d.sourcePart.start && x.sourcePart.end === d.sourcePart.end)));
function hasMeaningfulSliceOverlap(blocks, a, b) {
  if (!a || !b || a.block !== b.block || a.start >= b.end || a.end <= b.start) return false;
  const s = blocks?.[a.block]?.text?.slice(Math.max(a.start, b.start), Math.min(a.end, b.end));
  return Boolean(s?.trim()) && !/^[」』”’"'\s]+$/.test(s);
}

export function restoreRetiredDecisionsBatch(checkpointEntries, session) {
  const entries = Array.isArray(checkpointEntries) ? checkpointEntries : [], items = [];
  let maxBy = 0;
  for (const entry of entries) for (const d of Array.isArray(entry?.decisions) ? entry.decisions : []) {
    if (d && ['cancelled', 'superseded'].includes(d.reason)) { items.push({ decision: d, checkpointSeq: entry?.checkpointSeq }); if (Number.isSafeInteger(d.by) && d.by > maxBy) maxBy = d.by; }
  }
  if (!items.length) return [];
  let hitCache = false, scanned = 0;
  return traceStageSync('restoreRetiredDecisions', { checkpoints: entries.length, decisions: items.length, maxBy }, () => {
    for (const { decision: d, checkpointSeq } of items) {
      if (!Number.isSafeInteger(d.seq) || d.seq < 0 || !Number.isSafeInteger(d.by) || d.seq > d.by || !(d.by < checkpointSeq)) {
        throw memorySourceError('Retired instruction evidence is unavailable; original context retained.', 'decision_replay_mismatch', { seq: d?.seq });
      }
    }
    const seqCache = new Map(), actorCache = new Map();
    const activePairs = items.map(({ decision: d }) => {
      if (!seqCache.has(d.seq)) seqCache.set(d.seq, inspectRetiredSource(session, d.seq));
      if (!actorCache.has(d.by)) { const msg = decisionSource(session, d.by, true); actorCache.set(d.by, { msg, hash: sourceHash(msg) }); }
      const sInfo = seqCache.get(d.seq), aInfo = actorCache.get(d.by);
      if ((d.sourceSha256 && sInfo.hash !== d.sourceSha256) || (d.bySha256 && aInfo.hash !== d.bySha256)) {
        const badSource = Boolean(d.sourceSha256 && sInfo.hash !== d.sourceSha256);
        const badInfo = badSource ? sInfo : aInfo;
        throw memorySourceError('Retired instruction evidence is unavailable; original context retained.', 'sha_mismatch', {
          seq: badSource ? d.seq : d.by,
          sourceKind: badInfo?.msg?.sourceKind,
          blockTypes: summarizeBlockTypes(badInfo?.msg?.blocks),
        });
      }
      const hasBothShas = SHA256_RE.test(d.sourceSha256 ?? '') && SHA256_RE.test(d.bySha256 ?? '');
      let skipObsolete = false;
      if (sInfo.migratedRefChannel) {
        if (hasBothShas && hasVerifiedSourcePartSlice(sInfo.msg, d)) skipObsolete = true;
        else throw memorySourceError('Retirement source is not an original user message.', 'non_user_source', {
          seq: d.seq,
          sourceKind: sInfo.msg?.sourceKind,
          blockTypes: summarizeBlockTypes(sInfo.msg?.blocks),
        });
      }
      else if (sInfo.migratedRefPrefix && hasBothShas && hasVerifiedSourcePartSlice(sInfo.msg, d)) skipObsolete = true;
      return { decision: d, seqInfo: sInfo, byMsg: aInfo.msg, sHash: sInfo.hash, aHash: aInfo.hash, hasBothShas, skipObsolete };
    }).filter((p) => !p.skipObsolete);
    if (!activePairs.length) return [];

    const sessionSeq = typeof session?.seq === 'number' && Number.isFinite(session.seq) ? session.seq : null, replaceGen = session?.surface?.replaceGeneration ?? 0;
    const canCache = sessionSeq !== null || maxBy >= 256, canUseWeak = session !== null && (typeof session === 'object' || typeof session === 'function'), policyKey = getExtraReferenceContextKey();
    let policyMap = canUseWeak ? replayCacheBySession.get(session) : undefined, cached = policyMap?.get(policyKey), byMap, sortedTimeline = null;
    if (canCache && cached && cached.lastSeq >= maxBy && (cached.sessionSeq === sessionSeq || (sessionSeq !== null && cached.sessionSeq !== null && sessionSeq >= cached.sessionSeq)) && cached.replaceGen === replaceGen) {
      if (activePairs.every(({ decision: d, sHash, aHash }) => cached.seqTextHash.get(d.seq) === sHash && cached.seqTextHash.get(d.by) === aHash)) {
        hitCache = true; byMap = cached.byMap;
        if (sessionSeq !== null && cached.sessionSeq !== null && sessionSeq > cached.sessionSeq) cached.sessionSeq = sessionSeq;
        policyMap.delete(policyKey); policyMap.set(policyKey, cached);
      } else { policyMap.delete(policyKey); cached = undefined; }
    }
    if (!hitCache) {
      const tl = buildReplayTimeline(session, maxBy, () => scanned++);
      sortedTimeline = tl.sortedMessages; byMap = buildReplayByMap(sortedTimeline, sourceEvidenceSentences);
      if (canCache && canUseWeak) {
        if (!policyMap) { policyMap = new Map(); replayCacheBySession.set(session, policyMap); }
        else if (policyMap.has(policyKey)) policyMap.delete(policyKey);
        else if (policyMap.size >= 4) policyMap.delete(policyMap.keys().next().value);
        cached = { sessionSeq, replaceGen, lastSeq: maxBy, byMap, byMapLegacy: null, legacyLastSeq: null, seqTextHash: tl.seqTextHash };
        policyMap.set(policyKey, cached);
      }
    }
    const getLegacyByMap = () => {
      if (cached?.byMapLegacy && cached.legacyLastSeq !== null && cached.legacyLastSeq >= maxBy) return cached.byMapLegacy;
      if (!sortedTimeline) sortedTimeline = buildReplayTimeline(session, maxBy, () => scanned++).sortedMessages;
      const leg = buildReplayByMap(sortedTimeline, sourceEvidenceSentencesLegacyQuoteSplit);
      if (cached) { cached.byMapLegacy = leg; cached.legacyLastSeq = maxBy; }
      return leg;
    };
    const restored = [], seenKeys = new Set();
    const pushRestored = (item) => { const k = JSON.stringify([item.reason, item.seq, item.by, item.fragmentHash, item.byFragmentHash, item.sourcePart]); if (!seenKeys.has(k)) { seenKeys.add(k); restored.push(item); } };
    for (const { decision: d, seqInfo, byMsg, hasBothShas } of activePairs) {
      const bucket = byMap.get(d.by) ?? [], exact = matchReplay(bucket, d);
      if (exact.length && new Set(exact.map((x) => key(x.text))).size === 1) { pushRestored({ ...d, sourcePart: exact[0].sourcePart, byFragmentHash: exact[0].byFragmentHash, text: exact[0].text }); continue; }
      const verifiedSlice = hasBothShas && hasVerifiedSourcePartSlice(seqInfo.msg, d, { requireNonReference: true });
      if (verifiedSlice) {
        const upList = bucket.filter((x) => x.reason === d.reason && x.seq === d.seq && x.by === d.by && hasMeaningfulSliceOverlap(seqInfo.msg.blocks, x.sourcePart, d.sourcePart));
        if (upList.length && new Set(upList.map((x) => key(x.text))).size === 1) { const u = upList[0]; pushRestored({ ...d, fragmentHash: u.fragmentHash, sourcePart: u.sourcePart, byFragmentHash: u.byFragmentHash, text: u.text }); continue; }
      }
      if (d.reason !== 'superseded' || LEGACY_QUOTE_END_RE.test(seqInfo.msg?.text ?? '') || LEGACY_QUOTE_END_RE.test(byMsg?.text ?? '') || [...byMap.values()].some((l) => l.some((i) => i.seq === d.seq && i.by < d.by))) {
        const legM = matchReplay(getLegacyByMap().get(d.by), d);
        if (legM.length && new Set(legM.map((x) => key(x.text))).size === 1) {
          const leg = legM[0], upList = bucket.filter((x) => x.reason === d.reason && x.seq === d.seq && x.by === d.by && hasMeaningfulSliceOverlap(seqInfo.msg.blocks, x.sourcePart, leg.sourcePart));
          if (upList.length && new Set(upList.map((x) => key(x.text))).size === 1) { const u = upList[0]; pushRestored({ ...d, fragmentHash: u.fragmentHash, sourcePart: u.sourcePart, byFragmentHash: u.byFragmentHash, text: u.text }); }
          else pushRestored({ ...d, sourcePart: leg.sourcePart, byFragmentHash: leg.byFragmentHash, text: leg.text });
          continue;
        }
      }
      if (verifiedSlice) {
        const sp = d.sourcePart;
        const seqOk = policyFragments(seqInfo.msg).some((p) => !p.reference && p.hash === d.fragmentHash && p.blockIndex === sp.block && p.start === sp.start && p.end === sp.end);
        const byOk = !d.byFragmentHash || policyFragments(byMsg).some((p) => !p.reference && p.hash === d.byFragmentHash);
        if (!seqOk || !byOk || (d.reason === 'superseded' && Boolean(d.byFragmentHash) && byOk)) continue;
      }
      const samePair = bucket.filter((x) => x.reason === d.reason && x.seq === d.seq && x.by === d.by);
      const subReason = samePair.length ? (samePair.some((x) => x.fragmentHash === d.fragmentHash) ? 'source_part_mismatch' : 'fragment_mismatch') : (d.sourcePart && !hasVerifiedSourcePartSlice(seqInfo.msg, d) ? 'source_part_mismatch' : 'decision_replay_mismatch');
      throw memorySourceError('Retired instruction evidence is unavailable; original context retained.', subReason, {
        seq: d.seq,
        sourceKind: seqInfo.msg?.sourceKind,
        blockTypes: summarizeBlockTypes(seqInfo.msg?.blocks),
      });
    }
    return restored;
  }, (r) => ({ hitCache, scanned, restored: r.length }));
}

export const restoreRetiredDecisions = (decisions, session, checkpointSeq) => restoreRetiredDecisionsBatch([{ checkpointSeq, decisions }], session);

export function removeConsumedCancellations(messages, decisions) {
  const bySeq = new Map();
  for (const d of decisions ?? []) if (d?.reason === 'cancellation-applied') { if (!bySeq.has(d.seq)) bySeq.set(d.seq, []); bySeq.get(d.seq).push(d); }
  if (!bySeq.size) return [...messages];
  return messages.flatMap((message) => {
    const consumed = bySeq.get(message.seq);
    if (!consumed?.length) return [message];
    const parts = policyFragments(message);
    for (const part of parts) if (consumed.some((d) => (d.fragmentHash ? d.fragmentHash === part.hash || d.fragmentHash === part.parentHash : !!cancellation(part.text)))) part.keep = false;
    const retained = filteredMessage(message, parts);
    return retained ? [retained] : [];
  });
}

export function isEmptyContinuation(text) {
  return /^(?:继续|请继续|继续执行|继续吧|(?:please\s+)?(?:go on|continue|proceed|carry on|keep going))[。.!！]?$/i.test(String(text ?? '').trim());
}

function selectMemoryMessagesWithParser(messages, options, splitSentences = sourceEvidenceSentences) {
  const sorted = [...messages].sort((a, b) => a.seq - b.seq).map((m) => copyInstructionBoundaries(m, { ...m }));
  const rows = sorted
    .filter((m) => !isReferenceContextKind(m.sourceKind) && !m.externalFold && !isReferencePrefixOnly(m))
    .map((message, index) => {
      const parts = policyFragments(message, splitSentences);
      const hasUser = parts.some((p) => !p.systemReminder && !p.referencePrefix), hasRef = parts.some((p) => p.reference && !p.systemReminder && !p.referencePrefix);
      return { message, index, parts, hasUser, emptyContinuation: hasUser && !hasRef && isEmptyContinuation(instructionText(message)) };
    })
    .sort((a, b) => a.message.seq - b.message.seq || a.index - b.index);

  const decisions = rows.filter((r) => r.emptyContinuation).map((r) => ({ reason: 'empty-continuation', seq: r.message.seq }));
  const bySeq = new Map(), byKey = new Map(), byActionText = new Map(), byActionPrefix2 = new Map(), byAction = new Map(), byOverrideKey = new Map();
  const toggleEntry = (e, fn) => {
    fn(bySeq, e.row.message.seq, e); fn(byKey, e.partKey, e);
    if (e.act) fn(byActionText, e.act, e);
    if (e.act.length >= 2) fn(byActionPrefix2, e.act.slice(0, 2), e);
    if (e.actState && !e.actState.negative && !e.cond) fn(byAction, e.actState.key, e);
    for (const ok of e.overrideKeys) fn(byOverrideKey, ok, e);
  };
  let prevRow = null, nextOrder = 0;

  for (const row of rows) {
    const mayRevise = row.message.sourceKind === undefined || row.message.sourceKind === 'user';
    if (row.emptyContinuation) { for (const p of row.parts) p.keep = false; if (mayRevise) prevRow = row; continue; }
    let rowLive = 0;
    for (const part of row.parts) {
      if (part.systemReminder || part.referencePrefix) { part.keep = false; decisions.push({ reason: part.systemReminder ? 'system-reminder' : 'reference-prefix', seq: row.message.seq, fragmentHash: part.hash }); continue; }
      if (part.reference) continue;

      const entry = makeLiveEntry(nextOrder++, row, part);
      const cancel = mayRevise ? cancellation(part.text) : null;
      const prevBlockedByNonText = rowLive === 0 && row.message.previousUserWasNonText === true;
      const targetSeq =
        rowLive > 0
          ? row.message.seq
          : prevBlockedByNonText
            ? undefined
            : (Number.isSafeInteger(row.message.previousUserSeq) ? row.message.previousUserSeq : prevRow?.message.seq);
      const canonical = cancel?.target ? actionState(cancel.target) : null;
      let uniquePrefixEntry = null;
      if (cancel && !cancel.previous && cancel.target.length >= 2) {
        let hits = 0;
        for (const old of byActionPrefix2.get(cancel.target.slice(0, 2)) ?? []) {
          if (old.act.startsWith(cancel.target) && (!old.cond || old.act === cancel.target)) {
            if (++hits > 1) { uniquePrefixEntry = null; break; }
            uniquePrefixEntry = old;
          }
        }
      }
      let cancelled = Boolean(
        cancel?.previous &&
          rowLive === 0 &&
          (prevBlockedByNonText ||
            prevRow?.emptyContinuation ||
            (Number.isSafeInteger(row.message.previousUserSeq) && !(bySeq.get(targetSeq)?.size > 0))),
      );

      const candidates = new Set();
      const addAll = (set) => { if (set) for (const item of set) candidates.add(item); };
      addAll(byKey.get(entry.partKey));
      if (cancel?.previous) addAll(bySeq.get(targetSeq));
      else if (cancel) {
        if (cancel.target) addAll(byActionText.get(cancel.target));
        if (canonical) addAll(byAction.get(canonical.key));
        if (uniquePrefixEntry) candidates.add(uniquePrefixEntry);
      } else if (mayRevise && entry.overrideKeys.length > 0) {
        for (const ok of entry.overrideKeys) addAll(byOverrideKey.get(ok));
      }

      const ordered = candidates.size > 1 ? [...candidates].sort((a, b) => a.order - b.order) : candidates;
      for (const old of ordered) {
        if (!old.part.keep) continue;
        const cancels = cancel && (cancel.previous ? old.row.message.seq === targetSeq : !old.cond && (old.act === cancel.target || (canonical && old.actState && sameAction(canonical, old.actState) && !old.actState.negative) || old === uniquePrefixEntry));
        if (cancels) {
          old.part.keep = false; toggleEntry(old, delBucket); if (old.row === row) rowLive -= 1; cancelled = true;
          decisions.push({ reason: 'cancelled', seq: old.row.message.seq, by: row.message.seq, fragmentHash: old.part.hash, sourcePart: sourcePartCoordinates(old.row.message, old.part), byFragmentHash: part.hash, text: old.part.text });
        } else if (old.partKey === entry.partKey) {
          if (!mayRevise && (old.row.message.sourceKind === undefined || old.row.message.sourceKind === 'user')) { part.keep = false; decisions.push({ reason: 'duplicate', seq: row.message.seq, by: old.row.message.seq }); }
          else { old.part.keep = false; toggleEntry(old, delBucket); if (old.row === row) rowLive -= 1; decisions.push({ reason: 'duplicate', seq: old.row.message.seq, by: row.message.seq }); }
        } else if (mayRevise && !cancel && explicitKeyUpdateSupersedes(old, entry)) {
          old.part.keep = false; toggleEntry(old, delBucket); if (old.row === row) rowLive -= 1;
          decisions.push({ reason: 'superseded', seq: old.row.message.seq, by: row.message.seq, fragmentHash: old.part.hash, sourcePart: sourcePartCoordinates(old.row.message, old.part), byFragmentHash: part.hash, text: old.part.text });
        }
      }
      if (cancelled) { part.keep = false; decisions.push({ reason: 'cancellation-applied', seq: row.message.seq, fragmentHash: part.hash }); }
      if (part.keep) { toggleEntry(entry, addBucket); rowLive += 1; }
    }
    if (mayRevise && row.hasUser) prevRow = row;
  }

  const active = rows.flatMap((r) => { const m = filteredMessage(r.message, r.parts); return m ? [m] : []; });
  const bounded = boundMemoryQuotes(active, options);
  return { ...bounded, decisions: [...decisions, ...bounded.decisions] };
}

export const selectMemoryMessages = (messages, options = {}) => selectMemoryMessagesWithParser(messages, options);

export function boundMemoryQuotes(active, options = {}) {
  const decisions = [], maxMessages = options.maxMessages ?? 4, maxTokens = options.maxTokens ?? 600;
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : Infinity;
  const estimate = options.approxTokens ?? ((t) => Buffer.byteLength(t, 'utf8')), byteLen = (m) => Buffer.byteLength(String(m?.text ?? ''), 'utf8');
  const singleLimit = Number.isFinite(options.maxSingleQuoteTokens) && options.maxSingleQuoteTokens > 0 ? options.maxSingleQuoteTokens : Infinity;
  const singleByteLimit = Number.isFinite(options.maxSingleQuoteBytes) && options.maxSingleQuoteBytes > 0 ? options.maxSingleQuoteBytes : Infinity;
  let used = active.reduce((n, m) => n + estimate(m.text), 0), usedBytes = active.reduce((n, m) => n + byteLen(m), 0);
  const preserved = [];
  if (used > maxTokens || usedBytes > maxBytes || (Number.isFinite(singleLimit) && active.some((m) => estimate(m.text) > singleLimit)) || (Number.isFinite(singleByteLimit) && active.some((m) => byteLen(m) > singleByteLimit))) {
    for (const item of active) { const tok = estimate(item.text), bytes = byteLen(item); if ((tok > singleLimit || bytes > singleByteLimit) && !(item?.preserveVerbatim === true && tok <= maxTokens && bytes <= maxBytes)) { decisions.push({ reason: 'oldest-quote-evicted', seq: item.seq }); used -= tok; usedBytes -= bytes; } else preserved.push(item); }
  } else preserved.push(...active);
  while (preserved.length && (preserved.length > maxMessages || used > maxTokens || usedBytes > maxBytes)) {
    const idx = preserved.findIndex((m) => m?.preserveVerbatim !== true), removed = preserved.splice(idx >= 0 ? idx : 0, 1)[0];
    used -= estimate(removed.text); usedBytes -= byteLen(removed); decisions.push({ reason: 'oldest-quote-evicted', seq: removed.seq });
  }
  return { active, preserved, decisions };
}

export function deduplicateNotes(text, quotes = []) {
  const plain = (line) => line.trim() && !/^(?:\(none\)|（无）|none\.?|unknown\.?)$/i.test(line.trim()) && (/[。.!！?？]$/.test(line) && !/^\s|^#|^[-*+>]|^\d+[.)、]|[{}\[\]()`~:：=;<>|\\]/.test(line));
  const seen = new Set(quotes.flatMap((m) => m.text.split('\n')).filter(plain).map(key));
  const out = [];
  let fence = null;
  for (const line of String(text ?? '').split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (marker) { if (!fence) fence = { c: marker[1][0], n: marker[1].length }; else if (marker[1][0] === fence.c && marker[1].length >= fence.n && /^\s*(?:`+|~+)\s*$/.test(line)) fence = null; out.push(line); continue; }
    if (!fence && plain(line) && seen.has(key(line))) continue;
    if (!fence && plain(line)) seen.add(key(line));
    out.push(line);
  }
  let lit = null;
  for (let i = 0; i < out.length; i += 1) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(out[i]);
    if (marker) { if (!lit) lit = { c: marker[1][0], n: marker[1].length }; else if (marker[1][0] === lit.c && marker[1].length >= lit.n && /^\s*(?:`+|~+)\s*$/.test(out[i])) lit = null; continue; }
    if (lit || !/^ {0,3}##[ \t]+/.test(out[i])) continue;
    let next = i + 1; while (next < out.length && !out[next].trim()) next += 1;
    if (next === out.length || /^ {0,3}##[ \t]+/.test(out[next])) out.splice(i + 1, 0, '(none)');
  }
  return out.join('\n');
}

export function memoryRequirements(messages, cache = null) {
  const out = [];
  for (const m of messages ?? []) {
    if (isReferenceContextKind(m.sourceKind) || m.externalFold || isSystemReminderOnly(m) || isReferencePrefixOnly(m)) continue;
    if (cache?.has(m)) { const c = cache.get(m); if (c) out.push(c); continue; }
    const text = sourceConstraintEvidence(instructionText(m)).map((s) => s.trim()).join('\n');
    const rec = text ? { seq: m.seq, text, blocks: [{ type: 'text', text }], ...(m.sourceKind === undefined ? {} : { sourceKind: m.sourceKind }) } : null;
    if (cache) cache.set(m, rec);
    if (rec) out.push(rec);
  }
  return out;
}

const DEFAULT_POLICY_BYTE_CAPS = { current: 16384, governing: 4096, retained: 6144, retired: 4096 };

function capPolicyLines(lines, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0 || !lines.length) return lines;
  const kept = [];
  let bytes = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const b = Buffer.byteLength(lines[i], 'utf8') + (kept.length ? 1 : 0);
    if (kept.length > 0 && bytes + b > maxBytes - 80) {
      kept.push(`... (${lines.length - i} item(s) omitted from policy prompt; full source preserved in archive)`);
      break;
    }
    kept.push(lines[i]);
    bytes += b;
  }
  return kept;
}

export function memoryPolicyInstruction(selection, options = {}) {
  const live = selection.active.map(instructionText).join('\n');
  const retired = selection.decisions.filter((d) => d.text && !live.includes(d.text));
  const reqCache = options.requirementsCache instanceof WeakMap ? options.requirementsCache : null;
  const caps = { ...DEFAULT_POLICY_BYTE_CAPS, ...(options.sectionByteCaps ?? {}) };
  const governingLines = capPolicyLines((selection.governing ?? []).map((m) => `[seq ${m.seq}] ${instructionText(m)}`), caps.governing);
  const retainedLines = capPolicyLines(memoryRequirements(selection.retained ?? [], reqCache).map((m) => `[seq ${m.seq}] ${m.text}`), caps.retained);
  const cur = options.requirements === false ? [] : capPolicyLines(memoryRequirements(selection.active, reqCache).map((m) => `[seq ${m.seq}] ${m.text}`), caps.current);
  const ret = capPolicyLines(retired.map((d) => `[${d.reason}, seq ${d.seq}, revised by ${d.by}] ${d.text}`), caps.retired);
  return (
    'Working-memory policy: keep goal, verified progress/evidence paths, open issues and next actions once. Revisions replace SAME object/scope. State only the latest active value; do not restate superseded old values. Exclude cancelled requests. Invent no evidence.' +
    (options.requirements === false ? '' : '\nCurrent requirements:\n' + cur.join('\n')) +
    (governingLines.length ? '\nLater instructions outside this span (already visible separately; govern revisions, do not copy into the notes):\n' + governingLines.join('\n') : '') +
    (retainedLines.length ? '\nOther active requirements already visible outside this span (respect them; do not duplicate them in notes):\n' + retainedLines.join('\n') : '') +
    '\nRetired requests (exclude these, never execute them; record only the latest active value and do not repeat superseded old values):\n' + ret.join('\n')
  );
}

const RETIRED_CONTEXT_RE = /(?:已被[^。！？\n]{0,48}(?:取代|替代|覆盖|废弃|撤销|取消|改为|改成|更新为|替换为|淘汰)|已(?:取代|替代|废弃|过时|失效|过期|撤销|取消|淘汰|改用|改为|改成|更新为|替换为|替换)|不再(?:使用|有效|生效|适用|执行|采用)|放弃旧值?|丢弃旧值?|废[除止]|作废|(?:不要|切勿|严禁|禁止|不得|不可|请勿|不应)恢复|\b(?:superseded(?:\s+by)?|replaced(?:\s+by)?|obsolete|deprecated|canceled|cancelled|dropped\s+old\s+value|instead\s+of|no\s+longer\s+(?:active|valid|used|applicable|applies|required)|do\s+not\s+restore|never\s+(?:restore|revert\s+to)|must\s+not\s+(?:restore|revert\s+to))\b)/i;
const ACTIVE_REASSERTION_RE = /(?:(?:当前|现行|最终|有效)(?:仍|继续|必须|务必|配置|要求|规则|值|执行|使用|生效)|仍(?:需|须|要|然)?(?:执行|使用|采用|保留|生效|保持)|继续(?:执行|使用|采用|保留)|(?:必须|务必)(?:执行|使用|保留|维持)|\b(?:current(?:ly)?\s+(?:active|required|config|setting|value)|still\s+(?:active|required|enforced|use)|must\s+(?:use|keep|enforce|execute)|active\s+requirement)\b)/i;

export function retiredMemoryPresent(text, selection) {
  const live = key([...selection.active, ...(selection.retained ?? [])].map(instructionText).join('\n')), prose = summaryProse(text);
  const phrasePresent = (haystack, needle) => { const p = key(needle); return Boolean(p && new RegExp(`${/^[a-zA-Z0-9_]/.test(p) ? '(?<![a-zA-Z0-9_])' : ''}${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${/[a-zA-Z0-9_]$/.test(p) ? '(?![a-zA-Z0-9_])' : ''}`).test(haystack)); };
  const retiredActive = (proseText, needle) => {
    const p = key(needle);
    if (!p || !phrasePresent(key(proseText), needle)) return false;
    for (const rawLine of String(proseText ?? '').split(/\r?\n/)) {
      const norm = key(rawLine);
      if (norm?.includes(p) && (!RETIRED_CONTEXT_RE.test(norm) || ACTIVE_REASSERTION_RE.test(norm))) return true;
    }
    return false;
  };
  const exact = selection.decisions.find((d) => d.text && (d.reason !== 'cancelled' || !actionState(d.text)) && !phrasePresent(live, d.text) && retiredActive(prose, d.text));
  if (exact) return exact;
  const current = [...selection.active, ...(selection.retained ?? [])].flatMap((m) => sourceEvidenceSentences(instructionText(m)).map((v) => actionState(v))).filter((a) => a && !a.negative);
  const candidates = sourceEvidenceSentences(prose).filter((s) => !RETIRED_CONTEXT_RE.test(s) || ACTIVE_REASSERTION_RE.test(s)).map((v) => actionState(v, { summary: true })).filter((a) => a && !a.negative);
  return selection.decisions.find((d) => {
    if (d.reason !== 'cancelled' || !d.text) return false;
    const retired = actionState(d.text);
    return retired && !current.some((a) => sameAction(a, retired)) && candidates.some((a) => sameAction(a, retired));
  });
}
