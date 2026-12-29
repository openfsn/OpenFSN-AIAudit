// @aiep aiaudit-doc-command-jsonl-template-governance-v1#feature/command-plan-gate
// @aiep aiaudit-doc-command-jsonl-template-governance-v1#feature/doc-close-evidence
// @aiep aiaudit-doc-command-jsonl-template-governance-v1#feature/doc-cli-minimal
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseMarkdownDocument } = require('./DocumentGate/MarkdownDocumentParser.js');
const { getDocumentGateConfig, isManagedMarkdown } = require('./DocumentGate/DocumentGateConfig.js');
const { validateManagedDocumentContent } = require('./DocumentGate/DocumentGate.js');
const { resolveCreateTemplateSupport } = require('./Template/TemplateFieldSchema.js');
const { readDocFieldInput } = require('./LargeFieldPolicy.js');
const { buildStateDocShardingGuidance } = require('./StateDocSharding.js');
const {
  DOC_CREATE_SESSION_TTL_MS,
  createDocSessionId,
  createDocSessionStore,
  executeDocWriteTransaction,
  readDocAnswersFile,
} = require('./DocSessionStore.js');
const { resolveSafeDocWriteTarget } = require('./DocTargetResolver.js');
const {
  missingCreateFields,
  validateCreateAnswerMap,
} = require('./DocAnswerValidation.js');
const {
  createDocOperationId,
  hashRawDocumentContent: rawHash,
  writeDocOperation,
} = require('./DocOperationProof.js');
const {
  buildDocEditContract,
  findManagedDocById,
  validateFastCreateInputs,
} = require('./DocCreateFastSupport.js');
const { commitDocCreateSession } = require('./DocCreateApplyCommit.js');
const { recoverDocWriteTransactions } = require('./DocSessionStore.js');
const { renderDocCreateContent } = require('./DocCreateRendering.js');
const {
  runDocCloseoutCommand,
  runDocStageCloseoutCommand,
} = require('./DocCloseoutCommand.js');
const {
  aggregateCloseoutStatuses,
} = require('./Acceptance/AcceptanceCloseoutReceipt.js');
const { validateCloseEvidence } = require('./Acceptance/DocCloseEvidence.js');
const {
  buildEngineSnapshot,
  validateEngineSnapshot,
} = require('./EngineSnapshot.js');

function buildDocTaskInitPayload(context) {
  const changedPaths = getChangedPaths(context);
  const risk = classifyRisk(changedPaths);
  const gateConfig = getDocumentGateConfig(context.config || {});
  const commandPlan = buildCommandPlan(context.root, changedPaths, risk, gateConfig);
  return {
    command: 'doc task-init',
    ok: true,
    requiredDocs: inferRequiredDocs(changedPaths),
    risk,
    changedFiles: changedPaths,
    docCommandGuidance: buildDocCommandGuidance(context.config || {}),
    commandPlan,
  };
}

async function buildDocClosePayload(context) {
  const gateConfig = getDocumentGateConfig(context.config || {});
  const changedPaths = getChangedPaths(context);
  const markdownFiles = changedPaths.filter((file) => file.toLowerCase().endsWith('.md'));
  const blockers = [];
  const checkedFiles = [];
  const skippedFiles = [];
  const closeStatuses = [];

  if (markdownFiles.length === 0) {
    blockers.push('changed-set 中没有可关闭的 Markdown 文档。');
  }

  for (const file of markdownFiles) {
    if (!isManagedMarkdown(file, gateConfig)) {
      skippedFiles.push({ file, reason: 'not-managed' });
      continue;
    }
    const abs = path.join(context.root, file);
    if (!fs.existsSync(abs)) {
      blockers.push(`${file}: 文件不存在，无法校验证据。`);
      continue;
    }
    const markdown = fs.readFileSync(abs, 'utf8');
    const parsed = await parseMarkdownDocument(markdown, {
      rulePattern: gateConfig.rulePattern,
      featureItemPattern: gateConfig.implementationTracking?.featureItemPattern,
      acceptanceItemPattern: gateConfig.implementationTracking?.acceptanceItemPattern,
    });
    if (String(parsed.frontMatter?.data?.template || '').trim() !== 'PlanV1') {
      skippedFiles.push({ file, reason: 'closeout-not-applicable' });
      continue;
    }
    checkedFiles.push(file);
    const fileStatus = await validateCloseEvidence({
      context,
      repoRoot: context.root,
      engineRoot: context.engineRoot,
      entryFile: context.entryFile,
      file,
      markdown,
      acceptanceItems: parsed.acceptanceItems || [],
      gateConfig,
      changedPaths,
      blockers,
    });
    closeStatuses.push(fileStatus);
  }

  const ok = blockers.length === 0;
  const status = ok ? 'passed' : aggregateCloseoutStatuses(closeStatuses);
  return {
    command: 'doc close',
    ok,
    status,
    checkedFiles,
    skippedFiles,
    blockers,
  };
}

