// @aiep managed-state-recovery-and-optional-create-plan#feature/doc-history-adoption-proof
const crypto = require('crypto');
const { scanHeadings } = require('./DocSectionLocator.js');
const { hashRawDocumentContent } = require('./DocOperationProof.js');

const MANIFEST_SCHEMA = 'DocHistoryAdoptionManifestV1';
const PROOF_OPERATION = 'doc.history.adopt.apply';
const MANIFEST_KEYS = ['schema', 'source', 'targets', 'recordMap'];
const SOURCE_KEYS = ['commit', 'path', 'blobOid', 'rawSha256'];
const TARGET_KEYS = ['file', 'rawSha256'];
const MAP_KEYS = ['recordId', 'targetFile'];
const PROOF_KEYS = [
  'opId', 'operation', 'phase', 'file', 'template', 'templateHash', 'beforeHash', 'afterHash',
  'inputHash', 'previewHash', 'sessionId', 'changedRangeHint', 'reason', 'command', 'datetime',
  'source', 'targets', 'recordMap', 'engineSnapshot', 'gateValidation',
];

function validateDocMigrationManifest(input) {
  if (!hasExactKeys(input, MANIFEST_KEYS) || input.schema !== MANIFEST_SCHEMA) return invalid('manifest-schema-invalid');
  const source = input.source;
  if (!hasExactKeys(source, SOURCE_KEYS)
    || !isObjectId(source.commit)
    || !isSafeRepoPath(source.path)
    || !isObjectId(source.blobOid)
    || source.blobOid.length !== source.commit.length
    || !isSha256Hex(source.rawSha256)) return invalid('manifest-source-invalid');
  if (!Array.isArray(input.targets) || input.targets.length === 0 || input.targets.length > 256) return invalid('manifest-targets-invalid');
  const targetFiles = new Set();
  const targets = [];
  for (const target of input.targets) {
    if (!hasExactKeys(target, TARGET_KEYS) || !isSafeRepoPath(target.file) || !isSha256Hex(target.rawSha256)) return invalid('manifest-target-invalid');
    if (targetFiles.has(target.file)) return invalid('manifest-target-duplicate');
    targetFiles.add(target.file);
    targets.push({ file: target.file, rawSha256: target.rawSha256 });
  }
  if (!Array.isArray(input.recordMap) || input.recordMap.length === 0 || input.recordMap.length > 10000) return invalid('manifest-record-map-invalid');
  const recordIds = new Set();
  const targetIndexes = new Map(targets.map((item, index) => [repoPathKey(item.file), index]));
  const recordIdsByTarget = new Map(targets.map((item) => [item.file, []]));
  const usedTargets = new Set();
  let previousTargetIndex = -1;
  const recordMap = [];
  for (const row of input.recordMap) {
    const targetKey = repoPathKey(row?.targetFile);
    if (!hasExactKeys(row, MAP_KEYS) || !isLogRecordId(row.recordId) || !targetIndexes.has(targetKey)) return invalid('manifest-record-map-row-invalid');
    if (recordIds.has(row.recordId)) return invalid('manifest-record-duplicate');
    recordIds.add(row.recordId);
    const targetIndex = targetIndexes.get(targetKey);
    if (targetIndex < previousTargetIndex) return invalid('manifest-target-order-invalid');
    previousTargetIndex = targetIndex;
    const targetFile = targets[targetIndex].file;
    usedTargets.add(targetFile);
    recordIdsByTarget.get(targetFile).push(row.recordId);
    recordMap.push({ recordId: row.recordId, targetFile });
  }
  if (usedTargets.size !== targets.length) return invalid('manifest-target-unused');
  return {
    ok: true,
    value: {
      schema: MANIFEST_SCHEMA,
      source: { commit: source.commit, path: source.path, blobOid: source.blobOid, rawSha256: source.rawSha256 },
      targets,
      recordMap,
    },
  };
}

