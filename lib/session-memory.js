// Opt-in, billing-bounded background session memory store and manager.
// Zero circular dependencies: never imports engine.js, never mutates session
// surface or compaction lifecycle/breaker state.

import { createHash, randomUUID } from 'node:crypto';
import { threadId } from 'node:worker_threads';
import {
  closeSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { atomicReplaceSync } from './atomic-replace.js';
import { auditInstructionProvenance, summarizeProvenanceFailures } from './audit.js';
import { selectCachePreservingRange } from './cache-policy.js';
import { DEFAULT_CONFIG, resolveCompactSpec, resolveEffectivePreserveUserTokens, resolveMaxSingleQuoteTokens, resolveSessionMemoryMode } from './config.js';
import { auditMemorySelection, collectReferenceMessages } from './constraint-scope.js';
import { isRateLimitError } from './concurrency.js';
import { readPendingContinuation } from './continuation-pending.js';
import { noteDiagnosticWindowLookupFailure, sanitizeWindowLookupFailure } from './failure-diagnostics.js';
import { isUserInput } from './idle-compaction.js';
import { deduplicateNotes, memoryPolicyInstruction, retiredMemoryPresent } from './memory-policy.js';
import { approxTokens, estimateContentTokens, estimateHostHeuristicMessage } from './meter.js';
import { planObservationMask } from './observation-mask.js';
import { validateProgressFacts } from './progress-facts.js';
import { CHECKPOINT_PREAMBLE } from './prompt.js';
import { reconstructDisputedLines } from './reconstruct.js';
import {
  buildCheckpointBlocks,
  buildSummarizationInput,
  selectCompactableRange,
  selectSessionMemory,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from './region.js';
import { isExternalFoldEvent, sourceKindOf, withReferencePolicy } from './source-provenance.js';
import { traceStagePoint } from './stage-trace.js';
import { readResumableCompaction } from './state.js';
import { liveModelSelectionTarget } from './summary.js';
import {
  capacityLimit,
  DEFAULT_MAX_CHUNK_TOOL_SOURCE_REFS,
  fitsCapacity,
  measureSummaryRange,
  planSummaryRange,
  resolveSummaryCapacity,
} from './summary-budget.js';
import { latestDurableTarget, resolveSummaryTargets, summarizeWithChain } from './summary.js';
import { isPollutedWindowRecord, resolveLockedRouteWindow } from './window.js';
import {
  materializeUserMessageSection,
  stripMaterializedUserSection,
  validateCheckpointCoverage,
  validateSummaryStructure,
  validateUserMessageSection,
} from './validate.js';

const SESSION_MEMORY_KIND = 'compaction-weave/session-memory';
const SESSION_MEMORY_VERSION = 1;
const MAX_SESSION_MEMORY_BYTES = 4 * 1024 * 1024;
const STALE_UNPARSEABLE_LOCK_MS = 5000;
const STALE_FOREIGN_WORKER_LOCK_MS = 30000;
const SHA256_RE = /^[a-f0-9]{64}$/;

export const DEFAULT_SESSION_MEMORY_MIN_TOKENS = 24576;
export const DEFAULT_SESSION_MEMORY_UPDATE_INTERVAL_TOKENS = 16384;
export const DEFAULT_SESSION_MEMORY_UPDATE_INTERVAL_TURNS = 4;
export const DEFAULT_SESSION_MEMORY_COOLDOWN_MS = 60000;
export const DEFAULT_SESSION_MEMORY_MAX_BYTES = 12288;
export const DEFAULT_SESSION_MEMORY_MAX_CALLS_PER_SESSION = 8;

const DEFAULT_BG_MAX_TOKENS = 4096;
const MAX_LAST_RUN_AT_ENTRIES = 512;
export const JIT_HIGH_WATER_RATIO = 0.85;
export const DEFAULT_GLOBAL_BG_MAX_CALLS_PER_WINDOW = 24;
export const DEFAULT_GLOBAL_BG_MAX_INPUT_TOKENS_PER_WINDOW = 1_500_000;
export const DEFAULT_GLOBAL_BG_BUDGET_WINDOW_MS = 60 * 60 * 1000;
export const DEFAULT_SESSION_MEMORY_RATE_LIMIT_COOLDOWN_MS = 120_000;

const digest = (value) => createHash('sha256').update(value).digest('hex');
const isPlainObject = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));

function makeError(code, message, extra = undefined) {
  return Object.assign(new Error(message), { code, ...(extra ?? {}) });
}

const ACTIVE_LOCK_TOKENS = (globalThis[Symbol.for('dsh-compaction-weave.activeLockTokens')] ??= new Set());

function sameFileIdentity(a, b) {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
}

