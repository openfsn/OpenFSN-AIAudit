// @aiep context-budget-observability-extension-plan#feature/doc-write-proof-gate
// @aiep context-budget-observability-extension-plan#feature/doc-proof-trust-boundary
// @aiep context-budget-observability-extension-plan#feature/legacy-doc-baseline
const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');
const { failure, warning } = require('../RuleRunner.js');
const { normalizePath } = require('../FileUtils.js');
const { hashRawDocumentContent } = require('../DocOperationProof.js');
const { sameDocFileIdentity } = require('../DocFileIdentity.js');
const { matchesDocFilePath } = require('../DocProofFileIdentity.js');
const { parseStrictJson, verifyDocMigrationProof } = require('../DocMigrationOrigin.js');
const { readDocMigrationSource } = require('../DocMigrationOriginSource.js');
const { verifyStrictDocProofSession, createDocSessionBindingResolver, ADOPTION_OPERATION } = require('../DocPortableSessionBinding.js');
const { verifyDocSplitSectionProof } = require('../DocSplitContract.js');
const recoveryHelpers = require('./DocWriteRecoveryProofs.js');

const DOC_OPS_ROOT = path.join('.openfsn', 'aiaudit', 'doc-ops');
const LEGACY_BASELINE_SEGMENT = 'legacy-doc-baseline';
const LEGACY_CREATE_OPERATION = 'doc.test-fixture';
const HISTORY_ADOPTION_OPERATION = 'doc.history.adopt.apply';
const ALLOWED_EXISTING_OPERATIONS = new Set([
  'doc.update.apply', 'doc.closeout.apply', 'doc.split-section', 'doc.seed', 'doc.proof.refresh',
  'doc.recover-acceptance.apply', 'doc.retire-acceptance.apply', LEGACY_CREATE_OPERATION,
]);
const DOC_PATH_FIELDS = ['file', 'path', 'docPath', 'documentPath', 'targetFile', 'targetPath', 'outputFile', 'outputPath', 'out', 'relPath'];

function collectDocWriteProofWarnings(context, file, doc, results, source, requiredChangedDocOpIds = [], validateChangedDocOpIds = null) {
  if (context.options?.auditAll) return;
  const proofEntries = readDocProofEntries(context.root);
  const resolver = createDocSessionBindingResolver(context, proofEntries, { file });
  collectDocWriteProofWarningsInRound({ ...context, portableSessionResolver: resolver }, file, doc, results, source,
    proofEntries, requiredChangedDocOpIds, validateChangedDocOpIds);
  const finished = resolver.finish();
  if (!finished.ok) results.push(makeDocWriteProofIssue(context, {
    id: 'document-rules.doc-write-proof-mismatch', message: `${file}: 会话证据在本轮校验期间变化：${finished.code}。`,
    files: [file], source, suggestion: '保留现场，重新核对完整历史证据，不得复用跨阶段缓存。', tags: ['docs', 'document-rules', 'doc-write-proof'],
  }));
}

