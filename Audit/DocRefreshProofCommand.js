// @aiep context-budget-observability-extension-plan#feature/doc-op-log
// @aiep context-budget-observability-extension-plan#feature/doc-write-hash-proof
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const {
  DOC_OP_DIR,
  buildDocOperationProof,
  createDocOperationId,
  hashRawDocumentContent,
  writeDocOperation,
} = require('./DocOperationProof.js');
const { executeDocProofTransaction } = require('./DocSessionStore.js');
const { guardManagedDocWriteTarget } = require('./DocWriteGuard.js');
const { buildEngineSnapshot } = require('./EngineSnapshot.js');
const { locateSectionBounds } = require('./DocSectionLocator.js');
const { normalizePath } = require('./FileUtils.js');

async function runDocRefreshProofsCommand(context, options) {
  const targets = resolveRefreshProofTargets(context, options);
  if (!targets.ok) {
    return {
      command: 'doc refresh-proofs',
      ok: false,
      message: targets.message,
      failures: targets.failures || [],
    };
  }
  const results = [];
  const failures = [];
  for (const file of targets.files) {
    const result = await refreshProof(context, {
      ...options,
      file,
      section: '',
      reason: 'doc refresh-proofs changed-set proof refresh',
      refreshProofSource: 'doc.refresh-proofs',
      replaceLatest: true,
    });
    const row = {
      file,
      ok: result.ok === true,
      writeMode: 'proof-only',
      managedApply: false,
      code: result.code || '',
      opId: result.opId || '',
      beforeHash: result.beforeHash || null,
      afterHash: result.afterHash || '',
      proofHash: result.proofHash || '',
      warningsCount: Number.isFinite(result.warningsCount) ? result.warningsCount : 0,
      docOpPath: result.docOpPath || '',
      notAuditDecision: result.notAuditDecision === true,
      retention: result.retention || null,
      message: result.message || '',
    };
    results.push(row);
    if (!row.ok) failures.push(row);
  }
  const supersededDocOpPaths = results.flatMap((item) =>
    Array.isArray(item.retention?.supersededDocOpPaths) ? item.retention.supersededDocOpPaths : []);
  const firstFailure = failures[0] || null;
  return {
    command: 'doc refresh-proofs',
    ok: failures.length === 0,
    ...(failures.length > 0 ? {
      code: 'doc-refresh-proofs-target-failed',
      causeCode: firstFailure.code || '',
      message: `doc refresh-proofs ${failures.length}/${results.length} 个目标失败；首个失败：${firstFailure.file || 'unknown'}: ${firstFailure.message || firstFailure.code || 'unknown'}`,
    } : {}),
    scope: Array.isArray(options.onlyPaths) && options.onlyPaths.length > 0 ? 'only' : 'changed-set',
    count: results.length,
    successCount: results.length - failures.length,
    failureCount: failures.length,
    warningsCount: results.reduce((sum, item) => sum + (Number.isFinite(item.warningsCount) ? item.warningsCount : 0), 0),
    retention: {
      replaceLatest: true,
      supersededCount: supersededDocOpPaths.length,
      supersededDocOpPaths,
    },
    notAuditDecision: true,
    writeMode: 'proof-only',
    managedApply: false,
    proofScope: '当前合法受管正文的 hash/doc-op 记录；不证明 managed apply、audit 或验收通过。',
    results: options.full ? results : results.map(({ file, ok, writeMode, managedApply, code, opId, afterHash, proofHash, warningsCount, docOpPath, notAuditDecision, retention, message }) => ({
      file,
      ok,
      writeMode,
      managedApply,
      code,
      opId,
      afterHash,
      proofHash,
      warningsCount,
      docOpPath,
      notAuditDecision,
      retention,
      message,
    })),
    failures,
  };
}

