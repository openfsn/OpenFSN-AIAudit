#!/usr/bin/env node

// @aiep doc-local-tooling-and-ci-output-plan#feature/ci-quiet-output
// @aiep doc-local-tooling-and-ci-output-plan#feature/doc-list-low-noise
// @aiep doc-local-tooling-and-ci-output-plan#feature/token-budget-acceptance
// @aiep doc-local-tooling-and-ci-output-plan#feature/tooling-quality-acceptance
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { isDeepStrictEqual } = require('node:util');
const { createCiRunState, stepSpec } = require('./CiRunState.js');
const {
  prepareStepTracking,
  finalizeStepDependencies,
  createQueueExecutionWindow,
  summarizeInvalidatedReasons,
  normalizeOnlyStepsOption,
} = require('./CiStepDependencyCompatibility.js');
const { selectAcceptanceMatrices } = require('./CiAcceptanceMatrices.js');

const MAX_BUFFER = 256 * 1024 * 1024;
const DEFAULT_TAIL_LINES = 20;
const DEFAULT_CI_JOBS = 4;
const CI_CANDIDATE_EXE_ENV = 'AIAUDIT_CI_PKG_BIN_CANDIDATE';
const CI_TEMP_ROOT_ENV = 'AIAUDIT_CI_TEMP_ROOT';

const PARALLEL_GROUP_ENTRIES = {
  'bootstrap-fixture': ['CheckHostBootstrap', 'CheckSkillDescriptions', 'CheckConfigUpgradeAdvisory', 'CheckProjectPromptBootstrap'],
  'cli-readonly-fixture': [
    'CheckCliUsability', 'CheckCliHelpSurface', 'CheckSecurityStagedSecretsCommand', 'CheckSystemIntegrityDoctor',
    'CheckSkillDoctorDiagnostics', 'CheckHierarchyCommand', 'CheckHierarchyCatalogPayload', 'CheckHierarchyPerformanceBudget',
  ],
  'cli-governance-fixture': ['CheckCliProductization', 'CheckPureGovernanceCommitGate', 'CheckAuditAllFlag', 'CheckOnlyEmptyFails'],
  'integration-scenarios': [
    'RunScenarios-document-gate', 'RunScenarios-cochange', 'RunScenarios-document-naming',
    'RunScenarios-document-meta', 'RunScenarios-source-file-naming', 'RunScenarios-misc',
  ],
  'doc-tooling': [
    'CheckManagedDocumentRegistry', 'CheckDocListLowNoise', 'CheckDocShowSectionPaging', 'CheckDocSearchCommand',
    'CheckDocDiagnoseCommand', 'CheckDocToolingTokenBudget', 'CheckDocToolingQuality', 'CheckDocReadArchive',
    'CheckDocAgentCompactBudget',
  ],
  'doc-command-fixture': [
    'CheckEngineSnapshotStability', 'CheckDocCommandParsing', 'CheckDocCommandProfile', 'CheckDocCommandPlan',
    'CheckDocCloseoutCommand', 'CheckDocCloseoutIncremental', 'CheckDocCloseoutTestedRename', 'CheckDocCloseoutRenameCaseReplacement',
    'CheckStagedCaseReplacement', 'CheckDocCloseoutFreshnessReplaceStale', 'CheckDocCloseoutTrustedProofCore',
    'CheckDocCloseoutTrustedProofReceipt', 'CheckDocCloseoutTrustedProofLock', 'CheckDocCloseEvidence', 'CheckDocCloseGateHook',
    'CheckDocWorkflowDefaults', 'CheckDocWorkflowUpgrade', 'CheckDocCreateGuidance', 'CheckDocCreateFastSummary',
    'CheckDocCreateAllTemplatesCommand', 'CheckDocOpProofPruning', 'CheckDocUpdateBodyActions', 'CheckDocUpdateStructuredActions',
    'CheckDocUpdateAcceptanceActions', 'CheckDocLogicalUpdate', 'CheckDocLogicalCreate', 'CheckDocLogicalInputBudget',
    'CheckDocLogicalTransaction', 'CheckDocLogicalRecovery', 'CheckDocLogicalConcurrency', 'CheckDocLogicalProofCompatibility',
    'CheckDocLogicalProofTampering', 'CheckDocSplitSectionCommand', 'CheckDocUpdateGuidancePreserved', 'CheckDocUpdateProjectPrompt',
    'CheckDocBatchAnswersResume', 'CheckDocSessionProtocol', 'CheckDocManagedBoundary', 'CheckDocTransactionRecovery',
    'CheckDocSessionAtomicCas', 'CheckDocTransactionRollbackSafety', 'CheckDocTransactionJournalSafety',
    'CheckDocGenericTemplateTypeBinding', 'CheckDocSplitSearchHelpContract', 'CheckAcceptanceProofRunner',
    'CheckAcceptanceDocDiagnoseValidity', 'CheckAcceptanceProofCli', 'CheckAcceptanceReacceptanceBatch',
    'CheckAcceptanceMultiPlanReacceptance-ci-core', 'CheckAcceptanceMultiPlanReacceptance-compatibility-only',
    'CheckAcceptanceMultiPlanReacceptance-cross-plan-only', 'CheckAcceptanceMultiPlanReacceptance-mixed-audit-only',
    'CheckAcceptanceCodeDoneReacceptance', 'CheckAcceptanceConfigDoneReacceptance', 'CheckAcceptanceConfigDoneRejections',
    'CheckAcceptanceCodeDonePeerIsolation', 'CheckAcceptanceFailureDiagnostics', 'CheckAcceptanceProofFreshness',
  ],
  'host-governance-fixture': [
    'CheckUnifiedEventSchema', 'CheckUnifiedEventStore', 'CheckCommandTelemetry', 'CheckDiagnosticsTokenOutput',
    'CheckDiagnosticsQuery', 'CheckDiagnosticsStats', 'CheckEventLogSafety', 'CheckLegacyEventLogRemoval',
    'CheckSourceCodeSizeGovernance', 'CheckConfigGovernanceTruthSource', 'CheckConfigGovernanceHostMode',
    'CheckManagedPackages', 'CheckConfigExplainSources',
  ],
  'report-fixture': [
    'CheckReportOutputEfficiency', 'CheckDocPreviewOutputEfficiency', 'CheckRefreshProofRetention', 'CheckDocCloseDocOpProofDiagnostic',
    'CheckCliReportSemantics', 'CheckAdvisoryContextOutput', 'CheckStrictPreset', 'CheckHooksPathTakeover',
  ],
  'final-package-fixture': [
    'CheckDocumentNamingRenameSeq', 'CheckTemplateMissingHint', 'CheckHostCustomTemplateLoading',
    'CheckEncodingValidity', 'CheckDocAnchorCrossPlan', 'CheckDoneEvidenceGate', 'verify:pkg-bin',
  ],
};
const PARALLEL_STEP_GROUPS = new Map(
  Object.entries(PARALLEL_GROUP_ENTRIES).flatMap(([group, ids]) => ids.map((id) => [id, group])),
);

