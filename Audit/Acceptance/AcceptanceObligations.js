// @aiep acceptance-obligation-retirement-plan#feature/retirement-governance
const { getDocumentGateConfig } = require('../DocumentGate/DocumentGateConfig.js');
const { listApplicableAcceptanceCommandIds, resolveAcceptanceCommand } = require('./AcceptanceProofRunner.js');
const { readAcceptanceRetirementReceipt, validateAcceptanceRetirementReceipt,
  readSafeRetirementBytes, safePath, failure } = require('./AcceptanceRetirementReceipt.js');
const HASH = /^sha256:[a-f0-9]{64}$/;

function getAcceptanceObligations(context, file, parsed, options = {}) {
  const gateConfig = options.gateConfig || getDocumentGateConfig(context.config || {});
  const applicable = listApplicableAcceptanceCommandIds(gateConfig, file);
  const required = [...(gateConfig.acceptanceCommands?.requiredCommandIds || [])];
  const records = parsed.acceptanceItems || [];
  const markdown = options.markdown ?? parsed.raw;
  const markers = findLossRecoveryMarkers(markdown).map((item) => item.id);
  const lossState = markers.length
    ? require('./AcceptanceEvidenceLossRecovery.js').readAcceptanceEvidenceLossRecoveries(context, file)
    : { ok: true, recoveries: [] };
  if (markers.some((id) => !lossState.recoveries?.some((item) => item.op.opId === id)))
    return failure('E_ACCEPTANCE_LOSS_MARKER_INVALID', '恢复标记缺少对应的正式操作。');
  if (!lossState.ok) return lossState;
  const lossObligations = [];
  for (const recovery of lossState.recoveries) {
    const lines = readLossAcceptanceLines(markdown);
    const anchor = lossRecoveryAnchor(recovery.op.opId);
    const anchored = lines.filter((line) => line.replace(/\r$/, '') === anchor).length === 1;
    const active = recovery.recovery.members.filter((item) => item.marker !== null);
    const complete = active.length > 0 && active.every((item) => lines.filter((line) => line === item.marker.replace(/\r$/, '')).length === 1);
    const absent = active.every((item) => !lines.includes(item.marker.replace(/\r$/, '')));
    if (!(complete && !anchored) && !(anchored && absent))
      return failure('E_ACCEPTANCE_LOSS_MARKER_INVALID', '恢复标记或来源锚缺失、重复或混杂。');
    for (const member of recovery.recovery.members) {
      if (member.marker === null) continue;
      const id = new RegExp('^- test/([^:]+): blocked: ').exec(member.marker)?.[1];
      if (!id) {
        return failure('E_ACCEPTANCE_LOSS_MARKER_INVALID', '恢复标记缺失或被修改；不得通过普通更新消除验收义务。');
      }
      const fields = {};
      for (const part of member.originalRecord.split(';').slice(1)) {
        const match = /^([A-Za-z][A-Za-z0-9_-]*)=(.+)$/.exec(part.trim());
        if (match) fields[match[1]] = match[2].trim();
      }
      if (fields.commandId !== member.commandId) {
        return failure('E_ACCEPTANCE_LOSS_MARKER_INVALID', '原验收记录缺少命令规格或范围绑定。');
      }
      const key = JSON.stringify([id, member.commandId]);
      if (!lossObligations.some((item) => item.key === key)) lossObligations.push({ key, recordId: id,
        commandId: member.commandId, commandSpecHash: fields.commandSpecHash, scope: fields.scope, recoveryAfterHash: recovery.op.afterHash });
    }
  }
  const retirements = [];
  const retiredRecordIds = [];
  const retiredCommandIds = [];
  for (const record of records) {
    const evidence = record.evidence || {};
    if (!['retiredBy', 'retirementRef', 'retirementId'].some(key => Object.hasOwn(evidence, key))) continue;
    const loaded = readAcceptanceRetirementReceipt({ repoRoot: context.root, retirementRef: evidence.retirementRef });
    const validation = loaded.ok ? validateAcceptanceRetirementReceipt({ context, targetPlan: file, record,
      receipt: loaded.receipt, markdown: options.verifyPersistedOrigin === true ? undefined : options.markdown ?? parsed.raw,
      gateConfig, acceptanceItems: options.verifyPersistedOrigin === true ? undefined : records }) : loaded;
    if (!validation.ok) return { ...validation, retiredRecordIds: [], retiredCommandIds: [], retirements,
      effectiveApplicableIds: applicable, effectiveRequiredIds: required };
    retiredRecordIds.push(record.id);
    const current = resolveAcceptanceCommand({ repoRoot: context.root, commandId: evidence.commandId, gateConfig });
    if (!current.ok && current.code !== 'E_ACCEPTANCE_COMMAND_UNKNOWN') return { ...current, retiredRecordIds: [], retiredCommandIds: [], retirements,
      effectiveApplicableIds: applicable, effectiveRequiredIds: required };
    const sameSpecification = !current.ok || current.command.commandSpecHash === evidence.commandSpecHash;
    if (sameSpecification && !retiredCommandIds.includes(evidence.commandId)) retiredCommandIds.push(evidence.commandId);
    retirements.push({ recordId: record.id, commandId: evidence.commandId, commandSpecHash: evidence.commandSpecHash,
      retirementRef: evidence.retirementRef, retirementId: evidence.retirementId,
      retirementRawHash: loaded.rawHash, authority: validation.receipt.authority, originals: validation.receipt.originals,
      docOpRef: validation.receipt.opRef, docOpRawHash: validation.docOpRawHash,
      receipt: validation.receipt });
  }
  const retired = new Set(retiredCommandIds);
  return { ok: true, retiredRecordIds, retiredCommandIds, retirements, lossObligations, lossRecoveries: lossState.recoveries,
    effectiveApplicableIds: applicable.filter(id => !retired.has(id)),
    effectiveRequiredIds: required.filter(id => !retired.has(id)) };
}

