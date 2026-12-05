// Windows readers (Defender / indexers) can briefly hold a file without delete sharing.
// Retry the atomic rename only with layered budgets; never unlink a valid destination.
import { renameSync } from 'node:fs';
import { rename } from 'node:fs/promises';

export const DEFAULT_ASYNC_DELAYS = Object.freeze([10, 20, 40, 80, 160, 320, 500]);
export const DEFAULT_SYNC_DELAYS = Object.freeze([10, 20, 40, 80, 160]);
export const MAX_SYNC_TOTAL_WAIT_MS = 500;

const SAFE_STORAGE_TARGET_RE = /^[a-z0-9_-]+(?:\/[A-Za-z0-9._-]{1,64}){1,3}$/;
const retryable = (error, platform) =>
  platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code);

export function sanitizeStorageTarget(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/\\/g, '/');
  if (!normalized || normalized.length > 120) return null;
  if (normalized.includes('..') || normalized.includes(':') || normalized.startsWith('/')) return null;
  return SAFE_STORAGE_TARGET_RE.test(normalized) ? normalized : null;
}

function jitteredDelayMs(baseDelayMs, jitterRatio = 0.2, random = Math.random) {
  const base = Number.isFinite(baseDelayMs) && baseDelayMs > 0 ? baseDelayMs : 1;
  const ratio = Number.isFinite(jitterRatio) ? Math.min(0.5, Math.max(0, jitterRatio)) : 0;
  if (ratio <= 0 || typeof random !== 'function') return Math.max(1, Math.round(base));
  const rawRand = Number(random());
  const unit = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0.5;
  return Math.max(1, Math.round(base * (1 + (unit * 2 - 1) * ratio)));
}

function attachFailureTelemetry(error, storageTarget, usedDefaultRename) {
  if (!error || typeof error !== 'object' || !Object.isExtensible(error)) return error;
  const safeTarget = sanitizeStorageTarget(storageTarget);
  if (safeTarget && !error.storageTarget) error.storageTarget = safeTarget;
  if (usedDefaultRename && !error.syscall) error.syscall = 'rename';
  return error;
}

export function atomicReplaceSync(
  source,
  target,
  {
    replace = renameSync,
    platform = process.platform,
    wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    delays = DEFAULT_SYNC_DELAYS,
    jitterRatio = 0.2,
    random = Math.random,
    storageTarget = null,
  } = {},
) {
  let waitedMs = 0;
  for (let attempt = 0; ; attempt++) {
    try {
      return replace(source, target);
    } catch (error) {
      if (!retryable(error, platform) || attempt >= delays.length) {
        throw attachFailureTelemetry(error, storageTarget, replace === renameSync);
      }
      const remaining = MAX_SYNC_TOTAL_WAIT_MS - waitedMs;
      if (remaining <= 0) {
        throw attachFailureTelemetry(error, storageTarget, replace === renameSync);
      }
      const ms = Math.min(remaining, jitteredDelayMs(delays[attempt], jitterRatio, random));
      waitedMs += ms;
      wait(ms);
    }
  }
}

export async function atomicReplace(
  source,
  target,
  {
    replace = rename,
    platform = process.platform,
    wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    delays = DEFAULT_ASYNC_DELAYS,
    jitterRatio = 0.2,
    random = Math.random,
    storageTarget = null,
  } = {},
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await replace(source, target);
    } catch (error) {
      if (!retryable(error, platform) || attempt >= delays.length) {
        throw attachFailureTelemetry(error, storageTarget, replace === rename);
      }
      await wait(jitteredDelayMs(delays[attempt], jitterRatio, random));
    }
  }
}
