// @aiep context-budget-observability-extension-plan#feature/state-doc-sharding
const crypto = require('crypto');
const { sameDocFileIdentity } = require('./DocFileIdentity.js');
const fs = require('fs');
const path = require('path');
const { getMarkdownLengthGovernanceConfig, hasValidRawByteErrorLimit } = require('./DocumentGate/DocumentGateConfig.js');
const { parseHeadingBracketSuffix } = require('./DocumentGate/MarkdownDocumentParser.js');
const { locateSectionBounds } = require('./DocSectionLocator.js');

const STATE_DOC_SHARDS = {
  LogV1: {
    indexPath: 'docs/root/log/0000-index-log.md',
    currentShardPattern: 'docs/root/log/YYYY/MM/DD-log.md',
    recoveryShardPattern: '^docs/root/log/recovery-log(?:-[2-9]|-[1-9][0-9]+)?\\.md$',
    recentEntriesSection: 'records',
    maxEntries: 50,
    maxRecentEntries: 10,
  },
  ProgressV1: {
    indexPath: 'docs/root/progress/0000-index-progress.md',
    currentShardPattern: 'docs/root/progress/<module>-progress.md',
    recentEntriesSection: 'itemStatus',
    maxEntries: 80,
    maxRecentEntries: 10,
  },
  TaskListV1: {
    indexPath: 'docs/root/tasklist/0000-index-tasklist.md',
    currentShardPattern: 'docs/root/tasklist/YYYY/MM-tasklist.md',
    recoveryShardPattern: 'docs/root/tasklist/recovery-tasklist.md',
    recentEntriesSection: 'tasks',
    maxEntries: 120,
    maxRecentEntries: 10,
  },
  LessonsV1: {
    indexPath: 'docs/root/lessons/0000-index-lessons.md',
    currentShardPattern: 'docs/root/lessons/<topic>-lessons.md',
    recentEntriesSection: 'lessons',
    maxEntries: 60,
    maxRecentEntries: 10,
  },
};

function buildStateDocShardingGuidance(config = {}) {
  const lengthGovernance = getMarkdownLengthGovernanceConfig(config);
  const docs = {};
  for (const [templateId, config] of Object.entries(STATE_DOC_SHARDS)) {
    docs[templateId] = {
      ...config,
      indexContains: ['summary', 'recentEntries', 'currentShard', 'rawSHA256'],
      defaultRead: ['indexSummary', 'recentEntries', 'matchedShardOnly'],
      writePolicy: 'update-bounded-index-and-current-shard',
      rawByteContract: {
        encoding: 'UTF-8',
        normalMaxBytes: lengthGovernance.rawByteWarn,
        warningMaxBytes: lengthGovernance.rawByteError,
        counts: ['frontMatter', 'tables', 'fences', 'BOM', 'lineEndings'],
        actionAtFailure: '新建下一分片或归档后再写入；不得通过 proof 或换行归一化规避。',
      },
      rolloverHint: '索引最多保留 maxRecentEntries 条带分片链接和 rawSHA256 的近期摘要；根索引可用空 sentinel 初始化。维护者按 maxEntries 与现有原始 UTF-8 容量规则通过受管文档流程更新分片与索引。',
    };
  }
  return docs;
}

