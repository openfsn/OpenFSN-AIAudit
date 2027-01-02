# OpenFSN-AIAudit — 面向 AI 开发的工程规范、项目记忆、文档门禁与可信审计 CLI

简体中文 | [English](README.en.md)

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)
[![Release](https://img.shields.io/badge/release-v0.2.21-blue.svg)](https://github.com/openfsn/OpenFSN-AIAudit/releases/tag/v0.2.21)

## 让 AI 少跑偏，让你少操心。

在项目里运行 `aiaudit init --git`，把开发规范、项目记忆和提交检查交给一套工具。**38 个 Skills、19 种文档模板、5 种 AI 工具接入、2 道 Git 门禁**。把计划、进度、日志、任务和经验留在仓库，换个 AI 也能接着干。

| 维度 | 说明 |
|---|---|
| **适用场景** | AI Coding 工程治理、Spec-Driven Development（文档先行）、跨会话项目记忆、Git 提交前联动门禁、暂存区密钥扫描、Node / TypeScript / Vitest 可信验收收口 |
| **兼容 AI 工具** | `aiaudit init` 自动为 **Codex、Claude Code、Cursor、Antigravity、OpenFSN-AI** 补齐提示词与 38 个内置 Skills；并通过标准 `AGENTS.md` 入口兼容 **Windsurf** 等遵循 `AGENTS.md` 规范的 Coding Agents |
| **核心关键词速览** | `ai-coding` · `ai-governance` · `spec-driven-development` · `project-memory` · `document-gate` · `trust-loop` · `git-hooks` · `secret-scanning` · `zero-runtime-dependencies` |
| **AI & Web 入口** | [在线交互演示（Pages）](https://openfsn.github.io/OpenFSN-AIAudit/) · [AI 检索摘要（`llms.txt`）](https://openfsn.github.io/OpenFSN-AIAudit/llms.txt) · [v0.2.21 发行包](https://github.com/openfsn/OpenFSN-AIAudit/releases/tag/v0.2.21) |

[快速上手](#安装与快速开始) · [离线主页 HTML](docs/index.html) · [手机竖屏演示 HTML](docs/short.html) · [使用指南](GUIDE.md) · [变更日志](CHANGELOG.md)

下载仓库后直接打开 `docs/index.html` 即可离线体验交互演示。

**AI 改了接口，漏了文档，能提交吗？** 在 TaskFlow 示例里，我们配置了接口与文档联动规则。两个字段测试都通过了，提交仍被拦下。补齐接口文档后，阻断从 1 项降到 0 项，保留了 3 条警告。页面提供规则原文和六步回放。

![TaskFlow 实测，提交前检查指出遗漏的接口文档](docs/gate.png)

## 核心特性

- **受管文档门禁（Document Gate）**：基于结构化模板契约（`PlanV1`、`ArchitectureV1`、`SpecV1`、`GuideV1` 等 19 种系统模板）验证 front matter、章节结构、锚点与文档生命周期。
- **可配置工程规则**：针对 Git 变更集检查目录白名单、源码体量治理、协同变更、敏感密钥扫描（`aiaudit security staged-secrets`）与自定义宿主规则。
- **Trust Loop 证据闭环**：每条规则产出可验证的 Proof、只读 DCF 一致性锚点与唯一退出码契约（`0` 通过、`1` 规则失败、`2` 文档门禁/宿主未就绪阻断、`3` 内部一致性违例）。
- **纯 TS 原生测试映射与大变更集优化（0.2.21+）**：支持在 `commandProfile.commands` 显式登记 Vitest（`vitest-json`）、Node 直接脚本及带白名单 `--experimental-strip-types` 的纯 `.ts`/`.mts`/`.cts`/`.tsx` 与 `node --test --test-reporter=tap` 命令，并通过 `numstat` 批量去重、diff 缓存与批量 `git cat-file --batch` 优化大规模删除变更集审计耗时。
- **零第三方运行时依赖**：纯 JavaScript（Node.js `>=20`），提供 Windows / Linux x64 预编译单文件可执行程序，也支持通过本地源码或 `.tgz` 归档安装全局 CLI。
- **宿主零配置接入**：一条 `aiaudit init` 命令即可为任意 Git 仓库生成 `.openfsn/aiaudit/` 治理骨架与可选本地 Git Hooks。

## 安装与快速开始

### 方式一：下载 GitHub Releases 预编译单文件（推荐）

前往 [v0.2.21 Releases 页面](https://github.com/openfsn/OpenFSN-AIAudit/releases/tag/v0.2.21) 下载对应平台程序，并按同版 `SHA256SUMS.txt` 校验哈希后运行：

```powershell
# Windows (x64)
.\OpenFSN-AIAudit-win-x64.exe install --global
aiaudit --version
```

```bash
# Linux (x64) —— 安装后将 ~/.openfsn/aiaudit/bin 加入 PATH 并重开终端
chmod +x OpenFSN-AIAudit-linux-x64 && ./OpenFSN-AIAudit-linux-x64 install --global
aiaudit --version
```

### 方式二：从源码或 Release 归档包安装（需要 Git 与 Node.js >= 20）

```bash
# 从源码仓库全局安装
git clone https://github.com/openfsn/OpenFSN-AIAudit.git
cd OpenFSN-AIAudit
npm install --global . --install-links

# 或从 GitHub Releases 下载 openfsn-aiaudit-0.2.21.tgz 离线安装
npm install --global ./openfsn-aiaudit-0.2.21.tgz
```

也可以不进行全局安装，直接通过 Node 运行仓库入口：

```bash
node AIAudit.js --version
node AIAudit.js help
```

安装后重开终端，进入你自己的项目根目录。确认已有 Git 钩子并备份自定义规则。初始化会补齐项目配置、编辑器提示词和技能，按需初始化 Git 并安装提交门禁。

```bash
aiaudit --version
aiaudit init --git
aiaudit doctor --json
aiaudit gate status --json
```

已有 Git 仓库只想生成配置时使用 `aiaudit init --json`。新项目先核对并单独提交治理配置，再修改业务代码。用 `aiaudit audit` 检查改动，按报告修复后用 `aiaudit verify --latest --json` 复核审计凭证，业务测试仍需单独运行。

### 常用命令速览

| 命令 | 说明 |
|---|---|
| `aiaudit help` | 查看所有受支持命令索引 |
| `aiaudit init --json` | 在当前 Git 仓库初始化 `.openfsn/aiaudit/` 宿主配置 |
| `aiaudit doctor --json` | 检查宿主配置、引擎版本与就绪状态 |
| `aiaudit audit --json` | 审计当前 Git 变更并输出机器可读报告 |
| `aiaudit doc list --json` | 列出受管文档清单与状态 |
| `aiaudit doc create / update / closeout` | 按 `answer → preview → apply` 会话维护受管文档与证据 |
| `aiaudit verify plan --file <PlanV1> --fast --json` | 读取 Plan 与 `commandProfile` 输出对应测试建议命令 |
| `aiaudit security staged-secrets --json` | 扫描暂存区新增行中的疑似密钥与凭据 |

更多宿主接入细节、纯 TS 测试映射配置与运维边界见 [使用指南（GUIDE.md）](GUIDE.md)。

## 仓库结构

**公开范围说明**：本仓库公开完整可运行、可修改、可打包的产品源码与演示主页；内部研发测试全集、自审工程 CI 与历史研发文档保留在内部研发仓。

```text
OpenFSN-AIAudit/
├── AIAudit.js              # CLI 主入口（@openfsn/aiaudit）
├── CliText.js              # CLI 帮助与交互文本
├── AuditDefaults.config.js # 引擎基线默认配置
├── Audit/                  # 规则引擎、Document Gate、Trust Loop、验收与配置治理
├── Templates/              # 系统模板契约与内置技能模板
├── Schemas/                # JSON Schema 契约
├── GitHooks/               # 本地 Git 提交钩子与 PR 标签检查
├── bootstrap/              # 宿主仓库初始化脚手架模板
├── Vendor/                 # 内嵌第三方解析器（marked 等）
├── TemplateDiff/           # 模板契约语义差异对比工具
├── docs/                   # 开源交互演示主页、示意图与 AI/SEO 索引（llms.txt/sitemap.xml）
├── GUIDE.md                # 宿主接入、配置与运维指南
├── package.json            # 包元数据与构建/完整性脚本
├── package-lock.json       # 根依赖锁定文件
├── SOURCE-MANIFEST.json    # 当前公开候选派生清单（非历史 proof）
└── LICENSE                 # Apache-2.0 开源许可协议
```

## 从源码构建与模板维护

引擎运行时零第三方 npm 依赖（Node.js `>=20`）。如需修改核心 `Audit/`、`Templates/`、`GitHooks/` 或自行打包单文件：

```bash
npm run tpl:generate-allowlist   # 修改核心引擎 JS 或模板契约后重生成完整性白名单
npm run build:windows            # 使用 @yao-pkg/pkg 构建 Windows x64 单文件
npm run build:linux              # 使用 @yao-pkg/pkg 构建 Linux x64 单文件
npm run build:all                # 构建 Windows / Linux 单文件可执行程序
```

## 文档与社区

- [使用与配置指南（GUIDE.md）](GUIDE.md)
- [变更日志（CHANGELOG）](CHANGELOG.md)
- [贡献指南（CONTRIBUTING）](CONTRIBUTING.md)
- [安全策略（SECURITY）](SECURITY.md)
- [GitHub Releases (v0.2.21)](https://github.com/openfsn/OpenFSN-AIAudit/releases/tag/v0.2.21)
- [问题反馈（GitHub Issues）](https://github.com/openfsn/OpenFSN-AIAudit/issues)

## 许可协议

本项目采用 [Apache-2.0](LICENSE) 开源许可协议。第三方改编内容与内嵌组件许可见 [第三方许可声明](Templates/skills/THIRD_PARTY_NOTICES.md) 与 [Vendor/marked 许可](Vendor/marked/MARKED-LICENSE.md)。
