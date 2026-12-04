/**
 * Client half of dsh-compaction-weave: compact Settings page section
 * (`settings.section` / `plugins.detail.section`) and live composer-dock
 * progress + billion-context compatibility card (`conversation.input.dock`).
 *
 * Contract notes:
 * - Only `react` is required at startup (`{ createElement, useState, useEffect }`).
 *   Conflict modals lazily try `react-dom` portals with an inline fallback.
 *   Requiring any Harness Client package would make a throwing component blank
 *   the whole settings panel.
 * - No document.body writes; all listeners/registrations go through ctx.effect
 *   or the slot disposer.
 * - The page is a settings.section contribution, so it appears in the Settings
 *   navigation as its own page (id `compaction-weave-summary`).
 */
window.__ModuleLoader__.load({
  id: 'dsh-compaction-weave',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'weaveSummary';
    const RPC_PATH = '/plugins/dsh-compaction-weave/rpc';
    const PAGE_ID = 'compaction-weave-summary';
    const MAX_IDLE_COMPACTION_MINUTES = 43200; // One month is a fixed 30 days.
    const IDLE_PRESETS = ['0', '5', '10', '30', '60', '720', '1440', '10080', '43200'];
    const SUMMARY_REASONING_EFFORTS = ['auto', 'low', 'none', 'minimal', 'medium', 'high', 'xhigh', 'max', 'inherit'];
    const PRESSURE_BREAKER_ACTIONS = ['confirm', 'degrade', 'block'];
    const AUDIT_EXHAUSTION_POLICIES = ['fallback', 'block'];
    const AUDIT_COVERAGE_SCOPES = ['recent', 'span-new', 'all'];
    const SESSION_MEMORY_MODES = ['off', 'jit', 'continuous'];
    const ISSUE_REPORT_URL = 'https://github.com/NightFrost42/dsh-compaction-weave/issues/new';
    const ACTIVE_POLL_MS = 500;
    const IDLE_POLL_MS = 3000;

    // Verified DSH theme CSS tokens (from dsh-config-manager & dsh-client-ui-theme).
    const TOKEN_TEXT_PRIMARY = 'var(--dsw-alias-label-primary, inherit)';
    const TOKEN_TEXT_SECONDARY = 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.85))';
    const TOKEN_TEXT_ERROR = 'var(--dsw-alias-state-error-primary, #c0392b)';
    const TOKEN_TEXT_SUCCESS = 'var(--dsw-alias-state-success-primary, #1e8449)';
    const TOKEN_TEXT_WARNING = 'var(--dsw-alias-state-warning-primary, #b45309)';
    const TOKEN_ACCENT = 'var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill, #2f6fed))';
    const TOKEN_PRIMARY_BG = 'var(--dsw-alias-button-info-fill, var(--dsw-alias-state-business-primary, #2f6fed))';
    const TOKEN_PRIMARY_FG = 'var(--dsw-alias-label-primary-foreground, #ffffff)';
    const TOKEN_SURFACE_1 = 'var(--dsw-alias-bg-layer-1, transparent)';
    const TOKEN_SURFACE_2 = 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.08))';
    const TOKEN_SECONDARY_BG = 'var(--dsw-alias-bg-layer-2, transparent)';
    const TOKEN_BORDER_1 = 'var(--dsw-alias-border-l1, rgba(127,127,127,0.2))';
    const TOKEN_BORDER_2 = 'var(--dsw-alias-border-l2, rgba(127,127,127,0.35))';

    const dictionaries = {
      zh: {
        nav: '上下文压缩',
        title: '上下文压缩（Weave）',
        intro: '配置 Weave 的摘要模型、触发阈值、闲置压缩与保留检查策略。',
        provider: 'Provider',
        providerPlaceholder: '例如 deepseek',
        model: 'Model',
        modelPlaceholder: '例如 deepseek-v4.1-flash',
        maxTokens: 'maxTokens（输出上限）',
        maxTokensPlaceholder: '默认 8192',
        save: '保存',
        saving: '保存中…',
        clear: '清除（跟随会话模型）',
        loading: '读取当前配置…',
        saved: '已保存，无需重启 DSH。新设置从后续压缩或请求边界生效。',
        cleared: '已清除摘要模型覆盖，无需重启 DSH。从后续压缩或请求边界跟随会话模型。',
        applyHint: '保存或清除本页设置无需重启 DSH，从后续压缩或请求边界生效。进行中的压缩仍使用开始时的配置。首次安装或升级插件本体仍需按 DSH 提示重载宿主。',
        pair: 'Provider 和 Model 必须同时填写，或同时留空。',
        badMax: 'maxTokens 必须是 1 到 1000000 之间的整数。',
        error: '保存失败：',
        loadError: '读取配置失败：',
        follow: '两项都空时清除覆盖，跟随当前会话模型。',
        followSession: '跟随当前会话模型',
        lightweightSummaryModelTip: '推荐：若主对话使用高推理/高单价模型或无前缀缓存的中转路由，强烈建议在上方选择独立轻量模型（如 Flash / mini 档）作为摘要模型，可显著降低压缩延迟与费用；若使用官方直连且高缓存命中的同路由，可保持“跟随当前会话模型”以复用前缀缓存。',
        notInCatalog: '不在当前模型列表中',
        noModels: '该 Provider 没有可选模型',
        defaultMax: '默认（8192）',
        catalogError: '模型列表读取失败',
        reloadModels: '重新读取模型列表',
        reloadSettings: '重新加载设置',
        trigger: '自动压缩触发线',
        minimumReduction: '最小压缩幅度',
        reductionHint: '自动压缩至少缩减压缩前上下文的 {pct}%。',
        reductionRange: '最小压缩幅度必须在 5% 到 90% 之间。',
        triggerHint: '达窗口 {pct}% 时触发（受输出预留上限约束）。',
        triggerRange: '触发线必须在 50% 到 95% 之间。',
        idleCompaction: '闲置后先压缩',
        idleCompactionHint: '非后台定时压缩——离开超过设定时长后，在您回来发送下一条消息前才先执行 0-LLM 轻压缩（折叠较早大体积工具输出与同路径重复读取），若仍需缩减再运行可选完整闲置摘要以减少缓存重建开销（因此回来第一句会略有等待）；如需趁对话间隙提前在后台预生成摘要以加速后续压缩，请开启下方“回合间隙后台预生成摘要”。',
        idleOff: '关闭',
        idle5: '5 分钟（Claude 默认 / 旧 GPT 参考）',
        idle10: '10 分钟',
        idle30: '30 分钟（GPT / Gemini 参考）',
        idle60: '60 分钟（Claude 延长缓存参考）',
        idle720: '720 分钟（GPT 12 小时参考）',
        idle1440: '1440 分钟（旧 GPT 最长 24 小时参考，非保证）',
        idle10080: '7 天（10080 分钟）',
        idle43200: '30 天（1 个月，43200 分钟）',
        idleCustom: '自定义',
        idleCustomMinutes: '自定义闲置时间（分钟）',
        idleDurationHint: '自定义可填 1–43200 整数分钟；1 个月固定为 30 天（43200 分钟）。7 天／30 天是闲置策略，不代表服务商缓存有效期；停用请选择“关闭”。',
        idleReferences: '闲置规则与各家缓存时间参考',
        idleClaudeHint: 'Claude 默认缓存至少保留 5 分钟，可选 1 小时；从使用缓存的请求开始计时，生成回复也占用这段时间。',
        idleHint: '默认关闭，与按上下文压力触发的自动压缩开关独立。按本会话最近一次用户、助手或工具的实际活动，到新用户消息入队时的间隔估计闲置时间；时间未知时不触发。',
        idleTriggerHint: '超过所选时间后，仅在新用户回合的第一步、发送前先执行 0-LLM 轻压缩（保留最新 4 条热点工具输出，折叠更早大体积工具输出与同路径重复读取），若仍需缩减再对仍可压缩的历史运行可选完整闲置摘要；活跃工具循环中不触发。压缩失败则保留新输入并停止该次请求。',
        idleGptHint: 'GPT-5.6 及以后模型在 Responses API 中默认最低缓存寿命为 30 分钟，可选 12 小时；这涉及缓存读取计费资格，不保证每次命中或降低延迟。旧模型 in_memory 通常闲置 5–10 分钟、最长 1 小时；24h 通常约 30 分钟、最长 24 小时，支持范围和默认值因模型与组织策略而异，最长值并非保证。',
        idleCacheHint: '这些时间是手动触发参考，并非服务商缓存的实际过期时间。12 / 24 小时选项仅适用于上游已启用相应缓存策略，此设置不会启用或修改上游缓存。Gemini 的 30 分钟是本插件的触发参考，并非官方隐式缓存有效期。DeepSeek / GLM 目前无可靠固定有效期，可自定义时间。',
        idleRange: '自定义闲置时间必须为 1–43200 之间的整数分钟；停用请选择“关闭”。',
        compressing: '正在压缩…',
        retryCount: '失败重试次数',
        retryDelay: '重试基础间隔（秒）',
        summaryTimeout: '每次摘要等待上限（秒）',
        retryHint: '失败最多再试 {count} 次（共 {total} 次）。',
        retryDelayHint: '逐次翻倍，上限 30 秒。',
        timeoutHint: '单次请求超时上限；超时后可重试。',
        retryCountRange: '失败重试次数须为 0–4 之间的整数。',
        retryDelayRange: '重试基础间隔须为 0–30 秒之间（精确到毫秒）。',
        summaryTimeoutRange: '每次摘要等待上限须为 5–3600 秒之间。',
        summaryConcurrency: '摘要并发数',
        summaryConcurrencyHint: '默认 2（1–6）；提高可加速多块压缩，过高易触发服务商 429 限流。',
        concurrencyRange: '摘要并发数须为 1–6 之间的整数。',
        summaryReasoningEffort: '摘要推理强度',
        summaryReasoningAuto: 'auto（默认：Anthropic 同路由继承保缓存，其余收敛为 low；主会话关闭思考时不强开）',
        summaryReasoningLow: 'low（低推理，更快）',
        summaryReasoningNone: 'none（关闭：省略推理强度参数）',
        summaryReasoningMinimal: 'minimal（极简推理）',
        summaryReasoningMedium: 'medium（中等推理）',
        summaryReasoningHigh: 'high（高推理）',
        summaryReasoningXhigh: 'xhigh（超高推理）',
        summaryReasoningMax: 'max（最高推理）',
        summaryReasoningInherit: 'inherit（所有路由均沿用主会话推理强度）',
        summaryReasoningHint: '默认 auto：Anthropic/Claude 同路由自动继承以避免切换 effort 破坏前部 KV 缓存，其余路由（如 DeepSeek/GLM）自动收敛到 low；主会话未开思考时均不强开。手动选择其它档位即强制按指定档位执行（不支持时自动向下回退）。',
        reasoningEffortRange: '摘要推理强度必须为 auto、low、none、minimal、medium、high、xhigh、max 或 inherit。',
        summaryCjkTokensPerChar: 'CJK 预算保守权重（summaryCjkTokensPerChar）',
        summaryCjkWeight075: '0.75 tok/字（默认：适配 DeepSeek/Qwen 等现代分词器）',
        summaryCjkWeight085: '0.85 tok/字（偏稳健）',
        summaryCjkWeight10: '1.0 tok/字（兼容较碎分词器，最大余量）',
        summaryCjkWeight125: '1.25 tok/字（极保守预算）',
        summaryCjkWeightCustom: '{weight} tok/字（自定义保存值）',
        summaryCjkTokensPerCharHint: '宿主表层按 chars/4 粗估；摘要分块预算使用可调 CJK 权重（summaryCjkTokensPerChar，默认 0.75 tok/字，仍属启发式估算而非真实 BPE）以保护 128k 中文会话前部 KV 缓存，常驻 4 个历史/压缩工具 Schema 约占 2.5 KB（约 645 DSH / 697 BPE tok）固定前缀；如用较碎旧分词器出现摘要分块溢出，可调回 1.0。',
        summaryCjkTokensPerCharRange: 'CJK 预算保守权重须为 0.5–1.5 之间的数值。',
        auditBlockOnLoss: '要求保留审计拦截（auditBlockOnLoss）',
        auditBlockOnLossOn: '开启（默认：漏掉有效要求时拦截重试）',
        auditBlockOnLossOff: '关闭（仅警告；仍拦截极性反转与授权伪造）',
        auditBlockOnLossHint: '已自动过滤宿主注入块；频繁误拦截时可关闭，仍保留 Section 6 原话与极性检查。',
        auditCoverageScope: '约束覆盖审计范围（auditCoverageScope）',
        auditCoverageScopeRecent: 'recent（默认：按近期保留窗口审计普通遗漏）',
        auditCoverageScopeSpanNew: 'span-new（仅审计本次新折叠原话的普通遗漏）',
        auditCoverageScopeAll: 'all（全历史严格：全部历史普通约束均须覆盖）',
        auditCoverageScopeHint: '控制普通约束遗漏检查的回溯窗口；极性反转（polarity）、数值篡改（value/unit）、条件/范围/关系/例外与授权来源（condition/provenance）红线始终全历史强制拦截。',
        auditCoverageScopeRange: '约束覆盖审计范围必须为 recent、span-new 或 all。',
        engineInactiveTitle: '内置压缩引擎仍在运行 — 请完全重启 DSH',
        engineInactiveBody: 'Weave 插件界面已加载，但当前会话仍由 DSH 默认压缩引擎或冲突的压缩插件（例如 billion-context）接管。请检查并禁用冲突压缩插件，并完全退出重启 DSH，以使 Weave 压缩引擎生效。',
        auditExhaustionPolicy: '启发式审计耗尽兜底策略（auditExhaustionPolicy）',
        auditExhaustionFallback: 'fallback（默认：全链与重试耗尽后，外挂经核验纯用户原话兜底放行）',
        auditExhaustionBlock: 'block（严格拦截：重试耗尽后直接失败，禁用受控兜底）',
        auditExhaustionPolicyHint: '仅当整个目标链（且至少经过 1 次纠偏重试）仍因启发式约束校验失败（<= 3 处且可逐字定位纯用户原话）时生效；结构缺失、未缩小、进度事实冲突、已撤回记忆或非可信/伪造授权仍永久严格拦截。',
        auditExhaustionPolicyRange: '启发式审计耗尽兜底策略必须为 fallback 或 block。',
        pressureBreakerAction: '自动压缩熔断后策略',
        pressureBreakerConfirm: 'confirm（默认：阻断并弹出放行确认 / 重试入口）',
        pressureBreakerDegrade: 'degrade（直接警告放行：预算红线内允许继续对话）',
        pressureBreakerBlock: 'block（严格阻断：仅允许重试压缩或还原，禁用跳过）',
        pressureBreakerActionHint: '当自动压缩连续失败达到阈值时，决定是否允许在预算安全线内先继续对话（仍永久保留持久化失败、续传待办和硬预算红线拦截）。',
        pressureBreakerActionRange: '自动压缩熔断后策略必须为 confirm、degrade 或 block。',
        breakerBlockedTitle: '自动压缩已熔断（已暂停发送）',
        breakerBypassedTitle: '自动压缩已熔断（当前按策略暂跳过，允许继续对话）',
        breakerBillingWarning: '注意：跳过压缩期间将以未压缩的大上下文继续请求模型，按上下文长度计费，费用可能明显上升；硬窗口红线仍会拦截超限请求。',
        breakerFailureCode: '错误码：{code}',
        breakerDiagnosticId: '诊断 ID：{id}',
        breakerRetry: '手动重试压缩',
        breakerRetryBypassed: '重新压缩',
        breakerRetrying: '正在重试…',
        breakerRetryFailed: '重试压缩失败：{error}',
        breakerBypass: '继续对话（暂跳过自动压缩）',
        breakerBypassConfirmHint: '确认后，本会话将在硬预算安全线内暂跳过自动压缩并允许发送消息；不会删除原历史，可随时恢复拦截或点击重试。',
        breakerBypassConfirm: '确认放行',
        breakerRestoreBlock: '恢复拦截',
        breakerBypassFailed: '更新熔断放行失败：{error}',
        breakerCopyDiagnostic: '复制诊断',
        breakerCopiedDiagnostic: '已复制诊断',
        breakerReportIssue: '反馈问题',
        postCompactReinject: '压缩后工作区文件重注入',
        postCompactReinjectOn: '开启（默认：0 次额外摘要模型调用，重读最近 5 个工作区文件）',
        postCompactReinjectOff: '关闭（不从本地磁盘重注入近期文件）',
        postCompactReinjectHint: '0 次额外摘要模型调用；仅在本地工作区存在时，压缩后从磁盘新鲜读取最近最多 5 个活跃文件（默认上限 24KB，作为后续主回合上下文输入；在 64k 等小安全窗口下会自动按预算缩减上限，除非显式配置自定义上限），自动跳过 AGENTS.md、敏感文件与远程会话。',
        postCompactReinjectExcludeGlobs: '文件重注入排除 Glob（可选，每行或逗号分隔）',
        postCompactReinjectExcludeGlobsPlaceholder: '例如：.dsh/surfcore/**/whale-diary*.md, *.log',
        postCompactReinjectExcludeGlobsHint: '工作区相对路径排除规则（不区分大小写、支持 **/*/?）；最多 64 条、单条不超过 256 字符。可用于排除日记、状态日志等不想在压缩后重注入的工作区文件。',
        postCompactReinjectExcludeGlobsRange: '文件重注入排除 Glob 最多 64 条，且单条不超过 256 字符。',
        postCompactReinjectWorkspaceOverrides: '工作区级文件重注入开关（可选，每行 路径=true|false 或 JSON）',
        postCompactReinjectWorkspaceOverridesPlaceholder: '例如：D:/work/app-a=false\n/srv/repos/app-b=true',
        postCompactReinjectWorkspaceOverridesHint: '按精确工作区根路径覆写文件重注入开关（false 覆盖全局开启，true 覆盖全局关闭；Windows 下不区分大小写且自动兼容 / 与 \\），最多 64 条。仍严格执行敏感文件与软链接逃逸防护。',
        postCompactReinjectWorkspaceOverridesRange: '工作区级重注入开关格式需为“路径=true|false”行列表或合法 JSON 布尔映射，最多 64 条且单路径不超过 512 字符。',
        observationMasking: '第一级 0-LLM 工具输出掩码（Observation Masking）',
        observationMaskingOn: '开启（默认：0 摘要模型调用，优先归档旧大工具输出并留 history_read 指针）',
        observationMaskingOff: '关闭（跳过第一级掩码，达线时直接生成完整检查点摘要）',
        observationMaskingHint: '默认开启，0 次摘要模型调用；超阈值后先将热尾之外 ≥ 4000 字的非报错工具输出归档并替换为首尾预览，若已达标则免调摘要模型（需原文时可由 history_read 取回）；关闭后即使仅含大工具输出也直接走完整摘要模型（仅需兼容极少触发完整重排的模型或压测对比时建议关闭）。',
        persistedOutput: '超大工具结果尾部溢出（Persisted-Output）',
        persistedOutputOn: '开启（默认：0 LLM，仅归档未发送尾部 ≥ 32768 字工具输出）',
        persistedOutputOff: '关闭（保留未发送尾部超大工具输出原文）',
        persistedOutputHint: '0 LLM Token 消耗，0 前缀缓存失效；仅对刚落盘且尚未发给模型的尾部成功工具输出（跳过 isError: true）进行归档并替换为首尾 1200 字预览，绝不改写历史。',
        microcompact: '闲置 0-LLM 轻压缩（Microcompact）',
        microcompactOn: '开启（默认：保留最新 4 条热点输出，折叠更早大输出与重复读取）',
        microcompactOff: '关闭（闲置超时后不执行 0-LLM 轻压缩）',
        microcompactHint: '共用「闲置后先压缩」时间阈值（默认 0 关闭；需在上方设置大于 0 的闲置分钟数才会生效），0 LLM 调用；超时后先保留最新 4 条热点工具输出，并折叠更早大体积工具输出与同路径重复读取，仍需缩减时再按需运行可选完整闲置摘要。',
        snip: '最后兜底 0-LLM 急救裁剪（Snip）',
        snipOn: '开启（默认：0 LLM，逼近硬预算或 413 兜底急救裁剪旧工具循环）',
        snipOff: '关闭（不执行 0-LLM 最后兜底急救裁剪）',
        snipHint: '默认开启，0 LLM 调用；仅在常规压缩与续传仍无法满足、逼近 messageBudgetTokens 硬上限或触发 413 溢出时作为最后兜底触发，将较早工具调用循环归档并留下 history_read 指针，绝不丢弃近期用户消息。',
        sessionMemoryMode: '后台摘要预热模式',
        sessionMemoryModeOff: 'off（关闭：0 额外后台调用）',
        sessionMemoryModeJit: 'jit（默认：临门单次预热，≥90% 触发线且一级掩码不足时每周期最多 1 次）',
        sessionMemoryModeContinuous: 'continuous（回合间隙连续增量预热：受单周期上限保护）',
        sessionMemoryModeRange: '后台摘要预热模式须为 off、jit 或 continuous。',
        sessionMemoryEnabled: '后台摘要预热',
        sessionMemoryEnabledToggle: '回合间隙 / 长循环步骤间隙后台预生成摘要',
        sessionMemoryHint: '默认启用 jit 临门单次预热：仅在空闲、回合结束或单回合长循环步骤结束、上下文达自动压缩线 90% 且一级掩码不足以单独缩减时只读预热，每压缩周期最多 1 次；continuous 模式趁回合间隙按间隔增量预热；均额外消耗 API 用量并受前置校验、跨会话总预算与下方上限保护。可随时切为 off 或一键选用「严控账单（cost-control）」预设关闭。',
        sessionMemoryMaxCalls: '单轮压缩前后台预热上限（1–100）',
        sessionMemoryMaxCallsHint: '在 continuous 模式下限制两次正式压缩之间后台最多自动预热多少次（默认 8 次；jit 模式始终强制每周期最多 1 次）；每次成功压缩后自动清零重算，不影响正常对话与 /compact（回滚、还原备份或失败重试不会重置）。',
        sessionMemoryMaxCallsRange: '单轮压缩前后台预热上限须为 1–100 之间的整数。',
        slowNudgeText: '本次压缩耗时 {sec} 秒 · 开启「临门单次预热」，命中时可缩短等待；可能增加 API 用量，每压缩周期最多一次后台派发。',
        slowNudgeEnable: '开启临门单次预热',
        slowNudgeEnabling: '开启中…',
        contextCollapseEnabled: '过期窗口上下文折叠（Context Collapse）',
        contextCollapseEnabledToggle: '开启过期闲置窗口渐进折叠（默认关闭）',
        contextCollapseHint: '默认关闭（手动开启）；仅在超过 idleCompactionMinutes 闲置恢复窗口、且 0-LLM 轻压缩（Microcompact）之后触发（绝不在热提示词缓存期间运行，未设闲置时间时不触发），触发时可能调用摘要 LLM 并消耗 API 余额。',
        overallProgress: '总进度 {percent}%',
        overallTokensProgress: '已处理 {processed} / {total} tok',
        phase_idle: '空闲',
        phase_detecting: '正在检查会话状态…',
        phase_backing_up: '正在创建并校验会话备份…',
        phase_masking: '正在掩码冗长工具输出…',
        phase_planning: '正在规划压缩范围…',
        phase_summarizing: '正在生成摘要…',
        phase_folding: '正在合并历史检查点…',
        phase_continuing: '正在分页接续压缩…',
        phase_auditing: '正在核对约束与进度…',
        phase_committing: '正在原子提交检查点…',
        phase_migrating: '正在转换 billion-context 格式…',
        phase_restoring: '正在还原会话备份…',
        phase_done: '压缩完成',
        phase_error: '压缩未完成',
        waveTotalProgress: '波次 {index}/{total}',
        waveProgress: '波次 {index}',
        chunkTotalProgress: '第 {index}/{total} 块',
        chunkProgress: '第 {index} 块',
        pageTotalProgress: '第 {index}/{total} 页',
        pageProgress: '第 {index} 页',
        attemptProgress: '第 {attempt}/{max} 次尝试',
        retryReason_CONSTRAINT_LOST: '上次因约束校验未通过重试',
        retryReason_CONSTRAINT_POLARITY_LOST: '上次因约束极性冲突重试',
        retryReason_SUMMARY_NOT_SMALLER: '上次因摘要体积未缩小重试',
        retryReason_SUMMARY_STRUCTURE_INVALID: '上次因摘要结构不完整重试',
        retryReason_CONTINUATION_STRUCTURE: '上次因摘要结构不完整重试',
        retryReason_PROGRESS_FACT_CONFLICT: '上次因进度事实冲突重试',
        retryReason_RETIRED_MEMORY_REINTRODUCED: '上次因引入已取消要求重试',
        retryReason_EMPTY_SUMMARY: '上次因返回空摘要重试',
        retryReason_MAX_TOKENS: '上次因输出触达上限重试',
        retryReason_SUMMARY_TIMEOUT: '上次因响应超时重试',
        retryReason_RATE_LIMITED: '上次因触发限流重试',
        retryReason_CONTEXT_WINDOW_EXCEEDED: '上次因超输入上限重试',
        retryReason_SUMMARY_FOREIGN_BILI_FORMAT: '上次因输出旧 bili 格式（疑代理残留）重试',
        retryReason_BILI_PROXY_CONFLICT: '上次因疑为 bili 本地代理残留（413/preflight）中止重试',
        retryReason_BILI_COEXISTENCE_CONFLICT: '上次因检测到 billion-context 并存拦截',
        retryReasonGeneric: '上次因 {code} 重试',
        biliConflictTitleActive: '检测到 billion-context 插件仍在并存运行',
        biliConflictTitleProxy: '检测到疑似 billion-context 本地代理残留',
        biliConflictTitleBoth: '检测到 billion-context 并存且存在本地代理残留',
        biliConflictBody: '两个压缩插件或本地代理同时拦截请求会导致 413 拒回或生成非 Weave 格式摘要。请按以下步骤处理后重试：',
        biliConflictStep1: '1. 打开「插件管理」，停用或卸载 billion-context（含 billion-context-dsh）。',
        biliConflictStep2: '2. 检查模型供应商设置，若 baseUrl 仍指向 bili 的 127.0.0.1 / localhost 本地代理，请还原为直连上游地址。',
        biliConflictStep3: '3. 务必彻底重启一次 DSH 主程序（即使刚才已在界面里关闭过 billion-context，也需彻底重启以清理残留内存钩子与代理端口）。',
        biliConflictStep4: '4. 如需保留旧会话历史，重启后可在会话中执行 /compact migrate 或通过备份安全恢复。',
        biliConflictSignal: '探测信号：{signals}',
        biliConflictBannerText: '检测到 billion-context 并存或代理残留，请停用插件、还原 baseUrl 并彻底重启 DSH。',
        biliConflictReopen: '查看处理指引',
        biliConflictDismiss: '已知晓，暂关闭弹窗',
        tokenDelta: '{before} → {current} tok',
        tokenSingle: '{before} tok',
        tokenTarget: '目标 {target}',
        auditFallbackNotice: '受控兜底 {count} 处',
        maskedCount: '已掩码 {count} 条',
        maskedSaved: '已掩码 {count} 条（-{saved} tok）',
        auxCacheHit: '摘要缓存命中 {pct}%',
        auxReasoning: '摘要思考 {tokens}',
        reinjectedFiles: '重注入 {files} 文件 ({bytes})',
        sessionMemoryUpdating: '后台记忆预热中（本周期 {used}/{max}）',
        sessionMemoryReady: '后台记忆已就绪（{nodes} 节点 · 本周期 {used}/{max}）',
        sessionMemoryActive: '后台记忆本周期 {used}/{max}',
        overallNodesProgress: '已处理 {processed} / {total} 节点',
        streamReceiving: '已接收 {chars} 字',
        streamChunks: '流式接收中（{chunks}）',
        streamWaiting: '等待模型响应…',
        streamFirstChunk: '首字 {ms}',
        streamIdle: '静默 {ms}',
        biliDetectedTitle: '检测到 billion-context 格式',
        biliVariantAuthored: 'authored 检查点',
        biliVariantRaw: '代理原始记录',
        biliVariantDsh: 'billion-context-dsh',
        biliVariantMixed: '混合格式',
        biliFoldBlocks: '{count} 个折叠块',
        biliToolCalls: '{count} 条工具记录',
        biliBrokenPairing: '工具配对异常',
        biliConvert: '兼容转换为 Weave',
        biliConverting: '正在备份并转换…',
        biliWaitOpenTurn: '请等待当前回合结束后再转换',
        biliWaitBusy: '请等待当前压缩结束后再转换',
        biliConvertConfirmHint: '不可逆转换：将转为 Weave 检查点，转换前自动创建并校验 SHA-256 完整备份，随时可还原。',
        biliConvertConfirm: '备份并转换',
        biliConvertDone: '已转换为 Weave 格式并保留完整备份。',
        biliConvertStarted: '完整备份已校验，正在执行转换…',
        biliConvertFailed: '兼容转换失败：{error}',
        backupSaved: '备份：{id}',
        backupPathLabel: '备份路径：',
        backupOriginalLabel: '原始备份',
        backupSnapshotLabel: '快照',
        backupSelectLabel: '选择还原备份',
        backupNodeCount: '{count}条',
        backupRestore: '还原备份',
        backupRestoring: '正在准备还原…',
        backupRestoreConfirmHint: '将从备份 {id} 还原会话历史；若会话已打开，会先锁定写入并在重新打开后自动完成。',
        backupRestoreConfirm: '确认还原备份',
        backupRestored: '备份 {id} 已还原。',
        backupRestoreArmed: '备份还原已就绪（{id}）。请完全重启 DSH 以加载还原后的历史。',
        backupRestoreFailed: '备份还原失败：{error}',
        copyPath: '复制',
        copiedPath: '已复制',
        pause: '暂停',
        pausing: '正在暂停…',
        cancelFailed: '暂停失败：{error}',
        concurrencyChip: '并发 {count}',
        rateLimitedChip: '限流降速',
        resumeMigrationTitle: '上次兼容转换未完成',
        resumeCompactionTitle: '上次压缩未完成',
        resumeProgressDetail: '已完成 {percent}% · 剩 {remaining} 条',
        resumePausedBudget: '已达单次预算上限',
        resumePausedFailure: '因连续失败已暂停',
        resumeAutoHint: '发消息自动继续',
        resumeMigrationAction: '继续转换',
        resumeCompactionAction: '继续压缩',
        resumingAction: '正在继续…',
        resumeFailed: '继续执行失败：{error}',
        discardResume: '放弃',
        discardingResume: '正在放弃…',
        discardResumeConfirmHint: '放弃将清除已保存的断点续传进度（已创建的完整会话备份仍会保留）。',
        discardResumeConfirm: '确认放弃',
        discardResumeFailed: '放弃断点失败：{error}',
        doneSummary: '压缩完成',
        errorFallback: '压缩未完成，请查看诊断信息或重试。',
        cancel: '取消',
        dismiss: '关闭',
        archiveWarnDockTitle: '本地归档占用提醒',
        archiveWarnDockDetail: 'Weave 本地归档（sessions/）已占用 {total}，超过提醒阈值 {warn}。',
        archiveWarnDockNoAutoDelete: '不会自动删除任何归档；可在「设置 → 上下文压缩 → 本地归档存储」手动无损压缩旧段或清理已确认删除会话的孤儿归档。',
        archiveStorageTitle: '本地归档存储',
        archiveStorageStats: '占用 {total} · 备份 {backup} · 会话 {sessions} 个 · 未压缩旧段 {legacy} 个',
        archiveStorageWarnBanner: '已超过提醒阈值（{warn}）：不会自动删除任何归档，请手动压缩旧段或清理确认已删除会话的孤儿归档。',
        archiveWarnMb: '归档占用提醒阈值（MiB，0=关闭）',
        archiveWarnMbHint: '默认 512 MiB（0=关闭提醒）。仅在底部与设置页软提醒，绝不自动删除或阻断发送。',
        archiveWarnMbRange: '归档占用提醒阈值须为 0–102400 之间的整数 MiB。',
        maxVisibleAttachmentMb: '可见图片字节高水位阈值（MiB，0=关闭）',
        maxVisibleAttachmentMbHint: '默认 16 MiB（0=关闭字节触发）。超出高水位时单批卸载较早图片并保留最新 6 张热点图片（0 LLM，绝不改写用户消息）。',
        maxVisibleAttachmentMbRange: '可见图片字节高水位阈值须为 0–1024 之间的整数 MiB。',
        maxVisibleImages: '可见图片张数高水位阈值（张，0=关闭）',
        maxVisibleImagesHint: '默认 24 张（0=关闭张数触发；含 >2000px 长图 >= 20 张防爆护栏）。触线时单批卸载至低水位保持 KV 缓存稳定。',
        maxVisibleImagesRange: '可见图片张数高水位阈值须为 0–500 之间的整数。',
        archiveCompressLegacy: '无损压缩旧归档',
        archiveCompressing: '压缩中…',
        archiveCompressDone: '已无损压缩 {count} 个旧归档段，释放 {saved}（失败 {failed} 个）。',
        archiveCompressFailed: '无损压缩旧归档失败：{error}',
        archiveCleanupOrphans: '清理孤儿归档',
        archiveCleanupConfirmHint: '仅整目录删除宿主已确认不存在的 {count} 个孤儿会话归档（释放 {bytes}），活跃与存疑会话永久保留。',
        archiveCleanupConfirm: '确认删除孤儿归档',
        archiveCleanupDone: '已清理 {count} 个孤儿会话归档，释放 {bytes}。',
        archiveCleanupUnavailable: '当前宿主环境不支持孤儿核验，已禁用清理以防误删。',
        archiveCleanupFailed: '清理孤儿归档失败：{error}',
        presetsHeading: '体验预设（3 档快速配置）',
        presetsHint: '按日常使用重心一键切换可热保存策略参数；手动改动任意高级参数后自动切回「自定义」。',
        presetActiveLabel: '当前档位：{name}',
        presetCustomLabel: '自定义',
        preset_balanced_label: '均衡推荐',
        preset_balanced_desc: '默认 80% 触发、2 并发、auto 推理、0-LLM 分级保护与 jit 临门单次预热（≥90% 且每周期最多 1 次），兼顾延迟、缓存与质量。',
        'preset_cost-control_label': '严控账单',
        'preset_cost-control_desc': '85% 延后触发、单路并发、low 推理、30 分钟闲置先轻压，关闭重注入与后台预热。',
        'preset_fast-long_label': '极速长程',
        'preset_fast-long_desc': '75% 提前压缩、3 并发、30 分钟闲置轻压，并开启「jit 临门单次预热」（每周期最多 1 次）。',
        presetDiffTitle: '相对「均衡推荐」的参数差异',
        presetDiffSameAsBalanced: '全部策略参数均与「均衡推荐」默认值一致。',
        presetDiffNoModelAuditNote: '预设切换绝不修改您已选的摘要模型/路由，也不放宽要求与来源审计门禁。',
        presetFastLongCostNote: '提示：当前开启了后台摘要预热（jit / continuous），可能产生受每周期派发上限保护的额外后台摘要调用。',
        presetField_thresholdRatio: '触发线 {val}%',
        presetField_minimumReductionRatio: '最小缩减 {val}%',
        presetField_summaryConcurrency: '并发 {val}',
        presetField_summaryReasoningEffort: '推理 {val}',
        presetField_idleCompactionMinutes: '闲置 {val} 分钟',
        presetField_observationMaskingEnabled: '一级掩码 {val}',
        presetField_persistedOutputEnabled: '尾部溢出 {val}',
        presetField_microcompactEnabled: '闲置轻压 {val}',
        presetField_postCompactReinjectEnabled: '文件重注入 {val}',
        presetField_snipEnabled: '急救裁剪 {val}',
        presetField_sessionMemoryMode: '后台预热模式 {val}',
        presetField_sessionMemoryEnabled: '后台预热 {val}',
        presetField_sessionMemoryMaxCallsPerSession: '预热上限 {val} 次',
        presetField_contextCollapseEnabled: '过期折叠 {val}',
        presetValOn: '开',
        presetValOff: '关',
        windowGovernanceHeading: '上下文窗口与回退（windowFallback / windowProviderMap）',
        windowGovernanceInheritedTitle: '只读继承配置（来自 cordis.patch.yml）',
        windowGovernanceInheritedNone: '未在配置文件中显式覆盖，默认回退 {fallback} tok · 最小下限 {clampMin} tok',
        windowGovernanceInheritedSummary: '继承映射 {count} 项 · 显式回退 {fallback} tok · 最小下限 {clampMin} tok',
        windowGovernanceOverridesTitle: '设置页覆盖项（热生效，不改写 cordis.patch.yml）',
        windowFallbackLabel: '未知模型回退窗口（windowFallback，4096–10000000，留空继承）',
        windowFallbackPlaceholder: '留空继承（默认 200000）',
        windowFallbackHint: '仅当宿主适配器与 windowProviderMap 都未返回上下文窗口时生效（4096–10000000 整数）；留空或清空将删除设置页覆盖，绝不物化写入默认 200000。',
        windowFallbackRange: '未知模型回退窗口须为留空，或 4096–10000000 之间的整数。',
        windowProviderMapLabel: '模型/路由窗口覆盖（windowProviderMap，每行 provider/model=tokens 或 JSON）',
        windowProviderMapPlaceholder: '例如：\nopenai/gpt-6.1-sol=200000\nopenrouter/us/*=128000',
        windowProviderMapHint: '支持精确键 provider/model 与前缀通配（含 openrouter/us/* 多级通配），最多 128 项、键长 ≤ 160、整数 4096–10000000；严格拒绝 *、*/*、/*、*/model 及 anthropic/claude-*；与继承映射浅合并。',
        windowProviderMapRange: '窗口映射格式需为“provider/model=tokens”行或合法 JSON（最多 128 项、键长 ≤ 160、整数 4096–10000000），禁止不安全通配符。',
        windowClearOverrides: '清空窗口覆盖（恢复继承）',
        windowOverridesCleared: '已清空设置页窗口覆盖并恢复继承配置，无需重启 DSH。',
        windowNoticeFallback: '当前会话窗口命中回退（{route} → {window} tok{clampedNote}，原因：{reason}），建议上方配置对应窗口映射或合适回退值。',
        windowNoticeLocked: '当前会话路由窗口已持久化锁定为 {window} tok（{route}，安全上界 {safetyWindow} tok）。',
        windowClampedSuffix: '；已按 windowClampMin={clampMin} 钳制',
      },
      en: {
        nav: 'Compaction',
        title: 'Context Compaction (Weave)',
        intro: 'Configure summary model, compaction thresholds, idle compaction, and retention checks.',
        provider: 'Provider',
        providerPlaceholder: 'e.g. deepseek',
        model: 'Model',
        modelPlaceholder: 'e.g. deepseek-v4.1-flash',
        maxTokens: 'maxTokens (output cap)',
        maxTokensPlaceholder: 'default 8192',
        save: 'Save',
        saving: 'Saving…',
        clear: 'Clear (follow session model)',
        loading: 'Reading current configuration…',
        saved: 'Saved. No DSH restart needed. Changes apply at subsequent compaction or request boundaries.',
        cleared: 'Summary model override cleared. No DSH restart needed. Follow the session model at subsequent compaction or request boundaries.',
        applyHint: 'Saving or clearing any setting on this page needs no DSH restart. Changes apply at subsequent compaction or request boundaries. A compaction already in progress keeps the configuration it started with. First installation or plugin upgrades still require a host reload as prompted by DSH.',
        pair: 'Provider and Model must be filled together, or both left empty.',
        badMax: 'maxTokens must be an integer between 1 and 1000000.',
        error: 'Save failed: ',
        loadError: 'Failed to load settings: ',
        follow: 'Leave both empty to clear the override and follow the current session model.',
        followSession: 'Follow the current session model',
        lightweightSummaryModelTip: 'Tip: If your main chat uses a high-reasoning/high-cost model or a non-caching relay, selecting a lightweight summary model (e.g., Flash / mini tier) above is strongly recommended to cut compaction latency and bill cost; keep "Follow the current session model" on direct high-cache routes to reuse KV prefix cache.',
        notInCatalog: 'not in the current catalog',
        noModels: 'No models for this provider',
        defaultMax: 'Default (8192)',
        catalogError: 'Could not read the model catalog',
        reloadModels: 'Reload models',
        reloadSettings: 'Reload settings',
        trigger: 'Auto-compaction trigger',
        minimumReduction: 'Minimum compaction reduction',
        reductionHint: 'Auto-compaction must reduce context by at least {pct}%.',
        reductionRange: 'Minimum reduction must be between 5% and 90%.',
        triggerHint: 'Triggers at {pct}% of window (capped by output reserve).',
        triggerRange: 'The trigger line must be between 50% and 95%.',
        idleCompaction: 'Compact before resuming',
        idleCompactionHint: 'Not scheduled in the background — after being away past the threshold, runs 0-LLM microcompaction (folding old oversized tool outputs & repeated reads) and an optional full idle summary only when you return and send the next message to reduce cache rebuild cost (so the first reply back may wait briefly). To pre-warm summaries in the background between turns, enable "Pre-generate summaries in background between turns" below.',
        idleOff: 'Off',
        idle5: '5 minutes (Claude default / older GPT reference)',
        idle10: '10 minutes',
        idle30: '30 minutes (GPT / Gemini reference)',
        idle60: '60 minutes (Claude extended cache reference)',
        idle720: '720 minutes (GPT 12-hour reference)',
        idle1440: '1440 minutes (older GPT, up to 24 hours; not guaranteed)',
        idle10080: '7 days (10080 minutes)',
        idle43200: '30 days (1 month, 43200 minutes)',
        idleCustom: 'Custom',
        idleCustomMinutes: 'Custom idle time (minutes)',
        idleDurationHint: 'Custom accepts 1–43200 whole minutes; 1 month is fixed at 30 days (43200 minutes). The 7-day and 30-day presets are idle policies, not provider cache lifetimes. Select Off to disable.',
        idleReferences: 'Idle rules & provider cache references',
        idleClaudeHint: 'Claude caches last at least 5 minutes by default, with a 1-hour option. Time starts when the request using the cache begins, including response generation.',
        idleHint: 'Off by default and independent of the automatic compaction switch for context pressure. Estimate idle time from this session’s latest actual user, assistant or tool activity to when the new user message is queued. Unknown timestamps do not trigger compaction.',
        idleTriggerHint: 'After the selected interval, only at the first step of a new user turn, first run 0-LLM microcompaction (folding old oversized tool outputs & repeated reads while keeping the newest 4 hot tool outputs) before optional full idle summary on any history that can still be compacted before sending if still needed. Active tool loops do not trigger it. If compaction fails, keep the new input and stop that request.',
        idleGptHint: 'For GPT-5.6 and later in the Responses API, the default minimum cache lifetime is 30 minutes, with 12 hours available. This governs cache-read pricing eligibility, without guaranteeing a cache hit or lower latency. For older models, in_memory typically lasts 5–10 idle minutes, up to 1 hour; 24h typically lasts around 30 minutes, up to 24 hours. Support and defaults vary by model and organization policy; maximum retention is not guaranteed.',
        idleCacheHint: 'These times are manual trigger references, not the provider’s actual cache expiry. The 12 / 24-hour options apply only when the upstream enables the corresponding cache policy; this setting does not enable or modify upstream caching. Gemini’s 30 minutes is this plugin’s trigger reference, not an official cache TTL. DeepSeek / GLM currently have no reliable fixed TTL; choose a custom time.',
        idleRange: 'Custom idle time must be an integer from 1 to 43200 minutes. Select Off to disable.',
        compressing: 'Compacting…',
        retryCount: 'Retries after failure',
        retryDelay: 'Base retry delay (seconds)',
        summaryTimeout: 'Timeout per summary request (seconds)',
        retryHint: 'Up to {count} retries ({total} attempts total).',
        retryDelayHint: 'Doubles per retry, capped at 30s.',
        timeoutHint: 'Per-request timeout; timed-out calls may retry.',
        retryCountRange: 'Retries after failure must be an integer from 0 to 4.',
        retryDelayRange: 'Base retry delay must be between 0 and 30 seconds (millisecond precision).',
        summaryTimeoutRange: 'Timeout per summary request must be between 5 and 3600 seconds.',
        summaryConcurrency: 'Summary concurrency',
        summaryConcurrencyHint: 'Default 2 (1–6); higher speeds up multi-chunk compaction, too high risks 429 rate limits.',
        concurrencyRange: 'Summary concurrency must be an integer from 1 to 6.',
        summaryReasoningEffort: 'Summary reasoning effort',
        summaryReasoningAuto: 'auto (default: inherit on same-route Anthropic for cache, low elsewhere; off stays off)',
        summaryReasoningLow: 'low (reduced reasoning, faster)',
        summaryReasoningNone: 'none (omit reasoning effort)',
        summaryReasoningMinimal: 'minimal (minimal reasoning)',
        summaryReasoningMedium: 'medium (medium reasoning)',
        summaryReasoningHigh: 'high (high reasoning)',
        summaryReasoningXhigh: 'xhigh (extra-high reasoning)',
        summaryReasoningMax: 'max (maximum reasoning)',
        summaryReasoningInherit: 'inherit (always follow session reasoning effort)',
        summaryReasoningHint: 'Default auto: inherits session effort on same-route Anthropic/Claude to preserve prompt KV caches and caps other routes (e.g. DeepSeek/GLM) to low, while keeping reasoning off when the main session disables it. Explicit selections override per your choice (stepping down automatically if unsupported).',
        reasoningEffortRange: 'Summary reasoning effort must be auto, low, none, minimal, medium, high, xhigh, max, or inherit.',
        summaryCjkTokensPerChar: 'Conservative CJK budget weight (summaryCjkTokensPerChar)',
        summaryCjkWeight075: '0.75 tok/char (default: fits modern DeepSeek/Qwen tokenizers)',
        summaryCjkWeight085: '0.85 tok/char (moderately conservative)',
        summaryCjkWeight10: '1.0 tok/char (compatibility for finer tokenizers)',
        summaryCjkWeight125: '1.25 tok/char (extra-conservative budget)',
        summaryCjkWeightCustom: '{weight} tok/char (custom saved)',
        summaryCjkTokensPerCharHint: 'Host surface estimates with chars/4, while summary chunk budgeting uses configurable CJK weighting (summaryCjkTokensPerChar, default 0.75 tok/char — a conservative heuristic rather than exact model BPE) to preserve prefix KV caching on 128k Chinese sessions; the 4 permanent archive/compact tool schemas occupy ~2.5 KB (~645 DSH / ~697 BPE tok) fixed prefix overhead. Raise to 1.0 if an older tokenizer splits CJK finer.',
        summaryCjkTokensPerCharRange: 'Conservative CJK budget weight must be a finite number between 0.5 and 1.5.',
        auditBlockOnLoss: 'Block compaction on requirement loss (auditBlockOnLoss)',
        auditBlockOnLossOn: 'On (default: block & retry on dropped requirements)',
        auditBlockOnLossOff: 'Off (warn only; polarity & provenance still blocked)',
        auditBlockOnLossHint: 'Host-injected blocks are filtered automatically; turning off keeps Section 6 quotes and polarity checks.',
        auditCoverageScope: 'Constraint coverage audit scope (auditCoverageScope)',
        auditCoverageScopeRecent: 'recent (default: audit ordinary omissions within recent retention window)',
        auditCoverageScopeSpanNew: 'span-new (audit ordinary omissions for newly compacted span messages only)',
        auditCoverageScopeAll: 'all (strict full history: require coverage across all prior constraints)',
        auditCoverageScopeHint: 'Controls the window for ordinary requirement omission checks; polarity flips, value/unit tampering, condition/range/relation/exception, and provenance redlines always remain globally enforced across full history.',
        auditCoverageScopeRange: 'Constraint coverage audit scope must be recent, span-new, or all.',
        engineInactiveTitle: 'Built-in compaction engine is still active — please fully restart DSH',
        engineInactiveBody: 'The Weave plugin UI is loaded, but DSH’s built-in compaction engine or a conflicting compaction plugin (such as billion-context) is still handling sessions. Check for and disable conflicting compaction plugins, then fully quit and restart DSH so the Weave engine takes over.',
        auditExhaustionPolicy: 'Heuristic audit exhaustion fallback (auditExhaustionPolicy)',
        auditExhaustionFallback: 'fallback (default: pin verified pure-user rules outside prose after chain/retry exhaustion)',
        auditExhaustionBlock: 'block (strictly block on exhaustion; disable controlled fallback)',
        auditExhaustionPolicyHint: 'Activates only after exhausting all fallback-chain targets and at least 1 corrective retry with <= 3 heuristic losses backed by verbatim pure-user rules; structural, shrinkage, progress-fact, retired-memory, and untrusted/revoked provenance checks stay strictly blocked.',
        auditExhaustionPolicyRange: 'Heuristic audit exhaustion policy must be fallback or block.',
        pressureBreakerAction: 'Pressure circuit breaker policy',
        pressureBreakerConfirm: 'confirm (default: block and offer bypass confirmation / retry)',
        pressureBreakerDegrade: 'degrade (warn and bypass within request budget)',
        pressureBreakerBlock: 'block (strictly blocked; allow retry or restore only)',
        pressureBreakerActionHint: 'Controls whether a session can continue chatting inside the request budget after repeated automatic pressure failures (persistence failures, pending continuations, and the hard request budget always stay enforced).',
        pressureBreakerActionRange: 'Pressure circuit breaker policy must be confirm, degrade, or block.',
        breakerBlockedTitle: 'Automatic compaction paused (circuit breaker tripped)',
        breakerBypassedTitle: 'Automatic compaction tripped (temporarily bypassed by policy)',
        breakerBillingWarning: 'Warning: while bypassing compaction, turns send full uncompressed context and token billing can rise sharply; hard context-window limits still block oversized requests.',
        breakerFailureCode: 'Error code: {code}',
        breakerDiagnosticId: 'Diagnostic ID: {id}',
        breakerRetry: 'Retry compaction',
        breakerRetryBypassed: 'Re-try compaction',
        breakerRetrying: 'Retrying…',
        breakerRetryFailed: 'Retry compaction failed: {error}',
        breakerBypass: 'Continue chat (skip auto-compact)',
        breakerBypassConfirmHint: 'Confirm to temporarily skip automatic pressure compaction while total tokens remain under the hard request budget; no history is deleted and you can restore blocking or retry anytime.',
        breakerBypassConfirm: 'Confirm bypass',
        breakerRestoreBlock: 'Restore block',
        breakerBypassFailed: 'Failed to update breaker bypass: {error}',
        breakerCopyDiagnostic: 'Copy diagnostics',
        breakerCopiedDiagnostic: 'Copied',
        breakerReportIssue: 'Report issue',
        postCompactReinject: 'Post-compact workspace file re-injection',
        postCompactReinjectOn: 'On (default: 0 extra summary LLM calls, fresh read of up to 5 recent files)',
        postCompactReinjectOff: 'Off (do not re-inject recent local workspace files)',
        postCompactReinjectHint: 'Uses 0 extra summary LLM calls; after compaction, freshly reads up to 5 recent local workspace files (default 24KB cap, added to subsequent main-turn context input; auto-scales down on small safety windows such as 64k unless custom limits are configured), skipping AGENTS.md, secrets, and remote sessions.',
        postCompactReinjectExcludeGlobs: 'Workspace file re-injection exclude globs (optional, comma or newline separated)',
        postCompactReinjectExcludeGlobsPlaceholder: 'e.g. .dsh/surfcore/**/whale-diary*.md, *.log',
        postCompactReinjectExcludeGlobsHint: 'Case-insensitive workspace-relative exclude globs (*, ?, ** supported); max 64 entries, 256 chars each. Useful for skipping diary/journal/log files after compaction.',
        postCompactReinjectExcludeGlobsRange: 'Re-injection exclude globs must have at most 64 entries of at most 256 characters each.',
        postCompactReinjectWorkspaceOverrides: 'Per-workspace file re-injection overrides (optional, path=true|false per line or JSON)',
        postCompactReinjectWorkspaceOverridesPlaceholder: 'e.g. D:/work/app-a=false\n/srv/repos/app-b=true',
        postCompactReinjectWorkspaceOverridesHint: 'Override file re-injection per exact workspace root path (false disables even if globally on; true enables even if globally off; slash-normalized & case-insensitive on Windows). Up to 64 entries; secret/symlink guards always remain active.',
        postCompactReinjectWorkspaceOverridesRange: 'Workspace re-injection overrides must be "path=true|false" lines or a valid JSON boolean map (max 64 entries, key <= 512 chars).',
        observationMasking: 'Stage-1 0-LLM observation masking (observationMaskingEnabled)',
        observationMaskingOn: 'On (default: 0 summary LLM calls, archive large old tool outputs with history_read pointers)',
        observationMaskingOff: 'Off (skip Stage-1 masking and go straight to summary LLM compaction)',
        observationMaskingHint: 'On by default with 0 extra summary LLM calls: archives older non-error tool outputs >= 4000 chars outside the hot tail into head/tail previews, skipping the summary model whenever space targets are met (originals remain accessible via history_read). Disable only if you want every pressure trigger to go straight to full LLM summarization.',
        persistedOutput: 'Spill oversized tail tool outputs (Persisted-Output)',
        persistedOutputOn: 'On (default: 0 LLM, archive unsent tail tool outputs ≥ 32768 chars)',
        persistedOutputOff: 'Off (keep oversized unsent tail tool outputs inline)',
        persistedOutputHint: 'Uses 0 LLM tokens with 0 prefix-cache invalidation; archives only newly landed unsent tail successful tool outputs (skipping isError: true) with a 1200-char head/tail preview, never mutating prior history.',
        microcompact: 'Idle 0-LLM microcompaction (Microcompact)',
        microcompactOn: 'On (default: keep newest 4 hot outputs, fold older large outputs & repeated reads)',
        microcompactOff: 'Off (skip 0-LLM microcompaction after idle timeout)',
        microcompactHint: 'Shares the idle interval with 0 LLM calls (requires setting an idle interval above > 0 to take effect; inactive when 0); preserves the newest 4 hot tool outputs while folding older oversized tool outputs and same-path repeated reads before optional full idle summary if still needed.',
        snip: 'Last-resort 0-LLM emergency pruning (Snip)',
        snipOn: 'On (default: 0 LLM, prune old tool loops near hard budget or on 413)',
        snipOff: 'Off (disable 0-LLM last-resort emergency pruning)',
        snipHint: 'On by default, 0 LLM calls; triggers only as a last resort when approaching messageBudgetTokens or hitting 413 after regular compaction/continuation fails, archiving pruned tool loops with history_read pointers and never dropping recent user messages.',
        sessionMemoryMode: 'Background summary pre-warm mode',
        sessionMemoryModeOff: 'off (disabled: 0 extra background calls)',
        sessionMemoryModeJit: 'jit (default: just-in-time single pre-warm at >=90% threshold & Stage-1 insufficient, max 1/cycle)',
        sessionMemoryModeContinuous: 'continuous (continuous incremental pre-warm between turns within cycle cap)',
        sessionMemoryModeRange: 'Background summary pre-warm mode must be off, jit, or continuous.',
        sessionMemoryEnabled: 'Background summary pre-warming',
        sessionMemoryEnabledToggle: 'Pre-generate summaries in background between turns or long-loop steps',
        sessionMemoryHint: 'jit is enabled by default: runs a read-only background pre-warm at most once per compaction cycle when idle/turn-end/step-end, >= 90% auto threshold (effective capacity), and Stage-1 observation masking alone is insufficient. Switch to off anytime or choose the Cost Control (cost-control) preset to disable background calls. continuous refreshes incrementally between turns. Both consume extra API usage.',
        sessionMemoryMaxCalls: 'Background memory pre-warm limit per cycle (1–100)',
        sessionMemoryMaxCallsHint: 'Caps incremental calls per compaction cycle in continuous mode (default 8; jit mode always caps real dispatches at 1/cycle); automatically resets after each successful compaction commit and never blocks normal chat or /compact.',
        sessionMemoryMaxCallsRange: 'Background memory pre-warm limit must be an integer between 1 and 100.',
        slowNudgeText: 'This compaction took {sec}s · Enable "Just-in-time single pre-warm" to shorten wait time on cache hits; may increase API usage (at most 1 background dispatch per compaction cycle).',
        slowNudgeEnable: 'Enable JIT pre-warm',
        slowNudgeEnabling: 'Enabling…',
        contextCollapseEnabled: 'Expired-window context collapse (Context Collapse)',
        contextCollapseEnabledToggle: 'Enable progressive collapse inside expired idle window (off by default)',
        contextCollapseHint: 'Opt-in (disabled by default). Triggers ONLY inside the expired idleCompactionMinutes resume window after 0-LLM Microcompact (NEVER runs during a warm prompt cache, and stays inactive when idleCompactionMinutes is 0); may invoke a summary LLM call consuming API balance.',
        overallProgress: 'Overall {percent}%',
        overallTokensProgress: 'Processed {processed} / {total} tok',
        phase_idle: 'Idle',
        phase_detecting: 'Inspecting session…',
        phase_backing_up: 'Creating & verifying session backup…',
        phase_masking: 'Masking verbose tool outputs…',
        phase_planning: 'Planning compaction range…',
        phase_summarizing: 'Generating summary…',
        phase_folding: 'Folding checkpoints…',
        phase_continuing: 'Running paged continuation…',
        phase_auditing: 'Auditing constraints & progress…',
        phase_committing: 'Committing checkpoint atomically…',
        phase_migrating: 'Converting billion-context format…',
        phase_restoring: 'Restoring session backup…',
        phase_done: 'Compaction complete',
        phase_error: 'Compaction failed',
        waveTotalProgress: 'Wave {index}/{total}',
        waveProgress: 'Wave {index}',
        chunkTotalProgress: 'Chunk {index}/{total}',
        chunkProgress: 'Chunk {index}',
        pageTotalProgress: 'Page {index}/{total}',
        pageProgress: 'Page {index}',
        attemptProgress: 'Attempt {attempt}/{max}',
        retryReason_CONSTRAINT_LOST: 'Retry: constraint audit failed',
        retryReason_CONSTRAINT_POLARITY_LOST: 'Retry: polarity conflict',
        retryReason_SUMMARY_NOT_SMALLER: 'Retry: summary not smaller',
        retryReason_SUMMARY_STRUCTURE_INVALID: 'Retry: invalid structure',
        retryReason_CONTINUATION_STRUCTURE: 'Retry: invalid structure',
        retryReason_PROGRESS_FACT_CONFLICT: 'Retry: progress fact conflict',
        retryReason_RETIRED_MEMORY_REINTRODUCED: 'Retry: retired requirement',
        retryReason_EMPTY_SUMMARY: 'Retry: empty summary',
        retryReason_MAX_TOKENS: 'Retry: output truncated',
        retryReason_SUMMARY_TIMEOUT: 'Retry: timeout',
        retryReason_RATE_LIMITED: 'Retry: rate limited',
        retryReason_CONTEXT_WINDOW_EXCEEDED: 'Retry: input limit exceeded',
        retryReason_SUMMARY_FOREIGN_BILI_FORMAT: 'Retry: legacy bili format (check proxy)',
        retryReason_BILI_PROXY_CONFLICT: 'Aborted: bili local proxy preflight conflict',
        retryReason_BILI_COEXISTENCE_CONFLICT: 'Blocked: active billion-context plugin conflict',
        retryReasonGeneric: 'Retry: {code}',
        biliConflictTitleActive: 'Active billion-context plugin detected alongside Weave',
        biliConflictTitleProxy: 'Suspected billion-context local proxy residue detected',
        biliConflictTitleBoth: 'Active billion-context plugin and local proxy residue detected',
        biliConflictBody: 'Running billion-context or leaving its local proxy active alongside Weave causes 413 rejections or incompatible summary formats. Complete these steps before continuing:',
        biliConflictStep1: '1. Open Plugin Manager and disable or uninstall billion-context (including billion-context-dsh).',
        biliConflictStep2: '2. Check your model provider settings and restore any baseUrl pointing to a 127.0.0.1 / localhost bili proxy back to the direct upstream URL.',
        biliConflictStep3: '3. Fully restart DSH (even if you just toggled billion-context off in the UI, a full restart is required to clear residual in-memory hooks and local proxy ports).',
        biliConflictStep4: '4. To preserve older billion-context sessions, run /compact migrate or restore a verified backup after restarting.',
        biliConflictSignal: 'Detected signals: {signals}',
        biliConflictBannerText: 'billion-context coexistence or proxy residue detected — disable it, restore baseUrl, and restart DSH.',
        biliConflictReopen: 'View fix steps',
        biliConflictDismiss: 'Dismiss for now',
        tokenDelta: '{before} → {current} tok',
        tokenSingle: '{before} tok',
        tokenTarget: 'target {target}',
        auditFallbackNotice: 'Controlled fallback: {count}',
        maskedCount: 'masked {count}',
        maskedSaved: 'masked {count} (-{saved} tok)',
        auxCacheHit: 'Summary cache hit {pct}%',
        auxReasoning: 'Summary reasoning {tokens}',
        reinjectedFiles: 'Reinjected {files} files ({bytes})',
        sessionMemoryUpdating: 'Background memory pre-warming ({used}/{max} this cycle)',
        sessionMemoryReady: 'Background memory ready ({nodes} nodes · {used}/{max} this cycle)',
        sessionMemoryActive: 'Background memory {used}/{max} this cycle',
        overallNodesProgress: 'Processed {processed} / {total} nodes',
        streamReceiving: 'received {chars} chars',
        streamChunks: 'streaming ({chunks})',
        streamWaiting: 'Waiting for model…',
        streamFirstChunk: 'TTFT {ms}',
        streamIdle: 'idle {ms}',
        biliDetectedTitle: 'Detected billion-context format',
        biliVariantAuthored: 'authored checkpoint',
        biliVariantRaw: 'proxy raw log',
        biliVariantDsh: 'billion-context-dsh',
        biliVariantMixed: 'mixed format',
        biliFoldBlocks: '{count} fold block(s)',
        biliToolCalls: '{count} tool record(s)',
        biliBrokenPairing: 'broken tool pairing',
        biliConvert: 'Convert to Weave',
        biliConverting: 'Backing up & converting…',
        biliWaitOpenTurn: 'Wait for the current turn to finish before converting',
        biliWaitBusy: 'Wait for active compaction to finish before converting',
        biliConvertConfirmHint: 'Irreversible conversion to Weave checkpoints; a SHA-256 verified full backup is created first so you can restore anytime.',
        biliConvertConfirm: 'Backup & Convert',
        biliConvertDone: 'Converted to Weave format with a full backup preserved.',
        biliConvertStarted: 'Full backup verified; running conversion…',
        biliConvertFailed: 'Compatibility conversion failed: {error}',
        backupSaved: 'Backup: {id}',
        backupPathLabel: 'Backup path: ',
        backupOriginalLabel: 'Original backup',
        backupSnapshotLabel: 'Snapshot',
        backupSelectLabel: 'Select backup to restore',
        backupNodeCount: '{count} nodes',
        backupRestore: 'Restore backup',
        backupRestoring: 'Preparing restore…',
        backupRestoreConfirmHint: 'Restores session history from backup {id}; if open, writes lock and restore completes on reopen.',
        backupRestoreConfirm: 'Confirm restore',
        backupRestored: 'Backup {id} restored.',
        backupRestoreArmed: 'Backup restore armed ({id}). Fully restart DSH to load the restored history.',
        backupRestoreFailed: 'Backup restore failed: {error}',
        copyPath: 'Copy',
        copiedPath: 'Copied',
        pause: 'Pause',
        pausing: 'Pausing…',
        cancelFailed: 'Failed to pause: {error}',
        concurrencyChip: '{count}×',
        rateLimitedChip: 'rate-limited',
        resumeMigrationTitle: 'Migration paused',
        resumeCompactionTitle: 'Compaction paused',
        resumeProgressDetail: '{percent}% done · {remaining} remaining',
        resumePausedBudget: 'call budget reached',
        resumePausedFailure: 'paused after failures',
        resumeAutoHint: 'Auto-resumes on next message',
        resumeMigrationAction: 'Continue migration',
        resumeCompactionAction: 'Continue compaction',
        resumingAction: 'Resuming…',
        resumeFailed: 'Failed to resume: {error}',
        discardResume: 'Discard',
        discardingResume: 'Discarding…',
        discardResumeConfirmHint: 'Discarding clears the saved checkpoint progress (any full session backup remains intact).',
        discardResumeConfirm: 'Discard',
        discardResumeFailed: 'Failed to discard checkpoint: {error}',
        doneSummary: 'Compaction complete',
        errorFallback: 'Compaction did not complete. Check diagnostics or try again.',
        cancel: 'Cancel',
        dismiss: 'Dismiss',
        archiveWarnDockTitle: 'Local archive storage notice',
        archiveWarnDockDetail: 'Weave local archives (sessions/) use {total}, exceeding the {warn} notice threshold.',
        archiveWarnDockNoAutoDelete: 'Archives are never auto-deleted. Manage legacy plain spans or verified orphan archives in Settings → Compaction (Weave) → Local Archive Storage.',
        archiveStorageTitle: 'Local Archive Storage',
        archiveStorageStats: 'Used {total} · Backups {backup} · {sessions} sessions · {legacy} legacy plain spans',
        archiveStorageWarnBanner: 'Exceeds notice threshold ({warn}): archives are never auto-deleted; manually compress legacy spans or clean up verified deleted-session orphans.',
        archiveWarnMb: 'Archive storage notice threshold (MiB, 0 = off)',
        archiveWarnMbHint: 'Default 512 MiB (0 = disable notices). Soft warning only; never auto-deletes archives or blocks sending.',
        archiveWarnMbRange: 'Archive storage notice threshold must be an integer between 0 and 102400 MiB.',
        maxVisibleAttachmentMb: 'Visible image byte high-watermark (MiB, 0 = off)',
        maxVisibleAttachmentMbHint: 'Default 16 MiB (0 = disable byte trigger). When exceeded, batch-offloads older images in one shot while keeping newest 6 hot (0 LLM, never mutates user/message).',
        maxVisibleAttachmentMbRange: 'Visible image byte threshold must be an integer between 0 and 1024 MiB.',
        maxVisibleImages: 'Visible image count high-watermark (0 = off)',
        maxVisibleImagesHint: 'Default 24 images (0 = disable count trigger; includes >= 20 guard for >2000px edges). Batch-offloads to low watermark to keep KV cache stable.',
        maxVisibleImagesRange: 'Visible image count threshold must be an integer between 0 and 500.',
        archiveCompressLegacy: 'Losslessly compress legacy spans',
        archiveCompressing: 'Compressing…',
        archiveCompressDone: 'Losslessly compressed {count} legacy spans, freeing {saved} ({failed} failed).',
        archiveCompressFailed: 'Failed to compress legacy spans: {error}',
        archiveCleanupOrphans: 'Clean up orphan archives',
        archiveCleanupConfirmHint: 'Delete whole directories for only {count} host-verified missing sessions ({bytes}); active and uncertain sessions are always preserved.',
        archiveCleanupConfirm: 'Confirm orphan deletion',
        archiveCleanupDone: 'Cleaned up {count} orphan session archives, freeing {bytes}.',
        archiveCleanupUnavailable: 'Current host does not support orphan verification; cleanup is disabled to prevent accidental deletion.',
        archiveCleanupFailed: 'Failed to clean up orphan archives: {error}',
        presetsHeading: 'Experience Presets (3 tiers)',
        presetsHint: 'Apply one of 3 hot-savable policy profiles; editing any individual control below switches back to Custom.',
        presetActiveLabel: 'Active profile: {name}',
        presetCustomLabel: 'Custom',
        preset_balanced_label: 'Balanced (Recommended)',
        preset_balanced_desc: 'Default 80% trigger, concurrency 2, auto effort, 0-LLM guards, and jit single pre-warm (>=90%, max 1/cycle) for balanced latency and cache.',
        'preset_cost-control_label': 'Cost Control',
        'preset_cost-control_desc': '85% trigger, concurrency 1, low effort, 30m idle microcompact, file re-injection & background pre-warm off.',
        'preset_fast-long_label': 'Fast Long-Horizon',
        'preset_fast-long_desc': '75% trigger, concurrency 3, 30m idle microcompact, and jit single pre-warm enabled (max 1/cycle).',
        presetDiffTitle: 'Parameter differences vs Balanced',
        presetDiffSameAsBalanced: 'All preset fields match Balanced defaults.',
        presetDiffNoModelAuditNote: 'Switching presets never changes your chosen summary model/route or relaxes provenance/requirement audits.',
        presetFastLongCostNote: 'Note: Background summary pre-warming (jit / continuous) is enabled and may incur cycle-capped background summary calls.',
        presetField_thresholdRatio: 'trigger {val}%',
        presetField_minimumReductionRatio: 'min reduction {val}%',
        presetField_summaryConcurrency: 'concurrency {val}',
        presetField_summaryReasoningEffort: 'reasoning {val}',
        presetField_idleCompactionMinutes: 'idle {val}m',
        presetField_observationMaskingEnabled: 'obs mask {val}',
        presetField_persistedOutputEnabled: 'tail spill {val}',
        presetField_microcompactEnabled: 'microcompact {val}',
        presetField_postCompactReinjectEnabled: 'reinject {val}',
        presetField_snipEnabled: 'snip {val}',
        presetField_sessionMemoryMode: 'session memory {val}',
        presetField_sessionMemoryEnabled: 'session memory {val}',
        presetField_sessionMemoryMaxCallsPerSession: 'memory cap {val}',
        presetField_contextCollapseEnabled: 'collapse {val}',
        presetValOn: 'on',
        presetValOff: 'off',
        windowGovernanceHeading: 'Context Window & Fallback (windowFallback / windowProviderMap)',
        windowGovernanceInheritedTitle: 'Read-only inherited config (from cordis.patch.yml)',
        windowGovernanceInheritedNone: 'No explicit file override; default fallback {fallback} tok · clamp floor {clampMin} tok',
        windowGovernanceInheritedSummary: 'Inherited map {count} key(s) · explicit fallback {fallback} tok · clamp floor {clampMin} tok',
        windowGovernanceOverridesTitle: 'Settings UI overrides (hot-applied, keeps cordis.patch.yml untouched)',
        windowFallbackLabel: 'Unknown model fallback window (windowFallback, 4096–10000000, blank inherits)',
        windowFallbackPlaceholder: 'Leave blank to inherit (default 200000)',
        windowFallbackHint: 'Used only when neither the host adapter nor windowProviderMap returns a context window (integer 4096–10000000); leaving blank or clearing removes the override without materializing 200000.',
        windowFallbackRange: 'Unknown model fallback window must be blank or an integer between 4096 and 10000000.',
        windowProviderMapLabel: 'Model/route window map (windowProviderMap, provider/model=tokens lines or JSON)',
        windowProviderMapPlaceholder: 'e.g.:\nopenai/gpt-6.1-sol=200000\nopenrouter/us/*=128000',
        windowProviderMapHint: 'Supports exact provider/model and prefix wildcards (including multi-segment openrouter/us/*), max 128 keys (<= 160 chars), integer 4096–10000000; strictly rejects *, */*, /*, */model, or anthropic/claude-*. Shallow-merges over inherited map.',
        windowProviderMapRange: 'Window provider map must use "provider/model=tokens" lines or valid JSON (<= 128 entries, key <= 160 chars, integer 4096–10000000) without unsafe wildcards.',
        windowClearOverrides: 'Clear window overrides (restore inherited)',
        windowOverridesCleared: 'Cleared Settings UI window overrides and restored inherited config without restarting DSH.',
        windowNoticeFallback: 'Active session window hit fallback ({route} → {window} tok{clampedNote}, reason: {reason}); configure an explicit mapping or fallback above.',
        windowNoticeLocked: 'Active session route window is durably locked at {window} tok ({route}, safety cap {safetyWindow} tok).',
        windowClampedSuffix: '; clamped to windowClampMin={clampMin}',
      },
    };

    function buildRpcHeaders() {
      const headers = { 'content-type': 'application/json' };
      const raw =
        (typeof globalThis.__WEAVE_RPC_TOKEN__ === 'string' && globalThis.__WEAVE_RPC_TOKEN__.trim()) ||
        (typeof window !== 'undefined' && window !== null && typeof window.__WEAVE_RPC_TOKEN__ === 'string' && window.__WEAVE_RPC_TOKEN__.trim()) ||
        '';
      if (raw) headers['x-weave-rpc-token'] = raw;
      return headers;
    }

    async function rpc(method, params, signal) {
      const response = await fetch(RPC_PATH, {
        method: 'POST',
        headers: buildRpcHeaders(),
        credentials: 'same-origin',
        body: JSON.stringify(params === undefined ? { method } : { method, params }),
        ...(signal === undefined ? {} : { signal }),
      });
      if ((response.status === 401 || response.status === 403) && !buildRpcHeaders()['x-weave-rpc-token']) {
        throw new Error('Weave was enabled after this page loaded. Reload the DSH window to initialize settings authentication. / 请重新加载 DSH 窗口以初始化设置认证。');
      }
      const text = await response.text();
      let payload = null;
      try {
        payload = text === '' ? null : JSON.parse(text);
      } catch {
        throw new Error(`host returned non-JSON (HTTP ${response.status})`);
      }
      if (payload === null || payload.ok !== true) {
        const error = new Error(payload?.error?.message ?? `HTTP ${response.status}`);
        error.code = payload?.error?.code;
        throw error;
      }
      return payload.value;
    }

    function formatTemplate(template, vars) {
      let text = String(template ?? '');
      if (!vars || typeof vars !== 'object') return text;
      for (const [key, value] of Object.entries(vars)) {
        text = text.replaceAll(`{${key}}`, String(value ?? ''));
      }
      return text;
    }

    function formatElapsed(ms) {
      const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
      if (total < 60) return `${total}s`;
      const hours = Math.floor(total / 3600);
      const minutes = Math.floor((total % 3600) / 60);
      const seconds = total % 60;
      const pad = n => String(n).padStart(2, '0');
      return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
    }

    function formatTokens(value) {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) return '';
      if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
      if (n >= 10_000) return `${Math.round(n / 1000)}k`;
      if (n >= 1_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
      return String(Math.round(n));
    }

    function positiveInt(value) {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
    }

    function nonNegativeInt(value) {
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
    }

    function nullableNonNegativeInt(value) {
      if (value === null || value === undefined || value === '') return null;
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
    }

    function clampPercent(value) {
      if (value === null || value === undefined || value === '') return null;
      const n = Number(value);
      if (!Number.isFinite(n)) return null;
      return Math.min(100, Math.max(0, Math.round(n)));
    }

    const SAFE_RETRY_CODE_RE = /^[A-Za-z0-9_.-]{1,80}$/;
    const RETRY_SECRET_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b|-{5}BEGIN [A-Z0-9 ]*PRIVATE KEY-{5}/i;
    const RETRY_SECRET_PREFIX_RE = /(?:^|[_.-])(?:sk-|gh[pousr]_|(?:AKIA|ASIA)[0-9A-Z]{4,})|-{5}BEGIN [A-Z0-9 _]*PRIVATE[_ ]KEY(?:-{5})?/i;
    const GENERIC_RETRY_CODES = new Set([
      'Error',
      'TypeError',
      'RangeError',
      'SyntaxError',
      'ReferenceError',
      'URIError',
      'EvalError',
      'AggregateError',
      'ERROR',
      'UNKNOWN',
    ]);

    function normalizeRetryReasonCode(value) {
      if (typeof value !== 'string') return null;
      const trimmed = value.trim();
      if (
        !trimmed ||
        !SAFE_RETRY_CODE_RE.test(trimmed) ||
        RETRY_SECRET_RE.test(trimmed) ||
        RETRY_SECRET_PREFIX_RE.test(trimmed) ||
        GENERIC_RETRY_CODES.has(trimmed)
      ) {
        return null;
      }
      return trimmed;
    }

    const EMPTY_STATUS = Object.freeze({
      active: false,
      runId: null,
      seq: 0,
      sessionId: '',
      trigger: null,
      phase: 'idle',
      turn: null,
      startedAt: null,
      updatedAt: null,
      finishedAt: null,
      elapsedMs: 0,
      overallPercent: null,
      overallProcessedTokens: null,
      overallTotalTokens: null,
      overallProcessedNodes: null,
      overallTotalNodes: null,
      waveIndex: null,
      waveTotal: null,
      chunkIndex: null,
      chunkTotal: null,
      pageIndex: null,
      pageTotal: null,
      attempt: null,
      maxAttempts: null,
      retryReasonCode: null,
      auditFallbackCount: null,
      beforeTokens: null,
      currentTokens: null,
      targetTokens: null,
      maskedCount: 0,
      maskedTokensSaved: 0,
      auxInputTokens: null,
      auxReasoningTokens: null,
      auxCacheReadTokens: null,
      auxCacheWriteTokens: null,
      reinjectBytes: null,
      reinjectFiles: null,
      effectiveReinjectMaxBytes: null,
      summaryModel: null,
      cancellable: false,
      concurrency: null,
      activeWorkers: null,
      rateLimited: false,
      stream: null,
      messageKey: null,
      messageParams: null,
      message: null,
      error: null,
      bili: null,
      biliConflict: null,
      archiveWarning: null,
      backup: null,
      resumable: null,
      sessionMemory: null,
      slowCompactionNudge: null,
      breaker: null,
      stopped: false,
      breakerBypassed: false,
      pressureBreakerAction: 'confirm',
      lastFailureCode: null,
      lastDiagnosticId: null,
      lastDiagnosticPath: null,
      pluginVersion: null,
      engineActive: true,
    });

    function normalizeError(raw) {
      if (!raw) return null;
      if (typeof raw === 'string') return raw ? { code: null, message: raw } : null;
      if (typeof raw === 'object') {
        const message = typeof raw.message === 'string' ? raw.message : '';
        const code = typeof raw.code === 'string' && raw.code ? raw.code : null;
        if (!message && !code) return null;
        return { code, message: message || code };
      }
      return null;
    }

    function normalizeBili(raw) {
      if (!raw || typeof raw !== 'object') return null;
      return {
        detected: raw.detected === true,
        variant: typeof raw.variant === 'string' && raw.variant ? raw.variant : null,
        foldBlockCount: nonNegativeInt(raw.foldBlockCount),
        biliToolCount: nonNegativeInt(raw.biliToolCount),
        hasBrokenToolPairing: raw.hasBrokenToolPairing === true,
        canConvert: raw.canConvert !== false,
        needsBackup: raw.needsBackup !== false,
        hasOpenTurn: raw.hasOpenTurn === true,
        reasons: Array.isArray(raw.reasons) ? raw.reasons.filter(r => typeof r === 'string') : [],
      };
    }

    function normalizeBiliConflict(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.detected !== true) return null;
      const activePlugin = raw.activePlugin === true || raw.kind === 'active_plugin' || raw.kind === 'both';
      const proxyResidue = raw.proxyResidue === true || raw.kind === 'proxy_residue' || raw.kind === 'both';
      const kind = activePlugin && proxyResidue
        ? 'both'
        : activePlugin
          ? 'active_plugin'
          : proxyResidue
            ? 'proxy_residue'
            : (['active_plugin', 'proxy_residue', 'both'].includes(raw.kind) ? raw.kind : null);
      if (!kind) return null;
      const signals = Array.isArray(raw.signals)
        ? [...new Set(raw.signals.filter(s => typeof s === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(s)))].slice(0, 12)
        : [];
      return {
        detected: true,
        kind,
        activePlugin,
        proxyResidue,
        signals,
        restartRecommended: raw.restartRecommended !== false,
        lastSignalAt: typeof raw.lastSignalAt === 'string' && raw.lastSignalAt ? raw.lastSignalAt : null,
        lastSignalCode: typeof raw.lastSignalCode === 'string' && raw.lastSignalCode ? raw.lastSignalCode : null,
      };
    }

    function biliConflictChanged(a, b) {
      if (a === b) return false;
      if (!a || !b) return true;
      return (
        a.detected !== b.detected ||
        a.kind !== b.kind ||
        a.activePlugin !== b.activePlugin ||
        a.proxyResidue !== b.proxyResidue ||
        a.lastSignalAt !== b.lastSignalAt ||
        a.lastSignalCode !== b.lastSignalCode ||
        (Array.isArray(a.signals) ? a.signals.join(',') : '') !== (Array.isArray(b.signals) ? b.signals.join(',') : '')
      );
    }

    function formatBytes(value) {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) return '0 B';
      if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2).replace(/\.?0+$/, '')} GiB`;
      if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MiB`;
      if (n >= 1024) return `${(n / 1024).toFixed(1).replace(/\.0$/, '')} KiB`;
      return `${Math.round(n)} B`;
    }

    function normalizeArchiveWarning(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.warnExceeded !== true) return null;
      const totalBytes = nullableNonNegativeInt(raw.totalBytes);
      const warnBytes = nullableNonNegativeInt(raw.warnBytes);
      if (totalBytes === null || warnBytes === null || warnBytes <= 0 || totalBytes < warnBytes) return null;
      return {
        warnExceeded: true,
        totalBytes,
        warnBytes,
        legacyPlainSpanCount: nonNegativeInt(raw.legacyPlainSpanCount),
      };
    }

    function archiveWarningChanged(a, b) {
      if (a === b) return false;
      if (!a || !b) return true;
      return (
        a.warnExceeded !== b.warnExceeded ||
        a.totalBytes !== b.totalBytes ||
        a.warnBytes !== b.warnBytes ||
        a.legacyPlainSpanCount !== b.legacyPlainSpanCount
      );
    }

    function normalizeArchiveStorage(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      const warnBytes = nullableNonNegativeInt(raw.warnBytes) ?? (512 * 1024 * 1024);
      const totalBytes = nonNegativeInt(raw.totalBytes);
      return {
        totalBytes,
        backupBytes: nonNegativeInt(raw.backupBytes),
        sessionCount: nonNegativeInt(raw.sessionCount),
        spanCount: nonNegativeInt(raw.spanCount),
        legacyPlainSpanCount: nonNegativeInt(raw.legacyPlainSpanCount),
        legacyPlainSpanBytes: nonNegativeInt(raw.legacyPlainSpanBytes),
        orphanProbeAvailable: raw.orphanProbeAvailable === true,
        orphanSessionCount: nonNegativeInt(raw.orphanSessionCount),
        orphanBytes: nonNegativeInt(raw.orphanBytes),
        ambiguousSessionCount: nonNegativeInt(raw.ambiguousSessionCount),
        warnBytes,
        warnExceeded: raw.warnExceeded === true || (warnBytes > 0 && totalBytes >= warnBytes),
      };
    }

    function normalizeBackupItem(raw) {
      if (!raw || typeof raw !== 'object') return null;
      const backupId = typeof raw.backupId === 'string' && raw.backupId ? raw.backupId : null;
      if (!backupId) return null;
      return {
        backupId,
        createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : null,
        bytes: nullableNonNegativeInt(raw.bytes),
        eventCount: nullableNonNegativeInt(raw.eventCount),
        surfaceNodeCount: nullableNonNegativeInt(raw.surfaceNodeCount),
        reason: typeof raw.reason === 'string' && raw.reason ? raw.reason : null,
        isBaseline: raw.isBaseline === true,
        backupPath: typeof raw.backupPath === 'string' && raw.backupPath ? raw.backupPath : null,
      };
    }

    function normalizeBackup(raw) {
      if (!raw || typeof raw !== 'object') return null;
      const pending = raw.pendingRestore && typeof raw.pendingRestore === 'object'
        ? {
            backupId: typeof raw.pendingRestore.backupId === 'string' ? raw.pendingRestore.backupId : '',
            backupPath: typeof raw.pendingRestore.backupPath === 'string' ? raw.pendingRestore.backupPath : null,
            targetPath: typeof raw.pendingRestore.targetPath === 'string' ? raw.pendingRestore.targetPath : null,
          }
        : null;
      const items = Array.isArray(raw.items)
        ? raw.items.map(normalizeBackupItem).filter(Boolean)
        : [];
      return {
        count: nonNegativeInt(raw.count),
        originalBackupId: typeof raw.originalBackupId === 'string' && raw.originalBackupId ? raw.originalBackupId : null,
        latestBackupId: typeof raw.latestBackupId === 'string' && raw.latestBackupId ? raw.latestBackupId : null,
        backupPath: typeof raw.backupPath === 'string' && raw.backupPath ? raw.backupPath : null,
        createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : null,
        pendingRestore: pending && pending.backupId ? pending : null,
        items,
      };
    }

    function normalizeStream(raw) {
      if (!raw || typeof raw !== 'object') return null;
      return {
        chunks: nonNegativeInt(raw.chunks),
        textChars: nonNegativeInt(raw.textChars),
        reasoningChars: nonNegativeInt(raw.reasoningChars),
        firstChunkMs: raw.firstChunkMs === null || raw.firstChunkMs === undefined ? null : nonNegativeInt(raw.firstChunkMs),
        idleMs: raw.idleMs === null || raw.idleMs === undefined ? null : nonNegativeInt(raw.idleMs),
      };
    }

    function normalizeResumable(raw) {
      if (!raw || typeof raw !== 'object') return null;
      const jobId = typeof raw.jobId === 'string' && raw.jobId ? raw.jobId : null;
      if (!jobId) return null;
      const status = typeof raw.status === 'string' && raw.status ? raw.status : null;
      if (status === 'running') return null;
      return {
        jobId,
        trigger: typeof raw.trigger === 'string' && raw.trigger ? raw.trigger : null,
        status,
        interruptReason: typeof raw.interruptReason === 'string' && raw.interruptReason ? raw.interruptReason : null,
        overallPercent: clampPercent(raw.overallPercent),
        completedChunks: nonNegativeInt(raw.completedChunks),
        remainingNodes: nonNegativeInt(raw.remainingNodes),
        remainingTokens: nullableNonNegativeInt(raw.remainingTokens),
        initialTotalTokens: nullableNonNegativeInt(raw.initialTotalTokens),
        completedTokens: nullableNonNegativeInt(raw.completedTokens),
        updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
          ? raw.updatedAt
          : (typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : null),
        canAutoResume: raw.canAutoResume === true,
        lastErrorCode: typeof raw.lastErrorCode === 'string' && raw.lastErrorCode ? raw.lastErrorCode : null,
        lastErrorMessage: typeof raw.lastErrorMessage === 'string' && raw.lastErrorMessage ? raw.lastErrorMessage : null,
      };
    }

    function normalizeBreaker(raw, root) {
      const hasObject = raw && typeof raw === 'object';
      const src = hasObject ? raw : root;
      const stopped = Boolean(hasObject ? src.stopped === true : root?.stopped === true);
      const failures = hasObject ? nonNegativeInt(src.failures) : nonNegativeInt(root?.failures);
      const breakerBypassed = Boolean(
        hasObject ? (src.breakerBypassed === true || root?.breakerBypassed === true) : root?.breakerBypassed === true,
      );
      const actionRaw = hasObject && PRESSURE_BREAKER_ACTIONS.includes(src.pressureBreakerAction)
        ? src.pressureBreakerAction
        : PRESSURE_BREAKER_ACTIONS.includes(root?.pressureBreakerAction)
          ? root.pressureBreakerAction
          : 'confirm';
      const lastFailureCode =
        typeof (hasObject ? src.lastFailureCode : undefined) === 'string' && src.lastFailureCode
          ? src.lastFailureCode
          : typeof root?.lastFailureCode === 'string' && root.lastFailureCode
            ? root.lastFailureCode
            : null;
      const lastDiagnosticId =
        typeof (hasObject ? src.lastDiagnosticId : undefined) === 'string' && src.lastDiagnosticId
          ? src.lastDiagnosticId
          : typeof root?.lastDiagnosticId === 'string' && root.lastDiagnosticId
            ? root.lastDiagnosticId
            : null;
      const lastDiagnosticPath =
        typeof (hasObject ? src.lastDiagnosticPath : undefined) === 'string' && src.lastDiagnosticPath
          ? src.lastDiagnosticPath
          : typeof root?.lastDiagnosticPath === 'string' && root.lastDiagnosticPath
            ? root.lastDiagnosticPath
            : null;
      const breaker = hasObject
        ? {
            stopped,
            failures,
            breakerBypassed,
            pressureBreakerAction: actionRaw,
            lastFailureCode,
            lastDiagnosticId,
            lastDiagnosticPath,
          }
        : null;
      return {
        breaker,
        stopped,
        breakerBypassed,
        pressureBreakerAction: actionRaw,
        lastFailureCode,
        lastDiagnosticId,
        lastDiagnosticPath,
      };
    }

    function normalizeSessionMemory(raw) {
      if (!raw || typeof raw !== 'object') return null;
      const mode = SESSION_MEMORY_MODES.includes(raw.mode)
        ? raw.mode
        : (raw.enabled === true ? 'continuous' : 'off');
      return {
        mode,
        enabled: mode !== 'off',
        ready: raw.ready === true,
        updating: raw.updating === true,
        coveredNodes: nonNegativeInt(raw.coveredNodes),
        coveredThroughSeq: nullableNonNegativeInt(raw.coveredThroughSeq),
        updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : null,
        callsUsed: nonNegativeInt(raw.callsUsed),
        totalCallsUsed: nonNegativeInt(raw.totalCallsUsed ?? raw.callsUsed),
        maxCalls: nonNegativeInt(raw.maxCalls),
      };
    }

    function normalizeSlowCompactionNudge(raw) {
      if (!raw || typeof raw !== 'object') return null;
      const elapsedMs = nonNegativeInt(raw.elapsedMs);
      if (elapsedMs <= 12000) return null;
      const elapsedSec =
        typeof raw.elapsedSec === 'string' && raw.elapsedSec
          ? raw.elapsedSec
          : (elapsedMs >= 13000 ? String(Math.round(elapsedMs / 1000)) : (elapsedMs / 1000).toFixed(1));
      return { elapsedMs, elapsedSec };
    }

    function normalizeStatus(value) {
      if (!value || typeof value !== 'object') return EMPTY_STATUS;
      const active = value.active === true;
      const rawPhase = typeof value.phase === 'string' && value.phase ? value.phase : (active ? 'summarizing' : 'idle');
      const br = normalizeBreaker(value.breaker, value);
      return {
        active,
        runId: typeof value.runId === 'string' && value.runId ? value.runId : null,
        seq: nonNegativeInt(value.seq),
        sessionId: typeof value.sessionId === 'string' ? value.sessionId : '',
        trigger: typeof value.trigger === 'string' && value.trigger ? value.trigger : null,
        phase: rawPhase,
        turn: value.turn === null || value.turn === undefined ? null : Number(value.turn),
        startedAt: typeof value.startedAt === 'number' && Number.isFinite(value.startedAt) ? value.startedAt : null,
        updatedAt: typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : null,
        finishedAt: typeof value.finishedAt === 'number' && Number.isFinite(value.finishedAt) ? value.finishedAt : null,
        elapsedMs: nonNegativeInt(value.elapsedMs),
        overallPercent: clampPercent(value.overallPercent),
        overallProcessedTokens: nullableNonNegativeInt(value.overallProcessedTokens),
        overallTotalTokens: nullableNonNegativeInt(value.overallTotalTokens),
        overallProcessedNodes: nullableNonNegativeInt(value.overallProcessedNodes),
        overallTotalNodes: nullableNonNegativeInt(value.overallTotalNodes),
        waveIndex: positiveInt(value.waveIndex),
        waveTotal: positiveInt(value.waveTotal),
        chunkIndex: positiveInt(value.chunkIndex),
        chunkTotal: positiveInt(value.chunkTotal),
        pageIndex: positiveInt(value.pageIndex),
        pageTotal: positiveInt(value.pageTotal),
        attempt: positiveInt(value.attempt),
        maxAttempts: positiveInt(value.maxAttempts),
        retryReasonCode: normalizeRetryReasonCode(value.retryReasonCode),
        auditFallbackCount: positiveInt(value.auditFallbackCount),
        beforeTokens: positiveInt(value.beforeTokens),
        currentTokens: positiveInt(value.currentTokens),
        targetTokens: positiveInt(value.targetTokens),
        maskedCount: nonNegativeInt(value.maskedCount),
        maskedTokensSaved: nonNegativeInt(value.maskedTokensSaved),
        auxInputTokens: nullableNonNegativeInt(value.auxInputTokens),
        auxReasoningTokens: nullableNonNegativeInt(value.auxReasoningTokens),
        auxCacheReadTokens: nullableNonNegativeInt(value.auxCacheReadTokens),
        auxCacheWriteTokens: nullableNonNegativeInt(value.auxCacheWriteTokens),
        reinjectBytes: nullableNonNegativeInt(value.reinjectBytes),
        reinjectFiles: nullableNonNegativeInt(value.reinjectFiles),
        effectiveReinjectMaxBytes: nullableNonNegativeInt(value.effectiveReinjectMaxBytes),
        summaryModel: typeof value.summaryModel === 'string' && value.summaryModel ? value.summaryModel : null,
        cancellable: Boolean(value.cancellable),
        concurrency: positiveInt(value.concurrency),
        activeWorkers: nullableNonNegativeInt(value.activeWorkers),
        rateLimited: Boolean(value.rateLimited),
        stream: normalizeStream(value.stream),
        messageKey: typeof value.messageKey === 'string' && value.messageKey ? value.messageKey : null,
        messageParams: value.messageParams && typeof value.messageParams === 'object' ? value.messageParams : null,
        message: typeof value.message === 'string' && value.message ? value.message : null,
        error: normalizeError(value.error),
        bili: normalizeBili(value.bili),
        biliConflict: normalizeBiliConflict(value.biliConflict),
        archiveWarning: normalizeArchiveWarning(value.archiveWarning),
        backup: normalizeBackup(value.backup),
        resumable: normalizeResumable(value.resumable),
        sessionMemory: normalizeSessionMemory(value.sessionMemory),
        slowCompactionNudge: normalizeSlowCompactionNudge(value.slowCompactionNudge),
        breaker: br.breaker,
        stopped: br.stopped,
        breakerBypassed: br.breakerBypassed,
        pressureBreakerAction: br.pressureBreakerAction,
        lastFailureCode: br.lastFailureCode,
        lastDiagnosticId: br.lastDiagnosticId,
        lastDiagnosticPath: br.lastDiagnosticPath,
        pluginVersion: typeof value.pluginVersion === 'string' && value.pluginVersion ? value.pluginVersion : null,
        engineActive: value.engineActive === false ? false : true,
      };
    }

    function sessionMemoryChanged(a, b) {
      if (a === b) return false;
      if (!a || !b) return true;
      return (
        a.mode !== b.mode ||
        a.enabled !== b.enabled ||
        a.ready !== b.ready ||
        a.updating !== b.updating ||
        a.coveredNodes !== b.coveredNodes ||
        a.coveredThroughSeq !== b.coveredThroughSeq ||
        a.updatedAt !== b.updatedAt ||
        a.callsUsed !== b.callsUsed ||
        a.totalCallsUsed !== b.totalCallsUsed ||
        a.maxCalls !== b.maxCalls
      );
    }

    function slowNudgeChanged(a, b) {
      if (a === b) return false;
      if (!a || !b) return true;
      return a.elapsedMs !== b.elapsedMs || a.elapsedSec !== b.elapsedSec;
    }

    function resumableChanged(a, b) {
      if (a === b) return false;
      if (!a || !b) return true;
      return (
        a.jobId !== b.jobId ||
        a.trigger !== b.trigger ||
        a.status !== b.status ||
        a.interruptReason !== b.interruptReason ||
        a.overallPercent !== b.overallPercent ||
        a.completedChunks !== b.completedChunks ||
        a.remainingNodes !== b.remainingNodes ||
        a.remainingTokens !== b.remainingTokens ||
        a.initialTotalTokens !== b.initialTotalTokens ||
        a.completedTokens !== b.completedTokens ||
        a.updatedAt !== b.updatedAt ||
        a.canAutoResume !== b.canAutoResume ||
        a.lastErrorCode !== b.lastErrorCode ||
        a.lastErrorMessage !== b.lastErrorMessage
      );
    }

    function backupItemsChanged(aItems, bItems) {
      const listA = Array.isArray(aItems) ? aItems : [];
      const listB = Array.isArray(bItems) ? bItems : [];
      if (listA.length !== listB.length) return true;
      for (let i = 0; i < listA.length; i += 1) {
        const x = listA[i];
        const y = listB[i];
        if (
          x.backupId !== y.backupId ||
          x.isBaseline !== y.isBaseline ||
          x.surfaceNodeCount !== y.surfaceNodeCount ||
          x.eventCount !== y.eventCount ||
          x.backupPath !== y.backupPath ||
          x.createdAt !== y.createdAt
        ) {
          return true;
        }
      }
      return false;
    }

    function messageParamsChanged(a, b) {
      if (a === b) return false;
      if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return true;
      const aKeys = Object.keys(a);
      const bKeys = Object.keys(b);
      if (aKeys.length !== bKeys.length) return true;
      for (const k of aKeys) {
        if (!Object.hasOwn(b, k) || a[k] !== b[k]) return true;
      }
      return false;
    }

    function statusChanged(a, b) {
      if (a.active !== b.active || a.phase !== b.phase || a.runId !== b.runId || a.seq !== b.seq || a.trigger !== b.trigger || a.engineActive !== b.engineActive) return true;
      if (a.active && Math.floor(a.elapsedMs / 500) !== Math.floor(b.elapsedMs / 500)) return true;
      if (
        a.overallPercent !== b.overallPercent ||
        a.overallProcessedTokens !== b.overallProcessedTokens ||
        a.overallTotalTokens !== b.overallTotalTokens ||
        a.overallProcessedNodes !== b.overallProcessedNodes ||
        a.overallTotalNodes !== b.overallTotalNodes ||
        a.waveIndex !== b.waveIndex || a.waveTotal !== b.waveTotal ||
        a.chunkIndex !== b.chunkIndex || a.chunkTotal !== b.chunkTotal ||
        a.pageIndex !== b.pageIndex || a.pageTotal !== b.pageTotal ||
        a.attempt !== b.attempt || a.maxAttempts !== b.maxAttempts ||
        a.retryReasonCode !== b.retryReasonCode ||
        a.auditFallbackCount !== b.auditFallbackCount ||
        a.beforeTokens !== b.beforeTokens || a.currentTokens !== b.currentTokens || a.targetTokens !== b.targetTokens ||
        a.maskedCount !== b.maskedCount || a.maskedTokensSaved !== b.maskedTokensSaved ||
        a.auxInputTokens !== b.auxInputTokens || a.auxReasoningTokens !== b.auxReasoningTokens ||
        a.auxCacheReadTokens !== b.auxCacheReadTokens || a.auxCacheWriteTokens !== b.auxCacheWriteTokens ||
        a.reinjectBytes !== b.reinjectBytes || a.reinjectFiles !== b.reinjectFiles ||
        a.effectiveReinjectMaxBytes !== b.effectiveReinjectMaxBytes ||
        a.summaryModel !== b.summaryModel ||
        a.messageKey !== b.messageKey ||
        messageParamsChanged(a.messageParams, b.messageParams) ||
        a.message !== b.message ||
        a.cancellable !== b.cancellable ||
        a.concurrency !== b.concurrency ||
        a.activeWorkers !== b.activeWorkers ||
        a.rateLimited !== b.rateLimited ||
        a.finishedAt !== b.finishedAt
      ) return true;
      if ((a.stream?.chunks ?? -1) !== (b.stream?.chunks ?? -1) ||
          (a.stream?.textChars ?? -1) !== (b.stream?.textChars ?? -1) ||
          (a.stream?.reasoningChars ?? -1) !== (b.stream?.reasoningChars ?? -1) ||
          (a.stream?.firstChunkMs ?? -1) !== (b.stream?.firstChunkMs ?? -1) ||
          (a.stream?.idleMs ?? -1) !== (b.stream?.idleMs ?? -1)) return true;
      if ((a.error?.code ?? null) !== (b.error?.code ?? null) || (a.error?.message ?? null) !== (b.error?.message ?? null)) return true;
      if (resumableChanged(a.resumable, b.resumable)) return true;
      if (sessionMemoryChanged(a.sessionMemory, b.sessionMemory)) return true;
      if (slowNudgeChanged(a.slowCompactionNudge, b.slowCompactionNudge)) return true;
      if (biliConflictChanged(a.biliConflict, b.biliConflict)) return true;
      if (archiveWarningChanged(a.archiveWarning, b.archiveWarning)) return true;
      if (
        (a.bili?.detected ?? false) !== (b.bili?.detected ?? false) ||
        (a.bili?.variant ?? null) !== (b.bili?.variant ?? null) ||
        (a.bili?.foldBlockCount ?? 0) !== (b.bili?.foldBlockCount ?? 0) ||
        (a.bili?.biliToolCount ?? 0) !== (b.bili?.biliToolCount ?? 0) ||
        (a.bili?.hasBrokenToolPairing ?? false) !== (b.bili?.hasBrokenToolPairing ?? false) ||
        (a.bili?.canConvert ?? true) !== (b.bili?.canConvert ?? true) ||
        (a.bili?.hasOpenTurn ?? false) !== (b.bili?.hasOpenTurn ?? false)
      ) return true;
      if (
        (a.backup?.count ?? 0) !== (b.backup?.count ?? 0) ||
        (a.backup?.originalBackupId ?? null) !== (b.backup?.originalBackupId ?? null) ||
        (a.backup?.latestBackupId ?? null) !== (b.backup?.latestBackupId ?? null) ||
        (a.backup?.backupPath ?? null) !== (b.backup?.backupPath ?? null) ||
        (a.backup?.pendingRestore?.backupId ?? null) !== (b.backup?.pendingRestore?.backupId ?? null) ||
        backupItemsChanged(a.backup?.items, b.backup?.items)
      ) return true;
      if (
        a.stopped !== b.stopped ||
        a.breakerBypassed !== b.breakerBypassed ||
        a.pressureBreakerAction !== b.pressureBreakerAction ||
        a.lastFailureCode !== b.lastFailureCode ||
        a.lastDiagnosticId !== b.lastDiagnosticId ||
        a.lastDiagnosticPath !== b.lastDiagnosticPath ||
        a.pluginVersion !== b.pluginVersion ||
        a.engineActive !== b.engineActive ||
        (a.breaker?.failures ?? 0) !== (b.breaker?.failures ?? 0)
      ) return true;
      return false;
    }

    function computeProgressPercent(status) {
      if (status.phase === 'done') return 100;
      if (typeof status.overallPercent === 'number' && Number.isFinite(status.overallPercent)) {
        return Math.min(100, Math.max(0, Math.round(status.overallPercent)));
      }
      if (status.pageTotal && status.pageIndex) {
        return Math.min(98, Math.max(4, Math.round(((status.pageIndex - 0.5) / status.pageTotal) * 100)));
      }
      if (status.chunkTotal && status.chunkIndex) {
        return Math.min(98, Math.max(4, Math.round(((status.chunkIndex - 0.5) / status.chunkTotal) * 100)));
      }
      if (status.waveTotal && status.waveIndex) {
        return Math.min(98, Math.max(4, Math.round(((status.waveIndex - 0.5) / status.waveTotal) * 100)));
      }
      return null;
    }

    function isPageHidden() {
      const doc = globalThis.document;
      if (!doc) return false;
      return doc.visibilityState === 'hidden' || doc.hidden === true;
    }

    function phaseLabelFor(tr, phase) {
      const key = `phase_${phase}`;
      const translated = tr(key);
      if (translated && translated !== key) return translated;
      return tr('compressing');
    }

    function variantLabelFor(tr, variant) {
      if (variant === 'ranxianglei-authored-checkpoint') return tr('biliVariantAuthored');
      if (variant === 'ranxianglei-proxy-raw') return tr('biliVariantRaw');
      if (variant === 'billion-context-dsh') return tr('biliVariantDsh');
      if (variant === 'mixed') return tr('biliVariantMixed');
      return variant || '';
    }

    function formatLocalShortTime(value) {
      if (typeof value !== 'string' || !value) return null;
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return null;
      const pad = n => String(n).padStart(2, '0');
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }

    function formatBackupOptionLabel(tr, item, originalBackupId) {
      const isOriginal = item.isBaseline === true || (Boolean(originalBackupId) && item.backupId === originalBackupId);
      const parts = [isOriginal ? tr('backupOriginalLabel') : tr('backupSnapshotLabel')];
      const count = item.surfaceNodeCount !== null && item.surfaceNodeCount > 0
        ? item.surfaceNodeCount
        : (item.eventCount !== null && item.eventCount > 0 ? item.eventCount : null);
      if (count !== null) {
        parts.push(formatTemplate(tr('backupNodeCount'), { count }));
      }
      const localTime = formatLocalShortTime(item.createdAt);
      if (localTime) {
        parts.push(localTime);
      } else {
        parts.push(item.backupId.slice(-8));
      }
      return parts.join(' · ');
    }

    const RETRY_REASON_KEYS = Object.freeze({
      CONSTRAINT_LOST: 'retryReason_CONSTRAINT_LOST',
      CONSTRAINT_POLARITY_LOST: 'retryReason_CONSTRAINT_POLARITY_LOST',
      SUMMARY_NOT_SMALLER: 'retryReason_SUMMARY_NOT_SMALLER',
      SUMMARY_STRUCTURE_INVALID: 'retryReason_SUMMARY_STRUCTURE_INVALID',
      CONTINUATION_STRUCTURE: 'retryReason_CONTINUATION_STRUCTURE',
      PROGRESS_FACT_CONFLICT: 'retryReason_PROGRESS_FACT_CONFLICT',
      RETIRED_MEMORY_REINTRODUCED: 'retryReason_RETIRED_MEMORY_REINTRODUCED',
      EMPTY_SUMMARY: 'retryReason_EMPTY_SUMMARY',
      MAX_TOKENS: 'retryReason_MAX_TOKENS',
      SUMMARY_TIMEOUT: 'retryReason_SUMMARY_TIMEOUT',
      RATE_LIMITED: 'retryReason_RATE_LIMITED',
      CONTEXT_WINDOW_EXCEEDED: 'retryReason_CONTEXT_WINDOW_EXCEEDED',
      SUMMARY_FOREIGN_BILI_FORMAT: 'retryReason_SUMMARY_FOREIGN_BILI_FORMAT',
      BILI_PROXY_CONFLICT: 'retryReason_BILI_PROXY_CONFLICT',
      BILI_COEXISTENCE_CONFLICT: 'retryReason_BILI_COEXISTENCE_CONFLICT',
    });

    function biliConflictTitleKey(kind) {
      if (kind === 'both') return 'biliConflictTitleBoth';
      if (kind === 'proxy_residue') return 'biliConflictTitleProxy';
      return 'biliConflictTitleActive';
    }

    function retryReasonLabelFor(tr, code) {
      if (!code) return null;
      const key = Object.prototype.hasOwnProperty.call(RETRY_REASON_KEYS, code)
        ? RETRY_REASON_KEYS[code]
        : null;
      if (key) return tr(key);
      return formatTemplate(tr('retryReasonGeneric'), { code });
    }

    function buildAuxAndReinjectTelemetry(tr, status) {
      const items = [];
      const totalAuxIn =
        (status.auxInputTokens ?? 0) +
        (status.auxCacheReadTokens ?? 0) +
        (status.auxCacheWriteTokens ?? 0);
      if (status.auxCacheReadTokens > 0 && totalAuxIn > 0) {
        const pct = clampPercent((status.auxCacheReadTokens / totalAuxIn) * 100);
        items.push(formatTemplate(tr('auxCacheHit'), { pct }));
      }
      if (status.auxReasoningTokens > 0) {
        items.push(formatTemplate(tr('auxReasoning'), { tokens: formatTokens(status.auxReasoningTokens) }));
      }
      if (status.reinjectBytes > 0) {
        items.push(formatTemplate(tr('reinjectedFiles'), {
          files: status.reinjectFiles ?? 0,
          bytes: formatBytes(status.reinjectBytes),
        }));
      }
      return items;
    }

    function buildSettledTelemetryItems(tr, status) {
      const items = [];
      if (status.auditFallbackCount && status.auditFallbackCount > 0) {
        items.push(formatTemplate(tr('auditFallbackNotice'), { count: status.auditFallbackCount }));
      }
      if (status.maskedCount > 0) {
        items.push(
          status.maskedTokensSaved > 0
            ? formatTemplate(tr('maskedSaved'), { count: status.maskedCount, saved: formatTokens(status.maskedTokensSaved) })
            : formatTemplate(tr('maskedCount'), { count: status.maskedCount }),
        );
      }
      items.push(...buildAuxAndReinjectTelemetry(tr, status));
      return items;
    }

    function formatStreamMs(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '0ms';
      return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
    }

    function buildTelemetryItems(tr, status) {
      const items = [];
      if (status.overallTotalTokens && status.overallTotalTokens > 0) {
        items.push(formatTemplate(tr('overallTokensProgress'), {
          processed: formatTokens(status.overallProcessedTokens ?? 0),
          total: formatTokens(status.overallTotalTokens),
        }));
      } else if (status.overallTotalNodes && status.overallTotalNodes > 0) {
        items.push(formatTemplate(tr('overallNodesProgress'), {
          processed: status.overallProcessedNodes ?? 0,
          total: status.overallTotalNodes,
        }));
      }
      if (status.waveIndex) {
        items.push(
          status.waveTotal
            ? formatTemplate(tr('waveTotalProgress'), { index: status.waveIndex, total: status.waveTotal })
            : formatTemplate(tr('waveProgress'), { index: status.waveIndex }),
        );
      }
      if (status.chunkIndex) {
        items.push(
          status.chunkTotal
            ? formatTemplate(tr('chunkTotalProgress'), { index: status.chunkIndex, total: status.chunkTotal })
            : formatTemplate(tr('chunkProgress'), { index: status.chunkIndex }),
        );
      }
      if (status.pageIndex) {
        items.push(
          status.pageTotal
            ? formatTemplate(tr('pageTotalProgress'), { index: status.pageIndex, total: status.pageTotal })
            : formatTemplate(tr('pageProgress'), { index: status.pageIndex }),
        );
      }
      if (status.attempt && (status.attempt > 1 || (status.maxAttempts && status.maxAttempts > 1))) {
        items.push(formatTemplate(tr('attemptProgress'), {
          attempt: status.attempt,
          max: status.maxAttempts ?? status.attempt,
        }));
      }
      if (status.retryReasonCode) {
        const reasonLabel = retryReasonLabelFor(tr, status.retryReasonCode);
        if (reasonLabel) items.push(reasonLabel);
      }
      if (status.auditFallbackCount && status.auditFallbackCount > 0) {
        items.push(formatTemplate(tr('auditFallbackNotice'), { count: status.auditFallbackCount }));
      }
      if (status.beforeTokens) {
        const before = formatTokens(status.beforeTokens);
        const current = status.currentTokens ? formatTokens(status.currentTokens) : '';
        let tok = current && status.currentTokens !== status.beforeTokens
          ? formatTemplate(tr('tokenDelta'), { before, current })
          : formatTemplate(tr('tokenSingle'), { before });
        if (status.targetTokens) {
          tok += ` / ${formatTemplate(tr('tokenTarget'), { target: formatTokens(status.targetTokens) })}`;
        }
        items.push(tok);
      }
      if (status.maskedCount > 0) {
        items.push(
          status.maskedTokensSaved > 0
            ? formatTemplate(tr('maskedSaved'), { count: status.maskedCount, saved: formatTokens(status.maskedTokensSaved) })
            : formatTemplate(tr('maskedCount'), { count: status.maskedCount }),
        );
      }
      items.push(...buildAuxAndReinjectTelemetry(tr, status));
      if (status.stream) {
        const chars = status.stream.textChars + status.stream.reasoningChars;
        if (chars > 0) {
          items.push(formatTemplate(tr('streamReceiving'), { chars }));
        } else if (status.stream.chunks > 0) {
          items.push(formatTemplate(tr('streamChunks'), { chunks: status.stream.chunks }));
        } else {
          items.push(tr('streamWaiting'));
        }
        if (status.stream.firstChunkMs !== null && status.stream.firstChunkMs > 0) {
          items.push(formatTemplate(tr('streamFirstChunk'), { ms: formatStreamMs(status.stream.firstChunkMs) }));
        }
        if (status.stream.idleMs !== null && status.stream.idleMs >= 3000) {
          items.push(formatTemplate(tr('streamIdle'), { ms: formatStreamMs(status.stream.idleMs) }));
        }
      }
      return items;
    }

    function buildBiliSummary(tr, bili) {
      const parts = [];
      const variant = variantLabelFor(tr, bili.variant);
      if (variant) parts.push(variant);
      if (bili.foldBlockCount > 0) parts.push(formatTemplate(tr('biliFoldBlocks'), { count: bili.foldBlockCount }));
      if (bili.biliToolCount > 0) parts.push(formatTemplate(tr('biliToolCalls'), { count: bili.biliToolCount }));
      if (bili.hasBrokenToolPairing) parts.push(tr('biliBrokenPairing'));
      return parts.join(' · ');
    }

    const compactButtonStyle = {
      borderWidth: 1,
      borderStyle: 'solid',
      borderColor: TOKEN_BORDER_2,
      borderRadius: 5,
      padding: '3px 8px',
      fontSize: 11,
      lineHeight: 1.35,
      fontFamily: 'inherit',
      cursor: 'pointer',
      background: TOKEN_SECONDARY_BG,
      color: TOKEN_TEXT_PRIMARY,
      whiteSpace: 'nowrap',
    };
    const compactPrimaryButtonStyle = {
      ...compactButtonStyle,
      background: TOKEN_PRIMARY_BG,
      borderColor: 'transparent',
      color: TOKEN_PRIMARY_FG,
    };
    const compactMicroButtonStyle = {
      ...compactButtonStyle,
      padding: '1px 6px',
      flexShrink: 0,
    };
    const compactSelectStyle = {
      borderWidth: 1,
      borderStyle: 'solid',
      borderColor: TOKEN_BORDER_2,
      borderRadius: 5,
      padding: '2px 6px',
      fontSize: 11,
      lineHeight: 1.35,
      fontFamily: 'inherit',
      background: TOKEN_SURFACE_2,
      color: TOKEN_TEXT_PRIMARY,
      maxWidth: 210,
    };
    const compactDismissButtonStyle = {
      border: 'none',
      background: 'transparent',
      color: TOKEN_TEXT_SECONDARY,
      cursor: 'pointer',
      padding: '0 4px',
      fontSize: 14,
      lineHeight: 1,
    };
    const codePathStyle = {
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize: 11,
      padding: '1px 5px',
      borderRadius: 4,
      background: TOKEN_SURFACE_2,
      color: TOKEN_TEXT_SECONDARY,
      display: 'inline-block',
      maxWidth: 180,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
      verticalAlign: 'bottom',
      userSelect: 'all',
    };
    const dividerStyle = {
      borderTop: `1px solid ${TOKEN_BORDER_1}`,
      paddingTop: 5,
    };

    function disabledStyle(baseStyle, disabled) {
      return disabled ? { ...baseStyle, opacity: 0.55, cursor: 'not-allowed' } : baseStyle;
    }

    function statusDotStyle(background) {
      return {
        display: 'inline-block',
        width: 7,
        height: 7,
        borderRadius: '50%',
        flexShrink: 0,
        background,
      };
    }

    function pillStyle(color = TOKEN_TEXT_SECONDARY, extra) {
      return {
        fontSize: 11,
        padding: '0 6px',
        borderRadius: 999,
        background: TOKEN_SURFACE_2,
        color,
        ...(extra ?? {}),
      };
    }

    function sectionRowStyle(hasPrev, extra) {
      return {
        ...(hasPrev ? dividerStyle : {}),
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        ...(extra ?? {}),
      };
    }

    const confirmBannerStyle = {
      display: 'flex',
      alignItems: 'center',
      gap: 6,
      flexWrap: 'wrap',
      padding: '5px 8px',
      borderRadius: 6,
      border: '1px solid rgba(217, 119, 6, 0.35)',
      background: 'rgba(217, 119, 6, 0.08)',
    };

    function renderInlineConfirmBar({
      confirmKey,
      hintText,
      confirmText,
      cancelText,
      disabled,
      onConfirm,
      onCancel,
    }) {
      return h('div', { 'data-confirm': confirmKey, style: confirmBannerStyle },
        h('span', { style: { flex: 1, minWidth: 180, fontSize: 11, color: TOKEN_TEXT_PRIMARY } }, hintText),
        h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
          h('button', {
            type: 'button',
            'data-action': `${confirmKey}-confirm`,
            disabled,
            style: compactPrimaryButtonStyle,
            onClick: onConfirm,
          }, confirmText),
          h('button', {
            type: 'button',
            'data-action': `${confirmKey}-cancel`,
            disabled,
            style: compactButtonStyle,
            onClick: onCancel,
          }, cancelText),
        ),
      );
    }

    function renderModalPortal(modalNode) {
      try {
        if (typeof document !== 'undefined' && document?.body) {
          const rd = require('react-dom');
          if (typeof rd?.createPortal === 'function') {
            return rd.createPortal(modalNode, document.body);
          }
        }
      } catch {
        // Fallback inline when react-dom or document.body is unavailable in headless mocks.
      }
      return modalNode;
    }

    function renderConflictBannerAndModal({
      tr,
      biliConflict,
      biliConflictKey,
      showBiliConflictModal,
      onReopen,
      onDismissModal,
    }) {
      const conflictAccent = biliConflict.activePlugin ? TOKEN_TEXT_ERROR : TOKEN_TEXT_WARNING;
      const signalList = Array.isArray(biliConflict.signals) && biliConflict.signals.length > 0
        ? biliConflict.signals.join(', ')
        : biliConflict.kind;
      const nodes = [
        h('div', {
          key: 'bili-conflict-banner',
          role: 'alert',
          'data-bili-conflict-banner': biliConflict.kind,
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            flexWrap: 'wrap',
            padding: '5px 8px',
            borderRadius: 6,
            border: `1px solid ${conflictAccent}`,
            background: TOKEN_SURFACE_2,
          },
        },
          h('span', { 'aria-hidden': 'true', style: statusDotStyle(conflictAccent) }),
          h('span', { style: { flex: 1, minWidth: 180, fontWeight: 600, color: conflictAccent } },
            tr(biliConflictTitleKey(biliConflict.kind))),
          h('span', { style: { flex: '1 1 100%', fontSize: 11, color: TOKEN_TEXT_SECONDARY } },
            tr('biliConflictBannerText')),
          h('button', {
            type: 'button',
            'data-action': 'reopen-bili-conflict-modal',
            'data-bili-conflict-reopen': 'true',
            style: compactPrimaryButtonStyle,
            onClick: onReopen,
          }, tr('biliConflictReopen')),
        ),
      ];
      if (showBiliConflictModal) {
        nodes.push(renderModalPortal(
          h('div', {
            key: 'bili-conflict-modal',
            role: 'alertdialog',
            'aria-modal': 'true',
            'data-bili-conflict-modal': biliConflict.kind,
            style: {
              position: 'fixed',
              inset: 0,
              zIndex: 9999,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 16,
              background: 'rgba(15, 23, 42, 0.56)',
            },
          },
            h('div', {
              style: {
                width: '100%',
                maxWidth: 520,
                boxSizing: 'border-box',
                borderRadius: 10,
                border: `1px solid ${conflictAccent}`,
                borderLeft: `4px solid ${conflictAccent}`,
                background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
                color: TOKEN_TEXT_PRIMARY,
                padding: '14px 16px',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                boxShadow: '0 12px 32px rgba(0, 0, 0, 0.32)',
              },
            },
              h('div', { style: { fontSize: 14, fontWeight: 700, color: conflictAccent } },
                tr(biliConflictTitleKey(biliConflict.kind))),
              h('p', { style: { margin: 0, fontSize: 12, lineHeight: 1.45, color: TOKEN_TEXT_PRIMARY } },
                tr('biliConflictBody')),
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, lineHeight: 1.45, color: TOKEN_TEXT_PRIMARY } },
                h('div', { key: 's1' }, tr('biliConflictStep1')),
                h('div', { key: 's2' }, tr('biliConflictStep2')),
                h('div', { key: 's3', style: { fontWeight: 600 } }, tr('biliConflictStep3')),
                h('div', { key: 's4', style: { color: TOKEN_TEXT_SECONDARY } }, tr('biliConflictStep4')),
              ),
              h('div', { style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: 'tabular-nums' } },
                formatTemplate(tr('biliConflictSignal'), { signals: signalList })),
              h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 } },
                h('button', {
                  type: 'button',
                  'data-action': 'dismiss-bili-conflict-modal',
                  'data-bili-conflict-dismiss': 'true',
                  style: compactPrimaryButtonStyle,
                  onClick: () => onDismissModal(biliConflictKey),
                }, tr('biliConflictDismiss')),
              ),
            ),
          ),
        ));
      }
      return nodes;
    }

    function renderActiveProgressSection({
      tr,
      status,
      activePhase,
      progressPercent,
      indeterminateStep,
      telemetryItems,
      cancelBusy,
      onCancel,
    }) {
      const rawTranslatedKey = status.active && status.messageKey ? tr(status.messageKey) : '';
      const hasTranslatedKey = Boolean(rawTranslatedKey && rawTranslatedKey !== status.messageKey);
      const translatedKey = hasTranslatedKey && status.messageParams
        ? formatTemplate(rawTranslatedKey, status.messageParams)
        : rawTranslatedKey;
      const headerText = status.active
        ? (hasTranslatedKey ? translatedKey : (status.message || phaseLabelFor(tr, activePhase)))
        : phaseLabelFor(tr, activePhase);
      const hasOverallPercent = status.overallPercent !== null;
      const showConcurrencyChip = status.rateLimited === true || (status.concurrency !== null && status.concurrency > 1);
      const concurrencyLabel = status.rateLimited === true
        ? tr('rateLimitedChip')
        : formatTemplate(tr('concurrencyChip'), { count: status.concurrency });
      const indeterminateMargins = ['0%', '22%', '44%', '65%'];
      return h('div', { key: 'progress', 'data-compaction-section': 'progress', style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          h('span', { 'aria-hidden': 'true', style: statusDotStyle(TOKEN_ACCENT) }),
          hasOverallPercent
            ? h('span', {
                'data-overall-percent': String(status.overallPercent),
                style: { fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: TOKEN_ACCENT },
              }, formatTemplate(tr('overallProgress'), { percent: status.overallPercent }))
            : progressPercent !== null
              ? h('span', {
                  'data-progress-percent': String(progressPercent),
                  style: { fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: TOKEN_ACCENT },
                }, `${progressPercent}%`)
              : null,
          hasOverallPercent || progressPercent !== null
            ? h('span', { 'aria-hidden': 'true', style: { color: TOKEN_TEXT_SECONDARY } }, '·')
            : null,
          h('span', { style: { fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, headerText),
          status.summaryModel
            ? h('span', { 'data-summary-model': status.summaryModel, style: pillStyle() }, status.summaryModel)
            : null,
          showConcurrencyChip
            ? h('span', {
                'data-compaction-concurrency': status.rateLimited ? 'rate-limited' : String(status.concurrency),
                title: status.activeWorkers !== null && status.concurrency !== null
                  ? `${status.activeWorkers}/${status.concurrency}`
                  : undefined,
                style: pillStyle(status.rateLimited ? TOKEN_TEXT_WARNING : TOKEN_TEXT_SECONDARY, { fontVariantNumeric: 'tabular-nums' }),
              }, concurrencyLabel)
            : null,
          h('span', {
            'data-compaction-elapsed': 'true',
            style: { marginLeft: 'auto', fontSize: 11, fontVariantNumeric: 'tabular-nums', color: TOKEN_TEXT_SECONDARY },
          }, formatElapsed(status.elapsedMs)),
          status.cancellable === true
            ? h('button', {
                type: 'button',
                'data-action': 'cancel-compaction',
                disabled: cancelBusy,
                style: disabledStyle(compactMicroButtonStyle, cancelBusy),
                onClick: onCancel,
              }, cancelBusy ? tr('pausing') : tr('pause'))
            : null,
        ),
        h('div', {
          role: 'progressbar',
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          ...(progressPercent === null ? {} : { 'aria-valuenow': progressPercent }),
          'data-progress-mode': progressPercent === null ? 'indeterminate' : 'determinate',
          style: { width: '100%', height: 4, borderRadius: 999, overflow: 'hidden', background: TOKEN_BORDER_1 },
        },
          h('div', {
            style: progressPercent === null
              ? {
                  width: '35%',
                  height: '100%',
                  borderRadius: 999,
                  marginLeft: indeterminateMargins[indeterminateStep],
                  background: TOKEN_ACCENT,
                  transition: 'margin-left 450ms ease',
                }
              : {
                  width: `${progressPercent}%`,
                  height: '100%',
                  borderRadius: 999,
                  background: TOKEN_ACCENT,
                  transition: 'width 250ms ease',
                },
          }),
        ),
        telemetryItems.length > 0
          ? h('div', {
              'data-compaction-telemetry': 'true',
              ...(status.retryReasonCode ? { 'data-retry-reason': status.retryReasonCode } : {}),
              style: { fontSize: 11, lineHeight: 1.35, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: 'tabular-nums' },
            }, telemetryItems.join(' · '))
          : null,
      );
    }

    function renderTerminalSection({ tr, hasPrev, actionError, status, settledTelemetryItems = [], onDismiss }) {
      const isErr = actionError !== null || status.phase === 'error';
      const errMessage = actionError ?? status.error?.message ?? status.message ?? tr('errorFallback');
      const doneDelta = status.beforeTokens && status.currentTokens
        ? ` (${formatTemplate(tr('tokenDelta'), { before: formatTokens(status.beforeTokens), current: formatTokens(status.currentTokens) })})`
        : '';
      const doneElapsed = status.elapsedMs > 0 ? ` · ${formatElapsed(status.elapsedMs)}` : '';
      const doneLabel = status.trigger === 'migration' ? tr('biliConvertDone') : (status.message || tr('doneSummary'));
      const dismissBtn = h('button', {
        type: 'button',
        'data-action': 'dismiss-terminal',
        'aria-label': tr('dismiss'),
        title: tr('dismiss'),
        style: compactDismissButtonStyle,
        onClick: onDismiss,
      }, '×');
      const leadSpan = h('span', {
        style: { flex: 1, minWidth: 0, wordBreak: 'break-word', color: isErr ? TOKEN_TEXT_ERROR : TOKEN_TEXT_SUCCESS },
      }, isErr ? errMessage : `${doneLabel}${doneDelta}${doneElapsed}`);
      if (!isErr && settledTelemetryItems.length > 0) {
        return h('div', {
          key: 'terminal',
          'data-compaction-section': 'done',
          style: sectionRowStyle(hasPrev, { gap: 3 }),
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } }, leadSpan, dismissBtn),
          h('div', {
            'data-compaction-telemetry': 'true',
            style: { fontSize: 11, lineHeight: 1.35, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: 'tabular-nums' },
          }, settledTelemetryItems.join(' · ')),
        );
      }
      return h('div', {
        key: 'terminal',
        'data-compaction-section': isErr ? 'error' : 'done',
        style: { ...(hasPrev ? dividerStyle : {}), display: 'flex', alignItems: 'center', gap: 6 },
      }, leadSpan, dismissBtn);
    }

    function renderBreakerSection({
      tr,
      hasPrev,
      isBypassedActive,
      pressureBreakerAction,
      status,
      actionBusy,
      copiedDiagnostic,
      confirmAction,
      onToggleBypassConfirm,
      onRetry,
      onBypass,
      onCancelConfirm,
      onCopyDiagnostic,
    }) {
      const breakerBusy = actionBusy !== null;
      const canConfirmBypass = !isBypassedActive && pressureBreakerAction !== 'block' && status.breakerBypassed !== true;
      const canRestoreBlock = isBypassedActive && pressureBreakerAction === 'confirm' && status.breakerBypassed === true;
      const details = [
        status.lastFailureCode ? formatTemplate(tr('breakerFailureCode'), { code: status.lastFailureCode }) : null,
        status.lastDiagnosticId ? formatTemplate(tr('breakerDiagnosticId'), { id: status.lastDiagnosticId }) : null,
      ].filter(Boolean);
      const linkStyle = { ...compactButtonStyle, textDecoration: 'none', display: 'inline-flex', alignItems: 'center' };
      return h('div', {
        key: 'breaker',
        'data-breaker-banner': isBypassedActive ? 'bypassed' : 'blocked',
        style: sectionRowStyle(hasPrev, {
          padding: '6px 8px',
          borderRadius: 6,
          border: isBypassedActive ? '1px solid rgba(217, 119, 6, 0.4)' : '1px solid rgba(220, 38, 38, 0.38)',
          background: isBypassedActive ? 'rgba(217, 119, 6, 0.08)' : 'rgba(220, 38, 38, 0.07)',
        }),
      },
        h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 6, flexWrap: 'wrap' } },
          h('div', { style: { flex: 1, minWidth: 160, display: 'flex', flexDirection: 'column', gap: 2 } },
            h('div', { style: { fontWeight: 600, color: isBypassedActive ? TOKEN_TEXT_WARNING : TOKEN_TEXT_ERROR } },
              isBypassedActive ? tr('breakerBypassedTitle') : tr('breakerBlockedTitle')),
            details.length > 0
              ? h('div', {
                  'data-breaker-meta': 'true',
                  style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: 'tabular-nums' },
                }, details.join(' · '))
              : null,
            h('div', { 'data-breaker-billing-warning': 'true', style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY } },
              tr('breakerBillingWarning')),
          ),
        ),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          h('button', {
            type: 'button',
            'data-action': 'retry-compaction',
            disabled: breakerBusy,
            style: disabledStyle(compactPrimaryButtonStyle, breakerBusy),
            onClick: onRetry,
          }, actionBusy === 'retrying' ? tr('breakerRetrying') : (isBypassedActive ? tr('breakerRetryBypassed') : tr('breakerRetry'))),
          canConfirmBypass
            ? h('button', {
                type: 'button',
                'data-action': 'bypass-breaker',
                disabled: breakerBusy,
                style: disabledStyle(compactButtonStyle, breakerBusy),
                onClick: onToggleBypassConfirm,
              }, tr('breakerBypass'))
            : null,
          canRestoreBlock
            ? h('button', {
                type: 'button',
                'data-action': 'restore-breaker-block',
                disabled: breakerBusy,
                style: disabledStyle(compactButtonStyle, breakerBusy),
                onClick: () => onBypass(false),
              }, tr('breakerRestoreBlock'))
            : null,
          h('button', {
            type: 'button',
            'data-action': 'copy-diagnostic',
            style: compactButtonStyle,
            onClick: onCopyDiagnostic,
          }, copiedDiagnostic ? tr('breakerCopiedDiagnostic') : tr('breakerCopyDiagnostic')),
          h('a', {
            href: ISSUE_REPORT_URL,
            target: '_blank',
            rel: 'noopener noreferrer',
            'data-action': 'report-issue',
            style: linkStyle,
          }, tr('breakerReportIssue')),
        ),
        canConfirmBypass && confirmAction === 'bypass-breaker' && !breakerBusy
          ? renderInlineConfirmBar({
              confirmKey: 'bypass-breaker',
              hintText: tr('breakerBypassConfirmHint'),
              confirmText: tr('breakerBypassConfirm'),
              cancelText: tr('cancel'),
              disabled: breakerBusy,
              onConfirm: () => onBypass(true),
              onCancel: onCancelConfirm,
            })
          : null,
      );
    }

    function renderResumableSection({
      tr,
      hasPrev,
      resumable,
      actionBusy,
      confirmAction,
      onResume,
      onToggleDiscardConfirm,
      onConfirmDiscard,
      onCancelConfirm,
    }) {
      const isMigrationResume = resumable.trigger === 'migration';
      const resumePercent = resumable.overallPercent
        ?? (resumable.initialTotalTokens && resumable.initialTotalTokens > 0 && resumable.completedTokens !== null
          ? clampPercent((resumable.completedTokens / resumable.initialTotalTokens) * 100)
          : 0);
      const resumeDetails = [
        formatTemplate(tr('resumeProgressDetail'), { percent: resumePercent, remaining: resumable.remainingNodes }),
      ];
      if (resumable.status === 'paused_budget') resumeDetails.push(tr('resumePausedBudget'));
      else if (resumable.status === 'paused_failure') resumeDetails.push(tr('resumePausedFailure'));
      if (resumable.canAutoResume === true) resumeDetails.push(tr('resumeAutoHint'));
      const resumeBusy = actionBusy !== null;
      return h('div', {
        key: 'resumable',
        'data-compaction-resumable': resumable.jobId,
        style: sectionRowStyle(hasPrev),
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          h('div', { style: { flex: 1, minWidth: 140, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
            h('span', { 'aria-hidden': 'true', style: statusDotStyle(TOKEN_TEXT_WARNING) }),
            h('span', { style: { fontWeight: 600, color: TOKEN_TEXT_PRIMARY } },
              isMigrationResume ? tr('resumeMigrationTitle') : tr('resumeCompactionTitle')),
            h('span', {
              title: resumable.lastErrorMessage || undefined,
              style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: 'tabular-nums' },
            }, resumeDetails.join(' · ')),
          ),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 } },
            h('button', {
              type: 'button',
              'data-action': 'resume-compaction',
              disabled: resumeBusy,
              style: disabledStyle(compactPrimaryButtonStyle, resumeBusy),
              onClick: onResume,
            }, actionBusy === 'resuming'
              ? tr('resumingAction')
              : (isMigrationResume ? tr('resumeMigrationAction') : tr('resumeCompactionAction'))),
            h('button', {
              type: 'button',
              'data-action': 'discard-resume',
              disabled: resumeBusy,
              style: disabledStyle(compactButtonStyle, resumeBusy),
              onClick: onToggleDiscardConfirm,
            }, actionBusy === 'discarding' ? tr('discardingResume') : tr('discardResume')),
          ),
        ),
        confirmAction === 'discard-resume' && !resumeBusy
          ? renderInlineConfirmBar({
              confirmKey: 'discard-resume',
              hintText: tr('discardResumeConfirmHint'),
              confirmText: tr('discardResumeConfirm'),
              cancelText: tr('cancel'),
              disabled: actionBusy !== null,
              onConfirm: onConfirmDiscard,
              onCancel: onCancelConfirm,
            })
          : null,
      );
    }

    function renderBiliCompatSection({
      tr,
      hasPrev,
      bili,
      isActive,
      actionBusy,
      confirmAction,
      onToggleConvertConfirm,
      onConfirmConvert,
      onCancelConfirm,
    }) {
      const summary = buildBiliSummary(tr, bili);
      const disabledReason = bili.hasOpenTurn
        ? tr('biliWaitOpenTurn')
        : isActive
          ? tr('biliWaitBusy')
          : '';
      const convertDisabled = isActive || bili.hasOpenTurn || bili.canConvert === false;
      return h('div', {
        key: 'bili',
        'data-bili-compat': 'detected',
        style: sectionRowStyle(hasPrev),
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          h('div', { style: { flex: 1, minWidth: 140 } },
            h('span', { style: { fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, tr('biliDetectedTitle')),
            summary ? h('span', { style: { color: TOKEN_TEXT_SECONDARY } }, ` (${summary})`) : null,
            disabledReason
              ? h('span', { style: { marginLeft: 6, fontSize: 11, color: TOKEN_TEXT_SECONDARY } }, disabledReason)
              : null,
          ),
          h('button', {
            type: 'button',
            'data-action': 'bili-convert',
            disabled: convertDisabled,
            style: disabledStyle(compactPrimaryButtonStyle, convertDisabled),
            onClick: onToggleConvertConfirm,
          }, actionBusy === 'migrating' ? tr('biliConverting') : tr('biliConvert')),
        ),
        confirmAction === 'convert' && !convertDisabled
          ? renderInlineConfirmBar({
              confirmKey: 'bili-convert',
              hintText: tr('biliConvertConfirmHint'),
              confirmText: tr('biliConvertConfirm'),
              cancelText: tr('cancel'),
              disabled: actionBusy !== null,
              onConfirm: onConfirmConvert,
              onCancel: onCancelConfirm,
            })
          : null,
      );
    }

    function renderBackupSection({
      tr,
      hasPrev,
      pendingRestore,
      showRestoredBanner,
      restoreResult,
      effectiveBackupId,
      effectiveBackupPath,
      backupItems,
      backup,
      isActive,
      bili,
      status,
      showServerTerminal,
      migrationReceipt,
      actionBusy,
      copiedPath,
      confirmAction,
      onCopyPath,
      onSelectBackup,
      onToggleRestoreConfirm,
      onConfirmRestore,
      onCancelConfirm,
      onDismissRestored,
      onDismissReceipt,
    }) {
      if (pendingRestore) {
        const pendingPath = pendingRestore.backupPath || effectiveBackupPath;
        return h('div', {
          key: 'pending-restore',
          'data-backup-pending-restore': pendingRestore.backupId,
          style: sectionRowStyle(hasPrev, {
            padding: '6px 8px',
            borderRadius: 6,
            border: '1px solid rgba(217, 119, 6, 0.4)',
            background: 'rgba(217, 119, 6, 0.1)',
            gap: 3,
          }),
        },
          h('div', { style: { fontWeight: 600, color: TOKEN_TEXT_WARNING } },
            formatTemplate(tr('backupRestoreArmed'), { id: pendingRestore.backupId })),
          pendingPath
            ? h('div', { style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY, display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' } },
                tr('backupPathLabel'),
                h('code', { 'data-backup-path': 'true', title: pendingPath, style: codePathStyle }, pendingPath),
                h('button', {
                  type: 'button',
                  'data-action': 'copy-backup-path',
                  style: compactMicroButtonStyle,
                  onClick: () => onCopyPath(pendingPath),
                }, copiedPath === pendingPath ? tr('copiedPath') : tr('copyPath')))
            : null,
        );
      }
      if (showRestoredBanner) {
        return h('div', {
          key: 'restored',
          'data-backup-restored': restoreResult.backupId,
          style: { ...(hasPrev ? dividerStyle : {}), display: 'flex', alignItems: 'center', gap: 6 },
        },
          h('span', { style: { flex: 1, color: TOKEN_TEXT_SUCCESS } },
            formatTemplate(tr('backupRestored'), { id: restoreResult.backupId })),
          h('button', {
            type: 'button',
            'data-action': 'dismiss-backup',
            'aria-label': tr('dismiss'),
            title: tr('dismiss'),
            style: compactDismissButtonStyle,
            onClick: onDismissRestored,
          }, '×'),
        );
      }
      const restoreDisabled = isActive || bili?.hasOpenTurn === true;
      const serverOwnsMigrationDone = status.phase === 'done' && status.trigger === 'migration';
      const receiptLead = migrationReceipt && !showServerTerminal && !serverOwnsMigrationDone && !isActive
        ? (migrationReceipt.completed ? tr('biliConvertDone') : tr('biliConvertStarted'))
        : null;
      const sortedBackupItems = backupItems.length > 1
        ? [
            ...backupItems.filter(item => item.isBaseline || item.backupId === backup?.originalBackupId),
            ...backupItems.filter(item => !(item.isBaseline || item.backupId === backup?.originalBackupId)),
          ]
        : backupItems;
      return h('div', {
        key: 'backup-receipt',
        'data-backup-receipt': effectiveBackupId,
        style: sectionRowStyle(hasPrev),
      },
        receiptLead
          ? h('div', { style: { color: TOKEN_TEXT_SUCCESS, fontWeight: 500, fontSize: 11 } }, receiptLead)
          : null,
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          h('div', { style: { flex: 1, minWidth: 140, display: 'flex', alignItems: 'center', gap: 6, overflow: 'hidden' } },
            h('span', {
              title: effectiveBackupPath || effectiveBackupId,
              style: { color: TOKEN_TEXT_PRIMARY, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
            }, formatTemplate(tr('backupSaved'), { id: effectiveBackupId })),
            effectiveBackupPath
              ? h('code', { 'data-backup-path': 'true', title: effectiveBackupPath, style: codePathStyle }, effectiveBackupPath)
              : null,
            effectiveBackupPath
              ? h('button', {
                  type: 'button',
                  'data-action': 'copy-backup-path',
                  style: compactMicroButtonStyle,
                  onClick: () => onCopyPath(effectiveBackupPath),
                }, copiedPath === effectiveBackupPath ? tr('copiedPath') : tr('copyPath'))
              : null,
          ),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 } },
            sortedBackupItems.length > 1
              ? h('select', {
                  'data-backup-select': 'true',
                  'aria-label': tr('backupSelectLabel'),
                  disabled: restoreDisabled,
                  value: effectiveBackupId,
                  style: disabledStyle(compactSelectStyle, restoreDisabled),
                  onChange: onSelectBackup,
                }, sortedBackupItems.map(item =>
                  h('option', { key: item.backupId, value: item.backupId },
                    formatBackupOptionLabel(tr, item, backup?.originalBackupId)),
                ))
              : null,
            h('button', {
              type: 'button',
              'data-action': 'backup-restore',
              disabled: restoreDisabled,
              style: disabledStyle(compactButtonStyle, restoreDisabled),
              onClick: onToggleRestoreConfirm,
            }, actionBusy === 'restoring' ? tr('backupRestoring') : tr('backupRestore')),
            !isActive
              ? h('button', {
                  type: 'button',
                  'data-action': 'dismiss-backup',
                  'aria-label': tr('dismiss'),
                  title: tr('dismiss'),
                  style: compactDismissButtonStyle,
                  onClick: onDismissReceipt,
                }, '×')
              : null,
          ),
        ),
        confirmAction === 'restore' && !restoreDisabled
          ? renderInlineConfirmBar({
              confirmKey: 'backup-restore',
              hintText: formatTemplate(tr('backupRestoreConfirmHint'), { id: effectiveBackupId }),
              confirmText: tr('backupRestoreConfirm'),
              cancelText: tr('cancel'),
              disabled: actionBusy !== null,
              onConfirm: () => onConfirmRestore(effectiveBackupId),
              onCancel: onCancelConfirm,
            })
          : null,
      );
    }

    function renderArchiveWarningSection({ tr, hasPrev, archiveWarning, onDismiss }) {
      return h('div', {
        key: 'archive-warning',
        'data-archive-warning': 'true',
        style: sectionRowStyle(hasPrev, {
          gap: 3,
          padding: '6px 8px',
          borderRadius: 6,
          border: '1px solid rgba(217, 119, 6, 0.35)',
          background: 'rgba(217, 119, 6, 0.08)',
        }),
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          h('span', { style: { flex: 1, minWidth: 160, fontWeight: 600, fontSize: 12, color: TOKEN_TEXT_WARNING } },
            tr('archiveWarnDockTitle')),
          h('button', {
            type: 'button',
            'data-action': 'dismiss-archive-warning',
            'aria-label': tr('dismiss'),
            title: tr('dismiss'),
            style: compactDismissButtonStyle,
            onClick: onDismiss,
          }, '×'),
        ),
        h('div', { style: { fontSize: 11, color: TOKEN_TEXT_PRIMARY, lineHeight: 1.4 } },
          formatTemplate(tr('archiveWarnDockDetail'), {
            total: formatBytes(archiveWarning.totalBytes),
            warn: formatBytes(archiveWarning.warnBytes),
          })),
        h('div', { style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY, lineHeight: 1.35 } },
          tr('archiveWarnDockNoAutoDelete')),
      );
    }

    async function copyTextToClipboard(text) {
      if (!text) return false;
      try {
        const clipboard = globalThis.navigator?.clipboard;
        if (clipboard && typeof clipboard.writeText === 'function') {
          await clipboard.writeText(text);
          return true;
        }
      } catch {
        // Clipboard access may be unavailable or denied; ignore cleanly.
      }
      return false;
    }

    function deriveProgressCardView({
      status,
      actionBusy,
      actionError,
      dismissedKey,
      dismissedBackupKey,
      biliModalDismissedKey,
      archiveWarnDismissedKey,
      slowNudgeDismissed,
      migrationReceipt,
      restoreResult,
      selectedBackupId,
    }) {
      const bili = status.bili;
      const backup = status.backup;
      const resumable = status.resumable;
      const isActive =
        status.active === true ||
        (actionBusy !== null && actionBusy !== 'discarding' && actionBusy !== 'bypassing');
      const pressureBreakerAction = status.pressureBreakerAction || 'confirm';
      const isBypassedActive =
        pressureBreakerAction === 'degrade' ||
        (pressureBreakerAction === 'confirm' && status.breakerBypassed === true);
      const showBreakerRow = !isActive && status.stopped === true;
      const showResumeRow = !isActive && resumable !== null;
      // STRICT visibility gate: bili conversion UI renders ONLY when detected === true,
      // and is suppressed when a resumable migration checkpoint is already shown.
      const showBiliRow = bili?.detected === true && !(showResumeRow && resumable?.trigger === 'migration');

      const terminalKey = !isActive && (status.phase === 'done' || status.phase === 'error')
        ? `${status.runId ?? ''}:${status.phase}:${status.finishedAt ?? status.seq}`
        : '';
      const showServerTerminal = terminalKey !== '' && dismissedKey !== terminalKey;
      const showTerminalRow = showServerTerminal || actionError !== null;
      const showEngineInactiveRow = status.engineActive === false;
      const hasSettledTelemetry = Boolean(
        !isActive &&
        (!terminalKey || showServerTerminal) &&
        (
          (status.auxCacheReadTokens ?? 0) > 0 ||
          (status.auxReasoningTokens ?? 0) > 0 ||
          (status.reinjectBytes ?? 0) > 0 ||
          (status.maskedCount ?? 0) > 0 ||
          (status.auditFallbackCount ?? 0) > 0
        ),
      );

      const pendingRestore = backup?.pendingRestore
        ?? (restoreResult?.requiresReopen ? restoreResult : null);
      const showRestoredBanner = !pendingRestore && restoreResult !== null && restoreResult.status === 'restored';

      const backupItems = Array.isArray(backup?.items) ? backup.items : [];
      const serverDefaultBackupId = backup?.originalBackupId ?? backup?.latestBackupId ?? null;
      const defaultBackupId = serverDefaultBackupId ?? migrationReceipt?.backupId ?? null;
      const backupReceiptKey = defaultBackupId
        ? `${backup?.count ?? 1}:${backup?.originalBackupId ?? ''}:${backup?.latestBackupId ?? ''}:${migrationReceipt?.backupId ?? ''}`
        : '';
      const backupNotDismissed = backupReceiptKey !== '' && dismissedBackupKey !== backupReceiptKey;
      const hasBackupContext = Boolean(
        defaultBackupId &&
        backupNotDismissed &&
        (
          migrationReceipt?.backupId ||
          (status.trigger === 'migration' && (isActive || showServerTerminal)) ||
          ((showBiliRow || (showResumeRow && resumable?.trigger === 'migration')) && serverDefaultBackupId) ||
          backupItems.length > 1
        ),
      );
      const validSelectedBackup =
        selectedBackupId &&
        (
          backupItems.some(item => item.backupId === selectedBackupId) ||
          selectedBackupId === backup?.originalBackupId ||
          selectedBackupId === backup?.latestBackupId ||
          selectedBackupId === migrationReceipt?.backupId
        )
          ? selectedBackupId
          : null;
      const effectiveBackupId = hasBackupContext ? (validSelectedBackup ?? defaultBackupId) : null;
      const selectedBackupItem = effectiveBackupId
        ? backupItems.find(item => item.backupId === effectiveBackupId) ?? null
        : null;
      const effectiveBackupPath =
        selectedBackupItem?.backupPath
        ?? (effectiveBackupId && (effectiveBackupId === backup?.originalBackupId || effectiveBackupId === backup?.latestBackupId) ? backup?.backupPath : null)
        ?? (effectiveBackupId && effectiveBackupId === migrationReceipt?.backupId ? migrationReceipt?.backupPath : null)
        ?? backup?.backupPath
        ?? migrationReceipt?.backupPath
        ?? null;
      const showBackupRow = Boolean(pendingRestore || showRestoredBanner || effectiveBackupId);

      const biliConflict = status.biliConflict;
      const showBiliConflict = biliConflict?.detected === true;
      const biliConflictKey = showBiliConflict
        ? `${biliConflict.kind}:${Array.isArray(biliConflict.signals) ? biliConflict.signals.join(',') : ''}:${biliConflict.lastSignalAt ?? ''}`
        : '';
      const showBiliConflictModal = showBiliConflict && biliModalDismissedKey !== biliConflictKey;

      const archiveWarning = status.archiveWarning;
      const archiveWarnKey = archiveWarning
        ? `${archiveWarning.totalBytes}:${archiveWarning.warnBytes}:${archiveWarning.legacyPlainSpanCount}`
        : '';
      const showArchiveWarning = Boolean(archiveWarning && archiveWarnDismissedKey !== archiveWarnKey);

      const sessionMemory = status.sessionMemory;
      const showSessionMemoryRow = Boolean(
        sessionMemory?.enabled &&
        (sessionMemory.updating || sessionMemory.ready || (sessionMemory.callsUsed ?? 0) > 0),
      );
      const slowNudge = status.slowCompactionNudge;
      const showSlowNudgeRow = Boolean(slowNudge && !slowNudgeDismissed && (sessionMemory?.mode ?? 'off') === 'off');

      const activePhase = status.active
        ? status.phase
        : actionBusy === 'migrating'
          ? 'backing_up'
          : actionBusy === 'restoring'
            ? 'restoring'
            : actionBusy === 'resuming'
              ? (resumable?.trigger === 'migration' ? 'migrating' : 'continuing')
              : status.phase;

      const progressAttr = isActive
        ? activePhase
        : showBreakerRow
          ? (isBypassedActive ? 'breaker-bypassed' : 'breaker-blocked')
          : showResumeRow
            ? 'resumable'
            : showBiliRow
              ? 'bili-detected'
              : showBiliConflict
                ? 'bili-conflict'
                : showArchiveWarning
                  ? 'archive-warning'
                  : (hasSettledTelemetry && !terminalKey ? 'telemetry' : status.phase);

      return {
        bili,
        backup,
        resumable,
        isActive,
        pressureBreakerAction,
        isBypassedActive,
        showBreakerRow,
        showResumeRow,
        showBiliRow,
        terminalKey,
        showServerTerminal,
        showTerminalRow,
        showEngineInactiveRow,
        hasSettledTelemetry,
        pendingRestore,
        showRestoredBanner,
        backupItems,
        backupReceiptKey,
        effectiveBackupId,
        effectiveBackupPath,
        showBackupRow,
        biliConflict,
        showBiliConflict,
        biliConflictKey,
        showBiliConflictModal,
        archiveWarning,
        archiveWarnKey,
        showArchiveWarning,
        showSessionMemoryRow,
        sessionMemory,
        slowNudge,
        showSlowNudgeRow,
        activePhase,
        progressAttr,
        progressPercent: isActive ? computeProgressPercent(status) : null,
        indeterminateStep: Math.floor((status.elapsedMs || 0) / 500) % 4,
      };
    }

    function buildProgressCardSections({
      tr,
      view,
      status,
      actionError,
      actionBusy,
      copiedDiagnostic,
      copiedPath,
      confirmAction,
      cancelBusy,
      migrationReceipt,
      restoreResult,
      telemetryItems,
      settledTelemetryItems = [],
      handlers,
    }) {
      const sections = [];
      if (view.showBiliConflict) {
        sections.push(...renderConflictBannerAndModal({
          tr,
          biliConflict: view.biliConflict,
          biliConflictKey: view.biliConflictKey,
          showBiliConflictModal: view.showBiliConflictModal,
          onReopen: handlers.onReopenBiliModal,
          onDismissModal: handlers.onDismissBiliModal,
        }));
      }
      if (view.showEngineInactiveRow) {
        sections.push(
          h('div', {
            key: 'engine-inactive',
            role: 'alert',
            'data-compaction-section': 'engine-inactive',
            'data-engine-inactive': 'true',
            style: sectionRowStyle(sections.length > 0, {
              gap: 3,
              padding: '6px 8px',
              borderRadius: 6,
              border: `1px solid ${TOKEN_TEXT_WARNING}`,
              background: TOKEN_SURFACE_2,
            }),
          },
            h('div', { style: { fontWeight: 600, fontSize: 12, color: TOKEN_TEXT_WARNING } }, tr('engineInactiveTitle')),
            h('div', { style: { fontSize: 11, color: TOKEN_TEXT_PRIMARY, lineHeight: 1.4 } }, tr('engineInactiveBody')),
          ),
        );
      }
      if (view.isActive) {
        sections.push(renderActiveProgressSection({
          tr,
          status,
          activePhase: view.activePhase,
          progressPercent: view.progressPercent,
          indeterminateStep: view.indeterminateStep,
          telemetryItems,
          cancelBusy,
          onCancel: handlers.onCancel,
        }));
      }
      if (view.showTerminalRow) {
        sections.push(renderTerminalSection({
          tr,
          hasPrev: sections.length > 0,
          actionError,
          status,
          settledTelemetryItems,
          onDismiss: handlers.onDismissTerminal,
        }));
      } else if (!view.isActive && !view.terminalKey && settledTelemetryItems.length > 0) {
        sections.push(
          h('div', {
            key: 'settled-telemetry',
            'data-compaction-section': 'telemetry',
            style: { ...(sections.length > 0 ? dividerStyle : {}), display: 'flex', alignItems: 'center', gap: 6 },
          },
            h('div', {
              'data-compaction-telemetry': 'true',
              style: { fontSize: 11, lineHeight: 1.35, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: 'tabular-nums' },
            }, settledTelemetryItems.join(' · ')),
          ),
        );
      }
      if (view.showBreakerRow) {
        sections.push(renderBreakerSection({
          tr,
          hasPrev: sections.length > 0,
          isBypassedActive: view.isBypassedActive,
          pressureBreakerAction: view.pressureBreakerAction,
          status,
          actionBusy,
          copiedDiagnostic,
          confirmAction,
          onToggleBypassConfirm: () => handlers.toggleConfirm('bypass-breaker'),
          onRetry: handlers.onRetry,
          onBypass: handlers.onBypass,
          onCancelConfirm: handlers.onCancelConfirm,
          onCopyDiagnostic: handlers.onCopyDiagnostic,
        }));
      }
      if (view.showResumeRow) {
        sections.push(renderResumableSection({
          tr,
          hasPrev: sections.length > 0,
          resumable: view.resumable,
          actionBusy,
          confirmAction,
          onResume: handlers.onResume,
          onToggleDiscardConfirm: () => handlers.toggleConfirm('discard-resume'),
          onConfirmDiscard: handlers.onConfirmDiscard,
          onCancelConfirm: handlers.onCancelConfirm,
        }));
      }
      if (view.showBiliRow) {
        sections.push(renderBiliCompatSection({
          tr,
          hasPrev: sections.length > 0,
          bili: view.bili,
          isActive: view.isActive,
          actionBusy,
          confirmAction,
          onToggleConvertConfirm: () => handlers.toggleConfirm('convert'),
          onConfirmConvert: handlers.onConfirmConvert,
          onCancelConfirm: handlers.onCancelConfirm,
        }));
      }
      if (view.showBackupRow) {
        sections.push(renderBackupSection({
          tr,
          hasPrev: sections.length > 0,
          pendingRestore: view.pendingRestore,
          showRestoredBanner: view.showRestoredBanner,
          restoreResult,
          effectiveBackupId: view.effectiveBackupId,
          effectiveBackupPath: view.effectiveBackupPath,
          backupItems: view.backupItems,
          backup: view.backup,
          isActive: view.isActive,
          bili: view.bili,
          status,
          showServerTerminal: view.showServerTerminal,
          migrationReceipt,
          actionBusy,
          copiedPath,
          confirmAction,
          onCopyPath: handlers.onCopyPath,
          onSelectBackup: handlers.onSelectBackup,
          onToggleRestoreConfirm: () => handlers.toggleConfirm('restore'),
          onConfirmRestore: handlers.onConfirmRestore,
          onCancelConfirm: handlers.onCancelConfirm,
          onDismissRestored: handlers.onDismissRestored,
          onDismissReceipt: handlers.onDismissReceipt,
        }));
      }
      if (view.showArchiveWarning) {
        sections.push(renderArchiveWarningSection({
          tr,
          hasPrev: sections.length > 0,
          archiveWarning: view.archiveWarning,
          onDismiss: handlers.onDismissArchiveWarning,
        }));
      }
      if (view.showSessionMemoryRow && view.sessionMemory) {
        const sm = view.sessionMemory;
        const smText = sm.updating
          ? formatTemplate(tr('sessionMemoryUpdating'), { used: sm.callsUsed ?? 0, max: sm.maxCalls ?? 0 })
          : sm.ready
            ? formatTemplate(tr('sessionMemoryReady'), { nodes: sm.coveredNodes ?? 0, used: sm.callsUsed ?? 0, max: sm.maxCalls ?? 0 })
            : formatTemplate(tr('sessionMemoryActive'), { used: sm.callsUsed ?? 0, max: sm.maxCalls ?? 0 });
        sections.push(
          h('div', {
            key: 'session-memory',
            'data-compaction-section': 'session-memory',
            style: { ...(sections.length > 0 ? dividerStyle : {}), fontSize: 11, lineHeight: 1.35, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: 'tabular-nums' },
          }, smText),
        );
      }
      if (view.showSlowNudgeRow && view.slowNudge) {
        sections.push(
          h('div', {
            key: 'slow-nudge',
            'data-compaction-section': 'slow-nudge',
            style: {
              ...(sections.length > 0 ? dividerStyle : {}),
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              flexWrap: 'wrap',
              fontSize: 11,
              lineHeight: 1.35,
              color: TOKEN_TEXT_SECONDARY,
            },
          },
            h('span', { style: { flex: 1, minWidth: 180 } },
              formatTemplate(tr('slowNudgeText'), { sec: view.slowNudge.elapsedSec })),
            h('button', {
              type: 'button',
              'data-action': 'enable-session-memory-jit',
              disabled: actionBusy !== null,
              style: disabledStyle(compactPrimaryButtonStyle, actionBusy !== null),
              onClick: handlers.onEnableSlowNudgeJit,
            }, actionBusy === 'enabling-jit' ? tr('slowNudgeEnabling') : tr('slowNudgeEnable')),
            h('button', {
              type: 'button',
              'data-action': 'dismiss-slow-nudge',
              'aria-label': tr('dismiss'),
              title: tr('dismiss'),
              disabled: actionBusy !== null,
              style: compactDismissButtonStyle,
              onClick: handlers.onDismissSlowNudge,
            }, '×'),
          ),
        );
      }
      return sections;
    }

    /**
     * Composer-dock card (`conversation.input.dock`) showing:
     * 1. Live compaction / migration progress (phase, progress bar, wave/chunk/page,
     *    attempt, model, concurrency/rate-limit chip, token delta, masked count,
     *    stream liveness, elapsed timer, and cancellable Pause button).
     * 2. Resumable interrupted compaction / migration banner (Scheme A) with
     *    Continue + 2-step Discard confirmation.
     * 3. Strictly conditional billion-context compatibility conversion row
     *    (rendered ONLY when `status.bili?.detected === true` and not superseded by
     *    a resumable migration checkpoint) with inline 2-step confirmation.
     * 4. Post-conversion backup receipt + copy path + inline 2-step restore + restart banner.
     *
     * Uses adaptive chained `setTimeout` polling (500ms active / 3000ms idle,
     * paused when hidden) over the single `/plugins/dsh-compaction-weave/rpc`
     * route, and ONLY React `{ createElement, useState, useEffect }`.
     */
    function createCompactionProgressCard(boundT) {
      return function CompactionProgressCard(props) {
        const sessionId =
          typeof props?.sessionId === 'string' && props.sessionId
            ? props.sessionId
            : typeof props?.session?.id === 'string' && props.session.id
              ? props.session.id
              : '';
        const [status, setStatus] = React.useState(EMPTY_STATUS);
        const [confirmAction, setConfirmAction] = React.useState(null); // null | 'convert' | 'restore' | 'discard-resume' | 'bypass-breaker'
        const [actionBusy, setActionBusy] = React.useState(null); // null | 'migrating' | 'restoring' | 'resuming' | 'discarding' | 'retrying' | 'bypassing'
        const [cancelBusy, setCancelBusy] = React.useState(false);
        const [copiedPath, setCopiedPath] = React.useState('');
        const [copiedDiagnostic, setCopiedDiagnostic] = React.useState(false);
        const [actionError, setActionError] = React.useState(null);
        const [migrationReceipt, setMigrationReceipt] = React.useState(null);
        const [restoreResult, setRestoreResult] = React.useState(null);
        const [selectedBackupId, setSelectedBackupId] = React.useState(null);
        const [dismissedKey, setDismissedKey] = React.useState('');
        const [dismissedBackupKey, setDismissedBackupKey] = React.useState('');
        const [biliModalDismissedKey, setBiliModalDismissedKey] = React.useState('');
        const [archiveWarnDismissedKey, setArchiveWarnDismissedKey] = React.useState('');
        const [slowNudgeDismissed, setSlowNudgeDismissed] = React.useState(false);
        const [pollNonce, setPollNonce] = React.useState(0);
        const [actionContext] = React.useState({ sessionId, epoch: 0 });
        if (actionContext.sessionId !== sessionId) {
          actionContext.sessionId = sessionId;
          actionContext.epoch += 1;
        }

        React.useEffect(() => {
          setStatus(EMPTY_STATUS);
          setConfirmAction(null);
          setActionBusy(null);
          setCancelBusy(false);
          setCopiedPath('');
          setCopiedDiagnostic(false);
          setActionError(null);
          setMigrationReceipt(null);
          setRestoreResult(null);
          setSelectedBackupId(null);
          setDismissedKey('');
          setDismissedBackupKey('');
          setBiliModalDismissedKey('');
          setArchiveWarnDismissedKey('');
          setSlowNudgeDismissed(false);
          return () => { actionContext.epoch += 1; };
        }, [sessionId]);

        React.useEffect(() => {
          if (!copiedPath) return undefined;
          const timer = setTimeout(() => setCopiedPath(''), 1800);
          return () => clearTimeout(timer);
        }, [copiedPath]);

        React.useEffect(() => {
          if (!copiedDiagnostic) return undefined;
          const timer = setTimeout(() => setCopiedDiagnostic(false), 1800);
          return () => clearTimeout(timer);
        }, [copiedDiagnostic]);

        React.useEffect(() => {
          if (sessionId === '') return undefined;
          let alive = true;
          let timer = null;
          let inFlight = false;
          let lastActive = false;

          const clearTimer = () => {
            if (timer !== null) {
              clearTimeout(timer);
              timer = null;
            }
          };

          const schedule = delayMs => {
            clearTimer();
            if (!alive || isPageHidden()) return;
            timer = setTimeout(() => {
              timer = null;
              void tick();
            }, delayMs);
          };

          const tick = async () => {
            if (!alive || inFlight || isPageHidden()) return;
            inFlight = true;
            try {
              const response = await fetch(RPC_PATH, {
                method: 'POST',
                headers: buildRpcHeaders(),
                credentials: 'same-origin',
                body: JSON.stringify({ method: 'status', params: { sessionId } }),
              });
              const text = await response.text();
              const payload = text === '' ? null : JSON.parse(text);
              if (!alive) return;
              if (payload?.ok === true && payload.value) {
                const next = normalizeStatus(payload.value);
                lastActive = next.active;
                setStatus(previous => (statusChanged(previous, next) ? next : previous));
              }
            } catch {
              // Host unreachable: retain last snapshot instead of flashing.
            } finally {
              inFlight = false;
              if (alive) {
                const busyActive = actionBusy !== null && actionBusy !== 'discarding';
                schedule(lastActive || busyActive ? ACTIVE_POLL_MS : IDLE_POLL_MS);
              }
            }
          };

          const onVisibilityChange = () => {
            if (!alive) return;
            if (isPageHidden()) {
              clearTimer();
            } else {
              clearTimer();
              void tick();
            }
          };

          const doc = globalThis.document;
          if (doc && typeof doc.addEventListener === 'function') {
            doc.addEventListener('visibilitychange', onVisibilityChange);
          }

          void tick();

          return () => {
            alive = false;
            clearTimer();
            if (doc && typeof doc.removeEventListener === 'function') {
              doc.removeEventListener('visibilitychange', onVisibilityChange);
            }
          };
        }, [sessionId, actionBusy, pollNonce]);

        const tr = typeof props?.t === 'function' ? props.t : boundT;
        const view = deriveProgressCardView({
          status,
          actionBusy,
          actionError,
          dismissedKey,
          dismissedBackupKey,
          biliModalDismissedKey,
          archiveWarnDismissedKey,
          slowNudgeDismissed,
          migrationReceipt,
          restoreResult,
          selectedBackupId,
        });
        if (
          !view.isActive &&
          !view.showBreakerRow &&
          !view.showResumeRow &&
          !view.showBiliRow &&
          !view.showTerminalRow &&
          !view.showEngineInactiveRow &&
          !view.hasSettledTelemetry &&
          !view.showBackupRow &&
          !view.showBiliConflict &&
          !view.showArchiveWarning &&
          !view.showSessionMemoryRow &&
          !view.showSlowNudgeRow
        ) {
          return null;
        }

        const telemetryItems = view.isActive ? buildTelemetryItems(tr, status) : [];
        const settledTelemetryItems = !view.isActive && view.hasSettledTelemetry
          ? buildSettledTelemetryItems(tr, status)
          : [];

        async function runDockAction(busyKey, errorKey, task, beforeStart) {
          if (!sessionId || actionBusy !== null) return;
          const epoch = actionContext.epoch;
          const isCurrent = () => actionContext.sessionId === sessionId && actionContext.epoch === epoch;
          setActionBusy(busyKey);
          setConfirmAction(null);
          setActionError(null);
          if (beforeStart) beforeStart();
          try {
            await task(isCurrent);
          } catch (error) {
            if (isCurrent()) setActionError(formatTemplate(tr(errorKey), { error: error?.message ?? String(error) }));
          } finally {
            if (isCurrent()) {
              setActionBusy(null);
              setPollNonce(n => n + 1);
            }
          }
        }

        async function handleCancelCompaction() {
          if (!sessionId || cancelBusy) return;
          const epoch = actionContext.epoch;
          const isCurrent = () => actionContext.sessionId === sessionId && actionContext.epoch === epoch;
          setCancelBusy(true);
          setActionError(null);
          try {
            await rpc('cancel-compaction', { sessionId });
          } catch (error) {
            if (isCurrent()) setActionError(formatTemplate(tr('cancelFailed'), { error: error?.message ?? String(error) }));
          } finally {
            if (isCurrent()) {
              setCancelBusy(false);
              setPollNonce(n => n + 1);
            }
          }
        }

        const handleResumeCompaction = () =>
          runDockAction('resuming', 'resumeFailed', () => rpc('resume-compaction', { sessionId }));
        const handleConfirmDiscardResume = () =>
          runDockAction('discarding', 'discardResumeFailed', () => rpc('discard-resume', { sessionId, confirmDiscard: true }));
        const handleRetryCompaction = () =>
          runDockAction('retrying', 'breakerRetryFailed', () => rpc('retry-compaction', { sessionId }));

        const handleBypassBreaker = (bypass) =>
          runDockAction('bypassing', 'breakerBypassFailed', async isCurrent => {
            const params = bypass
              ? { sessionId, bypass: true, confirmBypass: true }
              : { sessionId, bypass: false };
            const updated = await rpc('bypass-breaker', params);
            if (!isCurrent()) return;
            if (updated && typeof updated === 'object') {
              setStatus(previous => {
                const next = normalizeStatus({ ...previous, ...updated, breaker: updated });
                return statusChanged(previous, next) ? next : previous;
              });
            }
          });

        const handleConfirmConvert = () =>
          runDockAction(
            'migrating',
            'biliConvertFailed',
            async isCurrent => {
              const result = await rpc('bili-migrate', { sessionId, confirmIrreversible: true });
              if (!isCurrent()) return;
              const backupId = typeof result?.backupId === 'string' && result.backupId ? result.backupId : null;
              const backupPath = typeof result?.backupPath === 'string' && result.backupPath ? result.backupPath : null;
              if (backupId || backupPath || result?.accepted) {
                setMigrationReceipt({
                  backupId,
                  backupPath,
                  completed: result?.completed !== false,
                  beforeTokens: positiveInt(result?.beforeTokens),
                  afterTokens: positiveInt(result?.afterTokens),
                });
              }
            },
            () => {
              setRestoreResult(null);
              setSelectedBackupId(null);
              setDismissedBackupKey('');
            },
          );

        const handleConfirmRestore = (backupId) => {
          if (!backupId) return undefined;
          return runDockAction('restoring', 'backupRestoreFailed', async isCurrent => {
            const result = await rpc('backup-restore', { sessionId, backupId, confirmRestore: true });
            if (!isCurrent()) return;
            setRestoreResult({
              status: typeof result?.status === 'string' ? result.status : (result?.requiresReopen ? 'armed' : 'restored'),
              requiresReopen: result?.requiresReopen === true || result?.status === 'armed',
              backupId: typeof result?.backupId === 'string' && result.backupId ? result.backupId : backupId,
              backupPath: typeof result?.backupPath === 'string' ? result.backupPath : view.effectiveBackupPath,
              targetPath: typeof result?.targetPath === 'string' ? result.targetPath : null,
            });
          });
        };

        async function handleCopyPath(path) {
          if (await copyTextToClipboard(path)) setCopiedPath(path);
        }

        async function handleCopyDiagnostic() {
          const text = JSON.stringify({
            pluginVersion: status.pluginVersion ?? null,
            lastFailureCode: status.lastFailureCode ?? null,
            lastDiagnosticId: status.lastDiagnosticId ?? null,
            lastDiagnosticPath: status.lastDiagnosticPath ?? null,
          }, null, 2);
          if (await copyTextToClipboard(text)) setCopiedDiagnostic(true);
        }

        const sections = buildProgressCardSections({
          tr,
          view,
          status,
          actionError,
          actionBusy,
          copiedDiagnostic,
          copiedPath,
          confirmAction,
          cancelBusy,
          migrationReceipt,
          restoreResult,
          telemetryItems,
          settledTelemetryItems,
          handlers: {
            toggleConfirm: key => setConfirmAction(current => (current === key ? null : key)),
            onReopenBiliModal: () => setBiliModalDismissedKey(''),
            onDismissBiliModal: setBiliModalDismissedKey,
            onCancel: () => void handleCancelCompaction(),
            onDismissTerminal: () => {
              setActionError(null);
              if (view.terminalKey) setDismissedKey(view.terminalKey);
            },
            onRetry: () => void handleRetryCompaction(),
            onBypass: bypass => void handleBypassBreaker(bypass),
            onCancelConfirm: () => setConfirmAction(null),
            onCopyDiagnostic: () => void handleCopyDiagnostic(),
            onResume: () => void handleResumeCompaction(),
            onConfirmDiscard: () => void handleConfirmDiscardResume(),
            onConfirmConvert: () => void handleConfirmConvert(),
            onCopyPath: path => void handleCopyPath(path),
            onSelectBackup: event => {
              setSelectedBackupId(event.target.value);
              setConfirmAction(null);
            },
            onConfirmRestore: id => void handleConfirmRestore(id),
            onDismissRestored: () => {
              setRestoreResult(null);
              setMigrationReceipt(null);
            },
            onDismissReceipt: () => {
              setConfirmAction(null);
              setMigrationReceipt(null);
              if (view.backupReceiptKey) setDismissedBackupKey(view.backupReceiptKey);
              if (view.terminalKey) setDismissedKey(view.terminalKey);
            },
            onDismissArchiveWarning: () => setArchiveWarnDismissedKey(view.archiveWarnKey),
            onEnableSlowNudgeJit: () =>
              void runDockAction('enabling-jit', 'error', async isCurrent => {
                await rpc('set', { sessionMemoryMode: 'jit', slowCompactionNudgeDismissed: true });
                if (isCurrent()) setSlowNudgeDismissed(true);
              }),
            onDismissSlowNudge: () => {
              setSlowNudgeDismissed(true);
              void rpc('set', { slowCompactionNudgeDismissed: true }).catch(() => {});
            },
          },
        });

        return h('div', {
          role: 'status',
          'aria-live': 'polite',
          'data-compaction-progress': view.progressAttr,
          style: {
            width: 'calc(100% - 2 * var(--dsh-composer-side-clearance, 16px))',
            maxWidth: 'var(--dsh-composer-card-max-width, 760px)',
            margin: '0 auto',
            alignSelf: 'center',
            boxSizing: 'border-box',
            display: 'flex',
            flexDirection: 'column',
            gap: 5,
            padding: '6px 10px',
            borderRadius: 8,
            border: `1px solid ${TOKEN_BORDER_1}`,
            background: TOKEN_SURFACE_1,
            color: TOKEN_TEXT_PRIMARY,
            fontSize: 12,
            lineHeight: 1.35,
          },
        }, sections);
      };
    }

    const inputStyle = {
      width: '100%',
      boxSizing: 'border-box',
      padding: '5px 8px',
      borderRadius: 6,
      borderWidth: 1,
      borderStyle: 'solid',
      borderColor: TOKEN_BORDER_2,
      background: TOKEN_SURFACE_1,
      color: TOKEN_TEXT_PRIMARY,
      fontSize: 12,
      lineHeight: 1.4,
      fontFamily: 'inherit',
    };
    const labelStyle = {
      display: 'block',
      fontSize: 11,
      fontWeight: 600,
      color: TOKEN_TEXT_SECONDARY,
      lineHeight: 1.3,
      marginBottom: 2,
    };
    const fieldStyle = { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 };
    const row2Style = {
      display: 'grid',
      gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
      gap: 10,
      alignItems: 'start',
    };
    const buttonStyle = {
      borderWidth: 1,
      borderStyle: 'solid',
      borderColor: TOKEN_BORDER_2,
      borderRadius: 6,
      padding: '6px 12px',
      fontSize: 12,
      lineHeight: 1.4,
      fontFamily: 'inherit',
      cursor: 'pointer',
      background: TOKEN_SECONDARY_BG,
      color: TOKEN_TEXT_PRIMARY,
    };
    const primaryStyle = {
      ...buttonStyle,
      background: TOKEN_PRIMARY_BG,
      borderColor: 'transparent',
      color: TOKEN_PRIMARY_FG,
    };
    const mutedStyle = {
      color: TOKEN_TEXT_SECONDARY,
      fontSize: 11,
      lineHeight: 1.35,
      margin: 0,
    };

    const MB = 1024 * 1024;
    const INITIAL_SETTINGS_FORM = Object.freeze({
      provider: '',
      model: '',
      maxTokens: '',
      thresholdRatio: 80,
      minimumReductionRatio: 20,
      retryCount: '2',
      retryDelay: '1',
      summaryTimeout: '180',
      summaryConcurrency: '2',
      summaryReasoningEffort: 'auto',
      summaryCjkTokensPerChar: '0.75',
      idlePreset: '0',
      idleCustomMinutes: '',
      auditBlockOnLoss: true,
      auditCoverageScope: 'recent',
      auditExhaustionPolicy: 'fallback',
      pressureBreakerAction: 'confirm',
      postCompactReinjectEnabled: true,
      postCompactReinjectExcludeGlobs: '',
      postCompactReinjectWorkspaceOverrides: '',
      observationMaskingEnabled: true,
      persistedOutputEnabled: true,
      microcompactEnabled: true,
      sessionMemoryMode: 'jit',
      sessionMemoryMaxCalls: '8',
      contextCollapseEnabled: false,
      snipEnabled: true,
      archiveWarnMb: '512',
      maxVisibleAttachmentMb: '16',
      maxVisibleImagesCount: '24',
      windowFallback: '',
      windowProviderMap: '',
    });

    const TOUCHED_SUBMIT_SPECS = Object.freeze([
      ['auditCoverageScope', 'auditCoverageScope', v => v],
      ['auditExhaustionPolicy', 'auditExhaustionPolicy', v => v],
      ['summaryConcurrency', 'summaryConcurrency', v => Number(v)],
      ['summaryReasoningEffort', 'summaryReasoningEffort', v => v],
      ['summaryCjkTokensPerChar', 'summaryCjkTokensPerChar', v => Math.round(Number(v) * 100) / 100],
      ['pressureBreakerAction', 'pressureBreakerAction', v => v],
      ['postCompactReinjectEnabled', 'postCompactReinjectEnabled', v => Boolean(v)],
      ['postCompactReinjectExcludeGlobs', 'postCompactReinjectExcludeGlobs', v => parseReinjectExcludeGlobsInput(v)],
      ['postCompactReinjectWorkspaceOverrides', 'postCompactReinjectWorkspaceOverrides', v => parseReinjectWorkspaceOverridesInput(v).value ?? {}],
      ['observationMaskingEnabled', 'observationMaskingEnabled', v => Boolean(v)],
      ['persistedOutputEnabled', 'persistedOutputEnabled', v => Boolean(v)],
      ['microcompactEnabled', 'microcompactEnabled', v => Boolean(v)],
      ['sessionMemoryMode', 'sessionMemoryMode', v => v],
      ['sessionMemoryMaxCalls', 'sessionMemoryMaxCallsPerSession', v => Number(v)],
      ['contextCollapseEnabled', 'contextCollapseEnabled', v => Boolean(v)],
      ['snipEnabled', 'snipEnabled', v => Boolean(v)],
      ['archiveWarnMb', 'archiveWarnBytes', v => Number(String(v).trim()) * MB],
      ['maxVisibleAttachmentMb', 'maxVisibleAttachmentBytes', v => Number(String(v).trim()) * MB],
      ['maxVisibleImagesCount', 'maxVisibleImages', v => Number(String(v).trim())],
    ]);

    const POLICY_SELECT_SPECS = Object.freeze([
      {
        key: 'auditBlockOnLoss',
        id: 'weave-audit-block-on-loss',
        labelKey: 'auditBlockOnLoss',
        hintKey: 'auditBlockOnLossHint',
        kind: 'boolean',
        touchedGated: false,
        useHintId: false,
        onKey: 'auditBlockOnLossOn',
        offKey: 'auditBlockOnLossOff',
      },
      {
        key: 'auditCoverageScope',
        id: 'weave-audit-coverage-scope',
        labelKey: 'auditCoverageScope',
        hintKey: 'auditCoverageScopeHint',
        kind: 'enum',
        touchedGated: true,
        useHintId: true,
        values: AUDIT_COVERAGE_SCOPES,
        optionKeys: {
          recent: 'auditCoverageScopeRecent',
          'span-new': 'auditCoverageScopeSpanNew',
          all: 'auditCoverageScopeAll',
        },
      },
      {
        key: 'auditExhaustionPolicy',
        id: 'weave-audit-exhaustion-policy',
        labelKey: 'auditExhaustionPolicy',
        hintKey: 'auditExhaustionPolicyHint',
        kind: 'enum',
        touchedGated: true,
        useHintId: false,
        values: AUDIT_EXHAUSTION_POLICIES,
        optionKeys: { fallback: 'auditExhaustionFallback', block: 'auditExhaustionBlock' },
      },
      {
        key: 'pressureBreakerAction',
        id: 'weave-pressure-breaker-action',
        labelKey: 'pressureBreakerAction',
        hintKey: 'pressureBreakerActionHint',
        kind: 'enum',
        touchedGated: true,
        useHintId: false,
        values: PRESSURE_BREAKER_ACTIONS,
        optionKeys: { confirm: 'pressureBreakerConfirm', degrade: 'pressureBreakerDegrade', block: 'pressureBreakerBlock' },
      },
      {
        key: 'postCompactReinjectEnabled',
        id: 'weave-post-compact-reinject',
        labelKey: 'postCompactReinject',
        hintKey: 'postCompactReinjectHint',
        kind: 'boolean',
        touchedGated: true,
        useHintId: false,
        onKey: 'postCompactReinjectOn',
        offKey: 'postCompactReinjectOff',
      },
      {
        key: 'observationMaskingEnabled',
        id: 'weave-observation-masking',
        labelKey: 'observationMasking',
        hintKey: 'observationMaskingHint',
        kind: 'boolean',
        touchedGated: true,
        useHintId: true,
        onKey: 'observationMaskingOn',
        offKey: 'observationMaskingOff',
      },
      {
        key: 'persistedOutputEnabled',
        id: 'weave-persisted-output',
        labelKey: 'persistedOutput',
        hintKey: 'persistedOutputHint',
        kind: 'boolean',
        touchedGated: true,
        useHintId: true,
        onKey: 'persistedOutputOn',
        offKey: 'persistedOutputOff',
      },
      {
        key: 'microcompactEnabled',
        id: 'weave-microcompact',
        labelKey: 'microcompact',
        hintKey: 'microcompactHint',
        kind: 'boolean',
        touchedGated: true,
        useHintId: true,
        onKey: 'microcompactOn',
        offKey: 'microcompactOff',
      },
      {
        key: 'snipEnabled',
        id: 'weave-snip',
        labelKey: 'snip',
        hintKey: 'snipHint',
        kind: 'boolean',
        touchedGated: true,
        useHintId: true,
        onKey: 'snipOn',
        offKey: 'snipOff',
      },
    ]);

    const ARCHIVE_NUMBER_FIELDS = Object.freeze([
      {
        key: 'archiveWarnMb',
        id: 'weave-archive-warn-mb',
        dataField: 'archiveWarnMb',
        min: 0,
        max: 102400,
        step: 1,
        labelKey: 'archiveWarnMb',
        hintKey: 'archiveWarnMbHint',
        hintId: 'weave-archive-warn-mb-hint',
      },
      {
        key: 'maxVisibleAttachmentMb',
        id: 'weave-max-visible-attachment-mb',
        dataField: 'maxVisibleAttachmentMb',
        min: 0,
        max: 1024,
        step: 1,
        labelKey: 'maxVisibleAttachmentMb',
        hintKey: 'maxVisibleAttachmentMbHint',
        hintId: 'weave-max-visible-attachment-mb-hint',
      },
      {
        key: 'maxVisibleImagesCount',
        id: 'weave-max-visible-images',
        dataField: 'maxVisibleImages',
        min: 0,
        max: 500,
        step: 1,
        labelKey: 'maxVisibleImages',
        hintKey: 'maxVisibleImagesHint',
        hintId: 'weave-max-visible-images-hint',
      },
    ]);

    const CJK_WEIGHT_PRESETS = Object.freeze([
      ['0.75', 'summaryCjkWeight075'],
      ['0.85', 'summaryCjkWeight085'],
      ['1', 'summaryCjkWeight10'],
      ['1.25', 'summaryCjkWeight125'],
    ]);

    const SERVER_SYNC_DEFAULTS = Object.freeze([
      ['observationMaskingEnabled', true],
      ['persistedOutputEnabled', true],
      ['microcompactEnabled', true],
      ['contextCollapseEnabled', false],
      ['snipEnabled', true],
    ]);

    function decodeMbSetting(rawBytes, defaultMb) {
      if (Number.isInteger(rawBytes) && rawBytes >= 0) {
        const mb = rawBytes === 0 ? 0 : Math.max(1, Math.round(rawBytes / MB));
        return { value: String(mb), touched: rawBytes === 0 || rawBytes % MB === 0 };
      }
      return { value: String(defaultMb), touched: false };
    }

    function decodeServerSubset(config) {
      const values = {};
      const touched = {};
      for (const [key, fallback] of SERVER_SYNC_DEFAULTS) {
        const hasVal = typeof config?.[key] === 'boolean';
        values[key] = hasVal ? config[key] : fallback;
        touched[key] = hasVal;
      }
      const hasRawMode = SESSION_MEMORY_MODES.includes(config?.sessionMemoryMode);
      const hasLegacySm = typeof config?.sessionMemoryEnabled === 'boolean';
      values.sessionMemoryMode = hasRawMode
        ? config.sessionMemoryMode
        : (hasLegacySm ? (config.sessionMemoryEnabled ? 'continuous' : 'off') : 'jit');
      touched.sessionMemoryMode = hasRawMode || hasLegacySm;
      const rawCalls = config?.sessionMemoryMaxCallsPerSession;
      const hasCalls = Number.isInteger(rawCalls) && rawCalls >= 1 && rawCalls <= 100;
      values.sessionMemoryMaxCalls = String(hasCalls ? rawCalls : 8);
      touched.sessionMemoryMaxCalls = hasCalls;

      const warnDecoded = decodeMbSetting(config?.archiveWarnBytes, 512);
      values.archiveWarnMb = warnDecoded.value;
      touched.archiveWarnMb = warnDecoded.touched;

      const imgMbDecoded = decodeMbSetting(config?.maxVisibleAttachmentBytes, 16);
      values.maxVisibleAttachmentMb = imgMbDecoded.value;
      touched.maxVisibleAttachmentMb = imgMbDecoded.touched;

      const rawImgCount = config?.maxVisibleImages;
      const hasImgCount = Number.isInteger(rawImgCount) && rawImgCount >= 0 && rawImgCount <= 500;
      values.maxVisibleImagesCount = String(hasImgCount ? rawImgCount : 24);
      touched.maxVisibleImagesCount = hasImgCount;

      const rawCjkWeight = config?.summaryCjkTokensPerChar;
      const hasCjkWeight =
        typeof rawCjkWeight === 'number' &&
        Number.isFinite(rawCjkWeight) &&
        rawCjkWeight >= 0.5 &&
        rawCjkWeight <= 1.5;
      values.summaryCjkTokensPerChar = String(hasCjkWeight ? Math.round(rawCjkWeight * 100) / 100 : 0.75);
      touched.summaryCjkTokensPerChar = hasCjkWeight;

      const hasCoverageScope = AUDIT_COVERAGE_SCOPES.includes(config?.auditCoverageScope);
      values.auditCoverageScope = hasCoverageScope ? config.auditCoverageScope : 'recent';
      touched.auditCoverageScope = hasCoverageScope;

      const hasExcludeGlobs = Array.isArray(config?.postCompactReinjectExcludeGlobs);
      values.postCompactReinjectExcludeGlobs = hasExcludeGlobs
        ? config.postCompactReinjectExcludeGlobs.join('\n')
        : '';
      touched.postCompactReinjectExcludeGlobs = hasExcludeGlobs;

      const rawOverrides = config?.postCompactReinjectWorkspaceOverrides;
      const hasWorkspaceOverrides = Boolean(rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides));
      values.postCompactReinjectWorkspaceOverrides = hasWorkspaceOverrides
        ? Object.entries(rawOverrides).map(([k, v]) => `${k}=${v}`).join('\n')
        : '';
      touched.postCompactReinjectWorkspaceOverrides = hasWorkspaceOverrides;

      const rawWf = config?.windowFallback;
      const hasWf = Number.isInteger(rawWf) && rawWf >= 4096 && rawWf <= 10_000_000;
      values.windowFallback = hasWf ? String(rawWf) : '';
      touched.windowFallback = hasWf;

      const rawWpm = config?.windowProviderMap;
      const hasWpm = Boolean(rawWpm && typeof rawWpm === 'object' && !Array.isArray(rawWpm));
      values.windowProviderMap = hasWpm
        ? Object.entries(rawWpm).map(([k, v]) => `${k}=${v}`).join('\n')
        : '';
      touched.windowProviderMap = hasWpm;

      return { values, touched };
    }

    function isValidProviderMapKeyClient(key) {
      if (typeof key !== 'string' || key.length === 0 || key.length > 160 || key !== key.trim()) return false;
      if (key.endsWith('/*')) {
        const prefix = key.slice(0, -2);
        return prefix.length > 0 && !prefix.startsWith('/') && !prefix.endsWith('/') && !prefix.includes('*');
      }
      return !key.includes('*') && key.includes('/') && !key.startsWith('/') && !key.endsWith('/');
    }

    function parseWindowFallbackInput(rawText) {
      const text = String(rawText ?? '').trim();
      if (text === '') return { ok: true, empty: true, value: null };
      if (!/^\d+$/.test(text)) return { ok: false, empty: false, value: null };
      const n = Number(text);
      if (!Number.isSafeInteger(n) || n < 4096 || n > 10_000_000) return { ok: false, empty: false, value: null };
      return { ok: true, empty: false, value: n };
    }

    function parseWindowProviderMapInput(rawText) {
      const text = String(rawText ?? '').trim();
      if (!text) return { ok: true, empty: true, value: null };
      const out = {};
      const addEntry = (rawKey, rawVal) => {
        if (!isValidProviderMapKeyClient(rawKey)) return false;
        const val = typeof rawVal === 'number'
          ? rawVal
          : (typeof rawVal === 'string' && /^\d+$/.test(rawVal.trim()) ? Number(rawVal.trim()) : NaN);
        if (!Number.isSafeInteger(val) || val < 4096 || val > 10_000_000) return false;
        out[rawKey] = val;
        return true;
      };
      if (text.startsWith('{')) {
        try {
          const parsed = JSON.parse(text);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, empty: false, value: null };
          const entries = Object.entries(parsed);
          if (entries.length > 128) return { ok: false, empty: false, value: null };
          for (const [k, v] of entries) {
            if (!addEntry(k, v)) return { ok: false, empty: false, value: null };
          }
          return Object.keys(out).length === 0 ? { ok: true, empty: true, value: null } : { ok: true, empty: false, value: out };
        } catch {
          return { ok: false, empty: false, value: null };
        }
      }
      const lines = text.split(/[\r\n]+/).map(l => l.trim()).filter(Boolean);
      if (lines.length > 128) return { ok: false, empty: false, value: null };
      for (const line of lines) {
        const eq = line.lastIndexOf('=');
        if (eq <= 0) return { ok: false, empty: false, value: null };
        const rawKey = line.slice(0, eq);
        const rawVal = line.slice(eq + 1);
        if (!addEntry(rawKey, rawVal)) return { ok: false, empty: false, value: null };
      }
      if (Object.keys(out).length > 128) return { ok: false, empty: false, value: null };
      return Object.keys(out).length === 0 ? { ok: true, empty: true, value: null } : { ok: true, empty: false, value: out };
    }

    function parseReinjectExcludeGlobsInput(rawText) {
      const text = String(rawText ?? '');
      if (!text.trim()) return [];
      const seen = new Set();
      const out = [];
      for (const part of text.split(/[\r\n,]+/)) {
        const trimmed = part.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
      }
      return out;
    }

    function parseReinjectWorkspaceOverridesInput(rawText) {
      const text = String(rawText ?? '').trim();
      if (!text) return { ok: true, value: {} };
      const normalizeEntry = (rawKey, rawVal) => {
        if (typeof rawKey !== 'string' || typeof rawVal !== 'boolean' || rawKey.includes('\0')) return null;
        let k = rawKey.trim().replace(/[\\/]+/g, '/');
        if (k.length > 1 && !/^[A-Za-z]:\/$/.test(k)) k = k.replace(/\/+$/, '');
        if (!k || k.length > 512) return null;
        return [k, rawVal];
      };
      const out = {};
      if (text.startsWith('{')) {
        try {
          const parsed = JSON.parse(text);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, value: null };
          const entries = Object.entries(parsed);
          if (entries.length > 64) return { ok: false, value: null };
          for (const [k, v] of entries) {
            const norm = normalizeEntry(k, v);
            if (!norm) return { ok: false, value: null };
            out[norm[0]] = norm[1];
          }
          return { ok: true, value: out };
        } catch {
          return { ok: false, value: null };
        }
      }
      const lines = text.split(/[\r\n]+/).map(l => l.trim()).filter(Boolean);
      if (lines.length > 64) return { ok: false, value: null };
      for (const line of lines) {
        const eq = line.lastIndexOf('=');
        if (eq <= 0) return { ok: false, value: null };
        const rawKey = line.slice(0, eq);
        const rawBool = line.slice(eq + 1).trim().toLowerCase();
        if (rawBool !== 'true' && rawBool !== 'false') return { ok: false, value: null };
        const norm = normalizeEntry(rawKey, rawBool === 'true');
        if (!norm) return { ok: false, value: null };
        out[norm[0]] = norm[1];
      }
      if (Object.keys(out).length > 64) return { ok: false, value: null };
      return { ok: true, value: out };
    }

    function decodeFullLoadedConfig(prevForm, config) {
      const sub = decodeServerSubset(config);
      const idle = String(config?.idleCompactionMinutes ?? 0);
      const isPresetIdle = IDLE_PRESETS.includes(idle);
      const hasExhaustion = AUDIT_EXHAUSTION_POLICIES.includes(config?.auditExhaustionPolicy);
      const hasBreaker = PRESSURE_BREAKER_ACTIONS.includes(config?.pressureBreakerAction);
      const hasReinject = typeof config?.postCompactReinjectEnabled === 'boolean';
      const hasConcurrency = Number.isInteger(config?.summaryConcurrency) && config.summaryConcurrency >= 1 && config.summaryConcurrency <= 6;
      const hasReasoning = SUMMARY_REASONING_EFFORTS.includes(config?.summaryReasoningEffort);

      const nextForm = {
        ...(config ? prevForm : INITIAL_SETTINGS_FORM),
        ...sub.values,
        idlePreset: isPresetIdle ? idle : 'custom',
        idleCustomMinutes: isPresetIdle ? '' : idle,
        auditBlockOnLoss: typeof config?.auditBlockOnLoss === 'boolean' ? config.auditBlockOnLoss : true,
        auditExhaustionPolicy: hasExhaustion ? config.auditExhaustionPolicy : 'fallback',
        pressureBreakerAction: hasBreaker ? config.pressureBreakerAction : 'confirm',
        postCompactReinjectEnabled: hasReinject ? config.postCompactReinjectEnabled : true,
        summaryConcurrency: String(hasConcurrency ? config.summaryConcurrency : 2),
        summaryReasoningEffort: hasReasoning ? config.summaryReasoningEffort : 'auto',
      };
      nextForm.retryCount = String(config?.summaryRetryCount ?? 2);
      nextForm.retryDelay = String((config?.summaryRetryDelayMs ?? 1000) / 1000);
      nextForm.summaryTimeout = String((config?.summaryTimeoutMs ?? 180000) / 1000);
      nextForm.provider = config?.provider ?? '';
      nextForm.model = config?.model ?? '';
      nextForm.maxTokens = config?.maxTokens === null || config?.maxTokens === undefined ? '' : String(config.maxTokens);
      nextForm.loadedThresholdRatio = typeof config?.thresholdRatio === 'number' ? config.thresholdRatio : null;
      nextForm.loadedMinimumReductionRatio = typeof config?.minimumReductionRatio === 'number' ? config.minimumReductionRatio : null;
      nextForm.thresholdRatio = Math.round((nextForm.loadedThresholdRatio ?? 0.8) * 100);
      nextForm.minimumReductionRatio = Math.round((nextForm.loadedMinimumReductionRatio ?? 0.2) * 100);
      const nextTouched = {
        ...sub.touched,
        auditExhaustionPolicy: hasExhaustion,
        pressureBreakerAction: hasBreaker,
        postCompactReinjectEnabled: hasReinject,
        summaryConcurrency: hasConcurrency,
        summaryReasoningEffort: hasReasoning,
      };
      return { form: nextForm, touched: nextTouched };
    }

    function isValidIntFieldText(rawText, min, max, requireDigitsOnly) {
      const text = String(rawText ?? '').trim();
      if (text === '') return false;
      if (requireDigitsOnly && !/^\d+$/.test(text)) return false;
      const n = Number(text);
      return Number.isInteger(n) && n >= min && n <= max;
    }

    function validateSettingsForm(form, clear, t) {
      const idleText = String(form.idlePreset === 'custom' ? form.idleCustomMinutes : form.idlePreset).trim();
      if (
        !isValidIntFieldText(idleText, form.idlePreset === 'custom' ? 1 : 0, MAX_IDLE_COMPACTION_MINUTES, true) ||
        (form.idlePreset !== 'custom' && !IDLE_PRESETS.includes(form.idlePreset))
      ) return t('idleRange');
      if (!isValidIntFieldText(form.retryCount, 0, 4, true)) return t('retryCountRange');
      const retryDelayText = String(form.retryDelay).trim();
      const delay = /^(?:\d+(?:\.\d{1,3})?|\.\d{1,3})$/.test(retryDelayText)
        ? Math.round(Number(retryDelayText) * 1000)
        : NaN;
      if (!Number.isInteger(delay) || delay < 0 || delay > 30000) return t('retryDelayRange');
      const timeoutText = String(form.summaryTimeout).trim();
      const timeout = /^(?:\d+(?:\.\d{1,3})?|\.\d{1,3})$/.test(timeoutText)
        ? Math.round(Number(timeoutText) * 1000)
        : NaN;
      if (timeoutText === '' || !Number.isInteger(timeout) || timeout < 5000 || timeout > 3600000) return t('summaryTimeoutRange');
      if (!isValidIntFieldText(form.summaryConcurrency, 1, 6, true)) return t('concurrencyRange');
      if (!isValidIntFieldText(form.sessionMemoryMaxCalls, 1, 100, true)) return t('sessionMemoryMaxCallsRange');
      if (!isValidIntFieldText(form.archiveWarnMb, 0, 102400, true)) return t('archiveWarnMbRange');
      if (!isValidIntFieldText(form.maxVisibleAttachmentMb, 0, 1024, true)) return t('maxVisibleAttachmentMbRange');
      if (!isValidIntFieldText(form.maxVisibleImagesCount, 0, 500, true)) return t('maxVisibleImagesRange');
      if (!SUMMARY_REASONING_EFFORTS.includes(form.summaryReasoningEffort)) return t('reasoningEffortRange');
      const cjkWeightText = String(form.summaryCjkTokensPerChar ?? '').trim();
      const cjkWeightNum = Number(cjkWeightText);
      if (cjkWeightText === '' || !Number.isFinite(cjkWeightNum) || cjkWeightNum < 0.5 || cjkWeightNum > 1.5) {
        return t('summaryCjkTokensPerCharRange');
      }
      if (!AUDIT_COVERAGE_SCOPES.includes(form.auditCoverageScope)) return t('auditCoverageScopeRange');
      const excludeGlobs = parseReinjectExcludeGlobsInput(form.postCompactReinjectExcludeGlobs);
      if (excludeGlobs.length > 64 || excludeGlobs.some((g) => g.length > 256 || g.includes('\0'))) {
        return t('postCompactReinjectExcludeGlobsRange');
      }
      if (!parseReinjectWorkspaceOverridesInput(form.postCompactReinjectWorkspaceOverrides).ok) {
        return t('postCompactReinjectWorkspaceOverridesRange');
      }
      if (!parseWindowFallbackInput(form.windowFallback).ok) {
        return t('windowFallbackRange');
      }
      if (!parseWindowProviderMapInput(form.windowProviderMap).ok) {
        return t('windowProviderMapRange');
      }
      if (!AUDIT_EXHAUSTION_POLICIES.includes(form.auditExhaustionPolicy)) return t('auditExhaustionPolicyRange');
      if (!PRESSURE_BREAKER_ACTIONS.includes(form.pressureBreakerAction)) return t('pressureBreakerActionRange');
      if (!SESSION_MEMORY_MODES.includes(form.sessionMemoryMode)) return t('sessionMemoryModeRange');
      const p = form.provider.trim();
      const m = form.model.trim();
      if (!clear && (p === '') !== (m === '')) return t('pair');
      if (!Number.isInteger(form.thresholdRatio) || form.thresholdRatio < 50 || form.thresholdRatio > 95) return t('triggerRange');
      if (!Number.isInteger(form.minimumReductionRatio) || form.minimumReductionRatio < 5 || form.minimumReductionRatio > 90) return t('reductionRange');
      const v = form.maxTokens.trim();
      if (!clear && v !== '' && !isValidIntFieldText(v, 1, 1_000_000, true)) return t('badMax');
      return null;
    }

    function buildSettingsRpcParams(form, touched, clear) {
      const thresholdRatio = touched.thresholdRatio ? form.thresholdRatio / 100 : (form.loadedThresholdRatio ?? form.thresholdRatio / 100);
      const minimumReductionRatio = touched.minimumReductionRatio ? form.minimumReductionRatio / 100 : (form.loadedMinimumReductionRatio ?? form.minimumReductionRatio / 100);
      const params = clear
        ? {
            provider: '',
            model: '',
            maxTokens: null,
            ...(touched.thresholdRatio || form.loadedThresholdRatio != null ? { thresholdRatio } : {}),
            ...(touched.minimumReductionRatio || form.loadedMinimumReductionRatio != null ? { minimumReductionRatio } : {}),
          }
        : {
            provider: form.provider.trim(),
            model: form.model.trim(),
            maxTokens: form.maxTokens.trim() === '' ? null : Number(form.maxTokens),
            ...(touched.thresholdRatio || form.loadedThresholdRatio != null ? { thresholdRatio } : {}),
            ...(touched.minimumReductionRatio || form.loadedMinimumReductionRatio != null ? { minimumReductionRatio } : {}),
          };
      if (touched.retryCount) params.summaryRetryCount = Number(form.retryCount);
      if (touched.retryDelay) params.summaryRetryDelayMs = Math.round(Number(String(form.retryDelay).trim()) * 1000);
      if (touched.summaryTimeout) params.summaryTimeoutMs = Math.round(Number(String(form.summaryTimeout).trim()) * 1000);
      if (touched.idlePreset || touched.idleCustomMinutes) {
        params.idleCompactionMinutes = Number(form.idlePreset === 'custom' ? form.idleCustomMinutes : form.idlePreset);
      }
      if (touched.auditBlockOnLoss) params.auditBlockOnLoss = Boolean(form.auditBlockOnLoss);
      for (const [formKey, paramKey, transform] of TOUCHED_SUBMIT_SPECS) {
        if (touched[formKey]) params[paramKey] = transform(form[formKey]);
      }
      if (touched.sessionMemoryMode) {
        params.sessionMemoryEnabled = form.sessionMemoryMode !== 'off';
      }
      const clearKeys = [];
      if (touched.windowFallback) {
        const wf = parseWindowFallbackInput(form.windowFallback);
        if (wf.ok && !wf.empty) params.windowFallback = wf.value;
        else if (wf.ok && wf.empty) clearKeys.push('windowFallback');
      }
      if (touched.windowProviderMap) {
        const wpm = parseWindowProviderMapInput(form.windowProviderMap);
        if (wpm.ok && !wpm.empty) params.windowProviderMap = wpm.value;
        else if (wpm.ok && wpm.empty) clearKeys.push('windowProviderMap');
      }
      if (clearKeys.length > 0) params.clear = clearKeys;
      return params;
    }

    function buildCatalogSelectOptions(catalog, provider, model, maxTokens, t) {
      const providerOptions = [{ value: '', label: t('followSession') }];
      for (const entry of catalog) {
        const id = String(entry?.provider ?? '');
        if (id === '') continue;
        providerOptions.push({ value: id, label: entry.name && entry.name !== id ? `${entry.name} (${id})` : id });
      }
      if (provider && !providerOptions.some(option => option.value === provider)) {
        providerOptions.push({ value: provider, label: `${provider} (${t('notInCatalog')})` });
      }
      const selectedProvider = catalog.find(entry => entry?.provider === provider);
      const modelOptions = [];
      for (const entry of selectedProvider?.models ?? []) {
        const id = String(entry?.id ?? '');
        if (id === '') continue;
        modelOptions.push({ value: id, label: entry.name && entry.name !== id ? `${entry.name} (${id})` : id });
      }
      if (model && !modelOptions.some(option => option.value === model)) {
        modelOptions.push({ value: model, label: `${model} (${t('notInCatalog')})` });
      }
      const maxTokenValues = ['8192', '16384', '32768', '65536', '131072'];
      const maxOptions = [{ value: '', label: t('defaultMax') }, ...maxTokenValues.map(value => ({ value, label: value }))];
      if (maxTokens && !maxOptions.some(option => option.value === maxTokens)) {
        maxOptions.push({ value: maxTokens, label: maxTokens });
      }
      return { providerOptions, modelOptions, maxOptions };
    }

    function renderSelectControl({ id, label, value, options, emptyOption, disabled, describedBy, hint, hintId, onChange }) {
      const children = options.length === 0 && emptyOption
        ? h('option', { value: '' }, emptyOption)
        : options.map(opt => h('option', { key: opt.value, value: opt.value }, opt.label));
      return h('div', { key: id, style: fieldStyle },
        h('label', { style: labelStyle, htmlFor: id }, label),
        h('select', {
          id,
          style: inputStyle,
          value,
          ...(disabled !== undefined ? { disabled } : {}),
          ...(describedBy ? { 'aria-describedby': describedBy } : {}),
          onChange,
        }, children),
        hint ? h('p', { ...(hintId ? { id: hintId } : {}), style: mutedStyle }, hint) : null,
      );
    }

    function renderNumberControl({ id, label, min, max, step = 1, value, dataField, disabled, describedBy, hint, hintId, wrapperOpacity, onChange }) {
      return h('div', { key: id, style: wrapperOpacity === undefined ? fieldStyle : { ...fieldStyle, opacity: wrapperOpacity } },
        h('label', { style: labelStyle, htmlFor: id }, label),
        h('input', {
          id,
          type: 'number',
          min,
          max,
          step,
          ...(dataField ? { 'data-field': dataField } : {}),
          ...(disabled !== undefined ? { disabled } : {}),
          ...(describedBy ? { 'aria-describedby': describedBy } : {}),
          style: inputStyle,
          value,
          onChange,
        }),
        hint ? h('p', { ...(hintId ? { id: hintId } : {}), style: mutedStyle }, hint) : null,
      );
    }

    function renderRangeControl({ id, label, min, max, step = 1, value, hint, onChange }) {
      return h('div', { key: id, style: fieldStyle },
        h('label', { style: labelStyle, htmlFor: id }, label),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h('input', {
            id,
            type: 'range',
            min,
            max,
            step,
            value,
            style: { flex: 1, accentColor: TOKEN_ACCENT },
            'aria-label': label,
            onChange: event => onChange(Number(event.target.value)),
          }),
          h('span', { style: { minWidth: 36, textAlign: 'right', fontSize: 12, fontVariantNumeric: 'tabular-nums', color: TOKEN_TEXT_PRIMARY } }, `${value}%`),
        ),
        h('p', { style: mutedStyle }, hint),
      );
    }

    function renderCheckboxControl({ id, heading, toggleLabel, checked, hint, hintId, minHeight, onChange }) {
      return h('div', { key: id, style: fieldStyle },
        h('span', { style: labelStyle }, heading),
        h('label', {
          htmlFor: id,
          style: { display: 'flex', alignItems: 'center', gap: 6, minHeight, fontSize: 12, color: TOKEN_TEXT_PRIMARY, cursor: 'pointer' },
        },
          h('input', {
            id,
            type: 'checkbox',
            checked: Boolean(checked),
            'aria-describedby': hintId,
            style: { accentColor: TOKEN_ACCENT, margin: 0 },
            onChange: event => {
              const next = typeof event?.target?.checked === 'boolean'
                ? event.target.checked
                : event?.target?.value === true || event?.target?.value === 'true';
              onChange(next);
            },
          }),
          h('span', null, toggleLabel),
        ),
        h('p', { id: hintId, style: mutedStyle }, hint),
      );
    }

    function renderIdleCompactionSection({ t, form, updateField }) {
      const idleControl = renderSelectControl({
        id: 'weave-idle-compaction',
        label: t('idleCompaction'),
        value: form.idlePreset,
        describedBy: 'weave-idle-duration-hint weave-idle-hint weave-idle-trigger-hint',
        options: [
          ...IDLE_PRESETS.map(value => ({ value, label: t(value === '0' ? 'idleOff' : `idle${value}`) })),
          { value: 'custom', label: t('idleCustom') },
        ],
        onChange: event => updateField('idlePreset', event.target.value),
      });
      const idleCustomControl = form.idlePreset === 'custom'
        ? renderNumberControl({
            id: 'weave-idle-custom-minutes',
            label: t('idleCustomMinutes'),
            min: 1,
            max: MAX_IDLE_COMPACTION_MINUTES,
            step: 1,
            value: form.idleCustomMinutes,
            describedBy: 'weave-idle-duration-hint weave-idle-hint weave-idle-trigger-hint',
            onChange: event => updateField('idleCustomMinutes', event.target.value),
          })
        : null;
      const cacheRefs = [
        ['OpenAI', 'https://developers.openai.com/api/docs/guides/prompt-caching'],
        ['Claude', 'https://platform.claude.com/docs/en/build-with-claude/prompt-caching'],
        ['Gemini', 'https://ai.google.dev/gemini-api/docs/caching'],
        ['DeepSeek', 'https://api-docs.deepseek.com/guides/kv_cache/'],
        ['GLM', 'https://docs.bigmodel.cn/cn/guide/capabilities/cache'],
      ];
      return h('div', { style: fieldStyle },
        idleCustomControl ? h('div', { style: row2Style }, idleControl, idleCustomControl) : idleControl,
        h('p', { style: mutedStyle }, t('idleCompactionHint')),
        h('details', { style: { ...mutedStyle, marginTop: 2 } },
          h('summary', { style: { cursor: 'pointer', color: TOKEN_TEXT_SECONDARY } }, t('idleReferences')),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, paddingTop: 4 } },
            h('p', { id: 'weave-idle-duration-hint', style: mutedStyle }, t('idleDurationHint')),
            h('p', { id: 'weave-idle-hint', style: mutedStyle }, t('idleHint')),
            h('p', { id: 'weave-idle-trigger-hint', style: mutedStyle }, t('idleTriggerHint')),
            h('p', { id: 'weave-idle-gpt-hint', style: mutedStyle }, t('idleGptHint')),
            h('p', { style: mutedStyle }, t('idleClaudeHint')),
            h('p', { id: 'weave-idle-cache-hint', style: mutedStyle }, t('idleCacheHint')),
            h('p', { style: mutedStyle },
              cacheRefs.map(([label, href]) =>
                h('a', { key: label, href, target: '_blank', rel: 'noopener noreferrer', style: { marginRight: 10, color: 'inherit' } }, label),
              )),
          ),
        ),
      );
    }

    function renderArchiveStoragePanel({
      t,
      form,
      loading,
      saving,
      archiveStorage,
      archiveBusy,
      archiveFeedback,
      archiveCleanupConfirm,
      setArchiveCleanupConfirm,
      updateTouchedField,
      onCompressLegacy,
      onCleanupOrphans,
    }) {
      const compressDisabled = Boolean(loading || saving || archiveBusy !== null || !archiveStorage || archiveStorage.legacyPlainSpanCount === 0);
      const cleanupDisabled = Boolean(loading || saving || archiveBusy !== null || !archiveStorage || !archiveStorage.orphanProbeAvailable || archiveStorage.orphanSessionCount === 0);
      return h('div', {
        'data-settings-archive-storage': 'true',
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          padding: '10px 12px',
          borderRadius: 6,
          borderWidth: 1,
          borderStyle: 'solid',
          borderColor: TOKEN_BORDER_1,
          background: TOKEN_SURFACE_2,
        },
      },
        h('div', { style: { fontSize: 12, fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, t('archiveStorageTitle')),
        archiveStorage
          ? h('div', { 'data-archive-stats': 'true', style: { ...mutedStyle, fontVariantNumeric: 'tabular-nums' } },
              formatTemplate(t('archiveStorageStats'), {
                total: formatBytes(archiveStorage.totalBytes),
                backup: formatBytes(archiveStorage.backupBytes),
                sessions: archiveStorage.sessionCount,
                legacy: archiveStorage.legacyPlainSpanCount,
              }))
          : null,
        archiveStorage?.warnExceeded === true
          ? h('div', {
              'data-archive-warn-banner': 'true',
              style: { ...confirmBannerStyle, fontSize: 11, lineHeight: 1.4, color: TOKEN_TEXT_WARNING, display: 'block' },
            }, formatTemplate(t('archiveStorageWarnBanner'), { warn: formatBytes(archiveStorage.warnBytes) }))
          : null,
        ...ARCHIVE_NUMBER_FIELDS.map(spec =>
          renderNumberControl({
            id: spec.id,
            label: t(spec.labelKey),
            min: spec.min,
            max: spec.max,
            step: spec.step,
            dataField: spec.dataField,
            value: form[spec.key],
            disabled: loading || saving,
            hint: t(spec.hintKey),
            hintId: spec.hintId,
            onChange: e => updateTouchedField(spec.key, e.target.value),
          }),
        ),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          h('button', {
            type: 'button',
            'data-action': 'archive-compress-legacy',
            disabled: compressDisabled,
            style: disabledStyle(buttonStyle, compressDisabled),
            onClick: onCompressLegacy,
          }, archiveBusy === 'compress' ? t('archiveCompressing') : t('archiveCompressLegacy')),
          h('button', {
            type: 'button',
            'data-action': 'archive-cleanup-orphans',
            disabled: cleanupDisabled,
            style: disabledStyle(buttonStyle, cleanupDisabled),
            onClick: () => setArchiveCleanupConfirm(v => !v),
          }, t('archiveCleanupOrphans')),
        ),
        archiveStorage && !archiveStorage.orphanProbeAvailable
          ? h('p', { 'data-archive-probe-unavailable': 'true', style: mutedStyle }, t('archiveCleanupUnavailable'))
          : null,
        archiveCleanupConfirm && archiveStorage?.orphanProbeAvailable && archiveStorage.orphanSessionCount > 0
          ? h('div', {
              'data-confirm': 'archive-cleanup-orphans',
              style: { ...confirmBannerStyle, flexDirection: 'column', alignItems: 'stretch', padding: '6px 8px' },
            },
              h('span', { style: { fontSize: 11, color: TOKEN_TEXT_PRIMARY, lineHeight: 1.4 } },
                formatTemplate(t('archiveCleanupConfirmHint'), {
                  count: archiveStorage.orphanSessionCount,
                  bytes: formatBytes(archiveStorage.orphanBytes),
                })),
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                h('button', {
                  type: 'button',
                  'data-action': 'archive-cleanup-confirm',
                  disabled: archiveBusy !== null,
                  style: primaryStyle,
                  onClick: onCleanupOrphans,
                }, t('archiveCleanupConfirm')),
                h('button', {
                  type: 'button',
                  'data-action': 'archive-cleanup-cancel',
                  disabled: archiveBusy !== null,
                  style: buttonStyle,
                  onClick: () => setArchiveCleanupConfirm(false),
                }, t('cancel')),
              ),
            )
          : null,
        archiveFeedback
          ? h('p', {
              'data-archive-feedback': archiveFeedback.kind,
              style: {
                margin: 0,
                fontSize: 11,
                lineHeight: 1.4,
                color: archiveFeedback.kind === 'error'
                  ? TOKEN_TEXT_ERROR
                  : archiveFeedback.kind === 'warning'
                    ? TOKEN_TEXT_WARNING
                    : TOKEN_TEXT_SUCCESS,
              },
            }, archiveFeedback.text)
          : null,
      );
    }

    function readPresetFormValue(form, key) {
      if (key === 'thresholdRatio') return form.thresholdRatio / 100;
      if (key === 'minimumReductionRatio') return form.minimumReductionRatio / 100;
      if (key === 'summaryConcurrency') {
        const text = String(form.summaryConcurrency ?? '').trim();
        return /^\d+$/.test(text) ? Number(text) : NaN;
      }
      if (key === 'idleCompactionMinutes') {
        const text = String(form.idlePreset === 'custom' ? form.idleCustomMinutes : form.idlePreset).trim();
        return /^\d+$/.test(text) ? Number(text) : NaN;
      }
      if (key === 'sessionMemoryMaxCallsPerSession') {
        const text = String(form.sessionMemoryMaxCalls ?? '').trim();
        return /^\d+$/.test(text) ? Number(text) : NaN;
      }
      if (key === 'sessionMemoryEnabled') {
        return form.sessionMemoryMode !== 'off';
      }
      return form[key];
    }

    function presetValuesEqual(a, b) {
      if (typeof a === 'number' && typeof b === 'number') {
        return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 1e-6;
      }
      return a === b;
    }

    function detectActivePresetId(form, presets) {
      if (!Array.isArray(presets) || presets.length === 0) return 'custom';
      for (const preset of presets) {
        if (!preset || !preset.values || typeof preset.values !== 'object') continue;
        const entries = Object.entries(preset.values);
        if (entries.length === 0) continue;
        if (entries.every(([key, target]) => presetValuesEqual(readPresetFormValue(form, key), target))) {
          return preset.id;
        }
      }
      return 'custom';
    }

    function formatPresetDiffChip(t, key, value) {
      let display = value;
      if (key === 'thresholdRatio' || key === 'minimumReductionRatio') {
        display = Number.isFinite(value) ? Math.round(value * 100) : '?';
      } else if (typeof value === 'boolean') {
        display = t(value ? 'presetValOn' : 'presetValOff');
      } else if (Number.isNaN(value)) {
        display = '?';
      }
      return formatTemplate(t(`presetField_${key}`), { val: display });
    }

    function renderWindowGovernanceSection({
      t,
      form,
      saving,
      windowStatus,
      inheritedWindowConfig,
      updateTouchedField,
      onClearWindowOverrides,
    }) {
      const inh = inheritedWindowConfig && typeof inheritedWindowConfig === 'object' ? inheritedWindowConfig : {};
      const inhMap =
        inh.windowProviderMap && typeof inh.windowProviderMap === 'object' && !Array.isArray(inh.windowProviderMap)
          ? inh.windowProviderMap
          : {};
      const inhEntries = Object.entries(inhMap);
      const inhFallback = Number.isInteger(inh.windowFallback)
        ? inh.windowFallback
        : (Number.isInteger(inh.defaultWindowFallback) ? inh.defaultWindowFallback : 200000);
      const clampMin = Number.isInteger(inh.windowClampMin)
        ? inh.windowClampMin
        : (Number.isInteger(windowStatus?.windowClampMin) ? windowStatus.windowClampMin : 65536);
      const inheritedLine = inhEntries.length > 0 || Number.isInteger(inh.windowFallback)
        ? formatTemplate(t('windowGovernanceInheritedSummary'), {
            count: inhEntries.length,
            fallback: inhFallback,
            clampMin,
          })
        : formatTemplate(t('windowGovernanceInheritedNone'), {
            fallback: inhFallback,
            clampMin,
          });

      const ws = windowStatus && typeof windowStatus === 'object' ? windowStatus : null;
      const routeText = ws?.provider && ws?.model ? `${ws.provider}/${ws.model}` : (ws?.provider || ws?.model || '—');
      let noticeKind = null;
      let noticeText = '';
      if (ws && (ws.source === 'fallback' || ws.clamped || ws.lookupFailure)) {
        noticeKind = 'warning';
        noticeText = formatTemplate(t('windowNoticeFallback'), {
          route: routeText,
          window: ws.window ?? ws.effectiveWindowFallback ?? inhFallback,
          clampedNote: ws.clamped ? formatTemplate(t('windowClampedSuffix'), { clampMin: ws.windowClampMin ?? clampMin }) : '',
          reason: ws.lookupFailure?.reason ?? 'missing-window',
        });
      } else if (ws && ws.source === 'locked' && ws.window) {
        noticeKind = 'info';
        noticeText = formatTemplate(t('windowNoticeLocked'), {
          route: routeText,
          window: ws.window,
          safetyWindow: ws.safetyWindow ?? ws.window,
        });
      }

      return h('div', {
        'data-window-governance-section': 'true',
        style: {
          border: `1px solid ${TOKEN_BORDER_1}`,
          borderRadius: 8,
          background: TOKEN_SURFACE_2,
          padding: '10px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        },
      },
        h('span', { style: { fontSize: 13, fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, t('windowGovernanceHeading')),
        h('div', {
          'data-window-inherited-panel': 'true',
          style: {
            border: `1px solid ${TOKEN_BORDER_1}`,
            borderRadius: 6,
            padding: '6px 8px',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            fontSize: 12,
          },
        },
          h('span', { style: { fontWeight: 600, color: TOKEN_TEXT_SECONDARY } }, t('windowGovernanceInheritedTitle')),
          h('span', { style: { color: TOKEN_TEXT_PRIMARY, fontVariantNumeric: 'tabular-nums' } }, inheritedLine),
          inhEntries.length > 0
            ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', fontVariantNumeric: 'tabular-nums' } },
                inhEntries.slice(0, 12).map(([k, v]) =>
                  h('span', { key: k, style: pillStyle(TOKEN_TEXT_SECONDARY) }, `${k}=${v}`),
                ),
              )
            : null,
        ),
        noticeText
          ? h('p', {
              'data-window-status-notice': noticeKind,
              style: {
                margin: 0,
                fontSize: 12,
                lineHeight: 1.4,
                color: noticeKind === 'warning' ? TOKEN_TEXT_WARNING : TOKEN_TEXT_SECONDARY,
              },
            }, noticeText)
          : null,
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('span', { style: { fontSize: 12, fontWeight: 600, color: TOKEN_TEXT_SECONDARY } }, t('windowGovernanceOverridesTitle')),
          h('div', { style: fieldStyle },
            h('label', { style: labelStyle, htmlFor: 'weave-window-fallback' }, t('windowFallbackLabel')),
            h('input', {
              id: 'weave-window-fallback',
              type: 'text',
              inputMode: 'numeric',
              placeholder: t('windowFallbackPlaceholder'),
              'aria-describedby': 'weave-window-fallback-hint',
              style: inputStyle,
              value: form.windowFallback,
              disabled: Boolean(saving),
              onChange: event => updateTouchedField('windowFallback', event.target.value),
            }),
            h('p', { id: 'weave-window-fallback-hint', style: mutedStyle }, t('windowFallbackHint')),
          ),
          h('div', { style: fieldStyle },
            h('label', { style: labelStyle, htmlFor: 'weave-window-provider-map' }, t('windowProviderMapLabel')),
            h('textarea', {
              id: 'weave-window-provider-map',
              rows: 3,
              placeholder: t('windowProviderMapPlaceholder'),
              'aria-describedby': 'weave-window-provider-map-hint',
              style: { ...inputStyle, minHeight: 62, resize: 'vertical', fontFamily: 'inherit' },
              value: form.windowProviderMap,
              disabled: Boolean(saving),
              onChange: event => updateTouchedField('windowProviderMap', event.target.value),
            }),
            h('p', { id: 'weave-window-provider-map-hint', style: mutedStyle }, t('windowProviderMapHint')),
          ),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            h('button', {
              id: 'weave-window-clear-overrides',
              type: 'button',
              style: disabledStyle(buttonStyle, Boolean(saving)),
              disabled: Boolean(saving),
              onClick: () => onClearWindowOverrides && onClearWindowOverrides(),
            }, t('windowClearOverrides')),
          ),
        ),
      );
    }

    function renderExperiencePresetsSection({ t, form, presets, saving, onApplyPreset }) {
      if (!Array.isArray(presets) || presets.length === 0) return null;
      const activeId = detectActivePresetId(form, presets);
      const baseline = presets.find(p => p?.id === 'balanced') ?? presets[0];
      const baseValues = baseline?.values && typeof baseline.values === 'object' ? baseline.values : {};
      const activeLabel = activeId === 'custom' ? t('presetCustomLabel') : t(`preset_${activeId}_label`);
      const activePresetObj = presets.find(p => p?.id === activeId) ?? null;

      const diffItems = [];
      for (const [key, baseVal] of Object.entries(baseValues)) {
        if (key === 'sessionMemoryEnabled' && Object.hasOwn(baseValues, 'sessionMemoryMode')) continue;
        const curVal = readPresetFormValue(form, key);
        if (!presetValuesEqual(curVal, baseVal)) {
          diffItems.push({ key, label: formatPresetDiffChip(t, key, curVal) });
        }
      }

      return h('div', {
        'data-settings-presets': 'true',
        'data-preset-active': activeId,
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          padding: '10px 12px',
          borderRadius: 6,
          borderWidth: 1,
          borderStyle: 'solid',
          borderColor: TOKEN_BORDER_1,
          background: TOKEN_SURFACE_2,
        },
      },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('span', { style: { fontSize: 12, fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, t('presetsHeading')),
          h('span', { 'data-preset-badge': activeId, style: pillStyle(activeId === 'custom' ? TOKEN_TEXT_WARNING : TOKEN_ACCENT) },
            formatTemplate(t('presetActiveLabel'), { name: activeLabel })),
        ),
        h('p', { style: mutedStyle }, t('presetsHint')),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 6 } },
          presets.map(preset => {
            const isSelected = activeId === preset.id;
            return h('button', {
              key: preset.id,
              type: 'button',
              'data-preset-id': preset.id,
              'aria-pressed': String(isSelected),
              disabled: Boolean(saving),
              style: {
                ...(isSelected ? primaryStyle : buttonStyle),
                textAlign: 'left',
                display: 'flex',
                flexDirection: 'column',
                gap: 3,
                padding: '7px 9px',
              },
              onClick: () => onApplyPreset(preset),
            },
              h('span', { style: { fontWeight: 600, fontSize: 12 } }, t(`preset_${preset.id}_label`)),
              h('span', { style: { fontSize: 11, lineHeight: 1.3, opacity: isSelected ? 0.95 : 0.82 } }, t(`preset_${preset.id}_desc`)),
            );
          }),
        ),
        h('div', { 'data-preset-diff': 'true', style: { display: 'flex', flexDirection: 'column', gap: 4 } },
          h('span', { style: { fontSize: 11, fontWeight: 600, color: TOKEN_TEXT_SECONDARY } }, t('presetDiffTitle')),
          diffItems.length === 0
            ? h('p', { style: mutedStyle }, t('presetDiffSameAsBalanced'))
            : h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', fontVariantNumeric: 'tabular-nums' } },
                diffItems.map(item =>
                  h('span', { key: item.key, 'data-preset-diff-key': item.key, style: pillStyle(TOKEN_TEXT_PRIMARY) }, item.label),
                ),
              ),
        ),
        activePresetObj?.hasBackgroundCost || form.sessionMemoryMode !== 'off'
          ? h('p', { style: { ...mutedStyle, color: TOKEN_TEXT_WARNING } }, t('presetFastLongCostNote'))
          : null,
        h('p', { style: mutedStyle }, t('presetDiffNoModelAuditNote')),
      );
    }

    function renderSettingsSectionBody({
      t,
      loading,
      loadFailed,
      saving,
      form,
      presets,
      catalog,
      catalogError,
      status,
      biliConflict,
      engineActive,
      archiveStorage,
      archiveBusy,
      archiveFeedback,
      archiveCleanupConfirm,
      setArchiveCleanupConfirm,
      onProviderChange,
      onApplyPreset,
      updateField,
      updateTouchedField,
      onCompressLegacy,
      onCleanupOrphans,
      windowStatus = null,
      inheritedWindowConfig = null,
      onClearWindowOverrides = null,
      onSubmit,
      onReload,
    }) {
      if (loading) {
        return h('section', { style: { maxWidth: 640, padding: '12px 16px' } }, h('p', { style: mutedStyle }, t('loading')));
      }
      const { providerOptions, modelOptions, maxOptions } = buildCatalogSelectOptions(
        catalog,
        form.provider,
        form.model,
        form.maxTokens,
        t,
      );
      const reasoningOptions = SUMMARY_REASONING_EFFORTS.map(value => ({
        value,
        label: t(`summaryReasoning${value[0].toUpperCase()}${value.slice(1)}`),
      }));
      const cjkWeightOptions = CJK_WEIGHT_PRESETS.map(([value, key]) => ({ value, label: t(key) }));
      if (!CJK_WEIGHT_PRESETS.some(([val]) => val === form.summaryCjkTokensPerChar)) {
        cjkWeightOptions.push({
          value: form.summaryCjkTokensPerChar,
          label: formatTemplate(t('summaryCjkWeightCustom'), { weight: form.summaryCjkTokensPerChar }),
        });
      }
      const policyControls = POLICY_SELECT_SPECS.map(spec => {
        const isBool = spec.kind === 'boolean';
        const options = isBool
          ? [{ value: 'true', label: t(spec.onKey) }, { value: 'false', label: t(spec.offKey) }]
          : spec.values.map(val => ({ value: val, label: t(spec.optionKeys[val]) }));
        return renderSelectControl({
          id: spec.id,
          label: t(spec.labelKey),
          value: isBool ? (form[spec.key] ? 'true' : 'false') : form[spec.key],
          options,
          describedBy: spec.useHintId ? `${spec.id}-hint` : undefined,
          hint: t(spec.hintKey),
          hintId: spec.useHintId ? `${spec.id}-hint` : undefined,
          onChange: event => {
            const next = isBool ? event.target.value !== 'false' : event.target.value;
            if (spec.touchedGated) updateTouchedField(spec.key, next);
            else updateField(spec.key, next);
          },
        });
      });

      return h(
        'section',
        { style: { maxWidth: 640, width: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: 10, padding: '12px 16px' } },
        h('header', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
          h('h2', { style: { fontSize: 16, fontWeight: 600, margin: 0, color: TOKEN_TEXT_PRIMARY } }, t('title')),
          h('p', { style: mutedStyle }, t('intro')),
        ),
        renderExperiencePresetsSection({ t, form, presets, saving, onApplyPreset }),
        engineActive === false
          ? h('div', {
              role: 'alert',
              'data-settings-engine-inactive': 'true',
              style: {
                borderWidth: 1,
                borderStyle: 'solid',
                borderColor: TOKEN_TEXT_WARNING,
                borderRadius: 8,
                background: TOKEN_SURFACE_2,
                padding: '8px 10px',
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                fontSize: 12,
                lineHeight: 1.4,
              },
            },
              h('div', { style: { fontWeight: 700, color: TOKEN_TEXT_WARNING } }, t('engineInactiveTitle')),
              h('div', { style: { color: TOKEN_TEXT_PRIMARY } }, t('engineInactiveBody')),
            )
          : null,
        biliConflict?.detected
          ? h('div', {
              role: 'alert',
              'data-settings-bili-conflict': biliConflict.kind,
              style: {
                borderWidth: 1,
                borderStyle: 'solid',
                borderColor: biliConflict.activePlugin ? TOKEN_TEXT_ERROR : TOKEN_TEXT_WARNING,
                borderRadius: 8,
                background: TOKEN_SURFACE_2,
                padding: '8px 10px',
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                fontSize: 12,
                lineHeight: 1.4,
              },
            },
              h('div', { style: { fontWeight: 700, color: biliConflict.activePlugin ? TOKEN_TEXT_ERROR : TOKEN_TEXT_WARNING } },
                t(biliConflictTitleKey(biliConflict.kind))),
              h('div', { style: { color: TOKEN_TEXT_PRIMARY } }, t('biliConflictStep1')),
              h('div', { style: { color: TOKEN_TEXT_PRIMARY } }, t('biliConflictStep2')),
              h('div', { style: { color: TOKEN_TEXT_PRIMARY, fontWeight: 600 } }, t('biliConflictStep3')),
            )
          : null,
        h('div', { style: row2Style },
          renderSelectControl({
            id: 'weave-summary-provider',
            label: t('provider'),
            value: form.provider,
            options: providerOptions,
            onChange: onProviderChange,
          }),
          renderSelectControl({
            id: 'weave-summary-model',
            label: t('model'),
            value: form.model,
            options: modelOptions,
            emptyOption: form.provider === '' ? t('followSession') : t('noModels'),
            disabled: form.provider === '' || modelOptions.length === 0,
            onChange: event => updateField('model', event.target.value),
          }),
        ),
        form.provider === ''
          ? h('div', {
              id: 'weave-lightweight-model-tip',
              style: {
                padding: '8px 10px',
                borderRadius: '6px',
                background: TOKEN_SURFACE_2,
                border: `1px solid ${TOKEN_BORDER_1}`,
                color: TOKEN_TEXT_SECONDARY,
                fontSize: 12,
                lineHeight: 1.45,
              },
            }, t('lightweightSummaryModelTip'))
          : null,
        h('div', { style: row2Style },
          renderSelectControl({
            id: 'weave-summary-max-tokens',
            label: t('maxTokens'),
            value: form.maxTokens,
            options: maxOptions,
            onChange: event => updateField('maxTokens', event.target.value),
          }),
          renderNumberControl({
            id: 'weave-summary-retry-count',
            label: t('retryCount'),
            min: 0,
            max: 4,
            step: 1,
            value: form.retryCount,
            hint: t('retryHint').replace('{count}', String(form.retryCount)).replace('{total}', String(Number(form.retryCount) + 1)),
            onChange: event => updateField('retryCount', event.target.value),
          }),
        ),
        h('div', { style: row2Style },
          renderNumberControl({
            id: 'weave-summary-retry-delay',
            label: t('retryDelay'),
            min: 0,
            max: 30,
            step: 0.001,
            value: form.retryDelay,
            hint: t('retryDelayHint'),
            onChange: event => updateField('retryDelay', event.target.value),
          }),
          renderNumberControl({
            id: 'weave-summary-timeout',
            label: t('summaryTimeout'),
            min: 5,
            max: 3600,
            step: 0.001,
            value: form.summaryTimeout,
            hint: t('timeoutHint'),
            onChange: event => updateField('summaryTimeout', event.target.value),
          }),
        ),
        h('div', { style: row2Style },
          renderNumberControl({
            id: 'weave-summary-concurrency',
            label: t('summaryConcurrency'),
            min: 1,
            max: 6,
            step: 1,
            value: form.summaryConcurrency,
            hint: t('summaryConcurrencyHint'),
            onChange: event => updateTouchedField('summaryConcurrency', event.target.value),
          }),
          renderSelectControl({
            id: 'weave-summary-reasoning-effort',
            label: t('summaryReasoningEffort'),
            value: form.summaryReasoningEffort,
            options: reasoningOptions,
            hint: t('summaryReasoningHint'),
            onChange: event => updateTouchedField('summaryReasoningEffort', event.target.value),
          }),
        ),
        renderSelectControl({
          id: 'weave-summary-cjk-tokens-per-char',
          label: t('summaryCjkTokensPerChar'),
          value: form.summaryCjkTokensPerChar,
          options: cjkWeightOptions,
          hint: t('summaryCjkTokensPerCharHint'),
          onChange: event => updateTouchedField('summaryCjkTokensPerChar', event.target.value),
        }),
        h('div', { style: row2Style },
          renderRangeControl({
            id: 'weave-summary-threshold',
            label: t('trigger'),
            min: 50,
            max: 95,
            value: form.thresholdRatio,
            hint: t('triggerHint').replace('{pct}', String(form.thresholdRatio)),
            onChange: value => updateField('thresholdRatio', value),
          }),
          renderRangeControl({
            id: 'weave-minimum-reduction',
            label: t('minimumReduction'),
            min: 5,
            max: 90,
            value: form.minimumReductionRatio,
            hint: t('reductionHint').replace('{pct}', String(form.minimumReductionRatio)),
            onChange: value => updateField('minimumReductionRatio', value),
          }),
        ),
        renderIdleCompactionSection({ t, form, updateField }),
        ...policyControls,
        h('div', { style: fieldStyle },
          h('label', { style: labelStyle, htmlFor: 'weave-reinject-exclude-globs' }, t('postCompactReinjectExcludeGlobs')),
          h('textarea', {
            id: 'weave-reinject-exclude-globs',
            rows: 2,
            placeholder: t('postCompactReinjectExcludeGlobsPlaceholder'),
            'aria-describedby': 'weave-reinject-exclude-globs-hint',
            style: { ...inputStyle, minHeight: 54, resize: 'vertical', fontFamily: 'inherit' },
            value: form.postCompactReinjectExcludeGlobs,
            onChange: event => updateTouchedField('postCompactReinjectExcludeGlobs', event.target.value),
          }),
          h('p', { id: 'weave-reinject-exclude-globs-hint', style: mutedStyle }, t('postCompactReinjectExcludeGlobsHint')),
        ),
        h('div', { style: fieldStyle },
          h('label', { style: labelStyle, htmlFor: 'weave-reinject-workspace-overrides' }, t('postCompactReinjectWorkspaceOverrides')),
          h('textarea', {
            id: 'weave-reinject-workspace-overrides',
            rows: 2,
            placeholder: t('postCompactReinjectWorkspaceOverridesPlaceholder'),
            'aria-describedby': 'weave-reinject-workspace-overrides-hint',
            style: { ...inputStyle, minHeight: 54, resize: 'vertical', fontFamily: 'inherit' },
            value: form.postCompactReinjectWorkspaceOverrides,
            onChange: event => updateTouchedField('postCompactReinjectWorkspaceOverrides', event.target.value),
          }),
          h('p', { id: 'weave-reinject-workspace-overrides-hint', style: mutedStyle }, t('postCompactReinjectWorkspaceOverridesHint')),
        ),
        h('div', { style: row2Style },
          renderSelectControl({
            id: 'weave-session-memory-mode',
            label: t('sessionMemoryMode'),
            value: form.sessionMemoryMode,
            options: [
              { value: 'off', label: t('sessionMemoryModeOff') },
              { value: 'jit', label: t('sessionMemoryModeJit') },
              { value: 'continuous', label: t('sessionMemoryModeContinuous') },
            ],
            describedBy: 'weave-session-memory-hint',
            hint: t('sessionMemoryHint'),
            hintId: 'weave-session-memory-hint',
            onChange: event => updateTouchedField('sessionMemoryMode', event.target.value),
          }),
          renderNumberControl({
            id: 'weave-session-memory-max-calls',
            label: t('sessionMemoryMaxCalls'),
            min: 1,
            max: 100,
            step: 1,
            value: form.sessionMemoryMaxCalls,
            describedBy: 'weave-session-memory-max-calls-hint',
            hint: t('sessionMemoryMaxCallsHint'),
            hintId: 'weave-session-memory-max-calls-hint',
            wrapperOpacity: form.sessionMemoryMode === 'off' ? 0.65 : undefined,
            onChange: event => updateTouchedField('sessionMemoryMaxCalls', event.target.value),
          }),
        ),
        renderCheckboxControl({
          id: 'weave-context-collapse-enabled',
          heading: t('contextCollapseEnabled'),
          toggleLabel: t('contextCollapseEnabledToggle'),
          checked: form.contextCollapseEnabled,
          hint: t('contextCollapseHint'),
          hintId: 'weave-context-collapse-hint',
          minHeight: 26,
          onChange: next => updateTouchedField('contextCollapseEnabled', next),
        }),
        renderArchiveStoragePanel({
          t,
          form,
          loading,
          saving,
          archiveStorage,
          archiveBusy,
          archiveFeedback,
          archiveCleanupConfirm,
          setArchiveCleanupConfirm,
          updateTouchedField,
          onCompressLegacy,
          onCleanupOrphans,
        }),
        renderWindowGovernanceSection({
          t,
          form,
          saving,
          windowStatus,
          inheritedWindowConfig,
          updateTouchedField,
          onClearWindowOverrides,
        }),
        catalogError === null
          ? null
          : h('p', { style: { ...mutedStyle, color: TOKEN_TEXT_ERROR } }, `${t('catalogError')}: ${catalogError}`),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
          h('button', { type: 'button', style: primaryStyle, disabled: saving || loadFailed, onClick: () => onSubmit(false) },
            saving ? t('saving') : t('save')),
          h('button', { type: 'button', style: buttonStyle, disabled: saving || loadFailed, onClick: () => onSubmit(true) },
            t('clear')),
          catalogError === null && !loadFailed
            ? null
            : h('button', { type: 'button', style: buttonStyle, disabled: saving, onClick: onReload },
                t(loadFailed ? 'reloadSettings' : 'reloadModels')),
        ),
        status === null
          ? null
          : h('p', {
              role: 'status',
              style: { ...mutedStyle, color: status.kind === 'error' ? TOKEN_TEXT_ERROR : TOKEN_TEXT_SUCCESS },
            }, status.text),
        h('p', { style: mutedStyle }, t('applyHint')),
      );
    }

    function apply(ctx) {
      const fallback = key => dictionaries.zh[key] ?? key;
      let t = fallback;
      try {
        if (typeof ctx.locale?.register === 'function') {
          ctx.effect?.(() => ctx.locale.register(NS, dictionaries), 'compaction-weave: settings locale');
        }
        if (typeof ctx.locale?.bind === 'function') t = ctx.locale.bind(NS);
      } catch (error) {
        console.warn('[dsh-compaction-weave] settings locale unavailable:', error?.message ?? error);
      }

      function Section() {
        const [loadState] = React.useState({ mounted: true, seq: 0, controller: null });
        const [loading, setLoading] = React.useState(true);
        const [loadFailed, setLoadFailed] = React.useState(false);
        const [form, setForm] = React.useState(INITIAL_SETTINGS_FORM);
        const [presets, setPresets] = React.useState([]);
        const [touched, setTouched] = React.useState({});
        const [archiveStorage, setArchiveStorage] = React.useState(null);
        const [archiveBusy, setArchiveBusy] = React.useState(null);
        const [archiveFeedback, setArchiveFeedback] = React.useState(null);
        const [archiveCleanupConfirm, setArchiveCleanupConfirm] = React.useState(false);
        const [catalog, setCatalog] = React.useState([]);
        const [catalogError, setCatalogError] = React.useState(null);
        const [saving, setSaving] = React.useState(false);
        const [status, setStatus] = React.useState(null);
        const [biliConflict, setBiliConflict] = React.useState(null);
        const [engineActive, setEngineActive] = React.useState(true);
        const [windowStatus, setWindowStatus] = React.useState(null);
        const [inheritedWindowConfig, setInheritedWindowConfig] = React.useState(null);

        const updateField = (key, value) => {
          setForm(prev => ({ ...prev, [key]: value }));
          setTouched(prev => ({ ...prev, [key]: true }));
        };
        const updateTouchedField = (key, value) => {
          setForm(prev => ({ ...prev, [key]: value }));
          setTouched(prev => ({ ...prev, [key]: true }));
        };
        const applyExperiencePreset = (preset) => {
          if (!preset || !preset.values || typeof preset.values !== 'object') return;
          const v = preset.values;
          const formPatch = {};
          const touchedPatch = {};
          if (typeof v.thresholdRatio === 'number') {
            formPatch.thresholdRatio = Math.round(v.thresholdRatio * 100);
            touchedPatch.thresholdRatio = true;
          }
          if (typeof v.minimumReductionRatio === 'number') {
            formPatch.minimumReductionRatio = Math.round(v.minimumReductionRatio * 100);
            touchedPatch.minimumReductionRatio = true;
          }
          if (Number.isInteger(v.summaryConcurrency)) {
            formPatch.summaryConcurrency = String(v.summaryConcurrency);
            touchedPatch.summaryConcurrency = true;
          }
          if (typeof v.summaryReasoningEffort === 'string') {
            formPatch.summaryReasoningEffort = v.summaryReasoningEffort;
            touchedPatch.summaryReasoningEffort = true;
          }
          if (Number.isInteger(v.idleCompactionMinutes)) {
            const idleStr = String(v.idleCompactionMinutes);
            if (IDLE_PRESETS.includes(idleStr)) {
              formPatch.idlePreset = idleStr;
              formPatch.idleCustomMinutes = '';
            } else {
              formPatch.idlePreset = 'custom';
              formPatch.idleCustomMinutes = idleStr;
            }
            touchedPatch.idlePreset = true;
            touchedPatch.idleCustomMinutes = true;
          }
          for (const boolKey of [
            'observationMaskingEnabled',
            'persistedOutputEnabled',
            'microcompactEnabled',
            'postCompactReinjectEnabled',
            'snipEnabled',
            'contextCollapseEnabled',
          ]) {
            if (typeof v[boolKey] === 'boolean') {
              formPatch[boolKey] = v[boolKey];
              touchedPatch[boolKey] = true;
            }
          }
          if (SESSION_MEMORY_MODES.includes(v.sessionMemoryMode)) {
            formPatch.sessionMemoryMode = v.sessionMemoryMode;
            touchedPatch.sessionMemoryMode = true;
          } else if (typeof v.sessionMemoryEnabled === 'boolean') {
            formPatch.sessionMemoryMode = v.sessionMemoryEnabled ? 'continuous' : 'off';
            touchedPatch.sessionMemoryMode = true;
          }
          if (Number.isInteger(v.sessionMemoryMaxCallsPerSession)) {
            formPatch.sessionMemoryMaxCalls = String(v.sessionMemoryMaxCallsPerSession);
            touchedPatch.sessionMemoryMaxCalls = true;
          }
          setForm(prev => ({ ...prev, ...formPatch }));
          setTouched(prev => ({ ...prev, ...touchedPatch }));
          setStatus(null);
        };

        async function runArchiveAction(busyKey, rpcMethod, rpcParams, failedKey, onResult) {
          if (archiveBusy) return;
          setArchiveBusy(busyKey);
          setArchiveFeedback(null);
          try {
            const res = await rpc(rpcMethod, rpcParams);
            if (!loadState.mounted) return;
            if (res?.storage) setArchiveStorage(normalizeArchiveStorage(res.storage));
            onResult(res);
          } catch (error) {
            if (!loadState.mounted) return;
            setArchiveFeedback({
              kind: 'error',
              text: formatTemplate(t(failedKey), { error: error?.message ?? String(error) }),
            });
          } finally {
            if (!loadState.mounted) return;
            setArchiveBusy(null);
          }
        }

        const handleCompressLegacy = () =>
          runArchiveAction('compress', 'archive-compress-legacy', undefined, 'archiveCompressFailed', res => {
            setArchiveFeedback({
              kind: Number(res?.failedCount) > 0 ? 'warning' : 'success',
              text: formatTemplate(t('archiveCompressDone'), {
                count: nonNegativeInt(res?.compressedCount),
                saved: formatBytes(res?.bytesSaved ?? 0),
                failed: nonNegativeInt(res?.failedCount),
              }),
            });
          });

        const handleCleanupOrphans = () =>
          runArchiveAction('cleanup', 'archive-cleanup-orphans', { confirmDelete: true }, 'archiveCleanupFailed', res => {
            setArchiveCleanupConfirm(false);
            setArchiveFeedback(
              res?.supported === false
                ? { kind: 'warning', text: t('archiveCleanupUnavailable') }
                : {
                    kind: 'success',
                    text: formatTemplate(t('archiveCleanupDone'), {
                      count: nonNegativeInt(res?.deletedSessions),
                      bytes: formatBytes(res?.freedBytes ?? 0),
                    }),
                  },
            );
          });

        function load() {
          const reqSeq = (loadState.seq += 1);
          try { loadState.controller?.abort?.(); } catch {}
          const controller = typeof AbortController === 'function' ? new AbortController() : null;
          loadState.controller = controller;
          const sig = controller?.signal;
          setLoading(true);
          setStatus(null);
          setLoadFailed(false);
          setCatalogError(null);
          Promise.allSettled([rpc('get', undefined, sig), rpc('models', undefined, sig)])
            .then(([configResult, catalogResult]) => {
              if (!loadState.mounted || reqSeq !== loadState.seq) return;
              if (configResult.status === 'fulfilled') {
                setLoadFailed(false);
                setBiliConflict(normalizeBiliConflict(configResult.value?.biliConflict));
                setEngineActive(configResult.value?.engineActive !== false);
                setWindowStatus(configResult.value?.windowStatus ?? null);
                setInheritedWindowConfig(configResult.value?.inheritedWindowConfig ?? null);
                setArchiveStorage(normalizeArchiveStorage(configResult.value?.archiveStorage));
                setArchiveCleanupConfirm(false);
                setPresets(Array.isArray(configResult.value?.presets) ? configResult.value.presets : []);
                const config = configResult.value?.config ?? null;
                setForm(prev => decodeFullLoadedConfig(prev, config).form);
                setTouched(decodeFullLoadedConfig(INITIAL_SETTINGS_FORM, config).touched);
              } else {
                setLoadFailed(true);
                setStatus({ kind: 'error', text: (t('loadError') ?? 'Failed to load settings: ') + (configResult.reason?.message ?? configResult.reason) });
              }
              if (catalogResult.status === 'fulfilled') {
                const providers = catalogResult.value?.providers;
                setCatalog(Array.isArray(providers) ? providers : []);
              } else {
                setCatalog([]);
                setCatalogError(catalogResult.reason?.message ?? String(catalogResult.reason));
              }
            })
            .finally(() => {
              if (loadState.mounted && reqSeq === loadState.seq) {
                setLoading(false);
              }
            });
          return () => {
            loadState.mounted = false;
            try { loadState.controller?.abort?.(); } catch {}
          };
        }

        React.useEffect(() => {
          loadState.mounted = true;
          return load();
        }, []);

        function onProviderChange(event) {
          const next = event.target.value;
          const entry = catalog.find(item => item?.provider === next);
          setForm(prev => ({ ...prev, provider: next, model: entry?.models?.[0]?.id ?? '' }));
        }

        async function submit(clear) {
          const problem = validateSettingsForm(form, clear, t);
          if (problem) {
            setStatus({ kind: 'error', text: problem });
            return;
          }
          setSaving(true);
          setStatus(null);
          try {
            const params = buildSettingsRpcParams(form, touched, clear);
            const result = await rpc('set', params);
            if (!loadState.mounted) return;
            if (result && Object.hasOwn(result, 'windowStatus')) {
              setWindowStatus(result.windowStatus ?? null);
            }
            if (result && Object.hasOwn(result, 'inheritedWindowConfig')) {
              setInheritedWindowConfig(result.inheritedWindowConfig ?? null);
            }
            if (touched.archiveWarnMb) {
              const nextWarnBytes = params.archiveWarnBytes;
              setArchiveStorage(prev => (
                prev ? { ...prev, warnBytes: nextWarnBytes, warnExceeded: nextWarnBytes > 0 && prev.totalBytes >= nextWarnBytes } : prev
              ));
            }
            if (result && Object.hasOwn(result, 'config')) {
              const sub = decodeServerSubset(result.config);
              const serverMaxTokens =
                result.config?.maxTokens !== null && result.config?.maxTokens !== undefined
                  ? String(result.config.maxTokens)
                  : '';
              setForm(prev => ({
                ...prev,
                ...sub.values,
                ...(clear ? {} : { maxTokens: serverMaxTokens }),
              }));
              setTouched(prev => ({ ...prev, ...sub.touched }));
            }
            if (clear) {
              setForm(prev => ({ ...prev, provider: '', model: '', maxTokens: '' }));
              setStatus({ kind: 'ok', text: t('cleared') });
            } else {
              setStatus({ kind: 'ok', text: t('saved') });
            }
          } catch (error) {
            if (!loadState.mounted) return;
            setStatus({ kind: 'error', text: (t('error') ?? 'Save failed: ') + (error?.message ?? error) });
          } finally {
            if (!loadState.mounted) return;
            setSaving(false);
          }
        }

        async function handleClearWindowOverrides() {
          setSaving(true);
          setStatus(null);
          try {
            const result = await rpc('set', { clear: ['windowProviderMap', 'windowFallback'] });
            if (!loadState.mounted) return;
            if (result && Object.hasOwn(result, 'windowStatus')) {
              setWindowStatus(result.windowStatus ?? null);
            }
            if (result && Object.hasOwn(result, 'inheritedWindowConfig')) {
              setInheritedWindowConfig(result.inheritedWindowConfig ?? null);
            }
            setForm(prev => ({ ...prev, windowFallback: '', windowProviderMap: '' }));
            setTouched(prev => ({ ...prev, windowFallback: false, windowProviderMap: false }));
            setStatus({ kind: 'ok', text: t('windowOverridesCleared') });
          } catch (error) {
            if (!loadState.mounted) return;
            setStatus({ kind: 'error', text: (t('error') ?? 'Save failed: ') + (error?.message ?? error) });
          } finally {
            if (!loadState.mounted) return;
            setSaving(false);
          }
        }

        return renderSettingsSectionBody({
          t,
          loading,
          loadFailed,
          saving,
          form,
          presets,
          catalog,
          catalogError,
          status,
          biliConflict,
          engineActive,
          archiveStorage,
          archiveBusy,
          archiveFeedback,
          archiveCleanupConfirm,
          setArchiveCleanupConfirm,
          windowStatus,
          inheritedWindowConfig,
          onClearWindowOverrides: () => void handleClearWindowOverrides(),
          onProviderChange,
          onApplyPreset: applyExperiencePreset,
          updateField,
          updateTouchedField,
          onCompressLegacy: () => void handleCompressLegacy(),
          onCleanupOrphans: () => void handleCleanupOrphans(),
          onSubmit: clear => void submit(clear),
          onReload: () => void load(),
        });
      }

      // Fallback for compositions whose main Settings shell is unavailable or
      // does not project late settings.section registrations: the same form is
      // also reachable from Plugins -> dsh-compaction-weave.
      function PluginSection(props) {
        const subject = props?.subject;
        const pkg = subject?.pkg;
        const name = typeof pkg === 'string' ? pkg : pkg?.name;
        if (subject?.kind !== 'bundle' || name !== 'dsh-compaction-weave') return null;
        return h(Section);
      }

      try {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: PAGE_ID, order: 5, label: () => t('nav'), locale: NS },
            Section,
          ),
        );
      } catch (error) {
        console.warn('[dsh-compaction-weave] settings.section unavailable:', error?.message ?? error);
      }

      const CompactionProgressCard = createCompactionProgressCard(t);
      try {
        ctx.slots.inject('conversation.input.dock', () =>
          ctx.slots.register(
            { name: 'conversation.input.dock', id: 'compaction-weave-progress', order: 3, locale: NS },
            CompactionProgressCard,
          ),
        );
      } catch (error) {
        console.warn('[dsh-compaction-weave] composer progress card unavailable:', error?.message ?? error);
      }

      try {
        ctx.slots.inject('plugins.detail.section', () =>
          ctx.slots.register(
            { name: 'plugins.detail.section', id: PAGE_ID, order: 10, locale: NS },
            PluginSection,
          ),
        );
      } catch (error) {
        console.warn('[dsh-compaction-weave] plugins.detail.section unavailable:', error?.message ?? error);
      }
    }

    const module = { exports: {} };
    module.exports.apply = apply;
    module.exports.inject = ['slots', 'locale'];
    return module.exports;
  },
});
