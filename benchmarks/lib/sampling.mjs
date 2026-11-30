/**
 * Deterministic 32-bit PRNG (Mulberry32). Identical seed + pool always produces the exact same sequence.
 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic Fisher-Yates shuffle over a copy of `arr` using `mulberry32(seed)`.
 */
export function deterministicShuffle(arr, seed) {
  const out = [...arr];
  const rand = mulberry32(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Select tasks for a benchmark under `curated`, `random` (--seed + --limit), or `custom` (--tasks).
 */
export function selectTaskIds({
  benchId,
  poolIds,
  mode = 'curated',
  seed = 42,
  limit = null,
  customTasks = [],
  manifest,
  profile = 'full',
}) {
  const uniquePool = [...new Set((poolIds ?? []).map((x) => String(x)))];
  const curatedIds = manifest?.benchmarks?.[benchId]?.curatedTaskIds ?? uniquePool;
  const quickLim = manifest?.profiles?.[profile]?.quickLimits?.[benchId] ?? null;
  const effectiveLimit = limit !== null && limit !== undefined ? limit : (profile === 'quick' ? quickLim : null);

  let selected = [];
  if (mode === 'custom') {
    if (!customTasks || customTasks.length === 0) {
      throw new Error(`--sampling custom requires non-empty --tasks for ${benchId}.`);
    }
    const poolSet = new Set(uniquePool);
    for (const id of customTasks) {
      if (poolSet.size > 0 && !poolSet.has(String(id))) {
        throw new Error(`Custom task "${id}" not found in ${benchId} dataset pool (${uniquePool.length} tasks).`);
      }
      selected.push(String(id));
    }
  } else if (mode === 'random') {
    const sorted = [...uniquePool].sort();
    const shuffled = deterministicShuffle(sorted, seed ^ hashBenchId(benchId));
    const n = effectiveLimit !== null ? Math.min(effectiveLimit, shuffled.length) : shuffled.length;
    selected = shuffled.slice(0, n);
  } else {
    // curated
    const poolSet = new Set(uniquePool);
    const availableCurated = poolSet.size > 0 ? curatedIds.filter((id) => poolSet.has(String(id))) : [...curatedIds];
    const n = effectiveLimit !== null ? Math.min(effectiveLimit, availableCurated.length) : availableCurated.length;
    selected = availableCurated.slice(0, n);
  }

  return {
    taskIds: selected,
    meta: {
      benchId,
      mode,
      seed: mode === 'random' ? seed : null,
      limit: effectiveLimit,
      poolSize: uniquePool.length,
      selectedCount: selected.length,
      taskIds: selected,
    },
  };
}

function hashBenchId(benchId) {
  let h = 2166136261;
  for (let i = 0; i < benchId.length; i++) {
    h ^= benchId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
