# 内置规则手册

引擎内置约 40 条规则，按职责分 7 组。本文讲每组**查什么、为什么、踩中长什么样、怎么修、
哪些配置键可调**——但不逐条罗列全量清单与阈值（那会过时）：
**实时真值永远以 `aiaudit config explain` 的输出为准**。

调规则的统一入口是 `AiAudit.config.js`；大部分规则还能用 `ruleLevels`
把级别在 failure / warning 之间调档，用 `ruleAllowlist` 对单条规则放行特定路径。

## 一、文档契约

**规则**：document-gate、document-structured-rules、document-naming、document-file-naming、
markdown-heading-structure、markdown-local-links、document-terminology

**查什么**：受管 Markdown 是否有完整 front matter、是否绑定到模板、章节结构是否符合
模板契约；文档 `id`/`type` 命名是否规范；文件名是否踩坏名模式（如"新建文档.md"）；
标题层级是否逐级递进（`#` → `##` → `###` 不跳级）；文内相对链接指向的文件是否存在；
术语用词是否一致。

**为什么**：文档是机器可校验的工程契约（见 `Protocol.md`），结构坏了下游的锚点、
共变、验收校验全部失真。

**踩中样例**：`document-gate.fail: 缺少 front matter 字段 version`；
`markdown-local-links: 链接目标不存在 docs/old-name.md`。

**怎么修**：按报错补字段 / 调结构；front matter 改动记得递增 `version` 与 `datetime`。

**存量验收**：日常审计只看 git 变更集（diff-scoped）；存量受管文档的全量合规验收用
`aiaudit audit --audit-all`——document-rules 深度校验（条目格式、引用一致性、version/datetime
纪律）在全量模式下同样执行。

**可调键**：`documentGate.includePatterns` / `excludePatterns`（哪些 Markdown 受管）、
`documentGate.requireManagedMarkdown`、`documentNaming`（含 `skipPathPrefixes`：支持目录前缀
与精确文件路径）、`badDocumentFileNamePattern`、`documentTemplates`、`templateDirs`。

## 二、锚点与同步

**规则**：code-anchor-rules、cochange-rules、stale-references、protected-document-sync、
dsl-idl-linkage

**查什么**：代码文件头的 `@aiep <docId>#feature/<id>` 锚点是否指向真实文档条目；
改了锚定代码是否同步更新了对应文档；配置的"A 文件变则 B 文件须变"共变对是否满足；
改动里是否引用了已删除 / 改名的旧路径；受保护源码变更是否带了文档变更。

**为什么**：文档与代码的绑定不是注释装饰，是审计的数据来源——锚点失真，
"文档跟上代码"就退化回口头约定。

**踩中样例**：`code-anchor.unknown-doc`（锚点指向的文档不在变更集且索引里找不到）；
`cochange-rules: 修改了 X 但未同步 Y`。

**怎么修**：改代码时把锚定文档（通常是计划的 acceptanceRecords）一起更新；
共变报错按提示补上配对文件的改动。

**可调键**：`docAnchor.includePatterns` / `excludePatterns`、`docAnchorPolicy`、
`cochangeRules`（数组，可增删共变对）、`staleReferencePatterns`、`protectedDirs`。

## 三、计划与验收

**规则**：plan-presence、change-size-requires-plan、验收记录校验
（acceptanceRecords 倒序 / covers / 格式，随 document-structured-rules 执行）

**查什么**：大改动是否有对应计划文档；计划的 `acceptanceRecords` 条目格式是否合法、
是否按 datetime 倒序、`covers=` 是否指向真实 policy 条目。

**为什么**：没有计划的大改动不可审计；验收记录是"改动已被验证"的机器可读证据。

**踩中样例**：`change-size-requires-plan: 改动超过阈值但变更集中没有计划文档`；
`acceptance-records-not-descending`。

**怎么修**：补计划文档或在既有计划追加验收条目（格式见 `Protocol.md`）；
纯文档 / 审计设施改动自动豁免大小限制。

**可调键**：`requiredPlanSections`、变更大小阈值与豁免（`auditInfrastructureDirs` /
`auditInfrastructureFiles`，详见 `aiaudit config explain`）。

## 四、仓库结构

**规则**：root-structure、forbidden-paths、required-paths、script-placement、
source-file-naming、preferred-game-directory

**查什么**：仓库根目录是否只有白名单内的文件 / 目录；变更是否触碰禁入路径
（`node_modules/`、构建输出、系统临时文件）；必须存在的路径是否缺失；
脚本是否放在约定目录；源码文件命名风格是否一致。

**为什么**：结构约定可机检——根目录不长野文件、脚本不散落，接手成本恒定。

**踩中样例**：`root-structure: 根目录出现未登记文件 temp.js`；
`forbidden-paths: 改动包含 node_modules/`。

**怎么修**：把文件挪到约定位置，或把确属合理的新根条目加进白名单。

