# 更新记录

## [Unreleased]

- **对齐 v0.9.0 定稿规格：非用户冷恢复改为 Opt-In 且只跑 0-LLM 微压缩（[idle-compaction.js](lib/idle-compaction.js)、[engine/fallback-guards.js](lib/engine/fallback-guards.js)、[config.js](lib/config.js)、[settings-schema.js](lib/settings-schema.js)、[summary-config.js](lib/summary-config.js)）**：
  - 触发信号收紧：`agent/inbox/spliced` 需 `target==='next-turn'` 且 `outcome!=='canceled'` 才具备（非用户）触发资格，被 `canceled` 的 next-turn 投递不算「到达」。
  - 候选侧深排除内部/被动 kind（`retry`、`compact-checkpoint`、`runtime-context`、`plan-mode`、`skill-catalog`、`model-selection`），不再把机制注入误判为会话到达。
  - 新增默认关闭的 Opt-In 开关 `idleNonUserMicrocompact`：整批无真实 user 消息的非用户冷恢复只跑 0-LLM Microcompact，跳过 contextCollapse 与全量 LLM 闲置摘要；真实用户触发路径行为不变。
  - 护栏：混合批次（含真实 user）按人类冷恢复处理、`arrivedAt` 取全批最早；同 id 更早任意 splice 封顶 `arrivedAt`（requeue 防伪造间隔）；信任隔离与约束审计不变（非用户来源仍为 `untrusted_reference`）。

- **闲置恢复 0-LLM 微压缩改为「按宿主开回合结构」判定、kind 无关（[idle-compaction.js](lib/idle-compaction.js)、[config.js](lib/config.js)、[idle-compaction.mjs](test/idle-compaction.mjs)）**：
  - 触发识别改为结构信号：仅当 payload 消息的 id 曾由 `agent/inbox/spliced` 的 `target==='next-turn'` 插入（宿主 `followup` 唤醒式开新回合）才算回合触发，与 `source.kind` 无关；`steer`/`inject` 走 `next-step`、`runtime-context` 在 hook 之后才投影，二者天然被排除。故凡经宿主 `followup`（next-turn 唤醒）投递的来源全覆盖（含 user、bot、team、schedule、IM 桥 wechat/qq 及第三方自定义 kind）；`steer`/`inject`（`next-step`）不作回合触发——含 idle 下 `mode:'steer'` 唤醒的回合不触发闲置折叠。
  - 仍保留内容级过滤（`external-fold` / `system-reminder-only` / `reference-prefix-only` / 非 user 角色）与全部时序护栏（`turn/start` 回溯、`arrivedAt=min`、阈值、arrival 缺失即不折等）；`isUserInput` 一字未改（memory/snip/collapse 不受影响），`lastActivity` 仍用 `isUserInput` 以免注入提醒刷新时钟；旧 `isIdleResumeInput` 与 kind 白名单已删除。

## [0.8.2] - 2026-12-06

- **v2 单次调用 ASCII 槽位填块协议（根治 `#48` / `#45` 弱模型标题漂移，[prompt.js](lib/prompt.js)、[validate.js](lib/validate.js)、[summary.js](lib/summary.js)；感谢 `@soberkeen` 与 `@GarrisonDivision` 反馈与样本）**：
  - 将摘要模型输出协议升级为 `<weave_s1>...</weave_s1>`、`<weave_s2>...</weave_s2>`、`<weave_s3>...</weave_s3>` 3 个纯 ASCII 槽位标签，第 4 节（`Verbatim User Anchors` / `近期关键原话锚点`）不再要求模型生成而由引擎在 [`compileCheckpointSlots`](lib/validate.js) 中按请求语言确定性拼装标准 `## 1.`–`## 4.` v2 Markdown（下游检查点与二级压缩契约保持 100% 不变）；
  - 解析器 [`compileCheckpointSlots`](lib/validate.js) 支持围栏感知（代码围栏内标签不误切）、弱模型漏写 `</weave_s1>`/`</weave_s2>` 在下一槽起始标签处自动闭合及 `</weave_s3>` 截到 EOF 容错、槽内重复首行 `## 1..3` 去重与自动语言中英文判定；缺槽/重复/乱序/全空严格不拼装并透出识别到的槽位号，`detectForeignBiliSummaryOutput` 仍优先报错；
  - 完全保留旧 `## 1..4` Markdown 与单键 JSON 解析作为零开关兼容回退，并在 `V2_SECTION_TITLE_VARIANTS` 补入 `#48` 实测变体（`Active Constraints and Red Lines` / `Active Constraints and Hard Rules`、`决策、遗留问题与下一步` / `关键决策、遗留问题与下一步`、`逐字用户锚点`）。
- **修复 Issue `#48` `provenance` 口语授权虚词误报与提权动词支持（[audit/provenance.js](lib/audit/provenance.js)）**：
  - 在 `stripGrantBoilerplate` 剥离无实义前导口语连接词（`自己|自行|亲自|之后|后`）与句尾语气助词（`的|了|吧|呀|啊`），在 `approvalTargetsMatch` 对正例声明有条件剥离纯完成态后缀（`成功|完成|完毕`），解决 `"你可以自己提权的"` → `"用户授权后提权成功。"` / `"用户已授权提权。"` 误报；同步引入独立提权提议/显式祈使识别（排除`"发现提权漏洞"`等纯观察陈述避免绕过）与 `elevate` 动词族，强制要求声明动作族被授权覆盖并阻止具名对象退化宽化（如 `"你可以删除旧备份"` → `"用户已授权删除旧备份并提权成功。"`、`"可以发布插件 A"` → `"用户已同意发布。"` / `"用户已同意发布完成。"` 均保持 100% 强拦截）。
- **修复 Issue `#46` `CONTINUATION_TOO_LARGE` 算术预算不可行可观测与文案拆分（[engine/fallback-guards.js](lib/engine/fallback-guards.js)、[continuation.js](lib/continuation.js)、[failure-diagnostics.js](lib/failure-diagnostics.js)；感谢 `@qqGit-0528`）**：
  - 在 `budget-arith-exhausted` 抛错点挂载 `throwSite` 与 5 项预算数字 `{ retainedTokens, reductionTarget, available, thresholdTokens, archivedTokens }`（保留有符号负值 `available`，如 `-121667`），并在 `continuation-preflight-budget` 抛错点挂载 `throwSite`；
  - 将此类算术/预检拦截在顶层诊断字段与尝试行 `failureKind` 中均归类为 `local-storage-or-budget`（零模型调用同样生效，不再误标 `content-validation`），并在 `failureExplanation` 明确解释“受保留上下文与目标降幅的算术预算不足，尚未发起本块摘要请求”、部分已提交块保护提示及调小 `minimumReductionRatio` / `retainRatio` 引导。
- **完善 Issue `#47` 第三方通道示例与 `0.4.x → 0.8.x` 迁移文档（[configuration.md](docs/configuration.md)、[configuration.en.md](docs/en/configuration.md)、[ai-reference.md](docs/ai-reference.md)）**：
  - 补充 `dsh-mnemon` 与 `plugin:hindsight` `extraReferenceSourceKinds` 示例及 `0.4.x → 0.8.x` 升级说明。
- **工程验证与发布收口（`npm run check` / `npm test` / `npm run test:host` / `npm run pack:release`）**：
  - `npm run check`（`404` 源文件 / `93` 非客户端 ESM 模块 `0` 环 DAG / bundle SHA-256 同步）、`npm test`（**`131` 套、`1,772` 项通过，0 失败**，含新增 [v082-slots-and-issues-46-48.mjs](test/v082-slots-and-issues-46-48.mjs)）、`npm run test:host`（**`140` 套、`1,907` 项通过，0 失败**）及 `npm run pack:release`（`215` 运行文件 / `404` 源文件）全部通过。

## [0.8.1] - 2026-12-05

- **同轮回查保护、`hardWallTokens` 倒挂修复与 `history_search` 时间序精度分层（[microcompact.js](lib/microcompact.js)、[history-search.js](lib/history-search.js)、[history.js](lib/history.js)、[routing-budget.js](lib/engine/routing-budget.js)、[fallback-guards.js](lib/engine/fallback-guards.js)）**：
  - **Stage-1 本轮回查保护与 `hardWallTokens` 修正（[microcompact.js](lib/microcompact.js)）**：`estimateStage1Sweep` Pass 1 跳过当前活跃 `openTurn` 内回查结果（`history_list` / `history_search` / `history_read`）；修正 `hardWallTokens = floor(messageBudgetTokens * 0.92)` 在高阈值/大输出预留工况（如 `100K / 16384 / 0.80` 时 `76,926 < thresholdTokens 80,000`）倒挂问题，当 `hardWallTokens <= thresholdTokens` 时上移至阈值与 `messageBudgetTokens` 之间安全线（`81,808`），并当 Stage-2 存在实质可压前序历史时禁止 Pass 2 抢先掩码本轮唯一或最新未读回查结果；
  - **`history_search` 时间序排序与两档精度分层（[history-search.js](lib/history-search.js)、[history.js](lib/history.js)、[tools.js](lib/tools.js)、[client.js](lib/client.js)）**：`history_search` 新增 `order: 'chronological'`（按 `seq` 升序）与精确去重总命中数 `totalMatches`；主索引 `CompactBM25FIndex.search` 与流式路径 `prepareStreamingSpanCandidate` / `CompactionArchive.search` 实施精确命中与部分词噪声分层——存在精确命中时不混入低重叠 `bm25Candidates` 挤占前排 `seq` 槽位，无精确命中时施加多面覆盖/高分精度护栏，流式跨段淘汰优先保留含精确命中的段落；
  - **单向有界 BPE 漂移校准与小窗/不可切分突发收口（[routing-budget.js](lib/engine/routing-budget.js)、[cache-policy.js](lib/cache-policy.js)、[fallback-guards.js](lib/engine/fallback-guards.js)、[validate.js](lib/validate.js)）**：按 `tokenMeter` 对齐工具定义与本地比较分母、扣除官方 DeepSeek 剥离前轮无签名思考占位、小窗门槛保底 `4,000` tokens 并防止包含式 OpenAI `usage.cacheReadTokens` 双重计数；过滤物理不可行的极小局部预算、低于阈值免无留尾 `continuation` 强切、超阈值放开 `protectOpenTurn` 前置锚点、不可切分并发 `openTurn` 工具组由 `tryOpenTurnToolRescue` 保新压旧救援，并接受标题末尾无害括号附注。
- **Issue #36 设置页窗口可视化治理（[client.js](lib/client.js)、[summary-config.js](lib/summary-config.js)、[index.js](lib/index.js)）**：
  - 设置页支持可视化查看锁定窗口与配置 `windowFallback`、`windowProviderMap`（含热保存与脱敏状态回传，严格保持 `client.js` 零顶层 ESM `import`/`export` 与零对话原文泄露）。
- **Issue #38（ADR-038）手动 `/compact` 留尾统一与 `/compact --all`（[command-compact.js](lib/command-compact.js)、[engine.js](lib/engine.js)、[history.js](lib/history.js)）**：
  - 统一普通手动 `/compact` 留尾语义并新增 `/compact --all` 全量压缩开关；归档 `index.jsonl` 补充记录 `firstSurfaceSeq` / `lastSurfaceSeq` 表面边界元数据。
- **L2 摘要调用契约治理：同模型大思考自愈、条件性工具隔离与局部预算遥测（ADR-039 / ADR-040，Issue #39 / Issue #40；感谢 [`@Klektic`](https://github.com/Klektic) 贡献思路与反馈）**：
  - **`SummaryAssembler` 精准计量与流失败遥测（[meter.js](lib/meter.js)、[summary.js](lib/summary.js)、[failure-diagnostics.js](lib/failure-diagnostics.js)）**：合并 `block-end` 思考长度不再重复累计 delta、兼容 `type: 'usage'` 与 `finish.usage` 多别名字段；非取消/非 HTTP 4xx 全失败出口统一挂载 `{ zeroTextReasoning, textChars, reasoningChars, reasoningTokens, attemptedMaxTokens, effectiveReasoningEffort }`，`failure-diagnostics.js` 新增 `reasoningTokens` / `attemptedMaxTokens` 与 `attempts[].effort`，并在中文诊断文案中优先解释零正文长思考耗时问题；
  - **高置信 `reasoningExhausted` 同模型四步自愈 + 1 次单跨度减压兜底（[summary.js](lib/summary.js)、[summary-budget.js](lib/summary-budget.js)、[engine/span-commit.js](lib/engine/span-commit.js)）**：置前于通用重试（保留既有非零思考/普通截断 `8192→16384→32768` 不变），组合降思考、先定输出上限再按真实 `tokenRequestLimit` 派生请求级局部容量校验、活跃流放宽至 `Math.max(timeoutMs, Math.min(360000, timeoutMs * 2))` 并配 60 秒无进展僵死计时与尾部思考刹车提示；60 分钟限容 128 路由缓存仅在校验通过后写入；前台单跨度兜底至多 1 次 `stripUnsignedReasoning: true` `reselect`（不影响 `continuation` / 并发 / 后台记忆）；
  - **条件性轻量工具隔离与局部检查点预算参考（[region.js](lib/region.js)、[summary.js](lib/summary.js)、[summary-budget.js](lib/summary-budget.js)、[engine/span-commit.js](lib/engine/span-commit.js)）**：流完成前拦截未产正文的 `SUMMARY_TOOL_CALL` 并写入 30 分钟违纪路由缓存，按需触发 `rebuildIsolatedInput` 确定性文本化 `tool-call` / `tool/result` 且同步移除 `tools` 与 `toolHistory`，隔离重试不污染 `cacheHealth`；单跨度匹配时在请求尾部 `fixedText` 附加 `localCheckpointBudgetTokens`（不进入分块与 `continuation` 页）。
- **Wave 2D 全仓安全与故障恢复加固（[recovery.js](lib/engine/recovery.js)、[session-backup.js](lib/session-backup.js)、[disk-liveness.js](lib/disk-liveness.js)、[audit/clauses.js](lib/audit/clauses.js)、[memory-policy.js](lib/memory-policy.js)、[microcompact.js](lib/microcompact.js)、[file-reinject.js](lib/file-reinject.js)、[redact.js](lib/redact.js)）**：
  - 加固事务异常回滚恢复、正则 ReDoS 与 Unicode 边界、多模态历史回放校验与工作区重注入敏感路径隔离。
