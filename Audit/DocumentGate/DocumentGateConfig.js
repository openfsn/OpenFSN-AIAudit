// @aiep aiep-implementation-plan#feature/pr17-core
const fs = require('fs');
const path = require('path');
const { loadImplementationTrackingDefaults } = require('../Template/TemplateLoader.js');
const C = require('../Template/TemplateContractConstants.json');

/** 宿主不可覆盖：与 docs/audit/architecture/0002-template-contract.md「写死在 DocumentGateConfig」一致 */
const IMMUTABLE_DOCUMENT_GATE = {
  enabled: true,
  requiredMetadataFields: [...C.requiredMetadataFields],
  requiredFormat: C.requiredFormat,
  rulePattern: /^policy\/([a-z][a-z0-9-]{0,63}):\s+(.+)$/,
};

/** 宿主赋值无效的锁定键名（config-governance 出声用；与 IMMUTABLE_DOCUMENT_GATE 同源防漂移） */
const LOCKED_DOCUMENT_GATE_KEYS = Object.freeze(Object.keys(IMMUTABLE_DOCUMENT_GATE));

/**
 * 引擎托管目录永不进入受管文档面：出厂脚手架（README / docs 四篇 / 模板）无 aiep front matter 属设计。
 * 该排除为引擎不变量（最低保障，宿主可追加自己的 excludePatterns 但不能移除本条）——
 * 既有坑：宿主脚手架 AiAudit.config.js 携带 documentGate.excludePatterns: [] 空数组时按覆盖语义
 * 清空 host defaults 的排除，导致新宿主 init 后首次 audit 因出厂文档缺 front matter 误报 exit 2。
 */
