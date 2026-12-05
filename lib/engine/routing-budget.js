// Token measurement, target/policy routing, spec resolution, and budget/overflow guards.
// All functions accept `engine` as 1st parameter and NEVER import `../engine.js`.

import { addBoundedSet } from '../collections.js';
import {
  isBiliProxyPreflightError,
  isNonSnippableCompactionError,
  isWindowOverflowError,
} from '../bili-conflict.js';
import { DEFAULT_CONFIG, EXPLICIT_CONFIG_KEYS, resolveCompactSpec, resolveTargetPolicy } from '../config.js';
import { noteDiagnosticWindowLookupFailure, sanitizeWindowLookupFailure } from '../failure-diagnostics.js';
import {
  commitVisibleImageOffload,
  isImageOffloadRequiredError,
  isUpstreamMultimodal400Error,
  planVisibleImageOffload,
} from '../image-budget.js';
import { estimateContentTokens, estimateHostHeuristicMessage, estimateMessageTokens } from '../meter.js';
import { commitPersistedOutput, planPersistedOutput } from '../persisted-output.js';
import { isProtectedReasoningBlock, isReasoningBlock } from '../reference-input.js';
import { inspectCompactionEntryState, selectCompactableRange } from '../region.js';
import { traceStageAsync, traceStagePoint } from '../stage-trace.js';
import {
  isOutputTokenTruncationError,
  latestDurableTarget,
  liveModelSelectionTarget,
  resolveSummaryTargets,
} from '../summary.js';
import { contextWindowOf, defaultMaxTokensOf, lockWindow, lookupProviderWindow } from '../window.js';
import {
  captureSessionSurfaceSnapshot,
  isAbortError,
  nextCompactionId,
  sameSessionSurfaceSnapshot,
} from './shared.js';

export async function measure(engine, session) {
  const store = engine._preStepCache?.getStore();
  if (store && session && typeof session === 'object') {
    const entry = store.measures.get(session);
    if (
      entry &&
      entry.meter === engine.ctx.tokenMeter &&
      entry.measureFn === engine.ctx.tokenMeter?.measure &&
      sameSessionSurfaceSnapshot(entry.snap, session)
    ) {
      return entry.result;
    }
  }
  const snapBefore =
    store && session && typeof session === 'object' ? captureSessionSurfaceSnapshot(session) : null;
  const result = await traceStageAsync(
    'measure',
    { surfaceLen: session?.surface?.nodes?.length ?? 0 },
    () => engine._measureInner(session),
    (res) => {
      if (!res) return { ok: false };
      const breakdown = inspectSurfaceReasoningBreakdown(session, res.nodes, res);
      return {
        nodes: res.nodes?.length ?? 0,
        total: res.totalTokens,
        meterTokens: breakdown.meterTokens,
        baselineTokens: breakdown.baselineTokens,
        baselineKind: breakdown.baselineKind,
        priorTurnReasoningTokens: breakdown.priorTurnUnsignedReasoningTokens,
        currentTurnReasoningTokens: breakdown.currentTurnUnsignedReasoningTokens,
        signedReasoningTokens: breakdown.signedReasoningTokens,
      };
    },
  );
  if (
    result !== null &&
    store &&
    snapBefore &&
    session &&
    typeof session === 'object' &&
    sameSessionSurfaceSnapshot(snapBefore, session)
  ) {
    store.measures.set(session, {
      meter: engine.ctx.tokenMeter,
      measureFn: engine.ctx.tokenMeter?.measure,
      snap: snapBefore,
      result,
    });
  }
  return result;
}

export async function measureInner(engine, session) {
  const meter = engine.ctx.tokenMeter;
  if (!meter || typeof meter.measure !== 'function') return null;
  try {
    const measurement = await meter.measure(session);
    if (!measurement || typeof measurement !== 'object') return null;

    const rawNodes = Array.isArray(measurement.nodes) ? measurement.nodes : [];
    const nodes = [];
    const priced = new Map();
    for (const node of rawNodes) {
      if (typeof node === 'number') {
        nodes.push(node);
        continue;
      }
      if (!node || typeof node !== 'object' || typeof node.seq !== 'number') continue;
      nodes.push(node.seq);
      const cost =
        typeof node.tokens === 'number' && Number.isFinite(node.tokens) ? node.tokens : node.heuristicTokens;
      if (typeof cost === 'number' && Number.isFinite(cost)) priced.set(node.seq, cost);
    }
    if (nodes.length === 0 && Array.isArray(session.surface?.nodes)) {
      nodes.push(...session.surface.nodes);
    }

    const totalTokens =
      typeof measurement.totalTokens === 'number'
        ? measurement.totalTokens
        : typeof measurement.total === 'number'
          ? measurement.total
          : 0;

    let pricedCount = 0;
    let heuristicCount = 0;
    for (const node of rawNodes) {
      if (!node || typeof node !== 'object') continue;
      const heuristic = node.heuristicTokens;
      const tokens = node.tokens;
      const hasTokens = typeof tokens === 'number' && Number.isFinite(tokens);
      const hasHeuristic = typeof heuristic === 'number' && Number.isFinite(heuristic);
      if (!hasTokens && !hasHeuristic) continue;
      if (!hasTokens) {
        heuristicCount += 1;
        continue;
      }
      if (!hasHeuristic || tokens !== heuristic) pricedCount += 1;
      else heuristicCount += 1;
    }
    const baselineKind = measurement.baseline?.kind;
    const precision =
      pricedCount === 0 && heuristicCount === 0
        ? baselineKind === 'usage'
          ? 'priced'
          : 'unknown'
        : heuristicCount === 0
          ? 'priced'
          : pricedCount === 0
            ? baselineKind === 'usage'
              ? 'mixed'
              : 'heuristic'
            : 'mixed';

    engine._lastPriced = engine._lastPriced ?? new WeakMap();
    engine._lastPriced.set(session, priced);
    engine._lastPrecision = engine._lastPrecision ?? new WeakMap();
    engine._lastPrecision.set(session, precision);
    return { nodes, pricedBySeq: priced, totalTokens, precision, raw: measurement };
  } catch (error) {
    engine.log('warn', `token measurement failed: ${error?.message ?? error}`);
    return null;
  }
}

export function shadowedTokens(engine, session, shadowedSeqs) {
  const priced = engine._lastPriced?.get(session);
  let total = 0;
  for (const seq of shadowedSeqs) {
    const cost = priced?.get(seq);
    if (typeof cost === 'number' && Number.isFinite(cost) && cost > 0) {
      total += cost;
      continue;
    }
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined;
    const message =
      typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : undefined;
    if (cost === 0 && (!message || estimateHostHeuristicMessage(message) === 0)) {
      continue;
    }
    const meter = engine.ctx?.tokenMeter;
    if (message && meter && typeof meter.estimateMessage === 'function') {
      try {
        const est = meter.estimateMessage(message);
        if (typeof est === 'number' && Number.isFinite(est) && est >= 0) {
          total += est;
          continue;
        }
      } catch {
        /* fall back to host heuristic */
      }
    }
    total += estimateHostHeuristicMessage(message);
  }
  return total;
}

const OFFICIAL_DEEPSEEK_PROVIDERS = new Set([
  'deepseek',
  'deepseek-official',
  'deepseek-api',
  'deepseek-account',
]);
const THIRD_PARTY_ADAPTER_HINTS_RE = /(?:openai[-_]?compat|vllm|ollama|openrouter|lmstudio|local)/i;

function isOfficialDeepSeekHostname(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return hostname === 'api.deepseek.com' || hostname.endsWith('.deepseek.com');
}

