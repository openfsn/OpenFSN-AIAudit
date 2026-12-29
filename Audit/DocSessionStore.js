// @aiep doc-write-boundary-session-pipeline-refactor-plan#feature/session-lifecycle
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const util = require('util');
const proofPublication = require('./DocProofPublication.js');
const { bindLoadedSessionState, sameLoadedSessionState } = require('./DocSessionStateIdentity.js');
const { resolveSafeDocWriteTarget } = require('./DocManagedBoundary.js');
const { readStableDocTarget } = require('./DocMigrationOriginSource.js');
const { renameSessionTempWithRetry } = require('./DocSessionRenameRetry.js');
const { DOC_OP_DIR, buildDocOperationProof, hashRawDocumentContent } = require('./DocOperationProof.js');
const { executeDocBatchWriteTransaction } = require('./DocBatchWriteTransaction.js');
const {
  DOC_TRANSACTION_DIR,
  TRANSACTION_SCHEMA,
  captureFileIdentity,
  hashText,
  isFixedArchivePath,
  isFixedProofPath,
  isInside,
  isManagedMarkdownText,
  isSafeDocPath,
  realpath,
  validateDocBatchWriteJournal,
  validateDocBatchRootProof,
  recoverDocWriteTransactions: recoverDocWriteTransactionsCore,
  rollbackArchiveTarget,
  rollbackWriteTarget,
  readStableTarget,
} = require('./DocTransactionRecovery.js');

const DOC_SESSION_DIR = 'doc-sessions';
const DOC_CREATE_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const DOC_UPDATE_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSION_BYTES = 1024 * 1024;
const SESSION_ID_PATTERN = /^[a-z][a-z0-9]{2,31}_[a-z0-9_]{8,80}$/;

function createDocSessionStore(hostRoot) {
  return {
    pathFor(sessionId) {
      return getDocSessionPath(hostRoot, sessionId);
    },
    load(sessionId, options = {}) {
      return loadDocSession(hostRoot, sessionId, options);
    },
    write(session, options = {}) {
      return writeDocSession(hostRoot, session, options);
    },
    withRevisionLock(session, action) {
      const id = String(session?.id || '').trim();
      if (!SESSION_ID_PATTERN.test(id)) return { ok: false, code: 'session-id-invalid' };
      const store = resolveFixedStore(hostRoot, DOC_SESSION_DIR, true);
      return withSessionLock(store, id, () => {
        const loaded = loadDocSession(hostRoot, id);
        if (!loaded.ok) return loaded;
        const expectedRevision = Number.isInteger(session.__loadedRevision) ? session.__loadedRevision : session.revision;
        if (loaded.session.revision !== expectedRevision) return { ok: false, code: 'session-revision-conflict', currentRevision: loaded.session.revision, expectedRevision };
        if (!sameLoadedSessionState(session, loaded.session)) return { ok: false, code: 'session-identity-conflict' };
        return action(() => writeDocSessionLocked(hostRoot, store, session, id));
      });
    },
    findOpen(criteria) {
      return findOpenDocSession(hostRoot, criteria);
    },
  };
}

function loadDocSession(hostRoot, sessionId, options = {}) {
  const normalizedId = String(sessionId || '').trim();
  if (!normalizedId) return { ok: false, code: 'missing-session', sessionId: normalizedId };
  if (!SESSION_ID_PATTERN.test(normalizedId)) return { ok: false, code: 'session-id-invalid', sessionId: normalizedId };
  let file;
  try { file = getDocSessionPath(hostRoot, normalizedId); } catch { return { ok: false, code: 'session-path-unsafe', sessionId: normalizedId }; }
  const opened = readStrictJsonFile(file, resolveFixedStore(hostRoot, DOC_SESSION_DIR, false), 'session');
  if (!opened.ok) return { ...opened, sessionId: normalizedId };
  const session = opened.value;
  const shape = validateSessionShape(session, normalizedId);
  if (!shape.ok) return shape;
  if (!options.allowExpiredRecovery && Date.parse(String(session.expiresAt || '')) <= Date.now()) {
    return { ok: false, code: 'session-expired', sessionId: normalizedId, session };
  }
  if (options.expectedOperation && session.operation !== options.expectedOperation) {
    return {
      ok: false,
      code: 'operation-mismatch',
      sessionId: normalizedId,
      operation: session.operation,
      expectedOperation: options.expectedOperation,
    };
  }
  Object.defineProperty(session, '__loadedRevision', { value: session.revision, writable: true, enumerable: false, configurable: true });
  bindLoadedSessionState(session, opened.identity, opened.rawHash);
  return { ok: true, session, file };
}

function writeDocSession(hostRoot, session, options = {}) {
  const id = String(session?.id || '').trim();
  if (!SESSION_ID_PATTERN.test(id)) return { ok: false, code: 'session-id-invalid' };
  const store = resolveFixedStore(hostRoot, DOC_SESSION_DIR, true);
  return withSessionLock(store, id, () => writeDocSessionLocked(hostRoot, store, session, id, options));
}

