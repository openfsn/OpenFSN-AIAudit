// @aiep managed-optional-section-and-proof-lineage-recovery-plan#feature/optional-section
const { locateSectionBounds, scanHeadings } = require('./DocSectionLocator.js');

const STRUCTURED = new Set(['title', 'frontMatter', 'tableOfContents', 'parent', 'overview',
  'featureList', 'structuredRules', 'acceptanceRecords', 'currentStatus', 'versionHistory']);

function resolveOptionalSectionBootstrap(context, templateId, section, markdown) {
  const binding = context.config?._templateBindings?.byId?.[templateId];
  const contract = binding?.contract?.sections;
  if (!binding?.templateHash || !Array.isArray(contract?.allowedExtra) || STRUCTURED.has(section)
    || (contract.required || []).some((slot) => slot?.id === section)
    || scanHeadings(markdown).some((heading) => heading.id === section)) return null;
  const matches = contract.allowedExtra.filter((slot) => slot?.id === section);
  if (matches.length !== 1) return null;
  const slot = matches[0];
  if (slot.bodyFormat !== 'markdown' || (slot.subsections !== undefined && !Array.isArray(slot.subsections)) || slot.subsections?.length
    || typeof slot.title !== 'string' || !slot.title.trim() || /[\r\n]/.test(slot.title)
    || typeof slot.guidance !== 'string' || !slot.guidance.trim() || /[\r\n]/.test(slot.guidance)) return null;
  return { id: slot.id, title: slot.title, guidance: slot.guidance };
}

function bootstrapOptionalSection(context, session, markdown) {
  const binding = context.config?._templateBindings?.byId?.[session.templateId];
  const slot = resolveOptionalSectionBootstrap(context, session.templateId, session.section, markdown);
  if (binding?.templateHash !== session.templateHash || !slot
    || JSON.stringify(slot) !== JSON.stringify(session.optionalSectionBootstrap)) return '';
  const toc = findSectionBounds(markdown, 'tableOfContents');
  if (!toc) return '';
  const lines = markdown.slice(toc.bodyStart, toc.end).split('\n');
  const rows = lines.map((line) => /^\|\s*`([^`]+)`\s*\|/.exec(line)?.[1]);
  const matchingRows = rows.filter((id) => id === slot.id);
  if (matchingRows.length > 1) return '';
  if (matchingRows.length === 0) {
    let lastRow = -1;
    lines.forEach((line, index) => { if (/^\|.*\|\s*$/.test(line)) lastRow = index; });
    if (lastRow < 0) return '';
    lines.splice(lastRow + 1, 0, `| \`${slot.id}\` | ${slot.title} |`);
  }
  const withToc = `${markdown.slice(0, toc.bodyStart)}${lines.join('\n')}${markdown.slice(toc.end)}`;
  const separator = withToc.endsWith('\n\n') ? '' : withToc.endsWith('\n') ? '\n' : '\n\n';
  return `${withToc}${separator}## ${slot.id} [${slot.title}]\n> ${slot.guidance}\n\n`;
}

function findSectionBounds(markdown, sectionId, level = 2) {
  const located = locateSectionBounds(markdown, sectionId, level);
  return located.status === 'found' ? located.bounds : null;
}

function prependToSection(markdown, sectionId, line) {
  const bounds = findSectionBounds(markdown, sectionId);
  if (!bounds) return '';
  const insertAt = findInsertOffsetAfterGuidance(markdown, bounds.bodyStart, bounds.end);
  return `${markdown.slice(0, insertAt)}${line.trim()}\n${markdown.slice(insertAt)}`;
}

function appendToSection(markdown, sectionId, body) {
  const bounds = findSectionBounds(markdown, sectionId);
  if (!bounds) return '';
  const value = String(body || '').trim();
  if (!value) return '';
  const before = markdown.slice(0, bounds.end);
  const after = markdown.slice(bounds.end);
  const separator = before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  return `${before}${separator}${value}\n${after}`;
}

function findInsertOffsetAfterGuidance(markdown, bodyStart, sectionEnd) {
  const body = markdown.slice(bodyStart, sectionEnd);
  const lines = body.split(/\n/);
  let offset = bodyStart;
  let index = 0;
  while (index < lines.length && lines[index].trim() === '') {
    const nextOffset = offset + lines[index].length + 1;
    if (nextOffset > sectionEnd) return sectionEnd;
    offset = nextOffset;
    index += 1;
  }
  if (index < lines.length && lines[index].trim().startsWith('>')) {
    while (index < lines.length && lines[index].trim().startsWith('>')) {
      offset += lines[index].length + 1;
      index += 1;
    }
    while (index < lines.length && lines[index].trim() === '') {
      const nextOffset = offset + lines[index].length + 1;
      if (nextOffset > sectionEnd) return sectionEnd;
      offset = nextOffset;
      index += 1;
    }
    return offset;
  }
  return bodyStart;
}

module.exports = { resolveOptionalSectionBootstrap, bootstrapOptionalSection, findSectionBounds,
  prependToSection, appendToSection, findInsertOffsetAfterGuidance };
