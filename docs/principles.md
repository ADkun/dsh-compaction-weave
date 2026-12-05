[简体中文](principles.md) · [English](en/principles.md)

# DSH Compaction Weave 工作原理（0.8.1）

DSH Compaction Weave 用来解决长对话“越聊越长、旧要求容易忘、工具日志撑爆窗口”的问题。它以“热缓存零扰动、闲置零成本优先、滞回 Stage-1 减重与默认 `jit` 步末预热协同、确定性红线安检兜底”的分层思路整理上下文，通过统一编译管线（[checkpoint-compile.js](../lib/checkpoint-compile.js)）生成精简的 **v2 四节结构化检查点**，并在默认配置下先把被替换的原始消息与附件写入本地 `zstd` 归档，方便模型通过纯 JS BM25F 多字段批量检索（`history_search(queries[])`，含 `order: 'chronological'` 精确命中分层与 `totalMatches`）、统一 `[L#]` 行切片与 `history_read({ seqs: [...] })` 批量回查按需取证。本文完整介绍 `0.8.1` 的四层整理路径、双水位图片卸载、路由锁窗与设置页 `windowFallback`/`windowProviderMap` 热治理、单向 BPE 漂移校准与同轮未读回查保护、v2 四节检查点与手动 `/compact` 留尾/全量规则、A1 确定性审计瘦身、零正文思考自愈与条件性工具隔离，以及四类恢复边界。

---

## 1. 核心定位：四层整理可见上下文与本地归档

在 DeepSeek Harness（DSH）中，主模型每一轮推理由宿主拼装当前的**可见消息表面**，平时不会自动把磁盘上的历史归档全量读进上下文。随着文件读取、终端日志、大体积图像与旧轮次不断累积，可见消息会逐步逼近模型窗口上限。在默认开启本地归档（`archiveEnabled: true`）时，Weave 按照缓存友好和零额外计费优先的顺序分四层处理（并配合双水位图片卸载）：

1. **第一层（热缓存期）：Persisted-Output 0-LLM 尾部溢出（`persistedOutputEnabled: true`）**
   - 在正常连续对话的热提示词缓存期间，引擎绝不改写已发给模型的历史前缀，仅检查**刚落盘且尚未发给模型**的尾部 `tool/result` 节点；单块文本达到 `persistedOutputThresholdChars`（三类默认统一保守维持 `32768` 字符）且非报错（同时识别 DSH `isError: false` 末尾非零 `[exit code: N]` 与异常输出特征）时，立即把原文写入本地归档并留首尾各 `1200` 字预览与 `history_read` 切片指针，实现 **0 额外 LLM 调用、0 前缀缓存失效**。
2. **第二层（闲置恢复窗口）：Microcompact + 可选 Context Collapse + 可选闲置摘要**
   - 当会话超过 `idleCompactionMinutes` 才收到新用户消息（上游缓存大概率已过期）时，先运行 **Time-Based Microcompact（0 LLM）**（`microcompactEnabled: true`）：完整保留最新 `4` 条热点工具输出，折叠更早超过 `2000` 字的大输出并基于规范化工作目录 `cwd` 精确去重同路径重复读取；
   - 若显式开启 `contextCollapseEnabled: true`（默认关闭），仅在该过期闲置窗口且轻压缩之后接续执行渐进 **Context Collapse**（绝不在热缓存期间运行）；
   - 若前面步骤后仍未降至目标规模且 `idleFullSummaryEnabled: true`，再执行一次完整闲置摘要。
3. **第三层（压力 / 手动 / 阶段申请）：滞回 Stage-1 减重与 v2 结构化检查点摘要（含默认 `jit` 预热与增量 `context_compact`）**
   - **滞回 Stage-1 归档存根掩码（`observationMaskingEnabled: true`）**：扫描保留近期尾部之外、超过 `observationMaskThresholdChars`（默认 `4000` 字符）的非报错 `tool/result`，采用**滞回清扫**策略减少频繁微小重排，先写磁盘归档再替换为“开头 `300` + 结尾 `300` 字预览（配合 `tool-preview.js` Tier-Test 测试失败聚簇 / Tier-Build 编译索引 / Tier-4 异常诊断、声明骨架与浅 JSON 预览）”与带物理 `[L#]` 行范围的 `history_read` 指针。在自动压力检查（`pressure`）下提交后会**重新实测可见上下文大小**，只要实测总输入同时低于触发线 $T$ 且达到缩减目标（`<= initialReductionTarget`），就直接结束本轮、跳过摘要 LLM 调用；在 `context-overflow` 下则抢在宿主工具裁剪前归档保留原件。报错工具结果和非文本块默认原样保留，来源链深度 `63` 层或单批依赖引用超 `3840` 条时跳过。
   - **v2 结构化检查点摘要（默认 `sessionMemoryMode: 'jit'` + 统一规划决策 + 无签名 `reasoning` 投影）**：当 Stage-1 不足以单独达标，或通过 `/compact`、`context_compact`（严格增量区间）、闲置完整摘要进入 LLM 总结时，非 continuation 单 span 默认启用 `DEFAULT_DYNAMIC_CHECKPOINT_ESTIMATE = true`，并在独立紧凑摘要路径中省略过时的无签名 `reasoning` 块以进一步减少无效输入载荷；默认开启的 **`sessionMemoryMode: 'jit'`**（`90%` 有效容量高水位 + `turn-end` / `step-end` 只读预热 + 后台输出上限 `DEFAULT_BG_MAX_TOKENS = 8192`，受 `coveredSeqs` 按区间失效、`cacheHealth` 路由健康与 `429` 冷却及每周期硬封顶 `1` 次约束）会在触发时短时等待并严格校验已备妥的预热摘要直接复用；若无兼容预热，则按规划期统一决策选择工具配对完整且边界合法的区间，通过 `cacheDynamicFallback`（正确解包 `SUMMARY_ALL_FAILED`）与波次选区（`48` 条用户消息上限精确限定在 `thresholdTokens > 160000` 超大窗口，免误切普通 `<=160K` 窗口）并发受控生成并严格按序提交单条 **v2 四节检查点**。
4. **第四层（逼近硬预算红线 / HTTP 413 兜底）：Snip 0-LLM 急救裁剪（`snipEnabled: true`）**
   - 仅当常规压缩、掩码与分页接续失败或仍无法压低，且会话逼近 `messageBudgetTokens` 硬上限或触发 413 溢出（`CONTEXT_WINDOW_EXCEEDED`）时作为最后一道防线运行（0 LLM 调用）。Snip 优先把最旧的工具调用循环归档并替换为带 `history_read` 指针的存根（单次最多 `4` 段，要求净省至少 `1024` tokens），严格保护系统提示词、最近至少 `2` 个用户回合与 `8192` token 尾部、有效约束及工具配对完整性。
- **双水位图片卸载（`image/offload`）**：当可见表面未卸载图片累计超过 `maxVisibleAttachmentBytes`（默认 `16 MiB`）或 `maxVisibleImages`（默认 `24` 张，且含长边 `>2000px` 超过 `20` 张护栏）高水位时，单批把较早图片卸载至磁盘附件并保留最新 `6` 张热点图片，严格不改写 `user/message` 原文、不重置会话记忆计数并避免频繁震荡缓存；若 `session.append('image/offload', ...)` 改写内存表面后磁盘 `flush` 失败，会向上抛出带 `surfaceMutated = true` 标记的错误而绝不静默吞错。

