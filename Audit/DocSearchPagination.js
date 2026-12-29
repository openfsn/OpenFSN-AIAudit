// @aiep doc-command-safety-efficiency-remediation-plan#feature/compact-pagination
const DEFAULT_LIMIT = 8;

function normalizeSpaces(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function resolveSearchPagination(options = {}) {
  return {
    offset: Number.isSafeInteger(options.offset) ? options.offset : 0,
    limit: Number.isSafeInteger(options.limit) ? options.limit : DEFAULT_LIMIT,
  };
}

function buildSearchResult({ query, offset, limit, hits, hasMore }) {
  return {
    command: 'doc search',
    ok: true,
    query,
    offset,
    limit,
    count: hits.length,
    hasMore,
    nextOffset: hasMore ? offset + hits.length : null,
    hits,
  };
}

module.exports = {
  buildSearchResult,
  normalizeSpaces,
  resolveSearchPagination,
};
