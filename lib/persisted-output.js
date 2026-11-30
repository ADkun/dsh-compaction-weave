// Tail-only zero-prefix-cache-invalidation spill for oversized newly landed
// tool/result nodes. Only tool/result events strictly after the latest turn/step
// boundary can be spilled; historical nodes prior to the boundary stay untouched.

import { Buffer } from 'node:buffer';
import { extname } from 'node:path';
import { approxTokens, blocksToText } from './meter.js';
import { inspectCompactionEntryState } from './region.js';
import { traceStagePoint } from './stage-trace.js';
import { computeBlockLineOffsets } from './tool-preview.js';
import {
  MAX_MASK_SOURCE_DEPTH,
  MAX_MASK_STAGE_REFS,
  PERSISTED_OUTPUT_MARKER,
  commitObservationMask,
  extractToolLocator,
  formatMaskedToolText,
  inspectMaskSourceStats,
  isArchivedToolStubText,
} from './observation-mask.js';

export const DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS = 32768;
export const PERSISTED_OUTPUT_CATEGORY_CANDIDATE_CHARS = 24576;
export const DEFAULT_PERSISTED_OUTPUT_HEAD_CHARS = 1200;
export const DEFAULT_PERSISTED_OUTPUT_TAIL_CHARS = 1200;

export const DEFAULT_PERSISTED_OUTPUT_CATEGORY_THRESHOLDS = Object.freeze({
  'error-or-failure': DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS,
  code: DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS,
  unknown: DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS,
  'test-pass-flood': DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS,
  'build-log': DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS,
  'search-list': DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS,
});

