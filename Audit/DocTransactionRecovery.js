// @aiep doc-command-safety-efficiency-remediation-plan#feature/doc-transaction-recovery
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { resolveSafeDocWriteTarget } = require('./DocManagedBoundary.js');
const { parseStrictJson, verifyDocMigrationProof } = require('./DocMigrationOrigin.js');
const { readDocMigrationSource } = require('./DocMigrationOriginSource.js');
const { recoverDocBatchWriteTransaction } = require('./DocBatchWriteTransaction.js');
const { sameDocFileIdentity } = require('./DocFileIdentity.js');

const DOC_TRANSACTION_DIR = 'doc-transactions';
const TRANSACTION_SCHEMA = 'TransactionJournalV1';
const TRANSACTION_OPERATIONS = new Set(['doc.create', 'doc.update', 'doc.split-section', 'doc.archive', 'doc.proof.refresh', 'doc.history.adopt.apply', 'doc.index.recovery.apply']);
const BATCH_OPERATION = 'doc.index.recovery.apply';
const BATCH_KIND = 'write-batch';
const PROOF_WRITE_OPERATION = 'doc.operation-proof.write';

function recoverDocWriteTransactions(options = {}, helpers = {}) {
  let dir;
  try { dir = helpers.resolveFixedStore(options.hostRoot, DOC_TRANSACTION_DIR, false); } catch { return { ok: true, recovered: 0 }; }
  const repoRoot = realpath(path.resolve(options.repoRoot));
  const initializations = require('./DocSingleWriteRecovery.js').recoverSingleInitializations(repoRoot, dir, { ...helpers, hostRoot: options.hostRoot });
  let recovered = initializations.recovered;
  let rejected = initializations.errors.length;
  const errors = [...initializations.errors];
  for (const name of fs.readdirSync(dir)) {
    if (!/^doctx_[a-f0-9]{8,32}\.json$/.test(name)) continue;
    const loaded = helpers.readStrictJsonFile(path.join(dir, name), dir, 'transaction');
    if (!loaded.ok) { rejected += 1; errors.push({ journal: name, code: loaded.code }); continue; }
    const journal = loaded.value;
    const journalHelpers = { ...helpers, hostRoot: options.hostRoot, journalDir: dir, journalPath: path.join(dir, name) };
    if (journal.schema === 'ProofPublicationJournalV1') {
      const publication = require('./DocProofPublication.js');
      const valid = publication.validatePublicationJournal(journal, name.slice(0, -5));
      const result = valid.ok ? publication.recoverPublicationJournal(repoRoot, journal, journalHelpers) : valid;
      if (!result.ok) { rejected += 1; errors.push({ journal: name, code: result.code }); }
      else if (result.recovered) recovered += 1;
      continue;
    }
    if (journal.schema === 'TransactionJournalV2') {
      const single = require('./DocSingleWriteRecovery.js');
      const valid = single.validateSingleJournal(journal, name.slice(0, -5), journalHelpers);
      const result = valid.ok ? single.recoverSingleDocJournal(repoRoot, journal, journalHelpers) : valid;
      if (!result.ok) { rejected += 1; errors.push({ journal: name, code: result.code }); }
      else if (result.recovered) recovered += 1;
      continue;
    }
    const valid = validateTransactionJournal(journal, name.slice(0, -5), journalHelpers);
    if (!valid.ok) { rejected += 1; errors.push({ journal: name, code: valid.code }); continue; }
    const recover = () => {
      if (!fs.existsSync(journalHelpers.journalPath)) return { ok: true, recovered: false };
      const current = helpers.readStrictJsonFile(journalHelpers.journalPath, dir, 'transaction');
      const currentValid = current.ok ? validateTransactionJournal(current.value, name.slice(0, -5), journalHelpers) : current;
      return currentValid.ok ? recoverTransactionJournal(repoRoot, current.value, journalHelpers) : currentValid;
    };
    const result = ['write', 'archive', 'proof'].includes(journal.kind)
      ? require('./DocManagedWriteLock.js').withDocWriteLock({ repoRoot, hostRoot: options.hostRoot, file: journal.kind === 'archive' ? journal.sourceFile : journal.file }, recover) : recover();
    if (!result.ok) { rejected += 1; errors.push({ journal: name, code: result.code }); continue; }
    if (result.recovered) recovered += 1;
    if (journal.kind !== 'write-batch') fs.rmSync(path.join(dir, name), { force: true });
  }
  return { ok: rejected === 0, recovered, rejected, errors, ...(rejected ? { recoveryRequired: true } : {}) };
}

