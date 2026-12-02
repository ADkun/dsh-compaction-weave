// Bounded, zero-dependency, in-memory route KV cache-read health observer
// and unified compaction planning decision resolver.
// Tracks large verbatim-prefix summary requests per extended route identity
// and temporarily adapts back to compact summarization input when an endpoint
// explicitly reports consecutive cache misses (excluding cold cache writes).
// Never mutates persisted configuration and expires automatically via TTL.

import { createHash } from 'node:crypto';
import { isProtectedReasoningBlock, isReasoningBlock } from './reference-input.js';

export const MIN_CACHE_PROBE_INPUT_TOKENS = 8192;
export const MIN_CACHE_HIT_RATIO = 0.05;
export const CONSECUTIVE_MISS_THRESHOLD = 2;
export const DEFAULT_DEGRADE_TTL_MS = 30 * 60 * 1000;

function firstNonNegativeNumber(candidates) {
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return val;
    }
  }
  return null;
}

function cleanString(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function normalizeBaseUrl(value) {
  const trimmed = cleanString(value);
  if (!trimmed) return '';
  const stripped = trimmed.replace(/\/+$/, '');
  return stripped || trimmed;
}

/**
 * Extract an explicit numeric cache-read token count from provider usage metadata.
 * Returns `null` when the field is absent/undefined so relays omitting usage
 * breakdown are never misclassified as `cR=0` cache misses.
 *
 * @param {any} usage
 * @returns {number|null}
 */
export function extractCacheReadTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  return firstNonNegativeNumber([
    usage.cacheReadTokens,
    usage.cachedInputTokens,
    usage.cache_read_input_tokens,
    usage.prompt_tokens_details?.cached_tokens,
    usage.input_tokens_details?.cached_tokens,
  ]);
}

/**
 * Extract an explicit numeric cache-write / cache-creation token count from usage.
 *
 * @param {any} usage
 * @returns {number|null}
 */
export function extractCacheWriteTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  return firstNonNegativeNumber([
    usage.cacheWriteTokens,
    usage.cacheCreationInputTokens,
    usage.cache_creation_input_tokens,
    usage.prompt_tokens_details?.cache_creation_tokens,
    usage.input_tokens_details?.cache_creation_tokens,
  ]);
}

/**
 * Normalize total prompt/input tokens into a cache-ratio-comparable denominator.
 * Supports Anthropic-style usage (where `input_tokens` excludes `cache_read` and
 * `cache_creation`) as well as OpenAI/DeepSeek-style usage (where `prompt_tokens`
 * already includes cached tokens), falling back to `fallbackInputTokens` only
 * when usage omits positive input counts.
 *
 * @param {any} usage
 * @param {number|null|undefined} fallbackInputTokens
 * @returns {number|null}
 */
export function extractComparableInputTokens(usage, fallbackInputTokens) {
  const usageInput =
    usage && typeof usage === 'object'
      ? firstNonNegativeNumber([
          usage.inputTokens,
          usage.promptTokens,
          usage.input_tokens,
          usage.prompt_tokens,
        ])
      : null;
  const cacheRead = extractCacheReadTokens(usage) ?? 0;
  const cacheWrite = extractCacheWriteTokens(usage) ?? 0;
  if (usageInput !== null) {
    if (cacheRead + cacheWrite > usageInput) {
      return usageInput + cacheRead + cacheWrite;
    }
    if (usageInput > 0) {
      return usageInput;
    }
  }
  if (typeof fallbackInputTokens === 'number' && Number.isFinite(fallbackInputTokens) && fallbackInputTokens > 0) {
    return fallbackInputTokens;
  }
  return null;
}

/**
 * Build an extended cache-health route key combining `provider/model` with a
 * short privacy-safe fingerprint whenever non-default endpoint/adapter routing
 * metadata is present.
 *
 * @param {{ provider?: string, model?: string, baseURL?: string, baseUrl?: string, endpoint?: string, apiFormat?: string, protocol?: string, adapter?: string, proxyTarget?: string }|null|undefined} target
 * @param {{ baseURL?: string, baseUrl?: string, endpoint?: string, apiFormat?: string, protocol?: string, adapter?: string, proxyTarget?: string }|null|undefined} [headerConfig=null]
 * @returns {string}
 */
