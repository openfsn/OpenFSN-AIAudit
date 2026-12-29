// @aiep doc-split-section-command-plan#feature/split-implementation
const fs = require('fs');
const path = require('path');
const { resolveManagedDocTarget, normalizeRepoRelativePath } = require('./DocTargetResolver.js');
const { validateManagedDocumentContent } = require('./DocumentGate/DocumentGate.js');
const {
  createDocOperationId,
  hashRawDocumentContent,
  writeDocOperation,
} = require('./DocOperationProof.js');
const { executeDocWriteTransaction } = require('./DocSessionStore.js');
const { buildEngineSnapshot } = require('./EngineSnapshot.js');
const { hashDocInput } = require('./DocOperationBinding.js');
const {
  findSectionBounds,
  isFencedCodeLine,
  isPlainHeadingId,
  isSafeSubsectionTitle,
  normalizePositiveInteger,
  sectionHasSubsection,
  sha256CanonicalText,
} = require('./DocSplitContract.js');

async function runDocSplitSectionCommand(context, options) {
  const file = normalizeRepoRelativePath(options.file);
  if (file.error) return failure(file.error);
  const section = String(options.section || '').trim();
  const fromLine = normalizePositiveInteger(options.fromLine, '--from-line');
  const newSection = String(options.newSection || '').trim();
  const title = String(options.title || '').trim();

  if (!section) return failure('doc split-section 需要 --section <id>。');
  if (fromLine.error) return failure(fromLine.error);
  if (!newSection) return failure('doc split-section 需要 --new-section <id>。');
  if (!title) return failure('doc split-section 需要 --title <text>。');
  if (!isSafeSubsectionTitle(title)) return failure('--title 必须是单行且不能包含方括号或控制字符。');
  if (!isPlainHeadingId(newSection)) return failure(`--new-section 只能使用字母、数字、下划线和短横线：${newSection}`);

  const target = await resolveManagedDocTarget({ context, file: file.value, mode: 'write' });
  if (!target.canWrite || !target.doc) {
    return failure(
      `目标文档不是合法可写受管文档：${file.value}。`,
      { target: summarizeTarget(target) },
    );
  }

  const abs = path.join(context.root, file.value);
  const beforeRaw = fs.readFileSync(abs, 'utf8');
  const before = beforeRaw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const templateId = String(target.template || target.doc?.metadata?.template || '');
  const slot = findTemplateSlot(context, templateId, section);
  if (!slot) return failure(`模板 ${templateId} 未声明 section：${section}。`);
  if (!Array.isArray(slot.subsections) || slot.subsections.length !== 0) {
    return failure(`section ${section} 未声明 subsections: []，不能拆成自由下级内容。`);
  }

  const bounds = findSectionBounds(before, section, 2);
  if (!bounds) return failure(`section not locatable：${section}`);
  if (fromLine.value <= bounds.headingLine || fromLine.value > bounds.endLine) {
    return failure(`--from-line ${fromLine.value} 不在 section ${section} 正文范围内。`);
  }
  const lines = before.split('\n');
  const insertIndex = fromLine.value - 1;
  if (/^#{1,6}\s+/.test(lines[insertIndex] || '')) {
    return failure('--from-line 不能指向已有标题行。');
  }
  if (isFencedCodeLine(lines, insertIndex)) {
    return failure('--from-line 不能位于 fenced code block。');
  }
  if (sectionHasSubsection(before, bounds, newSection)) {
    return failure(`section ${section} 已存在下级 section：${newSection}。`);
  }

  const heading = `### ${newSection} [${title}]`;
  // 只用 LF 副本定位 section，最终文本按原始行尾插入，避免通过归一化偷偷降低 raw UTF-8 字节数。
  const after = insertSubsectionHeadingPreservingEndings(beforeRaw, insertIndex, heading);
  const finalText = after.endsWith('\n') ? after : `${after}\n`;
  const beforeHash = hashRawDocumentContent(beforeRaw);
  const previewHash = sha256CanonicalText(after);
  const afterHash = hashRawDocumentContent(finalText);
  const payload = {
    command: 'doc split-section',
    ok: true,
    file: file.value,
    section,
    fromLine: fromLine.value,
    newSection,
    title,
    heading,
    applied: Boolean(options.apply),
    beforeHash,
    previewHash,
    afterHash: options.apply ? afterHash : '',
    diffSummary: {
      insertedHeading: heading,
      insertedBeforeLine: fromLine.value,
      movedContent: 'from-line-to-section-end',
    },
    preview: buildPreviewSnippet(after, heading),
  };

  if (!options.apply) {
    return payload;
  }
  if (String(options.previewHash || '') !== previewHash) {
    return failure('previewHash 与当前预览不一致，拒绝写入。', {
      expectedPreviewHash: previewHash,
      providedPreviewHash: String(options.previewHash || ''),
    });
  }

  const validation = await validateManagedDocumentContent(context, file.value, finalText);
  if (!validation.ok) {
    return failure('split-section 生成的受管文档未通过 Document Gate，拒绝写入。', {
      code: 'doc-split-preview-gate-failed',
      diagnostics: validation.diagnostics || [],
    });
  }
  const opId = createDocOperationId();
  const inputHash = hashDocInput({
    file: file.value,
    section,
    fromLine: fromLine.value,
    newSection,
    title,
    apply: true,
  });
  const engineSnapshot = buildEngineSnapshot(
    context.engineRoot || path.join(__dirname, '..'),
    { entryFile: context.entryFile || '' },
  );
  const operations = [
    {
      ordinal: 0,
      section,
      action: 'split-section',
      fields: ['fromLine', 'newSection', 'title'],
      inputHash,
    },
  ];
  const operationsHash = hashDocInput(operations);
  const op = {
    opId,
    proofVersion: 2,
    operations,
    operationsHash,
    operation: 'doc.split-section',
    phase: 'apply',
    file: file.value,
    template: templateId,
    templateHash: context.config?._templateBindings?.byId?.[templateId]?.templateHash || '',
    engineSnapshot,
    beforeHash,
    afterHash,
    inputHash,
    previewHash,
    sessionId: '',
    changedRangeHint: `${section}:split-section:${fromLine.value}`,
    reason: 'doc split-section',
    command: {
      subcommand: 'split-section',
      file: file.value,
      section,
      fromLine: fromLine.value,
      newSection,
      title,
      apply: true,
    },
  };
  const transaction = executeDocWriteTransaction({
    repoRoot: context.root,
    hostRoot: context.hostRoot,
    operation: 'doc.split-section',
    file: file.value,
    beforeText: beforeRaw,
    afterText: finalText,
    proofFile: `.openfsn/aiaudit/doc-ops/${opId}.json`,
    writeProof(publicationOptions) { writeDocOperation(context.hostRoot, opId, op, publicationOptions); },
  });
  if (!transaction.ok) return failure(transaction.recoveryRequired ? '拆分事务失败，当前目标与proof需要恢复核验。' : '拆分事务失败，目标已回滚。', {
    code: transaction.code, causeCode: transaction.causeCode || '',
    recoveryRequired: transaction.recoveryRequired === true,
    ...(transaction.journalId ? { journalId: transaction.journalId } : {}),
  });
  return {
    ...payload,
    opId,
    inputHash,
  };
}

