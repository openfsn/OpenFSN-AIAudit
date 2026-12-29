/**
 * @aiep trust-loop-v13-architecture#feature/f1
 * Decision Consistency Function (read-only), appendix A.9 reasonCode.
 */

const { worstTrustStatus } = require('./LevelMap.js');

/**
 * Worst-of over non-skipped Trust statuses (appendix Architecture §4).
 * @param {Array<{status:string}>} entries
 * @returns {'fail'|'warning'|'pass'}
 */
function recomputeAggregateFromEntries(entries) {
  let agg = 'pass';
  for (const e of entries) {
    if (e.status === 'skipped') continue;
    agg = worstTrustStatus(agg, e.status);
  }
  return agg;
}

/**
 * @param {object} params
 * @param {string[]|undefined} params.orderedExecutionHashes
 * @param {string[]|undefined} params.expectedRuleIds
 * @param {Array<{ ruleId: string, executionHash?: string }>} params.entries
 * @returns {object|null} DCFResult fail or null
 */
function validateExecutionBinding(params) {
  const { orderedExecutionHashes, expectedRuleIds, entries } = params;
  if (orderedExecutionHashes == null || orderedExecutionHashes.length === 0) {
    return null;
  }
  if (!expectedRuleIds || orderedExecutionHashes.length !== expectedRuleIds.length) {
    return {
      status: 'fail',
      reasonCode: 'DCF_EXEC_BINDING_MISMATCH',
      violations: ['orderedExecutionHashes length must match expectedRuleIds'],
    };
  }
  if (entries.length !== orderedExecutionHashes.length) {
    return {
      status: 'fail',
      reasonCode: 'DCF_EXEC_BINDING_MISMATCH',
      violations: [
        `orderedExecutionHashes length ${orderedExecutionHashes.length} !== entries length ${entries.length}`,
      ],
    };
  }
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i].ruleId !== expectedRuleIds[i]) {
      return {
        status: 'fail',
        reasonCode: 'DCF_EXEC_BINDING_MISMATCH',
        violations: [`expectedRuleIds[${i}] "${expectedRuleIds[i]}" !== entry.ruleId "${entries[i].ruleId}"`],
      };
    }
    const want = orderedExecutionHashes[i];
    const got = entries[i].executionHash;
    if (typeof want === 'string' && want && got !== want) {
      return {
        status: 'fail',
        reasonCode: 'DCF_EXEC_BINDING_MISMATCH',
        violations: [`executionHash mismatch at index ${i} for ruleId ${entries[i].ruleId}`],
      };
    }
  }
  return null;
}

/**
 * @param {object} params
 * @param {string} params.runOutcome
 * @param {string} params.aggregateStatus
 * @param {string} params.primaryRuleId
 * @param {string} params.primaryRuleStatus
 * @param {Array<{ruleId:string,status:string,decisionRole:string,priority:number,skipReason?:string|null,executionHash?:string}>} params.entries
 * @param {string[]|undefined} params.expectedRuleIds — 本轮契约 ruleId 全量；提供时校验 P4（每 id 恰一条 Proof 对应行）
 * @param {string[]|undefined} params.orderedExecutionHashes — 可选；提供时须与 entries 等长且与 expectedRuleIds 顺序一致，并与各 entry.executionHash 一致（Level-2 锁）
 */
