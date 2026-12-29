// @aiep unified-local-event-log-plan#feature/lifecycle
// @aiep unified-local-event-log-plan#feature/legacy-removal
const crypto = require('crypto');
const { appendEvent } = require('./ProjectEventStore.js');

const COMMAND_NAMES = new Set([
  'acceptance',
  'audit',
  'config',
  'diagnostics',
  'doc',
  'doctor',
  'explain',
  'gate',
  'help',
  'hierarchy',
  'init',
  'install',
  'overview',
  'report',
  'unknown',
  'verify',
  'version',
]);

const SUBCOMMAND_NAMES = new Map([
  ['acceptance', new Set(['run'])],
  ['config', new Set(['allow-root', 'explain'])],
  ['doc', new Set([
    'archive', 'close', 'closeout', 'create', 'diagnose', 'list', 'refresh-proofs',
    'repair-index', 'adopt-history', 'search', 'show', 'split-section', 'stage-closeout', 'task-init', 'update',
  ])],
  ['diagnostics', new Set(['fields', 'projects', 'search', 'stats'])],
  ['gate', new Set(['commit-msg', 'install', 'pre-commit', 'status'])],
  ['verify', new Set(['plan'])],
]);

const OPTION_NAMES = new Set([
  '--action', '--add', '--answers-file', '--apply', '--audit-all', '--audit-root',
  '--baseline', '--command-id', '--commit-msg', '--commit-msg-file', '--config',
  '--content', '--covers', '--cursor', '--days', '--dry-run', '--errors-only', '--exit-code', '--fast',
  '--field', '--file', '--filter', '--for-agent', '--format', '--from-line', '--full', '--git',
  '--global', '--help', '--json', '--latest', '--limit', '--manifest', '--new-only',
  '--new-section', '--offset', '--only', '--out', '--preview', '--preview-hash',
  '--project', '--proof', '--query', '--quiet', '--reason', '--record-id', '--refresh-proof',
  '--replace-latest', '--repo-root', '--reviewed', '--scope', '--section', '--session',
  '--select', '--skip-execution-hash', '--summary', '--template', '--title', '--upgrade', '--value',
  '--value-file', '--version', '--with-gates', '-h', '-v',
]);

const SOURCES = new Set(['user', 'hook', 'ci', 'test']);
const DEFAULT_DIAGNOSTICS_TOKEN_OUTPUT_MIN_CHARS = 500;

function resolveCommandName(rawArgs, options = {}) {
  if (options.help && !options.commandExplicit) return 'help';
  if (options.version && !options.commandExplicit) return 'version';
  if (!Array.isArray(rawArgs) || rawArgs.length === 0) return 'overview';
  if (options.error && !options.commandExplicit && !String(rawArgs[0] || '').startsWith('-')) return 'unknown';
  const candidate = String(options.command || '');
  return COMMAND_NAMES.has(candidate) ? candidate : 'unknown';
}

function resolveSubcommand(command, options = {}) {
  const candidate = String(options.subcommand || '');
  const allowed = SUBCOMMAND_NAMES.get(command);
  return allowed && allowed.has(candidate) ? candidate : '';
}

function collectOptionNames(rawArgs) {
  const names = [];
  const seen = new Set();
  for (const value of Array.isArray(rawArgs) ? rawArgs : []) {
    const name = String(value || '').split('=', 1)[0];
    if (!OPTION_NAMES.has(name) || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
    if (names.length === 40) break;
  }
  return names;
}

function resolveCommandSource(options = {}, env = process.env) {
  const explicit = String(env.AIAUDIT_EVENT_SOURCE || '').trim().toLowerCase();
  if (SOURCES.has(explicit)) return explicit;
  if (options.command === 'gate' && ['pre-commit', 'commit-msg'].includes(options.subcommand)) return 'hook';
  if (String(env.CI || '').trim() && String(env.CI).trim() !== '0') return 'ci';
  if (env.OFSL_AUDIT_TEST_MODE === '1' || env.NODE_ENV === 'test') return 'test';
  return 'user';
}

function classifyOutcome(input = {}) {
  if (input.cancelled) return 'cancelled';
  if (input.parseStatus === 'rejected' || input.usageError) return 'usage_error';
  if (input.governanceBlocked) return 'governance_blocked';
  const exitCode = Number(input.exitCode);
  if (exitCode === 0) return 'success';
  if (exitCode === 1) return 'findings';
  if (exitCode === 3) return 'internal_error';
  return 'environment_error';
}

function normalizeExitCode(value, fallback = 0) {
  const number = Number(value);
  return Number.isInteger(number) ? number : fallback;
}

function normalizeNonNegativeInteger(value, fallback = 0) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : fallback;
}

function normalizeTokenOutputMinChars(value, fallback = DEFAULT_DIAGNOSTICS_TOKEN_OUTPUT_MIN_CHARS) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function resolveOutputKind(outChars, errChars) {
  if (outChars > 0 && errChars > 0) return 'mixed';
  if (outChars > 0) return 'out';
  if (errChars > 0) return 'err';
  return 'none';
}

function estimateOutputTokens(totalChars) {
  return totalChars > 0 ? Math.max(1, Math.ceil(totalChars / 4)) : 0;
}

