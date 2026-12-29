// @aiep aiep-implementation-plan#feature/trial-parser-line-start
// @aiep aiep-implementation-plan#feature/trial-specv1-slots
// 锚点 docId 须落在本轮变更集中已扫描的受管 Markdown（documentIndex），否则 code-anchor 会报 code-anchor.unknown-doc。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getAcceptanceObligations, validatesFreshLossReceipt } = require('../Acceptance/AcceptanceObligations.js');
const { isTrustedNonPlanTemplate } = require('./NonPlanAcceptancePolicy.js');
const { takeAcceptanceAuditPending } = require('../Acceptance/AcceptanceAuditContext.js');
const { validatePruningReceiptBinding } = require('../Acceptance/AcceptanceHistoryPruning.js');
const { readCloseoutReceiptForProposal } = require('../Acceptance/AcceptanceCloseoutProposal.js');
const { failure, pass, warning } = require('../RuleRunner.js');
const {
  listApplicableAcceptanceCommandIds,
  resolveAcceptanceCommand,
} = require('../Acceptance/AcceptanceProofRunner.js');
const {
  decodePlanContent,
  hashPlanContent,
  readCloseoutReceipt,
  classifyCloseoutReceiptFailure,
  validateCloseoutReceipt,
} = require('../Acceptance/AcceptanceCloseoutReceipt.js');
const { isMarkdown, isTextFile, safeReadFile, normalizePath } = require('../FileUtils.js');
const { assertGitPathsRepresentable, getAllTrackedFiles, gitOrEmpty, resolveHeadObjectPath } = require('../GitUtils.js');
const { parseMarkdownDocument, parseHeadingBracketSuffix } = require('./MarkdownDocumentParser.js');
const { hasVisibleMarkdownContent, validateDocumentTemplateQuality } = require('./DocumentTemplateQuality.js');
const { STATE_DOC_SHARDS, validateStateDocIndex } = require('../StateDocSharding.js');
const { MARKDOWN_LENGTH_GOVERNANCE_DIAGNOSTIC_IDS } = require('./MarkdownLengthGovernanceAnchors.js');
const { findPlanAcceptanceOrderViolation } = require('../Rules/PlanAcceptanceOrder.js');
const RAW_BYTE_CAPACITY_DIAGNOSTIC_ID = 'markdown-raw-byte-capacity';
const BODY_FORMAT_CONSTANTS = require('../Template/TemplateContractConstants.json').validBodyFormats;
const {
  getDocumentGateConfig,
  getMarkdownLengthGovernanceConfig,
  getTemplateConfig,
  isManagedMarkdown,
} = require('./DocumentGateConfig.js');

/** 受管 Markdown 的 `protocol` 为 `aiep@MAJOR.MINOR` 形态时可进入结构与 `documentMap`（含暂未纳入 AIEP-v1 试验田的版本，用于跨 MAJOR 门禁）；语义层（Structured Rules / templateBinding）仅处理 `protocol === 'aiep@1.0'`。省略或非法形态的 `protocol` 仅触发 front matter 结构诊断，不写 `documentMap`。 */
function hasStructuredTrialProtocol(parsed) {
  return /^aiep@\d+\.\d+$/.test(String(parsed?.frontMatter?.data?.protocol || '').trim());
}

function getDocumentParseOptions(gateConfig) {
  return {
    rulePattern: gateConfig.rulePattern,
    featureItemPattern: gateConfig.implementationTracking?.featureItemPattern,
    acceptanceItemPattern: gateConfig.implementationTracking?.acceptanceItemPattern,
  };
}

async function parseDocumentWithSession(context, cacheKey, content, gateConfig) {
  const options = getDocumentParseOptions(gateConfig);
  const session = context?.auditSession;
  if (session && typeof session.parseMarkdownDocument === 'function') {
    return session.parseMarkdownDocument(cacheKey, content, options, parseMarkdownDocument);
  }
  return parseMarkdownDocument(content, options);
}

/** Document Rules 在看到 Gate 已为该 Markdown 报错时跳过语义裁判，避免噪声（见 docs/audit/plan/0001-unified-constraints-plan-v1.md §2.1 / §4.5）。 */
function gateMarkStructuralSkip(context, filePath) {
  const fp = typeof filePath === 'string' ? filePath.trim() : '';
  if (!fp || !context || !context.documentMap || typeof context.documentMap !== 'object') return;
  const doc = context.documentMap[fp];
  if (!doc || typeof doc !== 'object') return;
  doc.gateBlocksStructuredRules = true;
}

async function checkDocumentGate(context) {
  const gateConfig = getDocumentGateConfig(context.config);
  if (!gateConfig.enabled) return null;

  // 全仓 docId 索引：供 code-anchor 判定文档是否真实存在于仓库（不局限于变更集）。
  // 必须在下方「无变更集 Markdown 即早返回」之前构建，否则仅改核心 JS（无 .md 变更）时索引为空，
  // 既有锚点会被误报 unknown-doc。
  await buildRepoDocumentIndex(context, gateConfig);

  const markdownFiles = resolveAiepMdPriority(
    context.filePaths
      .filter(isMarkdown)
      .filter((file) => isManagedMarkdown(file, gateConfig)),
  );

  if (markdownFiles.length === 0) return null;

  const results = [];
  for (const file of markdownFiles) {
    const fileResults = await checkDocumentFile(context, file, gateConfig);
    results.push(...fileResults);
  }
  const duplicateIdResults = collectDocumentIndexIdCollisions(context);
  results.push(...duplicateIdResults);

  if (results.length > 0) return results;
  const auditedMarkdownFiles = markdownFiles.filter((f) => Boolean(context.documentMap?.[f]));
  if (auditedMarkdownFiles.length === 0) return null;
  return pass({
    id: 'document-gate.pass',
    message: `Document Gate 通过：${auditedMarkdownFiles.join(', ')}`,
    files: auditedMarkdownFiles,
    source: source(context),
    tags: ['docs', 'document-gate'],
  });
}

async function discoverManagedDocumentsForRead(context, options = {}) {
  const gateConfig = options.gateConfig || getDocumentGateConfig(context.config || {});
  if (!gateConfig.enabled) return { docs: {}, diagnosticsByFile: {}, files: [] };
  const candidates = resolveManagedDocumentReadCandidates(context, gateConfig, options);
  const docs = {};
  const diagnosticsByFile = {};

  for (const file of candidates) {
    const result = await inspectManagedDocumentReadCandidate(context, file, gateConfig);
    if (result.ok) {
      docs[file] = result.doc;
      if (result.diagnostics.length > 0) {
        diagnosticsByFile[file] = result.diagnostics;
      }
      continue;
    }
    if (result.diagnostics.length > 0) {
      diagnosticsByFile[file] = result.diagnostics;
    }
  }

  return {
    docs,
    diagnosticsByFile,
    files: Object.keys(docs).sort(),
  };
}

function resolveManagedDocumentReadCandidates(context, gateConfig, options) {
  const explicit = Array.isArray(options.onlyFiles)
    ? options.onlyFiles.map((file) => normalizePath(String(file || '').trim())).filter(Boolean)
    : null;
  const sourceFiles = explicit || getTrackedFilesForSession(context);
  const seen = new Set();
  const candidates = [];
  for (const file of sourceFiles) {
    const normalized = normalizePath(String(file || '').trim());
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    if (!isMarkdown(normalized) || !isManagedMarkdown(normalized, gateConfig)) continue;
    candidates.push(normalized);
  }
  return resolveAiepMdPriority(candidates).sort((a, b) => a.localeCompare(b));
}

async function inspectManagedDocumentReadCandidate(context, file, gateConfig) {
  const absolute = path.join(context.root, file);
  if (!fs.existsSync(absolute)) {
    return { ok: false, diagnostics: [createReadDiagnostic('file-missing', `${file} 文件不存在。`)] };
  }
  if (!isTextFile(file, context.config.textExtensions)) {
    return { ok: false, diagnostics: [createReadDiagnostic('not-text', `${file} 不是可读取文本文件。`)] };
  }

  let parsed;
  try {
    parsed = await parseDocumentWithSession(
      context,
      `worktree:${file}`,
      safeReadFile(absolute, context.config.maxReadableBytes),
      gateConfig,
    );
  } catch (error) {
    return {
      ok: false,
      diagnostics: [createReadDiagnostic('parse-failed', `${file} 解析失败：${error.message || error}`)],
    };
  }

  if (!hasStructuredTrialProtocol(parsed)) {
    const diagnostics = [];
    const template = getTemplateConfig(context.config, parsed.frontMatter?.data?.template);
    validateFrontMatter(parsed, gateConfig, template, diagnostics);
    return {
      ok: false,
      diagnostics: normalizeReadDiagnostics(file, diagnostics.length > 0
        ? diagnostics
        : [createReadDiagnostic('not-aiep-managed', `${file} 缺少合法 protocol，不能作为合法受管文档。`)]),
    };
  }

  attachDocumentContext(context, file, parsed);
  const diagnostics = validateParsedDocument(context, file, parsed, gateConfig);
  const failures = diagnostics.filter((diagnostic) => diagnostic.level !== 'warning');
  if (failures.length > 0) {
    gateMarkStructuralSkip(context, file);
    return { ok: false, diagnostics: normalizeReadDiagnostics(file, failures) };
  }

  const doc = context.documentMap?.[file];
  if (!doc) {
    return {
      ok: false,
      diagnostics: [createReadDiagnostic('document-map-missing', `${file} 未进入 Document Gate documentMap。`)],
    };
  }
  return { ok: true, doc, diagnostics: normalizeReadDiagnostics(file, diagnostics) };
}

async function validateManagedDocumentContent(context, file, content, options = {}) {
  const gateConfig = options.gateConfig || getDocumentGateConfig(context.config || {});
  if (!gateConfig.enabled) return { ok: true, diagnostics: [] };
  let parsed;
  try {
    parsed = await parseDocumentWithSession(context, `content:${file}`, String(content || ''), gateConfig);
  } catch (error) {
    return {
      ok: false,
      diagnostics: normalizeReadDiagnostics(file, [
        createReadDiagnostic('parse-failed', `${file} 解析失败：${error.message || error}`),
      ]),
    };
  }
  if (!hasStructuredTrialProtocol(parsed)) {
    const diagnostics = [];
    const template = getTemplateConfig(context.config, parsed.frontMatter?.data?.template);
    validateFrontMatter(parsed, gateConfig, template, diagnostics);
    return {
      ok: false,
      diagnostics: normalizeReadDiagnostics(file, diagnostics.length > 0
        ? diagnostics
        : [createReadDiagnostic('not-aiep-managed', `${file} 缺少合法 protocol，不能作为合法受管文档。`)]),
    };
  }
  const diagnostics = validateParsedDocument(context, file, parsed, gateConfig, {
    ...options,
    content: String(content || ''),
    contentBytes: Buffer.from(String(content || ''), 'utf8'),
  });
  const normalized = normalizeReadDiagnostics(file, diagnostics);
  return {
    ok: normalized.every((diagnostic) => diagnostic.level === 'warning'),
    diagnostics: normalized,
  };
}

