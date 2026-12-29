// @aiep ci-step-dependency-resume-plan#feature/step-dependency-tracking
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const childProcess = require('child_process');
const { promisify } = require('util');
const { fileURLToPath } = require('url');

const TRACKER_ACTIVE_SYMBOL = Symbol.for('aiaudit.ci.step.dep.tracker.active');
const CUSTOM_PROMISIFY = promisify.custom;

const REQUIRED_DEP_ENV_KEYS = [
  'AIAUDIT_CI_DEP_DIR',
  'AIAUDIT_CI_DEP_REPO_ROOT',
  'AIAUDIT_CI_DEP_LOG_DIR',
  'AIAUDIT_CI_DEP_CANDIDATE',
  'AIAUDIT_CI_DEP_AIAUDIT',
  'AIAUDIT_CI_DEP_MARKER',
];

function getEnvEntryCaseInsensitive(envObj, targetKey) {
  if (!envObj || typeof envObj !== 'object') {
    return { found: false, ambiguous: false, value: undefined };
  }
  const upper = targetKey.toUpperCase();
  let found = false;
  let matchedValue;
  for (const key of Object.keys(envObj)) {
    if (key.toUpperCase() !== upper) continue;
    const val = envObj[key];
    if (!found) {
      found = true;
      matchedValue = val;
    } else if (String(matchedValue) !== String(val)) {
      return { found: true, ambiguous: true, value: undefined };
    }
  }
  return { found, ambiguous: false, value: matchedValue };
}

function getEnvValue(envObj, targetKey) {
  const entry = getEnvEntryCaseInsensitive(envObj, targetKey);
  return entry.ambiguous ? undefined : entry.value;
}

function hasExactMarkerToken(nodeOptions, marker) {
  if (!marker || typeof nodeOptions !== 'string') return false;
  let idx = nodeOptions.indexOf(marker);
  while (idx >= 0) {
    const beforeOk = idx === 0 || /\s/.test(nodeOptions[idx - 1]);
    const afterIdx = idx + marker.length;
    const afterOk = afterIdx === nodeOptions.length || /\s/.test(nodeOptions[afterIdx]);
    if (beforeOk && afterOk) return true;
    idx = nodeOptions.indexOf(marker, idx + 1);
  }
  return false;
}

