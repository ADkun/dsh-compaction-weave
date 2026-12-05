# 开发与发布

[简体中文](development.md) · [English](en/development.md)

## 环境

- Node.js 24.9+ 与 npm。
- 插件兼容声明为 DSH `>=0.2.2-rc.1 <1.0.0-0`（覆盖 `0.2.x–0.x`）；宿主集成测试使用已实测 DSH 宿主版本（`0.2.2-rc.1`、`0.2.2-rc.2`、`0.2.2-rc.3` 与 `0.2.3-alpha.2`）的运行依赖。
- 源码使用 JavaScript ES modules（`94` 个源文件，零外部运行依赖），并提供基于 `scripts/build-bundles.mjs` 构建的**单文件自包含运行入口**（`lib/bundle-index.mjs`、`lib/bundle-engine.mjs`）消除 DSH 插件管理器原地 HMR 升级冲突。

## 常用命令

```bash
npm run build:bundles
npm test
npm run check
npm run pack:release
```

`npm run build:bundles` 将内部模块与共享运行态重构为单文件自包含入口（改动任何 `lib/*.js` 后必须重跑并提交同步产物）。

`npm test` 自动发现 `test/` 的测试套件，用独立进程和临时 `DSH_HOME` 执行（旧散文正则测试已统一归档至 `test/archived-regex/` 并退出默认运行）。单个套件有时间上限，失败日志和汇总保存在 `.local/test-results/`。

`npm run check` 检查 JavaScript 语法、JSON、包入口、文档链接、发布版本、发布文件中的敏感信息模式、`lib/bundle-*.mjs` 与源码的 **SHA-256 一致性**，以及非客户端 `lib/` ESM 模块拓扑的 **`0` 环 DAG 门禁**（当前覆盖 `93` 个非客户端模块）。

