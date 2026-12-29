const { parseHeadingBracketSuffix } = require('./MarkdownDocumentParser.js');

const GENERIC_TITLE_PLACEHOLDERS = new Set([
  'title',
  '文档标题',
  '方案标题',
  '计划标题',
  '标题',
  '本地化标题',
  '待填写',
  '待补充',
  'todo',
  'tbd',
  'placeholder',
]);

function validateDocumentTitlePlaceholder(parsed, template, diagnostics) {
  const titleSlot = template?.templateContract?.sections?.documentTitle;
  if (!titleSlot) return;

  const heading = parseHeadingBracketSuffix(String(parsed?.title || ''));
  const displayTitle = heading.bracket === null ? heading.canonical : heading.bracket;
  const normalizedTitle = normalizeTitle(displayTitle);
  const status = String(parsed?.frontMatter?.data?.status || '').trim().toLowerCase();
  const normalizedContractTitle = normalizeTitle(titleSlot.title);
  const isEmpty = !normalizedTitle;
  const looksLikePlaceholder = normalizedTitle === normalizedContractTitle
    || GENERIC_TITLE_PLACEHOLDERS.has(normalizedTitle)
    || /^(?:待填写|待补充|请填写|请输入)/.test(normalizedTitle);

  if (!isEmpty && (status === 'draft' || !looksLikePlaceholder)) return;

  diagnostics.push({
    id: 'title-placeholder',
    message: isEmpty
      ? `文档的一级标题「${displayTitle}」不能为空。`
      : `非草稿文档的一级标题「${displayTitle}」仍是模板占位标题，须填写实际标题。`,
  });
}

// @aiep engineering-quality-evidence-closed-loop-plan#feature/template-title-required-fields
function validateDocumentTitleRegexp(parsed, template, diagnostics) {
  const titleSlot = template?.templateContract?.sections?.documentTitle;
  if (!titleSlot) return;

  const heading = parseHeadingBracketSuffix(String(parsed?.title || ''));
  const payload = heading.bracket === null ? '' : heading.bracket;
  const regexp = String(titleSlot.regexp || '').trim();
  let matches = false;
  try {
    if (regexp) matches = new RegExp(regexp, 'u').test(payload);
  } catch {}
  if (matches) return;

  diagnostics.push({
    id: 'title-regexp',
    message: 'H1 方括号标题须包含至少 30 个实际可见 Unicode 码点，并完整匹配模板 documentTitle.regexp；空白 padding 与控制、格式字符不能凑数。',
  });
}

function validateDocumentTemplateQuality(parsed, template, diagnostics) {
  validateDocumentTitleRegexp(parsed, template, diagnostics);
  validateDocumentTitlePlaceholder(parsed, template, diagnostics);
  validateImplementationPlanCheckboxes(parsed, template, diagnostics);
  validateFeatureDescriptions(parsed, template, diagnostics);
  validateTableOfContents(parsed, template, diagnostics);
}

function validateImplementationPlanCheckboxes(parsed, template, diagnostics) {
  if (!hasTemplateSlot(template, 'implementationPlan')) return;
  const section = findSection(parsed, 'implementationPlan');
  if (!section) return;
  const steps = findTopLevelListItems(section.bodyText);
  if (steps.length === 0 || steps.some((step) => !hasNonEmptyCheckboxAction(step.text))) {
    diagnostics.push({
      id: 'implementation-plan-checkbox',
      message: 'implementationPlan 中每个显式顶层步骤都必须使用 GFM 复选框，并填写非空动作文本。',
    });
  }
}

function hasNonEmptyCheckboxAction(text) {
  const match = String(text || '').match(/^\[[ xX]\][ \t]+(.+)$/);
  if (!match) return false;
  return hasVisibleMarkdownContent(match[1]);
}

function validateFeatureDescriptions(parsed, template, diagnostics) {
  if (!hasTemplateSlot(template, 'featureList')) return;
  for (const item of Array.isArray(parsed?.featureItems) ? parsed.featureItems : []) {
    const content = String(item?.content || '');
    const separator = content.indexOf(';');
    const description = separator < 0 ? content : content.slice(0, separator);
    if (hasVisibleMarkdownContent(description)) continue;
    diagnostics.push({
      id: 'feature-description-empty',
      message: `功能项「feature/${String(item?.id || '').trim() || '?'}」必须填写非空的可见说明。`,
    });
  }
}

