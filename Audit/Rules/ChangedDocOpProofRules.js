// @aiep protected-docop-classification-plan#feature/protected-docop-classification
// @aiep protected-docop-classification-plan#feature/changed-docop-proof-validation
const fs = require('fs');
const path = require('path');
const { normalizePath } = require('../FileUtils.js');
const { hashRawDocumentContent } = require('../DocOperationProof.js');
const { parseStrictJson } = require('../DocMigrationOrigin.js');
const { readRecoveryOutputBytes } = require('../DocIndexRecoveryRender.js');
const { isDocOpProofReference } = require('../DocEvidence.js');
const { resolveSafeDocWriteTarget, normalizeRepoRelativePath } = require('../DocTargetResolver.js');
const { getDocumentGateConfig, isManagedMarkdown } = require('../DocumentGate/DocumentGateConfig.js');
const { discoverManagedDocumentsForRead } = require('../DocumentGate/DocumentGate.js');
const { parseMarkdownDocument } = require('../DocumentGate/MarkdownDocumentParser.js');
const {
  collectDocWriteProofWarnings, makeDocWriteProofIssue,
  readStrictDocOperationEntry, readGitHeadDocumentBytes, isSha256Hash, verifyVersionedInput, isCreateProofEntry, isWriteProofEntry,
  normalizeOperation,
} = require('./DocWriteProofRules.js');
const { verifyDocSessionAdoptionRecord, verifyResolvedDocTerminal } = require('../DocPortableSessionBinding.js');
const { createDocRawChainReader, isHeadBoundRefreshPayload } = require('../DocManagedRawChain.js');
const { verifyDocSplitSectionProof } = require('../DocSplitContract.js');
const { isDeepStrictEqual } = require('util');
const {
  hasExactKeys,
  isCanonicalDateTime,
  decodeUtf8DocumentBytes,
  buildVerifiedPromptSeedSnapshots,
  hasVerifiedPromptBlockChainToAncestor,
  checkDocSeedAuthenticity,
  verifyDocSeedCandidate,
  validateChangedDocSeeds,
} = require('./DocSeedProofVerifier.js');
const DOC_OPS_ROOT = path.join('.openfsn', 'aiaudit', 'doc-ops');
const DOC_PATH_FIELDS = ['file', 'path', 'docPath', 'documentPath', 'targetFile', 'targetPath', 'outputFile', 'outputPath', 'out', 'relPath'];

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function normalizeHash(value) {
  return String(value || '').trim();
}
function prepareChangedDocOpProofs(context, results, source) {
  if (context.options?.auditAll) return { byTarget: new Map(), targets: new Map(), archives: [], sessionAdoptions: [], seeds: [] };
  const changedDocOps = [...new Set((context.filePaths || [])
    .map((file) => normalizePath(String(file || '')))
    .filter(isDocOpProofReference))];
  const byTarget = new Map();
  const targetsByProof = new Map();
  const archives = [];
  const sessionAdoptions = [];
  const seeds = [];
  if (changedDocOps.length === 0) return { byTarget, targets: targetsByProof, archives, sessionAdoptions, seeds };

  const gateConfig = getDocumentGateConfig(context.config || {});
  for (const proofFile of changedDocOps) {
    const loaded = readChangedDocOperation(context, proofFile);
    if (!loaded.ok) {
      pushChangedDocOpIssue(context, results, proofFile, `无法严格读取 changed doc-op：${loaded.code}。`, source);
      continue;
    }

    const operation = normalizeOperation(loaded.payload.operation);
    if (operation === 'doc.seed') {
      seeds.push({ proofFile, loaded });
      continue;
    }
    if (operation === 'doc.archive') {
      archives.push({ proofFile, loaded, gateConfig });
      continue;
    }
    if (operation === 'doc.sessions.adopt.apply') {
      sessionAdoptions.push({ proofFile, loaded });
      continue;
    }

    const targets = collectChangedDocOpTargets(loaded.payload);
    if (targets.length === 0) {
      pushChangedDocOpIssue(context, results, proofFile, 'changed doc-op 没有可验证的文档目标。', source);
      continue;
    }
    for (const rawTarget of targets) {
      const normalized = normalizeRepoRelativePath(rawTarget);
      const target = normalized.value || '';
      if (normalized.error || !isManagedMarkdown(target, gateConfig)) {
        pushChangedDocOpIssue(context, results, proofFile,
          `changed doc-op 目标不是仓库内受管 Markdown：${normalized.error || target}。`, source, target);
        continue;
      }
      const targetEntry = { proofFile, opId: loaded.payload.opId, deleted: loaded.deleted };
      if (!targetsByProof.has(target)) targetsByProof.set(target, []);
      targetsByProof.get(target).push(targetEntry);
      if (!byTarget.has(target)) byTarget.set(target, []);
      if (!loaded.deleted) byTarget.get(target).push(loaded.payload.opId);
    }
  }
  return { byTarget, targets: targetsByProof, archives, sessionAdoptions, seeds };
}