function collectProviderMetadataObjects(engine, session, agent, provider) {
  const objs = [];
  const pushWithNested = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    objs.push(obj);
    if (obj.compat && typeof obj.compat === 'object') objs.push(obj.compat);
    if (obj.config && typeof obj.config === 'object') objs.push(obj.config);
  };
  const headerCfg = typeof session?.requestHeader === 'function' ? session.requestHeader()?.config : undefined;
  pushWithNested(headerCfg);
  pushWithNested(agent?.options);
  const llm = engine?.ctx?.llm;
  if (llm && typeof llm.listProviders === 'function') {
    try {
      const list = llm.listProviders();
      if (Array.isArray(list)) {
        const normProv = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
        for (const entry of list) {
          if (!entry || typeof entry !== 'object') continue;
          const entryId = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : '';
          const entryProv = typeof entry.provider === 'string' ? entry.provider.trim().toLowerCase() : '';
          if (normProv && (entryId === normProv || entryProv === normProv)) {
            pushWithNested(entry);
          }
        }
      }
    } catch {
      /* ignore provider enumeration failure */
    }
  }
  return objs;
}

function isOfficialDeepSeekPriorReasoningStrippedRoute(engine, session, agent) {
  const resolved = typeof engine?._resolveTargetRoute === 'function' ? engine._resolveTargetRoute(agent) : null;
  const headerCfg = typeof session?.requestHeader === 'function' ? session.requestHeader()?.config : undefined;
  const providerRaw =
    resolved?.provider ??
    (typeof headerCfg?.provider === 'string' ? headerCfg.provider : undefined) ??
    (typeof agent?.options?.provider === 'string' ? agent.options.provider : undefined);
  const normProvider = typeof providerRaw === 'string' ? providerRaw.trim().toLowerCase() : '';
  if (!normProvider || !OFFICIAL_DEEPSEEK_PROVIDERS.has(normProvider)) return false;

  if (typeof headerCfg?.provider === 'string' && headerCfg.provider.trim()) {
    const normHeaderProvider = headerCfg.provider.trim().toLowerCase();
    if (!OFFICIAL_DEEPSEEK_PROVIDERS.has(normHeaderProvider)) return false;
  }

  const metaObjects = collectProviderMetadataObjects(engine, session, agent, normProvider);
  for (const obj of metaObjects) {
    if (obj.requiresThinkingAsText === true || obj.requiresReasoningContentOnAssistantMessages === true) {
      return false;
    }
    if (
      (typeof obj.proxyTarget === 'string' && obj.proxyTarget.trim().length > 0) ||
      (typeof obj.via === 'string' && obj.via.trim().length > 0)
    ) {
      return false;
    }
    const rawUrl = obj.baseURL ?? obj.baseUrl ?? obj.endpoint ?? obj.url;
    const urlCheck = isOfficialDeepSeekHostname(rawUrl);
    if (urlCheck === false) return false;
    const adapterHint = [obj.type, obj.adapter, obj.protocol].filter((v) => typeof v === 'string').join(' ');
    if (adapterHint && THIRD_PARTY_ADAPTER_HINTS_RE.test(adapterHint) && urlCheck !== true) {
      return false;
    }
  }
  return true;
}

/**
 * Estimate a single reasoning/thinking content block using the caller's tokenMeter when present,
 * falling back to host heuristic minus per-message envelope overhead.
 */
function estimateReasoningBlockTokens(block, tokenMeter = null) {
  if (typeof tokenMeter?.estimateMessage === 'function') {
    try {
      const withBlock = tokenMeter.estimateMessage({ role: 'assistant', content: [block] });
      if (typeof withBlock === 'number' && Number.isFinite(withBlock) && withBlock > 0) {
        let overhead = 0;
        try {
          const emptyVal = tokenMeter.estimateMessage({ role: 'assistant', content: [] });
          if (typeof emptyVal === 'number' && Number.isFinite(emptyVal) && emptyVal >= 0 && emptyVal <= withBlock) {
            overhead = emptyVal;
          }
        } catch {
          overhead = 0;
        }
        return Math.max(0, Math.round(withBlock - overhead));
      }
    } catch {
      // Fall through to host heuristic below.
    }
  }
  return Math.max(0, estimateHostHeuristicMessage({ role: 'assistant', content: [block] }) - 4);
}

/**
 * Pure read-only scan separating visible `assistant/message` reasoning/thinking tokens
 * into prior-turn unsigned, current-turn unsigned, and signed/encrypted/redacted buckets,
 * alongside raw meter baseline telemetry.
 */
export function inspectSurfaceReasoningBreakdown(session, nodes = undefined, measurement = null, tokenMeter = null) {
  const rawNodes = Array.isArray(nodes)
    ? nodes
    : Array.isArray(session?.surface?.nodes)
      ? session.surface.nodes
      : [];
  const surfaceNodes = rawNodes
    .map((item) => (typeof item === 'number' ? item : item?.seq))
    .filter((seq) => Number.isSafeInteger(seq) && seq >= 0);

  let lastRealUserIdx = -1;
  let lastRealUserSeq = null;
  for (let i = surfaceNodes.length - 1; i >= 0; i -= 1) {
    const seq = surfaceNodes[i];
    const event = typeof session?.eventAt === 'function' ? session.eventAt(seq) : undefined;
    if (
      event?.type === 'user/message' &&
      event?.data?.source?.kind !== 'compact-checkpoint' &&
      event?.data?.message?.source?.kind !== 'compact-checkpoint'
    ) {
      lastRealUserIdx = i;
      lastRealUserSeq = seq;
      break;
    }
  }

  let priorTurnUnsignedReasoningTokens = 0;
  let currentTurnUnsignedReasoningTokens = 0;
  let signedReasoningTokens = 0;
  const priorUnsignedBySeq = new Map();
  const heurFullBySeq = new Map();

  for (let idx = 0; idx < surfaceNodes.length; idx += 1) {
    const seq = surfaceNodes[idx];
    const event = typeof session?.eventAt === 'function' ? session.eventAt(seq) : undefined;
    if (!event) continue;
    const message =
      typeof session?.deriveEventMessage === 'function'
        ? session.deriveEventMessage(event)
        : (event?.data?.message ?? event?.data);
    if (!message || (event?.type !== 'assistant/message' && message.role !== 'assistant')) continue;
    if (!Array.isArray(message.content) || message.content.length === 0) continue;

    let priorSeqDeduct = 0;
    for (let blockIdx = 0; blockIdx < message.content.length; blockIdx += 1) {
      const block = message.content[blockIdx];
      if (!isReasoningBlock(block)) continue;
      const blockTokens = estimateReasoningBlockTokens(block, tokenMeter);
      if (isProtectedReasoningBlock(block, message, blockIdx)) {
        signedReasoningTokens += blockTokens;
      } else if (lastRealUserIdx >= 0 && idx < lastRealUserIdx) {
        priorTurnUnsignedReasoningTokens += blockTokens;
        priorSeqDeduct += blockTokens;
      } else {
        currentTurnUnsignedReasoningTokens += blockTokens;
      }
    }
    if (priorSeqDeduct > 0) {
      priorUnsignedBySeq.set(seq, priorSeqDeduct);
      heurFullBySeq.set(
        seq,
        tokenMeter ? estimateMessageTokens(message, tokenMeter) : estimateHostHeuristicMessage(message),
      );
    }
  }

  const rawBaseline = measurement?.raw?.baseline ?? measurement?.baseline;
  const meterTokens =
    typeof measurement?.totalTokens === 'number' && Number.isFinite(measurement.totalTokens)
      ? measurement.totalTokens
      : 0;
  const baselineKind =
    typeof rawBaseline?.kind === 'string' && rawBaseline.kind.trim().length > 0
      ? rawBaseline.kind.trim()
      : 'none';
  const baselineTokens =
    typeof rawBaseline?.tokens === 'number' && Number.isFinite(rawBaseline.tokens)
      ? rawBaseline.tokens
      : 0;
  const usage = rawBaseline?.usage;
  const wireInputTokens = canonicalWireInputTokens(
    usage,
    baselineKind === 'usage' && baselineTokens > 0 ? baselineTokens : null,
  );

  return {
    lastRealUserIdx,
    lastRealUserSeq,
    priorTurnUnsignedReasoningTokens,
    currentTurnUnsignedReasoningTokens,
    signedReasoningTokens,
    priorUnsignedBySeq,
    heurFullBySeq,
    meterTokens,
    baselineKind,
    baselineTokens,
    wireInputTokens,
  };
}

