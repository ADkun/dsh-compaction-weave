import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  callModelWithRetry,
  createOpenAiPiAdapter,
  createOpenAiWire,
  loadHostModules,
  makeRedactor,
  resolveApiKey,
} from '../lib/openai-wire.mjs';

/**
 * Parse standard worker CLI arguments (`--config-file`, `--task`, `--model-id`, `--arm`, optional `--trial`).
 */
export function parseWorkerArgs(benchId, argv = process.argv.slice(2)) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[k] = next;
        i += 1;
      } else {
        flags[k] = true;
      }
    }
  }
  const configFile = flags['config-file'];
  const taskId = flags.task;
  const modelId = flags['model-id'];
  const armName = flags.arm;
  const trial = flags.trial ? Number(flags.trial) : 1;

  if (!configFile || !taskId || !modelId || !armName) {
    throw new Error(
      `Usage: node benchmarks/workers/${benchId.toLowerCase()}.mjs --config-file <path> --task <taskId> --model-id <id> --arm <arm>`,
    );
  }
  const runConfig = JSON.parse(fs.readFileSync(path.resolve(String(configFile)), 'utf8'));
  const modelSpec = (runConfig.models ?? []).find((m) => m.id === modelId);
  if (!modelSpec) {
    throw new Error(`Model "${modelId}" not found in resolved config ${configFile}`);
  }
  const benchMeta = runConfig.manifest?.benchmarks?.[benchId] ?? {};
  return { runConfig, taskId: String(taskId), modelSpec, armName: String(armName), trial, benchMeta };
}

/**
 * Load a cached public benchmark dataset from `runConfig.cacheDir` (supports `.json` arrays, `{ items }`, or `.jsonl`).
 */
export function loadBenchDataset(runConfig, benchId, candidateRelPaths) {
  const roots = [path.join(runConfig.cacheDir, 'datasets'), runConfig.cacheDir];
  for (const rel of candidateRelPaths) {
    for (const root of roots) {
      const p = path.join(root, rel);
      if (!fs.existsSync(p)) continue;
      if (p.endsWith('.jsonl')) {
        const items = [];
        for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
          if (!line.trim()) continue;
          try { items.push(JSON.parse(line)); } catch {}
        }
        return { path: p, items };
      }
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      const items = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
      return { path: p, items };
    }
  }
  throw new Error(
    `${benchId} dataset not found in ${runConfig.cacheDir}. Run: node benchmarks/cli.mjs prepare --benchmarks ${benchId}`,
  );
}

/**
 * Execute an OpenAI-compatible LLM judge call routed through `runConfig.judge`, recording usage & cost in billing.
 */
export async function runLlmJudge({ runConfig, benchId, taskId, armName, prompt, maxTokens = 512, host = null }) {
  const judgeSpec = runConfig.judge ?? runConfig.models?.[0];
  if (!judgeSpec) throw new Error(`No judge or primary model configured for ${benchId}`);
  const resolvedHost = host ?? (await loadHostModules(runConfig.hostModules));
  const apiKey = resolveApiKey(judgeSpec.apiKeyEnv);
  const redact = makeRedactor(apiKey);
  const wire = createOpenAiWire({
    benchId,
    taskId: String(taskId),
    modelSpec: judgeSpec,
    armName: `${armName}:judge`,
    apiKey,
    runDir: runConfig.outDir,
    budget: runConfig.budget,
    redact,
  });
  wire.setPhase('judge');
  const port = await wire.listen();
  const baseURL = `http://127.0.0.1:${port}/r/judge/v1`;
  const piWrap = createOpenAiPiAdapter(resolvedHost, baseURL, judgeSpec, { apiKey, redact }, () => {});
  try {
    const res = await callModelWithRetry(
      resolvedHost,
      piWrap.adapter,
      {
        provider: 'bench',
        model: judgeSpec.model,
        ...(judgeSpec.reasoningEffort && judgeSpec.reasoningEffort !== 'none'
          ? { reasoningEffort: judgeSpec.reasoningEffort }
          : {}),
        sessionId: `judge-${benchId}-${taskId}-${armName}`,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens,
        purpose: 'judge',
      },
      { modelSpec: judgeSpec, stripReasoningModels: wire.stripReasoningModels },
    );
    const txt = res.asm.blocks().filter((b) => b.type === 'text').map((b) => b.text).join('');
    let parsed = null;
    try {
      const m = txt.match(/\{[\s\S]*\}/);
      if (m) parsed = JSON.parse(m[0]);
    } catch {}
    await wire.flushWire();
    return { text: txt, parsed };
  } finally {
    piWrap.dispose();
    wire.close();
  }
}

