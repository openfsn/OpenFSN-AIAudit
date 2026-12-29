// @aiep verifiable-completion-and-test-effectiveness-plan#feature/acceptance-proof-runner
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { persistAcceptanceProof, readAcceptanceProof } = require('./AcceptanceProofStore.js');
const { validateAcceptanceResult } = require('./AcceptanceResultContract.js');
const { inspectVitestTestInvocation } = require('./VitestTestInvocation.js');
const { sanitizeText } = require('../EventLog/EventSchema.js');
const {
  PROOF_VERSION,
  buildAcceptanceProofEnvelope,
  estimateAcceptanceProofCapacity,
  stableStringify,
} = require('./AcceptanceProofCapacity.js');
const {
  beginAcceptanceProofFreshness,
  completeAcceptanceProofFreshness,
  finalizeAcceptanceProofFreshness,
  normalizeAcceptancePathLists,
} = require('./AcceptanceProofFreshness.js');

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const PKG_CONTROL_ENV_KEYS = new Set(['PKG_EXECPATH', 'PKG_INVOKE_NODEJS']);

function runAcceptanceProof(rawOptions) {
  const startedAt = new Date();
  try {
    if (!isRecord(rawOptions)) {
      return makeFailureProof({
        startedAt,
        code: 'E_ACCEPTANCE_RUNNER_INPUT',
        message: 'runner 输入必须是对象。',
      });
    }
    const resolution = resolveAcceptanceCommand(rawOptions);
    if (!resolution.ok) {
      const proof = makeFailureProof({
        startedAt,
        commandId: resolution.commandId,
        status: resolution.status,
        code: resolution.code,
        message: resolution.message,
        scope: resolution.scope,
      });
      return rawOptions.freshness === true
        ? deliverAcceptanceProof(rawOptions, finalizeAcceptanceProofFreshness(proof))
        : proof;
    }
    if (resolution.command.postSuccessHook && (rawOptions.freshness !== true || rawOptions.persist === false)) {
      return makeFailureProof({
        startedAt,
        command: resolution.command,
        status: 'failed',
        code: 'E_ACCEPTANCE_POST_SUCCESS_HOOK_REQUIRES_PERSISTED_FRESHNESS',
        message: 'post-success hook 要求 freshness 校验和 proof store 持久化。',
      });
    }
    if (rawOptions.freshness === true) {
      return mapExecutionResult(runResolvedCommandWithFreshness(rawOptions, resolution.command, startedAt),
        (proof) => deliverAcceptanceProof(rawOptions, proof, resolution.command));
    }
    return executeResolvedCommand(resolution.command, startedAt, rawOptions.onFailureOutput, rawOptions.executeCommand);
  } catch {
    const proof = makeFailureProof({
      startedAt,
      code: 'E_ACCEPTANCE_RUNNER_INTERNAL',
      message: 'runner 捕获到未预期的同步异常。',
    });
    return isRecord(rawOptions) && rawOptions.freshness === true
      ? deliverAcceptanceProof(rawOptions, finalizeAcceptanceProofFreshness(proof))
      : proof;
  }
}

function resolveAcceptanceCommand(rawOptions) {
  try {
    if (!isRecord(rawOptions)) {
      return resolutionFailure('failed', 'E_ACCEPTANCE_RUNNER_INPUT', 'runner 输入必须是对象。');
    }
    const commandIdResult = validateCommandId(rawOptions.commandId);
    if (!commandIdResult.ok) return commandIdResult;
    const commandId = commandIdResult.commandId;

    const repoResult = resolveRepositoryRoot(rawOptions.repoRoot);
    if (!repoResult.ok) return { ...repoResult, commandId };

    const gateConfig = isRecord(rawOptions.gateConfig) ? rawOptions.gateConfig : {};
    const profile = isRecord(gateConfig.commandProfile) ? gateConfig.commandProfile : {};
    if (profile.enabled !== true) {
      return resolutionFailure(
        'failed',
        'E_ACCEPTANCE_COMMAND_PROFILE_DISABLED',
        'commandProfile 未启用，拒绝解析验收命令。',
        commandId,
      );
    }
    const registry = profile.commands;
    if (!isRecord(registry) || !hasOwn(registry, commandId)) {
      return resolutionFailure(
        'failed',
        'E_ACCEPTANCE_COMMAND_UNKNOWN',
        'commandProfile.commands 中不存在该 commandId。',
        commandId,
      );
    }

    const normalized = normalizeAcceptanceCommandSpec(registry[commandId], repoResult, commandId);
    if (!normalized.ok) return normalized;

    const legacyCheck = compareLegacyCommand(gateConfig.acceptanceCommands, commandId, normalized.command, repoResult);
    const mapping = normalized.vitestInvocation ? { vitestInvocation: normalized.vitestInvocation } : {};
    if (!legacyCheck.ok) return { ...legacyCheck, ...mapping };
    return { ok: true, commandId, command: normalized.command, legacy: legacyCheck.legacy, ...mapping };
  } catch {
    return resolutionFailure(
      'failed',
      'E_ACCEPTANCE_COMMAND_INVALID',
      '验收命令配置读取或规范化失败。',
    );
  }
}

