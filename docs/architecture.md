# 工作原理

[简体中文](architecture.md) · [English](en/architecture.md)

面向使用者的完整讲解、数值例子、静态示意图和保证边界见 [压缩原理详解](principles.md)。本页用于代码导航。

## 从历史到下一步

Weave 在 DSH 的会话维护阶段整理上下文。一次压缩按以下顺序执行：

1. 读取当前消息表，测量输入规模（`engine/routing-budget.js` 结合实测返回用量做单向有界 BPE 漂移校准，并对包含式 `cacheReadTokens` 去重防双算）；在开启归档、历史检索工具可用且开启 `observationMaskingEnabled` 时，由滞回 Stage-1（`observation-mask.js` / `microcompact.js`）优先把近期热尾之外超过 4000 字的非报错工具输出存入归档并折叠为首尾预览（在存在前序可压历史且未达非倒挂 `hardWallTokens` 时保护当前未闭合轮次最新未读 `history_search`/`history_read` 结果，必要时由 `engine/fallback-guards.js` `tryOpenTurnToolRescue` 执行“清旧保新”掩码救生），若重新实测空间已降到触发线和目标内则直接结束、免调摘要模型，并附带 `history_read` 回查指针。
2. 仍超水位时由规划期统一决策选出工具调用配对完整且边界合法的历史区间（`engine.js` / `command-compact.js` 对手动 `/compact` 应用统一尾部保留规则及 `--all` 一键全量折叠，并支持 `summary.js` / `summary-budget.js` / `region.js` / `engine/span-commit.js` 落地 ADR-039 零正文思考自愈与 ADR-040 条件性 `flattenToolInputForIsolation` 工具隔离及局部检查点预算）；默认 `sessionMemoryMode: 'jit'`（90% 高水位 + 步末预热）可直接复用兼容预热，否则在保留热尾与压缩目标的前提下，当摘要路由与主对话一致且预算允许时启用 `preservePrefixCache` 原样前缀复用（并在独立紧凑摘要中投影省略无签名 `reasoning` 块）。
3. 从原始消息提取有效要求、近期原话锚点、XML 通道隔离元数据（`source-provenance.js` / `instruction-source.js` / `reference-input.js`：`user` 与 `<untrusted_reference>` / `<channel-provenance>`）和最新工作报告，建立来源引用。
4. 通过 `singleTarget: true`（`CAP03`）向单一主摘要目标请求 v2 四节候选；大段历史可受控分块（`thresholdTokens > 160000` 时应用 48 条用户消息波次封顶），适用容量问题可进入后台分页接续。
5. 由 `checkpoint-compile.js` 统一编译完整检查点并校验结构、要求、进度与双重严格缩小（支持 `cacheDynamicFallback` 正确解包 `SUMMARY_ALL_FAILED`），失败时按需局部重建或触发受控瞬时 Pin 兜底；合格后归档选区原文与附件（`history.js` 同步记录表面序 `firstSurfaceSeq`/`lastSurfaceSeq`），并附上 `History archive: <compactionId>` 指针与涉及文件列表。
6. 核验事务条件，单趟拷贝兼哈希备份并持久化替换，写入成功决定后发布检查点；后续对话从更新后的上下文继续。`v0.8.1` Wave 2D 同步对事务恢复（`engine/recovery.js`）、并发备份锁（`session-backup.js`）、磁盘活性校验（`disk-liveness.js`）、工作区重注入边界（`file-reinject.js`）、线性脱敏与 ReDoS/Unicode 边界（`redact.js`）、审计子句正则边界（`audit/clauses.js`）及策略恢复（`memory-policy.js`）完成安全与故障恢复加固；设置页（`client.js` / `summary-config.js`）支持热编辑 `windowFallback` 与 `windowProviderMap`。

常规多块流程逐块提交，后块失败时前块可能已经完成。分页接续保存已接受页面用于恢复，完整候选通过后才替换主历史。

## 缓存策略

