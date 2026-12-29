// @aiep doc-write-boundary-session-pipeline-refactor-plan#feature/read-write-target-resolver
function locateSectionBounds(markdown, sectionId, level = 2) {
  const source = String(markdown || '');
  const headings = scanHeadings(source);
  const matches = headings.filter((heading) => heading.level === level && heading.id === sectionId);
  if (matches.length === 0) return { status: 'missing', matches: [] };
  if (matches.length > 1) return { status: 'ambiguous', matches };

  const selected = matches[0];
  const endHeading = headings.find((heading) => heading.line > selected.line && heading.level <= level);
  const lines = source.split(/\n/);
  const offsets = lineOffsets(source, lines);
  const endLine = endHeading ? endHeading.line : lines.length;
  return {
    status: 'found',
    matches,
    bounds: {
      headingLine: selected.line,
      start: offsets[selected.line] ?? source.length,
      bodyStart: offsets[Math.min(selected.line + 1, lines.length)] ?? source.length,
      end: offsets[endLine] ?? source.length,
    },
  };
}

function listTopLevelSectionIds(markdown) {
  return scanHeadings(String(markdown || ''))
    .filter((heading) => heading.level === 2)
    .map((heading) => heading.id)
    .filter(Boolean);
}

function scanHeadings(markdown) {
  const lines = String(markdown || '').split(/\n/);
  const headings = [];
  let fence = null;
  for (let line = 0; line < lines.length; line += 1) {
    const current = lines[line];
    const fenceMarker = parseFenceMarker(current);
    if (fence) {
      if (fenceMarker && fenceMarker.char === fence.char && fenceMarker.length >= fence.length && fenceMarker.closing) {
        fence = null;
      }
      continue;
    }
    if (fenceMarker) {
      fence = fenceMarker;
      continue;
    }
    const match = /^ {0,3}(#{1,6})[ \t]+(.+?)\r?$/.exec(current);
    if (!match) continue;
    const id = normalizeHeadingId(match[2]);
    if (id) headings.push({ line, level: match[1].length, id });
  }
  return headings;
}

function parseFenceMarker(line) {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)\r?$/.exec(String(line || ''));
  if (!match) return null;
  return {
    char: match[1][0],
    length: match[1].length,
    closing: String(match[2] || '').trim() === '',
  };
}

function normalizeHeadingId(value) {
  const raw = String(value || '').replace(/[ \t]+#+[ \t]*$/, '').trim();
  const bracket = raw.indexOf(' [');
  return bracket >= 0 ? raw.slice(0, bracket).trim() : raw;
}

function lineOffsets(markdown, lines) {
  const offsets = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }
  offsets.push(String(markdown || '').length);
  return offsets;
}

module.exports = {
  listTopLevelSectionIds,
  locateSectionBounds,
  scanHeadings,
};
