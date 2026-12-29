// @aiep single-document-logical-transaction-plan#feature/transaction
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ownInstance = crypto.randomBytes(16).toString('hex');
const documentCapabilities = new WeakMap();

function processExists(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'ESRCH' ? false : null; }
}

function lockIdentity(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 2n) throw new Error('unsafe-lock');
  return `${stat.dev}:${stat.ino}:${stat.size}`;
}

function removeOwned(file, identity, text) {
  try {
    if (lockIdentity(file) !== identity || fs.readFileSync(file, 'utf8') !== text) return false;
    fs.unlinkSync(file);
    return true;
  } catch (error) { return error.code === 'ENOENT'; }
}

function reclaimLock(file, store, name) {
  try {
    const identity = lockIdentity(file);
    const text = fs.readFileSync(file, 'utf8');
    const owner = JSON.parse(text);
    const instance = owner.schema === 'DocWriteLockV2' ? owner.instance : owner.start;
    if (!['DocWriteLockV1', 'DocWriteLockV2'].includes(owner.schema) || !Number.isInteger(owner.pid) || owner.pid < 1
      || !(owner.schema === 'DocWriteLockV2' ? /^[a-f0-9]{32}$/.test(instance) : /^\d+$/.test(instance)) || !/^[a-f0-9]{32}$/.test(owner.token)
      || owner.source !== `${path.basename(file)}.owner-${owner.pid}-${instance}-${owner.token}`) return false;
    if (processExists(owner.pid) !== false) return false;
    // 活 PID（含复用）及不可确认状态均不抢；接管还须核对本次 owner 的随机身份和原始字节。
    const result = withManagedLock(store, `${name}_reclaim`, () => {
      if (processExists(owner.pid) !== false || !removeOwned(file, identity, text)) return { ok: false };
      removeOwned(path.join(path.dirname(file), owner.source), identity, text);
      return { ok: true };
    });
    return result.ok;
  } catch { return false; }
}

function matchesOrphanOwner(name, match, text) {
  const base = { pid: Number(match[1]), token: match[3], source: name };
  const candidates = [];
  if (/^[a-f0-9]{32}$/.test(match[2])) candidates.push({ schema: 'DocWriteLockV2', pid: base.pid, instance: match[2], token: base.token, source: name });
  if (/^\d+$/.test(match[2])) candidates.push({ schema: 'DocWriteLockV1', pid: base.pid, start: match[2], token: base.token, source: name });
  try {
    const owner = JSON.parse(text);
    return candidates.some((expected) => JSON.stringify(Object.keys(owner).sort()) === JSON.stringify(Object.keys(expected).sort())
      && Object.keys(expected).every((key) => owner[key] === expected[key]));
  } catch {
    // 初始化尚未写完时，文件名已绑定完整 owner；只接受唯一预期 owner 字节的前缀。
    return candidates.some((expected) => (JSON.stringify(expected) + '\n').startsWith(text));
  }
}

function withManagedLock(store, name, action, options = {}) {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) return { ok: false, code: 'doc-lock-key-invalid' };
  const lock = path.join(store, `${name}.lock`);
  const token = crypto.randomBytes(16).toString('hex');
  for (const candidate of fs.readdirSync(store)) {
    if (!candidate.startsWith(`${name}.lock.owner-`)) continue;
    const match = /\.owner-(\d+)-(\d+|[a-f0-9]{32})-([a-f0-9]{32})$/.exec(candidate);
    if (!match) continue;
    if (processExists(Number(match[1])) !== false) continue;
    const orphan = path.join(store, candidate);
    try {
      const captured = lockIdentity(orphan);
      const text = fs.readFileSync(orphan, 'utf8');
      if (fs.lstatSync(orphan).nlink === 2 && (!fs.existsSync(lock) || lockIdentity(lock) !== captured || fs.readFileSync(lock, 'utf8') !== text)) return { ok: false, code: 'doc-lock-owner-conflict', recoveryRequired: true };
      if (!matchesOrphanOwner(candidate, match, text) || processExists(Number(match[1])) !== false || !removeOwned(orphan, captured, text)) return { ok: false, code: 'doc-lock-owner-conflict', recoveryRequired: true };
    } catch { return { ok: false, code: 'doc-lock-owner-conflict', recoveryRequired: true }; }
  }
  const source = `${lock}.owner-${process.pid}-${ownInstance}-${token}`;
  const text = JSON.stringify({ schema: 'DocWriteLockV2', pid: process.pid, instance: ownInstance, token, source: path.basename(source) }) + '\n';
  let identity;
  try {
    const fd = fs.openSync(source, 'wx', 0o600);
    try { options.checkpoint?.('owner-opened'); fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    identity = lockIdentity(source);
    options.checkpoint?.('owner-durable');
    for (let attempt = 0; ; attempt += 1) {
      try { fs.linkSync(source, lock); break; }
      catch (error) {
        if (error.code !== 'EEXIST' || attempt > 0 || !reclaimLock(lock, store, name)) return { ok: false, code: 'session-lock-conflict' };
      }
    }
    options.checkpoint?.('owner-linked');
    fs.unlinkSync(source);
    return action({ lock, identity, text });
  } catch (error) {
    return { ok: false, code: error.code || 'session-lock-failed' };
  } finally {
    if (identity) { removeOwned(source, identity, text); removeOwned(lock, identity, text); }
    options.checkpoint?.('released');
  }
}