function writeDocSessionLocked(hostRoot, store, session, id, options = {}) {
  const file = path.join(store, `${id}.json`);
  const exists = fs.existsSync(file);
  let current = null;
  if (exists) {
    const loaded = loadDocSession(hostRoot, id, options);
    if (!loaded.ok) return loaded;
    current = loaded.session;
    const expectedRevision = Number.isInteger(session.__loadedRevision) ? session.__loadedRevision : session.revision;
    if (current.revision !== expectedRevision) {
      if (isSameSessionContent(current, session)) return { ok: true, session: current, idempotent: true };
      return { ok: false, code: 'session-revision-conflict', currentRevision: current.revision, expectedRevision };
    }
    if (!sameLoadedSessionState(session, current)) return { ok: false, code: 'session-identity-conflict' };
    if (current.status === 'applied') {
      if (session.status === 'applied' && session.afterHash === current.afterHash && session.opId === current.opId) {
        return { ok: true, session: current, idempotent: true };
      }
      return { ok: false, code: 'session-transition-invalid' };
    }
    if (!isLegalSessionTransition(current, session)) return { ok: false, code: 'session-transition-invalid' };
  } else if (!isLegalInitialSession(session)) {
    return { ok: false, code: 'session-transition-invalid' };
  }
  session.schemaVersion = 1;
  session.revision = (current?.revision || 0) + 1;
  const shape = validateSessionShape(session, id);
  if (!shape.ok) return shape;
  const bytes = `${JSON.stringify(session, null, 2)}\n`;
  if (Buffer.byteLength(bytes) > MAX_SESSION_BYTES) return { ok: false, code: 'session-too-large' };
  const written = writeTextAtomically(file, bytes, {
    create: !exists,
    sessionFsInfo: true,
    retryWindowsSessionSharing: exists,
    beforeRenameRetry: () => {
      const latest = loadDocSession(hostRoot, id, options);
      return latest.ok && latest.session.revision === current.revision && sameLoadedSessionState(current, latest.session)
        ? { ok: true } : { ok: false, code: 'session-identity-conflict' };
    },
  });
  if (!written.ok) return written;
  bindLoadedSessionState(session, { ...captureFileIdentity(file), mtimeNs: String(fs.lstatSync(file, { bigint: true }).mtimeNs) }, hashText(bytes));
  if (Object.prototype.hasOwnProperty.call(session, '__loadedRevision')) session.__loadedRevision = session.revision;
  else Object.defineProperty(session, '__loadedRevision', { value: session.revision, writable: true, enumerable: false, configurable: true });
  return { ok: true, session };
}

function withSessionLock(store, id, action) {
  return require('./DocManagedWriteLock.js').withManagedLock(store, id, action);
}

function isSameSessionContent(current, candidate) {
  const clean = (value) => {
    const copy = { ...(value || {}) };
    delete copy.revision;
    delete copy.schemaVersion;
    return JSON.stringify(copy);
  };
  return clean(current) === clean(candidate);
}

function findOpenDocSession(hostRoot, criteria = {}) {
  let dir;
  try { dir = resolveFixedStore(hostRoot, DOC_SESSION_DIR, false); } catch { return { ok: false, code: 'session-missing' }; }
  const now = Date.now();
  const candidates = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const id = name.slice(0, -5);
      if (!SESSION_ID_PATTERN.test(id)) continue;
      const loaded = loadDocSession(hostRoot, id);
      if (!loaded.ok) continue;
      const session = loaded.session;
      if (!['open', 'drafting', 'previewed'].includes(String(session.status || ''))) continue;
      if (Date.parse(String(session.expiresAt || '')) <= now) continue;
      if (!Object.entries(criteria).every(([key, value]) => String(session[key] ?? '') === String(value ?? ''))) continue;
      candidates.push(session);
    } catch {}
  }
  candidates.sort((a, b) => Date.parse(String(b.createdAt || '')) - Date.parse(String(a.createdAt || '')));
  return candidates.length > 0 ? { ok: true, session: candidates[0] } : { ok: false, code: 'session-missing' };
}

function readDocAnswersFile(repoRoot, file, commandName, { strictUtf8 = false } = {}) {
  const rawPath = String(file || '').trim();
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized) return { error: '--answers-file 路径不能为空。' };
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith('/') || path.isAbsolute(rawPath)) {
    return { error: `--answers-file 路径须为仓库相对路径：${rawPath}` };
  }
  if (normalized.split('/').includes('..')) return { error: `--answers-file 路径不能包含 ..：${rawPath}` };
  const abs = path.join(repoRoot, normalized);
  if (!fs.existsSync(abs)) return { error: `批量答案文件不存在：${normalized}` };
  const answerStat = fs.statSync(abs);
  if (!answerStat.isFile()) return { error: `批量答案路径不是文件：${normalized}` };
  if (answerStat.size > 768 * 1024) return { error: '批量答案超过 768KiB 输入预算。' };
  const bytes = fs.readFileSync(abs);
  if (bytes.length > 768 * 1024) return { error: '批量答案超过 768KiB 输入预算。' };
  const text = bytes.toString('utf8');
  if (strictUtf8 && !Buffer.from(text, 'utf8').equals(bytes)) {
    return { error: '批量答案不是有效的 UTF-8 文件。' };
  }
  const inspected = inspectJson(text, 24);
  if (!inspected.ok) return { error: inspected.code === 'json-duplicate-key' ? '批量答案包含重复 JSON 键。' : '批量答案 JSON 无效或超过嵌套/节点预算。' };
  try {
    const answers = JSON.parse(text);
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
      return { error: `${commandName} --answers-file 必须是“字段 ID → 字符串”的 JSON 对象。` };
    }
    if (Object.keys(answers).length === 0) return { error: `${commandName} --answers-file 不能为空对象。` };
    const budget = require('./DocLogicalInput.js').validateInputBudget(answers);
    if (!budget.ok) return { error: budget.message || budget.code };
    return { answers, file: normalized };
  } catch (error) {
    return { error: `批量答案 JSON 解析失败：${error.message}` };
  }
}