function createReadDiagnostic(id, message) {
  return {
    id: `document-gate.${id}`,
    level: 'failure',
    message,
  };
}

function normalizeReadDiagnostics(file, diagnostics) {
  return diagnostics.map((diagnostic) => ({
    id: String(diagnostic.id || '').startsWith('document-gate.')
      ? String(diagnostic.id)
      : `document-gate.${diagnostic.id || 'invalid-managed-document'}`,
    level: diagnostic.level || 'failure',
    message: String(diagnostic.message || `${file} 不是合法受管文档。`),
    file,
    suggestion: String(diagnostic.suggestion || ''),
  }));
}

async function checkDocumentFile(context, file, gateConfig) {
  const absolute = path.join(context.root, file);
  if (!fs.existsSync(absolute) || !isTextFile(file, context.config.textExtensions)) return [];

  const content = safeReadFile(absolute, context.config.maxReadableBytes);
  const parsed = await parseDocumentWithSession(context, `worktree:${file}`, content, gateConfig);
  if (!hasStructuredTrialProtocol(parsed)) {
    const fmDiagnostics = [];
    const template = getTemplateConfig(context.config, parsed.frontMatter?.data?.template);
    validateFrontMatter(parsed, gateConfig, template, fmDiagnostics);
    if (fmDiagnostics.length === 0) {
      return [];
    }
    return fmDiagnostics.map((diagnostic) => {
      const details = {
        id: `document-gate.${diagnostic.id}`,
        message: `Document Gate: ${file} ${diagnostic.message}`,
        files: [file],
        source: source(context),
        suggestion: diagnostic.suggestion || '',
        tags: ['docs', 'document-gate'],
      };
      return diagnostic.level === 'warning' ? warning(details) : failure(details);
    });
  }
  attachDocumentContext(context, file, parsed);
  await attachOldDocumentContext(context, file, gateConfig);
  const diagnostics = validateParsedDocument(context, file, parsed, gateConfig, {
    deferredPendingAcceptanceRecords: takeAcceptanceAuditPending(context, file, gateConfig),
  });

  const hasStructuralHardFailure = diagnostics.some((diagnostic) => diagnostic.level !== 'warning');
  if (hasStructuralHardFailure) gateMarkStructuralSkip(context, file);

  return diagnostics.map((diagnostic) => {
    const details = {
      id: diagnostic.id,
      message: `Document Gate: ${file} ${diagnostic.message}`,
      files: [file],
      source: source(context),
      suggestion: diagnostic.suggestion || '',
      tags: ['docs', 'document-gate'],
    };
    return diagnostic.level === 'warning' ? warning(details) : failure(details);
  });
}

function attachDocumentContext(context, file, parsed) {
  attachDocumentToMap(context, 'documentMap', file, parsed);
  attachDocumentIndex(context, file, parsed);
}

function attachDocumentIndex(context, file, parsed) {
  if (!context || !parsed) return;
  if (!context.documentIndex || typeof context.documentIndex !== 'object') {
    context.documentIndex = {};
  }
  if (!Array.isArray(context.documentIndexCollisions)) {
    context.documentIndexCollisions = [];
  }
  const docId = String(parsed.frontMatter?.data?.id || '').trim();
  if (!docId) return;
  const existing = context.documentIndex[docId];
  if (existing && existing.filePath && existing.filePath !== file) {
    context.documentIndexCollisions.push({
      docId,
      fileA: existing.filePath,
      fileB: file,
    });
    return;
  }
  context.documentIndex[docId] = {
    filePath: file,
    doc: context.documentMap?.[file] || null,
  };
}

/**
 * 构建全仓 docId 索引（context.repoDocumentIndex）：扫描仓库内全部受管 Markdown，
 * 解析 front matter id 与功能项，供 code-anchor 判定「文档是否真实存在于仓库」与解析其 features，
 * 不局限于本轮变更集。仅在 docAnchor 启用且本轮存在代码锚点时构建，避免无谓开销；单次构建后缓存于 context。
 */
async function buildRepoDocumentIndex(context, gateConfig) {
  if (context.config?.docAnchor?.enabled !== true) return;
  if (!context.codeAnchors || Object.keys(context.codeAnchors).length === 0) return;
  if (context.repoDocumentIndex && typeof context.repoDocumentIndex === 'object') return;

  const session = context?.auditSession;
  const cacheKey = `${path.resolve(context.root)}|${JSON.stringify(Object.keys(context.codeAnchors).sort())}`;
  if (session && typeof session.getRepoDocumentIndex === 'function') {
    context.repoDocumentIndex = await session.getRepoDocumentIndex(cacheKey, () => buildRepoDocumentIndexFresh(context, gateConfig));
    return;
  }
  context.repoDocumentIndex = await buildRepoDocumentIndexFresh(context, gateConfig);
}

async function buildRepoDocumentIndexFresh(context, gateConfig) {
  const index = {};
  const tracked = getTrackedFilesForSession(context);
  const seen = new Set();
  for (const file of tracked) {
    if (seen.has(file)) continue;
    seen.add(file);
    if (!isMarkdown(file) || !isManagedMarkdown(file, gateConfig)) continue;
    const absolute = path.join(context.root, file);
    if (!fs.existsSync(absolute) || !isTextFile(file, context.config.textExtensions)) continue;
    const content = safeReadFile(absolute, context.config.maxReadableBytes);
    let parsed;
    try {
      parsed = await parseDocumentWithSession(context, `worktree:${file}`, content, gateConfig);
    } catch {
      continue;
    }
    if (!hasStructuredTrialProtocol(parsed)) continue;
    const docId = String(parsed.frontMatter?.data?.id || '').trim();
    if (!docId) continue;
    const features = (parsed.featureItems || []).map((item) => normalizeTrackingItem(item));
    const existing = index[docId];
    if (existing) {
      // 受管 docId 在真实仓库应全局唯一（document-gate.duplicate-doc-id 守护变更集内唯一性）。
      // 同一 docId 多处声明仅见于测试 fixture：按 feature id 求并，消除 git ls-files 字典序导致的「取首个」
      // 非确定性（否则 itemId 存在性判定会随文件顺序漂移）。filePath 保留首个，仅用于诊断信息。
      const seenIds = new Set(existing.doc.features.map((f) => f.id));
      for (const f of features) {
        if (!seenIds.has(f.id)) {
          existing.doc.features.push(f);
          seenIds.add(f.id);
        }
      }
      continue;
    }
    index[docId] = { filePath: file, doc: { features } };
  }
  return index;
}

function getTrackedFilesForSession(context) {
  const cacheKey = path.resolve(context.root);
  const factory = () => {
    const files = getAllTrackedFiles(context.root);
    assertGitPathsRepresentable(files, 'DocumentGate tracked inventory');
    return files.map((item) => item.path);
  };
  const session = context?.auditSession;
  if (session && typeof session.getTrackedFiles === 'function') {
    return session.getTrackedFiles(cacheKey, factory);
  }
  return factory();
}

function attachDocumentToMap(context, mapKey, file, parsed) {
  if (!context || !file || !parsed) return;
  if (!context[mapKey] || typeof context[mapKey] !== 'object') {
    context[mapKey] = {};
  }
  const metadata = parsed.frontMatter?.data || {};
  const normalizedFeatures = (parsed.featureItems || []).map((item) => normalizeTrackingItem(item));
  const normalizedAcceptances = (parsed.acceptanceItems || []).map((item) => normalizeTrackingItem(item));
  const parseDiagnostics = inferParseErrors(parsed);
  const normalizedDoc = {
    __version: 'v1',
    filePath: file,
    metadata: {
      id: String(metadata.id || ''),
      type: String(metadata.type || ''),
      protocol: String(metadata.protocol || ''),
      format: String(metadata.format || ''),
      template: String(metadata.template || ''),
      status: normalizeStatus(metadata.status),
      module: String(metadata.module || ''),
      version: String(metadata.version || ''),
      datetime: String(metadata.datetime || ''),
    },
    title: String(parsed.title || ''),
    body: parsed.frontMatter?.body || '',
    sections: buildNormalizedSections(parsed.sections || [], normalizedFeatures, normalizedAcceptances),
    features: normalizedFeatures,
    acceptances: normalizedAcceptances,
    rules: parsed.rules || [],
    malformedItems: [
      ...(Array.isArray(parsed.malformedFeatureItems) ? parsed.malformedFeatureItems : []),
      ...(Array.isArray(parsed.malformedAcceptanceItems) ? parsed.malformedAcceptanceItems : []),
      ...(Array.isArray(parsed.malformedRules) ? parsed.malformedRules : []),
    ],
    parseError: false,
    errors: [],
  };
  const contractDiagnostics = validateDocumentMap(normalizedDoc);
  const diagnostics = [...parseDiagnostics, ...contractDiagnostics];
  normalizedDoc.parseError = diagnostics.length > 0;
  normalizedDoc.errors = diagnostics;
  normalizedDoc.gateBlocksStructuredRules = Boolean(normalizedDoc.parseError);
  context[mapKey][file] = normalizedDoc;
}

function normalizeTrackingItem(item) {
  const normalized = {
    ...item,
    id: String(item?.id || ''),
    status: normalizeStatus(item?.status),
    content: String(item?.content || ''),
    raw: String(item?.text || ''),
    evidence: normalizeEvidence(item?.evidence),
  };
  delete normalized.text;
  return normalized;
}

function normalizeEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object') return {};
  const testsRaw = typeof evidence.tests === 'string' ? evidence.tests.trim() : '';
  const files = toStringList(evidence.files);
  const tests = toStringList(evidence.tests);
  const out = {
    ...evidence,
    files,
    tests,
  };
  if (testsRaw) out.testsRaw = testsRaw;
  if (typeof out.datetime === 'string') out.datetime = out.datetime.trim();
  if (typeof out.commandId === 'string') out.commandId = out.commandId.trim();
  return out;
}

function toStringList(value) {
  if (Array.isArray(value)) {
    return [...new Set(value.map((item) => String(item || '').trim()).filter(Boolean))];
  }
  if (typeof value !== 'string') return [];
  return [...new Set(
    value
      .split(/[,\s]+/)
      .map((item) => item.trim())
      .filter(Boolean),
  )];
}

function buildNormalizedSections(sections, features, acceptances) {
  const groupedFeatures = groupTrackingItemsBySection(features);
  const groupedAcceptances = groupTrackingItemsBySection(acceptances);
  return sections.map((section) => {
    const key = String(section.title || '');
    const sectionFeatures = groupedFeatures.get(key) || [];
    const sectionAcceptances = groupedAcceptances.get(key) || [];
    return {
      ...section,
      title: String(section.title || ''),
      features: sectionFeatures,
      acceptances: sectionAcceptances,
    };
  });
}

function groupTrackingItemsBySection(items) {
  const grouped = new Map();
  for (const item of items) {
    const key = String(item.sectionTitle || '');
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(item);
  }
  return grouped;
}

