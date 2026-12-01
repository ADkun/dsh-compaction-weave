// Bounded, zero-dependency, in-memory route KV cache-read health observer.
// Tracks large verbatim-prefix summary requests per `provider/model` route and
// temporarily adapts back to compact summarization input when an endpoint
// explicitly reports consecutive zero cache reads (`cacheReadTokens === 0`).
// Never mutates persisted configuration and expires automatically via TTL.

export const MIN_CACHE_PROBE_INPUT_TOKENS = 8192;
export const MIN_CACHE_HIT_RATIO = 0.05;
export const CONSECUTIVE_MISS_THRESHOLD = 2;
export const DEFAULT_DEGRADE_TTL_MS = 30 * 60 * 1000;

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
  const candidates = [
    usage.cacheReadTokens,
    usage.cachedInputTokens,
    usage.cache_read_input_tokens,
    usage.prompt_tokens_details?.cached_tokens,
    usage.input_tokens_details?.cached_tokens,
  ];
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return val;
    }
  }
  return null;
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
   * Record one completed summary request observation under the four M3 safety guards.
   *
   * @param {string|null|undefined} routeKey
   * @param {{ inputTokens?: number, usage?: any, preservePrefixCache?: boolean, now?: number }} [obs]
   * @returns {{ adapted: boolean, consecutiveMisses: number, ignoredReason: string|null }}
   */
  recordObservation(routeKey, { inputTokens, usage, preservePrefixCache = false, now = Date.now() } = {}) {
    if (typeof routeKey !== 'string' || routeKey.length === 0) {
      return { adapted: false, consecutiveMisses: 0, ignoredReason: 'missing-route' };
    }
    if (preservePrefixCache !== true) {
      return { adapted: this.shouldAdaptCompact(routeKey, now), consecutiveMisses: this._routes.get(routeKey)?.consecutiveMisses ?? 0, ignoredReason: 'not-verbatim' };
    }
    if (!Number.isFinite(inputTokens) || inputTokens < this.minInputTokens) {
      return { adapted: this.shouldAdaptCompact(routeKey, now), consecutiveMisses: this._routes.get(routeKey)?.consecutiveMisses ?? 0, ignoredReason: 'below-min-input-tokens' };
    }
    const cacheRead = extractCacheReadTokens(usage);
    if (cacheRead === null) {
      return { adapted: this.shouldAdaptCompact(routeKey, now), consecutiveMisses: this._routes.get(routeKey)?.consecutiveMisses ?? 0, ignoredReason: 'missing-cache-read-field' };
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

    const ratio = cacheRead / inputTokens;
    if (cacheRead > 0 && ratio >= this.minHitRatio) {
      entry.consecutiveMisses = 0;
      entry.degradedUntilMs = 0;
      this._routes.set(routeKey, entry);
      return { adapted: false, consecutiveMisses: 0, ignoredReason: null };
    }

    entry.consecutiveMisses += 1;
    if (entry.consecutiveMisses >= this.consecutiveMissThreshold) {
      entry.degradedUntilMs = now + this.ttlMs;
    }
    this._routes.set(routeKey, entry);
    return {
      adapted: entry.degradedUntilMs > now,
      consecutiveMisses: entry.consecutiveMisses,
      ignoredReason: null,
    };
  }
}
