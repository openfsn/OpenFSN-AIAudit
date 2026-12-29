// @aiep unified-local-event-log-plan#feature/fields-search
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SNAPSHOT_VERSION = 1;
const DEFAULT_SNAPSHOT_TTL_MS = 5 * 60 * 1000;
const MAX_SNAPSHOT_TTL_MS = 15 * 60 * 1000;
const MAX_SNAPSHOTS = 64;
const MAX_SNAPSHOT_BYTES = 1024 * 1024;
const SNAPSHOT_ID_PATTERN = /^[a-f0-9]{32}$/;
const SAFE_FILE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

class QuerySnapshotValidationError extends Error {
  constructor(code = 'INVALID_CURSOR') {
    super(code);
    this.name = 'QuerySnapshotValidationError';
    this.code = code;
  }
}

class QuerySnapshotStorageError extends Error {
  constructor(code = 'EVENT_QUERY_SNAPSHOT_CORRUPT') {
    super(code);
    this.name = 'QuerySnapshotStorageError';
    this.code = code;
  }
}

function invalid(code = 'INVALID_CURSOR') {
  throw new QuerySnapshotValidationError(code);
}

function corrupt() {
  throw new QuerySnapshotStorageError();
}

function resolveQueryRoot(projectsRoot) {
  const stateRoot = path.resolve(projectsRoot, '..', '..', '..');
  return path.join(stateRoot, 'query', 'v1');
}

function ensurePrivateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(directory, 0o700); } catch {
    if (process.platform !== 'win32') throw new Error('QUERY_STATE_PERMISSION_FAILED');
  }
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('QUERY_STATE_INVALID');
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) throw new Error('QUERY_STATE_PERMISSION_FAILED');
}

function writePrivateFile(file, content) {
  const directory = path.dirname(file);
  ensurePrivateDirectory(directory);
  const temporary = path.join(directory, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, content, { encoding: 'utf8' });
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, file);
    try { fs.chmodSync(file, 0o600); } catch {
      if (process.platform !== 'win32') throw new Error('QUERY_STATE_PERMISSION_FAILED');
    }
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    try { fs.unlinkSync(temporary); } catch { /* 已原子替换或清理完成。 */ }
  }
}

function loadOrCreateSigningKey(projectsRoot) {
  const root = resolveQueryRoot(projectsRoot);
  ensurePrivateDirectory(root);
  const keyFile = path.join(root, 'cursor.key');
  if (!fs.existsSync(keyFile)) {
    const key = crypto.randomBytes(32).toString('base64url');
    try {
      const descriptor = fs.openSync(keyFile, 'wx', 0o600);
      try {
        fs.writeFileSync(descriptor, key, { encoding: 'utf8' });
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
  const stat = fs.lstatSync(keyFile);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 128) throw new Error('QUERY_KEY_INVALID');
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) throw new Error('QUERY_KEY_PERMISSION_FAILED');
  const encoded = fs.readFileSync(keyFile, 'utf8').trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(encoded)) throw new Error('QUERY_KEY_INVALID');
  return Buffer.from(encoded, 'base64url');
}

function safeSnapshotFile(root, snapshotId) {
  if (!SNAPSHOT_ID_PATTERN.test(snapshotId)) invalid();
  return path.join(root, 'snapshots', `${snapshotId}.json`);
}

function cleanupSnapshots(projectsRoot, nowMs) {
  const directory = path.join(resolveQueryRoot(projectsRoot), 'snapshots');
  ensurePrivateDirectory(directory);
  const retained = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || entry.isSymbolicLink() || !/^[a-f0-9]{32}\.json$/.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    let remove = false;
    try {
      const stat = fs.lstatSync(file);
      if (stat.size > MAX_SNAPSHOT_BYTES) remove = true;
      else {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        remove = !Number.isFinite(parsed.expiresAt) || parsed.expiresAt <= nowMs;
        if (!remove) retained.push({ file, mtimeMs: stat.mtimeMs });
      }
    } catch {
      remove = true;
    }
    if (remove) fs.unlinkSync(file);
  }
  retained.sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const item of retained.slice(MAX_SNAPSHOTS - 1)) fs.unlinkSync(item.file);
}