function validateTableOfContents(parsed, template, diagnostics) {
  if (!hasTemplateSlot(template, 'tableOfContents')) return;
  const toc = findSection(parsed, 'tableOfContents');
  if (!toc) return;
  const rows = readMarkdownTableRows(toc.bodyText);
  const sections = (parsed.sections || [])
    .filter((section) => normalizeId(section.title) !== 'tableOfContents');

  for (const section of sections) {
    const heading = parseHeadingBracketSuffix(String(section.title || '').trim());
    const row = rows.find((candidate) => rowPointsToSection(candidate.label, heading));
    if (!row) {
      diagnostics.push({
        id: 'toc-section-missing',
        message: `目录缺少实际 H2 节「${heading.canonical}」对应的行。`,
      });
    } else if (!hasVisibleMarkdownContent(row.description)) {
      diagnostics.push({
        id: 'toc-section-description',
        message: `目录中「${heading.canonical}」对应行缺少说明。`,
      });
    }
  }
}

function hasTemplateSlot(template, wantedId) {
  const sections = template?.templateContract?.sections || {};
  return [...(sections.required || []), ...(sections.allowedExtra || [])]
    .some((slot) => String(slot?.id || '').trim() === wantedId);
}

function findSection(parsed, wantedId) {
  return (parsed?.sections || []).find((section) => normalizeId(section.title) === wantedId);
}

function normalizeId(title) {
  return parseHeadingBracketSuffix(String(title || '').trim()).canonical.trim();
}

// @aiep engineering-quality-evidence-closed-loop-plan#feature/template-render-contract
function scanMarkdownLines(content, stripHtmlComments = false) {
  let fence = null;
  let inHtmlComment = false;
  return String(content || '').split(/\r?\n/).map((line) => {
    const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      const closesFence = Boolean(match
        && match[1][0] === fence.char
        && match[1].length >= fence.length
        && /^[ \t]*$/.test(match[2]));
      if (closesFence) {
        fence = null;
      }
      return { line, fenced: true, delimiter: closesFence, visibleText: '' };
    }

    if (!inHtmlComment && match && !(match[1][0] === '`' && match[2].includes('`'))) {
      fence = { char: match[1][0], length: match[1].length };
      return { line, fenced: true, delimiter: true, visibleText: '' };
    }

    if (!stripHtmlComments) return { line, fenced: false, delimiter: false, visibleText: line };
    const stripped = removeMarkdownHtmlComments(line, inHtmlComment);
    inHtmlComment = stripped.inComment;
    return { line, fenced: false, delimiter: false, visibleText: stripped.text };
  });
}

function readMarkdownLinesOutsideFencedCode(content) {
  return scanMarkdownLines(content).map((item) => (item.fenced ? '' : item.line));
}

function hasVisibleMarkdownContent(content) {
  const lines = scanMarkdownLines(content, true);
  if (lines.some((item) => item.fenced && !item.delimiter
    && item.line.replace(/[\s\p{Cc}\p{Cf}]/gu, '') !== '')) return true;
  const text = lines.filter((item) => !item.fenced).map((item) => item.visibleText).join('\n');
  return removeInvisibleHtmlMarkup(text).replace(/[\s\p{Cc}\p{Cf}]/gu, '') !== '';
}

const INVISIBLE_HTML_ENTITIES = new Set([
  'nbsp', 'NonBreakingSpace', 'ensp', 'emsp', 'emsp13', 'emsp14', 'numsp', 'puncsp',
  'thinsp', 'ThinSpace', 'hairsp', 'VeryThinSpace', 'MediumSpace', 'ThickSpace',
  'NegativeVeryThinSpace', 'NegativeThinSpace', 'NegativeMediumSpace', 'NegativeThickSpace',
  'ZeroWidthSpace', 'zwnj', 'zwj', 'lrm', 'rlm', 'NoBreak', 'shy', 'Tab', 'NewLine',
  'ApplyFunction', 'InvisibleTimes', 'InvisibleComma',
]);

