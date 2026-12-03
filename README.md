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

<img src="docs/benchmarks/v0.8.0-full-small-window/charts/hero-benchmark-zh.svg" alt="v0.8.0 双工况开放基准总览（极限小窗 full + 100K 大窗 long-100k）" width="920"/>

<p><sub><a href="#测试与验证">查看双工况主榜</a> · <a href="docs/benchmarks/v0.8.0-full-small-window/report.md">极限小窗报告</a> · <a href="docs/benchmarks/v0.8.0-long-100k/report.md">100K 大窗报告</a> · <a href="https://github.com/NightFrost42/agent-compaction-bench">agent-compaction-bench</a></sub></p>

</div>

## 用途与能力

长对话会逐步积累工具输出、日志、旧方案和重复讨论。在 `v0.8.0` 默认配置下，DSH Compaction Weave 采用**滞回分层整理策略**——先以滞回 Stage-1 零开销折叠超大工具输出、只读命令与无签名推理轨迹，并在 ≥90% 高水位间隙自动启用默认 **`jit` 步末预热**；不够时通过 `checkpoint-compile` 生成**紧凑 v2 四节检查点**（`## 4` 由引擎确定性填入近期用户原话，同时双向兼容存量 v1 九节），配合 **A1 确定性审计红线与瞬时 Pin 兜底**守住有效约束，并把被替换的原始消息与附件完整写入本地 `zstd` 归档，支持 BM25F 批量 `queries[]` 精准回查：

- **双工况强悍表现与缓存友好**：极限小窗（`15` 题库）保持率达 **`93.83%`（GPT）/ `94.96%`（DeepSeek）**，相比 `v0.7.1` 提升 `+11.2 pp` 且压缩提速 `2.17×`；**100K 大窗（`12` 题库 `70` 串联长链）双模型 `100.00%` 零失败完成**，保持率达 **`98.43%–99.14%`** 且端到端比未压缩裸跑更快（`-4.1% / -5.0%`）。
- **紧凑 v2 四节编译、A1 确定性审计与来源隔离**：彻底移除 `audit-verifier.js` 额外 LLM 二审与臃肿散文正则，收敛为高信噪比机器级红线（布尔开关、`--flag`、精确标量/单位、硬极性与 `[seq N]` 溯源）；依据宿主通道与 XML 标签隔离外部参考，在重读近期工作区文件前自动剔除敏感路径并脱敏凭据；超长历史支持基于 `provider/*` 与 `missing-window` 可观测的路由锁窗及 `160k` 波次封顶。
- **单文件 HMR 入口、中断续传与无损批量回查**：以自包含单文件 `bundle-index.mjs` / `bundle-engine.mjs` 及 `globalThis` 共享状态彻底解决原地热更新冲突；超长跨度支持断点持久化续传，并通过 `history_list`、`history_search(queries[])` 与 `history_read` 按需精准取回归档原文。

## 压缩是怎样工作的

当上下文接近阈值、闲置超时或收到 `/compact` 时，插件先按路由锁窗（`provider/model > 适配器声明 > provider/* > windowFallback`）与双视图计量评估容量，随后尝试滞回 Stage-1 零 LLM 减重；若仍需摘要，再复用 `jit` 预热候选或按合法边界选出工具配对完整区间编译 v2 四节检查点并填入 `## 4` 近期原话（默认 `4` 条 / `960` token）。通过 A1 确定性审计与双体积缩小门禁后，先写盘 `zstd` WAL 归档，再原子提交历史替换。完整原理与边界见 [压缩原理与示意图](docs/principles.md)。

<p align="center">
  <img src="docs/benchmarks/v0.8.0-full-small-window/charts/pipeline-overview-zh.svg" alt="Weave v0.8.0 五阶段分层压缩、确定性审计与无损归档架构全景" width="920"/>
</p>

## 安装与升级

