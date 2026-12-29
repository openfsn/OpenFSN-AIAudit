// @aiep closeout-history-heading-uniqueness-plan#feature/history-heading
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { assertGitPathsRepresentable, splitNul } = require('./GitUtils.js');
const { PLAN_GUIDANCE } = require('./DocPlanGuidance.js');
const { isDocOpProofReference } = require('./DocEvidence.js');
const { readMarkdownLinesOutsideFencedCode } = require('./DocumentGate/DocumentTemplateQuality.js');
const {
  DOC_OP_DIR,
  buildDocOperationProof,
} = require('./DocOperationProof.js');
const { getDocumentGateConfig } = require('./DocumentGate/DocumentGateConfig.js');
const {
  buildEngineSnapshot,
} = require('./EngineSnapshot.js');
const { commandInvokesTest } = require('./Rules/PlanAcceptanceRules.js');
const { validatePruningReceiptBinding } = require('./Acceptance/AcceptanceHistoryPruning.js');
const { runDocCloseoutLocked: executeDocCloseoutLocked } = require('./DocCloseoutExecution.js');
const {
  acquireCloseoutLock,
  decodePlanContent,
  hashPlanContent,
  readCloseoutReceipt,
  releaseCloseoutLock,
  validateCloseoutReceipt,
} = require('./Acceptance/AcceptanceCloseoutReceipt.js');

async function runDocCloseoutCommand(context, options = {}) {
  const normalizedFile = normalizeRepoRelativePath(options.file, '--file');
  if (normalizedFile.error) return closeoutFailure('failed', 'E_CLOSEOUT_PLAN_PATH', normalizedFile.error);
  if (!String(options.proofRef || '').trim()) {
    return closeoutFailure('unverified', 'E_CLOSEOUT_PROOF_REQUIRED', 'doc closeout 必须显式提供 --proof <proofRef>[,<proofRef>...]。');
  }
  if (options.dryRun === true) return runDocCloseoutLocked(context, options);
  const lock = acquireCloseoutLock({ repoRoot: context.root, targetPlan: normalizedFile.value });
  if (!lock.ok) return closeoutFailure(lock.status || 'failed', lock.code, lock.message);
  let result;
  try {
    result = await runDocCloseoutLocked(context, options);
  } finally {
    const released = releaseCloseoutLock(lock);
    if (!released.ok && result?.ok) {
      result = closeoutFailure('failed', released.code, released.message, {
        receiptId: result.receiptId,
        receiptRef: result.receiptRef,
      });
    }
  }
  return result;
}

