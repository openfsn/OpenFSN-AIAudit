// @aiep tested-rename-closeout-projection-fix-plan#feature/canonical-case-closeout
const fs = require('fs');
const path = require('path');
const { hashRegularFileStream } = require('./GitUtils.js');

function captureCaseReplacement(root, deleted, added, checkedParents) {
  const oldAbsolute = path.resolve(root, ...deleted.file.split('/'));
  const absolute = path.resolve(root, ...added.file.split('/'));
  const oldStat = fs.lstatSync(oldAbsolute, { bigint: true });
  const stat = fs.lstatSync(absolute, { bigint: true });
  const rootStat = fs.lstatSync(root);
  // pkg 会把 realpathSync.native 替换为保留调用方大小写的 JS 版本，物理同一性以设备号和文件号为准。
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !oldStat.isFile() || oldStat.isSymbolicLink()
    || !stat.isFile() || stat.isSymbolicLink() || oldStat.nlink !== 1n || stat.nlink !== 1n
    || !stat.ino || !oldStat.ino || stat.dev !== oldStat.dev || stat.ino !== oldStat.ino) {
    throw new Error('大小写替换必须解析到同一个单链接普通文件');
  }
  assertOrdinaryParents(root, oldAbsolute, checkedParents);
  assertOrdinaryParents(root, absolute, checkedParents);
  const oidHex = String(added.oid || '').toLowerCase();
  if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(oidHex)) {
    throw new Error('大小写替换的 index blob OID 长度或格式无效');
  }
  const gitBlobAlgorithm = oidHex.length === 64 ? 'sha256' : 'sha1';
  const { beforeLstat, afterLstat, totalBytes, gitBlobOid, sha256 } = hashRegularFileStream(absolute, {
    gitBlobAlgorithm,
    includeSha256: true,
    bigintStat: true,
  });
  const oldAfter = fs.lstatSync(oldAbsolute, { bigint: true });
  const identity = caseReplacementIdentity(stat);
  if (gitBlobOid !== oidHex || totalBytes !== stat.size || afterLstat.nlink !== 1n || oldAfter.nlink !== 1n
    || JSON.stringify(identity) !== JSON.stringify(caseReplacementIdentity(beforeLstat))
    || JSON.stringify(identity) !== JSON.stringify(caseReplacementIdentity(afterLstat))
    || JSON.stringify(identity) !== JSON.stringify(caseReplacementIdentity(oldAfter))) {
    throw new Error('大小写替换的原始字节、index blob 或读取期间物理身份不一致');
  }
  return { oldFile: deleted.file, file: added.file, mode: added.mode, oid: added.oid,
    identity, rawHash: sha256 };
}

function caseReplacementIdentity(stat) {
  return { dev: stat.dev.toString(), ino: stat.ino.toString(), size: stat.size.toString(), mode: stat.mode.toString(),
    mtimeNs: stat.mtimeNs.toString(), ctimeNs: stat.ctimeNs.toString() };
}

function assertOrdinaryParents(root, absolute, checked) {
  let parent = path.dirname(absolute);
  while (parent !== root) {
    if (!checked.has(parent)) {
      const stat = fs.lstatSync(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('缓存撤管理路径的父目录是链接或非目录');
      checked.add(parent);
    }
    parent = path.dirname(parent);
  }
}

module.exports = { captureCaseReplacement, assertOrdinaryParents };
