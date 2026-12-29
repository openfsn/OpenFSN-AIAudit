// @aiep agent-output-efficiency-plan#feature/doc-help-adoption
const PLAN_GUIDANCE = {
  title: '要求：用一句话概括方案核心内容。H1 左段固定为 title，方括号内填写简短、可读的本地化标题。',
  tableOfContents: '要求：列出本文档所有 ## 节标题，每节配一句话简要说明。必须使用 Markdown 表格格式。',
  parent: '要求：声明本文档的上级受管文档，写单行 Markdown 链接指向父文档；路径示例请用代码样式（例如 `../plan/0001-example.md`），避免把示例当作真实链接。本类文档一律非根，不得写「无」。',
  overview: '要求：概述本文档的目的、背景、目标读者、范围与边界。',
  purpose: '要求：说明本文档为何存在，需要解决、记录或约束什么问题。',
  background: '要求：说明文档产生的上下文、触发条件或已有事实基础。',
  targetAudience: '要求：说明谁应该阅读本文档，以及读者需要从文档中获得什么信息。',
  scopeBoundary: '要求：说明本文档覆盖什么、不覆盖什么，以及需要遵守的边界。',
  scope: '要求：列出预计修改或新增的文件、目录和配置项，避免混入无关改动。',
  implementationPlan: '要求：描述实现路径，按步骤或里程碑组织。每步应可独立验证。 每个可执行步骤用 GFM 复选框 `- [ ]` 单列，完成后改为 `- [x]`。',
  timeline: '要求：以表格列出关键里程碑：阶段 | 目标 | 预计时间 | 交付物。',
  risks: '要求：说明可能阻碍方案执行的风险与缓解策略。',
  currentStatus: '要求：说明当前所处阶段、当前目标和进度摘要，方便读者判断文档时效性。',
  stage: '要求：说明文档或事项当前所处阶段。',
  currentGoal: '要求：说明当前阶段正在达成的目标。',
  progressSummary: '要求：概述已完成、进行中和待处理的关键状态。',
  versionHistory: '要求：按时间倒序记录版本号、日期（YYYY-MM-DD）和变更摘要。',
  structuredRules: '要求：以 policy/<id> 单行条目描述方案约束。每行格式必须为：- policy/<id>: <约束描述>; bind=feature/<id>[,feature/<id>...]。<id> 使用小写字母、数字和连字符；约束描述必须可人工检查或测试验证；bind 指向受该约束影响的 feature 条目，多个 feature 用逗号分隔。',
  featureList: '要求：以 feature/<id> 单行条目罗列本方案的可交付物。每行格式必须为：- feature/<id>: <done|partial|pending|blocked>: <描述>; type=<doc|code|config>; files=<路径>[,<路径>]; tests=<路径>[,<路径>]。<id> 使用小写字母、数字和连字符；done 表示已完成，partial 表示部分完成，pending 表示待实施，blocked 表示被阻塞；files 和 tests 使用仓库相对路径，多个路径用逗号分隔。',
  acceptanceRecords: '要求：以 test/<id> 单行条目记录验收结论。每行格式必须为：- test/<id>: <pass|fail|pending|blocked>: <验收说明>; covers=policy/<id>[,policy/<id>...]; reviewed=<who>; datetime=<YYYY-MM-DDTHH:mm:ssZ 或 YYYY-MM-DDTHH:mm:ss+HH:mm>。covers 指向本文件中的 policy 条目；reviewed 写验收人或角色；datetime 示例：2026-05-25T10:30:00Z；使用时区偏移时按 +HH:mm 或 -HH:mm 填写。条目必须按 datetime 倒序排列（最近在上），同 datetime 行按出现顺序保留；运行时由 document-rules.acceptance-records-not-descending 校验。',
};

module.exports = { PLAN_GUIDANCE };
