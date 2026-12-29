// @aiep unified-local-event-log-plan#feature/event-store
// @aiep unified-local-event-log-plan#feature/safety
const crypto = require('crypto');

const EVENT_SCHEMA_VERSION = 1;
const DEFAULT_MAX_EVENT_BYTES = 64 * 1024;
const EVENT_TYPES = new Set(['started', 'finished']);
const PARSE_STATUSES = new Set(['accepted', 'rejected', 'unknown']);
const OUTCOME_CATEGORIES = new Set([
  'success',
  'findings',
  'usage_error',
  'governance_blocked',
  'environment_error',
  'internal_error',
  'cancelled',
]);
const EVENT_SOURCES = new Set(['user', 'hook', 'ci', 'test']);

function field(path, type, operators = [], options = {}) {
  return Object.freeze({
    path,
    type,
    operators: Object.freeze([...operators]),
    selectable: options.selectable !== false,
    sensitive: options.sensitive === true,
    public: options.public !== false,
  });
}

const EVENT_FIELD_DESCRIPTORS = Object.freeze([
  field('schemaVersion', 'integer', ['eq', 'in', 'gte', 'lte']),
  field('eventId', 'string', ['eq', 'in', 'prefix']),
  field('invocationId', 'string', ['eq', 'in', 'prefix']),
  field('eventType', 'enum', ['eq', 'in']),
  field('timestamp', 'datetime', ['eq', 'in', 'gte', 'lte']),
  field('project.id', 'string', ['eq', 'in', 'prefix']),
  field('project.name', 'string', ['eq', 'in', 'prefix']),
  field('command.name', 'string', ['eq', 'in', 'prefix']),
  field('command.subcommand', 'string', ['eq', 'in', 'prefix']),
  field('command.phase', 'string', ['eq', 'in', 'prefix']),
  field('command.optionNames', 'string[]', ['eq', 'in']),
  field('runtime.aiauditVersion', 'string', ['eq', 'in', 'prefix']),
  field('runtime.node', 'string', ['eq', 'in', 'prefix']),
  field('runtime.platform', 'string', ['eq', 'in']),
  field('runtime.arch', 'string', ['eq', 'in']),
  field('runtime.packaged', 'boolean', ['eq', 'in']),
  field('source', 'enum', ['eq', 'in']),
  field('parseStatus', 'enum', ['eq', 'in']),
  field('outcome.category', 'enum', ['eq', 'in']),
  field('outcome.exitCode', 'integer', ['eq', 'in', 'gte', 'lte']),
  field('performance.durationMs', 'number', ['eq', 'in', 'gte', 'lte']),
  field('performance.phases', 'object', [], { selectable: false }),
  field('performance.rules', 'object[]', [], { selectable: false }),
  field('performance.rules[].ruleId', 'string', [], { public: false }),
  field('performance.rules[].durationMs', 'number', [], { public: false }),
  field('performance.rules[].status', 'string', [], { public: false }),
  field('performance.rules[].skipReasonCode', 'string', [], { public: false }),
  field('diagnostic.code', 'string', ['eq', 'in', 'prefix']),
  field('diagnostic.messagePreview', 'string', [], { selectable: false, sensitive: true }),
  field('diagnostic.fingerprint', 'sha256', ['eq', 'in', 'prefix']),
  field('output.totalChars', 'integer', ['eq', 'in', 'gte', 'lte']),
  field('output.outChars', 'integer', ['eq', 'in', 'gte', 'lte']),
  field('output.errChars', 'integer', ['eq', 'in', 'gte', 'lte']),
  field('output.estimatedTokens', 'integer', ['eq', 'in', 'gte', 'lte']),
  field('output.largeOutput', 'boolean', ['eq', 'in']),
  field('output.outputKind', 'enum', ['eq', 'in']),
  field('output.truncated', 'boolean', ['eq', 'in']),
  field('output.budgetApplied', 'integer', ['eq', 'in', 'gte', 'lte']),
]);

