# Changelog

All notable changes to `@openfsn/aiaudit` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.20] - 2026-12-27

首个公开产品源码发行版 / First public product-source release.

### Added
- 公开根布局产品源码发行面：直接提供 `@openfsn/aiaudit` 完整可运行、可修改、可打包源码（`AIAudit.js`、`CliText.js`、`Audit/`、`Templates/`、`Schemas/`、`GitHooks/`、`bootstrap/`、`Vendor/`、`TemplateDiff/`、`AuditDefaults.config.js`）、交互演示主页（`docs/index.html`、`docs/short.html`）与独立运维指南（`GUIDE.md`）。
- 根级 `package.json`、`package-lock.json` 与 `SOURCE-MANIFEST.json` 派生字节清单，支持本地全局源码安装（`npm install --global . --install-links`）及 Windows / Linux 单文件构建（`npm run build:all`）。

### Fixed
- 冻结历史 `doc.create` 证明兼容与便携会话绑定修复（Plan 0160）：在 `Audit/DocPortableSessionBinding.js` 中将 pre-raw-hash 冻结历史 `doc.create.apply` 兼容区间精确收敛至 `0.1.38`–`0.1.53`，补齐 `applyMode` 三方严格校验，同时维持 `0.1.38+` `doc.update.apply`、`0.1.54+` `doc.create.apply` 与篡改/漂移拒绝边界不变。

### Notes
- 内部研发测试全集、自审工程 CI 与历史研发文档保留在内部研发仓；预编译 GitHub Releases 单文件与 npm 仓库发行计划在后续里程碑推进。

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
