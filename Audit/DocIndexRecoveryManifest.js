// @aiep managed-state-index-recovery-and-anchored-update-plan#feature/state-index-explicit-recovery
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { sameDocFileIdentity } = require('./DocFileIdentity.js');
const { parseStrictJson } = require('./DocMigrationOrigin.js');
const { STATE_DOC_SHARDS, analyzeRecentEntries } = require('./StateDocSharding.js');
const { parseHeadingBracketSuffix } = require('./DocumentGate/MarkdownDocumentParser.js');
const { locateSectionBounds } = require('./DocSectionLocator.js');
const { readRecoverySourceBuffers } = require('./DocIndexRecoveryOrigin.js');

const MANIFEST_SCHEMA = 'StateIndexRecoveryManifestV1';
const MAX_MANIFEST_BYTES = 1024 * 1024;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function readStateIndexRecoveryManifest(context, manifestPath, targetPath, templateId, targetBytes) {
  const manifestFile = readManifestFile(context.root, manifestPath);
  if (!manifestFile.ok) return manifestFile;
  let text;
  try { text = UTF8.decode(manifestFile.bytes); } catch { return { ok: false, code: 'recovery-manifest-encoding-invalid' }; }
  if (!Buffer.from(text, 'utf8').equals(manifestFile.bytes)) return { ok: false, code: 'recovery-manifest-encoding-invalid' };
  const decoded = parseStrictJson(text);
  if (!decoded.ok) return { ok: false, code: 'recovery-manifest-json-invalid', causeCode: decoded.code };
  const checked = validateStateIndexRecoveryManifest({
    repoRoot: context.root, manifest: decoded.value, manifestBytes: manifestFile.bytes,
    targetPath, templateId, targetBytes,
  });
  if (!checked.ok) return checked;
  return { ...checked, manifestPath: manifestFile.path, manifestBytes: manifestFile.bytes };
}

function validateStateIndexRecoveryManifest(options = {}) {
  const { manifest, targetPath, templateId, targetBytes } = options;
  const baseKeys = ['schema', 'target', 'sources', 'recordMap'];
  const hasRecoveryAt = Boolean(manifest && typeof manifest === 'object' && !Array.isArray(manifest)
    && Object.hasOwn(manifest, 'recoveryAt'));
  if (!hasExactKeys(manifest, baseKeys) && !hasExactKeys(manifest, [...baseKeys, 'recoveryAt'])) {
    return { ok: false, code: 'recovery-manifest-schema-invalid' };
  }
  if (hasRecoveryAt && !isValidRecoveryAt(manifest.recoveryAt)) {
    return { ok: false, code: 'recovery-manifest-recovery-at-invalid' };
  }
  if (manifest.schema !== MANIFEST_SCHEMA
    || !hasExactKeys(manifest.target, ['path', 'templateId', 'expectedRawSha256'])
    || !Array.isArray(manifest.sources) || !Array.isArray(manifest.recordMap)) {
    return { ok: false, code: 'recovery-manifest-schema-invalid' };
  }
  const config = STATE_DOC_SHARDS[templateId];
  if (!config || !['LogV1', 'ProgressV1', 'TaskListV1'].includes(templateId)
    || manifest.target.path !== targetPath || manifest.target.templateId !== templateId
    || !/^[a-f0-9]{64}$/.test(String(manifest.target.expectedRawSha256 || ''))
    || manifest.target.expectedRawSha256 !== hashBytes(targetBytes)) return { ok: false, code: 'recovery-manifest-target-invalid' };
  const sources = readRecoverySourceBuffers(options.repoRoot, manifest.sources, targetPath, targetBytes);
  if (!sources.ok) return sources;
  const mapping = validateRecoveryRecordMap({
    targetBytes, templateId, targetPath, sources: manifest.sources,
    sourceBuffers: sources.buffers, recordMap: manifest.recordMap,
  });
  if (!mapping.ok) return mapping;
  return {
    ok: true, manifest, sourceBuffers: sources.buffers, units: mapping.units,
    records: mapping.records, prefixSpan: mapping.prefixSpan, prefixBytes: mapping.prefixBytes,
    manifestRawSha256: hashBytes(options.manifestBytes || Buffer.alloc(0)),
  };
}

