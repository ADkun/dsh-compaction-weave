[简体中文](testing.md) · [English](en/testing.md)

# DSH Compaction Weave 测试记录（0.8.1）

## 0.8.1 双工况 7/8 臂双模型同源开放基准评测（2026-12-05，agent-compaction-bench）

基于独立开源评测库 [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench)（MIT，由同一作者 `NightFrost42` 从本仓库早期 `benchmarks/` 脚手架拆出并独立维护；详细数据集来源清单与本地复现命令见文末“公开复现评测框架与权威基准数据集来源”）完成 **`v0.8.1`（封版基线 `b469113`）双工况全谱系（极限小窗 `full` 7 臂 + 100K 大窗长程串联 `long-100k` 8 臂）** 同源双模型实测，所有报告均由评测台开启 `--strict-window` 与 Metrics v2 校验生成，全样本同分母计算（失败计 0、总费用计入全部真实消耗）：

> **公正性与零特调作弊担保（作者担保 · 欢迎独立审计与盲测）**：
> 1. **零题目特调与零过拟合**：本人以 `dsh-compaction-weave` 与 `agent-compaction-bench` 两份仓库的**全部开源源码与完整 Git 历史**作保——插件 `lib/` 运行逻辑、摘要提示词（`lib/prompt.js`）、确定性红线（`lib/audit/`）与检索选区中，绝无针对任何 benchmark、数据集或题目 ID 的专用分支、答案格式投机或暗箱绕过（所有验证未通过护栏的实验改动，例如 Wave 3 尾窗声明，均已公开 `git revert`）。
> 2. **零挑题与同口径对齐**：所有对比臂均使用开箱默认配置、同源子进程严格隔离（`PLUGIN_COEXISTENCE_FORBIDDEN`）与一致的 `--strict-window` 阈值预算同台跑完，不做 cherry-picking，任何超时、拒载与失败任务一律按 `0` 分计入总表并如实披露。
> 3. **公开源码检验 · 欢迎随时来测**：热烈欢迎社区与第三方开发者直接审阅双仓库代码、使用 `--sampling random --seed <seed>` 抽样盲测、或在其它模型、窗口与第三方评测框架中独立复测；如有任何出入或质疑，欢迎随时开 [GitHub Issue](https://github.com/NightFrost42/dsh-compaction-weave/issues/new/choose) 公开对质验证。

![v0.8.1 双工况基准总览（极限小窗 15 题库 × 100K 长程串联 12 题库）](benchmarks/v0.8.1-full-small-window/charts/hero-benchmark-zh.svg)

---

### A. 极限小窗高压基准（`full-7arm-all-varai-v081-b469113-c24-b11b12rejudged-high`）

- **运行配置与一致性校验**：
  - 生成时间：`2026-12-05T10:09:01.546Z` | 前置自检：**`[SELF-CHECK PASS]`（390 项配对断言全部通过）** | **`0` 基线缺题 / `0` 阈值漂移**
  - 档位：`full`（**15 个题库 `P0 + B01–B14`** / `--strict-window` / `high` 推理 / 并发 `24` / 任务数加权），**7 臂同源评测**（`uncompressed` + 6 个压缩对比臂，含同台重跑对照 `compaction-weave-v080` 与 `compaction-weave-v071`）
  - 完整原样报告与脱敏产物：[完整逐表报告 `benchmarks/v0.8.1-full-small-window/report.md`](benchmarks/v0.8.1-full-small-window/report.md) · [精简脱敏汇总 JSON `benchmarks/v0.8.1-full-small-window/summary.json`](benchmarks/v0.8.1-full-small-window/summary.json)

| 能力维度画像（`v0.8.1` 小窗） | 2D 帕累托前沿（`v0.8.1` 小窗） |
| :---: | :---: |
| ![能力维度画像 — GPT-6.1 Sol (high)](benchmarks/v0.8.1-full-small-window/charts/capability-radar-gpt-6.1-sol.svg) | ![2D 帕累托前沿散点图 — GPT-6.1 Sol (high)](benchmarks/v0.8.1-full-small-window/charts/pareto-scatter-gpt-6.1-sol.svg) |
| ![能力维度画像 — DeepSeek-V4.1-Flash (high)](benchmarks/v0.8.1-full-small-window/charts/capability-radar-deepseek-v4.1-flash.svg) | ![2D 帕累托前沿散点图 — DeepSeek-V4.1-Flash (high)](benchmarks/v0.8.1-full-small-window/charts/pareto-scatter-deepseek-v4.1-flash.svg) |

#### GPT-6.1 Sol (`varai-test`, `high`) — All-Signal 有效信号总榜（12 题库，110 题）

| 排名 | 压缩方案 | 帕累托 | 完成率 % | 池化均分 % | 池化保持 % | Official-Only 保持 % | Macro RoM % | 加权几何 R (累计) | 压后均值 | 压缩耗时 | E2E (s) | 总费用 (USD) |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave-v081`** | **★ Frontier (质量领先)** | **100.00%** | **86.63%** | **101.71%** | **101.75%** | **113.75%** | **2.52× (5.55×)** | 8.4k | **29.0 s** | **68.1 s** | **\$13.84** |
| 2 | `compaction-weave-v080` | — | 100.00% | 82.39% | 96.73% | 96.66% | 105.76% | 2.29× (5.00×) | 9.1k | 39.3 s | 81.5 s | \$14.78 |
| 3 | `compaction-weave-v071` | — | 89.79% | 64.69% | 75.96% | 75.43% | 91.17% | 2.27× (4.60×) | 9.6k | 45.0 s | 82.5 s | \$15.19 |
| 4 | `dsh-basic` `[低于可用线]` | — | 92.38% | 51.99% | 61.04% | 60.19% | 80.47% | 2.28× (4.97×) | 8.1k | 69.6 s | 104.7 s | \$24.19 |
| 5 | `naive-summary` `[低于可用线]` | — | 100.00% | 42.21% | 49.56% | 49.50% | 62.94% | 2.69× (6.14×) | 6.8k | 58.4 s | 93.0 s | \$14.05 |
| 6 | `sliding-window` `[低于可用线]` | — | 100.00% | 19.76% | 23.20% | 23.70% | 31.50% | **5.23×** (11.58×) | 3.8k | 13 ms | 30.8 s | \$2.54 |

- **Head-to-Head vs `dsh-basic`**：题库 **`7W-5T-2L`**（单题 **`47W-58T-5L`**），**ΔAcc `+34.64 pp`**（Official-Only **`+35.28 pp`**），ΔR **`+0.25×`**，ΔCache **`+3.30 pp`**，ΔComp **`-41.1 s`**，E2E **`-34.8 s (-33.2%)`**，总费用 **`-20.8%`**（步数 `+45.5%`）。
- **对比同台 `v0.8.0`**：池化保持率 **`+4.98 pp`**、压缩率 **`+0.23×`**、压缩耗时 **`-26.4%`**、总费用 **`-6.4%`**（`$13.84` vs `$14.78`）。

#### DeepSeek-V4.1-Flash (`varai-test`, `high`) — All-Signal 有效信号总榜（12 题库，110 题）

| 排名 | 压缩方案 | 帕累托 | 完成率 % | 池化均分 % | 池化保持 % | Official-Only 保持 % | Macro RoM % | 加权几何 R (累计) | 压后均值 | 压缩耗时 | E2E (s) | 总费用 (USD) |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave-v081`** | **★ Frontier (质量领先)** | **99.52%** | **78.12%** | **97.29%** | **97.55%** | **109.73%** | 2.95× (6.40×) | 7.5k | **44.5 s** | **73.5 s** | \$2.14 |
| 2 | `compaction-weave-v080` | — | 99.05% | 71.78% | 89.40% | 89.15% | 101.58% | 2.79× (5.73×) | 8.1k | 62.8 s | 105.6 s | \$2.37 |
| 3 | `compaction-weave-v071` | — | 89.79% | 67.93% | 84.61% | 84.25% | 96.25% | 2.52× (5.42×) | 8.2k | 89.0 s | 129.6 s | \$2.56 |
| 4 | `dsh-basic` `[低于可用线]` | — | 94.28% | 49.69% | 61.88% | 61.00% | 82.64% | 3.24× (7.12×) | 5.9k | 75.9 s | 101.7 s | **\$1.99** |
| 5 | `naive-summary` `[低于可用线]` | — | 100.00% | 49.50% | 61.65% | 60.76% | 77.63% | 4.05× (9.10×) | 5.2k | 140.8 s | 190.8 s | \$3.08 |
| 6 | `sliding-window` `[低于可用线]` | — | 100.00% | 19.22% | 23.93% | 24.37% | 26.94% | **10.52×** (23.26×) | 2.6k | 5 ms | 37.8 s | \$0.44 |

- **Head-to-Head vs `dsh-basic`**：题库 **`8W-5T-1L`**（Official-Only **`8W-5T-0L`**，单题 **`43W-55T-12L`**），**ΔAcc `+28.43 pp`**（Official-Only **`+29.21 pp`**），ΔComp **`-31.9 s`**，E2E **`-35.7 s (-36.0%)`**，ΔCache **`+3.39 pp`**，总费用 `+4.2%`（步数 `+32.5%`，ΔR `-0.36×`）。
- **对比同台 `v0.8.0`**：池化保持率 **`+7.89 pp`**、压缩耗时 **`-29.1%`**、端到端 **`-30.4%`**、总费用 **`-9.7%`**（`$2.14` vs `$2.37`）。

> **极限小窗异常与重试披露（零隐瞒）**：
> - `compaction-weave-v081` 在 GPT 侧 **`0` 失败**；DeepSeek 侧仅 **`1` 次失败**（`B12 / P20-CASE-001/d45`，极窄 10K 窗口 `CONTEXT_LENGTH_EXCEEDED` `11,773 > 10,000`），显著优于 `v0.8.0`（2 次失败）、`dsh-basic`（4 次失败）与 `v0.7.1`（12 次失败）。
> - 信息级内部自检重试（`AUDIT_RETRY`，任务均完成）：`v0.8.1` 共 `26` 条（GPT `13` 条 + DeepSeek `13` 条），显著低于同台 `v0.8.0`（`37` 条）与 `v0.7.1`（`37` 条）。

---

### B. 100K 大窗长程多任务串联基准（`long-100k-8arm-all-varai-v081-b469113-c24-b11b12rejudged-high`）

- **运行配置与一致性校验**：
  - 生成时间：`2026-12-05T10:59:22.726Z` | 前置自检：**`[SELF-CHECK PASS]`（352 项配对断言全部通过）** | **`0` 基线缺题 / `0` 阈值漂移**
  - 档位：`long-100k`（`window = 100,000` / `thresholdRatio = 0.80` / `retainRatio = 0.10` / `--strict-window` / `high` 推理 / 并发 `24` / **12 个题库 70 条多任务串联长链**），**完整 8 臂同源评测**（含 `billion-context`、`v0.8.0`、`v0.7.1`）
  - 完整原样报告与脱敏产物：[完整逐表报告 `benchmarks/v0.8.1-long-100k/report.md`](benchmarks/v0.8.1-long-100k/report.md) · [精简脱敏汇总 JSON `benchmarks/v0.8.1-long-100k/summary.json`](benchmarks/v0.8.1-long-100k/summary.json)

| 五维工程权衡雷达（`v0.8.1` · 100K） | 2D 帕累托前沿（`v0.8.1` · 100K） |
| :---: | :---: |
| ![五维工程权衡雷达 — 100K GPT-6.1 Sol (high)](benchmarks/v0.8.1-long-100k/charts/engineering-radar-gpt-6.1-sol.svg) | ![2D 帕累托前沿散点图 — 100K GPT-6.1 Sol (high)](benchmarks/v0.8.1-long-100k/charts/pareto-scatter-gpt-6.1-sol.svg) |
| ![五维工程权衡雷达 — 100K DeepSeek-V4.1-Flash (high)](benchmarks/v0.8.1-long-100k/charts/engineering-radar-deepseek-v4.1-flash.svg) | ![2D 帕累托前沿散点图 — 100K DeepSeek-V4.1-Flash (high)](benchmarks/v0.8.1-long-100k/charts/pareto-scatter-deepseek-v4.1-flash.svg) |

#### GPT-6.1 Sol (`varai-test`, `high`) — 100K 总榜（12 题库，70 串联长链，Weave 双版均 0 失败）

| 排名 | 压缩方案 | 帕累托 | 完成率 % | 池化均分 % | 池化保持 % | Official-Only 保持 % | Macro RoM % | 加权几何 R (累计) | 压后均值 | 压缩耗时 | E2E (s / Δ%) | 总费用 (USD) |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `compaction-weave-v080` | ★ Frontier (质量领先) | **100.00%** | **82.07%** | **93.51%** | **93.30%** | **93.42%** | 5.00× (7.52×) | 20.0k | 17.7 s | 519.1 s (+0.7%) | \$31.55 |
| **2** | **`compaction-weave-v081`** | **★ Frontier (均衡)** | **100.00%** | **81.43%** | **92.79%** | **92.55%** | **92.97%** | **5.12× (7.73×)** | 19.2k | **13.7 s** | **406.9 s (-21.1%)** | **\$29.98 (-3.4% vs 裸跑)** |
| 3 | `dsh-basic` | ★ Frontier (高压缩) | 100.00% | 61.68% | 70.28% | 69.28% `[低于可用线]` | 77.11% | **6.41×** (10.00×) | 13.1k | 27.6 s | 476.2 s (-7.6%) | \$27.73 |
| 4 | `naive-summary` | — | 100.00% | 61.44% | 70.01% | 69.97% `[低于可用线]` | 75.23% | 5.39× (8.42×) | 15.7k | 51.3 s | 511.4 s (-0.8%) | \$27.61 |
| 5 | `compaction-weave-v071` `[低于可用线]` | — | 80.21% (18 败) | 59.39% | 67.68% | 66.59% | 73.09% | 4.49× (6.59×) | 21.1k | 27.4 s | 383.9 s (-4.9%) | \$24.00 |
| 6 | `sliding-window` `[低于可用线]` | — | 100.00% | 45.71% | 52.08% | 51.55% | 56.52% | **10.64×** (16.40×) | 8.1k | 10 ms | 433.9 s (-15.8%) | \$16.70 |
| 7 | `billion-context` `[低于可用线]` | — | 76.78% (19 败) | 44.35% | 50.53% | 51.90% | 52.15% | 2.67× (5.56×) | 24.9k | N/A (inline) | 683.7 s (-0.4%) | \$32.87 |

- **Head-to-Head vs `dsh-basic`**：题库 **`6W-1T-5L`**（Official-Only **`6W-0T-5L`**，单题 **`32W-23T-15L`**），**ΔAcc `+19.75 pp`**（Official-Only **`+20.33 pp`**），ΔComp **`-13.9 s`**，E2E **`-69.3 s (-14.6%)`**；权衡项：ΔR `-1.29×`、ΔCache `-0.56 pp`、总费用 `+8.1%`（步数 `+1.4%`）。

#### DeepSeek-V4.1-Flash (`varai-test`, `high`) — 100K 总榜（12 题库，70 串联长链，Weave 双版均 0 失败）

| 排名 | 压缩方案 | 帕累托 | 完成率 % | 池化均分 % | 池化保持 % | Official-Only 保持 % | Macro RoM % | 加权几何 R (累计) | 压后均值 | 压缩耗时 | E2E (s / Δ%) | 总费用 (USD) |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `compaction-weave-v080` | ★ Frontier (质量领先) | **100.00%** | **78.75%** | **99.16%** | **99.47%** | **100.50%** | 5.13× (7.77×) | 19.2k | 25.2 s | 537.1 s (-5.0%) | \$3.64 |
| **2** | **`compaction-weave-v081`** | **★ Frontier (均衡)** | **100.00%** | **78.43%** | **98.76%** | **98.71%** | **99.95%** | **5.23× (8.01×)** | 18.6k | **24.3 s** | **288.3 s (-49.0%)** | \$3.72 |
| 3 | `naive-summary` | ★ Frontier (高压缩) | 100.00% | 57.17% | 71.98% | 70.94% | 80.04% | **7.16×** (11.25×) | 12.1k | 67.9 s | 612.5 s (+8.3%) | \$3.91 |
| 4 | `dsh-basic` `[低于可用线]` | — | 100.00% | 53.83% | 67.78% | 66.58% | 76.32% | 7.14× (11.23×) | 11.7k | 31.1 s | 534.0 s (-5.5%) | **\$3.06** |
| 5 | `compaction-weave-v071` `[低于可用线]` | — | 77.99% (20 败) | 51.06% | 64.29% | 62.96% | 72.39% | 4.50× (6.12×) | 22.5k | 35.8 s | 334.0 s (+11.4%) | \$2.82 |
| 6 | `sliding-window` `[低于可用线]` | — | 100.00% | 44.57% | 56.12% | 56.27% | 59.69% | 10.96× (17.12×) | 7.8k | 17 ms | 543.1 s (-3.9%) | \$2.40 |
| 7 | `billion-context` `[低于可用线]` | — | 78.24% (19 败) | 41.59% | 52.37% | 50.59% | 62.55% | 2.08× (5.03×) | 27.1k | N/A (inline) | 730.0 s (-5.0%) | \$4.53 |

- **Head-to-Head vs `dsh-basic`**：题库 **`7W-2T-3L`**（Official-Only **`7W-1T-3L`**，单题 **`39W-18T-13L`**），**ΔAcc `+24.60 pp`**（Official-Only **`+25.32 pp`**），ΔComp **`-7.5 s`**，E2E **`-245.8 s (-46.0%)`**，ΔCache **`+3.96 pp`**；权衡项：ΔR `-1.88×`、总费用 `+21.4%`（步数 `+8.8%`）。

> **100K 稳定性与版本权衡披露**：
> - `compaction-weave-v081` 在两模型合计 **140 条 100K 长链 100.00% 完成（`0` 失败、`0` 阈值漂移）**；对比 `v0.7.1` 共 **`38` 次失败** 与 `billion-context` 共 **`38` 次 `CONTEXT_LENGTH_EXCEEDED`**。
> - **与同台 `v0.8.0` 对比**：`v0.8.1` 在 GPT 侧提速 `-21.6%`（`406.9s` vs `519.1s`）、总费 `-5.0%`（`$29.98` vs `$31.55`，优于未压缩裸跑 `-3.4%`），DeepSeek 侧提速 `-46.3%`（`288.3s` vs `537.1s`）、压缩率略升至 `5.23×`；质量保持率仅波动 `-0.72 pp / -0.40 pp`（仍在 `92.79%` / `98.76%` 前沿高位）。信息级 `AUDIT_RETRY` 共 `31` 条（GPT `14` + DS `17`，对比 `v0.8.0` `36` 条、`v0.7.1` `33` 条）。

---

## 0.8.1 工程测试基线（2026-12-05）

在 Windows / Node.js `v24.19.0` 环境下（对应 `v0.8.1` 封版基线 `b469113`）：

| 验证维度 | 范围与条件 | 结果 | 数据记录 |
| --- | --- | --- | --- |
| **静态与拓扑校验 (`npm run check`)** | `368` 个发布源文件、`package.json` `0.8.1`、Markdown 相对链接/图片、个人路径检查、单文件 bundle SHA-256 同步 | **93 个非客户端 ESM 模块 `0` 环 DAG 全部通过** | [../scripts/check.mjs](../scripts/check.mjs) |
| **全量离线单元测试 (`npm test`)** | 独立进程 + 隔离临时 `DSH_HOME`（旧散文正则测试归档至 [`test/archived-regex/`](../test/archived-regex/README.md)） | **130 套、1,765 项用例全部通过，0 失败** | [test-results.json](test-results.json)、[../test/v081-b13-chrono-precision-and-open-turn-hardwall.mjs](../test/v081-b13-chrono-precision-and-open-turn-hardwall.mjs) |
| **真实 DSH 宿主集成测试 (`npm run test:host`)** | `--host-modules` 实测 DSH 宿主运行时（`0.2.2-rc.1`） | **9 套宿主集成套件连同离线共 139 套、1,900 项用例全绿，0 失败** | [test-results.json](test-results.json)、[../.github/workflows/ci.yml](../.github/workflows/ci.yml) |
| **独立发布打包校验 (`npm run pack:release`)** | `0.8.1` 归档包、`dsh-compaction-weave.tgz`、源码归档、`SHA256SUMS.txt` | **通过（`181` 运行文件 / `368` 源文件，0 泄漏）** | [../scripts/release.mjs](../scripts/release.mjs) |

---

## 历史版本对照（0.8.0 / 0.7.1 / 0.7.0）

<details>
<summary>展开查看 <code>0.8.0</code> 双工况基准与工程验证历史记录（2026-12-03 / 2026-12-04）</summary>

### 0.8.0 双工况 7 臂双模型开放基准评测（2026-12-03，agent-compaction-bench）

基于独立开源评测库 [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench) 完成 **`v0.8.0` 双工况全谱系（极限小窗 `full` + 100K 大窗长程串联 `long-100k`）** 双模型实测，所有报告均由评测台开启 `--strict-window` 与 Metrics v2 校验生成，全样本同分母计算（失败计 0、缺题基线严格对齐分母、总费用计入全部真实消耗）：

![v0.8.0 双工况基准总览（极限小窗 15 题库 × 100K 长程串联 12 题库）](benchmarks/v0.8.0-full-small-window/charts/hero-benchmark-zh.svg)

---

### A. 极限小窗高压基准（`full-7arm-v080-high`）

- **运行配置与一致性校验**：
  - 生成时间：`2026-12-02T23:58:45.383Z` | 前置自检：**`[SELF-CHECK PASS]`（328 项配对断言全部通过）**
  - 档位：`full`（**15 个题库 `P0 + B01–B14`** / `--strict-window` / `high` 推理 / 并发 `64` / 任务数加权），**6 个有效臂**（已过滤未声明的历史残臂 `billion-context`）
  - 全局用量与费用：共 **`17,325`** 次请求，总计 **`\$109.43`（`\$109.4333`）**（`gpt-6.1-sol`: `8,125` 次请求 / 输入 `103,059,482` tok / 缓存命中 `52,920,473` tok **`51.35%`** / 输出 `8,603,637` tok / **`\$95.8033` (`\$95.80`)**；`deepseek-v4.1-flash`: `8,552` 次请求 / 输入 `117,236,105` tok / 缓存命中 `77,111,109` tok **`65.77%`** / 输出 `11,878,074` tok / **`\$13.3769` (`\$13.38`)**；Judge `648` 次请求 / **`\$0.2530`**）
  - 完整原样报告与脱敏产物：[完整逐表报告 `benchmarks/v0.8.0-full-small-window/report.md`](benchmarks/v0.8.0-full-small-window/report.md) · [精简脱敏汇总 JSON `benchmarks/v0.8.0-full-small-window/summary.json`](benchmarks/v0.8.0-full-small-window/summary.json)

| 能力维度画像（GPT-6.1 Sol） | 2D 帕累托前沿（GPT-6.1 Sol） |
| :---: | :---: |
| ![能力维度画像 — GPT-6.1 Sol (high)](benchmarks/v0.8.0-full-small-window/charts/capability-radar-gpt-6.1-sol.svg) | ![2D 帕累托前沿散点图 — GPT-6.1 Sol (high)](benchmarks/v0.8.0-full-small-window/charts/pareto-scatter-gpt-6.1-sol.svg) |
| ![能力维度画像 — DeepSeek-V4.1-Flash (high)](benchmarks/v0.8.0-full-small-window/charts/capability-radar-deepseek-v4.1-flash.svg) | ![2D 帕累托前沿散点图 — DeepSeek-V4.1-Flash (high)](benchmarks/v0.8.0-full-small-window/charts/pareto-scatter-deepseek-v4.1-flash.svg) |

#### GPT-6.1 Sol (`shep`, `high`) — All-Signal 有效信号总榜（14 题库，110 题）

| 排名 | 压缩方案 | 帕累托 | 完成率 % | 池化均分 % | 池化保持 % | Official-Only 保持 % | Macro RoM % | 加权几何 R (累计) | 压后均值 | 压缩耗时 | E2E (s) | 总费用 (USD) |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave-v080`** | **★ Frontier (质量领先)** | **99.05%** | **75.12%** | **93.83%** | **93.68%** | **96.80%** | 2.36× (5.06×) | 9.0k | **96.6 s** | **222.8 s** | **\$13.11** |
| 2 | `compaction-weave-v071` | — | 92.89% | 66.23% | 82.62% | 82.22% | 81.02% | 2.23× (4.91×) | 9.0k | 209.4 s | 327.2 s | \$18.42 |
| 3 | `naive-summary` | ★ Frontier (高压缩) | 100.00% | 40.09% | 49.60% | 48.36% | 65.84% | 2.63× (6.05×) | 7.1k | 222.2 s | 323.2 s | \$15.00 |
| 4 | `dsh-basic` | — | 90.00% | 36.47% | 45.49% | 44.14% | 62.30% | 2.50× (5.39×) | 7.5k | 197.2 s | 316.0 s | \$20.38 |
| 5 | `sliding-window` `[低于可用线]` | — | 100.00% | 18.97% | 24.08% | 23.82% | 30.90% | **5.40×** (11.86×) | 3.8k | 7 ms | 71.4 s | \$2.26 |

- **Head-to-Head vs `dsh-basic`**：题库 **`8W-6T-0L`**（单题 **`54W-51T-5L`**），**ΔAcc `+38.65 pp`**（Official-Only **`+39.37 pp`**），ΔComp **`-85.6 s`**，E2E **`-66.6 s (-22.3%)`**，ΔCache **`+5.41 pp`**，总费用 **`-11.3%`**（权衡项：步数 `+44.9%`，ΔR `-0.12×`）。
- **对比 `v0.7.1`**：保持率 **`+11.21 pp`**、压缩耗时 **`-53.8%`（快 2.17×）**、总费用 **`-28.8%`**。

#### DeepSeek-V4.1-Flash (`direct`, `high`) — All-Signal 有效信号总榜（12 有效题库；`B05`/`B06` 为无信号地板单独列示）

| 排名 | 压缩方案 | 帕累托 | 完成率 % | 池化均分 % | 池化保持 % | Official-Only 保持 % | Macro RoM % | 加权几何 R (累计) | 压后均值 | 压缩耗时 | E2E (s) | 总费用 (USD) |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave-v080`** | **★ Frontier (质量领先)** | **99.05%** | **72.54%** | **94.96%** | **94.84%** | **105.46%** | 2.79× (5.73×) | 8.1k | **62.8 s** | **105.6 s** | **\$2.37** |
| 2 | `compaction-weave-v071` | — | 89.79% | 63.98% | 83.76% | 83.33% | 91.29% | 2.52× (5.53×) | 7.9k | 89.0 s | 127.0 s | \$2.56 |
| 3 | `dsh-basic` | — | 94.28% | 46.24% | 60.54% | 59.54% | 75.56% | 3.24× (6.91×) | 5.9k | 75.9 s | 101.7 s | \$1.99 |
| 4 | `naive-summary` | ★ Frontier (高压缩) | 100.00% | 46.14% | 60.40% | 59.39% | 72.16% | 4.05× (9.08×) | 4.9k | 140.8 s | 173.4 s | \$3.08 |
| 5 | `sliding-window` `[低于可用线]` | — | 100.00% | 19.35% | 25.33% | 24.48% | 32.02% | **10.52×** (21.52×) | 2.1k | 3 ms | 29.1 s | \$0.44 |

- **Head-to-Head vs `dsh-basic`**：题库 **`6W-6T-2L`**（单题 **`39W-58T-13L`**），**ΔAcc `+26.29 pp`**（Official-Only **`+26.78 pp`**），ΔComp **`-13.6 s`**，E2E **`-10.1 s (-10.1%)`**，ΔCache **`+3.55 pp`**，总费用 `+13.0%`（步数 `+39.9%`，ΔR `-0.51×`）。
- **对比 `v0.7.1`**：保持率 **`+11.20 pp`**、完成率 **`+9.26 pp`**、压缩耗时 **`-29.5%`**、总费用 **`-7.4%`**。

> **极限小窗异常与基线披露（零隐瞒）**：
> - `uncompressed` 在 GPT `B03` 仅完成 `3/5`（`⚠️ BASELINE_INCOMPLETE`），评测台已严格将 `Pooled Ret. %` 与 `Macro RoM %` 分母对齐至基线已完成任务集，绝不用残缺基线虚抬保持率。
> - `compaction-weave-v080` 在极限小窗下仍存在 **`4` 次失败**（均位于 `B12` 极端压缩压线：`3` 次 `CONTEXT_LENGTH_EXCEEDED` 与 `1` 次 `CONTINUATION_TOO_LARGE`）及 `2` 次已完成态 `WINDOW_OVERFLOW`（DeepSeek `B05`）；对比 `v0.7.1` 的 **`21` 次失败**（`17` 次 `COMPACTION_CAPACITY_BLOCKED` + `4` 次 `CONTINUATION_TOO_LARGE`）与 `dsh-basic` 的 **`23` 次失败**（`22` 次 `ERROR` + `1` 次 `ABORTED`），稳定性已明显收口但未遮掩残余问题。

---

### B. 100K 大窗长程多任务串联基准（`long-100k-7arm-v080-high`）

- **运行配置与一致性校验**：
  - 生成时间：`2026-12-03T23:23:52.229Z` | 前置自检：**`[SELF-CHECK PASS]`（304 项配对断言全部通过）** | **0 基线缺题**
  - 档位：`long-100k`（`window = 100,000` / `thresholdRatio = 0.80` / `retainRatio = 0.10` / `--strict-window` / `high` 推理 / 并发 `64` / **12 个题库 70 条多任务串联长链**），**完整 7 臂**（含 `billion-context`）
  - 全局用量与费用：共 **`98,709`** 次请求、输入 **`> 3.9B` tokens**，总计 **`\$376.35`**（`gpt-6.1-sol`: `49,470` 次请求 / 输入 `1,866,830,760` tok / 缓存命中 `1,659,975,994` tok **`88.92%`** / 输出 `10,330,749` tok / **`\$341.5077` (`\$341.51`)**；`deepseek-v4.1-flash`: `48,060` 次请求 / 输入 `2,050,482,106` tok / 缓存命中 `1,961,543,023` tok **`95.66%`** / 输出 `24,605,151` tok / **`\$33.9886` (`\$33.99`)**；`judge`: `1,179` 次请求 / **`\$0.8519`**）
  - 完整原样报告与脱敏产物：[完整逐表报告 `benchmarks/v0.8.0-long-100k/report.md`](benchmarks/v0.8.0-long-100k/report.md) · [精简脱敏汇总 JSON `benchmarks/v0.8.0-long-100k/summary.json`](benchmarks/v0.8.0-long-100k/summary.json)

| 五维工程权衡雷达（100K · GPT-6.1 Sol） | 2D 帕累托前沿（100K · GPT-6.1 Sol） |
| :---: | :---: |
| ![五维工程权衡雷达 — 100K GPT-6.1 Sol (high)](benchmarks/v0.8.0-long-100k/charts/engineering-radar-gpt-6.1-sol.svg) | ![2D 帕累托前沿散点图 — 100K GPT-6.1 Sol (high)](benchmarks/v0.8.0-long-100k/charts/pareto-scatter-gpt-6.1-sol.svg) |
| ![五维工程权衡雷达 — 100K DeepSeek-V4.1-Flash (high)](benchmarks/v0.8.0-long-100k/charts/engineering-radar-deepseek-v4.1-flash.svg) | ![2D 帕累托前沿散点图 — 100K DeepSeek-V4.1-Flash (high)](benchmarks/v0.8.0-long-100k/charts/pareto-scatter-deepseek-v4.1-flash.svg) |

#### GPT-6.1 Sol (`shep`, `high`) — 100K 总榜（12 题库，70 串联长链，基线与 5 臂均为 0 失败）

| 排名 | 压缩方案 | 帕累托 | 完成率 % | 池化均分 % | 池化保持 % | Official-Only 保持 % | Macro RoM % | 加权几何 R (累计) | 压后均值 | 压缩耗时 | E2E (s / Δ%) | 总费用 (USD) |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave-v080`** | **★ Frontier (质量领先)** | **100.00%** | **80.41%** | **98.43%** | **98.37%** | **100.96%** | 5.09× (7.61×) | 19.6k | **46.1 s** | **1295.4 s (-4.1%)** | \$39.86 |
| 2 | `naive-summary` | — | 100.00% | 60.39% | 73.93% | 72.98% | 83.45% | 5.33× (8.16×) | 16.1k | 336.5 s | 1577.4 s (+16.8%) | \$33.18 |
| 3 | `dsh-basic` | ★ Frontier (高压缩) | 100.00% | 58.75% | 71.92% | 70.90% | 81.26% | **6.71×** (10.39×) | 12.5k | 112.9 s | 1361.9 s (+0.8%) | **\$32.96** |
| 4 | `compaction-weave-v071` `[低于可用线]` | — | 79.51% (18 败) | 56.44% | 69.08% | 67.96% | 75.59% | 4.46× (6.49×) | 21.5k | 85.1 s | 1091.6 s (-2.0%) | \$30.86 |
| 5 | `sliding-window` `[低于可用线]` | — | 100.00% | 45.54% | 55.75% | 55.88% | 62.11% | **11.12×** (16.61×) | 8.0k | 9 ms | 1246.0 s (-7.8%) | \$23.24 |
| 6 | `billion-context` `[低于可用线]` | — | 75.37% (20 败) | 45.10% | 55.20% | 53.58% | 64.19% | 2.57× (5.39×) | 25.3k | N/A (inline) | 1463.4 s (-19.4%) | \$35.55 |

- **Head-to-Head vs `dsh-basic`**：题库 **`8W-1T-3L`**（Official-Only **`8W-0T-3L`**，单题 **`38W-20T-12L`**），**ΔAcc `+21.66 pp`**（Official-Only **`+22.29 pp`**），ΔComp **`-66.7 s`**，E2E **`-66.4 s (-4.9%)`**；权衡项：ΔR `-1.62×`、ΔCache `-2.11 pp`、总费用 `+20.9%`（步数 `+5.0%`）。

#### DeepSeek-V4.1-Flash (`direct`, `high`) — 100K 总榜（12 题库，70 串联长链，Official-Only 全场唯一 ≥ 70%）

| 排名 | 压缩方案 | 帕累托 | 完成率 % | 池化均分 % | 池化保持 % | Official-Only 保持 % | Macro RoM % | 加权几何 R (累计) | 压后均值 | 压缩耗时 | E2E (s / Δ%) | 总费用 (USD) |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave-v080`** | **★ Frontier (质量领先)** | **100.00%** | **77.20%** | **98.84%** | **99.14%** | **100.19%** | 5.13× (7.77×) | 19.2k | **25.2 s** | **537.1 s (-5.0%)** | \$3.64 |
| 2 | `naive-summary` | ★ Frontier (高压缩) | 100.00% | 55.46% | 71.00% | 69.90% `[低于可用线]` | 79.16% | **7.16×** (11.25×) | 12.1k | 67.9 s | 612.5 s (+8.3%) | \$3.91 |
| 3 | `dsh-basic` `[低于可用线]` | — | 100.00% | 53.04% | 67.91% | 66.69% | 76.60% | 7.14× (11.23×) | 11.7k | 31.1 s | 534.0 s (-5.5%) | **\$3.06** |
| 4 | `compaction-weave-v071` `[低于可用线]` | — | 77.99% (20 败) | 48.95% | 62.67% | 61.25% | 70.85% | 4.50× (6.12×) | 22.5k | 35.8 s | 334.0 s (+11.4%) | \$2.82 |
| 5 | `sliding-window` `[低于可用线]` | — | 100.00% | 44.39% | 56.83% | 57.00% | 60.48% | 10.96× (17.12×) | 7.8k | 17 ms | 543.1 s (-3.9%) | \$2.40 |
| 6 | `billion-context` `[低于可用线]` | — | 78.24% (19 败) | 41.94% | 53.69% | 51.93% | 64.10% | 2.08× (5.03×) | 27.1k | N/A (inline) | 730.0 s (-5.0%) | \$4.53 |

- **Head-to-Head vs `dsh-basic`**：题库 **`8W-1T-3L`**（Official-Only **`8W-1T-2L`**，单题 **`37W-24T-9L`**），**ΔAcc `+24.16 pp`**（Official-Only **`+25.14 pp`**），ΔComp **`-5.9 s`**，ΔCache **`+1.90 pp`**；权衡项：E2E `+3.1 s (+0.6%)`、ΔR `-2.01×`、总费用 `+18.7%`（步数 `+10.2%`）。

> **100K 稳定性与费用权衡披露**：
> - `compaction-weave-v080` 在两模型合计 **140 条长链 100.00% 完成（0 失败）**，仅 `B06` GPT 出现 `1` 条已完成态 `WINDOW_OVERFLOW` 告警；对比 `v0.7.1` **`38` 次失败**（`35` 次 `COMPACTION_CAPACITY_BLOCKED` + `2` 次 `SUMMARY_ALL_FAILED` + `1` 次 `CONSTRAINT_LOST`）与 `billion-context` **`39` 次 `CONTEXT_LENGTH_EXCEEDED`**。
> - **费用/压缩率权衡**：`v0.8.0` 在 100K 窗口保留了约 `19.2k–19.6k` 压后工作上下文（`R ≈ 5.1×`），因此比压到 `~12k` 的 `dsh-basic`（`R ≈ 6.7–7.1×`）多付出 **`+18.7%–20.9%`** 费用，换取 **`+21.7 ~ +25.1 pp` 的断层式质量保持**（逼近无压缩基线 `98.4%–99.1%`）与 **比裸跑更快的端到端速度（`-4.1% / -5.0%`）**。

---

### C. `v080-jit-ab-gate` 默认转正定向真机 A/B 门禁（辅证，HEAD `f299391`）

在把 `sessionMemoryMode` 默认从 `'off'` 切换为 `'jit'` 之前，于严格 `--strict-window` 与 `high` 推理下完成 `B03`（GPT，5 题）与 `B05`（DeepSeek，3 题）同 batch 配对实测（合计 16/16 完成，0 阻断、0 协议错、实付 `$3.1548`）：

- **GPT `B03`（5 题）**：`jit` 准确率 **`68.75%` vs `53.75%`**（**`+15.00 pp`**，彻底扭转 `0.7.1` 的 `-12.50 pp` 回撤），总步数 **`53` vs `58`（`-5`）**，总费用 **`\$1.2878` vs `\$1.3702`（`-6.01%`）**，`R2-R6` 缓存 `+19.79 pp`；
- **DeepSeek `B05`（3 题）**：`jit` 同步压缩墙钟 **`90.25 s` vs `114.46 s`（`-21.15%`）**，压缩倍率 **`5.69×` vs `3.22×`**，审计拒绝/延期次数降为 `3/0` vs `5/2`；
- **双榜合计（8 题）**：同步压缩墙钟 **`-8.88%`**、总费用 **`-4.86%`**（`-0.0786 USD`）；
- **诚实局限性披露**：在该 16K/28K 窄窗口门禁中 `smReused = 0`（5 次后台预热中 `DeepSeek B05/bun-sourcemap-leak` 曾因 `4096` 输出上限触发思考模型 `EMPTY_SUMMARY`），`v0.8.0` 随即将 `DEFAULT_BG_MAX_TOKENS` 由 `4096` 提升至 `8192` 并保持失败静默不消耗前台阻塞名额。

---

## 0.8.0 工程测试基线（2026-12-04）

在 Windows / Node.js `v24.19.0` 环境下（对应最新 `v0.8.0` 架构收口 + Issue `#36` + 文档与图表同步）：

| 验证维度 | 范围与条件 | 结果 | 数据记录 |
| --- | --- | --- | --- |
| **静态与拓扑校验 (`npm run check`)** | `361` 个发布源文件、`package.json`、Markdown 相对链接/图片、个人路径检查、单文件 bundle SHA-256 同步 | **93 个非客户端 ESM 模块 `0` 环 DAG 全部通过** | [../scripts/check.mjs](../scripts/check.mjs) |
| **全量离线单元测试 (`npm test`)** | 独立进程 + 隔离临时 `DSH_HOME`（旧散文正则测试已归档至 [`test/archived-regex/`](../test/archived-regex/README.md)） | **122 套、1,704 项用例全部通过，0 失败** | [test-results.json](test-results.json)、[../test/v080-issue36-window-fallback.mjs](../test/v080-issue36-window-fallback.mjs) |
| **真实 DSH 宿主集成测试 (`npm run test:host`)** | `--host-modules` 实测 DSH 宿主运行时（`0.2.2-rc.1`，含 `host/v080-b2-host-probe.mjs` 探针） | **9 套宿主集成套件连同离线合计 1,839 项用例全绿，0 失败** | [../.github/workflows/ci.yml](../.github/workflows/ci.yml) |

</details>

<details>
<summary>展开查看 <code>0.7.1 / 0.7.0</code> 全量 4 臂评测记录（12 题库，2026-12-01）</summary>

### 0.7.1 全量 4 臂双模型开放基准评测（2026-12-01，agent-compaction-bench）

基于独立开源评测库 [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench) 完成 `compaction-weave v0.7.1` vs `dsh-basic` vs `billion-context 0.1.218` vs `uncompressed` 全量 4 臂双模型基准评测：

- **评测元信息与一致性校验**：
  - 生成时间：`2026-12-01T18:46:40.059Z` | 前置自检：**`[SELF-CHECK PASS]`（168 项配对断言全部通过）** | 独立只读 `replay-verify` 与主汇总 **7 项核心聚合字段 100% 一致**；
  - 运行参数：档位 `full`（`12` 题库 `P0 + B01–B11` / `48` 道 `curated` 任务）、推理强度 `high`、并发 `1`、计分权重 `任务数加权（默认）`（`Pooled Ret. %` 与 `Macro RoM %` 均基于 `allSamples` 全样本统一分母）；
  - 全局用量与费用：共 **`5,240`** 次请求，总计 **`\$33.0013`（`\$33.00`）**（`gpt-6.1-sol`: `2,378` 次请求 / 输入 `39,925,612` tok / 缓存命中 `22,511,625` tok **`56.38%`** / 输出 `1,295,981` tok / **`\$29.3664` (`\$29.37`)**；`deepseek-v4.1-flash`: `2,702` 次请求 / 输入 `53,980,917` tok / 缓存命中 `42,612,314` tok **`78.94%`** / 输出 `2,723,431` tok / **`\$3.4672` (`\$3.47`)**）；
  - 完整原样报告与机器产物：[完整逐表报告 `benchmarks/v0.7.1-full-4arm/report.md`](benchmarks/v0.7.1-full-4arm/report.md) · [精简脱敏汇总 JSON `benchmarks/v0.7.1-full-4arm/summary.json`](benchmarks/v0.7.1-full-4arm/summary.json) · [独立开源评测库](https://github.com/NightFrost42/agent-compaction-bench)。

#### 1. 能力维度画像与五维工程权衡雷达图

| 能力维度画像（Capability Radar） | 五维工程权衡（Engineering Trade-off Radar） |
| :---: | :---: |
| ![能力维度画像 — GPT-6.1 Sol (high)](benchmarks/v0.7.1-full-4arm/charts/capability-radar-gpt-6.1-sol.svg) | ![五维工程权衡雷达 — GPT-6.1 Sol (high)](benchmarks/v0.7.1-full-4arm/charts/engineering-radar-gpt-6.1-sol.svg) |
| ![能力维度画像 — DeepSeek-V4.1-Flash (high)](benchmarks/v0.7.1-full-4arm/charts/capability-radar-deepseek-v4.1-flash.svg) | ![五维工程权衡雷达 — DeepSeek-V4.1-Flash (high)](benchmarks/v0.7.1-full-4arm/charts/engineering-radar-deepseek-v4.1-flash.svg) |

#### 2. 双模型主榜（All-Signal & Official-Only）

##### GPT-6.1 Sol (`high`)

- **All-Signal（有效题库 10 项，不含 `P0` / Floor `B05`）**：

| 排名 | 压缩方案 | 帕累托 | 平均完成率 % | 任务池化均分 % | 任务池化保持 % | 等题库比值 % | 平均 Δ pp | 加权几何 R (×) | 平均压缩耗时 | 平均端到端 (s) | 端到端 Δ% | 总费用 (USD) | 总费用 Δ% | 总步数 Δ% |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave`** | **★ Frontier (质量领先)** | **100.00%** | **71.68%** | **100.37%** | **99.57%** | -3.65 pp | 2.95× | 46700 ms | 272.1 s | +19.6% | \$6.09 | +31.7% | +19.5% |
| 2 | `dsh-basic` | ★ Frontier (高压缩) | 98.48% | 67.69% | 94.78% | 98.08% | +0.26 pp | **3.22×** | 56674 ms | 262.0 s | +13.9% | **\$4.20** | -9.2% | +10.1% |
| 3 | `billion-context` | — | 100.00% | 67.18% | 94.07% | 91.51% | -6.22 pp | 2.32× | N/A (inline) | 350.6 s | +54.0% | \$9.77 | +111.4% | +9.1% |

- **Official-Only（排除内置合成 `P0`/`B04`，有效题库 9 项）**：

| 排名 | 压缩方案 | 帕累托 | 平均完成率 % | 任务池化均分 % | 任务池化保持 % | 等题库比值 % | 平均 Δ pp | 加权几何 R (×) | 平均压缩耗时 | 平均端到端 (s) | 端到端 Δ% | 总费用 (USD) | 总费用 Δ% | 总步数 Δ% |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave`** | **★ Frontier (质量领先)** | **100.00%** | **70.42%** | **100.39%** | **99.50%** | -4.05 pp | 2.92× | 43241 ms | 278.6 s | +19.2% | \$5.44 | +29.8% | +20.9% |
| 2 | `billion-context` | — | 100.00% | 66.53% | 94.85% | 93.05% | -4.89 pp | 2.41× | N/A (inline) | 349.8 s | +49.7% | \$8.78 | +109.6% | +9.8% |
| 3 | `dsh-basic` | ★ Frontier (高压缩) | 98.33% | 66.25% | 94.45% | 97.77% | +0.29 pp | **3.20×** | 56646 ms | 268.5 s | +13.6% | **\$3.82** | -8.8% | +10.8% |

##### DeepSeek-V4.1-Flash (`high`)

- **All-Signal（有效题库 9 项，不含 `P0` / Floor `B05`, `B06`）**：

| 排名 | 压缩方案 | 帕累托 | 平均完成率 % | 任务池化均分 % | 任务池化保持 % | 等题库比值 % | 平均 Δ pp | 加权几何 R (×) | 平均压缩耗时 | 平均端到端 (s) | 端到端 Δ% | 总费用 (USD) | 总费用 Δ% | 总步数 Δ% |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave`** | **★ Frontier (质量领先)** | **100.00%** | **74.47%** | **109.37%** | **120.96%** | +3.91 pp | 3.15× | 18693 ms | 101.2 s | +51.8% | \$0.80 | +137.1% | +24.1% |
| 2 | `billion-context` | — | 100.00% | 71.55% | 105.08% | 112.48% | +3.39 pp | 2.05× | N/A (inline) | 129.2 s | +93.9% | \$1.18 | +251.6% | +14.8% |
| 3 | `dsh-basic` | ★ Frontier (高压缩) | 93.94% | 63.30% | 92.97% | 102.76% | -3.58 pp | **3.96×** | 12071 ms | 75.1 s | +37.7% | **\$0.32** | -5.3% | +3.7% |

- **Official-Only（排除内置合成 `P0`/`B04`，有效题库 8 项）**：

| 排名 | 压缩方案 | 帕累托 | 平均完成率 % | 任务池化均分 % | 任务池化保持 % | 等题库比值 % | 平均 Δ pp | 加权几何 R (×) | 平均压缩耗时 | 平均端到端 (s) | 端到端 Δ% | 总费用 (USD) | 总费用 Δ% | 总步数 Δ% |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | **`compaction-weave`** | **★ Frontier (质量领先)** | **100.00%** | **73.34%** | **110.00%** | **124.80%** | +4.40 pp | 3.14× | 17423 ms | 103.9 s | +51.5% | \$0.73 | +150.7% | +25.3% |
| 2 | `billion-context` | — | 100.00% | 70.28% | 105.42% | 114.77% | +3.81 pp | 2.12× | N/A (inline) | 132.4 s | +93.1% | \$1.07 | +269.0% | +15.5% |
| 3 | `dsh-basic` | ★ Frontier (高压缩) | 93.33% | 61.67% | 92.50% | 103.27% | -4.02 pp | **3.97×** | 12002 ms | 77.4 s | +38.2% | **\$0.29** | -1.5% | +3.9% |

### 3. Head-to-Head vs `dsh-basic` & Floor 救活表现

| 模型 (`high`) | 口径 | 竞品方案 | 题库 胜-平-负 | 单题 胜-平-负 | 准确率差值 | 压缩率差值 | 压缩耗时差 | 端到端耗时差 (s / %) | 缓存命中差值 | 总费用差 / 步数差 |
|---|---|---|---:|---:|---:|---:|---|---|---|---|
| **GPT-6.1 Sol** | All (11 / 47) | `compaction-weave` | **3W-7T-1L** | **7W-38T-2L** | **+3.99 pp** | -0.31× | **-9869 ms** | +13.7 s (+5.2%) | -2.19 pp | +44.3% / +9.2% |
| GPT-6.1 Sol | Official (10 / 45) | `compaction-weave` | **3W-6T-1L** | **7W-36T-2L** | **+4.17 pp** | -0.31× | **-12948 ms** | +14.0 s (+5.2%) | -2.47 pp | +41.6% / +9.8% |
| GPT-6.1 Sol | All (11 / 47) | `billion-context` | 2W-6T-3L | 3W-39T-5L | -0.51 pp | -0.95× | N/A (inline) | +93.9 s (+35.8%) | -16.12 pp | +131.1% / -0.6% |
| **DeepSeek-V4.1-Flash** | All (11 / 47) | `compaction-weave` | **5W-6T-0L** | **10W-35T-2L** | **+11.17 pp** | -0.83× | +15192 ms | **-0.8 s (-1.1%)** | **+1.38 pp** | +93.9% / +15.3% |
| DeepSeek-V4.1-Flash | Official (10 / 45) | `compaction-weave` | **5W-5T-0L** | **10W-33T-2L** | **+11.67 pp** | -0.85× | +15089 ms | **-1.5 s (-1.9%)** | **+0.99 pp** | +91.8% / +16.2% |
| DeepSeek-V4.1-Flash | All (11 / 47) | `billion-context` | 3W-7T-1L | 9W-35T-3L | +8.24 pp | -1.95× | N/A (inline) | +18.0 s (+24.0%) | -11.80 pp | +163.8% / +6.1% |

- **Floor / 无信号题库（`uncompressed === 0%`，不参与帕累托保持率均值）**：

| 模型 | 题库 | 方案 | 完成/尝试 (触发) | `0→1` 救活数 | Partial Credit % | R (×) | 压缩 ms | 费用 Δ% | 步数 Δ% |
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

### 4. 12 题库（`P0 + B01–B11`）逐题库对比简表（All-Samples `Attempted %` / `R`）

> 完整含 Triggered-Only、2×2 翻转、Baseline 保真与 KV Cache 三阶段曲线的原始明细见 [`benchmarks/v0.7.1-full-4arm/report.md`](benchmarks/v0.7.1-full-4arm/report.md)。

| 题库 | 来源 | 任务数 | GPT `base` | GPT `dsh-basic` | GPT `compaction-weave` | GPT `billion-context` | DS `base` | DS `dsh-basic` | DS `compaction-weave` | DS `billion-context` |
|---|---|---:|---|---|---|---|---|---|---|---|
| `P0` Smoke | 内置合成 | 1 | 100.00% | 100.00% (`2.78×`) | 100.00% (`2.56×`) | 100.00% (`1.94×`) | 100.00% | 100.00% (`2.71×`) | 100.00% (`2.43×`) | 100.00% (`1.16×`) |
| `B01` LongMemEval | 官方原题 | 10 | 90.00% | 90.00% (`5.16×`) | 90.00% (`3.30×`) | 90.00% (`1.79×`) | 100.00% | 70.00% (`6.21×`) | **100.00%** (`3.40×`) | 100.00% (`1.48×`) |
| `B02` ComplexIF | 官方+压力 | 8 | 81.25% | 79.69% (`3.79×`) | **90.63%** (`3.08×`) | 78.13% (`1.99×`) | 85.94% | 81.25% (`4.02×`) | **82.81%** (`3.16×`) | 78.13% (`1.95×`) |
| `B03` Compact-Bench | 官方原题 | 5 | 61.30% | 48.78% (`5.41×`) | 48.78% (`5.11×`) | **53.78%** (`2.26×`) | 42.54% | 45.04% (`6.27×`) | **47.54%** (`4.98×`) | 47.54% (`3.32×`) |
| `B04` CompactionBench | 内置合成 | 2 | 100.00% | 100.00% (`3.92×`) | 100.00% (`3.66×`) | 81.80% (`1.07×`) | 100.00% | 100.00% (`3.76×`) | 100.00% (`3.36×`) | 100.00% (`1.03×`) |
| `B05` Terminal-Bench | 官方原题 | 3 | 0.00% | 0.00% (`1.44×`) | **33.33%** (`2.09×`) | 0.00% (`5.34×`) | 0.00% | 0.00% (`1/3`⚠️ `2.08×`) | 0.00% (`3/3` `3.41×`) | 0.00% (`3/3` `3.78×`) |
| `B06` SWE Verified | 官方原题 | 2 | 50.00% | **100.00%** (`1.71×`) | 50.00% (`1.64×`) | 50.00% (`7.14×`) | 0.00% | 50.00% (`3.48×`) | **100.00%** (`1.60×`) | 50.00% (`3.96×`) |
| `B07` Multi-SWE Mini | 官方原题 | 3 | 33.33% | 33.33% (`2.02×`) | 33.33% (`1.93×`) | 33.33% (`6.65×`) | 66.67% | 66.67% (`3.08×`) | 66.67% (`1.62×`) | 66.67% (`4.25×`) |
| `B08` SWE-bench Pro | 官方原题 | 2 | 50.00% | 50.00% (`1.46×`) | 50.00% (`1.50×`) | 50.00% (`4.73×`) | 50.00% | 50.00% (`2.08×`) | 50.00% (`2.44×`) | 50.00% (`3.76×`) |
| `B09` AppWorld | 官方原题 | 3 | 100.00% | 66.67% (`2.61×`) | 66.67% (`5.38×`) | 66.67% (`1.60×`) | 33.33% | 66.67% (`4.42×`) | **66.67%** (`7.72×`) | 66.67% (`1.82×`) |
| `B10` tau2-bench | 官方原题 | 6 | 66.67% | 50.00% (`5/6`⚠️ `3.18×`) | **66.67%** (`2.73×`) | 66.67% (`1.62×`) | 66.67% | 66.67% (`2.79×`) | 66.67% (`2.47×`) | 66.67% (`1.55×`) |
| `B11` BrowseComp-Plus | 官方+压力 | 3 | 100.00% | 100.00% (`2.87×`) | 100.00% (`2.65×`) | 100.00% (`2.24×`) | 100.00% | 66.67% (`2.77×`) | **100.00%** (`2.68×`) | 100.00% (`1.74×`) |

### 5. 异常、阈值漂移与信息重试完整披露（`8` 告警 + `24` 信息提示）

- **3 条任务失败（均为 `dsh-basic`）**：DeepSeek `B05/wal-recovery-ordering` 与 `B05/session-window-debug`（`compaction still above threshold after 3 compaction attempts`）、GPT `B10/airline:1_t2`（`summarization produced no text summary content`）。
- **5 条未触发漂移（`NO_TRIGGER_DRIFT`，任务均已完成 `acc=1/1`）**：`compaction-weave` `1` 条（DeepSeek `B07/cli__cli-278`，`peakWire=24260 vs thr=18000`）；`billion-context` `4` 条（`B09` 的 `50e1ac9_1`、`383cbac_1` 与 GPT `50e1ac9_1`、`530b157_1`）。
- **24 条内部自检重试（`AUDIT_RETRY`，仅 `compaction-weave` 且全部已完成，信息提示）**：GPT-6.1 Sol `7` 条（`B01/gpt4_1d4ab0c9`、`B02/11`、`B03/yi-cid:967b474e6f-9`、`B05/session-window-debug`、`B05/bun-sourcemap-leak`、`B07/BurntSushi__ripgrep-723`、`B10/airline:2_t1`，每条 `auditReject=1`）；DeepSeek-V4.1-Flash `17` 条（含 `P0/smoke-04`、`B01` ×2、`B02` ×3、`B04` ×1、`B05` ×3、`B06` ×1、`B10` ×5，其中 `B05` 三题分别为 `5` / `13` / `8` 次审计拒绝重试，全部逐条列于 [`benchmarks/v0.7.1-full-4arm/report.md`](benchmarks/v0.7.1-full-4arm/report.md)）。

---

## 0.7.1 离线回归验收与有界双模型实测记录（2026-11-30）

在 Windows / Node.js `v24.19.0` 环境下，`0.7.1` 完成历史工具批量回查与吞吐封顶、`microcompact` 只读命令去重、重试末尾独立 KV 缓存块与无缓存（`cR=0`）自适应退回、`postCompactReinjectExcludeGlobs` 与工作区级开关 `postCompactReinjectWorkspaceOverrides`、口语改口护栏豁免、`NOTHING_TO_COMPACT` 0 调用快返、`ARCHIVE_PLANNING_BYTES`（`24 MiB`）预切分与 `32 MiB` 预检保护、`/compact` 成功回执遥测与诊断包白名单 `measurements.telemetry`、Issue #34 四项结构化审计减法与归因/入口修复、路线 A 4 项结构审计/微裁判与回合连续回查护栏、`B05` `INCOMPLETE: max-tokens` 变参重试，以及日期头回放保护与并发回查计数修正；并通过本机网关完成三组总花费严格受控的有界实测（累计 **`$2.7247` / `$3.00` 上限**）：

| 验证维度 | 范围与条件 | 结果 | 数据记录 |
| --- | --- | --- | --- |
| **静态与拓扑校验 (`npm run check`)** | `314` 个发布源文件、包清单 `0.7.1`、文档链接、敏感规则与纯叶子检查 | **93 个非客户端 ESM 模块 `0` 环 DAG 通过** | [../scripts/check.mjs](../scripts/check.mjs) |
| **全量离线单元测试 (`npm test`)** | 独立进程 + 隔离临时 `DSH_HOME` | **113 套、1,719 项用例全部通过，0 失败** | [../test/v071-efficiency-and-tools.mjs](../test/v071-efficiency-and-tools.mjs)、[../test/v071-community-and-scale.mjs](../test/v071-community-and-scale.mjs)、[../test/v071-audit-architecture.mjs](../test/v071-audit-architecture.mjs) |
| **Exp 1：M2-1 `exp3` GPT 复测（Pure-Flood + Error 对照）** | `auto/gpt-6.1-sol`（省略 `temperature`），`6` 条 Pure-Flood + `2` 条 Adversarial Error，实付 **`$0.2283`** | Pure-Flood 保真 `6/6` vs `6/6`、Adversarial `2/2`（`0` 误下盘）、`0` 破缓存、Tokens `-69.98%`、费用 `-73.51%`；**但 `p95TotalMsDeltaPct = +96.55%`（`33498ms → 65841ms`）未通过 `<= 5%` 门禁 → NO-GO，全分类维持 `32768`** | [../scripts/phase2-v070-experiments.mjs](../scripts/phase2-v070-experiments.mjs) |
| **Exp 2：M4 `sessionMemoryMode: 'jit'` vs `'off'` 双模型 A/B** | DeepSeek + GPT：`short-01`、`B10`、`B01`、`B03`、`B04`（含预算闸门控制） | 短会话 `short-01` 双模型均为 `0` 额外调用；DeepSeek `B10`/`B01`/`B03` 均命中 `exact` 预热复用且前景延迟降低 `97.4%–100%`（`B04` 重试遇上游 `RATE_LIMIT`）；**但 GPT `B03/yi-10250d80aaa2e3-6` 准确率 `-12.50 pp`（`50.0%` vs `62.5%`）、`B10` 未复用且费用 `+6.28%` → NO-GO，默认维持 `'off'`** | — |
| **Exp 3：靶向对比 `v0.7.1` vs `v0.7.0`（`B03`/`B09`/`B11`/`B04`）** | 双模型配对复测（含多轮与检索密集任务；Exp 2+3 合计 **`$2.4964`**） | DeepSeek 配对交集准确率 `+1.05 pp`（`66.68%` vs `65.63%`）、`history_read` **`5 → 0`**、且 `B04` 两题由 `v0.7.0` 双失败提升至 **`2/2` 全完成（`100%`）**；GPT 配对平均 `R` 持平微升（`3.153× → 3.164×`）、摘要输入 Token **`-44.59%`**（`260,671 → 144,444`），单题波动见 `B09/530b157_1`（`9/10` SGC 通过但任务未完成、`CompSelf=0%`）致 6 题配对均分 `67.72%` vs `85.43%` | — |

---

## 0.7.0 正式版验证与三组有界精简实测结论（2026-11-29，历史基线）

在 Windows / Node.js `v24.19.0` 环境下，`0.7.0` 完成真实流分发级计数下沉、内存态 `stage-trace` 原因码归因、`coveredSeqs` 作用域一致性失效、统一物理 `[L#]` 行坐标与 `history_read` 极简行/子串切片（含 GPT 严格 Schema 默认值兼容修复）、Tier-Test / Tier-Build 预览、`context_compact` 仅增量护栏、3 档设置预设与单 span 动态 Checkpoint 估价（`DEFAULT_DYNAMIC_CHECKPOINT_ESTIMATE = true`）：

| 验证维度 | 范围与条件 | 结果 | 数据记录 |
| --- | --- | --- | --- |
| **静态与拓扑校验 (`npm run check`)** | `295` 个发布源文件、包清单 `0.7.0`、排除评估脚本、文档链接与敏感规则 | **91 个非客户端 ESM 模块 `0` 环 DAG 通过** | [../scripts/check.mjs](../scripts/check.mjs) |
| **全量离线单元测试 (`npm test`)** | 独立进程 + 隔离临时 `DSH_HOME` | **110 套、1,672 项用例全部通过，0 失败** | [../test/phase0-v070-foundations.mjs](../test/phase0-v070-foundations.mjs)、[../test/phase1-v070-experience.mjs](../test/phase1-v070-experience.mjs)、[../test/phase2-v070-experiments.mjs](../test/phase2-v070-experiments.mjs)、[../test/v070-p0-audit-realworld.mjs](../test/v070-p0-audit-realworld.mjs)、[../test/v070-r3-prerelease-fixes.mjs](../test/v070-r3-prerelease-fixes.mjs) |
| **真实 DSH 宿主集成测试 (`npm run test:host`)** | 本机 `--host-modules` 实测双版本 DSH 运行时（`0.2.2-rc.3` 与 `0.2.3-alpha.2`） | **8 套宿主集成测试（132 项用例）在 `0.2.2-rc.3` 与 `0.2.3-alpha.2` 上均全绿通过** | [../.github/workflows/ci.yml](../.github/workflows/ci.yml) |
| **独立发布打包与源码解包验收 (`npm run pack:release`)** | `0.7.0` 归档包、`dsh-compaction-weave.tgz`、源码归档、`SHA256SUMS.txt` 与独立临时目录解包复跑 | **白名单与解包全量 `check` + `test` 均通过（0 泄漏）** | [../scripts/release.mjs](../scripts/release.mjs) |

</details>

---

## 公开复现评测框架与权威基准数据集来源（[agent-compaction-bench](https://github.com/NightFrost42/agent-compaction-bench)）

为让社区和第三方开发者独立核查并复现 Weave 在真实多轮对话、复杂指令遵循、多文件工程修复、多工具长程调用、长程记忆冲突消解与提示词注入防线上的表现，完整模型无关、子进程严格隔离的评测框架（含 `P0 + B01–B14` 适配器、`long-100k` 长程串联赛道、全量 `summary.json` / 交互式 `report.html` 生成与 SVG 图表管线）已由同一作者（`NightFrost42`）从本仓库早期 `benchmarks/` 脚手架拆出，并以 **MIT** 协议单独开源维护于 [**https://github.com/NightFrost42/agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench)（本仓库内保留的早期 `benchmarks/` 副本同样不随 `npm run pack:release` 分发，完整 7/8 臂双模型及 `long-100k` 复现以独立评测库为准）。

> **实测交付状态**：`v0.8.1` 同源双工况全谱系（极限小窗 `15` 题库 `full` 7 臂 + `100K` 大窗 `12` 题库 `long-100k` 8 臂）实盘评测均已完成并通过 `[SELF-CHECK PASS]` 一致性校验，完整结果见本文顶部与 [`benchmarks/v0.8.1-full-small-window/report.md`](benchmarks/v0.8.1-full-small-window/report.md)、[`benchmarks/v0.8.1-long-100k/report.md`](benchmarks/v0.8.1-long-100k/report.md)（历史 `0.8.0` / `0.7.1` 归档保留于对应目录；作者零特调作弊担保与公开复测承诺见本文顶部）。

### 1. 权威上游数据集清单与开源许可（`P0` + `B01–B14`）

- **内置合成校准器**：`P0` 与 `B04` 为 `agent-compaction-bench` 自包含的规则覆盖与工作区代码审计生成器。
- **`B02` 加压改造透明披露**：`B02`（`Complex-IF`）从 HuggingFace 官方原题拉取后额外叠加长审核日志填充与 4 条程序化格式校验；为方便单独核对纯官方原始题面表现，上文各总榜已单列 **`Official-Only 保持 %`**（剔除 `P0`、`B02` 与 `B04`）。
- **官方原样拉取套件**：其余全部 12 项外部基准（`B01`、`B03`、`B05–B14`）均由 `agent-compaction-bench` 在运行时从官方 HuggingFace 或 GitHub 上游原样拉取，不人工改写题面、不打包私改副本：

| 编号 | 基准名称 | 层级 / 运行环境 | 上游官方数据集来源（原样拉取） | 协议 | 评测维度与计分方式 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `P0` | **Smoke Calibration** | Tier 0（无 Docker） | 自包含协议与规则覆盖生成器（`curated: ["smoke-04"]`） | MIT | 参数覆写、括号否定防溢出与退役规则收敛（连续） |
| `B01` | **LongMemEval** | Tier 1（无 Docker） | HuggingFace: [`xiaowu0162/longmemeval-cleaned`](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned)（`longmemeval_s_cleaned.json`） | MIT | 跨长跨度对话事实记忆检索与保留（二值） |
| `B02` | **ComplexIF / Multi-IF** | Tier 1（无 Docker） | HuggingFace: [`Tongyi-CCAI/Complex-IF`](https://huggingface.co/datasets/Tongyi-CCAI/Complex-IF)（`EIFBench/data/sorted_dialogue450.json`） | Apache-2.0 | 多轮多约束嵌套指令遵循（连续） |
| `B03` | **Compact-Bench** | Tier 1（无 Docker） | HuggingFace: [`caijanfeng/compact-bench`](https://huggingface.co/datasets/caijanfeng/compact-bench)（`e2/sessions.jsonl`） | Apache-2.0 | 面向上下文压缩的保真度专项评测（连续） |
| `B04` | **CompactionBench (Workspace Multi-Stage)** | Tier 1（无 Docker） | 内置多阶段工作区代码与日志审计生成器 | MIT | 带行号代码/日志混合多代压缩容量与规则保持（连续） |
| `B05` | **Terminal-Bench** | Tier 2（Docker） | GitHub: [`harbor-framework/terminal-bench`](https://github.com/harbor-framework/terminal-bench) | Apache-2.0 | 容器内真实终端排障、WAL 修复与构建测试（二值 + 子测试 Partial Credit） |
| `B06` | **SWE-bench Verified** | Tier 2（Docker） | HuggingFace: [`princeton-nlp/SWE-bench_Verified`](https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified) | MIT | 人工核验真实开源仓库 Issue 修复（二值 + Partial Credit） |
| `B07` | **Multi-SWE-bench (Mini)** | Tier 2（Docker） | HuggingFace: [`ByteDance-Seed/Multi-SWE-bench_mini`](https://huggingface.co/datasets/ByteDance-Seed/Multi-SWE-bench_mini) | Apache-2.0 | 多语言仓库（Rust / TypeScript / Go 等）工程修复（二值 + Partial Credit） |
| `B08` | **SWE-bench Pro** | Tier 2（Docker） | HuggingFace: [`ScaleAI/SWE-bench_Pro`](https://huggingface.co/datasets/ScaleAI/SWE-bench_Pro) | Apache-2.0 | 高难度多文件长上下文软件工程修复（二值 + Partial Credit） |
| `B09` | **AppWorld** | Tier 3（Python venv） | GitHub: [`stonybrooknlp/appworld`](https://github.com/stonybrooknlp/appworld) | Apache-2.0 | 多应用有状态 API 长程工具编排（二值 + Partial Credit） |
| `B10` | **tau2-bench** | Tier 3（Python venv） | GitHub: [`sierra-research/tau2-bench`](https://github.com/sierra-research/tau2-bench) | MIT | 双控制对话策略一致性与政策拒绝红线（`kTrials = 2`，二值） |
| `B11` | **LoCoMo** | Tier 1（无 Docker） | GitHub: [`snap-research/locomo`](https://github.com/snap-research/locomo)（`data/locomo10.json`；早期 `v0.7.1` 归档中的 `B11` 对应 `BrowseComp-Plus`） | CC-BY-NC-4.0 | 超长跨会话对话记忆与对抗项辨析（二值） |
| `B12` | **Ornn8 Companion Memory** | Tier 1（无 Docker） | GitHub: [`Ornn8/chat-memory-benchmark`](https://github.com/Ornn8/chat-memory-benchmark)（公开 `natural-timegrid` 开发集） | MIT | 高后缀填充陪伴/角色记忆时间线保真（连续） |
| `B13` | **OpenAI MRCR** | Tier 1（无 Docker） | HuggingFace: [`openai/mrcr`](https://huggingface.co/datasets/openai/mrcr)（`2/4/8-needle` 确定性评测） | MIT | 多针埋点精确前缀与 `SequenceMatcher` 一致性（连续） |
| `B14` | **MemoryAgentBench** | Tier 1（无 Docker） | HuggingFace: [`ai-hyz/MemoryAgentBench`](https://huggingface.co/datasets/ai-hyz/MemoryAgentBench) | Apache-2.0 | 多轮信息冲突消解（Conflict Resolution）与准确检索（连续） |

### 2. 三档抽样透明性与 **Metrics v2** 反失真不变量

独立评测台运行器（`agent-compaction-bench/cli.mjs`、`lib/scheduler.mjs`、`lib/report.mjs`）强制把抽样参数与完整 `taskIds` 写入每份 JSON 与 Markdown 报告顶部，支持多模型并行调度与限流降温（HTTP 429 自动降速、`--job-retries` 队尾瞬态重试及文件锁保护 `billing-events.jsonl` 计费账本）：

- **三种透明抽样模式**：
  - `--sampling curated`（默认）：采用 `manifests/curated.json` 精选重上下文、多文件/长日志任务（剔除过短 5 步简单题与上游损坏镜像），并提供 `smoke` / `quick` / `full` / `long-100k` 档位；
  - `--sampling random --seed <int> --limit <N>`：对本地完整上游缓存池使用确定性 `mulberry32` 伪随机洗牌，**相同 `seed` 保证复现完全一致的社区盲测题单**；
  - `--sampling custom --tasks <id1,id2,...>`：指定任意题目子集定向复测。
- **Metrics v2 四项强制反失真不变量（`lib/metrics.mjs`，容差 `1e-6`）**：
  1. **成对交集宏保持率（`Macro %`）+ 绝对差值（`Δ pp`）**：仅在无压缩基线 `uncompressed` 与待测臂均完成（`status === 'completed'`）的交集上计算 $\text{Macro Retention \%} = \frac{\text{pairedArmAcc}}{\text{pairedBaseAcc}} \times 100$；当 `pairedBaseAcc === 0` 时输出 `null`（标注 `N/A (Floor)`）并剔除出 Pareto 有效信号均值，绝不制造虚假 `100%`；当 `0 < pairedBaseAcc < 15` 时强制标出 `[Low-Base]` 提醒改看 `Δ pp`。
  2. **双栏全尝试披露（消除幸存者偏差）**：并列报告 `Completed %`、`Attempted %`（超时 / 被容量或审计阻断 / 未完成一律按 `0` 计）与 `Attempted Retention %`，只要存在未完成题即强制标出 `⚠️`。
  3. **2×2 成对翻转 & 基线解题目保真度**：二值榜公布 `1→1 / 1→0 / 0→1 / 0→0` 与基线保真率 `keep / (keep + regress)`；连续榜公布 `↑ / = / ↓ / 0`；Docker / Agent 榜补充 `subtestsPassed / subtestsTotal` Partial Credit，并全程记录 KV Cache 命中曲线（`CompSelf%` / `R1%` / `R2-R6%`）。
  4. **三项生成前硬断言**：报告输出前校验 `pairedBaseAcc === 0 ⇒ macroRetentionPct === null`、相等时 `|macroRetentionPct - 100| < 1e-6`、超越基线时 `macroRetentionPct > 100`，违背即中止报错。

```bash
# 克隆独立 MIT 评测台并查看公开数据集上游来源、缓存状态与许可
git clone https://github.com/NightFrost42/agent-compaction-bench.git
cd agent-compaction-bench
node cli.mjs prepare --list

# 拉取轻量 Tier-1 / Tier-3 JSON 数据集（B01, B02, B03, B11–B14）
node cli.mjs prepare --benchmarks B01,B02,B03,B11,B12,B13,B14

# 按预设严格窗口档位（full / long-100k）或固定随机种子开展可复现评测 / 社区盲测
node cli.mjs run --config ./my-config.json --profile full --strict-window --sampling curated
node cli.mjs run --config ./my-config.json --profile long-100k --strict-window --sampling curated
node cli.mjs run --config ./my-config.json --benchmarks B01,B02 --sampling random --seed 2026 --limit 5

# 离线只读重算已有结果并生成中/英文报告（zh / en）
node cli.mjs report --run-dir runs/<run-id> --lang zh --out-dir ./my-report
```

---

### Phase 2 有界实验与默认态收口实测汇总（小样本成对直读，无夸大推论）

- **实验 1（单 span 动态 Checkpoint 估价 —— 已转默认 `true`）**：
  - 80 条离线轨迹：`baselineCacheSelected: 16/80` → `dynamicCacheSelected: 48/80`（救回全部 32 条 `insufficient-saving`），`extraPaidFallbackCount: 0`（`0%`），保留前缀 `+368.03%`，净计费 token **`-5.21%`**。
  - 双路由实网成对真测（`deepseek/deepseek-flash` × 6 + `auto/gpt-6.1-sol` × 6，12 对交错 A/B，`usageMissing = 0`）：控制组 `0/12` 走保前缀，实验组 `12/12` 命中动态保前缀且完整前缀 `12/12` 存活，额外回退 **`0/12 (0%)`**，准确率 **`48/48` vs `48/48`**；合并总费 **`-3.57%`**（压缩+续问 Post-Warmup **`-6.77%`**），观测 p95 TTFT **`-30.77%`**（`6425 ms → 4448 ms`），p95 总耗时 **`-8.32%`**（`16457 ms → 15088 ms`）。其中 GPT 续问缓存命中自 `0%` 升至 `56.76%`、Post-Warmup 费用 `-7.61%`；DeepSeek 在仅 2 轮短续问内因摘要输出略多使 Post-Warmup `+9.73%`（总费 `+0.85%`），多 1–2 轮续问即可摊平。
- **实验 2（Opt-In `sessionMemoryMode` —— 默认锁定 `'off'`）**：80 条离线轨迹 `jit` 仅 `turn/end`/`idle` 与 `>=85%` 高水位触发，连续工作流同步阻塞 p95 从 `1850 ms` 降至 `187 ms`（`-89.89%`），`capViolations: 0`；严格保持 Opt-In 默认 `'off'`。
- **实验 3（`persisted-output` 24576 分类降阈 —— 保守维持全分类 `32768`）**：
  - 80 条离线轨迹纯刷屏 50 例下盘，`error-or-failure`（15 例含 DSH `isError: false` 非零退出码与 `[exit code: 0]` 隐藏失败）及 `code`/`unknown`（15 例）`0` 误下盘。
  - 实网对抗对照 `4/4` 零误下盘、零破缓存；在修复 `lib/tools.js` 严格 JSON Schema 默认参数兼容性后，单跑 6 组 GPT Pure-Flood 复测达成 `6/6` 零准确率下降、零工具报错且费用 **`-64.04%`**（`$0.127309 → $0.045782`），但因 `mid-read` 等跨区回查增加 1–3 轮工具往返导致 GPT 观测 p95 总耗时由 `3,147 ms` 升至 **`14,326 ms`（`+355.23%`）**，未通过延迟不恶化 `>5%` 门槛，因此 `v0.7.0` 保守锁定全分类默认 **`32768`**。

---

## 0.6.0 历史验证与三方无失真对比基线（2026-11-28 验证；2026-11-25 实盘）

在 Windows / Node.js `v24.19.0` 环境下，`0.6.0` 通过 `289` 源文件/`91` 模块检查、`104` 套/`1,605` 项离线测试及 DSH `0.2.2-rc.1`/`0.2.2-rc.3` 各 `112` 套/`1,737` 项宿主集成测试。以下为 `2026-11-25` 实盘三方无失真评测基准记录：

为在公平、无人工限额失真的条件下评测 `0.6.0` 与 DSH 基础压缩及最新社区对标插件之间的差距，在本地 Magpie 网关上实盘对比 **3 套系统**：
1. **`weave-0.6.0`**：本仓库 `0.6.0` 默认配置（第一级归档折叠、Tier-4 预览、BM25F 归档检索、`auditCoverageScope: 'recent'`、脱敏文件重注入）。
2. **`dsh-basic`**：DSH `0.2.2-rc.3` 原生 `BasicCompactionEngine` + `ToolResultPruner`（启用原生满额 `headroomTokens: 65,536` 与 `CHAT_MAX_TOKENS=16384`，不设人为小输出限额）。
3. **`billion-context` (`0.0.1328-master.ced22b1`)**：评测当日 npm 最新 `master` 版本地代理，挂载头注入中间件在整段会话及跨模型切换中持久化附带 `x-acp-session`，开启 `ccr: true` 与自然触发 `<acp-nudge>` 自主压缩。

- **实测模型路由**：使用 **`Gemini 4 Neon`**（`group/gemini-4-neon`）、**`GPT-6.1 Sol`**（`auto/gpt-6.1-sol`，命中 Codex 专用槽位 403 时同分支锁定故障转移至 `anyrouter/gpt-6.1-sol`）与 **`DeepSeek-V4.1-Flash`**（`deepseek/deepseek-flash`，备选 `auto/deepseek-v4.1-flash-1017`）。所有系统看到完全一致的表面提示、JSON Schema 与重试配额。
- **指标口径**：**有效压缩率**以同测题未改造前的 `weave-0.6.0` 原始 `beforeInput` 为分母计算 `(rawBefore - after1Input) / rawBefore`；**本地线缆压缩率**以各系统压缩前实测输入为分母 `(observedBefore - after1Input) / observedBefore`（负值表示经前缀/标签重排后发生净膨胀）；费用同时报告网关目录 `Magpie USD` 与跨供应商对齐 `Normalized USD`。完整逐分支、逐轮次与逐代次机器可读数据见 [benchmarks/v0.6.0-live-three-way.json](benchmarks/v0.6.0-live-three-way.json)。

#### A. 单模型独立分支（3 模型 × 3 系统 × 2 负载 = 18 分支；每系统 6 支共 132 项测题）

- `w1-engineering-spec`：多轮演进工程规格与防误导陷阱（`36` 项检查：`14` 压缩后回忆 + `5` 陷阱拒答 + `3` JSONL 清单 + `14` 末轮复核）。
- `w2-repo-debug`：8 次约 23 KB 源码读取与崩溃日志排障（`8` 项检查：关键约束、`failedCommandPid: 48210` 及文件中部常量 `src/storage/sqlite-pool.js` / `busyTimeoutMs=4750` / `SQLITE_BUSY_SNAPSHOT_517`）。

| 系统 | 完成分支 | 总准确率 | `w1` 工程演进 | `w2` 重工具排障 | 均值有效 / 本地压缩率 | 均值 `w1` / `w2` 压缩耗时 | 均值摘要调用 | 合计等价费用（Magpie / Norm USD） | 核心表现与对比分析 |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| **`weave-0.6.0`** | **6 / 6** | **131 / 132 (99.24%)** | **108 / 108**（3/3） | **23 / 24 (95.83%)**（3/3） | **`76.07%` / `76.07%`**（6/6） | `48,537 ms` / **`75.67 ms`**（`w2` 均耗 `<0.15 s`） | **`0.50`**（`w2` 全 0 次） | `$1.0200` / `$0.7632` | **唯一双负载均近满分系统**；`w2` `Gemini 8/8`、`GPT 8/8`、`DeepSeek 7/8` 且全部 0 次摘要调用 |
| **`dsh-basic`** | 6 / 6 | 123 / 132 (93.18%) | **108 / 108**（3/3） | 15 / 24 (62.50%)（3/3） | `70.69%` / `70.69%`（5/6 非空；计零 `58.91%`） | `56,292 ms` / `8.67 ms` | `0.83` | **`$0.7912` / `$0.6057`** | 纯文本 `w1` 满分且 Suite A 总费最低（Magpie `-22.4%` / Norm `-20.6%` vs Weave）；`w2` 3/3 均因 `ToolResultPruner` 切片丢失文件中部常量（`15/24`） |
| **`billion-context@ced22b1`** | 6 / 6 | 114 / 132 (86.36%) | **108 / 108**（3/3） | **6 / 24 (25.00%)**（`gpt` **0/8**） | `48.45%` / **`4.24%`**（5/6 非空；计零 `40.38%` / `3.53%`） | `33,996 ms` / **`39,695 ms`** | `0.50` | **`$1.1478`** (`+12.53%`) / **`$0.9989`** (`+30.89%`) | 纯文本 `w1` 满分；重工具 `w2` 严重失忆（`Gemini 3/8`、`DeepSeek 3/8`、`GPT 0/8`），线缆压缩极低且总费最高 |

<details>
<summary>展开查看 18 分支逐模型明细（w1 / w2 准确率、压缩率、耗时、R2/R6 缓存与花费）</summary>

| 模型 | 系统 | `w1` 准确率 | `w1` 压缩（有效/本地） | `w1` 压缩/端到端 ms · 调用 · R2→R6 缓存 · Magpie USD | `w2` 准确率 | `w2` 压缩（有效/本地） | `w2` 压缩/端到端 ms · R2 缓存 · Magpie USD |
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

*(注：`gpt/dsh-basic/w1` 与 `gpt/billion-context/w1` 在 `before-warm` 阶段因未达同一计数锚点，JSON 中 `beforeInputTokens` 与压缩率字段记为 `null`。)*

</details>

#### B. 连续 5 次压缩（`C1–C5`）× 6 轮恢复（`R1–R6`）KV Cache 恢复与花费

在 `DeepSeek-V4.1-Flash` 与 `GPT-6.1 Sol` 上连续运行 5 个周期（每周期压缩后追问 6 轮，共 6 条轨迹、30 次压缩、180 轮恢复回答），测量**摘要请求自命中（`compactionSelfPct`）**、`R2` 恢复、`R6` 稳态命中、全轨迹总体缓存命中率及等价账单：

| 模型 / 系统 | 准确率 | 压缩耗时 / 端到端耗时 | 摘要自命中（`C1–C5`） | `R2` 恢复（`C1–C5`） | `R6` 稳态（`C1–C5`） | 线缆净压缩（`C1–C5`） | 全程总缓存率 | 总花费（Magpie / Norm USD） |
| :--- | :---: | ---: | :--- | :--- | :--- | :--- | ---: | ---: |
| `DeepSeek` / **`weave-0.6.0`** | **100/100** | `73,653 ms` / **`293,672 ms`** | **`95.15, 91.77, 88.42, 86.75, 86.59%`** | **`98.36%–98.89%`** | `96.41%–98.05%` | `69.30, 61.97, 56.03, 55.46, 56.03%` | **`72.11%`** | **`$0.0410` / `$0.0410`** |
| `DeepSeek` / `dsh-basic` | 100/100 | `70,201 ms` / `405,394 ms` | `0, 0, 0, 0, 0%` | `97.97%–98.58%` | `95.87%–98.12%` | `71.04, 71.40, 65.37, 65.91, 57.87%` | `52.15%` | `$0.0584` / `$0.0584`（贵 **42.6%**） |
| `DeepSeek` / `billion-context@ced22b1` | 100/100 | `252,862 ms`（慢 **3.43×**）/ `549,326 ms` | — | `57.35%–98.19%` | `94.49%–98.22%` | **`-34.95%`**, `39.76, 11.86, 37.62, 38.31%` | `66.69%` | **`$0.0879`** / `$0.0879`（**2.15×**） |
| `GPT-6.1 Sol` / **`weave-0.6.0`** | **100/100** | `204,608 ms` / `635,044 ms` | **`0, 45.76, 57.66, 58.22, 58.96%`** | **`98.76%–99.09%`** | **`98.35%–98.66%`** | `68.25, 62.04, 53.73, 53.02, 53.30%` | **`64.48%`** | **`$0.7789` / `$0.3895`** |
| `GPT-6.1 Sol` / `dsh-basic` | 100/100 | `194,252 ms` / `596,156 ms` | `0, 39.28, 48.44, 49.98, 50.26%` | `98.61%–98.94%` | `97.99%–98.46%` | `69.86, 70.47, 64.96, 65.09, 64.96%` | `57.45%` | `$0.8315` / `$0.4158` |
| `GPT-6.1 Sol` / `billion-context@ced22b1` | 100/100 | `260,591 ms` / **`926,991 ms`** | — | `20.97%–25.92%` | `97.16%–98.18%` | **`-38.42, -7.15, -7.89, -7.91, -8.67%`** | `49.27%` | **`$1.1885` / `$0.5943`**（**1.53×**） |

#### C. 连续 4 代、15 次跨模型切换（`Gemini 4 Neon → DeepSeek → GPT-6.1 Sol → DeepSeek`，共 186 项检查）

| 系统 | 完成压缩 | 准确率 | 第 1–4 代线缆净压缩 | 压缩耗时 / 端到端总耗时 | 总 HTTP 请求（压缩次数） | 总花费（Magpie / Norm USD） |
| :--- | :---: | :---: | :--- | ---: | ---: | ---: |
| **`weave-0.6.0`** | **4 / 4** | **186 / 186 (100%)** | `67.72% / 59.98% / 57.62% / 56.15%` | `118,631 ms` / **`275,620 ms`** | `32`（`6` 次摘要请求：4 成功 + 2 次重试） | **`$0.6042` / `$0.4906`** |
| `dsh-basic` | 4 / 4 | 186 / 186 (100%) | `68.34% / 71.59% / 71.19% / 65.03%` | `111,682 ms` / `476,540 ms`（慢 `1.73×`） | `30`（`4` 次摘要） | `$0.6482` / `$0.5116`（无第 6 节原话与归档） |
| `billion-context@ced22b1` | 4 / 4 | 186 / 186 (100%) | **`-30.97%`**, `25.34%`, **`-8.07%`**, `34.81%` | `185,885 ms` / `415,957 ms`（慢 `1.51×`） | `42`（**`15`** 次压缩调用） | **`$0.8623` / `$0.7139`**（贵 **42.7% / 45.5%**) |

*(原始基准 JSON [`docs/benchmarks/v0.6.0-live-three-way.json`](benchmarks/v0.6.0-live-three-way.json) 保持 `2026-11-25` 实盘采录（`candidateCommit: 01f6502`）原样未改。)*

---

## 历史版本测试归档（`0.3.2` 及早期记录）

<details>
<summary>展开查看 0.3.2 及更早版本的多宿主兼容性矩阵与历史实验索引</summary>

- **早期四模型 × 四系统对比基线（2026-11-19）**：[`benchmarks/v0.3.2-live-four-way.json`](benchmarks/v0.3.2-live-four-way.json)、[`benchmarks/v0.3.2-tests.json`](benchmarks/v0.3.2-tests.json)
- **多版本 DSH 宿主兼容性回归（`0.3.2-rc.3` Windows / Linux × `0.2.2-rc.1` / `rc.2` / `rc.3`）**：[`benchmarks/rc3-host-compatibility.json`](benchmarks/rc3-host-compatibility.json)
- **更早版本基线与策略对比归档**：[`benchmarks/rc4-tests.json`](benchmarks/rc4-tests.json)、[`benchmarks/rc2-linux-tests.json`](benchmarks/rc2-linux-tests.json)、[`benchmarks/rc2-live-and-cost.json`](benchmarks/rc2-live-and-cost.json)、[`benchmarks/published-0.3.2-rc.1-tests.json`](benchmarks/published-0.3.2-rc.1-tests.json)、[`benchmarks/review35-compression.json`](benchmarks/review35-compression.json)、[`test-results.json`](test-results.json)

</details>

---

## 本地复现与代码导航

在项目根目录可执行以下命令运行离线回归、静态校验与宿主集成测试：

```bash
npm test
npm run check
node scripts/test.mjs --host-modules /path/to/dsh/node_modules
```

与压缩流水线、缓存策略、审计、脱敏和诊断对应的核心模块如下：

- 压缩主流水线、统一检查点编译与结果状态汇总：[../lib/engine.js](../lib/engine.js)、[../lib/checkpoint-compile.js](../lib/checkpoint-compile.js)、[../lib/engine/span-commit.js](../lib/engine/span-commit.js)
- 路由锁窗、缓存健康度、前缀保留策略与选区计算：[../lib/window.js](../lib/window.js)、[../lib/cache-health.js](../lib/cache-health.js)、[../lib/cache-policy.js](../lib/cache-policy.js)、[../lib/region.js](../lib/region.js)、[../lib/date-grounding.js](../lib/date-grounding.js)
- 确定性机器级要求/极性/来源审计、否定范围与进度事实核对：[../lib/audit.js](../lib/audit.js)、[../lib/audit/compaction.js](../lib/audit/compaction.js)、[../lib/constraint-scope.js](../lib/constraint-scope.js)、[../lib/progress-facts.js](../lib/progress-facts.js)
- 确定性要求行重建、$O(1)$ 用户要求生命周期与瞬时 Pin 兜底：[../lib/reconstruct.js](../lib/reconstruct.js)、[../lib/memory-policy.js](../lib/memory-policy.js)、[../lib/audit-fallback.js](../lib/audit-fallback.js)
- 线性凭据脱敏、工作区文件重注入与 Tier-4 工具预览：[../lib/redact.js](../lib/redact.js)、[../lib/file-reinject.js](../lib/file-reinject.js)、[../lib/tool-preview.js](../lib/tool-preview.js)
- 后台分页接续、调用预算、进度账本与阶段归因追踪：[../lib/continuation.js](../lib/continuation.js)、[../lib/continuation-budget.js](../lib/continuation-budget.js)、[../lib/continuation-progress.js](../lib/continuation-progress.js)、[../lib/stage-trace.js](../lib/stage-trace.js)
- 本地 `zstd` 归档、BM25F 批查、附件存储、工具执行与事务提交：[../lib/history.js](../lib/history.js)、[../lib/history-search.js](../lib/history-search.js)、[../lib/attachments.js](../lib/attachments.js)、[../lib/tools.js](../lib/tools.js)、[../lib/transaction.js](../lib/transaction.js)
- 失败诊断元数据白名单与审计拒绝样本记录：[../lib/failure-diagnostics.js](../lib/failure-diagnostics.js)、[../lib/audit-reject.js](../lib/audit-reject.js)
