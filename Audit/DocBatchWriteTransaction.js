// @aiep managed-state-index-recovery-and-anchored-update-plan#feature/state-index-explicit-recovery
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BATCH_OPERATION = 'doc.index.recovery.apply';
const BATCH_KIND = 'write-batch';
const PROOF_WRITE_OPERATION = 'doc.operation-proof.write';
const OP_ID_PATTERN = /^docop_[A-Za-z0-9_-]+$/;

function executeDocBatchWriteTransaction(options = {}, helpers = {}) {
  let prepared;
  try { prepared = prepareBatch(options, helpers); }
  catch (error) { return { ok: false, code: error?.code || 'doc-transaction-path-invalid' }; }
  if (!prepared.ok) return prepared;

  const id = 'doctx_' + crypto.randomBytes(8).toString('hex');
  const journal = createJournal(id, prepared);
  if (!hasJournalReserve(journal, helpers.maxJournalBytes)) return { ok: false, code: 'doc-transaction-too-large' };

  let journalDir;
  try { journalDir = helpers.resolveFixedStore(options.hostRoot, 'doc-transactions', true); }
  catch (error) { return { ok: false, code: 'doc-transaction-store-unsafe', causeCode: error?.code }; }
  const journalPath = path.join(journalDir, id + '.json');
  const context = { ...helpers, journalDir, journalPath, hostRoot: options.hostRoot };
  const saved = persistJournal(journal, null, context, true);
  if (!saved.ok) return { ok: false, code: 'doc-transaction-journal-failed', causeCode: saved.code, journalId: id };
  context.tracking = saved.tracking;

  try {
    const directories = createMissingDirectories(options.repoRoot, journal, context);
    if (!directories.ok) throw transactionError(directories.code);
    const initial = classifyGroup(options.repoRoot, journal, context);
    if (!initial.ok || initial.items.some((item) => item.state !== 'before')) {
      throw transactionError(initial.code || 'doc-transaction-cas-conflict');
    }
    const ordered = journal.writes.concat(journal.proofs);
    for (let index = 0; index < ordered.length; index += 1) {
      const result = writeItem(options.repoRoot, journal, ordered[index], index, context);
      if (!result.ok) throw transactionError(result.code, result.causeCode);
    }
    const final = classifyGroup(options.repoRoot, journal, context);
    if (!final.ok || final.items.some((item) => item.state !== 'after')) {
      throw transactionError(final.code || 'doc-transaction-cas-conflict');
    }
    journal.state = 'committed';
    const committed = persistJournal(journal, context.tracking, context, false);
    if (!committed.ok) throw transactionError('doc-transaction-journal-failed', committed.code);
    context.tracking = committed.tracking;
    const removed = removeJournal(context);
    return removed.ok ? { ok: true, id: options.rootOpId } : recoveryFailure(id, removed.code);
  } catch (error) {
    const rolledBack = recoverDocBatchWriteTransaction(options.repoRoot, journal, context);
    if (!rolledBack.ok) return recoveryFailure(id, rolledBack.code, error?.code);
    return { ok: false, code: error?.code || 'doc-transaction-target-failed', ...(error?.causeCode ? { causeCode: error.causeCode } : {}) };
  }
}