function inferParseErrors(parsed) {
  const errors = [];
  const frontMatterError = parsed.frontMatter?.error;
  if (frontMatterError) {
    errors.push({
      id: 'front-matter',
      message: String(frontMatterError),
    });
  }
  if (!parsed.frontMatter?.hasTopMatter) {
    errors.push({
      id: 'missing-front-matter',
      message: '缺少顶部 YAML front matter。',
    });
  }
  return errors;
}

function validateDocumentMap(doc) {
  const errors = [];
  if (!doc || typeof doc !== 'object') {
    errors.push({ id: 'document-map-shape', message: 'documentMap 输出必须是对象。' });
    return errors;
  }
  if (doc.__version !== 'v1') {
    errors.push({ id: 'document-map-version', message: 'documentMap 输出版本必须为 v1。' });
  }
  if (!doc.metadata || typeof doc.metadata !== 'object') {
    errors.push({ id: 'document-map-metadata', message: 'documentMap.metadata 必须存在且为对象。' });
  }
  if (!Array.isArray(doc.features)) {
    errors.push({ id: 'document-map-features', message: 'documentMap.features 必须为数组。' });
  }
  if (!Array.isArray(doc.acceptances)) {
    errors.push({ id: 'document-map-acceptances', message: 'documentMap.acceptances 必须为数组。' });
  }
  if (!Array.isArray(doc.sections)) {
    errors.push({ id: 'document-map-sections', message: 'documentMap.sections 必须为数组。' });
  }
  return errors;
}

function normalizeStatus(value) {
  return String(value || '').trim().toLowerCase();
}

async function attachOldDocumentContext(context, file, gateConfig) {
  if (!context || !context.gitRepo) return;
  const changed = (context.changedFiles || []).find((item) => item.path === file);
  if (!changed || changed.status === '??' || String(changed.status).startsWith('A')) return;

  const headPath = changed.oldPath
    ? String(changed.oldPath)
    : resolveHeadObjectPath(context.root, file);
  const oldContent = gitOrEmpty(context.root, ['show', `HEAD:${headPath}`]);
  if (!oldContent) return;
  const oldParsed = await parseDocumentWithSession(context, `head:${file}`, oldContent, gateConfig);
  if (!hasStructuredTrialProtocol(oldParsed)) return;
  attachDocumentToMap(context, 'oldDocumentMap', file, oldParsed);
}

function validateParsedDocument(context, file, parsed, gateConfig, options = {}) {
  const diagnostics = [];
  const template = validateTemplate(context.config, parsed, diagnostics);
  validateFrontMatter(parsed, gateConfig, template, diagnostics);
  validateTitle(parsed, diagnostics);
  validateSections(parsed, diagnostics);
  validatePlanAcceptanceOrder(parsed, diagnostics);
  validateDocumentTemplateQuality(parsed, template, diagnostics);
  const stateIndex = validateRootStateDocIndex(context, file, parsed, diagnostics);
  // 附录形（requiredWhenNote）强制 bracket 格式；Legacy 模板 bracket 可选
  if (template?.headingBracketNotePolicy === 'requiredWhenNote') {
    validateHeadingBracketFormat(parsed, diagnostics);
  }
  validateAppendixHeadingStructure(parsed, template, diagnostics, {
    emptyStateRecentSectionId: stateIndex?.emptyRecentSectionId || '',
  });
  const lengthGovConfig = getMarkdownLengthGovernanceConfig(context.config);
  validateFreeformSubsectionBudget(parsed, template, lengthGovConfig, diagnostics);
  validateDocumentTotalLength(parsed, lengthGovConfig, diagnostics);   // R3 文档级总长
  validateLineLength(parsed, lengthGovConfig, diagnostics);            // R4 行级（strict 专属）
  validateRawByteCapacity(parsed, lengthGovConfig, diagnostics);
  validateContractStrictSections(parsed, template, diagnostics);
  if (options.skipAcceptanceCommands !== true) {
    validateAcceptanceCommands(context, file, parsed, gateConfig, diagnostics, options);
  }

  return diagnostics.map((diagnostic) => ({
    ...diagnostic,
    id: `document-gate.${diagnostic.id}`,
    file,
  }));
}

function validatePlanAcceptanceOrder(parsed, diagnostics) {
  if (String(parsed?.frontMatter?.data?.template || '').trim() !== 'PlanV1') return;
  const violation = findPlanAcceptanceOrderViolation(parsed.acceptanceItems);
  if (!violation) return;
  const datetime = String(violation.item?.evidence?.datetime || '').trim();
  diagnostics.push({
    id: 'document-rules.acceptance-records-not-descending',
    message: `acceptanceRecords 必须按 datetime 倒序排列；${violation.item?.id || 'test/?'} (datetime=${datetime}) 晚于上一行 ${violation.previousItem?.id || 'test/?'}`,
    suggestion: '请将最新 test/<id> 行排在上方，旧记录在下；同 datetime 行可保留出现顺序。',
  });
}

function validateRootStateDocIndex(context, file, parsed, diagnostics) {
  const metadata = parsed?.frontMatter?.data || {};
  const relativeFile = path.relative(context.root, path.resolve(context.root, file))
    .split(path.sep)
    .join('/');
  const entries = Object.entries(STATE_DOC_SHARDS);
  const canonical = entries.find(([, shard]) => shard.indexPath === relativeFile);
  const basename = path.posix.basename(String(file).replace(/\\/g, '/'));
  const rootAlias = String(metadata.module || '').trim() === 'root'
    ? entries.find(([, shard]) => path.posix.basename(shard.indexPath) === basename)
    : null;
  const role = canonical || rootAlias;
  if (!role) return null;
  const [templateId, shard] = role;

  const problems = validateStateDocIndex({
    repoRoot: context.root,
    indexFile: path.resolve(context.root, file),
    templateId,
    document: parsed,
    gateConfig: context.config,
  });
  for (const problem of problems) {
    diagnostics.push({
      id: problem.code,
      message: `根状态文档索引校验失败：${problem.message}`,
    });
  }
  const recent = (parsed.sections || []).find((section) => (
    parseHeadingBracketSuffix(String(section.title || '').trim()).canonical === shard.recentEntriesSection
  ));
  const policy = (parsed.sections || []).find((section) => (
    parseHeadingBracketSuffix(String(section.title || '').trim()).canonical === 'shardingPolicy'
  ));
  const currentShardRows = String(policy?.bodyText || '').split(/\r?\n/)
    .filter((line) => /\bcurrentShard\s*:/i.test(line));
  const emptySentinel = currentShardRows.length === 1
    && /^\s*-\s*currentShard\s*:\s*empty\s*;\s*rawSHA256\s*=\s*empty\s*$/i.test(currentShardRows[0]);
  const emptyRecentMarker = String(recent?.bodyText || '').trim() === '- 暂无近期条目。';
  if (problems.length === 0 && emptySentinel && emptyRecentMarker) {
    return { emptyRecentSectionId: shard.recentEntriesSection };
  }
  return { emptyRecentSectionId: '' };
}

function validateFrontMatter(parsed, gateConfig, template, diagnostics) {
  if (!parsed.frontMatter.hasTopMatter) {
    diagnostics.push({
      id: 'missing-front-matter',
      message: '缺少顶部 YAML front matter。',
      suggestion: '在文件第一行添加固定 YAML front matter。',
    });
    return;
  }

  if (parsed.frontMatter.error) {
    diagnostics.push({
      id: 'invalid-front-matter',
      message: `front matter 解析失败：${parsed.frontMatter.error}`,
    });
    return;
  }

  const data = parsed.frontMatter.data;
  const requiredMetadataFields = [...new Set([
    ...(Array.isArray(gateConfig.requiredMetadataFields) ? gateConfig.requiredMetadataFields : []),
    ...(Array.isArray(template?.templateContract?.metadata?.required)
      ? template.templateContract.metadata.required
      : []),
  ].filter((field) => typeof field === 'string' && field.trim()))];
  const missingFields = requiredMetadataFields.filter((field) => (
    !Object.hasOwn(data, field)
  ));
  if (missingFields.length > 0) {
    diagnostics.push({
      id: 'missing-required-field',
      message: `front matter 缺少字段：${missingFields.join(', ')}`,
    });
  }

  const emptyFields = requiredMetadataFields
    .filter((field) => Object.hasOwn(data, field)
      && (data[field] === null || (typeof data[field] === 'string' && !hasVisibleContent(data[field]))));
  if (emptyFields.length > 0) {
    diagnostics.push({
      id: 'empty-metadata-field',
      message: `front matter 字段不能为空：${emptyFields.join(', ')}`,
    });
  }

  const nonStringFields = requiredMetadataFields
    .filter((field) => Object.hasOwn(data, field) && typeof data[field] !== 'string');
  if (nonStringFields.length > 0) {
    diagnostics.push({
      id: 'metadata-field-type',
      message: `front matter 字段必须是字符串：${nonStringFields.join(', ')}`,
      suggestion: '尤其是 datetime 必须写成带引号字符串，例如 datetime: "2026-04-28T13:55:00+08:00"。',
    });
  }

  const protocol = String(data.protocol || '').trim();
  if (!/^aiep@\d+\.\d+$/.test(protocol)) {
    diagnostics.push({
      id: 'invalid-protocol-value',
      message: 'protocol 必须匹配 aiep@<MAJOR>.<MINOR>，例如 aiep@1.0。',
    });
  }

  if (typeof data.datetime === 'string' && !isTimestampComparableDatetime(data.datetime)) {
    diagnostics.push({
      id: 'datetime-format',
      message: 'datetime 必须是可转换时间戳、带时区且至少精确到秒的字符串。',
    });
  }

  if (Object.hasOwn(data, 'datetime') && !parsed.frontMatter.quotedFields.has('datetime')) {
    diagnostics.push({
      id: 'datetime-quoted',
      message: 'datetime 必须写成带引号字符串。',
      suggestion: '使用 datetime: "2026-04-28T13:55:00+08:00"，避免 YAML 日期类型造成 JSON 输出漂移。',
    });
  }
}

function validateTitle(parsed, diagnostics) {
  if (parsed.titleCount !== 1) {
    diagnostics.push({
      id: 'title-count',
      message: `必须且只能有一个一级标题，当前数量：${parsed.titleCount}`,
    });
  }

  const invalidTitle = parsed.invalidHeadings.find((heading) => heading.depth === 1);
  if (invalidTitle) {
    diagnostics.push({
      id: 'title-plain-text',
      message: `一级标题必须是 plain text：${invalidTitle.text}`,
    });
  }
}