`cache-policy.js` 优先选择最后一个检查点之后的历史区间。已有检查点和保留前缀维持原有内容，只在后面追加新摘要。

选择区间时同时考虑近期对话、摘要输出预算、原话预算、最新工作报告和最小释放空间。以下情况会切换到合并路径：

- 闲置恢复压缩主动关闭增量前缀保留；
- 已达到 `cacheMaxCheckpoints`；
- 新要求修订了旧检查点携带的要求；
- 增量区间无法释放所需空间。

这样把前缀复用与上下文容量放在同一个决策里。服务端实际缓存量从模型返回的 usage 读取，测试记录单独展示压缩后的恢复过程。

## 要求与来源

`memory-policy.js` 在 `0.8.0` 采用 $O(1)$ 倒排索引追踪要求的生效、修订与取消，并从 `source-refs.js` 导入真实 `sourcePartCoordinates` 保证多代压缩坐标严格对齐。近期原话锚点（v2 第 4 节）默认收紧至 `4` 条 / `960` tokens（`6144 B` / `2304 B`），仍有效的早期要求独立保留。

`lib/audit/` 采用 6 层无环子模块组织（`normalize.js` → `numeric.js` → `clauses.js` → `polarity.js` / `provenance.js` → `compaction.js`，由 `audit.js` 聚合重导出），在 `0.8.0` **物理切除自由散文正则闭包并移除 `audit-verifier.js` LLM 二审**后，聚焦确定性机器级红线（开关、`--flag`、精确标量/同族单位、硬极性、`provenance` 来源溯源与 `auditCoverageScope` 范围覆盖）；`audit-fallback.js` 与 `compaction.js` 协同提供受控瞬时 `<pinned-source-rules>` 固定兜底，而极性反转、硬来源冲突与退役约束复燃永久严拦。

> **有界确定性防线契约**：`lib/redact.js` 的凭据/私钥脱敏、`lib/file-reinject.js` 的工作区敏感路径黑名单以及 `lib/audit/*` 的机器级红线审计与溯源校验均为**有界确定性防线**——重点覆盖常见密钥格式、DSH 原生边界及精确参数/极性/溯源约束，有意不追逐脆弱的开放域散文正则启发式。

原始事件号、文本片段和哈希共同标识来源。历史检查点中的生成文字不会成为新的原始要求；下一代压缩仍从经过核验的原始事件恢复依据。

独立的“继续”等低信息原话可以移出检查点。取消上一条时仍按原始用户消息顺序定位，避免因为裁剪改变指代对象。

## 进度与工作报告

`work-report.js` 保存最新工作报告的来源。短报告可随检查点携带原话，长报告保存来源标识，供后续摘要与回查使用。

`progress-facts.js` 基于显式 `key: value` 结构化进度声明与 SHA-256 来源校验跟踪计数、状态、产物路径和 `nextAction`，避免领域词表对普通自然语言的误判。

## 分页接续与重试

完整摘要请求包含源消息、规则、近期原话索引、`<channel-provenance>` 通道隔离声明和工作报告。`summary-budget.js` 按完整请求规划容量，`continuation.js` 在需要时分页生成工作笔记。

每个已接受页面保存来源身份、进度与 `ledgerVersion: 2` 逐页 `callCount` 账本（并发 `summaryConcurrency >= 2` 时启用 Map-Reduce 并行分页、`completedMapPages` 乱序缓冲与多组 Reduce 游标/组哈希持久校验）。重试或恢复时复用匹配的已完成页面，未完成页面继续请求；若断点等待期间策略变更，自动前置续传会以 `CONTINUATION_PENDING_POLICY_CHANGED` 暂停等待显式确认。调用额度、实际发送与未知用量分别记录。

