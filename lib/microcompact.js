// Zero-LLM expired-TTL microcompact planner & committer.
// Protects the newest K successful tool outputs in the live surface tail,
// deduplicates older repeated file reads (even when superseded by a read in
// the protected tail), and masks older oversized successful tool results.

import { approxTokens, blocksToText } from './meter.js';
import { classifyPersistedOutputCategory } from './persisted-output.js';
import {
  findOpenTurnSurfaceStartIndex,
  inspectCompactionEntryState,
  isEventInOpenTurn,
  systemHead,
} from './region.js';
import { deduplicateRepeatedFileReads } from './reference-input.js';
import { computeBlockLineOffsets } from './tool-preview.js';
import {
  MAX_MASK_SOURCE_DEPTH,
  MAX_MASK_STAGE_REFS,
  commitObservationMask,
  extractToolLocator,
  formatMaskedToolText,
  inspectMaskSourceStats,
  isArchivedToolStubText,
  planObservationMask,
  resolveNodeEffectiveScale,
  resolveStage1Watermarks,
} from './observation-mask.js';

export { resolveStage1Watermarks };

const RECALL_TOOL_NAMES = new Set(['history_list', 'history_search', 'history_read']);

export const DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOLS = 4;
export const DEFAULT_MICROCOMPACT_THRESHOLD_CHARS = 2000;
export const DEFAULT_MICROCOMPACT_HEAD_CHARS = 200;
export const DEFAULT_MICROCOMPACT_TAIL_CHARS = 200;
export const DEFAULT_MICROCOMPACT_REPEATED_READ_MIN_CHARS = 2000;

const READ_ONLY_QUERY_TOOL_NAMES = new Set([
  'grep',
  'rg',
  'find',
  'glob',
  'ls',
  'list_dir',
  'find_by_name',
  'grep_search',
  'search_files',
]);

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'run_command',
  'exec',
  'terminal',
  'powershell',
  'cmd',
  'sh',
]);

const READ_ONLY_SHELL_CMD_RE =
  /^(?:git\s+(?:status|diff|log|branch|show)(?:\s|$)|(?:ls|dir|pwd|rg|grep|wc|tree|cat|head|tail|find)(?:\s|$))/i;
