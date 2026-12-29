// @aiep single-document-logical-transaction-plan#feature/transaction
const fs = require('fs');
const path = require('path');
const { withDocWriteLock } = require('./DocManagedWriteLock.js');

function validateSingleJournal(journal, expectedId, helpers) {
  const { isSafeDocPath, isFixedProofPath, isManagedMarkdownText } = require('./DocTransactionRecovery.js');
  const { rawHash } = require('./DocSingleWriteTransaction.js');
  const identityValid = (item) => item && ['dev', 'ino', 'size', 'nlink', 'mtimeNs'].every((key) => /^\d+$/.test(item[key])) && item.nlink === '1';
  let proof;
  try { proof = JSON.parse(journal?.proofText); } catch { return { ok: false, code: 'transaction-schema-invalid' }; }
  if (!journal || journal.schema !== 'TransactionJournalV2' || journal.schemaVersion !== 2 || journal.id !== expectedId
    || !/^doctx_[a-f0-9]{16}$/.test(journal.id) || journal.kind !== 'single-write' || !['initializing', 'prepared', 'committed'].includes(journal.state)
    || !['doc.create', 'doc.update'].includes(journal.operation) || !isSafeDocPath(journal.file) || !isFixedProofPath(journal.proofFile)
    || !/^docop_[A-Za-z0-9_-]+$/.test(journal.opId) || journal.proofFile !== `.openfsn/aiaudit/doc-ops/${journal.opId}.json`
    || !/^[a-z][a-z0-9]{2,31}_[a-z0-9_]{8,80}$/.test(journal.sessionId) || !Number.isInteger(journal.expectedRevision) || journal.expectedRevision < 1
    || (journal.state === 'initializing' ? (journal.targetIdentity !== null && !identityValid(journal.targetIdentity)) || (journal.proofIdentity !== null && !identityValid(journal.proofIdentity)) : !identityValid(journal.targetIdentity) || !identityValid(journal.proofIdentity))
    || !isManagedMarkdownText(journal.afterText) || journal.afterHash !== rawHash(Buffer.from(journal.afterText))
    || !/^sha256:[a-f0-9]{64}$/.test(journal.proofHash)
    || (journal.operation === 'doc.create' ? journal.beforeText !== null || journal.beforeHash !== null || journal.beforeIdentity !== null || journal.rollbackIdentity !== null
      : !isManagedMarkdownText(journal.beforeText) || journal.beforeHash !== rawHash(Buffer.from(journal.beforeText)) || !identityValid(journal.beforeIdentity) || (journal.state === 'initializing' ? journal.rollbackIdentity !== null && !identityValid(journal.rollbackIdentity) : !identityValid(journal.rollbackIdentity)))
    || !String(journal.targetTemporary).startsWith(`${journal.file}.tmp-${journal.owner?.pid}-`) || !/\.tmp-\d+-\d+-[a-f0-9]{8}$/.test(journal.targetTemporary)
    || journal.rollbackTemporary !== `.openfsn/aiaudit/doc-transactions/${journal.id}.before`
    || journal.proofTemporary !== `${journal.proofFile}.${journal.id}.candidate`
    || !Number.isFinite(Date.parse(journal.createdAt))
    || !journal.owner || !Number.isInteger(journal.owner.pid) || journal.owner.pid < 1 || !(journal.owner.instance ? /^[a-f0-9]{32}$/.test(journal.owner.instance) : /^\d+$/.test(journal.owner.start))
    || typeof journal.proofText !== 'string' || rawHash(Buffer.from(journal.proofText)) !== journal.proofHash
    || proof.opId !== journal.opId || proof.file !== journal.file || proof.operation !== `${journal.operation}.apply`
    || proof.sessionId !== journal.sessionId || proof.beforeHash !== journal.beforeHash || proof.afterHash !== journal.afterHash
    || (journal.terminalSession && (journal.terminalSession.id !== journal.sessionId || journal.terminalSession.opId !== journal.opId
      || journal.terminalSession.file !== journal.file || journal.terminalSession.revision !== journal.expectedRevision
      || journal.terminalSession.status !== 'applied' || journal.terminalSession.phase !== 'apply'
      || !identityValid(journal.sessionIdentity) || !/^sha256:[a-f0-9]{64}$/.test(journal.sessionHash)))
    || Buffer.byteLength(JSON.stringify(journal, null, 2) + '\n') > (helpers.maxJournalBytes || 1024 * 1024)) return { ok: false, code: 'transaction-schema-invalid' };
  return { ok: true };
}