const EVENT_FIELD_CATALOG = Object.freeze(EVENT_FIELD_DESCRIPTORS
  .filter((descriptor) => descriptor.public)
  .map((descriptor) => Object.freeze({
    field: descriptor.path,
    type: descriptor.type,
    filterable: descriptor.operators.length > 0,
    operators: descriptor.operators,
    selectable: descriptor.selectable,
    sensitive: descriptor.sensitive,
  })));

const ALLOWED_FIELDS_BY_PATH = new Map();
for (const descriptor of EVENT_FIELD_DESCRIPTORS) {
  const parts = descriptor.path.replaceAll('[]', '').split('.');
  for (let index = 0; index < parts.length; index += 1) {
    const parent = parts.slice(0, index).join('.');
    if (!ALLOWED_FIELDS_BY_PATH.has(parent)) ALLOWED_FIELDS_BY_PATH.set(parent, new Set());
    ALLOWED_FIELDS_BY_PATH.get(parent).add(parts[index]);
  }
}
const TOP_LEVEL_FIELDS = ALLOWED_FIELDS_BY_PATH.get('');

function allowedFields(path) {
  return ALLOWED_FIELDS_BY_PATH.get(path) || new Set();
}
const SECRET_VALUE = '[REDACTED]';
const PATH_VALUE = '[PATH]';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RFC3339_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const OUTPUT_KINDS = new Set(['none', 'out', 'err', 'mixed']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function truncate(value, maxChars) {
  const text = String(value ?? '');
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 15))}...(truncated)`;
}

function looksLikeCredentialValue(value) {
  const text = String(value || '');
  if (text.length < 8) return false;
  if (/^(?:usage|policy|rotation)(?:$|[-_])/i.test(text)) return false;
  return /^[A-Za-z]+$/.test(text) || /[0-9._~+/=-]/.test(text);
}

function findSecretValueStart(text) {
  let earliest = -1;
  const consider = (index) => {
    if (index >= 0 && (earliest < 0 || index < earliest)) earliest = index;
  };

  consider(text.toUpperCase().indexOf('-----BEGIN'));
  const directSecret = /sk-[A-Za-z0-9_-]{8,}/i.exec(text);
  if (directSecret) consider(directSecret.index);

  const explicitPrefixes = [
    /(^|[\s("'`])--(?:api[-_]?key|access[-_]?token|private[-_]?key|token|password|secret|credentials?)(?:\s*[:=]\s*|\s+)/i,
    /\b[A-Za-z][A-Za-z0-9_]*_(?:API_KEY|ACCESS_TOKEN|PRIVATE_KEY|TOKEN|PASSWORD|SECRET|CREDENTIALS?)(?:\s*[:=]\s*|\s+)/i,
    /\b(?:token|api(?:\s+|[-_])?key|access(?:\s+|[-_])?token|private(?:\s+|[-_])?key|secret|password|credentials?|authorization)\s*[:=]\s*/i,
    /\bauthorization\s+(?:bearer|basic|digest|negotiate)\s+/i,
  ];
  for (const pattern of explicitPrefixes) {
    const match = pattern.exec(text);
    if (!match) continue;
    const valueStart = match.index + match[0].length;
    const remaining = text.slice(valueStart);
    if (!remaining || remaining.startsWith(SECRET_VALUE)) continue;
    consider(valueStart);
  }

  const bareLabel = /\b(token|api(?:\s+|[-_])?key|access(?:\s+|[-_])?token|private(?:\s+|[-_])?key|secret|password|credentials?)\s+([^,\s;]+)/i.exec(text);
  if (bareLabel && !bareLabel[2].startsWith(SECRET_VALUE) && looksLikeCredentialValue(bareLabel[2])) {
    consider(bareLabel.index + bareLabel[0].length - bareLabel[2].length);
  }
  return earliest;
}

function redactSecretText(value) {
  const text = String(value ?? '');
  const valueStart = findSecretValueStart(text);
  return valueStart < 0 ? text : `${text.slice(0, valueStart)}${SECRET_VALUE}`;
}

