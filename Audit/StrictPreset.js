// @aiep default-strict-audit-plan#feature/strict-preset
/**
 * 内置 strict 档位预设（走配置层，不动 AIEP Core schema / P·F·T 验证规范）。
 *
 * 触发：宿主 AiAudit.config.js 顶层声明 `strictness: 'strict'`（或脚手架默认写入）。loadMergedAuditConfig
 * 在探测到 strict 后，把本预设作为「插在 userConfig 之前」的一层注入合并序：
 *   auditDefaults → hostDefaults → STRICT_PRESET → userConfig
 * 使宿主显式配置仍能逐条覆盖放宽（如把某规则改回 warning），同时默认走严格基线。
 *
 * 引擎基线保持 balanced（auditDefaults / hostDefaults 不带 strictness、不带本预设），存量宿主不炸；
 * 「默认严格」作用在 init 脚手架默认写 strictness:'strict' 的新宿主，存量宿主一行升级即可启用。
 *
 * 内容（plan §implementationPlan 批次2）：
 *   - fallbackRuleLevel: 'failure'        —— 关键：ruleLevels 配了级别但非 strictCore 变更时，RuleLevelPolicy
 *                                             会回落 fallbackRuleLevel；默认 'warning' 即放水。strict 设 'failure'
 *                                             才让显式级别真正生效（见 RuleLevelPolicy.js）。
 *   - documentNaming.level: 'failure'     —— 文档命名规范从提示升为阻断（浅合并：仅覆盖 level 子键，保留
 *                                             hostDefaults 的 roots/enabled/filenameCharset 等）。
 *   - documentGate.requireManagedMarkdown —— 变更集内 Markdown 必须携带 aiep front matter 并过模板校验（浅合并：
 *       : true                               仅覆盖该子键，保留 includePatterns/excludePatterns 等）。
 *   - markdownLengthGovernance.level      —— R1–R4 markdown 长度治理（分级计长 / 自由子节默认 / 文档总长 /
 *       : 'failure'                          单行）由基线 warning 升为 error（浅合并：仅覆盖 level，保留各阈值）。
 *   - ruleLevels['plan-presence']         —— 复杂变更缺方案文档从 warning 升为 failure。
 *       : 'failure'
 *   - ruleLevels['host-project-rules.missing'] —— 宿主未声明项目语义规则从 warning 升为 failure。
 *       : 'failure'
 *
 * 浅合并语义（AuditConfig.mergeAuditConfig）：plain object 子键 `{...a,...b}` 浅合并、ruleLevels 同理。
 * 故 strict 只写「要覆盖的子键」，其余继承 hostDefaults / userConfig。ruleLevels 与 hostDefaults/userConfig
 * 的 ruleLevels 浅合并：strict 提供 plan-presence / host-project-rules.missing 默认严格级别，宿主可在自己的
 * ruleLevels 里逐条覆盖（后层 userConfig 胜出）。
 *
 * 项目特定规则（docAnchor.includePatterns / cochangeRules / protectedDirs）：strict **不**静默强开——它们的
 * 内容依赖宿主源码布局，引擎给不出通用默认；强开会误伤纯文档 / 异构仓、破坏编辑器中立。仅由 init 脚手架在
 * 模板里给出严格起点 + 注释，宿主自行校准。
 */

const STRICT_PRESET = Object.freeze({
  fallbackRuleLevel: 'failure',
  documentNaming: { level: 'failure' },
  documentGate: { requireManagedMarkdown: true },
  documentHierarchy: { enabled: true, level: 'failure' },
  markdownLengthGovernance: { level: 'failure' },
  ruleLevels: {
    'plan-presence': 'failure',
    'host-project-rules.missing': 'failure',
  },
});

/**
 * 探测 strictness 标志：以「不含 strict 预设」的合并值为准（userConfig 胜出，其次 hostDefaults——后者按设计
 * 不带 strictness，仅作兜底）。规范化为小写字符串后比较，仅 'strict' 触发。
 * @param {object} mergedWithoutStrict 已合并（auditDefaults → hostDefaults → userConfig）但未注入 strict 的配置
 * @returns {boolean}
 */
function isStrictnessStrict(mergedWithoutStrict) {
  const raw = mergedWithoutStrict && mergedWithoutStrict.strictness;
  return String(raw || '').trim().toLowerCase() === 'strict';
}

module.exports = {
  STRICT_PRESET,
  isStrictnessStrict,
};
