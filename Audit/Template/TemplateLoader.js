/**
 * Template Contract System v1.0 — 启动期加载、校验、哈希、冻结。
 * getTemplate / loadTemplates 仅此文件导出（docs/audit/architecture/0002-template-contract.md P2）。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { validateTemplate } = require('./TemplateValidator.js');
const C = require('./TemplateContractConstants.json');
const {
  getTemplatesDirAbs,
  getRepoRootFromAuditScriptRoot,
  collectTplJsonFiles,
  collectRootCustomTplJsonFiles,
  TEMPLATES_REL_PREFIX,
} = require('./TemplateContractPaths.js');
const {
  COMMON_REL,
  resolveSystemTemplateGuidanceRefs,
} = require('./SystemTemplatesCommon.js');
const { canonicalizeTextBytes } = require('./CanonicalHash.js');

const DEFAULT_AUDIT_SCRIPT_ROOT = path.join(__dirname, '..', '..');
const TEMPLATE_DIR = getTemplatesDirAbs(DEFAULT_AUDIT_SCRIPT_ROOT);
const IMPL_DEFAULTS_PATH = path.join(__dirname, 'DocumentGate.Defaults.json');
const TEMPLATE_ALLOWLIST_PATH = path.join(__dirname, 'TemplateAllowlist.json');

/** @type {Map<string, Map<string, { contract: object, templateFileSha256Hex: string, templateHash: string, relPath: string }>>} */
const frozenCache = new Map();

function templateCacheKey(hostRoot, engineRoot) {
  return `${path.resolve(hostRoot)}|${path.resolve(engineRoot)}`;
}

function isHostTemplateMode(hostRoot, engineRoot) {
  return path.resolve(hostRoot) !== path.resolve(engineRoot);
}

function sha256Utf8File(absPath) {
  const buf = fs.readFileSync(absPath);
  const hex = crypto.createHash('sha256').update(canonicalizeTextBytes(buf)).digest('hex');
  return { hex, buf };
}

/**
 * 将契约 `sections` 归并为 `documentTemplates[*].requiredSections` 形状：
 * `{ id, title, titles: [title], slotNote }`（`slotNote` 来自契约槽位 **note**，供 **headingBracketNotePolicy** 与 Gate 对拍；不把 note 并入 titles）。
 * @param {object} contract
 * @returns {object[]}
 */
/**
 * 根据模板契约结构推导治理级别，不依赖显式声明的 governance 字段。
 * 规则：附录形 → governed；P/F/T 或约束激活 → governed；3+ 必选节 → governed；其余 → semi。
 * @param {object} contract
 * @returns {'governed' | 'semi'}
 */
function deriveGovernance(contract) {
  if (contract.sections?.documentTitle != null && typeof contract.sections.documentTitle === 'object') return 'governed';
  const r = contract.rules || {};
  if (r.requireP || r.requireF || r.requireT) return 'governed';
  const cons = r.constraints || {};
  if (cons.pMustReferenceF || cons.fMustBeReferencedByP || cons.tMustReferenceP) return 'governed';
  const reqLen = Array.isArray(contract.sections?.required) ? contract.sections.required.length : 0;
  if (reqLen >= C.sectionComplexityGovernedThreshold) return 'governed';
  return 'semi';
}

/**
 * 从规则推导是否需要实现追踪。
 * 规则：governed + freeTitle（非附录形）→ 需要追踪。
 * @param {object} contract
 * @returns {boolean}
 */
function requiresImplementationTracking(contract) {
  if (deriveGovernance(contract) !== 'governed') return false;
  if (contract.sections?.documentTitle != null && typeof contract.sections.documentTitle === 'object') return false;
  return contract.sectionTitleProfile === 'freeTitle';
}

