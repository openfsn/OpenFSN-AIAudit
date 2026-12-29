// @aiep cross-project-audit-contract-improvement-plan#feature/doc-contract
const fs = require('fs');
const path = require('path');
const { scanHeadings } = require('./DocSectionLocator.js');
const { sameDocRepoRootIdentity } = require('./DocFileIdentity.js');
const VERSION_PATTERN = /^[^\r\n\u0000-\u001f"\\]{1,128}$/;
const DATETIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;
const DECISION_RFC_METADATA_KEYS = ['rfc', 'approvers', 'triggers'];
const DECISION_RFC_COMPLEX_SCALAR_PREFIX = /^(?:[&*!\[\]{|>]|-(?:\s|$)|\?(?:\s|$)|:(?:\s|$))/u;
let cachedPlanStatusEnum;

function metadataFieldsForTemplate(templateId) {
  if (['ProgressV1', 'GuideV1', 'UniversalV1'].includes(templateId)) return ['metadata.version', 'metadata.datetime'];
  const fields = ['metadata.version', 'metadata.datetime', 'metadata.title'];
  if (templateId === 'PlanV1') return [...fields, 'metadata.status'];
  return templateId === 'DecisionV1' ? [...fields, 'metadata.status', ...DECISION_RFC_METADATA_KEYS.map((key) => `metadata.${key}`)] : [];
}

function validatePlanMetadataValue(field, value, templateId = 'PlanV1') {
  if (!metadataFieldsForTemplate(templateId).includes(field)) return `不支持 ${templateId} metadata 字段：${field}`;
  if (field === 'metadata.status') {
    const validText = typeof value === 'string' && value.trim() && value.length <= 128
      && !/[\p{Cc}\p{Cf}\u2028\u2029"\\]/u.test(value);
    if (!validText) return 'metadata.status 必须是非空单行值，不能含控制字符、引号或反斜杠，且至多 128 个字符。';
    if (templateId === 'PlanV1' && !getPlanStatusEnum().includes(value)) return 'metadata.status 必须属于 PlanV1 模板字段枚举。';
    return '';
  }
  if (templateId === 'DecisionV1' && DECISION_RFC_METADATA_KEYS.some((key) => field === `metadata.${key}`)) {
    return isValidDecisionRfcMetadataString(value) ? ''
      : `${field} 必须是非空、至多 128 字符的单行字符串，不能含控制字符、格式控制符、引号或反斜杠。`;
  }
  if (field === 'metadata.title') return typeof value === 'string' && value.trim() && !/[\r\n\u0000-\u001f\u007f\u2028\u2029\[\]]/u.test(value)
    ? '' : 'metadata.title 必须是非空单行标题，不能含控制字符、换行或方括号。';
  if (field === 'metadata.version') {
    return VERSION_PATTERN.test(value) ? '' : 'metadata.version 必须是 1 至 128 个不含换行、控制符、引号或反斜杠的字符。';
  }
  if (field === 'metadata.datetime') return isValidDatetime(value) ? '' : 'metadata.datetime 必须是有效、带时区且精确到秒的 RFC3339 时间。';
  return `不支持 PlanV1 metadata 字段：${field}`;
}

function isValidDatetime(value) {
  const match = DATETIME_PATTERN.exec(value);
  if (!match || Number.isNaN(Date.parse(value))) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, , zone, , offsetHourText, offsetMinuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const days = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1] || hour > 23 || minute > 59 || second > 59) return false;
  if (zone !== 'Z' && (Number(offsetHourText) > 23 || Number(offsetMinuteText) > 59)) return false;
  return true;
}

function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function isValidDecisionRfcMetadataString(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 128
    && !/[\p{Cc}\p{Cf}\u2028\u2029"\\]/u.test(value);
}

function parseDecisionRfcMetadataString(rawValue) {
  const value = String(rawValue || '').trim();
  if (!value) return null;
  let parsed;
  const first = value[0];
  const last = value[value.length - 1];
  if (first === '"' || first === "'") {
    if (last !== first || value.length < 2) return null;
    parsed = value.slice(1, -1);
  } else {
    if (last === '"' || last === "'" || DECISION_RFC_COMPLEX_SCALAR_PREFIX.test(value)) return null;
    parsed = value;
  }
  return isValidDecisionRfcMetadataString(parsed) ? parsed : null;
}

function applyPlanMetadataUpdates(markdown, answers, templateId = 'PlanV1') {
  const title = answers?.['metadata.title'];
  const requested = Object.entries({
    version: answers?.['metadata.version'],
    datetime: answers?.['metadata.datetime'],
    ...(templateId === 'PlanV1' || templateId === 'DecisionV1' ? { status: answers?.['metadata.status'] } : {}),
    ...(templateId === 'DecisionV1' ? Object.fromEntries(DECISION_RFC_METADATA_KEYS.map((key) => [key, answers?.[`metadata.${key}`]])) : {}),
  }).filter(([, value]) => value !== undefined);
  if (requested.length === 0 && title === undefined) return { ok: true, markdown, changes: null };
  const pieces = String(markdown).match(/[^\n]*\n|[^\n]+$/g) || [];
  const lines = pieces.map((piece) => {
    const ending = piece.endsWith('\n') ? (piece.endsWith('\r\n') ? '\r\n' : '\n') : '';
    return { text: ending ? piece.slice(0, -ending.length) : piece, ending };
  });
  if (String(lines[0]?.text || '').replace(/^\uFEFF/, '') !== '---') return { ok: false, code: 'doc-update-metadata-front-matter-invalid', message: '目标文档缺少可更新的 front matter。' };
  let close = lines.findIndex((line, index) => index > 0 && line.text === '---');
  if (close < 0) return { ok: false, code: 'doc-update-metadata-front-matter-invalid', message: '目标文档 front matter 未闭合。' };
  const changes = {};
  for (const [key, value] of requested) {
    const field = `metadata.${key}`;
    const invalid = validatePlanMetadataValue(field, value, templateId);
    if (invalid) return { ok: false, code: 'doc-update-metadata-value-invalid', message: invalid };
    const matches = [];
    for (let index = 1; index < close; index += 1) {
      if (new RegExp(`^${key}:\\s*`).test(lines[index].text)) matches.push(index);
    }
    const canAddMissing = templateId === 'DecisionV1' && DECISION_RFC_METADATA_KEYS.includes(key);
    if (matches.length > 1 || (matches.length === 0 && !canAddMissing)) {
      return { ok: false, code: 'doc-update-metadata-field-ambiguous', message: `front matter 字段 ${key} 必须且只能出现一次。` };
    }
    if (matches.length === 0) {
      const lineEnding = lines[close - 1]?.ending || lines[close]?.ending || '\n';
      lines.splice(close, 0, { text: `${key}: "${value}"`, ending: lineEnding });
      close += 1;
      changes[key] = { before: null, after: value };
      continue;
    }
    const index = matches[0];
    const rawOldValue = lines[index].text.replace(new RegExp(`^${key}:\\s*`), '');
    let oldValue = rawOldValue.replace(/^"|"$/g, '');
    if (templateId === 'DecisionV1' && DECISION_RFC_METADATA_KEYS.includes(key)) {
      oldValue = parseDecisionRfcMetadataString(rawOldValue);
      if (oldValue === null) return { ok: false, code: 'doc-update-metadata-value-invalid', message: `已有 DecisionV1 metadata.${key} 不是支持的字符串标量；拒绝覆盖复杂值、别名、标签或多行值。` };
    }
    lines[index].text = `${key}: "${value}"`;
    changes[key] = { before: oldValue, after: value };
  }
  if (title !== undefined) {
    const invalid = validatePlanMetadataValue('metadata.title', title, templateId);
    if (invalid) return { ok: false, code: 'doc-update-metadata-value-invalid', message: invalid };
    const headings = scanHeadings(markdown).filter((heading) => heading.level === 1);
    const match = headings.length === 1 && headings[0].id === 'title'
      ? /^( {0,3}#[ \t]+title[ \t]+\[)(.*)(\][ \t]*)$/.exec(lines[headings[0].line]?.text || '') : null;
    if (!match) return { ok: false, code: 'doc-update-metadata-title-ambiguous', message: '标题必须是唯一的 H1 title 方括号标题。' };
    lines[headings[0].line].text = `${match[1]}${title}${match[3]}`;
    changes.title = { before: match[2], after: title };
  }
  return { ok: true, markdown: lines.map((line) => `${line.text}${line.ending}`).join(''), changes };
}

function getPlanStatusEnum() {
  if (!cachedPlanStatusEnum) {
    const { buildPlanV1FieldSchema } = require('./Template/TemplateFieldSchema.js');
    const planTemplate = require('../Templates/System/PlanV1.tpl.json');
    const statusField = buildPlanV1FieldSchema(planTemplate).fields.find((field) => field.id === 'metadata.status');
    cachedPlanStatusEnum = Array.isArray(statusField?.enum) ? statusField.enum : [];
  }
  return cachedPlanStatusEnum;
}

function canRepairTrustedTemplate(context, target, file, raw) {
  if (!target?.managed || target.template !== 'PlanV1') return false;
  const failures = (target.diagnostics || []).filter((item) => (item.level || 'failure') === 'failure');
  const isTemplateFailure = (item) => /(?:^|\.)(?:title-regexp|appendix-guidance-mismatch|markdown-raw-byte-capacity)$/.test(item.id || '');
  const { matchesGitPlan, isAcceptanceLifecycleDiagnostics } = require('./DocUpdateReceiptLifecycle.js');
  if (!failures.some(isTemplateFailure)
    || !failures.every((item) => isTemplateFailure(item) || isAcceptanceLifecycleDiagnostics([item]))) return false;
  try {
    const { hashRawDocumentContent } = require('./DocOperationProof.js');
    return matchesGitPlan(context.root, file, hashRawDocumentContent(raw ?? fs.readFileSync(path.join(context.root, file))));
  } catch { return false; }
}

function validateTemplateRepairSession(context, session, phase, failure) {
  if (!['trusted-template', 'trusted-capacity', 'title-body-only', 'title-index-hash', 'title-summary'].includes(session.repairMode)) return null;
  const binding = context.config?._templateBindings?.byId?.[session.templateId];
  return sameDocRepoRootIdentity(session.repoRoot, context.root) && binding?.templateHash && session.templateHash === binding.templateHash
    ? null : failure(phase, '可信模板修复会话的仓库或模板绑定已变化，拒绝继续。', { code: 'doc-update-template-repair-session-drift' });
}

function metadataChangedSections(changes) {
  const keys = Object.keys(changes || {});
  return [...(keys.some((key) => key !== 'title') ? ['frontMatter'] : []), ...(keys.includes('title') ? ['title'] : [])];
}

module.exports = { applyPlanMetadataUpdates, validatePlanMetadataValue, metadataFieldsForTemplate, canRepairTrustedTemplate, validateTemplateRepairSession, metadataChangedSections };