function findTemplateSlot(context, templateId, sectionId) {
  const contract = context.config?._templateBindings?.byId?.[templateId]?.contract;
  const slots = [
    ...(Array.isArray(contract?.sections?.required) ? contract.sections.required : []),
    ...(Array.isArray(contract?.sections?.allowedExtra) ? contract.sections.allowedExtra : []),
  ];
  return slots.find((slot) => slot && String(slot.id || '').trim() === sectionId) || null;
}

function insertSubsectionHeading(lines, insertIndex, heading) {
  const before = lines.slice(0, insertIndex);
  const after = lines.slice(insertIndex);
  const insertion = [];
  if (before.length > 0 && String(before[before.length - 1] || '').trim() !== '') insertion.push('');
  insertion.push(heading);
  if (after.length > 0 && String(after[0] || '').trim() !== '') insertion.push('');
  return [...before, ...insertion, ...after].join('\n');
}

function insertSubsectionHeadingPreservingEndings(markdown, insertIndex, heading) {
  const text = String(markdown || '');
  const lines = text.split(/\r\n|\n|\r/);
  const endings = [...text.matchAll(/\r\n|\n|\r/g)].map((match) => match[0]);
  const offset = lines.slice(0, insertIndex).reduce(
    (total, line, index) => total + line.length + String(endings[index] || '').length,
    0,
  );
  const previous = lines[insertIndex - 1] || '';
  const current = lines[insertIndex] || '';
  const fallbackEnding = endings[insertIndex - 1] || endings[insertIndex] || endings[0] || '\n';
  const beforeHeading = previous.trim() === '' ? '' : fallbackEnding;
  const afterHeading = current.trim() === '' ? '' : (endings[insertIndex] || fallbackEnding);
  return `${text.slice(0, offset)}${beforeHeading}${heading}${afterHeading}${text.slice(offset)}`;
}

function buildPreviewSnippet(markdown, heading) {
  const lines = String(markdown || '').split('\n');
  const index = lines.findIndex((line) => line === heading);
  if (index < 0) return '';
  return lines.slice(Math.max(0, index - 2), Math.min(lines.length, index + 6)).join('\n');
}

function summarizeTarget(target) {
  return {
    managed: Boolean(target?.managed),
    valid: Boolean(target?.valid),
    canWrite: Boolean(target?.canWrite),
    template: String(target?.template || ''),
    normalizedPath: String(target?.normalizedPath || ''),
    classification: String(target?.classification || ''),
    blockingReasons: Array.isArray(target?.blockingReasons) ? target.blockingReasons : [],
  };
}

function failure(message, extra = {}) {
  return { command: 'doc split-section', ok: false, message, ...extra };
}

module.exports = {
  runDocSplitSectionCommand,
};