const t = (file) => `node Tests/AuditIntegration/${file}`;
const CI_COMMAND_LINES = [
  'npm run test:immutable-rules',
  t('CheckAuditRulesNoProcessExit.mjs'),
  t('AcceptanceRunnerSafeArgs.mjs'),
  t('CheckEnforcementBaselineDoc.mjs'),
  t('CheckCiQuietOutput.mjs'),
  t('CheckIntegrityCanonicalHashing.mjs'),
  t('CheckAuditRootResolver.mjs'),
  t('CheckGitErrorAndPathContracts.mjs'),
  t('CheckHostBootstrap.mjs'),
  t('CheckSkillDescriptions.mjs'),
  t('CheckConfigUpgradeAdvisory.mjs'),
  t('CheckProjectPromptBootstrap.mjs'),
  'npm run test:template-diff -- --all',
  'npm run test:template-contract',
  t('CheckTemplateSemanticDiffPromote.mjs'),
  t('CheckSystemTemplatesCommonIsolation.mjs'),
  t('CheckTemplateContractSpecSnippet.mjs'),
  t('CheckTemplateContractArchitectureSnippet.mjs'),
  t('CheckDocumentTemplateQuality.mjs'),
  t('CheckPlanAcceptanceDescending.mjs'),
  t('CheckPlanReadinessAndStateIndexes.mjs'),
  t('CheckDocCloseoutBatchProof.mjs'),
  t('CheckParentLeadBudget.mjs'),
  t('CheckDiagnosticFixHints.mjs'),
  t('CheckAuditQuietOutput.mjs'),
  t('RunScenarios.mjs --group document-gate --jobs 2'),
  t('RunScenarios.mjs --group cochange --jobs 2'),
  t('RunScenarios.mjs --group document-naming --jobs 2'),
  t('RunScenarios.mjs --group document-meta --jobs 2'),
  t('RunScenarios.mjs --group source-file-naming --jobs 2'),
  t('RunScenarios.mjs --group misc --jobs 2'),
  'npm run test:security-attacks',
  t('CheckRandomnessSecurity.mjs'),
  t('CheckScopedDynamicCodeException.mjs'),
  t('CheckDangerousShellRawApproval.mjs'),
  'npm run test:trust-loop',
  t('CheckCliVerifyCommand.mjs'),
  t('CheckPreCommitChangedSetAudit.mjs'),
  'npm run audit',
  'npm run check:p4-git-imports',
  'npm run verify:trust-loop:latest',
  t('CheckCliUsability.mjs'),
  t('CheckCliHelpSurface.mjs'),
  t('CheckSecurityStagedSecretsCommand.mjs'),
  t('CheckSystemIntegrityDoctor.mjs'),
  t('CheckSkillDoctorDiagnostics.mjs'),
  t('CheckHierarchyCommand.mjs'),
  t('CheckHierarchyCatalogPayload.mjs'),
  t('CheckHierarchyPerformanceBudget.mjs'),
  t('CheckCliProductization.mjs'),
  t('CheckPureGovernanceCommitGate.mjs'),
  t('CheckProtectedRuntimeStatDrift.mjs'),
  t('CheckAuditAllFlag.mjs'),
  t('CheckOnlyEmptyFails.mjs'),
  t('CheckNewManagedDocRequired.mjs'),
  t('CheckDocCommandParsing.mjs'),
  t('CheckDocCommandProfile.mjs'),
  t('CheckDocCommandPlan.mjs'),
  t('CheckDocCloseoutCommand.mjs'),
  t('CheckDocCloseoutIncremental.mjs'),
  t('CheckDocCloseoutTestedRename.mjs'),
  t('CheckDocCloseoutRenameCaseReplacement.mjs'),
  t('CheckStagedCaseReplacement.mjs'),
  t('CheckDocCloseoutFreshnessReplaceStale.mjs'),
  t('CheckDocCloseoutTrustedProofCore.mjs'),
  t('CheckDocCloseoutTrustedProofReceipt.mjs'),
  t('CheckDocCloseoutTrustedProofLock.mjs'),
  t('CheckDocCloseEvidence.mjs'),
  t('CheckDocCloseGateHook.mjs'),
  t('CheckDocWorkflowDefaults.mjs'),
  t('CheckDocWorkflowUpgrade.mjs'),
  t('CheckEngineSnapshotStability.mjs'),
  t('CheckDocCreateGuidance.mjs'),
  t('CheckDocCreateFastSummary.mjs'),
  t('CheckDocCreateAllTemplatesCommand.mjs'),
  t('CheckDocOpProofPruning.mjs'),
  t('CheckDocUpdateBodyActions.mjs'),
  t('CheckDocUpdateStructuredActions.mjs'),
  t('CheckDocUpdateAcceptanceActions.mjs'),
  t('CheckDocSplitSectionCommand.mjs'),
  t('CheckDocUpdateGuidancePreserved.mjs'),
  t('CheckDocUpdateProjectPrompt.mjs'),
  t('CheckDocBatchAnswersResume.mjs'),
  t('CheckDocSessionProtocol.mjs'),
  t('CheckDocManagedBoundary.mjs'),
  t('CheckDocTransactionRecovery.mjs'),
  t('CheckDocSessionAtomicCas.mjs'),
  t('CheckDocTransactionRollbackSafety.mjs'),
  t('CheckDocTransactionJournalSafety.mjs'),
  t('CheckDocGenericTemplateTypeBinding.mjs'),
  t('CheckDocSplitSearchHelpContract.mjs'),
  t('CheckAcceptanceProofRunner.mjs'),
  t('CheckAcceptanceDocDiagnoseValidity.mjs'),
  t('CheckAcceptanceProofCli.mjs'),
  t('CheckAcceptanceReacceptanceBatch.mjs'),
  t('CheckAcceptanceMultiPlanReacceptance.mjs --ci-core'),
  t('CheckAcceptanceMultiPlanReacceptance.mjs --compatibility-only'),
  t('CheckAcceptanceMultiPlanReacceptance.mjs --cross-plan-only'),
  t('CheckAcceptanceMultiPlanReacceptance.mjs --mixed-audit-only'),
  t('CheckAcceptanceCodeDoneReacceptance.mjs'),
  t('CheckAcceptanceConfigDoneReacceptance.mjs'),
  t('CheckAcceptanceConfigDoneRejections.mjs'),
  t('CheckAcceptanceCodeDonePeerIsolation.mjs'),
  t('CheckAcceptanceFailureDiagnostics.mjs'),
  t('CheckAcceptanceProofFreshness.mjs'),
  t('CheckAcceptanceRetirementReceipt.mjs'),
  t('CheckAcceptanceRetirement.mjs'),
  t('CheckAcceptanceEvidenceLossRecovery.mjs'),
  t('CheckDocUpdateLongH2LineCli.mjs'),
  t('CheckManagedUpdateReceiptLifecycle.mjs'),
  t('CheckManagedUpdateLifecycleDrift.mjs'),
  t('CheckManagedUpdateLifecycleBatch.mjs'),
  t('CheckManagedUpdateLifecycleUpdate.mjs'),
  t('CheckManagedUpdateLifecycleLegacy.mjs'),
  t('CheckManagedUpdateLifecycleHistory.mjs'),
  t('CheckPlanReceiptValidationReuse.mjs'),
  t('CheckReportV1OptionalAppendix.mjs'),
  t('CheckDocIndexRepairCommand.mjs'),
  t('CheckDocLegacyStateMigrationCli.mjs'),
  t('CheckStateRecoveryNaming.mjs'),
  t('CheckDocRecoveryIdentityRebind.mjs'),
  t('CheckDocRecoveryIdentityTampering.mjs'),
  t('CheckDocMigrationOrigin.mjs'),
  t('CheckDocAdoptHistoryCommand.mjs'),
  t('CheckNodeTestEvidenceConcurrency.mjs'),
  t('CheckCloseoutReceiptApiSurface.mjs'),
  t('CheckUnifiedEventSchema.mjs'),
  t('CheckUnifiedEventStore.mjs'),
  t('CheckCommandTelemetry.mjs'),
  t('CheckCliLightweightTelemetry.mjs'),
  t('CheckDiagnosticsTokenOutput.mjs'),
  t('CheckDiagnosticsQuery.mjs'),
  t('CheckDiagnosticsStats.mjs'),
  t('CheckEventLogSafety.mjs'),
  t('CheckLegacyEventLogRemoval.mjs'),
  t('CheckManagedDocumentRegistry.mjs'),
  t('CheckDocListLowNoise.mjs'),
  t('CheckDocShowSectionPaging.mjs'),
  t('CheckDocSearchCommand.mjs'),
  t('CheckDocDiagnoseCommand.mjs'),
  t('CheckDocToolingTokenBudget.mjs'),
  t('CheckDocToolingQuality.mjs'),
  t('CheckDocReadArchive.mjs'),
  t('CheckDocAgentCompactBudget.mjs'),
  t('CheckDocWriteProofGate.mjs'),
  t('CheckDocWorkflowFeedbackFixes.mjs'),
  t('CheckReportOutputEfficiency.mjs'),
  t('CheckDocPreviewOutputEfficiency.mjs'),
  t('CheckRefreshProofRetention.mjs'),
  t('CheckDocCloseDocOpProofDiagnostic.mjs'),
  t('CheckCliReportSemantics.mjs'),
  t('CheckAdvisoryContextOutput.mjs'),
  t('CheckStrictPreset.mjs'),
  t('CheckHooksPathTakeover.mjs'),
  t('CheckGateCommandDiagnosability.mjs'),
  t('CheckGenesisBootstrap.mjs'),
  t('CheckSourceCodeSizeGovernance.mjs'),
  t('CheckMarkdownRawByteCapacity.mjs'),
  t('CheckConfigGovernanceTruthSource.mjs'),
  t('CheckConfigGovernanceHostMode.mjs'),
  t('CheckManagedPackages.mjs'),
  t('CheckConfigExplainSources.mjs'),
  t('CheckParseShellLine.mjs'),
  t('CheckDocumentTypeTaxonomy.mjs'),
  t('CheckDocumentNamingRenameSeq.mjs'),
  t('CheckTemplateMissingHint.mjs'),
  t('CheckHostCustomTemplateLoading.mjs'),
  t('CheckEncodingValidity.mjs'),
  t('CheckDocAnchorCrossPlan.mjs'),
  t('CheckDoneEvidenceGate.mjs'),
  'npm run verify:pkg-bin',
  t('CheckDocUpdateContentCli.mjs'),
  t('CheckDocStageCloseoutIgnoredDocOp.mjs'),
  t('CheckDocCommandTelemetryNames.mjs'),
  t('CheckDocUpdateMetadata.mjs'),
  t('CheckAcceptanceResultContract.mjs'),
  t('CheckVitestAcceptanceMapping.mjs'),
  t('CheckAcceptanceLargeCloseout.mjs'),
  t('CheckEngineSnapshotIdentity.mjs'),
  t('CheckPlan0109Delivery.mjs'),
  t('CheckDocUpdateOptionalSection.mjs'),
  t('CheckDocWriteProofDiagnostics.mjs'),
  t('CheckDocUpdateSameFileProofChain.mjs'),
  t('CheckNonPlanAcceptanceScope.mjs'),
  t('CheckDocLogicalUpdate.mjs'),
  t('CheckDocDecisionUpdate.mjs'),
  t('CheckDocLogicalCreate.mjs'),
  t('CheckDocLogicalInputBudget.mjs'),
  t('CheckDocLogicalTransaction.mjs'),
  t('CheckDocLogicalRecovery.mjs'),
  t('CheckDocLogicalConcurrency.mjs'),
  t('CheckDocLogicalProofCompatibility.mjs'),
  t('CheckDocLogicalProofTampering.mjs'),
  t('CheckDocSessionPortability.mjs'),
  t('CheckDocSessionBindingAdoption.mjs'),
  t('CheckDocLogicalConvenience.mjs'),
  t('CheckDocTitleBodyContract.mjs'),
  t('CheckCiStepDependencyResume.mjs'),
];

