/**
 * OFSL-FILE: packages/aiaudit/Audit/ConfigGovernance.js
 * MODULE: repo-tooling
 * IDL: N/A
 * LAYER: audit-config
 * OFSL-LEGAL-ANCHOR:
 *
 * 配置治理（Tier1）：合法顶层配置字段「真源」+ 未知字段收集。
 *
 * 设计见 docs/superpowers/specs/2026-06-06-config-governance-design.md。
 * 真源是「合法字段白名单」而非 schema：Tier1 判据 = 宿主 raw config 的键路径是否在真源里；
 * 不在 = 未知 = failure。顶层键走 KNOWN_TOP_LEVEL_CONFIG_KEYS 显式清单；固定结构对象的
 * 子键走 buildNestedTruth 运行时派生 ⊕ NESTED_KNOWN_EXTRA 手登记；开放映射与数组停钻。
 *
 * KNOWN_TOP_LEVEL_CONFIG_KEYS 来源（测试守卫 G1/G2 对拍，见
 * Tests/AuditIntegration/CheckConfigGovernanceTruthSource.mjs）：
 *   ENGINE_DEFAULT_CONFIG ∪ AuditDefaults.config.js ∪ bootstrap/AiAudit.host.defaults.js
 *   ∪ eval(HostBootstrap.DEFAULT_HOST_CONFIG_CONTENT) ∪ AiAudit.config.js 的顶层键并集
 *   + CODE_ONLY_KEYS（仅引擎代码读取、无默认对象声明，G1/G2 抓不到，须手维护）。
 *
 * @aiep config-governance-tier1-plan#feature/truth-source
 */

// 仅在引擎代码读取、未在任何默认对象/生成模板声明的合法字段。新增同类须手动登记。
const CODE_ONLY_KEYS = [
  'rules', // RuleRunner.js §15.3.2 rule-toggle（config.rules）
  'auditDefaultSource', // P1Rules.js source 兜底（config.auditDefaultSource）
  // @aiep config-governance-tier1-plan#feature/editor-skill-dirs-key
  'editorSkillDirs', // HostBootstrap.ensureEditorSkills 读取；宿主可覆盖编辑器技能分发目录
  'strictness', // AuditConfig.loadMergedAuditConfig 读取；'strict' 注入内置 STRICT_PRESET 档位；无默认对象声明故登记于此
];

// 合法顶层配置键真源。改动须由 G1/G2 守卫验证（新增配置字段时守卫变红提示同步登记）。
const KNOWN_TOP_LEVEL_CONFIG_KEYS = new Set([
  'allowedRootDirs',
  'allowedRootFiles',
  'auditInfrastructureDirs',
  'auditInfrastructureFiles',
  'badDocumentFileNamePattern',
  'badSourceFileNamePattern',
  'cochangeRules',
  'codeExtensions',
  'commitMessagePattern',
  'constantsIdentifierHints',
  'directDependencyRules',
  'discouragedPatterns',
  'diagnostics',
  'docAnchor',
  'docAnchorPolicy',
  'documentChecklist',
  'documentGate',
  'documentHierarchy',
  'documentMarkerKeys',
  'documentNaming',
  'documentProfiles',
  'documentQualityPolicy',
  'documentTemplates',
  'documentTerminology',
  'documentTerminologyPathPrefixes',
  'documentTypeTaxonomy',
  'dslIdlLinkage',
  'encodingValidity',
  'eslintCheck',
  'eventBoundaryPattern',
  'eventBoundaryRequiredText',
  'externalTools',
  'fallbackRuleLevel',
  'fixUnusedByEslint',
  'forbiddenPathPatterns',
  'governanceRuleLevels',
  'immutableRuleLevels',
  'lintChanged',
  'magicNumberPattern',
  'managedPackages',
  'markdownHeadingStructure',
  'markdownLocalLinks',
  'maxChangedFilesWithoutPlan',
  'maxFileSizeBytes',
  'maxReadableBytes',
  'maxTopLevelDirsWithoutPlan',
  'migrationPatterns',
  'packageDependencyNote',
  'planDocPatterns',
  'projectProfiles',
  'projectSourceFilePattern',
  'protectedChangeApprovals',
  'protectedDirs',
  'protectedDocDirs',
  'protectedSourceDocMessage',
  'requiredPaths',
  'requiredPlanSections',
  'riskyFileNamePatterns',
  'ruleAllowlist',
  'ruleLevels',
  'scriptPlacement',
  'sourceCodeSize',
  'securityCriticalPatterns',
  'sensitiveFilePatterns',
  'sourceFileNaming',
  'sourceStructureLimits',
  'sources',
  'staleReferencePatterns',
  'strictCorePaths',
  'templateDirs',
  'textExtensions',
  'toolScriptHeader',
  'trustLoopRulePriorities',
  ...CODE_ONLY_KEYS,
]);

