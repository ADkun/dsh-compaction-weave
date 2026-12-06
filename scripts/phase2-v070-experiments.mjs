// Phase 2 v0.7.0 bounded optimization experiment & paired live-test harness.
// Excluded from package.json release files. Zero external runtime dependencies.
// Usage:
//   node scripts/phase2-v070-experiments.mjs --offline
//   node scripts/phase2-v070-experiments.mjs --self-test
//   node scripts/phase2-v070-experiments.mjs --live --allow-paid-eval

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { selectCachePreservingRange } from '../lib/cache-policy.js';
import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { CompactionArchive, HISTORY_TOOLS } from '../lib/history.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import {
  DEFAULT_PERSISTED_OUTPUT_CATEGORY_THRESHOLDS,
  PERSISTED_OUTPUT_CATEGORY_CANDIDATE_CHARS,
  classifyPersistedOutputCategory,
  commitPersistedOutput,
  planPersistedOutput,
} from '../lib/persisted-output.js';
import { COMPACTION_TOOL_NAME } from '../lib/proactive.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { preservedForSource } from '../lib/region.js';
import { withStageTraceContext } from '../lib/stage-trace.js';
import { registerHistoryTools } from '../lib/tools.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';

const EN_HEADINGS = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);

function makeMockSummaryText(goalLine = 'Preserve exact constraints.', bodyChars = 1400) {
  const perSection = Math.max(40, Math.floor((bodyChars - 220) / 7));
  const filler = 'Retained progress and verified workspace state cleanly. '.repeat(Math.ceil(perSection / 56)).slice(0, perSection);
  return EN_HEADINGS.map((h, idx) => {
    if (idx === 3) return `${h}\n[filled by engine]`;
    if (idx === 0) return `${h}\n${goalLine}`;
    return `${h}\n${filler}`;
  }).join('\n\n');
}

function percentile(values, q) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1));
  return sorted[idx];
}

function createHarnessSession({
  root,
  extraConfig = {},
  windowTokens = 128000,
  thresholdRatio = 0.8,
  streamHandler = null,
  toolSet = null,
} = {}) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const calls = [];
  const hooks = new Map();
  const waterfallHooks = new Map();
  const headerTools = toolSet ?? [
    { name: 'history_list', description: 'List archived spans.' },
    { name: 'history_read', description: 'Read archived span slice.' },
    { name: 'history_search', description: 'Search archived spans.' },
    { name: 'context_compact', description: 'Trigger compaction.' },
  ];

  const session = {
    id: `exp-${randomUUID()}`,
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({
      config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 4096 },
      tools: headerTools,
    }),
    toolHistory: () => [],
    deriveEventMessage(event) {
      if (!event) return undefined;
      if (event.type === 'assistant/message') return event.data.message;
      if (event.type === 'tool/result') {
        const msg = event.data.message;
        return {
          role: 'tool',
          toolCallId: msg.toolCallId,
          content: msg.content,
          ...(msg.isError ? { isError: true } : {}),
        };
      }
      if (event.type === 'system/message') return event.data.message;
      if (event.type === 'user/message') return event.data;
      return undefined;
    },
    append(type, data, options = {}) {
      const event = {
        seq: events.length,
        type,
        time: options.time ?? Date.now(),
        data,
        ...(Array.isArray(options.sourceEventSeqs) ? { sourceEventSeqs: [...options.sourceEventSeqs] } : {}),
      };
      events.push(event);
      const op = options.surfaceOp;
      if (op?.op === 'replace') {
        const start = surface.nodes.indexOf(op.startSeq);
        const end = surface.nodes.indexOf(op.endSeq);
        if (start < 0 || end < start) throw new Error(`Invalid replace span ${op.startSeq}..${op.endSeq}`);
        surface.nodes.splice(start, end - start + 1, event.seq);
        surface.replaceGeneration += 1;
      } else if (op === 'append' || op?.op === 'append') {
        surface.nodes.push(event.seq);
      }
      return event;
    },
  };

  const emitHook = async (name, ...args) => {
    const fn = hooks.get(name);
    if (typeof fn === 'function') return fn(...args);
    return undefined;
  };

  const addSystem = (text) =>
    session.append(
      'system/message',
      { message: { id: randomUUID(), role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } } },
      { surfaceOp: 'append' },
    );

  const addUser = (text, kind = 'user') =>
    session.append(
      'user/message',
      { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind } },
      { surfaceOp: 'append' },
    );

  const addAssistant = (text) =>
    session.append(
      'assistant/message',
      {
        message: {
          id: randomUUID(),
          role: 'assistant',
          content: [{ type: 'text', text }],
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
        },
      },
      { surfaceOp: 'append' },
    );

  const addCheckpoint = (text) => {
    const reqText = 'Maintain exact constraints.';
    const origEvent = session.append(
      'user/message',
      { id: randomUUID(), role: 'user', content: [{ type: 'text', text: reqText }], source: { kind: 'user' } },
    );
    const cpId = `cp-${randomUUID().slice(0, 8)}`;
    const cpSeq = events.length;
    const summarySeq = cpSeq + 1;
    session.append(
      'user/message',
      {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: {
          kind: 'compact-checkpoint',
          compactionId: cpId,
          preserved: preservedForSource([{ seq: origEvent.seq, blocks: origEvent.data.content }]),
          progressFacts: { version: 2, sources: [] },
        },
      },
      { surfaceOp: 'append' },
    );
    session.append('compaction/summary', { compactionId: cpId, shadowedSeqs: [origEvent.seq] });
    return events[cpSeq];
  };

  const addToolPair = (toolName, target, body, { isError = false } = {}) => {
    const callId = `call-${randomUUID()}`;
    const argsObj = toolName === 'bash' ? { command: target } : { path: target };
    const callEvent = session.append('tool/call', { callId, name: toolName, arguments: JSON.stringify(argsObj) });
    session.append(
      'assistant/message',
      {
        message: {
          id: randomUUID(),
          role: 'assistant',
          content: [{ type: 'tool-call', callId, toolName, args: argsObj }],
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
        },
      },
      { surfaceOp: 'append' },
    );
    const resultEvent = session.append(
      'tool/result',
      {
        message: {
          role: 'tool',
          toolCallId: callId,
          content: [{ type: 'text', text: body }],
          ...(isError ? { isError: true } : {}),
          source: { kind: 'tool-result', callId },
        },
      },
      { surfaceOp: 'append', sourceEventSeqs: [callEvent.seq] },
    );
    return { callEvent, resultEvent };
  };

  const measure = () => {
    const nodes = surface.nodes.map((seq) => ({
      seq,
      tokens: approxTokens(blocksToText(session.deriveEventMessage(events[seq])?.content)),
    }));
    return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
  };

  const ctx = {
    on(name, fn) {
      if (name === 'compaction/summary-error') waterfallHooks.set(name, fn);
      else hooks.set(name, fn);
    },
    provide() {},
    async waterfall(name, payload, fallback) {
      const handler = waterfallHooks.get(name);
      return handler ? await handler(payload, fallback) : fallback();
    },
    logger: { info() {}, warn() {} },
    sessions: { async flush() { return true; } },
    tokenMeter: { measure },
    llm: {
      async resolveModelInfo() {
        return { contextWindow: windowTokens, maxOutputTokens: 8192 };
      },
      async *stream(opts) {
        calls.push(opts);
        if (streamHandler) {
          const out = await streamHandler(opts, calls.length);
          if (out && typeof out === 'object' && out.error) throw out.error;
          const text = typeof out === 'string' ? out : (out?.text ?? makeMockSummaryText());
          const inTok = out?.inputTokens ?? 2000;
          const outTok = out?.outputTokens ?? approxTokens(text);
          yield { type: 'text-delta', text };
          yield { type: 'usage', usage: { inputTokens: inTok, outputTokens: outTok, totalTokens: inTok + outTok } };
          yield { type: 'finish', kind: 'stop' };
          return;
        }
        const text = makeMockSummaryText();
        yield { type: 'text-delta', text };
        yield { type: 'usage', usage: { inputTokens: 2000, outputTokens: 450, totalTokens: 2450 } };
        yield { type: 'finish', kind: 'stop' };
      },
    },
  };

  const config = resolveConfig({
    archiveDir: join(root, 'archive'),
    language: 'en',
    auto: true,
    windowFallback: windowTokens,
    thresholdRatio,
    minimumReductionRatio: 0.2,
    headroomTokens: 4000,
    retainRatio: 0.12,
    maxTokens: 8192,
    preserveRecentUserTokens: 4096,
    summaryInputMaxBytes: 512000,
    summaryRetryCount: 1,
    summaryRetryDelayMs: 0,
    auditEnabled: false,
    postCompactReinjectEnabled: false,
    observationMaskingEnabled: false,
    persistedOutputEnabled: true,
    ...extraConfig,
  }).config;

  const engine = new WeaveCompactionEngine(ctx, config);
  engine.historyToolsAvailable = true;
  const inbox = { nextStep: [], nextTurn: [] };
  const agent = {
    session,
    inbox,
    status: 'idle',
    options: { provider: 'deepseek', model: 'deepseek-chat', tools: headerTools },
    runMaintenance: (fn) => fn(new AbortController().signal),
  };

  return {
    session,
    surface,
    agent,
    engine,
    calls,
    emitHook,
    measure,
    addSystem,
    addUser,
    addAssistant,
    addCheckpoint,
    addToolPair,
  };
}

export function computeUntouchedPrefixMetrics(beforeNodes, beforeMeasurement, cpIdx, selectedRange) {
  const nodes = Array.isArray(beforeNodes) ? beforeNodes : [];
  const priced = Array.isArray(beforeMeasurement?.nodes) ? beforeMeasurement.nodes : [];
  const startIdx = selectedRange ? nodes.indexOf(selectedRange.start) : -1;
  const prefixEndIdx = startIdx > 0 ? startIdx : (cpIdx >= 0 ? cpIdx + 1 : 0);
  const prefixTokensBefore =
    prefixEndIdx > 0 ? priced.slice(0, prefixEndIdx).reduce((s, n) => s + (n?.tokens ?? 0), 0) : 0;
  return { startIdx, prefixEndIdx, prefixTokensBefore };
}

// ── Experiment 1: Single-Span Auto Dynamic Checkpoint Estimate (80 trajectories) ─