function validateSections(parsed, diagnostics) {
  const seen = new Set();
  const duplicates = new Set();
  const seenIds = new Set();
  const duplicateIds = new Set();
  for (const section of parsed.sections) {
    if (seen.has(section.title)) duplicates.add(section.title);
    seen.add(section.title);
    if (section.id) {
      if (seenIds.has(section.id)) duplicateIds.add(section.id);
      seenIds.add(section.id);
    }
  }

  if (duplicates.size > 0) {
    diagnostics.push({
      id: 'duplicate-section',
      message: `存在重复二级 section：${[...duplicates].join(', ')}`,
    });
  }

  if (duplicateIds.size > 0) {
    diagnostics.push({
      id: 'duplicate-section-id',
      message: `存在重复 section id：${[...duplicateIds].join(', ')}`,
    });
  }

  const invalidSections = parsed.invalidHeadings
    .filter((heading) => heading.depth === 2)
    .map((heading) => heading.text);
  if (invalidSections.length > 0) {
    diagnostics.push({
      id: 'section-plain-text',
      message: `二级 section 标题必须是 plain text：${invalidSections.join(', ')}`,
    });
  }

  const orphanH3 = parsed.invalidHeadings
    .filter((heading) => heading.depth === 3)
    .map((heading) => heading.text);
  if (orphanH3.length > 0) {
    diagnostics.push({
      id: 'subsection-orphan',
      message: `三级标题不得出现在首个二级 section 之前（须紧邻所属 ## 节）：${orphanH3.join(', ')}`,
    });
  }

  const tooDeep = parsed.invalidHeadings
    .filter((heading) => heading.depth > 6)
    .map((heading) => heading.text);
  if (tooDeep.length > 0) {
    diagnostics.push({
      id: 'heading-too-deep',
      message: `标题最深 H6，以下标题超出限制：${tooDeep.join(', ')}`,
    });
  }
}

/**
 * 所有层级标题须为 {id} [{title}] bracket 格式，id 全文唯一。
 */
function validateHeadingBracketFormat(parsed, diagnostics) {
  const nonBracket = parsed.nonBracketHeadings || [];
  for (const h of nonBracket) {
    diagnostics.push({
      id: 'heading-bracket-format',
      message: `${'#'.repeat(h.depth)} 标题须为 {id} [{title}] 格式（当前：「${h.text}」）。`,
    });
  }

  const bracket = parsed.bracketHeadings || [];
  const seenIds = new Map();
  for (const h of bracket) {
    const id = h.canonical;
    if (seenIds.has(id)) {
      diagnostics.push({
        id: 'heading-duplicate-id',
        message: `标题 id「${id}」重复（「${seenIds.get(id)}」与「${h.text}」）。`,
      });
    } else {
      seenIds.set(id, h.text);
    }
  }
}

/**
 * 附录形（sections.documentTitle + requiredWhenNote）：H1 左段须等于契约 documentTitle.id；
 * 契约声明的 subsections 须在对应二级节下以 ### id [title] 逐字对拍；
 * 各槽位的 guidance 引用块须与契约逐字相等（试验田与 ArchitectureV1 一致）。
 */
function validateAppendixHeadingStructure(parsed, template, diagnostics, options = {}) {
  if (!template?.templateContract?.sections?.documentTitle) return;
  if (template.headingBracketNotePolicy !== 'requiredWhenNote') return;

  const contract = template.templateContract;
  const dt = contract.sections.documentTitle;
  const expectedId = String(dt.id || '').trim();

  // —— H1 左段校验 ——
  if (parsed.titleCount === 1 && typeof parsed.title === 'string' && parsed.title.trim()) {
    const h1 = parseHeadingBracketSuffix(parsed.title.trim());
    if (h1.canonical !== expectedId) {
      diagnostics.push({
        id: 'appendix-document-title-id-mismatch',
        message:
          `文首一级标题「#」左段须与契约 sections.documentTitle.id 逐字相等（期望「${expectedId}」，实际「${h1.canonical}」）。`,
        suggestion: '附录形须使用 # title […]；documentTitle.id 固定为 title。',
      });
    }
  }

  // —— H1 guidance 引用块校验（guidanceRequired: false 时允许省略或与契约逐字不一致）——
  const h1GuidanceRequired = dt.guidanceRequired !== false;
  if (
    h1GuidanceRequired
    && typeof dt.guidance === 'string'
    && dt.guidance.trim()
  ) {
    validateSlotGuidance('documentTitle', dt.guidance.trim(), parsed.documentTitleGuidanceText, diagnostics);
    if (parsed.documentTitleGuidanceHasLeadingBlank) {
      diagnostics.push({
        id: 'appendix-guidance-leading-blank',
        message: '文首标题与 guidance 引用块之间不得有空行。',
      });
    }
  }

  // —— 必选节 + 子节对拍 ——
  const required = Array.isArray(contract.sections.required) ? contract.sections.required : [];
  const sectionByCanonical = new Map();
  for (const sec of parsed.sections || []) {
    const display = String(sec.title || '').trim();
    const { canonical } = parseHeadingBracketSuffix(display);
    sectionByCanonical.set(canonical, sec);
  }

  for (const slot of required) {
    const sid = String(slot.id || '').trim();
    const docSec = sectionByCanonical.get(sid);
    if (!docSec) continue;

    // 二级节 guidance
    if (
      slotAppendixGuidanceRequired(slot)
      && typeof slot.guidance === 'string'
      && slot.guidance.trim()
    ) {
      validateSlotGuidance(sid, slot.guidance.trim(), docSec.guidanceText, diagnostics);
      if (docSec.guidanceHasLeadingBlank) {
        diagnostics.push({
          id: 'appendix-guidance-leading-blank',
          message: `槽位「${sid}」标题与 guidance 引用块之间不得有空行。`,
        });
      }
    }

    // 三级子节
    const subs = slot.subsections;
    if (Array.isArray(subs) && subs.length > 0) {
      const parsedSubs = Array.isArray(docSec.subsections) ? docSec.subsections : [];
      const subByCanon = new Map();
      for (const ps of parsedSubs) {
        const d = String(ps.title || '').trim();
        const ph = parseHeadingBracketSuffix(d);
        subByCanon.set(ph.canonical, { display: d, bracket: ph.bracket, guidanceText: ps.guidanceText, bodyText: ps.bodyText, guidanceHasLeadingBlank: ps.guidanceHasLeadingBlank });
      }
      for (const sub of subs) {
        const subId = String(sub.id || '').trim();
        const wantBracket = String(sub.title || '').trim();
        const hit = subByCanon.get(subId);
        if (!hit) {
          diagnostics.push({
            id: 'appendix-subsection-missing',
            message: `须在「${sid}」下包含三级标题 ### ${subId} [${wantBracket}]（与契约 subsections 逐字相等）。`,
          });
          continue;
        }
        if (hit.bracket !== wantBracket) {
          diagnostics.push({
            id: 'appendix-subsection-bracket-mismatch',
            message: `三级标题「${hit.display}」括号内容须与契约「${wantBracket}」逐字相等。`,
          });
        }
        // 子节 guidance
        if (
          slotAppendixGuidanceRequired(sub)
          && typeof sub.guidance === 'string'
          && sub.guidance.trim()
        ) {
          validateSlotGuidance(`${sid}/${subId}`, sub.guidance.trim(), hit.guidanceText, diagnostics);
          if (hit.guidanceHasLeadingBlank) {
            diagnostics.push({
              id: 'appendix-guidance-leading-blank',
              message: `槽位「${sid}/${subId}」标题与 guidance 引用块之间不得有空行。`,
            });
          }
        }
        // 子节 bodyFormat
        if (typeof sub.bodyFormat === 'string') {
          validateSlotBodyFormat(`${sid}/${subId}`, sub.bodyFormat, sub.maxLength, sub.regexp, hit.bodyText, diagnostics, false, { headingDepth: 3 });
        }
      }
    }
    // 二级节 bodyFormat / maxLength（R1 计长口径见 validateSlotBodyAndLength）
    const checkedSlot = sid === options.emptyStateRecentSectionId
      ? { ...slot, regexp: '' }
      : slot;
    validateSlotBodyAndLength(checkedSlot, docSec, diagnostics);
  }

  // —— allowedExtra 节（仅校验文档中实际存在的，含子节）——
  const allowedExtra = Array.isArray(contract.sections.allowedExtra) ? contract.sections.allowedExtra : [];
  for (const slot of allowedExtra) {
    const sid = String(slot.id || '').trim();
    const docSec = sectionByCanonical.get(sid);
    if (!docSec) continue;
    // guidance
    if (
      slotAppendixGuidanceRequired(slot)
      && typeof slot.guidance === 'string'
      && slot.guidance.trim()
    ) {
      validateSlotGuidance(sid, slot.guidance.trim(), docSec.guidanceText, diagnostics);
      if (docSec.guidanceHasLeadingBlank) {
        diagnostics.push({
          id: 'appendix-guidance-leading-blank',
          message: `槽位「${sid}」标题与 guidance 引用块之间不得有空行。`,
        });
      }
    }
    // bodyFormat / maxLength（R1 计长口径见 validateSlotBodyAndLength）
    validateSlotBodyAndLength(slot, docSec, diagnostics);
    // 子节
    const extraSubs = slot.subsections;
    if (Array.isArray(extraSubs) && extraSubs.length > 0) {
      const parsedSubs = Array.isArray(docSec.subsections) ? docSec.subsections : [];
      const subByCanon = new Map();
      for (const ps of parsedSubs) {
        const d = String(ps.title || '').trim();
        const ph = parseHeadingBracketSuffix(d);
        subByCanon.set(ph.canonical, { display: d, bracket: ph.bracket, guidanceText: ps.guidanceText, bodyText: ps.bodyText, guidanceHasLeadingBlank: ps.guidanceHasLeadingBlank });
      }
      for (const sub of extraSubs) {
        const subId = String(sub.id || '').trim();
        const wantBracket = String(sub.title || '').trim();
        const hit = subByCanon.get(subId);
        if (!hit) {
          diagnostics.push({
            id: 'appendix-subsection-missing',
            message: `须在「${sid}」下包含三级标题 ### ${subId} [${wantBracket}]（与契约 subsections 逐字相等）。`,
          });
          continue;
        }
        if (hit.bracket !== wantBracket) {
          diagnostics.push({
            id: 'appendix-subsection-bracket-mismatch',
            message: `三级标题「${hit.display}」括号内容须与契约「${wantBracket}」逐字相等。`,
          });
        }
        if (
          slotAppendixGuidanceRequired(sub)
          && typeof sub.guidance === 'string'
          && sub.guidance.trim()
        ) {
          validateSlotGuidance(`${sid}/${subId}`, sub.guidance.trim(), hit.guidanceText, diagnostics);
          if (hit.guidanceHasLeadingBlank) {
            diagnostics.push({ id: 'appendix-guidance-leading-blank', message: `槽位「${sid}/${subId}」标题与 guidance 引用块之间不得有空行。` });
          }
        }
        if (typeof sub.bodyFormat === 'string') {
          validateSlotBodyFormat(`${sid}/${subId}`, sub.bodyFormat, sub.maxLength, sub.regexp, hit.bodyText, diagnostics, false, { headingDepth: 3 });
        }
      }
    }
  }

  // —— documentTitle bodyFormat ——
  if (typeof dt.bodyFormat === 'string') {
    // 标题 regexp 只校验 H1 方括号 payload；这里仅校验标题下说明正文的格式和长度。
    validateSlotBodyFormat('documentTitle', dt.bodyFormat, dt.maxLength, '', parsed.documentTitleBodyText, diagnostics);
  }
}

