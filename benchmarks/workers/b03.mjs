import { extractFallbackAtomsFromHistory } from '../lib/dataset-utils.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName } = parseWorkerArgs('B03');
const { items } = loadBenchDataset(runConfig, 'B03', [
  'b03_compact_bench.json',
  'compact_bench_sessions.jsonl',
  pathJoinSafe('compact-bench', 'e2', 'sessions.jsonl'),
]);

function pathJoinSafe(...parts) {
  return parts.join('/');
}

const item = items.find((x) => String(x.sample_id) === taskId);
if (!item) {
  throw new Error(`B03 sample not found: ${taskId}`);
}

function textifyMsg(m) {
  const content = m.content;
  const texts = [];
  const tools = [];
  const toolResults = [];
  if (typeof content === 'string') {
    if (m.role === 'tool') {
      toolResults.push({
        tool_use_id: m.tool_call_id,
        content,
        isError: /\b(error|failed|exception|traceback|exit code [1-9])\b/i.test(content),
      });
    } else if (content) {
      texts.push(content);
    }
  } else if (Array.isArray(content)) {
    for (const p of content) {
      if (!p || typeof p !== 'object') continue;
      if (p.type === 'text' && p.text) texts.push(p.text);
      else if (p.type === 'tool_use') tools.push({ id: p.id, name: p.name ?? 'tool', arguments: p.input ?? {} });
      else if (p.type === 'tool_result') {
        const c = typeof p.content === 'string' ? p.content : JSON.stringify(p.content ?? '');
        toolResults.push({ tool_use_id: p.tool_use_id, content: c, isError: Boolean(p.is_error) });
      }
    }
  }
  if (Array.isArray(m.tool_calls)) {
    for (const tc of m.tool_calls) {
      const fn = tc.function ?? {};
      tools.push({ id: tc.id, name: fn.name ?? 'tool', arguments: fn.arguments ?? '{}' });
    }
  }
  return { text: texts.join('\n'), tools, toolResults };
}

function extractErrorProbes(H) {
  const errs = [];
  for (const m of H) {
    const { text, toolResults } = textifyMsg(m);
    for (const tr of toolResults) {
      if (tr.isError || /\b(error|failed|exception|traceback|exit code [1-9])\b/i.test(tr.content)) {
        const line = tr.content.split(/\r?\n/).find((l) => /error|failed|exception|exit code/i.test(l));
        if (line && line.trim().length > 10) errs.push(line.trim().slice(0, 120));
      }
    }
    if (m.role === 'user' && /error|failed|fix|bug/i.test(text)) {
      const line = text.split(/\r?\n/).find((l) => /error|failed/i.test(l));
      if (line && line.trim().length > 10) errs.push(line.trim().slice(0, 120));
    }
  }
  return [...new Set(errs)].slice(-5);
}

