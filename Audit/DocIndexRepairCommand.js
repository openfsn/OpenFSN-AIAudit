// @aiep managed-state-recovery-and-optional-create-plan#feature/doc-index-raw-byte-repair
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { sameDocFileIdentity } = require('./DocFileIdentity.js');
const { getMarkdownLengthGovernanceConfig, hasValidRawByteErrorLimit } = require('./DocumentGate/DocumentGateConfig.js');
const { validateManagedDocumentContent } = require('./DocumentGate/DocumentGate.js');
const { parseMarkdownDocument } = require('./DocumentGate/MarkdownDocumentParser.js');
const {
  normalizeRepoRelativePath,
  resolveManagedDocTarget,
  resolveSafeDocWriteTarget,
} = require('./DocTargetResolver.js');
const {
  buildDocOperationProof,
  createDocOperationId,
  hashRawDocumentContent,
  writeDocOperation,
} = require('./DocOperationProof.js');
const { executeDocWriteTransaction } = require('./DocSessionStore.js');
const { isEmptyTitleDiagnostic, validateTitleBodyInsertion } = require('./DocTitleBodyRepair.js');
const { readStateIndexRecoveryManifest } = require('./DocIndexRecoveryManifest.js');
const { hashStableRecoveryMaterial, verifyDocIndexRecoveryRootProof } = require('./DocIndexRecoveryOrigin.js');
const {
  inspectRecoveryDestinations,
  readRecoveryOutputBytes,
  readRecoveryProofBytes,
  renderStateIndexRecovery,
} = require('./DocIndexRecoveryRender.js');
const {
  STATE_DOC_SHARDS,
  resolveStateDocIndexHashRepairTemplate,
  projectStateDocIndexHashSpans,
  readStateDocShardReference,
  validateStateDocIndex,
} = require('./StateDocSharding.js');

const COMMAND = 'doc repair-index';
const OPERATION = 'index-repair';
const ALLOWED_DIAGNOSTICS = new Set([
  'state-index-shard-hash-mismatch',
  'state-index-entry-shard-hash-mismatch',
]);

