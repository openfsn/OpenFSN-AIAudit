// @aiep context-budget-observability-extension-plan#feature/doc-update-form-session
// @aiep context-budget-observability-extension-plan#feature/doc-session-transaction
// @aiep context-budget-observability-extension-plan#feature/doc-op-log
// @aiep context-budget-observability-extension-plan#feature/doc-write-hash-proof
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { canonicalizeTextBytes } = require('./Template/CanonicalHash.js');
const { readDocFieldInput } = require('./LargeFieldPolicy.js');
const {
  SUPPORTED_SECTIONS,
  fieldsForSection,
  findTemplateSlot,
  listWritableSections,
  updateSessionAnswerState,
  resolveUpdateAction,
  validateUpdateAnswerMap,
} = require('./DocAnswerValidation.js');
const {
  DOC_UPDATE_SESSION_TTL_MS,
  createDocSessionId,
  createDocSessionStore,
  readDocAnswersFile,
} = require('./DocSessionStore.js');
const {
  hashRawDocumentContent,
} = require('./DocOperationProof.js');
const {
  guardManagedDocWriteTarget,
  summarizeTarget,
} = require('./DocWriteGuard.js');
const {
  buildEngineSnapshot,
  validateEngineSnapshot,
} = require('./EngineSnapshot.js');
const { createAcceptanceRecordOperations } = require('./DocUpdateAcceptanceRecords.js');
const { canRepairTrustedTemplate, validateTemplateRepairSession, metadataChangedSections } = require('./DocUpdateMetadata.js');
const { resolveTitleRepairMode, matchesTitleSummarySource } = require('./DocTitleBodyRepair.js');
const { canRepairIndexTitle, validateTitleIndexBinding, validateTitleIndexSources } = require('./DocIndexTitleRepair.js');
const { countAcceptancePassRecords, resolveAcceptanceEvidenceRepair, resolveAcceptanceOrderRepair, validateRenderedUpdate } = require('./DocUpdatePreviewGate.js');
const { renderSingleUpdate } = require('./DocUpdateSingleRendering.js');
const { renderLogicalUpdate } = require('./DocLogicalRendering.js');
const { validateLogicalInput } = require('./DocLogicalInput.js');
const { identity: captureDocumentIdentity, sameIdentity } = require('./DocSingleWriteTransaction.js');
const { recoverDocWriteTransactions } = require('./DocSessionStore.js');
const { commitUpdateSession } = require('./DocUpdateApplyCommit.js');
const { refreshProof, runDocRefreshProofsCommand } = require('./DocRefreshProofCommand.js');
const { locateSectionBounds, scanHeadings } = require('./DocSectionLocator.js');
const { resolveOptionalSectionBootstrap, findSectionBounds, prependToSection, findInsertOffsetAfterGuidance } = require('./DocUpdateOptionalSection.js');
const { inspectUpdateAcceptance, migrateUpdateAcceptance, isAcceptanceLifecycleDiagnostics } = require('./DocUpdateReceiptLifecycle.js');
const { BODY_SECTIONS } = require('./DocUpdateLineReplacement.js');
const { hasCapacityFailure, changedBodySections: changedExistingBodySections, stripRepeatedGuidance } = require('./DocUpdateCapacityRepair.js');
const changedBodySections = (session) => [...new Set([...changedExistingBodySections(session), ...(session.optionalSectionBootstrap || session.acceptanceSectionBootstrap ? ['tableOfContents'] : [])])];
const acceptanceRecords = createAcceptanceRecordOperations({
  findSectionBounds,
  sha256CanonicalText,
  failure,
});

async function runDocUpdateCommand(context, options) {
  if (options.refreshProof) return refreshProof(context, options);
  const phase = String(options.docPhase || '').trim() || 'start';
  if (phase === 'start') {
    const started = await startUpdateSession(context, options);
    if (!started.ok || !options.apply) return started;
    const preview = await previewUpdateSession(context, { session: started.session.id });
    if (!preview.ok) return preview;
    return applyUpdateSession(context, { session: started.session.id });
  }
  if (phase === 'answer') return answerUpdateSession(context, options);
  if (phase === 'preview') return previewUpdateSession(context, options);
  if (phase === 'apply') return applyUpdateSession(context, options);
  return failure(phase, `未知的 update 阶段：${phase}`);
}

