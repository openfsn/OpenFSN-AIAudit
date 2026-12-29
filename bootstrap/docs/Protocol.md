# AIEP 协议摘要

AIEP（AI Engineering Protocol）是让 Markdown 文档成为**机器可校验工程契约**的协议：
front matter 声明文档身份，模板契约（`*.tpl.json`）锁定章节结构，
锚点把文档条目与代码互相绑定。`aiaudit` 的文档类规则都建立在这套协议上。

本文是写作时即可用的摘要版；字段与词表的运行时真值在引擎内置常量与模板契约里，
拿不准就跑一遍 `aiaudit audit`，缺什么它会逐条指出。

## front matter：八个必填字段

每篇受管 Markdown 以 YAML front matter 开头，八个字段全部必填：

```
---
id: my-feature-plan
protocol: aiep@1.0
template: PlanV1
type: doc.plan
status: active
module: core
version: "1.0"
datetime: "2026-06-06T12:00:00+08:00"
---
```

| 字段 | 含义 | 取值要求 |
|------|------|----------|
| `id` | 文档唯一标识，锚点用它引用本文档 | 全仓唯一，kebab-case |
| `protocol` | 协议版本 | 形如 `aiep@1.0`（`aiep@主.次`） |
| `template` | 绑定的模板契约 id | 必须是已安装模板，如 `PlanV1`；**绑定看这里，与文件名无关** |
| `type` | 文档类型 | 封闭枚举（30 内置 + 宿主配置扩展），与模板松绑，如 `doc.plan`、`doc.design`；见下「type 词表」 |
| `status` | 生命周期状态 | 取所绑定模板契约的枚举（常见：`draft` / `active` / `done` / `deprecated`） |
| `module` | 所属模块 | 项目自定义的模块名 |
| `version` | 文档版本 | 字符串；**每次内容变更必须递增** |
| `datetime` | 最后修改时间 | ISO 8601（`Z` 或 `+08:00` 时区偏移）；**随 version 一起更新** |

## 19 个系统模板

随 `aiaudit init` 复制到 `Templates/System/`，指纹登记、自动升级（你别手改它们；
要定制就在 `Templates/` 根放自建模板）：

| 模板 | 用途 |
|------|------|
| `PlanV1` | 实施计划（目标 / 方案 / 验收记录） |
| `SpecV1` | 规格说明 |
| `DecisionV1` | 决策记录（ADR） |
| `ArchitectureV1` | 架构文档 |
| `DesignV1` | UI / 视觉设计（布局 / 设计 token / 交互状态 / 响应式） |
| `ApiV1` | 接口文档 |
| `GuideV1` | 操作指南 |
| `WorkflowV1` | 工作流程 |
| `PolicyV1` | 策略 / 红线 |
| `ReportV1` | 报告 |
| `LogV1` | 工作日志 |
| `ProgressV1` | 进度跟踪 |
| `TaskListV1` | 任务清单 |
| `LessonsV1` | 教训库 |
| `ProjectPromptV1` | 项目提示词（AGENTS.md / CLAUDE.md 等） |
| `PromptV1` | 提示词资产 |
| `SkillV1` | 技能定义 |
| `AgentV1` | 智能体定义 |
| `UniversalV1` | 通用兜底（没有合适专用模板时） |

**系统模板 vs 用户模板**：`Templates/System/` 随 exe 分发、`TemplateAllowlist.json`
登记指纹、没改过自动升级；用户自建模板放 `Templates/` 根，自己维护、不被覆盖。

## type 词表（封闭枚举）

`type` 不是自由字符串，而是**封闭枚举**：30 个内置取值 + 宿主在 `AiAudit.config.js`
声明的扩展集。`type` 与 `template` **松绑**——`template` 定章节结构契约，`type` 定领域分类；
每个模板有默认 `type`，但 `type` 枚举数大于模板数（部分领域 `type` 没有专属模板，
落 `DesignV1` / `SpecV1` / `UniversalV1` 等通用结构）。

30 个内置 `type`（均带 `doc.` 前缀）：

