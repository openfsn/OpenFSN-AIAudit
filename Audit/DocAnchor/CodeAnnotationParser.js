// @aiep aiep-implementation-plan#feature/pr17-core
const AIEP_ANCHOR_SINGLE = /@aiep\s+([a-z0-9-]+)#(feature\/[a-z][a-z0-9-]{0,63}|policy\/[a-z][a-z0-9-]{0,63}|test\/[a-z][a-z0-9-]{0,63})/g;
const AIEP_ANCHOR_SHARED = /@aiep-shared\s+([a-z0-9-]+)/g;
const AIEP_ANCHOR_RUNTIME = /@aiep-runtime\s+([a-z0-9-]+)/g;

/**
 * §11.2: 跨语言注释前缀默认配置表。
 * 每个条目：{ line: string | string[], block: [string, string] }
 * line: 行注释前缀（字符串或多种写法）
 * block: [块注释起始, 块注释闭合]
 */
const DEFAULT_COMMENT_PREFIXES = [
  { line: '//', block: ['/*', '*/'] },          // JS/TS/Java/C/C++/Go/Rust/Swift/Kotlin
  { line: '#', block: null },                     // Python/Ruby/Shell/Perl/YAML
  { line: '--', block: ['/*', '*/'] },           // SQL/Lua/Haskell
  { line: '%', block: null },                     // Erlang/TeX
  { line: '///', block: ['/*', '*/'] },          // Rust doc / C# XML doc
  { block: ['<!--', '-->'] },                     // HTML/XML/Markdown
];

function extractCodeAnchors(content, options = {}) {
  const prefixes = Array.isArray(options.commentPrefixes) && options.commentPrefixes.length > 0
    ? options.commentPrefixes
    : DEFAULT_COMMENT_PREFIXES;
  const lines = String(content || '').split(/\r?\n/);
  const anchors = [];
  const invalidAnnotations = [];
  let inBlockComment = false;
  let blockClose = '';

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const lineNo = index + 1;
    const commentSegments = collectCommentSegments(line, inBlockComment, blockClose, prefixes);
    inBlockComment = commentSegments.nextInBlockComment;
    blockClose = commentSegments.nextBlockClose || '';
    for (const segment of commentSegments.items) {
      const parsed = parseSegment(segment.text, lineNo);
      anchors.push(...parsed.anchors);
      invalidAnnotations.push(...parsed.invalidAnnotations);
    }
  }

  return { anchors, invalidAnnotations };
}

function collectCommentSegments(line, inBlockComment, blockClose, prefixes) {
  const items = [];
  let cursor = 0;
  let blockMode = inBlockComment;
  let nextBlockClose = blockClose;
  const text = String(line || '');

  while (cursor < text.length) {
    if (blockMode) {
      const endTag = nextBlockClose || '*/';
      const end = text.indexOf(endTag, cursor);
      if (end < 0) {
        items.push({ text: text.slice(cursor) });
        cursor = text.length;
        break;
      }
      items.push({ text: text.slice(cursor, end) });
      cursor = end + endTag.length;
      blockMode = false;
      nextBlockClose = '';
      continue;
    }

    // 查找最早出现的注释起始符
    let earliestPos = -1;
    let earliestPrefix = null;
    let earliestType = null; // 'line' or 'block'

    for (const prefix of prefixes) {
      // 行注释
      const linePrefixes = Array.isArray(prefix.line) ? prefix.line : (prefix.line ? [prefix.line] : []);
      for (const lp of linePrefixes) {
        const pos = text.indexOf(lp, cursor);
        if (pos >= 0 && (earliestPos < 0 || pos < earliestPos)) {
          earliestPos = pos;
          earliestPrefix = lp;
          earliestType = 'line';
        }
      }
      // 块注释
      if (Array.isArray(prefix.block) && prefix.block.length >= 2) {
        const pos = text.indexOf(prefix.block[0], cursor);
        if (pos >= 0 && (earliestPos < 0 || pos < earliestPos)) {
          earliestPos = pos;
          earliestPrefix = prefix.block;
          earliestType = 'block';
        }
      }
    }

    if (earliestType === null) break;

    if (earliestType === 'line') {
      items.push({ text: text.slice(earliestPos + earliestPrefix.length) });
      break;
    }

    // block comment
    const [open, close] = earliestPrefix;
    const end = text.indexOf(close, earliestPos + open.length);
    if (end < 0) {
      items.push({ text: text.slice(earliestPos + open.length) });
      blockMode = true;
      nextBlockClose = close;
      break;
    }

    items.push({ text: text.slice(earliestPos + open.length, end) });
    cursor = end + close.length;
  }

  return {
    items,
    nextInBlockComment: blockMode,
    nextBlockClose: blockMode ? nextBlockClose : '',
  };
}

function parseSegment(text, line) {
  const segment = String(text || '');
  const anchors = [];
  const invalidAnnotations = [];
  let hasValidAnchor = false;

  // Single-role bindings (regex AIEP_ANCHOR_SINGLE).
  let match = AIEP_ANCHOR_SINGLE.exec(segment);
  while (match) {
    hasValidAnchor = true;
    anchors.push({
      docId: match[1],
      itemId: match[2].replace(/^(?:feature|test|policy)\//, ''),
      line,
      raw: match[0],
      type: 'single',
    });
    match = AIEP_ANCHOR_SINGLE.exec(segment);
  }
  AIEP_ANCHOR_SINGLE.lastIndex = 0;

  // Shared doc binding (regex AIEP_ANCHOR_SHARED).
  match = AIEP_ANCHOR_SHARED.exec(segment);
  while (match) {
    hasValidAnchor = true;
    anchors.push({
      docId: match[1],
      itemId: null,
      line,
      raw: match[0],
      type: 'shared',
    });
    match = AIEP_ANCHOR_SHARED.exec(segment);
  }
  AIEP_ANCHOR_SHARED.lastIndex = 0;

  // Runtime-scope tag (regex AIEP_ANCHOR_RUNTIME).
  match = AIEP_ANCHOR_RUNTIME.exec(segment);
  while (match) {
    hasValidAnchor = true;
    anchors.push({
      docId: null,
      itemId: match[1],
      line,
      raw: match[0],
      type: 'runtime',
    });
    match = AIEP_ANCHOR_RUNTIME.exec(segment);
  }
  AIEP_ANCHOR_RUNTIME.lastIndex = 0;

  // Legacy OFSL doc tag invalid; stray at-sign-a-i-e-p prose must not collide with matched anchors or shared/runtime tags.
  const hasOtherAiepFamily = /\b@aiep-shared\b|\b@aiep-runtime\b/.test(segment);
  if (
    (segment.includes('@ofsl-doc') || (/\B@aiep\b/.test(segment) && !hasOtherAiepFamily))
    && !hasValidAnchor
  ) {
    invalidAnnotations.push({
      line,
      raw: segment.trim(),
    });
  }

  return { anchors, invalidAnnotations };
}

module.exports = {
  DEFAULT_COMMENT_PREFIXES,
  extractCodeAnchors,
};