async function startUpdateSession(context, options) {
  const file = normalizeRepoPath(options.file);
  if (file.error) return failure('start', file.error);
  const section = String(options.section || '').trim();
  const abs = path.join(context.root, file.value);
  if (!fs.existsSync(abs)) return failure('start', `目标文档不存在：${file.value}`);
  const managed = await guardManagedDocWriteTarget(context, file.value, 'start', failure);
  const raw = managed.ok || managed.target?.managed ? fs.readFileSync(abs, 'utf8') : '';
  const templateRepair = !managed.ok && canRepairTrustedTemplate(context, managed.target, file.value, raw);
  const titleRepair = !managed.ok && resolveTitleRepairMode(context, managed.target, file.value, section, raw);
  const indexTitleRepair = !managed.ok && canRepairIndexTitle(managed.target, file.value, section);
  const acceptanceRepair = managed.ok
    ? null
    : resolveAcceptanceEvidenceRepair(managed.target?.diagnostics, section);
  const orderRepair = managed.ok ? null : resolveAcceptanceOrderRepair(managed.target?.diagnostics, section, options.action);
  const lifecycleRepair = !managed.ok && managed.target?.managed && isAcceptanceLifecycleDiagnostics(managed.target?.diagnostics);
  if (!managed.ok) {
    if (acceptanceRepair || orderRepair || lifecycleRepair || templateRepair || titleRepair || indexTitleRepair) {
      managed.ok = true;
    } else {
    const payload = managed.errorPayload;
    if (payload.failureKind === 'unsupported-target') {
      payload.fallbackScope = { file: file.value, sectionOrField: section };
      payload.failedInvocation = buildStartInvocation(file.value, section, options.action);
      payload.fallbackRequirements = [
        '确认目标确实不属于 AIAudit 受管 Markdown，而不是参数或内容错误。',
        '执行前记录 failedInvocation、具体 reason 和精确 file/sectionOrField；不得扩大范围。',
      ];
    }
    return payload;
    }
  }

  const acceptanceBaseline = await inspectUpdateAcceptance(context, file.value, raw);
  if (!acceptanceBaseline.ok) return failure('start', acceptanceBaseline.message, { code: acceptanceBaseline.code, file: file.value });
  const templateId = readFrontMatterValue(raw, 'template') || '';
  const bindingCheck = validateUpdateTemplateBinding(context, templateId, null, 'start');
  if (bindingCheck) return bindingCheck;
  const templateSlot = findTemplateSlot(context, templateId, section);
  const sectionLocation = locateSectionBounds(raw, section);
  if (sectionLocation.status === 'ambiguous') {
    return failure('start', `section 重复，无法唯一定位：${section}`, {
      code: 'doc-update-section-ambiguous',
      failureKind: 'invalid-target',
      file: file.value,
      section,
      matchCount: sectionLocation.matches.length,
      nextSteps: ['先消除重复 H2，使 section ID 在目标文档中唯一，再重新启动同一 section 的 update 会话。'],
    });
  }
  const hasSection = sectionLocation.status === 'found';
  const acceptanceSectionBootstrap = acceptanceRecords.shouldBootstrap(context, templateId, section, hasSection, templateSlot, raw)
    ? templateSlot
    : null;
  const optionalSectionBootstrap = !hasSection && managed.target?.valid
    ? resolveOptionalSectionBootstrap(context, templateId, section, raw) : null;
  const dynamicSection = Boolean(!SUPPORTED_SECTIONS[section] && (hasSection || optionalSectionBootstrap));
  if (section && !hasSection && !acceptanceSectionBootstrap && !optionalSectionBootstrap) {
    const headingMatches = scanHeadings(raw).filter((heading) => heading.id === section);
    if (headingMatches.length === 1) {
      const heading = headingMatches[0];
      const message = `section「${section}」位于 ${file.value}:${heading.line + 1} 的 H${heading.level} 标题；doc update 当前仅支持 H2。`;
      const parentSection = findUniqueParentSection(raw, heading);
      const nextSteps = [message];
      if (parentSection) {
        nextSteps.push(`父 H2「${parentSection.id}」位于第 ${parentSection.line} 行；请先检查该 section 支持的 action、fields 与长度门禁，再使用 doc update 更新正文。`);
      }
      nextSteps.push('正文请通过 doc update 受管会话更新；需要拆分标题时使用 doc split-section。');
      return failure('start', message, {
        code: 'doc-update-section-level-unsupported',
        failureKind: 'invalid-input',
        file: file.value,
        section,
        supportedHeadingLevels: [2],
        matchCount: headingMatches.length,
        headingMatches: [{ id: heading.id, level: heading.level, line: heading.line + 1 }],
        ...(parentSection ? { parentSection } : {}),
        nextSteps,
      });
    }
    if (headingMatches.length > 1) {
      const reportedMatches = headingMatches.map((heading) => ({
        id: heading.id,
        level: heading.level,
        line: heading.line + 1,
      }));
      const locations = reportedMatches.map((heading) => `H${heading.level} 第 ${heading.line} 行`).join('、');
      const message = `section「${section}」对应多个标题（${locations}），doc update 当前仅支持唯一 H2；请先消除标题歧义。`;
      return failure('start', message, {
        code: 'doc-update-section-ambiguous',
        failureKind: 'invalid-target',
        file: file.value,
        section,
        matchCount: reportedMatches.length,
        headingMatches: reportedMatches,
        nextSteps: [
          message,
          '标题歧义消除并形成唯一 H2 后，再使用 doc update 受管会话更新正文；需要拆分标题时使用 doc split-section。',
        ],
      });
    }
    return failure('start', `section not locatable：${section}`, {
      code: 'doc-update-section-not-found',
      failureKind: 'invalid-input',
      file: file.value,
      section,
      supportedSections: listWritableSections(context, templateId, raw),
      nextSteps: [
        `aiaudit doc diagnose --file ${quotePath(file.value)} --section ${quotePath(section)} --json`,
        `aiaudit doc show --file ${quotePath(file.value)} --json`,
        '从实际 section ID 中选择目标后，重新启动同一文件、同一 section 的 doc update 会话。',
      ],
    });
  }
  if (!section && (options.action || options.recordId)) return failure('start', '文档级会话的 action/selector 应由 operations 指定。', { code: 'doc-logical-input-invalid' });
  const action = section ? resolveUpdateAction(section, templateSlot, dynamicSection, options.action, failure)
    : { value: 'document', supportedActions: ['document'] };
  if (action.errorPayload) return action.errorPayload;
  if (optionalSectionBootstrap && action.value === 'replace-line') return failure('start', 'replace-line 只能替换已存在 section 的原始行。', { code: 'doc-update-section-not-found' });
  if (action.value === 'move-record' && !orderRepair) return failure('start', 'move-record 仅用于修复单一 acceptanceRecords 倒序诊断。', { code: 'doc-update-record-move-not-required' });
  if (acceptanceSectionBootstrap && action.value === 'replace-record') {
    return failure('start', 'section not locatable：acceptanceRecords；replace-record 只能替换已存在的记录。');
  }
  const replacement = action.value === 'replace-record'
    ? acceptanceRecords.resolveReplacement(raw, options.recordId, 'start')
    : null;
  if (replacement?.errorPayload) return replacement.errorPayload;
  const templateHash = context.config._templateBindings.byId[templateId].templateHash;
  const store = createDocSessionStore(context.hostRoot);
  const existing = options.apply ? { ok: false } : store.findOpen({
    operation: 'doc.update',
    file: file.value,
    section,
    action: action.value,
    recordId: replacement?.recordId || '',
  });
  const currentEngineSnapshot = buildEngineSnapshot(context.engineRoot || path.join(__dirname, '..'), { entryFile: context.entryFile || '' });
  const existingEngineValid = existing.ok
    && validateEngineSnapshot(currentEngineSnapshot, existing.session?.engineSnapshot).ok;
  const resumedSession = existing.ok && existing.session?.baseHash === sha256CanonicalText(raw)
    && existing.session?.baseRawHash === hashRawDocumentContent(raw)
    && (!existing.session.baseFileIdentity || sameIdentity(captureDocumentIdentity(abs), existing.session.baseFileIdentity))
    && existingEngineValid
    ? existing.session
    : null;
  if (resumedSession) {
    const bindingCheck = validateUpdateTemplateBinding(context, templateId, resumedSession, 'start');
    if (bindingCheck) return bindingCheck;
  }
  const session = resumedSession || {
    id: createDocSessionId('docupdate'),
    operation: 'doc.update',
    phase: 'start',
    status: 'open',
    repoRoot: context.root,
    file: file.value,
    section,
    action: action.value,
    acceptanceSectionBootstrap,
    optionalSectionBootstrap,
    recordId: replacement?.recordId || '',
    oldLineHash: replacement?.oldLineHash || '',
    templateId,
    templateHash,
    target: summarizeTarget(managed.target),
    dynamicSection,
    baseHash: sha256CanonicalText(raw),
    baseRawHash: hashRawDocumentContent(raw),
    baseFileIdentity: captureDocumentIdentity(abs),
    engineSnapshot: currentEngineSnapshot,
    inputHash: computeInputHash(replacement ? { recordId: replacement.recordId } : {}),
    previewHash: '',
    afterHash: '',
    opId: '',
    changedRangeHint: '',
    repairMode: acceptanceRepair?.mode || '',
    repairBaselineCount: acceptanceRepair?.blockingCount || 0,
    answers: {},
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + DOC_UPDATE_SESSION_TTL_MS).toISOString(),
  };
  if (lifecycleRepair) session.repairMode = 'acceptance-lifecycle';
  if (templateRepair) session.repairMode = hasCapacityFailure(managed.target) ? 'trusted-capacity' : 'trusted-template';
  if (titleRepair) session.repairMode = titleRepair;
  if (indexTitleRepair) session.repairMode = 'title-index-hash';
  if (orderRepair) session.repairMode = orderRepair.mode;
  if (acceptanceRepair) {
    session.repairMode = acceptanceRepair.mode;
    session.repairBaselineCount = acceptanceRepair.blockingCount;
    session.repairBaselinePassCount = countAcceptancePassRecords(raw);
  }
  let updatedFields = [];
  if (options.answersFile) {
    const batch = readDocAnswersFile(context.root, options.answersFile, 'doc update', {
      strictUtf8: session.action === 'replace-line',
    });
    if (batch.error) return failure('start', batch.error);
    const validated = validateSessionAnswers(context, session, batch.answers, 'start');
    if (validated.errorPayload) return validated.errorPayload;
    session.answers = session.action === 'document' ? validated.answers : { ...(session.answers || {}), ...validated.answers };
    updateSessionAnswerState(session, computeInputHash);
    updatedFields = Object.keys(validated.answers);
  }
  if (!resumedSession || updatedFields.length > 0) {
    const persisted = writeSession(context.hostRoot, session);
    if (!persisted.ok) return failure('start', 'session 写入失败。', sessionFailureFields(persisted));
  }
  return {
    command: 'doc update',
    operation: 'update',
    phase: 'start',
    ok: true,
    writeMode: 'managed-session',
    managedApply: false,
    file: session.file,
    section,
    actions: action.supportedActions,
    fields: fieldsForSection(section, session.action, session.dynamicSection, session.templateId, session.repairMode),
    session: summarizeSession(session),
    resumed: Boolean(resumedSession),
    repairMode: session.repairMode || '',
    updatedFields,
    next: nextCommands(session.id),
  };
}