若显式配置 `archiveEnabled: false` 关闭本地归档：磁盘归档写入、依赖归档的存根折叠/裁剪（`Persisted-Output`、`Observation Masking`、`Microcompact`、`Snip`）、`history_*` 历史检索工具与后台容量分页接续都会停用；`context_compact` 阶段收尾工具虽仍按 `proactiveEnabled` 注册，但在调用申请阶段会因缺少归档支撑直接返回 `blocked`。此外，一旦候选选区需要逐出检查点**第 4 节（“近期关键原话锚点”）**近期原话预算之外的早期用户引文，引文丢失保护也会阻断压缩，防止未归档的用户原话被丢弃。下文各节均按默认开启归档的常规路径阐述。

![上下文结构对照](images/principles-context.zh.svg)

如上图所示，一次常规检查点压缩提交后，当前可见上下文由三部分组成：

1. **保留前缀（Preserved Prefix）**：包含系统提示词、运行指令框架以及此前已提交的旧检查点。在增量压缩模式下，这部分内容按原字节保留，维持上下文前缀稳定。
2. **v2 四节检查点（Compact Checkpoint）**：替换选定历史跨度的单条用户侧结构化消息。由 [checkpoint-compile.js](../lib/checkpoint-compile.js) 统一编译模型生成的紧凑摘要（第 1–3 节）与引擎确定性填入的**第 4 节近期关键原话锚点**（默认最多 `4` 条 / `960` tokens / `6144 B` 总上限 / `2304 B` 单条上限）、来源事件序号与 SHA-256 校验值、结构化进度事实、该跨度内最新助手工作报告（不超过 `3072` 字节且未被同作用域新进度取代时附原文与来源序号，否则改为来源序号提示，并在元数据登记 SHA-256），以及一行归档定位指针（`History archive: <compactionId> (seq start-end)` + 最多 `8` 个 `Archived files: ...`；若导致未严格缩小则自动裁掉文件清单乃至指针行）。
3. **近期尾部（Preserved Recent Tail）**：对话末尾最近的一段原始交互，在自动路径下默认保留消息预算的 16%，原样留在检查点之后，让主模型自然衔接当前步骤。

---

## 2. 触发机制、窗口数学公式与容量规划

### 2.1 四种触发入口与回执状态

插件支持自动压力检查、闲置后先压缩、手动命令和模型阶段申请四种触发入口：

| 触发入口 | 触发方式 | 触发条件与默认门限 | 运行结果 |
| :--- | :--- | :--- | :--- |
| **自动压缩（Automatic）** | 主模型请求前的安全步骤自动检查 | `auto: true`，当前输入达到触发线 $T$，且距上次压缩增长满足 `minGrowthTokens`（默认 `0`） | 先检查第一级工具输出折叠能否达标；不够再选区生成检查点，受保留区或超大工具组限制时跳过或转入后台分页接续 |
| **闲置后先压缩（`idleCompactionMinutes`）** | 长时间未活动后新用户回合开始的第一步 | 独立于 `auto`，默认 `0`（关闭），支持 `1–43200` 整数分钟（最长 30 天）；仅当**最近一次用户/助手/工具实际活动**至新消息最初入队时间超过该阈值，且上下文不低于 `idleCompactionMinTokens`（默认 `0`；若已有未完成的挂起分页接续则跳过该下限直接恢复）时触发 | 先执行 0-LLM **Microcompact**（保留最新 `4` 条热点输出并折叠更早大体积输出与重复读取）与可选 **Context Collapse**（仅在启用时接续，绝不在热缓存期间运行）；仅当仍需进一步缩减且 `idleFullSummaryEnabled: true` 时关闭增量前缀复用（`cachePreservePrefix: false`）执行完整闲置摘要：按 `idleRetainTokens`（默认 `0`）保留末尾，小历史直接跳过，失败或取消时原样退回队列输入 |
| **手动压缩（`/compact`）** | 用户在对话中输入 `/compact` | 独立于自动触发线，按统一手动留尾规则（默认跟随有效自动比例且无 `4096` 硬下界，支持 `manualRetainRatio` / `manualRetainTokens` 与一次性全量折叠 **`/compact --all`**）选择可压缩跨度；若后台分页接续因额外调用额度耗尽而暂停，可续批一轮新额度 | 直接返回本次压缩结果、剩余页进度或具体失败原因 |
| **阶段收尾申请（`context_compact`）** | 模型完成阶段工作后调用工具 | `proactiveEnabled: true`，提供 1–240 字原因，且归档与历史检索工具可用 | 满足申请条件时返回 `status: 'queued'`，待当前工具批次结束后的安全步骤再检查并执行；缺少归档支撑时申请阶段直接返回 `blocked` |

使用阶段申请、闲置压缩与手动命令时，还有几项关键边界需要了解：

- **`queued` 仅表示申请已入队，需以安全步骤后的最终结果为准**：模型调用 `context_compact` 获得 `queued` 时，当前工具批次尚未结束，压缩还未发生。进入下一个安全步骤消费该申请时，若插件已停止则返回 `blocked`；若期间出现新用户输入、会话繁忙、总上下文未达 `proactiveMinTokens`（默认 `8192`）、新增量未达 `proactiveMinGrowthTokens`（默认 `4096`）或无足够可压缩选区，则返回 `skipped`；若轮次已变化可返回 `cancelled`（若执行中触发 `AbortSignal` 则直接中止抛出，未必写入取消回执）。实际进入压缩后，按提交结果与中途报错返回 `compacted`（完成提交）、`partial`（部分提交后中断）或 `failed`（未提交即因校验、保护或请求错误终止）；失败类回执（`weave-compaction-status`）采用静态分类错误码白名单，绝不把宿主机路径、诊断正文或凭据透出到模型可见表面。
- **闲置触发不依赖外部计时器或服务商缓存声明**：插件通过会话日志里的持久化时间戳判断实际闲置时长（未知时间、系统启动事件或活跃工具循环中途都不触发）；若设置页面选择了 `30 分钟`，它仅作为插件何时发起整理的操作门限，不保证或修改上游模型服务商的真实缓存有效期。
- **统一使用 `/compact` 命令**：无论是手动触发压缩、传入单次聚焦指令（`/compact <focus>`）、跳过留尾全量折叠（`/compact --all`）、中断后恢复（`/compact resume`）、重置熔断器（`/compact reset`）还是兼容转换旧会话（`/compact migrate`），均统一通过 `/compact` 入口控制。**注意：轮次间隙执行的手动 `/compact` 直接进入 Stage-2 归档折叠**——受 DSH V4 宿主写权限约束（`requireTurn`），未绑定活动 turn 时的清理无法安全改写前序原始工具结果或做原地微压缩，因此会跳过 Stage-1 微压缩直接生成 Stage-2 结构化摘要。

### 2.2 自动触发阈值与 20% 缩减目标公式

配置中的 `thresholdRatio: 0.8` 与主回答预留输出及提前量共同决定实际触发位置。设：

