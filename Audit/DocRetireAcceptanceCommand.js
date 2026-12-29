// @aiep acceptance-obligation-retirement-plan#feature/retirement-governance
const path = require('path');
const { parseMarkdownDocument } = require('./DocumentGate/MarkdownDocumentParser.js');
const { getDocumentGateConfig } = require('./DocumentGate/DocumentGateConfig.js');
const { validateManagedDocumentContent } = require('./DocumentGate/DocumentGate.js');
const { hashRawDocumentContent, writeDocOperation } = require('./DocOperationProof.js');
const { executeDocWriteTransaction } = require('./DocSessionStore.js');
const { acquireCloseoutLock, releaseCloseoutLock } = require('./Acceptance/AcceptanceCloseoutReceipt.js');
const { resolveAcceptanceCommand } = require('./Acceptance/AcceptanceProofRunner.js');
const { buildAcceptanceRetirementReceipt, persistAcceptanceRetirementReceipt, validateRetirementDependencies,
  readAcceptanceRetirementReceipt, validateAcceptanceRetirementReceipt,
  readRetirementAuthority, verifyRetirementOriginals, readSafeRetirementBytes, materializeRetiredPlan,
  stableStringify, safePath, isValidRetirementReason, failure } = require('./Acceptance/AcceptanceRetirementReceipt.js');

async function runDocRetireAcceptanceCommand(context, options = {}) {
  const file = String(options.file || '');
  if (!safePath(file) || !file.endsWith('.md')) return failure('E_ACCEPTANCE_RETIREMENT_PLAN_PATH', '--file须为本仓安全Plan路径。');
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(options.recordId || '')) return failure('E_ACCEPTANCE_RETIREMENT_RECORD_ID', '--record-id须是原记录的精确ID。');
  if (!isValidRetirementReason(options.reason)) return failure('E_ACCEPTANCE_RETIREMENT_REASON', '--reason须为非空、有界且可逆UTF-8的单行说明。');
  if (options.apply !== true) {
    const prepared = await prepareRetirement(context, options);
    if (!prepared.ok) return prepared;
    return { ok: true, command: prepared.command, status: 'preview', accepted: false, retired: false, applied: false,
      file: prepared.file, recordId: prepared.recordId, previewHash: prepared.previewHash,
      retirementId: prepared.retirementId, retirementRef: prepared.retirementRef,
      planBeforeHash: prepared.planBeforeHash, planAfterHash: prepared.planAfterHash,
      delta: { originalRecord: prepared.receipt.originalRecord,
        retiredRecord: prepared.after.split('\n')[prepared.receipt.recordLineIndex] } };
  }
  if (!/^sha256:[a-f0-9]{64}$/.test(options.previewHash || '')) return failure('E_ACCEPTANCE_RETIREMENT_PREVIEW_REQUIRED', 'apply须提供同输入的--preview-hash。');
  const lock = acquireCloseoutLock({ repoRoot: context.root, targetPlan: file });
  if (!lock.ok) return lock;
  let result;
  try { result = await applyRetirement(context, options); }
  catch { result = failure('E_ACCEPTANCE_RETIREMENT_FAILED', '退役命令无法安全完成。'); }
  finally {
    const released = releaseCloseoutLock(lock);
    if (!released.ok && result?.ok) result = { ...failure(released.code, released.message), retirementRef: result.retirementRef };
  }
  return result;
}