async function refreshProof(context, options) {
  const file = normalizeRepoPath(options.file);
  if (file.error) return failure('refresh-proof', file.error);
  const reason = String(options.reason || '').trim();
  if (!reason) return failure('refresh-proof', 'refresh-proof 需要 --reason <text>。');
  const abs = path.join(context.root, file.value);
  if (!fs.existsSync(abs)) return failure('refresh-proof', `目标文档不存在：${file.value}`);
  const managed = await guardManagedDocWriteTarget(context, file.value, 'refresh-proof', failure);
  if (!managed.ok) {
    return {
      ...managed.errorPayload,
      operation: 'doc.proof.refresh',
      writeMode: 'proof-only',
      managedApply: false,
      directEditFallbackAllowed: false,
    };
  }
  const current = fs.readFileSync(abs, 'utf8');
  const section = String(options.section || '').trim();
  if (section) {
    const located = locateSectionBounds(current, section);
    if (located.status !== 'found') {
      return failure('refresh-proof', located.status === 'ambiguous'
        ? `section 重复，无法唯一定位：${section}`
        : `section not locatable：${section}`, {
        code: located.status === 'ambiguous' ? 'doc-refresh-proof-section-ambiguous' : 'doc-refresh-proof-section-not-found',
        failureKind: located.status === 'ambiguous' ? 'invalid-target' : 'invalid-input',
        file: file.value,
        section,
        nextSteps: [
          `aiaudit doc diagnose --file ${quotePath(file.value)} --section ${quotePath(section)} --json`,
          '修正 section ID 或消除重复 H2 后再刷新 proof；不得用 refresh-proof 掩盖定位失败。',
        ],
      });
    }
  }
  const head = readGitHeadText(context.root, resolveHeadProofPath(context, file.value));
  const beforeHash = head.exists ? hashRawDocumentContent(head.text) : null;
  const afterHash = hashRawDocumentContent(current);
  const opId = createDocOperationId();
  const warningsCount = countWarningDiagnostics(managed.target?.diagnostics);
  const engineSnapshot = buildEngineSnapshot(context.engineRoot || path.join(__dirname, '..'), { entryFile: context.entryFile || '' });
  const op = {
    opId,
    operation: 'doc.proof.refresh',
    phase: 'refresh-proof',
    file: file.value,
    template: readFrontMatterValue(current, 'template') || '',
    engineSnapshot,
    beforeHash,
    afterHash,
    inputHash: '',
    previewHash: '',
    sessionId: '',
    reason,
    command: {
      subcommand: 'update',
      phase: 'refresh-proof',
      section,
      ...(options.refreshProofSource ? { source: String(options.refreshProofSource) } : {}),
    },
    warningsCount,
    notAuditDecision: true,
    datetime: new Date().toISOString(),
  };
  const proofText = `${JSON.stringify(buildDocOperationProof(op), null, 2)}\n`;
  const proofHash = sha256Text(proofText);
  const docOpPath = normalizeRepoOutputPath(path.relative(context.root, path.join(context.hostRoot, DOC_OP_DIR, `${opId}.json`)));
  const proofTransaction = executeDocProofTransaction({
    repoRoot: context.root,
    hostRoot: context.hostRoot,
    operation: 'doc.proof.refresh',
    file: file.value,
    proofFile: `.openfsn/aiaudit/doc-ops/${opId}.json`,
    writeProof(publicationOptions) { writeDocOperation(context.hostRoot, opId, op, publicationOptions); },
  });
  if (!proofTransaction.ok) {
    return failure('refresh-proof', 'refresh proof transaction 失败。', {
      code: proofTransaction.code,
      causeCode: proofTransaction.causeCode,
      recoveryRequired: proofTransaction.recoveryRequired === true,
      ...(proofTransaction.journalId ? { journalId: proofTransaction.journalId } : {}),
      file: file.value,
    });
  }
  const retention = options.replaceLatest
    ? replaceLatestRefreshProof(context, {
      keepOpId: opId,
      file: file.value,
      section,
      afterHash,
    })
    : { replaceLatest: false, supersededCount: 0, supersededDocOpPaths: [] };
  return {
    command: 'doc update',
    operation: 'doc.proof.refresh',
    phase: 'refresh-proof',
    ok: Number(retention.failedCount || 0) === 0,
    writeMode: 'proof-only',
    managedApply: false,
    ...(Number(retention.failedCount || 0) > 0 ? {
      code: 'refresh-retention-partial',
      message: '新 proof 已生成，但旧 refresh proof 删除失败；可重试 --replace-latest。',
    } : {}),
    file: file.value,
    opId,
    beforeHash,
    afterHash,
    proofHash,
    warningsCount,
    docOpPath,
    engineSnapshot,
    retention,
    notAuditDecision: true,
    proofScope: '当前合法受管正文的 beforeHash/afterHash 与 doc-op 记录；不证明正文经 doc update apply 写入，也不证明 audit 或验收通过。',
  };
}