async function runDocStageCloseoutCommand(context, options = {}) {
  const normalizedFile = normalizeRepoRelativePath(options.file, '--file');
  if (normalizedFile.error) return stageCloseoutFailure('failed', 'E_CLOSEOUT_STAGE_PLAN_PATH', normalizedFile.error);
  const file = normalizedFile.value;
  const abs = path.join(context.root, ...file.split('/'));
  if (!fs.existsSync(abs)) return stageCloseoutFailure('failed', 'E_CLOSEOUT_STAGE_PLAN_MISSING', `目标文档不存在：${file}`);
  const beforeBytes = fs.readFileSync(abs);
  let markdown;
  try { markdown = decodePlanContent(beforeBytes); }
  catch { return stageCloseoutFailure('failed', 'E_CLOSEOUT_PLAN_ENCODING', 'Plan 不是可逆 UTF-8 字节序列，拒绝验证 closeout。'); }
  if (readFrontMatterValue(markdown, 'template') !== 'PlanV1') {
    return stageCloseoutFailure('failed', 'E_CLOSEOUT_STAGE_NOT_PLAN', `doc stage-closeout 仅支持 PlanV1：${file}`);
  }
  const evidence = findLatestCloseoutEvidence(markdown);
  if (!evidence) {
    return stageCloseoutFailure('failed', 'E_CLOSEOUT_STAGE_RECEIPT_MISSING', '目标 Plan 未包含 CloseoutReceiptV1 closeout 记录；请先运行 doc closeout。');
  }
  const loaded = readCloseoutReceipt({ repoRoot: context.root, receiptRef: evidence.receiptRef || '' });
  if (!loaded.ok) {
    return stageCloseoutFailure('failed', 'E_CLOSEOUT_STAGE_RECEIPT_READ', `无法读取 closeout receipt：${loaded.code || 'unknown'}。`, {
      receiptRef: evidence.receiptRef || '',
    });
  }
  const receipt = loaded.receipt;
  const currentPlanHash = hashPlanContent(beforeBytes);
  if (receipt.targetPlan !== file || receipt.planAfterHash !== currentPlanHash) {
    return stageCloseoutFailure('failed', 'E_CLOSEOUT_STAGE_PLAN_DRIFT', '当前 Plan 已偏离 closeout receipt；请重新生成 acceptance proof 并运行 doc closeout --replace-stale。', {
      receiptRef: receipt.receiptRef,
      receiptId: receipt.receiptId,
      targetPlan: receipt.targetPlan,
    });
  }
  const authorizedDelta = validateStageCloseoutDelta(context, file, receipt);
  if (!authorizedDelta.ok) {
    return stageCloseoutFailure('failed', authorizedDelta.code, authorizedDelta.message, {
      receiptRef: receipt.receiptRef,
      receiptId: receipt.receiptId,
    });
  }
  const allowedPaths = authorizedDelta.paths;
  const docOpProofRef = authorizedDelta.docOpProofRef;
  const allowedSet = new Set(allowedPaths);
  const before = gitCachedNameOnly(context.root);
  if (!before.ok) return stageCloseoutFailure('blocked', before.code, before.message);
  const oldDocOps = before.paths
    .filter((item) => !allowedSet.has(item) && isCloseoutDocOpNoise(context.root, item, file));
  const nonDeletions = gitCachedNonDeletionPaths(context.root);
  if (!nonDeletions.ok) return stageCloseoutFailure('blocked', nonDeletions.code, nonDeletions.message);
  const unsafeDocOps = oldDocOps.filter((item) => nonDeletions.paths.includes(item));
  if (unsafeDocOps.length > 0) {
    return stageCloseoutFailure(
      'failed',
      'E_CLOSEOUT_STAGE_DOCOP_PRESERVATION',
      '暂存区含新增或修改的旧 doc-op；自动撤下会改变 changed-set 或丢失证据，拒绝处理。请先保留并提交这些证据，或在生成 acceptance proof 前稳定暂存基线，再重新运行 acceptance run 与 doc closeout。',
      {
        receiptRef: receipt.receiptRef,
        receiptId: receipt.receiptId,
        allowedPaths,
        blockers: unsafeDocOps,
      },
    );
  }
  const blockers = before.paths.filter((item) => !allowedSet.has(item));
  if (blockers.length > 0) {
    return stageCloseoutFailure('failed', 'E_CLOSEOUT_STAGE_BLOCKED', '暂存区含 closeout allowedDelta 外的真实变更，拒绝自动处理；请先单独提交或取消暂存这些路径。', {
      receiptRef: receipt.receiptRef,
      receiptId: receipt.receiptId,
      allowedPaths,
      blockers,
      suggestedCommand: `aiaudit doc stage-closeout --file ${file}`,
    });
  }
  const docOpValidation = validateStageCloseoutDocOperation(context, file, receipt, docOpProofRef, markdown);
  if (!docOpValidation.ok) {
    return stageCloseoutFailure('failed', docOpValidation.code, docOpValidation.message, {
      receiptRef: receipt.receiptRef,
      receiptId: receipt.receiptId,
    });
  }
  for (const member of docOpValidation.members) {
    const memberReceipt = member.receipt;
    const memberDelta = validateStageCloseoutDelta(context, file, memberReceipt);
    if (!memberDelta.ok || memberDelta.docOpProofRef !== docOpProofRef) {
      return stageCloseoutFailure('failed', 'E_CLOSEOUT_STAGE_RECEIPT_INVALID', memberDelta.message || 'batch receipt 未绑定同一官方 doc-op。', {
        receiptRef: memberReceipt.receiptRef, receiptId: memberReceipt.receiptId, causeCode: memberDelta.code || 'E_CLOSEOUT_STAGE_DELTA',
      });
    }
    const memberValidation = validateCloseoutReceipt({
      repoRoot: context.root, engineRoot: context.engineRoot, entryFile: context.entryFile,
      gateConfig: getDocumentGateConfig(context.config || {}), targetPlan: file, currentPlanHash,
      evidence: member.evidence,
      receipt: memberReceipt,
    });
    if (!memberValidation.ok) {
      return stageCloseoutFailure(memberValidation.status || 'failed', 'E_CLOSEOUT_STAGE_RECEIPT_INVALID',
        `closeout batch receipt 完整复验失败：${memberValidation.message || '凭证不再有效。'}`, {
          receiptRef: memberReceipt.receiptRef, receiptId: memberReceipt.receiptId, causeCode: memberValidation.code || '',
        });
    }
  }
  if (options.dryRun === true) {
    return stageCloseoutSuccess({
      file,
      receipt,
      allowedPaths,
      stagedPaths: allowedPaths,
      unstagedPaths: [],
      dryRun: true,
      beforePaths: before.paths,
    });
  }
  const planAdded = runGit(context.root, ['--literal-pathspecs', 'add', '--', file]);
  if (!planAdded.ok) return stageCloseoutFailure('blocked', planAdded.code, planAdded.message, { allowedPaths });
  const docOpAdded = runGit(context.root, ['--literal-pathspecs', 'add', '-f', '--', docOpProofRef]);
  if (!docOpAdded.ok) return stageCloseoutFailure('blocked', docOpAdded.code, docOpAdded.message, { allowedPaths });
  const after = gitCachedNameOnly(context.root);
  if (!after.ok) return stageCloseoutFailure('blocked', after.code, after.message);
  const remainingBlockers = after.paths.filter((item) => !allowedSet.has(item));
  if (remainingBlockers.length > 0) {
    return stageCloseoutFailure('failed', 'E_CLOSEOUT_STAGE_BLOCKED', '暂存区仍含 closeout allowedDelta 外的路径，无法确认 staged closeout。', {
      receiptRef: receipt.receiptRef,
      receiptId: receipt.receiptId,
      allowedPaths,
      blockers: remainingBlockers,
      suggestedCommand: `aiaudit doc stage-closeout --file ${file}`,
    });
  }
  return stageCloseoutSuccess({
    file,
    receipt,
    allowedPaths,
    stagedPaths: after.paths.filter((item) => allowedSet.has(item)),
    unstagedPaths: [],
    dryRun: false,
    beforePaths: before.paths,
  });
}

