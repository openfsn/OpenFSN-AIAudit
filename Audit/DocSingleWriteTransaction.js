// @aiep single-document-logical-transaction-plan#feature/transaction
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { resolveSafeDocWriteTarget } = require('./DocManagedBoundary.js');
const { withDocWriteLock } = require('./DocManagedWriteLock.js');
const { readStableTarget, isManagedMarkdownText, isSafeDocPath, isFixedProofPath } = require('./DocTransactionRecovery.js');

function rawHash(bytes) { return `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`; }
function identity(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) throw new Error('doc-transaction-identity-invalid');
  return { dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size), nlink: '1', mtimeNs: String(stat.mtimeNs) };
}
function sameIdentity(a, b) { return Boolean(a && b && ['dev', 'ino', 'size', 'nlink', 'mtimeNs'].every((key) => a[key] === b[key])); }
function matches(file, expected, hash) {
  try { return sameIdentity(identity(file), expected) && rawHash(fs.readFileSync(file)) === hash; } catch { return false; }
}
function durableWrite(file, bytes, onOpen) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { if (onOpen) onOpen(); fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  return identity(file);
}
function checkpoint(options, phase, journal) { if (options.checkpoint) options.checkpoint(phase, journal); }
function bindJournal(journal, file) {
  Object.defineProperties(journal, { __journalIdentity: { value: identity(file), configurable: true, writable: true }, __journalHash: { value: rawHash(fs.readFileSync(file)), configurable: true, writable: true } });
}
function saveJournal(journal, file, helpers) {
  if (!matches(file, journal.__journalIdentity, journal.__journalHash)) throw Object.assign(new Error('journal 已被外部修改。'), { code: 'doc-transaction-journal-conflict', recoveryRequired: true });
  const written = helpers.writeTextAtomically(file, JSON.stringify(journal, null, 2) + '\n');
  if (!written.ok) throw Object.assign(new Error('journal 写入失败。'), { code: 'doc-transaction-journal-failed' });
  bindJournal(journal, file);
}
function guard(hook, journal, repoRoot) {
  if (!hook) return;
  const result = hook({ journalRef: `.openfsn/aiaudit/doc-transactions/${journal.id}.json`, temporaryRef: journal.targetTemporary, proofTemporaryRef: journal.proofTemporary, rollbackTemporaryRef: journal.rollbackTemporary, file: journal.file, target: path.resolve(repoRoot, journal.file), beforeText: journal.beforeText, afterText: journal.afterText, beforeHash: journal.beforeHash, afterHash: journal.afterHash, targetIdentity: journal.targetIdentity });
  if (result === false || result?.ok === false || result?.then) throw Object.assign(new Error('事务依赖发生变化。'), { code: result?.code || 'doc-transaction-dependency-conflict' });
}

function executeSingleDocWriteTransaction(options, helpers) {
  const run = () => executeLocked(options, helpers);
  return options.documentLockHeld ? run() : withDocWriteLock(options, run);
}