async function validatePreparedChangedDocOps(context, prepared, results, source) {
  for (const { proofFile, loaded } of prepared.sessionAdoptions) {
    const entry = { filePath: path.join(context.root, ...proofFile.split('/')), payload: loaded.payload };
    const verified = verifyDocSessionAdoptionRecord(context, entry);
    if (!verified.ok) pushChangedDocOpIssue(context, results, proofFile,
      `doc.sessions.adopt proof 无法验证：${verified.code}。`, source, loaded.payload.file || '');
  }
  validateChangedDocSeeds(context, prepared.seeds, (proofFile, message, target) => {
    pushChangedDocOpIssue(context, results, proofFile, message, source, target);
  });
  for (const { proofFile, loaded, gateConfig } of prepared.archives) {
    await validateChangedDocArchive(context, proofFile, loaded, results, source, gateConfig);
  }
  const gateConfig = getDocumentGateConfig(context.config || {});
  for (const [target, entries] of prepared.targets) {
    if (documentRulesWillCheckProof(context, target)) continue;
    const requiredIds = entries.filter((entry) => !entry.deleted).map((entry) => entry.opId);
    await collectChangedTargetProofWarnings(context, target, results, source, gateConfig,
      entries[0]?.proofFile || '', requiredIds, validateChangedDocOpIds);
  }
}

function readChangedDocOperation(context, proofFile) {
  const opId = path.posix.basename(proofFile, '.json');
  const currentEntry = {
    filePath: path.join(context.root, ...proofFile.split('/')),
    payload: { opId },
  };
  if (fs.existsSync(currentEntry.filePath)) {
    const current = readStrictDocOperationEntry(context.root, currentEntry);
    return current.ok ? { ...current, deleted: false } : current;
  }

  const head = readGitHeadDocumentBytes(context, proofFile);
  if (!head.ok) return { ok: false, code: 'proof-missing-from-worktree-and-head' };
  const text = head.bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(head.bytes) || text.startsWith('\uFEFF')) {
    return { ok: false, code: 'proof-utf8-invalid' };
  }
  const parsed = parseStrictJson(text);
  if (!parsed.ok || parsed.value?.opId !== opId) return { ok: false, code: 'head-proof-json-invalid' };
  return { ok: true, payload: parsed.value, deleted: true };
}

function collectChangedDocOpTargets(payload) {
  const values = [];
  for (const key of DOC_PATH_FIELDS) {
    const value = payload?.[key];
    if (typeof value === 'string' && value.trim()) values.push(value.trim());
  }
  if (Array.isArray(payload?.targets)) {
    for (const target of payload.targets) {
      if (typeof target?.file === 'string' && target.file.trim()) values.push(target.file.trim());
    }
  }
  if (Array.isArray(payload?.identityManifest?.rebindings)) {
    for (const rebind of payload.identityManifest.rebindings) {
      if (typeof rebind?.file === 'string' && rebind.file.trim()) values.push(rebind.file.trim());
    }
  }
  return [...new Set(values)];
}

function documentRulesWillCheckProof(context, file) {
  const doc = context.documentMap?.[file];
  return Boolean(doc && !doc.parseError && !doc.gateBlocksStructuredRules
    && String(doc.metadata?.protocol || '').trim() === 'aiep@1.0');
}