function listApplicableAcceptanceCommandIds(gateConfig, file) {
  const profile = isRecord(gateConfig?.commandProfile) ? gateConfig.commandProfile : {};
  const registry = isRecord(profile.commands) ? profile.commands : {};
  if (profile.enabled !== true) return [];
  const target = normalizeAcceptancePath(file);
  return Object.entries(registry)
    .filter(([, spec]) => getAcceptanceCommandScopeFiles(spec).some((item) => normalizeAcceptancePath(item) === target))
    .map(([commandId]) => commandId);
}

function listAcceptanceCommandTargetFiles(gateConfig) {
  const profile = isRecord(gateConfig?.commandProfile) ? gateConfig.commandProfile : {};
  const registry = isRecord(profile.commands) ? profile.commands : {};
  if (profile.enabled !== true) return [];
  const targets = new Set();
  for (const spec of Object.values(registry)) {
    for (const item of getAcceptanceCommandScopeFiles(spec)) {
      const normalized = normalizeAcceptancePath(item);
      if (normalized) targets.add(normalized);
    }
  }
  return [...targets].sort();
}

function normalizeAcceptanceCommandSpec(spec, repo, commandId = '') {
  if (!isRecord(spec) || !hasOwn(spec, 'command')) {
    return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', '命令规格必须自有 command 字段。', commandId);
  }
  if (hasOwn(spec, 'resultContract') && !['tap', 'vitest-json'].includes(spec.resultContract)) {
    return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'resultContract 只支持字符串 tap 或 vitest-json。', commandId);
  }
  const metadataIndependent = hasOwn(spec, 'metadataIndependent')
    ? require('./AcceptanceMetadataCompatibility.js').normalizeMetadataPolicy(spec.metadataIndependent) : undefined;
  if (metadataIndependent === null) {
    return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'metadataIndependent 必须显式声明注释策略及规范化载体路径。', commandId);
  }
  if (typeof spec.command !== 'string' || !spec.command.trim() || hasNul(spec.command)) {
    return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'command 必须是非空且不含 NUL 的字符串。', commandId);
  }

  let executable;
  let args;
  if (hasOwn(spec, 'args')) {
    if (!Array.isArray(spec.args) || spec.args.some((arg) => typeof arg !== 'string' || hasNul(arg))) {
      return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'args 必须是不含 NUL 的字符串数组。', commandId);
    }
    executable = spec.command.trim();
    args = [...spec.args];
  } else {
    const parsed = parseCommandString(spec.command);
    if (!parsed.ok) return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', parsed.message, commandId);
    [executable, ...args] = parsed.tokens;
  }

  const cwdValue = hasOwn(spec, 'cwd') ? spec.cwd : '';
  if (typeof cwdValue !== 'string' || hasNul(cwdValue)) {
    return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'cwd 必须是不含 NUL 的字符串。', commandId);
  }
  const scopeValue = hasOwn(spec, 'scope') ? spec.scope : 'changed-set';
  if (typeof scopeValue !== 'string' || !scopeValue.trim() || hasNul(scopeValue)) {
    return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'scope 必须是非空且不含 NUL 的字符串。', commandId);
  }
  const timeoutMs = hasOwn(spec, 'timeoutMs') ? spec.timeoutMs : DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    return resolutionFailure(
      'failed',
      'E_ACCEPTANCE_COMMAND_INVALID',
      `timeoutMs 必须是 1..${MAX_TIMEOUT_MS} 的整数。`,
      commandId,
    );
  }

  const cwdResult = resolveCommandCwd(repo, cwdValue, commandId);
  if (!cwdResult.ok) return cwdResult;
  const scope = scopeValue.trim();
  if (!/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(scope) || scope.length > 64) {
    return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'scope 必须是最长 64 字符的小写语义 ID。', commandId);
  }
  const postSuccessHookResult = hasOwn(spec, 'postSuccessHook')
    ? normalizePostSuccessHook(spec.postSuccessHook, repo, commandId, scope)
    : { ok: true, hook: null };
  if (!postSuccessHookResult.ok) return postSuccessHookResult;
  const postSuccessHook = postSuccessHookResult.hook;
  const configuredScopeFiles = hasOwn(spec, 'scopeFiles') ? spec.scopeFiles : undefined;
  if (postSuccessHook && configuredScopeFiles !== undefined && !Array.isArray(configuredScopeFiles)) {
    return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', '带 post-success hook 的 scopeFiles 必须是字符串数组。', commandId, scope);
  }
  let scopeFiles = configuredScopeFiles;
  if (postSuccessHook) {
    const configuredPaths = normalizeAcceptancePathLists({
      repoRoot: repo.real,
      scope,
      scopeFiles: configuredScopeFiles,
      artifacts: [],
    });
    if (!configuredPaths.ok) {
      return resolutionFailure('failed', configuredPaths.code, configuredPaths.message, commandId, scope);
    }
    scopeFiles = [...new Set([...(configuredPaths.scopeFiles || []), ...postSuccessHook.scopeFiles])].sort();
  }
  const freshnessPaths = normalizeAcceptancePathLists({
    repoRoot: repo.real,
    scope,
    scopeFiles,
    artifacts: hasOwn(spec, 'artifacts') ? spec.artifacts : undefined,
  });
  if (!freshnessPaths.ok) {
    return resolutionFailure('failed', freshnessPaths.code, freshnessPaths.message, commandId, scope);
  }
  const hashMaterial = {
    executable,
    args,
    cwd: cwdResult.relative,
    scope,
    scopeFiles: freshnessPaths.scopeFiles,
    artifacts: freshnessPaths.artifacts,
    timeoutMs,
    shell: false,
    ...(hasOwn(spec, 'resultContract') ? { resultContract: spec.resultContract } : {}),
    ...(metadataIndependent ? { metadataIndependent } : {}),
    ...(postSuccessHook ? { postSuccessHook: {
      id: postSuccessHook.id,
      sourceHash: postSuccessHook.sourceHash,
      scopeFiles: postSuccessHook.scopeFiles,
    } } : {}),
  };
  const command = {
    commandId,
    executable,
    args,
    cwdAbsolute: cwdResult.absolute,
    cwdRelative: cwdResult.relative,
    scope,
    scopeFiles: freshnessPaths.scopeFiles,
    artifacts: freshnessPaths.artifacts,
    timeoutMs,
    ...(hasOwn(spec, 'resultContract') ? { resultContract: spec.resultContract } : {}),
    ...(spec.resultContract === 'vitest-json' ? { repoRootAbsolute: repo.real } : {}),
    ...(metadataIndependent ? { metadataIndependent } : {}),
    ...(postSuccessHook ? { postSuccessHook } : {}),
    commandSpecHash: sha256Stable(hashMaterial),
  };
  if (spec.resultContract === 'vitest-json') {
    const vitestInvocation = inspectVitestTestInvocation(command, repo.real);
    if (!vitestInvocation || vitestInvocation.unavailable) {
      const message = vitestInvocation?.unavailable
        || 'vitest-json 要求真实 Vitest CLI 的单次 run、显式 config、JSON reporter、精确仓内测试路径，且 config/tests 必须在 scopeFiles 中。';
      const failed = resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', message, commandId);
      return vitestInvocation ? { ...failed, vitestInvocation } : failed;
    }
    return { ok: true, command, vitestInvocation };
  }
  return { ok: true, command };
}

