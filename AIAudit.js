#!/usr/bin/env node
// @aiep m1-workspace-skeleton-plan#feature/init-git-repo-root-bootstrap

/**
 * AI development audit entry（OFSL 默认审计 CLI 主入口）。
 *
 * ## 角色与执行链（自述）
 *
 * 本文件承担 **Trust Loop v1.3-core + Level-2 执行锁** 在进程边界上的**唯一出口**（与
 * `docs/audit/architecture/0001-trust-loop-v13.md` **Architecture §2.1（H-TL-1～H-TL-5）** 对齐，含 **Exit Authority Lock / H-TL-5**）：
 *
 * 1. **调用链（单一管线）**：`loadMergedAuditConfig` → `createAuditContext` → **`runRules`**（`Audit/RuleRunner.js`，
 *    内建稳定排序、每规则 Proof、`aggregateStatus` / `runOutcome` / `primaryRuleId`、只读 **DCF**、可选落盘
 *    `ruleSetHash` / `dcfAnchorHash` / `execution.orderedContracts` 等，见附录 **A.4c**、**A.14**）→ `printReport`。
 * 2. **退出码真源**：仅由本文件 **`resolveAuditExitCode(report)`** 映射后在顶层设置 **`process.exitCode`**——
 *    **DCF 自洽性违例（`consistencyState==='inconsistent'`）→ 3**（Engine 内部错误，优先于一切 scope）；**结构级 `document-gate` scope 失败 → 2**（含 template contract 等结构级；与规则失败 **1** 区分）；**`runOutcome === 'fail'` 或存在 failures → 1**；否则 **0**。
 *    规则 `check` 内禁止 `process.exit` / 禁止写 `process.exitCode`（**P14**；CI 由 `Tests/AuditIntegration/CheckAuditRulesNoProcessExit.mjs` 静态约束）。
 * 3. **事后校验**：`npm run verify:trust-loop -- --manifest <run-manifest-o__*.json>`（`Audit/TrustLoop/VerifyTrustArtifactsCli.js`）。
 *
 * ## 测试专用环境变量（非生产）
 *
 * - `OFSL_AUDIT_TEST_EMPTY_RULES=1`：清空 `ConfigurableRules`，仅保留 Trust 契约中的 `__trust_environment`。
 * - `OFSL_AUDIT_TEST_RULES_FILTER=a,b`：按规则名逗号过滤。
 *
 * ## 文档与配置
 *
 * - 协议与 H-TL 索引：`docs/audit/architecture/0001-trust-loop-v13.md`
 * - 接入与维护：`README.md`；项目规则：`ai-audit.config.js`（或 `--config` 指定）。
 * - 可复用实现目录：`Audit/`
 *
 * Usage:
 *   node packages/aiaudit/AIAudit.js
 *   node packages/aiaudit/AIAudit.js --commit-msg "docs: update audit docs"
 *   node packages/aiaudit/AIAudit.js --commit-msg-file .git/COMMIT_EDITMSG
 *   node packages/aiaudit/AIAudit.js --config packages/aiaudit/AiAudit.config.js
 */

const {
  loadAuditConfig,
  loadMergedAuditConfig,
  mergeAuditConfig,
  resolveAuditRoot,
  resolveConfigPath,
  isEngineDevRepo,
  getHostRoot,
  ensureHostReady,
  normalizeAllowedRootDir,
  rewriteAllowedRootDirsConfigSource,
  writeFileAtomically,
} = require('./Audit/AuditConfig.js');
const auditDefaults = require('./AuditDefaults.config.js');
const hostDefaults = require('./bootstrap/AiAudit.host.defaults.js');
const { findDocPhaseUnsupportedOptions } = require('./Audit/DocPhaseOptions.js');
const { resolveGitHookPaths } = require('./GitHooks/Shared/GitHookPaths.js');
const {
  resolveRepoRoot,
  checkHostReady,
  HOST_CONFIG_FILE,
  HOST_TEMPLATES_DIR,
  HOST_ALLOWLIST_FILE,
  DEFAULT_HOST_CONFIG_CONTENT,
  HOST_CONFIG_SCAFFOLD_VERSION,
  readHostConfigScaffoldVersion,
  writeHostConfigUpgradeSidecar,
  BOOTSTRAP_TEMPLATE_IDS,
  resolveEngineTemplatesDir,
  findTemplateSource,
  materializeTemplateStore,
  sha256File,
  PROJECT_PROMPT_FILE,
  isAiepManagedDoc,
  ensureProjectPromptSeed,
  ensureEditorSkills,
  diagnoseEditorSkills,
} = require('./Audit/HostBootstrap.js');
const { inspectEditorPrompts } = require('./Audit/EditorPrompts.js');
const path = require('path');
const { createAuditContext, computeConfigHealth } = require('./Audit/AuditContext.js');
const { createAuditSession } = require('./Audit/AuditSession.js');
const { normalizePath } = require('./Audit/FileUtils.js');
const { printReport } = require('./Audit/ReportPrinter.js');
const {
  formatInitText,
  formatInstallGlobalText,
  formatDoctorText,
  createInitStreamPresenter,
  createInstallGlobalStreamPresenter,
} = require('./Audit/CliPresenter.js');
const { runRules } = require('./Audit/RuleRunner.js');
const { configurableRules } = require('./Audit/Rules/ConfigurableRules.js');
const {
  createCommandTelemetry,
  buildCommandOutputSummary,
  normalizeTokenOutputMinChars,
  DEFAULT_DIAGNOSTICS_TOKEN_OUTPUT_MIN_CHARS,
} = require('./Audit/EventLog/CommandTelemetry.js');
const packageJson = require('./package.json');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { TextDecoder } = require('util');
const {
  assertStagedScopeUnchanged,
  captureStagedScope,
} = require('./Audit/StagedGitScope.js');
const { assertGitPathsRepresentable, git, isExplicitUnbornHeadError, isGitRepo, splitNul } = require('./Audit/GitUtils.js');
const {
  collectProtectedGitChanges,
  collectRelatedGovernanceChanges,
} = require('./Audit/ProtectedGitChanges.js');
// CLI 展示文案（横幅 + help）的单一真源，便于非开发者改中文提示，见 CliText.js。
const {
  BRAND,
  TAGLINE,
  LABELS,
  HELP_ENTRIES,
  CORE_COMMANDS,
  QUICKSTART,
  COMMANDS,
  EXAMPLES,
  OPTIONS,
  COMMAND_HELP,
} = require('./CliText.js');
const {
  printVerifyTrustArtifactsResult,
  verifyTrustArtifactsCommand,
} = require('./Audit/TrustLoop/VerifyTrustArtifactsCommand.js');
const { runFastVerifyCommand } = require('./Audit/VerifyCommand.js');
const { buildStagedSecretsPayload } = require('./Audit/Security/StagedSecretsCommand.js');
const {
  buildDocTaskInitPayload,
  buildDocClosePayload,
  runDocCreateCommand,
  runDocCloseoutCommand,
  runDocStageCloseoutCommand,
} = require('./Audit/DocCommand.js');
const {
  buildDocListPayload,
  buildDocShowPayload,
  buildDocArchivePayload,
  DOC_SHOW_SECTION_MAX_LIMIT,
} = require('./Audit/DocReadArchiveCommand.js');
const { buildDocSearchPayload } = require('./Audit/DocSearchCommand.js');
const { buildDocDiagnosePayload } = require('./Audit/DocDiagnoseCommand.js');
const { runDocUpdateCommand, runDocRefreshProofsCommand } = require('./Audit/DocUpdateCommand.js');
const { runDocRetireAcceptanceCommand } = require('./Audit/DocRetireAcceptanceCommand.js');
const { runDocSplitSectionCommand } = require('./Audit/DocSplitSectionCommand.js');
const { discoverManagedDocumentsForRead } = require('./Audit/DocumentGate/DocumentGate.js');
const { getDocumentGateConfig } = require('./Audit/DocumentGate/DocumentGateConfig.js');
const { runAcceptanceProof } = require('./Audit/Acceptance/AcceptanceProofRunner.js');
const {
  getSelfAuditArgs, prepareAcceptanceAuditContext, bindAcceptanceAuditContext, getAcceptanceAuditBatch,
  executeAcceptanceAuditInWorker,
} = require('./Audit/Acceptance/AcceptanceAuditContext.js');
const { buildDiagnosticsPayload } = require('./Audit/EventLog/DiagnosticsCommand.js');
const {
  formatDiagnosticsTextPayload,
  prepareDiagnosticsPayloadForOutput,
  serializeDiagnosticsJsonPayload,
} = require('./Audit/EventLog/DiagnosticsOutputBudget.js');
const {
  buildEngineSnapshot,
  buildEngineSnapshotChecks,
} = require('./Audit/EngineSnapshot.js');
const { buildDoctorAcceptanceCommands, buildDoctorEngineIdentity } = require('./Audit/DoctorEngineIdentity.js');

/**
 * 测试专用：空规则表 / 按名称过滤（仅当环境变量设置，不用于生产）。
 * OFSL_AUDIT_TEST_EMPTY_RULES=1 → 无 ConfigurableRules，仅 __trust_environment。
 * OFSL_AUDIT_TEST_RULES_FILTER=a,b → 仅保留列出的规则名。
 */
function getConfigurableRulesForRun(loadedProfiles) {
  if (process.env.OFSL_AUDIT_TEST_EMPTY_RULES === '1') {
    return [];
  }
  // loadedProfiles 为 Profile 对象数组（§17），提取 id 集合用于规则过滤
  const raw = loadedProfiles || [];
  const profileIds = new Set(
    raw.map((p) => (p && typeof p === 'object' ? p.id : String(p || ''))).filter(Boolean),
  );
  const filter = process.env.OFSL_AUDIT_TEST_RULES_FILTER;
  let rules = configurableRules;
  if (filter && String(filter).trim()) {
    const allow = new Set(
      String(filter)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    );
    rules = rules.filter((r) => allow.has(r.name));
  }
  return rules.filter((r) => !r.profileRequired || profileIds.has(r.profileRequired));
}

async function main(rawArgs = process.argv.slice(2), hooks = {}) {
  const options = parseArgs(rawArgs);
  const outputMeter = createCliOutputMeter();
  const telemetry = createCommandTelemetry({
    rawArgs,
    options,
    repoRoot: resolveTelemetryRepoRoot(options),
    runtime: { aiauditVersion: packageJson.version, packaged: Boolean(process.pkg) },
  });
  telemetry.start();
  const signals = registerTelemetrySignalHandlers(telemetry);
  const invocationState = { tokenOutputMinChars: null };
  let execution;
  outputMeter.start();
  try {
    execution = await (hooks.dispatch || dispatchMain)(rawArgs, options, telemetry, invocationState);
  } catch (error) {
    execution = handleTopLevelCliError(error);
  } finally {
    outputMeter.stop();
    signals.cleanup();
  }
  const signalExitCode = signals.exitCode();
  if (signalExitCode !== null) return signalExitCode;
  execution = attachCommandOutputSummary(execution, outputMeter, options, rawArgs, invocationState);
  telemetry.finish(execution);
  return execution.exitCode;
}

async function dispatchMain(rawArgs, options, telemetry, invocationState = null) {
  try {
    return await dispatchMainCommand(rawArgs, options, telemetry, invocationState);
  } finally {
    ensureInvocationTokenOutputMinChars(invocationState);
  }
}

async function dispatchMainCommand(rawArgs, options, telemetry, invocationState = null) {
  if (options.error) {
    console.error(options.error);
    console.error(getHelpHint());
    return {
      exitCode: 2,
      parseStatus: 'rejected',
      usageError: true,
      diagnostic: { code: 'CLI_USAGE_ERROR', messagePreview: options.error },
    };
  }
  // 零参数：pkg exe 进交互模式；开发模式 / 非 pkg 打横幅退出（不审计，退出码 0）。
  if (rawArgs.length === 0) {
    if (process.pkg) {
      await runInteractiveMode();
      return { exitCode: 0, parseStatus: 'accepted' };
    }
    console.log(getBannerText());
    return { exitCode: 0, parseStatus: 'accepted' };
  }
  if (options.help) {
    console.log(getHelpText(options));
    return { exitCode: 0, parseStatus: 'accepted' };
  }
  if (options.version) {
    console.log(`${packageJson.name} ${packageJson.version}`);
    return { exitCode: 0, parseStatus: 'accepted' };
  }
  if (options.command === 'install') {
    const streamPresenter = (!options.json && !options.forAgent)
      ? createInstallGlobalStreamPresenter({
        quiet: Boolean(options.quietExplicit),
        version: packageJson.version,
      })
      : null;
    const payload = commandInstall(options, { streamPresenter });
    if (!streamPresenter) printCommandPayload(payload, options);
    return commandPayloadExecution(payload);
  }
  if (options.command === 'init') {
    const streamPresenter = (!options.json && !options.forAgent)
      ? createInitStreamPresenter({
        quiet: Boolean(options.quietExplicit),
        version: packageJson.version,
      })
      : null;
    const payload = await commandInit(options, invocationState, { streamPresenter });
    if (!streamPresenter) printCommandPayload(payload, options);
    return commandPayloadExecution(payload);
  }
  if (options.command === 'doctor') {
    const payload = await commandDoctor(options, invocationState);
    printCommandPayload(payload, options);
    if (payload.ok === false) {
      return {
        exitCode: 2,
        category: 'environment_error',
        diagnostic: { code: payload.code || 'DOCTOR_FAILED', messagePreview: payload.message || 'doctor failed' },
      };
    }
    return { exitCode: 0, parseStatus: 'accepted' };
  }
  if (options.command === 'config' && (options.subcommand === 'explain' || options.subcommand === 'allow-root')) {
    const payload = options.subcommand === 'explain'
      ? commandConfigExplain(options, invocationState)
      : commandConfigAllowRoot(options, invocationState);
    printCommandPayload(payload, options);
    return commandPayloadExecution(payload);
  }
  if (options.command === 'explain') {
    const payload = await commandExplainRule(options, invocationState);
    printCommandPayload(payload, options);
    return commandPayloadExecution(payload);
  }
  if (options.command === 'doc') {
    const payload = await commandDoc(options, invocationState);
    printCommandPayload(payload, options);
    if (payload.ok === false) {
      const exitCode = Number.isInteger(Number(payload.exitCode)) ? Number(payload.exitCode) : 2;
      return {
        exitCode,
        category: payload.category || '',
        governanceBlocked: payload.category === 'governance_blocked'
          || (Array.isArray(payload.blockingReasons) && payload.blockingReasons.length > 0),
        diagnostic: {
          code: payload.code || payload.blockingReasons?.[0] || 'DOC_COMMAND_FAILED',
          messagePreview: payload.message || 'doc command failed',
        },
      };
    }
    return { exitCode: 0, parseStatus: 'accepted' };
  }
  if (options.command === 'acceptance') {
    const payload = await commandAcceptance(options, invocationState);
    printCommandPayload(payload, options);
    const exitCode = resolveAcceptanceCliExitCode(payload);
    return {
      exitCode,
      governanceBlocked: payload.status === 'blocked',
      category: exitCode === 1 ? 'environment_error' : undefined,
      diagnostic: {
        code: payload.error?.code || '',
        messagePreview: payload.error?.message || '',
      },
    };
  }
  if (options.command === 'diagnostics') {
    const tokenOutputMinChars = resolveInvocationTokenOutputMinChars(options);
    const payload = await buildDiagnosticsPayload({
      ...options,
      excludeInvocationId: telemetry?.invocationId || '',
      tokenOutputMinChars,
    });
    const outputPayload = prepareDiagnosticsPayloadForOutput(payload, options);
    printCommandPayload(outputPayload, options);
    return {
      ...commandPayloadExecution(outputPayload),
      output: {
        truncated: outputPayload.truncated === true,
        budgetApplied: Number.isInteger(outputPayload.limitApplied) ? outputPayload.limitApplied : 0,
      },
      tokenOutputMinChars,
    };
  }
  if (options.command === 'security') {
    const payload = await buildStagedSecretsPayload({
      repoRoot: resolveCommandRepoRoot(options),
    });
    printCommandPayload(payload, options);
    return commandPayloadExecution(payload);
  }
  if (options.command === 'gate') {
    const payload = await commandGate(options, telemetry, invocationState);
    if (payload && !payload.silent) printCommandPayload(payload, options);
    return commandPayloadExecution(payload || { ok: true });
  }
  if (options.command === 'hierarchy') {
    const result = await runHierarchy(options, invocationState);
    writeHierarchyPayload(result.payload, options);
    return {
      exitCode: result.exitCode,
      category: result.exitCode === 0 ? 'success' : 'environment_error',
      diagnostic: { code: payloadCode(result.payload), messagePreview: result.payload?.message || '' },
    };
  }
  if (options.command === 'verify') {
    if (options.fast) {
      const runtime = createRuntime(options);
      const payload = runFastVerifyCommand({
        repoRoot: runtime.repoRoot,
        planFile: options.subcommand === 'plan' ? options.file : '',
      });
      printCommandPayload(payload, options);
      return {
        exitCode: payload.exitCode || 0,
        category: payload.exitCode ? 'environment_error' : 'success',
        diagnostic: { code: payload.code || '', messagePreview: payload.message || '' },
      };
    }
    const result = runVerify(options, invocationState);
    printVerifyTrustArtifactsResult(result, { json: options.json });
    return {
      exitCode: result.exitCode,
      category: result.exitCode ? 'environment_error' : 'success',
      diagnostic: { code: result.code || '', messagePreview: result.message || '' },
    };
  }
  if (options.command === 'report') {
    const result = await runAudit(options, { print: false, telemetry, invocationState });
    attachReportAdvisory(result.context, result.report);
    const payload = {
      command: 'report',
      exitCode: result.exitCode,
      report: result.report,
    };
    writeReportPayload(payload, options);
    return auditExecution(result, 'REPORT_AUDIT_RESULT');
  }
  if (options.command === 'audit' && shouldUseStructuredAuditOutput(options)) {
    const result = await runAudit(options, { print: false, telemetry, invocationState });
    attachReportAdvisory(result.context, result.report);
    const payload = await buildAuditCommandPayload(result, options);
    if (options.json) {
      writeReportPayload(payload, options);
    } else {
      printAuditAgentSummary(payload);
    }
    return auditExecution(result, 'AUDIT_RESULT');
  }
  const result = await runAudit(options, { print: true, telemetry, invocationState });
  return auditExecution(result, 'AUDIT_RESULT');
}

function payloadCode(payload) {
  return payload?.code || '';
}

function commandPayloadExecution(payload) {
  if (!payload || (payload.ok !== false && !Number(payload.exitCode))) return { exitCode: 0, parseStatus: 'accepted' };
  const exitCode = Number.isInteger(Number(payload.exitCode)) ? Number(payload.exitCode) : 2;
  return {
    exitCode,
    category: payload.category || (exitCode === 1 ? 'findings' : 'environment_error'),
    governanceBlocked: payload.category === 'governance_blocked',
    diagnostic: { code: payload.code || payload.errorCode || '', messagePreview: payload.message || '' },
  };
}

function auditExecution(result, code) {
  const exitCode = Number(result?.exitCode) || 0;
  return {
    exitCode,
    category: result?.outcomeCategory,
    governanceBlocked: exitCode === 2 && result?.outcomeCategory !== 'usage_error' && result?.outcomeCategory !== 'environment_error',
    diagnostic: { code: exitCode === 0 ? '' : code, messagePreview: exitCode === 0 ? '' : 'audit returned non-zero' },
    ...(result?.context?.config ? { tokenOutputMinChars: extractTokenOutputMinChars(result.context.config) } : {}),
  };
}

function resolveTelemetryRepoRoot(options) {
  const explicit = String(options?.repoRoot || '').trim();
  return explicit ? path.resolve(process.cwd(), explicit) : process.cwd();
}

function resolveCommandRepoRoot(options) {
  return resolveRepoRoot(process.cwd(), options?.repoRoot, { anchorCwd: false });
}

function chunkToText(chunk, encoding) {
  if (Buffer.isBuffer(chunk)) return chunk.toString(typeof encoding === 'string' ? encoding : 'utf8');
  return String(chunk ?? '');
}

function createCliOutputMeter() {
  const original = {
    stdout: process.stdout.write,
    stderr: process.stderr.write,
  };
  const counts = { outChars: 0, errChars: 0 };
  let started = false;
  let stopped = false;

  function wrap(channel, writer) {
    return function meteredWrite(chunk, encoding, callback) {
      counts[`${channel}Chars`] += chunkToText(chunk, encoding).length;
      return writer.call(this, chunk, encoding, callback);
    };
  }

  return {
    start() {
      if (started || stopped) return;
      started = true;
      process.stdout.write = wrap('out', original.stdout);
      process.stderr.write = wrap('err', original.stderr);
    },
    stop() {
      if (!started || stopped) return;
      stopped = true;
      process.stdout.write = original.stdout;
      process.stderr.write = original.stderr;
    },
    counts() {
      return { ...counts };
    },
  };
}

function extractTokenOutputMinChars(config) {
  return normalizeTokenOutputMinChars(config?.diagnostics?.tokenOutputMinChars);
}

function recordInvocationTokenOutputMinChars(invocationState, config = null) {
  if (!invocationState || typeof invocationState !== 'object') return;
  invocationState.tokenOutputMinChars = config
    ? extractTokenOutputMinChars(config)
    : DEFAULT_DIAGNOSTICS_TOKEN_OUTPUT_MIN_CHARS;
}

function ensureInvocationTokenOutputMinChars(invocationState) {
  if (!invocationState || typeof invocationState !== 'object') return;
  if (!Number.isInteger(invocationState.tokenOutputMinChars) || invocationState.tokenOutputMinChars <= 0) {
    invocationState.tokenOutputMinChars = DEFAULT_DIAGNOSTICS_TOKEN_OUTPUT_MIN_CHARS;
  }
}

function isLightweightCliInvocation(rawArgs, options) {
  return Boolean(options?.error)
    || !Array.isArray(rawArgs)
    || rawArgs.length === 0
    || Boolean(options?.help)
    || Boolean(options?.version)
    || options?.command === 'install';
}

function resolveInvocationTokenOutputMinChars(options) {
  try {
    const runtime = createRuntime(options || {});
    if (options?.configFile && !fs.existsSync(runtime.configPath)) {
      return DEFAULT_DIAGNOSTICS_TOKEN_OUTPUT_MIN_CHARS;
    }
    const layers = [auditDefaults];
    if (!runtime.devRepo && !runtime.externalCliConfig) {
      layers.push(hostDefaults);
    }
    const userConfig = loadAuditConfig(runtime.repoRoot, runtime.configPath);
    const mergedConfig = mergeAuditConfig(...layers, userConfig);
    return extractTokenOutputMinChars(mergedConfig);
  } catch {
    return DEFAULT_DIAGNOSTICS_TOKEN_OUTPUT_MIN_CHARS;
  }
}

function attachCommandOutputSummary(execution, outputMeter, options, rawArgs = [], invocationState = null) {
  const current = execution && typeof execution === 'object'
    ? execution
    : { exitCode: Number(execution) || 0 };
  const counts = outputMeter.counts();
  if ((counts.outChars + counts.errChars) === 0) return current;
  let tokenOutputMinChars;
  if (Number.isInteger(current.tokenOutputMinChars) && current.tokenOutputMinChars > 0) {
    tokenOutputMinChars = current.tokenOutputMinChars;
  } else if (Number.isInteger(invocationState?.tokenOutputMinChars) && invocationState.tokenOutputMinChars > 0) {
    tokenOutputMinChars = invocationState.tokenOutputMinChars;
  } else if (isLightweightCliInvocation(rawArgs, options)) {
    tokenOutputMinChars = DEFAULT_DIAGNOSTICS_TOKEN_OUTPUT_MIN_CHARS;
  } else {
    tokenOutputMinChars = resolveInvocationTokenOutputMinChars(options);
  }
  const summary = buildCommandOutputSummary(counts, {
    tokenOutputMinChars,
  });
  if (!summary) return current;
  const existingOutput = current.output && typeof current.output === 'object' ? current.output : {};
  return {
    ...current,
    output: {
      ...summary,
      truncated: existingOutput.truncated === true,
      budgetApplied: Number.isInteger(existingOutput.budgetApplied) && existingOutput.budgetApplied >= 0
        ? existingOutput.budgetApplied
        : summary.budgetApplied,
    },
  };
}

function registerTelemetrySignalHandlers(telemetry, runtime = {}) {
  const once = runtime.once || ((signal, listener) => process.once(signal, listener));
  const removeListener = runtime.removeListener || ((signal, listener) => process.removeListener(signal, listener));
  const redeliver = runtime.redeliver || ((signal) => process.kill(process.pid, signal));
  let receivedExitCode = null;
  let cleaned = false;
  const handle = (signal) => {
    if (receivedExitCode !== null) return;
    const result = telemetry.cancel(signal);
    receivedExitCode = result.businessExitCode;
    cleanup();
    redeliver(signal);
  };
  const onSigint = () => handle('SIGINT');
  const onSigterm = () => handle('SIGTERM');
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    removeListener('SIGINT', onSigint);
    removeListener('SIGTERM', onSigterm);
  }
  once('SIGINT', onSigint);
  once('SIGTERM', onSigterm);
  return {
    cleanup,
    exitCode: () => receivedExitCode,
  };
}

function handleTopLevelCliError(error) {
  if (isGovernanceBlockedError(error)) {
    return {
      exitCode: 2,
      governanceBlocked: true,
      diagnostic: { code: error.code || 'GOVERNANCE_BLOCKED', messagePreview: error.message || '' },
    };
  }
  if (isCliUserError(error)) {
    console.error(error.message);
    return {
      exitCode: 2,
      usageError: true,
      diagnostic: { code: error.code || 'CLI_USER_ERROR', messagePreview: error.message || '' },
    };
  }
  console.error(error && error.stack ? error.stack : error);
  return {
    exitCode: 3,
    diagnostic: {
      code: error?.code || 'INTERNAL_ERROR',
      messagePreview: error?.message || String(error || ''),
    },
  };
}

function createRuntime(options) {
  const cwd = process.cwd();
  // init --git 锚定 cwd（不回溯祖先 .git）：让「在此建库并初始化」与意图自洽，
  // 避免嵌套于已有仓库的子目录下 repoRoot 漂移到父级（--git 仅 init 合法，已由 parseArgs 校验）。
  const repoRoot = resolveRepoRoot(cwd, options.repoRoot, { anchorCwd: Boolean(options.git) });
  const resolveOpts = { entryFile: __filename, auditRoot: options.auditRoot };
  const engineRoot = resolveAuditRoot({ root: repoRoot, ...resolveOpts });
  const devRepo = isEngineDevRepo(repoRoot);
  const hostRoot = getHostRoot(repoRoot);

  const configPath = resolveConfigPath(repoRoot, hostRoot, options.configFile);
  const externalCliConfig =
    Boolean(options.configFile && String(options.configFile).trim()) &&
    path.resolve(configPath) !== path.join(path.resolve(hostRoot), HOST_CONFIG_FILE);
  return {
    cwd,
    repoRoot,
    resolveOpts,
    engineRoot,
    devRepo,
    hostRoot,
    configPath,
    externalCliConfig,
  };
}