function collectDocWriteProofWarningsInRound(context, file, doc, results, source, proofEntries, requiredChangedDocOpIds = [], validateChangedDocOpIds = null) {
  const baselineEntries = proofEntries.filter((entry) => isLegacyBaselineEntry(entry));
  const currentHash = computeDocumentHash(doc, path.join(context.root, file));
  const oldDoc = context.oldDocumentMap?.[file];
  const fileStatus = resolveChangedStatus(context, file);
  const isLikelyNewFile = fileStatus === 'A' || fileStatus === '??';
  const requiredIdSet = new Set(requiredChangedDocOpIds || []);
  const matches = [];
  const bad = [];
  for (const entry of proofEntries) {
    if (isLegacyBaselineEntry(entry) || entry.payload?.operation === ADOPTION_OPERATION || !matchesDocPath(entry.payload, file, context.root)) continue;
    if (verifyVersionedInput(context, entry, file)) matches.push(entry);
    else if (!context.portableSessionResolver.verifyFrozenHistory(entry, {
      allowGitIgnoredExistingDoc: !isLikelyNewFile && !requiredIdSet.has(entry.payload?.opId),
    })) bad.push(entry);
  }
  if (bad.length > 0) {
    results.push(makeDocWriteProofIssue(context, {
      id: 'document-rules.doc-write-proof-mismatch',
      message: require('./ChangedDocOpProofRules.js').buildVersionedMismatchMessage(file, bad),
      files: [file], source,
      suggestion: '核对 proof 版本、摘要、原会话与 Git 历史字节。',
      tags: ['docs', 'document-rules', 'doc-write-proof'],
    }));
    return;
  }
  const adoptionEntries = matches.filter((entry) => normalizeOperation(entry.payload?.operation) === HISTORY_ADOPTION_OPERATION);
  let oldHash = oldDoc ? computeDocumentHash(oldDoc) : '';
  let proofOnlyHeadSnapshot = false;
  if (requiredChangedDocOpIds.length > 0 && fileStatus === '' && typeof doc?.raw === 'string') {
    const head = readGitHeadDocumentBytes(context, file);
    const currentBytes = Buffer.from(doc.raw, 'utf8');
    proofOnlyHeadSnapshot = head.ok && currentBytes.equals(head.bytes)
      && currentHash === hashRawDocumentContent(head.bytes)
      && (!oldHash || oldHash === currentHash);
    if (proofOnlyHeadSnapshot) oldHash = currentHash;
  }
  const isLikelyExistingFile = Boolean(oldDoc) || (!isLikelyNewFile && fileStatus !== '') || proofOnlyHeadSnapshot;
  const oldBody = typeof oldDoc?.body === 'string' ? oldDoc.body : '';
  const needsRecoveryBaseline = oldDoc && (require('../Acceptance/AcceptanceObligations.js').findLossRecoveryMarkers(oldBody).length > 0
    || matches.some((entry) => entry.payload?.operation === 'doc.recover-acceptance.apply'));
  if (!oldHash && isLikelyExistingFile) {
    const head = readGitHeadDocumentBytes(context, file);
    if (!head.ok && needsRecoveryBaseline) {
      results.push(makeDocWriteProofIssue(context, { id: 'document-rules.doc-write-proof-mismatch',
        message: file + ': 无法读取恢复计划的 HEAD 原始字节。', files: [file], source, tags: ['docs', 'doc-write-proof'] }));
      return;
    }
    if (head.ok) oldHash = hashRawDocumentContent(head.bytes);
  }
  const lossGuard = checkEvidenceLossMarkers(context, file, doc, matches, oldHash);
  if (!lossGuard.ok) {
    results.push(makeDocWriteProofIssue(context, {
      id: 'document-rules.doc-write-proof-mismatch',
      message: file + ': 验收原件缺失恢复标记或其正式见证无效。',
      files: [file], source, tags: ['docs', 'document-rules', 'doc-write-proof'],
    }));
    return;
  }
  const baselineMatch = isLikelyExistingFile
    ? baselineEntries.find((entry) => matchesDocPath(entry.payload, file, context.root) && legacyBaselineMatches(entry.payload, oldHash))
    : null;

  const recoveryMembers = matches.filter((entry) => String(entry.payload?.recoveryRootOpId || '').trim());
  if (recoveryMembers.length > 0) {
    const recovery = resolveIndexRecoveryProofChain(context, file, matches, proofEntries, currentHash);
    if (!recovery.ok) {
      results.push(makeDocWriteProofIssue(context, {
        id: 'document-rules.doc-write-proof-mismatch',
        message: `${file}: 状态索引恢复 proof 组无法验证：${recovery.code}。`,
        files: [file],
        source,
        suggestion: '核对恢复 root proof、每个 member proof、来源胶囊原始字节跨度及后续标准更新哈希链；不得替换、删除或重写历史 proof。',
        tags: ['docs', 'document-rules', 'doc-write-proof', 'state-index-recovery'],
      }));
    } else {
      appendChangedDocOpIssues(context, file, results, source, requiredChangedDocOpIds,
        validateChangedDocOpIds, { doc, matches, proofEntries, currentHash, oldHash: '', recovery });
    }
    return;
  }

  if (matches.length === 0) {
    appendChangedDocOpIssues(context, file, results, source, requiredChangedDocOpIds,
      validateChangedDocOpIds, { doc, matches, proofEntries, currentHash, oldHash: '', candidate: null, adoption: null });
    if (baselineMatch) return;
    results.push(makeDocWriteProofIssue(context, {
      id: 'document-rules.doc-write-proof-missing',
      message: buildMissingProofMessage(file, isLikelyExistingFile),
      files: [file],
      source,
      suggestion: isLikelyExistingFile
        ? `如该旧文档是首次纳入 proof gate，可在 ${DOC_OPS_ROOT.split(path.sep).join('/')}/legacy-doc-baseline/ 下补一条指向 ${file} 的 JSON 证据；本规则当前只做写前写后哈希一致性对拍。`
        : `请在 ${DOC_OPS_ROOT.split(path.sep).join('/')} 下补一条指向 ${file} 的 JSON 证据；本规则当前只做写前写后哈希一致性对拍。`,
      tags: ['docs', 'document-rules', 'doc-write-proof'],
    }));
    return;
  }

  let adoption = null;
  let candidate;
  if (adoptionEntries.length > 0) {
    adoption = resolveAdoptionProofChain(context, file, doc, matches, currentHash);
    if (!adoption.ok) {
      results.push(makeDocWriteProofIssue(context, {
        id: 'document-rules.doc-write-proof-mismatch',
        message: `${file}: 历史来源 adoption proof 无法验证：${adoption.code}。`,
        files: [file],
        source,
        suggestion: '核对 adoption 的同仓 Git 来源、完整记录映射、目标初始字节与后续 doc.update.apply 哈希链；不要用 create、refresh 或 legacy baseline 替代来源证明。',
        tags: ['docs', 'document-rules', 'doc-write-proof', 'history-adoption'],
      }));
      return;
    }
    candidate = { current: adoption.current, create: null };
  } else {
    candidate = isLikelyNewFile
      ? pickNewFileProofChain(matches, currentHash)
      : { current: pickBestProofEntry(matches, currentHash, oldHash), create: null };
  }
  appendChangedDocOpIssues(context, file, results, source, requiredChangedDocOpIds, validateChangedDocOpIds,
    { doc, matches, proofEntries, currentHash, oldHash, candidate, adoption, proofOnlyHeadSnapshot });
  const mismatches = [];
  let proofDiagnostic = null;
  const afterHash = normalizeHash(candidate.current?.payload?.afterHash);
  if (!currentHash) {
    mismatches.push('当前文档内容不可定位，无法对拍 afterHash');
  } else if (afterHash !== currentHash) {
    mismatches.push(`afterHash=${String(candidate.current?.payload?.afterHash || '') || '(empty)'} 与当前文档不一致`);
  }

  if (isLikelyNewFile) {
    if (!candidate.create && !adoption) {
      proofDiagnostic = describeCreateProofFailure(context.root, matches, currentHash);
      mismatches.push(proofDiagnostic.reason === 'create-proof-missing'
        ? 'create-proof-missing：新文件缺少 create proof'
        : 'create-proof-chain-disconnected：已有 create proof，但原始哈希链无法到达当前文档');
    } else if (candidate.create && candidate.create.payload?.beforeHash !== null) {
      mismatches.push(`新文件 create proof 的 beforeHash 应为 null，实际为 ${String(candidate.create.payload?.beforeHash)}`);
    } else if (candidate.create && normalizeOperation(candidate.create.payload?.operation) === 'doc.seed'
      && ['reason', 'opId'].some((k) => Object.hasOwn(candidate.create.payload || {}, k))
      && !require('./ChangedDocOpProofRules.js').verifyDocSeedCandidate(context, candidate.create, {
        allowHistoricalCreate: candidate.create !== candidate.current,
        siblingEntries: matches,
      })) {
      mismatches.push('新文件 doc.seed 未通过官方种子真实性校验');
    }
  } else if (isLikelyExistingFile) {
    if (!oldHash) {
      mismatches.push(!normalizeHash(candidate.current?.payload?.beforeHash)
        ? '旧内容不可定位，且 proof 缺少 beforeHash'
        : '旧内容不可定位，无法验证 beforeHash');
    } else {
      const beforeHash = normalizeHash(candidate.current?.payload?.beforeHash);
      const operation = normalizeOperation(candidate.current?.payload?.operation);
      const isSeedOp = operation === 'doc.seed';
      const strictSeed = isSeedOp
        ? require('./ChangedDocOpProofRules.js').verifyDocSeedCandidate(context, candidate.current, { siblingEntries: matches })
        : false;
      const isPromptBlockSeed = isSeedOp && candidate.current?.payload?.reason === 'project-prompt-aiaudit-block';
      const hasAcceptedHistory = beforeHash !== oldHash && (hasEvidenceLossContinuation(context, file, doc, matches, oldHash, currentHash)
        || (['doc.update.apply', 'doc.closeout.apply', 'doc.split-section', 'doc.seed'].includes(operation)
          && (!isSeedOp || (isPromptBlockSeed && strictSeed))
          && isSha256Hash(oldHash) && isSha256Hash(beforeHash) && isSha256Hash(currentHash)
          && (() => {
            const rawContext = { ...context, hostRoot: context.hostRoot || path.join(context.root, '.openfsn', 'aiaudit') };
            const reader = require('../DocManagedRawChain.js').createDocRawChainReader(rawContext, file);
            if (isSeedOp) {
              return reader.hasManagedRawChain(oldHash, beforeHash, doc.acceptances || [])
                || require('./ChangedDocOpProofRules.js').hasVerifiedPromptBlockChainToAncestor(
                  context,
                  file,
                  matches,
                  currentHash,
                  oldHash,
                  (ancestorHash) => reader.hasManagedRawChain(oldHash, ancestorHash, doc.acceptances || []),
                );
            }
            return reader.hasManagedRawChain(oldHash, currentHash, doc.acceptances || [])
              || (reader.hasManagedRawChain(beforeHash, currentHash, doc.acceptances || [])
                && reader.hasHeadBoundRefreshContinuation(oldHash, beforeHash, currentHash, doc.acceptances || []));
          })()));
      if (operation && !ALLOWED_EXISTING_OPERATIONS.has(operation)) {
        mismatches.push(`不支持的 doc-op operation=${operation}`);
      } else if ((isSeedOp && !strictSeed) || (beforeHash !== oldHash && !hasAcceptedHistory && (!proofOnlyHeadSnapshot || isSeedOp))) {
        mismatches.push(`beforeHash=${String(candidate.current?.payload?.beforeHash || '') || '(empty)'} 与旧内容不一致`);
      }
    }
  }

  if (mismatches.length === 0) return;
  results.push(makeDocWriteProofIssue(context, {
    id: 'document-rules.doc-write-proof-mismatch',
    message: `${file}: doc-op proof 对拍不一致：${mismatches.join('；')}。`,
    files: [file],
    source,
    suggestion: proofDiagnostic?.reason === 'create-proof-chain-disconnected'
      ? '按 details.docWriteProof 中的最后可达哈希与当前侧断点核对原始证据和文档来源；不得补造、覆盖或重算历史 proof，也不能用 refresh-proof 替代缺失的受管写入链。truncated=true 时仅展示有界线索，不构成完整链诊断。'
      : `先运行 aiaudit doc diagnose --file ${file} --json 查看文档结构，再运行 aiaudit doc refresh-proofs --only ${file} --json 刷新当前 changed-set proof；单文件受管修订也可使用 aiaudit doc update --file ${file} --refresh-proof --reason <reason> --json。当前规则只核对 doc-op 记录与文档前后哈希的一致性，不替代验收语义。`,
    ...(proofDiagnostic ? { details: { docWriteProof: proofDiagnostic } } : {}),
    tags: ['docs', 'document-rules', 'doc-write-proof'],
  }));
}

