// @aiep controlled-h3-narrative-update-plan#feature/controlled-narrative
const { isDeepStrictEqual } = require('util');
const { scanHeadings } = require('./DocSectionLocator.js');
const { getMarked, parseMarkdownDocument } = require('./DocumentGate/MarkdownDocumentParser.js');
const { readMarkdownLinesOutsideFencedCode } = require('./DocumentGate/DocumentTemplateQuality.js');

async function isControlledH3NarrativeReplacement(before, after, oldDocument, nextDocument) {
  if (!isUtf8RoundTrip(before) || !isUtf8RoundTrip(after)) return false;
  const oldHeadings = verifiedHeadings(before, oldDocument);
  const nextHeadings = verifiedHeadings(after, nextDocument);
  if (!oldHeadings || !nextHeadings
    || !isDeepStrictEqual(headingIdentity(oldHeadings), headingIdentity(nextHeadings))
    || !isDeepStrictEqual(oldDocument.bracketHeadings, nextDocument.bracketHeadings)
    || !sameStructuredMeaning(oldDocument, nextDocument)) return false;

  const oldTargets = findLeafTargets(before, oldHeadings);
  const nextTargets = new Map(findLeafTargets(after, nextHeadings).map((item) => [item.id, item]));
  const change = changedRange(before, after);
  const matches = [];
  for (const oldTarget of oldTargets) {
    const nextTarget = nextTargets.get(oldTarget.id);
    if (!nextTarget || oldTarget.start > change.start || oldTarget.end < change.beforeEnd
      || nextTarget.start > change.start || nextTarget.end < change.afterEnd) continue;
    matches.push({ oldTarget, nextTarget });
  }
  if (matches.length !== 1) return false;
  const { oldTarget, nextTarget } = matches[0];
  if (!sameRaw(before.slice(0, oldTarget.start), after.slice(0, nextTarget.start))
    || !sameRaw(before.slice(oldTarget.end), after.slice(nextTarget.end))) return false;
  const oldBody = before.slice(oldTarget.start, oldTarget.end);
  const nextBody = after.slice(nextTarget.start, nextTarget.end);
  return await isNarrative(oldBody) && await isNarrative(nextBody)
    && sameVisibleOutside(before, after, oldTarget, nextTarget);
}

function verifiedHeadings(markdown, document) {
  const scanned = scanHeadings(markdown);
  const parsed = document.bracketHeadings || [];
  if ((document.nonBracketHeadings || []).length || scanned.length !== parsed.length) return null;
  if (scanned.some((heading, index) => heading.level !== parsed[index].depth || heading.id !== parsed[index].canonical)) return null;
  if (scanned.filter((heading) => heading.level === 2 && heading.id === 'acceptanceRecords').length !== 1) return null;
  return scanned;
}

function headingIdentity(headings) {
  return headings.map(({ level, id }) => ({ level, id }));
}

function findLeafTargets(markdown, headings) {
  const offsets = [0];
  for (let index = 0; index < markdown.length; index += 1) {
    if (markdown[index] === '\n') offsets.push(index + 1);
  }
  const counts = new Map();
  for (const heading of headings) {
    if (heading.level === 3) counts.set(heading.id, (counts.get(heading.id) || 0) + 1);
  }
  const targets = [];
  let parent = '';
  for (const [index, heading] of headings.entries()) {
    if (heading.level === 1) parent = '';
    if (heading.level === 2) parent = heading.id;
    if (heading.level !== 3 || parent !== 'acceptanceRecords') continue;
    if (counts.get(heading.id) !== 1) continue;
    const next = headings[index + 1];
    if (next && next.level > 3) continue;
    targets.push({
      id: heading.id,
      start: offsets[heading.line + 1] ?? markdown.length,
      end: next ? offsets[next.line] : markdown.length,
      startLine: heading.line + 1,
      endLine: next ? next.line : offsets.length,
    });
  }
  return targets;
}

function structuredMeaning(document) {
  const tracking = (items) => (items || []).map((item) => ({
    id: item.id, status: item.status, content: item.content, text: item.text,
    sectionTitle: item.sectionTitle, sectionId: item.sectionId, evidence: item.evidence,
  }));
  const malformed = (items) => (items || []).map((item) => ({
    text: item.text, sectionTitle: item.sectionTitle, reason: item.reason,
  }));
  return {
    rules: (document.rules || []).map((item) => ({ id: item.id, content: item.content, sectionTitle: item.sectionTitle })),
    featureItems: tracking(document.featureItems),
    acceptanceItems: tracking(document.acceptanceItems),
    malformedRules: malformed(document.malformedRules),
    malformedFeatureItems: malformed(document.malformedFeatureItems),
    malformedAcceptanceItems: malformed(document.malformedAcceptanceItems),
  };
}

function sameStructuredMeaning(before, after) {
  return isDeepStrictEqual(structuredMeaning(before), structuredMeaning(after));
}

async function isNarrative(body) {
  // 围栏、表格或注释中出现的记录与凭证也无法证明是纯叙述。
  const tracking = /\b(?:test|feature|policy)\/[^:\r\n|]+(?:[ \t]*:|[ \t]*\|)/i;
  const evidence = /(?:^|[;|{\s])["']?(?:receiptId|receiptRef|proofHash|proofRef|commandId|commandSpecHash|invalidatedBy|retirementId|retirementRef|retiredBy|bind|type|files|covers|tests|scope|reviewed|datetime|exitCode)["']?\s*(?:=|:|\|)/i;
  if (tracking.test(body) || evidence.test(body)) return false;
  const marked = await getMarked();
  let hasHeading = false;
  marked.walkTokens(marked.lexer(body), (token) => {
    if (token.type === 'heading') hasHeading = true;
  });
  if (hasHeading) return false;
  const parsed = await parseMarkdownDocument(`## acceptanceRecords [验收记录]\n${body}`);
  return Object.values(structuredMeaning(parsed)).every((items) => items.length === 0);
}

function sameVisibleOutside(before, after, oldTarget, nextTarget) {
  const outside = (source, target) => {
    const visible = readMarkdownLinesOutsideFencedCode(source);
    return [...visible.slice(0, target.startLine), ...visible.slice(target.endLine)];
  };
  return isDeepStrictEqual(outside(before, oldTarget), outside(after, nextTarget));
}

function sameRaw(left, right) {
  return left === right && Buffer.from(left, 'utf8').equals(Buffer.from(right, 'utf8'));
}

function changedRange(before, after) {
  let start = 0;
  const commonLength = Math.min(before.length, after.length);
  while (start < commonLength && before[start] === after[start]) start += 1;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }
  return { start, beforeEnd, afterEnd };
}

function isUtf8RoundTrip(value) {
  return Buffer.from(value, 'utf8').toString('utf8') === value;
}

module.exports = { isControlledH3NarrativeReplacement };