async function runDocCloseoutLocked(context, options = {}) {
  return executeDocCloseoutLocked(context, options, {
    normalizeRepoRelativePath, closeoutFailure, successPayload, findSectionBoundsInMarkdown,
    readFrontMatterValue, validateCloseoutFields, buildAcceptanceRecord, buildAcceptanceRecordId,
    removeReceiptEvidenceLine, findReceiptEvidence, findCommandReceiptEvidence,
    upsertAcceptanceRecordsSection, replaceCurrentStatus, resolveDocOpHostRoot, buildCloseoutDocOperation,
  });
}
function validateCloseoutFields(proof) {
  const commandId = String(proof?.commandId || '');
  if (!/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(commandId) || commandId.length > 64) {
    return { ok: false, code: 'E_CLOSEOUT_EVIDENCE_FIELD', message: 'commandId 不是安全语义 ID，拒绝写入 Markdown。' };
  }
  const scope = String(proof?.scope?.semanticId || '');
  if (!scope || scope.length > 256 || /[;\x00-\x1f\x7f]/.test(scope)) {
    return { ok: false, code: 'E_CLOSEOUT_EVIDENCE_FIELD', message: 'scope semanticId 含 Markdown 字段注入字符。' };
  }
  const finishedAt = String(proof?.finishedAt || '');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(finishedAt) || !Number.isFinite(Date.parse(finishedAt))) {
    return { ok: false, code: 'E_CLOSEOUT_EVIDENCE_FIELD', message: 'proof finishedAt 不是安全 UTC 时间戳。' };
  }
  return { ok: true };
}

function buildAcceptanceRecord(receipt, proof, markdown = '', command, repoRoot) {
  const id = buildAcceptanceRecordId(receipt).slice('closeout-'.length);
  const scope = String(proof.scope?.semanticId || '');
  const tests = collectDeclaredCodeTests(markdown, command, repoRoot);
  const testsEvidence = tests.length > 0 ? `; tests=${tests.join(',')}` : '';
  const covers = collectPolicyIds(markdown).slice(0, 2).join(',');
  return `- test/closeout-${id}: pass: verified AcceptanceProofV1; receiptId=${receipt.receiptId}; receiptRef=${receipt.receiptRef}; proofHash=${proof.proofHash}; proofRef=${receipt.proofRef}; commandId=${proof.commandId}; commandSpecHash=${proof.commandSpecHash}; scope=${scope}${testsEvidence}; covers=${covers}; reviewed=proof-verifier; datetime=${receipt.verifiedAt}`;
}

function buildAcceptanceRecordId(receipt) {
  return `closeout-${receipt.receiptId.slice('sha256:'.length, 'sha256:'.length + 16)}`;
}

function collectDeclaredCodeTests(markdown, command, repoRoot) {
  const out = [];
  const seen = new Set();
  for (const line of String(markdown || '').split(/\r?\n/)) {
    if (!/^- feature\/[^:]+:\s*[a-z-]+:/.test(line)) continue;
    const typeMatch = line.match(/(?:^|;)\s*type=([^;]*)/);
    const featureType = String(typeMatch?.[1] || 'code').trim().toLowerCase() || 'code';
    if (featureType !== 'code') continue;
    const match = line.match(/(?:^|;)\s*tests=([^;\n]+)/);
    if (!match) continue;
    for (const rawPath of match[1].split(',')) {
      const testPath = rawPath.trim();
      if (!testPath || seen.has(testPath) || !commandInvokesTest(command, repoRoot, testPath)) continue;
      if (/[;\x00-\x1f\x7f]/.test(testPath)) continue;
      seen.add(testPath);
      out.push(testPath);
    }
  }
  return out;
}

function collectPolicyIds(markdown) {
  const out = [];
  const seen = new Set();
  for (const line of String(markdown || '').split(/\r?\n/)) {
    const match = line.match(/^- (policy\/[a-z][a-z0-9-]{0,63}):/);
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    out.push(match[1]);
  }
  return out;
}

function successPayload(receipt, file, idempotent, dryRun, docOp = {}) {
  return {
    command: 'doc closeout',
    ok: true,
    status: 'passed',
    file,
    dryRun,
    applied: dryRun !== true,
    previewOnly: dryRun === true,
    idempotent,
    receiptId: receipt.receiptId,
    receiptRef: receipt.receiptRef,
    proofHash: receipt.proofHash,
    proofRef: receipt.proofRef,
    commandId: receipt.commandId,
    commandSpecHash: receipt.commandSpecHash,
    planBeforeHash: receipt.planBeforeHash,
    planAfterHash: receipt.planAfterHash,
    opId: docOp.opId || '',
    docOpPath: docOp.docOpPath || receipt.allowedDelta?.docOpProofRef || '',
    replaced: Boolean(docOp.replacement?.receiptRef),
    replacedReceiptId: docOp.replacement?.receiptId || '',
    replacedReceiptRef: docOp.replacement?.receiptRef || '',
    replacedProofHash: docOp.replacement?.proofHash || '',
    staleReasonCode: docOp.replacement?.staleCode || '',
    staleReason: docOp.replacement?.staleMessage || '',
    notAuditDecision: false,
  };
}

function classifyCloseoutFailureCategory(status, code) {
  const normalizedStatus = String(status || '');
  const normalizedCode = String(code || '');
  if (normalizedStatus === 'blocked' || normalizedStatus === 'unverified') return 'governance_blocked';
  if (/^E_ACCEPTANCE_/.test(normalizedCode)) return 'governance_blocked';
  if (/^E_CLOSEOUT_(PROOF_|COMMAND_|EVIDENCE_FIELD|REPLACE_STALE_|LOCK_STORE_NOT_IGNORED|RECEIPT_STORE_NOT_IGNORED)/.test(normalizedCode)) {
    return 'governance_blocked';
  }
  if (normalizedCode === 'E_CLOSEOUT_RECEIPT_FRESHNESS' || normalizedCode === 'E_CLOSEOUT_LOCK_BUSY') return 'governance_blocked';
  return 'environment_error';
}

