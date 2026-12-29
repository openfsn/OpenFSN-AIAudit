// @aiep doc-command-safety-efficiency-remediation-plan#feature/session-protocol
const { hasVisibleMarkdownContent } = require('./DocumentGate/DocumentTemplateQuality.js');
const { validateDocFieldSize } = require('./LargeFieldPolicy.js');
const { listTopLevelSectionIds } = require('./DocSectionLocator.js');
const { BODY_SECTIONS, lineReplacementFields, validateLineInput } = require('./DocUpdateLineReplacement.js');
const { validatePlanMetadataValue, metadataFieldsForTemplate } = require('./DocUpdateMetadata.js');
const { parseFeatureStatusBatch } = require('./DocUpdateFeatureStatusBatch.js');
const { validateCapacityBodies, isCapacitySection } = require('./DocUpdateCapacityRepair.js');
const { normalizeCreateInput } = require('./DocLogicalInput.js');

const SUPPORTED_SECTIONS = {
  currentStatus: ['stage', 'currentGoal', 'progressSummary'],
  featureList: ['featureId', 'status', 'description', 'type', 'files', 'tests', 'owner', 'featureStatuses'],
  acceptanceRecords: ['record'],
  versionHistory: ['entry'],
  commands: ['body'],
  workflow: ['body'],
  collaborationProtocol: ['body'],
  documentIndex: ['body'],
  structuredRules: ['body'],
};
const RECORD_SECTIONS = new Set(['acceptanceRecords', 'versionHistory']);
const STRUCTURED_SECTIONS = new Set(['currentStatus', 'featureList']);
const BODY_UPDATE_ACTIONS = ['replace-section', 'prepend', 'append', 'replace-line'];
const UPDATE_ACTIONS = [...BODY_UPDATE_ACTIONS, 'set-status', 'replace-subsection', 'replace-record', 'move-record'];


function validateCreateAnswerMap(support, answerMap, phase, failure) {
  const checked = normalizeCreateInput(answerMap, support.fieldSchema);
  if (!checked.ok) return { errorPayload: failure(phase, checked.message, { code: checked.code }) };
  if (checked.answers.document !== undefined) return { answers: checked.answers };
  answerMap = checked.answers;
  const normalized = {};
  const availableFields = support.fieldSchema.fields || [];
  for (const [fieldId, rawValue] of Object.entries(answerMap || {})) {
    const field = availableFields.find((item) => item.id === fieldId);
    if (!field) {
      return {
        errorPayload: failure(phase, `未知字段：${fieldId}`, {
          availableFields: availableFields.map((item) => item.id),
        }),
      };
    }
    if (field.readOnly) return { errorPayload: failure(phase, `字段 ${fieldId} 为只读，不能直接填写。`) };
    if (typeof rawValue !== 'string') return { errorPayload: failure(phase, `字段 ${fieldId} 的值必须是字符串。`) };
    const value = rawValue.trim();
    const optionalContractField = support.fieldSchema.renderMode === 'generic-contract'
      && field.allowEmpty === true
      && Boolean(field.optionalSectionId)
      && (support.fieldSchema.optionalSectionIds || []).includes(field.optionalSectionId);
    if (!value) {
      if (!optionalContractField) return { errorPayload: failure(phase, `字段 ${fieldId} 的值不能为空。`) };
      normalized[fieldId] = '';
      continue;
    }
    if (fieldId === 'title') {
      const titleConstraint = validateCreateTitleField(field, rawValue);
      if (!titleConstraint.ok) {
        return {
          errorPayload: failure(phase, titleConstraint.message, {
            code: titleConstraint.code,
            field: fieldId,
            regexp: titleConstraint.regexp,
            maxLength: titleConstraint.maxLength,
          }),
        };
      }
    }
    const largeField = validateDocFieldSize(fieldId, value);
    if (!largeField.ok) {
      return {
        errorPayload: failure(phase, largeField.message, {
          code: largeField.code,
          length: largeField.length,
          maxCodepoints: largeField.maxCodepoints,
          hints: largeField.hints,
        }),
      };
    }
    normalized[fieldId] = value;
  }
  return { answers: normalized };
}

