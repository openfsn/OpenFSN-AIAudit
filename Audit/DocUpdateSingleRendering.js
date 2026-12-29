// @aiep single-document-logical-transaction-plan#feature/input
const { fieldsForSection, normalizeRecordAction } = require('./DocAnswerValidation.js');
const { parseMarkdownDocument, parseHeadingBracketSuffix } = require('./DocumentGate/MarkdownDocumentParser.js');
const { getDocumentGateConfig } = require('./DocumentGate/DocumentGateConfig.js');
const { applyPlanMetadataUpdates, metadataChangedSections, metadataFieldsForTemplate } = require('./DocUpdateMetadata.js');
const { bootstrapOptionalSection, prependToSection, appendToSection, findInsertOffsetAfterGuidance } = require('./DocUpdateOptionalSection.js');
const { renderFeatureStatusBatchUpdate } = require('./DocUpdateFeatureStatusBatch.js');
const { BODY_SECTIONS, replaceLineUpdate } = require('./DocUpdateLineReplacement.js');
const { renderCapacityBodies, createBodyRenderer } = require('./DocUpdateCapacityRepair.js');
const renderBodySectionUpdate = createBodyRenderer({ prependToSection, appendToSection, findInsertOffsetAfterGuidance });
async function renderSingleUpdate(context, session, original, helpers) {
  const { acceptanceRecords, failure, requireAnswer, upsertFeature, replaceSubsectionBody, changedBodySections, sha256CanonicalText, buildPreview } = helpers;
  const source = session.acceptanceSectionBootstrap
    ? acceptanceRecords.bootstrapSection(original, session.acceptanceSectionBootstrap)
    : session.optionalSectionBootstrap ? bootstrapOptionalSection(context, session, original) : original;
  if (!source) return failure('preview', '无法按可信模板创建目标 section。');
  let next;
  let recordReplacement = null;
  let recordMoves = null;
  let featureStatusBatch = null;
  if (session.answers.sectionBodies !== undefined) {
    const batch = renderCapacityBodies(context, session, original, renderBodySectionUpdate);
    if (!batch.ok) return failure('preview', batch.message, { code: batch.code });
    next = batch.markdown;
  } else if (session.action === 'replace-line') {
    const replacement = replaceLineUpdate(original, session,
      fieldsForSection(session.section, session.action, session.dynamicSection, session.templateId));
    if (!replacement.ok) return failure('preview', replacement.message, replacement);
    next = replacement.markdown;
  } else if (session.section === 'acceptanceRecords') {
    if (session.action === 'move-record') {
      const moves = requireAnswer(session, 'moves');
      if (moves.errorPayload) return moves.errorPayload;
      const gateConfig = getDocumentGateConfig(context.config || {});
      const parseOptions = {
        rulePattern: gateConfig.rulePattern,
        featureItemPattern: gateConfig.implementationTracking?.featureItemPattern,
        acceptanceItemPattern: gateConfig.implementationTracking?.acceptanceItemPattern,
      };
      const parser = context.auditSession && typeof context.auditSession.parseMarkdownDocument === 'function'
        ? context.auditSession.parseMarkdownDocument.bind(context.auditSession)
        : null;
      const parsed = parser
        ? await parser(`content:${session.file}`, original, parseOptions, parseMarkdownDocument)
        : await parseMarkdownDocument(original, parseOptions);
      const targetSections = parsed.sections.filter((item) => parseHeadingBracketSuffix(item.title).canonical === session.section);
      if (targetSections.length !== 1 || !Array.isArray(parsed.acceptanceItems)) {
        return failure('preview', '正式 Markdown 解析结果无法唯一定位 acceptanceRecords，拒绝移动。', { code: 'doc-update-record-moves-parser-unavailable' });
      }
      const sectionTitle = targetSections[0].title;
      const acceptanceItems = parsed.acceptanceItems.filter((item) => item.sectionTitle === sectionTitle);
      const moved = acceptanceRecords.moveRecords(original, moves.value, acceptanceItems);
      if (moved.errorPayload) return moved.errorPayload;
      next = moved.markdown;
      recordMoves = moved.moves;
    } else {
      const action = normalizeRecordAction(session.action, failure);
      if (!action.ok) return action.errorPayload;
      const record = requireAnswer(session, 'record');
      if (record.errorPayload) return record.errorPayload;
      if (action.value === 'replace-record') {
        const replacement = acceptanceRecords.replaceRecord(original, session, record.value);
        if (replacement.errorPayload) return replacement.errorPayload;
        next = replacement.markdown;
        recordReplacement = replacement.metadata;
      } else {
        next = action.value === 'append'
          ? appendToSection(source, 'acceptanceRecords', record.value)
          : prependToSection(source, 'acceptanceRecords', record.value);
      }
    }
  } else if (session.section === 'versionHistory') {
    const action = normalizeRecordAction(session.action, failure);
    if (!action.ok) return action.errorPayload;
    const entry = requireAnswer(session, 'entry');
    if (entry.errorPayload) return entry.errorPayload;
    next = action.value === 'append'
      ? appendToSection(original, 'versionHistory', entry.value)
      : prependToSection(original, 'versionHistory', entry.value);
  } else if (session.section === 'currentStatus') {
    next = original;
    for (const field of ['stage', 'currentGoal', 'progressSummary']) {
      if (session.answers[field]) next = replaceSubsectionBody(next, 'currentStatus', field, session.answers[field]);
    }
  } else if (session.section === 'featureList') {
    if (session.answers.featureStatuses) {
      const renderedBatch = await renderFeatureStatusBatchUpdate({ context, session, markdown: original });
      if (!renderedBatch.ok) return failure('preview', renderedBatch.message, { code: renderedBatch.code, failureKind: 'invalid-input' });
      next = renderedBatch.markdown;
      featureStatusBatch = renderedBatch.batch;
    } else {
      const featureId = requireAnswer(session, 'featureId');
      if (featureId.errorPayload) return featureId.errorPayload;
      next = upsertFeature(original, session);
    }
  } else if (BODY_SECTIONS.has(session.section) || session.dynamicSection) {
    const body = requireAnswer(session, 'body');
    if (body.errorPayload) return body.errorPayload;
    next = renderBodySectionUpdate(source, session.section, body.value, session.action);
  }
  if (!next) return failure('preview', '未生成任何变更，请检查字段。');
  const metadata = metadataFieldsForTemplate(session.templateId).length > 0
    ? applyPlanMetadataUpdates(next, session.answers, session.templateId)
    : { ok: true, markdown: next, changes: null };
  if (!metadata.ok) return failure('preview', metadata.message, { code: metadata.code, failureKind: 'invalid-input' });
  next = metadata.markdown;

  return {
    ok: true,
    markdown: next,
    original,
    previewHash: sha256CanonicalText(next),
    changedRangeHint: `${changedBodySections(session).join(',')}:${session.action || 'update'}${metadataChangedSections(metadata.changes).map((id) => `,${id}`).join('')}`,
    preview: buildPreview(original, next),
    recordReplacement,
    recordMoves,
    featureStatusBatch,
    metadataChanges: metadata.changes,
  };
}

module.exports = { renderSingleUpdate };
