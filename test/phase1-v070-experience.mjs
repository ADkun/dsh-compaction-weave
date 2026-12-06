import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';

import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { tryHierarchicalFold } from '../lib/engine/parallel-fold.js';
import { CompactionArchive, HISTORY_SNAPSHOT_WARNING } from '../lib/history.js';
import { formatMaskedToolText, PERSISTED_OUTPUT_MARKER } from '../lib/observation-mask.js';
import { planPersistedOutput } from '../lib/persisted-output.js';
import { registerCompactionTool } from '../lib/proactive.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import { projectSummaryMessage } from '../lib/reference-input.js';
import { SessionMemoryManager } from '../lib/session-memory.js';
import { EXPERIENCE_PRESETS, EXPERIENCE_PRESET_KEYS } from '../lib/settings-schema.js';
import { handleSummaryConfigRpc, readSummaryConfig } from '../lib/summary-config.js';
import {
  buildToolPreview,
  computeBlockLineOffsets,
  projectMessageToEntryText,
} from '../lib/tool-preview.js';
import { registerHistoryTools } from '../lib/tools.js';
import { sourceEntries } from '../scripts/files.mjs';

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(THIS_DIR, '..');
const testBaseRoot = process.env.WEAVE_TEST_ROOT ?? tmpdir();

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error?.message ?? String(error), stack: error?.stack });
  }
}

function validSummaryJsonText(extraLine = '') {
  const headings = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);
  return headings
    .map((h, i) => {
      if (i === 3) return `${h}\n[filled by engine]`;
      if (i === 0) return `${h}\nSummary updated cleanly. ${extraLine}`.trim();
      if (i === 2) return `${h}\nContinue next step. ${extraLine}`.trim();
      return `${h}\nContext recorded.`;
    })
    .join('\n\n');
}

function createFakeStream(textGenerator) {
  const calls = [];
  const stream = (opts) => {
    calls.push({
      model: opts?.model,
      provider: opts?.provider,
      messages: structuredClone(opts?.messages ?? []),
    });
    const text = typeof textGenerator === 'function' ? textGenerator(opts, calls.length) : validSummaryJsonText();
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'text-delta', text };
        yield { type: 'usage', usage: { inputTokens: 800, outputTokens: 120, totalTokens: 920 } };
        yield { type: 'finish', kind: 'stop' };
      },
    };
  };
  return { stream, calls };
}

function createMockSession(id, initialEvents = []) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const session = {
    id,
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    deriveEventMessage: (e) => (e?.type === 'assistant/message' || e?.type === 'tool/result' ? e.data?.message : e?.data),
    toolHistory: () => [],
    append(type, data, options = {}) {
      const ev = {
        seq: events.length,
        type,
        data,
        ...(options.sourceEventSeqs ? { sourceEventSeqs: options.sourceEventSeqs } : {}),
      };
      events.push(ev);
      if (options.surfaceOp === 'append') {
        surface.nodes.push(ev.seq);
      } else if (options.surfaceOp && typeof options.surfaceOp === 'object' && options.surfaceOp.op === 'replace') {
        const sIdx = surface.nodes.indexOf(options.surfaceOp.startSeq);
        const eIdx = surface.nodes.indexOf(options.surfaceOp.endSeq);
        if (sIdx >= 0 && eIdx >= sIdx) {
          surface.nodes.splice(sIdx, eIdx - sIdx + 1, ev.seq);
          surface.replaceGeneration += 1;
        }
      }
      return ev;
    },
  };
  for (const item of initialEvents) {
    session.append(item.type, item.data, item.options);
  }
  return session;
}

// ── 0. Bonus Fix: cachePreservePrefix === false gates preservePrefixCache ──────

