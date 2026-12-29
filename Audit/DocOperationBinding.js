// @aiep single-document-logical-transaction-plan#feature/proof
const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');
const { canonicalizeTextBytes } = require('./Template/CanonicalHash.js');
const { sameDocRepoRootIdentity } = require('./DocFileIdentity.js');

function hashDocInput(value) {
  const bytes = canonicalizeTextBytes(Buffer.from(JSON.stringify(sortObject(value || {})), 'utf8'));
  return `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
}

function sortObject(value) {
  if (Array.isArray(value)) return value.map(sortObject);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortObject(value[key])]));
}

function hasNativeDocInput(session) {
  const answers = session?.answers;
  return Boolean(answers && typeof answers === 'object' && !Array.isArray(answers)
    && (Object.hasOwn(answers, 'operations') || answers.action === 'replace-document'
      || (session.operation === 'doc.create' && Object.hasOwn(answers, 'document'))));
}

function buildDocInputBinding(session) {
  if (!hasNativeDocInput(session)) return {};
  const answers = session.answers;
  let operations;
  if (Object.hasOwn(answers, 'operations')) {
    if (!Array.isArray(answers.operations) || !answers.operations.length || answers.operations.length > 32) throw new Error('doc-proof-operations-invalid');
    operations = answers.operations.map((operation, ordinal) => {
      if (!operation || typeof operation !== 'object' || Array.isArray(operation)
        || typeof operation.section !== 'string' || typeof operation.action !== 'string'
        || !operation.fields || typeof operation.fields !== 'object' || Array.isArray(operation.fields)) throw new Error('doc-proof-operation-invalid');
      return {
        ordinal, section: operation.section, action: operation.action,
        fields: Object.keys(operation.fields).sort(),
        ...(Object.hasOwn(operation.fields, 'recordId') ? { selector: { recordId: operation.fields.recordId } } : {}),
        inputHash: hashDocInput(operation),
      };
    });
  } else {
    operations = [{ ordinal: 0, section: '', action: answers.action === 'replace-document' ? 'replace-document' : 'create-document',
      fields: Object.keys(answers).sort(), inputHash: hashDocInput(answers) }];
  }
  return { proofVersion: 2, operations, operationsHash: hashDocInput(operations) };
}

function verifyDocInputBinding(proof, session) {
  if (!proof || !session) return false;
  const native = hasNativeDocInput(session);
  if (!Object.hasOwn(proof, 'proofVersion') || proof.proofVersion === 1) {
    return !native && !Object.hasOwn(proof, 'operations') && !Object.hasOwn(proof, 'operationsHash');
  }
  if (proof.proofVersion !== 2 || !native) return false;
  try {
    const binding = buildDocInputBinding(session);
    return session.inputHash === hashDocInput(session.answers) && proof.inputHash === session.inputHash
      && proof.operationsHash === binding.operationsHash && isDeepStrictEqual(proof.operations, binding.operations);
  } catch { return false; }
}

function verifyDocSessionBinding(proof, session, repoRoot) {
  if (!verifyDocInputBinding(proof, session)) return false;
  if (proof.proofVersion !== 2) return true;
  if (proof.operation !== `${session.operation}.apply` || proof.phase !== 'apply'
    || session.status !== 'applied' || session.phase !== 'apply' || !sameDocRepoRootIdentity(session.repoRoot, repoRoot)
    || proof.sessionId !== session.id || proof.opId !== session.opId || proof.file !== session.file
    || proof.template !== session.templateId || proof.templateHash !== session.templateHash
    || !isDeepStrictEqual(proof.engineSnapshot || null, session.engineSnapshot || null)
    || proof.previewHash !== session.previewHash || proof.command?.sessionId !== session.id
    || proof.command?.phase !== 'apply'
    || !isDeepStrictEqual(proof.acceptanceMigration || null, session.acceptanceMigration || null)) return false;
  if (session.operation === 'doc.update') {
    return proof.beforeHash === session.baseRawHash && proof.afterHash === session.previewRawHash
      && proof.afterHash === session.afterRawHash && proof.command?.section === session.section
      && proof.command?.action === session.action;
  }
  return session.operation === 'doc.create' && proof.beforeHash === null
    && proof.afterHash === session.previewRawHash && proof.afterHash === session.afterRawHash;
}

module.exports = { buildDocInputBinding, verifyDocInputBinding, verifyDocSessionBinding, hashDocInput, hasNativeDocInput };