async function runAudit(options, io = {}) {
    io.telemetry?.phaseStart('bootstrap');
    const runtime = createRuntime(options);
    const auditSession = createAuditSession({ runtime, options, entryFile: __filename });
    const {
      repoRoot,
      resolveOpts,
      engineRoot,
      devRepo,
      hostRoot,
      configPath,
      externalCliConfig,
    } = runtime;

    if (options.configFile && !fs.existsSync(configPath)) {
      console.error(`配置文件不存在：${options.configFile}`);
      return { exitCode: 2, report: null, runtime, outcomeCategory: 'environment_error' };
    }

    // ISSUE-006：审计语义命令只读——零写入探测取代 ensureHostReady（写操作仅属显式 init）。
    let hostReady = null;
    if (!devRepo && !externalCliConfig) {
      hostReady = checkHostReady(repoRoot, engineRoot);
      for (const w of hostReady.warnings) {
        console.warn(w);
      }
    }
    assertProtectedRuntimeFilesUnchanged(repoRoot, hostRoot, devRepo, engineRoot, {
      allowPureGovernanceCommit: Boolean(io.allowPureGovernanceCommit),
      configPath,
      session: auditSession,
    });
    if (hostReady && !hostReady.ready) {
      for (const f of hostReady.errors) {
        console.error(`${f.id}: ${f.message}`);
      }
      printAiActionGuidance({
        title: '宿主治理基线未初始化或不完整',
        type: 'host-not-ready',
        why: '这是宿主治理基线阻塞，不是普通文档质量失败。审计命令只读，不会自动创建或升级 .openfsn/aiaudit。',
        scope: '只处理宿主初始化/登记；不要修改正文、模板内容或普通 docs 来绕过本阻塞。',
        nextSteps: [
          // 非 git 目录下 init（无 --git）会报错要求 --git；据 .git 是否存在给出自洽引导。
          fs.existsSync(path.join(repoRoot, '.git'))
            ? '运行 `aiaudit init` 完成初始化/登记。'
            : '当前目录非 Git 仓库，运行 `aiaudit init --git` 建库并完成初始化/登记。',
          '查看 init 输出的执行动作、warning 和下一步，确认 .openfsn/aiaudit 已生成或升级。',
          '用 `git status --short` 检查初始化带来的治理文件变更，按项目流程提交或处理。',
          '重跑 `aiaudit audit`；只有 host-not-ready 消失后，才继续处理普通审计 findings。',
        ],
        forbidden: [
          '不要期待 audit/report/doctor/config explain 自动写入宿主治理文件。',
          '不要把初始化缺失误判为模板内容、章节正文或文档质量问题。',
        ],
        validation: 'stdout 机器行中的 reason=host-not-ready 必须消失；若出现新的 findings，再按新问题处理。',
      });
      // repoRoot/hostRoot 入机器行：手动从兄弟仓目录调用 gate 时按 cwd 解析的 host 漂移可被察觉（E5）。
      console.log(JSON.stringify({ blocked: true, reason: 'host-not-ready', exitCode: 2, repoRoot, hostRoot, findings: hostReady.errors.map((f) => f.id) }));
      return { exitCode: 2, report: null, runtime, outcomeCategory: 'governance_blocked' };
    }
    io.telemetry?.phaseEnd('bootstrap');

    // configLoad 提为前置语句（行为不变），与 contextBuild 分开打点。
    io.telemetry?.phaseStart('configLoad');
    const mergedConfig = auditSession.getMergedConfig(() => loadMergedAuditConfig(repoRoot, configPath, {}, {
        ...resolveOpts,
        hostRoot,
        isEngineDevRepo: devRepo,
        explicitCliConfig: Boolean(options.configFile && String(options.configFile).trim()),
        session: auditSession,
      }));
    // 配置治理（Tier1）：未合并宿主 raw config + 来源元信息，供 config-governance 规则检测未知字段。
    const rawUserConfig = auditSession.getRawUserConfig(() => loadAuditConfig(repoRoot, configPath));
    recordInvocationTokenOutputMinChars(io.invocationState, mergedConfig);
    io.telemetry?.phaseEnd('configLoad');

    io.telemetry?.phaseStart('contextBuild');
    const context = auditSession.getAuditContext(() => createAuditContext({
        root: repoRoot,
        entryFile: __filename,
        options,
        config: mergedConfig,
        rawUserConfig,
        configMeta: { devRepo, externalCliConfig },
        auditSession,
      }));
    io.telemetry?.phaseEnd('contextBuild');
    // --only 用法门禁：用户显式限定路径，但在解析仓内过滤后文件集为空，
    // 且过滤前确有可审文件（totalFilesBeforeOnly>0）→ 说明路径打错 / --repo-root
    // 解析错。若放行将走 NO_CHANGED_FILES 短路而静默判过（假阳性）。归 §14.3
    // 用法错误（退出码 2），与解析阶段的 "Invalid --only path" 同类。精确版边界：
    // 过滤前本就无变更（totalFilesBeforeOnly===0）不在此拦截，维持"无变更"语义。
    const cov = context.coverage;
    if (
      cov &&
      Array.isArray(cov.only) &&
      cov.only.length > 0 &&
      cov.filesAfterOnly === 0 &&
      cov.totalFilesBeforeOnly > 0
    ) {
      console.error(
        `--only 路径未匹配任何文件：[${cov.only.join(', ')}]（过滤前共 ${cov.totalFilesBeforeOnly} 个文件）。` +
          '请检查路径是否正确，或用 --repo-root 指定仓库根目录。'
      );
      return { exitCode: 2, report: null, runtime, outcomeCategory: 'usage_error' };
    }

    context.engineRoot = engineRoot;
    context.entryFile = __filename;
    context.auditScriptRoot = devRepo ? engineRoot : hostRoot;
    context.hostRoot = hostRoot;
    context.isEngineDevRepo = devRepo;
    context.externalCliConfig = externalCliConfig;
    // hostProjectRules 信号以宿主自有声明为准（rawUserConfig）：引擎 host defaults 层携带的
    // requiredPaths 等默认值不得冒充"宿主已声明项目规则"，否则 host-project-rules.missing 提示被掩蔽。
    context.configHealth = {
      ...computeConfigHealth(rawUserConfig, { isEngineDevRepo: devRepo }),
      // F-01：关键策略键来源层（生效值 + 来源）随审计报告暴露，宿主可见默认回落。
      criticalPolicies: mergedConfig._criticalPolicySources || {},
    };
    context._commandTelemetry = io.telemetry;
    if (io.acceptanceAuditHandle) bindAcceptanceAuditContext(context, io.acceptanceAuditHandle);

    io.telemetry?.phaseStart('rules');
    const report = await runRules(getConfigurableRulesForRun(context.config?._loadedProfiles), context);
    io.telemetry?.phaseEnd('rules');

    io.telemetry?.phaseStart('report');
    const auditClassification = await buildAuditClassification({ report, context, options });
    report.classification = auditClassification;
    if (io.print !== false) {
      printReport({ ...report, auditClassification, quiet: options.quiet });
    }
    io.telemetry?.phaseEnd('report');

    const exitCode = resolveAuditExitCode(report);
    return {
      exitCode,
      report,
      runtime,
      context,
      auditClassification,
      outcomeCategory: exitCode === 0 ? 'success' : (exitCode === 1 ? 'findings' : (exitCode === 2 ? 'governance_blocked' : 'internal_error')),
    };
}

/**
 * AIEP §14.3 退出码映射。
 * - 0: 全部通过
 * - 1: 业务级失败（document-rules / code-anchor / cochange / project）
 * - 2: 结构级失败（document-gate / template contract）
 * - 3: Engine 内部错误
 *
 * 优先级：Engine 内部错误（3）> 结构级（2）> 业务级（1）> 通过（0）。
 * DCF 是引擎对自身聚合自洽性的只读校验，`consistencyState==='inconsistent'`
 * 表示引擎自洽性违例，归 §14.3 Engine 内部错误（3）并短路于一切 scope 判定——
 * 否则「DCF 违例 + scope 全 pass」会 silent-pass 为 0（SUSPECT-1）。
 */
function resolveAuditExitCode(report) {
  // Engine 内部错误（§14.3=3）：DCF 自洽性违例优先于任何 scope 级结果。
  if (report.trustLoop && report.trustLoop.consistencyState === 'inconsistent') return 3;
  const sb = report.trustLoop && report.trustLoop.scopeBreakdown;
  if (!sb) {
    // 无 scope 信息：回退到 runOutcome
    if (report.trustLoop && report.trustLoop.runOutcome === 'fail') return 1;
    return 0;
  }
  // 结构级失败 → 退出码 2（§14.4 短路语义）
  if (sb['document-gate'] && sb['document-gate'].worst === 'fail') return 2;
  // 业务级失败 → 退出码 1
  const businessScopes = ['document-rules', 'code-anchor', 'cochange', 'project'];
  if (businessScopes.some((s) => sb[s] && sb[s].worst === 'fail')) return 1;
  return 0;
}

async function runHierarchy(options, invocationState = null) {
  const runtime = createRuntime(options);
  const auditSession = createAuditSession({ runtime, options, entryFile: __filename });
  const {
    repoRoot,
    resolveOpts,
    engineRoot,
    devRepo,
    hostRoot,
    configPath,
    externalCliConfig,
  } = runtime;

  if (options.configFile && !fs.existsSync(configPath)) {
    return {
      exitCode: 2,
      payload: {
        command: 'hierarchy',
        ok: false,
        code: 'CONFIG_NOT_FOUND',
        message: `配置文件不存在：${options.configFile}`,
      },
    };
  }

  if (!devRepo && !externalCliConfig) {
    const hostReady = checkHostReady(repoRoot, engineRoot);
    if (!hostReady.ready) {
      return {
        exitCode: 2,
        payload: {
          command: 'hierarchy',
          ok: false,
          code: 'HOST_NOT_READY',
          message: '宿主治理基线未初始化或不完整。',
          findings: hostReady.errors.map((f) => f.id),
        },
      };
    }
  }
  assertProtectedRuntimeFilesUnchanged(repoRoot, hostRoot, devRepo, engineRoot, { session: auditSession });

  const mergedConfig = auditSession.getMergedConfig(() => loadMergedAuditConfig(repoRoot, configPath, {}, {
    ...resolveOpts,
    hostRoot,
    isEngineDevRepo: devRepo,
    explicitCliConfig: Boolean(options.configFile && String(options.configFile).trim()),
    session: auditSession,
  }));
  const rawUserConfig = auditSession.getRawUserConfig(() => loadAuditConfig(repoRoot, configPath));
  recordInvocationTokenOutputMinChars(invocationState, mergedConfig);
  const context = auditSession.getAuditContext(() => createAuditContext({
    root: repoRoot,
    entryFile: __filename,
    options: { ...options, auditAll: false },
    config: mergedConfig,
    rawUserConfig,
    configMeta: { devRepo, externalCliConfig },
    auditSession,
  }));
  context.engineRoot = engineRoot;
  context.entryFile = __filename;
  context.auditScriptRoot = devRepo ? engineRoot : hostRoot;
  context.hostRoot = hostRoot;
  context.isEngineDevRepo = devRepo;
  context.externalCliConfig = externalCliConfig;
  context.configHealth = computeConfigHealth(rawUserConfig, { isEngineDevRepo: devRepo });

  const onlyFiles = process.env.OFSL_AUDIT_TEST_CHANGED_FILES
    ? context.changedFiles.map((item) => item.path).filter(Boolean)
    : null;
  const catalog = await discoverManagedDocumentsForRead(context, {
    gateConfig: getDocumentGateConfig(context.config),
    ...(onlyFiles ? { onlyFiles } : {}),
  });
  const payload = buildHierarchyPayload(context, 0, options.full, {
    mode: 'read-catalog',
    diagnosticsByFile: catalog.diagnosticsByFile || {},
    includeDiagnostics: Boolean(options.full),
    includeTree: !options.json || Boolean(options.full),
    docLimit: options.full ? Infinity : 24,
  });
  const exitCode = payload.missingParent.length > 0 || payload.brokenParent.length > 0 ? 2 : 0;
  payload.exitCode = exitCode;
  return { exitCode, payload };
}

function buildHierarchyPayload(context, exitCode, full = false, options = {}) {
  const documentMap = context?.documentMap || {};
  const mode = String(options.mode || 'read-catalog');
  const docs = Object.entries(documentMap)
    .filter(([, doc]) => doc && typeof doc === 'object')
    .map(([file, doc]) => {
      const parent = readHierarchyParent(context.root, file, doc);
      return {
        file,
        id: String(doc?.metadata?.id || ''),
        template: String(doc?.metadata?.template || ''),
        title: String(doc?.title || ''),
        owner: String(doc?.metadata?.owner || ''),
        parent,
        children: [],
        // features/tests/anchors 默认不计算（--full 才启用），避免遍历全量 codeAnchors
        features: full ? summarizeHierarchyItems(doc?.features || []) : null,
        tests: full ? summarizeHierarchyItems(doc?.acceptances || []) : null,
        anchors: full ? summarizeHierarchyAnchors(context, doc?.metadata?.id) : null,
      };
    })
    .sort((a, b) => a.file.localeCompare(b.file));

  const knownFiles = new Set(docs.map((doc) => doc.file));
  const docsByFile = new Map(docs.map((doc) => [doc.file, doc]));
  const childrenByParent = new Map();
  const roots = [];
  const missingParent = [];
  const externalParent = [];
  const brokenParent = [];

  for (const doc of docs) {
    if (doc.parent.kind === 'link' && doc.parent.file && knownFiles.has(doc.parent.file)) {
      if (!childrenByParent.has(doc.parent.file)) childrenByParent.set(doc.parent.file, []);
      childrenByParent.get(doc.parent.file).push(doc.file);
    } else if (doc.parent.kind === 'root') {
      roots.push(doc.file);
    } else if (doc.parent.kind === 'missing') {
      missingParent.push(doc.file);
    } else if (doc.parent.kind === 'link' && doc.parent.file) {
      externalParent.push(doc.file);
    } else {
      brokenParent.push(doc.file);
    }
  }

  for (const arr of childrenByParent.values()) arr.sort();
  for (const [parentFile, children] of childrenByParent.entries()) {
    const doc = docsByFile.get(parentFile);
    if (doc) doc.children = [...children];
  }
  roots.sort();
  missingParent.sort();
  externalParent.sort();
  brokenParent.sort();

  const fixHints = buildHierarchyFixHints({
    missingParent,
    externalParent,
    brokenParent,
    includeFiles: options.includeDiagnostics === true,
  });
  const docLimit = Number.isFinite(options.docLimit) ? Math.max(0, Math.floor(options.docLimit)) : Infinity;
  const emittedDocs = docLimit === Infinity ? docs : docs.slice(0, docLimit);
  const omittedDocs = Math.max(0, docs.length - emittedDocs.length);

  return {
    command: 'hierarchy',
    exitCode,
    mode,
    roots,
    missingParent,
    externalParent,
    brokenParent,
    performanceBudget: {
      budgetMs: 30000,
      docCount: docs.length,
      emittedDocCount: emittedDocs.length,
      strategy: 'read managed Markdown catalog only; hierarchy is advisory and stays outside audit/Gate/Rules/Trust decisions',
    },
    truncated: omittedDocs > 0,
    omittedCounts: {
      docs: omittedDocs,
      tree: options.includeTree ? 0 : 1,
      diagnosticsByFile: options.includeDiagnostics ? 0 : Object.keys(options.diagnosticsByFile || {}).length,
    },
    diagnosticsSummary: summarizeHierarchyDiagnostics(options.diagnosticsByFile || {}),
    ...(options.includeDiagnostics ? { diagnosticsByFile: options.diagnosticsByFile || {} } : {}),
    advisory: buildHierarchyAdvisory(docs),
    fixHints,
    docs: emittedDocs,
    ...(options.includeTree ? { tree: renderHierarchyTree({ docs, roots, missingParent, externalParent, brokenParent, childrenByParent }) } : {}),
  };
}

function summarizeHierarchyDiagnostics(diagnosticsByFile) {
  const files = Object.keys(diagnosticsByFile || {}).sort();
  const byCode = new Map();
  let diagnosticCount = 0;
  for (const file of files) {
    const diagnostics = Array.isArray(diagnosticsByFile[file]) ? diagnosticsByFile[file] : [];
    diagnosticCount += diagnostics.length;
    for (const diagnostic of diagnostics) {
      const code = String(diagnostic?.id || 'unknown');
      byCode.set(code, (byCode.get(code) || 0) + 1);
    }
  }
  return {
    filesWithDiagnostics: files.length,
    diagnosticCount,
    byCode: [...byCode.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 12)
      .map(([code, count]) => ({ code, count })),
  };
}

function summarizeHierarchyItems(items) {
  return items.map((item) => ({
    id: String(item?.id || ''),
    status: String(item?.status || ''),
    type: String(item?.evidence?.type || ''),
    files: Array.isArray(item?.evidence?.files) ? item.evidence.files : [],
    tests: Array.isArray(item?.evidence?.tests) ? item.evidence.tests : [],
  }));
}

function summarizeHierarchyAnchors(context, docId) {
  const wanted = String(docId || '').trim();
  if (!wanted || !context?.codeAnchors) return [];
  const out = [];
  for (const [file, parsed] of Object.entries(context.codeAnchors)) {
    for (const anchor of parsed?.anchors || []) {
      if (String(anchor.docId || '') !== wanted) continue;
      out.push({
        file,
        feature: String(anchor.itemId || ''),
        line: anchor.line || null,
      });
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || String(a.feature).localeCompare(String(b.feature)));
}

function buildHierarchyAdvisory(docs) {
  const limit = 12;
  const requiredReads = docs
    .filter((doc) => doc.parent?.kind === 'root')
    .slice(0, limit)
    .map((doc) => doc.file);
  return {
    advisory: true,
    notAuditDecision: true,
    budget: {
      maxItems: limit,
      emittedItems: requiredReads.length,
    },
    note: '低 token 提示仅作为治理状态摘要与最小必读指针；不复制 AiContextBundle entry_points/hot_paths 语义。',
    requiredReads,
  };
}

function buildHierarchyFixHints({ missingParent, externalParent, brokenParent, includeFiles = true }) {
  const hints = [];
  if (missingParent.length > 0) {
    hints.push({
      type: 'missing-parent',
      ...(includeFiles ? { files: missingParent } : {}),
      message: '补充 `## parent [父级文档]`；根文档正文写“无（根文档）”，非根文档写一个指向父级受管 Markdown 的相对链接。',
    });
  }
  if (externalParent.length > 0) {
    hints.push({
      type: 'parent-outside-scan',
      ...(includeFiles ? { files: externalParent } : {}),
      message: '确认 parent 链接目标是否应纳入本次层级扫描；若是外部父文档，请先把该受管 Markdown 加入仓库或扫描范围。',
    });
  }
  if (brokenParent.length > 0) {
    hints.push({
      type: 'broken-parent',
      ...(includeFiles ? { files: brokenParent } : {}),
      message: '修正 parent 节中的 Markdown 相对链接，目标必须存在且指向 .md 文件。',
    });
  }
  return hints;
}

function runVerify(options) {
  return verifyTrustArtifactsCommand({
    command: 'verify',
    repoRoot: options.repoRoot || process.cwd(),
    manifestPath: options.manifestPath,
    useLatest: options.latest,
    skipExecutionHash: options.skipExecutionHash,
    requireManifest: true,
  });
}

function readHierarchyParent(root, file, doc) {
  const section = findDocumentMapSection(doc, 'parent');
  if (!section) return { kind: 'missing' };
  const parsed = parseHierarchyParentSection(section.bodyText || '');
  if (parsed.kind !== 'link') return parsed;
  const resolved = resolveHierarchyMarkdownTarget(root, file, parsed.href);
  if (!resolved || !fs.existsSync(resolved) || !/\.md$/i.test(resolved)) {
    return { kind: 'broken', href: parsed.href };
  }
  return {
    kind: 'link',
    href: parsed.href,
    file: normalizeGitPath(path.relative(root, resolved)),
  };
}

function findDocumentMapSection(doc, sectionId) {
  const wanted = String(sectionId || '').trim();
  if (!wanted || !Array.isArray(doc?.sections)) return null;
  return doc.sections.find((section) => {
    if (String(section?.id || '').trim() === wanted) return true;
    return extractHierarchySectionId(section?.title) === wanted;
  }) || null;
}

function extractHierarchySectionId(title) {
  const text = String(title || '').trim();
  const m = text.match(/^([^\[]+?)\s+\[[^\]]*]\s*$/);
  return m ? m[1].trim() : text;
}

function parseHierarchyParentSection(markdown) {
  const body = String(markdown || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('>'))
    .join('\n')
    .trim();
  if (/^无\s*[（(]根文档[）)]$/.test(body)) return { kind: 'root' };
  const linkMatches = [...body.matchAll(/!?\[[^\]]+]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g)];
  if (linkMatches.length !== 1) return { kind: 'invalid' };
  return { kind: 'link', href: linkMatches[0][1].trim() };
}

function resolveHierarchyMarkdownTarget(root, fromFile, href) {
  const noHash = String(href || '').split('#')[0].trim();
  if (!noHash) return null;
  let decoded = noHash;
  try {
    decoded = decodeURI(noHash);
  } catch {
    decoded = noHash;
  }
  const normRoot = path.resolve(root);
  if (decoded.startsWith('/')) {
    const target = path.join(root, decoded.slice(1).replace(/\\/g, '/'));
    return path.resolve(target).startsWith(normRoot) ? target : null;
  }
  const fromDir = path.dirname(path.join(root, fromFile));
  const relativeTarget = path.resolve(fromDir, decoded);
  if (relativeTarget.startsWith(normRoot) && fs.existsSync(relativeTarget)) return relativeTarget;
  if (!path.isAbsolute(decoded) && !decoded.startsWith('..')) {
    const rootTarget = path.join(root, decoded.replace(/\\/g, '/'));
    if (path.resolve(rootTarget).startsWith(normRoot) && fs.existsSync(rootTarget)) return rootTarget;
  }
  return relativeTarget.startsWith(normRoot) ? relativeTarget : null;
}

function renderHierarchyTree({ docs, roots, missingParent, externalParent, brokenParent, childrenByParent }) {
  const byFile = new Map(docs.map((doc) => [doc.file, doc]));
  const lines = ['AIAudit Document Hierarchy'];
  const visited = new Set();

  const renderNode = (file, depth) => {
    const doc = byFile.get(file);
    if (!doc) return;
    const marker = visited.has(file) ? ' (cycle)' : '';
    lines.push(`${'  '.repeat(depth)}- ${formatHierarchyDocLabel(doc)}${marker}`);
    if (visited.has(file)) return;
    visited.add(file);
    const children = childrenByParent.get(file) || [];
    for (const child of children) renderNode(child, depth + 1);
  };

  if (roots.length > 0) {
    lines.push('- roots');
    for (const root of roots) renderNode(root, 1);
  }
  if (missingParent.length > 0) {
    lines.push('- missing parent');
    for (const file of missingParent) renderNode(file, 1);
    lines.push('  hint: 补充 `## parent [父级文档]`；根文档正文写“无（根文档）”，非根文档写一个父级受管 Markdown 相对链接。');
  }
  if (externalParent.length > 0) {
    lines.push('- parent outside scanned document set');
    for (const file of externalParent) renderNode(file, 1);
    lines.push('  hint: 确认 parent 链接目标是否应纳入扫描范围，或改为仓内受管 Markdown。');
  }
  if (brokenParent.length > 0) {
    lines.push('- broken or invalid parent');
    for (const file of brokenParent) renderNode(file, 1);
    lines.push('  hint: 修正 parent 节中的 Markdown 相对链接，目标必须存在且指向 .md 文件。');
  }
  const unattached = docs.map((doc) => doc.file).filter((file) => !visited.has(file)).sort();
  if (unattached.length > 0) {
    lines.push('- unattached or cyclic');
    for (const file of unattached) renderNode(file, 1);
  }
  return lines.join('\n');
}

function formatHierarchyDocLabel(doc) {
  // label 主体为「id + 标题」，id 缺失时回退 file，title 缺失时仅显示 id/file
  const label = doc.id || doc.file;
  return doc.title ? `${label} ${doc.title}` : label;
}

class CliUserError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUserError';
    this.isCliUserError = true;
  }
}

class GovernanceBlockedError extends Error {
  constructor(message, code = 'GOVERNANCE_BLOCKED') {
    super(message);
    this.name = 'GovernanceBlockedError';
    this.code = code;
    this.isGovernanceBlockedError = true;
  }
}

function userError(message) {
  return new CliUserError(message);
}

function isCliUserError(error) {
  return Boolean(error && error.isCliUserError);
}

function isGovernanceBlockedError(error) {
  return Boolean(error && error.isGovernanceBlockedError);
}

