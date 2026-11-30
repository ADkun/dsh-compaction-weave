import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertBudgetAvailable } from './billing.mjs';

class DynamicSemaphore {
  constructor(max) {
    this.max = max;
    this.active = 0;
    this.queue = [];
  }
  setMax(newMax) {
    this.max = Math.max(1, newMax);
    this._drain();
  }
  _drain() {
    while (this.active < this.max && this.queue.length > 0) {
      const next = this.queue.shift();
      this.active += 1;
      next();
    }
  }
  async acquire() {
    if (this.active < this.max) {
      this.active += 1;
      return;
    }
    await new Promise((resolve) => this.queue.push(resolve));
  }
  release() {
    this.active -= 1;
    this._drain();
  }
  async withPermit(fn) {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

export function spawnWorkerProcess({ workerPath, args, cwd }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerPath, ...args], {
      cwd,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      const s = d.toString();
      stdout += s;
      process.stdout.write(s);
    });
    child.stderr.on('data', (d) => {
      const s = d.toString();
      stderr += s;
      process.stderr.write(s);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ code, stdout, stderr });
      else reject(Object.assign(new Error(`Worker exited with code ${code}: ${stderr.slice(-400)}`), { code, stdout, stderr }));
    });
  });
}

/**
 * Controlled concurrent benchmark job scheduler.
 * - Defaults to concurrency=2; in dual-model runs caps each model pool to `max(1, ceil(concurrency / models.length))`
 *   so Model A x 1 + Model B x 1 execute concurrently across distinct upstream routes.
 * - Polls `<runDir>/rate-limit-signal.json` and temporarily throttles global concurrency to 1 for 30s on HTTP 429.
 */
export async function runConcurrentJobs({
  runConfig,
  configFilePath,
  jobs, // [{ benchId, taskId, modelSpec, armName, workerPath, extraArgs }]
  completedKeys = new Set(),
  onBudgetStop = () => {},
  spawnFn = spawnWorkerProcess,
}) {
  const baseConc = Math.max(1, Math.min(4, runConfig.concurrency ?? 2));
  const globalSem = new DynamicSemaphore(baseConc);
  const perModelMax = Math.max(1, Math.ceil(baseConc / Math.max(1, runConfig.models.length)));
  const modelSems = new Map(runConfig.models.map((m) => [m.id, new DynamicSemaphore(perModelMax)]));
  const dockerSem = new DynamicSemaphore(Math.min(baseConc, 3));
  const rateSignalPath = path.join(runConfig.outDir, 'rate-limit-signal.json');
  const stoppedModels = new Set();
  const failures = [];
  let globalBudgetStopped = false;

  const checkThrottle = () => {
    try {
      if (fs.existsSync(rateSignalPath)) {
        const sig = JSON.parse(fs.readFileSync(rateSignalPath, 'utf8'));
        if (Date.now() - Number(sig.at ?? 0) < 30000) {
          globalSem.setMax(1);
          return;
        }
      }
    } catch {}
    globalSem.setMax(baseConc);
  };

  await Promise.allSettled(
    jobs.map(async (job) => {
      const lookupId = job.completedLookupId ?? job.taskId;
      const key = `${job.benchId}::${lookupId}::${job.modelSpec.id}::${job.armName}`;
      if (completedKeys.has(key)) {
        console.log(`[SKIP CACHED] ${key}`);
        return;
      }

      const runOne = async () => {
        checkThrottle();
        if (globalBudgetStopped || stoppedModels.has(`${job.benchId}::${job.modelSpec.id}`)) return;
        try {
          assertBudgetAvailable(runConfig.outDir, runConfig.budget);
        } catch (err) {
          if (err.code === 'BUDGET_HARD_STOP') globalBudgetStopped = true;
          stoppedModels.add(`${job.benchId}::${job.modelSpec.id}`);
          onBudgetStop(job, err);
          return;
        }
        const args = [
          '--config-file', configFilePath,
          '--task', String(job.taskId),
          '--model-id', job.modelSpec.id,
          '--arm', job.armName,
          ...(job.extraArgs ?? []),
        ];
        console.log(`[SPAWN] ${job.benchId} | ${job.taskId} | ${job.modelSpec.id} | ${job.armName}`);
        try {
          await spawnFn({ workerPath: job.workerPath, args, cwd: runConfig.outDir, job });
        } catch (err) {
          const msg = err?.message ?? String(err);
          console.error(`[WORKER FAILED] ${key}: ${msg}`);
          failures.push({
            benchId: job.benchId,
            taskId: lookupId,
            modelId: job.modelSpec.id,
            armName: job.armName,
            error: msg,
          });
        }
      };

      // Acquire per-model permit first, then optional docker permit, then global permit
      // so a blocked Model A queue never starves Model B out of the global pool.
      const mSem = modelSems.get(job.modelSpec.id) ?? null;
      const isDocker = Boolean(runConfig.manifest?.benchmarks?.[job.benchId]?.requiresDocker);
      const wrapGlobal = () => globalSem.withPermit(runOne);
      const wrapDocker = () => (isDocker ? dockerSem.withPermit(wrapGlobal) : wrapGlobal());
      if (mSem) {
        await mSem.withPermit(wrapDocker);
      } else {
        await wrapDocker();
      }
    }),
  );

  return { globalBudgetStopped, stoppedModels: [...stoppedModels], failures };
}