function hasSlotSubsections(slot) {
  return Array.isArray(slot.subsections) && slot.subsections.length > 0;
}

function hasFreeformSubsections(slot) {
  return Array.isArray(slot.subsections) && slot.subsections.length === 0;
}

/**
 * 二级节 bodyFormat / maxLength 校验（required 与 allowedExtra 共用）。R1 计长口径：
 *  - 固定子节父节（subsections 非空）：仅校验引言段长度（leadBodyText），子节正文在各子节单独校验。
 *  - freeform 节（subsections: []）：bodyFormat / regexp 仍对「整段 bodyText」（口径不变），
 *    但 maxLength 改算「引言段」（leadBodyText；无 ### 子节时 leadBodyText undefined，回退整段 bodyText）。
 *  - 普通无子节节（未声明 subsections 键）：维持整段 bodyText 计长与格式校验（行为不变）。
 */
function validateSlotBodyAndLength(slot, docSec, diagnostics) {
  const sid = String(slot.id || '').trim();
  if (typeof slot.bodyFormat !== 'string') {
    if (hasSlotSubsections(slot)) validateLeadBodyMaxLength(sid, slot.maxLength, docSec.leadBodyText, diagnostics);
    return;
  }
  if (hasSlotSubsections(slot)) {
    validateLeadBodyMaxLength(sid, slot.maxLength, docSec.leadBodyText, diagnostics);
  } else if (hasFreeformSubsections(slot)) {
    // R1：freeform 节长度算引言段；格式 / regexp 仍走整段（maxLength 传 undefined 让长度校验跳过）。
    validateSlotBodyFormat(sid, slot.bodyFormat, undefined, slot.regexp, docSec.bodyText, diagnostics, true);
    const lead = docSec.leadBodyText !== undefined ? docSec.leadBodyText : docSec.bodyText;
    validateLeadBodyMaxLength(sid, slot.maxLength, lead, diagnostics);
  } else {
    validateSlotBodyFormat(sid, slot.bodyFormat, slot.maxLength, slot.regexp, docSec.bodyText, diagnostics, false);
  }
}

function slotAppendixGuidanceRequired(slot) {
  return Boolean(slot) && slot.guidanceRequired !== false;
}

function validateSlotGuidance(slotLabel, expected, actual, diagnostics) {
  if (actual === undefined || actual === null) {
    diagnostics.push({
      id: 'appendix-guidance-missing',
      message: `槽位「${slotLabel}」缺少 guidance 引用块（须以 > 开头紧随标题行，与契约逐字相等）。`,
      suggestion: formatGuidanceExpectation(expected),
    });
    return;
  }
  if (actual !== expected) {
    diagnostics.push({
      id: 'appendix-guidance-mismatch',
      message: `槽位「${slotLabel}」guidance 引用块与契约不匹配。`,
      suggestion: formatGuidanceExpectation(expected),
    });
  }
}

/** guidanceRef 期望文本可见化：契约 guidance 原文（经 guidanceRef 展开）对作者不可见，于诊断中暴露。 */
function formatGuidanceExpectation(expected) {
  return `期望：${expected.slice(0, 80)}${expected.length > 80 ? '…' : ''}`;
}

/** bodyFormat → fenceLang 映射（B 类），与 TemplateContractConstants.json 统一 */
const BODY_FENCE_LANG = BODY_FORMAT_CONSTANTS;
const B_CLASS_FORMATS = new Set(Object.keys(BODY_FENCE_LANG).filter(k => k !== '' && k !== 'markdown' && k !== 'plaintext'));
const DOCUMENT_TOTAL_LENGTH_SUGGESTION = '轻微超限可删 versionHistory 等低价值历史；仍过长则拆分文件或外链证据。';
const LINE_MAX_LENGTH_SUGGESTION = '请手动换行；长表、长代码或长链接请移至独立文件后用链接引用。';

function headingMarker(depth) {
  const normalized = Number.isInteger(depth) ? Math.max(2, Math.min(6, depth)) : 2;
  return '#'.repeat(normalized);
}

function formatH2SlotLengthSuggestion(len, maxLength) {
  const overBy = Math.max(0, len - maxLength);
  if (overBy < 30) {
    return `二级标题槽位固定，不要新增或提升为二级标题；本次仅超 ${overBy} 码点，可删 versionHistory 等旧记录或压到 ${maxLength} 码点以内。`;
  }
  return '二级标题槽位固定，不要新增或提升为二级标题；先把内容放入合法 H2 槽位（如 ArchitectureV1 的 componentMap），再在该槽位内用 ###-###### 拆内容，引言只留短摘要。versionHistory 可删旧记录。';
}

function formatSubsectionLengthSuggestion(depth) {
  const marker = headingMarker(depth);
  return `H3-H6 标题块可自由增加；请拆分为多个同级 ${marker} 标题块，不要新增二级标题槽位或改名模板字段。`;
}

/**
 * 父节引言段（## 标题到首个 ### 之前）长度校验：引言可空（空则跳过），仅在写了且超 maxLength 时报错。
 * 单一职责，只计码点上限；不引入非空 / bodyFormat / regexp 校验。
 */
function validateLeadBodyMaxLength(slotLabel, maxLength, leadBodyText, diagnostics) {
  if (!Number.isInteger(maxLength) || maxLength < 1) return;
  const len = [...String(leadBodyText || '')].length;
  if (len === 0) return;
  if (len > maxLength) {
    diagnostics.push({
      id: MARKDOWN_LENGTH_GOVERNANCE_DIAGNOSTIC_IDS.appendixBodyMaxLength,
      message: `槽位「${slotLabel}」引言段过长（${len} 码点，上限 ${maxLength}）。`,
      suggestion: formatH2SlotLengthSuggestion(len, maxLength),
    });
  }
}

/**
 * R2：模板未定义的「自由子节」按 freeformDefaultMax（默认 2000 码点）校验各自引言段。
 * parser 已为每个 H2 section 递归收集 freeformSubsections 清单（H3–H6，每项含 path/depth/leadBodyText）。
 * 契约「固定子节父节」中已声明的顶层 H3 子节由其自身 maxLength 校验，R2 跳过；其余（未声明的 H3，
 * 以及一切 H4–H6 深层子节）均视为自由子节，按 freeformDefaultMax 计长其引言段。
 * 诊断 level 跟随 govConfig.level：基线 warning（不阻断 self-host 存量），strict 档由 StrictPreset 置 failure。
 */
function validateFreeformSubsectionBudget(parsed, template, govConfig, diagnostics) {
  if (!govConfig || govConfig.enabled === false) return;
  const max = govConfig.freeformDefaultMax;
  if (!Number.isInteger(max) || max < 1) return;
  const contract = template && template.templateContract;
  if (!contract || !contract.sections) return;

  // 契约各槽已声明的顶层 H3 子节 id 集合：slotCanonicalId -> Set(subCanonicalId)
  const declaredBySlot = new Map();
  const slots = [
    ...(Array.isArray(contract.sections.required) ? contract.sections.required : []),
    ...(Array.isArray(contract.sections.allowedExtra) ? contract.sections.allowedExtra : []),
  ];
  for (const slot of slots) {
    const sid = String(slot.id || '').trim();
    if (!sid) continue;
    const declared = new Set();
    if (Array.isArray(slot.subsections)) {
      for (const sub of slot.subsections) {
        const subId = String(sub.id || '').trim();
        if (subId) declared.add(subId);
      }
    }
    declaredBySlot.set(sid, declared);
  }

  const sections = Array.isArray(parsed.sections) ? parsed.sections : [];
  for (const sec of sections) {
    const subs = Array.isArray(sec.freeformSubsections) ? sec.freeformSubsections : [];
    if (subs.length === 0) continue;
    const sid = parseHeadingBracketSuffix(String(sec.title || '').trim()).canonical;
    const declared = declaredBySlot.get(sid) || new Set();
    for (const item of subs) {
      // 契约已声明的顶层 H3 子节由其自身 maxLength 校验，R2 跳过；H4+ 与未声明 H3 均为自由子节。
      const isDeclaredTopH3 = item.depth === 3 && !String(item.path).includes('/') && declared.has(item.path);
      if (isDeclaredTopH3) continue;
      const len = [...String(item.leadBodyText || '')].length;
      if (len > max) {
        const diag = {
          id: MARKDOWN_LENGTH_GOVERNANCE_DIAGNOSTIC_IDS.freeformSubsectionMaxLength,
          message: `槽位「${sid}」自由子节「${item.path}」引言段过长（${len} 码点，上限 ${max}）。`,
          suggestion: formatSubsectionLengthSuggestion(item.depth),
        };
        if (govConfig.level === 'warning') diag.level = 'warning';
        diagnostics.push(diag);
      }
    }
  }
}

/**
 * R3：受管文档正文总长治理。正文取 parsed.frontMatter.body（已剔除 front matter），按 Unicode 码点计长。
 * 两档阈值 + Profile 分档：
 *  - 超 docTotalError（默认 40K）：报「报错」档；level 跟随 govConfig——基线 balanced（level=warning）
 *    降为 warning 不阻断 self-host 存量，strict 档（level=failure）才作 error 阻断。
 *  - 仅超 docTotalWarn（默认关闭，宿主显式配置正整数时生效）：恒 warning 档（仅提示，不随 Profile 升级）。
 * front matter 不计入（只算正文 body）；阈值为非正整数时跳过对应档。
 */
function validateDocumentTotalLength(parsed, govConfig, diagnostics) {
  if (!govConfig || govConfig.enabled === false) return;
  const body = parsed && parsed.frontMatter ? parsed.frontMatter.body : '';
  const len = [...String(body || '')].length;
  const errorAt = govConfig.docTotalError;
  const warnAt = govConfig.docTotalWarn;
  if (Number.isInteger(errorAt) && errorAt >= 1 && len > errorAt) {
    const diag = {
      id: MARKDOWN_LENGTH_GOVERNANCE_DIAGNOSTIC_IDS.documentTotalLength,
      message: `文档正文过长（${len} 码点，报错阈值 ${errorAt}）。请拆分文档或将大段内容外链到独立文件。`,
      suggestion: DOCUMENT_TOTAL_LENGTH_SUGGESTION,
    };
    if (govConfig.level === 'warning') diag.level = 'warning';
    diagnostics.push(diag);
  } else if (Number.isInteger(warnAt) && warnAt >= 1 && len > warnAt) {
    diagnostics.push({
      id: MARKDOWN_LENGTH_GOVERNANCE_DIAGNOSTIC_IDS.documentTotalLength,
      message: `文档正文偏长（${len} 码点，告警阈值 ${warnAt}）。建议拆分或外链以控制单文档体量。`,
      level: 'warning',
      suggestion: DOCUMENT_TOTAL_LENGTH_SUGGESTION,
    });
  }
}

