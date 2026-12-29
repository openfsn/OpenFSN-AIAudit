// @aiep acceptance-evidence-loss-recovery-plan#feature/recovery
const fs = require('fs');
const path = require('path');
const { parseMarkdownDocument } = require('./DocumentGate/MarkdownDocumentParser.js');
const { parseStrictJson } = require('./DocMigrationOrigin.js');
const { getDocumentGateConfig } = require('./DocumentGate/DocumentGateConfig.js');
const { validateManagedDocumentContent } = require('./DocumentGate/DocumentGate.js');
const { buildDocOperationProof, hashRawDocumentContent, writeDocOperation } = require('./DocOperationProof.js');
const { executeDocWriteTransaction } = require('./DocSessionStore.js');
const { acquireCloseoutLock, releaseCloseoutLock } = require('./Acceptance/AcceptanceCloseoutReceipt.js');
const { safePath, isValidRetirementReason, stableStringify, readSafeRetirementBytes } = require('./Acceptance/AcceptanceRetirementReceipt.js');
const { OP, RECEIPT, PROOF, bad, git, anchorFile, requireUnrecoverableEvidence, validateOldOperation, verifyMember, memberKey,
  materializeRecovery, recoveryIdentity, recoveryPreviewHash, markerFromOriginal, validateRecordEvidence,
  validateRecoveredReplacements, readAcceptanceEvidenceLossRecoveries } = require('./Acceptance/AcceptanceEvidenceLossRecovery.js');

function readManifest(context, ref) {
  if (!safePath(ref) || !ref.endsWith('.json')) return bad('manifest 须为本仓安全 JSON 路径。');
  const loaded = readSafeRetirementBytes(context.root, ref);
  if (!loaded.ok) return loaded;
  try {
    const decoded = parseStrictJson(loaded.text);
    if (!decoded.ok) return bad('manifest JSON 无效、包含重复键或超出解析预算。');
    const value = decoded.value;
    if (!value || Object.keys(value).sort().join(',') !== 'members,schemaVersion' || value.schemaVersion !== 1
      || !Array.isArray(value.members) || value.members.length < 1 || value.members.length > 256) return bad('manifest 结构或成员数量不合法。');
    const seen = new Set();
    for (const item of value.members) {
      if (!item || Object.keys(item).sort().join(',') !== 'commandId,docOpRef,proofRef,receiptRef'
        || !OP.test(item.docOpRef || '') || !RECEIPT.test(item.receiptRef || '') || !PROOF.test(item.proofRef || '')
        || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(item.commandId || '') || seen.has(memberKey(item))) return bad('manifest 成员必须是唯一的精确四元组。');
      seen.add(memberKey(item));
    }
    return { ok: true, members: value.members, rawHash: loaded.rawHash };
  } catch { return bad('manifest 不是有效 JSON。'); }
}

function captureConfigurationState(context) {
  try {
    const serialized = JSON.stringify(context.config || {}, (_, value) => value instanceof RegExp
      ? { regexp: value.source, flags: value.flags } : typeof value === 'function' ? { function: String(value) } : value);
    const state = { mergedHash: hashRawDocumentContent(serialized), rawFiles: [] };
    const configured = context.configPath || context.configFile || context.runtime?.configPath;
    if (configured) {
      const ref = path.relative(context.root, path.resolve(context.root, configured)).split(path.sep).join('/');
      const loaded = readSafeRetirementBytes(context.root, ref);
      if (!loaded.ok) return loaded;
      state.rawFiles.push({ ref, rawHash: loaded.rawHash });
    }
    return { ok: true, state };
  } catch { return bad('无法绑定当前配置身份。'); }
}