function contractSectionsToRequiredSections(contract) {
  const out = [];
  const add = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const slot of arr) {
      if (!slot || typeof slot.title !== 'string') continue;
      const id = String(slot.id || '').trim();
      const title = String(slot.title).trim();
      const note = slot.note != null ? String(slot.note).trim() : '';
      let canonicalTitle;
      let slotNote;
      if (note !== '') {
        canonicalTitle = title;
        slotNote = note;
      } else {
        canonicalTitle = id;
        slotNote = title;
      }
      out.push({
        id,
        title: canonicalTitle,
        titles: [canonicalTitle],
        slotNote,
      });
    }
  };
  add(contract.sections?.required);
  return out;
}

function contractSectionsToSearchSlots(contract) {
  const out = [];
  const add = (slot, slotPath, kind, required) => {
    if (!slot || typeof slot !== 'object') return;
    const id = String(slotPath || slot.id || '').trim();
    const search = slot.search;
    if (search && typeof search === 'object' && !Array.isArray(search)) {
      out.push(Object.freeze({
        id,
        title: String(slot.title || ''),
        role: String(search.role || ''),
        weight: Number(search.weight || 0),
        required: Boolean(required),
        kind,
      }));
    }
    if (!Array.isArray(slot.subsections)) return;
    for (const sub of slot.subsections) {
      const subId = String(sub && sub.id || '').trim();
      if (!subId) continue;
      add(sub, id ? `${id}.${subId}` : subId, 'subsection', required);
    }
  };
  add(contract.sections?.documentTitle, 'title', 'documentTitle', true);
  for (const slot of Array.isArray(contract.sections?.required) ? contract.sections.required : []) {
    add(slot, String(slot && slot.id || ''), 'required', true);
  }
  for (const slot of Array.isArray(contract.sections?.allowedExtra) ? contract.sections.allowedExtra : []) {
    add(slot, String(slot && slot.id || ''), 'allowedExtra', false);
  }
  return Object.freeze(out);
}

// @aiep aiep-implementation-plan#feature/next06-constraints-fallback
/**
 * 契约优先：tpl.rules.constraints 为 SSOT；为空时从 documentQualityPolicy 回退。
 * 过渡期双路径均保留，但契约路径为真源。
 */
function ensureConstraintsFallback(rules, qualityPolicy) {
  if (!rules || typeof rules !== 'object') return {};
  const hasConstraints = rules.constraints && typeof rules.constraints === 'object'
    && Object.keys(rules.constraints).length > 0;
  if (hasConstraints) return rules;
  // 回退：从 documentQualityPolicy 构建默认约束
  const qp = qualityPolicy && typeof qualityPolicy === 'object' ? qualityPolicy : {};
  const bindingEnabled = qp.enforceRuleFeatureBinding !== false;
  return {
    ...rules,
    constraints: {
      pMustReferenceF: bindingEnabled,
      fMustBeReferencedByP: bindingEnabled,
      tMustReferenceP: false,
    },
  };
}

/**
 * 将已校验契约合并进 `config.documentTemplates[id]`（宿主保留 type、level、requireRules 等策略字段）。
 * @param {object} config merged audit config (mutated)
 * @param {string} templateRoot 宿主 hostRoot 或引擎 engineRoot
 * @param {{ engineRoot: string, repoRoot?: string }} opts
 */
function mergeTemplateContractsIntoDocumentTemplates(config, templateRoot, opts = {}) {
  const engineRoot = opts.engineRoot || templateRoot;
  const repoRoot = opts.repoRoot || path.join(path.resolve(engineRoot), '..', '..');
  const byId = loadTemplates(templateRoot, { engineRoot, repoRoot, session: opts.session });
  if (!byId || byId.size === 0) return config;
  ensureTemplateCoverage(config, byId);
  config._templateBindings = Object.freeze({
    byId: Object.fromEntries(byId),
  });
  for (const [id, entry] of byId.entries()) {
    assignDocumentTemplateEntry(config, id, entry);
  }
  // 从模板契约结构自动推导 templateLayers，host config 显式声明优先
  autoDeriveTemplateLayers(config, byId);
  return config;
}