function answerUpdateSession(context, options) {
  const loaded = loadSession(context.hostRoot, options.session);
  if (loaded.errorPayload) return loaded.errorPayload;
  const session = loaded.session;
  if (!['open', 'drafting', 'previewed'].includes(session.status)) return failure('answer', '终态会话不能再次填写。', { code: 'E_DOC_UPDATE_SESSION_ALREADY_APPLIED' });
  const engineCheck = validateDocUpdateSessionEngine(context, session, 'answer');
  if (engineCheck) return engineCheck;
  let answerMap;
  if (options.answersFile) {
    const batch = readDocAnswersFile(context.root, options.answersFile, 'doc update', {
      strictUtf8: session.action === 'replace-line',
    });
    if (batch.error) return failure('answer', batch.error);
    answerMap = batch.answers;
  } else {
    const field = String(options.field || '').trim();
    const input = readDocFieldInput(context, options, { action: session.action, field });
    if (input.error) return failure('answer', input.error);
    answerMap = { [field]: input.value };
  }
  const validated = validateSessionAnswers(context, session, answerMap, 'answer');
  if (validated.errorPayload) return validated.errorPayload;
  if (session.action === 'document') session.answers = validated.answers;
  else Object.assign(session.answers, validated.answers);
  updateSessionAnswerState(session, computeInputHash);
  const persisted = writeSession(context.hostRoot, session);
  if (!persisted.ok) return failure('answer', 'session 写入失败。', sessionFailureFields(persisted));
  return {
    command: 'doc update',
    operation: 'update',
    phase: 'answer',
    ok: true,
    writeMode: 'managed-session',
    managedApply: false,
    updatedField: Object.keys(validated.answers).length === 1 ? Object.keys(validated.answers)[0] : '',
    updatedFields: Object.keys(validated.answers),
    session: summarizeSession(session),
    next: nextCommands(session.id),
  };
}

