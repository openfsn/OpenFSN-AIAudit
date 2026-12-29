// @aiep closeout-receipt-validation-cost-plan#feature/validation-cost
const crypto = require('crypto');
const path = require('path');
const { reviewedMetadataInput } = require('../MetadataInputCompatibility.js');

function normalizeMetadataPolicy(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => !['leadingComments', 'anchorCarrierPaths'].includes(key))
    || (value.leadingComments !== undefined && typeof value.leadingComments !== 'boolean')
    || (value.anchorCarrierPaths !== undefined && !Array.isArray(value.anchorCarrierPaths))) return null;
  const paths = value.anchorCarrierPaths || [];
  if (paths.length > 4096 || new Set(paths).size !== paths.length || paths.some((file) => typeof file !== 'string'
    || !file || file.includes('\\') || file.includes(':') || file.includes('\0') || path.posix.isAbsolute(file)
    || /^[a-z]:/i.test(file) || file.split('/').some((part) => !part || part === '.' || part === '..'))) return null;
  return { leadingComments: value.leadingComments === true, anchorCarrierPaths: [...paths].sort() };
}

function collectMetadataProjection(options, state) {
  const policy = normalizeMetadataPolicy(options.command?.metadataIndependent);
  const entries = [];
  const paths = new Set();
  if (!policy) return { entries, paths };
  const { original, observed, oldTree, excluded, peers, readOriginal } = state;
  for (const [file, actual] of observed) {
    if (excluded.has(file) || peers.has(file) || !actual.exists || !/\.[cm]?js$/.test(file)) continue;
    let baseline = original.get(file);
    if (baseline?.sha256 === actual.sha256 && baseline.exists === actual.exists && baseline.mode === actual.mode) continue;
    if (!baseline && oldTree.has(file)) {
      const head = oldTree.get(file);
      if (!['100644', '100755'].includes(head.mode)
        || Boolean(Number.parseInt(head.mode, 8) & 0o111) !== Boolean(Number.parseInt(actual.mode, 8) & 0o111)) continue;
      const bytes = readOriginal(head.oid);
      baseline = { path: file, exists: true, sha256: rawHash(bytes), bytes: bytes.length, mode: actual.mode, modeFromHead: true };
    }
    const isNew = !baseline && !oldTree.has(file)
      && !options.proof.freshness.git.entries.some((entry) => entry.path === file)
      && !options.proof.freshness.scopeFiles.entries.some((entry) => entry.path === file);
    if (isNew && (Number.parseInt(actual.mode, 8) & 0o111)) continue;
    if ((!baseline && !isNew) || (baseline && (!baseline.exists || baseline.mode !== actual.mode))) continue;
    const realPath = path.join(options.repoRoot, ...file.split('/'));
    const result = reviewedMetadataInput(file, baseline ? { sha256: baseline.sha256.slice(7), realPath } : null,
      { sha256: actual.sha256.slice(7), realPath }, { repoRoot: options.repoRoot,
        allowLeadingComments: policy.leadingComments, allowAnchorCarrier: isNew,
        anchorCarrierPaths: policy.anchorCarrierPaths });
    if (!result) continue;
    if (!original.has(file)) original.set(file, baseline || {
      path: file, exists: false, sha256: rawHash(Buffer.alloc(0)), bytes: 0, mode: actual.mode,
    });
    paths.add(file);
    entries.push({ path: file, ...result });
  }
  entries.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  return { entries, paths };
}

function metadataProjectionRecord(projected, observed) {
  if (!projected.entries.length) return null;
  const current = projected.entries.map(({ path: file }) => {
    const { path: entryPath, exists, sha256, bytes, mode } = observed.get(file);
    return { path: entryPath, exists, sha256, bytes, mode };
  });
  return { schemaVersion: 1, entries: projected.entries,
    currentRawStateHash: rawHash(Buffer.from(JSON.stringify(current), 'utf8')) };
}

function validateMetadataProjection(record) {
  return record && Object.keys(record).sort().join(',') === 'currentRawStateHash,entries,schemaVersion'
    && record.schemaVersion === 1 && /^sha256:[a-f0-9]{64}$/.test(record.currentRawStateHash || '')
    && Array.isArray(record.entries) && record.entries.length > 0 && record.entries.length <= 4096
    && new Set(record.entries.map((entry) => entry?.path)).size === record.entries.length
    && normalizeMetadataPolicy({ anchorCarrierPaths: record.entries.map((entry) => entry?.path) }) !== null
    && record.entries.every((entry) => entry && typeof entry.path === 'string'
      && Object.keys(entry).sort().join(',') === 'afterRawHash,beforeRawHash,path,policy,reason,removedPrefixLines'
      && ['verified-leading-line-comments-v1', 'verified-comment-anchor-carrier-v1'].includes(entry.policy)
      && typeof entry.reason === 'string' && /^sha256:[a-f0-9]{64}$/.test(entry.afterRawHash || '')
      && (entry.policy === 'verified-comment-anchor-carrier-v1' ? entry.beforeRawHash === null
        : /^sha256:[a-f0-9]{64}$/.test(entry.beforeRawHash || ''))
      && entry.beforeRawHash !== entry.afterRawHash
      && Number.isSafeInteger(entry.removedPrefixLines) && entry.removedPrefixLines > 0 && entry.removedPrefixLines <= 64);
}

function rawHash(bytes) { return `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`; }

module.exports = { normalizeMetadataPolicy, collectMetadataProjection, metadataProjectionRecord, validateMetadataProjection };