function parseStrictJson(text) {
  const source = String(text);
  try {
    let index = 0;
    let nodes = 0;
    const whitespace = () => { while (/\s/.test(source[index] || '')) index += 1; };
    const string = () => {
      const start = index++;
      while (index < source.length) {
        if (source[index] === '\\') index += 2;
        else if (source[index++] === '"') return JSON.parse(source.slice(start, index));
      }
      throw new Error('json-string-invalid');
    };
    const value = (depth = 0) => {
      if (++nodes > 10000 || depth > 64) throw new Error('json-limit');
      whitespace();
      if (source[index] === '{') {
        index += 1;
        const keys = new Set();
        whitespace();
        while (source[index] !== '}') {
          if (source[index] !== '"') throw new Error('json-key-invalid');
          const key = string();
          if (keys.has(key)) throw new Error('json-duplicate-key');
          keys.add(key);
          whitespace();
          if (source[index++] !== ':') throw new Error('json-colon-invalid');
          value(depth + 1);
          whitespace();
          if (source[index] === ',') { index += 1; whitespace(); continue; }
          if (source[index] !== '}') throw new Error('json-object-invalid');
        }
        index += 1;
        return;
      }
      if (source[index] === '[') {
        index += 1;
        whitespace();
        while (source[index] !== ']') {
          value(depth + 1);
          whitespace();
          if (source[index] === ',') { index += 1; whitespace(); continue; }
          if (source[index] !== ']') throw new Error('json-array-invalid');
        }
        index += 1;
        return;
      }
      if (source[index] === '"') { string(); return; }
      const primitive = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(source.slice(index));
      if (!primitive) throw new Error('json-value-invalid');
      index += primitive[0].length;
    };
    value();
    whitespace();
    if (index !== source.length) throw new Error('json-trailing-data');
    return { ok: true, value: JSON.parse(source) };
  } catch (error) {
    return invalid(String(error?.message || 'json-invalid'));
  }
}

function parseLogV1RecordSpans(value) {
  const decoded = decodeUtf8Bytes(value);
  if (!decoded.ok) return decoded;
  const headings = scanHeadings(decoded.text);
  const recordsSections = headings.filter((item) => item.level === 2 && item.id === 'records');
  if (recordsSections.length !== 1) return invalid('records-section-not-unique');
  const section = recordsSections[0];
  const sectionEnd = headings.find((item) => item.line > section.line && item.level <= 2);
  const endLine = sectionEnd ? sectionEnd.line : decoded.lines.length;
  const records = headings.filter((item) => item.level === 3 && item.line > section.line && item.line < endLine);
  if (records.length === 0) return invalid('records-empty');
  const lineStarts = getByteLineStarts(decoded.bytes);
  const seen = new Set();
  const spans = [];
  for (let index = 0; index < records.length; index += 1) {
    const heading = records[index];
    const line = decoded.lines[heading.line] || '';
    const lineMatch = /^ {0,3}###\s+(\d{4}-\d{2}-\d{2}-[1-9]\d*)\s+\[[^\]\r\n]+\][ \t]*\r?$/.exec(line);
    if (!lineMatch || lineMatch[1] !== heading.id || !isLogRecordId(heading.id)) return invalid('record-heading-invalid');
    if (seen.has(heading.id)) return invalid('record-heading-duplicate');
    seen.add(heading.id);
    const next = headings.find((item) => item.line > heading.line && item.level <= 3);
    const spanEndLine = next ? next.line : endLine;
    const start = lineStarts[heading.line];
    const end = lineStarts[spanEndLine] ?? decoded.bytes.length;
    if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) return invalid('record-span-invalid');
    spans.push({ id: heading.id, start, end, bytes: decoded.bytes.subarray(start, end) });
  }
  return { ok: true, bytes: decoded.bytes, text: decoded.text, headings, records: spans };
}