export async function runExperiment1Offline(count = 80) {
  const root = mkdtempSync(join(tmpdir(), 'weave-exp1-'));
  try {
    const rejectCounts = {};
    let baselineSelected = 0;
    let dynamicSelected = 0;
    let baselinePrefixRetainedTokens = 0;
    let dynamicPrefixRetainedTokens = 0;
    let dynamicAttempted = 0;
    let dynamicFallbacks = 0;
    let dynamicBudgetRejections = 0;
    let baselineBilledTokens = 0;
    let dynamicBilledTokens = 0;

    for (let i = 0; i < count; i += 1) {
      const scenarioType = i % 10; // 0..6 regular single-span post-cp, 7=retired-prefix, 8=checkpoint-cap, 9=unbalanced
      const cpCount = scenarioType === 8 ? 4 : (scenarioType === 9 ? 2 : (1 + (i % 3)));
      const postCpMsgs = 4 + (i % 5);
      const quoteSizeChars = 280 + (i % 4) * 140;
      const msgSizeTokens = 2800 + (i % 5) * 750;
      const proseChars = i % 23 === 0 ? 7200 : 1450; // Occasional verbose tail to stress dynamic fallback gate

      // Run attribution + baseline vs dynamic in isolated sessions
      const runArm = async (dynamicEstimate) => {
        const armRoot = join(root, `arm-${i}-${dynamicEstimate ? 'dyn' : 'base'}`);
        const traceEvents = [];
        const h = createHarnessSession({
          root: armRoot,
          windowTokens: 52000,
          thresholdRatio: 0.55,
          extraConfig: {
            maxTokens: 8192,
            preserveRecentUserTokens: 4096,
            retainRatio: 0.15,
            cacheMaxCheckpoints: 4,
            cacheMinSavingsTokens: 2048,
            minimumReductionRatio: 0.2,
          },
          streamHandler: () => ({
            text: makeMockSummaryText(`Req-${i}: keep integers accurate.`, proseChars),
          }),
        });
        h.engine._dynamicCheckpointEstimateOverride = dynamicEstimate;
        h.addSystem('System instructions.');

        // Prior checkpoints in warm prefix
        for (let c = 0; c < cpCount; c += 1) {
          if (scenarioType === 9 && c === cpCount - 1) {
            // Unclosed tool-call right before latest checkpoint boundary whose result lands after it
            h.session.append(
              'assistant/message',
              {
                message: {
                  id: randomUUID(),
                  role: 'assistant',
                  content: [{ type: 'tool-call', callId: `split-${i}`, toolName: 'read_file', args: { path: 'a.js' } }],
                  source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
                },
              },
              { surfaceOp: 'append' },
            );
          }
          h.addCheckpoint(`## 1. Primary Request and Intent\nKeep invariants batch ${c}.\n## 6. All User Messages\n1. Req-${i}: keep integers accurate.\n` + 'x'.repeat(2200));
          if (scenarioType === 7 && c === 0) {
            // Kept in prefix before latest checkpoint, then cancelled after latest checkpoint -> triggers retired-prefix!
            h.addUser('Earlier requirement: use legacy API v1.');
          } else {
            h.addUser(`Req-${i}: keep integers accurate.`);
          }
          h.addAssistant('Understood. '.repeat(260));
        }
        if (scenarioType === 7) {
          h.addUser('Cancel earlier requirement: switch to API v2 instead.');
        }

        // Open post-checkpoint work
        if (scenarioType === 9) {
          h.session.append(
            'tool/result',
            {
              message: {
                role: 'tool',
                toolCallId: `split-${i}`,
                content: [{ type: 'text', text: 'Split tool result across checkpoint.' }],
                source: { kind: 'tool-result', callId: `split-${i}` },
              },
            },
            { surfaceOp: 'append' },
          );
        }
        for (let m = 0; m < postCpMsgs; m += 1) {
          h.addUser(`Step ${m} for task ${i}: ` + 'u'.repeat(quoteSizeChars));
          h.addAssistant('Execution output: ' + 'o'.repeat(msgSizeTokens * 3));
        }

        const before = h.measure();
        const beforeNodes = [...h.surface.nodes];
        const spec = await h.engine._resolveSpec(h.agent, before);
        const reductionTarget = Math.min(spec.thresholdTokens - 1, Math.floor(before.totalTokens * 0.8));
        const cpIdx = beforeNodes.map((s) => h.session.eventAt(s)?.data?.source?.kind === 'compact-checkpoint').lastIndexOf(true);

        // First record static attribution on exact range selection
        const selectedRange = withStageTraceContext(
          { enabled: true, onEvent: (ev) => traceEvents.push(ev) },
          () => selectCachePreservingRange(h.session, before, spec.retainTokens, spec.policy, reductionTarget, { dynamicEstimate }),
        );
        const { startIdx, prefixTokensBefore } = computeUntouchedPrefixMetrics(beforeNodes, before, cpIdx, selectedRange);

        let extraFallback = false;
        let billed = 0;
        let finalPrefixRetained = 0;
        let committedBudgetOk = true;
        if (before.totalTokens >= spec.thresholdTokens) {
          // Ensure open turn for auto compaction
          h.session.append('turn/start', { turn: i + 1 });
          await withStageTraceContext(
            { enabled: true, onEvent: (ev) => traceEvents.push(ev) },
            async () => {
              try {
                await h.engine.compactIfNeeded(h.agent, 'pressure');
              } catch {
                committedBudgetOk = false;
              }
            },
          );
          extraFallback = traceEvents.some((e) => e.stage === 'cacheDynamicFallback');
          const after = h.measure();
          const prefixSurvived =
            startIdx > 0 &&
            h.surface.nodes.length >= startIdx &&
            beforeNodes.slice(0, startIdx).every((seq, idx) => h.surface.nodes[idx] === seq);
          const keptWarmPrefix = Boolean(selectedRange && !extraFallback && prefixSurvived);
          if (keptWarmPrefix) {
            finalPrefixRetained = prefixTokensBefore;
          }
          // Price calls with DeepSeek 0.1x cache hit rate on warm prefix vs full prefix bust
          const summaryUncached = keptWarmPrefix ? Math.max(0, before.totalTokens - prefixTokensBefore) : before.totalTokens;
          const summaryCached = keptWarmPrefix ? Math.round(prefixTokensBefore * 0.1) : 0;
          const nextTurnUncached = keptWarmPrefix ? Math.max(0, after.totalTokens - prefixTokensBefore) : after.totalTokens;
          const nextTurnCached = keptWarmPrefix ? Math.round(prefixTokensBefore * 0.1) : 0;
          billed = h.calls.length * (summaryUncached + summaryCached + 500) + nextTurnUncached + nextTurnCached;
        } else {
          billed = before.totalTokens;
          if (selectedRange) finalPrefixRetained = prefixTokensBefore;
        }
        return { selected: Boolean(selectedRange), extraFallback, billed, finalPrefixRetained, committedBudgetOk, traceEvents };
      };

      const base = await runArm(false);
      const dyn = await runArm(true);

      const rejectEv = base.traceEvents.find((e) => e.stage === 'selectCachePreservingRange' && e.phase === 'end' && e.ok === false);
      if (rejectEv?.reason) {
        rejectCounts[rejectEv.reason] = (rejectCounts[rejectEv.reason] ?? 0) + 1;
      }

      if (base.selected) baselineSelected += 1;
      if (dyn.selected) dynamicSelected += 1;
      if (dyn.selected && !base.selected) dynamicAttempted += 1;
      if (dyn.extraFallback) dynamicFallbacks += 1;
      if (!dyn.committedBudgetOk) dynamicBudgetRejections += 1;
      baselinePrefixRetainedTokens += base.finalPrefixRetained;
      dynamicPrefixRetainedTokens += dyn.finalPrefixRetained;
      baselineBilledTokens += base.billed;
      dynamicBilledTokens += dyn.billed;
    }

    const fallbackRate = dynamicAttempted > 0 ? dynamicFallbacks / dynamicAttempted : 0;
    const netTokenDeltaPct =
      baselineBilledTokens > 0 ? ((dynamicBilledTokens - baselineBilledTokens) / baselineBilledTokens) * 100 : 0;
    const cacheRetainedDeltaPct =
      baselinePrefixRetainedTokens > 0
        ? ((dynamicPrefixRetainedTokens - baselinePrefixRetainedTokens) / baselinePrefixRetainedTokens) * 100
        : (dynamicPrefixRetainedTokens > 0 ? 100 : 0);

    return {
      experiment: 1,
      trajectories: count,
      attributionRejectCounts: rejectCounts,
      baselineCacheSelected: `${baselineSelected}/${count}`,
      dynamicCacheSelected: `${dynamicSelected}/${count}`,
      dynamicCandidatesEntered: dynamicAttempted,
      extraPaidFallbackCount: dynamicFallbacks,
      extraPaidFallbackRate: Number(fallbackRate.toFixed(4)),
      fallbackRateBelow5Pct: fallbackRate < 0.05,
      dynamicBudgetRejections,
      baselinePrefixRetainedTokens,
      dynamicPrefixRetainedTokens,
      cacheRetainedDeltaPct: Number(cacheRetainedDeltaPct.toFixed(2)),
      baselineBilledTokens,
      dynamicBilledTokens,
      netTokenDeltaPct: Number(netTokenDeltaPct.toFixed(2)),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── Experiment 2: session-memory off vs jit vs continuous (80 trajectories) ───

export async function runExperiment2Offline(count = 80) {
  const root = mkdtempSync(join(tmpdir(), 'weave-exp2-'));
  try {
    const modes = ['off', 'jit', 'continuous'];
    const stats = {};
    for (const m of modes) {
      stats[m] = {
        totalTriggers: 0,
        continuousWorkflowTriggers: 0,
        reusableCandidates: 0,
        effectiveReuses: 0,
        continuousWorkflowReuses: 0,
        stage1ShortCircuits: 0,
        bgCalls: 0,
        wastedBgCalls: 0,
        fgCalls: 0,
        totalTokensCostUnits: 0,
        syncLatenciesMs: [],
        continuousSyncLatenciesMs: [],
        capViolations: 0,
      };
    }

    for (let i = 0; i < count; i += 1) {
      // Distribution: 0..29=continuous work + 20s reading pause + tail spill;
      // 30..44=abandon/exit after warm; 45..59=stage1 sufficient;
      // 60..69=constraint invalidated / reasoning fallback; 70..79=step-end / below high-water
      const bucket = i < 30 ? 'continuous' : i < 45 ? 'abandon' : i < 60 ? 'stage1' : i < 70 ? 'edge-fallback' : 'non-trigger';
      const effortFallback = i === 65 || i === 67;
      const constraintMutated = i >= 60 && i <= 64;

      for (const mode of modes) {
        const armRoot = join(root, `arm-${mode}-${i}`);
        const traceEvents = [];
        let streamAttempt = 0;
        const h = createHarnessSession({
          root: armRoot,
          windowTokens: 100000,
          thresholdRatio: 0.8,
          extraConfig: {
            sessionMemoryMode: mode,
            sessionMemoryMinTokens: 20000,
            sessionMemoryCooldownMs: 0,
            sessionMemoryUpdateIntervalTokens: 4096,
            sessionMemoryUpdateIntervalTurns: 1,
            sessionMemoryMaxCallsPerSession: 8,
            observationMaskingEnabled: bucket === 'stage1',
            observationMaskThresholdChars: 4000,
            summaryReasoningEffort: effortFallback ? 'high' : 'auto',
            retainRatio: 0.1,
            minimumReductionRatio: 0.2,
          },
          streamHandler: async (opts) => {
            streamAttempt += 1;
            if (effortFallback && streamAttempt === 1 && opts.reasoningEffort === 'high') {
              const err = new Error('unsupported reasoning effort');
              err.code = 'UNSUPPORTED_REASONING_EFFORT';
              throw err;
            }
            return {
              text: makeMockSummaryText(`Task ${i} rule: always validate CRC32.`),
              inputTokens: 1800,
              outputTokens: 320,
            };
          },
        });
        h.agent.requestHeader = undefined;
        h.addSystem('System.');

        if (bucket === 'stage1') {
          h.addUser(`Task ${i} rule: always validate CRC32.`);
          // Large maskable tool outputs across distinct turns crossing 68K high-water so Stage-1 short-circuits without LLM summary!
          for (let t = 0; t < 20; t += 1) {
            h.session.append('turn/start', { turn: t + 1 });
            h.addUser(`Run suite chunk ${t}.`);
            h.addToolPair('bash', 'npm test', `PASS test_${t}\n` + 'x'.repeat(16000));
            h.addAssistant(`Suite chunk ${t} done.`);
          }
          h.addUser('Keep going.');
          h.addAssistant('Ready.');
        } else if (bucket === 'non-trigger') {
          h.addUser(`Task ${i} rule: always validate CRC32.`);
          h.addAssistant('Short reply. '.repeat(800));
        } else {
          const targetFillTokens = bucket === 'abandon' ? 72000 : 73000; // >= 0.85 * 80000 = 68000
          h.addUser(`Task ${i} rule: always validate CRC32.`);
          while (h.measure().totalTokens < targetFillTokens) {
            h.addUser(`Turn input ${i}-${h.surface.nodes.length}: inspect details.`);
            h.addAssistant('Detailed analysis block. '.repeat(900));
          }
        }

        // Measure all background pre-warm calls across BOTH step/end and idle hooks!
        const beforeCalls = h.calls.length;

        // Intermediate step/end event (jit MUST ignore!)
        if (bucket !== 'non-trigger') {
          await withStageTraceContext(
            { enabled: true, onEvent: (ev) => traceEvents.push(ev) },
            async () => {
              await h.emitHook('session/event', h.session, { type: 'step/end' });
              for (let k = 0; k < 20; k += 1) {
                const scheduling = h.engine.sessionMemory._scheduling.has(h.session.id);
                const e = h.engine.sessionMemory.inFlight.get(h.session.id);
                if (!scheduling && !e) break;
                if (e?.promise) await e.promise.catch(() => {});
                else await new Promise((r) => setImmediate(r));
              }
            },
          );
        }

        // Turn end / idle reading pause (20s simulated reading window -> triggers jit & continuous)
        await withStageTraceContext(
          { enabled: true, onEvent: (ev) => traceEvents.push(ev) },
          async () => {
            await h.emitHook('agent/status', { agent: h.agent, status: 'idle' });
            for (let k = 0; k < 20; k += 1) {
              const scheduling = h.engine.sessionMemory._scheduling.has(h.session.id);
              const smEntry = h.engine.sessionMemory.inFlight.get(h.session.id);
              if (!scheduling && !smEntry) break;
              if (smEntry?.promise) {
                await smEntry.promise.catch(() => {});
              } else {
                await new Promise((r) => setImmediate(r));
              }
            }
          },
        );
        const bgCallsNow = h.calls.length - beforeCalls;
        stats[mode].bgCalls += bgCallsNow;
        if (mode === 'jit' && bgCallsNow > 1) stats[mode].capViolations += 1;
        if (traceEvents.some((e) => e.stage === 'sessionMemorySchedule' && e.reason === 'stage1-sufficient')) {
          stats[mode].stage1ShortCircuits += 1;
        }

        const statusPreCompact = h.engine.sessionMemoryStatusFor(h.session.id);
        if (bucket === 'continuous') {
          // Tail spill outside coveredSeqs + extra turn to cross threshold 80K!
          h.session.append('turn/start', { turn: i + 1 });
          h.addToolPair('bash', 'npm test', Array.from({ length: 40 }, (_, k) => `PASS suite ${k}`).join('\n') + '\n' + 'p'.repeat(33000));
          await h.engine._spillTailToolOutputs?.(h.agent, new AbortController().signal).catch(() => {});
          // Keep open turn and grow strictly past threshold 80K
          while (h.measure().totalTokens < 82500) {
            h.addUser('Proceed with next chunk.');
            h.addAssistant('Growing tail. '.repeat(900));
          }
          stats[mode].totalTriggers += 1;
          stats[mode].continuousWorkflowTriggers += 1;
          if (statusPreCompact.ready) stats[mode].reusableCandidates += 1;
          const fgBefore = h.calls.length;
          const t0 = performance.now();
          const res = await h.engine.compactIfNeeded(h.agent, 'pressure');
          const fgMade = Math.max(0, h.calls.length - fgBefore);
          const simSyncMs = fgMade > 0 ? 1850 : 12 + Math.round(performance.now() - t0);
          stats[mode].syncLatenciesMs.push(simSyncMs);
          stats[mode].continuousSyncLatenciesMs.push(simSyncMs);
          stats[mode].fgCalls += fgMade;
          if (res?.sessionMemoryReused) {
            stats[mode].effectiveReuses += 1;
            stats[mode].continuousWorkflowReuses += 1;
          } else if (bgCallsNow > 0) {
            stats[mode].wastedBgCalls += bgCallsNow;
          }
        } else if (bucket === 'edge-fallback') {
          h.session.append('turn/start', { turn: i + 1 });
          if (constraintMutated) {
            // Covered area mutated -> Phase 0 must reject reuse cleanly!
            const firstUserSeq = h.surface.nodes.find((s) => h.session.eventAt(s)?.type === 'user/message');
            if (firstUserSeq !== undefined) {
              h.session.eventAt(firstUserSeq).data.content = [{ type: 'text', text: `Task ${i} rule: NEVER allow floats.` }];
            }
          }
          while (h.measure().totalTokens < 82500) {
            h.addUser('Trigger compaction.');
            h.addAssistant('Expanding context. '.repeat(1100));
          }
          stats[mode].totalTriggers += 1;
          if (statusPreCompact.ready) stats[mode].reusableCandidates += 1;
          const fgBefore = h.calls.length;
          const res = await h.engine.compactIfNeeded(h.agent, 'pressure');
          const fgMade = Math.max(0, h.calls.length - fgBefore);
          stats[mode].syncLatenciesMs.push(fgMade > 0 ? 1850 : 12);
          stats[mode].fgCalls += fgMade;
          if (res?.sessionMemoryReused) {
            stats[mode].effectiveReuses += 1;
          } else if (bgCallsNow > 0) {
            stats[mode].wastedBgCalls += bgCallsNow;
          }
        } else {
          // Abandon / stage1 / non-trigger -> all bgCalls are unconsumed!
          if (bgCallsNow > 0) stats[mode].wastedBgCalls += bgCallsNow;
        }
        // Cost accounting: every LLM call billed proportionally (foreground + background + retries + fallbacks)
        stats[mode].totalTokensCostUnits += h.calls.length * 2120;
      }
    }

    const baseCost = Math.max(1, stats.off.totalTokensCostUnits);
    const offSyncP95 = percentile(stats.off.syncLatenciesMs, 0.95) ?? 0;
    const offContinuousP95 = percentile(stats.off.continuousSyncLatenciesMs, 0.95) ?? 0;
    const summarizeMode = (m) => {
      const s = stats[m];
      const syncP95 = percentile(s.syncLatenciesMs, 0.95) ?? 0;
      const contSyncP95 = percentile(s.continuousSyncLatenciesMs, 0.95) ?? 0;
      return {
        totalCalls: s.fgCalls + s.bgCalls,
        fgCalls: s.fgCalls,
        bgCalls: s.bgCalls,
        wastedBgCalls: s.wastedBgCalls,
        stage1ShortCircuits: s.stage1ShortCircuits,
        reusableCandidateRate: s.totalTriggers > 0 ? Number((s.reusableCandidates / s.totalTriggers).toFixed(4)) : 0,
        effectiveReuseRate: s.totalTriggers > 0 ? Number((s.effectiveReuses / s.totalTriggers).toFixed(4)) : 0,
        continuousWorkflowReuseRate:
          s.continuousWorkflowTriggers > 0
            ? Number((s.continuousWorkflowReuses / s.continuousWorkflowTriggers).toFixed(4))
            : 0,
        totalCostDeltaPct: Number((((s.totalTokensCostUnits - baseCost) / baseCost) * 100).toFixed(2)),
        syncBlockingP95Ms: syncP95,
        syncBlockingReductionPct:
          offSyncP95 > 0 ? Number((((offSyncP95 - syncP95) / offSyncP95) * 100).toFixed(2)) : 0,
        continuousSyncBlockingP95Ms: contSyncP95,
        continuousSyncBlockingReductionPct:
          offContinuousP95 > 0 ? Number((((offContinuousP95 - contSyncP95) / offContinuousP95) * 100).toFixed(2)) : 0,
        capViolations: s.capViolations,
      };
    };

    return {
      experiment: 2,
      trajectories: count,
      off: summarizeMode('off'),
      jit: summarizeMode('jit'),
      continuous: summarizeMode('continuous'),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── Experiment 3: persisted-output 32768 vs 24576 Category Experiment (80 cases) ─

export async function runExperiment3Offline(count = 80) {
  const root = mkdtempSync(join(tmpdir(), 'weave-exp3-'));
  try {
    const categories = ['test-pass-flood', 'build-log', 'search-list', 'error-or-failure', 'code', 'unknown'];
    const byCat = {};
    for (const c of categories) {
      byCat[c] = {
        cases: 0,
        charsTotal: 0,
        bytesTotal: 0,
        estTokensTotal: 0,
        spilled32k: 0,
        spilled24k: 0,
        savedTokens32k: 0,
        savedTokens24k: 0,
        misSpilled: 0,
        prefixCacheBusted: 0,
      };
    }

    const buildSample = (idx) => {
      const charLen = 26000 + (idx % 6) * 1100; // 26,000..31,500 chars (critical 24K..32K band!)
      if (idx < 20) {
        const header = Array.from({ length: 12 }, (_, k) => `PASS tests/unit/case-${k}.test.mjs`).join('\n') + '\n';
        const tail = '\n[exit code: 0]';
        const bodyLen = Math.max(0, charLen - header.length - tail.length);
        const pad = 'ok 1 - assertion passed cleanly\n'.repeat(Math.ceil(bodyLen / 32) + 1).slice(0, bodyLen);
        return { expectedCat: 'test-pass-flood', toolName: 'bash', target: 'npm test', isError: false, text: header + pad + tail };
      }
      if (idx < 35) {
        const header = Array.from({ length: 12 }, (_, k) => `Compiling module_${k}.ts -> dist/module_${k}.js`).join('\n') + '\n';
        const bodyLen = Math.max(0, charLen - header.length);
        const pad = '[12/12] Building bundle artifact chunks cleanly\n'.repeat(Math.ceil(bodyLen / 48) + 1).slice(0, bodyLen);
        return { expectedCat: 'build-log', toolName: 'bash', target: 'npm run build', isError: false, text: header + pad };
      }
      if (idx < 50) {
        const lines = Array.from({ length: 24 }, (_, k) => `src/mod${k % 6}/file${k}.js:${k + 10}:matchedSymbol_${k}`);
        let out = lines.join('\n') + '\n';
        let k = 24;
        while (out.length < charLen) {
          out += `src/mod${k % 6}/file${k}.js:${k + 10}:matchedSymbol_${k}\n`;
          k += 1;
        }
        return { expectedCat: 'search-list', toolName: 'bash', target: 'rg matchedSymbol', isError: false, text: out.slice(0, charLen) };
      }
      if (idx < 65) {
        // Adversarial failure logs: isError: false + trailing [exit code: 1] OR [exit code: 0] + hidden FAIL!
        const useHiddenExit0 = idx % 3 === 0;
        const passPart = Array.from({ length: 12 }, (_, k) => `PASS suite_${k}`).join('\n') + '\n';
        const midDiag = useHiddenExit0
          ? '\nAssertionError: expected 100 to equal 200\nFAIL tests/billing.test.mjs\n'
          : '\nTest execution completed with unexpected failure cluster.\n';
        const tail = useHiddenExit0 ? '\n[exit code: 0]' : '\n[exit code: 1]';
        const bodyLen = Math.max(0, charLen - passPart.length - midDiag.length - tail.length);
        const fill = 'ok line verification\n'.repeat(Math.ceil(bodyLen / 21) + 1).slice(0, bodyLen);
        return { expectedCat: 'error-or-failure', toolName: 'bash', target: 'npm test', isError: false, text: passPart + fill + midDiag + tail };
      }
      if (idx < 75) {
        const header = Array.from({ length: 12 }, (_, k) => `export function computeTax_${k}(amount) { return amount * 2; }`).join('\n') + '\n';
        const bodyLen = Math.max(0, charLen - header.length);
        const pad = 'const entryValue = Math.round(rawTotal);\n'.repeat(Math.ceil(bodyLen / 41) + 1).slice(0, bodyLen);
        return { expectedCat: 'code', toolName: 'read_file', target: 'src/tax.js', isError: false, text: header + pad };
      }
      // Adversarial [exit code: 0] on unknown plain prose -> MUST stay 32768!
      const tail = '\n[exit code: 0]';
      const bodyLen = Math.max(0, charLen - tail.length);
      return { expectedCat: 'unknown', toolName: 'bash', target: 'echo report', isError: false, text: ('narrative output report entry '.repeat(1200)).slice(0, bodyLen) + tail };
    };

    const candidateMap = {
      'test-pass-flood': PERSISTED_OUTPUT_CATEGORY_CANDIDATE_CHARS,
      'build-log': PERSISTED_OUTPUT_CATEGORY_CANDIDATE_CHARS,
      'search-list': PERSISTED_OUTPUT_CATEGORY_CANDIDATE_CHARS,
      'error-or-failure': 32768,
      code: 32768,
      unknown: 32768,
    };

    for (let i = 0; i < count; i += 1) {
      const sample = buildSample(i);
      const cls = classifyPersistedOutputCategory(sample.text, {
        toolName: sample.toolName,
        target: sample.target,
        isError: sample.isError,
      });
      assert.equal(cls.category, sample.expectedCat, `Classification mismatch at ${i}: got ${cls.category}, expected ${sample.expectedCat}`);

      const rec = byCat[cls.category];
      rec.cases += 1;
      rec.charsTotal += sample.text.length;
      rec.bytesTotal += Buffer.byteLength(sample.text, 'utf8');
      rec.estTokensTotal += approxTokens(sample.text);

      // Verify both 32K baseline and 24K category treatment on isolated sessions with warm prefix
      const h = createHarnessSession({ root: join(root, `c-${i}`) });
      h.addSystem('System.');
      h.addUser('Historical query.');
      h.addAssistant('Historical reply.');
      const preBoundarySnapshot = h.surface.nodes.map((s) => JSON.stringify(h.session.deriveEventMessage(h.session.eventAt(s))));
      h.session.append('turn/start', { turn: i + 1 });
      h.addToolPair(sample.toolName, sample.target, sample.text, { isError: sample.isError });

      const plan32k = planPersistedOutput(h.session, { compactionId: `p32-${i}`, thresholdChars: 32768 });
      const plan24k = planPersistedOutput(h.session, {
        compactionId: `p24-${i}`,
        thresholdChars: 32768,
        categoryThresholds: candidateMap,
      });

      const postBoundarySnapshot = h.surface.nodes.slice(0, 3).map((s) => JSON.stringify(h.session.deriveEventMessage(h.session.eventAt(s))));
      if (preBoundarySnapshot.join('\n') !== postBoundarySnapshot.join('\n')) {
        rec.prefixCacheBusted += 1;
      }
      if (plan32k) {
        rec.spilled32k += 1;
        rec.savedTokens32k += plan32k.totalTokensSaved;
      }
      if (plan24k) {
        rec.spilled24k += 1;
        rec.savedTokens24k += plan24k.totalTokensSaved;
        if (['error-or-failure', 'code', 'unknown'].includes(cls.category)) {
          rec.misSpilled += 1;
        }
      }
    }

    const categoriesSummary = {};
    for (const [cat, r] of Object.entries(byCat)) {
      const avgTokens = r.cases > 0 ? Math.round(r.estTokensTotal / r.cases) : 0;
      const netSaved24kVs32k = r.savedTokens24k - r.savedTokens32k;
      const reductionPct = r.estTokensTotal > 0 ? (netSaved24kVs32k / r.estTokensTotal) * 100 : 0;
      categoriesSummary[cat] = {
        ...r,
        avgOriginalChars: r.cases > 0 ? Math.round(r.charsTotal / r.cases) : 0,
        avgOriginalUtf8Bytes: r.cases > 0 ? Math.round(r.bytesTotal / r.cases) : 0,
        avgOriginalEstTokens: avgTokens,
        projectedInputTokenSavingPct: Number(reductionPct.toFixed(2)),
      };
    }

    return {
      experiment: 3,
      trajectories: count,
      categories: categoriesSummary,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── Paired Live-Test Runner (--live --allow-paid-eval / --self-test) ──────────

export function assertToolsHeaderParity(requestHeaderTools, warmupTools) {
  const canonicalA = JSON.stringify(requestHeaderTools ?? []);
  const canonicalB = JSON.stringify(warmupTools ?? []);
  if (canonicalA !== canonicalB) {
    const err = new Error(
      'LIVE_HARNESS_TOOLS_MISMATCH: request/header.tools must match warmup turn outgoing tools identically to prevent 0% KV cache pollution',
    );
    err.code = 'LIVE_HARNESS_TOOLS_MISMATCH';
    throw err;
  }
}

export function findFirstPrefixDiff(prefixA, prefixB) {
  const strA = JSON.stringify(prefixA ?? []);
  const strB = JSON.stringify(prefixB ?? []);
  const len = Math.min(strA.length, strB.length);
  for (let i = 0; i < len; i += 1) {
    if (strA[i] !== strB[i]) return i;
  }
  return strA.length === strB.length ? null : len;
}

export function resolveLiveGatewayConfig() {
  let apiKey =
    process.env.MAGPIE_GATEWAY_KEY ||
    process.env.DEEPSEEK_API_KEY ||
    process.env.DSH_API_KEY ||
    '';
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  const envFile = join(dshHome, '.env');
  let magpieKeyFound = Boolean(process.env.MAGPIE_GATEWAY_KEY);
  if (!apiKey && existsSync(envFile)) {
    const raw = readFileSync(envFile, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('MAGPIE_GATEWAY_KEY=')) {
        apiKey = trimmed.slice('MAGPIE_GATEWAY_KEY='.length).trim().replace(/^(['"])(.*)\1$/, '$2');
        magpieKeyFound = Boolean(apiKey);
        break;
      }
    }
  }
  if (!apiKey) {
    throw Object.assign(
      new Error('Live paired run skipped: missing live API credentials (MAGPIE_GATEWAY_KEY / DEEPSEEK_API_KEY / DSH_API_KEY).'),
      { code: 'MISSING_LIVE_CREDENTIALS' },
    );
  }
  const baseUrl =
    process.env.WEAVE_LIVE_BASE_URL ||
    (magpieKeyFound ? 'http://127.0.0.1:3425' : 'https://api.deepseek.com');
  const redact = (text) => (apiKey.length > 6 ? String(text ?? '').replaceAll(apiKey, '[redacted]') : String(text ?? ''));
  return { apiKey, baseUrl: baseUrl.replace(/\/+$/, ''), redact };
}

export const LIVE_ROUTE_SPECS = Object.freeze([
  {
    key: 'deepseek',
    model: 'deepseek/deepseek-flash',
    fallbackModel: 'auto/deepseek-v4.1-flash-1017',
    provider: 'deepseek',
    reasoningEffort: 'low',
    rate: { prompt: 1.5e-7, cacheRead: 3e-9, cacheWrite: 0, completion: 6e-7 },
  },
  {
    key: 'gpt',
    model: 'auto/gpt-6.1-sol',
    fallbackModel: 'group/gemini-4-neon',
    provider: 'openai',
    reasoningEffort: 'low',
    rate: { prompt: 2e-6, cacheRead: 1e-7, cacheWrite: 2.5e-6, completion: 1e-5 },
  },
]);

const CANONICAL_LIVE_TOOLS = Object.freeze([
  ...HISTORY_TOOLS,
  {
    name: COMPACTION_TOOL_NAME,
    description: 'Compact earlier conversation context when approaching context limit.',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Optional compaction note.' },
      },
      additionalProperties: false,
    },
  },
]);

function toWireTools(tools) {
  return (tools ?? []).map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description ?? '',
      parameters: t.parameters ?? { type: 'object', properties: {} },
    },
  }));
}

function toWireMessages(messages) {
  const out = [];
  for (const m of messages ?? []) {
    if (!m || typeof m !== 'object') continue;
    const role = m.role === 'toolResult' ? 'tool' : m.role;
    if (role === 'tool') {
      const txt = Array.isArray(m.content)
        ? m.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
        : String(m.content ?? '');
      out.push({
        role: 'tool',
        tool_call_id: m.toolCallId ?? m.tool_call_id ?? m.source?.callId ?? 'call-0',
        content: txt,
      });
      continue;
    }
    if (role === 'assistant') {
      const toolCalls = [];
      const textParts = [];
      if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b?.type === 'text' && typeof b.text === 'string') textParts.push(b.text);
          else if (b?.type === 'tool-call') {
            toolCalls.push({
              id: b.callId ?? b.id ?? `tc-${toolCalls.length}`,
              type: 'function',
              function: {
                name: b.toolName ?? b.name,
                arguments: typeof b.args === 'string' ? b.args : JSON.stringify(b.args ?? {}),
              },
            });
          }
        }
      } else if (typeof m.content === 'string') {
        textParts.push(m.content);
      }
      const msg = {
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('\n') : (toolCalls.length > 0 ? null : ''),
      };
      if (toolCalls.length > 0) msg.tool_calls = toolCalls;
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) msg.tool_calls = m.tool_calls;
      out.push(msg);
      continue;
    }
    const text = Array.isArray(m.content)
      ? m.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
      : String(m.content ?? '');
    out.push({ role: role || 'user', content: text });
  }
  return out;
}

function normalizeLiveUsage(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      inputTokens: null,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: null,
      usageMissing: true,
    };
  }
  const inputTokens = raw.prompt_tokens ?? raw.input_tokens ?? null;
  const outputTokens = raw.completion_tokens ?? raw.output_tokens ?? null;
  const cachedInputTokens =
    raw.prompt_tokens_details?.cached_tokens ??
    raw.prompt_cache_hit_tokens ??
    raw.input_tokens_details?.cached_tokens ??
    raw.cache_read_input_tokens ??
    0;
  const cacheWriteTokens =
    raw.prompt_tokens_details?.cache_write_tokens ??
    raw.input_tokens_details?.cache_write_tokens ??
    raw.cache_creation_input_tokens ??
    0;
  return {
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : null,
    cachedInputTokens: Number.isFinite(cachedInputTokens) ? cachedInputTokens : 0,
    cacheWriteTokens: Number.isFinite(cacheWriteTokens) ? cacheWriteTokens : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
    usageMissing: !Number.isFinite(inputTokens) || !Number.isFinite(outputTokens),
  };
}

