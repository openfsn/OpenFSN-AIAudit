/**
 * @aiep trust-loop-v13-architecture#feature/f1
 * Build mergedAuditConfig snapshot for configHash (A.2, A.13): RegExp → string, cochangeRules stable by id.
 */

const { canonicalJsonV1, TrustLoopCanonicalError } = require('./CanonicalJsonV1.js');
const crypto = require('crypto');

function isPostSuccessHookRunPath(pathKeys) {
  return pathKeys.length === 6
    && pathKeys[0] === 'documentGate'
    && pathKeys[1] === 'commandProfile'
    && pathKeys[2] === 'commands'
    && pathKeys[4] === 'postSuccessHook'
    && pathKeys[5] === 'run';
}

function isCommandProfileCommandsPath(pathKeys) {
  return pathKeys.length === 3
    && pathKeys[0] === 'documentGate'
    && pathKeys[1] === 'commandProfile'
    && pathKeys[2] === 'commands';
}

function snapshotPostSuccessHookRun(value, pathKeys) {
  if (!isPostSuccessHookRunPath(pathKeys)) return null;
  let source;
  try {
    source = Function.prototype.toString.call(value);
  } catch {
    throw new TrustLoopCanonicalError('TRUST_LOOP_CANONICAL_TYPE', `unreadable at ${pathKeys.join('.')}`);
  }
  if (!source || source.includes('[native code]')) {
    throw new TrustLoopCanonicalError('TRUST_LOOP_CANONICAL_TYPE', `unbound runtime hook at ${pathKeys.join('.')}`);
  }
  const sourceHash = crypto.createHash('sha256').update(source, 'utf8').digest('hex');
  return { $runtimeFunctionSourceHash: `sha256:${sourceHash}` };
}

function sanitizeForTrustCanonical(value, pathKeys) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      if (Number.isNaN(value)) return '__NAN__';
      return value === Infinity ? '__INFINITY__' : '__NEG_INFINITY__';
    }
    return value;
  }
  if (typeof value === 'function') {
    const hookSnapshot = snapshotPostSuccessHookRun(value, pathKeys);
    if (hookSnapshot) return hookSnapshot;
    throw new TrustLoopCanonicalError('TRUST_LOOP_CANONICAL_TYPE', `forbidden at ${pathKeys.join('.')}`);
  }
  if (typeof value === 'symbol' || typeof value === 'bigint') {
    throw new TrustLoopCanonicalError('TRUST_LOOP_CANONICAL_TYPE', `forbidden at ${pathKeys.join('.')}`);
  }
  if (value instanceof Set) {
    return [...value]
      .map((v) => sanitizeForTrustCanonical(v, pathKeys))
      .sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
  }
  if (value instanceof RegExp) return value.source;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    if (isCommandProfileCommandsPath(pathKeys)) {
      throw new TrustLoopCanonicalError('TRUST_LOOP_CANONICAL_TYPE', `forbidden command registry at ${pathKeys.join('.')}`);
    }
    return value.map((item, i) => sanitizeForTrustCanonical(item, [...pathKeys, String(i)]));
  }
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      out[k] = sanitizeForTrustCanonical(value[k], [...pathKeys, k]);
    }
    return out;
  }
  return value;
}

function stableSortCochangeRules(rules) {
  if (!Array.isArray(rules)) return rules;
  return [...rules].sort((a, b) => {
    const idA = a && typeof a.id === 'string' ? a.id : '';
    const idB = b && typeof b.id === 'string' ? b.id : '';
    if (idA !== idB) return idA < idB ? -1 : idA > idB ? 1 : 0;
    return 0;
  });
}

/**
 * @param {object} mergedConfig — same object shape as AuditContext.config after merge + normalize
 */
function buildConfigTrustSnapshot(mergedConfig) {
  const clone = { ...mergedConfig };
  for (const k of Object.keys(clone)) {
    if (k.startsWith('_')) delete clone[k];
  }
  if (Array.isArray(clone.cochangeRules)) {
    clone.cochangeRules = stableSortCochangeRules(clone.cochangeRules);
  }
  return sanitizeForTrustCanonical(clone, []);
}

module.exports = {
  TrustLoopCanonicalError,
  buildConfigTrustSnapshot,
  stableSortCochangeRules,
};
