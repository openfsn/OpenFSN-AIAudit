// @aiep ts-native-test-mapping-and-delete-perf-plan#feature/ts-native-test-mapping
'use strict';

const path = require('path');
const { normalizePath } = require('../FileUtils.js');
const { resolveVitestTestInvocation } = require('./VitestTestInvocation.js');

const NODE_EXECUTABLES = new Set(['node', 'node.exe']);

// 显式禁止出现在直接脚本之后、可能误导为 Node 运行时选项的参数，防止后置选项绕过或错位配置。
const MISPLACED_NODE_FLAGS = new Set([
  '--experimental-strip-types',
  '--test',
  '--test-reporter',
  '--test-concurrency',
  '--test-name-pattern',
  '--watch',
  '-e',
  '--eval',
  '-p',
  '--print',
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--conditions',
  '-C',
  '--input-type',
]);

const MISPLACED_NODE_FLAG_PREFIXES = [
  '--experimental-strip-types=',
  '--test-reporter=',
  '--test-concurrency=',
  '--test-name-pattern=',
  '--eval=',
  '--require=',
  '--import=',
  '--loader=',
  '--experimental-loader=',
  '--conditions=',
  '--input-type=',
];

/**
 * 统一计算仓库内文件比较键；Windows 按大小写不敏感路径比对，非 Windows 精确区分大小写。
 * @param {string} file
 * @returns {string}
 */
function fileKey(file) {
  const normalized = path.resolve(file);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * 统一计算仓库相对 scoped 路径的比较键；先规范正斜杠并去除 `./` 前缀，Windows 下按大小写不敏感归一。
 * @param {string} value
 * @returns {string}
 */
function normalizeScopedPathKey(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const normalized = normalizePath(raw).replace(/\\/g, '/').replace(/^\.\/+/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * 比较两个路径是否指向同一仓内目标文件。
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function sameRepoFilePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b || a.includes('\0') || b.includes('\0')) {
    return false;
  }
  return fileKey(a) === fileKey(b);
}

function isWithinRepo(root, candidate) {
  const relative = path.relative(root, candidate);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

/**
 * 将 CLI 参数解析为仓内安全路径；拒绝绝对路径、NUL、glob、`.`/`..` 段以及越出 repoRoot 的目标。
 * @param {string} root
 * @param {string} cwd
 * @param {string} value
 * @returns {string}
 */
function resolveSafeRepoPath(root, cwd, value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || value.includes('\0')) return '';
  if (value.startsWith('-')) return '';
  const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '');
  if (
    !normalized
    || /^[a-z]:|^\//i.test(normalized)
    || /[*?\[\]{}]/.test(normalized)
    || normalized.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    return '';
  }
  const absolute = path.resolve(cwd, normalized);
  return isWithinRepo(root, absolute) && path.relative(root, absolute) !== '' ? absolute : '';
}

function isMisplacedNodeFlag(token) {
  return MISPLACED_NODE_FLAGS.has(token)
    || MISPLACED_NODE_FLAG_PREFIXES.some((prefix) => token.startsWith(prefix));
}

/**
 * 单一测试命令覆盖解析真源：
 * - 分支 A (`vitest-json`): 完整委托 Vitest 单次 JSON 契约；
 * - 分支 B (安全直接 Node 脚本): `node [--experimental-strip-types] <script>`，仅首个脚本位置参与匹配；
 * - 分支 C (安全 Node 原生测试): `node [--experimental-strip-types] --test [--test-reporter=tap] [--test-concurrency=1] <script>...`。
 * @param {object} command
 * @param {string} [repoRoot]
 * @returns {{ kind: 'vitest' | 'node-script' | 'node-test', root: string, files: string[], stripTypes: boolean, configFile?: string } | null}
 */