async function runDocIndexRepairCommand(context, options = {}) {
  if (options.manifestPath) {
    const { readIdentityManifest, runIdentityRebind } = require('./DocIndexRecoveryRebind.js');
    const identity = readIdentityManifest(context, options.manifestPath);
    if (identity.handled) return runIdentityRebind(context, options, identity);
    return runStateIndexRecoveryCommand(context, options);
  }
  const apply = options.apply === true;
  const phase = apply ? 'apply' : 'preview';
  const normalized = normalizeRepoRelativePath(options.file);
  if (normalized.error) return failure(phase, 'doc-index-repair-file-invalid', normalized.error, 'invalid-input');
  const file = normalized.value;
  const templateId = resolveStateDocIndexHashRepairTemplate(file);
  if (!templateId) {
    return failure(phase, 'doc-index-repair-target-invalid', 'doc repair-index 只支持规范 LogV1、ProgressV1 或 TaskListV1 根索引。', 'invalid-target', { file });
  }
  if (apply && !String(options.previewHash || '').trim()) {
    return failure(phase, 'doc-index-repair-preview-hash-required', 'apply 必须提供最近一次预览返回的 --preview-hash。', 'invalid-input', { file });
  }

  const inspected = await inspectRepairInputs(context, file, templateId, phase);
  if (!inspected.ok) return inspected.payload;
  const {
    beforeText,
    beforeBytes,
    afterText,
    afterBytes,
    beforeHash,
    afterHash,
    previewHash,
    templateHash,
    repairs,
    shardSnapshots,
  } = inspected;
  const changedSections = changedSectionsForRepairs(repairs, templateId);

  if (!apply) {
    return {
      command: COMMAND,
      operation: OPERATION,
      phase,
      ok: true,
      file,
      template: templateId,
      applied: false,
      beforeHash,
      afterHash,
      previewHash,
      templateHash,
      changedSections,
      repairs,
      message: `已生成 ${repairs.length} 处 rawSHA 修复预览；当前未写入索引。`,
    };
  }
  if (String(options.previewHash || '') !== previewHash) {
    return failure(phase, 'doc-index-repair-preview-stale', 'previewHash 与当前索引、分片或模板基线不一致，请重新预览。', 'conflict', {
      file,
      expectedPreviewHash: previewHash,
      providedPreviewHash: String(options.previewHash || ''),
    });
  }

  const candidateGate = await validateManagedDocumentContent(context, file, afterText);
  if (!candidateGate.ok) {
    return failure(phase, 'doc-index-repair-candidate-gate-failed', '修复候选未通过完整 Document Gate，拒绝写入。', 'validation-failed', {
      file,
      diagnostics: candidateGate.diagnostics || [],
    });
  }
  const templateHashAfterGate = readTemplateHash(context, templateId);
  if (!templateHashAfterGate || templateHashAfterGate !== templateHash) {
    return failure(phase, 'doc-index-repair-template-changed', `Document Gate 校验期间 ${templateId} 模板绑定发生变化，拒绝写入。`, 'conflict', { file });
  }
  const currentIndex = readIndexSnapshot(context, file);
  if (!currentIndex.ok || !currentIndex.bytes.equals(beforeBytes)) {
    return failure(phase, 'doc-index-repair-index-changed', 'Document Gate 校验期间索引原始字节发生变化，拒绝写入。', 'conflict', { file });
  }
  const dependencies = validateRepairCommitBaseline(context, file, templateId, beforeBytes, templateHash, shardSnapshots);
  if (!dependencies.ok) return failure(phase, dependencies.code, '索引、分片或模板基线在候选校验后发生变化，拒绝写入。', 'conflict', { file, shard: dependencies.shard || '' });

  const hostRoot = path.resolve(String(context.hostRoot || ''));
  if (!hostRoot || !context.hostRoot) {
    return failure(phase, 'doc-index-repair-host-root-missing', '无法解析 doc-op proof 的宿主根目录，拒绝写入。', 'invalid-target', { file });
  }
  const opId = createDocOperationId();
  const inputHash = hashStableRecoveryMaterial({ file, operation: OPERATION, previewHash });
  const operationProof = {
    opId,
    operation: 'doc.update.apply',
    phase: 'apply',
    file,
    template: templateId,
    templateHash,
    beforeHash,
    afterHash,
    inputHash,
    previewHash,
    sessionId: '',
    changedSections,
    changedRangeHint: `${changedSections.join('/')}:rawSHA256:${repairs.length}`,
    reason: `doc repair-index 对规范 ${templateId} 根索引执行受限 rawSHA 修复`,
    command: { subcommand: 'repair-index', file, apply: true, previewHash, repairCount: repairs.length },
    repairs,
  };
  const transaction = executeDocWriteTransaction({
    repoRoot: context.root,
    hostRoot,
    operation: 'doc.update',
    file,
    beforeText,
    afterText,
    proofFile: `.openfsn/aiaudit/doc-ops/${opId}.json`,
    beforeCommit() { return validateRepairCommitBaseline(context, file, templateId, beforeBytes, templateHash, shardSnapshots); },
    afterTargetWrite() { return validateRepairCommitBaseline(context, file, templateId, afterBytes, templateHash, shardSnapshots); },
    writeProof(publicationOptions) { writeDocOperation(hostRoot, opId, operationProof, publicationOptions); },
  });
  if (!transaction.ok) {
    const recoveryRequired = transaction.recoveryRequired === true;
    const recoveryMessage = recoveryRequired
      ? `候选或外部索引字节可能仍保留，需要恢复核验。${transaction.journalId ? `journalId=${transaction.journalId}。` : ''}`
      : '索引事务失败；请核验当前索引、proof 与 journal 状态。';
    return failure(phase, transaction.code || 'doc-index-repair-transaction-failed', `索引事务失败；${recoveryMessage}`, 'write-failed', {
      file,
      causeCode: transaction.causeCode || '',
      recoveryRequired,
      ...(transaction.journalId ? { journalId: transaction.journalId } : {}),
    });
  }
  return {
    command: COMMAND,
    operation: OPERATION,
    phase,
    ok: true,
    file,
    template: templateId,
    applied: true,
    beforeHash,
    afterHash,
    previewHash,
    templateHash,
    changedSections,
    opId,
    repairs,
    message: `已应用 ${repairs.length} 处 rawSHA 修复并写入 doc.update.apply proof。`,
  };
}

const RECOVERY_ALLOWED_DIAGNOSTICS = new Set([
  'title-regexp',
  'state-index-role-count',
  'state-index-role-missing',
  'state-index-recent-limit',
  'state-index-unstructured-entry',
  'state-index-entry-source-missing',
  'state-index-current-shard-count',
  'appendix-guidance-mismatch',
]);
const LOG_RECOVERY_ADDITIONAL_DIAGNOSTICS = new Set([
  'state-index-entry-detail-forbidden',
  'state-index-entry-type-missing',
  'state-index-entry-summary-missing',
  'state-index-entry-summary-too-long',
]);