function validateCreateTitleField(field, rawValue) {
  const regexp = String(field.regexp || '');
  const maxLength = Number(field.maxLength || 0);
  const titleLength = Array.from(rawValue).length;
  if (maxLength > 0 && titleLength > maxLength) {
    return {
      ok: false,
      code: 'doc-create-title-length-exceeded',
      regexp,
      maxLength,
      message: `文档标题超过模板 documentTitle.maxLength ${maxLength} 个 Unicode 字符。`,
    };
  }
  if (!regexp) return { ok: true };
  try {
    const matcher = new RegExp(`^(?:${regexp})$`, String(field.regexpFlags || 'u'));
    if (matcher.test(rawValue)) return { ok: true };
  } catch (error) {
    return {
      ok: false,
      code: 'doc-create-title-regexp-invalid',
      regexp,
      maxLength,
      message: `模板 documentTitle.regexp 无法校验文档标题：${error.message || error}`,
    };
  }
  return {
    ok: false,
    code: 'doc-create-title-regexp',
    regexp,
    maxLength,
    message: '文档标题不符合模板 documentTitle.regexp；请按 fieldSchema 中的标题说明填写可见用途标题。',
  };
}

function missingCreateFields(support, answers) {
  if (typeof answers?.document === 'string') return [];
  return (support.fieldSchema.requiredFields || []).filter((fieldId) => !hasNonEmptyValue(answers?.[fieldId]));
}

function validateUpdateAnswerMap(context, session, answerMap, phase, options) {
  const normalized = {};
  const fields = fieldsForSection(session.section, session.action, session.dynamicSection, session.templateId, session.repairMode);
  const incoming = answerMap || {};
  if (Object.hasOwn({ ...session.answers, ...incoming }, 'sectionBodies')
    && Object.keys({ ...session.answers, ...incoming }).some((key) => key !== 'sectionBodies' && !key.startsWith('metadata.'))) {
    return { errorPayload: options.failure(phase, 'sectionBodies 不能与单节正文字段混用。', { code: 'doc-update-capacity-mixed-fields' }) };
  }
  if (session.section === 'featureList'
    && (Object.prototype.hasOwnProperty.call(incoming, 'featureStatuses')
      || Object.prototype.hasOwnProperty.call(session.answers || {}, 'featureStatuses'))
    && ['featureId', 'status', 'description', 'type', 'files', 'tests', 'owner']
      .some((field) => Object.prototype.hasOwnProperty.call(incoming, field)
        || Object.prototype.hasOwnProperty.call(session.answers || {}, field))) {
    return { errorPayload: options.failure(phase, 'featureStatuses 不能与旧的单项 feature 字段混用。', {
      code: 'doc-update-feature-status-batch-mixed-fields',
      failureKind: 'invalid-input',
    }) };
  }
  for (const [field, rawValue] of Object.entries(incoming)) {
    if (!fields.includes(field)) {
      return { errorPayload: options.failure(phase, `字段 ${field} 不属于 section ${session.section}。`, {
        code: 'doc-update-field-not-supported',
        failureKind: 'invalid-input',
        fields,
      }) };
    }
    if (typeof rawValue !== 'string') {
      return { errorPayload: options.failure(phase, `字段 ${field} 的值必须是字符串。`, {
        code: 'doc-update-field-type-invalid',
        failureKind: 'invalid-input',
      }) };
    }
    if (field === 'sectionBodies') {
      const checked = validateCapacityBodies(context, session, rawValue);
      if (!checked.ok) return { errorPayload: options.failure(phase, checked.message, { code: checked.code }) };
      normalized[field] = rawValue;
      continue;
    }
    if (field === 'featureStatuses') {
      const parsedBatch = parseFeatureStatusBatch(rawValue.trim());
      if (!parsedBatch.ok) return { errorPayload: options.failure(phase, parsedBatch.message, {
        code: parsedBatch.code,
        failureKind: 'invalid-input',
      }) };
      const largeField = validateDocFieldSize(field, rawValue.trim());
      if (!largeField.ok) return { errorPayload: options.failure(phase, largeField.message, {
        code: largeField.code, failureKind: 'content-limit', length: largeField.length,
        maxCodepoints: largeField.maxCodepoints, hints: largeField.hints,
      }) };
      normalized[field] = rawValue.trim();
      continue;
    }
    if (field.startsWith('metadata.')) {
      const value = rawValue.trim();
      const invalid = validatePlanMetadataValue(field, ['metadata.title', 'metadata.status'].includes(field) ? rawValue : value, session.templateId);
      if (invalid) return { errorPayload: options.failure(phase, invalid, { code: 'doc-update-metadata-value-invalid', field }) };
      if (field === 'metadata.title') {
        const slot = context.config?._templateBindings?.byId?.[session.templateId]?.contract?.sections?.documentTitle;
        const checked = slot && validateCreateTitleField(slot, rawValue);
        if (!checked?.ok) return { errorPayload: options.failure(phase, checked?.message || '缺少标题模板契约，拒绝更新。', {
          code: checked?.code?.replace('doc-create-', 'doc-update-') || 'doc-update-title-contract-missing', field,
        }) };
      }
      normalized[field] = value;
      continue;
    }
    const lineAction = session.action === 'replace-line';
    const value = lineAction ? rawValue : rawValue.trim();
    if (lineAction) {
      const lineInput = validateLineInput(value, field);
      if (!lineInput.ok) {
        return { errorPayload: options.failure(phase, lineInput.message, {
          code: lineInput.code,
          failureKind: 'invalid-input',
          field,
          ...(lineInput.codepoints !== undefined ? { length: lineInput.codepoints } : {}),
          ...(lineInput.maxCodepoints !== undefined ? { maxCodepoints: lineInput.maxCodepoints } : {}),
        }) };
      }
      normalized[field] = value;
      continue;
    }
    if (!value || (session.section === 'featureList' && field === 'owner' && !hasVisibleMarkdownContent(value))) {
      return { errorPayload: options.failure(phase, `字段 ${field} 的值不能为空。`, {
        code: 'doc-update-field-empty',
        failureKind: 'invalid-input',
      }) };
    }
    if (session.section === 'featureList' && field === 'owner' && /[;\r\n]/.test(value)) {
      return { errorPayload: options.failure(phase, 'featureList 的 owner 必须是单行值，不能包含分号或换行。', {
        code: 'doc-update-feature-owner-invalid',
        failureKind: 'invalid-input',
      }) };
    }
    const replacementValue = options.validateReplacementValue(session, field, value, phase);
    if (replacementValue.errorPayload) return { errorPayload: replacementValue.errorPayload };
    const largeField = validateDocFieldSize(field, value);
    if (!largeField.ok) {
      return {
        errorPayload: options.failure(phase, largeField.message, {
          code: largeField.code,
          failureKind: 'content-limit',
          length: largeField.length,
          maxCodepoints: largeField.maxCodepoints,
          hints: largeField.hints,
        }),
      };
    }
    const slotField = validateDocFieldSlotSize(context, session, field, value);
    if (!slotField.ok) {
      return {
        errorPayload: options.failure(phase, slotField.message, {
          code: slotField.code,
          failureKind: 'content-limit',
          section: session.section,
          field,
          length: slotField.length,
          maxCodepoints: slotField.maxCodepoints,
          hints: slotField.hints,
        }),
      };
    }
    normalized[field] = value;
  }
  return { answers: normalized };
}