const INTERNAL_KEY_PREFIXES = ['_'];

/**
 * 引擎运行期注入键（_integrity / _constants / _loadedProfiles / _profileTightens /
 * _profileErrors 等）豁免：不计入真源、不报未知。
 * @param {string} key
 * @returns {boolean}
 */
function isInternalKey(key) {
  return INTERNAL_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * @returns {Set<string>} 真源副本（规则与测试守卫共用）。
 */
function getKnownTopLevelConfigKeys() {
  return new Set(KNOWN_TOP_LEVEL_CONFIG_KEYS);
}

// 开放映射顶层键：子键名自由（模板 id / 规则 id / 工具名 / 来源名 / 优先级表），不下钻。
const OPEN_MAP_TOP_KEYS = new Set([
  'documentTemplates',
  'externalTools',
  'governanceRuleLevels',
  'ruleLevels',
  'rules',
  'sources',
  'trustLoopRulePriorities',
]);

// 开放映射嵌套路径（点号路径）：到此停钻。
const OPEN_MAP_NESTED_PATHS = new Set([
  'documentGate.acceptanceCommands.commands',
  'documentGate.commandProfile.commands',
  'documentGate.templateRules',
]);

// 仅引擎代码 / 宿主开箱模板声明、未在任何运行时默认对象出现的合法子键。
// 守卫 G4 防腐：某键一旦变为可派生，必须从此表删除（见 CheckConfigGovernanceTruthSource.mjs）。
const NESTED_KNOWN_EXTRA = {
  docAnchorPolicy: [
    'enforceAnchoredFeatureUpdateOnCodeChange',
    'enforceEachFileHasAnchor',
    'enforceSingleDocIdPerFile',
  ],
  markdownHeadingStructure: ['enabled', 'level', 'maxLevelJump', 'pathPrefixes'],
  markdownLocalLinks: [
    'detectMarkdownLinkCycles',
    'enabled',
    'excludeReadmeMdFromLinkCycle',
    'ignorePatterns',
    'level',
    'linkCycleScanRoots',
    'pathPrefixes',
    'strictMarkdownDocPrefixes',
    'strictViolationLevel',
    'validateBracketHeadingFragments',
  ],
};

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.getPrototypeOf(value) === Object.prototype;
}

function collectNestedKeys(value, pathPrefix, truth) {
  if (!isPlainObject(value)) return;
  if (!truth.has(pathPrefix)) truth.set(pathPrefix, new Set());
  const bucket = truth.get(pathPrefix);
  for (const [key, child] of Object.entries(value)) {
    if (isInternalKey(key)) continue;
    bucket.add(key);
    const childPath = `${pathPrefix}.${key}`;
    if (OPEN_MAP_NESTED_PATHS.has(childPath)) continue;
    collectNestedKeys(child, childPath, truth);
  }
}

let cachedNestedTruth = null;

/**
 * 派生「固定结构对象」子键真源：Map<点号父路径, Set<合法子键>>。
 * 派生源（pkg assets 运行时全部可得）= ENGINE_DEFAULT_CONFIG ∪ AuditDefaults.config.js
 * ∪ bootstrap/AiAudit.host.defaults.js ∪ DEFAULT_DOCUMENT_GATE（documentGate 专用，剔除
 * 宿主禁配的 implementationTracking）⊕ NESTED_KNOWN_EXTRA。
 * 惰性 require 派生源，避免模块加载序耦合。
 * @param {{ includeExtra?: boolean }} [options] includeExtra=false 供守卫 G4 对拍纯派生集
 * @returns {Map<string, Set<string>>}
 * @aiep config-governance-tier1-plan#feature/nested-truth
 */