async function runStateIndexRecoveryCommand(context, options = {}) {
  const phase = options.apply === true ? 'apply' : 'preview';
  if (phase === 'apply' && !String(options.previewHash || '').trim()) {
    return failure(phase, 'doc-index-recovery-preview-hash-required', 'apply 必须提供最近一次预览返回的 --preview-hash。', 'invalid-input');
  }
  const inspected = await inspectStateIndexRecovery(context, options, phase);
  if (!inspected.ok) return inspected.payload;
  const targets = recoveryTargetSummaries(inspected.rendered.targets);
  if (phase === 'preview') {
    return {
      command: COMMAND,
      operation: OPERATION,
      phase,
      ok: true,
      file: inspected.file,
      template: inspected.templateId,
      applied: false,
      beforeHash: targets[0].beforeHash,
      afterHash: targets[0].afterHash,
      previewHash: inspected.previewHash,
      manifestRawSha256: inspected.manifest.manifestRawSha256,
      diagnostics: inspected.sourceDiagnostics,
      targets,
      message: `已生成 ${targets.length} 个文档目标的受管恢复预览；当前未写入索引、分片或 doc-op proof。`,
    };
  }
  if (String(options.previewHash || '') !== inspected.previewHash) {
    return failure(phase, 'doc-index-recovery-preview-stale', 'previewHash 与当前索引、来源、模板或分片目标状态不一致，请重新预览。', 'conflict', {
      file: inspected.file,
      expectedPreviewHash: inspected.previewHash,
      providedPreviewHash: String(options.previewHash || ''),
    });
  }
  const hostRoot = path.resolve(String(context.hostRoot || ''));
  if (!context.hostRoot || !hostRoot) return failure(phase, 'doc-index-recovery-host-root-missing', '无法解析 doc-op proof 的宿主根目录，拒绝恢复。', 'invalid-target', { file: inspected.file });
  const proofs = buildRecoveryProofs(context, inspected, options);
  if (!proofs.ok) return failure(phase, proofs.code, '无法按既有 DocOperationProof 格式定稿完整恢复证明，拒绝写入。', 'validation-failed', { file: inspected.file });
  const transaction = executeDocWriteTransaction({
    repoRoot: context.root,
    hostRoot,
    operation: 'doc.index.recovery.apply',
    rootOpId: proofs.rootOpId,
    batch: {
      parents: inspected.parents,
      writes: inspected.rendered.targets.map((target) => ({
        file: target.file,
        operation: target.operation === 'doc.create.apply' ? 'doc.create' : 'doc.update',
        beforeBytes: target.beforeBytes,
        afterBytes: target.afterBytes,
      })),
      proofs: proofs.entries.map((entry) => ({
        file: entry.file,
        operation: 'doc.operation-proof.write',
        opId: entry.opId,
        beforeBytes: null,
        afterBytes: entry.bytes,
      })),
    },
  });
  if (!transaction.ok) {
    const recoveryRequired = transaction.recoveryRequired === true;
    return failure(phase, transaction.code || 'doc-index-recovery-transaction-failed',
      recoveryRequired ? '整组恢复事务需要 journal 恢复；请先运行 doc diagnose 或 audit 触发安全恢复。' : '整组恢复事务未完成，当前目标与 proof 已按事务结果保留。',
      'write-failed', {
        file: inspected.file,
        opId: proofs.rootOpId,
        causeCode: transaction.causeCode || '',
        recoveryRequired,
        ...(transaction.journalId ? { journalId: transaction.journalId } : {}),
      });
  }
  const verified = await verifyStateIndexRecoveryAfterApply(context, inspected, proofs);
  if (!verified.ok) {
    return failure(phase, verified.code || 'doc-index-recovery-post-apply-invalid', '恢复事务已写入，但独立来源、候选 Gate 或 raw 字节复验失败；保留现场供 journal 与审计复核。', 'validation-failed', {
      file: inspected.file,
      opId: proofs.rootOpId,
      applied: true,
      recoveryRequired: true,
      diagnostics: verified.diagnostics || [],
    });
  }
  return {
    command: COMMAND,
    operation: OPERATION,
    phase,
    ok: true,
    file: inspected.file,
    template: inspected.templateId,
    applied: true,
    beforeHash: targets[0].beforeHash,
    afterHash: targets[0].afterHash,
    previewHash: inspected.previewHash,
    manifestRawSha256: inspected.manifest.manifestRawSha256,
    opId: proofs.rootOpId,
    targets,
    message: `已恢复 ${targets.length} 个文档目标，完成来源胶囊、全部成员 proof 与候选 Gate 的独立复验。`,
  };
}

