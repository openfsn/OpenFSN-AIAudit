// @aiep unified-local-event-log-plan#feature/fields-search
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { EVENT_FIELD_CATALOG, DEFAULT_MAX_EVENT_BYTES, validateEvent } = require('./EventSchema.js');
const { resolveEventProjectsRoot, resolveProjectLogDirectory } = require('./ProjectEventStore.js');
const {
  QuerySnapshotStorageError,
  QuerySnapshotValidationError,
  createSnapshot,
  decodeCursor: decodeSignedCursor,
  encodeCursor: encodeSignedCursor,
  loadOrCreateSigningKey,
  loadSnapshot,
} = require('./QuerySnapshotStore.js');

const DEFAULT_DAYS = 7;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const DEFAULT_PROJECTS_LIMIT = 20;
const MAX_PROJECTS_LIMIT = 50;
const SHARD_PATTERN = /^events-(\d{4}-\d{2}-\d{2})-(?:\d{4}|overflow-[A-Za-z0-9-]+)\.jsonl$/;
const PROJECT_ID_PATTERN = /^(?:[\p{L}\p{N}]|[\p{L}\p{N}][\p{L}\p{N}._-]{0,62}[\p{L}\p{N}])-[0-9a-f]{16}$/u;
const FIELD_BY_NAME = new Map(EVENT_FIELD_CATALOG.map((item) => [item.field, item]));
const DEFAULT_SELECT = Object.freeze([
  'timestamp', 'eventId', 'project.id', 'project.name',
  'command.name', 'command.subcommand', 'outcome.category', 'outcome.exitCode', 'diagnostic.code',
]);

class EventQueryValidationError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = 'EventQueryValidationError';
    this.code = code;
    this.details = details;
  }
}

function validation(code, details = {}) {
  throw new EventQueryValidationError(code, details);
}

function selectableFields() {
  return EVENT_FIELD_CATALOG.filter((item) => item.selectable).map((item) => item.field);
}

function filterableFields() {
  return EVENT_FIELD_CATALOG.filter((item) => item.filterable).map((item) => item.field);
}

function resolveLimit(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_LIMIT;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) validation('INVALID_LIMIT');
  return limit;
}

function resolveProjectsLimit(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_PROJECTS_LIMIT;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PROJECTS_LIMIT) validation('INVALID_LIMIT');
  return limit;
}

function resolveDays(value) {
  const days = value === undefined || value === null || value === '' ? DEFAULT_DAYS : Number(value);
  if (!Number.isInteger(days) || days < 1 || days > 30) validation('INVALID_DAYS');
  return days;
}

function normalizeProjectSelector(value) {
  const selector = String(value || 'current').trim();
  if (selector === 'current' || selector === 'all') return selector;
  if (!PROJECT_ID_PATTERN.test(selector)) validation('INVALID_PROJECT_ID');
  return selector;
}

function parseSelect(value) {
  const fields = value === undefined || value === null || value === ''
    ? [...DEFAULT_SELECT]
    : String(value).split(',').map((item) => item.trim()).filter(Boolean);
  if (fields.length === 0 || fields.length > 40 || new Set(fields).size !== fields.length) validation('INVALID_SELECT');
  for (const field of fields) {
    if (!FIELD_BY_NAME.get(field)?.selectable) {
      validation('INVALID_SELECT_FIELD', {
        invalidField: field,
        selectableFields: selectableFields(),
      });
    }
  }
  return fields;
}

function parseFilters(values) {
  const inputs = Array.isArray(values) ? values : (values ? [values] : []);
  if (inputs.length > 20) validation('TOO_MANY_FILTERS');
  return inputs.map((input) => {
    const match = /^([^:]+):(eq|in|gte|lte|prefix):(.*)$/.exec(String(input));
    if (!match) validation('INVALID_FILTER');
    const [, field, operator, rawValue] = match;
    const descriptor = FIELD_BY_NAME.get(field);
    if (!descriptor?.filterable) {
      validation('INVALID_FILTER_FIELD', {
        invalidField: field,
        filterableFields: filterableFields(),
      });
    }
    if (!descriptor.operators.includes(operator)) {
      validation('INVALID_FILTER_OPERATOR', {
        field,
        operator,
        operators: descriptor.operators,
      });
    }
    if (rawValue === '' || rawValue.length > 500) validation('INVALID_FILTER_VALUE');
    const rawValues = operator === 'in' ? rawValue.split(',') : [rawValue];
    if (rawValues.length > 50 || rawValues.some((item) => item === '')) validation('INVALID_FILTER_VALUE');
    return Object.freeze({ field, operator, values: rawValues.map((item) => coerceFilterValue(item, descriptor.type)) });
  });
}

