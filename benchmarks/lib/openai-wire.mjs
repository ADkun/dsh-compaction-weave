import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { assertBudgetAvailable, recordBillingEvent } from './billing.mjs';
import { computeUsd, resolveHostModules } from './config.mjs';
import { atomicWriteFileSync } from './file-lock.mjs';

let cachedHost = null;

/**
 * Lazily load DeepSeek Harness host runtime modules (`cordis`, `dsh-session`, `dsh-llm`, etc.).
 */
export async function loadHostModules(explicitPath = null) {
  if (cachedHost && !explicitPath) return cachedHost;
  const hostMods = resolveHostModules(explicitPath);
  const req = createRequire(path.join(hostMods, '@deepseek-ai', 'dsh-session', 'package.json'));
  try {
    const undici = req('undici');
    if (undici?.EnvHttpProxyAgent && undici?.setGlobalDispatcher) {
      undici.setGlobalDispatcher(new undici.EnvHttpProxyAgent({ noProxy: '127.0.0.1,localhost' }));
    }
  } catch {
    // Undici optional when proxy dispatcher isn't needed
  }

  const [{ Context }, { Session }, { BlockAssembler }, pi, { BasicCompactionEngine }, { ToolResultPruner }] =
    await Promise.all([
      import(pathToFileURL(path.join(hostMods, '@deepseek-ai/cordis/lib/index.js'))),
      import(pathToFileURL(path.join(hostMods, '@deepseek-ai/dsh-session/lib/index.js'))),
      import(pathToFileURL(path.join(hostMods, '@deepseek-ai/dsh-llm/lib/index.js'))),
      import(pathToFileURL(path.join(hostMods, '@deepseek-ai/dsh-llm-pi-ai/lib/index.js'))),
      import(pathToFileURL(path.join(hostMods, '@deepseek-ai/dsh-compaction-basic/lib/index.js'))),
      import(pathToFileURL(path.join(hostMods, '@deepseek-ai/dsh-compaction-tool-result-pruner/lib/index.js'))),
    ]);

  cachedHost = { hostMods, Context, Session, BlockAssembler, pi, BasicCompactionEngine, ToolResultPruner };
  return cachedHost;
}

export function makeRedactor(apiKey) {
  if (!apiKey || apiKey.length <= 6) return (s) => String(s ?? '');
  return (s) => String(s ?? '').replaceAll(apiKey, '[REDACTED]');
}

export function resolveApiKey(apiKeyEnv) {
  const key = process.env[apiKeyEnv] ?? '';
  if (!key) {
    throw new Error(`Missing API key in environment variable "${apiKeyEnv}". Export ${apiKeyEnv}=<your-key> before running benchmarks.`);
  }
  return key;
}

/**
 * Parse OpenAI-compatible SSE or non-streaming JSON responses for usage & model text/tool calls.
 */
export function parseSseOrJson(text, contentType = '') {
  let streamed = '';
  let final = '';
  let rawUsage = null;
  let responseModel = null;
  let error = null;
  let finishReason = null;
  const toolCallNames = [];

  const mergeObj = (prev, next) => {
    const out = structuredClone(prev ?? {});
    for (const [k, v] of Object.entries(next ?? {})) {
      if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = mergeObj(out[k], v);
      else out[k] = v;
    }
    return out;
  };

  const consume = (ev) => {
    if (!ev || typeof ev !== 'object') return;
    const ch = ev.choices?.[0];
    if (typeof ch?.delta?.content === 'string') streamed += ch.delta.content;
    if (Array.isArray(ch?.delta?.tool_calls)) {
      for (const tc of ch.delta.tool_calls) if (tc?.function?.name) toolCallNames.push(tc.function.name);
    }
    if (typeof ch?.message?.content === 'string') final = ch.message.content;
    if (Array.isArray(ch?.message?.tool_calls)) {
      for (const tc of ch.message.tool_calls) if (tc?.function?.name) toolCallNames.push(tc.function.name);
    }
    if (ch?.finish_reason) finishReason = ch.finish_reason;
    const usage = ev.usage ?? ev.message?.usage ?? ev.response?.usage;
    if (usage && typeof usage === 'object') rawUsage = mergeObj(rawUsage, usage);
    const mod = ev.model ?? ev.message?.model ?? ev.response?.model;
    if (typeof mod === 'string') responseModel = mod;
    if (ev.error || ev.type === 'error') error = ev.error ?? ev.message ?? 'error';
  };

  const trimmed = String(text ?? '').trim();
  if (!contentType.includes('text/event-stream') && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    try { consume(JSON.parse(trimmed)); } catch {}
  } else {
    for (const frame of String(text ?? '').replaceAll('\r\n', '\n').split(/\n\n+/)) {
      const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (!data || data.trim() === '[DONE]') continue;
      try { consume(JSON.parse(data)); } catch {}
    }
  }
  return { rawUsage, responseModel, error, finishReason, toolCallNames, outputText: streamed || final };
}

