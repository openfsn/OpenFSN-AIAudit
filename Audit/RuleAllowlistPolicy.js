// @aiep scoped-dynamic-code-exception-plan#feature/scoped-policy
const fs = require('fs');
const path = require('path');
const defaults = require('../AuditDefaults.config.js');

const dynamicPattern = defaults.securityCriticalPatterns.find((item) => item.subtype === 'dynamic-code-execution');
const dangerousShellPattern = defaults.securityCriticalPatterns.find((item) => item.subtype === 'dangerous-shell-execution');
const legacyFields = new Set(['id', 'pathPatterns', 'itemKeys', 'reason', 'expires', 'targetPlan']);
const scopedFields = new Set(['id', 'subtype', 'path', 'reason', 'expires', 'targetPlan']);
const dangerousShellFields = new Set(['id', 'subtype', 'path', 'rawSha256', 'reason', 'expires', 'targetPlan']);
const has = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

function isExactPath(value) {
  if (typeof value !== 'string' || !value || value !== value.trim()) return false;
  if (/[\\:*?"<>|\[\]{}\x00-\x1f\x7f]/u.test(value) || value.startsWith('/') || value.endsWith('/')) return false;
  return value.split('/').every((part) => part && part !== '.' && part !== '..'
    && !/[. ]$/u.test(part) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part));
}

function isRegularPath(root, value) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.resolve(root) !== root) return false;
  let current = path.resolve(root);
  const parts = value.split('/');
  try {
    const rootStat = fs.lstatSync(current);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || fs.realpathSync(current) !== current) return false;
    for (const [index, part] of parts.entries()) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      const leaf = index === parts.length - 1;
      if (stat.isSymbolicLink() || fs.realpathSync(current) !== current
        || (leaf ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) return false;
    }
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

function expiryStatus(value, now = new Date()) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return 'invalid';
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return 'invalid';
  return value < now.toISOString().slice(0, 10) ? 'expired' : 'valid';
}

function validateAllowlistEntry(entry, options = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { valid: false, reason: 'entry-type' };
  const prototype = Object.getPrototypeOf(entry);
  if (prototype !== Object.prototype && prototype !== null) return { valid: false, reason: 'entry-type' };
  const dangerousShell = has(entry, 'rawSha256') || entry.subtype === dangerousShellPattern?.subtype;
  const scoped = dangerousShell || has(entry, 'subtype') || has(entry, 'path');
  const fields = dangerousShell ? dangerousShellFields : scoped ? scopedFields : legacyFields;
  if (Reflect.ownKeys(entry).some((key) => typeof key !== 'string' || !fields.has(key))) {
    return { valid: false, reason: 'unknown-or-mixed-field', scoped, dangerousShell };
  }
  if (!has(entry, 'id') || typeof entry.id !== 'string' || !entry.id.trim()) return { valid: false, reason: 'id', scoped, dangerousShell };
  for (const key of ['reason', 'expires', 'targetPlan']) {
    if (has(entry, key) && typeof entry[key] !== 'string') return { valid: false, reason: key, scoped, dangerousShell };
  }
  if (!scoped) {
    if (has(entry, 'pathPatterns') && (!Array.isArray(entry.pathPatterns)
      || entry.pathPatterns.some((pattern) => !(pattern instanceof RegExp)))) return { valid: false, reason: 'pathPatterns', scoped, dangerousShell };
    if (has(entry, 'itemKeys') && (!Array.isArray(entry.itemKeys)
      || entry.itemKeys.some((key) => typeof key !== 'string'))) return { valid: false, reason: 'itemKeys', scoped, dangerousShell };
    return { valid: true, scoped };
  }
  if (dangerousShell) {
    if (entry.id !== 'security-critical-keywords' || entry.subtype !== dangerousShellPattern?.subtype) {
      return { valid: false, reason: 'subtype', scoped, dangerousShell };
    }
    if (typeof entry.rawSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(entry.rawSha256)) {
      return { valid: false, reason: 'raw-sha256', scoped, dangerousShell };
    }
    if (!isExactPath(entry.path) || !isRegularPath(options.root, entry.path)) {
      return { valid: false, reason: 'path', scoped, dangerousShell };
    }
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) return { valid: false, reason: 'reason', scoped, dangerousShell };
    if (typeof entry.targetPlan !== 'string' || !entry.targetPlan.trim()) {
      return { valid: false, reason: 'target-plan', scoped, dangerousShell };
    }
    const expiry = expiryStatus(entry.expires, options.now);
    if (expiry !== 'valid') return { valid: false, reason: `expiry-${expiry}`, scoped, dangerousShell, expiry };
    return { valid: true, scoped, dangerousShell, expiry };
  }
  if (entry.id !== 'security-critical-keywords' || entry.subtype !== dynamicPattern.subtype) {
    return { valid: false, reason: 'subtype', scoped, dangerousShell };
  }
  if (!isExactPath(entry.path) || !isRegularPath(options.root, entry.path)) return { valid: false, reason: 'path', scoped, dangerousShell };
  if (typeof entry.reason !== 'string' || !entry.reason.trim()) return { valid: false, reason: 'reason', scoped, dangerousShell };
  const expiry = expiryStatus(entry.expires, options.now);
  if (expiry !== 'valid') return { valid: false, reason: `expiry-${expiry}`, scoped, dangerousShell, expiry };
  return { valid: true, scoped, dangerousShell, expiry };
}