function parseArgs(args) {
  const options = {
    command: 'audit',
    subcommand: '',
    commitMessage: '',
    commitMessageFile: '',
    git: false,
    global: false,
    configFile: '',
    auditRoot: '',
    repoRoot: '',
    json: false,
    full: false,
    content: false,
    forAgent: false,
    newOnly: false,
    errorsOnly: false,
    quiet: true,
    quietExplicit: false,
    withGates: false,
    upgrade: false,
    auditAll: false,
    onlyPaths: [],
    manifestPath: '',
    latest: false,
    fast: false,
    baseline: '',
    dryRun: false,
    replaceStale: false,
    pruneCoveredHistory: false,
    apply: false,
    preview: false,
    replaceLatest: false,
    skipExecutionHash: false,
    format: '',
    out: '',
    file: '',
    section: '',
    offset: null,
    limit: null,
    fromLine: '',
    newSection: '',
    title: '',
    previewHash: '',
    action: '',
    recordId: '',
    authority: '',
    reason: '',
    refreshProof: false,
    template: '',
    docId: '',
    docModule: '',
    docParent: '',
    session: '',
    field: '',
    value: '',
    valueFile: '',
    answersFile: '',
    query: '',
    filters: [],
    select: '',
    cursor: '',
    project: '',
    days: '',
    proofRef: '',
    proofRefExplicit: false,
    reacceptCommandIds: null,
    reacceptBatch: null,
    summary: '',
    commandId: '',
    exitCode: '',
    scope: '',
    covers: '',
    closeoutSummary: '',
    reviewed: '',
    add: '',
    explainRule: '',
    explainPath: '',
    docPhase: '',
    help: false,
    helpCommand: '',
    helpSubcommand: '',
    commandExplicit: false,
    version: false,
    error: '',
  };

  const readValue = (name, index) => {
    const value = args[index + 1];
    if (!value || value.startsWith('--')) {
      options.error = `参数 ${name} 缺少值`;
      return { value: '', nextIndex: index };
    }
    return { value, nextIndex: index + 1 };
  };

  const commands = new Set(['audit', 'install', 'init', 'doctor', 'config', 'doc', 'acceptance', 'report', 'gate', 'hierarchy', 'verify', 'diagnostics', 'security', 'explain', 'help', 'version']);
  // config/gate 的合法子命令集（单一真源）：解析期据此拒绝非法子命令，与各命令入口的分支一一对拍。
  const SUBCOMMANDS = {
    config: ['explain', 'allow-root'],
    doc: ['task-init', 'close', 'closeout', 'stage-closeout', 'retire-acceptance', 'recover-acceptance', 'create', 'update', 'refresh-proofs', 'split-section', 'repair-index', 'adopt-history', 'adopt-sessions', 'list', 'show', 'archive', 'search', 'diagnose'],
    acceptance: ['run'],
    diagnostics: ['fields', 'projects', 'stats', 'search'],
    security: ['staged-secrets'],
    gate: ['install', 'status', 'pre-commit', 'commit-msg'],
    verify: ['plan'],
  };
  const readHelpTopic = (index) => {
    const next = args[index + 1];
    if (next === '--help' || next === '-h') {
      options.helpCommand = 'help';
      return index;
    }
    if (!next || next.startsWith('-')) return index;
    if (!commands.has(next)) {
      options.error = `未知的 help 命令主题：${next}；运行 \`aiaudit help\` 查看可用命令`;
      return index;
    }
    options.helpCommand = next;
    let nextIndex = index + 1;
    const maybeSubcommand = args[nextIndex + 1];
    if (maybeSubcommand && !maybeSubcommand.startsWith('-')) {
      const knownSubcommands = SUBCOMMANDS[next] || [];
      if (!knownSubcommands.includes(maybeSubcommand)) {
        options.error =
          `${next} 命令没有 ${maybeSubcommand} 子命令；` +
          (knownSubcommands.length > 0 ? `可用子命令：${knownSubcommands.join('、')}` : `运行 \`aiaudit help ${next}\` 查看用法`);
      } else {
        options.helpSubcommand = maybeSubcommand;
        nextIndex += 1;
      }
    }
    return nextIndex;
  };
  let commandSeen = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!commandSeen && commands.has(arg)) {
      commandSeen = true;
      if (arg === 'help') {
        options.command = 'help';
        options.help = true;
        options.commandExplicit = true;
        index = readHelpTopic(index);
      } else if (arg === 'version') {
        options.command = 'version';
        options.commandExplicit = true;
        options.version = true;
      } else {
        options.command = arg;
        options.commandExplicit = true;
        if (arg === 'config' || arg === 'doc' || arg === 'acceptance' || arg === 'diagnostics' || arg === 'security' || arg === 'gate') {
          const next = args[index + 1];
          if (!next || next.startsWith('-')) {
            if (next !== '--help' && next !== '-h') {
              options.error = `${arg} 命令缺少子命令，运行 \`aiaudit help ${arg}\` 查看可用子命令`;
            }
          } else if (!SUBCOMMANDS[arg].includes(next)) {
            // 非法子命令在解析期即确定失败（exit 2），不落审计、不抛引擎裸堆栈（exit 3）。
            options.error =
              `未知的 ${arg} 子命令：${next}；可用子命令：${SUBCOMMANDS[arg].join('、')}`;
          } else {
            options.subcommand = next;
            index += 1;
          }
        } else if (arg === 'verify') {
          const next = args[index + 1];
          if (next && !next.startsWith('-')) {
            if (!SUBCOMMANDS.verify.includes(next)) {
              options.error = `未知的 verify 子命令：${next}；可用子命令：${SUBCOMMANDS.verify.join('、')}`;
            } else {
              options.subcommand = next;
              index += 1;
            }
          }
        }
      }
    } else if (arg === '--help' || arg === '-h') {
      if (!commandSeen) {
        options.error = '`aiaudit --help` 已移除；运行 `aiaudit help` 查看命令列表，或运行 `aiaudit help <command>` 查看具体用法。';
      } else {
        options.help = true;
      }
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--full') {
      options.full = true;
      options.quiet = false;
    } else if (arg === '--content') {
      options.content = true;
    } else if (arg === '--for-agent') {
      options.forAgent = true;
    } else if (arg === '--new-only') {
      options.newOnly = true;
    } else if (arg === '--errors-only') {
      options.errorsOnly = true;
    } else if (arg === '--quiet') {
      options.quiet = true;
      options.quietExplicit = true;
    } else if (arg === '--git') {
      options.git = true;
    } else if (arg === '--global') {
      options.global = true;
    } else if (arg === '--with-gates') {
      options.withGates = true;
    } else if (arg === '--upgrade') {
      options.upgrade = true;
    } else if (arg === '--overwrite-skills') {
      options.overwriteSkills = true;
    } else if (arg === '--refresh-proof') {
      options.refreshProof = true;
    } else if (arg === '--audit-all') {
      options.auditAll = true;
    } else if (arg === '--latest') {
      options.latest = true;
    } else if (arg === '--fast') {
      options.fast = true;
    } else if (arg === '--baseline') {
      const next = readValue(arg, index);
      options.baseline = next.value;
      index = next.nextIndex;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--replace-stale') {
      options.replaceStale = true;
    } else if (arg === '--prune-covered-history') {
      options.pruneCoveredHistory = true;
    } else if (arg === '--apply') {
      options.apply = true;
    } else if (arg === '--preview') {
      options.preview = true;
    } else if (arg === '--replace-latest') {
      options.replaceLatest = true;
    } else if (arg === '--skip-execution-hash') {
      options.skipExecutionHash = true;
    } else if (arg === '--only') {
      const next = readValue(arg, index);
      if (!options.error) {
        const only = normalizeOnlyPathArg(next.value);
        if (only.error) {
          options.error = only.error;
        } else {
          options.onlyPaths.push(only.value);
        }
      }
      index = next.nextIndex;
    } else if (arg === '--version' || arg === '-v') {
      options.version = true;
    } else if (arg === '--commit-msg') {
      const next = readValue(arg, index);
      options.commitMessage = next.value;
      index = next.nextIndex;
    } else if (arg === '--commit-msg-file') {
      const next = readValue(arg, index);
      options.commitMessageFile = next.value;
      index = next.nextIndex;
    } else if (arg === '--config') {
      const next = readValue(arg, index);
      options.configFile = next.value;
      index = next.nextIndex;
    } else if (arg === '--audit-root') {
      const next = readValue(arg, index);
      options.auditRoot = next.value;
      index = next.nextIndex;
    } else if (arg === '--add') {
      const next = readValue(arg, index);
      options.add = next.value;
      index = next.nextIndex;
    } else if (arg === '--repo-root') {
      const next = readValue(arg, index);
      options.repoRoot = next.value;
      index = next.nextIndex;
    } else if (arg === '--manifest') {
      const next = readValue(arg, index);
      options.manifestPath = next.value;
      index = next.nextIndex;
    } else if (arg === '--format') {
      const next = readValue(arg, index);
      options.format = next.value;
      index = next.nextIndex;
    } else if (arg === '--out') {
      const next = readValue(arg, index);
      options.out = next.value;
      index = next.nextIndex;
    } else if (arg === '--file') {
      const next = readValue(arg, index);
      options.file = next.value;
      index = next.nextIndex;
    } else if (arg === '--section') {
      const next = readValue(arg, index);
      options.section = next.value;
      index = next.nextIndex;
    } else if (arg === '--offset') {
      const next = readValue(arg, index);
      options.offset = next.value;
      index = next.nextIndex;
    } else if (arg === '--limit') {
      const next = readValue(arg, index);
      options.limit = next.value;
      index = next.nextIndex;
    } else if (arg === '--from-line') {
      const next = readValue(arg, index);
      options.fromLine = next.value;
      index = next.nextIndex;
    } else if (arg === '--new-section') {
      const next = readValue(arg, index);
      options.newSection = next.value;
      index = next.nextIndex;
    } else if (arg === '--title') {
      const next = readValue(arg, index);
      options.title = next.value;
      index = next.nextIndex;
    } else if (arg === '--preview-hash') {
      const next = readValue(arg, index);
      options.previewHash = next.value;
      index = next.nextIndex;
    } else if (arg === '--action') {
      const next = readValue(arg, index);
      options.action = next.value;
      index = next.nextIndex;
    } else if (arg === '--record-id') {
      const next = readValue(arg, index);
      options.recordId = next.value;
      index = next.nextIndex;
    } else if (arg === '--authority') {
      const next = readValue(arg, index);
      options.authority = next.value;
      index = next.nextIndex;
    } else if (arg === '--reason') {
      const next = readValue(arg, index);
      options.reason = next.value;
      index = next.nextIndex;
    } else if (arg === '--template') {
      const next = readValue(arg, index);
      options.template = next.value;
      index = next.nextIndex;
    } else if (arg === '--id') {
      const next = readValue(arg, index);
      options.docId = next.value;
      index = next.nextIndex;
    } else if (arg === '--module') {
      const next = readValue(arg, index);
      options.docModule = next.value;
      index = next.nextIndex;
    } else if (arg === '--parent') {
      const next = readValue(arg, index);
      options.docParent = next.value;
      index = next.nextIndex;
    } else if (arg === '--session') {
      const next = readValue(arg, index);
      options.session = next.value;
      index = next.nextIndex;
    } else if (arg === '--field') {
      const next = readValue(arg, index);
      options.field = next.value;
      index = next.nextIndex;
    } else if (arg === '--value') {
      const next = readValue(arg, index);
      options.value = next.value;
      index = next.nextIndex;
    } else if (arg === '--value-file') {
      const next = readValue(arg, index);
      options.valueFile = next.value;
      index = next.nextIndex;
    } else if (arg === '--answers-file') {
      const next = readValue(arg, index);
      options.answersFile = next.value;
      index = next.nextIndex;
    } else if (arg === '--query') {
      const next = readValue(arg, index);
      options.query = next.value;
      index = next.nextIndex;
    } else if (arg === '--filter') {
      const next = readValue(arg, index);
      options.filters.push(next.value);
      index = next.nextIndex;
    } else if (arg === '--select') {
      const next = readValue(arg, index);
      options.select = next.value;
      index = next.nextIndex;
    } else if (arg === '--cursor') {
      const next = readValue(arg, index);
      options.cursor = next.value;
      index = next.nextIndex;
    } else if (arg === '--project') {
      const next = readValue(arg, index);
      options.project = next.value;
      index = next.nextIndex;
    } else if (arg === '--days') {
      const next = readValue(arg, index);
      options.days = next.value;
      index = next.nextIndex;
    } else if (arg === '--proof') {
      const next = readValue(arg, index);
      options.proofRef = next.value;
      options.proofRefExplicit = true;
      index = next.nextIndex;
    } else if (arg === '--reaccept-batch') {
      const next = readValue(arg, index);
      if (options.reacceptBatch !== null) options.error = '--reaccept-batch 不得重复。';
      options.reacceptBatch = next.value;
      index = next.nextIndex;
    } else if (arg === '--reaccept-command-ids') {
      const next = readValue(arg, index);
      options.reacceptCommandIds = next.value;
      index = next.nextIndex;
    } else if (arg === '--command-id') {
      const next = readValue(arg, index);
      options.commandId = next.value;
      index = next.nextIndex;
    } else if (arg === '--exit-code') {
      const next = readValue(arg, index);
      options.exitCode = next.value;
      index = next.nextIndex;
    } else if (arg === '--scope') {
      const next = readValue(arg, index);
      options.scope = next.value;
      index = next.nextIndex;
    } else if (arg === '--covers') {
      const next = readValue(arg, index);
      options.covers = next.value;
      index = next.nextIndex;
    } else if (arg === '--summary') {
      const next = readValue(arg, index);
      if (options.command === 'doc' && options.subcommand === 'create') {
        options.summary = next.value;
      } else {
        options.closeoutSummary = next.value;
      }
      index = next.nextIndex;
    } else if (arg === '--reviewed') {
      const next = readValue(arg, index);
      options.reviewed = next.value;
      index = next.nextIndex;
    } else if (arg.startsWith('-')) {
      options.error = `未知选项：${arg}`;
    } else if (options.command === 'doc' && (options.subcommand === 'create' || options.subcommand === 'update') && !options.docPhase) {
      if (['answer', 'preview', 'apply'].includes(arg)) {
        options.docPhase = arg;
      } else {
        options.error = `未知的 doc ${options.subcommand} 阶段：${arg}；可用阶段：answer、preview、apply`;
      }
    } else if (options.command === 'explain' && !options.explainRule) {
      options.explainRule = arg;
    } else if (options.command === 'explain' && !options.explainPath) {
      options.explainPath = arg;
    } else if (options.command === 'gate' && options.subcommand === 'commit-msg' && !options.commitMessageFile) {
      options.commitMessageFile = arg;
    } else {
      options.error = `无法识别的参数：${arg}`;
    }
    if (options.error) {
      break;
    }
  }

  if (options.git && options.command !== 'init' && !options.help && !options.version) {
    options.error = '--git 仅支持 init 命令';
  }
  if (options.global && options.command !== 'install' && !options.help && !options.version) {
    options.error = '--global 仅支持 install 命令';
  }
  if (options.upgrade && options.command !== 'init' && !options.help && !options.version) {
    options.error = '--upgrade 仅支持 init 命令';
  }
  if (options.overwriteSkills && options.command !== 'init' && !options.help && !options.version) {
    options.error = '--overwrite-skills 仅支持 init 命令';
  }
  if (options.latest && options.command !== 'verify' && !options.help && !options.version) {
    options.error = '--latest 仅支持 verify 命令';
  }
  if (options.fast && options.command !== 'verify' && !options.help && !options.version) {
    options.error = '--fast 仅支持 verify 命令';
  }
  if (options.baseline && options.command !== 'audit' && !options.help && !options.version) {
    options.error = '--baseline 仅支持 audit 命令。';
  }
  if (options.baseline && !['head', 'changed'].includes(options.baseline) && !options.help && !options.version) {
    options.error = '--baseline 仅支持 head 或 changed。';
  }
  if (options.dryRun && !(options.command === 'doc' && (options.subcommand === 'closeout' || options.subcommand === 'stage-closeout')) && !options.help && !options.version) {
    options.error = '--dry-run 仅支持 doc closeout 或 doc stage-closeout 命令。';
  }
  if (options.replaceStale && !(options.command === 'doc' && options.subcommand === 'closeout') && !options.help && !options.version) {
    options.error = '--replace-stale 仅支持 doc closeout 命令。';
  }
  if (options.pruneCoveredHistory && !(options.command === 'doc' && options.subcommand === 'closeout') && !options.help && !options.version) {
    options.error = '--prune-covered-history 仅支持 doc closeout 命令。';
  }
  if (options.authority && !(options.command === 'doc' && options.subcommand === 'retire-acceptance') && !options.help && !options.version) {
    options.error = '--authority 仅支持 doc retire-acceptance 命令。';
  }
  if (
    options.replaceLatest &&
    !(options.command === 'doc' && options.subcommand === 'refresh-proofs') &&
    !options.help &&
    !options.version
  ) {
    options.error = '--replace-latest 仅支持 doc refresh-proofs 命令';
  }
  if (options.skipExecutionHash && options.command !== 'verify' && !options.help && !options.version) {
    options.error = '--skip-execution-hash 仅支持 verify 命令';
  }
  if (options.manifestPath && options.command !== 'verify'
    && !(options.command === 'doc' && ['repair-index', 'adopt-sessions', 'recover-acceptance'].includes(options.subcommand))
    && !options.help && !options.version) {
    options.error = '--manifest 仅支持 verify、doc repair-index、doc adopt-sessions 或 doc recover-acceptance 命令';
  }
  if (options.command === 'install' && !options.global && !options.help && !options.version) {
    options.error = process.pkg
      ? 'install 命令需要 --global 选项（交互模式示例：install --global）'
      : 'install 命令需要 --global 选项（示例：aiaudit install --global）';
  }
  if (
    options.command === 'verify' &&
    options.subcommand !== 'plan' &&
    !options.fast &&
    !options.manifestPath &&
    !options.latest &&
    !options.help &&
    !options.version
  ) {
    options.error = 'verify 命令需要 --manifest <path> 或 --latest（示例：aiaudit verify --latest）';
  }
  if (options.command === 'verify' && options.subcommand === 'plan' && !options.error && !options.help && !options.version) {
    if (!options.fast) options.error = 'verify plan 当前仅支持 --fast（示例：aiaudit verify plan --file <PlanV1> --fast）';
    if (!options.error && !options.file) options.error = 'verify plan --fast 需要 --file <PlanV1>。';
  }
  if (
    options.json &&
    !options.help &&
    !options.version &&
    options.command === 'gate' &&
    (options.subcommand === 'pre-commit' || options.subcommand === 'commit-msg')
  ) {
    // gate pre-commit/commit-msg 是 git 钩子入口，直接 process.exit、不返回 payload，--json 无意义。
    // 收敛方向＝拒绝（不给钩子加 JSON 输出）：传 --json 时确定失败 exit 2，而非静默忽略。
    options.error =
      `gate ${options.subcommand} 是 git 钩子入口，不支持 --json；` +
      '仅 gate install、gate status 支持 --json。';
  }
  if (options.json && !options.help && !options.version && !options.error) {
    // --json 只被命令式 payload 命令消费（install/init/doctor/config explain/gate install·status）；
    // audit/report 走 runAudit，曾静默忽略 --json（误导性空操作）→ 现 fail-fast。
    const jsonSupported =
      options.command === 'install' ||
      options.command === 'init' ||
      options.command === 'doctor' ||
      options.command === 'doc' ||
      options.command === 'acceptance' ||
      options.command === 'audit' ||
      options.command === 'report' ||
      options.command === 'gate' ||
      options.command === 'hierarchy' ||
      options.command === 'verify' ||
      options.command === 'diagnostics' ||
      options.command === 'security' ||
      options.command === 'explain' ||
      (options.command === 'config' && ['explain', 'allow-root'].includes(options.subcommand));
    if (!jsonSupported) {
      options.error =
        '--json 仅支持 install、init、doctor、config explain/allow-root、explain、audit、report、doc、acceptance 或 gate 命令；' +
        'hierarchy、verify 命令也支持 --json；' +
        '机器可读审计报告请用：aiaudit report --format json [--out <path>]';
    }
  }
  if (options.format && !options.error && !options.help && !options.version && options.command !== 'report') {
    // F-06：--format 仅 report 消费；audit 曾静默忽略（误导性空操作）→ 对齐 --json fail-fast 先例。
    options.error =
      '--format 仅支持 report 命令；' +
      '机器可读审计报告请用：aiaudit report --format json [--out <path>]';
  }
  const quietSupported = new Set(['audit', 'init', 'install', 'doctor']);
  if (options.quietExplicit && !options.error && !options.help && !options.version && !quietSupported.has(options.command)) {
    options.error = '--quiet 仅支持 audit、init、install、doctor 命令。';
  }
  if (options.command === 'doc' && options.subcommand === 'create' && !options.error && !options.help && !options.version) {
    const phase = options.docPhase || 'start';
    const fastIntent = hasDocCreateFastIntent(options);
    if (fastIntent && phase !== 'start') {
      // 快速路径自己的错误 ABI 需要在 DocCommand 中返回 JSON payload，不能被通用 phase 校验提前截断。
    } else if (phase === 'start') {
      if (fastIntent) {
        // 快速路径允许缺失参数进入业务层，统一返回 E_DOC_CREATE_FAST_ARGS_INCOMPLETE。
      } else {
      if (!options.template) options.error = 'doc create 需要 --template <id>。';
      if (!options.error && !options.out) options.error = 'doc create 需要 --out <path>。';
      if (!options.error && options.answersFile && (options.field || options.value || options.valueFile)) options.error = '--answers-file 不能与 --field/--value/--value-file 同时使用。';
      }
    } else if (phase === 'answer') {
      if (!options.session) options.error = 'doc create answer 需要 --session <id>。';
      if (!options.error && !options.answersFile && !options.field) options.error = 'doc create answer 需要 --answers-file <json> 或 --field <id>。';
      if (!options.error && !options.answersFile && !options.value && !options.valueFile) options.error = 'doc create answer 需要 --value <text> 或 --value-file <path>。';
      if (!options.error && options.answersFile && (options.field || options.value || options.valueFile)) options.error = '--answers-file 不能与 --field/--value/--value-file 同时使用。';
    } else if (phase === 'preview' || phase === 'apply') {
      if (!options.session) options.error = `doc create ${phase} 需要 --session <id>。`;
    }
  }
  if (options.command === 'doc' && options.subcommand === 'update' && !options.error && !options.help && !options.version) {
    const phase = options.docPhase || 'start';
    if (options.refreshProof) {
      if (!options.file) options.error = 'doc update --refresh-proof 需要 --file <path>。';
      if (!options.error && !options.reason) options.error = 'doc update --refresh-proof 需要 --reason <text>。';
      if (!options.error && options.action) options.error = 'doc update --refresh-proof 不支持 --action。';
    } else if (phase === 'start') {
      if (!options.file) options.error = 'doc update 需要 --file <path>。';
      if (!options.error && options.apply && !options.answersFile) options.error = 'doc update --apply 需要 --answers-file <json>。';
      if (!options.error && !options.section && (options.action || options.recordId)) options.error = '不带 --section 时，请在 --answers-file 中填写文档级 operations 或 replace-document；--action/--record-id 仅用于单节调用。';
      if (!options.error && options.answersFile && (options.field || options.value || options.valueFile)) options.error = '--answers-file 不能与 --field/--value/--value-file 同时使用。';
      if (!options.error && options.action === 'replace-record' && !options.recordId) {
        options.error = 'doc update --action replace-record 需要 --record-id <id>。';
      }
      if (!options.error && options.recordId && options.action !== 'replace-record') {
        options.error = '--record-id 仅支持 doc update --action replace-record。';
      }
    } else if (phase === 'answer') {
      if (!options.session) options.error = 'doc update answer 需要 --session <id>。';
      if (!options.error && !options.answersFile && !options.field) options.error = 'doc update answer 需要 --answers-file <json> 或 --field <id>。';
      if (!options.error && !options.answersFile && !options.value && !options.valueFile) options.error = 'doc update answer 需要 --value <text> 或 --value-file <path>。';
      if (!options.error && options.answersFile && (options.field || options.value || options.valueFile)) options.error = '--answers-file 不能与 --field/--value/--value-file 同时使用。';
      if (!options.error && options.action) options.error = '--action 仅支持 doc update start。';
    } else if (phase === 'preview' || phase === 'apply') {
      if (!options.session) options.error = `doc update ${phase} 需要 --session <id>。`;
      if (!options.error && options.action) options.error = '--action 仅支持 doc update start。';
    }
  }
  if (options.command === 'doc' && !options.error && !options.help && !options.version) {
    const unsupported = findDocPhaseUnsupportedOptions(options);
    if (unsupported.length > 0) {
      const phase = ['create', 'update'].includes(options.subcommand) ? ` ${options.docPhase || 'start'}` : '';
      options.error = `doc ${options.subcommand}${phase} 不支持选项：${unsupported.join('、')}。`;
    }
  }
  if (options.command === 'doc' && options.subcommand === 'refresh-proofs' && !options.error && !options.help && !options.version) {
    const unsupported = findDocRefreshProofsUnsupportedOptions(options);
    if (unsupported.length > 0) {
      options.error =
        `doc refresh-proofs 不支持选项：${unsupported.join('、')}；` +
        '可用选项：--only、--replace-latest、--json、--full、--for-agent、--config、--repo-root、--audit-root。';
    }
  }
  if (options.command === 'doc' && options.subcommand === 'split-section' && !options.error && !options.help && !options.version) {
    const unsupported = findDocSplitSectionUnsupportedOptions(options);
    if (unsupported.length > 0) {
      options.error =
        `doc split-section 不支持选项：${unsupported.join('、')}；` +
        '可用选项：--file、--section、--from-line、--new-section、--title、--preview-hash、--apply、--json、--config、--repo-root、--audit-root。';
    }
    if (!options.error && !options.file) options.error = 'doc split-section 需要 --file <path>。';
    if (!options.error && !options.section) options.error = 'doc split-section 需要 --section <id>。';
    if (!options.error && !options.fromLine) options.error = 'doc split-section 需要 --from-line <line>。';
    if (!options.error && !options.newSection) options.error = 'doc split-section 需要 --new-section <id>。';
    if (!options.error && !options.title) options.error = 'doc split-section 需要 --title <text>。';
    if (!options.error && options.apply && !options.previewHash) options.error = 'doc split-section --apply 需要 --preview-hash <sha256>。';
    if (!options.error && !options.apply && options.previewHash) options.error = '--preview-hash 仅支持 doc split-section --apply。';
  }
  if (options.command === 'doc' && ['repair-index', 'adopt-history'].includes(options.subcommand) && !options.error && !options.help && !options.version) {
    if (!options.file) options.error = `doc ${options.subcommand} 需要 --file <path>。`;
    if (!options.error && options.apply && !options.previewHash) options.error = `doc ${options.subcommand} --apply 需要 --preview-hash <sha256>。`;
    if (!options.error && !options.apply && options.previewHash) options.error = `--preview-hash 仅支持 doc ${options.subcommand} --apply。`;
  }
  if (options.command === 'doc' && options.subcommand === 'recover-acceptance' && !options.error && !options.help && !options.version) {
    const unsupported = findDocPhaseUnsupportedOptions(options);
    if (unsupported.length) options.error = `doc recover-acceptance 不支持选项：${unsupported.join('、')}。`;
    if (!options.error && (!options.file || !options.manifestPath || !options.reason)) options.error = 'doc recover-acceptance 需要 --file、--manifest 和 --reason。';
    if (!options.error && options.apply !== Boolean(options.previewHash)) options.error = '--apply 和 --preview-hash 必须同时提供。';
  }
  if (options.command === 'doc' && options.subcommand === 'retire-acceptance' && !options.error && !options.help && !options.version) {
    if (!options.file || !options.recordId || !options.reason || !options.authority) options.error = 'doc retire-acceptance 需要 --file、--record-id、--reason 和 --authority <DecisionV1#section>。';
    if (!options.error && options.apply && !options.previewHash) options.error = 'doc retire-acceptance --apply 需要 --preview-hash。';
    if (!options.error && !options.apply && options.previewHash) options.error = '--preview-hash 仅支持 doc retire-acceptance --apply。';
  }
  if (options.command === 'doc' && options.subcommand === 'closeout' && !options.error && !options.help && !options.version) {
    const unsupported = findDocCloseoutUnsupportedOptions(options);
    if (unsupported.length > 0) {
      options.error =
        `doc closeout 不支持选项：${unsupported.join('、')}；` +
        '可用选项：--file、--proof、--dry-run、--replace-stale、--prune-covered-history、--json、--config、--repo-root、--audit-root。';
    }
    if (!options.error && !options.file) options.error = 'doc closeout 需要 --file <PlanV1>。';
    if (!options.error && !options.proofRef) options.error = 'doc closeout 需要 --proof <repo-relative proofRef>。';
  }
  if (options.command === 'doc' && options.subcommand === 'stage-closeout' && !options.error && !options.help && !options.version) {
    const unsupported = findDocStageCloseoutUnsupportedOptions(options);
    if (unsupported.length > 0) {
      options.error =
        `doc stage-closeout 不支持选项：${unsupported.join('、')}；` +
        '可用选项：--file、--dry-run、--json、--config、--repo-root、--audit-root。';
    }
    if (!options.error && !options.file) options.error = 'doc stage-closeout 需要 --file <PlanV1>。';
  }
  if (options.command === 'doc' && (options.subcommand === 'show' || options.subcommand === 'archive') && !options.error && !options.help && !options.version) {
    if (!options.file) options.error = `doc ${options.subcommand} 需要 --file <path>。`;
    if (!options.error && options.subcommand === 'archive' && !options.reason) options.error = 'doc archive 需要 --reason <text>。';
    if (!options.error && options.subcommand === 'archive' && options.out) options.error = 'doc archive 使用固定归档目录，不支持 --out。';
  }
  if (options.command === 'doc' && options.subcommand === 'show' && !options.error && !options.help && !options.version) {
    const unsupported = findDocShowUnsupportedOptions(options);
    if (unsupported.length > 0) {
      options.error =
        `doc show 不支持选项：${unsupported.join('、')}；` +
        '可用选项：--file、--section、--offset、--limit、--full、--json、--config、--repo-root、--audit-root。';
    }
    if (!options.error && options.section && options.full) {
      options.error = 'doc show --section 与 --full 不能同时使用；请用 --section 分页精读，或只用 --full 输出全文。';
    }
    if (!options.error && options.content) {
      options.full = true;
    }
    if (!options.error && hasDocShowPagingOptions(options) && !options.section) {
      options.error = '--offset/--limit 仅支持 doc show --section <id> 模式。';
    }
    if (!options.error && options.section) {
      options.error = validateDocShowSectionPagingOptions(options);
    }
  }
  if (options.command === 'doc' && options.subcommand === 'list' && !options.error && !options.help && !options.version) {
    const unsupported = findDocListUnsupportedOptions(options);
    if (unsupported.length > 0) {
      options.error =
        `doc list 不支持选项：${unsupported.join('、')}；` +
        '可用选项：--template、--offset、--limit、--json、--for-agent、--config、--repo-root、--audit-root。';
    }
    if (!options.error) options.error = validateDocListPagingOptions(options);
  }
  if (options.command === 'doc' && options.subcommand === 'search' && !options.error && !options.help && !options.version) {
    const unsupported = findDocSearchUnsupportedOptions(options);
    if (unsupported.length > 0) {
      options.error =
        `doc search 不支持选项：${unsupported.join('、')}；` +
        '可用选项：--query、--offset、--limit、--json、--config、--repo-root、--audit-root。';
    }
    if (!options.error && !String(options.query || '').trim()) {
      options.error = 'doc search 需要 --query <text>。';
    }
    if (!options.error) options.error = validateDocSearchPagingOptions(options);
  }
  if (options.command === 'doc' && options.subcommand === 'diagnose' && !options.error && !options.help && !options.version) {
    const unsupported = findDocDiagnoseUnsupportedOptions(options);
    if (unsupported.length > 0) {
      options.error =
        `doc diagnose 不支持选项：${unsupported.join('、')}；` +
        '可用选项：--file、--section、--json、--config、--repo-root、--audit-root。';
    }
    if (!options.error && !options.file) {
      options.error = 'doc diagnose 需要 --file <path>。';
    }
  }
  if (options.command === 'acceptance' && options.subcommand === 'run' && !options.error && !options.help && !options.version) {
    const unsupported = findAcceptanceRunUnsupportedOptions(options);
    if (unsupported.length > 0) {
      options.error =
        `acceptance run 不支持选项：${unsupported.join('、')}；` +
        '可用选项：--command-id、--file、--proof、--reaccept-command-ids、--reaccept-batch、--json、--full、--config、--repo-root、--audit-root。';
    }
    if (!options.error && !options.commandId) options.error = 'acceptance run 需要 --command-id <id>。';
    if (!options.error && options.reacceptBatch !== null && (!String(options.reacceptBatch).trim()
      || options.file || options.proofRefExplicit || options.reacceptCommandIds !== null)) {
      options.error = '--reaccept-batch 不得为空或与 --file、--proof、--reaccept-command-ids 混用。';
    }
    if (!options.error && options.reacceptCommandIds !== null
      && (!options.file || !String(options.reacceptCommandIds || '').trim()
        || (options.proofRefExplicit && !String(options.proofRef || '').trim()))) {
      options.error = '重新验收批次需要 --file、非空 --reaccept-command-ids；提供 --proof 时不得为空。';
    }
  }
  if (options.command === 'diagnostics' && !options.error && !options.help && !options.version) {
    const unsupported = findDiagnosticsUnsupportedOptions(options);
    if (!options.error && unsupported.length > 0) {
      options.error = `diagnostics ${options.subcommand} 不支持选项：${unsupported.join('、')}。`;
    }
  }
  if (options.command === 'security' && !options.error && !options.help && !options.version) {
    const unsupported = findSecurityUnsupportedOptions(options);
    if (unsupported.length > 0) {
      options.error =
        `security ${options.subcommand} 不支持选项：${unsupported.join('、')}；` +
        '可用选项：--json、--repo-root。';
    }
  }
  if (options.query && !(options.command === 'doc' && options.subcommand === 'search') && !options.error && !options.help && !options.version) {
    options.error = '--query 仅支持 doc search 命令。';
  }
  if (hasDiagnosticsSearchOnlyOptions(options) && !(options.command === 'diagnostics' && options.subcommand === 'search') && !options.error && !options.help && !options.version) {
    options.error = '--filter/--select 仅支持 diagnostics search。';
  }
  if (options.cursor && !(options.command === 'diagnostics' && ['projects', 'search'].includes(options.subcommand)) && !options.error && !options.help && !options.version) {
    options.error = '--cursor 仅支持 diagnostics projects/search。';
  }
  if (hasDiagnosticsWindowOptions(options) && !(options.command === 'diagnostics' && ['projects', 'stats', 'search'].includes(options.subcommand)) && !options.error && !options.help && !options.version) {
    options.error = '--project/--days 仅支持 diagnostics projects/stats/search。';
  }
  if (options.reacceptBatch !== null && !(options.command === 'acceptance' && options.subcommand === 'run') && !options.error && !options.help && !options.version) {
    options.error = '--reaccept-batch 仅支持 acceptance run。';
  }
  if (options.reacceptCommandIds !== null && !(options.command === 'acceptance' && options.subcommand === 'run') && !options.error && !options.help && !options.version) {
    options.error = '--reaccept-command-ids 仅支持 acceptance run。';
  }
  if (hasDocCloseoutOnlyOptions(options) && !(options.command === 'doc' && options.subcommand === 'closeout')
    && !(options.command === 'acceptance' && options.subcommand === 'run' && options.reacceptCommandIds !== null
      && !options.replaceStale && !options.exitCode && !options.scope && !options.covers && !options.reviewed)
    && !options.error && !options.help && !options.version) {
    options.error = '--proof/--replace-stale/--exit-code/--scope/--covers/--reviewed 仅支持 doc closeout 命令。';
  }
  if (
    options.closeoutSummary &&
    !(options.command === 'doc' && options.subcommand === 'closeout') &&
    !(options.command === 'doc' && options.subcommand === 'create') &&
    !options.error &&
    !options.help &&
    !options.version
  ) {
    options.error = '--summary 仅支持 doc closeout 或 doc create 快速路径。';
  }
  if (
    options.commandId &&
    !(options.command === 'acceptance' && options.subcommand === 'run') &&
    !(options.command === 'doc' && options.subcommand === 'closeout') &&
    !options.error &&
    !options.help &&
    !options.version
  ) {
    options.error = '--command-id 仅支持 acceptance run 命令。';
  }
  if (
    hasDocShowPagingOptions(options) &&
    !(options.command === 'doc' && options.subcommand === 'show' && options.section) &&
    !(options.command === 'doc' && options.subcommand === 'list') &&
    !(options.command === 'doc' && options.subcommand === 'search') &&
    !(options.command === 'diagnostics' && ['projects', 'search'].includes(options.subcommand)) &&
    !options.error &&
    !options.help &&
    !options.version
  ) {
    options.error = '--offset/--limit 仅支持 doc show --section <id>、doc list、doc search 或 diagnostics search。';
  }
  if (
    options.answersFile &&
    !(options.command === 'doc' && ['create', 'update'].includes(options.subcommand) && ['start', 'answer'].includes(options.docPhase || 'start')) &&
    !options.error &&
    !options.help &&
    !options.version
  ) {
    options.error = '--answers-file 仅支持 doc create/update 的 start 或 answer 阶段。';
  }
  if (
    options.action &&
    !(options.command === 'doc' && options.subcommand === 'update' && !options.docPhase && !options.refreshProof) &&
    !options.error &&
    !options.help &&
    !options.version
  ) {
    options.error = '--action 仅支持 doc update start。';
  }
  if (
    options.recordId &&
    !(options.command === 'doc' && options.subcommand === 'update' && !options.docPhase && !options.refreshProof && options.action === 'replace-record') &&
    !(options.command === 'doc' && options.subcommand === 'retire-acceptance') &&
    !options.error &&
    !options.help &&
    !options.version
  ) {
    options.error = '--record-id 仅支持 doc update --action replace-record 或 doc retire-acceptance。';
  }
  if (
    options.apply &&
    !(options.command === 'doc' && ['split-section', 'repair-index', 'adopt-history', 'adopt-sessions', 'retire-acceptance', 'recover-acceptance'].includes(options.subcommand)) &&
    !(options.command === 'doc' && options.subcommand === 'create') &&
    !(options.command === 'doc' && options.subcommand === 'update' && !options.docPhase && !options.refreshProof) &&
    !(options.command === 'config' && options.subcommand === 'allow-root') &&
    !options.error &&
    !options.help &&
    !options.version
  ) {
    options.error = '--apply 仅支持 doc create/update、doc split-section、doc repair-index、doc adopt-history、doc adopt-sessions、doc retire-acceptance 或 config allow-root 命令。';
  }
  if (options.preview && !(options.command === 'config' && options.subcommand === 'allow-root') && !options.error && !options.help && !options.version) {
    options.error = '--preview 仅支持 config allow-root 命令。';
  }
  if (options.add && !(options.command === 'config' && options.subcommand === 'allow-root') && !options.error && !options.help && !options.version) {
    options.error = '--add 仅支持 config allow-root 命令。';
  }
  if (options.command === 'config' && options.subcommand === 'allow-root' && !options.error && !options.help && !options.version) {
    if (!options.add) options.error = 'config allow-root 需要 --add <根目录>。';
    if (!options.error && options.preview === options.apply) {
      options.error = 'config allow-root 必须且只能选择 --preview 或 --apply。';
    }
  }
  if (options.command === 'explain' && !options.error && !options.help && !options.version) {
    if (!options.explainRule || !options.explainPath) options.error = 'explain 需要 <rule-id> <仓库相对路径>。';
    else {
      const normalized = normalizeOnlyPathArg(options.explainPath);
      if (normalized.error) options.error = normalized.error.replace('--only', 'explain');
      else options.explainPath = normalized.value;
    }
  }
  if (
    (options.fromLine || options.newSection) &&
    !(options.command === 'doc' && options.subcommand === 'split-section') &&
    !options.error &&
    !options.help &&
    !options.version
  ) {
    options.error = '--from-line/--new-section 仅支持 doc split-section 命令。';
  }
  if (
    options.title &&
    !(options.command === 'doc' && options.subcommand === 'split-section') &&
    !(options.command === 'doc' && options.subcommand === 'create') &&
    !options.error &&
    !options.help &&
    !options.version
  ) {
    options.error = '--title 仅支持 doc create 或 doc split-section 命令。';
  }
  if (
    (options.docId || options.docModule || options.docParent || options.summary) &&
    !(options.command === 'doc' && options.subcommand === 'create') &&
    !options.error &&
    !options.help &&
    !options.version
  ) {
    options.error = '--id/--module/--parent/--summary 仅支持 doc create 命令。';
  }
  if (
    options.previewHash &&
    !(options.command === 'doc' && ['split-section', 'repair-index', 'adopt-history', 'adopt-sessions', 'retire-acceptance', 'recover-acceptance'].includes(options.subcommand) && options.apply) &&
    !options.error &&
    !options.help &&
    !options.version
  ) {
    options.error = '--preview-hash 仅支持 doc split-section、doc repair-index、doc adopt-history、doc adopt-sessions 或 doc retire-acceptance 的 --apply。';
  }

  return options;
}