function resolveIndexRecoveryProofChain(context, file, matches, proofEntries, currentHash) {
  return recoveryHelpers.resolveIndexRecoveryProofChain(context, file, matches, proofEntries, currentHash, recoveryDeps());
}

function verifyIndexRecoveryProofGroup(context, rootOpId, proofEntries, identityCandidate) {
  return recoveryHelpers.verifyIndexRecoveryProofGroup(context, rootOpId, proofEntries, identityCandidate, recoveryDeps());
}

function recoveryDeps() {
  return { readStrictDocOperationEntry, isSha256Hash, verifyVersionedInput, isLegacyBaselineEntry, matchesDocPath, isWriteProofEntry };
}

function appendChangedDocOpIssues(context, file, results, source, requiredIds, validator, input) {
  if (!requiredIds.length) return;
  const invalid = typeof validator === 'function'
    ? validator({ ...input, context, file, requiredIds })
    : requiredIds;
  for (const opId of invalid) results.push(makeDocWriteProofIssue(context, {
    id: 'document-rules.doc-write-proof-mismatch',
    message: `${file}: changed doc-op ${opId} 不是当前已验证文档证明链中的有效操作。`,
    files: [file], source,
    suggestion: '保留现有 doc-op 原件，核对正式 operation、原 session 与前后哈希链；不得复制、重编号或手工修补证明。',
    tags: ['docs', 'document-rules', 'doc-write-proof'],
  }));
}


