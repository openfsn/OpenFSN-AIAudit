// @aiep unified-local-event-log-plan#feature/event-store
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { prepareEvent, validateEvent } = require('./EventSchema.js');
const { createProjectIdentity } = require('./ProjectIdentity.js');

const DEFAULT_MAX_SHARD_BYTES = 5 * 1024 * 1024;
const DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_MAX_PROJECT_BYTES = 100 * 1024 * 1024;
const DEFAULT_LOCK_TIMEOUT_MS = 40;
const DEFAULT_CAPACITY_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_STALE_LOCK_MS = 30 * 1000;
const DEFAULT_PENDING_STALE_MS = 5 * 60 * 1000;
const LOCK_OWNER_FILE = 'owner.json';
const EVENT_FILE_PATTERN = /^events-(\d{4}-\d{2}-\d{2})-(?:\d{4}|overflow-[A-Za-z0-9-]+)\.jsonl$/;
const PENDING_LOCK_PATTERN = /^\.(?:capacity|append)\.lock\.pending-\d+-([0-9a-f]{8}-[0-9a-f-]{27})(?:\.pending-cleanup-[A-Za-z0-9-]+)?$/i;

function isEnabled(env) {
  const value = String(env.AIAUDIT_DISABLE_EVENT_LOG || '').trim().toLowerCase();
  return !['1', 'true', 'yes', 'on'].includes(value);
}

function resolveStateDir(options = {}) {
  const env = options.env || process.env;
  const explicit = String(env.AIAUDIT_STATE_DIR || '').trim();
  if (explicit) return path.resolve(explicit);
  const homedir = typeof options.homedir === 'function' ? options.homedir() : os.homedir();
  return path.join(homedir, '.openfsn', 'aiaudit');
}

function resolveEventProjectsRoot(options = {}) {
  return path.join(resolveStateDir(options), 'logs', 'v1', 'projects');
}

function resolveProjectLogDirectory(repoRoot, options = {}) {
  const identity = createProjectIdentity(repoRoot, options);
  return path.join(resolveEventProjectsRoot(options), identity.id);
}