async function inspectStateIndexRecovery(context, options, phase) {
  const normalized = normalizeRepoRelativePath(options.file);
  if (normalized.error) return { ok: false, payload: failure(phase, 'doc-index-recovery-file-invalid', normalized.error, 'invalid-input') };
  const file = normalized.value;
  const templateId = Object.entries(STATE_DOC_SHARDS)
    .find(([template, config]) => ['LogV1', 'ProgressV1', 'TaskListV1'].includes(template) && config.indexPath === file)?.[0];
  if (!templateId) return { ok: false, payload: failure(phase, 'doc-index-recovery-target-invalid', 'manifest 恢复只支持规范 LogV1、ProgressV1 或 TaskListV1 根索引。', 'invalid-target', { file }) };
  const first = readIndexSnapshot(context, file);
  if (!first.ok) return { ok: false, payload: failure(phase, first.code, first.message, 'invalid-target', { file }) };
  const managed = await resolveManagedDocTarget({ context, file, mode: 'read' });
  if (!managed.managed || managed.classification !== 'invalid-managed' || managed.template !== templateId) {
    return { ok: false, payload: failure(phase, 'doc-index-recovery-target-not-invalid-managed', '目标必须是规范 LogV1、ProgressV1 或 TaskListV1 且处于 invalid-managed 状态；不得把有效文档或其他模板交给结构恢复。', 'invalid-target', { file, target: summarizeTarget(managed) }) };
  }
  const failures = (managed.diagnostics || []).filter((item) => item.level !== 'warning');
  const diagnosticCodes = failures.map(targetDiagnosticCode);
  if (failures.length === 0 || diagnosticCodes.some((code) => !RECOVERY_ALLOWED_DIAGNOSTICS.has(code)
    && !(templateId === 'LogV1' && LOG_RECOVERY_ADDITIONAL_DIAGNOSTICS.has(code)))) {
    return { ok: false, payload: failure(phase, 'doc-index-recovery-diagnostics-not-allowlisted', '当前根索引包含恢复诊断闭集以外的真实错误，拒绝迁移。', 'invalid-target', { file, diagnostics: failures }) };
  }
  const stable = readIndexSnapshot(context, file);
  if (!stable.ok || !stable.bytes.equals(first.bytes)) {
    return { ok: false, payload: failure(phase, 'doc-index-recovery-index-unstable', '读取受管目标期间索引原始字节发生变化，拒绝恢复。', 'conflict', { file }) };
  }
  const templateHash = String(context?.config?._templateBindings?.byId?.[templateId]?.templateHash || '');
  if (!templateHash) return { ok: false, payload: failure(phase, 'doc-index-recovery-template-hash-missing', '目标模板绑定缺少 templateHash，拒绝恢复。', 'invalid-target', { file, template: templateId }) };
  const manifest = readStateIndexRecoveryManifest(context, options.manifestPath, file, templateId, first.bytes);
  if (!manifest.ok) return { ok: false, payload: failure(phase, manifest.code, 'manifest 或其原始来源映射无法验证，拒绝恢复。', 'invalid-input', { file, causeCode: manifest.causeCode || '', diagnostics: [{ id: manifest.code }] }) };
  const rendered = await renderStateIndexRecovery(context, {
    targetPath: file,
    templateId,
    targetBytes: first.bytes,
    recordMap: manifest.manifest.recordMap,
    records: manifest.records,
    prefixSpan: manifest.prefixSpan,
    prefixBytes: manifest.prefixBytes,
    manifestRawSha256: manifest.manifestRawSha256,
    recoveryAt: manifest.manifest.recoveryAt || '',
  });
  if (!rendered.ok) return { ok: false, payload: failure(phase, rendered.code, '完整 H3 记录迁移或候选模板 Gate 验证失败，拒绝恢复。', 'validation-failed', { file, diagnostics: rendered.diagnostics || [] }) };
  const destinations = inspectRecoveryDestinations(context.root, rendered.targets.slice(1).map((target) => target.file), file);
  if (!destinations.ok) return { ok: false, payload: failure(phase, destinations.code, '恢复目标路径存在占用、链接或非普通目录，拒绝覆盖。', 'invalid-target', { file, causeCode: destinations.causeCode || '' }) };
  const current = readIndexSnapshot(context, file);
  if (!current.ok || !current.bytes.equals(first.bytes)) return { ok: false, payload: failure(phase, 'doc-index-recovery-index-unstable', '候选校验期间索引原始字节发生变化，拒绝恢复。', 'conflict', { file }) };
  const templateHashAfterGate = String(context?.config?._templateBindings?.byId?.[templateId]?.templateHash || '');
  if (templateHashAfterGate !== templateHash) return { ok: false, payload: failure(phase, 'doc-index-recovery-template-changed', '候选校验期间模板绑定发生变化，拒绝恢复。', 'conflict', { file }) };
  const sourceDiagnostics = failures.map((item) => ({ id: String(item.id || ''), level: String(item.level || 'failure'), message: String(item.message || '') }));
  const previewHash = hashStableRecoveryMaterial({
    schema: 'DocIndexRecoveryPreviewV1', file, templateId, templateHash,
    indexRawSha256: hashBytes(first.bytes), manifestRawSha256: manifest.manifestRawSha256,
    sourceDiagnostics: sourceDiagnostics.map((item) => item.id).sort(),
    sourceBuffers: manifest.sourceBuffers.map((bytes) => ({ rawSha256: hashBytes(bytes), byteLength: bytes.length })),
    recordMap: manifest.manifest.recordMap,
    targets: recoveryTargetSummaries(rendered.targets),
    directoryStates: destinations.parents,
  });
  return {
    ok: true, file, templateId, beforeBytes: first.bytes, managed, templateHash, manifest, rendered,
    sourceDiagnostics, parents: destinations.parents, previewHash,
  };
}