function validateRecoveryRecordMap(options = {}) {
  const { targetBytes, templateId, targetPath, sources, sourceBuffers, recordMap } = options;
  const config = STATE_DOC_SHARDS[templateId];
  if (!config || !Buffer.isBuffer(targetBytes) || !Array.isArray(sourceBuffers) || !Array.isArray(recordMap)) {
    return { ok: false, code: 'recovery-map-input-invalid' };
  }
  let rawText;
  try { rawText = UTF8.decode(targetBytes); } catch { return { ok: false, code: 'recovery-target-encoding-invalid' }; }
  if (!Buffer.from(rawText, 'utf8').equals(targetBytes)) return { ok: false, code: 'recovery-target-encoding-invalid' };
  const recent = locateSectionBounds(rawText, config.recentEntriesSection, 2);
  if (recent.status !== 'found' || !recent.bounds) return { ok: false, code: 'recovery-recent-section-invalid' };
  const recentBody = rawText.slice(recent.bounds.bodyStart, recent.bounds.end);
  const shape = analyzeRecentEntries(recentBody, templateId);
  if (shape.hasFencedCode || shape.isEmptySentinel || shape.headings.length === 0) return { ok: false, code: 'recovery-recent-structure-invalid' };
  const lineRanges = getLineRanges(recentBody);
  const baseByte = Buffer.byteLength(rawText.slice(0, recent.bounds.bodyStart), 'utf8');
  const headings = shape.headings.map((heading, index) => {
    const start = lineRanges[heading.startLine]?.start;
    const end = shape.headings[index + 1] ? lineRanges[shape.headings[index + 1].startLine]?.start : recentBody.length;
    if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) return null;
    const label = String(heading.heading || '').replace(/^\s*###\s+/, '').trim();
    const recordId = parseHeadingBracketSuffix(label).canonical;
    return makeUnit(`heading:${index}`, 'heading', baseByte, recentBody, start, end, { recordId });
  });
  if (headings.some((unit) => !unit || !unit.recordId)) return { ok: false, code: 'recovery-heading-invalid' };
  const tableRows = [];
  for (let tableIndex = 0; tableIndex < shape.tables.length; tableIndex += 1) {
    const rows = shape.tables[tableIndex].rows || [];
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
      const range = lineRanges[rows[rowIndex].lineIndex];
      if (!range) return { ok: false, code: 'recovery-table-span-invalid' };
      tableRows.push(makeUnit(`table-row:${tableIndex}:${rowIndex}`, 'table-row', baseByte, recentBody, range.start, range.end, {}));
    }
  }
  const listEntries = [];
  for (let index = 0; index < shape.listEntries.length; index += 1) {
    const range = lineRanges[shape.listEntries[index].lineIndex];
    if (!range) return { ok: false, code: 'recovery-list-span-invalid' };
    listEntries.push(makeUnit(`list-entry:${index}`, 'list-entry', baseByte, recentBody, range.start, range.end, {}));
  }
  const units = templateId === 'LogV1' ? headings : [...headings, ...tableRows, ...listEntries];
  if (recordMap.length !== units.length) return { ok: false, code: 'recovery-map-coverage-invalid' };
  const records = [];
  const prefixUnits = [];
  const recordIds = new Set();
  const ordinalsByShard = new Map();
  const nextOrdinalByShard = new Map();
  const shardPatterns = [config.currentShardPattern, config.recoveryShardPattern].filter(Boolean);
  const firstHeading = headings[0];
  const firstHeadingDestination = recordMap[0]?.destination;
  const currentSourceIndex = sources.findIndex((source) => source.kind === 'current-index-span');
  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index];
    const entry = recordMap[index];
    const isLeadingListEntry = unit.kind === 'list-entry' && unit.byteEnd <= firstHeading.byteStart;
    const destinationValid = isLeadingListEntry
      ? entry?.destination?.recordId === null && entry?.destination?.recordOrdinal === null
      : typeof entry?.destination?.recordId === 'string'
        && Number.isSafeInteger(entry?.destination?.recordOrdinal) && entry.destination.recordOrdinal >= 0;
    if (!hasExactKeys(entry, ['unitKey', 'sourceSpan', 'ordinal', 'destination'])
      || !hasExactKeys(entry.sourceSpan, ['sourceIndex', 'byteStart', 'byteEnd'])
      || !hasExactKeys(entry.destination, ['shardPath', 'recordId', 'recordOrdinal'])
      || entry.unitKey !== unit.unitKey || entry.ordinal !== index
      || !Number.isSafeInteger(entry.sourceSpan.sourceIndex)
      || !Number.isSafeInteger(entry.sourceSpan.byteStart) || !Number.isSafeInteger(entry.sourceSpan.byteEnd)
      || entry.sourceSpan.sourceIndex < 0 || entry.sourceSpan.sourceIndex >= sourceBuffers.length
      || entry.sourceSpan.byteStart < 0 || entry.sourceSpan.byteEnd <= entry.sourceSpan.byteStart
      || entry.sourceSpan.byteEnd > sourceBuffers[entry.sourceSpan.sourceIndex].length
      || !shardPatterns.some((pattern) => isSafeShardPath(entry.destination.shardPath, pattern))
      || !destinationValid) {
      return { ok: false, code: 'recovery-map-entry-invalid' };
    }
    const sourceBytes = sourceBuffers[entry.sourceSpan.sourceIndex].subarray(entry.sourceSpan.byteStart, entry.sourceSpan.byteEnd);
    if (!sourceBytes.equals(unit.bytes)) return { ok: false, code: 'recovery-map-source-span-mismatch' };
    if (sources?.[entry.sourceSpan.sourceIndex]?.kind === 'current-index-span'
      && (entry.sourceSpan.byteStart !== unit.byteStart || entry.sourceSpan.byteEnd !== unit.byteEnd)) {
      return { ok: false, code: 'recovery-map-current-source-offset-mismatch' };
    }
    unit.destination = entry.destination;
    if (unit.kind === 'heading') {
      if (entry.destination.recordId !== unit.recordId || recordIds.has(unit.recordId)) return { ok: false, code: 'recovery-map-record-id-mismatch' };
      recordIds.add(unit.recordId);
      const expectedOrdinal = nextOrdinalByShard.get(entry.destination.shardPath) || 0;
      if (entry.destination.recordOrdinal !== expectedOrdinal) return { ok: false, code: 'recovery-map-record-order-invalid' };
      nextOrdinalByShard.set(entry.destination.shardPath, expectedOrdinal + 1);
      const ordinals = ordinalsByShard.get(entry.destination.shardPath) || new Set();
      if (ordinals.has(entry.destination.recordOrdinal)) return { ok: false, code: 'recovery-map-record-ordinal-duplicate' };
      ordinals.add(entry.destination.recordOrdinal);
      ordinalsByShard.set(entry.destination.shardPath, ordinals);
      records.push({
        shardPath: entry.destination.shardPath, recordId: entry.destination.recordId,
        recordOrdinal: entry.destination.recordOrdinal, byteStart: unit.byteStart,
        byteEnd: unit.byteEnd, bytes: unit.bytes,
      });
    } else if (isLeadingListEntry) {
      if (entry.destination.shardPath !== firstHeadingDestination?.shardPath
        || entry.sourceSpan.sourceIndex !== currentSourceIndex
        || entry.sourceSpan.byteStart !== unit.byteStart
        || entry.sourceSpan.byteEnd !== unit.byteEnd) {
        return { ok: false, code: 'recovery-map-preamble-destination-invalid' };
      }
      prefixUnits.push(unit);
    } else {
      const parents = headings.filter((heading) => unit.byteStart >= heading.byteStart && unit.byteEnd <= heading.byteEnd);
      if (parents.length !== 1 || !sameDestination(entry.destination, parents[0].destination)) {
        return { ok: false, code: 'recovery-map-parent-mismatch' };
      }
    }
  }
  const counts = new Map();
  for (const record of records) counts.set(record.shardPath, (counts.get(record.shardPath) || 0) + 1);
  for (const [file, ordinals] of ordinalsByShard) {
    const count = counts.get(file) || 0;
    if (count === 0 || count > config.maxEntries || ordinals.size !== count) return { ok: false, code: 'recovery-map-shard-limit-invalid' };
    for (let ordinal = 0; ordinal < count; ordinal += 1) if (!ordinals.has(ordinal)) return { ok: false, code: 'recovery-map-record-order-invalid' };
  }
  if (targetPath && sources.some((source) => source.kind === 'current-index-span' && source.path !== targetPath)) {
    return { ok: false, code: 'recovery-map-current-source-path-invalid' };
  }
  const prefixSpan = { sourceIndex: currentSourceIndex, byteStart: firstHeading.byteStart, byteEnd: firstHeading.byteStart };
  const prefixStart = getRecentBodyByteStart(rawText, recent.bounds.bodyStart);
  if (!Number.isSafeInteger(prefixStart) || prefixStart > prefixSpan.byteStart) return { ok: false, code: 'recovery-map-preamble-span-invalid' };
  prefixSpan.byteStart = prefixStart;
  const prefixBytes = targetBytes.subarray(prefixSpan.byteStart, prefixSpan.byteEnd);
  for (const unit of prefixUnits) {
    if (unit.byteStart < prefixSpan.byteStart || unit.byteEnd > prefixSpan.byteEnd) {
      return { ok: false, code: 'recovery-map-preamble-span-invalid' };
    }
  }
  return { ok: true, units, records, prefixSpan, prefixBytes };
}

