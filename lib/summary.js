import {summaryRetryPolicy,retryableSummaryError as baseRetryableSummaryError,isExplicitHttp4xxError,waitForSummaryRetry,CONTENT_RETRY_CODES as BASE_CONTENT_RETRY_CODES} from './summary-retry.js';
import { isBiliProxyPreflightError, isWindowOverflowError } from './bili-conflict.js';
import { isImageOffloadRequiredError, isUpstreamMultimodal400Error } from './image-budget.js';
const CONTENT_RETRY_CODES=new Set([...BASE_CONTENT_RETRY_CODES,'SUMMARY_FOREIGN_BILI_FORMAT']);
const GENERATION_RETRY_CODES=new Set([
  ...CONTENT_RETRY_CODES,
  'SUMMARY_NOT_SMALLER',
  'SUMMARY_STRUCTURE_INVALID',
  'SUMMARY_INVALID',
  'CONSTRAINT_LOST',
  'CONSTRAINT_POLARITY_LOST',
  'PROGRESS_FACT_CONFLICT',
  'RETIRED_MEMORY_REINTRODUCED',
  'AUDIT_UNAVAILABLE',
]);
const retryableSummaryError=error=>!isBiliProxyPreflightError(error)&&(error?.code==='SUMMARY_FOREIGN_BILI_FORMAT'||baseRetryableSummaryError(error));
function isUnavailableIndependentTarget(error) {
  const seen = new Set();
  for (let e = error; e && seen.size < 5 && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (e.name === 'AbortError' || e.code === 'ABORTED' || e.code === 'cancelled') return false;
    if ([401, 403, 404].includes(Number(e.status ?? e.statusCode ?? e.response?.status ?? e.failure?.status))) return true;
  }
  return false;
}
import {beginDiagnosticAttempt,finishDiagnosticAttempt,noteDiagnosticAuditFallback,trackAuditDiagnostic} from './failure-diagnostics.js';
import { diagnoseHeuristicFallbackVerdict, MAX_AUDIT_FALLBACK_CONFLICTS } from './audit-fallback.js';
import { combineSignals } from './abort.js';
import { buildFittedSummaryRequest, assertSummaryCapacity, deriveRequestCapacityForMaxTokens, observeSummaryOverflow, targetSummaryTokenLimit } from './summary-budget.js';
import { REASONING_EFFORT_LADDER } from './config.js';
import { traceStagePoint } from './stage-trace.js';
// L3 + L4：摘要调用。
//
// 抄的是 bili 的 `compress.externalSummary` 思路——摘要可以走另一个模型，
// 而且**失败要能降级**，不能因为摘要模型挂了就整个压缩失败。
//
// 与官方 `summarizeWithLlm` 的关键差异：
//   1. 目标是「按优先级排的链」，逐个尝试，第一个成功就用（bili 的做法）。
//   2. 每次尝试有独立超时（官方是整条链路共用一个 signal）。
//   3. 失败原因分类记录，便于用户看清"为什么这次没压成"。
//   4. 摘要指令作为**最后一条 user 消息**追加，前面的对话前缀保持原样，
//      这样 provider 的 KV cache 还能复用（这点官方做对了，照抄）。

import { SummaryAssembler, summaryText } from './meter.js';
import { SummaryProgress } from './summary-progress.js';
import { buildCompactionInstruction, detectLanguage } from './prompt.js';
import { compileCheckpointSlots, unwrapJsonSectionMap } from './validate.js';

export { REASONING_EFFORT_LADDER };

const COMPACTION_PURPOSE = 'compaction';
const DEFAULT_PROGRESS_THROTTLE_MS = 500;

/**
 * 从会话的持久路由里拿 provider/model，用于「摘要跟着主对话走」。
 * @param {object} agent
 */
export function latestDurableTarget(agent) {
  const header = typeof agent?.session?.requestHeader === 'function' ? agent.session.requestHeader() : undefined;
  const config = header?.config;
  if (config && typeof config === 'object') {
    const provider = typeof config.provider === 'string' ? config.provider : undefined;
    const model = typeof config.model === 'string' ? config.model : undefined;
    if (provider && model) {
      return {
        provider,
        model,
        reasoningEffort: config.reasoningEffort,
        temperature: config.temperature,
        stop: config.stop,
      };
    }
  }
  return undefined;
}

/**
 * agent 自己声明的目标。
 * @param {object} agent
 */
export function agentTarget(agent) {
  const options = agent?.options;
  if (!options || typeof options !== 'object') return undefined;
  const provider = typeof options.provider === 'string' ? options.provider : undefined;
  const model = typeof options.model === 'string' ? options.model : undefined;
  if (!provider || !model) return undefined;
  return { provider, model, reasoningEffort: options.reasoningEffort, temperature: options.temperature, stop: options.stop };
}

/**
 * Read the agent's live selected model (`modelSelection` from `agent/pre-step` or
 * `agent.model.current()` per DSH `0.2.2-rc.1`).
 * @param {object} agent
 * @param {object} [modelSelection]
 */
export function liveModelSelectionTarget(agent, modelSelection = undefined) {
  const pick = (raw) => {
    if (!raw || typeof raw !== 'object') return undefined;
    const provider = typeof raw.provider === 'string' ? raw.provider.trim() : '';
    const model = typeof raw.model === 'string' ? raw.model.trim() : '';
    if (!provider || !model) return undefined;
    const effort =
      typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()
        ? raw.reasoningEffort.trim()
        : undefined;
    return {
      provider,
      model,
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
    };
  };
  const fromStep = pick(modelSelection);
  if (fromStep) return fromStep;
  try {
    const current = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined;
    return pick(current);
  } catch {
    return undefined;
  }
}

/**
 * 组装按优先级排的摘要目标链。
 *
 * @param {object} args
 * @param {{summarizationProvider: string|null, summarizationModel: string|null}} args.config
 * @param {object} args.agent
 * @param {object} [args.modelSelection]
 * @returns {{targets: {provider:string, model:string, reasoningEffort?:any, temperature?:any, stop?:any}[], source: string}}
 */
export function resolveSummaryTargets({ config, agent, modelSelection = undefined }) {
  const targets = [];
  const seen = new Set();
  const selected = liveModelSelectionTarget(agent, modelSelection);
  const durable = latestDurableTarget(agent);
  const declared = agentTarget(agent);
  const push = (target, source) => {
    if (!target) return false;
    const key = `${target.provider}/${target.model}`;
    if (seen.has(key)) return false;
    seen.add(key);
    targets.push({ ...target, source });
    return true;
  };

  if (config.summarizationProvider && config.summarizationModel) {
    const configured = { provider: config.summarizationProvider, model: config.summarizationModel };
    // The configured route has priority, but must retain the active controls
    // when it names that exact route. Deduplication must not erase MAX.
    push(
      {
        ...configured,
        ...reusableControls(configured, declared),
        ...reusableControls(configured, durable),
        ...reusableControls(configured, selected),
      },
      'config',
    );
  }
  // DSH 0.2.2-rc.1 route priority: live model selection (`modelSelection` /
  // `agent.model.current()`) -> durable session `requestHeader()` -> initial `agent.options`.
  if (selected) {
    const targetWithControls = {
      ...selected,
      ...reusableControls(selected, durable),
      ...reusableControls(selected, selected),
    };
    if (selected.reasoningEffort === undefined) delete targetWithControls.reasoningEffort;
    push(targetWithControls, 'model');
  }
  push(durable, 'session');
  push(declared ? { ...declared, ...reusableControls(declared, durable) } : undefined, 'agent');

  return { targets, source: targets[0]?.source ?? 'none' };
}

const LOW_OR_LOWER_EFFORTS = new Set(['low', 'minimal', 'none']);
const DIRECT_REASONING_EFFORTS = new Set(['low', 'minimal', 'medium', 'high', 'xhigh', 'max']);
const UNSUPPORTED_REASONING_EFFORT_RE =
  /UNSUPPORTED_REASONING_EFFORT|does not support reasoning effort|unsupported[_ -]?reasoning[_ -]?effort|invalid[_ -]?reasoning[_ -]?effort/i;
const OUTPUT_TOKEN_TRUNCATION_TEXT_RE = /max[-_ ]?(?:output[-_ ]?)?tokens?|\blength\b|output.*limit|token.*cap/i;
const NON_TRUNCATION_INCOMPLETE_RE = /\b(?:content[-_ ]?filter|safety|refusal|policy|moderation|recitation|blocked|prohibited|guardrail)\b/i;
const EXPLICIT_HTTP_4XX_RE =
  /\bhttp[ /:]*4\d\d\b|\b4(?:00|01|03|04|05|13|22)\s+(?:bad request|unauthorized|forbidden|not found|unprocessable)/i;