function evaluateAllowlist(rules, { id, file, itemKey, pattern, root, now, rawSha256, rawSnapshotReady = false } = {}) {
  const entries = [];
  let allowed = false;
  const dangerousShell = pattern === dangerousShellPattern
    || pattern?.label === dangerousShellPattern?.label
    || pattern?.subtype === dangerousShellPattern?.subtype;
  const rawMatches = [];
  if (dangerousShell) {
    for (const [index, entry] of (Array.isArray(rules) ? rules : []).entries()) {
      if (!entry || typeof entry !== 'object' || entry.id !== id) continue;
      const validation = validateAllowlistEntry(entry, { root, now });
      const identity = pattern === dangerousShellPattern ? 'match' : 'mismatch';
      const pathMatch = validation.dangerousShell ? (entry.path === file ? 'match' : 'mismatch') : 'not-applicable';
      // 仅危险 shell 严格条目参与原始快照摘要比对；legacy/其他类别条目无 rawSha256 字段，标记 not-applicable 以区别于文件快照不可用。
      const snapshotMatch = !validation.dangerousShell
        ? 'not-applicable'
        : typeof rawSha256 === 'string'
          ? (entry.rawSha256 === rawSha256 ? 'match' : 'mismatch')
          : 'unavailable';
      const matched = validation.valid && validation.dangerousShell && identity === 'match'
        && pathMatch === 'match' && snapshotMatch === 'match' && rawSnapshotReady === true;
      if (matched) rawMatches.push(index);
      entries.push({ index, valid: validation.valid, path: pathMatch, identity, rawSnapshot: snapshotMatch,
        expiry: validation.expiry || (validation.dangerousShell ? 'invalid' : 'not-applicable'),
        reason: !validation.valid ? validation.reason : matched ? 'matched'
          : !validation.dangerousShell ? 'raw-snapshot-required'
            : identity === 'mismatch' ? 'pattern-identity'
              : pathMatch !== 'match' ? 'path-or-item'
                : snapshotMatch !== 'match' ? 'raw-snapshot'
                  : 'snapshot-not-stable',
        decision: matched ? 'allow-candidate' : 'deny' });
    }
    allowed = rawMatches.length === 1;
    if (allowed) {
      for (const entry of entries) {
        if (entry.decision === 'allow-candidate') entry.decision = 'allow';
      }
    } else if (rawMatches.length > 1) {
      for (const entry of entries) {
        if (entry.decision === 'allow-candidate') {
          entry.decision = 'deny';
          entry.reason = 'ambiguous-raw-snapshot-approvals';
        }
      }
    }
    const patternIdentity = pattern === dangerousShellPattern ? 'default-dangerous-shell'
      : defaults.securityCriticalPatterns.includes(pattern) ? 'default-other' : pattern ? 'custom' : 'missing';
    return { allowed, trace: { path: file || '', pattern: patternIdentity, subtype: pattern?.subtype || null,
      entries, decision: allowed ? 'allow' : 'deny' } };
  }

  for (const [index, entry] of (Array.isArray(rules) ? rules : []).entries()) {
    if (!entry || typeof entry !== 'object' || entry.id !== id) continue;
    const validation = validateAllowlistEntry(entry, { root, now });
    const identity = validation.scoped
      ? (pattern === dynamicPattern && !validation.dangerousShell ? 'match' : 'mismatch')
      : 'not-applicable';
    const pathMatch = validation.scoped ? (entry.path === file ? 'match' : 'mismatch')
      : (validation.valid && typeof file === 'string' && has(entry, 'pathPatterns') && Array.isArray(entry.pathPatterns)
        && entry.pathPatterns.some((candidate) => candidate instanceof RegExp && candidate.test(file)) ? 'match' : 'mismatch');
    const itemMatch = !validation.scoped && typeof itemKey === 'string'
      && has(entry, 'itemKeys') && Array.isArray(entry.itemKeys) && entry.itemKeys.includes(itemKey);
    const matched = validation.valid && (validation.scoped
      ? identity === 'match' && pathMatch === 'match'
      : pathMatch === 'match' || itemMatch);
    allowed ||= matched;
    entries.push({ index, valid: validation.valid, path: pathMatch, identity,
      expiry: validation.expiry || (validation.scoped ? 'invalid' : 'not-applicable'),
      reason: validation.valid ? (matched ? 'matched' : identity === 'mismatch' ? 'pattern-identity' : 'path-or-item') : validation.reason,
      decision: matched ? 'allow' : 'deny' });
    if (matched) break;
  }
  const patternIdentity = pattern === dynamicPattern ? 'default-dynamic'
    : defaults.securityCriticalPatterns.includes(pattern) ? 'default-other' : pattern ? 'custom' : 'missing';
  return { allowed, trace: { path: file || '', pattern: patternIdentity, subtype: pattern === dynamicPattern ? dynamicPattern.subtype : null,
    entries, decision: allowed ? 'allow' : 'deny' } };
}

function securityDetails(decisions, locations, patterns) {
  const trace = { decisions, ...(locations ? { locations } : {}) };
  const effectiveConfig = { securityCriticalPatterns: patterns.map((item) => ({ id: item.id || 'security-critical-keywords', label: item.label || '' })) };
  return { trace, explain: { effectiveConfig, trace } };
}

module.exports = { validateAllowlistEntry, evaluateAllowlist, expiryStatus, securityDetails, dangerousShellPattern };
