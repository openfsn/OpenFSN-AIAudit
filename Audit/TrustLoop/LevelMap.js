/**
 * @aiep trust-loop-v13-architecture#feature/f1
 * A.1 — LEVELS → Trust Loop status (single mapping point).
 */

const { LEVELS } = require('../Constants.js');

/** @returns {'fail'|'warning'|'pass'|'skipped'} */
function levelToTrustStatus(level) {
  if (level === LEVELS.FAILURE) return 'fail';
  if (level === LEVELS.WARNING) return 'warning';
  if (level === LEVELS.PASS || level === LEVELS.INFO) return 'pass';
  return 'pass';
}

function trustStatusRank(status) {
  if (status === 'fail') return 3;
  if (status === 'warning') return 2;
  if (status === 'pass') return 1;
  return 0;
}

function worstTrustStatus(a, b) {
  return trustStatusRank(a) >= trustStatusRank(b) ? a : b;
}

/** Raw LEVELS worst for items (failure > warning > pass/info same tier). */
function worstLevelAmongItems(items) {
  const rank = (level) => {
    if (level === LEVELS.FAILURE) return 4;
    if (level === LEVELS.WARNING) return 3;
    if (level === LEVELS.INFO || level === LEVELS.PASS) return 2;
    return 2;
  };
  let worst = LEVELS.PASS;
  for (const item of items) {
    const L = item.level;
    if (rank(L) > rank(worst)) worst = L;
  }
  return worst;
}

module.exports = {
  levelToTrustStatus,
  trustStatusRank,
  worstLevelAmongItems,
  worstTrustStatus,
};