function inspectStaleLockAction(lockPath) {
  let stat;
  let raw;
  try {
    stat = statSync(lockPath, { bigint: true });
    raw = readFileSync(lockPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { action: 'retry', stat: null };
    return { action: 'locked', stat: null };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (isPlainObject(parsed) && parsed.released === true) {
    return { action: 'unlink', stat };
  }
  const validSchema =
    isPlainObject(parsed) &&
    Number.isSafeInteger(parsed.pid) &&
    parsed.pid > 0 &&
    (parsed.threadId === undefined || (Number.isSafeInteger(parsed.threadId) && parsed.threadId >= 0)) &&
    (parsed.at === undefined || (typeof parsed.at === 'string' && Number.isFinite(Date.parse(parsed.at)))) &&
    (parsed.token === undefined || (typeof parsed.token === 'string' && parsed.token.length > 0));

  if (!validSchema) {
    const ageMs = Date.now() - Number(stat.mtimeMs);
    return { action: Number.isFinite(ageMs) && ageMs >= STALE_UNPARSEABLE_LOCK_MS ? 'unlink' : 'locked', stat };
  }
  if (parsed.pid === process.pid) {
    if (
      parsed.threadId === threadId &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0
    ) {
      return { action: ACTIVE_LOCK_TOKENS.has(parsed.token) ? 'locked' : 'unlink', stat };
    }
    const mtimeAgeMs = Date.now() - Number(stat.mtimeMs);
    const parsedAtMs = typeof parsed.at === 'string' ? Date.parse(parsed.at) : Number.NaN;
    const parsedAgeMs = Number.isFinite(parsedAtMs) ? Date.now() - parsedAtMs : Number.NaN;
    const ageMs =
      Number.isFinite(mtimeAgeMs) && Number.isFinite(parsedAgeMs)
        ? Math.max(mtimeAgeMs, parsedAgeMs)
        : Number.isFinite(mtimeAgeMs)
          ? mtimeAgeMs
          : parsedAgeMs;
    return { action: Number.isFinite(ageMs) && ageMs >= STALE_FOREIGN_WORKER_LOCK_MS ? 'unlink' : 'locked', stat };
  }
  try {
    process.kill(parsed.pid, 0);
    return { action: 'locked', stat };
  } catch (error) {
    if (error?.code === 'ESRCH') return { action: 'unlink', stat };
    return { action: 'locked', stat };
  }
}

function reclaimStaleFile(targetPath, expectedStat, makeLockedError) {
  try {
    const preStat = statSync(targetPath, { bigint: true });
    if (!sameFileIdentity(preStat, expectedStat)) {
      throw makeLockedError(new Error('lock file identity changed before stale reclaim'));
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    if (error?.code === 'SESSION_MEMORY_LOCKED') throw error;
    throw makeLockedError(error);
  }
  const staleTmp = `${targetPath}.dead.${process.pid}.${randomUUID()}`;
  try {
    renameSync(targetPath, staleTmp);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw makeLockedError(error);
  }
  try {
    const movedStat = statSync(staleTmp, { bigint: true });
    if (!sameFileIdentity(movedStat, expectedStat)) {
      if (!existsSync(targetPath)) {
        try { renameSync(staleTmp, targetPath); } catch {}
      }
      throw makeLockedError(new Error('lock file identity changed during stale reclaim'));
    }
    unlinkSync(staleTmp);
  } catch (error) {
    if (error?.code === 'SESSION_MEMORY_LOCKED') throw error;
    if (error?.code !== 'ENOENT') throw makeLockedError(error);
  }
}

function releaseOwnedLock(targetPath, fd, token, ownerStat) {
  try {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
    let unlinked = false;
    try {
      const curStat = statSync(targetPath, { bigint: true });
      if (!sameFileIdentity(curStat, ownerStat)) return;
      unlinkSync(targetPath);
      unlinked = true;
    } catch (unlinkErr) {
      if (unlinkErr?.code === 'ENOENT') return;
    }
    if (!unlinked) {
      let markFd;
      try {
        markFd = openSync(targetPath, 'r+');
        if (sameFileIdentity(fstatSync(markFd, { bigint: true }), ownerStat)) {
          ftruncateSync(markFd, 0);
          writeSync(markFd, JSON.stringify({ released: true, pid: process.pid, token, at: new Date().toISOString() }), 0, 'utf8');
        }
      } catch {} finally {
        if (markFd !== undefined) {
          try { closeSync(markFd); } catch {}
        }
      }
    }
  } finally {
    if (token) ACTIVE_LOCK_TOKENS.delete(token);
  }
}

/**
 * Validate a persisted or candidate session memory payload, enforcing exact
 * `coveredThroughSeq` watermark alignment with `coveredSeqs.at(-1)` and `range.end`.
 * @param {unknown} memory
 * @returns {boolean}
 */
export function validateMemoryPayload(memory) {
  if (!isPlainObject(memory)) return false;
  if (typeof memory.sourceHash !== 'string' || !SHA256_RE.test(memory.sourceHash)) return false;
  if (typeof memory.policyFingerprint !== 'string' || !SHA256_RE.test(memory.policyFingerprint)) return false;
  if (
    !Array.isArray(memory.coveredSeqs) ||
    memory.coveredSeqs.length === 0 ||
    memory.coveredSeqs.some((s) => !Number.isSafeInteger(s) || s < 0) ||
    new Set(memory.coveredSeqs).size !== memory.coveredSeqs.length
  ) {
    return false;
  }
  if (!Number.isSafeInteger(memory.coveredThroughSeq) || memory.coveredThroughSeq < 0) return false;
  if (memory.coveredThroughSeq !== memory.coveredSeqs.at(-1)) return false;
  if (typeof memory.rawText !== 'string' || memory.rawText.trim().length === 0) return false;
  if (memory.range !== undefined) {
    if (
      !isPlainObject(memory.range) ||
      !Number.isSafeInteger(memory.range.start) ||
      !Number.isSafeInteger(memory.range.end) ||
      memory.range.start !== memory.coveredSeqs[0] ||
      memory.range.end !== memory.coveredSeqs.at(-1) ||
      memory.range.end !== memory.coveredThroughSeq
    ) {
      return false;
    }
  }
  if (memory.language !== undefined && memory.language !== 'zh' && memory.language !== 'en') return false;
  if (memory.provider !== undefined && memory.provider !== null && typeof memory.provider !== 'string') return false;
  if (memory.model !== undefined && memory.model !== null && typeof memory.model !== 'string') return false;
  if (memory.usage !== undefined && memory.usage !== null && !isPlainObject(memory.usage)) return false;
  if (
    memory.tokens !== undefined &&
    (typeof memory.tokens !== 'number' || !Number.isFinite(memory.tokens) || memory.tokens < 0)
  ) {
    return false;
  }
  if (memory.updatedAt !== undefined && (typeof memory.updatedAt !== 'string' || memory.updatedAt.trim().length === 0)) {
    return false;
  }
  return true;
}

function mergePolicy(baseConfig, overridePolicy) {
  const merged = { ...DEFAULT_CONFIG };
  if (isPlainObject(baseConfig)) {
    for (const [k, v] of Object.entries(baseConfig)) {
      if (v !== undefined) merged[k] = v;
    }
  }
  if (isPlainObject(overridePolicy)) {
    for (const [k, v] of Object.entries(overridePolicy)) {
      if (v !== undefined) merged[k] = v;
    }
    if (overridePolicy.retainTokens !== undefined && overridePolicy.retainRatio === undefined) {
      merged.retainRatio = DEFAULT_CONFIG.retainRatio;
    } else if (overridePolicy.retainRatio !== undefined && overridePolicy.retainTokens === undefined) {
      merged.retainTokens = null;
    }
  }
  const overrideHasMode = isPlainObject(overridePolicy) && overridePolicy.sessionMemoryMode !== undefined;
  const overrideHasEnabled = isPlainObject(overridePolicy) && overridePolicy.sessionMemoryEnabled !== undefined;
  const modeSource =
    overrideHasMode
      ? { sessionMemoryMode: overridePolicy.sessionMemoryMode }
      : overrideHasEnabled
        ? { sessionMemoryEnabled: overridePolicy.sessionMemoryEnabled }
        : merged;
  const mode = resolveSessionMemoryMode(modeSource);
  merged.sessionMemoryMode = mode;
  merged.sessionMemoryEnabled = mode !== 'off';
  return merged;
}

function resolveMaxCalls(policy, mode = resolveSessionMemoryMode(policy)) {
  const configured =
    Number.isSafeInteger(policy?.sessionMemoryMaxCallsPerSession) && policy.sessionMemoryMaxCallsPerSession >= 0
      ? policy.sessionMemoryMaxCallsPerSession
      : DEFAULT_SESSION_MEMORY_MAX_CALLS_PER_SESSION;
  return mode === 'jit' ? Math.min(1, configured) : configured;
}

function resolveMaxBytes(policy) {
  return Number.isSafeInteger(policy?.sessionMemoryMaxBytes) && policy.sessionMemoryMaxBytes > 0
    ? policy.sessionMemoryMaxBytes
    : DEFAULT_SESSION_MEMORY_MAX_BYTES;
}

function resolveRetainTokens(engine, session, agent, measurement, policy) {
  if (typeof policy.retainTokens === 'number' && Number.isFinite(policy.retainTokens) && policy.retainTokens >= 0) {
    return policy.retainTokens;
  }
  const liveTarget = liveModelSelectionTarget(agent);
  const liveProvider = typeof agent?.options?.provider === 'string' ? agent.options.provider.trim() : '';
  const liveModel = typeof agent?.options?.model === 'string' ? agent.options.model.trim() : '';
  let provider = liveTarget?.provider || (liveProvider && liveModel ? liveProvider : undefined);
  let model = liveTarget?.model || (liveProvider && liveModel ? liveModel : undefined);
  const header = typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined;
  const hProvider = typeof header?.config?.provider === 'string' ? header.config.provider.trim() : '';
  const hModel = typeof header?.config?.model === 'string' ? header.config.model.trim() : '';
  if (!provider || !model) {
    provider ??= hProvider || (liveProvider || undefined);
    model ??= hModel || (liveModel || undefined);
  }
  const mappedWindow = provider && model ? policy.windowProviderMap?.[`${provider}/${model}`] : undefined;
  let persistedWindow = null;
  try {
    if (engine?.sessionState && typeof engine.sessionState.read === 'function' && session?.id) {
      const state = engine.sessionState.read(session.id);
      const routeWin = resolveLockedRouteWindow(state?.window, provider, model);
      if (routeWin && !(isPollutedWindowRecord(routeWin) && mappedWindow)) {
        persistedWindow = routeWin.safetyWindow;
      }
    }
  } catch {
    /* read-only fallback */
  }
  const fallbackWindow = Math.max(
    policy.windowClampMin ?? DEFAULT_CONFIG.windowClampMin,
    policy.windowFallback ?? DEFAULT_CONFIG.windowFallback,
  );
  const window = persistedWindow ?? mappedWindow ?? fallbackWindow;
  const headerMax = header?.config?.maxTokens;
  const routeMismatch =
    Boolean(provider && model) &&
    ((Boolean(hProvider) && hProvider !== provider) || (Boolean(hModel) && hModel !== model));
  const reserved = !routeMismatch && typeof headerMax === 'number' && Number.isFinite(headerMax) && headerMax >= 0 ? headerMax : 0;
  try {
    return resolveCompactSpec(policy, window, reserved).retainTokens;
  } catch {
    return Math.max(0, Math.floor((measurement?.totalTokens ?? 0) * (policy.retainRatio ?? DEFAULT_CONFIG.retainRatio)));
  }
}

/**
 * Durable per-session store for background session memory, per-cycle billing
 * counters (`callsUsed`, reset after committed Weave compaction checkpoints), and
 * monotonic lifetime call counters (`totalCallsUsed`). Verifies SHA-256 checksums
 * and fails closed on corruption.
 */
export class SessionMemoryStore {
  /** @param {string} root */
  constructor(root) {
    if (typeof root !== 'string' || !root.trim()) {
      throw makeError('SESSION_MEMORY_INVALID', 'SessionMemoryStore requires a root directory.');
    }
    this.root = resolve(root);
  }

  /** @param {string} sessionId */
  file(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) {
      throw makeError('SESSION_MEMORY_INVALID', 'session memory requires a non-empty session id');
    }
    return join(this.root, `${digest(sessionId)}.json`);
  }

  /**
   * Read and verify the stored session memory record for `sessionId`.
   * Returns `null` if absent (`ENOENT`), and throws fail-closed (`SESSION_MEMORY_CORRUPT`)
   * if unreadable, malformed, or checksum/identity/watermark verification fails.
   * @param {string} sessionId
   * @returns {{ callsUsed: number, memory: object|null } | null}
   */
  read(sessionId) {
    const file = this.file(sessionId);
    let record;
    try {
      const stat = statSync(file);
      if (stat.size > MAX_SESSION_MEMORY_BYTES) {
        throw makeError('SESSION_MEMORY_CORRUPT', 'session memory record exceeds storage bound');
      }
      record = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      if (error?.code === 'SESSION_MEMORY_CORRUPT') throw error;
      throw makeError('SESSION_MEMORY_CORRUPT', `session memory unreadable: ${error?.message ?? error}`);
    }
    if (!isPlainObject(record)) {
      throw makeError('SESSION_MEMORY_CORRUPT', 'session memory record must be an object');
    }
    const { kind, version, sessionId: storedId, data, checksum } = record;
    if (
      kind !== SESSION_MEMORY_KIND ||
      version !== SESSION_MEMORY_VERSION ||
      storedId !== sessionId ||
      !isPlainObject(data) ||
      typeof checksum !== 'string' ||
      checksum !== digest(JSON.stringify({ kind, version, sessionId: storedId, data }))
    ) {
      throw makeError('SESSION_MEMORY_CORRUPT', 'session memory identity or checksum mismatch');
    }
    if (!Number.isSafeInteger(data.callsUsed) || data.callsUsed < 0) {
      throw makeError('SESSION_MEMORY_CORRUPT', 'session memory has invalid callsUsed counter');
    }
    const totalCallsUsed = data.totalCallsUsed === undefined ? data.callsUsed : data.totalCallsUsed;
    if (!Number.isSafeInteger(totalCallsUsed) || totalCallsUsed < data.callsUsed) {
      throw makeError('SESSION_MEMORY_CORRUPT', 'session memory has invalid totalCallsUsed counter');
    }
    if (data.memory !== null && !validateMemoryPayload(data.memory)) {
      throw makeError('SESSION_MEMORY_CORRUPT', 'session memory payload failed schema validation');
    }
    return {
      callsUsed: data.callsUsed,
      totalCallsUsed,
      memory: data.memory === null ? null : JSON.parse(JSON.stringify(data.memory)),
    };
  }

  _withLock(sessionId, fn) {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const file = this.file(sessionId);
    const lock = `${file}.lock`;
    let lockFd;
    let lockToken = null;
    let lockOwnerStat = null;
    const makeLockedError = (cause) =>
      makeError('SESSION_MEMORY_LOCKED', `session memory store is locked: ${lock}`, { cause });
    const acquireOwnedLock = () => {
      const fd = openSync(lock, 'wx', 0o600);
      const token = randomUUID();
      ACTIVE_LOCK_TOKENS.add(token);
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, threadId, token, at: new Date().toISOString() }));
        const ownerStat = fstatSync(fd, { bigint: true });
        lockFd = fd;
        lockToken = token;
        lockOwnerStat = ownerStat;
      } catch (err) {
        ACTIVE_LOCK_TOKENS.delete(token);
        try { closeSync(fd); } catch {}
        try { unlinkSync(lock); } catch {}
        throw err;
      }
    };
    try {
      try {
        acquireOwnedLock();
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        const inspected = inspectStaleLockAction(lock);
        if (inspected.action === 'locked') throw makeLockedError(error);
        if (inspected.action === 'unlink') {
          const reclaimGate = `${lock}.reclaim`;
          let reclaimFd;
          let reclaimToken = null;
          let reclaimOwnerStat = null;
          const acquireReclaimGate = () => {
            const fd = openSync(reclaimGate, 'wx', 0o600);
            const token = randomUUID();
            ACTIVE_LOCK_TOKENS.add(token);
            try {
              writeFileSync(fd, JSON.stringify({ pid: process.pid, threadId, token, at: new Date().toISOString() }));
              const ownerStat = fstatSync(fd, { bigint: true });
              reclaimFd = fd;
              reclaimToken = token;
              reclaimOwnerStat = ownerStat;
            } catch (err) {
              ACTIVE_LOCK_TOKENS.delete(token);
              try { closeSync(fd); } catch {}
              try { unlinkSync(reclaimGate); } catch {}
              throw err;
            }
          };
          try {
            acquireReclaimGate();
          } catch (gateError) {
            if (gateError?.code !== 'EEXIST') throw makeLockedError(gateError);
            const gateCheck = inspectStaleLockAction(reclaimGate);
            if (gateCheck.action === 'locked') throw makeLockedError(gateError);
            if (gateCheck.action === 'unlink') {
              reclaimStaleFile(reclaimGate, gateCheck.stat, makeLockedError);
            }
            try {
              acquireReclaimGate();
            } catch (retryGateErr) {
              throw makeLockedError(retryGateErr);
            }
          }
          try {
            if (!sameFileIdentity(statSync(reclaimGate, { bigint: true }), reclaimOwnerStat)) {
              throw makeLockedError(error);
            }
            const rechecked = inspectStaleLockAction(lock);
            if (rechecked.action === 'locked') throw makeLockedError(error);
            if (rechecked.action === 'unlink') {
              reclaimStaleFile(lock, rechecked.stat, makeLockedError);
            }
            if (!sameFileIdentity(statSync(reclaimGate, { bigint: true }), reclaimOwnerStat)) {
              throw makeLockedError(error);
            }
            try {
              acquireOwnedLock();
            } catch (retryError) {
              if (retryError?.code === 'EEXIST') throw makeLockedError(retryError);
              throw retryError;
            }
          } finally {
            releaseOwnedLock(reclaimGate, reclaimFd, reclaimToken, reclaimOwnerStat);
          }
        } else {
          try {
            acquireOwnedLock();
          } catch (retryError) {
            if (retryError?.code === 'EEXIST') throw makeLockedError(retryError);
            throw retryError;
          }
        }
        return fn(file);
      }
      return fn(file);
    } finally {
      if (lockFd !== undefined) {
        releaseOwnedLock(lock, lockFd, lockToken, lockOwnerStat);
      }
    }
  }

  _writeAtomic(file, sessionId, callsUsed, memory, options = {}) {
    if (!Number.isSafeInteger(callsUsed) || callsUsed < 0) {
      throw makeError('SESSION_MEMORY_INVALID', 'callsUsed must be a non-negative safe integer');
    }
    if (memory !== null && !validateMemoryPayload(memory)) {
      throw makeError('SESSION_MEMORY_INVALID', 'session memory payload is invalid');
    }
    let snapshotMemory = null;
    if (memory !== null) {
      try {
        snapshotMemory = JSON.parse(JSON.stringify(memory));
      } catch {
        throw makeError('SESSION_MEMORY_INVALID', 'session memory payload is not JSON-serializable');
      }
      if (!validateMemoryPayload(snapshotMemory)) {
        throw makeError('SESSION_MEMORY_INVALID', 'session memory payload is invalid after serialization');
      }
      const maxBytes = options?.maxBytes;
      if (Number.isSafeInteger(maxBytes) && maxBytes > 0) {
        const entryBytes = Buffer.byteLength(JSON.stringify(snapshotMemory), 'utf8');
        if (entryBytes > maxBytes) {
          throw makeError(
            'SESSION_MEMORY_TOO_LARGE',
            `session memory payload (${entryBytes} bytes) exceeds sessionMemoryMaxBytes (${maxBytes})`,
            { bytes: entryBytes, maxBytes },
          );
        }
      }
    }
    const totalCallsUsed = options?.totalCallsUsed === undefined ? callsUsed : options.totalCallsUsed;
    if (!Number.isSafeInteger(totalCallsUsed) || totalCallsUsed < callsUsed) {
      throw makeError('SESSION_MEMORY_INVALID', 'totalCallsUsed must be a safe integer >= callsUsed');
    }
    const data = { callsUsed, totalCallsUsed, memory: snapshotMemory };
    const payload = {
      kind: SESSION_MEMORY_KIND,
      version: SESSION_MEMORY_VERSION,
      sessionId,
      data,
    };
    const record = { ...payload, checksum: digest(JSON.stringify(payload)) };
    const serialized = `${JSON.stringify(record)}\n`;
    if (Buffer.byteLength(serialized, 'utf8') > MAX_SESSION_MEMORY_BYTES) {
      throw makeError('SESSION_MEMORY_INVALID', 'session memory record exceeds storage bound');
    }
    const temp = `${file}.${randomUUID()}.tmp`;
    let fd;
    try {
      fd = openSync(temp, 'wx', 0o600);
      writeFileSync(fd, serialized);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      atomicReplaceSync(temp, file);
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {}
      }
      try {
        unlinkSync(temp);
      } catch {}
    }
    return { callsUsed, totalCallsUsed, memory: snapshotMemory };
  }

  /**
   * Atomically increment per-cycle `callsUsed` and monotonic `totalCallsUsed`
   * (enforcing `maxCalls` against `callsUsed`) and optionally persist a new `memory` payload.
   * @param {string} sessionId
   * @param {((current:{callsUsed:number,nextCallsUsed:number,totalCallsUsed:number,nextTotalCallsUsed:number,memory:object|null})=>any)|{maxCalls?:number,memory?:object|null}} [updater]
   * @param {{ maxCalls?: number, maxBytes?: number }} [options]
   */
  recordAttempt(sessionId, updater = undefined, options = {}) {
    return this._withLock(sessionId, (file) => {
      const current = this.read(sessionId) ?? { callsUsed: 0, totalCallsUsed: 0, memory: null };
      const optionMax = isPlainObject(updater) && updater.maxCalls !== undefined ? updater.maxCalls : options?.maxCalls;
      if (Number.isSafeInteger(optionMax) && optionMax >= 0 && current.callsUsed >= optionMax) {
        throw makeError(
          'SESSION_MEMORY_MAX_CALLS',
          `session memory max calls (${optionMax}) reached for session`,
          { callsUsed: current.callsUsed, maxCalls: optionMax },
        );
      }
      const nextCalls = current.callsUsed + 1;
      const baseTotal = Math.max(current.totalCallsUsed ?? current.callsUsed, current.callsUsed);
      const nextTotalCalls = baseTotal + 1;
      let nextMemory = current.memory;
      if (typeof updater === 'function') {
        const res = updater({
          callsUsed: current.callsUsed,
          nextCallsUsed: nextCalls,
          totalCallsUsed: baseTotal,
          nextTotalCallsUsed: nextTotalCalls,
          memory: current.memory ? JSON.parse(JSON.stringify(current.memory)) : null,
        });
        if (isPlainObject(res)) {
          if (Number.isSafeInteger(res.maxCalls) && res.maxCalls >= 0 && current.callsUsed >= res.maxCalls) {
            throw makeError(
              'SESSION_MEMORY_MAX_CALLS',
              `session memory max calls (${res.maxCalls}) reached for session`,
              { callsUsed: current.callsUsed, maxCalls: res.maxCalls },
            );
          }
          if ('memory' in res && res.memory !== undefined) {
            nextMemory = res.memory;
          } else if ('sourceHash' in res && 'rawText' in res) {
            nextMemory = res;
          }
        }
      } else if (isPlainObject(updater) && 'memory' in updater && updater.memory !== undefined) {
        nextMemory = updater.memory;
      }
      return this._writeAtomic(file, sessionId, nextCalls, nextMemory, { ...options, totalCallsUsed: nextTotalCalls });
    });
  }

  /**
   * Atomically update stored `memory` without incrementing `callsUsed`.
   * @param {string} sessionId
   * @param {object|null} memory
   * @param {{ maxBytes?: number }} [options]
   */
  saveMemory(sessionId, memory, options = {}) {
    return this._withLock(sessionId, (file) => {
      const current = this.read(sessionId) ?? { callsUsed: 0, totalCallsUsed: 0, memory: null };
      const totalCallsUsed = Math.max(current.totalCallsUsed ?? current.callsUsed, current.callsUsed);
      return this._writeAtomic(file, sessionId, current.callsUsed, memory, { ...options, totalCallsUsed });
    });
  }

  /**
   * Clear stored `memory` while preserving `callsUsed` by default so deleting cached
   * memory cannot reset the per-cycle billing fuse unless `resetCycle: true` (after a
   * committed compaction checkpoint) or explicit `keepBillingCounter: false` is passed.
   * @param {string} sessionId
   * @param {{ keepBillingCounter?: boolean, resetCycle?: boolean }} [options]
   */
  clear(sessionId, { keepBillingCounter = true, resetCycle = false } = {}) {
    return this._withLock(sessionId, (file) => {
      const current = this.read(sessionId);
      if (current === null) return false;
      const currentTotal = Math.max(current.totalCallsUsed ?? current.callsUsed, current.callsUsed);
      if (resetCycle === true) {
        this._writeAtomic(file, sessionId, 0, null, { totalCallsUsed: currentTotal });
        return true;
      }
      if (keepBillingCounter === false) {
        this._writeAtomic(file, sessionId, 0, null, { totalCallsUsed: 0 });
        return true;
      }
      this._writeAtomic(file, sessionId, current.callsUsed, null, { totalCallsUsed: currentTotal });
      return true;
    });
  }

  /** Reset current-cycle `callsUsed` to 0 after a committed compaction while keeping monotonic `totalCallsUsed`. */
  resetCycle(sessionId) {
    return this.clear(sessionId, { resetCycle: true });
  }

  /** Explicitly remove all persisted session memory records and billing counters under `this.root`. */
  resetAll() {
    if (!existsSync(this.root)) return 0;
    let removed = 0;
    for (const name of readdirSync(this.root)) {
      if (!name.endsWith('.json') && !name.endsWith('.tmp') && !name.endsWith('.lock')) continue;
      try {
        unlinkSync(join(this.root, name));
        if (name.endsWith('.json')) removed += 1;
      } catch {}
    }
    return removed;
  }
}

