// @aiep cross-project-audit-contract-improvement-plan#feature/diagnostics
'use strict';

function listChangedCloseoutDimensions(expected, actual, stableStringify) {
  const dimensions = [
    ['git.head', expected?.git?.head, actual?.git?.head],
    ['git.treeHash', expected?.git?.treeHash, actual?.git?.treeHash],
    ['git.changedSetHash', expected?.git?.changedSetHash, actual?.git?.changedSetHash],
    ['git.changedFileCount', expected?.git?.changedFileCount, actual?.git?.changedFileCount],
    ['git.artifactExclusionsHash', expected?.git?.artifactExclusionsHash, actual?.git?.artifactExclusionsHash],
    ['scopeFiles.hash', expected?.scopeFiles?.hash, actual?.scopeFiles?.hash],
    ['scopeFiles.count', expected?.scopeFiles?.count, actual?.scopeFiles?.count],
    ['artifacts.hash', expected?.artifacts?.hash, actual?.artifacts?.hash],
    ['artifacts.count', expected?.artifacts?.count, actual?.artifacts?.count],
    ['engineBuildId', expected?.engineBuildId, actual?.engineBuildId],
  ];
  return dimensions.filter(([, before, after]) => stableStringify(before) !== stableStringify(after)).map(([name]) => name);
}

function createCloseoutFreshnessFailure(changedDimensions) {
  const changed = Array.isArray(changedDimensions) ? changedDimensions : [];
  return {
    ok: false,
    status: 'failed',
    code: 'E_CLOSEOUT_RECEIPT_FRESHNESS',
    message: `closeout receipt 已过期，快照维度发生变化：${changed.join('、') || 'snapshotHash'}。`,
    changedDimensions: changed,
  };
}

module.exports = { listChangedCloseoutDimensions, createCloseoutFreshnessFailure };