function validateTransactionJournal(journal, expectedId, helpers = {}) {
  if (!journal || typeof journal !== 'object' || Array.isArray(journal) || journal.schema !== TRANSACTION_SCHEMA || journal.schemaVersion !== 1 || journal.id !== expectedId) return { ok: false, code: 'transaction-schema-invalid' };
  if (Object.hasOwn(journal, 'proofPublication')) {
    if (!['write', 'archive', 'proof', 'history-adoption'].includes(journal.kind)
      || !require('./DocProofPublication.js').validPublication(journal.proofPublication, journal.proofFile)) return { ok: false, code: 'transaction-schema-invalid' };
    journal = { ...journal }; delete journal.proofPublication;
  }
  if (!TRANSACTION_OPERATIONS.has(journal.operation) || !['write', 'archive', 'proof', 'history-adoption', 'write-batch'].includes(journal.kind)) return { ok: false, code: 'transaction-schema-invalid' };
  if (!Number.isFinite(Date.parse(String(journal.createdAt || '')))) return { ok: false, code: 'transaction-schema-invalid' };
  if (journal.kind === BATCH_KIND) return validateDocBatchWriteJournal(journal, expectedId, helpers);
  if (!['prepared', 'target-written'].includes(journal.state)) return { ok: false, code: 'transaction-schema-invalid' };
  if (journal.kind === 'history-adoption') return validateHistoryAdoptionJournal(journal);
  if (!isSafeDocPath(journal.file) || !isFixedProofPath(journal.proofFile)) return { ok: false, code: 'transaction-path-invalid' };
  if (journal.kind === 'write') {
    if (!hasExactKeys(journal, ['schema', 'schemaVersion', 'id', 'kind', 'operation', 'state', 'file', 'proofFile', 'beforeText', 'afterText', 'beforeHash', 'afterHash', 'targetIdentity', 'createdAt'])) return { ok: false, code: 'transaction-schema-invalid' };
    if (!['doc.create', 'doc.update', 'doc.split-section'].includes(journal.operation)) return { ok: false, code: 'transaction-operation-invalid' };
    if (typeof journal.afterText !== 'string' || !isManagedMarkdownText(journal.afterText) || journal.afterHash !== hashText(journal.afterText)) return { ok: false, code: 'transaction-schema-invalid' };
    if (journal.operation === 'doc.create') {
      if (journal.beforeText !== null || journal.beforeHash !== null) return { ok: false, code: 'transaction-schema-invalid' };
    } else if (typeof journal.beforeText !== 'string' || !isManagedMarkdownText(journal.beforeText) || journal.beforeHash !== hashText(journal.beforeText)) return { ok: false, code: 'transaction-schema-invalid' };
    if (journal.targetIdentity !== null && !isFileIdentity(journal.targetIdentity)) return { ok: false, code: 'transaction-identity-invalid' };
    return { ok: true };
  }
  if (journal.kind === 'archive') {
    if (!hasExactKeys(journal, ['schema', 'schemaVersion', 'id', 'kind', 'operation', 'state', 'sourceFile', 'file', 'proofFile', 'sourceHash', 'sourceIdentity', 'createdAt'])) return { ok: false, code: 'transaction-schema-invalid' };
    if (journal.operation !== 'doc.archive' || !isSafeDocPath(journal.sourceFile) || !isFixedArchivePath(journal.file, journal.sourceFile) || !/^sha256:[a-f0-9]{64}$/.test(String(journal.sourceHash || '')) || !isFileIdentity(journal.sourceIdentity)) return { ok: false, code: 'transaction-schema-invalid' };
    return { ok: true };
  }
  if (!hasExactKeys(journal, ['schema', 'schemaVersion', 'id', 'kind', 'operation', 'state', 'file', 'proofFile', 'createdAt'])) return { ok: false, code: 'transaction-schema-invalid' };
  return journal.operation === 'doc.proof.refresh' && journal.state === 'prepared'
    ? { ok: true }
    : { ok: false, code: 'transaction-schema-invalid' };
}