const ENGINE_MANAGED_EXCLUDE_PATTERNS = Object.freeze([/^\.openfsn\/aiaudit\//]);

/**
 * 0021 type 词表治理：内置 30 文档 `type` 封闭枚举（DocumentGate 配置层常量，非 AIEP Core
 * `aiep.front-matter.schema.json`——Core schema 不动是红线）。type 与 template 松绑：template 定
 * 章节结构，type 定领域分类；宿主可经 `documentTypeTaxonomy.extraTypes` 追加领域 type，但不可
 * 移除内置项（本常量冻结，不参与宿主合并覆盖）。
 */
const BUILTIN_DOCUMENT_TYPES = Object.freeze([
  // 模板默认（18）：每个系统模板的默认 type
  'doc.plan', 'doc.spec', 'doc.decision', 'doc.architecture', 'doc.api', 'doc.guide',
  'doc.workflow', 'doc.policy', 'doc.report', 'doc.log', 'doc.progress', 'doc.tasklist',
  'doc.lessons', 'doc.prompt', 'doc.skill', 'doc.agent', 'doc.universal', 'doc.design',
  // 领域扩展（12）：无专属模板、落通用结构（DesignV1/SpecV1/UniversalV1 等）的领域分类
  'doc.ui', 'doc.test', 'doc.audit', 'doc.command', 'doc.schema', 'doc.template',
  'doc.code', 'doc.package', 'doc.implement', 'doc.standard', 'doc.config', 'doc.data',
]);

/**
 * type 合法性校验的库级默认。引擎默认 level=warning（避免未迁移宿主与既有偏差 type 全仓阻断）；
 * 完成现存偏差迁移的消费方（如本引擎 dev 仓 AiAudit.config.js）经 documentTypeTaxonomy.level=failure
 * 正式强制封闭枚举（见 0021 policy/migration-before-enforce）。宿主 bare-word type 迁移另行处理。
 * 宿主可经 documentTypeTaxonomy 覆盖 enabled/level、经 extraTypes 追加领域 type（仍不可移除内置项）。
 */
const DEFAULT_DOCUMENT_TYPE_TAXONOMY = Object.freeze({
  enabled: true,
  level: 'warning',
  extraTypes: [],
});

/**
 * 合并宿主 documentTypeTaxonomy 覆盖（enabled/level/extraTypes），返回规则消费的归一配置。
 * 内置 30 枚举恒定，宿主只能并入 extraTypes、不能移除内置项。
 * @param {object} config 已合并的审计配置
 */
function getDocumentTypeTaxonomyConfig(config) {
  const configured = (config && config.documentTypeTaxonomy) || {};
  const extraTypes = Array.isArray(configured.extraTypes)
    ? configured.extraTypes.map((item) => String(item).trim()).filter(Boolean)
    : [];
  // 库级默认取 DEFAULT_DOCUMENT_TYPE_TAXONOMY（PR-D 后为 failure）；宿主可显式覆盖为合法档位。
  const level = ['failure', 'warning', 'info'].includes(configured.level)
    ? configured.level
    : DEFAULT_DOCUMENT_TYPE_TAXONOMY.level;
  const enabled = configured.enabled != null
    ? configured.enabled !== false
    : DEFAULT_DOCUMENT_TYPE_TAXONOMY.enabled;
  return {
    enabled,
    level,
    extraTypes,
    allowedTypes: new Set([...BUILTIN_DOCUMENT_TYPES, ...extraTypes]),
  };
}

/**
 * 0033 markdown 长度治理配置块（DocumentGate 配置层，不动 AIEP Core schema / P·F·T 验证规范）。
 * 仿 documentTypeTaxonomy 结构：enabled / level + 阈值。引擎基线默认 level=warning（self-host 存量不阻断）；
 * strict 档由 StrictPreset 在后续批次置 level=error。本批（R1+R2）仅用 freeformDefaultMax；R3/R4 阈值
 * （docTotalWarn / docTotalError / lineMax）预留键位，由批2 实现消费。
 * 宿主可经 markdownLengthGovernance 覆盖 enabled / level / 各阈值。
 */
const DEFAULT_MARKDOWN_LENGTH_GOVERNANCE = Object.freeze({
  enabled: true,
  level: 'warning',
  freeformDefaultMax: 2000,   // R2：模板未定义自由子节默认上限（Unicode 码点）
  docTotalWarn: null,         // R3：默认不启用 20K 文档正文总码点告警；宿主显式配置正整数时生效
  docTotalError: 40000,       // R3：文档正文总码点报错阈值
  lineMax: 500,               // R4：单行码点上限
  rawByteWarn: null,          // P0：默认不启用 20 KiB 整文件原始 UTF-8 字节告警；宿主显式配置正整数时生效
  rawByteError: 40960,        // P0：整文件原始 UTF-8 字节硬上限（40 KiB），超过即 failure
});

/**
 * 合并宿主 markdownLengthGovernance 覆盖（enabled / level / 阈值），返回规则消费的归一配置。
 * @param {object} config 已合并的审计配置
 */
function getMarkdownLengthGovernanceConfig(config) {
  const configured = (config && config.markdownLengthGovernance) || {};
  const level = ['failure', 'warning', 'info'].includes(configured.level)
    ? configured.level
    : DEFAULT_MARKDOWN_LENGTH_GOVERNANCE.level;
  const enabled = configured.enabled != null
    ? configured.enabled !== false
    : DEFAULT_MARKDOWN_LENGTH_GOVERNANCE.enabled;
  const intOr = (v, fallback) => (Number.isInteger(v) && v >= 1 ? v : fallback);
  const optionalIntOr = (v, fallback) => (
    v === null ? null : (Number.isInteger(v) && v >= 1 ? v : fallback)
  );
  return {
    enabled,
    level,
    freeformDefaultMax: intOr(configured.freeformDefaultMax, DEFAULT_MARKDOWN_LENGTH_GOVERNANCE.freeformDefaultMax),
    docTotalWarn: optionalIntOr(configured.docTotalWarn, DEFAULT_MARKDOWN_LENGTH_GOVERNANCE.docTotalWarn),
    docTotalError: intOr(configured.docTotalError, DEFAULT_MARKDOWN_LENGTH_GOVERNANCE.docTotalError),
    lineMax: intOr(configured.lineMax, DEFAULT_MARKDOWN_LENGTH_GOVERNANCE.lineMax),
    rawByteWarn: optionalIntOr(configured.rawByteWarn, DEFAULT_MARKDOWN_LENGTH_GOVERNANCE.rawByteWarn),
    rawByteError: intOr(configured.rawByteError, DEFAULT_MARKDOWN_LENGTH_GOVERNANCE.rawByteError),
  };
}

/**
 * 校验原始 UTF-8 字节硬上限配置是否有效：rawByteError 必须为正整数，
 * 且若同时显式配置了正整数 rawByteWarn，则 rawByteError 不得小于 rawByteWarn。
 * @param {{ rawByteWarn?: number|null, rawByteError?: number }} govConfig
 * @returns {boolean}
 */
function hasValidRawByteErrorLimit(govConfig) {
  const errorAt = govConfig?.rawByteError;
  if (!Number.isInteger(errorAt) || errorAt < 1) return false;
  const warnAt = govConfig?.rawByteWarn;
  if (Number.isInteger(warnAt) && warnAt >= 1 && errorAt < warnAt) return false;
  return true;
}

const TRACKING_ITEM_REGEX = {
  featureItemPattern: /^feature\/([a-z][a-z0-9-]{0,63}):\s*(done|partial|pending|blocked):\s+(.+?)(?:;\s*(files|tests|missing|reason)=.+)*$/,
  acceptanceItemPattern: /^test\/([a-z][a-z0-9-]{0,63}):\s*(pass|fail|pending|blocked):\s+(.+?);\s*datetime=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})(?:; retiredBy=doc-retire-acceptance; retirementRef=\.openfsn\/aiaudit\/TrustLoop\/AcceptanceRetirementReceipts\/[a-f0-9]{64}\.json; retirementId=sha256:[a-f0-9]{64})?$/,
};