function coerceFilterValue(value, type) {
  if (type === 'integer' || type === 'number') {
    const number = Number(value);
    if (!Number.isFinite(number)) validation('INVALID_FILTER_VALUE');
    return number;
  }
  if (type === 'boolean') {
    if (value !== 'true' && value !== 'false') validation('INVALID_FILTER_VALUE');
    return value === 'true';
  }
  if (type === 'datetime') {
    const timestamp = Date.parse(value);
    if (!Number.isFinite(timestamp)) validation('INVALID_FILTER_VALUE');
    return timestamp;
  }
  return value;
}

function getField(event, field) {
  let current = event;
  for (const part of field.split('.')) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

function compareScalar(actual, expected, operator) {
  if (operator === 'eq') return actual === expected;
  if (operator === 'prefix') return typeof actual === 'string' && actual.startsWith(String(expected));
  if (operator === 'gte') return actual >= expected;
  if (operator === 'lte') return actual <= expected;
  return false;
}

function matchesFilter(event, filter) {
  let actual = getField(event, filter.field);
  if (actual === undefined) return false;
  if (FIELD_BY_NAME.get(filter.field)?.type === 'datetime') actual = Date.parse(actual);
  if (filter.operator === 'in') {
    if (Array.isArray(actual)) return actual.some((item) => filter.values.includes(item));
    return filter.values.includes(actual);
  }
  if (Array.isArray(actual)) return actual.some((item) => compareScalar(item, filter.values[0], filter.operator));
  return compareScalar(actual, filter.values[0], filter.operator);
}

function projectEvent(event, fields) {
  return Object.fromEntries(fields.map((field) => [field, getField(event, field) ?? null]));
}

function compareSortKeys(left, right) {
  return left.timestampMs - right.timestampMs
    || left.eventId.localeCompare(right.eventId)
    || left.projectId.localeCompare(right.projectId)
    || left.shard.localeCompare(right.shard)
    || left.lineOffset - right.lineOffset;
}

function insertBounded(items, candidate, capacity) {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareSortKeys(items[middle].sortKey, candidate.sortKey) <= 0) low = middle + 1;
    else high = middle;
  }
  items.splice(low, 0, candidate);
  if (items.length > capacity) items.pop();
}

function queryFingerprint({ projectBinding, filters, select, days }) {
  return crypto.createHash('sha256').update(JSON.stringify({ projectBinding, filters, select, days })).digest('hex');
}

function projectsFingerprint({ days }) {
  return crypto.createHash('sha256')
    .update(JSON.stringify({ command: 'diagnostics projects', days, sort: 'recent-activity-event-count' }))
    .digest('hex');
}

function cursorSortKey(sortKey) {
  return { m: sortKey.timestampMs, e: sortKey.eventId, p: sortKey.projectId, h: sortKey.shard, o: sortKey.lineOffset };
}

function validateCursorPayload(payload, fingerprint) {
  if (!payload || payload.v !== 1 || payload.q !== fingerprint || !/^[a-f0-9]{32}$/.test(payload.s)
    || !payload.k || !Number.isSafeInteger(payload.k.m) || typeof payload.k.e !== 'string'
    || typeof payload.k.p !== 'string' || typeof payload.k.h !== 'string'
    || !Number.isSafeInteger(payload.k.o) || payload.k.o < 0
    || !/^[0-9a-f-]{36}$/i.test(payload.k.e) || !PROJECT_ID_PATTERN.test(payload.k.p)
    || !SHARD_PATTERN.test(payload.k.h)) validation('INVALID_CURSOR');
  return {
    snapshotId: payload.s,
    sortKey: { timestampMs: payload.k.m, eventId: payload.k.e, projectId: payload.k.p, shard: payload.k.h, lineOffset: payload.k.o },
  };
}

