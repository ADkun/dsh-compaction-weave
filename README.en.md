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

<img src="docs/benchmarks/v0.7.1-full-4arm/charts/hero-benchmark-en.svg" alt="v0.7.1 Full 4-Arm Dual-Model Open Benchmark Overview" width="920"/>

<p><sub><a href="#tests-and-verification">Jump to leaderboards</a> · <a href="docs/benchmarks/v0.7.1-full-4arm/report.md">Full report</a> · <a href="docs/benchmarks/v0.7.1-full-4arm/summary.json">Summary JSON</a> · <a href="https://github.com/NightFrost42/agent-compaction-bench">agent-compaction-bench</a></sub></p>

</div>

## Why Weave?

Long sessions accumulate tool outputs, logs, superseded plans, and repeated discussion. Under the default configuration, DSH Compaction Weave uses a **layered compaction strategy**—handling oversized tool outputs and stale history at zero LLM cost first, summarizing only when needed—to preserve **the current task, active user requirements, completed progress, and the next step**, while archiving original messages and attachments locally for on-demand lookup:

- **Layered compaction & cache friendliness**: Non-error bulky tool results outside the hot region are archived and folded into compact previews with lookup pointers first, skipping LLM calls whenever folding alone meets the target; when summarization is required, stable prefixes and prior checkpoints stay intact, keeping same-route prompt prefixes cache-friendly within budget.
- **Source isolation, redacted re-injection & objective audits**: Uses message roles and explicit quotation tags to tell genuine user instructions apart from logs, fetched pages, and tool outputs; verifies numbers/units, conditions, affirmative/negated polarity, approval provenance, and explicit progress facts after summarization, while skipping sensitive paths and redacting secrets/keys before re-injecting recent workspace files.
- **Resumable progress & lossless local archive lookup**: Splits oversized histories into resumable chunks and continuation pages persisted safely across pauses or crashes; stores replaced originals and images in lossless `zstd` disk archives queryable anytime via built-in lookup tools.

## How compaction works

When context reaches the trigger threshold, resumes after idle time, or receives a compaction request under default archiving, Weave first checks whether zero-LLM folding is enough on its own. Otherwise it selects a tool-balanced span of earlier history, requests a structured candidate summary, and fills recent verbatim user quotes into the checkpoint. Once requirement audits and dual size-reduction checks pass, Weave archives the originals on disk and commits the history replacement transactionally. See [Compaction principles and diagrams](docs/en/principles.md) for the full layered design, budget formulas, and recovery guarantees.

<p align="center">
  <img src="docs/benchmarks/v0.7.1-full-4arm/charts/pipeline-overview-en.svg" alt="Weave Layered Compaction &amp; Lossless Archive Workflow" width="920"/>
</p>

## Installation and upgrade

> [!IMPORTANT]
> **Single-compaction-engine rule, mutual exclusion, and unsupported mixing**
> - **Single compaction plugin only**: Weave is designed solely to take over `@deepseek-ai/dsh-compaction-basic` independently. **Never** run Weave together with any other compaction plugin or local compaction proxy (such as `billion-context`, `dsh-world` with compaction swap enabled, or other third-party compaction engines/proxies); see [Configuration](docs/en/configuration.md) and [Troubleshooting](docs/en/troubleshooting.md).
> - **Automatic yield on third-party presets with a built-in compaction engine**: For any third-party Agent preset that ships its own compaction engine without `@deepseek-ai/dsh-compaction-basic`, Weave automatically skips taking over both the preset engine and `/compact` (effectively turning Weave off for that preset). Cross-engine mixing is unsupported.
> - **Mixed-engine issues are not accepted**: Any error, broken `/compact` command, or context anomaly caused by enabling multiple compaction plugins together, failing to **fully restart DSH** to clear leftover in-memory hooks and local proxy listeners, or mixing Weave with a third-party preset's built-in compaction engine will not be accepted.
> - Existing legacy sessions can be backed up and safely converted afterwards via `/compact migrate` after switching back to single-engine Weave and restarting DSH.

