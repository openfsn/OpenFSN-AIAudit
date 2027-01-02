// @aiep ci-focused-cleanup-plan#feature/first-batch
const { getChangedFiles, git, splitNul } = require('./GitUtils.js');

// 仅 CI 工作流编排改动强制展开三组全量重型矩阵；常规源码、文档与单测改动按命中专项精细触发，日常保持核心闭环。
const SHARED_INPUTS = [
  /^\.github\/workflows\//,
];
const MULTI_PLAN_INPUT = /^Tests\/AuditIntegration\/(?:CheckAcceptanceMultiPlanReacceptance|Acceptance(?:MultiPlanReacceptance|MixedAuditOnly|WorktreeBlobBatch))/;
const RECEIPT_INPUT = /^Tests\/AuditIntegration\/(?:CheckManagedUpdate|ManagedUpdate|ManagedCloseout|ManagedSuccessive|(?:Check)?DocUpdateFeatureStatusBatch|CheckPlanReceiptValidationReuse|PlanReceiptInspectionReuse|AcceptanceEvidenceDecodeReuse)/;
const HEAVY_ACCEPTANCE_INPUT = /^Tests\/AuditIntegration\/(?:CheckAcceptance(?:ConfigDoneReacceptance|ConfigDoneRejections|CodeDonePeerIsolation|Retirement|EvidenceLossRecovery|ReacceptanceBatch)|CheckDocSessionBindingAdoption|CheckDocCloseout(?:FreshnessReplaceStale|Incremental|TestedRename|RenameCaseReplacement))/;

function selectAcceptanceMatrices(cwd, { base, hosted, force }) {
  const all = { multiPlan: true, receipt: true, heavyAcceptance: true };
  if (force || (hosted && !base)) return all;
  try {
    const head = git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
    if (base) {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(base)) return all;
      git(cwd, ['merge-base', '--is-ancestor', base, head]);
    }
    const files = getChangedFiles(cwd).flatMap(({ path, oldPath }) => oldPath ? [path, oldPath] : [path]);
    if (base) {
      const committed = git(cwd, ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', base, head, '--'],
        { encoding: 'buffer' });
      files.push(...splitNul(committed));
    }
    if (files.some((file) => SHARED_INPUTS.some((pattern) => pattern.test(file)))) return all;
    return {
      multiPlan: files.some((file) => MULTI_PLAN_INPUT.test(file)),
      receipt: files.some((file) => RECEIPT_INPUT.test(file)),
      heavyAcceptance: files.some((file) => HEAVY_ACCEPTANCE_INPUT.test(file)),
    };
  } catch {
    // 基线不完整时执行完整矩阵。
    return all;
  }
}

module.exports = { selectAcceptanceMatrices };