function getDocSessionPath(hostRoot, sessionId) {
  const id = String(sessionId || '').trim();
  if (!SESSION_ID_PATTERN.test(id)) throw new Error('session-id-invalid');
  return path.join(resolveFixedStore(hostRoot, DOC_SESSION_DIR, true), `${id}.json`);
}

function createDocSessionId(prefix) {
  const normalized = String(prefix || 'docsession').replace(/[^a-zA-Z0-9_-]+/g, '');
  if (normalized === 'doccreate') return `${normalized}_${crypto.randomBytes(8).toString('hex')}`;
  return `${normalized}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function writeJsonAtomically(absPath, payload) {
  return writeTextAtomically(absPath, `${JSON.stringify(payload, null, 2)}\n`);
}

function writeTextAtomically(absPath, text, options = {}) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmp = `${absPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  let fd;
  let createdIdentity;
  let installed = false;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    const commitCheck = runSynchronousTransactionGuard(options.beforeCommit, { temporaryPath: tmp }, 'doc-transaction-dependency-conflict');
    if (!commitCheck.ok) {
      const error = new Error(commitCheck.code);
      error.code = commitCheck.code;
      error.causeCode = commitCheck.causeCode;
      throw error;
    }
    if (options.create) {
      createdIdentity = captureFileIdentity(tmp);
      fs.linkSync(tmp, absPath);
      installed = true;
      fs.rmSync(tmp);
    } else {
      if (options.retryWindowsSessionSharing && process.platform === 'win32') renameSessionTempWithRetry(tmp, absPath, Buffer.from(text, 'utf8'), options.beforeRenameRetry);
      else fs.renameSync(tmp, absPath);
    }
    return { ok: true, ...(installed ? { createdIdentity } : {}) };
  } catch (error) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(tmp, { force: true }); } catch {}
    const code = error?.code === 'EEXIST' ? 'session-revision-conflict'
      : error?.code === 'session-identity-conflict' ? error.code
      : String(error?.code || '').startsWith('doc-transaction-') ? error.code
        : 'session-write-failed';
    return { ok: false, code, ...(options.sessionFsInfo && code === 'session-write-failed' ? sessionFsErrorDetails(error) : {}), ...(error?.causeCode ? { causeCode: error.causeCode } : {}), ...(installed ? { createdIdentity } : {}) };
  }
}

function sessionFsErrorDetails(error) {
  if (!Number.isInteger(error?.errno) || !/^(?:open|write|fsync|close|link|rename|unlink|lstat)$/.test(error.syscall)) return {};
  try {
    return util.getSystemErrorName(error.errno) === error.code ? {causeCode: error.code, syscall: error.syscall} : {};
  } catch { return {}; }
}

function runSynchronousTransactionGuard(hook, context, fallbackCode) {
  if (typeof hook !== 'function') return { ok: true };
  try {
    const result = hook(context);
    if (result && typeof result.then === 'function') return { ok: false, code: 'doc-transaction-hook-invalid' };
    if (result === false || result?.ok === false) {
      if (result?.code === 'doc-transaction-cas-conflict') return { ok: false, code: result.code };
      return { ok: false, code: fallbackCode, causeCode: result?.causeCode || result?.code || fallbackCode };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, code: fallbackCode, causeCode: error?.code || fallbackCode };
  }
}

function resolveFixedStore(hostRoot, name, create) {
  if (create) fs.mkdirSync(path.resolve(hostRoot), { recursive: true });
  const root = realpath(path.resolve(hostRoot));
  const target = path.join(root, name);
  if (create) fs.mkdirSync(target, { recursive: true });
  const actual = realpath(target);
  if (!isInside(root, actual) || !fs.statSync(actual).isDirectory()) throw new Error('unsafe-store');
  return actual;
}

function readStrictJsonFile(file, storeRoot, kind) {
  let fd;
  try {
    const pre = fs.lstatSync(file, { bigint: true });
    if (!pre.isFile() || pre.isSymbolicLink() || pre.nlink !== 1n) return { ok: false, code: `${kind}-path-unsafe` };
    const actual = realpath(file);
    if (!isInside(storeRoot, actual)) return { ok: false, code: `${kind}-path-unsafe` };
    if (pre.size > BigInt(MAX_SESSION_BYTES)) return { ok: false, code: `${kind}-too-large` };
    fd = fs.openSync(file, fs.constants.O_RDONLY | Number(fs.constants.O_NOFOLLOW || 0));
    const before = fs.fstatSync(fd, { bigint: true });
    const size = Number(before.size);
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) { const count = fs.readSync(fd, bytes, offset, size - offset, offset); if (!count) break; offset += count; }
    const after = fs.fstatSync(fd, { bigint: true });
    const post = fs.lstatSync(file, { bigint: true });
    if (offset !== size || before.ino !== after.ino || after.ino !== post.ino || before.size !== after.size || after.size !== post.size || before.mtimeNs !== after.mtimeNs || after.mtimeNs !== post.mtimeNs) return { ok: false, code: `${kind}-read-race` };
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) return { ok: false, code: `${kind}-utf8-invalid` };
    const inspected = inspectJson(text);
    if (!inspected.ok) return { ok: false, code: `${kind}-${inspected.code}` };
    return { ok: true, value: JSON.parse(text), identity: { dev: String(post.dev), ino: String(post.ino), size: String(post.size), nlink: String(post.nlink), mtimeNs: String(post.mtimeNs) }, rawHash: hashText(text) };
  } catch (error) {
    return { ok: false, code: error?.code === 'ENOENT' ? `${kind}-missing` : `${kind}-path-unsafe` };
  } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

