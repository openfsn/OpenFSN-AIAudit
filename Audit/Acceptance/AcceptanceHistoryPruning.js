// @aiep acceptance-obligation-retirement-plan#feature/covered-history
const fs = require('fs');
const path = require('path');
const { hashRawDocumentContent, buildDocOperationProof } = require('../DocOperationProof.js');
const { locateSectionBounds } = require('../DocSectionLocator.js');
const { readMarkdownLinesOutsideFencedCode } = require('../DocumentGate/DocumentTemplateQuality.js');

const IDENTITY_FIELDS = new Set(['commandId', 'commandSpecHash', 'scope', 'proofRef', 'proofHash', 'receiptRef', 'receiptId', 'retiredBy', 'retirementRef', 'retirementId']);
const SNAPSHOT_FIELDS = ['schemaVersion', 'targetPlan', 'beforeHash', 'beforeContent', 'commandIds', 'records'];
const RECORD_FIELDS = ['id', 'lineIndex', 'line', 'lineHash'];
const COMMAND_ID = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;

function failure(message) { return { ok: false, code: 'E_CLOSEOUT_HISTORY_PRUNE_INVALID', message }; }

function legacyRecords(markdown) {
  const section = locateSectionBounds(markdown, 'acceptanceRecords', 2);
  if (section.status !== 'found') return null;
  const rawLines = markdown.split('\n');
  const visible = readMarkdownLinesOutsideFencedCode(markdown);
  const result = [];
  let offset = 0;
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index];
    if (offset >= section.bounds.bodyStart && offset < section.bounds.end) {
      const match = /^-\s+test\/([a-z0-9][a-z0-9-]*):\s+pending:\s+/.exec(String(visible[index] || '').trim());
      if (match) {
        const fields = line.split(';').slice(1).flatMap((part) => {
          const field = /^\s*([A-Za-z][A-Za-z0-9_-]*)=(.*?)\s*$/.exec(part);
          return field ? [[field[1], field[2]]] : [];
        });
        if (!fields.some(([key]) => IDENTITY_FIELDS.has(key))
          && fields.filter(([key]) => key === 'invalidatedBy').length === 1
          && fields.some(([key, value]) => key === 'invalidatedBy' && value === 'doc-update')) {
          result.push({ id: match[1], lineIndex: index, line, lineHash: hashRawDocumentContent(line) });
        }
      }
    }
    offset += line.length + 1;
  }
  return result;
}

function prepareCoveredHistoryPruning({ file, markdown, effectiveCommandIds, coveredCommandIds }) {
  const commandIds = [...new Set(effectiveCommandIds || [])].sort();
  const covered = new Set(coveredCommandIds || []);
  if (!commandIds.length || commandIds.some((id) => !COMMAND_ID.test(id) || !covered.has(id))) {
    return failure('清理历史必须由非空且全部现行适用命令的本批通过 proof 覆盖。');
  }
  const records = legacyRecords(markdown);
  if (!records) return failure('acceptanceRecords 无法唯一定位，拒绝清理历史。');
  if (new Set(records.map((item) => item.id)).size !== records.length) return failure('旧历史 ID 重复，拒绝清理。');
  const snapshot = {
    schemaVersion: 1, targetPlan: file, beforeHash: hashRawDocumentContent(markdown),
    beforeContent: markdown, commandIds, records,
  };
  return { ok: true, snapshot, markdown: applyCoveredHistoryPruning(markdown, snapshot) };
}

function exactFields(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === fields.slice().sort().join(',');
}

function validateCoveredHistoryPruning(snapshot, { targetPlan, beforeHash, coveredCommandIds } = {}) {
  if (!exactFields(snapshot, SNAPSHOT_FIELDS) || snapshot.schemaVersion !== 1
    || snapshot.targetPlan !== targetPlan || typeof snapshot.beforeContent !== 'string'
    || snapshot.beforeHash !== beforeHash || hashRawDocumentContent(snapshot.beforeContent) !== beforeHash
    || !Array.isArray(snapshot.commandIds) || !snapshot.commandIds.length
    || snapshot.commandIds.some((id) => typeof id !== 'string' || !COMMAND_ID.test(id))
    || JSON.stringify(snapshot.commandIds) !== JSON.stringify([...new Set(snapshot.commandIds)].sort())
    || !Array.isArray(snapshot.records)) return failure('历史清理快照与目标 Plan 原始身份不匹配。');
  if (coveredCommandIds && snapshot.commandIds.some((id) => !new Set(coveredCommandIds).has(id))) {
    return failure('历史清理快照的命令未获完整通过证据覆盖。');
  }
  const expected = legacyRecords(snapshot.beforeContent);
  if (!expected || expected.length !== snapshot.records.length
    || new Set(expected.map((item) => item.id)).size !== expected.length
    || snapshot.records.some((item, index) => !exactFields(item, RECORD_FIELDS)
      || RECORD_FIELDS.some((key) => item[key] !== expected[index][key]))) {
    return failure('历史清理只允许精确删除已覆盖旧记录，原文、位置或集合已漂移。');
  }
  return { ok: true, snapshot };
}