function checkEvidenceLossMarkers(context, file, doc, matches, oldHash) {
  const recoveryEntries = matches.filter((entry) => entry.payload?.operation === 'doc.recover-acceptance.apply');
  const oldDoc = context.oldDocumentMap?.[file];
  const oldRaw = typeof oldDoc?.raw === 'string' ? oldDoc.raw : String(oldDoc?.body || '');
  const readLines = require('../Acceptance/AcceptanceObligations.js').readLossAcceptanceLines;
  const prior = require('../Acceptance/AcceptanceObligations.js').findLossRecoveryMarkers(oldRaw).map((item) => item.id);
  if (prior.some((id) => !recoveryEntries.some((entry) => entry.payload.opId === id))) return { ok: false };
  if (!recoveryEntries.length) return { ok: true };
  const raw = typeof doc.raw === 'string' ? doc.raw : readTextOrEmpty(path.join(context.root, file));
  const lines = require('../Acceptance/AcceptanceObligations.js').readLossAcceptanceLines(raw);
  const rawContext = { ...context, hostRoot: context.hostRoot || path.join(context.root, '.openfsn', 'aiaudit') };
  const { spawnSync } = require('child_process');
  for (const entry of recoveryEntries) {
    const op = entry.payload;
    const ref = '.openfsn/aiaudit/doc-ops/' + path.basename(entry.filePath);
    const tracked = spawnSync('git', ['cat-file', '-e', 'HEAD:' + ref],
      { cwd: context.root, shell: false, windowsHide: true }).status === 0;
    if (!tracked && op.beforeHash !== oldHash && !oldRaw.includes('lossRecoveryOp=' + op.opId)
      && !raw.includes('lossRecoveryOp=' + op.opId)) continue;
    const checked = require('../Acceptance/AcceptanceEvidenceLossRecovery.js')
      .validateAcceptanceEvidenceLossOperation(rawContext, file, op, ref);
    if (!checked.ok) return { ok: false };
    const markers = checked.recovery.members.filter((item) => item.marker !== null);
    if (!validLossRecoveryAnchor(rawContext, file, op, markers, lines, doc.acceptances || [], computeDocumentHash(doc, path.join(context.root, file)))) return { ok: false };
  }
  return { ok: true };
}