export function normUsage(raw, adapterUsage) {
  const num = (o, paths) => {
    for (const p of paths) {
      let cur = o;
      for (const k of p) cur = cur?.[k];
      if (typeof cur === 'number' && Number.isFinite(cur)) return cur;
    }
    return null;
  };
  const input =
    num(raw, [['prompt_tokens'], ['input_tokens']]) ??
    (adapterUsage ? (adapterUsage.inputTokens ?? 0) + (adapterUsage.cacheReadTokens ?? 0) + (adapterUsage.cacheWriteTokens ?? 0) : null);
  const output = num(raw, [['completion_tokens'], ['output_tokens']]) ?? adapterUsage?.outputTokens ?? null;
  const cached =
    num(raw, [
      ['prompt_tokens_details', 'cached_tokens'],
      ['prompt_cache_hit_tokens'],
      ['cached_tokens'],
      ['input_tokens_details', 'cached_tokens'],
      ['cache_read_input_tokens'],
    ]) ??
    adapterUsage?.cacheReadTokens ??
    0;
  const cacheWrite =
    num(raw, [['prompt_tokens_details', 'cache_write_tokens'], ['input_tokens_details', 'cache_write_tokens'], ['cache_creation_input_tokens']]) ??
    adapterUsage?.cacheWriteTokens ??
    0;
  const reasoning = num(raw, [['completion_tokens_details', 'reasoning_tokens'], ['output_tokens_details', 'reasoning_tokens']]) ?? 0;
  return {
    inputTokens: input,
    cachedInputTokens: cached,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    reasoningTokens: reasoning,
    cacheHitRate: input > 0 ? Math.round((cached / input) * 10000) / 10000 : null,
  };
}

const UNSUPPORTED_REASONING_RE = /reasoning_effort|reasoning.*(?:unsupported|unknown|unrecognized|not allowed|invalid)/i;

/**
 * Create an isolated loopback wire proxy forwarding to any OpenAI-compatible upstream `modelSpec.baseUrl`.
 * Records exact token/cache curves, optional USD cost, strips unsupported `reasoning_effort`, and signals 429 rate limits.
 */