function readLossAcceptanceLines(markdown) {
  const lines = require('../DocumentGate/DocumentTemplateQuality.js').scanMarkdownLines(String(markdown || ''), true);
  let inside = false;
  const result = [];
  for (const item of lines) {
    if (item.fenced) continue;
    const line = item.line === item.visibleText ? item.line.replace(/\r$/, '') : '';
    if (/^## /.test(line)) { inside = /^## acceptanceRecords(?:\s+\[.*\])?\s*$/.test(line); continue; }
    if (inside) result.push(line);
  }
  return result;
}

function findLossRecoveryMarkers(markdown) {
  const pattern = /^(?:- test\/[a-z0-9-]+: blocked: .*; |验收恢复来源： )lossRecoveryOp=(docop_[A-Za-z0-9_-]+)(?:; datetime=[^;]+)?$/;
  return readLossAcceptanceLines(markdown).map((line) => ({ line, id: pattern.exec(line)?.[1] }))
    .filter((item) => item.id);
}

function validatesFreshLossReceipt(context, file, obligation, receipt, recoveries, rows, currentPlanHash) {
  if (receipt.commandId !== obligation.commandId || recoveries.some((recovery) => recovery.recovery.members.some((member) =>
    member.receiptRef === receipt.receiptRef || member.proofRef === receipt.proofRef))) return false;
  const path = require('path');
  const rawContext = { ...context, hostRoot: context.hostRoot || path.join(context.root, '.openfsn', 'aiaudit') };
  return require('../DocManagedRawChain.js').hasFreshLossReceiptChain(rawContext, file,
    obligation.recoveryAfterHash, receipt, rows, currentPlanHash);
}

function lossRecoveryAnchor(opId) {
  return '验收恢复来源： lossRecoveryOp=' + opId;
}

function collectAcceptanceRetirementDependencies(context, retirements = []) {
  if (!Array.isArray(retirements)) return failure('E_ACCEPTANCE_RETIREMENT_DEPENDENCY_INVALID', '退役依赖集合必须是数组。');
  const rawRefs = [];
  for (const item of retirements) {
    const entries = [
      [item?.retirementRef, item?.retirementRawHash, /^\.openfsn\/aiaudit\/TrustLoop\/AcceptanceRetirementReceipts\/[a-f0-9]{64}\.json$/],
      [item?.docOpRef, item?.docOpRawHash, /^\.openfsn\/aiaudit\/doc-ops\/docop_[a-zA-Z0-9_-]+\.json$/],
      [item?.authority?.file, item?.authority?.rawHash, /\.md$/],
      [item?.originals?.proofRef, item?.originals?.proofRawHash, /^\.openfsn\/aiaudit\/TrustLoop\/AcceptanceProofs\/[a-f0-9]{64}\.json$/],
      [item?.originals?.receiptRef, item?.originals?.receiptRawHash, /^\.openfsn\/aiaudit\/TrustLoop\/AcceptanceCloseoutReceipts\/[a-f0-9]{64}\.json$/],
    ];
    for (const [ref, rawHash, pattern] of entries) {
      if (!safePath(ref) || !pattern.test(ref) || !HASH.test(rawHash || '')) return failure('E_ACCEPTANCE_RETIREMENT_DEPENDENCY_INVALID', '退役依赖必须完整绑定五类已验证原始文件身份。');
      rawRefs.push({ ref, rawHash });
    }
  }
  const snapshot = normalizeDependencySnapshot(rawRefs);
  if (!snapshot.ok) return snapshot;
  const guard = createAcceptanceRetirementDependencyGuard(context, snapshot.rawRefs);
  const checked = guard();
  return checked.ok ? snapshot : checked;
}

function normalizeDependencySnapshot(rawRefs) {
  if (!Array.isArray(rawRefs) || rawRefs.length > 4096) return failure('E_ACCEPTANCE_RETIREMENT_DEPENDENCY_INVALID', '退役依赖快照无效或超过有界集合上限。');
  const unique = new Map();
  for (const item of rawRefs) {
    if (!item || Object.keys(item).sort().join(',') !== 'rawHash,ref' || !safePath(item.ref) || !HASH.test(item.rawHash || '')) {
      return failure('E_ACCEPTANCE_RETIREMENT_DEPENDENCY_INVALID', '退役依赖快照必须是精确ref/rawHash绑定。');
    }
    if (unique.has(item.ref) && unique.get(item.ref) !== item.rawHash) return failure('E_ACCEPTANCE_RETIREMENT_DEPENDENCY_INVALID', '同一退役依赖路径出现冲突的原始身份。');
    unique.set(item.ref, item.rawHash);
  }
  return { ok: true, rawRefs: [...unique].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([ref, rawHash]) => ({ ref, rawHash })) };
}

function createAcceptanceRetirementDependencyGuard(context, rawRefs = []) {
  const snapshot = normalizeDependencySnapshot(rawRefs);
  return () => {
    if (!snapshot.ok) return snapshot;
    for (const item of snapshot.rawRefs) {
      const loaded = readSafeRetirementBytes(context.root, item.ref);
      if (!loaded.ok || loaded.rawHash !== item.rawHash) return failure('E_ACCEPTANCE_RETIREMENT_DEPENDENCY_DRIFT', '退役receipt/doc-op、授权Decision或旧proof/receipt原始字节在预览后或事务期间变化。');
    }
    return { ok: true };
  };
}

module.exports = { findLossRecoveryMarkers, readLossAcceptanceLines, validatesFreshLossReceipt, lossRecoveryAnchor, getAcceptanceObligations, collectAcceptanceRetirementDependencies, createAcceptanceRetirementDependencyGuard };
