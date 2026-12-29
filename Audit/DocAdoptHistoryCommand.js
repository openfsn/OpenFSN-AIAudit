// @aiep managed-state-recovery-and-optional-create-plan#feature/doc-history-adoption-proof
const fs = require('fs');
const path = require('path');
const {
  DOC_OP_DIR,
  buildDocOperationProof,
  createDocOperationId,
  hashRawDocumentContent,
  writeDocOperation,
} = require('./DocOperationProof.js');
const { buildEngineSnapshot } = require('./EngineSnapshot.js');
const { validateManagedDocumentContent } = require('./DocumentGate/DocumentGate.js');
const { guardManagedDocWriteTarget } = require('./DocWriteGuard.js');
const {
  PROOF_OPERATION,
  buildDocMigrationOrigin,
  buildPreviewBinding,
  hashCanonical,
} = require('./DocMigrationOrigin.js');
const {
  readDocMigrationManifest,
  readDocMigrationSource,
  readStableDocTarget,
} = require('./DocMigrationOriginSource.js');
const { executeDocHistoryAdoptionTransaction } = require('./DocSessionStore.js');

async function runDocAdoptHistoryCommand(context, options = {}) {
  const phase = options.apply === true ? 'apply' : 'preview';
  const input = readDocMigrationManifest(context.root, options.file);
  if (!input.ok) return failure(phase, input.code, input.file || '');
  const source = readDocMigrationSource(context.root, input.manifest.source);
  if (!source.ok) return failure(phase, source.code, input.manifest.source.path, source.detail);
  const prepared = await prepareTargets(context, input.manifest);
  if (!prepared.ok) return failure(phase, prepared.code, prepared.file, prepared.detail);
  const bytesByFile = new Map(prepared.targets.map((target) => [target.file, target.bytes]));
  const origin = buildDocMigrationOrigin({
    manifest: input.manifest,
    sourceBytes: source.bytes,
    sourceBlobOid: source.blobOid,
    targetBytesByFile: bytesByFile,
  });
  if (!origin.ok) return failure(phase, origin.code, origin.file || '');
  const inputHash = hashCanonical(origin.manifest);
  let engineSnapshot;
  try {
    engineSnapshot = buildEngineSnapshot(context.engineRoot || path.join(__dirname, '..'), { entryFile: context.entryFile || '' });
  } catch (error) {
    return failure(phase, 'engine-snapshot-failed', '', String(error?.message || error));
  }
  if (engineSnapshot.ok !== true) return failure(phase, 'engine-snapshot-failed', '', JSON.stringify(engineSnapshot.issues || []));
  const gateValidation = {
    allTargetsPassed: true,
    targets: prepared.targets.map((target) => ({
      file: target.file,
      passed: true,
      warningCount: target.warningCount,
      diagnosticIds: target.diagnosticIds,
    })),
  };
  const proofTargets = origin.targets.map((target, index) => ({
    file: target.file,
    templateId: 'LogV1',
    templateHash: prepared.targets[index].templateHash,
    initialRawHash: target.initialRawHash,
    byteLength: target.byteLength,
    identity: prepared.targets[index].identity,
    layoutGaps: target.layoutGaps,
  }));
  const previewHash = hashCanonical(buildPreviewBinding({
    inputHash,
    source: origin.source,
    targets: proofTargets,
    recordMap: origin.recordMap,
    engineSnapshot,
    gateValidation,
  }));
  if (phase === 'preview') {
    return success(phase, '历史 LogV1 来源与全部目标已验证；当前为只读预览。', {
      inputHash,
      previewHash,
      source: {
        commit: origin.source.commit,
        path: origin.source.path,
        blobOid: origin.source.blobOid,
        rawSha256: origin.source.rawSha256,
        recordCount: origin.sourceRecordCount,
      },
      targets: origin.targets.map((target, index) => ({
        file: target.file,
        rawSha256: target.initialRawHash.slice('sha256:'.length),
        byteLength: target.byteLength,
        templateId: 'LogV1',
        templateHash: prepared.targets[index].templateHash,
        recordCount: target.recordIds.length,
      })),
      writeMode: 'proof-only',
      targetsChanged: false,
    });
  }
  if (typeof options.previewHash !== 'string' || options.previewHash !== previewHash) {
    return failure(phase, 'preview-hash-mismatch');
  }
  const opId = createDocOperationId();
  const operation = {
    opId,
    operation: PROOF_OPERATION,
    phase,
    file: '',
    template: 'LogV1',
    templateHash: '',
    beforeHash: null,
    afterHash: '',
    inputHash,
    previewHash,
    sessionId: '',
    changedRangeHint: '',
    reason: '通过同仓不可变 Git 来源接管历史 LogV1 分卷记录。',
    command: { subcommand: 'doc adopt-history', phase },
    datetime: new Date().toISOString(),
    source: origin.source,
    targets: proofTargets,
    recordMap: origin.recordMap,
    engineSnapshot,
    gateValidation,
  };
  const proofText = `${JSON.stringify(buildDocOperationProof(operation), null, 2)}\n`;
  const proofHash = hashRawDocumentContent(Buffer.from(proofText, 'utf8'));
  const proofFile = `.openfsn/aiaudit/${DOC_OP_DIR}/${opId}.json`;
  const transaction = executeDocHistoryAdoptionTransaction({
    repoRoot: context.root,
    hostRoot: context.hostRoot,
    operation: PROOF_OPERATION,
    proofFile,
    proofHash,
    targets: proofTargets.map((target) => ({ file: target.file, rawHash: target.initialRawHash, identity: target.identity })),
    writeProof(publicationOptions) { writeDocOperation(context.hostRoot, opId, operation, publicationOptions); },
  });
  if (!transaction.ok) {
    const recoveryRequired = transaction.recoveryRequired === true;
    const recoveryMessage = recoveryRequired
      ? `事务 journal ${transaction.journalId || '未提供 ID'} 需要恢复核验。`
      : '历史 adoption 事务失败；请核验 proof 与 journal 状态。';
    const transactionDetails = [
      recoveryMessage,
      `opId=${opId}`,
      `proofFile=${proofFile}`,
    ];
    return failure(phase, transaction.code || 'transaction-failed', '', transactionDetails.join('；'), {
      opId,
      proofFile,
      proofHash,
      ...(transaction.causeCode ? { causeCode: transaction.causeCode } : {}),
      ...(transaction.journalId ? { journalId: transaction.journalId } : {}),
      ...(typeof transaction.recoveryRequired === 'boolean' ? { recoveryRequired: transaction.recoveryRequired } : {}),
    });
  }
  return success(phase, '历史 LogV1 来源 adoption proof 已写入；源与目标正文均未修改。', {
    inputHash,
    previewHash,
    opId,
    proofFile,
    proofHash,
    source: {
      commit: origin.source.commit,
      path: origin.source.path,
      blobOid: origin.source.blobOid,
      rawSha256: origin.source.rawSha256,
      recordCount: origin.sourceRecordCount,
    },
    targets: origin.targets.map((target) => ({
      file: target.file,
      rawSha256: target.initialRawHash.slice('sha256:'.length),
      byteLength: target.byteLength,
      recordCount: target.recordIds.length,
    })),
    writeMode: 'proof-only',
    targetsChanged: false,
  });
}

