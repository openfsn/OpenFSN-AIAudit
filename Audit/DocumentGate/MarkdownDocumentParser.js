// @aiep executable-field-checklist-plan#feature/redline-guard-ptf
const path = require('path');
const { pathToFileURL } = require('url');
const fs = require('fs');

let markedPromise = null;

async function parseMarkdownDocument(content, options = {}) {
  const text = String(content || '');
  const frontMatter = parseFrontMatter(text);
  const marked = await getMarked();

  return {
    raw: text,
    frontMatter,
    ...extractStructure(frontMatter.body, options, marked),
  };
}

function parseFrontMatter(content) {
  const lines = content.split(/\r?\n/);
  const openingLine = String(lines[0] || '').replace(/^\uFEFF/, '');
  if (openingLine !== '---') {
    return {
      hasTopMatter: false,
      data: {},
      body: content,
      error: '',
      rawValues: {},
      quotedFields: new Set(),
    };
  }

  const closeIndex = lines.findIndex((line, index) => index > 0 && line === '---');
  if (closeIndex === -1) {
    return {
      hasTopMatter: true,
      data: {},
      body: content,
      error: 'front matter 未闭合',
      rawValues: {},
      quotedFields: new Set(),
    };
  }

  const rawBody = lines.slice(closeIndex + 1).join('\n');
  const data = {};
  const rawValues = {};
  const quotedFields = new Set();
  const seenFields = new Set();
  const duplicateFields = [];
  for (const line of lines.slice(1, closeIndex)) {
    if (!line.trim()) continue;
    const match = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    if (!match) {
      return {
        hasTopMatter: true,
        data,
        body: lines.slice(closeIndex + 1).join('\n'),
        error: `front matter 行格式错误：${line}`,
        rawValues,
        quotedFields,
      };
    }

    const key = match[1];
    const rawValue = match[2].trim();
    if (seenFields.has(key)) duplicateFields.push(key);
    seenFields.add(key);
    rawValues[key] = rawValue;
    if (isQuotedScalar(rawValue)) {
      quotedFields.add(key);
      data[key] = rawValue.slice(1, -1);
    } else {
      data[key] = rawValue;
    }
  }

  return {
    hasTopMatter: true,
    data,
    body: rawBody,
    error: duplicateFields.length > 0
      ? `front matter 字段重复：${[...new Set(duplicateFields)].join(', ')}`
      : '',
    rawValues,
    quotedFields,
  };
}

/**
 * 从 blockquote token 提取 guidance 文本：每行须为 `> (.+)`，提取行内容后以 `\n` 拼接。
 * 格式不符（如 `> ` 后无字符、`>>` 嵌套引用等）返回 null。
 */
function extractGuidanceText(blockquoteToken) {
  const raw = String(blockquoteToken.raw || '');
  const lines = raw.split(/\r?\n/);
  const parts = [];
  for (const line of lines) {
    const m = line.match(/^> (.+)$/);
    if (!m) return null;
    parts.push(m[1]);
  }
  return parts.join('\n');
}

