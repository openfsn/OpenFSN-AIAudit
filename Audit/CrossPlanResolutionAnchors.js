// @aiep code-anchor-cross-plan-resolution-plan#feature/repo-wide-doc-existence
// @aiep code-anchor-cross-plan-resolution-plan#feature/feature-sync-changeset-scope
/**
 * Static code-anchor carrier for the cross-plan code-anchor resolution fix (0037).
 *
 * The implementation lives in DocumentGate.js (buildRepoDocumentIndex) and
 * DocAnchorRules.js (resolveDocRef / isDocInChangedSet / applyCodeDocSyncRules),
 * both of which already carry historical anchors to older governed plans. Code-anchor
 * policy enforces one document id per source file, so this tiny module keeps the 0037
 * feature anchors explicit without rewriting those legacy anchors.
 */
module.exports = Object.freeze({
  planId: 'code-anchor-cross-plan-resolution-plan',
});
