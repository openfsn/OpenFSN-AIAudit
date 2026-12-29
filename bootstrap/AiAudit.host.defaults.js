// @aiep host-openfsn-aiaudit-plan#feature/host-bootstrap
/**
 * 宿主 bootstrap 通用默认（非引擎开发仓专用规则）。
 * 合并顺序：AuditDefaults → 本文件 → hostRoot/AiAudit.config.js
 */

module.exports = {
  // `.openfsn` 是 aiaudit 自身在宿主中的托管根目录（脚手架产物），`.claude` 是 init 经 ensureEditorSkills
  // 分发编辑器技能（.claude/skills/<slug>/SKILL.md）的目标目录，`.openfsn-ai` 是 OpenFSN AI 工具链目录、
  // `OPENFSN-AI.md` 是 OpenFSN AI 入口提示词——均为工具基础设施/生态入口而非宿主项目内容，故放行。
  // allowedRootDirs / allowedRootFiles 是「覆盖」语义（不在 AuditConfig.js CONCAT_CONFIG_FIELDS，mergeAuditConfig
  // 对其取后层整体替换前层）：宿主 AiAudit.config.js 一旦显式赋值会整体替换本基线白名单，而非追加。要加其它编辑器
  // 目录（如 .cursor、.vscode）须「重声明完整列表」——本基线条目 + 项目新增一并写出，否则缺项会被 root-structure
  // 误报、并触发 config-governance.relaxed-root-whitelist。宿主若把 editorSkillDirs 覆盖到 .claude 以外目录，同样须
  // 在重声明的完整 allowedRootDirs 里补上对应根目录。
  allowedRootDirs: ['.openfsn', '.claude', '.openfsn-ai', 'src', 'lib', 'docs', 'apps', 'packages', 'tests', 'test'],
  allowedRootFiles: ['package.json', 'README.md', '.gitignore', 'AGENTS.md', 'OPENFSN-AI.md'],
  // 项目提示词硬门禁：AGENTS.md（跨工具业界标准 AI 入口）必须存在，缺失 → required-paths failure。
  // requiredPaths 是 CONCAT 字段（AuditConfig.js CONCAT_CONFIG_FIELDS）：宿主自有配置只能追加、
  // 不能覆盖移除本要求；降级仅可走 ruleLevels（Tier2 放宽检测会出声）。引擎规则实现零文件名硬编码，
  // 编辑器中立纪律在规则层继续成立。设计真源 docs/superpowers/specs/2026-06-07-project-prompt-bootstrap-design.md §3A。
  requiredPaths: [
    { path: 'AGENTS.md', label: '项目提示词（AI 入口）；缺失可运行 aiaudit init 播种' },
    { path: 'docs/root/log/0000-index-log.md', label: '共享状态索引（根日志）；缺失可运行 aiaudit init 播种' },
    { path: 'docs/root/progress/0000-index-progress.md', label: '共享状态索引（根进度）；缺失可运行 aiaudit init 播种' },
    { path: 'docs/root/tasklist/0000-index-tasklist.md', label: '共享状态索引（根任务队列）；缺失可运行 aiaudit init 播种' },
    { path: 'docs/root/lessons/0000-index-lessons.md', label: '共享状态索引（根教训库）；缺失可运行 aiaudit init 播种' },
  ],
  managedPackages: [],
  // 脚手架创建的 `.gitignore` 等视为审计基础设施：纯 init/脚手架提交可干净通过自审（不触发
  // change-size / plan-presence），而宿主混入自身代码的提交仍照常计数受管。
  // 注：`.openfsn/aiaudit/` 目录级豁免放在 AuditDefaults.config.js（基线层），因 FORBIDDEN_HOST_DEFAULT_KEYS
  // 禁止 host-defaults 携带 auditInfrastructureDirs；concat 合并下宿主侧效果等价。
  auditInfrastructureFiles: ['.gitignore', 'package.json', 'package-lock.json'],
  // 与 commit-msg hook（GitHooks/CommitMsg.js）同一正则：宿主缺此键时 `--commit-msg` 审计路径
  // 的 commit-message 规则会 `return null` 静默放行，与 hook 行为分叉。补默认使本地审计、--commit-msg
  // 与 hook 走同一 Conventional Commits 判据，消除 silent-pass。
  commitMessagePattern: /^(feat|fix|docs|test|refactor|chore|ci|build|style|perf|revert)(\([^)]+\))?: .+/,
  documentGate: {
    // MetaAudit P0-2：默认 includePatterns 空数组（不限制）。host 收窄扫描面会在 audit 顶部
    // "运行环境" 块中以警告形式打印，避免静默通过。
    includePatterns: [],
    // 工具自身托管目录 `.openfsn/aiaudit/`（含脚手架 README、TemplateAllowlist 等）不作为受管文档
    // 进入 Document Gate；否则脚手架 README 会被强制要求 aiep@x.y front matter 而拉入 governed 语义层。
    excludePatterns: [/^\.openfsn\/aiaudit\//],
    // balanced 宿主默认保持非阻断；新宿主脚手架在 HostBootstrap.js 中显式写入 requireManagedMarkdown:true。
    requireManagedMarkdown: false,
    acceptanceCommands: {
      enabled: true,
      autoRun: false,
      requiredCommandIds: ['audit.changed'],
      commands: {
        'verify.fast': {
          command: 'aiaudit verify --fast',
          scope: 'changed-set',
          reason: '默认快速收口：按 changed-set 输出 focused 验证建议，不运行全量 CI。',
        },
        'audit.changed': {
          command: 'aiaudit audit',
          scope: 'changed-set',
          reason: '审计当前 changed-set，作为受管文档关闭证据；默认不拼接 --only 长命令。',
        },
      },
    },
    docWorkflow: {
      enabled: true,
      requireTaskInit: true,
      requireDocOpForCreateUpdate: true,
      requireCloseEvidence: true,
      unsupportedEditMode: 'requireFallbackReason',
    },
    commandProfile: {
      enabled: true,
      profile: 'javascript',
      commands: {
        'verify.fast': {
          command: 'aiaudit verify --fast',
          scope: 'changed-set',
          reason: '默认快速收口：按 changed-set 输出 focused 验证建议，不运行全量 CI。',
        },
        'audit.changed': {
          command: 'aiaudit audit',
          scope: 'changed-set',
          reason: '审计当前 changed-set，作为受管文档关闭证据；默认不拼接 --only 长命令。',
        },
      },
    },
  },
  // 文档命名规范：宿主默认启用，对 docs/ 下「受管文档」（带 aiep front matter 的 .md）施加文件名
  // 规范（NNNN-<kebab>.md、字符集 cjk、同目录编号唯一），warning 级仅提示不阻断。作为「默认值真源」
  // 兜底——config 里未显式声明 documentNaming 的宿主继承本块。浅合并语义：宿主 AiAudit.config.js 写出的
  // 子键整体覆盖本默认（见 AuditConfig.js mergeAuditConfig）；换 roots / 改 level / enabled:false 均在宿主层覆盖。
  documentNaming: {
    enabled: true,
    roots: ['docs/'],
    enforceAllUnderRoots: false,
    typeStripPrefix: 'doc.',
    seqWidth: 4,
    filenameCharset: 'cjk',
    level: 'warning',
    skipPathPrefixes: [],
  },
  diagnostics: {
    tokenOutputMinChars: 500,
  },
  // 模板默认 type 全部取 doc.<x> 前缀，与文档 front matter type、documentNaming.typeStripPrefix 及
  // DocumentGateConfig 内置 30 type 封闭枚举（BUILTIN_DOCUMENT_TYPES）对齐。SpecV1 取 doc.spec（枚举短名，
  // 非 doc.specification）。PromptV1 与 ProjectPromptV1 同取 doc.prompt（type↔template 松绑，允许多对一）。
  // 0021 type 词表治理收口：原裸词遗留（agent/api/... 共 13 项）已全部迁移至 doc.* 封闭枚举。
  documentTemplates: {
    AgentV1: { type: 'doc.agent', level: 'governed' },
    ApiV1: { type: 'doc.api', level: 'governed' },
    ArchitectureV1: { type: 'doc.architecture', level: 'governed' },
    DecisionV1: { type: 'doc.decision', level: 'governed' },
    DesignV1: { type: 'doc.design', level: 'governed' },
    GuideV1: { type: 'doc.guide', level: 'governed' },
    LessonsV1: { type: 'doc.lessons', level: 'governed' },
    LogV1: { type: 'doc.log', level: 'governed' },
    PlanV1: { type: 'doc.plan', level: 'governed' },
    PolicyV1: { type: 'doc.policy', level: 'governed' },
    ProgressV1: { type: 'doc.progress', level: 'governed' },
    ProjectPromptV1: { type: 'doc.prompt', level: 'governed' },
    PromptV1: { type: 'doc.prompt', level: 'governed' },
    ReportV1: { type: 'doc.report', level: 'governed' },
    SkillV1: { type: 'doc.skill', level: 'governed' },
    SpecV1: { type: 'doc.spec', level: 'governed' },
    TaskListV1: { type: 'doc.tasklist', level: 'governed' },
    UniversalV1: { type: 'doc.universal', level: 'governed' },
    WorkflowV1: { type: 'doc.workflow', level: 'governed' },
  },
  templateDirs: ['.openfsn/aiaudit/Templates/'],
  forbiddenPathPatterns: [
    { pattern: /^\.openfsn\/aiaudit\/TrustLoop\//, level: 'failure' },
  ],
};