/** 未在宿主 `documentGate` 中写 `enabled` 时的库级默认（路径类策略仍可由宿主覆盖） */
const DEFAULT_DOCUMENT_GATE = {
  enabled: true,
  includePatterns: [],
  excludePatterns: [],
  requireManagedMarkdown: true,
  requiredMetadataFields: IMMUTABLE_DOCUMENT_GATE.requiredMetadataFields,
  requiredFormat: IMMUTABLE_DOCUMENT_GATE.requiredFormat,
  rulePattern: IMMUTABLE_DOCUMENT_GATE.rulePattern,
  templateLayers: {
    governed: [],
    semi: [],
  },
  templateRules: {},
  implementationTracking: {
    enabled: true,
    appliesToTemplates: ['GovernancePlanV1', 'ImplementationPlanV1'],
    requiredSections: ['实现状态', '功能清单', '验收记录'],
    featureItemPattern: TRACKING_ITEM_REGEX.featureItemPattern,
    acceptanceItemPattern: TRACKING_ITEM_REGEX.acceptanceItemPattern,
    requireEvidenceForDone: true,
    doneEvidenceFields: [...C.doneEvidenceFields],
  },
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
};

let cachedImplDefaults = null;

function readImplementationTrackingJson() {
  if (cachedImplDefaults) return cachedImplDefaults;
  cachedImplDefaults = loadImplementationTrackingDefaults();
  return cachedImplDefaults;
}

/**
 * 合并宿主允许键后，写回锁定字段并组装 implementationTracking（JSON 真源 + 代码正则）。
 * @param {object} merged 已浅合并的 documentGate
 */
function applyDocumentGateImmutable(merged) {
  const impl = readImplementationTrackingJson();
  const implementationTracking = {
    enabled: impl.enabled,
    appliesToTemplates: [...impl.appliesToTemplates],
    requiredSections: [...impl.requiredSections],
    featureItemPattern: TRACKING_ITEM_REGEX.featureItemPattern,
    acceptanceItemPattern: TRACKING_ITEM_REGEX.acceptanceItemPattern,
    requireEvidenceForDone: impl.requireEvidenceForDone,
    doneEvidenceFields: [...impl.doneEvidenceFields],
  };
  return {
    ...merged,
    enabled: IMMUTABLE_DOCUMENT_GATE.enabled,
    requiredMetadataFields: [...IMMUTABLE_DOCUMENT_GATE.requiredMetadataFields],
    requiredFormat: IMMUTABLE_DOCUMENT_GATE.requiredFormat,
    rulePattern: IMMUTABLE_DOCUMENT_GATE.rulePattern,
    excludePatterns: [
      ...ENGINE_MANAGED_EXCLUDE_PATTERNS,
      ...(Array.isArray(merged.excludePatterns) ? merged.excludePatterns : []),
    ],
    implementationTracking,
  };
}

