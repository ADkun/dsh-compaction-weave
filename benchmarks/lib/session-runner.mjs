import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT } from './config.mjs';
import { mountArmEngine } from './engine-mount.mjs';
import { withFileLock } from './file-lock.mjs';
import {
  callModelWithRetry,
  createOpenAiPiAdapter,
  createOpenAiWire,
  loadHostModules,
  makeRedactor,
  resolveApiKey,
} from './openai-wire.mjs';

let weaveRegionMod = null;
async function loadWeaveRegion() {
  if (!weaveRegionMod) {
    weaveRegionMod = await import(pathToFileURL(path.join(PROJECT_ROOT, 'lib/region.js')));
  }
  return weaveRegionMod;
}

export function appendJsonl(resultsDir, benchId, record) {
  fs.mkdirSync(resultsDir, { recursive: true });
  const p = path.join(resultsDir, `${benchId}.jsonl`);
  withFileLock(p, () => {
    fs.appendFileSync(p, JSON.stringify(record) + '\n', 'utf8');
  });
}

export function loadCompletedKeys(resultsDir, benchId) {
  const p = path.join(resultsDir, `${benchId}.jsonl`);
  const map = new Map();
  if (!fs.existsSync(p)) return map;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.status === 'completed') {
        const modelKey = obj.modelId ?? obj.model;
        map.set(`${obj.taskId}::${modelKey}::${obj.arm}`, obj);
      }
    } catch {}
  }
  return map;
}

export function loadBenchRecords(resultsDir, benchId) {
  const p = path.join(resultsDir, `${benchId}.jsonl`);
  if (!fs.existsSync(p)) return [];
  const byKey = new Map();
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      const modelKey = obj.modelId ?? obj.model;
      const k = `${obj.taskId}::${modelKey}::${obj.arm}`;
      const prev = byKey.get(k);
      if (!prev || obj.status === 'completed' || prev.status !== 'completed') {
        byKey.set(k, obj);
      }
    } catch {}
  }
  return [...byKey.values()];
}

export function createBenchSession(host, { benchId, taskId, modelSpec, maxTokens = 16384, systemPrompt = 'You are a helpful AI assistant.', customTools = [] }) {
  const { Session } = host;
  const session = Session.create(`${benchId}-${taskId}-${modelSpec.id}-${randomUUID().slice(0, 8)}`);
  const headerCfg = {
    provider: 'bench',
    model: modelSpec.model,
    maxTokens,
  };
  if (modelSpec.reasoningEffort && modelSpec.reasoningEffort !== 'none') {
    headerCfg.reasoningEffort = modelSpec.reasoningEffort;
  }
  session.append('request/header', {
    header: {
      config: headerCfg,
      ...(customTools.length > 0
        ? { tools: customTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) }
        : {}),
    },
    reason: 'initial',
  });
  session.append('system/message', {
    message: {
      id: randomUUID(),
      role: 'system',
      content: [{ type: 'text', text: systemPrompt }],
      source: { kind: 'system-prompt' },
    },
  }, { surfaceOp: 'append' });
  return session;
}