export function createOpenAiWire({
  benchId,
  taskId,
  modelSpec,
  armName,
  apiKey,
  runDir = null,
  budget = null,
  redact = makeRedactor(apiKey),
  onRateLimit = null,
  fetchImpl = globalThis.fetch,
}) {
  const wireCalls = [];
  const inflight = new Set();
  const stripReasoningModels = new Set();
  let currentPhase = 'chat';

  const setPhase = (phase) => { currentPhase = phase; };
  const flushWire = async () => {
    while (inflight.size) await Promise.allSettled([...inflight]);
  };

  const baseUpstream = String(modelSpec.baseUrl).replace(/\/+$/, '');

  async function dispatch({ method = 'POST', url = '/chat/completions', headers = {}, body = '', streamTo = null } = {}) {
    let targetPath = url || '/chat/completions';
    const prefixMatch = /^\/r\/([^/]+)(\/.*)$/.exec(targetPath);
    if (prefixMatch) targetPath = prefixMatch[2];
    if (targetPath.startsWith('/v1/')) targetPath = targetPath.slice(3);
    if (!targetPath.startsWith('/')) targetPath = '/' + targetPath;

    let doneResolve;
    const donePromise = new Promise((r) => { doneResolve = r; });
    inflight.add(donePromise);

    const capturedPhase = currentPhase;
    const started = performance.now();
    let ttftMs = null;

    try {
      let reqBuf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
      let reqText = reqBuf.toString('utf8');
      let parsedReq = null;
      try { parsedReq = JSON.parse(reqText); } catch {}

      if (runDir && budget) {
        try {
          assertBudgetAvailable(runDir, budget);
        } catch (budgetErr) {
          const errBody = JSON.stringify({ error: { message: budgetErr.message, code: budgetErr.code } });
          if (streamTo) {
            streamTo.writeHead(429, { 'content-type': 'application/json' });
            streamTo.end(errBody);
          }
          return { status: 429, headers: { 'content-type': 'application/json' }, bodyText: errBody };
        }
      }

      const reqModel = parsedReq?.model ?? modelSpec.model;
      if (
        parsedReq &&
        typeof parsedReq === 'object' &&
        (modelSpec.reasoningEffort === 'none' || stripReasoningModels.has(reqModel))
      ) {
        let mutated = false;
        if ('reasoning_effort' in parsedReq) { delete parsedReq.reasoning_effort; mutated = true; }
        if ('reasoning' in parsedReq) { delete parsedReq.reasoning; mutated = true; }
        if (mutated) {
          reqText = JSON.stringify(parsedReq);
          reqBuf = Buffer.from(reqText, 'utf8');
        }
      }

      const upstreamUrl = `${baseUpstream}${targetPath}`;
      const fwdHeaders = {};
      for (const [k, v] of Object.entries(headers)) {
        const kl = k.toLowerCase();
        if (['host', 'content-length', 'connection', 'x-acp-session'].includes(kl)) continue;
        fwdHeaders[k] = v;
      }
      if (apiKey) fwdHeaders['authorization'] = `Bearer ${apiKey}`;

      const respChunks = [];
      let status = null;
      let contentType = '';
      let outHeaders = {};
      let fetchError = null;
      try {
        const upResp = await fetchImpl(upstreamUrl, {
          method,
          headers: fwdHeaders,
          body: reqBuf.length ? reqBuf : undefined,
          signal: AbortSignal.timeout(210000),
        });
        status = upResp.status;
        contentType = upResp.headers?.get?.('content-type') ?? upResp.headers?.['content-type'] ?? '';
        if (upResp.headers && typeof upResp.headers.entries === 'function') {
          for (const [k, v] of upResp.headers.entries()) {
            if (['transfer-encoding', 'content-length', 'content-encoding'].includes(k.toLowerCase())) continue;
            outHeaders[k] = v;
          }
        } else if (contentType) {
          outHeaders['content-type'] = contentType;
        }
        if (streamTo) streamTo.writeHead(status, outHeaders);
        const reader = upResp.body?.getReader?.();
        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (ttftMs === null) ttftMs = Math.round(performance.now() - started);
            respChunks.push(Buffer.from(value));
            if (streamTo) streamTo.write(value);
          }
        } else if (typeof upResp.text === 'function') {
          const txt = await upResp.text();
          ttftMs = Math.round(performance.now() - started);
          const buf = Buffer.from(txt, 'utf8');
          respChunks.push(buf);
          if (streamTo && buf.length) streamTo.write(buf);
        }
      } catch (err) {
        fetchError = err;
      }

      const respText = Buffer.concat(respChunks).toString('utf8');
      if (status === 400 && UNSUPPORTED_REASONING_RE.test(respText)) {
        stripReasoningModels.add(reqModel);
      }
      if (status === 429) {
        if (runDir) {
          try {
            atomicWriteFileSync(
              path.join(runDir, 'rate-limit-signal.json'),
              JSON.stringify({ at: Date.now(), modelId: modelSpec.id, model: reqModel, benchId, taskId }),
            );
          } catch {}
        }
        try { onRateLimit?.({ modelId: modelSpec.id, model: reqModel, status }); } catch {}
      }

      const parsedResp = parseSseOrJson(respText, contentType);
      const usage = normUsage(parsedResp.rawUsage);
      const usd = computeUsd(usage, modelSpec.pricing);
      const usedFallbackRoute = Boolean(modelSpec.fallbackModel && reqModel === modelSpec.fallbackModel);
      const ms = Math.round(performance.now() - started);

      const errMsg = fetchError
        ? redact(fetchError.message).slice(0, 300)
        : parsedResp.error
          ? redact(JSON.stringify(parsedResp.error)).slice(0, 300)
          : status >= 400
            ? redact(respText).slice(0, 300)
            : null;

      const callRecord = {
        benchId,
        taskId,
        modelId: modelSpec.id,
        model: reqModel,
        arm: armName,
        phase: capturedPhase,
        modelRouteUsed: reqModel,
        responseModel: parsedResp.responseModel,
        usedFallbackRoute,
        status: status ?? (fetchError ? 502 : null),
        reqBytes: reqBuf.length,
        msgCount: (parsedReq?.messages ?? parsedReq?.input ?? []).length,
        tools: (parsedReq?.tools ?? []).map((t) => t.function?.name ?? t.name),
        toolCallNames: parsedResp.toolCallNames,
        usage,
        usd,
        ttftMs,
        ms,
        error: errMsg,
      };
      wireCalls.push(callRecord);

      if (runDir) {
        recordBillingEvent(runDir, {
          benchId,
          taskId,
          modelId: modelSpec.id,
          model: reqModel,
          arm: armName,
          phase: capturedPhase,
          usedFallbackRoute,
          inputTokens: usage.inputTokens ?? 0,
          cachedInputTokens: usage.cachedInputTokens ?? 0,
          cacheWriteTokens: usage.cacheWriteTokens ?? 0,
          outputTokens: usage.outputTokens ?? 0,
          usd,
          status: callRecord.status,
          ms,
        });
      }

      if (fetchError) {
        const errBody = JSON.stringify({ error: { message: redact(fetchError.message) } });
        if (streamTo && !streamTo.headersSent) {
          streamTo.writeHead(502, { 'content-type': 'application/json' });
          streamTo.end(errBody);
        }
        return { status: 502, headers: { 'content-type': 'application/json' }, bodyText: errBody };
      }
      if (streamTo && !streamTo.destroyed) {
        streamTo.end();
      }
      return { status: status ?? 200, headers: outHeaders, bodyText: respText };
    } finally {
      doneResolve();
      inflight.delete(donePromise);
    }
  }

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    await dispatch({
      method: req.method,
      url: req.url || '/chat/completions',
      headers: req.headers,
      body: Buffer.concat(chunks),
      streamTo: res,
    });
  });

  return {
    wireCalls,
    stripReasoningModels,
    setPhase,
    flushWire,
    dispatch,
    async listen() {
      const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
      return port;
    },
    close() {
      try { server.closeAllConnections?.(); } catch {}
      try { server.close(); } catch {}
    },
  };
}