async function runDocCreateCommand(context, options) {
  const phase = normalizeDocCreatePhase(options.docPhase);
  if (hasDocCreateFastIntent(options)) {
    if (phase !== 'start') return buildDocCreateFastFailurePayload(phase, '快速创建参数只支持 doc create start 阶段。', { code: 'E_DOC_CREATE_FAST_PHASE_UNSUPPORTED' });
    return buildDocCreateFastApplyPayload(context, options);
  }
  if (phase === 'start') return buildDocCreateStartPayload(context, options);
  if (phase === 'answer') return buildDocCreateAnswerPayload(context, options);
  if (phase === 'preview') return buildDocCreatePreviewPayload(context, options);
  if (phase === 'apply') return buildDocCreateApplyPayload(context, options);
  return buildDocCreateFailurePayload('start', `未知的 create 阶段：${phase}`, {
    hints: ['可用阶段：start、answer、preview、apply。'],
  });
}

function buildCommandPlan(repoRoot, changedPaths, risk, gateConfig) {
  const plan = [];
  plan.push({
    commandId: 'audit.changed',
    cwd: repoRoot,
    command: 'aiaudit audit',
    scope: changedPaths.length > 0 ? changedPaths.join(',') : 'changed-set',
    reason: '审计当前 changed-set；默认不拼接 --only，避免宿主 AGENTS 和计划中传播过期长命令。',
    riskLevel: risk === 'simple' ? 'low' : 'high',
    evidenceRequirement: 'acceptanceRecords 记录 commandId=audit.changed; exitCode=0; scope=<changed path 或 changed-set>',
    autoRun: false,
  });
  plan.push({
    commandId: 'doc.managed-read',
    cwd: repoRoot,
    command: 'aiaudit doc list --json',
    scope: 'managed-docs',
    reason: '文档读取、创建或更新任务先通过 doc 命令定位受管文档；普通文件读取仅作为非受管或 diagnose 失败后的 fallback。',
    riskLevel: 'low',
    evidenceRequirement: '记录 doc show/search/diagnose 或 create/update start/preview/apply 结果；无法使用 doc 命令时说明 diagnose 原因。',
    autoRun: false,
  });

  const profile = gateConfig.commandProfile || {};
  if (profile.enabled && profile.commands && typeof profile.commands === 'object') {
    for (const [commandId, command] of Object.entries(profile.commands)) {
      if (!command || typeof command !== 'object') continue;
      plan.push({
        commandId,
        cwd: repoRoot,
        command: String(command.command || '').trim(),
        scope: String(command.scope || 'changed-set').trim(),
        reason: String(command.reason || '宿主命令 profile 配置的验收命令。').trim(),
        riskLevel: String(command.riskLevel || 'medium').trim(),
        evidenceRequirement: String(command.evidenceRequirement || `acceptanceRecords 记录 commandId=${commandId}; exitCode=0; scope=<scope>`).trim(),
        autoRun: false,
      });
    }
  }
  return plan;
}

function buildDocCommandGuidance(config = {}) {
  return {
    readStrategy: 'managed-read-first',
    minimumReads: [
      '先用 aiaudit doc list/search/show --json 定位目标受管文档、模板和必要 section。',
      '需要全局父子拓扑时再用 aiaudit hierarchy --json；若超时、非零或输出过大，改用目标文档 doc show fallback。',
      '只读取目标文档的相关 section；不要为创建或更新默认全文读取模板 guidance。',
    ],
    create: {
      status: 'available',
      command: 'aiaudit doc create --template PlanV1 --out <path> --json',
      preferredCommand: 'aiaudit doc create --template PlanV1 --out <path> --answers-file <json> --apply --json',
      purpose: '完整输入优先一次创建单文档：answers-file 接受完整字段 map 或互斥的 {document:"完整文档"}；仍可使用 JSON 表单会话。',
    },
    update: {
      status: 'available',
      command: 'aiaudit doc update --file <path> --section <id> --json',
      preferredCommand: 'aiaudit doc update --file <path> --answers-file <json> --apply --json',
      sections: ['currentStatus', 'featureList', 'acceptanceRecords', 'versionHistory', 'commands', 'workflow', 'collaborationProtocol', 'documentIndex', 'records', 'reconciliation', 'tasks'],
      purpose: '同一文档的相关修改优先一次提交 operations（每项 section/action/fields），或互斥的 replace-document/body/baseRawHash；内部仍走 answer → preview → apply，一次普通写入最多一个 doc-op。旧定点 section 会话仍兼容。',
      refreshProof: 'aiaudit doc update --file <path> --section <id> --refresh-proof --reason <text> --json',
    },
    successCriteria: {
      diagnose: '`ok === true` 只表示诊断命令完成；目标文档有效还必须 `valid === true`，指定 section 时还必须 `section.locatable === true`。',
      audit: '检查业务结果中的 blocking、warning 和审计结论，不得只凭进程退出码概括为全绿。',
    },
    writeRecovery: {
      order: [
        '先用 doc diagnose/doc show 核对同一文件的真实 section ID，再核对 action、字段和内容限制。',
        '参数、action 或内容错误必须修正后重启同一 file/section 的 start → answer → preview → apply。',
      ],
      fallback: '只有确认现有命令无法表达该项修改时，才允许最小直接编辑；记录 file、sectionOrField、failedInvocation 和具体 reason，且不得扩大到其他 section、文件或整文件重写。',
      afterFallback: '重新运行 doc diagnose；仅在正文合法后使用 refresh-proof 记录当前 hash。refresh-proof 不是 managed apply，也不证明 audit 或验收通过。',
      temporaryFiles: '`--value-file` 仅在真实长字段需要时使用；不得默认创建正文拼接、整合或批量重写脚本。',
    },
    splitSection: {
      status: 'available',
      command: 'aiaudit doc split-section --file <path> --section <id> --from-line <line> --new-section <id> --title <text> --json',
      apply: 'aiaudit doc split-section --file <path> --section <id> --from-line <line> --new-section <id> --title <text> --apply --json',
      purpose: 'AI 判断起始行和新下级 id/title 后，用命令机械插入下一级标题；默认只预览，--title 必填，命令不压缩、不改写正文。',
    },
    read: {
      status: 'available',
      commands: ['aiaudit doc list --json', 'aiaudit doc show --file <path> --json'],
      purpose: '查询受管文档时先用命令读取元数据、章节索引和必要正文，减少无目的全文读取。',
    },
    archive: {
      status: 'available',
      command: 'aiaudit doc archive --file <path> --reason <text> --json',
      purpose: '删除语义统一走 archive：移动到 .openfsn/aiaudit/doc-archive 并写入 doc-op，不直接硬删除。',
    },
    writeFlow: ['start', 'answer', 'preview', 'apply'],
    stateDocs: buildStateDocShardingGuidance(config),
    proof: 'apply proof 证明受管会话写入链路；refresh-proof 只绑定当前合法正文 hash。二者均不替代 audit 或验收语义，refresh-proof 也不能反证正文曾经由 managed apply 写入。',
  };
}

