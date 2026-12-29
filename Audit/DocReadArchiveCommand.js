// @aiep doc-workflow-default-upgrade-plan#feature/doc-archive
// @aiep doc-workflow-default-upgrade-plan#feature/upgrade-migration
// @aiep doc-workflow-default-upgrade-plan#feature/gate-enforcement
// @aiep doc-workflow-default-upgrade-plan#feature/projectprompt-update
const fs = require('fs');
const path = require('path');
const {
  discoverManagedDocTargetsForRead,
  resolveDocArchiveTarget,
  resolveManagedDocTarget,
} = require('./DocTargetResolver.js');
const {
  createDocOperationId,
  hashRawDocumentContent,
  writeDocOperation,
} = require('./DocOperationProof.js');
const { executeDocArchiveTransaction } = require('./DocSessionStore.js');

const DOC_SHOW_SECTION_DEFAULT_LIMIT = 4000;
const DOC_SHOW_SECTION_MAX_LIMIT = 12000;

async function buildDocListPayload(context, options) {
  const discovery = await discoverManagedDocTargetsForRead(context);
  const allDocs = Object.entries(discovery.docs)
    .map(([file, doc]) => summarizeDocForList(file, doc))
    .filter((doc) => !options.template || doc.template === String(options.template).trim())
    .sort((a, b) => a.file.localeCompare(b.file));
  const paged = options.offset !== null || options.limit !== null;
  if (!paged) return { command: 'doc list', ok: true, count: allDocs.length, docs: allDocs };
  const offset = Number.isSafeInteger(options.offset) ? options.offset : 0;
  const limit = Number.isSafeInteger(options.limit) ? options.limit : 50;
  const docs = allDocs.slice(offset, offset + limit);
  const nextOffset = offset + docs.length;
  return {
    command: 'doc list',
    ok: true,
    count: docs.length,
    totalCount: allDocs.length,
    offset,
    limit,
    hasMore: nextOffset < allDocs.length,
    nextOffset: nextOffset < allDocs.length ? nextOffset : null,
    docs,
  };
}

async function buildDocShowPayload(context, options) {
  const normalized = normalizeRepoRelativePath(options.file, '--file');
  if (normalized.error) return buildDocReadFailurePayload('show', normalized.error);
  const abs = path.join(context.root, normalized.value);
  if (!fs.existsSync(abs)) return buildDocReadFailurePayload('show', `目标文档不存在：${normalized.value}`);
  const target = await resolveManagedDocTarget({ context, file: normalized.value, mode: 'read' });
  const doc = target.doc;
  if (!target.valid || !doc) {
    return buildDocReadFailurePayload(
      'show',
      describeInvalidManagedDocument(normalized.value, target.diagnostics),
      { target: summarizeReadTarget(target) },
    );
  }
  const raw = fs.readFileSync(abs, 'utf8');
  const sections = summarizeDocSections(doc);
  const payload = {
    command: 'doc show',
    ok: true,
    file: normalized.value,
    metadata: doc.metadata || {},
    title: String(doc.title || ''),
    sections,
  };
  if (options.section) {
    const selected = findDocSection(doc, options.section);
    if (!selected) {
      return buildDocReadFailurePayload(
        'show',
        `未找到 section：${options.section}`,
        { file: normalized.value, sections },
      );
    }
    payload.section = buildPagedSectionPayload(selected, options);
    return payload;
  }
  if (options.full) payload.content = raw;
  return payload;
}

function summarizeDocSections(doc) {
  return (doc.sections || []).map((section) => {
    const bodyText = String(section.bodyText || '');
    return {
      id: resolveSectionId(section),
      title: String(section.title || ''),
      level: Number(section.level || section.depth || 2),
      order: Number(section.order || 0),
      bodyLength: countCodePoints(bodyText),
    };
  });
}

function findDocSection(doc, sectionId) {
  const wanted = String(sectionId || '').trim();
  if (!wanted) return null;
  return (doc.sections || []).find((section) => {
    if (resolveSectionId(section) === wanted) return true;
    return String(section.title || '').trim() === wanted;
  }) || null;
}

function buildPagedSectionPayload(section, options) {
  const content = String(section.bodyText || '');
  const chars = [...content];
  const offset = normalizeIntegerOption(options.offset, 0);
  const limit = normalizeIntegerOption(options.limit, DOC_SHOW_SECTION_DEFAULT_LIMIT);
  const page = chars.slice(offset, offset + limit).join('');
  const nextOffset = offset + limit;
  return {
    id: resolveSectionId(section),
    title: String(section.title || ''),
    level: Number(section.level || section.depth || 2),
    order: Number(section.order || 0),
    offset,
    limit,
    length: chars.length,
    hasMore: nextOffset < chars.length,
    nextOffset: nextOffset < chars.length ? nextOffset : null,
    content: page,
  };
}

