// @aiep doc-write-boundary-session-pipeline-refactor-plan#feature/read-write-target-resolver
// @aiep doc-write-boundary-session-pipeline-refactor-plan#feature/baseline-tests
// @aiep doc-write-boundary-session-pipeline-refactor-plan#feature/read-commands
const fs = require('fs');
const path = require('path');
const { discoverManagedDocumentsForRead } = require('./DocumentGate/DocumentGate.js');
const {
  getDocumentGateConfig,
  isManagedMarkdown,
} = require('./DocumentGate/DocumentGateConfig.js');
const {
  resolveDocArchiveTarget,
  resolveSafeDocWriteTarget,
} = require('./DocManagedBoundary.js');

async function resolveManagedDocTarget({ context, file, mode = 'read' }) {
  const normalized = normalizeRepoRelativePath(file);
  const normalizedPath = normalized.value || '';
  const diagnostics = [];
  const requestedMode = normalizeMode(mode);

  if (normalized.error) {
    diagnostics.push(createDiagnostic('invalid-path', normalized.error));
    return buildTarget({ mode: requestedMode, normalizedPath, diagnostics, classification: 'invalid-path' });
  }

  const abs = path.join(context.root, normalizedPath);
  const exists = fs.existsSync(abs);
  if (!exists) {
    diagnostics.push(createDiagnostic('file-missing', `${normalizedPath} 文件不存在。`));
    return buildTarget({ mode: requestedMode, normalizedPath, exists: false, diagnostics, classification: 'missing' });
  }

  const stat = fs.statSync(abs);
  if (!stat.isFile()) {
    diagnostics.push(createDiagnostic('not-file', `${normalizedPath} 不是文件。`));
    return buildTarget({ mode: requestedMode, normalizedPath, exists: true, diagnostics, classification: 'not-file' });
  }

  if (!isMarkdown(normalizedPath)) {
    diagnostics.push(createDiagnostic('not-markdown', `${normalizedPath} 不是 Markdown 文档。`));
    return buildTarget({ mode: requestedMode, normalizedPath, exists: true, isMarkdownFile: false, diagnostics, classification: 'not-markdown' });
  }

  const gateConfig = getDocumentGateConfig(context.config || {});
  if (!gateConfig.enabled) {
    diagnostics.push(createDiagnostic('document-gate-disabled', 'Document Gate 未启用，无法判定受管文档。'));
    return buildTarget({ mode: requestedMode, normalizedPath, exists: true, isMarkdownFile: true, diagnostics, classification: 'gate-disabled' });
  }

  const managed = isManagedMarkdown(normalizedPath, gateConfig);
  if (!managed) {
    diagnostics.push(createDiagnostic('unmanaged-path', `${normalizedPath} 不在 Document Gate 当前纳管范围内，或命中了排除规则。`));
    return buildTarget({
      mode: requestedMode,
      normalizedPath,
      exists: true,
      isMarkdownFile: true,
      managed: false,
      diagnostics,
      classification: 'unmanaged',
    });
  }

  const discovery = await discoverManagedDocumentsForRead(context, {
    onlyFiles: [normalizedPath],
    gateConfig,
  });
  const doc = discovery.docs?.[normalizedPath] || null;
  if (!doc) {
    diagnostics.push(...normalizeDiagnostics(discovery.diagnosticsByFile?.[normalizedPath]));
    if (diagnostics.length === 0) {
      diagnostics.push(createDiagnostic('invalid-managed-document', `${normalizedPath} 未通过 Document Gate 受管文档发现。`));
    }
    return buildTarget({
      mode: requestedMode,
      normalizedPath,
      exists: true,
      isMarkdownFile: true,
      managed: true,
      valid: false,
      template: readFrontMatterValue(readText(abs), 'template'),
      diagnostics,
      classification: 'invalid-managed',
    });
  }

  return buildTarget({
    mode: requestedMode,
    normalizedPath,
    exists: true,
    isMarkdownFile: true,
    managed: true,
    valid: true,
    template: String(doc.metadata?.template || ''),
    diagnostics: [
      ...diagnostics,
      ...normalizeDiagnostics(discovery.diagnosticsByFile?.[normalizedPath]),
    ],
    classification: 'managed-valid',
    doc,
  });
}

