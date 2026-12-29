// @aiep managed-state-recovery-and-optional-create-plan#feature/doc-index-raw-byte-repair
const fs = require('fs');
const path = require('path');

function sameDocFileIdentity(left, right, { crossStatApis = false } = {}) {
  if (!left || !right) return false;
  const leftDevice = String(left.dev);
  const rightDevice = String(right.dev);
  // Windows 路径 stat 的 dev 可能为 0；同 API 的前后检查仍必须比较 dev。
  const unavailablePathDevice = process.platform === 'win32' && crossStatApis
    && (leftDevice === '0' || rightDevice === '0');
  if (!unavailablePathDevice && leftDevice !== rightDevice) return false;
  const timeFields = typeof left.mtimeNs === 'bigint' && typeof right.mtimeNs === 'bigint'
    ? ['mtimeNs', 'ctimeNs'] : ['mtimeMs', 'ctimeMs'];
  return ['ino', 'size', 'nlink', ...timeFields].every((key) => left[key] !== undefined
    && right[key] !== undefined && String(left[key]) === String(right[key]));
}

function sameDocRepoRootIdentity(left, right) {
  const absolute = (value) => typeof value === 'string' && value.length > 0 && !value.includes('\0')
    && (path.isAbsolute(value) || path.win32.isAbsolute(value));
  if (!absolute(left) || !absolute(right)) return false;
  if (left === right) return true;
  if (process.platform !== 'win32') return false;
  try {
    const leftPath = path.win32.resolve(left);
    const rightPath = path.win32.resolve(right);
    if (leftPath.toLowerCase() !== rightPath.toLowerCase()) return false;
    const realpath = fs.realpathSync.native || fs.realpathSync;
    const leftReal = realpath(leftPath);
    const rightReal = realpath(rightPath);
    if (leftReal.toLowerCase() !== rightReal.toLowerCase()) return false;
    const leftStat = fs.lstatSync(leftReal, { bigint: true });
    const rightStat = fs.lstatSync(rightReal, { bigint: true });
    return leftStat.isDirectory() && rightStat.isDirectory()
      && !leftStat.isSymbolicLink() && !rightStat.isSymbolicLink()
      && sameDocFileIdentity(leftStat, rightStat);
  } catch {
    return false;
  }
}

module.exports = { sameDocFileIdentity, sameDocRepoRootIdentity };