function validateProjectsCursorPayload(payload, fingerprint) {
  if (!payload || payload.v !== 1 || payload.t !== 'projects' || payload.q !== fingerprint
    || !Number.isSafeInteger(payload.o) || payload.o < 0) validation('INVALID_CURSOR');
  return payload.o;
}

function encodeProjectsCursor(offset, fingerprint, signingKey) {
  return encodeSignedCursor({ v: 1, t: 'projects', q: fingerprint, o: offset }, signingKey);
}

function resolveDateBounds(filters, now, days) {
  const timestampFilters = filters.filter((item) => item.field === 'timestamp');
  const lowerValues = timestampFilters.filter((item) => item.operator === 'gte').map((item) => item.values[0]);
  const upperValues = timestampFilters.filter((item) => item.operator === 'lte').map((item) => item.values[0]);
  const windowLower = now.getTime() - days * 86400000;
  const windowUpper = now.getTime();
  const lowerMs = Math.max(windowLower, ...lowerValues);
  const upperMs = Math.min(windowUpper, ...upperValues);
  if (lowerMs > upperMs) validation('INVALID_TIMESTAMP_RANGE');
  const lower = new Date(lowerMs).toISOString();
  const upper = new Date(upperMs).toISOString();
  return { lowerMs, upperMs, lowerDay: lower.slice(0, 10), upperDay: upper.slice(0, 10) };
}

function currentProjectId(options) {
  const directory = resolveProjectLogDirectory(options.repoRoot || process.cwd(), { env: options.env });
  const projectId = path.basename(directory);
  if (!PROJECT_ID_PATTERN.test(projectId)) validation('INVALID_PROJECT_ID');
  return projectId;
}

function resolveProjectBinding(options, selector) {
  return selector === 'current' ? `current:${currentProjectId(options)}` : selector;
}

function isConfined(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

function resolveExistingProjectDirectory(root, projectId, strict) {
  if (!PROJECT_ID_PATTERN.test(projectId)) {
    if (strict) validation('INVALID_PROJECT_ID');
    return null;
  }
  const directory = path.resolve(root, projectId);
  if (!isConfined(root, directory)) {
    if (strict) validation('INVALID_PROJECT_ID');
    return null;
  }
  let stat;
  try {
    stat = fs.lstatSync(directory);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    if (strict) validation('INVALID_PROJECT_ID');
    return null;
  }
  const realRoot = fs.realpathSync.native(root);
  const realDirectory = fs.realpathSync.native(directory);
  if (!isConfined(realRoot, realDirectory)) {
    if (strict) validation('INVALID_PROJECT_ID');
    return null;
  }
  return realDirectory;
}

function resolveProjectDirs(options, selector) {
  const root = resolveEventProjectsRoot({ env: options.env });
  if (selector === 'current') {
    if (!fs.existsSync(root)) return [];
    const projectId = currentProjectId(options);
    const directory = resolveExistingProjectDirectory(root, projectId, true);
    return directory ? [{ projectId, dir: directory }] : [];
  }
  if (selector !== 'all') {
    if (!fs.existsSync(root)) return [];
    const directory = resolveExistingProjectDirectory(root, selector, true);
    return directory ? [{ projectId: selector, dir: directory }] : [];
  }
  if (!fs.existsSync(root)) return [];
  const entries = fs.readdirSync(root, { withFileTypes: true });
  return entries.map((entry) => {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !PROJECT_ID_PATTERN.test(entry.name)) return null;
    const directory = resolveExistingProjectDirectory(root, entry.name, false);
    return directory ? { projectId: entry.name, dir: directory } : null;
  }).filter(Boolean);
}

function shardIdentity(stat) {
  return `${String(stat.dev)}:${String(stat.ino)}:${Math.trunc(stat.birthtimeMs)}`;
}

