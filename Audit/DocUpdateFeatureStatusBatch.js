// @aiep cross-project-audit-contract-improvement-plan#feature/doc-contract
'use strict';

const { parseMarkdownDocument, parseHeadingBracketSuffix } = require('./DocumentGate/MarkdownDocumentParser.js');
const { getDocumentGateConfig } = require('./DocumentGate/DocumentGateConfig.js');
const { locateSectionBounds } = require('./DocSectionLocator.js');

function parseFeatureStatusBatch(rawValue) {
  let values;
  try { values = JSON.parse(rawValue); } catch { return invalid('featureStatuses 必须是有效 JSON 数组。'); }
  if (!Array.isArray(values) || values.length < 1 || values.length > 100) {
    return invalid('featureStatuses 必须包含 1 至 100 项。');
  }
  const seen = new Set();
  const batch = [];
  for (const item of values) {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || Object.keys(item).sort().join(',') !== 'featureId,status') {
      return invalid('featureStatuses 每项只能包含 featureId 和 status。');
    }
    const featureId = item.featureId;
    const status = item.status;
    if (typeof featureId !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(featureId)) {
      return invalid('featureStatuses 的 featureId 格式无效。');
    }
    if (seen.has(featureId)) return invalid(`featureStatuses 存在重复 ID：${featureId}。`);
    if (!['done', 'partial', 'pending', 'blocked'].includes(status)) return invalid(`featureStatuses 的状态值无效：${featureId}。`);
    seen.add(featureId);
    batch.push({ featureId, status });
  }
  return { ok: true, batch };
}

async function renderFeatureStatusBatch(options) {
  const parsedBatch = parseFeatureStatusBatch(options.rawValue);
  if (!parsedBatch.ok) return parsedBatch;
  const parsed = await options.parseMarkdownDocument(options.markdown, options.parseOptions);
  const sections = (parsed.sections || []).filter((section) =>
    options.parseHeadingBracketSuffix(section.title).canonical === 'featureList');
  if (sections.length !== 1 || !Array.isArray(parsed.featureItems)) {
    return invalid('正式 Markdown parser 无法唯一定位 featureList。', 'doc-update-feature-status-batch-parser-invalid');
  }
  const section = sections[0];
  const located = options.locateSectionBounds(options.markdown, 'featureList', 2);
  if (located.status !== 'found') return invalid('featureList 原始字节范围无法唯一定位。', 'doc-update-feature-status-batch-parser-invalid');

  const replacements = [];
  const sectionItems = parsed.featureItems.filter((item) => item.sectionTitle === section.title);
  const source = options.markdown.slice(located.bounds.bodyStart, located.bounds.end);
  const sourceLines = source.match(/[^\n]*\n|[^\n]+$/g) || [];
  for (const item of parsedBatch.batch) {
    const matches = sectionItems.filter((entry) => entry.id === item.featureId);
    if (matches.length !== 1) return invalid(`featureList 中必须唯一存在可见条目 feature/${item.featureId}。`, 'doc-update-feature-status-batch-target-invalid');
    const escapedId = item.featureId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const candidatePattern = new RegExp(`^\\s*[-*+]\\s+feature/${escapedId}:`);
    const linePattern = new RegExp(`^(\\s*[-*+]\\s+feature/${escapedId}:\\s*)(done|partial|pending|blocked)(?=:\\s*)`);
    let lineOffset = 0;
    const candidates = [];
    for (const rawLine of sourceLines) {
      const line = rawLine.replace(/\n$/, '').replace(/\r$/, '');
      if (candidatePattern.test(line)) {
        const match = linePattern.exec(line);
        if (!match) return invalid(`feature/${item.featureId} 存在无法识别的原始状态行。`, 'doc-update-feature-status-batch-target-invalid');
        candidates.push({
          start: located.bounds.bodyStart + lineOffset + match[1].length,
          status: match[2],
          text: line.trim().replace(/^[-*+]\s+/, ''),
        });
      }
      lineOffset += rawLine.length;
    }
    if (candidates.length !== 1 || candidates[0].text !== matches[0].text) {
      return invalid(`feature/${item.featureId} 原始行无法与唯一可见条目对应。`, 'doc-update-feature-status-batch-target-invalid');
    }
    replacements.push({ ...candidates[0], nextStatus: item.status });
  }
  let markdown = options.markdown;
  for (const item of replacements.sort((left, right) => right.start - left.start)) {
    markdown = `${markdown.slice(0, item.start)}${item.nextStatus}${markdown.slice(item.start + item.status.length)}`;
  }
  const verified = await options.parseMarkdownDocument(markdown, options.parseOptions);
  for (const item of parsedBatch.batch) {
    const matches = (verified.featureItems || []).filter((entry) => entry.sectionTitle === section.title && entry.id === item.featureId);
    if (matches.length !== 1 || matches[0].status !== item.status) {
      return invalid(`feature/${item.featureId} 更新结果与正式 parser 不一致。`, 'doc-update-feature-status-batch-target-invalid');
    }
  }
  return { ok: true, markdown, batch: parsedBatch.batch };
}

async function renderFeatureStatusBatchUpdate({ context, session, markdown }) {
  const gate = getDocumentGateConfig(context.config || {});
  const parseOptions = { rulePattern: gate.rulePattern, featureItemPattern: gate.implementationTracking?.featureItemPattern, acceptanceItemPattern: gate.implementationTracking?.acceptanceItemPattern };
  const parser = context.auditSession && typeof context.auditSession.parseMarkdownDocument === 'function'
    ? context.auditSession.parseMarkdownDocument.bind(context.auditSession)
    : null;
  return renderFeatureStatusBatch({
    markdown,
    rawValue: session.answers.featureStatuses,
    parseOptions,
    parseMarkdownDocument: (source, options) => parser
      ? parser(`content:${session.file}`, source, options, parseMarkdownDocument)
      : parseMarkdownDocument(source, options),
    parseHeadingBracketSuffix,
    locateSectionBounds,
  });
}

function invalid(message, code = 'doc-update-feature-status-batch-invalid') {
  return { ok: false, code, message };
}

module.exports = { parseFeatureStatusBatch, renderFeatureStatusBatch, renderFeatureStatusBatchUpdate };