function cleanupSingleJournal(repoRoot, journal, helpers, journalPath) {
  const { matches } = require('./DocSingleWriteTransaction.js');
  if (!matches(journalPath, journal.__journalIdentity, journal.__journalHash)) return { ok: false, code: 'transaction-journal-cas-conflict' };
  const beforeCleanup = verifyCleanupState(repoRoot, journal, helpers);
  if (!beforeCleanup.ok) return beforeCleanup;
  for (const [file, identity, hash] of [[journal.targetTemporary, journal.targetIdentity, journal.afterHash], [journal.proofTemporary, journal.proofIdentity, journal.proofHash], [journal.rollbackTemporary, journal.rollbackIdentity, journal.beforeHash]]) {
    const absolute = path.resolve(repoRoot, file);
    if (!fs.existsSync(absolute)) continue;
    if (!matches(absolute, identity, hash)) return { ok: false, code: 'transaction-temporary-conflict' };
    fs.unlinkSync(absolute);
  }
  if (!matches(journalPath, journal.__journalIdentity, journal.__journalHash)) return { ok: false, code: 'transaction-journal-cas-conflict' };
  const afterCleanup = verifyCleanupState(repoRoot, journal, helpers);
  if (!afterCleanup.ok) return afterCleanup;
  fs.unlinkSync(journalPath);
  return { ok: true };
}

function verifyCleanupState(repoRoot, journal, helpers) {
  const { matches } = require('./DocSingleWriteTransaction.js');
  const target = path.resolve(repoRoot, journal.file);
  const proof = path.resolve(repoRoot, journal.proofFile);
  if (journal.state === 'committed') {
    if (!matches(target, journal.targetIdentity, journal.afterHash) || !matches(proof, journal.proofIdentity, journal.proofHash)) return { ok: false, code: 'transaction-committed-cas-conflict' };
    return journal.terminalSession ? verifyJournalSession(journal, helpers.hostRoot || path.resolve(repoRoot, '.openfsn/aiaudit')) : { ok: true };
  }
  const unchanged = journal.beforeText === null ? !fs.existsSync(target) : matches(target, journal.beforeIdentity, journal.beforeHash) || matches(target, journal.rollbackIdentity, journal.beforeHash);
  return unchanged && !fs.existsSync(proof) ? { ok: true } : { ok: false, code: 'transaction-cas-conflict' };
}

function recoverSingleDocJournal(repoRoot, journal, helpers) {
  const run = () => {
    if (!fs.existsSync(helpers.journalPath)) return { ok: true, recovered: false };
    const stable = require('./DocTransactionRecovery.js').readStableTarget(helpers.journalPath, repoRoot, helpers.maxJournalBytes || 1024 * 1024);
    if (!stable.ok) return stable;
    const current = helpers.readStrictJsonFile(helpers.journalPath, path.dirname(helpers.journalPath), 'transaction');
    if (!current.ok) return current;
    const valid = validateSingleJournal(current.value, journal.id, helpers);
    const { identity, matches } = require('./DocSingleWriteTransaction.js');
    const captured = identity(helpers.journalPath);
    if (['dev', 'ino', 'size', 'nlink'].some((key) => captured[key] !== stable.identity[key]) || !matches(helpers.journalPath, captured, stable.rawHash)) return { ok: false, code: 'transaction-journal-cas-conflict' };
    Object.defineProperties(current.value, { __journalIdentity: { value: captured }, __journalHash: { value: stable.rawHash } });
    return valid.ok ? recoverLocked(repoRoot, current.value, helpers) : valid;
  };
  return helpers.documentLockHeld ? run() : withDocWriteLock({ repoRoot, hostRoot: helpers.hostRoot, file: journal.file }, run);
}