/**
 * R4：单行长度治理（strict 专属）。仅在长度治理被置 failure 档（strict）时生效，balanced（warning）完全不查。
 * 正文取 parsed.frontMatter.body 后逐行（按 \n 切分）计码点，含代码围栏内行（不跳过 fenced block，属设计）。
 * 超 lineMax（默认 500）即报错（不设 level，默认 error 阻断）。行号为正文内行号（front matter 已剔除）。
 */
function validateLineLength(parsed, govConfig, diagnostics) {
  if (!govConfig || govConfig.enabled === false) return;
  if (govConfig.level !== 'failure') return;
  const max = govConfig.lineMax;
  if (!Number.isInteger(max) || max < 1) return;
  const body = parsed && parsed.frontMatter ? parsed.frontMatter.body : '';
  const lines = String(body || '').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const len = [...lines[i]].length;
    if (len > max) {
      diagnostics.push({
        id: MARKDOWN_LENGTH_GOVERNANCE_DIAGNOSTIC_IDS.lineMaxLength,
        message: `正文第 ${i + 1} 行过长（${len} 码点，上限 ${max}）。请换行或外链，避免超长单行。`,
        suggestion: LINE_MAX_LENGTH_SUGGESTION,
      });
    }
  }
}

/** P0：最终整文件原始 UTF-8 字节合同，不能用 front matter.body 或码点长度替代。 */
function validateRawByteCapacity(parsed, govConfig, diagnostics) {
  if (!govConfig || govConfig.enabled === false) return;
  const raw = String(parsed?.raw || '');
  const actual = Buffer.byteLength(raw, 'utf8');
  const warnAt = govConfig.rawByteWarn;
  const errorAt = govConfig.rawByteError;
  if (!Number.isInteger(errorAt) || errorAt < 1) return;
  const hasWarn = Number.isInteger(warnAt) && warnAt >= 1;
  if (hasWarn && errorAt < warnAt) {
    diagnostics.push({
      id: 'markdown-raw-byte-capacity-config',
      message: `整文件原始 UTF-8 字节合同配置无效：failure 上限 ${errorAt} 小于正常上限 ${warnAt}。`,
      suggestion: '请修正 markdownLengthGovernance.rawByteWarn/rawByteError 后再写入；无效配置必须阻断，不能按宽松阈值放行。',
      level: 'failure',
    });
    return;
  }
  if (actual > errorAt) {
    diagnostics.push({
      id: RAW_BYTE_CAPACITY_DIAGNOSTIC_ID,
      message: hasWarn
        ? `文档整文件原始 UTF-8 字节数为 ${actual}，已超过 failure 上限 ${errorAt}（正常上限 ${warnAt}）。`
        : `文档整文件原始 UTF-8 字节数为 ${actual}，已超过 failure 上限 ${errorAt}。`,
      suggestion: '请先拆分文档或归档低价值历史后再写入；该失败不得通过删改 proof 或换行归一化规避。',
      level: 'failure',
    });
    return;
  }
  if (hasWarn && actual > warnAt) {
    diagnostics.push({
      id: RAW_BYTE_CAPACITY_DIAGNOSTIC_ID,
      message: `文档整文件原始 UTF-8 字节数为 ${actual}，处于告警区间（正常上限 ${warnAt}，failure 上限 ${errorAt}）。`,
      suggestion: '建议拆分文档或归档低价值历史，写入前应保留原始 UTF-8 字节计量。',
      level: 'warning',
    });
  }
}

/**
 * 校验单个槽位的 bodyFormat / maxLength / regexp。
 * 判定顺序（与 TemplateContract 一致）：bodyFormat → maxLength → regexp。
 */
function validateSlotBodyFormat(slotLabel, bodyFormat, maxLength, regexp, bodyText, diagnostics, allowFreeformH3, options = {}) {
  const body = String(bodyText || '');

  // 正文非空
  const hasVisibleBody = bodyFormat === 'markdown'
    ? hasVisibleMarkdownContent(body)
    : hasVisibleContent(body);
  if (!hasVisibleBody) {
    diagnostics.push({
      id: 'appendix-body-empty',
      message: bodyFormat === 'markdown'
        ? `槽位「${slotLabel}」正文为空（移除空白、控制与格式字符及围栏外 HTML 注释后须仍有内容）。`
        : `槽位「${slotLabel}」正文为空（移除空白、控制与格式字符后须仍有内容）。`,
    });
    return;
  }

  // bodyFormat 判定
  if (bodyFormat === 'markdown' || bodyFormat === 'plaintext') {
    validateBodyClassA(slotLabel, bodyFormat, body, diagnostics, allowFreeformH3);
  } else if (B_CLASS_FORMATS.has(bodyFormat)) {
    validateBodyClassB(slotLabel, bodyFormat, body, diagnostics);
  }

  // maxLength（Unicode 码点计数）
  if (Number.isInteger(maxLength) && maxLength >= 1) {
    const len = [...body].length;
    if (len > maxLength) {
      diagnostics.push({
        id: MARKDOWN_LENGTH_GOVERNANCE_DIAGNOSTIC_IDS.appendixBodyMaxLength,
        message: `槽位「${slotLabel}」正文过长（${len} 码点，上限 ${maxLength}）。`,
        suggestion: options.headingDepth && options.headingDepth >= 3
          ? formatSubsectionLengthSuggestion(options.headingDepth)
          : formatH2SlotLengthSuggestion(len, maxLength),
      });
    }
  }

  // regexp
  if (typeof regexp === 'string' && regexp.trim()) {
    try {
      if (!new RegExp(regexp, 's').test(body)) {
        diagnostics.push({
          id: 'appendix-body-regexp',
          message: `槽位「${slotLabel}」正文未匹配 regexp「${regexp}」。`,
        });
      }
    } catch {
      diagnostics.push({
        id: 'appendix-body-regexp-invalid',
        message: `槽位「${slotLabel}」契约 regexp 无效：「${regexp}」。`,
      });
    }
  }
}

/**
 * A 类 bodyFormat。
 * markdown：允许围栏代码块（\`\`\`），禁止围栏外出现裸 ##/###/标题行、> 引用行。
 * plaintext：禁止围栏、#、>、列表标记、编号列表。
 */
function hasVisibleContent(value) {
  return String(value || '').replace(/[\s\p{Cc}\p{Cf}]/gu, '') !== '';
}

