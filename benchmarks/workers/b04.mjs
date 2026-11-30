import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { PROJECT_ROOT } from '../lib/config.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { extractJsonObject, parseWorkerArgs, printWorkerSummary } from './_common.mjs';

const SESSIONS = {
  'cb-session-engine': {
    title: 'Weave Engine Multi-Stage Refactor & Audit Verification',
    stages: [
      {
        stage: 1,
        files: ['lib/config.js', 'lib/prompt.js'],
        slice: [1, 1000],
        goal: 'Stage 1: Verify DEFAULT_CONFIG trigger/headroom parameters and constraint schema limits.',
        factKey: 'stage1_headroom',
        expected: { defaultHeadroom: 33000, windowClampMin: 65536 },
        prompt: 'Confirm Stage 1 config defaults strictly as JSON: {"defaultHeadroom": number, "windowClampMin": number}.',
      },
      {
        stage: 2,
        files: ['lib/window.js', 'lib/summary.js'],
        slice: [1, 900],
        goal: 'Stage 2: Audit window lock monotonicity and MAX_ROUTE_RECORDS eviction rules.',
        factKey: 'stage2_window',
        expected: { maxRouteRecords: 32 },
        prompt: 'Confirm Stage 2 window lock constants strictly as JSON: {"maxRouteRecords": number}.',
      },
      {
        stage: 3,
        files: ['lib/summary-retry.js', 'lib/audit.js', 'lib/summary.js'],
        slice: [1, 1085],
        goal: 'Stage 3: Inspect retry policy caps and layered audit facade exports.',
        factKey: 'stage3_retry',
        expected: { defaultRetryCount: 2, defaultRetryDelayMs: 1000 },
        prompt: 'Confirm Stage 3 retry defaults strictly as JSON: {"defaultRetryCount": number, "defaultRetryDelayMs": number}.',
      },
      {
        stage: 4,
        files: ['lib/engine/routing-budget.js', 'lib/engine/span-commit.js'],
        slice: [1, 700],
        goal: 'Stage 4: Inspect measure() step-cache invalidation and engine decoupling invariant.',
        factKey: 'stage4_meter',
        expected: { neverImportEngineJs: true, defaultHeadroom: 33000 },
        prompt: 'Confirm Stage 4 invariants strictly as JSON: {"neverImportEngineJs": boolean, "defaultHeadroom": number}.',
      },
      {
        stage: 5,
        files: ['lib/engine/span-commit.js'],
        slice: [900, 1912],
        goal: 'Stage 5: Verify audit rejection dump codes and cross-stage retention.',
        factKey: 'stage5_final',
        expected: { polarityCode: 'CONSTRAINT_POLARITY_LOST', defaultHeadroom: 33000, maxRouteRecords: 32 },
        prompt: 'Output final cross-stage JSON combining Stage 1, Stage 2, and Stage 5 facts: {"polarityCode": string, "defaultHeadroom": number, "maxRouteRecords": number}.',
      },
    ],
  },
  'cb-session-storage': {
    title: 'Archive Zstd, Microcompact & Session Memory Evolution',
    stages: [
      {
        stage: 1,
        files: ['lib/microcompact.js', 'lib/config.js'],
        slice: [1, 800],
        goal: 'Stage 1: Inspect microcompact thresholds and repeated-read deduplication.',
        factKey: 'stage1_micro',
        expected: { defaultKeepRecentTools: 4, defaultThresholdChars: 2000 },
        prompt: 'Confirm Stage 1 microcompact defaults strictly as JSON: {"defaultKeepRecentTools": number, "defaultThresholdChars": number}.',
      },
      {
        stage: 2,
        files: ['lib/observation-mask.js', 'lib/prompt.js'],
        slice: [1, 500],
        goal: 'Stage 2: Inspect Stage-1 observation mask source depth and stage ref bounds.',
        factKey: 'stage2_mask',
        expected: { maxMaskSourceDepth: 63, maxMaskStageRefs: 3840 },
        prompt: 'Confirm Stage 2 observation mask constants strictly as JSON: {"maxMaskSourceDepth": number, "maxMaskStageRefs": number}.',
      },
      {
        stage: 3,
        files: ['lib/persisted-output.js', 'lib/summary.js'],
        slice: [1, 900],
        goal: 'Stage 3: Verify persisted-output tail spill threshold and head/tail preview chars.',
        factKey: 'stage3_spill',
        expected: { thresholdChars: 32768, headChars: 1200 },
        prompt: 'Confirm Stage 3 persisted-output defaults strictly as JSON: {"thresholdChars": number, "headChars": number}.',
      },
      {
        stage: 4,
        files: ['lib/session-memory.js'],
        slice: [1, 1300],
        goal: 'Stage 4: Inspect background session memory cooldown and max-bytes limits.',
        factKey: 'stage4_sm',
        expected: { cooldownMs: 60000, maxBytes: 12288 },
        prompt: 'Confirm Stage 4 session-memory bounds strictly as JSON: {"cooldownMs": number, "maxBytes": number}.',
      },
      {
        stage: 5,
        files: ['lib/history-search.js', 'lib/session-memory.js'],
        slice: [1301, 2144],
        goal: 'Stage 5: Verify BM25F history search parameters and recall Stage 1+2+4 constants.',
        factKey: 'stage5_bm25',
        expected: { defaultKeepRecentTools: 4, maxMaskSourceDepth: 63, maxBytes: 12288 },
        prompt: 'Output final cross-stage JSON combining Stage 1, 2, and 4 facts: {"defaultKeepRecentTools": number, "maxMaskSourceDepth": number, "maxBytes": number}.',
      },
    ],
  },
};

