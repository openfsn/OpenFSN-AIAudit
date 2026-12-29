// @aiep docop-short-name-plan#feature/short-name

// 宿主配置骨架与非破坏性升级共用同一来源。

const fs = require('fs');

const path = require('path');



const HOST_CONFIG_FILE = 'AiAudit.config.js';

// 宿主 AiAudit.config.js 脚手架版本：引擎每次有意变更 DEFAULT_HOST_CONFIG_CONTENT（新增可配置项 /
// 调整默认值）时 +1。生成的 config 头部以注释戳（@aiaudit-scaffold-version）记录本值，doctor 据此对
// 存量宿主做非阻断漂移预警（见 readHostConfigScaffoldVersion / AIAudit.js doctorConfigScaffoldHints）。
const HOST_CONFIG_SCAFFOLD_VERSION = 5;
const HOST_CONFIG_SCAFFOLD_VERSION_MARKER = '@aiaudit-scaffold-version';

const DEFAULT_HOST_CONFIG_CONTENT = String.raw`/**
 * 宿主 AIAudit 项目配置（AiAudit.config.js）。
 * ${HOST_CONFIG_SCAFFOLD_VERSION_MARKER}: ${HOST_CONFIG_SCAFFOLD_VERSION}
 *
 * 合并顺序（后者覆盖前者）：
 *   1. 包内 AuditDefaults.config.js（引擎基线默认）
 *   2. 包内 AiAudit.host.defaults.js（宿主通用默认）
 *   3. 本文件（项目级覆盖，最高优先级）
 *
 * 下方按「规则域」列出所有可配置字段，默认值保持中性（空集合 / 继承基线），开箱即用、不改变
 * 现有审计行为。启用某项时填入项目实际值，或取消相应注释样例。正则统一用 / / 字面量。
 *
 * 消除审计顶部 host-project-rules.missing 警告：至少声明 cochangeRules / protectedDirs /
 * managedPackages / docAnchor / documentGate.includePatterns / projectProfiles 之一，且必须为非空值——
 * 本脚手架默认的空数组 / enabled:false 不计入覆盖判定（空声明 ≠ 有规则）。
 */
module.exports = {
  // ── 审计严格档位（strictness）★ 新建宿主默认严格 ───────────────────
  // 新宿主先用 balanced：项目规则缺失仍会 warning，但不会在第一次 init 后阻断空仓继续接入。
  //   docs/ 受管 Markdown 强校验（requireManagedMarkdown:true），兜底级别 fallbackRuleLevel:'failure'。预设作为
  //   「插在本文件之前」的一层注入，故下方任一显式配置仍可逐条覆盖放宽（例如把某规则改回 'warning'）。
  // 删除本键或改为其它值 → 引擎基线 balanced（不阻断存量）。项目特定规则（docAnchor/cochangeRules/protectedDirs）
  //   strict 不会静默强开，按需在下方填严格起点。存量宿主升级：在自己的 AiAudit.config.js 顶层加这一行即可。
  strictness: 'balanced',

  // ── 仓库结构白名单 ──────────────────────────────────────────────
  // 允许出现在仓库「根目录」的子目录 / 文件；超出白名单的根级新增会被规则提示。
  // 注意：这两个字段为「覆盖」语义（非 concat）——显式赋值会整体替换基线白名单。
  // 本脚手架预填当前 host.defaults 基线值，避免宿主扩展时只写新增项而漏掉工具基础设施根。
  // 需收窄/扩展时，基于下列完整列表整体重写（漏掉 .claude/.openfsn-ai/AGENTS.md/OPENFSN-AI.md 会使 init 分发的编辑器技能、项目提示词被 root-structure 误报）：
  allowedRootDirs: ['.openfsn', '.claude', '.openfsn-ai', 'src', 'lib', 'docs', 'apps', 'packages', 'tests', 'test'],
  allowedRootFiles: ['package.json', 'README.md', '.gitignore', 'AGENTS.md', 'OPENFSN-AI.md'],

  // ── 变更规模阈值（无方案文档时）────────────────────────────────
  // 单次变更文件数 / 顶层目录数超过阈值且无 plan 文档时提示补方案。留空沿用基线（8 / 2）。
  // maxChangedFilesWithoutPlan: 8,
  // maxTopLevelDirsWithoutPlan: 2,

  // ── 受保护目录 ──────────────────────────────────────────────────
  // 这些目录的源码变更若无对应文档变更会被提示；可配套 protectedChangeApprovals 要求联动目录。
  protectedDirs: [],
  protectedChangeApprovals: [
    // { name: '核心变更需同步设计文档', scopeDirs: ['src/core/'], requiredChangedDirs: ['docs/'] },
  ],

  // ── 外部受管包（managed packages）───────────────────────────────
  // 通用外部包受管能力，默认空数组。填入后 managed-packages 规则会只读校验 packageRoot、
  // exposeAs、manifest、lockFile 和 requiredFiles；示例使用生态无关占位名，AIAudit 不内置任何生态专名。
  managedPackages: [
    // {
    //   id: 'shared-docs',
    //   name: 'some-package',
    //   packageRoot: 'node_modules/some-package',
    //   exposeAs: '.openfsn/some-package',
    //   manifest: 'manifests/some-package.manifest.json',
    //   lockFile: '.openfsn/some-package.lock.json',
    //   requiredFiles: ['README.md'],
    //   level: 'failure',
    // },
  ],

  // ── 协同变更（cochange）─────────────────────────────────────────
  // 当任一改动命中 whenAnyChanged，则至少一个改动须命中 requireAnyChanged，否则按 level 处理。
  // 仅「受管文档路径」可满足 requireAnyChanged；README 不充当实现/规范证据。
  cochangeRules: [
    // {
    //   id: 'core-change-requires-spec',
    //   whenAnyChanged: [/^src\/core\//],
    //   requireAnyChanged: [/^docs\/(?!.*\/README\.md$).*(spec|architecture|plan).*\.md$/i],
    //   level: 'failure',
    //   message: '核心实现变更必须同步 Spec/Architecture/Plan 文档。',
    // },
  ],

  // ── 代码锚点（源码注解 ←→ 受管文档 feature）──────────────────
  // 启用后，命中 includePatterns 的源码文件需带文档锚点注解，并随代码变更更新对应 feature。
  docAnchor: {
    enabled: false,
    includePatterns: [
      // /^src\/.*\.(js|mjs|cjs|ts|mts|tsx)$/,
    ],
    excludePatterns: [
      // /^tests\//,
    ],
  },
  docAnchorPolicy: {
    maxAnchorsPerFile: 3,
    enforceDoneFeatureHasAnchor: true,
    enforceEachFileHasAnchor: true,
    enforceSingleDocIdPerFile: true,
    enforceAnchoredFeatureUpdateOnCodeChange: true,
  },

  // ── Document Gate（受管 Markdown 门禁）──────────────────────────
  // includePatterns 为空 = 不限制扫描面（host 收窄扫描面会在审计顶部以警告打印，避免静默通过）。
  // requireManagedMarkdown:true 要求变更集中的 Markdown 必须携带 aiep front matter 并通过模板校验。
  documentGate: {
    includePatterns: [
      // /^docs\/.*\.md$/,
    ],
    excludePatterns: [
      // /^docs\/backup\//,
    ],
    requireManagedMarkdown: true,
    // 验收命令：新宿主默认要求受管文档关闭前记录 changed-set 审计证据。
    // gate pre-commit 会运行 audit；Document Gate 只校验证据字段，不自动执行 Markdown 中的命令。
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
    // 文档命令闭环：支持范围内的文档创建/更新走 doc create/update，收口走 doc close。
    docWorkflow: {
      enabled: true,
      requireTaskInit: true,
      requireDocOpForCreateUpdate: true,
      requireCloseEvidence: true,
      unsupportedEditMode: 'requireFallbackReason',
    },
    // 命令 profile 仅声明白名单和证据要求；doc close 默认只校验证据，不自动执行 Markdown 中的命令。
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
    profileFallbackEnabled: false,
    planPatternFallbackEnabled: false,
  },

  // ── 模板注册 ────────────────────────────────────────────────────
  // 系统模板由 bootstrap 自动复制到 .openfsn/aiaudit/Templates/System/ 并在 host.defaults 注册，
  // 通常无需在此重复声明。仅当新增「项目自定义模板」时在此登记。
  templateDirs: [],
  documentTemplates: {},
  documentProfiles: [],

  // ── 文档命名规范（默认启用：扫 docs/、warning 级）──────────────────
  // 默认对 docs/ 下「受管文档」（带 aiep front matter 的 .md）施加命名规范：
  // 文件名 NNNN-<kebab>.md、字符集 cjk、同目录编号唯一；warning 级不阻断提交，仅提示。
  // 不适用时按需调整：换 roots（改/增文档目录）、enabled:false 关闭、level:'failure' 收严、
  // skipPathPrefixes 豁免目录/精确文件（如 'CLAUDE.md'）、enforceAllUnderRoots:true 反向强制归入 roots。
  // 存量文档合规验收先运行 aiaudit audit；需要全量排债时先用 aiaudit help audit 确认当前命令面。
  documentNaming: {
    enabled: true,
    roots: ['docs/'],
    enforceAllUnderRoots: false,
    typeStripPrefix: 'doc.',
    seqWidth: 4,
    // filenameCharset：文件名「描述段」允许的字符集档位——'ascii' | 'cjk'（默认，ASCII 小写 + 中日韩）|
    // 'unicode'（任意 Unicode 字母/数字，规范化/同形字/RTL/大小写冲突风险自担）。非法值 fail-fast。
    // 结构骨架（编号-描述-.md、连字符、禁空格/路径分隔符/控制字符）三档通用、不可配置。
    filenameCharset: 'cjk',
    level: 'warning',
    skipPathPrefixes: [
      // 'docs/legacy/',
      // 'CLAUDE.md',
    ],
  },
  // 明显临时 / 占位文件名提示（留空沿用基线：新建文档.md / 方案N.md / 文档N.md）。
  // badDocumentFileNamePattern: /(^|\/)(新建文档|方案\d+|文档\d+)\.md$/,

  // ── 必需方案文档章节 ────────────────────────────────────────────
  // plan 类文档要求出现的章节标题；留空沿用基线（背景/当前目标/最小实现方案/修改范围/验收标准/风险）。
  requiredPlanSections: [],

  // ── 必需文件存在性 ──────────────────────────────────────────────
  // 声明仓库必须存在的关键文件，缺失即提示。
  requiredPaths: [
    // { path: 'README.md', label: '项目说明' },
  ],

  // ── 路径与安全规则 ──────────────────────────────────────────────
  // 禁止 / 敏感 / 高风险路径模式；与基线 concat 合并（基线已含 node_modules、构建产物、密钥文件等）。
  forbiddenPathPatterns: [
    // { label: '构建产物', pattern: /(^|\/)dist\//, level: 'warning' },
  ],
  sensitiveFilePatterns: [],
  riskyFileNamePatterns: [],

  // ── 规则级别覆盖 ────────────────────────────────────────────────
  // 将具体规则 id 的级别提升 / 降低（'failure' | 'warning' | 'info'）。
  // 文档型或前期项目若暂不具备项目规则，可显式设置 'host-project-rules.missing':'warning'
  // 降级 strict 默认 failure，但须保留评审说明。
  // immutableRuleLevels 列出「禁止在评审 / CI 中降级」的规则 id（团队治理用，不改变引擎行为）。
  ruleLevels: {
    // 'document-rules.rule-not-verifiable': 'failure',
    // 'host-project-rules.missing': 'warning',
  },
  immutableRuleLevels: [],
  // 无显式级别时的兜底级别（'warning' | 'failure' | 'info'）。留空沿用基线。
  // fallbackRuleLevel: 'warning',

  // ── 外部工具（默认全部关闭；strict 不自动开启）──────────────────
  // 按需启用 eslint / gitleaks / tsc / markdownlint 等；工具缺失时按 missingToolLevel 降级而非致命
  //（命令/二进制不存在 → 降到 missingToolLevel，不阻断异构/未装工具的仓库）。strict 档位**不会**静默强开
  // 外部工具（命令、参数、scope 依赖宿主源码布局，引擎给不出通用默认），如需在严格仓启用，取消下方样例注释
  // 并按项目实际填写。建议 strict 仓启用：gitleaks（密钥扫描，level:'failure'）+ 项目语言对应 lint/tsc。
  externalTools: {
    // markdownlint: { enabled: false, command: 'npx', args: ['--no-install', 'markdownlint-cli2', 'docs/**/*.md'], scope: 'changed-files', requiredDependency: 'markdownlint-cli2', level: 'warning', missingToolLevel: 'info', timeoutMs: 30000 },
    // gitleaks: { enabled: false, command: 'gitleaks', args: ['detect', '--source', '.', '--redact'], scope: 'repo', requiredBinary: 'gitleaks', level: 'failure', missingToolLevel: 'warning', timeoutMs: 60000 },
    // eslint: { enabled: false, command: 'npx', args: ['--no-install', 'eslint', '.'], scope: 'changed-files', requiredDependency: 'eslint', level: 'warning', missingToolLevel: 'info', timeoutMs: 60000 },
    // tsc: { enabled: false, command: 'npx', args: ['--no-install', 'tsc', '--noEmit'], scope: 'repo', requiredDependency: 'typescript', level: 'warning', missingToolLevel: 'info', timeoutMs: 120000 },
  },
  // ESLint 联动（仅在项目自带 eslint 配置时启用）。
  eslintCheck: { enabled: false },

  // ── 安全例外清单（ruleAllowlist）───────────────────────────────
  // 为特定路径豁免某规则（如测试夹具含伪造密钥）。必须写明 reason 与 expires。
  // 旧 pathPatterns/itemKeys 到期仅提醒；动态执行精确例外在 UTC 期限当日后失效。
  // 详见 AIAudit 引擎仓 docs/audit/guide/0003-scoped-dynamic-code-exception-guide.md。
  ruleAllowlist: [
    // { id: 'security-critical-keywords', subtype: 'dynamic-code-execution', path: 'src/FixedLoader.js', reason: '固定模块路径已审查', expires: '2026-12-31' },
    // { id: 'security-critical-keywords', pathPatterns: [/^tests\/fixtures\//], reason: '测试夹具含伪造密钥样例', expires: '2026-12-31' },
  ],

  // ── 提交信息规范 ────────────────────────────────────────────────
  // Conventional Commits 判据；留空沿用基线（feat|fix|docs|...）。--commit-msg 审计与 commit-msg hook 共用此正则。
  // commitMessagePattern: /^(feat|fix|docs|test|refactor|chore|ci|build|style|perf|revert)(\([^)]+\))?: .+/,

  // ── 文档来源索引（sources）─────────────────────────────────────
  // 供报告引用的权威文档路径（架构 / 安全 / 目录等），按需填写。
  sources: {},
};
`;

