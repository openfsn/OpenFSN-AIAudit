// @aiep random-security-classification-plan#feature/regression
module.exports = (recoveryProfile) => ({
  'plan.0136.random-security': recoveryProfile('0136-random-security-classification-plan.md', [
    'CheckRandomnessSecurity.mjs',
  ], [
    'packages/aiaudit/Audit/Rules/ConfigurableRules.js',
    'packages/aiaudit/Audit/Rules/RandomnessSecurity.js',
    'packages/aiaudit/Audit/Rules/JavaScriptSourceMask.js',
    'packages/aiaudit/Audit/Rules/ChildProcessCallSafety.js',
    'packages/aiaudit/Audit/Acceptance/EngineRandomnessPlanProfile.js',
    'packages/aiaudit/Audit/CiCommand.js',
    'Tests/AuditIntegration/Helpers/DocToolingRepo.mjs',
    'packages/aiaudit/package.json', 'package.json', 'package-lock.json',
    'packages/aiaudit/README.md',
    'packages/aiaudit/docs/audit/standard/0001-auditscript-docs-index.md',
  ], '验证随机源用途分级、有限敏感命名、真实 Git 上下文及原有安全规则和例外。'),
});
