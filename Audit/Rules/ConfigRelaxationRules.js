/**
 * OFSL-FILE: packages/aiaudit/Audit/Rules/ConfigRelaxationRules.js
 * MODULE: repo-tooling
 * IDL: N/A
 * LAYER: audit-rules
 * OFSL-LEGAL-ANCHOR:
 *
 * 配置治理（Tier2）：放宽检测。对比宿主 raw config 与引擎基线
 * （mergeAuditConfig({}, ENGINE_DEFAULT_CONFIG, AuditDefaults, host.defaults)，不含 user），
 * 机械可判的放宽 → warning（不阻断）。四类向量：
 *   R1 ruleLevels 降级 / 'pass' 静默化 / 非法级别值（被引擎静默忽略的拼写错误）
 *   R2 allowedRootDirs / allowedRootFiles 覆盖语义缩小（含空数组清空基线）
 *   R3 maxChangedFilesWithoutPlan / maxTopLevelDirsWithoutPlan / maxFileSizeBytes 放大
 *   R4 fallbackRuleLevel 总阀放水（非 strictCore 变更下显式配置级别的规则实际按它执行）
 * 设计见 docs/superpowers/specs/2026-06-06-config-governance-design.md §4 组件 3。
 *
 * @aiep config-governance-tier2-plan#feature/relaxation-rule
 */

const { warning } = require('../RuleRunner.js');

const LEVEL_RANK = { failure: 3, warning: 2, info: 1, pass: 0 };
const VALID_LEVEL_VALUES = new Set(Object.keys(LEVEL_RANK));
const RAISABLE_THRESHOLD_KEYS = ['maxChangedFilesWithoutPlan', 'maxFileSizeBytes', 'maxTopLevelDirsWithoutPlan'];
const SHRINKABLE_WHITELIST_KEYS = ['allowedRootDirs', 'allowedRootFiles'];

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.getPrototypeOf(value) === Object.prototype;
}

let cachedBaseline = null;

/** 引擎基线（不含 user 层）；模块与 pkg assets 运行时均可得。 */
function getRelaxationBaseline() {
  if (cachedBaseline) return cachedBaseline;
  const { mergeAuditConfig } = require('../AuditConfig.js');
  const { ENGINE_DEFAULT_CONFIG } = require('../AuditContext.js');
  const auditDefaults = require('../../AuditDefaults.config.js');
  const hostDefaults = require('../../bootstrap/AiAudit.host.defaults.js');
  cachedBaseline = mergeAuditConfig({}, ENGINE_DEFAULT_CONFIG, auditDefaults, hostDefaults);
  return cachedBaseline;
}

/**
 * Tier2：宿主 raw config 相对基线的放宽 → warning 结果数组（可为空）。
 * @param {object} rawConfig 未合并宿主 raw config（调用方保证非空对象）
 * @param {string} auditSource
 * @returns {import('../RuleRunner.js').Result[]}
 */
