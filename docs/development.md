# 开发与发布

[简体中文](development.md) · [English](en/development.md)

## 环境

- Node.js 24.9+ 与 npm。
- 插件兼容声明为 DSH `>=0.2.2-rc.1 <1.0.0-0`（覆盖 `0.2.x–0.x`）；宿主集成测试使用已实测 DSH 宿主版本（`0.2.2-rc.1`、`0.2.2-rc.2`、`0.2.2-rc.3` 与 `0.2.3-alpha.2`）的运行依赖。
- 源码使用 JavaScript ES modules，没有构建步骤或额外运行依赖。

## 常用命令

```bash
npm test
npm run check
npm run pack:release
```

`npm test` 自动发现 `test/` 的测试套件，用独立进程和临时 `DSH_HOME` 执行。单个套件有时间上限，失败日志和汇总保存在 `.local/test-results/`。

`npm run check` 检查 JavaScript 语法、JSON、包入口、文档链接、发布版本、发布文件中的敏感信息模式，以及非客户端 `lib/` ESM 模块拓扑的 **`0` 环 DAG 门禁**（当前覆盖 `93` 个非客户端模块）。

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
lib/               插件运行代码
locale/            中英文插件描述
test/              活动回归测试与样本
  integration/     DSH 宿主集成测试
  helpers/         测试隔离入口
  archived-regex/  已归档的旧正则与合成词表测试（退出默认运行）
benchmarks/        旧版内置评测脚手架（不随发布 tarball 分发；完整公开 4 臂评测库已独立开源于 agent-compaction-bench）
  manifests/       上游官方数据集索引与精选/随机抽样清单（curated.json）
  workers/         P0、B01–B11 与 AppWorld / tau2-bench 桥接执行器
