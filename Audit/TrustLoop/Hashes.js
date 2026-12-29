/**
 * @aiep trust-loop-v13-architecture#feature/f1
 * sha256Hex, inputHash, configHash, executionHash, outputHash (appendix A).
 */

const crypto = require('crypto');
const { canonicalJsonV1 } = require('./CanonicalJsonV1.js');

function sha256Hex(utf8String) {
  return crypto.createHash('sha256').update(utf8String, 'utf8').digest('hex');
}

/** A.2 inputSchemaHash v1.3-core (precomputed). */
const INPUT_SCHEMA_HASH_V1_CORE = sha256Hex('OFSL_TRUST_LOOP_INPUT_SCHEMA_V1_CORE');

function computeConfigHashFromSnapshot(snapshotObj) {
  return sha256Hex(canonicalJsonV1(snapshotObj));
}

function computeInputHash(changedFilesSorted, configFingerprintCanonicalStr) {
  const gitPart = canonicalJsonV1(changedFilesSorted);
  const preimage = `OFSL-TRUSTLOOP-INPUT-v1\n${gitPart}\n---\n${configFingerprintCanonicalStr}\n`;
  return sha256Hex(preimage);
}

function computeExecutionHash(ruleId, version, configHash, implementationRef) {
  const preimage = `OFSL-TRUSTLOOP-EXEC-v1\n${ruleId}\n${version}\n${configHash}\n${implementationRef}\n`;
  return sha256Hex(preimage);
}

function computeOutputHash(outputPayload) {
  const inner = canonicalJsonV1(outputPayload);
  const preimage = `OFSL-TRUSTLOOP-OUTPUT-v1\n${inner}`;
  return sha256Hex(preimage);
}

/**
 * Level-2 lock: 本轮实际执行的契约集（ruleId + 解析后 priority）与 configHash 绑定。
 * @param {Array<{ ruleId: string, priority: number }>} orderedContracts — finalize 后执行顺序
 * @param {string} configHash — 与 manifest.configHash 相同（A.2）
 */
function computeRuleSetHash(orderedContracts, configHash) {
  const body = canonicalJsonV1({
    trustLoopProfile: 'v1.3-core',
    ruleSetLock: 'v1.3-core-rs1',
    orderedContracts,
    configHash,
  });
  return sha256Hex(`OFSL-TRUSTLOOP-RULESET-v1\n${body}`);
}

/**
 * 将 DCF 输入与每条规则的 executionHash 锚到同一摘要，供事后 verify 重算比对（防篡改）。
 * `entries` 须与 Proof 行顺序一致且每项含 **executionHash**（与 A.4 一致）。
 * @param {object} p
 * @param {string} p.ruleSetHash
 * @param {string} p.configHash
 * @param {string} p.runOutcome
 * @param {string} p.aggregateStatus
 * @param {string} p.primaryRuleId
 * @param {string} p.primaryRuleStatus
 * @param {Array<{ ruleId: string, status: string, decisionRole: string, priority: number, skipReason?: string|null, executionHash: string }>} p.entries
 * @param {string[]} p.expectedRuleIds
 */
function computeDcfAnchorHash(p) {
  const entryAnchors = p.entries.map((e) => ({
    decisionRole: e.decisionRole,
    executionHash: e.executionHash,
    priority: e.priority,
    ruleId: e.ruleId,
    skipReason: e.skipReason === undefined ? null : e.skipReason,
    status: e.status,
  }));
  const body = canonicalJsonV1({
    aggregateStatus: p.aggregateStatus,
    configHash: p.configHash,
    dcfAnchorLock: 'v1.3-core-da1',
    entries: entryAnchors,
    expectedRuleIds: p.expectedRuleIds,
    primaryRuleId: p.primaryRuleId,
    primaryRuleStatus: p.primaryRuleStatus,
    ruleSetHash: p.ruleSetHash,
    runOutcome: p.runOutcome,
    trustLoopProfile: 'v1.3-core',
  });
  return sha256Hex(`OFSL-TRUSTLOOP-DCF-ANCHOR-v1\n${body}`);
}

function sortChangedFilesForInput(changedFiles) {
  return [...changedFiles]
    .map((f) => ({ path: f.path, status: f.status }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

module.exports = {
  INPUT_SCHEMA_HASH_V1_CORE,
  computeConfigHashFromSnapshot,
  computeDcfAnchorHash,
  computeExecutionHash,
  computeInputHash,
  computeOutputHash,
  computeRuleSetHash,
  sha256Hex,
  sortChangedFilesForInput,
};