**可调键**：`allowedRootDirs`、`allowedRootFiles`、`forbiddenPathPatterns`、
`requiredPaths`、`scriptPlacement`。
**注意**：`allowedRootDirs` / `allowedRootFiles` 是**整体覆盖**语义——写 `[]`
会清空内置基线，引发大面积误报（见 `Architecture.md` 配置分层）。

## 五、安全与风险

**规则**：sensitive-files、large-files、risky-file-names、security-critical-keywords、
migration-keywords、discouraged-keywords；按 0054 计划新增的源码规模治理规则为
source-code-size、source-structure-limits

**查什么**：变更是否包含敏感文件（密钥、凭据、`.env`）；超大文件（默认 5MB）；
高危文件名（备份、dump）；改动文本中是否出现安全敏感关键词（鉴权、加密）、
迁移关键词（schema 变更）、不鼓励的写法关键词。

`source-code-size` 按计划只检查配置命中的源码文件：`include` / `exclude` /
`profiles` 决定哪些路径纳入源码规模治理，默认目标阈值为 20KiB warning、
40KiB failure。`legacyBaseline` 只用于已存在的超限源码迁移，应记录原因、
负责人、到期或拆分计划；新增或未登记的超限源码不应借用 baseline 放行。

`source-structure-limits` 按计划是配置驱动的可选轻量扫描：函数/类起始模式、
范围模式、阈值和源码 profile 都来自配置。它只扫描变更源码文件，不引入 AST
或 TS parser，不做全仓深扫；超过 `maxScanBytes` 的文件应跳过结构细扫，避免
慢正则和大文件重复扫描。

**为什么**：这些是"提交前最后一道人眼提醒"——关键词命中多为警告级，
让你确认而不是拦死。

**踩中样例**：`sensitive-files: .env 不应入库`；`large-files: assets/raw.psd (12 MB)`。

**怎么修**：敏感文件移出仓库并轮换凭据；大文件走 LFS 或外部存储；
关键词警告人工确认无误即可继续。

**可调键**：`sensitiveFilePatterns`、`maxFileSizeBytes`、`riskyFileNamePatterns`；
按 0054 计划实现后还包括 `sourceCodeSize`、`sourceStructureLimits`。其余关键词清单见
`aiaudit config explain`。

## 六、配置与治理

**规则**：config-governance、protected-changes、template-binding、host-project-rules、
constants-usage、tool-script-header

**查什么**：`AiAudit.config.js` 是否出现引擎不认识的配置键（直接失败，防拼错静默失效）；
受保护文件（模板 / 配置 / 指纹清单）被改时是否按"单独提交"纪律处理；
受管文档与模板的绑定是否成立；宿主是否补齐了项目级规则；常量是否取自统一真源；
工具脚本是否带规范头注释。

**为什么**：审计器自身的配置与模板若可被随手改动且无人察觉，整个体系的结论不可信
（见 `Architecture.md` 自防护）。

**踩中样例**：`config-governance: 未知配置键 documentGatee`；
`protected-changes: 模板变更须单独提交`。

**怎么修**：照报错改键名；受保护文件改动拆成独立提交后复跑；
`host-project-rules.missing` 警告按 `AiAudit.config.js` 内注释补齐项目规则即可消除。

**可调键**：`ruleAllowlist`、`ruleLevels`、`toolScriptHeader`；
config-governance 的键白名单在引擎内，不可由宿主放宽。

## 七、工程约定

**规则**：commit-message、eslint-configured、direct-dependency-boundary、event-boundary、
external-tools、doc-engineering-rules、package-dependency-note、audit-only

**查什么**：提交信息是否符合约定格式（默认 Conventional Commits：
`feat|fix|docs|test|refactor|chore|ci|build|style|perf|revert(scope): 描述`）；
是否配置了 ESLint；模块间依赖与事件边界是否越界；外部工具调用是否登记；
依赖变更是否附说明。audit-only 是放行说明项：纯文档 / 审计设施改动会被它标记并放宽部分约束。

**为什么**：这些是团队工程纪律的机检版——格式统一的提交信息与受控的依赖边界，
是多人 / 多 AI 协作仓库可维护的底线。

**踩中样例**：`commit-message: "更新代码" 不符合提交信息约定`。

**怎么修**：按格式改提交信息；依赖 / 边界报错按提示补登记或调整引用方向。

**可调键**：`commitMessagePattern`、`externalTools`、`eventBoundary` 级别经 `ruleLevels` 调档。

## 调规则的三板斧

1. **改级别**：`ruleLevels: { largeFiles: 'warning' }`——降档不删除，仍然提醒。
2. **定点放行**：`ruleAllowlist`——对单条规则放行特定路径，留下白名单痕迹。
3. **改阈值 / 清单**：上文各组"可调键"——改的是判定标准本身。

改完跑 `aiaudit config explain` 确认生效；写错键名会被 config-governance 直接拦下。