function readManifestFile(repoRoot, input) {
  const raw = String(input || '');
  if (!raw || raw !== raw.trim() || raw.includes('\0') || raw.includes('\\') || path.isAbsolute(raw)
    || /^[A-Za-z]:/.test(raw) || !/\.json$/i.test(raw)) return { ok: false, code: 'recovery-manifest-path-invalid' };
  const root = realpath(path.resolve(repoRoot));
  const full = path.resolve(root, ...raw.split('/'));
  if (!isInside(root, full)) return { ok: false, code: 'recovery-manifest-path-invalid' };
  const relative = path.relative(root, full);
  let cursor = root;
  try {
    for (const part of relative.split(path.sep).slice(0, -1)) {
      cursor = path.join(cursor, part);
      const stat = fs.lstatSync(cursor);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return { ok: false, code: 'recovery-manifest-path-unsafe' };
    }
    const before = fs.lstatSync(full);
    if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_MANIFEST_BYTES) return { ok: false, code: 'recovery-manifest-file-invalid' };
    const fd = fs.openSync(full, fs.constants.O_RDONLY | Number(fs.constants.O_NOFOLLOW || 0));
    let bytes; let opened; let closed;
    try {
      opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.size > MAX_MANIFEST_BYTES) return { ok: false, code: 'recovery-manifest-file-invalid' };
      bytes = fs.readFileSync(fd);
      closed = fs.fstatSync(fd);
    } finally { fs.closeSync(fd); }
    const after = fs.lstatSync(full);
    if (bytes.length !== opened.size || !sameDocFileIdentity(before, after)
      || !sameDocFileIdentity(opened, closed)
      || !sameDocFileIdentity(closed, after, { crossStatApis: true })) {
      return { ok: false, code: 'recovery-manifest-file-unstable' };
    }
    return { ok: true, bytes, path: relative.split(path.sep).join('/') };
  } catch (error) {
    return { ok: false, code: 'recovery-manifest-file-unreadable', causeCode: error?.code || '' };
  }
}