function resolveUsageBaselineCoveredThroughSeq(session, rawBaseline, surfaceNodes) {
  if (rawBaseline?.kind !== 'usage') return -1;
  if (Number.isSafeInteger(rawBaseline.coveredThroughSeq)) return rawBaseline.coveredThroughSeq;
  if (Number.isSafeInteger(rawBaseline.lastSeq)) return rawBaseline.lastSeq;
  if (Number.isSafeInteger(rawBaseline.anchorSeq)) return rawBaseline.anchorSeq;
  if (typeof session?.eventAt === 'function') {
    const maxSeq =
      typeof session.seq === 'number' && Number.isSafeInteger(session.seq) && session.seq > 0
        ? session.seq - 1
        : Array.isArray(surfaceNodes) && surfaceNodes.length > 0
          ? Math.max(...surfaceNodes)
          : -1;
    for (let seq = maxSeq; seq >= 0; seq -= 1) {
      const ev = session.eventAt(seq);
      if (ev?.type === 'assistant/message' && ev?.data?.usage !== undefined && ev.data.usage !== null) {
        return seq;
      }
    }
  }
  return Infinity;
}

const BPE_DRIFT_DEADZONE = 1.12;
const BPE_DRIFT_MAX_FACTOR = 1.65;
const BPE_DRIFT_MIN_LOCAL_TOKENS = 12_000;
const BPE_DRIFT_SMALL_WINDOW_FLOOR_TOKENS = 4_000;
const BPE_DRIFT_THRESHOLD_RATIO = 0.35;

function ensureBpeDriftMap(engine) {
  if (!engine || typeof engine !== 'object') return null;
  if (!(engine._bpeDriftState instanceof WeakMap)) {
    engine._bpeDriftState = new WeakMap();
  }
  return engine._bpeDriftState;
}

function resolveBpeRouteKey(engine, session, agent = null, event = null) {
  const src = event?.data?.message?.source;
  let provider = typeof src?.provider === 'string' ? src.provider.trim() : '';
  let model = typeof src?.model === 'string' ? src.model.trim() : '';
  if (!provider || !model) {
    const resolved = typeof engine?._resolveTargetRoute === 'function' ? engine._resolveTargetRoute(agent) : null;
    if (!provider && typeof resolved?.provider === 'string') provider = resolved.provider.trim();
    if (!model && typeof resolved?.model === 'string') model = resolved.model.trim();
  }
  if (!provider || !model) {
    const hCfg = typeof session?.requestHeader === 'function' ? session.requestHeader()?.config : undefined;
    if (!provider && typeof hCfg?.provider === 'string') provider = hCfg.provider.trim();
    if (!model && typeof hCfg?.model === 'string') model = hCfg.model.trim();
  }
  if (!provider || !model) {
    if (!provider && typeof agent?.options?.provider === 'string') provider = agent.options.provider.trim();
    if (!model && typeof agent?.options?.model === 'string') model = agent.options.model.trim();
  }
  if (!provider && !model) return '';
  return `${provider.toLowerCase()}/${model.toLowerCase()}`;
}

function canonicalWireInputTokens(usage, hintPromptTokens = null) {
  if (!usage || typeof usage !== 'object') return null;
  const input = usage.inputTokens;
  if (typeof input !== 'number' || !Number.isFinite(input) || input < 0) {
    return null;
  }
  const cacheRead =
    typeof usage.cacheReadTokens === 'number' && Number.isFinite(usage.cacheReadTokens) && usage.cacheReadTokens > 0
      ? usage.cacheReadTokens
      : 0;
  const cacheWrite =
    typeof usage.cacheWriteTokens === 'number' && Number.isFinite(usage.cacheWriteTokens) && usage.cacheWriteTokens > 0
      ? usage.cacheWriteTokens
      : 0;
  const cacheTotal = cacheRead + cacheWrite;
  const disjointSum = input + cacheTotal;

  const total = usage.totalTokens;
  const output = usage.outputTokens;
  if (
    typeof total === 'number' &&
    Number.isFinite(total) &&
    total >= 0 &&
    typeof output === 'number' &&
    Number.isFinite(output) &&
    output >= 0
  ) {
    const promptFromTotal = total - output;
    if (promptFromTotal > 0) {
      return Math.abs(promptFromTotal - disjointSum) < Math.abs(promptFromTotal - input)
        ? disjointSum
        : input;
    }
  }

  if (cacheTotal === 0) return input;
  if (cacheTotal > input) return disjointSum;
  if (typeof hintPromptTokens === 'number' && Number.isFinite(hintPromptTokens) && hintPromptTokens > 0) {
    return Math.abs(hintPromptTokens - disjointSum) < Math.abs(hintPromptTokens - input)
      ? disjointSum
      : input;
  }
  return null;
}

function estimateToolDefinitionsTokens(engine, session) {
  const tools = typeof session?.requestHeader === 'function' ? session.requestHeader()?.tools : undefined;
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  return estimateMessageTokens(
    {
      role: 'system',
      content: [{ type: 'text', text: JSON.stringify(tools) }],
    },
    engine?.ctx?.tokenMeter ?? null,
  );
}

function computeLocalPriorComparableTokens(engine, session, assistantSeq, agent) {
  const tokenMeter = engine?.ctx?.tokenMeter ?? null;
  const rawNodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
  const priorSeqs = rawNodes.filter((s) => Number.isSafeInteger(s) && s >= 0 && s < assistantSeq);
  let localBodyTokens = 0;
  let hasSystemMessage = false;
  for (const seq of priorSeqs) {
    const ev = typeof session?.eventAt === 'function' ? session.eventAt(seq) : undefined;
    if (!ev) continue;
    if (ev.type === 'system/message') hasSystemMessage = true;
    const msg =
      typeof session?.deriveEventMessage === 'function'
        ? session.deriveEventMessage(ev)
        : (ev.data?.message ?? ev.data);
    if (!msg || typeof msg !== 'object') continue;
    localBodyTokens += estimateMessageTokens(msg, tokenMeter);
  }
  if (!hasSystemMessage) {
    const headerSys = typeof session?.requestHeader === 'function' ? session.requestHeader()?.system : undefined;
    if (typeof headerSys === 'string' && headerSys.length > 0) {
      localBodyTokens += estimateMessageTokens(
        {
          role: 'system',
          content: [{ type: 'text', text: headerSys }],
        },
        tokenMeter,
      );
    } else if (Array.isArray(headerSys) && headerSys.length > 0) {
      localBodyTokens += estimateMessageTokens({ role: 'system', content: headerSys }, tokenMeter);
    }
  }
  if (priorSeqs.length > 0 && isOfficialDeepSeekPriorReasoningStrippedRoute(engine, session, agent)) {
    const priorBreakdown = inspectSurfaceReasoningBreakdown(session, priorSeqs, null, tokenMeter);
    localBodyTokens = Math.max(0, localBodyTokens - priorBreakdown.priorTurnUnsignedReasoningTokens);
  }
  const toolDefTokens = estimateToolDefinitionsTokens(engine, session);
  return {
    localBodyTokens,
    toolDefTokens,
    localComparable: localBodyTokens + toolDefTokens,
  };
}