async function prepareTargets(context, manifest) {
  const targets = [];
  for (const target of manifest.targets) {
    const baseline = readStableDocTarget(context.root, target.file);
    if (!baseline.ok) return { ok: false, code: baseline.code, file: target.file };
    const guarded = await guardManagedDocWriteTarget(context, target.file, 'adopt-history', failureFactory);
    if (!guarded.ok) return { ok: false, code: guarded.errorPayload?.code || 'target-gate-invalid', file: target.file, detail: guarded.errorPayload?.message || '' };
    if (guarded.target.template !== 'LogV1') return { ok: false, code: 'target-template-not-log-v1', file: target.file };
    const templateHash = String(context.config?._templateBindings?.byId?.LogV1?.templateHash || '');
    if (!templateHash) return { ok: false, code: 'target-template-hash-missing', file: target.file };
    const loaded = readStableDocTarget(context.root, target.file);
    if (!loaded.ok) return { ok: false, code: loaded.code, file: target.file };
    const text = loaded.bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(loaded.bytes) || text.startsWith('\uFEFF')) return { ok: false, code: 'target-utf8-invalid', file: target.file };
    if (!sameTargetSnapshot(baseline, loaded)) return { ok: false, code: 'target-changed-during-validation', file: target.file };
    const validation = await validateManagedDocumentContent(context, target.file, text);
    if (validation.ok !== true) return { ok: false, code: 'target-document-gate-failed', file: target.file, detail: JSON.stringify(validation.diagnostics || []) };
    const afterValidation = readStableDocTarget(context.root, target.file);
    if (!afterValidation.ok || !sameTargetSnapshot(loaded, afterValidation)) return { ok: false, code: 'target-changed-during-validation', file: target.file };
    targets.push({
      file: target.file,
      bytes: loaded.bytes,
      identity: loaded.identity,
      templateHash,
      warningCount: (validation.diagnostics || []).filter((item) => item.level === 'warning').length,
      diagnosticIds: (validation.diagnostics || []).map((item) => String(item.id || '')),
    });
  }
  return { ok: true, targets };
}