function updateSessionAnswerState(session, computeInputHash) {
  session.inputHash = computeInputHash(session.action === 'replace-record'
    ? { recordId: session.recordId, answers: session.answers }
    : session.answers);
  session.previewHash = '';
  session.previewRawHash = '';
  session.acceptanceMigration = null;
  session.status = 'drafting';
  session.phase = 'answer';
}

function fieldsForSection(section, action = '', dynamicSection = false, templateId = '', repairMode = '') {
  let fields;
  if (action === 'move-record' && section === 'acceptanceRecords') {
    fields = ['moves'];
  } else if (action === 'replace-line') {
    fields = lineReplacementFields(section, dynamicSection, Object.keys(SUPPORTED_SECTIONS));
  } else {
    fields = SUPPORTED_SECTIONS[section] || ['body'];
  }
  if (repairMode === 'trusted-capacity' && action === 'replace-section' && isCapacitySection(section)) fields = [...fields, 'sectionBodies'];
  return [...fields, ...metadataFieldsForTemplate(templateId)];
}

function defaultActionFor(section, slot = null) {
  if (section === 'featureList') return 'set-status';
  if (section === 'currentStatus') return 'replace-subsection';
  if (BODY_SECTIONS.has(section)) return 'replace-section';
  if (Array.isArray(slot?.subsections) && slot.subsections.length === 0) return 'prepend';
  if (!SUPPORTED_SECTIONS[section]) return 'replace-section';
  return 'prepend';
}

function supportedActionsForSection(section, dynamicSection) {
  if (BODY_SECTIONS.has(section) || dynamicSection) return [...BODY_UPDATE_ACTIONS];
  if (section === 'acceptanceRecords') return ['prepend', 'append', 'replace-record', 'move-record'];
  if (RECORD_SECTIONS.has(section)) return ['prepend', 'append'];
  if (section === 'featureList') return ['set-status'];
  if (section === 'currentStatus') return ['replace-subsection'];
  if (STRUCTURED_SECTIONS.has(section)) return [];
  return [];
}