function validateDocBatchWriteJournal(journal, expectedId, helpers = {}) {
  if (!journal
    || !hasExactKeys(journal, ['schema', 'schemaVersion', 'id', 'kind', 'operation', 'state', 'rootOpId', 'rootIdentity', 'writes', 'proofs', 'parents', 'createdAt'])
    || journal.schema !== TRANSACTION_SCHEMA
    || journal.schemaVersion !== 1
    || journal.id !== expectedId
    || !/^doctx_[a-f0-9]{8,32}$/.test(String(journal.id || ''))
    || journal.kind !== BATCH_KIND
    || journal.operation !== BATCH_OPERATION
    || !['prepared', 'committed'].includes(journal.state)
    || !/^docop_[A-Za-z0-9_-]+$/.test(String(journal.rootOpId || ''))
    || !isBatchDirectoryIdentity(journal.rootIdentity)
    || !Number.isFinite(Date.parse(String(journal.createdAt || '')))
    || !Array.isArray(journal.writes)
    || journal.writes.length < 1
    || !Array.isArray(journal.proofs)
    || journal.proofs.length !== journal.writes.length + 1
    || !Array.isArray(journal.parents)) return { ok: false, code: 'transaction-schema-invalid' };

  const files = new Set();
  for (let index = 0; index < journal.writes.length; index += 1) {
    const item = journal.writes[index];
    if (!validateDocBatchJournalItem(item, helpers, false)
      || item.operation !== (index === 0 ? 'doc.update' : 'doc.create')
      || item.opId !== null
      || item.beforeExists !== (index === 0)
      || files.has(item.file)) return { ok: false, code: 'transaction-schema-invalid' };
    files.add(item.file);
  }
  for (let index = 0; index < journal.proofs.length; index += 1) {
    const item = journal.proofs[index];
    const root = index === journal.proofs.length - 1;
    const payload = decodeBatchProof(Buffer.from(item?.afterBase64 || '', 'base64'), helpers);
    const write = journal.writes[index];
    if (!validateDocBatchJournalItem(item, helpers, true)
      || item.operation !== PROOF_WRITE_OPERATION
      || item.beforeExists !== false
      || !/^docop_[A-Za-z0-9_-]+$/.test(String(item.opId || ''))
      || item.file !== '.openfsn/aiaudit/doc-ops/' + item.opId + '.json'
      || (root ? item.opId !== journal.rootOpId : item.opId === journal.rootOpId)
      || !payload.ok
      || payload.value.opId !== item.opId
      || (root
        ? payload.value.operation !== BATCH_OPERATION || payload.value.file !== ''
          || !validateDocBatchRootProof(payload.value, journal.rootOpId, journal.writes, journal.proofs.slice(0, -1), helpers)
        : payload.value.operation !== (write.operation === 'doc.update' ? 'doc.update.apply' : 'doc.create.apply')
          || payload.value.file !== write.file
          || payload.value.recoveryRootOpId !== journal.rootOpId
          || payload.value.targetOrdinal !== index
          || payload.value.beforeHash !== write.beforeRawSha256
          || payload.value.afterHash !== write.afterRawSha256)
      || files.has(item.file)) return { ok: false, code: 'transaction-schema-invalid' };
    files.add(item.file);
  }
  if (journal.proofs.at(-1).opId !== journal.rootOpId) return { ok: false, code: 'transaction-schema-invalid' };

  let previousDepth = -1;
  let previousPath = '';
  const parentPaths = new Set();
  for (const parent of journal.parents) {
    if (!hasExactKeys(parent, ['path', 'expectedExists', 'expectedIdentity', 'createdIdentity'])
      || !isBatchRelativePath(parent.path)
      || typeof parent.expectedExists !== 'boolean'
      || (parent.expectedExists
        ? !isBatchDirectoryIdentity(parent.expectedIdentity) || parent.createdIdentity !== null
        : parent.expectedIdentity !== null)
      || (parent.createdIdentity !== null && !isBatchDirectoryIdentity(parent.createdIdentity))) return { ok: false, code: 'transaction-schema-invalid' };
    const currentDepth = parent.path.split('/').length;
    if (parentPaths.has(parent.path) || currentDepth < previousDepth
      || (currentDepth === previousDepth && parent.path.localeCompare(previousPath) < 0)) return { ok: false, code: 'transaction-schema-invalid' };
    parentPaths.add(parent.path);
    previousDepth = currentDepth;
    previousPath = parent.path;
  }
  const requiredParents = new Set();
  for (const item of journal.writes.concat(journal.proofs)) {
    let relative = '';
    for (const part of item.file.split('/').slice(0, -1)) {
      relative = relative ? relative + '/' + part : part;
      requiredParents.add(relative);
    }
  }
  if (requiredParents.size !== parentPaths.size || [...requiredParents].some((parent) => !parentPaths.has(parent))) {
    return { ok: false, code: 'transaction-schema-invalid' };
  }
  if (journal.state === 'committed' && journal.writes.concat(journal.proofs).some((item) => item.phase !== 'written')) {
    return { ok: false, code: 'transaction-schema-invalid' };
  }
  if (Buffer.byteLength(JSON.stringify(journal, null, 2) + '\n', 'utf8') > helpers.maxJournalBytes) {
    return { ok: false, code: 'transaction-too-large' };
  }
  return { ok: true };
}