function normalizePostSuccessHook(value, repo, commandId, scope) {
  const requiredKeys = ['id', 'run', 'scopeFiles'];
  if (!isRecord(value) || Object.keys(value).sort().join(',') !== requiredKeys.join(',')) {
    return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'postSuccessHook 必须恰含 id、run、scopeFiles。', commandId, scope);
  }
  if (typeof value.id !== 'string' || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(value.id) || value.id.length > 96) {
    return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'postSuccessHook.id 必须是最长 96 字符的小写语义 ID。', commandId, scope);
  }
  if (typeof value.run !== 'function' || !Array.isArray(value.scopeFiles) || value.scopeFiles.length === 0) {
    return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'postSuccessHook 要求函数 run 与非空 scopeFiles。', commandId, scope);
  }
  let runSource;
  try {
    runSource = Function.prototype.toString.call(value.run);
  } catch {
    return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'postSuccessHook.run 无法稳定绑定到命令规格。', commandId, scope);
  }
  if (!runSource || runSource.includes('[native code]')) {
    return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'postSuccessHook.run 必须具有可绑定的 JavaScript 源码。', commandId, scope);
  }
  const paths = normalizeAcceptancePathLists({
    repoRoot: repo.real,
    scope: 'changed-set',
    scopeFiles: value.scopeFiles,
    artifacts: [],
  });
  if (!paths.ok || !Array.isArray(paths.scopeFiles) || paths.scopeFiles.length === 0) {
    return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'postSuccessHook.scopeFiles 必须是有效的非空仓库相对源码列表。', commandId, scope);
  }
  for (const relative of paths.scopeFiles) {
    try {
      if (!fs.statSync(path.resolve(repo.real, ...relative.split('/'))).isFile()) throw new Error('not-file');
    } catch {
      return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'postSuccessHook.scopeFiles 必须指向当前存在的仓库文件。', commandId, scope);
    }
  }
  return {
    ok: true,
    hook: {
      id: value.id,
      run: value.run,
      runSource,
      sourceHash: sha256Buffer(Buffer.from(runSource, 'utf8')),
      scopeFiles: paths.scopeFiles,
    },
  };
}

function getAcceptanceCommandScopeFiles(spec) {
  if (!isRecord(spec)) return [];
  const files = Array.isArray(spec.scopeFiles) ? [...spec.scopeFiles] : [];
  if (isRecord(spec.postSuccessHook) && Array.isArray(spec.postSuccessHook.scopeFiles)) {
    files.push(...spec.postSuccessHook.scopeFiles);
  }
  return files;
}

