# OpenFSN-AIAudit 命令行包安装、宿主初始化与审计指南

**npm 包**：`@openfsn/aiaudit` · **版本**：运行 `aiaudit --version`（当前公开发行版 `0.2.21`） · **许可证**：[Apache-2.0](LICENSE) · **仓库入口**：[简体中文](README.md) / [English](README.en.md)

---

## 概述

本文说明如何在宿主仓库接入、运行与维护 AIAudit，并记录产品源码根布局中的配置解析、模板契约、Document Gate、Trust Loop 与运维边界。

- **配置基线**：跨项目默认值定义在 `AuditDefaults.config.js`，宿主仓库专属配置落在 `<repoRoot>/.openfsn/aiaudit/AiAudit.config.js`。
- **模板契约**：系统受管 Markdown 模板真源位于 `Templates/System/*.tpl.json`（如 `GuideV1.tpl.json`、`PlanV1.tpl.json`、`SpecV1.tpl.json`）。
- **范围与边界**：本指南覆盖 CLI 安装、宿主初始化（`.openfsn/aiaudit`）、配置示例、受管文档命令、Trust Loop 与运维边界；内部研发测试集与自审工程 CI 保留在内部研发仓。

---

## 前提条件

运行主链路前请先确认：

- **Node.js `>=20`**（建议使用仍受支持的 Node.js 22 LTS；使用原生 `--experimental-strip-types` 执行纯 `.ts` 测试需 Node.js 22+）。
- **npm**（用于源码包本地安装、离线 tarball 安装或自行打包单文件程序）。
- **Git**（需可执行 `git diff` / `git ls-files` / `git show`）。
- **在 Git 仓库内执行审计命令**（非 Git 目录会直接失败）。
- **本地 Git 提交门禁（可选）**：已有 Git 仓库可运行 `aiaudit init --with-gates --json`；它会覆盖 Git 公共目录中 `hooks/pre-commit` 与 `hooks/commit-msg` 的同名文件，执行前先备份；linked worktree 默认共享该目录，安装会影响共用它的工作树。

可选项（非必需）：

- `externalTools` 中配置的工具（如 gitleaks、semgrep 等）仅在你显式启用时需要安装。
- CI 平台（GitHub Actions / GitLab CI / Jenkins 等）不是必需；本地手动执行同样有效。

---

## 操作步骤

### 宿主零配置（`.openfsn/aiaudit`）

#### 从 GitHub Releases 单文件或产品源码安装

