// @aiep engineering-quality-evidence-closed-loop-plan#feature/plan-ready-state-index
const fs = require('fs');
const path = require('path');
const { getDocumentGateConfig, getMarkdownLengthGovernanceConfig } = require('./DocumentGate/DocumentGateConfig.js');
const { validateManagedDocumentContent } = require('./DocumentGate/DocumentGate.js');
const { resolveAcceptanceCommand, listAcceptanceCommandTargetFiles } = require('./Acceptance/AcceptanceProofRunner.js');
const { readAcceptanceProof } = require('./Acceptance/AcceptanceProofStore.js');
const { verifyAcceptanceProofAndCaptureDelta, verifyAcceptanceProofsAndCaptureDeltas } = require('./Acceptance/AcceptanceProofFreshness.js');
const { withAcceptanceEvidenceDecodeScope } = require('./Acceptance/AcceptanceEvidenceDecodeScope.js');
const { executeDocWriteTransaction } = require('./DocSessionStore.js');
const { withDocWriteLock } = require('./DocManagedWriteLock.js');
const { createDocOperationId, writeDocOperation } = require('./DocOperationProof.js');
const {
  buildCloseoutReceipt,
  decodePlanContent,
  hashPlanContent,
  prepareCloseoutReceiptPersistence,
  persistCloseoutReceipt,
  readCloseoutReceipt,
  validateCloseoutReceiptHistory,
  validateCloseoutReceipt,
} = require('./Acceptance/AcceptanceCloseoutReceipt.js');
const { commandInvokesTest } = require('./Rules/PlanAcceptanceRules.js');
const { parseMarkdownDocument } = require('./DocumentGate/MarkdownDocumentParser.js');
const { lossRecoveryAnchor, getAcceptanceObligations, collectAcceptanceRetirementDependencies } = require('./Acceptance/AcceptanceObligations.js');
const { prepareCoveredHistoryPruning } = require('./Acceptance/AcceptanceHistoryPruning.js');
const { validateReacceptanceCloseout, verifyReacceptanceBatchDependencies,
  captureReacceptanceTransactionDependencies } = require('./Acceptance/AcceptanceReacceptanceBatch.js');
const { createCloseoutProposal } = require('./Acceptance/AcceptanceCloseoutProposal.js');
const MAX_CLOSEOUT_PROOFS = 16;