async function buildDocCreateFastApplyPayload(context, options) {
  const templateId = String(options.template || '').trim();
  const hasAnswersFile = Boolean(String(options.answersFile || '').trim());
  const required = {
    template: options.template,
    out: options.out,
    apply: options.apply ? 'true' : '',
  };
  if (!hasAnswersFile) {
    Object.assign(required, {
      id: options.docId,
      module: options.docModule,
      parent: options.docParent,
      title: options.title,
      summary: options.summary,
    });
  }
  const missing = Object.entries(required).filter(([, value]) => !String(value || '').trim()).map(([key]) => key);
  if (missing.length > 0) {
    const requiredText = hasAnswersFile
      ? '--template/--out/--answers-file/--apply'
      : '--template/--out/--id/--module/--parent/--title/--summary/--apply';
    return buildDocCreateFastFailurePayload('start', `快速创建需要 ${requiredText} 全部存在。`, {
      code: 'E_DOC_CREATE_FAST_ARGS_INCOMPLETE',
      missing,
    });
  }
  if (templateId !== 'PlanV1' && !hasAnswersFile) {
    return buildDocCreateFastFailurePayload('start', '快速创建当前仅支持 PlanV1。', {
      code: 'E_DOC_CREATE_FAST_TEMPLATE_UNSUPPORTED',
      templateId,
    });
  }

  const normalizedOut = normalizeRepoRelativeDocPath(options.out);
  if (normalizedOut.error) return buildDocCreateFastFailurePayload('start', normalizedOut.error, { code: 'E_DOC_CREATE_FAST_INPUT_INVALID' });
  const support = resolveCreateTemplateSupport(context, templateId);
  if (!support.ok) {
    return buildDocCreateFastFailurePayload('start', support.message, {
      code: support.code || 'E_DOC_CREATE_FAST_TEMPLATE_UNSUPPORTED',
      templateId: support.templateId,
      templateHash: support.templateHash || '',
    });
  }
  const safeTarget = resolveSafeDocWriteTarget({ root: context.root, file: normalizedOut.value, create: true });
  if (!safeTarget.ok) {
    return buildDocCreateFastFailurePayload('start', `目标文档已存在，拒绝 create：${normalizedOut.value}`, {
      code: 'E_DOC_CREATE_TARGET_EXISTS',
      targetCode: safeTarget.code,
    });
  }
  const store = createDocSessionStore(context.hostRoot);
  const existing = store.findOpen({ operation: 'doc.create', file: normalizedOut.value, templateId: support.templateId });
  if (existing.ok && existing.session) {
    return buildDocCreateFastFailurePayload('start', `目标存在未完成 create session：${existing.session.id}`, {
      code: 'E_DOC_CREATE_SESSION_CONFLICT',
      sessionId: existing.session.id,
    });
  }

  const loadedAnswers = hasAnswersFile ? readDocAnswersFile(context.root, options.answersFile, 'doc create') : null;
  if (loadedAnswers?.error) {
    return buildDocCreateFastFailurePayload('start', loadedAnswers.error, {
      code: 'E_DOC_CREATE_FAST_INPUT_INVALID',
    });
  }
  const answers = hasAnswersFile
    ? { ...loadedAnswers.answers, ...buildFastShortcutAnswers(options, support.fieldSchema) }
    : buildFastPlanAnswers(options);
  const fullDocument = answers.document ? await parseMarkdownDocument(answers.document) : null;
  const duplicate = findManagedDocById(
    context.root,
    answers.document ? fullDocument.frontMatter?.data?.id : answers['metadata.id'],
    normalizedOut.value,
    getDocumentGateConfig(context.config || {}),
  );
  if (duplicate) {
    return buildDocCreateFastFailurePayload('start', `受管文档 id 已存在：${answers['metadata.id']}`, {
      code: 'E_DOC_CREATE_ID_EXISTS',
      duplicateFile: duplicate,
    });
  }
  const validated = validateCreateAnswerMap(support, answers, 'start', (phase, message, extra = {}) =>
    buildDocCreateFastFailurePayload(phase, message, { code: 'E_DOC_CREATE_FAST_INPUT_INVALID', ...extra }));
  if (validated.errorPayload) return validated.errorPayload;
  const inputIssue = support.templateId === 'PlanV1' && !validated.answers.document ? validateFastCreateInputs(context, validated.answers) : null;
  if (inputIssue) {
    return buildDocCreateFastFailurePayload('start', inputIssue.message, {
      code: 'E_DOC_CREATE_FAST_INPUT_INVALID',
      field: inputIssue.field,
    });
  }

  const sessionId = createDocSessionId();
  const createdAt = new Date().toISOString();
  const session = {
    id: sessionId,
    operation: 'doc.create',
    phase: 'answer',
    status: 'drafting',
    repoRoot: context.root,
    file: normalizedOut.value,
    target: {
      managed: false,
      valid: false,
      canRead: false,
      canWrite: true,
      template: support.templateId,
      normalizedPath: normalizedOut.value,
      classification: 'create-target',
      blockingReasons: [],
    },
    templateId: support.templateId,
    templateSource: support.templateSource,
    templateHash: support.templateHash,
    engineSnapshot: buildEngineSnapshot(context.engineRoot || path.join(__dirname, '..'), { entryFile: context.entryFile || '' }),
    baseHash: null,
    previewHash: '',
    inputHash: computeInputHash(validated.answers),
    afterHash: '',
    opId: '',
    expiresAt: new Date(Date.now() + DOC_CREATE_SESSION_TTL_MS).toISOString(),
    createdAt,
    answers: validated.answers,
    applyMode: 'fast-explicit',
  };
  const prepared = createDocSessionStore(context.hostRoot).write(session);
  if (!prepared.ok) {
    return buildDocCreateFastFailurePayload('start', '快速创建 session 写入失败。', {
      code: prepared.code === 'session-revision-conflict' ? 'E_DOC_CREATE_SESSION_CONFLICT' : prepared.code,
    });
  }

  const preview = await buildDocCreatePreviewPayload(context, { session: sessionId });
  if (!preview.ok) {
    return {
      ...preview,
      code: preview.code || 'E_DOC_CREATE_FAST_GATE_FAILED',
      exitCode: Number(preview.exitCode || 2),
      committed: false,
      mode: 'fast-explicit',
      applyMode: 'fast-explicit',
    };
  }
  const applied = await buildDocCreateApplyPayload(context, { session: sessionId });
  if (!applied.ok) {
    return {
      ...applied,
      code: applied.code || (Number(applied.exitCode || 2) === 3 ? 'E_DOC_CREATE_FAST_TRANSACTION_FAILED' : 'E_DOC_CREATE_FAST_INPUT_INVALID'),
      committed: applied.committed === true,
      mode: 'fast-explicit',
      applyMode: 'fast-explicit',
    };
  }
  return {
    ...applied,
    mode: 'fast-explicit',
    applyMode: 'fast-explicit',
    committed: true,
  };
}

