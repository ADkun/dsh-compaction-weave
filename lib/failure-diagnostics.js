// Failure reports contain allowlisted metadata, never prompts, responses,
// credentials, arbitrary provider messages or raw stacks. They stay off the
// conversation surface and are correlated with the exact operation/command.
import {PLUGIN_VERSION} from './version.js';
import {readdirSync, readFileSync} from 'node:fs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID, createHash} from 'node:crypto';
import {mkdir, open, rename, readdir, stat, rm} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {summaryTimeoutText} from './summary-timeout.js';
import {continuationBudgetText} from './continuation-budget.js';
import {CONTENT_RETRY_CODES} from './summary-retry.js';
import {containsSecretCredential, hasSecretPrefix, redactCredentials, redactPemPrivateKeys} from './redact.js';

const scopes = new AsyncLocalStorage();
const receipts = new WeakMap();
const MAX_REPORTS = 40, MAX_ATTEMPTS = 256, MAX_BYTES = 256 * 1024;
const SUPPORTED_DSH_VERSION = JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).engines?.dsh ?? null;
const PLUGIN_ROOT_LOWER = resolve(fileURLToPath(new URL('../', import.meta.url)))
  .replace(/\\/g, '/')
  .replace(/\/+$/, '')
  .toLowerCase();
function collectPluginLibFiles(dir, prefix = '', out = new Set()) {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        collectPluginLibFiles(join(dir, entry.name), rel, out);
      } else if (/\.m?js$/i.test(entry.name)) {
        out.add(rel);
      }
    }
  } catch {
    // Best-effort recursive scan.
  }
  return out;
}
const PLUGIN_LIB_FILES = collectPluginLibFiles(fileURLToPath(new URL('./', import.meta.url)));
const settingNumbers = ['maxTokens','thresholdRatio','minimumReductionRatio','idleCompactionMinutes','idleCompactionMinTokens','idleRetainTokens','headroomTokens','retainRatio','retainTokens','minGrowthTokens','windowFallback','windowClampMin','preserveRecentMessages','preserveRecentUserTokens','compactionRetries','maxOverflowRetries','reactiveStep','proactiveMinTokens','proactiveMinGrowthTokens','summaryRetryCount','summaryRetryDelayMs','summaryTimeoutMs','summaryConcurrency','summaryInputRatio','summaryInputMaxBytes','summaryCjkTokensPerChar','cacheMaxCheckpoints','cacheMinSavingsTokens','maxSummaryChunks','archiveWarnBytes','maxVisibleAttachmentBytes','maxVisibleImages','postCompactReinjectMaxFiles','postCompactReinjectMaxBytes','postCompactReinjectMaxFileBytes','persistedOutputThresholdChars','persistedOutputHeadChars','persistedOutputTailChars','microcompactKeepRecentTools','microcompactThresholdChars','microcompactHeadChars','microcompactTailChars','microcompactRepeatedReadMinChars','sessionMemoryMinTokens','sessionMemoryUpdateIntervalTokens','sessionMemoryUpdateIntervalTurns','sessionMemoryCooldownMs','sessionMemoryMaxBytes','sessionMemoryMaxCallsPerSession','contextCollapseMinTokens','contextCollapseMaxSpanTokens','contextCollapseKeepRecentTokens','contextCollapseKeepRecentTurns','snipKeepRecentTurns','snipKeepRecentTokens','snipMinSavingsTokens','snipMaxSpansPerRescue','continuationMemoryBytes','continuationMaxBytes','continuationMaxExtraCalls','observationMaskThresholdChars','observationMaskHeadChars','observationMaskTailChars','auditCoverageThreshold','failureThreshold'];
const settingBooleans = ['auto','cachePreservePrefix','continuationEnabled','archiveEnabled','observationMaskingEnabled','postCompactReinjectEnabled','diskLivenessCheck','persistedOutputEnabled','microcompactEnabled','idleFullSummaryEnabled','sessionMemoryEnabled','contextCollapseEnabled','snipEnabled','auditEnabled','auditBlockOnLoss','auditProvenanceBlock','proactiveEnabled','strictHostFingerprints','debug'];
const numericKeys = ['elapsedMs','firstChunkMs','lastChunkMs','firstTextMs','lastTextMs','firstProgressMs','lastProgressMs','idleMs','textIdleMs','maxProgressGapMs','chunks','textChars','reasoningChars','reasoningTokens','attemptedMaxTokens','acceptedPages','totalPages','requests','requestsThisAttempt','acceptedPagesThisAttempt','unknownUsage','resumedPages'];
const safeCode = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(value) ? value : 'UNKNOWN';
const SAFE_REASONING_EFFORTS = new Set(['auto', 'low', 'none', 'minimal', 'medium', 'high', 'xhigh', 'max', 'inherit']);
const safeReasoningEffort = (value) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return SAFE_REASONING_EFFORTS.has(trimmed) ? trimmed : null;
};
const SAFE_CORDIS_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$.-]{0,48}$/;
const SAFE_SHORT_QUOTED_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$.-]{0,31}$/;