function extractStructure(markdown, options = {}, marked) {
  const titleHeadings = [];
  const sections = [];
  const rules = [];
  const featureItems = [];
  const acceptanceItems = [];
  const malformedFeatureItems = [];
  const malformedAcceptanceItems = [];
  const malformedRules = [];
  const invalidHeadings = [];
  const nonBracketHeadings = [];
  const bracketHeadings = [];
  let currentSection = null;
  let documentTitleGuidanceText = undefined;
  let documentTitleGuidanceHasLeadingBlank = false;
  const tokens = marked.lexer(markdown);

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'heading') {
      const rawLine = getFirstLine(token.raw);
      if (!isAtxHeadingLine(rawLine)) continue;
      const headingText = normalizeHeadingText(token.text.trim());
      const heading = {
        depth: token.depth,
        text: headingText.text,
      };
      const bracket = parseHeadingBracketSuffix(headingText.text);

      // 所有层级标题须为 {id} [{title}] 格式
      if (bracket.bracket === null) {
        nonBracketHeadings.push({ depth: heading.depth, text: heading.text });
      } else {
        bracketHeadings.push({ depth: heading.depth, canonical: bracket.canonical, bracket: bracket.bracket, text: heading.text });
      }

      // 禁止 H7+ 标题
      if (heading.depth > 6) {
        invalidHeadings.push({ depth: heading.depth, text: heading.text });
      }
      // H1/H2 仍强制 plain text 检查（id 和括号内不允许技术记号）
      if (!isPlainHeading(rawLine) && heading.depth <= 2) {
        invalidHeadings.push({ depth: heading.depth, text: heading.text });
      }
      if (heading.depth === 1) {
        titleHeadings.push({ text: heading.text });
        currentSection = null;
        const gt = lookAheadGuidance(tokens, i);
        if (gt) {
          documentTitleGuidanceText = gt.text;
          if (gt.hasLeadingBlank) documentTitleGuidanceHasLeadingBlank = true;
        }
      } else if (heading.depth === 2) {
        currentSection = {
          id: '',
          title: heading.text,
          order: sections.length + 1,
          subsections: [],
        };
        const gt = lookAheadGuidance(tokens, i);
        if (gt) {
          currentSection.guidanceText = gt.text;
          if (gt.hasLeadingBlank) currentSection.guidanceHasLeadingBlank = true;
        }
        sections.push(currentSection);
      } else if (heading.depth === 3) {
        const h3 = { depth: token.depth, text: headingText.text };
        if (!currentSection) {
          invalidHeadings.push({ depth: h3.depth, text: h3.text });
          continue;
        }
        if (!Array.isArray(currentSection.subsections)) currentSection.subsections = [];
        const subSection = { title: h3.text };
        const gt = lookAheadGuidance(tokens, i);
        if (gt) {
          subSection.guidanceText = gt.text;
          if (gt.hasLeadingBlank) subSection.guidanceHasLeadingBlank = true;
        }
        currentSection.subsections.push(subSection);
      }
    } else if (token.type === 'list' && !token.ordered) {
      for (const item of token.items || []) {
        const text = getListItemText(item);
        const taskItem = item && item.task === true && text.match(/^(feature|test|policy)\/.+$/);
        if (taskItem) {
          const invalidText = `[${item.checked ? 'x' : ' '}] ${text}`;
          const kind = taskItem[1];
          if (kind === 'policy') {
            collectRuleItem({
              text: invalidText,
              hasContinuation: isMultiLineListItem(item),
            }, currentSection, rules, malformedRules, options.rulePattern);
          } else {
            collectTrackingItem({
              text: invalidText,
              hasContinuation: isMultiLineListItem(item),
            }, currentSection, kind === 'feature' ? featureItems : acceptanceItems, kind === 'feature' ? malformedFeatureItems : malformedAcceptanceItems, kind === 'feature' ? options.featureItemPattern : options.acceptanceItemPattern, kind === 'feature' ? '功能项' : '验收项');
          }
          continue;
        }
        const checkboxItem = text.match(/^\[[ xX]\]\s+(feature|test|policy)\/.+$/);
        if (checkboxItem) {
          const kind = checkboxItem[1];
          if (kind === 'policy') {
            collectRuleItem({
              text,
              hasContinuation: isMultiLineListItem(item),
            }, currentSection, rules, malformedRules, options.rulePattern);
          } else {
            collectTrackingItem({
              text,
              hasContinuation: isMultiLineListItem(item),
            }, currentSection, kind === 'feature' ? featureItems : acceptanceItems, kind === 'feature' ? malformedFeatureItems : malformedAcceptanceItems, kind === 'feature' ? options.featureItemPattern : options.acceptanceItemPattern, kind === 'feature' ? '功能项' : '验收项');
          }
          continue;
        }
        if (/^feature\//.test(text)) {
          collectTrackingItem({
            text,
            hasContinuation: isMultiLineListItem(item),
          }, currentSection, featureItems, malformedFeatureItems, options.featureItemPattern, '功能项');
          continue;
        }
        if (/^test\//.test(text)) {
          collectTrackingItem({
            text,
            hasContinuation: isMultiLineListItem(item),
          }, currentSection, acceptanceItems, malformedAcceptanceItems, options.acceptanceItemPattern, '验收项');
          continue;
        }
        if (!/^policy\//.test(text)) continue;
        collectRuleItem({
          text,
          hasContinuation: isMultiLineListItem(item),
        }, currentSection, rules, malformedRules, options.rulePattern);
      }
    }
  }

  extractSectionBodies(markdown, sections);

  return {
    title: titleHeadings[0]?.text || '',
    titleCount: titleHeadings.length,
    documentTitleGuidanceText,
    documentTitleGuidanceHasLeadingBlank,
    documentTitleBodyText: titleHeadings.length > 0 ? extractH1BodyText(tokens, documentTitleGuidanceText !== undefined) : '',
    sections,
    rules,
    featureItems,
    acceptanceItems,
    malformedFeatureItems,
    malformedAcceptanceItems,
    malformedRules,
    invalidHeadings,
    nonBracketHeadings,
    bracketHeadings,
  };
}