function validateStateDocIndex(options = {}) {
  const templateId = String(options.templateId || '');
  const document = options.document || {};
  const failures = [];
  const repoRoot = path.resolve(String(options.repoRoot || ''));
  const indexInput = String(options.indexFile || '');
  const resolvedIndex = path.resolve(repoRoot, indexInput);
  const relativeIndex = path.relative(repoRoot, resolvedIndex).split(path.sep).join('/');
  const canonical = Object.entries(STATE_DOC_SHARDS).find(([, item]) => item.indexPath === relativeIndex);
  if (!indexInput || !canonical) {
    const expectedPath = STATE_DOC_SHARDS[templateId]?.indexPath || 'STATE_DOC_SHARDS 中的唯一规范路径';
    return [{ code: 'state-index-file-path-invalid', message: `索引文件必须位于唯一规范路径 ${expectedPath}` }];
  }
  const [expectedTemplate, config] = canonical;
  if (templateId !== expectedTemplate) {
    return [{ code: 'state-index-template-invalid', message: `${relativeIndex} 必须使用模板 ${expectedTemplate}，不能使用 ${templateId || '空模板'}` }];
  }

  const metadata = document.frontMatter?.data || {};
  if (metadata.module !== 'root') {
    failures.push({ code: 'state-index-module-invalid', message: `${relativeIndex} 是规范根索引，metadata.module 必须为 root` });
  }
  if (metadata.template !== expectedTemplate) {
    failures.push({ code: 'state-index-template-invalid', message: `${relativeIndex} 的 metadata.template 必须为 ${expectedTemplate}` });
  }

  const sections = Array.isArray(document.sections) ? document.sections : [];
  const section = (id, parent = sections) => parent.find((item) => parseHeadingBracketSuffix(String(item?.title || '').trim()).canonical === id);
  const policy = String(section('shardingPolicy')?.bodyText || '');
  const declaredRoles = ['summary', 'recentEntries', 'currentShard', 'rawSHA256'];
  const indexLines = policy.split(/\r?\n/).filter((line) => /^\s*-\s*index\s*:/i.test(line));
  if (indexLines.length !== 1) {
    failures.push({ code: 'state-index-role-count', message: `索引必须有且只有一行 index 角色声明，实得 ${indexLines.length}` });
  }
  const indexLine = indexLines[0] || '';
  const roleValues = new Map();
  for (const match of indexLine.matchAll(/(?:\bindex\s*:\s*|[;；])\s*(summary|recentEntries|currentShard|rawSHA256)\s*=\s*([^;；]*)/gi)) {
    const role = match[1].toLowerCase();
    const values = roleValues.get(role) || [];
    values.push(match[2]);
    roleValues.set(role, values);
  }
  for (const role of declaredRoles) {
    const values = roleValues.get(role.toLowerCase()) || [];
    if (values.length === 0) {
      failures.push({ code: 'state-index-role-missing', message: `索引 index 行缺少 ${role}` });
    } else if (values.length !== 1) {
      failures.push({ code: 'state-index-role-count', message: `索引 index 行中的 ${role} 必须且只能声明一次，实得 ${values.length}` });
    } else if (!String(values[0]).trim()) {
      failures.push({ code: 'state-index-role-value-empty', message: `索引 index 行中的 ${role} 值不能为空` });
    }
  }

  const overview = section('overview');
  const purpose = String(section('purpose', Array.isArray(overview?.subsections) ? overview.subsections : [])?.bodyText || '').trim();
  if (!purpose) failures.push({ code: 'state-index-summary-missing', message: '根索引 overview.purpose 必须提供真实摘要' });

  const recent = section(config.recentEntriesSection);
  const recentText = String(recent?.bodyText || '');
  const recentShape = analyzeRecentEntries(recentText, templateId);
  const recentCount = recentShape.count;
  const shardLines = findCurrentShardLines(policy);
  const emptyShardSentinel = shardLines.length === 1
    && /^\s*-\s*currentShard\s*:\s*empty\s*;\s*rawSHA256\s*=\s*empty\s*$/i.test(shardLines[0]);
  if (recentCount > config.maxRecentEntries) {
    failures.push({ code: 'state-index-recent-limit', message: `近期索引条目 ${recentCount} 超过上限 ${config.maxRecentEntries}` });
  }
  if (recentShape.isEmptySentinel && !emptyShardSentinel) {
    failures.push({ code: 'state-index-empty-recent-current-shard-invalid', message: '“暂无近期条目”只能与 currentShard: empty; rawSHA256=empty 初始化 sentinel 同时使用' });
  } else if (!recentShape.isEmptySentinel && recentCount === 0) {
    failures.push({ code: 'state-index-empty-sentinel-required', message: '没有近期摘要时必须明确写“暂无近期条目。”' });
  }
  validateRecentEntryStructure(recentShape, failures);
  validateRecentEntryReferences({ repoRoot, resolvedIndex, templateId, config, gateConfig: options.gateConfig, shape: recentShape, failures });
  if (templateId === 'LogV1') validateCompactLogEntries(recentShape, failures);

  if (shardLines.length !== 1) {
    failures.push({ code: 'state-index-current-shard-count', message: `索引必须有且只有一个 currentShard 链接，实得 ${shardLines.length}` });
    return failures;
  }
  if (emptyShardSentinel) {
    if (recentCount > 0) failures.push({ code: 'state-index-empty-shard-has-recent-entries', message: '空分片 sentinel 只能用于尚无近期索引条目的初始化状态' });
    return failures;
  }
  const reference = parseShardReference(shardLines[0]);
  if (!reference) {
    failures.push({ code: 'state-index-current-shard-invalid', message: 'currentShard 必须是相对 Markdown 链接并携带 64 位 rawSHA256' });
    return failures;
  }
  validateShardReference({ repoRoot, indexFile: resolvedIndex, reference, config, gateConfig: options.gateConfig, prefix: 'state-index-shard', failures });
  return failures;
}