/**
 * 把单个已加载模板 entry 成形写入 `config.documentTemplates[id]`（宿主保留 type/level 等策略字段）。
 * 系统模板趟与宿主自定义模板趟共用，避免成形逻辑重复。
 * @param {object} config
 * @param {string} id
 * @param {{ contract: object, templateHash: string, templateFileSha256Hex: string }} entry
 */
function assignDocumentTemplateEntry(config, id, entry) {
  if (!config.documentTemplates) config.documentTemplates = {};
  const host = config.documentTemplates && config.documentTemplates[id];
  const hostObj = host && typeof host === 'object' ? host : {};
  assertNoForbiddenSemanticFields(id, hostObj);
  const req = contractSectionsToRequiredSections(entry.contract);
  const mergedRequired = req.length > 0 ? req : hostObj.requiredSections;
  const bracketPolicy = entry.contract.headingBracketNotePolicy === 'requiredWhenNote'
    ? 'requiredWhenNote'
    : 'off';
  config.documentTemplates[id] = {
    ...hostObj,
    templateId: id,
    governance: deriveGovernance(entry.contract),
    requiredSections: mergedRequired,
    searchSlots: contractSectionsToSearchSlots(entry.contract),
    sectionTitleProfile: entry.contract.sectionTitleProfile,
    headingBracketNotePolicy: bracketPolicy,
    templateContract: Object.freeze(entry.contract),
    templateContractVersion: entry.contract.version,
    templateHash: entry.templateHash,
    templateFileSha256Hex: entry.templateFileSha256Hex,
    rulesFromContract: Object.freeze(ensureConstraintsFallback(entry.contract.rules || {}, config.documentQualityPolicy)),
    auditFromContract: Object.freeze(entry.contract.audit || {}),
  };
}

/**
 * 按 byId 的契约治理级别把新模板 id 追加进 `config.documentGate.templateLayers`，host 显式声明优先、已存在不重复。
 * @param {object} config
 * @param {Map<string, { contract: object }>} byId
 */
function autoDeriveTemplateLayers(config, byId) {
  if (!config.documentGate) config.documentGate = {};
  const hostGoverned = config.documentGate.templateLayers?.governed || [];
  const hostSemi = config.documentGate.templateLayers?.semi || [];
  const hostGovernedSet = new Set(hostGoverned.map(String));
  const hostSemiSet = new Set(hostSemi.map(String));
  const autoGoverned = [];
  const autoSemi = [];
  for (const [id, entry] of byId.entries()) {
    const gov = deriveGovernance(entry.contract);
    if (gov === 'governed' && !hostGovernedSet.has(id)) autoGoverned.push(id);
    if (gov === 'semi' && !hostSemiSet.has(id)) autoSemi.push(id);
  }
  config.documentGate.templateLayers = {
    governed: [...hostGoverned.map(String), ...autoGoverned],
    semi: [...hostSemi.map(String), ...autoSemi],
  };
}

/**
 * 0040：宿主自定义模板加载——对真实宿主（hostRoot != engineRoot）加载其 `Templates/` 根级
 * （排除 System/）自定义模板，按宿主 allowlist 批准后并入 `documentTemplates`，不覆盖已加载的系统模板。
 * 系统模板仍单源（引擎包内/全局库），自审计同根不触发本趟。
 * @param {object} config merged audit config (mutated)
 * @param {string} hostRoot 宿主 .openfsn/aiaudit 根
 * @param {{ engineRoot: string, repoRoot?: string }} opts
 */
