/**
 * OFSL-FILE: NumericIdRegistry.js
 * MODULE: aiaudit-trust-loop
 * @aiep aiep-implementation-plan#feature/pr17-core
 *
 * AIEP 附录 A 错误码注册表 — ruleId → numericId 映射。
 * 真源：Scripts/AuditScript/docs/aiep/core/appendix/A-error-codes.md
 */
const REGISTRY = Object.freeze({
  // A.1 document-gate.*
  'document-gate.missing-front-matter': 'AIEP-G-01',
  'document-gate.invalid-front-matter': 'AIEP-G-02',
  'document-gate.missing-required-field': 'AIEP-G-03',
  'document-gate.empty-metadata-field': 'AIEP-G-03a',
  'document-gate.metadata-field-type': 'AIEP-G-03b',
  'document-gate.duplicate-doc-id': 'AIEP-G-04',
  'document-gate.invalid-protocol-value': 'AIEP-G-05',
  'document-gate.datetime-format': 'AIEP-G-05a',
  'document-gate.invalid-section-title': 'AIEP-G-06',
  'document-gate.missing-required-section': 'AIEP-G-07',
  'document-gate.title-count': 'AIEP-G-07a',
  'document-gate.duplicate-section': 'AIEP-G-07b',
  'document-gate.unknown-template': 'AIEP-G-07c',
  'document-gate.invalid-rule-toggle': 'AIEP-G-09',
  'document-gate.archived-profile': 'AIEP-G-10',
  'document-gate.cross-major-coexistence': 'AIEP-G-11',

  // A.2 document-rules.*
  'document-rules.policy-must-bind-feature': 'AIEP-D-01',
  'document-rules.policy-references-unknown-feature': 'AIEP-D-02',
  'document-rules.evidence-path-not-found': 'AIEP-D-03',
  'document-rules.policy-not-bound-by-feature': 'AIEP-D-04',
  'document-rules.evidence-path-out-of-tree': 'AIEP-D-05',
  'document-rules.done-without-pass': 'AIEP-D-10',
  'document-rules.done-missing-evidence-files': 'AIEP-D-11',
  'document-rules.acceptance-must-reference-p': 'AIEP-D-12',
  'document-rules.acceptance-references-unknown-p': 'AIEP-D-13',
  'document-rules.version-not-updated': 'AIEP-D-20',
  'document-rules.datetime-not-updated': 'AIEP-D-20a',
  'document-rules.item-id-reuse': 'AIEP-D-21',
  'document-rules.invalid-item-id-format': 'AIEP-D-22',
  'document-rules.item-id-too-long': 'AIEP-D-23',
  'document-rules.item-reference-cycle': 'AIEP-D-24',
  'document-rules.invalid-status-transition': 'AIEP-G-08',
  'document-rules.doc-status-item-conflict': 'AIEP-G-12',

  // A.3 code-anchor.*
  'code-anchor.unknown-doc': 'AIEP-A-01',
  'code-anchor.unknown-item': 'AIEP-A-02',
  'code-anchor.ambiguous-doc-binding': 'AIEP-A-03',
  'code-anchor.unilateral-claim': 'AIEP-A-04',
  'code-anchor.anchor-regression': 'AIEP-A-05',
  'code-anchor.invalid-annotation': 'AIEP-A-06',

  // A.5 aiep-proof.*
  'aiep-proof.entries-hash-mismatch': 'AIEP-P-01',
  'aiep-proof.schema-violation': 'AIEP-P-02',
});

/**
 * 根据 ruleId 返回附录 A 数字别名。
 * @param {string} ruleId
 * @returns {string|undefined}
 */
function resolveNumericId(ruleId) {
  return REGISTRY[String(ruleId || '')];
}

module.exports = {
  REGISTRY,
  resolveNumericId,
};