function validateDocBatchRootProof(root, rootOpId, writes, memberProofs, helpers) {
  const capsule = root?.sourceCapsule;
  if (!root || root.recoverySchema !== 'DocIndexRecoveryProofV1'
    || root.operation !== BATCH_OPERATION || root.opId !== rootOpId || root.file !== ''
    || root.gitProvenance !== false || root.indexFile !== writes[0]?.file
    || !/^[a-f0-9]{64}$/.test(String(root.manifestRawSha256 || ''))
    || !Array.isArray(root.targets) || root.targets.length !== writes.length
    || !Array.isArray(root.sources) || !Array.isArray(root.recordMap) || root.recordMap.length === 0
    || !capsule || !hasExactKeys(capsule, ['schema', 'encoding', 'rawSha256', 'byteLength', 'bytesBase64'])
    || capsule.schema !== 'DocSourceCapsuleV1' || capsule.encoding !== 'deflate-raw-base64'
    || !/^[a-f0-9]{64}$/.test(String(capsule.rawSha256 || ''))
    || !Number.isInteger(capsule.byteLength) || capsule.byteLength < 1 || capsule.byteLength > 40960
    || typeof capsule.bytesBase64 !== 'string') return false;

  let semantic;
  try {
    semantic = require('./DocIndexRecoveryOrigin.js').verifyDocIndexRecoveryRootProof(root, helpers.repoRoot);
  } catch { return false; }
  if (!semantic?.ok) return false;

  const compressed = Buffer.from(capsule.bytesBase64, 'base64');
  if (!compressed.length || compressed.toString('base64') !== capsule.bytesBase64) return false;
  let sourceIndexBytes;
  try { sourceIndexBytes = zlib.inflateRawSync(compressed, { maxOutputLength: 40960 }); }
  catch { return false; }
  const indexBefore = batchBeforeBytes(writes[0]);
  if (sourceIndexBytes.length !== capsule.byteLength
    || hashRawBytes(sourceIndexBytes).slice(7) !== capsule.rawSha256
    || !indexBefore || !sourceIndexBytes.equals(indexBefore)) return false;

  let currentIndexSources = 0;
  for (const source of root.sources) {
    if (source?.kind === 'current-index-span') {
      currentIndexSources += 1;
      if (!hasExactKeys(source, ['kind', 'path', 'rawSha256'])
        || source.path !== root.indexFile || source.rawSha256 !== capsule.rawSha256) return false;
    } else if (source?.kind === 'git-blob-span') {
      if (!hasExactKeys(source, ['kind', 'commit', 'path', 'blobOid', 'rawSha256'])
        || !/^[a-f0-9]{40,64}$/.test(String(source.commit || ''))
        || !helpers.isSafeDocPath?.(source.path)
        || !/^[a-f0-9]{40,64}$/.test(String(source.blobOid || ''))
        || !/^[a-f0-9]{64}$/.test(String(source.rawSha256 || ''))) return false;
    } else return false;
  }
  if (currentIndexSources !== 1) return false;

  const destinations = [];
  const destinationSet = new Set();
  const units = new Set();
  for (let ordinal = 0; ordinal < root.recordMap.length; ordinal += 1) {
    const item = root.recordMap[ordinal];
    if (!hasExactKeys(item, ['unitKey', 'sourceSpan', 'ordinal', 'destination'])
      || typeof item.unitKey !== 'string' || !item.unitKey || units.has(item.unitKey)
      || item.ordinal !== ordinal
      || !hasExactKeys(item.sourceSpan, ['sourceIndex', 'byteStart', 'byteEnd'])
      || !Number.isInteger(item.sourceSpan.sourceIndex) || item.sourceSpan.sourceIndex < 0 || item.sourceSpan.sourceIndex >= root.sources.length
      || !Number.isSafeInteger(item.sourceSpan.byteStart) || item.sourceSpan.byteStart < 0
      || !Number.isSafeInteger(item.sourceSpan.byteEnd) || item.sourceSpan.byteEnd <= item.sourceSpan.byteStart
      || !hasExactKeys(item.destination, ['shardPath', 'recordId', 'recordOrdinal'])
      || !helpers.isSafeDocPath?.(item.destination.shardPath)
      || !((typeof item.destination.recordId === 'string' && item.destination.recordId
        && Number.isInteger(item.destination.recordOrdinal) && item.destination.recordOrdinal >= 0)
        || (item.destination.recordId === null && item.destination.recordOrdinal === null))) return false;
    units.add(item.unitKey);
    if (!destinationSet.has(item.destination.shardPath)) {
      destinations.push(item.destination.shardPath);
      destinationSet.add(item.destination.shardPath);
    }
  }
  const created = writes.slice(1).map((write) => write.file);
  if (destinations.length !== created.length || destinations.some((file, index) => file !== created[index])) return false;

  for (let index = 0; index < writes.length; index += 1) {
    const write = writes[index];
    const member = memberProofs[index];
    const target = root.targets[index];
    const beforeBytes = batchBeforeBytes(write);
    const afterBytes = batchAfterBytes(write);
    const operation = write.operation === 'doc.update' ? 'doc.update.apply' : 'doc.create.apply';
    if (!hasExactKeys(target, ['file', 'operation', 'beforeHash', 'afterHash', 'proofFile', 'memberOpId', 'created'])
      || target.file !== write.file || target.operation !== operation
      || target.beforeHash !== (beforeBytes ? hashRawBytes(beforeBytes) : null)
      || target.afterHash !== hashRawBytes(afterBytes)
      || target.proofFile !== member.file || target.memberOpId !== member.opId
      || target.created !== !write.beforeExists) return false;
  }
  return true;
}

function batchBeforeBytes(item) {
  if (Buffer.isBuffer(item?.beforeBytes)) return item.beforeBytes;
  return item?.beforeExists && typeof item.beforeBase64 === 'string'
    ? Buffer.from(item.beforeBase64, 'base64')
    : null;
}

function batchAfterBytes(item) {
  return Buffer.isBuffer(item?.afterBytes) ? item.afterBytes : Buffer.from(item?.afterBase64 || '', 'base64');
}

