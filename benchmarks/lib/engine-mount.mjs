import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT } from './config.mjs';

let weaveMod = null;
async function loadWeaveModules() {
  if (weaveMod) return weaveMod;
  const [engineMod, configMod, meterMod, toolsMod] = await Promise.all([
    import(pathToFileURL(path.join(PROJECT_ROOT, 'lib/engine.js'))),
    import(pathToFileURL(path.join(PROJECT_ROOT, 'lib/config.js'))),
    import(pathToFileURL(path.join(PROJECT_ROOT, 'lib/meter.js'))),
    import(pathToFileURL(path.join(PROJECT_ROOT, 'lib/tools.js'))),
  ]);
  weaveMod = {
    Engine: engineMod.WeaveCompactionEngine,
    resolveConfig: configMod.resolveConfig,
    resolveCompactSpec: configMod.resolveCompactSpec,
    meter: meterMod,
    registerHistoryTools: toolsMod.registerHistoryTools,
  };
  return weaveMod;
}

const HOST_CHARS_PER_TOKEN = 4;
const HOST_BLOCK_OVERHEAD = 4;
const HOST_ROLE_OVERHEAD = 4;

/**
 * Full-content-block heuristic token counter aligned across all engines.
 * Counts `text`, `reasoning`/`thinking`, `tool-call` (`name` + serialized `arguments`), and `toolResult`.
 */
export function estimateFullMessageTokens(msg) {
  if (!msg || typeof msg !== 'object') return 0;
  const content = msg.content;
  if (msg.role === 'system') {
    const blocks = Array.isArray(content) ? content : [];
    if (blocks.length === 0) {
      const s = typeof content === 'string' ? content : '';
      return s ? Math.ceil(s.length / HOST_CHARS_PER_TOKEN) + HOST_ROLE_OVERHEAD : 0;
    }
    let chars = 0;
    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue;
      chars += b.type === 'text' ? String(b.text ?? '').length : JSON.stringify(b).length;
    }
    return Math.ceil(chars / HOST_CHARS_PER_TOKEN) + HOST_ROLE_OVERHEAD;
  }
  if (!Array.isArray(content)) {
    const s = typeof content === 'string' ? content : JSON.stringify(content ?? '');
    const body = s.length === 0 ? 0 : Math.ceil(s.length / HOST_CHARS_PER_TOKEN) + HOST_BLOCK_OVERHEAD;
    return body + HOST_ROLE_OVERHEAD;
  }
  let tokens = 0;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') {
      tokens += Math.ceil(String(block.text ?? '').length / HOST_CHARS_PER_TOKEN) + HOST_BLOCK_OVERHEAD;
    } else if (block.type === 'reasoning' || block.type === 'thinking') {
      const rt = block.text ?? block.thinking ?? block.reasoning ?? '';
      tokens += Math.ceil(String(rt).length / HOST_CHARS_PER_TOKEN) + HOST_BLOCK_OVERHEAD;
    } else if (block.type === 'tool-call' || block.type === 'toolCall' || block.type === 'tool_use') {
      const name = typeof block.name === 'string'
        ? block.name
        : (typeof block.toolName === 'string' ? block.toolName : '');
      const rawArgs = block.arguments ?? block.args ?? block.input ?? '';
      const argsStr = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);
      tokens +=
        Math.ceil(name.length / HOST_CHARS_PER_TOKEN) +
        Math.ceil(argsStr.length / HOST_CHARS_PER_TOKEN) +
        HOST_BLOCK_OVERHEAD;
    } else {
      tokens += Math.ceil(JSON.stringify(block).length / HOST_CHARS_PER_TOKEN) + HOST_BLOCK_OVERHEAD;
    }
  }
  return tokens + HOST_ROLE_OVERHEAD;
}

/**
 * Mount one isolated compaction arm (`uncompressed`, `dsh-basic`, `weave`, or `weave-session-memory`).
 */
