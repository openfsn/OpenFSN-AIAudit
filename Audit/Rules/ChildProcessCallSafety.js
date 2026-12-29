// @aiep ofsui-acceptance-capacity-security-fix-plan#feature/security-precision
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { hasArrowBindingCollision } = require('./ChildProcessBindingScope.js');
const { maskJavaScriptStringsAndComments } = require('./JavaScriptSourceMask.js');

// 仅对固定 Node 入口与 shell:false 调用提供精确豁免。

function hasOnlyDataChildProcessNames(content, pattern, source, sourcePath) {
  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(sourcePath || '')) return false;
  return [content, source].every((input) => hasOnlyDataNames(String(input || ''), pattern));
}

function hasOnlyDataNames(text, pattern) {
  const strings = new Map();
  const code = maskJavaScriptStringsAndComments(text, (start, end) => strings.set(start, end));
  if (/\brequire\b|\bimport\s*\(|\]\s*(?:\?\.)?\s*\(/u.test(code)) return false;
  const matches = regexMatchRanges(pattern, text);
  return matches !== null && matches.length > 0 && matches.every(({ start, end }) => {
    if (!/^(?:spawnSync|execSync|execFileSync)$/.test(text.slice(start, end))) return false;
    // 只接受完整普通引号字面量；注释、正则和模板内容不能充作证明。
    if (strings.get(start - 1) !== end + 1) return false;
    let before = code.slice(0, start - 1).trimEnd();
    let next = skipWhitespace(code, end + 1);
    while (before.endsWith('(') && code[next] === ')') {
      before = before.slice(0, -1).trimEnd();
      next = skipWhitespace(code, next + 1);
    }
    const after = code[next];
    if (after === ':' || after === '(') return false;
    if (/(?:\b(?:require|import)\s*(?:\?\.)?\(\s*|\b(?:import|from)\s*)$/u.test(before)) return false;
    let depth = 0;
    for (let index = before.length - 1; index >= 0; index -= 1) {
      if (before[index] === ']') depth += 1;
      if (before[index] !== '[') continue;
      if (depth > 0) { depth -= 1; continue; }
      const prefix = before.slice(0, index).trimEnd();
      if (prefix && !/[=(:,\[!&|?;]$/u.test(prefix)) return false;
    }
    return true;
  });
}

function hasOnlyFixedShellFalseChildProcessCalls(content, pattern, currentSource = content, sourceContext = {}) {
  const text = String(content);
  const source = String(currentSource || '');
  if (!source) return false;
  const proof = createStaticSourceProof(source, sourceContext);
  const code = maskJavaScriptStringsAndComments(text);
  const sourceCode = maskJavaScriptStringsAndComments(source);
  const imports = findFixedSpawnSyncImports(source, sourceCode);
  if (imports.length !== 1) return false;
  const sourceImport = source.slice(imports[0].start, imports[0].end);
  const sourceWithoutImport = `${sourceCode.slice(0, imports[0].start)} ${sourceCode.slice(imports[0].end)}`;
  if (hasBindingCollision('spawnSync', sourceWithoutImport)) return false;
  if (/^\s*const\b/u.test(sourceImport) && hasBindingCollision('require', sourceWithoutImport)) return false;
  // 全局 process 被替换后，execPath 不再能证明启动的是当前 Node。
  if (hasBindingCollision('process', sourceCode) || hasProcessMutation(sourceCode)
    || hasGlobalProcessMutation(source, sourceCode)) return false;

  const changedImports = findFixedSpawnSyncImports(text, code);
  if (changedImports.length > 1 || changedImports.some((range) => {
    return text.slice(range.start, range.end).replace(/\s+/g, '') !== sourceImport.replace(/\s+/g, '');
  })) return false;

  const safeRanges = [...changedImports];
  let callCount = 0;
  for (const occurrence of findJavaScriptIdentifiers(code, 'spawnSync')) {
    if (isInsideRange(occurrence, changedImports)) continue;
    if (previousCodeCharacter(code, occurrence.start) === '.') return false;
    const open = skipWhitespace(code, occurrence.end);
    if (code[open] !== '(') return false;
    const end = findClosingParenthesis(text, open);
    if (end < 0 || !isFixedSafeSpawnSyncCall(text.slice(open + 1, end), source, proof)) return false;
    safeRanges.push({ start: occurrence.start, end: end + 1 });
    callCount += 1;
  }
  if (callCount === 0) return false;

  const hazards = /(?<![\p{ID_Continue}\u200c\u200d$])(?:child_process|execSync|execFileSync|exec|spawnSync|spawn|fork)(?![\p{ID_Continue}\u200c\u200d$])/gu;
  for (const name of ['child_process', 'execSync', 'execFileSync', 'exec', 'spawnSync', 'spawn', 'fork']) {
    for (const occurrence of findJavaScriptIdentifiers(code, name)) {
      if (!isInsideRange(occurrence, safeRanges)) return false;
    }
  }
  for (const occurrence of findJavaScriptIdentifiers(code, 'process')) {
    if (!isInsideRange(occurrence, safeRanges) && !isReadOnlyProcessAccess(code, occurrence)) return false;
  }
  const matches = regexMatchRanges(pattern, text);
  return matches !== null && matches.length > 0 && matches.every((match) => isInsideRange(match, safeRanges))
    && !hazards.test(removeSafeRanges(code, safeRanges));
}

function findFixedSpawnSyncImports(text, code) {
  const importPattern = /(?:const\s*\{\s*spawnSync\s*\}\s*=\s*require\s*\(\s*(['"])(?:node:)?child_process\1\s*\)|import\s*\{\s*spawnSync\s*\}\s*from\s*(['"])(?:node:)?child_process\2)\s*;?/g;
  return [...text.matchAll(importPattern)]
    .filter((match) => code.slice(match.index, match.index + match[0].length).includes('spawnSync'))
    .map((match) => ({ start: match.index, end: match.index + match[0].length }));
}

function isFixedSafeSpawnSyncCall(source, wholeSource, proof) {
  const args = splitTopLevel(source);
  if (!args || args.length !== 3 || args[0].trim() !== 'process.execPath') return false;
  const argv = args[1].trim();
  if (!argv.startsWith('[') || !argv.endsWith(']')) return false;
  const values = splitTopLevel(argv.slice(1, -1));
  if (!values?.length || !isFixedNodeScriptEntry(values[0], wholeSource, proof)) return false;
  if (!values.slice(1).every(isSafeChildApplicationArgument)) return false;

  const options = args[2].trim();
  if (!options.startsWith('{') || !options.endsWith('}')) return false;
  const fields = splitTopLevel(options.slice(1, -1));
  if (!fields?.length) return false;
  const names = new Set();
  let hasShellFalse = false;
  for (const field of fields) {
    const property = splitObjectProperty(field);
    if (!property || names.has(property.name)) return false;
    names.add(property.name);
    const value = property.value;
    if (property.name === 'shell') {
      if (value !== 'false') return false;
      hasShellFalse = true;
    } else if (property.name === 'cwd') {
      if (!isFixedPathExpression(value, wholeSource, proof)) return false;
    } else if (property.name === 'encoding') {
      if (!isStaticString(value)) return false;
    } else if (property.name === 'timeout' || property.name === 'maxBuffer') {
      if (!isPositiveIntegerExpression(value)) return false;
    } else if (property.name === 'windowsHide') {
      if (value !== 'true' && value !== 'false') return false;
    } else if (property.name === 'env') {
      if (!isFixedChildEnvironment(value)) return false;
    } else if (property.name === 'stdio') {
      if (!/^['"](?:pipe|inherit|ignore)['"]$/.test(value)) return false;
    } else {
      return false;
    }
  }
  return hasShellFalse;
}

function isFixedNodeScriptEntry(value, source, proof, seen = new Set()) {
  const expression = value.trim();
  const literal = decodeStaticStringLiteral(expression);
  if (literal !== null) return isNodeScriptPath(literal);
  const initializer = getFixedConstInitializer(expression, source);
  if (initializer === null) {
    const importedValue = getImportedStaticPathValue(expression, source, proof.sourcePath, proof, 0, seen);
    return importedValue !== null && isNodeScriptPath(importedValue);
  }
  if (initializer === null || seen.has(expression)) return false;
  seen.add(expression);
  const fixedPath = getFixedPathValue(initializer, source, seen, proof.sourcePath, proof, 0);
  return fixedPath !== null && isNodeScriptPath(fixedPath);
}

function isFixedPathExpression(value, source, proof, seen = new Set()) {
  return getFixedPathValue(value, source, seen, proof.sourcePath, proof, 0) !== null;
}

function getFixedPathValue(value, source, seen = new Set(), sourcePath = null, proof = null, depth = 0) {
  const expression = value.trim();
  const literal = decodeStaticStringLiteral(expression);
  if (literal !== null) return literal;
  if (/^(?:__dirname|import\.meta\.dirname)$/.test(expression)) {
    return sourcePath ? path.dirname(sourcePath) : path.resolve('__aiaudit_static_directory__');
  }

  const initializer = getFixedConstInitializer(expression, source);
  if (initializer !== null) {
    const bindingKey = `${sourcePath || '<source>'}:${expression}`;
    if (seen.has(bindingKey)) return null;
    seen.add(bindingKey);
    return getFixedPathValue(initializer, source, seen, sourcePath, proof, depth);
  }
  if (proof && sourcePath) {
    const importedValue = getImportedStaticPathValue(expression, source, sourcePath, proof, depth, seen);
    if (importedValue !== null) return importedValue;
  }

  const call = expression.match(/^(resolve|join|dirname)\s*\(([\s\S]*)\)$/);
  if (call && hasUnshadowedNamedImport(source, 'node:path', call[1])) {
    const parts = splitTopLevel(call[2]);
    if (!parts || (call[1] === 'dirname' ? parts.length !== 1 : parts.length < 2)) return null;
    const values = parts.map((part) => getFixedPathValue(part, source, seen, sourcePath, proof, depth));
    if (values.some((part) => part === null)) return null;
    try {
      if (call[1] === 'dirname') return path.dirname(values[0]);
      return call[1] === 'resolve' ? path.resolve(...values) : path.join(...values);
    } catch {
      return null;
    }
  }

  const url = expression.match(/^fileURLToPath\s*\(\s*new\s+URL\s*\(([\s\S]*)\)\s*\)$/);
  if (url && hasUnshadowedNamedImport(source, 'node:url', 'fileURLToPath')) {
    const parts = splitTopLevel(url[1]);
    if (!parts || parts.length !== 2 || parts[1].trim() !== 'import.meta.url') return null;
    const urlText = decodeStaticStringLiteral(parts[0]);
    if (urlText === null) return null;
    try {
      return fileURLToPath(new URL(urlText, 'file:///aiaudit-source.mjs'));
    } catch {
      return null;
    }
  }
  if (expression === 'fileURLToPath(import.meta.url)'
    && sourcePath && hasUnshadowedNamedImport(source, 'node:url', 'fileURLToPath')) return sourcePath;
  return null;
}

function createStaticSourceProof(source, sourceContext) {
  const root = typeof sourceContext.root === 'string' ? path.resolve(sourceContext.root) : null;
  const sourcePath = typeof sourceContext.sourcePath === 'string' ? path.resolve(sourceContext.sourcePath) : null;
  return {
    root,
    sourcePath,
    readSource: typeof sourceContext.readSource === 'function' ? sourceContext.readSource : null,
    modules: new Map(),
    activeExports: new Set(),
    totalBytes: 0,
    maxDepth: 3,
    maxFiles: 4,
    maxBytes: 32768,
    currentSource: source,
  };
}

function getImportedStaticPathValue(localName, source, sourcePath, proof, depth, seen) {
  if (!/^[A-Za-z_$][\w$]*$/u.test(localName) || depth >= proof.maxDepth) return null;
  const binding = findNamedImportBinding(source, localName);
  if (!binding || binding.moduleName.startsWith('node:') || !binding.moduleName.startsWith('.')) return null;
  const target = resolveStaticModulePath(sourcePath, binding.moduleName, proof);
  return target ? getStaticExportPathValue(target, binding.importedName, proof, depth + 1, seen) : null;
}

function getStaticExportPathValue(modulePath, exportName, proof, depth, seen) {
  if (depth > proof.maxDepth || !/^[A-Za-z_$][\w$]*$/u.test(exportName)) return null;
  const activeKey = `${modulePath}\0${exportName}`;
  if (proof.activeExports.has(activeKey)) return null;
  proof.activeExports.add(activeKey);
  try {
    const source = loadStaticModule(modulePath, proof);
    if (source === null || !isSafeStaticProviderModule(source, modulePath, exportName, proof)) return null;
    const code = maskJavaScriptStringsAndComments(source);
    if (/\bexport\s*\*/u.test(code)) return null;
    const candidates = findStaticExportCandidates(source, code, exportName);
    if (candidates.length !== 1) return null;
    const candidate = candidates[0];
    if (candidate.kind === 'declaration') {
      const initializer = getFixedConstInitializer(exportName, source, true);
      return initializer === null
        ? null
        : getFixedPathValue(initializer, source, seen, modulePath, proof, depth);
    }
    const target = candidate.moduleName
      ? resolveStaticModulePath(modulePath, candidate.moduleName, proof)
      : null;
    if (candidate.moduleName) {
      return target ? getStaticExportPathValue(target, candidate.importedName, proof, depth + 1, seen) : null;
    }
    return getFixedPathValue(candidate.localName, source, seen, modulePath, proof, depth);
  } finally {
    proof.activeExports.delete(activeKey);
  }
}

function isSafeStaticProviderModule(source, modulePath, expectedExport, proof) {
  // 静态路径证明仍会触发模块顶层代码，provider 只接受声明与可静态求值的路径初始化。
  const code = maskJavaScriptStringsAndComments(source);
  const relativeImports = [];
  const referencedBindings = new Set();
  const declarationRanges = [];
  let index = 0;
  while (index < source.length) {
    index = skipStaticProviderTrivia(source, index);
    if (index >= source.length) break;
    if (code[index] === ';') { index += 1; continue; }
    const remaining = source.slice(index);
    let match = remaining.match(/^import\s*\{([^{}]+)\}\s*from\s*(['"])([^'"\r\n]+)\2\s*;/u);
    if (match) {
      const moduleName = decodeStaticStringLiteral(`${match[2]}${match[3]}${match[2]}`);
      const bindings = parseStaticProviderImports(match[1]);
      if (!moduleName || !bindings?.length) return false;
      if (['node:fs', 'node:path', 'node:url'].includes(moduleName)) {
        index += match[0].length;
        continue;
      }
      if (!moduleName.startsWith('.') || !resolveStaticModulePath(modulePath, moduleName, proof)) return false;
      relativeImports.push(...bindings.map((binding) => binding.localName));
      index += match[0].length;
      continue;
    }

    match = remaining.match(/^export\s*\{([^{}]+)\}\s*from\s*(['"])([^'"\r\n]+)\2\s*;/u);
    if (match) {
      const bindings = parseExportBindings(match[1]);
      if (!bindings || bindings.length !== 1 || bindings[0].exportedName !== expectedExport
        || !resolveStaticModulePath(modulePath, match[3], proof)) return false;
      index += match[0].length;
      continue;
    }

    match = remaining.match(/^export\s*\{([^{}]+)\}\s*;/u);
    if (match) {
      const bindings = parseExportBindings(match[1]);
      if (!bindings) return false;
      for (const binding of bindings) {
        if (binding.exportedName === expectedExport) referencedBindings.add(binding.localName);
      }
      index += match[0].length;
      continue;
    }

    const declaration = getStaticProviderDeclaration(code, index);
    if (declaration) {
      if (declaration.kind === 'path') {
        const expression = source.slice(declaration.expressionStart, declaration.expressionEnd).trim();
        if (getFixedPathValue(expression, source, new Set(), modulePath, proof, 0) === null) return false;
        const expressionCode = code.slice(declaration.expressionStart, declaration.expressionEnd);
        for (const name of expressionCode.match(/[A-Za-z_$][\w$]*/gu) || []) referencedBindings.add(name);
      } else {
        declarationRanges.push({ start: index, end: declaration.end });
      }
      index = declaration.end;
      continue;
    }
    return false;
  }

  const topLevelSource = removeSafeRanges(source, declarationRanges);
  const topLevelCode = removeSafeRanges(code, declarationRanges);
  if (hasProcessMutation(topLevelCode) || hasGlobalProcessMutation(topLevelSource, topLevelCode)) return false;
  return relativeImports.every((name) => referencedBindings.has(name));
}

function parseStaticProviderImports(source) {
  const fields = splitTopLevel(source);
  if (!fields?.length) return null;
  const bindings = [];
  for (const field of fields) {
    const match = field.match(/^([$A-Z_a-z][$\w]*)(?:\s+as\s+([$A-Z_a-z][$\w]*))?$/u);
    if (!match) return null;
    bindings.push({ localName: match[2] || match[1] });
  }
  return bindings;
}

function getStaticProviderDeclaration(code, index) {
  const remaining = code.slice(index);
  let match = remaining.match(/^(?:export\s+)?(?:async\s+)?function\s*\*?\s+[$A-Z_a-z][$\w]*\s*\(/u);
  if (match) {
    const open = index + match[0].lastIndexOf('(');
    const parametersEnd = findMatchingDelimiter(code, open, '(', ')');
    const bodyOpen = parametersEnd < 0 ? -1 : skipWhitespace(code, parametersEnd + 1);
    if (bodyOpen < 0 || code[bodyOpen] !== '{') return null;
    const bodyEnd = findMatchingDelimiter(code, bodyOpen, '{', '}');
    return bodyEnd < 0 ? null : { kind: 'declaration', end: bodyEnd + 1 };
  }

  match = remaining.match(/^(?:export\s+)?class\s+[$A-Z_a-z][$\w]*\s*\{/u);
  if (match) {
    const bodyOpen = index + match[0].lastIndexOf('{');
    const bodyEnd = findMatchingDelimiter(code, bodyOpen, '{', '}');
    if (bodyEnd < 0 || !isSafeStaticProviderClassBody(code, bodyOpen + 1, bodyEnd)) return null;
    return { kind: 'declaration', end: bodyEnd + 1 };
  }

  match = remaining.match(/^(?:export\s+)?const\s+[$A-Z_a-z][$\w]*\s*=/u);
  if (!match) return null;
  const expressionStart = index + match[0].length;
  const semicolon = findStaticProviderSemicolon(code, expressionStart);
  return semicolon < 0 ? null : { kind: 'path', expressionStart, expressionEnd: semicolon, end: semicolon + 1 };
}

function isSafeStaticProviderClassBody(code, start, end) {
  let index = start;
  while (index < end) {
    index = skipWhitespace(code, index);
    if (index >= end) return true;
    if (code[index] === ';') { index += 1; continue; }
    const member = code.slice(index, end).match(/^(?:(?:static|async|get|set)\s+|\*\s*)*[$A-Z_a-z][$\w]*\s*\(/u);
    if (!member) return false;
    const open = index + member[0].lastIndexOf('(');
    const parametersEnd = findMatchingDelimiter(code, open, '(', ')');
    const bodyOpen = parametersEnd < 0 ? -1 : skipWhitespace(code, parametersEnd + 1);
    if (bodyOpen < 0 || code[bodyOpen] !== '{') return false;
    const bodyEnd = findMatchingDelimiter(code, bodyOpen, '{', '}');
    if (bodyEnd < 0 || bodyEnd > end) return false;
    index = bodyEnd + 1;
  }
  return true;
}

function findStaticProviderSemicolon(code, start) {
  let parentheses = 0;
  let brackets = 0;
  let braces = 0;
  for (let index = start; index < code.length; index += 1) {
    const char = code[index];
    if (char === '(') parentheses += 1;
    else if (char === ')') parentheses -= 1;
    else if (char === '[') brackets += 1;
    else if (char === ']') brackets -= 1;
    else if (char === '{') braces += 1;
    else if (char === '}') braces -= 1;
    else if (char === ';' && parentheses === 0 && brackets === 0 && braces === 0) return index;
    if (parentheses < 0 || brackets < 0 || braces < 0) return -1;
  }
  return -1;
}

function findMatchingDelimiter(source, open, opener, closer) {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === opener) depth += 1;
    else if (source[index] === closer && --depth === 0) return index;
  }
  return -1;
}

function skipStaticProviderTrivia(source, index) {
  let next = index;
  while (next < source.length) {
    if (/\s/u.test(source[next])) { next += 1; continue; }
    if (source.startsWith('//', next)) {
      const lineEnd = source.indexOf('\n', next + 2);
      next = lineEnd < 0 ? source.length : lineEnd + 1;
      continue;
    }
    if (source.startsWith('/*', next)) {
      const commentEnd = source.indexOf('*/', next + 2);
      next = commentEnd < 0 ? source.length : commentEnd + 2;
      continue;
    }
    break;
  }
  return next;
}

function findStaticExportCandidates(source, code, exportName) {
  const escaped = exportName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const candidates = [];
  const declaration = new RegExp(`\\bexport\\s+const\\s+${escaped}\\s*=`, 'gu');
  for (const match of source.matchAll(declaration)) {
    if (code.slice(match.index, match.index + match[0].length).includes('export')) candidates.push({ kind: 'declaration' });
  }
  const listPattern = /\bexport\s*\{([^}]+)\}\s*(?:from\s*(['"])([^'"]+)\2)?\s*;?/gu;
  for (const match of source.matchAll(listPattern)) {
    if (!code.slice(match.index, match.index + match[0].length).includes('export')) continue;
    const bindings = parseExportBindings(match[1]);
    if (!bindings) return [];
    for (const binding of bindings) {
      if (binding.exportedName === exportName) candidates.push({
        kind: 'binding',
        localName: binding.localName,
        importedName: binding.localName,
        moduleName: match[3] || null,
      });
    }
  }
  return candidates;
}

function parseExportBindings(source) {
  const fields = splitTopLevel(source);
  if (!fields?.length) return null;
  const bindings = [];
  for (const field of fields) {
    const match = field.match(/^([$A-Z_a-z][$\w]*)(?:\s+as\s+([$A-Z_a-z][$\w]*))?$/u);
    if (!match) return null;
    bindings.push({ localName: match[1], exportedName: match[2] || match[1] });
  }
  return bindings;
}

function findNamedImportBinding(source, localName, expectedModuleName = null) {
  const code = maskJavaScriptStringsAndComments(source);
  const pattern = /\bimport\s*\{([^}]+)\}\s*from\s*(['"])([^'"]+)\2\s*;?/gu;
  const matches = [];
  for (const match of source.matchAll(pattern)) {
    if (!code.slice(match.index, match.index + match[0].length).includes('import')) continue;
    const moduleName = decodeStaticStringLiteral(`${match[2]}${match[3]}${match[2]}`);
    if (moduleName === null || (expectedModuleName && moduleName !== expectedModuleName)) continue;
    const fields = splitTopLevel(match[1]);
    if (!fields) return null;
    for (const field of fields) {
      const binding = field.match(/^([$A-Z_a-z][$\w]*)(?:\s+as\s+([$A-Z_a-z][$\w]*))?$/u);
      if (!binding) return null;
      const importedName = binding[1];
      const importedLocalName = binding[2] || binding[1];
      if (importedLocalName === localName) matches.push({ importedName, localName: importedLocalName, moduleName, start: match.index, end: match.index + match[0].length });
    }
  }
  if (matches.length !== 1) return null;
  const binding = matches[0];
  const rest = `${code.slice(0, binding.start)} ${code.slice(binding.end)}`;
  return hasBindingCollision(localName, rest) ? null : binding;
}

function resolveStaticModulePath(importerPath, specifier, proof) {
  if (!importerPath || !proof.root || !proof.readSource || !/^\.\.?\//u.test(specifier)
    || !/\.(?:c|m)?js$/iu.test(specifier) || /[?#]/u.test(specifier)) return null;
  const target = path.resolve(path.dirname(importerPath), specifier);
  const relative = path.relative(proof.root, target);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return target;
}

function loadStaticModule(modulePath, proof) {
  if (proof.modules.has(modulePath)) return proof.modules.get(modulePath);
  if (proof.modules.size >= proof.maxFiles || proof.totalBytes >= proof.maxBytes) return null;
  let source;
  try { source = proof.readSource(modulePath, proof.maxBytes - proof.totalBytes); } catch { return null; }
  if (typeof source !== 'string') return null;
  const size = Buffer.byteLength(source, 'utf8');
  if (size > proof.maxBytes - proof.totalBytes) return null;
  proof.totalBytes += size;
  proof.modules.set(modulePath, source);
  return source;
}

function isNodeScriptPath(value) {
  return typeof value === 'string' && !value.startsWith('-') && /\.(?:c|m)?js$/.test(value);
}

function getFixedConstInitializer(name, source, allowUnused = false) {
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null;
  const code = maskJavaScriptStringsAndComments(source);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const declarationPattern = new RegExp(`(?<![\\p{ID_Continue}\\u200c\\u200d$])const\\s+${escaped}\\s*=`, 'gu');
  const declarations = [...code.matchAll(declarationPattern)];
  if (declarations.length !== 1) return null;
  const declaration = declarations[0];
  const expressionStart = declaration.index + declaration[0].length;
  const semicolon = code.indexOf(';', expressionStart);
  if (semicolon < 0) return null;
  const rest = `${code.slice(0, declaration.index)} ${code.slice(semicolon + 1)}`;
  const binding = new RegExp(`(?<![\\p{ID_Continue}\\u200c\\u200d$])${escaped}(?![\\p{ID_Continue}\\u200c\\u200d$])`, 'gu');
  const bindingSites = [...rest.matchAll(binding)].map((match) => match.index);
  const reassignment = new RegExp(`(?<![\\p{ID_Continue}\\u200c\\u200d$])${escaped}\\s*(?:=(?!=|>)|\\+\\+|--|\\+=|-=|\\*=|\\/=|&&=|\\|\\|=|\\?\\?=)`, 'u');
  if ((!allowUnused && bindingSites.length === 0) || reassignment.test(rest) || hasBindingCollision(name, rest)) return null;
  const initializer = source.slice(expressionStart, semicolon).trim();
  return initializer || null;
}

function hasUnshadowedNamedImport(source, moduleName, name) {
  const code = maskJavaScriptStringsAndComments(source);
  const moduleEscaped = moduleName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`\\bimport\\s*\\{([^}]+)\\}\\s*from\\s*(['"])${moduleEscaped}\\2`, 'gu');
  const matches = [...source.matchAll(pattern)].filter((match) => code.slice(match.index, match.index + match[0].length).includes('import'));
  if (matches.length !== 1 || !matches[0][1].split(',').some((entry) => entry.trim() === name)) return false;
  const importStart = matches[0].index;
  const importEnd = importStart + matches[0][0].length;
  const withoutImport = `${code.slice(0, importStart)} ${code.slice(importEnd)}`;
  return !hasBindingCollision(name, withoutImport);
}

function hasBindingCollision(name, code) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`\\b(?:const|let|var)\\s+${escaped}\\b`, 'u'),
    new RegExp(`\\b(?:const|let|var)\\s+\\{[^;]*\\b${escaped}\\b[^;]*?\\}\\s*=`, 'u'),
    new RegExp(`\\b(?:const|let|var)\\s+\\[[^;]*\\b${escaped}\\b[^;]*?\\]\\s*=`, 'u'),
    new RegExp(`\\b(?:const|let|var)\\s*\\{[^}]*\\b${escaped}\\b[^}]*\\}\\s*(?:of\\b|in\\b)`, 'u'),
    new RegExp(`\\b(?:const|let|var)\\s*\\[[^\\]]*\\b${escaped}\\b[^\\]]*\\]\\s*(?:of\\b|in\\b)`, 'u'),
    new RegExp(`\\b(?:function|class)\\s+${escaped}\\b`, 'u'),
    new RegExp(`\\bfunction\\b(?:\\s+[$\\w]+)?\\s*\\([^)]*\\b${escaped}\\b[^)]*\\)`, 'u'),
    new RegExp(`\\bcatch\\s*\\([^)]*\\b${escaped}\\b[^)]*\\)`, 'u'),
    new RegExp(`(?:^|[;{}])\\s*(?:async\\s+)?(?!(?:if|for|while|switch|catch|with|function|return|new)\\b)\\*?(?:#?[$\\w]+)\\s*\\([^)]*\\b${escaped}\\b[^)]*\\)\\s*\\{`, 'u'),
    new RegExp(`\\bimport\\s+(?:\\{[^}]*\\b(?:[$\\w]+\\s+as\\s+)?${escaped}\\b[^}]*\\}|\\*\\s+as\\s+${escaped}\\b|${escaped}\\b\\s*(?:,|from))`, 'u'),
  ];
  return patterns.some((pattern) => pattern.test(code)) || hasArrowBindingCollision(name, code);
}

function hasProcessMutation(code) {
  const assignment = '(?:=(?!=|>)|\\+\\+|--|\\+=|-=|\\*=|\\/=|&&=|\\|\\|=|\\?\\?=)';
  const member = '(?:(?:\\.\\s*[$\\w]+)|(?:\\[[^\\]]+\\]))+';
  if (new RegExp(`\\bprocess\\s*${assignment}`, 'u').test(code)
    || new RegExp(`(?:\\+\\+|--)\\s*process\\b`, 'u').test(code)
    || new RegExp(`\\bprocess\\s*${member}\\s*${assignment}`, 'u').test(code)
    || new RegExp(`\\bdelete\\s+process\\s*${member}`, 'u').test(code)
    || /\b(?:Object\s*\.\s*(?:assign|defineProperty|defineProperties|setPrototypeOf)|Reflect\s*\.\s*set)\s*\(\s*process\b/u.test(code)) return true;
  const aliases = [...code.matchAll(/\b(?:const|let|var)\s+([$A-Z_a-z][$\w]*)\s*=\s*process\b/gu)]
    .map((match) => match[1]);
  return aliases.some((alias) => new RegExp(`\\b${alias}\\s*${member}\\s*${assignment}|\\b(?:Object\\s*\\.\\s*(?:assign|defineProperty|defineProperties|setPrototypeOf)|Reflect\\s*\\.\\s*set)\\s*\\(\\s*${alias}\\b`, 'u').test(code));
}

function isReadOnlyProcessAccess(code, occurrence) {
  const before = code.slice(Math.max(0, occurrence.start - 24), occurrence.start);
  if (/(?:\bdelete\s*|\+\+\s*|--\s*)$/u.test(before)) return false;
  const tail = code.slice(occurrence.end);
  const first = tail.match(/^\s*\.\s*([$A-Z_a-z][$\w]*)/u);
  if (!first) return false;
  let property = first[1];
  let end = occurrence.end + first[0].length;
  if (property === 'env') {
    const field = code.slice(end).match(/^\s*\.\s*([$A-Z_a-z][$\w]*)/u);
    if (!field) return false;
    property = `env.${field[1]}`;
    end += field[0].length;
  }
  if (!['pid', 'platform'].includes(property) && !property.startsWith('env.')) return false;
  const next = skipWhitespace(code, end);
  const rest = code.slice(next);
  if (/^(?:=(?!=|>)|\+\+|--|\+=|-=|\*=|\/=|&&=|\|\|=|\?\?=)/u.test(rest)) return false;
  if (/^[.\[(]/u.test(rest)) return false;
  return true;
}

function hasGlobalProcessMutation(source, code) {
  if (findJavaScriptIdentifiers(code, 'globalThis').length > 0 || findJavaScriptIdentifiers(code, 'global').length > 0) return true;
  const templates = source.match(/`(?:\\[\s\S]|[^`\\])*`/gu) || [];
  return templates.some((template) => template.includes('${')
    && (/\b(?:globalThis|global)\b/u.test(template) || hasProcessMutation(maskJavaScriptStringsAndComments(template.slice(1, -1)))));
}

function isSafeChildApplicationArgument(value) {
  const expression = value.trim();
  return isStaticString(expression) || /^(?:true|false|null|undefined|\d+)$/.test(expression)
    || /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(expression);
}

function isFixedChildEnvironment(value) {
  const expression = value.trim();
  if (!expression.startsWith('{') || !expression.endsWith('}')) return false;
  const fields = splitTopLevel(expression.slice(1, -1));
  if (!fields?.length) return false;
  let inheritedEnvironment = false;
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index].trim();
    if (field === '...process.env' && index === 0 && !inheritedEnvironment) {
      inheritedEnvironment = true;
      continue;
    }
    if (field.startsWith('...')) return false;
    const property = splitObjectProperty(field);
    if (!property || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(property.name)) return false;
    const normalizedName = property.name.toLowerCase();
    if (fields.slice(0, index).some((earlier) => {
      const earlierProperty = splitObjectProperty(earlier.trim());
      return earlierProperty?.name.toLowerCase() === normalizedName;
    })) return false;
    if (/^(?:node|ld|dyld|openssl)_/iu.test(property.name)) return false;
    if (!isSafeChildApplicationArgument(property.value)) return false;
  }
  return inheritedEnvironment;
}

function splitObjectProperty(source) {
  const parts = splitAtTopLevelColon(source);
  if (!parts) return null;
  const name = parts[0].trim();
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null;
  const value = parts.slice(1).join(':').trim();
  return value ? { name, value } : null;
}

function splitAtTopLevelColon(source) {
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === "'" || char === '"' || char === '`') quote = char;
    else if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) depth -= 1;
    else if (char === ':' && depth === 0) return [source.slice(0, index), source.slice(index + 1)];
  }
  return null;
}

function splitTopLevel(source) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
    } else if (char === "'" || char === '"' || char === '`') quote = char;
    else if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) depth -= 1;
    else if (char === ',' && depth === 0) { parts.push(source.slice(start, index).trim()); start = index + 1; }
    if (depth < 0) return null;
  }
  if (quote || depth !== 0) return null;
  const last = source.slice(start).trim();
  if (last) parts.push(last);
  else if (source.trimEnd().endsWith(',') && (parts.length === 0 || parts.at(-1) === '')) return null;
  return parts;
}

function findClosingParenthesis(source, open) {
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
    } else if (char === "'" || char === '"' || char === '`') quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')' && --depth === 0) return index;
  }
  return -1;
}

function findJavaScriptIdentifiers(source, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![\\p{ID_Continue}\\u200c\\u200d$])${escaped}(?![\\p{ID_Continue}\\u200c\\u200d$])`, 'gu');
  return [...source.matchAll(pattern)].map((match) => ({ start: match.index, end: match.index + match[0].length }));
}

function regexMatchRanges(pattern, source) {
  if (!(pattern instanceof RegExp)) return null;
  let matcher;
  try { matcher = new RegExp(pattern.source, `${pattern.flags.replace(/[gy]/g, '')}g`); } catch { return null; }
  const matches = [];
  let match;
  while ((match = matcher.exec(source))) {
    if (match[0].length === 0) return null;
    matches.push({ start: match.index, end: match.index + match[0].length });
  }
  return matches;
}

function isInsideRange(range, ranges) {
  return ranges.some((candidate) => range.start >= candidate.start && range.end <= candidate.end);
}

function removeSafeRanges(source, ranges) {
  const chars = source.split('');
  for (const range of ranges) for (let index = range.start; index < range.end; index += 1) chars[index] = ' ';
  return chars.join('');
}

function previousCodeCharacter(source, index) {
  let previous = index - 1;
  while (previous >= 0 && /\s/.test(source[previous])) previous -= 1;
  return source[previous] || '';
}

function skipWhitespace(source, index) {
  let next = index;
  while (next < source.length && /\s/.test(source[next])) next += 1;
  return next;
}

function isStaticString(value) {
  return /^'(?:[^'\\\r\n]|\\.)*'$|^"(?:[^"\\\r\n]|\\.)*"$/.test(value.trim());
}

function decodeStaticStringLiteral(value) {
  const expression = value.trim();
  if (!isStaticString(expression)) return null;
  if (expression[0] === '"') {
    try { return JSON.parse(expression); } catch { return null; }
  }
  const body = expression.slice(1, -1);
  let decoded = '';
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char !== '\\') {
      decoded += char;
      continue;
    }
    const escaped = body[++index];
    if (escaped === undefined || escaped === '\n' || escaped === '\r') return null;
    if (/^[1-9]$/.test(escaped) || (escaped === '0' && /^[0-9]/.test(body[index + 1] || ''))) return null;
    const simpleEscapes = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '0': '\0', '\\': '\\', "'": "'", '"': '"', '/': '/' };
    if (Object.hasOwn(simpleEscapes, escaped)) {
      decoded += simpleEscapes[escaped];
      continue;
    }
    if (escaped === 'x') {
      const hex = body.slice(index + 1, index + 3);
      if (!/^[\da-f]{2}$/iu.test(hex)) return null;
      decoded += String.fromCodePoint(Number.parseInt(hex, 16));
      index += 2;
      continue;
    }
    if (escaped === 'u') {
      if (body[index + 1] === '{') {
        const close = body.indexOf('}', index + 2);
        const hex = close < 0 ? '' : body.slice(index + 2, close);
        if (!/^[\da-f]{1,6}$/iu.test(hex) || Number.parseInt(hex, 16) > 0x10ffff) return null;
        decoded += String.fromCodePoint(Number.parseInt(hex, 16));
        index = close;
        continue;
      }
      const hex = body.slice(index + 1, index + 5);
      if (!/^[\da-f]{4}$/iu.test(hex)) return null;
      decoded += String.fromCharCode(Number.parseInt(hex, 16));
      index += 4;
      continue;
    }
    decoded += escaped;
  }
  return decoded;
}

function isPositiveIntegerExpression(value) {
  const expression = value.trim();
  if (/^[1-9]\d*$/.test(expression)) return Number.isSafeInteger(Number(expression));
  const product = expression.match(/^\(?\s*([1-9]\d*)\s*\)?\s*\*\s*\(?\s*([1-9]\d*)\s*\)?$/u);
  if (!product) return false;
  const result = Number(product[1]) * Number(product[2]);
  return Number.isSafeInteger(result) && result > 0;
}

module.exports = { hasOnlyDataChildProcessNames, hasOnlyFixedShellFalseChildProcessCalls };