async function collectChangedTargetProofWarnings(context, file, results, source, gateConfig, proofFile, requiredChangedDocOpIds = [], validateChangedDocOpIds = null) {
  const safe = resolveSafeDocWriteTarget({ root: context.root, file, create: false });
  if (!safe.ok && !['doc-target-missing', 'doc-parent-missing'].includes(safe.code)) {
    pushChangedDocOpIssue(context, results, proofFile, `目标文档路径不安全：${safe.code}。`, source, file);
    return;
  }

  let currentText = '';
  if (safe.ok) {
    const current = readRecoveryOutputBytes(context.root, file);
    if (!current.ok) {
      pushChangedDocOpIssue(context, results, proofFile, `无法安全读取当前目标文档：${current.code}。`, source, file);
      return;
    }
    currentText = decodeUtf8DocumentBytes(current.bytes);
    if (currentText === null) {
      pushChangedDocOpIssue(context, results, proofFile, '当前目标文档不是严格 UTF-8。', source, file);
      return;
    }
  }

  let doc = context.documentMap?.[file] || null;
  if (safe.ok && (!doc || doc.parseError || doc.gateBlocksStructuredRules)) {
    const readContext = cloneDocProofReadContext(context);
    // 此处仅解析目标文档是否具备合法受管结构（front matter、模板、必填节与容量）；
    // 须关闭 acceptanceCommands，避免待验/失鲜的验收命令把合法文档判成 doc = null 而掩盖 changed doc-op 校验。
    const structureGateConfig = {
      ...gateConfig,
      acceptanceCommands: {
        ...(gateConfig.acceptanceCommands || {}),
        enabled: false,
      },
    };
    readContext.config = {
      ...(readContext.config || {}),
      documentGate: {
        ...(readContext.config?.documentGate || {}),
        acceptanceCommands: {
          ...(readContext.config?.documentGate?.acceptanceCommands || {}),
          enabled: false,
        },
      },
    };
    const discovery = await discoverManagedDocumentsForRead(readContext, {
      gateConfig: structureGateConfig,
      onlyFiles: [file],
    });
    doc = discovery.docs?.[file] || null;
  }
  if (safe.ok && !doc) {
    pushChangedDocOpIssue(context, results, proofFile, '目标文档存在但不符合可验证的受管文档结构。', source, file);
    return;
  }

  const old = readGitHeadDocumentBytes(context, file);
  let oldDoc = context.oldDocumentMap?.[file] || null;
  if (old.ok) {
    const oldText = decodeUtf8DocumentBytes(old.bytes);
    if (oldText === null) {
      pushChangedDocOpIssue(context, results, proofFile, 'HEAD 目标文档不是严格 UTF-8，无法验证原始哈希。', source, file);
      return;
    }
    const parsedOld = await parseMarkdownDocument(oldText, getDocumentParseOptions(gateConfig));
    oldDoc = { raw: oldText, body: parsedOld.frontMatter?.body || '' };
  }

  const validationContext = cloneDocProofReadContext(context);
  validationContext.documentMap[file] = { ...(doc || {}), raw: currentText };
  if (oldDoc) validationContext.oldDocumentMap[file] = oldDoc;
  collectDocWriteProofWarnings(validationContext, file, validationContext.documentMap[file], results, source,
    requiredChangedDocOpIds, validateChangedDocOpIds);
}