function validateDocBatchJournalItem(item, helpers, proof) {
  if (!item || !hasExactKeys(item, [
    'file', 'operation', 'opId', 'beforeExists', 'beforeBase64', 'beforeLength', 'beforeRawSha256',
    'beforeIdentity', 'afterBase64', 'afterLength', 'afterRawSha256', 'afterIdentity', 'temporaryFile',
    'rollbackIdentity', 'rollbackTemporaryFile', 'phase',
  ]) || !(proof ? helpers.isFixedProofPath?.(item.file) : helpers.isSafeDocPath?.(item.file))) return false;
  if (typeof item.beforeExists !== 'boolean'
    || !['pending', 'writing', 'written', 'restoring', 'restored'].includes(item.phase)
    || !validBatchBytes(item.afterBase64, item.afterLength, item.afterRawSha256)
    || (item.afterIdentity !== null && !isFileIdentity(item.afterIdentity))
    || (item.rollbackIdentity !== null && !isFileIdentity(item.rollbackIdentity))
    || !validBatchTemporaryPath(item.file, item.temporaryFile)
    || !validBatchTemporaryPath(item.file, item.rollbackTemporaryFile)
    || (item.temporaryFile && item.rollbackTemporaryFile)) return false;
  if (item.phase === 'pending' && (item.afterIdentity !== null || item.temporaryFile !== null
    || item.rollbackIdentity !== null || item.rollbackTemporaryFile !== null)) return false;
  if (['writing', 'written'].includes(item.phase) && (!item.afterIdentity || item.afterIdentity.nlink !== '1')) return false;
  if (item.phase === 'writing' && !item.temporaryFile) return false;
  if (item.phase === 'written' && item.temporaryFile !== null) return false;
  if (item.phase === 'restoring' && item.beforeExists && (!item.rollbackIdentity || !item.rollbackTemporaryFile)) return false;
  if (item.phase === 'restored' && (item.temporaryFile !== null || item.rollbackTemporaryFile !== null)) return false;
  if (item.beforeExists) {
    if (!validBatchBytes(item.beforeBase64, item.beforeLength, item.beforeRawSha256)
      || !isFileIdentity(item.beforeIdentity) || item.beforeIdentity.nlink !== '1') return false;
  } else if (item.beforeBase64 !== null || item.beforeLength !== null || item.beforeRawSha256 !== null || item.beforeIdentity !== null) {
    return false;
  }
  if (proof) {
    const payload = decodeBatchProof(Buffer.from(item.afterBase64, 'base64'), helpers);
    if (!payload.ok || payload.value.opId !== item.opId) return false;
  } else {
    if (!decodeBatchManagedBytes(Buffer.from(item.afterBase64, 'base64'), helpers).ok) return false;
    if (item.beforeExists && !decodeBatchManagedBytes(Buffer.from(item.beforeBase64, 'base64'), helpers).ok) return false;
  }
  return true;
}

function decodeBatchManagedBytes(bytes, helpers) {
  const text = bytes.toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes) && helpers.isManagedMarkdownText(text) ? { ok: true } : { ok: false };
}

function decodeBatchProof(bytes, helpers) {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes) || text.startsWith('\uFEFF')) return { ok: false };
  let value;
  try { value = JSON.parse(text); } catch { return { ok: false }; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false };
  try {
    if (!Buffer.from(JSON.stringify(helpers.buildDocOperationProof(value), null, 2) + '\n', 'utf8').equals(bytes)) return { ok: false };
  } catch { return { ok: false }; }
  return { ok: true, value };
}

function validBatchBytes(encoded, length, hash) {
  if (typeof encoded !== 'string' || !Number.isSafeInteger(length) || length < 0 || !/^sha256:[a-f0-9]{64}$/.test(String(hash || ''))) return false;
  const bytes = Buffer.from(encoded, 'base64');
  return bytes.length === length && bytes.toString('base64') === encoded && hashRawBytes(bytes) === hash;
}

function isBatchDirectoryIdentity(value) {
  return Boolean(value && typeof value === 'object' && hasExactKeys(value, ['dev', 'ino'])
    && /^\d+$/.test(String(value.dev || '')) && /^\d+$/.test(String(value.ino || '')));
}

function isBatchRelativePath(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
    && !value.includes('\\') && !value.includes('\0') && !path.posix.isAbsolute(value)
    && value.split('/').every((part) => part && part !== '.' && part !== '..');
}

function validBatchTemporaryPath(file, value) {
  return value === null || (typeof value === 'string' && value.startsWith(file + '.tmp-') && isBatchRelativePath(value));
}

