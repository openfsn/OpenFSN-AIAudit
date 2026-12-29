// @aiep typescript-test-runner-mapping-plan#feature/coverage
const fs = require('fs');
const path = require('path');

const TEST_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
const SUPPORTED_VITEST_VERSIONS = '2.1.4 或 3.2.x';
const COUNT_FIELDS = ['numTotalTests', 'numPassedTests', 'numFailedTests', 'numPendingTests', 'numTodoTests',
  'numTotalTestSuites', 'numPassedTestSuites', 'numFailedTestSuites', 'numPendingTestSuites'];

// 只识别真实 CLI 的单次 run；声明、argv 提及与任意包装脚本均不构成测试覆盖。
function resolveVitestTestInvocation(command, repoRoot) {
  const invocation = inspectVitestTestInvocation(command, repoRoot);
  return invocation && !invocation.unavailable ? invocation : null;
}

function inspectVitestTestInvocation(command, repoRoot) {
  if (command?.resultContract !== 'vitest-json'
    || !['node', 'node.exe'].includes(path.basename(String(command.executable || '')).toLowerCase())
    || !Array.isArray(command.args) || command.args[1] !== 'run') return null;
  const root = path.resolve(repoRoot || command.repoRootAbsolute || command.cwdAbsolute || '.');
  const cwd = path.resolve(command.cwdAbsolute || root);
  if (!inside(root, cwd)) return null;
  const script = command.args[0];
  if (typeof script !== 'string' || script.startsWith('-') || path.basename(script).toLowerCase() !== 'vitest.mjs') return null;
  let config = '';
  let reporter = '';
  const targets = [];
  for (let index = 2; index < command.args.length; index += 1) {
    const argument = command.args[index];
    if (typeof argument !== 'string' || !argument || argument !== argument.trim()) return null;
    if (argument === '--config' || argument.startsWith('--config=')) {
      if (config) return null;
      config = argument === '--config' ? command.args[++index] : argument.slice('--config='.length);
      if (!config) return null;
    } else if (argument === '--reporter' || argument.startsWith('--reporter=')) {
      if (reporter) return null;
      reporter = argument === '--reporter' ? command.args[++index] : argument.slice('--reporter='.length);
      if (reporter !== 'json') return null;
    } else {
      if (argument.startsWith('-')) return null;
      targets.push(argument);
    }
  }
  if (!config || reporter !== 'json' || targets.length === 0) return null;
  const configFile = repositoryArgument(root, cwd, config);
  const files = targets.map((item) => repositoryArgument(root, cwd, item));
  if (!configFile || files.some((item) => !item || !TEST_EXTENSIONS.has(path.extname(item).toLowerCase()))) return null;
  const keys = files.map(fileKey);
  if (new Set(keys).size !== keys.length) return null;
  const scope = new Set((Array.isArray(command.scopeFiles) ? command.scopeFiles : [])
    .filter((item) => typeof item === 'string').map((item) => fileKey(path.resolve(root, item))));
  if (![configFile, ...files].every((item) => scope.has(fileKey(item)))) return null;
  const unavailable = checkVitestCli(path.resolve(cwd, script));
  return { root, configFile, files, ...(unavailable ? { unavailable } : {}) };
}

function checkVitestCli(script) {
  const invalidEntry = 'Vitest 包或 CLI 入口无效。';
  try {
    const packageRoot = path.dirname(script);
    const metadata = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
    const bin = typeof metadata.bin === 'string' ? metadata.bin : metadata.bin?.vitest;
    if (metadata.name !== 'vitest' || typeof bin !== 'string'
      || fileKey(path.resolve(packageRoot, bin)) !== fileKey(script) || !fs.statSync(script).isFile()) return invalidEntry;
    const version = metadata.version;
    if (typeof version !== 'string' || !/^\d{1,10}\.\d{1,10}\.\d{1,10}(?:[-+][0-9A-Za-z.+-]{1,50})?$/.test(version)) {
      return invalidEntry;
    }
    return version === '2.1.4' || /^3\.2\.\d+$/.test(version)
      ? '' : `Vitest ${version} 不受支持，支持 ${SUPPORTED_VITEST_VERSIONS}。`;
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(error?.code) ? '项目未安装映射所指的 Vitest 包或 CLI 入口。' : invalidEntry;
  }
}