function prepareBatch(options, helpers) {
  if (!hasExactKeys(options, ['repoRoot', 'hostRoot', 'operation', 'rootOpId', 'batch'])
    || options.operation !== BATCH_OPERATION
    || !OP_ID_PATTERN.test(String(options.rootOpId || ''))
    || !options.batch
    || !hasExactKeys(options.batch, ['parents', 'writes', 'proofs'])
    || !Array.isArray(options.batch.parents)
    || !Array.isArray(options.batch.writes)
    || !Array.isArray(options.batch.proofs)
    || options.batch.writes.length < 1
    || options.batch.proofs.length !== options.batch.writes.length + 1) return { ok: false, code: 'doc-transaction-schema-invalid' };
  if (!Number.isSafeInteger(helpers.maxJournalBytes) || helpers.maxJournalBytes < 1) {
    return { ok: false, code: 'doc-transaction-too-large' };
  }

  const writes = [];
  const proofs = [];
  const files = new Set();
  let encodedReserve = 0;
  const reserveBytes = (bytes) => {
    encodedReserve += Math.ceil(bytes.length / 3) * 4;
    return encodedReserve <= helpers.maxJournalBytes;
  };
  for (let index = 0; index < options.batch.writes.length; index += 1) {
    const item = options.batch.writes[index];
    const expectedOperation = index === 0 ? 'doc.update' : 'doc.create';
    const expectedExists = index === 0;
    if (!hasExactKeys(item, ['file', 'operation', 'beforeBytes', 'afterBytes'])
      || item.operation !== expectedOperation
      || !helpers.isSafeDocPath(item.file)
      || files.has(item.file)
      || !Buffer.isBuffer(item.afterBytes)
      || (expectedExists ? !Buffer.isBuffer(item.beforeBytes) : item.beforeBytes !== null)) {
      return { ok: false, code: 'doc-transaction-schema-invalid' };
    }
    if (!reserveBytes(item.afterBytes) || (expectedExists && !reserveBytes(item.beforeBytes))) {
      return { ok: false, code: 'doc-transaction-too-large' };
    }
    files.add(item.file);
    const after = decodeManagedBytes(item.afterBytes, helpers);
    const before = expectedExists ? decodeManagedBytes(item.beforeBytes, helpers) : { ok: true, text: null };
    if (!after.ok || !before.ok) return { ok: false, code: 'doc-transaction-schema-invalid' };
    writes.push({
      file: item.file,
      operation: item.operation,
      beforeExists: expectedExists,
      beforeBytes: expectedExists ? Buffer.from(item.beforeBytes) : null,
      beforeText: before.text,
      afterBytes: Buffer.from(item.afterBytes),
      afterText: after.text,
    });
  }
  if (writes[0].operation !== 'doc.update') return { ok: false, code: 'doc-transaction-operation-invalid' };

  const rootOpId = options.rootOpId;
  for (let index = 0; index < options.batch.proofs.length; index += 1) {
    const item = options.batch.proofs[index];
    const isRoot = index === options.batch.proofs.length - 1;
    const expectedFile = isRoot ? '.openfsn/aiaudit/doc-ops/' + rootOpId + '.json' : null;
    if (!hasExactKeys(item, ['file', 'operation', 'opId', 'beforeBytes', 'afterBytes'])
      || item.operation !== PROOF_WRITE_OPERATION
      || !OP_ID_PATTERN.test(String(item.opId || ''))
      || !helpers.isFixedProofPath(item.file)
      || item.file !== (expectedFile || '.openfsn/aiaudit/doc-ops/' + item.opId + '.json')
      || item.beforeBytes !== null
      || !Buffer.isBuffer(item.afterBytes)) return { ok: false, code: 'doc-transaction-proof-invalid' };
    if (!reserveBytes(item.afterBytes)) return { ok: false, code: 'doc-transaction-too-large' };
    const payload = decodeCanonicalProof(item.afterBytes, helpers);
    if (!payload.ok || payload.value.opId !== item.opId) return { ok: false, code: 'doc-transaction-proof-invalid' };
    if (isRoot) {
      if (item.opId !== rootOpId || payload.value.operation !== BATCH_OPERATION || payload.value.file !== '') {
        return { ok: false, code: 'doc-transaction-proof-invalid' };
      }
      if (!helpers.validateDocBatchRootProof(payload.value, rootOpId, writes, proofs, helpers)) {
        return { ok: false, code: 'doc-transaction-proof-invalid' };
      }
    } else {
      const write = writes[index];
      const expectedMemberOperation = write.operation === 'doc.update' ? 'doc.update.apply' : 'doc.create.apply';
      if (payload.value.operation !== expectedMemberOperation
        || payload.value.file !== write.file
        || payload.value.recoveryRootOpId !== rootOpId
        || payload.value.targetOrdinal !== index) return { ok: false, code: 'doc-transaction-proof-invalid' };
      if (payload.value.beforeHash !== (write.beforeBytes ? rawHash(write.beforeBytes) : null)
        || payload.value.afterHash !== rawHash(write.afterBytes)) return { ok: false, code: 'doc-transaction-proof-hash-mismatch' };
    }
    if (files.has(item.file)) return { ok: false, code: 'doc-transaction-path-invalid' };
    files.add(item.file);
    proofs.push({
      file: item.file,
      operation: item.operation,
      opId: item.opId,
      beforeExists: false,
      beforeBytes: null,
      beforeText: null,
      afterBytes: Buffer.from(item.afterBytes),
      afterText: item.afterBytes.toString('utf8'),
    });
  }

  const directories = inspectDirectories(options.repoRoot, writes.concat(proofs), helpers);
  if (!directories.ok) return directories;
  const supplied = validateParentSnapshot(options.batch.parents, directories.entries);
  if (!supplied.ok) return supplied;
  const initial = inspectInitialItems(options.repoRoot, writes, proofs, helpers);
  if (!initial.ok) return initial;
  return {
    ok: true,
    repoRoot: helpers.realpath(path.resolve(options.repoRoot)),
    hostRoot: path.resolve(options.hostRoot),
    rootOpId,
    rootIdentity: directoryIdentity(helpers.realpath(path.resolve(options.repoRoot))),
    writes: initial.writes,
    proofs: initial.proofs,
    parents: directories.entries,
    maxJournalBytes: helpers.maxJournalBytes,
  };
}

