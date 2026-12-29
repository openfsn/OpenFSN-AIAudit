# AIAudit 工作区（`.openfsn/aiaudit`）

AIAudit 在你提交前检查改动的**文档和代码**是否合规——front matter 是否齐全、
章节结构对不对、文档与代码的锚点有没有对上。它不绑定任何 AI 编辑器，
人与 AI 协作的仓库都适用。本目录是它的工作区，
配置、模板和说明由 `aiaudit init` 生成，**可以提交到 Git**。`audit` 不自动补齐这些文件，
但会写入 `TrustLoop/` 审计记录；相同输入可重用并改写同一 `osfile-<inputHash>` 目录。
需要保全每次执行时，先为该次命令设置全新 `AIAUDIT_TRUST_LOOP_ARTIFACT_DIR`，详见 `docs/Commands.md`。

## 上手（首次 4 步）

1. **打开交互模式（首次）**：在拿到的可执行文件所在目录运行 exe：
   ```
   OpenFSN-AIAudit.exe
   ```
   进入 `aiaudit>` 交互提示符后输入：
   ```
   install --global
   ```
   它把自己复制到 `~/.openfsn/aiaudit/bin`，并自动把该目录加入用户 PATH。
   安装完成后**重开终端**，之后任意目录都能直接敲 `aiaudit`。
   Linux 单文件也可运行 `install --global`，再自行将 `~/.openfsn/aiaudit/bin` 加入 PATH。

2. **进入你的项目目录**：重开终端后运行 `cd <你的项目>`。

3. **初始化工作区**：
   ```
   aiaudit init --git
   ```
   建 Git 仓库（已有则跳过）、安装提交钩子、生成配置与文档，并把 AIAudit
   skills 同步到已存在的用户级编辑器目录（如 `~/.codex/skills`、`~/.cursor/skills`、
   `~/.claude/skills`、`~/.gemini/config/skills`、`~/.openfsn-ai/skills`）。默认保留同名技能。先用 `aiaudit doctor --json` 检查差异并备份，确需替换全部目标的同名技能时才用 `aiaudit init --overwrite-skills`。之后每次 `git commit`
   会自动跑审计，不合规就挡下。

4. **按需改规则**（可选）：编辑 `.openfsn/aiaudit/AiAudit.config.js`。

装好后随时检查当前改动：`aiaudit audit`（只看 Git 变更集；裸跑 `aiaudit` 不带参数只显示概览，不审计）。

## 这个目录里有什么

| 文件 | 作用 | 要不要动 |
|------|------|----------|
| `AiAudit.config.js` | 你的项目规则（覆盖默认值） | 想调规则时改这里 |
| `Templates/System/*.tpl.json` | 文档模板契约，已内置 18 种系统文档类型 | 一般不用动 |
| `Templates/*.tpl.json` | 你自建的模板放这里（与 `System/` 系统模板分开） | 需要时新增 |
| `TemplateAllowlist.json` | 模板指纹登记，防止被悄悄篡改 | 改了模板才更新 |
| `docs/` | 四篇详细文档：命令、规则、协议、架构 | 想深入时读 |
| `TrustLoop/` | 每次检查的证明产物 | **别提交**（已自动忽略） |

模板由文档 front matter 的 `template` 字段绑定（与文件名无关）；想知道某类
文档要哪些字段，直接 `aiaudit audit` 跑一遍，缺什么它会指出来。

## AI 接手必读

刚接手这个仓库的 AI（或人），先记住七条，再按需读 `docs/`：

1. **提交前跑 `aiaudit audit`**，按报告逐条修，全绿再提交（装了 gate 钩子会自动跑）。
2. **改受管文档**（带 front matter 的 Markdown）须同步递增 `version` 与 `datetime`。
   ProgressV1 使用正文更新操作中的 `metadata.version`、`metadata.datetime` 显式字段，
   与正文同一事务提交；不通过 `replace-document` 改写其受保护元数据。其他模板以当前 `doc update` 表单和帮助为准。