function installTracker() {
  const depDir = String(getEnvValue(process.env, 'AIAUDIT_CI_DEP_DIR') || '').trim();
  if (!depDir) return;
  if (globalThis[TRACKER_ACTIVE_SYMBOL]) return;
  globalThis[TRACKER_ACTIVE_SYMBOL] = true;

  // 在任何 hook 安装之前先保存原始未包装的 fs 实现，避免落盘与路径解析递归触发。
  const rawRealpathSync = fs.realpathSync.bind(fs);
  const rawRealpathNative = typeof fs.realpathSync.native === 'function'
    ? fs.realpathSync.native.bind(fs)
    : rawRealpathSync;
  const rawStatSync = fs.statSync.bind(fs);
  const rawLstatSync = fs.lstatSync.bind(fs);
  const rawWriteFileSync = fs.writeFileSync.bind(fs);
  const rawMkdirSync = fs.mkdirSync.bind(fs);

  const isWin = process.platform === 'win32';
  const normalizeCmp = (value) => (isWin ? String(value).toLowerCase() : String(value));

  const tryRealpath = (target) => {
    try { return rawRealpathNative(target); } catch { return null; }
  };

  const repoRootRaw = String(getEnvValue(process.env, 'AIAUDIT_CI_DEP_REPO_ROOT') || process.cwd()).trim();
  const repoRoot = tryRealpath(repoRootRaw) || path.resolve(repoRootRaw);
  const logDirRaw = String(getEnvValue(process.env, 'AIAUDIT_CI_DEP_LOG_DIR') || '').trim();
  const logDir = logDirRaw ? (tryRealpath(logDirRaw) || path.resolve(logDirRaw)) : '';
  const depDirResolved = tryRealpath(depDir) || path.resolve(depDir);
  const candidateExeRaw = String(getEnvValue(process.env, 'AIAUDIT_CI_DEP_CANDIDATE') || '').trim();
  const candidateExe = candidateExeRaw ? (tryRealpath(candidateExeRaw) || path.resolve(candidateExeRaw)) : '';
  const installedAiauditRaw = String(getEnvValue(process.env, 'AIAUDIT_CI_DEP_AIAUDIT') || '').trim();
  const installedAiaudit = installedAiauditRaw
    ? (tryRealpath(installedAiauditRaw) || path.resolve(installedAiauditRaw))
    : '';
  const trackerMarker = String(getEnvValue(process.env, 'AIAUDIT_CI_DEP_MARKER') || '').trim();
  const distRoot = path.join(repoRoot, 'dist');
  const nodeExecReal = tryRealpath(process.execPath) || path.resolve(process.execPath);

  const isSamePath = (left, right) => Boolean(left && right) && normalizeCmp(left) === normalizeCmp(right);
  const isUnderPath = (target, base) => {
    if (!target || !base) return false;
    const t = normalizeCmp(target);
    const b = normalizeCmp(base);
    if (t === b) return true;
    const prefix = b.endsWith(path.sep) ? b : `${b}${path.sep}`;
    return t.startsWith(prefix);
  };

  const rawIsolatedResolved = [
    path.join(repoRoot, 'temp'),
    path.join(repoRoot, '.openfsn', 'aiaudit', 'temp'),
    path.join(repoRoot, 'Tests', 'AuditIntegration', '.tmp'),
    depDirResolved,
    ...(logDir ? [logDir] : []),
  ].map((dir) => path.resolve(dir));
  const isolatedTempRoots = rawIsolatedResolved.map((dir) => tryRealpath(dir) || dir);

  const MAX_TRACKED_KEYS = 16384;
  const MAX_VERIFIED_DIRS = 4096;
  const MAX_SEEN_FILES = 16384;

  // 有界进程内缓存：严禁缓存不存在路径，严禁跳过 symlink/junction 检测。
  const seenTrackedKeys = new Set();
  const verifiedIsolatedDirs = new Set();
  const seenIsolatedFiles = new Set();
  const verifiedOutsideDirs = new Set();
  const seenOutsideFiles = new Set();

  const addBounded = (set, limit, key) => {
    if (set.size < limit) set.add(key);
  };

  // 发生路径拓扑变更或外部进程调用时统一失效路径缓存，防止 TOCTOU 陈旧命中。
  const clearPathCaches = () => {
    seenTrackedKeys.clear();
    verifiedIsolatedDirs.clear();
    seenIsolatedFiles.clear();
    verifiedOutsideDirs.clear();
    seenOutsideFiles.clear();
  };

  const state = {
    entries: new Set(),
    files: new Set(),
    dirs: new Set(),
    spawnedNodePids: new Set(),
    usedCandidate: false,
    usedInstalledAiaudit: false,
    usedGit: false,
    untrackedChild: false,
    untrackedExternal: false,
    reasons: [],
  };
  const reasonSet = new Set();
  const addReason = (reason) => {
    if (!reason || reasonSet.has(reason) || state.reasons.length >= 16) return;
    reasonSet.add(reason);
    state.reasons.push(reason);
  };

  const isIgnoredRelative = (rel) => {
    if (!rel || rel === '.') return false;
    return /^(?:temp|\.openfsn\/aiaudit\/(?:temp|logs)|Tests\/AuditIntegration\/\.tmp|\.git|\.cache|build)(?:\/|$)/i.test(rel)
      || /(?:^|\/)node_modules(?:\/|$)/i.test(rel);
  };

  const isNodeModulesRelative = (rel) => /(?:^|\/)node_modules(?:\/|$)/i.test(rel);
  const isCoreGitMutableRelative = (rel) =>
    /^\.git\/(?:index|config|HEAD|packed-refs|(?:hooks|refs)(?:\/|$))/i.test(rel);

  const coercePathString = (input) => {
    if (typeof input === 'string') return input;
    if (Buffer.isBuffer(input)) return input.toString('utf8');
    if (ArrayBuffer.isView(input)) {
      return Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString('utf8');
    }
    if (input instanceof URL && input.protocol === 'file:') {
      try { return fileURLToPath(input); } catch { return ''; }
    }
    return '';
  };

  const resolveVirtualWithinRepo = (absPath) => {
    const parts = [];
    let current = absPath;
    while (current) {
      const real = tryRealpath(current);
      if (real) {
        return {
          realBase: real,
          resolved: parts.length ? path.join(real, ...parts.reverse()) : real,
          exists: parts.length === 0,
        };
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      parts.push(path.basename(current));
      current = parent;
    }
    return null;
  };

  const isOutsideOrIsolatedTemp = (absOrReal) => {
    if (!absOrReal) return false;
    if (!isUnderPath(absOrReal, repoRoot)) return true;
    return isolatedTempRoots.some((root) => isUnderPath(absOrReal, root));
  };

  const isStrictlyIsolatedTarget = (rawTarget, baseDir) => {
    let targetStr = String(rawTarget || '').trim();
    if (!targetStr) return true;
    if (targetStr.startsWith('file:')) {
      try { targetStr = fileURLToPath(targetStr); } catch { return false; }
    }
    const abs = path.resolve(baseDir, targetStr);
    if (!isOutsideOrIsolatedTemp(abs)) return false;
    const resolvedInfo = resolveVirtualWithinRepo(abs);
    if (!resolvedInfo) return !isUnderPath(abs, repoRoot);
    return isOutsideOrIsolatedTemp(resolvedInfo.resolved);
  };

  const resolveEffectiveKind = (kind, resolved, exists) => {
    if (kind !== 'probe') return kind;
    if (!exists) return 'file';
    try {
      return rawStatSync(resolved).isDirectory() ? 'dir' : 'file';
    } catch {
      return 'file';
    }
  };

  const isSpecialBinaryOrDist = (absPath) => (
    (candidateExe && isSamePath(absPath, candidateExe))
    || (installedAiaudit && isSamePath(absPath, installedAiaudit))
    || isUnderPath(absPath, distRoot)
  );

  // 通过原始 lstatSync 核实非 symlink 节点并缓存；symlink 或未知异常返回 false 以回退完整解析。
  const tryFastCacheNonSymlink = (absPath, absCmp, dirSet, fileSet) => {
    try {
      const st = rawLstatSync(absPath);
      if (st.isSymbolicLink()) return false;
      if (st.isDirectory()) {
        addBounded(dirSet, MAX_VERIFIED_DIRS, absCmp);
        return true;
      }
      if (st.isFile()) {
        addBounded(fileSet, MAX_SEEN_FILES, absCmp);
        return true;
      }
      return false;
    } catch (err) {
      return Boolean(err && (err.code === 'ENOENT' || err.code === 'ENOTDIR'));
    }
  };

  // 完整解析确认存在且无任何 symlink 重定向后，补充缓存真实目录/文件及合规父目录。
  const cacheVerifiedRealPath = (absPath, absCmp, dirSet, fileSet, allowParentDir) => {
    try {
      const st = rawLstatSync(absPath);
      if (st.isSymbolicLink()) return;
      if (allowParentDir) {
        const parentAbs = path.dirname(absPath);
        const parentCmp = normalizeCmp(parentAbs);
        if (parentCmp !== absCmp && allowParentDir(parentAbs)) {
          addBounded(dirSet, MAX_VERIFIED_DIRS, parentCmp);
        }
      }
      if (st.isDirectory()) {
        addBounded(dirSet, MAX_VERIFIED_DIRS, absCmp);
      } else if (st.isFile()) {
        addBounded(fileSet, MAX_SEEN_FILES, absCmp);
      }
    } catch {
      // 忽略并发删除等竞态异常，保守跳过缓存。
    }
  };

  const recordPath = (rawInput, kind, baseDir = process.cwd()) => {
    const rawStr = coercePathString(rawInput);
    if (!rawStr || rawStr.includes('\0') || rawStr.startsWith('node:')) return;

    const abs = path.resolve(baseDir, rawStr);
    if (isUnderPath(abs, depDirResolved) || (logDir && isUnderPath(abs, logDir))) return;

    const absCmp = normalizeCmp(abs);
    const cacheKey = `${kind}\0${absCmp}`;
    if (seenTrackedKeys.has(cacheKey)) return;

    const specialTarget = isSpecialBinaryOrDist(abs);
    const absInRepo = isUnderPath(abs, repoRoot);

    // 隔离临时目录快速通道：排除 candidateExe/installedAiaudit/distRoot，symlink 始终落入完整解析。
    if (absInRepo && !specialTarget) {
      if (seenIsolatedFiles.has(absCmp) || verifiedIsolatedDirs.has(absCmp)) return;
      const parentCmp = normalizeCmp(path.dirname(abs));
      if (verifiedIsolatedDirs.has(parentCmp)
        && tryFastCacheNonSymlink(abs, absCmp, verifiedIsolatedDirs, seenIsolatedFiles)) {
        return;
      }
    }

    // 仓外普通目录快速通道：排除仓内、candidateExe 与 installedAiaudit，symlink 始终落入完整解析。
    if (!absInRepo && !specialTarget) {
      if (seenOutsideFiles.has(absCmp) || verifiedOutsideDirs.has(absCmp)) return;
      const parentAbs = path.dirname(abs);
      const parentCmp = normalizeCmp(parentAbs);
      if (parentCmp !== absCmp && verifiedOutsideDirs.has(parentCmp)
        && tryFastCacheNonSymlink(abs, absCmp, verifiedOutsideDirs, seenOutsideFiles)) {
        return;
      }
    }

    const resolvedInfo = resolveVirtualWithinRepo(abs);
    if (!resolvedInfo) {
      if (isUnderPath(abs, distRoot)) {
        state.untrackedExternal = true;
        addReason('dist-non-candidate');
      } else if (absInRepo) {
        state.untrackedExternal = true;
        addReason(`无法解析仓内路径: ${abs}`);
      }
      return;
    }

    const { resolved, exists } = resolvedInfo;
    // dist/ 仅允许严格命中当前候选 EXE；无候选模式或命中 dist/ 内其他路径一律 Fail-Closed。
    if (candidateExe && isSamePath(resolved, candidateExe)) {
      state.usedCandidate = true;
      return;
    }
    if (isUnderPath(abs, distRoot) || isUnderPath(resolved, distRoot)) {
      state.untrackedExternal = true;
      addReason('dist-non-candidate');
      return;
    }
    if (installedAiaudit && isSamePath(resolved, installedAiaudit)) {
      state.usedInstalledAiaudit = true;
      return;
    }
    if (isUnderPath(resolved, depDirResolved) || (logDir && isUnderPath(resolved, logDir))) return;

    const realInRepo = isUnderPath(resolved, repoRoot);
    if (absInRepo && !realInRepo) {
      const logicalRel = path.relative(repoRoot, abs).replace(/\\/g, '/');
      if (!isNodeModulesRelative(logicalRel)) {
        state.untrackedExternal = true;
        addReason(`路径经链接逃逸仓根: ${logicalRel}`);
      } else if (exists) {
        addBounded(seenTrackedKeys, MAX_TRACKED_KEYS, cacheKey);
      }
      return;
    }
    if (!realInRepo) {
      if (!absInRepo && !specialTarget && exists && absCmp === normalizeCmp(resolved)) {
        cacheVerifiedRealPath(abs, absCmp, verifiedOutsideDirs, seenOutsideFiles, (p) => !isUnderPath(p, repoRoot));
      }
      return;
    }

    const realRel = path.relative(repoRoot, resolved).replace(/\\/g, '/');
    const logicalRel = absInRepo ? path.relative(repoRoot, abs).replace(/\\/g, '/') : realRel;

    // 优先检查 .git 核心可变状态文件读取，防止被通用忽略前缀吞掉。
    if (isCoreGitMutableRelative(realRel) || isCoreGitMutableRelative(logicalRel)) {
      state.untrackedExternal = true;
      addReason(`读取核心Git状态文件: ${realRel}`);
      return;
    }

    const effectiveKind = resolveEffectiveKind(kind, resolved, exists);

    // 仓内符号链接/junction 重定向防护：目录级直接 Fail-Closed，文件级双写逻辑与真实路径。
    if (absInRepo && realInRepo && absCmp !== normalizeCmp(resolved)) {
      const parentAbs = path.dirname(abs);
      const parentResolved = resolveVirtualWithinRepo(parentAbs);
      const dirSymlinkTraversed = !parentResolved || normalizeCmp(parentAbs) !== normalizeCmp(parentResolved.resolved);
      if (effectiveKind === 'dir' || dirSymlinkTraversed) {
        if (!isNodeModulesRelative(logicalRel) && !isNodeModulesRelative(realRel)) {
          state.untrackedExternal = true;
          addReason('repo-dir-symlink');
        } else if (exists) {
          addBounded(seenTrackedKeys, MAX_TRACKED_KEYS, cacheKey);
        }
        return;
      }
      if (isIgnoredRelative(logicalRel) && isIgnoredRelative(realRel)) {
        if (exists) addBounded(seenTrackedKeys, MAX_TRACKED_KEYS, cacheKey);
        return;
      }
      if (logicalRel && !isNodeModulesRelative(logicalRel)) {
        if (effectiveKind === 'entry') state.entries.add(logicalRel);
        state.files.add(logicalRel);
      }
      if (realRel && !isNodeModulesRelative(realRel)) {
        if (effectiveKind === 'entry') state.entries.add(realRel);
        state.files.add(realRel);
      }
      if (exists) addBounded(seenTrackedKeys, MAX_TRACKED_KEYS, cacheKey);
      return;
    }

    if (isIgnoredRelative(realRel)) {
      if (exists) {
        if (!specialTarget && absCmp === normalizeCmp(resolved)) {
          const matchedRoot = rawIsolatedResolved.find((root) => isUnderPath(abs, root));
          if (matchedRoot) {
            cacheVerifiedRealPath(abs, absCmp, verifiedIsolatedDirs, seenIsolatedFiles, (p) => isUnderPath(p, matchedRoot));
          }
        }
        addBounded(seenTrackedKeys, MAX_TRACKED_KEYS, cacheKey);
      }
      return;
    }
    if (effectiveKind === 'dir') {
      state.dirs.add(realRel || '.');
      if (exists) addBounded(seenTrackedKeys, MAX_TRACKED_KEYS, cacheKey);
      return;
    }
    if (!realRel) return;
    if (effectiveKind === 'entry') state.entries.add(realRel);
    state.files.add(realRel);
    if (exists) addBounded(seenTrackedKeys, MAX_TRACKED_KEYS, cacheKey);
  };

  // 记录当前进程的非内联脚本入口。
  const hasInlineCodeFlag = (process.execArgv || []).some((arg) =>
    arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print');
  if (!hasInlineCodeFlag && process.argv[1]) {
    recordPath(process.argv[1], 'entry');
  }

  // 拦截 CommonJS 模块解析。
  const origResolveFilename = Module._resolveFilename;
  Module._resolveFilename = function wrappedResolveFilename(request, parent, isMain, options) {
    const resolved = origResolveFilename.call(this, request, parent, isMain, options);
    if (typeof resolved === 'string' && !resolved.startsWith('node:') && path.isAbsolute(resolved)) {
      try { recordPath(resolved, 'file'); } catch { /* 静默避免干扰模块解析 */ }
    }
    return resolved;
  };

  // 拦截 fs 只读 API 与目录遍历 API，并保留 .native 与 [util.promisify.custom]。
  const fsReadFileMethods = ['readFileSync', 'readFile', 'openSync', 'open', 'createReadStream', 'copyFileSync', 'copyFile'];
  const fsProbeMethods = ['statSync', 'stat', 'lstatSync', 'lstat', 'accessSync', 'access', 'existsSync', 'exists', 'realpathSync', 'realpath', 'readlinkSync', 'readlink'];
  const fsDirMethods = ['readdirSync', 'readdir', 'opendirSync', 'opendir'];

  const wrapTargetMethod = (target, methodName, kind) => {
    const original = target && target[methodName];
    if (typeof original !== 'function') return;
    const wrapFsFn = (fn) => function trackedFsCall(...args) {
      if (args.length > 0 && typeof args[0] !== 'number') {
        try { recordPath(args[0], kind); } catch { /* 静默避免干扰业务路径 */ }
      }
      return fn.apply(this, args);
    };
    const wrapped = wrapFsFn(original);
    if (typeof original.native === 'function') {
      wrapped.native = wrapFsFn(original.native);
    }
    if (typeof original[CUSTOM_PROMISIFY] === 'function') {
      wrapped[CUSTOM_PROMISIFY] = wrapFsFn(original[CUSTOM_PROMISIFY]);
    }
    target[methodName] = wrapped;
  };

  for (const name of fsReadFileMethods) wrapTargetMethod(fs, name, 'file');
  for (const name of fsProbeMethods) wrapTargetMethod(fs, name, 'probe');
  for (const name of fsDirMethods) wrapTargetMethod(fs, name, 'dir');

  const fsPromisesTargets = [fs.promises];
  try {
    const directPromises = require('fs/promises');
    if (directPromises && directPromises !== fs.promises) fsPromisesTargets.push(directPromises);
  } catch { /* 忽略 */ }

  const promiseReadFileMethods = ['readFile', 'open', 'copyFile'];
  const promiseProbeMethods = ['stat', 'lstat', 'access', 'realpath', 'readlink'];
  const promiseDirMethods = ['readdir', 'opendir'];
  for (const promisesObj of fsPromisesTargets) {
    if (!promisesObj) continue;
    for (const name of promiseReadFileMethods) wrapTargetMethod(promisesObj, name, 'file');
    for (const name of promiseProbeMethods) wrapTargetMethod(promisesObj, name, 'probe');
    for (const name of promiseDirMethods) wrapTargetMethod(promisesObj, name, 'dir');
  }

  // 对会改变路径拓扑的 fs/fs.promises 方法在调用前后及回调/Promise 完成时清空路径缓存。
  const wrapTopologySync = (fn) => function trackedTopologySync(...args) {
    clearPathCaches();
    try {
      return fn.apply(this, args);
    } finally {
      clearPathCaches();
    }
  };
  const wrapTopologyPromise = (fn) => function trackedTopologyPromise(...args) {
    clearPathCaches();
    const res = fn.apply(this, args);
    return Promise.resolve(res).then(
      (value) => { clearPathCaches(); return value; },
      (err) => { clearPathCaches(); throw err; }
    );
  };
  const wrapTopologyCallback = (fn) => function trackedTopologyCallback(...args) {
    const nextArgs = [...args];
    if (nextArgs.length > 0 && typeof nextArgs[nextArgs.length - 1] === 'function') {
      const origCb = nextArgs[nextArgs.length - 1];
      nextArgs[nextArgs.length - 1] = function wrappedTopologyCallback(...cbArgs) {
        clearPathCaches();
        return origCb.apply(this, cbArgs);
      };
    }
    clearPathCaches();
    try {
      return fn.apply(this, nextArgs);
    } catch (err) {
      clearPathCaches();
      throw err;
    }
  };
  const wrapTopologyMethod = (target, methodName, mode) => {
    const original = target && target[methodName];
    if (typeof original !== 'function') return;
    const wrapper = mode === 'sync'
      ? wrapTopologySync
      : (mode === 'promise' ? wrapTopologyPromise : wrapTopologyCallback);
    const wrapped = wrapper(original);
    if (typeof original.native === 'function') {
      wrapped.native = wrapper(original.native);
    }
    if (typeof original[CUSTOM_PROMISIFY] === 'function') {
      wrapped[CUSTOM_PROMISIFY] = wrapTopologyPromise(original[CUSTOM_PROMISIFY]);
    }
    target[methodName] = wrapped;
  };

  for (const name of ['symlinkSync', 'renameSync', 'unlinkSync', 'rmSync', 'rmdirSync']) {
    wrapTopologyMethod(fs, name, 'sync');
  }
  for (const name of ['symlink', 'rename', 'unlink', 'rm', 'rmdir']) {
    wrapTopologyMethod(fs, name, 'callback');
  }
  for (const promisesObj of fsPromisesTargets) {
    if (!promisesObj) continue;
    for (const name of ['symlink', 'rename', 'unlink', 'rm', 'rmdir']) {
      wrapTopologyMethod(promisesObj, name, 'promise');
    }
  }

  // 拦截 worker_threads.Worker：子线程不自动继承 NODE_OPTIONS --require，直接标记未受控外部执行。
  try {
    const workerThreads = require('worker_threads');
    if (workerThreads && typeof workerThreads.Worker === 'function') {
      const OrigWorker = workerThreads.Worker;
      workerThreads.Worker = new Proxy(OrigWorker, {
        construct(target, argArray, newTarget) {
          state.untrackedExternal = true;
          addReason('调用未追踪的 worker_threads.Worker');
          return Reflect.construct(target, argArray, newTarget === workerThreads.Worker ? target : newTarget);
        },
      });
    }
  } catch { /* 忽略不支持 worker_threads 的环境 */ }

  const extractNodeEntryFromArgs = (args) => {
    const valueFlags = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '-e', '--eval', '-p', '--print', '--env-file', '--input-type']);
    let hasInline = false;
    let firstEntry = '';
    for (let index = 0; index < args.length; index += 1) {
      const arg = String(args[index] || '');
      if (!arg) continue;
      if (arg === '--') {
        if (args[index + 1] && !hasInline) firstEntry = String(args[index + 1]);
        break;
      }
      if (arg.startsWith('-')) {
        if (arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print' || arg.startsWith('--eval=') || arg.startsWith('--print=')) {
          hasInline = true;
        }
        if (!arg.includes('=') && valueFlags.has(arg)) index += 1;
        continue;
      }
      firstEntry = arg;
      break;
    }
    if (hasInline || !firstEntry) return '';
    return /\.(?:mjs|js|cjs)$/i.test(firstEntry) ? firstEntry : '';
  };

  const hasDangerousNodeFlags = (argv, { stopAtPositional = true } = {}) => {
    if (!Array.isArray(argv)) return false;
    const valueFlags = new Set(['-r', '--require', '-C', '--conditions', '--env-file', '--input-type', '--loader', '--experimental-loader', '--import', '-e', '--eval', '-p', '--print']);
    for (let index = 0; index < argv.length; index += 1) {
      const arg = String(argv[index] ?? '');
      if (!arg) continue;
      if (arg === '--') break;
      if (!arg.startsWith('-')) {
        if (stopAtPositional) break;
        continue;
      }
      const eqIdx = arg.indexOf('=');
      const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
      if (flag === '-e' || flag === '--eval' || flag === '-p' || flag === '--print'
        || flag === '--loader' || flag === '--experimental-loader'
        || flag === '--no-node-options' || flag === '--import'
        || flag === '--test' || /^--test-/.test(flag)
        || (/^-[^-]/.test(flag) && /[ep]/.test(flag.slice(1)))) {
        return true;
      }
      if (eqIdx < 0 && valueFlags.has(flag)) index += 1;
    }
    return false;
  };

  const isPathOverridden = (options) => {
    if (!options || options.env === undefined) return false;
    if (!options.env || typeof options.env !== 'object') return true;
    const actual = getEnvEntryCaseInsensitive(options.env, 'PATH');
    const expected = getEnvEntryCaseInsensitive(process.env, 'PATH');
    if (actual.ambiguous || expected.ambiguous) return true;
    if (!actual.found && !expected.found) return false;
    return actual.found !== expected.found || String(actual.value) !== String(expected.value);
  };

  const isTrackingEnvPreserved = (options) => {
    if (!trackerMarker) return false;
    const envObj = (options && options.env !== undefined) ? options.env : process.env;
    if (!envObj || typeof envObj !== 'object') return false;
    for (const key of REQUIRED_DEP_ENV_KEYS) {
      const actual = getEnvEntryCaseInsensitive(envObj, key);
      const expected = getEnvEntryCaseInsensitive(process.env, key);
      if (actual.ambiguous || expected.ambiguous) return false;
      if (actual.found !== expected.found) return false;
      if (expected.found && String(actual.value) !== String(expected.value)) return false;
    }
    const nodeOptsEntry = getEnvEntryCaseInsensitive(envObj, 'NODE_OPTIONS');
    if (nodeOptsEntry.ambiguous || !nodeOptsEntry.found) return false;
    return hasExactMarkerToken(String(nodeOptsEntry.value || ''), trackerMarker);
  };

  const areNativeChildIsolated = (childArgs, childCwd, options) => {
    if (!isStrictlyIsolatedTarget(childCwd, process.cwd())) return false;
    const pathValueFlags = new Set(['-C', '--git-dir', '--work-tree', '--repo-root', '--audit-root', '--config']);
    let afterDoubleDash = false;
    for (let index = 0; index < childArgs.length; index += 1) {
      const arg = String(childArgs[index] ?? '');
      if (!arg) continue;
      if (!afterDoubleDash && arg === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash) {
        if (pathValueFlags.has(arg)) {
          if (index + 1 >= childArgs.length) return false;
          if (!isStrictlyIsolatedTarget(String(childArgs[index + 1] ?? ''), childCwd)) return false;
          index += 1;
          continue;
        }
        if (arg.startsWith('-C') && arg.length > 2) {
          if (!isStrictlyIsolatedTarget(arg.slice(2), childCwd)) return false;
          continue;
        }
        const eqIdx = arg.indexOf('=');
        if (arg.startsWith('-') && eqIdx > 0) {
          if (!isStrictlyIsolatedTarget(arg.slice(eqIdx + 1), childCwd)) return false;
          continue;
        }
        if (arg.startsWith('-')) continue;
      }
      if (!isStrictlyIsolatedTarget(arg, childCwd)) return false;
    }
    const effectiveEnv = (options && options.env !== undefined) ? options.env : process.env;
    if (!effectiveEnv || typeof effectiveEnv !== 'object') return false;
    for (const envName of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'AIAUDIT_CONFIG', 'AIAUDIT_AUDIT_ROOT', 'AIAUDIT_ROOT']) {
      const entry = getEnvEntryCaseInsensitive(effectiveEnv, envName);
      if (entry.ambiguous) return false;
      if (entry.found && entry.value && !isStrictlyIsolatedTarget(String(entry.value), childCwd)) {
        return false;
      }
    }
    return true;
  };

  const inspectChildInvocation = (methodName, args) => {
    if (methodName === 'exec' || methodName === 'execSync') {
      state.untrackedExternal = true;
      addReason(`调用不可追踪的shell命令方法: child_process.${methodName}`);
      return { isNodeChild: false };
    }

    if (methodName === 'fork') {
      const modulePath = args[0];
      const hasArgsArray = Array.isArray(args[1]);
      const options = hasArgsArray ? args[2] : args[1];
      const childCwd = (options && typeof options.cwd === 'string') ? options.cwd : process.cwd();
      if (options && options.execPath !== undefined) {
        const execStr = String(options.execPath || '').trim();
        if (path.isAbsolute(execStr) || /[/\\]/.test(execStr)) {
          const execReal = tryRealpath(path.resolve(childCwd, execStr)) || path.resolve(childCwd, execStr);
          if (!isSamePath(execReal, nodeExecReal)) {
            state.untrackedExternal = true;
            addReason(`fork 指定非当前Node execPath: ${options.execPath}`);
            return { isNodeChild: false };
          }
        } else if (!/^node(?:\.exe)?$/i.test(execStr)) {
          state.untrackedExternal = true;
          addReason(`fork 指定非Node execPath: ${options.execPath}`);
          return { isNodeChild: false };
        } else if (isPathOverridden(options)) {
          state.untrackedChild = true;
          addReason('fork 子进程覆盖 PATH');
        }
      }
      if (!isTrackingEnvPreserved(options)) {
        state.untrackedChild = true;
        addReason('fork 子进程丢失或篡改追踪环境变量');
      }
      if (hasDangerousNodeFlags(options?.execArgv, { stopAtPositional: false })) {
        state.untrackedChild = true;
        addReason('fork 子进程含非受控 Node 参数');
      }
      if (typeof modulePath === 'string' && modulePath) recordPath(modulePath, 'entry', childCwd);
      return { isNodeChild: true };
    }

    const command = String(args[0] || '').trim();
    const hasArgsArray = Array.isArray(args[1]);
    const childArgs = hasArgsArray ? args[1] : [];
    const options = hasArgsArray
      ? args[2]
      : (args[1] && typeof args[1] === 'object' && !Array.isArray(args[1]) ? args[1] : undefined);

    if (options && options.shell) {
      state.untrackedExternal = true;
      addReason(`child_process.${methodName} 启用 shell`);
      return { isNodeChild: false };
    }

    const childCwd = (options && typeof options.cwd === 'string') ? options.cwd : process.cwd();
    const resolvedCmd = (path.isAbsolute(command) || /[/\\]/.test(command))
      ? (tryRealpath(path.resolve(childCwd, command)) || path.resolve(childCwd, command))
      : '';
    const baseName = path.basename(command);
    const pathOverridden = isPathOverridden(options);

    const isExactNode = Boolean(resolvedCmd && isSamePath(resolvedCmd, nodeExecReal));
    const isBareNode = !resolvedCmd && /^node(?:\.exe)?$/i.test(baseName);
    if (isExactNode || isBareNode) {
      if (isBareNode && pathOverridden) {
        state.untrackedChild = true;
        addReason('node 子进程覆盖 PATH');
      }
      if (!isTrackingEnvPreserved(options)) {
        state.untrackedChild = true;
        addReason('node 子进程丢失或篡改追踪环境变量');
      }
      if (hasDangerousNodeFlags(childArgs, { stopAtPositional: true })) {
        state.untrackedChild = true;
        addReason('node 子进程含非受控执行参数');
      }
      const entry = extractNodeEntryFromArgs(childArgs);
      if (entry) recordPath(entry, 'entry', childCwd);
      return { isNodeChild: true };
    }

    if (resolvedCmd) {
      if (candidateExe && isSamePath(resolvedCmd, candidateExe)) {
        if (!areNativeChildIsolated(childArgs, childCwd, options)) {
          state.untrackedExternal = true;
          addReason('unisolated-native-child:candidate');
        } else {
          state.usedCandidate = true;
        }
        return { isNodeChild: false };
      }
      if (isUnderPath(resolvedCmd, distRoot)) {
        state.untrackedExternal = true;
        addReason('dist-non-candidate');
        return { isNodeChild: false };
      }
    }

    if (installedAiaudit && ((resolvedCmd && isSamePath(resolvedCmd, installedAiaudit))
      || (!resolvedCmd && !pathOverridden && /^aiaudit(?:\.exe)?$/i.test(baseName)))) {
      if (!areNativeChildIsolated(childArgs, childCwd, options)) {
        state.untrackedExternal = true;
        addReason('unisolated-native-child:aiaudit');
      } else {
        state.usedInstalledAiaudit = true;
      }
      return { isNodeChild: false };
    }

    if ((!resolvedCmd && !pathOverridden && /^git(?:\.exe)?$/i.test(baseName))
      || (resolvedCmd && /^git(?:\.exe)?$/i.test(path.basename(resolvedCmd)))) {
      if (!areNativeChildIsolated(childArgs, childCwd, options)) {
        state.untrackedExternal = true;
        addReason('unisolated-native-child:git');
      } else {
        state.usedGit = true;
      }
      return { isNodeChild: false };
    }

    state.untrackedExternal = true;
    addReason(`未受控外部命令: ${command || '<empty>'}`);
    return { isNodeChild: false };
  };

  const childProcessMethods = ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork', 'exec', 'execSync'];
  for (const methodName of childProcessMethods) {
    const original = childProcess[methodName];
    if (typeof original !== 'function') continue;
    const isSync = methodName.endsWith('Sync');
    const wrapChildFn = (fn, isPromisified = false) => function trackedChildProcessCall(...args) {
      let info = { isNodeChild: false };
      try { info = inspectChildInvocation(methodName, args) || info; } catch { state.untrackedExternal = true; }
      let result;
      if (isSync) {
        try {
          result = fn.apply(this, args);
        } finally {
          clearPathCaches();
        }
      } else {
        const nextArgs = [...args];
        if (!isPromisified && (methodName === 'exec' || methodName === 'execFile')
          && nextArgs.length > 0 && typeof nextArgs[nextArgs.length - 1] === 'function') {
          const origCb = nextArgs[nextArgs.length - 1];
          nextArgs[nextArgs.length - 1] = function wrappedChildCallback(...cbArgs) {
            clearPathCaches();
            return origCb.apply(this, cbArgs);
          };
        }
        clearPathCaches();
        try {
          result = fn.apply(this, nextArgs);
        } finally {
          clearPathCaches();
        }
      }
      const targetObj = result && typeof result === 'object' ? (result.child || result) : null;
      if (!isSync) {
        if (targetObj && typeof targetObj.once === 'function') {
          targetObj.once('close', clearPathCaches);
        }
        if (isPromisified && result && typeof result.then === 'function') {
          // 挂接旁路清理同时保留原 Promise 引用（含 .child 属性）及 rejection。
          result.then(() => { clearPathCaches(); }, () => { clearPathCaches(); });
        }
      }
      if (info.isNodeChild) {
        const pid = targetObj && typeof targetObj.pid === 'number' ? targetObj.pid : null;
        if (Number.isInteger(pid) && pid > 0) {
          state.spawnedNodePids.add(pid);
        }
      }
      return result;
    };
    const wrapped = wrapChildFn(original, false);
    if (typeof original[CUSTOM_PROMISIFY] === 'function') {
      wrapped[CUSTOM_PROMISIFY] = wrapChildFn(original[CUSTOM_PROMISIFY], true);
    }
    childProcess[methodName] = wrapped;
  }

  process.on('exit', () => {
    try {
      rawMkdirSync(depDirResolved, { recursive: true });
      const nonce = crypto.randomBytes(6).toString('hex');
      const outputPath = path.join(depDirResolved, `p-${process.pid}-${nonce}.json`);
      const payload = {
        pid: process.pid,
        entries: [...state.entries],
        files: [...state.files],
        dirs: [...state.dirs],
        spawnedNodePids: [...state.spawnedNodePids],
        usedCandidate: state.usedCandidate,
        usedInstalledAiaudit: state.usedInstalledAiaudit,
        usedGit: state.usedGit,
        untrackedChild: state.untrackedChild,
        untrackedExternal: state.untrackedExternal,
        reasons: state.reasons,
      };
      rawWriteFileSync(outputPath, JSON.stringify(payload), 'utf8');
    } catch {
      // 落盘失败静默忽略，由聚合器按缺失进程记录触发 Fail-Closed。
    }
  });
}

installTracker();
