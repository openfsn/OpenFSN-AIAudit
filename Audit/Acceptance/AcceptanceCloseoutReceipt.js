// @aiep verifiable-completion-and-test-effectiveness-plan#feature/fail-closed-closeout
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { readAcceptanceProof } = require('./AcceptanceProofStore.js');
const {
  listAcceptanceCommandTargetFiles,
  resolveAcceptanceCommand,
} = require('./AcceptanceProofRunner.js');
const { captureAcceptanceDeltaSnapshot, computeContentSnapshotHash } = require('./AcceptanceProofFreshness.js');
const { hashRawDocumentContent } = require('../DocOperationProof.js');
const { decodeAcceptanceEvidence } = require('./AcceptanceEvidenceDecodeScope.js');
const { listChangedCloseoutDimensions, createCloseoutFreshnessFailure } = require('./CloseoutFreshnessDiagnostics.js');
const { validateMetadataProjection } = require('./AcceptanceMetadataCompatibility.js');

const RECEIPT_VERSION = 'CloseoutReceiptV1';
const RECEIPT_DIRECTORY = '.openfsn/aiaudit/TrustLoop/AcceptanceCloseoutReceipts';
const LOCK_DIRECTORY = '.openfsn/aiaudit/TrustLoop/AcceptanceCloseoutLocks';
const RECEIPT_REF_PATTERN = /^\.openfsn\/aiaudit\/TrustLoop\/AcceptanceCloseoutReceipts\/([a-f0-9]{64})\.json$/;
const MAX_RECEIPT_BYTES = 1024 * 1024;
const MAX_LOCK_BYTES = 256 * 1024;
const { validateCoveredHistoryPruning } = require('./AcceptanceHistoryPruning.js');
const MAX_JSON_DEPTH = 64;
const MAX_JSON_NODES = 10000;
const LOCK_STALE_MS = 5 * 60 * 1000;
const RECEIPT_HASH_DOMAIN = 'openfsn:CloseoutReceiptV1:v1\0';
const RECEIPT_CONTENT_HASH_DOMAIN = 'openfsn:CloseoutReceiptV1:content:v1\0';
const SEMANTIC_ID_PATTERN = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const HASH_PATTERN = /^sha256:[a-f0-9]{64}$/;
const PROOF_REF_PATTERN = /^\.openfsn\/aiaudit\/TrustLoop\/AcceptanceProofs\/[a-f0-9]{64}\.json$/;

function buildCloseoutReceipt(input = {}) {
  const material = {
    receiptVersion: RECEIPT_VERSION,
    proofRef: String(input.proofRef || ''),
    proofHash: String(input.proofHash || ''),
    commandId: String(input.commandId || ''),
    commandSpecHash: String(input.commandSpecHash || ''),
    status: String(input.status || ''),
    fresh: String(input.fresh || ''),
    verifiedAt: String(input.verifiedAt || ''),
    targetPlan: String(input.targetPlan || ''),
    planBeforeHash: String(input.planBeforeHash || ''),
    planAfterHash: String(input.planAfterHash || ''),
    allowedDelta: input.allowedDelta || {},
    scope: input.scope || {},
    createdAt: String(input.createdAt || input.verifiedAt || ''),
  };
  const receiptId = computeReceiptId(material);
  const receipt = {
    ...material,
    receiptId,
    receiptRef: `${RECEIPT_DIRECTORY}/${receiptId.slice('sha256:'.length)}.json`,
  };
  receipt.receiptHash = hashReceiptContent(receipt);
  return receipt;
}

function hashPlanContent(value) {
  return hashRawDocumentContent(value);
}

function decodePlanContent(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value ?? ''), 'utf8');
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new TypeError('plan-utf8-invalid');
  return text;
}

function prepareCloseoutReceiptPersistence(receipt) {
  const validation = validateReceiptShape(receipt);
  if (!validation.ok) return validation;
  const text = stableStringify(receipt);
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > MAX_RECEIPT_BYTES) return failure('E_CLOSEOUT_RECEIPT_TOO_LARGE', 'closeout receipt 超过大小上限。');
  const structure = inspectJsonStructure(text, 'receipt');
  if (!structure.ok) return structure;
  return { ok: true, bytes };
}