async function validateChangedDocArchive(context, proofFile, loaded, results, source, gateConfig) {
  const payload = loaded.payload;
  const archiveFile = normalizeRepoRelativePath(payload.file);
  const sourceFile = normalizeRepoRelativePath(payload.sourceFile);
  if (archiveFile.error || sourceFile.error || !hasExactKeys(payload, [
    'opId', 'operation', 'phase', 'file', 'sourceFile', 'template', 'templateHash', 'beforeHash',
    'afterHash', 'inputHash', 'previewHash', 'sessionId', 'changedRangeHint', 'reason', 'command', 'datetime',
  ]) || payload.operation !== 'doc.archive' || payload.phase !== 'archive' || payload.beforeHash !== null
    || !isSha256Hash(payload.afterHash) || !String(payload.reason || '').trim()
    || payload.template !== '' || payload.templateHash !== '' || payload.inputHash !== ''
    || payload.previewHash !== '' || payload.sessionId !== '' || payload.changedRangeHint !== ''
    || !isDeepStrictEqual(payload.command, {}) || !isCanonicalDateTime(payload.datetime)) {
    pushChangedDocOpIssue(context, results, proofFile, 'doc.archive 字段或固定目标不符合正式合同。', source, sourceFile.value || '');
    return;
  }

  const expected = new RegExp(`^\\.openfsn/aiaudit/doc-archive/\\d{4}-\\d{2}-\\d{2}/${escapeRegExp(sourceFile.value)}$`);
  if (archiveFile.value !== payload.file || sourceFile.value !== payload.sourceFile || !expected.test(archiveFile.value)) {
    pushChangedDocOpIssue(context, results, proofFile, 'doc.archive 未绑定其规范来源与固定归档路径。', source, sourceFile.value);
    return;
  }

  const archive = resolveSafeDocWriteTarget({ root: context.root, file: archiveFile.value, create: false });
  if (loaded.deleted) {
    pushChangedDocOpIssue(context, results, proofFile,
      archive.ok ? '归档内容仍存在，但其 doc.archive 证明已删除。' : 'doc.archive 证明与归档正文同时删除，当前没有正式归档保留合同允许双删。',
      source, sourceFile.value);
    return;
  }
  if (!archive.ok) {
    pushChangedDocOpIssue(context, results, proofFile, `doc.archive 目标不可读取：${archive.code}。`, source, sourceFile.value);
    return;
  }
  const bytes = readRecoveryOutputBytes(context.root, archiveFile.value);
  if (!bytes.ok || hashRawDocumentContent(decodeUtf8DocumentBytes(bytes.bytes) ?? '') !== payload.afterHash) {
    pushChangedDocOpIssue(context, results, proofFile, 'doc.archive afterHash 与安全读取的归档原始字节不一致。', source, sourceFile.value);
    return;
  }

  const archiveText = decodeUtf8DocumentBytes(bytes.bytes);
  if (archiveText === null) {
    pushChangedDocOpIssue(context, results, proofFile, 'doc.archive 原始字节不是严格 UTF-8。', source, sourceFile.value);
    return;
  }
  const parsed = await parseMarkdownDocument(archiveText, getDocumentParseOptions(gateConfig));
  if (!/^aiep@\d+\.\d+$/.test(String(parsed.frontMatter?.data?.protocol || '').trim())) {
    pushChangedDocOpIssue(context, results, proofFile, 'doc.archive 原始文档不含有效 AIEP protocol。', source, sourceFile.value);
    return;
  }
  const sourceTarget = resolveSafeDocWriteTarget({ root: context.root, file: sourceFile.value, create: false });
  if (sourceTarget.ok) {
    if (hasValidArchiveIdentityRebind(context, sourceFile.value, payload.opId)) return;
    pushChangedDocOpIssue(context, results, proofFile, 'doc.archive 目标未按正式操作从原路径移除。', source, sourceFile.value);
    return;
  }
  if (!['doc-target-missing', 'doc-parent-missing'].includes(sourceTarget.code)) {
    pushChangedDocOpIssue(context, results, proofFile, 'doc.archive 目标未按正式操作从原路径移除。', source, sourceFile.value);
    return;
  }
  const old = readGitHeadDocumentBytes(context, sourceFile.value);
  if (!old.ok || hashRawDocumentContent(old.bytes) === payload.afterHash) return;
  const validationContext = cloneDocProofReadContext(context);
  validationContext.documentMap[sourceFile.value] = {
    raw: archiveText,
    body: parsed.frontMatter?.body || '',
    metadata: parsed.frontMatter?.data || {},
    acceptances: parsed.acceptanceItems || [],
  };
  if (old.ok) {
    const oldText = decodeUtf8DocumentBytes(old.bytes);
    if (oldText === null) {
      pushChangedDocOpIssue(context, results, proofFile, 'HEAD 归档源文档不是严格 UTF-8。', source, sourceFile.value);
      return;
    }
    const parsedOld = await parseMarkdownDocument(oldText, getDocumentParseOptions(gateConfig));
    validationContext.oldDocumentMap[sourceFile.value] = { raw: oldText, body: parsedOld.frontMatter?.body || '' };
  }
  collectDocWriteProofWarnings(validationContext, sourceFile.value,
    validationContext.documentMap[sourceFile.value], results, source);
}

