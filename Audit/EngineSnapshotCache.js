// @aiep ci-30min-perf-and-fixture-optimization-plan#feature/engine-closeout-and-snapshot-perf
const fs = require('fs');
const path = require('path');

const MIN_STABLE_MTIME_AGE_MS = 2000;
const MAX_CACHE_ENTRIES = 32;
const snapshotCache = new Map();

function buildEngineSnapshotCacheKey(engineRoot, opts = {}) {
  const root = path.resolve(engineRoot || '');
  const entryFile = opts.entryFile ? path.resolve(opts.entryFile) : '';
  const allowlistPath = path.join(root, 'Audit', 'Template', 'TemplateAllowlist.json');
  const engineMode = process.pkg ? 'pkg' : 'source';
  const executable = process.execPath || '';
  return JSON.stringify([root, entryFile, allowlistPath, engineMode, executable]);
}

function isInsideRoot(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function readStatFingerprint(absPath, nowMs) {
  try {
    const stat = fs.lstatSync(absPath, { bigint: true });
    if (!stat || typeof stat.isFile !== 'function' || typeof stat.isSymbolicLink !== 'function') return null;
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    // 防同毫秒原地等长篡改红线：最近 2000ms 内修改/新建的文件强制拒绝缓存，必须实时读盘重算。
    const mtimeMsNum = stat.mtimeNs !== undefined ? Number(stat.mtimeNs) / 1e6 : Number(stat.mtimeMs);
    const ctimeMsNum = stat.ctimeNs !== undefined ? Number(stat.ctimeNs) / 1e6 : Number(stat.ctimeMs);
    if (
      !Number.isFinite(mtimeMsNum)
      || !Number.isFinite(ctimeMsNum)
      || (nowMs - mtimeMsNum) < MIN_STABLE_MTIME_AGE_MS
      || (nowMs - ctimeMsNum) < MIN_STABLE_MTIME_AGE_MS
    ) {
      return null;
    }
    return {
      dev: String(stat.dev ?? ''),
      ino: String(stat.ino ?? ''),
      mode: String(stat.mode ?? ''),
      size: String(stat.size ?? ''),
      nlink: String(stat.nlink ?? ''),
      mtimeMs: String(stat.mtimeMs ?? ''),
      ctimeMs: String(stat.ctimeMs ?? ''),
      mtimeNs: String(stat.mtimeNs ?? ''),
      ctimeNs: String(stat.ctimeNs ?? ''),
    };
  } catch {
    return null;
  }
}

function sameFingerprint(actual, expected) {
  return Boolean(
    actual
    && expected
    && actual.dev === expected.dev
    && actual.ino === expected.ino
    && actual.mode === expected.mode
    && actual.size === expected.size
    && actual.nlink === expected.nlink
    && actual.mtimeMs === expected.mtimeMs
    && actual.ctimeMs === expected.ctimeMs
    && actual.mtimeNs === expected.mtimeNs
    && actual.ctimeNs === expected.ctimeNs,
  );
}

function freezeSnapshot(snapshot) {
  const issues = Object.freeze(
    Array.isArray(snapshot.issues)
      ? snapshot.issues.map((issue) => (issue && typeof issue === 'object' ? Object.freeze({ ...issue }) : issue))
      : [],
  );
  return Object.freeze({ ...snapshot, issues });
}

function cloneSnapshot(snapshot) {
  return {
    ...snapshot,
    issues: Array.isArray(snapshot.issues)
      ? snapshot.issues.map((issue) => (issue && typeof issue === 'object' ? { ...issue } : issue))
      : [],
  };
}

/**
 * 在核对全部受检核心文件、allowlist 与 package.json 的实时 lstat 指纹后读取进程内引擎快照缓存。
 * 任一文件缺失、转为符号链接、指纹变化或修改时间距今不足 2000ms 时立即失效并返回 null。
 */
function getCachedEngineSnapshot(engineRoot, opts = {}) {
  const key = buildEngineSnapshotCacheKey(engineRoot, opts);
  const entry = snapshotCache.get(key);
  if (!entry) return null;

  try {
    if (fs.realpathSync(entry.root) !== entry.rootReal || fs.realpathSync(entry.allowlistPath) !== entry.allowlistReal) {
      snapshotCache.delete(key);
      return null;
    }
  } catch {
    snapshotCache.delete(key);
    return null;
  }

  const nowMs = Date.now();
  for (const item of entry.watchedFiles) {
    const current = readStatFingerprint(item.absPath, nowMs);
    if (!sameFingerprint(current, item.fingerprint)) {
      snapshotCache.delete(key);
      return null;
    }
  }

  return cloneSnapshot(entry.snapshot);
}

/**
 * 仅当快照校验成功且全部受检文件均为稳定普通非链接文件（修改时间早于当前至少 2000ms）时写入缓存。
 */
function setCachedEngineSnapshot(engineRoot, opts = {}, snapshot, watchedFilePaths = []) {
  if (!snapshot || snapshot.ok !== true || !Array.isArray(watchedFilePaths) || watchedFilePaths.length === 0) {
    return false;
  }
  const root = path.resolve(engineRoot || '');
  const allowlistPath = path.join(root, 'Audit', 'Template', 'TemplateAllowlist.json');
  let rootReal;
  let allowlistReal;
  try {
    const rootStat = fs.lstatSync(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
    rootReal = fs.realpathSync(root);
    allowlistReal = fs.realpathSync(allowlistPath);
  } catch {
    return false;
  }

  const nowMs = Date.now();
  const seen = new Set();
  const watchedFiles = [];
  for (const rawPath of watchedFilePaths) {
    const absPath = path.resolve(rawPath);
    if (seen.has(absPath)) continue;
    seen.add(absPath);
    if (!isInsideRoot(root, absPath)) return false;
    const fingerprint = readStatFingerprint(absPath, nowMs);
    if (!fingerprint) return false;
    watchedFiles.push({ absPath, fingerprint });
  }

  const key = buildEngineSnapshotCacheKey(engineRoot, opts);
  if (snapshotCache.size >= MAX_CACHE_ENTRIES && !snapshotCache.has(key)) {
    snapshotCache.delete(snapshotCache.keys().next().value);
  }
  snapshotCache.set(key, {
    root,
    rootReal,
    allowlistPath,
    allowlistReal,
    watchedFiles,
    snapshot: freezeSnapshot(snapshot),
  });
  return true;
}

function clearEngineSnapshotCacheForTests() {
  snapshotCache.clear();
}

module.exports = {
  MIN_STABLE_MTIME_AGE_MS,
  buildEngineSnapshotCacheKey,
  getCachedEngineSnapshot,
  setCachedEngineSnapshot,
  clearEngineSnapshotCacheForTests,
};