> [!IMPORTANT]
> **单一压缩方案、自动退让与混用不受理说明**
> - **单一压缩方案原则**：本插件仅设计用于独立接管 `@deepseek-ai/dsh-compaction-basic`，**严禁**与任何其他上下文压缩插件或本地压缩代理（如 `billion-context`、开启压缩接管的 `dsh-world` 或其他第三方压缩引擎/代理）同时启用或混用；共存隔离细节见 [配置指南](docs/configuration.md) 与 [故障排查](docs/troubleshooting.md)。
> - **自带压缩引擎预设自动退让**：对于自带独立压缩引擎（不含 `@deepseek-ai/dsh-compaction-basic`）的第三方 Agent 预设，Weave 会自动跳过接管（引擎与 `/compact` 命令均原样保留，相当于在该预设下自动关闭 Weave），不提供跨引擎混跑支持。
> - **混用 Issue 不予受理**：停用同类插件或还原供应商 `baseUrl` 后请务必**彻底重启 DSH** 以释放内存钩子与代理端口；因同时启用多个压缩插件、未彻底重启或在自带压缩引擎的第三方预设下混用导致的任何异常、命令失效或上下文异常，本项目一律不予受理。
> - 切换回 Weave 单一引擎并彻底重启 DSH 后，可使用 `/compact migrate` 先备份原始会话再安全转换旧记录。

