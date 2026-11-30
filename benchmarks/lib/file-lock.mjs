import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(sleepBuf, 0, 0, ms);
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

/**
 * Execute `fn()` under an exclusive advisory lockfile `<targetPath>.lock`.
 * Cleans up dead-PID or expired locks automatically.
 */
export function withFileLock(targetPath, fn, { timeoutMs = 30000, staleMs = 15000 } = {}) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = `${targetPath}.lock`;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
      } finally {
        try { fs.closeSync(fd); } catch {}
      }
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        if (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') {
          if (Date.now() < deadline) {
            sleepSync(15 + Math.floor(Math.random() * 20));
            continue;
          }
        }
        throw err;
      }

      try {
        const raw = fs.readFileSync(lockPath, 'utf8');
        let meta = null;
        try { meta = JSON.parse(raw); } catch {}
        const stat = fs.statSync(lockPath);
        const ageMs = Date.now() - (meta?.at ?? stat.mtimeMs);
        const ownerDead = meta?.pid && meta.pid !== process.pid && !isProcessAlive(meta.pid);
        if (ownerDead || ageMs >= staleMs) {
          try { fs.unlinkSync(lockPath); } catch {}
          continue;
        }
      } catch {
        // Lock released concurrently or transient Windows read lock
      }

      if (Date.now() >= deadline) {
        throw new Error(`FILE_LOCK_TIMEOUT: could not acquire ${lockPath} within ${timeoutMs}ms`);
      }
      sleepSync(15 + Math.floor(Math.random() * 25));
    }
  }

  try {
    return fn();
  } finally {
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

/**
 * Atomically write `content` to `targetPath` via temp file + rename, retrying
 * transient Windows EPERM/EBUSY/EACCES rename errors up to 20 times.
 */
export function atomicWriteFileSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${targetPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}`;
  fs.writeFileSync(tmp, content, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      fs.renameSync(tmp, targetPath);
      return;
    } catch (err) {
      lastErr = err;
      if (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') {
        sleepSync(25 + Math.floor(Math.random() * 15));
        continue;
      }
      break;
    }
  }
  try { fs.unlinkSync(tmp); } catch {}
  throw lastErr ?? new Error(`atomicWriteFileSync failed for ${targetPath}`);
}