function analyzeRecentEntries(markdown, templateId) {
  const source = String(markdown || '');
  const hasFencedCode = /(?:^|\r?\n)\s*```/.test(source);
  const text = stripFencedCode(source);
  const lines = text.split(/\r?\n/);
  const headings = [];
  let currentHeading = null;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (/^\s*###\s+/.test(line)) {
      if (currentHeading) currentHeading.endLine = lineIndex - 1;
      currentHeading = { heading: line.trim(), lines: [line], startLine: lineIndex, endLine: lines.length - 1 };
      headings.push(currentHeading);
    } else if (currentHeading) {
      currentHeading.lines.push(line);
    }
  }
  const tables = collectMarkdownTableBlocks(lines);
  const tableRows = tables.flatMap((table) => table.rows);
  const allowedFields = {
    LogV1: /^(?:类型|摘要|分片)\s*[:：]/,
    ProgressV1: /^(?:分片)\s*[:：]/,
    TaskListV1: /^(?:优先级|状态|关联项|验收|分片)\s*[:：]/,
    LessonsV1: /^(?:类型|触发场景|症状|根因|正确做法|关联|状态|分片)\s*[:：]/,
  }[templateId];
  const listEntries = lines
    .map((line, lineIndex) => {
      const match = /^\s*-\s+(.+?)\s*$/.exec(line);
      return match ? { text: match[1], lineIndex, isCheckbox: /^\[[ xX]\]\s/.test(match[1]) } : null;
    })
    .filter((entry) => entry && (entry.isCheckbox || !allowedFields?.test(entry.text)));
  const isEmptySentinel = source.trim() === '- 暂无近期条目。' && !hasFencedCode;
  const count = isEmptySentinel ? 0 : headings.length + tableRows.length + listEntries.length;
  return { count, headings, tableRows, tables, listEntries, lines, templateId, allowedFields, hasFencedCode, isEmptySentinel };
}

function validateRecentEntryStructure(shape, failures) {
  if (shape.hasFencedCode) failures.push({ code: 'state-index-unstructured-entry', message: '近期区不得用代码围栏隐藏流水或摘要' });
  if (shape.isEmptySentinel) return;
  if (shape.count === 0) {
    failures.push({ code: 'state-index-empty-sentinel-required', message: '没有近期摘要时必须明确写“暂无近期条目。”' });
    if (shape.lines.some((line) => line.trim())) {
      failures.push({ code: 'state-index-unstructured-entry', message: '近期区只接受紧凑摘要项或明确空 sentinel，不接受自由正文、引用或未识别列表' });
    }
    return;
  }

  const tableLineIndexes = new Set();
  const acceptedTableLineIndexes = new Set();
  for (const table of shape.tables) {
    for (const lineIndex of table.lineIndexes) tableLineIndexes.add(lineIndex);
    if (!isAllowedRecentTable(shape.templateId, table.header) || table.rows.length === 0) {
      failures.push({ code: 'state-index-unstructured-entry', message: '近期区表格必须使用已支持的紧凑摘要结构并含有数据项' });
      continue;
    }
    for (const lineIndex of table.lineIndexes) acceptedTableLineIndexes.add(lineIndex);
  }
  const headingLineIndexes = new Set(shape.headings.map((entry) => entry.startLine));
  for (let lineIndex = 0; lineIndex < shape.lines.length; lineIndex += 1) {
    const line = shape.lines[lineIndex];
    if (!line.trim() || headingLineIndexes.has(lineIndex)) continue;
    if (tableLineIndexes.has(lineIndex)) {
      if (!acceptedTableLineIndexes.has(lineIndex)) continue;
      continue;
    }
    const heading = shape.headings.find((entry) => lineIndex > entry.startLine && lineIndex <= entry.endLine);
    const listEntry = /^\s*-\s+(.+?)\s*$/.exec(line);
    if (heading && listEntry && !/^\[[ xX]\]\s/.test(listEntry[1]) && shape.allowedFields?.test(listEntry[1])) continue;
    if (!heading && listEntry && !/^\[[ xX]\]\s/.test(listEntry[1]) && hasCompactLinkedSummary(listEntry[1])) continue;
    failures.push({ code: 'state-index-unstructured-entry', message: '近期区只接受紧凑摘要项或明确空 sentinel，不接受自由正文、引用或未识别列表' });
  }
}

function isAllowedRecentTable(templateId, header) {
  const cells = String(header || '').replace(/^\s*\||\|\s*$/g, '').split('|').map((cell) => cell.trim());
  return templateId === 'ProgressV1' && cells.length === 3 && cells[0] === '项' && cells[1] === '状态' && cells[2] === '备注';
}

function hasCompactLinkedSummary(text) {
  if (!parseShardReference(text)) return false;
  const summary = String(text || '')
    .replace(/\[[^\]]+\]\([^)]+\)/, ' ')
    .replace(/rawSHA256\s*=\s*`?[a-f0-9]{64}`?/i, ' ')
    .replace(/[;|`]/g, ' ')
    .trim();
  return summary.length > 0;
}

