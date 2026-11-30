[简体中文](testing.md) · [English](en/testing.md)

# DSH Compaction Weave 测试记录（0.7.0）

## 0.7.0 正式版验证与三组有界精简实测结论（2026-11-29）

在 Windows / Node.js `v24.19.0` 环境下，`0.7.0` 完成真实流分发级计数下沉、内存态 `stage-trace` 原因码归因、`coveredSeqs` 作用域一致性失效、统一物理 `[L#]` 行坐标与 `history_read` 极简行/子串切片（含 GPT 严格 Schema 默认值兼容修复）、Tier-Test / Tier-Build 预览、`context_compact` 仅增量护栏、3 档设置预设与单 span 动态 Checkpoint 估价（`DEFAULT_DYNAMIC_CHECKPOINT_ESTIMATE = true`）：

| 验证维度 | 范围与条件 | 结果 | 数据记录 |
| --- | --- | --- | --- |
| **静态与拓扑校验 (`npm run check`)** | `295` 个发布源文件、包清单 `0.7.0`、排除评估脚本、文档链接与敏感规则 | **91 个非客户端 ESM 模块 `0` 环 DAG 通过** | [../scripts/check.mjs](../scripts/check.mjs) |
| **全量离线单元测试 (`npm test`)** | 独立进程 + 隔离临时 `DSH_HOME` | **110 套、1,672 项用例全部通过，0 失败** | [../test/phase0-v070-foundations.mjs](../test/phase0-v070-foundations.mjs)、[../test/phase1-v070-experience.mjs](../test/phase1-v070-experience.mjs)、[../test/phase2-v070-experiments.mjs](../test/phase2-v070-experiments.mjs)、[../test/v070-p0-audit-realworld.mjs](../test/v070-p0-audit-realworld.mjs)、[../test/v070-r3-prerelease-fixes.mjs](../test/v070-r3-prerelease-fixes.mjs) |
| **真实 DSH 宿主集成测试 (`npm run test:host`)** | 本机 `--host-modules` 实测双版本 DSH 运行时（`0.2.2-rc.3` 与 `0.2.3-alpha.2`） | **8 套宿主集成测试（132 项用例）在 `0.2.2-rc.3` 与 `0.2.3-alpha.2` 上均全绿通过** | [../.github/workflows/ci.yml](../.github/workflows/ci.yml) |
| **独立发布打包与源码解包验收 (`npm run pack:release`)** | `dist/dsh-compaction-weave-0.7.0.tgz`、`dsh-compaction-weave.tgz`、源码归档、`SHA256SUMS.txt` 与独立临时目录解包复跑 | **白名单与解包全量 `check` + `test` 均通过（0 泄漏）** | [../scripts/release.mjs](../scripts/release.mjs) |

---

## `v0.7.0` 公开复现评测框架与权威基准数据集来源（`benchmarks/`）

为让社区和第三方开发者独立复核 `v0.7.0` 在真实多轮对话、复杂指令遵循、多文件工程修复、多工具长程调用及提示词注入防线上的表现，仓库内新增模型无关的公开复现评测框架（位于仓库 `benchmarks/` 目录；源码发布包按 `scripts/files.mjs` 白名单保持精简，不随 npm tarball 分发）。

> **实测状态说明**：基于该公开评测框架的 `v0.7.0` 全谱系多模型实盘评测当前**正在执行中**；待完整实测结束后，将把原始采样汇总与 **Metrics v2** 报告增量补充至本文档，绝不在运行完成前预设或虚构实测数据。

### 1. 权威上游数据集清单与开源许可（`P0` + `B01–B11`）

除 `P0` 与 `B04` 使用随仓库公开源码生成的自包含校准器外，其余全部 10 项外部基准均直接由 `node benchmarks/cli.mjs prepare` 在运行时从官方 HuggingFace 或 GitHub 上游原样拉取至 gitignore 忽略目录 `benchmarks/.cache/`，不人工改写题面、不打包私改副本。题集索引与精选/随机抽样配置固定定义于 `benchmarks/manifests/curated.json`：