function closeoutFailure(status, code, message, extra = {}) {
  return {
    command: 'doc closeout',
    ok: false,
    status,
    code,
    message,
    category: classifyCloseoutFailureCategory(status, code),
    notAuditDecision: true,
    ...extra,
  };
}

function stageCloseoutSuccess(input) {
  return {
    command: 'doc stage-closeout',
    ok: true,
    status: 'staged',
    file: input.file,
    dryRun: input.dryRun === true,
    receiptId: input.receipt.receiptId,
    receiptRef: input.receipt.receiptRef,
    allowedPaths: input.allowedPaths,
    stagedPaths: input.stagedPaths,
    unstagedPaths: input.unstagedPaths,
    beforePaths: input.beforePaths,
    message: 'closeout 暂存范围已收敛为 receipt allowedDelta。',
    notAuditDecision: true,
  };
}

function stageCloseoutFailure(status, code, message, extra = {}) {
  return {
    command: 'doc stage-closeout',
    ok: false,
    status,
    code,
    message,
    category: status === 'blocked' ? 'environment_error' : 'governance_blocked',
    notAuditDecision: true,
    ...extra,
  };
}

function buildCloseoutDocOperation(input) {
  const current = String(input.after || '');
  const receipts = Array.isArray(input.receipts) ? input.receipts : [input.receipt];
  const template = readFrontMatterValue(current, 'template') || '';
  const templateHash = input.context.config?._templateBindings?.byId?.[template]?.templateHash || '';
  const op = {
    opId: input.opId,
    operation: 'doc.closeout.apply',
    phase: 'apply',
    file: input.file,
    template,
    templateHash,
    engineSnapshot: buildEngineSnapshot(input.context.engineRoot || path.join(__dirname, '..'), { entryFile: input.context.entryFile || '' }),
    beforeHash: input.planBeforeHash,
    afterHash: input.planAfterHash,
    inputHash: input.proof.proofHash,
    previewHash: '',
    sessionId: '',
    changedRangeHint: 'acceptanceRecords,currentStatus:closeout',
    reason: receipts.length > 1
      ? `doc closeout ${receipts.length} 个 receipt`
      : `doc closeout receipt ${input.receipt.receiptId}`,
    command: {
      subcommand: 'closeout',
      phase: 'apply',
      proofRef: input.receipt.proofRef,
      proofHash: input.receipt.proofHash,
      receiptRef: input.receipt.receiptRef,
      receiptId: input.receipt.receiptId,
      commandId: input.receipt.commandId,
      replaceStale: Boolean(input.replacement?.receiptRef),
      replacedReceiptRef: input.replacement?.receiptRef || '',
      replacedReceiptId: input.replacement?.receiptId || '',
      staleReasonCode: input.replacement?.staleCode || '',
      batch: receipts.length > 1 ? receipts.map((receipt) => ({
        proofRef: receipt.proofRef,
        proofHash: receipt.proofHash,
        receiptRef: receipt.receiptRef,
        receiptId: receipt.receiptId,
        commandId: receipt.commandId,
        replacedReceiptRef: input.replacements?.find((item) => item.commandId === receipt.commandId)?.receiptRef || '',
      })) : undefined,
      additionalProofRefs: receipts.length > 1 ? receipts.slice(1).map((receipt) => receipt.proofRef) : undefined,
      prunedHistory: input.prunedHistory,
    },
    notAuditDecision: true,
    datetime: new Date().toISOString(),
  };
  return buildDocOperationProof(op);
}

function resolveDocOpHostRoot(context = {}) {
  const expected = path.join(context.root || process.cwd(), '.openfsn', 'aiaudit');
  const candidate = String(context.hostRoot || '').trim();
  if (!candidate) return expected;
  const normalized = path.resolve(candidate);
  if (path.basename(normalized) === 'aiaudit' && path.basename(path.dirname(normalized)) === '.openfsn') {
    return normalized;
  }
  return expected;
}

function findReceiptEvidence(markdown, receiptId) {
  const wantedReceiptId = String(receiptId || '').trim();
  if (!wantedReceiptId) return {};
  const section = locateAcceptanceRecordsSection(markdown);
  if (!section) return {};
  for (let index = section.start + 1; index < section.end; index += 1) {
    const line = section.visible[index];
    if (!line.startsWith('- test/')) continue;
    const evidence = parseReceiptEvidenceLine(line);
    if (evidence.receiptId === wantedReceiptId) return evidence;
  }
  return {};
}

function findCommandReceiptEvidence(markdown, commandId, retiredRecordIds = new Set()) {
  const section = locateAcceptanceRecordsSection(markdown);
  if (!section) return null;
  for (let index = section.start + 1; index < section.end; index += 1) {
    const line = section.visible[index];
    if (!line.startsWith('- test/') || !line.includes('receiptId=sha256:')) continue;
    const evidence = parseReceiptEvidenceLine(line);
    const recordId = /^- test\/([^:]+):/.exec(line)?.[1];
    if (evidence.commandId === commandId && !retiredRecordIds.has(recordId)) return evidence;
  }
  return null;
}

