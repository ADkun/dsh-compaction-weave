# Troubleshooting

[简体中文](../troubleshooting.md) · [English](troubleshooting.md)

## When a summary fails

When a summary request times out or fails validation, Weave retries automatically according to your settings. By default, the initial request can be followed by up to 2 retries, and validation failure details are fed back to the summary model on subsequent attempts.

If all attempts are exhausted, the conversation displays the failure reason and the path to the diagnostic file. Uncommitted original context remains intact in the conversation, and any completed continuation pages are saved on disk for later resumption.

| Failure | Next step |
| --- | --- |
| Timeout or interrupted stream | Check the provider connection and adjust timeout or retry settings; already-committed chunks and a resumable checkpoint are preserved (error objects expose structured fields `partialCommit: true`, `committedChunks`, `compactionIds`, `remainingSeqsCount`, `retryable`, and `causeCode` so callers need not parse error strings) so the next message, **Resume**, or `/compact resume` continues from where it stopped |
| Paused, crashed, or unwanted resumable checkpoint | Click **Pause** in the progress card or run `/compact cancel` (user cancellation preserves `error.code === 'cancelled'`) to stop cleanly without rolling back committed chunks (if any chunk already committed, the error also carries `partialCommit: true`, `committedChunks`, `compactionIds`, `remainingSeqsCount`, and `retryable: true`); after a crash, Weave closes any orphan lock before reopening the session and marks progress resumable. Ordinary interruptions auto-resume before your next message or via **Resume** / `/compact resume`; if compaction settings or policy changed since interruption, automatic pre-step resume intentionally pauses (`CONTINUATION_PENDING_POLICY_CHANGED`) instead of silently discarding paid pages or resetting the call budget, waiting for explicit **Resume**, `/compact`, or `/compact discard`; `paused_budget` and `paused_failure` checkpoints wait for explicit **Resume** / `/compact` or **Discard** / `/compact discard` without blocking normal chat (full-session backups remain untouched) |
| Rate limits (HTTP 429), slow summaries, or `UNSUPPORTED_REASONING_EFFORT` | Defaults use `summaryConcurrency: 2` and `summaryReasoningEffort: 'auto'` (caps active thinking to `low` on non-Anthropic routes, inherits on same-route Anthropic to preserve caches, and stays off when session thinking is disabled), automatically dropping concurrency to 1 with cooldown on HTTP 429; explicit thinking levels (`low` / `minimal` / `medium` / `high` / `xhigh` / `max`) also step down the ladder and omit the parameter automatically when unsupported. If a model still rejects it, set `none` or a supported level in **Settings → Context Compaction (Weave) → Summary reasoning effort** |
| Incomplete structure or truncated output | Increase `maxTokens` or choose a model better suited to long structured summaries |
| Requirement, polarity, or provenance check failed (`CONSTRAINT_LOST` / `CONSTRAINT_POLARITY_LOST` / `reason=provenance`) | `0.8.0` physically removed free-prose regex heuristics and eliminated historical narrative / file-size false positives (Issue `#37`), enforcing deterministic switches, `--flag`s, exact scalars/units, hard polarity, and provenance redlines. Check the surfaced `source.kind`, `untrusted-source`/`revoked`/`missing-source`, offending sentence, and `auditReports` / `audit-reject/` records: for third-party plugin blocks (e.g., `source.kind="memory-surface"`), add `extraReferenceSourceKinds: ["memory-surface"]` (or `extraReferencePrefixes`). `auditBlockOnLoss: false` relaxes pure `coverage` losses **only** and never bypasses polarity reversals, scalar conflicts, or provenance redlines (`auditProvenanceBlock: false` relaxes `missing-source` only). On ultra-large legacy migrations (`> 5M tokens`), temporarily set `auditEnabled: false` to migrate and **restore `true` immediately afterwards** |
| Auto-compaction tripped circuit breaker (`COMPACTION_STOPPED`) | The composer dock shows the root error code, diagnostic ID, and large-context billing warning: use **Retry compaction** after adjusting model/settings (success clears `stopped`, failures, and bypass), or under `confirm` / `degrade` (`pressureBreakerAction`) use the 2-step confirmation to continue chatting within the hard request budget (you can click **Restore block** or **Copy diagnostics** anytime). `RECOVERY_REQUIRED`, pending continuations, and `total >= messageBudgetTokens` never bypass |
| Weave silently fails to mount alongside `dsh-world` | When `dsh-world` replaces compaction (`compactionSwapped` / `dsh-world/compaction`), `@deepseek-ai/dsh-compaction-basic` is swapped out so Weave does not mount. In preset mode, click **概览 → 会话预设 → 还原 DSH 预设** in the World Console; in non-preset mode, set `replaceCompaction: false` (`dsh-world` diary, `memory_find`, and memory injection stay intact), and configure `extraReferenceSourceKinds` / `extraReferencePrefixes` if needed—see [Configuration](configuration.md) |
| `missing-window` fallback, 1M wave chunking, or oversized tool group | When an adapter returns `{}` without window metadata and misses `windowProviderMap`, Weave falls back to `windowFallback` (`200000`), emits one deduplicated log per `session + route`, adds a short fallback suffix to `/compact`, and surfaces `missing-window` plus configuration guidance in diagnostics and `CONTEXT_WINDOW_EXCEEDED` / `SUMMARY_GROUP_TOO_LARGE` errors (isolating secondary lookup diagnostics away from primary capacity). Starting in `v0.8.1` (Issue `#36` Tier 3), in addition to `cordis.patch.yml`, you can hot-edit `windowFallback` and `windowProviderMap` exact keys or explicit `provider/*` wildcards directly in **Settings → Context Compaction (Weave) → Context Window & Fallback** (`*`, `*/*`, and partial globs are rejected):<br>`windowProviderMap:`<br>`  "anthropic/*": 200000`<br>`  "anthropic/claude-opus-4": 1000000`<br>Note: `160k` / `48`-user-message rolling wave caps on 1M-scale windows (`thresholdTokens > 160000`) are intentional anti-explosion chunking guards (normal `<= 160k` windows no longer hit premature `48`-message splits) |
| Continuation call budget exhausted | Resolve the reported cause, then run `/compact` to grant a fresh call budget for remaining pages |
| Migrating from `billion-context` or encountering legacy fold blocks | When replacing the official compaction row, Weave automatically strips stale `disabled: true` left by prior gates/patches and warns if `auto: false` was inherited (remove `auto: false` from your profile patch or set `engine.auto: true` to re-enable auto-compaction). Existing `billion-context` / `billion-context-dsh` sessions can be converted via the conditional **Convert to Weave** button in the progress card or `/compact migrate`; Weave creates and SHA-256 verifies a raw-byte full-session backup beforehand. Use **Restore backup** or `/compact backups` / `/compact restore [backupId]` to roll back (open sessions lock writes and restore atomically when reopened or after reloading DSH; concurrent restore attempts or restores overlapping active compaction/migration are safely refused with `busy` / `STATE_LOCKED` to prevent state or backup corruption) |
| Foreground modal or error about `billion-context` coexistence / local proxy `413` (`BILI_COEXISTENCE_CONFLICT` / `BILI_PROXY_CONFLICT` / `preflight_compress_failed`) | Open Plugin Manager and disable or uninstall `billion-context` (`billion-context-dsh`), restore any model provider `baseUrl` still pointing to bili's `127.0.0.1` / `localhost` loopback proxy back to the direct upstream endpoint, and **fully restart DSH** (even if toggled off in the UI, a full restart is required to clear in-memory hooks and local proxy listeners). Genuine direct upstream HTTP `413` / `model window` errors are routed cleanly through overflow compaction / effective Snip rescue |
| Recovery or write-quarantine notice | Keep the transaction journal and `.rollback` backup in storage, restart DSH, and inspect the recovery outcome |
| Host compatibility or private method check notice | Verify that your DSH version falls within `>=0.2.2-rc.1 <1.0.0-0` (native atomic commits are verified on `0.2.2-rc.1`, `0.2.2-rc.2`, `0.2.2-rc.3`, and `0.2.3-alpha.2`); with default `strictHostFingerprints: false`, minor host updates changing private persistence internals emit a one-time notice and fall back to public `Session.append(replace)` + `sessions.flush()` when no unrecovered `.rollback`/`.tail` atomic journal exists, whereas `strictHostFingerprints: true` or unrecovered atomic journals block compaction and retain recovery files |
| DSH Desktop `0.2.3-alpha.2+` Settings RPC returns `403 missing origin refused` or `403 owner role required` | Upgrade to `0.7.0` and fully restart DSH so both `hostPeer` admission and the process-level `x-weave-rpc-token` fallback are active (restoring desktop RPCs when `Origin`/`Sec-Fetch-Site` headers are stripped; if a stale window hits `403` after token rotation, reload the DSH window); non-owner shared sessions (e.g. `share-viewer`) are intentionally rejected with `403 owner role required` |
| Settings or composer Dock banner shows another engine is active (`engineActive` warning) or a preset ships its own compaction engine | Weave is designed solely to take over `@deepseek-ai/dsh-compaction-basic`: **never** mix Weave with another compaction plugin or local compaction proxy (e.g., `billion-context`). On third-party presets that provide their own compaction engine without `@deepseek-ai/dsh-compaction-basic`, Weave automatically yields (leaving both the preset's engine and `/compact` untouched, effectively disabling Weave on that preset). **Any issue caused by multi-plugin mixing, failing to fully restart DSH, or running inside a third-party preset's own compaction engine is unsupported and will not be accepted** |

## False rejections and phrasing boundaries

`PROGRESS_FACT_CONFLICT` indicates a contradiction between explicit `key: value` structured progress assertions in the candidate summary (`*Count`, `*Completed`, `*Generated`, `*Passed`, `*Failed`, `*Path`, `*State`, `*Status`, and `nextAction`) and the latest source claim in that same scope (for example turning a known count into `null`, or citing an old `seq` value as the current state). General diagnostic files record the error code, stage, attempt outcomes, effective settings, input estimates, and `auditReports` references without storing source sequence numbers, user excerpts, or candidate summary prose; `audit-reject/` snapshots record `summaryChars`, `trigger`, and `audit` fields (`coverageThreshold`, `softCoverageCount`, `auditFallbackSkippedReason`, `lostCount`, and `lost`) alongside source sequences and excerpts for direct triage.

Source isolation relies on host event channels and explicit XML boundaries to separate real user commands from external reference material (tool outputs and runtime context are treated purely as reference data; if you paste long third-party text inside your own user turn, wrapping it in `<quoted_text>...</quoted_text>` or fenced code blocks keeps it clearly separated). Default `auditCoverageScope: 'recent'` scopes coverage checks to the active retention window and newly compacted turns (preventing coverage gridlock when migrating giant legacy sessions), while `0.8.0` also removed `lib/audit-verifier.js` and brittle prose regexes that triggered false positives on historical file-size snapshots (Issue `#37`). All deterministic conflict redlines (`polarity`, switches, `--flag`s, exact scalars/units, `provenance`) stay globally enforced, and eligible coverage gaps fall back immediately via bounded reconstruction or `<pinned-source-rules>`. If a summary matches the latest source state cleanly yet is still rejected, please open an Issue with a minimal excerpt, the error code, and model details.

### Third-party memory & external bridge self-check

If `audit-reject/` shows the blocked source message was injected by a third-party memory or bridge plugin rather than user input (see [AI Assistant & Memory Plugin Reference](ai-reference.md) for the full 3-step decision tree and built-in allowlists):

| What `audit-reject/` shows | Config / fix | Guardrail |
| --- | --- | --- |
| Dedicated third-party `source.kind` (e.g. `memory-surface`) | Add to `extraReferenceSourceKinds` | Never add `'user'` or `'compact-checkpoint'` |
| Empty/`'user'` `source.kind` AND memory owns an entire standalone text block | Add to `extraReferencePrefixes` | Exact literal `trimmed.startsWith` (2–200 chars, not regex/wildcard, avoid short prefixes) |
| Memory is concatenated with real user prose inside the same text block | **Do NOT use `extraReferencePrefixes`** | Wrap memory in `<untrusted_reference>...</untrusted_reference>`, split blocks, or assign a dedicated `source.kind` |

Configure in the profile's `cordis.patch.yml` (not exposed in Settings UI):

```yaml
- id: compaction-weave-gate
  name: dsh-compaction-weave
  config:
    mode: replace
    engine:
      extraReferenceSourceKinds:
        - memory-surface
      extraReferencePrefixes:
        - "[MemX Retrieved Context]"
```

## Diagnostic files

By default, plugin data is stored under:

```text
<DSH_HOME>/storages/dsh-compaction-weave/
```

- `diagnostics/`: uses an allowlist of metadata fields to record the failure stage, error code, per-attempt outcomes, timing, returned usage, effective settings, input estimates, sanitized `windowLookupFailure` (including background `session-memory` lookup fallbacks on failure, without emitting noisy `outcome: "recovered"` diagnostics on zero-failure `accepted-after-reconstruction` runs), continuation progress, and linked `auditReports` references, without source sequence numbers, conversation excerpts, or candidate prose. Routing fields under `context` reflect configured session and summary routing rather than the final responder model name; `actualDshVersion` is recorded as `null` when the running host version is not reliably collected (you can note your actual version manually when troubleshooting or reporting issues), while `supportedDshVersion` records the declared host compatibility range string (`">=0.2.2-rc.1 <1.0.0-0"`).
- `audit-reject/`: stores candidate summaries rejected by requirement or progress checks along with `summaryChars`, `trigger`, `audit` (`coverageThreshold`, `softCoverageCount`, `auditFallbackSkippedReason`, `lostCount`, `lost`), audited text, source sequence numbers, and source excerpts, referenced from `auditReports` in the diagnostic file.
- `sessions/`: stores archived original history events and attachments organized by session.
- `backups/`: stores SHA-256 verified raw-byte full-session backups created before compatibility conversion (preserving exact `.v4.jsonl.zstd` / `.v4.jsonl` encoding), armed `pending-restore.json` markers, and pre-restore safety copies without writing any foreign files into DSH's session directory.
- `state/`: persists per-session circuit-breaker counters, observed safe window bounds, and resumable state (protected by SHA-256 checksums and worker-safe file locks).
- `journal/`: stores transactional replacement progress journals, file locks, and recovery state records.
- `continuation-progress/`: persists accepted pages, source digests, and call ledgers for paused chunks or backend continuation paging.
- `session-memory/`: created under default `sessionMemoryMode: 'jit'` (once effective capacity reaches `90%` and Stage-1 is insufficient) or `'continuous'`; stores rolling background pre-warm summaries and per-cycle billing fuse counters (never written when explicitly set to `'off'` or `cost-control`).
- `gate-receipts.jsonl`: bounded rolling log (`256 KiB` cap) recording startup slot-rewrite and disable-flag strip counts `{ rewritten, strippedDisabled, inheritedAutoFalse }` without persisting sibling plugin configuration objects.
- `summary-config.json`: stores all hot-reloaded Settings-page options (summary provider/model, output limit, trigger/reduction ratios, retries, concurrency, reasoning effort, CJK weight, idle threshold, audit scope/blocking/fallback/breaker policy, layered compaction toggles, file re-injection, image/archive watermarks, and custom reference prefixes).

Start with the diagnostic file path shown in the conversation notice for that operation. Before sharing files publicly, note that `audit-reject/` records and session excerpts contain original user prompts and candidate prose, and should be reviewed and redacted first. Persisted directories and files under `sessions/`, `audit-reject/`, and `journal/` are created with `0700` / `0600` modes on POSIX (macOS/Linux); on Windows, permissions follow Node.js file permission semantics without external ACL tooling.

## Common summarization stream failures (zero-text reasoning / tool calls)

- **Zero-text reasoning exhaustion (`SUMMARY_TIMEOUT` / `EMPTY_SUMMARY` / `PI_AI_ERROR` with `textChars = 0`)**: When a summarization model spends its output budget or deadline purely in internal reasoning without emitting summary text, Weave triggers at most one combined self-healing retry on the same route (lowering `reasoningEffort`, raising `maxTokens` with request-local capacity verification, extending the active stream deadline with a 60s no-progress stall timer, and appending a trailing reasoning-brake hint), caching route hints (60 min TTL, max 128 routes) only after validation passes; foreground single-span paths may run at most one `stripUnsignedReasoning: true` `reselect` decompression fallback. Inspect `attempts[].effort`, `usage.reasoningTokens`, and the diagnostic explanation, or set `summaryReasoningEffort` to `none` or `low`.
- **Tool call attempted without summary text (`SUMMARY_TOOL_CALL`)**: Caught before completion, recorded in a 30 min route isolation cache, and retried with deterministic text flattening of historical `tool-call` / `tool/result` blocks plus simultaneous removal of `tools` and `toolHistory`, without poisoning prefix KV `cacheHealth`.

## Open an Issue

If you run into errors, degraded reply quality after compaction, or forgotten requirements or progress, please [open an Issue](https://github.com/NightFrost42/dsh-compaction-weave/issues/new/choose) using the English or Chinese template.

Diagnostic files and logs are optional. For errors, you can attach a reviewed copy of the diagnostic file linked in chat and note the actual DSH version you are running; for quality or memory issues, include the relevant requirement and minimal conversation excerpts before and after compaction. See [Reporting issues and redacting logs](feedback.md) for privacy guidance and redaction instructions.

## Update or uninstall

To update a local package in Desktop, uninstall the existing Weave package on the Plugins page, install the new package via “Add plugin,” and restart DSH. Archives and summary settings in the independent storage directory are preserved.

For a command-line profile, stop the profile before upgrading from npm or a local `.tgz` package, or removing it:

```bash
dsh plugin --profile web add dsh-compaction-weave
dsh plugin --profile web add /absolute/path/dsh-compaction-weave-0.8.1.tgz
dsh plugin --profile web remove dsh-compaction-weave
```

Start the profile again afterwards.