function inspectJson(text, maxDepth = 64) {
  try {
    let index = 0; let nodes = 0;
    const ws = () => { while (/\s/.test(text[index] || '')) index += 1; };
    const str = () => { const start = index++; while (index < text.length) { if (text[index] === '\\') index += 2; else if (text[index] === '"') { index += 1; return JSON.parse(text.slice(start, index)); } else index += 1; } throw new Error('string'); };
    const value = (depth = 0) => {
      if (++nodes > 10000 || depth > maxDepth) throw { limit: true }; ws();
      if (text[index] === '{') { index += 1; const keys = new Set(); ws(); while (text[index] !== '}') { if (text[index] !== '"') throw new Error('key'); const key = str(); if (keys.has(key)) throw { duplicate: true }; keys.add(key); ws(); if (text[index++] !== ':') throw new Error('colon'); value(depth + 1); ws(); if (text[index] === ',') { index += 1; ws(); continue; } if (text[index] !== '}') throw new Error('end'); } index += 1; return; }
      if (text[index] === '[') { index += 1; ws(); while (text[index] !== ']') { value(depth + 1); ws(); if (text[index] === ',') { index += 1; ws(); continue; } if (text[index] !== ']') throw new Error('end'); } index += 1; return; }
      if (text[index] === '"') { str(); return; }
      const match = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(index)); if (!match) throw new Error('value'); index += match[0].length;
    };
    value(); ws(); if (index !== text.length) throw new Error('trailing'); return { ok: true };
  } catch (error) { return { ok: false, code: error?.duplicate ? 'json-duplicate-key' : error?.limit ? 'json-limit' : 'json-parse' }; }
}

function validateSessionShape(session, expectedId) {
  if (!session || typeof session !== 'object' || Array.isArray(session) || session.schemaVersion !== 1 || session.id !== expectedId || !Number.isInteger(session.revision) || session.revision < 0) return { ok: false, code: 'session-schema-invalid' };
  if (!['doc.create', 'doc.update'].includes(session.operation)) return { ok: false, code: 'session-schema-invalid' };
  if (!['start', 'answer', 'preview', 'apply'].includes(session.phase) || !['open', 'drafting', 'previewed', 'applied'].includes(session.status)) return { ok: false, code: 'session-schema-invalid' };
  if (!Number.isFinite(Date.parse(String(session.expiresAt || '')))) return { ok: false, code: 'session-schema-invalid' };
  return { ok: true };
}

function isLegalInitialSession(session) { return (session.phase === 'start' && session.status === 'open') || (session.phase === 'answer' && session.status === 'drafting'); }
function isLegalSessionTransition(before, after) {
  const from = `${before.phase}/${before.status}`; const to = `${after.phase}/${after.status}`;
  const allowed = {
    'start/open': new Set(['start/open', 'answer/drafting', 'preview/previewed']),
    'answer/drafting': new Set(['answer/drafting', 'preview/previewed']),
    'preview/previewed': new Set(['answer/drafting', 'preview/previewed', 'apply/applied']),
  };
  return allowed[from]?.has(to) === true;
}

