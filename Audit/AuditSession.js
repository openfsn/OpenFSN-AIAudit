// @aiep audit-session-performance-plan#feature/shared-audit-session
// @aiep audit-session-performance-plan#feature/in-process-reuse
const crypto = require('crypto');

class AuditSession {
  constructor(options = {}) {
    this.runtime = options.runtime && typeof options.runtime === 'object' ? { ...options.runtime } : {};
    this.options = options.options && typeof options.options === 'object' ? { ...options.options } : {};
    this.cache = new Map();
    this.computations = Object.create(null);
    this.hits = Object.create(null);
    this.ruleEntries = [];
  }

  getMergedConfig(factory) {
    return this.getOrCreate('config', 'merged', factory);
  }

  getRawUserConfig(factory) {
    return this.getOrCreate('config', 'rawUser', factory);
  }

  getAuditContext(factory) {
    return this.getOrCreate('context', 'audit', factory);
  }

  getChangedFiles(cacheKey, factory) {
    return this.getOrCreate('changedFiles', cacheKey, factory);
  }

  getTrackedFiles(cacheKey, factory) {
    return this.getOrCreate('trackedFiles', cacheKey, factory);
  }

  getTemplateRegistry(cacheKey, factory) {
    return this.getOrCreate('templateRegistry', cacheKey, factory);
  }

  getAllowlist(cacheKey, factory) {
    return this.getOrCreate('allowlist', cacheKey, factory);
  }

  getRepoDocumentIndex(cacheKey, factory) {
    return this.getOrCreateAsync('repoDocumentIndex', cacheKey, factory);
  }

  parseMarkdownDocument(cacheKey, content, options, parser) {
    const contentHash = sha256Text(content);
    const optionKey = stableSerializeOptions(options || {});
    return this.getOrCreateAsync('markdownDocument', `${cacheKey}|${contentHash}|${optionKey}`, () => parser(content, options));
  }

  getRuleContext(ruleId, context) {
    this.ruleEntries.push({
      ruleId: String(ruleId || ''),
      ordinal: this.ruleEntries.length + 1,
    });
    return context;
  }

  getStats() {
    return {
      computations: { ...this.computations },
      hits: { ...this.hits },
      cacheKeys: Array.from(this.cache.keys()).sort(),
      ruleEntries: this.ruleEntries.map((entry) => ({ ...entry })),
    };
  }

  getOrCreate(prefix, cacheKey, factory) {
    const key = scopedKey(prefix, cacheKey);
    if (this.cache.has(key)) {
      this.hits[key] = (this.hits[key] || 0) + 1;
      return this.cache.get(key);
    }
    this.computations[key] = (this.computations[key] || 0) + 1;
    const value = factory();
    this.cache.set(key, value);
    return value;
  }

  async getOrCreateAsync(prefix, cacheKey, factory) {
    const key = scopedKey(prefix, cacheKey);
    if (this.cache.has(key)) {
      this.hits[key] = (this.hits[key] || 0) + 1;
      return this.cache.get(key);
    }
    this.computations[key] = (this.computations[key] || 0) + 1;
    const pending = Promise.resolve().then(factory);
    this.cache.set(key, pending);
    try {
      const value = await pending;
      this.cache.set(key, value);
      return value;
    } catch (error) {
      this.cache.delete(key);
      throw error;
    }
  }
}

function scopedKey(prefix, cacheKey) {
  return `${String(prefix || 'cache')}:${String(cacheKey || 'default')}`;
}

function sha256Text(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function stableSerializeOptions(value) {
  return JSON.stringify(normalizeForStableJson(value));
}

function normalizeForStableJson(value) {
  if (value instanceof RegExp) {
    return { __regexp: value.source, flags: value.flags };
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeForStableJson(item));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, normalizeForStableJson(value[key])]),
  );
}

function createAuditSession(options = {}) {
  return new AuditSession(options);
}

module.exports = {
  AuditSession,
  createAuditSession,
  stableSerializeOptions,
};