function sanitizeText(value, maxChars) {
  let text = redactSecretText(truncate(value, maxChars));
  text = text.replace(/\bfile:\/\/\/[^\s"'`;,)]*/gi, PATH_VALUE);
  text = text.replace(/\\\\[^\s"'`;,]+\\[^\s"'`;,]+/g, PATH_VALUE);
  text = text.replace(/\b[A-Za-z]:[\\/][^\s"'`;,)]*/g, PATH_VALUE);
  text = text.replace(/(^|[\s("'=])\/(?!\/)[^\s"'`;,)]*/g, (_match, prefix) => `${prefix}${PATH_VALUE}`);
  return text;
}

function sanitizeOptionNames(values) {
  if (!Array.isArray(values)) return [];
  const result = [];
  for (const raw of values.slice(0, 40)) {
    const name = String(raw ?? '').split('=', 1)[0];
    if (!/^-{1,2}[A-Za-z][A-Za-z0-9_-]*$/.test(name)) continue;
    result.push(truncate(name, 64));
  }
  return result;
}

function normalizeDate(value) {
  const date = value instanceof Date ? value : new Date(value || Date.now());
  return Number.isFinite(date.getTime()) ? date : new Date();
}

function normalizeRuntime(runtime) {
  const input = isPlainObject(runtime) ? runtime : {};
  return {
    aiauditVersion: sanitizeText(input.aiauditVersion || '', 32),
    node: sanitizeText(input.node || process.version, 32),
    platform: sanitizeText(input.platform || process.platform, 24),
    arch: sanitizeText(input.arch || process.arch, 24),
    packaged: input.packaged === true,
  };
}

function normalizePerformance(performance) {
  const input = isPlainObject(performance) ? performance : {};
  const phases = {};
  if (isPlainObject(input.phases)) {
    for (const [rawName, rawDuration] of Object.entries(input.phases).slice(0, 20)) {
      const duration = Number(rawDuration);
      if (!Number.isFinite(duration) || duration < 0) continue;
      phases[sanitizeText(rawName, 64)] = duration;
    }
  }
  const rules = [];
  if (Array.isArray(input.rules)) {
    for (const rawRule of input.rules.slice(0, 200)) {
      if (!isPlainObject(rawRule)) continue;
      const duration = Number(rawRule.durationMs);
      rules.push({
        ruleId: sanitizeText(rawRule.ruleId || '', 96),
        durationMs: Number.isFinite(duration) && duration >= 0 ? duration : 0,
        status: sanitizeText(rawRule.status || '', 32),
        skipReasonCode: sanitizeText(rawRule.skipReasonCode || '', 96),
      });
    }
  }
  const duration = Number(input.durationMs);
  return {
    durationMs: Number.isFinite(duration) && duration >= 0 ? duration : 0,
    phases,
    rules,
  };
}

function normalizeNonNegativeInteger(value, fallback = 0) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : fallback;
}

function resolveOutputKind(outChars, errChars) {
  if (outChars > 0 && errChars > 0) return 'mixed';
  if (outChars > 0) return 'out';
  if (errChars > 0) return 'err';
  return 'none';
}

function normalizeOutput(output) {
  const input = isPlainObject(output) ? output : null;
  if (!input) return null;
  const hasRecognizedField = [
    'totalChars',
    'outChars',
    'errChars',
    'estimatedTokens',
    'largeOutput',
    'outputKind',
    'truncated',
    'budgetApplied',
  ].some((key) => Object.hasOwn(input, key));
  if (!hasRecognizedField) return null;
  const outChars = normalizeNonNegativeInteger(input.outChars);
  const errChars = normalizeNonNegativeInteger(input.errChars);
  return {
    totalChars: outChars + errChars,
    outChars,
    errChars,
    estimatedTokens: normalizeNonNegativeInteger(input.estimatedTokens),
    largeOutput: input.largeOutput === true,
    outputKind: OUTPUT_KINDS.has(String(input.outputKind || ''))
      ? String(input.outputKind)
      : resolveOutputKind(outChars, errChars),
    truncated: input.truncated === true,
    budgetApplied: normalizeNonNegativeInteger(input.budgetApplied),
  };
}

function normalizeDiagnostic(diagnostic) {
  const input = isPlainObject(diagnostic) ? diagnostic : {};
  const code = sanitizeText(input.code || '', 96);
  const messagePreview = sanitizeText(input.messagePreview || '', 500);
  const supplied = String(input.fingerprint || '').toLowerCase();
  const fingerprint = SHA256_PATTERN.test(supplied)
    ? supplied
    : (code || messagePreview
      ? crypto.createHash('sha256').update(`${code}\n${messagePreview}`).digest('hex')
      : '');
  return { code, messagePreview, fingerprint };
}

function prepareEvent(event = {}, options = {}) {
  const input = isPlainObject(event) ? event : {};
  const projectInput = isPlainObject(options.project) ? options.project : (isPlainObject(input.project) ? input.project : {});
  const commandInput = isPlainObject(input.command) ? input.command : {};
  const now = normalizeDate(options.now);
  const prepared = {
    schemaVersion: input.schemaVersion ?? EVENT_SCHEMA_VERSION,
    eventId: input.eventId || crypto.randomUUID(),
    invocationId: input.invocationId || crypto.randomUUID(),
    eventType: sanitizeText(input.eventType || 'started', 16),
    timestamp: input.timestamp || now.toISOString(),
    project: {
      id: sanitizeText(projectInput.id || '', 96),
      name: sanitizeText(projectInput.name || '', 80),
    },
    command: {
      name: sanitizeText(commandInput.name || '', 64),
      subcommand: sanitizeText(commandInput.subcommand || '', 64),
      phase: sanitizeText(commandInput.phase || '', 64),
      optionNames: sanitizeOptionNames(commandInput.optionNames),
    },
    runtime: normalizeRuntime(input.runtime),
    source: sanitizeText(input.source || 'user', 16),
  };
  if (prepared.eventType === 'finished') {
    prepared.parseStatus = sanitizeText(input.parseStatus || 'unknown', 16);
    const outcome = isPlainObject(input.outcome) ? input.outcome : {};
    prepared.outcome = {
      category: sanitizeText(outcome.category || '', 32),
      exitCode: Number.isInteger(Number(outcome.exitCode)) ? Number(outcome.exitCode) : 0,
    };
    prepared.performance = normalizePerformance(input.performance);
    prepared.diagnostic = normalizeDiagnostic(input.diagnostic);
    const output = normalizeOutput(input.output);
    if (output) prepared.output = output;
  }
  return prepared;
}

function addUnknownFieldErrors(value, allowed, prefix, errors) {
  if (!isPlainObject(value)) return;
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) errors.push(`${prefix}.${key}: forbidden-field`);
  }
}

function isBoundedString(value, maxChars, { allowEmpty = true } = {}) {
  return typeof value === 'string' && value.length <= maxChars && (allowEmpty || value.length > 0);
}

function containsUnsafeText(value) {
  if (typeof value === 'string') {
    const bounded = value.slice(0, 500);
    if (redactSecretText(bounded) !== bounded) return true;
    if (/\bfile:\/\/\/[^\s"'`;,)]*/i.test(value)) return true;
    if (/\\\\[^\s]+\\[^\s]+/.test(value) || /\b[A-Za-z]:[\\/]/.test(value)) return true;
    if (/(^|[\s("'=])\/(?!\/)[^\s]+/.test(value)) return true;
    return false;
  }
  if (Array.isArray(value)) return value.some(containsUnsafeText);
  if (isPlainObject(value)) return Object.values(value).some(containsUnsafeText);
  return false;
}

function validateEvent(event, options = {}) {
  const errors = [];
  const maxBytes = Number(options.maxEventBytes) > 0 ? Number(options.maxEventBytes) : DEFAULT_MAX_EVENT_BYTES;
  if (!isPlainObject(event)) return { ok: false, errors: ['event: object-required'] };
  addUnknownFieldErrors(event, TOP_LEVEL_FIELDS, 'event', errors);
  if (event.schemaVersion !== EVENT_SCHEMA_VERSION) errors.push('schemaVersion: unsupported');
  if (!UUID_PATTERN.test(String(event.eventId || ''))) errors.push('eventId: uuid-required');
  if (!UUID_PATTERN.test(String(event.invocationId || ''))) errors.push('invocationId: uuid-required');
  if (!EVENT_TYPES.has(event.eventType)) errors.push('eventType: invalid');
  if (!RFC3339_PATTERN.test(String(event.timestamp || '')) || !Number.isFinite(Date.parse(event.timestamp))) {
    errors.push('timestamp: rfc3339-required');
  }

  addUnknownFieldErrors(event.project, allowedFields('project'), 'project', errors);
  if (!isPlainObject(event.project)) errors.push('project: object-required');
  else {
    if (!isBoundedString(event.project.id, 96, { allowEmpty: false })) errors.push('project.id: invalid');
    if (!isBoundedString(event.project.name, 80, { allowEmpty: false })) errors.push('project.name: invalid');
  }

  addUnknownFieldErrors(event.command, allowedFields('command'), 'command', errors);
  if (!isPlainObject(event.command)) errors.push('command: object-required');
  else {
    if (!isBoundedString(event.command.name, 64, { allowEmpty: false })) errors.push('command.name: invalid');
    for (const key of ['subcommand', 'phase']) {
      if (!isBoundedString(event.command[key], 64)) errors.push(`command.${key}: invalid`);
    }
    if (!Array.isArray(event.command.optionNames) || event.command.optionNames.length > 40) {
      errors.push('command.optionNames: invalid');
    } else if (event.command.optionNames.some((item) => !isBoundedString(item, 64) || !/^-{1,2}[A-Za-z][A-Za-z0-9_-]*$/.test(item))) {
      errors.push('command.optionNames: option-name-required');
    }
  }

  addUnknownFieldErrors(event.runtime, allowedFields('runtime'), 'runtime', errors);
  if (!isPlainObject(event.runtime)) errors.push('runtime: object-required');
  else {
    for (const [key, max] of [['aiauditVersion', 32], ['node', 32], ['platform', 24], ['arch', 24]]) {
      if (!isBoundedString(event.runtime[key], max)) errors.push(`runtime.${key}: invalid`);
    }
    if (typeof event.runtime.packaged !== 'boolean') errors.push('runtime.packaged: boolean-required');
  }
  if (!EVENT_SOURCES.has(event.source)) errors.push('source: invalid');

  if (event.eventType === 'finished') validateFinishedFields(event, errors);
  if (
    event.eventType === 'started'
    && ['parseStatus', 'outcome', 'performance', 'diagnostic', 'output'].some((field) => Object.hasOwn(event, field))
  ) {
    errors.push('started: finished-fields-forbidden');
  }
  if (containsUnsafeText(event)) errors.push('event: unsafe-text');
  if (Buffer.byteLength(JSON.stringify(event), 'utf8') > maxBytes) errors.push('event: max-bytes-exceeded');
  return { ok: errors.length === 0, errors };
}

function validateFinishedFields(event, errors) {
  if (!PARSE_STATUSES.has(event.parseStatus)) errors.push('parseStatus: invalid');
  addUnknownFieldErrors(event.outcome, allowedFields('outcome'), 'outcome', errors);
  if (!isPlainObject(event.outcome)) errors.push('outcome: object-required');
  else {
    if (!OUTCOME_CATEGORIES.has(event.outcome.category)) errors.push('outcome.category: invalid');
    if (!Number.isInteger(event.outcome.exitCode)) errors.push('outcome.exitCode: integer-required');
  }

  addUnknownFieldErrors(event.performance, allowedFields('performance'), 'performance', errors);
  if (!isPlainObject(event.performance)) errors.push('performance: object-required');
  else {
    if (!Number.isFinite(event.performance.durationMs) || event.performance.durationMs < 0) errors.push('performance.durationMs: invalid');
    if (!isPlainObject(event.performance.phases) || Object.keys(event.performance.phases).length > 20) errors.push('performance.phases: invalid');
    else if (Object.entries(event.performance.phases).some(([name, ms]) => !isBoundedString(name, 64, { allowEmpty: false }) || !Number.isFinite(ms) || ms < 0)) errors.push('performance.phases: invalid-entry');
    if (!Array.isArray(event.performance.rules) || event.performance.rules.length > 200) errors.push('performance.rules: invalid');
    else if (event.performance.rules.some((rule) => !isValidRuleTiming(rule))) errors.push('performance.rules: invalid-entry');
  }

  addUnknownFieldErrors(event.diagnostic, allowedFields('diagnostic'), 'diagnostic', errors);
  if (!isPlainObject(event.diagnostic)) errors.push('diagnostic: object-required');
  else {
    if (!isBoundedString(event.diagnostic.code, 96)) errors.push('diagnostic.code: invalid');
    if (!isBoundedString(event.diagnostic.messagePreview, 500)) errors.push('diagnostic.messagePreview: invalid');
    if (event.diagnostic.fingerprint !== '' && !SHA256_PATTERN.test(event.diagnostic.fingerprint)) errors.push('diagnostic.fingerprint: sha256-required');
  }

  if (Object.hasOwn(event, 'output')) {
    addUnknownFieldErrors(event.output, allowedFields('output'), 'output', errors);
    if (!isPlainObject(event.output)) errors.push('output: object-required');
    else {
      if (!Number.isInteger(event.output.totalChars) || event.output.totalChars < 0) errors.push('output.totalChars: integer-required');
      if (!Number.isInteger(event.output.outChars) || event.output.outChars < 0) errors.push('output.outChars: integer-required');
      if (!Number.isInteger(event.output.errChars) || event.output.errChars < 0) errors.push('output.errChars: integer-required');
      if (!Number.isInteger(event.output.estimatedTokens) || event.output.estimatedTokens < 0) errors.push('output.estimatedTokens: integer-required');
      if (typeof event.output.largeOutput !== 'boolean') errors.push('output.largeOutput: boolean-required');
      if (!OUTPUT_KINDS.has(event.output.outputKind)) errors.push('output.outputKind: invalid');
      if (typeof event.output.truncated !== 'boolean') errors.push('output.truncated: boolean-required');
      if (!Number.isInteger(event.output.budgetApplied) || event.output.budgetApplied < 0) errors.push('output.budgetApplied: integer-required');
      if (event.output.totalChars !== event.output.outChars + event.output.errChars) errors.push('output.totalChars: inconsistent');
      if (event.output.outputKind !== resolveOutputKind(event.output.outChars, event.output.errChars)) {
        errors.push('output.outputKind: inconsistent');
      }
    }
  }
}

function isValidRuleTiming(rule) {
  if (!isPlainObject(rule)) return false;
  return Object.keys(rule).every((key) => allowedFields('performance.rules').has(key))
    && isBoundedString(rule.ruleId, 96, { allowEmpty: false })
    && Number.isFinite(rule.durationMs)
    && rule.durationMs >= 0
    && isBoundedString(rule.status, 32, { allowEmpty: false })
    && isBoundedString(rule.skipReasonCode, 96);
}

module.exports = {
  DEFAULT_MAX_EVENT_BYTES,
  EVENT_SCHEMA_VERSION,
  EVENT_FIELD_CATALOG,
  EVENT_FIELD_DESCRIPTORS,
  EVENT_SOURCES,
  EVENT_TYPES,
  OUTCOME_CATEGORIES,
  PARSE_STATUSES,
  prepareEvent,
  sanitizeText,
  validateEvent,
};
