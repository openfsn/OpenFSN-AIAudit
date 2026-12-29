// @aiep doc-write-boundary-session-pipeline-refactor-plan#feature/session-lifecycle
const fs = require('node:fs');

const RETRY_DELAYS_MS = Object.freeze([25, 50, 75, 100, 125, 150, 175, 200, 225, 250, 275, 300]);

function renameSessionTempWithRetry(tempPath, targetPath, expectedBytes, beforeRetry) {
  const initialIdentity = sessionTempIdentity(tempPath);
  if (!initialIdentity) throw sessionIdentityConflict();
  try { fs.renameSync(tempPath, targetPath); return; }
  catch (error) {
    if (process.platform !== 'win32' || error?.code !== 'EPERM') throw error;
    const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
    for (let attempt = 0; attempt < RETRY_DELAYS_MS.length; attempt += 1) {
      Atomics.wait(waitBuffer, 0, 0, RETRY_DELAYS_MS[attempt]);
      let checked;
      try { checked = beforeRetry(); } catch { checked = null; }
      if (!checked?.ok || !sameSessionTemp(tempPath, initialIdentity, expectedBytes)) throw sessionIdentityConflict();
      try { fs.renameSync(tempPath, targetPath); return; }
      catch (retryError) { if (retryError?.code !== 'EPERM' || attempt === RETRY_DELAYS_MS.length - 1) throw retryError; }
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

module.exports = { renameSessionTempWithRetry };