function validLossRecoveryAnchor(context, file, op, markers, lines, rows, currentHash) {
  if (!markers.length) return false;
  const anchor = require('../Acceptance/AcceptanceObligations.js').lossRecoveryAnchor(op.opId);
  const anchored = lines.filter((line) => line.replace(/\r$/, '') === anchor).length === 1;
  const complete = markers.every((item) => lines.filter((line) => line === item.marker.replace(/\r$/, '')).length === 1);
  if (complete && !anchored) return true;
  if (!anchored || markers.some((item) => lines.includes(item.marker.replace(/\r$/, ''))) || currentHash === op.afterHash) return false;
  return require('../DocManagedRawChain.js').hasManagedRawChain(context, file, op.afterHash, currentHash, rows);
}

function hasEvidenceLossContinuation(context, file, doc, matches, oldHash, currentHash) {
  const rawContext = { ...context, hostRoot: context.hostRoot || path.join(context.root, '.openfsn', 'aiaudit') };
  const recoveries = matches.filter((entry) => entry.payload?.operation === 'doc.recover-acceptance.apply'
    && normalizeHash(entry.payload.beforeHash) === oldHash);
  if (recoveries.length !== 1) return false;
  const entry = recoveries[0];
  const opRef = '.openfsn/aiaudit/doc-ops/' + path.basename(entry.filePath);
  const checked = require('../Acceptance/AcceptanceEvidenceLossRecovery.js')
    .validateAcceptanceEvidenceLossOperation(rawContext, file, entry.payload, opRef);
  if (!checked.ok || entry.payload.beforeHash === entry.payload.afterHash) return false;
  const raw = typeof doc.raw === 'string' ? doc.raw : readTextOrEmpty(path.join(context.root, file));
  const lines = require('../Acceptance/AcceptanceObligations.js').readLossAcceptanceLines(raw);
  const markers = checked.recovery.members.filter((item) => item.marker !== null);
  if (!validLossRecoveryAnchor(rawContext, file, entry.payload, markers, lines, doc.acceptances || [], currentHash)) return false;
  if (entry.payload.afterHash === currentHash) return true;
  return require('../DocManagedRawChain.js').hasManagedRawChain(rawContext, file,
    entry.payload.afterHash, currentHash, doc.acceptances || []);
}