function mergeHostCustomTemplatesIntoDocumentTemplates(config, hostRoot, opts = {}) {
  const engineRoot = path.resolve(opts.engineRoot || hostRoot);
  const resolvedHost = path.resolve(hostRoot);
  if (resolvedHost === engineRoot) return config;
  const customById = loadHostCustomTemplates(resolvedHost, { engineRoot, repoRoot: opts.repoRoot, session: opts.session });
  if (!customById || customById.size === 0) return config;
  const loadedSystemIds = config._templateBindings?.byId || {};
  const added = new Map();
  for (const [id, entry] of customById.entries()) {
    // 不覆盖已加载的系统模板 id（系统模板单源优先）。
    if (Object.prototype.hasOwnProperty.call(loadedSystemIds, id)) continue;
    assignDocumentTemplateEntry(config, id, entry);
    added.set(id, entry);
  }
  if (added.size === 0) return config;
  autoDeriveTemplateLayers(config, added);
  config._templateBindings = Object.freeze({
    byId: { ...loadedSystemIds, ...Object.fromEntries(added) },
  });
  return config;
}

function ensureTemplateCoverage(config, byId) {
  const expected = new Set();
  const docs = config?.documentTemplates;
  if (docs && typeof docs === 'object') {
    for (const id of Object.keys(docs)) expected.add(id);
  }
  const templateRules = config?.documentGate?.templateRules;
  if (templateRules && typeof templateRules === 'object') {
    for (const id of Object.keys(templateRules)) expected.add(id);
  }
  const layers = config?.documentGate?.templateLayers || {};
  for (const id of layers.governed || []) expected.add(String(id));
  for (const id of layers.semi || []) expected.add(String(id));
  for (const templateId of expected) {
    if (byId.has(templateId)) continue;
    const loaded = [...byId.keys()].sort().join(', ');
    throw new Error(
      `Template not found: ${templateId}\n`
      + `  模板「${templateId}」已在配置（documentTemplates / templateRules / templateLayers）中声明，`
      + '但未在已加载的模板集中找到。常见原因：\n'
      + '  1) 全局/打包的 aiaudit 可执行文件已过期——声明侧（较新配置含该模板）'
      + '与打包侧（旧引擎快照缺该模板）不一致。\n'
      + '     恢复：npm run build:all && node packages/aiaudit/AIAudit.js install --global\n'
      + `  2) 配置中的模板 id 拼写有误，或该模板尚未登记为系统模板（Templates/System/${templateId}.tpl.json）。\n`
      + `  已加载模板（${byId.size}）：${loaded}`,
    );
  }
}

function assertNoForbiddenSemanticFields(templateId, host) {
  for (const key of C.forbiddenHostSemanticFields) {
    if (Object.prototype.hasOwnProperty.call(host, key)) {
      throw new Error(`Forbidden: ${key} must be in tpl (template: ${templateId})`);
    }
  }
}

/**
 * @param {string} hostRoot 模板目录根（宿主或引擎包根）
 * @param {{ engineRoot?: string, repoRoot?: string }} [opts]
 * @returns {Map<string, { contract: object, templateFileSha256Hex: string, templateHash: string, relPath: string }>}
 */
function loadTemplates(hostRoot, opts = {}) {
  const templateRoot = path.isAbsolute(hostRoot) ? hostRoot : path.resolve(hostRoot);
  const engineRoot = path.resolve(opts.engineRoot || templateRoot);
  const cacheKey = templateCacheKey(templateRoot, engineRoot);
  if (opts.session && typeof opts.session.getTemplateRegistry === 'function') {
    return opts.session.getTemplateRegistry(cacheKey, () => loadTemplatesResolved(templateRoot, engineRoot, opts, cacheKey));
  }
  return loadTemplatesResolved(templateRoot, engineRoot, opts, cacheKey);
}