function recoverLocked(repoRoot, journal, helpers) {
  const { matches } = require('./DocSingleWriteTransaction.js');
  const { resolveSafeDocWriteTarget } = require('./DocManagedBoundary.js');
  const target = path.resolve(repoRoot, journal.file);
  const proof = path.resolve(repoRoot, journal.proofFile);
  try {
    if (!matches(helpers.journalPath, journal.__journalIdentity, journal.__journalHash)) return { ok: false, code: 'transaction-journal-cas-conflict' };
    if (journal.terminalSession) {
      const sessionState = verifyJournalSession(journal, helpers.hostRoot);
      if (!sessionState.ok) return sessionState;
    }
    if (journal.state !== 'initializing') {
      completeOwnedLink(repoRoot, journal.file, journal.targetTemporary, journal.targetIdentity, journal.afterHash);
      completeOwnedLink(repoRoot, journal.proofFile, journal.proofTemporary, journal.proofIdentity, journal.proofHash);
    }
    const safe = resolveSafeDocWriteTarget({ root: repoRoot, file: journal.file, create: !fs.existsSync(target) });
    if (!safe.ok || helpers.resolveFixedStore(helpers.hostRoot, 'doc-ops', false) !== fs.realpathSync.native(path.dirname(proof))) return { ok: false, code: 'transaction-target-unsafe' };
    const proofExists = fs.existsSync(proof);
    if (journal.state === 'initializing') return recoverInitializing(repoRoot, journal, helpers, target, proofExists);
    if (proofExists && !matches(proof, journal.proofIdentity, journal.proofHash)) return { ok: false, code: 'transaction-proof-cas-conflict' };
    if (journal.state === 'committed') {
      if (!matches(target, journal.targetIdentity, journal.afterHash) || !proofExists) return { ok: false, code: 'transaction-committed-cas-conflict' };
      if (journal.terminalSession) {
        const store = require('./DocSessionStore.js').createDocSessionStore(helpers.hostRoot);
        const current = store.load(journal.sessionId, { allowExpiredRecovery: true });
        if (!current.ok) return current;
        if (current.session.status === 'applied') {
          const expectedHash = require('./DocSingleWriteTransaction.js').rawHash(Buffer.from(JSON.stringify({ ...journal.terminalSession, revision: journal.expectedRevision + 1 }, null, 2) + '\n'));
          if (current.session.__loadedRawHash !== expectedHash) return { ok: false, code: 'session-identity-conflict' };
        } else {
          if (journal.sessionHash && (current.session.__loadedRawHash !== journal.sessionHash || !require('./DocSingleWriteTransaction.js').sameIdentity(current.session.__loadedIdentity, journal.sessionIdentity))) return { ok: false, code: 'session-identity-conflict' };
          if (current.session.revision !== journal.expectedRevision) return { ok: false, code: 'session-revision-conflict' };
          Object.assign(current.session, journal.terminalSession);
          const persisted = store.write(current.session, { allowExpiredRecovery: true });
          if (!persisted.ok) return persisted;
        }
      }
    } else {
      const absent = !fs.existsSync(target);
      const original = journal.beforeText === null ? absent : matches(target, journal.beforeIdentity, journal.beforeHash);
      const restored = journal.beforeText !== null && matches(target, journal.rollbackIdentity, journal.beforeHash);
      const owned = !absent && matches(target, journal.targetIdentity, journal.afterHash);
      if (!original && !restored && !owned) return { ok: false, code: 'transaction-cas-conflict' };
      if (owned && journal.beforeText !== null && !matches(path.resolve(repoRoot, journal.rollbackTemporary), journal.rollbackIdentity, journal.beforeHash)) return { ok: false, code: 'transaction-rollback-conflict' };
      if (proofExists) fs.unlinkSync(proof);
      if (owned) {
        if (journal.beforeText === null) fs.unlinkSync(target);
        else fs.renameSync(path.resolve(repoRoot, journal.rollbackTemporary), target);
      }
    }
    const cleaned = cleanupSingleJournal(repoRoot, journal, helpers, helpers.journalPath);
    return cleaned.ok ? { ok: true, recovered: true } : cleaned;
  } catch (error) { return { ok: false, code: error.code || 'transaction-recovery-failed' }; }
}

function verifyJournalSession(journal, hostRoot) {
  const loaded = require('./DocSessionStore.js').createDocSessionStore(hostRoot).load(journal.sessionId, { allowExpiredRecovery: true });
  if (!loaded.ok) return loaded;
  const { sameIdentity, rawHash } = require('./DocSingleWriteTransaction.js');
  const session = loaded.session;
  if (journal.state === 'committed' && session.status === 'applied') {
    const expected = rawHash(Buffer.from(JSON.stringify({ ...journal.terminalSession, revision: journal.expectedRevision + 1 }, null, 2) + '\n'));
    return session.__loadedRawHash === expected ? { ok: true } : { ok: false, code: 'session-identity-conflict' };
  }
  return session.revision === journal.expectedRevision && session.__loadedRawHash === journal.sessionHash
    && sameIdentity(session.__loadedIdentity, journal.sessionIdentity) ? { ok: true } : { ok: false, code: 'session-identity-conflict' };
}