/**
 * Resolve a Python interpreter executable across env overrides, cache venvs, and system PATH.
 */
export function resolvePythonExecutable(runConfig, envVars = [], subdirCandidates = []) {
  for (const key of envVars) {
    const v = process.env[key];
    if (v && fs.existsSync(v)) return v;
  }
  const roots = [runConfig.cacheDir, path.join(runConfig.cacheDir, 'venvs'), path.dirname(runConfig.cacheDir)];
  for (const r of roots) {
    for (const sub of subdirCandidates) {
      for (const rel of [
        path.join(r, sub, 'Scripts', 'python.exe'),
        path.join(r, sub, 'bin', 'python'),
        path.join(r, sub, 'bin', 'python3'),
      ]) {
        if (fs.existsSync(rel)) return rel;
      }
    }
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

/**
 * Spawn a line-delimited JSON stdin/stdout bridge subprocess (AppWorld / tau2-bench).
 */
export function startJsonBridge(pythonExe, scriptPath, args, { env = {}, label = 'bridge' } = {}) {
  const child = spawn(pythonExe, [scriptPath, ...args], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const rl = readline.createInterface({ input: child.stdout });
  const queue = [];
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    const resolver = queue.shift();
    if (resolver) {
      try {
        resolver.resolve(JSON.parse(trimmed));
      } catch (err) {
        resolver.reject(new Error(`${label} invalid JSON line: ${err.message}`));
      }
    }
  });
  child.on('close', (code) => {
    while (queue.length) {
      queue.shift().reject(new Error(`${label} exited (${code}): ${stderr.slice(-500)}`));
    }
  });
  const nextLine = () => new Promise((resolve, reject) => queue.push({ resolve, reject }));
  const sendOp = async (obj) => {
    const p = nextLine();
    child.stdin.write(JSON.stringify(obj) + '\n');
    return p;
  };
  return {
    nextLine,
    sendOp,
    kill: () => {
      try { rl.close(); } catch {}
      try { child.kill(); } catch {}
    },
  };
}

export function extractJsonObject(text) {
  const cleaned = String(text ?? '').replace(/```(?:json)?\s*/gi, '').replace(/```/g, '').trim();
  const s = cleaned.indexOf('{');
  const e = cleaned.lastIndexOf('}');
  if (s < 0 || e <= s) return null;
  try { return JSON.parse(cleaned.slice(s, e + 1)); } catch { return null; }
}

export function printWorkerSummary(rec, extra = {}) {
  console.log(JSON.stringify({
    done: `${rec.benchId}/${rec.taskId}/${rec.modelId}/${rec.arm}`,
    status: rec.status,
    acc: `${rec.passed}/${rec.total} (${rec.accuracyPct}%)`,
    partialCredit: rec.partialCredit ? `${rec.partialCredit.passed}/${rec.partialCredit.total}` : null,
    comp: rec.compactionCount,
    s1: rec.stage1OnlyCount,
    s2: rec.stage2SummaryCount,
    steps: rec.totalSteps,
    R: rec.compressionRatio,
    peakMeter: rec.peakMeterTokens,
    peakWire: rec.peakWireInputTokens,
    usd: rec.usd,
    err: rec.errorCode,
    ...extra,
  }));
}
