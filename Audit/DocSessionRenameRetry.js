// @aiep doc-write-boundary-session-pipeline-refactor-plan#feature/session-lifecycle
const fs = require('node:fs');

// 仅在 Windows 遭遇瞬时文件共享/扫描锁（EPERM/EBUSY/EACCES）时逐级退避（总计 6.0s），正常路径零等待。
const RETRY_DELAYS_MS = Object.freeze([50, 100, 150, 200, 300, 400, 500, 600, 800, 1000, 1000, 1000]);
const TRANSIENT_WIN_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function isTransientWinLock(error) {
  return process.platform === 'win32' && TRANSIENT_WIN_LOCK_CODES.has(error?.code);
}

function renameSessionTempWithRetry(tempPath, targetPath, expectedBytes, beforeRetry) {
  const initialIdentity = sessionTempIdentity(tempPath);
  if (!initialIdentity) throw sessionIdentityConflict();
  try { fs.renameSync(tempPath, targetPath); return; }
  catch (error) {
    if (!isTransientWinLock(error)) throw error;
    const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
    for (let attempt = 0; attempt < RETRY_DELAYS_MS.length; attempt += 1) {
      Atomics.wait(waitBuffer, 0, 0, RETRY_DELAYS_MS[attempt]);
      let checked;
      try { checked = beforeRetry(); } catch { checked = null; }
      if (!checked?.ok || !sameSessionTemp(tempPath, initialIdentity, expectedBytes)) throw sessionIdentityConflict();
      try { fs.renameSync(tempPath, targetPath); return; }
      catch (retryError) { if (!isTransientWinLock(retryError) || attempt === RETRY_DELAYS_MS.length - 1) throw retryError; }
    }
  }
}

function linkSessionTempWithRetry(tempPath, targetPath, expectedBytes) {
  const initialIdentity = sessionTempIdentity(tempPath);
  if (!initialIdentity) throw sessionIdentityConflict();
  let waitBuffer;
  const waitTurn = (attempt) => {
    if (!waitBuffer) waitBuffer = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(waitBuffer, 0, 0, RETRY_DELAYS_MS[attempt]);
  };
  try { fs.linkSync(tempPath, targetPath); }
  catch (error) {
    // 并发 create 遇到 EEXIST 必须立即拒绝，绝不重试，防止覆写已存在会话。
    if (error?.code === 'EEXIST' || !isTransientWinLock(error)) throw error;
    for (let attempt = 0; attempt < RETRY_DELAYS_MS.length; attempt += 1) {
      waitTurn(attempt);
      if (!sameSessionTemp(tempPath, initialIdentity, expectedBytes)) throw sessionIdentityConflict();
      try { fs.linkSync(tempPath, targetPath); break; }
      catch (retryError) {
        if (retryError?.code === 'EEXIST' || !isTransientWinLock(retryError) || attempt === RETRY_DELAYS_MS.length - 1) throw retryError;
      }
    }
  }
  try { fs.rmSync(tempPath); }
  catch (error) {
    const markInstalled = (err) => { if (err && typeof err === 'object' && !Object.isFrozen(err)) err.installed = true; return err; };
    if (!isTransientWinLock(error)) throw markInstalled(error);
    for (let attempt = 0; attempt < RETRY_DELAYS_MS.length; attempt += 1) {
      waitTurn(attempt);
      try { fs.rmSync(tempPath); return; }
      catch (retryError) {
        if (!isTransientWinLock(retryError) || attempt === RETRY_DELAYS_MS.length - 1) throw markInstalled(retryError);
      }
    }
  }
}

function sessionTempIdentity(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) return '';
  return ['dev', 'ino', 'size', 'nlink', 'mtimeNs'].map((key) => String(stat[key])).join(':');
}

function sameSessionTemp(file, identity, expectedBytes) {
  try { return sessionTempIdentity(file) === identity && fs.readFileSync(file).equals(expectedBytes); }
  catch { return false; }
}

function sessionIdentityConflict() {
  const error = new Error('session-identity-conflict');
  error.code = 'session-identity-conflict';
  return error;
}

module.exports = { renameSessionTempWithRetry, linkSessionTempWithRetry };