function recoverInitializing(repoRoot, journal, helpers, target, proofExists) {
  const { matches, identity } = require('./DocSingleWriteTransaction.js');
  const { inactiveProcessInstance } = require('./DocManagedWriteLock.js');
  if (!helpers.ownerIsCurrent && !inactiveProcessInstance(journal.owner)) return { ok: false, code: 'transaction-owner-live' };
  if (proofExists || (journal.beforeText === null ? fs.existsSync(target) : !matches(target, journal.beforeIdentity, journal.beforeHash))) return { ok: false, code: 'transaction-cas-conflict' };
  for (const [file, expectedIdentity, expectedText] of [[journal.targetTemporary, journal.targetIdentity, journal.afterText], [journal.proofTemporary, journal.proofIdentity, journal.proofText], [journal.rollbackTemporary, journal.rollbackIdentity, journal.beforeText]]) {
    const absolute = path.resolve(repoRoot, file);
    if (!fs.existsSync(absolute)) continue;
    const bytes = fs.readFileSync(absolute);
    const expected = Buffer.from(expectedText || '');
    // 未持久 identity 时只认领 owner 实例与固定随机路径上的完整候选，部分写入保留现场。
    if (!bytes.equals(expected)) return { ok: false, code: 'transaction-temporary-conflict' };
    const captured = identity(absolute);
    if (expectedIdentity && !matches(absolute, expectedIdentity, require('./DocSingleWriteTransaction.js').rawHash(bytes))) return { ok: false, code: 'transaction-temporary-conflict' };
    if (!matches(absolute, captured, require('./DocSingleWriteTransaction.js').rawHash(bytes))) return { ok: false, code: 'transaction-temporary-conflict' };
    fs.unlinkSync(absolute);
  }
  return cleanupSingleJournal(repoRoot, journal, helpers, helpers.journalPath).ok ? { ok: true, recovered: true } : { ok: false, code: 'transaction-journal-cas-conflict' };
}

function recoverSingleInitializations(repoRoot, dir, helpers) {
  let recovered = 0; const errors = [];
  for (const name of fs.readdirSync(dir)) {
    const match = /^(doctx_[a-f0-9]{16})\.json\.init-(\d+)-(\d+|[a-f0-9]{32})-[a-f0-9]{16}$/.exec(name);
    if (!match) continue;
    if (!require('./DocManagedWriteLock.js').inactiveProcessInstance({ pid: Number(match[2]) })) { errors.push({ journal: name, code: 'transaction-owner-live' }); continue; }
    const file = path.join(dir, name);
    const stable = require('./DocTransactionRecovery.js').readStableTarget(file, repoRoot, helpers.maxJournalBytes || 1024 * 1024);
    const loaded = helpers.readStrictJsonFile(file, dir, 'transaction');
    const valid = loaded.ok ? validateSingleJournal(loaded.value, match[1], helpers) : loaded;
    if (!stable.ok || !valid.ok || loaded.value.state !== 'initializing' || loaded.value.owner.pid !== Number(match[2]) || (loaded.value.owner.instance || loaded.value.owner.start) !== match[3]) { errors.push({ journal: name, code: 'transaction-initialization-invalid' }); continue; }
    const result = withDocWriteLock({ repoRoot, hostRoot: helpers.hostRoot, file: loaded.value.file }, () => {
      const { identity, matches } = require('./DocSingleWriteTransaction.js');
      if (!matches(file, identity(file), stable.rawHash)) return { ok: false, code: 'transaction-journal-cas-conflict' };
      fs.unlinkSync(file); return { ok: true };
    });
    if (result.ok) recovered += 1; else errors.push({ journal: name, code: result.code });
  }
  return { recovered, errors };
}

function completeOwnedLink(repoRoot, destination, temporary, expected, hash) {
  const { rawHash } = require('./DocSingleWriteTransaction.js');
  const target = path.resolve(repoRoot, destination);
  const source = path.resolve(repoRoot, temporary);
  if (!fs.existsSync(target) || !fs.existsSync(source)) return;
  const left = fs.lstatSync(target, { bigint: true });
  const right = fs.lstatSync(source, { bigint: true });
  if (!left.isFile() || left.isSymbolicLink() || !right.isFile() || right.isSymbolicLink() || left.nlink !== 2n || right.nlink !== 2n) return;
  if (['dev', 'ino', 'size', 'mtimeNs'].some((key) => String(left[key]) !== expected[key] || String(right[key]) !== expected[key])) return;
  const root = fs.realpathSync.native(repoRoot);
  for (const file of [target, source]) {
    const relative = path.relative(root, fs.realpathSync.native(file));
    if (relative.startsWith('..') || path.isAbsolute(relative)) return;
  }
  if (rawHash(fs.readFileSync(target)) === hash && rawHash(fs.readFileSync(source)) === hash) fs.unlinkSync(source);
}

module.exports = { validateSingleJournal, recoverSingleDocJournal, cleanupSingleJournal, recoverSingleInitializations };