async function prepare(context, options) {
  const file = options.file;
  const manifestRef = options.manifest || options.manifestPath;
  if (!safePath(file) || !file.endsWith('.md') || !isValidRetirementReason(options.reason)) return bad('Plan 路径或处置原因不合法。');
  const headResult = git(context.root, ['rev-parse', '--verify', 'HEAD']);
  const baseHead = headResult.stdout?.toString('utf8').trim();
  if (headResult.status !== 0 || !/^[a-f0-9]{40,64}$/.test(baseHead || '')) return bad('无法确定 Git HEAD。');
  const plan = anchorFile(context.root, baseHead, file);
  if (!plan.ok) return plan;
  const manifest = readManifest(context, manifestRef);
  if (!manifest.ok) return manifest;
  const parsed = await parseMarkdownDocument(plan.text);
  if (parsed.frontMatter?.error || parsed.frontMatter?.data?.template !== 'PlanV1' || parsed.frontMatter?.data?.protocol !== 'aiep@1.0') return bad('目标不是受管 PlanV1。');
  const config = getDocumentGateConfig(context.config || {});
  const gateConfig = { ...config, enabled: true, acceptanceCommands: { ...config.acceptanceCommands, enabled: false } };
  const gate = await validateManagedDocumentContent(context, file, plan.text, { gateConfig });
  if (!gate.ok) return { ...bad('目标 Plan 结构无效。'), diagnostics: gate.diagnostics };
  const prior = readAcceptanceEvidenceLossRecoveries(context, file);
  if (!prior.ok) return prior;
  const configuration = captureConfigurationState(context);
  if (!configuration.ok) return configuration;
  const directory = path.join(context.root, '.openfsn', 'aiaudit', 'doc-ops');
  let names;
  try { names = fs.readdirSync(directory); } catch { return bad('无法枚举旧 doc-op。'); }
  if (names.length > 4096) return bad('doc-op 数量超过上限。');
  const selected = new Map(manifest.members.map(item => [memberKey(item), item]));
  const found = new Set();
  const members = [];
  const observed = [];
  for (const name of names.sort()) {
    const ref = `.openfsn/aiaudit/doc-ops/${name}`;
    if (!OP.test(ref)) continue;
    const loaded = readSafeRetirementBytes(context.root, ref);
    if (!loaded.ok) return loaded;
    let hint;
    try { hint = JSON.parse(loaded.text); } catch { continue; }
    if (hint?.operation !== 'doc.closeout.apply' || hint.file !== file) continue;
    const decoded = parseStrictJson(loaded.text);
    if (!decoded.ok) return bad('目标旧 doc-op JSON 无效或含重复键。');
    const op = decoded.value;
    const shape = validateOldOperation(op, ref, file);
    if (!shape.ok) return shape;
    const edge = { ref, rawHash: loaded.rawHash, members: [] };
    observed.push(edge);
    for (const oldMember of shape.members) {
      const tuple = { docOpRef: ref, commandId: oldMember.commandId, receiptRef: oldMember.receiptRef, proofRef: oldMember.proofRef };
      const key = memberKey(tuple);
      const state = verifyMember(context, file, op, ref, oldMember);
      if (!state.ok) return state;
      edge.members.push({ ...tuple, receipt: state.receipt, proof: state.proof });
      const missing = !state.receipt.present || !state.proof.present;
      const previouslyRecorded = (prior.recoveryByOldRef.get(ref) || []).some(item => memberKey(item) === key);
      if (!selected.has(key)) {
        if (missing && !previouslyRecorded) return bad('目标旧 closeout 存在未声明的缺失成员。');
        continue;
      }
      if (!missing || previouslyRecorded) return bad('完整或已登记的旧成员不可再次登记。');
      const anchored = anchorFile(context.root, baseHead, ref);
      if (!anchored.ok) return anchored;
      for (const [field, value] of [['receipt', tuple.receiptRef], ['proof', tuple.proofRef]]) {
        if (!state[field].present) {
          const available = requireUnrecoverableEvidence(context.root, value);
          if (!available.ok) return available;
        }
      }
      const records = (parsed.acceptanceItems || []).filter(item => item.evidence?.receiptRef === tuple.receiptRef);
      if (records.length > 1 || records.some(item => item.evidence?.commandId !== tuple.commandId || item.evidence?.proofRef !== tuple.proofRef
        || item.evidence?.receiptId !== oldMember.receiptId || item.evidence?.proofHash !== oldMember.proofHash)) return bad('当前验收记录与旧成员错绑或重复。');
      let originalRecord = null;
      if (records.length) {
        const matches = plan.text.split('\n').filter(line => line.replace(/\r$/, '') === `- ${records[0].text}`);
        if (matches.length !== 1) return bad('当前历史记录无法精确定位。');
        originalRecord = matches[0];
      }
      const entry = { ...tuple, docOpRawHash: anchored.rawHash, receipt: state.receipt, proof: state.proof, originalRecord, marker: null };
      const binding = validateRecordEvidence(context, entry, originalRecord);
      if (!binding.ok) return binding;
      found.add(key);
      members.push(entry);
    }
  }
  if (found.size !== selected.size) return bad('manifest 包含未知或非目标旧成员。');
  const replacements = validateRecoveredReplacements(context, file, baseHead, members);
  if (!replacements.ok) return replacements;
  members.sort((a, b) => memberKey(a).localeCompare(memberKey(b)));
  const recovery = { baseHead, planBeforeHash: plan.rawHash, reason: options.reason,
    manifestRef, manifestRawHash: manifest.rawHash, configState: configuration.state, observed, members };
  const opId = recoveryIdentity(recovery);
  for (const member of members) {
    if (member.originalRecord === null) continue;
    const marker = markerFromOriginal(member.originalRecord, member, opId);
    if (!marker) return bad('原记录缺少可保留的 commandId、covers、reviewed 或 datetime。');
    member.marker = marker;
  }
  const after = materializeRecovery(recovery, plan.text);
  if (after === null) return bad('无法形成精确 Plan delta。');
  if (after === plan.text) return bad('纯历史成员缺少当前 Plan 锚点；请与当前缺件记录合批处置。');
  recovery.planAfterHash = hashRawDocumentContent(after);
  const afterGate = await validateManagedDocumentContent(context, file, after, { gateConfig });
  if (!afterGate.ok) return { ...bad('恢复后 Plan 结构无效。'), diagnostics: afterGate.diagnostics };
  const previewHash = recoveryPreviewHash(recovery);
  const operation = buildDocOperationProof({ opId, operation: 'doc.recover-acceptance.apply', phase: 'apply', file,
    template: 'PlanV1', beforeHash: recovery.planBeforeHash, afterHash: recovery.planAfterHash,
    inputHash: previewHash, previewHash, sessionId: '', reason: options.reason, notAuditDecision: true,
    command: { subcommand: 'recover-acceptance', phase: 'apply', recovery } });
  const operationText = `${JSON.stringify(operation, null, 2)}\n`;
  if (Buffer.byteLength(operationText, 'utf8') > 1024 * 1024 || !parseStrictJson(operationText).ok) return bad('预演产生的恢复操作超过正式 doc-op 读取预算。');
  return { ok: true, file, manifestRef, manifestRawHash: manifest.rawHash, baseHead, before: plan.text, after,
    opId, opRef: `.openfsn/aiaudit/doc-ops/${opId}.json`, previewHash, recovery, operation,
    docOpNames: names.filter(name => OP.test(`.openfsn/aiaudit/doc-ops/${name}`)).sort() };
}

