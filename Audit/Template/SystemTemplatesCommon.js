/**
 * System 模板共享 guidance 真源（收敛 #3）：*.tpl.json 用 guidanceRef 引用，Loader 展开后校验与 Gate 对拍。
 * @aiep aiep-implementation-plan#feature/trial-system-templates-common
 */
const fs = require('fs');
const path = require('path');

const COMMON_REL = path.join('Templates', 'System', 'SystemTemplatesCommon.json');

const SYSTEM_TEMPLATE_IDS = new Set([
  'AgentV1',
  'ApiV1',
  'ArchitectureV1',
  'DecisionV1',
  'DesignV1',
  'GuideV1',
  'LessonsV1',
  'LogV1',
  'PlanV1',
  'PolicyV1',
  'ProgressV1',
  'ProjectPromptV1',
  'PromptV1',
  'ReportV1',
  'SkillV1',
  'SpecV1',
  'TaskListV1',
  'UniversalV1',
  'WorkflowV1',
]);

/** @type {Map<string, { version: string, guidance: Record<string, string> }>} */
const cachedCommonByEngineRoot = new Map();

function loadSystemTemplatesCommon(engineRoot) {
  const resolvedEngineRoot = path.resolve(engineRoot);
  if (cachedCommonByEngineRoot.has(resolvedEngineRoot)) {
    return cachedCommonByEngineRoot.get(resolvedEngineRoot);
  }
  const abs = path.join(resolvedEngineRoot, COMMON_REL);
  if (!fs.existsSync(abs)) {
    throw new Error(`SystemTemplatesCommon: missing ${COMMON_REL} at engineRoot=${engineRoot}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (e) {
    throw new Error(`SystemTemplatesCommon: invalid JSON (${abs}): ${e.message}`);
  }
  if (!parsed || typeof parsed.guidance !== 'object' || Array.isArray(parsed.guidance)) {
    throw new Error('SystemTemplatesCommon: missing guidance object');
  }
  cachedCommonByEngineRoot.set(resolvedEngineRoot, parsed);
  return parsed;
}

function resetSystemTemplatesCommonCacheForTests() {
  cachedCommonByEngineRoot.clear();
}

function applyGuidanceRefToSlot(slot, guidanceMap, relPosix, pathLabel) {
  if (!slot || typeof slot !== 'object') return;
  if (typeof slot.guidanceRef === 'string') {
    const key = slot.guidanceRef.trim();
    const resolved = guidanceMap[key];
    if (typeof resolved !== 'string' || !resolved.trim()) {
      throw new Error(
        `SystemTemplatesCommon: unknown guidanceRef "${key}" at ${relPosix} (${pathLabel})`,
      );
    }
    slot.guidance = resolved;
    delete slot.guidanceRef;
  }
  if (Array.isArray(slot.subsections)) {
    for (const sub of slot.subsections) {
      applyGuidanceRefToSlot(sub, guidanceMap, relPosix, `${pathLabel}/${sub && sub.id}`);
    }
  }
}

/**
 * @param {object} contract parsed template contract (mutated)
 * @param {string} relPosix path relative to repo, e.g. packages/aiaudit/Templates/System/PlanV1.tpl.json
 * @param {string} engineRoot
 */
function resolveSystemTemplateGuidanceRefs(contract, relPosix, engineRoot) {
  if (!contract || typeof contract.id !== 'string' || !SYSTEM_TEMPLATE_IDS.has(contract.id)) {
    return contract;
  }
  void relPosix;
  const { guidance } = loadSystemTemplatesCommon(engineRoot);
  const sections = contract.sections;
  if (!sections || typeof sections !== 'object') return contract;
  applyGuidanceRefToSlot(sections.documentTitle, guidance, relPosix, 'sections.documentTitle');
  if (Array.isArray(sections.required)) {
    for (const slot of sections.required) {
      applyGuidanceRefToSlot(slot, guidance, relPosix, `sections.required/${slot && slot.id}`);
    }
  }
  if (Array.isArray(sections.allowedExtra)) {
    for (const slot of sections.allowedExtra) {
      applyGuidanceRefToSlot(slot, guidance, relPosix, `sections.allowedExtra/${slot && slot.id}`);
    }
  }
  return contract;
}

module.exports = {
  COMMON_REL,
  SYSTEM_TEMPLATE_IDS,
  loadSystemTemplatesCommon,
  resolveSystemTemplateGuidanceRefs,
  resetSystemTemplatesCommonCacheForTests,
};
