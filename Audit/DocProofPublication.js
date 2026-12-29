// @aiep docop-short-name-plan#feature/short-name
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { withManagedLock } = require('./DocManagedWriteLock.js');

function exact(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function validPublication(value, proofFile) {
  return Boolean(exact(value, ['proofFile', 'temporaryFile', 'identity', 'rawHash'])
    && require('./DocTransactionRecovery.js').isFixedProofPath(proofFile) && value.proofFile === proofFile
    && typeof value.temporaryFile === 'string' && value.temporaryFile.startsWith(`${proofFile}.tmp-`)
    && /^\.tmp-\d+-\d+-[a-f0-9]{8}$/.test(value.temporaryFile.slice(proofFile.length))
    && exact(value.identity, ['dev', 'ino', 'size', 'nlink', 'mtimeNs'])
    && Object.values(value.identity).every((part) => typeof part === 'string' && /^\d+$/.test(part))
    && value.identity.nlink === '1' && /^sha256:[a-f0-9]{64}$/.test(value.rawHash));
}

function transactionPublicationOptions(journal, journalPath, persist) {
  return { beforePublication(publication) {
    if (!validPublication(publication, journal.proofFile) || journal.proofPublication) throw new Error('proof-publication-invalid');
    journal.proofPublication = publication;
    const saved = persist(journalPath, journal);
    if (!saved.ok) { delete journal.proofPublication; throw Object.assign(new Error('proof 发布登记失败。'), { code: 'doc-transaction-journal-failed' }); }
  } };
}

function writeTransactionProof(options, journal, journalPath, persist, journalIdentity) {
  const save = (file, value) => {
    const result = persist(file, value);
    if (result.ok && journalIdentity) Object.assign(journalIdentity, require('./DocTransactionRecovery.js').captureFileIdentity(file));
    return result;
  };
  if (typeof options.writeProof === 'function') return options.writeProof(transactionPublicationOptions(journal, journalPath, save));
}

function recoveryFailure(error, journalId) {
  return { ok: false, code: 'doc-transaction-rollback-failed', causeCode: error.code, journalId, recoveryRequired: true };
}

function finishFailure(journalPath, journalId, error, journal, repoRoot) {
  if (journal?.proofPublication) {
    const cleanup = validPublication(journal.proofPublication, journal.proofFile)
      ? cleanupPublication(repoRoot, journal.proofPublication) : { ok: false, code: 'transaction-schema-invalid' };
    if (!cleanup.ok) return recoveryFailure(cleanup, journalId);
  }
  try { fs.rmSync(journalPath, { force: true }); }
  catch (failure) { return recoveryFailure(failure, journalId); }
  return { ok: false, code: 'doc-transaction-proof-failed', ...(error?.code ? { causeCode: error.code } : {}) };
}

function finishSuccess(journalPath, id) {
  try { fs.rmSync(journalPath, { force: true }); return { ok: true, id }; }
  catch (error) { return recoveryFailure(error, id); }
}

function inspect(file, root) {
  try {
    fs.lstatSync(file);
    const stable = require('./DocTransactionRecovery.js').readStableTarget(file, root, 1024 * 1024, 2);
    if (!stable.ok) return stable;
    const stat = fs.lstatSync(file, { bigint: true });
    return { ...stable, identity: { ...stable.identity, mtimeNs: String(stat.mtimeNs) } };
  } catch (error) { return error.code === 'ENOENT' ? { ok: true, missing: true } : { ok: false }; }
}

function owned(value, publication) {
  return value.ok && !value.missing && value.rawHash === publication.rawHash
    && ['dev', 'ino', 'size', 'mtimeNs'].every((key) => value.identity[key] === publication.identity[key]);
}

function cleanupPublication(root, publication, hostRoot) {
  const absolute = (file) => hostRoot ? path.join(hostRoot, file.slice('.openfsn/aiaudit/'.length)) : path.resolve(root, file);
  const proof = absolute(publication.proofFile);
  const temporary = absolute(publication.temporaryFile);
  try {
    // 仅当两个已绑定路径确实共同拥有两条链接时，允许清理发布窗口中的双链接对象。
    for (const file of [proof, temporary]) {
      const current = inspect(file, root);
      if (!current.ok) return { ok: false, code: 'transaction-publication-path-unsafe' };
      if (current.missing) continue;
      if (!owned(current, publication)) {
        if (file === temporary) return { ok: false, code: 'transaction-publication-cas-conflict' };
        continue;
      }
      if (current.identity.nlink === '2') {
        const other = inspect(file === proof ? temporary : proof, root);
        if (!owned(other, publication) || other.identity.nlink !== '2') return { ok: false, code: 'transaction-publication-link-conflict' };
      } else if (current.identity.nlink !== '1') return { ok: false, code: 'transaction-publication-link-conflict' };
      const check = inspect(file, root);
      if (!owned(check, publication) || check.identity.nlink !== current.identity.nlink) return { ok: false, code: 'transaction-publication-cas-conflict' };
      fs.rmSync(file);
    }
    return { ok: true, recovered: true };
  } catch { return { ok: false, code: 'transaction-publication-cleanup-failed' }; }
}

function publishProof(hostRoot, opId, text, options, helpers) {
  const proofFile = `.openfsn/aiaudit/doc-ops/${opId}.json`;
  const file = path.join(hostRoot, 'doc-ops', `${opId}.json`);
  let publication;
  const publish = (beforePublication) => {
    const written = helpers.writeTextAtomically(file, text, { create: true, beforeCommit(context) {
      const checked = options.beforeCommit?.(context);
      if (checked === false || checked?.ok === false || checked?.then) return checked?.then ? { ok: false, code: 'doc-transaction-hook-invalid' } : checked;
      const stat = fs.lstatSync(context.temporaryPath, { bigint: true });
      publication = { proofFile, temporaryFile: `${proofFile}${context.temporaryPath.slice(file.length)}`,
        identity: { dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size), nlink: String(stat.nlink), mtimeNs: String(stat.mtimeNs) },
        rawHash: `sha256:${crypto.createHash('sha256').update(text, 'utf8').digest('hex')}` };
      beforePublication(publication);
      return { ok: true };
    } });
    if (written.ok) return written.createdIdentity;
    const cleaned = publication ? cleanupPublication(hostRoot, publication, hostRoot) : { ok: true };
    throw Object.assign(new Error('新 doc-op 独占创建失败。'), { code: written.code, ...(written.createdIdentity ? { createdIdentity: written.createdIdentity } : {}), ...(!cleaned.ok ? { recoveryRequired: true } : {}) });
  };
  if (typeof options.beforePublication === 'function') return publish(options.beforePublication);
  const dir = helpers.resolveFixedStore(hostRoot, 'doc-transactions', true);
  const id = `doctx_${crypto.randomBytes(8).toString('hex')}`;
  const journalPath = path.join(dir, `${id}.json`);
  const journal = { schema: 'ProofPublicationJournalV1', schemaVersion: 1, id, state: 'prepared', proofFile, createdAt: new Date().toISOString() };
  const result = withManagedLock(dir, `${id}_publication`, () => {
    try {
      const identity = publish((record) => {
        journal.proofPublication = record;
        if (!helpers.writeJsonAtomically(journalPath, journal).ok) throw Object.assign(new Error('proof 发布登记失败。'), { code: 'doc-transaction-journal-failed' });
      });
      journal.state = 'committed';
      if (!helpers.writeJsonAtomically(journalPath, journal).ok) {
        const cleanup = cleanupPublication(hostRoot, publication, hostRoot);
        throw Object.assign(new Error('proof 提交登记失败。'), { code: 'doc-transaction-journal-failed', recoveryRequired: !cleanup.ok });
      }
      try { fs.rmSync(journalPath); }
      catch { throw Object.assign(new Error('proof 已提交，恢复日志尚未清理。'), { code: 'doc-transaction-journal-failed', recoveryRequired: true }); }
      return { ok: true, identity };
    } catch (error) {
      if (!error.recoveryRequired) try { fs.rmSync(journalPath, { force: true }); } catch { error.recoveryRequired = true; }
      return { ok: false, error };
    }
  });
  if (result.error) throw result.error;
  if (!result.ok) throw Object.assign(new Error('proof 发布锁不可用。'), { code: result.code });
  return result.identity;
}