function loadTemplatesResolved(templateRoot, engineRoot, opts, cacheKey) {
  const useGlobalCache = !opts.session;
  if (useGlobalCache && frozenCache.has(cacheKey)) {
    return frozenCache.get(cacheKey);
  }
  const hostMode = isHostTemplateMode(templateRoot, engineRoot);
  const dir = getTemplatesDirAbs(templateRoot);
  if (!fs.existsSync(dir)) {
    const empty = new Map();
    if (useGlobalCache) frozenCache.set(cacheKey, empty);
    return empty;
  }
  const repoRoot = opts.repoRoot
    ? path.resolve(opts.repoRoot)
    : getRepoRootFromAuditScriptRoot(engineRoot);
  const files = collectTplJsonFiles(dir, repoRoot);
  const engineAllowlist = loadEngineAllowlist(engineRoot, { session: opts.session });
  const templateAllowlist = hostMode
    ? loadHostTemplateAllowlist(templateRoot, { session: opts.session })
    : engineAllowlist;

  const constantsPath = path.join(__dirname, 'TemplateContractConstants.json');
  if (fs.existsSync(constantsPath)) {
    const { hex: constantsHex } = sha256Utf8File(constantsPath);
    const expectedHash = engineAllowlist['_constants'];
    if (typeof expectedHash !== 'string' || !expectedHash.trim()) {
      throw new Error('TemplateLoader: constants hash not found in engine allowlist (_constants key missing)');
    }
    if (expectedHash !== `sha256:${constantsHex}`) {
      throw new Error(
        `TemplateLoader: constants file hash mismatch (approved ${expectedHash}, got sha256:${constantsHex})`,
      );
    }
  }
  assertAuditIntegrity(engineRoot, engineAllowlist);

  const byId = new Map();
  const allowlistRoot = hostMode ? templateRoot : engineRoot;
  for (const file of files) {
    loadOneTemplateInto(byId, file, { engineRoot, allowlist: templateAllowlist, allowlistRoot });
  }
  if (useGlobalCache) frozenCache.set(cacheKey, byId);
  return byId;
}

/**
 * 加载、校验、批准单个模板文件并写入 byId（系统模板趟与宿主自定义模板趟共用）。
 * @param {Map} byId 累积容器（重复 id 抛错）
 * @param {{ abs: string, relPosix: string, fileName: string }} file
 * @param {{ engineRoot: string, allowlist: object, allowlistRoot: string }} ctx
 */
function loadOneTemplateInto(byId, file, ctx) {
  const { abs, relPosix, fileName } = file;
  const { engineRoot, allowlist, allowlistRoot } = ctx;
  const { hex } = sha256Utf8File(abs);
  const raw = fs.readFileSync(abs, 'utf8');
  let contract;
  try {
    contract = JSON.parse(raw);
  } catch (e) {
    throw new Error(`TemplateLoader: invalid JSON ${relPosix}: ${e.message}`);
  }
  // @aiep aiep-implementation-plan#feature/trial-plan-decision-v1
  resolveSystemTemplateGuidanceRefs(contract, relPosix, engineRoot);
  const v = validateTemplate(contract);
  if (!v.valid) {
    throw new Error(`TemplateLoader: ${relPosix} failed validation: ${v.errors.join(', ')}`);
  }
  const expectedId = fileName.replace(/\.tpl\.json$/i, '');
  if (contract.id !== expectedId) {
    throw new Error(
      `TemplateLoader: file ${relPosix} id "${contract.id}" must match basename ${expectedId}`,
    );
  }
  if (byId.has(contract.id)) {
    throw new Error(
      `TemplateLoader: duplicate template id "${contract.id}" (${byId.get(contract.id).relPath} vs ${relPosix})`,
    );
  }
  const templateHash = `sha256:${hex}`;
  assertTemplateApproved(contract.id, templateHash, allowlist, allowlistRoot);
  byId.set(
    contract.id,
    Object.freeze({
      contract: Object.freeze(JSON.parse(JSON.stringify(contract))),
      templateFileSha256Hex: hex,
      templateHash,
      relPath: relPosix,
    }),
  );
}

/**
 * 加载宿主放在 `Templates/` 根级（排除 System/）的自定义模板，按宿主 allowlist 批准。
 * 不做引擎完整性自检（已在系统模板趟断言）；缺目录/无文件返回空 Map。
 * @param {string} hostRoot 宿主 .openfsn/aiaudit 根（绝对路径）
 * @param {{ engineRoot: string, repoRoot?: string }} opts
 * @returns {Map<string, { contract: object, templateFileSha256Hex: string, templateHash: string, relPath: string }>}
 */