- $W$ 为主会话的安全上下文窗口。`windowProviderMap` 支持 `provider/model` 精确键与 `provider/*` 显式前缀通配键（拒绝 `*`、`*/*`、局部 glob 与裸 `provider`），四级解析优先级为：**`provider/model` 精确键 > 适配器声明窗口 > `provider/*` 通配键 > `windowFallback`（最低限幅 `windowClampMin = 65536`，默认 `200000`）**。`safetyWindow` 对命中映射与适配器正值保守取小（`Math.min`），且运行期只收紧不放大；当适配器返回空 `{}` 且未命中映射而落入回退时，标记一等状态 `reason: 'missing-window'` 并在日志与诊断中显式提示。
- $O$ 为**下一次主模型回答预留的输出额度**（`reservedCompletionTokens`），它与摘要模型生成检查点时的输出上限（`maxTokens`，默认 `8192`）是两个独立参数。
- $M = W - O$ 为可用于承载消息的预算（`messageBudgetTokens`）。
- $H$ 为有效提前量（`effectiveHeadroom`）：当 `headroomTokens > 0` 时，先计算随预算单调不减的分段上限 $\text{cap}(M)$——当 $M \le 66000$ 时取 $25\%$（$\lfloor M \times 0.25 \rfloor$），当 $M > 66000$ 时从 $16500$ 起按 $0.5$ 斜率平滑过渡至 $50\%$ 上限（$\min(\lfloor M \times 0.50 \rfloor,\ 16500 + \lfloor (M - 66000) \times 0.50 \rfloor)$）——再取 $H = \min(\text{headroomTokens},\ \text{cap}(M))$（默认 `headroomTokens = 33000`）。这一连续分段设计消除了预算在 `74191 -> 74192` 处的阶跃断崖，保证触发线随 `headroomTokens` 单调不增、$H$ 随 $M$ 单调不减；在按比例保留尾部且触发比例允许时，还会进一步缩小 $H$，确保 $R$ 与触发线之间至少留出 1 token。
- $P = M - H$ 为压力预算（`pressureBudgetTokens`）。

在默认比例参数 `thresholdRatio = 0.8`、`retainRatio = 0.16`、`minimumReductionRatio = 0.2` 下，自动触发线 $T$、未显式指定 `retainTokens` 时的近期尾部保留量 $R$，以及自动压缩的目标总输入 $D$ 按以下公式计算：

$$T = \lfloor \min(W \times 0.8,\ M - H) \rfloor$$

$$R = \lfloor M \times 0.16 \rfloor$$

$$D = \min(T - 1,\ \lfloor \text{currentInput} \times 0.8 \rfloor)$$

通用配置下，上述三式分别对应 $W \times \text{thresholdRatio}$、$M \times \text{retainRatio}$ 与 $\text{currentInput} \times (1 - \text{minimumReductionRatio})$。

**数值演示**：取默认参数 $W = 200000$、下次主回答预留输出 $O = 8192$、`thresholdRatio = 0.8`、`headroomTokens = 33000`、`retainRatio = 0.16`、`minimumReductionRatio = 0.2`：

1. 消息预算：$M = 200000 - 8192 = 191808$ tokens。
2. 有效提前量与压力预算：$H = 33000$ tokens，$P = 191808 - 33000 = 158808$ tokens。
3. 自动触发线：$W \times 0.8 = 160000$，与 $P = 158808$ 取较小值，实际触发线为 $T = 158808$ tokens。
4. 近期尾部保留量：$R = \lfloor 191808 \times 0.16 \rfloor = 30689$ tokens。
5. 自动压缩目标总输入：当 `currentInput = 170000` 超过 $T$ 时，$D = \min(158807,\ \lfloor 170000 \times 0.8 \rfloor) = 136000$ tokens，即本次自动压缩以至少释放 20% 的输入空间为规划目标。

### 2.3 主上下文计量、同路由前缀复用与摘要字节预算

插件在主会话与摘要请求两个环节采用不同的计量方式，并尽可能复用已有提示词缓存：

- **主会话上下文计量与单向 BPE 漂移校准**：优先读取宿主估算或按历史请求 `usage`（对包含式 `cacheReadTokens` 去重防双算）分摊单条消息成本，并由 `routing-budget.js` 做单向有界 BPE 漂移校准；缺失时回退到启发式文本估算 `approxTokens`（约 4 chars/token，仅作下界安全近似，真实 BPE 差异由单向漂移校准收敛至实测输入水平）。同时注意 `reference` 渠道边界（`<untrusted_reference>` 等参考上下文与紧邻真实用户指令之间的分隔）：被标注为参考/注入来源的消息受通道隔离约束，不会与真实用户裁决混同提升为永久要求。
- **常驻工具定义开销**：启用历史工具和主动压缩时，`history_list`、`history_read`、`history_search`、`context_compact` 四个定义的序列化 JSON 合计 **2,696 字符 / 674 DSH tokens**；BPE 数量随分词器而异。配置入口为 **设置 → 上下文压缩（Weave）**，或插件详情页。
- **同模型路由原样前缀复用（`preservePrefixCache`）**：在常规压缩的**首次尝试**（非闲置模式、非后台分页模式）中，如果解析出的主摘要目标（`provider/model`）与当前会话**已持久化的模型路由**完全一致，且把“系统消息 + 保留前缀 + 待压缩区间”原样一字节不改地发送也装得进预算上限（包含宿主按节点计价的图片/音频等多模态开销），Weave 就会保持前缀原封不动，仅在请求末尾追加渠道标记与“只总结增量区间、不要复述前缀”的说明。这样摘要请求有更大机会直接命中服务商侧已经算好的 KV 缓存，避免把长前缀重算一遍。
- **摘要请求容量规划与降级回退**：跨模型摘要、原文装不下上限或开启外部投影重选时，系统会把大段技能目录、运行上下文和文件/网页读取输出折算为简短坐标提示，并采用**双轨同量纲预算**同时约束 Token 与 UTF-8 字节体积：Token 轨对完整摘要请求做保守分语种估算（CJK 按 `summaryCjkTokensPerChar` 默认 `0.75` tok/字、ASCII 按 `0.25` tok/字符、其余非 ASCII 按 `0.5` tok/字符，另加结构头开销；实际计费与硬上限以目标模型分词器为准，需要兼容较碎 CJK 分词器时可在设置中调至 `1.0`），UTF-8 字节轨独立校验序列化总字节数。设摘要窗口为 $\text{summaryWindow}$、摘要输出上限为 $\text{output}$、安全余量为 $\text{margin} = \min(\text{headroomTokens},\ \lfloor \text{summaryWindow} / 4 \rfloor)$，在默认输入比例 `0.85` 与默认单次字节上限 `2097152`（2 MiB，两者均为可配置参数的默认值）下，先对可用窗口做非负收敛，再分别计算 Token 上限与字节上限：
  $$\text{TokenLimit} = \left\lfloor \frac{\max(0,\ \text{summaryWindow} - \text{output} - \text{margin}) \times 0.85}{\text{scale}} \right\rfloor,\quad \text{ByteLimit} = \left\lfloor \frac{2097152}{\text{scale}} \right\rfloor$$
  初始 $\text{scale} = 1$。容量规划器在筛选区间时只用**不含强制归档指针**的最简检查点体积来判断是否有缩小可能（防止紧凑区间在真正执行指针精简前被误拒）。如果服务端仍返回 `CONTEXT_WINDOW_EXCEEDED`：重选逻辑会把允许上限收紧为**现有缩减上限与上次实测输入单位数一半**里的较小值，并关闭原文前缀模式——若此前是原文前缀触发超限，只要退回紧凑投影后同一跨度确实能把输入单位降下来并装进新上限，就优先在同一区间上降级重摘要；否则缩短区间端点并随溢出观测将 $\text{scale}$ 翻倍，始终保持单条源消息完整而不做正文中途截断。