function inspectInitialItems(repoRoot, writes, proofs, helpers) {
  for (const item of writes) {
    const absolute = path.join(repoRoot, ...item.file.split('/'));
    if (item.beforeExists) {
      const safe = helpers.resolveSafeDocWriteTarget({ root: repoRoot, file: item.file, create: false });
      if (!safe.ok) return { ok: false, code: 'doc-transaction-path-invalid', causeCode: safe.code };
      const current = readStable(safe.absolute, repoRoot, helpers);
      if (!current.ok || !current.bytes.equals(item.beforeBytes)) return { ok: false, code: 'doc-transaction-cas-conflict' };
      item.beforeIdentity = current.identity;
      item.beforeRawSha256 = rawHash(item.beforeBytes);
    } else {
      if (lstatOrNull(absolute)) return { ok: false, code: 'doc-transaction-cas-conflict' };
      item.beforeIdentity = null;
      item.beforeRawSha256 = null;
    }
  }
  for (const item of proofs) {
    const absolute = path.join(repoRoot, ...item.file.split('/'));
    if (lstatOrNull(absolute)) return { ok: false, code: 'doc-transaction-cas-conflict' };
    item.beforeIdentity = null;
    item.beforeRawSha256 = null;
  }
  return { ok: true, writes, proofs };
}

function inspectDirectories(repoRoot, items, helpers) {
  const root = helpers.realpath(path.resolve(repoRoot));
  const entries = new Map();
  for (const item of items) {
    const segments = item.file.split('/').slice(0, -1);
    let current = root;
    let missing = false;
    let relative = '';
    for (const segment of segments) {
      relative = relative ? relative + '/' + segment : segment;
      const absolute = path.join(current, segment);
      let stat = null;
      if (!missing) stat = lstatOrNull(absolute);
      if (!stat) {
        missing = true;
        entries.set(relative, { path: relative, expectedExists: false, expectedIdentity: null, createdIdentity: null });
        current = absolute;
        continue;
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) return { ok: false, code: 'doc-transaction-parent-unsafe' };
      const resolved = helpers.realpath(absolute);
      if (!helpers.isInside(root, resolved)) return { ok: false, code: 'doc-transaction-parent-unsafe' };
      const identity = directoryIdentity(absolute);
      const old = entries.get(relative);
      if (old && (old.expectedExists !== true || !sameDirectoryIdentity(old.expectedIdentity, identity))) {
        return { ok: false, code: 'doc-transaction-parent-conflict' };
      }
      entries.set(relative, { path: relative, expectedExists: true, expectedIdentity: identity, createdIdentity: null });
      current = resolved;
    }
  }
  const ordered = [...entries.values()].sort((left, right) => depth(left.path) - depth(right.path) || left.path.localeCompare(right.path));
  return { ok: true, entries: ordered };
}

function validateParentSnapshot(supplied, actual) {
  if (supplied.length !== actual.length) return { ok: false, code: 'doc-transaction-parent-conflict' };
  for (let index = 0; index < actual.length; index += 1) {
    const input = supplied[index];
    const current = actual[index];
    if (!hasExactKeys(input, ['path', 'expectedExists', 'expectedIdentity'])
      || input.path !== current.path
      || input.expectedExists !== current.expectedExists
      || (current.expectedExists
        ? !sameDirectoryIdentity(input.expectedIdentity, current.expectedIdentity)
        : input.expectedIdentity !== null)) return { ok: false, code: 'doc-transaction-parent-conflict' };
  }
  return { ok: true };
}

function createJournal(id, prepared) {
  return {
    schema: 'TransactionJournalV1',
    schemaVersion: 1,
    id,
    kind: BATCH_KIND,
    operation: BATCH_OPERATION,
    state: 'prepared',
    rootOpId: prepared.rootOpId,
    rootIdentity: prepared.rootIdentity,
    writes: prepared.writes.map(toJournalItem),
    proofs: prepared.proofs.map(toJournalItem),
    parents: prepared.parents,
    createdAt: new Date().toISOString(),
  };
}

function toJournalItem(item) {
  return {
    file: item.file,
    operation: item.operation,
    opId: item.opId || null,
    beforeExists: item.beforeExists,
    beforeBase64: item.beforeBytes ? item.beforeBytes.toString('base64') : null,
    beforeLength: item.beforeBytes ? item.beforeBytes.length : null,
    beforeRawSha256: item.beforeRawSha256,
    beforeIdentity: item.beforeIdentity,
    afterBase64: item.afterBytes.toString('base64'),
    afterLength: item.afterBytes.length,
    afterRawSha256: rawHash(item.afterBytes),
    afterIdentity: null,
    temporaryFile: null,
    rollbackIdentity: null,
    rollbackTemporaryFile: null,
    phase: 'pending',
  };
}

function hasJournalReserve(journal, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) return false;
  const probe = JSON.parse(JSON.stringify(journal));
  const identity = { dev: '9'.repeat(20), ino: '9'.repeat(20), size: '9'.repeat(20), nlink: '999999' };
  for (const item of probe.writes.concat(probe.proofs)) {
    item.afterIdentity = identity;
    item.temporaryFile = temporaryPath(item.file);
    item.rollbackIdentity = identity;
    item.rollbackTemporaryFile = temporaryPath(item.file);
    item.phase = 'restoring';
  }
  for (const parent of probe.parents) {
    if (!parent.expectedExists) parent.createdIdentity = { dev: '9'.repeat(20), ino: '9'.repeat(20) };
  }
  probe.state = 'committed';
  return byteLength(serializeJournal(probe)) <= maxBytes;
}

