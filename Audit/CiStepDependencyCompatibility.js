// @aiep ci-step-dependency-resume-plan#feature/step-dependency-tracking
// @aiep ci-step-dependency-resume-plan#feature/fail-point-resume
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { shouldSkipStepTrackingByDefault } = require('./CiScheduleHelpers.js');

const SCHEMA = 'aiaudit-ci-step-deps-v1';
const TRACKER_PATH = path.resolve(__dirname, 'CiStepDependencyTracker.js');

// CI runner 核心模块变更时，旧步骤的运行包装与判定逻辑本身已变，必须整体回退全仓比对。
const CI_RUNNER_CORE_FILES = [
  'packages/aiaudit/Audit/CiCommand.js',
  'packages/aiaudit/Audit/CiScheduleHelpers.js',
  'packages/aiaudit/Audit/CiRunState.js',
  'packages/aiaudit/Audit/CiStepDependencyCompatibility.js',
  'packages/aiaudit/Audit/CiStepDependencyTracker.js',
];

const EXCLUDED_INPUT_PREFIX_RE = /^(?:packages\/aiaudit\/(?:docs|Artifacts)|Tests\/AuditIntegration\/\.tmp|\.openfsn\/aiaudit\/(?:temp|logs|docs|doc-ops|doc-sessions|doc-transactions|doc-archive|TrustLoop))(?:\/|$)/;
const IGNORED_SEGMENT_RE = /(?:^|\/)(?:node_modules|temp|dist|build|\.git|\.cache)(?:\/|$)/i;
const TRACKABLE_EXT_RE = /\.(?:[cm]?js|md|json|ya?ml|tpl|sh|ps1)$/;
const TRACKABLE_ROOT_EXT_RE = /\.(?:md|json|[cm]?js|ya?ml)$/;
const TRACKABLE_DOTFILES = new Set(['.gitattributes', '.gitignore', '.npmrc']);

const hashBytes = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const digestValue = (value) => hashBytes(JSON.stringify(value));

function getTrackerSha256() {
  try {
    return hashBytes(fs.readFileSync(TRACKER_PATH));
  } catch {
    return null;
  }
}