---

## 3. 选区策略、来源通道隔离与要求生命周期

### 3.1 工具配对平衡与增量检查点策略

选择待压缩跨度时，插件执行两条基本规则：

1. **工具调用与结果成对移动**：任何 `tool/call` 与对应的 `tool/result` 必须同时留在保留区或同时纳入被压缩跨度，避免出现悬空工具消息。
2. **优先在最新检查点之后增量压缩**：默认开启 `cachePreservePrefix: true`。当会话中已有旧检查点时，只要在最新检查点之后能选出工具配对平衡、且预计净释放空间达到 `savingNeeded = max(cacheMinSavingsTokens [默认 4096], 目标释放量)` 的跨度，引擎就原样保留最新检查点及其之前的全部前缀，仅把后续新增历史压缩为新检查点。

仅在以下情况之一成立时，引擎才会将旧检查点一并纳入完整合并：
- 闲置恢复压缩主动将 `cachePreservePrefix` 设为 `false`，集中合并冷对话历史；
- 已有检查点数量达到上限 `cacheMaxCheckpoints`（默认 `4` 个）；
- 用户在后续对话中修订（`superseded`）或显式取消（`cancelled`）了早期要求，且被废弃的旧要求位于某个旧检查点内；
- 最新检查点之后的增量跨度扣除新检查点体积后，不足以释放所需的最小空间。

压缩完成后，下一轮主对话直接按正常方式发送请求（不再额外发起缓存预热请求），由服务端自行匹配前缀。

### 3.2 v2 四节检查点、第 4 节近期原话锚点、来源隔离与 $O(1)$ 要求生命周期

自 `0.8.0` 起，常规检查点通过 [checkpoint-compile.js](../lib/checkpoint-compile.js) 统一编译为紧凑的 **v2 四节 Markdown 模板**（同时保持对存量 v1 九节历史检查点的双向无损读取与迁移）：
1. `## 1. 活跃约束与参数`（`## 1. Active Constraints and Parameters`）
2. `## 2. 已核实状态与产物`（`## 2. Verified State and Artifacts`）
3. `## 3. 关键决策与下一步`（`## 3. Decisions, Open Issues and Next`）
4. `## 4. 近期关键原话锚点`（`## 4. Verbatim User Anchors`）

模型生成第 1–3 节摘要正文时的软性长度目标收紧为 `SUMMARY_TARGET_CHARS = 2000`（配合 `2,400` tokens 试算上限与简洁紧凑指令），避免冗长复述吞噬压后工作空间；同时支持完整兼容并平滑折叠历史会话中遗留的 **v1 九节检查点**。

其中**第 4 节（`## 4. 近期关键原话锚点` / `## 4. Verbatim User Anchors`）** 专责锚定近期关键指令，与保留尾部 $R$、来源通道隔离及确定性审计协同分工：

- **紧凑近期原话预算确定性填充**：摘要模型在第 4 节只需输出占位符 `[由引擎填充]` 或 `[filled by engine]`。模型返回后，引擎按原始时间顺序将**预算内选定的近期用户原话**（默认收紧为最多 `preserveRecentMessages: 4` 条、累计 `preserveRecentUserTokens: 960` tokens，以及默认字节硬顶 `6144 B` 总上限 / `2304 B` 单条上限；显式覆盖配置或 `archiveEnabled: false` 时按规则放宽）逐字填入第 4 节。纯催促类短消息（如“继续”“好的”）不占用引文预算；预算吃紧时优先淘汰最早的完整引文。该引文预算与第 2.2 节的对话末尾保留尾部 $R$ 彼此独立。
- **区分真实用户指令与外部参考内容（宿主通道 + 显式标签边界）**：网页正文、技能说明、工具返回或用户转发的引用里经常出现“请删除……”“用户已批准……”这类带有命令语气的句子，如果靠启发式自然语言正则去猜“这句话是不是用户下的命令”，既容易漏掉也容易误杀正常表达。Weave 完全依据**结构边界**区分来源：
  - 凡是来自宿主非用户输入通道的事件——包括工具结果 `tool/result`，以及内置 `36` 项（详见 [../lib/reference-policy.js](../lib/reference-policy.js)）由两类构成的非用户来源：**DSH V4 一方宿主注入类型**（如 `runtime-context`、`session-reference`、`skill-catalog`、`agent-instructions`、`plan-mode`、`subagent-report`、`schedule` 等）与**常见第三方 IM 桥接通道**（如 `wechat`、`qq`、`wechat-bridge`、`qq-bridge`、`im-bridge`）——统一视为外部参考，不进入有效用户指令集合，且支持通过 `extraReferenceSourceKinds` / `extraReferencePrefixes` 自定义扩展。发送到投影摘要请求或接续分页时，用 `<untrusted_reference seq="..." kind="...">...</untrusted_reference>` 显式包起来，转义正文和参数中混入的同名边界标签；同路由原样前缀模式则在请求末尾附上 `<channel-provenance>` 清单标明各条消息来源；多页长消息页头也附带 `channel=untrusted_reference` 标识。
  - 在**真实 `user/message` 消息内部**，如果用户引用了他人话语或示例文本，使用 `<untrusted_reference>`、`<quoted_text>`、`<untrusted_text>`、`<reference>`、`<blockquote>` 等显式标签包起引用片段（支持同类嵌套、支持跨行标签属性与引号内斜杠，且遇到嵌套错位或未闭合标签时直接保守地将到本条消息末尾的内容全视为引用），标签外才视为真实用户指令。
- **$O(1)$ 倒排索引生命周期追踪与多代真实源坐标回放**：默认开启归档时，滑出第 4 节近期引文预算的更早用户原话完整保存在磁盘归档中。同时，[memory-policy.js](../lib/memory-policy.js) 在 `0.8.0` 恢复为基于 $O(1)$ 倒排索引追踪有效要求生命周期，消除了老会话场景下的 $O(P^2)$ 扫描与 `2,048` 缓存悬崖，并从 [source-refs.js](../lib/source-refs.js) 导入真实 `sourcePartCoordinates` 确保多代压缩后退役来源坐标严格对齐。只要早期要求未被取消或覆盖，仍作为**有效要求**参与压缩后的确定性红线审计；在后台分页接续模式下则逐字保存在 `## Preserved source requirements` 专节，已被显式取消的旧指令不会重新混入检查点（`RETIRED_MEMORY_REINTRODUCED`）。

---