async function commandAcceptance(options, invocationState = null) {
  const runtime = createRuntime(options);
  const mergedConfig = loadMergedAuditConfig(runtime.repoRoot, runtime.configPath, {}, {
    ...runtime.resolveOpts,
    hostRoot: runtime.hostRoot,
    isEngineDevRepo: runtime.devRepo,
    explicitCliConfig: Boolean(options.configFile && String(options.configFile).trim()),
  });
  recordInvocationTokenOutputMinChars(invocationState, mergedConfig);
  let diagnostics;
  const proof = await runAcceptanceProof({
    repoRoot: runtime.repoRoot,
    engineRoot: runtime.engineRoot,
    entryFile: __filename,
    gateConfig: getDocumentGateConfig(mergedConfig),
    commandId: options.commandId,
    freshness: true,
    persist: true,
    includeReacceptanceBatch: (options.reacceptCommandIds !== undefined && options.reacceptCommandIds !== null)
      || (options.reacceptBatch !== undefined && options.reacceptBatch !== null),
    executeCommand: (command) => {
      const auditOptions = resolveAcceptanceAuditOptions(command, runtime);
      if (!auditOptions) return options.reacceptCommandIds !== null || options.reacceptBatch !== null
        ? { status: 1, acceptanceError: { code: 'E_ACCEPTANCE_REACCEPTANCE_BATCH', message: '重新验收当前命令必须是同一 repo/config/入口的自身 audit，拒绝普通命令回退。' } }
        : undefined;
      if (options.reacceptCommandIds !== null || options.reacceptBatch !== null) auditOptions.reacceptanceOptions = {
        file: options.file, proofRef: options.proofRef, reacceptCommandIds: options.reacceptCommandIds, reacceptBatch: options.reacceptBatch,
      };
      return executeAcceptanceAuditInWorker(command, auditOptions, __filename);
    },
    ...(options.full ? { onFailureOutput: (value) => { diagnostics = value; } } : {}),
  });
  return { ...proof, command: 'acceptance run', ...(diagnostics ? { diagnostics } : {}) };
}

function resolveAcceptanceAuditOptions(command, runtime) {
  const args = getSelfAuditArgs(command, __filename);
  if (!args || command.resultContract) return null;
  const options = parseArgs(args);
  if (options.error || options.command !== 'audit') return null;
  if (!options.repoRoot) options.repoRoot = command.cwdAbsolute;
  const resolved = createRuntime(options);
  if (path.resolve(resolved.repoRoot) !== path.resolve(runtime.repoRoot)
    || path.resolve(resolved.configPath) !== path.resolve(runtime.configPath)) return null;
  return options;
}

async function executeAcceptanceAudit(command, options) {
  const runtime = createRuntime(options);
  const config = loadMergedAuditConfig(runtime.repoRoot, runtime.configPath, {}, {
    ...runtime.resolveOpts, hostRoot: runtime.hostRoot, isEngineDevRepo: runtime.devRepo,
    explicitCliConfig: Boolean(options.configFile && String(options.configFile).trim()),
  });
  const handle = await prepareAcceptanceAuditContext({ root: runtime.repoRoot,
    hostRoot: runtime.hostRoot, configPath: runtime.configPath,
    engineRoot: runtime.engineRoot, entryFile: __filename, config }, command, options.reacceptanceOptions,
  (peer) => Boolean(resolveAcceptanceAuditOptions(peer, runtime)));
  if (handle?.error) return { exitCode: 2, acceptanceError: handle.error };
  const batch = getAcceptanceAuditBatch(handle);
  const structured = shouldUseStructuredAuditOutput(options);
  const result = await runAudit(options, { print: !structured, acceptanceAuditHandle: handle });
  if (batch) {
    const verified = batch.verify();
    if (!verified.ok) return { ...result, exitCode: 2, acceptanceError: verified };
    if (result.exitCode === 0) result.reacceptanceBatch = batch.descriptor;
  }
  if (structured) {
    attachReportAdvisory(result.context, result.report);
    const payload = await buildAuditCommandPayload(result, options);
    if (options.json) writeReportPayload(payload, options);
    else printAuditAgentSummary(payload);
  }
  return result;
}

function resolveAcceptanceCliExitCode(payload) {
  if (payload?.ok === true && payload.status === 'passed' && payload.persistStatus === 'persisted') return 0;
  if (payload?.status === 'blocked') return 2;
  return 1;
}

async function commandDoc(options, invocationState = null) {
  const runtime = createRuntime(options);
  const auditSession = createAuditSession({ runtime, options, entryFile: __filename });
  const mergedConfig = auditSession.getMergedConfig(() => loadMergedAuditConfig(runtime.repoRoot, runtime.configPath, {}, {
    ...runtime.resolveOpts,
    hostRoot: runtime.hostRoot,
    isEngineDevRepo: runtime.devRepo,
    explicitCliConfig: Boolean(options.configFile && String(options.configFile).trim()),
    session: auditSession,
  }));
  const rawUserConfig = auditSession.getRawUserConfig(() => loadAuditConfig(runtime.repoRoot, runtime.configPath));
  recordInvocationTokenOutputMinChars(invocationState, mergedConfig);
  const context = auditSession.getAuditContext(() => createAuditContext({
    root: runtime.repoRoot,
    entryFile: __filename,
    options,
    config: mergedConfig,
    rawUserConfig,
    configMeta: { devRepo: runtime.devRepo, externalCliConfig: runtime.externalCliConfig },
    auditSession,
  }));
  context.engineRoot = runtime.engineRoot;
  context.entryFile = __filename;
  context.hostRoot = runtime.hostRoot;
  context.isEngineDevRepo = runtime.devRepo;
  context.configPath = runtime.configPath;

  if (options.subcommand === 'task-init') return buildDocTaskInitPayload(context, options);
  if (options.subcommand === 'close') return buildDocClosePayload(context);
  if (options.subcommand === 'closeout') return runDocCloseoutCommand({ ...context, entryFile: __filename }, options);
  if (options.subcommand === 'stage-closeout') return runDocStageCloseoutCommand({ ...context, entryFile: __filename }, options);
  if (options.subcommand === 'retire-acceptance') return runDocRetireAcceptanceCommand(context, options);
  if (options.subcommand === 'recover-acceptance') return require('./Audit/DocRecoverAcceptanceCommand.js').runDocRecoverAcceptanceCommand(context, options);
  if (options.subcommand === 'create') return runDocCreateCommand(context, options);
  if (options.subcommand === 'update') return runDocUpdateCommand(context, options);
  if (options.subcommand === 'refresh-proofs') return runDocRefreshProofsCommand(context, options);
  if (options.subcommand === 'split-section') return runDocSplitSectionCommand(context, options);
  if (options.subcommand === 'repair-index') return require('./Audit/DocIndexRepairCommand.js').runDocIndexRepairCommand(context, options);
  if (options.subcommand === 'adopt-history') return require('./Audit/DocAdoptHistoryCommand.js').runDocAdoptHistoryCommand(context, options);
  if (options.subcommand === 'adopt-sessions') return require('./Audit/DocSessionBindingAdoption.js').runDocSessionBindingAdoptionCommand(context, options);
  if (options.subcommand === 'list') return buildDocListPayload(context, options);
  if (options.subcommand === 'show') return buildDocShowPayload(context, options);
  if (options.subcommand === 'archive') return buildDocArchivePayload(context, options);
  if (options.subcommand === 'search') return buildDocSearchPayload(context, options);
  if (options.subcommand === 'diagnose') return buildDocDiagnosePayload(context, options);
  throw userError(`未知的 doc 子命令：${options.subcommand}；可用子命令：task-init、close、closeout、stage-closeout、create、update、refresh-proofs、split-section、repair-index、adopt-history、adopt-sessions、list、show、archive、search、diagnose`);
}

function findAcceptanceRunUnsupportedOptions(options) {
  const checks = [
    [options.commitMessage, '--commit-msg'],
    [options.commitMessageFile, '--commit-msg-file'],
    [options.git, '--git'],
    [options.global, '--global'],
    [options.content, '--content'],
    [options.forAgent, '--for-agent'],
    [options.newOnly, '--new-only'],
    [options.errorsOnly, '--errors-only'],
    [options.quietExplicit, '--quiet'],
    [options.withGates, '--with-gates'],
    [options.upgrade, '--upgrade'],
    [options.overwriteSkills, '--overwrite-skills'],
    [options.auditAll, '--audit-all'],
    [Array.isArray(options.onlyPaths) && options.onlyPaths.length > 0, '--only'],
    [options.manifestPath, '--manifest'],
    [options.latest, '--latest'],
    [options.fast, '--fast'],
    [options.baseline, '--baseline'],
    [options.dryRun, '--dry-run'],
    [options.apply, '--apply'],
    [options.preview, '--preview'],
    [options.replaceLatest, '--replace-latest'],
    [options.skipExecutionHash, '--skip-execution-hash'],
    [options.format, '--format'],
    [options.out, '--out'],
    [options.docId, '--id'],
    [options.docModule, '--module'],
    [options.file && options.reacceptCommandIds === null, '--file'],
    [options.docParent, '--parent'],
    [options.section, '--section'],
    [options.offset !== null, '--offset'],
    [options.limit !== null, '--limit'],
    [options.fromLine, '--from-line'],
    [options.newSection, '--new-section'],
    [options.title, '--title'],
    [options.previewHash, '--preview-hash'],
    [options.action, '--action'],
    [options.recordId, '--record-id'],
    [options.reason, '--reason'],
    [options.refreshProof, '--refresh-proof'],
    [options.template, '--template'],
    [options.session, '--session'],
    [options.field, '--field'],
    [options.value, '--value'],
    [options.valueFile, '--value-file'],
    [options.answersFile, '--answers-file'],
    [options.query, '--query'],
    [options.proofRef && options.reacceptCommandIds === null, '--proof'],
    [options.exitCode, '--exit-code'],
    [options.scope, '--scope'],
    [options.covers, '--covers'],
    [options.closeoutSummary, '--summary'],
    [options.summary, '--summary'],
    [options.reviewed, '--reviewed'],
    [options.add, '--add'],
  ];
  return checks.filter(([enabled]) => Boolean(enabled)).map(([, option]) => option);
}

function hasDiagnosticsSearchOnlyOptions(options) {
  return options.filters.length > 0 || Boolean(options.select);
}

function hasDiagnosticsWindowOptions(options) {
  return Boolean(options.project || options.days);
}

function findDiagnosticsUnsupportedOptions(options) {
  const search = options.subcommand === 'search';
  const stats = options.subcommand === 'stats';
  const projects = options.subcommand === 'projects';
  const checks = [
    [options.configFile, '--config'], [options.auditRoot, '--audit-root'], [options.full, '--full'],
    [options.content, '--content'], [options.forAgent, '--for-agent'],
    [options.file, '--file'], [options.offset !== null, '--offset'],
    [options.limit !== null && !search && !projects, '--limit'], [options.query, '--query'],
    [options.filters.length > 0 && !search, '--filter'], [options.select && !search, '--select'],
    [options.cursor && !search && !projects, '--cursor'], [options.project && !search && !stats, '--project'],
    [options.days && !search && !stats && !projects, '--days'],
  ];
  return checks.filter(([enabled]) => Boolean(enabled)).map(([, option]) => option);
}

function findSecurityUnsupportedOptions(options) {
  const checks = [
    [options.configFile, '--config'], [options.auditRoot, '--audit-root'], [options.full, '--full'],
    [options.content, '--content'], [options.forAgent, '--for-agent'], [options.newOnly, '--new-only'],
    [options.errorsOnly, '--errors-only'], [options.quietExplicit, '--quiet'], [options.file, '--file'],
    [options.section, '--section'], [options.onlyPaths.length > 0, '--only'], [options.auditAll, '--audit-all'],
    [options.baseline, '--baseline'], [options.format, '--format'], [options.out, '--out'],
    [options.query, '--query'], [options.filters.length > 0, '--filter'], [options.select, '--select'],
    [options.cursor, '--cursor'], [options.project, '--project'], [options.days, '--days'],
  ];
  return checks.filter(([enabled]) => Boolean(enabled)).map(([, option]) => option);
}

function findDocListUnsupportedOptions(options) {
  const checks = [
    [options.file, '--file'],
    [options.section, '--section'],
    [options.action, '--action'],
    [options.reason, '--reason'],
    [options.refreshProof, '--refresh-proof'],
    [options.full, '--full'],
    [options.out, '--out'],
    [options.session, '--session'],
    [options.field, '--field'],
    [options.value, '--value'],
    [options.valueFile, '--value-file'],
    [options.answersFile, '--answers-file'],
    [Array.isArray(options.onlyPaths) && options.onlyPaths.length > 0, '--only'],
  ];
  return checks.filter(([enabled]) => Boolean(enabled)).map(([, option]) => option);
}

function findDocStageCloseoutUnsupportedOptions(options) {
  const checks = [
    [options.proofRef, '--proof'],
    [options.replaceStale, '--replace-stale'],
    [options.section, '--section'],
    [options.action, '--action'],
    [options.reason, '--reason'],
    [options.refreshProof, '--refresh-proof'],
    [options.full, '--full'],
    [options.content, '--content'],
    [options.out, '--out'],
    [options.session, '--session'],
    [options.field, '--field'],
    [options.value, '--value'],
    [options.valueFile, '--value-file'],
    [options.answersFile, '--answers-file'],
    [Array.isArray(options.onlyPaths) && options.onlyPaths.length > 0, '--only'],
  ];
  return checks.filter(([enabled]) => Boolean(enabled)).map(([, option]) => option);
}

function findDocShowUnsupportedOptions(options) {
  const checks = [
    [options.action, '--action'],
    [options.reason, '--reason'],
    [options.refreshProof, '--refresh-proof'],
    [options.template, '--template'],
    [options.out, '--out'],
    [options.session, '--session'],
    [options.field, '--field'],
    [options.value, '--value'],
    [options.valueFile, '--value-file'],
    [options.forAgent, '--for-agent'],
    [options.newOnly, '--new-only'],
    [options.errorsOnly, '--errors-only'],
    [Array.isArray(options.onlyPaths) && options.onlyPaths.length > 0, '--only'],
  ];
  return checks.filter(([enabled]) => Boolean(enabled)).map(([, option]) => option);
}

function findDocRefreshProofsUnsupportedOptions(options) {
  const checks = [
    [options.file, '--file'],
    [options.section, '--section'],
    [options.action, '--action'],
    [options.reason, '--reason'],
    [options.refreshProof, '--refresh-proof'],
    [options.out, '--out'],
    [options.template, '--template'],
    [options.session, '--session'],
    [options.field, '--field'],
    [options.value, '--value'],
    [options.valueFile, '--value-file'],
    [options.content, '--content'],
    [options.newOnly, '--new-only'],
    [options.errorsOnly, '--errors-only'],
  ];
  return checks.filter(([enabled]) => Boolean(enabled)).map(([, option]) => option);
}

function findDocSplitSectionUnsupportedOptions(options) {
  const checks = [
    [options.action, '--action'],
    [options.reason, '--reason'],
    [options.refreshProof, '--refresh-proof'],
    [options.full, '--full'],
    [options.content, '--content'],
    [options.out, '--out'],
    [options.template, '--template'],
    [options.session, '--session'],
    [options.field, '--field'],
    [options.value, '--value'],
    [options.valueFile, '--value-file'],
    [options.query, '--query'],
    [options.offset !== null, '--offset'],
    [options.limit !== null, '--limit'],
    [options.forAgent, '--for-agent'],
    [options.newOnly, '--new-only'],
    [options.errorsOnly, '--errors-only'],
    [Array.isArray(options.onlyPaths) && options.onlyPaths.length > 0, '--only'],
  ];
  return checks.filter(([enabled]) => Boolean(enabled)).map(([, option]) => option);
}

function findDocCloseoutUnsupportedOptions(options) {
  const checks = [
    [options.commandId, '--command-id'],
    [options.exitCode, '--exit-code'],
    [options.scope, '--scope'],
    [options.covers, '--covers'],
    [options.closeoutSummary, '--summary'],
    [options.reviewed, '--reviewed'],
    [options.section, '--section'],
    [options.action, '--action'],
    [options.reason, '--reason'],
    [options.refreshProof, '--refresh-proof'],
    [options.full, '--full'],
    [options.out, '--out'],
    [options.template, '--template'],
    [options.session, '--session'],
    [options.field, '--field'],
    [options.value, '--value'],
    [options.valueFile, '--value-file'],
    [options.content, '--content'],
    [options.forAgent, '--for-agent'],
    [options.newOnly, '--new-only'],
    [options.errorsOnly, '--errors-only'],
    [Array.isArray(options.onlyPaths) && options.onlyPaths.length > 0, '--only'],
  ];
  return checks.filter(([enabled]) => Boolean(enabled)).map(([, option]) => option);
}

function hasDocCloseoutOnlyOptions(options) {
  return Boolean(options.proofRef || options.replaceStale || options.exitCode || options.scope || options.covers || options.reviewed);
}

function hasDocCreateFastIntent(options) {
  return Boolean(options.apply || options.docId || options.docModule || options.docParent || options.title || options.summary);
}

function findDocSearchUnsupportedOptions(options) {
  const checks = [
    [options.file, '--file'],
    [options.section, '--section'],
    [options.action, '--action'],
    [options.reason, '--reason'],
    [options.refreshProof, '--refresh-proof'],
    [options.full, '--full'],
    [options.out, '--out'],
    [options.template, '--template'],
    [options.session, '--session'],
    [options.field, '--field'],
    [options.value, '--value'],
    [options.valueFile, '--value-file'],
    [options.content, '--content'],
    [options.forAgent, '--for-agent'],
    [options.newOnly, '--new-only'],
    [options.errorsOnly, '--errors-only'],
    [Array.isArray(options.onlyPaths) && options.onlyPaths.length > 0, '--only'],
  ];
  return checks.filter(([enabled]) => Boolean(enabled)).map(([, option]) => option);
}

function findDocDiagnoseUnsupportedOptions(options) {
  const checks = [
    [options.query, '--query'],
    [options.template, '--template'],
    [options.action, '--action'],
    [options.reason, '--reason'],
    [options.refreshProof, '--refresh-proof'],
    [options.full, '--full'],
    [options.out, '--out'],
    [options.session, '--session'],
    [options.field, '--field'],
    [options.value, '--value'],
    [options.valueFile, '--value-file'],
    [options.offset !== null, '--offset'],
    [options.limit !== null, '--limit'],
    [Array.isArray(options.onlyPaths) && options.onlyPaths.length > 0, '--only'],
  ];
  return checks.filter(([enabled]) => Boolean(enabled)).map(([, option]) => option);
}

function hasDocShowPagingOptions(options) {
  return options.offset !== null || options.limit !== null;
}

function validateDocShowSectionPagingOptions(options) {
  const offset = parseNonNegativeIntegerOption(options.offset, '--offset', { defaultValue: 0 });
  if (offset.error) return offset.error;
  const limit = parseNonNegativeIntegerOption(options.limit, '--limit', {
    defaultValue: null,
    min: 1,
    max: DOC_SHOW_SECTION_MAX_LIMIT,
  });
  if (limit.error) return limit.error;
  if (options.offset !== null) options.offset = offset.value;
  if (options.limit !== null) options.limit = limit.value;
  return '';
}

function validateDocListPagingOptions(options) {
  const offset = parseNonNegativeIntegerOption(options.offset, '--offset', { defaultValue: 0 });
  if (offset.error) return offset.error;
  const limit = parseNonNegativeIntegerOption(options.limit, '--limit', { defaultValue: options.forAgent ? 50 : null, min: 1, max: 50 });
  if (limit.error) return limit.error;
  if (options.offset !== null || options.forAgent) options.offset = offset.value;
  if (options.limit !== null || options.forAgent) options.limit = limit.value;
  return '';
}

function validateDocSearchPagingOptions(options) {
  const offset = parseNonNegativeIntegerOption(options.offset, '--offset', { defaultValue: 0 });
  if (offset.error) return offset.error;
  const limit = parseNonNegativeIntegerOption(options.limit, '--limit', { defaultValue: 8, min: 1, max: 50 });
  if (limit.error) return limit.error;
  options.offset = offset.value;
  options.limit = limit.value;
  return '';
}

function parseNonNegativeIntegerOption(value, optionName, { defaultValue = null, min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === null || value === undefined || value === '') return { value: defaultValue };
  const raw = String(value).trim();
  if (!/^\d+$/.test(raw)) {
    return { error: formatIntegerOptionError(optionName, min, max) };
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return { error: formatIntegerOptionError(optionName, min, max) };
  }
  return { value: parsed };
}

function formatIntegerOptionError(optionName, min, max) {
  if (min === 0) return `${optionName} 必须是大于等于 0 的整数。`;
  return `${optionName} 必须是 ${min} 到 ${max} 之间的整数。`;
}

function normalizeOnlyPathArg(value) {
  const raw = String(value ?? '');
  const platformPath = process.platform === 'win32' ? raw.replace(/\\/g, '/') : raw;
  const normalized = platformPath.replace(/^\.\//, '');
  if (!normalized) {
    return { error: '--only 路径不能为空。' };
  }
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith('/') || path.isAbsolute(raw)) {
    return { error: `--only 路径须为仓库相对路径（不能用绝对路径）：${raw}` };
  }
  if (normalized.split('/').includes('..')) {
    return { error: `--only 路径不能包含 ..（父级跳转）：${raw}` };
  }
  return { value: normalized };
}

/**
 * 构造台账数组并可选挂接不可枚举的实时回调（保持普通数组语义，不污染 JSON.stringify / for..in）。
 */