function buildFastPlanAnswers(options) {
  return {
    'metadata.id': String(options.docId || '').trim(),
    'metadata.status': 'draft',
    'metadata.module': String(options.docModule || '').trim(),
    'metadata.version': '0.1',
    title: String(options.title || '').trim(),
    titleBody: String(options.summary || '').trim(),
    parent: String(options.docParent || '').trim(),
    'overview.purpose': String(options.summary || '').trim(),
    'overview.background': '待定点补充：说明创建该计划的背景。',
    'overview.targetAudience': '待定点补充：说明该计划的目标读者。',
    'overview.scopeBoundary': '待定点补充：说明本计划覆盖范围与不覆盖范围。',
  };
}

function buildFastShortcutAnswers(options, fieldSchema) {
  const candidateByField = {
    'metadata.id': options.docId,
    'metadata.module': options.docModule,
    title: options.title,
    titleBody: options.summary,
    parent: options.docParent,
    'overview.purpose': options.summary,
    overview: options.summary,
  };
  const available = new Set((fieldSchema?.fields || [])
    .filter((field) => !field.readOnly)
    .map((field) => field.id));
  const answers = {};
  for (const [fieldId, value] of Object.entries(candidateByField)) {
    if (!available.has(fieldId)) continue;
    const normalized = String(value || '').trim();
    if (normalized) answers[fieldId] = normalized;
  }
  return answers;
}

