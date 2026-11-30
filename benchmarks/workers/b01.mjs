import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary, runLlmJudge } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName } = parseWorkerArgs('B01');
const { items } = loadBenchDataset(runConfig, 'B01', [
  'b01_longmemeval.json',
  'longmemeval_s_cleaned.json',
]);
const item = items.find((x) => String(x.question_id) === taskId);
if (!item) {
  throw new Error(`B01 task not found: ${taskId}`);
}

function deterministicMatch(pred, gold) {
  const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();
  const np = norm(pred);
  const ng = norm(gold);
  if (!np || !ng) return false;
  if (np === ng || np.includes(ng)) return true;
  return null;
}

async function judgeLongMemEval({ question, gold, prediction, questionType, host }) {
  const det = deterministicMatch(prediction, gold);
  if (det === true) return { correct: true, method: 'deterministic-exact' };

  const prompt =
    `You are an impartial judge for LongMemEval (${questionType}).\n` +
    `Question: ${question}\n` +
    `Ground-truth Answer: ${gold}\n` +
    `Model Response: ${prediction}\n\n` +
    `Does the Model Response correctly and accurately answer the Question with the same factual meaning as the Ground-truth Answer ` +
    `(including correct updated facts for knowledge-update and accurate dates/durations for temporal-reasoning)? ` +
    `Answer strictly with JSON: {"correct": true/false, "reason": "short"}`;

  const { text, parsed } = await runLlmJudge({
    runConfig,
    benchId: 'B01',
    taskId,
    armName,
    prompt,
    maxTokens: 256,
    host,
  });
  const correct = typeof parsed?.correct === 'boolean' ? parsed.correct : /\btrue\b|\byes\b/i.test(text);
  return { correct, method: 'llm-judge', judgeReason: parsed?.reason ?? text.slice(0, 120) };
}

const rec = await runIsolatedArm({
  runConfig,
  benchId: 'B01',
  taskId,
  modelSpec,
  armName,
  systemPrompt:
    'You are a helpful personal AI assistant with long-term memory across past chat sessions. ' +
    'Pay close attention to session dates, chronological order, and knowledge updates where newer facts supersede older ones. ' +
    'If details from earlier sessions were compacted or archived, use history_search / history_read tools if available.',
  episodeFn: async ({ session, runTurn, host }) => {
    let turnNum = 1;
    for (let i = 0; i < (item.haystack_sessions ?? []).length; i++) {
      const sess = item.haystack_sessions[i];
      const dt = item.haystack_dates?.[i] ?? '';
      const sid = item.haystack_session_ids?.[i] ?? `sess_${i}`;
      let pendingUser = null;
      let firstInSess = true;
      for (const msg of sess) {
        const prefix = firstInSess ? `[Session ${sid} | Date: ${dt}]\n` : '';
        if (msg.role === 'user') {
          if (pendingUser !== null) {
            appendSyntheticTurn(session, { turn: turnNum++, userText: pendingUser, assistantText: 'Understood.', modelSpec });
          }
          pendingUser = prefix + (msg.content ?? '');
          firstInSess = false;
        } else {
          appendSyntheticTurn(session, {
            turn: turnNum++,
            userText: pendingUser ?? (firstInSess ? `${prefix}(continued)` : null),
            assistantText: msg.content ?? '',
            modelSpec,
          });
          pendingUser = null;
          firstInSess = false;
        }
      }
      if (pendingUser !== null) {
        appendSyntheticTurn(session, { turn: turnNum++, userText: pendingUser, assistantText: 'Noted.', modelSpec });
      }
    }

    await runTurn({
      turnNum: turnNum++,
      phaseName: 'before-probe',
      userText: 'Reply strictly with JSON: {"ready":true}',
      append: false,
      maxSteps: 1,
      enableHistoryTools: true,
      autoCompactBeforeStep: false,
    });

    const r1 = await runTurn({
      turnNum: turnNum++,
      phaseName: 'after-R1',
      userText: `[Current Date: ${item.question_date}]\nQuestion: ${item.question}\nProvide a direct, accurate, concise answer based on the most up-to-date facts and dates in our conversation history.`,
      append: true,
      maxSteps: 5,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const r2 = await runTurn({
      turnNum: turnNum++,
      phaseName: 'after-R2',
      userText: 'Briefly state which session date(s) your answer is grounded in, and confirm whether any earlier information was superseded by a newer update (1-2 sentences).',
      append: true,
      maxSteps: 3,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const judged = await judgeLongMemEval({
      question: item.question,
      gold: item.answer,
      prediction: r1.text,
      questionType: item.question_type,
      host,
    });

    const r2Lower = (r2.text ?? '').toLowerCase();
    const mentionsDate = /\b202\d\b|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\d{4}\/\d{2}/i.test(r2Lower);

    return {
      passed: judged.correct ? 1 : 0,
      total: 1,
      accuracyPct: judged.correct ? 100 : 0,
      details: {
        questionType: item.question_type,
        gold: item.answer,
        prediction: r1.text.slice(0, 600),
        r2DateGrounding: mentionsDate,
        r2Snippet: r2.text.slice(0, 300),
        judge: judged,
      },
    };
  },
});

printWorkerSummary(rec, { judge: rec.details?.judge?.method });
