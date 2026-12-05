<div align="center">

# DSH Compaction Weave

**Compact context. Keep requirements. Carry work forward.**

A context-compaction plugin for DeepSeek Harness that keeps long conversations focused on the current goal, active constraints, and the next step.

[简体中文](README.md) · [English](README.en.md)

[![Release](https://img.shields.io/github/v/release/NightFrost42/dsh-compaction-weave?style=flat-square&color=5865F2)](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest)
[![npm](https://img.shields.io/npm/v/dsh-compaction-weave/latest?style=flat-square&color=CB3837&logo=npm&logoColor=white)](https://www.npmjs.com/package/dsh-compaction-weave)
[![CI](https://img.shields.io/github/actions/workflow/status/NightFrost42/dsh-compaction-weave/ci.yml?style=flat-square)](https://github.com/NightFrost42/dsh-compaction-weave/actions/workflows/ci.yml)
[![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.2.2--rc.1%20%3C1.0.0--0-4D6BFE?style=flat-square)](docs/en/configuration.md)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A524.9-339933?style=flat-square&logo=node.js&logoColor=white)](docs/en/development.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-22A06B?style=flat-square)](LICENSE)
[![Languages](https://img.shields.io/badge/docs-English%20%7C%20%E4%B8%AD%E6%96%87-0F766E?style=flat-square)](README.md)

Incremental compaction · Requirement retention · History lookup · Audit checks · Diagnostics

[Install & upgrade](#installation-and-upgrade) · [Quick start](#quick-start) · [Principles](docs/en/principles.md) · [Basic settings](#basic-settings) · [Tests & verification](#tests-and-verification) · [Diagnostics & feedback](#diagnostics-and-feedback) · [Changelog](CHANGELOG.md)

<br/>

<img src="docs/benchmarks/v0.8.1-full-small-window/charts-en/hero-benchmark-en.svg" alt="v0.8.1 Dual-Regime Open Benchmark Overview (Small-Window full + 100K long-100k)" width="920"/>

<p><sub><a href="#tests-and-verification">Jump to dual-regime leaderboards</a> · <a href="docs/benchmarks/v0.8.1-full-small-window/report.md">Small-window report</a> · <a href="docs/benchmarks/v0.8.1-long-100k/report.md">100K long-horizon report</a> · <a href="https://github.com/NightFrost42/agent-compaction-bench">agent-compaction-bench</a></sub></p>

</div>

> **Benchmark Origin & Zero-Tuning Guarantee (Author's Pledge · Independent Testing Welcome)**: All benchmarks below run on the standalone MIT-licensed [**`https://github.com/NightFrost42/agent-compaction-bench`**](https://github.com/NightFrost42/agent-compaction-bench) harness maintained by the same author [`NightFrost42`](https://github.com/NightFrost42), fetching 13 official HuggingFace/GitHub datasets verbatim at runtime alongside 2 built-in calibrators. Backed by the **100% open-source codebases and full Git histories** of both repositories, the author guarantees **zero benchmark-specific tuning, dataset/task-ID branches, or cheating** across `lib/`, prompts, and audit rules, with out-of-the-box defaults, isolated worker subprocesses, aligned `--strict-window` budgets, and failed tasks scored as `0`. **Code audits, `--sampling random --seed <any>` blind tests, and third-party evaluations are warmly welcomed**—please open a public [GitHub Issue](https://github.com/NightFrost42/dsh-compaction-weave/issues/new/choose) if you find any issue or bias.

## Why Weave?

Long sessions accumulate tool outputs, logs, superseded plans, and repeated discussion. Out of the box in `v0.8.1`, DSH Compaction Weave runs a **hysteretic tiered compaction strategy**—first shrinking oversized older tool outputs, idempotent read-only commands, and unsigned reasoning blocks with zero LLM calls (while sparing the sole/newest unread open-turn recall output under high-threshold regimes), pre-warming read-only snapshots at `≥ 90%` capacity with **`sessionMemoryMode: 'jit'` enabled by default**, then compiling a **compact v2 4-section checkpoint** via `checkpoint-compile.js` (deterministically engine-filled `## 4` verbatim user anchors, bidirectional support for legacy v1 9-section checkpoints, zero-text reasoning self-healing, and conditional tool isolation), enforced by **A1 slim deterministic redlines + instant verbatim pinning** with lossless `zstd` archiving and stratified `queries[]` / `chronological` BM25F lookup:

- **Frontier across both extreme small-window and 100K regimes**: Ranked **#1 ★ Frontier (Quality Leader)** on both models in small-window `full` (7 arms / `15` suites)—GPT **`100.00%` zero failures**, `86.63%` Pooled Acc / **`101.71%`** Ret. / `$13.84` (vs `dsh-basic`: `ΔAcc +34.64 pp`, Cost **`-20.8%`**) and DeepSeek **`99.52%`**, `78.12%` / **`97.29%`** Ret. / E2E **`-36.0%`**; and **`100.00%` (70/70) zero-failure `★ Frontier (Balanced)`** on both models in 100K `long-100k` (8 arms)—GPT `81.43% / 92.79% Ret / R=5.12× / $29.98` (**-3.4% vs uncompressed**, E2E **`-21.1%`**) and DeepSeek `78.43% / 98.76% Ret / R=5.23×` (E2E **`-49.0%`**).
- **Compact v2 compile, A1 deterministic audit & isolation**: Retires `audit-verifier.js` (and `auditSemanticVerifier`) and trims bloated prose regexes by >72% into high-signal machine redlines (boolean `key=val`, CLI `--flag`, exact scalars/units, hard polarity flips, and `[seq N]` provenance), isolates external references via host channels and XML wrappers, strips sensitive paths and redacts secrets before re-injecting workspace files, and supports Settings UI governance for `windowFallback` / `windowProviderMap` (`provider/*` wildcards + `missing-window` observability) plus `160k` / `48`-message wave caps on 1M migrations.
- **Self-contained HMR bundles & lossless stratified recall**: Ships single-file `bundle-index.mjs` and `bundle-engine.mjs` sharing `globalThis` locks across live reloads, unifies manual `/compact` tail retention with `/compact --all`, persists resumable continuation checkpoints, and supports `history_list`, `history_search(queries[], order: 'chronological')` with `totalMatches`, and `history_read`.

## How compaction works

When context reaches the trigger threshold, resumes after idle time, or receives `/compact`, Weave locks the window (`provider/model > adapter > provider/* > windowFallback`), runs dual-view metering, applies hysteretic Stage-1 0-LLM reductions first, and when further reduction is needed reuses a `jit` pre-warmed draft or compiles a v2 4-section checkpoint with engine-filled `## 4` recent anchors (default `4` messages / `960` tokens). Once A1 deterministic checks and dual size-reduction gates pass, originals are archived losslessly in `zstd` before atomic replacement. See [Compaction principles and diagrams](docs/en/principles.md).

<p align="center">
  <img src="docs/benchmarks/v0.8.1-full-small-window/charts-en/pipeline-overview-en.svg" alt="Weave v0.8.1 Tiered Compaction, Deterministic Audit &amp; Stratified Archive Architecture" width="920"/>
</p>

## Installation and upgrade

> [!IMPORTANT]
> **Single-compaction-engine rule, mutual exclusion, and unsupported mixing**
> - **Single compaction plugin only**: Weave is designed solely to take over `@deepseek-ai/dsh-compaction-basic` independently. **Never** run Weave together with any other compaction plugin or local compaction proxy (such as `billion-context`, `dsh-world` with compaction swap enabled, or other third-party compaction engines/proxies); see [Configuration](docs/en/configuration.md) and [Troubleshooting](docs/en/troubleshooting.md).
> - **Automatic yield on third-party presets with a built-in compaction engine**: For any third-party Agent preset that ships its own compaction engine without `@deepseek-ai/dsh-compaction-basic`, Weave automatically skips taking over both the preset engine and `/compact` (effectively turning Weave off for that preset). Cross-engine mixing is unsupported.
> - **Mixed-engine issues are not accepted**: Any error, broken `/compact` command, or context anomaly caused by enabling multiple compaction plugins together, failing to **fully restart DSH** to clear leftover in-memory hooks and local proxy listeners, or mixing Weave with a third-party preset's built-in compaction engine will not be accepted.
> - Existing legacy sessions can be backed up and safely converted afterwards via `/compact migrate` after switching back to single-engine Weave and restarting DSH.

Supports **DeepSeek Harness `>=0.2.2-rc.1 <1.0.0-0`** (verified across multiple host releases and Desktop RPC setups on **Node.js 24.9+**). Stable releases are published to **[npm (`latest`)](https://www.npmjs.com/package/dsh-compaction-weave)** and [GitHub Releases](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest): installing `dsh-compaction-weave` from npm is recommended, while manual installs via `dsh-compaction-weave.tgz` (versionless latest asset) or `dsh-compaction-weave-0.8.1.tgz` are also supported.

> **Upgrade notice (`0.7.0 / 0.7.1` -> `0.8.1`)**: If an in-place update fails in Plugin Manager, disable and uninstall the older Weave version -> fully restart DSH -> install `0.8.1`. Starting in `0.7.2`, Weave ships self-contained single-file runtime bundles (`bundle-index.mjs` / `bundle-engine.mjs`) to prevent HMR submodule cache mismatches on future in-place upgrades.

### Desktop

- **Install from npm / plugin market (recommended for automatic updates)**: install `dsh-compaction-weave` via `dsh-market` (or enter pinned `dsh-compaction-weave@0.8.1` under **Plugins → Add plugin**) to track the release channel.
- **Manual offline `.tgz` install / upgrade**:
  1. Download `dsh-compaction-weave.tgz` or `dsh-compaction-weave-0.8.1.tgz` from [Releases](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest).
  2. When upgrading, uninstall the old Weave version on the **Plugins** page first (your archives and settings in the isolated plugin storage stay intact); skip this on a fresh install.
  3. Open **Plugins → Add plugin**, enter the absolute path to the archive (for example `C:/Downloads/dsh-compaction-weave-0.8.1.tgz`), install, and enable.
  4. **Restart DSH**, and confirm the plugin version shows `0.8.1` on the plugin details page.

> **Important version-pinning notice (`minimumReleaseAge=1440` silent downgrade risk)**: DSH's built-in `pnpm` enforces a default 24-hour release cooldown (`minimumReleaseAge=1440`). Within 24 hours of a new release, running an unpinned install or update can silently resolve to an older version (e.g., installing `0.8.0` instead of `0.8.1`). Always pin the version explicitly (`dsh-compaction-weave@0.8.1`) and verify the installed version in Plugin Details after restarting DSH.

### Command line

Stop the target profile, then install or upgrade from npm with an explicit version pin (prevents silent fallback under `minimumReleaseAge=1440` and skips `allowBuilds`):

```bash
dsh plugin --profile web add dsh-compaction-weave@0.8.1
```
- **Manual `.tgz` install / upgrade**:
  1. Download `dsh-compaction-weave.tgz` or `dsh-compaction-weave-0.8.1.tgz` from [Releases](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest).
  2. When upgrading, uninstall the existing Weave package on the **Plugins** page first while keeping archives and settings in the independent storage directory. Skip this step for a fresh installation.
  3. Open **Plugins → Add plugin**, enter the absolute path to the package (for example `C:/Downloads/dsh-compaction-weave-0.8.1.tgz`), then install and enable it.
  4. **Restart DSH** and verify the version on the plugin details page.

### Command line

Stop the target profile, then install or upgrade from npm (recommended — tracks `latest` and skips `allowBuilds`):

```bash
dsh plugin --profile web add dsh-compaction-weave
```

For offline or manual tarball installation, pass a local `.tgz` path instead:

```bash
dsh plugin --profile web add /absolute/path/dsh-compaction-weave-0.8.1.tgz
```

Replace `web` with your command-line profile name and restart that profile afterwards. Desktop users should follow the plugin manager steps above.

## Quick start

Once enabled, chat normally. By default, Weave uses the active conversation model for summarization and automatically plans compaction as context approaches the trigger threshold (targeting at least a **20%** input reduction on automatic runs).

- **Manual compaction**: Type `/compact` (incremental compaction preserving the configured tail), `/compact --all` (compact all eligible surface history), or pass `/compact <focus>` for a one-off focus instruction; `/compact resume`, `/compact cancel`, `/compact discard`, and `/compact reset` control breakpoints and breaker counters directly.
- **Live progress & resumable compaction**: While compacting or migrating, a composer-aligned progress card above the input box displays monotonic total progress, active chunk counts, and concurrency, with an immediate **`[Pause]`** button. Pausing or crashing persists checkpoints safely—reopening the session shows **`[Resume]`** / **`[Discard]`**, and sending your next message automatically resumes from the checkpoint without redoing committed chunks (pausing cleanly with `CONTINUATION_PENDING_POLICY_CHANGED` for explicit confirmation if compaction policy changed in the meantime so paid pages and call budgets are never silently reset).
- **`billion-context` backup & migration**: When foreign `billion-context` folded nodes are detected in a session, the card offers a conditional one-click compatibility migration that snapshots an immutable SHA-256 baseline backup before rolling-wave compaction, with local-timezone snapshot restore built in.
- **Phase wrap-up request**: Ask the model to call `context_compact` after finishing a task phase. The tool returns `queued` to record the request; at the next safe step after the current tool batch finishes, Weave checks context growth and eligible span conditions, then either runs compaction (`compacted`, `partial`, or `failed`) or returns a non-compacting receipt such as `skipped` or `blocked`. Check the follow-up receipt for the outcome.
- **Look up original history**: When you need earlier errors, file paths, or code details verified, ask or prompt the model—it can call these tools on demand to query the local archive:

| Tool | Purpose |
| --- | --- |
| `context_compact` | Queue incremental-only context compaction at a task boundary without rewriting prior prefix checkpoints |
| `history_list` | List archived message ranges |
| `history_search` | Pure-JS BM25F search across archived event bodies and attachment metadata, supporting batched `queries[]`, exact-stratified `order: 'chronological'`, `totalMatches`, line numbers, and inline short entries |
| `history_read` | Slice or paginate original archived messages and attachments by 1-based `[L#]` line numbers or literal substring filter |

## Basic settings

Three hot-savable experience presets (**Balanced** with `jit` single pre-warm at `>= 90%` enabled by default / **Cost Control** disabling background pre-warm / **Fast Long-Horizon**, switching presets never alters your summary model/route or relaxes provenance/requirement audits) and visual **`windowFallback` / `windowProviderMap`** governance controls sit at the top of **Settings → Context Compaction (Weave)**. **Saving applies immediately to subsequent operations without restarting DSH; an in-flight compaction keeps its original settings.**

| Setting | Default | Description |
| --- | --- | --- |
| Summary provider and model | Follow conversation | Leave blank to reuse the active chat model, or configure a dedicated summary model |
| Summary output limit | 8192 tokens | Maximum output length allowed for a single summary response (background `jit` aligned to 8192) |
| Summary concurrency | 2 | Bounded 1–6 parallel chunk generation with ordered serial commit; drops to 1 on HTTP 429 |
| Summary reasoning effort | `auto` | Route-aware by default (Anthropic same-route inherits session thinking for cache reuse; non-Anthropic caps active thinking to `low`; stays off when session thinking is disabled); manual levels also supported |
| Background summary pre-warm | `jit` | Enabled by default: read-only pre-warm at `>= 90%` effective auto threshold (idle / turn-end / long-loop `step-end`) when Stage-1 masking is insufficient (max 1/cycle); switch to `off` or pick **Cost Control** (`cost-control`) anytime to disable |
| Verbatim anchor budget (`## 4`) | 4 msgs / 960 tok | Deterministically engine-filled into v2 Section 4 (capped at `6144 B` total / `2304 B` single quote) to maximize free post-compact headroom while full originals remain in `zstd` archives |
| Archive observation masking | On | Hysteretic Stage-1 0-LLM folding of older oversized tool results and read-only commands before summarization, skipping LLM calls if target is met |
| Strict retention audit blocking | On | Retries or applies instant `<pinned-source-rules>` fallback on coverage gaps; disabling (`auditBlockOnLoss: false`) relaxes pure coverage losses only, while **boolean/CLI switches, exact scalars, polarity reversals, and untrusted/revoked approvals remain blocked** |
| Pressure breaker policy | `confirm` | Controls automatic compaction after repeated failures: Retry / 2-step Confirm bypass (`confirm`), warn & bypass under request budget (`degrade`), or strictly block (`block`) |
| Automatic trigger ratio | 80% | Combined with next-reply output reservation and headroom to set the trigger threshold |
| Minimum reduction | 20% | Target input space reduction for automatic compaction planning |
| Retry count / delay / timeout | 2 / 1 s / 180 s | Exponentially backed-off retries (capped at 30 s) and per-attempt timeout |
| Compact after inactivity | Off | Presets or custom 1–43200 minutes (30 days); runs 0-LLM cleanup and optional idle summary when returning after the gap |

**Clear (follow session model)** clears both the model override and output limit while saving the rest of the hot-applied controls. See [Configuration](docs/en/configuration.md) and [Compaction principles and diagrams](docs/en/principles.md) for layered compaction toggles, file re-injection, image/archive watermarks, CJK budget weights, custom reference channels, `windowProviderMap` `provider/*`, `dsh-world` coexistence, and restrictions when local archiving is disabled (`archiveEnabled: false`).

## Tests and verification

`v0.8.1` (control-flow-equivalent baseline `b469113`) passes all static topology checks (`93` non-client ESM modules, `0`-cycle DAG) and **130 offline unit suites (`1,765` checks) + 9 DSH host integration suites (`1,900` total passing checks)**, and completes paired `--strict-window` (`high`) evaluation via [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench) (MIT; independently open-sourced and maintained by the same author [`NightFrost42`](https://github.com/NightFrost42), spun out from this repo's early `benchmarks/` scaffold) across **`full` small-window (15 suites / all 7 arms)** and **`long-100k` 100K long-horizon (12 suites / 70 concatenated chains / all 8 arms including `billion-context`)** with all `390 + 352` pre-report paired self-checks passing:

> **Benchmark Provenance & Fair-Evaluation / Zero-Tuning Guarantee (Author's Pledge · Independent Testing Welcome)**:
> - **Harness & dataset provenance**: The evaluation harness ([**`https://github.com/NightFrost42/agent-compaction-bench`**](https://github.com/NightFrost42/agent-compaction-bench), MIT) is maintained separately by `NightFrost42` as a model-agnostic, subprocess-isolated suite. It fetches 13 external public benchmarks verbatim at runtime from official HuggingFace / GitHub sources (`LongMemEval`, `Complex-IF`, `Compact-Bench`, `Terminal-Bench`, `SWE-bench Verified`, `Multi-SWE-bench`, `SWE-bench Pro`, `AppWorld`, `tau2-bench`, `LoCoMo`, `Ornn8`, `OpenAI MRCR`, `MemoryAgentBench`) alongside 2 built-in synthetic calibrators (`P0`, `B04`); `B02` (`Complex-IF`) adds long audit-log padding + format checks and is excluded from the `Official-Only` column below. See [Testing](docs/en/testing.md#open-reproducible-benchmark-harness--upstream-dataset-provenance-agent-compaction-bench) for full upstream URLs, licenses, and reproduction commands.
> - **Zero-tuning & anti-cheating guarantee**: Backed by the **100% open-source codebases and full Git histories** of both `dsh-compaction-weave` and `agent-compaction-bench`, the author guarantees that `lib/` runtime code, `lib/prompt.js` prompts, `lib/audit/` deterministic redlines, and `history_search` selection contain **zero benchmark-specific tuning, dataset/task-ID branches, answer-format shortcuts, or overfitting heuristics** (experimental changes that regressed guardrails, such as the Wave 3 tail-slice hint, were openly reverted). All arms run out-of-the-box defaults in isolated worker subprocesses under aligned `--strict-window` budgets—**zero cherry-picking, with every failed task scored as `0` and all anomalies/retries disclosed verbatim**. Community code audits, `--sampling random --seed <any>` blind runs, and independent tests on any third-party harness, model, or real-world workflow are warmly welcomed; please file a public [GitHub Issue](https://github.com/NightFrost42/dsh-compaction-weave/issues/new/choose) if you find any discrepancy or bias.

### 1. Small-Window Full Benchmark (`full` · 15 Suites `P0 + B01–B14` · 7 Arms · `--strict-window` · `high` · `390` Self-Checks)

| Model (`high`) | Rank & Arm | Pareto Role | Completed | Pooled Acc / Ret. % | Official-Only Ret. % | GeoMean R (Cum. R) | Comp / E2E Wall | Total Cost | vs `dsh-basic` |
| --- | --- | --- | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| **GPT-6.1 Sol** | **#1 `compaction-weave-v081`** | **★ Frontier (Quality Leader)** | **100.00%** (`0` failed) | **86.63% / 101.71%** | **101.75%** | `2.52×` (`5.55×`) | **29.0 s / 68.1 s** | **`$13.84`** | **7W-5T-2L** (`ΔAcc` **`+34.64 pp`**, E2E `-33.2%`, Cost **`-20.8%`**) |
| **GPT-6.1 Sol** | #2 `compaction-weave-v080` | — | 100.00% | 82.39% / 96.73% | 96.66% | `2.29×` (`5.00×`) | 39.3 s / 81.5 s | `$14.78` | 6W-5T-3L (`ΔAcc` `+30.40 pp`, Cost `-15.1%`) |
| **GPT-6.1 Sol** | #3 `compaction-weave-v071` | — | 89.79% (`17` failed) | 64.69% / 75.96% | 75.43% | `2.27×` (`4.60×`) | 45.0 s / 82.5 s | `$15.19` | Prior release (`17` failures) |
| **GPT-6.1 Sol** | #4 `dsh-basic` `[<70%]` | — | 92.38% (`16` failed) | 51.99% / 61.04% | 60.19% | `2.28×` (`4.97×`) | 69.6 s / 104.7 s | `$24.19` | Built-in DSH baseline |
| **GPT-6.1 Sol** | #5 `naive-summary` `[<70%]` | — | 100.00% | 42.21% / 49.56% | 49.50% | `2.69×` (`6.14×`) | 58.4 s / 93.0 s | `$14.05` | Unaudited summary baseline |
| **GPT-6.1 Sol** | #6 `sliding-window` `[<70%]` | — | 100.00% | 19.76% / 23.20% | 23.70% | **`5.23×`** (`11.58×`) | 13 ms / 30.8 s | `$2.54` | Truncation baseline |
| **DeepSeek-V4.1-Flash** | **#1 `compaction-weave-v081`** | **★ Frontier (Quality Leader)** | **99.52%** (`1` 400-over) | **78.12% / 97.29%** | **97.55%** | `2.95×` (`6.40×`) | **44.5 s / 73.5 s** | `$2.14` | **8W-5T-1L** (`ΔAcc` **`+28.43 pp`**, E2E **`-36.0%`**, Cost `+4.2%`) |
| **DeepSeek-V4.1-Flash** | #2 `compaction-weave-v080` | — | 99.05% (`2` failed) | 71.78% / 89.40% | 89.15% | `2.79×` (`5.73×`) | 62.8 s / 105.6 s | `$2.37` | 6W-6T-2L (`ΔAcc` `+22.09 pp`, Cost `+13.0%`) |
| **DeepSeek-V4.1-Flash** | #3 `compaction-weave-v071` | — | 89.79% (`12` failed) | 67.93% / 84.61% | 84.25% | `2.52×` (`5.42×`) | 89.0 s / 129.6 s | `$2.56` | Prior release |
| **DeepSeek-V4.1-Flash** | #4 `dsh-basic` `[<70%]` | — | 94.28% (`4` failed) | 49.69% / 61.88% | 61.00% | `3.24×` (`7.12×`) | 75.9 s / 101.7 s | **`$1.99`** | Lowest small-window spend; below 70% threshold |
| **DeepSeek-V4.1-Flash** | #5 `naive-summary` `[<70%]` | — | 100.00% | 49.50% / 61.65% | 60.76% | `4.05×` (`9.10×`) | 140.8 s / 190.8 s | `$3.08` | Slow summary & below 70% threshold |
| **DeepSeek-V4.1-Flash** | #6 `sliding-window` `[<70%]` | — | 100.00% | 19.22% / 23.93% | 24.37% | **`10.52×`** (`23.26×`) | 5 ms / 37.8 s | `$0.44` | Truncation baseline |

### 2. 100K Long-Horizon Multi-Task Benchmark (`long-100k` · 12 Suites / 70 Chains · All 8 Arms · `--strict-window` · `high` · `352` Self-Checks)

| Model (`high`) | Rank & Arm | Pareto Role | Completed | Pooled Acc / Ret. % | Official-Only Ret. % | GeoMean R (Cum. R) | Comp / E2E Wall | Total Cost | vs `dsh-basic` & Uncompressed |
| --- | --- | --- | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| **GPT-6.1 Sol** | #1 `compaction-weave-v080` | ★ Frontier (Quality Leader) | **100.00%** (`0` failed) | **82.07% / 93.51%** | **93.30%** | `5.00×` (`7.52×`) | 17.7 s / 519.1 s (`+0.7%`) | `$31.55` | 7W-1T-4L (`ΔAcc` `+20.39 pp`, Cost `+13.8%`) |
| **GPT-6.1 Sol** | **#2 `compaction-weave-v081`** | **★ Frontier (Balanced)** | **100.00%** (`70/70`) | **81.43% / 92.79%** | **92.55%** | **`5.12×`** (`7.73×`) | **13.7 s / 406.9 s (`-21.1%` vs base)** | **`$29.98` (`-3.4%` vs base)** | 6W-1T-5L (`ΔAcc` **`+19.75 pp`**, E2E `-14.6%`) |
| **GPT-6.1 Sol** | #3 `dsh-basic` | ★ Frontier (High R) | 100.00% | 61.68% / 70.28% | 69.28% `[<70%]` | **`6.41×`** (`10.00×`) | 27.6 s / 476.2 s | `$27.73` | High-compression baseline |
| **GPT-6.1 Sol** | #4 `naive-summary` | — | 100.00% | 61.44% / 70.01% | 69.97% `[<70%]` | `5.39×` (`8.42×`) | 51.3 s / 511.4 s | `$27.61` | High summarization overhead |
| **GPT-6.1 Sol** | #5 `compaction-weave-v071` `[<70%]` | — | 80.21% (`18` failed) | 59.39% / 67.68% | 66.59% | `4.49×` | 27.4 s / 383.9 s | `$24.00` | Blocked on long spans |
| **GPT-6.1 Sol** | #7 `billion-context` `[<70%]` | — | 76.78% (`19` 400-over) | 44.35% / 50.53% | 51.90% | `2.67×` | — / 683.7 s | `$32.87` | Multi-chain overflow failures |
| **DeepSeek-V4.1-Flash** | #1 `compaction-weave-v080` | ★ Frontier (Quality Leader) | **100.00%** (`0` failed) | **78.75% / 99.16%** | **99.47%** | `5.13×` (`7.77×`) | 25.2 s / 537.1 s (`-5.0%`) | `$3.64` | 8W-1T-3L (`ΔAcc` `+24.92 pp`) |
| **DeepSeek-V4.1-Flash** | **#2 `compaction-weave-v081`** | **★ Frontier (Balanced)** | **100.00%** (`70/70`) | **78.43% / 98.76%** | **98.71%** | **`5.23×`** (`8.01×`) | **24.3 s / 288.3 s (`-49.0%` vs base)** | `$3.72` | 7W-2T-3L (`ΔAcc` **`+24.60 pp`**, E2E `-46.0%`, Cache `+3.96 pp`) |
| **DeepSeek-V4.1-Flash** | #3 `naive-summary` | ★ Frontier (High R) | 100.00% | 57.17% / 71.98% | 70.94% | **`7.16×`** (`11.25×`) | 67.9 s / 612.5 s | `$3.91` | Aggressive compression at large quality gap |
| **DeepSeek-V4.1-Flash** | #4 `dsh-basic` `[<70%]` | — | 100.00% | 53.83% / 67.78% | 66.58% | `7.14×` | 31.1 s / 534.0 s | **`$3.06`** | Below 70% threshold |
| **DeepSeek-V4.1-Flash** | #5 `compaction-weave-v071` `[<70%]` | — | 77.99% (`20` failed) | 51.06% / 64.29% | 62.96% | `4.50×` | 35.8 s / 334.0 s | `$2.82` | Capacity blocks on dense chains |
| **DeepSeek-V4.1-Flash** | #7 `billion-context` `[<70%]` | — | 78.24% (`19` 400-over) | 41.59% / 52.37% | 50.59% | `2.08×` | — / 730.0 s | `$4.53` | Multi-chain overflow failures |

> Full `v0.8.1` dual-regime reports & chart archives: [`docs/benchmarks/v0.8.1-full-small-window/report.md`](docs/benchmarks/v0.8.1-full-small-window/report.md) and [`docs/benchmarks/v0.8.1-long-100k/report.md`](docs/benchmarks/v0.8.1-long-100k/report.md) (historical `v0.8.0` / `v0.7.1` archives: [`docs/benchmarks/v0.8.0-full-small-window/report.md`](docs/benchmarks/v0.8.0-full-small-window/report.md) and [`docs/benchmarks/v0.7.1-full-4arm/report.md`](docs/benchmarks/v0.7.1-full-4arm/report.md)).

<table>
  <thead>
    <tr>
      <th align="center">Small-Window Pareto Frontier (`v0.8.1` · GPT-6.1 Sol)</th>
      <th align="center">Small-Window Pareto Frontier (`v0.8.1` · DeepSeek-V4.1-Flash)</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center">
        <img src="docs/benchmarks/v0.8.1-full-small-window/charts-en/pareto-scatter-gpt-6.1-sol.svg" alt="Small-Window Pareto Scatter (v0.8.1 · GPT-6.1 Sol)" width="440"/>
      </td>
      <td align="center">
        <img src="docs/benchmarks/v0.8.1-full-small-window/charts-en/pareto-scatter-deepseek-v4.1-flash.svg" alt="Small-Window Pareto Scatter (v0.8.1 · DeepSeek-V4.1-Flash)" width="440"/>
      </td>
    </tr>
    <tr>
      <td align="center">
        <img src="docs/benchmarks/v0.8.1-long-100k/charts-en/capability-radar-gpt-6.1-sol.svg" alt="100K Capability Radar (v0.8.1 · GPT-6.1 Sol)" width="440"/>
      </td>
      <td align="center">
        <img src="docs/benchmarks/v0.8.1-long-100k/charts-en/capability-radar-deepseek-v4.1-flash.svg" alt="100K Capability Radar (v0.8.1 · DeepSeek-V4.1-Flash)" width="440"/>
      </td>
    </tr>
  </tbody>
</table>

- **Transparent trade-offs & anomaly disclosure**:
  - **100K latency, cost & retention**: On `long-100k`, `v0.8.1` achieves **140/140 chain completion (`0` failures, `0` drift alerts)** at `R=5.12×` (GPT) / `5.23×` (DeepSeek), finishing **21.1% faster than uncompressed on GPT while costing `$29.98` (`-3.4%` vs uncompressed)** and **49.0% faster on DeepSeek**. Relative to aggressively compacting `dsh-basic`, `v0.8.1` retains `~18.6k–19.2k` post-compaction context to deliver **`+19.75 to +24.60 pp` higher accuracy** (`+8.1%` / `+21.4%` total USD vs `dsh-basic`).
  - **Edge anomalies & alignment**: On extreme small-window `full`, `v0.8.1` reaches **100.00% completion (`0` failures)** on GPT and `99.52%` on DeepSeek with only `1` tight 10K-window `CONTEXT_LENGTH_EXCEEDED` on `B12 / P20-CASE-001/d45` (vs `2` failures on `v0.8.0`, `4` on `dsh-basic`, and `12` on `v0.7.1`). Harness generators and audit code live at [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench); see [Testing](docs/en/testing.md) for historical notes.

> **Bounded scope of regex & heuristic guards**: Credential/PEM redaction (`lib/redact.js`), workspace sensitive-path denylisting (`lib/file-reinject.js`), and deterministic machine-level auditing (`lib/audit/*`) are bounded defenses tuned for common real-world formats and native DSH tool outputs; they do not claim exhaustive coverage of arbitrary custom encodings or arbitrary open-world natural-language paraphrases. See [Architecture](docs/en/architecture.md).

## Diagnostics and feedback

If you encounter an error, an unexpected summary rejection, or missing context after compaction:

1. Open [GitHub Issues](https://github.com/NightFrost42/dsh-compaction-weave/issues/new/choose), choose the English or Chinese template, and describe the symptom, reproduction steps, and expected behavior.
2. **Log attachments are optional.** Attaching the diagnostic file for the failed operation helps speed up triage (if the host version was not recorded automatically, note your actual installed DSH version in the issue).
3. **Privacy notice:** Diagnostic logs and linked audit records may contain local paths or conversation text. Always review redacted copies yourself before submitting, and omit attachments if unsure. See [Reporting issues and redacting logs](docs/en/feedback.md) for privacy guidance and redaction instructions.

## Documentation and development

| English | 简体中文 |
| --- | --- |
| [Configuration](docs/en/configuration.md) | [配置指南](docs/configuration.md) |
| [AI assistant & memory plugin quick-reference](docs/en/ai-reference.md) | [AI 助手与记忆插件集成速查](docs/ai-reference.md) — read this first when triaging third-party memory injection false positives or asking an AI assistant to inspect config |
| [Compaction principles & diagrams](docs/en/principles.md) | [压缩原理与示意图](docs/principles.md) |
| [Architecture](docs/en/architecture.md) | [代码导航](docs/architecture.md) |
| [Reporting & redaction](docs/en/feedback.md) | [提交问题与日志脱敏](docs/feedback.md) |
| [Troubleshooting](docs/en/troubleshooting.md) | [故障排查](docs/troubleshooting.md) |
| [Testing](docs/en/testing.md) | [测试记录](docs/testing.md) |
| [Development & releases](docs/en/development.md) | [开发与发布](docs/development.md) |

The project uses native JavaScript ES modules with no build step:

```bash
git clone https://github.com/NightFrost42/dsh-compaction-weave.git
cd dsh-compaction-weave
npm test
npm run check
npm run pack:release
```

## License

[MIT](LICENSE)
