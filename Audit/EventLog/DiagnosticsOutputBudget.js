// @aiep diagnostics-output-budget-plan#feature/output-budget
// @aiep diagnostics-output-budget-plan#feature/json-truncation
// @aiep diagnostics-output-budget-plan#feature/projects-pagination
// @aiep diagnostics-output-budget-plan#feature/search-safe-fields
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DIAGNOSTICS_JSON_STDOUT_LIMIT_BYTES = 20 * 1024;
const DIAGNOSTICS_TEXT_STDOUT_TARGET_BYTES = 4 * 1024;

function prepareDiagnosticsPayloadForOutput(payload = {}, options = {}) {
  if (options.out && payload.ok !== false) return writeDiagnosticsExportSummary(payload, options);
  if (!options.json) return payload;
  return applyDiagnosticsJsonBudget(payload, DIAGNOSTICS_JSON_STDOUT_LIMIT_BYTES);
}

function serializeDiagnosticsJsonPayload(payload) {
  return `${JSON.stringify(payload)}\n`;
}

function formatDiagnosticsTextPayload(payload = {}) {
  const lines = [];
  const command = String(payload.command || 'diagnostics');
  lines.push(`${command}: ${payload.ok === false ? '失败' : (payload.exported ? '已导出' : '成功')}`);
  lines.push(`exitCode: ${Number.isInteger(payload.exitCode) ? payload.exitCode : 0}`);
  if (payload.errorCode) lines.push(`errorCode: ${payload.errorCode}`);
  if (payload.exported) {
    lines.push(`out: ${payload.out || ''}`);
    lines.push(`recordCount: ${Number.isSafeInteger(payload.recordCount) ? payload.recordCount : 0}`);
    lines.push(`bytes: ${Number.isSafeInteger(payload.bytes) ? payload.bytes : 0}`);
    lines.push(`sha256: ${payload.sha256 || ''}`);
  } else if (command === 'diagnostics projects') {
    lines.push(`projects: ${Array.isArray(payload.projects) ? payload.projects.length : 0}/${Number.isSafeInteger(payload.totalProjects) ? payload.totalProjects : 0}`);
    lines.push(`sort: ${payload.query?.sort || 'recent-activity-event-count'}`);
  } else if (command === 'diagnostics search') {
    lines.push(`items: ${Array.isArray(payload.items) ? payload.items.length : 0}`);
    lines.push(`limit: ${Number.isSafeInteger(payload.query?.limit) ? payload.query.limit : 10}`);
    const selected = Array.isArray(payload.query?.select) ? payload.query.select.join(',') : '';
    if (selected) lines.push(`select: ${selected}`);
  } else if (command === 'diagnostics stats') {
    const totals = payload.stats?.totals || {};
    lines.push(`started: ${Number.isSafeInteger(totals.started) ? totals.started : 0}`);
    lines.push(`finished: ${Number.isSafeInteger(totals.finished) ? totals.finished : 0}`);
    lines.push(`incomplete: ${Number.isSafeInteger(totals.incomplete) ? totals.incomplete : 0}`);
    const largeOutput = payload.stats?.largeOutput || {};
    if (Number.isSafeInteger(largeOutput.count)) lines.push(`largeOutput: ${largeOutput.count}`);
  } else if (command === 'diagnostics fields') {
    const fields = Array.isArray(payload.fields) ? payload.fields : [];
    lines.push(`fields: ${fields.length}`);
    lines.push(`selectable: ${fields.filter((item) => item?.selectable).length}`);
    lines.push(`filterable: ${fields.filter((item) => item?.filterable).length}`);
  }
  if (payload.partial) lines.push('partial: true');
  if (payload.nextCursor) lines.push(`nextCursor: ${payload.nextCursor}`);
  lines.push(`limitApplied: ${DIAGNOSTICS_TEXT_STDOUT_TARGET_BYTES}`);
  let text = `${lines.join('\n')}\n`;
  if (Buffer.byteLength(text, 'utf8') <= DIAGNOSTICS_TEXT_STDOUT_TARGET_BYTES) return text;
  const trimmed = [
    `${command}: ${payload.ok === false ? '失败' : '成功'}`,
    `exitCode: ${Number.isInteger(payload.exitCode) ? payload.exitCode : 0}`,
    'truncated: true',
    `limitApplied: ${DIAGNOSTICS_TEXT_STDOUT_TARGET_BYTES}`,
    'next: 使用 --json 精确读取，或使用 --out <path> 导出完整结果。',
  ];
  return `${trimmed.join('\n')}\n`;
}