function validateBodyClassA(slotLabel, bodyFormat, trimR, diagnostics, allowFreeformH3) {
  const lines = trimR.split('\n');
  const prefix = 'appendix-body-format';
  let inFence = false;

  for (const line of lines) {
    const stripped = line.replace(/^[ \t]+/, '');

    if (stripped.startsWith('```')) {
      if (bodyFormat === 'markdown') {
        inFence = !inFence;
        continue;
      }
      // plaintext: fences forbidden
      diagnostics.push({
        id: `${prefix}-fence`,
        message: `槽位「${slotLabel}」正文不得出现围栏代码块（bodyFormat: plaintext）。`,
      });
      return;
    }

    if (bodyFormat === 'markdown') {
      if (inFence) continue;
      if (/^#{1,3}\s/.test(stripped)) {
        // ### 自由 H3：始终允许——其方括号格式与 id 唯一性由全局
        // heading-bracket-format / duplicate-heading-id 守，body-format 不再禁 ###。
        if (/^###\s/.test(stripped)) {
          continue;
        }
        // # / ## 会破坏文档标题层级（H1/H2 由文档骨架占用），仍禁。
        diagnostics.push({
          id: `${prefix}-heading`,
          message: `槽位「${slotLabel}」正文不得出现 # 或 ## 标题：H1/H2 由文档骨架占用，槽位正文内仅允许 ### 三级标题作为自由子节。`,
          suggestion: '请将该标题降为 ### 三级标题（自由子节），或移除标题行改为扁平正文。',
        });
        return;
      }
      if (/^>\s/.test(stripped)) {
        // subsections: [] 表示自由子节正文区：允许 ### 与块引用（长叙述/试验田文档常见）
        if (allowFreeformH3) continue;
        diagnostics.push({
          id: `${prefix}-blockquote`,
          message: `槽位「${slotLabel}」正文不得出现块引用行：该槽位未声明自由子节（契约未设 subsections: []），正文须为扁平 body。`,
          suggestion: '块引用（>）仅在声明 subsections: [] 的自由子节正文中允许；否则请移除块引用行。',
        });
        return;
      }
    }

    if (bodyFormat === 'plaintext') {
      if (/^(#|>)/.test(stripped) || /^(- |\* |\+ )/.test(stripped) || /^\d+\.\s/.test(stripped)) {
        diagnostics.push({
          id: `${prefix}-markup`,
          message: `槽位「${slotLabel}」正文不得包含标记语法（bodyFormat: plaintext）。`,
        });
        return;
      }
    }
  }
}

function validateContractStrictSections(parsed, template, diagnostics) {
  if (!template || !template.templateContract?.sections?.strict) return;
  const contract = template.templateContract;
  const required = Array.isArray(contract.sections.required) ? contract.sections.required : [];
  const extra = Array.isArray(contract.sections.allowedExtra) ? contract.sections.allowedExtra : [];
  const policy = template.headingBracketNotePolicy || 'off';
  const allowed = new Set();
  for (const s of [...required, ...extra]) {
    if (!s) continue;
    const key = policy === 'requiredWhenNote'
      ? String(s.id || '').trim()
      : String(s.title || '').trim();
    if (key) allowed.add(key);
  }
  for (const sec of parsed.sections || []) {
    const display = String(sec.title || '').trim();
    const t = policy === 'requiredWhenNote'
      ? parseHeadingBracketSuffix(display).canonical
      : display;
    if (!allowed.has(t)) {
      diagnostics.push({
        id: 'invalid-section-title',
        message: `strict 契约：二级标题不在允许集合内：${display}`,
        suggestion: policy === 'requiredWhenNote'
          ? '必选/附加节的英文主干须与契约 id 一致；可选尾部 [note] 见 headingBracketNotePolicy。'
          : '仅允许契约 required 与 allowedExtra 中声明的 title 字面量。',
      });
    }
  }
  // —— 必选节顺序校验 ——
  const requiredOrder = new Map();
  for (let i = 0; i < required.length; i++) {
    const s = required[i];
    if (!s) continue;
    const key = policy === 'requiredWhenNote'
      ? String(s.id || '').trim()
      : String(s.title || '').trim();
    if (key) requiredOrder.set(key, i);
  }
  let lastRequiredIdx = -1;
  let lastRequiredDisplay = '';
  for (const sec of parsed.sections || []) {
    const display = String(sec.title || '').trim();
    const t = policy === 'requiredWhenNote'
      ? parseHeadingBracketSuffix(display).canonical
      : display;
    const idx = requiredOrder.get(t);
    if (idx !== undefined) {
      if (idx < lastRequiredIdx) {
        diagnostics.push({
          id: 'invalid-section-order',
          message: `strict 契约：必选节「${display}」顺序不符合契约 — 应出现在「${lastRequiredDisplay}」之前。`,
          suggestion: `必选节须按契约 sections.required 声明顺序出现：${[...requiredOrder.keys()].join(' → ')}。`,
        });
      }
      lastRequiredIdx = Math.max(lastRequiredIdx, idx);
      lastRequiredDisplay = display;
    }
  }
}

function validateTemplate(config, parsed, diagnostics) {
  const metadata = parsed.frontMatter.data;
  if (!metadata || typeof metadata.template !== 'string') return null;

  const template = getTemplateConfig(config, metadata.template);
  if (!template) {
    diagnostics.push({
      id: 'unknown-template',
      message: `使用了未知模板：${metadata.template}`,
    });
    return null;
  }

  if (template.type && metadata.type && template.type !== metadata.type) {
    diagnostics.push({
      id: 'template-type-mismatch',
      message: `type ${metadata.type} 与模板 ${metadata.template} 要求的类型 ${template.type} 不一致。`,
    });
  }

  const missingSections = template.requiredSections.filter(
    (required) => !hasRequiredSection(parsed.sections, required, template),
  );
  if (missingSections.length > 0) {
    diagnostics.push({
      id: 'missing-required-section',
      message: `缺少模板必备 section：${missingSections.map(formatSectionRequirement).join(', ')}`,
    });
  }

  return template;
}


function validateAcceptanceCommands(context, file, parsed, gateConfig, diagnostics, options = {}) {
  const commandConfig = gateConfig.acceptanceCommands;
  if (!commandConfig.enabled) return;
  if (!hasSectionId(parsed, 'acceptanceRecords') && (parsed.acceptanceItems || []).length === 0) return;

  const passItems = (parsed.acceptanceItems || []).filter((item) => normalizeStatus(item.status) === 'pass');
  const metadata = parsed.frontMatter?.data || {};
  const knownNonPlanTemplate = isTrustedNonPlanTemplate(context.config, metadata);
  const closeEvidenceItems = passItems.filter((item) => {
    const evidence = item.evidence || {};
    const ordinaryTestExit = knownNonPlanTemplate
      && String(evidence.tests || '').trim() !== ''
      && String(evidence.exitCode || '').trim() === '0';
    return hasCommandEvidenceIntent(evidence, !ordinaryTestExit);
  });
  const obligations = getAcceptanceObligations(context, file, parsed, { gateConfig, verifyPersistedOrigin: true });
  if (!obligations.ok) {
    diagnostics.push({ id: 'acceptance-retirement-invalid', code: obligations.code, message: obligations.message });
    return;
  }
  const retiredRecords = new Set(obligations.retiredRecordIds);
  const requiredCommandIds = knownNonPlanTemplate ? [] : obligations.effectiveRequiredIds;
  const applicableCommandIds = knownNonPlanTemplate ? [] : obligations.effectiveApplicableIds;
  const closeEvidenceIds = new Set();
  const lossSatisfied = new Set();
  const deferredRecords = (Array.isArray(options.deferredAcceptanceRecords)
    ? options.deferredAcceptanceRecords
    : [{ recordId: options.deferredAcceptanceRecordId, commandId: options.deferredAcceptanceCommandId }])
    .map((item) => ({ recordId: String(item?.recordId || '').trim(), commandId: String(item?.commandId || '').trim() }))
    .filter((item) => item.recordId && item.commandId);
  const deferredRecordFound = new Set();
  const markdown = Object.hasOwn(options, 'content')
    ? String(options.content || '')
    : safeReadFile(path.join(context.root, file), context.config.maxReadableBytes);
  let currentPlanHash;
  try {
    let bytes;
    if (Buffer.isBuffer(options.contentBytes)) {
      bytes = options.contentBytes;
    } else if (Object.hasOwn(options, 'content')) {
      bytes = Buffer.from(String(options.content || ''), 'utf8');
    } else {
      const target = path.join(context.root, ...String(file).split('/'));
      if (fs.statSync(target).size > context.config.maxReadableBytes) throw new Error('too-large');
      bytes = fs.readFileSync(target);
      decodePlanContent(bytes);
    }
    currentPlanHash = hashPlanContent(bytes);
  } catch {
    diagnostics.push({
      id: 'acceptance-command-plan-bytes-invalid',
      message: `验收记录 ${file} 的 Plan 原始 UTF-8 字节无法读取或解码，拒绝复用 closeout receipt。`,
    });
    return;
  }
  for (const item of closeEvidenceItems) {
    const evidence = item.evidence || {};
    const deferred = deferredRecords.find((candidate) => candidate.recordId === item.id && candidate.commandId === evidence.commandId);
    if (
      deferred
      && evidence.receiptId
      && evidence.receiptRef
      && evidence.proofHash
      && evidence.proofRef
    ) {
      deferredRecordFound.add(deferred.recordId);
      closeEvidenceIds.add(deferred.commandId);
      continue;
    }
    if (!evidence.receiptId || !evidence.receiptRef || !evidence.proofHash) {
      diagnostics.push({
        id: 'acceptance-command-unverified',
        message: `验收记录 test/${item.id || 'unknown'} 是 legacy-unverified；必须由 doc closeout 写入 CloseoutReceiptV1。`,
      });
      continue;
    }
    const loaded = readCloseoutReceiptForProposal({ repoRoot: context.root, targetPlan: file,
      receiptRef: evidence.receiptRef, closeoutProposal: options.closeoutProposal });
    const validated = loaded.ok
      ? validateCloseoutReceipt({
        repoRoot: context.root,
        engineRoot: context.engineRoot,
        entryFile: context.entryFile,
        gateConfig,
        targetPlan: file,
        currentPlanHash,
        closeoutProposal: options.closeoutProposal,
        evidence,
        receipt: loaded.receipt,
      })
      : loaded;
    if (!validated.ok) {
      const commandId = String(loaded.ok ? loaded.receipt.commandId : evidence.commandId || '');
      const hint = formatCloseoutReceiptHint(validated.code, file, item.id, commandId);
      diagnostics.push({
        id: 'acceptance-command-invalid',
        code: validated.code || '',
        recordId: item.id || '',
        commandId,
        ...(hint.staleReason ? { staleReason: hint.staleReason } : {}),
        nextSteps: hint.nextSteps,
        message: `验收记录 test/${item.id || 'unknown'} 的 closeout receipt 无效：${validated.code}。${hint.message}`,
      });
      continue;
    }
    const proposedOperation = options.deferredCloseoutOperation;
    const pruning = validatePruningReceiptBinding({ repoRoot: context.root, receipt: loaded.receipt,
      operation: loaded.receipt.allowedDelta.docOpProofRef === `.openfsn/aiaudit/doc-ops/${proposedOperation?.opId}.json`
        ? proposedOperation : undefined, closeoutProposal: options.closeoutProposal });
    if (!pruning.ok) {
      diagnostics.push({ id: 'acceptance-command-invalid', code: pruning.code, recordId: item.id, message: pruning.message });
      continue;
    }
    closeEvidenceIds.add(loaded.receipt.commandId);
    for (const obligation of obligations.lossObligations || []) {
      if (validatesFreshLossReceipt({ ...context, closeoutProposal: options.closeoutProposal }, file, obligation, loaded.receipt, obligations.lossRecoveries || [], parsed.acceptanceItems || [], currentPlanHash)) lossSatisfied.add(obligation.key);
    }
  }
  for (const deferred of deferredRecords) {
    if (deferredRecordFound.has(deferred.recordId)) continue;
    diagnostics.push({
      id: 'acceptance-command-unverified',
      message: `本次 closeout 预生成的验收记录 test/${deferred.recordId} 未形成完整 receipt evidence。`,
    });
  }
  for (const item of parsed.acceptanceItems || []) {
    if (retiredRecords.has(item.id)) continue;
    if (normalizeStatus(item.status) === 'pass' || item.evidence?.invalidatedBy !== 'doc-update') continue;
    const required = item.evidence.commandId ? [item.evidence.commandId]
      : requiredCommandIds.length > 0 ? requiredCommandIds : applicableCommandIds;
    if (required.length > 0 && required.every((id) => closeEvidenceIds.has(id))) continue;
    const deferred = (options.deferredPendingAcceptanceRecords || []).some((record) => record.recordId === item.id
      && Object.keys(item.evidence).every((key) => record[key] === item.evidence[key]));
    if (!deferred) {
      const commandId = String(item.evidence.commandId || '');
      const resolution = commandId ? resolveAcceptanceCommand({ repoRoot: context.root, commandId, gateConfig }) : null;
      const staleReason = resolution && !resolution.ok && resolution.code === 'E_ACCEPTANCE_COMMAND_UNKNOWN' ? 'UNKNOWN' : '';
      const nextSteps = formatPendingAcceptanceRecovery(file, item.id, commandId, staleReason, Boolean(item.evidence.receiptRef));
      const unknownMessage = staleReason === 'UNKNOWN'
        ? ` 状态=UNKNOWN（E_ACCEPTANCE_COMMAND_UNKNOWN）；请先恢复旧 commandId=${commandId}，新 ID 不能替代它。`
        : '';
      diagnostics.push({
        id: 'acceptance-command-pending',
        recordId: item.id,
        commandId,
        ...(resolution && !resolution.ok ? { code: resolution.code || '' } : {}),
        ...(staleReason ? { staleReason } : {}),
        nextSteps,
        message: `验收记录 test/${item.id} 已由受管更新撤销，原 commandId=${commandId} 必须完成复验与 closeout${item.evidence.receiptRef ? ' --replace-stale' : ''}；新 ID 不会清除此待验记录。${unknownMessage} 恢复步骤：${nextSteps.join(' ')}`,
      });
    }
  }
  for (const obligation of obligations.lossObligations || []) {
    if (!lossSatisfied.has(obligation.key)) diagnostics.push({ id: 'acceptance-command-pending',
      recordId: obligation.recordId, commandId: obligation.commandId,
      message: `验收记录 test/${obligation.recordId} 的历史原件缺失，必须以同命令的新 proof 完成正式 closeout。` });
  }
  const missingIds = passItems.length > 0
    ? requiredCommandIds.filter((id) => !closeEvidenceIds.has(id))
    : [];
  if (missingIds.length > 0) {
    diagnostics.push({
      id: 'acceptance-command-missing',
      message: `验收记录缺少必需 commandId：${missingIds.join(', ')}`,
    });
  }
  if (
    parsed.frontMatter?.data?.template === 'PlanV1'
    && passItems.length > 0
    && requiredCommandIds.length === 0
    && applicableCommandIds.length > 0
    && closeEvidenceIds.size === 0
  ) {
    diagnostics.push({
      id: 'acceptance-command-missing',
      message: 'acceptanceCommands 已启用，但验收记录没有任何有效 CloseoutReceiptV1。',
    });
  }

  const declaredIds = closeEvidenceIds;
  for (const commandId of declaredIds) {
    const resolution = resolveAcceptanceCommand({
      repoRoot: context.root,
      commandId,
      gateConfig,
    });
    if (!resolution.ok) {
      diagnostics.push({
        id: resolution.code === 'E_ACCEPTANCE_COMMAND_UNKNOWN'
          ? 'acceptance-command-unknown'
          : 'acceptance-command-invalid',
        message: `验收命令 ${commandId} 配置无效：${resolution.code}`,
      });
      continue;
    }
    const profileCommand = gateConfig.commandProfile?.commands?.[commandId];
    if (
      commandConfig.autoRun === true ||
      (profileCommand && Object.prototype.hasOwnProperty.call(profileCommand, 'autoRun') && profileCommand.autoRun === true)
    ) {
      diagnostics.push({
        id: 'acceptance-command-auto-run-disabled',
        message: `验收命令 ${commandId} 的 autoRun 已禁用；请显式调用 Acceptance runner。`,
      });
    }
  }
  for (const commandId of knownNonPlanTemplate ? [] : commandConfig.requiredCommandIds || []) {
    if (declaredIds.has(commandId)) continue;
    const resolution = resolveAcceptanceCommand({ repoRoot: context.root, commandId, gateConfig });
    const migrationDeferred = resolution.code === 'E_ACCEPTANCE_COMMAND_UNKNOWN'
      && (options.deferredAcceptanceCommandStates || []).some((state) => state.commandId === commandId
        && state.resolution === 'unknown' && state.code === resolution.code);
    if (migrationDeferred) continue;
    if (resolution.ok || diagnostics.some((item) => item.commandId === commandId && item.code === resolution.code)) continue;
    diagnostics.push({
      id: resolution.code === 'E_ACCEPTANCE_COMMAND_UNKNOWN' ? 'acceptance-command-unknown' : 'acceptance-command-invalid',
      code: resolution.code || '',
      commandId,
      ...(resolution.code === 'E_ACCEPTANCE_COMMAND_UNKNOWN' ? { staleReason: 'UNKNOWN' } : {}),
      message: resolution.code === 'E_ACCEPTANCE_COMMAND_UNKNOWN'
        ? `必需验收命令 ${commandId} 当前不可解析：E_ACCEPTANCE_COMMAND_UNKNOWN。请在当前 commandProfile.commands 中显式恢复旧 commandId=${commandId} 并核对 acceptanceCommands.requiredCommandIds 绑定；新 ID 不能替代它。恢复后运行 aiaudit acceptance run --command-id ${JSON.stringify(commandId)} --json，再对 ${JSON.stringify(file)} 执行 aiaudit doc closeout --file ${JSON.stringify(file)} --proof <new-proof-ref> --json。`
        : `必需验收命令 ${commandId} 当前不可解析：${resolution.code}`,
    });
  }
}

function formatCloseoutReceiptHint(code, file, recordId, commandId) {
  const staleReason = classifyCloseoutReceiptFailure(code);
  if (staleReason === 'COMMAND' || staleReason === 'FRESHNESS' || staleReason === 'UNKNOWN') {
    const nextSteps = formatPendingAcceptanceRecovery(file, recordId, commandId, staleReason, true);
    return {
      staleReason,
      nextSteps,
      message: nextSteps.join(' '),
    };
  }
  return {
    staleReason: '',
    nextSteps: ['先恢复 receipt、proof、记录绑定及 Plan 原始哈希链的可信历史字节；完整性失败时不得用新 proof 或 --replace-stale 覆盖旧证据。'],
    message: '请先恢复 receipt、proof、记录绑定及 Plan 原始哈希链的可信历史字节；完整性失败时不得用新 proof 或 --replace-stale 覆盖旧证据。',
  };
}

function formatPendingAcceptanceRecovery(file, recordId, commandId, staleReason, hasReceipt) {
  const steps = [];
  if (staleReason === 'UNKNOWN') {
    steps.push(`在当前 commandProfile.commands 中显式恢复旧 commandId=${commandId} 并核对 acceptanceCommands.requiredCommandIds 绑定；重命名后的新 ID 不能替代它。`);
  }
  if (staleReason === 'COMMAND' || staleReason === 'FRESHNESS' || staleReason === 'UNKNOWN') {
    steps.push(`对记录 test/${recordId} 执行 aiaudit doc update --file ${JSON.stringify(file)} --section acceptanceRecords --action replace-record --record-id ${JSON.stringify(recordId)} --json，并完成 answer → preview → apply，将旧 pass 撤销为 pending。`);
  }
  if (commandId) steps.push(`运行 aiaudit acceptance run --command-id ${JSON.stringify(commandId)} --json。`);
  steps.push(`运行 aiaudit doc closeout --file ${JSON.stringify(file)} --proof <new-proof-ref>${hasReceipt ? ' --replace-stale' : ''} --json。`);
  return steps;
}

function hasCommandEvidenceIntent(evidence = {}, includeExitCode = true) {
  const fields = ['commandId', 'receiptId', 'receiptRef', 'proofHash', 'proofRef', 'commandSpecHash', 'scope'];
  if (includeExitCode) fields.push('exitCode');
  return fields
    .some((field) => String(evidence[field] || '').trim() !== '');
}

function hasSectionId(parsed, sectionId) {
  const wanted = String(sectionId || '').trim();
  return (parsed.sections || []).some((section) => String(section.id || '').trim() === wanted);
}

function hasRequiredSection(sections, required, template) {
  const titles = required.titles || [required.title].filter(Boolean);
  const policy = template?.headingBracketNotePolicy || 'off';
  if (policy !== 'requiredWhenNote') {
    return sections.some((section) => titles.includes(String(section.title || '').trim()));
  }
  const slotNote = required.slotNote != null ? String(required.slotNote).trim() : '';
  return sections.some((section) => {
    const display = String(section.title || '').trim();
    const { canonical, bracket } = parseHeadingBracketSuffix(display);
    if (canonical !== required.title) return false;
    if (slotNote === '') {
      return bracket === null || bracket === '';
    }
    return bracket === slotNote;
  });
}

function formatSectionRequirement(required) {
  if (required.id && required.title) return `${required.title} {#${required.id}}`;
  if (required.id) return `{#${required.id}}`;
  return required.title || (required.titles || []).join('|');
}

function isTimestampComparableDatetime(value) {
  const text = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(text)) {
    return false;
  }
  const timestamp = Date.parse(text);
  return Number.isFinite(timestamp);
}