function runResolvedCommandWithFreshness(options, command, startedAt) {
  const freshnessOptions = {
    repoRoot: options.repoRoot,
    engineRoot: typeof options.engineRoot === 'string'
      ? options.engineRoot
      : path.resolve(__dirname, '..', '..'),
    entryFile: typeof options.entryFile === 'string' ? options.entryFile : '',
    command,
  };
  const before = beginAcceptanceProofFreshness(freshnessOptions);
  if (!before.ok) {
    const proof = makeFailureProof({
      startedAt,
      command,
      status: before.status,
      code: before.code,
      message: before.message,
    });
    return finalizeAcceptanceProofFreshness(proof);
  }
  if (options.persist !== false) {
    const capacity = estimateAcceptanceProofCapacity({
      command,
      preSnapshot: before.preSnapshot,
      startedAt,
      includeReacceptanceBatch: options.includeReacceptanceBatch === true,
    });
    if (!capacity.ok) {
      const proof = makeFailureProof({
        startedAt,
        command,
        code: capacity.code,
        message: capacity.message,
      });
      return finalizeAcceptanceProofFreshness(proof, before.preSnapshot, capacity);
    }
  }
  return mapExecutionResult(executeResolvedCommand(command, startedAt, options.onFailureOutput, options.executeCommand), (executed) => {
  if (executed.ok !== true || executed.status !== 'passed') {
    const post = completeAcceptanceProofFreshness({
      ...freshnessOptions,
      preSnapshot: before.preSnapshot,
      proof: executed,
    });
    return finalizeAcceptanceProofFreshness(executed, before.preSnapshot, post);
  }
  const completed = completeAcceptanceProofFreshness({
    ...freshnessOptions,
    preSnapshot: before.preSnapshot,
    proof: executed,
  });
  if (completed.ok) return completed.proof;
  const proof = makeFailureProof({
    startedAt,
    command,
    status: completed.status,
    output: { stdout: executed.stdout, stderr: executed.stderr },
    exitCode: executed.exitCode,
    signal: executed.signal,
    code: completed.code,
    message: completed.message,
  });
  return finalizeAcceptanceProofFreshness(proof, before.preSnapshot, completed);
  });
}

function mapExecutionResult(result, consume) {
  return result && typeof result.then === 'function' ? result.then(consume) : consume(result);
}

function executeResolvedCommand(command, startedAt, onFailureOutput, executeCommand) {
  let outcome;
  function makeCommandFailureProof(parameters) {
    if (typeof onFailureOutput === 'function' && outcome) {
      try { onFailureOutput(buildFailureDiagnostics(outcome)); } catch { /* 诊断消费者不改变可信验收结果。 */ }
    }
    return makeFailureProof(parameters);
  }
  try {
    const internal = typeof executeCommand === 'function' ? executeCommand(command) : undefined;
    if (internal !== undefined) {
      return mapExecutionResult(internal, finishOutcome);
    }
    const childEnv = createChildEnvironment();
    const invocation = resolveCommandInvocation(command, childEnv);
    if (process.pkg && !isPackagedSelfExecutable(command.executable)) {
      // 空值阻止 pkg 包装器重新注入自身路径，避免外部进程的后代误走脚本模式。
      childEnv.PKG_EXECPATH = '';
    }
    outcome = invocation.executable ? spawnSync(invocation.executable, invocation.args, {
      cwd: command.cwdAbsolute,
      encoding: null,
      env: childEnv,
      shell: false,
      timeout: command.timeoutMs,
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
    }) : { error: { code: 'ENOENT' } };
  } catch {
    return makeCommandFailureProof({
      startedAt,
      command,
      code: 'E_ACCEPTANCE_COMMAND_EXECUTION',
      message: '验收命令启动时发生同步异常。',
    });
  }

  return finishOutcome(outcome);

  function finishOutcome(result) {
  outcome = result;
  const output = summarizeOutput(outcome);
  const errorCode = String(outcome.error?.code || '');
  if (outcome.acceptanceError) {
    return makeCommandFailureProof({ startedAt, command, output, exitCode: outcome.status,
      code: outcome.acceptanceError.code, message: outcome.acceptanceError.message });
  }
  if (errorCode === 'ETIMEDOUT') {
    return makeCommandFailureProof({
      startedAt,
      command,
      output,
      signal: outcome.signal || null,
      code: 'E_ACCEPTANCE_COMMAND_TIMEOUT',
      message: '验收命令超过 timeoutMs。',
    });
  }
  if (errorCode === 'ENOBUFS') {
    return makeCommandFailureProof({
      startedAt,
      command,
      output,
      signal: outcome.signal || null,
      code: 'E_ACCEPTANCE_COMMAND_OUTPUT_LIMIT',
      message: '验收命令输出超过 maxBuffer。',
    });
  }
  if (outcome.error) {
    const blocked = ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(errorCode);
    return makeCommandFailureProof({
      startedAt,
      command,
      output,
      signal: outcome.signal || null,
      status: blocked ? 'blocked' : 'failed',
      code: blocked ? 'E_ACCEPTANCE_COMMAND_UNAVAILABLE' : 'E_ACCEPTANCE_COMMAND_EXECUTION',
      message: blocked ? '验收命令或运行环境不可用。' : '验收命令执行失败。',
    });
  }
  if (outcome.signal) {
    return makeCommandFailureProof({
      startedAt,
      command,
      output,
      signal: outcome.signal,
      code: 'E_ACCEPTANCE_COMMAND_SIGNAL',
      message: '验收命令被 signal 终止。',
    });
  }

  const exitCode = Number.isInteger(outcome.status) ? outcome.status : null;
  if (exitCode !== 0) {
    return makeCommandFailureProof({
      startedAt,
      command,
      output,
      exitCode,
      code: 'E_ACCEPTANCE_COMMAND_FAILED',
      message: '验收命令返回非零退出码。',
    });
  }
  const semanticFailure = validateSuccessfulCommandSemantics(command, outcome);
  if (semanticFailure) {
    return makeCommandFailureProof({
      startedAt,
      command,
      output,
      exitCode,
      code: semanticFailure.code,
      message: semanticFailure.message,
    });
  }
  const passed = finalizeProof({
    startedAt,
    ok: true,
    status: 'passed',
    command,
    exitCode,
    signal: null,
    output,
    error: null,
  });
  if (outcome.reacceptanceBatch) passed.reacceptanceBatch = outcome.reacceptanceBatch;
  return passed;
  }
}