function writeDiagnosticsExportSummary(payload, options) {
  try {
    const outPath = path.isAbsolute(options.out) ? path.resolve(options.out) : path.resolve(process.cwd(), options.out);
    const text = `${JSON.stringify(payload, null, 2)}\n`;
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, text, 'utf8');
    const bytes = Buffer.byteLength(text, 'utf8');
    const summary = {
      command: payload.command || 'diagnostics',
      ok: payload.ok !== false,
      complete: payload.complete !== false,
      partial: payload.partial === true,
      exitCode: Number.isInteger(payload.exitCode) ? payload.exitCode : 0,
      errorCode: payload.errorCode || '',
      category: payload.category || '',
      exported: true,
      out: displayOutPath(outPath),
      recordCount: countDiagnosticsRecords(payload),
      bytes,
      sha256: `sha256:${crypto.createHash('sha256').update(text, 'utf8').digest('hex')}`,
      truncated: false,
      outputBytes: 0,
      limitApplied: options.json ? DIAGNOSTICS_JSON_STDOUT_LIMIT_BYTES : DIAGNOSTICS_TEXT_STDOUT_TARGET_BYTES,
      nextCursor: payload.nextCursor || '',
      omittedCounts: {},
      suggestedNarrowing: [],
    };
    return options.json ? applyDiagnosticsJsonBudget(summary, DIAGNOSTICS_JSON_STDOUT_LIMIT_BYTES) : summary;
  } catch {
    return diagnosticsOutputError(payload, options);
  }
}

function diagnosticsOutputError(payload, options) {
  const summary = {
    command: payload.command || 'diagnostics',
    ok: false,
    complete: false,
    partial: false,
    exitCode: 3,
    errorCode: 'DIAGNOSTICS_EXPORT_WRITE_FAILED',
    category: 'environment_error',
    exported: false,
    truncated: false,
    outputBytes: 0,
    limitApplied: options.json ? DIAGNOSTICS_JSON_STDOUT_LIMIT_BYTES : DIAGNOSTICS_TEXT_STDOUT_TARGET_BYTES,
    nextCursor: payload.nextCursor || '',
    omittedCounts: {},
    suggestedNarrowing: ['确认 --out <path> 的父目录可写，或改用项目 temp 目录。'],
  };
  return options.json ? applyDiagnosticsJsonBudget(summary, DIAGNOSTICS_JSON_STDOUT_LIMIT_BYTES) : summary;
}

function applyDiagnosticsJsonBudget(payload, limitBytes) {
  const normal = finalizeOutputBytes(withBudgetMetadata(cloneForOutput(payload), {
    truncated: false,
    limitApplied: limitBytes,
    nextCursor: payload.nextCursor || '',
    omittedCounts: {},
    suggestedNarrowing: [],
  }));
  if (Buffer.byteLength(serializeDiagnosticsJsonPayload(normal), 'utf8') <= limitBytes) return normal;

  const original = cloneForOutput(payload);
  let candidate = withBudgetMetadata(original, {
    truncated: true,
    limitApplied: limitBytes,
    nextCursor: payload.nextCursor || '',
    omittedCounts: {},
    suggestedNarrowing: suggestedNarrowingFor(payload.command),
  });
  candidate = shrinkArrayPayload(candidate, payload, limitBytes);
  const fitted = finalizeOutputBytes(candidate);
  if (Buffer.byteLength(serializeDiagnosticsJsonPayload(fitted), 'utf8') <= limitBytes) return fitted;
  return finalizeOutputBytes(minimalDiagnosticsPayload(payload, limitBytes));
}

