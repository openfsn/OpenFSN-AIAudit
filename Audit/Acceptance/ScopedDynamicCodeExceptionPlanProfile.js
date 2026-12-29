// @aiep scoped-dynamic-code-exception-plan#feature/focused-registration
module.exports = (recoveryProfile) => ({
  'plan.0138.scoped-dynamic-exception': recoveryProfile('0138-scoped-dynamic-code-exception-plan.md', [
    'CheckScopedDynamicCodeException.mjs', 'CheckRandomnessSecurity.mjs',
  ], [
    'packages/aiaudit/Audit/RuleAllowlistPolicy.js',
    'packages/aiaudit/Audit/Rules/ProjectPolicyRules.js',
    'packages/aiaudit/Audit/Rules/ConfigurableRules.js',
    'packages/aiaudit/Audit/Rules/DocAnchorRules.js',
    'packages/aiaudit/Audit/ConfigGovernance.js',
    'packages/aiaudit/Audit/Rules/ConfigGovernanceRules.js',
    'packages/aiaudit/Audit/HostConfigScaffold.js',
    'packages/aiaudit/Audit/Acceptance/ScopedDynamicCodeExceptionPlanProfile.js',
    'packages/aiaudit/Audit/CiCommand.js',
    'packages/aiaudit/docs/audit/guide/0003-scoped-dynamic-code-exception-guide.md',
    'packages/aiaudit/docs/audit/standard/0001-auditscript-docs-index.md',
    'Tests/AuditIntegration/Fixtures/SecurityCritical/DynamicCode.js',
    'Tests/AuditIntegration/Fixtures/SecurityCritical/NewSecret.js',
    'Tests/AuditIntegration/Fixtures/SecurityCritical/OtherPatterns.js',
    'Tests/AuditIntegration/Helpers/DocToolingRepo.mjs',
  ], '验证精确动态执行例外、配置 fail-closed、其他安全检测、旧合同及真实 CLI 解释。'),
});
