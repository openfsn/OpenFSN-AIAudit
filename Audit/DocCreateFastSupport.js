// @aiep doc-create-fast-summary-plan#feature/fast-create
// @aiep doc-create-fast-summary-plan#feature/edit-contract
// @aiep doc-create-fast-summary-plan#feature/doc-op-pruning
// @aiep doc-create-fast-summary-plan#feature/session-compat
// @aiep doc-create-fast-summary-plan#feature/delivery-proof
const fs = require('fs');
const path = require('path');
const { DOC_OP_DIR } = require('./DocOperationProof.js');
const { isManagedMarkdown } = require('./DocumentGate/DocumentGateConfig.js');

function buildDocEditContract(context, session) {
  const slots = buildPlanSlotMap(context.config?._templateBindings?.byId?.PlanV1?.contract || {});
  const file = session.file || '<path>';
  const sectionOrder = ['parent', 'overview', 'scope', 'implementationPlan', 'timeline', 'risks', 'structuredRules', 'featureList', 'acceptanceRecords', 'currentStatus', 'versionHistory'];
  const actionMap = {
    parent: ['replace-section', 'prepend', 'append'],
    overview: ['replace-section', 'prepend', 'append'],
    scope: ['replace-section', 'prepend', 'append'],
    implementationPlan: ['replace-section', 'prepend', 'append'],
    timeline: ['replace-section', 'prepend', 'append'],
    risks: ['replace-section', 'prepend', 'append'],
    structuredRules: ['replace-section', 'prepend', 'append'],
    featureList: ['set-status'],
    acceptanceRecords: ['prepend', 'append', 'replace-record'],
    currentStatus: ['replace-subsection'],
    versionHistory: ['prepend', 'append'],
  };
  return {
    schemaVersion: 'DocEditContractV1',
    templateId: 'PlanV1',
    lockedFields: ['frontMatter', 'documentTitle', 'tableOfContents', 'headingIds', 'guidance'],
    editableSections: sectionOrder.map((id) => buildEditContractSection(id, actionMap[id], slots[id] || null)),
    nextCommands: {
      show: `aiaudit doc show --file ${file} --json`,
      update: `aiaudit doc update --file ${file} --section <id> --json`,
      diagnose: `aiaudit doc diagnose --file ${file} --json`,
      audit: `aiaudit audit --baseline changed --only ${file} --json`,
    },
  };
}

function pruneSupersededDocOps(context, target) {
  const docOpsDir = path.resolve(context.hostRoot, DOC_OP_DIR);
  const hostRoot = path.resolve(context.hostRoot);
  if (docOpsDir !== hostRoot && !docOpsDir.startsWith(`${hostRoot}${path.sep}`)) {
    return { enabled: true, supersededCount: 0, supersededDocOpPaths: [] };
  }
  if (!fs.existsSync(docOpsDir)) return { enabled: true, supersededCount: 0, supersededDocOpPaths: [] };
  const currentText = fs.existsSync(path.join(context.root, target.file))
    ? fs.readFileSync(path.join(context.root, target.file), 'utf8')
    : '';
  const proofs = [];
  for (const name of fs.readdirSync(docOpsDir)) {
    if (!/^docop_[A-Za-z0-9_-]+\.json$/.test(name)) continue;
    const abs = path.resolve(docOpsDir, name);
    if (abs !== docOpsDir && !abs.startsWith(`${docOpsDir}${path.sep}`)) continue;
    try {
      proofs.push(JSON.parse(fs.readFileSync(abs, 'utf8')));
    } catch {}
  }
  const supersededProofs = findSupersededDocOps(proofs, target, currentText);
  const supersededDocOpPaths = [];
  const failedDocOpPaths = [];
  for (const proof of supersededProofs) {
    const abs = path.resolve(docOpsDir, `${proof.opId}.json`);
    try {
      fs.unlinkSync(abs);
      supersededDocOpPaths.push(normalizeRepoOutputPath(path.relative(context.root, abs)));
    } catch {
      failedDocOpPaths.push(normalizeRepoOutputPath(path.relative(context.root, abs)));
    }
  }
  return {
    enabled: true,
    supersededCount: supersededDocOpPaths.length,
    supersededDocOpPaths,
    failedCount: failedDocOpPaths.length,
    failedDocOpPaths,
    complete: failedDocOpPaths.length === 0,
  };
}

