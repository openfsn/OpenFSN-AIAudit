// @aiep cross-project-audit-contract-improvement-plan#feature/doc-contract
function findPlanAcceptanceOrderViolation(acceptances) {
  if (!Array.isArray(acceptances) || acceptances.length < 2) return null;
  let previousTs = null;
  let previousItem = null;
  for (const item of acceptances) {
    const datetime = String(item?.evidence?.datetime || '').trim();
    if (!datetime) continue;
    const timestamp = Date.parse(datetime);
    if (Number.isNaN(timestamp)) continue;
    if (previousTs !== null && timestamp > previousTs) return { item, previousItem };
    previousTs = timestamp;
    previousItem = item;
  }
  return null;
}

module.exports = { findPlanAcceptanceOrderViolation };