function executeLocked(options, helpers) {
  const { repoRoot, hostRoot } = options;
  if (!['doc.create', 'doc.update'].includes(options.operation) || !isSafeDocPath(options.file) || !isFixedProofPath(options.proofFile)
    || !options.logicalSession || !options.proofPayload || typeof options.finalizeSession !== 'function'
    || !isManagedMarkdownText(options.afterText)) return { ok: false, code: 'doc-transaction-schema-invalid' };
  const safe = resolveSafeDocWriteTarget({ root: repoRoot, file: options.file, create: options.beforeText === null });
  if (!safe.ok) return { ok: false, code: 'doc-transaction-path-invalid', causeCode: safe.code };
  const target = safe.absolute;
  const exists = fs.existsSync(target);
  const before = exists ? readStableTarget(target, repoRoot) : null;
  if ((exists && !before.ok) || (exists ? !before.bytes.equals(Buffer.from(options.beforeText ?? '')) : options.beforeText !== null)) return { ok: false, code: 'doc-transaction-cas-conflict' };
  if (exists && options.expectedBeforeIdentity && !sameIdentity(identity(target), options.expectedBeforeIdentity)) return { ok: false, code: 'doc-transaction-cas-conflict' };
  const id = `doctx_${crypto.randomBytes(8).toString('hex')}`;
  const dir = helpers.resolveFixedStore(hostRoot, 'doc-transactions', true);
  const proofDir = helpers.resolveFixedStore(hostRoot, 'doc-ops', true);
  const proof = path.join(proofDir, path.basename(options.proofFile));
  if (fs.existsSync(proof)) return { ok: false, code: 'doc-update-proof-collision' };
  const targetTemporary = `${options.file}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const proofTemporary = `${options.proofFile}.${id}.candidate`;
  const rollbackTemporary = `.openfsn/aiaudit/doc-transactions/${id}.before`;
  const journalPath = path.join(dir, `${id}.json`);
  let journal;
  let initializingPath;
  try {
    const proofText = `${JSON.stringify(helpers.buildDocOperationProof(options.proofPayload), null, 2)}\n`;
    const owner = require('./DocManagedWriteLock.js').getProcessInstance();
    journal = { schema: 'TransactionJournalV2', schemaVersion: 2, id, kind: 'single-write', operation: options.operation, state: 'initializing', file: options.file, proofFile: options.proofFile,
      opId: options.proofPayload.opId, sessionId: options.logicalSession.id, expectedRevision: options.logicalSession.revision,
      sessionIdentity: options.logicalSession.identity || null, sessionHash: options.logicalSession.rawHash || null,
      terminalSession: options.terminalSession || null, beforeText: options.beforeText, afterText: options.afterText,
      beforeHash: exists ? rawHash(before.bytes) : null, afterHash: rawHash(Buffer.from(options.afterText)), proofHash: rawHash(Buffer.from(proofText)),
      beforeIdentity: exists ? identity(target) : null, targetIdentity: null, proofIdentity: null, rollbackIdentity: null,
      targetTemporary, proofTemporary, rollbackTemporary, proofText, owner, createdAt: new Date().toISOString() };
    const valid = require('./DocSingleWriteRecovery.js').validateSingleJournal(journal, id, { maxJournalBytes: 1024 * 1024 });
    if (!valid.ok) throw Object.assign(new Error('journal 无效或超出预算。'), { code: valid.code });
    initializingPath = `${journalPath}.init-${owner.pid}-${owner.instance || owner.start}-${crypto.randomBytes(8).toString('hex')}`;
    durableWrite(initializingPath, JSON.stringify(journal, null, 2) + '\n', () => checkpoint(options, 'journal-opened', journal));
    checkpoint(options, 'journal-initializing', journal);
    if (fs.existsSync(journalPath)) throw Object.assign(new Error('journal 路径碰撞。'), { code: 'doc-transaction-journal-conflict' });
    fs.renameSync(initializingPath, journalPath); initializingPath = null;
    bindJournal(journal, journalPath);
    checkpoint(options, 'initialized', journal);
    journal.targetIdentity = durableWrite(path.resolve(repoRoot, targetTemporary), options.afterText, () => checkpoint(options, 'target-opened', journal));
    checkpoint(options, 'target-staged', journal);
    saveJournal(journal, journalPath, helpers);
    checkpoint(options, 'target-identity-persisted', journal);
    journal.proofIdentity = durableWrite(path.resolve(repoRoot, proofTemporary), proofText);
    checkpoint(options, 'proof-staged', journal);
    saveJournal(journal, journalPath, helpers);
    checkpoint(options, 'proof-identity-persisted', journal);
    journal.rollbackIdentity = exists ? durableWrite(path.resolve(repoRoot, rollbackTemporary), before.bytes) : null;
    checkpoint(options, 'rollback-staged', journal);
    journal.state = 'prepared';
    saveJournal(journal, journalPath, helpers);
    checkpoint(options, 'prepared', journal);
    guard(options.beforeCommit, journal, repoRoot);
    const live = resolveSafeDocWriteTarget({ root: repoRoot, file: options.file, create: !exists });
    if (!live.ok || (exists ? !matches(target, journal.beforeIdentity, journal.beforeHash) : fs.existsSync(target))) throw Object.assign(new Error('目标发生并发变化。'), { code: 'doc-transaction-cas-conflict' });
    if (exists) fs.renameSync(path.resolve(repoRoot, targetTemporary), target);
    else { fs.linkSync(path.resolve(repoRoot, targetTemporary), target); checkpoint(options, 'target-linked', journal); fs.unlinkSync(path.resolve(repoRoot, targetTemporary)); }
    checkpoint(options, 'target-published', journal);
    guard(options.afterTargetWrite, journal, repoRoot);
    if (!matches(target, journal.targetIdentity, journal.afterHash)) throw Object.assign(new Error('目标发生外部变化。'), { code: 'doc-transaction-cas-conflict' });
    fs.linkSync(path.resolve(repoRoot, proofTemporary), proof); checkpoint(options, 'proof-linked', journal); fs.unlinkSync(path.resolve(repoRoot, proofTemporary));
    checkpoint(options, 'proof-installed', journal);
    if (!matches(proof, journal.proofIdentity, journal.proofHash)) throw Object.assign(new Error('proof 发生外部变化。'), { code: 'doc-transaction-cas-conflict' });
    guard(options.afterTargetWrite, journal, repoRoot);
    if (!matches(target, journal.targetIdentity, journal.afterHash) || !matches(proof, journal.proofIdentity, journal.proofHash)) throw Object.assign(new Error('提交标记前目标或 proof 已变化。'), { code: 'doc-transaction-cas-conflict', recoveryRequired: true });
    journal.state = 'committed';
    try { saveJournal(journal, journalPath, helpers); } catch (error) { journal.state = 'prepared'; throw error; }
    checkpoint(options, 'committed', journal);
    const finalized = options.finalizeSession();
    if (!finalized?.ok) throw Object.assign(new Error('session 收口失败。'), { code: finalized?.code || 'session-write-failed' });
    checkpoint(options, 'session-finalized', journal);
    const cleaned = require('./DocSingleWriteRecovery.js').cleanupSingleJournal(repoRoot, journal, helpers, journalPath);
    return cleaned.ok ? { ok: true, id } : { ...cleaned, journalId: id, recoveryRequired: true };
  } catch (error) {
    if (!journal || !fs.existsSync(journalPath)) {
      if (initializingPath) try { fs.unlinkSync(initializingPath); } catch {}
      return { ok: false, code: error.code || 'doc-transaction-prepare-failed' };
    }
    if (journal.state === 'committed') return { ok: false, code: error.code || 'doc-transaction-session-failed', committed: true, journalId: id, recoveryRequired: true };
    if (error.recoveryRequired) return { ok: false, code: error.code, recoveryRequired: true, journalId: id };
    const recovered = require('./DocSingleWriteRecovery.js').recoverSingleDocJournal(repoRoot, journal, { ...helpers, hostRoot, journalPath, documentLockHeld: true, ownerIsCurrent: true });
    return { ok: false, code: recovered.ok ? error.code || 'doc-transaction-proof-failed' : recovered.code, ...(recovered.ok ? {} : { recoveryRequired: true, journalId: id }) };
  }
}

module.exports = { executeSingleDocWriteTransaction, rawHash, identity, matches, sameIdentity };