function guard(context, prepared, afterTargetWrite) {
  const head = git(context.root, ['rev-parse', '--verify', 'HEAD']);
  if (head.status !== 0 || head.stdout.toString('utf8').trim() !== prepared.baseHead) return bad('事务期间 HEAD 已变化。');
  const manifest = readManifest(context, prepared.manifestRef);
  if (!manifest.ok || manifest.rawHash !== prepared.manifestRawHash) return bad('事务期间 manifest 已变化。');
  const configuration = captureConfigurationState(context);
  if (!configuration.ok || stableStringify(configuration.state) !== stableStringify(prepared.recovery.configState)) return bad('事务期间配置已变化。');
  try {
    const names = fs.readdirSync(path.join(context.root, '.openfsn', 'aiaudit', 'doc-ops'))
      .filter(name => OP.test(`.openfsn/aiaudit/doc-ops/${name}`)).sort();
    if (stableStringify(names) !== stableStringify(prepared.docOpNames)) return bad('事务期间 doc-op 集合已变化。');
  } catch { return bad('事务期间 doc-op 集合无法安全读取。'); }
  if (!afterTargetWrite) {
    const plan = anchorFile(context.root, prepared.baseHead, prepared.file);
    if (!plan.ok) return plan;
  } else {
    const plan = readSafeRetirementBytes(context.root, prepared.file);
    if (!plan.ok || plan.rawHash !== prepared.recovery.planAfterHash) return bad('事务期间目标 Plan 已变化。');
    const baselineIndex = git(context.root, ['diff', '--cached', '--quiet', prepared.baseHead, '--', prepared.file]);
    if (baselineIndex.status !== 0) return bad('事务期间 Plan index 已变化。');
  }
  for (const edge of prepared.recovery.observed) {
    const loaded = readSafeRetirementBytes(context.root, edge.ref);
    if (!loaded.ok || loaded.rawHash !== edge.rawHash) return bad('事务期间目标旧边已变化。');
    const decoded = parseStrictJson(loaded.text);
    if (!decoded.ok) return bad('旧 doc-op 不可解析。');
    const op = decoded.value;
    const shape = validateOldOperation(op, edge.ref, prepared.file);
    if (!shape.ok || shape.members.length !== edge.members.length) return bad('事务期间旧成员集合已变化。');
    for (const observed of edge.members) {
      const old = shape.members.find(item => memberKey({ ...item, docOpRef: edge.ref }) === memberKey(observed));
      if (!old) return bad('事务期间旧成员已变化。');
      const state = verifyMember(context, prepared.file, op, edge.ref, old);
      if (!state.ok || stableStringify(state.receipt) !== stableStringify(observed.receipt)
        || stableStringify(state.proof) !== stableStringify(observed.proof)) return bad('事务期间目标旧原件状态已变化。');
    }
  }
  for (const member of prepared.recovery.members) {
    const loaded = anchorFile(context.root, prepared.baseHead, member.docOpRef);
    if (!loaded.ok || loaded.rawHash !== member.docOpRawHash) return bad('事务期间旧 doc-op 已变化。');
    const decoded = parseStrictJson(loaded.text);
    if (!decoded.ok) return bad('旧 doc-op 不可解析。');
    const op = decoded.value;
    const shape = validateOldOperation(op, member.docOpRef, prepared.file);
    const old = shape.ok && shape.members.find(item => memberKey({ ...item, docOpRef: member.docOpRef }) === memberKey(member));
    if (!old) return bad('旧成员不再匹配。');
    const state = verifyMember(context, prepared.file, op, member.docOpRef, old);
    if (!state.ok || stableStringify(state.receipt) !== stableStringify(member.receipt)
      || stableStringify(state.proof) !== stableStringify(member.proof)) return bad('事务期间原件状态已变化。');
    for (const [field, ref] of [['receipt', member.receiptRef], ['proof', member.proofRef]]) {
      if (!member[field].present) {
        const recoverable = requireUnrecoverableEvidence(context.root, ref);
        if (!recoverable.ok) return recoverable;
      }
    }
  }
  return { ok: true };
}