function validateSuccessfulCommandSemantics(command, outcome) {
  const contractFailure = validateAcceptanceResult(command?.resultContract, outcome.stdout, command);
  if (contractFailure) return contractFailure;
  if (!isDocDiagnoseJsonCommand(command)) return null;
  const text = toBuffer(outcome.stdout).toString('utf8').trim();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return {
      code: 'E_ACCEPTANCE_DOC_DIAGNOSE_JSON',
      message: 'doc diagnose --json 验收命令 exit 0 但 stdout 不是可解析 JSON。',
    };
  }
  if (payload?.valid !== true) {
    return {
      code: 'E_ACCEPTANCE_DOC_DIAGNOSE_INVALID',
      message: 'doc diagnose --json 验收命令 exit 0 但 JSON valid 不是 true。',
    };
  }
  if (hasDocDiagnoseSection(command) && payload?.section?.locatable !== true) {
    return {
      code: 'E_ACCEPTANCE_DOC_DIAGNOSE_SECTION',
      message: 'doc diagnose --section 验收命令 exit 0 但 JSON section.locatable 不是 true。',
    };
  }
  return null;
}

function hasDocDiagnoseSection(command) {
  const args = Array.isArray(command?.args) ? command.args.map((arg) => String(arg || '')) : [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--section' && typeof args[index + 1] === 'string' && args[index + 1]) return true;
    if (args[index].startsWith('--section=') && args[index].length > '--section='.length) return true;
  }
  return false;
}

function isDocDiagnoseJsonCommand(command) {
  const args = Array.isArray(command?.args) ? command.args.map((arg) => String(arg || '')) : [];
  if (!args.includes('--json')) return false;
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] === 'doc' && args[index + 1] === 'diagnose') return true;
  }
  return false;
}

function resolveCommandInvocation(command, env) {
  if (process.pkg && isBareNodeExecutable(command.executable)) {
    // pkg 会把裸 node 改成自身 EXE；外部测试必须使用 PATH 中的真实绝对入口。
    return { executable: resolveExternalNode(command.cwdAbsolute, env), args: command.args };
  }
  if (!isPackagedSelfExecutable(command.executable)) {
    return { executable: command.executable, args: command.args };
  }
  // pkg 自身重启必须显式回传快照入口，否则首个 CLI 参数会被兼容模式当作脚本路径。
  return { executable: process.execPath, args: [process.argv[1], ...command.args] };
}

function isBareNodeExecutable(executable) {
  return process.platform === 'win32' ? /^(?:node|node\.exe)$/i.test(executable) : executable === 'node';
}