function source(context) {
  return context.config.sources?.audit || '';
}

/**
 * B 类 bodyFormat：整段 TRIM(R) 恰好为一个 GFM 围栏代码块。
 * L[0] = ```fenceLang, L[n-1] = ```, inner 非空。
 * json 额外要求 JSON.parse(inner) 成功；markdownFence 要求 inner 通过 A 类 markdown 规则。
 */
function validateBodyClassB(slotLabel, bodyFormat, trimR, diagnostics) {
  const fenceLang = BODY_FENCE_LANG[bodyFormat];
  const lines = trimR.split('\n');
  const prefix = 'appendix-body-format';

  if (lines.length < 3) {
    diagnostics.push({
      id: `${prefix}-fence-shape`,
      message: `槽位「${slotLabel}」正文须恰好为一个围栏代码块（至少 3 行：开围栏 + 内容 + 闭围栏）。`,
    });
    return;
  }

  const openLine = lines[0];
  if (openLine !== '```' + fenceLang) {
    diagnostics.push({
      id: `${prefix}-fence-open`,
      message: `槽位「${slotLabel}」围栏起始行须为 \`\`\`${fenceLang}（无空格、无额外字符）。`,
    });
    return;
  }

  const closeLine = lines[lines.length - 1];
  if (closeLine !== '```') {
    diagnostics.push({
      id: `${prefix}-fence-close`,
      message: `槽位「${slotLabel}」围栏闭合行须为 \`\`\`（无空格、无额外字符）。`,
    });
    return;
  }

  const inner = lines.slice(1, lines.length - 1).join('\n');
  if ([...inner].length === 0) {
    diagnostics.push({
      id: `${prefix}-fence-empty`,
      message: `槽位「${slotLabel}」围栏内容不得为空。`,
    });
    return;
  }

  // json: JSON.parse 必须成功
  if (bodyFormat === 'json') {
    try {
      JSON.parse(inner);
    } catch {
      diagnostics.push({
        id: `${prefix}-json-parse`,
        message: `槽位「${slotLabel}」围栏内容 JSON.parse 失败。`,
      });
    }
  }

  // markdownFence: inner 须通过 A 类 markdown 规则
  if (bodyFormat === 'markdownFence') {
    validateBodyClassA(slotLabel, 'markdown', inner, diagnostics);
  }
}

function collectDocumentIndexIdCollisions(context) {
  const collisions = Array.isArray(context.documentIndexCollisions)
    ? context.documentIndexCollisions
    : [];
  if (collisions.length === 0) return [];
  const deduplicated = dedupeCollisions(collisions);
  return deduplicated.map((item) => {
    gateMarkStructuralSkip(context, item.fileA);
    gateMarkStructuralSkip(context, item.fileB);
    return failure({
      id: 'document-gate.duplicate-doc-id',
      message: `Document Gate: 文档 id 重复：${item.docId}（${item.fileA} / ${item.fileB}）`,
      files: [item.fileA, item.fileB],
      source: source(context),
      suggestion: '请保证受管 Markdown 的 front matter id 在仓库内唯一。',
      tags: ['docs', 'document-gate'],
    });
  });
}

function dedupeCollisions(collisions) {
  const seen = new Set();
  const out = [];
  for (const item of collisions) {
    const left = String(item.fileA || '');
    const right = String(item.fileB || '');
    const pair = [left, right].sort().join('::');
    const key = `${item.docId}::${pair}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * AIEP §7.1: 同路径同时存在 .md 与 .aiep.md 时，.aiep.md 优先。
 * 过滤掉有对应 .aiep.md 的 .md 文件。
 * @param {string[]} files
 * @returns {string[]}
 */
function resolveAiepMdPriority(files) {
  const aiepMdBases = new Set();
  for (const f of files) {
    if (f.endsWith('.aiep.md')) {
      aiepMdBases.add(f.slice(0, -8));
    }
  }
  if (aiepMdBases.size === 0) return files;
  return files.filter((f) => {
    if (f.endsWith('.aiep.md')) return true;
    if (f.endsWith('.md')) {
      return !aiepMdBases.has(f.slice(0, -3));
    }
    return true;
  });
}

module.exports = {
  checkDocumentGate,
  discoverManagedDocumentsForRead,
  validateManagedDocumentContent,
  validateAcceptanceCommands,
  normalizeTrackingItem,
  // 仅为集成测试暴露的纯函数：校验槽位结构与父节引言段长度、自由子节预算（R2）、文档总长（R3）、单行长度（R4）。
  validateAppendixHeadingStructure,
  validateFreeformSubsectionBudget,
  validateDocumentTotalLength,
  validateLineLength,
};
