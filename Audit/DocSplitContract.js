// @aiep doc-command-safety-efficiency-remediation-plan#feature/split-help-contract
const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');
const { normalizePath } = require('./FileUtils.js');
const { hashDocInput } = require('./DocOperationBinding.js');
const { matchesDocFilePath } = require('./DocProofFileIdentity.js');

const SPLIT_OPID_RE = /^docop_[A-Za-z0-9_-]{1,160}$/;
const SPLIT_SHA256_RE = /^sha256:[a-f0-9]{64}$/;

function findSectionBounds(markdown, sectionId, level = 2) {
  const lines = String(markdown || '').split('\n');
  const prefix = `${'#'.repeat(level)} `;
  let headingLine = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith(prefix)) continue;
    if (normalizeHeadingId(lines[i].slice(prefix.length)) === sectionId) {
      headingLine = i;
      break;
    }
  }
  if (headingLine < 0) return null;
  let endLine = lines.length;
  const stop = /^#{1,6}\s+/;
  for (let i = headingLine + 1; i < lines.length; i += 1) {
    const match = lines[i].match(/^#+/);
    if (stop.test(lines[i]) && match && match[0].length <= level) {
      endLine = i;
      break;
    }
  }
  return { headingLine: headingLine + 1, endLine };
}

function sectionHasSubsection(markdown, bounds, subsectionId) {
  const lines = String(markdown || '').split('\n').slice(bounds.headingLine, bounds.endLine);
  return lines.some((line) => line.startsWith('### ') && normalizeHeadingId(line.slice(4)) === subsectionId);
}

function normalizeHeadingId(headingText) {
  const raw = String(headingText || '').trim();
  const bracketIndex = raw.indexOf(' [');
  return bracketIndex >= 0 ? raw.slice(0, bracketIndex).trim() : raw;
}

function normalizePositiveInteger(value, optionName) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return { error: `${optionName} 需要正整数。` };
  return { value: n };
}

function isPlainHeadingId(value) {
  return /^[A-Za-z][A-Za-z0-9_-]*$/.test(String(value || ''));
}

function isSafeSubsectionTitle(value) {
  return !/[\[\]\r\n\u0000-\u001f\u007f]/.test(String(value || ''));
}

function isFencedCodeLine(lines, targetIndex) {
  let fence = null;
  for (let index = 0; index <= targetIndex; index += 1) {
    const match = String(lines[index] || '').match(/^\s*(`{3,}|~{3,})/);
    if (match) {
      const marker = match[1];
      if (!fence) fence = { char: marker[0], length: marker.length };
      else if (marker[0] === fence.char && marker.length >= fence.length) fence = null;
      if (index === targetIndex) return true;
      continue;
    }
    if (index === targetIndex) return Boolean(fence);
  }
  return false;
}

function sha256CanonicalText(text) {
  const normalized = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return `sha256:${crypto.createHash('sha256').update(normalized, 'utf8').digest('hex')}`;
}

function isPlainSplitProofObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function verifyDocSplitSectionProof(payload, expectedFile = '', root = '') {
  if (!isPlainSplitProofObject(payload)) return false;
  if (payload.operation !== 'doc.split-section' || payload.phase !== 'apply') return false;
  if (!SPLIT_OPID_RE.test(String(payload.opId || ''))) return false;
  if (String(payload.sessionId ?? '') !== '') return false;
  if (Object.hasOwn(payload, 'sessionBindingCapsule')) return false;
  if (typeof payload.file !== 'string' || !payload.file.trim()) return false;
  if (expectedFile) {
    const fileMatched = root
      ? matchesDocFilePath(root, normalizePath(payload.file), normalizePath(expectedFile))
      : normalizePath(payload.file) === normalizePath(expectedFile);
    if (!fileMatched) return false;
  }
  if (typeof payload.template !== 'string' || !payload.template.trim()) return false;
  if (!SPLIT_SHA256_RE.test(String(payload.beforeHash || ''))
    || !SPLIT_SHA256_RE.test(String(payload.afterHash || ''))
    || payload.beforeHash === payload.afterHash
    || !SPLIT_SHA256_RE.test(String(payload.inputHash || ''))
    || !SPLIT_SHA256_RE.test(String(payload.previewHash || ''))) {
    return false;
  }
  const cmd = payload.command;
  if (!isPlainSplitProofObject(cmd) || cmd.subcommand !== 'split-section' || cmd.apply !== true) return false;
  if (normalizePath(String(cmd.file || '')) !== normalizePath(payload.file)) return false;
  if (typeof cmd.section !== 'string' || !cmd.section.trim()) return false;
  if (!Number.isInteger(cmd.fromLine) || cmd.fromLine < 1) return false;
  if (!isPlainHeadingId(cmd.newSection) || typeof cmd.title !== 'string' || !cmd.title.trim() || !isSafeSubsectionTitle(cmd.title)) {
    return false;
  }
  const expectedInputHash = hashDocInput({
    file: cmd.file,
    section: cmd.section,
    fromLine: cmd.fromLine,
    newSection: cmd.newSection,
    title: cmd.title,
    apply: true,
  });
  if (payload.inputHash !== expectedInputHash) return false;

  if (Object.hasOwn(payload, 'proofVersion')) {
    if (payload.proofVersion !== 2) return false;
    if (!isPlainSplitProofObject(payload.engineSnapshot)
      || typeof payload.engineSnapshot.engineVersion !== 'string'
      || !payload.engineSnapshot.engineVersion.trim()) {
      return false;
    }
    if (!Array.isArray(payload.operations) || payload.operations.length !== 1) return false;
    const expectedOperation = {
      ordinal: 0,
      section: cmd.section,
      action: 'split-section',
      fields: ['fromLine', 'newSection', 'title'],
      inputHash: payload.inputHash,
    };
    if (!isDeepStrictEqual(payload.operations[0], expectedOperation)) return false;
    if (payload.operationsHash !== hashDocInput(payload.operations)) return false;
    return true;
  }

  // 兼容 0.2.6~0.2.10 未写 proofVersion 的合法 split-section proof，但禁止混入半截 v2 字段。
  return !Object.hasOwn(payload, 'operations') && !Object.hasOwn(payload, 'operationsHash');
}

module.exports = {
  findSectionBounds,
  isFencedCodeLine,
  isPlainHeadingId,
  isSafeSubsectionTitle,
  normalizeHeadingId,
  normalizePositiveInteger,
  sectionHasSubsection,
  sha256CanonicalText,
  verifyDocSplitSectionProof,
};