function captureHighWater(options, selector, bounds) {
  const shards = [];
  let snapshotErrors = 0;
  let skippedByDate = 0;
  const projects = resolveProjectDirs(options, selector);
  for (const project of projects) {
    let entries;
    try {
      entries = fs.readdirSync(project.dir, { withFileTypes: true });
    } catch {
      snapshotErrors += 1;
      continue;
    }
    for (const entry of entries) {
      const match = SHARD_PATTERN.exec(entry.name);
      if (!match) continue;
      if (match[1] < bounds.lowerDay || match[1] > bounds.upperDay) {
        skippedByDate += 1;
        continue;
      }
      const file = path.join(project.dir, entry.name);
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          snapshotErrors += 1;
          continue;
        }
        shards.push({ projectId: project.projectId, shard: entry.name, size: stat.size, identity: shardIdentity(stat) });
      } catch {
        snapshotErrors += 1;
      }
    }
  }
  return { shards, snapshotErrors, skippedByDate, projectIds: projects.map((item) => item.projectId) };
}

function resolveSnapshotFile(projectsRoot, snapshot) {
  const directory = resolveExistingProjectDirectory(projectsRoot, snapshot.projectId, false);
  if (!directory || !SHARD_PATTERN.test(snapshot.shard)) return null;
  const file = path.resolve(directory, snapshot.shard);
  if (!isConfined(directory, file)) return null;
  return file;
}

function verifyShard(file, snapshot) {
  const stat = fs.lstatSync(file);
  return stat.isFile() && !stat.isSymbolicLink() && stat.size >= snapshot.size && shardIdentity(stat) === snapshot.identity;
}

async function scanShard(projectsRoot, snapshot, onEvent, integrity) {
  const file = resolveSnapshotFile(projectsRoot, snapshot);
  if (!file || snapshot.size === 0) {
    if (!file) integrity.skippedShards += 1;
    return;
  }
  let buffer = Buffer.alloc(0);
  let lineOffset = 0;
  let discardingOversize = false;
  try {
    if (!verifyShard(file, snapshot)) {
      integrity.skippedShards += 1;
      return;
    }
    const stream = fs.createReadStream(file, { start: 0, end: snapshot.size - 1, highWaterMark: 64 * 1024 });
    for await (const chunk of stream) {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      let newline;
      while ((newline = buffer.indexOf(0x0a)) >= 0) {
        let line = buffer.subarray(0, newline);
        buffer = buffer.subarray(newline + 1);
        const currentOffset = lineOffset;
        lineOffset += newline + 1;
        if (line.at(-1) === 0x0d) line = line.subarray(0, line.length - 1);
        if (discardingOversize) {
          discardingOversize = false;
          integrity.skippedCorrupt += 1;
          continue;
        }
        await consumeLine(line, snapshot, currentOffset, onEvent, integrity);
      }
      if (buffer.length > DEFAULT_MAX_EVENT_BYTES) {
        lineOffset += buffer.length;
        buffer = Buffer.alloc(0);
        discardingOversize = true;
      }
    }
    if (discardingOversize || buffer.length > 0) {
      if (discardingOversize) integrity.skippedCorrupt += 1;
      else await consumeLine(buffer, snapshot, lineOffset, onEvent, integrity);
    }
    if (!verifyShard(file, snapshot)) integrity.skippedShards += 1;
  } catch {
    integrity.skippedShards += 1;
  }
}

async function consumeLine(line, snapshot, lineOffset, onEvent, integrity) {
  if (line.length === 0) return;
  try {
    const event = JSON.parse(line.toString('utf8'));
    if (!validateEvent(event).ok) {
      integrity.skippedCorrupt += 1;
      return;
    }
    integrity.scannedEvents += 1;
    await onEvent(event, {
      timestampMs: Date.parse(event.timestamp),
      eventId: event.eventId,
      projectId: snapshot.projectId,
      shard: snapshot.shard,
      lineOffset,
    });
  } catch {
    integrity.skippedCorrupt += 1;
  }
}

function finalizeIntegrity(integrity, snapshotErrors) {
  const partial = snapshotErrors > 0 || integrity.skippedCorrupt > 0 || integrity.skippedShards > 0;
  return { partial, complete: !partial, exitCode: partial ? 1 : 0, errorCode: partial ? 'EVENT_QUERY_PARTIAL' : '', integrity };
}