function executeDocWriteTransaction(options = {}) {
  if (options.logicalSession) return require('./DocSingleWriteTransaction.js').executeSingleDocWriteTransaction(options, { resolveFixedStore, writeTextAtomically, buildDocOperationProof, readStrictJsonFile });
  if (!options.documentLockHeld && ['doc.create', 'doc.update', 'doc.split-section'].includes(options.operation)) {
    return require('./DocManagedWriteLock.js').withDocWriteLock(options, () => executeDocWriteTransaction({ ...options, documentLockHeld: true }));
  }
  const repoRoot = realpath(path.resolve(options.repoRoot));
  const hostRoot = path.resolve(options.hostRoot);
  const operation = String(options.operation || '');
  if (operation === 'doc.index.recovery.apply') {
    return executeDocBatchWriteTransaction(options, createDocBatchTransactionHelpers(hostRoot, repoRoot));
  }
  if (Object.prototype.hasOwnProperty.call(options, 'batch')) return { ok: false, code: 'doc-transaction-schema-invalid' };
  if (!['doc.create', 'doc.update', 'doc.split-section'].includes(operation)) return { ok: false, code: 'doc-transaction-operation-invalid' };
  if (!isSafeDocPath(options.file) || !isFixedProofPath(options.proofFile)) return { ok: false, code: 'doc-transaction-path-invalid' };
  const beforeText = options.beforeText == null ? null : String(options.beforeText);
  const afterText = String(options.afterText ?? '');
  if ((operation === 'doc.create') !== (beforeText === null) || !isManagedMarkdownText(afterText) || (beforeText !== null && !isManagedMarkdownText(beforeText))) {
    return { ok: false, code: 'doc-transaction-schema-invalid' };
  }
  const safeTarget = resolveSafeDocWriteTarget({ root: repoRoot, file: options.file, create: options.beforeText == null });
  if (!safeTarget.ok) return { ok: false, code: 'doc-transaction-path-invalid', causeCode: safeTarget.code };
  const target = safeTarget.absolute;
  const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
  if (current !== beforeText) return { ok: false, code: 'doc-transaction-cas-conflict' };
  const beforeIdentity = current === null ? null : captureFileIdentity(target);
  const id = `doctx_${crypto.randomBytes(8).toString('hex')}`;
  const journalDir = resolveFixedStore(hostRoot, DOC_TRANSACTION_DIR, true);
  const journalPath = path.join(journalDir, `${id}.json`);
  const journal = {
    schema: TRANSACTION_SCHEMA, schemaVersion: 1, id, kind: 'write', operation, state: 'prepared',
    file: options.file, proofFile: options.proofFile, beforeText, afterText,
    beforeHash: beforeText === null ? null : hashText(beforeText), afterHash: hashText(afterText), targetIdentity: null,
    createdAt: new Date().toISOString(),
  };
  const prepared = writeJsonAtomically(journalPath, journal);
  if (!prepared.ok) return { ok: false, code: 'doc-transaction-journal-failed' };
  let transactionTemporaryRef = '';
  const targetWrite = writeTextAtomically(target, journal.afterText, {
    create: current === null,
    beforeCommit(write) {
      transactionTemporaryRef = path.relative(repoRoot, write.temporaryPath).split(path.sep).join('/');
      const dependencyCheck = runSynchronousTransactionGuard(options.beforeCommit, {
        journalRef: path.relative(repoRoot, journalPath).split(path.sep).join('/'),
        temporaryRef: transactionTemporaryRef,
        file: options.file,
        target,
        beforeText,
        afterText,
        beforeHash: journal.beforeHash,
        afterHash: journal.afterHash,
        targetIdentity: beforeIdentity,
      }, 'doc-transaction-dependency-conflict');
      if (!dependencyCheck.ok) return dependencyCheck;
      const liveTarget = resolveSafeDocWriteTarget({ root: repoRoot, file: options.file, create: current === null });
      if (!liveTarget.ok) return { ok: false, code: 'doc-transaction-cas-conflict' };
      const liveText = fs.existsSync(liveTarget.absolute) ? fs.readFileSync(liveTarget.absolute, 'utf8') : null;
      if (liveText !== beforeText) return { ok: false, code: 'doc-transaction-cas-conflict' };
      if (beforeIdentity && !sameAdoptionIdentity(captureFileIdentity(liveTarget.absolute), beforeIdentity)) {
        return { ok: false, code: 'doc-transaction-cas-conflict' };
      }
      return { ok: true };
    },
  });
  if (!targetWrite.ok) {
    fs.rmSync(journalPath, { force: true });
    return {
      ok: false,
      code: targetWrite.code?.startsWith('doc-transaction-') ? targetWrite.code : 'doc-transaction-target-failed',
      ...(targetWrite.causeCode ? { causeCode: targetWrite.causeCode } : {}),
    };
  }
  journal.state = 'target-written';
  journal.targetIdentity = captureFileIdentity(target);
  const committed = writeJsonAtomically(journalPath, journal);
  if (!committed.ok) {
    const rollback = rollbackDocTransactionTarget({
      repoRoot, file: options.file, target, beforeText: current,
      afterText, afterIdentity: journal.targetIdentity,
    });
    if (!rollback.ok) return { ok: false, code: 'doc-transaction-rollback-failed', causeCode: rollback.code, journalId: id, recoveryRequired: true };
    fs.rmSync(journalPath, { force: true });
    return { ok: false, code: 'doc-transaction-journal-failed' };
  }
  const dependencyCheck = runSynchronousTransactionGuard(options.afterTargetWrite, {
    journalRef: path.relative(repoRoot, journalPath).split(path.sep).join('/'),
    temporaryRef: transactionTemporaryRef,
    file: options.file,
    target,
    beforeText,
    afterText,
    beforeHash: journal.beforeHash,
    afterHash: journal.afterHash,
    targetIdentity: journal.targetIdentity,
  }, 'doc-transaction-dependency-conflict');
  if (!dependencyCheck.ok) {
    const safeCurrent = resolveSafeDocWriteTarget({ root: repoRoot, file: options.file, create: false });
    let stillOwnsTarget = false;
    if (safeCurrent.ok) {
      try {
        stillOwnsTarget = fs.readFileSync(safeCurrent.absolute, 'utf8') === afterText
          && sameAdoptionIdentity(captureFileIdentity(safeCurrent.absolute), journal.targetIdentity);
      } catch {}
    }
    if (!stillOwnsTarget) return { ok: false, code: 'doc-transaction-rollback-failed', journalId: id, recoveryRequired: true };
    const rollback = rollbackDocTransactionTarget({
      repoRoot, file: options.file, target, beforeText: current,
      afterText, afterIdentity: journal.targetIdentity,
    });
    if (!rollback.ok) return { ok: false, code: 'doc-transaction-rollback-failed', causeCode: rollback.code, journalId: id, recoveryRequired: true };
    fs.rmSync(journalPath, { force: true });
    return {
      ok: false,
      code: dependencyCheck.code || 'doc-transaction-dependency-conflict',
      ...(dependencyCheck.causeCode ? { causeCode: dependencyCheck.causeCode } : {}),
    };
  }
  try { proofPublication.writeTransactionProof(options, journal, journalPath, writeJsonAtomically); }
  catch (error) {
    if (error?.recoveryRequired) return proofPublication.recoveryFailure(error, id);
    const rollback = rollbackDocTransactionTarget({
      repoRoot, file: options.file, target, beforeText: current,
      afterText, afterIdentity: journal.targetIdentity,
    });
    if (!rollback.ok) return { ok: false, code: 'doc-transaction-rollback-failed', causeCode: rollback.code, journalId: id, recoveryRequired: true };
    return proofPublication.finishFailure(journalPath, id, error, journal, options.repoRoot);
  }
  return proofPublication.finishSuccess(journalPath, id);
}