- **推送前零控制流缺陷收口（Issues [#41–#45](docs/architecture.md)，仅限审计/校验/存储重试/诊断/文档，0 控制流改动）**：
  - **`#42`（ADR-041）**：修复 [audit/polarity.js](lib/audit/polarity.js) 中文短禁令遇到引号（如 `别写「思」`）提前截断成裸动词及截断伪空靶的边界误判，并保持 `别删→可以删` 等真实极性翻转 `100%` 阻断；
  - **`#45`（ADR-042）**：放宽 [validate.js](lib/validate.js) v2 摘要标题受控同义词归一化（`活动约束和参数`、`已核实的状态和产物` 等），并在 `SUMMARY_STRUCTURE_INVALID` 报错透出实际检测到的 `detectedHeadings` 章节编号/计数；
  - **`#43`（ADR-043）**：[atomic-replace.js](lib/atomic-replace.js) 与 [failure-diagnostics.js](lib/failure-diagnostics.js) 将异步/同步原子替换退避分别强化为 7 步分层退避（`1130ms`）与有界同步退避（`<= 500ms`），补全 Windows `EBUSY` 归类，并在失败遥测透出脱敏相对 `storageTarget`；
  - **`#44`（ADR-044）**：[memory-policy.js](lib/memory-policy.js) 与 [failure-diagnostics.js](lib/failure-diagnostics.js) 为 `MEMORY_SOURCE_UNAVAILABLE` 透出脱敏坐标（`seq`、`sourceKind`、`blockTypes`），零散文泄漏且不弱化记忆完整性校验；
  - **`#41`（ADR-045）**：补充 `minimumReleaseAge=1440` 静默降级版本锁定提示、`surfaceOp: replace` 与原始 JSONL 记账插件契约、轮次间隙 `/compact` 直接 Stage-2 说明及 `reference` 通道/BPE 漂移校准边界说明；新增随包 AI 排障与接入契约文档 [docs/ai-reference.md](docs/ai-reference.md)（同步英文版）并将 [failure-diagnostics.js](lib/failure-diagnostics.js) 中原话锚点说明统一更新为「第 4 节（v2 近期原话锚点）」及 `cordis.patch.yml` / `extraReferencePrefixes` 3 条配置铁律。
- **同源全量双档基准验证与工程测试门禁**：
  - > 说明：以下真机双档基准数据于零控制流等价提交 `b469113` 上采集；其后仅合入上述离线验证的零控制流收口补丁（`#42–#45`）与文档说明（`#41`），未改动任何压缩选区、阈值、Stage-1/2 或检索控制流逻辑。
  - [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench)（同一作者 `NightFrost42` 独立维护的 MIT 开源评测台，运行时原样拉取 13 项 HuggingFace / GitHub 官方公开数据集 + 2 项内置合成校准器）双档严格窗口评测（`b469113` 封版基线）：[**`full` 极限小窗（7 臂 / `390` 自检全过）**](docs/benchmarks/v0.8.1-full-small-window/report.md) 双模型双夺 **#1 ★ Frontier (质量领先)**——GPT **`100.00%` 零失败 / 池化均分 `86.63%` / 保持率 `101.71%` / `R=2.52×` / 总费 `$13.84`（vs `dsh-basic` `ΔAcc +34.64 pp`、成本 `-20.8%`）**，DeepSeek **`99.52%` / 池化均分 `78.12%` / 保持率 `97.29%` / `R=2.95×` / 总费 `$2.14`（vs `dsh-basic` `ΔAcc +28.43 pp`、端到端 `-36.0%`）**；[**`long-100k` 100K 大窗（8 臂 / 70 长链 / `352` 自检全过）**](docs/benchmarks/v0.8.1-long-100k/report.md) 双模型 **`100.00%`（70/70 零失败）`★ Frontier (均衡)`**——GPT **`81.43%` / 保持率 `92.79%` / `R=5.12×` / E2E `406.9 s (-21.1%)` / 总费 `$29.98 (-3.4% vs 裸跑)`**，DeepSeek **`78.43%` / 保持率 `98.76%` / `R=5.23×` / E2E `288.3 s (-49.0%)` / 总费 `$3.72`**；
  - 通过静态拓扑校验（`93` 非客户端 ESM 模块 `0` 环 DAG）与 **130 套离线回归（`1,765` 项）+ 9 套真实 DSH 宿主集成（共 `1,900` 项 100% 通过）**（明细见 [测试记录](docs/testing.md)）。

## [0.8.0] - 2026-12-04

- **v2 紧凑四节检查点与统一编译基座（`A0`/`C`，[checkpoint-compile.js](lib/checkpoint-compile.js)、[prompt.js](lib/prompt.js)、[config.js](lib/config.js)）**：
  - 新增统一检查点编译管线 [checkpoint-compile.js](lib/checkpoint-compile.js) 汇聚全部四条摘要路径，将默认检查点模板由旧 9 节收敛为 **4 节结构化契约**（中文 `## 1. 活跃约束与参数` / `## 2. 已核实状态与产物` / `## 3. 关键决策与下一步` / `## 4. 近期关键原话锚点 [由引擎填充]`；英文对应 `## 1. Active Constraints and Parameters` / `## 2. Verified State and Artifacts` / `## 3. Decisions, Open Issues and Next` / `## 4. Verbatim User Anchors [filled by engine]`），并双向无缝读取/迁移存量 v1 9 节历史检查点；
  - 收紧默认第 4 节近期原话锚点预算（`preserveRecentMessages`: `32 → 4`，`preserveRecentUserTokens`: `4096 → 960`），新增字节硬顶 `DEFAULT_PRESERVE_RECENT_MAX_BYTES = 6144` 与 `DEFAULT_MAX_SINGLE_QUOTE_BYTES = 2304`，显著提升压缩后可用净空（同时兼容显式用户覆盖与 `archiveEnabled: false` 放宽规则）。
- **A1 审计内核瘦身（`-72%+`）、零散文误杀与瞬时原话固定兜底（[audit/](lib/audit/)、[audit.js](lib/audit.js)、[audit-fallback.js](lib/audit-fallback.js)、[memory-policy.js](lib/memory-policy.js)、[tools.js](lib/tools.js)）**：
  - **彻底移除** `lib/audit-verifier.js` 与配置项 `auditSemanticVerifier`（告别多余 LLM 语义二审延迟与费用；旧配置保留兼容静默忽略），同时将自由散文正则启发式大瘦身并归档至 `test/archived-regex/`，仅保留高信噪比确定性机器红线（布尔 `key=val`、CLI `--flag`、精确标量/单位、简短硬禁止项极性、防虚假授权 `[seq N]` 溯源）；同步彻底消除 **Issue #37** 反馈的历史叙述与文件体积快照误报；
  - 引入可控瞬时 `<pinned-source-rules priority="verbatim-user-override">` 兜底直接通过首轮合格覆盖拦截、避免无意义重试，同时严守硬极性反转与未信任/已撤销来源零放行；
  - `history_search` 新增 `queries[]` 批量并行检索支持，配合连续回查防空转尾注；[memory-policy.js](lib/memory-policy.js) 恢复 $O(1)$ 倒排索引与 `./source-refs.js` 的 `sourcePartCoordinates` 真导入，[history.js](lib/history.js) / [snip.js](lib/snip.js) `writeSpan` 正确透传中止与超时异常。
- **`sessionMemoryMode` 默认转正 `'jit'`、滞回 Stage-1 与缓存/计量校准（[session-memory.js](lib/session-memory.js)、[settings-schema.js](lib/settings-schema.js)、[cache-health.js](lib/cache-health.js)、[meter.js](lib/meter.js)、[fallback-guards.js](lib/engine/fallback-guards.js)、[summary-budget.js](lib/summary-budget.js)）**：
  - 全局默认与 `balanced` 体验预设同步启用 `sessionMemoryMode: 'jit'`（`sessionMemoryEnabled: true`），采用 **90% 高水位 + 步末只读预热** 并放宽 `DEFAULT_BG_MAX_TOKENS = 8192`（防 DeepSeek 思考吃满吐空）；经 `v080-jit-ab-gate` 配对门禁验证（GPT `B03` `+15.00 pp` / 费用 `-6.01%`、DeepSeek `B05` 同步压缩 `-21.15%`）；
  - Stage-1 升级为滞回清扫策略，支持 `microcompact` cwd 路径去重与独立摘要无签名推理投影；补齐双视图计量与缓存健康校准、`cacheDynamicFallback` 正确解包 `SUMMARY_ALL_FAILED`、`resolveWaveMaxChunkUserMessages` 精准限定 `48` 条用户消息封顶仅触发于 `thresholdTokens > 160000` 大窗迁移场景，并保留 `cache-policy.js` `+400` token 窄选区安全裕度；基于真实 DSH 宿主探针正式裁定 `B2-3`（live `assistant/message` surface 改写）NO-GO。
- **修复 Issue #36：未知窗口 `missing-window` 可观测性、`provider/*` 通配与主目标隔离（[config.js](lib/config.js)、[window.js](lib/window.js)、[summary-budget.js](lib/summary-budget.js)、[routing-budget.js](lib/engine/routing-budget.js)、[failure-diagnostics.js](lib/failure-diagnostics.js)、[command-compact.js](lib/command-compact.js)）**：
  - `windowFallback = 200000` 保持 Fail-Safe 下限不变，`windowProviderMap` 新增严格校验的 **`provider/*` 显式前缀通配**（拒绝 `*`、`*/*`、局部 glob、裸 `provider`），抽出唯一共享 [`lookupProviderWindow`](lib/window.js) 按 **`provider/model` 精确键 > 适配器声明 > `provider/*` > `windowFallback`** 锁定并坚持 `Math.min` 保守安全取小；
  - 将适配器正常返回 `{}` 却缺失窗口字段升格为一等状态 `missing-window`（修正旧文案指向 `cordis.patch.yml`），新增同会话+路由有界去重首次回退日志与 `/compact` 仅回退轻附注，修复 `budgetOnly` 缓存漏传 `windowLookupFailure`，并隔离多目标探测时非主备选目标的诊断污染。
- **单文件自包含 HMR 与双工况 7 臂基准 + 工程测试验证**：
  - 合入 `0.7.2` 单文件 HMR 运行时入口（`bundle-index.mjs` / `bundle-engine.mjs` + `globalThis` 共享状态）与 `160k` 波次封顶；
  - [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench) 双工况 `--strict-window` (`high`) 实测全胜：**极限小窗 `full`（15 题库）** 双模型居 **#1 ★ Frontier**，Pooled 保持率 `93.83%`（GPT） / `94.96%`（DeepSeek），较 `v0.7.1` 提升 `+11.2 pp` 且 GPT 压缩耗时 `-53.8%` / 费用 `-28.8%`；**100K 大窗 `long-100k`（12 题库 `70` 长链 / 完整 7 臂含 `billion-context`）** 双模型 **`100.00%` 零失败**，保持率 `98.43%`（GPT） / `98.84%`（DeepSeek Official-Only `99.14%` 全场唯一 ≥70%），端到端快于裸跑 `-4.1% / -5.0%`；
  - 通过全量静态拓扑校验（`93` 非客户端 ESM 模块 `0` 环 DAG）与 **122 套离线回归（`1,704` 项）+ 9 套真实 DSH 宿主集成（共 `1,839` 项 100% 通过）**。

## [0.7.2] - 2026-12-02

- **根治 Issue #35：单文件自包含运行时入口与跨重载共享态（[shared.js](lib/engine/shared.js)、[build-bundles.mjs](scripts/build-bundles.mjs)、[package.json](package.json)、[check.mjs](scripts/check.mjs)、[release.mjs](scripts/release.mjs)）**：
  - 使用仅用于构建期的 `devDependency`（`esbuild`，**零运行时 `dependencies`**）将 `lib/index.js` 与 `lib/engine-entry.js` 分别打包为自包含 ESM 单文件 [bundle-index.mjs](lib/bundle-index.mjs) 与 [bundle-engine.mjs](lib/bundle-engine.mjs)，`package.json` 的 `main` / `.` / `./engine` 指向单文件产物（彻底消除 DSH 插件管理器原地 HMR 升级时的 `./` 子模块新旧混载与 `SyntaxError`）；保留全部 `lib/*.js` 源码用于开发测试，并在 `scripts/check.mjs` 与 `scripts/release.mjs` 强制校验产物体积同步与零相对导入；
  - 将 `activeTransactions`（`Set`）与 `globalBusySessionCounts`（`Map`）托管至 `globalThis[Symbol.for('dsh-compaction-weave.sharedState.v1')]` 单例槽位，保障双入口产物及跨 HMR 重载共享事务锁与会话忙态。
- **修复 Issue #34（1M+ 窗口迁移单块语义封顶）：`planSummaryRange` 波次双上限（[summary-budget.js](lib/summary-budget.js)）**：
  - 导出 `DEFAULT_MAX_WAVE_CHUNK_TOKENS = 160000` 与 `DEFAULT_MAX_WAVE_CHUNK_USER_MESSAGES = 48`，仅当 `boundedWave: true`（并发切分与滚动波次折叠）或显式指定对应选项时生效：在保留至少 1 个完整平衡单元不阻塞（绝不误抛 `COMPACTION_CAPACITY_BLOCKED`）的前提下，将 `planningTokenLimit` 钳制至 `160k` 并以 `48` 条真实用户消息为上限提前切块，防止 `1,000,000` 窗口下 `~815k` 请求预算一口吞入近千条历史约束导致串轮与撞审计红线；普通单段压缩 `boundedWave !== true` 行为 100% 不变。
- **修复 Issue #34（多轮重建保护与大历史迁移文档）：`reconstructDisputedLines` 引用块防误删与多行引用修复（[reconstruct.js](lib/reconstruct.js)、[troubleshooting.md](docs/troubleshooting.md)、[configuration.md](docs/configuration.md)）**：
  - 扫描文本建立 `protectedVerbatimLines` 保护集并跟踪重建块状态，将紧随 `> User source (seq \d+), verbatim:` 之后的连续 `> ` 引用正文行排除在后续 repair pass 可替换候选之外，彻底杜绝后续轮次删掉正文仅剩孤儿标题；同步修复多行 `source.text` 每行补全 `> ` 前缀（剥离首尾空行）；
  - 补充 `README.md` / `README.en.md` 关于从 `0.7.0 / 0.7.1` 升级及单文件运行时入口的提示，并在故障排查/配置文档明确 `auditBlockOnLoss: false` 仅放宽 `coverage`、`> 5M tokens` 超大历史会话可临时关闭 `auditEnabled` 完成迁移后立即恢复 `true`。

## [0.7.1] - 2026-12-02

- **M1 历史回查批量与吞吐封顶（[tools.js](lib/tools.js)、[history.js](lib/history.js)、[history-search.js](lib/history-search.js)）**：
  - `history_read` 新增向后兼容批量参数 `seqs`（上限 8 条、去重保序、跨 span 自动分组并复用解压缓存），共享单份 `HISTORY_SNAPSHOT_WARNING` 头，并支持总字符预算截断与精确定位切片指引；兼容 GPT 严格 Schema 空数组 `seqs: []` 与 `charOffset: 0` / `charLimit: 16000|60000` / `pattern: ""` 默认值；
  - `history_search` 在预算内自动内联短条目（`<= 1200` 字符标注 `[complete entry; no follow-up history_read needed]`）、附带命中行号 `L<n>` 与批量读取提示，减少“先搜再读”二次往返；
  - 收紧 `history_read`（含 `full: true`）默认分页与硬顶：非 `raw` `limit` 默认 `10` / 上限 `40`，`RAW_PAGE_LIMIT = 10`、`RAW_CHAR_BUDGET = 24000`，`onlySeq` 无切片默认 `16000` / `full: true` 上限 `24000` 改为头尾预览+切片引导，杜绝单次倾倒触发二次压缩自爆；同步精简 4 个常驻工具 Schema 至 `2,073` 字符 / `519` DSH tokens。
- **M2 Stage-1 确定性减重与样板去重（[microcompact.js](lib/microcompact.js)、[memory-policy.js](lib/memory-policy.js)、[persisted-output.js](lib/persisted-output.js)）**：
  - `microcompact` Pass A 新增幂等只读查询命令（`git status`/`diff`、`ls`/`find`/`grep`/`rg` 等）安全去重，严格排除非零退出码/报错输出、`hotToolSeqs` 及写状态命令；
  - [memory-policy.js](lib/memory-policy.js) 对完全逐字重复的跨轮样板段落仅保留最新份，同时完整保护所有参数差异约束；
  - M2-1 `exp3` 在线复测完成（`auto/gpt-6.1-sol`，实付 `$0.2283`）：Pure-Flood 准确率 `6/6` vs `6/6`、对抗错例 `0` 误下盘、`0` 破缓存、Token `-69.98%`、费用 `-73.51%`，但 `p95TotalMsDeltaPct = +96.55%`（`33498ms → 65841ms`）未过 `<= 5%` 门禁，按实测门禁拍板为 **NO-GO**，维持 `DEFAULT_PERSISTED_OUTPUT_CATEGORY_THRESHOLDS` 全分类 `32768`。
- **M3 重试 KV 断点保护、`cR=0` 自适应紧凑输入与轻量摘要模型提示（[prompt.js](lib/prompt.js)、[cache-health.js](lib/cache-health.js)、[summary.js](lib/summary.js)、[client.js](lib/client.js)）**：
  - 摘要重试与字数收缩提示改由末条 `user` 消息的独立第 2 个 `{ type: 'text' }` content block 追加，保持第 1 个固定指令块与首轮字节级一致，既保护 KV 前缀缓存断点，又避免连续 `role: 'user'` 触发上游 `400`；
  - 新增内存态带 TTL 的 `lib/cache-health.js` 缓存观测器，仅在同时满足“大输入 `>= 8192` tok + 明确返回数值 `cacheReadTokens`/`cachedInputTokens`（`undefined` 绝不误判）+ 连续 `>= 2` 次 `< 5%` 命中 + 不修改持久化配置”时自动退回紧凑输入；
  - 设置页处于“跟随当前会话模型（`provider === ''`）”时显示独立轻量 `summarizationModel` 推荐提示条。
- **M4 `sessionMemoryMode: 'jit'` 并发协调、双模型 A/B 验证与默认锁定（[session-memory.js](lib/session-memory.js)、[span-commit.js](lib/engine/span-commit.js)）**：
  - 打磨 `'jit'` 前台 `waitForWithin`、短会话零后台调用及前缀增量复用衔接；双模型有界 A/B 实测验证 `short-01` 零额外调用且 DeepSeek `B10`/`B01`/`B03` 均命中 `exact` 复用、延迟降 `97.4%–100%`，但 GPT `B03` 准确率回撤 `-12.50 pp`（`50.0%` vs `62.5%`）且 `B10` 未能在 30s 内复用、费用 `+6.28%`，判定 **NO-GO**，默认 `sessionMemoryMode` 维持 `'off'`。
- **M5 社区高频高价值项收口**：
  - **Issue #27**：新增工作区相对排除列表 `postCompactReinjectExcludeGlobs`（默认 `[]`，上限 `64` 条 / `256` 字符，严格线性 $O(N \cdot M)$ 无 ReDoS 段级通配符匹配）与精确工作区根路径覆写开关 `postCompactReinjectWorkspaceOverrides`（默认 `{}`，`Record<string, boolean>`，上限 `64` 条 / `512` 字符，支持 Windows 大小写不敏感、正反斜杠与 `realpath` 规范路径匹配，热生效并挂载至设置页文本框；[file-reinject.js](lib/file-reinject.js)、[settings-schema.js](lib/settings-schema.js)、[config.js](lib/config.js)、[summary-config.js](lib/summary-config.js)、[client.js](lib/client.js)）；
  - **Issue #30**：在 [audit/compaction.js](lib/audit/compaction.js) 新增严格词法护栏豁免同一消息内紧邻口语负向自修正残句（`isColloquialNegativeSelfCorrectionFragment`），经对抗单测验证绝不漏判 `别删`/`不要推送`/`别删除主库`/`不要修改密码` 等真实短动宾禁令；
  - **Issue #26（P2-4）**：[parallel-fold.js](lib/engine/parallel-fold.js) 针对无 `focus` 且无缩减空间的极简历史实现 0 模型调用快返 `NOTHING_TO_COMPACT`（不记入熔断计数）；
  - **Issue #28**：[failure-diagnostics.js](lib/failure-diagnostics.js) 在 `COMPACTION_CAPACITY_BLOCKED` 中追加 `retainedTailTokens > retainTokens * 1.5` 的偏差倍数与减重建议。
- **M6 超大会话稳定性、路径缓存与审计细项精修**：
  - [file-reinject.js](lib/file-reinject.js) 与 [disk-liveness.js](lib/disk-liveness.js) 引入单次调用局部路径解析缓存（保留真正读盘前的 `realpathSync` TOCTOU 逃逸复验）；
  - [storage-path.js](lib/storage-path.js)、[summary-budget.js](lib/summary-budget.js) 与 [span-commit.js](lib/engine/span-commit.js) 新增 `ARCHIVE_PLANNING_BYTES`（`24 MiB`）归档预切分及摘要前 `32 MiB` 预检失败保护（`ARCHIVE_FAILED`）；
  - [shared.js](lib/engine/shared.js)、[index.js](lib/index.js)、[migration.js](lib/engine/migration.js) 与 [resumable.js](lib/engine/resumable.js) 补齐跨引擎全局会话忙态守卫（`GlobalBackedBusySet`）、`runMaintenance` 占用意向归一化为 `busy`，以及长循环事件循环让渡；同步完成 [audit/clauses.js](lib/audit/clauses.js)、[audit/numeric.js](lib/audit/numeric.js) 与 [audit/compaction.js](lib/audit/compaction.js) 3 项审计细修。
- **M7 结构化零正文压缩遥测与回归门禁**：
  - [stage-trace.js](lib/stage-trace.js)、[span-commit.js](lib/engine/span-commit.js)、[fallback-guards.js](lib/engine/fallback-guards.js)、[parallel-fold.js](lib/engine/parallel-fold.js)、[summary-budget.js](lib/summary-budget.js)、[failure-diagnostics.js](lib/failure-diagnostics.js)、[engine.js](lib/engine.js) 与 [command-compact.js](lib/command-compact.js) 记录并严格按白名单净化无正文遥测字段（`beforeTokens` / `afterTokens` / `compressionRatio`、`checkpointBreakdownBytes`、`stagePath`、`summaryInputMode`、`auditRejectCount`、`auditFallbackUsed`），同步写入内存态 `compactionTelemetry`、诊断包 JSON `measurements.telemetry` 以及 `/compact` / `/compact <focus>` 成功回执文本；新增 [v071-efficiency-and-tools.mjs](test/v071-efficiency-and-tools.mjs) 与 [v071-community-and-scale.mjs](test/v071-community-and-scale.mjs)（`112` 套 / `1,697` 项全通过）。
- **Issue #34 结构化审计减法与归因/入口修复**：
  - [audit/numeric.js](lib/audit/numeric.js) 与 [audit/clauses.js](lib/audit/clauses.js) 过滤 ISO 日期与明确日期区间、Markdown 状态表及首列序号，先去噪再匹配紧邻参数赋值键与括号内代码表达式，剔除无指令语义的纯文件名体积快照；
  - [audit/compaction.js](lib/audit/compaction.js) 为超集极性合并检查补齐 `isInstructionLine(line)` 守卫；
  - [summary.js](lib/summary.js)、[audit-reject.js](lib/audit-reject.js)、[failure-diagnostics.js](lib/failure-diagnostics.js) 与引擎/续传调用链拆出单次尝试 `attemptFallbackSkippedReason` 避免终局聚合原因回溯串台，并区分 `CONSTRAINT_LOST` 非 `coverage` 冲突（`value`/`condition` 等）的排查引导（明确 `auditBlockOnLoss: false` 仅放宽覆盖率漏写）；
  - [index.js](lib/index.js) 为 `readEntryName(listenerThis, raw, resolved)` 增加 7 路安全探测与清洗，消除运行期 `"entry": "unknown-entry"` 占位。
- **路线 A：4 项带护栏纯结构审计修复 + 严格 Fail-Closed Stage-B 冲突微裁判（[audit/polarity.js](lib/audit/polarity.js)、[audit/compaction.js](lib/audit/compaction.js)、[audit/clauses.js](lib/audit/clauses.js)、[audit/numeric.js](lib/audit/numeric.js)、[memory-policy.js](lib/memory-policy.js)、`lib/audit-verifier.js`）**：
  - **键空间确定性 Last-Write-Wins 覆盖**：在满足“无条件无例外、非问句非过去叙述、有效指令/显式赋值、严格 Scope 支配（局部/条件/过去时绝不覆盖全局）、单一无歧义新值” 5 条护栏时，仅精准忽略旧句被合法覆盖的布尔开关 / `--flag` 键（同句未覆盖兄弟键如 `forbidDropTable=true` 仍 100% 强制拦截），并在 [memory-policy.js](lib/memory-policy.js) `revises()` 同步独立单开关覆盖；
  - **极性 `enclosingSentence` 整句自洽**：为 `reason === 'polarity'` 补齐整句自洽复验，消除逗号切分丢否定词误杀，同时 100% 保留多句反转硬拦截；
  - **合并 bullet Peer 数字归属校验**：当本句全数字完整存活且无区间方向反转时，若多出数字均归属其他活跃同作用域且具实质非数字主题重叠（防串数）的约束句，判为合法合并；
  - **CLI Flag 极性精准双修**：在 `conflictForPair` 中将 CLI flag 冲突检查收拢至 `isInstructionLine` 护卫内、`extractCliFlags` 排除紧跟在 `--flag` 之后且无禁用声明的实测失败描述（如 `did not advance`），并在 `hasRequirementNumericCue` 弱能力/猜想情态下剥离行内反引号 `--flag=val`；
  - **Stage-B 轻量冲突微裁判**：新增 `lib/audit-verifier.js`（配置项 `auditSemanticVerifier`，默认 `true`，热生效），仅在 `reconstruct` 未产出合格摘要后对 `1–3` 条纯 `condition` / `value`（排除所有非百分号差别的硬数值篡改）冲突发起防注入 Fail-Closed JSON 复核（每次尝试至多 `1` 次、单次压缩至多 `2` 次、`maxTokens: 384`、独立短超时且不计入 `summaryAttempts`/`streamDispatches`），`hard_provenance`、极性、覆盖率、硬数值篡改、区间/关系/例外与进度/结构校验**永不进入微裁判**；新增 [v071-audit-architecture.mjs](test/v071-audit-architecture.mjs)。
- **回合级连续回查防死循环护栏与重复短路（[tools.js](lib/tools.js)、[region.js](lib/region.js)）**：
  - 在 `registerHistoryTools()` 接入纯内存 `256` 会话 LRU 追踪器 `createTurnRecallTracker()`（零落盘、零配置、零膨胀常驻 `HISTORY_TOOLS` Schema）：按 `turnKey` 与 `replaceGeneration` 归档版本做同回合完全重复调用即时短路；按**连续**无其他业务工具穿插的 `history_*` 连击计数（第 `1–2` 次静默，第 `3–4` 次附 `Recall budget note` 并隐藏翻页 `Tip`，第 `5+` 次首尾附软收敛护栏 `Recall loop guard` 保留最终精准 `history_read` 出口，绝不硬阻断）；无命中提示仅在全归档完整可读时引导直接作答，[region.js](lib/region.js) 检查点归档指针补充停止准则。
- **全量 4 臂双模型开放基准评测与收尾质量加固（[report.md](docs/benchmarks/v0.7.1-full-4arm/report.md)、[summary.json](docs/benchmarks/v0.7.1-full-4arm/summary.json)、[testing.md](docs/testing.md)）**：
  - 补齐 `B05` `INCOMPLETE: max-tokens` 思考饿死变参重试与 L6 可恢复衔接（[meter.js](lib/meter.js)、[summary.js](lib/summary.js)、[routing-budget.js](lib/engine/routing-budget.js)、[parallel-fold.js](lib/engine/parallel-fold.js)）、动词布尔开关 LWW 与复合句混合极性精确匹配护栏（[audit/polarity.js](lib/audit/polarity.js)、[audit/normalize.js](lib/audit/normalize.js)）、历史日期头与多轮回放日期锚定保护（[date-grounding.js](lib/date-grounding.js)）以及并发回查原子计数与工具描述止损引导（[tools.js](lib/tools.js)、[history.js](lib/history.js)）；
  - 在独立开源评测库 [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench) 完成 `compaction-weave v0.7.1` vs `dsh-basic` vs `billion-context 0.1.218` vs `uncompressed` 全量 4 臂双模型基准评测（`12` 题库 `48` 道 `curated` 任务、`168` 项前置自检与只读 `replay-verify` 100% 一致）：双模型均居 **#1 ★ Frontier (质量领先)** 且保持 **`100.00%`** 零失败完成率（GPT-6.1 Sol Pooled 保持率 `100.37%` / Official-Only `100.39%`、`+3.99 pp` vs `dsh-basic`、`B05` 唯一救活 `1/3`；DeepSeek-V4.1-Flash Pooled 保持率 `109.37%` / Official-Only `110.00%`、`+11.17 pp` 与 `5W-6T-0L` vs `dsh-basic`、`B06` `2/2 = 100%` 救活），全量离线回归 `113` 套 / `1,719` 项通过（0 失败）。

## [0.7.0] - 2026-11-29

- **Phase 0：真实流级计费记账、原因码可观测性与按区间作用域失效**：
  - [summary.js](lib/summary.js) 将 `options.beforeRequest` 下沉对齐至真实 `ctx.llm.stream(stepOptions)` 分发循环层级（并精确传递 `requestStarted` / `streamStep`），封堵 `UNSUPPORTED_REASONING_EFFORT` 降级时仅记账 1 次却实际发出 2 次底层流的漏洞，确保任何推理强度回退均受单周期真实流次数硬上限约束；
  - [stage-trace.js](lib/stage-trace.js) 结合 [cache-policy.js](lib/cache-policy.js)、[session-memory.js](lib/session-memory.js)、[parallel-fold.js](lib/engine/parallel-fold.js) 与 [fallback-guards.js](lib/engine/fallback-guards.js)，复用内存态 `onEvent` 通道记录脱敏后的结构化原因码（如 `checkpoint-cap` / `insufficient-saving` / `retired-prefix` / `unbalanced` / `continuation-envelope`、`stage1-sufficient` / `below-high-water` / `jit-trigger-blocked` / `pending-input`、`full-active` / `shrunk-active` / `no-active` / `bare` 等），不新增落盘文件、不泄露正文；
  - 统一 [session-memory.js](lib/session-memory.js)（后台完成提交与前台 `waitForWithin`）及 [routing-budget.js](lib/engine/routing-budget.js) 尾部落盘触发点三条路径的按 `coveredSeqs` / `coveredThroughSeq` 作用域失效逻辑：严格不相交的纯尾部追加/下盘保留在途及已预热候选，碰触区间、`reset`/`restore` 或未知范围则立即失效，失效绝不重置当前周期计费计数 `callsUsed`，且消费前仍重验 `sourceHash`、区间连续性、工具配对、策略指纹与跨代 `retired` 约束。
- **Phase 1 & P0 收口：确定性体验核心升级与 `tools.js` 严格 Schema 兼容修复**：
  - 统一 [tool-preview.js](lib/tool-preview.js) 与 [tools.js](lib/tools.js) 的 1-based 物理 `[L#]` 行号坐标系（支持代码自带行号旁标注 `(src:N)` 及多文本块 `computeBlockLineOffsets` 对齐），并在 `history_read`（带 `seq`）中新增行切片（`lineStart`/`lineEnd`）与字面子串过滤（`pattern`，`toLowerCase().includes()` 无 ReDoS、`±2` 行上下文聚簇、超长单行/响应严格封顶），在进入 `JSON.stringify` 分块前直达可读片段，并在所有折叠存根中引导使用；
  - 修复 [tools.js](lib/tools.js) 对 GPT 严格 JSON Schema 自动填充默认可选字段（`charOffset: 0`、`charLimit: 60000`、`raw: false`、`pattern: ""`）的四处同源兼容边界（取消误报切片参数互斥、单 `seq <= 60 KiB` 防误切 JSON 分页、在切片/`attachmentId`/`compactionId` 翻页分支统一将 `pattern: ""` 视同省略，同时保留显式 `raw: true`/`charOffset > 0`/`charLimit < 60000` 冲突拦截）；
  - [tool-preview.js](lib/tool-preview.js) 新增 Tier-Test（jest/vitest/mocha/node:test/tap/pytest/go/cargo，支持保留 DSH `isError: false` 末尾 `[exit code: N]` 并优先护送异常诊断行，绝不将 `[exit code: 0]` 当作成功证明）与 Tier-Build（编译汇总 + 跳过 lockfile 仅按 `[L#]` 索引 diff）；
  - [proactive.js](lib/proactive.js) 收紧 `context_compact` 仅限安全增量区间（`strictIncremental`），无合法增量范围时清晰跳过且不静默升级为全历史重写或启动 `continuation`；
  - 经纯叶子 SSOT [settings-schema.js](lib/settings-schema.js) 在 [client.js](lib/client.js) 顶部提供 3 档热保存体验预设（`balanced` 推荐、`cost-control`、`fast-long`；绝不改写摘要路由与审计红线）及同步压缩超 `12s` 温和一次性临门预热提示；顺带修复 [span-commit.js](lib/engine/span-commit.js)、[parallel-fold.js](lib/engine/parallel-fold.js) 与 [session-memory.js](lib/session-memory.js) 缺失 `cachePreservePrefix !== false` 检查的细节。
- **Phase 2–3：按实证锁定默认配置与干净打包收口**：
  - **实验 1（单 span 动态 Checkpoint 估价）→ 转默认 `true`**：在 [cache-policy.js](lib/cache-policy.js) 与 [fallback-guards.js](lib/engine/fallback-guards.js) 为非 continuation 单段自动压缩引入动态估价（`DEFAULT_DYNAMIC_CHECKPOINT_ESTIMATE = true`）与局部预算校验/回退出口；80 条离线轨迹净保留前缀 `+368.03%`、净计费 token `-5.21%`、`0/32` 额外回退；`deepseek/deepseek-flash` × `auto/gpt-6.1-sol` 共 12 对实测命中 `12/12` 保前缀、`0/12` 额外回退、`48/48` 零准确率退化、含预热总费 `-3.57%`（压缩+续问净费 `-6.77%`）、p95 TTFT `-30.77%`、p95 总耗时 `-8.32%`；
  - **实验 2（Opt-In `sessionMemoryMode`）→ 默认锁定 `'off'`**（无损迁移 `false → 'off'`、`true → 'continuous'`）：`jit` 模式仅限 `idle`/`turn/end`、高水位 `>=85%`、Stage-1 短路零调用与严格每周期 `<=1` 次真实流派发上限，80 条离线连续工作流同步阻塞 p95 降 `89.89%`，供主动选用 `fast-long` 或 `jit` 的用户零浪费开启；
  - **实验 3（`persisted-output` 分类尾部溢出阈值）→ 保守维持全分类默认 `32768`**：在 [persisted-output.js](lib/persisted-output.js) 实现零误判分类器（`error-or-failure` 识别 DSH `isError: false` 非零 `[exit code: N]` 与异常特征，`code`、`unknown` 严守 `32768`）并保留 `categoryThresholds` 显式接口；因经 `tools.js` 修复后复测 6 组 GPT Pure-Flood 虽达成 `6/6` 准确率与 `-64.04%` 费用，但中段回查引发多轮工具往返使 p95 总耗时从 `3,147 ms` 升至 `14,326 ms`（`+355.23%`），按既定验收门槛不满足延迟约束，`v0.7.0` 将三类纯刷屏默认阈值继续锁定在 `32768` 并纳入 `v0.8.0` 观察池；
  - **工程与打包洁净**：[scripts/files.mjs](scripts/files.mjs) 与 [scripts/check.mjs](scripts/check.mjs) 收紧显式发布脚本白名单，严格排除 `scripts/phase2-v070-experiments.mjs`、`scripts/acon-prompt-eval.mjs`、`.local/` 与临时产物。
- **发布前 P0/P1 真实场景收口与小窗口适配**：
  - **5 项审计假阳性根治（零削弱安全红线）**：[normalize.js](lib/audit/normalize.js) 折叠 Markdown 转义下划线 `\_`、引入跨行大括号/缩进代码/注释屏蔽 `stripCodeAndCommentBlocks()`（保护顶格 YAML/`key: value`、`timeout: 30s` 及未闭合评论外规则）与单行代码语句跳过 `isSingleLineCodeStatement()`；[numeric.js](lib/audit/numeric.js) 剔除行首编号前缀 `0: `/`L10: `（不误伤 `1: 2` / `16: 9` / `12:30` / `port: 8080`）；[clauses.js](lib/audit/clauses.js)、[polarity.js](lib/audit/polarity.js)、[compaction.js](lib/audit/compaction.js) 与 [continuation.js](lib/continuation.js) 新增 `PROHIBIT_CUE_RE` 与 `禁用` 对齐、英文过去叙事 `when` 与让步 `even if`/`only if` 识别、有界中文数字阈值等价、多因子复合子句同区间对比及必要性条件替换匹配，同时严格保持 [audit-fallback.js](lib/audit-fallback.js) 与 [provenance.js](lib/audit/provenance.js) 红线不变；
  - **`EMPTY_SUMMARY` 重试推理强度自动降档**：[summary.js](lib/summary.js) 新增 `applyEmptySummaryEffortDowngrade`（`high/xhigh/max/medium -> low -> minimal -> none`）并严格经每步 `beforeRequest`/`afterRequest` 按真实 `ctx.llm.stream` 分发计账；
  - **小窗口自适应压缩率瘦身（R1/R2/R3，`200K` 大窗口与显式配置原样保留）**：[config.js](lib/config.js) 与 [memory-policy.js](lib/memory-policy.js) 按 `max(1536, floor(thresholdTokens * 0.10))` 自适应 `preserveRecentUserTokens` 并在超预算时按 `maxSingleQuoteTokens`（`max(1024, floor(budget * 0.65))`）整条驱逐超大粘贴体（`archiveEnabled: false` 不缩容）；[span-commit.js](lib/engine/span-commit.js) 为小窗口（`thresholdTokens < 65536`）非分片单 span 自适应缩窄 `targetChars` 至 `[2400, 4000]`（`round(shadowedTokens * 0.16)`）；[parallel-fold.js](lib/engine/parallel-fold.js) 与 [file-reinject.js](lib/file-reinject.js) 为小窗口启用 `netFreedBytes * 0.25` 联合尾巴封顶，超限时按整段省略 `workReport`（留归档指针）并逐级收敛 `active-workspace-files`；新增 [test/v070-p0-audit-realworld.mjs](test/v070-p0-audit-realworld.mjs)。
- **发版前二轮精修（清零 17 次容量/误杀阻断与 B02 延迟回退）**：
  - **覆盖窗口与 R1 驱逐统一对齐（Fix 1）**：在 [region.js](lib/region.js) 令 `recentWindow` 与 `directWindow` 传入统一的 `effectivePreserveTokens` 与 `maxSingleQuoteTokens`（剔除已被 R1 驱逐的超长单条粘贴 `evictedOversizedSeqs` 并修复空窗口兜底不强拉回超大消息，同时保留 `MIN_DIRECT_COVERAGE_TOKENS = 1536` 防显式极小原话配额造成直接跨度审计盲区），并同步贯通 [config.js](lib/config.js)、[fallback-guards.js](lib/engine/fallback-guards.js)、[span-commit.js](lib/engine/span-commit.js)、[parallel-fold.js](lib/engine/parallel-fold.js)、[session-memory.js](lib/session-memory.js)、[continuation.js](lib/continuation.js)、[cache-policy.js](lib/cache-policy.js) 与 [summary-budget.js](lib/summary-budget.js)，在保持全部 `active` 消息硬冲突全局强制生效的前提下消除 `reason=coverage` 死锁；
  - **带行号源码、线性控制流与多行诊断日志剥离（Fix 2）**：[normalize.js](lib/audit/normalize.js) 新增 `unwrapLineNumberGutter()`、`isJsSingleLineControlStatement()` 与 `isStructuredLogLine()`（全线性 $O(n)$ 扫描，无 ReDoS 嵌套回溯），剥离 `1: ...` / `L10| ` 代码行、单行无花括号控制流及连续 `>=3` 行测试/遥测日志块，并完整保留编号自然语言规则（`1: 严禁删除生产库`）与 `key: value`；
  - **未围栏多行 JSON 块剥离与行内反引号例外隔离（Fix 3）**：[normalize.js](lib/audit/normalize.js) 剥离多行未围栏 JSON 对象/数组（含去重后孤立缩进属性段，引号感知括号配平且不误伤单行 JSON 要求）；[clauses.js](lib/audit/clauses.js) 在 `exceptionTarget()` / `stripException()` 遮蔽反引号代码片段（消除 ``except: pass`` 误判，保留 ``except `.env` `` 真实例外）；
  - **`<local-command-caveat>` 剥离、`namespace:slug:` 作用域隔离与枚举号去噪（Fix 4）**：[instruction-source.js](lib/instruction-source.js) 过滤 `<local-command-caveat>`；[clauses.js](lib/audit/clauses.js) 为 `scopesCompatible()` 增加 `namespace:slug:` 隔离与 `conditionParts()` 裸限定词守卫（`EDIT ONLY: ... (only if ...)`）；[numeric.js](lib/audit/numeric.js) 在 `NON_QUANTITY_NUM_RE` 排除句首及冒号后的 `(1)`/`（1）` 枚举序号（保护 `(14/365)` 等数学计算）；
  - **尾项语义对齐、转义星号与结构重试加固（Fix 5）**：[clauses.js](lib/audit/clauses.js) 新增 `prohibit-absence`（`严禁出现 TODO` ↔ `无DRAFT_ONLY/待定/TODO`）及英文间接疑问 `isEnglishIndirectQuestionIf`（`wondering if ...`）；[normalize.js](lib/audit/normalize.js)、[numeric.js](lib/audit/numeric.js) 与 [polarity.js](lib/audit/polarity.js) 归一化 `\*` ↔ `*`；[prompt.js](lib/prompt.js) 在 `SUMMARY_STRUCTURE_INVALID` 重试中显式强约束 9 节结构输出；只读核查 `P0-smoke-04` 布尔覆写表述并出于零布尔反转安全考量延后至 `v0.7.1`。
- **发版前 Issue #26 精准收口补丁**：
  - **P1-2 目的状语主句覆盖支持**：[compaction.js](lib/audit/compaction.js) 接入 `stripPurposeAvoidClause()`（`resolveSafePurposeMain` 护栏确保仅在 `conflicts.length === 0` 且目的分句不含独立数值/缺失作用域或丢条件时放行精简主句，如 `为了避免冲突，请重启服务。` → `重启服务。`，极性反转与带数值目的分句仍严格拦截）；
  - **P1-1 显式作用域覆盖与作用域篡改校验**：[compaction.js](lib/audit/compaction.js) 在存在显式作用域时要求摘要（或 Section 6 原话）命中同作用域覆盖且不误杀合法并句（`测试环境和生产环境均禁止重启。`）与双条保留（同时校验合并句极性反转与仅排他限定扩域）；将 `测试+生产 → 仅生产` 等漏写场景以 `reason: 'coverage'` 拦截并支持重试耗尽按兜底规则补回，将 `测试 → 生产` / `staging → production` 无同域对等约束的篡改明确拦截为 `reason: 'scope'`；
  - **P0-1 / P1-3 / P2-1 多分块部分提交结构化契约与配置/提示补全**：[parallel-fold.js](lib/engine/parallel-fold.js)、[fallback-guards.js](lib/engine/fallback-guards.js)、[engine.js](lib/engine.js)、[manual-error.js](lib/manual-error.js) 与 [failure-diagnostics.js](lib/failure-diagnostics.js) 在已有分块落盘后失败/取消时补齐只读字段 `partialCommit: true`、`committedChunks`、`remainingSeqsCount`、`retryable`、`causeCode`（保留 `cancelled` / `commit` 错误码与续压语义不变），在 [failure-diagnostics.js](lib/failure-diagnostics.js) 为 `CONTINUATION_REQUIREMENTS_TOO_LARGE` 补充可操作调参指引，在 [config.js](lib/config.js) / [index.js](lib/index.js) 启动加载时对越界被钳制的 `continuation*` 参数记录警告日志，并同步中英文 [配置指南](docs/configuration.md)、[原则说明](docs/principles.md) 与 [故障排查](docs/troubleshooting.md)；
  - **P2-5 离线测试去抖动**：放宽 [v060-hardening-regressions.mjs](test/v060-hardening-regressions.mjs) 并发高负载墙钟性能断言阈值（`3000ms` → `15000ms`），并调整 [issue15-hooks-diagnostics-reset.mjs](test/issue15-hooks-diagnostics-reset.mjs) `C3` 篡改字节长度以确定性触发 `STATE_INVALID`（规避 Windows NTFS 时间戳粒度与读缓存命中）。

- **发布前 Issue #31 / #28 治本收口、DSH `0.2.3-alpha.2` 兼容与多引擎互斥声明**：
  - **自带压缩引擎预设自动退让（Issue #31）**：[index.js](lib/index.js) 新增递归检测 `hasReplaceableEngine(rows)` 并限定 `countEngineRows`、`renameOfficialRows`（`replace`）与 `injectBesideOfficial`（`disable-and-inject`）仅在当前预设作用域内存在 `@deepseek-ai/dsh-compaction-basic`（或已改写后的 Weave 引擎）时才改写 `@deepseek-ai/dsh-command-compact`，对自带独立压缩引擎的第三方预设在两种模式下均完整保留原引擎与 `/compact` 命令（返回 `null`）；
  - **第三方 `source.kind` 拦截自引导（Issue #28 治本方案）**：保持 [reference-policy.js](lib/reference-policy.js) 内置白名单仅收 DSH 一方通道（严禁硬编码追加第三方私有 `source.kind` 如 `memory-surface`），改为在 [compaction.js](lib/audit/compaction.js) 透出非 `'user'` 的 `sourceKind`、在 [audit-reject.js](lib/audit-reject.js) 完整保留未登记 `sourceKind` 与 `audit.sourceKinds`、并经 [span-commit.js](lib/engine/span-commit.js) / [session-memory.js](lib/session-memory.js) / [summary.js](lib/summary.js) / [failure-diagnostics.js](lib/failure-diagnostics.js) 于 `CONSTRAINT_LOST` 与 `CONSTRAINT_POLARITY_LOST` 诊断及报错文案中直接点名触发的 `source.kind` 与 `extraReferenceSourceKinds` 自救配置，同步在中英文 [故障排查](docs/troubleshooting.md) 补充示例；
  - **DSH `0.2.3-alpha.2` 全量兼容**：[command-compact.js](lib/command-compact.js) `extractCompactArgs` 兼容无 `/compact` 前缀的参数型 `rawInput`（并避免误解析其他斜杠命令）；[index.js](lib/index.js) 路由处理器接收 `hostPeer` 并校验 `principal?.kind === 'owner'`（保持 `sec-fetch-site` 与同源 `Origin` 校验，放行缺 `Origin` 的本地已准入 `owner` 请求），同时 `getEngineForSession` 优先查询 `ctx.agentPresets.presetForSession(session)`（已切换到第三方无 Weave 预设时不错误回退至旧 `header.agentPreset` 绑定引擎）；[transaction-host.js](lib/transaction-host.js) 基于未修改 DSH `0.2.3-alpha.2` 源码实算并核验 `backend.open` 仅新增只读 `closeCompletion` 路径，补齐原始与归一化 SHA-256 双版本支持；[native-proactive.mjs](test/integration/native-proactive.mjs) 兼容从 `@deepseek-ai/dsh-tools/lib/index.js` 导入 `assertObjectJsonSchema`；
  - **多压缩插件混用自动让出与不受理硬声明**：同步在 [README.md](README.md)、[README.en.md](README.en.md)、[troubleshooting.md](docs/troubleshooting.md)、[en/troubleshooting.md](docs/en/troubleshooting.md) 与 [problem.zh-CN.md](.github/ISSUE_TEMPLATE/problem.zh-CN.md) / [problem.en.md](.github/ISSUE_TEMPLATE/problem.en.md) 明确写入“仅独立接管 `compaction-basic`、自带引擎预设自动退让、严禁多压缩插件混用且混用问题一律不予受理”声明与提交前确认项。
- **发版前终轮精修（`v0.7.0-r3`：B04 原子非散文保护、空壳提示词修复与精准审计收口）**：
  - **P0 非散文代码块/日志原子保留（清零 B04 误拆与误判退役）**：在 [normalize.js](lib/audit/normalize.js) 抽取导出 `nonProseBlockRanges(text)` 并强化无围栏/带行号/截断 JS 片段（含三元分支 `: 0;`、对象属性 `callsUsed: 0,`、链式调用 `addEventListener(...);` 与布尔赋值 `downgradeContinue = true;`）及多行日志/JSON/堆栈识别；[memory-policy.js](lib/memory-policy.js) 对 `revises()` 增加 `isSingleLineCodeStatement` 守卫，按精确 UTF-16 `[start, end)` 原子保留 `nonProseBlock`（不拆句、不去重挖洞、不进入 `superseded`/`cancelled` 或 `RETIRED_MEMORY_REINTRODUCED`，并保留历史整段 fenced 哈希向后兼容回放）及新增多键逗号赋值部分修订支持（含可选标签前缀、布尔/数字/带引号短值及 `key 改为 val` 精准取代）；
  - **P1 42 字符空壳摘要消除与提示词澄清**：[prompt.js](lib/prompt.js) 在中英文规则与近期原话清单尾注明确要求完整输出全部九节正文，仅在第六节保留 `[filled by engine]` / `[由引擎填充]` 占位符；
  - **P1 精准审计与语义对齐（零放宽红线）**：[normalize.js](lib/audit/normalize.js)、[clauses.js](lib/audit/clauses.js)、[numeric.js](lib/audit/numeric.js)、[polarity.js](lib/audit/polarity.js) 与 [compaction.js](lib/audit/compaction.js) 补齐 `whenever` 条件连词、括号尾 `, or <独立动作>` 截断及作用域受限条件拒绝识别（`Refuse prohibited actions` / `as policy requires` / `only allowed tool calls`）、分号链式否定继承（`B05/wal`，含显式模态极性中断）、第三人称过去式叙事 `When` 过滤、弱试探条件过滤、`<available_skills>` 与项目化技能目录列表剥离（保留显式 1–2 行用户指令）、英文缩写否定/展开（`doesn't`↔`does not`）与回指主语predicate覆盖、中文单字 `禁` 否定（排除 `禁用`/`紫禁城`/`不禁`/`禁忌`/`禁区`/`禁令`/`门禁`等）、中文相邻正负拆分（保留 `不能不`/`不得不` 双重否定）、纯 JS 递归下降算术等号右值求值、说话人编号（`角色0`/`Speaker 1`）剥离（不误伤 `保留 3 个角色`）及引用式提示词注入拒执行声明识别；新增 [v070-compat-31-28-alpha2.mjs](test/v070-compat-31-28-alpha2.mjs) 与 [v070-r3-prerelease-fixes.mjs](test/v070-r3-prerelease-fixes.mjs)。
  - **P0 `smoke-04` 审计误杀收口（分号括注防溢出与退役规则逐点语境核验）**：[clauses.js](lib/audit/clauses.js) `inheritSemicolonNegation()` 先剥离括号附注再判定主导极性与中文断链/赋值守卫（消除将肯定赋值括号内否定跨分号扩散至后置 `同时保持...` 的误写），并为 `normalizeConditionalInput()` 剥离非条件/非否定短引语标签（`其补充条件为：“如果...”`）；[memory-policy.js](lib/memory-policy.js) `fieldOrKeyAssign` 优先执行 `explicitKeyUpdate`（含非作用域/非条件短导语前缀）确保显式键更新正确退役旧值，并在 `retiredMemoryPresent()` 中对字面退役词条逐命中点/逐行核验同句及紧邻后句明确退役或禁恢复声明（一处标注已取代而另一处裸列、或句内现行重申与已取消动作复活仍严格拦截，绝不放宽 [audit-fallback.js](lib/audit-fallback.js) 红线）。
  - **发版前架构收口（Fix C / Fix B / Fix D）**：[clauses.js](lib/audit/clauses.js) 导出 `splitContrastClausesWithEnclosing()` 并接入 [compaction.js](lib/audit/compaction.js)（Fix C：仅在 `cNums < sNums`、子句数字全保真且所属完整摘要句满足 `numericFactsEquivalent` 且无同主语错配时，豁免合法逗号分片的 `value` 假冲突，漏数或改数仍硬拦）；在 [compaction.js](lib/audit/compaction.js) 与 [audit-fallback.js](lib/audit-fallback.js) 落地 A/B 分层 Fail-Closed 受控泄压阀（Fix B：`polarity`/`hard_provenance`/`unit`/`range`/`relation`/`exception`/`scope`/所有 `sNums.length === 1` 单数字及同长度/同主语硬数值篡改/`unless`·时序·数值·方向翻转或无条件化及未打标裸项继续 100% 硬阻断；仅保留显式条件线索且无硬篡改的条件歧义，以及 `sNums.length >= 2` 且源数字全保真无篡改的扩展数值歧义，在耗尽重试且总数 `<= 3` 时由审计器显式标记 `heuristicFallbackEligible: true` 走 `<pinned-source-rules priority="verbatim-user-override">` 兜底）；在 [memory-policy.js](lib/memory-policy.js) 收口 `RETIRED_MEMORY`（Fix D：保持逐命中点核验与 `RETIRED_MEMORY_REINTRODUCED` 永不走 fallback，并在 `memoryPolicyInstruction` 中引导仅输出最新生效值、不复述被取代旧值；同步修复 fenced 块内纯散文与 `<system-reminder>` 共存拆分边界）。

## [0.6.0] - 2026-11-28

- **6 层无环审计拆分与 8 域引擎模块化（Phase 4–6）**：
  - 将 [audit.js](lib/audit.js) 拆分为 6 层无环子模块（[lib/audit/normalize.js](lib/audit/normalize.js) → [numeric.js](lib/audit/numeric.js) → [clauses.js](lib/audit/clauses.js) → [polarity.js](lib/audit/polarity.js) / [provenance.js](lib/audit/provenance.js) → [compaction.js](lib/audit/compaction.js)），将 [engine.js](lib/engine.js) 拆分为 8 个领域模块（[lib/engine/](lib/engine/shared.js)），并将设置元表抽为单一事实来源 [settings-schema.js](lib/settings-schema.js) 驱动声明式 [client.js](lib/client.js) WebUI；在 [scripts/check.mjs](scripts/check.mjs) 中对全部 `91` 个非客户端 ESM 模块强制执行 **`0` 环 DAG** 拓扑校验。
- **覆盖率范围开关、`audit-reject` 可观测性与冲突提示（Track A，回应 Issue #11 后续）**：
  - 新增可热配置 `auditCoverageScope`（默认 `'recent'`，可选 `'span-new'` / `'all'`），将纯词面覆盖率检查收敛在近期原话保留窗口与本跨度新增原始 `user/message`（避免超长旧会话迁移因数百条早期历史导致数学死锁），同时所有硬冲突红线（`polarity` / `value` / `unit` / `condition` / `range` / `relation` / `exception` / `reference` / `provenance`）在三档下始终全局强制执行；
  - [audit-reject.js](lib/audit-reject.js) 落盘记录新增 `summaryChars`、`trigger`、`audit.coverageThreshold`、`audit.softCoverageCount`、`audit.auditFallbackSkippedReason`、`audit.lostCount` 与 `audit.lost` 诊断字段；
  - 设置页与对话 Dock 新增 `engineActive` 接管冲突横幅与 `ReactDOM.createPortal` 兼容转换/接管确认弹窗。
- **纯 JS BM25F 归档检索、相对日期锚定与 Tier-4 预览（Phase 2–3 & Track B）**：
  - 新增零外部依赖 BM25F 多字段检索引擎 [history-search.js](lib/history-search.js)（CJK 双字切分 + 英文词干提取、子模 Top-K 去冗余排序、2-hop 工具调用关联与按 span 局部失效及单会话字节封顶的有界 LRU 缓存）；
  - 新增 [date-grounding.js](lib/date-grounding.js) 确定性相对日期日历锚定（跳过 `tool/result`、`runtime-context` 与 `<system-reminder>`/`<untrusted_reference>` 并限幅 `tzOffsetMinutes`）、[tool-preview.js](lib/tool-preview.js) Tier-4 关键散文与显式失败绕过预览，以及摘要输入非对称助手消息瘦身；
  - 修复 [tools.js](lib/tools.js) 在 OpenAI 严格工具模式下传入 `attachmentId: ""` / `null`、`seq: null` / `""`、`compactionId: " "` 与 `charOffset`/`charLimit: null` 导致 `history_read` 误报缺 `compactionId` 或强制切入 raw 分块的问题（[tools-image-meta.mjs](test/tools-image-meta.mjs) 补入回归）。
- **合入 Issue #19 桌面端 RPC Token 与全链路安全 / 并发 / 审计加固（Phase 1 & 双方发版门禁闭环）**：
  - 合入 `v0.5.3-hotfix.1` 的 [index.js](lib/index.js) `webserver/index-inject` 进程级随机 `x-weave-rpc-token`（`timingSafeEqual`）与同源兜底，补齐 `conn.admit()` 非 `owner` 角色（如 `share-viewer`）`403` 拦截、未知非空 `connection` 默认拒绝、`401` 回环宿主/Socket 校验、已鉴权 `owner` 忽略过期旧 Token、`413` 超限状态码、`gate-receipts.jsonl` 剥离 sibling 配置仅落盘计数摘要与 `0o700`/`0o600` 滚动上限；
  - 统一 [redact.js](lib/redact.js) 线性防 ReDoS 私钥/凭据脱敏（覆盖未闭合/错标签/缩进引号 PEM、`PGP PRIVATE KEY BLOCK`、`github_pat_`、裸三段 JWT、带密码 URL 及显式键名右侧 40 位 AWS Secret，误杀零容忍保留 40 位 SHA-1），[file-reinject.js](lib/file-reinject.js) 对正常代码文件启用 `+4 KiB` 有界预读并在敏感路径拦截新增 `.envrc`、`*.tfvars`/`*.tfvars.json`、`auth.json`、`service-account*.json`、`.aws/config`、`*.p8`、`*.ppk`；
  - 加固 [state.js](lib/state.js) / [continuation-progress.js](lib/continuation-progress.js) / [session-memory.js](lib/session-memory.js) 跨进程与 `worker_threads` 共享排他锁回收（`threadId`、`(dev, ino)`、老化 `.lock` 回收与独立 `finally` 清理）、`runConcurrentPool` 分离排空 `inFlightCommits`、[summary.js](lib/summary.js) / [routing-budget.js](lib/engine/routing-budget.js) `resolveModelInfo` 超时竞赛、[config.js](lib/config.js) 全窗口单调 `headroomTokens` 分段上限，以及 [engine.js](lib/engine.js) / [recovery.js](lib/engine/recovery.js) `_overflowRetries` 按 `agent` 精准清理与 [migration.js](lib/engine/migration.js) 二次提交前严格/原子日志复核；
  - [lib/audit/](lib/audit/provenance.js) 修复 `[seq N]` 复合声明拆分与实体/数值验源、窄化 `NEGATED_OR_PENDING_APPROVAL_RE` 并于 `instruction-source.js` `textRanges` 跳过代码块引用标签；修复 `clauseMatchesSingle` 传入 `{ negated }`、布尔箭头 `->` 前置保真、英文缩写否定（`cannot`/`shouldn't`/`mustn't`）与局部 `and` 切分、轻量开闭严格不等式（`<`/`>`/`小于`/`大于`）及自动兜底 / `/compact <focus>` 仅柔化纯 `coverage`（保留 `auditBlockOnLoss: false` 手动逃生阀）；同步修复 [reconstruct.js](lib/reconstruct.js) 围栏代码块隔离、[history.js](lib/history.js) 带属性标签剥离、[audit-reject.js](lib/audit-reject.js) 截断超长 `audit.lost` 与 [client.js](lib/client.js) `summaryTimeout` 精度、`loadError` 文案及 `sessionMemory` 状态同步；新增 [v060-audit-hardening.mjs](test/v060-audit-hardening.mjs) 含第 6 节原生 V4 检查点端到端回归。
- **独立审计全链路加固（`aff2666` 后置加固收口）**：
  - [audit/polarity.js](lib/audit/polarity.js)、[audit/clauses.js](lib/audit/clauses.js) 与 [audit/provenance.js](lib/audit/provenance.js) 修复 CLI Flag/布尔开关跨动作否定短路、反向无授权 Lookahead 豁免、`passesTrailingCompanionGuards` 缺动作/目标/数值校验与非翻转分句对称覆盖率（同时保持 `零报错`/`error-free` 等价改写）；[config.js](lib/config.js)、[source-provenance.js](lib/source-provenance.js) 与 [reference-input.js](lib/reference-input.js) 对 `extraReferenceSourceKinds` 校验与 XML 属性转义；[region.js](lib/region.js)、[audit/compaction.js](lib/audit/compaction.js)、[constraint-scope.js](lib/constraint-scope.js) 与核心引擎打通跨代撤销 `provenanceRetiredDecisions` 传输，[memory-policy.js](lib/memory-policy.js) 与 [reconstruct.js](lib/reconstruct.js) 修复条件规则前缀误注销、词边界/保留规则回放、分桶线性消重及列表前缀保留；
  - [index.js](lib/index.js) 为 `enginePresetOf` 补齐 `ctx?.get?.('agentPreset')`/`agentPresets` 与 Cordis fiber 谱系查找并为旧版 `conn.requestRejection` 加 `try/catch` 隔离；[summary-config.js](lib/summary-config.js) 与 [client.js](lib/client.js) 修复单字段损坏擦除全盘、独立数值键 `clear`、非字符串强转、未修改字段覆盖写盘及 `config: null` 重载残留；[file-reinject.js](lib/file-reinject.js)、[redact.js](lib/redact.js) 与 [history.js](lib/history.js) 加固截断凭据收尾与 PEM 错标/短尾边界、计入 `CompactBM25FIndex` 真实堆估算，并在引擎验证/提交路径增加单周期 I/O 缓存、防重复遥测及 `auditFallbackSkippedReason` 回填（[v060-audit-hardening.mjs](test/v060-audit-hardening.mjs) 补入回归）。
- **安全边界、RPC 鉴权、会话记忆压缩与 UI 竞态加固（`8c05d59` 复核收口）**：
  - [redact.js](lib/redact.js)、[file-reinject.js](lib/file-reinject.js) 与引擎错误通道（[span-commit.js](lib/engine/span-commit.js)、[migration.js](lib/engine/migration.js)、[engine.js](lib/engine.js)）补齐行首引用/diff 前缀剥离、密码含 `@` 的 URL 凭据脱敏、`rk_`/`npm_`/`pypi-` 前缀、`O_NONBLOCK` 非常规文件防护与敏感凭据路径拦截、紧凑重注入上限（`retainTokens × 2.0`）、Base64 块脱敏，以及 `compaction/end.error` 凭据 scrubbing（`redactErrorText`）；
  - [index.js](lib/index.js) 在无 `connection` 或缺失 `socket.remoteAddress` 时按 `401`/`403` fail-closed，收紧 `getEngineForSession` 跨 preset 匹配返回 `null`，并将真实 `failureThreshold` 贯通 [state.js](lib/state.js) / [transaction.js](lib/transaction.js) 的可恢复摘要；
  - 修复 [fallback-guards.js](lib/engine/fallback-guards.js) 降级结果合并、[shared.js](lib/engine/shared.js) / 提交与折叠路径的未提交归档清理（`cleanupUncommittedArchive`）、[transaction.js](lib/transaction.js) 熔断清零顺序与 [parallel-fold.js](lib/engine/parallel-fold.js) 并发中止态对账；[session-memory.js](lib/session-memory.js) 落盘剥离第 6 节原话并加 `_oversizedRuns` 退避，[client.js](lib/client.js) 移除未改动表单默认参数注入、支持 `.5` 并拦截科学计数法输入、修复卸载/竞态保护与 Dock 完成态遥测，全部本地状态目录补齐 `0o700` 权限。
- **授权溯源撤销、长摘要极性索引、凭据拦截与引擎异常收口（`1da260d` 复核加固）**：
  - [audit/provenance.js](lib/audit/provenance.js) 在处理 `retiredDecisions` 取消记录与孤立口语取消语（`Never mind`、`算了`、`不用了`、`取消上一条`）时同步从 `activeGrants` 移除被撤销序号与同目标早期授权，[audit/polarity.js](lib/audit/polarity.js) 为 `DISABLE_ENABLE_CUE_RE` 补全屈折变形（`disabling`/`enabling`/`allowing`/`permitting`），[audit/clauses.js](lib/audit/clauses.js) 将否定上限（`must not exceed N`）等价映射为含界上界 `at most`/`<=`；
  - [file-reinject.js](lib/file-reinject.js) 新增 `.ssh/config`、`serviceAccountKey.json`（驼峰）及 `appsettings.*.json` 路径拦截，[redact.js](lib/redact.js) 补齐 `whsec_`、`GOCSPX-`、Slack Webhook、`Authorization: Token`、`client_secret` 与 JS `+`/`\` 多行未闭合 PEM 块脱敏；
  - [engine/fallback-guards.js](lib/engine/fallback-guards.js) 为 `prepareAutoCompaction` / `compactIfNeededInner` 外层异常路径补全 `_busy` `try/finally` 释放，[engine/resumable.js](lib/engine/resumable.js) 与 [engine.js](lib/engine.js) 修复 `paused_failure` 同步熔断防 `pressure` 覆盖、确保 `agent/pre-step` 自动续传正常触发 `weave/pre-compact`（取消仅优雅跳过当前续传）与 `weave/post-compact`，[history.js](lib/history.js) 在 `writeSpan` 写入前执行 `maxDecompressedBytes`（`32 MiB`）预检，[session-memory.js](lib/session-memory.js) 对 `_oversizedRuns` 限定 `512` 条有界容量并在 `session/disposed` 清理。
- **Issue #22 / #23 / #20 诊断精度、窗口兜底可观测性与 `beforeRequest` 超时闭环**：
  - 修复 [failure-diagnostics.js](lib/failure-diagnostics.js) 在零失败、`errors` 为空且无 `auditFallback` 时因 `auditReports` 非空而误写 `outcome: "recovered"` 的问题（Issue #22），保留真实失败后恢复（含多轮重试后 `accepted-after-reconstruction` 及 `auditFallback`）写入 `recovered` 的语义；
  - 在 [summary-budget.js](lib/summary-budget.js)（`resolveSummaryCapacity` / `assertSummaryCapacity`）与 [routing-budget.js](lib/engine/routing-budget.js)（`resolveSpec`）中记录 `windowLookupFailure`（区分 `missing-resolver` 与经显式白名单及凭据拦截收紧脱敏的 `code`/`name` `lookup-error`，保持 `windowFallback` 与 `CAP11` 契约不变），并在 [failure-diagnostics.js](lib/failure-diagnostics.js)、[engine.js](lib/engine.js) 与 [session-memory.js](lib/session-memory.js) 后台规划/摘要失败路径中透出至 `context`、`errors` 及 `CONTEXT_WINDOW_EXCEEDED` / `SUMMARY_GROUP_TOO_LARGE` 报错说明（正常成功刷新不落盘无关诊断，Issue #23 / PR #24，致谢 @hehe15855）；
  - 在 [summary.js](lib/summary.js) 将 `options.beforeRequest` 纳入与 `abortPromise` 的 `Promise.race`（Issue #20 补齐），防止阻塞型回调绕过 `summaryTimeoutMs` 或触发未捕获拒绝；同步在 [failure-diagnostics.mjs](test/failure-diagnostics.mjs)、[session-memory.mjs](test/session-memory.mjs) 与 [summary-timeout.mjs](test/summary-timeout.mjs) 补齐回归用例。
- **全量盲审后置安全、并发、容量与审计回归加固（`577e0de` 收口）**：
  - [redact.js](lib/redact.js) 与 [file-reinject.js](lib/file-reinject.js) 补齐带行号 PEM / PGP 块与单行 JSON 未闭合 PEM 脱敏、`*_API_KEY`/`WEBHOOK_SECRET` 通用键名脱敏消歧（消除 `[redacted]]` 二次命中残留），以及 `.ssh/`、`terraform.tfstate`、`.gnupg/secring.gpg`、`.vault-token`、`.s3cfg`、`.boto`、`.htpasswd` 重注入拦截（保留 `.ssh/authorized_keys`/`known_hosts`/`*.pub`）；
  - [audit-fallback.js](lib/audit-fallback.js)、[span-commit.js](lib/engine/span-commit.js)、[parallel-fold.js](lib/engine/parallel-fold.js)、[fallback-guards.js](lib/engine/fallback-guards.js) 与 [continuation.js](lib/continuation.js) 收紧 `auditBlockOnLoss: false` 仅放行纯 `coverage`、全局强制拦截 `value`/`range`/`condition` 等硬冲突；补齐 [audit/clauses.js](lib/audit/clauses.js)、[audit/numeric.js](lib/audit/numeric.js)、[audit/normalize.js](lib/audit/normalize.js)、[audit/compaction.js](lib/audit/compaction.js) 与 [audit/provenance.js](lib/audit/provenance.js) 的中文否定比较界限归类、位置 `loc:` 身份匹配、`hasAlternativeCoverage` 索引参数修复、孤立口语取消不毒化后续授权、作用域限定否定撤销与显式全球/无 `all` 撤回生效；
  - [engine.js](lib/engine.js)、[span-commit.js](lib/engine/span-commit.js)、[fallback-guards.js](lib/engine/fallback-guards.js)、[parallel-fold.js](lib/engine/parallel-fold.js)、[continuation.js](lib/continuation.js)、[command-compact.js](lib/command-compact.js)、[progress-tracker.js](lib/progress-tracker.js) 与 [client.js](lib/client.js) 修复手动 `/compact` 先对账崩溃 `'running'` 断点再续传并继承 `originalBackupId`、`compactRegionInner` / `runIdleMicrocompactPasses` 同步 `_busy` 互斥、阈值 `failureThreshold: 1` 下可恢复 `reselect` 优先于终止记账、`continuation` 分页/保留预算双口徑字节+CJK Token 换算、`compactChunksConcurrent` 切片 0 同路由与 `fitsCapacity` 前缀缓存守卫、裸 `/compact` 心跳保留、有效重注入上限追踪及设置页卸载竞态防护（新增 [v060-hardening-regressions.mjs](test/v060-hardening-regressions.mjs)）。
- **工程可靠性收尾、流式归档检索与有界防线契约（`ed90719` 复核收口）**：
  - [engine/resumable.js](lib/engine/resumable.js)、[engine/fallback-guards.js](lib/engine/fallback-guards.js)、[engine/routing-budget.js](lib/engine/routing-budget.js)、[engine/parallel-fold.js](lib/engine/parallel-fold.js)、[proactive.js](lib/proactive.js)、[transaction.js](lib/transaction.js)、[summary-config.js](lib/summary-config.js)、[history.js](lib/history.js) 与 [history-search.js](lib/history-search.js) 修复溢出裁剪重选预算校验、续传 `remainingSeqs` 尾部节点保留、异步滚波 signal/锁隔离、`busy` 免计熔断、`proactive` 损坏状态与 `modelPolicies` 保护、共享框架 $O(N^2)$ 审计索引、字节/Token 口径分离与自适应默认 `24576` 重注入上限、RPC `admission.rejection != null` 与异步 stat 配置缓存，以及超 `8 MiB` 流式归档检索保留跨 span 最新更新锚点与 2-hop 召回；
  - [redact.js](lib/redact.js)、[instruction-source.js](lib/instruction-source.js)、[audit/](lib/audit/compaction.js) 与 [file-reinject.js](lib/file-reinject.js) 补齐 `1→` 行号 PEM、4 空行 PGP、`Basic`/`Token`/`x-api-key`/`db_password`/显式密钥 40 位 hex 及未闭合引号凭据、`1.2.3.` 版本号切分、`<reference>` 内闭合代码块隔离及 `to avoid` 禁令极性边界，并在 [README](README.md)、[README.en.md](README.en.md) 与中英文架构文档明确正则与启发式防线的有界防御契约。
- **工程红线与 UI/遥测闭环加固（`504e01a` 后 3 P1 + 7 P2 + 6Astra 复核封板）**：
  - [summary-config.js](lib/summary-config.js) 与 [client.js](lib/client.js) 修复跟随会话模型时单独保存 `maxTokens` 被误清并在前端同步回填服务端返回值；[routing-budget.js](lib/engine/routing-budget.js) 透传 `preferRequestHeader` 并纳入 `_preStepCache` 全键校验；[history.js](lib/history.js) 与 [redact.js](lib/redact.js) 补齐 `arguments` / `tool-result` / `spanEntries` 深层对象子树与结构化标量凭据完整脱敏；
  - 同步对齐 [client.js](lib/client.js) `401`/`403` 缺 Token 提示与 `messageParams`/节点/流式计时遥测、[engine/resumable.js](lib/engine/resumable.js) `retryCompactionFor` 同步 `_busy` 锁边界、[transaction.js](lib/transaction.js) & [engine/recovery.js](lib/engine/recovery.js) `weave-snip-*` 孤立起始恢复及 `flush` 失败阻断保留、[continuation.js](lib/continuation.js) 重注入遥测与 [reference-input.js](lib/reference-input.js) 二次投影陈旧辅助标签剥离。
- **终审纯工程红线闭环加固（`1f52fba` 后 5 项工程/安全 P1 + 6Astra 二审收口）**：
  - [engine/fallback-guards.js](lib/engine/fallback-guards.js)、[engine/span-commit.js](lib/engine/span-commit.js) 与 [progress-tracker.js](lib/progress-tracker.js) 补齐 `prepareAutoCompaction` / `runContextCollapse` / `emergencySnip` / `compactRegionInner` 跨 `await` 并发锁重检与 `withRun` 并发抑制隔离作用域；[engine/resumable.js](lib/engine/resumable.js) 排除 `retainedOriginalSeqs` 避免不可缩减尾部无限续传；
  - [disk-liveness.js](lib/disk-liveness.js) 与 [file-reinject.js](lib/file-reinject.js) 修复多工作区根路径回退泄漏宿主机绝对路径；[history.js](lib/history.js) 将 `sanitizeArchiveEntry` 升级为结构化模式状态机（默认全量脱敏非信封负载并保留 `tool/call` 与 `tool/result` 配对标识）；[attachments.js](lib/attachments.js)、[history.js](lib/history.js) 与 [tools.js](lib/tools.js) 收敛 `fs` 异常并清理含空格/反引号/非 ASCII/超长截断边界路径避免泄漏 `<DSH_HOME>`。
- **性能与表面隔离闭环加固（`3ea14b2` 后 Round-1 工程红线与 6Astra 复审收口）**：
  - [proactive.js](lib/proactive.js) 将 `weave-compaction-status` 失败回执（含 `_restoreState` 失败路径）收紧为显式 `ALLOWED_SURFACE_ERROR_CODES` 白名单与静态分类模板，完全消除向模型表面泄漏宿主机路径、`diagnosticText`、Cookie/Token 与 provenance/hook 摘录的风险（完整信息仅保留于本地诊断文件与 `warn` 日志）；
  - [continuation.js](lib/continuation.js) 在 `selectContinuationWave` 提取 `createSessionMemorySelector`/`createProgressSelector` 与共用 `renderSourceItem`、预计算 `prefixMinBytes` 无损 $O(1)$ 下界剪枝与无分配分页计数 `countRenderedPages`，保持严格倒序求值以兼容非单调 `workReport` 信封；[memory-policy.js](lib/memory-policy.js) 移除 `byShape` 有损驱逐、允许无约束更新命中受约束旧规则并对受安全门禁保护的纯整数同形模板采用等价签名分组；[instruction-source.js](lib/instruction-source.js) 将 `codeSpanRanges` 重写为单遍线性扫描。
- **工程红线 Round-2 与 6Astra 二审深度加固（`d24e4d2` 后 4 项工程 P1 + 多组 Reduce 续传/表面索引收口）**：
  - [engine/shared.js](lib/engine/shared.js)、[engine/span-commit.js](lib/engine/span-commit.js)、[engine/parallel-fold.js](lib/engine/parallel-fold.js) 与 [engine/fallback-guards.js](lib/engine/fallback-guards.js) 统一接入 `resolveParallelContinuation(policy)`，打通默认并发下的 Map-Reduce 续传自动/手动断点恢复；[continuation.js](lib/continuation.js) 同步补齐多组 Reduce 每组游标与组哈希逐组落盘校验及已完成态一致性校验（`reduceNext` / `reduceMemory` / `reduceGroupHashes`）；
  - [continuation.js](lib/continuation.js) 在 `selectContinuationWave` 中补齐单遍前向 `workReport`、`WeakMap` 按消息约束缓存、`approxTokens` 缓存、`maxFullMemIdx` 分段容量上限二分、`checkpointBudgetTokens` 不可能预算 O(1) 拒载、`pScopeKey` 自定义计量缓存键与基于表面索引 `nodeIndexBySeq` 的重排检查点重复读取界限校验；
  - [memory-policy.js](lib/memory-policy.js) 基于审计数字与覆盖令牌特征实现通用数字形同模无损等价分组，结合高频令牌子签名索引（`heavyTokens` / `byHeavySig`）与公差边界回退消除跨月/百分数/小数等非纯整数桶 $O(N^2)$ 退化并提升 `memoryPolicyInstruction` 惰性/缓存性能；[audit/provenance.js](lib/audit/provenance.js) 按分句及并列授权独立分片（`cancelledClausesBySeq` / `isCompoundPart`）精准吊销被取消子句，保留同句 surviving 兄弟授权；遗留顺序调用计数测试夹具同步显式固定为 `summaryConcurrency: 1`。
- **工程红线 Round-3 与 6Astra 深度验证加固（`77be6f9` 后 3 项工程 P1 + 多轮 6Astra 二审收口）**：
  - [continuation-budget.js](lib/continuation-budget.js) 与 [continuation.js](lib/continuation.js) 为并行 Map-Reduce 接入实时在途并发数扣减（`inFlightCount` / `inFlightMapCalls`）、乱序完成页即时持久化缓冲（`completedMapPages`）与连续前缀排空校验、退出池后置保护（`poolExited`）、`ledgerVersion: 2` / `receipt.callCount` 唯一页账本校验与 `grant` 前置边界先验校验，并在 `migrateLegacyReceiptCallCounts` 按各页历史接受区间 `[lowerCalls, upperCalls)` 反向匹配终态成功调用以支持旧版顺序与 `HEAD` `map-reduce` 检查点无损升级与防篡改 fail-closed；
  - [redact.js](lib/redact.js) 将显式 key 前缀收敛为零回溯断言 `(?:\b|(?<=_))` 消除点号/下划线前缀二次回溯，新增线性扫描器 `scanExplicitSecretValue` / `replaceExplicitClientSecrets` 以支持 1–3 层 JSON 转义引号（`\"` / `\\"` / `\\\"`）及单引号包裹、不截断多级转义内置引号且扩展 `Authorization` / AWS Secret 脱敏；
  - [audit/provenance.js](lib/audit/provenance.js) 隔离并列子句授权 `isCompoundPart`（仅继承前置作用域与外层限定词并新增 `pruneGrantsWithCompoundParents` 同组联锁失效）、支持复合/分号撤回拆分与双向精确实体匹配（`revocationNamedEntitiesMatched`），将 `stripNonQualifyingParens` 与 `stripRevocationCommentParens` 彻底改写为零递归迭代 $O(N)$/$O(N\log N)$ 栈与二分裁切以抵御超深嵌套括号栈溢出与指数退化，保留内部点号标识符、`production/checks` / `` `production.checks` `` / `production.checks` 原子边界、`extractLeadingScopePrefix` 嵌套括号前缀继承及 `dev`/`test`/`local` 对称作用域校验。