function recoverDocBatchWriteTransaction(repoRoot, journal, helpers = {}) {
  const valid = helpers.validateDocBatchWriteJournal(journal, journal?.id, helpers);
  if (!valid.ok) return valid;
  const journalDir = helpers.resolveFixedStore(helpers.hostRoot, 'doc-transactions', false);
  const journalPath = helpers.journalPath || path.join(journalDir, journal.id + '.json');
  const disk = readStable(journalPath, journalDir, helpers);
  if (!disk.ok) return { ok: false, code: 'transaction-journal-unsafe' };
  let diskValue;
  try { diskValue = JSON.parse(disk.bytes.toString('utf8')); } catch { return { ok: false, code: 'transaction-journal-invalid' }; }
  if (JSON.stringify(diskValue) !== JSON.stringify(journal)) return { ok: false, code: 'transaction-journal-conflict' };
  const context = { ...helpers, journalDir, journalPath, tracking: { bytes: disk.bytes, identity: disk.identity } };

  const group = classifyGroup(repoRoot, journal, context);
  if (!group.ok) return group;
  if (journal.state === 'committed') {
    if (group.items.some((item) => item.state !== 'after')) return { ok: false, code: 'transaction-state-ambiguous' };
    return removeJournal(context);
  }
  const rolledBack = rollbackGroup(repoRoot, journal, context, group.items);
  if (!rolledBack.ok) return rolledBack;
  const restored = classifyGroup(repoRoot, journal, context);
  if (!restored.ok || restored.items.some((item) => item.state !== 'before')) return { ok: false, code: 'transaction-rollback-failed' };
  const parents = removeCreatedDirectories(repoRoot, journal, context);
  if (!parents.ok) return parents;
  return removeJournal(context);
}

function createMissingDirectories(repoRoot, journal, context) {
  for (const parent of journal.parents) {
    const state = inspectDirectory(repoRoot, parent, context);
    if (!state.ok) return state;
    if (parent.expectedExists || parent.createdIdentity) continue;
    if (state.exists) return { ok: false, code: 'doc-transaction-parent-conflict' };
    try { fs.mkdirSync(path.join(repoRoot, ...parent.path.split('/'))); }
    catch (error) { return { ok: false, code: 'doc-transaction-parent-create-failed', causeCode: error?.code }; }
    const created = directoryIdentity(path.join(repoRoot, ...parent.path.split('/')));
    parent.createdIdentity = created;
    const saved = persistJournal(journal, context.tracking, context, false);
    if (!saved.ok) return { ok: false, code: 'doc-transaction-journal-failed', causeCode: saved.code };
    context.tracking = saved.tracking;
  }
  return verifyDirectories(repoRoot, journal, context);
}

function writeItem(repoRoot, journal, item, itemIndex, context) {
  const group = classifyGroup(repoRoot, journal, context);
  if (!group.ok) return group;
  for (let index = 0; index < group.items.length; index += 1) {
    const expected = index < itemIndex ? 'after' : 'before';
    if (group.items[index].state !== expected) return { ok: false, code: 'doc-transaction-cas-conflict' };
  }
  const absoluteResult = resolveItemPath(repoRoot, item, context, true);
  if (!absoluteResult.ok) return absoluteResult;
  const afterBytes = decodeItemBytes(item, 'after');
  if (!afterBytes.ok) return afterBytes;
  const beforeCommit = (write) => {
    const temp = context.readStableTarget(write.temporaryPath, repoRoot, context.maxJournalBytes, 1);
    if (!temp.ok || !temp.bytes.equals(afterBytes.bytes) || temp.identity.nlink !== '1') return { ok: false, code: 'doc-transaction-temporary-invalid' };
    item.afterIdentity = temp.identity;
    item.temporaryFile = relativePath(repoRoot, write.temporaryPath);
    item.phase = 'writing';
    const saved = persistJournal(journal, context.tracking, context, false);
    if (!saved.ok) return { ok: false, code: 'doc-transaction-journal-failed', causeCode: saved.code };
    context.tracking = saved.tracking;
    const liveGroup = classifyGroup(repoRoot, journal, context);
    if (!liveGroup.ok) {
      const causeCode = String(liveGroup.code || 'transaction-cas-conflict');
      return {
        ok: false,
        code: causeCode.startsWith('doc-transaction-') ? causeCode : `doc-${causeCode}`,
        causeCode,
      };
    }
    for (let index = 0; index < liveGroup.items.length; index += 1) {
      const expected = index < itemIndex ? 'after' : 'before';
      if (liveGroup.items[index].state !== expected) return { ok: false, code: 'doc-transaction-cas-conflict' };
    }
    return { ok: true };
  };
  const write = context.writeTextAtomically(absoluteResult.absolute, afterBytes.text, {
    create: !item.beforeExists,
    beforeCommit,
  });
  if (!write.ok) return { ok: false, code: write.code || 'doc-transaction-target-failed', causeCode: write.causeCode };
  const current = readStable(absoluteResult.absolute, repoRoot, context, 2);
  if (!current.ok || !matchesOwnWriteIdentity(current.identity, item.afterIdentity) || !current.bytes.equals(afterBytes.bytes)) {
    return { ok: false, code: 'doc-transaction-cas-conflict' };
  }
  item.phase = 'written';
  item.temporaryFile = null;
  item.afterIdentity = current.identity;
  const saved = persistJournal(journal, context.tracking, context, false);
  if (!saved.ok) return { ok: false, code: 'doc-transaction-journal-failed', causeCode: saved.code };
  context.tracking = saved.tracking;
  return { ok: true };
}