function executeDocArchiveTransaction(options = {}) {
  if (!options.documentLockHeld) return require('./DocManagedWriteLock.js').withDocWriteLock({ ...options, file: options.sourceFile }, () => executeDocArchiveTransaction({ ...options, documentLockHeld: true }));
  if (!isSafeDocPath(options.sourceFile) || !isFixedArchivePath(options.archiveFile, options.sourceFile) || !isFixedProofPath(options.proofFile)) {
    return { ok: false, code: 'doc-transaction-path-invalid' };
  }
  const source = resolveSafeDocWriteTarget({ root: options.repoRoot, file: options.sourceFile, create: false });
  const archive = resolveSafeDocWriteTarget({ root: options.repoRoot, file: options.archiveFile, create: true });
  if (!source.ok || !archive.ok) return { ok: false, code: 'doc-transaction-path-invalid', causeCode: source.code || archive.code };
  const sourceText = fs.readFileSync(source.absolute, 'utf8');
  if (!isManagedMarkdownText(sourceText)) return { ok: false, code: 'doc-transaction-schema-invalid' };
  const id = `doctx_${crypto.randomBytes(8).toString('hex')}`;
  const journalDir = resolveFixedStore(options.hostRoot, DOC_TRANSACTION_DIR, true);
  const journalPath = path.join(journalDir, `${id}.json`);
  const journal = {
    schema: TRANSACTION_SCHEMA, schemaVersion: 1, id, kind: 'archive', operation: 'doc.archive', state: 'prepared',
    sourceFile: options.sourceFile, file: options.archiveFile, proofFile: options.proofFile,
    sourceHash: hashText(sourceText), sourceIdentity: captureFileIdentity(source.absolute), createdAt: new Date().toISOString(),
  };
  const prepared = writeJsonAtomically(journalPath, journal);
  if (!prepared.ok) return { ok: false, code: 'doc-transaction-journal-failed' };
  try {
    fs.renameSync(source.absolute, archive.absolute);
    journal.state = 'target-written';
    const committed = writeJsonAtomically(journalPath, journal);
    if (!committed.ok) throw new Error('journal-write-failed');
    proofPublication.writeTransactionProof(options, journal, journalPath, writeJsonAtomically);
    fs.rmSync(journalPath, { force: true });
    return { ok: true, id };
  } catch (error) {
    if (error?.recoveryRequired) return proofPublication.recoveryFailure(error, id);
    const rollback = rollbackArchiveTarget(source.absolute, archive.absolute);
    if (!rollback.ok) return { ok: false, code: 'doc-transaction-rollback-failed', causeCode: rollback.code, journalId: id, recoveryRequired: true };
    return proofPublication.finishFailure(journalPath, id, error, journal, options.repoRoot);
  }
}

function executeDocProofTransaction(options = {}) {
  if (!options.documentLockHeld) return require('./DocManagedWriteLock.js').withDocWriteLock(options, () => executeDocProofTransaction({ ...options, documentLockHeld: true }));
  if (options.operation !== 'doc.proof.refresh' || !isSafeDocPath(options.file) || !isFixedProofPath(options.proofFile)) {
    return { ok: false, code: 'doc-transaction-path-invalid' };
  }
  const id = `doctx_${crypto.randomBytes(8).toString('hex')}`;
  const journalDir = resolveFixedStore(options.hostRoot, DOC_TRANSACTION_DIR, true);
  const journalPath = path.join(journalDir, `${id}.json`);
  const journal = {
    schema: TRANSACTION_SCHEMA, schemaVersion: 1, id, kind: 'proof', operation: 'doc.proof.refresh', state: 'prepared',
    file: options.file, proofFile: options.proofFile, createdAt: new Date().toISOString(),
  };
  const prepared = writeJsonAtomically(journalPath, journal);
  if (!prepared.ok) return { ok: false, code: 'doc-transaction-journal-failed' };
  try {
    proofPublication.writeTransactionProof(options, journal, journalPath, writeJsonAtomically);
    fs.rmSync(journalPath, { force: true });
    return { ok: true, id };
  } catch (error) {
    if (error?.recoveryRequired) return proofPublication.recoveryFailure(error, id);
    return proofPublication.finishFailure(journalPath, id, error, journal, options.repoRoot);
  }
}

