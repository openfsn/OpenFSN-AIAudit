// @aiep single-document-logical-transaction-plan#feature/input
const { findTemplateSlot, SUPPORTED_SECTIONS, resolveUpdateAction, validateUpdateAnswerMap } = require('./DocAnswerValidation.js');
const { resolveOptionalSectionBootstrap } = require('./DocUpdateOptionalSection.js');
const { locateSectionBounds, scanHeadings } = require('./DocSectionLocator.js');
const { validatePlanMetadataValue } = require('./DocUpdateMetadata.js');
const { validateLogicalInput, validateDocumentBudget } = require('./DocLogicalInput.js');
const { parseMarkdownDocument, parseHeadingBracketSuffix } = require('./DocumentGate/MarkdownDocumentParser.js');
const { isDeepStrictEqual } = require('util');
const { validateTitleBodyInsertion, validateTitleSummaryReplacement } = require('./DocTitleBodyRepair.js');
const { inspectTitleIndexReplacement } = require('./DocIndexTitleRepair.js');
const { isControlledH3NarrativeReplacement } = require('./DocControlledH3Narrative.js');

async function renderLogicalUpdate(context, session, original, helpers) {
  const checked = validateLogicalInput(session.answers);
  if (!checked.ok) return helpers.failure('preview', checked.message, { code: checked.code });
  if (session.repairMode?.startsWith('title-') && session.answers.action !== 'replace-document') {
    return helpers.failure('preview', '摘要修复仅接受全文纯插入输入。', { code: 'doc-update-title-body-only' });
  }
  if (session.answers.action === 'replace-document') {
    const result = await validateFullReplacement(session, original, session.answers.body, context);
    const budget = validateDocumentBudget(session.answers.body, context);
    if (!budget.ok) return helpers.failure('preview', budget.message, { code: budget.code });
    if (!result.ok) return helpers.failure('preview', result.message, { code: result.code });
    return { ...helpers.result(original, session.answers.body, result.changedSections, result.metadataChanges),
      ...(result.indexTitleRepair ? { indexTitleRepair: result.indexTitleRepair } : {}) };
  }
  let markdown = original;
  const targets = new Set();
  const sections = new Set();
  const seenSections = new Set();
  const replacedSections = new Set();
  const metadataChanges = {};
  for (const [index, op] of session.answers.operations.entries()) {
    const fail = (phase, message, extra = {}) => helpers.failure(phase, message, { ...extra, operationIndex: index });
    const section = op.section.trim();
    const location = locateSectionBounds(markdown, section);
    const slot = findTemplateSlot(context, session.templateId, section);
    const acceptanceSectionBootstrap = helpers.acceptanceRecords.shouldBootstrap(context, session.templateId, section, location.status === 'found', slot, markdown) ? slot : null;
    const optionalSectionBootstrap = location.status === 'missing' && !acceptanceSectionBootstrap
      ? resolveOptionalSectionBootstrap(context, session.templateId, section, markdown) : null;
    if (location.status === 'ambiguous' || (location.status !== 'found' && !acceptanceSectionBootstrap && !optionalSectionBootstrap)) {
      return fail('preview', `无法唯一定位可信 section：${section}`, { code: 'doc-update-section-not-found' });
    }
    const dynamicSection = !SUPPORTED_SECTIONS[section] && Boolean(location.status === 'found' || optionalSectionBootstrap);
    const action = resolveUpdateAction(section, slot, dynamicSection, op.action, fail);
    if (action.errorPayload) return action.errorPayload;
    if (action.value === 'move-record') return fail('preview', '文档级操作不允许 move-record 修复旁路。', { code: 'doc-logical-action-invalid' });
    if (action.value === 'replace-section') {
      if (seenSections.has(section)) return fail('preview', 'replace-section 必须是该节首操作且至多一次。', { code: 'doc-logical-target-conflict' });
      replacedSections.add(section);
    } else if (replacedSections.has(section) && !['append', 'prepend'].includes(action.value)) {
      return fail('preview', '全节替换后只允许 append/prepend。', { code: 'doc-logical-target-conflict' });
    }
    seenSections.add(section);
    const fields = { ...op.fields };
    const recordId = fields.recordId;
    delete fields.recordId;
    if (recordId !== undefined && action.value !== 'replace-record') return fail('preview', 'recordId 仅用于 replace-record。', { code: 'doc-logical-selector-invalid' });
    const replacement = action.value === 'replace-record'
      ? helpers.acceptanceRecords.resolveReplacement(markdown, recordId, 'preview') : null;
    if (replacement?.errorPayload) return replacement.errorPayload;
    const current = { ...session, section, action: action.value, answers: {}, dynamicSection,
      optionalSectionBootstrap, acceptanceSectionBootstrap,
      recordId: replacement?.recordId || '', oldLineHash: replacement?.oldLineHash || '' };
    const validated = validateUpdateAnswerMap(context, current, fields, 'preview', {
      failure: fail, validateReplacementValue: helpers.acceptanceRecords.validateReplacementValue,
    });
    if (validated.errorPayload) return validated.errorPayload;
    current.answers = validated.answers;
    const keys = logicalTargets(current);
    for (const key of keys) {
      if (targets.has(key)) return fail('preview', `同一逻辑目标重复：${key}`, { code: 'doc-logical-target-conflict' });
      targets.add(key);
    }
    if (['acceptanceRecords', 'versionHistory'].includes(section) && ['append', 'prepend'].includes(current.action)) {
      const record = current.answers.record || current.answers.entry || '';
      const ids = [...record.matchAll(/^\s*-\s*(test\/[^:\s]+):/gm)].map((match) => match[1]);
      if (new Set(ids).size !== ids.length || ids.some((id) => new RegExp(`^\\s*-\\s*${escapeRegExp(id)}:`, 'm').test(markdown))) {
        return fail('preview', '新增记录 ID 重复。', { code: 'doc-logical-record-duplicate' });
      }
    }
    const rendered = await helpers.renderSingle(context, current, markdown);
    if (!rendered.ok) return { ...rendered, operationIndex: index };
    markdown = rendered.markdown;
    sections.add(section);
    if (optionalSectionBootstrap || acceptanceSectionBootstrap) sections.add('tableOfContents');
    Object.assign(metadataChanges, rendered.metadataChanges || {});
  }
  const budget = validateDocumentBudget(markdown, context);
  if (!budget.ok) return helpers.failure('preview', budget.message, { code: budget.code });
  return helpers.result(original, markdown, [...sections], Object.keys(metadataChanges).length ? metadataChanges : null);
}