function makeDocWriteProofIssue(context, payload) {
  return isDocWorkflowStrict(context) ? failure(payload) : warning(payload);
}

function isDocWorkflowStrict(context) {
  if (process.env.OFSL_AUDIT_TEST_MODE === '1') return false;
  const workflow = context.config?.documentGate?.docWorkflow;
  if (workflow?.enabled === false) return false;
  if (workflow?.requireDocOpForCreateUpdate === false) return false;
  return true;
}

function isLegacyBaselineEntry(entry) {
  const payload = entry?.payload || {};
  const rel = normalizePath(String(entry?.filePath || ''));
  return String(payload.operation || payload.type || '').trim() === 'legacy-doc-baseline' ||
    rel.includes(`/${LEGACY_BASELINE_SEGMENT}/`);
}

function legacyBaselineMatches(payload, oldHash) {
  if (!oldHash) return false;
  const baselineHash = normalizeHash(payload?.baselineHash || payload?.beforeHash || payload?.oldHash);
  return baselineHash === oldHash;
}

function buildMissingProofMessage(file, isLikelyExistingFile) {
  if (isLikelyExistingFile) {
    return `${file}: 未找到 doc-op proof；旧文档首次修改若尚未建立 baseline，可先补 legacy baseline 证据。`;
  }
  return `${file}: 未找到 doc-op proof；请使用 aiaudit doc create/update 写入文档，或补充匹配的 doc-op 证据。`;
}

function resolveChangedStatus(context, file) {
  const changed = (context.changedFiles || []).find((item) => normalizePath(String(item?.path || '')) === file);
  return String(changed?.status || '').trim();
}

function readGitHeadDocumentBytes(context, file) {
  const { spawnSync } = require('child_process');
  const changed = (context.changedFiles || []).find((item) => normalizePath(String(item?.path || '')) === file);
  const status = String(changed?.status || '').trim();
  const oldPath = String(changed?.oldPath || '').trim();
  const headFile = status.startsWith('R') && oldPath ? oldPath : file;
  const loaded = spawnSync('git', ['show', `HEAD:${headFile}`], { cwd: context.root, encoding: null, windowsHide: true });
  if (loaded.status !== 0 || !Buffer.isBuffer(loaded.stdout)) return { ok: false };
  return { ok: true, bytes: loaded.stdout };
}

function pickBestProofEntry(entries, currentHash, expectedBeforeHash = '') {
  if (!currentHash) return entries[0];
  const exact = entries.filter((entry) => normalizeHash(entry.payload?.afterHash) === currentHash);
  if (expectedBeforeHash) {
    const beforeMatch = exact.find((entry) => normalizeHash(entry.payload?.beforeHash) === expectedBeforeHash);
    if (beforeMatch) return beforeMatch;
  }
  return exact[0] || entries[0];
}

function pickNewFileProofChain(entries, currentHash) {
  const createEntries = entries.filter(isCreateProofEntry);
  for (const create of createEntries) {
    const reachableHashes = new Set([normalizeHash(create.payload?.afterHash)].filter(Boolean));
    if (reachableHashes.has(currentHash)) return { current: create, create };
    let changed = true;
    while (changed) {
      changed = false;
      for (const entry of entries) {
        if (!isWriteProofEntry(entry)) continue;
        const beforeHash = normalizeHash(entry.payload?.beforeHash);
        const afterHash = normalizeHash(entry.payload?.afterHash);
        if (!beforeHash || !afterHash || !reachableHashes.has(beforeHash) || reachableHashes.has(afterHash)) continue;
        reachableHashes.add(afterHash);
        changed = true;
        if (afterHash === currentHash) return { current: entry, create };
      }
    }
  }
  return { current: pickBestProofEntry(entries, currentHash), create: null };
}

function isCreateProofEntry(entry) {
  const operation = normalizeOperation(entry.payload?.operation);
  if (!operation) return entry.payload?.beforeHash === null;
  if (operation === 'doc.create.apply') return true;
  if (operation === 'doc.seed' || operation === LEGACY_CREATE_OPERATION) return entry.payload?.beforeHash === null;
  return false;
}

function isWriteProofEntry(entry) {
  const operation = normalizeOperation(entry.payload?.operation);
  if (operation === 'doc.update.apply' || operation === 'doc.closeout.apply' || operation === 'doc.split-section') {
    return true;
  }
  return operation === 'doc.seed'
    && String(entry.payload?.reason || '') === 'project-prompt-aiaudit-block'
    && entry.payload?.beforeHash !== null;
}