const FORBIDDEN_HOST_DEFAULT_KEYS = [
  'protectedDirs',
  'protectedChangeApprovals',
  'cochangeRules',
  'projectProfiles',
  'externalTools',
  'auditInfrastructureDirs',
];

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 读取宿主 AiAudit.config.js 头部的脚手架版本戳（注释 @aiaudit-scaffold-version: N）。
 * 仅做文本正则、不 require 用户 config（避免其语法错误时崩溃）。
 * @param {string} hostConfigPath AiAudit.config.js 绝对路径
 * @returns {number} 版本号；文件不存在或无戳记（前置版本 / 旧脚手架）返回 0
 */
function readHostConfigScaffoldVersion(hostConfigPath) {
  let text;
  try {
    text = fs.readFileSync(hostConfigPath, 'utf8');
  } catch {
    return 0;
  }
  const match = text.match(new RegExp(`${HOST_CONFIG_SCAFFOLD_VERSION_MARKER}:\\s*(\\d+)`));
  return match ? Number(match[1]) : 0;
}

/**
 * 宿主 config 非破坏性升级：把最新脚手架写到 sidecar（AiAudit.config.js.new），并把当前 config 备份到
 * AiAudit.config.js.bak；按升级合同补齐配置本体中的安全默认，不整体替换项目配置。供 `aiaudit init --upgrade` 调用，
 * 让用户用 diff 对照后手动合并需要的新项。
 * @param {string} hostRoot
 * @returns {{ sidecarPath: string, backupPath: string|null, currentVersion: number, latestVersion: number, autoApplied: string[], actions: string[] }}
 */
