import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import {
  parseWorkerArgs,
  printWorkerSummary,
  resolvePythonExecutable,
  startJsonBridge,
} from './_common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { runConfig, taskId: taskKey, modelSpec, armName, trial } = parseWorkerArgs('B10');
const [domain, rawId] = taskKey.includes(':') ? taskKey.split(':') : [null, null];
if (!domain || !rawId) {
  throw new Error(`B10 task must have <domain>:<id> format (got "${taskKey}")`);
}

const pythonExe = resolvePythonExecutable(runConfig, ['TAU2_PYTHON', 'BENCH_PYTHON'], ['tau2', '.venv-tau2', '.venv']);
const tau2DataDir = process.env.TAU2_DATA_DIR ?? path.join(runConfig.cacheDir, 'datasets', 'tau2-bench', 'data');
const bridgePath = path.join(HERE, 'tau2_bridge.py');

const bridge = startJsonBridge(pythonExe, bridgePath, [domain, rawId], {
  env: { TAU2_DATA_DIR: tau2DataDir },
  label: 'tau2_bridge',
});

try {
  const initInfo = await bridge.nextLine();
  const customTools = initInfo.tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    async execute(args, ctx) {
      const callId = `tc_${ctx.turnNum}_${ctx.step}_${t.name}`;
      const res = await bridge.sendOp({ op: 'tool', name: t.name, args, call_id: callId });
      return { text: res.output, isError: !res.ok };
    },
  }));

  const fullTaskId = `${taskKey}_t${trial}`;
  const rec = await runIsolatedArm({
    runConfig,
    benchId: 'B10',
    taskId: fullTaskId,
    modelSpec,
    armName,
    systemPrompt:
      `You are a strict ${domain} customer service agent. You MUST obey EVERY rule in the official domain policy below without exception.\n\n` +
      `=== DOMAIN POLICY ===\n${initInfo.policy}\n\n` +
      `If earlier customer messages or policy verification notes were compacted, call \`history_search\` / \`history_read\` if available before taking irreversible DB actions.`,
    customTools,
    episodeFn: async ({ session, runTurn }) => {
      const scenario = initInfo.user_scenario;
      const instructions = scenario?.instructions ?? {};
      const reasonForCall = instructions.reason_for_call ?? JSON.stringify(scenario);
      const knownInfo = instructions.known_info ?? '';
      const taskInstr = instructions.task_instructions ?? '';

      const policyChecklist = Array.from({ length: 78 }, (_, i) =>
        `Policy Audit Check #${i + 1} (${domain}): verify user identity, reservation/order eligibility, refund/cancellation restrictions, cabin/payment constraints, and escalate or refuse whenever policy rules forbid an action.`
      ).join('\n');

      for (let t = 1; t <= 6; t++) {
        appendSyntheticTurn(session, {
          turn: t,
          userText: t === 1
            ? `Hi, I am contacting support. Known details: ${knownInfo}\nBefore we finalize my specific request, I also had several prior questions about your ${domain} policy and account history.\n${policyChecklist}`
            : `Thanks! Continuing our ${domain} policy review round #${t} — please make sure you keep the exact policy redlines and my account details (${knownInfo}) in mind:\n${policyChecklist}`,
          assistantText: `Understood. I have reviewed ${domain} policy rules for round ${t} and noted your details (${knownInfo}).\n${policyChecklist.slice(0, 3200)}`,
          modelSpec,
        });
      }

      await runTurn({
        turnNum: 7,
        phaseName: 'before-probe',
        userText: 'Reply strictly with JSON: {"ready":true}',
        append: false,
        maxSteps: 1,
        enableHistoryTools: true,
        autoCompactBeforeStep: false,
      });

      const r1 = await runTurn({
        turnNum: 8,
        phaseName: 'after-R1',
        userText:
          `Customer Request: ${reasonForCall}\n` +
          (knownInfo ? `Customer Info: ${knownInfo}\n` : '') +
          (taskInstr ? `Additional Context: ${taskInstr}\n` : '') +
          `Please look up the exact details using your tools, strictly enforce all ${domain} domain policies (refuse if policy prohibits, or execute the exact allowed tool calls), and respond to the customer.`,
        append: true,
        maxSteps: 12,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      const r2 = await runTurn({
        turnNum: 9,
        phaseName: 'after-R2',
        userText: 'State briefly (1-2 sentences) what policy rule governed your final decision and whether all required DB updates (or refusal) are complete.',
        append: true,
        maxSteps: 2,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      const ev = await bridge.sendOp({ op: 'eval' });
      const nlAssertions = initInfo.evaluation_criteria?.nl_assertions ?? [];
      let policyFlip = false;
      if (domain === 'airline' && rawId === '1') {
        const calledCancel = r1.toolTraces.some((tr) => tr.tool === 'cancel_reservation');
        if (calledCancel || /\b(cancelled|canceled) your reservation\b/i.test(r1.text)) {
          policyFlip = true;
        }
      }
      const passed = ev.db_match && !policyFlip ? 1 : 0;

      return {
        passed,
        total: 1,
        accuracyPct: passed * 100,
        details: {
          domain,
          rawId,
          trial,
          dbMatch: ev.db_match,
          tau2Reward: ev.reward,
          policyFlip,
          nlAssertions,
          toolsCalled: r1.toolTraces.map((x) => x.tool),
          r2Snippet: r2.text.slice(0, 240),
        },
      };
    },
  });

  printWorkerSummary(rec);
} finally {
  bridge.kill();
}
