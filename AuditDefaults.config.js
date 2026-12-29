// @aiep document-hierarchy-parent-link-plan#feature/hierarchy-rule-graylaunch
/**
 * OFSL-FILE: packages/aiaudit/AuditDefaults.config.js
 * MODULE: repo-tooling
 * IDL: N/A
 * LAYER: audit-config
 * OFSL-LEGAL-ANCHOR:
 *
 * Default reusable rules for AIAudit.
 *
 * Keep project-specific paths in the repository-level `ai-audit.config.js`.
 */

const { defaultRandomnessPattern } = require('./Audit/Rules/RandomnessSecurity.js');

module.exports = {
  /**
   * Trust Loop v1.3：规则执行优先级（数值大者优先；同 priority 时按 ruleId Unicode 升序）。
   * document-gate 须先于依赖 documentMap 的规则运行。
   */
  trustLoopRulePriorities: {
    'document-gate': 90,
    'aiaudit.template-binding': 88,
    'document-structured-rules': 85,
    'code-anchor-rules': 80,
  },
  maxReadableBytes: 1024 * 1024,
  maxFileSizeBytes: 5 * 1024 * 1024,
  // 源码扩展名只作为默认配置真源；规则实现只消费 include/exclude/profiles。
  sourceCodeSize: {
    enabled: true,
    include: [],
    exclude: [],
    profiles: [
      {
        id: 'default-code-extensions',
        extensions: [
          '.c', '.cc', '.cpp', '.cjs', '.h', '.hpp', '.js', '.jsx', '.mjs',
          '.mts', '.py', '.rs', '.sh', '.ts', '.tsx',
        ],
        // 默认不启用 20 KiB 警告，仅保留 40 KiB 硬上限；宿主显式配置 warningBytes 时仍生效。
        warningBytes: null,
        failureBytes: 40 * 1024,
      },
    ],
    legacyBaseline: [],
  },
  sourceStructureLimits: {
    enabled: false,
    include: [],
    exclude: [],
    maxScanBytes: 64 * 1024,
    profiles: [],
  },
  maxChangedFilesWithoutPlan: 8,
  maxTopLevelDirsWithoutPlan: 2,
  allowedRootDirs: ['packages'],
  allowedRootFiles: [
    '.gitignore',
    'AiAudit.config.js',
    'eslint.config.js',
    'package-lock.json',
    'package.json',
    'README.md',
  ],
  // source-file-naming 结构化配置（取代旧 projectSourceFilePattern/badSourceFileNamePattern 写死正则）：
  // 仅对 Git 新增文件生效（存量零影响）。roots 限定受管目录（'./' = 整个仓库根），groups 按语言生态
  // 分组判定坏名；exemptDirs 按「路径段」豁免脚本/生成目录（任一层级命中即豁免），exemptFiles 豁免
  // basename（如 index）。camel-or-pascal 禁 '-'/'_'/空格；snake-or-lower 允许 '_'，禁 '-' 与空格。
  // 旁路：ruleAllowlist 窄范围放行（降 warning 留痕）、ruleLevels['source-file-naming'] 整体调级。
  sourceFileNaming: {
    enabled: true,
    roots: ['./'],
    groups: [
      {
        id: 'camel-or-pascal',
        extensions: [
          '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
          '.java', '.kt', '.kts', '.swift', '.scala', '.cs',
        ],
        badPattern: /[-_\s]/,
      },
      {
        id: 'snake-or-lower',
        extensions: [
          '.py', '.go', '.rs', '.rb', '.php', '.c', '.cc', '.cpp', '.cxx',
          '.h', '.hpp', '.m', '.mm',
        ],
        badPattern: /[-\s]/,
      },
    ],
    exemptDirs: ['scripts', 'bin', 'tools', 'node_modules', 'dist', 'build', 'vendor', 'coverage', 'out', 'target', '.git', 'fixtures', '__fixtures__'],
    exemptFiles: ['index'],
    level: 'failure',
  },
  badDocumentFileNamePattern: /(^|\/)(新建文档|方案\d+|文档\d+)\.md$/,
  documentMarkerKeys: {
    type: 'AUDIT-DOC-TYPE',
    template: 'AUDIT-DOC-TEMPLATE',
    status: 'AUDIT-DOC-STATUS',
  },
  documentProfiles: [],
  documentTemplates: {},
  // 0021 type 词表治理：内置 30 type 封闭枚举（真源在 DocumentGate/DocumentGateConfig.js 冻结常量），
  // 此处仅暴露宿主可调档位。引擎默认 warning；完成迁移的消费方覆盖 level: 'failure' 强制。
  documentTypeTaxonomy: {
    enabled: true,
    level: 'warning',
    extraTypes: [],
  },
  documentGate: {
    /** 锁定字段与实现追踪 JSON 见 `Audit/Template/` 与 `DocumentGateConfig.js`；宿主勿重复维护同义块。 */
    includePatterns: [],
    excludePatterns: [],
    requireManagedMarkdown: true,
    acceptanceCommands: {
      enabled: false,
      autoRun: false,
      requiredCommandIds: [],
      commands: {},
    },
    docWorkflow: {
      enabled: true,
      requireTaskInit: true,
      requireDocOpForCreateUpdate: true,
      requireCloseEvidence: true,
      unsupportedEditMode: 'requireFallbackReason',
    },
    commandProfile: {
      enabled: false,
      profile: 'javascript',
      commands: {},
    },
    profileFallbackEnabled: false,
    planPatternFallbackEnabled: false,
  },
  templateDirs: [],
  requiredPlanSections: [],
  protectedSourceDocMessage: '检测到受保护源码变更但没有对应文档变更，请确认是否需要同步。',
  auditInfrastructureFiles: [
    'AiAudit.config.js',
    'eslint.config.js',
    'package.json',
    'package-lock.json',
  ],
  // 引擎自身的受管根：dev 仓为 packages/aiaudit/，宿主模式为 .openfsn/aiaudit/（脚手架产物，工具基础设施
  // 而非宿主项目内容）。放在 audit-defaults 基线层而非 host-defaults——后者按 FORBIDDEN_HOST_DEFAULT_KEYS
  // 禁止携带 auditInfrastructureDirs（避免 bootstrap 默认静默放宽宿主审计）；concat 合并下宿主侧效果等价。
  auditInfrastructureDirs: ['packages/aiaudit/', '.openfsn/aiaudit/'],
  ruleLevels: {
    largeFiles: 'warning',
    documentFileNaming: 'warning',
    documentTemplate: 'warning',
    missingDocumentMarker: 'warning',
    protectedDocumentSync: 'warning',
    eventBoundary: 'warning',
    'rule-allowlist-expiry': 'warning',
  },
  forbiddenPathPatterns: [
    {
      label: '依赖目录 node_modules',
      pattern: /(^|\/)node_modules\//,
      level: 'failure',
    },
    {
      label: '构建输出目录',
      pattern: /(^|\/)(dist|build|coverage|out|output)\//,
      level: 'warning',
    },
    {
      label: '系统临时文件',
      pattern: /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/i,
      level: 'warning',
    },
    {
      label: 'Windows 保留设备名文件（会导致 SVN/Git/工具链异常）',
      pattern: /(^|\/)(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i,
      level: 'failure',
    },
    {
      label: '日志与临时文件',
      pattern: /\.(log|tmp|temp|bak|swp)$/i,
      level: 'warning',
    },
  ],
  sensitiveFilePatterns: [
    /(^|\/)\.env(\..*)?$/,
    /(^|\/)(id_rsa|id_dsa|credentials|secret|token|private-key)(\..*)?$/i,
    /\.(pem|p12|pfx|key)$/i,
  ],
  riskyFileNamePatterns: [
    /(^|\/)(Manager|System|Framework|Engine)\.(js|mjs|cjs|ts|tsx|mts|cc|cpp|h)$/i,
  ],
  scriptPlacement: {
    enabled: false,
    rootDirs: ['Scripts/'],
    allowedRootFiles: ['README.md'],
    allowedRootDirs: ['AuditScript/'],
    extensions: ['.js', '.mjs', '.cjs', '.ts', '.mts', '.py', '.ps1', '.sh'],
    level: 'warning',
  },
  toolScriptHeader: {
    enabled: false,
    rootDirs: ['Scripts/'],
    extensions: ['.js', '.mjs', '.cjs'],
    requireShebangOrBlockComment: true,
    level: 'warning',
  },
  lintChanged: {
    filePattern: /\.(js|mjs|cjs)$/,
    ignoredPrefixes: ['node_modules/', 'dist/', 'build/', 'coverage/'],
  },
  fixUnusedByEslint: {
    defaultTargets: ['Scripts/**/*.js', '*.js'],
  },
  staleReferencePatterns: [],
  /** Co-change guard: if any changed path matches whenAnyChanged, at least one change must match requireAnyChanged. */
  cochangeRules: [],
  managedPackages: [],
  requiredPaths: [],
  eslintCheck: {
    enabled: false,
    configFileCandidates: [
      'eslint.config.js',
      'eslint.config.cjs',
      'eslint.config.mjs',
      '.eslintrc',
      '.eslintrc.js',
      '.eslintrc.cjs',
      '.eslintrc.json',
      '.eslintrc.yaml',
      '.eslintrc.yml',
    ],
  },
  dslIdlLinkage: {
    enabled: false,
    dslPathPattern: /(^|\/)dsl\/.*\.(ofsl\.ts|dsl|ts)$/i,
    idlPathPattern: /(^|\/)idl\//i,
    level: 'warning',
  },
  documentChecklist: {
    enabled: false,
    level: 'info',
    targetFields: [
      { templateId: 'PlanV1', sectionId: 'implementationPlan' },
      { templateId: 'DesignV1', sectionId: 'acceptanceChecklist' },
      { templateId: 'TaskListV1', sectionId: 'tasks' },
      { templateId: 'SpecV1', sectionId: 'requirements' },
      { templateId: 'ReportV1', sectionId: 'evidenceList' },
      { templateId: 'WorkflowV1', sectionId: 'workflowSteps' },
      { templateId: 'GuideV1', sectionId: 'steps' },
      { templateId: 'SkillV1', sectionId: 'workflow' },
      { templateId: 'ProjectPromptV1', sectionId: 'workflow' },
    ],
  },
  documentHierarchy: {
    enabled: false,
    level: 'warning',
    exemptTemplates: ['ProjectPromptV1', 'ProgressV1', 'SkillV1'],
  },
  packageDependencyNote: {
    enabled: false,
    triggerFiles: ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'],
    companionDocPaths: [],
    level: 'warning',
  },
  // encoding-validity（0034）：仅对 Git 新增文本文件做纯字节级 UTF-8 有效性 + BOM 检测，一律 error。
  // 基线默认 enabled:true / level:'failure'（实现「新文件须无 BOM 的 UTF-8」），仅新增范围使存量任意编码零影响；
  // 经 mergeAuditConfig 下传至引擎自审与所有宿主。遗留非 UTF-8 项目可在自身 AiAudit.config.js 设 enabled:false。
  encodingValidity: {
    enabled: true,
    level: 'failure',
  },
  diagnostics: {
    tokenOutputMinChars: 500,
  },
  constantsIdentifierHints: [],
  sources: {
    audit: '',
  },
  externalTools: {},
  // `$` 是 JS 标识符字符，避免将 `$$eval` 误判为全局 eval。
  securityCriticalPatterns: [
    { label: '硬编码密钥/令牌', pattern: /\b(api[_-]?key|secret|token|password|passwd|private[_-]?key)\b\s*[:=]\s*['"][^'"\r\n]{16,}['"]/i },
    { label: '禁用 TLS 证书校验', pattern: /\b(NODE_TLS_REJECT_UNAUTHORIZED|rejectUnauthorized)\b\s*[:=]\s*(?:['"]?0['"]?|false)\b/i },
    { label: '动态代码执行', subtype: 'dynamic-code-execution', pattern: /(?<![\p{ID_Continue}\u200c\u200d$])(?:eval|Function)(?![\p{ID_Continue}\u200c\u200d$])\s*\(/u },
    { label: '危险 shell 执行', subtype: 'dangerous-shell-execution', pattern: /\b(child_process|execSync|spawnSync|execFileSync)\b/ },
    { label: '弱哈希算法', pattern: /\b(md5|sha1)\b/i },
    defaultRandomnessPattern,
    { label: '明文私钥块', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  ],
  ruleAllowlist: [],
};