/**
 * Compute a deterministic SHA-256 digest over `(seq, event.type, derivedMessage)` for `seqs`.
 * @param {object} session
 * @param {readonly number[]} seqs
 * @returns {string|null}
 */
export function computeSessionMemorySourceHash(session, seqs) {
  if (!session || !Array.isArray(seqs)) return null;
  const payload = seqs.map((seq) => {
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined;
    const message =
      event && typeof session.deriveEventMessage === 'function'
        ? (session.deriveEventMessage(event) ?? null)
        : null;
    return [seq, event?.type ?? null, message];
  });
  return digest(JSON.stringify(payload));
}

/**
 * Verify that `coveredSeqs` remain contiguously present in `session.surface.nodes`,
 * preserve tool-call/result pairing boundaries, and still hash identically to
 * `expectedSourceHash` even if unrelated tail nodes changed.
 * @param {object} session
 * @param {readonly number[]} coveredSeqs
 * @param {string} expectedSourceHash
 * @returns {boolean}
 */
export function isCoveredSpanIntact(session, coveredSeqs, expectedSourceHash) {
  if (
    !session ||
    !Array.isArray(coveredSeqs) ||
    coveredSeqs.length === 0 ||
    typeof expectedSourceHash !== 'string' ||
    !SHA256_RE.test(expectedSourceHash)
  ) {
    return false;
  }
  const nodes = session.surface?.nodes ?? [];
  const startIdx = nodes.indexOf(coveredSeqs[0]);
  if (startIdx < 0) return false;
  for (let i = 0; i < coveredSeqs.length; i += 1) {
    if (nodes[startIdx + i] !== coveredSeqs[i]) return false;
  }
  let balanced = false;
  try {
    balanced =
      toolPairingBalancedBefore(session, coveredSeqs[0]) &&
      toolPairingBalancedAfter(session, coveredSeqs.at(-1));
  } catch {
    return false;
  }
  if (!balanced) return false;
  return computeSessionMemorySourceHash(session, coveredSeqs) === expectedSourceHash;
}

/**
 * Compute a deterministic SHA-256 fingerprint over the summary/memory-relevant policy fields.
 * @param {Record<string, unknown>|undefined} policy
 * @returns {string}
 */
export function computeSessionMemoryPolicyFingerprint(policy) {
  const p = isPlainObject(policy) ? policy : {};
  const extraKinds = Array.isArray(p.extraReferenceSourceKinds)
    ? [...new Set(p.extraReferenceSourceKinds.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))].sort()
    : [];
  const extraPrefixes = Array.isArray(p.extraReferencePrefixes)
    ? [...new Set(p.extraReferencePrefixes.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))].sort()
    : [];
  const auditCoverageScope = p.auditCoverageScope ?? DEFAULT_CONFIG.auditCoverageScope;
  const canonical = {
    language: p.language ?? DEFAULT_CONFIG.language,
    retainRatio: p.retainRatio ?? DEFAULT_CONFIG.retainRatio,
    retainTokens: p.retainTokens ?? DEFAULT_CONFIG.retainTokens,
    preserveRecentMessages: p.preserveRecentMessages ?? DEFAULT_CONFIG.preserveRecentMessages,
    preserveRecentUserTokens: p.preserveRecentUserTokens ?? DEFAULT_CONFIG.preserveRecentUserTokens,
    auditEnabled: p.auditEnabled ?? DEFAULT_CONFIG.auditEnabled,
    auditCoverageThreshold: p.auditCoverageThreshold ?? DEFAULT_CONFIG.auditCoverageThreshold,
    auditBlockOnLoss: p.auditBlockOnLoss ?? DEFAULT_CONFIG.auditBlockOnLoss,
    auditProvenanceBlock: p.auditProvenanceBlock ?? DEFAULT_CONFIG.auditProvenanceBlock,
    ...(auditCoverageScope !== DEFAULT_CONFIG.auditCoverageScope ? { auditCoverageScope } : {}),
    archiveEnabled: p.archiveEnabled ?? DEFAULT_CONFIG.archiveEnabled,
    summarizationProvider: p.summarizationProvider ?? DEFAULT_CONFIG.summarizationProvider,
    summarizationModel: p.summarizationModel ?? DEFAULT_CONFIG.summarizationModel,
    maxTokens: p.maxTokens ?? DEFAULT_CONFIG.maxTokens,
    extraReferenceSourceKinds: extraKinds,
    extraReferencePrefixes: extraPrefixes,
  };
  return digest(JSON.stringify(canonical));
}

/**
 * Count authentic user conversation turns across `seqs` using `isUserInput`
 * (ignoring assistant/tool/system messages, checkpoints, external folds,
 * system-reminders, bare reference prefixes, built-in bridges like `wechat`/`qq`,
 * and any active `extraReferenceSourceKinds`/`extraReferencePrefixes`).
 *
 * @param {object} session
 * @param {readonly number[]} seqs
 * @param {{ extraReferenceSourceKinds?: readonly string[], extraReferencePrefixes?: readonly string[] }} [options]
 * @returns {number}
 */
export function countConversationTurns(session, seqs, options = undefined) {
  if (!session || typeof session.eventAt !== 'function' || !Array.isArray(seqs) || seqs.length === 0) {
    return 0;
  }
  const run = () => {
    let turns = 0;
    for (const seq of seqs) {
      if (!Number.isSafeInteger(seq) || seq < 0) continue;
      const event = session.eventAt(seq);
      if (!event || event.type !== 'user/message') continue;
      if (isExternalFoldEvent(event, session)) continue;
      const derived =
        typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : event.data;
      const source = event.data?.source ?? derived?.source;
      const message =
        derived && typeof derived === 'object'
          ? (source ? { ...derived, source } : derived)
          : event.data;
      if (isUserInput(message)) {
        turns += 1;
      }
    }
    return turns;
  };
  if (
    options &&
    (options.extraReferenceSourceKinds !== undefined || options.extraReferencePrefixes !== undefined)
  ) {
    return withReferencePolicy(options, run);
  }
  return run();
}

/**
 * Validate whether stored session memory applies to `candidateSeqs` (either an exact match
 * or a contiguous tool-pairing-balanced prefix) under the current `policy`.
 * Returns `null` on missing, mismatched, unbalanced, or corrupt records.
 *
 * @param {SessionMemoryStore} store
 * @param {object} session
 * @param {readonly number[]} candidateSeqs
 * @param {Record<string, unknown>|undefined} policy
 * @returns {null | { kind: 'exact', record: object, memory: object, coveredSeqs: number[], deltaSeqs: number[], coveredThroughSeq: number } | { kind: 'prefix', record: object, memory: object, coveredSeqs: number[], deltaSeqs: number[], coveredThroughSeq: number }}
 */