function resolveExternalNode(cwd, env) {
  const pathKey = process.platform === 'win32'
    ? Object.keys(env).sort().find((key) => key.toUpperCase() === 'PATH')
    : 'PATH';
  if (typeof env[pathKey] !== 'string') return null;
  const name = process.platform === 'win32' ? 'node.exe' : 'node';
  const self = normalizeExecutablePath(fs.realpathSync(process.execPath));
  for (const directory of env[pathKey].split(path.delimiter)) {
    const candidate = path.resolve(cwd, directory, name);
    try {
      const real = fs.realpathSync(candidate);
      if (normalizeExecutablePath(real) === self || !fs.statSync(real).isFile()) continue;
      fs.accessSync(real, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
      return real;
    } catch {
      // 不可用的 PATH 条目不构成备用运行时，继续按原 PATH 顺序查找。
    }
  }
  return null;
}

function isPackagedSelfExecutable(executable) {
  if (!process.pkg || typeof process.argv[1] !== 'string' || !process.argv[1]) return false;
  const candidate = String(executable || '').trim();
  if (isBareAiauditExecutable(candidate)) return true;
  if (!path.isAbsolute(candidate)) return false;
  return normalizeExecutablePath(candidate) === normalizeExecutablePath(process.execPath);
}

function isBareAiauditExecutable(executable) {
  if (!executable || executable.includes('/') || executable.includes('\\')) return false;
  if (process.platform === 'win32') return /^(?:aiaudit|aiaudit\.exe)$/i.test(executable);
  return executable === 'aiaudit';
}

function normalizeExecutablePath(executable) {
  const normalized = path.normalize(executable);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function createChildEnvironment(source = process.env) {
  const childEnv = { ...source };
  for (const key of Object.keys(childEnv)) {
    const normalizedKey = key.toUpperCase();
    if (PKG_CONTROL_ENV_KEYS.has(normalizedKey) || normalizedKey === 'NODE_TEST_CONTEXT') delete childEnv[key];
  }
  return childEnv;
}

function deliverAcceptanceProof(options, proof, command = null) {
  if (options.persist === false) return proof;
  const persisted = persistAcceptanceProof({ repoRoot: options.repoRoot, proof });
  if (persisted.ok) {
    const delivered = {
      ...proof,
      proofRef: persisted.proofRef,
      persistStatus: 'persisted',
      directorySync: persisted.directorySync,
    };
    if (proof.ok !== true || proof.status !== 'passed' || proof.exitCode !== 0 || !command?.postSuccessHook) return delivered;
    const loaded = readAcceptanceProof({ repoRoot: options.repoRoot, proofRef: persisted.proofRef });
    if (!isPostSuccessProofReadbackValid(loaded, proof, command, persisted.proofRef)) {
      return failPostSuccessHook(proof, 'E_ACCEPTANCE_POST_SUCCESS_HOOK_PROOF_INVALID', '持久化 proof 回读与当前命令身份不匹配。');
    }
    let repoRoot;
    try {
      repoRoot = realpath(options.repoRoot);
    } catch {
      return failPostSuccessHook(proof, 'E_ACCEPTANCE_POST_SUCCESS_HOOK_PROOF_INVALID', 'post-success hook 的 repoRoot 无法验证。');
    }
    const context = deepFreeze({
      repoRoot,
      proofRef: persisted.proofRef,
      proofHash: loaded.proof.proofHash,
      proofRawHash: loaded.rawHash,
      proof: loaded.proof,
      commandId: loaded.proof.commandId,
      commandSpecHash: loaded.proof.commandSpecHash,
      status: loaded.proof.status,
      exitCode: loaded.proof.exitCode,
      scope: loaded.proof.scope,
    });
    try {
      const result = command.postSuccessHook.run(context);
      if (result && typeof result.then === 'function') {
        return Promise.resolve(result).then(
          () => delivered,
          () => failPostSuccessHook(proof, 'E_ACCEPTANCE_POST_SUCCESS_HOOK_FAILED', 'post-success hook 执行失败。'),
        );
      }
      return delivered;
    } catch {
      return failPostSuccessHook(proof, 'E_ACCEPTANCE_POST_SUCCESS_HOOK_FAILED', 'post-success hook 执行失败。');
    }
  }
  const failed = {
    ...proof,
    ok: false,
    status: 'failed',
    error: { code: persisted.code, message: persisted.message, signal: null },
    persistStatus: 'failed',
  };
  delete failed.proofRef;
  failed.proofHash = computeProofDeliveryHash(failed);
  return failed;
}

function isPostSuccessProofReadbackValid(loaded, proof, command, proofRef) {
  return loaded?.ok === true
    && loaded.proofRef === proofRef
    && loaded.proof?.ok === true
    && loaded.proof?.status === 'passed'
    && loaded.proof?.exitCode === 0
    && loaded.proof?.proofHash === proof.proofHash
    && loaded.proof?.commandId === command.commandId
    && loaded.proof?.commandSpecHash === command.commandSpecHash;
}

function failPostSuccessHook(proof, code, message) {
  const failed = {
    ...proof,
    ok: false,
    status: 'failed',
    error: { code, message, signal: null },
    persistStatus: 'failed',
  };
  delete failed.proofRef;
  delete failed.directorySync;
  failed.proofHash = computeProofDeliveryHash(failed);
  return failed;
}

function deepFreeze(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const item of Object.values(value)) deepFreeze(item, seen);
  return Object.freeze(value);
}

function computeProofDeliveryHash(proof) {
  const { computeAcceptanceProofHash } = require('./AcceptanceProofFreshness.js');
  return computeAcceptanceProofHash(proof);
}

function compareLegacyCommand(acceptanceCommands, commandId, authoritative, repo) {
  const registry = isRecord(acceptanceCommands) ? acceptanceCommands.commands : null;
  if (!isRecord(registry) || !hasOwn(registry, commandId)) {
    return { ok: true, legacy: 'missing' };
  }
  const legacyNormalized = normalizeAcceptanceCommandSpec(registry[commandId], repo, commandId);
  if (!legacyNormalized.ok) {
    return resolutionFailure(
      'failed',
      'E_ACCEPTANCE_COMMAND_LEGACY_INVALID',
      'legacy acceptanceCommands.commands 同 ID 规格非法。',
      commandId,
      authoritative.scope,
    );
  }
  if (legacyNormalized.command.commandSpecHash !== authoritative.commandSpecHash) {
    return resolutionFailure(
      'failed',
      'E_ACCEPTANCE_COMMAND_REGISTRY_CONFLICT',
      'legacy 与 commandProfile.commands 的同 ID 规格冲突。',
      commandId,
      authoritative.scope,
    );
  }
  return { ok: true, legacy: 'equivalent' };
}

function resolveRepositoryRoot(value) {
  if (typeof value !== 'string' || !value || hasNul(value)) {
    return resolutionFailure('blocked', 'E_ACCEPTANCE_REPO_UNAVAILABLE', 'repoRoot 不可用。');
  }
  try {
    const absolute = path.resolve(value);
    const stat = fs.statSync(absolute);
    if (!stat.isDirectory()) {
      return resolutionFailure('blocked', 'E_ACCEPTANCE_REPO_UNAVAILABLE', 'repoRoot 不是目录。');
    }
    return { ok: true, absolute, real: realpath(absolute) };
  } catch {
    return resolutionFailure('blocked', 'E_ACCEPTANCE_REPO_UNAVAILABLE', 'repoRoot 不存在或不可访问。');
  }
}

function resolveCommandCwd(repo, configuredCwd, commandId) {
  const candidate = path.resolve(repo.absolute, configuredCwd || '.');
  if (!isInside(repo.absolute, candidate)) {
    return resolutionFailure('failed', 'E_ACCEPTANCE_CWD_OUTSIDE_REPO', 'cwd 超出 repoRoot。', commandId);
  }
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isDirectory()) {
      return resolutionFailure('blocked', 'E_ACCEPTANCE_CWD_UNAVAILABLE', 'cwd 不是目录。', commandId);
    }
    const candidateReal = realpath(candidate);
    if (!isInside(repo.real, candidateReal)) {
      return resolutionFailure('failed', 'E_ACCEPTANCE_CWD_OUTSIDE_REPO', 'cwd realpath 超出 repoRoot。', commandId);
    }
    const relative = normalizeRelative(path.relative(repo.real, candidateReal));
    return { ok: true, absolute: candidateReal, relative: relative || '.' };
  } catch {
    return resolutionFailure('blocked', 'E_ACCEPTANCE_CWD_UNAVAILABLE', 'cwd 不存在或不可访问。', commandId);
  }
}

