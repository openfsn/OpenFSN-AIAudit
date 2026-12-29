// @aiep random-security-classification-plan#feature/classification
const { maskJavaScriptStringsAndComments } = require('./JavaScriptSourceMask.js');

const defaultRandomnessPattern = {
  label: '非密码学随机源',
  pattern: /\bMath\.random\s*\(/,
};

const sensitiveNames = new Set([
  'password', 'passwd', 'passphrase', 'token', 'secret', 'nonce', 'csrf', 'otp',
  'sessionid', 'sessionkey', 'apikey', 'privatekey', 'accesstoken', 'refreshtoken',
  'resettoken', 'authtoken', 'verificationcode', 'authcode',
]);
const namePart = '[$_\\p{ID_Start}][$_\\u200c\\u200d\\p{ID_Continue}]*';
const assignmentPattern = new RegExp(`(?<![$.\\u200c\\u200d\\p{ID_Continue}])(${namePart}(?:\\s*\\.\\s*${namePart})*)\\s*=(?!=|>)`, 'gu');
const objectPropertyPattern = new RegExp(`(?<![$.\\u200c\\u200d\\p{ID_Continue}])(${namePart})\\s*:`, 'gu');
const randomCallPattern = /(?<![$.\u200c\u200d\p{ID_Continue}])Math\.random\s*\(/gu;
const rawRandomCallPattern = /\bMath\.random\s*\(/g;
const supportedCalls = new Set(['Math.random', 'Math.floor', 'Math.ceil', 'Math.round', 'Math.trunc', 'String', 'Number', 'parseInt']);
const supportedMethods = new Set(['toString', 'slice', 'substring', 'padStart', 'toFixed', 'toPrecision']);

function isSensitiveName(name) {
  return sensitiveNames.has(name.replace(/_/g, '').toLowerCase());
}

function previousNonSpace(text, index) {
  let previous = index - 1;
  while (previous >= 0 && /\s/u.test(text[previous])) previous -= 1;
  return previous;
}

function isObjectProperty(code, start) {
  const before = previousNonSpace(code, start);
  if (code[before] !== '{' && code[before] !== ',') return false;
  const stack = [];
  for (let index = 0; index <= before; index += 1) {
    const char = code[index];
    if ('([{'.includes(char)) stack.push({ char, index });
    else if (')]}'.includes(char)) {
      const expected = { ')': '(', ']': '[', '}': '{' }[char];
      if (stack.pop()?.char !== expected) return false;
    }
  }
  const container = stack.at(-1);
  if (!container || container.char !== '{') return false;
  const prefix = code.slice(0, container.index).trimEnd();
  return /(?:[=(:,\[]|\breturn)\s*$/u.test(prefix);
}

function expressionEnd(code, start) {
  const stack = [];
  for (let index = start; index < code.length; index += 1) {
    const char = code[index];
    if (char === '[' || char === '{') return -1;
    if (char === '(') stack.push(char);
    else if (char === ')') {
      if (stack.length === 0) return index;
      stack.pop();
    } else if (stack.length === 0 && (char === ';' || char === ',' || char === '}' || char === ']')) {
      return index;
    }
  }
  return stack.length === 0 ? code.length : -1;
}

function supportedExpression(expression) {
  if (/=>|\b(?:function|class|yield)\b/u.test(expression)) return false;
  const calls = /(?<![$\u200c\u200d\p{ID_Continue}])((?:[$\w]+\s*\.\s*)*[$\w]+)\s*\(/gu;
  for (const call of expression.matchAll(calls)) {
    const name = call[1].replace(/\s+/gu, '');
    const before = previousNonSpace(expression, call.index);
    if (expression[before] === '.' ? !supportedMethods.has(name) : !supportedCalls.has(name)) return false;
  }
  return true;
}

function directRandomOffsets(code, original, stringRanges) {
  const offsets = new Set();
  const targets = [];
  for (const match of code.matchAll(assignmentPattern)) {
    const before = previousNonSpace(code, match.index);
    if (before >= 0 && /[\]'+\-*/%&|^!?<>=]/u.test(code[before])) continue;
    if (code.slice(0, match.index).includes('/')) continue;
    if (/\b(?:const|let|var)\s*\{\s*$/u.test(code.slice(0, match.index))) continue;
    const name = match[1].split('.').at(-1).trim();
    if (isSensitiveName(name)) targets.push({ start: match.index, valueStart: match.index + match[0].length });
  }
  for (const match of code.matchAll(objectPropertyPattern)) {
    if (isSensitiveName(match[1]) && isObjectProperty(code, match.index)) {
      targets.push({ start: match.index, valueStart: match.index + match[0].length });
    }
  }
  for (const range of stringRanges) {
    const literal = original.slice(range.start, range.end);
    const match = /^(['"])([$A-Z_a-z][$\w]*)\1$/u.exec(literal);
    if (!match || !isSensitiveName(match[2]) || !isObjectProperty(code, range.start)) continue;
    const after = code.slice(range.end).match(/^\s*:/u);
    if (after) targets.push({ start: range.start, valueStart: range.end + after[0].length });
  }
  for (const target of targets) {
    if (code.slice(0, target.start).includes('/')) continue;
    const end = expressionEnd(code, target.valueStart);
    if (end < 0) continue;
    const expression = code.slice(target.valueStart, end);
    if (!supportedExpression(expression)) continue;
    for (const match of expression.matchAll(randomCallPattern)) offsets.add(target.valueStart + match.index);
  }
  return offsets;
}

function sourceLines(snapshot) {
  const ranges = [];
  const masked = maskJavaScriptStringsAndComments(snapshot.text, (start, end) => ranges.push({ start, end }),
    { opaqueTemplates: true });
  const lines = [];
  let start = 0;
  let rangeIndex = 0;
  const rawLines = snapshot.text.split('\n');
  const codeLines = masked.split('\n');
  for (let index = 0; index < rawLines.length; index += 1) {
    const raw = rawLines[index].replace(/\r$/u, '');
    const code = codeLines[index].slice(0, raw.length);
    while (rangeIndex < ranges.length && ranges[rangeIndex].end <= start) rangeIndex += 1;
    const localRanges = [];
    for (let next = rangeIndex; next < ranges.length && ranges[next].start < start + raw.length; next += 1) {
      const range = ranges[next];
      if (range.start >= start && range.end <= start + raw.length) {
        localRanges.push({ start: range.start - start, end: range.end - start });
      }
    }
    lines.push({
      raw,
      source: snapshot.source,
      line: index + 1,
      directOffsets: !raw.includes('Math.random')
        ? new Set() : directRandomOffsets(code, raw, localRanges),
    });
    start += rawLines[index].length + 1;
  }
  return lines;
}

function classifyRandomness(changedText, snapshots, filePath) {
  const linesByText = new Map();
  for (const line of snapshots.flatMap(sourceLines)) {
    if (!linesByText.has(line.raw)) linesByText.set(line.raw, []);
    linesByText.get(line.raw).push(line);
  }
  const result = { sensitive: [], unknown: [] };
  if ([...changedText.matchAll(rawRandomCallPattern)].some((match) => /[\r\n]/u.test(match[0]))) {
    result.hasUnknown = true;
  }
  for (const raw of new Set(changedText.split(/\r?\n/u))) {
    for (const match of raw.matchAll(rawRandomCallPattern)) {
      const matches = linesByText.get(raw) || [];
      const direct = matches.length > 0 && snapshots.every((snapshot) => snapshot.available !== false)
        && matches.every((line) => line.directOffsets.has(match.index));
      const locations = matches.length === 1
        ? matches.map((line) => ({ path: filePath, source: line.source, line: line.line })) : [];
      result[direct ? 'sensitive' : 'unknown'].push(...locations);
      if (!direct) result.hasUnknown = true;
      else result.hasSensitive = true;
    }
  }
  return result;
}

module.exports = { classifyRandomness, defaultRandomnessPattern };