async function runDocRecoverAcceptanceCommand(context, options = {}) {
  if (options.apply !== true) {
    const result = await prepare(context, options);
    if (!result.ok) return result;
    return { ok: true, command: 'doc recover-acceptance', status: 'preview', accepted: false, applied: false, notAuditDecision: true,
      file: result.file, previewHash: result.previewHash, docOpProofRef: result.opRef,
      planBeforeHash: result.recovery.planBeforeHash, planAfterHash: result.recovery.planAfterHash, members: result.recovery.members };
  }
  if (!/^sha256:[a-f0-9]{64}$/.test(options.previewHash || '')) return bad('apply 须提供预览哈希。');
  if (!safePath(options.file || '')) return bad('Plan 路径不安全。');
  const lock = acquireCloseoutLock({ repoRoot: context.root, targetPlan: options.file });
  if (!lock.ok) return lock;
  let result;
  try {
    const prepared = await prepare(context, options);
    if (!prepared.ok) result = prepared;
    else if (prepared.previewHash !== options.previewHash) result = bad('预览输入已变化，拒绝写入。');
    else {
      const hostRoot = context.hostRoot || path.join(context.root, '.openfsn', 'aiaudit');
      const transaction = executeDocWriteTransaction({ repoRoot: context.root, hostRoot, operation: 'doc.update', file: prepared.file,
        beforeText: prepared.before, afterText: prepared.after, proofFile: prepared.opRef,
        beforeCommit: () => guard(context, prepared, false), afterTargetWrite: () => guard(context, prepared, true),
        writeProof(publicationOptions) { writeDocOperation(hostRoot, prepared.opId, prepared.operation, { ...publicationOptions, create: true }); } });
      result = transaction.ok ? { ok: true, command: 'doc recover-acceptance', status: 'blocked', accepted: false, applied: true, notAuditDecision: true,
        file: prepared.file, previewHash: prepared.previewHash, docOpProofRef: prepared.opRef, members: prepared.recovery.members }
        : { ...bad('Plan/doc-op 事务失败。'), causeCode: transaction.code, recoveryRequired: transaction.recoveryRequired === true };
    }
  } catch { result = bad('恢复命令无法安全完成。'); }
  finally {
    const released = releaseCloseoutLock(lock);
    if (!released.ok && result?.ok) result = { ...bad('恢复锁释放失败。'), causeCode: released.code };
  }
  return result;
}

module.exports = { runDocRecoverAcceptanceCommand };