function makeUnit(unitKey, kind, baseByte, body, start, end, extra) {
  const byteStart = baseByte + Buffer.byteLength(body.slice(0, start), 'utf8');
  const byteEnd = baseByte + Buffer.byteLength(body.slice(0, end), 'utf8');
  return { unitKey, kind, byteStart, byteEnd, bytes: Buffer.from(body.slice(start, end), 'utf8'), ...extra };
}

function getRecentBodyByteStart(text, characterStart) {
  return Buffer.byteLength(text.slice(0, characterStart), 'utf8');
}

function getLineRanges(text) {
  const ranges = []; let start = 0;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    const end = newline < 0 ? text.length : newline + 1;
    ranges.push({ start, end }); start = end;
  }
  if (text.length === 0 || text.endsWith('\n')) ranges.push({ start: text.length, end: text.length });
  return ranges;
}

function isSafeShardPath(value, pattern) {
  if (typeof value !== 'string' || !value || value !== value.trim() || value.includes('\\') || value.includes('\0')
    || value.startsWith('/') || /^[A-Za-z]:/.test(value) || !/\.md$/i.test(value)) return false;
  if (value.split('/').some((part) => !part || part === '.' || part === '..')) return false;
  const sourcePattern = String(pattern || '');
  if (sourcePattern.startsWith('^') && sourcePattern.endsWith('$')) {
    try { return new RegExp(sourcePattern).test(value); } catch { return false; }
  }
  const expression = sourcePattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace('YYYY', '\\d{4}')
    .replace('MM', '(?:0[1-9]|1[0-2])')
    .replace('DD', '(?:0[1-9]|[12]\\d|3[01])')
    .replace('<module>', '[a-z0-9][a-z0-9-]*');
  return new RegExp(`^${expression}$`).test(value);
}

function sameDestination(left, right) {
  return left.shardPath === right.shardPath && left.recordId === right.recordId && left.recordOrdinal === right.recordOrdinal;
}

function hashBytes(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function isValidRecoveryAt(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}
function hasExactKeys(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort(); const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}
function realpath(value) { return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value); }
function isInside(root, value) {
  const relative = path.relative(root, value);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

module.exports = { MANIFEST_SCHEMA, readStateIndexRecoveryManifest, validateStateIndexRecoveryManifest, validateRecoveryRecordMap };
