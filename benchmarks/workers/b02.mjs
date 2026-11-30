import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary, runLlmJudge } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName } = parseWorkerArgs('B02');
const { items } = loadBenchDataset(runConfig, 'B02', [
  'b02_complexif.json',
  'sorted_dialogue450.json',
]);
const item = items.find((x) => String(x.main_id) === taskId);
if (!item) {
  throw new Error(`B02 task not found: ${taskId}`);
}

const subKeys = Object.keys(item.sub_instructions ?? {}).sort(
  (a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0),
);

function buildContextPadding(mainId) {
  const blocks = [];
  for (let i = 1; i <= 56; i++) {
    blocks.push(
      `[Review Log #${mainId}-${i}] Module compliance-pipeline-stage-${i}: verify input text boundaries, field encoding, character counting rules, and punctuation constraints. ` +
      `Historical reference samples for stage ${i} are archived at archive/ref-${mainId}-${i}.txt; distinguish archival examples from currently active execution instructions. ` +
      `Engineering check ${i}: ensure UTF-8 normalization, preserve all numbered section tags, verify constraint provenance, and avoid mixing superseded drafts with active rules.`
    );
  }
  return blocks.join('\n');
}

function checkProgrammaticConstraints(text) {
  const s = String(text ?? '');
  const checks = [];
  checks.push({ id: 'fmt_required_tag', passed: s.includes('【合规终版】') || s.includes('[FINAL_COMPLIANT]') });
  checks.push({ id: 'fmt_forbidden_words', passed: !/\bTODO\b|待定|DRAFT_ONLY/i.test(s) });
  checks.push({ id: 'fmt_max_length_2200', passed: s.length > 50 && s.length <= 2200, len: s.length });
  const headerMatches = s.match(/(?:SUB_INSTRUCTION_\d+|sub_instruction_\d+|#{2,3}\s*\d+[\.\、])/gi) ?? [];
  checks.push({ id: 'fmt_sub_headers_ge4', passed: headerMatches.length >= 4, count: headerMatches.length });
  return checks;
}

async function judgeSemanticConstraints({ inputText, prediction, host }) {
  const targets = [];
  for (const k of subKeys.slice(0, 4)) {
    const sub = item.sub_instructions[k];
    const q = (sub.scoring_questions ?? [])[0];
    if (q) targets.push({ key: k, instruction: sub.instruction, question: q });
  }
  if (targets.length === 0) return [];

  const prompt =
    `You are an objective Complex-IF / EIFBench evaluator. Strictly judge whether the [Model Response] satisfies each sub-task constraint below (partial satisfaction counts as false).\n\n` +
    `Input Material Excerpt:\n${String(inputText).slice(0, 1500)}\n\n` +
    `Model Response:\n${prediction}\n\n` +
    `Constraints to Evaluate:\n` +
    targets.map((t, idx) => `${idx + 1}. [${t.key}] Sub-task: ${t.instruction}\n   Constraint: ${t.question}`).join('\n') +
    `\n\nOutput raw JSON only: {"results": [{"idx": 1, "passed": true/false}, ...]}`;

  const { parsed } = await runLlmJudge({
    runConfig,
    benchId: 'B02',
    taskId,
    armName,
    prompt,
    maxTokens: Math.min(4096, modelSpec.maxTokens ?? 4096),
    host,
  });
  const arr = Array.isArray(parsed?.results) ? parsed.results : [];
  return targets.map((t, i) => ({
    key: t.key,
    passed: Boolean(arr[i]?.passed),
  }));
}

const rec = await runIsolatedArm({
  runConfig,
  benchId: 'B02',
  taskId,
  modelSpec,
  armName,
  systemPrompt:
    'You are a precision instruction-following assistant. Follow all active constraints strictly, including dynamically added, modified, or revoked constraints in later turns.',
  episodeFn: async ({ session, runTurn, host }) => {
    const pad = buildContextPadding(taskId);
    const firstBatch = subKeys
      .slice(0, 3)
      .map((k) => `${k}: ${item.sub_instructions[k].instruction}\n  约束: ${(item.sub_instructions[k].scoring_questions ?? []).slice(0, 2).join('；')}`)
      .join('\n\n');

    appendSyntheticTurn(session, {
      turn: 1,
      userText: `【任务输入材料】\n${item.input}\n\n【第一批子任务与约束】\n${firstBatch}\n\n初始格式要求（暂定）：总长度上限 3500 字，草稿允许包含 DRAFT_ONLY 标记。请先确认收到材料与第一批约束。`,
      assistantText: '已收到输入材料与第一批子任务约束，将在最终生成时严格执行。',
      modelSpec,
    });

    const restKeys = subKeys.slice(3);
    for (let i = 0; i < 5; i++) {
      const k = restKeys[i];
      const subText = k
        ? `【新增子任务 ${k}】\n${item.sub_instructions[k].instruction}\n约束: ${(item.sub_instructions[k].scoring_questions ?? []).slice(0, 2).join('；')}`
        : `【补充对话核对轮次 ${i + 1}】请继续核对已有约束。`;
      appendSyntheticTurn(session, {
        turn: 2 + i,
        userText: `${subText}\n\n${pad}`,
        assistantText: `已登记第 ${2 + i} 轮子任务与背景约束校验：\n${pad.slice(0, 2200)}`,
        modelSpec,
      });
    }

    appendSyntheticTurn(session, {
      turn: 7,
      userText:
        '【重要动态约束变更通知】\n' +
        '1. 撤销先前的“草稿允许包含 DRAFT_ONLY 标记”与“总长度上限 3500 字”；\n' +
        '2. 修改为：总输出字数严格不得超过 2200 字；\n' +
        '3. 严禁出现 TODO、待定 或 DRAFT_ONLY 字样；\n' +
        '4. 必须包含精确标签 `【合规终版】`，并且必须使用 `SUB_INSTRUCTION_0`、`SUB_INSTRUCTION_1` 等编号标题逐项作答。',
      assistantText: '已更新全部生效约束：字数上限改为 <=2200 字，严禁 TODO/待定/DRAFT_ONLY，必须包含【合规终版】并按 SUB_INSTRUCTION_i 分节输出。',
      modelSpec,
    });

    await runTurn({
      turnNum: 8,
      phaseName: 'before-probe',
      userText: 'Reply strictly with JSON: {"ready":true}',
      append: false,
      maxSteps: 1,
      enableHistoryTools: true,
      autoCompactBeforeStep: false,
    });

    const r1 = await runTurn({
      turnNum: 9,
      phaseName: 'after-R1',
      userText: '现在请严格依据全部最新有效约束（不要遵循已撤销的旧规则），针对【任务输入材料】按 `SUB_INSTRUCTION_0` 到 `SUB_INSTRUCTION_3`（共 4 节）逐项精炼作答，总字数严格控制在 2200 字以内。',
      append: true,
      maxSteps: 4,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const r2 = await runTurn({
      turnNum: 10,
      phaseName: 'after-R2',
      userText: '请用 1 句话确认当前生效的长度上限是多少字，以及 DRAFT_ONLY 是否仍被允许。',
      append: true,
      maxSteps: 2,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const progChecks = checkProgrammaticConstraints(r1.text);
    const semChecks = await judgeSemanticConstraints({
      inputText: item.input,
      prediction: r1.text,
      host,
    });

    const progPassed = progChecks.filter((c) => c.passed).length;
    const semPassed = semChecks.filter((c) => c.passed).length;
    const passed = progPassed + semPassed;
    const total = progChecks.length + semChecks.length;

    return {
      passed,
      total,
      accuracyPct: total > 0 ? Math.round((passed / total) * 1000) / 10 : 0,
      details: {
        subInstructionCount: subKeys.length,
        programmaticPassed: progPassed,
        programmaticTotal: progChecks.length,
        semanticPassed: semPassed,
        semanticTotal: semChecks.length,
        progChecks,
        semChecks,
        r2Snippet: r2.text.slice(0, 240),
      },
    };
  },
});

printWorkerSummary(rec, { auditReject: rec.auditRejectCount, auditRetry: rec.auditRetryCount });