function getOrSyncBpeDriftState(engine, session, routeKey) {
  const map = ensureBpeDriftMap(engine);
  if (!map || !session || typeof session !== 'object') return null;
  let state = map.get(session);
  if (state && state.routeKey && routeKey && state.routeKey !== routeKey) {
    state = {
      routeKey,
      factor: 1.0,
      samples: 0,
      lastAssistantSeq: Number.isSafeInteger(state.lastAssistantSeq) ? state.lastAssistantSeq : -1,
    };
    map.set(session, state);
    return state;
  }
  if (!state) {
    state = { routeKey, factor: 1.0, samples: 0, lastAssistantSeq: -1 };
    map.set(session, state);
  } else if (!state.routeKey && routeKey) {
    state.routeKey = routeKey;
  }
  return state;
}

export function resetBpeDriftState(engine, session, { floorToCurrentSeq = false } = {}) {
  if (!session || typeof session !== 'object') return false;
  const map = ensureBpeDriftMap(engine);
  if (!map) return false;
  if (floorToCurrentSeq) {
    const prev = map.get(session);
    const prevSeq = Number.isSafeInteger(prev?.lastAssistantSeq) ? prev.lastAssistantSeq : -1;
    const sessionFloor = Number.isSafeInteger(session.seq) && session.seq > 0 ? session.seq - 1 : -1;
    map.set(session, {
      routeKey: '',
      factor: 1.0,
      samples: 0,
      lastAssistantSeq: Math.max(prevSeq, sessionFloor),
    });
    return true;
  }
  return map.delete(session);
}

export function decayBpeDriftOnStage2Commit(engine, session) {
  if (!session || typeof session !== 'object') return 1.0;
  const state = engine?._bpeDriftState?.get?.(session);
  if (!state || !(state.factor > 1.0)) return 1.0;
  state.factor = Math.max(1.0, Math.min(BPE_DRIFT_MAX_FACTOR, 1 + (state.factor - 1) * 0.5));
  return state.factor;
}

export function recordBpeDriftFromAssistantEvent(engine, session, event, agent = null) {
  if (!session || typeof session !== 'object' || !event || event.type !== 'assistant/message') return null;
  if (!Number.isSafeInteger(event.seq) || event.seq < 0) return null;
  const usage = event.data?.usage ?? event.data?.message?.usage;
  const wireInputTokens = canonicalWireInputTokens(usage);
  if (wireInputTokens === null || wireInputTokens <= 0) return null;

  const routeKey = resolveBpeRouteKey(engine, session, agent, event);
  const state = getOrSyncBpeDriftState(engine, session, routeKey);
  if (!state) return null;
  if (event.seq <= state.lastAssistantSeq) return state;

  const { localBodyTokens, localComparable } = computeLocalPriorComparableTokens(
    engine,
    session,
    event.seq,
    agent,
  );
  const thresholdTokens =
    engine?._lastThreshold?.get?.(session) ?? engine?._lastSpec?.get?.(session)?.thresholdTokens ?? 0;
  const hasThreshold = Number.isFinite(thresholdTokens) && thresholdTokens > 0;
  const minLocal = hasThreshold
    ? Math.max(
        BPE_DRIFT_SMALL_WINDOW_FLOOR_TOKENS,
        Math.floor(thresholdTokens * BPE_DRIFT_THRESHOLD_RATIO),
      )
    : BPE_DRIFT_MIN_LOCAL_TOKENS;
  state.lastAssistantSeq = event.seq;
  if (localBodyTokens < minLocal || localComparable <= 0) return state;
  if (!(wireInputTokens > localComparable)) return state;

  const rawRatio = wireInputTokens / localComparable;
  if (rawRatio <= BPE_DRIFT_DEADZONE) return state;

  const target = Math.min(BPE_DRIFT_MAX_FACTOR, 1 + (rawRatio - 1) * 0.9);
  state.factor = Math.max(1.0, Math.min(BPE_DRIFT_MAX_FACTOR, state.factor * 0.6 + target * 0.4));
  state.samples += 1;
  return state;
}

function maybeSupplementBpeDriftOnMeasure(engine, session, agent = null) {
  if (!session || typeof session !== 'object' || typeof session.eventAt !== 'function') return;
  const seqTotal = Number.isSafeInteger(session.seq) ? session.seq : 0;
  if (seqTotal <= 0) return;
  const routeKey = resolveBpeRouteKey(engine, session, agent, null);
  const existing = getOrSyncBpeDriftState(engine, session, routeKey);
  if (!existing) return;

  for (let seq = seqTotal - 1; seq >= 0; seq -= 1) {
    const ev = session.eventAt(seq);
    if (!ev) continue;
    if (ev.surfaceOp && ev.surfaceOp !== 'append') return;
    if (ev.type === 'assistant/message') {
      const usage = ev.data?.usage ?? ev.data?.message?.usage;
      if (canonicalWireInputTokens(usage) !== null) {
        const evRouteKey = resolveBpeRouteKey(engine, session, agent, ev);
        if (routeKey && evRouteKey && evRouteKey !== routeKey) return;
        if (seq > existing.lastAssistantSeq) {
          recordBpeDriftFromAssistantEvent(engine, session, ev, agent);
        }
        return;
      }
    }
  }
}

/**
 * Dual-view metering helper: preserves `measurement` as the authoritative gross ledger
 * and builds an `effectiveMeasurement` view for routing/threshold/budget gates ONLY when
 * conservative conditions hold (prior-turn unsigned reasoning on an official DeepSeek route,
 * or bounded online one-way BPE drift calibration on uncalibrated surface nodes).
 */