async function prepareRetirement(context, options) {
  const file = options.file;
  const before = readSafeRetirementBytes(context.root, file);
  if (!before.ok) return before;
  const parsed = await parseMarkdownDocument(before.text);
  if (parsed.frontMatter?.error || parsed.frontMatter?.data?.template !== 'PlanV1'
    || parsed.frontMatter?.data?.protocol !== 'aiep@1.0') return failure('E_ACCEPTANCE_RETIREMENT_NOT_PLAN', '退役目标必须是受管PlanV1。');
  const matches = (parsed.acceptanceItems || []).filter(item => item.id === options.recordId);
  if (matches.length !== 1) return failure('E_ACCEPTANCE_RETIREMENT_RECORD', '旧验收记录须在acceptanceRecords中精确存在一次。');
  const record = matches[0];
  const originals = verifyRetirementOriginals(context, file, record, before.text);
  if (!originals.ok) return originals;
  const binding = { targetPlan: file, recordId: record.id, commandId: record.evidence.commandId,
    commandSpecHash: record.evidence.commandSpecHash, scope: record.evidence.scope };
  const authority = readRetirementAuthority(context, options.authority, binding);
  if (!authority.ok) return authority;
  const gateConfig = getDocumentGateConfig(context.config || {});
  const authorityGate = await validateManagedDocumentContent(context, authority.authority.file, authority.text, { gateConfig: { ...gateConfig, enabled: true } });
  if (!authorityGate.ok) return { ...failure('E_ACCEPTANCE_RETIREMENT_AUTHORITY_INVALID', '退役Decision结构校验失败。'), diagnostics: authorityGate.diagnostics };
  const structureGate = await validateManagedDocumentContent(context, file, before.text, {
    gateConfig: { ...gateConfig, enabled: true, acceptanceCommands: { ...gateConfig.acceptanceCommands, enabled: false } },
  });
  if (!structureGate.ok) return { ...failure('E_ACCEPTANCE_RETIREMENT_PLAN_INVALID', '退役目标Plan结构校验失败。'), diagnostics: structureGate.diagnostics };
  const resolution = resolveAcceptanceCommand({ repoRoot: context.root, commandId: binding.commandId, gateConfig });
  if (!resolution.ok) return resolution;
  if (resolution.command.commandSpecHash !== binding.commandSpecHash) return failure('E_ACCEPTANCE_RETIREMENT_SPEC_CHANGED', '现行同ID命令已换规格，不能用旧退役解除新义务。');
  const lines = before.text.split('\n');
  const indexes = lines.map((line, index) => line.replace(/\r$/, '') === `- ${record.text}` ? index : -1).filter(index => index >= 0);
  if (indexes.length !== 1) return failure('E_ACCEPTANCE_RETIREMENT_RECORD', '旧记录原始行无法精确定位。');
  const state = captureConfigurationState(context);
  if (!state.ok) return state;
  const intent = { ...binding, reason: options.reason, authority: authority.authority, originals: originals.originals,
    beforeSnapshot: before.text, originalRecord: lines[indexes[0]], recordLineIndex: indexes[0], planBeforeHash: before.rawHash,
    configState: state.state };
  const intentHash = hashRawDocumentContent(stableStringify(intent));
  const opId = `docop_${intentHash.slice(7)}`;
  const opRef = `.openfsn/aiaudit/doc-ops/${opId}.json`;
  const identity = buildAcceptanceRetirementReceipt({ ...intent, opRef, planAfterHash: '', previewHash: '' });
  const after = materializeRetiredPlan(identity);
  if (after === null) return failure('E_ACCEPTANCE_RETIREMENT_DELTA', '无法生成精确退役delta。');
  const planAfterHash = hashRawDocumentContent(after);
  const previewHash = hashRawDocumentContent(stableStringify({ intentHash, opRef, retirementId: identity.retirementId, planAfterHash, after }));
  const receipt = buildAcceptanceRetirementReceipt({ ...intent, opRef, planAfterHash, previewHash });
  if (receipt.retirementId !== identity.retirementId) return failure('E_ACCEPTANCE_RETIREMENT_IDENTITY', '最终delta发生身份循环。');
  const afterGate = await validateManagedDocumentContent(context, file, after, {
    gateConfig: { ...gateConfig, enabled: true, acceptanceCommands: { ...gateConfig.acceptanceCommands, enabled: false } },
  });
  if (!afterGate.ok) return { ...failure('E_ACCEPTANCE_RETIREMENT_PLAN_INVALID', '退役后Plan结构校验失败。'), diagnostics: afterGate.diagnostics };
  return { ok: true, command: 'doc retire-acceptance', status: 'preview', accepted: false, retired: false, applied: false,
    previewHash, file, recordId: record.id, retirementId: receipt.retirementId, retirementRef: receipt.retirementRef,
    planBeforeHash: before.rawHash, planAfterHash, receipt, before: before.text, after, opId, opRef };
}

function captureConfigurationState(context) {
  try {
    const serializable = JSON.stringify(context.config || {}, (_, value) => value instanceof RegExp ? { regexp: value.source, flags: value.flags }
      : typeof value === 'function' ? { function: String(value) } : value);
    const state = { mergedHash: hashRawDocumentContent(serializable), rawFiles: [] };
    const configured = context.configPath || context.configFile || context.runtime?.configPath;
    if (configured) {
      const ref = path.relative(context.root, path.resolve(context.root, configured)).split(path.sep).join('/');
      const raw = readSafeRetirementBytes(context.root, ref);
      if (!raw.ok) return raw;
      state.rawFiles.push({ ref, rawHash: raw.rawHash });
    }
    return { ok: true, state };
  } catch { return failure('E_ACCEPTANCE_RETIREMENT_CONFIG', '配置身份无法绑定。'); }
}