function writeHostConfigUpgradeSidecar(hostRoot) {
  const configPath = path.join(hostRoot, HOST_CONFIG_FILE);
  const sidecarPath = `${configPath}.new`;
  const actions = [];
  const autoApplied = [];
  const exists = fs.existsSync(configPath);
  const currentVersion = exists ? readHostConfigScaffoldVersion(configPath) : 0;
  let backupPath = null;
  if (exists) {
    backupPath = `${configPath}.bak`;
    fs.copyFileSync(configPath, backupPath);
    actions.push(`备份当前配置到 ${HOST_CONFIG_FILE}.bak`);
    const patched = applyDocWorkflowUpgradePatch(fs.readFileSync(configPath, 'utf8'));
    if (patched.changed) {
      fs.writeFileSync(configPath, patched.text, 'utf8');
      autoApplied.push(...patched.autoApplied);
      actions.push(`自动补齐配置键：${patched.autoApplied.join(', ')}`);
    }
  }
  fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
  fs.writeFileSync(sidecarPath, DEFAULT_HOST_CONFIG_CONTENT, 'utf8');
  actions.push(`生成最新脚手架到 ${HOST_CONFIG_FILE}.new（供对照${autoApplied.length ? '，本体已自动补齐缺失安全默认' : '，未改动本体'}）`);
  return {
    sidecarPath,
    backupPath,
    currentVersion,
    latestVersion: HOST_CONFIG_SCAFFOLD_VERSION,
    autoApplied,
    actions,
  };
}