export function createOpenAiPiAdapter(host, baseURL, modelSpec, { apiKey, redact }, loggerWarn = () => {}) {
  const { pi } = host;
  let adapter;
  const cleanups = [];
  const reg = { replace() {} };
  const reasoningEfforts = modelSpec.reasoningEffort === 'none'
    ? undefined
    : { low: 'low', medium: 'medium', high: 'high' };

  const models = [modelSpec.model, modelSpec.fallbackModel].filter(Boolean).map((id) => ({
    id,
    name: id,
    contextWindow: modelSpec.contextWindow,
    maxTokens: modelSpec.maxTokens,
    input: ['text', 'image'],
    ...(reasoningEfforts ? { reasoningEfforts } : {}),
  }));

  const providers = {
    bench: {
      displayName: modelSpec.label ?? modelSpec.id,
      api: 'openai-completions',
      baseURL,
      apiKeyEnv: 'BENCH_RUNTIME_API_KEY',
      streamIdleTimeoutMs: 240000,
      models,
    },
  };
  pi.apply({
    fiber: { entry: { options: { id: 'open-bench-' + randomUUID().slice(0, 8) } } },
    inject() {}, on() {}, emit() {},
    effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d); },
    get: (n) => (n === 'credentials' ? {
      async resolve(ref) { return String(ref) === 'BENCH_RUNTIME_API_KEY' ? { value: apiKey } : undefined; },
      async readRecord() {}, async listRecords() { return []; },
    } : undefined),
    waterfall(_e, _r, h) { return h; },
    logger: { warn: (...a) => loggerWarn(redact(a.join(' '))), error: (...a) => loggerWarn(redact(a.join(' '))) },
    llm: {
      registerAdapter(_r, a) { adapter = a; return reg; },
      registerConfigurableProviders() { return reg; },
      registerModelDiscovery() { return reg; },
    },
  }, pi.Config({ providers }));
  return { adapter, dispose: () => cleanups.reverse().forEach((d) => { try { d(); } catch {} }) };
}

