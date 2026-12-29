// @aiep managed-state-recovery-and-optional-create-plan#feature/doc-history-adoption-proof
const fs = require('fs');
const path = require('path');
const { sameDocFileIdentity } = require('./DocFileIdentity.js');
const { git } = require('./GitUtils.js');
const { resolveSafeDocWriteTarget } = require('./DocManagedBoundary.js');
const { parseStrictJson, validateDocMigrationManifest } = require('./DocMigrationOrigin.js');
const { hashRawDocumentContent } = require('./DocOperationProof.js');

function readDocMigrationManifest(root, inputPath) {
  const resolved = resolveRepoInputPath(root, inputPath);
  if (!resolved.ok) return resolved;
  const loaded = readStableFile(resolved.absolute, resolved.root, resolved.relativePath);
  if (!loaded.ok) return loaded;
  const decoded = decodeUtf8(loaded.bytes);
  if (!decoded.ok) return decoded;
  const parsed = parseStrictJson(decoded.text);
  if (!parsed.ok) return { ok: false, code: 'manifest-json-invalid', detail: parsed.code };
  const checked = validateDocMigrationManifest(parsed.value);
  if (!checked.ok) return checked;
  return {
    ok: true,
    path: resolved.relativePath,
    bytes: loaded.bytes,
    manifest: checked.value,
  };
}

function readDocMigrationSource(root, source) {
  try {
    const repoRoot = realpath(path.resolve(root));
    const top = String(git(repoRoot, ['--no-replace-objects', 'rev-parse', '--show-toplevel'])).trim();
    if (realpath(top) !== repoRoot) return { ok: false, code: 'source-repository-mismatch' };
    const commit = String(git(repoRoot, ['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', `${source.commit}^{commit}`])).trim();
    if (commit !== source.commit) return { ok: false, code: 'source-commit-not-exact' };
    git(repoRoot, ['--no-replace-objects', 'merge-base', '--is-ancestor', commit, 'HEAD']);
    const blobOid = String(git(repoRoot, ['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', `${commit}:${source.path}`])).trim();
    if (blobOid !== source.blobOid) return { ok: false, code: 'source-blob-oid-mismatch' };
    const objectType = String(git(repoRoot, ['--no-replace-objects', 'cat-file', '-t', blobOid])).trim();
    if (objectType !== 'blob') return { ok: false, code: 'source-object-not-blob' };
    const bytes = git(repoRoot, ['--no-replace-objects', 'cat-file', 'blob', blobOid], { encoding: 'buffer' });
    if (!Buffer.isBuffer(bytes)) return { ok: false, code: 'source-blob-not-raw-buffer' };
    const rawSha256 = hashRawDocumentContent(bytes).slice('sha256:'.length);
    if (rawSha256 !== source.rawSha256) return { ok: false, code: 'source-raw-hash-mismatch' };
    return { ok: true, repoRoot, commit, path: source.path, blobOid, rawSha256, bytes };
  } catch (error) {
    return { ok: false, code: error?.status === 1 ? 'source-not-ancestor' : 'source-git-read-failed', detail: String(error?.message || error) };
  }
}

function readStableDocTarget(root, file) {
  const safe = resolveSafeDocWriteTarget({ root, file, create: false });
  if (!safe.ok) return { ok: false, code: 'target-path-unsafe', causeCode: safe.code };
  return readStableFile(safe.absolute, safe.repoRoot, safe.path);
}

function resolveRepoInputPath(root, inputPath) {
  const repoRoot = realpath(path.resolve(root));
  const raw = String(inputPath || '');
  if (!raw || raw !== raw.trim() || raw.includes('\0')) return { ok: false, code: 'manifest-path-invalid' };
  const normalizedInput = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(repoRoot, raw.replace(/[\\/]/g, path.sep));
  const relative = path.relative(repoRoot, normalizedInput);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`) || !relative.toLowerCase().endsWith('.json')) {
    return { ok: false, code: 'manifest-path-invalid' };
  }
  const parts = relative.split(path.sep);
  if (parts.some((part) => !part || part === '.' || part === '..')) return { ok: false, code: 'manifest-path-invalid' };
  let current = repoRoot;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); } catch { return { ok: false, code: 'manifest-path-missing' }; }
    if (!stat.isDirectory() || stat.isSymbolicLink() || !isInside(repoRoot, realpath(current))) return { ok: false, code: 'manifest-path-unsafe' };
  }
  const absolute = path.join(current, parts.at(-1));
  return { ok: true, root: repoRoot, absolute, relativePath: parts.join('/') };
}

function readStableFile(file, repoRoot, relativePath) {
  let fd;
  try {
    const pre = fs.lstatSync(file, { bigint: true });
    if (!pre.isFile() || pre.isSymbolicLink() || pre.nlink !== 1n || !isInside(repoRoot, realpath(file))) return { ok: false, code: 'input-file-unsafe' };
    fd = fs.openSync(file, fs.constants.O_RDONLY | Number(fs.constants.O_NOFOLLOW || 0));
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > BigInt(Number.MAX_SAFE_INTEGER)) return { ok: false, code: 'input-file-unsafe' };
    const size = Number(before.size);
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const count = fs.readSync(fd, bytes, offset, size - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    const post = fs.lstatSync(file, { bigint: true });
    if (offset !== size || !post.isFile() || post.isSymbolicLink()
      || !sameDocFileIdentity(pre, post) || !sameDocFileIdentity(before, after)
      || !sameDocFileIdentity(after, post, { crossStatApis: true })
      || !isInside(repoRoot, realpath(file))) return { ok: false, code: 'input-file-read-race' };
    return { ok: true, path: relativePath, absolute: file, bytes, identity: identityOf(post) };
  } catch (error) {
    return { ok: false, code: error?.code === 'ENOENT' ? 'input-file-missing' : 'input-file-unsafe' };
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

function decodeUtf8(bytes) {
  if (!Buffer.isBuffer(bytes) || (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)) return { ok: false, code: 'manifest-utf8-invalid' };
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) return { ok: false, code: 'manifest-utf8-roundtrip-invalid' };
  return { ok: true, text };
}

function identityOf(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size), nlink: String(stat.nlink) };
}

function realpath(value) {
  return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

module.exports = {
  readDocMigrationManifest,
  readDocMigrationSource,
  readStableDocTarget,
};
