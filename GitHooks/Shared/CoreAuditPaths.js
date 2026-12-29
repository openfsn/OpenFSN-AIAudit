/**
 * 治理用：判断是否触及 AIAudit 敏感核心实现路径（与 PR/commit [CORE_CHANGE] 门禁一致）。
 * 机器契约 `*.tpl.json` 位于 `packages/aiaudit/Templates/**`，不属本判定范围（由 [TEMPLATE_CHANGE] 约束）。
 * @aiep m1-workspace-skeleton-plan#feature/migrate-apply-hooks
 */

const { normalizePath } = require('../../Audit/Template/TemplateContractPaths.js');

/**
 * @param {string} p git 路径
 * @returns {boolean}
 */
function touchesSensitiveCoreAuditPath(p) {
  const n = normalizePath(p);
  if (n.startsWith('packages/aiaudit/Audit/DocumentGate/')) return true;
  if (n.startsWith('packages/aiaudit/Audit/TrustLoop/')) return true;
  if (n.startsWith('packages/aiaudit/Audit/RuleRunner')) return true;
  if (n.startsWith('packages/aiaudit/Audit/Template/')) return true;
  return false;
}

module.exports = {
  touchesSensitiveCoreAuditPath,
};
