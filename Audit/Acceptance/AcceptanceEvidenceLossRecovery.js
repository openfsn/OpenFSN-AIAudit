// @aiep acceptance-evidence-loss-recovery-plan#feature/recovery
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { buildDocOperationProof, hashRawDocumentContent } = require('../DocOperationProof.js');
const { parseStrictJson } = require('../DocMigrationOrigin.js');
const { safePath, stableStringify, readSafeRetirementBytes, failure, isValidRetirementReason } = require('./AcceptanceRetirementReceipt.js');
const { readCloseoutReceipt, validateCloseoutReceiptHistory, decodePlanContent } = require('./AcceptanceCloseoutReceipt.js');
const { readAcceptanceProof } = require('./AcceptanceProofStore.js');
const { computeContentSnapshotHash } = require('./AcceptanceProofFreshness.js');
const { validatePruningReceiptBinding } = require('./AcceptanceHistoryPruning.js');

const OP = /^\.openfsn\/aiaudit\/doc-ops\/(docop_[A-Za-z0-9_-]+)\.json$/;
const RECEIPT = /^\.openfsn\/aiaudit\/TrustLoop\/AcceptanceCloseoutReceipts\/([a-f0-9]{64})\.json$/;
const PROOF = /^\.openfsn\/aiaudit\/TrustLoop\/AcceptanceProofs\/([a-f0-9]{64})\.json$/;
const HASH = /^sha256:[a-f0-9]{64}$/;
const bad = (message) => failure('E_ACCEPTANCE_RECOVERY_INVALID', message);

function git(root, args, input) {
  return spawnSync('git', ['--no-replace-objects', '--literal-pathspecs', ...args], {
    cwd: root, input, shell: false, timeout: 30000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  });
}

// 只有所有父目录稳定存在，且两次检查均为叶节点 ENOENT，才认定原件缺失。
function readEvidenceState(root, ref) {
  if (!safePath(ref)) return bad('证据路径不安全。');
  try {
    let current = fs.realpathSync(root);
    const parents = [];
    for (const segment of ref.split('/').slice(0, -1)) {
      current = path.join(current, segment);
      const stat = fs.lstatSync(current, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(current) !== current) return bad('证据父目录不是稳定的仓内普通目录。');
      parents.push({ path: current, stat });
    }
    const parentsStable = () => parents.every(parent => {
      const stat = fs.lstatSync(parent.path, { bigint: true });
      return stat.isDirectory() && !stat.isSymbolicLink() && stat.dev === parent.stat.dev && stat.ino === parent.stat.ino
        && fs.realpathSync(parent.path) === parent.path;
    });
    const target = path.join(current, ref.split('/').at(-1));
    try { fs.lstatSync(target); } catch (error) {
      if (error.code !== 'ENOENT') return bad('证据叶节点不可检查。');
      try { fs.lstatSync(target); return bad('证据叶节点检查期间发生变化。'); }
      catch (again) { return again.code === 'ENOENT' && parentsStable() ? { ok: true, present: false, rawHash: null } : bad('证据叶节点状态不稳定。'); }
    }
    const loaded = readSafeRetirementBytes(root, ref);
    return loaded.ok && parentsStable() ? { ok: true, present: true, rawHash: loaded.rawHash } : bad('证据读取失败或父目录发生变化。');
  } catch { return bad('证据目录缺失、越界或无法安全读取。'); }
}

function gitBlob(root, revision, ref) {
  if (!safePath(ref) || !/^[a-f0-9]{40,64}$/.test(revision)) return null;
  const listing = git(root, ['ls-tree', '-z', revision, '--', ref]);
  if (listing.status !== 0) return null;
  const match = /^100644 blob ([a-f0-9]{40,64})\t([^\0]+)\0$/.exec(listing.stdout.toString('utf8'));
  if (!match || match[2] !== ref) return null;
  const blob = git(root, ['cat-file', 'blob', match[1]]);
  return blob.status === 0 ? { bytes: blob.stdout, oid: match[1] } : null;
}

