<div align="center">

# DSH Compaction Weave

**压缩上下文，保留要求，延续工作。**

面向 DeepSeek Harness 的上下文压缩插件，让长对话带着明确的目标、有效约束和下一步继续推进。

[简体中文](README.md) · [English](README.en.md)

[![Release](https://img.shields.io/github/v/release/NightFrost42/dsh-compaction-weave?style=flat-square&color=5865F2)](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest)
[![npm](https://img.shields.io/npm/v/dsh-compaction-weave/latest?style=flat-square&color=CB3837&logo=npm&logoColor=white)](https://www.npmjs.com/package/dsh-compaction-weave)
[![CI](https://img.shields.io/github/actions/workflow/status/NightFrost42/dsh-compaction-weave/ci.yml?style=flat-square)](https://github.com/NightFrost42/dsh-compaction-weave/actions/workflows/ci.yml)
[![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.2.2--rc.1%20%3C1.0.0--0-4D6BFE?style=flat-square)](docs/configuration.md)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A524.9-339933?style=flat-square&logo=node.js&logoColor=white)](docs/development.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-22A06B?style=flat-square)](LICENSE)
[![Languages](https://img.shields.io/badge/docs-%E4%B8%AD%E6%96%87%20%7C%20English-0F766E?style=flat-square)](README.en.md)

增量压缩 · 要求保留 · 历史回查 · 审计校验 · 故障诊断

[安装与升级](#安装与升级) · [快速上手](#快速上手) · [压缩原理](docs/principles.md) · [基本设置](#基本设置) · [测试与验证](#测试与验证) · [诊断与反馈](#诊断与反馈) · [更新日志](CHANGELOG.md)

<br/>

<img src="docs/benchmarks/v0.8.1-full-small-window/charts/hero-benchmark-zh.svg" alt="v0.8.1 双工况开放基准总览（极限小窗 full + 100K 大窗 long-100k）" width="920"/>

<p><sub><a href="#测试与验证">查看双工况主榜</a> · <a href="docs/benchmarks/v0.8.1-full-small-window/report.md">极限小窗报告</a> · <a href="docs/benchmarks/v0.8.1-long-100k/report.md">100K 大窗报告</a> · <a href="https://github.com/NightFrost42/agent-compaction-bench">agent-compaction-bench</a></sub></p>

</div>

> **评测库来源与零特调作弊担保（作者担保 · 欢迎来测）**：下文全部基准基于同作者 [`NightFrost42`](https://github.com/NightFrost42) 独立开源维护的 MIT 评测台 [**`https://github.com/NightFrost42/agent-compaction-bench`**](https://github.com/NightFrost42/agent-compaction-bench)（运行时原样拉取 13 项 HuggingFace / GitHub 官方公开数据集 + 2 项内置校准器）。本人以双仓库**全部开源代码与完整 Git 提交历史担保**：插件运行时、提示词、审计规则与检索逻辑中**无任何针对基准集或题目的特调、过拟合旁路或作弊行为**，全程开箱默认配置、同子进程隔离且 `--strict-window` 对齐运行、失败一律按 `0` 分计入。**热烈欢迎代码审计、随机种子盲测（`--sampling random --seed <any>`）与第三方实盘复测**，如有任何质疑或异常请随时提 [Issue](https://github.com/NightFrost42/dsh-compaction-weave/issues/new/choose)。

## 用途与能力

长对话会逐步积累工具输出、日志、旧方案和重复讨论。在 `v0.8.1` 默认配置下，DSH Compaction Weave 采用**滞回分层整理策略**——先以滞回 Stage-1 零开销折叠旧的大体积工具输出、只读命令与无签名推理轨迹（并在高阈值工况下保护当前未闭合轮次唯一/最新未读回查结果），在 ≥90% 高水位间隙自动启用默认 **`jit` 步末预热**；不够时通过 `checkpoint-compile` 生成**紧凑 v2 四节检查点**（`## 4` 由引擎确定性填入近期用户原话，同时双向兼容存量 v1 九节；支持同模型大思考自愈与条件性工具隔离），配合 **A1 确定性审计红线与瞬时 Pin 兜底**守住有效约束，并把被替换的原始消息与附件完整写入本地 `zstd` 归档，支持 BM25F 批量 `queries[]` 与精确分层的 `chronological` 时间序精准回查：

- **双工况强悍表现与缓存友好**：极限小窗 `full`（7 臂 / `15` 题库）双模型双夺 **#1 ★ Frontier (质量领先)**——GPT **`100.00%` 零失败**、池化均分 `86.63%` / 保持率 **`101.71%`** / 总费 `$13.84`（vs `dsh-basic` `ΔAcc +34.64 pp`、成本 **`-20.8%`**），DeepSeek **`99.52%`**、池化均分 `78.12%` / 保持率 **`97.29%`** / 端到端 **`-36.0%`**；**100K 大窗 `long-100k`（8 臂 / `70` 串联长链）双模型 `100.00%`（70/70）零失败获 `★ Frontier (均衡)`**——GPT `81.43% / 92.79% Ret / R=5.12× / $29.98`（**-3.4% vs 裸跑**，E2E **`-21.1%`**），DeepSeek `78.43% / 98.76% Ret / R=5.23×`（E2E **`-49.0%`**）。
- **紧凑 v2 四节编译、A1 确定性审计与来源隔离**：彻底移除 `audit-verifier.js` 额外 LLM 二审与臃肿散文正则，收敛为高信噪比机器级红线（布尔开关、`--flag`、精确标量/单位、硬极性与 `[seq N]` 溯源）；依据宿主通道与 XML 标签隔离外部参考，在重读近期工作区文件前自动剔除敏感路径并脱敏凭据；超长历史支持基于设置页可视化配置的 `windowFallback` / `windowProviderMap`（含 `provider/*` 与 `missing-window` 可观测）锁窗及 `160k` 波次封顶。
- **单文件 HMR 入口、中断续传与无损精准回查**：以自包含单文件 `bundle-index.mjs` / `bundle-engine.mjs` 及 `globalThis` 共享状态彻底解决原地热更新冲突；手动 `/compact` 统一留尾并新增 `/compact --all`；超长跨度支持断点持久化续传，并通过 `history_list`、`history_search(queries[], order: 'chronological')` 与 `history_read` 按需精准取回归档原文。

## 压缩是怎样工作的

当上下文接近阈值、闲置超时或收到 `/compact` 时，插件先按路由锁窗（`provider/model > 适配器声明 > provider/* > windowFallback`）与双视图计量评估容量，随后尝试滞回 Stage-1 零 LLM 减重；若仍需摘要，再复用 `jit` 预热候选或按合法边界选出工具配对完整区间编译 v2 四节检查点并填入 `## 4` 近期原话（默认 `4` 条 / `960` token）。通过 A1 确定性审计与双体积缩小门禁后，先写盘 `zstd` WAL 归档，再原子提交历史替换。完整原理与边界见 [压缩原理与示意图](docs/principles.md)。

<p align="center">
  <img src="docs/benchmarks/v0.8.1-full-small-window/charts/pipeline-overview-zh.svg" alt="Weave v0.8.1 分层压缩、确定性审计与时间序精准回查架构全景" width="920"/>
</p>

## 安装与升级

> [!IMPORTANT]
> **单一压缩方案、自动退让与混用不受理说明**
> - **单一压缩方案原则**：本插件仅设计用于独立接管 `@deepseek-ai/dsh-compaction-basic`，**严禁**与任何其他上下文压缩插件或本地压缩代理（如 `billion-context`、开启压缩接管的 `dsh-world` 或其他第三方压缩引擎/代理）同时启用或混用；共存隔离细节见 [配置指南](docs/configuration.md) 与 [故障排查](docs/troubleshooting.md)。
> - **自带压缩引擎预设自动退让**：对于自带独立压缩引擎（不含 `@deepseek-ai/dsh-compaction-basic`）的第三方 Agent 预设，Weave 会自动跳过接管（引擎与 `/compact` 命令均原样保留，相当于在该预设下自动关闭 Weave），不提供跨引擎混跑支持。
> - **混用 Issue 不予受理**：停用同类插件或还原供应商 `baseUrl` 后请务必**彻底重启 DSH** 以释放内存钩子与代理端口；因同时启用多个压缩插件、未彻底重启或在自带压缩引擎的第三方预设下混用导致的任何异常、命令失效或上下文异常，本项目一律不予受理。
> - 切换回 Weave 单一引擎并彻底重启 DSH 后，可使用 `/compact migrate` 先备份原始会话再安全转换旧记录。

支持 **DeepSeek Harness `>=0.2.2-rc.1 <1.0.0-0`**（已通过多版本真实宿主兼容与桌面端 RPC 校验，需要 **Node.js 24.9+**）。正式版已发布至 **[npm（`latest`）](https://www.npmjs.com/package/dsh-compaction-weave)** 与 [GitHub Releases](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest)：优先推荐通过 npm 安装 `dsh-compaction-weave`，也可手动使用无版本号 `dsh-compaction-weave.tgz` 或 `dsh-compaction-weave-0.8.2.tgz`。

> **升级提示（从 `0.7.0 / 0.7.1` 升级）**：若插件管理器原地更新失败，请先禁用并卸载旧版 Weave → 彻底重启 DSH → 再重新安装 `0.8.2`。自 `0.7.2` 起插件已切换为单文件自包含运行时入口（`bundle-index.mjs` / `bundle-engine.mjs`），从根本上避免后续原地 HMR 升级时的子模块缓存冲突。

### 桌面端

- **通过 npm / 插件市场安装（推荐，可自动获取更新）**：在 `dsh-market` 搜索或点击安装 `dsh-compaction-weave`（或使用 **插件 → 添加插件** 安装显式锁定版本 `dsh-compaction-weave@0.8.2`）。
- **通过离线 `.tgz` 手动安装 / 升级**：
  1. 从 [Releases 页面](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest) 下载 `dsh-compaction-weave.tgz` 或 `dsh-compaction-weave-0.8.2.tgz`。
  2. 升级安装时，先在 **插件** 页面卸载旧版 Weave，保留独立存储目录中的历史归档与设置；首次安装可跳过此步。
  3. 打开 **插件 → 添加插件**，填入安装包绝对路径（如 `C:/Downloads/dsh-compaction-weave-0.8.2.tgz`），完成安装并启用。
  4. **重启 DSH**，在插件详情页确认版本号已更新为 `0.8.2`。

> **重要版本锁定提示（避免被 DSH 内置 `minimumReleaseAge=1440` 静默降级）**：DSH 内置的 `pnpm` 依赖管理默认启用了 24 小时新版本冷静期（`minimumReleaseAge=1440`）。在新版发布后 24 小时内直接执行不带版本号的安装/更新命令，可能被静默解析为旧版（例如回退安装到 `0.8.1`）。**强烈建议显式锁定版本安装**（桌面端填 `dsh-compaction-weave@0.8.2`），并在安装/重启后到插件详情页核对实际生效版本号。

### 命令行

停止目标 profile 后执行安装或覆盖升级。建议显式指定 `@0.8.2` 从 npm 安装（免受 24 小时 `minimumReleaseAge` 冷静期静默降级影响，且免 `allowBuilds`）：

```bash
dsh plugin --profile web add dsh-compaction-weave@0.8.2
```

如需离线安装或手动指定版本 `.tgz` 包，也可改用本地文件路径：

```bash
dsh plugin --profile web add /absolute/path/dsh-compaction-weave-0.8.2.tgz
```

请将 `web` 替换为实际使用的命令行 profile 名称，完成后重新启动该 profile。桌面端用户请参考上方的插件管理页流程。

## 快速上手

插件启用后即可正常对话。默认情况下，Weave 跟随当前会话模型生成摘要，并在上下文接近阈值时自动规划压缩（自动模式以释放至少 **20%** 输入空间为规划目标）。

- **手动触发**：在对话框输入 `/compact`（默认按留尾策略增量压缩）、`/compact --all`（清空可压表面历史全量压缩）或 `/compact <focus>` 传入单次聚焦指令；也可使用 `/compact resume`、`/compact cancel`、`/compact discard` 与 `/compact reset` 控制续压、暂停与重置熔断计数器。
- **实时进度与中断续压**：压缩或迁移期间，对话输入框上方会显示与输入框等宽的实时进度卡片（含总进度、当前分块与并发度），支持随时点击 **`[暂停]`**；主动暂停或意外崩溃重启后均自动保留断点，打开会话可见 **`[继续压缩]`** / **`[继续转换]`** 与 **`[放弃]`**，继续发送新消息也会自动从断点接续压缩（不重复已提交分块；若期间调整了压缩策略，自动续压会主动暂停等待确认 `CONTINUATION_PENDING_POLICY_CHANGED`，防止静默重跑已付费页面）。
- **`billion-context` 兼容迁移与完整备份还原**：仅在检测到会话存在 `billion-context` 折叠块时，卡片出现「兼容转换为 Weave」入口；转换前自动拍下不可变 SHA-256 完整会话基线备份并支持多波次滚雪球迁移，后续可随时在卡片内按本地时间选择快照还原。
- **阶段收尾申请**：可让模型在完成阶段任务后调用 `context_compact` 提交申请。工具返回 `queued` 表示已进入队列，插件会在当前工具批次结束后的安全步骤检查上下文增长与可压缩区间，满足条件时执行压缩并返回 `compacted`、`partial` 或 `failed`，不满足条件或插件已停止时返回 `skipped`、`blocked` 等最终回执；查看后续回执即可确认结果。
- **回查原文**：需要核对早期报错、路径或代码细节时，可提醒或直接向模型提问，模型可按需调用以下工具检索本地归档：

| 工具 | 作用 |
| --- | --- |
| `context_compact` | 在阶段任务边界排队申请仅限增量的安全上下文压缩（无合法增量区时不重写前缀检查点） |
| `history_list` | 查看已归档的历史消息区间 |
| `history_search` | 对已归档事件正文与附件索引做纯 JS BM25F 搜索，支持 `queries[]` 批查、`order: 'chronological'` 时间升序精确分层检索、`totalMatches` 统计、命中行号与短条目内联 |
| `history_read` | 按统一物理 `[L#]` 行号 / 字面子串切片或分页读取原始消息与附件内容 |

## 基本设置

在 **设置 → 上下文压缩（Weave）**（或插件详情页）顶部提供 3 档热保存体验预设（**均衡推荐 `balanced`**，默认启用 `jit` 临门单次预热、`≥ 90%` 触发且每周期最多 1 次；**省费优先 `cost-control`**，关闭后台预热；**长会话极速 `fast-long`**，切换预设从不修改摘要模型或放宽来源/要求审计），并内置 **`windowFallback` 与 `windowProviderMap` 窗口治理可视化表单**。修改任意项并**保存后无需重启 DSH，后续操作立即生效；进行中的压缩保留原设置**。

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| 摘要供应商和模型 | 跟随会话 | 留空时复用当前对话模型，也可单独指定摘要模型 |
| 摘要输出上限 | 8192 tokens | 单次摘要响应允许的最大输出长度（后台 `jit` 同步对齐至 8192） |
| 摘要并发数 | 2 | 多分片时按 1–6 路受控并发生成并按序提交，遇限流自动降回并发 1 |
| 摘要推理强度 | `auto` | 按路由自适应（Anthropic 同路由继承缓存偏好，非 Anthropic 路由有思考时压低至 `low`，主会话未开思考时不强行开启），也支持手动指定或禁用 |
| 后台摘要预热模式 | `jit` | 默认在空闲、回合结束或单回合长循环 `step-end` 间隙、有效容量达 `≥ 90%` 自动压缩线且一级掩码不足时只读预热（每周期最多 1 次）；可随时切换为 `off` 或选用 **省费优先 `cost-control`** 关闭 |
| 近期关键原话锚点 | 4 条 / 960 tok | 默认按 v2 第 4 节确定性填入（含 `6144 B` 总上限 / `2304 B` 单条上限）以抬高压缩后净空，历史原文始终完整留在本地归档供回查 |
| 归档存根掩码 | 开启 | 滞回 Stage-1 压缩前以 0 模型调用折叠旧大体积工具输出与只读命令，达标直接跳过总结调用 |
| 要求保留审计拦截 | 开启 | 对遗漏有效要求的摘要自动重生成或按条件走瞬时 `<pinned-source-rules>` 兜底；关闭（`auditBlockOnLoss: false`）仅可放行纯覆盖缺失，**布尔/CLI 开关、精确标量、硬极性反转及未信任/已撤销授权仍始终拦截** |
| 自动压缩熔断后策略 | `confirm` | 连续失败熔断后控制卡片提供手动重试与两步确认暂跳过（`confirm`），或告警放行（`degrade`）/ 严格阻断（`block`） |
| 自动压缩触发比例 | 80% | 与主回答预留输出和提前量共同决定自动触发水位 |
| 最小压缩幅度 | 20% | 自动压缩规划期望释放的输入空间比例 |
| 失败重试次数 / 间隔 / 超时 | 2 次 / 1 秒 / 180 秒 | 指数退避重试（间隔上限 30 秒）与单次等待上限 |
| 闲置后先压缩 | 关闭 | 预设或自定义 1–43200 分钟（30 天）；离开超期回来发送新消息前先轻压缩并视需总结冷历史 |

点击“清除（跟随会话模型）”会清除模型覆盖与独立输出上限并保存其余热生效设置；更多高级选项（含分层压缩细项、文件重注入、图片/归档阈值、CJK 预算权重、自定义参考通道、`windowProviderMap` `provider/*` 及关闭本地归档限制）见 [配置指南](docs/configuration.md) 与 [压缩原理与示意图](docs/principles.md)。

## 测试与验证

`v0.8.2` 已通过全量静态拓扑检查（`404` 源文件 / `93` 非客户端 ESM 模块 `0` 环 DAG）与 **131 套离线回归（`1,772` 项）+ 9 套 DSH 真实宿主集成测试（共 `140` 套、`1,907` 项 100% 通过）**；`v0.8.1`（核心压缩控制流基线 `b469113`，与 `v0.8.2` 在核心选区/阈值/Stage-1/2 上保持同源）并在独立开源评测库 [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench)（MIT，由同一作者 [`NightFrost42`](https://github.com/NightFrost42) 从本仓库早期 `benchmarks/` 脚手架拆分独立维护）完成 **`full` 极限小窗（15 题库 / 7 臂同源评测）** 与 **`long-100k` 100K 大窗（12 题库 / 70 串联长链 / 完整 8 臂含 `billion-context`）** 双工况严格窗口基准评测（含 `390 + 352` 项前置自检全部通过）：

> **评测库链接、数据集来源与零特调作弊担保（作者担保 · 欢迎来测）**：
> - **评测台与上游来源**：完整评测台开源于 [**`https://github.com/NightFrost42/agent-compaction-bench`**](https://github.com/NightFrost42/agent-compaction-bench)（MIT，由 `NightFrost42` 独立维护，按模型无关、子进程严格隔离方式运行）。除 `P0` 与 `B04` 为内置合成校准器外，其余 13 项外部基准均由评测台在运行时直接从 HuggingFace / GitHub 官方仓库拉取（含 `LongMemEval`、`Complex-IF`、`Compact-Bench`、`Terminal-Bench`、`SWE-bench Verified`、`Multi-SWE-bench`、`SWE-bench Pro`、`AppWorld`、`tau2-bench`、`LoCoMo`、`Ornn8`、`OpenAI MRCR`、`MemoryAgentBench`；其中 `B02` 叠加长审核日志填充与格式校验，已在下表 `Official-Only` 列剔除以单独对照纯官方原题）。全部上游仓库链接、开源协议与本地复现命令见 [测试记录](docs/testing.md)。
> - **公正性与零特调作弊担保**：本人以 `dsh-compaction-weave` 与 `agent-compaction-bench` 双仓库**全部开源源码及完整 Git 提交历史**担保——`lib/` 核心运行逻辑、`lib/prompt.js` 摘要提示词、`lib/audit/` 确定性红线规则及 `history_search` 检索选区中**不存在任何针对基准测试集、题目 ID、数据源或答案格式的硬编码特调、过拟合旁路或作弊逻辑**（验证未过护栏的实验改动如 Wave 3 尾窗声明亦已公开 `git revert`）。所有评测臂均以开箱默认配置、同子进程隔离与一致的 `--strict-window` 对齐预算同台运行，**不做挑题（cherry-picking），失败题一律按 `0` 分计入并公开原始异常明细**。**欢迎随时审计源码、跑 `--sampling random --seed <any>` 随机盲测或接入第三方模型/评测台来测**，有疑问请提 [GitHub Issue](https://github.com/NightFrost42/dsh-compaction-weave/issues/new/choose) 公开核验。

### 1. 极限小窗全套基准（`full` · 15 题库 `P0 + B01–B14` · 7 臂 · `--strict-window` · `high` · `390` 自检全过）

| 模型 (`high`) | 排名 & 方案 | 帕累托角色 | 完成率 | 池化均分 / 保持率 | Official-Only 保持率 | 几何 R (累计) | 压缩 / E2E 耗时 | 总费用 | 相对 `dsh-basic` 对比 |
| --- | --- | --- | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| **GPT-6.1 Sol** | **#1 `compaction-weave-v081`** | **★ Frontier (质量领先)** | **100.00%** (0 失败) | **86.63% / 101.71%** | **101.75%** | `2.52×` (`5.55×`) | **29.0 s / 68.1 s** | **`$13.84`** | **7W-5T-2L** (`ΔAcc` **`+34.64 pp`**, E2E `-33.2%`, 费用 **`-20.8%`**) |
| **GPT-6.1 Sol** | #2 `compaction-weave-v080` | — | 100.00% | 82.39% / 96.73% | 96.66% | `2.29×` (`5.00×`) | 39.3 s / 81.5 s | `$14.78` | 6W-5T-3L (`ΔAcc` `+30.40 pp`, 费用 `-15.1%`) |
| **GPT-6.1 Sol** | #3 `compaction-weave-v071` | — | 89.79% (`17` 失败) | 64.69% / 75.96% | 75.43% | `2.27×` (`4.60×`) | 45.0 s / 82.5 s | `$15.19` | 上代对照（17 次失败） |
| **GPT-6.1 Sol** | #4 `dsh-basic` `[<70%]` | — | 92.38% (`16` 失败) | 51.99% / 61.04% | 60.19% | `2.28×` (`4.97×`) | 69.6 s / 104.7 s | `$24.19` | 官方内置基线 |
| **GPT-6.1 Sol** | #5 `naive-summary` `[<70%]` | — | 100.00% | 42.21% / 49.56% | 49.50% | `2.69×` (`6.14×`) | 58.4 s / 93.0 s | `$14.05` | 无审计摘要基线 |
| **GPT-6.1 Sol** | #6 `sliding-window` `[<70%]` | — | 100.00% | 19.76% / 23.20% | 23.70% | **`5.23×`** (`11.58×`) | 13 ms / 30.8 s | `$2.54` | 截断基线（丢分严重） |
| **DeepSeek-V4.1-Flash** | **#1 `compaction-weave-v081`** | **★ Frontier (质量领先)** | **99.52%** (`1` 超限) | **78.12% / 97.29%** | **97.55%** | `2.95×` (`6.40×`) | **44.5 s / 73.5 s** | `$2.14` | **8W-5T-1L** (`ΔAcc` **`+28.43 pp`**, E2E **`-36.0%`**, 费用 `+4.2%`) |
| **DeepSeek-V4.1-Flash** | #2 `compaction-weave-v080` | — | 99.05% (`2` 失败) | 71.78% / 89.40% | 89.15% | `2.79×` (`5.73×`) | 62.8 s / 105.6 s | `$2.37` | 6W-6T-2L (`ΔAcc` `+22.09 pp`, 费用 `+13.0%`) |
| **DeepSeek-V4.1-Flash** | #3 `compaction-weave-v071` | — | 89.79% (`12` 失败) | 67.93% / 84.61% | 84.25% | `2.52×` (`5.42×`) | 89.0 s / 129.6 s | `$2.56` | 上代对照 |
| **DeepSeek-V4.1-Flash** | #4 `dsh-basic` `[<70%]` | — | 94.28% (`4` 失败) | 49.69% / 61.88% | 61.00% | `3.24×` (`7.12×`) | 75.9 s / 101.7 s | **`$1.99`** | 最低小窗成本但低于可用线 |
| **DeepSeek-V4.1-Flash** | #5 `naive-summary` `[<70%]` | — | 100.00% | 49.50% / 61.65% | 60.76% | `4.05×` (`9.10×`) | 140.8 s / 190.8 s | `$3.08` | 极慢且低于可用线 |
| **DeepSeek-V4.1-Flash** | #6 `sliding-window` `[<70%]` | — | 100.00% | 19.22% / 23.93% | 24.37% | **`10.52×`** (`23.26×`) | 5 ms / 37.8 s | `$0.44` | 截断基线 |

### 2. 100K 大窗长程串联基准（`long-100k` · 12 题库 70 链 · 完整 8 臂 · `--strict-window` · `high` · `352` 自检全过）

| 模型 (`high`) | 排名 & 方案 | 帕累托角色 | 完成率 | 池化均分 / 保持率 | Official-Only 保持率 | 几何 R (累计) | 压缩 / E2E 耗时 | 总费用 | 相对 `dsh-basic` & 裸跑 |
| --- | --- | --- | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| **GPT-6.1 Sol** | #1 `compaction-weave-v080` | ★ Frontier (质量领先) | **100.00%** (0 失败) | **82.07% / 93.51%** | **93.30%** | `5.00×` (`7.52×`) | 17.7 s / 519.1 s (`+0.7%`) | `$31.55` | 7W-1T-4L (`ΔAcc` `+20.39 pp`, 总费 `+13.8%`) |
| **GPT-6.1 Sol** | **#2 `compaction-weave-v081`** | **★ Frontier (均衡)** | **100.00%** (`70/70`) | **81.43% / 92.79%** | **92.55%** | **`5.12×`** (`7.73×`) | **13.7 s / 406.9 s (`-21.1%` vs 裸跑)** | **`$29.98` (`-3.4%` vs 裸跑)** | 6W-1T-5L (`ΔAcc` **`+19.75 pp`**, E2E `-14.6%`) |
| **GPT-6.1 Sol** | #3 `dsh-basic` | ★ Frontier (高压缩) | 100.00% | 61.68% / 70.28% | 69.28% `[<70%]` | **`6.41×`** (`10.00×`) | 27.6 s / 476.2 s | `$27.73` | 高压缩参照基线 |
| **GPT-6.1 Sol** | #4 `naive-summary` | — | 100.00% | 61.44% / 70.01% | 69.97% `[<70%]` | `5.39×` (`8.42×`) | 51.3 s / 511.4 s | `$27.61` | 摘要耗时高 |
| **GPT-6.1 Sol** | #5 `compaction-weave-v071` `[<70%]` | — | 80.21% (`18` 失败) | 59.39% / 67.68% | 66.59% | `4.49×` | 27.4 s / 383.9 s | `$24.00` | 上代大跨度阻塞 |
| **GPT-6.1 Sol** | #7 `billion-context` `[<70%]` | — | 76.78% (`19` 超限) | 44.35% / 50.53% | 51.90% | `2.67×` | — / 683.7 s | `$32.87` | 多链超限失败 |
| **DeepSeek-V4.1-Flash** | #1 `compaction-weave-v080` | ★ Frontier (质量领先) | **100.00%** (0 失败) | **78.75% / 99.16%** | **99.47%** | `5.13×` (`7.77×`) | 25.2 s / 537.1 s (`-5.0%`) | `$3.64` | 8W-1T-3L (`ΔAcc` `+24.92 pp`) |
| **DeepSeek-V4.1-Flash** | **#2 `compaction-weave-v081`** | **★ Frontier (均衡)** | **100.00%** (`70/70`) | **78.43% / 98.76%** | **98.71%** | **`5.23×`** (`8.01×`) | **24.3 s / 288.3 s (`-49.0%` vs 裸跑)** | `$3.72` | 7W-2T-3L (`ΔAcc` **`+24.60 pp`**, E2E `-46.0%`, 缓存 `+3.96 pp`) |
| **DeepSeek-V4.1-Flash** | #3 `naive-summary` | ★ Frontier (高压缩) | 100.00% | 57.17% / 71.98% | 70.94% | **`7.16×`** (`11.25×`) | 67.9 s / 612.5 s | `$3.91` | 压缩较激进且质量显著落后 |
| **DeepSeek-V4.1-Flash** | #4 `dsh-basic` `[<70%]` | — | 100.00% | 53.83% / 67.78% | 66.58% | `7.14×` | 31.1 s / 534.0 s | **`$3.06`** | 低于 70% 可用线 |
| **DeepSeek-V4.1-Flash** | #5 `compaction-weave-v071` `[<70%]` | — | 77.99% (`20` 失败) | 51.06% / 64.29% | 62.96% | `4.50×` | 35.8 s / 334.0 s | `$2.82` | 密集链容量阻塞 |
| **DeepSeek-V4.1-Flash** | #7 `billion-context` `[<70%]` | — | 78.24% (`19` 超限) | 41.59% / 52.37% | 50.59% | `2.08×` | — / 730.0 s | `$4.53` | 多链超限失败 |

> 完整 `v0.8.1` 双工况逐题报告与图表档案见 [`docs/benchmarks/v0.8.1-full-small-window/report.md`](docs/benchmarks/v0.8.1-full-small-window/report.md) 与 [`docs/benchmarks/v0.8.1-long-100k/report.md`](docs/benchmarks/v0.8.1-long-100k/report.md)（历史 `v0.8.0` / `v0.7.1` 归档见 [`docs/benchmarks/v0.8.0-full-small-window/report.md`](docs/benchmarks/v0.8.0-full-small-window/report.md) 与 [`docs/benchmarks/v0.7.1-full-4arm/report.md`](docs/benchmarks/v0.7.1-full-4arm/report.md)）。

<table>
  <thead>
    <tr>
      <th align="center">极限小窗帕累托前沿 (`v0.8.1` · GPT-6.1 Sol)</th>
      <th align="center">极限小窗帕累托前沿 (`v0.8.1` · DeepSeek-V4.1-Flash)</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center">
        <img src="docs/benchmarks/v0.8.1-full-small-window/charts/pareto-scatter-gpt-6.1-sol.svg" alt="极限小窗帕累托前沿 (v0.8.1 · GPT-6.1 Sol)" width="440"/>
      </td>
      <td align="center">
        <img src="docs/benchmarks/v0.8.1-full-small-window/charts/pareto-scatter-deepseek-v4.1-flash.svg" alt="极限小窗帕累托前沿 (v0.8.1 · DeepSeek-V4.1-Flash)" width="440"/>
      </td>
    </tr>
    <tr>
      <td align="center">
        <img src="docs/benchmarks/v0.8.1-long-100k/charts/capability-radar-gpt-6.1-sol.svg" alt="100K 能力维度画像 (v0.8.1 · GPT-6.1 Sol)" width="440"/>
      </td>
      <td align="center">
        <img src="docs/benchmarks/v0.8.1-long-100k/charts/capability-radar-deepseek-v4.1-flash.svg" alt="100K 能力维度画像 (v0.8.1 · DeepSeek-V4.1-Flash)" width="440"/>
      </td>
    </tr>
  </tbody>
</table>

- **诚实口径与工程权衡披露**：
  - **100K 大窗速度、费用与保持率表现**：`v0.8.1` 在 `long-100k` 中以 `R=5.12×`（GPT）/`5.23×`（DeepSeek）实现 **140/140 条长链全部完成（`0` 失败、`0` 阈值未触发漂移）**；得益于同轮回查保护与 `history_search` 精度分层，GPT 端到端比未压缩裸跑快 **`-21.1%`** 且总费 **`$29.98`（`-3.4%` vs 裸跑）**，DeepSeek 端到端比未压缩裸跑快 **`-49.0%`**。相对极致压缩的 `dsh-basic`，`v0.8.1` 多保留至 `~18.6k–19.2k` 压后上下文以换取 **`+19.75 ~ +24.60 pp`** 准确率领先（总费对 `dsh-basic` 为 `+8.1%` / `+21.4%`）。
  - **边缘异常与对齐披露**：`full` 极限小窗中，GPT `v0.8.1` 达 **100.00%（0 失败）**；DeepSeek `v0.8.1` 达 `99.52%`，仅在极窄 10K 窗口 `B12 / P20-CASE-001/d45` 出现 `1` 例 `CONTEXT_LENGTH_EXCEEDED`（对比 `v0.8.0` `2` 例、`dsh-basic` `4` 例、`v0.7.1` `12` 例）。`full` 基线 `uncompressed` 在 GPT 侧完整完成所有有效信号对比（仅 `P0` 之外按基线完成集对齐）；完整逐题库报告与自检体系开源于 [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench)，历史版本明细见 [测试记录](docs/testing.md)。

> **启发式与正则防线有界边界说明**：`lib/redact.js` 的凭据/私钥脱敏、`lib/file-reinject.js` 的工作区敏感路径黑名单与 `lib/audit/*` 的机器级确定性约束/溯源审计均为面向常见真实格式与 DSH 原生输出的有界规则防线，不承诺穷尽所有非标准编码或开放域自然语言变体；详见 [代码导航](docs/architecture.md)。

## 诊断与反馈

遇到报错、摘要被拒或压缩后遗漏信息时，可按以下步骤排查与反馈：

1. 在 [GitHub Issues](https://github.com/NightFrost42/dsh-compaction-weave/issues/new/choose) 选择中文或英文模板，描述问题现象、复现步骤与预期表现。
2. **日志附件完全可选**。附上对应操作的诊断日志有助于更快定位（若诊断未写入实际宿主版本，请在正文补充你当前使用的 DSH 版本）。
3. **隐私提示**：诊断日志与审计样本可能包含本地路径或对话原文。提交前请检查并脱敏，拿不准时可不附日志。详细脱敏方法见 [提交问题与日志脱敏](docs/feedback.md)。

## 文档与开发

| 简体中文 | English |
| --- | --- |
| [配置指南](docs/configuration.md) | [Configuration](docs/en/configuration.md) |
| [AI 助手与记忆插件集成速查](docs/ai-reference.md) | [AI assistant & memory plugin quick-reference](docs/en/ai-reference.md) — 遇到第三方记忆注入误判或让 AI 代查配置时优先看这篇 |
| [压缩原理与示意图](docs/principles.md) | [Compaction principles](docs/en/principles.md) |
| [代码导航](docs/architecture.md) | [Architecture](docs/en/architecture.md) |
| [提交问题与日志脱敏](docs/feedback.md) | [Reporting & redaction](docs/en/feedback.md) |
| [故障排查](docs/troubleshooting.md) | [Troubleshooting](docs/en/troubleshooting.md) |
| [测试记录](docs/testing.md) | [Testing](docs/en/testing.md) |
| [开发与发布](docs/development.md) | [Development & releases](docs/en/development.md) |

项目采用原生 JavaScript ES modules，无需构建步骤，可在本地直接运行测试与打包：

```bash
git clone https://github.com/NightFrost42/dsh-compaction-weave.git
cd dsh-compaction-weave
npm test
npm run check
npm run pack:release
```

## License

[MIT](LICENSE)

---

感谢 [LINUX DO](https://linux.do/) 提供技术交流与开源分享的社区空间。