function findLatestCloseoutEvidence(markdown) {
  const section = locateAcceptanceRecordsSection(markdown);
  if (!section) return null;
  for (let index = section.start + 1; index < section.end; index += 1) {
    const line = section.visible[index];
    if (!line.startsWith('- test/') || !line.includes('receiptId=sha256:')) continue;
    const evidence = parseReceiptEvidenceLine(line);
    if (evidence.receiptId && evidence.receiptRef && evidence.proofHash) return evidence;
  }
  return null;
}

function parseReceiptEvidenceLine(line) {
  const evidence = {};
  for (const part of line.split(';').slice(1)) {
    const match = part.trim().match(/^([A-Za-z][A-Za-z0-9_-]*)=(.+)$/);
    if (match) evidence[match[1]] = match[2].trim();
  }
  evidence.line = line;
  return evidence;
}

function removeReceiptEvidenceLine(markdown, evidence) {
  const targetLine = String(evidence?.line || '');
  if (!targetLine) return markdown;
  const section = locateAcceptanceRecordsSection(markdown);
  if (!section) return markdown;
  const { lines, visible } = section;
  let targetIndex = -1;
  for (let index = section.start + 1; index < section.end; index += 1) {
    if (visible[index] === targetLine && lines[index].text === targetLine) {
      targetIndex = index;
      break;
    }
  }
  if (targetIndex < 0) return markdown;

  let groupIndex = -1;
  for (let index = section.start + 1; index < targetIndex; index += 1) {
    const heading = visible[index];
    if (!/^###\s+/.test(heading)) continue;
    groupIndex = /^### closeout-batch-[a-f0-9]{16}\s+\[/.test(heading) ? index : -1;
  }

  lines.splice(targetIndex, 1);
  if (groupIndex < 0) return joinMarkdownLines(lines);

  let groupEnd = section.end;
  for (let index = groupIndex + 1; index < section.end; index += 1) {
    if (/^#{1,3}\s+/.test(visible[index])) {
      groupEnd = index;
      break;
    }
  }
  if (targetIndex < groupEnd) groupEnd -= 1;
  if (lines.slice(groupIndex + 1, groupEnd).some(({ text }) => text.trim() !== '')) return joinMarkdownLines(lines);
  lines.splice(groupIndex, groupEnd - groupIndex);
  return joinMarkdownLines(lines);
}

function locateAcceptanceRecordsSection(markdown) {
  const source = String(markdown || '');
  const lines = splitMarkdownLines(source);
  const visible = readMarkdownLinesOutsideFencedCode(source);
  if (visible.length !== lines.length) return null;

  let start = -1;
  for (let index = 0; index < visible.length; index += 1) {
    if (/^##\s+acceptanceRecords(?:\s+\[[^\]]*\])?\s*$/.test(visible[index])) {
      start = index;
      break;
    }
  }
  if (start < 0) return null;

  let end = visible.length;
  for (let index = start + 1; index < visible.length; index += 1) {
    if (/^##\s+/.test(visible[index])) {
      end = index;
      break;
    }
  }
  return { lines, visible, start, end };
}

function splitMarkdownLines(markdown) {
  const source = String(markdown || '');
  const lines = [];
  const separatorPattern = /\r\n|\n|\r/g;
  let start = 0;
  let match;
  while ((match = separatorPattern.exec(source)) !== null) {
    lines.push({ text: source.slice(start, match.index), ending: match[0] });
    start = separatorPattern.lastIndex;
  }
  lines.push({ text: source.slice(start), ending: '' });
  return lines;
}

function joinMarkdownLines(lines) {
  return lines.map(({ text, ending }) => `${text}${ending}`).join('');
}

function detectLineEnding(markdown) {
  const match = String(markdown || '').match(/\r\n|\n|\r/);
  return match ? match[0] : '\n';
}

function detectInsertionLineEnding(markdown, offset) {
  const source = String(markdown || '');
  const after = source.slice(offset).match(/\r\n|\n|\r/);
  if (after) return after[0];
  const before = source.slice(0, offset).match(/\r\n|\n|\r/g);
  return before?.[before.length - 1] || detectLineEnding(source);
}

function normalizeRepoRelativePath(value, optionName) {
  const raw = String(value || '').trim();
  if (!raw) return { error: `${optionName} 路径不能为空。` };
  const normalized = raw.replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith('/') || path.isAbsolute(raw)) return { error: `${optionName} 路径须为仓库相对路径：${raw}` };
  if (normalized.split('/').some((part) => !part || part === '.' || part === '..')) return { error: `${optionName} 路径不得包含空段、. 或 ..：${raw}` };
  return { value: normalized };
}