async function previewUpdateSession(context, options) {
  const loaded = loadSession(context.hostRoot, options.session);
  if (loaded.errorPayload) return loaded.errorPayload;
  if (loaded.session.status === 'applied' && loaded.session.phase === 'apply') {
    return failure('preview', '已应用会话不能再次 preview。', { code: 'E_DOC_UPDATE_SESSION_ALREADY_APPLIED' });
  }
  const engineCheck = validateDocUpdateSessionEngine(context, loaded.session, 'preview');
  if (engineCheck) return engineCheck;
  const rendered = await renderUpdate(context, loaded.session);
  if (!rendered.ok) return rendered;
  const migrated = await prepareAcceptanceMigration(context, loaded.session, rendered, 'preview');
  if (migrated) return migrated;
  const validation = await validateRenderedUpdate(context, loaded.session, rendered, 'preview', failure);
  if (!validation.ok) return validation.errorPayload;
  const binding = validateTitleIndexBinding(loaded.session, rendered);
  if (!binding.ok) return failure('preview', binding.message, { code: binding.code });
  const session = loaded.session;
  if (session.repairMode === 'title-index-hash') session.indexTitleRepairBinding = rendered.indexTitleRepair.binding;
  session.previewHash = rendered.previewHash;
  session.previewRawHash = hashRawDocumentContent(rendered.markdown);
  session.acceptanceMigration = rendered.acceptanceMigration || null;
  session.changedRangeHint = rendered.changedRangeHint;
  session.phase = 'preview';
  session.status = 'previewed';
  const persisted = writeSession(context.hostRoot, session);
  if (!persisted.ok) return failure('preview', 'session 写入失败。', sessionFailureFields(persisted));
  return {
    command: 'doc update',
    operation: 'update',
    phase: 'preview',
    ok: true,
    file: session.file,
    section: session.section,
    previewHash: rendered.previewHash,
    previewRawHash: session.previewRawHash,
    changedRangeHint: rendered.changedRangeHint,
    changedSections: [...new Set([...(rendered.changedSections || changedBodySections(session)), ...(rendered.acceptanceMigration ? ['acceptanceRecords', 'currentStatus'] : []), ...metadataChangedSections(rendered.metadataChanges)])],
    ...(rendered.acceptanceMigration ? { acceptanceMigration: rendered.acceptanceMigration } : {}),
    diagnostics: buildPreviewDiagnostics(rendered.preview, validation.diagnostics),
    ...(options.content ? { preview: rendered.preview } : {}),
    session: summarizeSession(session),
    next: {
      apply: `aiaudit doc update apply --session ${session.id} --json`,
      content: `aiaudit doc update preview --session ${session.id} --content --json`,
    },
  };
}

