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

<img src="docs/benchmarks/v0.7.1-full-4arm/charts/hero-benchmark-zh.svg" alt="v0.7.1 全量 4 臂双模型开放基准总览" width="920"/>

<p><sub><a href="#测试与验证">查看主榜详情</a> · <a href="docs/benchmarks/v0.7.1-full-4arm/report.md">完整基准报告</a> · <a href="docs/benchmarks/v0.7.1-full-4arm/summary.json">汇总 JSON</a> · <a href="https://github.com/NightFrost42/agent-compaction-bench">agent-compaction-bench</a></sub></p>

</div>

## 用途与能力

长对话会逐步积累工具输出、日志、旧方案和重复讨论。默认配置下，DSH Compaction Weave 采用**分层整理策略**——平时先零开销折叠超大工具输出与冷历史、不够时再调用模型总结对话——在检查点中保留**当前任务、仍有效的用户要求、已完成进度和下一步动作**，同时把被替换的原始消息与附件写入本地无损归档，供后续按需精准回查：

- **分层压缩与缓存友好**：超出热保留区的非报错大体积工具结果会先归档并折叠为带回查指针的紧凑预览，若空间已够便直接跳过总结模型；需要摘要时，优先保留稳定前缀与已有检查点，同路由场景下尽量延续提示词缓存。
- **来源隔离、脱敏重注入与客观审计**：依据消息来源与引用标签区分真实用户指令和外部网页、日志或工具返回，避免误将参考文本当作用户命令；压缩后自动校验数字/单位、条件、正反极性与明确进度事实，并在重读近期工作区文件进入后续上下文前自动剔除敏感文件并脱敏私钥与凭据。
- **中断续传与本地归档回查**：超长历史支持分块与分页持久化推进，暂停或异常中断后可无缝接续；被替换的原文与图片均完整存入本地 `zstd` 归档，通过自带检索工具即可随时回查原始细节。

## 压缩是怎样工作的

当上下文接近阈值、闲置超时或收到压缩指令时，插件会先尝试零模型调用的轻量化折叠；若仍需进一步压缩，再选出工具调用配对完整的区间生成结构化检查点，并填入近期用户原话。在通过要求审计与体积缩小检查后，插件先将原件完整写入本地归档，再安全提交历史替换。完整分层原理、数学预算与故障恢复边界见 [压缩原理与示意图](docs/principles.md)。

<p align="center">
  <img src="docs/benchmarks/v0.7.1-full-4arm/charts/pipeline-overview-zh.svg" alt="Weave 分层压缩与无损归档工作流" width="920"/>
</p>

## 安装与升级

> [!IMPORTANT]
> **单一压缩方案、自动退让与混用不受理说明**
> - **单一压缩方案原则**：本插件仅设计用于独立接管 `@deepseek-ai/dsh-compaction-basic`，**严禁**与任何其他上下文压缩插件或本地压缩代理（如 `billion-context`、开启压缩接管的 `dsh-world` 或其他第三方压缩引擎/代理）同时启用或混用；共存隔离细节见 [配置指南](docs/configuration.md) 与 [故障排查](docs/troubleshooting.md)。
> - **自带压缩引擎预设自动退让**：对于自带独立压缩引擎（不含 `@deepseek-ai/dsh-compaction-basic`）的第三方 Agent 预设，Weave 会自动跳过接管（引擎与 `/compact` 命令均原样保留，相当于在该预设下自动关闭 Weave），不提供跨引擎混跑支持。
> - **混用 Issue 不予受理**：停用同类插件或还原供应商 `baseUrl` 后请务必**彻底重启 DSH** 以释放内存钩子与代理端口；因同时启用多个压缩插件、未彻底重启或在自带压缩引擎的第三方预设下混用导致的任何异常、命令失效或上下文异常，本项目一律不予受理。
> - 切换回 Weave 单一引擎并彻底重启 DSH 后，可使用 `/compact migrate` 先备份原始会话再安全转换旧记录。