function parseCommandString(value) {
  const tokens = [];
  let token = '';
  let tokenStarted = false;
  let quote = '';
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote) {
      if (char === quote) {
        quote = '';
      } else if (char === '\\' && (value[index + 1] === quote || value[index + 1] === '\\')) {
        token += value[index + 1];
        index += 1;
      } else {
        token += char;
      }
      tokenStarted = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      tokenStarted = true;
    } else if (/\s/.test(char)) {
      if (tokenStarted) {
        tokens.push(token);
        token = '';
        tokenStarted = false;
      }
    } else {
      token += char;
      tokenStarted = true;
    }
  }
  if (quote) return { ok: false, message: 'command 字符串含未闭合引号。', tokens: [] };
  if (tokenStarted) tokens.push(token);
  if (!tokens[0]) return { ok: false, message: 'command 字符串缺少可执行文件。', tokens: [] };
  return { ok: true, tokens };
}

function makeFailureProof({ startedAt, commandId = '', status = 'failed', command = null, scope = '', output = null, exitCode = null, signal = null, code, message }) {
  return finalizeProof({
    startedAt,
    ok: false,
    status,
    commandId,
    command,
    scope,
    exitCode,
    signal,
    output: output || emptyOutput(),
    error: { code, message, signal },
  });
}

function finalizeProof(proof) {
  return buildAcceptanceProofEnvelope({ ...proof, output: proof.output || emptyOutput() });
}

function summarizeOutput(outcome) {
  const stdout = toBuffer(outcome.stdout);
  const stderr = toBuffer(outcome.stderr);
  return {
    stdout: { hash: sha256Buffer(stdout), bytes: stdout.length },
    stderr: { hash: sha256Buffer(stderr), bytes: stderr.length },
  };
}