- **终版 3 项确定性工程 P1 封板修复（`6d369c1` Pro 四路独立复核收口）**：
  - [engine/recovery.js](lib/engine/recovery.js)、[index.js](lib/index.js) 与 [session-backup.js](lib/session-backup.js) 为 `restoreSessionBackupFor` 与 `backup-restore` RPC 补齐 `activeTransactions`、`progressTracker.hasActiveRun` 及 `_busy` 同步互斥，并对 `syncWeaveAuxStateOnRestore` 的 `weave-state.json` 写/删接入 `withExclusiveFileLock` 排他锁与缓存失效；
  - [engine.js](lib/engine.js) 与 [engine/resumable.js](lib/engine/resumable.js) 在 `agent/pre-step` 自动续传强制传入 `allowPolicyRestart: false` 并仅对显式手动/授权重启开放策略重算，消除策略变更后自动跳过 `CONTINUATION_PENDING_POLICY_CHANGED` 并重置调用预算的风险；
  - [image-budget.js](lib/image-budget.js) 与 [engine.js](lib/engine.js) 修复 `commitVisibleImageOffload` 在 `session.append('image/offload', ...)` 修改内存后吞掉 `flushSession` 持久化异常并错误放行 `isMultimodal400` 降级的问题，统一标记 `surfaceMutated = true` 抛出（[v060-hardening-regressions.mjs](test/v060-hardening-regressions.mjs) 增至 `104` 项通过）。