/**
 * 提取 H1（documentTitle）后的正文 R 并 TRIM。
 */
function extractH1BodyText(tokens, hasGuidance) {
  const isHeading = (token, depth) => token.type === 'heading' && token.depth === depth
    && isAtxHeadingLine(getFirstLine(token.raw));
  const h1Index = tokens.findIndex((token) => isHeading(token, 1));
  if (h1Index === -1) return '';
  let end = h1Index + 1;
  while (end < tokens.length && !isHeading(tokens[end], 2)) end++;
  // 复用结构解析的真实 token，防止围栏或 HTML 注释中的假标题改变正文边界。
  const normalized = tokens.slice(h1Index + 1, end).map((token) => token.raw || '').join('');
  let pos = 0;

  if (hasGuidance) {
    while (pos < normalized.length) {
      const nl = normalized.indexOf('\n', pos);
      const line = nl === -1 ? normalized.slice(pos) : normalized.slice(pos, nl);
      if (!/^> /.test(line)) break;
      pos = (nl === -1) ? normalized.length : nl + 1;
    }
    while (pos < normalized.length && normalized[pos] === '\n') pos++;
  }

  let raw = normalized.slice(pos);
  raw = raw.replace(/^\n+/, '').replace(/\n+$/, '');
  return raw;
}

/**
 * 定位下一处行首 ATX 标题（避免正文/代码块内嵌 `` `## …` `` 被 indexOf 误判）。
 * @returns {number} 行首 `#` 的索引；未找到返回 -1
 */
function findNextLineStartHeading(normalized, level, displayTitle, fromIndex, beforeIndex = normalized.length) {
  const expected = `${'#'.repeat(level)} ${displayTitle}`;
  return findNextLineStartMatching(
    normalized,
    (line) => line === expected,
    fromIndex,
    beforeIndex,
  );
}

/** 下一处行首 `level` 级标题（任意文案），限于 [fromIndex, beforeIndex)。 */
function findNextLineStartHeadingLevel(normalized, level, fromIndex, beforeIndex = normalized.length) {
  const prefix = `${'#'.repeat(level)} `;
  return findNextLineStartMatching(
    normalized,
    (line) => line.startsWith(prefix),
    fromIndex,
    beforeIndex,
  );
}

/** 下一处行首「任意级（H1–H6）」标题，限于 [fromIndex, beforeIndex)；用于切「引言段」终点。 */
function findNextLineStartAnyHeading(normalized, fromIndex, beforeIndex = normalized.length) {
  return findNextLineStartMatching(
    normalized,
    (line) => /^#{1,6} /.test(line),
    fromIndex,
    beforeIndex,
  );
}