export function readValidSessionMemory(store, session, candidateSeqs, policy) {
  if (!store || typeof store.read !== 'function' || !session?.id) return null;
  if (!Array.isArray(candidateSeqs) || candidateSeqs.length === 0) return null;

  const verify = () => {
    let record;
    try {
      record = store.read(session.id);
    } catch {
      return null;
    }
    const memory = record?.memory;
    if (!memory || !validateMemoryPayload(memory)) return null;
    if (memory.policyFingerprint !== computeSessionMemoryPolicyFingerprint(policy)) return null;

    const covered = memory.coveredSeqs;
    const coveredThroughSeq = memory.coveredThroughSeq;
    if (!Number.isSafeInteger(coveredThroughSeq) || coveredThroughSeq !== covered.at(-1)) return null;
    if (covered.length > candidateSeqs.length) return null;
    for (let i = 0; i < covered.length; i += 1) {
      if (candidateSeqs[i] !== covered[i]) return null;
    }

    let balanced = false;
    try {
      balanced =
        toolPairingBalancedBefore(session, covered[0]) &&
        toolPairingBalancedAfter(session, coveredThroughSeq);
    } catch {
      return null;
    }
    if (!balanced) return null;

    const actualHash = computeSessionMemorySourceHash(session, covered);
    if (!actualHash || actualHash !== memory.sourceHash) return null;

    if (covered.length === candidateSeqs.length) {
      return {
        kind: 'exact',
        record,
        memory,
        coveredSeqs: [...covered],
        deltaSeqs: [],
        coveredThroughSeq,
      };
    }

    return {
      kind: 'prefix',
      record,
      memory,
      coveredSeqs: [...covered],
      deltaSeqs: candidateSeqs.slice(covered.length),
      coveredThroughSeq,
    };
  };

  if (
    policy &&
    (policy.extraReferenceSourceKinds !== undefined || policy.extraReferencePrefixes !== undefined)
  ) {
    return withReferencePolicy(policy, verify);
  }
  return verify();
}

/**
 * Coordinates opt-in background session memory refreshes with strict single-flight,
 * cooldown, turn/token thresholds, payload size bounds, and hard per-session billing caps.
 * Never modifies session surface or compaction breaker state.
 */
export class SessionMemoryManager {
  /**
   * @param {object} engine
   * @param {{ globalMaxCallsPerWindow?: number, globalMaxInputTokensPerWindow?: number, globalBudgetWindowMs?: number, rateLimitCooldownMs?: number }} [options]
   */
  constructor(engine, options = {}) {
    this.engine = engine;
    /** @type {Map<string, { controller: AbortController, promise: Promise<any>, cleared?: boolean }>} */
    this.inFlight = new Map();
    /** @type {Map<string, AbortController>} */
    this._scheduling = new Map();
    /** @type {Map<string, number>} */
    this.lastRunAt = new Map();
    /** @type {Map<string, { count: number, lastMaxBytes: number, lastCoveredSeq: number }>} */
    this._oversizedRuns = new Map();
    this._globalCalls = [];
    this._globalMaxCallsPerWindow =
      Number.isSafeInteger(options?.globalMaxCallsPerWindow) && options.globalMaxCallsPerWindow >= 0
        ? options.globalMaxCallsPerWindow
        : DEFAULT_GLOBAL_BG_MAX_CALLS_PER_WINDOW;
    this._globalMaxInputTokensPerWindow =
      Number.isFinite(options?.globalMaxInputTokensPerWindow) && options.globalMaxInputTokensPerWindow >= 0
        ? options.globalMaxInputTokensPerWindow
        : DEFAULT_GLOBAL_BG_MAX_INPUT_TOKENS_PER_WINDOW;
    this._globalBudgetWindowMs =
      Number.isFinite(options?.globalBudgetWindowMs) && options.globalBudgetWindowMs > 0
        ? options.globalBudgetWindowMs
        : DEFAULT_GLOBAL_BG_BUDGET_WINDOW_MS;
    this._rateLimitCooldownMs =
      Number.isFinite(options?.rateLimitCooldownMs) && options.rateLimitCooldownMs >= 0
        ? options.rateLimitCooldownMs
        : DEFAULT_SESSION_MEMORY_RATE_LIMIT_COOLDOWN_MS;
    this._rateLimitUntil = 0;
    this._waitingSessions = new Set();
    this.disposed = false;
  }

  _pruneGlobalBudget(now = Date.now()) {
    const cutoff = now - this._globalBudgetWindowMs;
    if (this._globalCalls.length === 0) return;
    this._globalCalls = this._globalCalls.filter((item) => item.at > cutoff);
  }

  _checkGlobalBudget(now = Date.now(), estimatedInputTokens = 0) {
    this._pruneGlobalBudget(now);
    const usedTokens = this._globalCalls.reduce((sum, item) => sum + item.inputTokens, 0);
    const calls = this._globalCalls.length;
    if (calls >= this._globalMaxCallsPerWindow) {
      return { ok: false, calls, usedTokens };
    }
    if (calls > 0 && usedTokens + Math.max(0, estimatedInputTokens) > this._globalMaxInputTokensPerWindow) {
      return { ok: false, calls, usedTokens };
    }
    return { ok: true, calls, usedTokens };
  }

  _reserveGlobalBudget(now = Date.now(), estimatedInputTokens = 0) {
    const verdict = this._checkGlobalBudget(now, estimatedInputTokens);
    if (!verdict.ok) {
      throw makeError('SESSION_MEMORY_GLOBAL_BUDGET', 'cross-session background session memory budget exhausted', verdict);
    }
    const entry = { at: now, inputTokens: Math.max(0, Math.round(estimatedInputTokens)) };
    this._globalCalls.push(entry);
    return entry;
  }

  _reconcileGlobalBudget(budgetEntry, actualUsage) {
    if (!budgetEntry || !actualUsage || typeof actualUsage !== 'object') return;
    const actualIn = actualUsage.inputTokens ?? actualUsage.promptTokens ?? actualUsage.input_tokens;
    if (typeof actualIn === 'number' && Number.isFinite(actualIn) && actualIn > 0) {
      budgetEntry.inputTokens = Math.round(actualIn);
    }
  }

  _store() {
    const archiveRoot = this.engine?.archive?.root ?? this.engine?.config?.archiveDir;
    let root;
    if (typeof this.engine?.sessionMemoryRoot === 'string' && this.engine.sessionMemoryRoot.trim()) {
      root = this.engine.sessionMemoryRoot;
    } else if (typeof archiveRoot === 'string' && archiveRoot.trim()) {
      root = join(dirname(resolve(archiveRoot)), 'session-memory');
    } else if (typeof this.engine?.sessionState?.root === 'string' && this.engine.sessionState.root.trim()) {
      root = join(dirname(resolve(this.engine.sessionState.root)), 'session-memory');
    } else {
      throw makeError('SESSION_MEMORY_UNAVAILABLE', 'unable to resolve session memory storage root');
    }
    return new SessionMemoryStore(root);
  }

  _log(level, message) {
    try {
      if (typeof this.engine?.log === 'function') {
        this.engine.log(level, message);
      } else {
        this.engine?.ctx?.logger?.[level]?.(`[compaction-weave] ${message}`);
      }
    } catch {}
  }

  _recordLastRunAt(sessionId, timestamp = Date.now()) {
    if (typeof sessionId !== 'string' || !sessionId) return;
    if (this.lastRunAt.has(sessionId)) {
      this.lastRunAt.delete(sessionId);
    } else if (this.lastRunAt.size >= MAX_LAST_RUN_AT_ENTRIES) {
      this.lastRunAt.delete(this.lastRunAt.keys().next().value);
    }
    this.lastRunAt.set(sessionId, timestamp);
  }

  _recordOversizedRun(sessionId, entry) {
    if (typeof sessionId !== 'string' || !sessionId) return;
    if (this._oversizedRuns.has(sessionId)) {
      this._oversizedRuns.delete(sessionId);
    } else if (this._oversizedRuns.size >= MAX_LAST_RUN_AT_ENTRIES) {
      this._oversizedRuns.delete(this._oversizedRuns.keys().next().value);
    }
    this._oversizedRuns.set(sessionId, entry);
  }

  _seqTokens(session, measurement, seqs) {
    const costs = new Map();
    if (measurement?.pricedBySeq instanceof Map) {
      for (const [seq, tok] of measurement.pricedBySeq) {
        if (typeof seq === 'number' && Number.isFinite(tok)) costs.set(seq, tok);
      }
    }
    if (Array.isArray(measurement?.nodes)) {
      for (const node of measurement.nodes) {
        if (!node || typeof node !== 'object' || typeof node.seq !== 'number') continue;
        const tok = typeof node.tokens === 'number' && Number.isFinite(node.tokens)
          ? node.tokens
          : node.heuristicTokens;
        if (typeof tok === 'number' && Number.isFinite(tok)) costs.set(node.seq, tok);
      }
    }
    if (Array.isArray(measurement?.pricedNodes)) {
      for (const node of measurement.pricedNodes) {
        if (node && typeof node.seq === 'number' && typeof node.tokens === 'number' && Number.isFinite(node.tokens)) {
          costs.set(node.seq, node.tokens);
        }
      }
    }
    let total = 0;
    for (const seq of seqs) {
      const known = costs.get(seq);
      if (typeof known === 'number' && known > 0) {
        total += known;
        continue;
      }
      const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined;
      const message = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : undefined;
      total += estimateHostHeuristicMessage(message);
    }
    return total;
  }

  _estimateTokens(blocks) {
    if (typeof this.engine?._estimateCheckpointTokens === 'function') {
      try {
        const value = this.engine._estimateCheckpointTokens(blocks);
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
      } catch {}
    }
    return estimateContentTokens(blocks);
  }

  _diagnosticReportContext(agent, windowLookupFailure = null) {
    let base = null;
    if (typeof this.engine?._diagnosticContext === 'function') {
      try {
        base = this.engine._diagnosticContext(agent);
      } catch {}
    }
    const wlf = sanitizeWindowLookupFailure(windowLookupFailure ?? base?.windowLookupFailure);
    if (!wlf) return base ?? {};
    return { ...(base ?? {}), windowLookupFailure: wlf };
  }

  /** @param {Record<string, unknown>|undefined} [policy] */
  isEnabled(policy = undefined) {
    return resolveSessionMemoryMode(mergePolicy(this.engine?.config, policy)) !== 'off';
  }

  /**
   * @param {string} sessionId
   * @param {Record<string, unknown>|undefined} [policy]
   */
  status(sessionId, policy = undefined) {
    const effectivePolicy = mergePolicy(this.engine?.config, policy);
    const mode = resolveSessionMemoryMode(effectivePolicy);
    const enabled = mode !== 'off';
    const maxCalls = resolveMaxCalls(effectivePolicy, mode);
    const updating = typeof sessionId === 'string' && sessionId.length > 0 ? this.inFlight.has(sessionId) : false;
    if (typeof sessionId !== 'string' || !sessionId) {
      return {
        mode,
        enabled,
        ready: false,
        updating: false,
        coveredNodes: 0,
        coveredThroughSeq: null,
        updatedAt: null,
        callsUsed: 0,
        totalCallsUsed: 0,
        maxCalls,
      };
    }
    let record = null;
    try {
      record = this._store().read(sessionId);
    } catch {
      return {
        mode,
        enabled,
        ready: false,
        updating,
        coveredNodes: 0,
        coveredThroughSeq: null,
        updatedAt: null,
        callsUsed: 0,
        totalCallsUsed: 0,
        maxCalls,
      };
    }
    const mem = record?.memory ?? null;
    const callsUsed = record?.callsUsed ?? 0;
    return {
      mode,
      enabled,
      ready: Boolean(mem),
      updating,
      coveredNodes: mem?.coveredSeqs?.length ?? 0,
      coveredThroughSeq: Number.isSafeInteger(mem?.coveredThroughSeq) ? mem.coveredThroughSeq : null,
      updatedAt: mem?.updatedAt ?? null,
      callsUsed,
      totalCallsUsed: record?.totalCallsUsed ?? callsUsed,
      maxCalls,
    };
  }