function shrinkArrayPayload(candidate, originalPayload, limitBytes) {
  const paths = truncatablePaths(candidate.command);
  let working = candidate;
  while (Buffer.byteLength(serializeDiagnosticsJsonPayload(finalizeOutputBytes(working)), 'utf8') > limitBytes) {
    const target = largestArrayPath(working, paths);
    if (!target) break;
    const array = getPath(working, target);
    if (!Array.isArray(array) || array.length === 0) break;
    const nextLength = Math.max(0, Math.floor(array.length / 2));
    working = setArrayLength(working, originalPayload, target, nextLength);
  }
  return working;
}

function setArrayLength(payload, originalPayload, pathParts, nextLength) {
  const next = cloneForOutput(payload);
  const current = getPath(next, pathParts);
  if (!Array.isArray(current)) return next;
  const original = getPath(originalPayload, pathParts);
  const originalLength = Array.isArray(original) ? original.length : current.length;
  const sliced = current.slice(0, nextLength);
  setPath(next, pathParts, sliced);
  const key = pathParts.join('.');
  next.omittedCounts = { ...(next.omittedCounts || {}), [key]: Math.max(0, originalLength - sliced.length) };
  const cursor = continuationCursor(sliced, payload.nextCursor || '');
  if (cursor) next.nextCursor = cursor;
  return next;
}

function continuationCursor(items, fallback) {
  if (!Array.isArray(items) || items.length === 0) return fallback || '';
  const last = items[items.length - 1];
  return typeof last?.__cursor === 'string' ? last.__cursor : (fallback || '');
}

function largestArrayPath(payload, paths) {
  let selected = null;
  for (const pathParts of paths) {
    const array = getPath(payload, pathParts);
    if (!Array.isArray(array) || array.length === 0) continue;
    if (!selected || array.length > selected.length) selected = { pathParts, length: array.length };
  }
  return selected?.pathParts || null;
}

function truncatablePaths(command) {
  if (command === 'diagnostics search') return [['items']];
  if (command === 'diagnostics projects') return [['projects']];
  if (command === 'diagnostics fields') return [['fields']];
  if (command === 'diagnostics stats') {
    return [
      ['stats', 'performance', 'byCommand'],
      ['stats', 'performance', 'topEvents'],
      ['stats', 'performance', 'hierarchySlowEvents'],
      ['stats', 'performance', 'bySource'],
      ['stats', 'performance', 'byPackaged'],
      ['stats', 'performance', 'bySubcommand'],
      ['stats', 'performance', 'byAudit', 'bySource'],
      ['stats', 'performance', 'byAudit', 'byPackaged'],
      ['stats', 'performance', 'byAudit', 'bySubcommand'],
      ['stats', 'performance', 'byGate', 'bySubcommand'],
      ['stats', 'errors', 'byCommand'],
      ['stats', 'errors', 'bySubcommand'],
      ['stats', 'errors', 'byDiagnosticCode'],
      ['stats', 'errors', 'docCommandFailures', 'bySubcommand'],
      ['stats', 'errors', 'docCommandFailures', 'byFingerprint'],
      ['stats', 'usageError', 'bySource'],
      ['stats', 'usageError', 'byFingerprint'],
      ['stats', 'usageShare', 'commands'],
      ['stats', 'largeOutput', 'byCommand'],
      ['stats', 'largeOutput', 'bySubcommand'],
      ['stats', 'largeOutput', 'topEvents'],
      ['stats', 'complexDocumentEditing', 'eligibleSubcommands'],
    ];
  }
  return [];
}