function buildDocCreateFastFailurePayload(phase, message, extra = {}) {
  return buildDocCreateFailurePayload(phase, message, {
    exitCode: Number(extra.exitCode || 2),
    committed: false,
    mode: 'fast-explicit',
    applyMode: 'fast-explicit',
    ...extra,
  });
}

function buildDocCreateStartPayload(context, options) {
  const templateId = String(options.template || '').trim();
  const normalizedOut = normalizeRepoRelativeDocPath(options.out);
  if (normalizedOut.error) {
    return buildDocCreateFailurePayload('start', normalizedOut.error, {
      hints: ['示例：aiaudit doc create --template PlanV1 --out docs/plan/0001-example.md --json'],
    });
  }

  const support = resolveCreateTemplateSupport(context, templateId);
  if (!support.ok) {
    return buildDocCreateFailurePayload('start', support.message, {
      templateId: support.templateId,
      templateSource: support.templateSource,
      templateHash: support.templateHash || '',
      code: support.code,
      hints: support.hints || [],
    });
  }

  const safeTarget = resolveSafeDocWriteTarget({ root: context.root, file: normalizedOut.value, create: true });
  if (!safeTarget.ok) {
    return buildDocCreateFailurePayload('start', `目标文档已存在，拒绝 create：${normalizedOut.value}`, {
      code: safeTarget.code,
      templateId: support.templateId,
      templateSource: support.templateSource,
      templateHash: support.templateHash,
      hints: ['请改用新的输出路径，或后续在 doc update 中处理已有文档。'],
    });
  }

  const store = createDocSessionStore(context.hostRoot);
  const existing = store.findOpen({ operation: 'doc.create', file: normalizedOut.value, templateId: support.templateId });
  const resumedSession = existing.ok && existing.session?.templateHash === support.templateHash
    ? existing.session
    : null;
  const sessionId = resumedSession?.id || createDocSessionId();
  const createdAt = new Date().toISOString();
  const session = resumedSession || {
    id: sessionId,
    operation: 'doc.create',
    phase: 'start',
    status: 'open',
    repoRoot: context.root,
    file: normalizedOut.value,
    target: {
      managed: false,
      valid: false,
      canRead: false,
      canWrite: true,
      template: support.templateId,
      normalizedPath: normalizedOut.value,
      classification: 'create-target',
      blockingReasons: [],
    },
    templateId: support.templateId,
    templateSource: support.templateSource,
    templateHash: support.templateHash,
    engineSnapshot: buildEngineSnapshot(context.engineRoot || path.join(__dirname, '..'), { entryFile: context.entryFile || '' }),
    baseHash: null,
    previewHash: '',
    inputHash: computeInputHash({}),
    afterHash: '',
    opId: '',
    expiresAt: new Date(Date.now() + DOC_CREATE_SESSION_TTL_MS).toISOString(),
    createdAt,
    answers: {},
  };
  let updatedFields = [];
  if (options.answersFile) {
    const batch = readDocAnswersFile(context.root, options.answersFile, 'doc create');
    if (batch.error) return buildDocCreateFailurePayload('start', batch.error);
    const validated = validateCreateAnswerMap(support, batch.answers, 'start', buildDocCreateFailurePayload);
    if (validated.errorPayload) return validated.errorPayload;
    session.answers = validated.answers.document !== undefined ? validated.answers : { ...(session.answers || {}), ...validated.answers };
    if (session.answers.document !== undefined && Object.keys(session.answers).length !== 1) return buildDocCreateFailurePayload('start', 'document 不能与既有字段混用。');
    session.inputHash = computeInputHash(session.answers);
    session.previewHash = '';
    session.previewRawHash = '';
    session.phase = 'answer';
    session.status = 'drafting';
    updatedFields = Object.keys(validated.answers);
  }
  if (!resumedSession || updatedFields.length > 0) {
    const persisted = writeDocSession(context.hostRoot, session);
    if (!persisted.ok) return buildDocCreateFailurePayload('start', 'session 写入失败。', sessionFailureFields(persisted));
  }

  return {
    command: 'doc create',
    operation: 'create',
    phase: 'start',
    ok: true,
    file: session.file,
    session: summarizeSession(session),
    fieldSchema: support.fieldSchema,
    resumed: Boolean(resumedSession),
    updatedFields,
    missingFields: missingCreateFields(support, session.answers),
    next: buildDocCreateNext(session.id),
  };
}

