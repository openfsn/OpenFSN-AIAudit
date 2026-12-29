// @aiep managed-update-receipt-lifecycle-plan#feature/lifecycle-repair
const { createDocSessionStore, executeDocWriteTransaction } = require('./DocSessionStore.js');
const { createDocOperationId, hashRawDocumentContent } = require('./DocOperationProof.js');
const { withDocWriteLock } = require('./DocManagedWriteLock.js');
const { buildDocInputBinding } = require('./DocOperationBinding.js');
const { buildDocSessionBindingCapsule } = require('./DocPortableSessionBinding.js');
const { createAcceptanceMigrationGuard, acceptanceDependencyFailureDetails } = require('./DocUpdateReceiptLifecycle.js');

function commitUpdateSession(context, session, rendered, before, { failure, summarizeSession, sha256CanonicalText, validateDependencies }) {
  const committed = withDocWriteLock({ repoRoot: context.root, hostRoot: context.hostRoot, file: session.file }, () => createDocSessionStore(context.hostRoot).withRevisionLock(session, (persistSession) => {
    const dependencyCheck = validateDependencies ? validateDependencies() : { ok: true };
    if (!dependencyCheck.ok) return dependencyCheck.command ? dependencyCheck
      : failure('apply', dependencyCheck.message || '更新依赖发生变化，拒绝写入。', dependencyCheck);
    const afterHash = sha256CanonicalText(rendered.markdown);
    const operationBeforeHash = hashRawDocumentContent(before);
    const operationAfterHash = hashRawDocumentContent(rendered.markdown);
    const acceptanceMigration = session.acceptanceMigration || null;
    const opId = createDocOperationId();
    if (before === rendered.markdown) {
      const current = require('./DocTransactionRecovery.js').readStableTarget(require('path').resolve(context.root, session.file), context.root);
      if (!current.ok || !current.bytes.equals(Buffer.from(before))) return failure('apply', '目标发生并发变化，拒绝空变更收口。', { code: 'doc-transaction-cas-conflict' });
      if (session.baseFileIdentity && !require('./DocSingleWriteTransaction.js').sameIdentity(require('./DocSingleWriteTransaction.js').identity(require('path').resolve(context.root, session.file)), session.baseFileIdentity)) return failure('apply', '目标 identity 已变化，拒绝空变更收口。', { code: 'doc-transaction-cas-conflict' });
      session.phase = 'apply'; session.status = 'applied'; session.afterHash = afterHash;
      session.afterRawHash = operationAfterHash; session.opId = null; session.changed = false;
      const persisted = persistSession();
      return persisted.ok ? { command: 'doc update', operation: 'update', phase: 'apply', ok: true, changed: false, opId: null, file: session.file, afterHash, session: summarizeSession(session) } : persisted;
    }
    const op = {
      opId,
      ...buildDocInputBinding(session),
      operation: 'doc.update.apply',
      phase: 'apply',
      file: session.file,
      template: session.templateId,
      templateHash: session.templateHash,
      engineSnapshot: session.engineSnapshot || null,
      beforeHash: operationBeforeHash,
      afterHash: operationAfterHash,
      inputHash: session.inputHash,
      previewHash: session.previewHash,
      sessionId: session.id,
      changedRangeHint: session.changedRangeHint,
      reason: '',
      ...(acceptanceMigration ? { acceptanceMigration } : {}),
      command: {
        subcommand: 'update',
        phase: 'apply',
        sessionId: session.id,
        section: session.section,
        action: session.action,
        ...(rendered.recordReplacement ? {
          recordId: rendered.recordReplacement.recordId,
          oldLineHash: rendered.recordReplacement.oldLineHash,
          newLineHash: rendered.recordReplacement.newLineHash,
        } : {}),
        ...(rendered.recordMoves ? { moves: rendered.recordMoves } : {}),
        ...(rendered.featureStatusBatch ? { featureStatusBatch: rendered.featureStatusBatch } : {}),
        ...(rendered.metadataChanges ? { metadata: rendered.metadataChanges } : {}),
      },
      datetime: new Date().toISOString(),
    };
    const terminalSession = { ...session, phase: 'apply', status: 'applied', afterHash, afterRawHash: operationAfterHash, opId, changed: true };
    op.sessionBindingCapsule = buildDocSessionBindingCapsule(op, terminalSession);
    let acceptanceGuard;
    try { acceptanceGuard = acceptanceMigration ? createAcceptanceMigrationGuard(context, session, acceptanceMigration.invalidatedReceipts,
      acceptanceMigration.rerunCommandIds, `.openfsn/aiaudit/doc-ops/${opId}.json`, acceptanceMigration.commandStates || [],
      acceptanceMigration.retirementDependencies || [], acceptanceMigration.configurationDependency || null) : undefined; }
    catch (error) { return failure('apply', '无法捕获验收事务依赖，拒绝写入。', {
      code: 'doc-update-acceptance-dependency-invalid', ...acceptanceDependencyFailureDetails(error),
    }); }
    const guard = (transactionContext) => {
      const dependencies = validateDependencies ? validateDependencies() : { ok: true };
      return dependencies.ok && acceptanceGuard ? acceptanceGuard(transactionContext) : dependencies;
    };
    const transaction = executeDocWriteTransaction({
      repoRoot: context.root,
      hostRoot: context.hostRoot,
      operation: 'doc.update',
      file: session.file,
      beforeText: before,
      expectedBeforeIdentity: session.baseFileIdentity,
      afterText: rendered.markdown,
      proofFile: `.openfsn/aiaudit/doc-ops/${opId}.json`,
      beforeCommit: guard,
      afterTargetWrite: guard,
      documentLockHeld: true,
      logicalSession: { id: session.id, revision: session.revision, identity: session.__loadedIdentity, rawHash: session.__loadedRawHash },
      proofPayload: op,
      terminalSession,
      finalizeSession() {
        Object.assign(session, { phase: 'apply', status: 'applied', afterHash, afterRawHash: operationAfterHash, opId, changed: true });
        return persistSession();
      },
    });
    if (!transaction.ok) return failure('apply', transaction.committed === true
      ? '文档与 proof 已提交，session 待恢复；保留现场，使用同一 session 恢复，勿新建会话重复写入。'
      : transaction.recoveryRequired ? 'update transaction 失败，保留现场并需要恢复。' : 'update transaction 失败，目标已回滚。', {
      code: transaction.code, causeCode: transaction.causeCode || '',
      ...(transaction.committed === true ? { committed: true } : {}),
      ...(transaction.recoveryRequired ? { recoveryRequired: true, journalId: transaction.journalId } : {}),
    });
    return {
      command: 'doc update',
      operation: 'update',
      phase: 'apply',
      ok: true,
      changed: true,
      writeMode: 'managed-session',
      managedApply: true,
      file: session.file,
      opId,
      afterHash,
      ...(acceptanceMigration ? { acceptanceMigration } : {}),
      ...(rendered.recordReplacement ? { recordReplacement: rendered.recordReplacement } : {}),
      session: summarizeSession(session),
    };
  }));
  if (!committed.ok && !committed.command) {
    const conflict = ['session-lock-conflict', 'session-revision-conflict', 'session-identity-conflict'].includes(committed.code);
    return failure('apply', conflict ? 'session 已变化或被并发占用，拒绝写入。' : '文档写入锁或会话检查失败，拒绝写入。', committed);
  }
  return committed;
}

module.exports = { commitUpdateSession };