function validateRecentEntryReferences({ repoRoot, resolvedIndex, templateId, config, gateConfig, shape, failures }) {
  if (shape.isEmptySentinel) return;
  const units = [];
  for (const entry of shape.headings) units.push({ text: entry.lines.join('\n') });
  for (const row of shape.tableRows) units.push({ text: row.text });
  for (const item of shape.listEntries) units.push({ text: item.text });
  for (const unit of units) {
    const reference = parseShardReference(unit.text);
    if (!reference) {
      failures.push({ code: 'state-index-entry-source-missing', message: '每条近期摘要都必须含有分片相对链接及 rawSHA256' });
      continue;
    }
    validateShardReference({ repoRoot, indexFile: resolvedIndex, reference, config, gateConfig, prefix: 'state-index-entry-shard', failures });
  }
}

function validateCompactLogEntries(shape, failures) {
  for (const entry of shape.headings) {
    const body = entry.lines.slice(1).map((line) => line.trim()).filter(Boolean);
    let summaryCount = 0;
    let typeCount = 0;
    let sourceCount = 0;
    if (entry.heading.length > 160) failures.push({ code: 'state-index-entry-summary-too-long', message: '日志索引近期标题不得超过 160 个字符' });
    for (const line of body) {
      const field = /^-\s+([^:：]+)\s*[:：]\s*(.*)$/.exec(line);
      if (!field || !['类型', '摘要', '分片'].includes(field[1].trim())) {
        failures.push({ code: 'state-index-entry-detail-forbidden', message: '日志索引近期项只允许类型、简短摘要与分片证据，不得写普通日志字段或正文流水' });
        continue;
      }
      if (field[1].trim() === '类型' && field[2].trim()) {
        typeCount += 1;
        if (field[2].trim().length > 40) failures.push({ code: 'state-index-entry-summary-too-long', message: '日志索引近期项类型不得超过 40 个字符' });
      }
      if (field[1].trim() === '分片') sourceCount += 1;
      if (field[1].trim() === '摘要' && field[2].trim()) summaryCount += 1;
      if (field[1].trim() === '摘要' && field[2].trim().length > 240) {
        failures.push({ code: 'state-index-entry-summary-too-long', message: '日志索引近期摘要不得超过 240 个字符' });
      }
    }
    if (typeCount !== 1) failures.push({ code: 'state-index-entry-type-missing', message: '日志索引每条近期项必须且只能有一个非空类型' });
    if (summaryCount !== 1) failures.push({ code: 'state-index-entry-summary-missing', message: '日志索引每条近期项必须且只能有一个非空摘要' });
    if (sourceCount !== 1) failures.push({ code: 'state-index-entry-source-missing', message: '日志索引每条近期项必须且只能声明一个分片来源' });
  }
}