function buildDocMigrationOrigin({ manifest: rawManifest, sourceBytes, sourceBlobOid, targetBytesByFile }) {
  const checked = validateDocMigrationManifest(rawManifest);
  if (!checked.ok) return checked;
  const manifest = checked.value;
  const sourceBuffer = asBuffer(sourceBytes);
  if (!sourceBuffer || sourceBlobOid !== manifest.source.blobOid) return invalid('source-blob-mismatch');
  if (hashRawDocumentContent(sourceBuffer).slice('sha256:'.length) !== manifest.source.rawSha256) return invalid('source-raw-hash-mismatch');
  const source = parseLogV1RecordSpans(sourceBuffer);
  if (!source.ok) return source;
  const sourceRecordsById = new Map(source.records.map((record) => [record.id, record]));
  if (manifest.recordMap.length !== source.records.length
    || manifest.recordMap.some((item, index) => item.recordId !== source.records[index].id)) return invalid('source-record-map-incomplete');

  const targetOrigins = [];
  for (const target of manifest.targets) {
    const targetBytes = getTargetBytes(targetBytesByFile, target.file);
    if (!targetBytes) return invalid('target-bytes-missing', target.file);
    if (hashRawDocumentContent(targetBytes).slice('sha256:'.length) !== target.rawSha256) return invalid('target-raw-hash-mismatch', target.file);
    const parsedTarget = parseLogV1RecordSpans(targetBytes);
    if (!parsedTarget.ok) return invalid(parsedTarget.code, target.file);
    const mapped = manifest.recordMap.filter((row) => row.targetFile === target.file);
    if (mapped.length !== parsedTarget.records.length
      || mapped.some((row, index) => row.recordId !== parsedTarget.records[index].id)) return invalid('target-record-map-mismatch', target.file);
    const gaps = [];
    let cursor = 0;
    for (let index = 0; index < mapped.length; index += 1) {
      const targetRecord = parsedTarget.records[index];
      const sourceRecord = sourceRecordsById.get(mapped[index].recordId);
      if (!sourceRecord || !targetRecord.bytes.equals(sourceRecord.bytes)) return invalid('target-record-span-mismatch', target.file);
      gaps.push(targetBytes.subarray(cursor, targetRecord.start).toString('base64'));
      cursor = targetRecord.end;
    }
    gaps.push(targetBytes.subarray(cursor).toString('base64'));
    const reconstructed = rebuildTargetBytes(mapped, source.records, gaps);
    if (!reconstructed || !reconstructed.equals(targetBytes)) return invalid('target-reconstruction-mismatch', target.file);
    const hash = hashRawDocumentContent(reconstructed);
    if (reconstructed.length !== targetBytes.length || hash.slice('sha256:'.length) !== target.rawSha256) return invalid('target-reconstruction-hash-mismatch', target.file);
    targetOrigins.push({
      file: target.file,
      initialRawHash: hash,
      byteLength: reconstructed.length,
      recordIds: mapped.map((row) => row.recordId),
      layoutGaps: gaps,
      initialBytes: reconstructed,
    });
  }
  return {
    ok: true,
    manifest,
    source: { ...manifest.source, byteLength: sourceBuffer.length },
    sourceRecordCount: source.records.length,
    targets: targetOrigins,
    recordMap: manifest.recordMap,
  };
}