function executeDocHistoryAdoptionTransaction(options = {}) {
  if (options.operation !== 'doc.history.adopt.apply'
    || !isFixedProofPath(options.proofFile)
    || !/^sha256:[a-f0-9]{64}$/.test(String(options.proofHash || ''))
    || !Array.isArray(options.targets) || options.targets.length === 0
    || typeof options.writeProof !== 'function') return { ok: false, code: 'doc-transaction-path-invalid' };
  let repoRoot;
  let hostRoot;
  let proofDir;
  let journalDir;
  try {
    repoRoot = realpath(path.resolve(options.repoRoot));
    hostRoot = realpath(path.resolve(options.hostRoot));
    proofDir = resolveFixedStore(hostRoot, DOC_OP_DIR, true);
    journalDir = resolveFixedStore(hostRoot, DOC_TRANSACTION_DIR, true);
    if (!isInside(repoRoot, proofDir) || !isInside(repoRoot, journalDir)) return { ok: false, code: 'doc-transaction-path-invalid' };
  } catch { return { ok: false, code: 'doc-transaction-path-invalid' }; }
  const proofName = path.posix.basename(options.proofFile);
  const proofPath = path.join(proofDir, proofName);
  if (path.relative(proofDir, proofPath) !== proofName || options.proofFile !== `.openfsn/aiaudit/${DOC_OP_DIR}/${proofName}`) {
    return { ok: false, code: 'doc-transaction-path-invalid' };
  }
  try { fs.lstatSync(proofPath); return { ok: false, code: 'doc-transaction-proof-exists' }; }
  catch (error) { if (error?.code !== 'ENOENT') return { ok: false, code: 'doc-transaction-path-invalid' }; }
  const checked = validateAdoptionTargets(repoRoot, options.targets);
  if (!checked.ok) return checked;
  const id = `doctx_${crypto.randomBytes(8).toString('hex')}`;
  const journalPath = path.join(journalDir, `${id}.json`);
  const journal = {
    schema: TRANSACTION_SCHEMA, schemaVersion: 1, id, kind: 'history-adoption',
    operation: options.operation, state: 'prepared', proofFile: options.proofFile,
    proofHash: options.proofHash, targets: checked.targets, createdAt: new Date().toISOString(),
  };
  const journalWrite = writeJsonAtomically(journalPath, journal);
  if (!journalWrite.ok) return { ok: false, code: 'doc-transaction-journal-failed' };
  let journalIdentity;
  try { journalIdentity = captureFileIdentity(journalPath); }
  catch { return { ok: false, code: 'doc-transaction-journal-failed', journalId: id, recoveryRequired: true }; }
  const casBeforeProof = validateAdoptionTargets(repoRoot, checked.targets);
  if (!casBeforeProof.ok) {
    return removeAdoptionJournal(journalPath, journalIdentity)
      ? { ...casBeforeProof, code: 'doc-transaction-target-conflict' }
      : { ok: false, code: 'doc-transaction-rollback-failed', journalId: id, recoveryRequired: true };
  }
  try { proofPublication.writeTransactionProof(options, journal, journalPath, writeJsonAtomically, journalIdentity); }
  catch (error) {
    if (error?.recoveryRequired) return proofPublication.recoveryFailure(error, id);
    const proofIdentity = identifyOwnedAdoptionProof(proofPath, proofName, options.proofHash);
    const proofRemoved = proofIdentity ? removeOwnedAdoptionProof(proofPath, proofIdentity, options.proofHash) : !pathExists(proofPath);
    const journalRemoved = proofRemoved && removeAdoptionJournal(journalPath, journalIdentity);
    if (!proofRemoved || !journalRemoved) return { ok: false, code: 'doc-transaction-rollback-failed', journalId: id, recoveryRequired: true };
    return { ok: false, code: 'doc-transaction-proof-failed' };
  }
  const proofIdentity = identifyOwnedAdoptionProof(proofPath, proofName, options.proofHash);
  if (!proofIdentity) {
    return { ok: false, code: 'doc-transaction-proof-hash-mismatch', journalId: id, recoveryRequired: true };
  }
  const casAfterProof = validateAdoptionTargets(repoRoot, checked.targets);
  if (!casAfterProof.ok) {
    const proofRemoved = removeOwnedAdoptionProof(proofPath, proofIdentity, options.proofHash);
    const journalRemoved = proofRemoved && removeAdoptionJournal(journalPath, journalIdentity);
    if (!proofRemoved || !journalRemoved) return { ok: false, code: 'doc-transaction-rollback-failed', journalId: id, recoveryRequired: true };
    return { ok: false, code: 'doc-transaction-target-conflict' };
  }
  if (!removeAdoptionJournal(journalPath, journalIdentity)) return { ok: false, code: 'doc-transaction-journal-failed', journalId: id, recoveryRequired: true };
  return { ok: true, id };
}