function classifyGroup(repoRoot, journal, context) {
  const directories = verifyDirectories(repoRoot, journal, context);
  if (!directories.ok) return directories;
  const statuses = [];
  for (const item of journal.writes.concat(journal.proofs)) {
    const result = classifyItem(repoRoot, item, context);
    if (!result.ok) return result;
    statuses.push(result);
  }
  return { ok: true, items: statuses };
}

function classifyItem(repoRoot, item, context) {
  const absoluteResult = resolveItemPath(repoRoot, item, context, false);
  if (!absoluteResult.ok) return absoluteResult;
  const absolute = absoluteResult.absolute;
  const current = lstatOrNull(absolute);
  let state = null;
  let live = null;
  if (!current) {
    state = item.beforeExists ? null : 'before';
  } else {
    if (!current.isFile() || current.isSymbolicLink() || current.nlink < 1n || !context.isInside(repoRoot, context.realpath(absolute))) {
      return { ok: false, code: 'transaction-target-unsafe' };
    }
    live = readStable(absolute, repoRoot, context, 2);
    if (!live.ok) return { ok: false, code: live.code || 'transaction-target-unsafe' };
    const beforeBytes = item.beforeExists ? decodeItemBytes(item, 'before').bytes : null;
    const afterBytes = decodeItemBytes(item, 'after').bytes;
    if (item.beforeExists && live.bytes.equals(beforeBytes) && sameFileIdentity(live.identity, item.beforeIdentity)) state = 'before';
    else if (item.beforeExists && item.rollbackIdentity && live.bytes.equals(beforeBytes) && matchesOwnWriteIdentity(live.identity, item.rollbackIdentity)) state = 'before';
    else if (item.afterIdentity && live.bytes.equals(afterBytes) && matchesOwnWriteIdentity(live.identity, item.afterIdentity)) state = 'after';
  }
  if (!state) return { ok: false, code: 'transaction-cas-conflict' };
  const tempResult = inspectTemporary(repoRoot, item, context);
  if (!tempResult.ok) return tempResult;
  if (tempResult.exists && state === 'after' && !sameInode(live.identity, tempResult.identity)) {
    return { ok: false, code: 'transaction-temporary-conflict' };
  }
  if (live?.identity.nlink === '2' && (!tempResult.exists || !sameInode(live.identity, tempResult.identity))) {
    return { ok: false, code: 'transaction-target-link-conflict' };
  }
  return { ok: true, state, live, temporary: tempResult };
}

function rollbackGroup(repoRoot, journal, context, statuses) {
  const ordered = journal.writes.concat(journal.proofs);
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const currentGroup = classifyGroup(repoRoot, journal, context);
    if (!currentGroup.ok) return currentGroup;
    const status = currentGroup.items[index];
    const item = ordered[index];
    if (status.state === 'after' && item.beforeExists) {
      const restored = restoreExistingItem(repoRoot, journal, item, index, context);
      if (!restored.ok) return restored;
    } else {
      if (status.state === 'after') {
        const removed = removeCreatedItem(repoRoot, journal, item, index, context);
        if (!removed.ok) return removed;
      } else {
        const cleaned = removeOwnedTemporary(status.temporary, context);
        if (!cleaned.ok) return cleaned;
        item.phase = 'restored';
        item.temporaryFile = null;
        item.rollbackTemporaryFile = null;
        const saved = persistJournal(journal, context.tracking, context, false);
        if (!saved.ok) return { ok: false, code: 'transaction-journal-failed', causeCode: saved.code };
        context.tracking = saved.tracking;
      }
    }
  }
  return { ok: true };
}