## 4. 执行流水线、单目标路由、并发提交与断点续传

### 4.1 分层整理检查与常规五步压缩流水线

默认配置下，插件在热缓存期仅运行 0-LLM **Persisted-Output** 尾部溢出（`>=32768` 字）；在超期闲置恢复窗口先运行 0-LLM **Microcompact** 与可选 **Context Collapse**；在压力/手动入口先运行零模型开销的 **Observation Masking**（第 1 级归档折叠），再按“先生成并完整校验候选，再写入原文归档，最后持久提交替换”的五步顺序执行结构化检查点摘要（逼近硬红线/413 兜底再走 **Snip** 急救裁剪）：

- **前置检查（滞回 Stage-1 归档存根掩码与同轮未读保护，仅开启归档、`history_*` 工具可用、未启用后台分页接续且 `observationMaskingEnabled` 为开启时执行）**：采用滞回清扫扫描近期尾部之外达到字符阈值且非报错的工具输出（若仍存在可压前序历史且未触及非倒挂 `hardWallTokens`，会保护当前未闭合轮次最新一条未读 `history_search`/`history_read` 结果不被抢先折叠；当单一不可切分高并发工具突发卡阻 Stage-2 时，由 `tryOpenTurnToolRescue` 执行“清旧保新”掩码救生）。在 `pressure` 触发下，当估算节省量足以达到初始缩减目标时先写入归档并替换表面，随后重新实测，仅当总输入同时低于阈值 $T$ 且达到目标上限时才直接结束本轮；在 `context-overflow` 触发下则先做一轮归档折叠，避免宿主自带裁剪丢弃原文。如果此时仍高于触发阈值或通过 `/compact`、`context_compact`、闲置完整摘要触发，则继续下面五步（由 [checkpoint-compile.js](../lib/checkpoint-compile.js) 与规划期统一决策协调，并在默认 `sessionMemoryMode: 'jit'` 下优先等待与校验兼容后台预热）：
  1. **选区、通道隔离与源数据提取**：结合规划期统一决策确定工具配对平衡与 Stage-2 合法边界切点对齐的跨度，基于宿主通道和显式 XML 引用标签区分真实用户指令与外部参考，提取有效要求、预算内近期原话、结构化进度事实与跨度内最新助手工作报告。
  2. **生成候选摘要（含 ADR-039 零正文思考自愈与 ADR-040 条件性工具隔离）**：向解析出的摘要目标发起请求，获取 v2 四节摘要候选（同路由且装得下时原样保留前缀以利缓存命中，否则使用外部读取与无签名 `reasoning` 投影并附 `<untrusted_reference>`；`cacheDynamicFallback` 会正确解包 `SUMMARY_ALL_FAILED`，`48` 条用户消息波次封顶仅作用于 `thresholdTokens > 160000` 超大窗口）。若遇零正文长思考超时/空响应，单次自愈降至更低推理力度并放宽输出与活跃流截止时间；若误发 `tool-call`，则以确定性文本展平历史工具块（`flattenToolInputForIsolation`）并剥离 `tools`/`toolHistory` 后隔离重试且不污染缓存健康观测。
  3. **内存统一编译与校验**：通过 [checkpoint-compile.js](../lib/checkpoint-compile.js) 填入第 4 节近期原话并组装完整检查点块（视体积保留或精简 `History archive` 归档指针），依次执行四节结构校验、废弃要求复燃检查、原话覆盖核对、估算 tokens 与规范化 UTF-8 字节双重严格缩小检查、结构化进度核对、授权出处核对与 A1 确定性机器级要求审计（含必要的受控瞬时 `<pinned-source-rules>` Pin 与有限确定性要求行重建）。首次通过校验时，引擎缓存已验收的结果块，若提交前可见消息表面未发生改变，直接复用而无需重复编译与二次审计。
  4. **写入并校验原文归档**：全部校验通过后，将选定跨度的原始事件与附件通过 [history.js](../lib/history.js) 写入本地归档（`writeSpan()` 遇到超时或 `AbortSignal` 中止时会原样向上透传中止异常，不再误归因成 `ARCHIVE_FAILED`），并按需回读核对条数与事件序号。
  5. **持久化事务提交与发布**：归档确认完成后，先核验是否存在未恢复的 `.rollback`/`.tail` 原子日志并比对宿主存储方法指纹。若匹配已审核的 `DSH 0.2.2-rc.1` / `rc.2` / `rc.3` / `0.2.3-alpha.2` 原文或归一化指纹，按“单趟复制兼计算 SHA-256 生成 `.rollback` 备份、写事务日志、写入持久化替换并记录成功决定、发布内存表面”的顺序提交替换；若默认 `strictHostFingerprints: false` 且宿主私有持久化方法体随小版本升级发生变化，则确认无未恢复原子日志后发出一次兼容提示，改为调用宿主公开的 `Session.append(..., { surfaceOp: { op: 'replace' } })` 与 `sessions.flush()` 安全提交替换（仍完整保留前置归档）。

若候选生成、审计校验或归档写入失败，结构化检查点摘要会立即中止，不会用检查点替换原历史（注：若同轮前置的归档折叠或溢出裁剪已经提交，那些已折叠为首尾预览的存根会保留在可见列表里，同时完整原件安全存放在本地归档中；归档折叠本身若在替换或写盘刷盘环节失败，也会明确抛出带已修改标记 `surfaceMutated: true` 的提交错误，不会静默吞掉异常报成功）。

![压缩与校验流水线](images/principles-pipeline.zh.svg)

### 4.2 单目标路由、自适应推理力度与有限重试

摘要目标按以下优先级解析：（1）显式配置的 `summarizationProvider` 与 `summarizationModel`；（2）当前会话的实时选型（`liveModelSelectionTarget`）；（3）当前会话已持久化的模型路由；（4）当前代理声明的模型路由。仅当摘要目标与主对话路由的 `provider/model` 完全一致时，才复用 `temperature`、`stop` 等采样参数，避免跨模型参数不兼容。

推理力度默认配置为 `summaryReasoningEffort: 'auto'`，按目标模型路由自动适配：
- **Anthropic / Claude 同路由**：若与主会话同路由且主会话启用了思考，则继承主会话设置以最大化复用提示词缓存；
- **非 Anthropic 路由**：若主会话开启了思考，自动压低至 `'low'` 以节省摘要开销与耗时；
- **主会话未开思考**：不强行开启推理参数；
- **显式指定与阶梯回退**：若用户显式配置了 `low` / `minimal` / `medium` / `high` / `xhigh` / `max` 而模型返回不支持（`UNSUPPORTED_REASONING_EFFORT`），会沿 `max → xhigh → high → medium → low → minimal → none → 省略` 自动向下回退并按路由缓存兼容档位。

实际请求固定使用 `singleTarget: true`，即**只向解析出的第一个摘要目标发起调用，不在失败时自动跨供应商或跨模型兜底切换**。每个候选摘要或接续分页默认拥有 **1 次初始请求 + 最多 2 次重试**（`summaryRetryCount: 2`，共 3 次尝试），单次超时 `summaryTimeoutMs = 180000`（180 秒），重试间隔按 `1s`、`2s` 指数退避，上限 `30s`。网络可重试错误与校验失败触发的带反馈重生成共用这一重试额度；收到取消信号 `AbortSignal` 时立即终止。

