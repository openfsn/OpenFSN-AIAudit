// @aiep context-budget-observability-extension-plan#feature/doc-update-form-session
const { scanHeadings } = require('./DocSectionLocator.js');

function createAcceptanceRecordOperations({ findSectionBounds, sha256CanonicalText, failure }) {
  function shouldBootstrap(context, templateId, section, hasSection, slot, markdown) {
    const binding = context.config?._templateBindings?.byId?.[templateId];
    const sections = binding?.contract?.sections;
    const declared = [...(sections?.required || []), ...(sections?.allowedExtra || [])].filter((item) => item?.id === section);
    return ['PlanV1', 'DecisionV1'].includes(templateId)
      && Boolean(binding?.templateHash) && binding.contract?.id === templateId
      && section === 'acceptanceRecords'
      && !hasSection
      && !scanHeadings(markdown).some((heading) => heading.id === section)
      && declared.length === 1 && declared[0] === slot
      && slot.bodyFormat === 'markdown'
      && (slot.subsections === undefined || (Array.isArray(slot.subsections) && slot.subsections.length === 0))
      && typeof slot.title === 'string' && Boolean(slot.title.trim()) && !/[\r\n]/.test(slot.title)
      && typeof slot.guidance === 'string' && Boolean(slot.guidance.trim()) && !/[\r\n]/.test(slot.guidance);
  }

  function bootstrapSection(markdown, bootstrap) {
    const withToc = insertTocEntry(markdown, bootstrap.title);
    const currentStatus = findSectionBounds(withToc, 'currentStatus');
    if (!currentStatus) return '';
    const before = withToc.slice(0, currentStatus.start);
    const separator = before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
    const section = `## acceptanceRecords [${bootstrap.title}]\n> ${bootstrap.guidance}\n\n`;
    return `${before}${separator}${section}${withToc.slice(currentStatus.start)}`;
  }

  function insertTocEntry(markdown, title) {
    const toc = findSectionBounds(markdown, 'tableOfContents');
    if (!toc) return '';
    const row = `| \`acceptanceRecords\` | ${title} |`;
    const lines = markdown.slice(toc.bodyStart, toc.end).split(/\n/);
    const matches = lines.filter((line) => /^\|\s*`acceptanceRecords`\s*\|/.test(line));
    if (matches.length > 1) return '';
    if (matches.length === 1) return markdown;
    const currentStatusIndex = lines.findIndex((line) => /^\|\s*`currentStatus`\s*\|/.test(line));
    lines.splice(currentStatusIndex >= 0 ? currentStatusIndex : lines.length, 0, row);
    return `${markdown.slice(0, toc.bodyStart)}${lines.join('\n')}${markdown.slice(toc.end)}`;
  }

  function resolveReplacement(markdown, rawRecordId, phase) {
    const recordId = normalizeRecordId(rawRecordId);
    if (!recordId) return { errorPayload: failure(phase, 'replace-record 需要合法的 --record-id <id>。') };
    const matches = findRecordMatches(markdown, recordId);
    if (matches.length === 0) return { errorPayload: failure(phase, `未找到 acceptanceRecords 记录：test/${recordId}。`) };
    if (matches.length !== 1) return { errorPayload: failure(phase, `acceptanceRecords 记录 test/${recordId} 存在重复，拒绝替换。`) };
    const match = matches[0];
    return {
      recordId,
      line: match.line,
      lineIndex: match.lineIndex,
      oldLineHash: sha256CanonicalText(match.line),
    };
  }

  function replaceRecord(markdown, session, record) {
    const selected = resolveReplacement(markdown, session.recordId, 'preview');
    if (selected.errorPayload) return selected;
    if (selected.oldLineHash !== session.oldLineHash) {
      return { errorPayload: failure('preview', '目标 acceptanceRecords 记录已变化，拒绝替换。') };
    }
    const value = validateReplacementValue(session, 'record', record, 'preview');
    if (value.errorPayload) return value;
    const bounds = findSectionBounds(markdown, 'acceptanceRecords');
    if (!bounds) return { errorPayload: failure('preview', 'section not locatable：acceptanceRecords') };
    const lines = markdown.slice(bounds.bodyStart, bounds.end).split(/\n/);
    lines[selected.lineIndex] = value.value;
    return {
      markdown: `${markdown.slice(0, bounds.bodyStart)}${lines.join('\n')}${markdown.slice(bounds.end)}`,
      metadata: {
        recordId: selected.recordId,
        oldLineHash: selected.oldLineHash,
        newLineHash: sha256CanonicalText(value.value),
      },
    };
  }

  function parseMoves(rawMoves, phase) {
    let moves;
    try { moves = JSON.parse(String(rawMoves || '')); }
    catch { return { errorPayload: failure(phase, 'moves 必须是 JSON 数组。', { code: 'doc-update-record-moves-invalid' }) }; }
    if (!Array.isArray(moves) || moves.length === 0 || moves.length > 128) {
      return { errorPayload: failure(phase, 'moves 必须是包含 1 至 128 步的 JSON 数组。', { code: 'doc-update-record-moves-invalid' }) };
    }
    const seen = new Set();
    const normalized = [];
    for (const item of moves) {
      if (!item || typeof item !== 'object' || Array.isArray(item)
        || Object.keys(item).sort().join(',') !== 'recordId,toIndex'
        || !/^[a-z0-9][a-z0-9-]*$/i.test(String(item.recordId || ''))
        || !Number.isInteger(item.toIndex)) {
        return { errorPayload: failure(phase, '每个 move 必须且只能包含合法 recordId 与整数 toIndex。', { code: 'doc-update-record-moves-invalid' }) };
      }
      const recordId = String(item.recordId);
      const key = recordId.toLowerCase();
      if (seen.has(key)) return { errorPayload: failure(phase, `moves 不得重复移动同一 recordId：${recordId}。`, { code: 'doc-update-record-moves-duplicate-id' }) };
      seen.add(key);
      normalized.push({ recordId, toIndex: item.toIndex });
    }
    return { moves: normalized };
  }

  function moveRecords(markdown, rawMoves, acceptanceItems) {
    const parsed = parseMoves(rawMoves, 'preview');
    if (parsed.errorPayload) return parsed;
    const bounds = findSectionBounds(markdown, 'acceptanceRecords');
    if (!bounds) return { errorPayload: failure('preview', 'section not locatable：acceptanceRecords') };
    const lines = markdown.slice(bounds.bodyStart, bounds.end).split('\n');
    if (!Array.isArray(acceptanceItems)) {
      return { errorPayload: failure('preview', '正式 Markdown 解析结果缺少验收项，拒绝移动。', { code: 'doc-update-record-moves-parser-unavailable' }) };
    }
    const records = [];
    const allIds = new Set();
    for (const item of acceptanceItems) {
      const id = String(item?.id || '');
      const key = id.toLowerCase();
      if (!/^[a-z0-9][a-z0-9-]*$/i.test(id) || allIds.has(key)) {
        return { errorPayload: failure('preview', '正式 Markdown 解析结果中的 acceptanceRecords ID 无效或重复，拒绝移动。', { code: 'doc-update-record-moves-duplicate-id' }) };
      }
      allIds.add(key);
      const text = String(item?.text || '');
      const candidates = [];
      lines.forEach((line, lineIndex) => {
        const raw = line.replace(/\r$/, '');
        const body = raw.trim().replace(/^[-+*][ \t]+/, '');
        if (body === text && parseRecordId(raw) === id) candidates.push({ line, lineIndex });
      });
      if (candidates.length !== 1) {
        return { errorPayload: failure('preview', `正式验收项 test/${id} 无法在原文中唯一定位，拒绝移动。`, { code: 'doc-update-record-moves-ambiguous' }) };
      }
      records.push({ id, line: candidates[0].line, lineIndex: candidates[0].lineIndex });
    }
    if (records.length === 0) {
      return { errorPayload: failure('preview', '正式 Markdown 解析结果未包含 acceptanceRecords 验收项，拒绝移动。', { code: 'doc-update-record-move-not-found' }) };
    }
    const recordIndexes = new Map(records.map((record, index) => [record.id.toLowerCase(), index]));
    if (allIds.size !== records.length) {
      return { errorPayload: failure('preview', 'acceptanceRecords 存在重复 recordId，拒绝移动。', { code: 'doc-update-record-moves-duplicate-id' }) };
    }
    for (const move of parsed.moves) {
      const sourceIndex = recordIndexes.get(move.recordId.toLowerCase());
      if (sourceIndex === undefined) return { errorPayload: failure('preview', `未找到 acceptanceRecords 记录：test/${move.recordId}。`, { code: 'doc-update-record-move-not-found' }) };
      if (move.toIndex < 0 || move.toIndex >= records.length) return { errorPayload: failure('preview', `toIndex 必须在 0 至 ${records.length - 1} 之间。`, { code: 'doc-update-record-move-index-invalid' }) };
      const [record] = records.splice(sourceIndex, 1);
      records.splice(move.toIndex, 0, record);
      records.forEach((item, index) => recordIndexes.set(item.id.toLowerCase(), index));
    }
    const slots = records.slice().sort((a, b) => a.lineIndex - b.lineIndex);
    for (let index = 0; index < slots.length; index += 1) lines[slots[index].lineIndex] = records[index].line;
    return {
      markdown: `${markdown.slice(0, bounds.bodyStart)}${lines.join('\n')}${markdown.slice(bounds.end)}`,
      moves: parsed.moves,
    };
  }

  function validateReplacementValue(session, field, rawValue, phase) {
    if (session.action === 'move-record' && field === 'moves') {
      const parsed = parseMoves(rawValue, phase);
      return parsed.errorPayload ? parsed : { value: JSON.stringify(parsed.moves) };
    }
    if (session.action !== 'replace-record' || field !== 'record') return { value: String(rawValue || '').trim() };
    const raw = String(rawValue || '');
    if (/\r|\n/.test(raw)) return { errorPayload: failure(phase, 'replace-record 的 record 必须是单行。') };
    const value = raw.trim();
    const recordId = parseRecordId(value);
    if (!recordId || recordId !== session.recordId) {
      return { errorPayload: failure(phase, 'replace-record 的 test/<id> 必须与 --record-id 完全一致。') };
    }
    return { value };
  }

  function findRecordMatches(markdown, recordId) {
    const bounds = findSectionBounds(markdown, 'acceptanceRecords');
    if (!bounds) return [];
    return markdown.slice(bounds.bodyStart, bounds.end)
      .split(/\n/)
      .map((line, lineIndex) => ({ line, lineIndex, id: parseRecordId(line) }))
      .filter((item) => item.id === recordId);
  }

  function parseRecordId(line) {
    const match = /^-\s+test\/([a-z0-9][a-z0-9-]*):\s+/i.exec(String(line || '').trim());
    return match ? match[1] : '';
  }

  function normalizeRecordId(value) {
    const normalized = String(value || '').trim();
    return /^[a-z0-9][a-z0-9-]*$/i.test(normalized) ? normalized : '';
  }

  return {
    bootstrapSection,
    moveRecords,
    replaceRecord,
    resolveReplacement,
    shouldBootstrap,
    validateReplacementValue,
  };
}

module.exports = { createAcceptanceRecordOperations };