function replaceLatestRefreshProof(context, target) {
  const docOpsDir = path.resolve(context.hostRoot, DOC_OP_DIR);
  const hostRoot = path.resolve(context.hostRoot);
  if (docOpsDir !== hostRoot && !docOpsDir.startsWith(`${hostRoot}${path.sep}`)) {
    return { replaceLatest: true, supersededCount: 0, supersededDocOpPaths: [] };
  }
  const supersededDocOpPaths = [];
  const failedDocOpPaths = [];
  if (!fs.existsSync(docOpsDir)) {
    return { replaceLatest: true, supersededCount: 0, supersededDocOpPaths };
  }
  const currentText = fs.existsSync(path.join(context.root, target.file))
    ? fs.readFileSync(path.join(context.root, target.file), 'utf8')
    : '';
  for (const name of fs.readdirSync(docOpsDir)) {
    if (!/^docop_[A-Za-z0-9_-]+\.json$/.test(name)) continue;
    const abs = path.resolve(docOpsDir, name);
    if (abs !== docOpsDir && !abs.startsWith(`${docOpsDir}${path.sep}`)) continue;
    let proof;
    try {
      proof = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch {
      continue;
    }
    if (!isSupersedableRefreshProof(proof, target, currentText)) continue;
    try {
      fs.unlinkSync(abs);
      supersededDocOpPaths.push(normalizeRepoOutputPath(path.relative(context.root, abs)));
    } catch { failedDocOpPaths.push(normalizeRepoOutputPath(path.relative(context.root, abs))); }
  }
  return {
    replaceLatest: true,
    supersededCount: supersededDocOpPaths.length,
    supersededDocOpPaths,
    failedCount: failedDocOpPaths.length,
    failedDocOpPaths,
    complete: failedDocOpPaths.length === 0,
  };
}

function isSupersedableRefreshProof(proof, target, currentText) {
  if (!proof || typeof proof !== 'object') return false;
  const opId = String(proof.opId || '');
  if (!opId || opId === target.keepOpId) return false;
  if (String(proof.operation || '') !== 'doc.proof.refresh') return false;
  if (String(proof.phase || '') !== 'refresh-proof') return false;
  if (String(proof.file || '') !== target.file) return false;
  const command = proof.command && typeof proof.command === 'object' ? proof.command : {};
  if (String(command.section || '') !== target.section) return false;
  const status = String(proof.status || command.status || '');
  if (['finalize-pending', 'failed'].includes(status)) return false;
  const proofRel = `.openfsn/aiaudit/doc-ops/${opId}.json`;
  const text = String(currentText || '');
  if (text.includes(opId) || text.includes(proofRel)) return false;
  return true;
}

function resolveRefreshProofTargets(context, options) {
  const changed = Array.isArray(context.changedFiles)
    ? context.changedFiles.map((item) => normalizePath(String(item.path || ''))).filter(Boolean)
    : [];
  const only = Array.isArray(options.onlyPaths)
    ? options.onlyPaths.map((item) => normalizePath(String(item || ''))).filter(Boolean)
    : [];
  const source = only.length > 0 ? changed.filter((file) => only.some((prefix) => file === prefix || file.startsWith(`${prefix.replace(/\/$/, '')}/`))) : changed;
  const files = [...new Set(source.filter((file) => file.toLowerCase().endsWith('.md')))].sort();
  if (files.length === 0) {
    return {
      ok: false,
      code: 'doc-refresh-proofs-no-targets',
      message: only.length > 0
        ? '当前 changed-set 中没有匹配 --only 的 Markdown proof 目标。'
        : '当前 changed-set 中没有 Markdown proof 目标。',
      failures: [],
    };
  }
  return { ok: true, files };
}

function countWarningDiagnostics(diagnostics) {
  if (!Array.isArray(diagnostics)) return 0;
  return diagnostics.filter((item) => String(item?.level || '').toLowerCase() === 'warning').length;
}

function normalizeRepoPath(value) {
  const raw = String(value || '').trim();
  if (!raw) return { error: '路径不能为空。' };
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith('/') || path.isAbsolute(raw)) {
    return { error: `路径须为仓库相对路径：${raw}` };
  }
  if (normalized.split('/').includes('..')) return { error: `路径不能包含 ..：${raw}` };
  return { value: normalized };
}

function readFrontMatterValue(markdown, key) {
  const match = new RegExp(`^${escapeRegExp(key)}:\\s*"?([^"\\n]+)"?\\s*$`, 'm').exec(markdown);
  return match ? match[1].trim() : '';
}

function readGitHeadText(root, file) {
  const res = spawnSync('git', ['show', `HEAD:${file}`], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
  if ((res.status ?? 1) !== 0) return { exists: false, text: '' };
  return { exists: true, text: res.stdout };
}

function resolveHeadProofPath(context, file) {
  const normalized = normalizeRepoOutputPath(file);
  const changed = Array.isArray(context.changedFiles)
    ? context.changedFiles.find((item) => normalizeRepoOutputPath(item?.path || '') === normalized)
    : null;
  const status = String(changed?.status || '');
  const oldPath = normalizeRepoOutputPath(changed?.oldPath || '');
  return status.startsWith('R') && oldPath ? oldPath : normalized;
}

function normalizeRepoOutputPath(value) {
  return String(value || '').replace(/\\/g, '/');
}

function failure(phase, message, extra = {}) {
  const proofOnly = phase === 'refresh-proof';
  return {
    command: 'doc update',
    operation: proofOnly ? 'doc.proof.refresh' : 'update',
    phase,
    ok: false,
    message,
    writeMode: proofOnly ? 'proof-only' : 'managed-session',
    managedApply: false,
    directEditFallbackAllowed: false,
    ...extra,
  };
}

function quotePath(value) {
  const text = String(value || '').trim();
  return /\s/.test(text) ? JSON.stringify(text) : text;
}

function sha256Text(text) {
  return `sha256:${crypto.createHash('sha256').update(String(text), 'utf8').digest('hex')}`;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

module.exports = {
  refreshProof,
  runDocRefreshProofsCommand,
};
