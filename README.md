# OpenFSN-AIAudit

简体中文 | [English](README.en.md)

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)

## 让 AI 少跑偏，让你少操心。

在项目里运行 `aiaudit init --git`，把开发规范、项目记忆和提交检查交给一套工具。**38 个 Skills、19 种文档模板、5 种 AI 工具接入、2 道 Git 门禁**。把计划、进度、日志、任务和经验留在仓库，换个 AI 也能接着干。

[快速上手](#安装与快速开始) · [开源主页 HTML](docs/index.html) · [手机竖屏演示 HTML](docs/short.html) · [使用指南](GUIDE.md)

下载仓库后直接打开 `docs/index.html` 即可离线体验交互演示。

**AI 改了接口，漏了文档，能提交吗？** 在 TaskFlow 示例里，我们配置了接口与文档联动规则。两个字段测试都通过了，提交仍被拦下。补齐接口文档后，阻断从 1 项降到 0 项，保留了 3 条警告。页面提供规则原文和六步回放。

![TaskFlow 实测，提交前检查指出遗漏的接口文档](docs/gate.png)

## 核心特性

- **受管文档门禁（Document Gate）**：基于结构化模板契约（`PlanV1`、`ArchitectureV1`、`SpecV1`、`GuideV1` 等）验证 front matter、章节结构、锚点与文档生命周期。
- **可配置工程规则**：针对 Git 变更集检查目录白名单、源码体量治理、协同变更、敏感密钥扫描（`aiaudit security staged-secrets`）与自定义宿主规则。
- **Trust Loop 证据闭环**：每条规则产出可验证的 Proof、只读 DCF 一致性锚点与唯一退出码契约（`0` 通过、`1` 规则失败、`2` 文档门禁/宿主未就绪阻断、`3` 内部一致性违例）。
- **零第三方运行时依赖**：纯 JavaScript（Node.js `>=20`），既可通过本地源码安装全局 CLI，也可按需打包为 Windows / Linux 单文件可执行程序。
- **宿主零配置接入**：一条 `aiaudit init` 命令即可为任意 Git 仓库生成 `.openfsn/aiaudit/` 治理骨架与可选本地 Git Hooks。

## 安装与快速开始

先准备 **Git** 与 **Node.js >= 20**（推荐 Node.js 22 LTS）。当前为产品源码公开版，可从克隆后的仓库根目录直接全局安装本地包：

```bash
git clone https://github.com/openfsn/OpenFSN-AIAudit.git
cd OpenFSN-AIAudit
npm install --global . --install-links
```

也可以不进行全局安装，直接通过 Node 运行仓库入口：

```bash
node AIAudit.js --version
node AIAudit.js help
```

> 预编译的 GitHub Releases 单文件发行包与 npm 公开包（`@openfsn/aiaudit`）计划在后续里程碑提供。如需从源码自行构建单文件可执行程序，可在本地安装构建依赖后执行 `npm run build:all`（产物输出到 `dist/bin/`）。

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
| `aiaudit security staged-secrets --json` | 扫描暂存区新增行中的疑似密钥与凭据 |

更多宿主接入细节、规则配置与运维边界见 [使用指南（GUIDE.md）](GUIDE.md)。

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
├── docs/                   # 开源交互演示主页与示意图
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
- [问题反馈（GitHub Issues）](https://github.com/openfsn/OpenFSN-AIAudit/issues)

## 许可协议

本项目采用 [Apache-2.0](LICENSE) 开源许可协议。第三方改编内容与内嵌组件许可见 [第三方许可声明](Templates/skills/THIRD_PARTY_NOTICES.md) 与 [Vendor/marked 许可](Vendor/marked/MARKED-LICENSE.md)。