function createActionLedger(onEntry) {
  const ledger = [];
  if (typeof onEntry === 'function') {
    Object.defineProperty(ledger, 'onEntry', {
      value: onEntry,
      enumerable: false,
      configurable: true,
    });
  }
  return ledger;
}

function recordLedger(ledger, entry) {
  if (!Array.isArray(ledger)) return;
  ledger.push(entry);
  if (typeof ledger.onEntry === 'function') {
    ledger.onEntry(entry);
  }
}

function commandInstall(options, runtimeOpts = {}) {
  if (!options.global) {
    throw userError('install requires --global');
  }
  const streamPresenter = runtimeOpts && runtimeOpts.streamPresenter ? runtimeOpts.streamPresenter : null;
  const startedAt = Date.now();
  const ledger = createActionLedger(streamPresenter ? (entry) => streamPresenter.entry(entry) : null);
  const missingEditors = [];
  const sourcePath = resolveGlobalInstallSource();
  const homeDir = process.env.AIAUDIT_INSTALL_HOME || os.homedir();
  const binDir = path.join(homeDir, '.openfsn', 'aiaudit', 'bin');
  const installedPath = path.join(binDir, process.platform === 'win32' ? 'aiaudit.exe' : 'aiaudit');
  const storeRoot = path.dirname(binDir);
  const pathResult = planUserPathUpdate(binDir);
  const installedPathExisted = fs.existsSync(installedPath);
  streamPresenter?.start({ version: packageJson.version, installedPath, storeRoot });
  let copied = false;
  let backupPath = '';
  try {
    streamPresenter?.phase(1, 4, '可执行文件安装', { kind: 'direct' });
    fs.mkdirSync(binDir, { recursive: true });
    if (path.resolve(sourcePath) !== path.resolve(installedPath)) {
      if (installedPathExisted) {
        backupPath = `${installedPath}.rollback-${process.pid}-${Date.now()}`;
        fs.copyFileSync(installedPath, backupPath);
      }
      fs.copyFileSync(sourcePath, installedPath);
      copied = true;
    }
    try {
      fs.chmodSync(installedPath, 0o755);
    } catch {
      // chmod is best-effort on Windows.
    }
    recordLedger(ledger, {
      phase: 'binary',
      status: copied ? (installedPathExisted ? 'update' : 'write') : 'skip',
      target: installedPath,
      detail: copied
        ? (installedPathExisted ? '覆盖更新全局可执行文件' : '安装全局可执行文件')
        : '源与目标路径相同，跳过复制',
    });
    streamPresenter?.phase(2, 4, '用户 PATH 绑定', { kind: 'direct' });
    applyUserPathUpdate(pathResult);
    if (backupPath) {
      try {
        fs.unlinkSync(backupPath);
      } catch {
        // Best effort cleanup; install already succeeded.
      }
    }
    recordLedger(ledger, {
      phase: 'path',
      status: pathResult.updated ? 'update' : pathResult.method === 'manual' ? 'keep' : 'skip',
      target: binDir,
      detail: pathResult.updated
        ? '已置顶写入用户 PATH（重开终端生效）'
        : pathResult.method === 'manual'
          ? 'Linux 未修改 PATH，请手动加入 ~/.openfsn/aiaudit/bin'
          : '已在用户 PATH 首位，跳过',
    });
  } catch (e) {
    rollbackGlobalInstall({ installedPath, binDir, copied, installedPathExisted, backupPath });
    if (isCliUserError(e)) {
      throw e;
    }
    throw userError(`install --global 失败：${/** @type {Error} */ (e).message}`);
  }
  // 复制内置系统模板与 host allowlist 到全局库（0036）：pkg 形态宿主从此加载系统模板。
  // engineRoot 取 __dirname（dev 为 packages/aiaudit；pkg 为快照根，Templates/ 已纳入 pkg assets）。
  streamPresenter?.phase(3, 4, `系统模板库入库（${BOOTSTRAP_TEMPLATE_IDS.length} 项）`, { kind: 'templates' });
  let templateStore;
  try {
    templateStore = materializeTemplateStore(path.resolve(__dirname), storeRoot, { ledger });
  } catch (e) {
    throw userError(`install --global 复制系统模板到全局库失败：${/** @type {Error} */ (e).message}`);
  }
  const actions = [];
  const warnings = [];
  if (pathResult.method === 'manual') {
    actions.push('Linux 未修改 PATH。可直接运行 ~/.openfsn/aiaudit/bin/aiaudit，使用 Git 钩子前请把该目录加入 PATH。');
  }
  streamPresenter?.phase(4, 4, '多编辑器出厂技能分发', { kind: 'skills' });
  ensureEditorSkills(homeDir, path.resolve(__dirname), undefined, warnings, actions, {
    userHome: path.resolve(homeDir),
    preserveExisting: true,
    ledger,
    missingEditors,
  });
  const payload = {
    command: 'install --global',
    ok: true,
    version: packageJson.version,
    durationMs: Date.now() - startedAt,
    copied,
    pathUpdated: pathResult.updated,
    pathPersisted: pathResult.persisted,
    pathMethod: pathResult.method,
    installedPath,
    binDir,
    sourcePath,
    storeRoot: templateStore.storeRoot,
    templatesInstalled: templateStore.count,
    actions,
    warnings,
    ledger,
    missingEditors,
    paths: {
      sourcePath,
      binDir,
      installedPath,
      storeRoot: templateStore.storeRoot,
    },
  };
  streamPresenter?.finish(payload);
  return payload;
}

function resolveGlobalInstallSource() {
  if (process.env.OFSL_AUDIT_TEST_MODE === '1' && process.env.AIAUDIT_TEST_PACKAGED_SOURCE) {
    if (fs.existsSync(process.env.AIAUDIT_TEST_PACKAGED_SOURCE)) {
      return process.env.AIAUDIT_TEST_PACKAGED_SOURCE;
    }
    throw userError('install --global 需要已打包的 AIAudit 可执行文件；请先运行 npm run build:all 重新打包。');
  }
  if (process.pkg) {
    return process.execPath;
  }
  const repoRoot = path.resolve(__dirname, '..', '..');
  const builtExe = process.platform === 'win32'
    ? path.join(repoRoot, 'dist', 'bin', 'win-x64', 'OpenFSN-AIAudit.exe')
    : path.join(repoRoot, 'dist', 'bin', 'linux-x64', 'OpenFSN-AIAudit');
  if (fs.existsSync(builtExe)) {
    return builtExe;
  }
  throw userError('install --global 需要已打包的 AIAudit 可执行文件；请先运行 npm run build:all 重新打包。');
}

function planUserPathUpdate(binDir) {
  // Linux 没有统一的用户 PATH 存储。保留已有 shell 配置，安装二进制与模板即可。
  if (process.platform === 'linux' && !Object.hasOwn(process.env, 'AIAUDIT_TEST_USER_PATH')) {
    return { updated: false, persisted: false, method: 'manual' };
  }
  const currentPath = readUserPathValue();
  const entries = splitPathList(currentPath);
  if (entries.length > 0 && samePathEntry(entries[0], binDir)) {
    return { updated: false, persisted: true, method: 'already-present' };
  }
  const withoutBinDir = entries.filter((entry) => !samePathEntry(entry, binDir));
  const nextPath = [binDir, ...withoutBinDir].join(path.delimiter);
  return { updated: true, persisted: true, method: getPathWriteMethod(), nextPath, priority: 'prepend' };
}

function applyUserPathUpdate(plan) {
  if (!plan.updated) {
    return;
  }
  const nextPath = plan.nextPath || '';
  writeUserPathValue(nextPath);
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') || 'PATH';
  process.env[pathKey] = nextPath;
}

function rollbackGlobalInstall({ installedPath, binDir, copied, installedPathExisted, backupPath }) {
  if (copied && installedPathExisted && backupPath && fs.existsSync(backupPath)) {
    try {
      fs.copyFileSync(backupPath, installedPath);
      fs.unlinkSync(backupPath);
    } catch {
      // Best effort rollback; the original failure is more useful to report.
    }
  } else if (copied && !installedPathExisted) {
    try {
      fs.unlinkSync(installedPath);
    } catch {
      // Best effort rollback; the original failure is more useful to report.
    }
  }
  try {
    fs.rmdirSync(binDir);
  } catch {
    // Keep non-empty parent directories intact.
  }
}

function readUserPathValue() {
  if (Object.prototype.hasOwnProperty.call(process.env, 'AIAUDIT_TEST_USER_PATH')) {
    return process.env.AIAUDIT_TEST_USER_PATH || '';
  }
  if (process.platform !== 'win32') {
    throw userError('install --global PATH 写入目前仅支持 Windows。');
  }
  const result = spawnSync('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    "[Environment]::GetEnvironmentVariable('Path', 'User')",
  ], { encoding: 'utf8' });
  if ((result.status ?? 1) !== 0) {
    throw userError(`读取用户 PATH 失败：${(result.stderr || result.stdout || '').trim()}`);
  }
  return String(result.stdout || '').trim();
}

function writeUserPathValue(value) {
  if (process.env.AIAUDIT_TEST_USER_PATH_FILE) {
    try {
      fs.writeFileSync(process.env.AIAUDIT_TEST_USER_PATH_FILE, value, 'utf8');
    } catch (e) {
      throw userError(`failed to update user PATH: ${/** @type {Error} */ (e).message}`);
    }
    return;
  }
  if (process.platform !== 'win32') {
    throw userError('install --global PATH 写入目前仅支持 Windows。');
  }
  const result = spawnSync('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    "[Environment]::SetEnvironmentVariable('Path', $env:AIAUDIT_NEW_USER_PATH, 'User')",
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      AIAUDIT_NEW_USER_PATH: value,
    },
  });
  if ((result.status ?? 1) !== 0) {
    throw userError(`更新用户 PATH 失败：${(result.stderr || result.stdout || '').trim()}`);
  }
}