function verifyDocMigrationProof(proof, sourceBytes, sourceBlobOid) {
  if (!hasExactKeys(proof, PROOF_KEYS)
    || !/^docop_[A-Za-z0-9_-]{1,160}$/.test(String(proof.opId || ''))
    || proof.operation !== PROOF_OPERATION
    || proof.phase !== 'apply'
    || proof.file !== ''
    || proof.template !== 'LogV1'
    || proof.templateHash !== ''
    || proof.beforeHash !== null
    || proof.afterHash !== ''
    || typeof proof.reason !== 'string' || !proof.reason.trim()
    || !isSha256Prefixed(proof.inputHash)
    || !isSha256Prefixed(proof.previewHash)
    || proof.sessionId !== ''
    || !isExactCommand(proof.command)
    || !Number.isFinite(Date.parse(String(proof.datetime || '')))) return invalid('proof-schema-invalid');
  if (!isSuccessfulEngineSnapshot(proof.engineSnapshot)) return invalid('proof-engine-snapshot-invalid');
  if (!hasExactKeys(proof.source, [...SOURCE_KEYS, 'byteLength'])
    || !Number.isSafeInteger(proof.source.byteLength)
    || proof.source.byteLength < 0) return invalid('proof-source-invalid');
  if (!Array.isArray(proof.targets) || proof.targets.length === 0) return invalid('proof-targets-invalid');
  const targets = [];
  const fileIdentities = new Map();
  for (const target of proof.targets) {
    if (!hasExactKeys(target, ['file', 'templateId', 'templateHash', 'initialRawHash', 'byteLength', 'identity', 'layoutGaps'])
      || !isSafeRepoPath(target.file)
      || target.templateId !== 'LogV1'
      || typeof target.templateHash !== 'string' || !target.templateHash
      || !isSha256Prefixed(target.initialRawHash)
      || !Number.isSafeInteger(target.byteLength) || target.byteLength < 0
      || !isIdentity(target.identity)
      || target.identity.size !== String(target.byteLength)
      || !Array.isArray(target.layoutGaps)) return invalid('proof-target-invalid');
    fileIdentities.set(target.file, target.identity);
    targets.push({ file: target.file, rawSha256: target.initialRawHash.slice('sha256:'.length) });
  }
  const checkedManifest = validateDocMigrationManifest({
    schema: MANIFEST_SCHEMA,
    source: { commit: proof.source.commit, path: proof.source.path, blobOid: proof.source.blobOid, rawSha256: proof.source.rawSha256 },
    targets,
    recordMap: proof.recordMap,
  });
  if (!checkedManifest.ok) return invalid(`proof-${checkedManifest.code}`);
  if (proof.source.byteLength !== asBuffer(sourceBytes)?.length
    || sourceBlobOid !== proof.source.blobOid
    || hashRawDocumentContent(asBuffer(sourceBytes) || Buffer.alloc(0)).slice('sha256:'.length) !== proof.source.rawSha256) return invalid('proof-source-bytes-mismatch');
  const source = parseLogV1RecordSpans(sourceBytes);
  if (!source.ok) return source;
  const sourceRecordsById = new Map(source.records.map((record) => [record.id, record]));
  if (proof.recordMap.length !== source.records.length
    || proof.recordMap.some((row, index) => row.recordId !== source.records[index].id)) return invalid('proof-source-record-map-mismatch');
  const targetsByFile = new Map(proof.targets.map((item) => [item.file, item]));
  const initialBytesByFile = new Map();
  for (const target of proof.targets) {
    const mapped = proof.recordMap.filter((row) => row.targetFile === target.file);
    if (target.layoutGaps.length !== mapped.length + 1 || !target.layoutGaps.every(isCanonicalBase64)) return invalid('proof-layout-gaps-invalid', target.file);
    const bytes = rebuildTargetBytes(mapped, source.records, target.layoutGaps);
    if (!bytes || bytes.length !== target.byteLength || hashRawDocumentContent(bytes) !== target.initialRawHash) return invalid('proof-target-reconstruction-mismatch', target.file);
    const parsed = parseLogV1RecordSpans(bytes);
    if (!parsed.ok) return invalid(parsed.code, target.file);
    if (mapped.length !== parsed.records.length || mapped.some((row, index) => row.recordId !== parsed.records[index].id)) return invalid('proof-target-record-map-mismatch', target.file);
    for (let index = 0; index < mapped.length; index += 1) {
      const sourceRecord = sourceRecordsById.get(mapped[index].recordId);
      if (!sourceRecord || !parsed.records[index].bytes.equals(sourceRecord.bytes)) return invalid('proof-target-record-span-mismatch', target.file);
    }
    initialBytesByFile.set(target.file, bytes);
  }
  if (targetsByFile.size !== checkedManifest.value.targets.length) return invalid('proof-target-duplicate');
  const gate = proof.gateValidation;
  if (!hasExactKeys(gate, ['allTargetsPassed', 'targets']) || gate.allTargetsPassed !== true || !Array.isArray(gate.targets)
    || gate.targets.length !== proof.targets.length) return invalid('proof-gate-record-invalid');
  for (let index = 0; index < gate.targets.length; index += 1) {
    const row = gate.targets[index];
    if (!hasExactKeys(row, ['file', 'passed', 'warningCount', 'diagnosticIds'])
      || row.file !== proof.targets[index].file
      || row.passed !== true
      || !Number.isSafeInteger(row.warningCount) || row.warningCount < 0
      || !Array.isArray(row.diagnosticIds) || !row.diagnosticIds.every((item) => typeof item === 'string')) return invalid('proof-gate-record-invalid');
  }
  if (proof.inputHash !== hashCanonical(checkedManifest.value)) return invalid('proof-input-hash-mismatch');
  const previewHash = hashCanonical(buildPreviewBinding({
    inputHash: proof.inputHash,
    source: proof.source,
    targets: proof.targets,
    recordMap: proof.recordMap,
    engineSnapshot: proof.engineSnapshot,
    gateValidation: proof.gateValidation,
  }));
  if (proof.previewHash !== previewHash) return invalid('proof-preview-hash-mismatch');
  return {
    ok: true,
    manifest: checkedManifest.value,
    sourceRecordCount: source.records.length,
    targets: proof.targets.map((item) => ({
      file: item.file,
      initialRawHash: item.initialRawHash,
      byteLength: item.byteLength,
      templateId: item.templateId,
      templateHash: item.templateHash,
      identity: fileIdentities.get(item.file),
      initialBytes: initialBytesByFile.get(item.file),
      recordCount: proof.recordMap.filter((row) => row.targetFile === item.file).length,
    })),
    recordMap: proof.recordMap,
  };
}

function buildPreviewBinding(value) {
  return {
    schema: 'DocHistoryAdoptionPreviewV1',
    inputHash: value.inputHash,
    source: value.source,
    targets: value.targets.map((item) => ({
      file: item.file,
      templateId: item.templateId,
      templateHash: item.templateHash,
      initialRawHash: item.initialRawHash,
      byteLength: item.byteLength,
      identity: item.identity,
      layoutGaps: item.layoutGaps,
    })),
    recordMap: value.recordMap,
    engineSnapshot: value.engineSnapshot,
    gateValidation: value.gateValidation,
  };
}

