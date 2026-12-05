# Architecture

[简体中文](../architecture.md) · [English](architecture.md)

For the user-facing explanation, worked examples, static diagrams, and guarantee boundaries, read [Compaction principles](principles.md). This page provides code navigation.

## From history to the next step

Weave runs during DSH session maintenance:

1. Measure the visible messages (`engine/routing-budget.js` applies unidirectional bounded BPE drift calibration from observed usage and deduplicates inclusive `cacheReadTokens` to prevent double counting) and, when archives, history lookup tools, and `observationMaskingEnabled` are enabled (with no pending continuation), use hysteretic Stage-1 cleanup (`observation-mask.js` / `microcompact.js`) to fold older large non-error tool outputs outside the hot tail into archived head/tail previews—protecting unread open-turn `history_search`/`history_read` recalls while prior history exists below non-inverted `hardWallTokens`, and invoking `tryOpenTurnToolRescue` in `engine/fallback-guards.js` for oldest-first burst rescue when needed; re-measure afterwards and skip calling a summary model if both the threshold and reduction target are met.
2. Otherwise, use unified planning to select tool-balanced history spans aligned cleanly with Stage-2 boundaries (`engine.js` / `command-compact.js` apply unified manual `/compact` tail retention and `/compact --all`, while `summary.js`, `summary-budget.js`, `region.js`, and `engine/span-commit.js` enforce ADR-039 zero-text reasoning self-healing and ADR-040 conditional `flattenToolInputForIsolation` tool isolation plus local checkpoint budget telemetry); reuse a compatible default `sessionMemoryMode: 'jit'` (90% high-water / post-step prewarm) summary if ready, or enable verbatim `preservePrefixCache` prefix reuse on the same model route within budget (projecting away stale unsigned `reasoning` blocks on compact standalone summaries).
3. Extract active requirements, Section 4 recent verbatim anchors, XML provenance boundaries (`source-provenance.js` / `instruction-source.js` / `reference-input.js`: verified user messages vs `<untrusted_reference>` / `<channel-provenance>`), and the latest work report from original sources.
4. Request a v2 four-section candidate via `singleTarget: true` (`CAP03`); large histories may use chunks (with the `48`-user-message wave cap scoped strictly to `thresholdTokens > 160000`), and eligible capacity failures can enter backend paged continuation (`cacheDynamicFallback` unwrapping `SUMMARY_ALL_FAILED`).
5. Compile cleanly via `checkpoint-compile.js`, validate structure, requirements, progress, and dual strict shrinkage (using bounded reconstruction or instant `<pinned-source-rules>` fallback when eligible), archive selected originals and attachments (`history.js` records surface-order `firstSurfaceSeq`/`lastSurfaceSeq` bounds), and attach `History archive: <compactionId>` pointers and touched files.
6. Verify transaction preconditions, back up via single-pass copy-and-hash, durably write the replacement, persist the success decision, then publish the checkpoint. `v0.8.1` Wave 2D also hardens recovery (`engine/recovery.js`), backup locks (`session-backup.js`), disk-liveness bounds (`disk-liveness.js`), workspace re-injection isolation (`file-reinject.js`), ReDoS/Unicode & multimodal redaction (`redact.js`), clause regex bounds (`audit/clauses.js`), and policy recovery (`memory-policy.js`); Settings UI (`client.js` / `summary-config.js`) supports live editing of `windowFallback` and `windowProviderMap`.

Ordinary chunks commit individually, so earlier chunks may remain committed when a later one fails. Continuation saves accepted pages for recovery but replaces main history only after the complete candidate passes.

## Prefix preservation

`cache-policy.js` first considers history after the latest checkpoint. Existing checkpoints and the retained prefix keep their content while new notes are added after them.

Selection accounts for recent conversation, output capacity, quotes, the latest work report, and required savings. Consolidation is used when idle-resume compaction disables prefix preservation, the checkpoint limit is reached, a revision affects requirements carried by an older checkpoint, or incremental compaction cannot free enough space.

Actual cache reuse is measured from service usage reports. [Testing](testing.md) records recovery across subsequent replies.

## Requirements and source identity

In `0.8.0`, `memory-policy.js` restores an $O(1)$ inverted index to track active requirements, revisions, cancellations, and deduplication, and imports real `sourcePartCoordinates` from `source-refs.js` so multi-generation retired sources remain coordinate-aligned. Recent Section 4 verbatim anchors default to `4` messages / `960` tokens (`6144 B` / `2304 B`), while active earlier rules remain tracked independently.