> 若需接入只读历史或计费统计插件，请留意 `surfaceOp: replace` 与原始只追加 JSONL 的差异，详见 [架构说明](architecture.md#插件入口与单文件自包含产物)。

### 宿主集成测试

把 `DSH_TEST_NODE_MODULES` 指向 DSH 安装目录中的 `node_modules`：

```powershell
$env:DSH_TEST_NODE_MODULES = 'D:/Apps/DSH/node_modules'
npm run test:host
```

也可以直接提供目录参数：

```bash
node scripts/test.mjs --host-modules /path/to/dsh/node_modules
```

这会运行全部离线套件（数量随当前版本变化），再运行真实 DSH `Session`、消息表、容量、主动压缩、多代缓存保留，以及兼容范围准入、原生持久化提交、回滚、决定后异常、冷恢复、批量 `append` 和未知方法拒绝测试（见当前测试记录）。模型输出由测试提供，不调用付费模型，每个进程使用独立的临时存储。宿主兼容与测试记录见 [rc3-host-compatibility.json](benchmarks/rc3-host-compatibility.json)。

## 目录

```text
lib/                     插件运行源码 + 自包含单文件入口（bundle-index.mjs / bundle-engine.mjs）
locale/                  中英文插件描述
test/                    活动回归测试与样本
  integration/           DSH 宿主集成测试
  helpers/               测试隔离入口
  archived-regex/        v0.8.0 物理切除自由散文正则后归档的旧正则与合成词表测试（退出默认运行）
benchmarks/              旧版内置评测脚手架（不随发布 tarball 分发；完整公开评测库已开源于 agent-compaction-bench）
scripts/                 测试、静态与 bundle 校验（check.mjs）、单文件打包（build-bundles.mjs）与发布打包工具
docs/                    中英文配置、原理、架构、测试、排障与评测归档（v0.8.1 双工况 + v0.8.0 / v0.7.1 历史对照）
.github/workflows/       Windows/Linux CI 与自动发版工作流
cordis.patch.yml         DSH 插件组合包入口
```

`.local/`、`dist/` 与 `benchmarks/.cache/`（运行时拉取的外部公共数据集原件）均已加入 `.gitignore`，`benchmarks/` 本身不进入 `npm run pack:release` 源码或安装压缩包。完整 **`v0.8.1` 双工况（极限小窗 15 题库 7 臂 `full` + 100K 长程串联 12 题库 8 臂 `long-100k`）** 独立公开复现框架见由同一作者 `NightFrost42` 从本仓库早期 `benchmarks/` 脚手架拆出并维护的 MIT 开源评测库 [**https://github.com/NightFrost42/agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench)（运行时原样拉取 13 项 HuggingFace / GitHub 官方数据集 + 2 项内置合成校准器），各上游数据集来源、开源许可及汇总指标见 [测试记录](testing.md)。

GitHub Actions 在 Windows 与 Linux 上使用 Node.js 24 运行离线测试、项目检查、发布打包，以及针对 DSH `0.2.2-rc.1` 与 `0.2.2-rc.3` 的隔离宿主测试矩阵（本地亦可配合 `--host-modules` 在 `0.2.2-rc.3` 与 `0.2.3-alpha.2` 双版本宿主下复验）；推送 `v<version>` 标签后还会由发布工作流自动执行 npm Trusted Publishing 与 GitHub Release 发布。

## 构建交付物

运行 `npm run pack:release`，脚本检查项目后生成：

- `dsh-compaction-weave.tgz`：无版本号的稳定最新包副本（与下方带版本号 `.tgz` 内容一致，供 `releases/latest/download/dsh-compaction-weave.tgz` 固定链接下载）。
- `dsh-compaction-weave-<version>.tgz`：带版本号的 DSH 安装包。
- `dsh-compaction-weave-<version>-source.tar.gz`：可单独解压运行测试的源码包。
- `SHA256SUMS.txt`：三个归档产物的 SHA-256。
- `manifest.json`：版本、运行环境、包内容及文件校验清单。

安装包按 `package.json.files` 白名单打包；源码包按 [scripts/files.mjs](../scripts/files.mjs) 中的明确条目清单打包（仅包含核心校验/测试/打包脚本，显式排除 `scripts/phase2-v070-experiments.mjs`、`scripts/acon-prompt-eval.mjs`、`.local/`、`dist/` 与根目录临时文件）。临时目录、原始会话、历史交付物和本地设置不进入交付物。

## `v0.8.0 / v0.8.1` 已落地架构演进与 `v0.9.0` 规划

自 `v0.7.0` 观察池进入 `v0.8.0` 与 `v0.8.1` 后的最终落地与后续规划如下：

1. **已落地 `v0.8.0` 项**：
   - `lib/memory-policy.js` $O(1)$ 倒排索引与真实 `sourcePartCoordinates` 多代还原（彻底消除老会话 $O(P^2)$ 挂死）；
   - **A1 确定性审计瘦身**（物理切除自由散文正则闭包并移除 `audit-verifier.js` LLM 二审，同步归档旧测试至 `test/archived-regex/`）、**v2 四节紧致检查点**（`checkpoint-compile.js` 统一编译 + 双向 v1 兼容）与 `sessionMemoryMode: 'jit'` 默认转正（`DEFAULT_BG_MAX_TOKENS = 8192`）；
   - **滞回 Stage-1 减重**、`microcompact.js` `cwd` 路径精确去重、独立紧凑摘要省略无签名 `reasoning` 块、双视图计量口径校准、`cache-health.js` 校准与 Issue `#36` `windowProviderMap` `provider/*` / `missing-window` 可观测性；
   - **单文件自包含 HMR 入口**（`build-bundles.mjs`、`bundle-index.mjs`、`bundle-engine.mjs` + `globalThis` 共享态）。
2. **已落地 `v0.8.1` 项**：
   - Issue `#36` **Tier 3 设置页 GUI 表单**：在 Settings 直接热编辑 `windowProviderMap` / `windowFallback` 与可视化回退提示；
   - Issue `#38` **手动 `/compact` 统一尾部保留规则与 `/compact --all`**：新增 `manualRetainRatio` / `manualRetainTokens`、`--all` 全量折叠与归档表面序 `firstSurfaceSeq`/`lastSurfaceSeq` 追踪；
   - **ADR-039 / ADR-040 摘要契约治理**：零正文长思考自愈重试、条件性工具隔离（`flattenToolInputForIsolation`）与局部检查点预算遥测；
   - **Wave 1 / 2D 与 B13 收口修复**：单向有界 BPE 漂移校准与包含式 `cacheReadTokens` 去重、Stage-1 未读同轮回查保护与非倒挂 `hardWallTokens`、`tryOpenTurnToolRescue` 清旧保新救生、`history_search` `order: 'chronological'` 精确命中分层聚焦与 `totalMatches`，以及全仓事务恢复/锁/重注入/脱敏/审计子句边界加固。
3. **实测明确不采纳（NO-GO）项**：`persisted-output` 仍维持保守 `32768` 字符阈值；经实机 DSH 宿主探针测试裁定 **`B2-3` 不在 `lib/` 中改写 live `assistant/message` surface（NO-GO）**；实验性尾窗中性事实提示（Wave 3）因触发护栏回归已熔断回退。
4. **排入 `v0.9.0` backlog**：重构 Stage-2 放开前的 open-turn 救援迟滞余量（需确保压至 `reductionTarget` 留足安全余量，避免 `fea74ab` 式贴阈值停手引发的超窗）。

## 发布顺序

1. 修改 `package.json` 中的版本、文档里的安装包示例和 `CHANGELOG.md`；诊断版本直接读取包版本。
2. 运行离线测试和宿主集成测试，查看所有失败日志。
3. 运行发布打包，在独立目录解压源码包后再次执行测试。
4. 将源码提交到项目仓库，创建同版本标签，并上传安装包、源码包和校验清单。
5. 如需本机手动发布到 npm，发布已验证的 tarball（npm 11+ 对本地相对路径要求保留 `./` 前缀，否则会被误解析为 GitHub `owner/repo` 简写）：

```bash
npm publish ./dist/dsh-compaction-weave-0.8.1.tgz --tag latest --access public
```

正式版默认发布标签为 `latest`（如需发布预览候选版，则改用预发布版本号并将 `publishConfig.tag` 设为 `next` 或 `hotfix` 等自定义通道）。

### 自动发版（GitHub Actions + npm Trusted Publishing）

仓库已配置 [`.github/workflows/release.yml`](../.github/workflows/release.yml)：推送与 `package.json` 一致的 `v<version>` 标签时，会在 Windows 与 Linux 上完成全量校验、打包与 DSH 宿主兼容测试，并通过 OIDC Trusted Publishing（无需 `NPM_TOKEN` Secret，自动附带 Provenance 溯源证明）将 `./dist/dsh-compaction-weave-<version>.tgz` 发布到 npm（正式版绑定 `latest`；含 `-` 的预发布版优先使用非 `latest` 的 `publishConfig.tag`，如 `hotfix`，未指定时才回退 `next`），同时自动创建/更新对应的 GitHub Release（正式版标记 `--latest`，附带无版本号 `dsh-compaction-weave.tgz` 等全部 5 个产物）。

一次性启用步骤：首次手动发包上线后，在 npmjs.com 包页面的 **Settings → Trusted Publisher** 中添加 GitHub Actions（Organization/user 填 `NightFrost42`，Repository 填 `dsh-compaction-weave`，Workflow filename 填 `release.yml`，Environment 留空）。日常改动前也可用 GitHub Actions 的 `workflow_dispatch`（默认 `dry_run=true`）空跑预演发布流程。

## 新增语义回归

进度判断目前以显式 `key: value` 结构化事实为准，样本应同时包含正确摘要和真实矛盾。例如保留 `chartGenerated: false` 与正确 `seq=` 历史引述应通过；把同作用域最新值改写为 `chartGenerated: true` 或 `null` 时，应能触发 `PROGRESS_FACT_CONFLICT`。

修改候选解析、通道隔离或审计逻辑时，请运行全部活动测试（重点检查 `phase1-optimizations.mjs`、`phase2-optimizations.mjs`、`phase3-route-b.mjs`、`astra-review-fixes.mjs`、`release-billing-safety.mjs`、`constraint-scope.mjs`、`wave3-audit-hardening.mjs`、`wave4-audit-hardening.mjs`、`v060-audit-hardening.mjs`、`v060-hardening-regressions.mjs`、`v070-compat-31-28-alpha2.mjs`、`v070-p0-audit-realworld.mjs` 与 `v070-r3-prerelease-fixes.mjs`），确保版本 1 / 版本 2 结构化进度来源、A/B 分层兜底边界、计费边界及归档兼容契约不受影响。
