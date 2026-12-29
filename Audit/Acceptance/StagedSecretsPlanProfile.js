// @aiep staged-secrets-large-diff-plan#feature/large-diff
module.exports = {
  command: 'node',
  args: ['Tests/AuditIntegration/CheckSecurityStagedSecretsCommand.mjs'],
  scope: 'changed-set',
  scopeFiles: [
    'packages/aiaudit/docs/audit/plan/0141-staged-secrets-large-diff-plan.md',
    'packages/aiaudit/Audit/Security/StagedSecretsCommand.js',
    'packages/aiaudit/AIAudit.js', 'Tests/AuditIntegration/CheckSecurityStagedSecretsCommand.mjs',
    'packages/aiaudit/AiAudit.config.js', 'packages/aiaudit/package.json',
    'packages/aiaudit/Audit/Acceptance/StagedSecretsPlanProfile.js',
    'packages/aiaudit/Audit/Template/TemplateAllowlist.json', 'package-lock.json',
  ],
  timeoutMs: 900000,
  reason: '验证大暂存差异完整扫描与错误诊断脱敏。',
};
