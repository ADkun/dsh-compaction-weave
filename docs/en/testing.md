[简体中文](../testing.md) · [English](testing.md)

# DSH Compaction Weave Testing Record (0.8.1)

## 0.8.1 Dual-Regime 7/8-Arm Same-Run Dual-Model Open Benchmarks (2026-12-05, agent-compaction-bench)

Completed full same-harness dual-regime evaluation on [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench) (MIT; spun out from this repo's early `benchmarks/` scaffold and independently maintained by the same author `NightFrost42`—full upstream dataset URLs, licenses, and reproduction commands are listed in [Open Reproducible Benchmark Harness & Upstream Dataset Provenance](#open-reproducible-benchmark-harness--upstream-dataset-provenance-agent-compaction-bench)) for **`v0.8.1` (release baseline `b469113`)** across **strict small-window stress (`full`, 7 arms)** and **100K long-horizon chained multi-task runs (`long-100k`, all 8 arms)**. All reports enforce `--strict-window` and Metrics v2 common-denominator accounting (failed tasks scored as `0`, total USD includes every failed/retried attempt):

> **Fair-Evaluation & Zero-Tuning Guarantee (Author's Pledge · Open Audit & Blind Testing Welcome)**:
> 1. **Zero benchmark-specific tuning or cheating**: Backed by the **100% open-source codebases and complete Git commit histories** of both `dsh-compaction-weave` and `agent-compaction-bench`, the author guarantees that `lib/` runtime code, `lib/prompt.js` prompts, `lib/audit/` deterministic redlines, and `history_search` selection contain **no dataset branches, task-ID special cases, answer-format shortcuts, or overfitting heuristics** (any experiment that regressed guardrails, such as the Wave 3 tail-slice hint, was openly reverted).
> 2. **Aligned defaults & zero cherry-picking**: All arms run out-of-the-box defaults in strictly isolated worker subprocesses (`PLUGIN_COEXISTENCE_FORBIDDEN`) under identical `--strict-window` budgets—with zero cherry-picking, every timeout/overflow/rejection scored as `0`, and all failures/retries disclosed verbatim.
> 3. **Open source accountability · Independent testing welcome**: Community reviewers are warmly invited to audit both repositories, run `--sampling random --seed <seed>` blind tests, or evaluate Weave on any third-party harness, model, or real-world workload; please open a public [GitHub Issue](https://github.com/NightFrost42/dsh-compaction-weave/issues/new/choose) to challenge or verify any result.

![v0.8.1 Dual-Regime Benchmark Overview (Small-Window 15 Suites × 100K Chained 12 Suites)](../benchmarks/v0.8.1-full-small-window/charts-en/hero-benchmark-en.svg)

---

### A. Strict Small-Window Benchmark (`full-7arm-all-varai-v081-b469113-c24-b11b12rejudged-high`)

- **Run metadata & independent verification**:
  - Generated at `2026-12-05T10:09:01.546Z` | Pre-report checks: **`[SELF-CHECK PASS]` (390 paired assertions)** | **`0` missing baseline tasks / `0` drift alerts**
  - Profile: `full` (**15 suites `P0 + B01–B14`**, `--strict-window`, `reasoningEffort: high`, `concurrency: 24`, `weighting: task-count`), **7 same-harness arms** (including re-evaluated `compaction-weave-v080` and `compaction-weave-v071`)
  - Verbatim report & sanitized summary: [Full Verbatim Report `../benchmarks/v0.8.1-full-small-window/report.md`](../benchmarks/v0.8.1-full-small-window/report.md) · [Sanitized Summary JSON `../benchmarks/v0.8.1-full-small-window/summary.json`](../benchmarks/v0.8.1-full-small-window/summary.json)

| Capability Profile (`v0.8.1` · `full`) | 2D Pareto Frontier (`v0.8.1` · `full`) |
| :---: | :---: |
| ![Capability Radar — GPT-6.1 Sol (high)](../benchmarks/v0.8.1-full-small-window/charts-en/capability-radar-gpt-6.1-sol.svg) | ![2D Pareto Scatter — GPT-6.1 Sol (high)](../benchmarks/v0.8.1-full-small-window/charts-en/pareto-scatter-gpt-6.1-sol.svg) |
| ![Capability Radar — DeepSeek-V4.1-Flash (high)](../benchmarks/v0.8.1-full-small-window/charts-en/capability-radar-deepseek-v4.1-flash.svg) | ![2D Pareto Scatter — DeepSeek-V4.1-Flash (high)](../benchmarks/v0.8.1-full-small-window/charts-en/pareto-scatter-deepseek-v4.1-flash.svg) |

#### GPT-6.1 Sol (`varai-test`, `high`) — All-Signal Leaderboard (12 suites, 110 tasks)

| Rank | Arm | Pareto Role | Completed % | Pooled Acc % | Pooled Ret. % | Official-Only Ret. % | Macro RoM % | Weighted R (Cum.) | Mean Post Tok | Comp Wall | E2E (s) | Total Cost |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave-v081`** | **★ Frontier (Quality Leader)** | **100.00%** | **86.63%** | **101.71%** | **101.75%** | **113.75%** | **2.52× (5.55×)** | 8.4k | **29.0 s** | **68.1 s** | **\$13.84** |
| 2 | `compaction-weave-v080` | — | 100.00% | 82.39% | 96.73% | 96.66% | 105.76% | 2.29× (5.00×) | 9.1k | 39.3 s | 81.5 s | \$14.78 |
| 3 | `compaction-weave-v071` | — | 89.79% | 64.69% | 75.96% | 75.43% | 91.17% | 2.27× (4.60×) | 9.6k | 45.0 s | 82.5 s | \$15.19 |
| 4 | `dsh-basic` `[Below Viability]` | — | 92.38% | 51.99% | 61.04% | 60.19% | 80.47% | 2.28× (4.97×) | 8.1k | 69.6 s | 104.7 s | \$24.19 |
| 5 | `naive-summary` `[Below Viability]` | — | 100.00% | 42.21% | 49.56% | 49.50% | 62.94% | 2.69× (6.14×) | 6.8k | 58.4 s | 93.0 s | \$14.05 |
| 6 | `sliding-window` `[Below Viability]` | — | 100.00% | 19.76% | 23.20% | 23.70% | 31.50% | **5.23×** (11.58×) | 3.8k | 13 ms | 30.8 s | \$2.54 |

- **Head-to-Head vs `dsh-basic`**: Bench **`7W-5T-2L`** (Task **`47W-58T-5L`**), **ΔAcc `+34.64 pp`** (Official-Only **`+35.28 pp`**), ΔR **`+0.25×`**, ΔCache **`+3.30 pp`**, ΔComp **`-41.1 s`**, E2E **`-34.8 s (-33.2%)`**, Total Cost **`-20.8%`** (steps `+45.5%`).
- **vs same-run `v0.8.0`**: **`+4.98 pp`** retention, **`+0.23×`** compression ratio, **`-26.4%`** compaction wall, **`-6.4%`** total cost (`$13.84` vs `$14.78`).

#### DeepSeek-V4.1-Flash (`varai-test`, `high`) — All-Signal Leaderboard (12 suites, 110 tasks)

| Rank | Arm | Pareto Role | Completed % | Pooled Acc % | Pooled Ret. % | Official-Only Ret. % | Macro RoM % | Weighted R (Cum.) | Mean Post Tok | Comp Wall | E2E (s) | Total Cost |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave-v081`** | **★ Frontier (Quality Leader)** | **99.52%** | **78.12%** | **97.29%** | **97.55%** | **109.73%** | 2.95× (6.40×) | 7.5k | **44.5 s** | **73.5 s** | \$2.14 |
| 2 | `compaction-weave-v080` | — | 99.05% | 71.78% | 89.40% | 89.15% | 101.58% | 2.79× (5.73×) | 8.1k | 62.8 s | 105.6 s | \$2.37 |
| 3 | `compaction-weave-v071` | — | 89.79% | 67.93% | 84.61% | 84.25% | 96.25% | 2.52× (5.42×) | 8.2k | 89.0 s | 129.6 s | \$2.56 |
| 4 | `dsh-basic` `[Below Viability]` | — | 94.28% | 49.69% | 61.88% | 61.00% | 82.64% | 3.24× (7.12×) | 5.9k | 75.9 s | 101.7 s | **\$1.99** |
| 5 | `naive-summary` `[Below Viability]` | — | 100.00% | 49.50% | 61.65% | 60.76% | 77.63% | 4.05× (9.10×) | 5.2k | 140.8 s | 190.8 s | \$3.08 |
| 6 | `sliding-window` `[Below Viability]` | — | 100.00% | 19.22% | 23.93% | 24.37% | 26.94% | **10.52×** (23.26×) | 2.6k | 5 ms | 37.8 s | \$0.44 |

- **Head-to-Head vs `dsh-basic`**: Bench **`8W-5T-1L`** (Official-Only **`8W-5T-0L`**, Task **`43W-55T-12L`**), **ΔAcc `+28.43 pp`** (Official-Only **`+29.21 pp`**), ΔComp **`-31.9 s`**, E2E **`-35.7 s (-36.0%)`**, ΔCache **`+3.39 pp`**, Total Cost `+4.2%` (steps `+32.5%`, ΔR `-0.36×`).
- **vs same-run `v0.8.0`**: **`+7.89 pp`** retention, **`-29.1%`** compaction wall, **`-30.4%`** E2E wall, **`-9.7%`** total cost (`$2.14` vs `$2.37`).

> **Small-Window Failure & Audit-Retry Disclosure**:
> - `compaction-weave-v081` finished **`0` failures** on GPT and hit only **`1` failure** on DeepSeek (`B12 / P20-CASE-001/d45`, `CONTEXT_LENGTH_EXCEEDED` `11,773 > 10,000` in the ultra-tight 10K window)—down from `2` on `v0.8.0`, `4` on `dsh-basic`, and `12` on `v0.7.1`.
> - Informational completed `AUDIT_RETRY` notices: `26` on `v0.8.1` (`13` GPT + `13` DeepSeek) vs `37` on `v0.8.0` and `37` on `v0.7.1`.

---

### B. 100K Long-Horizon Chained Multi-Task Benchmark (`long-100k-8arm-all-varai-v081-b469113-c24-b11b12rejudged-high`)

- **Run metadata & independent verification**:
  - Generated at `2026-12-05T10:59:22.726Z` | Pre-report checks: **`[SELF-CHECK PASS]` (352 paired assertions)** | **`0` missing baseline tasks / `0` drift alerts**
  - Profile: `long-100k` (`window = 100,000` / `thresholdRatio = 0.80` / `retainRatio = 0.10` / `--strict-window` / `reasoningEffort: high` / `concurrency: 24` / **12 suites, 70 multi-task chains**), **all 8 arms** (including `billion-context`, `v0.8.0`, and `v0.7.1`)
  - Verbatim report & sanitized summary: [Full Verbatim Report `../benchmarks/v0.8.1-long-100k/report.md`](../benchmarks/v0.8.1-long-100k/report.md) · [Sanitized Summary JSON `../benchmarks/v0.8.1-long-100k/summary.json`](../benchmarks/v0.8.1-long-100k/summary.json)

| 5D Engineering Trade-offs (`v0.8.1` · 100K) | 2D Pareto Frontier (`v0.8.1` · 100K) |
| :---: | :---: |
| ![Engineering Trade-off Radar — 100K GPT-6.1 Sol (high)](../benchmarks/v0.8.1-long-100k/charts-en/engineering-radar-gpt-6.1-sol.svg) | ![2D Pareto Scatter — 100K GPT-6.1 Sol (high)](../benchmarks/v0.8.1-long-100k/charts-en/pareto-scatter-gpt-6.1-sol.svg) |
| ![Engineering Trade-off Radar — 100K DeepSeek-V4.1-Flash (high)](../benchmarks/v0.8.1-long-100k/charts-en/engineering-radar-deepseek-v4.1-flash.svg) | ![2D Pareto Scatter — 100K DeepSeek-V4.1-Flash (high)](../benchmarks/v0.8.1-long-100k/charts-en/pareto-scatter-deepseek-v4.1-flash.svg) |

#### GPT-6.1 Sol (`varai-test`, `high`) — 100K Leaderboard (12 suites, 70 chains, 0 failures on Weave v0.8.0 / v0.8.1)

| Rank | Arm | Pareto Role | Completed % | Pooled Acc % | Pooled Ret. % | Official-Only Ret. % | Macro RoM % | Weighted R (Cum.) | Mean Post Tok | Comp Wall | E2E (s / Δ%) | Total Cost |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `compaction-weave-v080` | ★ Frontier (Quality Leader) | **100.00%** | **82.07%** | **93.51%** | **93.30%** | **93.42%** | 5.00× (7.52×) | 20.0k | 17.7 s | 519.1 s (+0.7%) | \$31.55 |
| **2** | **`compaction-weave-v081`** | **★ Frontier (Balanced)** | **100.00%** | **81.43%** | **92.79%** | **92.55%** | **92.97%** | **5.12× (7.73×)** | 19.2k | **13.7 s** | **406.9 s (-21.1%)** | **\$29.98 (-3.4% vs base)** |
| 3 | `dsh-basic` | ★ Frontier (High R) | 100.00% | 61.68% | 70.28% | 69.28% `[Below Viability]` | 77.11% | **6.41×** (10.00×) | 13.1k | 27.6 s | 476.2 s (-7.6%) | \$27.73 |
| 4 | `naive-summary` | — | 100.00% | 61.44% | 70.01% | 69.97% `[Below Viability]` | 75.23% | 5.39× (8.42×) | 15.7k | 51.3 s | 511.4 s (-0.8%) | \$27.61 |
| 5 | `compaction-weave-v071` `[Below Viability]` | — | 80.21% (18 failed) | 59.39% | 67.68% | 66.59% | 73.09% | 4.49× (6.59×) | 21.1k | 27.4 s | 383.9 s (-4.9%) | \$24.00 |
| 6 | `sliding-window` `[Below Viability]` | — | 100.00% | 45.71% | 52.08% | 51.55% | 56.52% | **10.64×** (16.40×) | 8.1k | 10 ms | 433.9 s (-15.8%) | \$16.70 |
| 7 | `billion-context` `[Below Viability]` | — | 76.78% (19 failed) | 44.35% | 50.53% | 51.90% | 52.15% | 2.67× (5.56×) | 24.9k | N/A (inline) | 683.7 s (-0.4%) | \$32.87 |

- **Head-to-Head vs `dsh-basic`**: Bench **`6W-1T-5L`** (Official-Only **`6W-0T-5L`**, Task **`32W-23T-15L`**), **ΔAcc `+19.75 pp`** (Official-Only **`+20.33 pp`**), ΔComp **`-13.9 s`**, E2E **`-69.3 s (-14.6%)`**; trade-offs: ΔR `-1.29×`, ΔCache `-0.56 pp`, Total Cost `+8.1%` (steps `+1.4%`).

#### DeepSeek-V4.1-Flash (`varai-test`, `high`) — 100K Leaderboard (12 suites, 70 chains, 0 failures on Weave v0.8.0 / v0.8.1)

| Rank | Arm | Pareto Role | Completed % | Pooled Acc % | Pooled Ret. % | Official-Only Ret. % | Macro RoM % | Weighted R (Cum.) | Mean Post Tok | Comp Wall | E2E (s / Δ%) | Total Cost |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `compaction-weave-v080` | ★ Frontier (Quality Leader) | **100.00%** | **78.75%** | **99.16%** | **99.47%** | **100.50%** | 5.13× (7.77×) | 19.2k | 25.2 s | 537.1 s (-5.0%) | \$3.64 |
| **2** | **`compaction-weave-v081`** | **★ Frontier (Balanced)** | **100.00%** | **78.43%** | **98.76%** | **98.71%** | **99.95%** | **5.23× (8.01×)** | 18.6k | **24.3 s** | **288.3 s (-49.0%)** | \$3.72 |
| 3 | `naive-summary` | ★ Frontier (High R) | 100.00% | 57.17% | 71.98% | 70.94% | 80.04% | **7.16×** (11.25×) | 12.1k | 67.9 s | 612.5 s (+8.3%) | \$3.91 |
| 4 | `dsh-basic` `[Below Viability]` | — | 100.00% | 53.83% | 67.78% | 66.58% | 76.32% | 7.14× (11.23×) | 11.7k | 31.1 s | 534.0 s (-5.5%) | **\$3.06** |
| 5 | `compaction-weave-v071` `[Below Viability]` | — | 77.99% (20 failed) | 51.06% | 64.29% | 62.96% | 72.39% | 4.50× (6.12×) | 22.5k | 35.8 s | 334.0 s (+11.4%) | \$2.82 |
| 6 | `sliding-window` `[Below Viability]` | — | 100.00% | 44.57% | 56.12% | 56.27% | 59.69% | 10.96× (17.12×) | 7.8k | 17 ms | 543.1 s (-3.9%) | \$2.40 |
| 7 | `billion-context` `[Below Viability]` | — | 78.24% (19 failed) | 41.59% | 52.37% | 50.59% | 62.55% | 2.08× (5.03×) | 27.1k | N/A (inline) | 730.0 s (-5.0%) | \$4.53 |

- **Head-to-Head vs `dsh-basic`**: Bench **`7W-2T-3L`** (Official-Only **`7W-1T-3L`**, Task **`39W-18T-13L`**), **ΔAcc `+24.60 pp`** (Official-Only **`+25.32 pp`**), ΔComp **`-7.5 s`**, E2E **`-245.8 s (-46.0%)`**, ΔCache **`+3.96 pp`**; trade-offs: ΔR `-1.88×`, Total Cost `+21.4%` (steps `+8.8%`).

> **100K Reliability & Version Trade-Off Disclosure**:
> - `compaction-weave-v081` completed **140 / 140 chains (`100.00%`, `0` failures, `0` drift alerts)** across both models—compared with **`38` failures** on `v0.7.1` and **`38` `CONTEXT_LENGTH_EXCEEDED` failures** on `billion-context`.
> - **vs same-run `v0.8.0`**: `v0.8.1` runs **21.6% faster on GPT** (`406.9s` vs `519.1s`) with **5.0% lower cost** (`$29.98` vs `$31.55`, beating uncompressed by `-3.4%`) and **46.3% faster on DeepSeek** (`288.3s` vs `537.1s`) at slightly higher `R=5.23×`, trading `0.40–0.72 pp` run variance while staying at `92.79%` / `98.76%` frontier retention. Completed `AUDIT_RETRY` notices: `31` (`14` GPT + `17` DeepSeek) vs `36` on `v0.8.0` and `33` on `v0.7.1`.

---

## 0.8.1 Engineering Test Baseline (2026-12-05)

Under Windows / Node.js `v24.19.0` (release baseline `b469113`):

| Verification gate | Scope & conditions | Result | Reference |
| --- | --- | --- | --- |
| **Static & DAG topology (`npm run check`)** | `368` release files, package `0.8.1`, relative links/images, personal-path gate, bundle SHA-256 sync | **93 non-client ESM modules, 0 cycles passed** | [../../scripts/check.mjs](../../scripts/check.mjs) |
| **Offline unit suites (`npm test`)** | Separate child processes + isolated temp `DSH_HOME` (legacy prose regex specs archived in [`test/archived-regex/`](../../test/archived-regex/README.md)) | **130 suites, 1,764 checks passed, 0 failures** | [../test-results.json](../test-results.json), [../../test/v081-b13-chrono-precision-and-open-turn-hardwall.mjs](../../test/v081-b13-chrono-precision-and-open-turn-hardwall.mjs) |
| **Real DSH host integration (`npm run test:host`)** | `--host-modules` against DSH host runtime (`0.2.2-rc.1`) | **9 host suites + 130 offline = 139 suites, 1,899 checks passed, 0 failures** | [../test-results.json](../test-results.json), [../../.github/workflows/ci.yml](../../.github/workflows/ci.yml) |
| **Release bundle verification (`npm run pack:release`)** | `0.8.1` tarball, `dsh-compaction-weave.tgz`, source tarball, `SHA256SUMS.txt` | **Passed (`181` runtime files / `368` source files, 0 leaks)** | [../../scripts/release.mjs](../../scripts/release.mjs) |

---

## Historical Release Comparison (0.8.0 / 0.7.1 / 0.7.0)

<details>
<summary>Expand <code>0.8.0</code> Dual-Regime Benchmark & Test Baseline (2026-12-03 / 2026-12-04)</summary>

### 0.8.0 Dual-Regime 7-Arm Dual-Model Open Benchmark Evaluation (2026-12-03, agent-compaction-bench)

Completed full dual-regime dual-model evaluation on the standalone open-source harness [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench) across both **strict small-window stress (`full`)** and **100K long-horizon chained multi-task runs (`long-100k`)**. All reports run with `--strict-window` and Metrics v2 common-denominator accounting (failed tasks scored as `0`, incomplete baselines paired strictly to completed baseline `taskIds`, and total USD includes every failed/retried attempt):

![v0.8.0 Dual-Regime Benchmark Overview (Small-Window 15 Suites × 100K Chained 12 Suites)](../benchmarks/v0.8.0-full-small-window/charts-en/hero-benchmark-en.svg)

---

### A. Strict Small-Window Benchmark (`full-7arm-v080-high`)

- **Run metadata & independent verification**:
  - Generated at `2026-12-02T23:58:45.383Z` | Pre-report checks: **`[SELF-CHECK PASS]` (328 paired assertions)**
  - Profile: `full` (**15 suites `P0 + B01–B14`**, `--strict-window`, `reasoningEffort: high`, `concurrency: 64`, `weighting: task-count`), **6 active arms** (unregistered legacy `billion-context` trace filtered out by default)
  - Global billing: **`17,325`** requests, **`\$109.43` (`\$109.4333`)** total (`gpt-6.1-sol`: `8,125` reqs / `103,059,482` input tok / `52,920,473` cached **`51.35%`** / `8,603,637` output tok / **`\$95.8033` (`\$95.80`)**; `deepseek-v4.1-flash`: `8,552` reqs / `117,236,105` input tok / `77,111,109` cached **`65.77%`** / `11,878,074` output tok / **`\$13.3769` (`\$13.38`)**; Judge: `648` reqs / **`\$0.2530`**)
  - Verbatim report & sanitized summary: [Full Verbatim Report `../benchmarks/v0.8.0-full-small-window/report.md`](../benchmarks/v0.8.0-full-small-window/report.md) · [Sanitized Summary JSON `../benchmarks/v0.8.0-full-small-window/summary.json`](../benchmarks/v0.8.0-full-small-window/summary.json)

| Capability Profile (GPT-6.1 Sol) | 2D Pareto Frontier (GPT-6.1 Sol) |
| :---: | :---: |
| ![Capability Radar — GPT-6.1 Sol (high)](../benchmarks/v0.8.0-full-small-window/charts-en/capability-radar-gpt-6.1-sol.svg) | ![2D Pareto Scatter — GPT-6.1 Sol (high)](../benchmarks/v0.8.0-full-small-window/charts-en/pareto-scatter-gpt-6.1-sol.svg) |
| ![Capability Radar — DeepSeek-V4.1-Flash (high)](../benchmarks/v0.8.0-full-small-window/charts-en/capability-radar-deepseek-v4.1-flash.svg) | ![2D Pareto Scatter — DeepSeek-V4.1-Flash (high)](../benchmarks/v0.8.0-full-small-window/charts-en/pareto-scatter-deepseek-v4.1-flash.svg) |

#### GPT-6.1 Sol (`shep`, `high`) — All-Signal Leaderboard (14 suites, 110 tasks)

| Rank | Arm | Pareto Role | Completed % | Pooled Acc % | Pooled Ret. % | Official-Only Ret. % | Macro RoM % | Weighted R (Cum.) | Mean Post Tok | Comp Wall | E2E (s) | Total Cost |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave-v080`** | **★ Frontier (Quality Leader)** | **99.05%** | **75.12%** | **93.83%** | **93.68%** | **96.80%** | 2.36× (5.06×) | 9.0k | **96.6 s** | **222.8 s** | **\$13.11** |
| 2 | `compaction-weave-v071` | — | 92.89% | 66.23% | 82.62% | 82.22% | 81.02% | 2.23× (4.91×) | 9.0k | 209.4 s | 327.2 s | \$18.42 |
| 3 | `naive-summary` | ★ Frontier (High Compression) | 100.00% | 40.09% | 49.60% | 48.36% | 65.84% | 2.63× (6.05×) | 7.1k | 222.2 s | 323.2 s | \$15.00 |
| 4 | `dsh-basic` | — | 90.00% | 36.47% | 45.49% | 44.14% | 62.30% | 2.50× (5.39×) | 7.5k | 197.2 s | 316.0 s | \$20.38 |
| 5 | `sliding-window` `[Below Viability]` | — | 100.00% | 18.97% | 24.08% | 23.82% | 30.90% | **5.40×** (11.86×) | 3.8k | 7 ms | 71.4 s | \$2.26 |

- **Head-to-Head vs `dsh-basic`**: Bench **`8W-6T-0L`** (Task **`54W-51T-5L`**), **ΔAcc `+38.65 pp`** (Official-Only **`+39.37 pp`**), ΔComp **`-85.6 s`**, E2E **`-66.6 s (-22.3%)`**, ΔCache **`+5.41 pp`**, Total Cost **`-11.3%`** (trade-off: steps `+44.9%`, ΔR `-0.12×`).
- **vs `v0.7.1`**: **`+11.21 pp`** retention, **`-53.8%`** compaction wall (**2.17× faster**), and **`-28.8%`** total spend.

#### DeepSeek-V4.1-Flash (`direct`, `high`) — All-Signal Leaderboard (12 effective signal suites; `B05`/`B06` Floor reported separately)

| Rank | Arm | Pareto Role | Completed % | Pooled Acc % | Pooled Ret. % | Official-Only Ret. % | Macro RoM % | Weighted R (Cum.) | Mean Post Tok | Comp Wall | E2E (s) | Total Cost |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave-v080`** | **★ Frontier (Quality Leader)** | **99.05%** | **72.54%** | **94.96%** | **94.84%** | **105.46%** | 2.79× (5.73×) | 8.1k | **62.8 s** | **105.6 s** | **\$2.37** |
| 2 | `compaction-weave-v071` | — | 89.79% | 63.98% | 83.76% | 83.33% | 91.29% | 2.52× (5.53×) | 7.9k | 89.0 s | 127.0 s | \$2.56 |
| 3 | `dsh-basic` | — | 94.28% | 46.24% | 60.54% | 59.54% | 75.56% | 3.24× (6.91×) | 5.9k | 75.9 s | 101.7 s | \$1.99 |
| 4 | `naive-summary` | ★ Frontier (High Compression) | 100.00% | 46.14% | 60.40% | 59.39% | 72.16% | 4.05× (9.08×) | 4.9k | 140.8 s | 173.4 s | \$3.08 |
| 5 | `sliding-window` `[Below Viability]` | — | 100.00% | 19.35% | 25.33% | 24.48% | 32.02% | **10.52×** (21.52×) | 2.1k | 3 ms | 29.1 s | \$0.44 |

- **Head-to-Head vs `dsh-basic`**: Bench **`6W-6T-2L`** (Task **`39W-58T-13L`**), **ΔAcc `+26.29 pp`** (Official-Only **`+26.78 pp`**), ΔComp **`-13.6 s`**, E2E **`-10.1 s (-10.1%)`**, ΔCache **`+3.55 pp`**, Total Cost `+13.0%` (steps `+39.9%`, ΔR `-0.51×`).
- **vs `v0.7.1`**: **`+11.20 pp`** retention, **`+9.26 pp`** completion, **`-29.5%`** compaction wall, **`-7.4%`** total cost.

> **Small-Window Failure & Baseline Disclosure**:
> - `uncompressed` finished `3/5` on GPT `B03` (`⚠️ BASELINE_INCOMPLETE`); retention ratios align strictly to completed baseline task IDs.
> - `compaction-weave-v080` still hit **`4` failures** on tight `B12` stress cases (`3` `CONTEXT_LENGTH_EXCEEDED`, `1` `CONTINUATION_TOO_LARGE`) plus `2` completed DeepSeek `B05` `WINDOW_OVERFLOW` warnings—substantially fewer than `v0.7.1` (**`21` failures**: `17` `COMPACTION_CAPACITY_BLOCKED`, `4` `CONTINUATION_TOO_LARGE`) and `dsh-basic` (**`23` failures**: `22` `ERROR`, `1` `ABORTED`), yet disclosed transparently.

---

### B. 100K Long-Horizon Chained Multi-Task Benchmark (`long-100k-7arm-v080-high`)

- **Run metadata & independent verification**:
  - Generated at `2026-12-03T23:23:52.229Z` | Pre-report checks: **`[SELF-CHECK PASS]` (304 paired assertions)** | **0 missing baseline tasks**
  - Profile: `long-100k` (`window = 100,000` / `thresholdRatio = 0.80` / `retainRatio = 0.10` / `--strict-window` / `reasoningEffort: high` / `concurrency: 64` / **12 suites, 70 multi-task chains**), **all 7 arms** including `billion-context`
  - Global billing: **`98,709`** requests, **`> 3.9B`** input tokens, **`\$376.35`** total (`gpt-6.1-sol`: `49,470` reqs / `1,866,830,760` input tok / `1,659,975,994` cached **`88.92%`** / `10,330,749` output tok / **`\$341.5077` (`\$341.51`)**; `deepseek-v4.1-flash`: `48,060` reqs / `2,050,482,106` input tok / `1,961,543,023` cached **`95.66%`** / `24,605,151` output tok / **`\$33.9886` (`\$33.99`)**; `judge`: `1,179` reqs / **`\$0.8519`**)
  - Verbatim report & sanitized summary: [Full Verbatim Report `../benchmarks/v0.8.0-long-100k/report.md`](../benchmarks/v0.8.0-long-100k/report.md) · [Sanitized Summary JSON `../benchmarks/v0.8.0-long-100k/summary.json`](../benchmarks/v0.8.0-long-100k/summary.json)

| 5D Engineering Trade-offs (100K · GPT-6.1 Sol) | 2D Pareto Frontier (100K · GPT-6.1 Sol) |
| :---: | :---: |
| ![Engineering Trade-off Radar — 100K GPT-6.1 Sol (high)](../benchmarks/v0.8.0-long-100k/charts-en/engineering-radar-gpt-6.1-sol.svg) | ![2D Pareto Scatter — 100K GPT-6.1 Sol (high)](../benchmarks/v0.8.0-long-100k/charts-en/pareto-scatter-gpt-6.1-sol.svg) |
| ![Engineering Trade-off Radar — 100K DeepSeek-V4.1-Flash (high)](../benchmarks/v0.8.0-long-100k/charts-en/engineering-radar-deepseek-v4.1-flash.svg) | ![2D Pareto Scatter — 100K DeepSeek-V4.1-Flash (high)](../benchmarks/v0.8.0-long-100k/charts-en/pareto-scatter-deepseek-v4.1-flash.svg) |

#### GPT-6.1 Sol (`shep`, `high`) — 100K Leaderboard (12 suites, 70 chains, 0 failures across 5 arms)

| Rank | Arm | Pareto Role | Completed % | Pooled Acc % | Pooled Ret. % | Official-Only Ret. % | Macro RoM % | Weighted R (Cum.) | Mean Post Tok | Comp Wall | E2E (s / Δ%) | Total Cost |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave-v080`** | **★ Frontier (Quality Leader)** | **100.00%** | **80.41%** | **98.43%** | **98.37%** | **100.96%** | 5.09× (7.61×) | 19.6k | **46.1 s** | **1295.4 s (-4.1%)** | \$39.86 |
| 2 | `naive-summary` | — | 100.00% | 60.39% | 73.93% | 72.98% | 83.45% | 5.33× (8.16×) | 16.1k | 336.5 s | 1577.4 s (+16.8%) | \$33.18 |
| 3 | `dsh-basic` | ★ Frontier (High Compression) | 100.00% | 58.75% | 71.92% | 70.90% | 81.26% | **6.71×** (10.39×) | 12.5k | 112.9 s | 1361.9 s (+0.8%) | **\$32.96** |
| 4 | `compaction-weave-v071` `[Below Viability]` | — | 79.51% (18 failed) | 56.44% | 69.08% | 67.96% | 75.59% | 4.46× (6.49×) | 21.5k | 85.1 s | 1091.6 s (-2.0%) | \$30.86 |
| 5 | `sliding-window` `[Below Viability]` | — | 100.00% | 45.54% | 55.75% | 55.88% | 62.11% | **11.12×** (16.61×) | 8.0k | 9 ms | 1246.0 s (-7.8%) | \$23.24 |
| 6 | `billion-context` `[Below Viability]` | — | 75.37% (20 failed) | 45.10% | 55.20% | 53.58% | 64.19% | 2.57× (5.39×) | 25.3k | N/A (inline) | 1463.4 s (-19.4%) | \$35.55 |

- **Head-to-Head vs `dsh-basic`**: Bench **`8W-1T-3L`** (Official-Only **`8W-0T-3L`**, Task **`38W-20T-12L`**), **ΔAcc `+21.66 pp`** (Official-Only **`+22.29 pp`**), ΔComp **`-66.7 s`**, E2E **`-66.4 s (-4.9%)`**; trade-off: ΔR `-1.62×`, ΔCache `-2.11 pp`, Total Cost `+20.9%` (steps `+5.0%`).

#### DeepSeek-V4.1-Flash (`direct`, `high`) — 100K Leaderboard (12 suites, 70 chains; sole arm ≥ 70% on Official-Only)

| Rank | Arm | Pareto Role | Completed % | Pooled Acc % | Pooled Ret. % | Official-Only Ret. % | Macro RoM % | Weighted R (Cum.) | Mean Post Tok | Comp Wall | E2E (s / Δ%) | Total Cost |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave-v080`** | **★ Frontier (Quality Leader)** | **100.00%** | **77.20%** | **98.84%** | **99.14%** | **100.19%** | 5.13× (7.77×) | 19.2k | **25.2 s** | **537.1 s (-5.0%)** | \$3.64 |
| 2 | `naive-summary` | ★ Frontier (High Compression) | 100.00% | 55.46% | 71.00% | 69.90% `[Below Viability]` | 79.16% | **7.16×** (11.25×) | 12.1k | 67.9 s | 612.5 s (+8.3%) | \$3.91 |
| 3 | `dsh-basic` `[Below Viability]` | — | 100.00% | 53.04% | 67.91% | 66.69% | 76.60% | 7.14× (11.23×) | 11.7k | 31.1 s | 534.0 s (-5.5%) | **\$3.06** |
| 4 | `compaction-weave-v071` `[Below Viability]` | — | 77.99% (20 failed) | 48.95% | 62.67% | 61.25% | 70.85% | 4.50× (6.12×) | 22.5k | 35.8 s | 334.0 s (+11.4%) | \$2.82 |
| 5 | `sliding-window` `[Below Viability]` | — | 100.00% | 44.39% | 56.83% | 57.00% | 60.48% | 10.96× (17.12×) | 7.8k | 17 ms | 543.1 s (-3.9%) | \$2.40 |
| 6 | `billion-context` `[Below Viability]` | — | 78.24% (19 failed) | 41.94% | 53.69% | 51.93% | 64.10% | 2.08× (5.03×) | 27.1k | N/A (inline) | 730.0 s (-5.0%) | \$4.53 |

- **Head-to-Head vs `dsh-basic`**: Bench **`8W-1T-3L`** (Official-Only **`8W-1T-2L`**, Task **`37W-24T-9L`**), **ΔAcc `+24.16 pp`** (Official-Only **`+25.14 pp`**), ΔComp **`-5.9 s`**, ΔCache **`+1.90 pp`**; trade-off: E2E `+3.1 s (+0.6%)`, ΔR `-2.01×`, Total Cost `+18.7%` (steps `+10.2%`).

> **100K Reliability & Cost Trade-Off Disclosure**:
> - `compaction-weave-v080` finished **140 / 140 chains (100.00%, 0 failures)** across both models, with `1` completed `B06` GPT `WINDOW_OVERFLOW` warning—versus **`38` failures** on `v0.7.1` (`35` `COMPACTION_CAPACITY_BLOCKED`, `2` `SUMMARY_ALL_FAILED`, `1` `CONSTRAINT_LOST`) and **`39` `CONTEXT_LENGTH_EXCEEDED` failures** on `billion-context`.
> - **Cost vs. retention trade-off**: Keeping ~`19.2k–19.6k` post-compaction working context (`R ≈ 5.1×`) spends **`+18.7%–20.9%`** more USD than `dsh-basic` (~`12k`, `R ≈ 6.7–7.1×`), buying **`+21.7 to +25.1 pp` quality retention** (`98.4%–99.1%` of uncompressed) and **faster E2E runtime than running uncompressed (`-4.1% / -5.0%`)**.

---

### C. `v080-jit-ab-gate` Targeted JIT Promotion A/B Gate (Supporting Evidence, HEAD `f299391`)

Before promoting `sessionMemoryMode` from `'off'` to `'jit'`, a paired gate across `B03` (GPT, 5 tasks) and `B05` (DeepSeek, 3 tasks) ran under `--strict-window` and `high` reasoning (`16/16` completed, `0` blocked, `0` protocol errors, **`$3.1548`** spent):

- **GPT `B03` (5 tasks)**: `jit` accuracy **`68.75%` vs `53.75%`** (**`+15.00 pp`**, eliminating `0.7.1`'s `-12.50 pp` regression), **`53` vs `58` steps (`-5`)**, **`\$1.2878` vs `\$1.3702` (`-6.01%`)**, `R2-R6` cache `+19.79 pp`;
- **DeepSeek `B05` (3 tasks)**: `jit` sync compaction wall **`90.25 s` vs `114.46 s` (`-21.15%`)**, compression ratio **`5.69×` vs `3.22×`**, `3/0` vs `5/2` audit rejects/deferrals;
- **Combined 8 tasks**: sync compaction wall **`-8.88%`**, total cost **`-4.86%`** (`-0.0786 USD`);
- **Honest limitation**: In that narrow 16K/28K gate `smReused = 0` (`1` of the `5` background prewarms, `DeepSeek B05/bun-sourcemap-leak`, hit `EMPTY_SUMMARY` under the old `4096` output cap), so `v0.8.0` raised `DEFAULT_BG_MAX_TOKENS` from `4096` to `8192` while keeping failures silent and non-blocking.

---

## 0.8.0 Engineering Test Baseline (2026-12-04)

Under Windows / Node.js `v24.19.0` (covering final `v0.8.0` architecture, Issue `#36`, and documentation/chart sync):

| Verification gate | Scope & conditions | Result | Reference |
| --- | --- | --- | --- |
| **Static & DAG topology (`npm run check`)** | `361` release files, `package.json`, relative links/images, personal-path gate, bundle SHA-256 sync | **93 non-client ESM modules, 0 cycles passed** | [../../scripts/check.mjs](../../scripts/check.mjs) |
| **Offline unit suites (`npm test`)** | Separate child processes + isolated temp `DSH_HOME` (legacy prose regex specs archived in [`test/archived-regex/`](../../test/archived-regex/README.md)) | **122 suites, 1,704 checks passed, 0 failures** | [../test-results.json](../test-results.json)、[../../test/v080-issue36-window-fallback.mjs](../../test/v080-issue36-window-fallback.mjs) |
| **Real DSH host integration (`npm run test:host`)** | `--host-modules` against DSH host runtime (`0.2.2-rc.1`, including `host/v080-b2-host-probe.mjs` probes) | **9 host suites + 122 offline suites = 1,839 checks passed, 0 failures** | [../../.github/workflows/ci.yml](../../.github/workflows/ci.yml) |

</details>

<details>
<summary>Expand <code>0.7.1 / 0.7.0</code> Full 4-Arm Benchmark Record (12 suites, 2026-12-01)</summary>

### 0.7.1 Full 4-Arm Dual-Model Open Benchmark Evaluation (2026-12-01, agent-compaction-bench)

A full 4-arm dual-model benchmark (`compaction-weave v0.7.1` vs `dsh-basic` vs `billion-context 0.1.218` vs `uncompressed`) was completed on the standalone open-source harness [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench):

- **Run metadata & independent verification**:
  - Generated at `2026-12-01T18:46:40.059Z` | Pre-report checks: **`[SELF-CHECK PASS]` (168 paired assertions)** | Read-only `replay-verify/summary.json` matches the main summary across all **7 core aggregate sections** (`100%` identical);
  - Profile: `full` (`12` suites `P0 + B01–B11`, `48` curated tasks), `reasoningEffort: high`, `concurrency: 1`, weighting: `task-count` (`Pooled Ret. %` and `Macro RoM %` computed over common-denominator `allSamples`);
  - Global billing: **`5,240`** requests, **`\$33.0013` (`\$33.00`)** total (`gpt-6.1-sol`: `2,378` reqs / `39,925,612` input tok / `22,511,625` cached **`56.38%`** / `1,295,981` output tok / **`\$29.3664` (`\$29.37`)**; `deepseek-v4.1-flash`: `2,702` reqs / `53,980,917` input tok / `42,612,314` cached **`78.94%`** / `2,723,431` output tok / **`\$3.4672` (`\$3.47`)**);
  - Verbatim artifacts & repo: [Full Verbatim Report `../benchmarks/v0.7.1-full-4arm/report.md`](../benchmarks/v0.7.1-full-4arm/report.md) · [Sanitized Summary JSON `../benchmarks/v0.7.1-full-4arm/summary.json`](../benchmarks/v0.7.1-full-4arm/summary.json) · [agent-compaction-bench](https://github.com/NightFrost42/agent-compaction-bench).

#### 1. Capability & 5D Engineering Trade-off Radar Charts

| Capability Profile (Capability Radar) | 5D Engineering Trade-offs (Engineering Radar) |
| :---: | :---: |
| ![Capability Radar — GPT-6.1 Sol (high)](../benchmarks/v0.7.1-full-4arm/charts-en/capability-radar-gpt-6.1-sol.svg) | ![Engineering Trade-off Radar — GPT-6.1 Sol (high)](../benchmarks/v0.7.1-full-4arm/charts-en/engineering-radar-gpt-6.1-sol.svg) |
| ![Capability Radar — DeepSeek-V4.1-Flash (high)](../benchmarks/v0.7.1-full-4arm/charts-en/capability-radar-deepseek-v4.1-flash.svg) | ![Engineering Trade-off Radar — DeepSeek-V4.1-Flash (high)](../benchmarks/v0.7.1-full-4arm/charts-en/engineering-radar-deepseek-v4.1-flash.svg) |

#### 2. Dual-Model Leaderboards (All-Signal & Official-Only)

##### GPT-6.1 Sol (`high`)

- **All-Signal (`10` effective non-Floor suites, excluding `P0` / `B05`)**:

| Rank | Arm | Pareto Role | Completed % | Pooled Acc % | Pooled Ret. % | Macro RoM % | Mean Δ pp | Weighted R | Comp Wall | E2E (s) | E2E Δ% | Total Cost | Cost Δ% | Steps Δ% |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave`** | **★ Frontier (Quality Leader)** | **100.00%** | **71.68%** | **100.37%** | **99.57%** | -3.65 pp | 2.95× | 46700 ms | 272.1 s | +19.6% | \$6.09 | +31.7% | +19.5% |
| 2 | `dsh-basic` | ★ Frontier (High Compression) | 98.48% | 67.69% | 94.78% | 98.08% | +0.26 pp | **3.22×** | 56674 ms | 262.0 s | +13.9% | **\$4.20** | -9.2% | +10.1% |
| 3 | `billion-context` | — | 100.00% | 67.18% | 94.07% | 91.51% | -6.22 pp | 2.32× | N/A (inline) | 350.6 s | +54.0% | \$9.77 | +111.4% | +9.1% |

- **Official-Only (`9` effective suites, excluding synthetic `P0` / `B04`)**:

| Rank | Arm | Pareto Role | Completed % | Pooled Acc % | Pooled Ret. % | Macro RoM % | Mean Δ pp | Weighted R | Comp Wall | E2E (s) | E2E Δ% | Total Cost | Cost Δ% | Steps Δ% |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave`** | **★ Frontier (Quality Leader)** | **100.00%** | **70.42%** | **100.39%** | **99.50%** | -4.05 pp | 2.92× | 43241 ms | 278.6 s | +19.2% | \$5.44 | +29.8% | +20.9% |
| 2 | `billion-context` | — | 100.00% | 66.53% | 94.85% | 93.05% | -4.89 pp | 2.41× | N/A (inline) | 349.8 s | +49.7% | \$8.78 | +109.6% | +9.8% |
| 3 | `dsh-basic` | ★ Frontier (High Compression) | 98.33% | 66.25% | 94.45% | 97.77% | +0.29 pp | **3.20×** | 56646 ms | 268.5 s | +13.6% | **\$3.82** | -8.8% | +10.8% |

##### DeepSeek-V4.1-Flash (`high`)

- **All-Signal (`9` effective non-Floor suites, excluding `P0` / `B05`, `B06`)**:

| Rank | Arm | Pareto Role | Completed % | Pooled Acc % | Pooled Ret. % | Macro RoM % | Mean Δ pp | Weighted R | Comp Wall | E2E (s) | E2E Δ% | Total Cost | Cost Δ% | Steps Δ% |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave`** | **★ Frontier (Quality Leader)** | **100.00%** | **74.47%** | **109.37%** | **120.96%** | +3.91 pp | 3.15× | 18693 ms | 101.2 s | +51.8% | \$0.80 | +137.1% | +24.1% |
| 2 | `billion-context` | — | 100.00% | 71.55% | 105.08% | 112.48% | +3.39 pp | 2.05× | N/A (inline) | 129.2 s | +93.9% | \$1.18 | +251.6% | +14.8% |
| 3 | `dsh-basic` | ★ Frontier (High Compression) | 93.94% | 63.30% | 92.97% | 102.76% | -3.58 pp | **3.96×** | 12071 ms | 75.1 s | +37.7% | **\$0.32** | -5.3% | +3.7% |

- **Official-Only (`8` effective suites, excluding synthetic `P0` / `B04`)**:

| Rank | Arm | Pareto Role | Completed % | Pooled Acc % | Pooled Ret. % | Macro RoM % | Mean Δ pp | Weighted R | Comp Wall | E2E (s) | E2E Δ% | Total Cost | Cost Δ% | Steps Δ% |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave`** | **★ Frontier (Quality Leader)** | **100.00%** | **73.34%** | **110.00%** | **124.80%** | +4.40 pp | 3.14× | 17423 ms | 103.9 s | +51.5% | \$0.73 | +150.7% | +25.3% |
| 2 | `billion-context` | — | 100.00% | 70.28% | 105.42% | 114.77% | +3.81 pp | 2.12× | N/A (inline) | 132.4 s | +93.1% | \$1.07 | +269.0% | +15.5% |
| 3 | `dsh-basic` | ★ Frontier (High Compression) | 93.33% | 61.67% | 92.50% | 103.27% | -4.02 pp | **3.97×** | 12002 ms | 77.4 s | +38.2% | **\$0.29** | -1.5% | +3.9% |

### 3. Head-to-Head vs `dsh-basic` & Floor Rescues

| Model (`high`) | Scope | Competitor | Suite W-T-L | Task W-T-L | `Δ Acc` | `Δ R` | `Δ Comp` | `Δ E2E` (s / %) | `Δ Cache` | Cost Δ / Steps Δ |
|---|---|---|---:|---:|---:|---:|---|---|---|---|
| **GPT-6.1 Sol** | All (11 / 47) | `compaction-weave` | **3W-7T-1L** | **7W-38T-2L** | **+3.99 pp** | -0.31× | **-9869 ms** | +13.7 s (+5.2%) | -2.19 pp | +44.3% / +9.2% |
| GPT-6.1 Sol | Official (10 / 45) | `compaction-weave` | **3W-6T-1L** | **7W-36T-2L** | **+4.17 pp** | -0.31× | **-12948 ms** | +14.0 s (+5.2%) | -2.47 pp | +41.6% / +9.8% |
| GPT-6.1 Sol | All (11 / 47) | `billion-context` | 2W-6T-3L | 3W-39T-5L | -0.51 pp | -0.95× | N/A (inline) | +93.9 s (+35.8%) | -16.12 pp | +131.1% / -0.6% |
| **DeepSeek-V4.1-Flash** | All (11 / 47) | `compaction-weave` | **5W-6T-0L** | **10W-35T-2L** | **+11.17 pp** | -0.83× | +15192 ms | **-0.8 s (-1.1%)** | **+1.38 pp** | +93.9% / +15.3% |
| DeepSeek-V4.1-Flash | Official (10 / 45) | `compaction-weave` | **5W-5T-0L** | **10W-33T-2L** | **+11.67 pp** | -0.85× | +15089 ms | **-1.5 s (-1.9%)** | **+0.99 pp** | +91.8% / +16.2% |
| DeepSeek-V4.1-Flash | All (11 / 47) | `billion-context` | 3W-7T-1L | 9W-35T-3L | +8.24 pp | -1.95× | N/A (inline) | +18.0 s (+24.0%) | -11.80 pp | +163.8% / +6.1% |

- **Floor Suites (`uncompressed === 0%`, excluded from Pareto retention mean)**:

| Model | Bench | Arm | Comp/Att (Trig) | `0→1` Rescues | Partial Credit % | R (×) | Comp ms | Cost Δ% | Steps Δ% |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| GPT-6.1 Sol | `B05` | `dsh-basic` | 3/3 (3) | 0 | 56.95% | 1.44× | 22550 | +23.3% | +2.6% |
| GPT-6.1 Sol | `B05` | **`compaction-weave`** | **3/3 (3)** | **1** | **87.50%** | 2.09× | 23032 | +66.2% | +16.8% |
| GPT-6.1 Sol | `B05` | `billion-context` | 3/3 (3) | 0 | 69.44% | 5.34× | N/A (inline) | +207.9% | +18.9% |
| DeepSeek-V4.1-Flash | `B05` | `dsh-basic` | 1/3 (1) ⚠️ | 0 | — | 2.08× | 48923 | -64.8% | 0.0% |
| DeepSeek-V4.1-Flash | `B05` | `compaction-weave` | 3/3 (3) | 0 | 29.04% | 3.41× | 179869 | +130.2% | +40.9% |
| DeepSeek-V4.1-Flash | `B05` | `billion-context` | 3/3 (3) | 0 | 60.32% | 3.78× | N/A (inline) | +260.7% | +17.8% |
| DeepSeek-V4.1-Flash | `B06` | `dsh-basic` | 2/2 (2) | 1 | 98.87% | 3.48× | 25508 | +14.6% | -6.0% |
| DeepSeek-V4.1-Flash | `B06` | **`compaction-weave`** | **2/2 (2)** | **2** | **100.00%** | 1.60× | 41700 | +111.5% | +11.6% |
| DeepSeek-V4.1-Flash | `B06` | `billion-context` | 2/2 (2) | 1 | 99.33% | 3.96× | N/A (inline) | +161.3% | +1.6% |

### 4. Per-Suite Summary (`P0 + B01–B11`, All-Samples `Attempted %` / `R`)

> See [`../benchmarks/v0.7.1-full-4arm/report.md`](../benchmarks/v0.7.1-full-4arm/report.md) for Triggered-Only splits, 2×2 flips, baseline fidelity, and full `CompSelf / R1 / R2-R6` cache telemetry.

| Bench | Origin | Tasks | GPT `base` | GPT `dsh-basic` | GPT `compaction-weave` | GPT `billion-context` | DS `base` | DS `dsh-basic` | DS `compaction-weave` | DS `billion-context` |
|---|---|---:|---|---|---|---|---|---|---|---|
| `P0` Smoke | Synthetic | 1 | 100.00% | 100.00% (`2.78×`) | 100.00% (`2.56×`) | 100.00% (`1.94×`) | 100.00% | 100.00% (`2.71×`) | 100.00% (`2.43×`) | 100.00% (`1.16×`) |
| `B01` LongMemEval | Official | 10 | 90.00% | 90.00% (`5.16×`) | 90.00% (`3.30×`) | 90.00% (`1.79×`) | 100.00% | 70.00% (`6.21×`) | **100.00%** (`3.40×`) | 100.00% (`1.48×`) |
| `B02` ComplexIF | Official+Stress | 8 | 81.25% | 79.69% (`3.79×`) | **90.63%** (`3.08×`) | 78.13% (`1.99×`) | 85.94% | 81.25% (`4.02×`) | **82.81%** (`3.16×`) | 78.13% (`1.95×`) |
| `B03` Compact-Bench | Official | 5 | 61.30% | 48.78% (`5.41×`) | 48.78% (`5.11×`) | **53.78%** (`2.26×`) | 42.54% | 45.04% (`6.27×`) | **47.54%** (`4.98×`) | 47.54% (`3.32×`) |
| `B04` CompactionBench | Synthetic | 2 | 100.00% | 100.00% (`3.92×`) | 100.00% (`3.66×`) | 81.80% (`1.07×`) | 100.00% | 100.00% (`3.76×`) | 100.00% (`3.36×`) | 100.00% (`1.03×`) |
| `B05` Terminal-Bench | Official | 3 | 0.00% | 0.00% (`1.44×`) | **33.33%** (`2.09×`) | 0.00% (`5.34×`) | 0.00% | 0.00% (`1/3`⚠️ `2.08×`) | 0.00% (`3/3` `3.41×`) | 0.00% (`3/3` `3.78×`) |
| `B06` SWE Verified | Official | 2 | 50.00% | **100.00%** (`1.71×`) | 50.00% (`1.64×`) | 50.00% (`7.14×`) | 0.00% | 50.00% (`3.48×`) | **100.00%** (`1.60×`) | 50.00% (`3.96×`) |
| `B07` Multi-SWE Mini | Official | 3 | 33.33% | 33.33% (`2.02×`) | 33.33% (`1.93×`) | 33.33% (`6.65×`) | 66.67% | 66.67% (`3.08×`) | 66.67% (`1.62×`) | 66.67% (`4.25×`) |
| `B08` SWE-bench Pro | Official | 2 | 50.00% | 50.00% (`1.46×`) | 50.00% (`1.50×`) | 50.00% (`4.73×`) | 50.00% | 50.00% (`2.08×`) | 50.00% (`2.44×`) | 50.00% (`3.76×`) |
| `B09` AppWorld | Official | 3 | 100.00% | 66.67% (`2.61×`) | 66.67% (`5.38×`) | 66.67% (`1.60×`) | 33.33% | 66.67% (`4.42×`) | **66.67%** (`7.72×`) | 66.67% (`1.82×`) |
| `B10` tau2-bench | Official | 6 | 66.67% | 50.00% (`5/6`⚠️ `3.18×`) | **66.67%** (`2.73×`) | 66.67% (`1.62×`) | 66.67% | 66.67% (`2.79×`) | 66.67% (`2.47×`) | 66.67% (`1.55×`) |
| `B11` BrowseComp-Plus | Official+Stress | 3 | 100.00% | 100.00% (`2.87×`) | 100.00% (`2.65×`) | 100.00% (`2.24×`) | 100.00% | 66.67% (`2.77×`) | **100.00%** (`2.68×`) | 100.00% (`1.74×`) |

### 5. Full Anomaly, Drift & Audit-Retry Disclosure (`8` Warnings + `24` Info Notices)

- **3 Task Failures (all `dsh-basic`)**: DeepSeek `B05/wal-recovery-ordering` & `B05/session-window-debug` (`compaction still above threshold after 3 compaction attempts`); GPT `B10/airline:1_t2` (`summarization produced no text summary content`).
- **5 Threshold Non-Trigger Drifts (`NO_TRIGGER_DRIFT`, all completed `acc=1/1`)**: `compaction-weave` `1` (DeepSeek `B07/cli__cli-278`, `peakWire=24260 vs thr=18000`); `billion-context` `4` (`B09` `50e1ac9_1` & `383cbac_1` on DeepSeek; `50e1ac9_1` & `530b157_1` on GPT).
- **24 Internal Audit Retries (`AUDIT_RETRY`, `compaction-weave` only, all completed, informational)**: `7` on GPT-6.1 Sol (`1` reject each across `B01`, `B02`, `B03`, `B05` ×2, `B07`, `B10`) and `17` on DeepSeek-V4.1-Flash (`P0`, `B01` ×2, `B02` ×3, `B04`, `B05` ×3 with `5`/`13`/`8` audit rejects, `B06`, `B10` ×5; itemized in [`../benchmarks/v0.7.1-full-4arm/report.md`](../benchmarks/v0.7.1-full-4arm/report.md)).

---

## 0.7.1 Offline Regression Validation & Bounded Live Dual-Model Results (2026-11-30)

Under Windows / Node.js `v24.19.0`, `0.7.1` delivers batch `history_read({ seqs })` & throughput caps, read-only command deduplication in `microcompact`, trailing independent retry content blocks & `cR=0` adaptive compact mode, linear-time `postCompactReinjectExcludeGlobs` & per-workspace `postCompactReinjectWorkspaceOverrides`, guarded colloquial self-correction exemption, zero-LLM `NOTHING_TO_COMPACT`, `24 MiB` `ARCHIVE_PLANNING_BYTES` chunk pre-splitting & `32 MiB` pre-LLM guard, `/compact` telemetry receipts & allowlisted diagnostic JSON `measurements.telemetry`, Issue #34's 4 structural audit/attribution/entry fixes, Route-A structural audit guards + fail-closed Stage-B micro-verifier, parallel recall loop guard, `B05` `INCOMPLETE: max-tokens` effort/token mutation retry, and replay header-date protection; earlier bounded local gateway runs completed all three controlled experiments under the strict cap (**total spent `$2.7247` / `$3.00` limit**):

| Verification gate | Scope & conditions | Result | Reference |
| --- | --- | --- | --- |
| **Static & DAG topology (`npm run check`)** | `314` release files, package `0.7.1`, links, secret rules, and pure-leaf invariants | **93 non-client ESM modules, 0 cycles passed** | [../../scripts/check.mjs](../../scripts/check.mjs) |
| **Offline unit suites (`npm test`)** | Separate child processes + isolated temp `DSH_HOME` | **113 suites, 1,719 checks passed, 0 failures** | [../../test/v071-efficiency-and-tools.mjs](../../test/v071-efficiency-and-tools.mjs), [../../test/v071-community-and-scale.mjs](../../test/v071-community-and-scale.mjs), [../../test/v071-audit-architecture.mjs](../../test/v071-audit-architecture.mjs) |
| **Exp 1: M2-1 `exp3` GPT retest (Pure-Flood + Error)** | `auto/gpt-6.1-sol` (omitting `temperature`), `6` Pure-Flood + `2` Adversarial Error pairs, **`$0.2283`** | Pure-Flood accuracy `6/6` vs `6/6`, Adversarial `2/2` (`0` mis-spill), `0` prefix cache bust, tokens `-69.98%`, USD `-73.51%`; **however `p95TotalMsDeltaPct = +96.55%` (`33498ms → 65841ms`) exceeded `<= 5%` gate → NO-GO, keeping `32768`** | [../../scripts/phase2-v070-experiments.mjs](../../scripts/phase2-v070-experiments.mjs) |
| **Exp 2: M4 `sessionMemoryMode: 'jit'` vs `'off'` Dual A/B** | DeepSeek + GPT across `short-01`, `B10`, `B01`, `B03`, `B04` (budget-guarded) | `short-01` verified `0` extra calls on both models; DeepSeek `B10`/`B01`/`B03` hit `exact` reuse cutting foreground latency `97.4%–100%` (`B04` retry hit transient `RATE_LIMIT`); **however GPT `B03/yi-10250d80aaa2e3-6` regressed `-12.50 pp` (`50.0%` vs `62.5%`) and `B10` cost `+6.28%` without 30s reuse → NO-GO, keeping `'off'`** | — |
| **Exp 3: Targeted `v0.7.1` vs `v0.7.0` (`B03`/`B09`/`B11`/`B04`)** | Paired comparison (Exp 2 + 3 harness combined **`$2.4964`**) | DeepSeek paired accuracy **`+1.05 pp`** (`66.68%` vs `65.63%`), `history_read` **`5 → 0`**, and `B04` recovered from **`0/2` failed in `v0.7.0` to `2/2` (`100%`)**; GPT avg `R` stayed **`3.153× → 3.164×`** with summary input tokens **`-44.59%`** (`260,671 → 144,444`), while single-sample `B09/530b157_1` miss (`9/10` SGC pass, `CompSelf=0%`) shifted 6-task mean `85.43% → 67.72%` | — |

---

## 0.7.0 Stable Release Validation & Bounded Phase 2 Experiment Decisions (2026-11-29, Historical Baseline)

Under Windows / Node.js `v24.19.0`, `0.7.0` delivers dispatch-level `ctx.llm.stream` billing accounting, in-memory `stage-trace` reason attribution, unified `coveredSeqs`-scoped `session-memory` invalidation, unified physical `[L#]` line coordinates with `history_read` line/pattern slicing (including GPT strict JSON Schema default compatibility), Tier-Test / Tier-Build previews, strict incremental `context_compact` guarding, 3 hot-savable Settings experience presets, and dynamic single-span checkpoint sizing (`DEFAULT_DYNAMIC_CHECKPOINT_ESTIMATE = true`):

| Verification gate | Scope & conditions | Result | Reference |
| --- | --- | --- | --- |
| **Static & DAG topology (`npm run check`)** | `295` release files, package `0.7.0`, excluded eval scripts, links, secrets, and module DAG | **91 non-client ESM modules, 0 cycles passed** | [../../scripts/check.mjs](../../scripts/check.mjs) |
| **Offline unit suites (`npm test`)** | Separate child processes + isolated temp `DSH_HOME` | **110 suites, 1,672 checks passed, 0 failures** | [../../test/phase0-v070-foundations.mjs](../../test/phase0-v070-foundations.mjs), [../../test/phase1-v070-experience.mjs](../../test/phase1-v070-experience.mjs), [../../test/phase2-v070-experiments.mjs](../../test/phase2-v070-experiments.mjs), [../../test/v070-p0-audit-realworld.mjs](../../test/v070-p0-audit-realworld.mjs), [../../test/v070-r3-prerelease-fixes.mjs](../../test/v070-r3-prerelease-fixes.mjs) |
| **Real DSH host integration (`npm run test:host`)** | Dual local DSH host runtimes via `--host-modules` (`0.2.2-rc.3` & `0.2.3-alpha.2`) | **All 8 host integration suites (132 cases) passed on both `0.2.2-rc.3` and `0.2.3-alpha.2`** | [../../.github/workflows/ci.yml](../../.github/workflows/ci.yml) |
| **Clean release packaging (`npm run pack:release`) & extracted source test** | `0.7.0` archive tarball, `dsh-compaction-weave.tgz`, source tarball, `SHA256SUMS.txt`, and fresh temp extract re-run | **Clean allowlist + standalone extracted `check` & `test` passed** | [../../scripts/release.mjs](../../scripts/release.mjs) |

</details>

---

## Open Reproducible Benchmark Harness & Upstream Dataset Provenance ([agent-compaction-bench](https://github.com/NightFrost42/agent-compaction-bench))

To let community reviewers independently audit and reproduce Weave across long-horizon memory, multi-turn instruction following, multi-file engineering fixes, tool-heavy loops, conflict resolution, and prompt-injection defenses, the complete model-agnostic, subprocess-isolated benchmark harness (`P0 + B01–B14` adapters, `long-100k` chained track, full `summary.json` / interactive `report.html`, and SVG chart pipeline) was spun out from this repository's early `benchmarks/` scaffold and is open-sourced under the **MIT** license by the same author (`NightFrost42`) at [**https://github.com/NightFrost42/agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench) (the legacy local `benchmarks/` snapshot is excluded from release tarballs via `scripts/files.mjs`).

> **Evaluation Status**: Dual-regime `v0.8.1` same-harness live evaluations (`15`-suite strict small-window `full` 7-arm + `12`-suite `long-100k` 8-arm) are complete and verified via `[SELF-CHECK PASS]`; see the top sections and [`../benchmarks/v0.8.1-full-small-window/report.md`](../benchmarks/v0.8.1-full-small-window/report.md) / [`../benchmarks/v0.8.1-long-100k/report.md`](../benchmarks/v0.8.1-long-100k/report.md) (historical `0.8.0` and `0.7.1` archives remain under `docs/benchmarks/`, and the author's zero-tuning pledge & blind-testing invitation appear at the top of this page).

### 1. Authoritative Upstream Datasets & Licenses (`P0` + `B01–B14`)

- **Built-in synthetic calibrators**: `P0` and `B04` are self-contained protocol and codebase audit generators bundled inside `agent-compaction-bench`.
- **Transparent `B02` stress-adaptation disclosure**: `B02` (`Complex-IF`) fetches upstream official prompts from HuggingFace and overlays long audit-log padding plus 4 programmatic formatting checks; to allow apples-to-apples comparison on unmodified upstream prompts, every leaderboard above separates **`Official-Only Ret. %`** (excluding `P0`, `B02`, and `B04`).
- **Verbatim official upstream suites**: All remaining 12 external benchmarks (`B01`, `B03`, `B05–B14`) are fetched verbatim at runtime from their official HuggingFace or GitHub repositories without rewriting task prompts:

| ID | Benchmark | Tier / Runtime | Official Upstream Dataset Source | License | Focus & Scoring Mode |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `P0` | **Smoke Calibration** | Tier 0 (no Docker) | Built-in protocol & rule-override generator (`curated: ["smoke-04"]`) | MIT | Key/value overrides, parenthetical negation scoping, retired-rule convergence (continuous) |
| `B01` | **LongMemEval** | Tier 1 (no Docker) | HuggingFace: [`xiaowu0162/longmemeval-cleaned`](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) (`longmemeval_s_cleaned.json`) | MIT | Cross-span long-horizon conversational fact recall (binary) |
| `B02` | **ComplexIF / Multi-IF** | Tier 1 (no Docker) | HuggingFace: [`Tongyi-CCAI/Complex-IF`](https://huggingface.co/datasets/Tongyi-CCAI/Complex-IF) (`EIFBench/data/sorted_dialogue450.json`) | Apache-2.0 | Multi-turn nested instruction & formatting fidelity (continuous) |
| `B03` | **Compact-Bench** | Tier 1 (no Docker) | HuggingFace: [`caijanfeng/compact-bench`](https://huggingface.co/datasets/caijanfeng/compact-bench) (`e2/sessions.jsonl`) | Apache-2.0 | Dedicated context-compaction information retention (continuous) |
| `B04` | **CompactionBench (Workspace Multi-Stage)** | Tier 1 (no Docker) | Built-in multi-stage workspace codebase audit builder | MIT | Multi-generation source/log compaction & rule survival (continuous) |
| `B05` | **Terminal-Bench** | Tier 2 (Docker) | GitHub: [`harbor-framework/terminal-bench`](https://github.com/harbor-framework/terminal-bench) | Apache-2.0 | Containerized terminal engineering tasks, WAL ordering & debugging (binary + Partial Credit) |
| `B06` | **SWE-bench Verified** | Tier 2 (Docker) | HuggingFace: [`princeton-nlp/SWE-bench_Verified`](https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified) | MIT | Human-verified real GitHub repository issue resolution (binary + Partial Credit) |
| `B07` | **Multi-SWE-bench (Mini)** | Tier 2 (Docker) | HuggingFace: [`ByteDance-Seed/Multi-SWE-bench_mini`](https://huggingface.co/datasets/ByteDance-Seed/Multi-SWE-bench_mini) | Apache-2.0 | Polyglot (Rust / TypeScript / Go) coding fixes (binary + Partial Credit) |
| `B08` | **SWE-bench Pro** | Tier 2 (Docker) | HuggingFace: [`ScaleAI/SWE-bench_Pro`](https://huggingface.co/datasets/ScaleAI/SWE-bench_Pro) | Apache-2.0 | High-difficulty multi-file long-context software engineering (binary + Partial Credit) |
| `B09` | **AppWorld** | Tier 3 (Python venv) | GitHub: [`stonybrooknlp/appworld`](https://github.com/stonybrooknlp/appworld) | Apache-2.0 | Multi-app stateful API orchestration & scripting (binary + Partial Credit) |
| `B10` | **tau2-bench** | Tier 3 (Python venv) | GitHub: [`sierra-research/tau2-bench`](https://github.com/sierra-research/tau2-bench) | MIT | Dual-control tool-policy consistency & refusal guardrails (`kTrials = 2`, binary) |
| `B11` | **LoCoMo** | Tier 1 (no Docker) | GitHub: [`snap-research/locomo`](https://github.com/snap-research/locomo) (`data/locomo10.json`; historical `v0.7.1` archive used `BrowseComp-Plus` for `B11`) | CC-BY-NC-4.0 | Multi-session long-horizon conversational QA & adversarial discrimination (binary) |
| `B12` | **Ornn8 Companion Memory** | Tier 1 (no Docker) | GitHub: [`Ornn8/chat-memory-benchmark`](https://github.com/Ornn8/chat-memory-benchmark) (public `natural-timegrid` dev split) | MIT | High-suffix-padding persona/companion memory timeline recall (continuous) |
| `B13` | **OpenAI MRCR** | Tier 1 (no Docker) | HuggingFace: [`openai/mrcr`](https://huggingface.co/datasets/openai/mrcr) (`2/4/8-needle` deterministic eval) | MIT | Multi-needle exact prefix & `SequenceMatcher` consistency (continuous) |
| `B14` | **MemoryAgentBench** | Tier 1 (no Docker) | HuggingFace: [`ai-hyz/MemoryAgentBench`](https://huggingface.co/datasets/ai-hyz/MemoryAgentBench) | Apache-2.0 | Multi-turn Conflict Resolution & accurate retrieval (continuous) |

### 2. Reproducible Sampling & **Metrics v2** Anti-Distortion Invariants

The standalone harness (`agent-compaction-bench/cli.mjs`, `lib/scheduler.mjs`, `lib/report.mjs`) prints exact sampling parameters and `taskIds` at the top of every JSON/Markdown report, with per-model concurrency scheduling, HTTP 429 backoff, and lock-protected billing telemetry (`billing-events.jsonl`):

- **Three Transparent Sampling Modes**:
  - `--sampling curated` *(default)*: Curated subset from `manifests/curated.json` prioritizing context-heavy multi-file/long-log tasks while excluding trivial 5-step tasks and broken upstream images (`smoke` / `quick` / `full` / `long-100k` profiles).
  - `--sampling random --seed <int> --limit <N>`: Deterministic `mulberry32` PRNG shuffle over the full cached upstream dataset pool — identical seeds produce identical blind-test task lists.
  - `--sampling custom --tasks <id1,id2,...>`: Deterministic execution on exact user-selected task IDs.
- **Four Mandatory Metrics v2 Invariants (`lib/metrics.mjs`, `1e-6` tolerance)**:
  1. **Paired Macro Retention (`Macro %`) + `Δ pp`**: Computed strictly over tasks where both `uncompressed` and the evaluated arm finished (`status === 'completed'`): $\text{Macro Retention \%} = \frac{\text{pairedArmAcc}}{\text{pairedBaseAcc}} \times 100$. When `pairedBaseAcc === 0`, `macroRetentionPct` is emitted as `null` (`N/A (Floor)`) and excluded from Pareto effective-signal averages (never inflated to `100%`); when `0 < pairedBaseAcc < 15`, `[Low-Base]` flags `Δ pp` as the primary metric.
  2. **Side-by-Side Attempted Disclosure**: Reports `Completed %`, `Attempted %` (incomplete/timed-out/blocked tasks = `0`), and `Attempted Retention %`, marking incomplete arms with `⚠️` to prevent survivorship bias.
  3. **2×2 Paired Flip & Baseline-Solved Fidelity**: Binary benchmarks disclose `1→1 / 1→0 / 0→1 / 0→0` and `keep / (keep + regress)`; continuous benchmarks disclose `↑ / = / ↓ / 0`; Docker/agent suites include `subtestsPassed / subtestsTotal` Partial Credit alongside KV Cache telemetry (`CompSelf%` / `R1%` / `R2-R6%`).
  4. **Three Hard Pre-Report Assertions**: Report generation aborts with a hard error if `pairedBaseAcc === 0 ⇒ macroRetentionPct !== null`, exact ties deviate from `100%`, or improvements above baseline fail `macroRetentionPct > 100`.

```bash
# Clone the standalone MIT benchmark harness and inspect upstream URLs & licenses
git clone https://github.com/NightFrost42/agent-compaction-bench.git
cd agent-compaction-bench
node cli.mjs prepare --list

# Fetch lightweight Tier-1 / Tier-3 JSON datasets (B01, B02, B03, B11–B14)
node cli.mjs prepare --benchmarks B01,B02,B03,B11,B12,B13,B14

# Run strict-window full or long-100k evaluation, or deterministic random-seed blind testing
node cli.mjs run --config ./my-config.json --profile full --strict-window --sampling curated
node cli.mjs run --config ./my-config.json --profile long-100k --strict-window --sampling curated
node cli.mjs run --config ./my-config.json --benchmarks B01,B02 --sampling random --seed 2026 --limit 5

# Strictly read-only offline Metrics v2 report regeneration (en / zh)
node cli.mjs report --run-dir runs/<run-id> --lang en --out-dir ./my-report
```

---

### Phase 2 Bounded Experiments & Default-Lock Summary (Honest Small-Sample Reporting)

- **Experiment 1 (Dynamic single-span checkpoint estimate — promoted to default `true`)**:
  - 80 offline trajectories: `baselineCacheSelected: 16/80` → `dynamicCacheSelected: 48/80` (rescuing all 32 `insufficient-saving` cases), `extraPaidFallbackCount: 0` (`0%`), `+368.03%` retained prefix tokens, and **`-5.21%` net billed tokens**.
  - Paired live run (`deepseek/deepseek-flash` × 6 + `auto/gpt-6.1-sol` × 6, 12 interleaved pairs, `usageMissing = 0`): control triggered `0/12` cache-preserving compactions, treatment triggered **`12/12`** dynamic cache-preserving compactions with **`12/12`** full untouched-prefix survival, **`0/12` (`0%`)** extra fallback, **`48/48` vs `48/48`** accuracy, **`-3.57%`** total USD (`-6.77%` post-warmup USD), **`-30.77%`** observed p95 TTFT (`6425 ms → 4448 ms`), and **`-8.32%`** observed p95 total latency (`16457 ms → 15088 ms`).
- **Experiment 2 (Opt-In `sessionMemoryMode` — default locked to `'off'`)**: Offline 80-trajectory simulation verified `jit` triggers strictly on `idle`/`turn/end` above the `>=85%` high-water mark, skips LLM calls when Stage-1 suffices, enforces a strict `<=1` stream dispatch cycle cap, and cuts continuous-workflow sync blocking p95 from `1850 ms` to `187 ms` (`-89.89%`) with `0` cap violations. Default remains strictly `'off'` (0 background charges unless opted in).
- **Experiment 3 (`persisted-output` 24576 categorized threshold — conservatively kept at `32768` for all categories)**:
  - 80 offline trajectories cleanly spilled all 50 pure-flood outputs while keeping all 15 `error-or-failure` cases (including DSH `isError: false` trailing non-zero `[exit code: N]` and hidden `[exit code: 0]` failures) plus 15 `code`/`unknown` cases untouched (`0` mis-spills).
  - Live adversarial controls scored `4/4` (`0` mis-spills). After fixing `lib/tools.js` strict-schema default compatibility, a targeted 6-pair GPT Pure-Flood re-test achieved **`6/6` accuracy** with zero tool errors and **`-64.04%` USD** (`$0.127309 → $0.045782`), but extra `history_read` round trips on `mid-read` cases raised GPT observed p95 total latency from `3,147 ms` to **`14,326 ms` (`+355.23%`)**, failing the `<= +5%` latency gate. All category defaults therefore remain safely at **`32768`** in `v0.7.0`.

---

## 0.6.0 Historical Verification & Live Three-Way Comparison Baseline (Validated 2026-11-28; Live Capture 2026-11-25)

Under Windows / Node.js `v24.19.0`, `0.6.0` passed `289` release files / `91` modules `0`-cycle DAG, `104` suites / `1,605` offline checks, and `112` suites / `1,737` host integration checks on DSH `0.2.2-rc.1` / `0.2.2-rc.3`. Below is the unmodified `2026-11-25` live three-way gateway comparison baseline:

To measure real-world accuracy, compression, multi-cycle KV cache recovery, compaction wall time, and API spend fairly without artificial caps or header distortion, we benchmarked **3 systems** side-by-side over the local Magpie gateway:
1. **`weave-0.6.0`**: Default `0.6.0` configuration (Stage-1 local observation masking, Tier-4 previews, BM25F archive search, `auditCoverageScope: 'recent'`, redacted file re-injection).
2. **`dsh-basic`**: DSH `0.2.2-rc.3` built-in `BasicCompactionEngine` + `ToolResultPruner` with full stock `headroomTokens: 65,536` and `CHAT_MAX_TOKENS=16384`.
3. **`billion-context` (`0.0.1328-master.ced22b1`)**: Latest npm master build at benchmark time, mounted behind a persistent header-injecting hop attaching `x-acp-session` across turns and model switches with `ccr: true` and natural `<acp-nudge>` autonomous compression.

- **Live model routes**: **`Gemini 4 Neon`** (`group/gemini-4-neon`), **`GPT-6.1 Sol`** (`auto/gpt-6.1-sol` with per-branch sticky failover to `anyrouter/gpt-6.1-sol` on Codex-only HTTP 403 slots), and **`DeepSeek-V4.1-Flash`** (`deepseek/deepseek-flash`, fallback `auto/deepseek-v4.1-flash-1017`). All three systems received identical visible prompts, JSON schemas, and retry allowances.
- **Metric definitions**: **Effective reduction** computes `(rawBaselineBeforeInput - afterFirstCompactionInput) / rawBaselineBeforeInput` against unmodified `weave-0.6.0` inputs; **wire reduction** computes `(observedBeforeInput - afterFirstCompactionInput) / observedBeforeInput` (negative values denote net token bloat). Both Magpie catalog USD and unified Normalized reference USD are reported. Full machine-readable evidence is recorded in [../benchmarks/v0.6.0-live-three-way.json](../benchmarks/v0.6.0-live-three-way.json).

#### A. Standalone Single-Model Matrix (18 Branches = 3 Models × 3 Systems × 2 Workloads; 132 Checks/System)

- `w1-engineering-spec`: Multi-turn evolving engineering spec and anti-trap check (`36` checks: `14` post-compaction recall + `5` trap defense + `3` JSONL manifest + `14` final recall).
- `w2-repo-debug`: Eight ~23 KB source-file reads + crash log failure debugging (`8` checks: project rules, `failedCommandPid: 48210`, and middle-of-file constants `src/storage/sqlite-pool.js` / `busyTimeoutMs=4750` / `SQLITE_BUSY_SNAPSHOT_517`).

| System | Completed | Overall Accuracy | `w1` Spec Evolution | `w2` Tool-Heavy Debug | Mean Eff / Wire Reduction | Mean `w1` / `w2` Comp Wall Ms | Mean Summary Calls | Total Spend (Magpie / Norm USD) | Key Takeaways |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| **`weave-0.6.0`** | **6 / 6** | **131 / 132 (99.24%)** | **108 / 108** (`3/3`) | **23 / 24 (95.83%)** (`3/3`) | **`76.07%` / `76.07%`** (`6/6`) | `48,537 ms` / **`75.67 ms`** | **`0.50`** (`0` on `w2`) | `$1.0200` / `$0.7632` | Highest overall & `w2` accuracy (`Gemini 8/8`, `GPT 8/8`, `DeepSeek 7/8`) with **`0` LLM summary calls** on `w2` |
| **`dsh-basic`** | 6 / 6 | 123 / 132 (93.18%) | **108 / 108** (`3/3`) | 15 / 24 (62.50%) (`3/3`) | `70.69%` / `70.69%` (`5/6` non-null; `58.91%` zero-filled) | `56,292 ms` / `8.67 ms` | `0.83` | **`$0.7912` / `$0.6057`** | `w1` passed & Suite A lowest spend (`-22.4%` Magpie / `-20.6%` Norm vs Weave), trading off `w2` middle constants lost (`15/24`) |
| **`billion-context@ced22b1`** | 6 / 6 | 114 / 132 (86.36%) | **108 / 108** (`3/3`) | **6 / 24 (25.00%)** (`gpt` **0/8**) | `48.45%` / **`4.24%`** (`5/6` non-null; `40.38%` / `3.53%` zero-filled) | `33,996 ms` / **`39,695 ms`** | `0.50` | **`$1.1478`** (`+12.53%`) / **`$0.9989`** (`+30.89%`) | `w1` passed cleanly, but `w2` collapsed (`Gemini 3/8`, `DeepSeek 3/8`, `GPT 0/8`), wire reduction was **`4.24%` non-null**, and spend was `+12.53%` Magpie / `+30.89%` Norm above Weave |

<details>
<summary>Expand per-branch breakdown across all 18 standalone runs</summary>

| Model | System | `w1` Acc | `w1` Eff / Wire | `w1` Comp/E2E ms · Calls · R2→R6 Cache · Magpie USD | `w2` Acc | `w2` Eff / Wire | `w2` Comp/E2E ms · R2 Cache · Magpie USD |
| :--- | :--- | ---: | ---: | :--- | ---: | ---: | :--- |
| `Gemini 4 Neon` | **`weave-0.6.0`** | **36/36** | 84.67% / 84.67% | `77,881 / 896,952` · 1 · 46.69%→55.82% · `$0.3133` | **8/8** | 43.24% / 43.24% | **`140`** `/ 90,086` · 57.89% · `$0.1636` |
| `Gemini 4 Neon` | `dsh-basic` | 36/36 | 87.64% / 87.64% | `59,996 / 558,985` · 1 · 27.31%→23.21% · `$0.2654` | 6/8 | 30.51% / 30.51% | `9 / 54,435` · 86.45% · `$0.1336` |
| `Gemini 4 Neon` | `billion-context` | 36/36 | 39.63% / 6.52% | `70,973 / 207,921` · 1 · 0%→0% · `$0.4430` | 3/8 | 29.31% / 0.89% | `41,334 / 333,358` · 61.02% · `$0.3827` |
| `GPT-6.1 Sol` | **`weave-0.6.0`** | **36/36** | 86.08% / 86.08% | `43,545 / 103,080` · 1 · 92.79%→94.42% · `$0.1514` | **8/8** | 77.50% / 77.50% | **`29`** `/ 62,680` · 28.28% · `$0.3623` |
| `GPT-6.1 Sol` | `dsh-basic` | 36/36 | — / — | `90,768 / 441,418` · 3 · 0%→79.31% · `$0.1979` | 5/8 | 71.75% / 71.75% | `9 / 60,895` · 98.76% · `$0.1731` |
| `GPT-6.1 Sol` | `billion-context` | 36/36 | — / — | `19,492 / 129,929` · 1 · 97.47%→97.96% · `$0.1582` | 0/8 | 68.83% / 0.61% | `50,896 / 149,620` · 99.11% · `$0.1396` |
| `DeepSeek-V4.1-Flash` | **`weave-0.6.0`** | **36/36** | 87.55% / 87.55% | `24,184 / 121,838` · 1 · 90.08%→89.75% · `$0.0106` | **7/8** | 77.39% / 77.39% | **`58`** `/ 14,349` · 29.04% · `$0.0188` |
| `DeepSeek-V4.1-Flash` | `dsh-basic` | 36/36 | 91.95% / 91.94% | `18,113 / 122,009` · 1 · 85.33%→87.07% · `$0.0100` | 4/8 | 71.62% / 71.62% | `8 / 65,485` · 98.25% · `$0.0112` |
| `DeepSeek-V4.1-Flash` | `billion-context` | 36/36 | 36.17% / 12.66% | `11,524 / 122,491` · 1 · 97.56%→96.37% · `$0.0112` | 3/8 | 68.31% / 0.50% | `26,856 / 129,801` · 98.42% · `$0.0131` |

*(Note: `beforeInputTokens` / compression ratios on `gpt/dsh-basic/w1` and `gpt/billion-context/w1` were recorded as `null` in the summary JSON because the `before-warm` hook telemetry was unavailable before compaction.)*

</details>

#### B. Continuous 5-Compaction (`C1–C5`) × 6-Reply (`R1–R6`) KV Cache Recovery & Spend

Running 5 consecutive compactions followed by 6 replies per cycle (`6` long trajectories = `30` compactions + `180` follow-up replies) on `DeepSeek-V4.1-Flash` and `GPT-6.1 Sol`:

| Model / System | Accuracy | Comp Wall / End-to-End Wall | Comp Self-Cache (`C1–C5`) | `R2` Recovery (`C1–C5`) | `R6` Steady State (`C1–C5`) | Wire Reduction (`C1–C5`) | Total Cache Hit | Total Spend (Magpie / Norm USD) |
| :--- | :---: | ---: | :--- | :--- | :--- | :--- | ---: | ---: |
| `DeepSeek` / **`weave-0.6.0`** | **100/100** | `73,653 ms` / **`293,672 ms`** | **`95.15, 91.77, 88.42, 86.75, 86.59%`** | **`98.36%–98.89%`** | `96.41%–98.05%` | `69.30, 61.97, 56.03, 55.46, 56.03%` | **`72.11%`** | **`$0.0410` / `$0.0410`** |
| `DeepSeek` / `dsh-basic` | 100/100 | `70,201 ms` / `405,394 ms` | `0, 0, 0, 0, 0%` | `97.97%–98.58%` | `95.87%–98.12%` | `71.04, 71.40, 65.37, 65.91, 57.87%` | `52.15%` | `$0.0584` / `$0.0584` (**+42.6%**) |
| `DeepSeek` / `billion-context@ced22b1` | 100/100 | `252,862 ms` (`3.43×` slower) / `549,326 ms` | — | `57.35%–98.19%` | `94.49%–98.22%` | **`-34.95%`**, `39.76, 11.86, 37.62, 38.31%` | `66.69%` | **`$0.0879`** / `$0.0879` (**2.15×**) |
| `GPT-6.1 Sol` / **`weave-0.6.0`** | **100/100** | `204,608 ms` / `635,044 ms` | **`0, 45.76, 57.66, 58.22, 58.96%`** | **`98.76%–99.09%`** | **`98.35%–98.66%`** | `68.25, 62.04, 53.73, 53.02, 53.30%` | **`64.48%`** | **`$0.7789` / `$0.3895`** |
| `GPT-6.1 Sol` / `dsh-basic` | 100/100 | `194,252 ms` / `596,156 ms` | `0, 39.28, 48.44, 49.98, 50.26%` | `98.61%–98.94%` | `97.99%–98.46%` | `69.86, 70.47, 64.96, 65.09, 64.96%` | `57.45%` | `$0.8315` / `$0.4158` |
| `GPT-6.1 Sol` / `billion-context@ced22b1` | 100/100 | `260,591 ms` / **`926,991 ms`** | — | `20.97%–25.92%` | `97.16%–98.18%` | **`-38.42, -7.15, -7.89, -7.91, -8.67%`** | `49.27%` | **`$1.1885` / `$0.5943`** (**1.53×**) |

#### C. Continuous 4-Generation Multi-Model Rotation (`Gemini 4 Neon → DeepSeek → GPT-6.1 Sol → DeepSeek`, 15 Switches, 186 Checks)

| System | Compactions | Accuracy | Gen 1–4 Wire Reduction | Comp Wall / End-to-End Wall | Total HTTP Reqs (Comp Reqs) | Total Spend (Magpie / Norm USD) |
| :--- | :---: | :---: | :--- | ---: | ---: | ---: |
| **`weave-0.6.0`** | **4 / 4** | **186 / 186 (100%)** | `67.72% / 59.98% / 57.62% / 56.15%` | `118,631 ms` / **`275,620 ms`** | `32` (`6` comp reqs: 4 succeeded + 2 retries) | **`$0.6042` / `$0.4906`** |
| `dsh-basic` | 4 / 4 | 186 / 186 (100%) | `68.34% / 71.59% / 71.19% / 65.03%` | `111,682 ms` / `476,540 ms` (`1.73×` slower) | `30` (`4`) | `$0.6482` / `$0.5116` (no verbatim Sec. 6 or archive) |
| `billion-context@ced22b1` | 4 / 4 | 186 / 186 (100%) | **`-30.97%`**, `25.34%`, **`-8.07%`**, `34.81%` | `185,885 ms` / `415,957 ms` (`1.51×` slower) | `42` (**`15`**) | **`$0.8623` / `$0.7139`** (**+42.7% / +45.5%**) |

*(The raw benchmark JSON [`docs/benchmarks/v0.6.0-live-three-way.json`](../benchmarks/v0.6.0-live-three-way.json) preserves the unmodified `2026-11-25` live capture at `candidateCommit: 01f6502`.)*

---

## Historical Verification Records (`0.3.2` and Earlier)

<details>
<summary>Expand pre-0.6.0 multi-host compatibility matrices and historical experiment JSON archives</summary>

- **Historical live 4-way benchmark (2026-11-19)**: [`../benchmarks/v0.3.2-live-four-way.json`](../benchmarks/v0.3.2-live-four-way.json), [`../benchmarks/v0.3.2-tests.json`](../benchmarks/v0.3.2-tests.json)
- **Multi-version DSH host compatibility (`0.3.2-rc.3` Windows / Linux × `0.2.2-rc.1` / `rc.2` / `rc.3`)**: [`../benchmarks/rc3-host-compatibility.json`](../benchmarks/rc3-host-compatibility.json)
- **Earlier baseline and strategy evaluation archives**: [`../benchmarks/rc4-tests.json`](../benchmarks/rc4-tests.json), [`../benchmarks/rc2-linux-tests.json`](../benchmarks/rc2-linux-tests.json), [`../benchmarks/rc2-live-and-cost.json`](../benchmarks/rc2-live-and-cost.json), [`../benchmarks/published-0.3.2-rc.1-tests.json`](../benchmarks/published-0.3.2-rc.1-tests.json), [`../benchmarks/review35-compression.json`](../benchmarks/review35-compression.json), [`../test-results.json`](../test-results.json)

</details>

---

## Running Tests Locally and Source Navigation

Run the offline regression suite, static checks, and host integration tests from the repository root:

```bash
npm test
npm run check
node scripts/test.mjs --host-modules /path/to/dsh/node_modules
```

Core modules under `lib/` corresponding to the compaction pipeline, cache policy, auditing, redaction, and diagnostics:

- Main compaction pipeline, unified checkpoint compilation, and outcome reporting: [../../lib/engine.js](../../lib/engine.js), [../../lib/checkpoint-compile.js](../../lib/checkpoint-compile.js), [../../lib/engine/span-commit.js](../../lib/engine/span-commit.js)
- Window locking, cache health calibration, prefix preservation policy, and span selection: [../../lib/window.js](../../lib/window.js), [../../lib/cache-health.js](../../lib/cache-health.js), [../../lib/cache-policy.js](../../lib/cache-policy.js), [../../lib/region.js](../../lib/region.js), [../../lib/date-grounding.js](../../lib/date-grounding.js)
- Deterministic machine-level auditing, negation scope, and progress fact validation: [../../lib/audit.js](../../lib/audit.js), [../../lib/audit/compaction.js](../../lib/audit/compaction.js), [../../lib/constraint-scope.js](../../lib/constraint-scope.js), [../../lib/progress-facts.js](../../lib/progress-facts.js)
- Deterministic line reconstruction, $O(1)$ lifecycle tracking, and instant pinned fallback: [../../lib/reconstruct.js](../../lib/reconstruct.js), [../../lib/memory-policy.js](../../lib/memory-policy.js), [../../lib/audit-fallback.js](../../lib/audit-fallback.js)
- Linear credential/PEM redaction, bounded file re-injection, and Tier-4 previews: [../../lib/redact.js](../../lib/redact.js), [../../lib/file-reinject.js](../../lib/file-reinject.js), [../../lib/tool-preview.js](../../lib/tool-preview.js)
- Backend continuation paging, call budgets, progress ledgers, and stage tracing: [../../lib/continuation.js](../../lib/continuation.js), [../../lib/continuation-budget.js](../../lib/continuation-budget.js), [../../lib/continuation-progress.js](../../lib/continuation-progress.js), [../../lib/stage-trace.js](../../lib/stage-trace.js)
- Local `zstd` archive, BM25F batched search, attachment store, tool handler, and transactional commit: [../../lib/history.js](../../lib/history.js), [../../lib/history-search.js](../../lib/history-search.js), [../../lib/attachments.js](../../lib/attachments.js), [../../lib/tools.js](../../lib/tools.js), [../../lib/transaction.js](../../lib/transaction.js)
- Failure diagnostic metadata whitelist and audit rejection records: [../../lib/failure-diagnostics.js](../../lib/failure-diagnostics.js), [../../lib/audit-reject.js](../../lib/audit-reject.js)