function loadHostCustomTemplates(hostRoot, opts = {}) {
  const templateRoot = path.resolve(hostRoot);
  const engineRoot = path.resolve(opts.engineRoot || templateRoot);
  const cacheKey = `custom|${templateCacheKey(templateRoot, engineRoot)}`;
  if (opts.session && typeof opts.session.getTemplateRegistry === 'function') {
    return opts.session.getTemplateRegistry(cacheKey, () => loadHostCustomTemplatesResolved(templateRoot, engineRoot, opts, cacheKey));
  }
  return loadHostCustomTemplatesResolved(templateRoot, engineRoot, opts, cacheKey);
}

function loadHostCustomTemplatesResolved(templateRoot, engineRoot, opts, cacheKey) {
  const useGlobalCache = !opts.session;
  if (useGlobalCache && frozenCache.has(cacheKey)) {
    return frozenCache.get(cacheKey);
  }
  const dir = getTemplatesDirAbs(templateRoot);
  if (!fs.existsSync(dir)) {
    const empty = new Map();
    if (useGlobalCache) frozenCache.set(cacheKey, empty);
    return empty;
  }
  const repoRoot = opts.repoRoot
    ? path.resolve(opts.repoRoot)
    : getRepoRootFromAuditScriptRoot(engineRoot);
  const files = collectRootCustomTplJsonFiles(dir, repoRoot);
  if (files.length === 0) {
    const empty = new Map();
    if (useGlobalCache) frozenCache.set(cacheKey, empty);
    return empty;
  }
  const allowlist = loadHostTemplateAllowlist(templateRoot, { session: opts.session });
  const byId = new Map();
  for (const file of files) {
    loadOneTemplateInto(byId, file, { engineRoot, allowlist, allowlistRoot: templateRoot });
  }
  if (useGlobalCache) frozenCache.set(cacheKey, byId);
  return byId;
}

function loadEngineAllowlist(engineRoot, opts = {}) {
  const allowlistPath = path.join(engineRoot, 'Audit', 'Template', 'TemplateAllowlist.json');
  if (opts.session && typeof opts.session.getAllowlist === 'function') {
    return opts.session.getAllowlist(`engine:${path.resolve(engineRoot)}`, () => readAllowlistJson(allowlistPath, 'engine'));
  }
  return readAllowlistJson(allowlistPath, 'engine');
}

function loadHostTemplateAllowlist(hostRoot, opts = {}) {
  const allowlistPath = path.join(hostRoot, 'TemplateAllowlist.json');
  const parsed = opts.session && typeof opts.session.getAllowlist === 'function'
    ? opts.session.getAllowlist(`host:${path.resolve(hostRoot)}`, () => readAllowlistJson(allowlistPath, 'host'))
    : readAllowlistJson(allowlistPath, 'host');
  if (parsed._integrity != null) {
    throw new Error(
      `TemplateLoader: host allowlist must not contain _integrity (use engine allowlist at engineRoot; hostRoot=${hostRoot})`,
    );
  }
  if (parsed._constants != null) {
    throw new Error(
      `TemplateLoader: host allowlist must not contain _constants (hostRoot=${hostRoot})`,
    );
  }
  return parsed;
}