function runDcf(params) {
  const { runOutcome, aggregateStatus, primaryRuleId, primaryRuleStatus, entries } = params;

  if (runOutcome !== aggregateStatus) {
    return {
      status: 'fail',
      reasonCode: 'DCF_RULE1_RUN_OUTCOME_MISMATCH',
      violations: ['runOutcome must equal aggregateStatus'],
    };
  }

  for (const e of entries) {
    if (e.status === 'skipped' && (!e.skipReason || e.skipReason === '')) {
      return {
        status: 'fail',
        reasonCode: 'DCF_SKIP_REASON_EMPTY',
        violations: [`skipped without skipReason: ${e.ruleId}`],
      };
    }
  }

  const bindErr = validateExecutionBinding(params);
  if (bindErr) return bindErr;

  const p4 = validateP4(params.expectedRuleIds, entries);
  if (p4) return p4;

  const recomputedAgg = recomputeAggregateFromEntries(entries);
  if (recomputedAgg !== aggregateStatus) {
    return {
      status: 'fail',
      reasonCode: 'DCF_RULE3_SKIPPED_USED_IN_AGGREGATE_OR_PRIMARY',
      violations: [
        `aggregateStatus ${aggregateStatus} !== recomputed worst-of(non-skipped) ${recomputedAgg}`,
      ],
    };
  }

  for (const e of entries) {
    if (e.status === 'skipped' && e.decisionRole === 'primary') {
      return {
        status: 'fail',
        reasonCode: 'DCF_RULE3_SKIPPED_USED_IN_AGGREGATE_OR_PRIMARY',
        violations: [`skipped entry cannot be primary: ${e.ruleId}`],
      };
    }
  }

  if (primaryRuleId) {
    const primaryRow = entries.find((e) => e.ruleId === primaryRuleId);
    if (!primaryRow || primaryRow.status === 'skipped') {
      return {
        status: 'fail',
        reasonCode: 'DCF_RULE3_SKIPPED_USED_IN_AGGREGATE_OR_PRIMARY',
        violations: ['primaryRuleId must refer to a non-skipped entry'],
      };
    }
  }

  const nonSkipped = entries.filter((e) => e.status !== 'skipped');
  const primaryCandidate = pickPrimary(nonSkipped);
  const expectPrimaryId = primaryCandidate.ruleId || '';
  if (primaryRuleId !== expectPrimaryId) {
    return {
      status: 'fail',
      reasonCode: 'DCF_RULE4_PRIMARY_SELECTION_MISMATCH',
      violations: [`primaryRuleId expected ${expectPrimaryId}, got ${primaryRuleId}`],
    };
  }

  if (primaryRuleStatus === 'pass' && aggregateStatus === 'fail') {
    const hasContributingFail = entries.some(
      (e) => e.decisionRole === 'contributing' && e.status === 'fail',
    );
    if (!hasContributingFail) {
      return {
        status: 'fail',
        reasonCode: 'DCF_RULE2_MISSING_CONTRIBUTING',
        violations: ['primary pass + aggregate fail requires contributing fail'],
      };
    }
  }

  for (const v of params.roleViolations || []) {
    return {
      status: 'fail',
      reasonCode: 'DCF_RULE4_ROLE_TABLE_VIOLATION',
      violations: [v],
    };
  }

  return { status: 'pass', reasonCode: '', violations: [] };
}

/**
 * @param {string[]|undefined} expectedRuleIds
 * @param {Array<{ruleId:string}>} entries
 */
function validateP4(expectedRuleIds, entries) {
  if (!expectedRuleIds || expectedRuleIds.length === 0) return null;
  const counts = new Map();
  for (const e of entries) {
    counts.set(e.ruleId, (counts.get(e.ruleId) || 0) + 1);
  }
  for (const id of expectedRuleIds) {
    const n = counts.get(id) || 0;
    if (n === 0) {
      return {
        status: 'fail',
        reasonCode: 'DCF_P4_MISSING_PROOF_ENTRY',
        violations: [`missing ProofEntry for ruleId ${id}`],
      };
    }
    if (n > 1) {
      return {
        status: 'fail',
        reasonCode: 'DCF_P4_MISSING_PROOF_ENTRY',
        violations: [`expected exactly one ProofEntry per ruleId, got ${n} for ${id}`],
      };
    }
  }
  return null;
}

function pickPrimary(nonSkipped) {
  if (nonSkipped.length === 0) return { ruleId: '', status: '' };
  const sorted = [...nonSkipped].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0;
  });
  return sorted[0];
}

module.exports = {
  runDcf,
  pickPrimary,
  recomputeAggregateFromEntries,
  validateExecutionBinding,
};