function applyCoveredHistoryPruning(markdown, snapshot) {
  const removed = new Set(snapshot.records.map((item) => item.lineIndex));
  return markdown.split('\n').filter((_, index) => !removed.has(index)).join('\n');
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}

function validatePruningReceiptBinding({ repoRoot, receipt, operation, closeoutProposal }) {
  const snapshot = receipt.allowedDelta?.prunedHistory;
  if (!snapshot) return operation?.command?.prunedHistory
    ? failure('本次 closeout 清理材料未绑定在全部 receipt 中。') : { ok: true };
  let op = operation;
  if (!op) {
    const ref = receipt.allowedDelta.docOpProofRef;
    if (!/^\.openfsn\/aiaudit\/doc-ops\/docop_[A-Za-z0-9_-]+\.json$/.test(ref || '')) return failure('历史清理未绑定正式 doc-op。');
    try {
      let target = fs.realpathSync(repoRoot);
      for (const part of ref.split('/')) {
        target = path.join(target, part);
        const stat = fs.lstatSync(target);
        if (stat.isSymbolicLink()) throw new Error('link');
      }
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error('file');
      const bytes = fs.readFileSync(target);
      op = JSON.parse(bytes.toString('utf8'));
      if (!Buffer.from(`${JSON.stringify(buildDocOperationProof(op), null, 2)}\n`, 'utf8').equals(bytes)) throw new Error('canonical');
    } catch { return failure('历史清理 doc-op 缺失、链接、过大或非正式规范原文。'); }
  }
  const members = Array.isArray(op.command?.batch) ? op.command.batch : [op.command];
  const identityFields = ['receiptId', 'receiptRef', 'proofRef', 'proofHash', 'commandId'];
  if (!members.length || members.length > 16
    || members.some((member) => !member || identityFields.some((key) => typeof member[key] !== 'string' || !member[key])
      || !COMMAND_ID.test(member.commandId))
    || new Set(members.map((member) => member.commandId)).size !== members.length) {
    return failure('历史清理批次必须包含1至16个身份完整且commandId唯一的成员。');
  }
  const covered = members.map((member) => member?.commandId);
  const validation = validateCoveredHistoryPruning(snapshot, {
    targetPlan: receipt.targetPlan, beforeHash: receipt.planBeforeHash, coveredCommandIds: covered,
  });
  if (!validation.ok) return validation;
  const bindsReceipt = members.some((member) => identityFields
    .every((key) => member?.[key] === receipt[key]));
  const opRef = receipt.allowedDelta.docOpProofRef;
  if (op.operation !== 'doc.closeout.apply' || op.phase !== 'apply' || op.file !== receipt.targetPlan
    || op.beforeHash !== receipt.planBeforeHash || op.afterHash !== receipt.planAfterHash
    || op.command?.subcommand !== 'closeout' || !bindsReceipt
    || !/^\.openfsn\/aiaudit\/doc-ops\/docop_[A-Za-z0-9_-]+\.json$/.test(opRef || '')
    || opRef !== `.openfsn/aiaudit/doc-ops/${op.opId}.json`
    || JSON.stringify(canonical(op.command.prunedHistory)) !== JSON.stringify(canonical(snapshot))) {
    return failure('历史清理 doc-op 与 receipt 的精确删除材料不一致。');
  }
  // 延迟加载以保留CloseoutReceipt对历史清理校验的单向初始化。
  const { validateCloseoutReceiptHistory } = require('./AcceptanceCloseoutReceipt.js');
  const { readCloseoutReceiptForProposal } = require('./AcceptanceCloseoutProposal.js');
  for (const member of members) {
    const loaded = readCloseoutReceiptForProposal({ repoRoot, targetPlan: receipt.targetPlan,
      receiptRef: member.receiptRef, closeoutProposal });
    if (!loaded.ok) return failure('历史清理批次成员的正式receipt无法读取。');
    const memberReceipt = loaded.receipt;
    const evidence = { ...member, commandSpecHash: memberReceipt.commandSpecHash, scope: memberReceipt.scope?.semanticId };
    const history = validateCloseoutReceiptHistory({ repoRoot, targetPlan: receipt.targetPlan, evidence, receipt: memberReceipt });
    if (!history.ok || memberReceipt.planBeforeHash !== op.beforeHash || memberReceipt.planAfterHash !== op.afterHash
      || memberReceipt.allowedDelta.docOpProofRef !== opRef
      || JSON.stringify(canonical(memberReceipt.allowedDelta.prunedHistory)) !== JSON.stringify(canonical(snapshot))) {
      return failure('历史清理批次成员未绑定同一Plan、doc-op及完整原文清理材料。');
    }
  }
  return { ok: true, snapshot };
}

module.exports = { prepareCoveredHistoryPruning, validateCoveredHistoryPruning, applyCoveredHistoryPruning, validatePruningReceiptBinding };