export function resolveEffectiveCapacityMeasurement(engine, session, measurement, agent = null) {
  if (!measurement || typeof measurement !== 'object') {
    return {
      measurement,
      effectiveMeasurement: measurement,
      breakdown: null,
      deductedReasoningTokens: 0,
      bpeDriftFactor: 1.0,
      bpeDriftAddedTokens: 0,
      effectiveCapacityMode: 'gross',
      grossTotalTokens: 0,
      effectiveTotalTokens: 0,
    };
  }
  const grossTotalTokens =
    typeof measurement.totalTokens === 'number' && Number.isFinite(measurement.totalTokens)
      ? measurement.totalTokens
      : 0;
  maybeSupplementBpeDriftOnMeasure(engine, session, agent);
  const routeKey = resolveBpeRouteKey(engine, session, agent, null);
  const driftState = getOrSyncBpeDriftState(engine, session, routeKey);
  const bpeDriftFactor =
    driftState && Number.isFinite(driftState.factor) && driftState.factor > 1.0
      ? driftState.factor
      : 1.0;

  const breakdown = inspectSurfaceReasoningBreakdown(session, measurement.nodes, measurement);
  const rawBaseline = measurement.raw?.baseline ?? measurement.baseline;

  let deductedReasoningTokens = 0;
  let bpeDriftAddedTokens = 0;
  let effectiveCapacityMode = 'gross';
  let effectiveMeasurement = measurement;

  const rawSurfaceNodes = Array.isArray(measurement.nodes)
    ? measurement.nodes
    : Array.isArray(session?.surface?.nodes)
      ? session.surface.nodes
      : [];
  const surfaceNodes = rawSurfaceNodes
    .map((item) => (typeof item === 'number' ? item : item?.seq))
    .filter((seq) => Number.isSafeInteger(seq) && seq >= 0);

  const eligibleRoute =
    breakdown.priorTurnUnsignedReasoningTokens > 0 &&
    isOfficialDeepSeekPriorReasoningStrippedRoute(engine, session, agent);
  const needCoveredBoundary = breakdown.baselineKind === 'usage' && (eligibleRoute || bpeDriftFactor > 1.0);
  const coveredThroughSeq = needCoveredBoundary
    ? resolveUsageBaselineCoveredThroughSeq(session, rawBaseline, surfaceNodes)
    : -1;

  const effectivePricedBySeq =
    eligibleRoute || bpeDriftFactor > 1.0
      ? new Map(measurement.pricedBySeq instanceof Map ? measurement.pricedBySeq : [])
      : null;
  if (effectivePricedBySeq) {
    for (const list of [measurement.nodes, measurement.pricedNodes]) {
      if (!Array.isArray(list)) continue;
      for (const node of list) {
        if (node && typeof node === 'object' && typeof node.seq === 'number' && !effectivePricedBySeq.has(node.seq)) {
          const cost =
            typeof node.tokens === 'number' && Number.isFinite(node.tokens)
              ? node.tokens
              : node.heuristicTokens;
          if (typeof cost === 'number' && Number.isFinite(cost)) {
            effectivePricedBySeq.set(node.seq, cost);
          }
        }
      }
    }
  }

  if (eligibleRoute && effectivePricedBySeq) {
    for (const [seq, rawDeduct] of breakdown.priorUnsignedBySeq.entries()) {
      if (breakdown.baselineKind === 'usage' && seq <= coveredThroughSeq) continue;
      if (rawDeduct <= 0) continue;
      const grossCost = effectivePricedBySeq.get(seq);
      let actualDeduct = rawDeduct;
      if (typeof grossCost === 'number' && Number.isFinite(grossCost) && grossCost >= 0) {
        const heurFull = breakdown.heurFullBySeq.get(seq) ?? 0;
        if (heurFull > 0 && grossCost !== heurFull) {
          actualDeduct = Math.min(grossCost, Math.floor((rawDeduct / heurFull) * grossCost));
        } else {
          actualDeduct = Math.min(grossCost, rawDeduct);
        }
        effectivePricedBySeq.set(seq, Math.max(0, grossCost - actualDeduct));
      }
      deductedReasoningTokens += actualDeduct;
    }
    deductedReasoningTokens = Math.min(deductedReasoningTokens, Math.max(0, grossTotalTokens));
  }

  const bpeDriftScaledSeqs = bpeDriftFactor > 1.0 ? new Set() : null;
  if (bpeDriftFactor > 1.0 && effectivePricedBySeq && bpeDriftScaledSeqs) {
    for (const seq of surfaceNodes) {
      if (breakdown.baselineKind === 'usage' && seq <= coveredThroughSeq) continue;
      let baseNodeCost = effectivePricedBySeq.get(seq);
      if (typeof baseNodeCost !== 'number' || !Number.isFinite(baseNodeCost) || baseNodeCost < 0) {
        const ev = typeof session?.eventAt === 'function' ? session.eventAt(seq) : undefined;
        const msg =
          typeof session?.deriveEventMessage === 'function'
            ? session.deriveEventMessage(ev)
            : (ev?.data?.message ?? ev?.data);
        baseNodeCost = msg ? estimateHostHeuristicMessage(msg) : 0;
      }
      if (baseNodeCost <= 0) continue;
      const scaledCost = Math.round(baseNodeCost * bpeDriftFactor);
      const added = Math.max(0, scaledCost - baseNodeCost);
      if (added > 0) {
        effectivePricedBySeq.set(seq, scaledCost);
        bpeDriftAddedTokens += added;
        bpeDriftScaledSeqs.add(seq);
      }
    }
  }

  if ((deductedReasoningTokens > 0 || bpeDriftAddedTokens > 0) && effectivePricedBySeq) {
    const effectiveTotalTokens = Math.max(0, grossTotalTokens - deductedReasoningTokens + bpeDriftAddedTokens);
    effectiveCapacityMode =
      deductedReasoningTokens > 0 && bpeDriftAddedTokens > 0
        ? 'deepseek-prior-turn-deducted-bpe-drift'
        : bpeDriftAddedTokens > 0
          ? 'bpe-drift-calibrated'
          : 'deepseek-prior-turn-deducted';
    const syncNodeList = (list) =>
      Array.isArray(list)
        ? list.map((node) => {
            if (!node || typeof node !== 'object' || typeof node.seq !== 'number') return node;
            const adjusted = effectivePricedBySeq.get(node.seq);
            return typeof adjusted === 'number' && adjusted !== node.tokens
              ? { ...node, tokens: adjusted }
              : node;
          })
        : list;
    const adjustedNodes = syncNodeList(measurement.nodes);
    const adjustedPricedNodes = syncNodeList(measurement.pricedNodes);
    effectiveMeasurement = {
      ...measurement,
      nodes: adjustedNodes,
      ...(Array.isArray(measurement.pricedNodes) ? { pricedNodes: adjustedPricedNodes } : {}),
      totalTokens: effectiveTotalTokens,
      pricedBySeq: effectivePricedBySeq,
      grossTotalTokens,
      grossPricedBySeq: measurement.pricedBySeq,
      deductedReasoningTokens,
      bpeDriftFactor,
      bpeDriftAddedTokens,
      ...(bpeDriftScaledSeqs ? { bpeDriftScaledSeqs } : {}),
      effectiveCapacityMode,
    };
  }

  const effectiveTotalTokens =
    typeof effectiveMeasurement.totalTokens === 'number' && Number.isFinite(effectiveMeasurement.totalTokens)
      ? effectiveMeasurement.totalTokens
      : grossTotalTokens;

  traceStagePoint('effectiveCapacity', {
    meterTokens: breakdown.meterTokens,
    baselineTokens: breakdown.baselineTokens,
    baselineKind: breakdown.baselineKind,
    priorTurnReasoningTokens: breakdown.priorTurnUnsignedReasoningTokens,
    currentTurnReasoningTokens: breakdown.currentTurnUnsignedReasoningTokens,
    signedReasoningTokens: breakdown.signedReasoningTokens,
    effectiveTotalTokens,
    deductedReasoningTokens,
    bpeDriftFactor: Number(bpeDriftFactor.toFixed(4)),
    bpeDriftAddedTokens,
    effectiveCapacityMode,
  });

  return {
    measurement,
    effectiveMeasurement,
    breakdown,
    deductedReasoningTokens,
    bpeDriftFactor,
    bpeDriftAddedTokens,
    effectiveCapacityMode,
    grossTotalTokens,
    effectiveTotalTokens,
  };
}

export function activeModelSelection(engine, agent) {
  const store = engine?._stepModelSelection?.getStore();
  if (!store?.selection) return undefined;
  if (store.agent && agent && store.agent === agent) return store.selection;
  if (store.session && agent?.session && store.session === agent.session) return store.selection;
  return undefined;
}

export function resolveSummaryTargetsForEngine(engine, policy, agent) {
  return resolveSummaryTargets({
    config: policy,
    agent,
    modelSelection: engine._activeModelSelection(agent),
  });
}

export function resolveTargetRoute(engine, agent, { preferRequestHeader = false } = {}) {
  if (preferRequestHeader) {
    const headerTarget = latestDurableTarget(agent);
    if (headerTarget) return { provider: headerTarget.provider, model: headerTarget.model };
  }
  const selected = liveModelSelectionTarget(agent, engine._activeModelSelection(agent));
  if (selected) {
    return { provider: selected.provider, model: selected.model };
  }
  const durable = latestDurableTarget(agent);
  if (durable) {
    return { provider: durable.provider, model: durable.model };
  }
  const liveProvider = typeof agent?.options?.provider === 'string' ? agent.options.provider.trim() : '';
  const liveModel = typeof agent?.options?.model === 'string' ? agent.options.model.trim() : '';
  return {
    provider: liveProvider || undefined,
    model: liveModel || undefined,
  };
}

export function resolvePolicy(engine, agent) {
  const { provider, model } = engine._resolveTargetRoute(agent);
  return resolveTargetPolicy(engine.config, provider, model);
}