async function buildDocArchivePayload(context, options) {
  const normalized = normalizeRepoRelativePath(options.file, '--file');
  if (normalized.error) return buildDocArchiveFailurePayload(normalized.error);
  const reason = String(options.reason || '').trim();
  if (!reason) return buildDocArchiveFailurePayload('doc archive 需要 --reason <text>。', { code: 'archive-reason-required' });
  if (options.out) return buildDocArchiveFailurePayload('doc archive 目标固定在 .openfsn/aiaudit/doc-archive，不支持 --out。', { code: 'archive-target-fixed' });
  const managed = await resolveManagedDocTarget({ context, file: normalized.value, mode: 'write' });
  if (!managed.canWrite) return buildDocArchiveFailurePayload(`目标文档不是合法可写受管文档：${normalized.value}。`, { code: 'archive-source-unmanaged', target: summarizeReadTarget(managed) });
  const archivePath = resolveDocArchiveTarget({ root: context.root, sourceFile: normalized.value, reason });
  if (!archivePath.ok) return buildDocArchiveFailurePayload('无法建立固定 archive 目标。', { code: archivePath.code });
  const sourceAbs = path.join(context.root, ...normalized.value.split('/'));
  const raw = fs.readFileSync(sourceAbs, 'utf8');
  const afterHash = hashRawDocumentContent(raw);
  const opId = createDocOperationId();
  const proof = {
    opId,
    operation: 'doc.archive',
    phase: 'archive',
    file: archivePath.path,
    sourceFile: normalized.value,
    beforeHash: null,
    afterHash,
    inputHash: '',
    previewHash: '',
    sessionId: '',
    reason,
    datetime: new Date().toISOString(),
  };
  const transaction = executeDocArchiveTransaction({
    repoRoot: context.root,
    hostRoot: context.hostRoot,
    sourceFile: normalized.value,
    archiveFile: archivePath.path,
    proofFile: `.openfsn/aiaudit/doc-ops/${opId}.json`,
    writeProof(publicationOptions) { writeDocOperation(context.hostRoot, opId, proof, publicationOptions); },
  });
  if (!transaction.ok) {
    return buildDocArchiveFailurePayload(transaction.recoveryRequired ? '归档事务失败，当前文档与proof需要恢复核验。' : '归档事务失败，源文档已回滚。', {
      code: transaction.code || 'archive-transaction-failed',
      causeCode: transaction.causeCode,
      recoveryRequired: transaction.recoveryRequired === true,
      ...(transaction.journalId ? { journalId: transaction.journalId } : {}),
    });
  }

  return {
    command: 'doc archive',
    ok: true,
    file: normalized.value,
    archivedTo: archivePath.path,
    opId,
    afterHash,
  };
}

function summarizeDocForList(file, doc) {
  return {
    file,
    id: String(doc?.metadata?.id || ''),
    template: String(doc?.metadata?.template || ''),
    type: String(doc?.metadata?.type || ''),
    status: String(doc?.metadata?.status || ''),
    title: String(doc?.title || ''),
  };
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

function describeInvalidManagedDocument(file, diagnostics = []) {
  const first = Array.isArray(diagnostics) ? diagnostics[0] : null;
  const reason = first?.message ? `原因：${first.message}` : '未通过 Document Gate 受管文档发现。';
  return `${file} 不是合法受管文档，doc show 只读取 Document Gate 判定通过的受管文档。${reason}`;
}

function summarizeReadTarget(target) {
  return {
    managed: target.managed,
    valid: target.valid,
    canRead: target.canRead,
    canWrite: target.canWrite,
    template: target.template,
    normalizedPath: target.normalizedPath,
    classification: target.classification,
    blockingReasons: target.blockingReasons,
  };
}

function normalizeHeadingId(headingText) {
  const raw = String(headingText || '').trim();
  const bracketIndex = raw.indexOf(' [');
  return bracketIndex >= 0 ? raw.slice(0, bracketIndex).trim() : raw;
}

function resolveSectionId(section) {
  return String(section?.id || section?.sectionId || normalizeHeadingId(section?.title)).trim();
}

function normalizeIntegerOption(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return Number(value);
}

function countCodePoints(value) {
  return [...String(value || '')].length;
}

function buildDefaultArchivePath(file) {
  const day = new Date().toISOString().slice(0, 10);
  return path.posix.join('.openfsn/aiaudit/doc-archive', day, file.replace(/\\/g, '/'));
}

function buildDocReadFailurePayload(subcommand, message, extra = {}) {
  return { command: `doc ${subcommand}`, ok: false, message, ...extra };
}

function buildDocArchiveFailurePayload(message, extra = {}) {
  return { command: 'doc archive', ok: false, message, ...extra };
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeTextAtomically(absPath, text) {
  ensureDir(path.dirname(absPath));
  const tempPath = `${absPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tempPath, String(text), 'utf8');
  fs.renameSync(tempPath, absPath);
}

function writeJsonAtomically(absPath, payload) {
  writeTextAtomically(absPath, `${JSON.stringify(payload, null, 2)}\n`);
}

module.exports = {
  buildDocListPayload,
  buildDocShowPayload,
  buildDocArchivePayload,
  DOC_SHOW_SECTION_DEFAULT_LIMIT,
  DOC_SHOW_SECTION_MAX_LIMIT,
};