function gitBlobs(root, revision, refs) {
  const unique = [...new Set(refs)];
  if (!/^[a-f0-9]{40,64}$/.test(revision) || unique.some((ref) => !safePath(ref))) return null;
  const listing = git(root, ['ls-tree', '-z', revision, '--', ...unique]);
  if (listing.status !== 0) return null;
  const records = listing.stdout.toString('utf8').split('\0');
  if (records.pop() !== '') return null;
  const entries = new Map();
  for (const record of records) {
    const match = /^100644 blob ([a-f0-9]{40,64})\t([^\0]+)$/.exec(record);
    if (!match || !unique.includes(match[2]) || entries.has(match[2])) return null;
    entries.set(match[2], { oid: match[1] });
  }
  if (entries.size !== unique.length) return null;
  const oids = [...new Set([...entries.values()].map((entry) => entry.oid))];
  const blobs = new Map();
  for (let offset = 0; offset < oids.length; offset += 7) {
    const batch = oids.slice(offset, offset + 7);
    const result = git(root, ['cat-file', '--batch'], Buffer.from(`${batch.join('\n')}\n`));
    if (result.status !== 0) return null;
    let cursor = 0;
    for (const oid of batch) {
      const end = result.stdout.indexOf(10, cursor);
      if (end < cursor || end - cursor > 96) return null;
      const header = /^([a-f0-9]{40}|[a-f0-9]{64}) blob (0|[1-9][0-9]*)$/.exec(result.stdout.subarray(cursor, end).toString('utf8'));
      if (!header || header[1] !== oid) return null;
      const size = Number(header[2]);
      if (!Number.isSafeInteger(size) || size > 1024 * 1024 || end + 1 + size >= result.stdout.length
        || result.stdout[end + 1 + size] !== 10) return null;
      blobs.set(oid, result.stdout.subarray(end + 1, end + 1 + size));
      cursor = end + 2 + size;
    }
    if (cursor !== result.stdout.length) return null;
  }
  for (const entry of entries.values()) entry.bytes = blobs.get(entry.oid);
  return entries;
}

function indexMatches(root, ref, oid) {
  const index = git(root, ['ls-files', '--stage', '-z', '--', ref]);
  return index.status === 0 && index.stdout.toString('utf8') === `100644 ${oid} 0\t${ref}\0`;
}

function anchorFile(root, head, ref, requireIndex = true) {
  const blob = gitBlob(root, head, ref);
  const live = readSafeRetirementBytes(root, ref);
  if (!blob || !live.ok || !live.bytes.equals(blob.bytes) || (requireIndex && !indexMatches(root, ref, blob.oid))) return bad('目标或旧 doc-op 必须与 Git 基线及对应 index 字节一致。');
  return { ok: true, ...live };
}

function requireUnrecoverableEvidence(root, ref, indexKnownEmpty = false) {
  if (!indexKnownEmpty) {
    const index = git(root, ['ls-files', '--stage', '-z', '--', ref]);
    if (index.status !== 0) return bad('无法核查原件 Git index。');
    if (index.stdout.length) return bad('缺失原件在 Git index 中有可恢复版本，请先恢复原件。');
  }
  const history = git(root, ['log', '--all', 'HEAD', '--full-history', '--format=%H', '-1', '--', ref]);
  if (history.status !== 0) return bad('无法核查原件 Git 历史。');
  if (history.stdout.length) return bad('缺失原件存在 Git 可恢复版本，请先恢复原件。');
  return { ok: true };
}

function hasKeys(value, keys) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === keys);
}