function resolveTestInvocation(command, repoRoot) {
  if (!command || typeof command !== 'object') return null;

  if (command.resultContract === 'vitest-json') {
    const vitest = resolveVitestTestInvocation(command, repoRoot);
    if (!vitest) return null;
    return {
      kind: 'vitest',
      root: vitest.root,
      configFile: vitest.configFile,
      files: vitest.files,
      stripTypes: false,
    };
  }

  const executable = path.basename(String(command.executable || '').trim()).toLowerCase();
  if (!NODE_EXECUTABLES.has(executable) || !Array.isArray(command.args) || command.args.length === 0) {
    return null;
  }

  const root = path.resolve(repoRoot || command.repoRootAbsolute || command.cwdAbsolute || '.');
  const cwd = path.resolve(command.cwdAbsolute || root);
  if (!isWithinRepo(root, cwd)) return null;

  let stripTypes = false;
  let isNodeTest = false;
  let reporterSeen = false;
  let concurrencySeen = false;
  let index = 0;

  for (; index < command.args.length; index += 1) {
    const token = command.args[index];
    if (typeof token !== 'string' || !token || token !== token.trim() || token.includes('\0')) return null;
    if (!token.startsWith('-')) break;
    if (token === '--experimental-strip-types') {
      if (stripTypes) return null;
      stripTypes = true;
    } else if (token === '--test') {
      if (isNodeTest) return null;
      isNodeTest = true;
    } else if (token === '--test-reporter=tap') {
      if (reporterSeen) return null;
      reporterSeen = true;
    } else if (token === '--test-concurrency=1') {
      if (concurrencySeen) return null;
      concurrencySeen = true;
    } else {
      // 仅允许白名单内的安全 Node 选项，拒绝 -e/-p/-r/--import/--loader/--eval 等注入参数。
      return null;
    }
  }

  if (index >= command.args.length) return null;
  if (!isNodeTest && (reporterSeen || concurrencySeen)) return null;

  if (isNodeTest) {
    const files = [];
    for (let argIndex = index; argIndex < command.args.length; argIndex += 1) {
      const resolved = resolveSafeRepoPath(root, cwd, command.args[argIndex]);
      if (!resolved) return null;
      files.push(resolved);
    }
    return {
      kind: 'node-test',
      root,
      files,
      stripTypes,
    };
  }

  const script = resolveSafeRepoPath(root, cwd, command.args[index]);
  if (!script) return null;
  for (let argIndex = index + 1; argIndex < command.args.length; argIndex += 1) {
    const trailing = command.args[argIndex];
    if (typeof trailing !== 'string' || trailing.includes('\0') || isMisplacedNodeFlag(trailing.trim())) {
      return null;
    }
  }

  return {
    kind: 'node-script',
    root,
    files: [script],
    stripTypes,
  };
}

/**
 * 判断已解析测试命令是否实际执行了指定的仓内目标测试文件。
 * @param {object} command
 * @param {string} repoRoot
 * @param {string} testPath
 * @returns {boolean}
 */
function commandInvokesTest(command, repoRoot, testPath) {
  const invocation = resolveTestInvocation(command, repoRoot);
  if (!invocation) return false;
  const expected = resolveSafeRepoPath(invocation.root, invocation.root, testPath);
  if (!expected) return false;
  return invocation.files.some((file) => sameRepoFilePath(file, expected));
}

/**
 * 判断已解析测试命令的显式 scopeFiles 是否实际覆盖目标测试路径。
 * @param {object} command
 * @param {string} repoRoot
 * @param {string} testPath
 * @returns {boolean}
 */
function commandScopeCoversTest(command, repoRoot, testPath) {
  if (!command || typeof command !== 'object' || !Array.isArray(command.scopeFiles) || command.scopeFiles.length === 0) {
    return false;
  }
  const root = path.resolve(repoRoot || command.repoRootAbsolute || command.cwdAbsolute || '.');
  const expected = resolveSafeRepoPath(root, root, testPath);
  if (!expected) return false;
  return command.scopeFiles.some((item) => {
    const scoped = resolveSafeRepoPath(root, root, item);
    return Boolean(scoped) && sameRepoFilePath(scoped, expected);
  });
}

module.exports = {
  commandInvokesTest,
  commandScopeCoversTest,
  normalizeScopedPathKey,
  resolveTestInvocation,
  sameRepoFilePath,
};