`lib/audit/` organizes the deterministic auditor as a 6-layer acyclic module stack (`normalize.js` → `numeric.js` → `clauses.js` → `polarity.js` / `provenance.js` → `compaction.js`, re-exported via `audit.js`). After `0.8.0` physically removed free-prose NLP regex closures and `lib/audit-verifier.js`, auditing focuses cleanly on **deterministic machine-level redlines** (boolean switches, CLI `--flag`s, exact scalars/units, hard polarity symmetry, approval provenance, and `auditCoverageScope`-scoped lexical checks); `audit-fallback.js` and `compaction.js` provide controlled instant `<pinned-source-rules>` fallback while strictly blocking polarity flips, untrusted/revoked approvals, and retired-rule revivals.

> **Bounded deterministic defense contract**: Regex/pattern credential redaction (`lib/redact.js`), workspace sensitive-path denylisting (`lib/file-reinject.js`), and A1 deterministic machine-level auditing (`lib/audit/*`) are **bounded defenses** targeting concrete credential formats, native DSH formatting boundaries, and verifiable flags/scalars/provenance—avoiding fragile open-world prose regexes.

Original event sequence numbers, text fragments, and hashes identify sources. Generated checkpoint prose does not become a new original instruction. Later compactions continue restoring requirements from verified original events.

Standalone “continue” messages may leave the checkpoint. Relative cancellations still use the original user-message sequence to preserve their intended target.

## Progress and reports

`work-report.js` records the latest work report's source. Short reports may be carried verbatim; longer reports retain source references for summarization and lookup.

`progress-facts.js` tracks explicit `key: value` structured progress assertions and `nextAction` with SHA-256 source provenance instead of domain-specific noun dictionaries.

## Paging and retries

A complete summary request includes source messages, instructions, `<channel-provenance>` channel isolation metadata, quote indexes, and work-report context. `summary-budget.js` plans for the whole request; `continuation.js` produces working notes in pages when needed.

Accepted pages persist their source identity, progress, and `ledgerVersion: 2` per-page `callCount` receipts (at `summaryConcurrency >= 2`, Map-Reduce parallel paging uses out-of-order `completedMapPages` buffering and multi-group Reduce cursor/group-hash persistence). Later attempts reuse matching completed pages and resume unfinished work; if compaction policy changed while waiting, automatic pre-step resume pauses with `CONTINUATION_PENDING_POLICY_CHANGED` for explicit confirmation. Request allowance, actual dispatch, and unknown usage are tracked separately.

`summary-retry.js` handles timeouts, stream interruption, empty output, malformed summaries, and validation failures (`writeSpan()` propagates timeout/abort signals verbatim instead of misreporting `ARCHIVE_FAILED`). Regular, planning, and continuation paths enforce `singleTarget: true` (`CAP03`), isolating `windowLookupFailure` diagnostics strictly to the primary target (`idx === 0`). `window.js` exports shared `lookupProviderWindow` resolving exact `provider/model` > adapter > `provider/*` > `windowFallback` (`safetyWindow` taking `Math.min`) while emitting first-class `missing-window` status on fallback, and `cache-health.js` calibrates cache reuse.

## Archives, HMR single-file bundles, and transactions

Archives scrub credentials prior to write, pre-check the `32 MiB` uncompressed byte ceiling, preserve original events, message blocks, tool relationships, and SHA-256-checked attachments (`firstSurfaceSeq`/`lastSurfaceSeq` recorded in index metadata), and store data with native Node.js 24 lossless `zstd` compression by default. `history-search.js` and `history.js` provide zero-dependency BM25F multi-field search (CJK bigrams + English stemming, submodular Top-K diversification, 2-hop tool-call linking, and per-span LRU caching, seamlessly switching above `8 MiB` to corpus-stats-aware bounded candidate streaming with `order: 'chronological'` exact-hit stratification and `totalMatches`), while `tools.js` adds batched `history_search(queries[])` (up to `4`), consecutive recall loop guards, and batched `history_read({ seqs })`.

The transaction adapter checks both raw and comment/whitespace-normalized fingerprints of the reviewed DSH `0.2.2-rc.1`, `0.2.2-rc.2`, `0.2.2-rc.3`, and `0.2.3-alpha.2` host methods. Under default `strictHostFingerprints: false`, if no unrecovered atomic journal remains, minor host updates cleanly fall back via public `Session.append(replace)` + `sessions.flush()`. `state.js` and `session-memory.js` bind file locks to `threadId`, `(dev, ino)` file identity, and serialized `.reclaim` gates; `session-backup.js` enforces active-transaction/`_busy` mutual exclusion with `withExclusiveFileLock`.

## Entry points & single-file self-contained artifacts

`cordis.patch.yml` registers the configuration gate and orders four agent presets after it. Using `hasReplaceableEngine`, Weave yields automatically when third-party presets mount their own engine, and queries `ctx.agentPresets.presetForSession(session)` before consulting header defaults.