`summary-retry.js` 对超时、断流、空摘要、结构不合格和检查失败进行有限重试（`writeSpan()` 遇到超时与中止异常透传而非误归因成 `ARCHIVE_FAILED`）。常规、预算规划和接续请求均坚持 `singleTarget: true`（`CAP03`，且多目标诊断仅限主目标 `idx === 0` 写入，防止备选目标污染主容量诊断）。`window.js` 统一导出 `lookupProviderWindow`，按 `provider/model` > 适配器声明 > `provider/*` > `windowFallback` 四级锁窗（并对适配器与映射保守取小 `Math.min`），在缺失窗口 metadata 时标记一等状态 `missing-window`。`cache-health.js` 校准缓存命中观测。

## 归档、HMR 单文件打包与提交

归档以消息区间组织，写入前先对凭据脱敏并执行 `32 MiB` 未压缩字节预检，保存原始事件、消息块和工具关系（并在索引记录 `firstSurfaceSeq`/`lastSurfaceSeq`），默认通过 Node.js 24 原生 `zstd` 无损压缩存储。`history-search.js` 与 `history.js` 提供纯 JS BM25F 多字段检索（CJK 双字 + 英文词干 + 子模去冗余 Top-K + 2-hop 关联 + 按 span 失效的有界 LRU 缓存；超过 `8 MiB` 时切换为带全局统计的候选流式归约，且 `order: 'chronological'` 采用精确命中分层聚焦与噪声淘汰并透出 `totalMatches`），`tools.js` 支持 `history_search(queries[])` 最多 `4` 条并行批查、连续回查连击刹车与批量 `history_read({ seqs })`。

事务适配器对经审查的 DSH `0.2.2-rc.1`、`0.2.2-rc.2`、`0.2.2-rc.3` 与 `0.2.3-alpha.2` 宿主方法做指纹核验，按“单趟拷贝兼哈希备份、持久化替换、持久化成功决定、发布”的顺序提交。默认 `strictHostFingerprints: false` 时，确认无未恢复原子日志后平顺降级至公开 `Session.append(replace)` + `sessions.flush()` 安全提交。`state.js` 与 `session-memory.js` 的跨工作线程锁绑定 `threadId`、`(dev, ino)` 与原子 `.reclaim` 门禁，`session-backup.js` 执行排他锁。

## 插件入口与单文件自包含产物

`cordis.patch.yml` 注册配置入口，并让四种 preset 在入口就绪后加载。入口通过 `hasReplaceableEngine` 检查仅在预设内存在 `@deepseek-ai/dsh-compaction-basic` 时才替换压缩引擎与 `/compact` 命令（自带压缩引擎的第三方预设在双模式下均自动退让），并在按会话查询生效引擎时优先校验 `ctx.agentPresets.presetForSession(session)`。

为根治 DSH 插件管理器原地热更新（HMR）并发加载冲突，`scripts/build-bundles.mjs` 将全部内部相对模块打包为双入口单文件自包含 ESM 产物 **`lib/bundle-index.mjs`** 与 **`lib/bundle-engine.mjs`**（由 `package.json` `main` 与 `dsh.engineEntry` 指向，并通过 `scripts/check.mjs` 强制校验 SHA-256 哈希一致）；同时利用 `globalThis[Symbol.for('dsh-compaction-weave.sharedState.v1')]` 在双入口与跨热重载边界之间共享活跃事务、锁与会话忙态。

`client.js`（单文件无外部 ESM 导入、无 `setInterval`）基于 `settings-schema.js` 的元数据驱动声明式渲染设置页（含在设置页与对话 Dock 展示的 `engineActive` 接管冲突横幅与 3 档热保存体验预设）与对话页按需实时进度卡片及 `ReactDOM.createPortal` 兼容转换/接管确认弹窗；`index.js` 通过 `webserver/index-inject` 注入进程级 `x-weave-rpc-token`（`timingSafeEqual` + `hostPeer` / 非 `owner` 角色 `403` 拦截 + 同源校验）；`summary-config.js` 负责读取、校验和保存设置；`command-compact.js` 接入手动命令并兼容无前缀 `rawInput`。