async function applyUpdateSession(context, options) {
  const recovery = recoverDocWriteTransactions({ repoRoot: context.root, hostRoot: context.hostRoot });
  if (!recovery.ok) return failure('apply', '存在待恢复事务，拒绝继续。', { ...recovery, ok: false, code: 'doc-transaction-recovery-required', recoveryRequired: true });
  const loaded = loadSession(context.hostRoot, options.session);
  if (loaded.errorPayload) return loaded.errorPayload;
  const session = loaded.session;
  if (session.status === 'applied' && session.phase === 'apply') {
    return { command: 'doc update', operation: 'update', phase: 'apply', ok: true, writeMode: 'managed-session', managedApply: true, idempotent: true, file: session.file, changed: session.changed !== false, opId: session.opId || null, afterHash: session.afterHash, session: summarizeSession(session) };
  }
  const engineCheck = validateDocUpdateSessionEngine(context, session, 'apply');
  if (engineCheck) return engineCheck;
  if (!session.previewHash) return failure('apply', 'apply 前必须先执行 preview。', { session: summarizeSession(session) });
  const managed = await guardManagedDocWriteTarget(context, session.file, 'apply', failure);
  if (!managed.ok && !(session.repairMode === 'acceptance-order'
    && resolveAcceptanceOrderRepair(managed.target?.diagnostics, session.section, session.action))
    && !(session.repairMode === 'acceptance-evidence'
    && resolveAcceptanceEvidenceRepair(managed.target?.diagnostics, session.section))
    && !(session.repairMode === 'acceptance-lifecycle' && isAcceptanceLifecycleDiagnostics(managed.target?.diagnostics))
    && !(['trusted-template', 'trusted-capacity'].includes(session.repairMode) && canRepairTrustedTemplate(context, managed.target, session.file))
    && !(session.repairMode?.startsWith('title-') && session.repairMode === resolveTitleRepairMode(context, managed.target, session.file, session.section))
    && !(session.repairMode === 'title-index-hash' && canRepairIndexTitle(managed.target, session.file, session.section))) {
    return managed.errorPayload;
  }
  const abs = path.join(context.root, session.file);
  const before = fs.readFileSync(abs, 'utf8');
  const currentHash = sha256CanonicalText(before);
  if (currentHash !== session.baseHash) {
    return failure('apply', '目标文档基线已变化，拒绝写入。', {
      file: session.file,
      baseHash: session.baseHash,
      currentHash,
      hints: ['请重新执行 doc update --file <path> --section <id> --json。'],
    });
  }
  const rendered = await renderUpdate(context, session);
  if (!rendered.ok) return rendered;
  const migrated = await prepareAcceptanceMigration(context, session, rendered, 'apply');
  if (migrated) return migrated;
  const validation = await validateRenderedUpdate(context, session, rendered, 'apply', failure);
  if (!validation.ok) return validation.errorPayload;
  const binding = validateTitleIndexBinding(session, rendered, true);
  if (!binding.ok) return failure('apply', binding.message, { code: binding.code });
  if (rendered.previewHash !== session.previewHash || hashRawDocumentContent(rendered.markdown) !== session.previewRawHash) {
    return failure('apply', '当前输入与已确认 preview 不一致，请重新 preview。', {
      previewHash: rendered.previewHash,
      sessionPreviewHash: session.previewHash,
    });
  }
  return commitUpdateSession(context, session, rendered, before, { failure, summarizeSession, sha256CanonicalText,
    validateDependencies() {
      const engine = validateDocUpdateSessionEngine(context, session, 'apply');
      if (engine) return engine;
      if (session.repairMode === 'title-summary' && !matchesTitleSummarySource(context, session.file, before)) {
        return { ok: false, code: 'doc-update-title-summary-baseline-invalid' };
      }
      return validateTitleIndexSources(context, session, rendered);
    } });
}

async function renderUpdate(context, session) {
  const root = context.root;
  const abs = path.join(root, session.file);
  if (!fs.existsSync(abs)) return failure('preview', `目标文档不存在：${session.file}`);
  try {
    if (!session.baseFileIdentity || !sameIdentity(captureDocumentIdentity(abs), session.baseFileIdentity)) {
      return failure('preview', '目标文件 identity 与会话基线不一致，请重新启动会话。', { code: 'doc-update-identity-baseline-drift' });
    }
  } catch {
    return failure('preview', '目标文件 identity 无法安全读取。', { code: 'doc-update-identity-baseline-drift' });
  }
  const originalBytes = fs.readFileSync(abs);
  const original = originalBytes.toString('utf8');
  if (['replace-line', 'document'].includes(session.action) && !Buffer.from(original, 'utf8').equals(originalBytes)) {
    return failure('preview', '目标文档不是可无损往返的UTF-8字节，拒绝 replace-line。', {
      code: 'doc-update-raw-encoding-invalid',
      failureKind: 'invalid-target',
    });
  }
  if (hashRawDocumentContent(original) !== session.baseRawHash) return failure('preview', '目标文档原始字节基线已变化，拒绝写入。', { code: 'doc-update-raw-baseline-drift' });
  if (session.action === 'document') {
    return renderLogicalUpdate(context, session, original, { failure, acceptanceRecords,
      renderSingle: (ctx, item, text) => renderSingleUpdate(ctx, item, text, singleRenderHelpers),
      result: buildLogicalResult });
  }
  return renderSingleUpdate(context, session, original, singleRenderHelpers);
}

