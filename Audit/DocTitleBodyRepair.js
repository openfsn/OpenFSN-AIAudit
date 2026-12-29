// @aiep index-title-hash-repair-plan#feature/joint-repair
const { isDeepStrictEqual } = require('util');
const fs = require('node:fs');
const { locateSectionBounds, scanHeadings } = require('./DocSectionLocator.js');
const { parseMarkdownDocument, parseHeadingBracketSuffix } = require('./DocumentGate/MarkdownDocumentParser.js');
const { resolveSafeDocWriteTarget } = require('./DocManagedBoundary.js');
const { hashRawDocumentContent } = require('./DocOperationProof.js');

function isEmptyTitleDiagnostic(item) {
  return /^(?:doc-target\.)?document-gate\.appendix-body-empty$/.test(item.id || '')
    && /^槽位「documentTitle」/.test(String(item.message || ''));
}

function canRepairTitleBody(target, section = '') {
  if (!target?.managed || String(section).trim()) return false;
  const failures = (target.diagnostics || []).filter((item) => (item.level || 'failure') === 'failure');
  const { isAcceptanceLifecycleDiagnostics } = require('./DocUpdateReceiptLifecycle.js');
  return failures.filter(isEmptyTitleDiagnostic).length === 1
    && failures.every((item) => isEmptyTitleDiagnostic(item) || isAcceptanceLifecycleDiagnostics([item]));
}

function resolveTitleRepairMode(context, target, file, section, raw) {
  if (canRepairTitleBody(target, section)) return 'title-body-only';
  if (!target?.managed || target.template !== 'PlanV1' || section || !hasTitleSummaryFailures(target.diagnostics)) return '';
  return matchesTitleSummarySource(context, file, raw) ? 'title-summary' : '';
}

function hasTitleSummaryFailures(diagnostics = []) {
  const failures = diagnostics.filter((item) => (item.level || 'failure') === 'failure');
  return failures.length === 2 && failures.some(isEmptyTitleDiagnostic)
    && failures.some((item) => /^(?:doc-target\.)?document-gate\.title-regexp$/.test(item.id || ''));
}

function matchesTitleSummarySource(context, file, raw) {
  const target = resolveSafeDocWriteTarget({ root: context.root, file });
  const { matchesGitPlan } = require('./DocManagedRawChain.js');
  if (!target.ok) return false;
  try {
    return matchesGitPlan(context.root, target.path, hashRawDocumentContent(raw ?? fs.readFileSync(target.absolute)));
  } catch { return false; }
}

async function validateTitleSummaryReplacement(context, session, before, after) {
  const { validateManagedDocumentContent } = require('./DocumentGate/DocumentGate.js');
  const original = await validateManagedDocumentContent(context, session.file, before);
  if (session.templateId !== 'PlanV1' || !hasTitleSummaryFailures(original.diagnostics)
    || !matchesTitleSummarySource(context, session.file, before)) {
    return { ok: false, code: 'doc-update-title-summary-baseline-invalid', message: '标题与摘要联合修复需要原始 Git 基线及两个指定诊断。' };
  }
  const parsed = await parseMarkdownDocument(after);
  const title = parseHeadingBracketSuffix(parsed.title || '').bracket;
  const { applyPlanMetadataUpdates } = require('./DocUpdateMetadata.js');
  const renamed = applyPlanMetadataUpdates(before, { 'metadata.title': title });
  if (!renamed.ok) return renamed;
  const inserted = await validateTitleBodyInsertion(renamed.markdown, after);
  return inserted.ok ? { ...inserted, metadataChanges: renamed.changes } : inserted;
}

async function validateTitleBodyInsertion(before, after) {
  const title = locateSectionBounds(before, 'title', 1);
  const headings = scanHeadings(before);
  if (title.status !== 'found' || headings.filter((item) => item.level === 1).length !== 1) return invalid('摘要修复必须有唯一 H1 title。');
  const lines = before.split('\n');
  const firstH2 = headings.find((item) => item.level === 2 && item.line > title.bounds.headingLine);
  const end = firstH2 ? lines.slice(0, firstH2.line).reduce((sum, line) => sum + line.length + 1, 0) : before.length;
  let start = title.bounds.bodyStart;
  let index = title.bounds.headingLine + 1;
  // guidance 原字节必须完整保留，摘要只允许插在 guidance 后、首个 H2 前。
  while (index < lines.length && /^\s*>/.test(lines[index])) {
    start += lines[index].length + 1;
    index += 1;
  }
  let common = 0;
  while (common < Math.min(before.length, after.length, end) && before[common] === after[common]) common += 1;
  const added = after.length - before.length;
  if (added <= 0 || common < start || common > end || after.slice(common + added) !== before.slice(common)) {
    return invalid('摘要修复只能在 H1 guidance 后、首个 H2 前纯插入正文，其他原始字节必须保持不变。');
  }
  const oldDocument = await parseMarkdownDocument(before);
  const nextDocument = await parseMarkdownDocument(after);
  if (firstH2) {
    const summary = await parseMarkdownDocument(after.slice(0, end + added));
    // 用真实首 H2 探测插入后的词法边界，避免副本或未闭合块吞掉原章节。
    const boundary = await parseMarkdownDocument(`${after.slice(0, end + added)}${lines[firstH2.line]}\n`);
    if (summary.sections.length !== 0 || boundary.title !== oldDocument.title || boundary.titleCount !== 1 || boundary.sections.length !== 1
      || boundary.sections[0].title !== oldDocument.sections[0]?.title) {
      return invalid('摘要插入不能新增真实章节或改变原首 H2 的解析边界。');
    }
  }
  const preserved = ['title', 'titleCount', 'documentTitleGuidanceText', 'documentTitleGuidanceHasLeadingBlank',
    'rules', 'featureItems', 'acceptanceItems', 'malformedFeatureItems', 'malformedAcceptanceItems', 'malformedRules',
    'invalidHeadings', 'nonBracketHeadings', 'bracketHeadings'];
  if (preserved.some((key) => !isDeepStrictEqual(oldDocument[key], nextDocument[key]))) {
    return invalid('摘要插入必须保留原章节、规则及验收记录的实际解析内容。');
  }
  return { ok: true, changedSections: ['title'], metadataChanges: null };
}

function invalid(message) { return { ok: false, code: 'doc-update-title-body-only', message }; }

module.exports = { isEmptyTitleDiagnostic, canRepairTitleBody, resolveTitleRepairMode, matchesTitleSummarySource,
  validateTitleBodyInsertion, validateTitleSummaryReplacement };
