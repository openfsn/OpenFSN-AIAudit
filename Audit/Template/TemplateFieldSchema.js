// @aiep context-budget-observability-extension-plan#feature/template-field-schema
// @aiep context-budget-observability-extension-plan#feature/doc-create-form-session
// @aiep context-budget-observability-extension-plan#feature/doc-command-json-mode
// @aiep context-budget-observability-extension-plan#feature/custom-template-form-support
const { SYSTEM_TEMPLATE_IDS } = require('./SystemTemplatesCommon.js');

function resolveCreateTemplateSupport(context, templateId) {
  const normalizedId = String(templateId || '').trim();
  if (!normalizedId) {
    return {
      ok: false,
      code: 'missing-template',
      templateId: '',
      templateSource: 'unknown',
      message: 'doc create 需要 --template <id>。',
      hints: ['示例：aiaudit doc create --template PlanV1 --out <path> --json'],
    };
  }

  const bindings = context?.config?._templateBindings?.byId || {};
  const entry = bindings[normalizedId];
  if (!entry) {
    return {
      ok: false,
      code: 'unknown-template',
      templateId: normalizedId,
      templateSource: 'unknown',
      message: `模板 ${normalizedId} 未注册或当前宿主不可解析，自动创建已拒绝。`,
      hints: [
        '系统自动创建当前只支持 PlanV1。',
        '用户模板请先登记到 .openfsn/aiaudit/Templates/*.tpl.json 并同步 TemplateAllowlist.json。',
        '若暂不做字段 schema，请改走人工创建路径。',
      ],
    };
  }

  const templateSource = SYSTEM_TEMPLATE_IDS.has(normalizedId) ? 'system' : 'host';
  if (normalizedId !== 'PlanV1') {
    const expectedType = String(
      entry.contract?.documentType || context?.config?.documentTemplates?.[normalizedId]?.type || '',
    ).trim();
    if (!expectedType) {
      return {
        ok: false,
        code: 'missing-template-type',
        templateId: normalizedId,
        templateSource,
        templateHash: entry.templateHash,
        message: `模板 ${normalizedId} 未声明固定 type，自动创建已拒绝。`,
        hints: [`请在 documentTemplates.${normalizedId}.type 中声明唯一文档类型。`],
      };
    }
    const genericSchema = buildContractFieldSchema(normalizedId, entry.contract, expectedType);
    if (genericSchema.ok) {
      return {
        ok: true,
        code: 'ok',
        templateId: normalizedId,
        templateSource,
        templateHash: entry.templateHash,
        templateVersion: entry.contract?.version || '',
        fieldSchema: genericSchema.fieldSchema,
      };
    }
    return {
      ok: false,
      code: templateSource === 'host' ? 'unsupported-host-template-schema' : 'unsupported-template-schema',
      templateId: normalizedId,
      templateSource,
      templateHash: entry.templateHash,
      message: `模板 ${normalizedId} 已识别，但缺少可解析的 sections 契约，自动创建已拒绝。`,
      hints: templateSource === 'host'
        ? [
          '请先为该用户模板补 sections.documentTitle 和 sections.required 契约后再开放自动创建。',
          '当前可继续保留模板注册，但创建请改走人工路径。',
        ]
        : ['请改用 PlanV1，或补齐对应模板的 sections 契约。'],
    };
  }

  const fieldSchema = buildPlanV1FieldSchema(entry.contract);
  return {
    ok: true,
    code: 'ok',
    templateId: normalizedId,
    templateSource,
    templateHash: entry.templateHash,
    templateVersion: entry.contract?.version || '',
    fieldSchema,
  };
}