- **Issue #25 `COMPACTION_CAPACITY_BLOCKED` 可观测性与 CI 稳定化收尾**：
  - [engine/fallback-guards.js](lib/engine/fallback-guards.js)（`finishAutoBatch`）在两处 `COMPACTION_CAPACITY_BLOCKED` 抛出点挂载结构化容量字段（`measuredTokens`、`targetTokens`、`messageBudgetTokens`、`thresholdTokens`、`retainTokens`、`retainedTailTokens`、`minimumReductionRatio`、`committedChunks`、`capacityReason`）并保留 `cause` 链；
  - [failure-diagnostics.js](lib/failure-diagnostics.js) 将上述字段纳入白名单并在 `failureExplanation` 补齐 `COMPACTION_CAPACITY_BLOCKED` 专属中文解释与自救建议（优先展示 `PI_AI_ERROR` 等底层根因错误，纯容量超限场景给出 `/compact`、`retainRatio` / `retainTokens`、`minimumReductionRatio` 与新会话提示，不误改 `preserveRecentMessages` 语义；同步在 [failure-diagnostics.mjs](test/failure-diagnostics.mjs) 增补 2 组回归测试并稳定化 [w3-concurrency-config.mjs](test/w3-concurrency-config.mjs) 与 [v060-hardening-regressions.mjs](test/v060-hardening-regressions.mjs) CI 夹具）。