function documentLockKey(repoRoot, file) {
  let current = path.resolve(repoRoot, file);
  const missing = [];
  while (!fs.existsSync(current)) { missing.unshift(path.basename(current)); current = path.dirname(current); }
  let resolved = path.join(fs.realpathSync.native(current), ...missing);
  if (process.platform === 'win32') resolved = resolved.toLowerCase();
  return `document_${crypto.createHash('sha256').update(resolved).digest('hex')}`;
}

function withDocWriteLock(options, action) {
  const store = path.resolve(options.hostRoot, 'doc-transactions');
  fs.mkdirSync(store, { recursive: true });
  const actual = fs.realpathSync.native(store);
  if (fs.lstatSync(store).isSymbolicLink() || actual !== path.join(fs.realpathSync.native(options.hostRoot), 'doc-transactions')) return { ok: false, code: 'doc-lock-store-unsafe' };
  const key = documentLockKey(options.repoRoot, options.file);
  return withManagedLock(store, key, (owned) => {
    const capability = Object.freeze({});
    documentCapabilities.set(capability, { ...owned, root: fs.realpathSync.native(options.repoRoot), key });
    try { return action(capability); } finally { documentCapabilities.delete(capability); }
  }, { checkpoint: options.lockCheckpoint });
}

function getOwnedDocumentLock(capability, repoRoot, file) {
  let fd;
  try {
    const owned = documentCapabilities.get(capability);
    const root = fs.realpathSync.native(repoRoot);
    if (!owned || root !== owned.root || documentLockKey(root, file) !== owned.key) return null;
    const beforePath = fs.lstatSync(owned.lock, { bigint: true });
    if (!beforePath.isFile() || beforePath.isSymbolicLink() || beforePath.nlink !== 1n
      || `${beforePath.dev}:${beforePath.ino}:${beforePath.size}` !== owned.identity) return null;
    fd = fs.openSync(owned.lock, fs.constants.O_RDONLY | Number(fs.constants.O_NOFOLLOW || 0));
    const before = fs.fstatSync(fd, { bigint: true });
    const [dev, ino, size] = owned.identity.split(':');
    const same = (left, right) => right.isFile() && !right.isSymbolicLink() && right.nlink === 1n
      && (process.platform === 'win32' || left.dev === right.dev)
      && ['ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => left[key] === right[key]);
    if ((process.platform !== 'win32' && String(before.dev) !== dev) || String(before.ino) !== ino
      || String(before.size) !== size || !same(beforePath, before)) return null;
    const bytes = fs.readFileSync(fd);
    const after = fs.fstatSync(fd, { bigint: true });
    const afterPath = fs.lstatSync(owned.lock, { bigint: true });
    if (!bytes.equals(Buffer.from(owned.text, 'utf8')) || !same(before, after) || !same(before, afterPath)) return null;
    const ref = path.relative(root, owned.lock).split(path.sep).join('/');
    if (!ref || ref.startsWith('../') || path.isAbsolute(ref)) return null;
    return ref;
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function getProcessInstance() { return { pid: process.pid, instance: ownInstance }; }
function inactiveProcessInstance(owner) { return processExists(owner.pid) === false; }
module.exports = { withManagedLock, withDocWriteLock, documentLockKey, getOwnedDocumentLock, getProcessInstance, inactiveProcessInstance };