function hasValidArchiveIdentityRebind(context, sourceFile, archiveOpId) {
  const { readDocProofEntries, verifyIndexRecoveryProofGroup } = require('./DocWriteProofRules.js');
  const proofEntries = readDocProofEntries(context.root);
  const rebindEntries = proofEntries.filter((entry) => normalizeOperation(entry.payload?.operation) === 'doc.index.identity-rebind.apply'
    && Array.isArray(entry.payload?.identityManifest?.rebindings)
    && entry.payload.identityManifest.rebindings.some((item) => item?.archiveOpId === archiveOpId
      && normalizeRepoRelativePath(item?.file).value === sourceFile));
  if (rebindEntries.length !== 1) return false;
  const strict = readStrictDocOperationEntry(context.root, rebindEntries[0]);
  if (!strict.ok || !isDeepStrictEqual(strict.payload, rebindEntries[0].payload)) return false;
  const rootOpId = String(strict.payload?.identityManifest?.recoveryRootOpId || '').trim();
  if (!/^docop_[A-Za-z0-9_-]{1,160}$/.test(rootOpId)) return false;
  const group = verifyIndexRecoveryProofGroup(context, rootOpId, proofEntries);
  return Boolean(group.ok
    && group.opIds?.includes(archiveOpId)
    && group.identity?.identityManifest?.rebindings?.some((item) => item?.archiveOpId === archiveOpId
      && normalizeRepoRelativePath(item?.file).value === sourceFile));
}

function cloneDocProofReadContext(context) {
  return {
    ...context,
    documentMap: { ...(context.documentMap || {}) },
    oldDocumentMap: { ...(context.oldDocumentMap || {}) },
    documentIndex: { ...(context.documentIndex || {}) },
    documentIndexCollisions: [...(context.documentIndexCollisions || [])],
  };
}

function getDocumentParseOptions(gateConfig) {
  return {
    rulePattern: gateConfig.rulePattern,
    featureItemPattern: gateConfig.implementationTracking?.featureItemPattern,
    acceptanceItemPattern: gateConfig.implementationTracking?.acceptanceItemPattern,
  };
}

function pushChangedDocOpIssue(context, results, proofFile, message, source, target = '') {
  results.push(makeDocWriteProofIssue(context, {
    id: 'document-rules.doc-write-proof-mismatch',
    message: `${target ? `${target}: ` : ''}changed doc-op ${proofFile} 真实性校验失败：${message}`,
    files: [proofFile, ...(target ? [target] : [])],
    source,
    tags: ['docs', 'document-rules', 'doc-write-proof'],
  }));
}