// @aiep engineering-quality-evidence-closed-loop-plan#feature/versioned-integration-acceptance
async function runDocCloseoutLocked(context, options, support) {
  const {
    normalizeRepoRelativePath,
    closeoutFailure,
    successPayload,
    findSectionBoundsInMarkdown,
    readFrontMatterValue,
    validateCloseoutFields,
    buildAcceptanceRecord,
    removeReceiptEvidenceLine,
    findReceiptEvidence,
    findCommandReceiptEvidence,
    upsertAcceptanceRecordsSection,
    replaceCurrentStatus,
    resolveDocOpHostRoot,
    buildCloseoutDocOperation,
  } = support;
  const normalizedFile = normalizeRepoRelativePath(options.file, '--file');
  if (normalizedFile.error) return closeoutFailure('failed', 'E_CLOSEOUT_PLAN_PATH', normalizedFile.error);
  const file = normalizedFile.value;
  const rawProofRefs = String(options.proofRef || '').trim();
  const proofRefs = rawProofRefs.split(',').map((item) => item.trim());
  if (proofRefs.some((item) => !item) || new Set(proofRefs).size !== proofRefs.length) {
    return closeoutFailure('failed', 'E_CLOSEOUT_PROOF_SET_INVALID', '--proof 必须是逗号分隔且不重复的 repo-relative ProofV1 路径集合。');
  }
  if (proofRefs.length > MAX_CLOSEOUT_PROOFS) {
    return closeoutFailure('failed', 'E_CLOSEOUT_PROOF_SET_LIMIT', `单次 closeout 最多接受 ${MAX_CLOSEOUT_PROOFS} 个 ProofV1。`);
  }

  const abs = path.join(context.root, ...file.split('/'));
  if (!fs.existsSync(abs)) return closeoutFailure('failed', 'E_CLOSEOUT_PLAN_MISSING', `目标文档不存在：${file}`);
  const beforeBytes = fs.readFileSync(abs);
  let before;
  try { before = decodePlanContent(beforeBytes); }
  catch { return closeoutFailure('failed', 'E_CLOSEOUT_PLAN_ENCODING', 'Plan 不是可逆 UTF-8 字节序列，拒绝 closeout。'); }
  if (readFrontMatterValue(before, 'template') !== 'PlanV1') {
    return closeoutFailure('failed', 'E_CLOSEOUT_NOT_PLAN', `doc closeout 仅支持 PlanV1：${file}`);
  }
  if (!findSectionBoundsInMarkdown(before, 'currentStatus')) {
    return closeoutFailure('failed', 'E_CLOSEOUT_PLAN_INVALID', `${file}: 缺少 currentStatus section。`);
  }
  const planBeforeHash = hashPlanContent(beforeBytes);
  const gateConfig = getDocumentGateConfig(context.config || {});
  const parsedBefore = await parseMarkdownDocument(before);
  const obligations = getAcceptanceObligations(context, file, parsedBefore, { gateConfig, markdown: before });
  if (!obligations.ok) return closeoutFailure('failed', obligations.code, obligations.message);
  const lossDependencies = captureLossDependencies(context, file, obligations.lossRecoveries || []);
  if (!lossDependencies.ok) return closeoutFailure('failed', lossDependencies.code, lossDependencies.message);
  const retirementDependencies = collectAcceptanceRetirementDependencies(context, obligations.retirements);
  if (!retirementDependencies.ok) return closeoutFailure('failed', retirementDependencies.code, retirementDependencies.message);
  const { createAcceptanceMigrationGuard, captureAcceptanceCommandState, captureAcceptanceConfigurationDependency } = require('./DocUpdateReceiptLifecycle.js');
  let configurationDependency;
  try { configurationDependency = options.pruneCoveredHistory || retirementDependencies.rawRefs.length ? captureAcceptanceConfigurationDependency(context) : null; }
  catch { return closeoutFailure('failed', 'E_CLOSEOUT_DEPENDENCY_INVALID', '无法绑定现行配置原始字节，拒绝收口。'); }
  const opId = createDocOperationId();
  const docOpPath = `.openfsn/aiaudit/doc-ops/${opId}.json`;
  const prepared = [];
  const proofEntries = [];
  const commandIds = new Set();

  const peerTargetPlans = listAcceptanceCommandTargetFiles(gateConfig).filter((item) => item !== file);
  const prepEntries = [];
  const pendingDelta = [];
  const flushPendingFreshness = () => {
    if (!pendingDelta.length) return null;
    const freshnessList = pendingDelta.length === 1
      ? [verifyAcceptanceProofAndCaptureDelta(pendingDelta[0].deltaInput)]
      : verifyAcceptanceProofsAndCaptureDeltas(pendingDelta.map((item) => item.deltaInput));
    for (let idx = 0; idx < pendingDelta.length; idx += 1) {
      const entry = pendingDelta[idx];
      const freshness = freshnessList[idx];
      if (!freshness.ok) return closeoutFailure(freshness.status || 'failed', freshness.code, freshness.message);
      const allowedDelta = {
        schemaVersion: 1, targetPlan: file, sections: ['acceptanceRecords', 'currentStatus'],
        allowedPaths: [file, docOpPath], docOpProofRef: docOpPath,
        proofPostStateHash: freshness.proofPostStateHash, environment: freshness.snapshot,
        ...(freshness.snapshot.schemaVersion === 3 ? { proofRawHash: entry.proofRawHash } : {}),
      };
      const verifiedIdentityReceipt = buildCloseoutReceipt({ ...entry.identityReceipt, allowedDelta });
      if (verifiedIdentityReceipt.receiptId !== entry.identityReceipt.receiptId) {
        return closeoutFailure('failed', 'E_CLOSEOUT_RECEIPT_IDENTITY', 'receipt 身份在 allowedDelta 绑定后发生变化。');
      }
      entry.preparedItem = {
        proof: entry.proof, command: entry.command, replacement: entry.replacement,
        identityReceipt: verifiedIdentityReceipt,
        record: buildAcceptanceRecord(verifiedIdentityReceipt, entry.proof, before, entry.command, context.root),
      };
    }
    return null;
  };
  const prepFailure = withAcceptanceEvidenceDecodeScope(() => {
    for (const proofRef of proofRefs) {
      const proofResult = readAcceptanceProof({ repoRoot: context.root, proofRef });
      if (!proofResult.ok) {
        const validRef = /^\.openfsn\/aiaudit\/TrustLoop\/AcceptanceProofs\/[a-f0-9]{64}\.json$/.test(proofRef);
        const status = validRef && ['E_ACCEPTANCE_PROOF_MISSING', 'E_ACCEPTANCE_PROOF_REF_INVALID'].includes(proofResult.code) ? 'unverified' : 'failed';
        return flushPendingFreshness() || closeoutFailure(status, 'E_CLOSEOUT_PROOF_UNVERIFIED', proofResult.message, { causeCode: proofResult.code });
      }
      const proof = proofResult.proof;
      proofEntries.push({ proof, proofRef, rawHash: proofResult.rawHash });
      const resolution = resolveAcceptanceCommand({ repoRoot: context.root, commandId: proof.commandId, gateConfig });
      if (!resolution.ok) return flushPendingFreshness() || closeoutFailure(resolution.status || 'failed', resolution.code, resolution.message);
      const command = resolution.command;
      if (commandIds.has(proof.commandId)) {
        return flushPendingFreshness() || closeoutFailure('failed', 'E_CLOSEOUT_PROOF_COMMAND_DUPLICATE', `一个 closeout 批次不能重复包含 commandId=${proof.commandId}。`);
      }
      commandIds.add(proof.commandId);
      if (command.commandSpecHash !== proof.commandSpecHash) {
        return flushPendingFreshness() || closeoutFailure('failed', 'E_CLOSEOUT_COMMAND_STALE', `proof ${proofRef} 的 commandSpecHash 与当前 commandProfile 不一致。`);
      }
      if (!Array.isArray(command.scopeFiles) || !command.scopeFiles.includes(file)) {
        return flushPendingFreshness() || closeoutFailure('failed', 'E_CLOSEOUT_PROOF_TARGET', `proof ${proofRef} 的当前命令 scopeFiles 未绑定目标 Plan。`);
      }
      const safeFields = validateCloseoutFields(proof);
      if (!safeFields.ok) return flushPendingFreshness() || closeoutFailure('failed', safeFields.code, safeFields.message);
      if (proof.ok !== true || proof.status !== 'passed' || proof.exitCode !== 0) {
        return flushPendingFreshness() || closeoutFailure('failed', 'E_CLOSEOUT_PROOF_NOT_PASS', `只有 verified passed acceptance proof 才能 closeout：${proofRef}`);
      }

      const verifiedAt = String(proof.finishedAt || '');
      const identityReceipt = buildCloseoutReceipt({
        proofRef, proofHash: proof.proofHash, commandId: proof.commandId,
        commandSpecHash: proof.commandSpecHash, status: 'passed', fresh: 'verified', verifiedAt,
        targetPlan: file, planBeforeHash, planAfterHash: '',
        allowedDelta: { sections: ['acceptanceRecords', 'currentStatus'] },
        scope: proof.scope, createdAt: verifiedAt,
      });
      const existing = readCloseoutReceipt({ repoRoot: context.root, receiptRef: identityReceipt.receiptRef });
      if (existing.ok) {
        const evidence = findReceiptEvidence(before, existing.receipt.receiptId);
        const valid = validateCloseoutReceipt({
          repoRoot: context.root, engineRoot: context.engineRoot, entryFile: context.entryFile,
          gateConfig, targetPlan: file, currentPlanHash: planBeforeHash, evidence, receipt: existing.receipt,
        });
        if (valid.ok) {
          prepEntries.push({ existingItem: { proof, command, identityReceipt: existing.receipt, existingReceipt: existing.receipt } });
          continue;
        }
      }

      const priorEvidence = findCommandReceiptEvidence(before, proof.commandId, new Set(obligations.retiredRecordIds));
      let replacement = null;
      if (priorEvidence) {
        const prior = readCloseoutReceipt({ repoRoot: context.root, receiptRef: priorEvidence.receiptRef || '' });
        const priorHistory = prior.ok
          ? validateCloseoutReceiptHistory({
            repoRoot: context.root, targetPlan: file, evidence: priorEvidence, receipt: prior.receipt,
          })
          : prior;
        const priorValidation = prior.ok
          ? validateCloseoutReceipt({
            repoRoot: context.root, engineRoot: context.engineRoot, entryFile: context.entryFile,
            gateConfig, targetPlan: file, currentPlanHash: planBeforeHash, evidence: priorEvidence, receipt: prior.receipt,
          })
          : prior;
        if (options.replaceStale !== true) {
          return flushPendingFreshness() || closeoutFailure('failed', 'E_CLOSEOUT_COMMAND_ALREADY_CLOSED', `Plan 已含 commandId=${proof.commandId} 的 closeout 记录；失鲜记录必须显式使用 --replace-stale。`, {
            existingReceiptRef: priorEvidence.receiptRef || '', causeCode: priorValidation.code || '',
          });
        }
        if (!prior.ok) return flushPendingFreshness() || closeoutFailure('failed', 'E_CLOSEOUT_REPLACE_STALE_RECEIPT', '无法读取既有 closeout receipt，拒绝 replace-stale。', { existingReceiptRef: priorEvidence.receiptRef || '', causeCode: prior.code || '' });
        if (prior.receipt.targetPlan !== file || prior.receipt.commandId !== proof.commandId) return flushPendingFreshness() || closeoutFailure('failed', 'E_CLOSEOUT_REPLACE_STALE_TARGET', '既有 closeout receipt 未绑定同一 Plan 与 commandId，拒绝 replace-stale。', { existingReceiptRef: priorEvidence.receiptRef || '' });
        if (!priorHistory.ok) return flushPendingFreshness() || closeoutFailure('failed', 'E_CLOSEOUT_REPLACE_STALE_HISTORY', '既有 closeout receipt、proof 或 allowedDelta 历史完整性失败，拒绝 replace-stale。', {
          existingReceiptRef: priorEvidence.receiptRef || '', causeCode: priorHistory.code || '',
        });
        if (priorValidation.ok) return flushPendingFreshness() || closeoutFailure('failed', 'E_CLOSEOUT_COMMAND_ALREADY_CLOSED', 'Plan 已含仍可验证的 closeout receipt，replace-stale 不得覆盖。', { existingReceiptRef: priorEvidence.receiptRef || '' });
        replacement = { ...priorEvidence, staleCode: priorValidation.code || '', staleMessage: priorValidation.message || '' };
      }

      // 延迟到循环外批量执行 freshness + delta，将 N 倍重复两拍快照合并为单批次同时严格保持先序报错语义。
      const pendingEntry = {
        proof, command, replacement, identityReceipt, proofRawHash: proofResult.rawHash,
        deltaInput: {
          proof, repoRoot: context.root, engineRoot: context.engineRoot, entryFile: context.entryFile, command,
          allowedPath: file, allowedPaths: [file, docOpPath], peerTargetPlans,
        },
        preparedItem: null,
      };
      pendingDelta.push(pendingEntry);
      prepEntries.push(pendingEntry);
    }
    const batchFailure = flushPendingFreshness();
    if (batchFailure) return batchFailure;
    for (const entry of prepEntries) prepared.push(entry.existingItem || entry.preparedItem);
    return null;
  });
  if (prepFailure) return prepFailure;

  const alreadyClosed = prepared.filter((item) => item.existingReceipt);
  if (alreadyClosed.length > 0) {
    if (alreadyClosed.length !== prepared.length) {
      return closeoutFailure('failed', 'E_CLOSEOUT_BATCH_PARTIAL_EXISTING', '批次不能混合当前 Plan 已关闭的 proof 与新增 proof；请在同一首次 closeout 中提交全部命令。');
    }
    return {
      ...successPayload(alreadyClosed[0].existingReceipt, file, true, options.dryRun === true),
      receipts: alreadyClosed.map((item) => receiptSummary(item.existingReceipt)),
    };
  }

  const batchValidation = await validateReacceptanceCloseout(context, { file, beforeRawHash: planBeforeHash, proofEntries });
  if (!batchValidation.ok) return closeoutFailure('failed', batchValidation.code, batchValidation.message);

  let pruning = null;
  if (options.pruneCoveredHistory) {
    pruning = prepareCoveredHistoryPruning({
      file, markdown: before,
      effectiveCommandIds: [...obligations.effectiveApplicableIds, ...obligations.effectiveRequiredIds],
      coveredCommandIds: prepared.map((item) => item.proof.commandId),
    });
    if (!pruning.ok) return closeoutFailure('failed', pruning.code, pruning.message);
    for (const item of prepared) {
      item.identityReceipt = buildCloseoutReceipt({ ...item.identityReceipt,
        allowedDelta: { ...item.identityReceipt.allowedDelta, prunedHistory: pruning.snapshot } });
    }
  }
  let closeoutBase = pruning ? pruning.markdown : before;
  for (const item of prepared) if (item.replacement) closeoutBase = removeReceiptEvidenceLine(closeoutBase, item.replacement);
  const lengthConfig = getMarkdownLengthGovernanceConfig(context.config);
  const renderAfter = (base) => {
    const acceptance = upsertAcceptanceRecordsSection(base, recordInsertOrder.map((item) => ({
      record: item.record, receiptId: item.identityReceipt.receiptId,
    })), lengthConfig.freeformDefaultMax);
    if (!acceptance) return closeoutFailure('failed', 'E_CLOSEOUT_PLAN_INVALID', `${file}: acceptanceRecords 无法按既有自由子节上限分组或分节不可定位。`);
    const after = replaceCurrentStatus(acceptance, {
      stage: 'closeout', currentGoal: '当前命令的可信验收证据已验证并完成收口。',
      progressSummary: `AcceptanceProofV1 已逐项通过 freshness 校验；commandIds=${prepared.map((item) => item.proof.commandId).join(',')}。`,
    });
    return after ? { ok: true, after }
      : closeoutFailure('failed', 'E_CLOSEOUT_STATUS_SECTION', `${file}: currentStatus 子节不可定位。`);
  };
  const recordInsertOrder = [...prepared].sort((left, right) => Date.parse(right.proof.finishedAt) - Date.parse(left.proof.finishedAt));
  let rendered = renderAfter(closeoutBase);
  if (!rendered.ok) return rendered;
  if (lengthConfig.enabled !== false && Buffer.byteLength(rendered.after, 'utf8') > lengthConfig.rawByteError) {
    const covered = new Set(prepared.map((item) => item.proof.commandId));
    for (const recovery of obligations.lossRecoveries || []) {
      const active = recovery.recovery.members.filter((item) => item.marker !== null);
      if (!active.length || active.some((item) => !covered.has(item.commandId))) continue;
      const lines = closeoutBase.split('\n');
      if (active.some((item) => lines.filter((line) => line === item.marker).length !== 1)) continue;
      const target = new Set(active.map((item) => item.marker));
      let inserted = false;
      closeoutBase = lines.map((line) => {
        if (!target.has(line)) return line;
        if (!inserted) { inserted = true; return lossRecoveryAnchor(recovery.op.opId) + (line.endsWith('\r') ? '\r' : ''); }
        return null;
      }).filter((line) => line !== null).join('\n');
    }
    rendered = renderAfter(closeoutBase);
    if (!rendered.ok) return rendered;
  }
  const { after } = rendered;
  if (after === before) return closeoutFailure('failed', 'E_CLOSEOUT_PLAN_NO_DELTA', `${file}: 未生成 closeout 文档变更。`);
  const afterBytes = Buffer.from(after, 'utf8');
  if (decodePlanContent(afterBytes) !== after) return closeoutFailure('failed', 'E_CLOSEOUT_PLAN_ENCODING', 'closeout 生成的 Plan 不是可逆 UTF-8 字符串，拒绝写入。');
  const planAfterHash = hashPlanContent(afterBytes);
  let receipts = prepared.map((item) => buildCloseoutReceipt({ ...item.identityReceipt, planAfterHash }));
  if (receipts.some((receipt, index) => receipt.receiptId !== prepared[index].identityReceipt.receiptId)) {
    return closeoutFailure('failed', 'E_CLOSEOUT_RECEIPT_IDENTITY', 'receipt 身份预计算不稳定。');
  }
  const replacement = prepared.find((item) => item.replacement)?.replacement || null;
  const docOpHostRoot = resolveDocOpHostRoot(context);
  const docOperation = buildCloseoutDocOperation({
    context, file, before, after, opId, receipt: receipts[0], receipts, proof: prepared[0].proof,
    proofs: prepared.map((item) => item.proof), replacement, replacements: prepared.map((item) => item.replacement).filter(Boolean),
    planBeforeHash, planAfterHash, prunedHistory: pruning?.snapshot,
  });
  const docOpBytes = Buffer.from(`${JSON.stringify(docOperation, null, 2)}\n`, 'utf8');
  receipts = receipts.map((receipt) => receipt.allowedDelta.environment.schemaVersion === 3
    ? buildCloseoutReceipt({ ...receipt, allowedDelta: { ...receipt.allowedDelta, docOpRawHash: hashPlanContent(docOpBytes) } })
    : receipt);
  for (const receipt of receipts) {
    const persistence = prepareCloseoutReceiptPersistence(receipt);
    if (!persistence.ok) return closeoutFailure('failed', 'E_CLOSEOUT_RECEIPT_WRITE', persistence.message, { causeCode: persistence.code, receiptRef: receipt.receiptRef });
  }
  const proposal = createCloseoutProposal({ repoRoot: context.root, file, beforeBytes, afterBytes,
    docOperation, docOpBytes, receipts });
  if (!proposal.ok) return closeoutFailure('failed', proposal.code, proposal.message);
  const completeValidation = await validateManagedDocumentContent(context, file, after, {
    closeoutProposal: proposal.proposal, deferredCloseoutOperation: docOperation,
  });
  if (!completeValidation.ok) {
    return closeoutFailure('failed', 'E_CLOSEOUT_PLAN_GATE_FAILED', `${file}: closeout 完整提案未通过 Document Gate，拒绝写入 Plan、doc-op 或 receipt。`, {
      diagnostics: completeValidation.diagnostics || [],
    });
  }
  if (options.dryRun === true) {
    return {
      ...successPayload(receipts[0], file, false, true, { opId, docOpPath, replacement }),
      planBeforeHash, planAfterHash, receipts: receipts.map(receiptSummary),
    };
  }

  // 将与单条 receipt 无关的批次依赖复核提到循环外，消除 N 倍重复全盘验证。
  const prePersistFailure = withAcceptanceEvidenceDecodeScope(() => {
    if (batchValidation.batch) {
      const verified = verifyReacceptanceBatchDependencies(context, batchValidation.batch);
      if (!verified.ok) return closeoutFailure('failed', verified.code, verified.message);
    }
    for (const receipt of receipts) {
      const collision = readCloseoutReceipt({ repoRoot: context.root, receiptRef: receipt.receiptRef });
      if (collision.ok && collision.receipt.receiptHash !== receipt.receiptHash) {
        return closeoutFailure('failed', 'E_CLOSEOUT_RECEIPT_WRITE', 'receiptRef 已绑定不同的不可变内容，拒绝开始 Plan 事务。', { receiptRef: receipt.receiptRef });
      }
      if (!collision.ok && collision.code !== 'E_CLOSEOUT_RECEIPT_MISSING') {
        return closeoutFailure('failed', 'E_CLOSEOUT_RECEIPT_WRITE', collision.message, { causeCode: collision.code });
      }
    }
    return null;
  });
  if (prePersistFailure) return prePersistFailure;
  for (const receipt of receipts) {
    const persisted = persistCloseoutReceipt({ repoRoot: context.root, receipt });
    if (!persisted.ok) return closeoutFailure('failed', 'E_CLOSEOUT_RECEIPT_WRITE', persisted.message, { causeCode: persisted.code, receiptRef: receipt.receiptRef });
  }
  const transaction = withDocWriteLock({ repoRoot: context.root, hostRoot: docOpHostRoot, file }, (lockCapability) => {
    if (batchValidation.batch?.crossCloseout) batchValidation.batch.projection.lockCapability = lockCapability;
    // 基线和两次依赖复核须持有同一文档锁，避免本事务加锁被误判为外部漂移。
    let acceptanceGuard;
    if (options.pruneCoveredHistory || retirementDependencies.rawRefs.length || batchValidation.batch?.crossCloseout) {
      try {
        withAcceptanceEvidenceDecodeScope(() => {
          const batchDeps = batchValidation.batch?.crossCloseout
            ? captureReacceptanceTransactionDependencies(context, batchValidation.batch) : null;
          if (batchDeps && !batchDeps.ok) throw new Error('batch-dependency');
          const guardedIds = [...new Set([...obligations.effectiveApplicableIds, ...obligations.effectiveRequiredIds,
            ...prepared.map(item => item.proof.commandId), ...(batchDeps?.commandIds || [])])];
          const states = guardedIds.map(commandId => captureAcceptanceCommandState(context, commandId, file));
          if (states.some(item => !item.ok)) throw new Error('command-state');
          acceptanceGuard = createAcceptanceMigrationGuard(context, { file }, [], guardedIds, docOpPath,
            states.map(item => item.state), [...retirementDependencies.rawRefs, ...(batchDeps?.rawRefs || [])],
            batchDeps?.configuration || configurationDependency, batchDeps ? { peerTargetPlans: [] } : undefined);
          if (batchDeps && !verifyReacceptanceBatchDependencies(context, batchValidation.batch).ok) throw new Error('batch-drift');
        });
      } catch { return closeoutFailure('failed', 'E_CLOSEOUT_DEPENDENCY_INVALID', '无法绑定验收及退役事务依赖，拒绝写入Plan。'); }
    }
    const guard = (transactionContext) => {
      const previous = acceptanceGuard ? acceptanceGuard(transactionContext) : { ok: true };
      if (!previous.ok) return previous;
      const current = captureLossDependencies(context, file, obligations.lossRecoveries || []);
      return current.ok && current.snapshot === lossDependencies.snapshot ? { ok: true }
        : { ok: false, code: 'E_ACCEPTANCE_LOSS_DEPENDENCY_DRIFT', message: '恢复证据或原件状态发生变化。' };
    };
    return executeDocWriteTransaction({
      repoRoot: context.root, hostRoot: docOpHostRoot, operation: 'doc.update', file,
      beforeText: before, afterText: after, proofFile: docOpPath, documentLockHeld: true,
      beforeCommit: guard, afterTargetWrite: guard,
      writeProof(publicationOptions) { writeDocOperation(docOpHostRoot, opId, docOperation, publicationOptions); },
    });
  });
  if (transaction.code === 'E_CLOSEOUT_DEPENDENCY_INVALID') return transaction;
  if (!transaction.ok) {
    return closeoutFailure('failed', 'E_CLOSEOUT_PLAN_WRITE', 'receipt 已持久化，但 Plan/doc-op 原子事务失败；该 receipt 仍是孤立证据，不能构成通过。', {
      receiptRef: receipts[0].receiptRef,
      receiptRefs: receipts.map((item) => item.receiptRef), planBeforeHash, planAfterHash, causeCode: transaction.code,
      recoveryRequired: transaction.recoveryRequired === true,
      ...(transaction.journalId ? { journalId: transaction.journalId } : {}),
    });
  }
  const committedBytes = fs.readFileSync(abs);
  let committedText;
  try { committedText = decodePlanContent(committedBytes); }
  catch { return closeoutFailure('failed', 'E_CLOSEOUT_PLAN_ENCODING', '写入后的 Plan 不是可逆 UTF-8 字节序列。'); }
  const committedHash = hashPlanContent(committedBytes);
  const committedFailure = withAcceptanceEvidenceDecodeScope(() => {
    for (const receipt of receipts) {
      const committed = validateCloseoutReceipt({
        repoRoot: context.root, engineRoot: context.engineRoot, entryFile: context.entryFile,
        gateConfig, targetPlan: file, currentPlanHash: committedHash,
        evidence: findReceiptEvidence(committedText, receipt.receiptId), receipt,
      });
      if (!committed.ok) return { committed, receiptRef: receipt.receiptRef };
    }
    return null;
  });
  if (committedFailure) {
    const { committed, receiptRef } = committedFailure;
    return closeoutFailure(committed.status || 'failed', committed.code, committed.message, { receiptRef });
  }
  return {
    ...successPayload(receipts[0], file, false, false, { opId, docOpPath, replacement }),
    planBeforeHash, planAfterHash, receipts: receipts.map(receiptSummary),
  };
}