const singleRenderHelpers = { acceptanceRecords, failure, requireAnswer, upsertFeature, replaceSubsectionBody, changedBodySections, sha256CanonicalText, buildPreview };
function buildLogicalResult(original, markdown, changedSections, metadataChanges) {
  return { ok: true, original, markdown, previewHash: sha256CanonicalText(markdown),
    changedSections, metadataChanges, noOp: markdown === original,
    changedRangeHint: changedSections.join(',') + ':document', preview: buildPreview(original, markdown) };
}

async function prepareAcceptanceMigration(context, session, rendered, phase) {
  const { readLossAcceptanceLines: readLines, findLossRecoveryMarkers } = require('./Acceptance/AcceptanceObligations.js');
  const markers = findLossRecoveryMarkers(rendered.original).map((item) => item.line);
  if (markers.some((line) => readLines(rendered.markdown).filter((item) => item === line).length !== 1)) {
    return failure(phase, '不得通过普通文档更新移除或更改验收原件缺失恢复标记。', { code: 'doc-update-loss-marker-protected', file: session.file });
  }
  if (rendered.markdown === rendered.original) {
    rendered.noOp = true;
    rendered.acceptanceMigration = null;
    return null;
  }
  const migrated = await migrateUpdateAcceptance(context, session, rendered.original, rendered.markdown);
  if (!migrated.ok) return failure(phase, migrated.message, {
    code: phase === 'apply' ? 'doc-update-acceptance-dependency-drift' : migrated.code,
    ...(phase === 'apply' ? { causeCode: migrated.code } : {}),
    file: session.file,
  });
  if (session.repairMode === 'title-summary' && (migrated.acceptanceMigration || migrated.markdown !== rendered.markdown)) {
    return failure(phase, '联合修复不得改写历史验收。', { code: 'doc-update-title-summary-acceptance-protected' });
  }
  if (phase === 'apply'
    && JSON.stringify(session.acceptanceMigration || null) !== JSON.stringify(migrated.acceptanceMigration || null)) {
    return failure(phase, 'preview 后 receipt、proof 或 command 配置状态变化，请重新 preview。', {
      code: 'doc-update-acceptance-dependency-drift',
      file: session.file,
    });
  }
  rendered.markdown = migrated.markdown;
  rendered.acceptanceMigration = migrated.acceptanceMigration;
  if (migrated.acceptanceMigration) {
    rendered.changedRangeHint = [...new Set([...changedBodySections(session), 'acceptanceRecords', 'currentStatus', ...metadataChangedSections(rendered.metadataChanges)])].join(',') + ':acceptance-lifecycle';
    rendered.markdown = replaceSubsectionBody(rendered.markdown, 'currentStatus', 'stage', '待重新验收');
    rendered.markdown = replaceSubsectionBody(rendered.markdown, 'currentStatus', 'currentGoal', '受管修改已撤销旧验收结论，重新执行 Acceptance runner 并完成 doc closeout。');
    rendered.markdown = replaceSubsectionBody(rendered.markdown, 'currentStatus', 'progressSummary', `旧 proof/receipt 原件保留，当前不代表验收通过；待重跑 commandIds=${migrated.acceptanceMigration.rerunCommandIds.join(',')}。`);
  }
  rendered.previewHash = sha256CanonicalText(rendered.markdown);
  rendered.noOp = rendered.markdown === rendered.original;
  rendered.preview = buildPreview(rendered.original, rendered.markdown);
  return null;
}

function validateSessionAnswers(context, session, answers, phase) {
  if (session.action === 'document') {
    const checked = validateLogicalInput(answers);
    if (checked.ok && session.repairMode?.startsWith('title-') && answers.action !== 'replace-document') {
      return { errorPayload: failure(phase, '摘要修复仅接受 action=replace-document、body 和 baseRawHash。', { code: 'doc-update-title-body-only' }) };
    }
    return checked.ok ? { answers: checked.answers } : { errorPayload: failure(phase, checked.message, { code: checked.code }) };
  }
  return validateUpdateAnswerMap(context, session, answers, phase, {
    failure, validateReplacementValue: acceptanceRecords.validateReplacementValue,
  });
}

function replaceSubsectionBody(markdown, parentId, subsectionId, body) {
  const parent = findSectionBounds(markdown, parentId);
  if (!parent) return '';
  const sub = findSectionBounds(markdown.slice(parent.bodyStart, parent.end), subsectionId, 3);
  if (!sub) return '';
  const absoluteBodyStart = parent.bodyStart + sub.bodyStart;
  const end = parent.bodyStart + sub.end;
  const start = findInsertOffsetAfterGuidance(markdown, absoluteBodyStart, end);
  const guidance = markdown.slice(absoluteBodyStart, start);
  const normalizedBody = stripRepeatedGuidance(String(body || ''), guidance);
  const suffix = markdown.slice(end).startsWith('\n') ? '' : '\n';
  return `${markdown.slice(0, start)}${normalizedBody.trim()}\n${suffix}${markdown.slice(end)}`;
}

