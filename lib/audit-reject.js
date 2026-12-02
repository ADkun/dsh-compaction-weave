// Diagnostic dumps for rejected summarization attempts under <storageRoot>/audit-reject/.
// Failures inside diagnostics are always swallowed and never affect compaction control flow.

import { mkdir, writeFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { noteAuditDiagnostic } from './failure-diagnostics.js';
import { redactCredentials } from './redact.js';

const DIR_NAME = 'audit-reject';
const SAFE_KIND_RE = /^[A-Za-z0-9@._/:+-]{1,80}$/;
export const MAX_FILES = 40;
export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_TOTAL_BYTES = 4 * 1024 * 1024;

function truncateText(text, maxChars) {
  if (typeof text !== 'string' || text.length <= maxChars) return text;
  let keep = Math.max(0, Math.floor(maxChars));
  if (keep > 0 && /[\uD800-\uDBFF]/.test(text[keep - 1])) keep -= 1;
  return `${text.slice(0, keep)}...[truncated ${text.length - keep} chars]`;
}

const serialize = (obj) => `${JSON.stringify(obj, null, 2)}\n`;

function fitPayloadToFileBudget(payload, maxFileBytes) {
  let out = serialize(payload);
  if (Buffer.byteLength(out, 'utf8') <= maxFileBytes) return out;
  const orig = {
    lost: Array.isArray(payload.audit?.lost) ? payload.audit.lost.map((i) => ({ ...i })) : null,
    userMessages: Array.isArray(payload.userMessages) ? payload.userMessages.map((m) => ({ ...m })) : null,
    checkpointBlocks: Array.isArray(payload.checkpointBlocks) ? payload.checkpointBlocks.map((b) => ({ ...b })) : null,
    auditedText: payload.auditedText,
    modelRawText: payload.modelRawText,
  };
  for (let cap = Math.max(256, Math.min(65536, maxFileBytes)); cap >= 0; cap = cap === 0 ? -1 : cap <= 32 ? 0 : Math.floor(cap / 2)) {
    if (orig.lost && payload.audit) {
      let lost = orig.lost.map((i) => ({
        ...i,
        ...(typeof i.line === 'string' ? { line: truncateText(i.line, cap) } : {}),
        ...(typeof i.candidate === 'string' ? { candidate: truncateText(i.candidate, cap) } : {}),
      }));
      if (cap <= 512 && lost.length > 1) {
        const keep = cap === 0 ? 0 : Math.min(lost.length, Math.max(1, Math.floor(cap / 64)));
        lost = [{ seq: null, reason: 'truncated', line: `...[truncated ${lost.length - keep} lost items]` }, ...lost.slice(0, keep)];
      }
      payload.audit.lost = lost;
      if (Buffer.byteLength((out = serialize(payload)), 'utf8') <= maxFileBytes) return out;
    }
    if (orig.userMessages) {
      payload.userMessages = orig.userMessages.map((m) => (typeof m.text === 'string' ? { ...m, text: truncateText(m.text, cap) } : { ...m }));
      if (Buffer.byteLength((out = serialize(payload)), 'utf8') <= maxFileBytes) return out;
      if (cap <= 512 && orig.userMessages.length > 1) {
        const keep = cap === 0 ? 0 : Math.min(orig.userMessages.length, Math.max(1, Math.floor(cap / 64)));
        payload.userMessages = [{ seq: null, text: `...[truncated ${orig.userMessages.length - keep} userMessages]` }, ...(keep > 0 ? payload.userMessages.slice(-keep) : [])];
        if (Buffer.byteLength((out = serialize(payload)), 'utf8') <= maxFileBytes) return out;
      }
    }
    if (orig.checkpointBlocks) {
      payload.checkpointBlocks = orig.checkpointBlocks.map((b) => (typeof b.text === 'string' ? { ...b, text: truncateText(b.text, cap) } : { ...b }));
      if (Buffer.byteLength((out = serialize(payload)), 'utf8') <= maxFileBytes) return out;
    }
    if (typeof orig.auditedText === 'string') {
      payload.auditedText = truncateText(orig.auditedText, cap);
      if (Buffer.byteLength((out = serialize(payload)), 'utf8') <= maxFileBytes) return out;
    }
    if (typeof orig.modelRawText === 'string') {
      payload.modelRawText = truncateText(orig.modelRawText, cap);
      if (Buffer.byteLength((out = serialize(payload)), 'utf8') <= maxFileBytes) return out;
    }
  }
  return out;
}

function redact(text) {
  return redactCredentials(text, {
    pemReplacement: '[redacted-private-key]',
    keyReplacement: '[redacted-key]',
    tokenReplacement: '[redacted-token]',
    bearerReplacement: '$1[redacted-token]',
    redactBase64Blobs: true,
    minKeyLen: 8,
  });
}

async function prune(dir, { maxFiles = MAX_FILES, maxTotalBytes = MAX_TOTAL_BYTES } = {}) {
  try {
    const names = (await readdir(dir)).filter((n) => n.endsWith('.json'));
    const entries = [];
    let totalBytes = 0;
    for (const name of names) {
      try {
        const info = await stat(join(dir, name));
        const size = Number.isFinite(info.size) ? info.size : 0;
        entries.push([name, info.mtimeMs, size]);
        totalBytes += size;
      } catch {}
    }
    entries.sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
    for (let i = 0; entries.length - i > maxFiles || (entries.length - i > 1 && totalBytes > maxTotalBytes); i += 1) {
      totalBytes -= entries[i][2];
      await rm(join(dir, entries[i][0]), { force: true }).catch(() => {});
    }
  } catch {}
}

export async function dumpAuditRejection(args) {
  try {
    const {
      storageRoot, sessionId, compactionId, target, trigger, code, message,
      modelRawText, auditedText, checkpointBlocks, report, userMessages,
      coverageThreshold, softCoverageCount, auditFallbackSkippedReason, attemptFallbackSkippedReason,
    } = args ?? {};
    if (!storageRoot || !sessionId || !compactionId) return null;
    const dir = join(storageRoot, DIR_NAME);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const shortId = String(sessionId).slice(0, 22).replace(/[^A-Za-z0-9_-]/g, '_');
    const file = join(dir, `${shortId}__${stamp}__${String(compactionId).replace(/[^A-Za-z0-9_-]/g, '_')}__${randomUUID()}.json`);
    const safeStr = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : null);
    const msgKinds = new Map((Array.isArray(userMessages) ? userMessages : []).filter((m) => Number.isSafeInteger(m?.seq) && typeof m?.sourceKind === 'string').map((m) => [m.seq, m.sourceKind]));
    const sourceKinds = [...new Set((Array.isArray(report?.lost) ? report.lost : []).map((i) => i?.sourceKind ?? msgKinds.get(i?.seq)).filter((k) => typeof k === 'string' && k && k !== 'user' && SAFE_KIND_RE.test(k)))];

    const payload = {
      kind: 'compaction-weave/audit-reject',
      version: 1,
      at: new Date().toISOString(),
      sessionId,
      compactionId,
      trigger: typeof trigger === 'string' && trigger.trim() ? trigger.trim().slice(0, 64) : null,
      target: target ?? null,
      attempt: args.attempt ?? null,
      summaryChars: typeof auditedText === 'string' ? auditedText.length : typeof modelRawText === 'string' ? modelRawText.length : null,
      reject: { code: code ?? null, message: redact(message ?? null) },
      modelRawText: redact(modelRawText ?? null),
      auditedText: redact(auditedText ?? null),
      audit: report
        ? {
            kind: report.kind ?? 'requirements',
            checked: report.checked,
            polarityFlips: report.polarityFlips,
            worstCoverage: report.worstCoverage,
            coverageThreshold: Number.isFinite(coverageThreshold) ? coverageThreshold : null,
            softCoverageCount: Number.isSafeInteger(softCoverageCount) && softCoverageCount >= 0 ? softCoverageCount : Number.isSafeInteger(report.softCoverageCount) ? report.softCoverageCount : 0,
            auditFallbackSkippedReason: safeStr(auditFallbackSkippedReason),
            attemptFallbackSkippedReason: safeStr(attemptFallbackSkippedReason),
            lostCount: Array.isArray(report.lost) ? report.lost.length : null,
            ...(sourceKinds.length ? { sourceKinds } : {}),
            lost: Array.isArray(report.lost)
              ? report.lost.map((item) => ({
                  seq: item.seq,
                  ...(typeof item.sourceKind === 'string' && item.sourceKind !== 'user' && SAFE_KIND_RE.test(item.sourceKind) ? { sourceKind: item.sourceKind } : {}),
                  reason: item.reason,
                  ...(item.key ? { key: item.key, scope: item.scope } : {}),
                  coverage: item.coverage,
                  line: redact(item.line),
                  candidate: redact(item.candidate ?? null),
                }))
              : null,
          }
        : null,
      checkpointBlocks: Array.isArray(checkpointBlocks) ? checkpointBlocks.map((b) => ({ type: b?.type ?? null, ...(typeof b?.text === 'string' ? { text: redact(b.text) } : {}) })) : null,
      userMessages: Array.isArray(userMessages) ? userMessages.map((m) => ({ seq: m?.seq ?? null, ...(typeof m?.sourceKind === 'string' && m.sourceKind !== 'user' && SAFE_KIND_RE.test(m.sourceKind) ? { sourceKind: m.sourceKind } : {}), text: redact(m?.text ?? '') })) : null,
    };

    const maxFiles = Number.isFinite(args?.maxFiles) && args.maxFiles >= 1 ? Math.floor(args.maxFiles) : MAX_FILES;
    const maxFileBytes = Number.isFinite(args?.maxFileBytes) && args.maxFileBytes > 0 ? Math.floor(args.maxFileBytes) : MAX_FILE_BYTES;
    const maxTotalBytes = Number.isFinite(args?.maxTotalBytes) && args.maxTotalBytes > 0 ? Math.floor(args.maxTotalBytes) : MAX_TOTAL_BYTES;
    const jsonText = fitPayloadToFileBudget(payload, maxFileBytes);
    await writeFile(file, jsonText, { encoding: 'utf8', mode: 0o600 });
    await prune(dir, { maxFiles, maxTotalBytes });
    noteAuditDiagnostic(file);
    return file;
  } catch {
    noteAuditDiagnostic(null);
    return null;
  }
}
