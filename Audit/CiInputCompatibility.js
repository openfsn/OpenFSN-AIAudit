// @aiep single-document-logical-transaction-plan#feature/integration
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ciStepInputProfile, reviewedCiInput } = require('./CiInputScopes.js');

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const digest = (value) => hash(JSON.stringify(value));
const TEST_PREFIX = 'Tests/';

function assertNativeIdentity(identity) {
  if (!identity || !identity.runtime || !Array.isArray(identity.inputs) || !Array.isArray(identity.steps)) throw new Error('原生输入身份字段缺失');
  const names = new Set();
  for (const input of identity.inputs) {
    if (!input || typeof input.file !== 'string' || !input.file || names.has(input.file) || typeof input.realPath !== 'string' || !/^[a-f0-9]{64}$/.test(input.sha256)) throw new Error('原生输入身份无效或重复');
    names.add(input.file);
  }
  const inputs = identity.inputs.map(({ file, realPath, sha256 }) => ({ file, realPath, sha256 }));
  if (identity.digest !== digest({ runtime: identity.runtime, inputs, steps: identity.steps })) throw new Error('原生输入身份摘要不符');
}

function testEntry(step) {
  if (!/^(?:node(?:\.exe)?|.*[/\\]node(?:\.exe)?)$/i.test(step.command)) return null;
  const args = step.args || [];
  if (args.some((arg) => ['-e', '--eval', '-p', '--print'].includes(arg))) return null;
  const entry = args.find((arg) => !arg.startsWith('-') && /\.[cm]?js$/.test(arg));
  return entry && entry.replace(/\\/g, '/').startsWith(TEST_PREFIX) ? entry.replace(/\\/g, '/') : null;
}