function buildRecoveryProofs(context, inspected, options) {
  const rootOpId = createDocOperationId();
  const memberIds = inspected.rendered.targets.map(() => createDocOperationId());
  if (new Set([rootOpId, ...memberIds]).size !== 1 + memberIds.length) return { ok: false, code: 'recovery-proof-id-duplicate' };
  const rootProofFile = `.openfsn/aiaudit/doc-ops/${rootOpId}.json`;
  const targets = inspected.rendered.targets.map((target, index) => ({
    file: target.file,
    operation: target.operation,
    beforeHash: target.beforeHash,
    afterHash: target.afterHash,
    proofFile: `.openfsn/aiaudit/doc-ops/${memberIds[index]}.json`,
    memberOpId: memberIds[index],
    created: target.operation === 'doc.create.apply',
  }));
  const sourceInputHash = hashStableRecoveryMaterial({
    schema: 'DocIndexRecoveryProofV1', file: inspected.file, template: inspected.templateId,
    previewHash: inspected.previewHash, manifestRawSha256: inspected.manifest.manifestRawSha256,
  });
  const entries = inspected.rendered.targets.map((target, index) => {
    const recentSection = { LogV1: 'records', ProgressV1: 'itemStatus', TaskListV1: 'tasks' }[inspected.templateId];
    const sections = target.file === inspected.file
      ? [recentSection, 'shardingPolicy']
      : [recentSection];
    const payload = buildDocOperationProof({
      opId: memberIds[index],
      operation: target.operation,
      phase: 'apply',
      file: target.file,
      template: inspected.templateId,
      templateHash: inspected.templateHash,
      beforeHash: target.beforeHash,
      afterHash: target.afterHash,
      inputHash: sourceInputHash,
      previewHash: inspected.previewHash,
      sessionId: '',
      changedRangeHint: `${sections.join('/')}:recovery:${inspected.manifest.records.length}`,
      reason: '受管 LogV1/ProgressV1/TaskListV1 索引恢复，逐字节迁移完整 H3 工作项。',
      command: { subcommand: 'repair-index', file: inspected.file, targetFile: target.file, apply: true, previewHash: inspected.previewHash },
      changedSections: sections,
      recoveryRootOpId: rootOpId,
      targetOrdinal: index,
    });
    return { opId: memberIds[index], file: targets[index].proofFile, payload, bytes: Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8') };
  });
  const rootPayload = buildDocOperationProof({
    opId: rootOpId,
    operation: 'doc.index.recovery.apply',
    phase: 'apply',
    file: '',
    template: inspected.templateId,
    templateHash: inspected.templateHash,
    beforeHash: targets[0].beforeHash,
    afterHash: targets[0].afterHash,
    inputHash: sourceInputHash,
    previewHash: inspected.previewHash,
    sessionId: '',
    changedRangeHint: `${targets.length}:完整记录迁移`,
    reason: '使用显式原始字节跨度恢复受管索引并新建合法状态分片。',
    command: { subcommand: 'repair-index', file: inspected.file, apply: true, manifest: options.manifestPath, previewHash: inspected.previewHash },
    recoverySchema: 'DocIndexRecoveryProofV1',
    indexFile: inspected.file,
    manifestRawSha256: inspected.manifest.manifestRawSha256,
    sourceCapsule: inspected.rendered.sourceCapsule,
    sources: inspected.manifest.manifest.sources,
    recordMap: inspected.manifest.manifest.recordMap,
    targets,
    gitProvenance: false,
  });
  const rootBytes = Buffer.from(`${JSON.stringify(rootPayload, null, 2)}\n`, 'utf8');
  return { ok: true, rootOpId, rootProofFile, rootPayload, rootBytes, entries: [...entries, { opId: rootOpId, file: rootProofFile, payload: rootPayload, bytes: rootBytes }] };
}

async function verifyStateIndexRecoveryAfterApply(context, inspected, proofs) {
  const diagnostics = [];
  for (const target of inspected.rendered.targets) {
    const live = readRecoveryOutputBytes(context.root, target.file);
    if (!live.ok || !live.bytes.equals(target.afterBytes)) {
      return { ok: false, code: 'recovery-output-bytes-mismatch', diagnostics: [{ id: live.code || 'recovery-output-bytes-mismatch', file: target.file }] };
    }
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(live.bytes);
    } catch { return { ok: false, code: 'recovery-output-encoding-invalid', diagnostics: [{ id: 'recovery-output-encoding-invalid', file: target.file }] }; }
    if (!Buffer.from(text, 'utf8').equals(live.bytes)) return { ok: false, code: 'recovery-output-encoding-invalid', diagnostics: [{ id: 'recovery-output-encoding-invalid', file: target.file }] };
    const gate = await validateManagedDocumentContent(context, target.file, text);
    if (!gate.ok) diagnostics.push(...(gate.diagnostics || []));
  }
  for (const proof of proofs.entries) {
    const live = readRecoveryProofBytes(context.root, proof.file);
    if (!live.ok || !live.bytes.equals(proof.bytes)) return { ok: false, code: 'recovery-proof-bytes-mismatch', diagnostics: [{ id: live.code || 'recovery-proof-bytes-mismatch', file: proof.file }] };
  }
  const origin = verifyDocIndexRecoveryRootProof(proofs.rootPayload, context.root);
  if (!origin.ok) return { ok: false, code: 'recovery-root-origin-revalidation-failed', diagnostics: [{ id: origin.code, causeCode: origin.causeCode || '' }] };
  return diagnostics.length ? { ok: false, code: 'recovery-output-gate-failed', diagnostics } : { ok: true };
}

function recoveryTargetSummaries(targets) {
  return targets.map(({ file, operation, beforeHash, afterHash }) => ({ file, operation, beforeHash, afterHash }));
}

function canRepairIndexTitle(target, file, section = '') {
  if (String(section).trim() || !target?.managed || target.template !== 'ProgressV1'
    || file !== STATE_DOC_SHARDS.ProgressV1.indexPath || target.normalizedPath !== file) return false;
  const failures = (target.diagnostics || []).filter((item) => (item.level || 'failure') === 'failure');
  return failures.filter(isEmptyTitleDiagnostic).length === 1
    && failures.some((item) => ALLOWED_DIAGNOSTICS.has(targetDiagnosticCode(item)))
    && failures.every((item) => isEmptyTitleDiagnostic(item) || ALLOWED_DIAGNOSTICS.has(targetDiagnosticCode(item)));
}