function buildDocCreateAnswerPayload(context, options) {
  const loaded = loadDocSession(context, options.session);
  if (loaded.errorPayload) return loaded.errorPayload;
  const session = loaded.session;
  if (!['open', 'drafting', 'previewed'].includes(session.status)) return buildDocCreateFailurePayload('answer', '终态会话不能再次填写。', { code: 'E_DOC_CREATE_SESSION_ALREADY_APPLIED' });
  const engineCheck = validateDocCreateSessionEngine(context, session, 'answer');
  if (engineCheck) return engineCheck;

  const support = resolveCreateTemplateSupport(context, session.templateId);
  if (!support.ok) {
    return buildDocCreateFailurePayload('answer', support.message, {
      templateId: session.templateId,
      templateSource: support.templateSource,
      code: support.code,
      hints: support.hints || [],
    });
  }
  if (support.templateHash !== session.templateHash) {
    return buildDocCreateFailurePayload('answer', '模板 hash 已变化，当前 session 已失效。', {
      templateId: session.templateId,
      templateSource: session.templateSource,
      templateHash: support.templateHash,
      sessionTemplateHash: session.templateHash,
      hints: ['请重新执行 doc create start，避免旧字段写入新模板。'],
    });
  }

  let answerMap;
  if (options.answersFile) {
    const batch = readDocAnswersFile(context.root, options.answersFile, 'doc create');
    if (batch.error) return buildDocCreateFailurePayload('answer', batch.error);
    answerMap = batch.answers;
  } else {
    const fieldId = String(options.field || '').trim();
    const input = readDocFieldInput(context, options);
    if (input.error) return buildDocCreateFailurePayload('answer', input.error);
    answerMap = { [fieldId]: input.value };
  }
  const validated = validateCreateAnswerMap(support, answerMap, 'answer', buildDocCreateFailurePayload);
  if (validated.errorPayload) return validated.errorPayload;

  if (validated.answers.document !== undefined) session.answers = validated.answers;
  else {
    if (session.answers?.document !== undefined) return buildDocCreateFailurePayload('answer', 'document 不能与字段输入混用。');
    session.answers = session.answers || {};
    Object.assign(session.answers, validated.answers);
  }
  session.inputHash = computeInputHash(session.answers);
  session.previewHash = '';
  session.previewRawHash = '';
  session.phase = 'answer';
  session.status = 'drafting';
  const persisted = writeDocSession(context.hostRoot, session);
  if (!persisted.ok) return buildDocCreateFailurePayload('answer', 'session 写入失败。', sessionFailureFields(persisted));

  return {
    command: 'doc create',
    operation: 'create',
    phase: 'answer',
    ok: true,
    updatedField: Object.keys(validated.answers).length === 1 ? Object.keys(validated.answers)[0] : '',
    updatedFields: Object.keys(validated.answers),
    file: session.file,
    session: summarizeSession(session),
    missingFields: missingCreateFields(support, session.answers),
    next: buildDocCreateNext(session.id),
  };
}

async function buildDocCreatePreviewPayload(context, options) {
  const loaded = loadDocSession(context, options.session);
  if (loaded.errorPayload) return loaded.errorPayload;
  const session = loaded.session;
  if (!['open', 'drafting', 'previewed'].includes(session.status)) return buildDocCreateFailurePayload('preview', '终态会话不能再次 preview。', { code: 'E_DOC_CREATE_SESSION_ALREADY_APPLIED' });
  const engineCheck = validateDocCreateSessionEngine(context, session, 'preview');
  if (engineCheck) return engineCheck;

  const rendered = await renderDocCreatePreview(context, session);
  if (!rendered.ok) return rendered;

  session.previewHash = rendered.previewHash;
  session.previewRawHash = rawHash(rendered.markdown);
  session.phase = 'preview';
  session.status = 'previewed';
  const persisted = writeDocSession(context.hostRoot, session);
  if (!persisted.ok) return buildDocCreateFailurePayload('preview', 'session 写入失败。', sessionFailureFields(persisted));

  return {
    command: 'doc create',
    operation: 'create',
    phase: 'preview',
    ok: true,
    file: session.file,
    previewHash: rendered.previewHash,
    changedSections: rendered.changedSections,
    diagnostics: rendered.diagnostics,
    ...(options.content ? { content: rendered.markdown, markdown: rendered.markdown } : {}),
    session: summarizeSession(session),
    validation: rendered.validation,
    next: {
      apply: `aiaudit doc create apply --session ${session.id} --json`,
      content: `aiaudit doc create preview --session ${session.id} --content --json`,
    },
  };
}