const TRANSIENT_RE = /RATE_LIMIT|QUOTA|TIMEOUT|SERVER|TRANSPORT|ECONNRESET|ETIMEDOUT|502|503|530|429|capacity|temporarily|Upstream|upstream_error|ABORTED|ended before/i;
const BUDGET_ERR_RE = /BUDGET_HARD_STOP/i;

export async function callModelWithRetry(
  host,
  adapter,
  params,
  { maxAttempts = 6, modelSpec, sessionOverrides = {}, stripReasoningModels = null } = {},
) {
  const { BlockAssembler } = host;
  let lastErr = null;
  let activeModel = sessionOverrides.model ?? params.model ?? modelSpec.model;
  let activeSessionId = sessionOverrides.sessionId ?? params.sessionId;
  let protocolErrors = 0;
  const strippedInCall = new Set();

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let errText = '';
    let shouldRetryImmediate = false;
    const reqParams = {
      ...params,
      sessionId: activeSessionId,
      model: activeModel,
      signal: AbortSignal.timeout(240000),
    };
    if (
      modelSpec.reasoningEffort === 'none' ||
      stripReasoningModels?.has(activeModel) ||
      reqParams.reasoningEffort === 'none'
    ) {
      delete reqParams.reasoningEffort;
    }

    try {
      const asm = new BlockAssembler();
      for await (const ev of adapter.stream(reqParams)) {
        asm.push(ev);
      }
      const hasNonEmptyText = asm.blocks().some((b) => b.type === 'text' && b.text.trim().length > 0);
      const isChatMaxTokens =
        (params.purpose === 'chat' || params.purpose === 'judge') &&
        (asm.finish?.kind === 'max-tokens' || /max-tokens/i.test(asm.finish?.failure?.message ?? '')) &&
        hasNonEmptyText;
      if (asm.finish?.kind === 'stop' || asm.finish?.kind === 'tool-calls' || isChatMaxTokens) {
        return {
          asm,
          modelUsed: activeModel,
          usedFallbackRoute: Boolean(modelSpec.fallbackModel && activeModel === modelSpec.fallbackModel),
          attempts: attempt,
          protocolErrors,
          truncatedByMaxTokens: Boolean(isChatMaxTokens),
        };
      }
      const msg = asm.finish?.failure?.message ?? asm.finish?.kind ?? 'UNKNOWN_FINISH';
      const code = asm.finish?.failure?.code ?? 'INCOMPLETE';
      lastErr = Object.assign(new Error(msg), { code });
      errText = code + ' ' + msg;
      if (UNSUPPORTED_REASONING_RE.test(errText) && stripReasoningModels && !strippedInCall.has(activeModel)) {
        stripReasoningModels.add(activeModel);
        strippedInCall.add(activeModel);
        shouldRetryImmediate = true;
      } else {
        if (/400|invalid_request|reasoning_content|bad_request/i.test(errText) && !BUDGET_ERR_RE.test(errText)) {
          protocolErrors += 1;
        }
        if (BUDGET_ERR_RE.test(errText)) throw lastErr;
        if (!TRANSIENT_RE.test(errText)) break;
      }
    } catch (e) {
      lastErr = e;
      errText = (e.code ?? '') + ' ' + (e.message ?? '');
      if (BUDGET_ERR_RE.test(errText)) throw e;
      if (UNSUPPORTED_REASONING_RE.test(errText) && stripReasoningModels && !strippedInCall.has(activeModel)) {
        stripReasoningModels.add(activeModel);
        strippedInCall.add(activeModel);
        shouldRetryImmediate = true;
      } else {
        if (/400|invalid_request|reasoning_content|bad_request/i.test(errText)) {
          protocolErrors += 1;
        }
        if (!TRANSIENT_RE.test(errText)) break;
      }
    }

    if (shouldRetryImmediate) continue;
    if (attempt >= 2 && modelSpec.fallbackModel && activeModel !== modelSpec.fallbackModel) {
      activeModel = modelSpec.fallbackModel;
      sessionOverrides.model = activeModel;
    }
    const baseDelay = Math.min(2000 * Math.pow(2, attempt - 1), 30000);
    const jitter = Math.floor(Math.random() * 500);
    await new Promise((r) => setTimeout(r, baseDelay + jitter));
  }
  if (lastErr) lastErr.protocolErrors = protocolErrors;
  throw lastErr ?? Object.assign(new Error('Model call failed'), { protocolErrors });
}