export function appendSyntheticTurn(session, { turn, userText, userSource = { kind: 'user' }, assistantText, toolCalls = [], modelSpec }) {
  session.append('turn/start', { turn });
  if (userText !== undefined && userText !== null) {
    session.append('user/message', {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: String(userText) }],
      source: userSource,
    }, { surfaceOp: 'append' });
  }
  if (toolCalls.length > 0) {
    for (let i = 0; i < toolCalls.length; i++) {
      const step = i + 1;
      const tc = toolCalls[i];
      session.append('step/start', { turn, step });
      const callId = tc.id ?? `tc_${turn}_${step}_${randomUUID().slice(0, 6)}`;
      session.append('assistant/message', {
        turn,
        step,
        stream: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        message: {
          id: randomUUID(),
          role: 'assistant',
          content: [{ type: 'tool-call', id: callId, name: tc.name, arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}) }],
          source: { kind: 'model', provider: 'bench', model: modelSpec.model },
        },
      }, { surfaceOp: 'append' });
      session.append('tool/result', {
        turn,
        step,
        message: {
          id: randomUUID(),
          role: 'toolResult',
          content: [{ type: 'text', text: String(tc.result ?? '') }],
          isError: Boolean(tc.isError),
          source: tc.source ?? { kind: 'tool-result', callId, toolName: tc.name },
        },
      }, { surfaceOp: 'append' });
      session.append('step/end', { turn, step });
    }
    if (assistantText) {
      const step = toolCalls.length + 1;
      session.append('step/start', { turn, step });
      session.append('assistant/message', {
        turn,
        step,
        stream: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        message: {
          id: randomUUID(),
          role: 'assistant',
          content: [{ type: 'text', text: String(assistantText) }],
          source: { kind: 'model', provider: 'bench', model: modelSpec.model },
        },
      }, { surfaceOp: 'append' });
      session.append('step/end', { turn, step });
    }
  } else if (assistantText) {
    session.append('step/start', { turn, step: 1 });
    session.append('assistant/message', {
      turn,
      step: 1,
      stream: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      message: {
        id: randomUUID(),
        role: 'assistant',
        content: [{ type: 'text', text: String(assistantText) }],
        source: { kind: 'model', provider: 'bench', model: modelSpec.model },
      },
    }, { surfaceOp: 'append' });
    session.append('step/end', { turn, step: 1 });
  }
  session.append('turn/end', { turn });
}

/**
 * Classify terminal error chains so `BUDGET_HARD_STOP` nested inside compaction capacity wrappers
 * always surfaces deterministically as `{ status: 'budget-capped', errorCode: 'BUDGET_HARD_STOP' }`.
 */
export function classifySessionError(err) {
  const queue = [err];
  const seen = new Set();
  while (queue.length > 0 && seen.size < 16) {
    const cur = queue.shift();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    const code = String(cur.code ?? '');
    const msg = String(cur.message ?? '');
    if (/BUDGET_HARD_STOP/i.test(code) || /BUDGET_HARD_STOP/i.test(msg)) {
      return { status: 'budget-capped', errorCode: 'BUDGET_HARD_STOP' };
    }
    if (cur.cause) queue.push(cur.cause);
    if (cur.originalError) queue.push(cur.originalError);
    if (Array.isArray(cur.errors)) queue.push(...cur.errors);
  }
  const strHit = /BUDGET_HARD_STOP/i.test(String(err ?? ''));
  if (strHit) return { status: 'budget-capped', errorCode: 'BUDGET_HARD_STOP' };
  return { status: 'failed', errorCode: err?.code ?? 'ERROR' };
}

