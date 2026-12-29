/**
 * OFSL-FILE: packages/aiaudit/Audit/Rules/ConfigGovernanceRules.js
 * MODULE: repo-tooling
 * IDL: N/A
 * LAYER: audit-rules
 * OFSL-LEGAL-ANCHOR:
 *
 * 配置治理规则（Tier1 + 锁定键出声 + Tier2 放宽检测）：未知配置键路径检测 + documentGate 锁定键赋值警告。
 *
 * 消费 context.rawUserConfig（未合并宿主 raw config，由 AIAudit.js#runAudit 经 createAuditContext
 * 注入）；任一键路径 ∉ ConfigGovernance 真源（顶层清单 + 嵌套派生 ⊕ NESTED_KNOWN_EXTRA）→
 * failure（规则名 config-governance → scope project → 退出码 1）；documentGate 锁定键赋值 →
 * warning。dev 仓 / 外部 --config 跳过。Tier2 放宽检测见
 * ConfigRelaxationRules.collectRelaxationResults（基线对比，warning 不阻断）。设计见
 * docs/superpowers/specs/2026-06-06-config-governance-design.md。
 *
 * @aiep config-governance-tier1-plan#feature/unknown-field-rule
 */

const { failure, warning } = require('../RuleRunner.js');
const { findUnknownConfigKeyPaths, findLockedDocumentGateOverrides, findInvalidRuleAllowlistEntries } = require('../ConfigGovernance.js');
const { collectRelaxationResults } = require('./ConfigRelaxationRules.js');

/**
 * Tier1：未知键路径 → failure（每路径一条）；锁定键赋值 → warning（每路径一条）。
 * @param {import('../AuditContext.js').AuditContext} context
 * @returns {import('../RuleRunner.js').Result[]|null}
 */
function checkConfigGovernance(context) {
  const meta = context.configMeta || {};
  // dev 仓（引擎自身项目配置，字段最全）与外部 --config（非宿主托管）不约束。
  if (meta.devRepo === true || meta.externalCliConfig === true) return null;

  const raw = context.rawUserConfig;
  if (!raw || typeof raw !== 'object') return null;

  const auditSource = (context.config.sources && context.config.sources.audit) || '';
  const results = [];

  for (const keyPath of findUnknownConfigKeyPaths(raw)) {
    results.push(failure({
      id: 'config-governance.unknown-field',
      message: `未知配置字段「${keyPath}」（疑似拼写错误，或该字段由引擎托管、不支持宿主配置）。`,
      source: auditSource,
      suggestion: '移除该字段，或核对 .openfsn/aiaudit/AiAudit.config.js 注释说明确认字段名（每个可配置字段均有注释示例）。',
      tags: ['audit', 'config-governance'],
    }));
  }

  for (const item of findInvalidRuleAllowlistEntries(raw, context.root)) {
    const location = item.index === null ? 'ruleAllowlist' : `ruleAllowlist[${item.index}]`;
    results.push(failure({
      id: 'config-governance.invalid-rule-allowlist',
      message: `配置条目「${location}」无效（${item.reason}），不会授予例外。`,
      source: auditSource,
      suggestion: '核对例外字段、类型、精确路径及有效期限。',
      tags: ['audit', 'config-governance'],
    }));
  }

  for (const keyPath of findLockedDocumentGateOverrides(raw)) {
    results.push(warning({
      id: 'config-governance.locked-field-overridden',
      message: `配置字段「${keyPath}」由引擎锁定，宿主赋值不会生效（运行时被锁定值覆盖）。`,
      source: auditSource,
      suggestion: '移除该字段；引擎在运行时会自动应用锁定值，宿主配置对此字段无效。',
      tags: ['audit', 'config-governance'],
    }));
  }

  // Tier2：放宽检测（warning，不阻断）。
  results.push(...collectRelaxationResults(raw, auditSource));

  if (results.length === 0) return null;
  return results;
}

module.exports = {
  checkConfigGovernance,
};