1. **GitHub Releases 预编译单文件（推荐快速上手）**：从 [GitHub Releases](https://github.com/openfsn/OpenFSN-AIAudit/releases/tag/v0.2.21) 下载对应平台单文件并按同版 `SHA256SUMS.txt` 校验：
   - Windows x64：`.\OpenFSN-AIAudit-win-x64.exe install --global`
   - Linux x64：`chmod +x OpenFSN-AIAudit-linux-x64 && ./OpenFSN-AIAudit-linux-x64 install --global`（安装后将 `~/.openfsn/aiaudit/bin` 加入 `PATH` 并重开终端）
2. **从 Release 源码压缩包（`.tgz`）或克隆源码仓库安装（需要 Node.js `>=20`）**：

```bash
# 方式 A：直接从 GitHub Releases 下载的 tarball 安装
npm install --global ./openfsn-aiaudit-0.2.21.tgz

# 方式 B：克隆产品源码仓库并从本地安装
git clone https://github.com/openfsn/OpenFSN-AIAudit.git
cd OpenFSN-AIAudit
npm install --global . --install-links
```

不安装全局命令时可直接调用：

```bash
node AIAudit.js --version
node AIAudit.js help
```

在目标宿主 Git 仓库中使用：

```bash
cd /path/to/your-git-repository
aiaudit init --json
aiaudit doctor --json && aiaudit audit --json
```

npm 版 Git hooks 会记录安装时 Node 可执行文件和 AIAudit 包脚本的绝对路径；需要提交门禁时应先持久安装，并在每台机器分别使用本机的 Node/npm 包重新接入。运行 `aiaudit init --with-gates --json` 前，用 `git rev-parse --git-common-dir` 定位公共 Git 目录（相对输出以当前仓库根为基准）并备份其 `hooks/pre-commit` 与 `hooks/commit-msg`；命令会覆盖默认公共 hooks 目录中的同名文件。linked worktree 与主仓共享该默认目录，安装会影响共享工作树。若 Git 的 `core.hooksPath` 指向其他目录，默认 hook 不会执行；运行 `aiaudit doctor --json` 检查 `gates.installed`，并由当前 hook manager 接入 `aiaudit gate pre-commit` / `aiaudit gate commit-msg "$1"`。

#### 双根模型

实现见 `Audit/HostBootstrap.js`：

| 根 | 路径 | 职责 |
|---|---|---|
| **repoRoot** | 含 `.git` 的仓库根（cwd 向上解析） | Git 变更、Gate 路径、Trust Loop 相对基准 |
| **hostRoot** | `<repoRoot>/.openfsn/aiaudit` | 宿主 `AiAudit.config.js`、`Templates/System/*.tpl.json`、宿主 `TemplateAllowlist.json` |
| **engineRoot** | npm 包、源码包根或 exe 内引擎目录 | 引擎 JS（`AIAudit.js`、`Audit/`）、Validator、引擎 `_integrity` allowlist |

#### `aiaudit init` 行为

`aiaudit init` 是显式写入操作。在已有 Git 仓库中运行 `aiaudit init --json`；目录尚未初始化为 Git 仓库时，`aiaudit init --git --json` 会初始化 Git 并安装 hooks；已有仓库若要安装 hooks，使用 `--with-gates`。

JSON 结果包含 `hostRoot`、`projectPrompt`、`actions`、`warnings`、`gates` 和 `nextSteps`。`actions` 记录本次实际创建、更新或跳过的项目，不代表每次运行都会写出相同清单。

初始化会确保 `.openfsn/aiaudit/` 宿主配置、宿主指南、自定义模板目录和共享状态索引就绪。系统模板来自引擎目录，宿主有根级自定义模板时生成 `TemplateAllowlist.json`。项目共用 `AGENTS.md`。`init` 为已检测的 Codex、Claude Code、Antigravity 和 OpenFSN-AI 补齐用户级提示词文件，Cursor 的全局参考稿需手动复制到 User Rules。保留原有正文，仅按合同维护受管自动区块。`init --json` 和只读 `doctor --json` 的 `editorPrompts` 报告格式建议，修改后可用 `aiaudit doc diagnose --file AGENTS.md --json` 核对 `valid`。

`install --global`、`init` 和 `init --upgrade` 补齐缺失技能，保留同名内容。用 `aiaudit doctor --json` 核对差异，备份后才可用 `aiaudit init --overwrite-skills` 替换所有目标的同名技能。`editorSkillDirs` 可指定目标，Antigravity 默认使用用户配置下的技能目录。

`audit`、`report`、`doctor` 等只读命令不会代替 `init` 写入宿主基线；初始化完成后，宿主配置由项目维护者负责。若直接在一个未运行 `init` 的普通仓库（包括克隆后的产品源码根目录）执行 `aiaudit audit --json`，引擎会返回 `exitCode: 2`（`host-bootstrap.not-initialized`），不会误判通过。

#### 配置路径优先级

`--config` 优先级最高；未传 `--config` 时使用环境变量 `AIAUDIT_CONFIG`，否则在外部宿主模式下使用 `hostRoot/AiAudit.config.js`。模板仍从 AIAudit 引擎加载，不因显式配置要求 bootstrap。

#### 环境变量

| 变量 | 含义 |
|---|---|
| `AIAUDIT_HOST_DIR` | 覆盖 `hostRoot`（调试用） |
| `AIAUDIT_CONFIG` | 未传 `--config` 时指定配置文件路径；显式 `--config` 优先 |
| `AIAUDIT_TRUST_LOOP_ARTIFACT_DIR` | 覆盖 Trust Loop 目录（优先于旧名） |
| `AIAUDIT_TRUST_LOOP_DISABLE_ARTIFACTS` | `1` 关闭 proof/manifest 落盘 |
| `OFSL_TRUST_LOOP_*` | 只读兼容；与 `AIAUDIT_*` 同时存在时以 **`AIAUDIT_*`** 为准并告警 |

#### 模板契约摘要

- **契约真源**：受管 Markdown 的机器契约真源是 `Templates/System/*.tpl.json`；宿主 `documentTemplates` 只做同 `id` 合并，不再维护平行真源。
- **运行边界**：`Audit/DocumentGate/DocumentGateConfig.js` 负责锁定字段与实现追踪默认值，宿主 `documentGate` 只保留路径、分层、`templateRules`、验收命令等策略项。
- **入口文件**：`AIAudit.js`、`Audit/HostBootstrap.js`、`AuditDefaults.config.js`、`Audit/Template/TemplateValidator.js`、`Templates/System/*.tpl.json`。

---

### 运行审计

- 审计宿主仓库变更：`aiaudit audit --json`
- 审计提交信息（字符串）：`aiaudit audit --commit-msg "[Add] Core: xxx"`
- 审计提交信息（文件）：`aiaudit audit --commit-msg-file .git/COMMIT_EDITMSG`
- 显式指定宿主配置：`aiaudit audit --config .openfsn/aiaudit/AiAudit.config.js --json`
- 存量文档全量验收：`aiaudit audit --audit-all`（在全量模式下同样执行 `document-rules` 深度校验与 `documentNaming` 校验）

> **文件名字符集（`documentNaming.filenameCharset`）**：受管文档文件名「描述段」允许的字符集档位——
> `'ascii'`（仅小写 ASCII）｜`'cjk'`（**默认**，ASCII 小写 + 中日韩，如 `0001-门面页设计.md`）｜`'unicode'`（任意 Unicode 字母/数字，风险自担，`aiaudit config explain` 会将该档标注为高风险）。
> 非法值 fail-fast（`document-naming.invalid-charset`）。结构骨架（`NNNN-描述-.md` 形态、连字符分段、禁空格/路径分隔符/控制字符）三档通用、不可配置。用中文等非 ASCII 文件名时建议 `git config core.quotepath false`。

---

### Doc 本地工具低噪声入口

#### 低噪声输出与定位

- `aiaudit doc list`、`doc search`、`doc show`、`doc diagnose` 默认输出低噪声文本；需要机器结果时显式追加 `--json`。
- `aiaudit doc search --query <text>` 只负责定位下一步要读的 file/section/snippet，不输出全文；随后用 `aiaudit doc show --file <path> --section <id> --offset <n> --limit <n>` 做 section 分页精读，全文需显式加 `--full`。
- `aiaudit doc diagnose --file <path>` 只读诊断受管性、模板合法性和 section 可定位性，不执行修复。

#### 写入与拆分会话

- `aiaudit doc update --file <path> --section <id> --json` 启动写入会话；正文走 `answer -> preview -> apply`，`--action` 支持 `replace-section` / `prepend` / `append`、`featureList` 的 `set-status`、`currentStatus` 的 `replace-subsection` 以及 `acceptanceRecords` 的 `replace-record`。
- `aiaudit doc split-section --file <path> --section <id> --from-line <line> --new-section <id> --title <text> --json` 预览拆分超长 section；`--title` 必填，`--apply` 才写盘和生成 doc-op proof。
- 多行正文优先使用 `aiaudit doc create/update answer --value-file <仓库相对路径>`；CLI 从 UTF-8 文件读值，不依赖 shell 换行转义。

#### 局部验证、纯 TS 映射与基线

- 日常局部开发先运行 `aiaudit verify --fast`；有 PlanV1 时运行 `aiaudit verify plan --file <PlanV1> --fast --json`。
- **纯 TS 原生 Node 测试映射（`0.2.21+`）**：对于纯 TypeScript（`.ts`/`.mts`/`.cts`/`.tsx`）ESM 项目，可在 `documentGate.commandProfile.commands` 显式登记带白名单 `--experimental-strip-types` 的直接脚本（`node --experimental-strip-types <test>`）或 `node [--experimental-strip-types] --test [--test-reporter=tap] <test>...`，并确保 `scopeFiles` 覆盖目标测试、源码与 Plan（见 `Audit/Acceptance/TestInvocationMapping.js`；禁止 `-e`/`-p`/`-r`/`--import`/`--loader` 等可注入参数）。
- `aiaudit audit` 默认使用低成本 `changed` 分类；需要精确区分历史 warning 时传 `--baseline head`。`doc closeout --dry-run` 可先查看替换键和 `acceptanceRecords` 容量。
- 提交前可运行 `aiaudit security staged-secrets --json` 低噪声扫描 staged diff 新增行中的疑似密钥；该命令只证明本次暂存区，不代表全仓或未暂存草稿安全。

#### 宿主与安装注意事项

- Windows 打包版执行 `install --global` 会把 `~/.openfsn/aiaudit/bin` 置于**用户 PATH 首位**，避免前置 npm shim 遮蔽；请新开终端后用 `Get-Command aiaudit` 确认路径。
- `init --upgrade` 生成的 `.openfsn/aiaudit/AiAudit.config.js.new` 与 `.bak` 是仅供对照/回滚的迁移辅助物，不会当作受保护业务变更；真实 `AiAudit.config.js` 的改动仍照常审计。
- 新 Git host 的 `init` 会为播种文档写入 bootstrap `doc-op` proof，并以 `balanced` 开始：`host-project-rules.missing` 仅作 warning 提示；切换 `strictness: 'strict'` 或加入项目规则后按严格门禁执行。

#### proof 与临时目录

- 只补当前文档状态证据时，使用 `aiaudit doc update --file <path> --refresh-proof --reason <text> --json` 生成受控 `doc-op` refresh proof，不改正文。
- 宿主仓库通常忽略 `.openfsn/aiaudit/temp/` 和 `doc-sessions/`，保留 `doc-ops/` 对应证明；正式收口按 `doc stage-closeout` 精确暂存。

---

### AI 与人工工作流

1. 在宿主仓库根运行 `aiaudit config explain --json`，核对当前配置来源与 `protectedDirs`。
2. 若改动在受保护目录，优先检查是否需要方案文档。
3. 修改规则时，优先在宿主 `AiAudit.config.js` 配置层完成，避免硬编码到引擎实现。
4. 修改核心引擎源码或模板契约后，运行 `npm run tpl:generate-allowlist` 同步更新 `Audit/Template/TemplateAllowlist.json`。
5. 修改宿主项目后运行 `aiaudit audit --json` 核对阻断、警告与通过分组，并使用 `aiaudit verify --latest --json` 复核证据链。

---

### 受管文档失败恢复与提示词升级

#### 业务成功判定

- `doc diagnose` 的 exit 0 或 `ok:true` 只表示诊断命令完成；文档有效还必须 `valid:true`，指定 section 时还必须 `section.locatable:true`。
- `verify --fast` 返回 `verified:false` 时只是验证建议；`audit` 必须检查 `blocking`、warning 分类和最终结论，`doc close` 必须检查 `status`、`blockers` 与正式 receipt。

#### 失败恢复边界

1. 受管正文统一使用 `doc update → answer → preview → apply`；失败后先核对同一文件的 section ID、action、字段和内容限制。
2. 参数、action 或内容错误必须修正后重试原命令，不能转为直接编辑。
3. 只有确认命令无法表达具体修改时，才允许限定到该 `file` 与 `sectionOrField` 的最小直接回退，并记录 `failedInvocation` 和具体 `reason`。
4. 回退后重新运行 `doc diagnose`；正文合法后可用 `doc update --refresh-proof --reason <text>` 绑定当前 hash。

#### 历史验收原件缺失恢复

优先从提交、备份或制品原件恢复相同字节；仅在核实旧 proof 或 receipt 原件确实无法恢复后，使用 `doc recover-acceptance`。目标 Plan 和所选旧 doc-op 须与 Git HEAD 和 index 字节一致，清单根字段为 `schemaVersion: 1` 和 `members` 数组：

```bash
aiaudit doc recover-acceptance --file <PlanV1> --manifest <manifest.json> --reason "<原件不可恢复的核查结论>" --json
aiaudit doc recover-acceptance --file <PlanV1> --manifest <manifest.json> --reason "<同一核查结论>" --apply --preview-hash <previewHash> --json
```

恢复记录不直接产生验收通过；需按现行原命令重跑对应验证并将新 proof 传给 `doc closeout`。

#### 升级已有宿主项目提示词

1. 安装新版后重开终端，先运行 `aiaudit --version` 与 `aiaudit doctor --json`。
2. 在目标仓库根运行 `aiaudit init --upgrade --json`；命令只替换 `<!-- aiaudit:auto-generated:start -->` 到 `<!-- aiaudit:auto-generated:end -->` 自动区块，保留宿主自定义正文。
3. 检查 JSON 中 `projectPrompt.compliant:true` 和 `projectPrompt.aiauditBlockUpdated`，并人工核对 diff。
4. 对照 `.openfsn/aiaudit/AiAudit.config.js.new` 与 `.bak` 合并所需配置后清理 sidecar，并运行项目测试与 `aiaudit audit`。

#### 受管元数据与 tracked plain 边界

- GuideV1 / UniversalV1 支持通过受控 `doc update` 维护 `metadata.version` / `metadata.datetime`；PlanV1 支持模板枚举 `metadata.status`，其他身份字段与绕过仍被拒绝。
- 新受管文档走 `doc create → answer/preview/apply → diagnose(valid:true) → audit`。已跟踪的普通 Markdown（tracked plain）不可直接用 `doc create` 覆盖，仅在合法迁移或恢复并确认正文合规后，通过 `doc update --refresh-proof` 绑定当前内容哈希并保留证明。

---

## 示例

### `excludePatterns` 示例

```js
excludePatterns: [
  /^docs\/backup\//,
  /^Vendor\//,
  /^(?!docs\/README\.md$).+\/README\.md$/,
],
```

### `cochangeRules` 最小示例

```js
cochangeRules: [
  {
    id: 'task-api-requires-doc',
    whenAnyChanged: [/^src\/api\/.*\.(js|mjs|ts)$/],
    requireAnyChanged: [/^docs\/api\/.*\.md$/],
    level: 'failure',
    message: '接口源码已变更，请同步更新对应接口文档。',
  },
],
```

---

## 附录

### 系统模板一览（`Templates/System/`）

| 模板 | 验证意图 | 典型使用场景 |
|---|---|---|
| **DecisionV1** | 决策有据 | ADR、技术选型、治理决策 |
| **SpecV1** | 定义准确 | 需求规范、接口与系统规格 |
| **PlanV1** | 方案可行 | 实施方案、迁移计划、项目提案 |
| **ReportV1** | 结论有证 | 审计报告、分析报告、事故报告 |
| **GuideV1** | 操作可行 | 使用指南、操作手册、运维说明 |
| **PolicyV1** | 义务明确 | 编码规范、安全策略、SLA |
| **WorkflowV1** | 执行有序 | CI/CD 流程、审计流程、发布流程 |
| **ArchitectureV1** | 边界清晰 | 系统架构、模块职责与依赖方向 |
| **ApiV1** | 契约完整 | 接口参数、返回值、错误与兼容性 |
| **ProjectPromptV1** | 入口统一 | 项目级 AI 协作入口（`AGENTS.md`） |
| **UniversalV1** | 结构完整 | 无法归类时的通用兜底 |

### 第三方许可

三个改编自 Superpowers 的技能及完整 MIT 许可文本见 [`Templates/skills/THIRD_PARTY_NOTICES.md`](Templates/skills/THIRD_PARTY_NOTICES.md)。本包自身按 Apache-2.0 授权，见 [`LICENSE`](LICENSE)，内嵌 `marked` 许可见 [`Vendor/marked/MARKED-LICENSE.md`](Vendor/marked/MARKED-LICENSE.md)。

### 配置结构与规则总览

- 配置分三层：`AuditDefaults.config.js` 是跨项目默认值，宿主 `.openfsn/aiaudit/AiAudit.config.js` 写项目差异，`projectProfiles` 用路径前缀覆盖子项目差异。
- 宿主专属规则只写宿主配置，尤其是 `protectedDirs`、`cochangeRules`、`requiredPaths`、`directDependencyRules`、`externalTools` 和 `sources`。

### Trust Loop 与退出码语义

- 默认主链是 `Git Diff -> Document Gate -> document-rules -> Doc Anchor -> cochangeRules -> Trust Loop`；没有第二执行入口。
- 唯一退出码契约：
  - `0`：审计通过；
  - `1`：规则失败（例如 `cochangeRules`、`staged-secrets`、源码规模超限等）；
  - `2`：Document Gate 阻断或宿主未就绪（`host-bootstrap.not-initialized`）；
  - `3`：内部一致性或 Trust Loop 校验违例。

---

## 常见问题

- **Q: 为什么“没有任何文件被检查”？**
  - A: 当前没有 Git 变更，脚本会直接输出“没有可审计变更”。

- **Q: 为什么改一个文件就失败？**
  - A: 该文件可能命中了 `protectedDirs`，且没有匹配到受管方案文档或相应规则。

- **Q: 文档格式可以定制吗？**
  - A: 可以配置受管路径、模板和必备 section。AIEP front matter 默认要求 `id`、`type`、`protocol`、`template`、`status`、`module`、`version`、`datetime` 八字段，允许追加扩展字段；`planDocPatterns` 仅建议作为历史兼容兜底，Document Gate 默认不使用它。

---

## 常用维护与校验命令

- **重生成模板完整性白名单**：`npm run tpl:generate-allowlist`（修改核心 `Audit/`、`Templates/`、`TemplateDiff/` 或 `GitHooks/` 后执行）
- **构建单文件可执行程序**：`npm run build:windows` / `npm run build:linux` / `npm run build:all`
- **只读导出受管文档层级树**：`aiaudit hierarchy`（加 `--full` 获取 features/tests/anchors 明细，加 `--json` 输出机器可读结构）
- **校验最新审计凭证**：`aiaudit verify --latest --json`
- **扫描暂存区疑似密钥**：`aiaudit security staged-secrets --json`