export function classifyRuntimeError(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  if (!message) return null;
  let m;
  if ((m = /cannot\s+get\s+property\s+["']([A-Za-z_$][A-Za-z0-9_$.-]{0,48})["']\s+without\s+inject/i.exec(message))) {
    return { code: 'CORDIS_CONTEXT_ERROR', subReason: `cordis_missing_inject:${m[1]}` };
  }
  if ((m = /cannot\s+set\s+property\s+["']([A-Za-z_$][A-Za-z0-9_$.-]{0,48})["']\s+without\s+provide/i.exec(message))) {
    return { code: 'CORDIS_CONTEXT_ERROR', subReason: `cordis_missing_provide:${m[1]}` };
  }
  if ((m = /cannot\s+get\s+required\s+service\s+["']([A-Za-z_$][A-Za-z0-9_$.-]{0,48})["']\s+in\s+inactive\s+context/i.exec(message))) {
    return { code: 'CORDIS_CONTEXT_ERROR', subReason: `cordis_inactive_service:${m[1]}` };
  }
  if (/cannot\s+create\s+effect\s+on\s+inactive\s+context/i.test(message)) {
    return { code: 'CORDIS_CONTEXT_ERROR', subReason: 'cordis_inactive_effect' };
  }
  return null;
}

function extractPluginStackFrame(stack) {
  if (typeof stack !== 'string' || !stack) return null;
  const lines = stack.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    const rawLine = lines[i].trim();
    if (!rawLine) continue;
    const m =
      /\(([^()]+):(\d{1,6}):(\d{1,6})\)\s*$/.exec(rawLine) ??
      /^\s*at\s+(?:async\s+)?([^\s()]+):(\d{1,6}):(\d{1,6})\s*$/.exec(rawLine);
    if (!m) continue;
    let filePart = m[1];
    const lineNo = m[2];
    const colNo = m[3];
    if (/^file:\/\//i.test(filePart)) {
      try {
        filePart = fileURLToPath(filePart);
      } catch {
        filePart = filePart.replace(/^file:\/\/\/?/i, '');
      }
    }
    const normalized = filePart.replace(/\\/g, '/');
    const lower = normalized.toLowerCase();
    let rel = null;
    if (lower.startsWith(`${PLUGIN_ROOT_LOWER}/lib/`)) {
      rel = normalized.slice(PLUGIN_ROOT_LOWER.length + 1);
    } else {
      const pkgMatch = /(?:^|\/)dsh-compaction-weave\/(lib\/[A-Za-z0-9._-]{1,64}(?:\/[A-Za-z0-9._-]{1,64})?\.m?js)$/i.exec(normalized);
      if (pkgMatch) {
        rel = pkgMatch[1];
      } else if (!lower.includes('/node_modules/')) {
        const fallbackMatch = /(?:^|\/)(lib\/([A-Za-z0-9._-]{1,64}(?:\/[A-Za-z0-9._-]{1,64})?\.m?js))$/i.exec(normalized);
        if (fallbackMatch && PLUGIN_LIB_FILES.has(fallbackMatch[2])) {
          rel = fallbackMatch[1];
        }
      }
    }
    if (!rel || rel.includes('..')) continue;
    const candidate = `${rel}:${lineNo}:${colNo}`;
    if (/^lib\/[A-Za-z0-9._/-]{1,80}:\d{1,6}:\d{1,6}$/.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

function sanitizeUnknownDetail(rawMessage) {
  if (typeof rawMessage !== 'string' || !rawMessage) return null;
  const pemRedacted = redactPemPrivateKeys(rawMessage, '[redacted-private-key]');
  let line = '';
  for (const part of pemRedacted.split(/\r?\n/)) {
    const cleaned = part.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
    if (cleaned) {
      line = cleaned;
      break;
    }
  }
  if (!line) return null;

  for (let pass = 0; pass < 3; pass += 1) {
    line = line.replace(/\{[^{}]{0,400}\}/g, '[json]');
  }
  line = line.replace(/\{(?=[^}]*[:"]).*$/g, '[json]');
  line = line.replace(/\[(?!redacted-private-key\])[^\[\]]{16,}\]/g, '[array]');
  line = line.replace(/\[[^\[\]]*(?:\[json\]|["'])[^\[\]]*\]/g, '[array]');

  line = line.replace(/\b(?:https?|wss?|file):\/\/[^\s"'`<>()[\]{}]+/gi, '[url]');
  line = redactCredentials(line, {
    pemReplacement: '[redacted-private-key]',
    tokenReplacement: '[redacted]',
    bearerReplacement: 'Bearer [redacted]',
  });
  line = line.replace(
    /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd|token|authorization|cookie)\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/gi,
    '[redacted]',
  );
  line = line.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted]');
  line = line.replace(/\b[a-f0-9]{24,}\b/gi, '[redacted]');
  line = line.replace(/\b(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{24,}\b/g, '[redacted]');

  line = line.replace(/(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+[\\/])[^\s"'`<>|*?()[\]{}]+/g, '[path]');
  line = line.replace(/(?:~\/|\/(?:Users|home|var|tmp|opt|etc|mnt|srv|root|private|Volumes)\/)[A-Za-z0-9._/@+%-]+/g, '[path]');
  line = line.replace(/(?<![A-Za-z0-9.:/])\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+/g, '[path]');

  const formatQuoted = (openQ, closeQ, inner) => {
    const trimmed = inner.trim();
    if (SAFE_SHORT_QUOTED_IDENT_RE.test(trimmed) && !hasSecretPrefix(trimmed) && !containsSecretCredential(trimmed)) {
      return `${openQ}${trimmed}${closeQ}`;
    }
    return `${openQ}[redacted]${closeQ}`;
  };
  line = line.replace(/"([^"]*)"/g, (_, inner) => formatQuoted('"', '"', inner));
  line = line.replace(/(?<![A-Za-z])'([^']*)'/g, (_, inner) => formatQuoted("'", "'", inner));
  line = line.replace(/`([^`]*)`/g, (_, inner) => formatQuoted('`', '`', inner));
  line = line.replace(/「([^」]*)」/g, (_, inner) => formatQuoted('"', '"', inner));
  line = line.replace(/『([^』]*)』/g, (_, inner) => formatQuoted('"', '"', inner));
  line = line.replace(/“([^”]*)”/g, (_, inner) => formatQuoted('"', '"', inner));
  line = line.replace(/‘([^’]*)’/g, (_, inner) => formatQuoted("'", "'", inner));
  line = line.replace(/(["'`「『“‘])([^"'`」』”’]{0,500})$/, (_, q, inner) => {
    const open = q === '「' || q === '『' || q === '“' ? '"' : q === '‘' ? "'" : q;
    const trimmed = inner.trim();
    if (SAFE_SHORT_QUOTED_IDENT_RE.test(trimmed) && !hasSecretPrefix(trimmed) && !containsSecretCredential(trimmed)) {
      return `${open}${trimmed}${open}`;
    }
    return `${open}[redacted]${open}`;
  });

  line = line.replace(/[^\x20-\x7E]+/g, '[redacted]');
  line = line.replace(/(?:\[redacted\]\s*){2,}/g, '[redacted] ');
  line = line.replace(/\s+/g, ' ').trim();
  if (!line) return null;

  const stripped = line
    .replace(/\[(?:redacted(?:-private-key)?|json|array|url|path)\]/g, '')
    .replace(/[\s"'`.,:;!?()[\]{}<>/_-]+/g, '');
  if (!stripped) return null;

  return line.length > 120 ? `${line.slice(0, 117).trimEnd()}...` : line;
}

const SAFE_MEMORY_SOURCE_REASONS = new Set([
  'missing_event',
  'sha_mismatch',
  'fragment_mismatch',
  'source_part_mismatch',
  'non_user_source',
  'missing_text',
  'decision_replay_mismatch',
  'legacy_occurrence_ambiguous',
]);
const safeCordisSubReason = value => {
  if (typeof value !== 'string') return null;
  if (value === 'cordis_inactive_effect') return value;
  const m = /^(cordis_(?:missing_inject|missing_provide|inactive_service)):(.+)$/.exec(value);
  return m && SAFE_CORDIS_IDENT_RE.test(m[2]) ? value : null;
};
const SAFE_WINDOW_LOOKUP_REASONS = new Set(['missing-resolver', 'lookup-error', 'missing-window']);
const SAFE_WINDOW_LOOKUP_SOURCES = new Set(['summary-capacity', 'session-window']);
const SAFE_WINDOW_LOOKUP_CODES = new Set([
  'UNKNOWN',
  'OTHER',
  'UNKNOWN_MODEL',
  'MODEL_NOT_FOUND',
  'PROVIDER_NOT_FOUND',
  'NO_ADAPTER',
  'ADAPTER_NOT_FOUND',
  'RESOLVER_UNAVAILABLE',
  'UNSUPPORTED_MODEL',
  'INVALID_MODEL',
  'INVALID_PROVIDER',
  'RESOLVE_MODEL_INFO_TIMEOUT',
  'TIMEOUT',
  'ABORTED',
  'CANCELLED',
  'CORDIS_CONTEXT_ERROR',
  'SERVICE_UNAVAILABLE',
  'RATE_LIMITED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'BAD_GATEWAY',
  'GATEWAY_TIMEOUT',
  'NETWORK_ERROR',
  'FETCH_FAILED',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ENOTFOUND',
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'EAI_AGAIN',
  'EPIPE',
  'EACCES',
  'EPERM',
  'ENOENT',
  'EIO',
  'ERR_ABORTED',
  'ERR_INVALID_ARG_TYPE',
  'ERR_INVALID_URL',
  'ERR_HTTP_REQUEST_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_ABORTED',
]);
const SAFE_WINDOW_LOOKUP_ERROR_NAMES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'AggregateError',
  'InternalError',
  'SystemError',
  'AssertionError',
  'AbortError',
  'TimeoutError',
  'DOMException',
  'FetchError',
  'NetworkError',
  'HttpError',
  'LlmError',
  'ModelError',
  'AdapterError',
  'ProviderError',
  'CordisError',
  'ContextError',
]);
function sanitizeWindowLookupCode(rawCode, error) {
  const classifiedCode = error ? classifyRuntimeError(error)?.code : null;
  const safeClassified =
    typeof classifiedCode === 'string' && SAFE_WINDOW_LOOKUP_CODES.has(classifiedCode) ? classifiedCode : null;
  if (typeof rawCode === 'string') {
    const trimmed = rawCode.trim();
    if (trimmed) {
      if (hasSecretPrefix(trimmed) || containsSecretCredential(trimmed)) return 'UNKNOWN';
      const upper = trimmed.toUpperCase();
      const matched = SAFE_WINDOW_LOOKUP_CODES.has(trimmed)
        ? trimmed
        : (SAFE_WINDOW_LOOKUP_CODES.has(upper) ? upper : null);
      if (matched && matched !== 'UNKNOWN') return matched;
      if (safeClassified) return safeClassified;
      return matched === 'UNKNOWN' ? 'UNKNOWN' : 'OTHER';
    }
  }
  return safeClassified ?? 'UNKNOWN';
}
function sanitizeWindowLookupErrorName(rawName) {
  if (typeof rawName !== 'string') return null;
  const trimmed = rawName.trim();
  if (!trimmed || hasSecretPrefix(trimmed) || containsSecretCredential(trimmed)) return null;
  return SAFE_WINDOW_LOOKUP_ERROR_NAMES.has(trimmed) ? trimmed : null;
}
export function sanitizeWindowLookupFailure(value) {
  if (!value || typeof value !== 'object') return null;
  const reason = typeof value.reason === 'string' && SAFE_WINDOW_LOOKUP_REASONS.has(value.reason) ? value.reason : null;
  if (!reason) return null;
  let code = null;
  let name = null;
  if (reason === 'lookup-error') {
    const rawCode = value.code ?? value.error?.failureCode ?? value.error?.code;
    code = sanitizeWindowLookupCode(rawCode, value.error);
    const rawName = value.name ?? value.error?.name;
    name = sanitizeWindowLookupErrorName(rawName);
  }
  const provider = safeRoute(value.provider);
  const model = safeRoute(value.model);
  const fallbackWindow =
    Number.isSafeInteger(value.fallbackWindow) && value.fallbackWindow > 0 ? value.fallbackWindow : null;
  const source =
    typeof value.source === 'string' && SAFE_WINDOW_LOOKUP_SOURCES.has(value.source) ? value.source : null;
  const usedFallback = typeof value.usedFallback === 'boolean' ? value.usedFallback : null;
  return {
    reason,
    code,
    name,
    provider,
    model,
    fallbackWindow,
    source,
    usedFallback,
  };
}
export function noteDiagnosticWindowLookupFailure(info) {
  const sanitized = sanitizeWindowLookupFailure(info);
  if (!sanitized) return null;
  const scope = scopes.getStore();
  if (!scope) return sanitized;
  if (!scope.windowLookupFailure || sanitized.usedFallback === true || scope.windowLookupFailure.usedFallback !== true) {
    scope.windowLookupFailure = sanitized;
  }
  return sanitized;
}
const safeMemorySourceReason = value => typeof value === 'string' && SAFE_MEMORY_SOURCE_REASONS.has(value) ? value : null;
const SAFE_DIAG_STORAGE_TARGET_RE = /^[a-z0-9_-]+(?:\/[A-Za-z0-9._-]{1,64}){1,3}$/;
function safeStorageTarget(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/\\/g, '/');
  if (!normalized || normalized.length > 120) return null;
  if (normalized.includes('..') || normalized.includes(':') || normalized.startsWith('/')) return null;
  return SAFE_DIAG_STORAGE_TARGET_RE.test(normalized) ? normalized : null;
}
function safeSyscall(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^[a-z][a-z0-9_]{0,23}$/i.test(trimmed) ? trimmed : null;
}
function safeMemorySourceMeta(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  if (Number.isSafeInteger(value.seq) && value.seq >= 0) out.seq = value.seq;
  if (typeof value.sourceKind === 'string' && /^[a-z0-9_.:-]{1,48}$/i.test(value.sourceKind.trim())) {
    out.sourceKind = value.sourceKind.trim();
  }
  if (value.blockTypes && typeof value.blockTypes === 'object' && !Array.isArray(value.blockTypes)) {
    const cleaned = {};
    for (const [k, v] of Object.entries(value.blockTypes).slice(0, 12)) {
      if (/^[a-z0-9_-]{1,24}$/i.test(k) && Number.isSafeInteger(v) && v >= 0) cleaned[k] = v;
    }
    if (Object.keys(cleaned).length > 0) out.blockTypes = cleaned;
  }
  return Object.keys(out).length > 0 ? out : null;
}
function safeDetectedHeadingNumbers(value) {
  if (!Array.isArray(value)) return null;
  const nums = [];
  for (const item of value.slice(0, 12)) {
    const m = /^(\d{1,3})\./.exec(String(item ?? '').trim());
    if (m) nums.push(Number(m[1]));
  }
  return nums.length > 0 ? nums : null;
}
const safeRoute = value => typeof value === 'string' && /^[A-Za-z0-9@][A-Za-z0-9._/@:+-]{0,199}$/.test(value) && !hasSecretPrefix(value) && !containsSecretCredential(value) ? value : null;
const hashId = value => typeof value === 'string' ? createHash('sha256').update(value).digest('hex') : null;
function route(value) {return {provider:safeRoute(value?.provider),model:safeRoute(value?.model)};}
function safeSettings(policy={}) {
  const settings={};
  for(const key of settingNumbers)if(policy[key]===null||typeof policy[key]==='number'&&Number.isFinite(policy[key])&&policy[key]>=0)settings[key]=policy[key];
  for(const key of settingBooleans)if(typeof policy[key]==='boolean')settings[key]=policy[key];
  if(['auto','zh','en'].includes(policy.language))settings.language=policy.language;
  if(['confirm','degrade','block'].includes(policy.pressureBreakerAction))settings.pressureBreakerAction=policy.pressureBreakerAction;
  if(['fallback','block'].includes(policy.auditExhaustionPolicy))settings.auditExhaustionPolicy=policy.auditExhaustionPolicy;
  if(['recent','span-new','all'].includes(policy.auditCoverageScope))settings.auditCoverageScope=policy.auditCoverageScope;
  if(['auto','low','none','minimal','medium','high','xhigh','max','inherit'].includes(policy.summaryReasoningEffort))settings.summaryReasoningEffort=policy.summaryReasoningEffort;
  return settings;
}
function safeContext(value, scopeWindowLookupFailure = null) {
  const fallback=diagnosticContext();
  const wlf = sanitizeWindowLookupFailure(scopeWindowLookupFailure ?? value?.windowLookupFailure);
  return {
    environment:fallback.environment,
    conversation:route(value?.conversation),
    summary:{...route(value?.summary),selection:['configured','session','agent'].includes(value?.summary?.selection)?value.summary.selection:'unknown'},
    settings:safeSettings(value?.settings),
    ...(wlf ? { windowLookupFailure: wlf } : {}),
  };
}
export function diagnosticContext(agent,policy={},options={}) {
  // Take only explicit allowlisted values; never retain request headers, config
  // objects, paths, credentials, messages, tool definitions or transcript text.
  let header;
  try {header=agent?.session?.requestHeader?.();} catch {}
  const durable=route(header?.config),declared=route(agent?.options),configured=route({provider:policy.summarizationProvider,model:policy.summarizationModel});
  const conversation=durable.provider&&durable.model?durable:declared;
  const summary=configured.provider&&configured.model?configured:conversation;
  const wlf = sanitizeWindowLookupFailure(options?.windowLookupFailure);
  return {
    environment:{nodeVersion:process.version,platform:process.platform,architecture:process.arch,supportedDshVersion:SUPPORTED_DSH_VERSION,actualDshVersion:null},
    conversation,
    summary:{...summary,selection:configured.provider&&configured.model?'configured':durable.provider&&durable.model?'session':'agent'},
    settings:safeSettings(policy),
    ...(wlf ? { windowLookupFailure: wlf } : {}),
  };
}
const ALLOWED_TELEMETRY_STAGE_PATHS = new Set([
  's1-microcompact',
  's1-mask',
  's2-session-memory-reuse',
  's2-llm',
]);
const ALLOWED_TELEMETRY_INPUT_MODES = new Set([
  'verbatim',
  'compact-adaptive-cr0',
  'compact',
  'none',
]);
const TELEMETRY_BREAKDOWN_KEYS = Object.freeze([
  'proseBytes',
  'verbatimUserBytes',
  'reinjectBytes',
  'metadataBytes',
]);

/**
 * Strictly sanitize structured compaction telemetry (numbers, booleans, and
 * closed enum codes only; never accepts conversation text or filesystem paths).
 * @param {unknown} raw
 * @returns {object|null}
 */
export function sanitizeCompactionTelemetry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.stagePath === 'string' && ALLOWED_TELEMETRY_STAGE_PATHS.has(raw.stagePath)) {
    out.stagePath = raw.stagePath;
  }
  if (typeof raw.summaryInputMode === 'string' && ALLOWED_TELEMETRY_INPUT_MODES.has(raw.summaryInputMode)) {
    out.summaryInputMode = raw.summaryInputMode;
  }
  for (const intKey of ['beforeTokens', 'afterTokens', 'auditRejectCount']) {
    const val = raw[intKey];
    if (Number.isSafeInteger(val) && val >= 0) out[intKey] = val;
  }
  if (typeof raw.compressionRatio === 'number' && Number.isFinite(raw.compressionRatio) && raw.compressionRatio >= 0) {
    out.compressionRatio = Number(raw.compressionRatio.toFixed(2));
  }
  for (const boolKey of ['auditFallbackUsed']) {
    if (typeof raw[boolKey] === 'boolean') {
      out[boolKey] = raw[boolKey];
    }
  }
  if (raw.windowSource === 'fallback') {
    out.windowSource = 'fallback';
    if (Number.isSafeInteger(raw.fallbackWindow) && raw.fallbackWindow > 0) {
      out.fallbackWindow = raw.fallbackWindow;
    }
  }
  if (raw.checkpointBreakdownBytes && typeof raw.checkpointBreakdownBytes === 'object' && !Array.isArray(raw.checkpointBreakdownBytes)) {
    const breakdown = {};
    for (const k of TELEMETRY_BREAKDOWN_KEYS) {
      const b = raw.checkpointBreakdownBytes[k];
      if (Number.isSafeInteger(b) && b >= 0) breakdown[k] = b;
    }
    if (Object.keys(breakdown).length > 0) out.checkpointBreakdownBytes = breakdown;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function noteDiagnosticMeasurement(measurement,{stage='before',thresholdTokens,targetTokens}={}) {
  const scope=scopes.getStore();if(!scope)return;
  if(stage==='telemetry'){
    const telemetry=sanitizeCompactionTelemetry(measurement);
    if(!telemetry)return;
    scope.measurements??={};
    scope.measurements.telemetry=telemetry;
    return;
  }
  if(stage==='reinject'){
    const reinject={};
    for(const key of ['reinjectBytes','reinjectFiles','effectiveReinjectMaxBytes']){
      const n=measurement?.[key];
      if(Number.isSafeInteger(n)&&n>=0)reinject[key]=n;
    }
    if(!Object.keys(reinject).length)return;
    scope.measurements??={};
    scope.measurements.reinject=reinject;
    return;
  }
  const value={};
  if(Number.isFinite(measurement?.totalTokens)&&measurement.totalTokens>=0)value.estimatedInputTokens=measurement.totalTokens;
  if(['priced','heuristic','mixed','unknown'].includes(measurement?.precision))value.precision=measurement.precision;
  if(Array.isArray(measurement?.nodes))value.visibleMessages=measurement.nodes.length;
  for(const [key,n] of Object.entries({thresholdTokens,targetTokens}))if(Number.isFinite(n)&&n>=0)value[key]=n;
  if(!Object.keys(value).length)return;
  scope.measurements??={};
  if(stage==='before'){scope.measurements.before??=value;Object.assign(scope.measurements.before,value);}
  else if(stage==='after')scope.measurements.after=value;
}
const SAFE_THROW_SITES = new Set(['budget-arith-exhausted', 'continuation-preflight-budget']);
const safeThrowSite = (value) => (typeof value === 'string' && SAFE_THROW_SITES.has(value) ? value : null);

function numbers(value) {
  const out = {};
  for (const key of numericKeys) if (value?.[key] === null || Number.isSafeInteger(value?.[key]) && value[key] >= 0) out[key] = value[key];
  return out;
}
const SAFE_CAPACITY_REASONS = new Set(['reduction-target-not-met', 'over-message-budget', 'over-threshold']);

function causes(error) {
  const rows = [], seen = new Set();
  for (let e = error; e && rows.length < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    const status = e.status ?? e.statusCode ?? e.response?.status;
    const rawCode = safeCode(e.failureCode ?? e.code);
    const runtime = rawCode === 'UNKNOWN' ? classifyRuntimeError(e) : null;
    const code = runtime?.code ?? rawCode;
    const subReason = safeCordisSubReason(runtime?.subReason) ?? safeMemorySourceReason(e.memorySourceReason);
    const pluginFrame = code === 'UNKNOWN' || code === 'CORDIS_CONTEXT_ERROR' ? extractPluginStackFrame(e.stack) : null;
    const safeDetail = code === 'UNKNOWN' ? sanitizeUnknownDetail(e.message) : null;
    const wlf = sanitizeWindowLookupFailure(e.windowLookupFailure);
    const rowConstraintSourceKinds = (() => {
      const kinds = new Set();
      if (Array.isArray(e.constraintSourceKinds)) {
        for (const k of e.constraintSourceKinds) {
          if (typeof k === 'string' && k && k !== 'user' && k !== 'compact-checkpoint' && SAFE_SOURCE_KIND_RE.test(k)) {
            kinds.add(k);
          }
        }
      }
      if (
        typeof e.constraintSourceKind === 'string' &&
        e.constraintSourceKind &&
        e.constraintSourceKind !== 'user' &&
        e.constraintSourceKind !== 'compact-checkpoint' &&
        SAFE_SOURCE_KIND_RE.test(e.constraintSourceKind)
      ) {
        kinds.add(e.constraintSourceKind);
      }
      return [...kinds].slice(0, 16);
    })();
    rows.push({
      code,
      name: safeCode(e.name),
      ...(subReason ? { subReason } : {}),
      ...(pluginFrame ? { pluginFrame } : {}),
      ...(safeDetail ? { safeDetail } : {}),
      ...(rowConstraintSourceKinds.length > 0 ? { nonUserSourceKinds: rowConstraintSourceKinds } : {}),
      ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { httpStatus:status } : {}),
      ...(Number.isSafeInteger(e.timeoutMs) ? {timeoutMs:e.timeoutMs} : {}),
      ...(Number.isSafeInteger(e.contextWindow) && e.contextWindow >= 0 ? { contextWindow: e.contextWindow } : {}),
      ...(Number.isSafeInteger(e.reservedCompletionTokens) && e.reservedCompletionTokens >= 0 ? { reservedCompletionTokens: e.reservedCompletionTokens } : {}),
      ...(Number.isSafeInteger(e.retainTokens) && e.retainTokens >= 0 ? { retainTokens: e.retainTokens } : {}),
      ...(Number.isSafeInteger(e.thresholdTokens) && e.thresholdTokens >= 0 ? { thresholdTokens: e.thresholdTokens } : {}),
      ...(safeThrowSite(e.throwSite) ? { throwSite: safeThrowSite(e.throwSite) } : {}),
      ...(Number.isSafeInteger(e.retainedTokens) && e.retainedTokens >= 0 ? { retainedTokens: e.retainedTokens } : {}),
      ...(Number.isSafeInteger(e.reductionTarget) && e.reductionTarget >= 0 ? { reductionTarget: e.reductionTarget } : {}),
      ...(Number.isSafeInteger(e.archivedTokens) && e.archivedTokens >= 0 ? { archivedTokens: e.archivedTokens } : {}),
      ...(Number.isSafeInteger(e.available) ? { available: e.available } : {}),
      ...(Number.isSafeInteger(e.measuredTokens) && e.measuredTokens >= 0 ? { measuredTokens: e.measuredTokens } : {}),
      ...(Number.isSafeInteger(e.targetTokens) && e.targetTokens >= 0 ? { targetTokens: e.targetTokens } : {}),
      ...(Number.isSafeInteger(e.messageBudgetTokens) && e.messageBudgetTokens >= 0 ? { messageBudgetTokens: e.messageBudgetTokens } : {}),
      ...(Number.isSafeInteger(e.retainedTailTokens) && e.retainedTailTokens >= 0 ? { retainedTailTokens: e.retainedTailTokens } : {}),
      ...(Number.isSafeInteger(e.committedChunks) && e.committedChunks >= 0 ? { committedChunks: e.committedChunks } : {}),
      ...(e.partialCommit === true ? { partialCommit: true } : {}),
      ...(typeof e.retryable === 'boolean' ? { retryable: e.retryable } : {}),
      ...(Number.isSafeInteger(e.remainingSeqsCount) && e.remainingSeqsCount >= 0 ? { remainingSeqsCount: e.remainingSeqsCount } : {}),
      ...(typeof e.causeCode === 'string' && e.causeCode ? { causeCode: safeCode(e.causeCode) } : {}),
      ...(typeof e.minimumReductionRatio === 'number' && Number.isFinite(e.minimumReductionRatio) && e.minimumReductionRatio >= 0 && e.minimumReductionRatio <= 1
        ? { minimumReductionRatio: e.minimumReductionRatio }
        : {}),
      ...(typeof e.capacityReason === 'string' && SAFE_CAPACITY_REASONS.has(e.capacityReason)
        ? { capacityReason: e.capacityReason }
        : {}),
      ...(e.localCapacityRejection === true ? { localCapacityRejection: true } : {}),
      ...(typeof e.zeroTextReasoning === 'boolean' ? { zeroTextReasoning: e.zeroTextReasoning } : {}),
      ...(e.reasoningExhausted === true ? { reasoningExhausted: true } : {}),
      ...(Number.isSafeInteger(e.textChars) && e.textChars >= 0 ? { textChars: e.textChars } : {}),
      ...(Number.isSafeInteger(e.reasoningChars) && e.reasoningChars >= 0 ? { reasoningChars: e.reasoningChars } : {}),
      ...(Number.isSafeInteger(e.reasoningTokens) && e.reasoningTokens >= 0 ? { reasoningTokens: e.reasoningTokens } : {}),
      ...(Number.isSafeInteger(e.attemptedMaxTokens) && e.attemptedMaxTokens > 0 ? { attemptedMaxTokens: e.attemptedMaxTokens } : {}),
      ...(safeReasoningEffort(e.effectiveReasoningEffort) ? { effectiveReasoningEffort: safeReasoningEffort(e.effectiveReasoningEffort) } : {}),
      ...(wlf ? { windowLookupFailure: wlf } : {}),
      ...(safeSyscall(e.syscall) ? { syscall: safeSyscall(e.syscall) } : {}),
      ...(safeStorageTarget(e.storageTarget) ? { storageTarget: safeStorageTarget(e.storageTarget) } : {}),
      ...(safeMemorySourceMeta(e.memorySourceMeta) ? { memorySource: safeMemorySourceMeta(e.memorySourceMeta) } : {}),
      ...(Array.isArray(e.detectedHeadings) ? { detectedHeadingCount: e.detectedHeadings.length, ...(safeDetectedHeadingNumbers(e.detectedHeadings) ? { detectedHeadingNumbers: safeDetectedHeadingNumbers(e.detectedHeadings) } : {}) } : {}),
      progress:numbers(e.diagnostics),
      continuation:numbers(e.continuationProgress),
      ...(Array.isArray(e.failureCodes) ? {failureCodes:e.failureCodes.slice(0,8).map(safeCode)} : {}),
    });
  }
  return rows;
}
export function diagnosticFor(error) {
  const seen = new Set();
  for (let e=error; e && (typeof e==='object'||typeof e==='function') && !seen.has(e); e=e.cause) {
    seen.add(e); const value=receipts.get(e); if(value)return value;
    if(seen.size>=8)break;
  }
  return null;
}
export function transferDiagnostic(from,to) {
  const value=diagnosticFor(from); if(value && to && typeof to==='object')receipts.set(to,value);
  return to;
}
export function beginDiagnosticAttempt(target, settings) {
  const scope=scopes.getStore(); if(!scope)return null;
  scope.totalAttempts++;
  if(scope.attempts.length>=MAX_ATTEMPTS){scope.omittedAttempts++;return null;}
  const row={number:scope.totalAttempts,provider:safeRoute(target.provider),model:safeRoute(target.model),startedAt:new Date().toISOString(),
    maxTokens:settings.maxTokens,timeoutMs:settings.timeoutMs,retryCount:settings.retryCount,retryDelayMs:settings.retryDelayMs??0,requestStarted:false,usageKnown:false,outcome:'pending'};
  scope.attempts.push(row);return row;
}
export function classifyFailureKind(causeList, { requestStarted = false } = {}) {
  const list = Array.isArray(causeList) ? causeList : [];
  const codes = list.map((e) => e?.code).filter(Boolean);
  const isBudgetArithTooLarge = list.some((e) => e?.code === 'CONTINUATION_TOO_LARGE' && e?.throwSite);
  if (isBudgetArithTooLarge) return 'local-storage-or-budget';
  if (codes.some((code) => CONTENT_RETRY_CODES.has(code) || code === 'SUMMARY_FOREIGN_BILI_FORMAT' || code === 'AUDIT_UNAVAILABLE' || /^(?:CONSTRAINT|COVERAGE|SUMMARY_STRUCTURE|PROGRESS_FACT)_/.test(code))) {
    return 'content-validation';
  }
  if (codes.some((code) => /^(?:CONTINUATION_(?:PROGRESS|PERSIST|CALL_BUDGET)|STATE_(?:UNAVAILABLE|INVALID|LOCKED)|ENOSPC|EACCES|EPERM|EBUSY|EIO)/.test(code))) {
    return 'local-storage-or-budget';
  }
  if (codes.includes('BILI_COEXISTENCE_CONFLICT') || codes.includes('BILI_PROXY_CONFLICT')) {
    return 'local-preflight';
  }
  return requestStarted ? 'request' : 'local-preflight';
}

export function finishDiagnosticAttempt(row,meta={}) {
  const activeScope = scopes.getStore();
  if (activeScope && (meta.outcome === 'failed' || meta.error)) activeScope.hadFailure = true;
  if(!row)return;
  if(typeof meta.requestStarted==='boolean')row.requestStarted=meta.requestStarted;
  if(typeof meta.completed==='boolean')row.streamCompleted=meta.completed;
  if(meta.usage && typeof meta.usage==='object') {
    row.usage={};
    for(const key of ['inputTokens','outputTokens','totalTokens','cachedInputTokens','cacheReadTokens','reasoningTokens','cacheWriteTokens','cacheCreationTokens','cacheCreationInputTokens'])if(Number.isFinite(meta.usage[key])&&meta.usage[key]>=0)row.usage[key]=meta.usage[key];
    row.usageKnown=Object.keys(row.usage).length>0;
  }
  if(meta.diagnostics)row.progress=numbers(meta.diagnostics);
  const safeEffort = safeReasoningEffort(meta.effort);
  if (safeEffort) row.effort = safeEffort;
  if (typeof meta.zeroTextReasoning === 'boolean') row.zeroTextReasoning = meta.zeroTextReasoning;
  if(meta.error){
    row.errors=causes(meta.error);
    row.failureKind=classifyFailureKind(row.errors, { requestStarted: row.requestStarted });
  }
  if(meta.outcome)row.outcome=meta.outcome;
  if(Number.isInteger(meta.retryDelayMs))row.retryDelayMs=meta.retryDelayMs;
  row.endedAt=new Date().toISOString();
}
export function noteAuditDiagnostic(path) {
  const scope=scopes.getStore();if(!scope)return;
  scope.auditReports.push(path ? {saved:true,path} : {saved:false});
  if(scope.auditReports.length>64)scope.auditReports.shift();
}
const SAFE_FALLBACK_SKIP_REASONS = new Set([
  'exceeds_max_conflicts',
  'exceeds_max_rules',
  'exceeds_max_bytes',
  'exceeds_pin_tokens',
  'hard_conflict',
  'hard_polarity',
  'hard_provenance',
  'ineligible_verdict',
  'no_verified_rule',
  'not_smaller',
  'structure_invalid',
  'retired_memory',
  'progress_conflict',
  'foreign_format',
]);
export function noteDiagnosticAuditFallback(meta) {
  if (!meta || (meta.used !== true && meta.used !== false)) return;
  const scope = scopes.getStore();
  if (!scope) return;
  const prev = scope.auditFallback;
  if (meta.used === false) {
    const skippedReason =
      typeof meta.skippedReason === 'string' && SAFE_FALLBACK_SKIP_REASONS.has(meta.skippedReason)
        ? meta.skippedReason
        : 'ineligible_verdict';
    const blockingCount =
      Number.isSafeInteger(meta.blockingCount) && meta.blockingCount >= 0 ? meta.blockingCount : 0;
    const maxConflicts =
      Number.isSafeInteger(meta.maxConflicts) && meta.maxConflicts > 0 ? meta.maxConflicts : 3;
    const skipped = { skippedReason, blockingCount, maxConflicts };
    if (prev?.used === true) {
      scope.auditFallback = { ...prev, lastSkipped: skipped };
    } else {
      scope.auditFallback = { used: false, ...skipped };
    }
    return;
  }
  const count = Number.isSafeInteger(meta.count) && meta.count >= 0 ? meta.count : 0;
  const pinnedCount = Number.isSafeInteger(meta.pinnedCount) && meta.pinnedCount >= 0 ? meta.pinnedCount : 0;
  const bytes = Number.isSafeInteger(meta.bytes) && meta.bytes >= 0 ? meta.bytes : 0;
  const codes = Array.isArray(meta.codes) ? meta.codes.slice(0, 8).map(safeCode) : [];
  const seqs = Array.isArray(meta.seqs)
    ? meta.seqs.filter((n) => Number.isSafeInteger(n) && n >= 0).slice(0, 16)
    : [];
  if (prev?.used !== true) {
    scope.auditFallback = {
      used: true,
      count,
      pinnedCount,
      codes: [...new Set(codes)],
      seqs: [...new Set(seqs)].sort((a, b) => a - b),
      bytes,
    };
  } else {
    scope.auditFallback = {
      used: true,
      count: prev.count + count,
      pinnedCount: prev.pinnedCount + pinnedCount,
      codes: [...new Set([...prev.codes, ...codes])].slice(0, 8),
      seqs: [...new Set([...prev.seqs, ...seqs])].sort((a, b) => a - b).slice(0, 16),
      bytes: prev.bytes + bytes,
    };
  }
}
export function trackAuditDiagnostic(promise) {
  const scope=scopes.getStore();
  if(scope)scope.pendingAudits.push(Promise.resolve(promise).catch(()=>null));
  return promise;
}
function errorChainMessages(error) {
  const parts = [], seen = new Set();
  for (let e = error; e && parts.length < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (typeof e.message === 'string' && e.message) parts.push(e.message);
  }
  return parts.join('\n');
}
function busyExplanation(error) {
  const msg = errorChainMessages(error);
  if (/open\s+turn/i.test(msg)) return '当前会话存在未结束的对话回合，请等待回复完成后再试。';
  if (/session\s+compaction\s+lock/i.test(msg)) return '检测到当前会话存在未闭合的压缩锁，请先重新打开会话或重试 /compact 自动恢复。';
  if (/already\s+in\s+progress|already\s+active\s+for\s+this\s+logical\s+session/i.test(msg)) return '当前会话已有压缩或迁移任务正在运行，请等待完成或在进度卡片中暂停后再试。';
  return '当前会话正在工作或已有压缩进行中，请空闲后再试。';
}
const SAFE_SOURCE_KIND_RE = /^[A-Za-z0-9@._/:+-]{1,80}$/;
function collectNonUserSourceKinds(error) {
  const kinds = new Set();
  const addKind = (val) => {
    if (typeof val !== 'string' || !val || val === 'user' || val === 'compact-checkpoint') return;
    if (SAFE_SOURCE_KIND_RE.test(val) && kinds.size < 16) kinds.add(val);
  };
  const inspectEntry = (e) => {
    if (!e || typeof e !== 'object') return;
    if (Array.isArray(e.constraintSourceKinds)) {
      for (const k of e.constraintSourceKinds) addKind(k);
    }
    addKind(e.constraintSourceKind);
    if (Array.isArray(e.audit?.sourceKinds)) {
      for (const k of e.audit.sourceKinds) addKind(k);
    }
    if (Array.isArray(e.audit?.lost)) {
      for (const item of e.audit.lost) addKind(item?.sourceKind);
    }
    if (typeof e.message === 'string') {
      const m = /\bsource=([A-Za-z0-9@._/:+-]{1,80})/.exec(e.message);
      if (m) addKind(m[1]);
    }
  };
  const seen = new Set();
  for (let e = error; e && seen.size < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    inspectEntry(e);
    if (Array.isArray(e.failures)) {
      for (const sub of e.failures) inspectEntry(sub);
    }
  }
  return [...kinds];
}
const REFERENCE_PREFIX_RULES_HINT =
  '注意：extraReferenceSourceKinds 与 extraReferencePrefixes 均不在设置页，须在 profile 的 cordis.patch.yml 中定位 - id: compaction-weave-gate → config.engine 配置（严禁填入 "user" 或 "compact-checkpoint"）。仅当 audit-reject 显示被误审消息挂在普通 user/message（source.kind 为空或 "user"）且注入内容独占整个 content[i] 文本块时，才使用 extraReferencePrefixes，并遵守三条铁律：① 仅按字面精确开头匹配（trimmed.startsWith，非正则/通配，2–200 字符，严禁填 "- "/"【" 等短词）；② 整块级生效——若第三方插件把记忆与用户原话混拼在同一文本块内，绝不能配 extraReferencePrefixes（会整块吞掉用户真实指令），应拆为独立块、改用 <untrusted_reference>...</untrusted_reference> XML 容器包裹或赋予独立 source.kind；③ 详细决策树与 YAML 示例见插件包内 docs/ai-reference.md。';

function formatNonUserSourceKindHint(kinds) {
  if (!Array.isArray(kinds) || kinds.length === 0) return '';
  const quoted = kinds.map((k) => `"${k}"`).join('、');
  const first = kinds[0];
  return `检测到被拦截条目来自非用户输入通道 source.kind=${quoted}；若确认为第三方插件/外部记忆注入通道，请在该 profile 的 cordis.patch.yml → - id: compaction-weave-gate → config.engine.extraReferenceSourceKinds 中加入 "${first}" 跳过约束审计（该项不在设置 UI，且严禁填入 "user" 或 "compact-checkpoint"；排查与 YAML 示例见 docs/ai-reference.md）。`;
}
function extractConstraintMeta(error) {
  const seen = new Set();
  let seq = null;
  let source = null;
  let reason = null;
  const SAFE_CONSTRAINT_REASON_RE = /^[A-Za-z0-9_-]{1,64}$/;
  const nonUserSourceKinds = collectNonUserSourceKinds(error);
  const inspectOne = (e) => {
    if (!e || typeof e !== 'object') return;
    if (seq === null && Number.isSafeInteger(e.constraintSeq) && e.constraintSeq >= 0) seq = e.constraintSeq;
    if (source === null && typeof e.constraintSourceKind === 'string' && SAFE_SOURCE_KIND_RE.test(e.constraintSourceKind)) {
      source = e.constraintSourceKind;
    }
    if (reason === null && typeof e.constraintReason === 'string' && SAFE_CONSTRAINT_REASON_RE.test(e.constraintReason)) {
      reason = e.constraintReason;
    }
    if ((seq === null || source === null || reason === null) && typeof e.message === 'string') {
      const m = /\bseq=(\d+)\b(?:,\s*(?:source|reason)=([A-Za-z0-9@._/:+-]{1,80}))?/.exec(e.message);
      if (m) {
        if (seq === null && Number.isSafeInteger(Number(m[1]))) seq = Number(m[1]);
        if (source === null && m[2] && /\bsource=/.test(m[0])) source = m[2];
        if (reason === null && m[2] && /\breason=/.test(m[0]) && SAFE_CONSTRAINT_REASON_RE.test(m[2])) reason = m[2];
      }
      if (reason === null) {
        const rm = /\breason=([A-Za-z0-9_-]{1,64})\b/.exec(e.message);
        if (rm) reason = rm[1];
      }
    }
  };
  for (let e = error; e && seen.size < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    inspectOne(e);
    if (Array.isArray(e.failures)) {
      for (const sub of e.failures) inspectOne(sub);
    }
    if (seq !== null && source !== null && reason !== null) break;
  }
  if (source === null && nonUserSourceKinds.length > 0) source = nonUserSourceKinds[0];
  return { seq, source, reason, nonUserSourceKinds };
}
function extractProvenanceMeta(error) {
  const seen = new Set();
  const inspect = (e) => {
    if (!e || typeof e !== 'object') return null;
    let reason = e.constraintReason === 'provenance' ? 'provenance' : null;
    let line = typeof e.provenanceLine === 'string' && e.provenanceLine.trim() ? e.provenanceLine.trim() : null;
    let kind = typeof e.provenanceKind === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(e.provenanceKind) ? e.provenanceKind : null;
    if (typeof e.message === 'string') {
      const m = /\breason=provenance,\s*kind=([A-Za-z0-9_-]{1,64}),\s*line="([^"]*)"/.exec(e.message);
      if (m) {
        reason = 'provenance';
        kind ??= m[1];
        if (!line && m[2]) line = m[2].trim();
      } else if (/\breason=provenance\b/i.test(e.message)) {
        reason = 'provenance';
      }
    }
    return reason === 'provenance' ? { kind: kind ?? 'missing-source', line: line ?? '' } : null;
  };
  for (let e = error; e && seen.size < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    const direct = inspect(e);
    if (direct) return direct;
    if (Array.isArray(e.failures)) {
      for (const sub of e.failures) {
        const subMeta = inspect(sub);
        if (subMeta) return subMeta;
      }
    }
  }
  return null;
}

function findHookCancellation(error) {
  const seen = new Set();
  for (let e = error; e && seen.size < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (e.hookCancelled === true) return e;
  }
  return null;
}
function extractWindowLookupFailure(error) {
  const seen = new Set();
  for (let e = error; e && seen.size < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    const direct = sanitizeWindowLookupFailure(e.windowLookupFailure);
    if (direct) return direct;
    if (Array.isArray(e.failures)) {
      for (const sub of e.failures) {
        const subWlf = sanitizeWindowLookupFailure(sub?.windowLookupFailure);
        if (subWlf) return subWlf;
      }
    }
  }
  return null;
}
function hasLocalCapacityRejection(error) {
  const seen = new Set();
  for (let e = error; e && seen.size < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (e.localCapacityRejection === true) return true;
  }
  return false;
}
function formatWindowLookupDetail(wlf) {
  if (!wlf) return '';
  const target = wlf.provider && wlf.model ? `${wlf.provider}/${wlf.model}` : null;
  const reasonText =
    wlf.reason === 'missing-resolver'
      ? `宿主未提供模型窗口查询接口（resolveModelInfo 缺失 / missing-resolver${target ? `，${target}` : ''}）`
      : wlf.reason === 'missing-window'
        ? `模型适配器（resolveModelInfo）未返回上下文窗口字段（missing-window${target ? `，${target}` : ''}）`
        : `模型窗口查询（resolveModelInfo）失败（code=${wlf.code ?? 'UNKNOWN'}${wlf.name ? `，name=${wlf.name}` : ''}${target ? `，${target}` : ''}）`;
  if (wlf.usedFallback !== false && Number.isSafeInteger(wlf.fallbackWindow)) {
    return `${reasonText}，已按 Fail-Safe 回退到 windowFallback=${wlf.fallbackWindow}`;
  }
  if (wlf.usedFallback !== false) {
    return `${reasonText}，已回退到 windowFallback`;
  }
  return reasonText;
}
function findZeroTextReasoningExhaustion(error, causeRows, scopeAttempts) {
  const attemptsList = Array.isArray(scopeAttempts) ? scopeAttempts : [];
  for (let i = causeRows.length - 1; i >= 0; i -= 1) {
    const c = causeRows[i];
    if (!c) continue;
    const rChars = Number.isSafeInteger(c.reasoningChars) ? c.reasoningChars : (Number.isSafeInteger(c.progress?.reasoningChars) ? c.progress.reasoningChars : 0);
    const rTokens = Number.isSafeInteger(c.reasoningTokens) ? c.reasoningTokens : (Number.isSafeInteger(c.progress?.reasoningTokens) ? c.progress.reasoningTokens : 0);
    const tChars = Number.isSafeInteger(c.textChars) ? c.textChars : (Number.isSafeInteger(c.progress?.textChars) ? c.progress.textChars : null);
    if (c.reasoningExhausted === true || (c.zeroTextReasoning === true && tChars === 0 && (rChars >= 4000 || rTokens >= 1024))) {
      return {
        reasoningChars: rChars,
        reasoningTokens: rTokens,
        attemptedMaxTokens: c.attemptedMaxTokens ?? c.progress?.attemptedMaxTokens ?? null,
        effort: c.effectiveReasoningEffort ?? null,
        attemptCount: attemptsList.length,
      };
    }
  }
  for (let i = attemptsList.length - 1; i >= 0; i -= 1) {
    const a = attemptsList[i];
    if (!a) continue;
    const rChars = Number.isSafeInteger(a.progress?.reasoningChars) ? a.progress.reasoningChars : 0;
    const rTokens =
      Number.isSafeInteger(a.usage?.reasoningTokens)
        ? a.usage.reasoningTokens
        : (Number.isSafeInteger(a.progress?.reasoningTokens) ? a.progress.reasoningTokens : 0);
    const tChars = Number.isSafeInteger(a.progress?.textChars) ? a.progress.textChars : null;
    if ((a.zeroTextReasoning === true || tChars === 0) && (rChars >= 4000 || rTokens >= 1024)) {
      return {
        reasoningChars: rChars,
        reasoningTokens: rTokens,
        attemptedMaxTokens: a.maxTokens ?? a.progress?.attemptedMaxTokens ?? null,
        effort: a.effort ?? null,
        attemptCount: attemptsList.length,
      };
    }
  }
  return null;
}

export function failureExplanation(error, scopeWindowLookupFailure = null, scopeAttempts = null) {
  const hookCancel = findHookCancellation(error);
  if (hookCancel) {
    const detail = redactCredentials(String(hookCancel.hookReason ?? hookCancel.message ?? ''))
      .replace(/^compaction cancelled by weave\/pre-compact hook:\s*/i, '')
      .trim();
    return detail
      ? `本次压缩已被插件钩子（weave/pre-compact）取消：${detail}`
      : '本次压缩已被插件钩子（weave/pre-compact）取消。';
  }
  const budget=continuationBudgetText(error);if(budget)return budget;
  const causeRows = causes(error);
  const codes=causeRows.flatMap(x=>[x.code,...(x.failureCodes??[])]);
  const code=codes.find(x=>!['UNKNOWN','summary','commit','persistence','SUMMARY_ALL_FAILED','COMPACTION_AUTOMATIC_BLOCKED','COMPACTION_CAPACITY_BLOCKED'].includes(x))??codes[0]??'UNKNOWN';
  if(codes.includes('RECOVERY_REQUIRED')||error?.compactionStage==='commit'||['commit','persistence'].includes(error?.code))return `压缩未能正常提交或保存（${code}）。部分步骤可能已完成，请先检查保留的恢复记录，再决定是否重试。`;
  if (code === 'SUMMARY_TOOL_CALL' || codes.includes('SUMMARY_TOOL_CALL')) {
    return '摘要模型在未输出正文的情况下发起了工具调用（SUMMARY_TOOL_CALL），未提交摘要，原上下文仍保留。已尝试条件性禁用工具声明并将工具历史转为纯文本重试；如仍复现，建议切换更遵循摘要指令的摘要模型。';
  }
  const reasoningExhausted = findZeroTextReasoningExhaustion(error, causeRows, scopeAttempts);
  if (reasoningExhausted) {
    const parts = [];
    if (reasoningExhausted.reasoningChars > 0) parts.push(`thinking≈${reasoningExhausted.reasoningChars} 字符`);
    if (reasoningExhausted.reasoningTokens > 0) parts.push(`reasoningTokens=${reasoningExhausted.reasoningTokens}`);
    if (reasoningExhausted.attemptedMaxTokens) parts.push(`maxTokens=${reasoningExhausted.attemptedMaxTokens}`);
    if (reasoningExhausted.effort) parts.push(`effort=${reasoningExhausted.effort}`);
    if (reasoningExhausted.attemptCount > 0) parts.push(`attempts=${reasoningExhausted.attemptCount}`);
    const statsText = parts.length > 0 ? `（${parts.join('，')}，正文输出 0 字符）` : '（正文输出 0 字符）';
    return `摘要模型将额度耗尽在内部推理而未能产出正文${statsText}（${code}），原上下文仍保留。建议在设置中将 summaryReasoningEffort 调为 none 或 low、检查 maxTokens 上限，或更换不长篇空转思考的摘要模型后重试。`;
  }
  const timeout=summaryTimeoutText(error);if(timeout)return timeout;
  if(codes.some(c=>/^(?:TIMEOUT|ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)$/.test(c)))return `摘要服务连接或响应超时（${code}），本次压缩未完成。请查看诊断中的尝试次数和用量。`;
  if(code==='COMPACTION_INVALID_BUDGET'||codes.includes('COMPACTION_INVALID_BUDGET')){
    const c=causes(error).find(x=>x.code==='COMPACTION_INVALID_BUDGET')??causes(error)[0];
    const parts=['COMPACTION_INVALID_BUDGET'];
    if(Number.isSafeInteger(c?.contextWindow))parts.push(`contextWindow=${c.contextWindow}`);
    if(Number.isSafeInteger(c?.reservedCompletionTokens))parts.push(`reservedCompletionTokens=${c.reservedCompletionTokens}`);
    return `上下文窗口消息预算不足（${parts.join('，')}）：模型窗口（contextWindow）扣除预留输出上限（maxTokens）后剩余可用消息预算小于或等于 0。请检查当前会话模型的 contextWindow、请求或默认 maxTokens 预留输出上限，或在配置中通过 windowProviderMap 为该模型指定正确的上下文窗口大小后重试。`;
  }
  if(code==='COMPACTION_RETAIN_EXCEEDS_THRESHOLD'||codes.includes('COMPACTION_RETAIN_EXCEEDS_THRESHOLD')){
    const c=causes(error).find(x=>x.code==='COMPACTION_RETAIN_EXCEEDS_THRESHOLD')??causes(error)[0];
    const parts=['COMPACTION_RETAIN_EXCEEDS_THRESHOLD'];
    if(Number.isSafeInteger(c?.retainTokens))parts.push(`retainTokens=${c.retainTokens}`);
    if(Number.isSafeInteger(c?.thresholdTokens))parts.push(`thresholdTokens=${c.thresholdTokens}`);
    if(Number.isSafeInteger(c?.contextWindow))parts.push(`contextWindow=${c.contextWindow}`);
    if(Number.isSafeInteger(c?.reservedCompletionTokens))parts.push(`reservedCompletionTokens=${c.reservedCompletionTokens}`);
    return `压缩保留预算大于或等于触发阈值（${parts.join('，')}）：retainTokens（或按 retainRatio 计算的保留量）必须严格小于压缩触发线 thresholdTokens。请检查并调低 retainTokens / retainRatio，或调高 thresholdRatio、contextWindow / windowProviderMap，或检查 maxTokens 预留输出上限是否过大后重试。`;
  }
  const wlf = extractWindowLookupFailure(error) ?? sanitizeWindowLookupFailure(scopeWindowLookupFailure);
  const localCap = hasLocalCapacityRejection(error);
  if (code === 'CONTEXT_WINDOW_EXCEEDED' || codes.includes('CONTEXT_WINDOW_EXCEEDED')) {
    if (localCap && wlf && wlf.usedFallback !== false) {
      return `本地容量预检拒载（CONTEXT_WINDOW_EXCEEDED，localCapacityRejection）：${formatWindowLookupDetail(wlf)}，导致按回退窗口规划摘要请求时超出可用预算并已在发包前拦截。请检查模型的 resolveModelInfo 接口，或在插件配置 cordis.patch.yml 的 windowProviderMap（支持 "provider/model" 与 "provider/*"）或 windowFallback 中为该模型指定准确上下文窗口后重试。`;
    }
    if (localCap) {
      return '本地容量预检拒载（CONTEXT_WINDOW_EXCEEDED，localCapacityRejection）：摘要请求超出当前模型的上下文窗口与预留输出预算，已在发包前拦截；请缩小待压缩范围或检查模型窗口与预算配置。';
    }
    if (wlf && wlf.usedFallback !== false) {
      return `模型上下文窗口超限（CONTEXT_WINDOW_EXCEEDED）；同时检测到${formatWindowLookupDetail(wlf)}。请检查模型的实际上下文窗口，或在「设置 → 上下文压缩 → 上下文窗口与回退」或插件配置 cordis.patch.yml 的 windowProviderMap（支持 "provider/model" 与 "provider/*"）或 windowFallback 中覆盖配置。`;
    }
    return '模型上下文窗口超限（CONTEXT_WINDOW_EXCEEDED），当前请求超出模型可用上下文窗口。请缩小单批跨度或检查模型窗口与 maxTokens 配置。';
  }
  if ((code === 'SUMMARY_GROUP_TOO_LARGE' || code === 'COMPACTION_REQUEST_BUDGET_EXCEEDED') && wlf && wlf.usedFallback !== false) {
    return `本地容量预算不足（${code}）：${formatWindowLookupDetail(wlf)}，导致按回退窗口计算的请求预算无法容纳当前跨度。请检查模型的 resolveModelInfo，或在「设置 → 上下文压缩 → 上下文窗口与回退」或插件配置 cordis.patch.yml 的 windowProviderMap（支持 "provider/model" 与 "provider/*"）或 windowFallback 中指定正确窗口（热保存即生效）。`;
  }
  const allCauses=causes(error);
  if (
    code === 'COMPACTION_CAPACITY_BLOCKED' ||
    (code === 'COMPACTION_AUTOMATIC_BLOCKED' && codes.includes('COMPACTION_CAPACITY_BLOCKED'))
  ) {
    const hasCapMeta = (x) =>
      Number.isSafeInteger(x?.measuredTokens) ||
      Number.isSafeInteger(x?.targetTokens) ||
      Number.isSafeInteger(x?.messageBudgetTokens) ||
      Boolean(x?.capacityReason);
    const cap =
      allCauses.find((x) => x.code === 'COMPACTION_CAPACITY_BLOCKED' && hasCapMeta(x)) ??
      allCauses.find(hasCapMeta) ??
      allCauses.find((x) => x.code === 'COMPACTION_CAPACITY_BLOCKED') ??
      allCauses[0];
    const details = [];
    if (Number.isSafeInteger(cap?.measuredTokens)) details.push(`当前约 ${cap.measuredTokens} tokens`);
    if (Number.isSafeInteger(cap?.targetTokens)) details.push(`目标 <= ${cap.targetTokens} tokens`);
    if (cap?.capacityReason === 'over-message-budget' && Number.isSafeInteger(cap?.messageBudgetTokens)) {
      details.push(`消息硬预算 ${cap.messageBudgetTokens} tokens`);
    } else if (Number.isSafeInteger(cap?.thresholdTokens) && (cap?.capacityReason === 'over-threshold' || !Number.isSafeInteger(cap?.targetTokens))) {
      details.push(`触发线 ${cap.thresholdTokens} tokens`);
    }
    if (Number.isSafeInteger(cap?.retainedTailTokens) && Number.isSafeInteger(cap?.retainTokens)) {
      if (cap.retainTokens > 0 && cap.retainedTailTokens > cap.retainTokens * 1.5) {
        const overTokens = cap.retainedTailTokens - cap.retainTokens;
        const ratio = (cap.retainedTailTokens / cap.retainTokens).toFixed(1);
        details.push(
          `未压缩尾部保留区约占 ${cap.retainedTailTokens} tokens（保留预算 ${cap.retainTokens} tokens，超出目标预算约 ${overTokens} tokens / ${ratio}×）`,
        );
      } else {
        details.push(`未压缩尾部保留区约占 ${cap.retainedTailTokens} tokens（保留预算 ${cap.retainTokens} tokens）`);
      }
    } else if (Number.isSafeInteger(cap?.retainedTailTokens)) {
      details.push(`未压缩尾部保留区约占 ${cap.retainedTailTokens} tokens`);
    } else if (Number.isSafeInteger(cap?.retainTokens)) {
      details.push(`尾部保留区预算 ${cap.retainTokens} tokens`);
    }
    if (Number.isSafeInteger(cap?.committedChunks) && cap.committedChunks > 0) {
      details.push(`已提交 ${cap.committedChunks} 段摘要`);
    }
    if (cap?.capacityReason === 'reduction-target-not-met' && typeof cap?.minimumReductionRatio === 'number') {
      details.push(`最小压缩幅度 ${Math.round(cap.minimumReductionRatio * 100)}%`);
    }
    const detailText = details.length ? `（${details.join('，')}）` : '';
    const lookupNote = wlf && wlf.usedFallback !== false ? `同时检测到${formatWindowLookupDetail(wlf)}。` : '';
    const overTailAdvice =
      Number.isSafeInteger(cap?.retainedTailTokens) &&
      Number.isSafeInteger(cap?.retainTokens) &&
      cap.retainTokens > 0 &&
      cap.retainedTailTokens > cap.retainTokens * 1.5
        ? '建议优先检查近期超大消息或大工具输出；可执行 /compact --all（折叠尾部保留区），或在设置中适当调小 retainRatio / retainTokens（尾部保留区）、manualRetainRatio / manualRetainTokens（手动留尾）或 minimumReductionRatio（最小压缩幅度），也可在新会话中继续。'
        : '建议：执行 /compact --all（折叠尾部保留区），或在设置中适当调小 retainRatio / retainTokens（尾部保留区）、manualRetainRatio / manualRetainTokens（手动留尾）或 minimumReductionRatio（最小压缩幅度），也可在新会话中继续。';
    return `自动压缩后仍未达到目标容量或减幅要求（COMPACTION_CAPACITY_BLOCKED）${detailText}。${lookupNote}常见原因是尾部保留区或单组不可拆分工具输出占用过高。${overTailAdvice}`;
  }
  if(code==='busy')return busyExplanation(error);
  if(code==='SPAN_CHANGED'||code==='changed')return '压缩期间会话内容发生变化，本次替换已停止，请稍后重试。';
  if(code==='PROGRESS_FACT_CONFLICT')return '摘要与已有进度事实冲突，已按设置重试；未提交不合格摘要，原上下文保留。';
  if(/PROGRESS_SOURCE|PROGRESS_SELECTION/.test(code))return `进度事实的原始来源无法可靠核验（${code}），已停止本次压缩并保留原上下文。`;
  if(code==='CHECKPOINT_PRESERVED_UNREADABLE')return '无法解析历史检查点中的保留来源（CHECKPOINT_PRESERVED_UNREADABLE）。若当前会话曾使用 billion-context 等外部压缩插件，请先在界面点击「兼容转换为 Weave」（自动备份后迁移），再执行压缩。';
  if(code==='CONTINUATION_TOOL_GROUP_OPEN')return '当前会话尾部存在未闭合的工具调用组（CONTINUATION_TOOL_GROUP_OPEN），无法在工具调用中途执行续传压缩；请等待当前工具调用完成或修复工具配对后重试。';
  if(code==='ARCHIVE_SOURCE_INVALID')return '归档工具调用引用超出单次上限或无法核验（ARCHIVE_SOURCE_INVALID）；已停止提交并保留原上下文，建议分波压缩或通过兼容迁移归档旧历史。';
  if(code==='MEMORY_SOURCE_UNAVAILABLE'||codes.includes('MEMORY_SOURCE_UNAVAILABLE')){
    const memCause=allCauses.find(x=>x.code==='MEMORY_SOURCE_UNAVAILABLE')??{};
    const subReason=memCause.subReason??null;
    const ms=memCause.memorySource??null;
    const parts=[
      subReason?`subReason=${subReason}`:null,
      Number.isSafeInteger(ms?.seq)?`seq=${ms.seq}`:null,
      ms?.sourceKind?`sourceKind=${ms.sourceKind}`:null,
      ms?.blockTypes?`blockTypes=${JSON.stringify(ms.blockTypes)}`:null,
    ].filter(Boolean);
    const where=parts.length?`（MEMORY_SOURCE_UNAVAILABLE，${parts.join(', ')}）`:'（MEMORY_SOURCE_UNAVAILABLE）';
    if(['missing_event','sha_mismatch','non_user_source','missing_text'].includes(subReason)){
      return `记忆来源完整性校验未通过${where}：原始用户事件缺失、文本不可读、校验哈希不匹配或来源非原始用户消息，已停止压缩并保留原上下文。`;
    }
    return `记忆来源坐标或片段校验未通过${where}：常见于历史检查点与当前分句/坐标规则不匹配或局部投影存在歧义，已停止压缩并保留原上下文。`;
  }
  if(code==='BACKUP_RESTORE_UNAVAILABLE')return '当前宿主事务适配器不可用，无法在线挂载备份还原（BACKUP_RESTORE_UNAVAILABLE）。请完全关闭 DSH 后再执行离线还原。';
  if(code==='BILI_BACKUP_FAILED'||/^BACKUP_(?:VERIFICATION_FAILED|ENCODING_MISMATCH|RESTORE_INVALID|NOT_FOUND)$/.test(code))return `会话备份或校验未通过（${code}），已中止操作且未改动原会话文件。请检查磁盘空间、文件权限或编码匹配后重试。`;
  if(code==='BILI_MIGRATION_FAILED')return 'billion-context 会话兼容迁移未完成（BILI_MIGRATION_FAILED）。迁移前已创建的完整备份保留在本地，可根据提示还原。';
  if(code==='TOOL_PAIRING_BROKEN'||code==='TOOL_PAIRING_IMBALANCED'||(code==='UNKNOWN'&&typeof error?.message==='string'&&/tool-pairing balance/i.test(error.message)))return '检测到会话工具调用与结果配对失衡（TOOL_PAIRING_BROKEN），常见于外部插件局部折叠打断了 tool-call/tool-result；已停止压缩并保留原上下文，请先通过「兼容转换为 Weave」整体封装修复。';
  if(code==='UNSUPPORTED_REASONING_EFFORT'||codes.includes('UNSUPPORTED_REASONING_EFFORT'))return '摘要模型不支持当前推理强度参数（UNSUPPORTED_REASONING_EFFORT），自动降档后仍未成功。请前往「设置 → 摘要模型 → 摘要推理强度」设为 none 或该模型支持的档位后重试。';
  if(code==='CONSTRAINT_POLARITY_LOST'||codes.includes('CONSTRAINT_POLARITY_LOST')){
    const meta=extractConstraintMeta(error);
    const details=[meta.seq!==null?`seq=${meta.seq}`:null,meta.source?`source=${meta.source}`:null].filter(Boolean).join(', ');
    const where=details?`（${details}）`:'';
    const sourceHint=meta.nonUserSourceKinds.length>0?` ${formatNonUserSourceKindHint(meta.nonUserSourceKinds)}`:'';
    return `摘要未通过约束极性保留检查（CONSTRAINT_POLARITY_LOST${where}）。${sourceHint}为防止把禁止/要求改写成相反含义，即使关闭了 auditBlockOnLoss（auditBlockOnLoss: false），极性拦截仍会强制阻断提交；请先查看诊断中的 audit-reject 文件定位对应原话，若触发消息来自第三方消息桥接或非用户通道，可先按以下规范核对是否接入 extraReferenceSourceKinds / extraReferencePrefixes：${REFERENCE_PREFIX_RULES_HINT} 也可切换更稳定的摘要模型；如确为历史会话迁移中的不可变旧噪声且可接受跳过启发式内容审计，可临时设置 auditEnabled: false 完成迁移并立即恢复默认开启（auditInstructionProvenance 授权溯源、validateProgressFacts 进度事实校验与第 4 节（v2 近期原话锚点）逐字保留仍保持生效）。`;
  }
  const prov=extractProvenanceMeta(error);
  if(prov){
    const kindLabel=prov.kind==='untrusted-source'?'非可信注入或外部通道':prov.kind==='revoked'?'已被用户撤回的旧授权':'未匹配到用户原始授权';
    const lineDetail=prov.line?`；触发摘要句：「${prov.line}」`:'';
    const guidance=prov.kind==='untrusted-source'||prov.kind==='revoked'
      ? `此类命中（untrusted-source / revoked）属于强拦截，即使关闭 auditBlockOnLoss 或 auditProvenanceBlock 仍会阻断提交；请先查看诊断中的 audit-reject 文件核对实际命中来源与对应原话：仅当 audit-reject 显示命中源确实属于第三方外部桥接通道（非普通主对话）时，才需按规范配置 extraReferenceSourceKinds 或 extraReferencePrefixes（${REFERENCE_PREFIX_RULES_HINT}）；普通主对话用户请勿盲目填写该项，可改用更遵守边界的摘要模型或核对上下文后重试。`
      : '仅关闭 auditBlockOnLoss 不会跳过来源审计（provenance）；请查看诊断中的 audit-reject 文件核对是否需要改用更遵守边界的摘要模型，若确认为口语误报且仅需降级为警告，可在配置中设置 auditProvenanceBlock: false（对非可信来源与已撤回授权仍保持强拦截）。';
    return `摘要未通过指令来源审计（${code}，reason=provenance，类型=${kindLabel}［${prov.kind}］${lineDetail}）。${guidance}`;
  }
  if(code==='BILI_COEXISTENCE_CONFLICT'||codes.includes('BILI_COEXISTENCE_CONFLICT'))return '检测到 billion-context 插件仍在激活或与 Weave 并存，两个压缩插件同时拦截请求会引发代理冲突与上下文异常（BILI_COEXISTENCE_CONFLICT）。请先在插件管理页关闭/卸载 billion-context，检查供应商 baseUrl 已还原为直连地址，然后彻底重启一次 DSH 再重试；如刚才已在界面关闭过 billion-context，也请务必彻底重启 DSH 以清理残留内存钩子与代理端口。';
  if(code==='BILI_PROXY_CONFLICT'||codes.includes('BILI_PROXY_CONFLICT'))return '请求被本地 billion-context（bili）代理预检拦截并返回 413/preflight_compress_failed（BILI_PROXY_CONFLICT），继续重试仍会被同一本地代理拒回。请检查模型供应商设置中的 baseUrl 是否仍指向 127.0.0.1 / localhost 本地代理，先停用 billion-context、将供应商地址还原为直连上游并彻底重启一次 DSH；如需保留旧会话，重启后可通过 /compact migrate 或备份恢复迁移为 Weave 格式。';
  if(code==='SUMMARY_FOREIGN_BILI_FORMAT'||codes.includes('SUMMARY_FOREIGN_BILI_FORMAT'))return '摘要模型返回了旧版 billion-context（bili）折叠格式（<bili-snapshot> 或 [Compressed conversation section]），未生成 Weave 九节检查点（SUMMARY_FOREIGN_BILI_FORMAT）。请检查是否仍有残留的 bili 本地代理（127.0.0.1 / localhost）在拦截请求，或 Provider 的 baseUrl 尚未恢复为直连地址；停用 billion-context、还原 baseUrl 并彻底重启一次 DSH 后再重试。';
  if(code==='CONSTRAINT_LOST'){
    const meta=extractConstraintMeta(error);
    const sourceHint=meta.nonUserSourceKinds.length>0?` ${formatNonUserSourceKindHint(meta.nonUserSourceKinds)}`:'';
    if(meta.reason&&meta.reason!=='coverage'){
      const details=[`reason=${meta.reason}`,meta.seq!==null?`seq=${meta.seq}`:null,meta.source?`source=${meta.source}`:null].filter(Boolean).join(', ');
      return `摘要未通过要求保留检查（CONSTRAINT_LOST，${details}），未提交不合格摘要。${sourceHint}注意：auditBlockOnLoss: false 仅放宽覆盖率（coverage）漏写，不会放行数值/条件/范围/关系等冲突；请先查看诊断中的 audit-reject 目录定位具体 seq 原话，若触发消息来自第三方消息桥接或非用户通道，可按规范核对接入 extraReferenceSourceKinds / extraReferencePrefixes（${REFERENCE_PREFIX_RULES_HINT}）；若确为老会话历史迁移中的不可变旧噪声且明确接受跳过启发式内容审计，可临时设置 auditEnabled: false 完成迁移并立即恢复默认开启（auditInstructionProvenance 授权溯源、validateProgressFacts 进度事实校验与第 4 节（v2 近期原话锚点）逐字保留仍保持生效）。`;
    }
    return `摘要未通过要求保留检查（CONSTRAINT_LOST），未提交不合格摘要。${sourceHint}请先查看诊断中的 audit-reject 目录核对漏写或未覆盖的用户要求；若触发源属于第三方记忆或外部注入通道，也可对照 docs/ai-reference.md 核对 cordis.patch.yml 的 extraReferenceSourceKinds / extraReferencePrefixes 接入规范；若希望允许摘要优先落地，可在「设置 → 上下文压缩」中热关闭「要求保留审计拦截（auditBlockOnLoss: false）」（关闭后极性反转、授权溯源与进度事实仍强制拦截，第 4 节（v2 近期原话锚点）仍逐字保留近期用户原话），无需重启 DSH。`;
  }
  if(code==='NOTHING_TO_COMPACT'||codes.includes('NOTHING_TO_COMPACT'))return '当前可见上下文已完全或几乎完全落在近期尾部保留区及必须保留的用户要求之内，无进一步可有效缩减的跨度（NOTHING_TO_COMPACT），未发起摘要模型调用。如需强制折叠近期尾部保留区，可执行 /compact --all 或调低 manualRetainRatio / manualRetainTokens。';
  if(code==='CONTINUATION_REQUIREMENTS_TOO_LARGE'||codes.includes('CONTINUATION_REQUIREMENTS_TOO_LARGE'))return '常驻用户要求与固定上下文之和已超出续传（continuation）单页预算（CONTINUATION_REQUIREMENTS_TOO_LARGE），未删减任何历史或用户约束。请检查模型上下文窗口识别是否过小（可在「设置 → 上下文压缩 → 上下文窗口与回退」热调大 windowFallback / windowProviderMap），在合法范围内适当提高 continuationMaxBytes（4096–262144）/ continuationMemoryBytes（2048–24576），或精简超大粘贴式约束内容后再试。';
  const contTooLargeRow=allCauses.find(x=>x.code==='CONTINUATION_TOO_LARGE'&&x.throwSite);
  if(contTooLargeRow?.throwSite==='budget-arith-exhausted'){
    const topCapRow=allCauses.find(x=>x.partialCommit===true||Number.isSafeInteger(x.committedChunks))??contTooLargeRow;
    const nums=[
      Number.isSafeInteger(contTooLargeRow.retainedTokens)?`retainedTokens=${contTooLargeRow.retainedTokens}`:null,
      Number.isSafeInteger(contTooLargeRow.reductionTarget)?`reductionTarget=${contTooLargeRow.reductionTarget}`:null,
      Number.isSafeInteger(contTooLargeRow.available)?`available=${contTooLargeRow.available}`:null,
      Number.isSafeInteger(contTooLargeRow.thresholdTokens)?`thresholdTokens=${contTooLargeRow.thresholdTokens}`:null,
      Number.isSafeInteger(contTooLargeRow.archivedTokens)?`archivedTokens=${contTooLargeRow.archivedTokens}`:null,
    ].filter(Boolean).join(', ');
    const numText=nums?`（CONTINUATION_TOO_LARGE，throwSite=budget-arith-exhausted，${nums}）`:'（CONTINUATION_TOO_LARGE，throwSite=budget-arith-exhausted）';
    const commitNote=Number.isSafeInteger(topCapRow?.committedChunks)&&topCapRow.committedChunks>0
      ?`前 ${topCapRow.committedChunks} 块已安全提交，无需更换摘要模型。`
      :(topCapRow?.partialCommit?'部分已压缩块已安全提交，无需更换摘要模型。':'无需更换摘要模型。');
    return `受保留上下文与目标降幅的算术预算不足，尚未发起本块摘要请求${numText}：remaining retainedTokens 与规划目标 reductionTarget 之间可用差额不足（available <= 0）。${commitNote}建议在「设置 → 上下文压缩」适当调小 minimumReductionRatio（最小压缩幅度）或 retainRatio（尾部保留比例），或在必要时执行 /compact --all 后重试。`;
  }
  if(contTooLargeRow?.throwSite==='continuation-preflight-budget'){
    return '发请求前预检超出续传单页预算，未发起摘要请求（CONTINUATION_TOO_LARGE，throwSite=continuation-preflight-budget）。常驻用户约束或工作笔记预算占满单页额度，无需更换摘要模型；可在设置中适当提高 continuationMaxBytes（或调小 retainRatio / 核对 windowFallback）。';
  }
  if(/CONSTRAINT|COVERAGE|AUDIT|RETIRED_MEMORY/.test(code))return `摘要未通过要求保留检查（${code}），未提交不合格摘要。`;
  if(/STRUCTURE|EMPTY_SUMMARY|SUMMARY_INVALID|NOT_SMALLER|TOO_LARGE|MAX_TOKENS/.test(code))return `摘要格式、长度或压缩效果未通过检查（${code}），未提交不合格摘要。`;
  if(codes.some(c=>/^(?:STATE_LOCKED|CONTINUATION_PROGRESS_LOCKED)$/.test(c))){
    const storageRow=allCauses.find(x=>x.storageTarget||x.syscall);
    const loc=storageRow?.storageTarget?`（目标=${storageRow.storageTarget}）`:'';
    return `进程锁冲突，未能获取独占写入锁（${code}${loc}）：通常因另一工作线程/窗口仍在执行压缩或恢复任务；已安全退出且未改动上下文，请检查存储状态后重试。`;
  }
  if(codes.some(c=>/^(?:EPERM|EACCES|EBUSY)$/.test(c))){
    const storageRow=allCauses.find(x=>x.storageTarget||x.syscall);
    const meta=[storageRow?.syscall?`syscall=${storageRow.syscall}`:null,storageRow?.storageTarget?`target=${storageRow.storageTarget}`:null].filter(Boolean).join(', ');
    const where=meta?`（${code}，${meta}）`:`（${code}）`;
    return `文件句柄被杀软、系统索引或并发句柄短暂占用（EPERM/EACCES/EBUSY）${where}，重试后仍无法完成原子替换。已安全保留原有磁盘文件与当前上下文表面，未更新表面。`;
  }
  if(codes.some(c=>/CONTINUATION_(PROGRESS|PERSIST)|ARCHIVE|STATE_(?:UNAVAILABLE|INVALID)|ENOSPC|EIO/.test(c)))return `压缩进度或历史记录无法可靠读取、保存（${code}）。已停止自动重试，请检查存储状态。`;
  const status=causes(error).find(x=>x.httpStatus)?.httpStatus;
  if(status===401||status===403||/AUTH|CREDENTIAL|PERMISSION/.test(code))return `摘要服务拒绝访问（${status??code}），请检查凭据或权限。`;
  if(codes.some(c=>/^(?:TRANSPORT|ECONNRESET|EPIPE|UND_ERR_SOCKET|STREAM_INTERRUPTED|STREAM_ERROR)$/.test(c)))return `摘要服务连接或响应流中断（${code}），本次压缩未完成。请查看诊断中的尝试次数和用量。`;
  if(code==='CORDIS_CONTEXT_ERROR'||codes.includes('CORDIS_CONTEXT_ERROR')){
    const c=allCauses.find(x=>x.code==='CORDIS_CONTEXT_ERROR');
    const sub=c?.subReason??'';
    const frameDetail=c?.pluginFrame?`；位置=${c.pluginFrame}`:'';
    if(sub.startsWith('cordis_missing_inject:')){
      const prop=sub.slice('cordis_missing_inject:'.length);
      return `插件运行期上下文访问受限（CORDIS_CONTEXT_ERROR，读取未声明注入的属性 "${prop}"${frameDetail}）：通常源于插件与当前 DSH/Cordis 上下文隔离版本不兼容，已中止压缩并保留原上下文。请查看诊断日志或反馈位置详情以便排查。`;
    }
    if(sub.startsWith('cordis_missing_provide:')){
      const prop=sub.slice('cordis_missing_provide:'.length);
      return `插件运行期上下文写入受限（CORDIS_CONTEXT_ERROR，写入未声明提供的属性 "${prop}"${frameDetail}）：已中止压缩并保留原上下文。`;
    }
    if(sub.startsWith('cordis_inactive_service:')||sub==='cordis_inactive_effect'){
      return `插件运行期上下文处于非激活状态（CORDIS_CONTEXT_ERROR，${sub}${frameDetail}）：已中止压缩并保留原上下文，请重试或在重载 DSH 后再试。`;
    }
    return `插件运行期上下文异常（CORDIS_CONTEXT_ERROR${frameDetail}）：已中止压缩并保留原上下文。`;
  }
  if(code==='UNKNOWN'){
    const u=allCauses.find(x=>x.code==='UNKNOWN'&&(x.pluginFrame||x.safeDetail))??allCauses[0];
    const clues=[u?.pluginFrame?`位置=${u.pluginFrame}`:null,u?.safeDetail?`特征=${u.safeDetail}`:null].filter(Boolean).join('，');
    if(clues)return `压缩未完成（UNKNOWN，${clues}）。请根据诊断记录检查摘要服务或当前会话状态。`;
  }
  return `压缩未完成（${code}）。请根据诊断记录检查摘要服务或当前会话状态。`;
}
export function diagnosticText(errorOrReceipt) {
  const r=errorOrReceipt?.id && errorOrReceipt?.status ? errorOrReceipt : diagnosticFor(errorOrReceipt);
  if(!r)return '';
  const count=r.attempts>0?`本次记录 ${r.attempts} 次摘要请求尝试。`:'';
  const audit=r.auditWriteFailures>0?`另有 ${r.auditWriteFailures} 份详细审计记录保存失败。`:'';
  return `${count}诊断编号：${r.id}。${r.status==='saved'?`诊断日志：${r.path}。`:`诊断日志保存失败（${r.writeError}），请保留本条提示；错误码：${r.code}，阶段：${r.stage}。`}${audit}提交日志是可选的，相关日志通常能更快定位问题；日志或关联审计材料可能含私人路径、模型标识及对话内容，分享前请检查并脱敏。AI 脱敏也可能遗漏隐私。`;
}

export class FailureDiagnostics {
  constructor(storageRoot,{timeoutMs=2000,onFailureReceipt=null}={}){this.root=join(storageRoot,'diagnostics');this.commands=new WeakMap();this.commandTelemetry=new WeakMap();this.timeoutMs=timeoutMs;this.onFailureReceipt=typeof onFailureReceipt==='function'?onFailureReceipt:null;}
  forCommand(session,id){return session && id ? this.commands.get(session)?.get(id)??null : null;}
  telemetryForCommand(session,id){return session && id ? this.commandTelemetry.get(session)?.get(id)??null : null;}
  remember(session,id,receipt){
    if(!session||typeof session!=='object'||typeof id!=='string'||!id)return;
    let map=this.commands.get(session);if(!map)this.commands.set(session,map=new Map());
    map.set(id,receipt);while(map.size>16)map.delete(map.keys().next().value);
  }
  rememberTelemetry(session,id,rawTelemetry){
    if(!session||typeof session!=='object'||typeof id!=='string'||!id)return;
    const clean=sanitizeCompactionTelemetry(rawTelemetry);
    if(!clean)return;
    let map=this.commandTelemetry.get(session);if(!map)this.commandTelemetry.set(session,map=new Map());
    map.set(id,clean);while(map.size>16)map.delete(map.keys().next().value);
  }
  async run(session,context,operation){
    const parent=scopes.getStore();
    if(!context?.detached&&parent?.owner===this&&parent.session===session)return operation();
    const scope={owner:this,session,id:randomUUID(),context,startedAt:new Date().toISOString(),attempts:[],totalAttempts:0,omittedAttempts:0,hadFailure:false,auditReports:[],pendingAudits:[],windowLookupFailure:null};
    if(context.commandId){this.commands.get(session)?.delete(context.commandId);this.commandTelemetry.get(session)?.delete(context.commandId);}
    return scopes.run(scope,async()=>{
      try {
        const result=await operation();
        if(!scope.terminal&&(scope.hadFailure||scope.attempts.some(x=>x.outcome==='failed')||scope.auditFallback?.used))await this.write(scope,null,'recovered');
        return result;
      }catch(error){
        if(context.signal?.aborted||['ABORTED','cancelled'].includes(error?.code)||error?.name==='AbortError')throw error;
        const receipt=await this.capture(session,error,context);
        this.remember(session,context.commandId,receipt);
        throw error;
      }
    });
  }
  async capture(session,error,context={}){
    const existing=diagnosticFor(error);
    if(existing){
      try{this.onFailureReceipt?.(session,existing,error);}catch{}
      return existing;
    }
    const active=scopes.getStore();
    const reuseActive=active?.owner===this&&active.session===session&&(!context?.detached||active.context===context);
    const scope=reuseActive?active:{owner:this,session,id:randomUUID(),context,startedAt:new Date().toISOString(),attempts:[],totalAttempts:0,omittedAttempts:0,hadFailure:false,auditReports:[],pendingAudits:[],windowLookupFailure:null};
    scope.terminal=true;
    const receipt=await this.write(scope,error,'failed');
    if(error&&typeof error==='object')receipts.set(error,receipt);
    this.remember(session,context.commandId??scope.context.commandId,receipt);
    try{this.onFailureReceipt?.(session,receipt,error);}catch{}
    return receipt;
  }
  async write(scope,error,outcome){
    let timer;
    const rawFallbackCode = safeCode(error?.failureCode??error?.code);
    const fallbackCode = rawFallbackCode==='UNKNOWN' ? (classifyRuntimeError(error)?.code ?? 'UNKNOWN') : rawFallbackCode;
    const wlf = scope.windowLookupFailure ?? extractWindowLookupFailure(error) ?? sanitizeWindowLookupFailure(scope.context?.reportContext?.windowLookupFailure);
    const fallback={id:scope.id,status:'failed',writeError:'DIAGNOSTIC_TIMEOUT',code:fallbackCode,
      stage:error?.compactionStage==='commit'?'commit':'preflight-or-summary',attempts:scope.totalAttempts,auditWriteFailures:scope.auditReports.filter(x=>!x.saved).length,
      explanation:error?failureExplanation(error, wlf, scope.attempts):'摘要重试后完成。'};
    try{return await Promise.race([this._write(scope,error,outcome),new Promise(resolve=>{timer=setTimeout(()=>resolve(fallback),this.timeoutMs);})]);}
    catch{return {...fallback,writeError:'DIAGNOSTIC_ERROR'};}
    finally{clearTimeout(timer);}
  }
  async _write(scope,error,outcome){
    // All audit tasks settle before we claim their files are available. They
    // already catch disk errors; diagnostics never change the compaction verdict.
    await Promise.allSettled(scope.pendingAudits);
    const chain=causes(error),stage=['summary','commit','persistence'].includes(error?.compactionStage)?error.compactionStage:'preflight-or-summary';
    const topFailureKind = error ? classifyFailureKind(chain, { requestStarted: scope.attempts.some((a) => a?.requestStarted) }) : null;
    const wlf = scope.windowLookupFailure ?? extractWindowLookupFailure(error) ?? sanitizeWindowLookupFailure(scope.context?.reportContext?.windowLookupFailure);
    const committedChunks = Array.isArray(error?.compactionIds) ? error.compactionIds.length : null;
    const partialCommit = error?.partialCommit === true || (committedChunks !== null && committedChunks > 0);
    const retryable = typeof error?.retryable === 'boolean'
      ? error.retryable
      : (partialCommit ? error?.causeCode !== 'RECOVERY_REQUIRED' && chain[0]?.code !== 'RECOVERY_REQUIRED' : undefined);
    const payload={kind:'compaction-weave/failure-diagnostic',version:2,pluginVersion:PLUGIN_VERSION,id:scope.id,outcome,
      startedAt:scope.startedAt,endedAt:new Date().toISOString(),sessionHash:hashId(scope.session?.id),commandHash:hashId(scope.context.commandId),trigger:safeCode(scope.context.trigger),stage,
      ...(topFailureKind?{failureKind:topFailureKind}:{}),
      context:safeContext(scope.context.reportContext, wlf),measurements:scope.measurements??null,
      errors:chain,attempts:scope.attempts,totalAttempts:scope.totalAttempts,omittedAttempts:scope.omittedAttempts,auditReports:scope.auditReports,
      auditFallback:scope.auditFallback??null,
      retryLimit:error?.summaryAttemptLimit??null,committedChunks,
      ...(partialCommit?{partialCommit:true,retryable:Boolean(retryable)}:{}),
      sharing:{optional:true,mayContainPrivateMetadata:true,relatedAuditMayContainConversationText:true,automaticRedactionGuaranteed:false}};
    const receipt={id:scope.id,status:'failed',code:chain[0]?.code??'UNKNOWN',stage,
      ...(topFailureKind?{failureKind:topFailureKind}:{}),
      attempts:scope.totalAttempts,auditWriteFailures:scope.auditReports.filter(x=>!x.saved).length,
      ...(partialCommit?{partialCommit:true,retryable:Boolean(retryable),...(committedChunks!==null?{committedChunks}:{})}:{}),
      explanation:error?failureExplanation(error, wlf, scope.attempts):'摘要重试后完成。'};
    const trimPayloadToBudget = () => {
      let json = JSON.stringify(payload, null, 2) + '\n';
      if (Buffer.byteLength(json) <= MAX_BYTES) return json;
      payload.truncatedForSize = true;
      while (payload.attempts.length > 0 && Buffer.byteLength(json) > MAX_BYTES) {
        payload.attempts.shift();
        payload.omittedAttempts += 1;
        json = JSON.stringify(payload, null, 2) + '\n';
      }
      while (payload.auditReports.length > 1 && Buffer.byteLength(json) > MAX_BYTES) {
        payload.auditReports.shift();
        json = JSON.stringify(payload, null, 2) + '\n';
      }
      return json;
    };
    const file=join(this.root,`${Date.now()}-${scope.id}.json`),temporary=file+'.tmp';let handle;
    try{
      const text=trimPayloadToBudget();if(Buffer.byteLength(text)>MAX_BYTES)throw Object.assign(new Error('report limit'),{code:'REPORT_TOO_LARGE'});
      await mkdir(this.root,{recursive:true,mode:0o700});handle=await open(temporary,'wx',0o600);await handle.writeFile(text,'utf8');await handle.sync();await handle.close();handle=null;await rename(temporary,file);
      receipt.status='saved';receipt.path=file;
      // Never delete foreign files; count and prune only our completed reports.
      try{const entries=await readdir(this.root);const files=[];for(const name of entries)if(/^\d+-[0-9a-f-]{36}\.json$/.test(name))files.push({name,time:(await stat(join(this.root,name))).mtimeMs});files.sort((a,b)=>b.time-a.time||b.name.localeCompare(a.name));for(const old of files.slice(MAX_REPORTS))if(old.name!==file.split(/[\\/]/).at(-1))await rm(join(this.root,old.name),{force:true});}catch{}
    }catch(e){receipt.writeError=safeCode(e?.code);try{await handle?.close();await rm(temporary,{force:true});}catch{}}
    return receipt;
  }
}
