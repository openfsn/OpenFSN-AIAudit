// @aiep dangerous-shell-raw-snapshot-approval-plan#feature/integration
const AUDIT = 'packages/aiaudit/Audit/';
const TESTS = 'Tests/AuditIntegration/';
const common = [
  `${AUDIT}Acceptance/P149P150Profiles.js`,
  `${AUDIT}CiCommand.js`,
  `${AUDIT}ProtectedGitChanges.js`,
  `${AUDIT}StagedGitScope.js`,
  `${TESTS}Helpers/DocToolingRepo.mjs`,
];

module.exports = (recoveryProfile) => ({
  'plan.0149.document-recovery': recoveryProfile(
    '0149-unmanaged-document-onboarding-and-guide-metadata-plan.md',
    ['CheckDocWriteProofGate.mjs', 'CheckDocUpdateMetadata.mjs'],
    [
      ...common,
      ...['Rules/DocWriteProofRules', 'DocUpdateMetadata', 'DocEditingCliText',
        'DocAnswerValidation', 'DocUpdateSingleRendering', 'DocLogicalRendering',
        'DocUpdateCommand', 'DocUpdateApplyCommit', 'DocRefreshProofCommand',
        'DocOperationProof', 'DocOperationBinding', 'DocSessionStore',
        'DocPortableSessionBinding', 'Template/TemplateFieldSchema']
        .map((name) => `${AUDIT}${name}.js`),
      `${TESTS}CheckDocGuideMetadata.mjs`,
      `${TESTS}DocUpdateTrustedTemplateRepairCases.mjs`,
      `${TESTS}DocUpdateCapacityRepairCases.mjs`,
      `${TESTS}CheckDocProgressMetadata.mjs`,
      `${TESTS}DocIndexTitleRepairCases.mjs`,
      `${TESTS}Fixtures/DocumentGate/GuideWithRuleItems.md`,
      `${TESTS}Fixtures/DocumentGate/UniversalDocValid.md`,
      `${TESTS}Fixtures/DocumentGate/ProgressV1Valid.md`,
      `${TESTS}Fixtures/ManagedDocs/CryptoPlan.md`,
      'packages/aiaudit/bootstrap/docs/root/progress/0000-index-progress.md',
      'packages/aiaudit/Templates/System/GuideV1.tpl.json',
      'packages/aiaudit/Templates/System/UniversalV1.tpl.json',
      'packages/aiaudit/Templates/System/PlanV1.tpl.json',
    ],
    '验证真实旧字节与凭证选择、Guide/Universal显式版本时间、Plan显式状态及身份和全文拒绝边界。',
  ),
  'plan.0150.raw-shell-approval': recoveryProfile(
    '0150-dangerous-shell-raw-snapshot-approval-plan.md',
    ['CheckDangerousShellRawApproval.mjs', 'CheckScopedDynamicCodeException.mjs', 'SecurityAttacks.mjs'],
    [
      ...common,
      ...['RuleAllowlistPolicy', 'Rules/ConfigurableRules', 'AuditContext',
        'SecurityRawSnapshot', 'FileUtils', 'Rules/ChildProcessCallSafety', 'ConfigGovernance',
        'Rules/ConfigGovernanceRules']
        .map((name) => `${AUDIT}${name}.js`),
      'packages/aiaudit/AuditDefaults.config.js',
      'packages/aiaudit/docs/audit/guide/0003-scoped-dynamic-code-exception-guide.md',
      'packages/aiaudit/docs/audit/guide/0004-dangerous-shell-raw-approval-guide.md',
      'packages/aiaudit/docs/audit/standard/0001-auditscript-docs-index.md',
    ],
    '验证默认危险shell精确原始字节批准、单一命中来源、并发漂移拒绝、其他安全类别与原动态例外。',
  ),
});