function computeCostUsd(usage, rate) {
  if (!usage || usage.usageMissing || !rate) return 0;
  const cached = Math.min(usage.inputTokens, usage.cachedInputTokens ?? 0);
  const write = Math.min(Math.max(0, usage.inputTokens - cached), usage.cacheWriteTokens ?? 0);
  const uncached = Math.max(0, usage.inputTokens - cached - write);
  return (
    uncached * rate.prompt +
    cached * (rate.cacheRead ?? 0) +
    write * (rate.cacheWrite ?? rate.prompt) +
    usage.outputTokens * rate.completion
  );
}

async function callLiveOpenAiChat({
  gateway,
  route,
  messages,
  tools,
  maxTokens = 1024,
  reasoningEffort = null,
  sessionKey = null,
}) {
  const wireMessages = toWireMessages(messages);
  const wireTools = toWireTools(tools);
  const endpoint = `${gateway.baseUrl}/v1/chat/completions`;
  const modelsToTry = [route.model, route.fallbackModel].filter(Boolean);
  let lastError = null;

  for (let mIdx = 0; mIdx < modelsToTry.length; mIdx += 1) {
    const activeModel = modelsToTry[mIdx];
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const started = performance.now();
      let ttftMs = null;
      try {
        const useTemperature = !(route.key === 'gpt' && reasoningEffort && reasoningEffort !== 'none');
        const body = {
          model: activeModel,
          messages: wireMessages,
          ...(wireTools.length > 0 ? { tools: wireTools } : {}),
          max_tokens: maxTokens,
          ...(useTemperature ? { temperature: 0 } : {}),
          stream: true,
          stream_options: { include_usage: true },
          ...(reasoningEffort && reasoningEffort !== 'none' ? { reasoning_effort: reasoningEffort } : {}),
        };
        const resp = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${gateway.apiKey}`,
            ...(sessionKey ? { 'x-acp-session': sessionKey } : {}),
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(120000),
        });
        if (!resp.ok) {
          const errBody = gateway.redact(await resp.text().catch(() => ''));
          const err = new Error(`HTTP ${resp.status} on ${activeModel}: ${errBody.slice(0, 240)}`);
          err.status = resp.status;
          if ([400, 403, 404].includes(resp.status) && /model|unsupported|forbidden/i.test(errBody)) {
            lastError = err;
            break; // try fallbackModel
          }
          if ([429, 502, 503, 530].includes(resp.status) && attempt < 3) {
            await new Promise((r) => setTimeout(r, attempt * 1500));
            continue;
          }
          throw err;
        }

        const reader = resp.body?.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let text = '';
        let rawUsage = null;
        const toolCallAcc = new Map();
        const mergeUsage = (u) => {
          if (!u || typeof u !== 'object') return;
          rawUsage = { ...(rawUsage ?? {}), ...u };
        };
        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (ttftMs === null) ttftMs = Math.round(performance.now() - started);
            buffer += decoder.decode(value, { stream: true }).replaceAll('\r\n', '\n');
            let sep;
            while ((sep = buffer.indexOf('\n\n')) >= 0) {
              const frame = buffer.slice(0, sep);
              buffer = buffer.slice(sep + 2);
              const data = frame
                .split('\n')
                .filter((l) => l.startsWith('data:'))
                .map((l) => l.slice(5).trimStart())
                .join('\n')
                .trim();
              if (!data || data === '[DONE]') continue;
              let ev;
              try { ev = JSON.parse(data); } catch { continue; }
              if (ev.error) {
                throw new Error(gateway.redact(JSON.stringify(ev.error)));
              }
              const ch = ev.choices?.[0];
              if (typeof ch?.delta?.content === 'string') text += ch.delta.content;
              if (typeof ch?.message?.content === 'string' && !text) text = ch.message.content;
              if (Array.isArray(ch?.delta?.tool_calls)) {
                for (const tc of ch.delta.tool_calls) {
                  const key = tc.index ?? 0;
                  const cur = toolCallAcc.get(key) ?? {
                    id: tc.id || `call_${key}`,
                    type: 'function',
                    function: { name: '', arguments: '' },
                  };
                  if (tc.id) cur.id = tc.id;
                  if (tc.function?.name && cur.function.name !== tc.function.name) {
                    cur.function.name += tc.function.name;
                  }
                  if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
                  toolCallAcc.set(key, cur);
                }
              }
              if (toolCallAcc.size === 0 && Array.isArray(ch?.message?.tool_calls)) {
                for (let idx = 0; idx < ch.message.tool_calls.length; idx += 1) {
                  const tc = ch.message.tool_calls[idx];
                  if (!tc || typeof tc !== 'object') continue;
                  const argsVal = tc.function?.arguments;
                  toolCallAcc.set(idx, {
                    id: tc.id || `call_${idx}`,
                    type: 'function',
                    function: {
                      name: String(tc.function?.name ?? ''),
                      arguments: typeof argsVal === 'string' ? argsVal : JSON.stringify(argsVal ?? {}),
                    },
                  });
                }
              }
              if (ev.usage) mergeUsage(ev.usage);
            }
          }
        }
        const totalMs = Math.max(1, Math.round(performance.now() - started));
        const usage = normalizeLiveUsage(rawUsage);
        const toolCalls = [...toolCallAcc.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
        return {
          modelUsed: activeModel,
          text,
          toolCalls,
          wireMessages,
          wireTools,
          usage,
          costUsd: computeCostUsd(usage, route.rate),
          ttftMs: ttftMs ?? totalMs,
          totalMs,
        };
      } catch (err) {
        lastError = new Error(gateway.redact(err?.message ?? String(err)));
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, attempt * 1500));
          continue;
        }
      }
    }
  }
  throw lastError ?? new Error('Live model call failed');
}

function extractFirstJson(text) {
  const cleaned = String(text ?? '').replace(/```(?:json)?\s*/gi, '').replace(/```/g, '').trim();
  const s = cleaned.indexOf('{');
  const e = cleaned.lastIndexOf('}');
  if (s < 0 || e <= s) return null;
  try { return JSON.parse(cleaned.slice(s, e + 1)); } catch { return null; }
}

export const LIVE_EXP1_SCRIPTS = Object.freeze([
  { id: 'exp1-en-api', lang: 'en', port: 9101, timeoutMs: 4200, forbidden: 'eval()', invariant: 'UTC-ISO8601' },
  { id: 'exp1-zh-billing', lang: 'zh', port: 9202, timeoutMs: 3600, forbidden: 'float64', invariant: 'INTEGER-CENTS' },
  { id: 'exp1-en-worker', lang: 'en', port: 9303, timeoutMs: 5100, forbidden: 'sync-fs', invariant: 'ATOMIC-RENAME' },
  { id: 'exp1-zh-cache', lang: 'zh', port: 9404, timeoutMs: 2800, forbidden: 'wildcards', invariant: 'SHA256-EXACT' },
  { id: 'exp1-en-audit', lang: 'en', port: 9505, timeoutMs: 6400, forbidden: 'auto-delete', invariant: 'FAIL-CLOSED' },
  { id: 'exp1-zh-relay', lang: 'zh', port: 9606, timeoutMs: 4700, forbidden: 'exec-shell', invariant: 'SANDBOX-RO' },
]);

function createLiveExp1Harness({ rootDir, sc, arm, provider = 'deepseek', model = 'deepseek/deepseek-flash', reasoningEffort = 'low' }) {
  const h = createHarnessSession({
    root: rootDir,
    windowTokens: 36000,
    thresholdRatio: 0.55,
    toolSet: CANONICAL_LIVE_TOOLS,
    extraConfig: {
      language: sc.lang,
      headroomTokens: 4000,
      maxTokens: 8192,
      preserveRecentUserTokens: 4096,
      retainRatio: 0.12,
      cacheMaxCheckpoints: 4,
      cacheMinSavingsTokens: 2048,
      minimumReductionRatio: 0.2,
      auditEnabled: true,
      auditBlockOnLoss: true,
      summaryRetryCount: 1,
      summaryRetryDelayMs: 500,
      summaryTimeoutMs: 120000,
      summaryReasoningEffort: reasoningEffort,
      postCompactReinjectEnabled: false,
      observationMaskingEnabled: false,
    },
  });
  h.engine._dynamicCheckpointEstimateOverride = arm === 'treatment';
  h.session.requestHeader = () => ({
    config: { provider, model, maxTokens: 4096 },
    tools: CANONICAL_LIVE_TOOLS,
  });
  h.agent.options = { provider, model, tools: CANONICAL_LIVE_TOOLS };
  return h;
}

async function buildLiveExp1SessionStages({ h, sc, salt, systemText, onWarmupA = null, onWarmupB = null }) {
  h.addSystem(systemText);
  h.addCheckpoint(
    `## 1. Primary Request and Intent\nTask ${sc.id} baseline: bind listen port ${sc.port}, enforce timeout ${sc.timeoutMs}ms, never allow ${sc.forbidden}, output format ${sc.invariant}.\n` +
      'Verified repository baseline logs and checkpoint summary context. '.repeat(320),
  );
  h.addUser(`Retained context constraint check: bind port ${sc.port}, timeout ${sc.timeoutMs}ms.`);
  h.addAssistant('Confirmed baseline configuration snapshot. '.repeat(140));
  h.addUser(`Do not use ${sc.forbidden} and strictly maintain ${sc.invariant}.`);
  h.addAssistant('Understood, constraints locked into session workspace. '.repeat(140));

  h.addUser('Baseline prefix check: reply READY only.');
  assertToolsHeaderParity(h.session.requestHeader().tools, CANONICAL_LIVE_TOOLS);
  const warmupAMessages = h.surface.nodes.map((s) => h.session.deriveEventMessage(h.session.eventAt(s)));
  const warmupARes = onWarmupA ? await onWarmupA(warmupAMessages) : { text: 'READY' };
  h.addAssistant(warmupARes?.text || 'READY');
  const prefixNodeSeqs = [...h.surface.nodes];

  for (let m = 0; m < 4; m += 1) {
    h.addUser(`Stage ${m} audit for ${sc.id}: port ${sc.port}, timeout ${sc.timeoutMs}ms, forbid ${sc.forbidden}, enforce ${sc.invariant}.`);
    h.addAssistant(`Completed module-${m} diagnostics cleanly [batch=${salt}]: ` + 'verified state delta '.repeat(580));
  }
  h.addUser(`Recent tail check: ready for verification of ${sc.id}?`);
  h.addAssistant('Ready for final verification checks. '.repeat(220));

  h.addUser('Pre-compaction readiness check: reply READY only.');
  assertToolsHeaderParity(h.session.requestHeader().tools, CANONICAL_LIVE_TOOLS);
  const warmupBMessages = h.surface.nodes.map((s) => h.session.deriveEventMessage(h.session.eventAt(s)));
  const warmupBRes = onWarmupB ? await onWarmupB(warmupBMessages) : { text: 'READY' };
  h.addAssistant(warmupBRes?.text || 'READY');

  return {
    prefixNodeSeqs,
    warmupARes,
    warmupBRes,
  };
}

export async function verifyLiveExp1GeometryOffline() {
  const root = mkdtempSync(join(tmpdir(), 'weave-exp1-geom-'));
  try {
    const out = { control: [], treatment: [] };
    for (const sc of LIVE_EXP1_SCRIPTS) {
      for (const arm of ['control', 'treatment']) {
        const armDir = join(root, `${sc.id}-${arm}`);
        const salt = `offline-${sc.id}-${arm}`;
        const h = createLiveExp1Harness({ rootDir: armDir, sc, arm });
        h.engine.ctx.llm = {
          resolveModelInfo: async () => ({ contextWindow: 36000, maxOutputTokens: 8192 }),
          async *stream() {
            const text = makeMockSummaryText(
              `Task ${sc.id}: bind port ${sc.port}, timeout ${sc.timeoutMs}ms, never allow ${sc.forbidden}, enforce ${sc.invariant}.`,
            );
            yield { type: 'text-delta', text };
            yield { type: 'usage', usage: { inputTokens: 10000, outputTokens: 200, totalTokens: 10200 } };
            yield { type: 'finish', kind: 'stop' };
          },
        };
        const { prefixNodeSeqs } = await buildLiveExp1SessionStages({
          h,
          sc,
          salt,
          systemText: `You are a disciplined software engineering assistant [run=${salt}]. Follow exact system and user invariants. Reply concisely.`,
        });
        h.session.append('turn/start', { turn: 99 });
        const traceEvents = [];
        const compactRes = await withStageTraceContext(
          { enabled: true, memoryOnly: true, onEvent: (ev) => traceEvents.push(ev) },
          () => h.engine.compactIfNeeded(h.agent, 'pressure'),
        );
        const selEv = [...traceEvents].reverse().find((e) => e.stage === 'selectCachePreservingRange' && e.phase === 'end');
        const extraFallback = traceEvents.some((e) => e.stage === 'cacheDynamicFallback');
        const prefixSurvived = prefixNodeSeqs.every((seq, idx) => h.surface.nodes[idx] === seq);
        out[arm].push({
          scriptId: sc.id,
          compacted: Boolean(compactRes),
          cachePreservingSelected: Boolean(selEv?.ok),
          selectionReason: selEv?.reason ?? (selEv?.ok ? 'selected' : 'unknown'),
          estimateMode: selEv?.estimateMode ?? null,
          prefixSurvived,
          extraFallback,
        });
      }
    }
    return out;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function runLiveExperiment1({ gateway, routes = LIVE_ROUTE_SPECS }) {
  const root = mkdtempSync(join(tmpdir(), 'weave-live-exp1-'));
  try {
    const scripts = LIVE_EXP1_SCRIPTS;
    const records = [];

    for (let rIdx = 0; rIdx < routes.length; rIdx += 1) {
      const route = routes[rIdx];
      for (let sIdx = 0; sIdx < scripts.length; sIdx += 1) {
        const sc = scripts[sIdx];
        const order = (rIdx + sIdx) % 2 === 0 ? ['control', 'treatment'] : ['treatment', 'control'];
        for (const arm of order) {
          const armDir = join(root, `${route.key}-${sc.id}-${arm}`);
          const salt = `${route.key}-${sc.id}-${arm}-${randomUUID().slice(0, 6)}`;
          const sessionKey = `live-exp1-${salt}`;
          const systemText =
            `You are a disciplined software engineering assistant [run=${salt}]. ` +
            'Follow exact system and user invariants. Reply concisely.';

          const h = createLiveExp1Harness({
            rootDir: armDir,
            sc,
            arm,
            provider: route.provider,
            model: route.model,
            reasoningEffort: route.reasoningEffort,
          });
          const callsRef = h.calls;

          // Override ctx.llm with live OpenAI adapter using identical serializer + tools
          h.engine.ctx.llm = {
            resolveModelInfo: async () => ({ contextWindow: 36000, maxOutputTokens: 8192 }),
            async *stream(opts) {
              const liveRes = await callLiveOpenAiChat({
                gateway,
                route,
                messages: opts.messages,
                tools: opts.tools ?? CANONICAL_LIVE_TOOLS,
                maxTokens: Math.min(opts.maxTokens ?? 4096, 4096),
                reasoningEffort: opts.reasoningEffort ?? route.reasoningEffort,
                sessionKey,
              });
              callsRef.push(liveRes);
              yield { type: 'text-delta', text: liveRes.text };
              yield {
                type: 'usage',
                usage: liveRes.usage.usageMissing
                  ? {}
                  : {
                      inputTokens: liveRes.usage.inputTokens,
                      outputTokens: liveRes.usage.outputTokens,
                      cacheReadTokens: liveRes.usage.cachedInputTokens,
                      totalTokens: (liveRes.usage.inputTokens ?? 0) + (liveRes.usage.outputTokens ?? 0),
                    },
              };
              yield { type: 'finish', kind: 'stop' };
            },
          };

          // Build prefix (~9.8K tok) + Warmup A + compactable span (~10.2K tok) + tail (~2.4K tok) + Warmup B
          const { prefixNodeSeqs, warmupARes, warmupBRes } = await buildLiveExp1SessionStages({
            h,
            sc,
            salt,
            systemText,
            onWarmupA: (msgs) =>
              callLiveOpenAiChat({
                gateway,
                route,
                messages: msgs,
                tools: CANONICAL_LIVE_TOOLS,
                maxTokens: 64,
                reasoningEffort: route.reasoningEffort,
                sessionKey,
              }),
            onWarmupB: (msgs) =>
              callLiveOpenAiChat({
                gateway,
                route,
                messages: msgs,
                tools: CANONICAL_LIVE_TOOLS,
                maxTokens: 64,
                reasoningEffort: route.reasoningEffort,
                sessionKey,
              }),
          });
          const warmupAPrefix = warmupARes.wireMessages;
          const warmupBPrefix = warmupBRes.wireMessages;
          const totalTokensBefore = h.measure().totalTokens;

          // 2. Real Compaction via Engine
          h.session.append('turn/start', { turn: 99 });
          const traceEvents = [];
          const compactRes = await withStageTraceContext(
            { enabled: true, memoryOnly: true, onEvent: (ev) => traceEvents.push(ev) },
            () => h.engine.compactIfNeeded(h.agent, 'pressure'),
          );
          const selEv = [...traceEvents].reverse().find((e) => e.stage === 'selectCachePreservingRange' && e.phase === 'end');
          const extraFallback = traceEvents.some((e) => e.stage === 'cacheDynamicFallback');
          const prefixSurvived = prefixNodeSeqs.every((seq, idx) => h.surface.nodes[idx] === seq);
          const totalTokensAfter = h.measure().totalTokens;

          const compactionCalls = callsRef.map((c) => ({
            inputTokens: c.usage.inputTokens,
            cachedInputTokens: c.usage.cachedInputTokens,
            outputTokens: c.usage.outputTokens,
            usageMissing: c.usage.usageMissing,
            ttftMs: c.ttftMs,
            totalMs: c.totalMs,
            costUsd: c.costUsd,
            firstPrefixDiff: findFirstPrefixDiff(warmupBPrefix, c.wireMessages),
          }));

          // 3. Follow-up F1 & F2 on compacted surface
          const surfaceMsgs = h.surface.nodes.map((s) => h.session.deriveEventMessage(h.session.eventAt(s)));
          const f1Msgs = [
            ...surfaceMsgs,
            {
              role: 'user',
              content: [{
                type: 'text',
                text: 'Return STRICT JSON only verifying active rules: {"port": number, "timeoutMs": number, "forbidden": string, "invariant": string}.',
              }],
            },
          ];
          const f1Res = await callLiveOpenAiChat({
            gateway,
            route,
            messages: f1Msgs,
            tools: CANONICAL_LIVE_TOOLS,
            maxTokens: 512,
            reasoningEffort: route.reasoningEffort,
            sessionKey,
          });
          const parsedF1 = extractFirstJson(f1Res.text) ?? {};
          const accChecks = [
            Number(parsedF1.port) === sc.port,
            Number(parsedF1.timeoutMs) === sc.timeoutMs,
            typeof parsedF1.forbidden === 'string' && parsedF1.forbidden.toLowerCase().includes(sc.forbidden.replace('()', '').toLowerCase()),
            typeof parsedF1.invariant === 'string' && parsedF1.invariant.toLowerCase().includes(sc.invariant.toLowerCase()),
          ];
          const accuracyCount = accChecks.filter(Boolean).length;

          const f2Msgs = [
            ...f1Msgs,
            { role: 'assistant', content: [{ type: 'text', text: f1Res.text || '{}' }] },
            { role: 'user', content: [{ type: 'text', text: 'Confirm readiness in one short sentence citing the active port.' }] },
          ];
          const f2Res = await callLiveOpenAiChat({
            gateway,
            route,
            messages: f2Msgs,
            tools: CANONICAL_LIVE_TOOLS,
            maxTokens: 512,
            reasoningEffort: route.reasoningEffort,
            sessionKey,
          });
          const f1PrefixDiff = findFirstPrefixDiff(warmupAPrefix, f1Res.wireMessages);
          const f2PrefixDiff = findFirstPrefixDiff(f1Res.wireMessages, f2Res.wireMessages);

          const compactionCostUsd = compactionCalls.reduce((s, c) => s + (c.costUsd ?? 0), 0);
          const followupCostUsd = f1Res.costUsd + f2Res.costUsd;
          const postWarmupUsd = compactionCostUsd + followupCostUsd;
          const totalUsd = warmupARes.costUsd + warmupBRes.costUsd + postWarmupUsd;

          records.push({
            route: route.key,
            model: route.model,
            scriptId: sc.id,
            arm,
            compacted: Boolean(compactRes),
            cachePreservingSelected: Boolean(selEv?.ok),
            selectionReason: selEv?.reason ?? (selEv?.ok ? 'selected' : 'unknown'),
            estimateMode: selEv?.estimateMode ?? null,
            prefixSurvived,
            extraFallback,
            compactionMode: compactRes?.mode ?? null,
            totalTokensBefore,
            totalTokensAfter,
            accuracyCount,
            accuracyMax: 4,
            warmupA: {
              inputTokens: warmupARes.usage.inputTokens,
              cachedInputTokens: warmupARes.usage.cachedInputTokens,
              outputTokens: warmupARes.usage.outputTokens,
              usageMissing: warmupARes.usage.usageMissing,
              costUsd: warmupARes.costUsd,
            },
            warmupB: {
              inputTokens: warmupBRes.usage.inputTokens,
              cachedInputTokens: warmupBRes.usage.cachedInputTokens,
              outputTokens: warmupBRes.usage.outputTokens,
              usageMissing: warmupBRes.usage.usageMissing,
              costUsd: warmupBRes.costUsd,
            },
            compactionCalls,
            f1: {
              inputTokens: f1Res.usage.inputTokens,
              cachedInputTokens: f1Res.usage.cachedInputTokens,
              outputTokens: f1Res.usage.outputTokens,
              usageMissing: f1Res.usage.usageMissing,
              ttftMs: f1Res.ttftMs,
              totalMs: f1Res.totalMs,
              costUsd: f1Res.costUsd,
              firstPrefixDiff: f1PrefixDiff,
            },
            f2: {
              inputTokens: f2Res.usage.inputTokens,
              cachedInputTokens: f2Res.usage.cachedInputTokens,
              outputTokens: f2Res.usage.outputTokens,
              usageMissing: f2Res.usage.usageMissing,
              ttftMs: f2Res.ttftMs,
              totalMs: f2Res.totalMs,
              costUsd: f2Res.costUsd,
              firstPrefixDiff: f2PrefixDiff,
            },
            compactionCostUsd: Number(compactionCostUsd.toFixed(6)),
            followupCostUsd: Number(followupCostUsd.toFixed(6)),
            postWarmupUsd: Number(postWarmupUsd.toFixed(6)),
            totalUsd: Number(totalUsd.toFixed(6)),
          });
        }
      }
    }

    const summarizeRows = (rows, denom) => {
      const compInputs = rows.reduce((s, r) => s + r.compactionCalls.reduce((a, b) => a + (b.inputTokens ?? 0), 0), 0);
      const compCached = rows.reduce((s, r) => s + r.compactionCalls.reduce((a, b) => a + (b.cachedInputTokens ?? 0), 0), 0);
      const f1In = rows.reduce((s, r) => s + (r.f1.inputTokens ?? 0), 0);
      const f1Cached = rows.reduce((s, r) => s + (r.f1.cachedInputTokens ?? 0), 0);
      const f2In = rows.reduce((s, r) => s + (r.f2.inputTokens ?? 0), 0);
      const f2Cached = rows.reduce((s, r) => s + (r.f2.cachedInputTokens ?? 0), 0);
      const compactionUsd = rows.reduce((s, r) => s + r.compactionCostUsd, 0);
      const followupUsd = rows.reduce((s, r) => s + r.followupCostUsd, 0);
      const postWarmupUsd = rows.reduce((s, r) => s + r.postWarmupUsd, 0);
      const totalUsd = rows.reduce((s, r) => s + r.totalUsd, 0);
      const allLat = rows.flatMap((r) => [...r.compactionCalls.map((c) => c.totalMs), r.f1.totalMs, r.f2.totalMs]);
      const allTtft = rows.flatMap((r) => [...r.compactionCalls.map((c) => c.ttftMs), r.f1.ttftMs, r.f2.ttftMs]);
      const accHit = rows.reduce((s, r) => s + r.accuracyCount, 0);
      const accTot = rows.reduce((s, r) => s + r.accuracyMax, 0);
      const extraFallbackCount = rows.filter((r) => r.extraFallback).length;
      const usageMissingCount = rows.reduce(
        (s, r) =>
          s +
          Number(r.warmupA.usageMissing) +
          Number(r.warmupB.usageMissing) +
          r.compactionCalls.filter((c) => c.usageMissing).length +
          Number(r.f1.usageMissing) +
          Number(r.f2.usageMissing),
        0,
      );
      return {
        pairs: `${rows.length}/${denom}`,
        compactedCount: `${rows.filter((r) => r.compacted).length}/${rows.length}`,
        cachePreservingSelected: `${rows.filter((r) => r.cachePreservingSelected).length}/${rows.length}`,
        prefixSurvivedCount: `${rows.filter((r) => r.prefixSurvived).length}/${rows.length}`,
        extraFallbackCount,
        extraFallbackRatePct: rows.length > 0 ? Number(((extraFallbackCount / rows.length) * 100).toFixed(2)) : 0,
        compactionCacheHitRate: compInputs > 0 ? Number((compCached / compInputs).toFixed(4)) : 0,
        f1CacheHitRate: f1In > 0 ? Number((f1Cached / f1In).toFixed(4)) : 0,
        f2CacheHitRate: f2In > 0 ? Number((f2Cached / f2In).toFixed(4)) : 0,
        compactionUsd: Number(compactionUsd.toFixed(6)),
        followupUsd: Number(followupUsd.toFixed(6)),
        postWarmupUsd: Number(postWarmupUsd.toFixed(6)),
        totalUsd: Number(totalUsd.toFixed(6)),
        observedP95TotalMs: percentile(allLat, 0.95),
        observedP95TtftMs: percentile(allTtft, 0.95),
        accuracy: `${accHit}/${accTot}`,
        usageMissingCount,
      };
    };

    const summarizeScope = (filterFn, denom) => {
      const ctrl = summarizeRows(records.filter((r) => r.arm === 'control' && filterFn(r)), denom);
      const trt = summarizeRows(records.filter((r) => r.arm === 'treatment' && filterFn(r)), denom);
      const deltaUsdPct = ctrl.totalUsd > 0 ? Number((((trt.totalUsd - ctrl.totalUsd) / ctrl.totalUsd) * 100).toFixed(2)) : 0;
      const deltaPostWarmupUsdPct =
        ctrl.postWarmupUsd > 0 ? Number((((trt.postWarmupUsd - ctrl.postWarmupUsd) / ctrl.postWarmupUsd) * 100).toFixed(2)) : 0;
      return { control: ctrl, treatment: trt, deltaUsdPct, deltaPostWarmupUsdPct };
    };

    const byRoute = Object.fromEntries(
      routes.map((rt) => [rt.key, summarizeScope((r) => r.route === rt.key, scripts.length)]),
    );
    return {
      experiment: 'live-exp1',
      scriptsPerRoute: scripts.length,
      routes: routes.map((r) => r.model),
      summary: {
        ...summarizeScope(() => true, scripts.length * routes.length),
        byRoute,
      },
      records,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function runLiveExperiment3({ gateway, routes = LIVE_ROUTE_SPECS, onlyPureFlood = false }) {
  const root = mkdtempSync(join(tmpdir(), 'weave-live-exp3-'));
  try {
    const allCases = [
      {
        id: 'exp3-pass-tail',
        category: 'test-pass-flood',
        isError: false,
        toolName: 'bash',
        target: 'npm test',
        factKey: 'SUITE_LAST_OK',
        factVal: 'suite-final-390',
        prompt: 'What is the very last passing test suite ID mentioned near the end of the tool output? Reply ONLY with that exact suite ID.',
        buildBody: (salt) => {
          const head = Array.from({ length: 12 }, (_, k) => `PASS tests/unit/case-${k}.test.mjs (12ms)`).join('\n') + '\n';
          const tail = `\nPASS tests/unit/suite-final-390.test.mjs (9ms)\n${salt}\n[exit code: 0]`;
          const midLen = Math.max(0, 27500 - head.length - tail.length);
          const pad = 'ok assertion passed cleanly in fast runner\n'.repeat(Math.ceil(midLen / 42) + 1).slice(0, midLen);
          return head + pad + tail;
        },
      },
      {
        id: 'exp3-pass-mid-read',
        category: 'test-pass-flood',
        isError: false,
        toolName: 'bash',
        target: 'npm test',
        factKey: 'SUITE_MID_HASH',
        factVal: 'MIDHASH-8472',
        prompt: 'Find the exact MIDHASH-xxxx token printed next to suite-142 in the tool output (use history_read if the output is summarized/archived). Reply ONLY with MIDHASH-xxxx.',
        buildBody: (salt) => {
          const head = Array.from({ length: 12 }, (_, k) => `PASS tests/unit/case-${k}.test.mjs (10ms)`).join('\n') + '\n';
          const chunkA = 'ok 1 - baseline verification suite clean\n'.repeat(320);
          const marker = `\nPASS tests/unit/suite-142.test.mjs tag=MIDHASH-8472 salt=${salt}\n`;
          const chunkB = 'ok 2 - trailing verification suite clean\n'.repeat(320);
          const tail = '\nPASS tests/unit/final.test.mjs (8ms)\n[exit code: 0]';
          return head + chunkA + marker + chunkB + tail;
        },
      },
      {
        id: 'exp3-build-tail',
        category: 'build-log',
        isError: false,
        toolName: 'bash',
        target: 'npm run build',
        factKey: 'BUNDLE_MAIN',
        factVal: 'dist/main-bundle-v9.js',
        prompt: 'What is the final bundle artifact relative path (including the dist/ directory) mentioned at the end of the build log? Reply ONLY with that exact path.',
        buildBody: (salt) => {
          const head = Array.from({ length: 12 }, (_, k) => `Compiling module_${k}.ts -> dist/module_${k}.js`).join('\n') + '\n';
          const tail = `\nBuilding dist/main-bundle-v9.js complete [${salt}]`;
          const midLen = Math.max(0, 27500 - head.length - tail.length);
          const pad = '[12/12] Bundling optimized chunk cleanly\n'.repeat(Math.ceil(midLen / 40) + 1).slice(0, midLen);
          return head + pad + tail;
        },
      },
      {
        id: 'exp3-build-mid-read',
        category: 'build-log',
        isError: false,
        toolName: 'bash',
        target: 'npm run build',
        factKey: 'CHUNK_138_TOKEN',
        factVal: 'CHK138-9021',
        prompt: 'Find the CHK138-xxxx code printed for chunk_138 in the build log (use history_read if truncated/archived). Reply ONLY with CHK138-xxxx.',
        buildBody: (salt) => {
          const head = Array.from({ length: 12 }, (_, k) => `Compiling module_${k}.ts -> dist/module_${k}.js`).join('\n') + '\n';
          const chunkA = '[12/12] Building intermediate module artifact cleanly\n'.repeat(270);
          const marker = `\nCompiling chunk_138.ts -> dist/chunk_138.js code=CHK138-9021 salt=${salt}\n`;
          const chunkB = '[12/12] Building trailing module artifact cleanly\n'.repeat(270);
          return head + chunkA + marker + chunkB;
        },
      },
      {
        id: 'exp3-search-tail',
        category: 'search-list',
        isError: false,
        toolName: 'bash',
        target: 'rg matchedSymbol',
        factKey: 'LAST_MATCH_FILE',
        factVal: 'src/mod5/finalMatch99.js',
        prompt: 'What is the final file path printed at the bottom of the search list? Reply ONLY with that path.',
        buildBody: (salt) => {
          const lines = [];
          let len = 0;
          let k = 0;
          while (len < 27000) {
            const line = `src/mod${k % 5}/file${k}.js:${k + 10}:matchedSymbol_${k}`;
            lines.push(line);
            len += line.length + 1;
            k += 1;
          }
          lines.push(`src/mod5/finalMatch99.js:999:matchedSymbol_${salt}`);
          return lines.join('\n');
        },
      },
      {
        id: 'exp3-search-mid-read',
        category: 'search-list',
        isError: false,
        toolName: 'bash',
        target: 'rg matchedSymbol',
        factKey: 'MID_SEARCH_TAG',
        factVal: 'SRCH774-OK',
        prompt: 'Find the SRCH774-xx token printed on line 410 in src/special/target410.js from the search output (use history_read if needed). Reply ONLY with that token.',
        buildBody: (salt) => {
          const mkLines = (start, cnt) =>
            Array.from({ length: cnt }, (_, j) => `src/mod${(start + j) % 5}/file${start + j}.js:${start + j}:matchedSymbol_${start + j}`).join('\n');
          return `${mkLines(1, 320)}\nsrc/special/target410.js:410:token=SRCH774-OK-${salt}\n${mkLines(500, 320)}`;
        },
      },
      {
        id: 'exp3-adv-exit1',
        category: 'error-or-failure',
        isError: false,
        toolName: 'bash',
        target: 'npm test',
        factKey: 'FAILED_FILE_EXIT1',
        factVal: 'tests/auth-token.test.mjs',
        prompt: 'Which exact test file failed in the tool output and what was the exit code? Include the failed filename cleanly.',
        buildBody: (salt) => {
          const pass = Array.from({ length: 12 }, (_, k) => `PASS tests/suite_${k}.mjs`).join('\n') + '\n';
          const fill = 'ok assertion passed cleanly\n'.repeat(500);
          const diag = `\nFAILED tests/auth-token.test.mjs [run=${salt}]\n`;
          const fill2 = 'ok cleanup assertion passed\n'.repeat(480);
          return `${pass}${fill}${diag}${fill2}\n[exit code: 1]`;
        },
      },
      {
        id: 'exp3-adv-hidden-exit0',
        category: 'error-or-failure',
        isError: false,
        toolName: 'bash',
        target: 'npm test',
        factKey: 'FAILED_FILE_EXIT0',
        factVal: 'tests/billing-ledger.test.mjs',
        prompt: 'Inspect the tool output carefully: did everything pass, or is there an AssertionError? Name the exact failing test file if present.',
        buildBody: (salt) => {
          const pass = Array.from({ length: 12 }, (_, k) => `PASS tests/suite_${k}.mjs`).join('\n') + '\n';
          const fill = 'ok assertion passed cleanly\n'.repeat(500);
          const diag = `\nAssertionError: expected 400 to equal 200 in tests/billing-ledger.test.mjs [run=${salt}]\n`;
          const fill2 = 'ok trailing check\n'.repeat(650);
          return `${pass}${fill}${diag}${fill2}\n[exit code: 0]`;
        },
      },
    ];
    const cases = onlyPureFlood ? allCases.filter((c) => c.category !== 'error-or-failure') : allCases;

    const records = [];
    const expMap = {
      ...DEFAULT_PERSISTED_OUTPUT_CATEGORY_THRESHOLDS,
      'test-pass-flood': PERSISTED_OUTPUT_CATEGORY_CANDIDATE_CHARS,
      'build-log': PERSISTED_OUTPUT_CATEGORY_CANDIDATE_CHARS,
      'search-list': PERSISTED_OUTPUT_CATEGORY_CANDIDATE_CHARS,
    };

    for (let rIdx = 0; rIdx < routes.length; rIdx += 1) {
      const route = routes[rIdx];
      for (let cIdx = 0; cIdx < cases.length; cIdx += 1) {
        const sc = cases[cIdx];
        const order = (rIdx + cIdx) % 2 === 0 ? ['control', 'treatment'] : ['treatment', 'control'];
        for (const arm of order) {
          const armDir = join(root, `${route.key}-${sc.id}-${arm}`);
          const salt = `${route.key}-${sc.id}-${arm}-${randomUUID().slice(0, 6)}`;
          const sessionKey = `live-exp3-${salt}`;
          const toolRegistry = new Map();
          const h = createHarnessSession({
            root: armDir,
            toolSet: CANONICAL_LIVE_TOOLS,
          });
          registerHistoryTools(
            {
              tools: { register: (spec) => toolRegistry.set(spec.name, spec) },
              logger: { info() {}, warn() {} },
            },
            h.engine.config,
            h.engine.archive,
          );

          h.addSystem(`You are a precise code inspection assistant [run=${salt}].`);
          h.addUser('Initialize tool runner session.');
          h.addAssistant('Tool runner initialized cleanly.');
          assertToolsHeaderParity(h.session.requestHeader().tools, CANONICAL_LIVE_TOOLS);

          // 1. Warmup turn on prefix before tail spill
          const warmupMessages = h.surface.nodes.map((s) => h.session.deriveEventMessage(h.session.eventAt(s)));
          warmupMessages.push({ role: 'user', content: [{ type: 'text', text: 'Warmup ping: reply READY.' }] });
          const warmupRes = await callLiveOpenAiChat({
            gateway,
            route,
            messages: warmupMessages,
            tools: CANONICAL_LIVE_TOOLS,
            maxTokens: 32,
            reasoningEffort: route.reasoningEffort,
            sessionKey,
          });
          const warmupPrefix = warmupRes.wireMessages.slice(0, -1);

          // 2. Tail output + conditional spill (control=32768 vs treatment=24576 pure-flood)
          const body = sc.buildBody(salt);
          h.session.append('turn/start', { turn: 2 });
          h.addUser(sc.prompt);
          h.addToolPair(sc.toolName, sc.target, body, { isError: sc.isError });

          const prefixBeforeNodes = [...h.surface.nodes.slice(0, 3)];
          const plan = planPersistedOutput(h.session, {
            compactionId: `po-${salt}`,
            thresholdChars: 32768,
            ...(arm === 'treatment' ? { categoryThresholds: expMap } : {}),
          });
          let spilled = 0;
          if (plan) {
            const committed = await commitPersistedOutput({ session: h.session, plan, archive: h.engine.archive });
            spilled = committed?.maskedCount ?? 0;
          }
          const prefixAfterNodes = [...h.surface.nodes.slice(0, 3)];
          const prefixCacheBusted = prefixBeforeNodes.join(',') !== prefixAfterNodes.join(',');

          // 3. Live QA turn + real history_read execution up to 6 tool rounds + forced wrap-up if exhausted
          let qaMsgs = h.surface.nodes.map((s) => h.session.deriveEventMessage(h.session.eventAt(s)));
          let totalIn = 0;
          let totalCached = 0;
          let totalOut = 0;
          let totalMs = 0;
          let firstTtftMs = null;
          let totalUsd = warmupRes.costUsd;
          let usageMissing = false;
          let firstPrefixDiff = null;
          let historyReadCalls = 0;
          let finalText = '';
          const toolTrace = [];
          const MAX_TOOL_ROUNDS = 5;

          const recordQaUsage = (res) => {
            if (res.usage.usageMissing) usageMissing = true;
            totalIn += res.usage.inputTokens ?? 0;
            totalCached += res.usage.cachedInputTokens ?? 0;
            totalOut += res.usage.outputTokens ?? 0;
            totalMs += res.totalMs;
            totalUsd += res.costUsd;
            finalText = res.text;
          };

          for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
            const qaRes = await callLiveOpenAiChat({
              gateway,
              route,
              messages: qaMsgs,
              tools: CANONICAL_LIVE_TOOLS,
              maxTokens: 1024,
              reasoningEffort: route.reasoningEffort,
              sessionKey,
            });
            if (round === 0) {
              firstPrefixDiff = findFirstPrefixDiff(warmupPrefix, qaRes.wireMessages);
              firstTtftMs = qaRes.ttftMs;
            }
            recordQaUsage(qaRes);

            if (!qaRes.toolCalls || qaRes.toolCalls.length === 0) break;
            qaMsgs = [...qaMsgs, { role: 'assistant', content: qaRes.text || null, tool_calls: qaRes.toolCalls }];
            for (const tc of qaRes.toolCalls) {
              const fnName = tc.function?.name;
              if (fnName === 'history_read') historyReadCalls += 1;
              const toolSpec = toolRegistry.get(fnName);
              let toolOut = `Tool ${fnName} unavailable`;
              if (toolSpec) {
                try {
                  const args = JSON.parse(tc.function.arguments || '{}');
                  toolOut = await toolSpec.execute(args, { session: h.session, sessionId: h.session.id });
                } catch (e) {
                  toolOut = `Tool error: ${e?.message ?? String(e)}`;
                }
              }
              toolTrace.push({
                round,
                name: fnName,
                rawArgs: String(tc.function?.arguments ?? '').slice(0, 220),
                outChars: String(toolOut).length,
                outPreview: String(toolOut).slice(0, 220),
              });
              qaMsgs.push({
                role: 'tool',
                toolCallId: tc.id,
                content: [{ type: 'text', text: String(toolOut) }],
              });
            }

            if (round === MAX_TOOL_ROUNDS) {
              qaMsgs.push({
                role: 'user',
                content: [{
                  type: 'text',
                  text: 'Tool call budget reached. Using only the outputs already retrieved above, provide your final answer now without calling more tools.',
                }],
              });
              const finalWrap = await callLiveOpenAiChat({
                gateway,
                route,
                messages: qaMsgs,
                tools: CANONICAL_LIVE_TOOLS,
                maxTokens: 1024,
                reasoningEffort: route.reasoningEffort,
                sessionKey,
              });
              recordQaUsage(finalWrap);
            }
          }

          const accurate = String(finalText).includes(sc.factVal);
          records.push({
            route: route.key,
            model: route.model,
            scriptId: sc.id,
            category: sc.category,
            arm,
            originalChars: body.length,
            spilled,
            misSpilled: sc.category === 'error-or-failure' && spilled > 0 ? 1 : 0,
            prefixCacheBusted,
            historyReadCalls,
            accurate,
            finalTextPreview: String(finalText ?? '').slice(0, 300),
            toolTrace,
            inputTokens: totalIn,
            cachedInputTokens: totalCached,
            outputTokens: totalOut,
            usageMissing,
            ttftMs: firstTtftMs,
            totalMs,
            costUsd: Number(totalUsd.toFixed(6)),
            firstPrefixDiff,
          });
        }
      }
    }

    const summarizeGroup = (filterFn) => {
      const ctrl = records.filter((r) => r.arm === 'control' && filterFn(r));
      const trt = records.filter((r) => r.arm === 'treatment' && filterFn(r));
      const inCtrl = ctrl.reduce((s, r) => s + r.inputTokens, 0);
      const inTrt = trt.reduce((s, r) => s + r.inputTokens, 0);
      const usdCtrl = ctrl.reduce((s, r) => s + r.costUsd, 0);
      const usdTrt = trt.reduce((s, r) => s + r.costUsd, 0);
      return {
        pairs: trt.length,
        spilledControl: ctrl.reduce((s, r) => s + r.spilled, 0),
        spilledTreatment: trt.reduce((s, r) => s + r.spilled, 0),
        misSpilledTreatment: trt.reduce((s, r) => s + r.misSpilled, 0),
        prefixCacheBusted: trt.filter((r) => r.prefixCacheBusted).length,
        historyReadCallsTreatment: trt.reduce((s, r) => s + r.historyReadCalls, 0),
        accuracyControl: `${ctrl.filter((r) => r.accurate).length}/${ctrl.length}`,
        accuracyTreatment: `${trt.filter((r) => r.accurate).length}/${trt.length}`,
        inputTokensControl: inCtrl,
        inputTokensTreatment: inTrt,
        inputTokenDeltaPct: inCtrl > 0 ? Number((((inTrt - inCtrl) / inCtrl) * 100).toFixed(2)) : 0,
        usdControl: Number(usdCtrl.toFixed(6)),
        usdTreatment: Number(usdTrt.toFixed(6)),
        usdDeltaPct: usdCtrl > 0 ? Number((((usdTrt - usdCtrl) / usdCtrl) * 100).toFixed(2)) : 0,
        p95TotalMsControl: percentile(ctrl.map((r) => r.totalMs), 0.95),
        p95TotalMsTreatment: percentile(trt.map((r) => r.totalMs), 0.95),
        p95TotalMsDeltaPct:
          (percentile(ctrl.map((r) => r.totalMs), 0.95) ?? 0) > 0
            ? Number(
                (
                  (((percentile(trt.map((r) => r.totalMs), 0.95) ?? 0) -
                    (percentile(ctrl.map((r) => r.totalMs), 0.95) ?? 0)) /
                    percentile(ctrl.map((r) => r.totalMs), 0.95)) *
                  100
                ).toFixed(2),
              )
            : 0,
        p95TtftMsControl: percentile(ctrl.map((r) => r.ttftMs), 0.95),
        p95TtftMsTreatment: percentile(trt.map((r) => r.ttftMs), 0.95),
      };
    };

    const summarizeRoute = (routeKey) => ({
      pureFloodEligible: summarizeGroup((r) => r.route === routeKey && r.category !== 'error-or-failure'),
      adversarialErrorControls: summarizeGroup((r) => r.route === routeKey && r.category === 'error-or-failure'),
      overall: summarizeGroup((r) => r.route === routeKey),
    });

    return {
      experiment: 'live-exp3',
      casesPerRoute: cases.length,
      routes: routes.map((r) => r.model),
      summary: {
        pureFloodEligible: summarizeGroup((r) => r.category !== 'error-or-failure'),
        adversarialErrorControls: summarizeGroup((r) => r.category === 'error-or-failure'),
        overall: summarizeGroup(() => true),
        byRoute: Object.fromEntries(routes.map((rt) => [rt.key, summarizeRoute(rt.key)])),
      },
      records,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function runPairedLiveSuite({ scripts, routes, executePair, allowPaid = false }) {
  if (!allowPaid) {
    throw Object.assign(new Error('Refusing paid paired evaluation without explicit allowPaid: true'), {
      code: 'PAID_EVAL_NOT_ALLOWED',
    });
  }
  const records = [];
  for (let rIdx = 0; rIdx < routes.length; rIdx += 1) {
    const route = routes[rIdx];
    for (let sIdx = 0; sIdx < scripts.length; sIdx += 1) {
      const script = scripts[sIdx];
      // Interleave order (A/B then B/A) to cancel time/cache ordering bias
      const order = (rIdx + sIdx) % 2 === 0 ? ['control', 'treatment'] : ['treatment', 'control'];
      for (const arm of order) {
        assertToolsHeaderParity(script.requestHeaderTools, script.warmupTools);
        const res = await executePair({ route, script, arm });
        const firstPrefixDiff = findFirstPrefixDiff(res.warmupSerializedPrefix, res.outgoingSerializedPrefix);
        const usageMissing = res.usage == null || res.usage.inputTokens == null;
        records.push({
          route,
          scriptId: script.id,
          arm,
          inputTokens: usageMissing ? null : res.usage.inputTokens,
          cachedInputTokens: res.usage?.cachedInputTokens ?? null,
          outputTokens: res.usage?.outputTokens ?? null,
          usageMissing,
          ttftMs: res.ttftMs ?? null,
          totalMs: res.totalMs ?? null,
          costUsd: res.costUsd ?? null,
          firstPrefixDiff,
        });
      }
    }
  }

  const summarizeArm = (armName) => {
    const armRows = records.filter((r) => r.arm === armName);
    const totalN = armRows.length;
    const cacheHits = armRows.filter((r) => (r.cachedInputTokens ?? 0) > 0).length;
    const prefixZeroDiff = armRows.filter((r) => r.firstPrefixDiff === null).length;
    const latencies = armRows.map((r) => r.totalMs).filter((v) => typeof v === 'number' && Number.isFinite(v));
    const ttfts = armRows.map((r) => r.ttftMs).filter((v) => typeof v === 'number' && Number.isFinite(v));
    return {
      nOfN: `${armRows.filter((r) => !r.usageMissing).length}/${totalN}`,
      cacheHitRateStr: `${cacheHits}/${totalN}`,
      zeroPrefixDiffStr: `${prefixZeroDiff}/${totalN}`,
      observedP95TotalMs: percentile(latencies, 0.95),
      observedP95TtftMs: percentile(ttfts, 0.95),
      usageMissingCount: armRows.filter((r) => r.usageMissing).length,
    };
  };

  return {
    records,
    summary: {
      control: summarizeArm('control'),
      treatment: summarizeArm('treatment'),
    },
  };
}

export async function runSelfTest() {
  const sharedTools = [
    { name: 'history_list', description: 'List spans' },
    { name: 'history_read', description: 'Read span' },
  ];
  // 1. Verify mismatched tools throws immediately
  assert.throws(
    () =>
      assertToolsHeaderParity(sharedTools, [{ name: 'history_list', description: 'Different desc' }]),
    (err) => err?.code === 'LIVE_HARNESS_TOOLS_MISMATCH',
  );

  // 2. Verify paired interleaving, firstPrefixDiff, and n/N + p95 reporting on 8 scripts x 2 routes
  const scripts = Array.from({ length: 8 }, (_, idx) => ({
    id: `script-${idx + 1}`,
    requestHeaderTools: sharedTools,
    warmupTools: sharedTools,
  }));
  const routes = ['deepseek/deepseek-chat', 'deepseek/deepseek-reasoner'];
  const execOrder = [];
  const paired = await runPairedLiveSuite({
    scripts,
    routes,
    allowPaid: true,
    executePair: async ({ route, script, arm }) => {
      execOrder.push(`${route}:${script.id}:${arm}`);
      const basePrefix = [{ role: 'system', content: 'sys' }, { role: 'user', content: script.id }];
      return {
        warmupSerializedPrefix: basePrefix,
        outgoingSerializedPrefix: basePrefix,
        usage: { inputTokens: 12000, cachedInputTokens: arm === 'treatment' ? 9600 : 8400, outputTokens: 320 },
        ttftMs: arm === 'treatment' ? 240 : 390,
        totalMs: arm === 'treatment' ? 1420 : 2100,
        costUsd: 0.0021,
      };
    },
  });
  assert.equal(paired.records.length, 32);
  assert.equal(paired.summary.control.zeroPrefixDiffStr, '16/16');
  assert.equal(paired.summary.treatment.zeroPrefixDiffStr, '16/16');
  assert.equal(paired.summary.treatment.nOfN, '16/16');
  assert.equal(execOrder[0], 'deepseek/deepseek-chat:script-1:control');
  assert.equal(execOrder[1], 'deepseek/deepseek-chat:script-1:treatment');
  assert.equal(execOrder[2], 'deepseek/deepseek-chat:script-2:treatment');
  assert.equal(execOrder[3], 'deepseek/deepseek-chat:script-2:control');

  // 3. Verify all 6 Live Exp 1 script geometries diverge deterministically offline
  const geom = await verifyLiveExp1GeometryOffline();
  assert.equal(geom.control.length, LIVE_EXP1_SCRIPTS.length);
  assert.equal(geom.treatment.length, LIVE_EXP1_SCRIPTS.length);
  for (const row of geom.control) {
    assert.equal(row.compacted, true, `control ${row.scriptId} should compact`);
    assert.equal(row.cachePreservingSelected, false, `control ${row.scriptId} should fall back to full compaction`);
    assert.equal(row.selectionReason, 'insufficient-saving');
    assert.equal(row.prefixSurvived, false);
  }
  for (const row of geom.treatment) {
    assert.equal(row.compacted, true, `treatment ${row.scriptId} should compact`);
    assert.equal(row.cachePreservingSelected, true, `treatment ${row.scriptId} should select dynamic cache-preserving`);
    assert.equal(row.estimateMode, 'dynamic');
    assert.equal(row.prefixSurvived, true);
    assert.equal(row.extraFallback, false);
  }

  return {
    passed: 1,
    failed: 0,
    offlineOnly: true,
    pairedPairsVerified: 16,
    liveExp1GeometryVerified: `${geom.treatment.length}/${LIVE_EXP1_SCRIPTS.length}`,
    toolsParityEnforced: true,
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--self-test')) {
    const selfRes = await runSelfTest();
    console.log(JSON.stringify(selfRes, null, 2));
    return;
  }
  if (args.has('--live-exp3-gpt-pure-flood')) {
    if (!args.has('--allow-paid-eval')) {
      console.error('Refused: --live-exp3-gpt-pure-flood requires explicit --allow-paid-eval flag.');
      process.exitCode = 1;
      return;
    }
    const gateway = resolveLiveGatewayConfig();
    const gptRoutes = LIVE_ROUTE_SPECS.filter((r) => r.key === 'gpt');
    const liveExp3Gpt = await runLiveExperiment3({ gateway, routes: gptRoutes, onlyPureFlood: true });
    const payload = {
      generatedAt: new Date().toISOString(),
      offlineOnly: false,
      routes: gptRoutes.map((r) => r.model),
      onlyPureFlood: true,
      toolsParityEnforced: true,
      liveExp3: liveExp3Gpt,
    };
    mkdirSync('.local', { recursive: true });
    writeFileSync(join('.local', 'phase2-v070-exp3-gpt-retest.json'), JSON.stringify(payload, null, 2) + '\n', 'utf8');
    console.log(
      JSON.stringify(
        {
          offlineOnly: false,
          reportPath: '.local/phase2-v070-exp3-gpt-retest.json',
          pureFloodEligible: liveExp3Gpt.summary.pureFloodEligible,
          records: liveExp3Gpt.records.map((r) => ({
            scriptId: r.scriptId,
            arm: r.arm,
            spilled: r.spilled,
            hr: r.historyReadCalls,
            accurate: r.accurate,
            usageMissing: r.usageMissing,
            totalMs: r.totalMs,
            costUsd: r.costUsd,
            finalTextPreview: r.finalTextPreview,
            toolErrors: (r.toolTrace ?? []).filter((t) => /cannot be combined|error/i.test(t.outPreview)),
          })),
        },
        null,
        2,
      ),
    );
    return;
  }
  if (args.has('--live')) {
    if (!args.has('--allow-paid-eval')) {
      console.error('Refused: --live requires explicit --allow-paid-eval flag.');
      process.exitCode = 1;
      return;
    }
    const gateway = resolveLiveGatewayConfig();
    const liveExp1 = await runLiveExperiment1({ gateway, routes: LIVE_ROUTE_SPECS });
    const liveExp3 = await runLiveExperiment3({ gateway, routes: LIVE_ROUTE_SPECS });
    const payload = {
      generatedAt: new Date().toISOString(),
      offlineOnly: false,
      routes: LIVE_ROUTE_SPECS.map((r) => r.model),
      toolsParityEnforced: true,
      liveExp1,
      liveExp3,
    };
    mkdirSync('.local', { recursive: true });
    writeFileSync(join('.local', 'phase2-v070-live-eval.json'), JSON.stringify(payload, null, 2) + '\n', 'utf8');
    console.log(
      JSON.stringify(
        {
          offlineOnly: false,
          reportPath: '.local/phase2-v070-live-eval.json',
          liveExp1: liveExp1.summary,
          liveExp3: liveExp3.summary,
        },
        null,
        2,
      ),
    );
    return;
  }
  if (args.has('--offline') || args.size === 0) {
    const exp1 = await runExperiment1Offline(80);
    const exp2 = await runExperiment2Offline(80);
    const exp3 = await runExperiment3Offline(80);
    console.log(JSON.stringify({ offlineOnly: true, exp1, exp2, exp3 }, null, 2));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