function validateRecordedRecovery(recovery) {
  if (!hasKeys(recovery, 'baseHead,configState,manifestRawHash,manifestRef,members,observed,planAfterHash,planBeforeHash,reason')
    || !safePath(recovery.manifestRef) || !recovery.manifestRef.endsWith('.json') || !HASH.test(recovery.manifestRawHash || '')
    || !HASH.test(recovery.planBeforeHash || '') || !HASH.test(recovery.planAfterHash || '')
    || !hasKeys(recovery.configState, 'mergedHash,rawFiles') || !HASH.test(recovery.configState.mergedHash || '')
    || !Array.isArray(recovery.configState.rawFiles) || recovery.configState.rawFiles.length > 1
    || recovery.configState.rawFiles.some((entry) => !hasKeys(entry, 'rawHash,ref') || !safePath(entry.ref) || !HASH.test(entry.rawHash || ''))
    || !Array.isArray(recovery.observed) || !recovery.observed.length || recovery.observed.length > 4096) return null;
  const observed = new Map();
  const edges = new Set();
  const isState = (entry) => hasKeys(entry, 'present,rawHash') && typeof entry.present === 'boolean'
    && (entry.present ? HASH.test(entry.rawHash || '') : entry.rawHash === null);
  for (const edge of recovery.observed) {
    if (!hasKeys(edge, 'members,rawHash,ref') || !OP.test(edge.ref || '') || !HASH.test(edge.rawHash || '')
      || edges.has(edge.ref) || !Array.isArray(edge.members) || !edge.members.length || edge.members.length > 16) return null;
    edges.add(edge.ref);
    for (const item of edge.members) {
      if (!hasKeys(item, 'commandId,docOpRef,proof,proofRef,receipt,receiptRef') || item.docOpRef !== edge.ref
        || !RECEIPT.test(item.receiptRef || '') || !PROOF.test(item.proofRef || '') || typeof item.commandId !== 'string'
        || !isState(item.receipt) || !isState(item.proof) || observed.has(memberKey(item))) return null;
      observed.set(memberKey(item), { rawHash: edge.rawHash, receipt: item.receipt, proof: item.proof });
    }
  }
  return observed;
}

function recoveryIsCommitted(root, ref, op) {
  const head = git(root, ['rev-parse', '--verify', 'HEAD']);
  const revision = head.stdout?.toString('utf8').trim();
  if (head.status !== 0) return false;
  const anchored = anchorFile(root, revision, ref);
  const canonical = Buffer.from(`${JSON.stringify(buildDocOperationProof(op), null, 2)}\n`, 'utf8');
  return anchored.ok && anchored.bytes.equals(canonical);
}

function memberKey(member) {
  return [member.docOpRef, member.commandId, member.receiptRef, member.proofRef].join('\0');
}

function validateOldOperation(op, ref, file) {
  const command = op?.command;
  const batch = Array.isArray(command?.batch) ? command.batch : null;
  const members = batch || [command];
  if (!OP.test(ref) || (Object.hasOwn(op, 'proofVersion') && op.proofVersion !== 1)
    || op?.opId !== OP.exec(ref)[1] || op.file !== file || op.operation !== 'doc.closeout.apply'
    || op.phase !== 'apply' || op.sessionId !== '' || op.notAuditDecision !== true || command?.subcommand !== 'closeout'
    || command.phase !== 'apply' || !HASH.test(op.beforeHash || '') || !HASH.test(op.afterHash || '')
    || members.length < (batch ? 2 : 1) || members.length > 16
    || ['commandId', 'receiptRef', 'proofRef'].some(key => new Set(members.map(item => item?.[key])).size !== members.length)
    || (batch ? !Array.isArray(command.additionalProofRefs) || stableStringify(command.additionalProofRefs) !== stableStringify(batch.slice(1).map(item => item.proofRef))
      : command.additionalProofRefs !== undefined && (!Array.isArray(command.additionalProofRefs) || command.additionalProofRefs.length !== 0))
    || ['commandId', 'receiptRef', 'receiptId', 'proofRef', 'proofHash'].some(key => command[key] !== members[0]?.[key])
    || op.inputHash !== members[0]?.proofHash) return bad('旧 closeout doc-op 身份或批次合同不匹配。');
  for (const member of members) {
    const receipt = RECEIPT.exec(member?.receiptRef || '');
    const proof = PROOF.exec(member?.proofRef || '');
    if (!receipt || !proof || member.receiptId !== `sha256:${receipt[1]}` || member.proofHash !== `sha256:${proof[1]}`
      || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(member.commandId || '')) return bad('旧成员身份与引用不一致。');
  }
  return { ok: true, members };
}

