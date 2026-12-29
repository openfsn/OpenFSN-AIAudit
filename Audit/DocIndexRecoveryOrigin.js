// @aiep managed-state-index-recovery-and-anchored-update-plan#feature/state-index-explicit-recovery
const crypto = require('crypto');
const zlib = require('zlib');
const { readDocMigrationSource } = require('./DocMigrationOriginSource.js');

const SOURCE_CAPSULE_SCHEMA = 'DocSourceCapsuleV1';
const MAX_SOURCE_BYTES = 40 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;

function createDocSourceCapsule(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value || '');
  if (bytes.length > MAX_SOURCE_BYTES) return { ok: false, code: 'recovery-source-too-large' };
  return {
    ok: true,
    value: {
      schema: SOURCE_CAPSULE_SCHEMA,
      encoding: 'deflate-raw-base64',
      rawSha256: hashBytes(bytes),
      byteLength: bytes.length,
      bytesBase64: zlib.deflateRawSync(bytes, { level: 9 }).toString('base64'),
    },
  };
}

function decodeDocSourceCapsule(value) {
  if (!hasExactKeys(value, ['schema', 'encoding', 'rawSha256', 'byteLength', 'bytesBase64'])
    || value.schema !== SOURCE_CAPSULE_SCHEMA
    || value.encoding !== 'deflate-raw-base64'
    || !SHA256.test(String(value.rawSha256 || ''))
    || !Number.isSafeInteger(value.byteLength)
    || value.byteLength < 1
    || value.byteLength > MAX_SOURCE_BYTES
    || typeof value.bytesBase64 !== 'string'
    || !value.bytesBase64
    || value.bytesBase64.length > 128 * 1024) return { ok: false, code: 'recovery-source-capsule-invalid' };
  try {
    const compressed = Buffer.from(value.bytesBase64, 'base64');
    if (compressed.toString('base64') !== value.bytesBase64) return { ok: false, code: 'recovery-source-capsule-invalid' };
    const bytes = zlib.inflateRawSync(compressed, { maxOutputLength: MAX_SOURCE_BYTES });
    if (bytes.length !== value.byteLength || hashBytes(bytes) !== value.rawSha256) return { ok: false, code: 'recovery-source-capsule-hash-mismatch' };
    return { ok: true, bytes };
  } catch {
    return { ok: false, code: 'recovery-source-capsule-decode-failed' };
  }
}

function readRecoverySourceBuffers(repoRoot, sources, targetPath, targetBytes) {
  if (!Array.isArray(sources) || sources.length < 1 || sources.length > 16) return { ok: false, code: 'recovery-sources-invalid' };
  const buffers = [];
  let currentIndexCount = 0;
  for (const source of sources) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return { ok: false, code: 'recovery-source-invalid' };
    if (source.kind === 'git-blob-span') {
      if (!hasExactKeys(source, ['kind', 'commit', 'path', 'blobOid', 'rawSha256'])
        || !isGitCommit(source.commit)
        || !isSafeMarkdownPath(source.path)
        || !/^[a-f0-9]{40,64}$/.test(String(source.blobOid || ''))
        || !SHA256.test(String(source.rawSha256 || ''))) return { ok: false, code: 'recovery-git-source-invalid' };
      const loaded = readDocMigrationSource(repoRoot, source);
      if (!loaded.ok) return { ok: false, code: 'recovery-git-source-unverified', causeCode: loaded.code };
      buffers.push(loaded.bytes);
      continue;
    }
    if (source.kind === 'current-index-span') {
      if (!hasExactKeys(source, ['kind', 'path', 'rawSha256'])
        || source.path !== targetPath
        || !SHA256.test(String(source.rawSha256 || ''))
        || !Buffer.isBuffer(targetBytes)
        || source.rawSha256 !== hashBytes(targetBytes)) return { ok: false, code: 'recovery-current-source-invalid' };
      currentIndexCount += 1;
      buffers.push(targetBytes);
      continue;
    }
    return { ok: false, code: 'recovery-source-kind-invalid' };
  }
  if (currentIndexCount !== 1) return { ok: false, code: 'recovery-current-source-required' };
  return { ok: true, buffers };
}

