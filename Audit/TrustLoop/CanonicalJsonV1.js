/**
 * @aiep trust-loop-v13-architecture#feature/f1
 * Trust Loop v1.3 — A.13 canonical JSON (stable UTF-8 string for hashing).
 * 维护：Decs done.tests 证据链 touch 点（TemplateContract / ArchitectureV1：`##` 左段 = 契约槽位 id，`[]` 内 = 契约槽位 title）。
 */

class TrustLoopCanonicalError extends Error {
  constructor(code, detail) {
    super(detail || code);
    this.name = 'TrustLoopCanonicalError';
    this.reasonCode = code;
  }
}

function canonicalJsonV1(value) {
  return serialize(value);
}

function serialize(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      throw new TrustLoopCanonicalError('TRUST_LOOP_CANONICAL_TYPE', 'number must be finite');
    }
    return JSON.stringify(value);
  }
  if (t === 'string') return JSON.stringify(value);
  if (t === 'undefined') {
    throw new TrustLoopCanonicalError('TRUST_LOOP_CANONICAL_TYPE', 'undefined not allowed');
  }
  if (t === 'function' || t === 'symbol' || t === 'bigint') {
    throw new TrustLoopCanonicalError('TRUST_LOOP_CANONICAL_TYPE', `type ${t} not allowed`);
  }
  if (Array.isArray(value)) {
    if (!value.every((_, i) => Object.prototype.hasOwnProperty.call(value, i))) {
      throw new TrustLoopCanonicalError('TRUST_LOOP_CANONICAL_TYPE', 'sparse array not allowed');
    }
    const parts = [];
    for (let i = 0; i < value.length; i += 1) {
      if (value[i] === undefined) {
        throw new TrustLoopCanonicalError('TRUST_LOOP_CANONICAL_TYPE', 'array element undefined');
      }
      parts.push(serialize(value[i]));
    }
    return `[${parts.join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    if (value instanceof RegExp) {
      throw new TrustLoopCanonicalError('TRUST_LOOP_CANONICAL_TYPE', 'RegExp must be sanitized before canonical');
    }
    if (value instanceof Date || value instanceof Map || value instanceof Set) {
      throw new TrustLoopCanonicalError('TRUST_LOOP_CANONICAL_TYPE', 'Date/Map/Set not allowed');
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TrustLoopCanonicalError('TRUST_LOOP_CANONICAL_TYPE', 'non-plain object');
    }
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts = [];
    for (const k of keys) {
      if (!Object.prototype.hasOwnProperty.call(value, k)) continue;
      const v = value[k];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${serialize(v)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new TrustLoopCanonicalError('TRUST_LOOP_CANONICAL_TYPE', `unsupported value type ${t}`);
}

module.exports = {
  TrustLoopCanonicalError,
  canonicalJsonV1,
};