function validateShardReference({ repoRoot, indexFile, reference, config, gateConfig, prefix, failures }) {
  const inspected = inspectShardReference({ repoRoot, indexFile, reference, config, gateConfig, prefix });
  if (!inspected.ok) {
    failures.push(inspected.diagnostic);
    return;
  }
  if (inspected.actualHash !== reference.hash) {
    failures.push({ code: `${prefix}-hash-mismatch`, message: `分片 rawSHA256 不匹配：${inspected.normalizedTarget}` });
  }
}

function inspectShardReference({ repoRoot, indexFile, reference, config, gateConfig, prefix }) {
  const targetPath = path.resolve(path.dirname(indexFile), reference.path);
  const relativeTarget = path.relative(repoRoot, targetPath);
  if (!relativeTarget || relativeTarget === '..' || relativeTarget.startsWith(`..${path.sep}`) || path.isAbsolute(relativeTarget)) {
    return shardInspectionFailure(`${prefix}-out-of-tree`, `分片链接越出仓库根：${reference.path}`);
  }
  const normalizedTarget = relativeTarget.split(path.sep).join('/');
  const shardPatterns = [config.currentShardPattern, config.recoveryShardPattern].filter(Boolean);
  if (!shardPatterns.some((pattern) => matchesShardPattern(normalizedTarget, pattern))) {
    return shardInspectionFailure(`${prefix}-path-invalid`, `分片路径不符合 ${shardPatterns.join(' 或 ')}：${normalizedTarget}`);
  }
  try {
    const targetStat = assertNoReparsePath(repoRoot, targetPath);
    const lengthGovernance = getMarkdownLengthGovernanceConfig(gateConfig);
    if (lengthGovernance.enabled
      && hasValidRawByteErrorLimit(lengthGovernance)
      && targetStat.size > lengthGovernance.rawByteError) {
      return shardInspectionFailure(
        `${prefix}-too-large`,
        `分片原始字节数 ${targetStat.size} 超过 failure 上限 ${lengthGovernance.rawByteError}：${normalizedTarget}`,
      );
    }
    const descriptor = fs.openSync(targetPath, fs.constants.O_RDONLY);
    let bytes;
    let descriptorStat;
    let descriptorAfterStat;
    try {
      descriptorStat = fs.fstatSync(descriptor);
      if (!descriptorStat.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'ERR_NOT_FILE' });
      if (lengthGovernance.enabled
        && hasValidRawByteErrorLimit(lengthGovernance)
        && descriptorStat.size > lengthGovernance.rawByteError) {
        return shardInspectionFailure(
          `${prefix}-too-large`,
          `分片原始字节数 ${descriptorStat.size} 超过 failure 上限 ${lengthGovernance.rawByteError}：${normalizedTarget}`,
        );
      }
      bytes = fs.readFileSync(descriptor);
      descriptorAfterStat = fs.fstatSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    const finalStat = assertNoReparsePath(repoRoot, targetPath);
    if (!sameDocFileIdentity(descriptorStat, descriptorAfterStat)
      || !sameDocFileIdentity(targetStat, finalStat)
      || !sameDocFileIdentity(descriptorAfterStat, finalStat, { crossStatApis: true })
      || descriptorStat.size !== bytes.length) {
      return shardInspectionFailure(`${prefix}-unreadable`, `分片读取期间路径或内容发生变化：${normalizedTarget}`);
    }
    const actualHash = crypto.createHash('sha256').update(bytes).digest('hex');
    return {
      ok: true, targetPath, normalizedTarget, bytes, actualHash,
      identity: {
        dev: String(descriptorStat.dev), ino: String(descriptorStat.ino),
        size: String(descriptorStat.size), mtimeMs: String(descriptorStat.mtimeMs),
        nlink: String(descriptorStat.nlink),
      },
    };
  } catch (error) {
    return shardInspectionFailure(`${prefix}-unreadable`, `分片无法按仓库内普通文件读取：${normalizedTarget}（${error.code || error.message}）`);
  }
}