function upsertFeature(markdown, session) {
  const featureId = String(session.answers.featureId || '').trim().replace(/^(?:feature\/)+/, '');
  if (!featureId) return '';
  const bounds = findSectionBounds(markdown, 'featureList');
  if (!bounds) return '';
  const sectionText = markdown.slice(bounds.bodyStart, bounds.end);
  const lines = sectionText.split(/\n/);
  const existingIndex = lines.findIndex((line) => new RegExp(`^-\\s+feature/${escapeRegExp(featureId)}:`).test(line));
  const existing = existingIndex >= 0 ? parseFeatureLine(lines[existingIndex]) : null;
  const status = String(session.answers.status || existing?.status || 'pending').trim();
  if (!['done', 'partial', 'pending', 'blocked'].includes(status)) return '';
  const evidence = {
    ...existing?.evidence,
    owner: session.answers.owner || existing?.evidence?.owner,
    type: session.answers.type || existing?.evidence?.type,
    files: session.answers.files || existing?.evidence?.files,
    tests: session.answers.tests || existing?.evidence?.tests,
  };
  const description = String(session.answers.description || existing?.description || '更新功能项。').trim();
  const nextLine = renderFeatureLine(featureId, status, description, evidence);
  if (existingIndex >= 0) {
    lines[existingIndex] = nextLine;
    return `${markdown.slice(0, bounds.bodyStart)}${lines.join('\n')}${markdown.slice(bounds.end)}`;
  }
  return prependToSection(markdown, 'featureList', nextLine);
}

function parseFeatureLine(line) {
  const match = /^-\s+feature\/([^:]+):\s+(done|partial|pending|blocked):\s+([^;]+)(.*)$/.exec(String(line || '').trim());
  if (!match) return null;
  const evidence = {};
  for (const part of String(match[4] || '').split(';')) {
    const kv = /^\s*([a-zA-Z0-9_-]+)=(.+?)\s*$/.exec(part);
    if (kv) evidence[kv[1]] = kv[2];
  }
  return {
    id: match[1],
    status: match[2],
    description: match[3].trim(),
    evidence,
  };
}

function renderFeatureLine(featureId, status, description, evidence) {
  const parts = [];
  for (const [key, rawValue] of Object.entries(evidence || {})) {
    const value = String(rawValue ?? '').trim();
    if (value) parts.push(`${key}=${value}`);
  }
  const suffix = parts.length > 0 ? `; ${parts.join('; ')}` : '';
  return `- feature/${featureId}: ${status}: ${description}${suffix}`;
}

function findUniqueParentSection(markdown, targetHeading) {
  if (targetHeading.level <= 2) return null;
  let parent = null;
  for (const heading of scanHeadings(markdown)) {
    if (heading.line >= targetHeading.line) break;
    if (heading.level === 1) parent = null;
    else if (heading.level === 2) parent = heading;
  }
  if (!parent || locateSectionBounds(markdown, parent.id, 2).status !== 'found') return null;
  return { id: parent.id, level: 2, line: parent.line + 1 };
}

function buildPreview(before, after) {
  const beforeLines = before.split(/\n/);
  const afterLines = after.split(/\n/);
  let first = 0;
  while (first < beforeLines.length && first < afterLines.length && beforeLines[first] === afterLines[first]) first += 1;
  let lastBefore = beforeLines.length - 1;
  let lastAfter = afterLines.length - 1;
  while (lastBefore >= first && lastAfter >= first && beforeLines[lastBefore] === afterLines[lastAfter]) {
    lastBefore -= 1;
    lastAfter -= 1;
  }
  return {
    before: beforeLines.slice(first, lastBefore + 1).join('\n'),
    after: afterLines.slice(first, lastAfter + 1).join('\n'),
  };
}

function buildPreviewDiagnostics(preview, gateDiagnostics = []) {
  const diagnostics = [];
  const text = `${preview?.before || ''}\n${preview?.after || ''}`;
  if (text.includes('\\n')) {
    diagnostics.push({
      level: 'warning',
      id: 'literal-newline-sequence',
      message: 'preview 内容包含字面 \\\\n，请确认不是误把换行转义写入正文。',
    });
  }
  for (const diagnostic of Array.isArray(gateDiagnostics) ? gateDiagnostics : []) {
    if (String(diagnostic?.level || '') === 'warning') diagnostics.push(diagnostic);
  }
  return diagnostics;
}

function requireAnswer(session, field) {
  const value = String(session.answers?.[field] || '').trim();
  if (!value) return { errorPayload: failure('preview', `缺少字段：${field}`) };
  return { value };
}

function normalizeRepoPath(value) {
  const raw = String(value || '').trim();
  if (!raw) return { error: '路径不能为空。' };
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith('/') || path.isAbsolute(raw)) {
    return { error: `路径须为仓库相对路径：${raw}` };
  }
  if (normalized.split('/').includes('..')) return { error: `路径不能包含 ..：${raw}` };
  return { value: normalized };
}