export async function resolveSpec(engine, agent, measurement, signal, { budgetOnly = false, preferRequestHeader = false } = {}) {
  const session = agent?.session;
  const preferHeaderFlag = Boolean(preferRequestHeader);
  const { provider, model } = engine._resolveTargetRoute(agent, { preferRequestHeader: preferHeaderFlag });
  const header = typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined;
  const headerMax = header?.config?.maxTokens;
  const headerProvider = typeof header?.config?.provider === 'string' ? header.config.provider : '';
  const headerModel = typeof header?.config?.model === 'string' ? header.config.model : '';
  const store = engine._preStepCache?.getStore();
  if (store && session && typeof session === 'object') {
    const cached = store.specs.get(session);
    if (
      cached &&
      cached.llm === engine.ctx.llm &&
      cached.resolveInfoFn === engine.ctx.llm?.resolveModelInfo &&
      cached.config === engine.config &&
      cached.preferRequestHeader === preferHeaderFlag &&
      cached.provider === (provider ?? '') &&
      cached.model === (model ?? '') &&
      cached.headerProvider === headerProvider &&
      cached.headerModel === headerModel &&
      cached.headerMax === headerMax &&
      sameSessionSurfaceSnapshot(cached.snap, session)
    ) {
      signal?.throwIfAborted?.();
      if (budgetOnly && cached.budgetSpec) {
        engine._lastWindowLookupFailure = engine._lastWindowLookupFailure ?? new WeakMap();
        if (cached.budgetSpec.windowLookupFailure) {
          engine._lastWindowLookupFailure.set(session, cached.budgetSpec.windowLookupFailure);
          noteDiagnosticWindowLookupFailure(cached.budgetSpec.windowLookupFailure);
        } else {
          engine._lastWindowLookupFailure.delete(session);
        }
        return cached.budgetSpec;
      }
      if (!budgetOnly && cached.fullSpec) {
        engine._lastSpec = engine._lastSpec ?? new WeakMap();
        engine._lastSpec.set(session, cached.fullSpec);
        engine._lastWindowLookupFailure = engine._lastWindowLookupFailure ?? new WeakMap();
        if (cached.fullSpec.windowLookupFailure) {
          engine._lastWindowLookupFailure.set(session, cached.fullSpec.windowLookupFailure);
          noteDiagnosticWindowLookupFailure(cached.fullSpec.windowLookupFailure);
        } else {
          engine._lastWindowLookupFailure.delete(session);
        }
        return cached.fullSpec;
      }
    }
  }
  const snapBefore =
    store && session && typeof session === 'object' ? captureSessionSurfaceSnapshot(session) : null;

  let adapterInfo;
  let rawWindowLookupFailure = null;
  if (provider && model) {
    if (typeof engine.ctx.llm?.resolveModelInfo !== 'function') {
      rawWindowLookupFailure = {
        reason: 'missing-resolver',
        provider,
        model,
        fallbackWindow: engine.config?.windowFallback,
        source: 'session-window',
      };
    } else {
      const resolveTimeoutMs = Math.max(
        100,
        Math.min(
          Number.isFinite(engine.config?.summaryTimeoutMs) ? engine.config.summaryTimeoutMs : 15000,
          15000,
        ),
      );
      const localController = new AbortController();
      const onParentAbort = () => localController.abort(signal?.reason);
      if (signal?.aborted) {
        localController.abort(signal.reason);
      } else if (typeof signal?.addEventListener === 'function') {
        signal.addEventListener('abort', onParentAbort, { once: true });
      }
      let timer = null;
      let onLocalAbort = null;
      const raceAbort = new Promise((_, reject) => {
        if (localController.signal.aborted) {
          reject(localController.signal.reason ?? Object.assign(new Error('resolveModelInfo aborted'), { code: 'ABORTED' }));
          return;
        }
        onLocalAbort = () =>
          reject(localController.signal.reason ?? Object.assign(new Error('resolveModelInfo aborted'), { code: 'ABORTED' }));
        localController.signal.addEventListener('abort', onLocalAbort, { once: true });
        timer = setTimeout(() => {
          localController.abort(Object.assign(new Error('resolveModelInfo timed out'), { code: 'RESOLVE_MODEL_INFO_TIMEOUT', name: 'TimeoutError' }));
        }, resolveTimeoutMs);
      });
      raceAbort.catch(() => {});
      try {
        adapterInfo = await Promise.race([
          Promise.resolve(engine.ctx.llm.resolveModelInfo(provider, model, localController.signal)),
          raceAbort,
        ]);
      } catch (error) {
        adapterInfo = undefined;
        if (!signal?.aborted) {
          rawWindowLookupFailure = {
            reason: 'lookup-error',
            error,
            provider,
            model,
            fallbackWindow: engine.config?.windowFallback,
            source: 'session-window',
          };
        }
      } finally {
        if (timer !== null) clearTimeout(timer);
        if (onLocalAbort !== null) localController.signal.removeEventListener('abort', onLocalAbort);
        if (typeof signal?.removeEventListener === 'function') signal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  signal?.throwIfAborted?.();
  const adapterWindow = contextWindowOf(adapterInfo);
  const matchedMap = lookupProviderWindow(engine.config?.windowProviderMap, provider, model);
  let locked;
  try {
    const lockPersistedWindow = (persisted) => lockWindow({
      session,
      persisted,
      provider,
      model,
      adapterWindow,
      providerMap: engine.config.windowProviderMap,
      fallback: engine.config.windowFallback,
      clampMin: engine.config.windowClampMin,
    });
    let cached;
    try {
      cached = engine.sessionState.read(session.id);
      locked = lockPersistedWindow(cached?.window);
    } catch {
      // Preserve the locked update/error path when the optimistic read fails.
      cached = undefined;
      locked = undefined;
    }
    if (!cached?.window || JSON.stringify(cached.window) !== JSON.stringify(locked)) {
      engine.sessionState.update(session.id, (state) => {
        // Reconcile another writer's update while holding the durable state lock.
        if (!locked || JSON.stringify(state.window) !== JSON.stringify(cached?.window)) {
          locked = lockPersistedWindow(state.window);
        }
        return { ...state, window: locked };
      });
    }
  } catch (cause) {
    const error = new Error(`durable compaction policy is unavailable: ${cause.message}`);
    error.code = 'STATE_UNAVAILABLE';
    error.cause = cause;
    throw error;
  }
  const effectiveRawWindowLookupFailure =
    rawWindowLookupFailure ??
    (provider && model && adapterWindow === undefined && locked?.source === 'fallback'
      ? {
          reason: 'missing-window',
          provider,
          model,
          fallbackWindow: engine.config?.windowFallback,
          source: 'session-window',
        }
      : null);
  const windowLookupFailure = effectiveRawWindowLookupFailure
    ? sanitizeWindowLookupFailure({
        ...effectiveRawWindowLookupFailure,
        usedFallback: locked?.source === 'fallback',
      })
    : null;
  if (session && typeof session === 'object') {
    engine._lastWindowLookupFailure = engine._lastWindowLookupFailure ?? new WeakMap();
    if (windowLookupFailure) {
      engine._lastWindowLookupFailure.set(session, windowLookupFailure);
    } else {
      engine._lastWindowLookupFailure.delete(session);
    }
  }
  if (windowLookupFailure) {
    noteDiagnosticWindowLookupFailure(windowLookupFailure);
  }
  traceStagePoint('resolveWindow', {
    windowSource: locked.source,
    ...(windowLookupFailure?.reason ? { windowLookupReason: windowLookupFailure.reason } : {}),
    ...(matchedMap?.matchKind ? { windowMatchKind: matchedMap.matchKind } : {}),
    ...(locked.source === 'fallback' ? { fallbackWindow: locked.window } : {}),
  });
  if (locked?.source === 'fallback' && typeof session?.id === 'string' && session.id.length > 0) {
    engine._loggedFallbackWindowRoutes = engine._loggedFallbackWindowRoutes ?? new Set();
    const fallbackRouteKey = `${session.id}\0${provider ?? '?'}/${model ?? '?'}`;
    if (!engine._loggedFallbackWindowRoutes.has(fallbackRouteKey)) {
      addBoundedSet(engine._loggedFallbackWindowRoutes, fallbackRouteKey, 256);
      engine.log(
        'warn',
        `context window unavailable for ${provider ?? '?'}/${model ?? '?'}; using fallbackWindow=${locked.window} (configure cordis.patch.yml windowProviderMap["provider/model"] / ["provider/*"] or windowFallback to override)`,
      );
    }
  }
  const reserved = engine._reservedCompletionTokens(agent, defaultMaxTokensOf(adapterInfo), provider, model);
  const effective = resolveTargetPolicy(engine.config, provider, model);
  if (budgetOnly) {
    const messageBudgetTokens = locked.safetyWindow - reserved;
    if (messageBudgetTokens <= 0) {
      throw Object.assign(new Error('No message budget remains after reserving completion tokens.'), {
        code: 'COMPACTION_REQUEST_BUDGET_EXCEEDED',
      });
    }
    const budgetSpec = {
      messageBudgetTokens,
      policy: effective,
      ...(windowLookupFailure ? { windowLookupFailure } : {}),
    };
    if (store && snapBefore && session && typeof session === 'object' && sameSessionSurfaceSnapshot(snapBefore, session)) {
      const prev = store.specs.get(session);
      const sameFullIdentity = Boolean(
        prev &&
        prev.llm === engine.ctx.llm &&
        prev.resolveInfoFn === engine.ctx.llm?.resolveModelInfo &&
        prev.config === engine.config &&
        prev.preferRequestHeader === preferHeaderFlag &&
        prev.provider === (provider ?? '') &&
        prev.model === (model ?? '') &&
        prev.headerProvider === headerProvider &&
        prev.headerModel === headerModel &&
        prev.headerMax === headerMax &&
        prev.snap &&
        sameSessionSurfaceSnapshot(prev.snap, session),
      );
      store.specs.set(session, {
        llm: engine.ctx.llm,
        resolveInfoFn: engine.ctx.llm?.resolveModelInfo,
        config: engine.config,
        preferRequestHeader: preferHeaderFlag,
        provider: provider ?? '',
        model: model ?? '',
        headerProvider,
        headerModel,
        headerMax,
        snap: snapBefore,
        budgetSpec,
        fullSpec: sameFullIdentity ? prev.fullSpec : null,
      });
    }
    return budgetSpec;
  }
  const fullSpec = {
    ...resolveCompactSpec(effective, locked.safetyWindow, reserved),
    windowSource: locked.source,
    lockedWindow: locked.window,
    safetyWindow: locked.safetyWindow,
    provider,
    model,
    policy: effective,
    ...(windowLookupFailure ? { windowLookupFailure } : {}),
  };
  if (store && snapBefore && session && typeof session === 'object' && sameSessionSurfaceSnapshot(snapBefore, session)) {
    store.specs.set(session, {
      llm: engine.ctx.llm,
      resolveInfoFn: engine.ctx.llm?.resolveModelInfo,
      config: engine.config,
      preferRequestHeader: preferHeaderFlag,
      provider: provider ?? '',
      model: model ?? '',
      headerProvider,
      headerModel,
      headerMax,
      snap: snapBefore,
      budgetSpec: {
        messageBudgetTokens: fullSpec.messageBudgetTokens,
        policy: effective,
        ...(windowLookupFailure ? { windowLookupFailure } : {}),
      },
      fullSpec,
    });
  }
  if (session && typeof session === 'object') {
    engine._lastSpec = engine._lastSpec ?? new WeakMap();
    engine._lastSpec.set(session, fullSpec);
  }
  return fullSpec;
}

/**
 * Resolve reserved completion tokens for `agent` without crashing when called directly
 * on `WeaveCompactionEngine.prototype` (where `engine` lacks instance fields).
 */
export function reservedCompletionTokens(
  engine,
  agent,
  defaultMaxTokens,
  targetProvider = undefined,
  targetModel = undefined,
) {
  const header = typeof agent?.session?.requestHeader === 'function' ? agent.session.requestHeader() : undefined;
  const hCfg = header?.config;
  const headerMax = hCfg?.maxTokens;
  let resolvedProvider = typeof targetProvider === 'string' && targetProvider.trim() ? targetProvider.trim() : '';
  let resolvedModel = typeof targetModel === 'string' && targetModel.trim() ? targetModel.trim() : '';
  if ((!resolvedProvider || !resolvedModel) && agent) {
    const selected = liveModelSelectionTarget(
      agent,
      typeof engine?._activeModelSelection === 'function' ? engine._activeModelSelection(agent) : undefined,
    );
    if (selected) {
      resolvedProvider = selected.provider;
      resolvedModel = selected.model;
    } else {
      const liveProvider = typeof agent?.options?.provider === 'string' ? agent.options.provider.trim() : '';
      const liveModel = typeof agent?.options?.model === 'string' ? agent.options.model.trim() : '';
      if (liveProvider && liveModel) {
        resolvedProvider = liveProvider;
        resolvedModel = liveModel;
      }
    }
  }
  const hProvider = typeof hCfg?.provider === 'string' ? hCfg.provider.trim() : '';
  const hModel = typeof hCfg?.model === 'string' ? hCfg.model.trim() : '';
  const routeMismatch =
    Boolean(resolvedProvider && resolvedModel) &&
    ((Boolean(hProvider) && hProvider !== resolvedProvider) || (Boolean(hModel) && hModel !== resolvedModel));
  const candidate = (routeMismatch ? undefined : headerMax) ?? defaultMaxTokens ?? 0;
  if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0) return candidate;
  return 0;
}

export function estimateCheckpointTokens(engine, blocks) {
  return estimateContentTokens(blocks, 'user', engine?.ctx?.tokenMeter);
}

export function isRecoverable(_engine, error) {
  if (isBiliProxyPreflightError(error) || isNonSnippableCompactionError(error)) return false;
  if (isImageOffloadRequiredError(error) || isUpstreamMultimodal400Error(error)) return true;
  const code = error?.code;
  if (error?.summaryRetryExhausted) return false;
  if (code === 'SUMMARY_ALL_FAILED') return error?.recoverable === true;
  if (code === 'SUMMARY_TIMEOUT' || code === 'NO_SUMMARY_TARGET') return false;
  if (code === 'SUMMARY_NOT_SMALLER') return false;
  if (code === 'ABORTED') return false;
  if (code === 'MAX_TOKENS' || code === 'UNSUPPORTED_CONTENT' || code === 'IMAGE_OFFLOAD_REQUIRED') return true;
  if (isOutputTokenTruncationError(error)) return true;
  if (isWindowOverflowError(error)) return true;
  return false;
}

export async function dispatchSummaryError(engine, session, sourceEventSeqs, error, signal) {
  if (typeof engine.ctx?.waterfall !== 'function') return false;
  try {
    const accepted = engine.ctx.waterfall(
      'compaction/summary-error',
      { session, sourceEventSeqs, error, ...(signal === undefined ? {} : { signal }) },
      () => false,
    );
    return typeof accepted?.then === 'function' ? await accepted : accepted;
  } catch {
    return false;
  }
}

export async function guardRequestBudget(engine, agent, signal, pressure = true) {
  const rawMeasurement = await engine._measure(agent.session);
  if (!rawMeasurement || signal?.aborted) return;
  const spec = await engine._resolveSpec(agent, rawMeasurement, signal, { budgetOnly: !pressure });
  let cap = resolveEffectiveCapacityMeasurement(engine, agent.session, rawMeasurement, agent);
  if (spec && cap.effectiveTotalTokens >= spec.messageBudgetTokens) {
    const snipped = await engine._emergencySnip(agent, spec, signal, 'budget-wall');
    if (snipped) {
      const afterSnip = await engine._measure(agent.session);
      if (afterSnip) cap = resolveEffectiveCapacityMeasurement(engine, agent.session, afterSnip, agent);
    }
    if (cap.effectiveTotalTokens >= spec.messageBudgetTokens) {
      throw engine._automaticFailure(agent.session, {
        code: 'COMPACTION_REQUEST_BUDGET_EXCEEDED',
        ...(spec.windowLookupFailure ? { windowLookupFailure: spec.windowLookupFailure } : {}),
      });
    }
  }
}

export async function guardVisibleImageBudget(engine, agent, signal, options = {}) {
  if (engine._disposed) return null;
  const session = agent?.session;
  if (!session || (engine._busy.has(session) && !options.allowWhileBusy) || signal?.aborted) {
    return null;
  }
  const policy = engine._resolvePolicy(agent);
  const plan = planVisibleImageOffload(session, {
    maxVisibleAttachmentBytes: policy.maxVisibleAttachmentBytes,
    maxVisibleImages: policy.maxVisibleImages,
    ...(options.keepHotImages === undefined ? {} : { keepHotImages: options.keepHotImages }),
    force: options.force === true,
  });
  if (!plan) return null;

  const flushSession =
    typeof engine.ctx.sessions?.flush === 'function' ? (targetSession) => engine._flushSession(targetSession) : null;
  const committed = await commitVisibleImageOffload({
    session,
    plan,
    archive: engine.archive,
    policy,
    log: (lvl, msg) => engine.log(lvl, msg),
    flushSession,
    signal,
  });
  if (!committed) return null;

  engine._invalidateSessionMemory(
    session.id,
    Array.isArray(committed.targets) && committed.targets.length > 0
      ? {
          session,
          affectedSeqs: committed.targets.map((t) => t?.seq).filter((s) => Number.isSafeInteger(s) && s >= 0),
          reason: 'image-offload',
        }
      : { force: true, reason: 'image-offload' },
  );
  engine._lastTotal.delete(session);
  engine.log(
    'info',
    `visible-image budget (${committed.mode}, reason=${committed.reason}): offloaded ${committed.offloadCount} image(s), kept ${committed.remainingCount} hot`,
  );
  return committed;
}

export async function spillTailToolOutputs(engine, agent, signal) {
  if (engine._disposed) return null;
  const session = agent?.session;
  if (!session || engine._busy.has(session) || signal?.aborted) return null;
  const policy = engine._resolvePolicy(agent);
  if (
    (policy.persistedOutputEnabled ?? DEFAULT_CONFIG.persistedOutputEnabled) === false ||
    !policy.archiveEnabled ||
    !engine.historyToolsAvailable ||
    inspectCompactionEntryState(session).openTurn === null
  ) {
    return null;
  }
  const plan = planPersistedOutput(session, {
    compactionId: nextCompactionId(),
    thresholdChars: policy.persistedOutputThresholdChars,
    explicitThreshold: Boolean(policy?.[EXPLICIT_CONFIG_KEYS]?.has('persistedOutputThresholdChars')),
    ...(engine._experimentPersistedCategoryThresholds
      ? { categoryThresholds: engine._experimentPersistedCategoryThresholds }
      : {}),
    headChars: policy.persistedOutputHeadChars,
    tailChars: policy.persistedOutputTailChars,
  });
  if (!plan) return null;
  const flushSession =
    typeof engine.ctx.sessions?.flush === 'function' ? (targetSession) => engine._flushSession(targetSession) : null;
  const committed = await commitPersistedOutput({
    session,
    plan,
    archive: engine.archive,
    log: (lvl, msg) => engine.log(lvl, msg),
    flushSession,
    signal,
  });
  if (!committed) return null;
  engine._invalidateSessionMemory(
    session.id,
    Array.isArray(committed.maskedSeqs) && committed.maskedSeqs.length > 0
      ? { session, affectedSeqs: committed.maskedSeqs, reason: 'tail-spill' }
      : { force: true, reason: 'tail-spill' },
  );
  engine.log(
    'info',
    `persisted-output spilled ${committed.maskedSeqs.length} tail tool result(s), saved ~${committed.shadowedTokenCount} tok`,
  );
  return committed;
}

export async function pruneToolResults(engine, session) {
  try {
    const pruner = typeof engine.ctx.get === 'function' ? engine.ctx.get('toolResultPruner') : undefined;
    if (pruner && typeof pruner.pruneSession === 'function') {
      await pruner.pruneSession(session);
    }
  } catch (error) {
    engine.log('warn', `tool-result pruning failed: ${error?.message ?? error}`);
  }
}

export async function reactiveRetry(engine, agent, signal) {
  const session = agent?.session;
  if (!session) return false;
  engine._restoreState(session);
  if (engine._stopped.has(engine._keyOf(session))) return false;
  if (engine._busy.has(session)) return false;
  const nodes = session.surface?.nodes ?? [];
  if (nodes.length < 3) return false;

  const measurement = await engine._measure(session);
  if (!measurement) return false;

  let spec;
  try {
    spec = await engine._resolveSpec(agent, measurement, signal);
  } catch (error) {
    if (!isAbortError(error, signal)) engine._recordFailure(agent, session, error);
    throw error;
  }
  if (!spec) return false;

  let previousEndIdx = -1;
  for (let extra = 1; extra <= engine.config.reactiveStep; extra += 1) {
    if (signal?.aborted) return false;
    engine._restoreState(session);
    if (engine._stopped.has(engine._keyOf(session))) return false;
    let retain = spec.retainTokens + extra * Math.max(1024, Math.floor(spec.retainTokens * 0.25));
    let range = null;
    for (let step = 0; step < 64; step += 1) {
      const remeasured = step === 0 ? measurement : await engine._measure(session);
      if (!remeasured) return false;
      const candidate = selectCompactableRange(session, remeasured, retain);
      if (!candidate) break;
      const endIdx = nodes.indexOf(candidate.end);
      if (previousEndIdx < 0 || (endIdx >= 0 && endIdx < previousEndIdx)) {
        range = candidate;
        break;
      }
      retain = Math.ceil(retain * 1.5) + 1024;
    }
    if (!range) {
      engine.log('warn', 'reactive recovery found no strictly smaller span; giving up instead of repeating the same request');
      return false;
    }
    try {
      const compacted = await engine.compactRegion(range.start, range.end, agent, signal);
      if (!compacted) {
        engine.log('info', `reactive compaction skipped with retainTokens=${retain}`);
        return false;
      }
      engine.log('info', `reactive compaction succeeded with retainTokens=${retain}`);
      return true;
    } catch (error) {
      if (signal?.aborted) return false;
      const endIdx = nodes.indexOf(range.end);
      if (endIdx >= 0) previousEndIdx = endIdx;
      engine.log('warn', `reactive attempt ${extra} failed: ${error?.message ?? error}`);
    }
  }
  return false;
}

export function restoreClaimedInput(_engine, agent, messages) {
  if (!Array.isArray(messages) || !messages.length) return;
  if (typeof agent.inbox?.prepend !== 'function') {
    throw new Error('Compaction stopped; host inbox cannot restore claimed input.');
  }
  for (const message of [...messages].reverse()) {
    if ([...(agent.inbox.nextStep ?? []), ...(agent.inbox.nextTurn ?? [])].some((m) => m.id === message.id)) continue;
    agent.inbox.prepend('next-step', message);
  }
}