export function buildCacheHealthRouteKey(target, headerConfig = null) {
  const provider = cleanString(target?.provider);
  const model = cleanString(target?.model);
  if (!provider || !model) return '';
  const baseKey = `${provider}/${model}`;
  const discriminators = {
    baseURL: normalizeBaseUrl(
      target?.baseURL ?? target?.baseUrl ?? target?.endpoint ??
      headerConfig?.baseURL ?? headerConfig?.baseUrl ?? headerConfig?.endpoint,
    ),
    apiFormat: cleanString(
      target?.apiFormat ?? target?.protocol ?? headerConfig?.apiFormat ?? headerConfig?.protocol,
    ),
    adapter: cleanString(target?.adapter ?? headerConfig?.adapter),
    proxyTarget: cleanString(target?.proxyTarget ?? headerConfig?.proxyTarget),
  };
  if (
    !discriminators.baseURL &&
    !discriminators.apiFormat &&
    !discriminators.adapter &&
    !discriminators.proxyTarget
  ) {
    return baseKey;
  }
  const fp = createHash('sha256').update(JSON.stringify(discriminators)).digest('hex').slice(0, 8);
  return `${baseKey}#${fp}`;
}

export class RouteCacheHealthTracker {
  /**
   * @param {{ ttlMs?: number, minInputTokens?: number, minHitRatio?: number, consecutiveMissThreshold?: number, maxRoutes?: number }} [options]
   */
  constructor(options = {}) {
    this.ttlMs =
      Number.isFinite(options.ttlMs) && options.ttlMs > 0
        ? options.ttlMs
        : DEFAULT_DEGRADE_TTL_MS;
    this.minInputTokens =
      Number.isFinite(options.minInputTokens) && options.minInputTokens > 0
        ? options.minInputTokens
        : MIN_CACHE_PROBE_INPUT_TOKENS;
    this.minHitRatio =
      Number.isFinite(options.minHitRatio) && options.minHitRatio >= 0
        ? options.minHitRatio
        : MIN_CACHE_HIT_RATIO;
    this.consecutiveMissThreshold =
      Number.isInteger(options.consecutiveMissThreshold) && options.consecutiveMissThreshold >= 1
        ? options.consecutiveMissThreshold
        : CONSECUTIVE_MISS_THRESHOLD;
    this.maxRoutes =
      Number.isInteger(options.maxRoutes) && options.maxRoutes >= 1
        ? options.maxRoutes
        : 64;
    this._routes = new Map();
  }

  /**
   * Whether `routeKey` is currently in its bounded adaptive-compact window.
   * Expired entries are automatically cleared so the route can naturally re-probe.
   *
   * @param {string|null|undefined} routeKey
   * @param {number} [now]
   * @returns {boolean}
   */
  shouldAdaptCompact(routeKey, now = Date.now()) {
    if (typeof routeKey !== 'string' || routeKey.length === 0) return false;
    const entry = this._routes.get(routeKey);
    if (!entry || entry.degradedUntilMs <= 0) return false;
    if (now >= entry.degradedUntilMs) {
      this._routes.delete(routeKey);
      return false;
    }
    return true;
  }