function captureLossDependencies(context, file, recoveries) {
  if (!recoveries.length) return { ok: true, snapshot: '[]' };
  const loss = require('./Acceptance/AcceptanceEvidenceLossRecovery.js');
  const loaded = loss.readAcceptanceEvidenceLossRecoveries(context, file);
  if (!loaded.ok || loaded.recoveries.length !== recoveries.length) return { ok: false, code: 'E_ACCEPTANCE_LOSS_DEPENDENCY_DRIFT', message: '恢复见证无法读取。' };
  const entries = [];
  for (const recovery of loaded.recoveries) {
    entries.push([recovery.opRef, recovery.rawHash]);
    for (const member of recovery.recovery.members) {
      for (const ref of [member.receiptRef, member.proofRef]) {
        const state = loss.readEvidenceState(context.root, ref);
        if (!state.ok) return state;
        entries.push([ref, state.present, state.rawHash]);
      }
    }
  }
  entries.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  return { ok: true, snapshot: JSON.stringify(entries) };
}

function receiptSummary(receipt) {
  return {
    receiptId: receipt.receiptId,
    receiptRef: receipt.receiptRef,
    proofRef: receipt.proofRef,
    commandId: receipt.commandId,
    planAfterHash: receipt.planAfterHash,
  };
}

module.exports = { runDocCloseoutLocked };