function removeInvisibleHtmlMarkup(text) {
  // 同次扫描优先保留行内代码，避免将代码字面量当成 HTML 解读。
  return String(text || '').replace(/(`+)([\s\S]+?)\1(?!`)|<\/?([a-z][a-z0-9-]*)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*\/?>|&#(?:[xX][0-9a-f]+|\d+);?|&[a-z][a-z0-9]*;|&(?:nbsp|shy)(?![a-z0-9=])/gi,
    (match, codeDelimiter, codeBody, tagName) => {
      if (codeDelimiter) return codeBody;
      // 保留图片、分隔线及替换元素的既有显示合同，不在此推断属性或 CSS 渲染。
      if (tagName) return /^(?:img|hr|input|textarea|select|button|video|audio|iframe|object|embed|svg|canvas|meter|progress)$/i.test(tagName) ? match : '';
      const entity = match.slice(1, match.endsWith(';') ? -1 : undefined);
      if (INVISIBLE_HTML_ENTITIES.has(entity)) return '';
      if (!entity.startsWith('#')) return match;
      const hex = entity[1]?.toLowerCase() === 'x';
      const codePoint = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isInteger(codePoint) || codePoint > 0x10ffff) return match;
      return /[\s\p{Cc}\p{Cf}]/u.test(String.fromCodePoint(codePoint)) ? '' : match;
    });
}

function removeMarkdownHtmlComments(line, initiallyInComment) {
  let inComment = initiallyInComment;
  let visible = '';
  let offset = 0;
  while (offset < line.length) {
    if (inComment) {
      const end = line.indexOf('-->', offset);
      if (end < 0) break;
      offset = end + 3;
      inComment = false;
      continue;
    }
    const start = line.indexOf('<!--', offset);
    if (start < 0) {
      visible += line.slice(offset);
      break;
    }
    visible += line.slice(offset, start);
    offset = start + 4;
    inComment = true;
  }
  return { text: visible, inComment };
}

function findTopLevelListItems(content) {
  const items = [];
  const stack = [];
  for (const line of readMarkdownLinesOutsideFencedCode(content)) {
    if (!line) continue;
    if (/^ {0,3}>/.test(line)) continue;

    const match = line.match(/^( *)([-+*]|\d+[.)])([ \t]+)(.*)$/);
    if (!match) continue;
    const indent = match[1].length;
    const contentIndent = indent + match[2].length + match[3].length;
    while (stack.length > 0 && indent < stack[stack.length - 1].contentIndent) stack.pop();
    if (stack.length === 0) items.push({ text: match[4] });
    stack.push({ indent, contentIndent });
  }
  return items;
}

function readMarkdownTableRows(content) {
  const lines = readMarkdownLinesOutsideFencedCode(content);
  const rows = [];
  for (let index = 0; index + 1 < lines.length; index++) {
    if (!isTableRow(lines[index]) || !isTableSeparator(lines[index + 1])) continue;
    for (index += 2; index < lines.length && isTableRow(lines[index]); index++) {
      const cells = splitTableCells(lines[index]);
      if (cells.length >= 2) rows.push({ label: cells[0], description: cells[1] });
    }
    index--;
  }
  return rows;
}

function isTableRow(line) {
  return /^\s*\|.*\|\s*$/.test(line);
}

function isTableSeparator(line) {
  return /^\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(line);
}

function splitTableCells(line) {
  const text = String(line || '').trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let start = 0;
  let codeTicks = 0;
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '`' && text[index - 1] !== '\\') {
      let end = index + 1;
      while (text[end] === '`') end++;
      const count = end - index;
      if (codeTicks === 0) codeTicks = count;
      else if (codeTicks === count) codeTicks = 0;
      index = end - 1;
      continue;
    }
    if (text[index] === '|' && text[index - 1] !== '\\' && codeTicks === 0) {
      cells.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  cells.push(text.slice(start).trim());
  return cells;
}

function rowPointsToSection(label, heading) {
  const cell = String(label || '').trim();
  const link = cell.match(/\[[^\]]*\]\(\s*#([^\s)]+)\s*\)/);
  if (link) {
    let anchor = link[1];
    try { anchor = decodeURIComponent(anchor); } catch {}
    return [heading.canonical, headingAnchor(heading)]
      .some((candidate) => candidate.toLowerCase() === anchor.toLowerCase());
  }
  const value = cell.replace(/^`|`$/g, '').trim();
  return value === heading.canonical || value === heading.bracket;
}

function headingAnchor(heading) {
  return `${heading.canonical} ${heading.bracket || ''}`
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_ -]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

function normalizeTitle(value) {
  return String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

module.exports = {
  scanMarkdownLines,
  hasVisibleMarkdownContent,
  readMarkdownLinesOutsideFencedCode,
  validateDocumentTemplateQuality,
};
