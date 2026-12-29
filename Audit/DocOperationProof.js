// @aiep doc-write-boundary-session-pipeline-refactor-plan#feature/proof-boundary
const crypto = require('crypto');

const DOC_OP_DIR = 'doc-ops';

function buildDocOperationProof(payload) {
  const command = payload.command && typeof payload.command === 'object' ? payload.command : {};
  const phase = String(payload.phase || command.phase || '').trim();
  const sessionId = String(payload.sessionId || command.sessionId || '').trim();
  return {
    opId: String(payload.opId || ''),
    operation: String(payload.operation || ''),
    phase,
    file: String(payload.file || ''),
    template: String(payload.template || ''),
    templateHash: String(payload.templateHash || ''),
    beforeHash: Object.hasOwn(payload, 'beforeHash') ? payload.beforeHash : null,
    afterHash: String(payload.afterHash || ''),
    inputHash: String(payload.inputHash || ''),
    previewHash: String(payload.previewHash || ''),
    sessionId,
    changedRangeHint: String(payload.changedRangeHint || ''),
    reason: String(payload.reason || ''),
    command,
    datetime: String(payload.datetime || new Date().toISOString()),
    ...copyExtraFields(payload),
  };
}

function writeDocOperation(hostRoot, opId, payload, options = {}) {
  return require('./DocProofPublication.js').publishProof(hostRoot, opId, `${JSON.stringify(buildDocOperationProof(payload), null, 2)}\n`, options, require('./DocSessionStore.js').proofPublicationStore);
}

function hashRawDocumentContent(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value ?? ''), 'utf8');
  return `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
}

function createDocOperationId() {
  return `docop_${crypto.randomUUID()}`;
}

function copyExtraFields(payload) {
  const reserved = new Set([
    'opId',
    'operation',
    'phase',
    'file',
    'template',
    'templateHash',
    'beforeHash',
    'afterHash',
    'inputHash',
    'previewHash',
    'sessionId',
    'changedRangeHint',
    'reason',
    'command',
    'datetime',
  ]);
  return Object.keys(payload || {}).reduce((acc, key) => {
    if (!reserved.has(key)) acc[key] = payload[key];
    return acc;
  }, {});
}

module.exports = {
  DOC_OP_DIR,
  buildDocOperationProof,
  createDocOperationId,
  hashRawDocumentContent,
  writeDocOperation,
};
