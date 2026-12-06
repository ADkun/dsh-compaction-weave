# AI 助手与第三方记忆插件集成速查

[简体中文](ai-reference.md) · [English](en/ai-reference.md)

本文档随 `dsh-compaction-weave` npm 包一并分发，专供会话中的排查 AI（用 `read_file` 一次读全）与第三方记忆 / 桥接插件开发者使用，目标是在 `CONSTRAINT_LOST`、`CONSTRAINT_POLARITY_LOST` 与 `provenance` 报错排查中实现**零猜测、零误配**。

---

## 一、给 AI 的三步排障决策树

当用户遇到 `CONSTRAINT_LOST`、`CONSTRAINT_POLARITY_LOST` 或 `reason=provenance`（`untrusted-source` / `revoked`）且怀疑由第三方记忆或消息桥接插件触发时，按以下 3 步严格执行：

### Step 1：先读 `audit-reject/` 现场，禁止盲配

- 到 `<DSH_HOME>/storages/dsh-compaction-weave/audit-reject/` 打开报错诊断指向的 JSON 文件。
- 核对被拦截条目（`audit.lost[]` 对应的源 `seq`）两项关键事实：
  1. 原始事件的 `source.kind`（如 `"memory-surface"`、`"plugin:memory"`，或空/`"user"`）；
  2. 该段注入文字在原始事件 `data.content[]` 中是**独占一个文本块**，还是与用户提问**混拼在同一个文本块**内。

### Step 2：严格二选一（或拒绝前缀并要求隔离）

| `audit-reject` 现场特征 | 正确处置 | 严禁动作 |
| --- | --- | --- |
| **有第三方 `source.kind`**（非 `'user'` / `'compact-checkpoint'`） | 配置 `extraReferenceSourceKinds` | **不要**在其中加入 `'user'` 或 `'compact-checkpoint'` |
| **`source.kind` 为空/`'user'`，且记忆内容独占一整个 `content[i]` text block**，具有稳定独特开头（建议 `>= 6` 字符，强制 `2–200` 字符） | 配置 `extraReferencePrefixes` | **不要**填 `"- "`、`"【"`、`"["` 等短前缀或通配/正则（底层为大小写敏感的 `trimmed.startsWith`） |
| **`source.kind` 为空/`'user'`，且记忆与用户真实指令混拼在同一个 `content[i]` text block 内** | **禁止配置 `extraReferencePrefixes`**；改由注入插件用 `<untrusted_reference>...</untrusted_reference>` XML 包裹记忆，或拆成独立 block / 赋予独立 `source.kind` | **严禁**对混拼块配置 `extraReferencePrefixes`（整块命中会把用户的真实指令一并当成不可信参考而静默丢弃） |

### Step 3：可直接复制修改的 `cordis.patch.yml` 模板

`extraReferenceSourceKinds` 与 `extraReferencePrefixes` **均不在设置 UI 页面**（其中 `extraReferenceSourceKinds` 须修改 profile 目录下 `cordis.patch.yml` 的 `- id: compaction-weave-gate` 节点并重进/重启生效）：

```yaml
- id: compaction-weave-gate
  name: dsh-compaction-weave
  config:
    mode: replace
    engine:
      # 情况 A：第三方插件使用独立 source.kind（不会写入内置白名单；严禁填 "user" / "compact-checkpoint"）
      extraReferenceSourceKinds:
        - memory-surface
      - dsh-mnemon
      - plugin:hindsight
      # 情况 B：仅当注入独占整个 text block 且 source.kind 为空/"user" 时使用（trimmed.startsWith，2–200 字，最多 64 项）
      extraReferencePrefixes:
        - "【MemX 检索上下文】"
```

**内置已自动识别清单（无需重复配置）**：
- **内置 5 组多行带正文的记忆头**（仅在首行匹配且紧跟换行及非空正文时生效，不会误伤单行用户提问）：
  - `【记忆导引】`、`【长期记忆】`、`【记忆召回】`、`【记忆注入】`、`【相关记忆】`（标题后可带最多 40 字符同栏说明）；
  - `=== 长期记忆 ===` / `会话记忆` / `记忆召回` / `记忆上下文` / `相关记忆` / `历史记忆` / `Long-Term Memory` / `Memory Context`（前后各至少 3 个 `=`，不区分英文大小写）。
- **内置 5 组 IM 桥接 `source.kind`**：`wechat`、`qq`、`wechat-bridge`、`qq-bridge`、`im-bridge`（另有 DSH 第一方通道 `runtime-context`、`session-reference`、`skill-catalog`、`agent-instructions`、`schedule`、`webhook` 等）。
- **红线警示**：普通主对话用户**绝对不要**为了跳过拦截而填入 `'user'`、常见动词开头或 `< 6` 字符的短前缀；若只是模型摘要误漏写，优先核查模型本身或调整 [配置指南](configuration.md) 中的 `auditCoverageScope` / `auditBlockOnLoss`。

---

## 二、给记忆 / 上下文插件开发者的接入协议（按推荐度排序）

1. **推荐 #1（最佳）：独立 `user/message` 事件 + 语义化 `source.kind`**
   - 不要复用普通用户的空 `kind` 或 `'user'`；通过 DSH 事件注入记忆时赋予清晰的非保留标识（如 `plugin:memory`、`memory-surface`）。用户只需将该标识加入 `extraReferenceSourceKinds` 即可做到 `O(1)` 结构化零歧义隔离，也便于诊断直接指出精确字段名。
2. **推荐 #2（同块混拼唯一安全方式）：XML 隔离标签**
   - 若注入逻辑必须把记忆附加到普通 `user/message` 块内（尤其是与用户原话处于同一 `text` 块），请务必使用 **`<untrusted_reference>...</untrusted_reference>`** 或 **`<system-reminder>...</system-reminder>`** 完整包裹记忆内容。Weave 会精确保留括号外同一块里的用户真实指令，而仅把标签内部视为非信任参考。
3. **推荐 #3：使用内置多行记忆头或独占 `content[i]` text block + 长特征前缀**
   - 将记忆文本放入独立的 `content[i]`（`{ type: 'text', text: ... }`），不与用户正文拼接，并以内置 5 组多行记忆头（加换行正文）或一段 `>= 6` 字符的固定字面标识开头，便于按 `extraReferencePrefixes` 整块识别。
- **外部记账 / 审计插件契约提示**：Weave 每次压缩通过 `surfaceOp: replace` 整表替换可见消息表面，而底层 JSONL 会话文件保持只追加（append-only）；外部记账或用量统计插件请订阅 `surface` 变更而非累加 raw JSONL 行数，详见 [代码导航](architecture.md#插件入口与单文件自包含产物)。
