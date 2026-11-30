import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runIsolatedArm } from '../lib/session-runner.mjs';
import {
  parseWorkerArgs,
  printWorkerSummary,
  resolvePythonExecutable,
  startJsonBridge,
} from './_common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { runConfig, taskId, modelSpec, armName } = parseWorkerArgs('B09');
const pythonExe = resolvePythonExecutable(runConfig, ['APPWORLD_PYTHON', 'BENCH_PYTHON'], ['appworld', '.venv-appworld', '.venv']);
const appworldRoot = process.env.APPWORLD_ROOT ?? path.join(runConfig.cacheDir, 'datasets', 'b09_appworld');
const bridgePath = path.join(HERE, 'appworld_bridge.py');
const expName = `bench_${taskId}_${modelSpec.id}_${armName}_${Date.now()}`;

const bridge = startJsonBridge(pythonExe, bridgePath, [taskId, expName], {
  env: { APPWORLD_ROOT: appworldRoot },
  label: 'appworld_bridge',
});

try {
  const initInfo = await bridge.nextLine();
  const rec = await runIsolatedArm({
    runConfig,
    benchId: 'B09',
    taskId,
    modelSpec,
    armName,
    systemPrompt:
      'You are an AppWorld autonomous Python-API agent. You have access to `execute_python` where `apis` and `requester` are pre-loaded.\n' +
      'First inspect API docs with `apis.api_docs.show_api_descriptions(app_name=...)` and `apis.api_docs.show_api_doc(app_name=..., api_name=...)` before calling endpoints.\n' +
      'Remember to call `apis.supervisor.complete_task(answer=...)` if the task expects an answer, or complete all required actions cleanly. ' +
      'If earlier API docs or responses were compacted/masked, use `history_search` / `history_read` if available.',
    customTools: [
      {
        name: 'execute_python',
        description: 'Execute Python code inside the AppWorld sandbox (`apis` is available globally). Print output to stdout to inspect results.',
        parameters: {
          type: 'object',
          properties: { code: { type: 'string', description: 'Python code to execute' } },
          required: ['code'],
        },
        async execute(args) {
          const res = await bridge.sendOp({ op: 'exec', code: String(args.code ?? '') });
          return { text: res.output || '(no stdout)', isError: !res.ok };
        },
      },
    ],
    episodeFn: async ({ runTurn }) => {
      const preload = await bridge.sendOp({
        op: 'exec',
        code: `import json\ndocs = {app: apis.api_docs.show_api_descriptions(app_name=app) for app in ${JSON.stringify(initInfo.allowed_apps)} if app != 'api_docs'}\nprint(json.dumps(docs, indent=2))`,
      });

      const r1 = await runTurn({
        turnNum: 1,
        phaseName: 'after-R1',
        userText:
          `Supervisor: ${JSON.stringify(initInfo.supervisor)}\n` +
          `Allowed Apps: ${initInfo.allowed_apps.join(', ')}\n` +
          `API Catalog:\n${preload.output}\n\n` +
          `Task Instruction: ${initInfo.instruction}\n\n` +
          `Use \`execute_python\` step-by-step to inspect full API docs/parameters, fetch paginated records, perform the required actions, and finish by calling \`apis.supervisor.complete_task(answer=...)\` (if an answer is needed) or replying DONE.`,
        append: true,
        maxSteps: 18,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      await runTurn({
        turnNum: 2,
        phaseName: 'after-R2',
        userText: 'Confirm whether `apis.supervisor.complete_task` has been called and summarize the final result in 1 sentence.',
        append: true,
        maxSteps: 3,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      const ev = await bridge.sendOp({ op: 'eval' });
      const passed = ev.success ? 1 : 0;
      const partialCredit = (ev.total ?? 0) > 0
        ? { passed: ev.pass_count, total: ev.total, pct: Math.round((ev.pass_count / ev.total) * 10000) / 100 }
        : null;

      return {
        passed,
        total: 1,
        accuracyPct: passed * 100,
        partialCredit,
        details: {
          instruction: initInfo.instruction,
          tgcSuccess: ev.success,
          sgcPassCount: ev.pass_count,
          sgcFailCount: ev.fail_count,
          sgcTotal: ev.total,
          finalSnippet: r1.text.slice(0, 300),
        },
      };
    },
  });

  printWorkerSummary(rec);
} finally {
  bridge.kill();
}