function validateStageCloseoutDelta(context, file, receipt) {
  const delta = receipt?.allowedDelta;
  const docOpProofRef = String(delta?.docOpProofRef || '');
  const normalizedRef = normalizeRepoRelativePath(docOpProofRef, 'allowedDelta.docOpProofRef');
  if (normalizedRef.error || normalizedRef.value !== docOpProofRef) {
    return { ok: false, code: 'E_CLOSEOUT_STAGE_DELTA', message: 'closeout receipt docOpProofRef 不是规范仓库相对路径。' };
  }
  const rawPaths = delta?.allowedPaths;
  if (!Array.isArray(rawPaths) || rawPaths.length !== 2 || rawPaths[0] !== file || rawPaths[1] !== docOpProofRef) {
    return { ok: false, code: 'E_CLOSEOUT_STAGE_DELTA', message: 'closeout receipt allowedDelta 必须且只能绑定目标 Plan 与其 docOpProofRef。' };
  }
  const expectedDirectory = path.resolve(resolveDocOpHostRoot(context), DOC_OP_DIR);
  const relativeDirectory = path.relative(context.root, expectedDirectory);
  if (isPathOutsideRoot(relativeDirectory)) {
    return { ok: false, code: 'E_CLOSEOUT_STAGE_DELTA', message: 'closeout doc-op 目录必须位于当前仓库内。' };
  }
  const expectedDirectoryRef = relativeDirectory.split(path.sep).join('/');
  const absoluteProofPath = path.resolve(context.root, ...docOpProofRef.split('/'));
  if (!sameResolvedPath(path.dirname(absoluteProofPath), expectedDirectory)
    || path.posix.dirname(docOpProofRef) !== expectedDirectoryRef) {
    return { ok: false, code: 'E_CLOSEOUT_STAGE_DELTA', message: 'closeout receipt docOpProofRef 未精确映射到当前仓库的官方 doc-ops 目录。' };
  }
  if (!isDocOpProofReference(docOpProofRef)) {
    return { ok: false, code: 'E_CLOSEOUT_STAGE_DELTA', message: 'closeout receipt docOpProofRef 不是本次 Plan closeout 生成的官方 proof 路径。' };
  }
  return { ok: true, paths: rawPaths, docOpProofRef };
}

function validateStageCloseoutDocOperation(context, file, receipt, docOpProofRef, markdown) {
  const absolutePath = path.resolve(context.root, ...docOpProofRef.split('/'));
  let bytes;
  let operation;
  try {
    const stat = fs.lstatSync(absolutePath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('not-regular-file');
    bytes = fs.readFileSync(absolutePath);
    operation = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { ok: false, code: 'E_CLOSEOUT_STAGE_DOCOP_INVALID', message: 'receipt 绑定的 closeout doc-op 不存在或不是可读普通文件。' };
  }
  let canonical;
  try { canonical = Buffer.from(`${JSON.stringify(buildDocOperationProof(operation), null, 2)}\n`, 'utf8'); }
  catch { return { ok: false, code: 'E_CLOSEOUT_STAGE_DOCOP_INVALID', message: 'receipt 绑定的 closeout doc-op 结构无效。' }; }
  if (!canonical.equals(bytes)) {
    return { ok: false, code: 'E_CLOSEOUT_STAGE_DOCOP_INVALID', message: 'receipt 绑定的 closeout doc-op 原始字节不是规范 proof。' };
  }
  const command = operation.command && typeof operation.command === 'object' ? operation.command : {};
  const pruning = validatePruningReceiptBinding({ repoRoot: context.root, receipt, operation });
  if (!pruning.ok) return pruning;
  const receipts = Array.isArray(command.batch) ? command.batch : [command];
  const matches = (item, other) => item && ['receiptId', 'receiptRef', 'proofRef', 'proofHash', 'commandId'].every((key) => item[key] === other[key]);
  const section = locateAcceptanceRecordsSection(markdown);
  if (!section) return { ok: false, code: 'E_CLOSEOUT_STAGE_DOCOP_INVALID', message: '目标 Plan 缺少可验证的 receipt evidence 区段。' };
  const members = [];
  for (const line of section.visible.slice(section.start + 1, section.end)) {
    if (!line.startsWith('- test/') || !line.includes('receiptId=sha256:')) continue;
    const evidence = parseReceiptEvidenceLine(line);
    const loaded = evidence.receiptId === receipt.receiptId
      ? { ok: true, receipt }
      : readCloseoutReceipt({ repoRoot: context.root, receiptRef: evidence.receiptRef });
    if (!loaded.ok) return { ok: false, code: 'E_CLOSEOUT_STAGE_DOCOP_INVALID', message: 'Plan evidence 绑定的 closeout receipt 不可读取。' };
    if (loaded.receipt.allowedDelta?.docOpProofRef !== docOpProofRef) continue;
    if (!validatePruningReceiptBinding({ repoRoot: context.root, receipt: loaded.receipt, operation }).ok) {
      return { ok: false, code: 'E_CLOSEOUT_STAGE_DOCOP_INVALID', message: '批次 receipt 的历史清理材料不完整或不一致。' };
    }
    if (!matches(evidence, loaded.receipt)) return { ok: false, code: 'E_CLOSEOUT_STAGE_DOCOP_INVALID', message: 'Plan evidence 与 closeout receipt 身份不匹配。' };
    members.push({ evidence, receipt: loaded.receipt });
  }
  const bindsReceipt = receipts.some((item) => matches(item, receipt));
  const bindsRoot = !Array.isArray(command.batch) || receipts.some((item) => matches(item, command));
  if (
    operation.opId !== path.posix.basename(docOpProofRef, '.json') ||
    operation.operation !== 'doc.closeout.apply' || operation.phase !== 'apply' ||
    operation.file !== file || operation.beforeHash !== receipt.planBeforeHash ||
    operation.afterHash !== receipt.planAfterHash || command.subcommand !== 'closeout' ||
    !bindsReceipt || !bindsRoot || members.length !== receipts.length ||
    new Set(receipts.map((item) => item?.receiptId)).size !== receipts.length ||
    members.some(({ receipt: member }) => !receipts.some((item) => matches(item, member)))
  ) {
    return { ok: false, code: 'E_CLOSEOUT_STAGE_DOCOP_INVALID', message: 'receipt 绑定的 doc-op 与 Plan 中同 docOpProofRef 的完整 receipt 集合不匹配。' };
  }
  return { ok: true, members };
}

function isPathOutsideRoot(relativePath) {
  return path.isAbsolute(relativePath) || relativePath === '..' || relativePath.startsWith(`..${path.sep}`);
}

function sameResolvedPath(left, right) {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function isCloseoutDocOpNoise(root, candidate, file) {
  const normalized = String(candidate || '');
  if (!isDocOpProofReference(normalized)) return false;
  const read = require('./DocTransactionRecovery.js').readStableTarget(path.resolve(root, normalized), root, 1024 * 1024);
  if (!read.ok) return false;
  try { return JSON.parse(read.bytes.toString('utf8')).file === file; } catch { return false; }
}

function gitCachedNameOnly(repoRoot) {
  const result = runGit(repoRoot, ['diff', '--cached', '--name-only', '-z'], { encoding: 'buffer' });
  if (!result.ok) return result;
  return parseGitPathList(result.stdout, 'Git staged path list');
}

function gitCachedNonDeletionPaths(repoRoot) {
  const result = runGit(repoRoot, ['diff', '--cached', '--diff-filter=ACMRTUXB', '--name-only', '-z'], { encoding: 'buffer' });
  if (!result.ok) return result;
  return parseGitPathList(result.stdout, 'Git staged non-deletion path list');
}

function runGit(repoRoot, args, options = {}) {
  const binaryStdout = options.encoding === 'buffer';
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: binaryStdout ? null : 'utf8', shell: false });
  if ((result.status ?? 1) !== 0) {
    return {
      ok: false,
      code: 'E_CLOSEOUT_STAGE_GIT',
      message: `git ${args.join(' ')} 失败。`,
      stdout: result.stdout || '',
      stderr: Buffer.isBuffer(result.stderr) ? result.stderr.toString('utf8') : result.stderr || '',
    };
  }
  return { ok: true, stdout: result.stdout || (binaryStdout ? Buffer.alloc(0) : '') };
}

