// @aiep docop-short-name-plan#feature/short-name
function findDocOpProofEvidence(item, evidence) {
  const values = [
    item?.id,
    evidence?.files,
    evidence?.tests,
    evidence?.proofPath,
    evidence?.proof,
  ].flatMap(splitEvidenceScalar);
  return values.find(isDocOpProofPath) || '';
}

function splitEvidenceScalar(value) {
  if (Array.isArray(value)) return value.flatMap(splitEvidenceScalar);
  return String(value || '')
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function isDocOpProofPath(value) {
  const normalized = String(value || '').replace(/\\/g, '/');
  return /^docop_[A-Za-z0-9_-]+/.test(normalized) ||
    isDocOpProofReference(normalized);
}

function isDocOpProofReference(value) {
  return typeof value === 'string' && /^\.openfsn\/aiaudit\/doc-ops\/docop_[A-Za-z0-9_-]+\.json$/.test(value);
}

module.exports = {
  findDocOpProofEvidence,
  isDocOpProofPath,
  isDocOpProofReference,
};