const READ_CODE_TOOL_NAMES = new Set(['read_file', 'read', 'view_file', 'view', 'open_file', 'cat']);
const CODE_TARGET_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.mts', '.cts', '.jsx', '.ts', '.tsx',
  '.py', '.pyi', '.go', '.rs', '.java', '.kt', '.kts', '.scala',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx',
  '.cs', '.rb', '.php', '.swift', '.sql', '.yaml', '.yml', '.json', '.toml',
  '.css', '.scss', '.html', '.xml',
]);
const TRAILING_EXIT_CODE_RE = /(?:^|\s)(?:\[exit\s+code:\s*(-?\d+)\]|exited\s+with\s+(?:code|status)\s+(-?\d+))/i;
const BENIGN_ZERO_COUNT_RE = /(?:\b0+\s+(?:failed|errors?|failures?|warnings?)\b|\b(?:failed|errors?|failures?|warnings?)\s*[:=]\s*0+\b)/gi;
const FAILURE_DIAGNOSTIC_RE =
  /(?:\b(?:AssertionError|Traceback \(most recent call last\)|UnhandledPromiseRejection|Command failed|Segmentation fault|ENOENT|EACCES|ECONNREFUSED|panicked at|FATAL|ERRORS!)\b|\b[A-Za-z_][A-Za-z0-9_]{0,48}(?:Error|Exception):\s+\S|\berror\s+TS\d+:|\berror\[[A-Z]\d+\]:|\bnpm\s+ERR!|\bpanic:\s*\S|^\s*(?:FAIL|FAILED)\b|^---\s*FAIL:|^FAIL\t|\bnot ok\s+\d+|^\s*[✕×]\s+|\b[1-9]\d*\s+failed\b|\bfailed\s*[:=]\s*[1-9]\d*|\bFAILED\s*\()/;
const CODE_SYNTAX_LINE_RE =
  /^\s*(?:export\s+(?:async\s+)?(?:function|const|class|default|interface|type)\b|import\s+.*from\s+['"]|(?:async\s+)?function\s+\w+|class\s+\w+|const\s+\w+\s*=|let\s+\w+\s*=|def\s+\w+\s*\(|fn\s+\w+\s*\(|struct\s+\w+|interface\s+\w+)/;
const NUMBERED_CODE_LINE_RE = /^\s*\d{1,6}\s*(?::|\||→)\s+\S/;
const TEST_PASS_LINE_RE =
  /^\s*(?:PASS\b|ok\s+\d+\b|[✓✔]\s+\S|---\s*PASS:|.*\.\.\.\s*ok\s*$|.*\bPASSED\b|TAP version \d+)/;
const BUILD_LOG_LINE_RE =
  /^\s*(?:Compiling|Building|Bundling|Transforming|Rendering|Linking|Downloading|Installing|Copying|Creating|Cleaning|Generating|Added\s+\d+\s+packages|added\s+\d+\s+packages|\[\d+\/\d+\]|[✓✔]\s+built\s+in|\b(?:webpack|vite|esbuild|tsc|rollup)\b)/i;
const GREP_HIT_LINE_RE = /^([^\s:][^:\r\n]{1,220}\.[a-z0-9]{1,8}):\d+(?::\d+)?:/i;
const PATH_LIST_LINE_RE = /^(?:\.{0,2}[/\\])?[\w./\\-]+\.[a-z0-9]{1,8}$/i;

/**
 * Conservatively classify a non-archived tail tool output by content (never blindly by tool name
 * and never trusting literal `[exit code: 0]` text as proof of success).
 *
 * @param {string} text
 * @param {{ toolName?: string, target?: string, isError?: boolean }} [meta]
 * @returns {{ category: 'error-or-failure' | 'code' | 'test-pass-flood' | 'build-log' | 'search-list' | 'unknown', hasFailureDiagnostics: boolean, nonZeroExitCode: number | null, reason: string }}
 */
export function classifyPersistedOutputCategory(text, { toolName = '', target = '', isError = false } = {}) {
  if (isError === true) {
    return {
      category: 'error-or-failure',
      hasFailureDiagnostics: true,
      nonZeroExitCode: null,
      reason: 'is-error-flag',
    };
  }
  const raw = typeof text === 'string' ? text : '';
  const lines = raw.split(/\r?\n/);

  // Check trailing non-empty lines for DSH bash/pwsh `[exit code: N]` marker.
  // A non-zero exit code forces conservative 32768 even when isError is false.
  // A literal `[exit code: 0]` is NEVER treated as trusted proof of success.
  let checkedTail = 0;
  for (let i = lines.length - 1; i >= 0 && checkedTail < 5; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    checkedTail += 1;
    const match = TRAILING_EXIT_CODE_RE.exec(line);
    if (match) {
      const code = Number(match[1] ?? match[2]);
      if (Number.isInteger(code) && code !== 0) {
        return {
          category: 'error-or-failure',
          hasFailureDiagnostics: true,
          nonZeroExitCode: code,
          reason: 'nonzero-exit-code',
        };
      }
    }
  }

  let codeSyntaxLines = 0;
  let numberedCodeLines = 0;
  let testPassLines = 0;
  let buildLogLines = 0;
  let grepHitLines = 0;
  let pathListLines = 0;
  const distinctGrepFiles = new Set();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const scrubbed = line.replace(BENIGN_ZERO_COUNT_RE, ' ');
    if (FAILURE_DIAGNOSTIC_RE.test(scrubbed)) {
      return {
        category: 'error-or-failure',
        hasFailureDiagnostics: true,
        nonZeroExitCode: null,
        reason: 'failure-diagnostics',
      };
    }
    if (CODE_SYNTAX_LINE_RE.test(line)) codeSyntaxLines += 1;
    if (NUMBERED_CODE_LINE_RE.test(line)) numberedCodeLines += 1;
    if (TEST_PASS_LINE_RE.test(line)) testPassLines += 1;
    if (BUILD_LOG_LINE_RE.test(line)) buildLogLines += 1;
    const grepMatch = GREP_HIT_LINE_RE.exec(line.trim());
    if (grepMatch) {
      grepHitLines += 1;
      if (distinctGrepFiles.size < 8) distinctGrepFiles.add(grepMatch[1]);
    } else if (PATH_LIST_LINE_RE.test(line.trim())) {
      pathListLines += 1;
    }
  }

  const normalizedTool = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';
  const targetExt = typeof target === 'string' ? extname(target.trim()).toLowerCase() : '';
  if (
    READ_CODE_TOOL_NAMES.has(normalizedTool) ||
    CODE_TARGET_EXTS.has(targetExt) ||
    codeSyntaxLines >= 8 ||
    (numberedCodeLines >= 10 && distinctGrepFiles.size <= 1)
  ) {
    return {
      category: 'code',
      hasFailureDiagnostics: false,
      nonZeroExitCode: null,
      reason: 'source-code',
    };
  }

  if (testPassLines >= 8) {
    return {
      category: 'test-pass-flood',
      hasFailureDiagnostics: false,
      nonZeroExitCode: null,
      reason: 'test-pass-signature',
    };
  }
  if (buildLogLines >= 8) {
    return {
      category: 'build-log',
      hasFailureDiagnostics: false,
      nonZeroExitCode: null,
      reason: 'build-log-signature',
    };
  }
  if ((grepHitLines >= 15 && distinctGrepFiles.size >= 2) || pathListLines >= 15) {
    return {
      category: 'search-list',
      hasFailureDiagnostics: false,
      nonZeroExitCode: null,
      reason: 'search-list-signature',
    };
  }

  return {
    category: 'unknown',
    hasFailureDiagnostics: false,
    nonZeroExitCode: null,
    reason: 'unknown-format',
  };
}

const BOUNDARY_EVENT_TYPES = new Set([
  'assistant/message',
  'assistant/attempt',
  'turn/start',
  'turn/end',
  'step/start',
]);

function isAbortLike(error, signal) {
  return Boolean(
    signal?.aborted ||
      error?.code === 'ABORTED' ||
      error?.name === 'AbortError',
  );
}

/**
 * Find live surface `tool/result` seqs strictly after the latest turn/step/model
 * boundary inside an open turn, sorted in ascending `seq` order.
 */
export function findTailToolResultSeqs(session) {
  if (!session || typeof session.eventAt !== 'function') return [];
  if (inspectCompactionEntryState(session).openTurn === null) return [];

  const totalSeq = Number.isSafeInteger(session.seq) && session.seq > 0 ? session.seq : 0;
  let lastBoundarySeq = -1;
  for (let seq = totalSeq - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(seq);
    if (event && BOUNDARY_EVENT_TYPES.has(event.type)) {
      lastBoundarySeq = seq;
      break;
    }
  }

  const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : [];
  const tailSeqs = [];
  for (const seq of nodes) {
    if (!Number.isSafeInteger(seq) || seq <= lastBoundarySeq) continue;
    const event = session.eventAt(seq);
    if (event?.type === 'tool/result') {
      tailSeqs.push(seq);
    }
  }
  tailSeqs.sort((a, b) => a - b);
  return tailSeqs;
}

/**
 * Plan deterministic spilling of newly landed oversized `tool/result` tail outputs.
 * Does not mutate `session` or write to `archive`.
 */
export function planPersistedOutput(session, options = {}) {
  if (!session || typeof session.eventAt !== 'function') return null;

  const compactionId = options?.compactionId;
  if (typeof compactionId !== 'string' || compactionId.length === 0) return null;

  const tailSeqs = findTailToolResultSeqs(session);
  if (tailSeqs.length === 0) return null;

  const thresholdChars =
    Number.isFinite(options.thresholdChars) && options.thresholdChars > 0
      ? options.thresholdChars
      : DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS;
  const explicitThreshold = options?.explicitThreshold === true;
  const categoryThresholds =
    options?.categoryThresholds && typeof options.categoryThresholds === 'object'
      ? options.categoryThresholds
      : DEFAULT_PERSISTED_OUTPUT_CATEGORY_THRESHOLDS;
  const headChars =
    Number.isFinite(options.headChars) && options.headChars >= 0
      ? options.headChars
      : DEFAULT_PERSISTED_OUTPUT_HEAD_CHARS;
  const tailChars =
    Number.isFinite(options.tailChars) && options.tailChars >= 0
      ? options.tailChars
      : DEFAULT_PERSISTED_OUTPUT_TAIL_CHARS;
  const maxBatchRefs =
    Number.isSafeInteger(options.maxBatchRefs) && options.maxBatchRefs > 0
      ? Math.min(options.maxBatchRefs, MAX_MASK_STAGE_REFS)
      : MAX_MASK_STAGE_REFS;

  const targets = [];
  const entriesTelemetry = [];
  let batchRefs = 0;
  let hasMore = false;
  let totalTokensSaved = 0;

  for (const seq of tailSeqs) {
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
    let entryClassification = null;
    let entryAppliedThreshold = thresholdChars;
    let entryOriginalChars = 0;
    let entryOriginalBytes = 0;
    let entryPreviewChars = 0;
    let entryPreviewBytes = 0;

    const nextContent = message.content.map((block, idx) => {
      if (!block || block.type !== 'text' || typeof block.text !== 'string') return block;
      if (isArchivedToolStubText(block.text)) return block;
      const classification = classifyPersistedOutputCategory(block.text, {
        toolName,
        target,
        isError: message.isError === true,
      });
      const categoryCap =
        !explicitThreshold &&
        !classification.hasFailureDiagnostics &&
        classification.category !== 'code' &&
        classification.category !== 'unknown' &&
        Number.isFinite(categoryThresholds?.[classification.category]) &&
        categoryThresholds[classification.category] > 0
          ? Math.min(thresholdChars, categoryThresholds[classification.category])
          : thresholdChars;
      const masked = formatMaskedToolText(block.text, {
        compactionId,
        seq,
        toolName,
        target,
        thresholdChars: categoryCap,
        headChars,
        tailChars,
        lineOffset: blockOffsets[idx] ?? 0,
        markerPrefix: PERSISTED_OUTPUT_MARKER,
      });
      if (masked === null) return block;
      changed = true;
      entryClassification = classification;
      entryAppliedThreshold = categoryCap;
      entryOriginalChars += block.text.length;
      entryOriginalBytes += Buffer.byteLength(block.text, 'utf8');
      entryPreviewChars += masked.length;
      entryPreviewBytes += Buffer.byteLength(masked, 'utf8');
      return { ...block, text: masked };
    });
    if (!changed) continue;

    const originalEstimatedTokens = approxTokens(blocksToText(message.content));
    const previewEstimatedTokens = approxTokens(blocksToText(nextContent));
    const deltaTokens = Math.max(0, originalEstimatedTokens - previewEstimatedTokens);
    if (deltaTokens <= 0) continue;

    if (batchRefs + targetRefs > maxBatchRefs) {
      hasMore = true;
      if (batchRefs >= maxBatchRefs) break;
      continue;
    }

    targets.push({ seq, nextContent, savedTokens: deltaTokens });
    entriesTelemetry.push({
      seq,
      category: entryClassification?.category ?? 'unknown',
      classificationReason: entryClassification?.reason ?? 'unknown',
      hasFailureDiagnostics: Boolean(entryClassification?.hasFailureDiagnostics),
      appliedThresholdChars: entryAppliedThreshold,
      originalChars: entryOriginalChars,
      originalBytes: entryOriginalBytes,
      originalEstimatedTokens,
      previewChars: entryPreviewChars,
      previewBytes: entryPreviewBytes,
      previewEstimatedTokens,
      savedTokens: deltaTokens,
    });
    batchRefs += targetRefs;
    totalTokensSaved += deltaTokens;
  }

  if (targets.length === 0 || totalTokensSaved <= 0) return null;
  return {
    compactionId,
    targets,
    totalTokensSaved,
    batchRefs,
    hasMore,
    entriesTelemetry,
  };
}

/**
 * Commit a persisted-output spill plan with fail-open pre-mutation semantics:
 * pre-mutation archive errors log a warning and return `null`, whereas aborts
 * and post-mutation failures are rethrown.
 */
export async function commitPersistedOutput({ session, plan, archive, log, flushSession, signal } = {}) {
  try {
    const committed = await commitObservationMask({ session, plan, archive, log, flushSession, signal });
    if (committed && Array.isArray(plan?.entriesTelemetry) && plan.entriesTelemetry.length > 0) {
      const categories = {};
      let totalOriginalChars = 0;
      let totalOriginalBytes = 0;
      let totalOriginalTokens = 0;
      for (const entry of plan.entriesTelemetry) {
        categories[entry.category] = (categories[entry.category] ?? 0) + 1;
        totalOriginalChars += entry.originalChars;
        totalOriginalBytes += entry.originalBytes;
        totalOriginalTokens += entry.originalEstimatedTokens;
      }
      traceStagePoint('persistedOutputSpill', {
        count: plan.entriesTelemetry.length,
        totalOriginalChars,
        totalOriginalBytes,
        totalOriginalTokens,
        totalSavedTokens: plan.totalTokensSaved ?? 0,
        categories: Object.entries(categories).map(([k, v]) => `${k}:${v}`).join(','),
      });
    }
    return committed;
  } catch (error) {
    if (error?.surfaceMutated === true || isAbortLike(error, signal)) {
      throw error;
    }
    try {
      const detail = error instanceof Error ? error.message : String(error);
      log?.('warn', `persisted-output archive failed before surface mutation; keeping original output: ${detail}`);
    } catch {
      /* ignore logging failures on fail-open pre-mutation path */
    }
    return null;
  }
}