function restoreExistingItem(repoRoot, journal, item, index, context) {
  const before = decodeItemBytes(item, 'before');
  if (!before.ok) return before;
  const absolute = path.join(repoRoot, ...item.file.split('/'));
  const write = context.writeTextAtomically(absolute, before.text, {
    create: false,
    beforeCommit: (temporary) => {
      const temp = context.readStableTarget(temporary.temporaryPath, repoRoot, context.maxJournalBytes, 1);
      if (!temp.ok || !temp.bytes.equals(before.bytes)) return { ok: false, code: 'transaction-rollback-temporary-invalid' };
      item.rollbackIdentity = temp.identity;
      item.rollbackTemporaryFile = relativePath(repoRoot, temporary.temporaryPath);
      item.phase = 'restoring';
      const saved = persistJournal(journal, context.tracking, context, false);
      if (!saved.ok) return { ok: false, code: 'transaction-journal-failed', causeCode: saved.code };
      context.tracking = saved.tracking;
      return { ok: true };
    },
  });
  if (!write.ok) return { ok: false, code: 'transaction-rollback-failed', causeCode: write.code };
  const current = readStable(absolute, repoRoot, context, 2);
  if (!current.ok || !current.bytes.equals(before.bytes)
    || !matchesOwnWriteIdentity(current.identity, item.rollbackIdentity)) return { ok: false, code: 'transaction-rollback-failed' };
  item.phase = 'restored';
  item.rollbackTemporaryFile = null;
  item.temporaryFile = null;
  const saved = persistJournal(journal, context.tracking, context, false);
  if (!saved.ok) return { ok: false, code: 'transaction-journal-failed', causeCode: saved.code };
  context.tracking = saved.tracking;
  return { ok: true };
}

function removeCreatedItem(repoRoot, journal, item, index, context) {
  const absolute = path.join(repoRoot, ...item.file.split('/'));
  const expected = decodeItemBytes(item, 'after');
  const live = readStable(absolute, repoRoot, context, 2);
  if (!expected.ok || !live.ok || !live.bytes.equals(expected.bytes)
    || !matchesOwnWriteIdentity(live.identity, item.afterIdentity)) return { ok: false, code: 'transaction-cas-conflict' };
  item.phase = 'restoring';
  const saved = persistJournal(journal, context.tracking, context, false);
  if (!saved.ok) return { ok: false, code: 'transaction-journal-failed', causeCode: saved.code };
  context.tracking = saved.tracking;
  try { fs.rmSync(absolute); }
  catch (error) { return { ok: false, code: 'transaction-rollback-failed', causeCode: error?.code }; }
  if (lstatOrNull(absolute)) return { ok: false, code: 'transaction-rollback-failed' };
  const cleaned = removeOwnedTemporary(inspectTemporary(repoRoot, item, context), context);
  if (!cleaned.ok) return cleaned;
  item.phase = 'restored';
  item.temporaryFile = null;
  item.rollbackTemporaryFile = null;
  const updated = persistJournal(journal, context.tracking, context, false);
  if (!updated.ok) return { ok: false, code: 'transaction-journal-failed', causeCode: updated.code };
  context.tracking = updated.tracking;
  return { ok: true };
}

function removeOwnedTemporary(result, context) {
  if (!result || !result.ok) return result || { ok: true };
  if (!result.exists) return { ok: true };
  try { fs.rmSync(result.absolute); }
  catch (error) { return { ok: false, code: 'transaction-temporary-remove-failed', causeCode: error?.code }; }
  return lstatOrNull(result.absolute) ? { ok: false, code: 'transaction-temporary-remove-failed' } : { ok: true };
}

function removeCreatedDirectories(repoRoot, journal, context) {
  for (let index = journal.parents.length - 1; index >= 0; index -= 1) {
    const parent = journal.parents[index];
    if (parent.expectedExists || !parent.createdIdentity) continue;
    const state = inspectDirectory(repoRoot, parent, context);
    if (!state.ok) return state;
    if (!state.exists) continue;
    const absolute = path.join(repoRoot, ...parent.path.split('/'));
    let entries;
    try { entries = fs.readdirSync(absolute); }
    catch (error) { return { ok: false, code: 'transaction-parent-unsafe', causeCode: error?.code }; }
    if (entries.length !== 0) return { ok: false, code: 'transaction-parent-not-empty' };
    try { fs.rmdirSync(absolute); }
    catch (error) { return { ok: false, code: 'transaction-parent-remove-failed', causeCode: error?.code }; }
  }
  return { ok: true };
}

function verifyDirectories(repoRoot, journal, context) {
  const root = context.realpath(path.resolve(repoRoot));
  if (!sameDirectoryIdentity(directoryIdentity(root), journal.rootIdentity)) return { ok: false, code: 'transaction-root-conflict' };
  for (const parent of journal.parents) {
    const state = inspectDirectory(repoRoot, parent, context);
    if (!state.ok) return state;
    if (parent.expectedExists && !state.exists) return { ok: false, code: 'transaction-parent-conflict' };
    if (!parent.expectedExists && parent.createdIdentity && state.exists
      && !sameDirectoryIdentity(state.identity, parent.createdIdentity)) return { ok: false, code: 'transaction-parent-conflict' };
    if (!parent.expectedExists && !parent.createdIdentity && state.exists) return { ok: false, code: 'transaction-parent-identity-missing' };
  }
  return { ok: true };
}