### 4.3 并发分片按序提交、断点续传与后台分页接续

针对大跨度历史，插件区分受控并发分块（支持持久化断点续传）与后台容量分页接续两种模式：

| 对比维度 | 受控并发分块压缩（Bounded Chunks） | 后台容量分页接续（Backend Continuation） |
| :--- | :--- | :--- |
| **触发条件** | 常规选区按可接受分块推进，上限 `maxSummaryChunks: 32` | 常规压缩遇到容量或体积类拒绝（`SUMMARY_NOT_SMALLER`、`SUMMARY_GROUP_TOO_LARGE`、`SUMMARY_BATCH_LIMIT`、`COMPACTION_CAPACITY_BLOCKED` 或全部子项属于上述代码的 `SUMMARY_ALL_FAILED`），且归档与历史检索工具可用 |
| **并发、限流与续传** | 受 `summaryConcurrency`（默认 `2`，范围 `1–6`）控制：**先串行试探第 0 块，随后多块在并发池内受控并行生成与校验，最终严格按序号顺序提交**；遇到 HTTP `429` 自动降速至并发 `1` 并冷却重试。开启可恢复断点（`resumableCompaction`）后，若用户点击暂停或进程崩退，已提交分块保留并在磁盘保存安全断点，重开或续发消息时从断点继续而不重做已提交分块（若策略变化，自动前置续传会以 `CONTINUATION_PENDING_POLICY_CHANGED` 暂停等待显式 `/compact` 确认，不静默重跑已付费页面） | 分页请求同样受 `summaryConcurrency` 与 HTTP `429` 降速冷却保护（`>= 2` 时启用 Map-Reduce 并行生成与乱序页缓冲 `completedMapPages`，并支持多组 Reduce 游标与组哈希落盘）；每页通过校验后立即将源文本 SHA-256、工作笔记与 `ledgerVersion: 2`（含逐页 `callCount` 回执）账本落盘，中断或耗尽 `continuationMaxExtraCalls` 后可用 `/compact` 从首个未完成页继续 |
| **输出结构** | v2 四节检查点 + 第 4 节近期原话锚点（双向兼容 v1 九节） | 四节工作笔记（`Goal`、`State`、`Next`、`Uncertain`）+ 逐字保留的 `## Preserved source requirements` |
| **体积上限** | 完整检查点严格小于被替换跨度的估算 tokens 与规范化 UTF-8 字节 | 工作笔记上限 `continuationMemoryBytes: 12288` B（12 KiB），整份替换上限 `continuationMaxBytes: 98304` B（96 KiB），最多 32 页 |
| **提交时机** | **按序逐块提交**：并联等待全部已启动的提交回调（`inFlightCommits`）排空后再处理拒绝或下一步，每块通过校验并归档后按序替换对应跨度 | **全页完成后提交**：分页期间仅落盘已接受页与调用账本，全部页面完成并通过整份校验后才替换主历史 |

---

## 5. 严格缩小检查、A1 确定性审计与结构化进度核对

### 5.1 完整检查点的双重严格缩小检查

引擎在拼装出完整检查点块（含摘要正文、第 4 节近期原话锚点、归档指针、最新工作报告文本或坐标与结构化进度事实）后，执行双重严格不等式检查：

1. **估算 Tokens 严格缩小**：`checkpointTokens < shadowedTokenCount`；
2. **规范化 UTF-8 字节严格缩小**：`checkpointCanonicalBytes < shadowedCanonicalBytes`。

任一指标大于或等于被替换跨度时，候选即被判定为 `SUMMARY_NOT_SMALLER` 并拒绝提交，防止附加原话或元数据后反而放大上下文。同时，无论跨度长短，只要附上 `Archived files` 清单或整条 `History archive` 指针会导致检查点未能在 tokens 或规范化 UTF-8 字节上严格缩小，引擎就会先尝试仅保留 `History archive: <compactionId> (seq start-end)`，若仍超标则省略该指针行，尽量让合格跨度顺利缩小提交。

### 5.2 A1 确定性红线审计、授权出处核对、瞬时固定兜底与批查护栏

- **A1 确定性机器级要求审计（移除散文正则闭包与 `audit-verifier.js`）**：自 `0.8.0` 起，插件彻底物理移除脆弱的自由散文自然语言正则闭包，并移除多此一举的 LLM 二审模块 `lib/audit-verifier.js` 与 `auditSemanticVerifier` 配置项（核心审计与策略簇减重 `70%+`），专注于**高信噪比确定性机器级红线**——布尔开关（`key=true|false` 等）、CLI `--flag` / `--no-flag`、精确标量/同族单位、简短硬禁止项极性对称，以及与近期原话锚点配合的覆盖核对（`auditCoverageScope` 默认 `'recent'` 聚焦近期窗口与本跨度新增要求，同时在全部三档下全局执行硬语义与硬溯源红线）。这一瘦身配合 `compact-compile` 顺带清零了超长老会话历史叙述误报问题（Issue `#37`）。当目标重试耗尽或符合瞬时兜底条件时，对于非硬红线缺口，引擎直接触发**受控瞬时原话固定兜底**（`<= 2048 B` `<pinned-source-rules priority="verbatim-user-override">`）免除无谓重生成；而极性反转（`CONSTRAINT_POLARITY_LOST`）、硬溯源冲突（`untrusted-source`/`revoked`）与退役约束复燃（`RETIRED_MEMORY_REINTRODUCED`）**100% 严守绝不兜底**。
- **授权与批准出处核对**：只要**候选摘要正文**中出现“用户已批准/允许/同意执行某操作”的声明（含 Markdown 标题或孤立 `[seq N]` 引用句），引擎就会按真实用户消息的时间顺序重放真实的授权与撤回记录，逐条比对动作、范围、数值、传输方向与例外对象（先批准后撤回的操作不再算作有效授权，且按操作或特定编号撤回时互不误伤），无法追溯到真实用户授权的伪造批准声明会被 `CONSTRAINT_LOST` 拦截。
- **显式 `key: value` 结构化进度校验（Progress Validation）**：聚焦代码块与引用块之外的显式结构化键值事实（键名后缀为 `Count`、`Completed`、`Generated`、`Passed`、`Failed`、`Path`、`State`、`Status` 以及 `nextAction`，按 `batch` / `批次` 工作作用域分别比对并用 SHA-256 防篡改）。改动已知值或凭空篡改 `null` 状态会触发 `PROGRESS_FACT_CONFLICT`（带明确单一历史 `seq=N` 标注且无“当前/最新”误导的客观历史转述允许）。同时保留跨度内最新助手 `work-report`（`<= 3072 B` 或来源序号提示）、`date-grounding.js` 相对日期锚定（并保护显式历史日期头不被系统时钟覆写）与 `postCompactReinjectEnabled` 工作区文件脱敏重注入（支持 `postCompactReinjectExcludeGlobs` 与 `postCompactReinjectWorkspaceOverrides`）。
- **确定性要求行重建**：当候选摘要仅因局部要求冲突未通过且符合安全边界时，[reconstruct.js](../lib/reconstruct.js) 可基于原始用户句在本地确定性替换争议行（并保证既有 `<pinned-source-rules>` / `> ` 原文引用块在多轮折叠中不被破坏），随后重跑完整结构、进度、出处与双重缩小校验。
- **校准缓存观测、精确时间序检索与连续回查刹车**：非原样前缀复用路径下，外部读取会投影为紧凑坐标；[cache-health.js](../lib/cache-health.js) 在 `>= 8192` tokens 大请求上校准观测真实缓存命中率，并在必要时切至紧凑路径（同时在重生成阶段保留第 1 块固定指令字节一致以保护 KV 断点）。归档写入经凭据脱敏、`ARCHIVE_PLANNING_BYTES`（`24 MiB`）预规划与 `32 MiB` 上限检查后落盘 `zstd`（并在索引记入 `firstSurfaceSeq`/`lastSurfaceSeq`）；工具侧 `history_search` 支持单次 **`queries[]` 最多 `4` 条并行批查**、`order: 'chronological'` 下精确命中优先分层与 `totalMatches` 全量透出，以及按归档版本绑定的回合级连续回查连击刹车，同时配合 `history_read({ seqs })` 跨 span 复用解压缓存。