function buildCommandOutputSummary(measurement = {}, options = {}) {
  const outChars = normalizeNonNegativeInteger(measurement.outChars);
  const errChars = normalizeNonNegativeInteger(measurement.errChars);
  const totalChars = outChars + errChars;
  const threshold = normalizeTokenOutputMinChars(
    options.tokenOutputMinChars ?? measurement.tokenOutputMinChars,
  );
  if (totalChars < threshold) return null;
  return {
    totalChars,
    outChars,
    errChars,
    estimatedTokens: estimateOutputTokens(totalChars),
    largeOutput: true,
    outputKind: resolveOutputKind(outChars, errChars),
    truncated: measurement.truncated === true,
    budgetApplied: normalizeNonNegativeInteger(measurement.budgetApplied),
  };
}

function createCommandTelemetry(init = {}) {
  const rawArgs = Array.isArray(init.rawArgs) ? init.rawArgs.slice() : [];
  const options = init.options || {};
  const env = init.env || process.env;
  const repoRoot = init.repoRoot || process.cwd();
  const clock = typeof init.clock === 'function' ? init.clock : Date.now;
  const commandName = resolveCommandName(rawArgs, options);
  const command = {
    name: commandName,
    subcommand: resolveSubcommand(commandName, options),
    phase: '',
    optionNames: collectOptionNames(rawArgs),
  };
  const runtime = {
    aiauditVersion: init.runtime?.aiauditVersion || '',
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    packaged: init.runtime?.packaged === true,
  };
  const source = resolveCommandSource(options, env);
  const invocationId = init.invocationId || crypto.randomUUID();
  const startMs = clock();
  const phases = new Map();
  const openPhases = new Map();
  const rules = [];
  const writeFailures = [];
  let started = false;
  let finished = false;

  function recordWriteFailure(eventType, result) {
    const errorCode = String(result?.errorCode || result?.reason || 'event-log-write-failed');
    writeFailures.push({ eventType, errorCode });
    if (init.warn !== false) console.warn(`AIAUDIT_EVENT_LOG_WRITE_FAILED: ${eventType}:${errorCode}`);
    return errorCode;
  }

  function append(event) {
    return appendEvent(event, { repoRoot, env });
  }

  function start() {
    if (started) return { ok: false, duplicate: true, errorCode: 'started-already-recorded' };
    started = true;
    const result = append({
      invocationId,
      eventType: 'started',
      command,
      runtime,
      source,
    });
    if (result.ok) return result;
    if (result.skipped) return result;
    return { ...result, errorCode: recordWriteFailure('started', result) };
  }

  function phaseStart(name) {
    const phase = String(name || '');
    if (!phase || openPhases.has(phase) || phases.size >= 20) return;
    openPhases.set(phase, clock());
  }

  function phaseEnd(name) {
    const phase = String(name || '');
    const openedAt = openPhases.get(phase);
    if (!Number.isFinite(openedAt)) return;
    const elapsed = Math.max(0, clock() - openedAt);
    phases.set(phase, (phases.get(phase) || 0) + elapsed);
    openPhases.delete(phase);
  }

  function recordRule(row = {}) {
    if (rules.length >= 200) return;
    rules.push({
      ruleId: String(row.ruleId || ''),
      durationMs: Math.max(0, Number(row.durationMs) || 0),
      status: String(row.status || 'unknown'),
      skipReasonCode: String(row.skipReasonCode || ''),
    });
  }

  function finish(result = {}) {
    const businessExitCode = normalizeExitCode(result.exitCode, 0);
    if (finished) return { ok: false, duplicate: true, businessExitCode };
    finished = true;
    for (const phase of [...openPhases.keys()]) phaseEnd(phase);
    const parseStatus = result.parseStatus || (options.error ? 'rejected' : 'accepted');
    const category = result.category || classifyOutcome({
      ...result,
      command: command.name,
      exitCode: businessExitCode,
      parseStatus,
    });
    const output = buildCommandOutputSummary(result.output, {
      tokenOutputMinChars: result.tokenOutputMinChars,
    });
    const event = {
      invocationId,
      eventType: 'finished',
      command,
      runtime,
      source,
      parseStatus,
      outcome: { category, exitCode: businessExitCode },
      performance: {
        durationMs: Math.max(0, clock() - startMs),
        phases: Object.fromEntries(phases),
        rules,
      },
      diagnostic: result.diagnostic || {
        code: result.code || '',
        messagePreview: result.messagePreview || result.error?.message || '',
      },
    };
    if (output) event.output = output;
    const appendResult = append(event);
    if (appendResult.ok) return { ...appendResult, businessExitCode };
    if (appendResult.skipped) return { ...appendResult, businessExitCode };
    return {
      ...appendResult,
      businessExitCode,
      errorCode: recordWriteFailure('finished', appendResult),
    };
  }

  function cancel(signal) {
    const normalizedSignal = signal === 'SIGTERM' ? 'SIGTERM' : 'SIGINT';
    const exitCode = normalizedSignal === 'SIGTERM' ? 143 : 130;
    return finish({
      exitCode,
      parseStatus: options.error ? 'rejected' : 'accepted',
      cancelled: true,
      diagnostic: { code: normalizedSignal, messagePreview: `命令收到 ${normalizedSignal}` },
    });
  }

  return {
    cancel,
    diagnostics: () => ({ writeFailures: writeFailures.map((item) => ({ ...item })) }),
    finish,
    invocationId,
    phaseEnd,
    phaseStart,
    recordRule,
    start,
  };
}

module.exports = {
  DEFAULT_DIAGNOSTICS_TOKEN_OUTPUT_MIN_CHARS,
  buildCommandOutputSummary,
  classifyOutcome,
  collectOptionNames,
  createCommandTelemetry,
  normalizeTokenOutputMinChars,
  resolveCommandSource,
};