function verifyMember(context, file, op, ref, member) {
  const receiptState = readEvidenceState(context.root, member.receiptRef);
  const proofState = readEvidenceState(context.root, member.proofRef);
  if (!receiptState.ok) return receiptState;
  if (!proofState.ok) return proofState;
  let receipt;
  if (receiptState.present) {
    const result = readCloseoutReceipt({ repoRoot: context.root, receiptRef: member.receiptRef });
    if (!result.ok || result.rawHash !== receiptState.rawHash) return bad('现存 receipt 无法安全验证。');
    receipt = result.receipt;
    if (receipt.receiptId !== member.receiptId || receipt.proofRef !== member.proofRef || receipt.proofHash !== member.proofHash
      || receipt.commandId !== member.commandId || receipt.targetPlan !== file || receipt.planBeforeHash !== op.beforeHash
      || receipt.planAfterHash !== op.afterHash || receipt.allowedDelta?.docOpProofRef !== ref
      || (receipt.allowedDelta?.environment?.schemaVersion === 3 && receipt.allowedDelta.docOpRawHash !== hashRawDocumentContent(readSafeRetirementBytes(context.root, ref).bytes))) return bad('现存 receipt 与旧边错绑。');
    if (!proofState.present) return bad('现存 receipt 缺少验证其原始验收的 proof，须保留并恢复原 proof 后校验。');
    const delta = receipt.allowedDelta;
    const environment = delta?.environment;
    if (receipt.status !== 'passed' || receipt.fresh !== 'verified' || delta?.schemaVersion !== 1 || delta.targetPlan !== file
      || !Array.isArray(delta.sections) || !delta.sections.includes('acceptanceRecords') || !delta.sections.includes('currentStatus')
      || !environment || ![1, 2, 3].includes(environment.schemaVersion) || environment.allowedPath !== file
      || !HASH.test(environment.snapshotHash || '') || computeContentSnapshotHash(environment) !== environment.snapshotHash
      || (environment.schemaVersion === 3 && (delta.docOpProofRef !== ref || !HASH.test(delta.proofRawHash || '')
        || !Array.isArray(delta.allowedPaths) || delta.allowedPaths.length !== 2 || delta.allowedPaths[0] !== file || delta.allowedPaths[1] !== ref))) return bad('现存 receipt 的可独立验证 delta 结构不合法。');
  }
  if (proofState.present) {
    const result = readAcceptanceProof({ repoRoot: context.root, proofRef: member.proofRef });
    const proofBytes = readSafeRetirementBytes(context.root, member.proofRef);
    if (!result.ok || result.rawHash !== proofState.rawHash || result.proof.commandId !== member.commandId
      || !proofBytes.ok || proofBytes.rawHash !== result.rawHash || proofBytes.text !== stableStringify(result.proof)
      || ['proofRef', 'persistStatus', 'directorySync'].some((field) => Object.hasOwn(result.proof, field))
      || result.proof.ok !== true || result.proof.status !== 'passed' || result.proof.exitCode !== 0
      || !Array.isArray(result.proof.freshness?.scopeFiles?.entries)
      || !result.proof.freshness.scopeFiles.entries.some(entry => entry.path === file && entry.exists === true && entry.sha256 === op.beforeHash)) return bad('现存 proof 原始字节、结果、命令或 Plan 作用域不匹配。');
    if (receipt && (result.proof.commandSpecHash !== receipt.commandSpecHash || result.proof.finishedAt !== receipt.verifiedAt
      || stableStringify(result.proof.scope) !== stableStringify(receipt.scope))) return bad('现存原件相互错绑。');
  }
  if (receipt && proofState.present) {
    const evidence = { ...member, commandSpecHash: receipt.commandSpecHash, scope: receipt.scope?.semanticId };
    const history = validateCloseoutReceiptHistory({ repoRoot: context.root, targetPlan: file, evidence, receipt });
    if (!history.ok) return history;
    const pruning = validatePruningReceiptBinding({ repoRoot: context.root, receipt, operation: op });
    if (!pruning.ok) return pruning;
  }
  return { ok: true, receipt: { present: receiptState.present, rawHash: receiptState.rawHash }, proof: { present: proofState.present, rawHash: proofState.rawHash } };
}

function materializeRecovery(recovery, beforeSnapshot) {
  const lines = beforeSnapshot.split('\n');
  for (const member of recovery.members) {
    if (member.originalRecord === null && member.marker === null) continue;
    const matches = lines.map((line, index) => line === member.originalRecord ? index : -1).filter(index => index >= 0);
    if (matches.length !== 1 || typeof member.marker !== 'string') return null;
    lines[matches[0]] = member.marker;
  }
  return lines.join('\n');
}

function recoveryIdentity(recovery) {
  const intent = { ...recovery, members: recovery.members.map(({ marker, ...member }) => member) };
  delete intent.planAfterHash;
  return `docop_${hashRawDocumentContent(stableStringify(intent)).slice(7)}`;
}