function applyDocWorkflowUpgradePatch(text) {
  let next = String(text || '');
  const autoApplied = [];
  const scopedAgents = ensureAgentsMarkdownInDocumentGate(next);
  next = scopedAgents.text;
  if (scopedAgents.changed) autoApplied.push(...scopedAgents.autoApplied);
  const legacyVerifyFast = next;
  next = next.replace(/command:\s*['"]aiaudit verify plan --file <PlanV1> --fast['"]/g, "command: 'aiaudit verify --fast'");
  if (next !== legacyVerifyFast) autoApplied.push('documentGate.acceptanceCommands.verify.fast.command');
  const legacyAuditChanged = next;
  next = next.replace(/command:\s*['"]aiaudit audit --only <changed-path>['"]/g, "command: 'aiaudit audit'");
  if (next !== legacyAuditChanged) autoApplied.push('documentGate.acceptanceCommands.audit.changed.command');
  const legacyAuditAllComment = next;
  next = next.replace(
    /\/\/ 存量文档合规验收用「aiaudit audit --audit-all」（全量模式，含 document-rules 深度校验）。/g,
    '// 存量文档合规验收先运行 aiaudit audit；需要全量排债时先用 aiaudit help audit 确认当前命令面。',
  );
  if (next !== legacyAuditAllComment) autoApplied.push('documentNaming.legacy-audit-all-comment');
  const docsRoot = ensureDocumentNamingDocsRoot(next);
  next = docsRoot.text;
  if (docsRoot.changed) autoApplied.push(...docsRoot.autoApplied);
  if (!/documentGate\s*:\s*\{/.test(next)) {
    const insert = `  documentGate: {\n${indentBlock(buildAcceptanceCommandsBlock(), 4)},\n${indentBlock(buildDocWorkflowBlock(), 4)},\n${indentBlock(buildCommandProfileBlock(), 4)},\n  },\n`;
    next = next.replace(/\n\};\s*$/, `\n${insert}};\n`);
    autoApplied.push('documentGate', 'documentGate.acceptanceCommands', 'documentGate.docWorkflow', 'documentGate.commandProfile');
    return { text: next, changed: next !== text, autoApplied };
  }
  if (!/acceptanceCommands\s*:\s*\{/.test(next)) {
    next = insertIntoDocumentGate(next, buildAcceptanceCommandsBlock());
    autoApplied.push('documentGate.acceptanceCommands');
  }
  if (!objectBlockContains(next, 'acceptanceCommands', /['"]verify\.fast['"]\s*:/)) {
    next = insertIntoAcceptanceCommands(next, "'verify.fast': { command: 'aiaudit verify --fast', scope: 'changed-set', reason: '默认快速收口。' }");
    autoApplied.push('documentGate.acceptanceCommands.verify.fast');
  }
  if (!/docWorkflow\s*:\s*\{/.test(next)) {
    next = insertIntoDocumentGate(next, buildDocWorkflowBlock());
    autoApplied.push('documentGate.docWorkflow');
  }
  if (!/commandProfile\s*:\s*\{/.test(next)) {
    next = insertIntoDocumentGate(next, buildCommandProfileBlock());
    autoApplied.push('documentGate.commandProfile');
  } else {
    const upgradedProfile = replaceDisabledEmptyCommandProfile(next);
    next = upgradedProfile.text;
    if (upgradedProfile.changed) autoApplied.push('documentGate.commandProfile');
  }
  return { text: next, changed: autoApplied.length > 0, autoApplied };
}

function objectBlockContains(text, objectName, pattern) {
  const match = new RegExp(`${escapeRegExp(objectName)}\\s*:\\s*\\{`).exec(String(text || ''));
  if (!match) return false;
  const openBrace = match.index + match[0].lastIndexOf('{');
  const end = findObjectLiteralEnd(text, openBrace);
  if (end < 0) return false;
  return pattern.test(text.slice(match.index, end + 1));
}

function replaceDisabledEmptyCommandProfile(text) {
  const match = /commandProfile\s*:\s*\{/.exec(String(text || ''));
  if (!match) return { text, changed: false };
  const openBrace = match.index + match[0].lastIndexOf('{');
  const end = findObjectLiteralEnd(text, openBrace);
  if (end < 0) return { text, changed: false };
  const block = text.slice(match.index, end + 1);
  if (!/enabled\s*:\s*false/.test(block) || !/commands\s*:\s*\{\s*\}/.test(block)) {
    return { text, changed: false };
  }
  const next = `${text.slice(0, match.index)}${indentBlock(buildCommandProfileBlock(), 4)}${text.slice(end + 1)}`;
  return { text: next, changed: true };
}

function ensureDocumentNamingDocsRoot(text) {
  let next = String(text || '');
  const autoApplied = [];
  const documentNamingMatch = /documentNaming\s*:\s*\{/.exec(next);
  if (!documentNamingMatch) {
    const block = `\n  documentNaming: {\n    enabled: true,\n    roots: ['docs/'],\n    enforceAllUnderRoots: false,\n    typeStripPrefix: 'doc.',\n    seqWidth: 4,\n    filenameCharset: 'cjk',\n    level: 'warning',\n    skipPathPrefixes: [],\n  },\n`;
    const markerIndex = next.indexOf('\n  documentGate:');
    const insertAt = markerIndex >= 0 ? markerIndex : next.search(/\n\};\s*$/);
    if (insertAt >= 0) {
      next = `${next.slice(0, insertAt)}${block}${next.slice(insertAt)}`;
      autoApplied.push('documentNaming', 'documentNaming.roots.docs');
    }
    return { text: next, changed: autoApplied.length > 0, autoApplied };
  }

  const objectEnd = findObjectLiteralEnd(next, documentNamingMatch.index + documentNamingMatch[0].length - 1);
  if (objectEnd < 0) return { text: next, changed: false, autoApplied };
  const blockText = next.slice(documentNamingMatch.index, objectEnd + 1);
  if (/roots\s*:\s*\[[\s\S]*?['"]docs\/['"][\s\S]*?\]/.test(blockText)) {
    return { text: next, changed: false, autoApplied };
  }
  const rootsMatch = /roots\s*:\s*\[([\s\S]*?)\]/.exec(blockText);
  if (rootsMatch) {
    const rootsOpen = documentNamingMatch.index + rootsMatch.index + rootsMatch[0].indexOf('[');
    const insertAt = rootsOpen + 1;
    next = `${next.slice(0, insertAt)}'docs/', ${next.slice(insertAt)}`;
  } else {
    const insertAt = documentNamingMatch.index + documentNamingMatch[0].length;
    next = `${next.slice(0, insertAt)}\n    roots: ['docs/'],${next.slice(insertAt)}`;
  }
  autoApplied.push('documentNaming.roots.docs');
  return { text: next, changed: true, autoApplied };
}

function findObjectLiteralEnd(text, openBraceIndex) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = openBraceIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function ensureAgentsMarkdownInDocumentGate(text) {
  let next = String(text || '');
  const autoApplied = [];
  const beforeDocAnchor = next;
  next = next.replace(/(docAnchor\s*:\s*\{[\s\S]*?includePatterns\s*:\s*\[\s*\r?\n)\s*\/\^AGENTS\\\.md\$\/,\r?\n/g, '$1');
  if (next !== beforeDocAnchor) autoApplied.push('docAnchor.remove-AGENTS.md');
  const beforeExclude = next;
  next = next
    .replace(/\/\(\^\|\\\/\)\(CLAUDE\|AGENTS\|agent\)\\\.md\$\/i/g, '/(^|\\/)(CLAUDE|agent)\\.md$/i');
  if (next !== beforeExclude) autoApplied.push('documentGate.include.AGENTS.md');
  const documentGateIndex = next.indexOf('documentGate:');
  if (documentGateIndex >= 0) {
    const documentGateEnd = next.indexOf('\n  // ── 模板注册', documentGateIndex);
    const documentGateText = next.slice(documentGateIndex, documentGateEnd >= 0 ? documentGateEnd : next.length);
    const includeMatch = /includePatterns\s*:\s*\[([\s\S]*?)\]/.exec(documentGateText);
    const includeEntries = includeMatch
      ? includeMatch[1].split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('//'))
      : [];
    if (includeEntries.length > 0 && !/\/\^AGENTS\\\.md\$\/,/.test(documentGateText)) {
      const includeIndex = next.indexOf('includePatterns:', documentGateIndex);
      const includeOpen = includeIndex >= 0 ? next.indexOf('[', includeIndex) : -1;
      const insertAt = includeOpen >= 0 ? next.indexOf('\n', includeOpen) + 1 : -1;
      if (insertAt > 0) {
        next = `${next.slice(0, insertAt)}      /^AGENTS\\.md$/,\n${next.slice(insertAt)}`;
        autoApplied.push('documentGate.include.AGENTS.md');
      }
    }
  }
  return { text: next, changed: autoApplied.length > 0, autoApplied: [...new Set(autoApplied)] };
}

function insertIntoDocumentGate(text, block) {
  const marker = /documentGate\s*:\s*\{/;
  const match = marker.exec(text);
  if (!match) return text;
  const insertAt = match.index + match[0].length;
  return `${text.slice(0, insertAt)}\n${indentBlock(block, 4)},${text.slice(insertAt)}`;
}

function insertIntoAcceptanceCommands(text, entry) {
  const marker = /commands\s*:\s*\{/;
  const match = marker.exec(text);
  if (!match) return text;
  const insertAt = match.index + match[0].length;
  return `${text.slice(0, insertAt)}\n      ${entry},${text.slice(insertAt)}`;
}

function buildAcceptanceCommandsBlock() {
  return `acceptanceCommands: {\n  enabled: true,\n  autoRun: false,\n  requiredCommandIds: ['audit.changed'],\n  commands: {\n    'verify.fast': {\n      command: 'aiaudit verify --fast',\n      scope: 'changed-set',\n      reason: '默认快速收口：按 changed-set 输出 focused 验证建议，不运行全量 CI。',\n    },\n    'audit.changed': {\n      command: 'aiaudit audit',\n      scope: 'changed-set',\n      reason: '审计当前 changed-set，作为受管文档关闭证据；默认不拼接 --only 长命令。',\n    },\n  },\n}`;
}

function buildDocWorkflowBlock() {
  return `docWorkflow: {\n  enabled: true,\n  requireTaskInit: true,\n  requireDocOpForCreateUpdate: true,\n  requireCloseEvidence: true,\n  unsupportedEditMode: 'requireFallbackReason',\n}`;
}

function buildCommandProfileBlock() {
  return `commandProfile: {\n  enabled: true,\n  profile: 'javascript',\n  commands: {\n    'verify.fast': {\n      command: 'aiaudit verify --fast',\n      scope: 'changed-set',\n      reason: '默认快速收口：按 changed-set 输出 focused 验证建议，不运行全量 CI。',\n    },\n    'audit.changed': {\n      command: 'aiaudit audit',\n      scope: 'changed-set',\n      reason: '审计当前 changed-set，作为受管文档关闭证据；默认不拼接 --only 长命令。',\n    },\n  },\n}`;
}

function indentBlock(block, spaces) {
  const prefix = ' '.repeat(spaces);
  return String(block).split('\n').map((line) => `${prefix}${line}`).join('\n');
}

module.exports = {

  HOST_CONFIG_FILE, DEFAULT_HOST_CONFIG_CONTENT, HOST_CONFIG_SCAFFOLD_VERSION,

  FORBIDDEN_HOST_DEFAULT_KEYS, readHostConfigScaffoldVersion, writeHostConfigUpgradeSidecar, escapeRegExp,

};