function collectRelaxationResults(rawConfig, auditSource) {
  if (!isPlainObject(rawConfig)) return [];
  const baseline = getRelaxationBaseline();
  const results = [];
  const tags = ['audit', 'config-governance'];

  // R1: ruleLevels 降级 / 静默化 / 非法值
  if (isPlainObject(rawConfig.ruleLevels)) {
    const baselineLevels = isPlainObject(baseline.ruleLevels) ? baseline.ruleLevels : {};
    for (const [ruleId, rawValue] of Object.entries(rawConfig.ruleLevels)) {
      const level = String(rawValue);
      if (!VALID_LEVEL_VALUES.has(level)) {
        results.push(warning({
          id: 'config-governance.invalid-rule-level',
          message: `ruleLevels「${ruleId}」的级别值「${level}」不合法（failure|warning|info），引擎会静默忽略该条目。`,
          source: auditSource,
          suggestion: '修正级别值拼写，否则该级别配置不生效。',
          tags,
        }));
        continue;
      }
      if (level === 'pass') {
        results.push(warning({
          id: 'config-governance.silenced-rule-level',
          message: `ruleLevels「${ruleId}」被设为 pass，相当于静默该规则的结果。`,
          source: auditSource,
          suggestion: '如确需放行请改用窄范围 ruleAllowlist 并写明 reason/expires；否则恢复 failure/warning/info。',
          tags,
        }));
        continue;
      }
      const baseLevel = baselineLevels[ruleId];
      if (typeof baseLevel === 'string' && LEVEL_RANK[baseLevel] !== undefined && LEVEL_RANK[level] < LEVEL_RANK[baseLevel]) {
        results.push(warning({
          id: 'config-governance.relaxed-rule-level',
          message: `ruleLevels「${ruleId}」从基线 ${baseLevel} 降级为 ${level}。`,
          source: auditSource,
          suggestion: '确认降级有团队共识；不可降级规则清单见 immutableRuleLevels 约定。',
          tags,
        }));
      }
    }
  }

  // R2: 根结构白名单缩小（覆盖语义；显式赋值且缺失基线元素即视为缩小）
  for (const key of SHRINKABLE_WHITELIST_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(rawConfig, key)) continue;
    const userList = Array.isArray(rawConfig[key]) ? rawConfig[key].map(String) : [];
    const baseList = Array.isArray(baseline[key]) ? baseline[key].map(String) : [];
    const missing = baseList.filter((item) => !userList.includes(item));
    if (missing.length > 0) {
      const emptyNote = userList.length === 0 ? '（空数组会清空基线白名单）' : '';
      results.push(warning({
        id: 'config-governance.relaxed-root-whitelist',
        message: `「${key}」为覆盖语义，当前显式赋值缺失基线条目：${missing.join(', ')}${emptyNote}。`,
        source: auditSource,
        suggestion: '基于基线整体重写（基线条目 + 项目新增），避免静默收窄根结构白名单引发 root-structure 误报。',
        tags,
      }));
    }
  }

  // R3: 阈值放大（基线 Infinity 不参与比较）
  for (const key of RAISABLE_THRESHOLD_KEYS) {
    const userValue = rawConfig[key];
    const baseValue = baseline[key];
    if (typeof userValue === 'number' && typeof baseValue === 'number'
      && Number.isFinite(baseValue) && userValue > baseValue) {
      results.push(warning({
        id: 'config-governance.relaxed-threshold',
        message: `「${key}」从基线 ${baseValue} 放大为 ${userValue}，弱化对应规则约束。`,
        source: auditSource,
        suggestion: '确认放大有依据；大型重构建议改为提交方案文档而非放大阈值。',
        tags,
      }));
    }
  }

  // R4: fallbackRuleLevel 总阀放水
  if (typeof rawConfig.fallbackRuleLevel === 'string') {
    const level = rawConfig.fallbackRuleLevel;
    const baseLevel = typeof baseline.fallbackRuleLevel === 'string' ? baseline.fallbackRuleLevel : 'warning';
    if (LEVEL_RANK[level] !== undefined && LEVEL_RANK[baseLevel] !== undefined
      && LEVEL_RANK[level] < LEVEL_RANK[baseLevel]) {
      results.push(warning({
        id: 'config-governance.relaxed-fallback-level',
        message: `fallbackRuleLevel 从基线 ${baseLevel} 放水为 ${level}：非 strictCore 变更下所有显式配置级别的规则实际按此级别执行。`,
        source: auditSource,
        suggestion: '恢复基线 warning 或更严；按规则粒度调整请用 ruleLevels。',
        tags,
      }));
    }
  }

  return results;
}

// 接线供给点：checkConfigGovernance（ConfigGovernanceRules.js）消费本导出并入单一 ruleId。
// @aiep config-governance-tier2-plan#feature/governance-wiring
module.exports = {
  collectRelaxationResults,
};