/**
 * Detect whether an error (or its cause/failure chain) represents an output token
 * cap truncation (`MAX_TOKENS`, or `INCOMPLETE` whose detail explicitly points to
 * max tokens / length / output token cap rather than safety/content-filter/4xx).
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isOutputTokenTruncationError(error) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return false;
  const seen = new Set();
  const queue = [error];
  const textParts = [];
  let hasMaxTokensCode = false;
  let hasIncompleteCode = false;

  const pushText = (v) => {
    if (typeof v === 'string' && v.trim()) textParts.push(v);
  };

  while (queue.length > 0 && seen.size < 8) {
    const node = queue.shift();
    if (!node) continue;
    if (typeof node === 'string') {
      pushText(node);
      continue;
    }
    if ((typeof node !== 'object' && typeof node !== 'function') || seen.has(node)) continue;
    seen.add(node);

    const status = Number(node.status ?? node.statusCode ?? node.response?.status ?? node.failure?.status);
    if (Number.isFinite(status) && status >= 400 && status < 500) return false;

    const code = typeof node.code === 'string' ? node.code.trim().toUpperCase() : '';
    if (code === 'MAX_TOKENS') hasMaxTokensCode = true;
    if (code === 'INCOMPLETE') hasIncompleteCode = true;
    if (code && NON_TRUNCATION_INCOMPLETE_RE.test(code)) return false;

    pushText(node.message);
    pushText(node.reason);
    pushText(node.reason?.reason);
    pushText(node.reason?.kind);
    pushText(node.reason?.message);
    pushText(node.finishReason);
    pushText(node.incompleteReason);
    pushText(node.incomplete_details?.reason);
    pushText(node.detail);

    if (node.cause !== undefined) queue.push(node.cause);
    if (node.failure !== undefined) queue.push(node.failure);
  }

  for (const part of textParts) {
    if (NON_TRUNCATION_INCOMPLETE_RE.test(part)) return false;
    if (EXPLICIT_HTTP_4XX_RE.test(part)) return false;
  }

  if (hasMaxTokensCode) return true;
  if (hasIncompleteCode) {
    return textParts.some((part) => OUTPUT_TOKEN_TRUNCATION_TEXT_RE.test(part));
  }
  return false;
}

function modelMaxOutputTokensOf(info) {
  if (!info || typeof info !== 'object') return undefined;
  const candidates = [
    info.maxOutputTokens,
    info.context?.maxOutputTokens,
    info.model?.maxOutputTokens,
    info.max_output_tokens,
    info.maxCompletionTokens,
    info.max_completion_tokens,
    info.limits?.maxOutputTokens,
    info.limits?.output,
  ];
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return Math.floor(value);
    }
  }
  return undefined;
}

function computeTruncationRetryMutation(error, attemptState, fallbackMaxTokens) {
  if (!isOutputTokenTruncationError(error)) return null;
  if (error?.emptyOutputTruncation !== true) return null;
  const prevEffortRaw =
    typeof error?.effectiveReasoningEffort === 'string' ? error.effectiveReasoningEffort.trim().toLowerCase() : '';
  const thinkingStarved = prevEffortRaw.length > 0 || error?.observedReasoning === true;
  if (!thinkingStarved) return null;

  const baseMaxTokens =
    Number.isInteger(error?.attemptedMaxTokens) && error.attemptedMaxTokens > 0
      ? error.attemptedMaxTokens
      : Number.isInteger(attemptState?.maxTokensOverride) && attemptState.maxTokensOverride > 0
        ? attemptState.maxTokensOverride
        : Number.isInteger(fallbackMaxTokens) && fallbackMaxTokens > 0
          ? fallbackMaxTokens
          : 8192;

  const modelCap =
    Number.isInteger(error?.modelMaxOutputTokens) && error.modelMaxOutputTokens > 0
      ? error.modelMaxOutputTokens
      : Number.isInteger(attemptState?.modelMaxOutputTokens) && attemptState.modelMaxOutputTokens > 0
        ? attemptState.modelMaxOutputTokens
        : null;

  const supported = Array.isArray(error?.supportedEfforts)
    ? error.supportedEfforts
    : Array.isArray(attemptState?.supportedEfforts)
      ? attemptState.supportedEfforts
      : null;

  const rawEscalated = Math.min(32768, Math.max(baseMaxTokens * 2, 16384));
  const capped = modelCap !== null ? Math.min(rawEscalated, modelCap) : rawEscalated;
  const nextMaxTokens = capped > baseMaxTokens ? capped : baseMaxTokens;

  const supportsNone = !supported || supported.includes('none');
  const alreadyTriedNone = attemptState?.triedExplicitNone === true || prevEffortRaw === 'none';

  let nextEffort;
  let effortChanged = false;
  if (prevEffortRaw && prevEffortRaw !== 'none') {
    nextEffort = supportsNone && !alreadyTriedNone ? 'none' : undefined;
    effortChanged = true;
  } else if (prevEffortRaw === 'none') {
    nextEffort = undefined;
    effortChanged = true;
  } else if (supportsNone && !alreadyTriedNone) {
    nextEffort = 'none';
    effortChanged = true;
  } else {
    nextEffort = undefined;
  }

  if (!effortChanged && nextMaxTokens <= baseMaxTokens) {
    return null;
  }

  return {
    nextEffort,
    nextMaxTokens,
    nextTriedExplicitNone: nextEffort === 'none' || alreadyTriedNone,
    modelMaxOutputTokens: modelCap,
    supportedEfforts: supported,
  };
}

const rejectedEffortByLlmWeak = new WeakMap();
const rejectedEffortByLlmMap = new Map();
const MAX_CACHED_EFFORT_ROUTES = 128;
const REASONING_RESCUE_CACHE_TTL_MS = 60 * 60 * 1000;
const TOOL_ISOLATION_CACHE_TTL_MS = 30 * 60 * 1000;
const reasoningRouteHintWeak = new WeakMap();
const reasoningRouteHintMap = new Map();
const toolIsolationRouteWeak = new WeakMap();
const toolIsolationRouteMap = new Map();

function boundedLlmRouteMap(weakStore, mapStore, llm) {
  const isObj = llm !== null && (typeof llm === 'object' || typeof llm === 'function');
  const store = isObj ? weakStore : mapStore;
  if (!isObj && !store.has(llm) && store.size >= MAX_CACHED_EFFORT_ROUTES) {
    store.delete(store.keys().next().value);
  }
  let routes = store.get(llm);
  if (!routes) {
    routes = new Map();
    store.set(llm, routes);
  }
  return routes;
}

function rejectedEffortRoutesFor(llm) {
  return boundedLlmRouteMap(rejectedEffortByLlmWeak, rejectedEffortByLlmMap, llm);
}

export function getReasoningRouteHint(llm, routeKey, now = Date.now()) {
  if (!llm || !routeKey) return null;
  const routes = boundedLlmRouteMap(reasoningRouteHintWeak, reasoningRouteHintMap, llm);
  const entry = routes.get(routeKey);
  if (!entry) return null;
  if (now - entry.updatedAt > REASONING_RESCUE_CACHE_TTL_MS) {
    routes.delete(routeKey);
    return null;
  }
  routes.delete(routeKey);
  routes.set(routeKey, entry);
  return entry;
}

export function rememberReasoningRouteHint(llm, routeKey, patch = {}, now = Date.now()) {
  if (!llm || !routeKey || !patch || typeof patch !== 'object') return;
  const routes = boundedLlmRouteMap(reasoningRouteHintWeak, reasoningRouteHintMap, llm);
  const prev = getReasoningRouteHint(llm, routeKey, now) ?? {};
  const next = {
    ...(prev.preferEffortNone || patch.preferEffortNone ? { preferEffortNone: true } : {}),
    ...(Number.isInteger(patch.minMaxTokens) && patch.minMaxTokens > 0
      ? { minMaxTokens: Math.max(prev.minMaxTokens ?? 0, patch.minMaxTokens) }
      : Number.isInteger(prev.minMaxTokens) && prev.minMaxTokens > 0
        ? { minMaxTokens: prev.minMaxTokens }
        : {}),
    updatedAt: now,
  };
  if (!next.preferEffortNone && !next.minMaxTokens) return;
  if (!routes.has(routeKey) && routes.size >= MAX_CACHED_EFFORT_ROUTES) {
    routes.delete(routes.keys().next().value);
  } else {
    routes.delete(routeKey);
  }
  routes.set(routeKey, next);
}

export function hasToolIsolationRoute(llm, routeKey, now = Date.now()) {
  if (!llm || !routeKey) return false;
  const routes = boundedLlmRouteMap(toolIsolationRouteWeak, toolIsolationRouteMap, llm);
  const entry = routes.get(routeKey);
  if (!entry) return false;
  if (now - entry.at > TOOL_ISOLATION_CACHE_TTL_MS) {
    routes.delete(routeKey);
    return false;
  }
  routes.delete(routeKey);
  routes.set(routeKey, entry);
  return true;
}

export function rememberToolIsolationRoute(llm, routeKey, now = Date.now()) {
  if (!llm || !routeKey) return;
  const routes = boundedLlmRouteMap(toolIsolationRouteWeak, toolIsolationRouteMap, llm);
  if (!routes.has(routeKey) && routes.size >= MAX_CACHED_EFFORT_ROUTES) {
    routes.delete(routes.keys().next().value);
  } else {
    routes.delete(routeKey);
  }
  routes.set(routeKey, { at: now });
}

export function isReasoningExhaustedError(error) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return false;
  if (isExplicitHttp4xxError(error)) return false;
  const seen = new Set();
  for (let node = error, depth = 0; node && depth <= 6 && !seen.has(node); node = node.cause, depth += 1) {
    if (typeof node !== 'object' && typeof node !== 'function') break;
    seen.add(node);
    const code = typeof node.code === 'string' ? node.code.trim().toUpperCase() : '';
    if (code === 'ABORTED' || code === 'CANCELLED' || code === 'SUMMARY_TOOL_CALL') return false;
    if (node.reasoningExhausted === true) return true;
    const textChars = Number.isFinite(node.textChars) ? node.textChars : null;
    const rChars = Number.isFinite(node.reasoningChars) ? node.reasoningChars : 0;
    const rTokens = Number.isFinite(node.reasoningTokens) ? node.reasoningTokens : 0;
    if (textChars === 0 && (rChars >= 4000 || rTokens >= 1024)) return true;
  }
  return false;
}

function getRejectedEfforts(llm, routeKey) {
  if (!llm || !routeKey) return null;
  return rejectedEffortRoutesFor(llm).get(routeKey) ?? null;
}

function rememberRejectedEffort(llm, routeKey, effort) {
  if (!llm || !routeKey || typeof effort !== 'string') return;
  const normalized = effort.trim().toLowerCase();
  if (!normalized) return;
  const routes = rejectedEffortRoutesFor(llm);
  let set = routes.get(routeKey);
  if (!set) {
    if (routes.size >= MAX_CACHED_EFFORT_ROUTES) {
      routes.delete(routes.keys().next().value);
    }
    set = new Set();
    routes.set(routeKey, set);
  } else {
    routes.delete(routeKey);
    routes.set(routeKey, set);
  }
  set.add(normalized);
}

/**
 * Detect whether an error (or anything in its `.cause` chain, depth <= 6)
 * signals that the provider/model rejected the requested `reasoningEffort`.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isUnsupportedReasoningEffortError(error) {
  const seen = new Set();
  let current = error;
  for (let depth = 0; current && depth <= 6 && !seen.has(current); depth += 1) {
    if (typeof current === 'object' || typeof current === 'function') {
      seen.add(current);
      if (current.code === 'UNSUPPORTED_REASONING_EFFORT') return true;
      if (typeof current.message === 'string' && UNSUPPORTED_REASONING_EFFORT_RE.test(current.message)) {
        return true;
      }
      current = current.cause;
    } else if (typeof current === 'string') {
      return UNSUPPORTED_REASONING_EFFORT_RE.test(current);
    } else {
      break;
    }
  }
  return false;
}

/**
 * Build the strict downward `reasoningEffort` fallback sequence after `requestedEffort`,
 * always ending with `undefined` (omit the parameter).
 *
 * @param {unknown} requestedEffort
 * @param {{ supportedEfforts?: readonly unknown[] }} [options]
 * @returns {(string|undefined)[]}
 */
export function buildReasoningEffortFallbackChain(requestedEffort, { supportedEfforts } = {}) {
  let rawChain;
  if (typeof requestedEffort === 'string' && requestedEffort.trim().length > 0) {
    const normalized = requestedEffort.trim().toLowerCase();
    const idx = REASONING_EFFORT_LADDER.indexOf(normalized);
    rawChain = idx >= 0 ? [...REASONING_EFFORT_LADDER.slice(idx + 1), undefined] : ['low', 'minimal', 'none', undefined];
  } else {
    rawChain = [undefined];
  }

  if (Array.isArray(supportedEfforts)) {
    if (supportedEfforts.length === 0) return [undefined];
    const allowed = new Set(
      supportedEfforts
        .map((entry) =>
          typeof entry === 'string'
            ? entry.trim().toLowerCase()
            : typeof entry?.id === 'string'
              ? entry.id.trim().toLowerCase()
              : '',
        )
        .filter(Boolean),
    );
    if (allowed.size === 0) return [undefined];
    const filtered = [];
    const seen = new Set();
    for (const candidate of rawChain) {
      if (candidate === undefined) continue;
      if (allowed.has(candidate) && !seen.has(candidate)) {
        seen.add(candidate);
        filtered.push(candidate);
      }
    }
    filtered.push(undefined);
    return filtered;
  }

  return rawChain;
}

