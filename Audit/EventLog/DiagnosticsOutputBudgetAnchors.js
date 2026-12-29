// @aiep diagnostics-output-budget-plan#feature/stats-aggregation
// @aiep diagnostics-output-budget-plan#feature/export-summary
const DIAGNOSTICS_OUTPUT_BUDGET_ANCHORS = Object.freeze([
  'stats-aggregation',
  'export-summary',
]);

function listDiagnosticsOutputBudgetAnchors() {
  return DIAGNOSTICS_OUTPUT_BUDGET_ANCHORS.slice();
}

module.exports = { listDiagnosticsOutputBudgetAnchors };
