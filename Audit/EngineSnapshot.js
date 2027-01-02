// @aiep cli-engine-snapshot-stability-plan#feature/engine-snapshot
// @aiep cli-engine-snapshot-stability-plan#feature/session-engine-binding
// @aiep cli-engine-snapshot-stability-plan#feature/doctor-integrity
// @aiep cli-engine-snapshot-stability-plan#feature/cli-path-diagnostic
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { canonicalizeTextBytes } = require('./Template/CanonicalHash.js');
const { getCachedEngineSnapshot, setCachedEngineSnapshot } = require('./EngineSnapshotCache.js');

const ENGINE_VERSION_CHANGED = 'E_ENGINE_VERSION_CHANGED';

function buildEngineSnapshot(engineRoot, opts = {}) {
  const cached = getCachedEngineSnapshot(engineRoot, opts);
  if (cached) return cached;

  const root = path.resolve(engineRoot || '');
  const packagePath = path.join(root, 'package.json');
  const allowlistPath = path.join(root, 'Audit', 'Template', 'TemplateAllowlist.json');
  const packageJson = readJson(packagePath);
  const allowlist = readJson(allowlistPath);
  const manifest = allowlist && typeof allowlist === 'object' ? allowlist._integrity : null;
  const issues = [];
  const integrityFiles = {};
  // 记录本次构建依赖的全部实体路径，供缓存做实时 stat 指纹校验。
  const watchedPaths = [packagePath, allowlistPath];

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    issues.push({
      id: 'engine-integrity-manifest-present',
      message: `engine allowlist 缺少 _integrity：${allowlistPath}`,
    });
  } else {
    for (const [relPath, expectedHash] of Object.entries(manifest).sort(([a], [b]) => a.localeCompare(b))) {
      const absPath = path.join(root, relPath);
      watchedPaths.push(absPath);
      if (!fs.existsSync(absPath)) {
        issues.push({
          id: 'engine-integrity-file-present',
          file: relPath,
          message: `engine integrity 文件缺失：${relPath}`,
        });
        continue;
      }
      const actualHash = sha256CanonicalFile(absPath);
      integrityFiles[relPath] = actualHash;
      if (actualHash !== expectedHash) {
        issues.push({
          id: 'engine-integrity-file-hash',
          file: relPath,
          expectedHash,
          actualHash,
          message: `engine integrity hash mismatch：${relPath}`,
        });
      }
    }
  }

  const constantsHash = typeof allowlist?._constants === 'string' ? allowlist._constants : '';
  const allowlistHash = fs.existsSync(allowlistPath) ? sha256CanonicalFile(allowlistPath) : '';
  const integrityManifestHash = sha256Stable({
    constantsHash,
    manifest: manifest && typeof manifest === 'object' && !Array.isArray(manifest) ? manifest : {},
  });
  const engineVersion = String(packageJson?.version || '');
  const engineMode = process.pkg ? 'pkg' : 'source';
  const material = {
    engineVersion,
    engineMode,
    engineRoot: root,
    entryFile: opts.entryFile ? path.resolve(opts.entryFile) : '',
    executable: process.execPath || '',
    allowlistHash,
    integrityManifestHash,
    integrityFiles,
  };

  const snapshot = {
    engineVersion,
    engineMode,
    engineRoot: root,
    engineEntry: material.entryFile,
    engineExecutable: material.executable,
    allowlistHash,
    integrityManifestHash,
    constantsHash,
    engineBuildId: sha256Stable(material),
    ok: issues.length === 0,
    issues,
  };
  if (snapshot.ok) {
    setCachedEngineSnapshot(engineRoot, opts, snapshot, watchedPaths);
  }
  return snapshot;
}

function buildEngineSnapshotChecks(snapshot) {
  const issues = Array.isArray(snapshot?.issues) ? snapshot.issues : [];
  const hasManifestIssue = issues.some((issue) => issue.id === 'engine-integrity-manifest-present');
  const hasIntegrityIssue = issues.some((issue) => String(issue.id || '').startsWith('engine-integrity-file'));
  return [
    { id: 'engine-root-present', ok: Boolean(snapshot?.engineRoot && fs.existsSync(snapshot.engineRoot)), level: 'L1' },
    { id: 'engine-package-version-present', ok: Boolean(snapshot?.engineVersion), level: 'L1' },
    { id: 'engine-integrity-manifest-present', ok: !hasManifestIssue && Boolean(snapshot?.integrityManifestHash), level: 'L1' },
    { id: 'engine-integrity-manifest-valid', ok: !hasManifestIssue && !hasIntegrityIssue && snapshot?.ok === true, level: 'L1' },
  ];
}

function validateEngineSnapshot(current, expected) {
  if (!expected || typeof expected !== 'object') {
    return { ok: false, code: ENGINE_VERSION_CHANGED, message: 'session 缺少 engineSnapshot，请重新开始 doc-op 会话。' };
  }
  if (!current || current.ok !== true) {
    return {
      ok: false,
      code: ENGINE_VERSION_CHANGED,
      message: '当前 engine snapshot 完整性校验失败，请修复 CLI 后重新开始 doc-op 会话。',
      engineSnapshot: current || null,
    };
  }
  const fields = ['engineBuildId', 'allowlistHash', 'integrityManifestHash', 'engineVersion'];
  for (const field of fields) {
    if (String(current[field] || '') !== String(expected[field] || '')) {
      return {
        ok: false,
        code: ENGINE_VERSION_CHANGED,
        message: 'CLI engine build 已变化，拒绝继续旧 doc-op 会话；请重新执行 start。',
        changedField: field,
        engineSnapshot: summarizeEngineSnapshot(current),
        sessionEngineSnapshot: summarizeEngineSnapshot(expected),
      };
    }
  }
  return { ok: true };
}

function summarizeEngineSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  return {
    engineVersion: snapshot.engineVersion || '',
    engineMode: snapshot.engineMode || '',
    engineRoot: snapshot.engineRoot || '',
    engineBuildId: snapshot.engineBuildId || '',
    allowlistHash: snapshot.allowlistHash || '',
    integrityManifestHash: snapshot.integrityManifestHash || '',
  };
}

function readJson(absPath) {
  try {
    return JSON.parse(fs.readFileSync(absPath, 'utf8'));
  } catch {
    return null;
  }
}

function sha256CanonicalFile(absPath) {
  const normalized = canonicalizeTextBytes(fs.readFileSync(absPath));
  return `sha256:${crypto.createHash('sha256').update(normalized).digest('hex')}`;
}

function sha256Stable(value) {
  return `sha256:${crypto.createHash('sha256').update(stableStringify(value), 'utf8').digest('hex')}`;
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

module.exports = {
  ENGINE_VERSION_CHANGED,
  buildEngineSnapshot,
  buildEngineSnapshotChecks,
  summarizeEngineSnapshot,
  validateEngineSnapshot,
};