function validateSnapshot(snapshot) {
  if (!snapshot || snapshot.v !== SNAPSHOT_VERSION || !SNAPSHOT_ID_PATTERN.test(snapshot.id)
    || !/^[a-f0-9]{64}$/.test(snapshot.queryHash) || !Number.isFinite(snapshot.createdAt)
    || !Number.isFinite(snapshot.expiresAt) || !snapshot.bounds || !Number.isFinite(snapshot.bounds.lowerMs)
    || !Number.isFinite(snapshot.bounds.upperMs) || !Array.isArray(snapshot.shards)
    || !Array.isArray(snapshot.projectIds)) invalid();
  for (const shard of snapshot.shards) {
    if (!shard || typeof shard.projectId !== 'string' || !SAFE_FILE_PATTERN.test(shard.shard)
      || !Number.isSafeInteger(shard.size) || shard.size < 0 || typeof shard.identity !== 'string'
      || shard.identity.length > 160) invalid();
  }
  return snapshot;
}

function createSnapshot(projectsRoot, input, options = {}) {
  const nowMs = Number(options.nowMs ?? Date.now());
  const requestedTtl = Number(options.ttlMs ?? DEFAULT_SNAPSHOT_TTL_MS);
  const ttlMs = Math.min(Math.max(1, requestedTtl), MAX_SNAPSHOT_TTL_MS);
  cleanupSnapshots(projectsRoot, nowMs);
  const snapshot = validateSnapshot({
    v: SNAPSHOT_VERSION,
    id: crypto.randomBytes(16).toString('hex'),
    createdAt: nowMs,
    expiresAt: nowMs + ttlMs,
    queryHash: input.queryHash,
    bounds: { lowerMs: input.bounds.lowerMs, upperMs: input.bounds.upperMs },
    projectIds: [...input.projectIds],
    shards: input.shards.map((item) => ({ ...item })),
    snapshotErrors: Number(input.snapshotErrors || 0),
    skippedByDate: Number(input.skippedByDate || 0),
  });
  const serialized = JSON.stringify(snapshot);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_SNAPSHOT_BYTES) throw new Error('QUERY_SNAPSHOT_CAPACITY');
  writePrivateFile(safeSnapshotFile(resolveQueryRoot(projectsRoot), snapshot.id), serialized);
  return snapshot;
}

function loadSnapshot(projectsRoot, snapshotId, queryHash, nowMs = Date.now()) {
  const file = safeSnapshotFile(resolveQueryRoot(projectsRoot), snapshotId);
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') invalid();
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_SNAPSHOT_BYTES) corrupt();
  let snapshot;
  try {
    snapshot = validateSnapshot(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    corrupt();
  }
  if (snapshot.id !== snapshotId || snapshot.queryHash !== queryHash) corrupt();
  if (snapshot.expiresAt <= nowMs) {
    try { fs.unlinkSync(file); } catch { /* 过期即拒绝，清理失败不改变安全结论。 */ }
    invalid();
  }
  return snapshot;
}

function encodeCursor(payload, signingKey) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto.createHmac('sha256', signingKey).update(body).digest('base64url');
  return `${body}.${signature}`;
}

function decodeCursor(value, signingKey) {
  if (typeof value !== 'string' || value.length > 4096) invalid();
  const parts = value.split('.');
  if (parts.length !== 2 || !parts.every((item) => /^[A-Za-z0-9_-]+$/.test(item))) invalid();
  const expected = crypto.createHmac('sha256', signingKey).update(parts[0]).digest();
  let actual;
  try { actual = Buffer.from(parts[1], 'base64url'); } catch { invalid(); }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) invalid();
  try {
    return JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    invalid();
  }
}

module.exports = {
  DEFAULT_SNAPSHOT_TTL_MS,
  QuerySnapshotStorageError,
  QuerySnapshotValidationError,
  createSnapshot,
  decodeCursor,
  encodeCursor,
  loadOrCreateSigningKey,
  loadSnapshot,
};