function buildContractFieldSchema(templateId, contract, expectedType = '') {
  const titleSlot = contract?.sections?.documentTitle || {};
  const requiredSlots = Array.isArray(contract?.sections?.required) ? contract.sections.required : [];
  if (!titleSlot.id || requiredSlots.length === 0) return { ok: false };
  const fields = [
    constField('metadata.protocol', 'protocol', 'aiep@1.0'),
    constField('metadata.template', 'template', templateId),
    constField('metadata.datetime', 'datetime', 'session-created-at'),
    textField('metadata.id', '文档 id', true, 'frontMatter', '受管文档唯一 id。'),
    constField('metadata.type', 'type', expectedType),
    textField('metadata.status', '状态', true, 'frontMatter', 'front matter status。'),
    textField('metadata.module', '模块', true, 'frontMatter', 'front matter module。'),
    textField('metadata.version', '版本', true, 'frontMatter', 'front matter version。'),
    textField('title', titleSlot.title || '文档标题', true, 'title', titleSlot.guidance || '', {
      regexp: String(titleSlot.regexp || ''),
      regexpFlags: 'u',
      maxLength: Number(titleSlot.maxLength || 0),
    }),
    textField('titleBody', '文档摘要', true, 'title', titleSlot.guidance || '', { maxLength: Number(titleSlot.maxLength || 0) }),
  ];
  const requiredSectionIds = [];
  const requiredSubsections = {};
  for (const slot of requiredSlots) {
    if (!slot?.id) continue;
    requiredSectionIds.push(slot.id);
    if (slot.id === 'tableOfContents') continue;
    const subsections = Array.isArray(slot.subsections) ? slot.subsections.filter((item) => item?.id) : [];
    if (subsections.length > 0) {
      requiredSubsections[slot.id] = subsections.map((item) => item.id);
      for (const subsection of subsections) {
        fields.push(textField(`${slot.id}.${subsection.id}`, subsection.title || subsection.id, true, slot.id, subsection.guidance || slot.guidance || ''));
      }
      continue;
    }
    fields.push(textField(slot.id, slot.title || slot.id, true, slot.id, slot.guidance || ''));
  }
  const sectionTitles = { title: titleSlot.title || '文档标题' };
  const sectionGuidance = { title: titleSlot.guidance || '' };
  for (const slot of requiredSlots) {
    if (!slot?.id) continue;
    sectionTitles[slot.id] = slot.title || slot.id;
    sectionGuidance[slot.id] = slot.guidance || '';
    const subsections = Array.isArray(slot.subsections) ? slot.subsections : [];
    for (const subsection of subsections) {
      if (subsection?.id) sectionTitles[`${slot.id}.${subsection.id}`] = subsection.title || subsection.id;
      if (subsection?.id) sectionGuidance[`${slot.id}.${subsection.id}`] = subsection.guidance || slot.guidance || '';
    }
  }
  const optionalSectionIds = [];
  const optionalSubsections = {};
  const allowedExtraSlots = Array.isArray(contract?.sections?.allowedExtra) ? contract.sections.allowedExtra : [];
  for (const slot of allowedExtraSlots) {
    if (!slot?.id) continue;
    optionalSectionIds.push(slot.id);
    sectionTitles[slot.id] = slot.title || slot.id;
    sectionGuidance[slot.id] = slot.guidance || '';
    const subsections = Array.isArray(slot.subsections) ? slot.subsections.filter((item) => item?.id) : [];
    if (subsections.length > 0) {
      optionalSubsections[slot.id] = subsections.map((item) => item.id);
      for (const subsection of subsections) {
        sectionTitles[`${slot.id}.${subsection.id}`] = subsection.title || subsection.id;
        sectionGuidance[`${slot.id}.${subsection.id}`] = subsection.guidance || slot.guidance || '';
        fields.push(textField(
          `${slot.id}.${subsection.id}`,
          subsection.title || subsection.id,
          false,
          slot.id,
          subsection.guidance || slot.guidance || '',
          { allowEmpty: true, optionalSectionId: slot.id, maxLength: Number(subsection.maxLength || slot.maxLength || 0) },
        ));
      }
      continue;
    }
    fields.push(textField(
      slot.id,
      slot.title || slot.id,
      false,
      slot.id,
      slot.guidance || '',
      { allowEmpty: true, optionalSectionId: slot.id, maxLength: Number(slot.maxLength || 0) },
    ));
  }
  return {
    ok: true,
    fieldSchema: {
      templateId,
      renderMode: 'generic-contract',
      fields,
      requiredFields: fields.filter((field) => field.required).map((field) => field.id),
      requiredSectionIds,
      requiredSubsections,
      optionalSectionIds,
      optionalSubsections,
      sectionTitles,
      sectionGuidance,
    },
  };
}

function constField(id, label, defaultValue) {
  return {
    id,
    label,
    type: 'const',
    required: false,
    readOnly: true,
    defaultValue,
  };
}

function textField(id, label, required, sectionId, guidance, constraints = {}) {
  return {
    id,
    label,
    type: 'markdown',
    required,
    guidance,
    sectionId,
    ...constraints,
  };
}

