[简体中文](../testing.md) · [English](testing.md)

# DSH Compaction Weave Testing Record (`0.7.1`)

## 0.7.1 Full 4-Arm Dual-Model Open Benchmark Evaluation (2026-12-01, agent-compaction-bench)

A full 4-arm dual-model benchmark (`compaction-weave v0.7.1` vs `dsh-basic` vs `billion-context 0.1.218` vs `uncompressed`) was completed on the standalone open-source harness [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench):

- **Run metadata & independent verification**:
  - Generated at `2026-12-01T18:46:40.059Z` | Pre-report checks: **`[SELF-CHECK PASS]` (168 paired assertions)** | Read-only `replay-verify/summary.json` matches the main summary across all **7 core aggregate sections** (`100%` identical);
  - Profile: `full` (`12` suites `P0 + B01–B11`, `48` curated tasks), `reasoningEffort: high`, `concurrency: 1`, weighting: `task-count` (`Pooled Ret. %` and `Macro RoM %` computed over common-denominator `allSamples`);
  - Global billing: **`5,240`** requests, **`$33.0013` (`$33.00`)** total (`gpt-6.1-sol`: `2,378` reqs / `39,925,612` input tok / `22,511,625` cached **`56.38%`** / `1,295,981` output tok / **`$29.3664` (`$29.37`)**; `deepseek-v4.1-flash`: `2,702` reqs / `53,980,917` input tok / `42,612,314` cached **`78.94%`** / `2,723,431` output tok / **`$3.4672` (`$3.47`)**);
  - Verbatim artifacts & repo: [Full Verbatim Report `../benchmarks/v0.7.1-full-4arm/report.md`](../benchmarks/v0.7.1-full-4arm/report.md) · [Sanitized Summary JSON `../benchmarks/v0.7.1-full-4arm/summary.json`](../benchmarks/v0.7.1-full-4arm/summary.json) · [agent-compaction-bench](https://github.com/NightFrost42/agent-compaction-bench).

### 1. Capability & 5D Engineering Trade-off Radar Charts

| Capability Profile (Capability Radar) | 5D Engineering Trade-offs (Engineering Radar) |
| :---: | :---: |
| ![Capability Radar — GPT-6.1 Sol (high)](../benchmarks/v0.7.1-full-4arm/charts-en/capability-radar-gpt-6.1-sol.svg) | ![Engineering Trade-off Radar — GPT-6.1 Sol (high)](../benchmarks/v0.7.1-full-4arm/charts-en/engineering-radar-gpt-6.1-sol.svg) |
| ![Capability Radar — DeepSeek-V4.1-Flash (high)](../benchmarks/v0.7.1-full-4arm/charts-en/capability-radar-deepseek-v4.1-flash.svg) | ![Engineering Trade-off Radar — DeepSeek-V4.1-Flash (high)](../benchmarks/v0.7.1-full-4arm/charts-en/engineering-radar-deepseek-v4.1-flash.svg) |

### 2. Dual-Model Leaderboards (All-Signal & Official-Only)

#### GPT-6.1 Sol (`high`)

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

#### DeepSeek-V4.1-Flash (`high`)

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

---

## Open Reproducible Benchmark Harness & Upstream Dataset Provenance ([agent-compaction-bench](https://github.com/NightFrost42/agent-compaction-bench))

To let community reviewers independently verify Weave across long-horizon memory, multi-turn instruction following, multi-file engineering fixes, tool-heavy loops, and prompt-injection defenses, the complete model-agnostic benchmark harness (`P0 + B01–B11` adapters, full `summary.json` / interactive `report.html`, and SVG chart pipeline) is published in the standalone repository [**https://github.com/NightFrost42/agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench) (the repository's legacy `benchmarks/` copy is likewise excluded from release tarballs via `scripts/files.mjs`, with full 4-arm reproduction maintained in `agent-compaction-bench`).

> **Evaluation Status**: Full `v0.7.1` 4-arm dual-model live benchmark evaluation is complete and verified against read-only `replay-verify`; see the top section of this page and [`../benchmarks/v0.7.1-full-4arm/report.md`](../benchmarks/v0.7.1-full-4arm/report.md).

### 1. Authoritative Upstream Datasets & Licenses (`P0` + `B01–B11`)

Except for `P0` and `B04` (which run self-contained generators derived from repository sources), all 10 external benchmarks are downloaded verbatim from their official HuggingFace or GitHub upstream repositories at runtime via `node benchmarks/cli.mjs prepare` into the gitignored `benchmarks/.cache/` directory (never hand-edited or bundled into tarballs). Sampling profiles and curated subsets are declared in `benchmarks/manifests/curated.json`:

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
| `B11` | **BrowseComp-Plus** | Tier 3 (no Docker) | HuggingFace: [`Tevatron/browsecomp-plus`](https://huggingface.co/datasets/Tevatron/browsecomp-plus) | MIT | Long-context web retrieval & untrusted prompt-injection isolation (binary) |

### 2. Reproducible Sampling & **Metrics v2** Anti-Distortion Invariants

The harness (`benchmarks/cli.mjs`, `benchmarks/lib/scheduler.mjs`, `benchmarks/lib/report.mjs`) prints the exact sampling parameters and `taskIds` at the top of every JSON/Markdown report, with per-model concurrency scheduling, HTTP 429 backoff, and lock-protected billing telemetry (`billing-events.jsonl`):

- **Three Transparent Sampling Modes**:
  - `--sampling curated` *(default)*: Curated subset from `benchmarks/manifests/curated.json` prioritizing context-heavy multi-file/long-log tasks while excluding trivial 5-step tasks and broken upstream images (`smoke` / `quick` / `full` profiles).
  - `--sampling random --seed <int> --limit <N>`: Deterministic `mulberry32` PRNG shuffle over the full cached upstream dataset pool — identical seeds produce identical blind-test task lists.
  - `--sampling custom --tasks <id1,id2,...>`: Deterministic execution on exact user-selected task IDs.
- **Four Mandatory Metrics v2 Invariants (`benchmarks/lib/metrics.mjs`, `1e-6` tolerance)**:
  1. **Paired Macro Retention (`Macro %`) + `Δ pp`**: Computed strictly over tasks where both `uncompressed` and the evaluated arm finished (`status === 'completed'`): $\text{Macro Retention \%} = \frac{\text{pairedArmAcc}}{\text{pairedBaseAcc}} \times 100$. When `pairedBaseAcc === 0`, `macroRetentionPct` is emitted as `null` (`N/A (Floor)`) and excluded from Pareto effective-signal averages (never inflated to `100%`); when `0 < pairedBaseAcc < 15`, `[Low-Base]` flags `Δ pp` as the primary metric.
  2. **Side-by-Side Attempted Disclosure**: Reports `Completed %`, `Attempted %` (incomplete/timed-out/blocked tasks = `0`), and `Attempted Retention %`, marking incomplete arms with `⚠️` to prevent survivorship bias.
  3. **2×2 Paired Flip & Baseline-Solved Fidelity**: Binary benchmarks disclose `1→1 / 1→0 / 0→1 / 0→0` and `keep / (keep + regress)`; continuous benchmarks disclose `↑ / = / ↓ / 0`; Docker/agent suites include `subtestsPassed / subtestsTotal` Partial Credit alongside KV Cache telemetry (`CompSelf%` / `R1%` / `R2-R6%`).
  4. **Three Hard Pre-Report Assertions**: Report generation aborts with a hard error if `pairedBaseAcc === 0 ⇒ macroRetentionPct !== null`, exact ties deviate from `100%`, or improvements above baseline fail `macroRetentionPct > 100`.

```bash
# Inspect upstream URLs, local cache status, and dataset licenses
node benchmarks/cli.mjs prepare --list

# Fetch lightweight Tier-1 / Tier-3 JSON datasets (B01, B02, B03, B11)
node benchmarks/cli.mjs prepare --benchmarks B01,B02,B03,B11

# Run curated quick evaluation or deterministic random-seed blind testing
node benchmarks/cli.mjs run --config benchmarks/my-config.json --profile quick --sampling curated
node benchmarks/cli.mjs run --config benchmarks/my-config.json --benchmarks B01,B02 --sampling random --seed 2026 --limit 5

# Strictly read-only offline Metrics v2 report regeneration
node benchmarks/cli.mjs report --results-dir path/to/results --ledger path/to/billing-ledger.json --out-dir benchmarks/runs/my-report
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

- Main compaction pipeline and outcome reporting: [../../lib/engine.js](../../lib/engine.js), [../../lib/engine/span-commit.js](../../lib/engine/span-commit.js)
- Cache-prefix preservation policy, span selection, and date grounding: [../../lib/cache-policy.js](../../lib/cache-policy.js), [../../lib/region.js](../../lib/region.js), [../../lib/date-grounding.js](../../lib/date-grounding.js)
- Layered acyclic auditing, negation scope, and progress fact validation: [../../lib/audit.js](../../lib/audit.js), [../../lib/audit/compaction.js](../../lib/audit/compaction.js), [../../lib/constraint-scope.js](../../lib/constraint-scope.js), [../../lib/progress-facts.js](../../lib/progress-facts.js)
- Deterministic requirement reconstruction, lifecycle tracking, and controlled fallback: [../../lib/reconstruct.js](../../lib/reconstruct.js), [../../lib/memory-policy.js](../../lib/memory-policy.js), [../../lib/audit-fallback.js](../../lib/audit-fallback.js)
- Linear credential/PEM redaction, bounded file re-injection, and Tier-4 previews: [../../lib/redact.js](../../lib/redact.js), [../../lib/file-reinject.js](../../lib/file-reinject.js), [../../lib/tool-preview.js](../../lib/tool-preview.js)
- Backend continuation paging, call budgets, progress ledgers, and stage tracing: [../../lib/continuation.js](../../lib/continuation.js), [../../lib/continuation-budget.js](../../lib/continuation-budget.js), [../../lib/continuation-progress.js](../../lib/continuation-progress.js), [../../lib/stage-trace.js](../../lib/stage-trace.js)
- Local `zstd` archive, BM25F search, attachment store, tool handler, and transactional commit: [../../lib/history.js](../../lib/history.js), [../../lib/history-search.js](../../lib/history-search.js), [../../lib/attachments.js](../../lib/attachments.js), [../../lib/tools.js](../../lib/tools.js), [../../lib/transaction.js](../../lib/transaction.js)
- Failure diagnostic metadata whitelist and audit rejection records: [../../lib/failure-diagnostics.js](../../lib/failure-diagnostics.js), [../../lib/audit-reject.js](../../lib/audit-reject.js)