function readFrontMatterValue(markdown, key) {
  const match = new RegExp(`^${escapeRegExp(key)}:\\s*"?([^"\\n]+)"?\\s*$`, 'm').exec(markdown);
  return match ? match[1].trim() : '';
}

function loadSession(hostRoot, sessionId) {
  const id = String(sessionId || '').trim();
  const loaded = createDocSessionStore(hostRoot).load(id, { expectedOperation: 'doc.update' });
  if (loaded.ok) return { session: loaded.session };
  if (loaded.code === 'missing-session') return { errorPayload: failure('session', 'doc update 需要 --session <id>。') };
  if (loaded.code === 'session-missing') return { errorPayload: failure('session', `session 不存在：${id}`) };
  if (loaded.code === 'session-expired') return { errorPayload: failure('session', `session 已过期：${id}`) };
  return { errorPayload: failure('session', `session 不属于 doc update：${id}`) };
}

function writeSession(hostRoot, session) {
  return createDocSessionStore(hostRoot).write(session);
}

function nextCommands(id) {
  return {
    answer: `aiaudit doc update answer --session ${id} --field <id> --value <text> --json`,
    preview: `aiaudit doc update preview --session ${id} --json`,
    apply: `aiaudit doc update apply --session ${id} --json`,
  };
}

function summarizeSession(session) {
  return {
    id: session.id,
    revision: session.revision,
    status: session.status,
    file: session.file,
    section: session.section,
    action: session.action,
    recordId: session.recordId || '',
    baseHash: session.baseHash,
    baseRawHash: session.baseRawHash,
    engineSnapshot: session.engineSnapshot || null,
    inputHash: session.inputHash,
    previewHash: session.previewHash,
    previewRawHash: session.previewRawHash || '',
    afterHash: session.afterHash || '',
    target: session.target || null,
    expiresAt: session.expiresAt,
  };
}

function failure(phase, message, extra = {}) {
  return {
    command: 'doc update',
    operation: 'update',
    phase,
    ok: false,
    message,
    directEditFallbackAllowed: false,
    ...extra,
  };
}

function sessionFailureFields({ code, causeCode, syscall }) {
  return { code, ...(code === 'session-write-failed' && causeCode && syscall ? { causeCode, syscall } : {}) };
}

function quotePath(value) {
  const text = String(value || '').trim();
  return /\s/.test(text) ? JSON.stringify(text) : text;
}

function buildStartInvocation(file, section, action) {
  const parts = ['aiaudit doc update', '--file', quotePath(file), '--section', quotePath(section)];
  const requestedAction = String(action || '').trim();
  if (requestedAction) parts.push('--action', requestedAction);
  return parts.join(' ');
}

function validateUpdateTemplateBinding(context, templateId, session, phase) {
  const hash = context.config?._templateBindings?.byId?.[templateId]?.templateHash;
  if (typeof hash !== 'string' || !hash.trim()) return failure(phase, '当前可信模板绑定缺失，拒绝更新。', {
    code: 'doc-update-template-binding-missing', template: templateId,
  });
  if (session && (typeof session.templateHash !== 'string' || !session.templateHash.trim())) return failure(phase, '旧 session 缺少模板绑定，请保留旧会话并用相同答案新建会话。', {
    code: 'doc-update-session-template-unbound', file: session.file,
  });
  if (session && (session.templateId !== templateId || hash !== session.templateHash)) return failure(phase, '当前模板绑定与 session 不一致，请重新开始会话。', {
    code: 'doc-update-template-drift', template: templateId, file: session.file,
  });
  return null;
}

function validateDocUpdateSessionEngine(context, session, phase) {
  // 旧 engine 失鲜先拒绝，避免将版本变化误报为模板漂移。
  const current = buildEngineSnapshot(context.engineRoot || path.join(__dirname, '..'), { entryFile: context.entryFile || '' });
  const result = validateEngineSnapshot(current, session.engineSnapshot);
  if (!result.ok) return failure(phase, result.message, {
    code: result.code,
    changedField: result.changedField || '',
    engineSnapshot: result.engineSnapshot || current,
    sessionEngineSnapshot: result.sessionEngineSnapshot || session.engineSnapshot || null,
  });
  return validateUpdateTemplateBinding(context, session.templateId, session, phase)
    || validateTemplateRepairSession(context, session, phase, failure);
}

function writeTextAtomically(absPath, text) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmp = `${absPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, absPath);
}

function sha256CanonicalText(text) {
  const normalized = canonicalizeTextBytes(Buffer.from(String(text), 'utf8'));
  return `sha256:${crypto.createHash('sha256').update(normalized).digest('hex')}`;
}

function computeInputHash(value) {
  return sha256CanonicalText(JSON.stringify(sortObject(value || {})));
}

function sortObject(value) {
  if (Array.isArray(value)) return value.map(sortObject);
  if (!value || typeof value !== 'object') return value;
  return Object.keys(value).sort().reduce((acc, key) => {
    acc[key] = sortObject(value[key]);
    return acc;
  }, {});
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

module.exports = {
  runDocUpdateCommand,
  runDocRefreshProofsCommand,
};
