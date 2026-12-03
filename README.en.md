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

<img src="docs/benchmarks/v0.8.0-full-small-window/charts-en/hero-benchmark-en.svg" alt="v0.8.0 Dual-Regime Open Benchmark Overview (Small-Window full + 100K long-100k)" width="920"/>

<p><sub><a href="#tests-and-verification">Jump to dual-regime leaderboards</a> · <a href="docs/benchmarks/v0.8.0-full-small-window/report.md">Small-window report</a> · <a href="docs/benchmarks/v0.8.0-long-100k/report.md">100K long-horizon report</a> · <a href="https://github.com/NightFrost42/agent-compaction-bench">agent-compaction-bench</a></sub></p>

</div>

## Why Weave?

Long sessions accumulate tool outputs, logs, superseded plans, and repeated discussion. Out of the box in `v0.8.0`, DSH Compaction Weave runs a **hysteretic tiered compaction strategy**—first shrinking oversized tool outputs, idempotent read-only commands, and unsigned reasoning blocks with zero LLM calls, pre-warming read-only snapshots at `≥ 90%` capacity with **`sessionMemoryMode: 'jit'` enabled by default**, then compiling a **compact v2 4-section checkpoint** via `checkpoint-compile.js` (deterministically engine-filled `## 4` verbatim user anchors, with seamless bidirectional support for legacy v1 9-section checkpoints), enforced by **A1 slim deterministic redlines + instant verbatim pinning** with lossless `zstd` archiving and batch `queries[]` BM25F lookup:

- **Strong across extreme small-window and 100K regimes**: Holds **`93.83%` (GPT) / `94.96%` (DeepSeek)** retention on small-window `full` (`+11.2 pp` over `v0.7.1`, `2.17×` faster compaction, `-28.8%` GPT spend) and **`100.00%` zero-failure completion across all 140 chains in `long-100k` (100K)** with **`98.43%–99.14%` retention** and **faster E2E than running uncompressed (`-4.1% / -5.0%`)**.
- **Compact v2 compile, A1 deterministic audit & isolation**: Retires `audit-verifier.js` (and `auditSemanticVerifier`) and trims bloated prose regexes by >72% into high-signal machine redlines (boolean `key=val`, CLI `--flag`, exact scalars/units, hard polarity flips, and `[seq N]` provenance), isolates external references via host channels and XML wrappers, strips sensitive paths and redacts secrets before re-injecting workspace files, and supports `provider/*` wildcards with `missing-window` observability plus `160k` / `48`-message wave caps on 1M migrations.
- **Self-contained HMR bundles & lossless batch recall**: Ships single-file `bundle-index.mjs` and `bundle-engine.mjs` sharing `globalThis` locks across live reloads, persists resumable continuation checkpoints, and supports `history_list`, `history_search(queries[])`, and `history_read`.

## How compaction works

When context reaches the trigger threshold, resumes after idle time, or receives `/compact`, Weave locks the window (`provider/model > adapter > provider/* > windowFallback`), runs dual-view metering, applies hysteretic Stage-1 0-LLM reductions first, and when further reduction is needed reuses a `jit` pre-warmed draft or compiles a v2 4-section checkpoint with engine-filled `## 4` recent anchors (default `4` messages / `960` tokens). Once A1 deterministic checks and dual size-reduction gates pass, originals are archived losslessly in `zstd` before atomic replacement. See [Compaction principles and diagrams](docs/en/principles.md).

<p align="center">
  <img src="docs/benchmarks/v0.8.0-full-small-window/charts-en/pipeline-overview-en.svg" alt="Weave v0.8.0 Five-Stage Compaction, Deterministic Audit &amp; Lossless Archive Architecture" width="920"/>
</p>

## Installation and upgrade