function validateFastCreateInputs(context, answers) {
  const constraints = buildPlanFieldConstraintMap(context.config?._templateBindings?.byId?.PlanV1?.contract || {});
  for (const field of ['metadata.id', 'metadata.module', 'title']) {
    if (/[\r\n]/.test(String(answers[field] || ''))) {
      return { field, message: `字段 ${field} 不能包含换行。` };
    }
  }
  for (const [field, value] of Object.entries(answers || {})) {
    const constraint = constraints[field];
    if (!constraint) continue;
    const length = Array.from(String(value || '')).length;
    if (Number.isFinite(constraint.maxLength) && constraint.maxLength > 0 && length > constraint.maxLength) {
      return { field, message: `字段 ${field} 长度 ${length} 超过上限 ${constraint.maxLength}。` };
    }
    if (constraint.regexp) {
      // 标题和父文档链接仍须完整匹配，章节正文沿用 Document Gate 的匹配语义。
      const requiresFullMatch = field === 'title' || field === 'parent';
      const pattern = requiresFullMatch
        ? new RegExp(`^(?:${constraint.regexp})$`, 'u')
        : new RegExp(constraint.regexp, 's');
      if (!pattern.test(String(value || ''))) {
        const message = field === 'title'
          ? '标题须包含至少 30 个实际可见 Unicode 码点；空白 padding 与控制、格式字符不能凑数。'
          : `字段 ${field} 不符合模板正则约束。`;
        return { field, message };
      }
    }
  }
  return null;
}

function findManagedDocById(root, docId, skipFile, gateConfig) {
  const normalizedId = String(docId || '').trim();
  if (!normalizedId) return '';
  const skip = String(skipFile || '').replace(/\\/g, '/');
  const scanGateConfig = gateConfig
    ? {
      ...gateConfig,
      excludePatterns: Array.isArray(gateConfig.excludePatterns) ? gateConfig.excludePatterns : [],
    }
    : null;
  const directoryGateConfig = scanGateConfig
    ? { ...scanGateConfig, includePatterns: [] }
    : null;
  const stack = ['.'];
  while (stack.length > 0) {
    const relDir = stack.pop();
    const absDir = path.join(root, relDir);
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const relPath = normalizeRepoOutputPath(path.posix.join(relDir.replace(/\\/g, '/'), entry.name)).replace(/^\.\//, '');
      if (entry.isDirectory()) {
        if (['.git', '.openfsn', 'node_modules', 'dist', 'build'].includes(entry.name)) continue;
        if (directoryGateConfig && !isManagedMarkdown(`${relPath.replace(/\/+$/, '')}/`, directoryGateConfig)) continue;
        stack.push(relPath);
        continue;
      }
      if (!entry.isFile() || !relPath.toLowerCase().endsWith('.md') || relPath === skip) continue;
      if (scanGateConfig && !isManagedMarkdown(relPath, scanGateConfig)) continue;
      const text = fs.readFileSync(path.join(root, relPath), 'utf8');
      if (!/^protocol:\s*aiep@1\.0\s*$/m.test(text)) continue;
      const match = /^id:\s*(.+)\s*$/m.exec(text);
      if (match && match[1].trim() === normalizedId) return relPath;
    }
  }
  return '';
}