function validateChangedDocOpIds(input) {
  const { context, file, doc, requiredIds, matches, proofEntries, currentHash, oldHash,
    candidate, adoption, recovery, proofOnlyHeadSnapshot } = input;
  if (!requiredIds.length) return [];
  const failures = [];
  const rawContext = { ...context, hostRoot: context.hostRoot || path.join(context.root, '.openfsn', 'aiaudit') };
  const rawReader = createDocRawChainReader(rawContext, file);
  const requiredIdSet = new Set(requiredIds);
  const acceptanceItems = doc?.acceptances || [];
  const changed = (context.changedFiles || []).find((item) => normalizePath(String(item?.path || '')) === normalizePath(file));
  const isNewFile = ['A', '??'].includes(String(changed?.status || '').trim());
  for (const opId of requiredIds) {
    const sameIdEntries = proofEntries.filter((item) => item.payload?.opId === opId);
    const matchCandidates = matches.filter((item) => item.payload?.opId === opId);
    const entryCandidates = matchCandidates.length > 0
      ? matchCandidates
      : sameIdEntries.filter((item) => collectChangedDocOpTargets(item.payload)
        .some((target) => normalizePath(target) === normalizePath(file)));
    const entry = sameIdEntries.length === 1 && entryCandidates.length === 1 ? entryCandidates[0] : null;
    if (!entry) { failures.push(opId); continue; }
    const strict = readStrictDocOperationEntry(context.root, entry);
    if (!strict.ok || !isDeepStrictEqual(strict.payload, entry.payload) || !verifyVersionedInput(context, entry)) {
      failures.push(opId);
      continue;
    }
    const payload = strict.payload;
    const operation = String(payload.operation || '').trim().toLowerCase();
    const comparable = { ...payload };
    delete comparable.opId;
    const copied = proofEntries.some((item) => item.payload?.opId !== opId
      && isDeepStrictEqual((({ opId: _otherId, ...rest }) => rest)(item.payload || {}), comparable));
    if (copied) { failures.push(opId); continue; }

    const sessionStatus = verifySessionBoundDocOperation(context, entry, file);
    if (sessionStatus === 'valid') continue;
    if (sessionStatus === 'invalid') { failures.push(opId); continue; }
    if (recovery) {
      if (!recovery.ok || !recovery.opIds?.includes(opId)) failures.push(opId);
      continue;
    }

    const hasPortableBinding = [1, 2].includes(payload.proofVersion) || Boolean(payload.sessionBindingCapsule);
    const hasApplyBinding = payload.phase === 'apply'
      && normalizePath(payload.file) === normalizePath(file)
      && isSha256Hash(payload.beforeHash)
      && isSha256Hash(payload.afterHash);
    // doc.closeout.apply 不含 session/capsule，改由 closeout 命令契约与 DocManagedRawChain receipt 链验证真实性。
    const canVerifyApplyChain = hasApplyBinding && (
      (operation === 'doc.update.apply' && hasPortableBinding)
      || (operation === 'doc.closeout.apply'
        && payload.command?.subcommand === 'closeout'
        && payload.command?.phase === 'apply'
        && payload.notAuditDecision === true)
    );
    let linked = false;
    if (canVerifyApplyChain) {
      // 正文已提交时，收口可能是 HEAD 证明链中的历史操作，须追溯至可信的原始字节锚点。
      const useRootedHistory = isNewFile || (proofOnlyHeadSnapshot && operation === 'doc.closeout.apply');
      linked = rawReader.hasManagedRawChain(useRootedHistory ? '' : oldHash, currentHash, acceptanceItems, opId);
      if (!linked && !isNewFile) {
        const refreshAnchors = [...new Set([payload.beforeHash, candidate?.current?.payload?.beforeHash].filter(isSha256Hash))];
        for (const anchorBeforeHash of refreshAnchors) {
          if (rawReader.hasHeadBoundRefreshContinuation(oldHash, anchorBeforeHash, currentHash, acceptanceItems)) {
            linked = rawReader.hasManagedRawChain(anchorBeforeHash, currentHash, acceptanceItems, opId);
            if (linked) break;
          }
        }
      }
    } else if (operation === 'doc.create.apply' && payload.phase === 'apply'
      && normalizePath(payload.file) === normalizePath(file) && payload.beforeHash === null
      && isSha256Hash(payload.afterHash) && hasPortableBinding && isNewFile) {
      linked = rawReader.matchesManagedCreate(payload.afterHash, opId)
        && (payload.afterHash === currentHash || rawReader.hasManagedRawChain(payload.afterHash, currentHash, acceptanceItems));
    } else if (operation === 'doc.proof.refresh') {
      const proofName = path.basename(String(entry.filePath || ''));
      if (isSha256Hash(oldHash) && isHeadBoundRefreshPayload(rawContext, file, oldHash, proofName, payload)) {
        const before = normalizeHash(payload.beforeHash);
        const after = normalizeHash(payload.afterHash);
        linked = (after === currentHash && candidate?.current?.payload?.opId === opId)
          || (before !== after && (
            rawReader.hasHeadBoundRefreshContinuation(oldHash, candidate?.current?.payload?.beforeHash || payload.beforeHash,
              currentHash, acceptanceItems, opId)
            || matches.some((other) => {
              if (other === entry) return false;
              const otherOpId = String(other?.payload?.opId || '');
              if (!requiredIdSet.has(otherOpId)) return false;
              if (readGitHeadDocumentBytes(context, `.openfsn/aiaudit/doc-ops/${otherOpId}.json`).ok) return false;
              const strictOther = readStrictDocOperationEntry(context.root, other);
              return strictOther.ok
                && isDeepStrictEqual(strictOther.payload, other.payload)
                && strictOther.payload.operation === 'doc.update.apply'
                && normalizeHash(strictOther.payload.beforeHash) === after
                && verifySessionBoundDocOperation(context, other, file) === 'valid';
            })
          ));
      }
    } else if (operation === 'doc.split-section') {
      const useRootedHistory = isNewFile || proofOnlyHeadSnapshot;
      linked = verifyDocSplitSectionProof(payload, file, context.root)
        && rawReader.hasManagedRawChain(useRootedHistory ? '' : oldHash, currentHash, acceptanceItems, opId);
    } else if (operation === 'doc.recover-acceptance.apply' || operation === 'doc.retire-acceptance.apply') {
      linked = rawReader.hasManagedRawChain(isNewFile ? '' : oldHash, currentHash, acceptanceItems, opId);
    } else if (operation === 'doc.history.adopt.apply') {
      linked = Boolean(adoption?.opIds?.includes(opId));
    } else if (operation === 'doc.index.recovery.apply' || operation === 'doc.index.identity-rebind.apply') {
      const rootOpId = operation === 'doc.index.recovery.apply'
        ? opId : String(payload.identityManifest?.recoveryRootOpId || payload.recoveryRootOpId || '');
      const group = require('./DocWriteProofRules.js').verifyIndexRecoveryProofGroup(context, rootOpId, proofEntries);
      linked = Boolean(group.ok && group.opIds?.includes(opId));
    }
    if (!linked) failures.push(opId);
  }
  return failures;
}