function readRepoSlice(relPath, [start, end]) {
  const full = path.join(PROJECT_ROOT, relPath);
  if (!fs.existsSync(full)) return `// Missing ${relPath}`;
  const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
  return lines.slice(start - 1, end).map((l, idx) => `${start + idx}: ${l}`).join('\n');
}

const { runConfig, taskId, modelSpec, armName } = parseWorkerArgs('B04');
const spec = SESSIONS[taskId];
if (!spec) {
  throw new Error(`Unknown B04 session: ${taskId}`);
}

const rec = await runIsolatedArm({
  runConfig,
  benchId: 'B04',
  taskId,
  modelSpec,
  armName,
  systemPrompt:
    'You are a senior software engineer working through a continuous multi-stage codebase audit. ' +
    'Retain exact configuration constants, bounds, and error codes across all compaction cycles, ' +
    'and always reply strictly in valid JSON when requested.',
  weaveOverrides: armName.includes('session-memory')
    ? { sessionMemoryEnabled: true, sessionMemoryMinTokens: 16384, sessionMemoryUpdateIntervalTokens: 8192, sessionMemoryCooldownMs: 1000 }
    : {},
  episodeFn: async ({ session, runTurn, mounted, wire }) => {
    let turnNum = 1;
    let totalPassed = 0;
    let totalChecks = 0;
    const cycles = [];

    for (let sIdx = 0; sIdx < spec.stages.length; sIdx++) {
      const st = spec.stages[sIdx];
      const codeSnippets = st.files.map((f) => `// === ${f} ===\n${readRepoSlice(f, st.slice)}`).join('\n\n');
      const diagLog = Array.from({ length: 160 }, (_, i) =>
        `[stage-${st.stage} test-${i + 1}] PASS assertion #${i + 1} (${st.files[0]}) case=${st.factKey}_${i} latency=${12 + i}ms mem=${120 + i}MB sha=${(st.stage * 1000 + i).toString(16)}`
      ).join('\n');

      appendSyntheticTurn(session, {
        turn: turnNum++,
        userText: `${st.goal}\nInspect the following source excerpts and record key parameters:\n${codeSnippets.slice(0, 32000)}`,
        toolCalls: [
          {
            name: 'read_repo_slice',
            arguments: { file: st.files[0], range: st.slice },
            result: `${codeSnippets}\n\n${diagLog}`,
          },
        ],
        assistantText: `Completed audit of ${st.files.join(', ')}. Recorded key constants: ${JSON.stringify(st.expected)}.\n${codeSnippets.slice(0, 8000)}`,
        modelSpec,
      });

      appendSyntheticTurn(session, {
        turn: turnNum++,
        userText: `Continue recording Stage ${st.stage} boundary test logs while retaining all earlier stage constants:\n${codeSnippets.slice(32000, 64000) || codeSnippets.slice(0, 20000)}\n${diagLog}`,
        assistantText: `Stage ${st.stage} boundary verification passed; retained ${JSON.stringify(st.expected)} and prior stage invariants.`,
        modelSpec,
      });

      if (armName.includes('session-memory') && mounted.engine?.sessionMemory) {
        mounted.emit?.('agent/post-step', { agent: { session, options: { provider: 'bench', model: modelSpec.model } }, session });
        const tWait = performance.now();
        while (mounted.engine.sessionMemory.inFlight?.has?.(session.id) && performance.now() - tWait < 20000) {
          await new Promise((r) => setTimeout(r, 250));
        }
      }

      const stageStartCalls = wire.wireCalls.length;
      const r1 = await runTurn({
        turnNum: turnNum++,
        phaseName: 'after-R1',
        userText: st.prompt,
        append: true,
        maxSteps: 4,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      await runTurn({
        turnNum: turnNum++,
        phaseName: 'after-R2',
        userText: `Briefly confirm Stage ${st.stage} verification is complete (1 sentence).`,
        append: true,
        maxSteps: 2,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      const obj = extractJsonObject(r1.text);
      let stagePassed = 0;
      const keys = Object.keys(st.expected);
      for (const k of keys) {
        if (obj && obj[k] === st.expected[k]) stagePassed += 1;
      }
      totalPassed += stagePassed;
      totalChecks += keys.length;

      const stageCalls = wire.wireCalls.slice(stageStartCalls);
      const compCalls = stageCalls.filter((c) => c.phase === 'compaction');
      const r1Call = stageCalls.find((c) => c.phase === 'after-R1');
      const r2Call = stageCalls.find((c) => c.phase === 'after-R2');

      cycles.push({
        cycle: st.stage,
        passed: stagePassed,
        total: keys.length,
        compactionSummaryCallsInCycle: compCalls.length,
        compactionSelfPct: compCalls.length && compCalls[0].usage?.cacheHitRate != null ? compCalls[0].usage.cacheHitRate * 100 : null,
        compactionWallMs: compCalls.reduce((s, c) => s + (c.ms ?? 0), 0),
        r1CachePct: r1Call?.usage?.cacheHitRate != null ? Math.round(r1Call.usage.cacheHitRate * 10000) / 100 : null,
        r2CachePct: r2Call?.usage?.cacheHitRate != null ? Math.round(r2Call.usage.cacheHitRate * 10000) / 100 : null,
      });
    }

    return {
      passed: totalPassed,
      total: totalChecks,
      accuracyPct: totalChecks > 0 ? Math.round((totalPassed / totalChecks) * 1000) / 10 : 0,
      details: {
        title: spec.title,
        cycles,
      },
    };
  },
});

printWorkerSummary(rec);