支持 **DeepSeek Harness `>=0.2.2-rc.1 <1.0.0-0`**（已通过多版本真实宿主兼容与桌面端 RPC 校验，需要 **Node.js 24.9+**）。正式版已发布至 **[npm（`latest`）](https://www.npmjs.com/package/dsh-compaction-weave)** 与 [GitHub Releases](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest)：优先推荐通过 npm 安装 `dsh-compaction-weave`，也可手动使用无版本号 `dsh-compaction-weave.tgz` 或 `dsh-compaction-weave-0.7.2.tgz`。

> **升级提示（从 `0.7.0 / 0.7.1` 升级）**：若插件管理器原地更新失败，请先禁用并卸载旧版 Weave → 彻底重启 DSH → 再重新安装 `0.7.2`。自 `0.7.2` 起插件已切换为单文件自包含运行时入口（`bundle-index.mjs` / `bundle-engine.mjs`），从根本上避免后续原地 HMR 升级时的子模块缓存冲突。

### 桌面端

- **通过 npm / 插件市场安装（推荐，可自动获取更新）**：在 `dsh-market` 搜索或点击安装 `dsh-compaction-weave`（或使用 **插件 → 添加插件** 安装 npm 包名 `dsh-compaction-weave`），后续将自动跟踪 npm `latest` 标签提示升级。
- **通过离线 `.tgz` 手动安装 / 升级**：
  1. 从 [Releases 页面](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest) 下载 `dsh-compaction-weave.tgz` 或 `dsh-compaction-weave-0.7.2.tgz`。
  2. 升级安装时，先在 **插件** 页面卸载旧版 Weave，保留独立存储目录中的历史归档与设置；首次安装可跳过此步。
  3. 打开 **插件 → 添加插件**，填入安装包绝对路径（如 `C:/Downloads/dsh-compaction-weave-0.7.2.tgz`），完成安装并启用。
  4. **重启 DSH**，在插件详情页确认版本号已更新。

### 命令行

停止目标 profile 后执行安装或覆盖升级。推荐直接从 npm 安装（自动绑定 `latest` 并免 `allowBuilds`）：

```bash
dsh plugin --profile web add dsh-compaction-weave
```

如需离线安装或手动指定版本 `.tgz` 包，也可改用本地文件路径：

```bash
dsh plugin --profile web add /absolute/path/dsh-compaction-weave-0.7.2.tgz
```

请将 `web` 替换为实际使用的命令行 profile 名称，完成后重新启动该 profile。桌面端用户请参考上方的插件管理页流程。

## 快速上手

插件启用后即可正常对话。默认情况下，Weave 跟随当前会话模型生成摘要，并在上下文接近阈值时自动规划压缩（自动模式以释放至少 **20%** 输入空间为规划目标）。

- **手动触发**：在对话框输入 `/compact` 立即尝试压缩，或使用 `/compact <focus>` 传入单次聚焦指令；也可使用 `/compact resume`、`/compact cancel`、`/compact discard` 与 `/compact reset` 控制续压、暂停与重置熔断计数器。
- **实时进度与中断续压**：压缩或迁移期间，对话输入框上方会显示与输入框等宽的实时进度卡片（含总进度、当前分块与并发度），支持随时点击 **`[暂停]`**；主动暂停或意外崩溃重启后均自动保留断点，打开会话可见 **`[继续压缩]`** / **`[继续转换]`** 与 **`[放弃]`**，继续发送新消息也会自动从断点接续压缩（不重复已提交分块；若期间调整了压缩策略，自动续压会主动暂停等待确认 `CONTINUATION_PENDING_POLICY_CHANGED`，防止静默重跑已付费页面）。
- **`billion-context` 兼容迁移与完整备份还原**：仅在检测到会话存在 `billion-context` 折叠块时，卡片出现「兼容转换为 Weave」入口；转换前自动拍下不可变 SHA-256 完整会话基线备份并支持多波次滚雪球迁移，后续可随时在卡片内按本地时间选择快照还原。
- **阶段收尾申请**：可让模型在完成阶段任务后调用 `context_compact` 提交申请。工具返回 `queued` 表示已进入队列，插件会在当前工具批次结束后的安全步骤检查上下文增长与可压缩区间，满足条件时执行压缩并返回 `compacted`、`partial` 或 `failed`，不满足条件或插件已停止时返回 `skipped`、`blocked` 等最终回执；查看后续回执即可确认结果。
- **回查原文**：需要核对早期报错、路径或代码细节时，可提醒或直接向模型提问，模型可按需调用以下工具检索本地归档：

| 工具 | 作用 |
| --- | --- |
| `context_compact` | 在阶段任务边界排队申请仅限增量的安全上下文压缩（无合法增量区时不重写前缀检查点） |
| `history_list` | 查看已归档的历史消息区间 |
| `history_search` | 相关性检索已归档历史原文与日志 |
| `history_read` | 按统一物理 `[L#]` 行号 / 字面子串切片或分页读取原始消息与附件内容 |

## 基本设置

在 **设置 → 上下文压缩（Weave）**（或插件详情页）顶部提供 3 档热保存体验预设（**均衡推荐 `balanced`**（默认启用 `jit` 临门单次预热，`≥ 90%` 触发且每周期最多 1 次）/ **省费优先 `cost-control`**（关闭后台预热，0 额外后台调用）/ **长会话极速 `fast-long`**，切换预设从不修改摘要模型或放宽来源/要求审计）；修改任意项并**保存后无需重启 DSH，后续操作立即生效；进行中的压缩保留原设置**。

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| 摘要供应商和模型 | 跟随会话 | 留空时复用当前对话模型，也可单独指定摘要模型 |
| 摘要输出上限 | 8192 tokens | 单次摘要响应允许的最大输出长度 |
| 摘要并发数 | 2 | 多分片时按 1–6 路受控并发生成并按序提交，遇限流自动降回并发 1 |
| 摘要推理强度 | `auto` | 按路由自适应（Anthropic 同路由继承缓存偏好，非 Anthropic 路由有思考时压低至 `low`，主会话未开思考时不强行开启），也支持手动指定或禁用 |
| 后台摘要预热模式 | `jit` | 默认在空闲、回合结束或单回合长循环 `step-end` 间隙、有效容量达 `≥ 90%` 自动压缩线且一级掩码不足时只读预热（每周期最多 1 次）；可随时切换为 `off` 或选用 **省费优先 `cost-control`** 预设关闭 |
| 归档存根掩码 | 开启 | 压缩前先以 0 模型调用尝试折叠旧大体积工具输出，达标直接免除摘要调用 |
| 要求保留审计拦截 | 开启 | 对遗漏有效要求的摘要自动重生成；关闭（`auditBlockOnLoss: false`）后仅可放行纯覆盖缺失，**极性反转、数值/单位/条件/区间等硬冲突及假/未信任授权仍始终拦截** |
| 自动压缩熔断后策略 | `confirm` | 连续失败熔断后控制卡片提供手动重试与两步确认暂跳过（`confirm`），或告警放行（`degrade`）/ 严格阻断（`block`） |
| 自动压缩触发比例 | 80% | 与主回答预留输出和提前量共同决定自动触发水位 |
| 最小压缩幅度 | 20% | 自动压缩规划期望释放的输入空间比例 |
| 失败重试次数 / 间隔 / 超时 | 2 次 / 1 秒 / 180 秒 | 指数退避重试（间隔上限 30 秒）与单次等待上限 |
| 闲置后先压缩 | 关闭 | 预设或自定义 1–43200 分钟（30 天）；离开超期回来发送新消息前先轻压缩并视需总结冷历史 |

点击“清除（跟随会话模型）”会清除模型覆盖与独立输出上限并保存其余热生效设置；更多高级选项（含分层压缩细项、文件重注入、图片/归档阈值、CJK 预算权重、自定义参考通道、`dsh-world` 共存及关闭本地归档限制）见 [配置指南](docs/configuration.md) 与 [压缩原理与示意图](docs/principles.md)。

## 测试与验证

`0.7.1` 已在本地通过全部静态拓扑检查（`314` 发布源文件 / `93` 非客户端 ESM 模块 `0` 环 DAG）与全量离线回归（**113 套 / 1,719 项用例**，0 失败），完成独立开源评测库 [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench) 全量 4 臂双模型基准评测，并延续三组有界双模型实测决策（`Exp 1` `persisted-output` 维持 `32768`、`Exp 2` `sessionMemoryMode` 维持 `'off'`）；前置 `0.7.0` 基线亦已通过 **DSH `0.2.2-rc.3` 与 `0.2.3-alpha.2` 双版本真实宿主集成测试**（各 110 套单元 + 8 套宿主集成共计 **1,804 项全部通过**）以及独立解包打包验收。

### `v0.7.1` 全量 4 臂双模型开放基准评测（2026-12-01）

基于 [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench)（`12` 题库 `P0 + B01–B11` / `48` 道 curated 任务 / 双模型 `high` / 计分权重 `任务数加权` / `5,240` 次请求 / 总计 `$33.00`；生成前 `[SELF-CHECK PASS]` `168` 项断言 + 独立只读 `replay-verify` 7 项核心聚合字段 100% 一致），完整报告见 [`docs/benchmarks/v0.7.1-full-4arm/report.md`](docs/benchmarks/v0.7.1-full-4arm/report.md)，脱敏汇总 JSON 见 [`docs/benchmarks/v0.7.1-full-4arm/summary.json`](docs/benchmarks/v0.7.1-full-4arm/summary.json)：

| 模型 (`high`) | 排名 & 方案 | 帕累托角色 | 完成率 | 任务池化均分 / 保持率 | Official-Only 保持率 | 加权 R | 端到端 Δ% | 总费用 | 相对 `dsh-basic` (全样本) |
| --- | --- | --- | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| **GPT-6.1 Sol** | **#1 `compaction-weave`** | **★ Frontier (质量领先)** | **100.00%** (0 失败) | **71.68%** / **`100.37%`** | **`100.39%`** | `2.95×` | `+19.6%` | `$6.09` | **3W-7T-1L**（单题 **7W-38T-2L**，ΔAcc **`+3.99 pp`** / Official **`+4.17 pp`**，压缩快 **`-9,869 ms`**） |
| **GPT-6.1 Sol** | #2 `dsh-basic` | ★ Frontier (高压缩) | 98.48% (`B10` 崩 1 题) | 67.69% / 94.78% | 94.45% | **3.22×** | +13.9% | **$4.20** | 基线对比参照 |
| **GPT-6.1 Sol** | #3 `billion-context` | —（被支配） | 100.00% | 67.18% / 94.07% | 94.85% | 2.32× | +54.0% | $9.77 | 2W-6T-3L（ΔAcc `-0.51 pp`，总费 `+131.1%`） |
| **DeepSeek-V4.1-Flash** | **#1 `compaction-weave`** | **★ Frontier (质量领先)** | **100.00%** (0 失败) | **74.47%** / **`109.37%`** | **`110.00%`** | `3.15×` | `+51.8%` | `$0.80` | **5W-6T-0L 零败绩**（单题 **10W-35T-2L**，ΔAcc **`+11.17 pp`** / Official **`+11.67 pp`**，缓存 **`+1.38 pp`**，端到端 **`-0.8 s`**） |
| **DeepSeek-V4.1-Flash** | #2 `billion-context` | —（被支配） | 100.00% | 71.55% / 105.08% | 105.42% | 2.05× | +93.9% | $1.18 | 3W-7T-1L（ΔAcc `+8.24 pp`，总费 `+163.8%`） |
| **DeepSeek-V4.1-Flash** | #3 `dsh-basic` | ★ Frontier (高压缩) | 93.94% (`B05` 崩 2 题) | 63.30% / 92.97% | 92.50% | **3.96×** | +37.7% | **$0.32** | 基线对比参照 |

<table>
  <thead>
    <tr>
      <th align="center">能力维度画像（Capability Radar）</th>
      <th align="center">五维工程权衡（Engineering Trade-off Radar）</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center">
        <img src="docs/benchmarks/v0.7.1-full-4arm/charts/capability-radar-gpt-6.1-sol.svg" alt="能力维度画像 (GPT-6.1 Sol)" width="440"/>
      </td>
      <td align="center">
        <img src="docs/benchmarks/v0.7.1-full-4arm/charts/engineering-radar-gpt-6.1-sol.svg" alt="五维工程权衡 (GPT-6.1 Sol)" width="440"/>
      </td>
    </tr>
    <tr>
      <td align="center">
        <img src="docs/benchmarks/v0.7.1-full-4arm/charts/capability-radar-deepseek-v4.1-flash.svg" alt="能力维度画像 (DeepSeek-V4.1-Flash)" width="440"/>
      </td>
      <td align="center">
        <img src="docs/benchmarks/v0.7.1-full-4arm/charts/engineering-radar-deepseek-v4.1-flash.svg" alt="五维工程权衡 (DeepSeek-V4.1-Flash)" width="440"/>
      </td>
    </tr>
  </tbody>
</table>

- **客观工程权衡与帕累托边界**：`compaction-weave` 在双模型下均居质量与零崩溃可靠性前沿（`100.00%` 完成率、GPT `+3.99 pp` / DeepSeek `+11.17 pp`），代价是适度更多的摘要与按需回查步数及费用（GPT `$6.09` vs `dsh-basic` `$4.20`；DeepSeek `$0.80` vs `$0.32`）；`dsh-basic` 保持高压缩比与低费前沿（但存在 GPT `B10` 1 题、DeepSeek `B05` 2 题失败），两者位于不同帕累托前沿端点，且在双模型上均严格支配 `billion-context 0.1.218`。
- **题库分层、Floor 救活与异常披露**：12 套题库分为官方原题（`B01, B03, B05–B10`）、官方+压力改造（`B02, B11`）与内置合成（`P0, B04`）。Floor（裸跑 0%）救活表现：GPT `B05` 中 `compaction-weave` 是唯一解出任务的方案（`1/3`、`87.50%` Partial Credit）；DeepSeek `B06`（SWE-bench Verified）实现 **`2/2 = 100%`** 救活。异常与漂移披露：Weave 在 DeepSeek `B07/cli__cli-278` 出现 `1` 条 `NO_TRIGGER_DRIFT`（`peakWire=24260 vs thr=18000`，任务已完成）及 `24` 条已完成任务的 `AUDIT_RETRY` 内部重试提示；`dsh-basic` 出现 `3` 条任务失败；`billion-context` 出现 `4` 条 `B09` `NO_TRIGGER_DRIFT`。
- **复现与详细记录**：完整评测框架源码、原始 JSONL 采样与交互式 HTML 报告生成器已独立开源至 [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench)；详细逐表分析见 [测试记录](docs/testing.md)（历史归档：`2026-11-25` `v0.6.0` 三方实盘对比基线见 [docs/testing.md](docs/testing.md#060-历史验证与三方无失真对比基线2026-11-28-验证2026-11-25-实盘) 与 [`docs/benchmarks/v0.6.0-live-three-way.json`](docs/benchmarks/v0.6.0-live-three-way.json)）。

> **启发式与正则防线有界边界说明**：`lib/redact.js` 的凭据/私钥脱敏、`lib/file-reinject.js` 的工作区敏感路径黑名单与 `lib/audit/*` 的确定性约束/溯源审计均为面向常见真实格式与 DSH 原生输出的有界规则防线，不承诺穷尽所有非标准编码或开放域自然语言变体；详见 [代码导航](docs/architecture.md)。

## 诊断与反馈

遇到报错、摘要被拒或压缩后遗漏信息时，可按以下步骤排查与反馈：

1. 在 [GitHub Issues](https://github.com/NightFrost42/dsh-compaction-weave/issues/new/choose) 选择中文或英文模板，描述问题现象、复现步骤与预期表现。
2. **日志附件完全可选**。附上对应操作的诊断日志有助于更快定位（若诊断未写入实际宿主版本，请在正文补充你当前使用的 DSH 版本）。
3. **隐私提示**：诊断日志与审计样本可能包含本地路径或对话原文。提交前请检查并脱敏，拿不准时可不附日志。详细脱敏方法见 [提交问题与日志脱敏](docs/feedback.md)。

## 文档与开发

| 简体中文 | English |
| --- | --- |
| [配置指南](docs/configuration.md) | [Configuration](docs/en/configuration.md) |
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