> **第三方记账/审计插件契约（`surfaceOp: replace` vs 原始 JSONL）**：Weave 每次压缩都通过 DSH `surfaceOp: replace` 整表替换可见消息视图（`surface`），而磁盘原始 JSONL 会话日志仍保持只追加（append-only）。因此，统计当前上下文或按轮计费的第三方插件必须订阅 `surface` 变更事件（或读取当前 `surface` 快照），切勿假设历史 JSONL 行与可见窗口 1:1 增量累加，否则会在压缩后出现重复记账或行号错位。

## 代码导航

Run-time 源码共 `94` 个 `lib/**/*.js` 模块（除独立打包的单文件 `client.js` 外，其余 **`93` 个非客户端 ESM 模块**由 `scripts/check.mjs` 强制执行 **`0` 环 DAG** 拓扑校验），以及 `2` 个由 `scripts/build-bundles.mjs` 构建的自包含单文件运行入口（`bundle-index.mjs`、`bundle-engine.mjs`）：

| 目录或模块 | 职责 |
| --- | --- |
| `lib/index.js`、`engine-entry.js`、`hooks.js`、`bundle-*.mjs` | DSH 加载、自动退让、`hostPeer`/RPC 守卫、`hookBus`、跨重载 `globalThis` 共享态与单文件 HMR 自包含入口 |
| `lib/engine.js`、`lib/engine/*.js`（8 模块）、`checkpoint-compile.js`、`idle-compaction.js` | 规划期统一决策、v2/v1 统一检查点编译、Stage-2 边界对齐、断点续传、并发折叠与事务提交 |
| `lib/observation-mask.js`、`tool-preview.js` | 滞回 Stage-1 工具输出归档折叠、Tier-Test/Tier-Build 与 Tier-4 散文/骨架预览 |
| `lib/cache-health.js`、`cache-policy.js`、`window.js`、`region.js`、`date-grounding.js` | 缓存健康校准、前缀复用、四级窗口锁定（含 `provider/*` 与 `missing-window`）、工具配对与日期锚定 |
| `lib/source-provenance.js`、`instruction-source.js`、`reference-input.js` | 宿主通道分类、`<untrusted_reference>` / `<channel-provenance>` XML 隔离 |
| `lib/memory-policy.js`、`source-refs.js`、`lib/audit.js`、`lib/audit/*.js`（6 层模块） | $O(1)$ 要求生命周期、源坐标映射、A1 确定性机器级红线审计与来源校验 |
| `lib/redact.js`、`lib/file-reinject.js` | 统一凭据/线性 PEM 私钥脱敏与压缩后安全文件重注入 |
| `lib/progress-facts.js`、`work-report.js` | 结构化 `key: value` 进度与报告来源 |
| `lib/summary-*.js`、`continuation*.js`、`session-memory.js`、`stage-trace.js` | 真实流计费计数摘要请求、预算、分页、重试、恢复、默认 `jit` 后台预热与内存态原因码归因 |
| `lib/history.js`、`history-search.js`、`attachments.js`、`tools.js` | `zstd` 归档、`writeSpan` 中止透传、BM25F `queries[]` 批查与物理 `[L#]` 切片 `history_*` 工具 |
| `lib/persisted-output.js`、`microcompact.js`、`snip.js`、`context-collapse.js` | 分级溢出拦截、闲置 0-LLM 轻压缩（含 `cwd` 去重）、Snip 急救与上下文折叠 |
| `lib/transaction*.js`、`journal.js`、`state.js`、`session-backup.js`、`bili-conflict.js` | 事务提交、并发锁、会话完整备份与 `billion-context` 兼容迁移 |
| `lib/failure-diagnostics.js`、`audit-reject.js`、`audit-fallback.js`、`reconstruct.js` | 脱敏诊断、`missing-window` / `sourceKind` 透出、受控瞬时 Pin 兜底与确定性行重建 |
| `lib/settings-schema.js`、`summary-config.js`、`client.js` | 设置元表 SSOT、热配置存储与单文件 WebUI |
| `test/` | 离线回归（130 套）与 DSH 宿主集成测试（9 套；旧散文正则测试已归档至 `test/archived-regex/`） |