function describeCreateProofFailure(root, entries, currentHash) {
  const helper = require('./ChangedDocOpProofRules.js').describeCreateProofFailure;
  return helper(root, entries, currentHash);
}

function normalizeOperation(value) {
  return String(value || '').trim().toLowerCase();
}

function verifyVersionedInput(context, entry, expectedFile = '') {
  const proof = entry?.payload;
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) return false;
  const explicit = Object.hasOwn(proof, 'proofVersion');
  if (explicit && ![1, 2].includes(proof.proofVersion)) return false;
  const operation = normalizeOperation(proof.operation);
  if (operation === 'doc.split-section') {
    const strict = readStrictDocOperationEntry(context.root, entry);
    return strict.ok && verifyDocSplitSectionProof(strict.payload, expectedFile, context.root);
  }
  const isSessionOp = ['doc.create.apply', 'doc.update.apply'].includes(operation);
  const versioned = proof.proofVersion === 2 || Object.hasOwn(proof, 'operations') || Object.hasOwn(proof, 'operationsHash');
  if (!versioned && !Object.hasOwn(proof, 'sessionBindingCapsule')
    && !(isSessionOp && (proof.proofVersion === 1 || Boolean(proof.sessionId)))) {
    return true;
  }
  const strict = readStrictDocOperationEntry(context.root, entry);
  return strict.ok && verifyStrictDocProofSession(context, entry, strict.payload);
}

function readDocProofEntries(root) {
  const dir = path.join(root, DOC_OPS_ROOT);
  if (!fs.existsSync(dir)) return [];
  const files = [];
  walkJsonFiles(dir, files);
  return files.map((filePath) => {
    try {
      const payload = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return { filePath, payload };
    } catch {
      return null;
    }
  }).filter(Boolean);
}

function walkJsonFiles(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsonFiles(abs, out);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.json')) out.push(abs);
  }
}

function matchesDocPath(payload, file, root) {
  const normalizedFile = normalizePath(file);
  for (const key of DOC_PATH_FIELDS) {
    const raw = String(payload?.[key] || '').trim();
    if (!raw) continue;
    if (matchesDocFilePath(root, normalizePath(raw), normalizedFile)) return true;
  }
  if (normalizeOperation(payload?.operation) === HISTORY_ADOPTION_OPERATION && Array.isArray(payload?.targets)) {
    return payload.targets.some((target) => matchesDocFilePath(root, normalizePath(String(target?.file || '')), normalizedFile));
  }
  return false;
}

function resolveAdoptionProofChain(context, file, doc, matches, currentHash) {
  const relevant = [];
  for (const entry of matches) {
    if (normalizeOperation(entry.payload?.operation) !== HISTORY_ADOPTION_OPERATION && !isWriteProofEntry(entry)) continue;
    const loaded = readStrictDocOperationEntry(context.root, entry);
    if (!loaded.ok) return { ok: false, code: `adoption-operation-${loaded.code}` };
    relevant.push({ ...entry, payload: loaded.payload });
  }
  const roots = relevant.filter((entry) => normalizeOperation(entry.payload?.operation) === HISTORY_ADOPTION_OPERATION);
  if (roots.length !== 1 || matches.some((entry) => isCreateProofEntry(entry))) return { ok: false, code: 'adoption-root-ambiguous' };
  const root = roots[0];
  const payload = root.payload;
  if (!payload.targets?.some((target) => normalizePath(String(target?.file || '')) === normalizePath(file))) return { ok: false, code: 'adoption-target-path-mismatch' };
  const source = readDocMigrationSource(context.root, payload?.source);
  if (!source.ok) return { ok: false, code: `adoption-source-${source.code}` };
  const verified = verifyDocMigrationProof(payload, source.bytes, source.blobOid);
  if (!verified.ok) return { ok: false, code: `adoption-proof-${verified.code}` };
  const target = verified.targets.find((item) => normalizePath(item.file) === normalizePath(file));
  if (!target) return { ok: false, code: 'adoption-target-missing' };
  const templateId = String(doc?.metadata?.template || '').trim();
  const expectedTemplateHash = String(context.config?._templateBindings?.byId?.LogV1?.templateHash || '');
  if (templateId !== 'LogV1' || target.templateId !== templateId || !expectedTemplateHash || target.templateHash !== expectedTemplateHash) {
    return { ok: false, code: 'adoption-template-binding-mismatch' };
  }
  const updates = relevant.filter((entry) => isWriteProofEntry(entry));
  let hash = target.initialRawHash;
  let current = { ...payload, beforeHash: hash, afterHash: hash };
  const used = new Set();
  while (hash !== currentHash) {
    const next = updates.filter((entry) => !used.has(entry) && normalizeHash(entry.payload?.beforeHash) === hash);
    if (next.length !== 1) return { ok: false, code: next.length === 0 ? 'adoption-chain-gap' : 'adoption-chain-ambiguous' };
    const entry = next[0];
    const beforeHash = normalizeHash(entry.payload?.beforeHash);
    const afterHash = normalizeHash(entry.payload?.afterHash);
    if (entry.payload?.phase !== 'apply' || !isSha256Hash(beforeHash) || !isSha256Hash(afterHash) || beforeHash !== hash) {
      return { ok: false, code: 'adoption-chain-entry-invalid' };
    }
    used.add(entry);
    hash = afterHash;
    current = entry.payload;
    if (used.size > updates.length) return { ok: false, code: 'adoption-chain-cycle' };
  }
  if (used.size !== updates.length) return { ok: false, code: 'adoption-chain-orphan-write' };
  return { ok: true, root: payload, target, current: { payload: current },
    opIds: [payload.opId, ...[...used].map((entry) => entry.payload?.opId).filter(Boolean)] };
}