- 模板默认（18）：`doc.plan` `doc.spec` `doc.decision` `doc.architecture` `doc.api`
  `doc.guide` `doc.workflow` `doc.policy` `doc.report` `doc.log` `doc.progress`
  `doc.tasklist` `doc.lessons` `doc.prompt` `doc.skill` `doc.agent` `doc.universal` `doc.design`
- 领域扩展（12）：`doc.ui` `doc.test` `doc.audit` `doc.command` `doc.schema` `doc.template`
  `doc.code` `doc.package` `doc.implement` `doc.standard` `doc.config` `doc.data`

宿主要新增领域 `type`，在 `AiAudit.config.js` 配置扩展集声明即可，不必改引擎核心。
取值落在枚举外时审计会指出（迁移期为提示级，现存偏差迁移完成后转失败级）。

## *.tpl.json 契约怎么读

模板契约是纯 JSON，核心就四块（以 `UniversalV1` 节选为例）：

```json
{
  "id": "UniversalV1",
  "metadata": {
    "required": ["id", "protocol", "template", "status",
                 "module", "version", "datetime", "type"]
  },
  "sections": {
    "documentTitle": { "id": "title", "title": "文档标题" },
    "required": [
      { "id": "overview", "title": "概述", "bodyFormat": "markdown" }
    ]
  },
  "audit": { "templateBindingRequired": true, "lockVersion": true }
}
```

- `metadata.required`：front matter 必填字段清单。
- `sections`：章节要求——每节有 `id`（锚定用英文 id）与 `title`（本地化标题），
  文档里写成 `## overview [概述]` 这种"id 左、标题右"的形式；`required` 里的节缺一不可。
- `audit`：审计开关——`templateBindingRequired`（必须绑定才放行）、
  `lockVersion`（版本锁定，内容变更必须递增 version）。
- `evolution.mode: addOnly`：模板自身只增不破坏（已有文档不会因模板升级而失效）。

## 锚点模型（P / F / T）

文档条目与代码通过锚点互相绑定：

- **代码侧**：源文件头部注解 `// @aiep <docId>#feature/<featureId>`，
  声明"本文件实现了那篇文档里的那个 feature"。
- **文档侧**：计划类文档维护 feature 条目（F）与验收条目（T），
  policy 条目（P）声明约束。

状态词表（引擎常量锁定）：

| 条目 | 词表 |
|------|------|
| feature | `done` / `partial` / `pending` / `blocked` |
| acceptance | `pass` / `fail` / `pending` / `blocked` |

`done` 的 feature 必须带证据字段：`files=`（实现文件）与 `tests=`（验证方式）。

改了带锚点的代码而不更新对应文档（最常见：往计划的 acceptanceRecords 追加一条验收），
code-anchor / cochange 规则会拦下——这正是"文档跟上代码"的机检实现。

## acceptanceRecords 写法

验收记录是单行条目，按 `datetime` **倒序**排列（最近在上）：

```
- test/<id>: <pass|fail|pending|blocked>: <验收说明>; covers=policy/<id>; reviewed=<who>; datetime=<ISO8601>
```

实例：

```
- test/host-bootstrap: pass: 全新仓库 init 后 19 模板齐备，npm run test 全 PASS; covers=policy/migration; reviewed=duokexin; datetime=2026-06-06T20:00:00+08:00
```

- `covers=` 指向本文档中的 policy 条目（可多个，逗号分隔）。
- `reviewed=` 写验收人或角色。
- 倒序由规则机检（acceptance-records-not-descending），新条目永远插在最上面，
  且 datetime 必须晚于现有最新条目。

## 生命周期

1. **创建**：补全八字段 front matter，按模板写齐必需章节，`status` 起于草稿态。
2. **演进**：每次内容变更，`version` 与 `datetime` 必须一起递增——
   这是版本锁定（`lockVersion`）的机检要求。
3. **验收**：落地的工作在 acceptanceRecords 追加 `pass` 条目，feature 置 `done` 并附证据。
4. **退役**：不再生效的文档置 `deprecated`，不要直接删除（避免锚点与引用悬空）。

## 进一步

- 文档规则踩中后怎么修：见 `Rules.md` 第一、二、三组
- 模板指纹与自防护机制：见 `Architecture.md`
- 项目提示词（AGENTS.md 等）接入 `ProjectPromptV1`：见工作区 README