await test('bonus-cachePreservePrefix-false-disables-verbatim-across-all-3-sites', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-phase1-bonus-'));
  try {
    const fakeOff = createFakeStream(() => validSummaryJsonText('Keep verification enabled.'));
    const ctxOff = {
      models: { getModelInfo: () => ({ contextWindow: 128000, maxOutputTokens: 8192 }) },
      llm: { stream: fakeOff.stream },
      on() {},
      provide() {},
      logger: { info() {}, warn() {} },
    };
    const cfgOff = resolveConfig({
      auto: false,
      archiveEnabled: true,
      cachePreservePrefix: false,
      preserveRecentMessages: 0,
      preserveRecentUserTokens: 0,
      archiveDir: join(root, 'archive-off'),
    }).config;

    // 1. span-commit (`compactRegion`): precede compacted range with an earlier node so verbatim mode would emit `Incremental span:`
    const engineOff = new WeaveCompactionEngine(ctxOff, cfgOff);
    engineOff.historyToolsAvailable = true;
    const sessionSpan = createMockSession('s-span', [
      { type: 'turn/start', data: { turn: 0 } },
      { type: 'user/message', data: { id: 'u0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'PRE_PREFIX_SENTINEL_MARKER Keep verification enabled.' }] }, options: { surfaceOp: 'append' } },
      { type: 'assistant/message', data: { message: { id: 'a0', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'Prefix assistant ack.' }] } }, options: { surfaceOp: 'append' } },
      { type: 'user/message', data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Run all build steps.' }] }, options: { surfaceOp: 'append' } },
      { type: 'assistant/message', data: { message: { id: 'a2', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'Running build. '.repeat(260) }] } }, options: { surfaceOp: 'append' } },
    ]);
    const agentSpan = {
      session: sessionSpan,
      options: { provider: 'deepseek', model: 'deepseek-chat' },
    };
    await engineOff.compactRegion(3, 4, agentSpan, new AbortController().signal, 'cmd-off');
    assert.equal(fakeOff.calls.length, 1);
    const spanText = JSON.stringify(fakeOff.calls[0].messages);
    assert.equal(
      spanText.includes('Incremental span:') || spanText.includes('PRE_PREFIX_SENTINEL_MARKER'),
      false,
      'span-commit must NOT preserve verbatim prefix when cachePreservePrefix is false',
    );

    // 2. parallel-fold (`tryHierarchicalFold`)
    const foldBefore = fakeOff.calls.length;
    const cp1 = sessionSpan.append('user/message', {
      id: 'cp1',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'cp-1', preserved: [] },
      content: [{ type: 'text', text: `${validSummaryJsonText('Keep verification enabled.')}\n${'More log details. '.repeat(650)}` }],
    }, { surfaceOp: 'append' });
    const cp2 = sessionSpan.append('user/message', {
      id: 'cp2',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'cp-2', preserved: [] },
      content: [{ type: 'text', text: `${validSummaryJsonText('Keep verification enabled.')}\n${'Even more details. '.repeat(650)}` }],
    }, { surfaceOp: 'append' });
    await tryHierarchicalFold(engineOff, {
      session: sessionSpan,
      agent: agentSpan,
      signal: new AbortController().signal,
      batchCheckpointSeqs: [cp1.seq, cp2.seq],
      policy: { ...cfgOff, maxTokens: 512 },
      budgetSpec: null,
      manual: false,
      maxTokens: 512,
      capacityContext: {},
      waveIndex: 1,
    });
    assert.equal(fakeOff.calls.length, foldBefore + 1);
    const foldText = JSON.stringify(fakeOff.calls.at(-1).messages);
    assert.equal(
      foldText.includes('Incremental span:') || foldText.includes('PRE_PREFIX_SENTINEL_MARKER'),
      false,
      'parallel-fold must NOT enable preservePrefixCache when cachePreservePrefix is false',
    );

    // 3. session-memory (`maybeSchedule`): non-verbatim path slims early long assistant prose (never verbatim)
    const smCalls = [];
    const smCtx = {
      models: { getModelInfo: () => ({ contextWindow: 128000, maxOutputTokens: 8192 }) },
      llm: {
        stream: (opts) => {
          smCalls.push(opts);
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'text-delta', text: validSummaryJsonText('Always validate payloads.') };
              yield { type: 'usage', usage: { inputTokens: 600, outputTokens: 100, totalTokens: 700 } };
              yield { type: 'finish', kind: 'stop' };
            },
          };
        },
      },
      on() {},
      provide() {},
      logger: { info() {}, warn() {} },
    };
    const smCfg = resolveConfig({
      auto: false,
      archiveEnabled: true,
      maxTokens: 1024,
      retainTokens: 256,
      cachePreservePrefix: false,
      sessionMemoryEnabled: true,
      sessionMemoryMinTokens: 4096,
      sessionMemoryMaxCallsPerSession: 4,
      preserveRecentMessages: 0,
      preserveRecentUserTokens: 0,
      archiveDir: join(root, 'archive-sm'),
    }).config;
    const smEngine = new WeaveCompactionEngine(smCtx, smCfg);
    smEngine.historyToolsAvailable = true;
    const smSession = createMockSession('s-sm', [
      { type: 'turn/start', data: { turn: 0 } },
      { type: 'user/message', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Always validate payloads.' }] }, options: { surfaceOp: 'append' } },
      { type: 'assistant/message', data: { message: { id: 'a0', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'I understand, let me carefully check everything step by step. '.repeat(450) }] } }, options: { surfaceOp: 'append' } },
      { type: 'assistant/message', data: { message: { id: 'a1', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'Checked schema.' }] } }, options: { surfaceOp: 'append' } },
      { type: 'assistant/message', data: { message: { id: 'a2', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'Done step 1.' }] } }, options: { surfaceOp: 'append' } },
      { type: 'assistant/message', data: { message: { id: 'a3', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'Tail note.' }] } }, options: { surfaceOp: 'append' } },
      { type: 'turn/end', data: { turn: 0, reason: { kind: 'stop' } } },
    ]);
    const smAgent = { session: smSession, options: { provider: 'deepseek', model: 'deepseek-chat' } };
    const mgr = new SessionMemoryManager(smEngine);
    const sched = await mgr.maybeSchedule({
      session: smSession,
      agent: smAgent,
      policy: smCfg,
      measurement: {
        totalTokens: 50000,
        nodes: smSession.surface.nodes.map((seq) => ({ seq, tokens: seq === 2 ? 48000 : 500, heuristicTokens: seq === 2 ? 48000 : 500 })),
      },
    });
    if (mgr.inFlight?.get(smSession.id)?.promise) {
      await mgr.inFlight.get(smSession.id).promise;
    } else if (sched?.promise) {
      await sched.promise;
    }
    assert.ok(smCalls.length >= 1, `session-memory should schedule against durable target (${JSON.stringify(sched)})`);
    assert.equal(
      JSON.stringify(smCalls[0].messages).includes('Verbose assistant prose projected for summary'),
      true,
      'session-memory must use projected (non-verbatim) input when cachePreservePrefix is false',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── 1. Task 1: Unified Physical Coordinates & history_read Slicing ──────────

await test('task1-unified-physical-line-coordinates-and-multi-block-projection', () => {
  // 2 metadata banner lines followed by 100:-numbered source lines (>= 60% of first 10 lines match number prefix)
  const lines = [
    '// File snapshot banner metadata line 1',
    '// Snapshot header metadata line 2',
    '100: export class Service {',
    '101:   start() {',
    '102:     return true;',
    '103:   }',
    '104: }',
    '105: export function bootService() {',
    '106:   return new Service().start();',
    '107: }',
    ...Array.from({ length: 120 }, (_, i) => `${108 + i}: const v${i} = ${i};`),
  ];
  const codeText = lines.join('\n');
  const preview = buildToolPreview(codeText, { headChars: 400, tailChars: 300, toolName: 'view_file', target: 'src/service.ts' });
  assert.ok(preview, 'expected code skeleton preview');
  assert.equal(preview.kind, 'code-skeleton');
  assert.match(preview.middle, /\[L3\]\s+export class Service\s+\(src:100\)/);
  assert.match(preview.middle, /\[L4\]\s+start\(\)\s+\(src:101\)/);

  // Multi-block alignment between tool-preview lineOffset and archive projectMessageToEntryText
  const msg = {
    role: 'toolResult',
    content: [
      { type: 'text', text: 'Prelude line 1\nPrelude line 2\nPrelude line 3' },
      { type: 'image', mimeType: 'image/png', data: 'abc' },
      {
        type: 'text',
        text: [
          'export function secondBlockStart() {',
          '  return 1;',
          '}',
          ...Array.from({ length: 80 }, (_, i) => `const row${i} = ${i};`),
          'export function secondBlockTail() {',
          '  return 2;',
          '}',
        ].join('\n'),
      },
    ],
  };
  const offsets = computeBlockLineOffsets(msg.content);
  assert.equal(offsets[0], 0);
  assert.equal(offsets[2], 4, '3 lines + 1 non-text placeholder line precedes block 2');
  const projected = projectMessageToEntryText(msg).split('\n');
  assert.equal(projected[4], 'export function secondBlockStart() {');
  const block2Preview = buildToolPreview(msg.content[2].text, {
    headChars: 400,
    tailChars: 300,
    toolName: 'view_file',
    target: 'src/block2.ts',
    lineOffset: offsets[2],
  });
  assert.ok(block2Preview);
  assert.match(block2Preview.middle, /\[L5\]\s+export function secondBlockStart/, 'physical line 5 in entry.text matches projected index 4 (1-based line 5)');
});

await test('task1-history-read-line-and-pattern-slicing-conflicts-and-warnings', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-phase1-hr-'));
  try {
    const archive = new CompactionArchive({ root });
    const bodyLines = [];
    for (let i = 1; i <= 320; i += 1) {
      if (i === 5) bodyLines.push(`line 5 🚀 utf8 café\r`);
      else if (i === 50) bodyLines.push(`MATCH_ME literal regex chars: foo.*[a-z]+(bar)\r`);
      else if (i === 180) bodyLines.push(`${'X'.repeat(4500)} tail_marker_${i}\r`);
      else bodyLines.push(`entry line number ${i} sample payload alpha beta\r`);
    }
    const bigText = bodyLines.join('\n') + '\n' + 'Z'.repeat(65000);
    const messages = [
      {
        seq: 12,
        type: 'tool/result',
        role: 'toolResult',
        toolName: 'bash',
        text: bigText,
        content: [{ type: 'text', text: bigText }],
      },
      {
        seq: 13,
        type: 'user/message',
        role: 'user',
        text: 'short readable note',
        content: [{ type: 'text', text: 'short readable note' }],
      },
    ];
    await archive.writeSpan({ sessionId: 's-slice', compactionId: 'cp-slice', entries: messages });

    const registered = new Map();
    const ctx = { tools: { register: (spec) => registered.set(spec.name, spec) } };
    registerHistoryTools(ctx, { archiveEnabled: true }, archive);
    const historyRead = registered.get('history_read');
    assert.ok(historyRead);
    assert.equal(historyRead.parameters.additionalProperties, false);
    assert.deepEqual(
      Object.keys(historyRead.parameters.properties).sort(),
      ['attachmentId', 'byteLimit', 'byteOffset', 'charLimit', 'charOffset', 'compactionId', 'full', 'limit', 'lineEnd', 'lineStart', 'offset', 'pattern', 'raw', 'rawBase64', 'seq', 'seqs'],
    );

    const execCtx = { agent: { session: { id: 's-slice' } } };

    // Bypass JSON chunking on >60KiB entry when lineStart/lineEnd is specified
    const slice1 = await historyRead.execute({ compactionId: 'cp-slice', seq: 12, lineStart: 4, lineEnd: 6 }, execCtx);
    assert.ok(slice1.includes(HISTORY_SNAPSHOT_WARNING));
    assert.match(slice1, /lines 4-6 of \d+ \(1-based physical lines\) \| nextLineStart=7/);
    assert.match(slice1, /L5: line 5 🚀 utf8 café$/m);
    assert.doesNotMatch(slice1, /\r/);

    // Ultra-long single line (>4500 chars) is bounded and truncated cleanly
    const longSlice = await historyRead.execute({ compactionId: 'cp-slice', seq: 12, lineStart: 180, lineEnd: 180 }, execCtx);
    assert.ok(longSlice.length < 4800);
    assert.match(longSlice, /L180: X+\.\.\. \(\+\d+ chars omitted on L180\)/);

    // Literal pattern match (no ReDoS, case-insensitive, metacharacters matched literally)
    const patHit = await historyRead.execute(
      { compactionId: 'cp-slice', seq: 12, pattern: 'FOO.*[A-Z]+(BAR)' },
      execCtx,
    );
    assert.match(patHit, /L48:/);
    assert.match(patHit, /L50\*: MATCH_ME literal regex chars: foo\.\*\[a-z\]\+\(bar\)/);
    assert.match(patHit, /L52:/);

    // Next line continuation
    const tailSlice = await historyRead.execute({ compactionId: 'cp-slice', seq: 12, lineStart: 320, lineEnd: 325 }, execCtx);
    assert.match(tailSlice, /lines 320-321 of 321/);
    assert.match(tailSlice, /nextLineStart=null/);

    // Conflict & boundary errors return clear error strings
    assert.match(await historyRead.execute({ compactionId: 'cp-slice', seq: 12, lineStart: 1, raw: true }, execCtx), /cannot be combined with raw=true/);
    assert.match(await historyRead.execute({ compactionId: 'cp-slice', seq: 12, lineStart: 1, charOffset: 0, raw: true }, execCtx), /cannot be combined with raw=true/);
    assert.match(await historyRead.execute({ compactionId: 'cp-slice', seq: 12, lineStart: 1, attachmentId: 'att-1' }, execCtx), /cannot be combined with attachmentId/);
    assert.match(await historyRead.execute({ compactionId: 'cp-slice', seq: 12, pattern: 'foo', charOffset: 10 }, execCtx), /cannot be combined with charOffset/);
    assert.match(await historyRead.execute({ compactionId: 'cp-slice', seq: 12, pattern: 'foo', charOffset: 100, charLimit: 60000, raw: false }, execCtx), /cannot be combined with charOffset or charLimit/);
    assert.match(await historyRead.execute({ compactionId: 'cp-slice', seq: 12, lineStart: 1, charLimit: 1000 }, execCtx), /cannot be combined with charOffset or charLimit/);
    assert.match(await historyRead.execute({ compactionId: 'cp-slice', lineStart: 1 }, execCtx), /require a target seq/);
    assert.match(await historyRead.execute({ compactionId: 'cp-slice', seq: 12, lineStart: 10, lineEnd: 5 }, execCtx), /lineEnd must be greater than or equal/);
    assert.match(await historyRead.execute({ compactionId: 'cp-slice', seq: 12, pattern: 123 }, execCtx), /pattern must be a non-empty string/);
    assert.match(await historyRead.execute({ compactionId: 'cp-slice', seq: 12, pattern: 'a'.repeat(201) }, execCtx), /pattern must be a non-empty string/);

    // GPT strict JSON Schema full-field payloads (charOffset: 0, charLimit: 60000, raw: false, pattern: '')
    // 1. Both lineStart/lineEnd AND non-empty pattern + schema defaults
    const strictCombined = await historyRead.execute(
      {
        compactionId: 'cp-slice',
        attachmentId: '',
        rawBase64: false,
        byteOffset: 0,
        byteLimit: 32768,
        offset: 0,
        limit: 40,
        seq: 12,
        lineStart: 4,
        lineEnd: 6,
        pattern: 'line 5',
        raw: false,
        charOffset: 0,
        charLimit: 60000,
        full: false,
      },
      execCtx,
    );
    assert.match(strictCombined, /pattern="line 5"/);
    assert.match(strictCombined, /L5\*: line 5 🚀 utf8 café$/m);

    // 2. Pure line slice with pattern: '' + schema defaults
    const schemaDefaultSlice = await historyRead.execute(
      {
        compactionId: 'cp-slice',
        attachmentId: '',
        rawBase64: false,
        byteOffset: 0,
        byteLimit: 32768,
        offset: 0,
        limit: 40,
        seq: 12,
        lineStart: 4,
        lineEnd: 6,
        pattern: '',
        raw: false,
        charOffset: 0,
        charLimit: 60000,
        full: false,
      },
      execCtx,
    );
    assert.match(schemaDefaultSlice, /lines 4-6 of \d+ \(1-based physical lines\)/);
    assert.match(schemaDefaultSlice, /L5: line 5 🚀 utf8 café$/m);

    const schemaDefaultPattern = await historyRead.execute(
      {
        compactionId: 'cp-slice',
        attachmentId: '',
        rawBase64: false,
        byteOffset: 0,
        byteLimit: 32768,
        offset: 0,
        limit: 40,
        seq: 12,
        pattern: 'MATCH_ME',
        raw: false,
        charOffset: 0,
        charLimit: 60000,
        full: false,
      },
      execCtx,
    );
    assert.match(schemaDefaultPattern, /L50\*: MATCH_ME/);

    // 3. compactionId pagination (no seq) with pattern: '' + schema defaults
    const pageWithEmptyPattern = await historyRead.execute(
      {
        compactionId: 'cp-slice',
        attachmentId: '',
        rawBase64: false,
        byteOffset: 0,
        byteLimit: 32768,
        offset: 0,
        limit: 40,
        seq: null,
        lineStart: null,
        lineEnd: null,
        pattern: '',
        raw: false,
        charOffset: 0,
        charLimit: 60000,
        full: false,
      },
      execCtx,
    );
    assert.match(pageWithEmptyPattern, /# cp-slice \(entries 1-2 of 2\)/);
    assert.match(pageWithEmptyPattern, /short readable note/);

    // 4. Plain single-seq <= 60KiB with charOffset: 0 / charLimit: 60000 / pattern: '' / raw: false returns readable text (not jsonChunk)
    const plainSingleSeq = await historyRead.execute(
      {
        compactionId: 'cp-slice',
        attachmentId: '',
        rawBase64: false,
        byteOffset: 0,
        byteLimit: 32768,
        offset: 0,
        limit: 40,
        seq: 13,
        lineStart: null,
        lineEnd: null,
        pattern: '',
        raw: false,
        charOffset: 0,
        charLimit: 60000,
        full: false,
      },
      execCtx,
    );
    assert.match(plainSingleSeq, /# cp-slice seq 13 \(1 of 2 entries\)/);
    assert.match(plainSingleSeq, /short readable note/);
    assert.equal(plainSingleSeq.startsWith('{'), false);

    // Incomplete archive warning still shows in sliced output (damaged second JSONL line)
    await writeFile(
      join(archive.dirFor('s-slice'), 'cp-inc.jsonl'),
      `${JSON.stringify({ seq: 21, type: 'tool/result', role: 'toolResult', text: 'inc1\ninc2\ninc3' })}\nCORRUPT_JSON_LINE\n`,
    );
    const warnOut = await historyRead.execute({ compactionId: 'cp-inc', seq: 21, lineStart: 1, lineEnd: 2 }, execCtx);
    assert.match(warnOut, /⚠️.*INCOMPLETE|incomplete/i);
    assert.match(warnOut, /L1: inc1/);

    // Folding stub hints direct to lineStart/lineEnd or pattern across observation-mask, persisted-output, reference-input
    const stub = formatMaskedToolText(Array.from({ length: 120 }, (_, i) => `row ${i + 1}: ` + 'x'.repeat(80)).join('\n'), {
      compactionId: 'cp-slice',
      seq: 12,
      toolName: 'bash',
      thresholdChars: 1000,
    });
    assert.ok(stub);
    assert.match(stub, /lineStart\/lineEnd or pattern/);

    const tailSession = createMockSession('s-tail', [
      { type: 'turn/start', data: { turn: 0 } },
      { type: 'tool/result', data: { message: { role: 'toolResult', isError: false, content: [{ type: 'text', text: 'step line\n'.repeat(5000) }] } }, options: { surfaceOp: 'append' } },
    ]);
    const persisted = planPersistedOutput(tailSession, { compactionId: 'cp-p1', thresholdChars: 1000 });
    assert.ok(persisted);
    assert.ok(persisted.targets[0].nextContent[0].text.includes(PERSISTED_OUTPUT_MARKER));
    assert.match(persisted.targets[0].nextContent[0].text, /lineStart\/lineEnd or pattern/);

    const refProjected = projectSummaryMessage(tailSession, tailSession.eventAt(1), tailSession.deriveEventMessage(tailSession.eventAt(1)));
    assert.match(refProjected.content[0].text, /lineStart\/lineEnd or pattern/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── 2. Task 2: Tier-Test & Tier-Diff ────────────────────────────────────────

await test('task2-diagnostic-priority-preserved-over-test-and-diff', () => {
  const mixed = [
    'diff --git a/src/app.ts b/src/app.ts',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -10,4 +10,5 @@',
    ...Array.from({ length: 35 }, (_, i) => `+ const setupRow${i} = ${i}; // context diff line before diagnostic`),
    'FAIL src/app.test.ts',
    'src/app.ts(14,5): error TS2345: Argument of type string is not assignable',
    '    at Object.<anonymous> (src/app.test.ts:14:5)',
    ...Array.from({ length: 120 }, (_, i) => `+ const line${i} = ${i};`),
  ].join('\n');
  const preview = buildToolPreview(mixed, { headChars: 900, tailChars: 300 });
  assert.ok(preview);
  assert.equal(preview.kind, 'diagnostic', 'Compiler/stacktrace diagnostics must keep priority #1');
});

await test('task2-tier-test-frameworks-and-dsh-isError-false-trailing-exit-code', () => {
  // 1. DSH bash/pwsh long failure log (<64KiB AND >64KiB truncated scan) with isError: false and [exit code: N]
  const bodyLines = Array.from({ length: 240 }, (_, i) => `PASS tests/unit/part${i}.test.mjs (12 ms)`);
  bodyLines.splice(
    180,
    0,
    'FAIL tests/integration/auth.test.mjs',
    '  Expected: 200 / Received: 401 (token validation failed)',
  );
  bodyLines.push('Test Suites: 1 failed, 239 passed, 240 total', 'Tests: 1 failed, 239 passed, 240 total', '[exit code: 2]');
  const jestShort = bodyLines.join('\n');
  const pJest = buildToolPreview(jestShort, { headChars: 900, tailChars: 300 });
  assert.ok(pJest);
  assert.equal(pJest.kind, 'test-output');
  assert.match(pJest.middle, /FAILED; exit code 2/);
  assert.match(pJest.middle, /\[L181-L182\][\s\S]*FAIL tests\/integration\/auth\.test\.mjs/);
  assert.match(pJest.middle, /\[exit code: 2\]/);
  assert.match(pJest.middle, /Tests: 1 failed/);

  // >512KiB DSH pwsh log where failure & [exit code: 1] sit past MAX_PREVIEW_SCAN_BYTES
  const hugeNoise = Array.from({ length: 6500 }, (_, i) => `[build step ${i}] compiling module artifact ${'a'.repeat(55)}`).join('\n');
  const tailPytest = [
    hugeNoise,
    'FAILED tests/test_billing.py::test_refund_cap - assert 500 <= 200 failed',
    'E       assert 500 <= 200',
    '=== 1 failed, 12 passed in 4.18s ===',
    '[exit code: 1]',
  ].join('\n');
  assert.ok(tailPytest.length > 524288);
  const pPy = buildToolPreview(tailPytest, { headChars: 900, tailChars: 300 });
  assert.ok(pPy);
  assert.equal(pPy.kind, 'test-output');
  assert.equal(pPy.truncatedScan, true);
  assert.match(pPy.middle, /FAILED; exit code 1/);
  assert.match(pPy.middle, /test_refund_cap/);
  assert.match(pPy.middle, /1 failed, 12 passed/);
  assert.match(pPy.middle, /\[exit code: 1\]/);

  // TAP, node:test, Go test, and local-PASS anti-false-pass warning
  const tapText = ['TAP version 13', '1..50', ...Array.from({ length: 80 }, (_, i) => `ok ${i + 1} - item ${i}`), 'not ok 81 - timeout check', '# fail 1'].join('\n');
  assert.equal(buildToolPreview(tapText, { headChars: 800, tailChars: 300 })?.kind, 'test-output');

  const nodeTestText = ['✔ parses valid tokens (2.1ms)', '✖ rejects expired session (4.0ms)', 'ℹ tests 40', 'ℹ pass 39', 'ℹ fail 1', ...Array.from({ length: 100 }, (_, i) => `detail line ${i}`)].join('\n');
  assert.equal(buildToolPreview(nodeTestText, { headChars: 800, tailChars: 300 })?.kind, 'test-output');

  const goText = ['=== RUN   TestRouter', '--- FAIL: TestRouter (0.04s)', ...Array.from({ length: 120 }, (_, i) => `log detail ${i}`), 'FAIL\tpkg/router\t0.11s'].join('\n');
  assert.equal(buildToolPreview(goText, { headChars: 800, tailChars: 300 })?.kind, 'test-output');

  const partialPassOnly = [
    ...Array.from({ length: 950 }, (_, i) => `PASS suite_${i}.test.ts ${'x'.repeat(55)}`),
    '[exit code: 0]',
  ].join('\n');
  const pPartial = buildToolPreview(partialPassOnly, { headChars: 800, tailChars: 300 });
  assert.ok(pPartial);
  assert.equal(pPartial.kind, 'test-output');
  assert.match(pPartial.middle, /do not infer full pass from local PASS lines/i);
});

await test('task2-tier-diff-skips-lockfiles-annotates-L-lines-and-bounds-latency', () => {
  const diffText = [
    'diff --git a/package-lock.json b/package-lock.json',
    '--- a/package-lock.json',
    '+++ b/package-lock.json',
    '@@ -1,4 +1,4 @@',
    ...Array.from({ length: 150 }, (_, i) => `+  "dep-${i}": "${i}.0.0",`),
    'diff --git a/src/server.js b/src/server.js',
    '--- a/src/server.js',
    '+++ b/src/server.js',
    '@@ -12,3 +12,4 @@ export function boot() {',
    '+  enforceStrictHeaders();',
    '-  legacyHeaderMode();',
  ].join('\n');
  const t0 = performance.now();
  const preview = buildToolPreview(diffText, { headChars: 900, tailChars: 300 });
  const dt = performance.now() - t0;
  assert.ok(preview);
  assert.equal(preview.kind, 'diff');
  assert.match(preview.middle, /NOT an applicable patch/);
  assert.match(preview.middle, /src\/server\.js/);
  assert.match(preview.middle, /\[L\d+\]\s+\+ enforceStrictHeaders\(\);/);
  assert.match(preview.middle, /package-lock\.json \(lockfile\/generated omitted/);
  assert.ok(dt < 200, `Expected fast bounded preview, got ${dt}ms`);

  // Ultra-long single line does not hang
  const ultraLong = `diff --git a/a.js b/a.js\n+${'z'.repeat(200000)}\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n+ok`;
  const t1 = performance.now();
  buildToolPreview(ultraLong, { headChars: 900, tailChars: 300 });
  assert.ok(performance.now() - t1 < 250);
});

// ── 3. Task 3: Offline Prompt Evaluator & Fail-Closed Guard ─────────────────

await test('task3-offline-prompt-evaluator-self-test-fail-closed-and-packaging', async () => {
  // Confirm scripts/ and eval/experiment scripts are excluded from package.json.files and source release allowlist
  const pkg = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'));
  assert.equal(Array.isArray(pkg.files), true);
  assert.equal(pkg.files.some((f) => String(f).startsWith('scripts')), false);
  assert.equal(sourceEntries.includes('scripts'), false);
  assert.equal(sourceEntries.includes('scripts/acon-prompt-eval.mjs'), false);
  assert.equal(sourceEntries.includes('scripts/phase2-v070-experiments.mjs'), false);

  const evalScriptPath = join(ROOT_DIR, 'scripts', 'acon-prompt-eval.mjs');
  if (existsSync(evalScriptPath)) {
    const { runSelfTest: runPromptEvalSelfTest } = await import(pathToFileURL(evalScriptPath).href);
    const selfRes = await runPromptEvalSelfTest();
    assert.equal(selfRes.report.offlineOnly, true);

    const cliPass = await execFileAsync(process.execPath, [evalScriptPath, '--self-test']);
    const parsed = JSON.parse(cliPass.stdout);
    assert.equal(parsed.passed, 1);
    assert.equal(parsed.failed, 0);

    // Must refuse candidate generation without explicit --allow-paid-generation
    await assert.rejects(
      execFileAsync(process.execPath, [
        evalScriptPath,
        '--generate-candidates',
        '--provider-module',
        './nonexistent.mjs',
        '--out',
        './tmp-out.json',
      ]),
      (err) => err.code !== 0 && /PAID_GENERATION_DISABLED|paid candidate generation is disabled/i.test(`${err.stderr}\n${err.message}`),
    );
  }
});

// ── 4. Task 4: Settings UI 3 Experience Presets ─────────────────────────────

async function mountClientSettings({ language, file, initialConfig = null }) {
  const clientSource = readFileSync(join(ROOT_DIR, 'lib', 'client.js'), 'utf8');
  if (initialConfig) {
    await handleSummaryConfigRpc({ method: 'set', params: initialConfig }, file);
  }
  let mod;
  let Section;
  let dictionaries;
  let stateIndex = 0;
  let effectIndex = 0;
  const states = [];
  const effects = [];
  const pendingFetches = new Set();
  const requests = [];

  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true),
    }),
    useState: (initialState) => {
      const index = stateIndex++;
      if (!(index in states)) states[index] = initialState;
      return [
        states[index],
        (value) => {
          states[index] = typeof value === 'function' ? value(states[index]) : value;
        },
      ];
    },
    useEffect: (callback, deps) => {
      const index = effectIndex++;
      if (!effects[index] || (deps && deps.length > 0)) {
        effects[index] = { callback, pending: true };
      }
    },
  };

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (declaration) => {
          mod = declaration.factory((name) => {
            assert.equal(name, 'react');
            return React;
          });
        },
      },
    },
    console,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval: () => {
      throw new Error('Settings must never use setInterval');
    },
    clearInterval: () => {},
    fetch: (_url, options) => {
      const payload = JSON.parse(options.body);
      requests.push(payload);
      const task = (async () => {
        try {
          const value = payload.method === 'models'
            ? { providers: [{ provider: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat' }] }] }
            : await handleSummaryConfigRpc(payload, file);
          return { status: 200, text: async () => JSON.stringify({ ok: true, value }) };
        } catch (error) {
          return { status: 200, text: async () => JSON.stringify({ ok: false, error: { code: error.code, message: error.message } }) };
        }
      })();
      pendingFetches.add(task);
      void task.finally(() => pendingFetches.delete(task));
      return task;
    },
  };

  vm.runInNewContext(clientSource, sandbox);
  mod.apply({
    slots: {
      inject: (_name, cb) => cb(),
      register: (desc, component) => {
        if (desc.name === 'settings.section') Section = component;
        return () => {};
      },
    },
    effect: (cb) => cb(),
    locale: {
      register: (_ns, values) => {
        dictionaries = values;
        return () => {};
      },
      bind: () => (key) => dictionaries[language][key],
    },
  });

  const findAll = (node, pred, acc = []) => {
    if (!node || typeof node !== 'object') return acc;
    if (pred(node)) acc.push(node);
    if (Array.isArray(node.children)) {
      for (const child of node.children) findAll(child, pred, acc);
    }
    return acc;
  };
  const render = () => {
    stateIndex = 0;
    effectIndex = 0;
    const tree = Section();
    for (const slot of effects) {
      if (slot?.pending) {
        slot.pending = false;
        slot.callback();
      }
    }
    return tree;
  };
  const settle = async () => {
    for (let i = 0; i < 4; i += 1) {
      if (pendingFetches.size > 0) await Promise.all([...pendingFetches]);
      await new Promise((r) => setImmediate(r));
      render();
    }
    return render();
  };
  render();
  await settle();
  return {
    render,
    settle,
    requests,
    findAll,
    textOf: (node) => {
      if (typeof node === 'string' || typeof node === 'number') return String(node);
      if (!node || typeof node !== 'object') return '';
      return (node.children ?? []).map((c) => {
        if (typeof c === 'string' || typeof c === 'number') return String(c);
        return '';
      }).join(' ');
    },
  };
}

function collectText(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  return (node.children ?? []).map(collectText).join(' ');
}

for (const language of ['zh', 'en']) {
  await test(`task4-${language}-experience-presets-switch-diff-custom-and-preserve-model-audit`, async () => {
    const root = await mkdtemp(join(testBaseRoot, `weave-phase1-preset-${language}-`));
    try {
      const file = join(root, 'summary-config.json');
      assert.equal(EXPERIENCE_PRESETS.length, 3);
      assert.equal(EXPERIENCE_PRESET_KEYS.length, 14);

      const gotBefore = await handleSummaryConfigRpc({ method: 'get' }, file);
      assert.deepEqual(gotBefore.presets.map((p) => p.id), ['balanced', 'cost-control', 'fast-long']);

      const ui = await mountClientSettings({
        language,
        file,
        initialConfig: { provider: 'deepseek', model: 'deepseek-chat', auditBlockOnLoss: false },
      });
      const tree0 = ui.render();
      const badge0 = ui.findAll(tree0, (n) => n.props?.['data-preset-active'])[0];
      assert.equal(badge0?.props?.['data-preset-active'], 'balanced');

      // Apply 'cost-control'
      const btnCost = ui.findAll(tree0, (n) => n.props?.['data-preset-id'] === 'cost-control')[0];
      assert.ok(btnCost);
      btnCost.props.onClick();
      const treeCost = ui.render();
      assert.equal(ui.findAll(treeCost, (n) => n.props?.['data-preset-active'])[0]?.props?.['data-preset-active'], 'cost-control');
      assert.match(collectText(treeCost), /85%|30/);

      // Apply 'fast-long' (verify background cost warning label & state switch)
      const btnFast = ui.findAll(treeCost, (n) => n.props?.['data-preset-id'] === 'fast-long')[0];
      assert.ok(btnFast);
      btnFast.props.onClick();
      const treeFast = ui.render();
      assert.equal(ui.findAll(treeFast, (n) => n.props?.['data-preset-active'])[0]?.props?.['data-preset-active'], 'fast-long');

      // Save preset and verify disk retains chosen model route & auditBlockOnLoss=false
      const saveBtn = ui.findAll(treeFast, (n) => n.type === 'button' && /保存|Save/.test(collectText(n)))[0];
      assert.ok(saveBtn);
      saveBtn.props.onClick();
      await ui.settle();

      const saved = readSummaryConfig(file, { strict: true });
      assert.equal(saved.provider, 'deepseek');
      assert.equal(saved.model, 'deepseek-chat');
      assert.equal(saved.auditBlockOnLoss, false);
      assert.equal(saved.thresholdRatio, 0.75);
      assert.equal(saved.summaryConcurrency, 3);
      assert.equal(saved.sessionMemoryMode, 'jit');
      assert.equal(saved.sessionMemoryEnabled, true);

      // Manual edit auto-reverts active preset badge to 'custom'
      const concInput = ui.findAll(ui.render(), (n) => n.props?.id === 'weave-summary-concurrency')[0];
      assert.ok(concInput);
      concInput.props.onChange({ target: { value: '2' } });
      const treeCustom = ui.render();
      assert.equal(
        ui.findAll(treeCustom, (n) => n.props?.['data-preset-active'])[0]?.props?.['data-preset-active'],
        'custom',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

// ── 5. Task 5: context_compact Locked Incremental Selection ─────────────────

await test('task5-proactive-incremental-commits-post-checkpoint-only-and-reports-range', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-phase1-p5-ok-'));
  try {
    const fake = createFakeStream(() => validSummaryJsonText('Keep API timeout <= 30s.'));
    const ctx = {
      models: { getModelInfo: () => ({ contextWindow: 128000, maxOutputTokens: 8192 }) },
      llm: { stream: fake.stream },
      on() {},
      provide() {},
      tools: { register() {} },
      logger: { info() {}, warn() {} },
    };
    const cfg = resolveConfig({
      auto: false,
      archiveEnabled: true,
      maxTokens: 2048,
      retainTokens: 256,
      cacheMinSavingsTokens: 256,
      minimumReductionRatio: 0.1,
      proactiveMinTokens: 500,
      proactiveMinGrowthTokens: 200,
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 256,
      archiveDir: join(root, 'archive'),
    }).config;
    const engine = new WeaveCompactionEngine(ctx, cfg);
    engine.historyToolsAvailable = true;

    const session = createMockSession('s-p5-ok', [
      { type: 'turn/start', data: { turn: 0 } },
      { type: 'user/message', data: { id: 'cp0', role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'cp-0', preserved: [] }, content: [{ type: 'text', text: validSummaryJsonText('Initial baseline rule.') }] }, options: { surfaceOp: 'append' } },
      { type: 'user/message', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Keep API timeout <= 30s.' }] }, options: { surfaceOp: 'append' } },
      { type: 'assistant/message', data: { message: { id: 'a1', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'Refactored API layer. '.repeat(260) }] } }, options: { surfaceOp: 'append' } },
      { type: 'assistant/message', data: { message: { id: 'a2', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'Recent tail note.' }] } }, options: { surfaceOp: 'append' } },
    ]);
    const agent = {
      session,
      options: { provider: 'deepseek', model: 'deepseek-chat' },
    };
    engine._measure = async () => ({
      totalTokens: 32000,
      nodes: session.surface.nodes.map((seq) => ({
        seq,
        tokens: seq === 1 ? 6000 : seq === 2 ? 2000 : seq === 3 ? 23500 : 500,
        heuristicTokens: seq === 1 ? 6000 : seq === 2 ? 2000 : seq === 3 ? 23500 : 500,
      })),
    });

    await engine.proactive.request(agent, 'Finished API refactor');
    const outcome = await engine.proactive.consume(agent, new AbortController().signal, []);
    assert.equal(outcome.status, 'compacted');
    assert.deepEqual(outcome.range, { start: 3, end: 3 });
    assert.equal(session.surface.nodes[0], 1, 'prior checkpoint seq 1 MUST stay untouched on surface');
    assert.equal(fake.calls.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('task5-proactive-skips-cleanly-on-unavailable-incremental-even-above-25pct-growth', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-phase1-p5-skip-'));
  try {
    const fake = createFakeStream();
    const ctx = {
      models: { getModelInfo: () => ({ contextWindow: 128000, maxOutputTokens: 8192 }) },
      llm: { stream: fake.stream },
      on() {},
      provide() {},
      tools: { register() {} },
      logger: { info() {}, warn() {} },
    };

    // Case A: checkpoint-cap hit (even with >50% growth since checkpoint)
    const cfgCap = resolveConfig({
      auto: false,
      archiveEnabled: true,
      cacheMaxCheckpoints: 2,
      retainTokens: 256,
      proactiveMinTokens: 500,
      proactiveMinGrowthTokens: 200,
      archiveDir: join(root, 'archive-cap'),
    }).config;
    const engineCap = new WeaveCompactionEngine(ctx, cfgCap);
    engineCap.historyToolsAvailable = true;
    const sessionCap = createMockSession('s-cap', [
      { type: 'turn/start', data: { turn: 0 } },
      { type: 'user/message', data: { id: 'cp1', role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'c1', preserved: [] }, content: [{ type: 'text', text: 'cp1' }] }, options: { surfaceOp: 'append' } },
      { type: 'user/message', data: { id: 'cp2', role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'c2', preserved: [] }, content: [{ type: 'text', text: 'cp2' }] }, options: { surfaceOp: 'append' } },
      { type: 'user/message', data: { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Large post-checkpoint work '.repeat(200) }] }, options: { surfaceOp: 'append' } },
      { type: 'assistant/message', data: { message: { id: 'a3', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'Huge assistant reply '.repeat(300) }] } }, options: { surfaceOp: 'append' } },
    ]);
    const agentCap = { session: sessionCap, options: { provider: 'deepseek', model: 'deepseek-chat' } };
    engineCap._measure = async () => ({
      totalTokens: 50000,
      nodes: sessionCap.surface.nodes.map((seq) => ({ seq, tokens: 12500, heuristicTokens: 12500 })),
    });
    const beforeCap = [...sessionCap.surface.nodes];
    await engineCap.proactive.request(agentCap, 'Phase done');
    const outCap = await engineCap.proactive.consume(agentCap, new AbortController().signal, []);
    assert.equal(outCap.status, 'skipped');
    assert.equal(outCap.skipReason, 'checkpoint-cap');
    assert.equal(fake.calls.length, 0);
    assert.deepEqual(sessionCap.surface.nodes.slice(0, beforeCap.length), beforeCap);

    // Case B: cachePreservePrefix: false on route skips cleanly with 0 LLM calls
    const cfgNoPrefix = resolveConfig({
      auto: false,
      archiveEnabled: true,
      cachePreservePrefix: false,
      proactiveMinTokens: 500,
      proactiveMinGrowthTokens: 200,
      archiveDir: join(root, 'archive-nopfx'),
    }).config;
    const engineNoPrefix = new WeaveCompactionEngine(ctx, cfgNoPrefix);
    engineNoPrefix.historyToolsAvailable = true;
    const sessionNP = createMockSession('s-np', [
      { type: 'turn/start', data: { turn: 0 } },
      { type: 'user/message', data: { id: 'cp1', role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'c1', preserved: [] }, content: [{ type: 'text', text: 'cp1' }] }, options: { surfaceOp: 'append' } },
      { type: 'user/message', data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Massive new growth' }] }, options: { surfaceOp: 'append' } },
    ]);
    const agentNP = { session: sessionNP, options: { provider: 'deepseek', model: 'deepseek-chat' } };
    engineNoPrefix._measure = async () => ({
      totalTokens: 40000,
      nodes: sessionNP.surface.nodes.map((seq) => ({ seq, tokens: 20000, heuristicTokens: 20000 })),
    });
    await engineNoPrefix.proactive.request(agentNP, 'Phase done');
    const outNP = await engineNoPrefix.proactive.consume(agentNP, new AbortController().signal, []);
    assert.equal(outNP.status, 'skipped');
    assert.equal(outNP.skipReason, 'cache-preserve-disabled');
    assert.equal(fake.calls.length, 0);

    // Case C: direct `_compactManual` with stale explicitRange across prior checkpoint refuses fallback
    const staleOut = await engineCap._compactManual(
      agentCap,
      new AbortController().signal,
      undefined,
      false,
      true,
      { explicitRange: { start: 1, end: 4 }, strictIncremental: true },
    );
    assert.equal(staleOut.status, 'skipped');
    assert.ok(['checkpoint-cap', 'explicit-range-invalid', 'no-cache-preserving-range'].includes(staleOut.skipReason));
    assert.equal(fake.calls.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('task5-proactive-never-triggers-continuation-waves-while-manual-compact-retains-fallback', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-phase1-p5-ctl-'));
  try {
    let contWaveCalls = 0;
    const ctx = {
      models: { getModelInfo: () => ({ contextWindow: 128000, maxOutputTokens: 8192 }) },
      llm: {
        stream: () => ({
          async *[Symbol.asyncIterator]() {
            throw Object.assign(new Error('SUMMARY_NOT_SMALLER'), { code: 'SUMMARY_NOT_SMALLER', localCapacityRejection: true });
          },
        }),
      },
      on() {},
      provide() {},
      logger: { info() {}, warn() {} },
    };
    const cfg = resolveConfig({
      auto: false,
      archiveEnabled: true,
      continuationEnabled: true,
      maxTokens: 2048,
      retainTokens: 256,
      cacheMinSavingsTokens: 256,
      minimumReductionRatio: 0.1,
      proactiveMinTokens: 100,
      proactiveMinGrowthTokens: 100,
      archiveDir: join(root, 'archive'),
    }).config;
    const engine = new WeaveCompactionEngine(ctx, cfg);
    engine.historyToolsAvailable = true;
    engine._compactRegionCore = async () => {
      throw Object.assign(new Error('SUMMARY_NOT_SMALLER'), { code: 'SUMMARY_NOT_SMALLER', localCapacityRejection: true });
    };
    engine._runContinuationWaves = async () => {
      contWaveCalls += 1;
      return { idleSkipped: false };
    };

    const session = createMockSession('s-ctl', [
      { type: 'turn/start', data: { turn: 0 } },
      { type: 'user/message', data: { id: 'cp1', role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'c1', preserved: [] }, content: [{ type: 'text', text: validSummaryJsonText('Keep TLS strict.') }] }, options: { surfaceOp: 'append' } },
      { type: 'user/message', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Large post-checkpoint step' }] }, options: { surfaceOp: 'append' } },
      { type: 'assistant/message', data: { message: { id: 'a1', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'Long output. '.repeat(300) }] } }, options: { surfaceOp: 'append' } },
      { type: 'assistant/message', data: { message: { id: 'a2', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'Recent tail reply.' }] } }, options: { surfaceOp: 'append' } },
    ]);
    const agent = {
      session,
      options: { provider: 'deepseek', model: 'deepseek-chat' },
      runMaintenance: (fn) => fn(new AbortController().signal),
    };
    engine._measure = async () => ({
      totalTokens: 45000,
      nodes: session.surface.nodes.map((seq) => ({
        seq,
        tokens: seq === 1 ? 5000 : seq === 2 ? 2000 : seq === 3 ? 37500 : 500,
        heuristicTokens: seq === 1 ? 5000 : seq === 2 ? 2000 : seq === 3 ? 37500 : 500,
      })),
    });

    // Proactive incremental mode: error does NOT escalate to continuation waves
    await engine.proactive.request(agent, 'Phase complete');
    const proactiveOut = await engine.proactive.consume(agent, new AbortController().signal, []);
    assert.equal(proactiveOut.status, 'failed');
    assert.equal(contWaveCalls, 0, 'Proactive incremental mode must NEVER escalate to continuation waves');

    // Control: normal manual `/compact` (`proactive = false`) STILL enters continuation waves on error
    engine._failures.clear();
    engine._stopped.clear();
    await engine._compactManual(agent, new AbortController().signal, 'cmd-manual', false, false).catch(() => {});
    assert.equal(contWaveCalls, 1, 'Normal manual /compact retains continuation fallback behavior');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