const SHELL_UNSAFE_META_RE = /&&|\|\||[;|><`\r\n]|\$\(/;
const FIND_MUTATING_FLAG_RE = /\s-(?:exec|execdir|ok|okdir|delete)\b/i;

function canonicalizeJsonValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeJsonValue(item));
  const out = {};
  for (const k of Object.keys(value).sort()) {
    if (value[k] !== undefined) out[k] = canonicalizeJsonValue(value[k]);
  }
  return out;
}

function parseCallArguments(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

function readOnlyCommandSignature(toolName, rawArgs) {
  const normTool = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';
  if (!normTool) return null;
  const parsedArgs = parseCallArguments(rawArgs);
  if (!parsedArgs) return null;

  if (READ_ONLY_QUERY_TOOL_NAMES.has(normTool)) {
    return {
      key: `tool:${normTool}:${JSON.stringify(canonicalizeJsonValue(parsedArgs))}`,
      label: normTool,
    };
  }

  if (SHELL_TOOL_NAMES.has(normTool)) {
    const rawCmd =
      parsedArgs.command ?? parsedArgs.CommandLine ?? parsedArgs.cmd ?? parsedArgs.script;
    if (typeof rawCmd !== 'string') return null;
    const trimmed = rawCmd.trim();
    if (!trimmed || SHELL_UNSAFE_META_RE.test(trimmed)) return null;
    const collapsed = trimmed.replace(/\s+/g, ' ');
    if (!READ_ONLY_SHELL_CMD_RE.test(collapsed)) return null;
    if (/^find(?:\s|$)/i.test(collapsed) && FIND_MUTATING_FLAG_RE.test(collapsed)) return null;
    const rawCwd =
      parsedArgs.cwd ??
      parsedArgs.Cwd ??
      parsedArgs.workdir ??
      parsedArgs.workingDirectory ??
      parsedArgs.working_directory ??
      parsedArgs.dir;
    const normCwd =
      typeof rawCwd === 'string'
        ? rawCwd.trim().replace(/\\/g, '/').replace(/\/+$/, '')
        : '';
    const rawShell = parsedArgs.shell ?? parsedArgs.Shell;
    const normShell = typeof rawShell === 'string' ? rawShell.trim().toLowerCase() : '';
    const shellScope = normShell ? `${normShell}@${normCwd}` : normCwd;
    const SHELL_IGNORED_META_KEYS = new Set([
      'command',
      'CommandLine',
      'cmd',
      'script',
      'cwd',
      'Cwd',
      'workdir',
      'workingDirectory',
      'working_directory',
      'dir',
      'shell',
      'Shell',
      'timeout',
      'timeoutMs',
      'WaitMsBeforeAsync',
      'toolSummary',
      'description',
    ]);
    const extraShellArgs = {};
    let hasExtraShellArgs = false;
    for (const k of Object.keys(parsedArgs)) {
      if (!SHELL_IGNORED_META_KEYS.has(k) && parsedArgs[k] !== undefined) {
        extraShellArgs[k] = parsedArgs[k];
        hasExtraShellArgs = true;
      }
    }
    const extraSuffix = hasExtraShellArgs ? `\0${JSON.stringify(canonicalizeJsonValue(extraShellArgs))}` : '';
    const label = collapsed.length > 60 ? `${collapsed.slice(0, 57)}...` : collapsed;
    return {
      key: `shell:${shellScope}\0${trimmed}${extraSuffix}`,
      label,
    };
  }

  return null;
}

function deduplicateReadOnlyCommands(session, nodes, minChars) {
  const superseded = new Map();
  if (!session || typeof session.eventAt !== 'function' || !Array.isArray(nodes) || nodes.length < 2) {
    return superseded;
  }

  const indexedCalls = new Map();
  const bySignature = new Map();

  for (const seq of nodes) {
    const event = session.eventAt(seq);
    if (!event || typeof event !== 'object') continue;

    if (event.type === 'tool/call' && event.data?.callId) {
      indexedCalls.set(event.data.callId, {
        name: event.data.name ?? event.data.toolName,
        arguments: event.data.arguments ?? event.data.args ?? event.data.input,
      });
      continue;
    }

    const message =
      typeof session.deriveEventMessage === 'function'
        ? session.deriveEventMessage(event)
        : event.data?.message ?? event.data;

    if (event.type === 'assistant/message' && Array.isArray(message?.content)) {
      for (const block of message.content) {
        if (block?.type === 'tool-call') {
          const cid = block.id ?? block.callId;
          if (cid) {
            indexedCalls.set(cid, {
              name: block.name ?? block.toolName,
              arguments: block.arguments ?? block.args ?? block.input,
            });
          }
        }
      }
      continue;
    }

    if (event.type !== 'tool/result' || !message || message.isError === true) continue;
    const text = blocksToText(message.content ?? '');
    if (text.length < minChars) continue;
    if (isArchivedToolStubText(text)) continue;

    const category = classifyPersistedOutputCategory(text, { isError: message.isError === true });
    if (category.hasFailureDiagnostics || (category.nonZeroExitCode !== null && category.nonZeroExitCode !== 0)) {
      continue;
    }

    const callId = message.toolCallId ?? message.source?.callId;
    let call = callId ? indexedCalls.get(callId) : null;
    if (!call && Array.isArray(event.sourceEventSeqs)) {
      for (let i = event.sourceEventSeqs.length - 1; i >= 0; i -= 1) {
        const src = session.eventAt(event.sourceEventSeqs[i]);
        if (src?.type === 'tool/call') {
          call = { name: src.data?.name ?? src.data?.toolName, arguments: src.data?.arguments ?? src.data?.args };
          break;
        }
      }
    }
    if (!call && typeof message.toolName === 'string') {
      call = { name: message.toolName, arguments: message.toolArguments ?? message.arguments };
    }
    if (!call) continue;

    const sig = readOnlyCommandSignature(call.name, call.arguments);
    if (!sig) continue;

    let list = bySignature.get(sig.key);
    if (!list) {
      list = [];
      bySignature.set(sig.key, list);
    }
    list.push({ seq, label: sig.label });
  }

  for (const list of bySignature.values()) {
    if (list.length < 2) continue;
    const latest = list[list.length - 1];
    for (let i = 0; i < list.length - 1; i += 1) {
      superseded.set(list[i].seq, {
        seq: list[i].seq,
        label: list[i].label,
        supersededBy: latest.seq,
      });
    }
  }
  return superseded;
}

function computeSavedTokens(measurement, seq, prevContent, nextContent) {
  const deltaTokens = Math.max(
    0,
    approxTokens(blocksToText(prevContent)) - approxTokens(blocksToText(nextContent)),
  );
  const scaledDelta = Math.round(deltaTokens * resolveNodeEffectiveScale(measurement, seq));
  const pricedNodeTokens = measurement?.pricedBySeq?.get?.(seq);
  return typeof pricedNodeTokens === 'number' && Number.isFinite(pricedNodeTokens)
    ? Math.min(pricedNodeTokens, scaledDelta)
    : scaledDelta;
}

/**
 * Plan 0-LLM expired-TTL microcompaction across live surface `tool/result` nodes.
 * Protects the newest `keepRecentTools` successful tool outputs and never touches
 * user, assistant, system, or error tool messages.
 */
export function planMicrocompact(session, measurement, options = {}) {
  if (!session || typeof session.eventAt !== 'function') return null;

  const compactionId = options?.compactionId;
  if (typeof compactionId !== 'string' || compactionId.length === 0) return null;
  if (options?.previewOnly !== true && inspectCompactionEntryState(session).openTurn === null) return null;

  const nodes = session.surface?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) return null;

  const onlySeqs = options.onlySeqs instanceof Set && options.onlySeqs.size > 0 ? options.onlySeqs : null;
  const skipSeqs = options.skipSeqs instanceof Set && options.skipSeqs.size > 0 ? options.skipSeqs : null;
  const keepRecentTools =
    onlySeqs
      ? 0
      : Number.isFinite(options.keepRecentTools) && options.keepRecentTools >= 0
        ? Math.floor(options.keepRecentTools)
        : DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOLS;
  const thresholdChars =
    Number.isFinite(options.thresholdChars) && options.thresholdChars > 0
      ? options.thresholdChars
      : DEFAULT_MICROCOMPACT_THRESHOLD_CHARS;
  const headChars =
    Number.isFinite(options.headChars) && options.headChars >= 0
      ? options.headChars
      : DEFAULT_MICROCOMPACT_HEAD_CHARS;
  const tailChars =
    Number.isFinite(options.tailChars) && options.tailChars >= 0
      ? options.tailChars
      : DEFAULT_MICROCOMPACT_TAIL_CHARS;
  const repeatedReadMinChars =
    Number.isFinite(options.repeatedReadMinChars) && options.repeatedReadMinChars >= 0
      ? options.repeatedReadMinChars
      : DEFAULT_MICROCOMPACT_REPEATED_READ_MIN_CHARS;
  const maxBatchRefs =
    Number.isSafeInteger(options.maxBatchRefs) && options.maxBatchRefs > 0
      ? Math.min(options.maxBatchRefs, MAX_MASK_STAGE_REFS)
      : MAX_MASK_STAGE_REFS;

  // Protect the newest K successful tool/result outputs on the live surface.
  const hotToolSeqs = new Set();
  if (keepRecentTools > 0) {
    for (let i = nodes.length - 1; i >= 0 && hotToolSeqs.size < keepRecentTools; i -= 1) {
      const seq = nodes[i];
      const event = session.eventAt(seq);
      if (!event || event.type !== 'tool/result') continue;
      const message = event.data?.message;
      if (!message || message.isError === true) continue;
      hotToolSeqs.add(seq);
    }
  }

  const liveSet = new Set(nodes);
  const surfaceIndexBySeq = new Map(nodes.map((seq, idx) => [seq, idx]));
  const candidates = [];
  const passASeqs = new Set();

  // Pass A: Deduplicate older same-path file reads across all nodes (so a read in
  // the protected hot tail can supersede an older duplicate read).
  const supersededReads = onlySeqs ? new Map() : deduplicateRepeatedFileReads(session, nodes, { minChars: repeatedReadMinChars });
  for (const [seq, info] of supersededReads) {
    if (hotToolSeqs.has(seq) || !liveSet.has(seq) || (skipSeqs && skipSeqs.has(seq))) continue;
    const event = session.eventAt(seq);
    if (!event || event.type !== 'tool/result') continue;
    const message = event.data?.message;
    if (!message || message.isError === true || !Array.isArray(message.content)) continue;

    const textBlocks = message.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string');
    if (textBlocks.length === 0) continue;
    if (textBlocks.some((b) => isArchivedToolStubText(b.text)) || isArchivedToolStubText(blocksToText(message.content))) {
      continue;
    }

    const stats = inspectMaskSourceStats(session, seq, maxBatchRefs);
    if (!Number.isFinite(stats.refs) || !Number.isFinite(stats.depth) || stats.depth >= MAX_MASK_SOURCE_DEPTH) {
      continue;
    }
    const targetRefs = stats.refs + 1;
    if (targetRefs > maxBatchRefs) continue;

    const nonText = message.content.filter((b) => !(b && b.type === 'text' && typeof b.text === 'string'));
    const stubText =
      `[Earlier read of ${info.path} at seq ${seq} superseded by seq ${info.supersededBy}; ` +
      `archived at ${compactionId} seq=${seq}. Call history_read({ compactionId: ${JSON.stringify(compactionId)}, seq: ${seq} }) if exact output is needed.]`;
    const nextContent = [{ type: 'text', text: stubText }, ...nonText];

    const savedTokens = computeSavedTokens(measurement, seq, message.content, nextContent);
    if (savedTokens <= 0) continue;

    passASeqs.add(seq);
    candidates.push({ seq, nextContent, savedTokens, targetRefs, kind: 'repeated-read' });
  }

  // Pass A.2: Deduplicate identical successful idempotent read-only query commands
  // (e.g., identical git status/diff, ls, rg, grep outside the hot tail).
  const supersededCommands = onlySeqs ? new Map() : deduplicateReadOnlyCommands(session, nodes, repeatedReadMinChars);
  for (const [seq, info] of supersededCommands) {
    if (passASeqs.has(seq) || hotToolSeqs.has(seq) || !liveSet.has(seq) || (skipSeqs && skipSeqs.has(seq))) continue;
    const event = session.eventAt(seq);
    if (!event || event.type !== 'tool/result') continue;
    const message = event.data?.message;
    if (!message || message.isError === true || !Array.isArray(message.content)) continue;

    const textBlocks = message.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string');
    if (textBlocks.length === 0) continue;
    if (textBlocks.some((b) => isArchivedToolStubText(b.text)) || isArchivedToolStubText(blocksToText(message.content))) {
      continue;
    }

    const stats = inspectMaskSourceStats(session, seq, maxBatchRefs);
    if (!Number.isFinite(stats.refs) || !Number.isFinite(stats.depth) || stats.depth >= MAX_MASK_SOURCE_DEPTH) {
      continue;
    }
    const targetRefs = stats.refs + 1;
    if (targetRefs > maxBatchRefs) continue;

    const nonText = message.content.filter((b) => !(b && b.type === 'text' && typeof b.text === 'string'));
    const stubText =
      `[Earlier read-only command (${info.label}) at seq ${seq} superseded by seq ${info.supersededBy}; ` +
      `archived at ${compactionId} seq=${seq}. Call history_read({ compactionId: ${JSON.stringify(compactionId)}, seq: ${seq} }) if exact output is needed.]`;
    const nextContent = [{ type: 'text', text: stubText }, ...nonText];

    const savedTokens = computeSavedTokens(measurement, seq, message.content, nextContent);
    if (savedTokens <= 0) continue;

    passASeqs.add(seq);
    candidates.push({ seq, nextContent, savedTokens, targetRefs, kind: 'repeated-read' });
  }

  // Pass B: Mask remaining older oversized successful tool outputs outside hotToolSeqs.
  for (const seq of nodes) {
    if (onlySeqs && !onlySeqs.has(seq)) continue;
    if (skipSeqs && skipSeqs.has(seq)) continue;
    if (hotToolSeqs.has(seq) || passASeqs.has(seq)) continue;
    const event = session.eventAt(seq);
    if (!event || event.type !== 'tool/result') continue;
    const message = event.data?.message;
    if (!message || message.isError === true || !Array.isArray(message.content)) continue;

    const stats = inspectMaskSourceStats(session, seq, maxBatchRefs);
    if (!Number.isFinite(stats.refs) || !Number.isFinite(stats.depth) || stats.depth >= MAX_MASK_SOURCE_DEPTH) {
      continue;
    }
    const targetRefs = stats.refs + 1;
    if (targetRefs > maxBatchRefs) continue;

    const { toolName, target } = extractToolLocator(session, seq, event);
    const blockOffsets = computeBlockLineOffsets(message.content);
    let changed = false;
    const nextContent = message.content.map((block, idx) => {
      if (!block || block.type !== 'text' || typeof block.text !== 'string') return block;
      if (isArchivedToolStubText(block.text)) return block;
      const masked = formatMaskedToolText(block.text, {
        compactionId,
        seq,
        toolName,
        target,
        thresholdChars,
        headChars,
        tailChars,
        lineOffset: blockOffsets[idx] ?? 0,
      });
      if (masked === null) return block;
      changed = true;
      return { ...block, text: masked };
    });
    if (!changed) continue;

    const savedTokens = computeSavedTokens(measurement, seq, message.content, nextContent);
    if (savedTokens <= 0) continue;

    candidates.push({ seq, nextContent, savedTokens, targetRefs, kind: 'masked-tool' });
  }

  candidates.sort((a, b) => (surfaceIndexBySeq.get(a.seq) ?? a.seq) - (surfaceIndexBySeq.get(b.seq) ?? b.seq));

  const targets = [];
  const candidateSavedBySeq = new Map();
  let batchRefs = 0;
  let hasMore = false;
  let totalTokensSaved = 0;
  let totalCandidateTokensSaved = 0;
  let repeatedReadCount = 0;
  let maskedToolCount = 0;

  for (const candidate of candidates) {
    totalCandidateTokensSaved += candidate.savedTokens;
    candidateSavedBySeq.set(candidate.seq, candidate.savedTokens);
    if (batchRefs + candidate.targetRefs > maxBatchRefs) {
      hasMore = true;
      continue;
    }
    targets.push({
      seq: candidate.seq,
      nextContent: candidate.nextContent,
      savedTokens: candidate.savedTokens,
    });
    batchRefs += candidate.targetRefs;
    totalTokensSaved += candidate.savedTokens;
    if (candidate.kind === 'repeated-read') repeatedReadCount += 1;
    else maskedToolCount += 1;
  }

  if (targets.length === 0 || totalTokensSaved <= 0) return null;
  return {
    compactionId,
    targets,
    totalTokensSaved,
    totalCandidateTokensSaved,
    candidateSavedBySeq,
    batchRefs,
    hasMore,
    repeatedReadCount,
    maskedToolCount,
    precision: measurement?.precision ?? 'heuristic',
  };
}

/**
 * Resolve hot-tail protection size for Stage-1 pressure microcompaction
 * (smoothly shrinks to at most the newest 2 successful tool outputs).
 */
export function resolvePressureMicrocompactKeepRecentTools(policy) {
  const configured =
    Number.isFinite(policy?.microcompactKeepRecentTools) && policy.microcompactKeepRecentTools >= 0
      ? Math.floor(policy.microcompactKeepRecentTools)
      : DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOLS;
  return Math.min(configured, 2);
}

function collectOpenTurnRecallSeqs(session) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0 || typeof session?.eventAt !== 'function') return [];
  const entryState = inspectCompactionEntryState(session);
  if (entryState.openTurn === null) return [];
  const out = [];
  for (const seq of nodes) {
    if (!isEventInOpenTurn(session, seq, entryState)) continue;
    const event = session.eventAt(seq);
    if (!event || event.type !== 'tool/result') continue;
    const message = event.data?.message;
    if (!message || message.isError === true || !Array.isArray(message.content)) continue;
    const { toolName } = extractToolLocator(session, seq, event);
    if (RECALL_TOOL_NAMES.has(String(toolName ?? '').trim())) {
      out.push(seq);
    }
  }
  return out;
}

function hasSubstantialPriorHistory(session, measurement, thresholdTokens) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) return false;
  const firstIdx = systemHead(session, nodes[0]) ? 1 : 0;
  const openTurnIdx = findOpenTurnSurfaceStartIndex(session, nodes, firstIdx);
  if (openTurnIdx === null || openTurnIdx <= firstIdx) return false;
  const priorMessages = openTurnIdx - firstIdx;
  if (priorMessages < 2) return false;
  const tokensBySeq = new Map();
  if (measurement?.pricedBySeq instanceof Map) {
    for (const [seq, tokens] of measurement.pricedBySeq) {
      if (Number.isFinite(seq) && Number.isFinite(tokens) && tokens >= 0) {
        tokensBySeq.set(seq, tokens);
      }
    }
  }
  if (Array.isArray(measurement?.nodes)) {
    for (const node of measurement.nodes) {
      if (node && typeof node === 'object' && Number.isFinite(node.seq) && Number.isFinite(node.tokens)) {
        tokensBySeq.set(node.seq, node.tokens);
      }
    }
  }
  if (Array.isArray(measurement?.pricedNodes)) {
    for (const node of measurement.pricedNodes) {
      if (node && Number.isFinite(node.seq) && Number.isFinite(node.tokens)) {
        tokensBySeq.set(node.seq, node.tokens);
      }
    }
  }
  let priorTokens = 0;
  for (let i = firstIdx; i < openTurnIdx; i += 1) {
    const seq = nodes[i];
    const measured = tokensBySeq.get(seq);
    if (measured !== undefined) {
      priorTokens += measured;
    } else if (typeof session?.eventAt === 'function' && typeof session?.deriveEventMessage === 'function') {
      const msg = session.deriveEventMessage(session.eventAt(seq));
      priorTokens += approxTokens(blocksToText(msg?.content));
    }
  }
  const minPriorTokens =
    Number.isFinite(thresholdTokens) && thresholdTokens > 0
      ? Math.max(500, Math.floor(thresholdTokens * 0.2))
      : 500;
  return priorTokens >= minPriorTokens;
}

/**
 * Shared Stage-1 preview & planning helper consumed identically by foreground pressure
 * sweep, manual pre-masking, and background session-memory skip gating.
 */
export function estimateStage1Sweep({
  session,
  measurement,
  retainTokens,
  policy,
  spec = null,
  mode = 'pressure',
  compactionId = 'preview-stage1-check',
  previewOnly = false,
  maxBatchRefs,
} = {}) {
  const watermarks = spec ? resolveStage1Watermarks(spec) : null;
  if (!session || !measurement || !policy || policy.archiveEnabled === false) {
    return {
      microPlan: null,
      maskPlan: null,
      estimatedTotalSaved: 0,
      candidateSeqCount: 0,
      watermarks,
      hardWallTokens: Infinity,
      sufficient: false,
      shouldEnter: false,
      hasCandidates: false,
    };
  }

  const refOpt = Number.isSafeInteger(maxBatchRefs) && maxBatchRefs > 0 ? { maxBatchRefs } : {};
  const openTurnRecallSeqs = collectOpenTurnRecallSeqs(session);
  const pass1Skip = openTurnRecallSeqs.length > 0 ? { skipSeqs: new Set(openTurnRecallSeqs) } : {};
  const runSweep = (filterOpt) => {
    const mPlan =
      mode === 'pressure' && policy.microcompactEnabled !== false
        ? planMicrocompact(session, measurement, {
            compactionId,
            keepRecentTools: resolvePressureMicrocompactKeepRecentTools(policy),
            thresholdChars: policy.microcompactThresholdChars,
            headChars: policy.microcompactHeadChars,
            tailChars: policy.microcompactTailChars,
            repeatedReadMinChars: policy.microcompactRepeatedReadMinChars,
            previewOnly,
            ...refOpt,
            ...filterOpt,
          })
        : null;
    const oPlan =
      policy.observationMaskingEnabled !== false
        ? planObservationMask(session, measurement, retainTokens, {
            compactionId,
            thresholdChars: policy.observationMaskThresholdChars,
            headChars: policy.observationMaskHeadChars,
            tailChars: policy.observationMaskTailChars,
            ...refOpt,
            ...filterOpt,
          })
        : null;
    return { microPlan: mPlan, maskPlan: oPlan };
  };

  let { microPlan, maskPlan } = runSweep(pass1Skip);

  const totalTokens = measurement?.totalTokens ?? 0;
  const messageBudgetTokens =
    watermarks && Number.isFinite(watermarks.messageBudgetTokens)
      ? watermarks.messageBudgetTokens
      : Infinity;
  const thresholdTokens =
    watermarks && Number.isFinite(watermarks.thresholdTokens) && watermarks.thresholdTokens > 0
      ? watermarks.thresholdTokens
      : 0;
  let hardWallTokens = Number.isFinite(messageBudgetTokens)
    ? Math.floor(messageBudgetTokens * 0.92)
    : Infinity;
  if (Number.isFinite(messageBudgetTokens) && thresholdTokens > 0 && hardWallTokens <= thresholdTokens) {
    hardWallTokens =
      messageBudgetTokens > thresholdTokens
        ? Math.min(
            messageBudgetTokens,
            thresholdTokens + Math.ceil((messageBudgetTokens - thresholdTokens) * 0.5),
          )
        : messageBudgetTokens;
  }

  let usedPass2OpenTurnRecall = false;
  const priorHistoryAvailable =
    openTurnRecallSeqs.length > 0 && hasSubstantialPriorHistory(session, measurement, thresholdTokens);

  if (!microPlan && !maskPlan && openTurnRecallSeqs.length > 0 && totalTokens >= hardWallTokens) {
    const pass2Sets = [];
    if (openTurnRecallSeqs.length > 1) {
      pass2Sets.push(new Set(openTurnRecallSeqs.slice(0, -1)));
      if (!priorHistoryAvailable) {
        pass2Sets.push(new Set(openTurnRecallSeqs));
      }
    } else if (!priorHistoryAvailable) {
      pass2Sets.push(new Set(openTurnRecallSeqs));
    }
    for (const candidateSet of pass2Sets) {
      const next = runSweep({ onlySeqs: candidateSet });
      if (next.microPlan || next.maskPlan) {
        microPlan = next.microPlan;
        maskPlan = next.maskPlan;
        usedPass2OpenTurnRecall = true;
        break;
      }
    }
  }

  const savedBySeq = new Map();
  for (const plan of [microPlan, maskPlan]) {
    if (!plan) continue;
    if (plan.candidateSavedBySeq instanceof Map) {
      for (const [seq, saved] of plan.candidateSavedBySeq) {
        if (saved > (savedBySeq.get(seq) ?? 0)) savedBySeq.set(seq, saved);
      }
    } else if (Array.isArray(plan.targets)) {
      for (const t of plan.targets) {
        const saved = t?.savedTokens ?? 0;
        if (saved > (savedBySeq.get(t.seq) ?? 0)) savedBySeq.set(t.seq, saved);
      }
    }
  }
  let estimatedTotalSaved = 0;
  for (const saved of savedBySeq.values()) estimatedTotalSaved += saved;

  const sufficient = Boolean(
    watermarks &&
      estimatedTotalSaved > 0 &&
      totalTokens - estimatedTotalSaved <= watermarks.exitCeiling &&
      totalTokens - estimatedTotalSaved < watermarks.messageBudgetTokens,
  );
  const shouldEnter = Boolean(
    watermarks &&
      estimatedTotalSaved > 0 &&
      (sufficient ||
        (totalTokens >= hardWallTokens &&
          !(usedPass2OpenTurnRecall && priorHistoryAvailable && totalTokens < messageBudgetTokens))),
  );

  return {
    microPlan,
    maskPlan,
    estimatedTotalSaved,
    candidateSeqCount: savedBySeq.size,
    watermarks,
    hardWallTokens,
    sufficient,
    shouldEnter,
    hasCandidates: Boolean(microPlan || maskPlan),
  };
}

/**
 * Archive targeted tool outputs and commit microcompact surface replacements.
 */
export async function commitMicrocompact({ session, plan, archive, log, flushSession, signal } = {}) {
  const committed = await commitObservationMask({ session, plan, archive, log, flushSession, signal });
  if (!committed) return null;
  return {
    ...committed,
    repeatedReadCount: plan.repeatedReadCount ?? 0,
    maskedToolCount: plan.maskedToolCount ?? 0,
  };
}