function logicalTargets(session) {
  const { section, action, answers } = session;
  const metadata = Object.keys(answers).filter((key) => key.startsWith('metadata.'));
  if (action === 'replace-record') return [...metadata, `${section}:${session.recordId}`];
  if (action === 'replace-subsection') return [...metadata, ...Object.keys(answers).filter((key) => !key.startsWith('metadata.')).map((key) => `${section}:${key}`)];
  if (action === 'replace-line') return [...metadata, `${section}:line:${answers.matchLine}:${answers.occurrence || ''}`];
  if (action === 'set-status') {
    if (answers.featureStatuses) {
      const parsed = JSON.parse(answers.featureStatuses);
      const items = Array.isArray(parsed) ? parsed : parsed.items || parsed.features || [];
      return [...metadata, ...items.map((item) => `${section}:${item.featureId || item.id}`)];
    }
    return [...metadata, `${section}:${String(answers.featureId || '').trim().replace(/^(?:feature\/)+/, '')}`];
  }
  return metadata;
}

async function validateFullReplacement(session, before, after, context) {
  if (session.answers.baseRawHash !== session.baseRawHash) return invalid('全文输入基线与会话不同。', 'doc-update-raw-baseline-drift');
  if (session.repairMode === 'title-body-only') return validateTitleBodyInsertion(before, after);
  if (session.repairMode === 'title-index-hash') return inspectTitleIndexReplacement(context, session, before, after);
  if (session.repairMode === 'title-summary') return validateTitleSummaryReplacement(context, session, before, after);
  const oldDocument = await parseMarkdownDocument(before);
  const nextDocument = await parseMarkdownDocument(after);
  const oldMetadata = oldDocument.frontMatter?.data || {};
  const nextMetadata = nextDocument.frontMatter?.data || {};
  const metadataChanges = {};
  if (oldDocument.frontMatter?.error || nextDocument.frontMatter?.error || !oldMetadata.id || !nextMetadata.id) return invalid('全文 front matter 无效。');
  for (const key of new Set([...Object.keys(oldMetadata), ...Object.keys(nextMetadata)])) {
    if (isDeepStrictEqual(oldMetadata[key], nextMetadata[key])) continue;
    if (session.templateId !== 'PlanV1' || !['version', 'datetime'].includes(key)) return invalid(`全文不能改写 metadata.${key}。`);
    const message = validatePlanMetadataValue(`metadata.${key}`, nextMetadata[key]);
    if (message) return invalid(message);
    metadataChanges[key] = { before: oldMetadata[key], after: nextMetadata[key] };
  }
  const beforeTitle = parseHeadingBracketSuffix(oldDocument.title).bracket;
  const afterTitle = parseHeadingBracketSuffix(nextDocument.title).bracket;
  if (beforeTitle !== afterTitle) {
    if (session.templateId !== 'PlanV1') return invalid('当前模板不支持全文标题修改。');
    const message = validatePlanMetadataValue('metadata.title', afterTitle);
    if (message) return invalid(message);
    metadataChanges.title = { before: beforeTitle, after: afterTitle };
  }
  for (const section of ['featureList', 'acceptanceRecords', 'versionHistory']) {
    const oldSection = sectionText(before, section);
    const nextSection = sectionText(after, section);
    if (section === 'acceptanceRecords' && before !== after
      && [locateSectionBounds(before, section), locateSectionBounds(after, section)].some((item) => item.status === 'ambiguous')) {
      return invalid(`全文不能绕过 ${section} 结构化操作。`, 'doc-logical-structured-bypass');
    }
    if (oldSection === nextSection) continue;
    if (section === 'acceptanceRecords' && await isControlledH3NarrativeReplacement(before, after, oldDocument, nextDocument)) continue;
    return invalid(`全文不能绕过 ${section} 结构化操作。`, 'doc-logical-structured-bypass');
  }
  const changedSections = [...new Set([...(oldDocument.sections || []), ...(nextDocument.sections || [])]
    .map((section) => parseHeadingBracketSuffix(section.title).canonical))]
    .filter((id) => sectionText(before, id) !== sectionText(after, id));
  return { ok: true, changedSections, metadataChanges: Object.keys(metadataChanges).length ? metadataChanges : null };
}

function sectionText(markdown, section) {
  const result = locateSectionBounds(markdown, section);
  return result.status === 'found' ? markdown.slice(result.bounds?.start ?? result.start, result.bounds?.end ?? result.end) : '';
}
function invalid(message, code = 'doc-logical-document-invalid') { return { ok: false, code, message }; }
function escapeRegExp(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

module.exports = { renderLogicalUpdate, validateFullReplacement };