scripts/           测试、检查与打包工具
docs/              配置、架构、测试与发布文档
.github/workflows/ Windows/Linux CI 与自动发版工作流
cordis.patch.yml   DSH 插件组合包入口
```

`.local/`、`dist/` 与 `benchmarks/.cache/`（运行时拉取的外部公共数据集原件）均已加入 `.gitignore`，`benchmarks/` 本身不进入 `npm run pack:release` 源码或安装压缩包。独立公开评测仓库见 [**https://github.com/NightFrost42/agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench)，各上游数据集来源、开源许可及 `v0.7.1` 全量 4 臂双模型基准结果详见 [测试记录](testing.md)。

GitHub Actions 在 Windows 与 Linux 上使用 Node.js 24 运行离线测试、项目检查、发布打包，以及针对 DSH `0.2.2-rc.1` 与 `0.2.2-rc.3` 的隔离宿主测试矩阵（本地亦可配合 `--host-modules` 在 `0.2.2-rc.3` 与 `0.2.3-alpha.2` 双版本宿主下复验）；推送 `v<version>` 标签后还会由发布工作流自动执行 npm Trusted Publishing 与 GitHub Release 发布。

## 构建交付物

运行 `npm run pack:release`，脚本检查项目后生成：

- `dsh-compaction-weave.tgz`：无版本号的稳定最新包副本（与下方带版本号 `.tgz` 内容一致，供 `releases/latest/download/dsh-compaction-weave.tgz` 固定链接下载）。
- `dsh-compaction-weave-<version>.tgz`：带版本号的 DSH 安装包。
- `dsh-compaction-weave-<version>-source.tar.gz`：可单独解压运行测试的源码包。
- `SHA256SUMS.txt`：三个归档产物的 SHA-256。
- `manifest.json`：版本、运行环境、包内容及文件校验清单。

安装包按 `package.json.files` 白名单打包；源码包按 [scripts/files.mjs](../scripts/files.mjs) 中的明确条目清单打包（仅包含核心校验/测试/打包脚本，显式排除 `scripts/phase2-v070-experiments.mjs`、`scripts/acon-prompt-eval.mjs`、`.local/`、`dist/` 与根目录临时文件）。临时目录、原始会话、历史交付物和本地设置不进入交付物。

## `v0.8.0` 观察池（`v0.7.0` 明确暂缓项）

以下候选优化经过评估或首轮实测后有意暂缓，不纳入 `v0.7.0` 默认路径，留作 `v0.8.0` 专项观察：

1. **纯刷屏 3 类 24576 字符降阈默认值**：经 `tools.js` 严格 Schema 修复后的 GPT 复测显示虽然准确率回升至 `6/6` 且费用降 `-64.04%`，但 `mid-read` 等回查场景引入多轮往返导致 p95 总耗时升至 `14,326 ms`（`+355.23%`），未通过“延迟不恶化 >5%”门槛；`v0.7.0` 保持全分类默认 `32768`，后续待探索更智能的尾/中段摘要预览或轻量自适应阈值再评估。
2. **宿主 `reasoning` 省略计费对齐与结构化 `exitCode` 回执**：当前宿主在发包序列化层已省略旧回合推理块且可信结构化 `exitCode` 尚需宿主侧演进；`v0.7.0` 不擅自改写 `lib/meter.js` 估算或轻信 `[exit code: 0]` 文本，留待 `v0.8.0` 与宿主演进联动。
3. **大体积文件骨架重注入（`file-reinject.js` 6–64 KiB）、大窗口软 Stage-1 折叠、独立 `artifact-ledger.js` 与 `auditCompaction` $O(N^2)$ 复杂度优化**：均排入 `v0.8.0` 设计与实验队列，不与 `v0.7.0` 耦合。

## 发布顺序

1. 修改 `package.json` 中的版本、文档里的安装包示例和 `CHANGELOG.md`；诊断版本直接读取包版本。
2. 运行离线测试和宿主集成测试，查看所有失败日志。
3. 运行发布打包，在独立目录解压源码包后再次执行测试。
4. 将源码提交到项目仓库，创建同版本标签，并上传安装包、源码包和校验清单。
5. 如需本机手动发布到 npm，发布已验证的 tarball（npm 11+ 对本地相对路径要求保留 `./` 前缀，否则会被误解析为 GitHub `owner/repo` 简写）：

```bash
npm publish ./dist/dsh-compaction-weave-0.7.1.tgz --tag latest --access public
```

正式版默认发布标签为 `latest`（如需发布预览候选版，则改用预发布版本号并将 `publishConfig.tag` 设为 `next` 或 `hotfix` 等自定义通道）。

### 自动发版（GitHub Actions + npm Trusted Publishing）

仓库已配置 [`.github/workflows/release.yml`](../.github/workflows/release.yml)：推送与 `package.json` 一致的 `v<version>` 标签时，会在 Windows 与 Linux 上完成全量校验、打包与 DSH 宿主兼容测试，并通过 OIDC Trusted Publishing（无需 `NPM_TOKEN` Secret，自动附带 Provenance 溯源证明）将 `./dist/dsh-compaction-weave-<version>.tgz` 发布到 npm（正式版绑定 `latest`；含 `-` 的预发布版优先使用非 `latest` 的 `publishConfig.tag`，如 `hotfix`，未指定时才回退 `next`），同时自动创建/更新对应的 GitHub Release（正式版标记 `--latest`，附带无版本号 `dsh-compaction-weave.tgz` 等全部 5 个产物）。

一次性启用步骤：首次手动发包上线后，在 npmjs.com 包页面的 **Settings → Trusted Publisher** 中添加 GitHub Actions（Organization/user 填 `NightFrost42`，Repository 填 `dsh-compaction-weave`，Workflow filename 填 `release.yml`，Environment 留空）。日常改动前也可用 GitHub Actions 的 `workflow_dispatch`（默认 `dry_run=true`）空跑预演发布流程。

## 新增语义回归

进度判断目前以显式 `key: value` 结构化事实为准，样本应同时包含正确摘要和真实矛盾。例如保留 `chartGenerated: false` 与正确 `seq=` 历史引述应通过；把同作用域最新值改写为 `chartGenerated: true` 或 `null` 时，应能触发 `PROGRESS_FACT_CONFLICT`。

修改候选解析、通道隔离或审计逻辑时，请运行全部活动测试（重点检查 `phase1-optimizations.mjs`、`phase2-optimizations.mjs`、`phase3-route-b.mjs`、`astra-review-fixes.mjs`、`release-billing-safety.mjs`、`constraint-scope.mjs`、`wave3-audit-hardening.mjs`、`wave4-audit-hardening.mjs`、`v060-audit-hardening.mjs`、`v060-hardening-regressions.mjs`、`v070-compat-31-28-alpha2.mjs`、`v070-p0-audit-realworld.mjs` 与 `v070-r3-prerelease-fixes.mjs`），确保版本 1 / 版本 2 结构化进度来源、A/B 分层兜底边界、计费边界及归档兼容契约不受影响。