function findSupersededDocOps(proofs, target, currentText) {
  const byAfterHash = new Map();
  for (const proof of proofs) {
    const afterHash = String(proof?.afterHash || '');
    if (!afterHash) continue;
    if (!byAfterHash.has(afterHash)) byAfterHash.set(afterHash, []);
    byAfterHash.get(afterHash).push(proof);
  }
  const keepProof = proofs.find((proof) => String(proof?.opId || '') === String(target.keepOpId || ''));
  const superseded = [];
  let cursor = String(keepProof?.beforeHash || '');
  const seen = new Set();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const candidate = (byAfterHash.get(cursor) || []).find((proof) => isDocOpPrunable(proof, target, currentText));
    if (!candidate) break;
    superseded.push(candidate);
    cursor = String(candidate.beforeHash || '');
  }
  return superseded;
}

function isDocOpPrunable(proof, target, currentText) {
  if (!proof || typeof proof !== 'object') return false;
  const opId = String(proof.opId || '');
  if (!opId || opId === target.keepOpId) return false;
  if (String(proof.file || '') !== target.file) return false;
  if (String(proof.afterHash || '') === String(target.afterHash || '')) return false;
  const text = String(currentText || '');
  const proofRel = `.openfsn/aiaudit/doc-ops/${opId}.json`;
  if (text.includes(opId) || text.includes(proofRel)) return false;
  const command = proof.command && typeof proof.command === 'object' ? proof.command : {};
  const status = String(proof.status || command.status || '');
  if (['finalize-pending', 'failed'].includes(status)) return false;
  return Boolean(String(proof.beforeHash || ''));
}

function buildPlanFieldConstraintMap(contract) {
  const constraints = {};
  const titleSlot = contract?.sections?.documentTitle || {};
  constraints.title = {
    bodyFormat: String(titleSlot.bodyFormat || 'markdown'),
    maxLength: Number(titleSlot.maxLength || 0),
    regexp: String(titleSlot.regexp || ''),
  };
  for (const slot of Array.isArray(contract?.sections?.required) ? contract.sections.required : []) {
    if (!slot?.id) continue;
    if (Array.isArray(slot.subsections) && slot.subsections.length > 0) {
      for (const subsection of slot.subsections) {
        if (!subsection?.id) continue;
        constraints[`${slot.id}.${subsection.id}`] = {
          bodyFormat: String(subsection.bodyFormat || slot.bodyFormat || 'markdown'),
          maxLength: Number(subsection.maxLength || 0),
          regexp: String(subsection.regexp || ''),
        };
      }
      continue;
    }
    constraints[slot.id] = {
      bodyFormat: String(slot.bodyFormat || 'markdown'),
      maxLength: Number(slot.maxLength || 0),
      regexp: String(slot.regexp || ''),
    };
  }
  return constraints;
}

function buildPlanSlotMap(contract) {
  const slots = {};
  for (const slot of Array.isArray(contract?.sections?.required) ? contract.sections.required : []) {
    if (slot?.id) slots[slot.id] = slot;
  }
  for (const slot of Array.isArray(contract?.sections?.allowedExtra) ? contract.sections.allowedExtra : []) {
    if (slot?.id) slots[slot.id] = slot;
  }
  return slots;
}

function buildEditContractSection(id, actions, slot) {
  const section = {
    id,
    actions,
    bodyFormat: String(slot?.bodyFormat || 'markdown'),
    maxLength: Number(slot?.maxLength || 0) || 2000,
    regexp: String(slot?.regexp || ''),
  };
  if (Array.isArray(slot?.subsections) && slot.subsections.length > 0) {
    section.subsections = slot.subsections
      .filter((subsection) => subsection?.id)
      .map((subsection) => ({
        id: String(subsection.id),
        bodyFormat: String(subsection.bodyFormat || slot.bodyFormat || 'markdown'),
        maxLength: Number(subsection.maxLength || 0) || 2000,
        regexp: String(subsection.regexp || ''),
      }));
  }
  return section;
}

function normalizeRepoOutputPath(value) {
  return String(value || '').replace(/\\/g, '/');
}

module.exports = {
  buildDocEditContract,
  findManagedDocById,
  pruneSupersededDocOps,
  validateFastCreateInputs,
};