function hashCanonical(value) {
  return hashRawDocumentContent(Buffer.from(stableStringify(value), 'utf8'));
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function rebuildTargetBytes(mapped, sourceRecords, gaps) {
  if (!Array.isArray(mapped) || !Array.isArray(gaps) || gaps.length !== mapped.length + 1) return null;
  const parts = [];
  for (let index = 0; index < mapped.length; index += 1) {
    const gap = decodeCanonicalBase64(gaps[index]);
    const sourceRecord = sourceRecords[indexOfRecord(sourceRecords, mapped[index].recordId)];
    if (!gap || !sourceRecord) return null;
    parts.push(gap, sourceRecord.bytes);
  }
  const tail = decodeCanonicalBase64(gaps.at(-1));
  if (!tail) return null;
  parts.push(tail);
  return Buffer.concat(parts);
}

function decodeUtf8Bytes(value) {
  const bytes = asBuffer(value);
  if (!bytes || (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)) return invalid('utf8-bytes-invalid');
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) return invalid('utf8-roundtrip-invalid');
  return { ok: true, bytes, text, lines: text.split('\n') };
}

function getByteLineStarts(bytes) {
  const starts = [0];
  for (let index = 0; index < bytes.length; index += 1) if (bytes[index] === 0x0a) starts.push(index + 1);
  return starts;
}

function getTargetBytes(targetBytesByFile, file) {
  const value = targetBytesByFile instanceof Map ? targetBytesByFile.get(file) : targetBytesByFile?.[file];
  return asBuffer(value);
}

function indexOfRecord(records, id) {
  return records.findIndex((record) => record.id === id);
}

function decodeCanonicalBase64(value) {
  if (!isCanonicalBase64(value)) return null;
  return Buffer.from(value, 'base64');
}

function isCanonicalBase64(value) {
  return typeof value === 'string' && Buffer.from(value, 'base64').toString('base64') === value;
}

function isExactCommand(value) {
  return hasExactKeys(value, ['subcommand', 'phase'])
    && value.subcommand === 'doc adopt-history'
    && value.phase === 'apply';
}

function isIdentity(value) {
  return hasExactKeys(value, ['dev', 'ino', 'size', 'nlink'])
    && ['dev', 'ino', 'size', 'nlink'].every((key) => /^\d+$/.test(String(value[key] || '')))
    && value.nlink === '1';
}

function asBuffer(value) {
  return Buffer.isBuffer(value) ? value : null;
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isSuccessfulEngineSnapshot(snapshot) {
  return isPlainObject(snapshot)
    && typeof snapshot.engineVersion === 'string' && Boolean(snapshot.engineVersion.trim())
    && (snapshot.engineMode === 'source' || snapshot.engineMode === 'pkg')
    && typeof snapshot.engineRoot === 'string' && Boolean(snapshot.engineRoot)
    && typeof snapshot.engineEntry === 'string'
    && typeof snapshot.engineExecutable === 'string'
    && typeof snapshot.constantsHash === 'string'
    && isSha256Prefixed(snapshot.allowlistHash)
    && isSha256Prefixed(snapshot.integrityManifestHash)
    && isSha256Prefixed(snapshot.engineBuildId)
    && snapshot.ok === true
    && Array.isArray(snapshot.issues) && snapshot.issues.length === 0;
}

function hasExactKeys(value, keys) {
  if (!isPlainObject(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function isObjectId(value) {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}

function isSha256Hex(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function isSha256Prefixed(value) {
  return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
}

function isLogRecordId(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}-[1-9]\d*$/.test(value);
}

function isSafeRepoPath(value) {
  return typeof value === 'string'
    && value === value.trim()
    && value.length > 0
    && !value.includes('\0')
    && !value.includes('\\')
    && !/[\u0000-\u001f\u007f:]/.test(value)
    && !value.startsWith('/')
    && !/^[A-Za-z]:/.test(value)
    && value.toLowerCase().endsWith('.md')
    && value.split('/').every((part) => part && part !== '.' && part !== '..');
}

function repoPathKey(value) {
  const normalized = String(value || '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function invalid(code, file = '') {
  return { ok: false, code, ...(file ? { file } : {}) };
}

module.exports = {
  MANIFEST_SCHEMA,
  PROOF_OPERATION,
  buildDocMigrationOrigin,
  buildPreviewBinding,
  hashCanonical,
  parseLogV1RecordSpans,
  parseStrictJson,
  validateDocMigrationManifest,
  verifyDocMigrationProof,
};
