# AI Assistant & Third-Party Memory Plugin Reference

[简体中文](../ai-reference.md) · [English](ai-reference.md)

This concise reference ships inside the `dsh-compaction-weave` npm package so session assistants (read with a single `read_file` call) and third-party memory/bridge plugin authors can diagnose `CONSTRAINT_LOST`, `CONSTRAINT_POLARITY_LOST`, and `provenance` rejections with **zero guesswork and zero misconfiguration**.

---

## 1. Three-step triage decision tree for AI assistants

When a user hits `CONSTRAINT_LOST`, `CONSTRAINT_POLARITY_LOST`, or `reason=provenance` (`untrusted-source` / `revoked`) and suspects a memory or IM-bridge plugin triggered it:

### Step 1: Inspect the `audit-reject/` snapshot first

- Open the `audit-reject/` JSON file referenced in the diagnostic receipt under `<DSH_HOME>/storages/dsh-compaction-weave/audit-reject/`.
- Check two facts on the flagged source `seq`:
  1. The durable event's `source.kind` (e.g. `"memory-surface"`, `"plugin:memory"`, or empty / `"user"`).
  2. Whether injected text occupies its own **standalone `content[i]` text block**, or is **concatenated with real user prose inside the same text block**.

### Step 2: Strict branch selection (never guess)

| What `audit-reject` shows | Required action | Forbidden action |
| --- | --- | --- |
| **Dedicated third-party `source.kind`** (not `'user'` / `'compact-checkpoint'`) | Add it to `extraReferenceSourceKinds` | **Never** add `'user'` or `'compact-checkpoint'` |
| **Empty/`'user'` `source.kind` AND memory occupies a standalone `content[i]` text block** with a unique literal start (recommend `>= 6` chars, enforced `2–200` chars) | Add the literal prefix to `extraReferencePrefixes` | **Never** use short tokens (`"- "`, `"["`, `"【"`) or regex/globs (matches via case-sensitive `trimmed.startsWith`) |
| **Empty/`'user'` `source.kind` AND memory is concatenated with real user prose inside the same text block** | **FORBIDDEN** to use `extraReferencePrefixes`; update the injector to wrap memory in `<untrusted_reference>...</untrusted_reference>`, split into a standalone block, or emit a dedicated `source.kind` | **Never** match mixed blocks with `extraReferencePrefixes` (whole-block matching drops the user's real instruction alongside the memory) |

### Step 3: Copyable `cordis.patch.yml` snippet

Neither `extraReferenceSourceKinds` nor `extraReferencePrefixes` appears in the Settings UI (`extraReferenceSourceKinds` is configured in the profile's `cordis.patch.yml` under `- id: compaction-weave-gate` → `config.engine` and takes effect after reload/restart):

```yaml
- id: compaction-weave-gate
  name: dsh-compaction-weave
  config:
    mode: replace
    engine:
      # Option A: plugin uses a distinct source.kind (never hardcoded into built-in allowlist; never add "user" or "compact-checkpoint")
      extraReferenceSourceKinds:
        - memory-surface
      - dsh-mnemon
      - plugin:hindsight
      # Option B: only when source.kind is empty/"user" AND memory owns an entire text block (trimmed.startsWith, 2-200 chars, max 64)
      extraReferencePrefixes:
        - "[MemX Retrieved Context]"
```

**Built-in allowlists (no need to duplicate)**:
- **Built-in multi-line bare memory headers** (require newline + non-empty body, so single-line user questions never match):
  - 5 bracketed headers: `【记忆导引】`, `【长期记忆】`, `【记忆召回】`, `【记忆注入】`, `【相关记忆】` (plus optional `<= 40`-char subtitle before newline);
  - `=== ... ===` headers (`>= 3` `=` each side, case-insensitive): `Long-Term Memory`, `Memory Context`, `长期记忆`, `会话记忆`, `记忆召回`, `记忆上下文`, `相关记忆`, `历史记忆`.
- **Built-in 5 IM bridge `source.kind` values**: `wechat`, `qq`, `wechat-bridge`, `qq-bridge`, `im-bridge` (in addition to first-party DSH V4 channels such as `runtime-context`, `session-reference`, `skill-catalog`, `agent-instructions`, `schedule`, `webhook`, etc.).
- **Safety guard**: Normal main-chat users must **never** add `'user'`, common conversational openers, or short prefixes to bypass auditing. For legitimate prose summary misses, tune `auditCoverageScope` or `auditBlockOnLoss` as documented in [Configuration](configuration.md).

---

## 2. Recommended integration protocol for memory & context plugins

1. **#1 (Best): Separate `user/message` event + semantic `source.kind`**
   - Emit injected memory on its own event with a non-reserved `source.kind` (for example `plugin:memory` or `memory-surface`). Users can opt it out cleanly in one line under `extraReferenceSourceKinds`, and diagnostics surface the exact `source.kind`.
2. **#2 (Only safe option when sharing a user text block): XML container tags**
   - If injection must sit inside a `user` message (especially concatenated with user text), wrap the injected payload in **`<untrusted_reference>...</untrusted_reference>`** or **`<system-reminder>...</system-reminder>`**. Weave isolates only the XML container while keeping surrounding user instructions verified.
3. **#3: Built-in multi-line memory header or standalone text block + unique long prefix**
   - Put injected memory in its own standalone `content[i]` text block (`{ type: 'text', text: ... }`) starting with one of the built-in multi-line headers (followed by `\n` + body) or a distinctive `>= 6`-char literal prefix for `extraReferencePrefixes`.
- **External accounting / auditing plugins**: Weave updates visible context via `surfaceOp: replace` while raw JSONL files remain append-only; subscribe to `surface` replacement events rather than counting raw JSONL line appends (see [Architecture](architecture.md#entry-points--single-file-self-contained-artifacts)).