async function searchEvents(options = {}) {
  const project = normalizeProjectSelector(options.project);
  const filters = parseFilters(options.filters);
  const select = parseSelect(options.select);
  const exportAll = Boolean(options.out);
  const limit = exportAll ? Number.MAX_SAFE_INTEGER : resolveLimit(options.limit);
  const days = resolveDays(options.days);
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const projectsRoot = resolveEventProjectsRoot({ env: options.env });
  const projectBinding = resolveProjectBinding(options, project);
  const fingerprint = queryFingerprint({ projectBinding, filters, select, days });
  const signingKey = loadOrCreateSigningKey(projectsRoot);
  let cursor = null;
  let snapshot;
  if (options.cursor) {
    try {
      const payload = decodeSignedCursor(options.cursor, signingKey);
      cursor = validateCursorPayload(payload, fingerprint);
      snapshot = loadSnapshot(projectsRoot, cursor.snapshotId, fingerprint, now.getTime());
    } catch (error) {
      if (error instanceof QuerySnapshotValidationError) validation(error.code);
      throw error;
    }
  } else {
    const bounds = resolveDateBounds(filters, now, days);
    const captured = captureHighWater(options, project, bounds);
    snapshot = createSnapshot(projectsRoot, {
      queryHash: fingerprint,
      bounds,
      ...captured,
    }, { nowMs: now.getTime(), ttlMs: options.snapshotTtlMs });
    if (typeof options.onHighWaterCaptured === 'function') options.onHighWaterCaptured();
  }
  const bounds = {
    lowerMs: snapshot.bounds.lowerMs,
    upperMs: snapshot.bounds.upperMs,
  };
  const integrity = {
    scannedEvents: 0,
    matchedEvents: 0,
    skippedCorrupt: 0,
    skippedShards: 0,
    skippedByDate: snapshot.skippedByDate,
  };
  const candidates = [];
  for (const shard of snapshot.shards) {
    await scanShard(projectsRoot, shard, async (event, sortKey) => {
      const eventMs = Date.parse(event.timestamp);
      if (eventMs < bounds.lowerMs || eventMs > bounds.upperMs) return;
      if (cursor && compareSortKeys(sortKey, cursor.sortKey) <= 0) return;
      if (!filters.every((filter) => matchesFilter(event, filter))) return;
      integrity.matchedEvents += 1;
      insertBounded(candidates, { event, sortKey }, exportAll ? Number.MAX_SAFE_INTEGER : limit + 1);
      if (typeof options.onCandidatePeak === 'function') options.onCandidatePeak(candidates.length);
    }, integrity);
  }
  const hasMore = !exportAll && candidates.length > limit;
  const page = candidates.slice(0, limit);
  const final = finalizeIntegrity(integrity, snapshot.snapshotErrors);
  const pageItems = page.map((item) => {
    const projected = projectEvent(item.event, select);
    Object.defineProperty(projected, '__cursor', {
      value: encodeSignedCursor({
        v: 1,
        s: snapshot.id,
        q: fingerprint,
        k: cursorSortKey(item.sortKey),
      }, signingKey),
      enumerable: false,
    });
    return projected;
  });
  return {
    ...final,
    items: pageItems,
    nextCursor: hasMore && page.length > 0 ? encodeSignedCursor({
      v: 1,
      s: snapshot.id,
      q: fingerprint,
      k: cursorSortKey(page[page.length - 1].sortKey),
    }, signingKey) : '',
    query: { project, days, limit: exportAll ? page.length : limit, filters: filters.map(({ field, operator }) => ({ field, operator })), select },
  };
}

async function scanEventWindow(options = {}, onEvent = async () => {}) {
  const project = normalizeProjectSelector(options.project);
  const days = resolveDays(options.days);
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const bounds = resolveDateBounds([], now, days);
  const projectsRoot = resolveEventProjectsRoot({ env: options.env });
  const captured = captureHighWater(options, project, bounds);
  if (typeof options.onHighWaterCaptured === 'function') options.onHighWaterCaptured();
  const integrity = {
    scannedEvents: 0, matchedEvents: 0, skippedCorrupt: 0, skippedShards: 0, skippedByDate: captured.skippedByDate,
  };
  for (const snapshot of captured.shards) {
    await scanShard(projectsRoot, snapshot, async (event, sortKey) => {
      const eventMs = Date.parse(event.timestamp);
      if (eventMs < bounds.lowerMs || eventMs > bounds.upperMs) return;
      integrity.matchedEvents += 1;
      await onEvent(event, sortKey);
    }, integrity);
  }
  return { ...finalizeIntegrity(integrity, captured.snapshotErrors), query: { project, days } };
}

