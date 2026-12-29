// @aiep doc-command-safety-efficiency-remediation-plan#feature/doc-proof-adapter
const fs = require('fs');
const path = require('path');
const { findDocOpProofEvidence } = require('../DocEvidence.js');
const { listApplicableAcceptanceCommandIds } = require('./AcceptanceProofRunner.js');
const { getAcceptanceObligations, validatesFreshLossReceipt } = require('./AcceptanceObligations.js');
const { validatePruningReceiptBinding } = require('./AcceptanceHistoryPruning.js');
const {
  aggregateCloseoutStatuses,
  decodePlanContent,
  hashPlanContent,
  readCloseoutReceipt,
  validateCloseoutReceipt,
} = require('./AcceptanceCloseoutReceipt.js');

async function validateCloseEvidence(options) {
  const { repoRoot, engineRoot, entryFile, file, markdown, acceptanceItems, gateConfig, blockers } = options;
  const statuses = [];
  if (acceptanceItems.length === 0) {
    blockers.push(`${file}: 缺少 acceptanceRecords/test 证据。`);
    return 'unverified';
  }

  const passItems = acceptanceItems.filter((item) => String(item.status || '').trim().toLowerCase() === 'pass');
  if (passItems.length === 0) {
    blockers.push(`${file}: 没有 pass 状态的 acceptanceRecords。`);
    return 'unverified';
  }

  const commandConfig = gateConfig.acceptanceCommands || {};
  const context = options.context || { root: repoRoot, engineRoot, entryFile, config: { documentGate: gateConfig } };
  const obligations = getAcceptanceObligations(context, file, { acceptanceItems, raw: markdown }, { gateConfig, markdown });
  if (!obligations.ok) {
    blockers.push(`${file}: 正式退役证据无效：${obligations.code}。${obligations.message}`);
    return 'failed';
  }
  const requiredIds = commandConfig.enabled ? obligations.effectiveRequiredIds : [];
  const seenIds = new Set();
  const lossSatisfied = new Set();
  let planBytes;
  try {
    const target = path.resolve(repoRoot, ...String(file || '').split(/[\\/]+/));
    const relative = path.relative(path.resolve(repoRoot), target);
    if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) throw new Error('path');
    planBytes = options.planBytes == null ? fs.readFileSync(target) : Buffer.from(options.planBytes);
    if (decodePlanContent(planBytes) !== String(markdown ?? '')) throw new Error('content');
  } catch {
    blockers.push(`${file}: 当前 Plan 原始 UTF-8 字节无法与解析内容一致验证。`);
    return 'failed';
  }
  const currentPlanHash = hashPlanContent(planBytes);

  const commandItems = passItems.filter((item) => hasCommandEvidenceIntent(item.evidence));
  for (const item of commandItems) {
    const evidence = item.evidence || {};
    const label = `${file}: test/${item.id || 'unknown'}`;
    const receiptRef = String(evidence.receiptRef || '').trim();
    const receiptId = String(evidence.receiptId || '').trim();
    const proofHash = String(evidence.proofHash || '').trim();
    if (!receiptRef || !receiptId || !proofHash) {
      const docOpProof = findDocOpProofEvidence(item, evidence);
      if (docOpProof) {
        blockers.push(
          `${label} 引用了 doc-op proof（${docOpProof}），但 doc-op proof 不是 acceptanceRecords 命令证据；` +
          '必须由 doc closeout 写入不可变 CloseoutReceiptV1。',
        );
      } else {
        blockers.push(`${label} 是 legacy-unverified：缺少 receiptId、receiptRef 或 proofHash。`);
      }
      statuses.push('unverified');
      continue;
    }
    const loaded = readCloseoutReceipt({ repoRoot, receiptRef });
    if (!loaded.ok) {
      blockers.push(`${label} 的 closeout receipt 无法读取：${loaded.code}。`);
      statuses.push('failed');
      continue;
    }
    const validated = validateCloseoutReceipt({
      repoRoot,
      engineRoot,
      entryFile,
      gateConfig,
      targetPlan: file,
      currentPlanHash,
      evidence,
      receipt: loaded.receipt,
    });
    if (!validated.ok) {
      const detail = String(validated.message || '').trim();
      blockers.push(`${label} 的 closeout receipt 无效：${validated.code}。${detail}${formatCloseoutReceiptHint(validated, file)}`);
      statuses.push(validated.status || 'failed');
      continue;
    }
    const pruning = validatePruningReceiptBinding({ repoRoot, receipt: loaded.receipt });
    if (!pruning.ok) {
      blockers.push(`${label} 的历史清理doc-op无效：${pruning.code}。${pruning.message}`);
      statuses.push('failed');
      continue;
    }
    seenIds.add(loaded.receipt.commandId);
    for (const obligation of obligations.lossObligations || []) {
      if (validatesFreshLossReceipt(context, file, obligation, loaded.receipt, obligations.lossRecoveries || [], acceptanceItems, currentPlanHash)) lossSatisfied.add(obligation.key);
    }
    statuses.push('passed');
  }

  for (const obligation of obligations.lossObligations || []) {
    if (!lossSatisfied.has(obligation.key)) {
      blockers.push(`${file}: test/${obligation.recordId} 缺少同命令的新验收。`);
      statuses.push('unverified');
    }
  }
  const applicableCommandIds = obligations.effectiveApplicableIds;
  if (commandConfig.enabled && requiredIds.length === 0 && applicableCommandIds.length > 0 && seenIds.size === 0) {
    blockers.push(`${file}: acceptanceCommands 已启用，但没有任何有效 CloseoutReceiptV1 验收证据。`);
    statuses.push('unverified');
  }

  for (const requiredId of requiredIds) {
    if (!seenIds.has(requiredId)) {
      blockers.push(`${file}: 缺少必需 commandId=${requiredId} 的验收证据。`);
      statuses.push('unverified');
    }
  }
  return aggregateCloseoutStatuses(statuses);
}

function formatCloseoutReceiptHint(result, file) {
  if (String(result?.code || '') !== 'E_CLOSEOUT_RECEIPT_FRESHNESS') return '';
  return ` 请重新运行对应 acceptance 命令并执行 doc closeout --replace-stale。若仅需收敛待暂存路径，请先核对该 receipt 的 allowedDelta；只有待暂存路径全部属于 allowedDelta 时，才运行：aiaudit doc stage-closeout --file ${file}。stage-closeout 只整理 allowedDelta 内的暂存，不能修复源码内容、HEAD、scope、artifact 或 engine 快照漂移。`;
}

function hasCommandEvidenceIntent(evidence = {}) {
  return ['commandId', 'receiptId', 'receiptRef', 'proofHash', 'proofRef', 'commandSpecHash', 'exitCode', 'scope']
    .some((field) => String(evidence[field] || '').trim() !== '');
}

module.exports = {
  validateCloseEvidence,
};
