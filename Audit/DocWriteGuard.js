// @aiep doc-write-boundary-session-pipeline-refactor-plan#feature/write-guard
const { resolveManagedDocTarget } = require('./DocTargetResolver.js');

async function guardManagedDocWriteTarget(context, file, phase, failureFactory) {
  const target = await resolveManagedDocTarget({ context, file, mode: 'write' });
  if (target.canWrite) return { ok: true, target };
  const detail = target.diagnostics.map((item) => item.message).filter(Boolean).join('；');
  const unsupportedTarget = target.classification === 'unmanaged' || target.classification === 'not-markdown';
  const lifecycleHints = [...new Set(target.diagnostics.flatMap((item) => Array.isArray(item.nextSteps) ? item.nextSteps : []).filter(Boolean))];
  const hasFrontMatterIssue = target.diagnostics.some((item) => /front.?matter|protocol|template|section/i.test(`${item.id || ''} ${item.message || ''}`));
  const repairHint = unsupportedTarget
    ? '该目标不受 doc update 管理；若确需修改，只能限定到当前文件的具体修改，并记录失败调用与原因。'
    : lifecycleHints.length > 0
      ? lifecycleHints.join(' ')
      : hasFrontMatterIssue
        ? '修正文档 front matter、protocol、template 和必需 section 后重新启动 doc update。'
        : '根据上面的具体诊断修复阻塞项后重新启动 doc update。';
  return {
    ok: false,
    target,
    errorPayload: failureFactory(
      phase,
      `目标文档不是合法受管文档：${target.normalizedPath || file}。doc update 只写 Document Gate 判定通过的受管 Markdown。${detail ? ` ${detail}` : ''}`.trim(),
      {
        code: unsupportedTarget ? 'doc-update-target-unsupported' : 'doc-update-target-invalid',
        failureKind: unsupportedTarget ? 'unsupported-target' : 'invalid-target',
        directEditFallbackAllowed: unsupportedTarget,
        file: target.normalizedPath || file,
        fallbackScope: { file: target.normalizedPath || file },
        target: summarizeTarget(target),
        diagnostics: target.diagnostics,
        blockingReasons: target.blockingReasons,
        hints: [
          `先运行 aiaudit doc diagnose --file ${quotePath(target.normalizedPath || file)} --json 查看受管性和结构诊断。`,
          repairHint,
        ],
      },
    ),
  };
}

function summarizeTarget(target) {
  return {
    managed: target.managed,
    valid: target.valid,
    canRead: target.canRead,
    canWrite: target.canWrite,
    template: target.template,
    normalizedPath: target.normalizedPath,
    classification: target.classification,
    blockingReasons: target.blockingReasons,
  };
}

function quotePath(file) {
  const value = String(file || '');
  return /[\s"'`]/.test(value) ? JSON.stringify(value) : value;
}

module.exports = {
  guardManagedDocWriteTarget,
  summarizeTarget,
};
