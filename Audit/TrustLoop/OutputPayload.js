/**
 * @aiep aiep-implementation-plan#feature/pr17-core
 * A.4b outputPayload + stable item sort.
 */

const { canonicalJsonV1 } = require('./CanonicalJsonV1.js');
const { LEVELS } = require('../Constants.js');
const { resolveNumericId } = require('./NumericIdRegistry.js');

const LEVEL_ORDER = {
  [LEVELS.FAILURE]: 0,
  [LEVELS.WARNING]: 1,
  [LEVELS.INFO]: 2,
  [LEVELS.PASS]: 3,
};

function sortOutputItems(items) {
  return [...items].sort((a, b) => {
    const la = LEVEL_ORDER[a.level] ?? 9;
    const lb = LEVEL_ORDER[b.level] ?? 9;
    if (la !== lb) return la - lb;
    const ma = a.message || '';
    const mb = b.message || '';
    if (ma !== mb) return ma < mb ? -1 : ma > mb ? 1 : 0;
    const ida = a.id || '';
    const idb = b.id || '';
    if (ida !== idb) return ida < idb ? -1 : ida > idb ? 1 : 0;
    const fa = canonicalJsonV1(Array.isArray(a.files) ? [...a.files].sort() : []);
    const fb = canonicalJsonV1(Array.isArray(b.files) ? [...b.files].sort() : []);
    return fa < fb ? -1 : fa > fb ? 1 : 0;
  });
}

function buildOutputPayload(ruleId, trustStatus, skipReason, normalizedItems, options = {}) {
  const items = sortOutputItems(
    normalizedItems.map((it) => ({
      level: it.level,
      message: it.message || '',
      id: it.id || '',
      numericId: resolveNumericId(it.id),
      files: Array.isArray(it.files) ? [...it.files].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)) : [],
      source: it.source || '',
      suggestion: it.suggestion || '',
      tags: Array.isArray(it.tags) ? [...it.tags].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)) : [],
    })),
  );
  const templateBinding = options.templateBinding;
  if (ruleId === 'aiaudit.template-binding' && templateBinding != null && typeof templateBinding === 'object') {
    return {
      schema: 'trust-loop-output-v2',
      ruleId,
      status: trustStatus,
      skipReason: trustStatus === 'skipped' ? skipReason : null,
      items,
      templateBinding,
    };
  }
  return {
    schema: 'trust-loop-output-v1',
    ruleId,
    status: trustStatus,
    skipReason: trustStatus === 'skipped' ? skipReason : null,
    items,
  };
}

module.exports = {
  buildOutputPayload,
  sortOutputItems,
};