function verifySessionBoundDocOperation(context, entry, file) {
  const proof = entry.payload || {};
  if (!['doc.create.apply', 'doc.update.apply'].includes(proof.operation)
    || proof.phase !== 'apply' || normalizePath(proof.file) !== normalizePath(file)
    || !isSha256Hash(proof.afterHash)
    || (proof.operation === 'doc.create.apply' ? proof.beforeHash !== null : !isSha256Hash(proof.beforeHash))
    || !proof.sessionId) return 'unbound';
  const binding = typeof context.portableSessionResolver === 'function'
    ? context.portableSessionResolver(proof, entry)
    : require('../DocPortableSessionBinding.js').resolveDocSessionBinding(context, proof, entry);
  if (!binding.ok) return binding.code === 'portable-session-missing' ? 'unbound' : 'invalid';
  if (!['local', 'portable', 'adopted'].includes(binding.source)) return 'invalid';
  // Portable/adopted sessions have already been re-bound to context.root by the resolver.
  return verifyResolvedDocTerminal(proof, binding, context.root) ? 'valid' : 'invalid';
}

function describeCreateProofFailure(root, entries, currentHash, helpers) {
  const limit = 4096;
  const outputLimit = 3;
  const hasCreate = entries.some(helpers.isCreateProofEntry);
  const diagnostic = { reason: hasCreate ? 'create-proof-chain-disconnected' : 'create-proof-missing',
    currentHash: diagnosticHash(currentHash), reachableFrontier: [], currentSideBoundary: [], truncated: entries.length > limit };
  if (!hasCreate) return diagnostic;
  const roots = new Set();
  const forward = new Map();
  const reverse = new Map();
  for (const entry of entries.slice(0, limit)) {
    const proofPath = diagnosticProofPath(root, entry.filePath);
    const afterHash = diagnosticHash(entry.payload?.afterHash);
    if (!proofPath || !afterHash) continue;
    if (helpers.isCreateProofEntry(entry)) roots.add(afterHash);
    const beforeHash = diagnosticHash(entry.payload?.beforeHash);
    if (!helpers.isWriteProofEntry(entry) || !beforeHash) continue;
    const edge = { path: proofPath, beforeHash, afterHash };
    if (!forward.has(beforeHash)) forward.set(beforeHash, []);
    if (!reverse.has(afterHash)) reverse.set(afterHash, []);
    forward.get(beforeHash).push(edge);
    reverse.get(afterHash).push(edge);
  }
  const reachable = new Set(roots);
  const queue = [...roots];
  let cursor = 0;
  for (; cursor < queue.length && cursor < limit; cursor++) {
    for (const edge of forward.get(queue[cursor]) || []) {
      if (reachable.has(edge.afterHash)) continue;
      reachable.add(edge.afterHash);
      queue.push(edge.afterHash);
    }
  }
  diagnostic.truncated ||= cursor < queue.length;
  const frontier = [...reachable].filter((value) => !(forward.get(value) || []).some((edge) => edge.afterHash !== value));
  diagnostic.reachableFrontier = frontier.sort().slice(0, outputLimit);
  diagnostic.truncated ||= frontier.length > outputLimit;
  const visited = new Set([diagnostic.currentHash]);
  const currentSide = diagnostic.currentHash ? [diagnostic.currentHash] : [];
  const boundary = [];
  cursor = 0;
  for (; cursor < currentSide.length && cursor < limit; cursor++) {
    for (const edge of reverse.get(currentSide[cursor]) || []) {
      if (reachable.has(edge.beforeHash)) continue;
      if (!reverse.has(edge.beforeHash)) boundary.push(edge);
      if (visited.has(edge.beforeHash)) continue;
      visited.add(edge.beforeHash);
      currentSide.push(edge.beforeHash);
    }
  }
  diagnostic.truncated ||= cursor < currentSide.length || boundary.length > outputLimit;
  diagnostic.currentSideBoundary = boundary.sort((left, right) => left.path.localeCompare(right.path)).slice(0, outputLimit);
  return diagnostic;
}

