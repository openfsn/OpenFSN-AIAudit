# Changelog

All notable changes to `@openfsn/aiaudit` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.21] - 2027-01-02

纯 TypeScript 原生 Node 测试映射、大规模删除审计加速与收口/CI 调度性能优化 / Pure TypeScript native Node test mapping, large-delete audit speedup & closeout/CI scheduling optimization.

### Added
- **纯 TS 原生 Node 测试命令映射单一真源（Plan 0161）**：新增 `Audit/Acceptance/TestInvocationMapping.js`，统一驱动 `Audit/Rules/DocumentRules.js`、`Audit/Rules/PlanAcceptanceRules.js` 与 `Audit/VerifyCommand.js`（`verify plan --fast`）。支持在 `documentGate.commandProfile.commands` 中显式登记带白名单 `--experimental-strip-types` 的直接 `.ts`/`.mts`/`.cts`/`.tsx` 脚本及 `node --test --test-reporter=tap` 命令，严格校验 `scopeFiles` 覆盖与仓内路径安全（拒绝 `-e`/`-p`/`-r`/`--import`/`--loader` 等注入参数与 argv 冒充）。
- **大规模删除批量化审计与安全快照缓存（Plan 0161 / Plan 0162）**：
  - 新增 `Audit/DiffNumstatCache.js`，通过单次 `git diff --numstat -z` 精确识别无新增行且非二进制的纯删除文件并结合 `AuditContext` 记忆化 diff 文本，消除数百项删除/重命名变更下的同步 Git 子进程风暴；
  - 新增 `Audit/EngineSnapshotCache.js`，基于实时文件 `stat` 指纹（`size`、`mtimeMs`、`ino`）与 2 秒稳定窗口校验消除 `Audit/EngineSnapshot.js` 重复哈希（任意文件漂移立即重算）；
  - 新增 `Audit/CiScheduleHelpers.js` 并在 `Audit/CiAcceptanceMatrices.js`、`Audit/CiCommand.js` 与 `Audit/CiStepDependencyCompatibility.js` 实现三矩阵分层、LPT 长任务优先调度与按需依赖追踪。
- **GitHub Pages AI/SEO 检索资产**：为 `docs/index.html` 补充完整的 SEO、Open Graph、Twitter Card 与 Schema.org `SoftwareApplication` JSON-LD 元数据，并新增 `docs/llms.txt`、`docs/robots.txt` 与 `docs/sitemap.xml`。

### Fixed
- **测试命令映射与路径兼容性修复（Plan 0161）**：修复 `PlanAcceptanceRules.commandInvokesTest` 在 Windows 下的路径大小写比较敏感问题，以及 `VerifyCommand.readFastVerifyPlan` 中的分号截断与 `.js`/`.mjs` 硬编码过滤限制。
- **规则与锚点批量化性能修复（Plan 0161）**：`Audit/Rules/ConfigurableRules.js` 增加空模式早退与经证实零新增行纯删除项的无效安全快照跳过（保持 `M`/`A`/`R`/`??` 及命中项的完整 `SecurityRawSnapshot` 与 TOCTOU `areStable` 复核不变）；`Audit/Rules/DocAnchorRules.js` 将逐文件 `git show` 改为批量 `git ls-tree -r -z HEAD` + `git cat-file --batch`。
- **收口去重与 Windows 文件锁退避修复（Plan 0162）**：消除 `Audit/DocCloseoutExecution.js` 与 `Audit/Acceptance/AcceptanceReacceptanceBatch.js` 循环内的 O(N²) 重复复核（完整保留写入前后守卫）；`Audit/DocSessionRenameRetry.js` 与 `Audit/DocSessionStore.js` 扩展 Windows 瞬时文件锁重试退避。

## [0.2.20] - 2026-12-27

首个公开产品源码发行版 / First public product-source release.

### Added
- 公开根布局产品源码发行面：直接提供 `@openfsn/aiaudit` 完整可运行、可修改、可打包源码（`AIAudit.js`、`CliText.js`、`Audit/`、`Templates/`、`Schemas/`、`GitHooks/`、`bootstrap/`、`Vendor/`、`TemplateDiff/`、`AuditDefaults.config.js`）、交互演示主页（`docs/index.html`、`docs/short.html`）与独立运维指南（`GUIDE.md`）。
- 根级 `package.json`、`package-lock.json` 与 `SOURCE-MANIFEST.json` 派生字节清单，支持本地全局源码安装（`npm install --global . --install-links`）及 Windows / Linux 单文件构建（`npm run build:all`）。

### Fixed
- 冻结历史 `doc.create` 证明兼容与便携会话绑定修复（Plan 0160）：在 `Audit/DocPortableSessionBinding.js` 中将 pre-raw-hash 冻结历史 `doc.create.apply` 兼容区间精确收敛至 `0.1.38`–`0.1.53`，补齐 `applyMode` 三方严格校验，同时维持 `0.1.38+` `doc.update.apply`、`0.1.54+` `doc.create.apply` 与篡改/漂移拒绝边界不变。

### Notes
- 内部研发测试全集、自审工程 CI 与历史研发文档保留在内部研发仓；GitHub Releases 已随公开版本同步提供 Windows / Linux x64 预编译单文件可执行程序与源码归档包（`.tgz`）。

## [0.2.19] - 2026-12-26

暂存区大二进制流式校验修复 / Streaming hash verification for staged large binaries.

### Fixed
- 暂存区大二进制流式哈希校验及大小写替换路径修复（Plan 0159）：在 `Audit/GitUtils.js`、`Audit/StagedGitScope.js` 与 `Audit/GitCaseReplacement.js` 中将常规暂存文件、保留文件与大小写替换校验改为分块流式 Git blob OID 与 SHA-256 哈希计算，消除暂存超过 64 MiB 二进制文件触发 `ENOBUFS` 阻断的问题，并保持符号链接、文件身份与字节漂移拒绝边界不变。

## [0.2.18] - 2026-12-21

公开产品源码发行面准备基线 / Public product-source release preparation baseline.

### Added
- 文档命名字符集支持（`documentNaming.filenameCharset`：`ascii` / `cjk` / `unicode`）、超长节受控拆分（`aiaudit doc split-section`）、历史验收证据恢复流程（`aiaudit doc recover-acceptance`）与 `doc update --refresh-proof` 证据刷新。
- 公开产品源码根布局、交互演示主页（`docs/index.html`、`docs/short.html`）与独立运维指南（`GUIDE.md`）基线整理。

## [0.2.0] - 2026-11-24

内部开源准备基线 / Internal open-source readiness baseline.

### Added
- 面向 Git 仓库的零第三方运行时依赖审计 CLI（`@openfsn/aiaudit`），支持 Node.js `>=20` 及 Windows / Linux 单文件可执行程序构建。
- 受管文档门禁（Document Gate）与系统模板契约（`PlanV1`、`ArchitectureV1`、`SpecV1`、`GuideV1`、`DecisionV1`、`ProjectPromptV1` 等），支持 `aiaudit doc list/search/show/diagnose/create/update/split-section/archive/closeout`。
- Trust Loop v1.3 可复验审计管线：每规则 Proof、DCF 一致性锚点、唯一退出码语义（`0`/`1`/`2`/`3`）及 `verify` 事后核验。
- 宿主零配置接入（`aiaudit init`、`aiaudit doctor`）、本地 Git 提交门禁钩子（兼容标准仓库与 linked worktree）及 `aiaudit security staged-secrets` 暂存密钥扫描。
- 中英双语 README（`README.md` / `README.en.md`）与社区治理文档（`CONTRIBUTING.md`、`SECURITY.md`）。
