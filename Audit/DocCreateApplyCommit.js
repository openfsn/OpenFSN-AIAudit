// @aiep single-document-logical-transaction-plan#feature/transaction
const { createDocSessionStore, executeDocWriteTransaction } = require('./DocSessionStore.js');
const { createDocOperationId, hashRawDocumentContent } = require('./DocOperationProof.js');
const { withDocWriteLock } = require('./DocManagedWriteLock.js');
const { buildDocInputBinding } = require('./DocOperationBinding.js');
const { buildDocSessionBindingCapsule } = require('./DocPortableSessionBinding.js');
const { buildDocEditContract } = require('./DocCreateFastSupport.js');

function commitDocCreateSession(context, session, rendered, { failure, summarizeSession, sha256CanonicalText, validateDependencies }) {
  const result = withDocWriteLock({ repoRoot: context.root, hostRoot: context.hostRoot, file: session.file }, () => createDocSessionStore(context.hostRoot).withRevisionLock(session, (persistSession) => {
    const dependencyCheck = validateDependencies ? validateDependencies() : { ok: true };
    if (!dependencyCheck.ok) return dependencyCheck;
    const afterHash = sha256CanonicalText(rendered.markdown);
    const afterRawHash = hashRawDocumentContent(rendered.markdown);
    const opId = createDocOperationId();
    const op = { opId, ...buildDocInputBinding(session), operation: 'doc.create.apply', phase: 'apply', file: session.file,
      template: session.templateId, templateHash: session.templateHash, engineSnapshot: session.engineSnapshot || null,
      beforeHash: session.baseHash, afterHash: afterRawHash, inputHash: session.inputHash, previewHash: session.previewHash,
      sessionId: session.id, changedRangeHint: 'full-file:create', reason: '', ...(session.applyMode ? { applyMode: session.applyMode } : {}),
      command: { subcommand: 'create', phase: 'apply', sessionId: session.id, ...(session.applyMode ? { applyMode: session.applyMode } : {}) }, datetime: new Date().toISOString() };
    const terminal = { ...session, phase: 'apply', status: 'applied', afterHash, afterRawHash, opId, changed: true };
    op.sessionBindingCapsule = buildDocSessionBindingCapsule(op, terminal);
    const transaction = executeDocWriteTransaction({ repoRoot: context.root, hostRoot: context.hostRoot, operation: 'doc.create', file: session.file,
      beforeText: null, afterText: rendered.markdown, proofFile: `.openfsn/aiaudit/doc-ops/${opId}.json`, documentLockHeld: true,
      logicalSession: { id: session.id, revision: session.revision, identity: session.__loadedIdentity, rawHash: session.__loadedRawHash }, terminalSession: terminal, proofPayload: op,
      beforeCommit: validateDependencies, afterTargetWrite: validateDependencies,
      finalizeSession() { Object.assign(session, terminal); return persistSession(); } });
    if (!transaction.ok && transaction.code === 'doc-transaction-path-invalid'
      && transaction.causeCode === 'doc-target-exists' && transaction.committed !== true && !transaction.recoveryRequired) {
      return failure('apply', '目标文档基线已变化，拒绝写入。', {
        ...transaction, file: session.file, baseHash: session.baseHash, exitCode: 2,
        hints: ['请重新执行 doc create start，生成新的 session。'],
      });
    }
    if (!transaction.ok) return failure('apply', transaction.recoveryRequired ? 'create 事务需要恢复，保留现场。' : 'create 事务失败，未形成半完成写入。', { ...transaction, exitCode: 3 });
    const retention = { enabled: false, supersededCount: 0, supersededDocOpPaths: [], skippedReason: 'preserve-history' };
    return { command: 'doc create', operation: 'create', phase: 'apply', ok: true, changed: true, file: session.file, opId, afterHash, session: summarizeSession(session), ...(session.applyMode ? { mode: session.applyMode, applyMode: session.applyMode, committed: true, editContract: buildDocEditContract(context, session), retention, pruning: retention } : {}) };
  }));
  return !result.ok && !result.command ? failure('apply', 'session 已变化或被并发占用，拒绝创建。', { code: result.code }) : result;
}

module.exports = { commitDocCreateSession };
