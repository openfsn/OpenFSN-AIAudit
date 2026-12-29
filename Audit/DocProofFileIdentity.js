// @aiep managed-optional-section-and-proof-lineage-recovery-plan#feature/proof-lineage
const fs = require('fs');
const { sameDocFileIdentity } = require('./DocFileIdentity.js');
const { resolveSafeDocWriteTarget } = require('./DocManagedBoundary.js');

function matchesDocFilePath(root, left, right) {
  if (left === right) return true;
  if (process.platform !== 'win32' || left.toLowerCase() !== right.toLowerCase()) return false;
  const leftTarget = resolveSafeDocWriteTarget({ root, file: left, create: false });
  const rightTarget = resolveSafeDocWriteTarget({ root, file: right, create: false });
  if (!leftTarget.ok || !rightTarget.ok) return false;
  try {
    const leftBefore = fs.lstatSync(leftTarget.absolute, { bigint: true });
    const rightBefore = fs.lstatSync(rightTarget.absolute, { bigint: true });
    // 大小写相似只能进入判别；仓内安全边界和真实文件身份共同决定能否合链。
    if (!resolveSafeDocWriteTarget({ root, file: left, create: false }).ok
      || !resolveSafeDocWriteTarget({ root, file: right, create: false }).ok) return false;
    const leftAfter = fs.lstatSync(leftTarget.absolute, { bigint: true });
    const rightAfter = fs.lstatSync(rightTarget.absolute, { bigint: true });
    const safe = [leftBefore, rightBefore, leftAfter, rightAfter]
      .every((stat) => stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n && stat.ino > 0n);
    return safe && sameDocFileIdentity(leftBefore, rightBefore)
      && sameDocFileIdentity(leftBefore, leftAfter) && sameDocFileIdentity(rightBefore, rightAfter);
  } catch {
    return false;
  }
}

module.exports = { matchesDocFilePath };