async function listProjects(options = {}) {
  const days = resolveDays(options.days);
  const exportAll = Boolean(options.out);
  const limit = exportAll ? Number.MAX_SAFE_INTEGER : resolveProjectsLimit(options.limit);
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const bounds = resolveDateBounds([], now, days);
  const projectsRoot = resolveEventProjectsRoot({ env: options.env });
  const fingerprint = projectsFingerprint({ days });
  const signingKey = loadOrCreateSigningKey(projectsRoot);
  let offset = 0;
  if (!exportAll && options.cursor) {
    try {
      offset = validateProjectsCursorPayload(decodeSignedCursor(options.cursor, signingKey), fingerprint);
    } catch (error) {
      if (error instanceof QuerySnapshotValidationError) validation(error.code);
      throw error;
    }
  }
  const captured = captureHighWater(options, 'all', bounds);
  if (typeof options.onHighWaterCaptured === 'function') options.onHighWaterCaptured();
  const integrity = { scannedEvents: 0, matchedEvents: 0, skippedCorrupt: 0, skippedShards: 0, skippedByDate: captured.skippedByDate };
  const projects = new Map(captured.projectIds.map((projectId) => [projectId, {
    projectId, name: '', eventCount: 0, firstTimestamp: '', lastTimestamp: '', firstTimestampMs: null, lastTimestampMs: null,
  }]));
  for (const snapshot of captured.shards) {
    await scanShard(projectsRoot, snapshot, async (event) => {
      const eventMs = Date.parse(event.timestamp);
      if (eventMs < bounds.lowerMs || eventMs > bounds.upperMs) return;
      const row = projects.get(snapshot.projectId);
      if (!row) return;
      row.name = row.name || String(event.project?.name || '');
      row.eventCount += 1;
      if (row.firstTimestampMs === null || eventMs < row.firstTimestampMs) {
        row.firstTimestampMs = eventMs;
        row.firstTimestamp = event.timestamp;
      }
      if (row.lastTimestampMs === null || eventMs > row.lastTimestampMs) {
        row.lastTimestampMs = eventMs;
        row.lastTimestamp = event.timestamp;
      }
      integrity.matchedEvents += 1;
    }, integrity);
  }
  const final = finalizeIntegrity(integrity, captured.snapshotErrors);
  const publicProjects = [...projects.values()]
    .sort((a, b) => {
      const rightLast = b.lastTimestampMs === null ? -1 : b.lastTimestampMs;
      const leftLast = a.lastTimestampMs === null ? -1 : a.lastTimestampMs;
      return rightLast - leftLast
        || b.eventCount - a.eventCount
        || a.projectId.localeCompare(b.projectId);
    })
    .map(({ firstTimestampMs, lastTimestampMs, ...project }, index) => {
      Object.defineProperty(project, '__cursor', {
        value: encodeProjectsCursor(index + 1, fingerprint, signingKey),
        enumerable: false,
      });
      return project;
    });
  const page = exportAll ? publicProjects : publicProjects.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  return {
    ...final,
    projects: page,
    nextCursor: !exportAll && nextOffset < publicProjects.length ? encodeProjectsCursor(nextOffset, fingerprint, signingKey) : '',
    totalProjects: publicProjects.length,
    returnedProjects: page.length,
    limitApplied: exportAll ? publicProjects.length : limit,
    query: { project: 'all', days, limit: exportAll ? publicProjects.length : limit, offset, sort: 'recent-activity-event-count' },
  };
}

module.exports = {
  DEFAULT_DAYS,
  DEFAULT_PROJECTS_LIMIT,
  DEFAULT_LIMIT,
  MAX_PROJECTS_LIMIT,
  MAX_LIMIT,
  EventQueryValidationError,
  QuerySnapshotStorageError,
  listProjects,
  scanEventWindow,
  searchEvents,
};