function eventFiles(projectDir) {
  if (!fs.existsSync(projectDir)) return [];
  return fs.readdirSync(projectDir)
    .filter((name) => EVENT_FILE_PATTERN.test(name))
    .map((name) => {
      const file = path.join(projectDir, name);
      try {
        const stat = fs.statSync(file);
        return { name, file, size: stat.size, mtimeMs: stat.mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function shardDate(name) {
  const match = EVENT_FILE_PATTERN.exec(name);
  return match ? match[1] : '';
}

function pendingLockEntries(projectDir) {
  try {
    return fs.readdirSync(projectDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && PENDING_LOCK_PATTERN.test(entry.name))
      .map((entry) => ({
        name: entry.name,
        dir: path.join(projectDir, entry.name),
        token: PENDING_LOCK_PATTERN.exec(entry.name)[1],
      }));
  } catch {
    return [];
  }
}

function removeExpiredShards(projectDir, now, retentionDays, renewOwnership) {
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  const cutoffDay = cutoff.toISOString().slice(0, 10);
  if (!renewOwnership()) return false;
  for (const item of eventFiles(projectDir)) {
    if (shardDate(item.name) >= cutoffDay) continue;
    if (!renewOwnership()) return false;
    try {
      fs.unlinkSync(item.file);
    } catch {
      // 清理失败只影响日志完整性，不改变被观测命令语义。
    }
    if (!renewOwnership()) return false;
  }
  return renewOwnership();
}

function ensureCapacity(projectDir, incomingBytes, maxProjectBytes, renewOwnership) {
  if (!renewOwnership()) return { ownershipLost: true, available: false };
  let files = eventFiles(projectDir).sort((left, right) => left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name));
  let total = files.reduce((sum, item) => sum + item.size, 0);
  for (const item of files) {
    if (total + incomingBytes <= maxProjectBytes) break;
    if (!renewOwnership()) return { ownershipLost: true, available: false };
    try {
      fs.unlinkSync(item.file);
      total -= item.size;
    } catch {
      // 无法安全清理时由容量检查拒绝本次日志写入。
    }
    if (!renewOwnership()) return { ownershipLost: true, available: false };
  }
  if (!renewOwnership()) return { ownershipLost: true, available: false };
  files = eventFiles(projectDir);
  total = files.reduce((sum, item) => sum + item.size, 0);
  if (!renewOwnership()) return { ownershipLost: true, available: false };
  return { ownershipLost: false, available: total + incomingBytes <= maxProjectBytes };
}

function sleepSync(ms) {
  if (ms <= 0) return;
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

function createPendingLock(lockDir, token) {
  const pendingDir = `${lockDir}.pending-${process.pid}-${token}`;
  fs.mkdirSync(pendingDir);
  try {
    fs.writeFileSync(path.join(pendingDir, LOCK_OWNER_FILE), JSON.stringify({
      pid: process.pid,
      token,
      createdAt: Date.now(),
    }), { encoding: 'utf8', flag: 'wx' });
    return pendingDir;
  } catch (error) {
    fs.rmSync(pendingDir, { recursive: true, force: true });
    throw error;
  }
}

function acquireLock(projectDir, name, timeoutMs, staleLockMs) {
  const lockDir = path.join(projectDir, name);
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const token = crypto.randomUUID();
  let pendingDir;
  try {
    pendingDir = createPendingLock(lockDir, token);
    do {
      try {
        fs.renameSync(pendingDir, lockDir);
        pendingDir = null;
        return { acquired: true, lockDir, token };
      } catch (error) {
        if (fs.existsSync(lockDir)) {
          if (reclaimStaleLock(lockDir, staleLockMs)) continue;
        } else if (!error || !['EACCES', 'EBUSY', 'EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code)) {
          return { acquired: false, lockDir };
        }
      }
      if (Date.now() >= deadline) break;
      sleepSync(2);
    } while (true);
    return { acquired: false, lockDir };
  } catch {
    return { acquired: false, lockDir };
  } finally {
    if (pendingDir) fs.rmSync(pendingDir, { recursive: true, force: true });
  }
}

function readLockOwner(lockDir) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(lockDir, LOCK_OWNER_FILE), 'utf8'));
    if (!Number.isInteger(value.pid) || value.pid <= 0) return null;
    if (typeof value.token !== 'string' || !value.token) return null;
    if (!Number.isFinite(value.createdAt)) return null;
    return { pid: value.pid, token: value.token, createdAt: value.createdAt };
  } catch {
    return null;
  }
}

function hasProjectLockOwnership(lock) {
  if (!lock || !lock.acquired || !lock.token) return false;
  const owner = readLockOwner(lock.lockDir);
  return Boolean(owner) && owner.token === lock.token;
}

function isProcessAlive(pid) {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !error || error.code !== 'ESRCH';
  }
}

function readLockSnapshot(lockDir) {
  try {
    const stat = fs.statSync(lockDir);
    const owner = readLockOwner(lockDir);
    return { owner, ino: stat.ino, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

function isReclaimableSnapshot(snapshot, staleLockMs) {
  if (!snapshot) return false;
  const createdAt = snapshot.owner ? snapshot.owner.createdAt : snapshot.mtimeMs;
  const ageMs = Date.now() - createdAt;
  if (ageMs < staleLockMs) return false;
  return !snapshot.owner || !isProcessAlive(snapshot.owner.pid);
}

function isSameLockSnapshot(before, after) {
  if (!before || !after) return false;
  if (before.owner || after.owner) {
    return Boolean(before.owner)
      && Boolean(after.owner)
      && before.owner.token === after.owner.token;
  }
  return before.ino === after.ino;
}

function moveLockAside(lockDir, action) {
  const suffix = `${action}-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const movedDir = `${lockDir}.${suffix}`;
  fs.renameSync(lockDir, movedDir);
  return movedDir;
}

function moveLockAsideWithRetry(lockDir, action, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  do {
    try {
      return moveLockAside(lockDir, action);
    } catch (error) {
      if (!error || !['EACCES', 'EBUSY', 'EPERM'].includes(error.code) || Date.now() >= deadline) throw error;
      sleepSync(2);
    }
  } while (true);
}

function restoreMovedLock(movedDir, lockDir) {
  try {
    if (!fs.existsSync(lockDir)) fs.renameSync(movedDir, lockDir);
  } catch {
    // 后来者已取得原锁路径时，保留隔离目录也不能删除后来者的锁。
  }
}

function reclaimStaleLock(lockDir, staleLockMs) {
  const before = readLockSnapshot(lockDir);
  if (!isReclaimableSnapshot(before, staleLockMs)) return false;
  let movedDir;
  try {
    movedDir = moveLockAside(lockDir, 'reclaim');
    const after = readLockSnapshot(movedDir);
    if (!isSameLockSnapshot(before, after)
      || !isReclaimableSnapshot(after, staleLockMs)) {
      restoreMovedLock(movedDir, lockDir);
      return false;
    }
    fs.rmSync(movedDir, { recursive: true, force: true });
    return true;
  } catch {
    if (movedDir) restoreMovedLock(movedDir, lockDir);
    return false;
  }
}

function cleanupStalePendingLocks(projectDir, pendingStaleMs, renewOwnership) {
  if (!renewOwnership()) return false;
  for (const item of pendingLockEntries(projectDir)) {
    const before = readLockSnapshot(item.dir);
    if (!before) continue;
    if (before.owner && before.owner.token !== item.token) continue;
    const createdAt = before.owner ? before.owner.createdAt : before.mtimeMs;
    if (Date.now() - createdAt < pendingStaleMs) continue;
    if (!renewOwnership()) return false;
    let movedDir;
    try {
      movedDir = moveLockAside(item.dir, 'pending-cleanup');
      const after = readLockSnapshot(movedDir);
      if (!isSameLockSnapshot(before, after)
        || (after.owner && after.owner.token !== item.token)) {
        restoreMovedLock(movedDir, item.dir);
        continue;
      }
      fs.rmSync(movedDir, { recursive: true, force: true });
    } catch {
      if (movedDir) restoreMovedLock(movedDir, item.dir);
    }
    if (!renewOwnership()) return false;
  }
  return renewOwnership();
}

function acquireProjectLock(projectDir, name, options = {}) {
  return acquireLock(
    projectDir,
    name,
    nonNegativeNumber(options.timeoutMs, DEFAULT_LOCK_TIMEOUT_MS),
    positiveNumber(options.staleLockMs, DEFAULT_STALE_LOCK_MS),
  );
}

function releaseProjectLock(lock) {
  if (!lock || !lock.acquired || !lock.token) return false;
  const owner = readLockOwner(lock.lockDir);
  if (!owner || owner.token !== lock.token) return false;
  let movedDir;
  try {
    movedDir = moveLockAsideWithRetry(lock.lockDir, 'release', 100);
    const movedOwner = readLockOwner(movedDir);
    if (!movedOwner || movedOwner.token !== lock.token) {
      restoreMovedLock(movedDir, lock.lockDir);
      return false;
    }
    fs.rmSync(movedDir, { recursive: true, force: true });
    return true;
  } catch {
    if (movedDir) restoreMovedLock(movedDir, lock.lockDir);
    return false;
  }
}

function numberedShard(projectDir, date, lineBytes, maxShardBytes) {
  const prefix = `events-${date}-`;
  const candidates = eventFiles(projectDir)
    .filter((item) => item.name.startsWith(prefix) && /^events-\d{4}-\d{2}-\d{2}-\d{4}\.jsonl$/.test(item.name))
    .sort((left, right) => left.name.localeCompare(right.name));
  if (candidates.length > 0) {
    const current = candidates[candidates.length - 1];
    if (current.size + lineBytes <= maxShardBytes) return current.file;
  }
  const nextIndex = candidates.length === 0
    ? 1
    : Number(candidates[candidates.length - 1].name.slice(prefix.length, prefix.length + 4)) + 1;
  return path.join(projectDir, `${prefix}${String(nextIndex).padStart(4, '0')}.jsonl`);
}

function overflowShard(projectDir, date) {
  const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  return path.join(projectDir, `events-${date}-overflow-${suffix}.jsonl`);
}

function appendEvent(event, options = {}) {
  const env = options.env || process.env;
  if (!isEnabled(env)) return { ok: false, skipped: true, reason: 'disabled' };
  try {
    const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
    const repoRoot = path.resolve(String(options.repoRoot || process.cwd()));
    const project = createProjectIdentity(repoRoot, options);
    const prepared = prepareEvent(event, { project, now });
    const validation = validateEvent(prepared);
    if (!validation.ok) {
      return { ok: false, errorCode: 'invalid-event', validationErrors: validation.errors };
    }
    const line = `${JSON.stringify(prepared)}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    const maxShardBytes = positiveNumber(options.maxShardBytes, DEFAULT_MAX_SHARD_BYTES);
    const maxProjectBytes = positiveNumber(options.maxProjectBytes, DEFAULT_MAX_PROJECT_BYTES);
    const retentionDays = positiveNumber(options.retentionDays, DEFAULT_RETENTION_DAYS);
    const lockTimeoutMs = nonNegativeNumber(options.lockTimeoutMs, DEFAULT_LOCK_TIMEOUT_MS);
    const capacityLockTimeoutMs = nonNegativeNumber(options.capacityLockTimeoutMs, DEFAULT_CAPACITY_LOCK_TIMEOUT_MS);
    const staleLockMs = positiveNumber(options.staleLockMs, DEFAULT_STALE_LOCK_MS);
    const projectDir = resolveProjectLogDirectory(repoRoot, { ...options, env });
    fs.mkdirSync(projectDir, { recursive: true });
    const date = now.toISOString().slice(0, 10);
    const capacityLock = acquireProjectLock(projectDir, '.capacity.lock', {
      timeoutMs: capacityLockTimeoutMs,
      staleLockMs,
    });
    if (!capacityLock.acquired) return { ok: false, errorCode: 'capacity-lock-unavailable' };
    try {
      const renewCapacityOwnership = () => hasProjectLockOwnership(capacityLock);
      if (!cleanupStalePendingLocks(projectDir, DEFAULT_PENDING_STALE_MS, renewCapacityOwnership)) {
        return { ok: false, errorCode: 'lock-ownership-lost' };
      }
      if (!removeExpiredShards(projectDir, now, retentionDays, renewCapacityOwnership)) {
        return { ok: false, errorCode: 'lock-ownership-lost' };
      }
      const capacity = ensureCapacity(projectDir, lineBytes, maxProjectBytes, renewCapacityOwnership);
      if (capacity.ownershipLost) return { ok: false, errorCode: 'lock-ownership-lost' };
      if (!capacity.available) {
        return { ok: false, errorCode: 'capacity-exceeded' };
      }
      const appendLock = acquireProjectLock(projectDir, '.append.lock', {
        timeoutMs: lockTimeoutMs,
        staleLockMs,
      });
      if (!appendLock.acquired) {
        if (!renewCapacityOwnership()) return { ok: false, errorCode: 'lock-ownership-lost' };
        const file = overflowShard(projectDir, date);
        fs.writeFileSync(file, line, { encoding: 'utf8', flag: 'wx' });
        if (!hasProjectLockOwnership(capacityLock)) {
          try {
            fs.unlinkSync(file);
          } catch {
            // 唯一 overflow 文件清理失败时仍明确报告失锁，不继续其他临界操作。
          }
          return { ok: false, errorCode: 'lock-ownership-lost' };
        }
        return { ok: true, projectId: project.id, shard: path.basename(file), overflow: true };
      }
      try {
        const renewWriteOwnership = () => hasProjectLockOwnership(capacityLock)
          && hasProjectLockOwnership(appendLock);
        if (!renewWriteOwnership()) return { ok: false, errorCode: 'lock-ownership-lost' };
        const file = numberedShard(projectDir, date, lineBytes, maxShardBytes);
        if (!renewWriteOwnership()) return { ok: false, errorCode: 'lock-ownership-lost' };
        fs.appendFileSync(file, line, 'utf8');
        if (!hasProjectLockOwnership(capacityLock) || !hasProjectLockOwnership(appendLock)) {
          return { ok: false, errorCode: 'lock-ownership-lost' };
        }
        return { ok: true, projectId: project.id, shard: path.basename(file), overflow: false };
      } finally {
        releaseProjectLock(appendLock);
      }
    } finally {
      releaseProjectLock(capacityLock);
    }
  } catch {
    return { ok: false, errorCode: 'event-log-write-failed' };
  }
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function nonNegativeNumber(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

module.exports = {
  DEFAULT_MAX_PROJECT_BYTES,
  DEFAULT_MAX_SHARD_BYTES,
  DEFAULT_RETENTION_DAYS,
  acquireProjectLock,
  appendEvent,
  releaseProjectLock,
  resolveEventProjectsRoot,
  resolveProjectLogDirectory,
};