async function buildDocCreateApplyPayload(context, options) {
  const recovery = recoverDocWriteTransactions({ repoRoot: context.root, hostRoot: context.hostRoot });
  if (!recovery.ok) return buildDocCreateFailurePayload('apply', '存在待恢复事务，拒绝继续。', { ...recovery, ok: false, code: 'doc-transaction-recovery-required', recoveryRequired: true });
  const loaded = loadDocSession(context, options.session);
  if (loaded.errorPayload) return loaded.errorPayload;
  const session = loaded.session;
  if (session.status === 'applied' && session.phase === 'apply') {
    return { command: 'doc create', operation: 'create', phase: 'apply', ok: true, idempotent: true, file: session.file, opId: session.opId, afterHash: session.afterHash, session: summarizeSession(session) };
  }
  const engineCheck = validateDocCreateSessionEngine(context, session, 'apply');
  if (engineCheck) return engineCheck;

  if (!session.previewHash) {
    return buildDocCreateFailurePayload('apply', 'apply 前必须先执行 preview。', {
      session: summarizeSession(session),
      hints: [`aiaudit doc create preview --session ${session.id} --json`],
    });
  }

  const rendered = await renderDocCreatePreview(context, session);
  if (!rendered.ok) return rendered;
  if (rendered.previewHash !== session.previewHash || rawHash(rendered.markdown) !== session.previewRawHash) {
    return buildDocCreateFailurePayload('apply', '当前输入与已确认 preview 不一致，请重新 preview。', {
      session: summarizeSession(session),
      previewHash: rendered.previewHash,
      sessionPreviewHash: session.previewHash,
    });
  }

  return commitDocCreateSession(context, session, rendered, {
    failure: buildDocCreateFailurePayload, summarizeSession, sha256CanonicalText: sha256Text,
    validateDependencies() {
      const engine = validateDocCreateSessionEngine(context, session, 'apply');
      if (engine) return engine;
      const support = resolveCreateTemplateSupport(context, session.templateId);
      return support.ok && support.templateHash === session.templateHash ? { ok: true }
        : { ok: false, code: 'doc-create-template-drift' };
    },
  });
}

async function renderDocCreatePreview(context, session) {
  const support = resolveCreateTemplateSupport(context, session.templateId);
  if (!support.ok) {
    return buildDocCreateFailurePayload('preview', support.message, {
      templateId: session.templateId,
      templateSource: support.templateSource,
      code: support.code,
      hints: support.hints || [],
    });
  }
  if (support.templateHash !== session.templateHash) {
    return buildDocCreateFailurePayload('preview', '模板 hash 已变化，当前 session 已失效。', {
      templateId: session.templateId,
      templateSource: session.templateSource,
      templateHash: support.templateHash,
      sessionTemplateHash: session.templateHash,
      hints: ['请重新执行 doc create start。'],
    });
  }

  const answers = session.answers || {};
  const missingFields = missingCreateFields(support, answers);
  if (missingFields.length > 0) {
    return buildDocCreateFailurePayload('preview', '必填字段尚未填写完整，不能 preview。', {
      missingFields,
      session: summarizeSession(session),
      next: buildDocCreateNext(session.id),
    });
  }

  const rendered = await renderDocCreateContent(context, session, support.fieldSchema);
  const { markdown, validation } = rendered;
  if (!validation.ok) {
    return buildDocCreateFailurePayload('preview', '生成的模板骨架未通过最小结构校验。', {
      validation,
      session: summarizeSession(session),
    });
  }
  const gate = await validateManagedDocumentContent(context, session.file, markdown);
  if (!gate.ok) {
    return buildDocCreateFailurePayload('preview', '生成的受管文档未通过 Document Gate，拒绝继续。', {
      code: 'E_DOC_CREATE_FAST_GATE_FAILED',
      diagnostics: gate.diagnostics || [],
      session: summarizeSession(session),
    });
  }

  return {
    ok: true,
    markdown,
    previewHash: sha256Text(markdown),
    validation,
    gate,
    diagnostics: rendered.diagnostics,
    changedSections: rendered.changedSections,
  };
}

function classifyRisk(changedPaths) {
  if (changedPaths.some((file) => /^packages\/aiaudit\/(Audit|Templates|GitHooks|AIAudit\.js)/.test(file))) return 'core';
  const topLevels = new Set(changedPaths.map((file) => file.split('/')[0]).filter(Boolean));
  if (changedPaths.length > 1 || topLevels.size > 1) return 'multi-file';
  return 'simple';
}

