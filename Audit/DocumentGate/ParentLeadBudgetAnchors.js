// @aiep universal-template-guidance-inline-budget-plan#feature/parent-lead-body-budget
/**
 * 父节引言段长度校验（0032）的静态 code-anchor 载体。
 *
 * 实现散落在 DocumentGate.js 与 MarkdownDocumentParser.js，二者均已承载更早受管
 * 计划的历史锚点；code-anchor 规则要求单个源文件只归属一个文档 id，故由本微模块
 * 单独承载 0032 的 feature 锚点，避免重写既有 anchor 造成 ambiguous-doc-binding。
 */
module.exports = Object.freeze({
  planId: 'universal-template-guidance-inline-budget-plan',
});