  /** @param {string} sessionId */
  cancel(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return false;
    let cancelled = false;
    const planningController = this._scheduling.get(sessionId);
    if (planningController) {
      planningController.abort(makeError('ABORTED', 'session memory update cancelled'));
      cancelled = true;
    }
    const entry = this.inFlight.get(sessionId);
    if (entry) {
      entry.controller.abort(makeError('ABORTED', 'session memory update cancelled'));
      cancelled = true;
    }
    return cancelled;
  }

  /** @param {string} sessionId */
  async waitFor(sessionId) {
    const entry = typeof sessionId === 'string' && sessionId ? this.inFlight.get(sessionId) : null;
    if (!entry) return null;
    return entry.promise;
  }

  /**
   * Short-timeout wait for an already-in-flight background refresh so foreground compaction
   * can reuse nearly-finished work when compatible, or cancel and fall back cleanly.
   * Returns 0ms immediately when idle/planning (`none`) or incompatible (`incompatible`).
   *
   * @param {string} sessionId
   * @param {{ timeoutMs?: number, signal?: AbortSignal, policy?: Record<string, unknown>, expectedStartSeq?: number }} [options]
   * @returns {Promise<{ status: 'completed', result: any } | { status: 'timeout' } | { status: 'none' } | { status: 'incompatible', reason: string }>}
   */
  async waitForWithin(sessionId, { timeoutMs = 4000, signal, policy, expectedStartSeq, session } = {}) {
    if (typeof sessionId !== 'string' || !sessionId || !this.inFlight.has(sessionId)) {
      return { status: 'none' };
    }
    const entry = this.inFlight.get(sessionId);
    if (!entry || !entry.promise || entry.cleared || entry.controller?.signal?.aborted) {
      return { status: 'none' };
    }
    const liveSession = session ?? entry.session;
    if (
      liveSession &&
      ((liveSession.surface?.replaceGeneration ?? 0) !== entry.surfaceGeneration ||
        (liveSession.surface?.contentGeneration ?? 0) !== entry.contentGeneration)
    ) {
      const intact =
        typeof entry.sourceHash === 'string' &&
        isCoveredSpanIntact(liveSession, entry.coveredSeqs, entry.sourceHash);
      if (!intact) {
        traceStagePoint('sessionMemoryWait', {
          reason: 'scope-invalidated',
          coveredCount: Array.isArray(entry.coveredSeqs) ? entry.coveredSeqs.length : 0,
        });
        return { status: 'incompatible', reason: 'surface-generation-mismatch' };
      }
    }
    if (policy !== undefined) {
      const expectedFp = computeSessionMemoryPolicyFingerprint(mergePolicy(this.engine?.config, policy));
      if (entry.policyFingerprint && expectedFp !== entry.policyFingerprint) {
        traceStagePoint('sessionMemoryWait', { reason: 'policy-mismatch' });
        return { status: 'incompatible', reason: 'policy-mismatch' };
      }
    }
    if (
      Number.isSafeInteger(expectedStartSeq) &&
      Number.isSafeInteger(entry.startSeq) &&
      entry.startSeq !== expectedStartSeq
    ) {
      traceStagePoint('sessionMemoryWait', { reason: 'start-seq-mismatch' });
      return { status: 'incompatible', reason: 'start-seq-mismatch' };
    }
    if (signal?.aborted) {
      throw signal.reason ?? makeError('ABORTED', 'session memory wait aborted');
    }
    const waitMs = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? Math.floor(timeoutMs) : 4000;
    if (waitMs === 0) {
      traceStagePoint('sessionMemoryWait', { reason: 'timeout' });
      return { status: 'timeout' };
    }

    let timer;
    let onAbort;
    this._waitingSessions.add(sessionId);
    try {
      const racers = [
        entry.promise.then((result) => ({ status: 'completed', result })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ status: 'timeout' }), waitMs);
          timer.unref?.();
        }),
      ];
      if (signal && typeof signal.addEventListener === 'function') {
        racers.push(
          new Promise((_resolve, reject) => {
            onAbort = () => reject(signal.reason ?? makeError('ABORTED', 'session memory wait aborted'));
            signal.addEventListener('abort', onAbort, { once: true });
          }),
        );
      }
      return await Promise.race(racers);
    } finally {
      this._waitingSessions.delete(sessionId);
      if (timer !== undefined) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener?.('abort', onAbort);
    }
  }

  dispose() {
    this.disposed = true;
    for (const controller of this._scheduling.values()) {
      try {
        controller.abort(makeError('ABORTED', 'session memory manager disposed'));
      } catch {}
    }
    this._scheduling.clear();
    for (const entry of this.inFlight.values()) {
      try {
        entry.controller.abort(makeError('ABORTED', 'session memory manager disposed'));
      } catch {}
    }
    this.inFlight.clear();
    this._waitingSessions.clear();
    this.lastRunAt.clear();
    this._oversizedRuns.clear();
  }

  /**
   * @param {string} sessionId
   * @param {{ keepBillingCounter?: boolean, resetCycle?: boolean }} [options]
   */
  clear(sessionId, options) {
    if (typeof sessionId !== 'string' || !sessionId) return false;
    const entry = this.inFlight.get(sessionId);
    if (entry) entry.cleared = true;
    this.cancel(sessionId);
    this.lastRunAt.delete(sessionId);
    this._oversizedRuns.delete(sessionId);
    return this._store().clear(sessionId, options);
  }

  /**
   * Scoped invalidation preserving both cached and in-flight session memory when a
   * mutation's `affectedSeqs` are strictly disjoint from `coveredSeqs` and the
   * covered span still hashes cleanly. Never resets `callsUsed`.
   *
   * @param {string} sessionId
   * @param {{ session?: object|null, affectedSeqs?: readonly number[]|null, reason?: string, force?: boolean }} [options]
   */
  invalidateIfAffected(sessionId, { session = null, affectedSeqs = null, reason = 'unknown', force = false } = {}) {
    if (typeof sessionId !== 'string' || !sessionId) {
      return { invalidatedInFlight: false, invalidatedStored: false, preserved: false };
    }
    const validScope =
      !force &&
      Array.isArray(affectedSeqs) &&
      affectedSeqs.length > 0 &&
      affectedSeqs.every((s) => Number.isSafeInteger(s) && s >= 0);

    if (!validScope) {
      const cancelled = this.cancel(sessionId);
      const entry = this.inFlight.get(sessionId);
      if (entry) entry.cleared = true;
      let cleared = false;
      try {
        const store = this._store();
        if (existsSync(store.file(sessionId))) {
          cleared = store.clear(sessionId, { keepBillingCounter: true });
        }
      } catch {}
      this.lastRunAt.delete(sessionId);
      this._oversizedRuns.delete(sessionId);
      if (cancelled || cleared) {
        traceStagePoint('sessionMemoryInvalidate', {
          reason: 'scope-invalidated',
          mode: 'full',
          op: reason,
        });
      }
      return { invalidatedInFlight: cancelled, invalidatedStored: cleared, preserved: false };
    }

    const affectedSet = new Set(affectedSeqs);
    const planningController = this._scheduling.get(sessionId);
    if (planningController) {
      try {
        planningController.abort(makeError('ABORTED', 'session memory update cancelled'));
      } catch {}
    }

    const overlaps = (coveredSeqs, sourceHash) => {
      if (!Array.isArray(coveredSeqs) || coveredSeqs.length === 0) return true;
      if (coveredSeqs.some((seq) => affectedSet.has(seq))) return true;
      if (session && typeof sourceHash === 'string' && !isCoveredSpanIntact(session, coveredSeqs, sourceHash)) {
        return true;
      }
      return false;
    };

    let invalidatedInFlight = false;
    let preserved = false;
    const entry = this.inFlight.get(sessionId);
    if (entry) {
      if (overlaps(entry.coveredSeqs, entry.sourceHash)) {
        entry.cleared = true;
        try {
          entry.controller.abort(makeError('ABORTED', 'session memory update cancelled'));
        } catch {}
        invalidatedInFlight = true;
        traceStagePoint('sessionMemoryInvalidate', {
          reason: 'scope-invalidated',
          mode: 'in-flight',
          op: reason,
          affectedCount: affectedSet.size,
          coveredCount: Array.isArray(entry.coveredSeqs) ? entry.coveredSeqs.length : 0,
        });
      } else {
        preserved = true;
        traceStagePoint('sessionMemoryInvalidate', {
          outcome: 'preserved',
          mode: 'in-flight',
          op: reason,
          affectedCount: affectedSet.size,
          coveredCount: entry.coveredSeqs.length,
        });
      }
    }

    let invalidatedStored = false;
    try {
      const store = this._store();
      if (existsSync(store.file(sessionId))) {
        let record = null;
        let corrupt = false;
        try {
          record = store.read(sessionId);
        } catch {
          corrupt = true;
        }
        if (corrupt) {
          invalidatedStored = store.clear(sessionId, { keepBillingCounter: true });
          traceStagePoint('sessionMemoryInvalidate', {
            reason: 'scope-invalidated',
            mode: 'stored',
            op: reason,
            affectedCount: affectedSet.size,
          });
        } else if (record?.memory) {
          if (overlaps(record.memory.coveredSeqs, record.memory.sourceHash)) {
            invalidatedStored = store.clear(sessionId, { keepBillingCounter: true });
            traceStagePoint('sessionMemoryInvalidate', {
              reason: 'scope-invalidated',
              mode: 'stored',
              op: reason,
              affectedCount: affectedSet.size,
              coveredCount: record.memory.coveredSeqs.length,
            });
          } else {
            preserved = true;
            traceStagePoint('sessionMemoryInvalidate', {
              outcome: 'preserved',
              mode: 'stored',
              op: reason,
              affectedCount: affectedSet.size,
              coveredCount: record.memory.coveredSeqs.length,
            });
          }
        }
      }
    } catch {}

    if (invalidatedInFlight || invalidatedStored) {
      this.lastRunAt.delete(sessionId);
      this._oversizedRuns.delete(sessionId);
    }
    return { invalidatedInFlight, invalidatedStored, preserved };
  }

  /** @param {string} sessionId */
  /** Reset current-cycle `callsUsed` to 0 after a committed compaction checkpoint. */
  resetCycle(sessionId) {
    return this.clear(sessionId, { resetCycle: true });
  }

  /**
   * Look up verified cached session memory for `candidateSeqs` when opt-in is enabled.
   * Re-verifies checksum, sessionId, sourceHash, policyFingerprint, `coveredThroughSeq`,
   * and `toolPairingBalancedAfter`. Degrades corrupt files safely to `null`.
   *
   * @param {object} session
   * @param {readonly number[]} candidateSeqs
   * @param {Record<string, unknown>|undefined} [policy]
   * @param {{ allowPrefixSplit?: boolean }} [options]
   * @returns {null | { mode: 'exact', memory: object, coveredSeqs: number[], tailSeqs: [], coveredThroughSeq: number } | { mode: 'prefix', memory: object, coveredSeqs: number[], tailSeqs: number[], coveredThroughSeq: number }}
   */
  matchForSpan(session, candidateSeqs, policy = undefined, { allowPrefixSplit = false } = {}) {
    const effectivePolicy = mergePolicy(this.engine?.config, policy);
    if (resolveSessionMemoryMode(effectivePolicy) === 'off') {
      return null;
    }
    if (!session || typeof session.id !== 'string' || !session.id) {
      return null;
    }
    if (!Array.isArray(candidateSeqs) || candidateSeqs.length === 0) {
      return null;
    }

    return withReferencePolicy(effectivePolicy, () => {
      let record;
      try {
        record = this._store().read(session.id);
      } catch {
        traceStagePoint('sessionMemoryReuse', { reason: 'corrupt' });
        return null;
      }

      const memory = record?.memory;
      if (!memory) {
        traceStagePoint('sessionMemoryReuse', { reason: 'missing' });
        return null;
      }
      if (!validateMemoryPayload(memory)) {
        traceStagePoint('sessionMemoryReuse', { reason: 'corrupt' });
        return null;
      }
      if (memory.policyFingerprint !== computeSessionMemoryPolicyFingerprint(effectivePolicy)) {
        traceStagePoint('sessionMemoryReuse', { reason: 'policy-mismatch' });
        return null;
      }

      const covered = memory.coveredSeqs;
      const coveredThroughSeq = memory.coveredThroughSeq;
      if (!Number.isSafeInteger(coveredThroughSeq) || coveredThroughSeq !== covered.at(-1)) {
        traceStagePoint('sessionMemoryReuse', { reason: 'corrupt' });
        return null;
      }
      if (memory.range && (memory.range.start !== covered[0] || memory.range.end !== coveredThroughSeq)) {
        traceStagePoint('sessionMemoryReuse', { reason: 'range-mismatch' });
        return null;
      }
      if (covered.length > candidateSeqs.length) {
        traceStagePoint('sessionMemoryReuse', { reason: 'range-mismatch', coveredCount: covered.length, candidateCount: candidateSeqs.length });
        return null;
      }
      for (let i = 0; i < covered.length; i += 1) {
        if (candidateSeqs[i] !== covered[i]) {
          traceStagePoint('sessionMemoryReuse', { reason: 'range-mismatch', coveredCount: covered.length, candidateCount: candidateSeqs.length });
          return null;
        }
      }

      let balanced = false;
      try {
        balanced =
          toolPairingBalancedBefore(session, covered[0]) &&
          toolPairingBalancedAfter(session, coveredThroughSeq);
      } catch {
        traceStagePoint('sessionMemoryReuse', { reason: 'unbalanced', coveredCount: covered.length });
        return null;
      }
      if (!balanced) {
        traceStagePoint('sessionMemoryReuse', { reason: 'unbalanced', coveredCount: covered.length });
        return null;
      }

      const actualHash = computeSessionMemorySourceHash(session, covered);
      if (!actualHash || actualHash !== memory.sourceHash) {
        traceStagePoint('sessionMemoryReuse', { reason: 'hash-mismatch', coveredCount: covered.length });
        return null;
      }

      if (covered.length === candidateSeqs.length) {
        return {
          mode: 'exact',
          memory,
          coveredSeqs: [...covered],
          tailSeqs: [],
          coveredThroughSeq,
        };
      }

      if (allowPrefixSplit !== true) {
        traceStagePoint('sessionMemoryReuse', { reason: 'prefix-split-disabled', coveredCount: covered.length });
        return null;
      }

      return {
        mode: 'prefix',
        memory,
        coveredSeqs: [...covered],
        tailSeqs: candidateSeqs.slice(covered.length),
        coveredThroughSeq,
      };
    });
  }

  /**
   * Schedule an asynchronous background session memory refresh when all opt-in,
   * safety, cooldown, budget, and turn/delta-token guards pass.
   *
   * @param {{ session?: object, agent?: object, measurement?: object, policy?: Record<string, unknown> }} args
   */
  async maybeSchedule({ session, agent, measurement, policy, triggerSource = 'unknown' } = {}) {
    const args = { session, agent, measurement, policy, triggerSource };
    const state = this.engine?.sessionState;
    const run = () => this._maybeSchedule(args);
    return typeof state?.withStepReadCache === 'function' ? state.withStepReadCache(run) : run();
  }

  async _maybeSchedule({ session, agent, measurement, policy, triggerSource = 'unknown' } = {}) {
    const rejectSchedule = (reason, extra = undefined) => {
      traceStagePoint('sessionMemorySchedule', { reason, ...(extra ?? {}) });
      return { scheduled: false, reason };
    };

    // 1. Strict opt-in + disposed guard (0 I/O, 0 LLM calls, 0 store mutations).
    const effectivePolicy = mergePolicy(this.engine?.config, policy);
    const mode = resolveSessionMemoryMode(effectivePolicy);
    if (this.disposed || mode === 'off') {
      traceStagePoint('sessionMemorySchedule', { reason: 'disabled' });
      return { scheduled: false, skipped: 'disabled', reason: 'disabled' };
    }
    if (mode === 'jit' && triggerSource !== 'agent-idle' && triggerSource !== 'turn-end') {
      return rejectSchedule('jit-trigger-blocked', { triggerSource, mode });
    }
    if (this._rateLimitUntil > Date.now()) {
      return rejectSchedule('rate-limit-cooldown');
    }

    const targetSession = session ?? agent?.session;
    if (!targetSession || typeof targetSession.id !== 'string' || !targetSession.id) {
      return rejectSchedule('invalid-session');
    }
    const effectiveAgent = agent
      ? (agent.session ? agent : { ...agent, session: targetSession })
      : { session: targetSession };
    const sessionId = targetSession.id;

    // 2. Active compaction, foreground main-request, pending inbox input, or tripped breaker guard.
    const sessionKey =
      typeof this.engine?._keyOf === 'function' ? this.engine._keyOf(targetSession) : sessionId;
    const hasPendingInbox =
      (effectiveAgent?.inbox?.nextStep?.length ?? 0) > 0 ||
      (effectiveAgent?.inbox?.nextTurn?.length ?? 0) > 0;
    if (hasPendingInbox) {
      return rejectSchedule('pending-input');
    }
    const isForegroundActive =
      Boolean(this.engine?._busy?.has(targetSession)) ||
      Boolean(this.engine?.progressTracker?.hasActiveRun?.(sessionId)) ||
      effectiveAgent?.status === 'running' ||
      (mode === 'jit' && (this.engine?._activeForegroundSessions?.size ?? 0) > 0);
    if (isForegroundActive || this.engine?._stopped?.has(sessionKey)) {
      traceStagePoint('sessionMemorySchedule', {
        reason: isForegroundActive ? 'foreground-active' : 'stopped',
      });
      return { scheduled: false, reason: 'busy-or-stopped' };
    }
    if (!this._checkGlobalBudget(Date.now()).ok) {
      return rejectSchedule('global-budget-exhausted');
    }

    // 3. Pending continuation or resumable compaction guard.
    if (this.engine?.sessionState && typeof this.engine.sessionState.read === 'function') {
      try {
        const persistedState = this.engine.sessionState.read(sessionId);
        if (persistedState?.stopped === true) {
          traceStagePoint('sessionMemorySchedule', { reason: 'stopped' });
          return { scheduled: false, reason: 'busy-or-stopped' };
        }
        if (
          readPendingContinuation(this.engine.sessionState, targetSession) ||
          readResumableCompaction(this.engine.sessionState, sessionId)
        ) {
          return rejectSchedule('pending-compaction');
        }
      } catch {
        return rejectSchedule('pending-compaction');
      }
    }

    // 4. Single-flight guard (covers both planning awaits and background execution).
    if (this.inFlight.has(sessionId) || this._scheduling.has(sessionId)) {
      return rejectSchedule('already-updating');
    }

    const planningController = new AbortController();
    this._scheduling.set(sessionId, planningController);

    try {
      // 5. High-water + Stage-1 short-circuit (for `jit`) or minimum context tokens pre-guard.
      const minTokens =
        Number.isSafeInteger(effectivePolicy.sessionMemoryMinTokens) && effectivePolicy.sessionMemoryMinTokens >= 0
          ? effectivePolicy.sessionMemoryMinTokens
          : DEFAULT_SESSION_MEMORY_MIN_TOKENS;
      let activeMeasurement = measurement;
      if (!activeMeasurement && typeof this.engine?._measure === 'function') {
        activeMeasurement = await this.engine._measure(targetSession);
      }
      if (this.disposed || planningController.signal.aborted) {
        return rejectSchedule('aborted');
      }
      if (!activeMeasurement || typeof activeMeasurement.totalTokens !== 'number') {
        return rejectSchedule('below-min-tokens', { limit: minTokens, tokens: 0 });
      }
      if (!Array.isArray(activeMeasurement.nodes) && Array.isArray(targetSession.surface?.nodes)) {
        activeMeasurement = { ...activeMeasurement, nodes: [...targetSession.surface.nodes] };
      }
      let resolvedSpec = null;
      if (mode === 'jit') {
        if (typeof this.engine?._resolveSpec !== 'function') {
          return rejectSchedule('spec-unavailable');
        }
        try {
          resolvedSpec = await this.engine._resolveSpec(effectiveAgent, activeMeasurement, planningController.signal);
        } catch {
          return rejectSchedule('spec-unavailable');
        }
        if (this.disposed || planningController.signal.aborted) {
          return rejectSchedule('aborted');
        }
        if (!resolvedSpec || !Number.isFinite(resolvedSpec.thresholdTokens) || resolvedSpec.thresholdTokens <= 0) {
          return rejectSchedule('spec-unavailable');
        }
        const highWaterTokens = Math.ceil(JIT_HIGH_WATER_RATIO * resolvedSpec.thresholdTokens);
        if (activeMeasurement.totalTokens < highWaterTokens) {
          return rejectSchedule('below-high-water', {
            tokens: Math.round(activeMeasurement.totalTokens),
            highWaterTokens,
            thresholdTokens: resolvedSpec.thresholdTokens,
          });
        }
        const reductionTarget = Math.min(
          resolvedSpec.thresholdTokens - 1,
          Math.floor(activeMeasurement.totalTokens * (1 - (effectivePolicy.minimumReductionRatio ?? DEFAULT_CONFIG.minimumReductionRatio))),
        );
        if (
          (effectivePolicy.observationMaskingEnabled ?? DEFAULT_CONFIG.observationMaskingEnabled) !== false &&
          effectivePolicy.archiveEnabled !== false &&
          this.engine?.historyToolsAvailable
        ) {
          const maskPlan = planObservationMask(targetSession, activeMeasurement, resolvedSpec.retainTokens, {
            compactionId: 'preview-mask-check',
            thresholdChars: effectivePolicy.observationMaskThresholdChars,
            headChars: effectivePolicy.observationMaskHeadChars,
            tailChars: effectivePolicy.observationMaskTailChars,
          });
          if (maskPlan && activeMeasurement.totalTokens - maskPlan.totalTokensSaved <= reductionTarget) {
            return rejectSchedule('stage1-sufficient', {
              tokens: Math.round(activeMeasurement.totalTokens),
              maskSaved: Math.round(maskPlan.totalTokensSaved),
              reductionTarget,
            });
          }
        }
      } else if (activeMeasurement.totalTokens < minTokens) {
        return rejectSchedule('below-min-tokens', { limit: minTokens, tokens: Math.round(activeMeasurement.totalTokens) });
      }

      // 6. Cooldown guard.
      const cooldownMs =
        Number.isFinite(effectivePolicy.sessionMemoryCooldownMs) && effectivePolicy.sessionMemoryCooldownMs >= 0
          ? effectivePolicy.sessionMemoryCooldownMs
          : DEFAULT_SESSION_MEMORY_COOLDOWN_MS;
      const lastAt = this.lastRunAt.get(sessionId);
      if (cooldownMs > 0 && typeof lastAt === 'number' && Date.now() - lastAt < cooldownMs) {
        return rejectSchedule('cooldown');
      }

      // 7. Hard billing fuse: verify store cleanly; refuse on corruption or exhausted cap.
      const maxCalls = resolveMaxCalls(effectivePolicy, mode);
      const maxBytes = resolveMaxBytes(effectivePolicy);
      const oversizedRec = this._oversizedRuns.get(sessionId);
      if (oversizedRec && oversizedRec.count >= 2 && maxBytes >= oversizedRec.lastMaxBytes) {
        return rejectSchedule('oversized-backoff');
      }
      let store;
      let existingRecord;
      try {
        store = this._store();
        existingRecord = store.read(sessionId);
      } catch (error) {
        this._log('warn', `session memory store unreadable for ${sessionId}: ${error?.message ?? error}`);
        return rejectSchedule('store-corrupt');
      }
      const callsUsed = existingRecord?.callsUsed ?? 0;
      if (callsUsed >= maxCalls) {
        traceStagePoint('sessionMemorySchedule', { reason: 'budget-exhausted', callsUsed, maxCalls });
        return { scheduled: false, reason: 'max-calls-reached' };
      }

      // 8. Span planning + turn/token gating + source collection inside reference source-kind scope.
      return await withReferencePolicy(effectivePolicy, async () => {
        const retainTokens = resolveRetainTokens(
          this.engine,
          targetSession,
          effectiveAgent,
          activeMeasurement,
          effectivePolicy,
        );

        if (!resolvedSpec && typeof this.engine?._resolveSpec === 'function') {
          try {
            resolvedSpec = await this.engine._resolveSpec(effectiveAgent, activeMeasurement, planningController.signal);
          } catch {
            resolvedSpec = null;
          }
        }
        const effectivePreserveTokens = resolveEffectivePreserveUserTokens({
          policy: effectivePolicy,
          spec: resolvedSpec,
        });
        const maxSingleQuoteTokens = effectivePolicy?.archiveEnabled !== false
          ? resolveMaxSingleQuoteTokens({ policy: { ...effectivePolicy, archiveEnabled: true }, effectivePreserveTokens })
          : Infinity;

        let candidateRange = null;
        try {
          candidateRange =
            selectCachePreservingRange(targetSession, activeMeasurement, retainTokens, effectivePolicy, undefined, { spec: resolvedSpec }) ??
            selectCompactableRange(targetSession, activeMeasurement, retainTokens);
        } catch {
          return rejectSchedule('up-to-date');
        }
        if (!candidateRange) {
          return rejectSchedule('up-to-date');
        }

        const liveNodes = targetSession.surface?.nodes ?? [];
        const rangeStartIdx = liveNodes.indexOf(candidateRange.start);
        const rangeEndIdx = liveNodes.indexOf(candidateRange.end);
        if (rangeStartIdx < 0 || rangeEndIdx < rangeStartIdx) {
          return rejectSchedule('up-to-date');
        }
        const compactableTokens = this._seqTokens(
          targetSession,
          activeMeasurement,
          liveNodes.slice(rangeStartIdx, rangeEndIdx + 1),
        );
        if (mode !== 'jit' && compactableTokens < minTokens) {
          return rejectSchedule('below-min-tokens', { limit: minTokens, tokens: Math.round(compactableTokens) });
        }
        if (compactableTokens <= 0) {
          return rejectSchedule('up-to-date');
        }

        const targets = resolveSummaryTargets({ config: effectivePolicy, agent: effectiveAgent });
        if (!Array.isArray(targets?.targets) || targets.targets.length === 0) {
          return rejectSchedule('no-summary-target');
        }

        const bgMaxTokens = Math.min(effectivePolicy.maxTokens ?? DEFAULT_BG_MAX_TOKENS, DEFAULT_BG_MAX_TOKENS);
        const planning = {
          policy: effectivePolicy,
          budgetSpec: resolvedSpec,
          language: effectivePolicy.language,
          historyToolsAvailable: Boolean(this.engine?.historyToolsAvailable),
          pricedInput: (seqs) => this._seqTokens(targetSession, activeMeasurement, seqs),
          singleTarget: true,
          boundedWave: true,
          maxToolSourceRefs: DEFAULT_MAX_CHUNK_TOOL_SOURCE_REFS,
        };

        let capacity;
        let planned;
        try {
          capacity = await resolveSummaryCapacity(
            this.engine?.ctx,
            targets,
            { ...effectivePolicy, maxTokens: bgMaxTokens },
            planningController.signal,
            { singleTarget: true },
          );
          if (this.disposed || planningController.signal.aborted) {
            return { scheduled: false, reason: 'aborted' };
          }
          planned = planSummaryRange(targetSession, candidateRange, capacity, planning);
        } catch (error) {
          if (this.disposed || planningController.signal.aborted) {
            return { scheduled: false, reason: 'aborted' };
          }
          const wlf = sanitizeWindowLookupFailure(capacity?.windowLookupFailure ?? error?.windowLookupFailure);
          if (wlf && error && typeof error === 'object' && !error.windowLookupFailure) {
            error.windowLookupFailure = wlf;
          }
          const shouldCapture =
            ['CONTEXT_WINDOW_EXCEEDED', 'SUMMARY_GROUP_TOO_LARGE', 'SUMMARY_CAPACITY_UNKNOWN'].includes(error?.code) ||
            (error?.localCapacityRejection === true && error?.code !== 'SUMMARY_NOT_SMALLER');
          if (shouldCapture && typeof this.engine?.diagnostics?.capture === 'function') {
            try {
              await this.engine.diagnostics.capture(targetSession, error, {
                trigger: 'session-memory',
                detached: true,
                reportContext: this._diagnosticReportContext(effectiveAgent, wlf),
              });
            } catch {}
          }
          return { scheduled: false, reason: 'up-to-date' };
        }
        if (!planned) {
          return { scheduled: false, reason: 'up-to-date' };
        }

        const startIdx = liveNodes.indexOf(planned.start);
        const endIdx = liveNodes.indexOf(planned.end);
        if (startIdx < 0 || endIdx < startIdx) {
          return { scheduled: false, reason: 'up-to-date' };
        }
        const candidateSeqs = liveNodes.slice(startIdx, endIdx + 1);
        if (candidateSeqs.length === 0) {
          return { scheduled: false, reason: 'up-to-date' };
        }

        const shadowedTokenCount = this._seqTokens(targetSession, activeMeasurement, candidateSeqs);

        const totalTurns = countConversationTurns(targetSession, candidateSeqs);
        const existing = readValidSessionMemory(store, targetSession, candidateSeqs, effectivePolicy);
        if (existing?.kind === 'exact') {
          return { scheduled: false, reason: 'up-to-date' };
        }
        if (existing?.kind === 'prefix') {
          const deltaSeqs = existing.deltaSeqs;
          if (!Array.isArray(deltaSeqs) || deltaSeqs.length === 0) {
            return { scheduled: false, reason: 'up-to-date' };
          }
          const intervalTokens =
            Number.isSafeInteger(effectivePolicy.sessionMemoryUpdateIntervalTokens) &&
            effectivePolicy.sessionMemoryUpdateIntervalTokens >= 0
              ? effectivePolicy.sessionMemoryUpdateIntervalTokens
              : DEFAULT_SESSION_MEMORY_UPDATE_INTERVAL_TOKENS;
          const intervalTurns =
            Number.isSafeInteger(effectivePolicy.sessionMemoryUpdateIntervalTurns) &&
            effectivePolicy.sessionMemoryUpdateIntervalTurns >= 0
              ? effectivePolicy.sessionMemoryUpdateIntervalTurns
              : DEFAULT_SESSION_MEMORY_UPDATE_INTERVAL_TURNS;
          const deltaTokens = this._seqTokens(targetSession, activeMeasurement, deltaSeqs);
          const deltaTurns = countConversationTurns(targetSession, deltaSeqs);
          const tokenThresholdMet = deltaTokens >= intervalTokens;
          const turnThresholdMet = intervalTurns > 0 && deltaTurns >= intervalTurns;
          if (!tokenThresholdMet && !turnThresholdMet) {
            return { scheduled: false, reason: 'up-to-date' };
          }
        }

        let memorySelection;
        let input;
        let referenceMessages;
        let auditSelection;
        let previousSummary;
        try {
          let preservePrefixCache = false;
          const durable = latestDurableTarget(effectiveAgent);
          const primary = targets.targets[0];
          if (
            effectivePolicy.cachePreservePrefix !== false &&
            durable &&
            primary &&
            primary.provider === durable.provider &&
            primary.model === durable.model
          ) {
            const verbatim = measureSummaryRange(
              targetSession,
              { start: planned.start, end: planned.end },
              { ...planning, preservePrefixCache: true },
            );
            if (fitsCapacity(verbatim, capacity, { singleTarget: true })) {
              preservePrefixCache = true;
            }
          }
          memorySelection = selectSessionMemory(targetSession, candidateSeqs, {
            maxMessages: effectivePolicy.preserveRecentMessages,
            maxTokens: effectivePreserveTokens,
            ...(Number.isFinite(maxSingleQuoteTokens) ? { maxSingleQuoteTokens } : {}),
            approxTokens,
          });
          if (
            !effectivePolicy.archiveEnabled &&
            memorySelection.decisions.some((d) => d.reason === 'oldest-quote-evicted')
          ) {
            return { scheduled: false, reason: 'archive-required' };
          }
          input = buildSummarizationInput(targetSession, candidateSeqs, {
            preservePrefixCache,
            policy: effectivePolicy,
          });
          input.messages.push({ role: 'user', content: [{ type: 'text', text: memoryPolicyInstruction(memorySelection) }] });
          previousSummary = candidateSeqs.some(
            (seq) => targetSession.deriveEventMessage?.(targetSession.eventAt?.(seq))?.source?.kind === 'compact-checkpoint',
          )
            ? 'inline checkpoint'
            : null;
          referenceMessages = collectReferenceMessages(targetSession, liveNodes);
          auditSelection = effectivePolicy.auditEnabled
            ? selectSessionMemory(targetSession, candidateSeqs, {
                approxTokens,
                maxMessages: effectivePolicy.preserveRecentMessages,
                maxTokens: effectivePreserveTokens,
                ...(Number.isFinite(maxSingleQuoteTokens) ? { maxSingleQuoteTokens } : {}),
                coverageMaxMessages: effectivePolicy.preserveRecentMessages,
                coverageMaxTokens: effectivePreserveTokens,
                ...(Number.isFinite(maxSingleQuoteTokens) ? { coverageMaxSingleQuoteTokens: maxSingleQuoteTokens } : {}),
                includeRecentDirectSpan: true,
              })
            : null;
        } catch {
          return { scheduled: false, reason: 'up-to-date' };
        }

        const sourceHash = computeSessionMemorySourceHash(targetSession, candidateSeqs);
        const policyFingerprint = computeSessionMemoryPolicyFingerprint(effectivePolicy);
        const coveredThroughSeq = candidateSeqs.at(-1);
        const surfaceGeneration = targetSession.surface?.replaceGeneration ?? 0;
        const contentGeneration = targetSession.surface?.contentGeneration ?? 0;
        const expectedUserMessages = [...memorySelection.active, ...memorySelection.retained];
        const preserved = memorySelection.preserved;
        const progressSelection = input.progress;
        const controller = new AbortController();
        this._recordLastRunAt(sessionId);

        const entry = {
          controller,
          promise: null,
          cleared: false,
          session: targetSession,
          sourceHash,
          policyFingerprint,
          coveredSeqs: [...candidateSeqs],
          startSeq: candidateSeqs[0],
          coveredThroughSeq,
          surfaceGeneration,
          contentGeneration,
        };
        const bgLookupFailure = sanitizeWindowLookupFailure(capacity?.windowLookupFailure);
        let activeBudgetEntry = null;
        const estimatedInputTokens = Math.max(0, Math.round(shadowedTokenCount));
        const runPromise = withReferencePolicy(effectivePolicy, async () => {
          try {
            controller.signal.throwIfAborted?.();
            const runSummarize = async () => {
              if (bgLookupFailure) noteDiagnosticWindowLookupFailure(bgLookupFailure);
              try {
                return await summarizeWithChain({
                  ctx: this.engine?.ctx,
                  agent: effectiveAgent,
                  input,
                  chain: targets,
                  options: {
                    maxTokens: bgMaxTokens,
                    singleTarget: true,
                    timeoutMs: effectivePolicy.summaryTimeoutMs ?? DEFAULT_CONFIG.summaryTimeoutMs,
                    retryCount: 0,
                    retryDelayMs: 0,
                    language: effectivePolicy.language ?? DEFAULT_CONFIG.language,
                    previousSummary,
                    capacity,
                    reasoningEffortPolicy: effectivePolicy.summaryReasoningEffort ?? DEFAULT_CONFIG.summaryReasoningEffort,
                    userMessages: preserved,
                    beforeRequest: async () => {
                      controller.signal.throwIfAborted?.();
                      if (this.disposed) throw makeError('ABORTED', 'session memory manager disposed');
                      const liveMode = resolveSessionMemoryMode(mergePolicy(this.engine?.config, policy));
                      if (liveMode === 'off') {
                        throw makeError('ABORTED', 'session memory disabled before stream dispatch');
                      }
                      const liveInboxPending =
                        (effectiveAgent?.inbox?.nextStep?.length ?? 0) > 0 ||
                        (effectiveAgent?.inbox?.nextTurn?.length ?? 0) > 0;
                      const foregroundAwaitingThis =
                        this._waitingSessions.has(sessionId) && this.inFlight.get(sessionId) === entry;
                      const liveForegroundActive =
                        !foregroundAwaitingThis &&
                        (Boolean(this.engine?._busy?.has(targetSession)) ||
                          Boolean(this.engine?.progressTracker?.hasActiveRun?.(sessionId)) ||
                          effectiveAgent?.status === 'running' ||
                          (liveMode === 'jit' && (this.engine?._activeForegroundSessions?.size ?? 0) > 0));
                      if (liveInboxPending || liveForegroundActive) {
                        traceStagePoint('sessionMemorySchedule', {
                          reason: liveInboxPending ? 'pending-input' : 'foreground-active',
                        });
                        throw makeError('ABORTED', 'foreground or queued input preempted background stream');
                      }
                      if (this._rateLimitUntil > Date.now()) {
                        traceStagePoint('sessionMemorySchedule', { reason: 'rate-limit-cooldown' });
                        throw makeError('RATE_LIMITED', 'session memory rate-limit cooldown active');
                      }
                      if (!isCoveredSpanIntact(targetSession, candidateSeqs, sourceHash)) {
                        traceStagePoint('sessionMemoryCommit', {
                          reason: 'scope-invalidated',
                          coveredCount: candidateSeqs.length,
                        });
                        throw makeError('ABORTED', 'covered span invalidated before background stream');
                      }
                      try {
                        store.recordAttempt(sessionId, { maxCalls });
                      } catch (err) {
                        if (err?.code === 'SESSION_MEMORY_MAX_CALLS') {
                          traceStagePoint('sessionMemorySchedule', {
                            reason: 'budget-exhausted',
                            callsUsed: err.callsUsed ?? maxCalls,
                            maxCalls: err.maxCalls ?? maxCalls,
                          });
                        }
                        throw err;
                      }
                      activeBudgetEntry = this._reserveGlobalBudget(Date.now(), estimatedInputTokens);
                    },
                    reconstruct: ({ result, verdict, modelRawText }) =>
                      withReferencePolicy(effectivePolicy, () => {
                        if (verdict.code === 'PROGRESS_FACT_CONFLICT') return null;
                        const rebuilt = reconstructDisputedLines({
                          text: modelRawText,
                          userMessages: expectedUserMessages,
                          audit: verdict.audit,
                          language: result.language,
                        });
                        if (!rebuilt) return null;
                        const receipts = [...(result.reconstruction ?? []), ...rebuilt.receipts];
                        if (new Set(receipts.flatMap((r) => r.removedLineSha256)).size > 16) return null;
                        return {
                          ...result,
                          rawText: rebuilt.text,
                          summary: [{ type: 'text', text: rebuilt.text }],
                          reconstruction: receipts,
                        };
                      }),
                    validate: (result) =>
                      withReferencePolicy(effectivePolicy, () => {
                        const language = result?.language ?? (effectivePolicy.language === 'zh' ? 'zh' : 'en');
                        const structure = validateSummaryStructure(result?.rawText ?? '', { language });
                        if (!structure.ok) return structure;
                        const retired = retiredMemoryPresent(result.rawText, memorySelection);
                        if (retired) {
                          return {
                            ok: false,
                            code: 'RETIRED_MEMORY_REINTRODUCED',
                            message: `Remove the ${retired.reason} request from seq ${retired.seq}; it is no longer active.`,
                          };
                        }
                        const preDedupRawText = result.rawText;
                        result._preDedupRawText = preDedupRawText;
                        result.rawText = materializeUserMessageSection(
                          deduplicateNotes(preDedupRawText, preserved),
                          preserved,
                          language,
                        );
                        result.summary = [{ type: 'text', text: result.rawText }];
                        const compiled = validateSummaryStructure(result.rawText, { language });
                        if (!compiled.ok) return compiled;
                        const listed = validateUserMessageSection(compiled.userSectionBody, preserved);
                        if (!listed.ok) return listed;
                        const blocks = buildCheckpointBlocks(result.summary, preserved, CHECKPOINT_PREAMBLE, {
                          originalsInSummary: true,
                          workReport: input.workReport,
                          progress: progressSelection,
                        });
                        const coverage = validateCheckpointCoverage(blocks, preserved, { expected: preserved });
                        if (!coverage.ok) return coverage;
                        const checkpointTokens = this._estimateTokens(blocks);
                        if (shadowedTokenCount > 0 && checkpointTokens >= shadowedTokenCount) {
                          return {
                            ok: false,
                            code: 'SUMMARY_NOT_SMALLER',
                            message: 'session memory checkpoint is not smaller than shadowed span',
                          };
                        }
                        const progressVerdict = validateProgressFacts(result.rawText, progressSelection);
                        if (!progressVerdict.ok) return progressVerdict;
                        const provenance = auditInstructionProvenance({
                          userMessages: memorySelection.provenanceUserMessages ?? expectedUserMessages,
                          retiredDecisions: memorySelection.provenanceRetiredDecisions ?? memorySelection.decisions,
                          summaryText: result.rawText,
                          referenceMessages,
                        });
                        if (provenance.length > 0) {
                          const provSummary = summarizeProvenanceFailures(provenance);
                          if (provSummary.hardProvenance.length > 0 || effectivePolicy.auditProvenanceBlock !== false) {
                            return {
                              ok: false,
                              code: 'CONSTRAINT_LOST',
                              constraintReason: 'provenance',
                              provenanceLine: provSummary.provenanceLine,
                              provenanceKind: provSummary.provenanceKind,
                              message:
                                'Generated instructions or permissions have no matching user source. ' +
                                `(reason=provenance, kind=${provSummary.provenanceKind}, line="${provSummary.provenanceLine}")`,
                              audit: { lost: provenance },
                            };
                          }
                          this._log(
                            'warn',
                            `session-memory soft provenance warning allowed by auditProvenanceBlock: false (kind=${provSummary.provenanceKind})`,
                          );
                        }
                        if (effectivePolicy.auditEnabled && auditSelection) {
                          const checkpointText = blocks
                            .filter((b) => b?.type === 'text')
                            .map((b) => b.text)
                            .join('\n');
                          const audit = auditMemorySelection({
                            selection: auditSelection,
                            summaryText: result.rawText,
                            checkpointText,
                            threshold: effectivePolicy.auditCoverageThreshold ?? DEFAULT_CONFIG.auditCoverageThreshold,
                            coverageScope: effectivePolicy.auditCoverageScope ?? DEFAULT_CONFIG.auditCoverageScope,
                            includeAllConflicts: true,
                            referenceMessages,
                          });
                          const flips = audit.lost.filter((item) => item.reason === 'polarity');
                          if (flips.length > 0) {
                            const seq = flips[0]?.seq;
                            const sourceKind = flips[0]?.sourceKind ?? sourceKindOf(targetSession, seq) ?? 'user';
                            const nonUserSourceKinds = [...new Set(
                              flips
                                .map((item) => item?.sourceKind ?? sourceKindOf(targetSession, item?.seq))
                                .filter((k) => typeof k === 'string' && k && k !== 'user' && k !== 'compact-checkpoint'),
                            )];
                            return {
                              ok: false,
                              audit,
                              code: 'CONSTRAINT_POLARITY_LOST',
                              constraintSeq: seq ?? null,
                              constraintSourceKind: sourceKind,
                              ...(nonUserSourceKinds.length > 0 ? { constraintSourceKinds: nonUserSourceKinds } : {}),
                              message: `summary contradicts a source constraint (seq=${seq ?? 'unknown'}, source=${sourceKind}, reason=polarity)`,
                            };
                          }
                          const provenanceLost = audit.lost.filter((item) => item.reason === 'provenance');
                          if (provenanceLost.length > 0) {
                            const provSummary = summarizeProvenanceFailures(provenanceLost);
                            if (provSummary.hardProvenance.length > 0 || effectivePolicy.auditProvenanceBlock !== false) {
                              return {
                                ok: false,
                                audit,
                                code: 'CONSTRAINT_LOST',
                                constraintReason: 'provenance',
                                provenanceLine: provSummary.provenanceLine,
                                provenanceKind: provSummary.provenanceKind,
                                message:
                                  'Generated instructions or permissions have no matching user source. ' +
                                  `(reason=provenance, kind=${provSummary.provenanceKind}, line="${provSummary.provenanceLine}")`,
                              };
                            }
                          }
                          const coverageLost = audit.lost.filter((item) => item.reason !== 'polarity' && item.reason !== 'provenance');
                          if ((effectivePolicy.auditBlockOnLoss ?? true) && coverageLost.length > 0) {
                            const firstLost = coverageLost[0];
                            const sourceKind = firstLost?.sourceKind ?? sourceKindOf(targetSession, firstLost?.seq) ?? 'user';
                            const nonUserSourceKinds = [...new Set(
                              coverageLost
                                .map((item) => item?.sourceKind ?? sourceKindOf(targetSession, item?.seq))
                                .filter((k) => typeof k === 'string' && k && k !== 'user' && k !== 'compact-checkpoint'),
                            )];
                            return {
                              ok: false,
                              audit,
                              code: 'CONSTRAINT_LOST',
                              constraintSeq: firstLost?.seq ?? null,
                              constraintSourceKind: sourceKind,
                              ...(nonUserSourceKinds.length > 0 ? { constraintSourceKinds: nonUserSourceKinds } : {}),
                              message: `summary failed source constraint audit (seq=${firstLost.seq}, reason=${firstLost.reason})`,
                            };
                          }
                        }
                        return { ok: true };
                      }),
                  },
                  signal: controller.signal,
                });
              } catch (summarizeError) {
                if (
                  bgLookupFailure &&
                  summarizeError &&
                  typeof summarizeError === 'object' &&
                  !summarizeError.windowLookupFailure
                ) {
                  summarizeError.windowLookupFailure = bgLookupFailure;
                }
                throw summarizeError;
              }
            };
            const summarized =
              typeof this.engine?.diagnostics?.run === 'function'
                ? await this.engine.diagnostics.run(
                    targetSession,
                    {
                      trigger: 'session-memory',
                      detached: true,
                      signal: controller.signal,
                      reportContext: this._diagnosticReportContext(effectiveAgent, bgLookupFailure),
                    },
                    runSummarize,
                  )
                : await runSummarize();

            controller.signal.throwIfAborted?.();
            if (this.disposed) return { ok: false, reason: 'disposed' };
            this._reconcileGlobalBudget(activeBudgetEntry, summarized?.usage);

            const stillLive = isCoveredSpanIntact(targetSession, candidateSeqs, sourceHash);
            if (!stillLive) {
              traceStagePoint('sessionMemoryCommit', {
                reason: 'scope-invalidated',
                coveredCount: candidateSeqs.length,
              });
              return { ok: false, reason: 'surface-drifted' };
            }

            const compactRawText = stripMaterializedUserSection(
              summarized._preDedupRawText ?? summarized.rawText,
              summarized.language,
            );
            const memoryPayload = {
              sourceHash,
              policyFingerprint,
              coveredSeqs: [...candidateSeqs],
              coveredThroughSeq,
              range: { start: candidateSeqs[0], end: coveredThroughSeq },
              rawText: compactRawText,
              language: summarized.language,
              provider: summarized.provider,
              model: summarized.model,
              usage: summarized.usage ?? null,
              tokens: this._estimateTokens([{ type: 'text', text: compactRawText }]),
              updatedAt: new Date().toISOString(),
            };

            const payloadBytes = Buffer.byteLength(JSON.stringify(memoryPayload), 'utf8');
            if (payloadBytes > maxBytes) {
              const prevOv = this._oversizedRuns.get(sessionId);
              this._recordOversizedRun(sessionId, {
                count: (prevOv?.count ?? 0) + 1,
                lastMaxBytes: maxBytes,
                lastCoveredSeq: coveredThroughSeq,
              });
              this._log(
                'warn',
                `skipping oversized session memory for ${sessionId}: ${payloadBytes} bytes > max ${maxBytes} bytes`,
              );
              return { ok: false, reason: 'oversized', bytes: payloadBytes, maxBytes };
            }

            store.saveMemory(sessionId, memoryPayload, { maxBytes });
            this._oversizedRuns.delete(sessionId);
            return { ok: true, memory: memoryPayload };
          } catch (error) {
            const aborted = controller.signal.aborted || error?.code === 'ABORTED' || error?.name === 'AbortError';
            if (!aborted && isRateLimitError(error) && this._rateLimitCooldownMs > 0) {
              this._rateLimitUntil = Math.max(this._rateLimitUntil, Date.now() + this._rateLimitCooldownMs);
              traceStagePoint('sessionMemorySchedule', { reason: 'rate-limit-cooldown' });
            }
            if (!aborted) {
              this._log('warn', `background session memory refresh failed: ${error?.message ?? error}`);
            }
            const errLookup = !aborted
              ? sanitizeWindowLookupFailure(error?.windowLookupFailure ?? bgLookupFailure)
              : null;
            return {
              ok: false,
              reason: aborted ? 'aborted' : (error?.code ?? 'error'),
              error: error?.message ?? String(error),
              ...(errLookup ? { windowLookupFailure: errLookup } : {}),
            };
          } finally {
            if (this.inFlight.get(sessionId) === entry) {
              this.inFlight.delete(sessionId);
            }
            if (!this.disposed && !entry.cleared) {
              this._recordLastRunAt(sessionId);
            }
          }
        });

        entry.promise = runPromise;
        this.inFlight.set(sessionId, entry);
        return {
          scheduled: true,
          range: { start: candidateSeqs[0], end: coveredThroughSeq },
          coveredSeqs: candidateSeqs,
          coveredThroughSeq,
          turns: totalTurns,
          promise: runPromise,
        };
      });
    } finally {
      if (this._scheduling.get(sessionId) === planningController) {
        this._scheduling.delete(sessionId);
      }
    }
  }
}
