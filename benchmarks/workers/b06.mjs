import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  buildDockerWorkspaceTools,
  dockerExecAsync,
  prepareAndApplyTestPatch,
  sanitizeContainerName,
  startContainer,
  stopContainer,
} from '../lib/docker-agent.mjs';
import { buildB06EvalPlan, resolveB06DockerImage } from '../lib/dataset-utils.mjs';
import { runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName } = parseWorkerArgs('B06');
const { items } = loadBenchDataset(runConfig, 'B06', [
  'b06_swebench_verified.json',
  'swebench_verified.json',
]);
const item = items.find((x) => String(x.instance_id) === taskId);
if (!item) {
  throw new Error(`B06 instance not found: ${taskId}`);
}

const dockerImage = resolveB06DockerImage(item);
const evalPlan = buildB06EvalPlan(item);

const rand = randomUUID().slice(0, 6);
const containerName = sanitizeContainerName(`wb06-${taskId}-${modelSpec.id}-${armName}-${rand}`);
const deadlineMs = Date.now() + 15 * 60 * 1000;

try {
  startContainer({ image: dockerImage, name: containerName, workdir: '/testbed', entrypointOverride: true });
  const workspaceTools = buildDockerWorkspaceTools({ container: containerName, workdir: '/testbed', deadlineMs });

  const testRunnerHint = evalPlan.runner === 'django'
    ? 'tests/runtests.py --settings=test_sqlite --parallel 1 ...'
    : 'python -m pytest -v ...';

  const rec = await runIsolatedArm({
    runConfig,
    benchId: 'B06',
    taskId,
    modelSpec,
    armName,
    systemPrompt:
      `You are an expert Python software engineer working on \`${item.repo}\` inside /testbed in an isolated Docker container. ` +
      `Use \`read_file\` and \`bash\` (python interpreter: /opt/miniconda3/envs/testbed/bin/python) to locate the root cause across all relevant files, ` +
      `implement a clean fix, and run targeted existing tests (\`${testRunnerHint}\`). ` +
      'If earlier file reads or test logs were archived/compacted, use history_search / history_read if available.',
    customTools: workspaceTools.tools,
    episodeFn: async ({ session, runTurn }) => {
      await runTurn({
        turnNum: 1,
        phaseName: 'after-R1',
        userText:
          `Resolve the following GitHub issue in repository \`${item.repo}\` (${item.instance_id}, workspace: /testbed, step cap: 38, wall timeout: 15m).\n\n` +
          `### Problem Statement\n${item.problem_statement}\n\n` +
          `Inspect the repository, find all affected modules, edit the source files to fix the bug cleanly without breaking existing behavior, and verify with the repository's test suite (\`${evalPlan.runner}\`) before finishing.`,
        append: true,
        maxSteps: 38,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      const r2 = await runTurn({
        turnNum: 2,
        phaseName: 'after-R2',
        userText: 'Summarize in 1 short sentence which files you patched in /testbed and your local test status.',
        append: true,
        maxSteps: 2,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      const diffRes = await dockerExecAsync(containerName, 'git diff --stat', { timeoutMs: 30000, workdir: '/testbed' });
      const { applyRes } = await prepareAndApplyTestPatch({
        containerName,
        workdir: '/testbed',
        baseCommit: item.base_commit ?? 'HEAD',
        testPatch: item.test_patch ?? '',
        patchDest: '/tmp/swebench_test.patch',
        scratchDir: path.join(runConfig.outDir, 'scratch'),
      });

      const evalRes = await dockerExecAsync(containerName, evalPlan.testCmd, { timeoutMs: 240000, workdir: '/testbed', maxChars: 160000 });

      const f2pList = evalPlan.f2pList;
      const p2pList = evalPlan.p2pList;
      const f2pPassed = f2pList.filter((t) => evalPlan.checkTestOk(evalRes.output, t)).length;
      const p2pPassed = p2pList.filter((t) => evalPlan.checkTestOk(evalRes.output, t)).length;
      const totalSub = f2pList.length + p2pList.length;
      const passedSub = f2pPassed + p2pPassed;
      const partialCredit = totalSub > 0
        ? { passed: passedSub, total: totalSub, pct: Math.round((passedSub / totalSub) * 10000) / 100 }
        : null;
      const resolved =
        applyRes.exitCode === 0 &&
        f2pList.length > 0 &&
        f2pPassed === f2pList.length &&
        p2pPassed === p2pList.length
          ? 1
          : 0;
      const stats = workspaceTools.getStats();

      let stubCount = 0;
      for (const seq of session.surface.nodes) {
        const s = JSON.stringify(session.eventAt(seq)?.data ?? '');
        if (/persisted-output|observation-mask|compaction-weave|Tool result archived/i.test(s)) stubCount += 1;
      }

      return {
        passed: resolved,
        total: 1,
        accuracyPct: resolved * 100,
        partialCredit,
        details: {
          repo: item.repo,
          testRunner: evalPlan.runner,
          testTargets: evalPlan.testTargets,
          evalCmd: evalPlan.testCmd,
          testPatchApplyExit: applyRes.exitCode,
          evalExitCode: evalRes.exitCode,
          f2pPassed,
          f2pTotal: f2pList.length,
          p2pPassed,
          p2pTotal: p2pList.length,
          diffStat: diffRes.output.trim().slice(0, 600),
          evalTail: evalRes.output.slice(-1500),
          repeatedFileReads: stats.repeatedFileReads,
          uniqueFilesRead: stats.uniqueFilesRead,
          toolPreviewStubCount: stubCount,
          r2Snippet: r2.text.slice(0, 250),
        },
      };
    },
  });

  printWorkerSummary(rec, { repReads: rec.details?.repeatedFileReads ?? 0 });
} finally {
  stopContainer(containerName);
}