/**
 * Compute the next lower `reasoningEffort` after `EMPTY_SUMMARY` exhaustion on thinking models.
 */
export function applyEmptySummaryEffortDowngrade(currentEffort, downgrades, { supportedEfforts } = {}) {
  const count = Number.isInteger(downgrades) && downgrades > 0 ? downgrades : 0;
  if (count === 0) return currentEffort;

  const allowed = Array.isArray(supportedEfforts)
    ? new Set(
        supportedEfforts
          .map((entry) =>
            typeof entry === 'string'
              ? entry.trim().toLowerCase()
              : typeof entry?.id === 'string'
                ? entry.id.trim().toLowerCase()
                : '',
          )
          .filter(Boolean),
      )
    : null;

  if (typeof currentEffort !== 'string' || !currentEffort.trim()) {
    return allowed?.has('none') ? 'none' : undefined;
  }

  const normalized = currentEffort.trim().toLowerCase();
  let steps;
  if (normalized === 'low') {
    steps = ['minimal', 'none', undefined];
  } else if (normalized === 'minimal') {
    steps = ['none', undefined];
  } else if (normalized === 'none') {
    steps = [undefined];
  } else {
    // High-tier efforts (max/xhigh/high/medium) jump straight to 'low' so one retry is not wasted mid-tier.
    steps = ['low', 'minimal', 'none', undefined];
  }

  if (allowed) {
    steps = [...steps.filter((step) => step !== undefined && allowed.has(step)), undefined];
  }
  return steps[Math.min(count - 1, steps.length - 1)];
}

/**
 * Return `true` when `target` routes to an Anthropic / Claude endpoint whose prompt
 * cache is keyed on `reasoningEffort` (so changing effort busts same-route cache).
 *
 * @param {unknown} target
 * @returns {boolean}
 */
export function isAnthropicReasoningRoute(target) {
  if (!target || typeof target !== 'object') return false;
  const provider = typeof target.provider === 'string' ? target.provider.trim().toLowerCase() : '';
  const model = typeof target.model === 'string' ? target.model.trim().toLowerCase() : '';
  return (
    /(?:^|[^a-z])anthropic(?:$|[^a-z])|claude/.test(provider) ||
    /(?:^|[^a-z])claude(?:$|[^a-z])|anthropic/.test(model)
  );
}

/**
 * Resolve the effective `reasoningEffort` for a same-route summary request.
 * Default `'auto'` inherits effort on same-route Anthropic/Claude routes (preserving
 * effort-keyed prompt caches), caps higher efforts to `'low'` on other routes, and
 * never turns reasoning ON when the main session has reasoning OFF (`undefined`/`null`).
 *
 * @param {unknown} effort
 * @param {'auto'|'low'|'none'|'inherit'|'minimal'|'medium'|'high'|'xhigh'|'max'} [policy='auto']
 * @param {{ provider?: string, model?: string }} [target]
 */
export function resolveReasoningEffort(effort, policy = 'auto', target = undefined) {
  if (policy === 'none') return undefined;
  if (policy === 'inherit') return effort === null ? undefined : effort;
  if (policy === 'auto') {
    if (effort === undefined || effort === null) return undefined;
    if (isAnthropicReasoningRoute(target)) return effort;
    if (typeof effort === 'string' && LOW_OR_LOWER_EFFORTS.has(effort.trim().toLowerCase())) {
      return effort;
    }
    return 'low';
  }
  if (policy === 'low') {
    if (typeof effort === 'string' && LOW_OR_LOWER_EFFORTS.has(effort.trim().toLowerCase())) {
      return effort;
    }
    return 'low';
  }
  if (DIRECT_REASONING_EFFORTS.has(policy)) return policy;
  if (effort === undefined || effort === null) return undefined;
  if (typeof effort === 'string' && LOW_OR_LOWER_EFFORTS.has(effort.trim().toLowerCase())) {
    return effort;
  }
  return 'low';
}

/**
 * 只在同一个 provider/model 上复用采样参数——跨路由复用会话 reasoningEffort 会把
 * 一个不支持的档位塞给另一个模型，直接 400；直接指定的档位（如 `'low'`/`'medium'`）
 * 或主会话启用思考时的 `'auto'`（收敛为 `'low'`）会跨路由下发，若目标模型不支持则由
 * `summarizeWithTarget` 自动降级并按路由缓存。
 */
function reusableControls(target, primary, reasoningEffortPolicy) {
  const sameRoute = Boolean(primary && target.provider === primary.provider && target.model === primary.model);
  if (!sameRoute) {
    if (reasoningEffortPolicy === 'auto') {
      const pEff = typeof primary?.reasoningEffort === 'string' ? primary.reasoningEffort.trim().toLowerCase() : '';
      if (!pEff || pEff === 'none') return {};
      return {
        reasoningEffort: LOW_OR_LOWER_EFFORTS.has(pEff) ? primary.reasoningEffort : 'low',
      };
    }
    return DIRECT_REASONING_EFFORTS.has(reasoningEffortPolicy)
      ? { reasoningEffort: reasoningEffortPolicy }
      : {};
  }
  const out = {};
  if (reasoningEffortPolicy === undefined) {
    if (primary.reasoningEffort !== undefined) out.reasoningEffort = primary.reasoningEffort;
  } else {
    const effort = resolveReasoningEffort(primary.reasoningEffort, reasoningEffortPolicy, target);
    if (effort !== undefined) out.reasoningEffort = effort;
  }
  if (primary.temperature !== undefined) out.temperature = primary.temperature;
  if (primary.stop !== undefined) out.stop = primary.stop;
  return out;
}

/**
 * 调一次摘要。
 *
 * @param {object} args
 * @param {object} args.ctx
 * @param {object} args.agent
 * @param {{messages: readonly any[], tools?: readonly any[]}} args.input
 * @param {{provider:string, model:string}} args.target
 * @param {{maxTokens:number, timeoutMs:number, language:'auto'|'zh'|'en', previousSummary?:string|null, primary?:any}} args.options
 * @param {AbortSignal} args.signal
 * @returns {Promise<{summary: readonly any[], rawText: string, provider: string, model: string, maxTokens: number, language: 'zh'|'en', usage: any}>}
 */