function shardInspectionFailure(code, message) {
  return { ok: false, diagnostic: { code, message } };
}

function findCurrentShardLines(policy) {
  return String(policy || '').split(/\r?\n/).filter((line) => /^\s*(?:-\s+)?currentShard\s*:/i.test(line));
}

function lineStartOffset(markdown, lineIndex) {
  const lines = String(markdown || '').split('\n');
  if (!Number.isInteger(lineIndex) || lineIndex < 0 || lineIndex >= lines.length) return -1;
  let offset = 0;
  for (let index = 0; index < lineIndex; index += 1) offset += lines[index].length + 1;
  return offset;
}

function resolveStateDocIndexHashRepairTemplate(indexPath) {
  return ['LogV1', 'ProgressV1', 'TaskListV1']
    .find((templateId) => STATE_DOC_SHARDS[templateId].indexPath === indexPath) || '';
}

function projectStateDocIndexHashSpans(options = {}) {
  const templateId = String(options.templateId || '');
  const config = STATE_DOC_SHARDS[templateId];
  const raw = String(options.rawContent ?? '');
  const repoRoot = path.resolve(String(options.repoRoot || ''));
  const indexFile = path.resolve(String(options.indexFile || ''));
  const relativeIndex = path.relative(repoRoot, indexFile).split(path.sep).join('/');
  if (!config || resolveStateDocIndexHashRepairTemplate(relativeIndex) !== templateId) {
    return { ok: false, code: 'state-index-file-path-invalid', message: 'rawSHA span 投影只支持规范 LogV1、ProgressV1 或 TaskListV1 根索引。' };
  }

  const policyBounds = locateSectionBounds(raw, 'shardingPolicy', 2);
  const recentBounds = locateSectionBounds(raw, config.recentEntriesSection, 2);
  if (policyBounds.status !== 'found' || recentBounds.status !== 'found') {
    return { ok: false, code: 'state-index-span-section-invalid', message: '索引策略或近期摘要 section 无法唯一定位。' };
  }

  const spans = [];
  const projectLine = (line, sectionText, sectionBounds, lineIndex, kind, entryIndex = null) => {
    if ((String(line).match(/\[[^\]]+\]\([^)]+\)/g) || []).length !== 1
      || (String(line).match(/rawSHA256\s*=/gi) || []).length !== 1) return false;
    const reference = parseShardReference(line);
    if (!reference || !Number.isInteger(reference.hashStart) || !Number.isInteger(reference.hashEnd)) return false;
    const start = sectionBounds.bounds.bodyStart + lineStartOffset(sectionText, lineIndex) + reference.hashStart;
    const existing = spans.find((span) => span.start === start);
    if (existing) {
      if (existing.end !== start + 64 || existing.sourceHash !== reference.rawHash
        || existing.path !== reference.path || existing.kind !== kind) return false;
      // 表格首行可同时属于H3容器与表格摘要，覆盖两条诊断但只写一次原始跨度。
      existing.referenceCount = (existing.referenceCount || 1) + 1;
      return true;
    }
    spans.push({
      kind,
      entryIndex,
      line: sectionBounds.bounds.headingLine + lineIndex + 2,
      start,
      end: start + (reference.hashEnd - reference.hashStart),
      path: reference.path,
      expectedHash: reference.hash,
      sourceHash: reference.rawHash,
    });
    return true;
  };

  const policyText = raw.slice(policyBounds.bounds.bodyStart, policyBounds.bounds.end);
  const currentLines = policyText.split(/\r?\n/)
    .map((line, lineIndex) => ({ line, lineIndex }))
    .filter(({ line }) => findCurrentShardLines(line).length === 1);
  if (currentLines.length !== 1 || !projectLine(currentLines[0].line, policyText, policyBounds, currentLines[0].lineIndex, 'currentShard')) {
    return { ok: false, code: 'state-index-span-current-shard-invalid', message: 'currentShard 原始哈希范围无法唯一投影。' };
  }

  const recentText = raw.slice(recentBounds.bounds.bodyStart, recentBounds.bounds.end);
  const recentShape = analyzeRecentEntries(recentText, templateId);
  if (recentShape.hasFencedCode || recentShape.isEmptySentinel) {
    return { ok: false, code: 'state-index-span-recent-structure-invalid', message: '近期摘要结构不支持 rawSHA span 投影。' };
  }
  for (let entryIndex = 0; entryIndex < recentShape.headings.length; entryIndex += 1) {
    const entry = recentShape.headings[entryIndex];
    const shardLines = entry.lines
      .map((line, lineIndex) => ({ line, lineIndex: entry.startLine + lineIndex }))
      .filter(({ line }) => templateId === 'ProgressV1' ? parseShardReference(line) : /^\s*-\s+分片\s*[:：]/.test(line));
    if (shardLines.length === 0 || (templateId !== 'ProgressV1' && shardLines.length !== 1)
      || !projectLine(shardLines[0].line, recentText, recentBounds, shardLines[0].lineIndex, 'record', entryIndex)) {
      return { ok: false, code: 'state-index-span-record-invalid', message: `第 ${entryIndex + 1} 条近期记录的分片原始哈希范围无法唯一投影。` };
    }
  }
  const extraEntries = [...recentShape.tableRows, ...recentShape.listEntries.map((entry) => ({ ...entry, text: recentShape.lines[entry.lineIndex] }))];
  for (const [entryIndex, entry] of extraEntries.entries()) {
    if (!projectLine(entry.text, recentText, recentBounds, entry.lineIndex, 'record', recentShape.headings.length + entryIndex)) {
      return { ok: false, code: 'state-index-span-record-invalid', message: '近期表格或列表摘要的分片原始哈希范围无法唯一投影。' };
    }
  }
  const referenceCount = spans.reduce((count, span) => count + (span.referenceCount || 1), 0);
  if (referenceCount !== 1 + recentShape.headings.length + extraEntries.length) {
    return { ok: false, code: 'state-index-span-reference-count-invalid', message: '近期记录引用数量与 rawSHA span 数量不一致。' };
  }
  return { ok: true, spans };
}