| 编号 | 基准名称 | 层级 / 运行环境 | 上游官方数据集来源（原样拉取） | 协议 | 评测维度与计分方式 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `P0` | **Smoke Calibration** | Tier 0（无 Docker） | 仓库自包含协议与规则覆盖生成器（`curated: ["smoke-04"]`） | MIT | 参数覆写、括号否定防溢出与退役规则收敛（连续） |
| `B01` | **LongMemEval** | Tier 1（无 Docker） | HuggingFace: [`xiaowu0162/longmemeval-cleaned`](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned)（`longmemeval_s_cleaned.json`） | MIT | 跨长跨度对话事实记忆检索与保留（二值） |
| `B02` | **ComplexIF / Multi-IF** | Tier 1（无 Docker） | HuggingFace: [`Tongyi-CCAI/Complex-IF`](https://huggingface.co/datasets/Tongyi-CCAI/Complex-IF)（`EIFBench/data/sorted_dialogue450.json`） | Apache-2.0 | 多轮多约束嵌套指令遵循（连续） |
| `B03` | **Compact-Bench** | Tier 1（无 Docker） | HuggingFace: [`caijanfeng/compact-bench`](https://huggingface.co/datasets/caijanfeng/compact-bench)（`e2/sessions.jsonl`） | Apache-2.0 | 面向上下文压缩的保真度专项评测（连续） |
| `B04` | **CompactionBench (Workspace Multi-Stage)** | Tier 1（无 Docker） | 仓库内置多阶段工作区代码与日志审计生成器 | MIT | 带行号代码/日志混合多代压缩容量与规则保持（连续） |
| `B05` | **Terminal-Bench** | Tier 2（Docker） | GitHub: [`harbor-framework/terminal-bench`](https://github.com/harbor-framework/terminal-bench) | Apache-2.0 | 容器内真实终端排障、WAL 修复与构建测试（二值 + 子测试 Partial Credit） |
| `B06` | **SWE-bench Verified** | Tier 2（Docker） | HuggingFace: [`princeton-nlp/SWE-bench_Verified`](https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified) | MIT | 人工核验真实开源仓库 Issue 修复（二值 + Partial Credit） |
| `B07` | **Multi-SWE-bench (Mini)** | Tier 2（Docker） | HuggingFace: [`ByteDance-Seed/Multi-SWE-bench_mini`](https://huggingface.co/datasets/ByteDance-Seed/Multi-SWE-bench_mini) | Apache-2.0 | 多语言仓库（Rust / TypeScript / Go 等）工程修复（二值 + Partial Credit） |
| `B08` | **SWE-bench Pro** | Tier 2（Docker） | HuggingFace: [`ScaleAI/SWE-bench_Pro`](https://huggingface.co/datasets/ScaleAI/SWE-bench_Pro) | Apache-2.0 | 高难度多文件长上下文软件工程修复（二值 + Partial Credit） |
| `B09` | **AppWorld** | Tier 3（Python venv） | GitHub: [`stonybrooknlp/appworld`](https://github.com/stonybrooknlp/appworld) | Apache-2.0 | 多应用有状态 API 长程工具编排（二值 + Partial Credit） |
| `B10` | **tau2-bench** | Tier 3（Python venv） | GitHub: [`sierra-research/tau2-bench`](https://github.com/sierra-research/tau2-bench) | MIT | 双控制对话策略一致性与政策拒绝红线（`kTrials = 2`，二值） |
| `B11` | **BrowseComp-Plus** | Tier 3（无 Docker） | HuggingFace: [`Tevatron/browsecomp-plus`](https://huggingface.co/datasets/Tevatron/browsecomp-plus) | MIT | 长上下文网页检索与非可信正文提示词注入隔离（二值） |

### 2. 三档抽样透明性与 **Metrics v2** 反失真不变量

评测运行器（`benchmarks/cli.mjs` / `benchmarks/lib/scheduler.mjs` / `benchmarks/lib/report.mjs`）强制把抽样参数与完整 `taskIds` 写入每份 JSON 与 Markdown 报告顶部，支持双模型错峰并发（`concurrency=2` 时双路独立限流、HTTP 429 自动降速及文件锁保护 `billing-events.jsonl` 计费账本）：

- **三种透明抽样模式**：
  - `--sampling curated`（默认）：采用 `benchmarks/manifests/curated.json` 精选重上下文、多文件/长日志任务（剔除过短 5 步简单题与上游损坏镜像），并提供 `smoke` / `quick` / `full` 三档 profile；
  - `--sampling random --seed <int> --limit <N>`：对本地完整上游缓存池使用确定性 `mulberry32` 伪随机洗牌，**相同 `seed` 保证复现完全一致的社区盲测题单**；
  - `--sampling custom --tasks <id1,id2,...>`：指定任意题目子集定向复测。
- **Metrics v2 四项强制反失真不变量（`benchmarks/lib/metrics.mjs`，容差 `1e-6`）**：
  1. **成对交集宏保持率（`Macro %`）+ 绝对差值（`Δ pp`）**：仅在无压缩基线 `uncompressed` 与待测臂均完成（`status === 'completed'`）的交集上计算 $\text{Macro Retention \%} = \frac{\text{pairedArmAcc}}{\text{pairedBaseAcc}} \times 100$；当 `pairedBaseAcc === 0` 时输出 `null`（标注 `N/A (Floor)`）并剔除出 Pareto 有效信号均值，绝不制造虚假 `100%`；当 `0 < pairedBaseAcc < 15` 时强制标出 `[Low-Base]` 提醒改看 `Δ pp`。
  2. **双栏全尝试披露（消除幸存者偏差）**：并列报告 `Completed %`、`Attempted %`（超时 / 被容量或审计阻断 / 未完成一律按 `0` 计）与 `Attempted Retention %`，只要存在未完成题即强制标出 `⚠️`。
  3. **2×2 成对翻转 & 基线解题目保真度**：二值榜公布 `1→1 / 1→0 / 0→1 / 0→0` 与基线保真率 `keep / (keep + regress)`；连续榜公布 `↑ / = / ↓ / 0`；Docker / Agent 榜补充 `subtestsPassed / subtestsTotal` Partial Credit，并全程记录 KV Cache 命中曲线（`CompSelf%` / `R1%` / `R2-R6%`）。
  4. **三项生成前硬断言**：报告输出前校验 `pairedBaseAcc === 0 ⇒ macroRetentionPct === null`、相等时 `|macroRetentionPct - 100| < 1e-6`、超越基线时 `macroRetentionPct > 100`，违背即中止报错。

```bash
# 查看公开数据集上游来源、本地缓存状态与许可
node benchmarks/cli.mjs prepare --list

# 拉取轻量 Tier-1 / Tier-3 JSON 数据集（B01, B02, B03, B11）
node benchmarks/cli.mjs prepare --benchmarks B01,B02,B03,B11

# 按预设精选或固定随机种子开展可复现评测 / 社区盲测
node benchmarks/cli.mjs run --config benchmarks/my-config.json --profile quick --sampling curated
node benchmarks/cli.mjs run --config benchmarks/my-config.json --benchmarks B01,B02 --sampling random --seed 2026 --limit 5

# 离线只读重算已有原始结果与计费账本
node benchmarks/cli.mjs report --results-dir path/to/results --ledger path/to/billing-ledger.json --out-dir benchmarks/runs/my-report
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

- 压缩主流水线与结果状态汇总：[../lib/engine.js](../lib/engine.js)、[../lib/engine/span-commit.js](../lib/engine/span-commit.js)
- 缓存前缀保留策略、选区计算与日期锚定：[../lib/cache-policy.js](../lib/cache-policy.js)、[../lib/region.js](../lib/region.js)、[../lib/date-grounding.js](../lib/date-grounding.js)
- 6 层无环要求/极性/来源审计、否定范围与进度事实核对：[../lib/audit.js](../lib/audit.js)、[../lib/audit/compaction.js](../lib/audit/compaction.js)、[../lib/constraint-scope.js](../lib/constraint-scope.js)、[../lib/progress-facts.js](../lib/progress-facts.js)
- 确定性要求行重建、用户要求生命周期与受控兜底：[../lib/reconstruct.js](../lib/reconstruct.js)、[../lib/memory-policy.js](../lib/memory-policy.js)、[../lib/audit-fallback.js](../lib/audit-fallback.js)
- 线性凭据脱敏、工作区文件重注入与 Tier-4 工具预览：[../lib/redact.js](../lib/redact.js)、[../lib/file-reinject.js](../lib/file-reinject.js)、[../lib/tool-preview.js](../lib/tool-preview.js)
- 后台分页接续、调用预算、进度账本与阶段归因追踪：[../lib/continuation.js](../lib/continuation.js)、[../lib/continuation-budget.js](../lib/continuation-budget.js)、[../lib/continuation-progress.js](../lib/continuation-progress.js)、[../lib/stage-trace.js](../lib/stage-trace.js)
- 本地 `zstd` 归档、BM25F 检索、附件存储、工具执行与事务提交：[../lib/history.js](../lib/history.js)、[../lib/history-search.js](../lib/history-search.js)、[../lib/attachments.js](../lib/attachments.js)、[../lib/tools.js](../lib/tools.js)、[../lib/transaction.js](../lib/transaction.js)
- 失败诊断元数据白名单与审计拒绝样本记录：[../lib/failure-diagnostics.js](../lib/failure-diagnostics.js)、[../lib/audit-reject.js](../lib/audit-reject.js)
