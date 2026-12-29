// @aiep managed-state-recovery-and-optional-create-plan#feature/report-v1-optional-appendix
const { parseMarkdownDocument } = require('./DocumentGate/MarkdownDocumentParser.js');
const { getDocumentGateConfig } = require('./DocumentGate/DocumentGateConfig.js');
const { PLAN_GUIDANCE } = require('./DocPlanGuidance.js');

async function renderDocCreateContent(context, session, fieldSchema) {
  const markdown = typeof session.answers?.document === 'string'
    ? session.answers.document : buildDocCreateMarkdown(session, fieldSchema);
  const validation = await validateGeneratedMarkdown(context, fieldSchema, markdown);
  return {
    markdown,
    validation,
    diagnostics: buildPreviewDiagnostics(markdown),
    changedSections: summarizeMarkdownSections(markdown),
  };
}
function buildPreviewDiagnostics(markdown) {
  const diagnostics = [];
  if (String(markdown || '').includes('\\n')) {
    diagnostics.push({
      level: 'warning',
      id: 'literal-newline-sequence',
      message: 'preview 内容包含字面 \\\\n，请确认不是误把换行转义写入正文。',
    });
  }
  return diagnostics;
}

function summarizeMarkdownSections(markdown) {
  return String(markdown || '')
    .split(/\n/)
    .filter((line) => /^##\s+/.test(line))
    .map((line) => normalizeHeadingId(line.replace(/^##\s+/, '')))
    .filter(Boolean);
}

async function validateGeneratedMarkdown(context, fieldSchema, markdown) {
  const gateConfig = getDocumentGateConfig(context.config || {});
  const parsed = await parseMarkdownDocument(markdown, {
    rulePattern: gateConfig.rulePattern,
    featureItemPattern: gateConfig.implementationTracking?.featureItemPattern,
    acceptanceItemPattern: gateConfig.implementationTracking?.acceptanceItemPattern,
  });
  const missingSections = [];
  if (String(parsed.frontMatter?.data?.template || '') !== fieldSchema.templateId) {
    missingSections.push('frontMatter.template');
  }
  if (!String(parsed.frontMatter?.data?.id || '').trim()) missingSections.push('frontMatter.id');
  if (!String(parsed.frontMatter?.data?.status || '').trim()) missingSections.push('frontMatter.status');
  if (!String(parsed.frontMatter?.data?.module || '').trim()) missingSections.push('frontMatter.module');
  if (!String(parsed.frontMatter?.data?.version || '').trim()) missingSections.push('frontMatter.version');
  if (fieldSchema.renderMode === 'generic-contract') {
    if (!String(parsed.frontMatter?.data?.type || '').trim()) missingSections.push('frontMatter.type');
    const sectionIds = new Set((parsed.sections || []).map((section) => normalizeHeadingId(section.title)));
    for (const sectionId of fieldSchema.requiredSectionIds || []) {
      if (!sectionIds.has(sectionId)) missingSections.push(sectionId);
    }
    const requiredSubsections = fieldSchema.requiredSubsections || {};
    for (const [sectionId, subsectionIds] of Object.entries(requiredSubsections)) {
      const section = (parsed.sections || []).find((item) => normalizeHeadingId(item.title) === sectionId);
      const subIds = new Set((section?.subsections || []).map((item) => normalizeHeadingId(item.title)));
      for (const subsectionId of subsectionIds) {
        if (!subIds.has(subsectionId)) missingSections.push(`${sectionId}.${subsectionId}`);
      }
    }
    return {
      ok: missingSections.length === 0,
      missingSections,
    };
  }
  const requiredH2 = [
    'parent',
    'overview',
    'scope',
    'implementationPlan',
    'timeline',
    'risks',
    'currentStatus',
    'versionHistory',
  ];
  const sectionIds = new Set((parsed.sections || []).map((section) => normalizeHeadingId(section.title)));
  for (const sectionId of requiredH2) {
    if (!sectionIds.has(sectionId)) missingSections.push(sectionId);
  }
  const currentStatus = (parsed.sections || []).find((section) => normalizeHeadingId(section.title) === 'currentStatus');
  const overview = (parsed.sections || []).find((section) => normalizeHeadingId(section.title) === 'overview');
  const overviewSubIds = new Set((overview?.subsections || []).map((section) => normalizeHeadingId(section.title)));
  const currentStatusSubIds = new Set((currentStatus?.subsections || []).map((section) => normalizeHeadingId(section.title)));
  for (const subsectionId of ['purpose', 'background', 'targetAudience', 'scopeBoundary']) {
    if (!overviewSubIds.has(subsectionId)) missingSections.push(`overview.${subsectionId}`);
  }
  for (const subsectionId of ['stage', 'currentGoal', 'progressSummary']) {
    if (!currentStatusSubIds.has(subsectionId)) missingSections.push(`currentStatus.${subsectionId}`);
  }
  return {
    ok: missingSections.length === 0,
    missingSections,
  };
}

function buildDocCreateMarkdown(session, fieldSchema) {
  if (fieldSchema.renderMode === 'generic-contract') return buildGenericContractMarkdown(session, fieldSchema);
  return buildPlanV1Markdown(session, fieldSchema);
}

function buildGenericContractMarkdown(session, fieldSchema) {
  const titles = fieldSchema.sectionTitles || {};
  const guidance = fieldSchema.sectionGuidance || {};
  const answers = session.answers || {};
  const documentType = String(
    fieldSchema.fields?.find((field) => field.id === 'metadata.type' && field.type === 'const')?.defaultValue || '',
  );
  const createdDate = String(session.createdAt || new Date().toISOString());
  const requiredSections = (fieldSchema.requiredSectionIds || []).filter((id) => id !== 'tableOfContents');
  const requiredSectionSet = new Set(requiredSections);
  const optionalSections = (fieldSchema.optionalSectionIds || []).filter((id) => {
    if (requiredSectionSet.has(id)) return false;
    const subsections = fieldSchema.optionalSubsections?.[id] || [];
    return subsections.length > 0
      ? subsections.some((subsectionId) => Boolean(getOptionalAnswer(answers, `${id}.${subsectionId}`)))
      : Boolean(getOptionalAnswer(answers, id));
  });
  const sections = [...requiredSections, ...optionalSections];
  const tocRows = sections.map((id) => [id, titles[id] || id]);
  const hasTableOfContents = (fieldSchema.requiredSectionIds || []).includes('tableOfContents');
  const renderedSections = [];
  for (const sectionId of sections) {
    const subsections = fieldSchema.requiredSubsections?.[sectionId]
      || fieldSchema.optionalSubsections?.[sectionId]
      || [];
    if (subsections.length > 0) {
      renderedSections.push(`## ${sectionId} [${titles[sectionId] || sectionId}]`);
      appendGuidance(renderedSections, guidance[sectionId]);
      renderedSections.push('');
      for (const subsectionId of subsections) {
        renderedSections.push(`### ${subsectionId} [${titles[`${sectionId}.${subsectionId}`] || subsectionId}]`);
        appendGuidance(renderedSections, guidance[`${sectionId}.${subsectionId}`]);
        renderedSections.push('');
        renderedSections.push(String(answers[`${sectionId}.${subsectionId}`] || '').trim());
        renderedSections.push('');
      }
      continue;
    }
    renderedSections.push(`## ${sectionId} [${titles[sectionId] || sectionId}]`);
    appendGuidance(renderedSections, guidance[sectionId]);
    renderedSections.push('');
    renderedSections.push(String(answers[sectionId] || '').trim());
    renderedSections.push('');
  }
  const lines = [
    '---',
    `id: ${answers['metadata.id']}`,
    'protocol: aiep@1.0',
    `template: ${fieldSchema.templateId}`,
    `type: ${documentType}`,
    `status: ${answers['metadata.status']}`,
    `module: ${answers['metadata.module']}`,
    `version: "${answers['metadata.version']}"`,
    `datetime: "${createdDate}"`,
    '---',
    '',
    `# title [${answers.title}]`,
  ];
  appendGuidance(lines, guidance.title);
  lines.push('', answers.titleBody, '');
  if (hasTableOfContents) {
    lines.push(`## tableOfContents [${titles.tableOfContents || '目录'}]`);
    appendGuidance(lines, guidance.tableOfContents);
    lines.push(
      '',
      '| 章节 | 内容 |',
      '|---|---|',
      ...tocRows.map(([id, title]) => `| \`${id}\` | ${title} |`),
      '',
    );
  }
  lines.push(...renderedSections);
  return lines.join('\n');
}

function appendGuidance(lines, value) {
  const text = String(value || '').trim();
  if (text) lines.push(`> ${text}`);
}

function buildPlanV1Markdown(session, fieldSchema) {
  const titles = fieldSchema.sectionTitles || {};
  const answers = session.answers || {};
  const createdDate = String(session.createdAt || new Date().toISOString());
  const shortDate = createdDate.slice(0, 10);
  const titleText = answers.title;
  const overviewPurpose = answers['overview.purpose'];
  const overviewBackground = answers['overview.background'];
  const overviewAudience = answers['overview.targetAudience'];
  const overviewBoundary = answers['overview.scopeBoundary'];
  const scopeBody = getOptionalAnswer(answers, 'scope')
    || `| 文件或模块 | 变更 |\n|---|---|\n| \`${session.file}\` | 新建 PlanV1 文档草案 |`;
  const implementationPlan = getOptionalAnswer(answers, 'implementationPlan')
    || '- [ ] 补充实现步骤与验收安排。';
  const timeline = getOptionalAnswer(answers, 'timeline')
    || '| 阶段 | 目标 | 预计时间 | 交付物 |\n|---|---|---|---|\n| M1 | 完成最小可用初稿 | 当前批次 | 本文档 |';
  const risks = getOptionalAnswer(answers, 'risks')
    || '- 后续实现需补充具体风险与缓解策略。';
  const currentStage = getOptionalAnswer(answers, 'currentStatus.stage') || 'draft';
  const currentGoal = getOptionalAnswer(answers, 'currentStatus.currentGoal') || '完成首版 PlanV1 骨架并等待补充。';
  const progressSummary = getOptionalAnswer(answers, 'currentStatus.progressSummary') || '已生成最小合法结构，后续可继续补 policy、feature 和验收记录。';
  const versionHistory = getOptionalAnswer(answers, 'versionHistory') || `- 0.1 | ${shortDate} | 创建最小 PlanV1 骨架。`;
  const renderedOptionalSections = [];
  const structuredRules = getOptionalAnswer(answers, 'structuredRules')
    || '- policy/plan-draft: 后续 section update 必须补充可验收约束; bind=feature/plan-draft。';
  const featureList = getOptionalAnswer(answers, 'featureList')
    || `- feature/plan-draft: pending: 创建合法 PlanV1 骨架，后续通过受管 section update 扩充; type=doc; files=${session.file}; tests=doc-create-preview`;
  const acceptanceRecords = getOptionalAnswer(answers, 'acceptanceRecords')
    || `- test/plan-draft: pending: 骨架已创建，等待后续 section update 与验证; covers=policy/plan-draft; reviewed=codex; datetime=${createdDate}`;
  renderedOptionalSections.push(renderSection(titles.structuredRules, 'structuredRules', structuredRules, PLAN_GUIDANCE.structuredRules));
  renderedOptionalSections.push(renderSection(titles.featureList, 'featureList', featureList, PLAN_GUIDANCE.featureList));
  renderedOptionalSections.push(renderSection(titles.acceptanceRecords, 'acceptanceRecords', acceptanceRecords, PLAN_GUIDANCE.acceptanceRecords));

  const tocRows = [
    ['parent', titles.parent],
    ['overview', titles.overview],
    ['scope', titles.scope],
    ['implementationPlan', titles.implementationPlan],
    ['timeline', titles.timeline],
    ['risks', titles.risks],
    ...renderedOptionalSections.map((section) => [section.id, section.title]),
    ['currentStatus', titles.currentStatus],
    ['versionHistory', titles.versionHistory],
  ];

  return [
    '---',
    `id: ${answers['metadata.id']}`,
    'protocol: aiep@1.0',
    'template: PlanV1',
    'type: doc.plan',
    `status: ${answers['metadata.status']}`,
    `module: ${answers['metadata.module']}`,
    `version: "${answers['metadata.version']}"`,
    `datetime: "${createdDate}"`,
    '---',
    '',
    `# title [${titleText}]`,
    `> ${PLAN_GUIDANCE.title}`,
    '',
    answers.titleBody,
    '',
    `## tableOfContents [${titles.tableOfContents}]`,
    `> ${PLAN_GUIDANCE.tableOfContents}`,
    '',
    '| 章节 | 内容 |',
    '|---|---|',
    ...tocRows.map(([id, title]) => `| \`${id}\` | ${title} |`),
    '',
    `## parent [${titles.parent}]`,
    `> ${PLAN_GUIDANCE.parent}`,
    '',
    answers.parent,
    '',
    `## overview [${titles.overview}]`,
    `> ${PLAN_GUIDANCE.overview}`,
    '',
    `### purpose [${titles.purpose}]`,
    `> ${PLAN_GUIDANCE.purpose}`,
    '',
    overviewPurpose,
    '',
    `### background [${titles.background}]`,
    `> ${PLAN_GUIDANCE.background}`,
    '',
    overviewBackground,
    '',
    `### targetAudience [${titles.targetAudience}]`,
    `> ${PLAN_GUIDANCE.targetAudience}`,
    '',
    overviewAudience,
    '',
    `### scopeBoundary [${titles.scopeBoundary}]`,
    `> ${PLAN_GUIDANCE.scopeBoundary}`,
    '',
    overviewBoundary,
    '',
    `## scope [${titles.scope}]`,
    `> ${PLAN_GUIDANCE.scope}`,
    '',
    scopeBody,
    '',
    `## implementationPlan [${titles.implementationPlan}]`,
    `> ${PLAN_GUIDANCE.implementationPlan}`,
    '',
    implementationPlan,
    '',
    `## timeline [${titles.timeline}]`,
    `> ${PLAN_GUIDANCE.timeline}`,
    '',
    timeline,
    '',
    `## risks [${titles.risks}]`,
    `> ${PLAN_GUIDANCE.risks}`,
    '',
    risks,
    '',
    ...renderedOptionalSections.flatMap((section) => [
      `## ${section.id} [${section.title}]`,
      `> ${section.guidance}`,
      '',
      section.body,
      '',
    ]),
    `## currentStatus [${titles.currentStatus}]`,
    `> ${PLAN_GUIDANCE.currentStatus}`,
    '',
    `### stage [${titles.stage}]`,
    `> ${PLAN_GUIDANCE.stage}`,
    '',
    currentStage,
    '',
    `### currentGoal [${titles.currentGoal}]`,
    `> ${PLAN_GUIDANCE.currentGoal}`,
    '',
    currentGoal,
    '',
    `### progressSummary [${titles.progressSummary}]`,
    `> ${PLAN_GUIDANCE.progressSummary}`,
    '',
    progressSummary,
    '',
    `## versionHistory [${titles.versionHistory}]`,
    `> ${PLAN_GUIDANCE.versionHistory}`,
    '',
    versionHistory,
    '',
  ].join('\n');
}

function renderSection(title, id, body, guidance) {
  return {
    id,
    title,
    guidance,
    body: String(body || '').trim(),
  };
}

function getOptionalAnswer(answers, fieldId) {
  return String(answers?.[fieldId] || '').trim();
}

function normalizeHeadingId(headingText) {
  const raw = String(headingText || '').trim();
  const bracketIndex = raw.indexOf(' [');
  return bracketIndex >= 0 ? raw.slice(0, bracketIndex).trim() : raw;
}

module.exports = { renderDocCreateContent };