function buildPlanV1FieldSchema(contract) {
  const titleSlot = contract?.sections?.documentTitle || {};
  const requiredSlots = Array.isArray(contract?.sections?.required) ? contract.sections.required : [];
  const allowedExtraSlots = Array.isArray(contract?.sections?.allowedExtra) ? contract.sections.allowedExtra : [];
  const requiredById = Object.fromEntries(requiredSlots.filter(Boolean).map((slot) => [slot.id, slot]));
  const extraById = Object.fromEntries(allowedExtraSlots.filter(Boolean).map((slot) => [slot.id, slot]));
  const overviewSlot = requiredById.overview || {};
  const currentStatusSlot = requiredById.currentStatus || {};

  const fields = [
    {
      id: 'metadata.protocol',
      label: 'protocol',
      type: 'const',
      required: false,
      readOnly: true,
      defaultValue: 'aiep@1.0',
      guidance: '固定为受管文档协议版本。',
    },
    {
      id: 'metadata.template',
      label: 'template',
      type: 'const',
      required: false,
      readOnly: true,
      defaultValue: 'PlanV1',
      guidance: '固定为 PlanV1。',
    },
    {
      id: 'metadata.type',
      label: 'type',
      type: 'const',
      required: false,
      readOnly: true,
      defaultValue: 'doc.plan',
      guidance: '固定为 plan 文档类型。',
    },
    {
      id: 'metadata.datetime',
      label: 'datetime',
      type: 'const',
      required: false,
      readOnly: true,
      defaultValue: 'session-created-at',
      guidance: '默认使用 session 创建时间。',
    },
    {
      id: 'metadata.id',
      label: '文档 id',
      type: 'text',
      required: true,
      guidance: '受管文档唯一 id。',
      sectionId: 'frontMatter',
    },
    {
      id: 'metadata.status',
      label: '状态',
      type: 'enum',
      required: true,
      enum: ['active', 'draft', 'superseded', 'archived'],
      guidance: 'PlanV1 常用状态枚举。',
      sectionId: 'frontMatter',
    },
    {
      id: 'metadata.module',
      label: '模块',
      type: 'text',
      required: true,
      guidance: 'front matter module。',
      sectionId: 'frontMatter',
    },
    {
      id: 'metadata.version',
      label: '版本',
      type: 'text',
      required: true,
      guidance: 'front matter version。',
      sectionId: 'frontMatter',
    },
    {
      id: 'title',
      label: titleSlot.title || '方案标题',
      type: 'text',
      required: true,
      guidance: titleSlot.guidance || '',
      sectionId: 'title',
      regexp: String(titleSlot.regexp || ''),
      regexpFlags: 'u',
      maxLength: Number(titleSlot.maxLength || 0),
    },
    textField('titleBody', '文档摘要', true, 'title', titleSlot.guidance || '', { maxLength: Number(titleSlot.maxLength || 0) }),
    {
      id: 'parent',
      label: requiredById.parent?.title || '父级文档',
      type: 'markdown-link',
      required: true,
      guidance: requiredById.parent?.guidance || '',
      sectionId: 'parent',
    },
    {
      id: 'overview.purpose',
      label: findSubsectionTitle(overviewSlot, 'purpose', '目的'),
      type: 'markdown',
      required: true,
      guidance: findSubsectionGuidance(overviewSlot, 'purpose'),
      sectionId: 'overview',
    },
    {
      id: 'overview.background',
      label: findSubsectionTitle(overviewSlot, 'background', '背景'),
      type: 'markdown',
      required: true,
      guidance: findSubsectionGuidance(overviewSlot, 'background'),
      sectionId: 'overview',
    },
    {
      id: 'overview.targetAudience',
      label: findSubsectionTitle(overviewSlot, 'targetAudience', '目标读者'),
      type: 'markdown',
      required: true,
      guidance: findSubsectionGuidance(overviewSlot, 'targetAudience'),
      sectionId: 'overview',
    },
    {
      id: 'overview.scopeBoundary',
      label: findSubsectionTitle(overviewSlot, 'scopeBoundary', '范围与边界'),
      type: 'markdown',
      required: true,
      guidance: findSubsectionGuidance(overviewSlot, 'scopeBoundary'),
      sectionId: 'overview',
    },
    {
      id: 'scope',
      label: requiredById.scope?.title || '范围',
      type: 'markdown-table',
      required: false,
      defaultValue: 'auto',
      guidance: requiredById.scope?.guidance || '',
      sectionId: 'scope',
    },
    {
      id: 'implementationPlan',
      label: requiredById.implementationPlan?.title || '实施方案',
      type: 'checkbox-list',
      required: false,
      defaultValue: 'auto',
      guidance: requiredById.implementationPlan?.guidance || '',
      sectionId: 'implementationPlan',
    },
    {
      id: 'timeline',
      label: requiredById.timeline?.title || '里程碑',
      type: 'markdown-table',
      required: false,
      defaultValue: 'auto',
      guidance: requiredById.timeline?.guidance || '',
      sectionId: 'timeline',
    },
    {
      id: 'risks',
      label: requiredById.risks?.title || '风险',
      type: 'markdown',
      required: false,
      defaultValue: 'auto',
      guidance: requiredById.risks?.guidance || '',
      sectionId: 'risks',
    },
    {
      id: 'currentStatus.stage',
      label: findSubsectionTitle(currentStatusSlot, 'stage', '阶段'),
      type: 'markdown',
      required: false,
      defaultValue: 'draft',
      guidance: findSubsectionGuidance(currentStatusSlot, 'stage'),
      sectionId: 'currentStatus',
    },
    {
      id: 'currentStatus.currentGoal',
      label: findSubsectionTitle(currentStatusSlot, 'currentGoal', '当前目标'),
      type: 'markdown',
      required: false,
      defaultValue: 'auto',
      guidance: findSubsectionGuidance(currentStatusSlot, 'currentGoal'),
      sectionId: 'currentStatus',
    },
    {
      id: 'currentStatus.progressSummary',
      label: findSubsectionTitle(currentStatusSlot, 'progressSummary', '进度摘要'),
      type: 'markdown',
      required: false,
      defaultValue: 'auto',
      guidance: findSubsectionGuidance(currentStatusSlot, 'progressSummary'),
      sectionId: 'currentStatus',
    },
    {
      id: 'versionHistory',
      label: requiredById.versionHistory?.title || '版本记录',
      type: 'markdown-list',
      required: false,
      defaultValue: 'auto',
      guidance: requiredById.versionHistory?.guidance || '',
      sectionId: 'versionHistory',
    },
    {
      id: 'structuredRules',
      label: extraById.structuredRules?.title || '约束规则',
      type: 'markdown-list',
      required: false,
      guidance: extraById.structuredRules?.guidance || '',
      sectionId: 'structuredRules',
    },
    {
      id: 'featureList',
      label: extraById.featureList?.title || '功能清单',
      type: 'markdown-list',
      required: false,
      guidance: requiredById.featureList?.guidance || extraById.featureList?.guidance || '',
      inputHint: requiredById.featureList?.inputHint || extraById.featureList?.inputHint || '',
      sectionId: 'featureList',
    },
    {
      id: 'acceptanceRecords',
      label: extraById.acceptanceRecords?.title || '验收记录',
      type: 'markdown-list',
      required: false,
      guidance: extraById.acceptanceRecords?.guidance || '',
      sectionId: 'acceptanceRecords',
    },
  ];

  return {
    templateId: 'PlanV1',
    fields,
    requiredFields: fields.filter((field) => field.required).map((field) => field.id),
    sectionTitles: {
      title: titleSlot.title || '方案标题',
      tableOfContents: requiredById.tableOfContents?.title || '目录',
      parent: requiredById.parent?.title || '父级文档',
      overview: overviewSlot.title || '概述',
      purpose: findSubsectionTitle(overviewSlot, 'purpose', '目的'),
      background: findSubsectionTitle(overviewSlot, 'background', '背景'),
      targetAudience: findSubsectionTitle(overviewSlot, 'targetAudience', '目标读者'),
      scopeBoundary: findSubsectionTitle(overviewSlot, 'scopeBoundary', '范围与边界'),
      scope: requiredById.scope?.title || '范围',
      implementationPlan: requiredById.implementationPlan?.title || '实施方案',
      timeline: requiredById.timeline?.title || '里程碑',
      risks: requiredById.risks?.title || '风险',
      structuredRules: extraById.structuredRules?.title || '约束规则',
      featureList: extraById.featureList?.title || '功能清单',
      acceptanceRecords: extraById.acceptanceRecords?.title || '验收记录',
      currentStatus: currentStatusSlot.title || '当前状态',
      stage: findSubsectionTitle(currentStatusSlot, 'stage', '阶段'),
      currentGoal: findSubsectionTitle(currentStatusSlot, 'currentGoal', '当前目标'),
      progressSummary: findSubsectionTitle(currentStatusSlot, 'progressSummary', '进度摘要'),
      versionHistory: requiredById.versionHistory?.title || '版本记录',
    },
  };
}

function findSubsectionTitle(slot, subsectionId, fallback) {
  const subsection = findSubsection(slot, subsectionId);
  return subsection?.title || fallback;
}

function findSubsectionGuidance(slot, subsectionId) {
  const subsection = findSubsection(slot, subsectionId);
  return subsection?.guidance || '';
}

function findSubsection(slot, subsectionId) {
  const subsections = Array.isArray(slot?.subsections) ? slot.subsections : [];
  return subsections.find((item) => item && item.id === subsectionId) || null;
}

module.exports = {
  resolveCreateTemplateSupport,
  buildPlanV1FieldSchema,
  buildContractFieldSchema,
};