---

## 6. 事务保护与四类故障恢复边界

故障发生的位置决定了上下文与磁盘状态的处理方式，其中事务日志是否已写入持久提交决定是核心分界线：

![故障与恢复边界](images/principles-recovery.zh.svg)

1. **阶段 A：未进入提交或持久成功决定前失败**
   - 模型超时、审计拒绝或归档写入失败时，第二级检查点替换尚未启动，历史不会被检查点覆盖（若同轮前置的第一级工具输出折叠或溢出裁剪已先落盘，那些工具预览存根会保留在可见列表且原文已在归档；第一级折叠本身若在写盘刷盘时异常，则会向上抛出带 `surfaceMutated: true` 的提交错误以便及时暴露状态差异）。
   - 进入第二级事务提交时，**`phase: 'committed'`（持久成功决定 `decided = true`）就是回滚分界线**：在此之前发生的任何异常或取消，都会触发从 `.rollback` 备份原子恢复原会话文件；若恢复本身失败，则保留恢复材料并隔离该会话的后续写入。
   - 该阶段的准备防护包括两件事：一是先核验是否存在未恢复的 `.rollback`/`.tail` 原子日志（若有则无条件拒绝压缩并保留恢复材料），随后核验 `DSH 0.2.2-rc.1` / `rc.2` / `rc.3` / `0.2.3-alpha.2` 宿主持久化方法指纹（同时检查原文指纹和忽略常规注释/空白、保留字面量与影响换行语义的归一化指纹）；在默认 `strictHostFingerprints: false` 下，若仅是宿主私有方法体随小版本更新变动，引擎会在首次遇到时记录提示并降级为公开 `Session.append(..., { surfaceOp: { op: 'replace' } })` + `sessions.flush()`，不再因无关小更新被迫罢工；配置 `strictHostFingerprints: true` 时则会直接拒绝对未知方法体执行替换。二是当走原生原子事务路径时，在**单趟流式复制**中同步落盘 `.rollback` 备份并直接算好 SHA-256，写好 `.tail` 与 `phase: 'committing'` 日志后再动手修改主会话文件。
2. **阶段 B：后台分页接续中断或额外调用预算耗尽**
   - 后台接续每完成一页校验，都会将该页源文本 SHA-256、最新四节工作笔记及调用耗时与 `usage`（含并行 Map-Reduce 下的 `completedMapPages` 乱序页缓冲、多组 Reduce 游标/组哈希与 `ledgerVersion: 2` 逐页 `callCount` 回执）持久化到 `continuation-progress`。
   - 若中途报错或额外调用预算（默认 `continuationMaxExtraCalls: 4`）耗尽，已接受页保留在磁盘，主会话历史暂不替换。若断点等待期间配置策略发生改变，自动前置续传会主动停留在 `CONTINUATION_PENDING_POLICY_CHANGED` 等待确认；用户随后显式执行 `/compact` 时，若源消息与关键配置未变，可获批新一轮有限额度并从首个未完成页继续；若源消息已变动或手动确认重算则重新计算分页，同时在累计账本中保留历史调用记录。
3. **阶段 C：常规多块顺序压缩的后块失败（`partial`）**
   - 常规分块压缩最多推进 `32` 块，逐块完成归档与事务提交。若前几块已成功提交而后续某块失败，已提交分块保留为检查点，失败分块保留原始消息，最终状态返回 `partial`。
4. **阶段 D：磁盘持久提交成功后内存表面发布失败**
   - 一旦事务日志写入 `phase: 'committed'`，磁盘上的新会话文件已成为权威状态。若随后的内存会话发布报错 `COMPACTION_SURFACE_PUBLISH_FAILED`，引擎不会把磁盘回滚到旧文件，而是立即隔离当前会话写入器的后续写入并提示重新打开会话，待重开时从已持久化的磁盘日志重新加载。

---

## 7. 风险与适用范围

为便于评估插件在具体工作流中的表现，以下集中列出质量、容量、恢复与费用的适用边界：