function validateAdoptionTargets(repoRoot, targets) {
  const files = new Set();
  const checked = [];
  for (const target of targets) {
    if (!target || !isSafeDocPath(target.file) || files.has(target.file)
      || !/^sha256:[a-f0-9]{64}$/.test(String(target.rawHash || ''))
      || !isOneLinkIdentity(target.identity)) return { ok: false, code: 'doc-transaction-path-invalid' };
    files.add(target.file);
    const safe = resolveSafeDocWriteTarget({ root: repoRoot, file: target.file, create: false });
    if (!safe.ok) return { ok: false, code: 'doc-transaction-path-invalid' };
    const current = readStableDocTarget(repoRoot, target.file);
    if (!current.ok) return { ok: false, code: 'doc-transaction-path-invalid' };
    if (!sameAdoptionIdentity(current.identity, target.identity)
      || hashRawDocumentContent(current.bytes) !== target.rawHash
      || !isManagedMarkdownText(current.bytes.toString('utf8'))
      || !Buffer.from(current.bytes.toString('utf8'), 'utf8').equals(current.bytes)) {
      return { ok: false, code: 'doc-transaction-target-conflict' };
    }
    checked.push({ file: target.file, rawHash: target.rawHash, identity: target.identity });
  }
  return { ok: true, targets: checked };
}

function rollbackDocTransactionTarget(options) {
  const { repoRoot, file, target, beforeText, afterText, afterIdentity } = options;
  const verifyCurrent = () => {
    const safe = resolveSafeDocWriteTarget({ root: repoRoot, file, create: false });
    if (!safe.ok) return { ok: false, code: 'doc-transaction-cas-conflict' };
    try {
      if (fs.readFileSync(safe.absolute, 'utf8') !== afterText
        || !sameAdoptionIdentity(captureFileIdentity(safe.absolute), afterIdentity)) return { ok: false, code: 'doc-transaction-cas-conflict' };
    } catch { return { ok: false, code: 'doc-transaction-cas-conflict' }; }
    return { ok: true };
  };
  if (beforeText === null) {
    const current = verifyCurrent();
    if (!current.ok) return current;
    try { fs.rmSync(target); return pathExists(target) ? { ok: false, code: 'rollback-target-remains' } : { ok: true }; }
    catch (error) { return { ok: false, code: error?.code || 'rollback-write-failed' }; }
  }
  return writeTextAtomically(target, beforeText, { beforeCommit: verifyCurrent });
}

function identifyOwnedAdoptionProof(file, proofName, expectedHash) {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) return null;
    const bytes = fs.readFileSync(file);
    const payload = JSON.parse(bytes.toString('utf8'));
    if (hashRawDocumentContent(bytes) !== expectedHash || payload.opId !== proofName.slice(0, -5)
      || payload.operation !== 'doc.history.adopt.apply') return null;
    return { dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size), nlink: String(stat.nlink) };
  } catch { return null; }
}

function removeOwnedAdoptionProof(file, expectedIdentity, expectedHash) {
  const current = identifyOwnedAdoptionProof(file, path.basename(file), expectedHash);
  if (!current || !sameAdoptionIdentity(current, expectedIdentity)) return false;
  try { fs.rmSync(file); return !pathExists(file); } catch { return false; }
}

function removeAdoptionJournal(file, expectedIdentity) {
  try {
    const current = captureFileIdentity(file);
    if (!sameAdoptionIdentity(current, expectedIdentity)) return false;
    fs.rmSync(file);
    return !pathExists(file);
  } catch { return false; }
}

function sameAdoptionIdentity(left, right) {
  return isOneLinkIdentity(left) && isOneLinkIdentity(right)
    && ['dev', 'ino', 'size', 'nlink'].every((key) => left[key] === right[key]);
}

function isOneLinkIdentity(value) {
  return Boolean(value && typeof value === 'object' && ['dev', 'ino', 'size', 'nlink'].every((key) => /^\d+$/.test(String(value[key] || ''))) && value.nlink === '1');
}

function pathExists(file) {
  try { fs.lstatSync(file); return true; } catch { return false; }
}

function recoverDocWriteTransactions(options = {}) {
  const repoRoot = realpath(path.resolve(options.repoRoot));
  return recoverDocWriteTransactionsCore(options, {
    readStrictJsonFile,
    resolveFixedStore,
    writeTextAtomically,
    ...createDocBatchTransactionHelpers(options.hostRoot, repoRoot),
  });
}

function createDocBatchTransactionHelpers(hostRoot, repoRoot) {
  return {
    hostRoot,
    repoRoot,
    maxJournalBytes: MAX_SESSION_BYTES,
    resolveFixedStore,
    resolveSafeDocWriteTarget,
    readStableTarget,
    writeTextAtomically,
    buildDocOperationProof,
    validateDocBatchWriteJournal,
    validateDocBatchRootProof,
    isFixedProofPath,
    isInside,
    isManagedMarkdownText,
    isSafeDocPath,
    realpath,
  };
}

module.exports = {
  proofPublicationStore: { resolveFixedStore, writeTextAtomically, writeJsonAtomically },
  DOC_SESSION_DIR,
  DOC_CREATE_SESSION_TTL_MS,
  DOC_UPDATE_SESSION_TTL_MS,
  DOC_TRANSACTION_DIR,
  createDocSessionId,
  createDocSessionStore,
  findOpenDocSession,
  readDocAnswersFile,
  getDocSessionPath,
  loadDocSession,
  writeDocSession,
  writeTextAtomically,
  executeDocWriteTransaction,
  executeDocArchiveTransaction,
  executeDocProofTransaction,
  executeDocHistoryAdoptionTransaction,
  recoverDocWriteTransactions,
};