function buildNestedTruth(options = {}) {
  const includeExtra = options.includeExtra !== false;
  if (includeExtra && cachedNestedTruth) return cachedNestedTruth;
  const { ENGINE_DEFAULT_CONFIG } = require('./AuditContext.js');
  const auditDefaults = require('../AuditDefaults.config.js');
  const hostDefaults = require('../bootstrap/AiAudit.host.defaults.js');
  const { DEFAULT_DOCUMENT_GATE } = require('./DocumentGate/DocumentGateConfig.js');
  const gateTemplate = { ...DEFAULT_DOCUMENT_GATE };
  delete gateTemplate.implementationTracking; // 宿主禁配（getDocumentGateConfig 直接 throw），不入真源
  const truth = new Map();
  const derivationSources = [ENGINE_DEFAULT_CONFIG, auditDefaults, hostDefaults, { documentGate: gateTemplate }];
  for (const sourceConfig of derivationSources) {
    for (const [key, value] of Object.entries(sourceConfig)) {
      if (isInternalKey(key) || OPEN_MAP_TOP_KEYS.has(key)) continue;
      collectNestedKeys(value, key, truth);
    }
  }
  if (includeExtra) {
    for (const [parentPath, extraKeys] of Object.entries(NESTED_KNOWN_EXTRA)) {
      if (!truth.has(parentPath)) truth.set(parentPath, new Set());
      for (const key of extraKeys) truth.get(parentPath).add(key);
    }
    cachedNestedTruth = truth;
  }
  return truth;
}

function collectUnknownPaths(value, pathPrefix, truth, out) {
  if (!isPlainObject(value)) return;
  const known = truth.get(pathPrefix);
  if (!known) return; // 真源对该路径无子键知识 → 不下钻（保持宽容，键存在性校验而非 schema）
  for (const [key, child] of Object.entries(value)) {
    if (isInternalKey(key)) continue;
    const childPath = `${pathPrefix}.${key}`;
    if (!known.has(key)) {
      out.push(childPath);
      continue;
    }
    if (OPEN_MAP_NESTED_PATHS.has(childPath)) continue;
    collectUnknownPaths(child, childPath, truth, out);
  }
}

/**
 * 收集 raw（未合并）宿主配置中的未知键路径：未知顶层键 + 固定结构对象的未知子键（点号路径）。
 * @param {unknown} rawConfig
 * @returns {string[]} 已排序
 */
function findUnknownConfigKeyPaths(rawConfig) {
  if (!isPlainObject(rawConfig)) return [];
  const truth = buildNestedTruth();
  const out = [];
  for (const [key, value] of Object.entries(rawConfig)) {
    if (isInternalKey(key)) continue;
    if (!KNOWN_TOP_LEVEL_CONFIG_KEYS.has(key)) {
      out.push(key);
      continue;
    }
    if (OPEN_MAP_TOP_KEYS.has(key)) continue;
    collectUnknownPaths(value, key, truth, out);
  }
  return out.sort();
}

/**
 * 收集宿主对 documentGate 锁定键的赋值（运行时被锁定值覆盖，赋值无效 → 出声）。
 * @param {unknown} rawConfig
 * @returns {string[]} 已排序的点号路径
 * @aiep config-governance-tier1-plan#feature/locked-field-signal
 */
function findLockedDocumentGateOverrides(rawConfig) {
  if (!isPlainObject(rawConfig) || !isPlainObject(rawConfig.documentGate)) return [];
  const { LOCKED_DOCUMENT_GATE_KEYS } = require('./DocumentGate/DocumentGateConfig.js');
  return LOCKED_DOCUMENT_GATE_KEYS
    .filter((key) => Object.prototype.hasOwnProperty.call(rawConfig.documentGate, key))
    .map((key) => `documentGate.${key}`)
    .sort();
}

function findInvalidRuleAllowlistEntries(rawConfig, root) {
  if (!isPlainObject(rawConfig) || !Object.prototype.hasOwnProperty.call(rawConfig, 'ruleAllowlist')) return [];
  if (!Array.isArray(rawConfig.ruleAllowlist)) return [{ index: null, reason: 'array-type' }];
  const { validateAllowlistEntry } = require('./RuleAllowlistPolicy.js');
  return rawConfig.ruleAllowlist.flatMap((entry, index) => {
    const result = validateAllowlistEntry(entry, { root });
    return result.valid ? [] : [{ index, reason: result.reason }];
  });
}

module.exports = {
  CODE_ONLY_KEYS,
  KNOWN_TOP_LEVEL_CONFIG_KEYS,
  INTERNAL_KEY_PREFIXES,
  OPEN_MAP_TOP_KEYS,
  OPEN_MAP_NESTED_PATHS,
  NESTED_KNOWN_EXTRA,
  isInternalKey,
  getKnownTopLevelConfigKeys,
  buildNestedTruth,
  findUnknownConfigKeyPaths,
  findLockedDocumentGateOverrides,
  findInvalidRuleAllowlistEntries,
};