function inferRequiredDocs(changedPaths) {
  if (changedPaths.some((file) => file.toLowerCase().endsWith('.md'))) return ['changed managed Markdown'];
  if (changedPaths.some((file) => /^packages\/aiaudit\//.test(file))) return ['PlanV1 feature anchor', 'acceptanceRecords'];
  return [];
}

function getChangedPaths(context) {
  return (context.changedFiles || []).map((item) => item.path).filter(Boolean);
}

function quoteCommandPath(file) {
  return /\s/.test(file) ? `"${file.replace(/"/g, '\\"')}"` : file;
}

function scopeMatchesChangedSet(scope, changedPaths) {
  if (scope === 'changed-set') return changedPaths.length > 0;
  const parts = scope.split(',').map((item) => item.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((part) => changedPaths.includes(part));
}

function buildDocCreateNext(sessionId) {
  return {
    answer: `aiaudit doc create answer --session ${sessionId} --field <id> --value <text> --json`,
    preview: `aiaudit doc create preview --session ${sessionId} --json`,
    apply: `aiaudit doc create apply --session ${sessionId} --json`,
  };
}

function loadDocSession(context, sessionId) {
  const normalizedId = String(sessionId || '').trim();
  const loaded = createDocSessionStore(context.hostRoot).load(normalizedId, { expectedOperation: 'doc.create' });
  if (loaded.ok) return { session: loaded.session };
  if (loaded.code === 'missing-session') {
    return {
      errorPayload: buildDocCreateFailurePayload('session', 'doc create 需要 --session <id>。'),
    };
  }
  if (loaded.code === 'session-missing') {
    return {
      errorPayload: buildDocCreateFailurePayload('session', `session 不存在：${normalizedId}`, {
        sessionId: normalizedId,
      }),
    };
  }
  if (loaded.code === 'session-expired') {
    return {
      errorPayload: buildDocCreateFailurePayload('session', `session 已过期：${normalizedId}`, {
        sessionId: normalizedId,
      }),
    };
  }
  return {
    errorPayload: buildDocCreateFailurePayload('session', `session 不属于 doc create：${normalizedId}`, {
      sessionId: normalizedId,
    }),
  };
}

function writeDocSession(hostRoot, session) {
  return createDocSessionStore(hostRoot).write(session);
}

function buildDocCreateFailurePayload(phase, message, extra = {}) {
  return {
    command: 'doc create',
    operation: 'create',
    phase,
    ok: false,
    message,
    ...extra,
  };
}

function sessionFailureFields({ code, causeCode, syscall }) {
  return { code, ...(code === 'session-write-failed' && causeCode && syscall ? { causeCode, syscall } : {}) };
}

function validateDocCreateSessionEngine(context, session, phase) {
  const current = buildEngineSnapshot(context.engineRoot || path.join(__dirname, '..'), { entryFile: context.entryFile || '' });
  const result = validateEngineSnapshot(current, session.engineSnapshot);
  if (result.ok) return null;
  return buildDocCreateFailurePayload(phase, result.message, {
    code: result.code,
    changedField: result.changedField || '',
    engineSnapshot: result.engineSnapshot || current,
    sessionEngineSnapshot: result.sessionEngineSnapshot || session.engineSnapshot || null,
  });
}

function buildDocReadFailurePayload(subcommand, message, extra = {}) {
  return {
    command: `doc ${subcommand}`,
    ok: false,
    message,
    ...extra,
  };
}

function buildDocArchiveFailurePayload(message, extra = {}) {
  return {
    command: 'doc archive',
    ok: false,
    message,
    ...extra,
  };
}

function summarizeSession(session) {
  return {
    id: session.id,
    revision: session.revision,
    status: session.status,
    file: session.file,
    templateId: session.templateId,
    templateSource: session.templateSource,
    baseHash: session.baseHash,
    templateHash: session.templateHash,
    engineSnapshot: session.engineSnapshot || null,
    inputHash: session.inputHash,
    previewHash: session.previewHash,
    afterHash: session.afterHash || '',
    target: session.target || null,
    expiresAt: session.expiresAt,
  };
}

function hasDocCreateFastIntent(options) {
  return Boolean(
    options.apply ||
    options.docId ||
    options.docModule ||
    options.docParent ||
    options.title ||
    options.summary
  );
}

function normalizeDocCreatePhase(phase) {
  const normalized = String(phase || '').trim().toLowerCase();
  return normalized || 'start';
}

function normalizeRepoRelativeDocPath(value) {
  const raw = String(value || '').trim();
  if (!raw) return { error: 'doc create 需要 --out <path>。' };
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized) return { error: '--out 路径不能为空。' };
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith('/') || path.isAbsolute(raw)) {
    return { error: `--out 路径须为仓库相对路径（不能用绝对路径）：${raw}` };
  }
  if (normalized.split('/').includes('..')) {
    return { error: `--out 路径不能包含 ..（父级跳转）：${raw}` };
  }
  return { value: normalized };
}

function normalizeRepoOutputPath(value) {
  return String(value || '').replace(/\\/g, '/');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildDefaultArchivePath(file) {
  const day = new Date().toISOString().slice(0, 10);
  return path.posix.join('.openfsn/aiaudit/doc-archive', day, file.replace(/\\/g, '/'));
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeTextAtomically(absPath, text) {
  ensureDir(path.dirname(absPath));
  const tempPath = `${absPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tempPath, String(text), 'utf8');
  fs.renameSync(tempPath, absPath);
}

function writeJsonAtomically(absPath, payload) {
  writeTextAtomically(absPath, `${JSON.stringify(payload, null, 2)}\n`);
}

function computeInputHash(answers) {
  return sha256Text(stableStringify(answers || {}));
}

function stableStringify(value) {
  return JSON.stringify(sortObject(value));
}

function sortObject(value) {
  if (Array.isArray(value)) return value.map(sortObject);
  if (!value || typeof value !== 'object') return value;
  return Object.keys(value).sort().reduce((acc, key) => {
    acc[key] = sortObject(value[key]);
    return acc;
  }, {});
}

function sha256Text(text) {
  return `sha256:${crypto.createHash('sha256').update(String(text).replace(/\r\n/g, '\n'), 'utf8').digest('hex')}`;
}

function hasNonEmptyValue(value) {
  return String(value || '').trim() !== '';
}

module.exports = {
  buildDocTaskInitPayload,
  buildDocClosePayload,
  runDocCreateCommand,
  runDocCloseoutCommand,
  runDocStageCloseoutCommand,
};