export async function mountArmEngine({
  host,
  armName,
  scratchDir,
  modelSpec,
  effectiveWindow = 200000,
  maxTokens = 16384,
  thresholdRatio,
  retainRatio,
  llmCtxObj,
  redact = (s) => String(s ?? ''),
  diagnostics = [],
  weaveOverrides = {},
}) {
  const registeredTools = new Map();
  let engine = null;
  let cordisRoot = null;
  let policySpec = null;

  const meterFn = {
    measure(s) {
      const nodes = s.surface.nodes.map((seq) => {
        const t = estimateFullMessageTokens(s.deriveEventMessage(s.eventAt(seq)));
        return { seq, tokens: t, heuristicTokens: t };
      });
      const totalTokens = nodes.reduce((n, x) => n + x.tokens, 0);
      return { nodes, totalTokens, surfaceTokens: totalTokens };
    },
    estimateMessage(msg) {
      return estimateFullMessageTokens(msg);
    },
  };

  if (armName === 'uncompressed') {
    return {
      armName,
      engine: null,
      cordisRoot: null,
      registeredTools,
      meterFn,
      contextWindow: modelSpec.contextWindow,
      thresholdTokens: null,
      retainTokens: null,
    };
  }

  const contextWindow = Math.min(modelSpec.contextWindow ?? effectiveWindow, effectiveWindow);

  if (armName === 'dsh-basic') {
    const { BasicCompactionEngine, Context, ToolResultPruner } = host;
    const headroomTokens = 65536;
    cordisRoot = new Context();
    const mounting = cordisRoot.plugin({
      name: 'open-bench-dsh-basic',
      async apply(ctx) {
        ctx.provide('llm', llmCtxObj);
        ctx.provide('sessions', { async flush() {} });
        ctx.provide('tokenMeter', meterFn);
        ctx.plugin(ToolResultPruner, { thresholdChars: 8192, headChars: 4096, tailChars: 1024 });
        ctx.plugin(BasicCompactionEngine, {
          auto: false,
          thresholdRatio,
          headroomTokens,
          retainRatio,
          compactionRetries: 2,
          maxOverflowRetries: 1,
        });
      },
    });
    await mounting.await();
    engine = cordisRoot.get('compaction');
    assert.ok(engine, 'BasicCompactionEngine mounted');
    const msgBudget = contextWindow - maxTokens;
    const pressureBudget = msgBudget - headroomTokens;
    policySpec = {
      thresholdTokens: Math.floor(Math.min(contextWindow * thresholdRatio, pressureBudget)),
      retainTokens: Math.floor(msgBudget * retainRatio),
    };
    return {
      armName,
      engine,
      cordisRoot,
      registeredTools,
      meterFn,
      contextWindow,
      thresholdTokens: policySpec.thresholdTokens,
      retainTokens: policySpec.retainTokens,
    };
  }

  if (armName === 'weave' || armName === 'weave-session-memory' || armName.startsWith('weave-')) {
    const weave = await loadWeaveModules();
    const useSessionMemory = armName === 'weave-session-memory' || weaveOverrides.sessionMemoryEnabled === true;
    const { config: policy } = weave.resolveConfig({
      archiveDir: path.join(scratchDir, 'archive'),
      thresholdRatio,
      retainRatio,
      summaryTimeoutMs: 180000,
      summaryRetryCount: 2,
      summaryRetryDelayMs: 1000,
      ...(useSessionMemory ? { sessionMemoryEnabled: true } : {}),
      ...weaveOverrides,
    });
    policySpec = weave.resolveCompactSpec(policy, contextWindow, maxTokens);
    const toolApi = {
      register(spec) { registeredTools.set(spec.name, spec); },
    };
    const listeners = new Map();
    const emit = (ev, ...args) => {
      for (const fn of listeners.get(ev) ?? []) {
        try { fn(...args); } catch {}
      }
    };
    const wCtx = {
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      emit,
      provide() {},
      get(n) { return n === 'tools' ? toolApi : undefined; },
      logger: {
        info(m) { diagnostics.push('[info] ' + redact(String(m))); },
        warn(m) { diagnostics.push('[warn] ' + redact(String(m))); },
      },
      sessions: { async flush() {} },
      tokenMeter: meterFn,
      llm: llmCtxObj,
      tools: toolApi,
    };
    engine = new weave.Engine(wCtx, policy);
    engine.historyToolsAvailable = weave.registerHistoryTools(wCtx, policy, engine.archive);
    assert.equal(engine.historyToolsAvailable, true);
    return {
      armName,
      engine,
      cordisRoot,
      registeredTools,
      meterFn,
      contextWindow,
      thresholdTokens: policySpec.thresholdTokens,
      retainTokens: policySpec.retainTokens,
      emit,
    };
  }

  throw new Error(`Unknown armName: ${armName}`);
}