function persistCloseoutReceipt(options = {}) {
  const receipt = options.receipt;
  const prepared = prepareCloseoutReceiptPersistence(receipt);
  if (!prepared.ok) return prepared;
  if (!isIgnoredTrustLoopRef(options.repoRoot, receipt.receiptRef)) {
    return failure('E_CLOSEOUT_RECEIPT_STORE_NOT_IGNORED', 'closeout receipt store 未被仓库 .gitignore 忽略，拒绝写入。');
  }
  const store = resolveStore(options.repoRoot, RECEIPT_DIRECTORY, true, 'receipt');
  if (!store.ok) return store;
  const digest = receipt.receiptId.slice('sha256:'.length);
  const target = path.join(store.absolute, `${digest}.json`);
  const bytes = prepared.bytes;
  const existing = waitForReceiptBytes(target, store.absolute);
  if (existing.ok && existing.bytes.equals(bytes)) {
    return { ok: true, status: 'persisted', receiptRef: receipt.receiptRef, directorySync: 'existing' };
  }
  if (existing.exists) return failure('E_CLOSEOUT_RECEIPT_COLLISION', 'receiptId 对应文件已存在但内容不同或无法安全读取。');

  const temporary = path.join(store.absolute, `.${digest}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.linkSync(temporary, target);
    fs.rmSync(temporary, { force: true });
    const directorySync = syncDirectory(store.absolute);
    if (!directorySync.ok) {
      try { fs.rmSync(target); } catch {}
      return failure('E_CLOSEOUT_RECEIPT_DIRECTORY_SYNC', 'closeout receipt 目录同步失败。');
    }
    return { ok: true, status: 'persisted', receiptRef: receipt.receiptRef, directorySync: directorySync.status };
  } catch {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(temporary, { force: true }); } catch {}
    const raced = waitForReceiptBytes(target, store.absolute);
    if (raced.ok && raced.bytes.equals(bytes)) {
      return { ok: true, status: 'persisted', receiptRef: receipt.receiptRef, directorySync: 'concurrent' };
    }
    return failure('E_CLOSEOUT_RECEIPT_WRITE', 'closeout receipt 原子写入失败。');
  }
}

function readCloseoutReceipt(options = {}) {
  const match = RECEIPT_REF_PATTERN.exec(String(options.receiptRef || ''));
  if (!match) return failure('E_CLOSEOUT_RECEIPT_REF_INVALID', 'receiptRef 必须是固定 TrustLoop closeout receipt 路径。');
  const store = resolveStore(options.repoRoot, RECEIPT_DIRECTORY, false, 'receipt');
  if (!store.ok) return store;
  const opened = waitForReceiptBytes(path.join(store.absolute, `${match[1]}.json`), store.absolute);
  if (!opened.ok) return failure(opened.code, opened.message);
  const rawHash = hashRawDocumentContent(opened.bytes);
  return decodeAcceptanceEvidence({ root: store.absolute, ref: options.receiptRef, kind: 'receipt', bytes: opened.bytes, rawHash }, () => {
    const text = opened.bytes.toString('utf8');
    const inspected = inspectJsonStructure(text, 'receipt');
    if (!inspected.ok) return inspected;
    let receipt;
    try { receipt = JSON.parse(text); } catch { return failure('E_CLOSEOUT_RECEIPT_PARSE', 'closeout receipt JSON 无法解析。'); }
    const validation = validateReceiptShape(receipt);
    if (!validation.ok) return validation;
    if (receipt.receiptId !== `sha256:${match[1]}` || receipt.receiptRef !== options.receiptRef) {
      return failure('E_CLOSEOUT_RECEIPT_TAMPERED', 'receiptRef 与 receiptId 不一致。');
    }
    if (receipt.allowedDelta?.environment?.schemaVersion === 3 && !opened.bytes.equals(Buffer.from(stableStringify(receipt), 'utf8'))) {
      return failure('E_CLOSEOUT_RECEIPT_TAMPERED', 'schema3 receipt偏离正式持久化原始字节。');
    }
    return { ok: true, status: 'loaded', receipt, rawHash };
  });
}

function validateCloseoutReceiptHistory(options = {}) {
  const receipt = options.receipt;
  const shape = validateReceiptShape(receipt);
  if (!shape.ok) return shape;
  if (receipt.targetPlan !== options.targetPlan) return failure('E_CLOSEOUT_RECEIPT_TARGET', 'receipt 绑定的目标 Plan 不匹配。');
  const evidence = options.evidence || {};
  for (const [field, expected] of Object.entries({
    receiptId: receipt.receiptId,
    receiptRef: receipt.receiptRef,
    proofHash: receipt.proofHash,
    proofRef: receipt.proofRef,
    commandId: receipt.commandId,
    commandSpecHash: receipt.commandSpecHash,
  })) {
    if (String(evidence[field] || '') !== expected) {
      return failure('E_CLOSEOUT_RECEIPT_EVIDENCE', `acceptance record 的 ${field} 与 receipt 不匹配。`);
    }
  }
  const proofResult = readAcceptanceProof({ repoRoot: options.repoRoot, proofRef: receipt.proofRef });
  if (!proofResult.ok || proofResult.proof.proofHash !== receipt.proofHash) {
    return failure('E_CLOSEOUT_RECEIPT_PROOF', 'receipt 引用的 acceptance proof 无法验证。');
  }
  const proof = proofResult.proof;
  if (
    proof.ok !== true || proof.status !== 'passed' || proof.exitCode !== 0 ||
    proof.commandId !== receipt.commandId || proof.commandSpecHash !== receipt.commandSpecHash ||
    proof.finishedAt !== receipt.verifiedAt || stableStringify(proof.scope) !== stableStringify(receipt.scope)
  ) {
    return failure('E_CLOSEOUT_RECEIPT_PROOF_BINDING', 'receipt 与 acceptance proof 的结果、命令、scope 或 verifiedAt 不匹配。');
  }
  if (String(evidence.scope || '') !== String(receipt.scope?.semanticId || '')) {
    return failure('E_CLOSEOUT_RECEIPT_EVIDENCE', 'acceptance record 的 scope 与 receipt 不匹配。');
  }
  const delta = receipt.allowedDelta;
  const allowedPaths = Array.isArray(delta?.allowedPaths) && delta.allowedPaths.length > 0
    ? delta.allowedPaths
    : [receipt.targetPlan];
  const environment = delta?.environment;
  if (
    delta?.schemaVersion !== 1 || delta.targetPlan !== receipt.targetPlan ||
    !Array.isArray(delta.sections) ||
    !delta.sections.includes('acceptanceRecords') || !delta.sections.includes('currentStatus') ||
    allowedPaths[0] !== receipt.targetPlan || allowedPaths.some((item) => !validateRepoRelativePath(item).ok) ||
    delta.proofPostStateHash !== proof.freshness?.postStateHash ||
    !environment || typeof environment !== 'object' || Array.isArray(environment) ||
    (environment.metadataCompatibility !== undefined && (environment.schemaVersion !== 3
      || !validateMetadataProjection(environment.metadataCompatibility))) ||
    ![1, 2, 3].includes(environment.schemaVersion) ||
    ([2, 3].includes(environment.schemaVersion) && (
      !environment.peerTargetPlans || Object.keys(environment.peerTargetPlans).sort().join(',') !== 'count,hash' ||
      !HASH_PATTERN.test(environment.peerTargetPlans.hash) ||
      !Number.isSafeInteger(environment.peerTargetPlans.count) || environment.peerTargetPlans.count < 0
    )) ||
    (environment.schemaVersion === 3 && (proof.freshness?.git?.entriesVersion !== 1
      || !HASH_PATTERN.test(String(delta.docOpRawHash || '')) || delta.proofRawHash !== proofResult.rawHash
      || receipt.planBeforeHash !== proof.freshness.scopeFiles?.entries?.find((entry) => entry.path === receipt.targetPlan)?.sha256
      || allowedPaths.length !== 2 || allowedPaths[1] !== delta.docOpProofRef
      || !Array.isArray(environment.peerSources) || environment.peerSources.length > 4096
      || new Set(environment.peerSources.map((source) => source?.ref)).size !== environment.peerSources.length
      || environment.peerSources.some((source) => !source || Object.keys(source).sort().join(',') !== 'rawHash,ref'
        || !validateRepoRelativePath(source.ref).ok || !HASH_PATTERN.test(String(source.rawHash || ''))))) ||
    environment.allowedPath !== receipt.targetPlan ||
    !HASH_PATTERN.test(String(environment.snapshotHash || '')) ||
    computeContentSnapshotHash(environment) !== environment.snapshotHash
  ) {
    return failure('E_CLOSEOUT_RECEIPT_DELTA', 'receipt 未绑定完整且自洽的 allowedDelta。');
  }
  if (delta.prunedHistory) {
    const pruning = validateCoveredHistoryPruning(delta.prunedHistory, { targetPlan: options.targetPlan, beforeHash: receipt.planBeforeHash });
    if (!pruning.ok) return failure(pruning.code, pruning.message);
  }
  return { ok: true, status: 'historical', receipt, proof, proofRawHash: proofResult.rawHash, allowedPaths };
}

function validateCloseoutReceipt(options = {}) {
  return inspectCloseoutReceipt(options).validation;
}

function inspectCloseoutReceipt(options = {}) {
  const history = validateCloseoutReceiptHistory(options);
  return { history, validation: history.ok ? validateCloseoutReceiptCurrent(options, history) : history };
}

function validateCloseoutReceiptCurrent(options, history) {
  const { receipt, proof, allowedPaths } = history;
  const delta = receipt.allowedDelta;
  if (receipt.planAfterHash !== options.currentPlanHash && delta.environment.schemaVersion !== 3) {
    return failure('E_CLOSEOUT_RECEIPT_PLAN_DRIFT', '当前 Plan 已偏离 receipt 的 planAfterHash。');
  }
  const resolution = resolveAcceptanceCommand({
    repoRoot: options.repoRoot,
    commandId: receipt.commandId,
    gateConfig: options.gateConfig,
  });
  if (!resolution.ok || resolution.command.commandSpecHash !== receipt.commandSpecHash) {
    return failure(resolution.code || 'E_CLOSEOUT_RECEIPT_COMMAND', resolution.message || 'receipt 命令规格已变化。');
  }
  if (!Array.isArray(resolution.command.scopeFiles) || !resolution.command.scopeFiles.includes(receipt.targetPlan)) {
    return failure('E_CLOSEOUT_RECEIPT_TARGET', 'receipt 的当前命令 scopeFiles 未绑定目标 Plan。');
  }
  const current = captureAcceptanceDeltaSnapshot({
    repoRoot: options.repoRoot,
    engineRoot: options.engineRoot,
    entryFile: options.entryFile,
    command: resolution.command,
    proof,
    projectionEnvironment: delta.environment,
    closeoutReceipt: receipt,
    closeoutProposal: options.closeoutProposal,
    currentPlanHash: options.currentPlanHash,
    allowedPath: receipt.targetPlan,
    allowedPaths,
    deltaSchemaVersion: delta.environment.schemaVersion,
    peerTargetPlans: listAcceptanceCommandTargetFiles(options.gateConfig).filter((item) => item !== receipt.targetPlan),
  });
  if (!current.ok) {
    if (delta.environment.schemaVersion === 3 && ['E_ACCEPTANCE_CHANGED_SET_STALE', 'E_ACCEPTANCE_SCOPE_STALE',
      'E_ACCEPTANCE_ARTIFACT_STALE', 'E_ACCEPTANCE_ENGINE_STALE'].includes(current.code)) {
      return createCloseoutFreshnessFailure(current.changedDimensions);
    }
    return failure(current.code || 'E_CLOSEOUT_RECEIPT_FRESHNESS', current.message || '无法复核 closeout delta freshness。');
  }
  if (current.snapshot?.snapshotHash !== delta.environment?.snapshotHash) {
    const changed = listChangedCloseoutDimensions(delta.environment, current.snapshot, stableStringify);
    return createCloseoutFreshnessFailure(changed);
  }
  return { ok: true, status: 'passed', receipt, proof };
}

function classifyCloseoutReceiptFailure(code) {
  if (code === 'E_CLOSEOUT_RECEIPT_COMMAND') return 'COMMAND';
  if (code === 'E_ACCEPTANCE_COMMAND_UNKNOWN') return 'UNKNOWN';
  if ([
    'E_CLOSEOUT_RECEIPT_FRESHNESS', 'E_ACCEPTANCE_CHANGED_SET_STALE', 'E_ACCEPTANCE_SCOPE_STALE',
    'E_ACCEPTANCE_ARTIFACT_STALE', 'E_ACCEPTANCE_STATE_HASH_STALE', 'E_ACCEPTANCE_COMMAND_STALE',
    'E_ACCEPTANCE_ENGINE_STALE', 'E_ACCEPTANCE_SNAPSHOT_UNSTABLE',
  ].includes(String(code || ''))) return 'FRESHNESS';
  return '';
}

function acquireCloseoutLock(options = {}) {
  const targetPlan = validateRepoRelativePath(options.targetPlan);
  if (!targetPlan.ok) return targetPlan;
  const digest = crypto.createHash('sha256').update(targetPlan.path, 'utf8').digest('hex');
  const lockRef = `${LOCK_DIRECTORY}/${digest}.lock`;
  if (!isIgnoredTrustLoopRef(options.repoRoot, lockRef)) {
    return failure('E_CLOSEOUT_LOCK_STORE_NOT_IGNORED', 'closeout lock store 未被仓库 .gitignore 忽略。');
  }
  const store = resolveStore(options.repoRoot, LOCK_DIRECTORY, true, 'lock');
  if (!store.ok) return store;
  const target = path.join(store.absolute, `${digest}.lock`);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const nonce = crypto.randomBytes(16).toString('hex');
    const record = {
      lockVersion: 'CloseoutLockV1',
      targetPlan: targetPlan.path,
      pid: process.pid,
      createdAt: new Date().toISOString(),
      nonce,
    };
    const published = publishCloseoutLock(target, store.absolute, record);
    if (published.ok) {
      return { ok: true, status: 'locked', absolute: target, storeRoot: store.absolute, nonce, identity: published.identity };
    }
    if (published.code !== 'E_CLOSEOUT_LOCK_EXISTS') return published;

    const existing = inspectExistingLock(target, store.absolute);
    if (!existing.ok) return failure('E_CLOSEOUT_LOCK_BUSY', 'closeout lock 已存在且无法安全判断为 stale。');
    const parsed = existing.bytes ? parseStrictJson(existing.bytes, 'lock') : failure('E_CLOSEOUT_LOCK_PARSE', 'lock payload 不完整。');
    const valid = parsed.ok && isValidLock(parsed.value, targetPlan.path);
    const stale = valid
      ? Date.now() - Date.parse(parsed.value.createdAt) > LOCK_STALE_MS && !isProcessAlive(parsed.value.pid)
      : identityAgeMs(existing.identity) > LOCK_STALE_MS;
    if (!stale) return failure('E_CLOSEOUT_LOCK_BUSY', valid ? '目标 Plan 正由另一 closeout 会话处理。' : '无效或截断 lock 尚未达到 stale 恢复阈值。');
    const claimed = claimLockPath(target, store.absolute, existing.identity, `stale-${nonce}`);
    if (!claimed.ok) return failure('E_CLOSEOUT_LOCK_BUSY', 'stale closeout lock 原子 claim 失败或身份已变化。');
    const directorySync = syncDirectory(store.absolute);
    if (!directorySync.ok) return failure('E_CLOSEOUT_LOCK_DIRECTORY_SYNC', 'stale closeout lock 回收后的目录同步失败。');
  }
  return failure('E_CLOSEOUT_LOCK_BUSY', '无法取得 closeout lock。');
}

function releaseCloseoutLock(lock) {
  if (!lock?.absolute || !lock?.storeRoot || !lock?.nonce || !lock?.identity) return { ok: true, status: 'absent' };
  const opened = readSafeBytes(lock.absolute, lock.storeRoot, MAX_LOCK_BYTES, 'lock');
  if (!opened.ok) return opened.code === 'E_CLOSEOUT_LOCK_MISSING' ? { ok: true, status: 'absent' } : failure('E_CLOSEOUT_LOCK_RELEASE', 'closeout lock 无法安全释放。');
  const parsed = parseStrictJson(opened.bytes, 'lock');
  if (!parsed.ok || parsed.value?.nonce !== lock.nonce || !sameIdentity(opened.identity, lock.identity)) {
    return failure('E_CLOSEOUT_LOCK_RELEASE', 'closeout lock 身份或 nonce 已变化，拒绝删除。');
  }
  if (!claimLockPath(lock.absolute, lock.storeRoot, opened.identity, `release-${lock.nonce}`).ok) {
    return failure('E_CLOSEOUT_LOCK_RELEASE', 'closeout lock 在释放期间发生变化。');
  }
  const synced = syncDirectory(lock.storeRoot);
  return synced.ok ? { ok: true, status: 'released', directorySync: synced.status } : failure('E_CLOSEOUT_LOCK_RELEASE', 'closeout lock 目录同步失败。');
}

function publishCloseoutLock(target, storeRoot, record) {
  const temporary = path.join(storeRoot, `.${path.basename(target)}.publish-${process.pid}-${record.nonce}`);
  const bytes = Buffer.from(stableStringify(record), 'utf8');
  let fd;
  let linked = false;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.linkSync(temporary, target);
    linked = true;
    fs.rmSync(temporary);
    const directorySync = syncDirectory(storeRoot);
    if (!directorySync.ok) {
      const opened = readSafeBytes(target, storeRoot, MAX_LOCK_BYTES, 'lock');
      if (opened.ok) claimLockPath(target, storeRoot, opened.identity, `sync-failed-${record.nonce}`);
      return failure('E_CLOSEOUT_LOCK_DIRECTORY_SYNC', 'closeout lock 发布后的目录同步失败。');
    }
    const opened = readSafeBytes(target, storeRoot, MAX_LOCK_BYTES, 'lock');
    if (!opened.ok) return failure('E_CLOSEOUT_LOCK_WRITE', '原子发布的 closeout lock 无法安全回读。');
    const parsed = parseStrictJson(opened.bytes, 'lock');
    if (!parsed.ok || parsed.value?.nonce !== record.nonce) return failure('E_CLOSEOUT_LOCK_WRITE', '原子发布的 closeout lock 内容不匹配。');
    return { ok: true, identity: opened.identity };
  } catch (error) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(temporary, { force: true }); } catch {}
    if (error?.code === 'EEXIST') return failure('E_CLOSEOUT_LOCK_EXISTS', 'closeout lock 已存在。');
    if (linked) {
      const opened = readSafeBytes(target, storeRoot, MAX_LOCK_BYTES, 'lock');
      if (opened.ok) claimLockPath(target, storeRoot, opened.identity, `write-failed-${record.nonce}`);
    }
    return failure('E_CLOSEOUT_LOCK_WRITE', 'closeout lock 原子发布失败。');
  }
}

function inspectExistingLock(target, storeRoot) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const opened = readSafeBytes(target, storeRoot, MAX_LOCK_BYTES, 'lock');
    if (opened.ok) return opened;
    if (opened.code !== 'E_CLOSEOUT_LOCK_REF_INVALID') break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  return inspectLockIdentity(target, storeRoot);
}

function inspectLockIdentity(target, storeRoot) {
  try {
    const stat = fs.lstatSync(target, { bigint: true });
    const actual = realpath(target);
    if (!stat.isFile() || stat.isSymbolicLink() || !isInside(storeRoot, actual)) return failure('E_CLOSEOUT_LOCK_REF_INVALID', 'lock path 不安全。');
    return { ok: true, identity: identityOf(stat) };
  } catch { return failure('E_CLOSEOUT_LOCK_REF_INVALID', 'lock path 无法安全检查。'); }
}

function claimLockPath(target, storeRoot, expectedIdentity, label) {
  const quarantine = path.join(storeRoot, `.${path.basename(target)}.claimed-${label}-${crypto.randomBytes(8).toString('hex')}`);
  try {
    fs.renameSync(target, quarantine);
  } catch {
    return failure('E_CLOSEOUT_LOCK_CLAIM', 'lock 原子 rename claim 失败。');
  }
  const claimed = inspectLockIdentity(quarantine, storeRoot);
  if (!claimed.ok || !sameClaimIdentity(claimed.identity, expectedIdentity)) {
    try { if (!fs.existsSync(target)) fs.renameSync(quarantine, target); } catch {}
    return failure('E_CLOSEOUT_LOCK_CLAIM', 'claimed lock 身份与预期不一致。');
  }
  try {
    fs.rmSync(quarantine);
    return { ok: true };
  } catch {
    return failure('E_CLOSEOUT_LOCK_CLAIM', 'claimed lock 无法删除。');
  }
}

function identityAgeMs(identity) {
  try { return Date.now() - Number(BigInt(identity.mtimeNs) / 1000000n); } catch { return 0; }
}

function aggregateCloseoutStatuses(statuses = []) {
  for (const status of ['failed', 'blocked', 'unverified', 'passed']) if (statuses.includes(status)) return status;
  return 'unverified';
}

function validateReceiptShape(receipt) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || receipt.receiptVersion !== RECEIPT_VERSION) {
    return failure('E_CLOSEOUT_RECEIPT_INVALID', '只接受 CloseoutReceiptV1。');
  }
  if (!SEMANTIC_ID_PATTERN.test(receipt.commandId) || receipt.commandId.length > 64) return failure('E_CLOSEOUT_RECEIPT_INVALID', 'commandId 不是安全语义 ID。');
  if (!HASH_PATTERN.test(receipt.proofHash) || !HASH_PATTERN.test(receipt.commandSpecHash) ||
      !HASH_PATTERN.test(receipt.planBeforeHash) || !HASH_PATTERN.test(receipt.planAfterHash)) {
    return failure('E_CLOSEOUT_RECEIPT_INVALID', 'receipt 哈希字段不完整。');
  }
  if (!PROOF_REF_PATTERN.test(receipt.proofRef)) return failure('E_CLOSEOUT_RECEIPT_INVALID', 'proofRef 不合法。');
  if (!validateRepoRelativePath(receipt.targetPlan).ok || !isSafeMarkdownField(receipt.targetPlan, 512)) return failure('E_CLOSEOUT_RECEIPT_INVALID', 'targetPlan 不合法。');
  if (receipt.status !== 'passed' || receipt.fresh !== 'verified') return failure('E_CLOSEOUT_RECEIPT_UNVERIFIED', 'receipt 不代表已验证通过。');
  if (!isIsoTimestamp(receipt.verifiedAt) || !isIsoTimestamp(receipt.createdAt)) return failure('E_CLOSEOUT_RECEIPT_INVALID', 'receipt 时间字段不合法。');
  if (!isSafeMarkdownField(receipt.scope?.semanticId, 256)) return failure('E_CLOSEOUT_RECEIPT_INVALID', 'scope semanticId 不适合写入 Markdown。');
  if (!/^sha256:[a-f0-9]{64}$/.test(String(receipt.receiptId || '')) || computeReceiptId(receipt) !== receipt.receiptId) {
    return failure('E_CLOSEOUT_RECEIPT_TAMPERED', 'closeout receipt 内容哈希不匹配。');
  }
  if (!/^sha256:[a-f0-9]{64}$/.test(String(receipt.receiptHash || '')) || hashReceiptContent(receipt) !== receipt.receiptHash) {
    return failure('E_CLOSEOUT_RECEIPT_TAMPERED', 'closeout receipt 完整内容哈希不匹配。');
  }
  const expectedRef = `${RECEIPT_DIRECTORY}/${receipt.receiptId.slice('sha256:'.length)}.json`;
  if (receipt.receiptRef !== expectedRef) return failure('E_CLOSEOUT_RECEIPT_REF_INVALID', 'closeout receipt 路径不合法。');
  return { ok: true };
}

function computeReceiptId(receipt) {
  const material = {
    receiptVersion: RECEIPT_VERSION,
    proofRef: receipt.proofRef,
    proofHash: receipt.proofHash,
    commandId: receipt.commandId,
    commandSpecHash: receipt.commandSpecHash,
    targetPlan: receipt.targetPlan,
    scope: receipt.scope,
  };
  const metadata = receipt.allowedDelta?.environment?.metadataCompatibility;
  if (metadata !== undefined) material.metadataCompatibilityHash = hashStable(metadata);
  return hashStable(material);
}

function resolveStore(repoRoot, relativeDirectory, create, kind) {
  try {
    if (typeof repoRoot !== 'string' || !repoRoot || repoRoot.includes('\0')) throw new Error('root');
    const root = realpath(path.resolve(repoRoot));
    if (!fs.statSync(root).isDirectory()) throw new Error('not-directory');
    const absolute = path.join(root, ...relativeDirectory.split('/'));
    const ancestor = nearestExistingAncestor(absolute);
    if (!ancestor || !isInside(root, ancestor)) throw new Error('outside');
    if (create) fs.mkdirSync(absolute, { recursive: true });
    const actual = realpath(absolute);
    if (!isInside(root, actual)) throw new Error('outside');
    return { ok: true, absolute: actual };
  } catch (error) {
    if (!create && kind === 'receipt' && error?.code === 'ENOENT') {
      try {
        const root = realpath(path.resolve(repoRoot));
        let current = root;
        for (const segment of relativeDirectory.split('/')) {
          current = path.join(current, segment);
          let entry;
          try { entry = fs.lstatSync(current); }
          catch (missing) {
            if (missing?.code === 'ENOENT') return failure('E_CLOSEOUT_RECEIPT_MISSING', 'closeout receipt store 尚未初始化。');
            throw missing;
          }
          if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error('unsafe-store-entry');
        }
      } catch {}
    }
    return failure(kind === 'lock' ? 'E_CLOSEOUT_LOCK_REF_INVALID' : 'E_CLOSEOUT_RECEIPT_REF_INVALID', `closeout ${kind} store 路径不可用。`);
  }
}

function waitForReceiptBytes(target, storeRoot) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const result = readSafeBytes(target, storeRoot, MAX_RECEIPT_BYTES, 'receipt');
    if (result.ok || result.code === 'E_CLOSEOUT_RECEIPT_MISSING' || result.code !== 'E_CLOSEOUT_RECEIPT_PUBLISHING') return { ...result, exists: result.code !== 'E_CLOSEOUT_RECEIPT_MISSING' };
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  const result = readSafeBytes(target, storeRoot, MAX_RECEIPT_BYTES, 'receipt');
  return { ...result, exists: result.code !== 'E_CLOSEOUT_RECEIPT_MISSING' };
}

function readSafeBytes(target, storeRoot, maxBytes, kind) {
  const prefix = kind === 'lock' ? 'E_CLOSEOUT_LOCK' : 'E_CLOSEOUT_RECEIPT';
  let fd;
  try {
    const prePath = fs.lstatSync(target, { bigint: true });
    if (!prePath.isFile() || prePath.isSymbolicLink()) return failure(`${prefix}_REF_INVALID`, `${kind} 目标必须是普通文件且不得为 reparse/symlink。`);
    if (prePath.nlink !== 1n) return failure(kind === 'receipt' ? 'E_CLOSEOUT_RECEIPT_PUBLISHING' : 'E_CLOSEOUT_LOCK_REF_INVALID', `${kind} 目标必须是单链接普通文件。`);
    const preReal = realpath(target);
    if (!isInside(storeRoot, preReal)) return failure(`${prefix}_REF_INVALID`, `${kind} realpath 超出 store。`);
    fd = fs.openSync(target, fs.constants.O_RDONLY | Number(fs.constants.O_NOFOLLOW || 0));
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || !sameFileStat(prePath, before)) return failure(`${prefix}_REF_INVALID`, `${kind} 目标身份不稳定。`);
    if (before.size > BigInt(maxBytes)) return failure(`${prefix}_TOO_LARGE`, `${kind} 超过读取大小上限。`);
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
    const postReal = realpath(target);
    if (
      offset !== size || !postPath.isFile() || postPath.isSymbolicLink() || postPath.nlink !== 1n ||
      !sameFileStat(before, after) || !sameFileStat(after, postPath) || preReal !== postReal || !isInside(storeRoot, postReal)
    ) return failure(`${prefix}_READ_RACE`, `${kind} 文件在读取期间发生变化。`);
    return { ok: true, bytes, identity: identityOf(after), real: postReal };
  } catch (error) {
    if (error?.code === 'ENOENT') return failure(`${prefix}_MISSING`, `${kind} 文件不存在。`);
    return failure(`${prefix}_REF_INVALID`, `${kind} 文件无法安全打开。`);
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

function removeIfIdentityMatches(target, storeRoot, identity) {
  try {
    const stat = fs.lstatSync(target, { bigint: true });
    const actual = realpath(target);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || !isInside(storeRoot, actual) || !sameIdentity(identityOf(stat), identity)) return false;
    fs.rmSync(target);
    return true;
  } catch { return false; }
}

function isIgnoredTrustLoopRef(repoRoot, ref) {
  try {
    const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: repoRoot, encoding: 'utf8', shell: false, timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true });
    if (top.error || top.status !== 0 || realpath(top.stdout.trim()) !== realpath(repoRoot)) return false;
    const ignored = spawnSync('git', ['check-ignore', '-v', '--no-index', '--', ref], { cwd: repoRoot, encoding: 'utf8', shell: false, timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true });
    if (ignored.error || ignored.status !== 0) return false;
    const sourceMatch = /^(.*):(\d+):[^:]*$/.exec(String(ignored.stdout || '').split('\t', 1)[0]);
    if (!sourceMatch) return false;
    const source = path.resolve(repoRoot, sourceMatch[1]);
    return path.basename(source) === '.gitignore' && isInside(realpath(repoRoot), realpath(source));
  } catch { return false; }
}

function inspectJsonStructure(text, kind) {
  try {
    let index = 0;
    let nodes = 0;
    const skip = () => { while (/\s/.test(text[index] || '')) index += 1; };
    const string = () => {
      const start = index++;
      while (index < text.length) {
        if (text[index] === '\\') index += 2;
        else if (text[index] === '"') { index += 1; return JSON.parse(text.slice(start, index)); }
        else index += 1;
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
          if (text[index++] !== ':') throw new Error('colon');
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
    value();
    skip();
    if (index !== text.length) throw new Error('trailing');
    return { ok: true };
  } catch (error) {
    const prefix = kind === 'lock' ? 'E_CLOSEOUT_LOCK' : 'E_CLOSEOUT_RECEIPT';
    if (Object.prototype.hasOwnProperty.call(error || {}, 'duplicate')) return failure(`${prefix}_DUPLICATE_KEY`, `${kind} JSON 含重复键。`);
    if (error?.limit) return failure(`${prefix}_JSON_LIMIT`, `${kind} JSON 超过深度或节点上限。`);
    return failure(`${prefix}_PARSE`, `${kind} JSON 无法严格解析。`);
  }
}

function parseStrictJson(bytes, kind) {
  const text = bytes.toString('utf8');
  const inspected = inspectJsonStructure(text, kind);
  if (!inspected.ok) return inspected;
  try { return { ok: true, value: JSON.parse(text) }; } catch { return failure(kind === 'lock' ? 'E_CLOSEOUT_LOCK_PARSE' : 'E_CLOSEOUT_RECEIPT_PARSE', `${kind} JSON 无法解析。`); }
}

function validateRepoRelativePath(value) {
  const raw = String(value || '');
  const normalized = raw.replace(/\\/g, '/');
  if (!raw || raw !== normalized || raw.includes('\0') || /^[A-Za-z]:\//.test(raw) || raw.startsWith('/') || path.isAbsolute(raw)) return failure('E_CLOSEOUT_PATH_INVALID', '路径必须是规范仓库相对路径。');
  if (raw.split('/').some((part) => !part || part === '.' || part === '..')) return failure('E_CLOSEOUT_PATH_INVALID', '路径不得包含空段、. 或 ..。');
  return { ok: true, path: raw };
}

function isValidLock(value, targetPlan) {
  return value?.lockVersion === 'CloseoutLockV1' && value.targetPlan === targetPlan &&
    Number.isSafeInteger(value.pid) && value.pid > 0 && isIsoTimestamp(value.createdAt) &&
    /^[a-f0-9]{32}$/.test(String(value.nonce || ''));
}

function isProcessAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

function isSafeMarkdownField(value, maxLength) {
  const text = String(value || '');
  return text.length > 0 && text.length <= maxLength && !/[;\x00-\x1f\x7f]/.test(text);
}

function isIsoTimestamp(value) {
  const text = String(value || '');
  return isSafeMarkdownField(text, 64) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(text) && Number.isFinite(Date.parse(text));
}

function nearestExistingAncestor(start) {
  let current = start;
  while (true) {
    try { return realpath(current); } catch (error) {
      if (error?.code !== 'ENOENT') return null;
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

function syncDirectory(directory) {
  let fd;
  try {
    fd = fs.openSync(directory, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
    return { ok: true, status: 'synced' };
  } catch (error) {
    if (process.platform === 'win32' && ['EACCES', 'EBADF', 'EINVAL', 'EISDIR', 'EPERM'].includes(String(error?.code || ''))) return { ok: true, status: 'unsupported' };
    return { ok: false, status: 'failed' };
  } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

function sameFileStat(left, right) {
  return (process.platform === 'win32' || left.dev === right.dev) && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}
function identityOf(stat) { return { dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs) }; }
function sameIdentity(left, right) { return (process.platform === 'win32' || left?.dev === right?.dev) && left?.ino === right?.ino && left?.size === right?.size && left?.mtimeNs === right?.mtimeNs && left?.ctimeNs === right?.ctimeNs; }
function sameClaimIdentity(left, right) { return (process.platform === 'win32' || left?.dev === right?.dev) && left?.ino === right?.ino && left?.size === right?.size; }
function failure(code, message) { return { ok: false, status: 'failed', code, message }; }
function realpath(value) { return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value); }
function isInside(root, candidate) { const relative = path.relative(root, candidate); return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)); }
function hashStable(value) { return `sha256:${crypto.createHash('sha256').update(`${RECEIPT_HASH_DOMAIN}${stableStringify(value)}`, 'utf8').digest('hex')}`; }
function hashReceiptContent(receipt) { const material = { ...receipt }; delete material.receiptHash; return `sha256:${crypto.createHash('sha256').update(`${RECEIPT_CONTENT_HASH_DOMAIN}${stableStringify(material)}`, 'utf8').digest('hex')}`; }
function stableStringify(value) { if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`; if (!value || typeof value !== 'object') return JSON.stringify(value); return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`; }

module.exports = {
  RECEIPT_DIRECTORY,
  aggregateCloseoutStatuses,
  buildCloseoutReceipt,
  hashPlanContent,
  decodePlanContent,
  prepareCloseoutReceiptPersistence,
  persistCloseoutReceipt,
  readCloseoutReceipt,
  classifyCloseoutReceiptFailure,
  validateCloseoutReceiptHistory,
  validateCloseoutReceipt,
  inspectCloseoutReceipt,
  acquireCloseoutLock,
  releaseCloseoutLock,
};
