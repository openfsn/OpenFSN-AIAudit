// @aiep acceptance-proof-capacity-plan#feature/proof-capacity
const crypto = require('crypto');

const MAX_PERSISTED_PROOF_BYTES = 2 * 1024 * 1024;
const MAX_JSON_DEPTH = 64;
// proof 字节容量扩展不放宽原 JSON 节点预算。
const MAX_JSON_NODES = 1024 * 1024;
const MAX_REACCEPTANCE_BATCH_BYTES = 128 * 1024;
const PROOF_VERSION = 'AcceptanceProofV1';
const COMMAND_SOURCE = 'documentGate.commandProfile.commands';
const MAX_GIT_OBJECT_ID_LENGTH = 64;
const MAX_FINISHED_AT = new Date(8.64e15);
const MAX_INTEGER = Number.MAX_SAFE_INTEGER;
const MAX_HASH = `sha256:${'f'.repeat(64)}`;
const MAX_TIMESTAMP_NS = '-9223372036854775808000000000';
const MAX_FILE_MODE = '777777777777777777';

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function serializeAcceptanceProof(proof) {
  const storedProof = { ...proof };
  delete storedProof.proofRef;
  delete storedProof.persistStatus;
  delete storedProof.directorySync;
  return Buffer.from(stableStringify(storedProof), 'utf8');
}

function buildAcceptanceProofEnvelope(proof, finishedAt = new Date()) {
  const command = proof.command;
  const scopeText = command?.scope || proof.scope || '';
  const output = proof.output;
  const startedAt = proof.startedAt;
  return {
    proofVersion: PROOF_VERSION,
    ok: proof.ok,
    status: proof.status,
    commandId: command?.commandId || proof.commandId || '',
    commandSpecHash: command?.commandSpecHash || '',
    cwd: command?.cwdRelative || '',
    scope: {
      semanticId: String(scopeText),
      hash: hashUtf8(String(scopeText)),
    },
    command: {
      source: COMMAND_SOURCE,
      shell: false,
      autoRun: false,
    },
    exitCode: proof.exitCode,
    signal: proof.signal || null,
    stdout: output.stdout,
    stderr: output.stderr,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
    error: proof.error,
  };
}

function estimateAcceptanceProofCapacity(options = {}) {
  try {
    const { command, preSnapshot, startedAt } = options;
    if (!isRecord(command) || !Array.isArray(command.artifacts)
      || !(startedAt instanceof Date) || !Number.isFinite(startedAt.getTime())
      || !isRecord(preSnapshot) || !isRecord(preSnapshot.git)
      || !isRecord(preSnapshot.scopeFiles) || !isRecord(preSnapshot.artifacts)
      || !Array.isArray(preSnapshot.git.entries) || !Array.isArray(preSnapshot.scopeFiles.entries)
      || !Array.isArray(preSnapshot.artifacts.entries)
      || !isHash(preSnapshot.invariantHash) || !isHash(preSnapshot.engineBuildId)
      || !isHash(preSnapshot.git.treeHash) || !isHash(preSnapshot.git.changedSetHash)
      || !isHash(preSnapshot.git.artifactExclusionsHash) || !isHash(preSnapshot.scopeFiles.hash)) {
      return capacityFailure('无法从验收命令和 pre snapshot 构造容量上界。');
    }
    const paths = preSnapshot.artifacts.entries.map((entry) => entry?.path);
    const configuredPaths = new Set(command.artifacts);
    if (command.artifacts.some((value) => typeof value !== 'string')
      || configuredPaths.size !== command.artifacts.length
      || paths.length !== configuredPaths.size
      || paths.some((value) => typeof value !== 'string' || !configuredPaths.delete(value))
      || configuredPaths.size !== 0) {
      return capacityFailure('验收 artifact 路径与 pre snapshot 不一致。');
    }

    const artifacts = {
      hash: MAX_HASH,
      count: MAX_INTEGER,
      entries: paths.map((path) => ({
        path,
        exists: true,
        sha256: MAX_HASH,
        bytes: MAX_INTEGER,
        mode: MAX_FILE_MODE,
        mtimeNs: MAX_TIMESTAMP_NS,
      })),
    };
    const freshness = {
      schemaVersion: 1,
      preStateHash: MAX_HASH,
      postStateHash: MAX_HASH,
      git: {
        ...preSnapshot.git,
        head: 'f'.repeat(MAX_GIT_OBJECT_ID_LENGTH),
        changedFileCount: MAX_INTEGER,
      },
      scopeFiles: {
        ...preSnapshot.scopeFiles,
        count: MAX_INTEGER,
      },
      artifacts,
      engineBuildId: MAX_HASH,
    };
    const proof = {
      ...buildAcceptanceProofEnvelope({
        startedAt,
        command,
        ok: true,
        status: 'passed',
        exitCode: 0,
        signal: null,
        output: {
          stdout: { hash: MAX_HASH, bytes: MAX_INTEGER },
          stderr: { hash: MAX_HASH, bytes: MAX_INTEGER },
        },
        error: null,
      }, MAX_FINISHED_AT),
      freshness,
      proofHash: MAX_HASH,
    };
    const includeReacceptanceBatch = options.includeReacceptanceBatch === true;
    const baseBytes = serializeAcceptanceProof(proof).length;
    const batchBytes = includeReacceptanceBatch
      ? serializeAcceptanceProof({ ...proof, reacceptanceBatch: null }).length - 4 + MAX_REACCEPTANCE_BATCH_BYTES
      : baseBytes;
    const serializedBytes = includeReacceptanceBatch ? batchBytes : baseBytes;
    if (!Number.isSafeInteger(serializedBytes)) return capacityFailure('验收 proof 容量无法安全计量。');
    if (serializedBytes > MAX_PERSISTED_PROOF_BYTES) {
      return {
        ok: false,
        code: 'E_ACCEPTANCE_PROOF_TOO_LARGE',
        message: '通过态 acceptance proof 的保守容量上界超过持久化大小上限，已在运行命令前拒绝。',
        serializedBytes,
        maxBytes: MAX_PERSISTED_PROOF_BYTES,
      };
    }
    return { ok: true, serializedBytes, maxBytes: MAX_PERSISTED_PROOF_BYTES };
  } catch {
    return capacityFailure('验收 proof 容量预检无法安全完成。');
  }
}

function capacityFailure(message) {
  return { ok: false, code: 'E_ACCEPTANCE_PROOF_CAPACITY_UNAVAILABLE', message };
}

function hashUtf8(value) {
  return `sha256:${crypto.createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

function isHash(value) {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

module.exports = {
  COMMAND_SOURCE,
  MAX_JSON_DEPTH,
  MAX_JSON_NODES,
  MAX_PERSISTED_PROOF_BYTES,
  MAX_REACCEPTANCE_BATCH_BYTES,
  PROOF_VERSION,
  buildAcceptanceProofEnvelope,
  estimateAcceptanceProofCapacity,
  serializeAcceptanceProof,
  stableStringify,
};
