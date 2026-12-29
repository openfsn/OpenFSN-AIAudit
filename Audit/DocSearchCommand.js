// @aiep doc-local-tooling-and-ci-output-plan#feature/doc-search
const { discoverManagedDocTargetsForRead } = require('./DocTargetResolver.js');
const {
  buildSearchResult,
  normalizeSpaces,
  resolveSearchPagination,
} = require('./DocSearchPagination.js');

const MAX_SNIPPET_LENGTH = 140;
const SNIPPET_BEFORE = 42;
const SNIPPET_AFTER = 78;

async function buildDocSearchPayload(context, options) {
  const query = normalizeSpaces(options.query);
  if (!query) {
    return { command: 'doc search', ok: false, message: 'doc search 需要 --query <text>。' };
  }

  const discovery = await discoverManagedDocTargetsForRead(context);
  const { offset, limit } = resolveSearchPagination(options);
  const hits = [];
  let matchCount = 0;
  let hasMore = false;
  for (const file of Object.keys(discovery.docs || {}).sort((a, b) => a.localeCompare(b))) {
    const doc = discovery.docs[file];
    for (const target of buildSearchTargets(doc)) {
      const snippet = createSnippet(target.text, query);
      if (!snippet) continue;
      const matchIndex = matchCount;
      matchCount += 1;
      if (matchIndex < offset) continue;
      if (hits.length >= limit) {
        hasMore = true;
        break;
      }
      hits.push({
        file,
        id: String(doc?.metadata?.id || ''),
        template: String(doc?.metadata?.template || ''),
        status: String(doc?.metadata?.status || ''),
        section: target.section,
        snippet,
      });
    }
    if (hasMore) break;
  }

  return buildSearchResult({ query, offset, limit, hits, hasMore });
}

function buildSearchTargets(doc) {
  const targets = [];
  if (!doc || typeof doc !== 'object') return targets;

  const title = normalizeSpaces(doc.title);
  for (const section of doc.sections || []) {
    const display = splitHeadingDisplay(section.title);
    const text = [
      section.title,
      section.bodyText,
      ...flattenSubsectionText(section.subsections),
      ...flattenSubsectionText(section.freeformSubsections),
    ].filter(Boolean).join('\n');
    targets.push({
      section: { id: display.id, title: display.title },
      text,
    });
  }

  const metadataText = normalizeSpaces([
    doc.metadata?.id,
    doc.metadata?.template,
    doc.metadata?.type,
    doc.metadata?.status,
    title,
  ].filter(Boolean).join(' '));
  if (metadataText) {
    targets.push({
      section: { id: 'documentTitle', title },
      text: metadataText,
    });
  }
  return targets;
}

function flattenSubsectionText(subsections) {
  if (!Array.isArray(subsections)) return [];
  const parts = [];
  for (const subsection of subsections) {
    parts.push(subsection?.title, subsection?.text, subsection?.bodyText);
  }
  return parts.filter(Boolean);
}

function createSnippet(text, query) {
  const flat = normalizeSpaces(text);
  if (!flat) return '';
  const match = findQueryMatch(flat, query);
  if (!match) return '';

  const start = Math.max(0, match.index - SNIPPET_BEFORE);
  const end = Math.min(flat.length, match.index + match.length + SNIPPET_AFTER);
  let snippet = flat.slice(start, end).trim();
  if (start > 0) snippet = `...${snippet}`;
  if (end < flat.length) snippet = `${snippet}...`;
  return truncateSnippet(snippet);
}

function findQueryMatch(text, query) {
  const lowerText = text.toLocaleLowerCase();
  const lowerQuery = query.toLocaleLowerCase();
  const exactIndex = lowerText.indexOf(lowerQuery);
  if (exactIndex >= 0) return { index: exactIndex, length: query.length };

  const terms = lowerQuery.split(/\s+/).filter(Boolean);
  if (terms.length <= 1) return null;
  if (!terms.every((term) => lowerText.includes(term))) return null;
  const first = terms.map((term) => ({ term, index: lowerText.indexOf(term) }))
    .filter((item) => item.index >= 0)
    .sort((a, b) => a.index - b.index)[0];
  return first ? { index: first.index, length: first.term.length } : null;
}

function splitHeadingDisplay(value) {
  const raw = normalizeSpaces(value);
  const match = raw.match(/\s+\[([^\]]*)\]\s*$/);
  if (!match) return { id: raw || '-', title: raw || '-' };
  const id = raw.slice(0, match.index).trim();
  const title = String(match[1] || '').trim();
  return { id: id || raw, title: title || raw };
}

function truncateSnippet(value) {
  const text = normalizeSpaces(value);
  if (text.length <= MAX_SNIPPET_LENGTH) return text;
  return `${text.slice(0, MAX_SNIPPET_LENGTH - 3).trimEnd()}...`;
}

module.exports = {
  buildDocSearchPayload,
};