async function inspectIndexTitleRepairCandidate(context, file, body) {
  const result = await inspectRepairInputs(context, file, 'ProgressV1', 'preview', { titleBody: body });
  return result.ok ? { ...result, changedSections: ['title', ...changedSectionsForRepairs(result.repairs, 'ProgressV1')] } : result;
}

async function inspectRepairInputs(context, file, templateId, phase, options = {}) {
  const firstSnapshot = readIndexSnapshot(context, file);
  if (!firstSnapshot.ok) return { ok: false, payload: failure(phase, firstSnapshot.code, firstSnapshot.message, 'invalid-target', { file }) };
  const target = await resolveManagedDocTarget({ context, file, mode: 'read' });
  if (options.titleBody !== undefined && !canRepairIndexTitle(target, file)) {
    return { ok: false, payload: failure(phase, 'doc-update-title-index-target-invalid', '联合修复仅接受规范根进度索引的一项摘要缺失与原有HASH失鲜。', 'invalid-target', { file }) };
  }
  if (!target.managed || target.template !== templateId || target.classification !== 'invalid-managed') {
    return {
      ok: false,
      payload: failure(phase, 'doc-index-repair-target-not-invalid-log-index', `目标必须是唯一规范且当前仅因 rawSHA 不匹配而无效的 ${templateId} 根索引。`, 'invalid-target', {
        file,
        target: summarizeTarget(target),
      }),
    };
  }
  const secondSnapshot = readIndexSnapshot(context, file);
  if (!secondSnapshot.ok || !secondSnapshot.bytes.equals(firstSnapshot.bytes)) {
    return { ok: false, payload: failure(phase, 'doc-index-repair-index-unstable', '解析受管目标期间索引原始字节发生变化，拒绝修复。', 'conflict', { file }) };
  }

  const beforeText = firstSnapshot.text;
  const parsed = await parseMarkdownDocument(beforeText);
  const problems = validateStateDocIndex({
    repoRoot: context.root,
    indexFile: firstSnapshot.safe.absolute,
    templateId,
    document: parsed,
    gateConfig: context.config,
  });
  const blockingTargetDiagnostics = (target.diagnostics || []).filter((item) => item.level !== 'warning');
  const targetCodes = blockingTargetDiagnostics
    .filter((item) => options.titleBody === undefined || !isEmptyTitleDiagnostic(item)).map(targetDiagnosticCode).sort();
  const problemCodes = problems.map((item) => item.code).sort();
  if (problems.length === 0 || problems.some((item) => !ALLOWED_DIAGNOSTICS.has(item.code))
    || targetCodes.some((code) => !ALLOWED_DIAGNOSTICS.has(code))
    || !sameStringArray(targetCodes, problemCodes)) {
    return {
      ok: false,
      payload: failure(phase, 'doc-index-repair-diagnostics-not-allowlisted', '索引诊断超出 rawSHA mismatch 专用 allowlist，拒绝修复。', 'invalid-target', {
        file,
        diagnostics: problems,
        targetDiagnostics: blockingTargetDiagnostics,
      }),
    };
  }

  const projection = projectStateDocIndexHashSpans({
    repoRoot: context.root,
    indexFile: firstSnapshot.safe.absolute,
    templateId,
    rawContent: beforeText,
    document: parsed,
  });
  if (!projection.ok) {
    return { ok: false, payload: failure(phase, 'doc-index-repair-span-projection-failed', projection.message, 'invalid-target', { file, diagnosticCode: projection.code }) };
  }

  const patches = [];
  const shardSnapshots = [];
  for (const span of projection.spans) {
    if (beforeText.slice(span.start, span.end) !== span.sourceHash || span.end - span.start !== 64) {
      return { ok: false, payload: failure(phase, 'doc-index-repair-span-stale', 'rawSHA span 与当前原始文档字节不一致，拒绝修复。', 'conflict', { file, line: span.line }) };
    }
    const inspected = readStateDocShardReference({
      repoRoot: context.root,
      indexFile: firstSnapshot.safe.absolute,
      templateId,
      reference: { path: span.path, hash: span.expectedHash },
      gateConfig: context.config,
      kind: span.kind,
    });
    if (!inspected.ok) {
      return { ok: false, payload: failure(phase, 'doc-index-repair-shard-invalid', inspected.diagnostic.message, 'invalid-target', {
        file,
        diagnosticCode: inspected.diagnostic.code,
        line: span.line,
        shard: span.path,
      }) };
    }
    shardSnapshots.push({
      path: span.path,
      kind: span.kind,
      expectedHash: span.expectedHash,
      actualHash: inspected.actualHash,
      bytes: inspected.bytes,
      identity: inspected.identity,
    });
    if (inspected.actualHash === span.expectedHash) continue;
    patches.push({ ...span, beforeRawSHA256: span.sourceHash, afterRawSHA256: inspected.actualHash });
  }

  const expectedMismatchCount = problems.length;
  const currentMismatchCount = problems.filter((item) => item.code === 'state-index-shard-hash-mismatch').length;
  const recordMismatchCount = problems.filter((item) => item.code === 'state-index-entry-shard-hash-mismatch').length;
  const countReferences = (kind) => patches.filter((item) => item.kind === kind)
    .reduce((count, item) => count + (item.referenceCount || 1), 0);
  const currentReferenceCount = countReferences('currentShard');
  const recordReferenceCount = countReferences('record');
  if (currentReferenceCount + recordReferenceCount !== expectedMismatchCount
    || currentReferenceCount !== currentMismatchCount || recordReferenceCount !== recordMismatchCount) {
    return { ok: false, payload: failure(phase, 'doc-index-repair-reference-count-mismatch', 'rawSHA mismatch 诊断数与经 parser 投影并复核的修复范围不一致。', 'invalid-target', { file }) };
  }

  let afterText = beforeText;
  for (const patch of [...patches].sort((left, right) => right.start - left.start)) {
    afterText = `${afterText.slice(0, patch.start)}${patch.afterRawSHA256}${afterText.slice(patch.end)}`;
  }
  if (options.titleBody !== undefined) {
    const title = await validateTitleBodyInsertion(afterText, options.titleBody);
    if (!title.ok) return { ok: false, payload: failure(phase, title.code, title.message, 'invalid-input', { file }) };
    afterText = options.titleBody;
  }
  const afterBytes = Buffer.from(afterText, 'utf8');
  const lengthGovernance = getMarkdownLengthGovernanceConfig(context.config);
  if (afterBytes.toString('utf8') !== afterText) {
    return { ok: false, payload: failure(phase, 'doc-index-repair-candidate-encoding-invalid', '修复候选不能无损往返 UTF-8 编码，拒绝写入。', 'validation-failed', { file }) };
  }
  if (lengthGovernance.enabled && hasValidRawByteErrorLimit(lengthGovernance)
    && afterBytes.length > lengthGovernance.rawByteError) {
    return { ok: false, payload: failure(phase, 'doc-index-repair-candidate-too-large', '修复候选超过受管文档原始字节 failure 容量。', 'validation-failed', { file, candidateBytes: afterBytes.length }) };
  }
  const templateHash = readTemplateHash(context, templateId);
  if (!templateHash) {
    return { ok: false, payload: failure(phase, 'doc-index-repair-template-hash-missing', `${templateId} 当前模板绑定缺少 templateHash，拒绝修复。`, 'invalid-target', { file }) };
  }
  const candidateGate = await validateManagedDocumentContent(context, file, afterText);
  if (!candidateGate.ok) {
    return { ok: false, payload: failure(phase, 'doc-index-repair-candidate-gate-failed', '修复候选未通过完整 Document Gate，拒绝写入。', 'validation-failed', { file, diagnostics: candidateGate.diagnostics || [] }) };
  }
  const currentIndex = readIndexSnapshot(context, file);
  if (!currentIndex.ok || !currentIndex.bytes.equals(firstSnapshot.bytes)) {
    return { ok: false, payload: failure(phase, 'doc-index-repair-index-unstable', '候选校验期间索引原始字节发生变化，拒绝修复。', 'conflict', { file }) };
  }
  const currentTemplateHash = readTemplateHash(context, templateId);
  if (currentTemplateHash !== templateHash) {
    return { ok: false, payload: failure(phase, 'doc-index-repair-template-changed', `候选校验期间 ${templateId} 模板绑定发生变化，拒绝修复。`, 'conflict', { file }) };
  }
  const dependencies = validateRepairCommitBaseline(context, file, templateId, firstSnapshot.bytes, templateHash, shardSnapshots);
  if (!dependencies.ok) return { ok: false, payload: failure(phase, dependencies.code, '索引、分片或模板基线在候选校验期间发生变化，拒绝修复。', 'conflict', { file, shard: dependencies.shard || '' }) };

  const previewHash = hashStableRecoveryMaterial({
    schema: 'DocIndexRepairPreviewV1',
    file,
    template: templateId,
    templateHash,
    indexRawHash: hashBytes(firstSnapshot.bytes),
    shardRawHashes: shardSnapshots.map((item) => ({ path: item.path, rawHash: hashBytes(item.bytes), identity: item.identity })),
    patches: patches.map(({ kind, entryIndex, line, start, end, path: shardPath, beforeRawSHA256, afterRawSHA256, referenceCount }) => ({
      kind, entryIndex, line, start, end, path: shardPath, beforeRawSHA256, afterRawSHA256,
      ...(referenceCount > 1 ? { referenceCount } : {}),
    })),
    afterRawHash: hashBytes(afterBytes),
  });
  const repairs = patches.map(({ kind, entryIndex, line, start, end, path: shardPath, beforeRawSHA256, afterRawSHA256, referenceCount }) => ({
    kind,
    ...(entryIndex == null ? {} : { entryIndex }),
    line,
    path: shardPath,
    beforeRawSHA256,
    afterRawSHA256,
    span: { start, end },
    ...(referenceCount > 1 ? { referenceCount } : {}),
  }));
  return {
    ok: true,
    beforeText,
    beforeBytes: firstSnapshot.bytes,
    afterText,
    afterBytes,
    beforeHash: hashRawDocumentContent(firstSnapshot.bytes),
    afterHash: hashRawDocumentContent(afterBytes),
    previewHash,
    templateHash,
    repairs,
    shardSnapshots,
  };
}