function hashStableRecoveryMaterial(value) {
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify(sortStableRecoveryMaterial(value))).digest('hex')}`;
}

function sortStableRecoveryMaterial(value) {
  if (Array.isArray(value)) return value.map(sortStableRecoveryMaterial);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortStableRecoveryMaterial(value[key])]));
}

function verifyDocIndexRecoveryRootProof(payload, repoRoot) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || payload.operation !== 'doc.index.recovery.apply'
    || payload.phase !== 'apply'
    || payload.file !== ''
    || payload.gitProvenance !== false
    || payload.recoverySchema !== 'DocIndexRecoveryProofV1'
    || !isSafeMarkdownPath(payload.indexFile)
    || !['LogV1', 'ProgressV1', 'TaskListV1'].includes(payload.template)
    || !SHA256.test(String(payload.manifestRawSha256 || ''))
    || !Array.isArray(payload.targets)
    || payload.targets.length < 2
    || !Array.isArray(payload.sources)
    || !Array.isArray(payload.recordMap)) return { ok: false, code: 'recovery-root-proof-invalid' };
  const expectedInputHash = hashStableRecoveryMaterial({
    schema: 'DocIndexRecoveryProofV1',
    file: payload.indexFile,
    template: payload.template,
    previewHash: payload.previewHash,
    manifestRawSha256: payload.manifestRawSha256,
  });
  if (payload.inputHash !== expectedInputHash) return { ok: false, code: 'recovery-root-input-hash-mismatch' };
  const capsule = decodeDocSourceCapsule(payload.sourceCapsule);
  if (!capsule.ok) return capsule;
  if (payload.targets?.[0]?.beforeHash !== `sha256:${payload.sourceCapsule.rawSha256}`) {
    return { ok: false, code: 'recovery-root-before-hash-capsule-mismatch' };
  }
  if (!Array.isArray(payload.targets) || payload.targets.some((target, index) => !validProofTarget(target, index, payload.indexFile))) {
    return { ok: false, code: 'recovery-root-targets-invalid' };
  }
  const sources = readRecoverySourceBuffers(repoRoot, payload.sources, payload.indexFile, capsule.bytes);
  if (!sources.ok) return sources;
  const { validateRecoveryRecordMap } = require('./DocIndexRecoveryManifest.js');
  const mapping = validateRecoveryRecordMap({
    targetBytes: capsule.bytes,
    templateId: payload.template,
    sources: payload.sources,
    sourceBuffers: sources.buffers,
    recordMap: payload.recordMap,
    targetPath: payload.indexFile,
  });
  if (!mapping.ok) return { ok: false, code: 'recovery-root-mapping-invalid', causeCode: mapping.code };
  const expectedTargets = [...new Set(payload.recordMap.map((entry) => entry.destination.shardPath))];
  const actualTargets = payload.targets.slice(1).map((target) => target.file);
  if (expectedTargets.length !== actualTargets.length || expectedTargets.some((file, index) => file !== actualTargets[index])) {
    return { ok: false, code: 'recovery-root-target-order-invalid' };
  }
  return { ok: true, capsuleBytes: capsule.bytes, sourceBuffers: sources.buffers, mapping };
}

function validProofTarget(target, index, indexFile) {
  if (!target || typeof target !== 'object' || Array.isArray(target)
    || !hasExactKeys(target, ['file', 'operation', 'beforeHash', 'afterHash', 'proofFile', 'memberOpId', 'created'])) return false;
  if (!isSafeMarkdownPath(target.file)
    || !['doc.update.apply', 'doc.create.apply'].includes(target.operation)
    || !/^sha256:[a-f0-9]{64}$/.test(String(target.afterHash || ''))
    || !isFixedProofPath(target.proofFile)
    || !/^docop_[A-Za-z0-9_-]{8,128}$/.test(String(target.memberOpId || ''))
    || typeof target.created !== 'boolean') return false;
  if (index === 0) return target.file === indexFile
    && target.operation === 'doc.update.apply'
    && /^sha256:[a-f0-9]{64}$/.test(String(target.beforeHash || ''))
    && target.created === false;
  return target.operation === 'doc.create.apply'
    && target.beforeHash === null
    && target.created === true;
}

function isGitCommit(value) {
  return typeof value === 'string' && /^[a-f0-9]{40,64}$/.test(value);
}

function isSafeMarkdownPath(value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || value.includes('\0') || value.includes('\\')) return false;
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value) || !/\.md$/i.test(value)) return false;
  const parts = value.split('/');
  return parts.every((part) => part && part !== '.' && part !== '..');
}

function isFixedProofPath(value) {
  return typeof value === 'string'
    && /^\.openfsn\/aiaudit\/doc-ops\/docop_[A-Za-z0-9_-]{8,128}\.json$/.test(value);
}

function hashBytes(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function hasExactKeys(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

module.exports = {
  MAX_SOURCE_BYTES,
  createDocSourceCapsule,
  decodeDocSourceCapsule,
  hashStableRecoveryMaterial,
  readRecoverySourceBuffers,
  verifyDocIndexRecoveryRootProof,
};