  /**
   * Record one completed summary request observation under M3 safety guards.
   *
   * @param {string|null|undefined} routeKey
   * @param {{ inputTokens?: number, usage?: any, preservePrefixCache?: boolean, now?: number }} [obs]
   * @returns {{ adapted: boolean, consecutiveMisses: number, ignoredReason: string|null, missKind: 'zero-hit'|'low-hit'|null, comparableInputTokens: number|null }}
   */
  recordObservation(routeKey, { inputTokens, usage, preservePrefixCache = false, now = Date.now() } = {}) {
    if (typeof routeKey !== 'string' || routeKey.length === 0) {
      return { adapted: false, consecutiveMisses: 0, ignoredReason: 'missing-route', missKind: null, comparableInputTokens: null };
    }
    const existingMisses = this._routes.get(routeKey)?.consecutiveMisses ?? 0;
    if (preservePrefixCache !== true) {
      return {
        adapted: this.shouldAdaptCompact(routeKey, now),
        consecutiveMisses: existingMisses,
        ignoredReason: 'not-verbatim',
        missKind: null,
        comparableInputTokens: null,
      };
    }
    const comparableInputTokens = extractComparableInputTokens(usage, inputTokens);
    if (comparableInputTokens === null || comparableInputTokens < this.minInputTokens) {
      return {
        adapted: this.shouldAdaptCompact(routeKey, now),
        consecutiveMisses: existingMisses,
        ignoredReason: 'below-min-input-tokens',
        missKind: null,
        comparableInputTokens,
      };
    }
    const cacheRead = extractCacheReadTokens(usage);
    if (cacheRead === null) {
      return {
        adapted: this.shouldAdaptCompact(routeKey, now),
        consecutiveMisses: existingMisses,
        ignoredReason: 'missing-cache-read-field',
        missKind: null,
        comparableInputTokens,
      };
    }
    const cacheWrite = extractCacheWriteTokens(usage);
    if (cacheRead === 0 && typeof cacheWrite === 'number' && cacheWrite > 0) {
      return {
        adapted: this.shouldAdaptCompact(routeKey, now),
        consecutiveMisses: existingMisses,
        ignoredReason: 'cold-cache-write',
        missKind: null,
        comparableInputTokens,
      };
    }

    let entry = this._routes.get(routeKey);
    if (!entry) {
      if (this._routes.size >= this.maxRoutes) {
        const oldestKey = this._routes.keys().next().value;
        if (oldestKey !== undefined) this._routes.delete(oldestKey);
      }
      entry = { consecutiveMisses: 0, degradedUntilMs: 0 };
    } else {
      // Touch LRU order
      this._routes.delete(routeKey);
    }

    const ratio = cacheRead / comparableInputTokens;
    if (cacheRead > 0 && ratio >= this.minHitRatio) {
      entry.consecutiveMisses = 0;
      entry.degradedUntilMs = 0;
      this._routes.set(routeKey, entry);
      return {
        adapted: false,
        consecutiveMisses: 0,
        ignoredReason: null,
        missKind: null,
        comparableInputTokens,
      };
    }

    const missKind = cacheRead === 0 ? 'zero-hit' : 'low-hit';
    entry.consecutiveMisses += 1;
    if (entry.consecutiveMisses >= this.consecutiveMissThreshold) {
      entry.degradedUntilMs = now + this.ttlMs;
    }
    this._routes.set(routeKey, entry);
    return {
      adapted: entry.degradedUntilMs > now,
      consecutiveMisses: entry.consecutiveMisses,
      ignoredReason: null,
      missKind,
      comparableInputTokens,
    };
  }
}

function classifyWorkloadProfile(session, seqs) {
  if (!session || !Array.isArray(seqs) || seqs.length === 0) return 'prose';
  let totalChars = 0;
  let toolChars = 0;
  let unsignedReasoningChars = 0;
  for (const seq of seqs) {
    const ev = typeof session.eventAt === 'function' ? session.eventAt(seq) : null;
    const msg = ev && typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(ev) : null;
    const content = Array.isArray(msg?.content) ? msg.content : [];
    const isToolEvent = ev?.type === 'tool/result' || msg?.role === 'tool';
    for (let i = 0; i < content.length; i += 1) {
      const block = content[i];
      if (!block || typeof block !== 'object') continue;
      const type = typeof block.type === 'string' ? block.type.trim().toLowerCase() : '';
      if (isToolEvent || type === 'tool-call' || type === 'tool_use' || type === 'tool-result') {
        const chars = typeof block.text === 'string' ? block.text.length : JSON.stringify(block).length;
        totalChars += chars;
        toolChars += chars;
        continue;
      }
      if (isReasoningBlock(block)) {
        const chars =
          typeof block.text === 'string'
            ? block.text.length
            : (typeof block.reasoning === 'string' ? block.reasoning.length : 0);
        totalChars += chars;
        if (!isProtectedReasoningBlock(block, msg, i)) {
          unsignedReasoningChars += chars;
        }
        continue;
      }
      if (typeof block.text === 'string') {
        totalChars += block.text.length;
      }
    }
  }
  if (totalChars <= 0) return 'prose';
  if (toolChars / totalChars >= 0.45) return 'tool_heavy';
  if (unsignedReasoningChars / totalChars >= 0.30) return 'reasoning_heavy';
  return 'prose';
}

