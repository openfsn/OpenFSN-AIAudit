// @aiep acceptance-evidence-loss-recovery-plan#feature/recovery
module.exports = {
  command: 'node',
  args: ['Tests/AuditIntegration/CheckAcceptanceEvidenceLossRecovery.mjs'],
  scope: 'changed-set',
  scopeFiles: [
    'packages/aiaudit/docs/audit/plan/0142-acceptance-evidence-loss-recovery-plan.md',
    'Tests/AuditIntegration/CheckAcceptanceEvidenceLossRecovery.mjs',
    'packages/aiaudit/Audit/Acceptance/EvidenceLossRecoveryPlanProfile.js',
  ],
  timeoutMs: 1800000,
  reason: '验证历史验收原件缺失处置、正式重验和新凭证收口。',
};