function readAllowlistJson(allowlistPath, label) {
  if (!fs.existsSync(allowlistPath)) {
    throw new Error(`TemplateLoader: ${label} allowlist missing: ${allowlistPath}`);
  }
  const raw = fs.readFileSync(allowlistPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`TemplateLoader: invalid ${label} allowlist JSON (${allowlistPath}): ${e.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`TemplateLoader: ${label} allowlist must be an object (${allowlistPath})`);
  }
  return parsed;
}

function assertAuditIntegrity(engineRoot, allowlist) {
  const manifest = allowlist['_integrity'];
  if (!manifest || typeof manifest !== 'object') {
    throw new Error(
      `TemplateLoader: integrity manifest missing in engine allowlist (_integrity key; engineRoot=${engineRoot})`,
    );
  }
  const base = path.resolve(engineRoot);
  for (const [relPath, expectedHash] of Object.entries(manifest)) {
    const absPath = path.join(base, relPath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`TemplateLoader: integrity check failed — file missing: ${relPath} (engineRoot=${engineRoot})`);
    }
    const { hex } = sha256Utf8File(absPath);
    const actualHash = `sha256:${hex}`;
    if (actualHash !== expectedHash) {
      throw new Error(
        `TemplateLoader: integrity check failed — ${relPath} hash mismatch at engineRoot (approved ${expectedHash}, got ${actualHash})`,
      );
    }
  }
  const commonRelPosix = COMMON_REL.split(path.sep).join('/');
  const expectedCommonHash = manifest[commonRelPosix];
  if (typeof expectedCommonHash !== 'string' || !expectedCommonHash.trim()) {
    throw new Error(
      `TemplateLoader: integrity check failed — _integrity missing ${commonRelPosix} (engineRoot=${engineRoot})`,
    );
  }
}

function assertTemplateApproved(templateId, templateHash, allowlist, allowlistRoot) {
  const approvedHash = allowlist[templateId];
  if (typeof approvedHash !== 'string' || !approvedHash.trim()) {
    throw new Error(
      `TemplateLoader: template not approved in allowlist: ${templateId} (allowlistRoot=${allowlistRoot})`,
    );
  }
  if (approvedHash !== templateHash) {
    throw new Error(
      `TemplateLoader: template hash mismatch for ${templateId} at ${allowlistRoot} (approved ${approvedHash}, got ${templateHash})`,
    );
  }
}

/**
 * @param {string} id template id
 * @param {string} [auditScriptRoot]
 */
function getTemplate(id, auditScriptRoot, opts = {}) {
  const root = auditScriptRoot || DEFAULT_AUDIT_SCRIPT_ROOT;
  const byId = loadTemplates(root, opts);
  const entry = byId.get(id);
  if (!entry) {
    throw new Error(`getTemplate: unknown template contract id "${id}"`);
  }
  return entry;
}

function resetTemplateCacheForTests() {
  frozenCache.clear();
}

function loadImplementationTrackingDefaults() {
  const raw = fs.readFileSync(IMPL_DEFAULTS_PATH, 'utf8');
  const j = JSON.parse(raw);
  if (!j || typeof j !== 'object') throw new Error('implementation-tracking defaults: invalid root');
  if (typeof j.enabled !== 'boolean') throw new Error('implementation-tracking defaults: missing enabled');
  if (!Array.isArray(j.appliesToTemplates)) throw new Error('implementation-tracking defaults: missing appliesToTemplates');
  if (!Array.isArray(j.requiredSections)) throw new Error('implementation-tracking defaults: missing requiredSections');
  if (typeof j.requireEvidenceForDone !== 'boolean') {
    throw new Error('implementation-tracking defaults: missing requireEvidenceForDone');
  }
  if (!Array.isArray(j.doneEvidenceFields)) throw new Error('implementation-tracking defaults: missing doneEvidenceFields');
  return j;
}

module.exports = {
  getTemplate,
  loadTemplates,
  loadEngineAllowlist,
  loadHostTemplateAllowlist,
  isHostTemplateMode,
  mergeTemplateContractsIntoDocumentTemplates,
  mergeHostCustomTemplatesIntoDocumentTemplates,
  loadHostCustomTemplates,
  contractSectionsToRequiredSections,
  contractSectionsToSearchSlots,
  loadImplementationTrackingDefaults,
  resetTemplateCacheForTests,
  TEMPLATE_DIR,
  TEMPLATES_REL_PREFIX,
  IMPL_DEFAULTS_PATH,
  TEMPLATE_ALLOWLIST_PATH,
};
