// @aiep audit-session-performance-plan#feature/source-packaged-entry
// @aiep audit-session-performance-plan#feature/rule-entry-refactor

const AUDIT_SESSION_PERFORMANCE_ANCHORS = Object.freeze({
  sourcePackagedEntry: 'runAudit is the single source and packaged audit executor.',
  ruleEntryRefactor: 'RuleRunner routes executed rule contexts through AuditSession.',
});

module.exports = {
  AUDIT_SESSION_PERFORMANCE_ANCHORS,
};