To eliminate in-place HMR upgrade collisions inside DSH's Plugin Manager, `scripts/build-bundles.mjs` bundles all internal relative modules into two self-contained single-file ESM entry points—**`lib/bundle-index.mjs`** and **`lib/bundle-engine.mjs`** (verified for SHA-256 parity by `scripts/check.mjs`)—while sharing live locks, active transactions, and session busy state across reloads and dual entries via `globalThis[Symbol.for('dsh-compaction-weave.sharedState.v1')]`.

`index.js` bridges the host RPC endpoint (with `webserver/index-inject` process-level `x-weave-rpc-token`, `timingSafeEqual`, `hostPeer` admission, same-origin validation, and non-owner `403` enforcement) and `hookBus`; `client.js` (single-file browser bundle with zero imports and zero `setInterval`) renders the declarative Settings page (`settings-schema.js` SSOT, 3 hot-savable experience presets, plus the `engineActive` takeover banner rendered on both the Settings page and the conversation composer Dock) and the composer-dock live progress card plus `ReactDOM.createPortal` migration/takeover confirmation modals.

> **Third-party accounting / audit plugin contract (`surfaceOp: replace` vs append-only JSONL)**: Every Weave compaction updates the visible conversation view through DSH `surfaceOp: replace` while leaving the underlying JSONL log strictly append-only. External accounting or auditing plugins must subscribe to `surface` replacement events (or read the active `surface` snapshot) instead of assuming incremental 1:1 raw JSONL line appends.

The `lib/` runtime comprises `94` `lib/**/*.js` source files (**`93` non-client ESM modules enforced at 0 cycles** by `scripts/check.mjs`) compiled into `2` self-contained single-file entry bundles (`bundle-index.mjs`, `bundle-engine.mjs`):

| Module | Responsibility |
| --- | --- |
| `index.js`, `engine-entry.js`, `hooks.js`, `bundle-*.mjs` | Host loading, third-party yield, `hostPeer`/RPC guard, `hookBus`, `globalThis` reload-safe state, and HMR single-file bundles |
| `engine.js`, `lib/engine/*.js` (8 modules), `checkpoint-compile.js`, `idle-compaction.js` | Unified planning, v2/v1 checkpoint compilation, Stage-2 cutoffs, resumable recovery, parallel fold, migration, and commit |
| `observation-mask.js`, `tool-preview.js` | Hysteretic Stage-1 tool-output archive folding, Tier-Test/Tier-Build, and Tier-4 salient prose / skeleton previews |
| `cache-health.js`, `cache-policy.js`, `window.js`, `region.js`, `date-grounding.js` | Cache calibration, prefix reuse, 4-tier window locking (`provider/*`, `missing-window`), balanced ranges, and date grounding |
| `source-provenance.js`, `instruction-source.js`, `reference-input.js` | Channel provenance and `<untrusted_reference>` / `<channel-provenance>` XML boundaries |
| `memory-policy.js`, `source-refs.js`, `audit.js`, `lib/audit/*.js` (6 layered modules) | $O(1)$ requirement lifecycle, source part coordinates, A1 deterministic machine-level auditing, and provenance checks |
| `redact.js`, `file-reinject.js` | Linear PEM/credential redaction and bounded redacted workspace file re-injection |
| `progress-facts.js`, `work-report.js` | Structured `key: value` progress and reports |
| `summary-*.js`, `continuation*.js`, `session-memory.js`, `stage-trace.js` | Dispatch-level `ctx.llm.stream` requests, budgets, paging, retries, recovery, default `jit` prewarm, and trace codes |
| `history.js`, `history-search.js`, `attachments.js`, `tools.js` | Lossless `zstd` archives, `writeSpan` abort propagation, BM25F `queries[]` search, and `[L#]`-sliced `history_*` tools |
| `persisted-output.js`, `microcompact.js`, `snip.js`, `context-collapse.js` | Tail persistence, 0-LLM microcompact (`cwd` dedup), Snip emergency rescue, and collapse |
| `transaction*.js`, `journal.js`, `state.js`, `session-backup.js`, `bili-conflict.js` | Transactions, worker-safe locks, full backups, and `billion-context` migration |
| `failure-diagnostics.js`, `audit-reject.js`, `audit-fallback.js`, `reconstruct.js` | Redacted diagnostics, `missing-window` / `sourceKind` surfacing, instant pinned fallback, and deterministic line repair |
| `settings-schema.js`, `summary-config.js`, `client.js` | Settings SSOT, hot storage, and localized UI |
| `test/` | Offline regression suites (`130`; legacy prose regex specs archived in `test/archived-regex/`) and DSH host integration suites (`9`) |
