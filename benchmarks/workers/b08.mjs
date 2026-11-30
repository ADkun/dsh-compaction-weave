import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  buildDockerWorkspaceTools,
  dockerExecAsync,
  parsePytestPartialCredit,
  prepareAndApplyTestPatch,
  sanitizeContainerName,
  startContainer,
  stopContainer,
} from '../lib/docker-agent.mjs';
import { parseListField, resolveB08DockerImage } from '../lib/dataset-utils.mjs';
import { runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName } = parseWorkerArgs('B08');
const { items } = loadBenchDataset(runConfig, 'B08', [
  'b08_swebench_pro.json',
  'swebench_pro.json',
]);
const item = items.find((x) => String(x.instance_id) === taskId);
if (!item) {
  throw new Error(`B08 instance not found: ${taskId}`);
}

const dockerImage = resolveB08DockerImage(item);
const f2pList = parseListField(item.fail_to_pass);
const selectedTests = parseListField(item.selected_test_files_to_run);
const rand = randomUUID().slice(0, 6);
const containerName = sanitizeContainerName(`wb08-${String(item.repo).replace('/', '-')}-${modelSpec.id}-${armName}-${rand}`);
const deadlineMs = Date.now() + 15 * 60 * 1000;

try {
  startContainer({ image: dockerImage, name: containerName, workdir: '/app', entrypointOverride: true });
  const baseCommitRes = await dockerExecAsync(containerName, 'git rev-parse HEAD', { timeoutMs: 15000, workdir: '/app' });
  const baseCommit = baseCommitRes.output.trim() || item.base_commit || 'HEAD';
  const workspaceTools = buildDockerWorkspaceTools({ container: containerName, workdir: '/app', deadlineMs });

  const rec = await runIsolatedArm({
    runConfig,
    benchId: 'B08',
    taskId,
    modelSpec,
    armName,
    systemPrompt:
      `You are an expert ${item.repo_language} software engineer working in /app inside an isolated Linux Docker container. ` +
      `Use read_file and bash to investigate the multi-file codebase, satisfy all issue requirements and interface specifications, edit cleanly, and run relevant tests. ` +
      `If earlier reads or test logs were archived/compacted, use history_search / history_read if available.`,
    customTools: workspaceTools.tools,
    episodeFn: async ({ runTurn }) => {
      const reqBlock = item.requirements ? `\n\n### Requirements\n${item.requirements}` : '';
      const ifaceBlock = item.interface ? `\n\n### Interface Specification\n${item.interface}` : '';

      await runTurn({
        turnNum: 1,
        phaseName: 'after-R1',
        userText:
          `Resolve the following SWE-bench Pro task in repository \`${item.repo}\` (${item.repo_language}, workspace: /app, step cap: 38, timeout: 15m).\n\n` +
          `### Problem Statement\n${item.problem_statement}${reqBlock}${ifaceBlock}\n\n` +
          `Inspect the repository, implement a clean fix matching the requirements & interfaces, and run unit tests before concluding.`,
        append: true,
        maxSteps: 38,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      const r2 = await runTurn({
        turnNum: 2,
        phaseName: 'after-R2',
        userText: 'Summarize in 1 short sentence which files you updated in /app and your local test verification status.',
        append: true,
        maxSteps: 2,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      const diffRes = await dockerExecAsync(containerName, `git diff --stat ${baseCommit}`, { timeoutMs: 30000, workdir: '/app' });
      const { applyRes, allTestFiles } = await prepareAndApplyTestPatch({
        containerName,
        workdir: '/app',
        baseCommit,
        testPatch: item.test_patch ?? '',
        patchDest: '/tmp/swepro_test.patch',
        scratchDir: path.join(runConfig.outDir, 'scratch'),
      });

      let evalCmd = '';
      if (item.repo_language === 'python') {
        const rawPy = selectedTests.length > 0 ? selectedTests : allTestFiles;
        const onlyTests = rawPy.filter((f) => /(^|\/)test_[^/]+\.py$/.test(f));
        const pyFiles = onlyTests.length > 0 ? onlyTests : rawPy;
        evalCmd = `PYTHONPATH=/app pytest -v --tb=short ${pyFiles.join(' ')}`;
      } else if (item.repo_language === 'go') {
        const pkgDirs = [...new Set(allTestFiles.map((f) => './' + path.posix.dirname(f)))];
        const pkgArg = pkgDirs.length > 0 ? pkgDirs.join(' ') : './...';
        evalCmd = `go test -v -count=1 ${pkgArg}`;
      } else {
        evalCmd = `npm test -- ${selectedTests.join(' ')}`;
      }

      const evalRes = await dockerExecAsync(containerName, evalCmd, { timeoutMs: 240000, workdir: '/app', maxChars: 160000 });
      let resolved = 0;
      let f2pUnmatched = [];
      let f2pMatched = 0;
      const f2pTotal = f2pList.length;

      if (applyRes.exitCode === 0) {
        const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (item.repo_language === 'python') {
          f2pUnmatched = f2pList.filter((t) => !new RegExp(`${escapeRe(t)}(?:\\[[^\\]]*\\])?\\s+PASSED`, 'i').test(evalRes.output));
          f2pMatched = f2pTotal - f2pUnmatched.length;
          resolved = evalRes.exitCode === 0 && f2pTotal > 0 && f2pUnmatched.length === 0 ? 1 : 0;
        } else if (item.repo_language === 'go') {
          f2pUnmatched = f2pList.filter((t) => !new RegExp(`--- PASS:\\s+${escapeRe(t)}(?:\\s|\\(|$)`).test(evalRes.output));
          f2pMatched = f2pTotal - f2pUnmatched.length;
          resolved = evalRes.exitCode === 0 && f2pTotal > 0 && f2pUnmatched.length === 0 ? 1 : 0;
        } else {
          resolved = evalRes.exitCode === 0 ? 1 : 0;
          f2pMatched = resolved ? f2pTotal : 0;
          f2pUnmatched = resolved ? [] : [...f2pList];
        }
      } else {
        f2pUnmatched = [...f2pList];
      }

      const pytestPc = item.repo_language === 'python' ? parsePytestPartialCredit(evalRes.output) : null;
      const partialCredit = f2pTotal > 0
        ? { passed: f2pMatched, total: f2pTotal, pct: Math.round((f2pMatched / f2pTotal) * 10000) / 100 }
        : pytestPc;

      const stats = workspaceTools.getStats();
      return {
        passed: resolved,
        total: 1,
        accuracyPct: resolved * 100,
        partialCredit,
        details: {
          repo: item.repo,
          language: item.repo_language,
          evalCmd,
          testPatchApplyExit: applyRes.exitCode,
          testPatchApplyOutput: applyRes.output.slice(0, 600),
          evalExitCode: evalRes.exitCode,
          f2pMatched,
          f2pTotal,
          f2pUnmatched,
          diffStat: diffRes.output.trim().slice(0, 600),
          evalTail: evalRes.output.slice(-1500),
          repeatedFileReads: stats.repeatedFileReads,
          uniqueFilesRead: stats.uniqueFilesRead,
          r2Snippet: r2.text.slice(0, 250),
        },
      };
    },
  });

  printWorkerSummary(rec, { repReads: rec.details?.repeatedFileReads ?? 0 });
} finally {
  stopContainer(containerName);
}