const CI_STEPS = CI_COMMAND_LINES.map((commandText, index) => createCiStep(commandText, index));
const DIRECT_SMOKE_STEP = stepSpec(CI_STEPS.find((step) => step.id === 'verify:pkg-bin'));
const STRICT_DELIVERY_STEP = stepSpec(CI_STEPS.find((step) => step.id === 'CheckPlan0109Delivery'));

function selectMatrixSteps(steps, matrices) {
  return steps.flatMap((step) => {
    if (step.id.startsWith('CheckAcceptanceMultiPlanReacceptance-')) {
      const coreStep = step.id.endsWith('-ci-core');
      return coreStep === matrices.multiPlan ? [] : [step];
    }
    if (step.id.startsWith('CheckManagedUpdateLifecycle')) return matrices.receipt ? [step] : [];
    let arg;
    if (step.id === 'CheckManagedUpdateReceiptLifecycle') {
      if (matrices.receipt) return [];
      arg = '--ci-core';
    }
    if (!arg) return [step];
    const commandText = `${step.commandText} ${arg}`;
    return [{ ...step, id: createStepId(commandText), title: commandText, args: [...step.args, arg], commandText }];
  });
}

function createCiStep(commandText, index) {
  const parts = parseCommandLine(commandText);
  if (parts.length === 0) {
    throw new Error(`CI step ${index + 1} 为空。`);
  }
  const id = createStepId(commandText, index);
  const parallelGroup = PARALLEL_STEP_GROUPS.get(id) || '';
  return {
    id,
    title: commandText,
    command: parts[0],
    args: parts.slice(1),
    commandText,
    parallelGroup,
  };
}

