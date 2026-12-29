// @aiep ci-focused-cleanup-plan#feature/first-batch
const { getChangedFiles, git, splitNul } = require('./GitUtils.js');

const SHARED_INPUTS = [
  /^(?:package(?:-lock)?\.json|\.gitignore|\.gitattributes|\.npmrc)$/,
  /^\.github\/workflows\//,
  /^\.openfsn\/aiaudit\/[^/]*config\./,
  /^packages\/aiaudit\/(?:AIAudit\.js|CliText\.js|AiAudit[^/]*\.js|AuditDefaults\.config\.js|package\.json)$/,
  // 两个矩阵均执行完整审计引擎，公共运行时和原件身份使用同一触发范围。
  /^packages\/aiaudit\/(?:Audit|Templates|Schemas|GitHooks|Profiles|Vendor|bootstrap)\//,
  /^Tests\/AuditIntegration\/(?:Helpers\/|Fixtures\/|AiAudit\.test\.config\.js|CheckCiQuietOutput\.mjs)/,
];
const MULTI_PLAN_INPUT = /^Tests\/AuditIntegration\/(?:CheckAcceptanceMultiPlanReacceptance|Acceptance(?:MultiPlanReacceptance|MixedAuditOnly|WorktreeBlobBatch))/;
const RECEIPT_INPUT = /^Tests\/AuditIntegration\/(?:CheckManagedUpdate|ManagedUpdate|ManagedCloseout|ManagedSuccessive|(?:Check)?DocUpdateFeatureStatusBatch|CheckPlanReceiptValidationReuse|PlanReceiptInspectionReuse|AcceptanceEvidenceDecodeReuse)/;

function selectAcceptanceMatrices(cwd, { base, hosted, force }) {
  const all = { multiPlan: true, receipt: true };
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
    };
  } catch {
    // 基线不完整时执行完整矩阵。
    return all;
  }
}

module.exports = { selectAcceptanceMatrices };
