// @aiep single-document-logical-transaction-plan#feature/convenience
const DOC_EDIT_EXAMPLES = [
  ['aiaudit doc update --file docs/plan/0001-example.md --answers-file temp/document-update.json --apply --json', '一次提交同一文档的 operations 数组，每项含 section/action/fields；内部仍走 answer、preview、apply，成功最多一个 doc-op。不加 --apply 可分阶段预览。'],
  ['aiaudit doc update --file docs/plan/0001-example.md --json', '启动单文档会话；answer 可提交 operations，或互斥的 {action:"replace-document",body:"完整文档",baseRawHash:"sha256:..."}。全文仍检查身份、模板、结构化字段及验收记录。'],
  ['aiaudit doc update --file docs/plan/0001-example.md --answers-file answers.json --json', '若 PlanV1 的原始字节与 Git HEAD 一致，且仅有标题格式和 documentTitle 空摘要两项阻断，可用 replace-document 同时修复。body 只替换 H1 方括号标题并插入摘要；使用返回的会话先 preview 再 apply。'],
  ['aiaudit doc create --template PlanV1 --out docs/plan/0001-example.md --json', '启动 PlanV1 create 会话，返回字段 schema 与 session。'],
  ['aiaudit doc create --template PlanV1 --out docs/plan/0001-example.md --id doc-create-fast-summary-plan --module root --parent "[0083](./0083-example.md)" --title "快速创建最小切片" --summary "创建 draft PlanV1 骨架。" --apply --json', '以最小显式参数直接创建 draft PlanV1，并返回低 token 编辑契约。'],
  ['aiaudit doc create --template ArchitectureV1 --out docs/architecture/0001-example.md --answers-file temp/architecture-answers.json --apply --json', 'answers-file 接受完整字段 map 或互斥的 {document:"完整文档"}；一条命令完成校验、创建及一份 doc-op，拒绝覆盖已有文件。'],
  ['aiaudit doc create preview --session <id>', '预览当前 create session 的摘要、diagnostics 与 previewHash；需要正文时加 --content。'],
  ['aiaudit doc create apply --session <id> --json', '仅在 preview 之后写入文档并生成 doc-op proof；跳过 preview 会被拒绝。'],
  ['aiaudit doc update --file docs/plan/0001-example.md --section acceptanceRecords --json', '启动 update 会话：支持已有或可信模板可选 H2，返回字段与 baseHash。'],
  ['aiaudit doc update --file docs/plan/0001-example.md --section featureList --action set-status --json', '更新结构化 featureList 状态；也可在 answer 中用 featureStatuses JSON 数组一次更新多项，每项仅含 featureId 和 status。currentStatus 使用 replace-subsection，普通正文 section 可用 replace-section/prepend/append/replace-line（按H2中的唯一完整行替换）。'],
  ['aiaudit doc update --file docs/plan/0001-example.md --section acceptanceRecords --action move-record --json', '仅修复验收记录倒序；在 answer 中将 moves 字段设为 JSON 数组，例如 [{"recordId":"example","toIndex":0}]，索引从 0 开始；全部移动在最终 Gate 通过后一次应用。'],
  ['aiaudit doc update answer --session <id> --answers-file temp/plan-metadata-answers.json --json', 'PlanV1、DecisionV1、ProgressV1、GuideV1 和 UniversalV1 可显式更新 metadata.version/datetime；PlanV1 和 DecisionV1 支持 metadata.title，PlanV1 的 metadata.status 使用其 create 字段枚举，DecisionV1 的 metadata.status 保持单行值约束。仅 DecisionV1 另支持 metadata.rfc、metadata.approvers、metadata.triggers 三个至多 128 字符的非空单行字符串；缺失字段可在同一受管事务中新增，重复键或非字符串复杂 front matter 值拒绝。datetime 使用带时区、精确到秒的 RFC3339 时间，与正文同一事务提交。ProgressV1、GuideV1 和 UniversalV1 不开放其他 metadata 字段，全文替换不能绕过字段保护；DecisionV1 的 RFC 字段也只能通过显式受管字段事务更新。DecisionV1 的 acceptanceRecords 可在可信绑定且模板声明该槽时通过结构化操作首次创建。'],
];

module.exports = { DOC_EDIT_EXAMPLES };