function readStrictDocOperationEntry(repoRoot, entry) {
  const opId = String(entry?.payload?.opId || '');
  if (!/^docop_[A-Za-z0-9_-]{1,160}$/.test(opId)) return { ok: false, code: 'proof-id-invalid' };
  const root = path.resolve(repoRoot);
  const proofRoot = path.resolve(root, DOC_OPS_ROOT);
  const expectedFile = path.join(proofRoot, `${opId}.json`);
  const candidate = path.resolve(String(entry.filePath || ''));
  if (!sameLocalPath(candidate, expectedFile)) return { ok: false, code: 'proof-path-invalid' };
  let fd;
  try {
    if (!sameLocalPath(realpath(proofRoot), proofRoot) || !sameLocalPath(realpath(candidate), candidate)) return { ok: false, code: 'proof-path-unsafe' };
    const pre = fs.lstatSync(candidate, { bigint: true });
    if (!pre.isFile() || pre.isSymbolicLink() || pre.nlink !== 1n || pre.size > 1024n * 1024n) return { ok: false, code: 'proof-path-unsafe' };
    fd = fs.openSync(candidate, fs.constants.O_RDONLY | Number(fs.constants.O_NOFOLLOW || 0));
    const before = fs.fstatSync(fd, { bigint: true });
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) break;
      offset += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    const post = fs.lstatSync(candidate, { bigint: true });
    if (offset !== bytes.length || !sameDocFileIdentity(pre, post) || !sameDocFileIdentity(before, after)
      || !sameDocFileIdentity(after, post, { crossStatApis: true })) return { ok: false, code: 'proof-read-race' };
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes) || text.startsWith('\uFEFF')) return { ok: false, code: 'proof-utf8-invalid' };
    const parsed = parseStrictJson(text);
    if (!parsed.ok || parsed.value.opId !== opId) return { ok: false, code: 'proof-json-invalid' };
    return { ok: true, payload: parsed.value };
  } catch { return { ok: false, code: 'proof-path-unsafe' }; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

function sameLocalPath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function realpath(value) {
  return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
}

function isSha256Hash(value) {
  return /^sha256:[a-f0-9]{64}$/.test(String(value || ''));
}

function computeDocumentHash(doc, fallbackPath) {
  const raw = typeof doc?.raw === 'string' ? doc.raw : readTextOrEmpty(fallbackPath);
  if (!raw) return '';
  return hashRawDocumentContent(raw);
}

function readTextOrEmpty(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return '';
  try { return fs.readFileSync(filePath, 'utf8'); } catch { return ''; }
}

function normalizeHash(value) {
  return String(value || '').trim();
}

module.exports = {
  collectDocWriteProofWarnings,
  verifyIndexRecoveryProofGroup,
  readDocProofEntries,
  readStrictDocOperationEntry,
  readGitHeadDocumentBytes,
  isSha256Hash,
  verifyVersionedInput,
  makeDocWriteProofIssue,
  isCreateProofEntry,
  isWriteProofEntry,
  normalizeOperation,
};