function buildFailureDiagnostics(outcome) {
  const limit = 8192;
  let truncated = false;
  function safeLines(buffer, extractFailures = false) {
    let text = redactDiagnosticJsonValues(toBuffer(buffer).toString('utf8'))
      .replace(/-----BEGIN[^\r\n]*(?:\r?\n)?[\s\S]*?(?:-----END[^\r\n]*(?:\r?\n)?|$)/gi, '[REDACTED]\n');
    if (extractFailures) {
      try {
        const payload = JSON.parse(text);
        const failures = [payload?.failures, payload?.classification?.changedSetBlocking, payload?.report?.failures]
          .find((items) => Array.isArray(items) && items.length > 0);
        if (failures) text = redactDiagnosticJsonValues(JSON.stringify({ failures }, null, 2));
      } catch { /* 非 JSON 输出继续使用同一脱敏文本链。 */ }
    }
    return text.split(/\r?\n/).map((line) => sanitizeText(line, line.length).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ''));
  }
  const lines = safeLines(outcome.stdout, true);
  const selected = [];
  let remaining = 0;
  for (const line of lines) {
    if (/^\s*not ok\s+\d+\b/.test(line) || /^\s*(?:FAIL\b|(?:Assertion)?Error\b|error:|stack:)/.test(line)) remaining = 24;
    else if (/^\s*(?:ok\s+\d+\b|# Subtest:)/.test(line)) remaining = 0;
    if (remaining > 0) {
      if (selected.length >= 96) { truncated = true; break; }
      selected.push(line);
      remaining -= 1;
    }
  }
  if (selected.length === 0) {
    const start = lines.findIndex((line) => /^\s*失败[:：]\s*$/.test(line));
    const end = start < 0 ? -1 : lines.findIndex((line, index) => index > start && /^\s*(?:警告|信息|通过|结论)[:：]/.test(line));
    const fallback = (start < 0 ? lines : lines.slice(start, end < 0 ? undefined : end)).filter((line) => line.trim());
    if (fallback.length > 96) truncated = true;
    selected.push(...fallback.slice(0, 96));
  }
  function bounded(text) {
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length <= limit) return text;
    truncated = true;
    let end = limit;
    while ((bytes[end] & 0xc0) === 0x80) end -= 1;
    return bytes.subarray(0, end).toString('utf8');
  }
  const stderrLines = safeLines(outcome.stderr);
  if (stderrLines.length > 16) truncated = true;
  const stdoutFailure = bounded(selected.join('\n'));
  const stderrTail = bounded(stderrLines.slice(-16).join('\n'));
  return { stdoutFailure, stderrTail, truncated };
}

function redactDiagnosticJsonValues(text) {
  const keys = /"(?:token|api[-_ ]?key|access[-_ ]?token|private[-_ ]?key|secret|password|credentials?|authorization)"\s*:\s*/gi;
  let cursor = 0;
  let output = '';
  let match;
  while ((match = keys.exec(text))) {
    const start = keys.lastIndex;
    const first = text[start];
    const stack = [];
    let quoted = false;
    let escaped = false;
    let end = text.length;
    for (let index = start; index < text.length; index++) {
      const character = text[index];
      if (escaped) { escaped = false; continue; }
      if (quoted) {
        if (character === '\\') escaped = true;
        else if (character === '"') {
          quoted = false;
          if (!stack.length) { end = index + 1; break; }
        }
        continue;
      }
      if (character === '"') { quoted = true; continue; }
      if (first === '{' || first === '[') {
        if (character === '{' || character === '[') stack.push(character === '{' ? '}' : ']');
        else if (character === '}' || character === ']') {
          if (stack.pop() !== character) break;
          if (!stack.length) { end = index + 1; break; }
        }
      } else if (first !== '"' && /[,}\]\r\n]/.test(character)) { end = index; break; }
    }
    // 无法确定闭合边界时遮盖剩余输出，防止截断对象或字符串泄露。
    output += `${text.slice(cursor, start)}"[REDACTED]"`;
    cursor = end;
    keys.lastIndex = end;
  }
  return output + text.slice(cursor);
}

function emptyOutput() {
  const emptyHash = sha256Buffer(Buffer.alloc(0));
  return {
    stdout: { hash: emptyHash, bytes: 0 },
    stderr: { hash: emptyHash, bytes: 0 },
  };
}

function validateCommandId(value) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || hasNul(value)) {
    return resolutionFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'commandId 必须是规范非空字符串。');
  }
  return { ok: true, commandId: value };
}

function resolutionFailure(status, code, message, commandId = '', scope = '') {
  return { ok: false, status, code, message, commandId, scope };
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function hasNul(value) {
  return value.includes('\0');
}

function realpath(value) {
  return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function normalizeRelative(value) {
  return String(value || '').split(path.sep).join('/');
}

function normalizeAcceptancePath(value) {
  return String(value || '').trim().replace(/\\/g, '/').replace(/^\.\/+/, '');
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value === null || value === undefined) return Buffer.alloc(0);
  return Buffer.from(String(value), 'utf8');
}

function sha256Buffer(value) {
  return `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;
}

function sha256Stable(value) {
  return sha256Buffer(Buffer.from(stableStringify(value), 'utf8'));
}

module.exports = {
  MAX_OUTPUT_BYTES,
  MAX_TIMEOUT_MS,
  PROOF_VERSION,
  listAcceptanceCommandTargetFiles,
  listApplicableAcceptanceCommandIds,
  normalizeAcceptanceCommandSpec,
  resolveAcceptanceCommand,
  runAcceptanceProof,
};