function readStateDocShardReference(options = {}) {
  const templateId = String(options.templateId || '');
  const config = STATE_DOC_SHARDS[templateId];
  const prefix = options.kind === 'record' ? 'state-index-entry-shard' : 'state-index-shard';
  if (!config) return shardInspectionFailure('state-index-template-invalid', `不支持读取模板 ${templateId} 的分片。`);
  return inspectShardReference({
    repoRoot: path.resolve(String(options.repoRoot || '')),
    indexFile: path.resolve(String(options.indexFile || '')),
    reference: options.reference,
    config,
    gateConfig: options.gateConfig,
    prefix,
  });
}

function parseShardReference(text) {
  const match = String(text || '').match(/\[[^\]]+\]\(([^)]+)\)[^\r\n]*rawSHA256\s*=\s*`?([a-f0-9]{64})`?/i);
  if (!match || /[?#]/.test(match[1]) || /[\\\0]/.test(match[1]) || /^(?:[a-z]:|\/|\\)/i.test(match[1])) return null;
  try {
    const decoded = decodeURIComponent(match[1]);
    if (!decoded || /[?#\\\0]/.test(decoded) || /^(?:[a-z]:|\/|\\)/i.test(decoded)) return null;
    const hashStart = match.index + match[0].lastIndexOf(match[2]);
    return {
      path: decoded,
      hash: match[2].toLowerCase(),
      rawHash: match[2],
      hashStart,
      hashEnd: hashStart + match[2].length,
    };
  } catch {
    return null;
  }
}

function collectMarkdownTableBlocks(lines) {
  const tables = [];
  for (let index = 0; index + 1 < lines.length; index += 1) {
    if (!/^\s*\|/.test(lines[index]) || !/^\s*\|/.test(lines[index + 1] || '')) continue;
    if (!/^\s*\|[\s:|+-]+\|\s*$/.test(lines[index + 1])) continue;
    const table = {
      header: lines[index],
      lineIndexes: [index, index + 1],
      rows: [],
    };
    let rowIndex = index + 2;
    while (rowIndex < lines.length && /^\s*\|/.test(lines[rowIndex])) {
      table.lineIndexes.push(rowIndex);
      table.rows.push({ lineIndex: rowIndex, text: lines[rowIndex] });
      rowIndex += 1;
    }
    tables.push(table);
    index = rowIndex - 1;
  }
  return tables;
}

function stripFencedCode(markdown) {
  return String(markdown || '').replace(/^\s*```[^\r\n]*\r?\n[\s\S]*?^\s*```\s*$/gm, '');
}

function matchesShardPattern(file, pattern) {
  if (String(pattern || '').startsWith('^') && String(pattern || '').endsWith('$')) {
    try { return new RegExp(pattern).test(file); } catch { return false; }
  }
  const expression = pattern
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace('YYYY', '\\d{4}')
    .replace('MM', '(?:0[1-9]|1[0-2])')
    .replace('DD', '(?:0[1-9]|[12]\\d|3[01])')
    .replace(/<[^>]+>/g, '[^/]+');
  return new RegExp(`^${expression}$`).test(file);
}

function isCanonicalStateDocShardPath(templateId, filePath) {
  const config = STATE_DOC_SHARDS[templateId];
  if (!config || typeof filePath !== 'string' || filePath.includes('\\')) return false;
  return [config.currentShardPattern, config.recoveryShardPattern]
    .filter((pattern) => typeof pattern === 'string')
    .some((pattern) => matchesShardPattern(filePath, pattern));
}

function assertNoReparsePath(root, target) {
  const relative = path.relative(root, target);
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) throw Object.assign(new Error('reparse point'), { code: 'ERR_REPARSE_POINT' });
  }
  const stat = fs.statSync(target);
  if (!stat.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'ERR_NOT_FILE' });
  return stat;
}

module.exports = {
  parseShardReference,
  STATE_DOC_SHARDS,
  analyzeRecentEntries,
  buildStateDocShardingGuidance,
  isCanonicalStateDocShardPath,
  projectStateDocIndexHashSpans,
  resolveStateDocIndexHashRepairTemplate,
  readStateDocShardReference,
  validateStateDocIndex,
};