function repositoryArgument(root, cwd, value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || value.includes('\0')) return '';
  const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || /^[a-z]:|^\//i.test(normalized) || /[*?\[\]{}]/.test(normalized)
    || normalized.split('/').some((part) => !part || part === '.' || part === '..')) return '';
  const absolute = path.resolve(cwd, normalized);
  return inside(root, absolute) ? absolute : '';
}

function inside(root, file) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

function fileKey(file) {
  const normalized = path.resolve(file);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function validateVitestResult(output, command) {
  const invocation = resolveVitestTestInvocation(command);
  if (!invocation) return resultFailure(`命令不满足受支持的 Vitest 单次 JSON 验收合同（${SUPPORTED_VITEST_VERSIONS}）。`);
  let result;
  try { result = JSON.parse(Buffer.isBuffer(output) ? output.toString('utf8') : String(output ?? '')); }
  catch { return resultFailure('Vitest stdout 不是完整 JSON。'); }
  if (!result || Array.isArray(result) || result.success !== true || !Array.isArray(result.testResults)
    || COUNT_FIELDS.some((field) => !Number.isSafeInteger(result[field]) || result[field] < 0)) {
    return resultFailure('Vitest JSON 缺少成功状态、文件结果或有效计数。');
  }
  const counts = { passed: 0, failed: 0, skipped: 0, todo: 0 };
  const passedFiles = new Set();
  const seenFiles = new Set();
  for (const file of result.testResults) {
    if (!file || typeof file.name !== 'string' || !path.isAbsolute(file.name)
      || !inside(invocation.root, file.name) || seenFiles.has(fileKey(file.name))
      || file.status !== 'passed' || !Array.isArray(file.assertionResults)
      || (file.message !== undefined && file.message !== '')) return resultFailure('Vitest 文件结果无效、重复或失败。');
    const key = fileKey(file.name);
    seenFiles.add(key);
    let passed = 0;
    for (const assertion of file.assertionResults) {
      if (!assertion || !Object.hasOwn(counts, assertion.status)
        || !Array.isArray(assertion.failureMessages) || assertion.failureMessages.length > 0) {
        return resultFailure('Vitest 断言结果无效或包含失败。');
      }
      counts[assertion.status] += 1;
      if (assertion.status === 'passed') passed += 1;
    }
    if (passed > 0) passedFiles.add(key);
  }
  const total = counts.passed + counts.failed + counts.skipped + counts.todo;
  if (total === 0 || counts.failed || counts.todo || result.numFailedTestSuites
    || result.numTotalTests !== total || result.numPassedTests !== counts.passed
    || result.numFailedTests !== counts.failed || result.numPendingTests !== counts.skipped
    || result.numTodoTests !== counts.todo
    || result.numTotalTestSuites !== result.numPassedTestSuites + result.numFailedTestSuites + result.numPendingTestSuites) {
    return resultFailure('Vitest 汇总计数与实际断言不一致，或存在失败、TODO、零测试。');
  }
  if (invocation.files.some((file) => !passedFiles.has(fileKey(file)))) {
    return resultFailure('声明的每个目标测试文件都必须出现且至少有一条实际通过断言；排除、全跳过或仅其他文件通过均无效。');
  }
  return null;
}

function resultFailure(message) { return { code: 'E_ACCEPTANCE_RESULT_VITEST', message }; }

module.exports = { inspectVitestTestInvocation, resolveVitestTestInvocation, validateVitestResult };
