// @aiep markdown-length-governance-plan#feature/parser-recursive-lead
// @aiep markdown-length-governance-plan#feature/lead-only-counting
// @aiep markdown-length-governance-plan#feature/freeform-default-budget
// @aiep markdown-length-governance-plan#feature/length-profile-tiers
// @aiep markdown-length-governance-plan#feature/doc-total-length
// @aiep markdown-length-governance-plan#feature/line-length
//
// 0033 markdown 长度治理「批1（R1 分级计长 + R2 自由子节预算）+ 批2（R3 文档级 + R4 行级）」
// 专用 code-anchor 载体。parser（MarkdownDocumentParser）/ gate（DocumentGate）/ config
// （DocumentGateConfig）等核心文件已被其它 plan 的锚点注解绑定；将本批 feature 锚点集中到本载体，
// 避免在已绑定文件内再加 docId 触发 code-anchor 的 ambiguous-doc-binding。锚点 docId
// （markdown-length-governance-plan）须落在本轮变更集已扫描的受管 Markdown，否则报 code-anchor 的
// unknown-doc（故每批提交须含 0033 plan 闭环）。
'use strict';

/**
 * DocumentGate 长度治理新引入的诊断 id 真源（集中登记，供检索与后续批次复用）。
 * 批1：freeformSubsectionMaxLength（R2 自由子节预算）。
 * 批2：documentTotalLength（R3 文档正文总长 20K/40K）、lineMaxLength（R4 单行 500，strict 专属）。
 * strict 转 error（批3）由 StrictPreset 复用同一批诊断 id。
 */
const MARKDOWN_LENGTH_GOVERNANCE_DIAGNOSTIC_IDS = Object.freeze({
  appendixBodyMaxLength: 'appendix-body-maxlength',
  freeformSubsectionMaxLength: 'markdown-freeform-subsection-maxlength',
  documentTotalLength: 'markdown-document-total-length',
  lineMaxLength: 'markdown-line-maxlength',
});

module.exports = { MARKDOWN_LENGTH_GOVERNANCE_DIAGNOSTIC_IDS };