function minimalDiagnosticsPayload(payload, limitBytes) {
  return {
    command: payload.command || 'diagnostics',
    ok: payload.ok !== false,
    complete: payload.complete !== false,
    partial: payload.partial === true,
    exitCode: Number.isInteger(payload.exitCode) ? payload.exitCode : 0,
    errorCode: payload.errorCode || '',
    category: payload.category || '',
    truncated: true,
    outputBytes: 0,
    limitApplied: limitBytes,
    nextCursor: payload.nextCursor || '',
    omittedCounts: omittedCountsFor(payload),
    suggestedNarrowing: suggestedNarrowingFor(payload.command),
  };
}

function withBudgetMetadata(payload, metadata) {
  return {
    ...payload,
    truncated: metadata.truncated,
    outputBytes: 0,
    limitApplied: metadata.limitApplied,
    nextCursor: metadata.nextCursor || '',
    omittedCounts: metadata.omittedCounts || {},
    suggestedNarrowing: metadata.suggestedNarrowing || [],
  };
}

function finalizeOutputBytes(payload) {
  let next = payload;
  for (let index = 0; index < 6; index += 1) {
    const bytes = Buffer.byteLength(serializeDiagnosticsJsonPayload(next), 'utf8');
    if (next.outputBytes === bytes) return next;
    next = { ...next, outputBytes: bytes };
  }
  return next;
}

function cloneForOutput(value) {
  if (Array.isArray(value)) return value.map((item) => cloneForOutput(item));
  if (!value || typeof value !== 'object') return value;
  const clone = {};
  for (const [key, item] of Object.entries(value)) clone[key] = cloneForOutput(item);
  if (typeof value.__cursor === 'string') {
    Object.defineProperty(clone, '__cursor', { value: value.__cursor, enumerable: false });
  }
  return clone;
}