function testClosure(identity, step, inputs) {
  const entry = testEntry(step);
  if (!entry) return null;
  const files = new Set();
  const pending = [entry];
  while (pending.length) {
    const file = pending.pop();
    if (files.has(file)) continue;
    const input = inputs.get(file);
    if (!input || !file.startsWith(TEST_PREFIX)) return null;
    let source;
    try {
      const bytes = fs.readFileSync(path.join(identity.runtime.cwd, file));
      if (hash(bytes) !== input.sha256) return null;
      source = bytes.toString('utf8');
    } catch { return null; }
    files.add(file);
    // 无 AST 时只接纳明确的静态导入闭包；文件/进程/动态模块能力回退整个测试集合。
    if (/\b(?:child_process|fs(?:\/promises)?)\b|\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|readFile|readFileSync|readdir|readdirSync|createReadStream)\s*\(/.test(source)) return null;
    const references = [];
    for (const match of source.matchAll(/\b(?:import|export)\s+(?:[^;\n]*?\s+from\s*)?['"]([^'"]+)['"]/g)) references.push(match[1]);
    const dynamic = [...source.matchAll(/\b(?:require|import)\s*\(([^)]*)\)/g)];
    for (const match of dynamic) {
      const literal = /^\s*(['"])([^'"]+)\1\s*$/.exec(match[1]);
      if (!literal) return null;
      references.push(literal[2]);
    }
    if (/\b(?:createRequire|eval|Function|Worker|process|globalThis|global|module)\b/.test(source)) return null;
    if (/\brequire\b/.test(source.replace(/\brequire\s*\(\s*(['"])[^'"]+\1\s*\)/g, ''))) return null;
    const withoutImports = source.replace(/\b(?:import|export)\s+(?:[^;\n]*?\s+from\s*)?['"][^'"]+['"]/g, '').replace(/\bimport\s*\(\s*(['"])[^'"]+\1\s*\)/g, '');
    const withoutDeclarations = withoutImports.replace(/\bexport\s+(?=(?:default\b|(?:async\s+)?function\b|class\b|(?:const|let|var)\b))/g, '');
    if (/\b(?:import|export)\b/.test(withoutDeclarations)) return null;
    for (const reference of references) {
      if (/^(?:node:)?(?:assert(?:\/strict)?|path|url|util|crypto|os|buffer)$/.test(reference)) continue;
      if (!reference.startsWith('.')) return null;
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), reference));
      const dependency = [resolved, `${resolved}.js`, `${resolved}.mjs`, `${resolved}/index.js`].find((candidate) => inputs.has(candidate));
      if (!dependency) return null;
      if (!dependency.startsWith(TEST_PREFIX)) return null;
      pending.push(dependency);
    }
  }
  return files;
}

function compareCiInputs(previous, current, step, { steps = [] } = {}) {
  const profile = ciStepInputProfile(step);
  const before = new Map(previous.inputs.map((input) => [input.file, input]));
  const after = new Map(current.inputs.map((input) => [input.file, input]));
  const runtimeBefore = { ...previous.runtime };
  const runtimeAfter = { ...current.runtime };
  const selectedCommand = (runtime) => (runtime.commands || []).find((item) => item.command === step.command)
    || (step.command === runtime.node?.path ? { command: step.command, entry: runtime.node } : null);
  const commandBefore = selectedCommand(runtimeBefore);
  const commandAfter = selectedCommand(runtimeAfter);
  delete runtimeBefore.commands; delete runtimeAfter.commands;
  if (profile?.sourceOnly === true) {
    delete runtimeBefore.aiaudit; delete runtimeBefore.aiauditVersion;
    delete runtimeAfter.aiaudit; delete runtimeAfter.aiauditVersion;
    delete runtimeBefore.candidate; delete runtimeAfter.candidate;
  }
  let pathBinding = null;
  const pathFields = (runtime) => Object.fromEntries(Object.entries(runtime.environment || {}).filter(([key]) => /^path$/i.test(key)));
  if (digest(pathFields(runtimeBefore)) !== digest(pathFields(runtimeAfter)) && profile?.pathCommands?.length) {
    const complete = profile.pathCommands.every((name) => {
      const first = runtimeBefore[name], second = runtimeAfter[name];
      return first && second && !first.missing && !second.missing && typeof first.path === 'string'
        && /^[a-f0-9]{64}$/.test(first.sha256) && Number.isSafeInteger(first.size)
        && digest(first) === digest(second);
    });
    if (complete) {
      pathBinding = { policy: 'declared-command-bindings-v1', commands: profile.pathCommands,
        beforeRawHashes: pathFields(runtimeBefore), afterRawHashes: pathFields(runtimeAfter) };
      runtimeBefore.environment = Object.fromEntries(Object.entries(runtimeBefore.environment || {}).filter(([key]) => !/^path$/i.test(key)));
      runtimeAfter.environment = Object.fromEntries(Object.entries(runtimeAfter.environment || {}).filter(([key]) => !/^path$/i.test(key)));
    }
  }
  if (!commandBefore || !commandAfter || digest(runtimeBefore) !== digest(runtimeAfter) || digest(commandBefore) !== digest(commandAfter)) return { compatible: false, reason: '该项运行环境或命令身份变化' };
  const closure = testClosure(current, step, after);
  const entries = new Set(steps.map(testEntry).filter(Boolean));
  const excluded = [];
  const reviewed = [];
  for (const file of new Set([...before.keys(), ...after.keys()])) {
    const oldInput = before.get(file), newInput = after.get(file);
    if (oldInput && newInput && oldInput.sha256 === newInput.sha256 && oldInput.realPath === newInput.realPath) continue;
    if (profile?.testInputs && file.startsWith(TEST_PREFIX) && !profile.testInputs.has(file)
      || profile?.privateTests?.has(file)) { excluded.push(file); continue; }
    if (closure && entries.has(file) && !closure.has(file)) { excluded.push(file); continue; }
    const basis = reviewedCiInput(file, oldInput, newInput, before, after, profile, { repoRoot: current.runtime.cwd });
    if (basis) { reviewed.push({ file, beforeRawHash: oldInput?.sha256 || null, afterRawHash: newInput?.sha256 || null, basis }); continue; }
    return { compatible: false, reason: `相关输入变化：${file}` };
  }
  return { compatible: true, basis: { policy: 'conservative-step-inputs-v1', excludedIndependentTests: excluded, reviewedRunnerInputs: reviewed, sourceOnly: profile?.sourceOnly === true, ...(pathBinding ? { pathBinding } : {}) } };
}

module.exports = { assertNativeIdentity, compareCiInputs };