function computePreservedPrefixTokens(session, measurement, earliestMutatedSeq) {
  if (earliestMutatedSeq === null || !Array.isArray(measurement?.nodes)) return 0;
  const surfaceNodes = session?.surface?.nodes;
  if (Array.isArray(surfaceNodes) && surfaceNodes.length > 0) {
    const cutIdx = surfaceNodes.indexOf(earliestMutatedSeq);
    if (cutIdx <= 0) return 0;
    const prefixSet = new Set(surfaceNodes.slice(0, cutIdx));
    let sum = 0;
    for (const node of measurement.nodes) {
      if (node && typeof node === 'object' && prefixSet.has(node.seq) && Number.isFinite(node.tokens)) {
        sum += node.tokens;
      }
    }
    return sum;
  }
  let sum = 0;
  for (const node of measurement.nodes) {
    if (!node || typeof node !== 'object') continue;
    if (node.seq === earliestMutatedSeq) break;
    if (Number.isFinite(node.tokens)) sum += node.tokens;
  }
  return sum;
}

/**
 * Pure deterministic planning-time decision resolver locking workload profile,
 * summary input projection mode, prefix cache reuse, unsigned reasoning
 * stripping, and prefix boundary metrics in one pass.
 */
export function resolveCompactionPlanDecision({
  session,
  seqs = [],
  policy = {},
  targets = null,
  durable = null,
  cacheHealth = null,
  verbatimFits = false,
  measurement = null,
  headerConfig = undefined,
  continuation = false,
  idle = false,
  precomputed = false,
} = {}) {
  const workloadProfile = classifyWorkloadProfile(session, seqs);
  const resolvedHeader = headerConfig !== undefined ? headerConfig : (session?.requestHeader?.()?.config ?? null);
  const primary = Array.isArray(targets?.targets) ? targets.targets[0] : (targets ?? null);
  const routeKey = buildCacheHealthRouteKey(primary, resolvedHeader);
  const sameRoute = Boolean(
    durable &&
    primary &&
    primary.provider === durable.provider &&
    primary.model === durable.model,
  );

  let summaryInputMode = 'compact';
  let preservePrefixCache = false;
  let cacheHealthReason = 'verbatim-over-capacity';

  if (precomputed) {
    cacheHealthReason = 'precomputed';
  } else if (continuation) {
    cacheHealthReason = 'continuation';
  } else if (idle) {
    cacheHealthReason = 'idle';
  } else if (policy?.cachePreservePrefix === false) {
    cacheHealthReason = 'prefix-preserve-disabled';
  } else if (!sameRoute) {
    cacheHealthReason = 'heterogeneous-route';
  } else if (cacheHealth?.shouldAdaptCompact?.(routeKey)) {
    summaryInputMode = 'compact-adaptive-cr0';
    cacheHealthReason = 'cache-health-degraded';
  } else if (typeof verbatimFits === 'function' ? Boolean(verbatimFits()) : Boolean(verbatimFits)) {
    summaryInputMode = 'verbatim';
    preservePrefixCache = true;
    cacheHealthReason = 'verbatim-prefix-reuse';
  }

  const stripUnsignedReasoning = !preservePrefixCache;
  const earliestMutatedSeq = Array.isArray(seqs) && seqs.length > 0 ? seqs[0] : null;
  const preservedPrefixTokens = computePreservedPrefixTokens(session, measurement, earliestMutatedSeq);

  return {
    workloadProfile,
    summaryInputMode,
    preservePrefixCache,
    stripUnsignedReasoning,
    earliestMutatedSeq,
    preservedPrefixTokens,
    routeKey,
    cacheHealthReason,
  };
}

