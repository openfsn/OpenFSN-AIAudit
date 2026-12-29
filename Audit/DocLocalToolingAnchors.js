// @aiep doc-local-tooling-and-ci-output-plan#feature/managed-document-registry
// @aiep doc-local-tooling-and-ci-output-plan#feature/doc-show-section-paging
// @aiep doc-local-tooling-and-ci-output-plan#feature/doc-update-actions
// 专用 code-anchor 载体：DocumentGate.js 已归属早期实现计划，避免同文件绑定多个 docId。

const DOC_LOCAL_TOOLING_ANCHORS = Object.freeze({
  managedDocumentRegistry: 'doc-local-tooling-and-ci-output-plan#feature/managed-document-registry',
  docShowSectionPaging: 'doc-local-tooling-and-ci-output-plan#feature/doc-show-section-paging',
  docUpdateActions: 'doc-local-tooling-and-ci-output-plan#feature/doc-update-actions',
});

function listDocLocalToolingAnchors() {
  return Object.values(DOC_LOCAL_TOOLING_ANCHORS);
}

module.exports = {
  DOC_LOCAL_TOOLING_ANCHORS,
  listDocLocalToolingAnchors,
};