function getDocumentGateConfig(config) {
  const configured = config.documentGate || {};
  if (Object.prototype.hasOwnProperty.call(configured, 'implementationTracking')) {
    throw new Error('Forbidden: documentGate.implementationTracking must come from DocumentGate.Defaults.json');
  }
  const merged = {
    ...DEFAULT_DOCUMENT_GATE,
    ...configured,
    templateLayers: {
      ...DEFAULT_DOCUMENT_GATE.templateLayers,
      ...(configured.templateLayers || {}),
    },
    templateRules: {
      ...DEFAULT_DOCUMENT_GATE.templateRules,
      ...(configured.templateRules || {}),
    },
    acceptanceCommands: {
      ...DEFAULT_DOCUMENT_GATE.acceptanceCommands,
      ...(configured.acceptanceCommands || {}),
      commands: {
        ...DEFAULT_DOCUMENT_GATE.acceptanceCommands.commands,
        ...(configured.acceptanceCommands?.commands || {}),
      },
    },
    docWorkflow: {
      ...DEFAULT_DOCUMENT_GATE.docWorkflow,
      ...(configured.docWorkflow || {}),
    },
    commandProfile: {
      ...DEFAULT_DOCUMENT_GATE.commandProfile,
      ...(configured.commandProfile || {}),
      commands: {
        ...DEFAULT_DOCUMENT_GATE.commandProfile.commands,
        ...(configured.commandProfile?.commands || {}),
      },
    },
  };
  return applyDocumentGateImmutable(merged);
}

function isManagedMarkdown(file, gateConfig) {
  const included = gateConfig.includePatterns.length === 0
    || gateConfig.includePatterns.some((pattern) => pattern.test(file));
  if (!included) return false;
  return !gateConfig.excludePatterns.some((pattern) => pattern.test(file));
}

function getTemplateConfig(config, templateId) {
  if (!templateId) return null;
  const template = config.documentTemplates?.[templateId];
  if (!template) return null;

  return {
    ...template,
    requiredSections: normalizeRequiredSections(config, template),
  };
}

function normalizeRequiredSections(config, template) {
  if (Array.isArray(template.requiredSections)) return template.requiredSections.map(normalizeSectionRequirement);
  if (Array.isArray(template.requiredHeadings)) return template.requiredHeadings.map(normalizeSectionRequirement);
  if (Array.isArray(config.requiredPlanSections)) return config.requiredPlanSections.map(normalizeSectionRequirement);
  return [];
}

function normalizeSectionRequirement(section) {
  if (typeof section === 'string') {
    return {
      title: section,
      titles: [section],
      id: '',
      slotNote: '',
    };
  }
  if (!section || typeof section !== 'object') {
    return {
      title: '',
      titles: [],
      id: '',
      slotNote: '',
    };
  }
  const titles = Array.isArray(section.titles)
    ? section.titles
    : [section.title].filter(Boolean);
  const slotNote = section.slotNote != null ? String(section.slotNote).trim() : '';
  return {
    title: section.title || titles[0] || section.id || '',
    titles,
    id: section.id || '',
    slotNote,
  };
}

/** 测试用：清除实现追踪 JSON 缓存 */
function resetDocumentGateConfigCacheForTests() {
  cachedImplDefaults = null;
}

module.exports = {
  DEFAULT_DOCUMENT_GATE,
  LOCKED_DOCUMENT_GATE_KEYS,
  BUILTIN_DOCUMENT_TYPES,
  DEFAULT_DOCUMENT_TYPE_TAXONOMY,
  DEFAULT_MARKDOWN_LENGTH_GOVERNANCE,
  applyDocumentGateImmutable,
  getDocumentGateConfig,
  getDocumentTypeTaxonomyConfig,
  getMarkdownLengthGovernanceConfig,
  hasValidRawByteErrorLimit,
  getTemplateConfig,
  isManagedMarkdown,
  normalizeSectionRequirement,
  resetDocumentGateConfigCacheForTests,
};
