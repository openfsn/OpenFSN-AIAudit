// @aiep cli-usage-diagnostics-log-plan#feature/doc-section-update-contract
const { validateManagedDocumentContent } = require('./DocumentGate/DocumentGate.js');

async function validateRenderedUpdate(context, session, rendered, phase, failure) {
  const validation = await validateManagedDocumentContent(context, session.file, rendered.markdown, {
    deferredPendingAcceptanceRecords: rendered.acceptanceMigration?.pendingRecords || [],
    deferredAcceptanceCommandStates: rendered.acceptanceMigration?.commandStates || [],
  });
  const diagnostics = normalizePreviewGateDiagnostics(validation.diagnostics);
  if (validation.ok) return { ok: true, diagnostics };
  const lifecycleOnly = diagnostics.length > 0 && diagnostics.every((item) => /^acceptance-command-/.test(item.id));
  const recoveryHints = [...new Set(diagnostics.flatMap((item) => item.nextSteps || []).filter(Boolean))];
  const repair = resolveAcceptanceEvidenceRepair(diagnostics, session.section);
  if (
    session.repairMode === 'acceptance-evidence'
    && repair
    && (
      repair.blockingCount < Number(session.repairBaselineCount || 0)
      || countAcceptancePassRecords(rendered.markdown) < Number(session.repairBaselinePassCount || 0)
    )
  ) {
    return { ok: true, diagnostics, repairRemaining: repair.blockingCount };
  }
  return {
    ok: false,
    errorPayload: failure(phase, `${phase} 生成的受管文档未通过 Document Gate，拒绝继续。`, {
      code: 'doc-update-preview-gate-failed',
      file: session.file,
      section: session.section,
      diagnostics,
      hints: lifecycleOnly && recoveryHints.length > 0 ? recoveryHints : [
        '压缩当前 section 内容，使其满足模板 maxLength 或受管文档长度约束。',
        '必要时拆分到更合适的受管 section，再重新执行 doc update preview。',
      ],
    }),
  };
}

function countAcceptancePassRecords(markdown) {
  return (String(markdown || '').match(/^- test\/[a-z][a-z0-9-]{0,63}:\s*pass:/gm) || []).length;
}

function resolveAcceptanceEvidenceRepair(diagnostics, section) {
  if (String(section || '').trim() !== 'acceptanceRecords' || !Array.isArray(diagnostics)) return null;
  const blocking = diagnostics.filter((item) => String(item?.level || 'failure') === 'failure');
  if (blocking.length === 0) return null;
  const allowed = blocking.every((item) => /(?:^|\.)acceptance-command-(?:unverified|invalid|missing|unknown|pending)$/.test(String(item?.id || '')));
  return allowed ? { mode: 'acceptance-evidence', blockingCount: blocking.length } : null;
}

function resolveAcceptanceOrderRepair(diagnostics, section, action) {
  if (String(section || '').trim() !== 'acceptanceRecords' || String(action || '').trim() !== 'move-record' || !Array.isArray(diagnostics)) return null;
  return diagnostics.length === 1 && String(diagnostics[0]?.id || '').includes('acceptance-records-not-descending')
    ? { mode: 'acceptance-order' }
    : null;
}

function normalizePreviewGateDiagnostics(diagnostics) {
  if (!Array.isArray(diagnostics)) return [];
  return diagnostics.map((diagnostic) => ({
    id: String(diagnostic?.id || 'document-gate.diagnostic'),
    level: String(diagnostic?.level || 'failure'),
    message: String(diagnostic?.message || ''),
    ...(diagnostic?.code ? { code: String(diagnostic.code) } : {}),
    ...(diagnostic?.recordId ? { recordId: String(diagnostic.recordId) } : {}),
    ...(diagnostic?.commandId ? { commandId: String(diagnostic.commandId) } : {}),
    ...(diagnostic?.staleReason ? { staleReason: String(diagnostic.staleReason) } : {}),
    ...(Array.isArray(diagnostic?.nextSteps) ? { nextSteps: diagnostic.nextSteps.map((item) => String(item || '')).filter(Boolean) } : {}),
    ...(diagnostic?.file ? { file: String(diagnostic.file) } : {}),
    ...(diagnostic?.suggestion ? { suggestion: String(diagnostic.suggestion) } : {}),
  }));
}

module.exports = {
  countAcceptancePassRecords,
  resolveAcceptanceEvidenceRepair,
  resolveAcceptanceOrderRepair,
  validateRenderedUpdate,
};