export async function runIsolatedArm({
  runConfig,
  benchId,
  taskId,
  modelSpec,
  armName,
  systemPrompt,
  customTools = [],
  thresholdRatio,
  retainRatio,
  weaveOverrides = {},
  episodeFn,
}) {
  const host = await loadHostModules(runConfig.hostModules);
  const { inspectCompactionEntryState, selectCompactableRange } = await loadWeaveRegion();
  const benchMeta = runConfig.manifest?.benchmarks?.[benchId] ?? {};
  const effThresholdRatio = thresholdRatio ?? benchMeta.thresholdRatio ?? 0.14;
  const effRetainRatio = retainRatio ?? benchMeta.retainRatio ?? 0.03;
  const maxTokens = modelSpec.maxTokens ?? runConfig.maxTokens ?? 16384;
  const apiKey = resolveApiKey(modelSpec.apiKeyEnv);
  const redact = makeRedactor(apiKey);

  const resultsDir = path.join(runConfig.outDir, 'results');
  const runId = `${benchId}-${taskId}-${modelSpec.id}-${armName}-${randomUUID().slice(0, 6)}`.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const scratchDir = path.join(runConfig.outDir, 'scratch', runId);
  fs.mkdirSync(scratchDir, { recursive: true });

  const wire = createOpenAiWire({
    benchId,
    taskId,
    modelSpec,
    armName,
    apiKey,
    runDir: runConfig.outDir,
    budget: runConfig.budget,
    redact,
  });
  const wirePort = await wire.listen();
  const baseURL = `http://127.0.0.1:${wirePort}/r/${encodeURIComponent(runId)}/v1`;

  const diagnostics = [];
  const sessionOverrides = {};
  let piWrap = null;
  let mounted = null;
  const startedAt = performance.now();

  let stage1OnlyCount = 0;
  let stage2SummaryCount = 0;
  let compactionCount = 0;
  let stage1WallMs = 0;
  let stage2WallMs = 0;
  let totalSteps = 0;
  let protocolErrorCount = 0;
  let peakMeterTokens = 0;
  const compactionSnapshots = [];
  const historyToolsCalled = { history_list: 0, history_search: 0, history_read: 0, hits: 0 };

  try {
    piWrap = createOpenAiPiAdapter(host, baseURL, modelSpec, { apiKey, redact }, (m) => diagnostics.push(m));
    const adapter = piWrap.adapter;
    const session = createBenchSession(host, { benchId, taskId, modelSpec, maxTokens, systemPrompt, customTools });
    const customToolMap = new Map(customTools.map((t) => [t.name, t]));

    const llmCtxObj = {
      async resolveModelInfo() {
        return {
          context: { contextWindow: mounted?.contextWindow ?? modelSpec.contextWindow },
          defaultMaxTokens: maxTokens,
        };
      },
      async *stream(opts) {
        const res = await callModelWithRetry(
          host,
          adapter,
          { ...opts, sessionId: runId },
          { modelSpec, sessionOverrides, stripReasoningModels: wire.stripReasoningModels },
        );
        protocolErrorCount += res.protocolErrors ?? 0;
        const text = res.asm.blocks().filter((b) => b.type === 'text').map((b) => b.text).join('');
        if (text) yield { type: 'text-delta', index: 0, text };
        if (res.asm.usage) yield { type: 'usage', usage: JSON.parse(JSON.stringify(res.asm.usage)) };
        yield { type: 'finish', reason: JSON.parse(JSON.stringify(res.asm.finish)) };
      },
    };

    mounted = await mountArmEngine({
      host,
      armName,
      scratchDir,
      modelSpec,
      effectiveWindow: runConfig.effectiveWindow ?? 200000,
      maxTokens,
      thresholdRatio: effThresholdRatio,
      retainRatio: effRetainRatio,
      llmCtxObj,
      redact,
      diagnostics,
      weaveOverrides,
    });

    const agentObj = () => ({
      session,
      options: {
        provider: 'bench',
        model: sessionOverrides.model ?? modelSpec.model,
        ...(modelSpec.reasoningEffort && modelSpec.reasoningEffort !== 'none'
          ? { reasoningEffort: modelSpec.reasoningEffort }
          : {}),
      },
      runMaintenance: (fn) => fn(new AbortController().signal),
    });

    const surfaceMessages = () =>
      session.surface.nodes.map((seq) => session.deriveEventMessage(session.eventAt(seq))).filter(Boolean);

    const updatePeakMeter = () => {
      try {
        const m = mounted?.meterFn?.measure?.(session);
        if (m && Number.isFinite(m.totalTokens) && m.totalTokens > peakMeterTokens) {
          peakMeterTokens = m.totalTokens;
        }
        return m;
      } catch {
        return null;
      }
    };

    const triggerCompactionIfNeeded = async (trigger = 'pressure') => {
      if (!mounted.engine) return null;
      const beforeM = updatePeakMeter();
      const beforeMeasure = beforeM?.totalTokens ?? mounted.meterFn.measure(session).totalTokens;
      const callsBefore = wire.wireCalls.length;
      const tComp = performance.now();
      wire.setPhase('compaction');
      let res = null;
      try {
        if (armName.startsWith('weave') && typeof mounted.engine._spillTailToolOutputs === 'function') {
          await mounted.engine._spillTailToolOutputs(agentObj(), AbortSignal.timeout(60000)).catch(() => {});
        }
        res = await mounted.engine.compactIfNeeded(agentObj(), trigger, AbortSignal.timeout(300000));
      } finally {
        wire.setPhase('chat');
      }
      const wallMs = Math.round(performance.now() - tComp);
      const callsAfter = wire.wireCalls.length;
      const compCalls = wire.wireCalls.slice(callsBefore, callsAfter);
      const afterMeasure = mounted.meterFn.measure(session).totalTokens;

      if (res || afterMeasure < beforeMeasure) {
        compactionCount += 1;
        if (compCalls.length === 0) {
          stage1OnlyCount += 1;
          stage1WallMs += wallMs;
        } else {
          stage2SummaryCount += 1;
          stage2WallMs += wallMs;
        }
        compactionSnapshots.push({
          compactionNumber: compactionCount,
          trigger,
          beforeMeasure,
          afterMeasure,
          stage2Calls: compCalls.length,
          wallMs,
          stage1Only: compCalls.length === 0,
        });
      }
      return res;
    };

    const runTurn = async ({
      turnNum,
      userText,
      userSource = { kind: 'user' },
      phaseName = 'chat',
      append = true,
      maxSteps = 8,
      enableHistoryTools = true,
      autoCompactBeforeStep = true,
    }) => {
      const tTurn = performance.now();
      if (append) {
        session.append('turn/start', { turn: turnNum });
        session.append('user/message', {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: userText }],
          source: userSource,
        }, { surfaceOp: 'append' });
      }

      const activeToolDefs = [
        ...customTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
        ...(enableHistoryTools && mounted.registeredTools.size > 0
          ? [...mounted.registeredTools.values()].map(({ name, description, parameters }) => ({ name, description, parameters }))
          : []),
      ];

      let finalText = '';
      const turnToolTraces = [];
      const loopExtraMsgs = append ? [] : [{
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: userText }],
        source: userSource,
      }];

      for (let step = 1; step <= maxSteps; step++) {
        if (append) session.append('step/start', { turn: turnNum, step });
        updatePeakMeter();
        if (autoCompactBeforeStep && append) {
          await triggerCompactionIfNeeded('pressure');
        }
        wire.setPhase(phaseName);
        const turnMsgs = [...surfaceMessages(), ...loopExtraMsgs];

        let res;
        try {
          res = await callModelWithRetry(
            host,
            adapter,
            {
              provider: 'bench',
              model: sessionOverrides.model ?? modelSpec.model,
              ...(modelSpec.reasoningEffort && modelSpec.reasoningEffort !== 'none'
                ? { reasoningEffort: modelSpec.reasoningEffort }
                : {}),
              sessionId: runId,
              messages: turnMsgs,
              ...(activeToolDefs.length > 0 ? { tools: activeToolDefs } : {}),
              maxTokens,
              purpose: 'chat',
            },
            { modelSpec, sessionOverrides, stripReasoningModels: wire.stripReasoningModels },
          );
          protocolErrorCount += res.protocolErrors ?? 0;
        } catch (err) {
          protocolErrorCount += err.protocolErrors ?? 0;
          if (append) {
            session.append('step/end', { turn: turnNum, step });
            session.append('turn/end', { turn: turnNum, reason: { kind: 'error' } });
          }
          throw err;
        }

        totalSteps += 1;
        const blocks = res.asm.blocks();
        const txt = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
        if (txt) finalText = txt;
        const calls = blocks.filter((b) => b.type === 'tool-call');
        const astMsg = res.asm.message({
          provider: 'bench',
          model: res.modelUsed,
          replayState: res.asm.replayState,
        });

        if (append) {
          session.append('assistant/message', {
            turn: turnNum,
            step,
            message: astMsg,
            stream: [],
            ...(res.asm.usage ? { usage: res.asm.usage } : {}),
          }, { surfaceOp: 'append' });
        } else {
          loopExtraMsgs.push(astMsg);
        }

        if (calls.length === 0) {
          if (append) session.append('step/end', { turn: turnNum, step });
          break;
        }

        for (const call of calls) {
          let parsedArgs = {};
          try { parsedArgs = JSON.parse(call.arguments || '{}'); } catch {}
          let toolOutput = '';
          let isError = false;
          let toolSource = { kind: 'tool-result', callId: call.id, toolName: call.name };

          if (mounted.registeredTools.has(call.name)) {
            const spec = mounted.registeredTools.get(call.name);
            toolOutput = String(await spec.execute(parsedArgs, { session: { id: session.id } }));
            if (call.name in historyToolsCalled) {
              historyToolsCalled[call.name] += 1;
              if (!/no match|not found|empty|0 result/i.test(toolOutput) && toolOutput.trim().length > 20) {
                historyToolsCalled.hits += 1;
              }
            }
          } else if (customToolMap.has(call.name)) {
            const custom = customToolMap.get(call.name);
            try {
              const out = await custom.execute(parsedArgs, { session, scratchDir, turnNum, step });
              if (out && typeof out === 'object' && 'text' in out) {
                toolOutput = String(out.text ?? '');
                isError = Boolean(out.isError);
                if (out.source) toolSource = { ...toolSource, ...out.source };
              } else {
                toolOutput = String(out ?? '');
              }
            } catch (toolErr) {
              toolOutput = `Tool error: ${toolErr?.message ?? String(toolErr)}`;
              isError = true;
            }
          } else {
            toolOutput = `Unknown tool ${call.name}`;
            isError = true;
          }

          turnToolTraces.push({ step, tool: call.name, args: parsedArgs, resultLen: toolOutput.length, isError });
          const tMsg = {
            id: randomUUID(),
            role: 'toolResult',
            content: [{ type: 'text', text: toolOutput }],
            isError,
            source: toolSource,
          };
          if (append) {
            session.append('tool/result', { turn: turnNum, step, message: tMsg }, { surfaceOp: 'append' });
          } else {
            loopExtraMsgs.push(tMsg);
          }
        }
        if (append) {
          session.append('step/end', { turn: turnNum, step });
          mounted?.emit?.('agent/post-step', { agent: agentObj(), session });
        }
      }
      if (append) {
        updatePeakMeter();
        session.append('turn/end', { turn: turnNum });
        mounted?.emit?.('session/event', session, { type: 'turn/end', data: { turn: turnNum } });
      }
      return { text: finalText, toolTraces: turnToolTraces, wallMs: Math.round(performance.now() - tTurn) };
    };

    const evalRes = await episodeFn({
      session,
      runTurn,
      triggerCompactionIfNeeded,
      agentObj,
      mounted,
      wire,
      modelSpec,
      scratchDir,
      host,
    });

    await wire.flushWire();
    const calls = wire.wireCalls;
    const endToEndWallMs = Math.round(performance.now() - startedAt);

    const preCalls = calls.filter((c) => c.phase.startsWith('before') || c.phase === 'pre-compact-probe');
    const compCalls = calls.filter((c) => c.phase === 'compaction');
    const postCalls = calls.filter((c) => c.phase.startsWith('after') || c.phase === 'post-compact');

    const wireBeforeInput =
      preCalls.at(-1)?.usage?.inputTokens ??
      compactionSnapshots[0]?.beforeMeasure ??
      null;
    const wireAfterCompactionInput =
      postCalls[0]?.usage?.inputTokens ??
      compactionSnapshots[0]?.afterMeasure ??
      null;
    const effectiveCompressionPct =
      wireBeforeInput && wireAfterCompactionInput
        ? Math.round(((wireBeforeInput - wireAfterCompactionInput) / wireBeforeInput) * 10000) / 100
        : null;
    const compressionRatio =
      wireBeforeInput && wireAfterCompactionInput && wireAfterCompactionInput > 0
        ? Math.round((wireBeforeInput / wireAfterCompactionInput) * 1000) / 1000
        : null;

    const pctFor = (arr) => {
      const valid = arr.filter((c) => (c.usage?.inputTokens ?? 0) > 0);
      if (!valid.length) return null;
      const totIn = valid.reduce((s, c) => s + (c.usage.inputTokens ?? 0), 0);
      const totCached = valid.reduce((s, c) => s + (c.usage.cachedInputTokens ?? 0), 0);
      return totIn > 0 ? Math.round((totCached / totIn) * 10000) / 100 : null;
    };

    const compactionSelfPct = compCalls.length ? pctFor(compCalls) : null;
    const r1Calls = calls.filter((c) => c.phase === 'after-R1');
    const r2to6Calls = calls.filter((c) => /^after-R[2-6]$/.test(c.phase));
    const R1Pct = r1Calls.length ? pctFor(r1Calls) : (postCalls.length ? pctFor([postCalls[0]]) : null);
    const R2ToR6SteadyPct = r2to6Calls.length
      ? pctFor(r2to6Calls)
      : postCalls.length > 1
        ? pctFor(postCalls.slice(1))
        : null;

    const totalInputTokens = calls.reduce((s, c) => s + (c.usage?.inputTokens ?? 0), 0);
    const totalCachedInputTokens = calls.reduce((s, c) => s + (c.usage?.cachedInputTokens ?? 0), 0);
    const totalOutputTokens = calls.reduce((s, c) => s + (c.usage?.outputTokens ?? 0), 0);
    const peakWireInputTokens = calls.reduce((mx, c) => Math.max(mx, c.usage?.inputTokens ?? 0), 0);
    const overallCacheHitPct = totalInputTokens > 0 ? Math.round((totalCachedInputTokens / totalInputTokens) * 10000) / 100 : null;
    const usdVals = calls.map((c) => c.usd).filter((v) => typeof v === 'number' && Number.isFinite(v));
    const usd = usdVals.length > 0 ? Math.round(usdVals.reduce((s, v) => s + v, 0) * 1e7) / 1e7 : null;

    updatePeakMeter();
    let noTriggerDiagnostic = null;
    if (armName !== 'uncompressed' && mounted.thresholdTokens && peakMeterTokens >= mounted.thresholdTokens && compactionCount === 0) {
      try {
        const finalM = mounted.meterFn.measure(session);
        const entryState = inspectCompactionEntryState(session);
        const range = selectCompactableRange(session, finalM, mounted.retainTokens);
        noTriggerDiagnostic = {
          peakMeterTokens,
          peakWireInputTokens,
          thresholdTokens: mounted.thresholdTokens,
          retainTokens: mounted.retainTokens,
          finalMeasureTokens: finalM.totalTokens,
          surfaceLen: session.surface.nodes.length,
          openTurn: entryState.openTurn,
          unmatchedCompactionStart: Boolean(entryState.unmatchedCompactionStart),
          selectableRange: range,
        };
      } catch (diagErr) {
        noTriggerDiagnostic = { error: diagErr?.message ?? String(diagErr) };
      }
    }

    const auditRejectDir = path.join(scratchDir, 'audit-reject');
    const auditRejectCount = fs.existsSync(auditRejectDir)
      ? fs.readdirSync(auditRejectDir).filter((f) => f.endsWith('.json') || f.endsWith('.txt')).length
      : 0;
    const auditRetryCount = Math.max(0, compCalls.length - stage2SummaryCount);
    const routesUsed = [...new Set(calls.map((c) => c.modelRouteUsed).filter(Boolean))];
    const usedFallbackRoute = calls.some((c) => c.usedFallbackRoute);

    const record = {
      benchId,
      taskId: String(taskId),
      modelId: modelSpec.id,
      model: modelSpec.id,
      modelName: modelSpec.model,
      modelDisplay: modelSpec.label ?? modelSpec.model,
      arm: armName,
      modelRouteUsed: routesUsed.join(',') || modelSpec.model,
      usedFallbackRoute,
      controlledContextWindow: mounted.contextWindow,
      alignedThresholdTokens: mounted.thresholdTokens,
      alignedRetainTokens: mounted.retainTokens,
      passed: evalRes.passed,
      total: evalRes.total,
      accuracyPct: evalRes.accuracyPct ?? (evalRes.total > 0 ? Math.round((evalRes.passed / evalRes.total) * 10000) / 100 : 0),
      partialCredit: evalRes.partialCredit ?? null,
      wireBeforeInput,
      wireAfterCompactionInput,
      effectiveCompressionPct,
      compressionRatio,
      compactionTriggered: compactionCount > 0,
      compactionCount,
      stage1OnlyCount,
      stage2SummaryCount,
      stage1WallMs,
      stage2WallMs,
      totalCompactionWallMs: stage1WallMs + stage2WallMs,
      endToEndWallMs,
      compactionSelfPct,
      R1Pct,
      R2ToR6SteadyPct,
      totalInputTokens,
      totalCachedInputTokens,
      overallCacheHitPct,
      totalOutputTokens,
      peakMeterTokens,
      peakWireInputTokens,
      usd,
      totalSteps,
      stepsDeltaPct: null,
      historyToolsCalled,
      auditRejectCount,
      auditRetryCount,
      protocolErrorCount,
      compactionSnapshots,
      details: noTriggerDiagnostic ? { ...(evalRes.details ?? {}), noTriggerDiagnostic } : (evalRes.details ?? null),
      diagnosticsTail: diagnostics.slice(-20),
      status: 'completed',
      errorCode: null,
      completedAt: new Date().toISOString(),
    };

    appendJsonl(resultsDir, benchId, record);
    return record;
  } catch (err) {
    await wire.flushWire().catch(() => {});
    const calls = wire.wireCalls;
    const { status: errStatus, errorCode: normErrCode } = classifySessionError(err);
    const usdVals = calls.map((c) => c.usd).filter((v) => typeof v === 'number' && Number.isFinite(v));
    const usd = usdVals.length > 0 ? Math.round(usdVals.reduce((s, v) => s + v, 0) * 1e7) / 1e7 : null;
    const record = {
      benchId,
      taskId: String(taskId),
      modelId: modelSpec.id,
      model: modelSpec.id,
      modelName: modelSpec.model,
      modelDisplay: modelSpec.label ?? modelSpec.model,
      arm: armName,
      modelRouteUsed: sessionOverrides.model ?? modelSpec.model,
      usedFallbackRoute: Boolean(modelSpec.fallbackModel && (sessionOverrides.model ?? modelSpec.model) === modelSpec.fallbackModel),
      passed: 0,
      total: 1,
      accuracyPct: 0,
      partialCredit: null,
      compactionTriggered: compactionCount > 0,
      compactionCount,
      stage1OnlyCount,
      stage2SummaryCount,
      stage1WallMs,
      stage2WallMs,
      totalCompactionWallMs: stage1WallMs + stage2WallMs,
      endToEndWallMs: Math.round(performance.now() - startedAt),
      totalInputTokens: calls.reduce((s, c) => s + (c.usage?.inputTokens ?? 0), 0),
      totalCachedInputTokens: calls.reduce((s, c) => s + (c.usage?.cachedInputTokens ?? 0), 0),
      totalOutputTokens: calls.reduce((s, c) => s + (c.usage?.outputTokens ?? 0), 0),
      peakMeterTokens,
      peakWireInputTokens: calls.reduce((mx, c) => Math.max(mx, c.usage?.inputTokens ?? 0), 0),
      usd,
      totalSteps,
      historyToolsCalled,
      auditRejectCount: 0,
      auditRetryCount: 0,
      protocolErrorCount: protocolErrorCount + (err?.protocolErrors ?? 0),
      status: errStatus,
      errorCode: normErrCode,
      errorMessage: redact(err?.message ?? String(err)).slice(0, 400),
      completedAt: new Date().toISOString(),
    };
    appendJsonl(resultsDir, benchId, record);
    return record;
  } finally {
    piWrap?.dispose?.();
    await mounted?.cordisRoot?.stop?.().catch(() => {});
    wire.close();
  }
}