function validateRepairCommitBaseline(context, file, templateId, expectedIndexBytes, templateHash, shardSnapshots) {
  const index = readIndexSnapshot(context, file);
  if (!index.ok || !index.bytes.equals(expectedIndexBytes)) return { ok: false, code: 'doc-index-repair-index-changed' };
  return validateIndexRepairSources(context, index.safe.absolute, templateId, templateHash, shardSnapshots);
}

function validateIndexRepairSources(context, indexFile, templateId, templateHash, shardSnapshots) {
  if (readTemplateHash(context, templateId) !== templateHash) return { ok: false, code: 'doc-index-repair-template-changed' };
  for (const snapshot of shardSnapshots) {
    const current = readStateDocShardReference({
      repoRoot: context.root, indexFile, templateId,
      reference: { path: snapshot.path, hash: snapshot.expectedHash },
      gateConfig: context.config, kind: snapshot.kind,
    });
    if (!current.ok || current.actualHash !== snapshot.actualHash || !current.bytes.equals(snapshot.bytes)
        || JSON.stringify(current.identity) !== JSON.stringify(snapshot.identity)) {
      return { ok: false, code: 'doc-index-repair-shard-changed', shard: snapshot.path };
    }
  }
  return { ok: true };
}

function readIndexSnapshot(context, file) {
  const safe = resolveSafeDocWriteTarget({ root: context.root, file, create: false });
  if (!safe.ok) return { ok: false, code: 'doc-index-repair-index-unsafe', message: `索引路径不安全或不可读（${safe.code}）。` };
  try {
    const beforeStat = fs.lstatSync(safe.absolute);
    if (!beforeStat.isFile() || beforeStat.isSymbolicLink()) {
      return { ok: false, code: 'doc-index-repair-index-unsafe', message: '索引必须是仓库内普通文件。' };
    }
    const lengthGovernance = getMarkdownLengthGovernanceConfig(context.config);
    if (lengthGovernance.enabled && hasValidRawByteErrorLimit(lengthGovernance)
      && beforeStat.size > lengthGovernance.rawByteError) {
      return { ok: false, code: 'doc-index-repair-index-too-large', message: '索引原始字节数已超过受管文档 failure 容量。' };
    }
    const descriptor = fs.openSync(safe.absolute, fs.constants.O_RDONLY);
    let bytes;
    let descriptorStat;
    let descriptorAfterStat;
    try {
      descriptorStat = fs.fstatSync(descriptor);
      if (!descriptorStat.isFile()) return { ok: false, code: 'doc-index-repair-index-unsafe', message: '索引读取目标不是普通文件。' };
      bytes = fs.readFileSync(descriptor);
      descriptorAfterStat = fs.fstatSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    const afterStat = fs.lstatSync(safe.absolute);
    if (!afterStat.isFile() || afterStat.isSymbolicLink()
      || !sameDocFileIdentity(beforeStat, afterStat)
      || !sameDocFileIdentity(descriptorStat, descriptorAfterStat)
      || !sameDocFileIdentity(descriptorAfterStat, afterStat, { crossStatApis: true })
      || descriptorStat.size !== bytes.length) {
      return { ok: false, code: 'doc-index-repair-index-unstable', message: '读取期间索引路径或原始字节发生变化。' };
    }
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return { ok: false, code: 'doc-index-repair-index-encoding-invalid', message: '索引不是有效 UTF-8，拒绝修复。' };
    }
    if (!Buffer.from(text, 'utf8').equals(bytes)) {
      return { ok: false, code: 'doc-index-repair-index-encoding-invalid', message: '索引 UTF-8 字节不能无损往返，拒绝修复。' };
    }
    return { ok: true, safe, bytes, text };
  } catch (error) {
    return { ok: false, code: 'doc-index-repair-index-unreadable', message: `索引无法按普通文件读取（${error.code || error.message}）。` };
  }
}

function targetDiagnosticCode(diagnostic) {
  const id = String(diagnostic?.id || '');
  const prefix = 'doc-target.document-gate.';
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

function readTemplateHash(context, templateId) {
  return String(context?.config?._templateBindings?.byId?.[templateId]?.templateHash || '');
}

function sameStringArray(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function changedSectionsForRepairs(repairs, templateId) {
  const sectionByKind = { currentShard: 'shardingPolicy', record: STATE_DOC_SHARDS[templateId].recentEntriesSection };
  return [...new Set(repairs.map((repair) => sectionByKind[repair.kind]).filter(Boolean))];
}

function hashBytes(bytes) {
  return `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
}

function summarizeTarget(target) {
  return {
    managed: target.managed === true,
    valid: target.valid === true,
    template: String(target.template || ''),
    classification: String(target.classification || ''),
  };
}

function failure(phase, code, message, failureKind, extra = {}) {
  return {
    command: COMMAND,
    operation: OPERATION,
    phase,
    ok: false,
    code,
    message,
    failureKind,
    exitCode: 2,
    ...extra,
  };
}

module.exports = {
  runDocIndexRepairCommand,
  canRepairIndexTitle,
  inspectIndexTitleRepairCandidate,
  validateIndexRepairSources,
};
