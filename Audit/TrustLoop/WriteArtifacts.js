/**
 * @aiep trust-loop-v13-architecture#feature/writer
 * Proof JSONL + run manifest — AIEP §16 对齐。
 */

const fs = require('fs');
const path = require('path');
const { canonicalJsonV1 } = require('./CanonicalJsonV1.js');
const { sha256Hex } = require('./Hashes.js');
const { resolveTrustLoopArtifactDirOverride } = require('./TrustLoopEnv.js');
const { HOST_TRUST_LOOP_REL } = require('../HostBootstrap.js');

const ZEROS_64 = '0'.repeat(64);

function resolveArtifactDir(repoRoot, runId) {
  const raw = resolveTrustLoopArtifactDirOverride();
  if (raw) {
    const abs = path.isAbsolute(raw) ? raw : path.join(repoRoot, raw);
    if (runId) return path.join(abs, runId);
    return abs;
  }
  const base = path.join(repoRoot, HOST_TRUST_LOOP_REL);
  return runId ? path.join(base, runId) : base;
}

function computeEntryHash(rowWithoutEntryHash) {
  return sha256Hex(canonicalJsonV1(rowWithoutEntryHash));
}

/**
 * @param {object} opts
 * @param {string} opts.repoRoot
 * @param {string} opts.inputHash
 * @param {string} opts.runId logical "osfile://"+inputHash
 * @param {Array<object>} opts.proofRows — fields except entryHash; order = finalize order
 * @param {object} opts.manifest
 */
function toPosixRel(repoRoot, absPath) {
  let rel = path.relative(repoRoot, absPath);
  if (path.sep === '\\') rel = rel.split(path.sep).join('/');
  return rel;
}

function computeEntriesHash(proofRows, algorithm) {
  const algo = algorithm || 'sha256';
  const normalized = proofRows
    .map((r) => canonicalJsonV1({
      ruleId: r.ruleId,
      level: r.level,
      file: r.file || '',
      itemId: r.itemId || '',
      evidence: Array.isArray(r.evidence) ? r.evidence : [],
    }))
    .join('\n');
  return `${algo}:${sha256Hex(normalized)}`;
}

function writeTrustArtifacts(opts) {
  const runId = opts.runId || opts.inputHash;
  // §A.6: runId 逻辑值为 "osfile://"+inputHash；文件系统路径须用 osfile- 代替 ://（跨平台兼容）
  const fsSafeRunId = runId.replace(/:\/\//g, '-');
  const dir = resolveArtifactDir(opts.repoRoot, fsSafeRunId);
  fs.mkdirSync(dir, { recursive: true });
  const proofFileName = 'proof.jsonl';
  const proofAbs = path.join(dir, proofFileName);

  let prevHash = ZEROS_64;
  const lines = [];
  for (const row of opts.proofRows) {
    const base = {
      ...row,
      prevHash,
      trustLoopProfile: 'v1.3-core',
    };
    const entryHash = computeEntryHash(base);
    const full = { ...base, entryHash };
    lines.push(JSON.stringify(full));
    prevHash = entryHash;
  }

  fs.writeFileSync(proofAbs, `${lines.join('\n')}\n`, 'utf8');

  const manifestPath = path.join(dir, 'manifest.json');
  const proofChainFile = toPosixRel(opts.repoRoot, proofAbs);
  const digestAlgorithm = opts.digestAlgorithm || 'sha256';
  const manifest = {
    ...opts.manifest,
    proofChainFile,
    digestAlgorithm,
    runId,
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 0)}\n`, 'utf8');

  return { proofChainFile, manifestPath };
}

module.exports = {
  ZEROS_64,
  computeEntryHash,
  resolveArtifactDir,
  toPosixRel,
  writeTrustArtifacts,
};