async function discoverManagedDocTargetsForRead(context, options = {}) {
  const gateConfig = options.gateConfig || getDocumentGateConfig(context.config || {});
  const discovery = await discoverManagedDocumentsForRead(context, { ...options, gateConfig });
  const targetsByFile = {};
  for (const file of Object.keys(discovery.docs || {})) {
    const doc = discovery.docs[file];
    targetsByFile[file] = buildTarget({
      mode: 'read',
      normalizedPath: file,
      exists: true,
      isMarkdownFile: true,
      managed: true,
      valid: true,
      template: String(doc.metadata?.template || ''),
      diagnostics: normalizeDiagnostics(discovery.diagnosticsByFile?.[file]),
      classification: 'managed-valid',
      doc,
    });
  }
  for (const [file, diagnostics] of Object.entries(discovery.diagnosticsByFile || {})) {
    if (targetsByFile[file]) continue;
    targetsByFile[file] = buildTarget({
      mode: 'read',
      normalizedPath: file,
      exists: true,
      isMarkdownFile: true,
      managed: true,
      valid: false,
      diagnostics: normalizeDiagnostics(diagnostics),
      classification: 'invalid-managed',
    });
  }
  return { ...discovery, targetsByFile };
}

function buildTarget({
  mode,
  normalizedPath,
  exists = false,
  isMarkdownFile = true,
  managed = false,
  valid = false,
  template = '',
  diagnostics = [],
  classification = 'unknown',
  doc = null,
}) {
  const normalizedDiagnostics = normalizeDiagnostics(diagnostics);
  const canRead = exists && isMarkdownFile && mode === 'read';
  const canWrite = mode === 'write' && managed === true && valid === true;
  const blockingReasons = canWrite ? [] : normalizedDiagnostics.map((item) => item.id || item.message).filter(Boolean);
  return {
    mode,
    normalizedPath,
    exists,
    isMarkdown: isMarkdownFile,
    managed,
    valid,
    canRead,
    canWrite,
    template,
    classification,
    diagnostics: normalizedDiagnostics,
    blockingReasons,
    ...(doc ? { doc } : {}),
  };
}

function normalizeRepoRelativePath(value) {
  const raw = String(value || '').trim();
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized) return { error: '路径不能为空。' };
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith('/') || path.isAbsolute(raw)) {
    return { error: `路径须为仓库相对路径：${raw}` };
  }
  if (normalized.split('/').includes('..')) return { error: `路径不能包含 ..：${raw}` };
  return { value: normalized };
}

function normalizeMode(mode) {
  return String(mode || '').trim() === 'write' ? 'write' : 'read';
}

function isMarkdown(file) {
  return /\.md$/i.test(String(file || ''));
}

function normalizeDiagnostics(diagnostics) {
  if (!Array.isArray(diagnostics)) return [];
  return diagnostics.map((diagnostic) => ({
    id: String(diagnostic?.id || 'doc-target.diagnostic').startsWith('doc-target.')
      ? String(diagnostic?.id || 'doc-target.diagnostic')
      : `doc-target.${String(diagnostic?.id || 'diagnostic')}`,
    level: String(diagnostic?.level || 'failure'),
    message: String(diagnostic?.message || ''),
    ...(diagnostic?.file ? { file: String(diagnostic.file) } : {}),
    ...(diagnostic?.suggestion ? { suggestion: String(diagnostic.suggestion) } : {}),
  }));
}

function createDiagnostic(id, message, level = 'failure') {
  return { id: `doc-target.${id}`, level, message };
}

function readText(abs) {
  try {
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return '';
  }
}

function readFrontMatterValue(markdown, key) {
  const match = new RegExp(`^${escapeRegExp(key)}:\\s*"?([^"\\n]+)"?\\s*$`, 'm').exec(String(markdown || ''));
  return match ? match[1].trim() : '';
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

module.exports = {
  resolveManagedDocTarget,
  discoverManagedDocTargetsForRead,
  normalizeRepoRelativePath,
  resolveSafeDocWriteTarget,
  resolveDocArchiveTarget,
};
