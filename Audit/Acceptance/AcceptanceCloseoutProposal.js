// @aiep multi-plan-reacceptance-recovery-plan#feature/multi-plan-recovery
const fs = require('fs');
const { hashRawDocumentContent } = require('../DocOperationProof.js');

const proposals = new WeakMap();

function failure(message) {
  return { ok: false, code: 'E_CLOSEOUT_PROPOSAL_INVALID', message };
}

function createCloseoutProposal({ repoRoot, file, beforeBytes, afterBytes, docOperation, docOpBytes, receipts }) {
  try {
    const root = fs.realpathSync(repoRoot);
    const beforeHash = hashRawDocumentContent(beforeBytes);
    const afterHash = hashRawDocumentContent(afterBytes);
    const opRef = `.openfsn/aiaudit/doc-ops/${docOperation.opId}.json`;
    if (docOperation.file !== file || docOperation.operation !== 'doc.closeout.apply'
      || docOperation.beforeHash !== beforeHash || docOperation.afterHash !== afterHash
      || !Buffer.from(`${JSON.stringify(docOperation, null, 2)}\n`, 'utf8').equals(docOpBytes)
      || !Array.isArray(receipts) || !receipts.length || receipts.length > 16) {
      return failure('closeout 提案未绑定同一 Plan、官方 doc-op 和完整 receipt 集合。');
    }
    const members = Array.isArray(docOperation.command?.batch) ? docOperation.command.batch : [docOperation.command];
    if (members.length !== receipts.length || members.some((member, index) =>
      ['receiptId', 'receiptRef', 'proofRef', 'proofHash', 'commandId'].some((key) => member?.[key] !== receipts[index][key]))) {
      return failure('closeout 提案 doc-op 的成员集合与全部 receipt 不一致。');
    }
    const sources = new Map();
    const receiptRefs = new Set();
    sources.set(file, Buffer.from(afterBytes));
    sources.set(opRef, Buffer.from(docOpBytes));
    const { prepareCloseoutReceiptPersistence } = require('./AcceptanceCloseoutReceipt.js');
    for (const receipt of receipts) {
      const prepared = prepareCloseoutReceiptPersistence(receipt);
      if (!prepared.ok || receiptRefs.has(receipt.receiptRef) || receipt.targetPlan !== file
        || receipt.planBeforeHash !== beforeHash || receipt.planAfterHash !== afterHash
        || receipt.allowedDelta.docOpProofRef !== opRef
        || (receipt.allowedDelta.environment.schemaVersion === 3
          && receipt.allowedDelta.docOpRawHash !== hashRawDocumentContent(docOpBytes))) {
        return failure('closeout 提案 receipt 的原始字节或前后态不一致。');
      }
      sources.set(receipt.receiptRef, Buffer.from(prepared.bytes));
      receiptRefs.add(receipt.receiptRef);
    }
    const proposal = Object.freeze({});
    proposals.set(proposal, { root, file, beforeBytes: Buffer.from(beforeBytes), beforeHash, afterHash, opRef, sources, receiptRefs });
    getCloseoutProposalView(proposal, root);
    return { ok: true, proposal };
  } catch {
    return failure('closeout 提案的磁盘前态无法安全绑定。');
  }
}

function getCloseoutProposalView(proposal, repoRoot) {
  if (proposal === undefined) return null;
  const state = proposals.get(proposal);
  const plan = state && require('./AcceptanceRetirementReceipt.js').readSafeRetirementBytes(repoRoot, state.file);
  if (!state || fs.realpathSync(repoRoot) !== state.root || !plan?.ok || !plan.bytes.equals(state.beforeBytes)) {
    throw Object.assign(new Error('closeout 提案能力、仓库或磁盘前态已变化。'), { code: 'E_CLOSEOUT_PROPOSAL_INVALID' });
  }
  // 不向调用方暴露存储中的可变 Buffer、Map 或 receipt 对象。
  return Object.freeze({
    file: state.file, beforeHash: state.beforeHash, afterHash: state.afterHash, opRef: state.opRef,
    readSource(ref) {
      const stored = state.sources.get(ref);
      if (!stored) return null;
      const bytes = Buffer.from(stored);
      return { ref, bytes, rawHash: hashRawDocumentContent(bytes), mode: '100644' };
    },
    readReceipt(ref) {
      if (!state.receiptRefs.has(ref)) return null;
      const bytes = state.sources.get(ref);
      return { ok: true, status: 'proposed', receipt: JSON.parse(bytes.toString('utf8')), rawHash: hashRawDocumentContent(bytes) };
    },
  });
}

function readCloseoutReceiptForProposal(options) {
  try {
    const view = getCloseoutProposalView(options.closeoutProposal, options.repoRoot);
    const proposed = view?.file === options.targetPlan ? view.readReceipt(options.receiptRef) : null;
    return proposed || require('./AcceptanceCloseoutReceipt.js').readCloseoutReceipt(options);
  } catch {
    return failure('closeout 提案能力或磁盘前态无效，拒绝读取候选 receipt。');
  }
}

module.exports = { createCloseoutProposal, getCloseoutProposalView, readCloseoutReceiptForProposal };