function isValidRelativePath(value, { allowRootDot = false } = {}) {
  if (typeof value !== 'string' || !value || value.includes('\\') || value.includes('\0')
    || value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false;
  if (allowRootDot && value === '.') return true;
  const parts = value.split('/');
  return parts.every((part) => part && part !== '.' && part !== '..');
}

function isTrackableInputFilePath(rel) {
  if (!isValidRelativePath(rel)) return false;
  if (EXCLUDED_INPUT_PREFIX_RE.test(rel) || IGNORED_SEGMENT_RE.test(rel)) return false;
  if (!rel.includes('/')) {
    return TRACKABLE_ROOT_EXT_RE.test(rel) || TRACKABLE_DOTFILES.has(rel);
  }
  if (!/^(?:packages\/aiaudit|Tests|scripts|\.openfsn\/aiaudit)\//.test(rel)) return false;
  return TRACKABLE_EXT_RE.test(rel)
    || /(?:^|\/)Fixtures\//.test(rel)
    || TRACKABLE_DOTFILES.has(path.posix.basename(rel));
}

function isTrackableInputDirPath(rel) {
  if (!isValidRelativePath(rel, { allowRootDot: true })) return false;
  if (rel === '.') return true;
  if (EXCLUDED_INPUT_PREFIX_RE.test(rel) || IGNORED_SEGMENT_RE.test(rel)) return false;
  return ['packages', 'packages/aiaudit', 'Tests', 'scripts', '.openfsn', '.openfsn/aiaudit'].includes(rel)
    || /^(?:packages\/aiaudit|Tests|scripts|\.openfsn\/aiaudit)\//.test(rel);
}

function stripTrackerFromNodeOptions(rawOptions) {
  const tokens = [];
  const text = String(rawOptions || '').trim();
  if (!text) return tokens;
  let current = '';
  let quote = '';
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (quote) {
      if (escaped) {
        current += ch;
        escaped = false;
      } else if (ch === '\\' && quote === '"') {
        current += ch;
        escaped = true;
      } else if (ch === quote) {
        current += ch;
        quote = '';
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (/\s/.test(ch)) {
      if (current) { tokens.push(current); current = ''; }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);

  const filtered = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (/^(?:--require|-r)=.*CiStepDependencyTracker\.js["']?$/i.test(token)) continue;
    if ((token === '--require' || token === '-r') && /CiStepDependencyTracker\.js["']?$/i.test(tokens[index + 1] || '')) {
      index += 1;
      continue;
    }
    filtered.push(token);
  }
  return filtered;
}

function getTrackerRequireArg() {
  // Node NODE_OPTIONS 在双引号内会把反斜杠当作转义符，统一转为正斜杠以保证 Windows 路径稳定加载。
  const posixTracker = TRACKER_PATH.replace(/\\/g, '/');
  return /\s/.test(posixTracker) ? `--require="${posixTracker}"` : `--require=${posixTracker}`;
}

function buildTrackerNodeOptions(existingOptions) {
  const kept = stripTrackerFromNodeOptions(existingOptions);
  const requireArg = getTrackerRequireArg();
  kept.push(requireArg);
  return { nodeOptions: kept.join(' '), requireArg };
}

function shouldSkipStepTracking(step, env = process.env) {
  const trackFlag = String(env?.AIAUDIT_CI_TRACK_DEPS ?? '').trim();
  if (trackFlag === '0') return true;
  if (isNpmCommand(step?.command)) return true;
  if (isNodeCommand(step?.command) && (step?.args || []).some((arg) => ['-e', '--eval', '-p', '--print'].includes(arg))) {
    return true;
  }
  if (trackFlag !== '1' && shouldSkipStepTrackingByDefault(step?.id)) return true;
  return false;
}

function prepareStepTracking(logDir, stepIndex, step, { cwd, env = process.env, candidateExe, installedAiaudit } = {}) {
  if (shouldSkipStepTracking(step, env)) return null;
  const depDir = path.join(logDir, 'step-deps', String(stepIndex + 1).padStart(3, '0'));
  fs.mkdirSync(depDir, { recursive: true });
  const repoRoot = fs.realpathSync.native(cwd || process.cwd());
  const resolvedLogDir = fs.realpathSync.native(logDir);
  const stepExecEnv = { ...env };
  let existingNodeOptions = '';
  for (const key of Object.keys(stepExecEnv)) {
    if (/^AIAUDIT_CI_DEP_/i.test(key)) delete stepExecEnv[key];
    if (/^NODE_OPTIONS$/i.test(key)) {
      if (!existingNodeOptions && typeof stepExecEnv[key] === 'string') {
        existingNodeOptions = stepExecEnv[key];
      }
      delete stepExecEnv[key];
    }
  }
  const { nodeOptions, requireArg } = buildTrackerNodeOptions(existingNodeOptions);
  stepExecEnv.AIAUDIT_CI_DEP_DIR = depDir;
  stepExecEnv.AIAUDIT_CI_DEP_REPO_ROOT = repoRoot;
  stepExecEnv.AIAUDIT_CI_DEP_LOG_DIR = resolvedLogDir;
  // MARKER 直接绑定精确写入 NODE_OPTIONS 的 requireArg，防止子进程伪造子串匹配。
  stepExecEnv.AIAUDIT_CI_DEP_MARKER = requireArg;
  if (candidateExe) {
    stepExecEnv.AIAUDIT_CI_DEP_CANDIDATE = fs.realpathSync.native(candidateExe);
  }
  if (installedAiaudit && !installedAiaudit.missing && installedAiaudit.path) {
    stepExecEnv.AIAUDIT_CI_DEP_AIAUDIT = installedAiaudit.path;
  }
  stepExecEnv.NODE_OPTIONS = nodeOptions;

  return {
    depDir,
    repoRoot,
    logDir: resolvedLogDir,
    stepId: step?.id || '',
    candidateExe: stepExecEnv.AIAUDIT_CI_DEP_CANDIDATE || null,
    installedAiaudit: stepExecEnv.AIAUDIT_CI_DEP_AIAUDIT || null,
    stepExecEnv,
    trackerSha256: getTrackerSha256(),
  };
}

function isNodeCommand(command) {
  return /^(?:node(?:\.exe)?|.*[/\\]node(?:\.exe)?)$/i.test(String(command || ''));
}

function isNpmCommand(command) {
  return /^npm(?:\.cmd)?$/i.test(String(command || ''));
}

function isRegexContextAt(maskedChars, slashIndex, lastValueEnd, minExprStart) {
  let pos = slashIndex - 1;
  while (pos >= 0 && /\s/.test(maskedChars[pos])) pos -= 1;
  if (pos < minExprStart) return true;
  if (lastValueEnd > pos) return false;
  const ch = maskedChars[pos];
  if ((ch === '+' || ch === '-') && pos > 0 && maskedChars[pos - 1] === ch) return false;
  if ('([{,:;=!?&|+-*%^~<>'.includes(ch)) return true;
  if (/[\w$]/.test(ch)) {
    let start = pos;
    while (start > 0 && /[\w$]/.test(maskedChars[start - 1])) start -= 1;
    let dotPos = start - 1;
    while (dotPos >= 0 && /\s/.test(maskedChars[dotPos])) dotPos -= 1;
    if (dotPos >= 0 && maskedChars[dotPos] === '.') return false;
    const word = maskedChars.slice(start, pos + 1).join('');
    return ['await', 'case', 'delete', 'do', 'else', 'in', 'instanceof', 'return', 'throw', 'typeof', 'void', 'yield'].includes(word);
  }
  return false;
}

function decodeJsStringLiteral(rawInner) {
  if (!rawInner.includes('\\')) return rawInner;
  let out = '';
  for (let i = 0; i < rawInner.length; i += 1) {
    const ch = rawInner[i];
    if (ch !== '\\') { out += ch; continue; }
    i += 1;
    if (i >= rawInner.length) break;
    const esc = rawInner[i];
    if (esc === '\n') continue;
    if (esc === '\r') { if (rawInner[i + 1] === '\n') i += 1; continue; }
    if (esc === 'n') out += '\n';
    else if (esc === 'r') out += '\r';
    else if (esc === 't') out += '\t';
    else if (esc === 'b') out += '\b';
    else if (esc === 'f') out += '\f';
    else if (esc === 'v') out += '\v';
    else if (esc === '0' && !/[0-9]/.test(rawInner[i + 1] || '')) out += '\0';
    else if (esc === 'x' && /^[0-9a-fA-F]{2}$/.test(rawInner.slice(i + 1, i + 3))) {
      out += String.fromCharCode(Number.parseInt(rawInner.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (esc === 'u' && rawInner[i + 1] === '{') {
      const endBrace = rawInner.indexOf('}', i + 2);
      const hex = endBrace > i + 2 ? rawInner.slice(i + 2, endBrace) : '';
      if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
      const code = Number.parseInt(hex, 16);
      if (code > 0x10ffff) return null;
      out += String.fromCodePoint(code);
      i = endBrace;
    } else if (esc === 'u' && /^[0-9a-fA-F]{4}$/.test(rawInner.slice(i + 1, i + 5))) {
      out += String.fromCharCode(Number.parseInt(rawInner.slice(i + 1, i + 5), 16));
      i += 4;
    } else {
      out += esc;
    }
  }
  return out;
}

// 自定义词法遮蔽扫描器：遮蔽注释/正则/字符串/模板静态文本，但保留模板 ${...} 插值内部真实代码。
function scanJavaScriptForEsm(source) {
  const masked = source.split('');
  const stringSpans = [];
  const strings = [];
  const templates = [];
  let quote = '';
  let quoteStart = -1;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  let lastValueEnd = -1;
  const blank = (idx) => { if (masked[idx] !== '\n' && masked[idx] !== '\r') masked[idx] = ' '; };

  for (let index = 0; index < masked.length; index += 1) {
    const ch = source[index];
    const next = source[index + 1];
    const tpl = templates[templates.length - 1];
    if (tpl && tpl.mode === 'text') {
      blank(index);
      if (tpl.escaped) tpl.escaped = false;
      else if (ch === '\\') tpl.escaped = true;
      else if (ch === '`') { templates.pop(); lastValueEnd = index + 1; }
      else if (ch === '$' && next === '{') {
        blank(index + 1);
        index += 1;
        tpl.mode = 'expr';
        tpl.depth = 1;
        tpl.exprStart = index + 1;
      }
      continue;
    }
    if (lineComment) {
      if (ch === '\n') lineComment = false;
      else blank(index);
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') { blank(index); blank(index + 1); index += 1; blockComment = false; }
      else blank(index);
      continue;
    }
    if (quote) {
      blank(index);
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) {
        const rawInner = source.slice(quoteStart + 1, index);
        const decoded = decodeJsStringLiteral(rawInner);
        if (decoded === null) return { ok: false, reason: '存在非法字符串转义' };
        stringSpans.push({ start: quoteStart, end: index + 1 });
        strings.push(decoded);
        lastValueEnd = index + 1;
        quote = '';
      }
      continue;
    }
    if (ch === '/' && next === '/') { blank(index); blank(index + 1); index += 1; lineComment = true; continue; }
    if (ch === '/' && next === '*') { blank(index); blank(index + 1); index += 1; blockComment = true; continue; }
    if (ch === '/' && isRegexContextAt(masked, index, lastValueEnd, tpl ? tpl.exprStart : 0)) {
      blank(index);
      let inClass = false;
      let regexEsc = false;
      for (index += 1; index < masked.length; index += 1) {
        const rc = source[index];
        blank(index);
        if (regexEsc) { regexEsc = false; continue; }
        if (rc === '\\') { regexEsc = true; continue; }
        if (rc === '[') { inClass = true; continue; }
        if (rc === ']') { inClass = false; continue; }
        if (rc === '/' && !inClass) {
          while (index + 1 < masked.length && /[A-Za-z]/.test(source[index + 1])) {
            index += 1;
            blank(index);
          }
          break;
        }
        if (rc === '\n' || rc === '\r') break;
      }
      lastValueEnd = index + 1;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; quoteStart = index; blank(index); escaped = false; continue; }
    if (ch === '`') { blank(index); templates.push({ mode: 'text', depth: 0, escaped: false, exprStart: index + 1 }); continue; }
    if (tpl && tpl.mode === 'expr') {
      if (ch === '{') tpl.depth += 1;
      else if (ch === '}' && --tpl.depth === 0) { tpl.mode = 'text'; blank(index); }
    }
  }
  if (quote || blockComment || templates.length > 0) {
    return { ok: false, reason: '存在未闭合词法结构' };
  }

  const maskedCode = masked.join('');
  let tokenCode = '';
  let cursor = 0;
  for (let i = 0; i < stringSpans.length; i += 1) {
    tokenCode += maskedCode.slice(cursor, stringSpans[i].start);
    tokenCode += `'#S${i}#'`;
    cursor = stringSpans[i].end;
  }
  tokenCode += maskedCode.slice(cursor);
  return { ok: true, maskedCode, tokenCode, strings };
}

function findMatchingParen(source, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    const ch = source[index];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function blankSpan(chars, start, end) {
  for (let index = start; index < end; index += 1) {
    if (chars[index] !== '\n' && chars[index] !== '\r') chars[index] = ' ';
  }
}

function analyzeEsmSpecifiers(source, relPath, preScanned = null) {
  const scan = preScanned || scanJavaScriptForEsm(source);
  if (!scan.ok) {
    return { ok: false, reason: `unresolved-esm-import:${relPath}` };
  }

  const { tokenCode, strings } = scan;
  const residualChars = tokenCode.split('');
  const specifiers = [];

  // 1) 独立匹配副作用导入 import '...'，避免跨越无分号 ASI 边界吞并下一条 import。
  const sideEffectImportRe = /(?<![.$\w])\bimport\s*'#S(\d+)#'(?:\s+(?:with|assert)\s*\{[^}]*\})?/g;
  for (const match of tokenCode.matchAll(sideEffectImportRe)) {
    specifiers.push(strings[Number(match[1])]);
    blankSpan(residualChars, match.index, match.index + match[0].length);
  }

  // 2) 匹配静态 import ... from '...'（支持无空格语法 import{a}from'./x.mjs' 与 import*as ns from'./x.mjs'）。
  const ident = '[$A-Z_a-z][$\\w]*';
  const nsImport = `\\*\\s*as\\s+${ident}`;
  const namedImports = '\\{[^}]*\\}';
  const importFromRe = new RegExp(
    `(?<![.$\\w])\\bimport(?:\\s*${ident}(?:\\s*,\\s*(?:${nsImport}\\s+|${namedImports}\\s*)|\\s+)|\\s*(?:${nsImport}\\s+|${namedImports}\\s*))from\\s*'#S(\\d+)#'(?:\\s+(?:with|assert)\\s*\\{[^}]*\\})?`,
    'g',
  );
  for (const match of tokenCode.matchAll(importFromRe)) {
    specifiers.push(strings[Number(match[1])]);
    blankSpan(residualChars, match.index, match.index + match[0].length);
  }

  // 3) 匹配静态 export ... from '...'（支持无空格语法 export*from'./x.mjs' 与 export{a}from'./x.mjs'）。
  const exportFromRe = /(?<![.$\w])\bexport\s*(?:\*\s*as\s+[$A-Z_a-z][$\w]*\s+|\*\s*|\{[^}]*\}\s*)from\s*'#S(\d+)#'(?:\s+(?:with|assert)\s*\{[^}]*\})?/g;
  for (const match of tokenCode.matchAll(exportFromRe)) {
    specifiers.push(strings[Number(match[1])]);
    blankSpan(residualChars, match.index, match.index + match[0].length);
  }

  // 4) 在剩余代码中检测动态 import(...)（含模板字符串 ${...} 内部表达式），仅接受单字符串字面量。
  const afterStatic = residualChars.join('');
  const dynamicCallRe = /(?<![.$\w])\bimport\s*\(/g;
  for (const match of afterStatic.matchAll(dynamicCallRe)) {
    const openIdx = match.index + match[0].length - 1;
    const closeIdx = findMatchingParen(afterStatic, openIdx);
    if (closeIdx < 0) return { ok: false, reason: `unresolved-esm-import:${relPath}` };
    const argTrimmed = afterStatic.slice(openIdx + 1, closeIdx).trim();
    const literalMatch = /^'#S(\d+)#'$/.exec(argTrimmed);
    if (!literalMatch) {
      return { ok: false, reason: `存在非字面量动态 import(${argTrimmed.slice(0, 48)})` };
    }
    specifiers.push(strings[Number(literalMatch[1])]);
    blankSpan(residualChars, match.index, closeIdx + 1);
  }

  // 5) 剔除合法 import.meta（排除 import.meta.resolve）后，残余代码仍含 import 或未解析 export ... from 一律 Fail-Closed。
  const residual = residualChars.join('')
    .replace(/(?<![.$\w])\bimport\s*\.\s*meta\b(?!\s*\.\s*resolve\b)/g, ' ');
  if (/(?<![.$\w])\bimport\b/.test(residual)
    || /(?<![.$\w])\bexport\s*(?:\*(?:\s*as\s+[$A-Z_a-z][$\w]*)?|\{[^}]*\})\s*from\b/.test(residual)) {
    return { ok: false, reason: `unresolved-esm-import:${relPath}` };
  }

  return { ok: true, specifiers };
}

function expandEsmClosure(repoRoot, seedFiles) {
  const visited = new Set();
  const discovered = new Set();
  const pending = [...seedFiles].filter((file) => typeof file === 'string' && /\.(?:mjs|js|cjs)$/i.test(file));
  const normCmp = (v) => (process.platform === 'win32' ? v.toLowerCase() : v);
  const rootPrefix = normCmp(repoRoot).endsWith(path.sep) ? normCmp(repoRoot) : `${normCmp(repoRoot)}${path.sep}`;

  while (pending.length > 0) {
    const rel = pending.pop();
    if (visited.has(rel)) continue;
    visited.add(rel);
    if (!isValidRelativePath(rel) || IGNORED_SEGMENT_RE.test(rel)) continue;

    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) continue;
    let stat;
    try { stat = fs.statSync(abs); } catch { continue; }
    if (!stat.isFile()) continue;

    let source;
    try { source = fs.readFileSync(abs, 'utf8'); } catch {
      return { ok: false, reason: `无法读取模块文件: ${rel}` };
    }

    const isMjs = rel.endsWith('.mjs');
    let scan = null;
    if (!isMjs) {
      scan = scanJavaScriptForEsm(source);
      if (!scan.ok) return { ok: false, reason: `unresolved-esm-import:${rel}` };
      // 仅对真实代码位置含 import 关键字（如动态 import('./sub.mjs')）的 .js/.cjs 触发 ESM 闭包展开。
      if (!/(?<![.$\w])\bimport\b/.test(scan.maskedCode)) continue;
    }

    const analysis = analyzeEsmSpecifiers(source, rel, scan);
    if (!analysis.ok) return analysis;

    for (const rawSpec of analysis.specifiers) {
      const cleanSpec = rawSpec.split(/[?#]/)[0];
      if (!cleanSpec || cleanSpec.startsWith('node:')) continue;
      if (!cleanSpec.startsWith('./') && !cleanSpec.startsWith('../')) {
        return { ok: false, reason: `ESM 含无法静态绑定仓内的模块引用: ${rawSpec}` };
      }
      const targetAbs = path.resolve(path.dirname(abs), cleanSpec);
      let realTarget;
      try {
        realTarget = fs.realpathSync.native(targetAbs);
        if (!fs.statSync(realTarget).isFile()) {
          return { ok: false, reason: `ESM 引用目标不是文件: ${rawSpec}` };
        }
      } catch {
        return { ok: false, reason: `ESM 引用路径不存在: ${rel} -> ${rawSpec}` };
      }
      if (!normCmp(realTarget).startsWith(rootPrefix)) {
        return { ok: false, reason: `ESM 引用越出仓根: ${rel} -> ${rawSpec}` };
      }
      const targetRel = path.relative(repoRoot, realTarget).replace(/\\/g, '/');
      if (normCmp(targetAbs) !== normCmp(realTarget)) {
        const logicalTargetRel = path.relative(repoRoot, targetAbs).replace(/\\/g, '/');
        const parentAbs = path.dirname(targetAbs);
        let parentReal;
        try {
          parentReal = fs.realpathSync.native(parentAbs);
        } catch {
          return { ok: false, reason: `ESM 引用路径不存在: ${rel} -> ${rawSpec}` };
        }
        if (normCmp(parentAbs) !== normCmp(parentReal)) {
          if (!/(?:^|\/)node_modules(?:\/|$)/i.test(logicalTargetRel)) {
            return { ok: false, reason: 'repo-dir-symlink' };
          }
          continue;
        }
        if (!normCmp(targetAbs).startsWith(rootPrefix)) {
          return { ok: false, reason: `ESM 引用越出仓根: ${rel} -> ${rawSpec}` };
        }
        if (!/(?:^|\/)node_modules(?:\/|$)/i.test(logicalTargetRel)) {
          discovered.add(logicalTargetRel);
        }
      }
      if (/(?:^|\/)node_modules(?:\/|$)/i.test(targetRel)) continue;
      discovered.add(targetRel);
      if (/\.(?:mjs|js|cjs)$/i.test(targetRel) && !visited.has(targetRel)) {
        pending.push(targetRel);
      }
    }
  }
  return { ok: true, files: discovered };
}

function inspectObservedDirSnapshot(repoRoot, dir, inputSet = null) {
  if (!isTrackableInputDirPath(dir)) {
    return { ok: false, reason: `观测目录未纳入CI输入快照: ${dir}` };
  }
  const absDir = dir === '.' ? repoRoot : path.join(repoRoot, dir);
  let dirLstat;
  try {
    dirLstat = fs.lstatSync(absDir);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { ok: true, snapshot: { dir, exists: false, entriesSha256: null } };
    }
    return { ok: false, reason: `无法检查观测目录: ${dir}` };
  }
  if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) {
    return { ok: false, reason: `观测目录为符号链接或非普通目录: ${dir}` };
  }

  let dirents;
  try {
    dirents = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return { ok: false, reason: `无法枚举观测目录: ${dir}` };
  }
  dirents.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

  const manifest = [];
  for (const entry of dirents) {
    if (entry.isSymbolicLink()) {
      return { ok: false, reason: `观测目录含符号链接: ${dir}/${entry.name}` };
    }
    const childRel = dir === '.' ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (EXCLUDED_INPUT_PREFIX_RE.test(childRel) || IGNORED_SEGMENT_RE.test(childRel)) {
        return { ok: false, reason: `观测目录含未纳入CI输入快照的子目录: ${childRel}` };
      }
      manifest.push(`${entry.name}\0dir`);
    } else if (entry.isFile()) {
      if (!isTrackableInputFilePath(childRel) || (inputSet && !inputSet.has(childRel))) {
        return { ok: false, reason: `观测目录含未纳入CI输入快照的文件: ${childRel}` };
      }
      manifest.push(`${entry.name}\0file`);
    } else {
      return { ok: false, reason: `观测目录含特殊文件项: ${childRel}` };
    }
  }
  return {
    ok: true,
    snapshot: { dir, exists: true, entriesSha256: digestValue(manifest) },
  };
}

function finalizeStepDependencies(tracking, identity, step) {
  if (!tracking || !tracking.depDir) return null;
  const entriesSet = new Set();
  const filesSet = new Set();
  const dirsSet = new Set();
  const reportedPids = new Set();
  const spawnedNodePids = new Set();
  const reasons = [];
  const addReason = (reason) => {
    if (reason && !reasons.includes(reason) && reasons.length < 16) reasons.push(reason);
  };

  let usedCandidate = false;
  let usedInstalledAiaudit = false;
  let usedGit = false;
  let untrackedChild = false;
  let untrackedExternal = false;
  let complete = true;

  try {
    let jsonFiles = [];
    try {
      jsonFiles = fs.readdirSync(tracking.depDir)
        .filter((name) => name.endsWith('.json'))
        .sort();
    } catch {
      jsonFiles = [];
    }

    if (jsonFiles.length === 0) {
      complete = false;
      addReason('未采集到任何进程依赖观测记录');
    }

    for (const fileName of jsonFiles) {
      const fullPath = path.join(tracking.depDir, fileName);
      let payload;
      try {
        payload = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      } catch {
        complete = false;
        addReason(`进程依赖观测记录损坏: ${fileName}`);
        continue;
      }
      if (Number.isInteger(payload.pid) && payload.pid > 0) reportedPids.add(payload.pid);
      for (const childPid of payload.spawnedNodePids || []) {
        if (Number.isInteger(childPid) && childPid > 0) spawnedNodePids.add(childPid);
      }
      for (const item of payload.entries || []) entriesSet.add(item);
      for (const item of payload.files || []) filesSet.add(item);
      for (const item of payload.dirs || []) dirsSet.add(item);
      if (payload.usedCandidate) usedCandidate = true;
      if (payload.usedInstalledAiaudit) usedInstalledAiaudit = true;
      if (payload.usedGit) usedGit = true;
      if (payload.untrackedChild) untrackedChild = true;
      if (payload.untrackedExternal) untrackedExternal = true;
      for (const item of payload.reasons || []) addReason(item);
    }
  } finally {
    try { fs.rmSync(tracking.depDir, { recursive: true, force: true }); } catch { /* 清理失败不影响判定 */ }
  }

  for (const childPid of spawnedNodePids) {
    if (!reportedPids.has(childPid)) {
      complete = false;
      addReason(`missing-child-tracker-report:${childPid}`);
    }
  }

  if (!tracking.candidateExe && usedCandidate) {
    complete = false;
    addReason('used-candidate-without-candidate-mode');
  }

  if (untrackedChild || untrackedExternal) {
    complete = false;
  }

  // 内联代码 (-e/--eval/-p/--print) 没有稳定静态入口，保持保守全仓比对。
  if (isNodeCommand(step?.command) && (step?.args || []).some((arg) => ['-e', '--eval', '-p', '--print'].includes(arg))) {
    complete = false;
    addReason('内联脚本步骤保持全仓输入边界');
  }

  if (isNpmCommand(step?.command)) {
    complete = false;
    addReason('npm-shell-step');
  }

  if (complete) {
    const esmResult = expandEsmClosure(tracking.repoRoot, new Set([...entriesSet, ...filesSet]));
    if (!esmResult.ok) {
      complete = false;
      addReason(esmResult.reason);
    } else {
      for (const f of esmResult.files) filesSet.add(f);
    }
  }

  const inputSet = new Set((identity?.inputs || []).map((item) => item.file));
  if (complete) {
    for (const file of filesSet) {
      if (!isValidRelativePath(file)) {
        complete = false;
        addReason(`非法相对路径: ${file}`);
        break;
      }
      if (inputSet.has(file)) continue;
      const abs = path.join(tracking.repoRoot, file);
      if (fs.existsSync(abs)) {
        complete = false;
        addReason(`观测文件未纳入CI输入快照: ${file}`);
        break;
      }
      if (!isTrackableInputFilePath(file)) {
        complete = false;
        addReason(`负存在探测路径超出CI输入快照覆盖范围: ${file}`);
        break;
      }
    }
  }

  const sortedDirs = [...dirsSet].sort();
  let observedDirSnapshots = [];
  if (complete) {
    for (const dir of sortedDirs) {
      const inspected = inspectObservedDirSnapshot(tracking.repoRoot, dir, inputSet);
      if (!inspected.ok) {
        complete = false;
        addReason(inspected.reason);
        observedDirSnapshots = [];
        break;
      }
      observedDirSnapshots.push(inspected.snapshot);
    }
  }

  return {
    schema: SCHEMA,
    complete,
    trackerSha256: tracking.trackerSha256,
    entries: [...entriesSet].sort(),
    observedFiles: [...filesSet].sort(),
    observedDirs: sortedDirs,
    observedDirSnapshots,
    spawnedNodePids: [...spawnedNodePids].sort((a, b) => a - b),
    usedCandidate,
    usedInstalledAiaudit,
    usedGit,
    untrackedChild,
    untrackedExternal,
    reasons,
  };
}

function validateObservedDirSnapshotItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  if (!isValidRelativePath(item.dir, { allowRootDot: true })) return false;
  if (typeof item.exists !== 'boolean') return false;
  if (item.exists) {
    return typeof item.entriesSha256 === 'string' && /^[a-f0-9]{64}$/.test(item.entriesSha256);
  }
  return item.entriesSha256 === null;
}

function validateStepDependenciesStructure(dependencies) {
  if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) return false;
  if (dependencies.schema !== SCHEMA || typeof dependencies.complete !== 'boolean') return false;
  if (typeof dependencies.trackerSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(dependencies.trackerSha256)) return false;
  if (!Array.isArray(dependencies.entries) || !Array.isArray(dependencies.observedFiles) || !Array.isArray(dependencies.observedDirs)) return false;
  if (dependencies.entries.some((item) => !isValidRelativePath(item))) return false;
  if (dependencies.observedFiles.some((item) => !isValidRelativePath(item))) return false;
  if (dependencies.observedDirs.some((item) => !isValidRelativePath(item, { allowRootDot: true }))) return false;
  if (dependencies.observedDirSnapshots !== undefined) {
    if (!Array.isArray(dependencies.observedDirSnapshots)
      || dependencies.observedDirSnapshots.some((item) => !validateObservedDirSnapshotItem(item))) {
      return false;
    }
  }
  if (dependencies.complete && dependencies.observedDirs.length > 0) {
    if (!Array.isArray(dependencies.observedDirSnapshots)
      || dependencies.observedDirSnapshots.length !== dependencies.observedDirs.length) {
      return false;
    }
    const snapDirs = new Set(dependencies.observedDirSnapshots.map((item) => item.dir));
    if (snapDirs.size !== dependencies.observedDirs.length
      || dependencies.observedDirs.some((dir) => !snapDirs.has(dir))) {
      return false;
    }
  }
  if (dependencies.spawnedNodePids !== undefined) {
    if (!Array.isArray(dependencies.spawnedNodePids)
      || dependencies.spawnedNodePids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)) {
      return false;
    }
  }
  if (typeof dependencies.usedCandidate !== 'boolean'
    || typeof dependencies.usedInstalledAiaudit !== 'boolean'
    || typeof dependencies.usedGit !== 'boolean'
    || typeof dependencies.untrackedChild !== 'boolean'
    || typeof dependencies.untrackedExternal !== 'boolean') {
    return false;
  }
  return true;
}

function selectedRuntimeCommand(runtime, step) {
  return (runtime.commands || []).find((item) => item.command === step.command)
    || (step.command === runtime.node?.path ? { command: step.command, entry: runtime.node } : null);
}

function verifyObservedDirSnapshots(cwd, dependencies) {
  const snapshotByDir = new Map((dependencies?.observedDirSnapshots || []).map((item) => [item.dir, item]));
  for (const dir of dependencies?.observedDirs || []) {
    if (!isTrackableInputDirPath(dir)) {
      return { compatible: false, fallback: true, reason: `观测目录超出可追踪范围：${dir}` };
    }
    const recordedSnapshot = snapshotByDir.get(dir);
    if (!recordedSnapshot) {
      return { compatible: false, fallback: true, reason: `观测目录快照缺失：${dir}` };
    }
    const live = inspectObservedDirSnapshot(cwd, dir);
    if (!live.ok
      || live.snapshot.exists !== recordedSnapshot.exists
      || live.snapshot.entriesSha256 !== recordedSnapshot.entriesSha256) {
      return { compatible: false, fallback: false, reason: `观测目录结构变化：${dir}` };
    }
  }
  return { compatible: true };
}

function compareObservedStepInputs(previous, current, step, dependencies) {
  const currentTrackerSha = getTrackerSha256();
  if (!validateStepDependenciesStructure(dependencies)
    || !dependencies.complete
    || dependencies.untrackedChild
    || dependencies.untrackedExternal
    || !currentTrackerSha
    || dependencies.trackerSha256 !== currentTrackerSha) {
    return {
      compatible: false,
      fallback: true,
      reason: '步骤观测依赖不完整或追踪器已变更，回退全仓比对',
    };
  }

  const prevRt = previous?.runtime;
  const currRt = current?.runtime;
  if (!prevRt || !currRt) {
    return { compatible: false, fallback: false, reason: '运行时身份缺失' };
  }

  const prevCmd = selectedRuntimeCommand(prevRt, step);
  const currCmd = selectedRuntimeCommand(currRt, step);
  if (prevRt.cwd !== currRt.cwd
    || prevRt.head !== currRt.head
    || prevRt.gitDir !== currRt.gitDir
    || prevRt.commonDir !== currRt.commonDir
    || digestValue(prevRt.node) !== digestValue(currRt.node)
    || !prevCmd || !currCmd || digestValue(prevCmd) !== digestValue(currCmd)
    || digestValue(prevRt.environment || {}) !== digestValue(currRt.environment || {})) {
    return { compatible: false, fallback: false, reason: '该项运行环境或命令身份变化' };
  }

  if (Boolean(prevRt.candidate) !== Boolean(currRt.candidate)) {
    return { compatible: false, fallback: false, reason: '候选 EXE 存在性模式切换，禁止跨模式复用' };
  }
  if (dependencies.usedCandidate && digestValue(prevRt.candidate) !== digestValue(currRt.candidate)) {
    return { compatible: false, fallback: false, reason: '观测依赖变化：候选 EXE 身份变化' };
  }
  if (dependencies.usedInstalledAiaudit
    && (digestValue(prevRt.aiaudit) !== digestValue(currRt.aiaudit) || prevRt.aiauditVersion !== currRt.aiauditVersion)) {
    return { compatible: false, fallback: false, reason: '观测依赖变化：全局 aiaudit 入口或版本变化' };
  }
  if (dependencies.usedGit && digestValue(prevRt.git) !== digestValue(currRt.git)) {
    return { compatible: false, fallback: false, reason: '观测依赖变化：Git 可执行身份变化' };
  }
  if (isNpmCommand(step?.command) && digestValue(prevRt.npm) !== digestValue(currRt.npm)) {
    return { compatible: false, fallback: false, reason: '观测依赖变化：npm 可执行身份变化' };
  }

  const beforeMap = new Map((previous.inputs || []).map((item) => [item.file, item]));
  const afterMap = new Map((current.inputs || []).map((item) => [item.file, item]));

  for (const coreFile of CI_RUNNER_CORE_FILES) {
    const beforeItem = beforeMap.get(coreFile);
    const afterItem = afterMap.get(coreFile);
    if (Boolean(beforeItem) !== Boolean(afterItem)
      || (beforeItem && (beforeItem.realPath !== afterItem.realPath || beforeItem.sha256 !== afterItem.sha256))) {
      return { compatible: false, fallback: true, reason: `CI runner 核心模块变化：${coreFile}` };
    }
  }

  for (const file of dependencies.observedFiles) {
    const beforeItem = beforeMap.get(file);
    const afterItem = afterMap.get(file);
    if (!beforeItem && !afterItem) {
      if (!isTrackableInputFilePath(file)) {
        return { compatible: false, fallback: true, reason: `观测文件超出可追踪范围：${file}` };
      }
      continue;
    }
    if (!beforeItem || !afterItem
      || beforeItem.realPath !== afterItem.realPath
      || beforeItem.sha256 !== afterItem.sha256) {
      return { compatible: false, fallback: false, reason: `观测依赖变化：${file}` };
    }
  }

  for (const dir of dependencies.observedDirs) {
    if (!isTrackableInputDirPath(dir)) {
      return { compatible: false, fallback: true, reason: `观测目录超出可追踪范围：${dir}` };
    }

    const prefix = dir === '.' ? '' : `${dir}/`;
    const filterEntries = (list) => (list || [])
      .filter((item) => (prefix === '' ? true : item.file.startsWith(prefix)))
      .map((item) => `${item.file}\0${item.realPath}\0${item.sha256}`)
      .sort();
    const beforeEntries = filterEntries(previous.inputs);
    const afterEntries = filterEntries(current.inputs);
    if (beforeEntries.length !== afterEntries.length
      || beforeEntries.some((entry, idx) => entry !== afterEntries[idx])) {
      return { compatible: false, fallback: false, reason: `观测目录变化：${dir}` };
    }
  }

  const liveDirCheck = verifyObservedDirSnapshots(currRt.cwd, dependencies);
  if (!liveDirCheck.compatible) return liveDirCheck;

  return {
    compatible: true,
    basis: {
      policy: 'observed-step-dependencies-v1',
      trackerSha256: dependencies.trackerSha256,
      observedFileCount: dependencies.observedFiles.length,
      observedDirCount: dependencies.observedDirs.length,
      usedCandidate: dependencies.usedCandidate,
      usedInstalledAiaudit: dependencies.usedInstalledAiaudit,
      usedGit: dependencies.usedGit,
    },
  };
}

function createQueueExecutionWindow(queue, startIndex, jobs, failedIds = new Set()) {
  const first = queue[startIndex];
  if (jobs <= 1 || !first.step.parallelGroup) return [first];
  const firstFailed = failedIds.has(first.step.id);
  const window = [first];
  for (let index = startIndex + 1; index < queue.length; index += 1) {
    const item = queue[index];
    if (item.step.parallelGroup !== first.step.parallelGroup) break;
    if (failedIds.has(item.step.id) !== firstFailed) break;
    window.push(item);
  }
  return window;
}

function summarizeInvalidatedReasons(invalidated) {
  const counts = new Map();
  for (const item of invalidated || []) {
    const reason = String(item?.reason || '未知原因').trim() || '未知原因';
    counts.set(reason, (counts.get(reason) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 8)
    .map(([reason, count]) => `${reason}×${count}`)
    .join(' | ');
}

function normalizeOnlyStepsOption(value) {
  const rawItems = Array.isArray(value) ? value : [value];
  const ids = [];
  const seen = new Set();
  for (const rawItem of rawItems) {
    if (typeof rawItem !== 'string') throw new Error('--only 需要步骤 id 字符串。');
    for (const part of rawItem.split(',')) {
      const id = part.trim();
      if (!id) throw new Error('--only 包含空的步骤 id。');
      if (!seen.has(id)) { seen.add(id); ids.push(id); }
    }
  }
  if (ids.length === 0) throw new Error('--only 需要至少一个步骤 id。');
  return ids;
}

module.exports = {
  SCHEMA,
  TRACKER_PATH,
  getTrackerSha256,
  shouldSkipStepTracking,
  prepareStepTracking,
  finalizeStepDependencies,
  compareObservedStepInputs,
  verifyObservedDirSnapshots,
  validateStepDependenciesStructure,
  createQueueExecutionWindow,
  summarizeInvalidatedReasons,
  normalizeOnlyStepsOption,
};
