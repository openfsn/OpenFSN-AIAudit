// @aiep unified-local-event-log-plan#feature/fields-search
const { EVENT_FIELD_CATALOG } = require('./EventSchema.js');
const { buildEventStats } = require('./EventStats.js');
const { EventQueryValidationError, QuerySnapshotStorageError, listProjects, searchEvents } = require('./EventQuery.js');

function base(command) {
  return { command: `diagnostics ${command}`, ok: true, complete: true, partial: false, exitCode: 0, errorCode: '' };
}

async function buildDiagnosticsPayload(options = {}) {
  const subcommand = String(options.subcommand || '');
  try {
    if (subcommand === 'fields') return { ...base(subcommand), fields: EVENT_FIELD_CATALOG };
    if (subcommand === 'projects') {
      const result = await listProjects(options);
      return { ...base(subcommand), ...result, category: result.exitCode ? 'environment_error' : 'success' };
    }
    if (subcommand === 'stats') {
      const result = await buildEventStats(options);
      return { ...base(subcommand), ...result, category: result.exitCode ? 'environment_error' : 'success' };
    }
    if (subcommand === 'search') {
      const result = await searchEvents(options);
      return { ...base(subcommand), ...result, category: result.exitCode ? 'environment_error' : 'success' };
    }
    return invalid(subcommand, 'UNKNOWN_DIAGNOSTICS_COMMAND');
  } catch (error) {
    if (error instanceof EventQueryValidationError) return invalid(subcommand, error.code, error.details);
    const errorCode = error instanceof QuerySnapshotStorageError ? error.code : 'EVENT_QUERY_IO_ERROR';
    return {
      ...base(subcommand), ok: false, complete: false, partial: false, exitCode: 3,
      errorCode, category: 'environment_error',
    };
  }
}

function invalid(subcommand, errorCode, details = {}) {
  return {
    ...base(subcommand || 'unknown'), ok: false, complete: false, exitCode: 2,
    errorCode, category: 'usage_error',
    message: diagnosticUsageMessage(subcommand, errorCode, details),
    hint: diagnosticUsageHint(errorCode, details),
  };
}

function diagnosticUsageMessage(subcommand, errorCode, details = {}) {
  if (errorCode === 'INVALID_SELECT_FIELD') return `不可选择字段：${details.invalidField || ''}`;
  if (errorCode === 'INVALID_FILTER_FIELD') return `不可过滤字段：${details.invalidField || ''}`;
  if (errorCode === 'INVALID_FILTER_OPERATOR') {
    return `字段 ${details.field || ''} 不支持 ${details.operator || ''} 操作符`;
  }
  if (errorCode === 'INVALID_FILTER') return 'filter 格式必须为 field:op:value';
  if (errorCode === 'INVALID_LIMIT') return 'limit 必须是 1 到 50 的整数';
  if (errorCode === 'INVALID_DAYS') return 'days 必须是 1 到 30 的整数';
  if (errorCode === 'UNKNOWN_DIAGNOSTICS_COMMAND') return `未知 diagnostics 子命令：${subcommand || ''}`;
  return errorCode;
}

function diagnosticUsageHint(errorCode, details = {}) {
  if (errorCode === 'INVALID_SELECT_FIELD') {
    return {
      select: '仅可选择 selectable=true 的字段；敏感字段只能用于聚合或指纹定位，不输出正文。',
      selectableFields: Array.isArray(details.selectableFields) ? details.selectableFields : [],
      example: 'aiaudit diagnostics search --select timestamp,eventId,command.name,diagnostic.code --json',
    };
  }
  if (errorCode === 'INVALID_FILTER_FIELD') {
    return {
      filter: '仅可过滤 filterable=true 的字段。',
      filterableFields: Array.isArray(details.filterableFields) ? details.filterableFields : [],
      example: 'aiaudit diagnostics search --filter outcome.category:eq:usage_error --json',
    };
  }
  if (errorCode === 'INVALID_FILTER_OPERATOR') {
    return {
      field: details.field || '',
      operators: Array.isArray(details.operators) ? details.operators : [],
      example: `aiaudit diagnostics search --filter ${details.field || 'command.name'}:eq:<value> --json`,
    };
  }
  if (errorCode === 'INVALID_FILTER') return { format: 'field:op:value', example: 'command.name:eq:audit' };
  if (errorCode === 'INVALID_LIMIT') return { range: '1..50' };
  if (errorCode === 'INVALID_DAYS') return { range: '1..30' };
  if (errorCode === 'UNKNOWN_DIAGNOSTICS_COMMAND') return { subcommands: ['fields', 'projects', 'stats', 'search'] };
  return {};
}

module.exports = { buildDiagnosticsPayload };