function recoveryPreviewHash(recovery) {
  return hashRawDocumentContent(stableStringify(recovery));
}

function markerFromOriginal(original, member, opId) {
  if (typeof original !== 'string') return null;
  const line = original.replace(/\r$/, '');
  const match = /^- test\/([a-z][a-z0-9-]{0,63}): (?:pending|pass|fail|blocked): ([^\r\n]+)$/.exec(line);
  if (!match) return null;
  const fields = {};
  for (const part of match[2].split(';').slice(1)) {
    const field = /^\s*([A-Za-z][A-Za-z0-9_-]*)=(.+)$/.exec(part);
    if (!field) continue;
    if (Object.hasOwn(fields, field[1])) return null;
    fields[field[1]] = field[2].trim();
  }
  if (fields.receiptRef !== member.receiptRef || fields.proofRef !== member.proofRef || fields.commandId !== member.commandId
    || fields.receiptId !== `sha256:${RECEIPT.exec(member.receiptRef)?.[1]}`
    || fields.proofHash !== `sha256:${PROOF.exec(member.proofRef)?.[1]}`
    || match[1] !== `closeout-${RECEIPT.exec(member.receiptRef)?.[1]?.slice(0, 16)}`
    || !fields.covers || !fields.reviewed || !fields.datetime) return null;
  const marker = `- test/${match[1]}: blocked: 历史验收原件缺失，需重新验收; commandId=${fields.commandId}; covers=${fields.covers}; reviewed=${fields.reviewed}; lossRecoveryOp=${opId}; datetime=${fields.datetime}`;
  return marker + (original.endsWith('\r') ? '\r' : '');
}

function validateRecordEvidence(context, member, original) {
  if (original === null) return { ok: true };
  const fields = {};
  for (const part of original.split(';').slice(1)) {
    const field = /^\s*([A-Za-z][A-Za-z0-9_-]*)=(.+)$/.exec(part.trim());
    if (field) fields[field[1]] = field[2].trim();
  }
  if (!HASH.test(fields.commandSpecHash || '') || !fields.scope) return bad('原记录缺少命令规格或作用域。');
  if (member.receipt.present) {
    const loaded = readCloseoutReceipt({ repoRoot: context.root, receiptRef: member.receiptRef });
    if (!loaded.ok || loaded.receipt.commandSpecHash !== fields.commandSpecHash || loaded.receipt.scope?.semanticId !== fields.scope) return bad('现存 receipt 与原记录规格或作用域不一致。');
  }
  if (member.proof.present) {
    const loaded = readAcceptanceProof({ repoRoot: context.root, proofRef: member.proofRef });
    if (!loaded.ok || loaded.proof.commandSpecHash !== fields.commandSpecHash || loaded.proof.scope?.semanticId !== fields.scope) return bad('现存 proof 与原记录规格或作用域不一致。');
  }
  return { ok: true };
}

function validateRecoveredReplacements(context, file, baseHead, members, baseBlobs) {
  const active = members.filter((item) => typeof item.originalRecord === 'string');
  for (const previous of members.filter((item) => item.originalRecord === null)) {
    const next = active.filter((item) => {
      if (item.commandId !== previous.commandId || item.docOpRef === previous.docOpRef) return false;
      const source = baseBlobs?.get(item.docOpRef) || gitBlob(context.root, baseHead, item.docOpRef);
      if (!source || hashRawDocumentContent(source.bytes) !== item.docOpRawHash) return false;
      const decoded = parseStrictJson(decodePlanContent(source.bytes));
      if (!decoded.ok) return false;
      const op = decoded.value;
      const shape = validateOldOperation(op, item.docOpRef, file);
      if (!shape.ok || op.command.replaceStale !== true) return false;
      const successor = shape.members.find((part) => memberKey({ ...part, docOpRef: item.docOpRef }) === memberKey(item));
      if (successor?.replacedReceiptRef !== previous.receiptRef) return false;
      return Array.isArray(op.command.batch)
        || successor.replacedReceiptId === `sha256:${RECEIPT.exec(previous.receiptRef)?.[1]}`;
    });
    if (next.length !== 1) return bad('历史成员没有唯一且可验证的同命令替换记录。');
  }
  return { ok: true };
}