function getPath(value, pathParts) {
  let current = value;
  for (const part of pathParts) {
    if (!current || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

function setPath(value, pathParts, replacement) {
  let current = value;
  for (let index = 0; index < pathParts.length - 1; index += 1) {
    current = current[pathParts[index]];
    if (!current || typeof current !== 'object') return;
  }
  current[pathParts[pathParts.length - 1]] = replacement;
}

function omittedCountsFor(payload) {
  const counts = {};
  if (Array.isArray(payload.items)) counts.items = payload.items.length;
  if (Array.isArray(payload.projects)) counts.projects = payload.projects.length;
  if (Array.isArray(payload.fields)) counts.fields = payload.fields.length;
  if (Array.isArray(payload.stats?.performance?.byCommand)) counts['stats.performance.byCommand'] = payload.stats.performance.byCommand.length;
  if (Array.isArray(payload.stats?.usageShare?.commands)) counts['stats.usageShare.commands'] = payload.stats.usageShare.commands.length;
  if (Array.isArray(payload.stats?.largeOutput?.byCommand)) counts['stats.largeOutput.byCommand'] = payload.stats.largeOutput.byCommand.length;
  if (Array.isArray(payload.stats?.largeOutput?.bySubcommand)) counts['stats.largeOutput.bySubcommand'] = payload.stats.largeOutput.bySubcommand.length;
  if (Array.isArray(payload.stats?.largeOutput?.topEvents)) counts['stats.largeOutput.topEvents'] = payload.stats.largeOutput.topEvents.length;
  if (Array.isArray(payload.stats?.performance?.topEvents)) counts['stats.performance.topEvents'] = payload.stats.performance.topEvents.length;
  if (Array.isArray(payload.stats?.performance?.hierarchySlowEvents)) counts['stats.performance.hierarchySlowEvents'] = payload.stats.performance.hierarchySlowEvents.length;
  if (Array.isArray(payload.stats?.performance?.bySource)) counts['stats.performance.bySource'] = payload.stats.performance.bySource.length;
  if (Array.isArray(payload.stats?.performance?.byPackaged)) counts['stats.performance.byPackaged'] = payload.stats.performance.byPackaged.length;
  if (Array.isArray(payload.stats?.performance?.bySubcommand)) counts['stats.performance.bySubcommand'] = payload.stats.performance.bySubcommand.length;
  if (Array.isArray(payload.stats?.performance?.byAudit?.bySource)) counts['stats.performance.byAudit.bySource'] = payload.stats.performance.byAudit.bySource.length;
  if (Array.isArray(payload.stats?.performance?.byAudit?.byPackaged)) counts['stats.performance.byAudit.byPackaged'] = payload.stats.performance.byAudit.byPackaged.length;
  if (Array.isArray(payload.stats?.performance?.byAudit?.bySubcommand)) counts['stats.performance.byAudit.bySubcommand'] = payload.stats.performance.byAudit.bySubcommand.length;
  if (Array.isArray(payload.stats?.performance?.byGate?.bySubcommand)) counts['stats.performance.byGate.bySubcommand'] = payload.stats.performance.byGate.bySubcommand.length;
  if (Array.isArray(payload.stats?.errors?.byCommand)) counts['stats.errors.byCommand'] = payload.stats.errors.byCommand.length;
  if (Array.isArray(payload.stats?.errors?.bySubcommand)) counts['stats.errors.bySubcommand'] = payload.stats.errors.bySubcommand.length;
  if (Array.isArray(payload.stats?.errors?.byDiagnosticCode)) counts['stats.errors.byDiagnosticCode'] = payload.stats.errors.byDiagnosticCode.length;
  if (Array.isArray(payload.stats?.errors?.docCommandFailures?.bySubcommand)) counts['stats.errors.docCommandFailures.bySubcommand'] = payload.stats.errors.docCommandFailures.bySubcommand.length;
  if (Array.isArray(payload.stats?.errors?.docCommandFailures?.byFingerprint)) counts['stats.errors.docCommandFailures.byFingerprint'] = payload.stats.errors.docCommandFailures.byFingerprint.length;
  if (Array.isArray(payload.stats?.usageError?.bySource)) counts['stats.usageError.bySource'] = payload.stats.usageError.bySource.length;
  if (Array.isArray(payload.stats?.usageError?.byFingerprint)) counts['stats.usageError.byFingerprint'] = payload.stats.usageError.byFingerprint.length;
  return counts;
}

function suggestedNarrowingFor(command) {
  if (command === 'diagnostics search') {
    return ['减少 --limit', '添加更窄的 --filter', '减少 --days', '用 --select 选择更少字段', '需要完整结果时使用 --out <path>'];
  }
  if (command === 'diagnostics projects') {
    return ['使用 nextCursor 分页', '减少 --days', '需要完整项目列表时使用 --out <path>'];
  }
  if (command === 'diagnostics stats') {
    return ['缩小 --project 或 --days', '需要完整聚合结果时使用 --out <path>'];
  }
  return ['需要完整结果时使用 --out <path>'];
}

function countDiagnosticsRecords(payload) {
  if (Array.isArray(payload.items)) return payload.items.length;
  if (Array.isArray(payload.projects)) return payload.projects.length;
  if (Array.isArray(payload.fields)) return payload.fields.length;
  if (Number.isSafeInteger(payload.integrity?.matchedEvents)) return payload.integrity.matchedEvents;
  return payload.stats ? 1 : 0;
}

function displayOutPath(outPath) {
  const relative = path.relative(process.cwd(), outPath);
  if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) return relative.replace(/\\/g, '/');
  return outPath;
}

module.exports = {
  DIAGNOSTICS_JSON_STDOUT_LIMIT_BYTES,
  DIAGNOSTICS_TEXT_STDOUT_TARGET_BYTES,
  formatDiagnosticsTextPayload,
  prepareDiagnosticsPayloadForOutput,
  serializeDiagnosticsJsonPayload,
};