> [!IMPORTANT]
> **Single-compaction-engine rule, mutual exclusion, and unsupported mixing**
> - **Single compaction plugin only**: Weave is designed solely to take over `@deepseek-ai/dsh-compaction-basic` independently. **Never** run Weave together with any other compaction plugin or local compaction proxy (such as `billion-context`, `dsh-world` with compaction swap enabled, or other third-party compaction engines/proxies); see [Configuration](docs/en/configuration.md) and [Troubleshooting](docs/en/troubleshooting.md).
> - **Automatic yield on third-party presets with a built-in compaction engine**: For any third-party Agent preset that ships its own compaction engine without `@deepseek-ai/dsh-compaction-basic`, Weave automatically skips taking over both the preset engine and `/compact` (effectively turning Weave off for that preset). Cross-engine mixing is unsupported.
> - **Mixed-engine issues are not accepted**: Any error, broken `/compact` command, or context anomaly caused by enabling multiple compaction plugins together, failing to **fully restart DSH** to clear leftover in-memory hooks and local proxy listeners, or mixing Weave with a third-party preset's built-in compaction engine will not be accepted.
> - Existing legacy sessions can be backed up and safely converted afterwards via `/compact migrate` after switching back to single-engine Weave and restarting DSH.

Supports **DeepSeek Harness `>=0.2.2-rc.1 <1.0.0-0`** (verified across multiple host releases and Desktop RPC setups on **Node.js 24.9+**). Stable releases are published to **[npm (`latest`)](https://www.npmjs.com/package/dsh-compaction-weave)** and [GitHub Releases](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest): installing `dsh-compaction-weave` from npm is recommended, while manual installs via `dsh-compaction-weave.tgz` (versionless latest asset) or `dsh-compaction-weave-0.8.0.tgz` are also supported.

> **Upgrade notice (`0.7.0 / 0.7.1` -> `0.8.0`)**: If an in-place update fails in Plugin Manager, disable and uninstall the older Weave version -> fully restart DSH -> install `0.8.0`. Starting in `0.7.2`, Weave ships self-contained single-file runtime bundles (`bundle-index.mjs` / `bundle-engine.mjs`) to prevent HMR submodule cache mismatches on future in-place upgrades.

### Desktop

- **Install from npm / plugin market (recommended for automatic updates)**: install `dsh-compaction-weave` via `dsh-market` (or enter package name `dsh-compaction-weave` under **Plugins → Add plugin**) to track the npm `latest` release channel.
- **Manual `.tgz` install / upgrade**:
  1. Download `dsh-compaction-weave.tgz` or `dsh-compaction-weave-0.8.0.tgz` from [Releases](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest).
  2. When upgrading, uninstall the existing Weave package on the **Plugins** page first while keeping archives and settings in the independent storage directory. Skip this step for a fresh installation.
  3. Open **Plugins → Add plugin**, enter the absolute path to the package (for example `C:/Downloads/dsh-compaction-weave-0.8.0.tgz`), then install and enable it.
  4. **Restart DSH** and verify the version on the plugin details page.

### Command line

Stop the target profile, then install or upgrade from npm (recommended — tracks `latest` and skips `allowBuilds`):

```bash
dsh plugin --profile web add dsh-compaction-weave
```

For offline or manual tarball installation, pass a local `.tgz` path instead:

```bash
dsh plugin --profile web add /absolute/path/dsh-compaction-weave-0.8.0.tgz
```

Replace `web` with your command-line profile name and restart that profile afterwards. Desktop users should follow the plugin manager steps above.

## Quick start

Once enabled, chat normally. By default, Weave uses the active conversation model for summarization and automatically plans compaction as context approaches the trigger threshold (targeting at least a **20%** input reduction on automatic runs).

- **Manual compaction**: Type `/compact` in chat to compact immediately or resume an interrupted run, or pass `/compact <focus>` for a one-shot focus instruction; `/compact resume`, `/compact cancel`, `/compact discard`, and `/compact reset` control breakpoints and breaker counters directly.
- **Live progress & resumable compaction**: While compacting or migrating, a composer-aligned progress card above the input box displays monotonic total progress, active chunk counts, and concurrency, with an immediate **`[Pause]`** button. Pausing or crashing persists checkpoints safely—reopening the session shows **`[Resume]`** / **`[Discard]`**, and sending your next message automatically resumes from the checkpoint without redoing committed chunks (pausing cleanly with `CONTINUATION_PENDING_POLICY_CHANGED` for explicit confirmation if compaction policy changed in the meantime so paid pages and call budgets are never silently reset).
- **`billion-context` backup & migration**: When foreign `billion-context` folded nodes are detected in a session, the card offers a conditional one-click compatibility migration that snapshots an immutable SHA-256 baseline backup before rolling-wave compaction, with local-timezone snapshot restore built in.
- **Phase wrap-up request**: Ask the model to call `context_compact` after finishing a task phase. The tool returns `queued` to record the request; at the next safe step after the current tool batch finishes, Weave checks context growth and eligible span conditions, then either runs compaction (`compacted`, `partial`, or `failed`) or returns a non-compacting receipt such as `skipped` or `blocked`. Check the follow-up receipt for the outcome.
- **Look up original history**: When you need earlier errors, file paths, or code details verified, ask or prompt the model—it can call these tools on demand to query the local archive:

| Tool | Purpose |
| --- | --- |
| `context_compact` | Queue incremental-only context compaction at a task boundary without rewriting prior prefix checkpoints |
| `history_list` | List archived message ranges |
| `history_search` | Pure-JS BM25F search across archived event bodies and attachment metadata, supporting batched `queries[]`, line numbers, and inline short entries |
| `history_read` | Slice or paginate original archived messages and attachments by 1-based `[L#]` line numbers or literal substring filter |

## Basic settings

Three hot-savable experience presets (**Balanced** with `jit` single pre-warm at `>= 90%` enabled by default / **Cost Control** disabling background pre-warm / **Fast Long-Horizon**, switching presets never alters your summary model/route or relaxes provenance/requirement audits) sit at the top of **Settings → Context Compaction (Weave)**. **Saving applies immediately to subsequent operations without restarting DSH; an in-flight compaction keeps its original settings.** `windowProviderMap` (`provider/model` and explicit `provider/*` wildcards) is currently configured in `cordis.patch.yml`.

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

`v0.8.0` passes all static topology checks (`93` non-client ESM modules, `0`-cycle DAG) and **122 offline unit suites (`1,704` checks) + 9 DSH host integration suites (`1,839` total passing checks)**, and completes dual-regime `--strict-window` evaluation via [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench) across **`full` small-window (15 suites)** and **`long-100k` 100K long-horizon (12 suites / 70 concatenated chains / all 7 arms including `billion-context`)** with `328 + 304` paired pre-report self-checks passing (plus `v080-jit-ab-gate` validating default `jit` promotion):

### 1. Small-Window Full Benchmark (`full` · 15 Suites `P0 + B01–B14` · 6 Valid Arms · `--strict-window` · `high`)

> Full report: [`docs/benchmarks/v0.8.0-full-small-window/report.md`](docs/benchmarks/v0.8.0-full-small-window/report.md) · Sanitized summary: [`summary.json`](docs/benchmarks/v0.8.0-full-small-window/summary.json) (`17,325` requests / `$109.43` / `328` self-checks passed)

| Model (`high`) | Rank & Arm | Pareto Role | Completed | Pooled Acc / Ret. % | Official-Only Ret. % | GeoMean R (Cum. R) | Comp / E2E Wall | Total Cost | Key Delta (`dsh-basic` / `v0.7.1`) |
| --- | --- | --- | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| **GPT-6.1 Sol** | **#1 `compaction-weave-v080`** | **★ Frontier (Quality Leader)** | **99.05%** | **75.12% / 93.83%** | **93.68%** | `2.36×` (`5.06×`) | **96.6 s** / **222.8 s** | **`$13.11`** | vs `dsh-basic`: **8W-6T-0L** (`ΔAcc` **`+38.65 pp`**, E2E `-22.3%`, Cost `-11.3%`); vs `v0.7.1`: Ret **`+11.21 pp`**, Comp **`-53.8%`**, Cost **`-28.8%`** |
| **GPT-6.1 Sol** | #2 `compaction-weave-v071` | — | 92.89% | 66.23% / 82.62% | 82.20% | `2.23×` (`4.91×`) | 209.4 s / 327.2 s | `$18.42` | Prior release (`17` capacity blocks / `4` over-limit) |
| **GPT-6.1 Sol** | #3 `naive-summary` | ★ Frontier (High R) | 100.00% | 40.09% / 49.60% | 48.40% | **`2.63×`** | 222.2 s / 323.2 s | `$15.00` | Unaudited summary baseline |
| **GPT-6.1 Sol** | #4 `dsh-basic` | — (Dominated) | 90.00% | 36.47% / 45.49% | 44.19% | `2.50×` | 197.2 s / 316.0 s | `$20.38` | Built-in DSH baseline |
| **DeepSeek-V4.1-Flash** | **#1 `compaction-weave-v080`** | **★ Frontier (Quality Leader)** | **99.05%** | **72.54% / 94.96%** | **94.84%** | `2.79×` (`5.73×`) | **62.8 s** / 105.6 s | `$2.37` | vs `dsh-basic`: **6W-6T-2L** (`ΔAcc` **`+26.29 pp`**, E2E `-10.1%`, Cost `+13.0%`); vs `v0.7.1`: Ret **`+11.20 pp`**, Comp **`-29.5%`**, Cost **`-7.4%`** |
| **DeepSeek-V4.1-Flash** | #2 `compaction-weave-v071` | — | 89.79% | 63.98% / 83.76% | 83.36% | `2.52×` (`5.56×`) | 89.0 s / 129.6 s | `$2.56` | Prior release |
| **DeepSeek-V4.1-Flash** | #3 `dsh-basic` | — (Dominated) | 94.28% | 46.24% / 60.54% | 59.58% | `3.24×` | 75.9 s / **101.7 s** | **`$1.99`** | Lowest small-window spend; severe retention drop |
| **DeepSeek-V4.1-Flash** | #4 `naive-summary` | ★ Frontier (High R) | 100.00% | 46.14% / 60.40% | 59.43% | **`4.05×`** | 140.8 s / 190.8 s | `$3.08` | Aggressive compression at large quality loss |

### 2. 100K Long-Horizon Multi-Task Benchmark (`long-100k` · 12 Suites / 70 Chains · All 7 Arms · `--strict-window`)

> Full report: [`docs/benchmarks/v0.8.0-long-100k/report.md`](docs/benchmarks/v0.8.0-long-100k/report.md) · Sanitized summary: [`summary.json`](docs/benchmarks/v0.8.0-long-100k/summary.json) (`0` missing base tasks / `98,709` requests / `>3.9B` input tokens / `$376.35` / `304` self-checks passed)

| Model (`high`) | Rank & Arm | Pareto Role | Completed | Pooled Acc / Ret. % | Official-Only Ret. % | GeoMean R (Cum. R) | Comp / E2E Wall | Total Cost | vs `dsh-basic` & Uncompressed |
| --- | --- | --- | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| **GPT-6.1 Sol** | **#1 `compaction-weave-v080`** | **★ Frontier (Quality Leader)** | **100.00%** (`0` failed) | **80.41% / 98.43%** | **98.37%** | `5.09×` (`7.61×`) | **46.1 s / 1295.4 s (`-4.1%` vs base)** | `$39.86` | **8W-1T-3L** (`ΔAcc` **`+21.66 pp`**, E2E `-66.4 s`, Cost `+20.9%`) |
| **GPT-6.1 Sol** | #2 `naive-summary` | — | 100.00% | 60.39% / 73.93% | 72.98% | `5.33×` (`8.16×`) | 336.5 s / 1577.4 s | `$33.18` | Very slow summarization |
| **GPT-6.1 Sol** | #3 `dsh-basic` | ★ Frontier (High R) | 100.00% | 58.75% / 71.92% | 70.90% | **`6.71×`** | 112.9 s / 1361.9 s | **`$32.96`** | High-compression reference baseline |
| **GPT-6.1 Sol** | #4 `compaction-weave-v071` `[<70%]` | — | 79.51% (`18` failed) | 56.44% / 69.08% | 67.96% | `4.46×` | 85.1 s / 1091.6 s | `$30.86` | Blocked on long spans (fixed in `v0.8.0`) |
| **GPT-6.1 Sol** | #6 `billion-context` `[<70%]` | — | 75.37% (`20` 400-over) | 45.10% / 55.20% | 53.58% | `2.57×` | — / 1463.4 s | `$35.55` | `20` × `CONTEXT_LENGTH_EXCEEDED` |
| **DeepSeek-V4.1-Flash** | **#1 `compaction-weave-v080`** | **★ Frontier (Quality Leader)** | **100.00%** (`0` failed) | **77.20% / 98.84%** | **`99.14%` (sole ≥70% arm)** | `5.13×` (`7.77×`) | **25.2 s / 537.1 s (`-5.0%` vs base)** | `$3.64` | **8W-1T-3L** (`ΔAcc` **`+24.16 pp`** / Official **`+25.14 pp`**, Cost `+18.7%`) |
| **DeepSeek-V4.1-Flash** | #2 `naive-summary` `[<70% Off.]` | ★ Frontier (High R) | 100.00% | 55.46% / 71.00% | 69.90% | **`7.16×`** | 67.9 s / 612.5 s | `$3.91` | Falls below 70% threshold on Official-Only |
| **DeepSeek-V4.1-Flash** | #3 `dsh-basic` `[<70%]` | — | 100.00% | 53.04% / 67.91% | 66.69% | `7.14×` | 31.1 s / 534.0 s | **`$3.06`** | Below 70% threshold across both views |
| **DeepSeek-V4.1-Flash** | #4 `compaction-weave-v071` `[<70%]` | — | 77.99% (`20` failed) | 48.95% / 62.67% | 61.25% | `4.50×` | 35.8 s / 334.0 s | `$2.82` | Capacity blocks on dense chains |
| **DeepSeek-V4.1-Flash** | #6 `billion-context` `[<70%]` | — | 78.24% (`19` 400-over) | 41.94% / 53.69% | 51.93% | `2.08×` | — / 730.0 s | `$4.53` | `19` × `CONTEXT_LENGTH_EXCEEDED` |

<table>
  <thead>
    <tr>
      <th align="center">Small-Window Pareto Frontier (GPT-6.1 Sol)</th>
      <th align="center">Small-Window Pareto Frontier (DeepSeek-V4.1-Flash)</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center">
        <img src="docs/benchmarks/v0.8.0-full-small-window/charts-en/pareto-scatter-gpt-6.1-sol.svg" alt="Small-Window Pareto Scatter (GPT-6.1 Sol)" width="440"/>
      </td>
      <td align="center">
        <img src="docs/benchmarks/v0.8.0-full-small-window/charts-en/pareto-scatter-deepseek-v4.1-flash.svg" alt="Small-Window Pareto Scatter (DeepSeek-V4.1-Flash)" width="440"/>
      </td>
    </tr>
    <tr>
      <td align="center">
        <img src="docs/benchmarks/v0.8.0-long-100k/charts-en/capability-radar-gpt-6.1-sol.svg" alt="100K Capability Radar (GPT-6.1 Sol)" width="440"/>
      </td>
      <td align="center">
        <img src="docs/benchmarks/v0.8.0-long-100k/charts-en/capability-radar-deepseek-v4.1-flash.svg" alt="100K Capability Radar (DeepSeek-V4.1-Flash)" width="440"/>
      </td>
    </tr>
  </tbody>
</table>

- **Transparent trade-offs & anomaly disclosure**:
  - **100K cost vs retention trade-off**: In `long-100k`, `v0.8.0` preserves ~`19.2k–19.6k` post-compaction context (`R ≈ 5.1×`) rather than aggressively crushing down to `~12k` like `dsh-basic` (`R ≈ 6.7–7.1×`), costing **`+18.7%–20.9%`** more USD in exchange for **`+21.7 to +25.1 pp` higher retention** (`98.4%–99.1%` of uncompressed) and **faster E2E latency than running uncompressed (`-4.1% / -5.0%`)**. On small-window DeepSeek, higher task completion steps (`+39.9%`) add `+13.0%` cost over `dsh-basic`.
  - **Aligned denominator & residual edge anomalies**: On small-window `full`, `uncompressed` completed `3/5` on GPT `B03` (`BASELINE_INCOMPLETE`), so retention denominators align strictly to completed baseline tasks; `v0.8.0` logged `4` extreme-small-window `B12` failures (`3` `CONTEXT_LENGTH_EXCEEDED` + `1` `CONTINUATION_TOO_LARGE`) and `2` completed `B05` DeepSeek `WINDOW_OVERFLOW` warnings (vs `21` failures on `v0.7.1` and `23` on `dsh-basic`). On `long-100k`, `v0.8.0` achieved **140/140 chain completion (`0` failures)** with only `1` completed `B06` GPT `WINDOW_OVERFLOW` warning (vs `38` failures on `v0.7.1` and `39` on `billion-context`).
  - **Open reproduction**: Harness code and generators live at [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench); complete per-suite tables, radar/Pareto charts, and JIT A/B gate evidence appear in [Testing](docs/en/testing.md) (with `v0.7.1` archived at [`docs/benchmarks/v0.7.1-full-4arm/report.md`](docs/benchmarks/v0.7.1-full-4arm/report.md)).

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
