// @aiep doc-command-safety-efficiency-remediation-plan#feature/managed-doc-boundaries
const fs = require('fs');
const path = require('path');

function resolveSafeDocWriteTarget({ root, file, create = false }) {
  const normalized = normalizeStrictDocPath(file);
  if (!normalized.ok) return normalized;
  try {
    const repoRoot = realpath(path.resolve(root));
    if (!fs.statSync(repoRoot).isDirectory()) throw new Error('root');
    const segments = normalized.path.split('/');
    const parentSegments = segments.slice(0, -1);
    let current = repoRoot;
    for (const segment of parentSegments) {
      const candidate = path.join(current, segment);
      if (!fs.existsSync(candidate)) {
        if (!create) return { ok: false, code: 'doc-parent-missing', path: normalized.path };
        fs.mkdirSync(candidate);
      }
      const stat = fs.lstatSync(candidate);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return { ok: false, code: 'doc-parent-unsafe', path: normalized.path };
      const actual = realpath(candidate);
      if (!isInside(repoRoot, actual)) return { ok: false, code: 'doc-parent-unsafe', path: normalized.path };
      current = actual;
    }
    const absolute = path.join(current, segments.at(-1));
    if (fs.existsSync(absolute)) {
      const stat = fs.lstatSync(absolute);
      if (create) return { ok: false, code: 'doc-target-exists', path: normalized.path };
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return { ok: false, code: 'doc-target-unsafe', path: normalized.path };
      if (!isInside(repoRoot, realpath(absolute))) return { ok: false, code: 'doc-target-unsafe', path: normalized.path };
    } else if (!create) {
      return { ok: false, code: 'doc-target-missing', path: normalized.path };
    }
    return { ok: true, path: normalized.path, absolute, repoRoot, create };
  } catch {
    return { ok: false, code: 'doc-parent-unsafe', path: normalized.path };
  }
}

function resolveDocArchiveTarget({ root, sourceFile, reason }) {
  if (!String(reason || '').trim()) return { ok: false, code: 'archive-reason-required' };
  const source = normalizeStrictDocPath(sourceFile);
  if (!source.ok) return source;
  const day = new Date().toISOString().slice(0, 10);
  const archivePath = path.posix.join('.openfsn/aiaudit/doc-archive', day, source.path);
  const target = resolveSafeDocWriteTarget({ root, file: archivePath, create: true });
  return target.ok ? { ...target, path: archivePath, reason: String(reason).trim() } : target;
}

function normalizeStrictDocPath(value) {
  const raw = String(value || '');
  if (!raw || raw !== raw.trim() || raw.includes('\0')) return { ok: false, code: 'doc-path-invalid' };
  const normalized = raw.replace(/\\/g, '/');
  if (normalized !== raw || /^[A-Za-z]:\//.test(raw) || raw.startsWith('/') || path.isAbsolute(raw)) return { ok: false, code: 'doc-path-invalid' };
  const parts = raw.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return { ok: false, code: 'doc-path-invalid' };
  if (!/\.md$/i.test(raw)) return { ok: false, code: 'doc-path-not-markdown' };
  return { ok: true, path: raw };
}

function realpath(value) {
  return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

module.exports = {
  resolveDocArchiveTarget,
  resolveSafeDocWriteTarget,
};