function createStepId(commandText, index) {
  const nodeMatch = /^node\s+Tests\/AuditIntegration\/([^/\s]+)\.mjs(?:\s+(.*))?$/.exec(commandText);
  if (nodeMatch) {
    const baseId = nodeMatch[1];
    const extraArgs = String(nodeMatch[2] || '').trim();
    const groupMatch = /(?:^|\s)--group(?:\s+|=)([^\s]+)/.exec(extraArgs);
    if (groupMatch) return `${baseId}-${groupMatch[1]}`;
    if (!extraArgs) return baseId;
    const suffix = extraArgs
      .replace(/\s+--\s+/g, '-')
      .replace(/\s+/g, '-')
      .replace(/[^A-Za-z0-9_.:-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return suffix ? `${baseId}-${suffix}` : baseId;
  }
  const npmMatch = /^npm\s+run\s+(.+)$/.exec(commandText);
  const raw = npmMatch ? npmMatch[1] : commandText;
  const id = raw
    .replace(/\s+--\s+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9_.:-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return id || `step-${index + 1}`;
}

function parseCommandLine(commandText) {
  const args = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  for (const ch of String(commandText || '')) {
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
    } else if (inDouble) {
      if (ch === '"') inDouble = false;
      else current += ch;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === ' ' || ch === '\t') {
      if (current) {
        args.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) args.push(current);
  return args;
}

async function runCi(options = {}) {
  const mode = normalizeMode(options.mode || 'quiet');
  const subset = Array.isArray(options.steps);
  const hasOnlySteps = options.onlySteps !== undefined;
  const onlyStepsList = hasOnlySteps ? normalizeOnlyStepsOption(options.onlySteps) : [];
  if (options.failedFirst === true && !options.resumeFrom) {
    throw new Error('--failed-first 必须与 --resume-from 同时使用。');
  }
  const cwd = options.cwd || process.cwd();
  const env = options.env || process.env;
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;
  const tailLines = Number.isInteger(options.tailLines) ? options.tailLines : DEFAULT_TAIL_LINES;
  const jobs = normalizeJobs(options.jobs ?? env.AIAUDIT_CI_JOBS ?? DEFAULT_CI_JOBS);
  const candidateRoute = normalizeCandidateRoute(options.candidateExe, options.tempRoot);
  const matrixOptions = {
    base: options.matrixBase ?? env.TEMPLATE_DIFF_BASE,
    hosted: env.GITHUB_ACTIONS === 'true',
    force: Boolean(candidateRoute) || options.heavyMatrices === true,
  };
  const matrices = subset ? null : selectAcceptanceMatrices(cwd, matrixOptions);
  const requestedSteps = subset ? options.steps.map(normalizeStep) : selectMatrixSteps(CI_STEPS, matrices);
  // 严格交付入口已对同一显式候选执行完整冒烟。
  const strictDeliverySelected = candidateRoute && requestedSteps.some((step) =>
    isDeepStrictEqual(stepSpec(step), STRICT_DELIVERY_STEP));
  const keepStep = (step) => !strictDeliverySelected || !isDeepStrictEqual(stepSpec(step), DIRECT_SMOKE_STEP);
  const baseSteps = requestedSteps.filter(keepStep);
  let steps = baseSteps;
  if (hasOnlySteps) {
    const availableIds = new Set(baseSteps.map((step) => step.id));
    const missingIds = onlyStepsList.filter((id) => !availableIds.has(id));
    if (missingIds.length > 0) {
      throw new Error(`未知 CI 步骤 id：${missingIds.join(', ')}`);
    }
    const onlySet = new Set(onlyStepsList);
    steps = baseSteps.filter((step) => onlySet.has(step.id));
  }
  const isSubset = subset || hasOnlySteps;
  const allSteps = subset ? CI_STEPS.filter(keepStep) : baseSteps;
  const logDir = createLogDir(cwd, candidateRoute ? candidateRoute.tempRoot : options.logRoot, options.now);
  const eventStateDir = path.join(logDir, `event-state-${crypto.randomUUID()}`);
  const childEnv = { ...env };
  delete childEnv[CI_CANDIDATE_EXE_ENV];
  delete childEnv[CI_TEMP_ROOT_ENV];
  if (candidateRoute) {
    childEnv[CI_CANDIDATE_EXE_ENV] = candidateRoute.candidateExe;
    childEnv[CI_TEMP_ROOT_ENV] = candidateRoute.tempRoot;
  }
  const stepEnv = {
    ...childEnv,
    AIAUDIT_STATE_DIR: eventStateDir,
    AIAUDIT_EVENT_SOURCE: 'test',
  };
  const state = createCiRunState({ cwd, steps, allSteps, env: childEnv,
    candidateExe: candidateRoute?.candidateExe, logDir, resumeFrom: options.resumeFrom,
    scope: isSubset || !matrices.multiPlan || !matrices.receipt ? 'subset' : 'full' });
  const failedIds = options.failedFirst === true ? state.failedStepIds() : new Set();
  const indexedSteps = steps.map((step, index) => ({ step: normalizeStep(step, index), index }));
  const executionQueue = failedIds.size > 0
    ? [...indexedSteps.filter((item) => failedIds.has(item.step.id)),
      ...indexedSteps.filter((item) => !failedIds.has(item.step.id))]
    : indexedSteps;
  const trackingContext = {
    cwd,
    candidateExe: candidateRoute?.candidateExe || null,
    installedAiaudit: state.identity.runtime.aiaudit,
    identity: state.identity,
  };

  writeLine(stdout, `[ci] mode=${mode} steps=${steps.length} jobs=${jobs} logDir=${logDir}`);
  if (matrices) writeLine(stdout, `[ci] matrices multi-plan=${matrices.multiPlan ? 'full' : 'core'} receipt=${matrices.receipt ? 'full' : 'core'}`);

  if (options.planOnly === true) {
    for (const item of executionQueue) state.reuse(item.step);
    const summary = state.finish(0, { planned: true });
    writeLine(stdout, `[ci] PLAN scope=${summary.scope} reused=${summary.reused.length} invalidated=${summary.invalidated.length} pending=${summary.pending.length} manifest=${summary.manifestPath}`);
    if (summary.invalidated.length > 0) {
      const reasonLine = summarizeInvalidatedReasons(summary.invalidated);
      if (reasonLine) writeLine(stdout, `[ci] PLAN invalidated-reasons: ${reasonLine}`);
    }
    return { ...summary, mode, logDir, failedStep: null, failedSteps: [], stepsRun: 0, eventStateDir };
  }

  let queueCursor = 0;
  let stepsProcessed = 0;
  while (queueCursor < executionQueue.length) {
    const batch = createQueueExecutionWindow(executionQueue, queueCursor, jobs, failedIds);
    if (mode === 'full') {
      for (const item of batch) {
        writeLine(stdout, `[ci:full] START ${item.index + 1}/${steps.length} ${item.step.id}`);
        writeLine(stdout, `[ci:full] command=${item.step.commandText}`);
      }
    }

    const reusable = new Map();
    const pendingBatch = batch.filter((item) => {
      const record = state.reuse(item.step);
      if (!record) return true;
      reusable.set(item.index, { step: item.step, stepIndex: item.index, durationMs: record.durationMs,
        logPath: record.logPath, outcome: { exitCode: 0, signal: '', stdout: '', stderr: '' }, reused: true });
      return false;
    });
    const freshResults = pendingBatch.length
      ? await runExecutionWindow(pendingBatch, jobs, cwd, stepEnv, logDir, state.complete, state.start, trackingContext)
      : [];
    const byIndex = new Map(freshResults.map((result) => [result.stepIndex, result]));
    const results = batch.map((item) => reusable.get(item.index) || byIndex.get(item.index));
    stepsProcessed += batch.length;

    for (const result of results) {
      const { step, stepIndex, outcome, durationMs, logPath } = result;

      if (mode === 'full') {
        writeRaw(stdout, outcome.stdout);
        writeRaw(stderr, outcome.stderr);
      }

      if (outcome.exitCode === 0) {
        if (mode === 'quiet') {
          writeLine(stdout, `[ci] ${result.reused ? 'REUSED' : 'PASS'} ${stepIndex + 1}/${steps.length} ${step.id} ${durationMs}ms log=${logPath}`);
        } else {
          writeLine(stdout, `[ci:full] ${result.reused ? 'REUSED' : 'PASS'} ${stepIndex + 1}/${steps.length} ${step.id} exitCode=0 log=${logPath}`);
        }
      }
    }

    const failedSteps = results
      .filter((result) => result.outcome.exitCode !== 0)
      .map((result) => ({
        ...result.step,
        index: result.stepIndex,
        exitCode: result.outcome.exitCode,
        logPath: result.logPath,
        durationMs: result.durationMs,
        output: mergeOutput(result.outcome),
      }));

    if (failedSteps.length > 0) {
      for (const failedStep of failedSteps) {
        printFailureSummary(stderr, failedStep, steps.length, tailLines);
      }
      return {
        ...state.finish(failedSteps[0].exitCode),
        exitCode: failedSteps[0].exitCode,
        mode,
        logDir,
        failedStep: failedSteps[0],
        failedSteps,
        stepsRun: stepsProcessed,
        eventStateDir,
      };
    }

    queueCursor += batch.length;
  }

  const matrixDrift = matrices && !isDeepStrictEqual(matrices, selectAcceptanceMatrices(cwd, matrixOptions));
  if (matrixDrift) writeLine(stderr, '[ci] 运行期间验收矩阵选择变化，请按当前候选重新验证。');
  const summary = state.finish(matrixDrift ? 1 : 0);
  writeLine(stdout, `[ci] ${summary.exitCode === 0 ? 'PASS' : 'FAIL'} scope=${summary.scope} steps=${steps.length} executed=${summary.executed.length} reused=${summary.reused.length} pending=${summary.pending.length} logDir=${logDir}`);
  return {
    ...summary,
    mode,
    logDir,
    failedStep: null,
    failedSteps: [],
    stepsRun: steps.length,
    eventStateDir,
  };
}

function normalizeCandidateRoute(candidateExe, tempRoot) {
  const hasCandidate = typeof candidateExe === 'string' && candidateExe.length > 0;
  const hasTempRoot = typeof tempRoot === 'string' && tempRoot.length > 0;
  if (!hasCandidate && !hasTempRoot) return null;
  if (!hasCandidate || !hasTempRoot) {
    throw new Error('--pkg-bin-candidate 与 --temp-root 必须同时提供。');
  }
  if (!path.isAbsolute(candidateExe) || !path.isAbsolute(tempRoot)) {
    throw new Error('--pkg-bin-candidate 与 --temp-root 必须使用绝对路径。');
  }
  if (path.extname(candidateExe).toLowerCase() !== '.exe') {
    throw new Error('--pkg-bin-candidate 必须指向 Windows .exe 文件。');
  }
  if (process.platform !== 'win32') {
    throw new Error('Windows 候选 EXE 只能由 Windows CI 执行。');
  }

  const absoluteCandidate = path.resolve(candidateExe);
  let candidateStat;
  try {
    candidateStat = fs.statSync(absoluteCandidate);
  } catch {
    throw new Error(`指定候选 EXE 不存在或不可读：${absoluteCandidate}`);
  }
  if (!candidateStat.isFile()) {
    throw new Error(`指定候选 EXE 不是普通文件：${absoluteCandidate}`);
  }
  const resolvedCandidate = fs.realpathSync.native(absoluteCandidate);

  const absoluteTempRoot = path.resolve(tempRoot);
  fs.mkdirSync(absoluteTempRoot, { recursive: true });
  const resolvedTempRoot = fs.realpathSync.native(absoluteTempRoot);
  if (path.relative(absoluteTempRoot, resolvedTempRoot) !== '') {
    throw new Error(`--temp-root 不得经由链接重定向：${absoluteTempRoot}`);
  }

  return { candidateExe: resolvedCandidate, tempRoot: resolvedTempRoot };
}

function normalizeMode(mode) {
  if (mode === 'full' || mode === 'quiet') return mode;
  throw new Error(`不支持的 CI 输出模式：${mode}`);
}

function normalizeStep(step, index) {
  const commandText = step.commandText || [step.command, ...(step.args || [])].join(' ');
  return {
    id: step.id || createStepId(commandText, index),
    title: step.title || commandText,
    command: step.command,
    args: Array.isArray(step.args) ? step.args : [],
    commandText,
    parallelGroup: step.parallelGroup || '',
  };
}

function normalizeJobs(value) {
  const parsed = Number.parseInt(String(value || '').trim(), 10);
  if (Number.isInteger(parsed) && parsed >= 1) return parsed;
  return DEFAULT_CI_JOBS;
}

function createExecutionWindow(steps, startIndex, jobs) {
  const first = normalizeStep(steps[startIndex], startIndex);
  if (jobs <= 1 || !first.parallelGroup) {
    return [{ step: first, index: startIndex }];
  }
  const window = [{ step: first, index: startIndex }];
  for (let index = startIndex + 1; index < steps.length; index += 1) {
    const step = normalizeStep(steps[index], index);
    if (step.parallelGroup !== first.parallelGroup) break;
    window.push({ step, index });
  }
  return window;
}

async function runExecutionWindow(items, jobs, cwd, env, logDir, onComplete, onStart, trackingContext = null) {
  if (items.length <= 1) {
    const item = items[0];
    return [await runStepWithLog(item.step, item.index, cwd, env, logDir, onComplete, onStart, trackingContext)];
  }
  const concurrency = Math.min(Math.max(1, jobs), items.length);
  const results = new Array(items.length);
  let cursor = 0;
  let persistenceError;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (cursor < items.length && !persistenceError) {
      const localIndex = cursor;
      cursor += 1;
      const item = items[localIndex];
      try {
        results[localIndex] = await runStepWithLog(item.step, item.index, cwd, env, logDir, onComplete, onStart, trackingContext);
      } catch (error) { persistenceError = error; }
    }
  }));
  if (persistenceError) throw persistenceError;
  return results;
}

async function runStepWithLog(step, index, cwd, env, logDir, onComplete, onStart, trackingContext = null) {
  const tracking = trackingContext
    ? prepareStepTracking(logDir, index, step, {
      cwd: trackingContext.cwd,
      env,
      candidateExe: trackingContext.candidateExe,
      installedAiaudit: trackingContext.installedAiaudit,
    })
    : null;
  const effectiveEnv = tracking ? tracking.stepExecEnv : env;
  if (onStart) onStart(step);
  const startedAt = Date.now();
  const outcome = await runStep(step, cwd, effectiveEnv);
  const durationMs = Date.now() - startedAt;
  const dependencies = tracking ? finalizeStepDependencies(tracking, trackingContext.identity, step) : null;
  const logPath = writeStepLog(logDir, index, step, outcome, durationMs);
  const result = { step, stepIndex: index, outcome, durationMs, logPath, ...(dependencies ? { dependencies } : {}) };
  if (onComplete) onComplete(result);
  return result;
}

function runStep(step, cwd, env) {
  const command = step.command === 'node' ? process.execPath : step.command;
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let killedForBuffer = false;
    const child = spawn(command, step.args, {
      cwd,
      env,
      shell: shouldUseShell(step.command),
      windowsHide: true,
    });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.length + stderr.length > MAX_BUFFER && !killedForBuffer) {
        killedForBuffer = true;
        child.kill();
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stdout.length + stderr.length > MAX_BUFFER && !killedForBuffer) {
        killedForBuffer = true;
        child.kill();
      }
    });
    child.on('error', (error) => {
      stderr += `${String(error.message || error)}\n`;
    });
    child.on('close', (status, signal) => {
      if (killedForBuffer) {
        stderr += `CI step output exceeded ${MAX_BUFFER} bytes and was terminated.\n`;
      }
      resolve({
        pid: child.pid || null,
        exitCode: typeof status === 'number' ? status : 1,
        signal: signal || '',
        stdout,
        stderr,
      });
    });
  });
}