支持 **DeepSeek Harness `>=0.2.2-rc.1 <1.0.0-0`**（已通过多版本真实宿主兼容与桌面端 RPC 校验，需要 **Node.js 24.9+**）。正式版已发布至 **[npm（`latest`）](https://www.npmjs.com/package/dsh-compaction-weave)** 与 [GitHub Releases](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest)：优先推荐通过 npm 安装 `dsh-compaction-weave`，也可手动使用无版本号 `dsh-compaction-weave.tgz` 或 `dsh-compaction-weave-0.8.0.tgz`。

> **升级提示（从 `0.7.0 / 0.7.1` 升级）**：若插件管理器原地更新失败，请先禁用并卸载旧版 Weave → 彻底重启 DSH → 再重新安装 `0.8.0`。自 `0.7.2` 起插件已切换为单文件自包含运行时入口（`bundle-index.mjs` / `bundle-engine.mjs`），从根本上避免后续原地 HMR 升级时的子模块缓存冲突。

### 桌面端

- **通过 npm / 插件市场安装（推荐，可自动获取更新）**：在 `dsh-market` 搜索或点击安装 `dsh-compaction-weave`（或使用 **插件 → 添加插件** 安装 npm 包名 `dsh-compaction-weave`），后续将自动跟踪 npm `latest` 标签提示升级。
- **通过离线 `.tgz` 手动安装 / 升级**：
  1. 从 [Releases 页面](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest) 下载 `dsh-compaction-weave.tgz` 或 `dsh-compaction-weave-0.8.0.tgz`。
  2. 升级安装时，先在 **插件** 页面卸载旧版 Weave，保留独立存储目录中的历史归档与设置；首次安装可跳过此步。
  3. 打开 **插件 → 添加插件**，填入安装包绝对路径（如 `C:/Downloads/dsh-compaction-weave-0.8.0.tgz`），完成安装并启用。
  4. **重启 DSH**，在插件详情页确认版本号已更新。

### 命令行

停止目标 profile 后执行安装或覆盖升级。推荐直接从 npm 安装（自动绑定 `latest` 并免 `allowBuilds`）：

```bash
dsh plugin --profile web add dsh-compaction-weave
```

如需离线安装或手动指定版本 `.tgz` 包，也可改用本地文件路径：

```bash
dsh plugin --profile web add /absolute/path/dsh-compaction-weave-0.8.0.tgz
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
| `history_search` | 对已归档事件正文与附件索引做纯 JS BM25F 搜索，支持 `queries[]` 多关键词批量并行检索、返回命中行号与短条目内联 |
| `history_read` | 按统一物理 `[L#]` 行号 / 字面子串切片或分页读取原始消息与附件内容 |

## 基本设置

在 **设置 → 上下文压缩（Weave）**（或插件详情页）顶部提供 3 档热保存体验预设（**均衡推荐 `balanced`**，默认启用 `jit` 临门单次预热、`≥ 90%` 触发且每周期最多 1 次；**省费优先 `cost-control`**，关闭后台预热；**长会话极速 `fast-long`**，切换预设从不修改摘要模型或放宽来源/要求审计）。修改任意项并**保存后无需重启 DSH，后续操作立即生效；进行中的压缩保留原设置**；未知模型窗口映射 `windowProviderMap`（支持 `provider/model` 与显式 `provider/*` 通配）目前在插件 `cordis.patch.yml` 中配置。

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

`v0.8.0` 已完成全量静态拓扑检查（`93` 非客户端 ESM 模块 `0` 环 DAG）与 **122 套离线回归（`1,704` 项）+ 9 套 DSH 真实宿主集成测试（共 `1,839` 项 100% 通过）**，并在独立开源评测库 [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench) 完成 **`full` 极限小窗（15 题库）** 与 **`long-100k` 100K 大窗（12 题库 / 70 串联长链 / 完整 7 臂含 `billion-context`）** 双工况严格窗口基准评测（含 `328 + 304` 项配对前置自检全过及 `v080-jit-ab-gate` 默认 `jit` A/B 门禁辅证）：

### 1. 极限小窗全套基准（`full` · 15 题库 `P0 + B01–B14` · 6 有效臂 · `--strict-window` · `high`）

> 完整报告：[`docs/benchmarks/v0.8.0-full-small-window/report.md`](docs/benchmarks/v0.8.0-full-small-window/report.md) · 脱敏汇总：[`summary.json`](docs/benchmarks/v0.8.0-full-small-window/summary.json)（总计 `17,325` 请求 / `$109.43` / `328` 自检全过）

| 模型 (`high`) | 排名 & 方案 | 帕累托角色 | 完成率 | 池化均分 / 保持率 | Official-Only 保持率 | 几何 R (累计) | 压缩 / E2E 耗时 | 总费用 | 关键对比 (`dsh-basic` / `v0.7.1`) |
| --- | --- | --- | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| **GPT-6.1 Sol** | **#1 `compaction-weave-v080`** | **★ Frontier (质量领先)** | **99.05%** | **75.12% / 93.83%** | **93.68%** | `2.36×` (`5.06×`) | **96.6 s** / **222.8 s** | **`$13.11`** | vs `dsh-basic`: **8W-6T-0L** (ΔAcc **`+38.65 pp`**, E2E `-22.3%`, 费用 `-11.3%`)；vs `v0.7.1`: 保持 **`+11.21 pp`**, 压缩 **`-53.8%`**, 费用 **`-28.8%`** |
| **GPT-6.1 Sol** | #2 `compaction-weave-v071` | — | 92.89% | 66.23% / 82.62% | 82.20% | `2.23×` (`4.91×`) | 209.4 s / 327.2 s | `$18.42` | 上代对照（17 次容量阻塞 / 4 次超限） |
| **GPT-6.1 Sol** | #3 `naive-summary` | ★ Frontier (高压缩) | 100.00% | 40.09% / 49.60% | 48.40% | **`2.63×`** | 222.2 s / 323.2 s | `$15.00` | 无审计与归档基线 |
| **GPT-6.1 Sol** | #4 `dsh-basic` | —（被支配） | 90.00% | 36.47% / 45.49% | 44.19% | `2.50×` | 197.2 s / 316.0 s | `$20.38` | 官方内置基线 |
| **DeepSeek-V4.1-Flash** | **#1 `compaction-weave-v080`** | **★ Frontier (质量领先)** | **99.05%** | **72.54% / 94.96%** | **94.84%** | `2.79×` (`5.73×`) | **62.8 s** / 105.6 s | `$2.37` | vs `dsh-basic`: **6W-6T-2L** (ΔAcc **`+26.29 pp`**, E2E `-10.1%`, 费用 `+13.0%`)；vs `v0.7.1`: 保持 **`+11.20 pp`**, 压缩 **`-29.5%`**, 费用 **`-7.4%`** |
| **DeepSeek-V4.1-Flash** | #2 `compaction-weave-v071` | — | 89.79% | 63.98% / 83.76% | 83.36% | `2.52×` (`5.56×`) | 89.0 s / 129.6 s | `$2.56` | 上代对照 |
| **DeepSeek-V4.1-Flash** | #3 `dsh-basic` | —（被支配） | 94.28% | 46.24% / 60.54% | 59.58% | `3.24×` | 75.9 s / **101.7 s** | **`$1.99`** | 最低小窗成本，但丢分严重 |
| **DeepSeek-V4.1-Flash** | #4 `naive-summary` | ★ Frontier (高压缩) | 100.00% | 46.14% / 60.40% | 59.43% | **`4.05×`** | 140.8 s / 190.8 s | `$3.08` | 极高单步压缩但质量大幅落后 |

### 2. 100K 大窗长程串联基准（`long-100k` · 12 题库 70 链 · 完整 7 臂 · `100k` `--strict-window`）

> 完整报告：[`docs/benchmarks/v0.8.0-long-100k/report.md`](docs/benchmarks/v0.8.0-long-100k/report.md) · 脱敏汇总：[`summary.json`](docs/benchmarks/v0.8.0-long-100k/summary.json)（`0` 基线缺题 / `98,709` 请求 / `>3.9B` 输入 tokens / `$376.35` / `304` 自检全过）

| 模型 (`high`) | 排名 & 方案 | 帕累托角色 | 完成率 | 池化均分 / 保持率 | Official-Only 保持率 | 几何 R (累计) | 压缩 / E2E 耗时 | 总费用 | 相对 `dsh-basic` & 裸跑 |
| --- | --- | --- | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| **GPT-6.1 Sol** | **#1 `compaction-weave-v080`** | **★ Frontier (质量领先)** | **100.00%** (0 失败) | **80.41% / 98.43%** | **98.37%** | `5.09×` (`7.61×`) | **46.1 s / 1295.4 s (`-4.1%` vs 裸跑)** | `$39.86` | **8W-1T-3L**（ΔAcc **`+21.66 pp`**, E2E `-66.4 s`, 总费 `+20.9%`） |
| **GPT-6.1 Sol** | #2 `naive-summary` | — | 100.00% | 60.39% / 73.93% | 72.98% | `5.33×` (`8.16×`) | 336.5 s / 1577.4 s | `$33.18` | 摘要极其缓慢 |
| **GPT-6.1 Sol** | #3 `dsh-basic` | ★ Frontier (高压缩) | 100.00% | 58.75% / 71.92% | 70.90% | **`6.71×`** | 112.9 s / 1361.9 s | **`$32.96`** | 高压缩参照基线 |
| **GPT-6.1 Sol** | #4 `compaction-weave-v071` `[低于可用线]` | — | 79.51% (18 失败) | 56.44% / 69.08% | 67.96% | `4.46×` | 85.1 s / 1091.6 s | `$30.86` | `v0.7.1` 大跨度阻塞（`v0.8.0` 已清零） |
| **GPT-6.1 Sol** | #6 `billion-context` `[<70%]` | — | 75.37% (20 超限) | 45.10% / 55.20% | 53.58% | `2.57×` | — / 1463.4 s | `$35.55` | `20` 次 `CONTEXT_LENGTH_EXCEEDED` |
| **DeepSeek-V4.1-Flash** | **#1 `compaction-weave-v080`** | **★ Frontier (质量领先)** | **100.00%** (0 失败) | **77.20% / 98.84%** | **`99.14%`（全场唯一 ≥70%）** | `5.13×` (`7.77×`) | **25.2 s / 537.1 s (`-5.0%` vs 裸跑)** | `$3.64` | **8W-1T-3L**（ΔAcc **`+24.16 pp`** / Official **`+25.14 pp`**, 总费 `+18.7%`） |
| **DeepSeek-V4.1-Flash** | #2 `naive-summary` `[<70% Off.]` | ★ Frontier (高压缩) | 100.00% | 55.46% / 71.00% | 69.90% | **`7.16×`** | 67.9 s / 612.5 s | `$3.91` | Official-Only 跌破 70% 可用线 |
| **DeepSeek-V4.1-Flash** | #3 `dsh-basic` `[低于可用线]` | — | 100.00% | 53.04% / 67.91% | 66.69% | `7.14×` | 31.1 s / 534.0 s | **`$3.06`** | 全榜低于 70% 可用线 |
| **DeepSeek-V4.1-Flash** | #4 `compaction-weave-v071` `[低于可用线]` | — | 77.99% (20 失败) | 48.95% / 62.67% | 61.25% | `4.50×` | 35.8 s / 334.0 s | `$2.82` | 多链触发容量拦截 |
| **DeepSeek-V4.1-Flash** | #6 `billion-context` `[<70%]` | — | 78.24% (19 超限) | 41.94% / 53.69% | 51.93% | `2.08×` | — / 730.0 s | `$4.53` | `19` 次 `CONTEXT_LENGTH_EXCEEDED` |

<table>
  <thead>
    <tr>
      <th align="center">极限小窗帕累托前沿 (GPT-6.1 Sol)</th>
      <th align="center">极限小窗帕累托前沿 (DeepSeek-V4.1-Flash)</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center">
        <img src="docs/benchmarks/v0.8.0-full-small-window/charts/pareto-scatter-gpt-6.1-sol.svg" alt="极限小窗帕累托前沿 (GPT-6.1 Sol)" width="440"/>
      </td>
      <td align="center">
        <img src="docs/benchmarks/v0.8.0-full-small-window/charts/pareto-scatter-deepseek-v4.1-flash.svg" alt="极限小窗帕累托前沿 (DeepSeek-V4.1-Flash)" width="440"/>
      </td>
    </tr>
    <tr>
      <td align="center">
        <img src="docs/benchmarks/v0.8.0-long-100k/charts/capability-radar-gpt-6.1-sol.svg" alt="100K 能力维度画像 (GPT-6.1 Sol)" width="440"/>
      </td>
      <td align="center">
        <img src="docs/benchmarks/v0.8.0-long-100k/charts/capability-radar-deepseek-v4.1-flash.svg" alt="100K 能力维度画像 (DeepSeek-V4.1-Flash)" width="440"/>
      </td>
    </tr>
  </tbody>
</table>

- **诚实口径与工程权衡披露**：
  - **100K 大窗费用 vs 保持率权衡**：`v0.8.0` 在 100K 大窗主动保留约 `19.2k–19.6k` 压后上下文（`R ≈ 5.1×`），因此相对极致压到 `~12k` 的 `dsh-basic`（`R ≈ 6.7–7.1×`）多付约 **`+18.7%–20.9%`** 费用，换取 **`+21.7 ~ +25.1 pp`** 的质量代差保持（接近无压缩基线 `98.4%–99.1%`）以及**比未压缩裸跑更快的端到端速度（`-4.1% / -5.0%`）**；DeepSeek 小窗因多轮高准确步数增加（`+39.9%`），总费比 `dsh-basic` 高 `+13.0%`。
  - **基线对齐与边缘异常披露**：极限小窗中 `uncompressed` 在 GPT `B03` 仅完成 `3/5`（`BASELINE_INCOMPLETE`，保持率分母已严格对齐至基线已完成集合）；`v0.8.0` 在极限小窗仍有 `4` 例极端小窗 `B12` 失败（`3` 次 `CONTEXT_LENGTH_EXCEEDED` + `1` 次 `CONTINUATION_TOO_LARGE`）与 `2` 例 `B05` DeepSeek 完成态 `WINDOW_OVERFLOW` 告警（对比 `v0.7.1` `21` 例失败、`dsh-basic` `23` 例失败）。`long-100k` 中 `v0.8.0` **140/140 条长链全部完成（`0` 失败）**，仅 GPT `B06` 出现 `1` 例完成态 `WINDOW_OVERFLOW` 告警（`v0.7.1` 为 `38` 例失败、`billion-context` 为 `39` 例超限失败）。
  - **复现与详细记录**：完整评测台与交互式报告生成器开源于 [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench)；全量逐题库表、雷达图、帕累托图与 JIT A/B 门禁详情见 [测试记录](docs/testing.md)（历史 `v0.7.1` 归档见 [`docs/benchmarks/v0.7.1-full-4arm/report.md`](docs/benchmarks/v0.7.1-full-4arm/report.md)）。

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
