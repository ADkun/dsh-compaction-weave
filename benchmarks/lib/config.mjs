import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BENCHMARKS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PROJECT_ROOT = path.resolve(BENCHMARKS_ROOT, '..');
export const MANIFEST_PATH = path.join(BENCHMARKS_ROOT, 'manifests', 'curated.json');

export function loadCuratedManifest() {
  return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
}

/**
 * Parse a numeric flag as finite number or return `null` when unset.
 */
function optNum(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * Build pricing per-token rates from per-1M USD flags, or return `null` when unpriced.
 */
export function buildPricingSpec({ inputPer1M, cachedPer1M, cacheWritePer1M, outputPer1M } = {}) {
  const inp = optNum(inputPer1M);
  const out = optNum(outputPer1M);
  if (inp === null && out === null) return null;
  const cached = optNum(cachedPer1M);
  const write = optNum(cacheWritePer1M);
  return {
    inputPer1M: inp ?? 0,
    cachedPer1M: cached ?? 0,
    cacheWritePer1M: write ?? (inp ?? 0),
    outputPer1M: out ?? 0,
    prompt: (inp ?? 0) / 1e6,
    input_cache_read: (cached ?? 0) / 1e6,
    input_cache_write: (write ?? (inp ?? 0)) / 1e6,
    completion: (out ?? 0) / 1e6,
  };
}

/**
 * Compute USD cost for a single wire call, or `null` when pricing was not supplied.
 */
export function computeUsd(usage, pricing) {
  if (!pricing || !usage || usage.inputTokens === null || usage.outputTokens === null) return null;
  const cached = Math.min(usage.inputTokens, usage.cachedInputTokens ?? 0);
  const write = Math.min(Math.max(0, usage.inputTokens - cached), usage.cacheWriteTokens ?? 0);
  const nonCached = Math.max(0, usage.inputTokens - cached - write);
  const usd =
    nonCached * pricing.prompt +
    cached * (pricing.input_cache_read ?? 0) +
    write * (pricing.input_cache_write ?? pricing.prompt) +
    usage.outputTokens * pricing.completion;
  return Math.round(usd * 1e7) / 1e7;
}

/**
 * Locate DeepSeek Harness runtime `node_modules` containing `@deepseek-ai/*`.
 */
export function resolveHostModules(explicitPath = null) {
  const candidates = [
    explicitPath,
    process.env.DSH_HOST_MODULES,
    process.env.DSH_TEST_NODE_MODULES,
    path.join(PROJECT_ROOT, 'node_modules'),
  ].filter(Boolean);

  // Check standard OS install locations without embedding any personal path
  const home = os.homedir();
  const localApp = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
  candidates.push(
    path.join(localApp, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar.unpacked', 'node_modules'),
    path.join(localApp, 'Programs', 'DeepSeek Harness', 'resources', 'app', 'node_modules'),
    '/Applications/DeepSeek Harness.app/Contents/Resources/app/node_modules',
    '/opt/DeepSeek Harness/resources/app/node_modules',
    path.join(home, '.local', 'share', 'deepseek-harness', 'node_modules'),
  );

  for (const cand of candidates) {
    const resolved = path.resolve(cand);
    if (fs.existsSync(path.join(resolved, '@deepseek-ai', 'dsh-session', 'package.json'))) {
      return resolved;
    }
  }
  throw new Error(
    'DSH host runtime modules not found. Pass --host-modules <path> or set DSH_HOST_MODULES / DSH_TEST_NODE_MODULES to a directory containing @deepseek-ai/dsh-session.',
  );
}

/**
 * Normalize CLI flags + optional JSON config file into a deterministic resolved config.
 */
export function resolveBenchmarkConfig(flags = {}, manifest = loadCuratedManifest()) {
  const fileCfg = flags.config ? JSON.parse(fs.readFileSync(path.resolve(flags.config), 'utf8')) : {};

  const get = (k, def = undefined) => (flags[k] !== undefined ? flags[k] : fileCfg[k] !== undefined ? fileCfg[k] : def);

  const reasoningEffortRaw = String(get('reasoning-effort', get('reasoningEffort', 'high'))).toLowerCase();
  const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'none']);
  if (!VALID_EFFORTS.has(reasoningEffortRaw)) {
    throw new Error(`Invalid --reasoning-effort "${reasoningEffortRaw}". Expected one of: low, medium, high, none.`);
  }

  const profile = String(get('profile', 'quick')).toLowerCase();
  if (!manifest.profiles[profile]) {
    throw new Error(`Unknown --profile "${profile}". Expected one of: ${Object.keys(manifest.profiles).join(', ')}.`);
  }

  const benchListRaw = get('benchmarks', null);
  const benchmarks = benchListRaw
    ? String(benchListRaw).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
    : [...manifest.profiles[profile].benchmarks];

  for (const b of benchmarks) {
    if (!manifest.benchmarks[b]) {
      throw new Error(`Unknown benchmark "${b}" in --benchmarks.`);
    }
  }

  const samplingMode = String(get('sampling', 'curated')).toLowerCase();
  if (!['curated', 'random', 'custom'].includes(samplingMode)) {
    throw new Error(`Invalid --sampling "${samplingMode}". Expected curated, random, or custom.`);
  }
  const seed = Number.parseInt(String(get('seed', 42)), 10);
  if (!Number.isFinite(seed)) throw new Error(`Invalid --seed value.`);
  const limitRaw = get('limit', null);
  const limit = limitRaw !== null && limitRaw !== undefined ? Number.parseInt(String(limitRaw), 10) : null;
  const customTasksRaw = get('tasks', null);
  const customTasks = customTasksRaw
    ? String(customTasksRaw).split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  const concurrencyRaw = Number.parseInt(String(get('concurrency', 2)), 10);
  if (!Number.isInteger(concurrencyRaw) || concurrencyRaw < 1 || concurrencyRaw > 4) {
    throw new Error(`--concurrency must be an integer between 1 and 4 (got ${get('concurrency', 2)}).`);
  }

  const budgetUsd = optNum(get('budget-usd', get('budgetUsd', null)));
  const maxTokens = Number.parseInt(String(get('max-tokens', get('maxTokens', 16384))), 10);
  const effectiveWindow = Number.parseInt(String(get('effective-window', get('effectiveWindow', 200000))), 10);

  const armsRaw = get('arms', 'uncompressed,dsh-basic,weave');
  const arms = String(armsRaw).split(',').map((s) => s.trim()).filter(Boolean);
  if (get('session-memory', get('sessionMemory', false)) && !arms.includes('weave-session-memory')) {
    arms.push('weave-session-memory');
  }

  const fileModels = Array.isArray(fileCfg.models) ? fileCfg.models : [];
  const normalizeModel = (raw, fallbackId) => {
    const model = raw.model;
    if (!model) return null;
    const baseUrl = String(raw.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
    const apiKeyEnv = String(raw.apiKeyEnv ?? 'OPENAI_API_KEY');
    const contextWindow = Number.parseInt(String(raw.contextWindow ?? 200000), 10);
    const pricing = raw.pricing ?? buildPricingSpec({
      inputPer1M: raw.priceInput,
      cachedPer1M: raw.priceCached,
      cacheWritePer1M: raw.priceCacheWrite,
      outputPer1M: raw.priceOutput,
    });
    return {
      id: raw.id ?? fallbackId,
      label: raw.label ?? model,
      baseUrl,
      apiKeyEnv,
      model,
      fallbackModel: raw.fallbackModel ?? null,
      contextWindow,
      maxTokens: Number.parseInt(String(raw.maxTokens ?? maxTokens), 10),
      reasoningEffort: raw.reasoningEffort ?? reasoningEffortRaw,
      pricing,
    };
  };

  const models = [];
  const primarySpec = normalizeModel(
    {
      id: get('model-id', fileModels[0]?.id ?? 'model-a'),
      label: get('model-label', fileModels[0]?.label ?? get('model', fileModels[0]?.model)),
      baseUrl: get('base-url', fileModels[0]?.baseUrl),
      apiKeyEnv: get('api-key-env', fileModels[0]?.apiKeyEnv),
      model: get('model', fileModels[0]?.model),
      fallbackModel: get('fallback-model', fileModels[0]?.fallbackModel),
      contextWindow: get('context-window', fileModels[0]?.contextWindow),
      priceInput: get('price-input', fileModels[0]?.priceInput),
      priceCached: get('price-cached', fileModels[0]?.priceCached),
      priceCacheWrite: get('price-cache-write', fileModels[0]?.priceCacheWrite),
      priceOutput: get('price-output', fileModels[0]?.priceOutput),
      pricing: fileModels[0]?.pricing,
    },
    'model-a',
  );
  if (primarySpec) models.push(primarySpec);

  const modelBName = get('model-b-model', fileModels[1]?.model);
  if (modelBName) {
    const bSpec = normalizeModel(
      {
        id: get('model-b-id', fileModels[1]?.id ?? 'model-b'),
        label: get('model-b-label', fileModels[1]?.label ?? modelBName),
        baseUrl: get('model-b-base-url', fileModels[1]?.baseUrl ?? primarySpec?.baseUrl),
        apiKeyEnv: get('model-b-api-key-env', fileModels[1]?.apiKeyEnv ?? primarySpec?.apiKeyEnv),
        model: modelBName,
        fallbackModel: get('model-b-fallback-model', fileModels[1]?.fallbackModel),
        contextWindow: get('model-b-context-window', fileModels[1]?.contextWindow ?? 200000),
        priceInput: get('model-b-price-input', fileModels[1]?.priceInput),
        priceCached: get('model-b-price-cached', fileModels[1]?.priceCached),
        priceCacheWrite: get('model-b-price-cache-write', fileModels[1]?.priceCacheWrite),
        priceOutput: get('model-b-price-output', fileModels[1]?.priceOutput),
        pricing: fileModels[1]?.pricing,
      },
      'model-b',
    );
    if (bSpec) models.push(bSpec);
  }

  // Optional separate judge model (defaults to lowest-cost configured model or primary model)
  const judgeModelName = get('judge-model', fileCfg.judge?.model);
  let judge = null;
  if (judgeModelName) {
    judge = normalizeModel(
      {
        id: 'judge',
        label: judgeModelName,
        baseUrl: get('judge-base-url', fileCfg.judge?.baseUrl ?? models[0]?.baseUrl),
        apiKeyEnv: get('judge-api-key-env', fileCfg.judge?.apiKeyEnv ?? models[0]?.apiKeyEnv),
        model: judgeModelName,
        contextWindow: get('judge-context-window', fileCfg.judge?.contextWindow ?? 128000),
        priceInput: get('judge-price-input', fileCfg.judge?.priceInput),
        priceCached: get('judge-price-cached', fileCfg.judge?.priceCached),
        priceCacheWrite: get('judge-price-cache-write', fileCfg.judge?.priceCacheWrite),
        priceOutput: get('judge-price-output', fileCfg.judge?.priceOutput),
        pricing: fileCfg.judge?.pricing,
      },
      'judge',
    );
  } else if (models.length > 0) {
    const priced = models.filter((m) => m.pricing);
    judge = priced.length > 0
      ? [...priced].sort((a, b) => a.pricing.inputPer1M - b.pricing.inputPer1M)[0]
      : models[0];
  }

  const cacheDir = path.resolve(String(get('cache-dir', get('cacheDir', path.join(BENCHMARKS_ROOT, '.cache')))));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.resolve(String(get('out-dir', get('outDir', path.join(BENCHMARKS_ROOT, 'runs', `run-${stamp}`)))));
  const hostModules = get('host-modules', get('hostModules', null));

  return {
    version: 1,
    createdAt: new Date().toISOString(),
    profile,
    benchmarks,
    arms,
    reasoningEffort: reasoningEffortRaw,
    effectiveWindow,
    maxTokens,
    concurrency: concurrencyRaw,
    budget: budgetUsd !== null
      ? { totalUsd: budgetUsd, softRatio: 0.9, hardRatio: 0.975, softUsd: budgetUsd * 0.9, hardUsd: budgetUsd * 0.975 }
      : null,
    sampling: {
      mode: samplingMode,
      seed,
      limit,
      customTasks,
    },
    models,
    judge,
    cacheDir,
    outDir,
    hostModules,
    manifest,
  };
}