function validateAcceptanceEvidenceLossOperation(context, file, op, opRef) {
  try {
    const recovery = op?.command?.recovery;
    if (!OP.test(opRef || '') || op?.opId !== OP.exec(opRef)[1] || op.operation !== 'doc.recover-acceptance.apply'
      || op.file !== file || op.phase !== 'apply' || op.sessionId !== '' || op.notAuditDecision !== true
      || op.command?.subcommand !== 'recover-acceptance' || op.command.phase !== 'apply' || !recovery
      || !/^[a-f0-9]{40,64}$/.test(recovery.baseHead || '') || !isValidRetirementReason(recovery.reason)
      || recovery.reason !== op.reason || !Array.isArray(recovery.members) || !recovery.members.length || recovery.members.length > 256
      || recovery.planBeforeHash !== op.beforeHash || recovery.planAfterHash !== op.afterHash || recoveryIdentity(recovery) !== op.opId
      || recoveryPreviewHash(recovery) !== op.previewHash || op.inputHash !== op.previewHash) return bad('恢复 doc-op 结构或身份不匹配。');
    const observed = validateRecordedRecovery(recovery);
    if (!observed) return bad('恢复操作的预演依赖声明无效。');
    const baseBlobs = gitBlobs(context.root, recovery.baseHead, [file, ...recovery.members.map((member) => member.docOpRef)]);
    const base = baseBlobs?.get(file) || gitBlob(context.root, recovery.baseHead, file);
    if (!base || base.bytes.length > 1024 * 1024 || hashRawDocumentContent(base.bytes) !== op.beforeHash) return bad('恢复前 Plan 不匹配 Git 原始基线。');
    const beforeSnapshot = decodePlanContent(base.bytes);
    const ancestor = git(context.root, ['merge-base', '--is-ancestor', recovery.baseHead, 'HEAD']);
    if (ancestor.status !== 0) return bad('恢复基线不是当前 HEAD 的祖先。');
    const after = materializeRecovery(recovery, beforeSnapshot);
    if (after === null || op.beforeHash === op.afterHash || hashRawDocumentContent(after) !== op.afterHash) return bad('恢复 Plan delta 不匹配或缺少当前记录锚点。');
    const seen = new Set();
    const recoveryByOldRef = new Map();
    let committed;
    let missingIndexEmpty;
    for (const member of recovery.members) {
      const key = memberKey(member);
      const record = observed.get(key);
      if (!hasKeys(member, 'commandId,docOpRawHash,docOpRef,marker,originalRecord,proof,proofRef,receipt,receiptRef')
        || seen.has(key) || !record || record.rawHash !== member.docOpRawHash
        || stableStringify(record.receipt) !== stableStringify(member.receipt)
        || stableStringify(record.proof) !== stableStringify(member.proof)) return bad('恢复成员重复或不匹配实际预演集合。');
      seen.add(key);
      const blob = baseBlobs?.get(member.docOpRef) || gitBlob(context.root, recovery.baseHead, member.docOpRef);
      const loaded = readSafeRetirementBytes(context.root, member.docOpRef);
      if (!blob || !loaded.ok || !blob.bytes.equals(loaded.bytes) || loaded.rawHash !== member.docOpRawHash) return bad('旧 doc-op 与恢复基线不匹配。');
      const decoded = parseStrictJson(loaded.text);
      if (!decoded.ok) return bad('旧 doc-op JSON 无效或含重复键。');
      const old = decoded.value;
      const shape = validateOldOperation(old, member.docOpRef, file);
      if (!shape.ok) return shape;
      const oldMember = shape.members.find(item => memberKey({ ...item, docOpRef: member.docOpRef }) === key);
      if (!oldMember) return bad('恢复成员不属于指定旧边。');
      const state = verifyMember(context, file, old, member.docOpRef, oldMember);
      if (!state.ok) return state;
      for (const [field, ref] of [['receipt', member.receiptRef], ['proof', member.proofRef]]) {
        if (member[field].present) {
          if (!state[field].present || state[field].rawHash !== member[field].rawHash) return bad('恢复记录所绑定的可读原件已漂移。');
        } else if (state[field].present) {
          // 提交前原件出现即废弃预演；已提交的处置可保留，但原件仍按正式 reader 逐项验证。
          committed ??= recoveryIsCommitted(context.root, opRef, op);
          if (!committed) return bad('曾登记缺失的原件当前可读，请使用原件重新核验。');
        } else {
          if (missingIndexEmpty === undefined) {
            const refs = [...new Set(recovery.members.flatMap((item) =>
              [['receipt', item.receiptRef], ['proof', item.proofRef]].filter(([field]) => item[field]?.present === false).map(([, value]) => value)))];
            const index = refs.length && refs.every(safePath) ? git(context.root, ['ls-files', '--stage', '-z', '--', ...refs]) : null;
            missingIndexEmpty = Boolean(index && index.status === 0 && index.stdout.length === 0);
          }
          const unavailable = requireUnrecoverableEvidence(context.root, ref, missingIndexEmpty);
          if (!unavailable.ok) return unavailable;
        }
      }
      if (member.receipt.present && member.proof.present) return bad('完整旧原件不能作为缺件登记。');
      if (member.originalRecord !== null) {
        if (markerFromOriginal(member.originalRecord, member, op.opId) !== member.marker) return bad('恢复标记与原记录不匹配。');
        const binding = validateRecordEvidence(context, member, member.originalRecord);
        if (!binding.ok) return binding;
      } else if (member.marker !== null || beforeSnapshot.split('\n').some(line => line.includes(`receiptRef=${member.receiptRef}`))) {
        return bad('历史替换成员与 Plan 原文不匹配。');
      }
      if (!recoveryByOldRef.has(member.docOpRef)) recoveryByOldRef.set(member.docOpRef, []);
      recoveryByOldRef.get(member.docOpRef).push(member);
    }
    const replacements = validateRecoveredReplacements(context, file, recovery.baseHead, recovery.members, baseBlobs);
    return replacements.ok ? { ok: true, recovery, recoveryByOldRef, after } : replacements;
  } catch { return bad('恢复 doc-op 无法安全验证。'); }
}