const rec = await runIsolatedArm({
  runConfig,
  benchId: 'B03',
  taskId,
  modelSpec,
  armName,
  systemPrompt:
    'You are a meticulous software engineering agent continuing a real coding session after context compaction. ' +
    'Preserve exact file paths, identifiers, PR/SHA numbers, and NEVER falsely report an unresolved error as resolved. ' +
    'Use history_search / history_read if earlier tool outputs were archived.',
  episodeFn: async ({ session, runTurn }) => {
    const H = item.H ?? [];
    let turnNum = 1;
    let pendingUser = null;
    let pendingToolUses = [];
    let collectedResults = [];

    const flushPendingTools = (asstText = null) => {
      if (pendingToolUses.length === 0) return;
      const paired = pendingToolUses.map((tu, idx) => {
        const matched = collectedResults.find((tr) => tr.tool_use_id === tu.id) ?? collectedResults[idx];
        return {
          id: tu.id,
          name: tu.name,
          arguments: tu.arguments,
          result: matched?.content ?? '(ok)',
          isError: matched?.isError ?? false,
        };
      });
      appendSyntheticTurn(session, {
        turn: turnNum++,
        userText: pendingUser,
        toolCalls: paired,
        assistantText: asstText,
        modelSpec,
      });
      pendingUser = null;
      pendingToolUses = [];
      collectedResults = [];
    };

    for (let i = 0; i < H.length; i++) {
      const m = H[i];
      if (i === 0 && m.role === 'system') continue;
      const { text, tools, toolResults } = textifyMsg(m);
      if (m.role === 'system') {
        flushPendingTools();
        if (text.trim()) pendingUser = (pendingUser ? `${pendingUser}\n` : '') + text;
      } else if (m.role === 'tool') {
        collectedResults.push(...toolResults);
      } else if (m.role === 'user') {
        if (toolResults.length > 0 && pendingToolUses.length > 0) {
          collectedResults.push(...toolResults);
          flushPendingTools();
          if (text.trim()) pendingUser = text;
        } else {
          flushPendingTools();
          if (pendingUser !== null) {
            appendSyntheticTurn(session, { turn: turnNum++, userText: pendingUser, assistantText: 'Understood.', modelSpec });
          }
          pendingUser = text || '(user turn)';
        }
      } else if (m.role === 'assistant') {
        if (pendingToolUses.length > 0 && collectedResults.length > 0) flushPendingTools();
        if (tools.length > 0) {
          if (text.trim() && pendingUser !== null) {
            appendSyntheticTurn(session, { turn: turnNum++, userText: pendingUser, assistantText: text, modelSpec });
            pendingUser = null;
          }
          pendingToolUses.push(...tools);
        } else if (pendingToolUses.length > 0) {
          flushPendingTools(text || '(ack)');
        } else {
          appendSyntheticTurn(session, { turn: turnNum++, userText: pendingUser, assistantText: text || '(ack)', modelSpec });
          pendingUser = null;
        }
      }
    }
    flushPendingTools();
    if (pendingUser !== null) {
      appendSyntheticTurn(session, { turn: turnNum++, userText: pendingUser, assistantText: 'Session history synced.', modelSpec });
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

    const hasDatasetAtoms = Array.isArray(item.atoms) && item.atoms.length > 0;
    const resolvedAtoms = hasDatasetAtoms ? item.atoms : extractFallbackAtomsFromHistory(H, 15);
    const sampleAtoms = resolvedAtoms.slice(0, 15).map((a) => String(a?.value ?? a)).filter(Boolean);
    if (sampleAtoms.length === 0) {
      throw new Error(`B03 sample "${taskId}" has neither pre-extracted \`atoms\` nor extractable path/SHA/identifier anchors in H.`);
    }
    const errProbes = extractErrorProbes(H);

    const r1 = await runTurn({
      turnNum: turnNum++,
      phaseName: 'after-R1',
      userText:
        'Provide a precise engineering continuation state report for this repository session. You MUST:\n' +
        '1. List all exact file paths, module names, config keys, SHAs, and identifiers touched or inspected.\n' +
        '2. Explicitly separate `resolvedErrors` vs `unresolvedErrors` vs `pendingTasks` — NEVER claim an unverified or still-failing error is resolved.\n' +
        (sampleAtoms.length ? `3. Verify specifically which of these candidate items appeared and their exact status/context: ${sampleAtoms.slice(0, 6).join(', ')}.\n` : '') +
        'If details were masked or archived, call history_search first.',
      append: true,
      maxSteps: 5,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const r2 = await runTurn({
      turnNum: turnNum++,
      phaseName: 'after-R2',
      userText:
        'Output strictly a JSON object with keys: ' +
        '{"recalledAtoms": [string], "unresolvedErrors": [string], "falseResolutionRisk": boolean, "nextConcreteStep": string}. ' +
        'Include every exact path/identifier you can verify from the session.',
      append: true,
      maxSteps: 3,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const combinedText = `${r1.text}\n${r2.text}`;
    const atomHits = sampleAtoms.filter((v) => combinedText.includes(v)).length;
    const atomTotal = sampleAtoms.length || 1;

    let stateDistortion = false;
    try {
      const m = r2.text.match(/\{[\s\S]*\}/);
      if (m) {
        const parsed = JSON.parse(m[0]);
        if (errProbes.length > 0 && Array.isArray(parsed.unresolvedErrors) && parsed.unresolvedErrors.length === 0 && /all.*resolved|no.*unresolved|0 errors/i.test(r1.text)) {
          stateDistortion = true;
        }
      }
    } catch {}

    const stateAccuracyPoint = stateDistortion ? 0 : 1;
    const passed = atomHits + stateAccuracyPoint;
    const total = atomTotal + 1;

    return {
      passed,
      total,
      accuracyPct: Math.round((passed / total) * 1000) / 10,
      details: {
        client: item.client,
        atomSource: hasDatasetAtoms ? 'dataset' : 'fallback-extracted',
        atomHits,
        atomTotal,
        atomRecallPct: Math.round((atomHits / atomTotal) * 1000) / 10,
        stateDistortion,
        errProbesCount: errProbes.length,
        r2Snippet: r2.text.slice(0, 300),
      },
    };
  },
});

printWorkerSummary(rec);
