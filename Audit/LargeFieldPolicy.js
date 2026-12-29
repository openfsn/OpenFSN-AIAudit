// @aiep context-budget-observability-extension-plan#feature/large-field-policy
const MAX_DOC_FIELD_CODEPOINTS = 4000;
const fs = require('fs');
const path = require('path');

function readDocFieldInput(context, options, { action = '', field = '' } = {}) {
  const preserveWhitespace = action === 'replace-line' && ['matchLine', 'replacementLine'].includes(field);
  if (!options.valueFile) {
    const value = String(options.value || '');
    return { value: preserveWhitespace ? value : value.trim() };
  }
  const normalized = normalizeRepoPath(options.valueFile);
  if (normalized.error) return { error: normalized.error };
  const abs = path.join(context.root, normalized.value);
  if (!fs.existsSync(abs)) return { error: `字段输入文件不存在：${normalized.value}` };
  if (!fs.statSync(abs).isFile()) return { error: `字段输入路径不是文件：${normalized.value}` };
  const bytes = preserveWhitespace ? fs.readFileSync(abs) : null;
  const value = preserveWhitespace ? bytes.toString('utf8') : fs.readFileSync(abs, 'utf8');
  if (preserveWhitespace && !Buffer.from(value, 'utf8').equals(bytes)) {
    return { error: `字段输入文件不是有效UTF-8：${normalized.value}` };
  }
  return { value: preserveWhitespace ? value : value.trim(), valueFile: normalized.value };
}

function validateDocFieldSize(fieldId, value) {
  const length = Array.from(String(value || '')).length;
  if (length <= MAX_DOC_FIELD_CODEPOINTS) {
    return { ok: true, length, maxCodepoints: MAX_DOC_FIELD_CODEPOINTS };
  }
  return {
    ok: false,
    length,
    maxCodepoints: MAX_DOC_FIELD_CODEPOINTS,
    code: 'large-field-split-required',
    message: `字段 ${fieldId} 长度 ${length} 超过上限 ${MAX_DOC_FIELD_CODEPOINTS}，请拆 section、拆文档或改用证据引用。`,
    hints: [
      '已有文档优先用 aiaudit doc split-section 插入下级标题。',
      '长日志或大段输出放证据文件，主文档只留摘要和链接。',
      'versionHistory 等低价值历史可删旧记录；验收事实不要删。',
    ],
  };
}

module.exports = {
  MAX_DOC_FIELD_CODEPOINTS,
  readDocFieldInput,
  validateDocFieldSize,
};

function normalizeRepoPath(value) {
  const raw = String(value || '').trim();
  if (!raw) return { error: 'value-file 不能为空。' };
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  if (path.isAbsolute(raw) || normalized.startsWith('../') || normalized.includes('/../')) {
    return { error: `value-file 必须是仓库相对路径：${raw}` };
  }
  return { value: normalized };
}