function validateHistoryAdoptionJournal(journal) {
  if (!hasExactKeys(journal, ['schema', 'schemaVersion', 'id', 'kind', 'operation', 'state', 'proofFile', 'proofHash', 'targets', 'createdAt'])
    || journal.operation !== 'doc.history.adopt.apply'
    || journal.state !== 'prepared'
    || !isFixedProofPath(journal.proofFile)
    || !/^docop_[A-Za-z0-9_-]+\.json$/.test(path.posix.basename(String(journal.proofFile)))
    || !/^sha256:[a-f0-9]{64}$/.test(String(journal.proofHash || ''))
    || !Array.isArray(journal.targets)
    || journal.targets.length === 0) return { ok: false, code: 'transaction-schema-invalid' };
  const files = new Set();
  for (const target of journal.targets) {
    if (!hasExactKeys(target, ['file', 'rawHash', 'identity'])
      || !isSafeDocPath(target.file)
      || !/^sha256:[a-f0-9]{64}$/.test(String(target.rawHash || ''))
      || !isFileIdentity(target.identity)
      || target.identity.nlink !== '1'
      || files.has(target.file)) return { ok: false, code: 'transaction-schema-invalid' };
    files.add(target.file);
  }
  return { ok: true };
}

function recoverTransactionJournal(repoRoot, journal, helpers) {
  if (journal.proofPublication) {
    const cleanup = require('./DocProofPublication.js').cleanupPublication(repoRoot, journal.proofPublication);
    if (!cleanup.ok || journal.kind === 'proof') return cleanup;
  }
  if (journal.kind === 'write-batch') {
    try { return recoverDocBatchWriteTransaction(repoRoot, journal, helpers); }
    catch (error) { return { ok: false, code: error?.code || 'transaction-recovery-failed' }; }
  }
  if (journal.kind === 'history-adoption') return recoverHistoryAdoptionJournal(repoRoot, journal);
  if (journal.kind === 'write') {
    const targetExists = fs.existsSync(path.join(repoRoot, ...journal.file.split('/')));
    if (!targetExists) {
      return (journal.state === 'prepared' || journal.proofPublication) && journal.operation === 'doc.create' ? { ok: true, recovered: false } : { ok: false, code: 'transaction-target-missing' };
    }
    const safe = resolveSafeDocWriteTarget({ root: repoRoot, file: journal.file, create: false });
    if (!safe.ok) return { ok: false, code: 'transaction-target-unsafe' };
    const current = fs.readFileSync(safe.absolute, 'utf8');
    if (!isManagedMarkdownText(current)) return { ok: false, code: 'transaction-target-unmanaged' };
    if (journal.proofPublication && current === journal.beforeText) return { ok: true, recovered: true };
    if (journal.state === 'prepared') {
      return current === journal.beforeText ? { ok: true, recovered: false } : { ok: false, code: 'transaction-state-ambiguous' };
    }
    if (current !== journal.afterText || !sameFileIdentity(captureFileIdentity(safe.absolute), journal.targetIdentity)) return { ok: false, code: 'transaction-cas-conflict' };
    const rollback = rollbackWriteTarget(safe.absolute, journal.beforeText, helpers.writeTextAtomically);
    return rollback.ok ? { ok: true, recovered: true } : { ok: false, code: 'transaction-rollback-failed' };
  }
  if (journal.kind === 'archive') {
    const sourceAbs = path.join(repoRoot, ...journal.sourceFile.split('/'));
    const archive = resolveSafeDocWriteTarget({ root: repoRoot, file: journal.file, create: false });
    if (fs.existsSync(sourceAbs) && !archive.ok && (journal.state === 'prepared' || journal.proofPublication)) {
      const source = resolveSafeDocWriteTarget({ root: repoRoot, file: journal.sourceFile, create: false });
      if (!source.ok || !isManagedMarkdownText(fs.readFileSync(source.absolute, 'utf8')) || !sameFileIdentity(captureFileIdentity(source.absolute), journal.sourceIdentity)) return { ok: false, code: 'transaction-source-unsafe' };
      return { ok: true, recovered: false };
    }
    if (fs.existsSync(sourceAbs) || !archive.ok) return { ok: false, code: 'transaction-archive-state-invalid' };
    const archiveText = fs.readFileSync(archive.absolute, 'utf8');
    if (!isManagedMarkdownText(archiveText) || hashText(archiveText) !== journal.sourceHash || !sameFileIdentity(captureFileIdentity(archive.absolute), journal.sourceIdentity)) return { ok: false, code: 'transaction-archive-identity-conflict' };
    const missing = resolveSafeMissingDocTarget(repoRoot, journal.sourceFile);
    if (!missing.ok) return { ok: false, code: missing.code };
    try { fs.renameSync(archive.absolute, missing.absolute); return { ok: true, recovered: true }; }
    catch { return { ok: false, code: 'transaction-rollback-failed' }; }
  }
  const target = resolveSafeDocWriteTarget({ root: repoRoot, file: journal.file, create: false });
  if (!target.ok || !isManagedMarkdownText(fs.readFileSync(target.absolute, 'utf8'))) return { ok: false, code: 'transaction-target-unmanaged' };
  return validateExistingProofPath(repoRoot, journal.proofFile)
    ? { ok: true, recovered: false }
    : { ok: false, code: 'transaction-proof-missing' };
}

