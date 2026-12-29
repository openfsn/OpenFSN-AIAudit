// @aiep cross-project-audit-contract-improvement-plan#feature/scanner
function hasArrowBindingCollision(name, code) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const arrow of code.matchAll(/=>/gu)) {
    let end = arrow.index;
    while (/\s/u.test(code[end - 1] || '')) end -= 1;
    let start = end;
    if (code[end - 1] === ')') {
      let depth = 0;
      for (let index = end - 1; index >= 0; index -= 1) {
        if (code[index] === ')') depth += 1;
        else if (code[index] === '(' && --depth === 0) { start = index + 1; break; }
      }
      if (start === end) continue;
    } else {
      const parameter = code.slice(0, end).match(/[$\p{ID_Start}_][$\p{ID_Continue}\u200c\u200d$]*$/u);
      if (!parameter) continue;
      start = end - parameter[0].length;
    }
    if (new RegExp(`(?<![\\p{ID_Continue}\\u200c\\u200d$])${escaped}(?![\\p{ID_Continue}\\u200c\\u200d$])`, 'u').test(code.slice(start, end))) return true;
  }
  return false;
}

module.exports = { hasArrowBindingCollision };
