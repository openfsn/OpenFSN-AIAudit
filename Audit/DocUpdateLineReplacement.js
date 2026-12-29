// @aiep managed-state-index-recovery-and-anchored-update-plan#feature/long-h2-anchored-line-update
const { locateSectionBounds } = require('./DocSectionLocator.js');

const MAX_LINE_CODEPOINTS = 4000;
const BODY_SECTIONS = new Set(['commands', 'workflow', 'collaborationProtocol', 'documentIndex', 'structuredRules']);

function lineReplacementFields(sectionId, dynamicSection, knownSections = []) {
  const isWritableBody = BODY_SECTIONS.has(sectionId)
    || (dynamicSection === true && !knownSections.includes(sectionId));
  return isWritableBody ? ['matchLine', 'replacementLine'] : [];
}

function replaceLineUpdate(markdown, session, fields) {
  if (!Array.isArray(fields) || !fields.includes('matchLine')) {
    return { ok: false, code: 'doc-update-action-not-supported', failureKind: 'invalid-input', message: '当前 section 不支持 replace-line。' };
  }
  const result = replaceUniqueLineInSection(markdown, session.section, session.answers?.matchLine, session.answers?.replacementLine);
  if (result.ok) return result;
  return { ...result, failureKind: result.code.includes('-input-') ? 'invalid-input' : 'invalid-target' };
}

function replaceUniqueLineInSection(markdown, sectionId, matchLine, replacementLine) {
  const matchInput = validateLineInput(matchLine, 'matchLine');
  if (!matchInput.ok) return matchInput;
  const replacementInput = validateLineInput(replacementLine, 'replacementLine');
  if (!replacementInput.ok) return replacementInput;

  const source = String(markdown ?? '');
  const section = locateSectionBounds(source, sectionId, 2);
  if (section.status === 'missing') {
    return { ok: false, code: 'doc-update-line-section-missing', message: `未找到唯一H2 section：${sectionId}` };
  }
  if (section.status !== 'found') {
    return { ok: false, code: 'doc-update-line-section-ambiguous', message: `H2 section不唯一：${sectionId}` };
  }

  const { bodyStart, end } = section.bounds;
  const matches = [];
  for (let lineStart = bodyStart; lineStart < end;) {
    let lineEnd = source.indexOf('\n', lineStart);
    if (lineEnd < 0 || lineEnd >= end) lineEnd = end;
    let contentEnd = lineEnd;
    if (contentEnd > lineStart && source.charCodeAt(contentEnd - 1) === 13) contentEnd -= 1;
    if (source.slice(lineStart, contentEnd) === matchLine) matches.push({ start: lineStart, end: contentEnd });
    if (lineEnd === end) break;
    lineStart = lineEnd + 1;
  }

  if (matches.length === 0) {
    return { ok: false, code: 'doc-update-line-not-found', message: '目标section中没有匹配的完整行。' };
  }
  if (matches.length !== 1) {
    return { ok: false, code: 'doc-update-line-ambiguous', message: `目标section中完整行匹配次数为${matches.length}，必须恰好一次。`, matchCount: matches.length };
  }

  const match = matches[0];
  return {
    ok: true,
    markdown: source.slice(0, match.start) + replacementLine + source.slice(match.end),
    matchedLineCount: 1,
  };
}

function validateLineInput(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return { ok: false, code: 'doc-update-line-input-empty', message: `${field}不能为空。`, field };
  }
  // 以 UTF-8 往返识别孤立代理项，同时允许合法的 U+FFFD。
  if (Buffer.from(value, 'utf8').toString('utf8') !== value) {
    return { ok: false, code: 'doc-update-line-input-invalid-unicode', message: `${field}包含无效Unicode标量。`, field };
  }
  if (/[\r\n\u2028\u2029]/u.test(value)) {
    return { ok: false, code: 'doc-update-line-input-multiline', message: `${field}必须是单行。`, field };
  }
  const codepoints = Array.from(value).length;
  if (codepoints > MAX_LINE_CODEPOINTS) {
    return { ok: false, code: 'doc-update-line-input-too-long', message: `${field}长度${codepoints}超过上限${MAX_LINE_CODEPOINTS}个Unicode codepoints。`, field, codepoints, maxCodepoints: MAX_LINE_CODEPOINTS };
  }
  return { ok: true };
}

module.exports = {
  BODY_SECTIONS,
  MAX_LINE_CODEPOINTS,
  lineReplacementFields,
  replaceLineUpdate,
  validateLineInput,
  replaceUniqueLineInSection,
};