function recoverHistoryAdoptionJournal(repoRoot, journal) {
  for (const item of journal.targets) {
    const target = resolveSafeDocWriteTarget({ root: repoRoot, file: item.file, create: false });
    if (!target.ok) return { ok: false, code: 'transaction-target-unsafe' };
    const current = readStableTarget(target.absolute, repoRoot);
    if (!current.ok) return current;
    if (!sameFileIdentity(current.identity, item.identity) || current.rawHash !== item.rawHash) return { ok: false, code: 'transaction-cas-conflict' };
    if (!isManagedMarkdownText(current.bytes.toString('utf8')) || !Buffer.from(current.bytes.toString('utf8'), 'utf8').equals(current.bytes)) return { ok: false, code: 'transaction-target-unmanaged' };
  }
  const proof = readAdoptionProof(repoRoot, journal.proofFile);
  if (!proof.ok && proof.code !== 'transaction-proof-missing') return proof;
  if (proof.ok) {
    if (proof.rawHash !== journal.proofHash) return { ok: false, code: 'transaction-proof-hash-mismatch' };
    if (proof.payload.targets.length !== journal.targets.length
      || proof.payload.targets.some((item, index) => item.file !== journal.targets[index].file
        || item.initialRawHash !== journal.targets[index].rawHash
        || !sameFileIdentity(item.identity, journal.targets[index].identity))) return { ok: false, code: 'transaction-proof-target-mismatch' };
  }
  return { ok: true, recovered: false };
}

function readStableTarget(file, repoRoot, maxBytes = Number.MAX_SAFE_INTEGER, maxLinks = 1) {
  let fd;
  try {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || ![1, 2].includes(maxLinks)) return { ok: false, code: 'transaction-target-unsafe' };
    const pre = fs.lstatSync(file, { bigint: true });
    if (!pre.isFile() || pre.isSymbolicLink() || pre.nlink < 1n || pre.nlink > BigInt(maxLinks) || !isInside(realpath(repoRoot), realpath(file))) return { ok: false, code: 'transaction-target-unsafe' };
    fd = fs.openSync(file, fs.constants.O_RDONLY | Number(fs.constants.O_NOFOLLOW || 0));
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink < 1n || before.nlink > BigInt(maxLinks) || before.size > BigInt(maxBytes)) return { ok: false, code: 'transaction-target-unsafe' };
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) break;
      offset += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    const post = fs.lstatSync(file, { bigint: true });
    if (offset !== bytes.length || after.nlink > BigInt(maxLinks) || post.nlink > BigInt(maxLinks)
      || !sameDocFileIdentity(pre, post) || !sameDocFileIdentity(before, after)
      || !sameDocFileIdentity(after, post, { crossStatApis: true })) return { ok: false, code: 'transaction-target-read-race' };
    return { ok: true, bytes, identity: identityFromStat(post), rawHash: hashRawBytes(bytes) };
  } catch {
    return { ok: false, code: 'transaction-target-unsafe' };
  } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

function readAdoptionProof(repoRoot, proofFile) {
  let fd;
  try {
    if (!isFixedProofPath(proofFile)) return { ok: false, code: 'transaction-proof-path-invalid' };
    const root = realpath(repoRoot);
    const parts = proofFile.split('/');
    let current = root;
    for (const part of parts.slice(0, -1)) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink() || !isInside(root, realpath(current))) return { ok: false, code: 'transaction-proof-path-invalid' };
    }
    const file = path.join(current, parts.at(-1));
    const pre = fs.lstatSync(file, { bigint: true });
    if (!pre.isFile() || pre.isSymbolicLink() || pre.nlink !== 1n || !isInside(root, realpath(file))) return { ok: false, code: 'transaction-proof-path-invalid' };
    fd = fs.openSync(file, fs.constants.O_RDONLY | Number(fs.constants.O_NOFOLLOW || 0));
    const before = fs.fstatSync(fd, { bigint: true });
    if (before.size > 1024n * 1024n) return { ok: false, code: 'transaction-proof-invalid' };
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) break;
      offset += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    const post = fs.lstatSync(file, { bigint: true });
    if (offset !== bytes.length || !sameDocFileIdentity(pre, post) || !sameDocFileIdentity(before, after)
      || !sameDocFileIdentity(after, post, { crossStatApis: true })) return { ok: false, code: 'transaction-proof-read-race' };
    const decoded = bytes.toString('utf8');
    if (!Buffer.from(decoded, 'utf8').equals(bytes) || decoded.startsWith('\uFEFF')) return { ok: false, code: 'transaction-proof-invalid' };
    const parsed = parseStrictJson(decoded);
    if (!parsed.ok) return { ok: false, code: 'transaction-proof-invalid' };
    const payload = parsed.value;
    if (payload.operation !== 'doc.history.adopt.apply' || payload.opId !== path.basename(file, '.json')) return { ok: false, code: 'transaction-proof-invalid' };
    const source = readDocMigrationSource(repoRoot, payload.source);
    if (!source.ok) return { ok: false, code: 'transaction-proof-source-invalid' };
    const verified = verifyDocMigrationProof(payload, source.bytes, source.blobOid);
    if (!verified.ok) return { ok: false, code: 'transaction-proof-invalid' };
    return { ok: true, rawHash: hashRawBytes(bytes), payload };
  } catch (error) {
    return { ok: false, code: error?.code === 'ENOENT' ? 'transaction-proof-missing' : 'transaction-proof-path-invalid' };
  } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