3. **模板 / 配置 / TemplateAllowlist.json 是受保护文件**，改动须单独提交后复跑。
4. **`TrustLoop/` 是审计证据产物**，永远不要提交（已自动 gitignore）。
5. **看不懂某条规则时跑 `aiaudit config explain`** 查当前生效的规则与阈值，别靠猜。
6. **同一文档的相关修改优先一次提交**：`aiaudit doc update --file <path> --answers-file <json> --apply --json`；新建用 `aiaudit doc create --template <id> --out <path> --answers-file <json> --apply --json`。answers JSON 的格式随版本演进，以 `aiaudit help doc update` / `aiaudit help doc create` 为准。内部仍走 `answer → preview → apply`，一次普通写入最多一个 doc-op。失败后先核对同一文件的 section ID、action、字段和内容限制；参数、action 或内容错误必须修正后重试原命令。
7. **同时检查退出码和业务字段**。`doc diagnose` 的 exit 0 或 `ok:true` 只表示命令完成，文档有效还必须 `valid:true`，指定 section 时还必须 `section.locatable:true`；audit/close 还要检查 `blocking`、status、blockers 和 receipt。

只有确认现有命令无法表达具体修改时，才允许限定到该 `file` 与 `sectionOrField`
的最小直接回退，并记录 `failedInvocation` 和具体 `reason`；不得扩大到其他 section、
文档或整文件重写。回退后重新 diagnose；`refresh-proof` 不是 managed apply，也不证明
audit、验收或正文写入过程已经合规。

| 想了解 | 读哪篇 |
|--------|--------|
| 全部命令、退出码、典型工作流、坑点 | [docs/Commands.md](docs/Commands.md) |
| 每条规则查什么、为什么、怎么修 | [docs/Rules.md](docs/Rules.md) |
| front matter 字段、模板、锚点协议（AIEP） | [docs/Protocol.md](docs/Protocol.md) |
| 审计引擎怎么工作、为什么可信 | [docs/Architecture.md](docs/Architecture.md) |

## 让 AIAudit 管你的项目提示词（任意编辑器）

`aiaudit init` 为已发现的编辑器补齐缺少的用户级提示词。项目共用根目录 `AGENTS.md`，已有正文留给用户维护。使用只读的 `aiaudit doctor --json` 查看 `editorPrompts`，由 AI 报告格式和加载差异，经用户确认后再调整。

| 工具 | 默认用户级入口 | 使用提示 |
|---|---|---|
| ChatGPT 的 Codex | `~/.codex/AGENTS.md` | 留意 `CODEX_HOME` 和优先加载的 `AGENTS.override.md` |
| Claude Code | `~/.claude/CLAUDE.md` | v2.1.277 起默认无项目 CLAUDE.md 时可读 AGENTS.md。旧版可在项目 CLAUDE.md 导入 `@AGENTS.md` |
| Antigravity | `~/.gemini/GEMINI.md` | 也检查同目录或 config 下已有的 GEMINI.md、AGENTS.md |
| Cursor | `~/.cursor/AGENTS.md` | 仅作参考，先核对设置中的 User Rules，按需手动合并 |
| OpenFSN-AI | `~/.openfsn-ai/AGENTS.md` | 全局与项目规则依次读入 |

GlobalPromptV1 给出跨项目的结构建议，不会把个人规则纳入项目门禁。ProjectPromptV1 可在对应章节用列表补充规则，或在 `## appendix [附录]` 下增加唯一的 `### teamRules [团队约定]`。未经模板声明的二级标题会触发校验错误。修改受管文件后用 `aiaudit doc diagnose --file AGENTS.md --json` 核对 `valid`。

AIAudit 不绑定某一种 AI 编辑器。项目提示词文件用什么名都行——推荐
`AGENTS.md`（跨编辑器事实标准），`CLAUDE.md`、`.cursorrules`、`GEMINI.md`、
`.github/copilot-instructions.md` 同样适用。给它加一段 front matter，`aiaudit`
就用 `ProjectPromptV1` 模板检查它的结构（绑定看 `template` 字段，**与文件名无关**）：

