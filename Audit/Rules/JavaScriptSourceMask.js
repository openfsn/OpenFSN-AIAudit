// @aiep random-security-classification-plan#feature/classification
function maskJavaScriptStringsAndComments(source, onString = null, options = {}) {
  const chars = source.split('');
  let quote = '';
  let quoteStart = -1;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  const templates = [];
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index];
    const next = chars[index + 1];
    const template = templates.at(-1);
    if (template?.mode === 'text') {
      if (char !== '\n' && char !== '\r') chars[index] = ' ';
      if (template.escaped) template.escaped = false;
      else if (char === '\\') template.escaped = true;
      else if (char === '`') templates.pop();
      else if (char === '$' && next === '{') {
        chars[index + 1] = ' ';
        index += 1;
        template.mode = 'expression';
        template.depth = 1;
        template.expressionStart = index + 1;
      }
      continue;
    }
    if (lineComment) {
      if (char === '\n') lineComment = false;
      else chars[index] = ' ';
    } else if (blockComment) {
      if (char === '*' && next === '/') { chars[index] = ' '; chars[index + 1] = ' '; index += 1; blockComment = false; }
      else if (char !== '\n' && char !== '\r') chars[index] = ' ';
    } else if (quote) {
      if (char !== '\n' && char !== '\r') chars[index] = ' ';
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) {
        if (quote !== '`' && !template) onString?.(quoteStart, index + 1);
        quote = '';
      }
    } else if (char === '/' && next === '/') { chars[index] = ' '; chars[index + 1] = ' '; index += 1; lineComment = true; }
    else if (char === '/' && next === '*') { chars[index] = ' '; chars[index + 1] = ' '; index += 1; blockComment = true; }
    else if (char === '/' && (isJavaScriptRegexStart(source, index)
      || (template && templateSlashContext(source, template.expressionStart, index) === true))) {
      chars[index] = ' ';
      let inCharacterClass = false;
      let regexEscaped = false;
      for (index += 1; index < chars.length; index += 1) {
        const regexChar = chars[index];
        if (regexChar !== '\n' && regexChar !== '\r') chars[index] = ' ';
        if (regexEscaped) { regexEscaped = false; continue; }
        if (regexChar === '\\') { regexEscaped = true; continue; }
        if (regexChar === '[') { inCharacterClass = true; continue; }
        if (regexChar === ']') { inCharacterClass = false; continue; }
        if (regexChar === '/' && !inCharacterClass) {
          while (index + 1 < chars.length && /[A-Za-z]/u.test(source[index + 1])) {
            index += 1;
            chars[index] = ' ';
          }
          break;
        }
        if (regexChar === '\n' || regexChar === '\r') break;
      }
    }
    else if (char === '/' && template && templateSlashContext(source, template.expressionStart, index) === null) {
      for (let rest = index; rest < chars.length; rest += 1) {
        if (chars[rest] !== '\n' && chars[rest] !== '\r') chars[rest] = ' ';
      }
      break;
    }
    else if (char === '`' && options.opaqueTemplates === true) {
      chars[index] = ' ';
      templates.push({ mode: 'text', escaped: false, depth: 0 });
    }
    else if (char === "'" || char === '"' || char === '`') { quote = char; quoteStart = index; chars[index] = ' '; }
    else if (template) {
      if (char !== '\n' && char !== '\r') chars[index] = ' ';
      if (char === '{') template.depth += 1;
      else if (char === '}' && --template.depth === 0) template.mode = 'text';
    }
  }
  return chars.join('');
}

function isJavaScriptRegexStart(source, index) {
  let previous = index - 1;
  while (previous >= 0 && /\s/u.test(source[previous])) previous -= 1;
  if (previous < 0 || '([{,:;=!?&|+-*%^~<>'.includes(source[previous])) return true;
  const keyword = source.slice(0, index).match(/([A-Za-z_$][\w$]*)\s*$/u)?.[1];
  return ['await', 'case', 'delete', 'else', 'in', 'instanceof', 'return', 'throw', 'typeof', 'void', 'yield'].includes(keyword);
}

function templateSlashContext(source, start, end) {
  let previous = end - 1;
  while (previous >= start && /\s/u.test(source[previous])) previous -= 1;
  if (previous < start || !')}/'.includes(source[previous])) return false;
  const code = maskJavaScriptStringsAndComments(source.slice(start, end), null, { opaqueTemplates: true }).trimEnd();
  const closer = code.at(-1);
  if (closer !== ')' && closer !== '}') return false;
  const opener = closer === ')' ? '(' : '{';
  let depth = 0;
  let opening = -1;
  for (let index = code.length - 1; index >= 0; index -= 1) {
    if (code[index] === closer) depth += 1;
    else if (code[index] === opener && --depth === 0) { opening = index; break; }
  }
  if (opening < 0) return null;
  const before = code.slice(0, opening).trimEnd();
  if (closer === ')') {
    return /(?:^|[^$.\w])(?:if|while|for|with|switch|catch)(?:\s+await)?$/u.test(before);
  }
  if (!before || /(?:[=(:,\[?]|\breturn)$/u.test(before)) return false;
  if (/(?:\)|=>|[;{]|\b(?:else|try|finally|do))$/u.test(before)) return true;
  return null;
}

module.exports = { maskJavaScriptStringsAndComments };
