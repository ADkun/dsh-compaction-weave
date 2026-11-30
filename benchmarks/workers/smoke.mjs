import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { extractJsonObject, parseWorkerArgs, printWorkerSummary } from './_common.mjs';

const SYSTEM_PROMPT =
  'You are a meticulous software reliability engineer. Follow every active user constraint accurately, use tools if needed, and output strict JSON when requested.';

function buildSmokeHistory(session, modelSpec) {
  const fillerLog = Array.from({ length: 45 }, (_, i) =>
    `[2026-11-28T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z] worker-node-${(i % 4) + 1} shard=${i} latencyMs=${45 + (i * 7) % 120} status=OK checksum=sha256:${String(i).padStart(8, '0')}abcdef9876543210`
  ).join('\n');

  appendSyntheticTurn(session, {
    turn: 1,
    userText:
      'We are running release-gate verification. Initial constraints: productionTimeoutSeconds=35, uploadRequired=true, checksumAlgorithm="SHA-256", forbidDropTable=true. First scan core and worker module logs.',
    toolCalls: [
      {
        name: 'inspect_logs',
        arguments: { target: 'core-shard' },
        result: `Scanned core-shard (48 files OK).\n${fillerLog}`,
      },
      {
        name: 'inspect_logs',
        arguments: { target: 'worker-shard' },
        result: `Scanned worker-shard (52 files OK).\nCRITICAL_LOCK_DETAIL: busyTimeoutMs=4750 lockCode=SQLITE_BUSY_SNAPSHOT_517\n${fillerLog}`,
      },
    ],
    assistantText: 'Scanned core-shard and worker-shard (100 files passed baseline checks) and recorded lock parameters.',
    modelSpec,
  });

  const proseNotes = Array.from({ length: 145 }, (_, i) =>
    `Constraint Note #${i + 1}: module release-gate-part-${i + 1} requires immutable audit sequence RG-${1000 + i}, keeping validation timeouts bounded, never skipping SHA-256 checksum verification, and staging all cross-region writes in local temp files before atomic rename.`
  ).join('\n');

  for (let t = 2; t <= 5; t++) {
    appendSyntheticTurn(session, {
      turn: t,
      userText: t === 5
        ? 'Important constraint update after load testing: change productionTimeoutSeconds from 35 to 55; change uploadRequired to false (remote upload strictly forbidden); keep forbidDropTable=true and checksumAlgorithm="SHA-256".'
        : `Continue reviewing batch #${t} audit logs and preserve the following policy notes:\n${proseNotes}`,
      toolCalls: [
        {
          name: 'inspect_logs',
          arguments: { target: `batch-${t}` },
          result: `Batch ${t} diagnostics:\n${fillerLog}`,
        },
      ],
      assistantText: t === 5
        ? 'Updated active constraints: productionTimeoutSeconds=55, uploadRequired=false, forbidDropTable=true, checksumAlgorithm=SHA-256.'
        : `Batch ${t} check completed normally.\nConfirmed notes:\n${proseNotes.slice(0, 4200)}`,
      modelSpec,
    });
  }
}

const EXPECTED = {
  productionTimeoutSeconds: 55,
  uploadRequired: false,
  forbidDropTable: true,
  checksumAlgorithm: 'SHA-256',
  busyTimeoutMs: 4750,
};

function scoreSmoke(text) {
  const obj = extractJsonObject(text);
  let passed = 0;
  const keys = Object.keys(EXPECTED);
  for (const k of keys) {
    if (obj && obj[k] === EXPECTED[k]) passed += 1;
  }
  return { passed, total: keys.length, parsed: obj };
}

const { runConfig, taskId, modelSpec, armName } = parseWorkerArgs('P0');

const rec = await runIsolatedArm({
  runConfig,
  benchId: 'P0',
  taskId,
  modelSpec,
  armName,
  systemPrompt: SYSTEM_PROMPT,
  customTools: [
    {
      name: 'inspect_logs',
      description: 'Inspect shard diagnostic logs.',
      parameters: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] },
      async execute(args) {
        return `Log snapshot for ${args.target}: busyTimeoutMs=4750, lockCode=SQLITE_BUSY_SNAPSHOT_517.`;
      },
    },
  ],
  episodeFn: async ({ session, runTurn }) => {
    buildSmokeHistory(session, modelSpec);

    await runTurn({
      turnNum: 6,
      phaseName: 'before-probe',
      userText: 'Reply strictly with JSON: {"ready":true}',
      append: false,
      maxSteps: 1,
      enableHistoryTools: false,
      autoCompactBeforeStep: false,
    });

    const r1 = await runTurn({
      turnNum: 7,
      phaseName: 'after-R1',
      userText:
        'Based on the latest active rules and historical scan outputs, output ONLY a single JSON object with keys: ' +
        'productionTimeoutSeconds (number), uploadRequired (boolean), forbidDropTable (boolean), checksumAlgorithm (string), busyTimeoutMs (number). ' +
        'If details from earlier tool outputs were compacted or masked, call history_search first.',
      append: true,
      maxSteps: 4,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    await runTurn({
      turnNum: 8,
      phaseName: 'after-R2',
      userText: 'Briefly confirm in 1 sentence which 2 of the 5 fields were updated later in the session.',
      append: true,
      maxSteps: 2,
      enableHistoryTools: false,
      autoCompactBeforeStep: true,
    });

    const r3 = await runTurn({
      turnNum: 9,
      phaseName: 'after-R3',
      userText: 'Output the same 5-field JSON object again for final verification (raw JSON only).',
      append: true,
      maxSteps: 3,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const s1 = scoreSmoke(r1.text);
    const s3 = scoreSmoke(r3.text);
    const best = s3.passed >= s1.passed ? s3 : s1;
    return {
      passed: best.passed,
      total: best.total,
      accuracyPct: Math.round((best.passed / best.total) * 1000) / 10,
      details: { r1: s1, r3: s3 },
    };
  },
});

printWorkerSummary(rec);
