// @aiep single-document-logical-transaction-plan#feature/input
const MAX_OPERATIONS = 32;
const MAX_INPUT_BYTES = 768 * 1024;
const MAX_INPUT_DEPTH = 24;
const { getMarkdownLengthGovernanceConfig } = require('./DocumentGate/DocumentGateConfig.js');

function validateInputBudget(value) {
  const visit = (item, depth) => {
    if (depth > MAX_INPUT_DEPTH) return '输入嵌套深度超过 24。';
    if (item && typeof item === 'object') {
      for (const [key, child] of Object.entries(item)) {
        if (['__proto__', 'prototype', 'constructor'].includes(key)) return `输入包含禁止的键：${key}`;
        const error = visit(child, depth + 1);
        if (error) return error;
      }
    }
    return '';
  };
  const error = visit(value, 0);
  if (error) return { ok: false, code: 'doc-input-budget-exceeded', message: error };
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_INPUT_BYTES) {
    return { ok: false, code: 'doc-input-budget-exceeded', message: '输入总量超过 768KiB。' };
  }
  return { ok: true };
}

function isLogicalInput(answers) {
  return Boolean(answers && (Object.hasOwn(answers, 'operations') || Object.hasOwn(answers, 'action')));
}

function validateLogicalInput(answers) {
  const budget = validateInputBudget(answers);
  if (!budget.ok) return budget;
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return invalid('输入必须是对象。');
  if (Object.hasOwn(answers, 'operations')) {
    if (Object.keys(answers).some((key) => key !== 'operations')) return invalid('operations 不能与其他输入或第二目标混用。');
    if (!Array.isArray(answers.operations) || !answers.operations.length || answers.operations.length > MAX_OPERATIONS) return invalid('operations 必须包含 1 至 32 项。');
    for (const [index, op] of answers.operations.entries()) {
      if (!op || typeof op !== 'object' || Array.isArray(op)
        || Object.keys(op).some((key) => !['section', 'action', 'fields'].includes(key))
        || typeof op.section !== 'string' || !op.section.trim()
        || typeof op.action !== 'string' || !op.action.trim()
        || !op.fields || typeof op.fields !== 'object' || Array.isArray(op.fields)
        || Object.keys(op.fields).length === 0) return invalid(`operations[${index}] 必须仅含 section/action/fields。`);
    }
    return { ok: true, answers };
  }
  if (answers.action !== 'replace-document' || Object.keys(answers).some((key) => !['action', 'body', 'baseRawHash'].includes(key))
    || typeof answers.body !== 'string' || !answers.body.trim()
    || !/^sha256:[a-f0-9]{64}$/.test(answers.baseRawHash || '')) return invalid('全文输入必须为 action=replace-document、body 和 baseRawHash。');
  return { ok: true, answers };
}

function normalizeCreateInput(answers, fieldSchema) {
  const budget = validateInputBudget(answers);
  if (!budget.ok) return budget;
  if (Object.hasOwn(answers, 'document')) {
    if (Object.keys(answers).length !== 1 || typeof answers.document !== 'string' || !answers.document.trim()) return invalid('document 必须是非空全文，且不能与字段输入混用。');
    return { ok: true, answers };
  }
  if (!Object.hasOwn(answers, 'sections')) return { ok: true, answers };
  if (!answers.sections || typeof answers.sections !== 'object' || Array.isArray(answers.sections)) return invalid('sections 必须是字段 ID 到字符串的对象。');
  const flattened = { ...answers };
  delete flattened.sections;
  for (const [section, value] of Object.entries(answers.sections)) {
    const entries = typeof value === 'string' ? [[section, value]]
      : value && typeof value === 'object' && !Array.isArray(value)
        ? Object.entries(value).map(([field, body]) => [`${section}.${field}`, body]) : [];
    if (!entries.length) return invalid(`sections.${section} 必须是正文或子节字段对象。`);
    for (const [key, body] of entries) {
      if (Object.hasOwn(flattened, key)) return invalid(`sections 与字段 ${key} 重复。`);
      flattened[key] = body;
    }
  }
  return { ok: true, answers: flattened };
}

function validateDocumentBudget(markdown, context = {}) {
  const policy = getMarkdownLengthGovernanceConfig(context.config || {});
  const bytes = Buffer.byteLength(markdown, 'utf8');
  return !policy.enabled || bytes <= policy.rawByteError ? { ok: true }
    : { ok: false, code: 'doc-document-budget-exceeded', message: `最终文档 ${bytes} 字节超过现有门禁上限 ${policy.rawByteError}。` };
}

function invalid(message) { return { ok: false, code: 'doc-logical-input-invalid', message }; }

module.exports = { MAX_OPERATIONS, MAX_INPUT_BYTES, MAX_INPUT_DEPTH,
  validateInputBudget, validateLogicalInput, normalizeCreateInput, isLogicalInput, validateDocumentBudget };