function sameTargetSnapshot(left, right) {
  return left.bytes.equals(right.bytes) && JSON.stringify(left.identity) === JSON.stringify(right.identity);
}

function success(phase, message, extra = {}) {
  return {
    command: 'doc adopt-history',
    operation: 'history-adoption',
    phase,
    ok: true,
    exitCode: 0,
    message,
    ...extra,
  };
}

function failure(phase, code, file = '', detail = '', extra = {}) {
  const messages = {
    'manifest-path-invalid': 'manifest 路径无效或不在当前仓库内。',
    'manifest-path-missing': 'manifest 文件或其父目录不存在。',
    'manifest-path-unsafe': 'manifest 路径包含链接、重解析点或不安全文件。',
    'manifest-file-missing': 'manifest 文件不存在。',
    'manifest-json-invalid': 'manifest JSON 无效、重复键或包含未知字段。',
    'manifest-schema-invalid': 'manifest schema 无效或含未知字段。',
    'manifest-source-invalid': 'manifest source 字段无效。',
    'manifest-targets-invalid': 'manifest targets 必须是非空且有序的分卷列表。',
    'manifest-target-invalid': 'manifest target 字段无效。',
    'manifest-target-duplicate': 'manifest target 路径重复。',
    'manifest-record-map-invalid': 'manifest recordMap 无效。',
    'manifest-record-map-row-invalid': 'manifest recordMap 包含无效记录或未知目标。',
    'manifest-record-duplicate': 'manifest recordMap 含重复记录。',
    'manifest-target-order-invalid': 'recordMap 未按 targets 分卷顺序连续排列。',
    'manifest-target-unused': 'manifest 含未映射记录的 target。',
    'input-file-unsafe': '输入文件不是仓库内安全的普通文件。',
    'input-file-missing': '输入文件不存在。',
    'input-file-read-race': '读取输入文件期间内容或身份发生变化。',
    'manifest-utf8-invalid': 'manifest 不是无 BOM 的有效 UTF-8。',
    'manifest-utf8-roundtrip-invalid': 'manifest UTF-8 原始字节往返失败。',
    'source-repository-mismatch': 'source 不属于当前 Git 仓库。',
    'source-commit-not-exact': 'source commit 必须是完整且精确的 commit OID。',
    'source-not-ancestor': 'source commit 不是当前 HEAD 的祖先。',
    'source-blob-oid-mismatch': 'source commit/path 对应 blob OID 与 manifest 不一致。',
    'source-object-not-blob': 'source commit/path 没有解析为 Git blob。',
    'source-blob-not-raw-buffer': 'Git 未返回 source 原始 blob 字节。',
    'source-raw-hash-mismatch': 'source 原始字节 SHA-256 与 manifest 不一致。',
    'source-git-read-failed': '无法读取或验证 source Git 对象。',
    'target-path-unsafe': 'target 路径越界、缺失或包含重解析点。',
    'target-template-not-log-v1': '所有 target 必须是有效受管 LogV1 分卷。',
    'target-template-hash-missing': '当前 LogV1 templateHash 不可定位。',
    'target-utf8-invalid': 'target 必须保持无 BOM 的 UTF-8 原始字节。',
    'target-changed-during-validation': 'target 在门禁读取与原始字节读取之间发生变化。',
    'target-document-gate-failed': 'target 未通过完整 Document Gate。',
    'records-section-not-unique': 'source 或 target 的 records H2 必须唯一。',
    'records-empty': 'source 或 target records 节至少需要一条记录。',
    'record-heading-invalid': 'source 或 target 的 records H3 格式无效。',
    'record-heading-duplicate': 'source 或 target records H3 ID 重复。',
    'record-span-invalid': '无法取得有效原始记录字节范围。',
    'source-record-map-incomplete': 'recordMap 未完整覆盖 source 的全部有序记录。',
    'source-blob-mismatch': 'source blob 身份与 manifest 不一致。',
    'target-bytes-missing': '缺少 target 原始字节。',
    'target-raw-hash-mismatch': 'target 原始字节 SHA-256 与 manifest 不一致。',
    'target-record-map-mismatch': 'target 实际 records 顺序与 recordMap 不一致。',
    'target-record-span-mismatch': 'target 记录原始字节与 source span 不一致。',
    'target-reconstruction-mismatch': 'target 原始字节无法由 source span 与 layout gaps 精确重建。',
    'target-reconstruction-hash-mismatch': '重建 target 的长度或 SHA-256 不一致。',
    'engine-snapshot-failed': '无法生成引擎快照。',
    'preview-hash-mismatch': 'previewHash 已过期或与当前 source、target、模板、引擎状态不一致。',
    'doc-transaction-path-invalid': 'adoption proof 交易路径或目标身份无效。',
    'doc-transaction-target-conflict': '至少一个 target 在 CAS 期间发生变化；整批 adoption 已拒绝。',
    'doc-transaction-journal-failed': 'adoption 交易 journal 写入失败。',
    'doc-transaction-proof-failed': 'adoption proof 写入失败；正文目标未修改。',
    'doc-transaction-proof-hash-mismatch': 'adoption proof 写入后摘要核验失败。',
    'doc-transaction-rollback-failed': '无法安全清理本次未完成的 proof；需要恢复核验。',
    'doc-transaction-proof-exists': 'adoption proof 目标已存在，拒绝覆盖。',
  };
  const message = `${messages[code] || '历史接管预览或应用失败。'}${file ? ` 文件：${file}。` : ''}${detail ? ` 详情：${detail}` : ''}`;
  const failureKind = /hash|conflict|changed|race/.test(code) ? 'conflict' : 'invalid-input';
  return {
    command: 'doc adopt-history',
    operation: 'history-adoption',
    phase,
    ok: false,
    exitCode: 1,
    code,
    failureKind,
    message,
    ...extra,
  };
}

function failureFactory(phase, message, extra = {}) {
  return {
    command: 'doc adopt-history',
    operation: 'history-adoption',
    phase,
    ok: false,
    exitCode: 1,
    code: extra.code || 'target-document-gate-failed',
    failureKind: extra.failureKind || 'invalid-target',
    message,
    ...extra,
  };
}

module.exports = { runDocAdoptHistoryCommand };