function resolveUpdateAction(section, slot, dynamicSection, requestedAction, failure) {
  const requested = String(requestedAction || '').trim();
  const supportedActions = supportedActionsForSection(section, dynamicSection);
  if (!requested) return { value: defaultActionFor(section, slot), supportedActions };
  if (!UPDATE_ACTIONS.includes(requested)) {
    return { errorPayload: failure('start', `不支持的 update action：${requested}；可用 action：${UPDATE_ACTIONS.join('、')}`, {
      code: 'doc-update-action-unknown', failureKind: 'invalid-input', section, requestedAction: requested, supportedActions,
      nextSteps: [`改用 section ${section} 支持的 action：${supportedActions.join('、') || '无'}。`],
    }) };
  }
  if (!supportedActions.includes(requested)) {
    const supportedText = supportedActions.length > 0 ? supportedActions.join('、') : '无';
    return { errorPayload: failure('start', `section ${section} 不支持 action ${requested}；支持的 action：${supportedText}`, {
      code: 'doc-update-action-not-supported', failureKind: 'invalid-input', section, requestedAction: requested, supportedActions,
      nextSteps: [`改用 section ${section} 支持的 action：${supportedText}，重新启动同一 section 的会话。`],
    }) };
  }
  return { value: requested, supportedActions };
}

function normalizeRecordAction(action, failure) {
  if (!action || action === 'prepend') return { ok: true, value: 'prepend' };
  if (action === 'append' || action === 'replace-record') return { ok: true, value: action };
  return { ok: false, errorPayload: failure('preview', `记录类 section 不支持 action ${action}。`) };
}

function findTemplateSlot(context, templateId, sectionId) {
  const contract = context.config?._templateBindings?.byId?.[templateId]?.contract;
  const slots = [
    ...(Array.isArray(contract?.sections?.required) ? contract.sections.required : []),
    ...(Array.isArray(contract?.sections?.allowedExtra) ? contract.sections.allowedExtra : []),
  ];
  return slots.find((slot) => slot && String(slot.id || '').trim() === sectionId) || null;
}

function validateDocFieldSlotSize(context, session, field, value) {
  const slot = findTemplateSlot(context, session.templateId, session.section);
  const maxCodepoints = resolveSlotFieldLimit(slot, field);
  if (!Number.isFinite(maxCodepoints) || maxCodepoints <= 0) return { ok: true };
  const length = Array.from(String(value || '')).length;
  if (length <= maxCodepoints) return { ok: true };
  return {
    ok: false,
    code: 'doc-field-slot-length-exceeded',
    length,
    maxCodepoints,
    message: `字段 ${field} 长度 ${length} 超过 ${session.section} 槽位上限 ${maxCodepoints}。`,
    hints: [
      session.section === 'versionHistory'
        ? 'versionHistory 可删除旧记录，只保留最近或关键版本。'
        : '已有文档优先用 aiaudit doc split-section 插入下级标题。',
      '仍超限时拆成子文档或证据文件，父文档只留摘要和链接。',
      '不要删除验收事实、范围、风险或阻塞信息。',
    ],
  };
}

function resolveSlotFieldLimit(slot, field) {
  if (!slot) return null;
  if (field === 'body') return Number(slot.maxLength);
  const sub = Array.isArray(slot.subsections)
    ? slot.subsections.find((item) => item && String(item.id || '').trim() === field)
    : null;
  if (sub) return Number(sub.maxLength);
  return null;
}

function listWritableSections(context, templateId, markdown) {
  const contract = context.config?._templateBindings?.byId?.[templateId]?.contract;
  const declared = [
    ...(Array.isArray(contract?.sections?.required) ? contract.sections.required : []),
    ...(Array.isArray(contract?.sections?.allowedExtra) ? contract.sections.allowedExtra : []),
  ].map((slot) => String(slot?.id || '').trim()).filter(Boolean);
  const existing = listTopLevelSectionIds(markdown);
  return [...new Set([...Object.keys(SUPPORTED_SECTIONS), ...declared.filter((id) => existing.includes(id)), ...existing])];
}

function hasNonEmptyValue(value) {
  return typeof value === 'string' && value.trim() !== '';
}

module.exports = {
  SUPPORTED_SECTIONS,
  fieldsForSection,
  normalizeRecordAction,
  resolveUpdateAction,
  findTemplateSlot,
  listWritableSections,
  missingCreateFields,
  updateSessionAnswerState,
  validateCreateAnswerMap,
  validateUpdateAnswerMap,
};
