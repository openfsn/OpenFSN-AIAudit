// @aiep verifiable-completion-and-test-effectiveness-plan#feature/proof-freshness-gate
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { computeAcceptanceProofHash } = require('./AcceptanceProofFreshness.js');
const { hashRawDocumentContent } = require('../DocOperationProof.js');
const { decodeAcceptanceEvidence } = require('./AcceptanceEvidenceDecodeScope.js');
const {
  MAX_JSON_DEPTH,
  MAX_JSON_NODES,
  MAX_PERSISTED_PROOF_BYTES,
  serializeAcceptanceProof,
} = require('./AcceptanceProofCapacity.js');
const PROOF_DIRECTORY = '.openfsn/aiaudit/TrustLoop/AcceptanceProofs';
const PROOF_REF_PATTERN = /^\.openfsn\/aiaudit\/TrustLoop\/AcceptanceProofs\/([a-f0-9]{64})\.json$/;

function persistAcceptanceProof(options = {}) {
  const proof = options.proof;
  const validation = validateModernProof(proof);
  if (!validation.ok) return validation;
  const digest = proof.proofHash.slice('sha256:'.length);
  const proofRef = `${PROOF_DIRECTORY}/${digest}.json`;
  if (!isIgnoredProofRef(options.repoRoot, proofRef)) {
    return failure('E_ACCEPTANCE_PROOF_STORE_NOT_IGNORED', 'acceptance proof store 未被 Git ignore，拒绝写入。');
  }
  const store = resolveStoreDirectory(options.repoRoot, true);
  if (!store.ok) return store;
  const target = path.join(store.absolute, `${digest}.json`);
  const serialized = serializeAcceptanceProof(proof);
  if (serialized.length > MAX_PERSISTED_PROOF_BYTES) {
    return failure('E_ACCEPTANCE_PROOF_TOO_LARGE', 'acceptance proof 超过持久化大小上限。');
  }
  const inspected = inspectJsonStructure(serialized.toString('utf8'));
  if (!inspected.ok) return failure(inspected.code, inspected.message);
  const existing = readExistingBytes(target, store.absolute);
  if (existing.exists) {
    if (existing.code === 'E_ACCEPTANCE_PROOF_REF_INVALID') {
      const settled = waitForExistingBytes(target, store.absolute);
      if (settled.exists && settled.ok && settled.bytes.equals(serialized)) {
        return { ok: true, status: 'persisted', proofRef, directorySync: 'concurrent' };
      }
      return failure(settled.code || existing.code, settled.message || existing.message);
    }
    if (existing.ok && existing.bytes.equals(serialized)) {
      return { ok: true, status: 'persisted', proofRef, directorySync: 'existing' };
    }
    return failure('E_ACCEPTANCE_PROOF_COLLISION', 'proofHash 对应文件已存在但内容不同。');
  }

  const temporary = path.join(store.absolute, `.${digest}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, serialized);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.linkSync(temporary, target);
    fs.rmSync(temporary, { force: true });
    const directorySync = syncDirectory(store.absolute);
    if (!directorySync.ok) {
      try { fs.rmSync(target, { force: true }); } catch {}
      return failure('E_ACCEPTANCE_PROOF_DIRECTORY_SYNC', 'acceptance proof 目录同步失败。');
    }
    return { ok: true, status: 'persisted', proofRef, directorySync: directorySync.status };
  } catch {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.rmSync(temporary, { force: true }); } catch {}
    const raced = waitForExistingBytes(target, store.absolute);
    if (raced.exists && raced.ok && raced.bytes.equals(serialized)) {
      return { ok: true, status: 'persisted', proofRef, directorySync: 'concurrent' };
    }
    return failure('E_ACCEPTANCE_PROOF_WRITE', 'acceptance proof 原子写入失败。');
  }
}

function readAcceptanceProof(options = {}) {
  const match = PROOF_REF_PATTERN.exec(String(options.proofRef || ''));
  if (!match) return failure('E_ACCEPTANCE_PROOF_REF_INVALID', 'proofRef 必须是固定 TrustLoop acceptance proof 路径。');
  const store = resolveStoreDirectory(options.repoRoot, false);
  if (!store.ok) return store;
  const target = path.join(store.absolute, `${match[1]}.json`);
  try {
    const opened = readProofBytes(target, store.absolute);
    if (!opened.ok) return failure(opened.code, opened.message);
    const rawHash = hashRawDocumentContent(opened.bytes);
    return decodeAcceptanceEvidence({ root: store.absolute, ref: options.proofRef, kind: 'proof', bytes: opened.bytes, rawHash }, () => {
      const text = opened.bytes.toString('utf8');
      const inspected = inspectJsonStructure(text);
      if (!inspected.ok) return failure(inspected.code, inspected.message);
      let proof;
      try {
        proof = JSON.parse(text);
      } catch {
        return failure('E_ACCEPTANCE_PROOF_PARSE', 'acceptance proof JSON 无法解析。');
      }
      const validation = validateModernProof(proof);
      if (!validation.ok) return validation;
      if (proof.proofHash !== `sha256:${match[1]}`) {
        return failure('E_ACCEPTANCE_PROOF_TAMPERED', 'proofRef 文件名与 proofHash 不一致。');
      }
      return { ok: true, status: 'loaded', proofRef: options.proofRef, proof, rawHash };
    });
  } catch (error) {
    if (error?.code === 'ENOENT') return failure('E_ACCEPTANCE_PROOF_MISSING', 'acceptance proof 文件不存在。');
    return failure('E_ACCEPTANCE_PROOF_READ', 'acceptance proof 文件不可读取。');
  }
}

function validateModernProof(proof) {
  if (
    !proof ||
    typeof proof !== 'object' ||
    Array.isArray(proof) ||
    proof.proofVersion !== 'AcceptanceProofV1' ||
    proof.freshness?.schemaVersion !== 1 ||
    !/^sha256:[a-f0-9]{64}$/.test(String(proof.proofHash || ''))
  ) {
    return failure('E_ACCEPTANCE_PROOF_INVALID', '只允许持久化现代 AcceptanceProofV1。');
  }
  try {
    if (computeAcceptanceProofHash(proof) !== proof.proofHash) {
      return failure('E_ACCEPTANCE_PROOF_TAMPERED', 'acceptance proof 的 proofHash 不匹配。');
    }
    return { ok: true };
  } catch {
    return failure('E_ACCEPTANCE_PROOF_INVALID', 'acceptance proof 结构无法安全规范化。');
  }
}

function resolveStoreDirectory(repoRoot, create) {
  try {
    if (typeof repoRoot !== 'string' || !repoRoot || repoRoot.includes('\0')) {
      return failure('E_ACCEPTANCE_PROOF_REF_INVALID', 'repoRoot 不可用于 proof store。');
    }
    const root = realpath(path.resolve(repoRoot));
    if (!fs.statSync(root).isDirectory()) throw new Error('not-directory');
    const absolute = path.join(root, ...PROOF_DIRECTORY.split('/'));
    const ancestor = nearestExistingAncestor(absolute);
    if (!ancestor.ok || !isInside(root, ancestor.real)) {
      return failure('E_ACCEPTANCE_PROOF_REF_INVALID', 'proof store 父路径超出 repoRoot。');
    }
    if (create) fs.mkdirSync(absolute, { recursive: true });
    const actual = realpath(absolute);
    if (!isInside(root, actual)) {
      return failure('E_ACCEPTANCE_PROOF_REF_INVALID', 'proof store realpath 超出 repoRoot。');
    }
    return { ok: true, absolute: actual };
  } catch {
    return failure('E_ACCEPTANCE_PROOF_REF_INVALID', 'proof store 路径不可用。');
  }
}

function readExistingBytes(target, storeRoot) {
  const opened = readProofBytes(target, storeRoot);
  if (opened.ok) return { exists: true, ok: true, bytes: opened.bytes };
  if (opened.code === 'E_ACCEPTANCE_PROOF_MISSING') return { exists: false, ok: true };
  return { exists: true, ok: false, code: opened.code, message: opened.message };
}

function waitForExistingBytes(target, storeRoot) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const result = readExistingBytes(target, storeRoot);
    if (!result.exists || result.ok || result.code !== 'E_ACCEPTANCE_PROOF_REF_INVALID') return result;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  return readExistingBytes(target, storeRoot);
}

function readProofBytes(target, storeRoot) {
  let fd;
  try {
    const prePath = fs.lstatSync(target, { bigint: true });
    if (!prePath.isFile() || prePath.isSymbolicLink() || prePath.nlink !== 1n) {
      return { ok: false, code: 'E_ACCEPTANCE_PROOF_REF_INVALID', message: 'proof 目标必须是单链接普通文件且不得为 reparse/symlink。' };
    }
    const preReal = realpath(target);
    if (!isInside(storeRoot, preReal)) {
      return { ok: false, code: 'E_ACCEPTANCE_PROOF_REF_INVALID', message: 'proof target realpath 超出 store。' };
    }
    const noFollow = Number(fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(target, fs.constants.O_RDONLY | noFollow);
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || !sameFileStat(prePath, before)) {
      return { ok: false, code: 'E_ACCEPTANCE_PROOF_REF_INVALID', message: 'proof 目标必须是单链接普通文件。' };
    }
    if (before.size > BigInt(MAX_PERSISTED_PROOF_BYTES)) {
      return { ok: false, code: 'E_ACCEPTANCE_PROOF_TOO_LARGE', message: 'acceptance proof 超过读取大小上限。' };
    }
    const size = Number(before.size);
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const count = fs.readSync(fd, bytes, offset, size - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    const postPath = fs.lstatSync(target, { bigint: true });
    if (!postPath.isFile() || postPath.isSymbolicLink() || postPath.nlink !== 1n) {
      return { ok: false, code: 'E_ACCEPTANCE_PROOF_REF_INVALID', message: 'proof target 在读取期间变为 reparse/symlink。' };
    }
    const postReal = realpath(target);
    if (
      offset !== size ||
      !sameFileStat(before, after) ||
      !sameFileStat(after, postPath) ||
      preReal !== postReal ||
      !isInside(storeRoot, postReal)
    ) {
      return { ok: false, code: 'E_ACCEPTANCE_PROOF_READ_RACE', message: 'proof 文件在读取期间发生变化。' };
    }
    return { ok: true, bytes };
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, code: 'E_ACCEPTANCE_PROOF_MISSING', message: 'acceptance proof 文件不存在。' };
    return { ok: false, code: 'E_ACCEPTANCE_PROOF_REF_INVALID', message: 'proof 文件无法安全打开。' };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function sameFileStat(left, right) {
  return (process.platform === 'win32' || left.dev === right.dev) &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs;
}

function syncDirectory(directory) {
  let fd;
  try {
    fd = fs.openSync(directory, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
    return { ok: true, status: 'synced' };
  } catch (error) {
    if (process.platform === 'win32' && ['EACCES', 'EBADF', 'EINVAL', 'EISDIR', 'EPERM'].includes(String(error?.code || ''))) {
      return { ok: true, status: 'unsupported' };
    }
    return { ok: false, status: 'failed' };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function isIgnoredProofRef(repoRoot, proofRef) {
  try {
    const topLevel = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: repoRoot,
      encoding: 'utf8',
      shell: false,
      timeout: 30 * 1000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    if (topLevel.error || topLevel.status !== 0 || realpath(topLevel.stdout.trim()) !== realpath(repoRoot)) return false;
    const result = spawnSync('git', ['check-ignore', '-v', '--no-index', '--', proofRef], {
      cwd: repoRoot,
      encoding: 'utf8',
      shell: false,
      timeout: 30 * 1000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    if (result.error || result.status !== 0) return false;
    const metadata = String(result.stdout || '').split('\t', 1)[0];
    const match = /^(.*):(\d+):[^:]*$/.exec(metadata);
    if (!match) return false;
    const source = path.resolve(repoRoot, match[1]);
    return path.basename(source) === '.gitignore' && isInside(realpath(repoRoot), realpath(source));
  } catch {
    return false;
  }
}

function nearestExistingAncestor(start) {
  let current = start;
  while (true) {
    try {
      return { ok: true, real: realpath(current) };
    } catch (error) {
      if (error?.code !== 'ENOENT') return { ok: false };
      const parent = path.dirname(current);
      if (parent === current) return { ok: false };
      current = parent;
    }
  }
}

function inspectJsonStructure(text) {
  try {
    let index = 0;
    let nodes = 0;
    const skip = () => { while (/\s/.test(text[index] || '')) index += 1; };
    const string = () => {
      const start = index;
      index += 1;
      while (index < text.length) {
        if (text[index] === '\\') index += 2;
        else if (text[index] === '"') {
          index += 1;
          return JSON.parse(text.slice(start, index));
        } else index += 1;
      }
      throw new Error('unterminated-string');
    };
    const value = (depth = 0) => {
      nodes += 1;
      if (depth > MAX_JSON_DEPTH || nodes > MAX_JSON_NODES) throw { limit: true };
      skip();
      if (text[index] === '{') {
        index += 1;
        const keys = new Set();
        skip();
        while (text[index] !== '}') {
          if (text[index] !== '"') throw new Error('object-key');
          const key = string();
          if (keys.has(key)) throw { duplicate: key };
          keys.add(key);
          skip();
          if (text[index] !== ':') throw new Error('colon');
          index += 1;
          value(depth + 1);
          skip();
          if (text[index] === ',') { index += 1; skip(); continue; }
          if (text[index] !== '}') throw new Error('object-end');
        }
        index += 1;
        return;
      }
      if (text[index] === '[') {
        index += 1;
        skip();
        while (text[index] !== ']') {
          value(depth + 1);
          skip();
          if (text[index] === ',') { index += 1; skip(); continue; }
          if (text[index] !== ']') throw new Error('array-end');
        }
        index += 1;
        return;
      }
      if (text[index] === '"') { string(); return; }
      const match = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(index));
      if (!match) throw new Error('value');
      index += match[0].length;
    };
    value(0);
    skip();
    if (index !== text.length) throw new Error('trailing');
    return { ok: true };
  } catch (error) {
    if (error && Object.prototype.hasOwnProperty.call(error, 'duplicate')) {
      return { ok: false, code: 'E_ACCEPTANCE_PROOF_DUPLICATE_KEY', message: 'acceptance proof JSON 含重复键。' };
    }
    if (error?.limit) {
      return { ok: false, code: 'E_ACCEPTANCE_PROOF_JSON_LIMIT', message: 'acceptance proof JSON 超过深度或节点上限。' };
    }
    return { ok: false, code: 'E_ACCEPTANCE_PROOF_PARSE', message: 'acceptance proof JSON 无法严格解析。' };
  }
}

function failure(code, message) {
  return { ok: false, status: 'failed', code, message };
}

function realpath(value) {
  return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

module.exports = {
  MAX_PERSISTED_PROOF_BYTES,
  persistAcceptanceProof,
  readAcceptanceProof,
};