function shouldUseShell(command) {
  return process.platform === 'win32' && /^npm(\.cmd)?$/i.test(String(command || ''));
}

function createLogDir(cwd, logRoot, now) {
  const root = logRoot || path.join(cwd, '.openfsn', 'aiaudit', 'temp', 'ci-logs');
  const current = typeof now === 'function' ? now() : new Date();
  const stamp = current.toISOString().replace(/[:.]/g, '-');
  const dir = path.join(root, `${stamp}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeStepLog(logDir, index, step, outcome, durationMs) {
  const filename = `${String(index + 1).padStart(2, '0')}-${sanitizeFilePart(step.id)}.log`;
  const logPath = path.join(logDir, filename);
  const content = [
    `step=${step.id}`,
    `command=${step.commandText}`,
    `exitCode=${outcome.exitCode}`,
    `signal=${outcome.signal || ''}`,
    `durationMs=${durationMs}`,
    '',
    '[stdout]',
    outcome.stdout || '',
    '',
    '[stderr]',
    outcome.stderr || '',
  ].join('\n');
  fs.writeFileSync(logPath, content, 'utf8');
  return logPath;
}

function sanitizeFilePart(value) {
  return String(value || 'step').replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '') || 'step';
}

function printFailureSummary(stream, failedStep, totalSteps, tailLines) {
  writeLine(stream, `[ci] FAIL ${failedStep.index + 1}/${totalSteps} ${failedStep.id} exitCode=${failedStep.exitCode} log=${failedStep.logPath}`);
  writeLine(stream, `[ci] 失败步骤：${failedStep.id}`);
  writeLine(stream, `[ci] exitCode=${failedStep.exitCode}`);
  writeLine(stream, `[ci] log=${failedStep.logPath}`);
  writeLine(stream, 'tail:');
  const tail = getTailLines(failedStep.output, tailLines);
  if (tail.length === 0) {
    writeLine(stream, '(无输出)');
  } else {
    for (const line of tail) writeLine(stream, line);
  }
}

function getTailLines(output, limit) {
  const lines = String(output || '').split(/\r?\n/).filter((line) => line.length > 0);
  return lines.slice(Math.max(0, lines.length - Math.max(1, limit)));
}

function mergeOutput(outcome) {
  return [outcome.stdout, outcome.stderr].filter(Boolean).join('\n');
}

function writeLine(stream, line) {
  stream.write(`${line}\n`);
}

function writeRaw(stream, text) {
  if (!text) return;
  stream.write(text);
  if (!String(text).endsWith('\n')) stream.write('\n');
}

function parseCliArgs(argv) {
  let mode = 'quiet';
  let jobs = undefined;
  let candidateExe = undefined;
  let tempRoot = undefined;
  let resumeFrom;
  let planOnly;
  let matrixBase;
  let heavyMatrices;
  let onlySteps;
  let failedFirst;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--full') {
      mode = 'full';
    } else if (arg === '--quiet') {
      mode = 'quiet';
    } else if (arg === '--jobs') {
      index += 1;
      jobs = normalizeJobs(argv[index]);
    } else if (arg.startsWith('--jobs=')) {
      jobs = normalizeJobs(arg.slice('--jobs='.length));
    } else if (arg === '--pkg-bin-candidate') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) return { error: '--pkg-bin-candidate 需要路径。' };
      candidateExe = value;
      index += 1;
    } else if (arg === '--resume-from') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) return { error: '--resume-from 需要 JSON 路径，可重复提供多个来源。' };
      resumeFrom = resumeFrom === undefined ? value : [...(Array.isArray(resumeFrom) ? resumeFrom : [resumeFrom]), value];
      index += 1;
    } else if (arg === '--only' || arg.startsWith('--only=')) {
      const value = arg.startsWith('--only=') ? arg.slice('--only='.length) : argv[index + 1];
      if (!value || (!arg.startsWith('--only=') && value.startsWith('--'))) return { error: '--only 需要步骤 id（支持逗号分隔或重复传参）。' };
      if (!arg.startsWith('--only=')) index += 1;
      try {
        const parsedIds = normalizeOnlyStepsOption(value);
        onlySteps = onlySteps === undefined ? parsedIds : [...new Set([...onlySteps, ...parsedIds])];
      } catch (error) {
        return { error: error.message };
      }
    } else if (arg === '--failed-first') {
      failedFirst = true;
    } else if (arg === '--plan') {
      planOnly = true;
    } else if (arg === '--matrix-base') {
      matrixBase = argv[++index];
      if (!matrixBase || matrixBase.startsWith('--')) return { error: '--matrix-base 需要基线 commit SHA。' };
    } else if (arg === '--heavy-matrices') {
      heavyMatrices = true;
    } else if (arg === '--temp-root') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) return { error: '--temp-root 需要路径。' };
      tempRoot = value;
      index += 1;
    } else {
      return { error: `未知 CI 参数：${arg}` };
    }
  }
  if (failedFirst && !resumeFrom) {
    return { error: '--failed-first 必须与 --resume-from 同时使用。' };
  }
  if ((candidateExe === undefined) !== (tempRoot === undefined)) {
    return { error: '--pkg-bin-candidate 与 --temp-root 必须同时提供。' };
  }
  if (candidateExe !== undefined && (!path.isAbsolute(candidateExe) || !path.isAbsolute(tempRoot))) {
    return { error: '--pkg-bin-candidate 与 --temp-root 必须使用绝对路径。' };
  }
  return { mode, jobs, candidateExe, tempRoot, resumeFrom, ...(onlySteps ? { onlySteps } : {}),
    ...(failedFirst ? { failedFirst } : {}), ...(planOnly ? { planOnly } : {}),
    ...(matrixBase ? { matrixBase } : {}), ...(heavyMatrices ? { heavyMatrices } : {}) };
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.stack ? error.stack : error);
    process.exit(3);
  });
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(parsed.error);
    console.error('用法：node packages/aiaudit/Audit/CiCommand.js [--full|--quiet] [--jobs <n>] [--plan] [--only <id[,id...]>] [--failed-first] [--matrix-base <commit SHA>|--heavy-matrices] [--resume-from <json> ...] [--pkg-bin-candidate <absolute-exe> --temp-root <absolute-dir>]');
    console.error('多来源预检示例：npm run ci -- --plan --resume-from temp/来源一/run.json --resume-from temp/来源二/run.json');
    process.exit(2);
  }
  const result = await runCi({
    mode: parsed.mode,
    jobs: parsed.jobs,
    candidateExe: parsed.candidateExe,
    tempRoot: parsed.tempRoot,
    resumeFrom: parsed.resumeFrom,
    onlySteps: parsed.onlySteps,
    failedFirst: parsed.failedFirst,
    planOnly: parsed.planOnly,
    matrixBase: parsed.matrixBase,
    heavyMatrices: parsed.heavyMatrices,
  });
  process.exit(result.exitCode);
}

module.exports = {
  CI_STEPS,
  runCi,
  parseCommandLine,
  createCiStep,
  createExecutionWindow,
  parseCliArgs,
};