function identityFromStat(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size), nlink: String(stat.nlink) };
}

function hashRawBytes(bytes) {
  return `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
}

function rollbackWriteTarget(target, beforeText, writeTextAtomically) {
  try {
    if (beforeText === null) {
      fs.rmSync(target);
      return fs.existsSync(target) ? { ok: false, code: 'rollback-target-remains' } : { ok: true };
    }
    const written = writeTextAtomically(target, beforeText);
    return written.ok ? { ok: true } : { ok: false, code: written.code || 'rollback-write-failed' };
  } catch (error) { return { ok: false, code: error?.code || 'rollback-write-failed' }; }
}

function rollbackArchiveTarget(source, archive) {
  try {
    if (fs.existsSync(archive) && !fs.existsSync(source)) fs.renameSync(archive, source);
    return fs.existsSync(source) && !fs.existsSync(archive) ? { ok: true } : { ok: false, code: 'rollback-archive-state-invalid' };
  } catch (error) { return { ok: false, code: error?.code || 'rollback-archive-failed' }; }
}

function resolveSafeMissingDocTarget(repoRoot, file) {
  if (!isSafeDocPath(file)) return { ok: false, code: 'transaction-path-invalid' };
  const root = realpath(repoRoot);
  const parent = path.join(root, ...file.split('/').slice(0, -1));
  try {
    const actualParent = realpath(parent);
    if (!isInside(root, actualParent) || !fs.statSync(actualParent).isDirectory()) return { ok: false, code: 'transaction-parent-unsafe' };
    const absolute = path.join(actualParent, file.split('/').at(-1));
    return fs.existsSync(absolute) ? { ok: false, code: 'transaction-target-exists' } : { ok: true, absolute };
  } catch { return { ok: false, code: 'transaction-parent-unsafe' }; }
}

function isSafeDocPath(value) {
  const raw = String(value || '');
  return Boolean(raw && raw === raw.trim() && !raw.includes('\0') && !raw.includes('\\') && !path.isAbsolute(raw) && !/^[A-Za-z]:/.test(raw) && /\.md$/i.test(raw) && raw.split('/').every((part) => part && part !== '.' && part !== '..'));
}

function isFixedArchivePath(file, sourceFile) {
  return new RegExp(`^\\.openfsn/aiaudit/doc-archive/\\d{4}-\\d{2}-\\d{2}/${escapeRegExp(String(sourceFile || ''))}$`).test(String(file || ''));
}

function isFixedProofPath(value) {
  return /^\.openfsn\/aiaudit\/doc-ops\/docop_[A-Za-z0-9_-]+\.json$/.test(String(value || ''));
}

function isManagedMarkdownText(value) {
  const source = String(value || '');
  const text = source.startsWith('\uFEFF') ? source.slice(1) : source;
  if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) return false;
  const normalized = text.replace(/\r\n/g, '\n');
  const end = normalized.indexOf('\n---\n', 4);
  if (end < 0) return false;
  const frontMatter = normalized.slice(4, end);
  return /^protocol:\s*aiep@/m.test(frontMatter) && /^template:\s*\S+/m.test(frontMatter) && /^type:\s*\S+/m.test(frontMatter);
}

function hashText(value) {
  return `sha256:${crypto.createHash('sha256').update(String(value), 'utf8').digest('hex')}`;
}

function captureFileIdentity(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  return { dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size), nlink: String(stat.nlink) };
}

function isFileIdentity(value) {
  return Boolean(value && typeof value === 'object' && ['dev', 'ino', 'size', 'nlink'].every((key) => /^\d+$/.test(String(value[key] || ''))));
}

function sameFileIdentity(left, right) {
  return isFileIdentity(left) && isFileIdentity(right) && left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.nlink === right.nlink;
}

function validateExistingProofPath(repoRoot, proofFile) {
  try {
    const proofRoot = realpath(path.join(repoRoot, '.openfsn', 'aiaudit', 'doc-ops'));
    const absolute = path.join(repoRoot, ...proofFile.split('/'));
    const stat = fs.lstatSync(absolute, { bigint: true });
    return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n && isInside(proofRoot, realpath(absolute));
  } catch { return false; }
}

function hasExactKeys(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function realpath(value) {
  return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

module.exports = {
  DOC_TRANSACTION_DIR,
  TRANSACTION_SCHEMA,
  captureFileIdentity,
  hasExactKeys,
  hashText,
  isFixedArchivePath,
  isFixedProofPath,
  isFileIdentity,
  isInside,
  isManagedMarkdownText,
  isSafeDocPath,
  realpath,
  readStableTarget,
  validateDocBatchWriteJournal,
  validateDocBatchRootProof,
  sameFileIdentity,
  recoverDocWriteTransactions,
  rollbackArchiveTarget,
  rollbackWriteTarget,
};