export async function summarizeWithTarget(args) {
  const { ctx, agent, input, target, options, signal } = args;
  const routeKey = target?.provider && target?.model ? `${target.provider}/${target.model}` : null;
  const routeReasoningHint = getReasoningRouteHint(ctx?.llm, routeKey);

  let effectiveMaxTokens =
    Number.isInteger(options?.maxTokensOverride) && options.maxTokensOverride > 0
      ? options.maxTokensOverride
      : options.maxTokens;
  if (
    !Number.isInteger(options?.maxTokensOverride) &&
    Number.isInteger(routeReasoningHint?.minMaxTokens) &&
    routeReasoningHint.minMaxTokens > effectiveMaxTokens
  ) {
    const preCap =
      Number.isInteger(options?.modelMaxOutputTokens) && options.modelMaxOutputTokens > 0
        ? Math.min(32768, options.modelMaxOutputTokens)
        : 32768;
    effectiveMaxTokens = Math.max(effectiveMaxTokens, Math.min(preCap, routeReasoningHint.minMaxTokens));
  }

  let effectiveCapacity = deriveRequestCapacityForMaxTokens(options.capacity, target, effectiveMaxTokens);
  let request = buildFittedSummaryRequest(input, options, effectiveCapacity, target);
  if (
    !Number.isInteger(options?.maxTokensOverride) &&
    effectiveMaxTokens > options.maxTokens &&
    Number.isFinite(request.inputTokens) &&
    request.inputTokens > targetSummaryTokenLimit(effectiveCapacity, target)
  ) {
    effectiveMaxTokens = options.maxTokens;
    effectiveCapacity = options.capacity;
    request = buildFittedSummaryRequest(input, options, effectiveCapacity, target);
  }
  assertSummaryCapacity(request, effectiveCapacity, target);
  const { messages, language } = request;

  const hasReasoningEffortOverride = options?.hasReasoningEffortOverride === true;
  const reasoningEffortPolicy = options?.reasoningEffortPolicy ?? options?.summaryReasoningEffort;
  const llmOptions = {
    provider: target.provider,
    model: target.model,
    messages,
    maxTokens: effectiveMaxTokens,
    purpose: COMPACTION_PURPOSE,
    ...(typeof agent?.session?.id === 'string' ? { sessionId: agent.session.id } : {}),
    ...reusableControls(target, options.primary, reasoningEffortPolicy),
    ...(!options.isolatedTranscript && typeof agent?.session?.toolHistory === 'function' ? { toolHistory: agent.session.toolHistory() } : {}),
    ...(!options.isolatedTranscript && Array.isArray(input.tools) && input.tools.length > 0 ? { tools: [...input.tools] } : {}),
  };
  if (hasReasoningEffortOverride) {
    if (options.reasoningEffortOverride === undefined) delete llmOptions.reasoningEffort;
    else llmOptions.reasoningEffort = options.reasoningEffortOverride;
  }

  const emptySummaryDowngrades =
    Number.isInteger(options?.emptySummaryDowngrades) && options.emptySummaryDowngrades > 0
      ? options.emptySummaryDowngrades
      : 0;

  let resolvedModelMaxOutputTokens =
    Number.isInteger(options?.modelMaxOutputTokens) && options.modelMaxOutputTokens > 0
      ? options.modelMaxOutputTokens
      : undefined;
  let resolvedSupportedEfforts = Array.isArray(options?.supportedEfforts) ? options.supportedEfforts : undefined;

  const resolveCandidateEfforts = async (abortSignal, racePromise) => {
    let supportedEfforts = resolvedSupportedEfforts;
    let explicitlyLacksReasoning = false;
    if ((llmOptions.reasoningEffort !== undefined || emptySummaryDowngrades > 0 || routeReasoningHint?.preferEffortNone) && typeof ctx?.llm?.resolveModelInfo === 'function') {
      abortSignal?.throwIfAborted?.();
      let info;
      try {
        info = await Promise.race([
          Promise.resolve(ctx.llm.resolveModelInfo(target.provider, target.model, abortSignal)),
          racePromise,
        ]);
      } catch (error) {
        if (error?.code === 'SUMMARY_TIMEOUT' || abortSignal?.aborted || signal?.aborted) {
          throw error;
        }
      }
      abortSignal?.throwIfAborted?.();
      if (info && typeof info === 'object') {
        resolvedModelMaxOutputTokens = modelMaxOutputTokensOf(info) ?? resolvedModelMaxOutputTokens;
        if (
          resolvedModelMaxOutputTokens &&
          effectiveMaxTokens > resolvedModelMaxOutputTokens &&
          (Number.isInteger(options?.maxTokensOverride) || routeReasoningHint?.minMaxTokens)
        ) {
          effectiveMaxTokens = Math.max(options.maxTokens ?? 0, Math.min(effectiveMaxTokens, resolvedModelMaxOutputTokens));
          llmOptions.maxTokens = effectiveMaxTokens;
        }
        explicitlyLacksReasoning =
          (Object.hasOwn(info, 'reasoning') && (info.reasoning == null || info.reasoning === false)) ||
          (typeof info.id === 'string' &&
            info.id.length > 0 &&
            typeof info.provider === 'string' &&
            info.provider.length > 0 &&
            info.reasoning === undefined);
        if (explicitlyLacksReasoning) {
          delete llmOptions.reasoningEffort;
        } else if (Array.isArray(info?.reasoning?.efforts)) {
          supportedEfforts = info.reasoning.efforts
            .map((entry) =>
              typeof entry === 'string'
                ? entry.trim().toLowerCase()
                : typeof entry?.id === 'string'
                  ? entry.id.trim().toLowerCase()
                  : '',
            )
            .filter(Boolean);
          resolvedSupportedEfforts = supportedEfforts;
          if (llmOptions.reasoningEffort !== undefined) {
            const normalizedCurrent =
              typeof llmOptions.reasoningEffort === 'string'
                ? llmOptions.reasoningEffort.trim().toLowerCase()
                : '';
            if (!normalizedCurrent || !supportedEfforts.includes(normalizedCurrent)) {
              const next = buildReasoningEffortFallbackChain(llmOptions.reasoningEffort, { supportedEfforts })[0];
              if (next === undefined) delete llmOptions.reasoningEffort;
              else llmOptions.reasoningEffort = next;
            }
          }
        }
      }
    }

    const rejectedEfforts = getRejectedEfforts(ctx?.llm, routeKey);
    if (!hasReasoningEffortOverride && routeReasoningHint?.preferEffortNone && emptySummaryDowngrades === 0 && !explicitlyLacksReasoning) {
      const supportsNone = (!supportedEfforts || supportedEfforts.includes('none')) && !rejectedEfforts?.has('none');
      if (supportsNone) llmOptions.reasoningEffort = 'none';
      else delete llmOptions.reasoningEffort;
    }

    if (!hasReasoningEffortOverride && emptySummaryDowngrades > 0 && !explicitlyLacksReasoning) {
      const downgraded = applyEmptySummaryEffortDowngrade(llmOptions.reasoningEffort, emptySummaryDowngrades, {
        ...(supportedEfforts ? { supportedEfforts } : {}),
      });
      if (downgraded === undefined) delete llmOptions.reasoningEffort;
      else llmOptions.reasoningEffort = downgraded;
    }

    if (llmOptions.reasoningEffort === undefined) {
      return [undefined];
    }
    const initial = llmOptions.reasoningEffort;
    const rawCandidates = [
      initial,
      ...buildReasoningEffortFallbackChain(initial, supportedEfforts ? { supportedEfforts } : undefined),
    ];
    const deduped = [];
    const seen = new Set();
    for (const candidate of rawCandidates) {
      if (candidate === undefined) continue;
      const normalized = typeof candidate === 'string' ? candidate.trim().toLowerCase() : candidate;
      if (rejectedEfforts && rejectedEfforts.has(normalized)) continue;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        deduped.push(candidate);
      }
    }
    deduped.push(undefined);
    return deduped;
  };

  const timeoutMs = Math.max(5000, options.timeoutMs);
  const stallTimeoutMs =
    Number.isFinite(options?.stallTimeoutMs) && options.stallTimeoutMs > 0
      ? Math.max(100, Math.floor(options.stallTimeoutMs))
      : null;
  let assembler = new SummaryAssembler();
  let progress = new SummaryProgress();
  let currentStepEffort = llmOptions.reasoningEffort;
  const onProgress = typeof options?.onProgress === 'function' ? options.onProgress : null;
  const progressThrottleMs =
    Number.isFinite(options?.progressThrottleMs) && options.progressThrottleMs >= 0
      ? Math.min(options.progressThrottleMs, DEFAULT_PROGRESS_THROTTLE_MS)
      : DEFAULT_PROGRESS_THROTTLE_MS;
  const modelLabel = target?.provider && target?.model ? `${target.provider}/${target.model}` : String(target?.model ?? '');
  const attemptNumber = Number.isSafeInteger(options?.attempt) && options.attempt > 0 ? options.attempt : 1;
  const maxAttemptsNumber =
    Number.isSafeInteger(options?.maxAttempts) && options.maxAttempts > 0 ? options.maxAttempts : attemptNumber;
  let lastProgressEmitMs = -Infinity;
  let emittedFirstChunk = false;
  const emitProgress = (force = false) => {
    if (!onProgress) return;
    const snap = progress.snapshot();
    const isFirstChunk = !emittedFirstChunk && snap.firstChunkMs !== null;
    if (!force && !isFirstChunk && snap.elapsedMs - lastProgressEmitMs < progressThrottleMs) return;
    if (snap.firstChunkMs !== null) emittedFirstChunk = true;
    lastProgressEmitMs = snap.elapsedMs;
    try {
      // Strictly metadata only — never expose draft/reasoning/prompt text.
      onProgress({
        chunks: assembler.chunkCount,
        textChars: assembler.text.length,
        reasoningChars: assembler.reasoningChars,
        firstChunkMs: snap.firstChunkMs,
        idleMs: snap.idleMs,
        model: modelLabel,
        attempt: attemptNumber,
        maxAttempts: maxAttemptsNumber,
      });
    } catch {
      /* best-effort telemetry must never interrupt summarization */
    }
  };
  const streamDiagnostics = () => ({
    ...progress.snapshot(),
    chunks: assembler.chunkCount,
    textChars: assembler.text.trim().length === 0 ? 0 : assembler.text.length,
    reasoningChars: assembler.reasoningChars,
    ...(typeof assembler.usage?.reasoningTokens === 'number' ? { reasoningTokens: assembler.usage.reasoningTokens } : {}),
    ...(Number.isInteger(effectiveMaxTokens) ? { attemptedMaxTokens: effectiveMaxTokens } : {}),
  });
  const attachStreamTelemetry = (error, effortUsed = currentStepEffort) => {
    if (signal?.aborted || error?.code === 'ABORTED' || error?.code === 'cancelled' || isExplicitHttp4xxError(error)) {
      return error;
    }
    let targetErr = error;
    if (!targetErr || typeof targetErr !== 'object' || !Object.isExtensible(targetErr)) {
      const clone = new Error(typeof error?.message === 'string' ? error.message : String(error ?? 'summarization error'));
      if (error && typeof error === 'object') {
        if (error.code !== undefined) clone.code = error.code;
        if (error.failure !== undefined) clone.failure = error.failure;
        clone.cause = error.cause ?? error;
      } else {
        clone.code = 'ERROR';
      }
      targetErr = clone;
    }
    const textLen = assembler.text.trim().length === 0 ? 0 : assembler.text.length;
    const rChars = assembler.reasoningChars;
    const rTokens =
      typeof assembler.usage?.reasoningTokens === 'number' && Number.isFinite(assembler.usage.reasoningTokens)
        ? assembler.usage.reasoningTokens
        : 0;
    const zeroTextReasoning = textLen === 0 && (rChars > 0 || rTokens > 0);
    const observedReasoning = rChars > 0 || rTokens > 0;
    const reasoningExhausted =
      targetErr.code !== 'SUMMARY_TOOL_CALL' && textLen === 0 && (rChars >= 4000 || rTokens >= 1024);
    if (targetErr.textChars === undefined) targetErr.textChars = textLen;
    if (targetErr.reasoningChars === undefined) targetErr.reasoningChars = rChars;
    if (targetErr.reasoningTokens === undefined) targetErr.reasoningTokens = rTokens;
    if (targetErr.attemptedMaxTokens === undefined && Number.isInteger(effectiveMaxTokens)) {
      targetErr.attemptedMaxTokens = effectiveMaxTokens;
    }
    if (!('effectiveReasoningEffort' in targetErr)) {
      targetErr.effectiveReasoningEffort = effortUsed ?? null;
    }
    if (targetErr.zeroTextReasoning === undefined) targetErr.zeroTextReasoning = zeroTextReasoning;
    if (targetErr.observedReasoning === undefined) targetErr.observedReasoning = observedReasoning;
    if (targetErr.reasoningExhausted === undefined) targetErr.reasoningExhausted = reasoningExhausted;
    if (resolvedModelMaxOutputTokens !== undefined && targetErr.modelMaxOutputTokens === undefined) {
      targetErr.modelMaxOutputTokens = resolvedModelMaxOutputTokens;
    }
    if (resolvedSupportedEfforts !== undefined && targetErr.supportedEfforts === undefined) {
      targetErr.supportedEfforts = resolvedSupportedEfforts;
    }
    return targetErr;
  };
  const timeoutError = (cause, reasonKind = 'deadline') => {
    const diagnostics = streamDiagnostics();
    const fields = Object.entries(diagnostics).map(([key,value])=>`${key}=${value === null ? 'none' : value}`).join(', ');
    const prefix = reasonKind === 'stall'
      ? `summarization stalled with no progress for ${stallTimeoutMs}ms`
      : `summarization timed out after ${timeoutMs}ms`;
    const err = Object.assign(new Error(
      `${prefix} (${fields})`,
      cause === undefined ? undefined : {cause},
    ), {code:'SUMMARY_TIMEOUT',timeoutMs,target:`${target.provider}/${target.model}`,diagnostics});
    return attachStreamTelemetry(err);
  };
  // One deadline owns both the plugin's rejection and adapter cancellation.
  // Two independent timers can otherwise reject before the stream signal aborts.
  const deadlineStartMs = performance.now();
  const timeoutController = new AbortController();
  const timeoutSignal = timeoutController.signal;
  const combinedSignals = combineSignals([signal, timeoutSignal]);
  const combined = combinedSignals.signal;
  llmOptions.signal = combined;
  const checkDeadline = () => {
    // Synchronous persistence/adapter work and hot microtasks can defer the
    // timer. Check the same monotonic deadline before dispatch or another read,
    // not only after a response arrives. Caller cancellation keeps its reason.
    if (performance.now() - deadlineStartMs >= timeoutMs && !signal?.aborted && !timeoutSignal.aborted) {
      timeoutController.abort(timeoutError());
    }
    combined?.throwIfAborted?.();
  };

  // ⚠️ 传 `signal` 只是**请求**适配器自己停下来，不是保证。
  // 适配器完全可以忽略这个字段、照旧把流吐完（第三方/自建后端都可能），
  // 于是 `for await` 会在超时之后继续等，最终拿到一个迟到几秒的结果并当成成功。
  // 这里必须自己在插件层建硬截止：
  //
  // - `abortPromise` 在超时/调用方取消时立刻 reject，把 await 抢回来；
  // - 流结束后再确认一次"这还算不算数"，迟到的结果一律拒收；
  // - 抢回来之后把迭代器 `return()` 掉，别把底层请求留在后台。
  let timer;
  let onAbort;
  const abortPromise = new Promise((_, reject) => {
    const fire = (reason) => reject(reason);
    timer = setTimeout(() => {
      timeoutController.abort(timeoutError());
    }, timeoutMs);
    // ⚠️ 这个 promise 的拒绝必须**从创建那一刻起就有人接住**。
    // 它只在 `Promise.race` 里被 await；如果初始化阶段就抛错（`ctx.llm.stream`
    // 同步 throw、或者 `[Symbol.asyncIterator]()` 抛），race 根本没跑起来，
    // 计时器到点后这个拒绝就成了 unhandledRejection —— 一次已经被 catch 住的
    // 摘要失败，仍会在几秒后把进程带走。挂一个空的 catch 只是"标记已处理"，
    // 真正的判定仍由上面的 race 负责。
    // ⚠️ 不要 `unref()`。这是个**必须按时触发**的截止计时器：unref 之后
    // 事件循环里没有别的活儿时 Node 会直接退出，留下的表现是
    // "unsettled top-level await" —— 超时根本没发生，硬截止就成了摆设。
    if (combined?.aborted) {
      fire(combined.reason ?? Object.assign(new Error('summarization aborted'), { code: 'ABORTED' }));
    } else if (typeof combined?.addEventListener === 'function') {
      onAbort = () => fire(combined.reason ?? Object.assign(new Error('summarization aborted'), { code: 'ABORTED' }));
      combined.addEventListener('abort', onAbort, { once: true });
    }
  });

  // ⚠️ 上面刚建的 abortPromise 在这里立刻标记为"已处理"。
  // 它在 `Promise.race` 里被 await 时自然有人接；但下面流初始化可能同步抛错，
  // 一旦抛出，race 就没有机会消费这个拒绝，计时器到点后它变成 unhandledRejection。
  // 这条 `catch` 只是把 promise 标记为已处理 —— 判定结果仍然由 race 决定。
  abortPromise.catch(() => {});

  // ⚠️ 流与迭代器的初始化必须放进 try 里。宿主 `llm.stream` 走 waterfall，
  // 中间的监听器允许同步 throw；`[Symbol.asyncIterator]()` 也可能抛。
  // 放在 try 外面时，这两处一抛就直接跳过下面的 finally，计时器与 abort 监听器
  // 都不会被清理，几秒后那次超时以未处理拒绝的形式炸出来。
  let completed = false;
  let streamDispatches = 0;
  let anyAfterRequestCalled = false;
  let outerError = null;
  let stallTimer = null;
  const clearStallTimer = () => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  };
  const armStallTimer = () => {
    if (stallTimeoutMs === null || timeoutSignal.aborted || signal?.aborted) return;
    clearStallTimer();
    stallTimer = setTimeout(() => {
      if (!timeoutSignal.aborted && !signal?.aborted) {
        timeoutController.abort(timeoutError(undefined, 'stall'));
      }
    }, stallTimeoutMs);
  };
  try {
    const candidateEfforts = await resolveCandidateEfforts(combined, abortPromise);
    for (let stepIdx = 0; stepIdx < candidateEfforts.length; stepIdx += 1) {
      const effort = candidateEfforts[stepIdx];
      currentStepEffort = effort;
      const stepOptions = { ...llmOptions };
      if (effort === undefined) delete stepOptions.reasoningEffort;
      else stepOptions.reasoningEffort = effort;

      assembler = new SummaryAssembler();
      progress = new SummaryProgress();
      lastProgressEmitMs = -Infinity;
      emittedFirstChunk = false;
      completed = false;

      let stepRequestStarted = false;
      let stepStreamFailure = undefined;
      let downgradeContinue = false;
      let iterator;
      let streamDone = false;
      try {
        traceStagePoint('beforeRequest', {
          bytes: request.inputUnits,
          attempt: options.attempt ?? 1,
          step: stepIdx + 1,
          ...(Number.isInteger(effectiveMaxTokens) ? { limit: effectiveMaxTokens } : {}),
        });
        if (typeof options.beforeRequest === 'function') {
          checkDeadline();
          const beforeRequestPromise = Promise.resolve().then(() =>
            options.beforeRequest({
              target,
              maxTokens: effectiveMaxTokens,
              requestBytes: request.inputUnits,
              effort,
              streamStep: stepIdx + 1,
            }),
          );
          beforeRequestPromise.catch(() => {});
          await Promise.race([beforeRequestPromise, abortPromise]);
        }
        checkDeadline();
        // Invocation can dispatch immediately or throw after dispatch. From this
        // point on, missing usage is unknown, never proof that nothing was sent.
        stepRequestStarted = true;
        streamDispatches += 1;
        emitProgress(true);
        armStallTimer();
        iterator = ctx.llm.stream(stepOptions)[Symbol.asyncIterator]();
        for (;;) {
          checkDeadline();
          const step = await Promise.race([iterator.next(), abortPromise]);
          checkDeadline();
          if (step.done) {
            streamDone = true;
            break;
          }
          const change = assembler.push(step.value);
          progress.observe(change);
          if (change?.textChanged || change?.reasoningChanged) {
            armStallTimer();
          }
          emitProgress(false);
        }
        clearStallTimer();
        // 迟到结果拒收：走到这里说明流跑完了，但可能是在超时之后才跑完的。
        if (timeoutSignal.aborted && !signal?.aborted) {
          throw timeoutError();
        }
        if (signal?.aborted) {
          throw Object.assign(new Error('summarization was cancelled'), { code: 'ABORTED', cause: signal.reason });
        }
        assembler.throwIfFailed();
        completed = true;
        emitProgress(true);
      } catch (error) {
        clearStallTimer();
        stepStreamFailure = error;
        if (!streamDone && iterator && typeof iterator.return === 'function') {
          // 抢回控制权之后主动收尾：不 await（底层可能永远不结束），只求把
          // 取消信号传下去，别让请求挂在后台继续烧额度。
          try {
            Promise.resolve(iterator.return()).catch(() => {});
          } catch {
            /* 迭代器已经死了 */
          }
        }
        if (
          isUnsupportedReasoningEffortError(error) &&
          effort !== undefined &&
          stepIdx + 1 < candidateEfforts.length &&
          !signal?.aborted &&
          !timeoutSignal.aborted
        ) {
          rememberRejectedEffort(ctx?.llm, routeKey, effort);
          downgradeContinue = true;
        } else {
          stepStreamFailure = attachStreamTelemetry(stepStreamFailure, effort);
          if (
            isOutputTokenTruncationError(stepStreamFailure) &&
            !signal?.aborted &&
            !timeoutSignal.aborted
          ) {
            stepStreamFailure.outputTokenTruncation = true;
            stepStreamFailure.emptyOutputTruncation = assembler.text.trim().length === 0;
          }
        }
      } finally {
        clearStallTimer();
        const failedFinish = ['error', 'aborted', 'incomplete'].includes(assembler.finish?.kind);
        // Adapters can synthesize zero usage for a terminal service error. That
        // cannot establish zero spend after dispatch; preserve positive reported
        // usage, but account an all-zero failed attempt as unknown.
        const unknownFailureUsage =
          (stepStreamFailure || failedFinish) &&
          assembler.usage &&
          Object.values(assembler.usage).every((value) => value === 0);
        anyAfterRequestCalled = true;
        const stepTextLen = assembler.text.trim().length === 0 ? 0 : assembler.text.length;
        const stepZeroTextReasoning =
          stepTextLen === 0 && (assembler.reasoningChars > 0 || (assembler.usage?.reasoningTokens ?? 0) > 0);
        await options.afterRequest?.({
          target,
          usage: unknownFailureUsage ? null : (assembler.usage ?? null),
          inputTokens: request.inputTokens,
          completed,
          requestStarted: stepRequestStarted,
          effort,
          zeroTextReasoning: stepZeroTextReasoning,
          streamStep: stepIdx + 1,
          diagnostics: streamDiagnostics(),
          errorCode: timeoutSignal.aborted
            ? 'SUMMARY_TIMEOUT'
            : (stepStreamFailure?.code ??
              assembler.finish?.failure?.code ??
              (stepStreamFailure || failedFinish ? 'ERROR' : null)),
        });
      }
      if (downgradeContinue) continue;
      if (stepStreamFailure !== undefined) throw stepStreamFailure;
      break;
    }
  } catch (error) {
    outerError = error;
    if (error?.code === 'SUMMARY_TIMEOUT' || (timeoutSignal.aborted && !signal?.aborted)) {
      throw error?.code === 'SUMMARY_TIMEOUT' ? attachStreamTelemetry(error) : timeoutError(error);
    }
    throw error;
  } finally {
    clearStallTimer();
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) combined?.removeEventListener?.('abort', onAbort);
    combinedSignals.dispose();
    if (!anyAfterRequestCalled) {
      await options.afterRequest?.({
        target,
        usage: null,
        completed: false,
        requestStarted: false,
        diagnostics: streamDiagnostics(),
        errorCode: timeoutSignal.aborted
          ? 'SUMMARY_TIMEOUT'
          : (outerError?.code ?? (outerError ? 'ERROR' : null)),
      });
    }
  }

  const isContinuationFormat =
    options?.outputFormat === 'continuation' ||
    (options?.outputFormat !== 'v2' &&
      typeof options?.instruction === 'string' &&
      !/<weave_s1>/i.test(options.instruction));
  const unwrappedText = unwrapJsonSectionMap(assembler.text, {
    language,
    format: isContinuationFormat ? 'continuation' : 'auto',
  });
  const rawText = isContinuationFormat
    ? unwrappedText
    : compileCheckpointSlots(unwrappedText, { language });
  let summary;
  try {
    summary = rawText !== assembler.text ? [{ type: 'text', text: rawText }] : summaryText(assembler.blocks());
  } catch (error) {
    const withTelemetry = attachStreamTelemetry(error);
    if (withTelemetry?.code === 'EMPTY_SUMMARY' && withTelemetry && typeof withTelemetry === 'object') {
      withTelemetry.outputTokens = assembler.usage?.outputTokens ?? 0;
    }
    throw withTelemetry;
  }
  return {
    summary,
    rawText,
    provider: target.provider,
    model: target.model,
    maxTokens: effectiveMaxTokens,
    // 把实际选中的语言带出去：调用方要按同一套小节标题做提交前校验，
    // 自己再猜一遍（或按配置里的 `auto` 猜）会校验错模板。
    language,
    inputTokens: request.inputTokens,
    usage: assembler.usage,
    streamDispatches,
    diagnostics: streamDiagnostics(),
  };
}