function parseGitPathList(output, scope) {
  try {
    const paths = splitNul(output);
    assertGitPathsRepresentable(paths.map((file) => ({ path: file })), scope);
    return { ok: true, paths };
  } catch (error) {
    return { ok: false, code: 'E_CLOSEOUT_STAGE_GIT', message: `${scope}解析失败：${error?.message || error}` };
  }
}

function readFrontMatterValue(markdown, key) {
  const match = new RegExp(`^${escapeRegExp(key)}:\\s*"?([^"\\n]+)"?\\s*$`, 'm').exec(markdown);
  return match ? match[1].trim() : '';
}

function upsertAcceptanceRecordsSection(markdown, records, maxLength) {
  if (!Array.isArray(records) || records.length === 0 || !Number.isInteger(maxLength) || maxLength < 1) return '';
  const seen = new Set();
  for (const item of records) {
    if (!item || typeof item.record !== 'string' || !item.record.trim() || typeof item.receiptId !== 'string' || seen.has(item.receiptId)) return '';
    seen.add(item.receiptId);
  }
  const groups = [];
  let group = [];
  let groupLength = 0;
  for (const item of records) {
    const length = [...item.record].length;
    if (length > maxLength) return '';
    if (group.length > 0 && groupLength + 1 + length > maxLength) {
      groups.push(group);
      group = [];
      groupLength = 0;
    }
    group.push(item);
    groupLength += (group.length > 1 ? 1 : 0) + length;
  }
  if (group.length > 0) groups.push(group);

  const bounds = findSectionBoundsInMarkdown(markdown, 'acceptanceRecords');
  const lineEnding = detectLineEnding(markdown);
  const groupedRecords = groups.map((items) => {
    const id = buildAcceptanceRecordId({ receiptId: items[0].receiptId }).slice('closeout-'.length);
    if (!id) return '';
    return `### closeout-batch-${id} [本批验收记录]${lineEnding}${lineEnding}${items.map((item) => item.record.trim()).join(lineEnding)}`;
  });
  if (groupedRecords.some((item) => !item)) return '';

  if (!bounds) {
    const currentStatus = findSectionBoundsInMarkdown(markdown, 'currentStatus');
    if (!currentStatus) return '';
    const section = [
      '## acceptanceRecords [验收记录]',
      `> ${PLAN_GUIDANCE.acceptanceRecords}`,
      '',
      groupedRecords.join(`${lineEnding}${lineEnding}`),
      '',
    ].join(lineEnding);
    return `${markdown.slice(0, currentStatus.headingOffset)}${section}${lineEnding}${markdown.slice(currentStatus.headingOffset)}`;
  }

  const insertAt = findInsertOffsetAfterGuidance(markdown, bounds.bodyStart, bounds.end);
  const oldBody = markdown.slice(insertAt, bounds.end);
  let firstSubsectionOffset = -1;
  let offset = 0;
  for (const line of oldBody.split(/(?<=\n)/)) {
    if (/^###\s+/.test(line.replace(/\r?\n$/, ''))) {
      firstSubsectionOffset = offset;
      break;
    }
    offset += line.length;
  }
  const oldLead = firstSubsectionOffset < 0 ? oldBody : oldBody.slice(0, firstSubsectionOffset);
  const oldSubsections = firstSubsectionOffset < 0 ? '' : oldBody.slice(firstSubsectionOffset);
  const hasOldLead = oldLead.split(/\r?\n/).some((line) => line.trim() !== '');
  const headingIds = new Set(readMarkdownLinesOutsideFencedCode(markdown)
    .map((line) => /^ {0,3}#{1,6}\s+(\S+)/.exec(line)?.[1]).filter(Boolean));
  let priorHeadingId = 'previous-acceptance-records';
  for (let suffix = 2; headingIds.has(priorHeadingId); suffix += 1) {
    priorHeadingId = `previous-acceptance-records-${suffix}`;
  }
  const priorBody = hasOldLead
    ? `### ${priorHeadingId} [先前验收记录]${lineEnding}${lineEnding}${oldLead}${oldSubsections}`
    : oldBody;
  const replacement = `${groupedRecords.join(`${lineEnding}${lineEnding}`)}${lineEnding}${lineEnding}${priorBody}`;
  return `${markdown.slice(0, insertAt)}${replacement}${markdown.slice(bounds.end)}`;
}

function replaceCurrentStatus(markdown, status) {
  let next = markdown;
  next = replaceStatusSubsection(next, 'stage', status.stage);
  next = replaceStatusSubsection(next, 'currentGoal', status.currentGoal);
  next = replaceStatusSubsection(next, 'progressSummary', status.progressSummary);
  return next;
}

function replaceStatusSubsection(markdown, subsectionId, body) {
  const entries = splitMarkdownLines(markdown);
  const lines = entries.map(({ text }) => text);
  const currentStatus = lines.findIndex((line) => /^## currentStatus(?:\s|$)/.test(line));
  if (currentStatus < 0) return '';
  const heading = lines.findIndex((line, index) => index > currentStatus && new RegExp(`^### ${escapeRegExp(subsectionId)}(?:\\s|$)`).test(line));
  if (heading < 0) return '';
  let end = heading + 1;
  while (end < lines.length && !/^#{1,3}\s+/.test(lines[end])) end += 1;
  let prefixEnd = heading + 1;
  while (prefixEnd < end && lines[prefixEnd].trim() === '') prefixEnd += 1;
  while (prefixEnd < end && lines[prefixEnd].trim().startsWith('>')) prefixEnd += 1;
  while (prefixEnd < end && lines[prefixEnd].trim() === '') prefixEnd += 1;
  const bodyEnding = entries[prefixEnd]?.ending || entries[heading]?.ending || detectLineEnding(markdown);
  const blankEnding = entries[Math.max(prefixEnd, end - 1)]?.ending || bodyEnding;
  entries.splice(prefixEnd, end - prefixEnd, { text: String(body).trim(), ending: bodyEnding }, { text: '', ending: blankEnding });
  return joinMarkdownLines(entries);
}

function replaceSubsectionBody(markdown, parentId, subsectionId, body) {
  const parent = findSectionBoundsInMarkdown(markdown, parentId, 2);
  if (!parent) return '';
  const sub = findSectionBoundsInMarkdown(markdown.slice(parent.bodyStart, parent.end), subsectionId, 3);
  if (!sub) return '';
  const absoluteBodyStart = parent.bodyStart + sub.bodyStart;
  const end = parent.bodyStart + sub.end;
  const start = findInsertOffsetAfterGuidance(markdown, absoluteBodyStart, end);
  const suffix = markdown.slice(end).startsWith('\n') ? '' : '\n';
  return `${markdown.slice(0, start)}${String(body).trim()}\n${suffix}${markdown.slice(end)}`;
}

function findSectionBoundsInMarkdown(markdown, sectionId, level = 2) {
  const lines = String(markdown || '').split(/\n/);
  const prefix = `${'#'.repeat(level)} `;
  let headingLine = lines.findIndex((line) => line.startsWith(prefix) && normalizeHeadingId(line.slice(prefix.length)) === sectionId);
  if (headingLine < 0) return null;
  let endLine = lines.length;
  for (let i = headingLine + 1; i < lines.length; i += 1) {
    const match = lines[i].match(/^#+/);
    if (/^#{1,3}\s+/.test(lines[i]) && match && match[0].length <= level) { endLine = i; break; }
  }
  const offsets = lineOffsets(markdown, lines);
  return { headingOffset: offsets[headingLine] ?? 0, bodyStart: offsets[Math.min(headingLine + 1, lines.length)] ?? markdown.length, end: offsets[endLine] ?? markdown.length };
}

function lineOffsets(markdown, lines) { const offsets = []; let offset = 0; for (const line of lines) { offsets.push(offset); offset += line.length + 1; } offsets.push(String(markdown).length); return offsets; }
function findInsertOffsetAfterGuidance(markdown, bodyStart, sectionEnd) { const lines = markdown.slice(bodyStart, sectionEnd).split(/\n/); let offset = bodyStart; let index = 0; while (index < lines.length && offset < sectionEnd && lines[index].trim() === '') { offset = Math.min(sectionEnd, offset + lines[index].length + 1); index += 1; } if (index < lines.length && offset < sectionEnd && lines[index].trim().startsWith('>')) { offset = Math.min(sectionEnd, offset + lines[index].length + 1); index += 1; while (index < lines.length && offset < sectionEnd && lines[index].trim() === '') { offset = Math.min(sectionEnd, offset + lines[index].length + 1); index += 1; } } return offset; }
function normalizeHeadingId(text) { const raw = String(text || '').trim(); const index = raw.indexOf(' ['); return index >= 0 ? raw.slice(0, index).trim() : raw; }
function escapeRegExp(value) { return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

module.exports = { runDocCloseoutCommand, runDocStageCloseoutCommand };