function inspectDirectory(repoRoot, parent, context) {
  const absolute = path.join(repoRoot, ...parent.path.split('/'));
  const stat = lstatOrNull(absolute);
  if (!stat) return { ok: true, exists: false, identity: null };
  if (!stat.isDirectory() || stat.isSymbolicLink() || !context.isInside(context.realpath(path.resolve(repoRoot)), context.realpath(absolute))) {
    return { ok: false, code: 'transaction-parent-unsafe' };
  }
  const identity = directoryIdentity(absolute);
  const expected = parent.expectedExists ? parent.expectedIdentity : parent.createdIdentity;
  if (expected && !sameDirectoryIdentity(identity, expected)) return { ok: false, code: 'transaction-parent-conflict' };
  return { ok: true, exists: true, identity };
}

function resolveItemPath(repoRoot, item, context, creating) {
  if (item.operation === 'doc.update' || item.operation === 'doc.create') {
    if (item.beforeExists || creating) {
      const safe = context.resolveSafeDocWriteTarget({ root: repoRoot, file: item.file, create: creating && !item.beforeExists });
      if (!safe.ok) return { ok: false, code: 'transaction-target-unsafe', causeCode: safe.code };
      return { ok: true, absolute: safe.absolute };
    }
    const absolute = path.resolve(repoRoot, ...item.file.split('/'));
    return context.isInside(repoRoot, absolute)
      ? { ok: true, absolute }
      : { ok: false, code: 'transaction-target-unsafe' };
  }
  const absolute = path.join(repoRoot, ...item.file.split('/'));
  const parent = path.dirname(absolute);
  const stat = lstatOrNull(parent);
  if (!context.isFixedProofPath(item.file)) return { ok: false, code: 'transaction-proof-path-invalid' };
  if (!stat) return !creating && !item.beforeExists
    ? { ok: true, absolute }
    : { ok: false, code: 'transaction-proof-path-invalid' };
  if (!stat.isDirectory() || stat.isSymbolicLink()
    || !context.isInside(context.realpath(path.resolve(repoRoot)), context.realpath(parent))) return { ok: false, code: 'transaction-proof-path-invalid' };
  return { ok: true, absolute };
}

function inspectTemporary(repoRoot, item, context) {
  const relative = item.rollbackTemporaryFile || item.temporaryFile;
  if (!relative) return { ok: true, exists: false, identity: null, absolute: null };
  if (!validTemporaryPath(item.file, relative)) return { ok: false, code: 'transaction-temporary-path-invalid' };
  const absolute = path.join(repoRoot, ...relative.split('/'));
  const stat = lstatOrNull(absolute);
  if (!stat) return { ok: true, exists: false, identity: null, absolute };
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink < 1n
    || !context.isInside(repoRoot, context.realpath(absolute))) return { ok: false, code: 'transaction-temporary-unsafe' };
  const live = readStable(absolute, repoRoot, context, 2);
  const isRollback = Boolean(item.rollbackTemporaryFile);
  const expectedIdentity = isRollback ? item.rollbackIdentity : item.afterIdentity;
  const expected = isRollback ? (item.beforeExists ? decodeItemBytes(item, 'before').bytes : null) : decodeItemBytes(item, 'after').bytes;
  if (!live.ok || !expectedIdentity || !expected || !live.bytes.equals(expected)
    || !matchesOwnWriteIdentity(live.identity, expectedIdentity)) return { ok: false, code: 'transaction-temporary-conflict' };
  return { ok: true, exists: true, identity: live.identity, absolute };
}

function readStable(file, root, context, maxLinks = 1) {
  try { return context.readStableTarget(file, root, context.maxJournalBytes, maxLinks); }
  catch { return { ok: false, code: 'transaction-target-unsafe' }; }
}

function decodeItemBytes(item, field) {
  const prefix = field === 'before' ? 'before' : 'after';
  const encoded = item[prefix + 'Base64'];
  if (encoded === null) return { ok: true, bytes: null, text: null };
  const bytes = Buffer.from(encoded, 'base64');
  const text = bytes.toString('utf8');
  if (bytes.toString('base64') !== encoded || !Buffer.from(text, 'utf8').equals(bytes)) return { ok: false, code: 'transaction-bytes-invalid' };
  return { ok: true, bytes, text };
}

function decodeManagedBytes(bytes, helpers) {
  if (!Buffer.isBuffer(bytes)) return { ok: false };
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes) || !helpers.isManagedMarkdownText(text)) return { ok: false };
  return { ok: true, text };
}

function decodeCanonicalProof(bytes, helpers) {
  if (!Buffer.isBuffer(bytes)) return { ok: false };
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes) || text.startsWith('\uFEFF')) return { ok: false };
  let value;
  try { value = JSON.parse(text); } catch { return { ok: false }; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false };
  try {
    const canonical = Buffer.from(JSON.stringify(helpers.buildDocOperationProof(value), null, 2) + '\n', 'utf8');
    if (!canonical.equals(bytes)) return { ok: false };
  } catch { return { ok: false }; }
  return { ok: true, value };
}