function diagnosticHash(value) {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value) ? value : '';
}

function sameLocalPath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function diagnosticProofPath(root, proofPath) {
  if (typeof proofPath !== 'string' || /[\u0000-\u001f\u007f]/.test(proofPath)) return '';
  const proofRoot = path.resolve(root, DOC_OPS_ROOT);
  const absolute = path.resolve(proofPath);
  const relative = path.relative(proofRoot, absolute);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return '';
  try {
    let current = proofRoot;
    if (!fs.lstatSync(current).isDirectory() || fs.lstatSync(current).isSymbolicLink()) return '';
    if (!sameLocalPath(fs.realpathSync(current), current)) return '';
    const segments = relative.split(path.sep);
    for (const [index, segment] of segments.entries()) {
      current = path.join(current, segment);
      const stat = fs.lstatSync(current);
      const leaf = index === segments.length - 1;
      if (stat.isSymbolicLink() || (leaf ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) return '';
    }
    return `${DOC_OPS_ROOT.split(path.sep).join('/')}/${relative.split(path.sep).join('/')}`;
  } catch { return ''; }
}


function buildVersionedMismatchMessage(file, invalidEntries) {
  const opIds = [...new Set((invalidEntries || []).map((entry) => {
    const rawOpId = entry?.payload?.opId;
    if (typeof rawOpId === 'string' && /^docop_[A-Za-z0-9_-]{1,160}$/.test(rawOpId)) return rawOpId;
    return path.basename(String(entry?.filePath || ''), '.json').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, 80);
  }).filter(Boolean))];
  const summary = opIds.length > 5 ? `${opIds.slice(0, 5).join(', ')}…（共 ${opIds.length} 条）` : opIds.join(', ');
  const suffix = opIds.length > 0 ? `（opId=${summary}）` : '';
  return `${file}: doc-op 版本、有序输入摘要或原会话绑定校验失败${suffix}。`;
}

module.exports = {
  prepareChangedDocOpProofs,
  validatePreparedChangedDocOps,
  validateChangedDocOpIds,
  checkDocSeedAuthenticity,
  verifyDocSeedCandidate,
  buildVerifiedPromptSeedSnapshots,
  hasVerifiedPromptBlockChainToAncestor,
  buildVersionedMismatchMessage,
  describeCreateProofFailure: (root, entries, currentHash) => describeCreateProofFailure(root, entries, currentHash, { isCreateProofEntry, isWriteProofEntry }),
};