- **发布验证与对比基准**：全量通过 `npm run check`（`289` 发布源文件、`91` 模块 `0` 环 DAG）、`npm test`（`104` 套 / `1,605` 项用例，`0` 失败）与 DSH `0.2.2-rc.1` / `0.2.2-rc.3` 双宿主集成测试（各 `112` 套 / `1,737` 项用例，`0` 失败），并在最新实盘网关完成 `Weave 0.6.0` vs `dsh-basic` vs `billion-context@0.0.1328-master.ced22b1` 三方对照评测（详见 [docs/benchmarks/v0.6.0-live-three-way.json](docs/benchmarks/v0.6.0-live-three-way.json)）。
- **社区致谢**：特别感谢 [@hehe15855](https://github.com/hehe15855) 提交 PR #24 与 Issue #23 / #25 的根因复盘与收口思路（窗口查询降级可观测性、白名单脱敏落盘、`session-memory` 后台路径诊断补齐及 `COMPACTION_CAPACITY_BLOCKED` 解释分支），同时感谢 [@MianBAIXP](https://github.com/MianBAIXP)（#22）、[@TTtheresaA](https://github.com/TTtheresaA)（#20）、[@xwspretty](https://github.com/xwspretty)（#21）、[@tkj233](https://github.com/tkj233)（#19）与 [@Tim1122-oss](https://github.com/Tim1122-oss)（#11）的高质量实测反馈。

## [0.5.3-hotfix.1] - 2026-11-25

- **DSH Desktop `0.2.3-alpha.2` 设置页与进度轮询 `403 missing origin refused` 紧急热修（Issue #19，基于 `v0.5.2` 单点热修，npm 仅发 `hotfix` dist-tag，`latest` 仍保持 `0.5.2`）**：
  - **真机根因定位**：在升级后的 DSH Desktop `0.2.3-alpha.2` 上确认主进程 `forwardWebRequest()` 在将 `dsh-app://app/` 请求转发至本机 Host（`127.0.0.1:<port>`）时会主动剥离 `host`、`origin`、`cookie`、`sec-fetch-site` 请求头（同时 `dsh-client-connection` 自 `v0.2.2-rc.2` 起已移除旧 `requestRejection()`，改为 `webserver/authorize` / `admit()`），导致 `0.5.2` 下的设置页 RPC 与进度条轮询全部因空 `Origin` 返回 `403 missing origin refused`。
  - **三层兼容与安全守卫（[index.js](lib/index.js)、[client.js](lib/client.js)）**：
    1. 保留第一优先级宿主 `connection.requestRejection`（拒绝码不可被 Token 绕过）；
    2. 新增第二优先级主通道：通过宿主 `webserver/index-inject` 惰性生成进程级随机 Token（`randomBytes(32).toString('base64url')`）注入 `globalThis.__WEAVE_RPC_TOKEN__`（跨插件重载存活，卸载 `try/finally` 清理防泄漏），`lib/client.js` 的 `rpc()` 与 `status` 轮询统一经 `buildRpcHeaders()` 附带 `x-weave-rpc-token`，服务端先按 UTF-8 字节长度对齐再用 `timingSafeEqual` 校验；
    3. 新增第三优先级同源头兜底：在无 `connection` 且无有效 Token 时，仅在无跨头矛盾下对单一 `Sec-Fetch-Site: same-origin` 或无 userinfo 且按协议归一化端口匹配 `Host` 的 `http:`/`https:` 同源 `Referer` 放行，并对既无鉴权又无同源头信号的裸空 `Origin` 请求继续拦截（`403 missing origin refused`）；
    4. 同步加固重复/数组/大小写重复安全头、逗号拼接 `Sec-Fetch-Site`、非 `http(s):`/含 userinfo/含路径 `Origin` 及 `:80` vs `https :443` 端口混淆绕过防护（携带跨站 `Origin`/`Sec-Fetch-Site` 即使附带正确 Token 仍拒为 `403`）。
  - **验证结果**：通过 [wave3-audit-hardening.mjs](test/wave3-audit-hardening.mjs)（`16/16`）、`npm run check`、`npm test`（`96` 套 / `1,417` 用例）、DSH `0.2.2-rc.3` 宿主集成测试（`104` 套 / `1,548` 用例）与本地 DSH Desktop `0.2.3-alpha.2` Electron 真机 CDP 实测。

## [0.5.2] - 2026-11-24

- **审计与溯源假阳修复（Issue #11 收口）**：
  - [audit.js](lib/audit.js) 在覆盖率（`extractConstraintLines` / `isPureQuestion`）与溯源两侧统一跳过无结尾标点中文疑问句（如 `see-now不能做到同样的事吗`、`storyboard能不能做到`、`端口是不是改成8080`），并拒绝疑问语气非授权句；
  - [action-state.js](lib/action-state.js) 修复尾缀剥离顺序（`现在提前开始任务吧`），[audit.js](lib/audit.js) 在 `ACTION_DIRECTIVE_RE` 与 `VERB_FAMILY_RES` 补全 `开始 / 开工 / 开跑 / 启动 / 继续 / exec`、支持加粗/空括号剥离与「时间状语/动作 + `吧`」口语执行授权，并补齐受严密动词族/作用域/括号防夹带守卫保护的括号外标签与验证 `seq N` 引用溯源（覆盖 `Round4 于 22:00 提前开跑（用户批准提前）`、`**round4 提前开跑**（用户 seq 35367 批准）`、`**Round4（用户 seq 35367 批准）**：新房测试提前开跑` 等摘要归因写法，同时继续严防借 `seq` 洗白跨动词/跨环境或未授权动作）；
  - 修复围栏代码块内误拆行、`ownedByPeer` 跨条目吞并丢失数字/文件名（`lineFactsPreservedIn`）、`规则1：` 等条目序号误作标量（保护 `0.58` / `1.5s` / `0.5GB` 等小数），以及跨段 `seq=35577` 条件句（含 `只要`）混合极性等价改写放行与全部否定子句覆盖校验。
- **通用确定性审计规则增强**：
  - [audit.js](lib/audit.js) 收齐中文并列否定作用域（`随后 / 然后 / 接着 / 继而` 及含情态覆写的 `或允许 / 以及仍然需要` 等连接词）并消除纯摘要独立模式下顿号/逗号并列否定（如 `不得覆盖、删除已有文件或修改生产环境`）的误报；
  - [audit.js](lib/audit.js) 与 [action-state.js](lib/action-state.js) 补齐英文规范情态词 `shall`、`shall not`、`may not`（严格排除裸 `may`）、`required to`、`prohibited from`、`ought to`、`ought not to`；
  - [audit.js](lib/audit.js) 增加无歧义同族单位精确换算等价放行（`1000ms == 1s`、`60s == 1min`、`60min == 1h`、`24h == 1d`、`1024KB == 1MB`、`1024MB == 1GB` 等，继续拒绝 `1 month == 30d` 与不等数值）及通用 CLI Flag（`--flag` / `--no-flag`）与布尔开关（`key: false/true`、`key=false/true`）极性一致性校验；引入有界缓存与倒排候选预过滤（`subQueriesForLine` / `lineIdsByFeat`），消除多规则共享词元时的 $O(N^3)$ 主线程卡顿。
- **路由自适应推理强度、`observationMaskingEnabled` 设置页与独立 `maxTokens`**：
  - [config.js](lib/config.js)、[summary.js](lib/summary.js) 与 [client.js](lib/client.js) 将 `summaryReasoningEffort` 默认值改为路由自适应 `'auto'`（Anthropic/Claude 同路由继承主会话思考强度以复用提示词缓存，非 Anthropic 路由有思考时收敛为 `'low'`，主会话未开思考时不强行开启；用户手动选择始终优先）并完善模型级与跨路由回退逻辑；
  - 新增可热配置与设置页调节的 `summaryCjkTokensPerChar`（默认 `0.75`，支持调至 `1.0`）与 `observationMaskingEnabled` 开关，并在 [summary-config.js](lib/summary-config.js) 支持未覆盖摘要模型时独立保存 `maxTokens` 及显式 `clear` RPC；[meter.js](lib/meter.js) 对齐 Stage-1 与规划阶段估算口径。
- **安全边界、契约一致性与生命周期可靠性加固**：
  - [index.js](lib/index.js) 为 HTTP RPC 接入 `ctx.connection?.requestRejection(req)` 并加强回环/`Host`/`Origin`/`sec-fetch-site`/`Content-Type: application/json` 校验，修复 `compaction/end` 遗留 `activeCompactions` 竞态并移除不兼容 `agent/request` 监听（改以 `AsyncLocalStorage` 在 `agent/pre-step` 透传 `modelSelection`）；
  - [engine.js](lib/engine.js) 与 [session-memory.js](lib/session-memory.js) 避免跨模型切换首轮沿用旧路由 `header.config.maxTokens`、`MAX_TOKENS` 误进内容重试阻断缩跨度，限制 `lastRunAt` LRU（512 上限）并清理 `_disposed` 状态；[transaction-host.js](lib/transaction-host.js) 与 [atomic-replace.js](lib/atomic-replace.js) 加固 `committed` 恢复幂等、Windows 原子替换与 DSH `0.2.2-rc.1` 归一化指纹。
- **常驻工具 Schema 精简与文档对齐**：
  - 精简 [history.js](lib/history.js) `HISTORY_TOOLS`（尤其 `history_read`）与 `HISTORY_SNAPSHOT_WARNING` 描述，并在 [README.md](README.md)、[README.en.md](README.en.md)、[配置说明](docs/configuration.md)、[Configuration](docs/en/configuration.md) 及设置页补齐启发式 Token 估算口径与 4 工具常驻 Schema 体积说明；新增 [wave1-security-hardening.mjs](test/wave1-security-hardening.mjs)–[wave4-audit-hardening.mjs](test/wave4-audit-hardening.mjs) 等回归套件。

## [0.5.1] - 2026-11-24

- **高熵工具预览与 `history_read` 图片元数据防爆**：新增 [tool-preview.js](lib/tool-preview.js)，在 [observation-mask.js](lib/observation-mask.js) 与 [reference-input.js](lib/reference-input.js) 启用 3 级高熵预览（中段异常聚簇 `[L<n>]` 窗口、白名单扩展名零 AST 声明骨架、160 KiB 内 2 层浅 JSON 摘要）及双缩小门禁（`history_search`/`history_read` 默认放宽至 500 chars）；[history.js](lib/history.js) 与 [tools.js](lib/tools.js) 在 `history_read` 读取图片时默认返回 SHA-256 校验元数据（保留 `rawBase64: true` 兼容）。
- **多模态防线闭环（`IMAGE_OFFLOAD_REQUIRED` 协同、`stripImagesForSummary` 降级与双水位批量图片卸载）**：[image-budget.js](lib/image-budget.js)、[meter.js](lib/meter.js)、[summary-budget.js](lib/summary-budget.js)、[summary.js](lib/summary.js)、[region.js](lib/region.js)、[continuation.js](lib/continuation.js) 与 [engine.js](lib/engine.js) 打通模型拒绝图片输入时的本地原生 `image/offload` 重试（最多 2 轮）与纯内存剥图降级；新增热点配置项 `maxVisibleAttachmentBytes`（默认 16 MiB）与 `maxVisibleImages`（默认 24）并在 [config.js](lib/config.js)、[summary-config.js](lib/summary-config.js)、[client.js](lib/client.js) 与中英文 [配置说明](docs/configuration.md) / [English Configuration](docs/en/configuration.md) 暴露界面开关。
- **Cordis 严格代理事件总线隔离、`UNKNOWN` 脱敏诊断与 `/compact reset`（Issue #15）**：[index.js](lib/index.js) 通过顶层安全适配器向 [engine-entry.js](lib/engine-entry.js) 与 [engine.js](lib/engine.js) 桥接 `hookBus`，[hooks.js](lib/hooks.js) 与 [manual-error.js](lib/manual-error.js) 彻底消除未保护 `ctx?.root` / `ctx?.logger` 代理访问抛错；[failure-diagnostics.js](lib/failure-diagnostics.js) 将代理/非激活上下文报错分类为 `CORDIS_CONTEXT_ERROR` 并为 `UNKNOWN` 补充限域脱敏栈顶帧与 `safeDetail`；[command-compact.js](lib/command-compact.js) 与 [state.js](lib/state.js) 新增 `/compact reset` 安全清除熔断与失败计数（含无未决恢复事务时 `STATE_INVALID` 原子重建）。
- **审计误判收窄、明确时长单位与持久化权限/`fsync` 加固（Issue #11 后续 / #14 / #16 / #17）**：[audit.js](lib/audit.js) 在 `ACTION_DIRECTIVE_RE` 补齐 `改为/改成/设为/设置为`、消除 `auditInstructionProvenance` 空核通配 Bug、在 `isBareShortVerbSource` 豁免无对象无否定孤立情态词（`需要`/`must` 等，保留 `别重启`/`需要重启这个模块` 严检）、补全受限 `避免/杜绝/免于` 并显式排除双重否定与目的状语（`为了避免死锁，必须加锁`）、补齐 `年/years?/yrs?`·`个月/months?`·`周/星期/weeks?` 明确时长单位并排除中文日期/时间序数；[audit-reject.js](lib/audit-reject.js) 与 [journal.js](lib/journal.js) 对齐 POSIX `0o700` / `0o600` 权限，[history.js](lib/history.js) 在原子提交后追加 POSIX 父目录 best-effort `fsync` 并在中英文 [故障排查](docs/troubleshooting.md) / [Troubleshooting](docs/en/troubleshooting.md) 说明 Windows 与 POSIX 权限差异；[index.js](lib/index.js)、[region.js](lib/region.js)、[summary-budget.js](lib/summary-budget.js) 与 [continuation.js](lib/continuation.js) 统一 `compaction-basic` 共存提示并透传 `microcompactRepeatedReadMinChars`。
- **兜底被拒诊断、纯 `coverage` `CONSTRAINT_LOST` 引导与多候选顺延（Issue #18 & #11 遗留）**：[audit-fallback.js](lib/audit-fallback.js)、[summary.js](lib/summary.js)、[engine.js](lib/engine.js)、[continuation.js](lib/continuation.js) 与 [failure-diagnostics.js](lib/failure-diagnostics.js) 过滤不可兜底硬拦截、按实际阻断冲突数排序多候选并在耗尽后顺延尝试，失败或被拒时输出结构化 `warn` 日志与脱敏 `auditFallback: { used: false, skippedReason, blockingCount, maxConflicts }` 诊断字段；[failure-diagnostics.js](lib/failure-diagnostics.js) 为纯 `CONSTRAINT_LOST` 补充可操作中文热关闭 `auditBlockOnLoss: false` 引导，同时继续守住极性/溯源/进度/Section 6 强红线。
- **记忆策略重放门控与并发中止排空加固**：[memory-policy.js](lib/memory-policy.js) 重排 `restoreRetiredDecisionsBatch` 优先走当前 `byMap` O(1) 升级并门控 `getLegacyByMap()`，补充 `legacyLastSeq` 覆盖上界追踪并在会话末尾纯追加轮次安全复用历史重放缓存；[concurrency.js](lib/concurrency.js)、[history.js](lib/history.js) 与 [engine.js](lib/engine.js) 为 `runConcurrentPool` 补齐 `AbortSignal` 受限排空等待（`DEFAULT_ABORT_DRAIN_TIMEOUT_MS`）及 `CompactionArchive.writeSpan` / `atomicArchiveWrite` 中止短路，消除并发提前达标终止时滞后写盘导致的竞争。
- **发布验证**：全量通过 `npm run check`、`npm run pack:release` 与真实 DSH 宿主测试矩阵（`100` 套 / `1,497` 项用例，`0` 失败）。

## [0.5.0] - 2026-11-23

- **归档无损 `zstd` 瘦身与存储治理**：[history.js](lib/history.js)、[storage-path.js](lib/storage-path.js) 与 [attachments.js](lib/attachments.js) 默认使用 Node.js 24 原生 `zstd` 无损压缩新建/迁移归档并设置最小权限（目录 `0o700`、文件 `0o600`），同时向下兼容明文与 `.zst` 双读；新增 `archiveWarnBytes` 软告警阈值、[index.js](lib/index.js) / [client.js](lib/client.js) 设置页只读存储统计面板（总归档字节、历史会话与附件数量、可回收占用）、按需手动无损压缩历史归档与保守 fail-closed 孤儿归档清理。
- **启发式审计受控分层兜底与重建增强**：[reconstruct.js](lib/reconstruct.js) 扩展处理引号/冒号规则、数值纠偏与局部极性冲突重构；新增 [audit-fallback.js](lib/audit-fallback.js) 与配置项 `auditExhaustionPolicy`（默认 `'fallback'`，可选 `'block'`），仅当主/备模型链穷尽且至少完成 1 次真实纠偏重试后，对剩余启发式争议规则启用确定性 `<pinned-source-rules>` 外置拼装兜底（继续严格拦截结构损坏、非可信注入/已撤回授权伪造、进度事实冲突与截断），并将降级状态通过 [summary.js](lib/summary.js)、[continuation.js](lib/continuation.js)、[engine.js](lib/engine.js)、[progress-tracker.js](lib/progress-tracker.js) 与 [failure-diagnostics.js](lib/failure-diagnostics.js) 透传至诊断与进度快照。
- **后台会话记忆短限时复用、按周期重置配额上限与设置页消歧**：[session-memory.js](lib/session-memory.js) 新增 `waitForWithin`，在压缩触发时短限时等待并复用已在运行中的后台记忆（零重复 LLM 请求）；[engine.js](lib/engine.js) 将 `sessionMemoryMaxCallsPerSession` 语义改为按压缩周期计费并在成功提交 Weave 压缩或采用 `bili` 迁移后重置当前周期计数（同时保留单调累计 `totalCallsUsed`）；设置页（[client.js](lib/client.js)）与中英文 [配置说明](docs/configuration.md) / [English Configuration](docs/en/configuration.md) 明确区分“后台会话记忆”与“长时闲置自动压缩”。
- **跨版本检查点重放 `MEMORY_SOURCE_UNAVAILABLE` 兼容与脱敏子原因（Issue #13）**：[audit.js](lib/audit.js) 导出 `v0.4.4` 前引号切分器 `sourceEvidenceSentencesLegacyQuoteSplit`，[memory-policy.js](lib/memory-policy.js) 在不削弱缺失事件、SHA-256 篡改与非用户来源 fail-closed 护栏的前提下兼容历史 `。」`/`。”`/`."` 引号切句检查点并升级新版坐标、兼容参考通道白名单（如 `wechat` / 内置裸记忆块）与历史规则漂移；[source-refs.js](lib/source-refs.js) 兼容 `sourceLayout` 剥离行首列表符间隙；[failure-diagnostics.js](lib/failure-diagnostics.js) 为 `MEMORY_SOURCE_UNAVAILABLE` 输出白名单脱敏 `subReason`（`missing_event` / `sha_mismatch` / `fragment_mismatch` / `source_part_mismatch` / `non_user_source` 等），严禁泄露正文。
- **中文极性误判收窄（Issue #11）**：[audit.js](lib/audit.js) 对无对象、无否定、无条件、无数量约束的孤立裸短动词（如 `重启` vs `不用重启`、`restart`）跳过极性误判；将 `hasPolarityConflict` 混合极性逐段比对入口阈值从 `0.9` 放宽至 `Math.max(limit, 0.7)` 并在 `CN_MODAL` / `NEGATION` / `STRONG_DIRECTIVE_RE` / `GOVERNING_NEG_BEFORE_BRACKET_RE` 补齐 `不许`（漏留或翻转禁止半句及 `别重启` / `重启服务` / `do not restart` 仍严格拦截）。
- **发布验证**：全量通过 `npm run check` 与真实 DSH 宿主测试矩阵（`93` 套 / `1,455` 项测试，`0` 失败）。

## [0.4.5] - 2026-11-23

- **`billion-context` 并存 / 本地代理残留多信号探测、前台弹窗告警与服务端早停（Issue #11 跟进）**：新增 [bili-conflict.js](lib/bili-conflict.js)，在不误报纯历史 `<bili-snapshot>` 会话及 Ollama 等合法本地服务（`127.0.0.1:11434`）的前提下，结合同进程标志（`__BILI_DSH_COMPACTION_VERDICT__`、`__BILI_DSH_COMPACTION_GATE_TELEMETRY__`、`biliBasicCompactionPolicy`、启用配置行）与运行时代理残留信号（`SUMMARY_FOREIGN_BILI_FORMAT`、`413 preflight_compress_failed`、`payload core text alone is`、`bili` 回环供应商 URL）汇总脱敏 `biliConflict`；通过 [index.js](lib/index.js) `status` / `get` RPC 透传给 [client.js](lib/client.js)，在输入框上方（`conversation.input.dock`）弹出可暂关闭并保留常驻警告条/重开按钮的前台 `alertdialog` 弹窗及设置页提示条（明确告知停用 `billion-context`、还原 `baseUrl` 并彻底重启 DSH），同时在 [engine.js](lib/engine.js) 于触发压缩/迁移/续传/重试前直接抛出 `BILI_COEXISTENCE_CONFLICT` 避免空烧摘要重试额度。
- **Snip 零副作用防呆与自适应高收益裁剪**：[engine.js](lib/engine.js) 在 `agent/pre-step` 与 `agent/request-error` 对非上下文溢出类或无法通过裁剪自救的失败（`SUMMARY_FOREIGN_BILI_FORMAT`、`BILI_PROXY_CONFLICT`、`BILI_COEXISTENCE_CONFLICT`、`401/403`、`RECOVERY_REQUIRED`、配置/状态/归档异常等）跳过 `_emergencySnip`，且在真正写入 `commitSnip` 前先基于 `plan.projectedRemainingTokens` 校验能否实际压回 `messageBudgetTokens` 以内，救不回时以 0 归档写入、0 surface 改写直接中止，并对同一 `(openTurn, replaceGeneration, nodes.length)` 状态去重；[snip.js](lib/snip.js) 新增 `allowAdaptiveMaxSpans`（默认保守 `maxSpansPerRescue=4` 不变，不足时按高收益跨度自适应放宽至 `24` 并保持时间正序交付）与 `canMeetTarget`。
- **统一 HTTP `413` / 非标准窗口溢出识别与 `bili` 代理分流**：将 `CONTEXT_WINDOW_EXCEEDED`、`httpStatus/status/statusCode === 413`、`model window` / `payload too large` / `oversized content` 统一至 [bili-conflict.js](lib/bili-conflict.js)，打通 [summary.js](lib/summary.js)、[progress-tracker.js](lib/progress-tracker.js) 与 [engine.js](lib/engine.js)（`agent/request-error` 与 `_isRecoverable`），使真实上游 `413` 进入溢出压缩或有效 Snip 自救后 `{ kind: 'retry' }`；同时严格分流 `bili` 本地代理预检拒回（`preflight_compress_failed` 等），直接记为 `BILI_PROXY_CONFLICT` 并抛出可读排障引导，绝不空转重试或触发无效 Snip。
- **诊断明细与 README 安装互斥重启指引补齐**：[audit-reject.js](lib/audit-reject.js)、[continuation.js](lib/continuation.js) 与 [engine.js](lib/engine.js) 在 `audit-reject/` 记录中补全脱敏 `trigger` 字段，并在 `_persistResumableInterrupted` 因错误或超时中断时同步顶层 `sessionState` 的 `failures`、`stopped` 与 `lastFailureCode`；在双语 [README](README.md) / [README.en.md](README.en.md) 安装区顶部新增面向 AI 安装助手的冲突检查、先询问用户及“彻底重启 DSH”提示，同步补充中英文 [故障排查](docs/troubleshooting.md) 与 [Issue #11 回归测试](test/issue11-v045-bili-snip-413.mjs)。

## [0.4.4] - 2026-11-23

- **压缩后确定性工作区重注入、聚焦压缩与程序化钩子（Phase A）**：在 [file-reinject.js](lib/file-reinject.js) 新增零 LLM 费用的压缩后本地最近活跃工作区文件重读与重注入（`postCompactReinjectEnabled` 默认开启，最多 5 个文件 / 24 KiB，远程或合成会话自动跳过并严格防路径逃逸/敏感文件泄漏）；[command-compact.js](lib/command-compact.js) 与引擎新增一次性 `/compact <focus>`（及 `/compact -- <focus>` 消歧）聚焦指令（严格保持 6 个内置子命令不变）；支持同进程 Cordis 事件 `weave/pre-compact` 与 `weave/post-compact`（零 `child_process` Shell 钩子）。
- **工具输出分级外置与时间触发 Microcompact / 后台会话记忆与 TTL 折叠（Phase B / C）**：新增持久化工具输出摘要存根与 `idleCompactionMinutes` 超缓存 TTL 回合优先执行零模型或局部清理（[microcompact.js](lib/microcompact.js)、[context-collapse.js](lib/context-collapse.js)），热缓存期内绝不破坏前序缓存前缀；新增默认关闭的试验性后台会话记忆（[session-memory.js](lib/session-memory.js)，`sessionMemoryEnabled: false`，严格按单会话调用上限计费防误触与源码 SHA-256 防篡改）。
- **紧急兜底 Snip 剪枝（Phase D，默认开启）**：新增 [snip.js](lib/snip.js)（`snipEnabled: true`），仅在硬预算壁垒、`>= 95%` 压力壁垒常规压缩失败或 HTTP `413` `CONTEXT_WINDOW_EXCEEDED` 时作为最后保命手段触发（绝不绕过 `_stopped` 熔断）；严格执行先归档（支持 `history_read` 回查）后在开放回合且无并发压缩锁状态下同步写入 DSH V4 规范四段式信封（`compaction/start` → `compaction/summary` → `user/message` `replace` → `compaction/end`），保护首条系统提示、近期用户原话与有效要求；设置页新增 5 项热生效配置与 `#weave-snip` 开关。
- **进度条脱敏重试原因展示（`retryReasonCode`）**：在 [progress-tracker.js](lib/progress-tracker.js)、[continuation.js](lib/continuation.js)、[engine.js](lib/engine.js) 与 [client.js](lib/client.js) 贯通 `onAttemptError` 安全错误码归一化（严格通过 `SAFE_CODE_RE` 白名单且过滤密钥/正文/泛化错误，分块提交成功或新 run 启动时清零），在 Dock 进度条 `第 {attempt}/{max} 次尝试` 旁紧凑展示中英文重试原因标签。
- **Issue #8 后续结构性边界收窄**：在 [audit.js](lib/audit.js) 中保留 5 道硬护栏与可见性冲突，仅在源侧剥离非限定括号备注后改用守卫式正向包含（`>= 0.75`）并阻止把具体对象授权缩成孤立裸动词；对中文逗号长句逐子句扫描防整句误杀；补入 `私密` 与仓库语境 `不公开` 识别（不放松 `COMPOUND_CLAIM_SPLIT_RE`）。
- **Issue #9 二次压缩大日志防冻死与阶段打点**：在 [memory-policy.js](lib/memory-policy.js)、[region.js](lib/region.js)、[progress-facts.js](lib/progress-facts.js) 与 [summary-budget.js](lib/summary-budget.js) 消除多检查点 `0..max(by)` 重复全历史重放并引入四索引 $O(1)$ 消重、按 `(session, seq)` 缓存索引、安全跳过 `local-script` / `date-fold` / 反转区间等外部检查点、给 `planSummaryRange` 增加有界探查与 `secondaryPrecheck` 前置早退；新增按需开启的隐私安全同步阶段追踪（[stage-trace.js](lib/stage-trace.js)，`WEAVE_TRACE_STAGES=1` 或 `debug: true`）。
- **Issue #10 预算死区修复与预检错误码落地**：消除 [config.js](lib/config.js) 中 `messageBudgetTokens` 位于 `33,001..39,285` 时 `headroomTokens` 不收敛导致新会话首条消息 5ms 预检阻断的死区（`128k` / `200k` / `1M` 基线数值零变化），并为 `resolveCompactSpec` 与 [state.js](lib/state.js) 补齐 `COMPACTION_INVALID_BUDGET`、`COMPACTION_RETAIN_EXCEEDS_THRESHOLD`、`STATE_INVALID`、`STATE_UNAVAILABLE` 及 [failure-diagnostics.js](lib/failure-diagnostics.js) 中文排障引导。
- **Issue #11 全组修复**：收紧 [audit.js](lib/audit.js) `不可` 排除 `不可逆`/`不可或缺`/`不可避免` 等复合形容词、保护引号内名词性纪律引用（如 `维持「上正主前门表」纪律`）、提升无关跨段低重合 `polarity` 防误判门槛并保留完整条件句上下文以严拦条件极性反转、支持 `420（不是 386）` 显式数值更正且严拦旧值回退；[engine.js](lib/engine.js) 幂等记录迁移/续传/崩溃恢复失败，在 `recoverPending` 接管残留 `running` 记录时递增 `consecutiveFailures` 与 `state.failures`（记录 `INTERRUPTED_CRASH`）并在达阈值后转入 `paused_failure` 终止无限自动重试循环；[foreign-fold.js](lib/foreign-fold.js) / [validate.js](lib/validate.js) / [prompt.js](lib/prompt.js) 检出 `<bili-snapshot>` / `[Compressed conversation section]`（`SUMMARY_FOREIGN_BILI_FORMAT`）、注入定向纠偏并在诊断建议提示排查残留 `bili` 本地代理；[audit-reject.js](lib/audit-reject.js) 增加 `256 KB` 单文件渐进截断与 `4 MiB` 总目录滚动清理上限。
- **Issue #12 条件句前缀规范化、时间状语与近重复规则防串味**：[audit.js](lib/audit.js) 修复句末标点与收引号（`。」`）被拆断问题，`conditionParts()` 在识别前统一规范化剥离 `>`、列表符、首尾 `seq` 引用、单对成对引号及 `**`/`__` 加粗标记（同时保持多引号并列片段独立切分）；补齐 `在…(之后|以后|之前|以前|完毕后|完成后|结束后|时|的时候)`、`每当`、`一旦`、`等(到)…(时|的时候|后|之后|以后)` 触发词并拦截 `之前`/`之后` 方向反转，防止 `昨天`/`刚才`/`上次` 等过去叙事误报条件丢失；`ownedByPeer` 保留 `peer` 的 `seq` 归属、消除 `lineCov + 0.05 > 1.0` 悬崖并结合本规则独立有效支撑消除近重复规则互相串味（真漏删近重复要求仍严格拦截）。
- **发布验证**：全量通过 `npm run check`（`239` 个发布源文件）与真实 DSH 宿主测试矩阵（`88` 套 / `1,402` 项测试，`0` 失败）。

## [0.4.3] - 2026-11-22

- **裸非用户记忆注入隔离与 `extraReferencePrefixes`（Issue #7A）**：在 `lib/instruction-source.js` 与 `lib/source-provenance.js` 中自动识别多行独立记忆注入头（如 `===== 长期记忆 =====`、`===== Long-Term Memory =====`、`【记忆导引】` 等且严格要求换行后含正文，避免单行普通用户提问误判），并新增可配置前缀数组 `extraReferencePrefixes`（2–200 字符、最多 64 项，经 `AsyncLocalStorage` 按引擎/策略并发隔离并自动失效 `instructionRanges` 边界缓存）；隔离内容在压缩投影时封装为 `<untrusted_reference kind="reference-prefix">`，全链路排除出 Section 6 `preserved` 与用户要求/极性/闲置输入判定。
- **修复 `repairFeedback` 触发本地 `CONTEXT_WINDOW_EXCEEDED`（Issue #7B）**：`renderRepairFeedback` 严格遵守 `maxBytes` UTF-8 字节上限；`planSummaryRange` 默认预留受控修正反馈余量（`DEFAULT_REPAIR_FEEDBACK_HEADROOM_BYTES = 8704`，按窗口上限 `25%` 封顶并在单组过大时自动回落至完整 `limit` 避免误报 `SUMMARY_GROUP_TOO_LARGE`）；新增 `buildFittedSummaryRequest` 在重试拟合超限时按序裁剪 `issues`、压缩 `repairFeedbackMaxBytes` / `SUMMARY_NOT_SMALLER` 提示并在必要时省略历史反馈（同时保持 `requestLimit` / `capacityLimit` / `assertSummaryCapacity` 契约不变）。
- **来源审计（Provenance）增强、词序无关、`auditProvenanceBlock` 与精准诊断（Issue #8A/8B/8C）**：扩充中英文否定/待批/前置条件授权模式（如`除非`/`前置条件`/`未经`/`之?前不得`/`后才可`与 `prerequisite`/`before`/`only after`）；剔除 `seq #N` 位置引用后再匹配授权词组以实现词序无关；仅在可信用户原文中识别常见口语同意与同条行动指令、严格跳过纯疑问句与 `注意`/`先问我` 警告句、支持口语撤回（`revokedGrants`）、复合授权拆分（防夹带未授权动作）与动词族强校验 + 仓库收尾同义改写；新增 `auditProvenanceBlock`（默认 `true`，仅警告模式仍对命中 `untrusted-source`/`revoked` 保持强拦截），并在报错、`failureExplanation` 与 `FailureDiagnostics` 中直接透出触发摘要原句、`reason=provenance` 与 `kind`。
- **自动压缩熔断分级放行、闲置免阻断与反馈交互面板**：
  - 闲置压缩 `_compactBeforeResume` 遇激活熔断器时记录告警并跳过而不抛出 `COMPACTION_STOPPED`，不阻断日常对话（仍受硬请求预算红线保护）。
  - 新增 `pressureBreakerAction` 配置与热生效设置项（`'confirm'` 默认确认放行 / `'degrade'` 预算内告警放行 / `'block'` 严格阻断）；持久化 `breakerBypassed`、`lastFailureCode`、`lastDiagnosticId`、`lastDiagnosticPath`，并在成功压缩、手动重试、还原备份及恢复后通过 `clearBreakerState` 一键清理。
  - 新增 `retry-compaction` 与 `bypass-breaker`（需两步确认）RPC；输入框上方进度卡片在熔断时展示错误码、诊断 ID、高成本计费提示、「手动重试压缩」、「继续对话（两步确认）」/「恢复拦截」、脱敏诊断复制与反馈问题入口（`RECOVERY_REQUIRED`、待续传与 `total >= messageBudgetTokens` 红线永不放行）。

## [0.4.2] - 2026-11-22

- **修复 Section 6 占位符写进标题导致结构校验误拒（PR #3 by `@qqGit-0528` 与跟进完善）**：采纳 `@qqGit-0528` 在 PR #3 中的修复并在 `lib/prompt.js` 与 `lib/validate.js` 中补全双语对称逻辑：英文提示词同步明确保留 `## 6. All User Messages` 标题并将 `[filled by engine]` 写在正文；`ZH_SECTION_TITLE_VARIANTS[5]` 补齐 `[engine-filled]` / `engine-filled` 与 `ENGINE_PLACEHOLDER_RE` 对称匹配；`materializeUserMessageSection` 仅在标题命中占位符正则时才规范化第六节标题（结合 `language` 与标题/第 7 节 CJK 语境输出 `## 6. 全部用户消息` 或 `## 6. All User Messages`），确保 `## 6. 所有用户消息` 等合法自然中文标题不再被 `language='en'` 误改。
- **直接选择摘要推理强度与阶梯向下回退（Issue #5）**：`summaryReasoningEffort` 新增直接档位 `minimal`、`medium`、`high`、`xhigh`、`max`（共 8 项配置，默认仍为 `low`），设置页下拉框同步更新并支持跨路由直接下发；新增 `resolveModelInfo` 能力预检、按 `ctx.llm` 隔离的有界拒绝缓存（`max → xhigh → high → medium → low → minimal → none → 省略`）以及流抛错/结束块 `UNSUPPORTED_REASONING_EFFORT` 单计费边界内运行时逐级降档与诊断指引。
- **第三方桥接通道隔离与 `CONSTRAINT_POLARITY_LOST` 诊断升级（Issue #6）**：内置将 `wechat`、`qq`、`wechat-bridge`、`qq-bridge`、`im-bridge` 纳入 `REFERENCE_CONTEXT_KINDS` 非用户参考通道，新增 `extraReferenceSourceKinds` 配置项（通过 `AsyncLocalStorage` 按引擎/策略并发隔离，严禁传入 `'user'` 与 `'compact-checkpoint'`）；在全部 `CONSTRAINT_POLARITY_LOST` 报错与 `failureExplanation` 中携带脱敏的 `seq` 与 `source` 元数据，并说明即便关闭 `auditBlockOnLoss` 极性拦截仍严格生效及对应排查路径。
- **`dsh-world` 共存与桥接排查文档（Issue #4）**：在双语 `README` 与 `troubleshooting` 中补充与 `dsh-world`（`compactionSwapped` / `dsh-world/compaction`）共存方案（通过 World Console 还原 DSH 预设或设置 `replaceCompaction: false`，保留日记/`memory_find`/记忆注入）及第三方桥接通道隔离配置说明。
- **回归测试**：新增 `test/hotfix-v042.mjs` 专项回归套件并同步更新 `test/w3-concurrency-config.mjs` 与 `test/client-progress.mjs`。

## [0.4.1] - 2026-11-22

- **修复多块自动压缩过早触发接续死锁（`compactIfNeeded`）**：在 `compactIfNeeded` 串行与并发多块压缩路径中，只有当上下文降至 `<= reductionTarget`（或剩余可压分块耗尽 / 未能继续缩减）时才结束批处理，并将 `_compactChunksConcurrent` 的 `stopBelowTokens` 设为 `reductionTarget + 1`；避免第 0 块刚跌破 `thresholdTokens` 但仍高于 `reductionTarget` 时提前退出批处理并误触发分页接续。
- **修复零进度 `continuationPending` 锁死普通 `/compact`**：新增 `_readPendingContinuationAcceptedPages` 读取磁盘 `continuation-progress` 已接受页数（损坏或校验异常时严格 fail-closed 不清理）；当普通手动 `/compact`（非接续/闲置/主动/显式范围且非既有接续会话）遇到 `acceptedPages === 0` 的残留锁时自动解除内存状态锁（保留磁盘账本）并按普通分块压缩完成；当自动压缩已提交分块后可选接续在 Page 0（`acceptedPages === 0`）失败且上下文低于 `thresholdTokens` 时同步清理零进度锁。
- **修复已暂停/耗尽接续状态低于阈值时误阻断日常对话（`agent/pre-step`）**：当 `resumableCompaction` 处于 `paused_budget`/`paused_failure` 或遭遇零新请求耗尽的 `CONTINUATION_CALL_BUDGET` / `COMPACTION_STOPPED` 时，只要当前上下文低于 `thresholdTokens` 即记录告警并放行用户消息正常对话（零额外模型调用），同时严格保持 `>= thresholdTokens` 与直接调用 `compactIfNeeded('pressure')` 的阻断与预算校验不变。
- **回归测试**：新增 `test/hotfix-continuation-trap.mjs`，离线与宿主集成测试扩展至 **64 套**。

## 0.4.0 — 2026-11-22

- **实时压缩进度卡片与统一中断续压（方案 A）**：在对话输入框上方（`conversation.input.dock`）新增与输入框等宽、适配 DSH 主题变量的实时进度卡片，支持单调总进度、块号/Token 实时刷新与主动 `[暂停]`；手动、自动、闲置压缩或迁移中断后均持久化断点，打开会话即见进度与 `[继续压缩]/[继续转换]`/`[放弃]`，继续发消息自动从断点接续（严格遵守分页预算与失败熔断红线）；新增 `/compact resume`、`/compact cancel`、`/compact discard`。
- **`billion-context` 一键备份迁移与原子还原**：仅在检测到 `billion-context` 折叠块的会话显示「兼容转换为 Weave」入口；转换前自动建立不可变基线 SHA-256 完整备份并支持多波次滚雪球压缩；支持本地时区备份选择、路径一键复制与在线/离线安全还原（缺 `stockAdapter` 时拒绝假成功并明确提示）。
- **可控并发提速与推理降档**：新增热生效 `summaryConcurrency`（1–6 并发，默认 2，受控并发生成审计 + 按块序串行原子提交，遇 HTTP 429 自动降回并发 1 冷却，暂停或鉴权失败联动中止在途槽位）、`summaryReasoningEffort`（默认 `low`，避免继承主会话高推理档位）、重复大文件读取投影去重以及多页接续并行 Map-Reduce。
- **保留审计治理与 Issue #2 修复**：设置页新增热生效 `auditBlockOnLoss` 开关（设置入口更名为「上下文压缩」）；修复 `<system-reminder>` / `AGENTS.md` 被误当成用户约束导致 `CONSTRAINT_LOST`（[#2](https://github.com/NightFrost42/dsh-compaction-weave/issues/2)）并免疫反引号/代码块字面量；修复中文多子句极性误判（`CONSTRAINT_POLARITY_LOST`）及双语九段标题与体积缩减重试反馈。
- **P0/P1 崩溃自愈与并发安全加固**：冷启动在宿主写入 `session/end-seed` 前自动闭合 `phase: 'started'` 及无日志尾随孤儿 `weave-` 压缩锁，`agent/status` 与 `latestEndSeedSeq` 对齐解除旧死锁；冷会话迁移期间拦截并发新回合（`keepInbox: true`）；`weave-state.json.lock` 增加死进程 PID 自动回收；可选层级折叠 `_tryHierarchicalFold` 异常平滑跳过不熔断；细化 4 类忙碌诊断并补齐多 preset 路由与空闲轮询缓存优化。
- **验收基线**：离线与真实 DSH 宿主测试扩展至 **63 套 / 1,211 项检查全部通过（0 失败）**。

## 0.3.4 — 2026-11-21

- **npm `latest` 分发渠道与双语文档更新**：在 `README.md` 与 `README.en.md` 顶部加入绑定 `latest` 标签的 npm 徽章，将推荐安装与升级方式调整为直接安装 npm 包 `dsh-compaction-weave`（`dsh plugin --profile web add dsh-compaction-weave`，自动接收更新提示并免 `allowBuilds`），保留离线 `.tgz` 方案并同步更新 `docs/troubleshooting.md`、`docs/en/troubleshooting.md` 升级命令示例。
- **自动发版工作流（`.github/workflows/release.yml`）**：推送与 `package.json` 匹配的 `v<version>` 标签后自动运行 Windows / Linux 校验与 DSH 宿主兼容矩阵，并通过 npm OIDC Trusted Publishing（自动生成 Provenance 溯源证明，免长期 `NPM_TOKEN`）发布到 `latest`（或预发布 `next`），同时创建或更新 GitHub Release（`--latest` + 全部 5 个产物含无版本号 `dsh-compaction-weave.tgz`）；支持 `workflow_dispatch` 的 `dry_run` 预演。
- **发布文档路径修正**：更新 `docs/development.md` 与 `docs/en/development.md` 中的手动发布命令示例为 `./dist/...` 相对路径前缀（适配 npm 11+），并补充 Trusted Publishing 配置说明。

## 0.3.3 — 2026-11-21

- **修复技术术语被误判为数值约束（[#1](https://github.com/NightFrost42/dsh-compaction-weave/issues/1)）**：在 `lib/audit.js` 中为 `numericFacts` 与 `scalarRequirement` 增加 `isNonQuantityTechTerm` 校验：紧贴数字的大写单字母时长符号（如 `3D`、`2D`、`3M`、`6S`、`2H`）不再被当作时长单位（小写 `3d`/`30s`/`5m`/`2h` 与 `3 days`/`3天` 保持不变）；缺少存储/内存/配额类上下文的独立 `5G` 不再被当作 `5gb`（`备份上限 5G`、`5GB` 及 `25G`/`8GB` 等真实容量约束不受影响）。
- **回归测试**：在 `test/constraint-scope.mjs` 新增 14 项针对 `3D`/`2D`/`5G` 等术语与真实容量/时长边界的回归用例，离线全量测试 **955 项 0 失败**。

## 0.3.2 — 2026-11-19

- **正式稳定版发布与渠道调整**：将包版本升级为 `0.3.2` 正式版，将 `publishConfig.tag` 调整为 `latest`；同时更新发布脚本 `scripts/release.mjs`，每次打包同步输出无版本号副本 `dsh-compaction-weave.tgz` 与带版本号 `dsh-compaction-weave-0.3.2.tgz`，支持 `releases/latest/download/dsh-compaction-weave.tgz` 固定升级入口。
- **宿主兼容放宽与公开接口平滑降级（`strictHostFingerprints: false`）**：将 `engines.dsh` 从 `>=0.2.2-rc.1 <0.3.0-0` 放宽至 `>=0.2.2-rc.1 <1.0.0-0`（覆盖 `0.2.x–0.x`）；新增 `strictHostFingerprints` 配置（默认 `false`）：在无条件阻断未恢复 `.rollback`/`.tail` 原子日志与保留前置归档的前提下，当 DSH 小版本更新调整私有持久化方法时发出一次兼容提示并自动降级为公开 `Session.append(..., { surfaceOp: { op: 'replace' } })` + `sessions.flush()`，避免无关宿主小更新造成插件停机（设为 `true` 时保留严格方法指纹白名单拦截）。
- **第一级零模型调用工具输出折叠（`observationMaskingEnabled`）**：在压力触发下先把尾部外超过 `4000` 字的非报错工具结果归档并折叠为首尾预览与 `history_read` 指针，重新实测达标则直接结束、免去一次摘要模型调用（实测重工具输入压力压缩由 `1 → 0` 次调用、`7329 ms → 19.36 ms`）；不足达标时不污染可见前缀以保 KV 缓存，同时严格限制溯源链深度上限（`< 63`）、单批引用配额（`<= 3840`）及写盘错误 `surfaceMutated` 传播。
- **同模型路由原样前缀复用（`preservePrefixCache`）**：当摘要路由与主会话持久路由一致且预算允许时，保持前缀消息逐字节不变（配对实测从 `60%` / `654 B` 提升至 `100%` / `12,215 B`）；遇到溢出时按原文上限折半并平滑退回外部坐标投影；标准检查点自动附带 `History archive: <compactionId>` 指针与涉及文件列表，超出体积限制时依次精简文件列表或指针行。
- **结构化通道隔离与通用审计（正则大减法）**：用宿主原生事件通道与显式 XML 标签（`<untrusted_reference>`、`<quoted_text>` 等，支持同类嵌套与闭合防逃逸、内部边界转义及 `<channel-provenance>` 清单）替代猜测性自然语言引用正则；要求审计支持按用户原始消息时序重放逐条授权与撤回出处、双侧条件比对、正反同义极性识别、词集查表 + 双字切片与通用争议句修复；进度事实收敛为与业务名词无关的显式 `key: value` 结构化校验（45 轮校验由 `1.08 ms` 降至 `0.01 ms`）。
- **闲置后先压缩与热生效设置**：保留 `0.3.2-rc.4` 引入的“闲置后先压缩”（`idleCompactionMinutes` / `idleCompactionMinTokens` / `idleRetainTokens`，1–43200 分钟自定义、供应商缓存参考说明及设置保存/恢复免重启 DSH）。
- **摘要结构解包与标量审计加固**：`unwrapJsonSectionMap` 新增对单键 JSON 包装（如 `{"handoff": "## 1. ..."}`）与围栏感知四节续传标题的安全解包，并修正 `lib/audit.js` 中“判别”复合词否定边界、行内反引号/加粗剥离（保留 `8080**2` 幂运算）及 ``基线：`listenPort 9443` `` 等空格分隔标量识别，消除切换测试中首轮结构或标量误拒重试。
- **事务备份、检索优化与全套验证**：`.rollback` 改为单趟流式复制兼 SHA-256（`2.1 MB` 提交提速 `14.2%`），归档检索支持多词并查与附件 stat 快检；新增 `test/release-billing-safety.mjs`（9 项资金/额度熔断与入口校验）、`test/astra-review-fixes.mjs`（20 项专项回归）及宿主兼容降级集成校验，全量实测 **51 套活动套件、1059 项断言 0 失败**（44 套离线 941 项 + 7 套 DSH `0.2.2-rc.3` 宿主 118 项）。完成无失真三组真实 Magpie 网关评测（**Gemini 4 Argon / GLM-5.3-Flash / DeepSeek-V4.1-Flash / GPT-6.1 Sol**，其中 `auto/gpt-6-astra` 在官方 Codex CLI 下深度参与代码与基准审计，因网关仅限 Codex 客户端直接访问 `auto/gpt-6-astra`，DSH HTTP 对标槽位依不伪造请求头原则分别采用 `2-2/gpt-6.1-sol` 与 `auto/gpt-6.1-sol`）：32 分支单模型独立对标（Weave `8/8`、**175/176 = 99.43%**，`w2` 零调用均耗时 `35.8 ms`）、5 轮连续压缩 `C1–C5` × `R1–R6` 缓存恢复与速度对标（`R2–R6` 稳态命中 `97%–99%`，GLM 压缩总耗时比 `dsh-basic` 快 `4.01×`），以及 19 次跨模型连续切换（Weave **4/4** 一次过审、`226/226 = 100%`），详见 [测试记录](docs/testing.md)、[docs/benchmarks/v0.3.2-tests.json](docs/benchmarks/v0.3.2-tests.json) 与 [docs/benchmarks/v0.3.2-live-four-way.json](docs/benchmarks/v0.3.2-live-four-way.json)。

## 0.3.2-rc.4 — 2026-11-17

- 作为候选基线提交（`a41b41a`），引入“闲置后先压缩”（`idleCompactionMinutes`）预设与 1–43200 分钟自定义设置、设置损坏保护与运行期并发配置快照隔离、历史锚点/约束/状态修正，归档前通过 67 套 / 2064 项基线测试（留存于 `docs/benchmarks/rc4-tests.json`）。

## 0.3.2-rc.3 — 2026-11-14

### 宿主兼容与接口适配

- 将 `engines.dsh` 兼容范围扩宽为 `>=0.2.2-rc.1 <0.3.0-0`（覆盖 `0.2.2-rc.1` 起的 `0.2` 系列含预发布版，不含 `0.3.0` 预发布版）。
- 核验并纳入 DSH `0.2.2-rc.2` / `0.2.2-rc.3` 新增批量输入与单事件快照校验辅助函数后的 `Session.append` 实现指纹（保留 `0.2.2-rc.1` 指纹）；`Session.commit`、`Session.publicationEntry`、`SurfaceManager.validateNext`、`SurfaceManager._processDelta`、JSONL 后端与句柄受检方法、官方 `/compact` 命令及 `token-meter` 实现保持不变。
- 诊断元数据中的 `supportedDshVersion` 现记录兼容范围字符串 `>=0.2.2-rc.1 <0.3.0-0`，`actualDshVersion` 保持 `null`（可在反馈时手动补充实际宿主版本）。
- 未知宿主写入实现仍会在发起摘要请求或执行事务性历史替换前拒绝压缩，并保留已有恢复材料；本次不改动压缩、冷读、预热或重生成策略。

### 测试与 CI

- 新增真实宿主事务与版本范围测试套件（8 项检查）：覆盖 `rc.1` / `rc.2` / `rc.3` 及后续 `0.2` 范围准入、旧版与 `0.3` 预发布版拒绝、原生持久化提交与本地归档回读及重开、提交前失败回滚、提交后发布异常保留持久化结果并在冷启动时清理决策、物理尾部中断从已校验备份恢复并关闭生命周期后重开、未知 `append` 在摘要请求前拒绝，以及批量/单条 `append` 后的完整压缩与回读（不调用付费模型）。
- 实测通过全部离线（50 套、1597 项）与真实宿主集成（6 套、101 项）共 **56 套、1698 项**测试（0 失败）：Windows（Node.js 24.21.0）分别完成 DSH `0.2.2-rc.1` 与 `0.2.2-rc.3` 实测，Linux（Node.js 24.9.0）分别完成 DSH `0.2.2-rc.2` 与 `0.2.2-rc.3` 实测；明细记录于 `docs/benchmarks/rc3-host-compatibility.json`。
- GitHub Actions 保留原有离线矩阵，并新增 Windows / Linux × DSH `0.2.2-rc.1` / `0.2.2-rc.3` 隔离宿主测试矩阵。

## 0.3.2-rc.2 — 2026-11-14

### 修复

- 修正已复现的要求与进度审计误拒：明确关联来源序号和被最新进度取代的旧快照，区分历史转述、当前状态、缺少证据与未来动作，减少合格摘要的重复生成。
- 保留参数修订、独立禁止事项及协调动作列表中的否定范围；转折后的新相反动作、错误当前值和错误下一步仍会被拦截。
- 将产物完成谓语与第一步动作绑定到所属工作项，避免报告、图表和扫描状态串扰；已有原始来源 ID、哈希与存储格式保持兼容。
- 摘要服务未返回 `usage` 或失败时适配器合成全零用量时，传入 `null` 并将尝试记录标记为 `usageKnown: false`（不写入虚构零用量字段）；成功响应返回的真实零用量、正数与缓存用量仍正常保留。
- 补齐真实失败摘要重放与否定范围、旧快照边界回归；“并非……”“不是……而是已被取代”等复杂中文间接否定仍为已知识别边界。
- 移除旧版独立的 `/context-continue` 手动接续命令注册及提示；常规 `/compact` 与后台分页接续机制继续保留，支持已完成页面恢复及有限重试预算。
- 失败诊断采用白名单字段补充运行环境、会话与摘要配置路由、有效设置、输入估算、重试等待与失败分类（`failureKind`）；确定性重建成功后保留关联的 `auditReports` 审计记录索引。

### 策略与验证

- 保持既有增量压缩与必要时完整合并策略，压缩后首答保持正常冷读、不额外预热；后半段检查点局部合并实验未获得跨模型一致收益，未设为默认。
- 配对费用实验计入内容、格式、语义及审计误拒导致的重生成（含未完成的内容失败分支）与压缩后 6 次接续回答，排除网络、供应商、限流、超时与断流请求失败。DeepSeek、GPT、Gemini 按返回 `usage` 与记录的网关单价估算；GLM 测试使用免费额度，未核查适用结算单价和实际账单，仅将真实返回的 `usage` 套入 DeepSeek 网关单价做情景估算。
- 最终代码在 Windows（Node.js 24.21.0、DSH 0.2.2-rc.1）通过 55 套、1690 项回归（含宿主集成），在 Linux（Node.js 24.9.0）通过 50 套、1597 项离线回归，均 0 失败。在移除独立 `/context-continue` 命令及调整诊断元数据前，基于内部 `rc.1` 打包构建完成的 **Gemini 4 Argon → GLM → DeepSeek → GPT** 联网验收共执行 4 次压缩（各 1 次摘要请求，无重生成）、24 次模型切换与 60 次 HTTP 请求，728 / 728 个状态字段和 77 / 77 项流程结构检查通过。

### 文档与发布

- 修订中英文 README 与原理、测试、排障、反馈文档，集中说明适用边界、诊断字段含义与隐私注意事项。
- 增补双语工作原理讲解与三组静态 SVG 示意图，核对窗口预算公式、第六节近期原话预算、单目标路由、双重严格缩小检查与四类故障恢复边界。
- 整理测试记录中的条件总览表、四模型配对费用主表（逐次 token 明细收归 JSON 产物）、GLM 代理单价情景估算说明及 `0.3.1-review.35` 历史测试记录。
- 优化中英文 Issue 模板与脱敏指南：明确日志附件完全可选、保留云端 AI 分享与人工复查隐私提醒，内置跨文件一致的“信息类型＋编号”脱敏提示词。
- 提供安装包、源码包、逐文件清单和 SHA-256 校验值。

## 0.3.2-rc.1

### 修复

- 修正“进度报告：扫描已完成”被误认为报告产物完成的情况。
- 区分缺少完成证据、禁止声称完成与真正的完成声明。
- 区分是否要求生成产物与产物当前是否完成。
- 识别“生成后再更新字段”的未来动作，以及最新来源之后的假设性变化。
- 将字段未知判断限制在对应字段，避免跨批次问题覆盖已知文件数量。
- 正确识别“不允许修改”“不实际修改”等否定要求。
- 保持转折后的当前状态、错误数量和相反要求检查；原始事实身份与来源记录保持兼容。

### 发布整理

- 新增完整中英文 README、五组双语文档、项目徽章及下载入口。
- 配置 Windows / Linux GitHub Actions，执行测试、项目检查与打包验证；文件占用回归分别检查平台的重试与原错误保留行为。
- 整理并在文档中引用 `0.3.1-review.35` 历史实测的平均输入缩减 68.50% 口径、逐次 token 数据和复算公式。
- 增加中英文 Issue 模板，收集报错、回答质量下降和压缩后遗忘反馈。
- 建立源码、测试、脚本与文档的标准目录。
- 重写 README，补充配置、架构、故障排查和开发文档。
- 提供统一离线测试与可选 DSH 宿主集成测试入口。
- 添加发布内容检查、运行包、源码包与 SHA-256 清单。
- 诊断版本从包元数据读取，减少手动版本同步。

## 0.3.1-review.35

- 增量保留已有检查点和稳定前缀，在需要时合并摘要。
- 支持用户要求的修订、取消、去重与近期原话预算。
- 保存工作报告与进度来源，支持完整历史和附件回查。
- 支持大段历史的分页接续、持久化进度及恢复。
- 增加摘要失败重试、等待上限、错误提示和诊断。
- 提供摘要模型、触发比例、最小压缩幅度及重试参数设置页。

官方接口实测记录及后续修复见 [测试记录](docs/testing.md)。