/** 行扫描：忽略 fenced code block 内的 heading-like 行。 */
function findNextLineStartMatching(normalized, matcher, fromIndex, beforeIndex = normalized.length) {
  let offset = 0;
  let inFence = false;
  for (const line of normalized.split('\n')) {
    if (offset >= beforeIndex) break;
    const fenceLine = line.trimStart();
    if (/^```/.test(fenceLine)) {
      inFence = !inFence;
    }
    if (!inFence && offset >= fromIndex && offset < beforeIndex && matcher(line)) {
      return offset;
    }
    offset += line.length + 1;
  }
  return -1;
}

/**
 * 从标题行结束位置 pos 起：跳过紧随的 guidance 引用块（`> ` 行）与其后的空行，
 * 返回正文 / 引言段的真实起点。供 H2 / H3 / 任意级子节切引言段复用。
 */
function skipGuidanceAndBlanks(normalized, pos) {
  let p = pos;
  while (p < normalized.length) {
    const nl = normalized.indexOf('\n', p);
    const line = nl === -1 ? normalized.slice(p) : normalized.slice(p, nl);
    if (!/^> /.test(line)) break;
    p = (nl === -1) ? normalized.length : nl + 1;
  }
  while (p < normalized.length && normalized[p] === '\n') p++;
  return p;
}

/** 截取 [start, end) 并去除首尾空行。 */
function trimBlock(normalized, start, end) {
  return normalized.slice(start, end).replace(/^\n+/, '').replace(/\n+$/, '');
}

/**
 * 切某标题行的「引言段」：本标题行（startIdx）→ 下一个任意级标题之前（限 boundEnd）。
 * 复用 skipGuidanceAndBlanks（跳 guidance + 空行）+ fence 感知的 findNextLineStartAnyHeading。
 */
function sliceLeadBody(normalized, startIdx, headingLineLen, boundEnd) {
  let pos = startIdx + headingLineLen;
  if (normalized[pos] === '\n') pos++;
  pos = skipGuidanceAndBlanks(normalized, pos);
  const nextHeading = findNextLineStartAnyHeading(normalized, pos, boundEnd);
  const leadEnd = nextHeading === -1 ? boundEnd : nextHeading;
  return trimBlock(normalized, pos, leadEnd);
}

/**
 * 递归收集某 H2 section 区间 [sectionBodyStart, sectionBodyEnd) 内全部 H3–H6 子节的扁平清单。
 * 每项 {path, depth, title, leadBodyText}：path 为各级标题 canonical id 以 `/` 拼接（按层级栈），
 * leadBodyText 仅含本子节引言段（本标题→下一个任意级标题前）。R1 递归切引言段，覆盖 H4–H6。
 * 清单含本节下「所有」子节（含契约已声明者）；由 DocumentGate 对照契约判定「模板未定义」者按 R2 计长。
 */
function collectFreeformSubsections(normalized, sectionBodyStart, sectionBodyEnd) {
  const items = [];
  const idStack = [];   // 形如 [{depth, id}] 维护祖先链以拼 path
  let offset = 0;
  let inFence = false;
  for (const line of normalized.split('\n')) {
    if (offset >= sectionBodyEnd) break;
    const fenceLine = line.trimStart();
    if (/^```/.test(fenceLine)) inFence = !inFence;
    const m = !inFence && offset >= sectionBodyStart && offset < sectionBodyEnd
      ? line.match(/^(#{3,6}) (.+)$/)
      : null;
    if (m) {
      const depth = m[1].length;
      const { canonical } = parseHeadingBracketSuffix(String(m[2]).trim());
      while (idStack.length > 0 && idStack[idStack.length - 1].depth >= depth) idStack.pop();
      idStack.push({ depth, id: canonical });
      items.push({
        path: idStack.map((x) => x.id).join('/'),
        depth,
        title: String(m[2]).trim(),
        leadBodyText: sliceLeadBody(normalized, offset, line.length, sectionBodyEnd),
      });
    }
    offset += line.length + 1;
  }
  return items;
}

/**
 * 从 raw markdown 中提取每个 H2 section 及其 H3 子节的正文 R 并 TRIM。
 */
function extractSectionBodies(markdown, sections) {
  const normalized = markdown.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let searchFrom = 0;

  for (const section of sections) {
    const displayTitle = String(section.title || '');
    const headingLine = `## ${displayTitle}`;
    const startIdx = findNextLineStartHeading(normalized, 2, displayTitle, searchFrom);
    if (startIdx === -1) { section.bodyText = ''; continue; }

    let pos = startIdx + headingLine.length;
    if (normalized[pos] === '\n') pos++;

    // 跳过 guidance 引用块与其后空行（复用 skipGuidanceAndBlanks）
    pos = skipGuidanceAndBlanks(normalized, pos);

    // 空正文：下一行直接以 ## 开头（无前置换行可供 indexOf('\n## ') 匹配）时，不得吞并下一节
    let end = normalized.length;
    const nextH2 = findNextLineStartHeadingLevel(normalized, 2, pos);
    if (nextH2 !== -1) end = nextH2;

    section.bodyText = trimBlock(normalized, pos, end);

    // 有固定子节的父节：单独切出「引言段」（## 正文起点到首个 ### 之前）供长度校验；引言可空
    if (Array.isArray(section.subsections) && section.subsections.length > 0) {
      const firstH3 = findNextLineStartHeadingLevel(normalized, 3, pos, end);
      const leadEnd = firstH3 === -1 ? end : firstH3;
      section.leadBodyText = trimBlock(normalized, pos, leadEnd);
    }

    // R1：递归收集本节下全部 H3–H6 子节引言段扁平清单（含 H4–H6）；保留既有 subsections / bodyText。
    section.freeformSubsections = collectFreeformSubsections(normalized, pos, end);

    extractSubsectionBodies(normalized, section, pos, end);
    searchFrom = end > startIdx ? end : startIdx + 1;
  }
}

function extractSubsectionBodies(normalized, section, sectionBodyStart, sectionBodyEnd) {
  const subs = section.subsections;
  if (!Array.isArray(subs) || subs.length === 0) return;

  let subSearchFrom = sectionBodyStart;

  for (let i = 0; i < subs.length; i++) {
    const sub = subs[i];
    const displayTitle = String(sub.title || '');
    const headingLine = `### ${displayTitle}`;
    const startIdx = findNextLineStartHeading(normalized, 3, displayTitle, subSearchFrom, sectionBodyEnd);
    if (startIdx === -1) { sub.bodyText = ''; continue; }

    let pos = startIdx + headingLine.length;
    if (normalized[pos] === '\n') pos++;

    pos = skipGuidanceAndBlanks(normalized, pos);

    let end = sectionBodyEnd;
    const nextH3 = findNextLineStartHeadingLevel(normalized, 3, pos, sectionBodyEnd);
    const nextH2 = findNextLineStartHeadingLevel(normalized, 2, pos, sectionBodyEnd);
    if (nextH3 !== -1 && nextH3 < end) end = nextH3;
    if (nextH2 !== -1 && nextH2 < end) end = nextH2;

    sub.bodyText = trimBlock(normalized, pos, end);
    subSearchFrom = end > startIdx ? end : startIdx + 1;
  }
}

/**
 * 从 heading token 之后的位置向前扫描：若紧随的显著 token 是 blockquote 则提取 guidance。
 * 若 heading 和 blockquote 之间有 space token（空行），记录 hasLeadingBlank。
 */
function lookAheadGuidance(tokens, headingIndex) {
  let j = headingIndex + 1;
  let hasLeadingBlank = false;
  while (j < tokens.length && tokens[j].type === 'space') {
    hasLeadingBlank = true;
    j++;
  }
  if (j >= tokens.length || tokens[j].type !== 'blockquote') return null;
  const text = extractGuidanceText(tokens[j]);
  if (text === null) return null;
  return { text, hasLeadingBlank };
}

async function getMarked() {
  if (!markedPromise) {
    const entry = path.join(__dirname, '..', '..', 'Vendor', 'marked', 'marked.esm.js');
    markedPromise = import(pathToFileURL(entry).href)
      .then((module) => module.marked)
      .catch((error) => {
        if (!isPkgDynamicImportError(error)) throw error;
        return loadMarkedFromVendoredEsm(entry);
      });
  }
  return markedPromise;
}

function isPkgDynamicImportError(error) {
  const message = String(error && error.message ? error.message : error || '');
  return Boolean(process.pkg) || message.includes('A dynamic import callback was not specified');
}

function loadMarkedFromVendoredEsm(entry) {
  const source = fs.readFileSync(entry, 'utf8');
  const body = source.replace(
    /export\{[\s\S]*?\};\s*(?:\/\/# sourceMappingURL=.*)?\s*$/,
    '',
  );
  if (body === source) {
    throw new Error('marked vendor loader: unable to locate ESM export block');
  }
  // pkg does not support runtime dynamic import from the snapshot. This keeps
  // using the vendored marked source while adapting its final export locally.
  const factory = new Function(`${body}\nreturn { marked: g };`);
  const loaded = factory();
  if (!loaded || typeof loaded.marked?.lexer !== 'function') {
    throw new Error('marked vendor loader: marked.lexer unavailable');
  }
  return loaded.marked;
}

function collectRuleItem(item, currentSection, rules, malformedRules, rulePattern) {
  const malformedReason = getMalformedRuleReason(item, currentSection);
  const match = item.text.match(rulePattern || /^policy\/([a-z][a-z0-9-]{0,63}):\s+(.+)$/);
  if (malformedReason || !match) {
    malformedRules.push({
      text: item.text,
      sectionTitle: currentSection?.title || '',
      reason: malformedReason || '规则项必须匹配 policy/<id>: 内容',
    });
    return;
  }

  rules.push({
    id: match[1],
    content: match[2].trim(),
    sectionTitle: currentSection.title,
  });
}

function collectTrackingItem(item, currentSection, items, malformedItems, pattern, label) {
  const malformedReason = getMalformedRuleReason(item, currentSection);
  const match = item.text.match(pattern || /^(?:feature|test)\/([a-z][a-z0-9-]{0,63}):\s*([a-z]+):\s+(.+)$/);
  if (malformedReason || !match) {
    malformedItems.push({
      text: item.text,
      sectionTitle: currentSection?.title || '',
      reason: malformedReason || `${label}格式不符合配置正则`,
    });
    return;
  }

  items.push({
    id: match[1],
    status: match[2],
    content: (match[3] || '').trim(),
    text: item.text,
    sectionTitle: currentSection.title,
    sectionId: currentSection.id || '',
    evidence: extractEvidence(item.text),
  });
}

function extractEvidence(text) {
  const evidence = {};
  for (const part of String(text || '').split(';').slice(1)) {
    const match = part.trim().match(/^([A-Za-z][A-Za-z0-9_-]*)=(.+)$/);
    if (match) evidence[match[1]] = match[2].trim();
  }
  return evidence;
}

function getMalformedRuleReason(item, currentSection) {
  if (!currentSection) return '规则项必须位于二级 section 内';
  if (item.hasContinuation) return '规则项不得换行续写';
  return '';
}

function isQuotedScalar(value) {
  return (value.startsWith('"') && value.endsWith('"'))
    || (value.startsWith("'") && value.endsWith("'"));
}

function isAtxHeadingLine(line) {
  return /^\s{0,3}#{1,6}\s+/.test(line);
}

function getFirstLine(raw) {
  return String(raw || '').split(/\r?\n/)[0] || '';
}

/**
 * 解析二级标题中与契约 `note` 对拍的尾部 **` [本地化说明]`**（非 Markdown 链接）。
 * @param {string} displayTitle marked 提取的标题文本（不含 `##`）
 * @returns {{ canonical: string, bracket: string | null }}
 */
function parseHeadingBracketSuffix(displayTitle) {
  const raw = String(displayTitle || '').trim();
  const m = raw.match(/\s+\[([^\]]*)\]\s*$/);
  if (!m) return { canonical: raw, bracket: null };
  const canonical = raw.slice(0, m.index).trim();
  return { canonical, bracket: m[1] };
}

function isPlainHeading(rawLine) {
  const match = rawLine.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
  if (!match) return false;
  let text = match[1].trim();
  if (/\{#[A-Za-z][A-Za-z0-9_-]*\}\s*$/.test(text)) return false;
  text = text.replace(/\s+\[[^\]]*\]\s*$/, '').trim();
  return !/(`|\[[^\]]+\](?:\([^)]+\))?|<[^>]+>|\*\*|__|\*[^*]+\*)/.test(text);
}

function normalizeHeadingText(text) {
  return {
    text: String(text || '').trim(),
  };
}

function getListItemText(item) {
  const token = (item.tokens || []).find((child) => child.type === 'text');
  return (token?.text || item.text || '').trim();
}

function isMultiLineListItem(item) {
  const raw = item.raw || '';
  return /\r?\n/.test(raw.trim());
}

module.exports = {
  getMarked,
  parseFrontMatter,
  parseMarkdownDocument,
  parseHeadingBracketSuffix,
  skipGuidanceAndBlanks,
};