/**
 * 依次尝试目标链；第一个成功即返回。
 * 全失败时抛一个聚合错误，里面带上每一条的失败原因。
 *
 * @param {object} args
 * @param {object} args.ctx
 * @param {object} args.agent
 * @param {{messages: readonly any[], tools?: readonly any[]}} args.input
 * @param {{targets: readonly any[], source: string}} args.chain
 * @param {{maxTokens:number, timeoutMs:number, language:'auto'|'zh'|'en', previousSummary?:string|null}} args.options
 * @param {AbortSignal} args.signal
 */
export async function summarizeWithChain(args) {
  const { chain } = args;
  if (!Array.isArray(chain.targets) || chain.targets.length === 0) {
    const error = new Error(
      'no provider/model available for summarization: set both summarizationProvider and summarizationModel, ' +
        'route one request on this session, or set both agent provider/model options',
    );
    error.code = 'NO_SUMMARY_TARGET';
    throw error;
  }

  const targets = args.options?.singleTarget === true ? chain.targets.slice(0,1) : chain.targets;
  const primary =
    args.options?.primary ??
    chain.targets.find((t) => t.source === 'model' || t.source === 'session' || t.source === 'agent') ??
    chain.targets[0];
  const failures = [];

  const retry=summaryRetryPolicy(args.options);
  let limit=retry.count+1;
  const attempts=targets.map(target=>({target,feedback:null,emptySummaryDowngrades:0}));
  const attemptedTargets = new Set();
  let correctiveRetriesRan = 0;
  const fallbackCandidates = [];
  const fallbackRejectedCandidates = [];
  const fallbackEligibilityOpts =
    args.options?.auditFallbackEligibility ??
    args.options?.onExhaustionFallback?.eligibilityOpts ??
    {};
  const extraGenerationBudget =
    args.options?.extraGenerationBudget &&
    typeof args.options.extraGenerationBudget.used === 'number' &&
    typeof args.options.extraGenerationBudget.max === 'number'
      ? args.options.extraGenerationBudget
      : null;
  let sawForeignBili = false;
  let lastError;
  let auditFallbackSkippedReason = null;
  const rejectedDiagnostics = [];
  const computeAttemptFallbackSkippedReason = (verdict) => {
    if (!verdict || verdict.ok !== false) return null;
    if (verdict.code === 'SUMMARY_FOREIGN_BILI_FORMAT') return 'foreign_format';
    const diag = diagnoseHeuristicFallbackVerdict(verdict, fallbackEligibilityOpts);
    return diag.eligible ? null : (diag.skippedReason ?? null);
  };
  const recordRejected = (info) => {
    const attemptFallbackSkippedReason = computeAttemptFallbackSkippedReason(info.verdict);
    const nextResult = {
      ...info.result,
      auditFallback: {
        ...info.result?.auditFallback,
        attemptSkippedReason: attemptFallbackSkippedReason,
      },
    };
    rejectedDiagnostics.push({
      ...info,
      attemptFallbackSkippedReason,
      result: nextResult,
    });
  };
  let totalStreamDispatches = 0;
  let reasoningRescueUsed = false;
  let toolIsolationRetryUsed = false;
  let cachedIsolatedInput = null;
  const resolveIsolatedInput = async () => {
    if (cachedIsolatedInput) return cachedIsolatedInput;
    if (typeof args.options?.rebuildIsolatedInput !== 'function') return null;
    cachedIsolatedInput = await args.options.rebuildIsolatedInput();
    return cachedIsolatedInput;
  };
  try {
  for(let index=0;index<attempts.length && index<limit;index++) {
    const attemptState = attempts[index];
    const {
      target,
      feedback,
      emptySummaryDowngrades=0,
      hasReasoningEffortOverride=false,
      reasoningEffortOverride,
      maxTokensOverride,
      timeoutMsOverride,
      stallTimeoutMs: attemptStallTimeoutMs,
      reasoningBrakeHint = false,
      reasoningRescueApplied = false,
      modelMaxOutputTokens: attemptModelCap,
      supportedEfforts: attemptSupportedEfforts,
    } = attemptState;
    args.signal?.throwIfAborted?.();
    const targetRouteKey = `${target.provider}/${target.model}`;
    attemptedTargets.add(targetRouteKey);
    if (feedback) correctiveRetriesRan += 1;
    const retryDelayMs=index>0?await waitForSummaryRetry(retry.delayMs,index,args.signal):0;
    let useIsolated = attemptState.isolatedTranscript === true;
    let attemptInput = args.input;
    if (
      (useIsolated || hasToolIsolationRoute(args.ctx?.llm, targetRouteKey)) &&
      typeof args.options?.rebuildIsolatedInput === 'function'
    ) {
      const rebuilt = await resolveIsolatedInput();
      if (rebuilt) {
        useIsolated = true;
        attemptInput = rebuilt;
      }
    }
    const persistAcceptedRouteCache = (acceptedResult) => {
      if (!reasoningRescueApplied) return;
      const baseMax = Number.isInteger(args.options?.maxTokens) && args.options.maxTokens > 0 ? args.options.maxTokens : 8192;
      const usedMax = acceptedResult?.maxTokens ?? attemptMaxTokens;
      rememberReasoningRouteHint(args.ctx?.llm, targetRouteKey, {
        ...(reasoningEffortOverride === 'none' ? { preferEffortNone: true } : {}),
        ...(Number.isInteger(usedMax) && usedMax > baseMax ? { minMaxTokens: usedMax } : {}),
      });
    };
    const attemptMaxTokens=Number.isInteger(maxTokensOverride)&&maxTokensOverride>0?maxTokensOverride:args.options?.maxTokens;
    const attemptTimeoutMs = Number.isFinite(timeoutMsOverride) && timeoutMsOverride > 0 ? timeoutMsOverride : args.options?.timeoutMs;
    const record=beginDiagnosticAttempt(target,{maxTokens:attemptMaxTokens,timeoutMs:attemptTimeoutMs,retryCount:retry.count,retryDelayMs});
    let localFailure=false,nextFeedback=feedback,anyStepStarted=false;
    try {
      const result=await summarizeWithTarget({ctx:args.ctx,agent:args.agent,input:attemptInput,target,signal:args.signal,
        options:{...args.options,primary,repairFeedback:feedback,attempt:index+1,maxAttempts:limit,
          ...(useIsolated ? { isolatedTranscript: true, preservePrefixCache: false, summaryInputMode: 'compact' } : {}),
          ...(reasoningBrakeHint ? { reasoningBrakeHint: true } : {}),
          ...(attemptTimeoutMs !== undefined ? { timeoutMs: attemptTimeoutMs } : {}),
          ...(Number.isFinite(attemptStallTimeoutMs) && attemptStallTimeoutMs > 0 ? { stallTimeoutMs: attemptStallTimeoutMs } : {}),
          ...(emptySummaryDowngrades>0?{emptySummaryDowngrades}:{}),
          ...(hasReasoningEffortOverride?{hasReasoningEffortOverride:true,reasoningEffortOverride}:{}),
          ...(Number.isInteger(maxTokensOverride)&&maxTokensOverride>0?{maxTokensOverride}:{}),
          ...(Number.isInteger(attemptModelCap)&&attemptModelCap>0?{modelMaxOutputTokens:attemptModelCap}:{}),
          ...(Array.isArray(attemptSupportedEfforts)?{supportedEfforts:attemptSupportedEfforts}:{}),
          beforeRequest:async meta=>{try{await args.options?.beforeRequest?.(meta);}catch(error){localFailure=true;throw error;}},
          afterRequest:async meta=>{
            if(meta?.requestStarted===true){anyStepStarted=true;totalStreamDispatches+=1;}
            finishDiagnosticAttempt(record,{...meta,requestStarted:anyStepStarted||meta?.requestStarted});
            if(meta?.completed===true&&meta?.usage){
              try{
                args.options?.onUsageObserved?.({
                  routeKey:targetRouteKey,
                  target,
                  inputTokens:meta.inputTokens,
                  usage:meta.usage,
                  attempt:index+1,
                  isolatedTranscript:useIsolated,
                  preservePrefixCache:useIsolated?false:(args.options?.preservePrefixCache===true),
                  inputMode:useIsolated?'isolated':(args.options?.summaryInputMode??(args.options?.preservePrefixCache?'verbatim':'compact')),
                });
              }catch{}
            }
            try{await args.options?.afterRequest?.(meta);}catch(error){localFailure=true;throw error;}
          },
        }});
      // ⚠️ 内容验收必须发生在**目标链内部**，不能等回到调用方再查。
      //
      // 三个摘要目标是按能力排的：主模型写不出合规摘要时，下一个目标（通常
      // 更大或更守规矩）本来还有机会。但校验写在链外时，第一个目标吐出
      // `Done.` 就直接把整次压缩判死 —— 降级链形同虚设，用户看到的是
      // "压缩失败"，而不是"换了个模型成功了"。
      //
      // 校验器由调用方注入（它才知道这次该按中文还是英文的小节标题查）。
      const modelRawText = result.rawText;
      const verdict = typeof args.options?.validate === 'function' ? await args.options.validate(result) : null;
      if (verdict && verdict.ok === false) {
        if (verdict.code === 'SUMMARY_FOREIGN_BILI_FORMAT') sawForeignBili = true;
        let finalRejectedResult = result;
        let finalRejectedVerdict = verdict;
        // Diagnostics are best effort and cannot affect acceptance or timing.
        recordRejected({result, verdict, modelRawText, attempt:index+1});
        // A deterministic reconstruction is a NEW candidate, never approval
        // of the rejected prose. Validate it from scratch, including shrinkage.
        if (typeof args.options?.reconstruct === 'function') {
          let rejectedResult = result, rejectedVerdict = verdict, rejectedText = modelRawText;
          for (let repair = 0; repair < 8; repair++) {
            const rebuilt = args.options.reconstruct({result: rejectedResult, verdict: rejectedVerdict, modelRawText: rejectedText});
            if (!rebuilt) break;
            const draft = rebuilt.rawText;
            if (draft === rejectedText || Buffer.byteLength(draft,'utf8') - Buffer.byteLength(modelRawText,'utf8') > 8192) break;
            const rebuiltVerdict = await args.options.validate(rebuilt);
            if (rebuiltVerdict?.ok === true) {
              args.signal?.throwIfAborted?.();
              persistAcceptedRouteCache(rebuilt);
              finishDiagnosticAttempt(record,{outcome:'accepted-after-reconstruction',diagnostics:result.diagnostics});
              return { ...rebuilt, isolatedTranscript: useIsolated, streamDispatches: totalStreamDispatches };
            }
            rejectedResult = rebuilt; rejectedVerdict = rebuiltVerdict; rejectedText = draft;
          }
          finalRejectedResult = rejectedResult;
          finalRejectedVerdict = rejectedVerdict;
          const sig = (v) => `${v?.code ?? ''}:${[...new Set((v?.audit?.lost?.length ? v.audit.lost.map((i) => i?.seq) : [v?.constraintSeq]).filter(Number.isSafeInteger))].sort((a, b) => a - b).join(',')}`;
          if (rejectedResult !== result && sig(rejectedVerdict) !== sig(verdict)) {
            recordRejected({result:rejectedResult, verdict:rejectedVerdict, modelRawText, attempt:'reconstruction'});
          }
        }
        if (typeof args.options?.onExhaustionFallback === 'function' && finalRejectedVerdict) {
          const diag = diagnoseHeuristicFallbackVerdict(finalRejectedVerdict, fallbackEligibilityOpts);
          if (!sawForeignBili && diag.eligible) {
            const candidate = {
              result: finalRejectedResult,
              verdict: finalRejectedVerdict,
              modelRawText,
              blockingCount: diag.blockingCount,
              totalLost: diag.totalLost,
              attemptIndex: index,
            };
            if (args.options?.instantPinOnFirstReject === true && !args.signal?.aborted) {
              let instantSkip = null;
              const instantResult = await args.options.onExhaustionFallback({
                ...candidate,
                instantPin: true,
                recordSkip: (info) => {
                  if (info && typeof info === 'object') instantSkip = info;
                },
              });
              if (instantResult) {
                try { noteDiagnosticAuditFallback(instantResult.auditFallback); } catch {}
                finishDiagnosticAttempt(record, { outcome: 'accepted-instant-pin', diagnostics: result.diagnostics });
                return { ...instantResult, streamDispatches: totalStreamDispatches };
              }
              if (instantSkip) {
                fallbackRejectedCandidates.push({
                  ...instantSkip,
                  attemptIndex: index,
                });
              }
            }
            fallbackCandidates.push(candidate);
          } else {
            fallbackRejectedCandidates.push({
              skippedReason: sawForeignBili ? 'foreign_format' : diag.skippedReason,
              blockingCount: diag.blockingCount,
              maxConflicts: diag.maxConflicts,
              attemptIndex: index,
            });
          }
        }
        if (CONTENT_RETRY_CODES.has(verdict.code)) nextFeedback={code:verdict.code,message:verdict.message,issues:verdict.audit?.lost??[],...(verdict.foreignBiliFormat?{foreignBiliFormat:verdict.foreignBiliFormat}:{})};
        const invalid = new Error(verdict.message ?? 'the summary did not pass content validation');
        invalid.code = verdict.code ?? 'SUMMARY_INVALID';
        if (verdict.constraintSeq !== undefined) invalid.constraintSeq = verdict.constraintSeq;
        if (verdict.constraintSourceKind !== undefined) invalid.constraintSourceKind = verdict.constraintSourceKind;
        if (verdict.constraintSourceKinds !== undefined) invalid.constraintSourceKinds = verdict.constraintSourceKinds;
        if (verdict.constraintReason !== undefined) invalid.constraintReason = verdict.constraintReason;
        if (verdict.provenanceLine !== undefined) invalid.provenanceLine = verdict.provenanceLine;
        if (verdict.provenanceKind !== undefined) invalid.provenanceKind = verdict.provenanceKind;
        if (Array.isArray(verdict.detectedHeadings)) invalid.detectedHeadings = verdict.detectedHeadings;
        throw invalid;
      }
      args.signal?.throwIfAborted?.();
      persistAcceptedRouteCache(result);
      finishDiagnosticAttempt(record,{outcome:'accepted',diagnostics:result.diagnostics});
      return { ...result, isolatedTranscript: useIsolated, streamDispatches: totalStreamDispatches };
    } catch(error) {
      if (error?.code === 'SUMMARY_FOREIGN_BILI_FORMAT' || isBiliProxyPreflightError(error)) {
        sawForeignBili = true;
      }
      if (isBiliProxyPreflightError(error) && error && typeof error === 'object' && error.code !== 'BILI_PROXY_CONFLICT') {
        try {
          if (!error.code || error.code === 'CONTEXT_WINDOW_EXCEEDED') error.code = 'BILI_PROXY_CONFLICT';
          error.failureCode = 'BILI_PROXY_CONFLICT';
        } catch { /* frozen */ }
      }
      finishDiagnosticAttempt(record,{outcome:'failed',error});
      try { args.options?.onAttemptError?.(error, { target, attempt: index + 1 }); } catch {}
      if(args.signal?.aborted || localFailure || error?.code==='CONTINUATION_CALL_BUDGET')throw error;
      lastError=error;
      if(isBiliProxyPreflightError(error)) {
        if (!error.failures) error.failures=[{target:`${target.provider}/${target.model}`,code:'BILI_PROXY_CONFLICT',message:error?.message??String(error)}];
        error.failureCodes ??= ['BILI_PROXY_CONFLICT'];
        error.recoverable = false;
        error.code = 'BILI_PROXY_CONFLICT';
        throw error;
      }
      if(error?.code==='SUMMARY_TIMEOUT') {
        error.timeoutMs??=attemptTimeoutMs;error.target??=`${target.provider}/${target.model}`;
      }
      observeSummaryOverflow(args.options?.capacity,target,error);
      failures.push({target:`${target.provider}/${target.model}`,code:error?.code??'ERROR',message:error?.message??String(error)});
      if (error?.code === 'SUMMARY_TOOL_CALL') {
        rememberToolIsolationRoute(args.ctx?.llm, targetRouteKey);
        if (
          !useIsolated &&
          !toolIsolationRetryUsed &&
          typeof args.options?.rebuildIsolatedInput === 'function' &&
          index + 1 < limit
        ) {
          toolIsolationRetryUsed = true;
          attempts.push({
            ...attemptState,
            target,
            feedback: { code: 'SUMMARY_TOOL_CALL', message: error.message, issues: [] },
            isolatedTranscript: true,
          });
          continue;
        }
        break;
      }
      if (isReasoningExhaustedError(error)) {
        if (reasoningRescueUsed || index + 1 >= limit) {
          break;
        }
        if (extraGenerationBudget) {
          if (extraGenerationBudget.used >= extraGenerationBudget.max) {
            break;
          }
          extraGenerationBudget.used += 1;
        }
        reasoningRescueUsed = true;
        const baseMaxTokens =
          Number.isInteger(error?.attemptedMaxTokens) && error.attemptedMaxTokens > 0
            ? error.attemptedMaxTokens
            : Number.isInteger(attemptMaxTokens) && attemptMaxTokens > 0
              ? attemptMaxTokens
              : 8192;
        const modelCap =
          Number.isInteger(error?.modelMaxOutputTokens) && error.modelMaxOutputTokens > 0
            ? error.modelMaxOutputTokens
            : Number.isInteger(attemptModelCap) && attemptModelCap > 0
              ? attemptModelCap
              : null;
        const supported = Array.isArray(error?.supportedEfforts)
          ? error.supportedEfforts
          : Array.isArray(attemptSupportedEfforts)
            ? attemptSupportedEfforts
            : null;
        const rejected = getRejectedEfforts(args.ctx?.llm, targetRouteKey);
        const supportsNone = (!supported || supported.includes('none')) && !rejected?.has('none');
        const nextEffort = supportsNone ? 'none' : undefined;
        const routeHint = getReasoningRouteHint(args.ctx?.llm, targetRouteKey);
        const escalatedCap = Math.min(
          32768,
          modelCap ?? 32768,
          Math.max(baseMaxTokens * 3, 24576, routeHint?.minMaxTokens ?? 0),
        );
        let nextMaxTokens = escalatedCap > baseMaxTokens ? escalatedCap : baseMaxTokens;
        if (args.options?.capacity && nextMaxTokens > baseMaxTokens) {
          const candidates = [...new Set([nextMaxTokens, 16384, baseMaxTokens])]
            .filter((cap) => cap >= baseMaxTokens && cap <= nextMaxTokens)
            .sort((a, b) => b - a);
          const rescueOptions = {
            ...args.options,
            primary,
            repairFeedback: nextFeedback,
            reasoningBrakeHint: true,
            ...(useIsolated ? { isolatedTranscript: true, preservePrefixCache: false, summaryInputMode: 'compact' } : {}),
          };
          nextMaxTokens = baseMaxTokens;
          for (const candidateCap of candidates) {
            const derivedCap = deriveRequestCapacityForMaxTokens(args.options.capacity, target, candidateCap);
            const candidateRequest = buildFittedSummaryRequest(attemptInput, rescueOptions, derivedCap, target);
            try {
              assertSummaryCapacity(candidateRequest, derivedCap, target);
            } catch (capErr) {
              if (capErr?.localCapacityRejection) continue;
              throw capErr;
            }
            nextMaxTokens = candidateCap;
            break;
          }
        }
        const baseTimeout = Math.max(5000, attemptTimeoutMs ?? 120000);
        const nextTimeoutMs = Math.max(baseTimeout, Math.min(360000, baseTimeout * 2));
        const nextStallTimeoutMs =
          Number.isFinite(args.options?.reasoningStallTimeoutMs) && args.options.reasoningStallTimeoutMs > 0
            ? args.options.reasoningStallTimeoutMs
            : 60000;
        attempts.push({
          ...attemptState,
          target,
          feedback: nextFeedback,
          emptySummaryDowngrades,
          isolatedTranscript: useIsolated,
          reasoningRescueApplied: true,
          hasReasoningEffortOverride: true,
          reasoningEffortOverride: nextEffort,
          triedExplicitNone: nextEffort === 'none',
          maxTokensOverride: nextMaxTokens,
          timeoutMsOverride: nextTimeoutMs,
          stallTimeoutMs: nextStallTimeoutMs,
          reasoningBrakeHint: true,
          modelMaxOutputTokens: modelCap,
          supportedEfforts: supported,
        });
        continue;
      }
      const retryable=retryableSummaryError(error);
      // A changed-input window repair remains the caller's responsibility.
      // Storage/cancellation/budget errors never enter this network retry loop.
      if(retryable) {
        if(!nextFeedback && CONTENT_RETRY_CODES.has(error?.code))nextFeedback={code:error.code,message:error.message,issues:[]};
        const isGenerationRetry = GENERATION_RETRY_CODES.has(error?.code) || CONTENT_RETRY_CODES.has(error?.code);
        if (isGenerationRetry && extraGenerationBudget && index + 1 < limit) {
          if (extraGenerationBudget.used >= extraGenerationBudget.max) {
            break;
          }
          extraGenerationBudget.used += 1;
        }
        const nextDowngrades = error?.code === 'EMPTY_SUMMARY' ? emptySummaryDowngrades + 1 : emptySummaryDowngrades;
        const emptyStarved =
          error?.code === 'EMPTY_SUMMARY' && ((error.outputTokens ?? 0) > 0 || error.observedReasoning === true);
        const carryRescueState = attemptState.reasoningRescueApplied
          ? {
              reasoningRescueApplied: true,
              hasReasoningEffortOverride: true,
              reasoningEffortOverride: attemptState.reasoningEffortOverride,
              triedExplicitNone: attemptState.triedExplicitNone,
              maxTokensOverride: attemptState.maxTokensOverride,
              timeoutMsOverride: attemptState.timeoutMsOverride,
              stallTimeoutMs: attemptState.stallTimeoutMs,
              reasoningBrakeHint: attemptState.reasoningBrakeHint,
              modelMaxOutputTokens: attemptState.modelMaxOutputTokens,
              supportedEfforts: attemptState.supportedEfforts,
            }
          : {};
        if (emptyStarved) {
          attempts.push({
            ...carryRescueState,
            target,
            feedback: nextFeedback,
            emptySummaryDowngrades: nextDowngrades,
            hasReasoningEffortOverride: true,
            reasoningEffortOverride: attempts[index]?.reasoningEffortOverride === 'none' ? undefined : 'none',
            ...(useIsolated ? { isolatedTranscript: true } : {}),
          });
        } else {
          attempts.push({
            ...carryRescueState,
            target,
            feedback: nextFeedback,
            emptySummaryDowngrades: nextDowngrades,
            ...(useIsolated ? { isolatedTranscript: true } : {}),
          });
        }
      } else {
        const truncationMutation =
          index + 1 < limit
            ? computeTruncationRetryMutation(error, attempts[index], args.options?.maxTokens)
            : null;
        if (truncationMutation) {
          attempts.push({
            target,
            feedback: nextFeedback,
            emptySummaryDowngrades,
            hasReasoningEffortOverride: true,
            reasoningEffortOverride: truncationMutation.nextEffort,
            maxTokensOverride: truncationMutation.nextMaxTokens,
            triedExplicitNone: truncationMutation.nextTriedExplicitNone,
            modelMaxOutputTokens: truncationMutation.modelMaxOutputTokens,
            supportedEfforts: truncationMutation.supportedEfforts,
            ...(useIsolated ? { isolatedTranscript: true } : {}),
          });
        } else if (
          args.options?.singleTarget !== true && targets.length > 1 &&
          isUnavailableIndependentTarget(error) && attempts[index + 1] &&
          !attemptedTargets.has(`${attempts[index + 1].target.provider}/${attempts[index + 1].target.model}`)
        ) {
          // An unavailable provider/model consumes no corrective retry for the
          // next independent target. The single-target path keeps its fast fail.
          limit = Math.max(limit, index + 2);
        } else if(!isWindowError(error) && error?.code!=='UNSUPPORTED_CONTENT') {
          break;
        }
      }
    }
  }
  if (
    typeof args.options?.onExhaustionFallback === 'function' &&
    !args.signal?.aborted &&
    retry.count >= 1 &&
    correctiveRetriesRan >= 1 &&
    attemptedTargets.size >= targets.length
  ) {
    const emitFallbackSkipped = (meta) => {
      const skipMeta = {
        used: false,
        skippedReason: meta?.skippedReason ?? 'ineligible_verdict',
        blockingCount: Number.isSafeInteger(meta?.blockingCount) && meta.blockingCount >= 0 ? meta.blockingCount : 0,
        maxConflicts:
          Number.isSafeInteger(meta?.maxConflicts) && meta.maxConflicts > 0
            ? meta.maxConflicts
            : MAX_AUDIT_FALLBACK_CONFLICTS,
      };
      auditFallbackSkippedReason = skipMeta.skippedReason;
      try { noteDiagnosticAuditFallback(skipMeta); } catch {}
      try { args.options.onExhaustionFallback.onSkipped?.(skipMeta); } catch {}
    };

    if (sawForeignBili) {
      emitFallbackSkipped({
        skippedReason: 'foreign_format',
        blockingCount: 0,
        maxConflicts: MAX_AUDIT_FALLBACK_CONFLICTS,
      });
    } else {
      fallbackCandidates.sort(
        (a, b) => a.blockingCount - b.blockingCount || a.totalLost - b.totalLost || b.attemptIndex - a.attemptIndex,
      );
      let primarySkip = null;
      for (const candidate of fallbackCandidates) {
        let candidateSkip = null;
        const fallbackResult = await args.options.onExhaustionFallback({
          ...candidate,
          recordSkip: (info) => {
            if (info && typeof info === 'object') candidateSkip = info;
          },
        });
        if (fallbackResult) {
          try { noteDiagnosticAuditFallback(fallbackResult.auditFallback); } catch {}
          return { ...fallbackResult, streamDispatches: totalStreamDispatches };
        }
        if (!primarySkip) {
          primarySkip = candidateSkip ?? {
            skippedReason: 'ineligible_verdict',
            blockingCount: candidate.blockingCount,
            maxConflicts: MAX_AUDIT_FALLBACK_CONFLICTS,
          };
        }
      }
      if (primarySkip || fallbackRejectedCandidates.length > 0) {
        let chosen = primarySkip;
        if (!chosen) {
          const exceeds = fallbackRejectedCandidates
            .filter((c) => c.skippedReason === 'exceeds_max_conflicts')
            .sort((a, b) => a.blockingCount - b.blockingCount || b.attemptIndex - a.attemptIndex);
          if (exceeds.length > 0) {
            chosen = exceeds[0];
          } else {
            const hardProv = fallbackRejectedCandidates.filter((c) => c.skippedReason === 'hard_provenance');
            const hardPol = fallbackRejectedCandidates.filter((c) => c.skippedReason === 'hard_polarity');
            const hardConflict = fallbackRejectedCandidates.filter((c) => c.skippedReason === 'hard_conflict');
            chosen =
              hardProv.length > 0
                ? hardProv.at(-1)
                : hardPol.length > 0
                  ? hardPol.at(-1)
                  : hardConflict.length > 0
                    ? hardConflict.at(-1)
                    : fallbackRejectedCandidates.at(-1);
          }
        }
        emitFallbackSkipped(chosen);
      }
    }
  }
  if (typeof args.options?.onExhaustionFallback === 'function' && !auditFallbackSkippedReason) {
    auditFallbackSkippedReason = args.signal?.aborted ? 'aborted'
      : retry.count < 1 ? 'retry_disabled'
        : correctiveRetriesRan < 1 ? 'no_corrective_retry' : 'targets_not_exhausted';
  }
  if(lastError?.code==='SUMMARY_TIMEOUT') {
    lastError.failures=failures;lastError.failureCodes=failures.map(f=>f.code);lastError.recoverable=false;
    lastError.summaryAttempts=failures.length;lastError.summaryAttemptLimit=limit;lastError.summaryRetryExhausted=true;
    throw lastError;
  }

  // 如果**每一个**目标都是因为内容不合规而失败，那就不该报"所有目标都失败了"。
  // 这两件事对用户和对上层的含义完全不同：
  // - "所有目标都失败" → 像是网络/额度问题，值得重试；
  // - "没有一个目标写出合规摘要" → 是提示词/模型能力问题，重试同样的东西没用，
  //   应该保留原上下文并让用户知道是内容不合格。
  const onlyStructure = failures.length > 0 && failures.every((f) => STRUCTURE_CODES.has(f.code));
  const error = new Error(
    onlyStructure
      ? `no summarization target produced an acceptable summary: ${failures.map((f) => `${f.target} → ${f.code}: ${f.message}`).join(' | ')}`
      : `all summarization targets failed: ${failures.map((f) => `${f.target} → ${f.code}: ${f.message}`).join(' | ')}`,
  );
  const contentCodes = new Set(['PROGRESS_FACT_CONFLICT', 'SUMMARY_NOT_SMALLER', 'EMPTY_SUMMARY', 'SUMMARY_TOOL_CALL', 'CONTINUATION_TOO_LARGE', 'CONSTRAINT_LOST', 'CONSTRAINT_POLARITY_LOST', 'AUDIT_UNAVAILABLE', 'SUMMARY_FOREIGN_BILI_FORMAT']);
  const commonCode = failures[0]?.code;
  error.code = commonCode && contentCodes.has(commonCode) && failures.every(f => f.code === commonCode) ? commonCode : onlyStructure ? 'SUMMARY_STRUCTURE_INVALID' : 'SUMMARY_ALL_FAILED';
  error.failures = failures;
  error.cause = lastError;
  if (lastError?.constraintSeq !== undefined) error.constraintSeq = lastError.constraintSeq;
  if (lastError?.constraintSourceKind !== undefined) error.constraintSourceKind = lastError.constraintSourceKind;
  if (Array.isArray(lastError?.detectedHeadings)) error.detectedHeadings = lastError.detectedHeadings;
  if (lastError?.constraintSourceKinds !== undefined) error.constraintSourceKinds = lastError.constraintSourceKinds;
  if (lastError?.constraintReason !== undefined) error.constraintReason = lastError.constraintReason;
  if (lastError?.provenanceLine !== undefined) error.provenanceLine = lastError.provenanceLine;
  if (lastError?.provenanceKind !== undefined) error.provenanceKind = lastError.provenanceKind;
  if (lastError?.localCapacityRejection === true) error.localCapacityRejection = true;
  if (lastError?.windowLookupFailure) error.windowLookupFailure = lastError.windowLookupFailure;
  if (lastError?.zeroTextReasoning !== undefined) error.zeroTextReasoning = lastError.zeroTextReasoning;
  if (lastError?.textChars !== undefined) error.textChars = lastError.textChars;
  if (lastError?.reasoningChars !== undefined) error.reasoningChars = lastError.reasoningChars;
  if (lastError?.reasoningTokens !== undefined) error.reasoningTokens = lastError.reasoningTokens;
  if (lastError?.attemptedMaxTokens !== undefined) error.attemptedMaxTokens = lastError.attemptedMaxTokens;
  if ('effectiveReasoningEffort' in (lastError ?? {})) error.effectiveReasoningEffort = lastError.effectiveReasoningEffort;
  if (lastError?.reasoningExhausted === true) error.reasoningExhausted = true;
  error.summaryAttempts = failures.length;
  error.summaryAttemptLimit = limit;
  if (auditFallbackSkippedReason) error.auditFallbackSkippedReason = auditFallbackSkippedReason;
  const isTruncationFailure =
    isOutputTokenTruncationError(lastError) || failures.some((f) => isOutputTokenTruncationError(f));
  error.summaryRetryExhausted = !isTruncationFailure && failures.length >= limit && retryableSummaryError(lastError);
  // ⚠️ 聚合之后必须把"是否值得少压一点再试"这个信息**带出来**。
  // 否则调用方只看到一个笼统的 SUMMARY_ALL_FAILED，只能整体放弃 —— 那正是
  // "渐进收敛写了却永远不可达"的原因：真正能靠缩小跨度救回来的窗口溢出，
  // 被聚合错误抹平成了不可恢复失败。
  error.recoverable =
    !isBiliProxyPreflightError(lastError) &&
    !error.summaryRetryExhausted &&
    (isTruncationFailure ||
      isImageOffloadRequiredError(lastError) ||
      isUpstreamMultimodal400Error(lastError) ||
      failures.some(
        (f) =>
          f.code === 'MAX_TOKENS' ||
          f.code === 'UNSUPPORTED_CONTENT' ||
          f.code === 'IMAGE_OFFLOAD_REQUIRED' ||
          isWindowError(f),
      ));
  error.failureCodes = failures.map((f) => f.code);
  throw error;
  } finally {
    for (const info of rejectedDiagnostics) {
      const attemptFallbackSkippedReason = info.attemptFallbackSkippedReason ?? info.result?.auditFallback?.attemptSkippedReason ?? null;
      if (auditFallbackSkippedReason) {
        info.result.auditFallback = {
          ...info.result.auditFallback,
          used: false,
          skippedReason: auditFallbackSkippedReason,
          attemptSkippedReason: attemptFallbackSkippedReason,
        };
      }
      try {
        trackAuditDiagnostic(
          Promise.resolve(
            args.options?.onRejected?.({
              ...info,
              attemptFallbackSkippedReason,
              auditFallbackSkippedReason,
            }),
          ),
        ).catch(() => {});
      } catch { /* diagnostic failures cannot change the result */ }
    }
  }
}

// 内容不合规（不是"请求失败"）。这类失败换一个目标模型值得再试一次：
// 同一条提示词，一个模型只回 `Done.`，另一个可能老老实实写满九节。
const STRUCTURE_CODES = new Set([
  'CONTINUATION_STRUCTURE',
  'CONTINUATION_TOOL_OUTPUT',
  'CONTINUATION_TOO_LARGE',
  'SUMMARY_STRUCTURE_INVALID',
  'SUMMARY_FOREIGN_BILI_FORMAT',
  'CHECKPOINT_COVERAGE_INCOMPLETE',
  'EMPTY_SUMMARY',
  'CONSTRAINT_POLARITY_LOST',
]);

function isWindowError(error) {
  return isWindowOverflowError(error);
}
