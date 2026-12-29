// @aiep doc-local-tooling-and-ci-output-plan#feature/doc-normalize-diagnostics
const path = require('path');
const { buildDocShowPayload } = require('./DocReadArchiveCommand.js');
const { resolveManagedDocTarget } = require('./DocTargetResolver.js');

async function buildDocDiagnosePayload(context, options) {
  const normalized = normalizeRepoRelativePath(options.file, '--file');
  if (normalized.error) return usageFailure(normalized.error);

  const file = normalized.value;
  const target = await resolveManagedDocTarget({ context, file, mode: 'read' });
  const diagnostics = normalizeDiagnostics(target.diagnostics);

  if (!target.valid) {
    return buildDiagnosticPayload({
      file,
      exists: target.exists,
      managed: target.managed,
      valid: false,
      classification: target.classification,
      diagnostics,
      options,
      target,
      nextSteps: target.classification === 'invalid-managed' ? [
        `修正文档 front matter、protocol、template 或必需 section 后重跑 aiaudit doc diagnose --file ${quotePath(file)} --json。`,
        '若需要读取已通过 Gate 的文档，请使用 aiaudit doc show --file <path> --json。',
      ] : null,
    });
  }

  const doc = target.doc;
  const payload = buildDiagnosticPayload({
    file,
    exists: true,
    managed: true,
    valid: true,
    classification: 'managed-valid',
    diagnostics,
    options,
    metadata: summarizeMetadata(doc),
    title: String(doc.title || ''),
    sections: summarizeSections(doc),
    target,
    nextSteps: [
      `aiaudit doc show --file ${quotePath(file)} --json`,
      `aiaudit doc show --file ${quotePath(file)} --section <id> --json`,
    ],
  });

  if (options.section) {
    const showPayload = await buildDocShowPayload(context, {
      file,
      section: options.section,
      offset: null,
      limit: null,
      full: false,
    });
    if (showPayload.ok && showPayload.section) {
      payload.section = {
        requested: String(options.section || '').trim(),
        locatable: true,
        id: String(showPayload.section.id || ''),
        title: String(showPayload.section.title || ''),
        level: Number(showPayload.section.level || 2),
        length: Number(showPayload.section.length || 0),
      };
      payload.businessResult = 'section-locatable';
      payload.nextSteps = [
        `aiaudit doc show --file ${quotePath(file)} --section ${quotePath(String(options.section).trim())} --json`,
        `aiaudit doc update --file ${quotePath(file)} --section ${quotePath(String(options.section).trim())} --json`,
      ];
    } else {
      const availableSections = Array.isArray(showPayload.sections)
        ? showPayload.sections.map((section) => section.id).filter(Boolean)
        : payload.sections.map((section) => section.id).filter(Boolean);
      payload.section = {
        requested: String(options.section || '').trim(),
        locatable: false,
        availableSections,
      };
      payload.businessResult = 'section-not-locatable';
      payload.diagnostics.push(createDiagnostic(
        'doc-diagnose.section-not-found',
        `未找到 section：${String(options.section || '').trim()}。`,
      ));
      payload.nextSteps = [
        `先运行 aiaudit doc show --file ${quotePath(file)} --json 查看可用 section。`,
      ];
    }
  }

  return payload;
}

function buildDiagnosticPayload({
  file,
  exists,
  managed,
  valid,
  classification,
  diagnostics,
  options,
  metadata = null,
  title = '',
  sections = [],
  nextSteps = null,
  target = null,
}) {
  const payload = {
    command: 'doc diagnose',
    ok: true,
    file,
    exists,
    managed,
    valid,
    businessResult: valid ? 'document-valid' : 'document-invalid',
    classification,
    diagnostics: normalizeDiagnostics(diagnostics),
    nextSteps: Array.isArray(nextSteps) ? nextSteps : defaultNextSteps(file, classification),
  };
  if (metadata) payload.metadata = metadata;
  if (title) payload.title = title;
  if (sections.length > 0) payload.sections = sections;
  if (options.section && !payload.section) {
    payload.section = {
      requested: String(options.section || '').trim(),
      locatable: false,
      reason: classification === 'managed-valid' ? 'section-not-found' : classification,
    };
  }
  return payload;
}

function defaultNextSteps(file, classification) {
  if (classification === 'missing') {
    return ['确认 --file 使用仓库相对路径，并检查目标文件是否存在。'];
  }
  if (classification === 'unmanaged') {
    return [
      '确认该文件是否应进入 Document Gate 纳管范围。',
      '若只需查看普通 Markdown，请使用常规文件读取工具；AIAudit doc 命令只处理受管文档。',
    ];
  }
  if (classification === 'not-markdown' || classification === 'not-file') {
    return ['请传入仓库内的 Markdown 文件路径。'];
  }
  if (classification === 'gate-disabled') {
    return ['启用 Document Gate 后重跑本命令。'];
  }
  return [`修正文档结构后重跑 aiaudit doc diagnose --file ${quotePath(file)} --json。`];
}

function summarizeMetadata(doc) {
  const metadata = doc?.metadata || {};
  return {
    id: String(metadata.id || ''),
    template: String(metadata.template || ''),
    type: String(metadata.type || ''),
    status: String(metadata.status || ''),
  };
}

function summarizeSections(doc) {
  return (doc.sections || []).map((section) => ({
    id: resolveSectionId(section),
    title: String(section.title || ''),
    level: Number(section.level || section.depth || 2),
    bodyLength: countCodePoints(section.bodyText || ''),
  }));
}

function normalizeDiagnostics(diagnostics) {
  if (!Array.isArray(diagnostics)) return [];
  return diagnostics.map((diagnostic) => ({
    id: normalizeDiagnosticId(diagnostic?.id),
    level: String(diagnostic?.level || 'failure'),
    message: String(diagnostic?.message || ''),
    ...(diagnostic?.file ? { file: String(diagnostic.file) } : {}),
    ...(diagnostic?.suggestion ? { suggestion: String(diagnostic.suggestion) } : {}),
  }));
}

function normalizeDiagnosticId(id) {
  const value = String(id || 'diagnostic');
  if (value.startsWith('doc-diagnose.')) return value;
  if (value.startsWith('doc-target.')) return `doc-diagnose.${value.slice('doc-target.'.length)}`;
  return `doc-diagnose.${value}`;
}

function createDiagnostic(id, message, level = 'failure') {
  return { id, level, message };
}

function normalizeRepoRelativePath(value, optionName) {
  const raw = String(value || '').trim();
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized) return { error: `${optionName} 路径不能为空。` };
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith('/') || path.isAbsolute(raw)) {
    return { error: `${optionName} 路径须为仓库相对路径（不能用绝对路径）：${raw}` };
  }
  if (normalized.split('/').includes('..')) {
    return { error: `${optionName} 路径不能包含 ..（父级跳转）：${raw}` };
  }
  return { value: normalized };
}

function usageFailure(message) {
  return { command: 'doc diagnose', ok: false, message };
}

function resolveSectionId(section) {
  return String(section?.id || section?.sectionId || normalizeHeadingId(section?.title)).trim();
}

function normalizeHeadingId(headingText) {
  const raw = String(headingText || '').trim();
  const bracketIndex = raw.indexOf(' [');
  return bracketIndex >= 0 ? raw.slice(0, bracketIndex).trim() : raw;
}

function countCodePoints(value) {
  return [...String(value || '')].length;
}

function quotePath(value) {
  const text = String(value || '').trim();
  return /\s/.test(text) ? JSON.stringify(text) : text;
}

module.exports = {
  buildDocDiagnosePayload,
};