Supports **DeepSeek Harness `>=0.2.2-rc.1 <1.0.0-0`** (verified across multiple host releases and Desktop RPC setups on **Node.js 24.9+**). Stable releases are published to **[npm (`latest`)](https://www.npmjs.com/package/dsh-compaction-weave)** and [GitHub Releases](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest): installing `dsh-compaction-weave` from npm is recommended, while manual installs via `dsh-compaction-weave.tgz` (versionless latest asset) or `dsh-compaction-weave-0.7.2.tgz` are also supported.

> **Upgrade notice (`0.7.0 / 0.7.1` -> `0.7.2`)**: If an in-place update fails in Plugin Manager, disable and uninstall the older Weave version -> fully restart DSH -> install `0.7.2`. Starting in `0.7.2`, Weave ships self-contained single-file runtime bundles (`bundle-index.mjs` / `bundle-engine.mjs`) to prevent HMR submodule cache mismatches on future in-place upgrades.

### Desktop

- **Install from npm / plugin market (recommended for automatic updates)**: install `dsh-compaction-weave` via `dsh-market` (or enter package name `dsh-compaction-weave` under **Plugins → Add plugin**) to track the npm `latest` release channel.
- **Manual `.tgz` install / upgrade**:
  1. Download `dsh-compaction-weave.tgz` or `dsh-compaction-weave-0.7.2.tgz` from [Releases](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest).
  2. When upgrading, uninstall the existing Weave package on the **Plugins** page first while keeping archives and settings in the independent storage directory. Skip this step for a fresh installation.
  3. Open **Plugins → Add plugin**, enter the absolute path to the package (for example `C:/Downloads/dsh-compaction-weave-0.7.2.tgz`), then install and enable it.
  4. **Restart DSH** and verify the version on the plugin details page.

### Command line

Stop the target profile, then install or upgrade from npm (recommended — tracks `latest` and skips `allowBuilds`):

```bash
dsh plugin --profile web add dsh-compaction-weave
```

For offline or manual tarball installation, pass a local `.tgz` path instead:

```bash
dsh plugin --profile web add /absolute/path/dsh-compaction-weave-0.7.2.tgz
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
| `history_search` | Search archived history by relevance |
| `history_read` | Read physical `[L#]` line slices, literal substring matches, or paginated messages/attachments |

## Basic settings

Three hot-savable experience presets (**Balanced** with `jit` single pre-warm at `>= 90%` enabled by default / **Cost Control** disabling background pre-warm / **Fast Long-Horizon**, switching presets never alters your summary model/route or relaxes provenance/requirement audits) sit at the top of **Settings → Context Compaction (Weave)**. **Saving applies immediately to subsequent operations without restarting DSH; an in-flight compaction keeps its original settings.**

| Setting | Default | Description |
| --- | --- | --- |
| Summary provider and model | Follow conversation | Leave blank to reuse the active chat model, or configure a dedicated summary model |
| Summary output limit | 8192 tokens | Maximum output length allowed for a single summary response |
| Summary concurrency | 2 | Bounded 1–6 parallel chunk generation with ordered serial commit; drops to 1 on HTTP 429 |
| Summary reasoning effort | `auto` | Route-aware by default (Anthropic same-route inherits session thinking for cache reuse; non-Anthropic caps active thinking to `low`; stays off when session thinking is disabled); manual levels also supported |
| Background summary pre-warm | `jit` | Enabled by default: read-only pre-warm at `>= 90%` effective auto threshold (idle / turn-end / long-loop `step-end`) when Stage-1 masking is insufficient (max 1/cycle); switch to `off` or pick **Cost Control** (`cost-control`) anytime to disable |
| Archive observation masking | On | Archive-backed 0-LLM folding of older oversized tool results before summarization, skipping LLM calls if target is met |
| Strict retention audit blocking | On | Retries and blocks summaries dropping active constraints; disabling (`auditBlockOnLoss: false`) relaxes pure coverage losses only, while **polarity reversals, hard value/unit/condition/range conflicts, and untrusted/fake approvals remain blocked** |
| Pressure breaker policy | `confirm` | Controls automatic compaction after repeated failures: Retry / 2-step Confirm bypass (`confirm`), warn & bypass under request budget (`degrade`), or strictly block (`block`) |
| Automatic trigger ratio | 80% | Combined with next-reply output reservation and headroom to set the trigger threshold |
| Minimum reduction | 20% | Target input space reduction for automatic compaction planning |
| Retry count / delay / timeout | 2 / 1 s / 180 s | Exponentially backed-off retries (capped at 30 s) and per-attempt timeout |
| Compact after inactivity | Off | Presets or custom 1–43200 minutes (30 days); runs 0-LLM cleanup and optional idle summary when returning after the gap |

**Clear (follow session model)** clears both the model override and output limit while saving the rest of the hot-applied controls. See [Configuration](docs/en/configuration.md) and [Compaction principles and diagrams](docs/en/principles.md) for layered compaction toggles, file re-injection, image/archive watermarks, CJK budget weights, custom reference channels, `dsh-world` coexistence, and restrictions when local archiving is disabled (`archiveEnabled: false`).

## Tests and verification

`0.7.1` passed all static topology checks (`314` release files / `93` non-client ESM modules, `0`-cycle DAG) and full offline unit regressions (**113 suites / 1,719 checks**, `0` failures), completed the full 4-arm dual-model benchmark via [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench), and retained its bounded dual-model experiment decisions (`persisted-output` at `32768`, `sessionMemoryMode` at `'off'`). The preceding `0.7.0` baseline also passed **dual local DSH host integration runs across `0.2.2-rc.3` and `0.2.3-alpha.2`** (`110` unit suites + `8` host suites = **1,804 / 1,804** cases passed on each runtime) and standalone source packaging verification.

### `v0.7.1` Full 4-Arm Dual-Model Open Benchmark (2026-12-01)

Evaluated with [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench) (`12` suites `P0 + B01–B11`, `48` curated tasks, dual-model `high`, task-count weighting, `5,240` requests, `$33.00` total spend; verified by `[SELF-CHECK PASS]` `168` paired assertions and `100%` matching read-only `replay-verify` across all 7 core aggregate sections). See the full verbatim report at [`docs/benchmarks/v0.7.1-full-4arm/report.md`](docs/benchmarks/v0.7.1-full-4arm/report.md) and sanitized summary JSON at [`docs/benchmarks/v0.7.1-full-4arm/summary.json`](docs/benchmarks/v0.7.1-full-4arm/summary.json):

| Model (`high`) | Rank & Arm | Pareto Role | Completed | Pooled Acc / Ret. % | Official-Only Ret. % | Weighted R | E2E Δ% | Total Cost | vs `dsh-basic` (All Samples) |
| --- | --- | --- | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| **GPT-6.1 Sol** | **#1 `compaction-weave`** | **★ Frontier (Quality Leader)** | **100.00%** (0 failed) | **71.68%** / **`100.37%`** | **`100.39%`** | `2.95×` | `+19.6%` | `$6.09` | **3W-7T-1L** (task **7W-38T-2L**, `ΔAcc` **`+3.99 pp`** / Official **`+4.17 pp`**, comp **`-9,869 ms`**) |
| **GPT-6.1 Sol** | #2 `dsh-basic` | ★ Frontier (High Compression) | 98.48% (`B10` 1 failed) | 67.69% / 94.78% | 94.45% | **3.22×** | +13.9% | **$4.20** | Reference baseline |
| **GPT-6.1 Sol** | #3 `billion-context` | — (Dominated) | 100.00% | 67.18% / 94.07% | 94.85% | 2.32× | +54.0% | $9.77 | 2W-6T-3L (`ΔAcc -0.51 pp`, cost `+131.1%`) |
| **DeepSeek-V4.1-Flash** | **#1 `compaction-weave`** | **★ Frontier (Quality Leader)** | **100.00%** (0 failed) | **74.47%** / **`109.37%`** | **`110.00%`** | `3.15×` | `+51.8%` | `$0.80` | **5W-6T-0L undefeated** (task **10W-35T-2L**, `ΔAcc` **`+11.17 pp`** / Official **`+11.67 pp`**, cache **`+1.38 pp`**, E2E **`-0.8 s`**) |
| **DeepSeek-V4.1-Flash** | #2 `billion-context` | — (Dominated) | 100.00% | 71.55% / 105.08% | 105.42% | 2.05× | +93.9% | $1.18 | 3W-7T-1L (`ΔAcc +8.24 pp`, cost `+163.8%`) |
| **DeepSeek-V4.1-Flash** | #3 `dsh-basic` | ★ Frontier (High Compression) | 93.94% (`B05` 2 failed) | 63.30% / 92.97% | 92.50% | **3.96×** | +37.7% | **$0.32** | Reference baseline |

<table>
  <thead>
    <tr>
      <th align="center">Capability Profile (Capability Radar)</th>
      <th align="center">5D Engineering Trade-offs (Engineering Radar)</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center">
        <img src="docs/benchmarks/v0.7.1-full-4arm/charts-en/capability-radar-gpt-6.1-sol.svg" alt="Capability Radar (GPT-6.1 Sol)" width="440"/>
      </td>
      <td align="center">
        <img src="docs/benchmarks/v0.7.1-full-4arm/charts-en/engineering-radar-gpt-6.1-sol.svg" alt="Engineering Trade-off Radar (GPT-6.1 Sol)" width="440"/>
      </td>
    </tr>
    <tr>
      <td align="center">
        <img src="docs/benchmarks/v0.7.1-full-4arm/charts-en/capability-radar-deepseek-v4.1-flash.svg" alt="Capability Radar (DeepSeek-V4.1-Flash)" width="440"/>
      </td>
      <td align="center">
        <img src="docs/benchmarks/v0.7.1-full-4arm/charts-en/engineering-radar-deepseek-v4.1-flash.svg" alt="Engineering Trade-off Radar (DeepSeek-V4.1-Flash)" width="440"/>
      </td>
    </tr>
  </tbody>
</table>

- **Objective engineering trade-offs**: On both models, `compaction-weave` holds the Pareto Quality Leader frontier with `100.00%` completion (`0` crashes) and higher retention (`+3.99 pp` GPT / `+11.17 pp` DeepSeek) in exchange for moderate extra summary/on-demand lookup steps and spend (`$6.09` vs `$4.20` on GPT; `$0.80` vs `$0.32` on DeepSeek), whereas `dsh-basic` holds the high-compression/low-spend frontier (with `3` task failures across `B10`/`B05`). Both sit on distinct frontier endpoints and strictly dominate `billion-context 0.1.218`.
- **Dataset provenance, Floor rescues, and anomalies**: The `12` suites comprise Official benchmarks (`B01, B03, B05–B10`), Official+Stress (`B02, B11`), and Synthetic (`P0, B04`). On Floor (`0%` uncompressed baseline) suites: Weave was the sole arm to solve a GPT `B05` task (`1/3`, `87.50%` partial credit) and rescued `2/2 = 100%` of DeepSeek `B06` (SWE-bench Verified). Disclosed warnings/notices: Weave logged `1` `NO_TRIGGER_DRIFT` (`B07/cli__cli-278` on DeepSeek, `peakWire=24260 vs thr=18000`, completed `1/1`) plus `24` completed-task `AUDIT_RETRY` notices (`7` GPT / `17` DeepSeek); `dsh-basic` logged `3` task failures; `billion-context` logged `4` `NO_TRIGGER_DRIFT` (`B09`).
- **Open reproduction & historical archive**: Full harness source, raw JSONL logs, and interactive HTML report generators live in the standalone repo [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench). Detailed per-suite tables appear in [Testing](docs/en/testing.md) (historical `2026-11-25` `v0.6.0` three-way Magpie baseline archived in [docs/en/testing.md](docs/en/testing.md#060-historical-verification--live-three-way-comparison-baseline-validated-2026-11-28-live-capture-2026-11-25) and [`docs/benchmarks/v0.6.0-live-three-way.json`](docs/benchmarks/v0.6.0-live-three-way.json)).

> **Bounded scope of regex & heuristic guards**: Credential/PEM redaction (`lib/redact.js`), workspace sensitive-path denylisting (`lib/file-reinject.js`), and deterministic requirement/provenance auditing (`lib/audit/*`) are bounded defenses tuned for common real-world formats and native DSH tool outputs; they do not claim exhaustive coverage of arbitrary custom encodings or arbitrary open-world natural-language paraphrases. See [Architecture](docs/en/architecture.md).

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