function sameFileIdentity(left, right) {
  return isFileIdentity(left) && isFileIdentity(right)
    && ['dev', 'ino', 'size', 'nlink'].every((key) => left[key] === right[key]);
}

function matchesOwnWriteIdentity(actual, expected) {
  return isFileIdentity(actual) && isFileIdentity(expected)
    && actual.dev === expected.dev && actual.ino === expected.ino && actual.size === expected.size
    && (actual.nlink === '1' || actual.nlink === '2');
}

function sameInode(left, right) {
  return isFileIdentity(left) && isFileIdentity(right) && left.dev === right.dev && left.ino === right.ino && left.size === right.size;
}

function directoryIdentity(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('transaction-parent-unsafe');
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

function isDirectoryIdentity(value) {
  return Boolean(value && typeof value === 'object' && hasExactKeys(value, ['dev', 'ino'])
    && /^\d+$/.test(String(value.dev || '')) && /^\d+$/.test(String(value.ino || '')));
}

function sameDirectoryIdentity(left, right) {
  return isDirectoryIdentity(left) && isDirectoryIdentity(right) && left.dev === right.dev && left.ino === right.ino;
}

function isFileIdentity(value) {
  return Boolean(value && typeof value === 'object'
    && ['dev', 'ino', 'size', 'nlink'].every((key) => /^\d+$/.test(String(value[key] || ''))));
}

function validTemporaryPath(file, value) {
  if (value === null) return true;
  if (typeof value !== 'string' || !value.startsWith(file + '.tmp-')) return false;
  return isRelativeFilePath(value);
}

function temporaryPath(file) {
  return file + '.tmp-' + '9'.repeat(10) + '-' + '9'.repeat(16) + '-' + 'f'.repeat(8);
}

function isRelativeFilePath(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
    && !value.includes('\\') && !value.includes('\0') && !path.posix.isAbsolute(value)
    && value.split('/').every((part) => part && part !== '.' && part !== '..');
}

function lstatOrNull(file) {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}

function rawHash(bytes) {
  return 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex');
}

function serializeJournal(journal) {
  return JSON.stringify(journal, null, 2) + '\n';
}

function byteLength(value) {
  return Buffer.byteLength(value, 'utf8');
}

function persistJournal(journal, expected, context, create) {
  const text = serializeJournal(journal);
  if (byteLength(text) > context.maxJournalBytes) return { ok: false, code: 'transaction-too-large' };
  const bytes = Buffer.from(text, 'utf8');
  const beforeCommit = () => {
    if (!expected) return create && !lstatOrNull(context.journalPath)
      ? { ok: true }
      : { ok: false, code: 'doc-transaction-cas-conflict' };
    const current = readStable(context.journalPath, context.journalDir, context);
    if (!current.ok || !current.bytes.equals(expected.bytes) || !sameFileIdentity(current.identity, expected.identity)) {
      return { ok: false, code: 'doc-transaction-cas-conflict' };
    }
    return { ok: true };
  };
  const written = context.writeTextAtomically(context.journalPath, text, { create, beforeCommit });
  if (!written.ok) return { ok: false, code: written.code, causeCode: written.causeCode };
  const current = readStable(context.journalPath, context.journalDir, context);
  if (!current.ok || !current.bytes.equals(bytes)) return { ok: false, code: 'doc-transaction-journal-verify-failed' };
  return { ok: true, tracking: { bytes, identity: current.identity } };
}

function removeJournal(context) {
  const current = readStable(context.journalPath, context.journalDir, context);
  if (!current.ok || !current.bytes.equals(context.tracking.bytes)
    || !sameFileIdentity(current.identity, context.tracking.identity)) return { ok: false, code: 'transaction-journal-conflict' };
  try { fs.rmSync(context.journalPath); }
  catch (error) { return { ok: false, code: 'transaction-journal-remove-failed', causeCode: error?.code }; }
  return lstatOrNull(context.journalPath)
    ? { ok: false, code: 'transaction-journal-remove-failed' }
    : { ok: true, recovered: true };
}

function transactionError(code, causeCode) {
  const error = new Error(code || 'doc-transaction-failed');
  error.code = code || 'doc-transaction-failed';
  if (causeCode) error.causeCode = causeCode;
  return error;
}

function recoveryFailure(journalId, code, causeCode) {
  return {
    ok: false,
    code: 'doc-transaction-rollback-failed',
    ...(causeCode ? { causeCode } : {}),
    journalId,
    recoveryRequired: true,
  };
}

function relativePath(root, absolute) {
  return path.relative(root, absolute).split(path.sep).join('/');
}

function depth(value) {
  return String(value).split('/').length;
}

function hasExactKeys(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

module.exports = {
  executeDocBatchWriteTransaction,
  recoverDocBatchWriteTransaction,
};