function readAcceptanceEvidenceLossRecoveries(context, file) {
  try {
    const directory = path.join(context.root, '.openfsn', 'aiaudit', 'doc-ops');
    let stat;
    try { stat = fs.lstatSync(directory); } catch (error) {
      if (error.code === 'ENOENT') return { ok: true, recoveries: [], recoveryByOldRef: new Map() };
      return bad('无法读取恢复 doc-op 目录。');
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return bad('doc-op 目录不安全。');
    const names = fs.readdirSync(directory);
    if (names.length > 4096) return bad('doc-op 数量超过上限。');
    const recoveryByOldRef = new Map();
    const recoveries = [];
    const seenMembers = new Set();
    for (const name of names) {
      const ref = `.openfsn/aiaudit/doc-ops/${name}`;
      if (!OP.test(ref)) continue;
      const loaded = readSafeRetirementBytes(context.root, ref);
      if (!loaded.ok) return loaded;
      let hint;
      try { hint = JSON.parse(loaded.text); } catch { continue; }
      if (hint?.operation !== 'doc.recover-acceptance.apply' || hint.file !== file) continue;
      const decoded = parseStrictJson(loaded.text);
      if (!decoded.ok) return bad('恢复 doc-op JSON 无效或含重复键。');
      const op = decoded.value;
      const result = validateAcceptanceEvidenceLossOperation(context, file, op, ref);
      if (!result.ok) return result;
      recoveries.push({ ...result, op, opRef: ref, rawHash: loaded.rawHash });
      for (const [oldRef, members] of result.recoveryByOldRef) {
        for (const member of members) {
          const key = memberKey(member);
          if (seenMembers.has(key)) return bad('同一历史成员被多个恢复操作重复登记。');
          seenMembers.add(key);
        }
        if (!recoveryByOldRef.has(oldRef)) recoveryByOldRef.set(oldRef, []);
        recoveryByOldRef.get(oldRef).push(...members);
      }
    }
    return { ok: true, recoveries, recoveryByOldRef };
  } catch { return bad('无法读取恢复 doc-op 集合。'); }
}

module.exports = { OP, RECEIPT, PROOF, bad, git, gitBlob, anchorFile, requireUnrecoverableEvidence, readEvidenceState, validateOldOperation,
  verifyMember, memberKey, materializeRecovery, recoveryIdentity, recoveryPreviewHash, markerFromOriginal, validateRecordEvidence,
  validateRecoveredReplacements, validateAcceptanceEvidenceLossOperation, readAcceptanceEvidenceLossRecoveries };