function validatePublicationJournal(journal, id) {
  return exact(journal, ['schema', 'schemaVersion', 'id', 'state', 'proofFile', 'createdAt', 'proofPublication'])
    && journal.schema === 'ProofPublicationJournalV1' && journal.schemaVersion === 1 && journal.id === id
    && /^doctx_[a-f0-9]{16}$/.test(id) && ['prepared', 'committed'].includes(journal.state)
    && Number.isFinite(Date.parse(journal.createdAt)) && validPublication(journal.proofPublication, journal.proofFile)
    ? { ok: true } : { ok: false, code: 'transaction-schema-invalid' };
}

function recoverPublicationJournal(root, journal, helpers) {
  return withManagedLock(helpers.journalDir, `${journal.id}_publication`, () => {
    const loaded = helpers.readStrictJsonFile(helpers.journalPath, helpers.journalDir, 'transaction');
    if (!loaded.ok) return loaded;
    const valid = validatePublicationJournal(loaded.value, journal.id);
    if (!valid.ok) return valid;
    const record = loaded.value.proofPublication;
    const proof = inspect(path.resolve(root, record.proofFile), root);
    const temporary = inspect(path.resolve(root, record.temporaryFile), root);
    const committed = owned(proof, record) && proof.identity.nlink === '1' && temporary.ok && temporary.missing;
    const result = committed ? { ok: true, recovered: true }
      : loaded.value.state === 'prepared' ? cleanupPublication(root, record)
        : { ok: false, code: 'transaction-publication-cas-conflict' };
    if (result.ok) fs.rmSync(helpers.journalPath);
    return result;
  });
}

module.exports = { publishProof, writeTransactionProof, recoveryFailure, finishFailure, finishSuccess, validPublication, cleanupPublication, validatePublicationJournal, recoverPublicationJournal };