function splitPathList(value) {
  return String(value || '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function samePathEntry(left, right) {
  const a = normalizePathEntry(left);
  const b = normalizePathEntry(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function normalizePathEntry(value) {
  return path.resolve(String(value || '')).replace(/[\\/]+$/, '');
}

function getPathWriteMethod() {
  if (process.env.AIAUDIT_TEST_USER_PATH_FILE) return 'test-file';
  return process.platform === 'win32' ? 'windows-user-env' : 'unsupported';
}

/**
 * 从 startDir 向上查找最近的 .git 所在目录；找不到返回 null。
 * 与 resolveRepoRoot 的回溯不同：本函数找不到时返回 null（而非兜底 startDir），
 * 供 --git 锚定 cwd 建库后判断是否嵌套于既有仓库。
 */
function findAncestorGitDir(startDir) {
  let dir = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function commandInit(options, invocationState = null, runtimeOpts = {}) {
  const streamPresenter = runtimeOpts && runtimeOpts.streamPresenter ? runtimeOpts.streamPresenter : null;
  const startedAt = Date.now();
  const ledger = createActionLedger(streamPresenter ? (entry) => streamPresenter.entry(entry) : null);
  const missingEditors = [];
  const runtime = createRuntime(options);
  const repoGitDir = path.join(runtime.repoRoot, '.git');
  // 嵌套独立仓库告知：--git 锚定 cwd 建库；若本次新建的 .git 嵌套于既有仓库内，记录其祖先根。
  let nestedUnderRepo = null;
  let gitCreated = false;
  if (options.git && !fs.existsSync(repoGitDir)) {
    const result = spawnSync('git', ['init'], { cwd: runtime.repoRoot });
    if ((result.status ?? 1) !== 0) {
      const output = [decodeProcessOutput(result.stdout), decodeProcessOutput(result.stderr)]
        .filter((value) => value && String(value).trim())
        .map((value) => String(value).trim())
        .join('\n');
      throw userError(output ? `git init 失败：${output}` : 'git init 失败');
    }
    gitCreated = true;
    nestedUnderRepo = findAncestorGitDir(path.dirname(runtime.repoRoot));
  }
  if (!fs.existsSync(repoGitDir)) {
    throw userError('当前目录及其父级均非 Git 仓库；如需在此初始化，请运行 `aiaudit init --git`。');
  }
  // 确认仓库合法后再开始流式输出标题框与各阶段，避免非法目录报错时多打半截框。
  streamPresenter?.start({
    version: packageJson.version,
    repoRoot: runtime.repoRoot,
    hostRoot: runtime.hostRoot,
  });
  streamPresenter?.phase(1, 5, 'Git 仓库与工作区锚定', { kind: 'standard' });
  recordLedger(ledger, {
    phase: 'git',
    status: gitCreated ? 'write' : 'skip',
    target: '.git/',
    detail: gitCreated ? '新建 Git 仓库' : '复用已有 Git 仓库',
  });
  resolveGitHookPaths(runtime.repoRoot);
  streamPresenter?.phase(2, 5, '宿主治理基线与受管脚手架', { kind: 'standard' });
  const { hostRoot, warnings, actions } = ensureHostReady(runtime.repoRoot, runtime.engineRoot, { ledger });
  if (runtime.devRepo) {
    warnings.push(
      '当前仓库是 AIAudit 引擎开发仓：已确认根级治理基线；源码自审规则仍以 '
      + 'packages/aiaudit/AiAudit.config.js 为真源，根级 .openfsn/aiaudit/AiAudit.config.js 不承载引擎规则。',
    );
  }
  if (nestedUnderRepo) {
    warnings.push(
      `已在 ${runtime.repoRoot} 新建独立 Git 仓库，但它嵌套于既有仓库 ${nestedUnderRepo} 内；`
      + '如非有意，请确认仓库边界（嵌套 Git 仓库通常应避免）。',
    );
  }
  // --upgrade 备份当前配置，按升级合同补齐安全默认，并生成完整脚手架供对照；不整体替换项目配置。
  let upgrade = null;
  if (options.upgrade) {
    const side = writeHostConfigUpgradeSidecar(hostRoot);
    actions.push(...side.actions);
    const hostRel = (path.relative(runtime.repoRoot, hostRoot) || '.openfsn/aiaudit').replace(/\\/g, '/');
    recordLedger(ledger, { phase: 'host', status: 'write', target: `${hostRel}/${HOST_CONFIG_FILE}.new`, detail: `生成升级对照脚手架（v${side.latestVersion}）` });
    if (side.backupPath) {
      recordLedger(ledger, { phase: 'host', status: 'write', target: `${hostRel}/${HOST_CONFIG_FILE}.bak`, detail: '备份当前宿主配置' });
    }
    if (Array.isArray(side.autoApplied) && side.autoApplied.length > 0) {
      recordLedger(ledger, { phase: 'host', status: 'update', target: `${hostRel}/${HOST_CONFIG_FILE}`, detail: `自动补齐安全默认（${side.autoApplied.join(', ')}）` });
    }
    upgrade = {
      sidecarFile: `${HOST_CONFIG_FILE}.new`,
      backupFile: side.backupPath ? `${HOST_CONFIG_FILE}.bak` : null,
      currentVersion: side.currentVersion,
      latestVersion: side.latestVersion,
      autoApplied: side.autoApplied || [],
    };
  }
  // 项目提示词种子：仅 init 播种（audit 路径不复活已删除的 AGENTS.md，见 HostBootstrap）。
  streamPresenter?.phase(3, 5, 'AI 协作提示词入口', { kind: 'standard' });
  const promptSeed = ensureProjectPromptSeed(runtime.repoRoot, runtime.engineRoot, warnings, getBannerText(), actions, ledger);
  // @aiep m1-workspace-skeleton-plan#feature/init-editor-skills
  // 编辑器技能分发：宿主 AiAudit.config.js 可经 editorSkillDirs 覆盖目标目录；缺省同步到已存在的用户级编辑器目录。
  const mergedConfig = loadMergedAuditConfig(runtime.repoRoot, runtime.configPath, {}, {
    ...runtime.resolveOpts,
    hostRoot: runtime.hostRoot,
    isEngineDevRepo: runtime.devRepo,
    explicitCliConfig: Boolean(options.configFile && String(options.configFile).trim()),
  });
  recordInvocationTokenOutputMinChars(invocationState, mergedConfig);
  const { editorPrompts, hints: promptHints } = await inspectEditorPrompts(runtime, mergedConfig, { promptSeed, actions, ledger });
  streamPresenter?.phase(4, 5, '多编辑器出厂技能分发', { kind: 'skills' });
  ensureEditorSkills(runtime.repoRoot, runtime.engineRoot, mergedConfig.editorSkillDirs, warnings, actions, {
    preserveExisting: !options.overwriteSkills,
    ledger,
    missingEditors,
  });
  streamPresenter?.phase(5, 5, 'Git 提交门禁钩子', { kind: 'hooks' });
  let gates = gateStatus(runtime.repoRoot);
  const hooksRel = (path.relative(runtime.repoRoot, gates.hooksDir) || '.git/hooks').replace(/\\/g, '/');
  if (options.withGates || options.git) {
    const beforePreCommit = gates.preCommit;
    const beforeCommitMsg = gates.commitMsg;
    installGateHooks(runtime.repoRoot);
    gates = gateStatus(runtime.repoRoot);
    const takenOver = gates.hooksPathTakenOver === true;
    const takenOverNote = takenOver
      ? `（已写入，但 core.hooksPath=${gates.hooksPath || ''} 接管未生效）`
      : '';
    recordLedger(ledger, {
      phase: 'hooks',
      status: takenOver ? 'keep' : 'hook',
      target: `${hooksRel}/pre-commit`,
      detail: takenOver
        ? `提交前审计门禁已写入${takenOverNote}`
        : (beforePreCommit ? '提交前审计门禁已刷新' : '提交前审计门禁已装入'),
    });
    recordLedger(ledger, {
      phase: 'hooks',
      status: takenOver ? 'keep' : 'hook',
      target: `${hooksRel}/commit-msg`,
      detail: takenOver
        ? `提交信息规范门禁已写入${takenOverNote}`
        : (beforeCommitMsg ? '提交信息规范门禁已刷新' : '提交信息规范门禁已装入'),
    });
  } else if (gates.preCommit || gates.commitMsg) {
    const takenOver = gates.hooksPathTakenOver === true;
    const takenOverSuffix = takenOver ? `（已被 core.hooksPath=${gates.hooksPath || ''} 接管未生效）` : '';
    recordLedger(ledger, {
      phase: 'hooks',
      status: gates.preCommit && takenOver ? 'keep' : 'skip',
      target: `${hooksRel}/pre-commit`,
      detail: gates.preCommit
        ? `提交前审计门禁已就位${takenOverSuffix}`
        : '提交前审计门禁未安装（运行 aiaudit gate install 补齐）',
    });
    recordLedger(ledger, {
      phase: 'hooks',
      status: gates.commitMsg && takenOver ? 'keep' : 'skip',
      target: `${hooksRel}/commit-msg`,
      detail: gates.commitMsg
        ? `提交信息规范门禁已就位${takenOverSuffix}`
        : '提交信息规范门禁未安装（运行 aiaudit gate install 补齐）',
    });
  }
  const hostRel = (path.relative(runtime.repoRoot, hostRoot) || '.openfsn/aiaudit').replace(/\\/g, '/');
  const nextSteps = buildInitNextSteps(hostRoot, gates, runtime.repoRoot);
  if (upgrade) {
    nextSteps.unshift(
      `配置升级：已生成 ${hostRel}/${HOST_CONFIG_FILE}.new（脚手架 v${upgrade.latestVersion}，当前 v${upgrade.currentVersion}）。`
      + (upgrade.autoApplied.length > 0
        ? `配置本体已自动补齐：${upgrade.autoApplied.join(', ')}。`
        : '本次未改动配置本体。')
      + `请用 diff 对照 ${hostRel}/${HOST_CONFIG_FILE} 与 ${hostRel}/${HOST_CONFIG_FILE}.new / ${hostRel}/${HOST_CONFIG_FILE}.bak；确认其中没有唯一配置及证据保留要求后再合并或清理。`,
    );
  }
  if (promptSeed.seeded) {
    nextSteps.unshift(`已播种项目根 ${PROJECT_PROMPT_FILE}（项目提示词，ProjectPromptV1 受管）：按各节「要求：」指引定制后提交。`);
  }
  const payload = {
    command: 'init',
    ok: true,
    version: packageJson.version,
    durationMs: Date.now() - startedAt,
    repoRoot: runtime.repoRoot,
    hostRoot,
    projectPrompt: {
      file: PROJECT_PROMPT_FILE,
      seeded: promptSeed.seeded,
      compliant: promptSeed.compliant && editorPrompts.project.valid === true,
      valid: editorPrompts.project.valid,
      aiauditBlockUpdated: promptSeed.aiauditBlockUpdated,
    },
    actions,
    warnings,
    ledger,
    missingEditors,
    gates,
    upgrade,
    editorPrompts,
    hints: [...pkgGateHints(gates), ...promptHints],
    nextSteps,
  };
  streamPresenter?.finish(payload);
  return payload;
}

/**
 * init 成功后给普通用户的可执行下一步（仅人读输出渲染；--json 同样携带）。
 */
function buildInitNextSteps(hostRoot, gates, repoRoot = '') {
  const steps = [
    '开始文档任务时运行 `aiaudit doc task-init --json` 获取 commandPlan；关闭前把命令证据写入 acceptanceRecords 后运行 `aiaudit doc close`。',
    '编辑并 `git add` 你的文档与代码后，运行 `aiaudit` 检查本次改动。',
  ];
  if (gates && gates.installed) {
    steps.push('提交门禁已安装：之后每次 `git commit` 会自动检查。');
  } else {
    steps.push('想让提交时自动检查，运行 `aiaudit gate install`。');
  }
  const rel = repoRoot ? path.relative(repoRoot, hostRoot).replace(/\\/g, '/') : '';
  const readmeTarget = rel && !rel.startsWith('..') && !path.isAbsolute(rel)
    ? `${rel}/README.md`
    : (repoRoot ? path.join(hostRoot, 'README.md') : '.openfsn/aiaudit/README.md');
  steps.push(`完整使用说明见 ${readmeTarget}。`);
  return steps;
}

/**
 * pkg/exe 模式下 git hooks 经 PATH 裸调 `aiaudit`（见 getSelfInvocation），未安装到 PATH 时提交会失败。
 * 仅在装好 hook 且 `aiaudit` 尚不在 PATH 时返回提示；已 install --global 的用户不再被唠叨。
 * node 开发模式（hook 用绝对路径）或未装 hook 时返回空数组。
 */
function pkgGateHints(gates) {
  if (process.pkg && gates && gates.installed && !isAiauditOnPath()) {
    if (process.platform === 'linux') {
      return ['Git 钩子需要 PATH 中的 aiaudit。请运行单文件的 install --global 并将 ~/.openfsn/aiaudit/bin 加入 PATH。'];
    }
    return [
      'git hooks 通过 PATH 调用 `aiaudit`；首次使用请直接运行拿到的 OpenFSN-AIAudit.exe 进入 `aiaudit>` 后输入 `install --global`，否则提交时 hook 无法找到可执行文件。',
    ];
  }
  return [];
}

/**
 * 探测 `aiaudit` 是否已在 PATH 上（hook 自愈守卫依赖它）。测试经 AIAUDIT_TEST_ON_PATH 注入确定结果。
 */
function isAiauditOnPath() {
  if (Object.prototype.hasOwnProperty.call(process.env, 'AIAUDIT_TEST_ON_PATH')) {
    return process.env.AIAUDIT_TEST_ON_PATH === '1';
  }
  const probe = process.platform === 'win32'
    ? spawnSync('where', ['aiaudit'], { stdio: 'ignore' })
    : spawnSync('sh', ['-c', 'command -v aiaudit'], { stdio: 'ignore' });
  return (probe.status ?? 1) === 0;
}

function decodeProcessOutput(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
  let best = decodeBuffer(buffer, 'utf-8');
  let bestScore = countReplacementChars(best);
  for (const encoding of ['gb18030', 'gbk']) {
    const candidate = decodeBuffer(buffer, encoding);
    const score = countReplacementChars(candidate);
    if (candidate && score < bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return bestScore === 0 ? best : '';
}

function decodeBuffer(buffer, encoding) {
  try {
    const decoded = new TextDecoder(encoding, { fatal: false }).decode(buffer);
    if (encoding === 'utf-8' || decoded) return decoded;
  } catch {
    // pkg runtimes can lack non-UTF ICU decoders; fall back below on Windows.
  }
  return decodeBufferWithWindowsCodePage(buffer, encoding);
}

function decodeBufferWithWindowsCodePage(buffer, encoding) {
  if (process.platform !== 'win32') return '';
  const codePage = encoding === 'gb18030' ? 54936 : encoding === 'gbk' ? 936 : 0;
  if (!codePage) return '';
  const result = spawnSync('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    `[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Text.Encoding]::GetEncoding(${codePage}).GetString([Convert]::FromBase64String($env:AIAUDIT_DECODE_BASE64))`,
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      AIAUDIT_DECODE_BASE64: buffer.toString('base64'),
    },
  });
  if ((result.status ?? 1) !== 0) return '';
  return String(result.stdout || '');
}

function countReplacementChars(text) {
  return (String(text).match(/\uFFFD/g) || []).length;
}

async function commandDoctor(options, invocationState = null) {
  const startedAt = Date.now();
  const runtime = createRuntime(options);
  const issues = [];
  let mergedConfig = null;
  const engineSnapshot = buildEngineSnapshot(runtime.engineRoot, { entryFile: __filename });
  const cliResolution = diagnoseCliResolution();
  for (const issue of engineSnapshot.issues || []) {
    issues.push(`${issue.id}: ${issue.message}`);
  }
  if (!fs.existsSync(path.join(runtime.repoRoot, '.git'))) {
    issues.push('当前目录不是 Git 仓库');
  }
  if (!fs.existsSync(runtime.engineRoot)) {
    issues.push(`引擎根目录不存在：${runtime.engineRoot}`);
  }
  if (runtime.configPath && !fs.existsSync(runtime.configPath)) {
    issues.push(`配置文件不存在：${runtime.configPath}`);
  }
  // ISSUE-006：doctor 只读——探测代替隐式 bootstrap，宿主未就绪以 issues 出声指路 init。
  const hostReadyWarnings = [];
  try {
    let hostReadyOk = true;
    if (!runtime.devRepo && !runtime.externalCliConfig) {
      const ready = checkHostReady(runtime.repoRoot, runtime.engineRoot);
      for (const f of ready.errors) issues.push(`${f.id}: ${f.message}`);
      hostReadyWarnings.push(...ready.warnings);
      hostReadyOk = ready.ready;
    }
    if (hostReadyOk) {
      mergedConfig = loadMergedAuditConfig(runtime.repoRoot, runtime.configPath, {}, {
        ...runtime.resolveOpts,
        hostRoot: runtime.hostRoot,
        isEngineDevRepo: runtime.devRepo,
        explicitCliConfig: Boolean(options.configFile && String(options.configFile).trim()),
      });
    }
  } catch (error) {
    issues.push(error.message);
  } finally {
    recordInvocationTokenOutputMinChars(invocationState, mergedConfig);
  }
  let gates = null;
  try {
    gates = gateStatus(runtime.repoRoot);
  } catch (error) {
    issues.push(error.message);
  } finally {
    recordInvocationTokenOutputMinChars(invocationState, mergedConfig);
  }
  const { editorPrompts, hints: promptHints } = await inspectEditorPrompts(runtime, mergedConfig);
  return {
    command: 'doctor',
    ok: issues.length === 0,
    version: packageJson.version,
    durationMs: Date.now() - startedAt,
    issues,
    editorPrompts,
    hints: [...hostReadyWarnings, ...doctorProjectPromptHints(runtime), ...promptHints, ...doctorConfigScaffoldHints(runtime), ...cliResolution.hints],
    systemIntegrity: buildSystemIntegrityDoctorAdvisory(runtime, mergedConfig, issues, gates, engineSnapshot, cliResolution),
    engineSnapshot,
    engineIdentity: buildDoctorEngineIdentity(engineSnapshot),
    acceptanceCommands: buildDoctorAcceptanceCommands(mergedConfig),
    cliResolution,
    skillsDoctor: diagnoseEditorSkills(runtime.repoRoot, runtime.engineRoot, mergedConfig?.editorSkillDirs),
    paths: {
      repoRoot: runtime.repoRoot,
      hostRoot: runtime.hostRoot,
      engineRoot: runtime.engineRoot,
      configPath: runtime.configPath,
    },
    gates,
  };
}

function buildSystemIntegrityDoctorAdvisory(runtime, config, issues, gates, engineSnapshot = null, cliResolution = null) {
  const checks = [
    ...buildEngineSnapshotChecks(engineSnapshot),
    { id: 'cli-no-npm-shim-shadow', ok: cliResolution?.npmShimShadow !== true, level: 'L1' },
    { id: 'git-repo', ok: fs.existsSync(path.join(runtime.repoRoot, '.git')), level: 'L1' },
    { id: 'config-load', ok: Boolean(config), level: 'L1' },
    { id: 'require-managed-markdown', ok: config?.documentGate?.requireManagedMarkdown === true, level: 'L1' },
    { id: 'document-hierarchy', ok: config?.documentHierarchy?.enabled === true, level: 'L1' },
    { id: 'pre-commit-hook-visible', ok: gates?.preCommit === true, level: 'L2' },
    { id: 'commit-msg-hook-visible', ok: gates?.commitMsg === true, level: 'L2' },
    { id: 'project-prompt-present', ok: fs.existsSync(path.join(runtime.repoRoot, PROJECT_PROMPT_FILE)), level: 'L2' },
  ];
  const l1Ok = checks.filter((item) => item.level === 'L1').every((item) => item.ok);
  const l2Ok = l1Ok && checks.filter((item) => item.level === 'L2').every((item) => item.ok);
  return {
    advisory: true,
    machineSubsetOnly: true,
    notAuditDecision: true,
    level: l2Ok ? 'L2-machine-subset' : l1Ok ? 'L1-machine-subset' : 'incomplete',
    issues: issues.length,
    checks,
    manualChecks: [
      '分支保护、托管 CI required checks、CODEOWNERS/人工评审须另行人工核验。',
      'doctor 不因健康声明降级改变退出码；CI 硬门槛仍以 npm run ci / 宿主声明为准。',
    ],
  };
}

function diagnoseCliResolution() {
  if (process.platform !== 'win32') {
    return {
      platform: process.platform,
      command: 'aiaudit',
      npmShimShadow: false,
      matches: [],
      issues: [],
      hints: [],
    };
  }
  const pathEntries = String(process.env.Path || process.env.PATH || '')
    .split(path.delimiter)
    .map((item) => item.trim())
    .filter(Boolean);
  const matches = [];
  for (const dir of pathEntries) {
    for (const name of ['aiaudit.exe', 'aiaudit.ps1', 'aiaudit.cmd', 'aiaudit']) {
      const candidate = path.join(dir, name);
      if (!fs.existsSync(candidate)) continue;
      matches.push({
        path: candidate,
        kind: classifyCliMatch(candidate),
      });
    }
  }
  const firstExe = matches.findIndex((item) => item.kind === 'exe');
  const firstShim = matches.findIndex((item) => item.kind === 'npm-shim');
  const npmShimShadow = firstShim >= 0 && (firstExe < 0 || firstShim < firstExe);
  return {
    platform: process.platform,
    command: 'aiaudit',
    executable: process.execPath,
    invocation: process.argv[1] || '',
    npmShimShadow,
    matches,
    issues: npmShimShadow
      ? [{
          id: 'cli-npm-shim-shadow',
          message: `PATH 中的 npm shim 先于 aiaudit.exe 解析：${matches[firstShim].path}`,
        }]
      : [],
    hints: npmShimShadow
      ? ['删除或后移 PATH 中的 npm shim（aiaudit.ps1 / aiaudit.cmd / extensionless aiaudit），确保裸 aiaudit 解析到已安装的 aiaudit.exe。']
      : [],
  };
}

function classifyCliMatch(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/').toLowerCase();
  if (normalized.endsWith('/aiaudit.exe')) return 'exe';
  if (
    normalized.includes('/appdata/roaming/npm/') &&
    (normalized.endsWith('/aiaudit.ps1') || normalized.endsWith('/aiaudit.cmd') || normalized.endsWith('/aiaudit'))
  ) {
    return 'npm-shim';
  }
  return 'other';
}

function attachReportAdvisory(context, report) {
  if (!report || typeof report !== 'object') return;
  const config = context?.config || {};
  report.advisory = {
    advisory: true,
    notAuditDecision: true,
    budget: {
      maxItems: 8,
      emittedItems: 4,
    },
    effectiveMode: {
      requireManagedMarkdown: config.documentGate?.requireManagedMarkdown === true,
      documentHierarchy: config.documentHierarchy?.enabled === true,
      configHealth: report.runtime?.configHealth || null,
    },
    requiredReads: [
      'packages/aiaudit/README.md',
      'packages/aiaudit/AIAuditPrompt.md',
      'packages/aiaudit/docs/audit/architecture/0002-template-contract.md',
      'packages/aiaudit/docs/audit/plan/0001-unified-constraints-plan-v1.md',
    ],
    note: '低 token advisory 只读输出，不进入 audit/Gate/Rules/Trust 判定，也不复制 AiContextBundle 语义。',
  };
}

/**
 * 配置脚手架版本漂移诊断（仅宿主模式）。存量宿主 config 的脚手架版本落后引擎当前版本时，提示其用
 * `aiaudit init --upgrade` 对照新脚手架——因为 init 不覆盖既有 config，且宿主显式声明的键不会自动继承
 * 新基线。hints 不影响 ok / 退出码：doctor 是预警面（与 doctorProjectPromptHints 同约定）。
 */
function doctorConfigScaffoldHints(runtime) {
  if (runtime.devRepo || runtime.externalCliConfig) return [];
  const configPath = runtime.configPath;
  if (!configPath || !fs.existsSync(configPath)) return [];
  const current = readHostConfigScaffoldVersion(configPath);
  if (current >= HOST_CONFIG_SCAFFOLD_VERSION) return [];
  const hostRel = (path.relative(runtime.repoRoot, runtime.hostRoot || path.join(runtime.repoRoot, HOST_DIR_REL)) || HOST_DIR_REL).replace(/\\/g, '/');
  return [
    `${hostRel}/${HOST_CONFIG_FILE} 脚手架版本 v${current}（引擎当前 v${HOST_CONFIG_SCAFFOLD_VERSION}）落后：`
    + '新引擎可能新增可配置项或调整默认值，而 init 不覆盖既有 config、宿主显式声明的键也不会自动继承新基线。'
    + `运行 \`aiaudit init --upgrade\` 生成最新脚手架到 ${hostRel}/${HOST_CONFIG_FILE}.new 对照合并（不会覆盖你的配置）。`,
  ];
}

/**
 * 项目提示词诊断（仅宿主模式；dev 仓 / 显式外部 --config 不适用 host defaults 硬门禁故不提示）。
 * hints 不影响 ok / 退出码：doctor 是预警面，audit 的 required-paths 才是报错面。
 */
function doctorProjectPromptHints(runtime) {
  if (runtime.devRepo || runtime.externalCliConfig) return [];
  const promptPath = path.join(runtime.repoRoot, PROJECT_PROMPT_FILE);
  if (!fs.existsSync(promptPath)) {
    return [`项目根 ${PROJECT_PROMPT_FILE} 缺失，audit 将以 required-paths 失败；运行 aiaudit init 播种（ProjectPromptV1 受管）。`];
  }
  if (!isAiepManagedDoc(promptPath)) {
    return [`项目根 ${PROJECT_PROMPT_FILE} 未纳入 AIEP 管制（front matter 缺 protocol/template 绑定）；建议绑定模板（如 ProjectPromptV1）。`];
  }
  return [];
}

function commandConfigExplain(options, invocationState = null) {
  if (options.subcommand !== 'explain') {
    // 防御纵深：parseArgs 已在解析期拒绝非法 config 子命令（exit 2）；万一被绕过，按用户错误失败，不抛 exit 3 裸堆栈。
    throw userError(`未知的 config 子命令：${options.subcommand}；可用子命令：explain`);
  }
  const runtime = createRuntime(options);
  // ISSUE-006：config explain 只读——宿主未就绪时给可读错误（exit 2），不隐式 bootstrap。
  if (!runtime.devRepo && !runtime.externalCliConfig) {
    const ready = checkHostReady(runtime.repoRoot, runtime.engineRoot);
    for (const w of ready.warnings) console.warn(w);
    if (!ready.ready) {
      throw userError([
        '宿主未就绪，无法解析配置：',
        ...ready.errors.map((f) => `- ${f.id}: ${f.message}`),
        '运行 `aiaudit init` 完成初始化后重试。',
      ].join('\n'));
    }
  }
  const config = loadMergedAuditConfig(runtime.repoRoot, runtime.configPath, {}, {
    ...runtime.resolveOpts,
    hostRoot: runtime.hostRoot,
    isEngineDevRepo: runtime.devRepo,
    explicitCliConfig: Boolean(options.configFile && String(options.configFile).trim()),
  });
  recordInvocationTokenOutputMinChars(invocationState, config);
  const layers = ['audit-defaults'];
  if (runtime.devRepo) {
    layers.push('engine-dev');
  } else if (runtime.externalCliConfig) {
    layers.push('explicit-config');
  } else {
    layers.push('host-defaults', 'host');
  }
  return {
    command: 'config explain',
    layers,
    criticalPolicies: config._criticalPolicySources || {},
    paths: {
      repoRoot: runtime.repoRoot,
      hostRoot: runtime.hostRoot,
      engineRoot: runtime.engineRoot,
      configPath: runtime.configPath,
    },
    summary: {
      documentTemplates: Object.keys(config.documentTemplates || {}).length,
      templateDirs: Array.isArray(config.templateDirs) ? config.templateDirs.length : 0,
      immutableRuleLevels: Array.isArray(config.immutableRuleLevels) ? config.immutableRuleLevels.length : 0,
      maxChangedFilesWithoutPlan: config.maxChangedFilesWithoutPlan ?? null,
      requireManagedMarkdown: Boolean(config.documentGate && config.documentGate.requireManagedMarkdown),
      includePatterns: Array.isArray(config.documentGate && config.documentGate.includePatterns)
        ? config.documentGate.includePatterns.length
        : 0,
      managedPackages: Array.isArray(config.managedPackages) ? config.managedPackages.length : 0,
      allowedRootDirs: Array.isArray(config.allowedRootDirs) ? config.allowedRootDirs.length : 0,
      commitMessagePattern: Boolean(config.commitMessagePattern),
    },
  };
}

function commandConfigAllowRoot(options, invocationState = null) {
  const runtime = createRuntime(options);
  if (runtime.devRepo || runtime.externalCliConfig) {
    throw userError('config allow-root 只允许编辑宿主 .openfsn/aiaudit/AiAudit.config.js，不支持引擎开发仓或 --config。');
  }
  const ready = checkHostReady(runtime.repoRoot, runtime.engineRoot);
  for (const warning of ready.warnings) console.warn(warning);
  if (!ready.ready) {
    throw userError([
      '宿主未就绪，无法安全编辑根目录白名单：',
      ...ready.errors.map((item) => `- ${item.id}: ${item.message}`),
      '运行 `aiaudit init` 完成初始化后重试。',
    ].join('\n'));
  }
  const added = normalizeAllowedRootDir(options.add);
  if (!added.ok) throw userError(added.message);
  const config = loadMergedAuditConfig(runtime.repoRoot, runtime.configPath, {}, {
    ...runtime.resolveOpts,
    hostRoot: runtime.hostRoot,
    isEngineDevRepo: runtime.devRepo,
    explicitCliConfig: false,
  });
  recordInvocationTokenOutputMinChars(invocationState, config);
  if (!Array.isArray(config.allowedRootDirs)) {
    throw userError('当前有效配置缺少 allowedRootDirs 数组，拒绝生成不确定的覆盖配置。');
  }
  const allowedRootDirs = [];
  for (const entry of [...config.allowedRootDirs, added.value]) {
    const normalized = normalizeAllowedRootDir(entry);
    if (!normalized.ok) {
      throw userError(`当前有效 allowedRootDirs 含不安全条目「${entry}」：${normalized.message}`);
    }
    if (!allowedRootDirs.includes(normalized.value)) allowedRootDirs.push(normalized.value);
  }
  const source = fs.readFileSync(runtime.configPath, 'utf8');
  const rewritten = rewriteAllowedRootDirsConfigSource(source, allowedRootDirs);
  if (!rewritten.ok) throw userError(rewritten.message);
  const changed = rewritten.source !== source;
  const payload = {
    command: 'config allow-root',
    ok: true,
    applied: Boolean(options.apply),
    changed,
    configPath: runtime.configPath,
    added: added.value,
    allowedRootDirs,
    diff: changed ? `AiAudit.config.js: allowedRootDirs => [${allowedRootDirs.join(', ')}]` : 'AiAudit.config.js: allowedRootDirs 无变化',
  };
  if (options.apply && changed) {
    try {
      writeFileAtomically(runtime.configPath, rewritten.source);
    } catch (error) {
      throw userError(`无法原子写入 AiAudit.config.js：${error.message}`);
    }
  }
  return payload;
}

async function commandExplainRule(options, invocationState = null) {
  if (!configurableRules.some((item) => item.name === options.explainRule)) {
    throw userError(`未知的 rule-id：${options.explainRule}；请使用现有 audit finding 的 id。`);
  }
  const result = await runAudit({
    ...options,
    command: 'audit',
    commandExplicit: true,
    onlyPaths: [options.explainPath],
    quiet: true,
  }, { print: false, commandLabel: 'explain', invocationState });
  if (!result.report || !result.context) throw userError('无法取得 explain 所需的同次审计结果。');
  const findings = [
    ...result.report.failures,
    ...result.report.warnings,
    ...result.report.infos,
    ...result.report.passes,
  ].filter((item) => item.id === options.explainRule);
  const finding = findings.find((item) => item.files.includes(options.explainPath)) || findings[0] || null;
  const detail = finding?.details?.explain || {};
  return {
    command: 'explain', ok: true, ruleId: options.explainRule, path: options.explainPath,
    matched: Boolean(finding),
    reason: finding ? '同次审计的现有规则 finding 已命中。' : '同次审计未产生该 rule-id 对此路径的 finding。',
    effectiveConfig: detail.effectiveConfig || {},
    configSources: result.context.config._criticalPolicySources || {},
    trace: { path: options.explainPath, ...(detail.trace || { matchedFindingIds: findings.map((item) => item.id) }) },
    suggestion: finding?.suggestion || '',
    finding: finding ? { level: finding.level, message: finding.message, source: finding.source, tags: finding.tags } : null,
  };
}

async function commandGate(options, telemetry, invocationState = null) {
  const runtime = createRuntime(options);
  if (options.subcommand === 'install') {
    installGateHooks(runtime.repoRoot);
    const gates = gateStatus(runtime.repoRoot);
    return {
      command: 'gate install',
      ok: true,
      ...gates,
      hints: pkgGateHints(gates),
    };
  }
  if (options.subcommand === 'status') {
    return {
      command: 'gate status',
      ...gateStatus(runtime.repoRoot),
    };
  }
  if (options.subcommand === 'pre-commit') {
    return runPreCommitGate(options, runtime, telemetry, invocationState);
  }
  if (options.subcommand === 'commit-msg') {
    return runCommitMsgGate(options, runtime);
  }
  // 防御纵深：parseArgs 已在解析期拒绝非法 gate 子命令（exit 2）；万一被绕过，按用户错误失败，不抛 exit 3 裸堆栈。
  throw userError(`未知的 gate 子命令：${options.subcommand}；可用子命令：install、status、pre-commit、commit-msg`);
}

async function runPreCommitGate(options, runtime, telemetry, invocationState = null) {
  const stagedScope = captureStagedScope(runtime.repoRoot);
  const staged = stagedScope.files;
  if (staged.length === 0) {
    console.log('gate pre-commit: 暂存区无变更，跳过审计。');
    return { command: 'gate pre-commit', ok: true, exitCode: 0, silent: true };
  }
  const devHook = path.join(runtime.repoRoot, 'packages', 'aiaudit', 'GitHooks', 'PreCommit.js');
  if (runtime.devRepo && fs.existsSync(devHook) && !process.pkg) {
    const hookArgs = [devHook];
    if (runtime.configPath) hookArgs.push('--config', runtime.configPath);
    const r = spawnSync(process.execPath, hookArgs, { cwd: runtime.repoRoot, stdio: 'inherit' });
    try {
      assertStagedScopeUnchanged(runtime.repoRoot, stagedScope);
    } catch (error) {
      console.error(`gate pre-commit: ${error.message || error}`);
      return {
        command: 'gate pre-commit',
        ok: false,
        exitCode: 1,
        category: 'findings',
        silent: true,
      };
    }
    if (r.error) {
      console.error(`gate pre-commit: ${r.error.message || r.error}`);
      return {
        command: 'gate pre-commit',
        ok: false,
        exitCode: 1,
        category: 'internal_error',
        silent: true,
      };
    }
    const exitCode = r.status ?? 1;
    return {
      command: 'gate pre-commit',
      ok: exitCode === 0,
      exitCode,
      category: exitCode === 1 ? 'findings' : (exitCode === 2 ? 'governance_blocked' : 'internal_error'),
      silent: true,
    };
  }
  try {
    assertStagedScopeUnchanged(runtime.repoRoot, stagedScope);
  } catch (error) {
    console.error(`gate pre-commit: ${error.message || error}`);
    return {
      command: 'gate pre-commit',
      ok: false,
      exitCode: 1,
      category: 'findings',
      silent: true,
    };
  }
  let result;
  let auditError;
  try {
    result = await runAudit(
      { ...options, command: 'audit', onlyPaths: staged },
      { print: true, commandLabel: 'gate pre-commit', allowPureGovernanceCommit: true, telemetry, invocationState },
    );
  } catch (error) {
    auditError = error;
  }
  try {
    assertStagedScopeUnchanged(runtime.repoRoot, stagedScope);
  } catch (error) {
    console.error(`gate pre-commit: ${error.message || error}`);
    return {
      command: 'gate pre-commit',
      ok: false,
      exitCode: 1,
      category: 'findings',
      silent: true,
    };
  }
  if (auditError) throw auditError;
  return {
    command: 'gate pre-commit',
    ok: result.exitCode === 0,
    exitCode: result.exitCode,
    category: auditExecution(result).category,
    silent: true,
  };
}

function runCommitMsgGate(options, runtime) {
  const { validateCommitMessageFile } = require('./GitHooks/CommitMsgCommand.js');
  const exitCode = validateCommitMessageFile(options.commitMessageFile, { repoRoot: runtime.repoRoot });
  return {
    command: 'gate commit-msg',
    ok: exitCode === 0,
    exitCode,
    category: exitCode === 1 ? 'findings' : 'environment_error',
    silent: true,
  };
}

const HOOKS_PATH_TAKEOVER_WARNING = (hooksPath, hooksDir) =>
  `Git core.hooksPath 已被设为「${hooksPath}」（非默认公共钩子目录）——AIAudit 写入 ${hooksDir} 的门禁钩子不会执行。`
  + ' 若用 husky 等钩子管理器接管，请把 `aiaudit gate pre-commit` / `aiaudit gate commit-msg "$1"` 接入其钩子目录；'
  + ' 或运行 `git config --unset core.hooksPath` 还原（取舍由宿主决定，AIAudit 不代为修改）。';

// 装钩子但治理基线缺失 → 该仓后续每次提交都恒定 host-not-ready 死锁。只告警不放松：
// 仍装钩子（用户可随后 init），并给出 init / 移除钩子两条合法出口（见 runlog 阻塞 1）。
const GATE_INSTALL_NO_BASELINE_WARNING = (hostRel, hooksDir) =>
  `已装 gate 钩子，但治理基线缺失（${hostRel}/${HOST_CONFIG_FILE} 不存在）——该仓后续每次 git commit 都将恒定 host-not-ready 被挡死。`
  + ' 请二选一：① 本仓应受管 → 运行 `aiaudit init` 生成治理基线；'
  + ` ② 本仓不应受管 → 删除 ${hooksDir} 中的 pre-commit 与 commit-msg 钩子以撤销门禁。`;

function installGateHooks(repoRoot) {
  if (!fs.existsSync(path.join(repoRoot, '.git'))) {
    throw userError('gate install 需要在 Git 仓库根目录（或其子目录）内运行');
  }
  const takeover = resolveGitHookPaths(repoRoot);
  if (takeover.takenOver) {
    console.warn(`warning: ${HOOKS_PATH_TAKEOVER_WARNING(takeover.hooksPath, takeover.hooksDir)}`);
  }
  // 基线一致性守卫（E4）：缺治理基线时告警死锁风险并给合法出口；不阻止安装、不放松门禁。
  const hostRoot = getHostRoot(repoRoot);
  if (!fs.existsSync(resolveConfigPath(repoRoot, hostRoot))) {
    const hostRel = path.relative(repoRoot, hostRoot) || hostRoot;
    console.warn(`warning: ${GATE_INSTALL_NO_BASELINE_WARNING(hostRel, takeover.hooksDir)}`);
  }
  const { hooksDir } = takeover;
  fs.mkdirSync(hooksDir, { recursive: true });
  const self = getSelfInvocation();
  writeExecutableHook(path.join(hooksDir, 'pre-commit'), buildGateHook(self, 'gate pre-commit'));
  writeExecutableHook(path.join(hooksDir, 'commit-msg'), buildGateHook(self, 'gate commit-msg "$1"'));
}

/**
 * 生成 .git/hooks 脚本。pkg 模式（self==='aiaudit'，经 PATH 解析）在调用前加 `command -v` 守卫：
 * 用户未把 `aiaudit` 安装到 PATH 时给可读中文引导并非零退出，替代裸 `command not found`。
 * dev 模式（绝对 node 路径，必然可解析）不加守卫，避免回归既有开发流。
 * 守卫文案不含 `gate pre-commit`/`gate commit-msg`，故不影响 gateStatus 的 hookContains 判定。
 */
function buildGateHook(self, gateCommand) {
  const guard = self === 'aiaudit'
    ? "command -v aiaudit >/dev/null 2>&1 || {\n"
      + "  echo \"AIAudit: 未找到可执行文件 'aiaudit'。请直接运行拿到的 OpenFSN-AIAudit.exe 进入 aiaudit> 后输入 install --global；安装到 PATH 后再重试本次提交。\" >&2\n"
      + "  exit 1\n"
      + "}\n"
    : '';
  return `#!/bin/sh\n${guard}${self} ${gateCommand}\n`;
}

function writeExecutableHook(filePath, content) {
  fs.writeFileSync(filePath, content, 'utf8');
  try {
    fs.chmodSync(filePath, 0o755);
  } catch {
    // chmod is best-effort on Windows.
  }
}

function gateStatus(repoRoot) {
  const takeover = resolveGitHookPaths(repoRoot);
  const { hooksDir } = takeover;
  const preCommit = path.join(hooksDir, 'pre-commit');
  const commitMsg = path.join(hooksDir, 'commit-msg');
  const preCommitOk = hookContains(preCommit, 'gate pre-commit');
  const commitMsgOk = hookContains(commitMsg, 'gate commit-msg');
  // core.hooksPath 被接管时 .git/hooks 下的脚本不会被 Git 调用 → 即便文件就位也非「生效安装」，
  // installed 须反映「不会执行」（修正 doctor/gate status 假阳性）。
  const filesPresent = preCommitOk && commitMsgOk;
  // repoRoot/hostRoot 让 cwd 漂移可见；baselinePresent 诊断「钩子在/基线缺」死锁态（E4/E5）。
  // 基线路径按 resolveConfigPath 判定（dev 引擎仓在 packages/aiaudit，普通宿主在 .openfsn/aiaudit）。
  const hostRoot = getHostRoot(repoRoot);
  const baselinePresent = fs.existsSync(resolveConfigPath(repoRoot, hostRoot));
  return {
    installed: filesPresent && !takeover.takenOver,
    preCommit: preCommitOk,
    commitMsg: commitMsgOk,
    hooksDir,
    hooksPathTakenOver: takeover.takenOver,
    hooksPath: takeover.hooksPath,
    repoRoot,
    hostRoot,
    baselinePresent,
  };
}

function hookContains(filePath, needle) {
  if (!fs.existsSync(filePath)) return false;
  return fs.readFileSync(filePath, 'utf8').includes(needle);
}

function getSelfInvocation() {
  // pkg 模式：依赖 PATH 解析 'aiaudit'（用户须先 `aiaudit install --global`），
  // 避免把 dev 机/临时目录的绝对路径写进 .git/hooks（AIEP §14 外部可用性）。
  if (process.pkg) {
    return 'aiaudit';
  }
  return `${shellQuote(process.execPath)} ${shellQuote(__filename)}`;
}

function shellQuote(value) {
  const normalized = String(value).replace(/\\/g, '/');
  return `'${normalized.replace(/'/g, "'\\''")}'`;
}

// config explain 人读输出的中文标签（--json 仍输出原始机器键，不受影响）。
const CONFIG_EXPLAIN_LAYER_LABELS = {
  'audit-defaults': '内置默认',
  'engine-dev': '引擎开发仓',
  'explicit-config': '显式 --config',
  'host-defaults': '宿主默认',
  host: '你的项目配置',
};
const CONFIG_EXPLAIN_SUMMARY_LABELS = {
  documentTemplates: '已加载文档模板',
  templateDirs: '模板目录数',
  immutableRuleLevels: '锁定规则层级数',
  maxChangedFilesWithoutPlan: '免计划最大改动文件数',
  requireManagedMarkdown: '要求受管 Markdown',
  includePatterns: '纳管文件匹配规则数',
  managedPackages: '受管外部包数',
  allowedRootDirs: '允许的根目录数',
  commitMessagePattern: '启用提交信息规范',
};

function printCommandPayload(payload, options) {
  if (options.forAgent && isDocAgentCompactCommand(payload.command)) {
    console.log(JSON.stringify(buildDocAgentCompactPayload(payload)));
    return;
  }
  if (isDiagnosticsCommand(payload.command)) {
    const text = options.json ? serializeDiagnosticsJsonPayload(payload) : formatDiagnosticsTextPayload(payload);
    console.log(text.trimEnd());
    return;
  }
  if (options.json) {
    if (payload.command === 'acceptance run' && !options.full) {
      console.log(JSON.stringify(buildAcceptanceRunCompactPayload(payload), null, 2));
      return;
    }
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  if (payload.command === 'doc list') {
    printDocListTextPayload(payload, options);
    return;
  }
  if (payload.command === 'doc show') {
    printDocShowTextPayload(payload);
    return;
  }
  if (payload.command === 'doc search') {
    printDocSearchTextPayload(payload);
    return;
  }
  if (payload.command === 'doc diagnose') {
    printDocDiagnoseTextPayload(payload);
    return;
  }
  if (((payload.command === 'doc create' || payload.command === 'doc update') && payload.phase === 'preview')
      || payload.command === 'doc repair-index' || payload.command === 'doc adopt-history' || payload.command === 'doc adopt-sessions') {
    printDocPreviewTextPayload(payload);
    if (payload.ok !== false && ['doc repair-index', 'doc adopt-history'].includes(payload.command)) {
      if (payload.message) console.log(`说明：${payload.message}`);
      if (payload.beforeHash) console.log(`beforeHash: ${payload.beforeHash}`);
      if (payload.afterHash) console.log(`afterHash: ${payload.afterHash}`);
      for (const repair of payload.repairs || []) {
        console.log(`修复：第 ${repair.line} 行，分片 ${repair.path}，rawSHA256 ${repair.beforeRawSHA256} → ${repair.afterRawSHA256}`);
      }
      if (payload.source) console.log(`来源：${payload.source.commit}:${payload.source.path}，blob ${payload.source.blobOid}，记录 ${payload.source.recordCount} 条`);
      for (const target of payload.targets || []) {
        console.log(`分卷：${target.file}，记录 ${target.recordCount} 条，字节 ${target.byteLength}，rawSHA256 ${target.rawSha256}`);
      }
      if (payload.proofFile) console.log(`proofFile: ${payload.proofFile}`);
    }
    if (payload.opId) console.log(`opId: ${payload.opId}`);
    if (payload.docOpPath) console.log(`docOpPath: ${payload.docOpPath}`);
    return;
  }
  if (payload.command === 'doc create' && payload.mode === 'fast-explicit') {
    printDocCreateFastTextPayload(payload);
    return;
  }
  if (payload.command === 'doc closeout') {
    printDocCloseoutTextPayload(payload);
    return;
  }
  if (payload.command === 'doc stage-closeout') {
    printDocStageCloseoutTextPayload(payload);
    return;
  }
  if (payload.command === 'doc refresh-proofs') {
    printDocRefreshProofsTextPayload(payload);
    return;
  }
  if (payload.command === 'verify fast') {
    printFastVerifyTextPayload(payload);
    return;
  }
  if (payload.command === 'acceptance run') {
    printAcceptanceRunTextPayload(payload);
    return;
  }
  const presenterOptions = {
    quiet: Boolean(options.quietExplicit),
    version: packageJson.version,
    ...(options.forAgent ? { useColor: false } : {}),
  };
  if (payload.command === 'init') {
    console.log(formatInitText(payload, presenterOptions));
    return;
  }
  if (payload.command === 'install --global') {
    console.log(formatInstallGlobalText(payload, presenterOptions));
    return;
  }
  if (payload.command === 'doctor') {
    console.log(formatDoctorText(payload, presenterOptions));
    return;
  }
  const isConfigExplain = payload.command === 'config explain';
  if (payload.command) console.log(`${payload.command}: ${payload.ok === false ? '失败' : '成功'}`);
  if (payload.issues && payload.issues.length > 0) {
    for (const issue of payload.issues) console.log(`- ${issue}`);
  }
  if (Array.isArray(payload.actions) && payload.actions.length > 0) {
    console.log('执行动作：');
    for (const action of payload.actions) console.log(`  - ${action}`);
  }
  if (Array.isArray(payload.warnings) && payload.warnings.length > 0) {
    for (const w of payload.warnings) console.warn(`warning: ${w}`);
  }
  if (payload.hints && payload.hints.length > 0) {
    for (const hint of payload.hints) console.log(`hint: ${hint}`);
  }
  if (Array.isArray(payload.nextSteps) && payload.nextSteps.length > 0) {
    console.log('下一步：');
    payload.nextSteps.forEach((step, i) => console.log(`  ${i + 1}. ${step}`));
  }
  if (Array.isArray(payload.layers) && payload.layers.length > 0) {
    if (isConfigExplain) {
      const labelled = payload.layers.map((l) => CONFIG_EXPLAIN_LAYER_LABELS[l] || l);
      console.log(`配置来源（从低到高）：${labelled.join(' → ')}`);
    } else {
      console.log(`layers: ${payload.layers.join(' → ')}`);
    }
  }
  if (payload.summary) {
    for (const [key, value] of Object.entries(payload.summary)) {
      const label = isConfigExplain ? (CONFIG_EXPLAIN_SUMMARY_LABELS[key] || key) : key;
      const shown = value === null ? '（未设置）' : (isConfigExplain && typeof value === 'boolean' ? (value ? '是' : '否') : value);
      console.log(`${label}: ${shown}`);
    }
  }
  if (isConfigExplain && payload.criticalPolicies && Object.keys(payload.criticalPolicies).length > 0) {
    console.log('关键策略来源：');
    for (const [key, info] of Object.entries(payload.criticalPolicies)) {
      let v = typeof info.value === 'boolean' ? (info.value ? 'ON' : 'OFF') : info.value;
      // ISSUE-005：filenameCharset 未显式声明 → 回落引擎默认 cjk；unicode 档为风险自担，显式标注高风险（形态 A，不进 audit 主流程）。
      if (key === 'documentNaming.filenameCharset') {
        if (info.value === undefined || info.value === null) v = 'cjk（引擎默认）';
        if (info.value === 'unicode') {
          console.log(`  ${key}: ${v}（来源：${info.source}）⚠ 高风险档位：放开任意 Unicode 字母，规范化/同形字/RTL/大小写冲突风险由宿主自担`);
          continue;
        }
      }
      console.log(`  ${key}: ${v}（来源：${info.source}）`);
    }
  }
  if (payload.paths) {
    for (const [key, value] of Object.entries(payload.paths)) {
      console.log(`${key}: ${value}`);
    }
  }
}

function printAcceptanceRunTextPayload(payload) {
  console.log(`acceptance run: ${payload.status || 'failed'}`);
  console.log(`commandId: ${payload.commandId || '(missing)'}`);
  if (payload.proofRef) console.log(`proofRef: ${payload.proofRef}`);
  if (payload.diagnostics) {
    if (payload.diagnostics.stdoutFailure) console.log(`失败明细：\n${payload.diagnostics.stdoutFailure}`);
    if (payload.diagnostics.stderrTail) console.log(`错误输出末段：\n${payload.diagnostics.stderrTail}`);
    if (payload.diagnostics.truncated) console.log('失败明细已按输出上限截断。');
  }
  if (payload.error) console.error(`error: ${payload.error.code || 'E_ACCEPTANCE_RUNNER'} ${payload.error.message || ''}`.trim());
}

function buildAcceptanceRunCompactPayload(payload) {
  const stdout = payload.stdout && typeof payload.stdout === 'object' ? payload.stdout : {};
  const stderr = payload.stderr && typeof payload.stderr === 'object' ? payload.stderr : {};
  const error = payload.error && typeof payload.error === 'object'
    ? {
      code: String(payload.error.code || ''),
      message: String(payload.error.message || ''),
      signal: payload.error.signal || null,
    }
    : null;
  return {
    command: 'acceptance run',
    ok: payload.ok === true,
    status: String(payload.status || ''),
    commandId: String(payload.commandId || ''),
    scope: payload.scope || '',
    exitCode: Number.isInteger(payload.exitCode) ? payload.exitCode : null,
    signal: payload.signal || null,
    persistStatus: String(payload.persistStatus || ''),
    proofRef: String(payload.proofRef || ''),
    directorySync: payload.directorySync || null,
    durationMs: Number.isFinite(payload.durationMs) ? payload.durationMs : 0,
    output: {
      stdoutBytes: Number.isFinite(stdout.bytes) ? stdout.bytes : 0,
      stderrBytes: Number.isFinite(stderr.bytes) ? stderr.bytes : 0,
      stdoutHash: stdout.hash || '',
      stderrHash: stderr.hash || '',
    },
    error,
  };
}

function isDiagnosticsCommand(command) {
  return typeof command === 'string' && command.startsWith('diagnostics ');
}

function isDocAgentCompactCommand(command) {
  return ['doc task-init', 'doc list', 'doc create', 'doc update'].includes(command);
}

function buildDocAgentCompactPayload(payload) {
  if (payload.command === 'doc task-init') {
    const stepCount = Array.isArray(payload.commandPlan) ? payload.commandPlan.length : 0;
    const steps = (payload.commandPlan || []).slice(0, 4).map(buildDocAgentTaskStep);
    const fieldTruncated = steps.some((step) => Array.isArray(step.fieldTruncated) && step.fieldTruncated.length > 0);
    const truncated = stepCount > steps.length || fieldTruncated;
    return {
      command: payload.command,
      ok: payload.ok !== false,
      risk: payload.risk || '',
      changedFileCount: Array.isArray(payload.changedFiles) ? payload.changedFiles.length : 0,
      requiredDocs: Array.isArray(payload.requiredDocs) ? payload.requiredDocs.slice(0, 8) : [],
      stepCount,
      total: stepCount,
      truncated,
      fieldTruncated,
      hasMore: truncated,
      fullPlanCommand: truncated ? 'aiaudit doc task-init --json' : '',
      steps,
    };
  }
  if (payload.command === 'doc list') return buildDocAgentListPayload(payload);
  return buildDocAgentSessionPayload(payload);
}

function buildDocAgentTaskStep(step) {
  const fieldTruncated = [];
  const compact = {};
  for (const [target, source, maxLength] of [
    ['id', step.commandId, 48],
    ['command', step.command, 160],
    ['scope', step.scope, 80],
  ]) {
    const value = String(source || '');
    if (Array.from(value).length > maxLength) {
      compact[target] = '';
      fieldTruncated.push(target);
    } else {
      compact[target] = value;
    }
  }
  if (fieldTruncated.length > 0) compact.fieldTruncated = fieldTruncated;
  return compact;
}

function buildDocAgentListPayload(payload) {
  const offset = Number.isSafeInteger(payload.offset) ? payload.offset : 0;
  const totalCount = Number.isSafeInteger(payload.totalCount) ? payload.totalCount : Number(payload.count || 0);
  const docs = (payload.docs || []).slice(0, 50).map((doc) => ({
    file: String(doc.file || ''),
    id: String(doc.id || ''),
    template: clipAgentText(doc.template, 48),
    status: clipAgentText(doc.status, 24),
  }));
  const compact = {
    command: payload.command,
    ok: payload.ok !== false,
    totalCount,
    offset,
    limit: Number.isSafeInteger(payload.limit) ? payload.limit : 50,
    count: docs.length,
    hasMore: offset + docs.length < totalCount,
    nextOffset: offset + docs.length < totalCount ? offset + docs.length : null,
    docs,
  };
  while (compact.docs.length > 0 && Buffer.byteLength(JSON.stringify(compact), 'utf8') > 8190) compact.docs.pop();
  compact.count = compact.docs.length;
  compact.hasMore = offset + compact.count < totalCount;
  compact.nextOffset = compact.hasMore ? offset + compact.count : null;
  return compact;
}

function buildDocAgentSessionPayload(payload) {
  if (payload.ok === false) {
    return {
      command: payload.command,
      ok: false,
      phase: payload.phase || '',
      code: payload.code || '',
      message: clipAgentText(payload.message, 480),
    };
  }
  const phase = payload.phase || '';
  const status = payload.session?.status || '';
  const nextAction = phase === 'preview'
    ? 'apply'
    : phase === 'apply'
      ? 'done'
      : status === 'previewed'
        ? 'apply'
        : (Array.isArray(payload.missingFields) && payload.missingFields.length > 0) || status === 'open'
          ? 'answer'
          : 'preview';
  const compact = {
    command: payload.command,
    ok: true,
    phase,
    file: payload.file || payload.session?.file || '',
    section: payload.section || payload.session?.section || '',
    sessionId: payload.session?.id || '',
    status,
    resumed: payload.resumed === true,
    updatedFields: payload.updatedFields || (payload.updatedField ? [payload.updatedField] : []),
    missingFields: payload.missingFields || [],
    previewHash: payload.previewHash || '',
    changedSections: payload.changedSections || [],
    diagnosticCount: Array.isArray(payload.diagnostics) ? payload.diagnostics.length : 0,
    nextAction,
  };
  if (phase === 'start' && payload.fieldSchema) {
    compact.requiredFields = payload.fieldSchema.requiredFields || [];
    compact.fields = (payload.fieldSchema.fields || []).filter((field) => !field.readOnly).map((field) => field.id);
  } else if (phase === 'start' && Array.isArray(payload.fields)) {
    compact.fields = payload.fields;
    compact.actions = payload.actions || [];
  }
  return compact;
}

function clipAgentText(value, maxLength) {
  const chars = Array.from(String(value || ''));
  return chars.length <= maxLength ? chars.join('') : `${chars.slice(0, maxLength - 1).join('')}…`;
}

function printDocListTextPayload(payload, options) {
  console.log(`doc list: ${payload.ok === false ? '失败' : '成功'}`);
  if (payload.ok === false) {
    if (payload.message) console.log(`message: ${payload.message}`);
    return;
  }
  const docs = Array.isArray(payload.docs) ? payload.docs : [];
  const count = Number.isFinite(payload.count) ? payload.count : docs.length;
  console.log(`count: ${count}`);
  if (options.template) console.log(`filter: template=${formatDocListTextValue(options.template)}`);
  if (docs.length === 0) {
    console.log('documents: (none)');
    return;
  }
  console.log('documents:');
  for (const doc of docs) {
    console.log(
      `- file=${formatDocListTextValue(doc.file)} ` +
      `id=${formatDocListTextValue(doc.id)} ` +
      `template=${formatDocListTextValue(doc.template)} ` +
      `status=${formatDocListTextValue(doc.status)} ` +
      `title=${formatDocListTextValue(doc.title)}`,
    );
  }
}

function printDocShowTextPayload(payload) {
  console.log(`doc show: ${payload.ok === false ? '失败' : '成功'}`);
  if (payload.ok === false) {
    if (payload.message) console.log(`message: ${payload.message}`);
    return;
  }
  const metadata = payload.metadata || {};
  console.log(`file: ${formatDocListTextValue(payload.file)}`);
  console.log(`id: ${formatDocListTextValue(metadata.id)}`);
  console.log(`template: ${formatDocListTextValue(metadata.template)}`);
  console.log(`status: ${formatDocListTextValue(metadata.status)}`);
  console.log(`title: ${formatDocListTextValue(payload.title)}`);

  if (payload.section && typeof payload.section === 'object') {
    const section = payload.section;
    console.log(`section: ${formatDocListTextValue(section.id)}`);
    console.log(`sectionTitle: ${formatDocListTextValue(section.title)}`);
    console.log(`offset: ${section.offset}`);
    console.log(`limit: ${section.limit}`);
    console.log(`length: ${section.length}`);
    console.log(`hasMore: ${section.hasMore ? 'true' : 'false'}`);
    if (section.nextOffset !== null && section.nextOffset !== undefined) {
      console.log(`nextOffset: ${section.nextOffset}`);
    }
    console.log('content:');
    printRawTextBlock(section.content || '');
    return;
  }

  const sections = Array.isArray(payload.sections) ? payload.sections : [];
  if (sections.length === 0) {
    console.log('sections: (none)');
  } else {
    console.log('sections:');
    for (const section of sections) {
      console.log(
        `- id=${formatDocListTextValue(section.id)} ` +
        `title=${formatDocListTextValue(section.title)} ` +
        `level=${formatDocListTextValue(section.level)} ` +
        `length=${formatDocListTextValue(section.bodyLength)}`,
      );
    }
  }

  if (payload.content !== undefined) {
    console.log('content:');
    printRawTextBlock(payload.content || '');
  }
}

function printDocCreateFastTextPayload(payload) {
  console.log(`doc create fast: ${payload.ok === false ? '失败' : '成功'}`);
  if (payload.code) console.log(`code: ${payload.code}`);
  if (payload.message) console.log(`message: ${payload.message}`);
  console.log(`committed: ${payload.committed === true ? 'true' : 'false'}`);
  if (payload.file) console.log(`file: ${formatDocListTextValue(payload.file)}`);
  if (payload.session?.id) console.log(`sessionId: ${payload.session.id}`);
  if (payload.opId) console.log(`opId: ${payload.opId}`);
  if (payload.afterHash) console.log(`afterHash: ${payload.afterHash}`);
  if (payload.editContract) {
    const sectionCount = Array.isArray(payload.editContract.editableSections)
      ? payload.editContract.editableSections.length
      : 0;
    console.log(`editContract: ${payload.editContract.schemaVersion || 'DocEditContractV1'} (${sectionCount} sections)`);
  }
  const pruned = Number(payload.pruning?.supersededCount || 0);
  if (pruned > 0) console.log(`prunedDocOps: ${pruned}`);
  if (payload.next && typeof payload.next === 'object') {
    console.log('next:');
    for (const [key, value] of Object.entries(payload.next)) {
      console.log(`  ${key}: ${value}`);
    }
  }
}

function printDocSearchTextPayload(payload) {
  console.log(`doc search: ${payload.ok === false ? '失败' : '成功'}`);
  if (payload.ok === false) {
    if (payload.message) console.log(`message: ${payload.message}`);
    return;
  }
  const hits = Array.isArray(payload.hits) ? payload.hits : [];
  const count = Number.isFinite(payload.count) ? payload.count : hits.length;
  console.log(`query: ${formatDocListTextValue(payload.query)}`);
  console.log(`offset: ${Number.isSafeInteger(payload.offset) ? payload.offset : 0}`);
  console.log(`limit: ${Number.isSafeInteger(payload.limit) ? payload.limit : 8}`);
  console.log(`count: ${count}`);
  console.log(`hasMore: ${payload.hasMore === true ? 'true' : 'false'}`);
  console.log(`nextOffset: ${payload.nextOffset === null || payload.nextOffset === undefined ? 'null' : payload.nextOffset}`);
  if (hits.length === 0) {
    console.log('hits: (none)');
    return;
  }
  console.log('hits:');
  for (const hit of hits) {
    console.log(
      `- file=${formatDocListTextValue(hit.file)} ` +
      `id=${formatDocListTextValue(hit.id)} ` +
      `template=${formatDocListTextValue(hit.template)} ` +
      `status=${formatDocListTextValue(hit.status)} ` +
      `section=${formatDocSearchSectionTextValue(hit.section)} ` +
      `snippet=${formatDocListTextValue(hit.snippet)}`,
    );
  }
}

function printDocDiagnoseTextPayload(payload) {
  const businessIssue = payload.ok !== false && (
    payload.valid !== true ||
    (payload.section && payload.section.locatable !== true)
  );
  console.log(`doc diagnose: ${payload.ok === false ? '失败' : businessIssue ? '完成但发现问题（目标无效）' : '成功'}`);
  if (payload.ok === false) {
    if (payload.message) console.log(`message: ${payload.message}`);
    return;
  }
  console.log(`file: ${formatDocListTextValue(payload.file)}`);
  console.log(`classification: ${formatDocListTextValue(payload.classification)}`);
  console.log(`exists: ${payload.exists ? 'true' : 'false'}`);
  console.log(`managed: ${payload.managed ? 'true' : 'false'}`);
  console.log(`valid: ${payload.valid ? 'true' : 'false'}`);
  if (payload.metadata) {
    console.log(
      `metadata: id=${formatDocListTextValue(payload.metadata.id)} ` +
      `template=${formatDocListTextValue(payload.metadata.template)} ` +
      `status=${formatDocListTextValue(payload.metadata.status)}`,
    );
  }
  if (payload.section) {
    console.log(
      `section: requested=${formatDocListTextValue(payload.section.requested)} ` +
      `locatable=${payload.section.locatable ? 'true' : 'false'}`,
    );
  }
  const diagnostics = Array.isArray(payload.diagnostics) ? payload.diagnostics : [];
  if (diagnostics.length === 0) {
    console.log('diagnostics: (none)');
  } else {
    console.log('diagnostics:');
    for (const diagnostic of diagnostics) {
      console.log(
        `- id=${formatDocListTextValue(diagnostic.id)} ` +
        `level=${formatDocListTextValue(diagnostic.level)} ` +
        `message=${formatDocListTextValue(diagnostic.message)}`,
      );
    }
  }
  const nextSteps = Array.isArray(payload.nextSteps) ? payload.nextSteps : [];
  if (nextSteps.length > 0) {
    console.log('nextSteps:');
    nextSteps.forEach((step, i) => console.log(`  ${i + 1}. ${formatDocListTextValue(step)}`));
  }
}

function printDocPreviewTextPayload(payload) {
  console.log(`${payload.command}: ${payload.ok === false ? '失败' : '成功'}`);
  if (payload.ok === false) {
    if (payload.message) console.log(`message: ${payload.message}`);
    return;
  }
  console.log(`operation: ${formatDocListTextValue(payload.operation)}`);
  console.log(`phase: ${formatDocListTextValue(payload.phase)}`);
  if (payload.file) console.log(`file: ${formatDocListTextValue(payload.file)}`);
  if (payload.section) console.log(`section: ${formatDocListTextValue(payload.section)}`);
  if (payload.previewHash) console.log(`previewHash: ${payload.previewHash}`);
  if (payload.changedRangeHint) console.log(`changedRangeHint: ${formatDocListTextValue(payload.changedRangeHint)}`);
  const changedSections = Array.isArray(payload.changedSections) ? payload.changedSections : [];
  console.log(`changedSections: ${changedSections.length > 0 ? changedSections.join(', ') : '(none)'}`);
  const diagnostics = Array.isArray(payload.diagnostics) ? payload.diagnostics : [];
  if (diagnostics.length === 0) {
    console.log('diagnostics: (none)');
  } else {
    console.log('diagnostics:');
    for (const item of diagnostics.slice(0, 3)) {
      console.log(`- ${formatDocListTextValue(item.level)} ${formatDocListTextValue(item.id)} ${formatDocListTextValue(item.message)}`);
    }
  }
  if (payload.command === 'doc update' && payload.preview) {
    console.log(`变更前：\n${payload.preview.before}`);
    console.log(`变更后：\n${payload.preview.after}`);
  }
  if (payload.next?.content) console.log(`content: ${payload.next.content}`);
  if (payload.next?.apply) console.log(`apply: ${payload.next.apply}`);
}

function printDocRefreshProofsTextPayload(payload) {
  console.log(`doc refresh-proofs: ${payload.ok === false ? '失败' : '成功'}`);
  if (payload.message) console.log(`message: ${payload.message}`);
  console.log(`scope: ${formatDocListTextValue(payload.scope)}`);
  console.log(`count: ${Number.isFinite(payload.count) ? payload.count : 0}`);
  console.log(`successCount: ${Number.isFinite(payload.successCount) ? payload.successCount : 0}`);
  console.log(`failureCount: ${Number.isFinite(payload.failureCount) ? payload.failureCount : 0}`);
  console.log(`warningsCount: ${Number.isFinite(payload.warningsCount) ? payload.warningsCount : 0}`);
  if (payload.retention?.replaceLatest) {
    console.log(`replaceLatest: true`);
    console.log(`supersededCount: ${Number.isFinite(payload.retention.supersededCount) ? payload.retention.supersededCount : 0}`);
  }
  console.log(`notAuditDecision: ${payload.notAuditDecision === true ? 'true' : 'false'}`);
  const failures = Array.isArray(payload.failures) ? payload.failures : [];
  if (failures.length > 0) {
    console.log('failures:');
    for (const item of failures.slice(0, 3)) {
      console.log(`- file=${formatDocListTextValue(item.file)} message=${formatDocListTextValue(item.message)}`);
    }
  }
  const results = Array.isArray(payload.results) ? payload.results : [];
  if (results.length === 0) return;
  console.log('proofs:');
  for (const item of results.slice(0, 3)) {
    console.log(
      `- file=${formatDocListTextValue(item.file)} ` +
      `ok=${item.ok ? 'true' : 'false'} ` +
      `opId=${formatDocListTextValue(item.opId)} ` +
      `afterHash=${formatDocListTextValue(item.afterHash)} ` +
      `proofHash=${formatDocListTextValue(item.proofHash)} ` +
      `warningsCount=${Number.isFinite(item.warningsCount) ? item.warningsCount : 0} ` +
      `docOpPath=${formatDocListTextValue(item.docOpPath)}`,
    );
  }
  if (results.length > 3) console.log(`- ... ${results.length - 3} more`);
}

function printDocCloseoutTextPayload(payload) {
  console.log(`doc closeout: ${payload.ok === false ? '失败' : '成功'}`);
  if (payload.message) console.log(`message: ${payload.message}`);
  if (payload.file) console.log(`file: ${formatDocListTextValue(payload.file)}`);
  if (payload.evidenceSummary) console.log(`evidenceSummary: ${formatDocListTextValue(payload.evidenceSummary)}`);
  if (payload.acceptanceOpId) console.log(`acceptanceOpId: ${formatDocListTextValue(payload.acceptanceOpId)}`);
  if (payload.statusOpId) console.log(`statusOpId: ${formatDocListTextValue(payload.statusOpId)}`);
  if (payload.receiptId) console.log(`receiptId: ${formatDocListTextValue(payload.receiptId)}`);
  if (payload.receiptRef) console.log(`receiptRef: ${formatDocListTextValue(payload.receiptRef)}`);
  if (payload.proofHash) console.log(`proofHash: ${formatDocListTextValue(payload.proofHash)}`);
  if (payload.docOpPath) console.log(`docOpPath: ${formatDocListTextValue(payload.docOpPath)}`);
  console.log(`notAuditDecision: ${payload.notAuditDecision === true ? 'true' : 'false'}`);
}

function printDocStageCloseoutTextPayload(payload) {
  console.log(`doc stage-closeout: ${payload.ok === false ? '失败' : '成功'}`);
  if (payload.message) console.log(`message: ${formatDocListTextValue(payload.message)}`);
  if (payload.file) console.log(`file: ${formatDocListTextValue(payload.file)}`);
  if (payload.receiptId) console.log(`receiptId: ${formatDocListTextValue(payload.receiptId)}`);
  if (payload.receiptRef) console.log(`receiptRef: ${formatDocListTextValue(payload.receiptRef)}`);
  if (Array.isArray(payload.allowedPaths)) console.log(`allowedPaths: ${payload.allowedPaths.map(formatDocListTextValue).join(', ')}`);
  if (Array.isArray(payload.stagedPaths)) console.log(`stagedPaths: ${payload.stagedPaths.map(formatDocListTextValue).join(', ')}`);
  if (Array.isArray(payload.unstagedPaths)) console.log(`unstagedPaths: ${payload.unstagedPaths.map(formatDocListTextValue).join(', ')}`);
  if (Array.isArray(payload.blockers) && payload.blockers.length > 0) console.log(`blockers: ${payload.blockers.map(formatDocListTextValue).join(', ')}`);
  if (payload.suggestedCommand) console.log(`suggestedCommand: ${formatDocListTextValue(payload.suggestedCommand)}`);
  console.log(`dryRun: ${payload.dryRun === true ? 'true' : 'false'}`);
  console.log(`notAuditDecision: ${payload.notAuditDecision === true ? 'true' : 'false'}`);
}

function printFastVerifyTextPayload(payload) {
  console.log(`verify fast: ${payload.ok === false ? '失败' : '成功'}`);
  if (payload.message) console.log(`message: ${formatDocListTextValue(payload.message)}`);
  console.log(`status: ${formatDocListTextValue(payload.status || 'advice')}`);
  console.log(`verified: ${payload.verified === true ? 'true' : 'false'}`);
  const counts = payload.counts || {};
  console.log(`changed: ${Number.isFinite(counts.changed) ? counts.changed : 0}`);
  console.log(`relevant: ${Number.isFinite(counts.relevant) ? counts.relevant : 0}`);
  console.log(`ignored: ${Number.isFinite(counts.ignored) ? counts.ignored : 0}`);
  const modules = Array.isArray(payload.modules) ? payload.modules : [];
  console.log(`modules: ${formatFastVerifyModules(modules)}`);
  if (payload.fallback) console.log(`fallback: ${formatDocListTextValue(payload.fallback)}`);
  const commands = Array.isArray(payload.selectedCommands) ? payload.selectedCommands : [];
  console.log('commands:');
  if (commands.length === 0) {
    console.log('  (none)');
  } else {
    commands.slice(0, 5).forEach((item, index) => {
      const required = item.required === true ? 'required' : 'optional';
      console.log(`  ${index + 1}. [${formatDocListTextValue(item.id)}] ${required} ${formatDocListTextValue(item.command)} - ${formatDocListTextValue(item.reason)}`);
    });
  }
  const limits = Array.isArray(payload.limits) ? payload.limits : [];
  console.log('limits:');
  if (limits.length === 0) {
    console.log('  (none)');
  } else {
    for (const item of limits.slice(0, 5)) console.log(`  - ${formatDocListTextValue(item)}`);
  }
  if (payload.decision?.acceptance) {
    console.log(`decision: ${formatDocListTextValue(payload.decision.acceptance)}`);
  }
  console.log(`notAuditDecision: ${payload.notAuditDecision === true ? 'true' : 'false'}`);
}

function formatFastVerifyModules(modules) {
  const list = modules
    .filter((item) => item && item.id)
    .slice(0, 8)
    .map((item) => `${formatDocListTextValue(item.id)}(${Number.isFinite(item.changedCount) ? item.changedCount : 0})`);
  if (list.length === 0) return '(none)';
  const suffix = modules.length > list.length ? `, ... +${modules.length - list.length}` : '';
  return `${list.join(', ')}${suffix}`;
}

function formatDocSearchSectionTextValue(section) {
  if (!section || typeof section !== 'object') return '-';
  const id = formatDocListTextValue(section.id);
  const title = formatDocListTextValue(section.title);
  if (id === '-' && title === '-') return '-';
  if (title === '-' || title === id) return id;
  return `${id}/${title}`;
}

function formatDocListTextValue(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '-';
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

function printRawTextBlock(value) {
  const text = String(value ?? '');
  process.stdout.write(text);
  if (!text.endsWith('\n')) console.log('');
}

function writeReportPayload(payload, options) {
  if (options.format && options.format !== 'json') {
    throw userError(`不支持的报告格式：${options.format}；目前仅支持 json。`);
  }
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  const wantsJson = options.json || options.format === 'json' || options.full || options.content;
  if (options.out) {
    const outPath = path.isAbsolute(options.out) ? options.out : path.resolve(process.cwd(), options.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, text, 'utf8');
    if (!wantsJson) {
      const reportHash = sha256Text(text);
      printReportSpoolSummary(payload, { reportPath: outPath, reportHash });
    }
  } else if (payload.command === 'report' && !wantsJson) {
    const written = writeTempReportPayload(payload);
    printReportSpoolSummary(payload, written);
  } else {
    process.stdout.write(text);
  }
}

function shouldUseStructuredAuditOutput(options) {
  return Boolean(options.json || options.forAgent || options.newOnly || options.errorsOnly);
}

async function buildAuditCommandPayload(result, options) {
  const report = result.report || {};
  const failures = Array.isArray(report.failures) ? report.failures : [];
  const warnings = Array.isArray(report.warnings) ? report.warnings : [];
  const changedFiles = Array.isArray(report.changedFiles) ? report.changedFiles : [];
  const classification = result.auditClassification || report.classification || await buildAuditClassification(result);
  const scopedWarnings = Array.isArray(classification.changedSetWarning) ? classification.changedSetWarning : [];
  const existingWarnings = Array.isArray(classification.preExistingWarning) ? classification.preExistingWarning : [];
  const visibleFailures = failures;
  const visibleWarnings = options.errorsOnly ? [] : (options.newOnly ? scopedWarnings : warnings);
  return {
    command: 'audit',
    exitCode: result.exitCode,
    filters: {
      forAgent: Boolean(options.forAgent),
      newOnly: Boolean(options.newOnly),
      errorsOnly: Boolean(options.errorsOnly),
      only: options.onlyPaths || [],
    },
    summary: {
      changedFiles: changedFiles.length,
      failures: failures.length,
      warnings: warnings.length,
      visibleFailures: visibleFailures.length,
      visibleWarnings: visibleWarnings.length,
      newWarnings: scopedWarnings.length,
      existingWarnings: existingWarnings.length,
    },
    classification,
    failures: visibleFailures,
    warnings: visibleWarnings,
    report: options.json && !options.errorsOnly && !options.newOnly ? report : undefined,
  };
}

async function buildAuditClassification(result) {
  const report = result?.report || {};
  const failures = Array.isArray(report.failures) ? report.failures : [];
  const warnings = Array.isArray(report.warnings) ? report.warnings : [];
  const changedFiles = Array.isArray(report.changedFiles) ? report.changedFiles : [];
  const warningBaseline = result?.options?.baseline === 'head'
    ? await buildHeadWarningBaseline(result, warnings)
    : null;
  const changedSetWarning = classifyNewWarnings(warnings, warningBaseline, changedFiles);
  const preExistingWarning = splitPreExistingWarnings(warnings, changedSetWarning);
  return {
    counts: {
      changedSetBlocking: failures.length,
      changedSetWarning: changedSetWarning.length,
      preExistingWarning: preExistingWarning.length,
    },
    statuses: buildAuditStatuses({
      failures,
      warnings,
      preExistingWarning,
      runtime: report.runtime,
    }),
    baselineMode: warningBaseline instanceof Set ? 'head' : 'changed-file-fallback',
    changedSetBlocking: failures,
    changedSetWarning,
    preExistingWarning,
  };
}

function buildAuditStatuses({ failures, warnings, preExistingWarning, runtime }) {
  const allFindings = [...(failures || []), ...(warnings || [])];
  const externalBlockers = allFindings.filter((item) =>
    String(item?.id || '').startsWith('external-tool.')
    && String(item?.id || '').endsWith('.missing'));
  const skippedScopes = Object.entries(runtime?.scopeStatus || {})
    .filter(([, scope]) => scope?.status === 'skipped')
    .map(([name]) => name)
    .sort();

  return {
    changedSet: {
      status: failures.length > 0 ? 'failed' : 'passed',
      count: failures.length,
      message: failures.length > 0
        ? '本次变更存在审计失败项。'
        : '本次变更未发现审计失败项。',
    },
    preExistingDebt: {
      status: preExistingWarning.length > 0 ? 'blocked' : 'passed',
      count: preExistingWarning.length,
      message: preExistingWarning.length > 0
        ? '检测到既有债务；它不计入本次变更阻断，但仍需单独处理。'
        : '未检测到既有债务。',
    },
    validation: {
      status: 'not-run',
      count: skippedScopes.length,
      scopes: skippedScopes,
      message: '本命令未运行 CI、构建或测试；审计结果不能代表这些验证已通过。',
    },
    externalEnvironment: {
      status: externalBlockers.length > 0 ? 'blocked' : 'passed',
      count: externalBlockers.length,
      message: externalBlockers.length > 0
        ? '配置的外部工具不可用，相关外部环境验证被阻塞。'
        : '未检测到外部环境阻塞。',
    },
  };
}

async function buildHeadWarningBaseline(result, currentWarnings) {
  const context = result.context || {};
  const report = result.report || {};
  const changedFiles = Array.isArray(report.changedFiles) ? report.changedFiles : [];
  if (process.env.AIAUDIT_WARNING_BASELINE_MODE === '1') return null;
  if (!context.gitRepo || !context.root || changedFiles.length === 0 || currentWarnings.length === 0) return null;
  const baselineFiles = changedFiles.filter((item) => canCompareWarningAgainstHead(item));
  if (baselineFiles.length === 0) return new Set();

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aiaudit-warning-baseline-'));
  try {
    const add = spawnSync('git', ['-c', 'core.quotepath=false', 'worktree', 'add', '--detach', '--quiet', tmpRoot, 'HEAD'], {
      cwd: context.root,
      encoding: 'utf8',
    });
    if ((add.status ?? 0) !== 0) return null;
    const child = spawnSync(process.execPath, [__filename, 'audit', '--json'], {
      cwd: tmpRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        AIAUDIT_WARNING_BASELINE_MODE: '1',
        AIAUDIT_DISABLE_EVENT_LOG: '1',
        OFSL_AUDIT_TEST_MODE: '1',
        OFSL_AUDIT_TEST_CHANGED_FILES: JSON.stringify(baselineFiles),
      },
    });
    const parsed = JSON.parse(String(child.stdout || '{}'));
    const baselineWarnings = Array.isArray(parsed?.report?.warnings)
      ? parsed.report.warnings
      : (Array.isArray(parsed?.warnings) ? parsed.warnings : []);
    return new Set(baselineWarnings.map(warningSignature).filter(Boolean));
  } catch {
    return null;
  } finally {
    spawnSync('git', ['-c', 'core.quotepath=false', 'worktree', 'remove', '--force', tmpRoot], {
      cwd: context.root,
      encoding: 'utf8',
    });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function canCompareWarningAgainstHead(item) {
  const status = String(item?.status || '').trim();
  if (!status) return true;
  if (status === '??' || status.startsWith('A')) return false;
  return true;
}

function classifyNewWarnings(warnings, baselineSignatures, changedFiles) {
  if (baselineSignatures instanceof Set) {
    return warnings.filter((item) => !baselineSignatures.has(warningSignature(item)));
  }
  const changedPathSet = new Set(changedFiles.map((item) => String(item.path || '')).filter(Boolean));
  return warnings.filter((item) => itemTouchesChangedPath(item, changedPathSet));
}

function splitPreExistingWarnings(warnings, changedSetWarning) {
  const remainingNew = new Map();
  for (const item of changedSetWarning || []) {
    const key = warningSignature(item);
    remainingNew.set(key, (remainingNew.get(key) || 0) + 1);
  }
  const out = [];
  for (const item of warnings || []) {
    const key = warningSignature(item);
    const count = remainingNew.get(key) || 0;
    if (count > 0) {
      remainingNew.set(key, count - 1);
    } else {
      out.push(item);
    }
  }
  return out;
}

function warningSignature(item) {
  if (!item || typeof item !== 'object') return '';
  const files = Array.isArray(item.files)
    ? item.files.map((file) => String(file || '').replace(/\\/g, '/')).filter(Boolean).sort()
    : [];
  const tags = Array.isArray(item.tags) ? item.tags.map((tag) => String(tag || '')).filter(Boolean).sort() : [];
  const id = String(item.id || '');
  const source = String(item.source || '');
  const message = files.length > 0 ? '' : String(item.message || '');
  return JSON.stringify({ id, source, files, tags, message });
}

function itemTouchesChangedPath(item, changedPathSet) {
  if (!changedPathSet || changedPathSet.size === 0) return false;
  const files = Array.isArray(item?.files) ? item.files : [];
  return files.some((file) => changedPathSet.has(String(file || '').replace(/\\/g, '/')));
}

function printAuditAgentSummary(payload) {
  const summary = payload.summary || {};
  console.log('audit: 成功');
  console.log(`exitCode: ${payload.exitCode}`);
  console.log(`changedFiles: ${summary.changedFiles || 0}`);
  console.log(`failures: ${summary.failures || 0}`);
  console.log(`warnings: ${summary.warnings || 0}`);
  console.log(`newWarnings: ${summary.newWarnings || 0}`);
  console.log(`existingWarnings: ${summary.existingWarnings || 0}`);
  const classification = payload.classification || {};
  printAuditStatusSummary(classification.statuses);
  printTopItems('changed-set blocking', classification.changedSetBlocking || payload.failures || []);
  if (!payload.filters?.errorsOnly) {
    printTopItems('changed-set warning', classification.changedSetWarning || []);
    printTopItems('pre-existing warning', classification.preExistingWarning || []);
  }
}

function printAuditStatusSummary(statuses) {
  if (!statuses || typeof statuses !== 'object') return;
  console.log('audit status:');
  console.log(`changed-set blocking: ${statuses.changedSet?.status || 'not-run'}`);
  console.log(`pre-existing debt: ${statuses.preExistingDebt?.status || 'not-run'}`);
  console.log(`validation not-run: ${statuses.validation?.status || 'not-run'}`);
  console.log(`external environment: ${statuses.externalEnvironment?.status || 'not-run'}`);
  if (statuses.validation?.message) console.log(`validation note: ${statuses.validation.message}`);
}

function printTopItems(label, items) {
  const list = Array.isArray(items) ? items.slice(0, 3) : [];
  if (list.length === 0) {
    console.log(`${label}: (none)`);
    return;
  }
  console.log(`${label}:`);
  for (const item of list) {
    const id = item.id ? `[${item.id}] ` : '';
    const files = Array.isArray(item.files) && item.files.length > 0 ? ` files=${item.files.join(',')}` : '';
    console.log(`- ${id}${item.message || ''}${files}`);
  }
  if (Array.isArray(items) && items.length > list.length) {
    console.log(`- ... ${items.length - list.length} more`);
  }
}

function writeTempReportPayload(payload) {
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  const reportHash = sha256Text(text);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const shortHash = reportHash.slice('sha256:'.length, 'sha256:'.length + 12);
  const reportDir = path.join(process.cwd(), '.openfsn', 'aiaudit', 'temp', 'reports');
  fs.mkdirSync(reportDir, { recursive: true });
  const reportPath = path.join(reportDir, `report_${stamp}_${shortHash}.json`);
  fs.writeFileSync(reportPath, text, 'utf8');
  return { reportPath, reportHash };
}

function printReportSpoolSummary(payload, written) {
  const report = payload.report || {};
  const failures = Array.isArray(report.failures) ? report.failures : [];
  const warnings = Array.isArray(report.warnings) ? report.warnings : [];
  const changedFiles = Array.isArray(report.changedFiles) ? report.changedFiles : [];
  console.log('report: 成功');
  console.log(`exitCode: ${payload.exitCode}`);
  console.log(`changedFiles: ${changedFiles.length}`);
  console.log(`failures: ${failures.length}`);
  console.log(`warnings: ${warnings.length}`);
  console.log(`reportPath: ${path.relative(process.cwd(), written.reportPath).replace(/\\/g, '/')}`);
  console.log(`reportHash: ${written.reportHash}`);
  printTopItems('failures', failures);
  console.log('next: 需要完整 JSON 时使用 --json、--format json、--full、--content 或 --out <path>。');
}

function sha256Text(text) {
  return `sha256:${crypto.createHash('sha256').update(String(text), 'utf8').digest('hex')}`;
}

function writeHierarchyPayload(payload, options) {
  const text = options.json
    ? `${JSON.stringify(payload, null, 2)}\n`
    : `${payload.tree || ''}\n`;
  if (options.out) {
    const outPath = path.isAbsolute(options.out) ? options.out : path.resolve(process.cwd(), options.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, text, 'utf8');
  } else {
    process.stdout.write(text);
  }
}

// @aiep m1-workspace-skeleton-plan#feature/cli-productization-hardening
function printAiActionGuidance({ title, type, why, scope, nextSteps, forbidden = [], validation }) {
  console.error(`AIAudit 阻塞提示：${title}`);
  console.error(`问题类型：${type}`);
  console.error(`原因说明：${why}`);
  console.error(`执行边界：${scope}`);
  if (Array.isArray(nextSteps) && nextSteps.length > 0) {
    console.error('正确操作：');
    nextSteps.forEach((step, index) => console.error(`  ${index + 1}. ${step}`));
  }
  if (Array.isArray(forbidden) && forbidden.length > 0) {
    console.error('禁止操作：');
    forbidden.forEach((item) => console.error(`  - ${item}`));
  }
  if (validation) {
    console.error(`验收标准：${validation}`);
  }
}

function collectManagedPackageLockFiles(repoRoot, configPath, session = null) {
  if (!configPath) return new Set();
  try {
    const rawConfig = session && typeof session.getRawUserConfig === 'function'
      ? session.getRawUserConfig(() => loadAuditConfig(repoRoot, configPath))
      : loadAuditConfig(repoRoot, configPath);
    const managedPackages = Array.isArray(rawConfig.managedPackages) ? rawConfig.managedPackages : [];
    return new Set(managedPackages
      .map((item) => (item && typeof item.lockFile === 'string' ? item.lockFile.trim() : ''))
      .filter(Boolean)
      .map((lockFile) => normalizeGitPath(path.relative(repoRoot, path.resolve(repoRoot, lockFile))))
      .filter((lockFile) => lockFile && !lockFile.startsWith('../')));
  } catch (_error) {
    return new Set();
  }
}

function assertProtectedRuntimeFilesUnchanged(repoRoot, hostRoot, devRepo, engineRoot, opts = {}) {
  if (devRepo) return;
  // 非 Git 宿主交由后续 Trust 环境校验报告；其他 Git I/O 错误仍由 isGitRepo 抛出。
  if (!isGitRepo(repoRoot)) return;
  const hostRel = normalizeGitPath(path.relative(repoRoot, hostRoot));
  const protectedPrefixes = [
    `${hostRel}/Templates/`,
  ];
  const protectedFiles = new Set([
    `${hostRel}/AiAudit.config.js`,
    `${hostRel}/TemplateAllowlist.json`,
  ]);
  const isProtected = (file) => protectedFiles.has(file) || protectedPrefixes.some((prefix) => file.startsWith(prefix));
  const gitChanges = collectProtectedGitChanges(repoRoot, {
    hostRel,
    isProtectedPath: isProtected,
  });
  const { staged, unstaged, untracked } = gitChanges;
  const hits = [...new Set([...staged, ...unstaged, ...untracked])]
    .filter(isProtected)
    .filter((file) => !isAllowedGeneratedHostGovernanceFile(repoRoot, hostRoot, engineRoot, file));
  if (hits.length === 0) return;
  // ISSUE-009：纯治理配置提交放行（仅 gate pre-commit 语义）——staged 全为治理文件、全部受保护
  // 改动已暂存且无未暂存残留时，本次提交载荷只含治理文件自身，提交即治理变更的审计轨迹；
  // 其余情形（混入载荷 / 残留 / 手动 audit）维持拒绝。
  if (opts.allowPureGovernanceCommit) {
    const stagedSet = new Set(staged);
    const managedPackageLockFiles = collectManagedPackageLockFiles(repoRoot, opts.configPath, opts.session);
    const relatedChanges = collectRelatedGovernanceChanges(repoRoot, {
      gitChanges,
      relatedPaths: managedPackageLockFiles,
      isProtectedPath: isProtected,
    });
    const isGovernanceBaselineFile = (file) => isProtected(file) || managedPackageLockFiles.has(file);
    const pureGovernanceCommit =
      staged.length > 0 &&
      staged.every(isGovernanceBaselineFile) &&
      staged.every((file) => !relatedChanges.unstaged.has(file) && !relatedChanges.untracked.has(file)) &&
      hits.every((file) => stagedSet.has(file));
    if (pureGovernanceCommit) {
      console.warn(`纯治理配置提交：staged 仅含宿主治理文件或 managedPackages lockFile（${staged.join(', ')}）且无未暂存残留，提交门禁放行本次审计。`);
      return;
    }
    // genesis 首次基线自举（仅 gate pre-commit 语义）：HEAD 中尚无任何受保护宿主文件时，
    // 没有可信前版可比对（鸡生蛋）。此时把上面的 staged.every(isProtected) 放宽为「staged 全落
    // 宿主治理目录内」，使首版定制化 config 与治理文档（docs/Commands.md 等非 isProtected）可一并
    // 落地——首次基线提交本身即该基线的审计轨迹，取代 --no-verify。仅在「真·首次」（HEAD 零受保护
    // 宿主文件）触发：已有基线的宿主 isGenesis=false，分支永不进入，既有保护零放松；受保护 hits 仍
    // 须无未暂存/未跟踪残留，保证提交内容与审计内容一致；混入非治理载荷（staged 落 hostRel/ 之外）仍拒绝。
    let headHostFiles;
    try {
      headHostFiles = getGitChangedFiles(repoRoot, ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', hostRel]).map(normalizeGitPath);
    } catch (error) {
      if (!isExplicitUnbornHeadError(error)) throw error;
      headHostFiles = [];
    }
    const isGenesis = !headHostFiles.some(isProtected);
    const hostPrefix = `${hostRel}/`;
    const genesisPureGovernance =
      isGenesis &&
      staged.length > 0 &&
      staged.every((f) => f === hostRel || f.startsWith(hostPrefix)) &&
      hits.every((file) => stagedSet.has(file) && !unstaged.includes(file) && !untracked.includes(file));
    if (genesisPureGovernance) {
      console.warn(`genesis 首次基线自举：HEAD 无受保护宿主文件，staged 仅含 ${hostRel}/ 治理文件且无残留，提交门禁放行本次首版基线（取代 --no-verify）。`);
      return;
    }
  }
  console.error(`检测到工作区受保护文件被改动：${hits.join(', ')}`);
  printAiActionGuidance({
    title: '受保护文件被改动',
    type: 'protected-files-changed',
    why: '这是信任链阻塞，不是普通内容/模板质量失败。AIAudit 不会在同一次运行里信任被修改的模板/配置。',
    scope: '只处理本提示列出的宿主治理文件；不要把正文、章节、设定或普通 docs 混入 baseline 提交。',
    nextSteps: [
      '先运行 `git status --short`，确认受保护治理文件和其他业务文件是否混在一起。',
      '若治理变更要保留，只暂存本提示列出的 .openfsn/aiaudit/AiAudit.config.js、.openfsn/aiaudit/TemplateAllowlist.json、.openfsn/aiaudit/Templates/*.tpl.json，或与 managedPackages 配置同批闭合所需的 lockFile。',
      '运行 `git diff --cached --name-only`，确认暂存区只含治理文件；再运行 `git diff --cached --check`。',
      '提交配置：创建纯治理 baseline commit（例如 `git commit -m "chore(aiaudit): baseline governance templates"`），然后重跑 `aiaudit audit`。',
      '恢复前请维护者核实；勿删除 index.lock。',
    ],
    forbidden: [
      '不要继续大改模板或正文来试图消除本阻塞。',
      '不要把非治理文件混入 baseline commit。',
      '不要把本阻塞解释为普通文档质量问题。',
    ],
    validation: '提交配置或还原配置后，stdout 机器行中的 reason=protected-files-changed 必须消失；若出现新 findings，再处理新问题。',
  });
  // F-09：阻断结论同步落 stdout 单行机器可读 JSON（宿主脚本只读 stdout 时不再拿到空输出）。
  console.log(JSON.stringify({ blocked: true, reason: 'protected-files-changed', exitCode: 2, files: hits }));
  throw new GovernanceBlockedError('检测到工作区受保护文件被改动。', 'PROTECTED_FILES_CHANGED');
}

function isAllowedGeneratedHostGovernanceFile(repoRoot, hostRoot, engineRoot, gitPath) {
  const absPath = path.resolve(repoRoot, gitPath);
  const relToHost = normalizeGitPath(path.relative(hostRoot, absPath));
  if (relToHost === HOST_CONFIG_FILE) {
    return readTextIfExists(absPath) === DEFAULT_HOST_CONFIG_CONTENT;
  }
  if (relToHost === HOST_ALLOWLIST_FILE) {
    return isGeneratedHostAllowlist(absPath, hostRoot, engineRoot);
  }
  const templatePrefix = `${HOST_TEMPLATES_DIR}/`;
  if (!relToHost.startsWith(templatePrefix) || !relToHost.endsWith('.tpl.json')) {
    return false;
  }
  const id = path.basename(relToHost, '.tpl.json');
  if (!BOOTSTRAP_TEMPLATE_IDS.includes(id)) return false;
  const src = findTemplateSource(resolveEngineTemplatesDir(engineRoot), id);
  return fs.existsSync(src) && fs.existsSync(absPath) && sha256File(absPath) === sha256File(src);
}

function isGeneratedHostAllowlist(absPath, hostRoot, engineRoot) {
  let allowlist;
  try {
    allowlist = JSON.parse(fs.readFileSync(absPath, 'utf8'));
  } catch {
    return false;
  }
  if (allowlist._integrity != null || allowlist._constants != null) return false;
  const allowedKeys = new Set(BOOTSTRAP_TEMPLATE_IDS);
  for (const key of Object.keys(allowlist)) {
    if (!allowedKeys.has(key)) return false;
  }
  for (const id of BOOTSTRAP_TEMPLATE_IDS) {
    const hostTemplate = findTemplateSource(path.join(hostRoot, HOST_TEMPLATES_DIR), id);
    const src = findTemplateSource(resolveEngineTemplatesDir(engineRoot), id);
    if (!fs.existsSync(hostTemplate) || !fs.existsSync(src)) return false;
    const hash = sha256File(hostTemplate);
    if (hash !== sha256File(src)) return false;
    if (allowlist[id] !== hash) return false;
  }
  return true;
}

function readTextIfExists(absPath) {
  try {
    return fs.readFileSync(absPath, 'utf8');
  } catch {
    return '';
  }
}

function getGitChangedFiles(repoRoot, args) {
  const paths = splitNul(git(repoRoot, args, { encoding: 'buffer' }));
  assertGitPathsRepresentable(paths.map((file) => ({ path: file })), 'AIAudit Git path query');
  return paths;
}

function normalizeGitPath(p) {
  return normalizePath(String(p || '')).replace(/^\.\//, '');
}

// 文案行渲染：将 [左列, 中文说明] 二元组对齐为 "  <左列>  <说明>"。
// 左列宽度按内容自适应（封顶 ALIGN_CAP，避免超长命令把短命令拉出大片空白）；
// 超过封顶的左列说明紧跟其后。文案数据见 CliText.js，新增/改文案无需手算空格。
const ALIGN_CAP = 40;
function formatRows(rows) {
  const width = Math.min(ALIGN_CAP, Math.max(0, ...rows.map(([left]) => left.length)));
  return rows.map(([left, desc]) => (desc ? `  ${left.padEnd(width)}  ${desc}` : `  ${left}`));
}

// 首次上手引导行。每步渲染为「  N. {text}：{cmd}」单行，note 缩进另起一行。
// 刻意不做列对齐：text 含中文全角字符，按字符数 padEnd 会与西文等宽错位（横幅参差根因）。
function getQuickstartLines() {
  const lines = [];
  QUICKSTART.forEach((step, i) => {
    lines.push(`  ${i + 1}. ${step.text}：${step.cmd}`);
    if (step.note) {
      lines.push(`       ↳ ${step.note}`);
    }
  });
  return lines;
}

function getInstallGuideBlock() {
  return [
    LABELS.quickstart,
    ...getQuickstartLines(),
    `  ${LABELS.quickstartFooter}`,
  ];
}

// 命令列表（usage 与 banner 共用同一数据源；pkg 零参数首屏按交互模式改写 install 行，避免
// 首次用户在尚未安装 PATH 前被导向 `aiaudit install --global`）。
function getCommandLines({ interactiveInstall = false, sourceRows = COMMANDS } = {}) {
  const rows = interactiveInstall
    ? sourceRows.map(([left, desc]) => {
      const interactiveLeft = left === 'aiaudit' ? '（直接回车）' : left.replace(/^aiaudit\s+/, '');
      if (left === 'aiaudit install --global [--json]') {
        return ['install --global [--json]', '安装当前单文件和模板库。Windows 自动更新用户 PATH，Linux 需自行配置。'];
      }
      return [interactiveLeft, desc];
    })
    : sourceRows;
  return formatRows(rows);
}

// 用法示例（usage 与 banner 共享；文案见 CliText.js）。
function getExampleLines() {
  return formatRows(EXAMPLES);
}

function getHelpHint() {
  return process.pkg
    ? '输入 `help`（交互模式）或运行 `aiaudit help` 查看命令列表；运行 `aiaudit help <command>` 查看具体用法。'
    : LABELS.helpHint;
}

function getHelpText(options) {
  if (options.command === 'help') {
    if (options.helpCommand) {
      return getCommandHelpText(options.helpCommand, options.helpSubcommand);
    }
    return getLightweightHelpText();
  }
  if (options.commandExplicit) {
    return getCommandHelpText(options.command, options.subcommand);
  }
  return getLightweightHelpText();
}

function getLightweightHelpText() {
  return [
    `${BRAND} — ${packageJson.name} ${packageJson.version}`,
    '',
    '命令：',
    ...getCommandLines(),
    '',
    '查看具体用法：',
    ...formatRows(HELP_ENTRIES),
  ].join('\n');
}

function filterRowsByPrefixes(rows, prefixes) {
  if (!Array.isArray(prefixes) || prefixes.length === 0) return [];
  return rows.filter(([left]) => prefixes.some((prefix) => rowMatchesHelpPrefix(left, prefix)));
}

function rowMatchesHelpPrefix(left, prefix) {
  return left === prefix || left.startsWith(`${prefix} `);
}

function getCommandHelpText(command, subcommand = '') {
  const key = subcommand ? `${command} ${subcommand}` : command;
  const spec = COMMAND_HELP[key] || COMMAND_HELP[command];
  if (!spec) return getUsageText();
  const commandRows = spec.usageRows || filterRowsByPrefixes(COMMANDS, spec.commandPrefixes);
  const exampleRows = filterRowsByPrefixes(EXAMPLES, spec.examplePrefixes);
  const optionRows = filterRowsByPrefixes(OPTIONS, spec.optionPrefixes);
  const lines = [
    `${BRAND} — ${packageJson.name} ${packageJson.version}`,
    '',
    LABELS.usage,
    ...formatRows(commandRows),
  ];
  if (exampleRows.length > 0) {
    lines.push('', LABELS.examples, ...formatRows(exampleRows));
  }
  if (optionRows.length > 0) {
    lines.push('', LABELS.options, ...formatRows(optionRows));
  }
  return lines.join('\n');
}

// 裸跑（零参数）展示页：品牌 + 名称 + 版本 + 命令列表。
// 仅展示，不执行审计；带任意参数才进入审计/子命令逻辑。
function getBannerText() {
  return [
    BRAND,
    `${packageJson.name} ${packageJson.version}`,
    '',
    '核心常用命令：',
    ...getCommandLines({ interactiveInstall: Boolean(process.pkg), sourceRows: CORE_COMMANDS }),
  ].join('\n');
}

function getUsageText() {
  return [
    `${BRAND} — ${packageJson.name} ${packageJson.version}`,
    '',
    LABELS.usage,
    ...getCommandLines(),
    '',
    LABELS.examples,
    ...getExampleLines(),
    '',
    LABELS.options,
    ...formatRows(OPTIONS),
    '',
    ...getInstallGuideBlock(),
  ].join('\n');
}

// 简化 shell 解析：支持空格分隔与单/双引号保护，不处理反斜杠转义，未闭合引号宽松收尾。
function parseShellLine(line) {
  const args = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  for (const ch of line) {
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
    } else if (inDouble) {
      if (ch === '"') inDouble = false;
      else current += ch;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === ' ' || ch === '\t') {
      if (current) { args.push(current); current = ''; }
    } else {
      current += ch;
    }
  }
  if (current) args.push(current);
  return args;
}

function runInteractiveMode() {
  const readline = require('readline');
  console.log(getBannerText());
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'aiaudit> ' });
    rl.on('SIGINT', () => { console.log(''); rl.close(); });
    rl.on('close', () => { console.log('再见！'); resolve(); });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (trimmed === 'exit' || trimmed === 'quit') { rl.close(); return; }
      if (trimmed) {
        const args = parseShellLine(trimmed);
        if (args.length > 0) {
          // pkg 二进制经自身 execPath 重新拉起时会进入 Node 兼容模式，把首个参数当脚本路径解析，
          // 导致 `Cannot find module ...\<命令>`。需把内置入口快照路径 process.argv[1] 作为首参回传，
          // 让 pkg 执行打包入口而非把命令名当脚本（process.argv[1] 在 pkg 下即入口的快照虚拟路径）。
          spawnSync(process.execPath, [process.argv[1], ...args], { stdio: 'inherit', cwd: process.cwd() });
        }
      }
      rl.prompt();
    });
    rl.prompt();
  });
}

if (require.main === module) {
  main()
    .then((exitCode) => {
      process.exitCode = Number.isInteger(exitCode) ? exitCode : 3;
    })
    .catch((error) => {
      console.error(error && error.stack ? error.stack : error);
      process.exitCode = 3;
    });
}

// 纯函数 / 命令导出，供 TAS 单测（被 require 时不触发上方 CLI main）。
module.exports = {
  resolveAuditExitCode,
  parseShellLine,
  parseArgs,
  commandInit,
  commandDoctor,
  main,
  registerTelemetrySignalHandlers,
  runAudit,
  executeAcceptanceAudit,
  resolveAcceptanceAuditOptions,
  runVerify,
};
