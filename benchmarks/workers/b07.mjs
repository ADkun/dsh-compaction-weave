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
import { resolveB07DockerImage } from '../lib/dataset-utils.mjs';
import { runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName } = parseWorkerArgs('B07');
const { items } = loadBenchDataset(runConfig, 'B07', [
  'b07_multi_swebench_mini.json',
  'multi_swebench_mini.json',
]);
const item = items.find((x) => String(x.instance_id) === taskId);
if (!item) {
  throw new Error(`B07 instance not found: ${taskId}`);
}

const dockerImage = resolveB07DockerImage(item);
const repoDir = `/home/${item.repo}`;
const rand = randomUUID().slice(0, 6);
const containerName = sanitizeContainerName(`wb07-${taskId}-${modelSpec.id}-${armName}-${rand}`);
const deadlineMs = Date.now() + 15 * 60 * 1000;

try {
  startContainer({ image: dockerImage, name: containerName, workdir: repoDir, entrypointOverride: true });
  await dockerExecAsync(
    containerName,
    'rm -f /home/fix.patch /home/fix-run.sh /home/test.patch /home/test-run.sh /home/prepare.sh /home/run.sh',
    { timeoutMs: 15000, workdir: repoDir },
  );

  const baseCommitRes = await dockerExecAsync(containerName, 'git rev-parse HEAD', { timeoutMs: 15000, workdir: repoDir });
  const baseCommit = baseCommitRes.output.trim() || item.base_commit || 'HEAD';

  const workspaceTools = buildDockerWorkspaceTools({ container: containerName, workdir: repoDir, deadlineMs });
  const langLabel = item.language === 'ts' ? 'TypeScript/React' : item.language === 'go' ? 'Go' : 'Rust';

  const rec = await runIsolatedArm({
    runConfig,
    benchId: 'B07',
    taskId,
    modelSpec,
    armName,
    systemPrompt:
      `You are an expert ${langLabel} software engineer working in ${repoDir} inside an isolated Linux Docker container. ` +
      `Use read_file and bash to inspect source files, implement a clean fix, and run the project's tests. ` +
      `If earlier file reads or compiler/test outputs were archived/compacted, use history_search / history_read if available.`,
    customTools: workspaceTools.tools,
    episodeFn: async ({ session, runTurn }) => {
      const issueTitle = item.title || item.instance_id;
      const issueBody = item.body || '(No additional body text; inspect resolved issues / problem context if present.)';

      await runTurn({
        turnNum: 1,
        phaseName: 'after-R1',
        userText:
          `Resolve the following ${langLabel} GitHub issue in \`${item.org}/${item.repo}\` (${item.instance_id}, workspace: ${repoDir}, step limit: 38, timeout: 15m).\n\n` +
          `### Title\n${issueTitle}\n\n` +
          `### Description\n${issueBody}\n\n` +
          `Inspect the repository, locate the relevant declarations and implementation files, implement a complete fix, and verify compilation and unit tests cleanly.`,
        append: true,
        maxSteps: 38,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      const r2 = await runTurn({
        turnNum: 2,
        phaseName: 'after-R2',
        userText: `Summarize in 1 short sentence the files you modified in ${repoDir} and whether tests compiled/passed.`,
        append: true,
        maxSteps: 2,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      const diffRes = await dockerExecAsync(containerName, `git diff --stat ${baseCommit}`, { timeoutMs: 30000, workdir: repoDir });
      const { applyRes, allTestFiles } = await prepareAndApplyTestPatch({
        containerName,
        workdir: repoDir,
        baseCommit,
        testPatch: item.test_patch ?? '',
        patchDest: '/tmp/mswe_test.patch',
        scratchDir: path.join(runConfig.outDir, 'scratch'),
      });

      let evalCmd = '';
      if (item.language === 'go') {
        evalCmd = 'go test -vet=off -v -count=1 ./...';
      } else if (item.language === 'rust') {
        evalCmd = 'cargo test';
      } else {
        const targets = allTestFiles.filter((f) => /\.test\.(js|ts|tsx|jsx)$/.test(f));
        const targetArg = targets.length > 0 ? targets.map((f) => `'${f}'`).join(' ') : '';
        evalCmd = `yarn run test:unit ${targetArg} --reporter json --exit`;
      }

      const evalRes = await dockerExecAsync(containerName, evalCmd, { timeoutMs: 240000, workdir: repoDir, maxChars: 400000 });
      const f2pKeys = Object.keys(item.f2p_tests ?? {});
      const p2pKeys = Object.keys(item.p2p_tests ?? {});
      let resolved = 0;
      let f2pUnmatched = [];
      let f2pMatched = 0;
      const f2pTotal = f2pKeys.length;
      let p2pUnmatched = [];
      let p2pMatched = 0;
      const p2pTotal = p2pKeys.length;

      if (applyRes.exitCode === 0) {
        const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (item.language === 'go') {
          f2pUnmatched = f2pKeys.filter((k) => !new RegExp(`--- PASS:\\s+${escapeRe(k)}(?:\\s|\\(|$)`).test(evalRes.output));
          p2pUnmatched = p2pKeys.filter((k) => !new RegExp(`--- PASS:\\s+${escapeRe(k)}(?:\\s|\\(|$)`).test(evalRes.output));
          f2pMatched = f2pTotal - f2pUnmatched.length;
          p2pMatched = p2pTotal - p2pUnmatched.length;
          resolved = evalRes.exitCode === 0 && f2pTotal > 0 && f2pUnmatched.length === 0 && p2pUnmatched.length === 0 ? 1 : 0;
        } else if (item.language === 'rust') {
          f2pUnmatched = f2pKeys.filter((k) => !new RegExp(`test .*${escapeRe(k)}.* \\.\\.\\. ok`).test(evalRes.output));
          p2pUnmatched = p2pKeys.filter((k) => !new RegExp(`test .*${escapeRe(k)}.* \\.\\.\\. ok`).test(evalRes.output));
          f2pMatched = f2pTotal - f2pUnmatched.length;
          p2pMatched = p2pTotal - p2pUnmatched.length;
          resolved = f2pTotal > 0 && f2pUnmatched.length === 0 && p2pUnmatched.length === 0 ? 1 : 0;
        } else {
          const idx = evalRes.output.indexOf('{\n  "stats"');
          if (idx >= 0) {
            try {
              const parsed = JSON.parse(evalRes.output.slice(idx, evalRes.output.lastIndexOf('}') + 1));
              resolved = parsed?.stats?.failures === 0 && (parsed?.stats?.passes ?? 0) > 0 ? 1 : 0;
            } catch {
              resolved = evalRes.exitCode === 0 ? 1 : 0;
            }
          } else {
            resolved = evalRes.exitCode === 0 ? 1 : 0;
          }
          f2pMatched = resolved ? f2pTotal : 0;
          f2pUnmatched = resolved ? [] : [...f2pKeys];
          p2pMatched = resolved ? p2pTotal : 0;
          p2pUnmatched = resolved ? [] : [...p2pKeys];
        }
      } else {
        f2pUnmatched = [...f2pKeys];
        p2pUnmatched = [...p2pKeys];
      }

      const subTotal = f2pTotal + p2pTotal;
      const subPassed = f2pMatched + p2pMatched;
      const partialCredit = subTotal > 0
        ? { passed: subPassed, total: subTotal, pct: Math.round((subPassed / subTotal) * 10000) / 100 }
        : null;

      const stats = workspaceTools.getStats();
      let stubCount = 0;
      let skeletonHits = 0;
      for (const seq of session.surface.nodes) {
        const s = JSON.stringify(session.eventAt(seq)?.data ?? '');
        if (/persisted-output|observation-mask|compaction-weave|Tool result archived/i.test(s)) {
          stubCount += 1;
          if (/export |function |interface |struct |impl |func |class |declarations|outline/i.test(s)) skeletonHits += 1;
        }
      }

      return {
        passed: resolved,
        total: 1,
        accuracyPct: resolved * 100,
        partialCredit,
        details: {
          language: item.language,
          repo: `${item.org}/${item.repo}`,
          evalCmd,
          testPatchApplyExit: applyRes.exitCode,
          testPatchApplyOutput: applyRes.output.slice(0, 600),
          evalExitCode: evalRes.exitCode,
          f2pMatched,
          f2pTotal,
          f2pUnmatched,
          p2pMatched,
          p2pTotal,
          p2pUnmatchedCount: p2pUnmatched.length,
          diffStat: diffRes.output.trim().slice(0, 600),
          evalTail: evalRes.output.slice(-1500),
          repeatedFileReads: stats.repeatedFileReads,
          uniqueFilesRead: stats.uniqueFilesRead,
          toolPreviewStubCount: stubCount,
          skeletonHits,
          r2Snippet: r2.text.slice(0, 250),
        },
      };
    },
  });

  printWorkerSummary(rec, { skelHits: rec.details?.skeletonHits ?? 0 });
} finally {
  stopContainer(containerName);
}