function createRetirementGuard(context, receipt, checkPersisted = false) {
  return () => {
    if (checkPersisted) {
      const stored = readAcceptanceRetirementReceipt({ repoRoot: context.root, retirementRef: receipt.retirementRef });
      if (!stored.ok || stored.receipt.contentHash !== receipt.contentHash) return failure('E_ACCEPTANCE_RETIREMENT_RECEIPT_DRIFT', '新退役凭证在事务期间缺失或漂移。');
    }
    const state = captureConfigurationState(context);
    if (!state.ok || stableStringify(state.state) !== stableStringify(receipt.configState)) return failure('E_ACCEPTANCE_RETIREMENT_CONFIG_DRIFT', '退役事务期间配置原始身份漂移。');
    const resolution = resolveAcceptanceCommand({ repoRoot: context.root, commandId: receipt.commandId, gateConfig: getDocumentGateConfig(context.config) });
    if (!resolution.ok || resolution.command.commandSpecHash !== receipt.commandSpecHash) return failure('E_ACCEPTANCE_RETIREMENT_SPEC_CHANGED', '退役事务期间命令规格漂移。');
    return validateRetirementDependencies(context, receipt);
  };
}

async function applyRetirement(context, options) {
  const prepared = await prepareRetirement(context, options);
  if (!prepared.ok) return prepared;
  if (prepared.previewHash !== options.previewHash) return failure('E_ACCEPTANCE_RETIREMENT_PREVIEW_MISMATCH', '输入或依赖已变化，previewHash不匹配，目标零写入。');
  const guard = createRetirementGuard(context, prepared.receipt);
  const checked = guard();
  if (!checked.ok) return checked;
  const persisted = persistAcceptanceRetirementReceipt({ repoRoot: context.root, receipt: prepared.receipt });
  if (!persisted.ok) return persisted;
  const persistedGuard = createRetirementGuard(context, prepared.receipt, true);
  const docop = { opId: prepared.opId, operation: 'doc.retire-acceptance.apply', phase: 'apply', file: options.file,
    template: 'PlanV1', beforeHash: prepared.planBeforeHash, afterHash: prepared.planAfterHash,
    inputHash: prepared.previewHash, previewHash: prepared.previewHash, sessionId: '', reason: options.reason, notAuditDecision: true,
    command: { subcommand: 'retire-acceptance', phase: 'apply', recordId: options.recordId,
      retirementId: prepared.retirementId, retirementRef: prepared.retirementRef, authority: options.authority,
      commandId: prepared.receipt.commandId, commandSpecHash: prepared.receipt.commandSpecHash, scope: prepared.receipt.scope } };
  const hostRoot = context.hostRoot || path.join(context.root, '.openfsn', 'aiaudit');
  const transaction = executeDocWriteTransaction({ repoRoot: context.root, hostRoot, operation: 'doc.update', file: options.file,
    beforeText: prepared.before, afterText: prepared.after, proofFile: prepared.opRef, beforeCommit: persistedGuard, afterTargetWrite: persistedGuard,
    writeProof(publicationOptions) { writeDocOperation(hostRoot, prepared.opId, docop, { ...publicationOptions, create: true }); } });
  if (!transaction.ok) return { ...failure('E_ACCEPTANCE_RETIREMENT_WRITE', 'receipt已持久化但Plan/doc-op事务失败；孤立凭证不构成退役。'), causeCode: transaction.code,
    retirementRef: prepared.retirementRef, retirementId: prepared.retirementId,
    recoveryRequired: transaction.recoveryRequired === true,
    ...(transaction.journalId ? { journalId: transaction.journalId } : {}) };
  const committed = readSafeRetirementBytes(context.root, options.file);
  if (!committed.ok || committed.rawHash !== prepared.planAfterHash) return failure('E_ACCEPTANCE_RETIREMENT_COMMITTED_DRIFT', '退役事务后Plan原始字节漂移。');
  const parsed = await parseMarkdownDocument(committed.text);
  const checkedReceipt = validateAcceptanceRetirementReceipt({ context, targetPlan: options.file,
    record: parsed.acceptanceItems.find(item => item.id === options.recordId), receipt: prepared.receipt,
    markdown: committed.text, acceptanceItems: parsed.acceptanceItems });
  if (!checkedReceipt.ok) return checkedReceipt;
  return { ok: true, command: 'doc retire-acceptance', status: 'retired', retired: true, accepted: false, applied: true,
    file: options.file, recordId: options.recordId, retirementId: prepared.retirementId, retirementRef: prepared.retirementRef,
    previewHash: prepared.previewHash, planBeforeHash: prepared.planBeforeHash, planAfterHash: prepared.planAfterHash,
    docOpProofRef: prepared.opRef };
}

module.exports = { runDocRetireAcceptanceCommand };