```
---
id: project-prompt
protocol: aiep@1.0
template: ProjectPromptV1
type: doc.prompt
status: active
module: root
version: "1.0"
datetime: "2026-01-01T00:00:00+08:00"
---
```

然后 `aiaudit audit` 跑一遍，缺哪些必备节（概述、技术栈、架构、常用命令、红线、
文档导航、阶段路线……）它会逐条指出，补齐即可。

仓库还没有 `AGENTS.md` 时，`aiaudit init` 会播种一份本身通过 `ProjectPromptV1` 校验的模板，
待填写处统一标为 `TODO(aiaudit):`，用 `git grep -n --untracked "TODO(aiaudit)" -- AGENTS.md` 列出剩余项。

为什么不只写一份普通的提示词文件：

| 能力 | 普通 AGENTS.md / .cursorrules | AIAudit 受管提示词 |
|------|------|------|
| 结构可机器校验 | 靠人工检查 | `ProjectPromptV1` 契约 + `aiaudit doc diagnose` |
| 命令索引与 CLI 版本同步 | 容易过时 | 自动区块随 `init --upgrade` 更新，定制正文保留 |
| 提交前强制检查 | 无 | `aiaudit audit` 按退出码判定；安装 gate 钩子后（`aiaudit gate install` 或 `init --with-gates`）自动阻断不合规提交 |
| 如实报告完成情况（提示词约定） | 靠自觉 | 种子要求区分已实现 / 局部验证 / 完整验收 / 阻塞 |
| 实施与审计分离（提示词约定） | 通常没有 | 种子要求风险变化交付前由未参与实施的 AI 独立审计 |
| 不绑定产品与模型 | 视写法而定 | 读取 `AGENTS.md` 的 Agent 可直接使用，其他 Agent 可从自身入口文件引用或改名 |
| 上下文成本 | 常写成每轮全量清单 | 条件规则 + 按需导航，详细用法留在 `aiaudit help` |

> front matter 是文件顶部的 YAML 头，部分编辑器会把它当正文显示——
> 确认你的编辑器能容忍再加。

要不要**强制**项目必须有这个文件，由你决定（引擎默认不假定任何文件名）：
在 `AiAudit.config.js` 配 `requiredPaths: ['AGENTS.md']`，缺失即报失败。

## 升级其他项目提示词

全局安装新 EXE 并重开终端后，先用 `aiaudit --version` 和 `aiaudit doctor --json`
确认当前仓库解析到预期版本，再在目标仓库根执行：

```bash
aiaudit init --upgrade --json
```

对于已经纳入 AIEP 管制的 `AGENTS.md`，升级只替换
`<!-- aiaudit:auto-generated:start -->` 到 `<!-- aiaudit:auto-generated:end -->`
自动区块，宿主自定义正文会保留。不要只凭 exit 0 判断完成：还要检查 JSON 中
`projectPrompt.compliant:true`、`projectPrompt.aiauditBlockUpdated`，并人工复核 Git diff。

配置升级先把当前配置备份到 `.bak`，再按升级合同自动补齐适用安全默认，
包括缺失或关闭且为空的 `commandProfile`；JSON 的 `upgrade.autoApplied` 列出实际补齐项。
命令还生成完整 `AiAudit.config.js.new` 供对照，不用脚手架整体替换项目配置。
复核主配置和 sidecar 的 diff 后，运行项目 focused checks、`aiaudit audit` 和适用的
`doc close`；删除 sidecar 前先确认唯一配置与证据保留要求。

## 想了解更多

| 想做的事 | 命令 |
|----------|------|
| 看当前生效的规则与阈值 | `aiaudit config explain` |
| 检查环境是否就绪 | `aiaudit doctor` |
| 看全部命令 | `aiaudit help` |

本目录的 README 与 `docs/` 四篇是出厂文档：运行 `aiaudit init` 时，你没改过的
会随引擎升级自动更新，改过的保留你的版本（会提示）。引擎本体和完整性校验都在
`aiaudit` 可执行文件内，本目录只放你的配置和模板。
