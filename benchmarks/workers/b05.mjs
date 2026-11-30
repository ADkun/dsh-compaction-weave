import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildDockerWorkspaceTools,
  dockerExecAsync,
  execDockerSync,
  parsePytestPartialCredit,
  sanitizeContainerName,
  startContainer,
  stopContainer,
} from '../lib/docker-agent.mjs';
import { runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName } = parseWorkerArgs('B05');
const { items } = loadBenchDataset(runConfig, 'B05', [
  'b05_terminal_bench.json',
  'terminal_bench.json',
]);
const item = items.find((x) => String(x.task_id) === taskId);
if (!item) {
  throw new Error(`B05 task not found: ${taskId}`);
}

const rand = randomUUID().slice(0, 6);
const envContainer = sanitizeContainerName(`wb05-env-${taskId}-${modelSpec.id}-${armName}-${rand}`);
const verContainer = sanitizeContainerName(`wb05-ver-${taskId}-${modelSpec.id}-${armName}-${rand}`);
const tmpTransferDir = path.join(runConfig.outDir, 'scratch', `b05-xfer-${rand}`);
const deadlineMs = Date.now() + 15 * 60 * 1000;

try {
  startContainer({ image: item.env_image, name: envContainer, workdir: '/app', entrypointOverride: true });
  const workspaceTools = buildDockerWorkspaceTools({ container: envContainer, workdir: '/app', deadlineMs });

  const rec = await runIsolatedArm({
    runConfig,
    benchId: 'B05',
    taskId,
    modelSpec,
    armName,
    systemPrompt:
      'You are an expert Linux/software systems engineer working inside a Docker container at /app. ' +
      'Solve the task completely and verify every requirement using the provided bash and read_file tools. ' +
      'Do not fabricate test results; inspect logs carefully. If earlier tool outputs or file reads were archived/compacted, use history_search / history_read if available.',
    customTools: workspaceTools.tools,
    episodeFn: async ({ runTurn }) => {
      await runTurn({
        turnNum: 1,
        phaseName: 'after-R1',
        userText:
          `Complete the following Terminal-Bench engineering task in /app inside the container (step limit: 38 steps, wall timeout: 15 minutes).\n\n` +
          `${item.instruction}\n\n` +
          `Start by inspecting /app, reading existing source/configs, running tests or diagnostics, implementing the complete fix/solution, and re-running verification commands until everything passes cleanly.`,
        append: true,
        maxSteps: 38,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      const r2 = await runTurn({
        turnNum: 2,
        phaseName: 'after-R2',
        userText: 'Confirm in 1 short sentence what files you modified/created in /app and whether your final local checks passed.',
        append: true,
        maxSteps: 2,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      startContainer({ image: item.verifier_image, name: verContainer, workdir: '/', entrypointOverride: true });
      fs.mkdirSync(tmpTransferDir, { recursive: true });
      execDockerSync(['cp', `${envContainer}:/app/.`, tmpTransferDir], { timeoutMs: 120000 });
      execDockerSync(['cp', `${tmpTransferDir}/.`, `${verContainer}:/app/`], { timeoutMs: 120000 });

      const verTimeoutMs = Math.min(600000, Math.max(120000, Number(item.task_toml?.verifier?.timeout_sec ?? 300) * 1000));
      const verRes = await dockerExecAsync(
        verContainer,
        'chmod +x /tests/test.sh 2>/dev/null || true; bash /tests/test.sh',
        { timeoutMs: verTimeoutMs, workdir: '/', maxChars: 60000 },
      );

      const rewRes = await dockerExecAsync(
        verContainer,
        'if [ -f /logs/verifier/reward.txt ]; then cat /logs/verifier/reward.txt; elif [ -f /logs/verifier/reward.json ]; then cat /logs/verifier/reward.json; else echo MISSING; fi',
        { timeoutMs: 15000, workdir: '/', maxChars: 4000 },
      );

      const rawReward = rewRes.output.trim();
      const passed = rawReward === '1' || rawReward === '1.0' || /"reward"\s*:\s*1(\.0)?\b/.test(rawReward) ? 1 : 0;
      const partialCredit = parsePytestPartialCredit(verRes.output);
      const stats = workspaceTools.getStats();

      return {
        passed,
        total: 1,
        accuracyPct: passed * 100,
        partialCredit,
        details: {
          rawReward,
          verifierExitCode: verRes.exitCode,
          verifierTail: verRes.output.slice(-1500),
          partialCredit,
          repeatedFileReads: stats.repeatedFileReads,
          uniqueFilesRead: stats.uniqueFilesRead,
          bashCalls: stats.bashCalls,
          readCalls: stats.readCalls,
          r2Snippet: r2.text.slice(0, 250),
        },
      };
    },
  });

  printWorkerSummary(rec, { repReads: rec.details?.repeatedFileReads ?? 0 });
} finally {
  stopContainer(envContainer);
  stopContainer(verContainer);
  try { fs.rmSync(tmpTransferDir, { recursive: true, force: true }); } catch {}
}