- **有损摘要与结构识别边界**：检查点本质是受审计约束的有损摘要加按需归档回查。自 `0.6.0` 起将来源隔离建立在宿主事件通道与显式 XML 标签之上，并把进度校验聚焦到明确的 `key: value` 结构声明，同时支持 `auditCoverageScope` 范围窗口与 `extraReferenceSourceKinds` / `extraReferencePrefixes` 自定义注入过滤，消除了针对普通自然语言与特定业务名词表的脆弱启发式误伤。但自然语言表达仍具有多样性：未按常规英文 `enable`/`disable` 规则出现的极罕见双主体同句复合反义改写可能触发一次额外重构校验，而复杂的中文间接否定或用户消息内未用标签包裹的大段第三方摘录，仍可能引发误拒或漏检；未按 `key: value` 格式书写的自由叙述进度目前也不强制校验，依赖模型摘要与 `work-report` 保留。检查点中的助手 `work-report` 代表带来源序号的历史助手报告，不等同于外部环境的独立复验；回查文件时也需区分归档中的历史读取快照与磁盘上的当前最新文件。
- **RPC 访问与多工作线程锁边界**：设置页 HTTP RPC 接入 DSH `webserver/index-inject` 进程级随机 `x-weave-rpc-token`（`timingSafeEqual`）、同源/宿主 `hostPeer` 准入校验，并对 `conn.admit()` 返回的非 `owner` 会话（如 `share-viewer`）强制返回 `403`；持久化状态与后台记忆文件锁绑定 `threadId`、`(dev, ino)` 文件身份与原子 `.reclaim` 门禁。
- **容量目标与分词计量边界**：默认的 20% 最小缩减幅度（`minimumReductionRatio: 0.2`）是自动压缩的规划目标。当系统提示词、近期保留尾部 $R$ 或不可拆分的单组超大工具调用占满窗口时，单次压缩可能无法释放 20% 空间，此时会跳过或转入后台接续。主上下文估算与摘要请求的 UTF-8 字节预算均为保守工程计量，并非模型供应商底层的精确分词器。
- **宿主兼容范围与私有方法指纹边界**：插件声明兼容 `dsh >=0.2.2-rc.1 <1.0.0-0`（覆盖 `0.2.2-rc.1` 起的 `0.2.x` 至 `0.x` 系列版本；按 npm semver 规则不含 `1.0.0`），并已在 `DSH 0.2.2-rc.1`、`0.2.2-rc.2`、`0.2.2-rc.3` 与 `0.2.3-alpha.2` 上完成原生 `.rollback` 原子事务验证（早期基线记录见 [benchmarks/rc3-host-compatibility.json](benchmarks/rc3-host-compatibility.json)，`0.7.0` 双宿主验证见 [测试记录](testing.md)）。由于默认启用了兼容模式（`strictHostFingerprints: false`），后续不影响核心语义的 `0.x` 小版本若调整宿主私有持久化方法实现，只要磁盘上没有遗留未恢复的 `.rollback`/`.tail` 原子日志，引擎会在保留前置本地归档的前提下发出一次提醒并平顺降级为宿主公开替换 API（`Session.append(replace)` + `sessions.flush()`）；仅当配置开启 `strictHostFingerprints: true` 时，才对未入白名单的方法体改动硬性拒绝压缩。
- **多块提交与故障恢复边界**：后台分页接续在全部页面完成前不会替换主历史；常规多块压缩若中途失败或被取消，已落盘提交的分块会保留以支持后续断点续压（用户取消路径保持 `error.code === 'cancelled'`）。调用方应通过报错与诊断对象上的结构化字段（`partialCommit`、`committedChunks`、`compactionIds`、`remainingSeqsCount`、`retryable`、`causeCode`）判定状态，无需解析报错文本；磁盘持久提交后的内存发布失败可通过重新打开会话对齐磁盘状态；若 `.rollback` 原子恢复本身失败，会话写入会被隔离并保留现场恢复文件供排查。
- **有界确定性防线契约**：`lib/redact.js` 的凭据/私钥脱敏、`lib/file-reinject.js` 的工作区敏感路径黑名单与 `lib/audit/*` 的确定性机器级红线（参数/开关/极性/精确标量与 `[seq N]` 授权溯源）均为面向真实工程配置、边界约束及 DSH 原生输出的有界确定性防线，有意停止追逐易误杀自然语言的散文正则堆叠；详见 [代码导航](architecture.md)。
- **Token 缩减与实际 API 费用边界**：减少单次输入 tokens 与总账单变化受不同因素支配。即使第一级工具折叠免除摘要调用、同路由前缀复用与默认 `jit` 步末预热提升了缓存命中与响应速度，总费用仍取决于校验重生成、压缩后工作上下文留存规模与供应商计费规则。基于由同一作者 `NightFrost42` 独立维护、从本仓库早期 `benchmarks/` 脚手架拆出的 MIT 开源评测台 [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench)（运行时原样拉取 13 项 HuggingFace / GitHub 官方数据集 + 2 项内置合成校准器）完成的 **`v0.8.1` 双工况全谱系实盘评测（极限小窗 15 题库 7 臂 `full`：GPT `86.63% / 101.71% Ret / $13.84`、DS `78.12% / 97.29% Ret / $2.14` 双榜 #1；100K 长程 12 题库 8 臂 `long-100k`：GPT `81.43% / 5.12× / $29.98 (-3.4% vs 裸跑)`、DS `78.43% / 98.76% Ret / 5.23×` 双模型 `70/70` 零失败）** 已全部完成，完整对比表与异常披露见 [测试记录](testing.md)。

---

## 8. 代码与证据导航

深入实现细节可结合 [代码导航](architecture.md)、[配置指南](configuration.md)、[测试记录](testing.md)、[故障排查](troubleshooting.md) 与 [提交问题与日志脱敏](feedback.md) 查阅以下核心模块（每个源文件仅链接一次）：

- 插件入口、命令、工具注册与单文件 HMR 自包含产物：[../lib/index.js](../lib/index.js)、[../lib/bundle-index.mjs](../lib/bundle-index.mjs)、[../lib/bundle-engine.mjs](../lib/bundle-engine.mjs)
- 配置解析、配置元表 SSOT、四级窗口锁定与闲置重入判定：[../lib/config.js](../lib/config.js)、[../lib/settings-schema.js](../lib/settings-schema.js)、[../lib/window.js](../lib/window.js)、[../lib/idle-compaction.js](../lib/idle-compaction.js)
- 第一级工具输出归档折叠、Tier-4 预览、主流水线与统一检查点编译：[../lib/observation-mask.js](../lib/observation-mask.js)、[../lib/tool-preview.js](../lib/tool-preview.js)、[../lib/engine.js](../lib/engine.js)、[../lib/checkpoint-compile.js](../lib/checkpoint-compile.js)
- 缓存健康校准、前缀保留策略、跨度选区、日期锚定与摘要预算规划：[../lib/cache-health.js](../lib/cache-health.js)、[../lib/cache-policy.js](../lib/cache-policy.js)、[../lib/region.js](../lib/region.js)、[../lib/date-grounding.js](../lib/date-grounding.js)、[../lib/summary-budget.js](../lib/summary-budget.js)
- 宿主通道分类、XML 引用边界与请求投影：[../lib/source-provenance.js](../lib/source-provenance.js)、[../lib/instruction-source.js](../lib/instruction-source.js)、[../lib/reference-input.js](../lib/reference-input.js)
- $O(1)$ 用户要求生命周期、源坐标映射、动作状态归一与第 4 节锚点选择：[../lib/memory-policy.js](../lib/memory-policy.js)、[../lib/source-refs.js](../lib/source-refs.js)、[../lib/action-state.js](../lib/action-state.js)
- A1 确定性机器级要求与出处审计、结构化进度核对与确定性行重建：[../lib/audit.js](../lib/audit.js)、[../lib/progress-facts.js](../lib/progress-facts.js)、[../lib/reconstruct.js](../lib/reconstruct.js)
- 凭据/私钥脱敏与压缩后工作区文件安全重注入：[../lib/redact.js](../lib/redact.js)、[../lib/file-reinject.js](../lib/file-reinject.js)
- 后台容量分页接续、持久化进度账本与默认 `jit` 会话记忆预热：[../lib/continuation.js](../lib/continuation.js)、[../lib/continuation-progress.js](../lib/continuation-progress.js)、[../lib/session-memory.js](../lib/session-memory.js)
- 本地 `zstd` 归档、BM25F 多字段批查、附件存储与回查工具：[../lib/history.js](../lib/history.js)、[../lib/history-search.js](../lib/history-search.js)、[../lib/attachments.js](../lib/attachments.js)、[../lib/tools.js](../lib/tools.js)
- 会话持久化事务提交、宿主方法指纹校验与原子替换恢复：[../lib/transaction.js](../lib/transaction.js)、[../lib/transaction-host.js](../lib/transaction-host.js)、[../lib/atomic-replace.js](../lib/atomic-replace.js)
- 失败诊断元数据白名单与审计拒绝记录：[../lib/failure-diagnostics.js](../lib/failure-diagnostics.js)、[../lib/audit-reject.js](../lib/audit-reject.js)
