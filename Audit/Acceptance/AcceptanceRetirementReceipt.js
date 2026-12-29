// @aiep acceptance-obligation-retirement-plan#feature/retirement-governance
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { hashRawDocumentContent } = require('../DocOperationProof.js');
const { parseFrontMatter } = require('../DocumentGate/MarkdownDocumentParser.js');
const { readMarkdownLinesOutsideFencedCode } = require('../DocumentGate/DocumentTemplateQuality.js');
const { readCloseoutReceipt, validateCloseoutReceiptHistory, decodePlanContent } = require('./AcceptanceCloseoutReceipt.js');
const { writeTextAtomically } = require('../DocSessionStore.js');

const RETIREMENT_DIRECTORY = '.openfsn/aiaudit/TrustLoop/AcceptanceRetirementReceipts';
const HASH = /^sha256:[a-f0-9]{64}$/;
const REF = /^\.openfsn\/aiaudit\/TrustLoop\/AcceptanceRetirementReceipts\/([a-f0-9]{64})\.json$/;
const OP_REF = /^\.openfsn\/aiaudit\/doc-ops\/(docop_[a-zA-Z0-9_-]+)\.json$/;
const MAX_BYTES = 1024 * 1024;
const failure = (code, message) => ({ ok: false, status: 'failed', code, message, accepted: false, retired: false, applied: false });

function isValidRetirementReason(reason) {
  return typeof reason === 'string' && reason.trim().length > 0 && reason.length <= 2048
    && !/[\x00-\x1f\x7f\u2028\u2029]/.test(reason) && Buffer.from(reason, 'utf8').toString('utf8') === reason;
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function computeAcceptanceRetirementId(receipt) {
  const material = { ...receipt };
  for (const key of ['planAfterHash', 'previewHash', 'retirementId', 'retirementRef', 'contentHash']) delete material[key];
  return hashRawDocumentContent(`openfsn:AcceptanceRetirementReceiptV1:id\0${stableStringify(material)}`);
}

function computeAcceptanceRetirementContentHash(receipt) {
  const material = { ...receipt };
  delete material.contentHash;
  return hashRawDocumentContent(`openfsn:AcceptanceRetirementReceiptV1:content\0${stableStringify(material)}`);
}

function buildAcceptanceRetirementReceipt(input = {}) {
  const receipt = { ...input, retirementVersion: 'AcceptanceRetirementReceiptV1' };
  receipt.retirementId = computeAcceptanceRetirementId(receipt);
  receipt.retirementRef = `${RETIREMENT_DIRECTORY}/${receipt.retirementId.slice(7)}.json`;
  receipt.contentHash = computeAcceptanceRetirementContentHash(receipt);
  return receipt;
}

function validateShape(receipt) {
  try {
    if (!receipt || receipt.retirementVersion !== 'AcceptanceRetirementReceiptV1'
      || !HASH.test(receipt.retirementId) || !HASH.test(receipt.contentHash)
      || !HASH.test(receipt.planBeforeHash) || !HASH.test(receipt.planAfterHash)
      || !HASH.test(receipt.commandSpecHash) || !HASH.test(receipt.previewHash)
      || !safePath(receipt.targetPlan) || !OP_REF.test(receipt.opRef)
      || !/^[a-z][a-z0-9-]{0,63}$/.test(receipt.recordId || '')
      || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(receipt.commandId || '')
      || typeof receipt.beforeSnapshot !== 'string' || typeof receipt.originalRecord !== 'string'
      || !Number.isSafeInteger(receipt.recordLineIndex) || receipt.recordLineIndex < 0
      || !isValidRetirementReason(receipt.reason)
      || typeof receipt.scope !== 'string' || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(receipt.scope)
      || !receipt.authority || typeof receipt.authority !== 'object' || Array.isArray(receipt.authority)
      || typeof receipt.authority.ref !== 'string' || !safePath(receipt.authority.file) || !receipt.authority.file.endsWith('.md')
      || typeof receipt.authority.section !== 'string' || !/^[a-z][a-zA-Z0-9-]*$/.test(receipt.authority.section)
      || receipt.authority.ref !== `${receipt.authority.file}#${receipt.authority.section}`
      || typeof receipt.authority.rawHash !== 'string' || !HASH.test(receipt.authority.rawHash)
      || typeof receipt.authority.declarationHash !== 'string' || !HASH.test(receipt.authority.declarationHash)
      || typeof receipt.authority.declaration !== 'string' || !receipt.authority.declaration.trim()
      || !receipt.originals || typeof receipt.originals !== 'object' || Array.isArray(receipt.originals)
      || typeof receipt.originals.receiptRef !== 'string'
      || !/^\.openfsn\/aiaudit\/TrustLoop\/AcceptanceCloseoutReceipts\/[a-f0-9]{64}\.json$/.test(receipt.originals.receiptRef)
      || typeof receipt.originals.proofRef !== 'string'
      || !/^\.openfsn\/aiaudit\/TrustLoop\/AcceptanceProofs\/[a-f0-9]{64}\.json$/.test(receipt.originals.proofRef)
      || ['receiptId', 'receiptRawHash', 'proofHash', 'proofRawHash'].some(key => typeof receipt.originals[key] !== 'string' || !HASH.test(receipt.originals[key]))
      || computeAcceptanceRetirementId(receipt) !== receipt.retirementId
      || computeAcceptanceRetirementContentHash(receipt) !== receipt.contentHash
      || receipt.retirementRef !== `${RETIREMENT_DIRECTORY}/${receipt.retirementId.slice(7)}.json`) {
      return failure('E_ACCEPTANCE_RETIREMENT_TAMPERED', '退役凭证结构或完整内容身份不匹配。');
    }
    return { ok: true };
  } catch { return failure('E_ACCEPTANCE_RETIREMENT_TAMPERED', '退役凭证无法安全校验。'); }
}

function safePath(ref) {
  return typeof ref === 'string' && ref.length > 0 && ref.length <= 512 && !/[\x00-\x20\\:#;]/.test(ref)
    && !path.isAbsolute(ref) && ref.split('/').every(segment => segment && segment !== '.' && segment !== '..');
}

function safeFile(repoRoot, ref, createParents = false) {
  if (!safePath(ref)) throw new Error('path');
  const root = fs.realpathSync(repoRoot);
  let current = root;
  const segments = ref.split('/');
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    if (createParents && !fs.existsSync(current)) fs.mkdirSync(current);
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(current) !== current) throw new Error('directory');
  }
  const absolute = path.join(current, segments.at(-1));
  return { absolute, parent: current };
}

function readSafeRetirementBytes(repoRoot, ref) {
  let fd;
  try {
    const { absolute } = safeFile(repoRoot, ref);
    const before = fs.lstatSync(absolute, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(MAX_BYTES)) throw new Error('file');
    fd = fs.openSync(absolute, fs.constants.O_RDONLY | Number(fs.constants.O_NOFOLLOW || 0));
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!sameIdentity(before, opened)) throw new Error('identity');
    const bytes = fs.readFileSync(fd);
    if (!sameIdentity(opened, fs.fstatSync(fd, { bigint: true })) || !sameIdentity(before, fs.lstatSync(absolute, { bigint: true }))) throw new Error('drift');
    return { ok: true, bytes, text: decodePlanContent(bytes), rawHash: hashRawDocumentContent(bytes) };
  } catch (error) { return failure(error.code === 'ENOENT' ? 'E_ACCEPTANCE_RETIREMENT_MISSING' : 'E_ACCEPTANCE_RETIREMENT_PATH', '退役依赖须为本仓单链接普通文件，且读取期间不得漂移。'); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function sameIdentity(left, right) {
  return right.isFile() && !right.isSymbolicLink() && right.nlink === 1n
    && (process.platform === 'win32' || left.dev === right.dev)
    && ['ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => left[key] === right[key]);
}

function parseBoundedJson(text) {
  const value = JSON.parse(text);
  const queue = [[value, 0]];
  let count = 0;
  while (queue.length) {
    const [item, depth] = queue.pop();
    if (++count > 10000 || depth > 32) throw new Error('json-limit');
    if (item && typeof item === 'object') for (const child of Object.values(item)) queue.push([child, depth + 1]);
  }
  return value;
}

function persistAcceptanceRetirementReceipt({ repoRoot, receipt }) {
  const shape = validateShape(receipt);
  if (!shape.ok) return shape;
  const ignored = spawnSync('git', ['check-ignore', '--quiet', '--', receipt.retirementRef], { cwd: repoRoot, shell: false });
  if (ignored.status !== 0) return failure('E_ACCEPTANCE_RETIREMENT_STORE_NOT_IGNORED', '退役凭证存储未被Git忽略，拒绝写入。');
  try {
    const bytes = Buffer.from(`${stableStringify(receipt)}\n`, 'utf8');
    if (bytes.length > MAX_BYTES) return failure('E_ACCEPTANCE_RETIREMENT_TOO_LARGE', '退役凭证超过大小上限。');
    const target = safeFile(repoRoot, receipt.retirementRef, true);
    if (fs.existsSync(target.absolute)) {
      const existing = readSafeRetirementBytes(repoRoot, receipt.retirementRef);
      return existing.ok && existing.bytes.equals(bytes) ? { ok: true, retirementRef: receipt.retirementRef }
        : failure('E_ACCEPTANCE_RETIREMENT_COLLISION', '已有退役凭证身份对应不同字节。');
    }
    const written = writeTextAtomically(target.absolute, bytes.toString('utf8'), { create: true });
    return written.ok ? { ok: true, retirementRef: receipt.retirementRef } : failure('E_ACCEPTANCE_RETIREMENT_WRITE', '退役凭证独占写入失败。');
  } catch { return failure('E_ACCEPTANCE_RETIREMENT_WRITE', '退役凭证安全存储失败。'); }
}

function readAcceptanceRetirementReceipt({ repoRoot, retirementRef } = {}) {
  if (!REF.test(retirementRef || '')) return failure('E_ACCEPTANCE_RETIREMENT_REF', 'retirementRef 必须是固定退役凭证路径。');
  const loaded = readSafeRetirementBytes(repoRoot, retirementRef);
  if (!loaded.ok) return loaded;
  try {
    const receipt = parseBoundedJson(loaded.text);
    const shape = validateShape(receipt);
    if (!shape.ok) return shape;
    if (receipt.retirementRef !== retirementRef || loaded.text !== `${stableStringify(receipt)}\n`) return failure('E_ACCEPTANCE_RETIREMENT_TAMPERED', '退役凭证路径或确定性原始字节不匹配。');
    return { ok: true, receipt, rawHash: loaded.rawHash };
  } catch { return failure('E_ACCEPTANCE_RETIREMENT_PARSE', '退役凭证JSON无法安全读取。'); }
}

function isTrustedRawBaseline(context, file, hash, records = []) {
  const lifecycle = require('../DocUpdateReceiptLifecycle.js');
  return Boolean(lifecycle.matchesGitPlan?.(context.root, file, hash)
    || lifecycle.matchesManagedCreate?.(context, file, hash)
    || lifecycle.hasManagedRawChain?.(context, file, '', hash, records));
}

function readRetirementAuthority(context, authorityRef, binding) {
  const match = /^([^#]+)#([a-z][a-zA-Z0-9-]*)$/.exec(authorityRef || '');
  if (!match || !safePath(match[1]) || !match[1].endsWith('.md')) return failure('E_ACCEPTANCE_RETIREMENT_AUTHORITY', 'authority 必须是本仓Decision的精确H2引用。');
  const loaded = readSafeRetirementBytes(context.root, match[1]);
  if (!loaded.ok) return loaded;
  const metadata = parseFrontMatter(loaded.text);
  if (metadata.error || metadata.data.template !== 'DecisionV1' || metadata.data.status !== 'accepted'
    || metadata.data.protocol !== 'aiep@1.0' || metadata.data.type !== 'doc.decision') return failure('E_ACCEPTANCE_RETIREMENT_AUTHORITY', '退役授权必须来自accepted受管DecisionV1。');
  const lines = loaded.text.split('\n');
  const visible = visibleAuthorityLines(loaded.text);
  const heading = new RegExp(`^## ${match[2]} \\[.+\\]\\r?$`);
  const indexes = visible.map((line, index) => heading.test(line) ? index : -1).filter(index => index >= 0);
  if (indexes.length !== 1) return failure('E_ACCEPTANCE_RETIREMENT_AUTHORITY', 'authority H2须精确存在一次。');
  const start = indexes[0];
  let end = start + 1;
  while (end < visible.length && !/^## /.test(visible[end])) end++;
  const prefix = `- acceptance-retirement/${binding.recordId}:`;
  const declarationPattern = new RegExp(`^\\s*[-+*]\\s+acceptance-retirement/${binding.recordId}\\s*:`);
  const declarations = visible.map((line, index) => declarationPattern.test(line) ? index : -1).filter(index => index >= 0);
  const expected = `${prefix} withdrawn; targetPlan=${binding.targetPlan}; commandId=${binding.commandId}; commandSpecHash=${binding.commandSpecHash}; scope=${binding.scope}`;
  if (declarations.length !== 1 || declarations[0] <= start || declarations[0] >= end
    || visible[declarations[0]].replace(/\r$/, '') !== expected) return failure('E_ACCEPTANCE_RETIREMENT_AUTHORITY', 'Decision须唯一且精确声明目标Plan、旧记录、命令规格和scope退出。');
  if (!isTrustedRawBaseline(context, match[1], loaded.rawHash)) return failure('E_ACCEPTANCE_RETIREMENT_AUTHORITY_ORIGIN', 'Decision原始字节缺可信Git/create/apply来源。');
  return { ok: true, text: loaded.text, authority: { ref: authorityRef, file: match[1], section: match[2],
    rawHash: loaded.rawHash, declaration: lines[declarations[0]], declarationHash: hashRawDocumentContent(lines[declarations[0]]) } };
}

function visibleAuthorityLines(markdown) {
  let comment = false;
  return readMarkdownLinesOutsideFencedCode(markdown).map(line => {
    const startedInComment = comment;
    let cursor = 0;
    let hasComment = false;
    while (cursor < line.length) {
      const token = line.indexOf(comment ? '-->' : '<!--', cursor);
      if (token < 0) break;
      hasComment = true;
      cursor = token + (comment ? 3 : 4);
      comment = !comment;
    }
    return startedInComment || hasComment ? '' : line;
  });
}

function parseOriginalRecord(line) {
  const match = /^- test\/([a-z][a-z0-9-]{0,63}): (pending): (.+)$/.exec(String(line || '').replace(/\r$/, ''));
  if (!match) return null;
  const evidence = {};
  for (const part of match[3].split(';').slice(1)) {
    const field = /^\s*([A-Za-z][A-Za-z0-9_-]*)=(.+)$/.exec(part);
    if (!field) continue;
    if (Object.hasOwn(evidence, field[1])) return null;
    evidence[field[1]] = field[2].trim();
  }
  return { id: match[1], status: match[2], evidence, text: line.replace(/\r$/, '').slice(2) };
}

function verifyRetirementOriginals(context, targetPlan, record, beforeSnapshot) {
  const evidence = record?.evidence || {};
  if (record?.status !== 'pending' || evidence.invalidatedBy !== 'doc-update'
    || ['retiredBy', 'retirementRef', 'retirementId'].some(key => Object.hasOwn(evidence, key))) return failure('E_ACCEPTANCE_RETIREMENT_RECORD', '只允许退役由doc-update失效且尚未退役的pending旧凭证记录。');
  const original = readCloseoutReceipt({ repoRoot: context.root, receiptRef: evidence.receiptRef });
  if (!original.ok) return original;
  const history = validateCloseoutReceiptHistory({ repoRoot: context.root, targetPlan, evidence, receipt: original.receipt });
  if (!history.ok) return history;
  if (record.id !== `closeout-${original.receipt.receiptId.slice(7, 23)}`) return failure('E_ACCEPTANCE_RETIREMENT_RECORD', '旧记录ID与原始receipt身份不符。');
  const rawHash = hashRawDocumentContent(beforeSnapshot);
  const lifecycle = require('../DocUpdateReceiptLifecycle.js');
  const records = snapshotRecords(beforeSnapshot);
  if (rawHash !== original.receipt.planAfterHash
    && !lifecycle.hasManagedRawChain?.(context, targetPlan, original.receipt.planAfterHash, rawHash, records)) return failure('E_ACCEPTANCE_RETIREMENT_ORIGIN', '原Plan缺旧receipt到当前原始字节的完整受管链。');
  if (!isTrustedRawBaseline(context, targetPlan, rawHash, records)) return failure('E_ACCEPTANCE_RETIREMENT_ORIGIN', '目标Plan缺可信Git/create/apply原始基线。');
  return { ok: true, originals: { receiptRef: evidence.receiptRef, receiptId: evidence.receiptId,
    receiptRawHash: original.rawHash, proofRef: evidence.proofRef, proofHash: evidence.proofHash, proofRawHash: history.proofRawHash } };
}

function snapshotRecords(markdown) {
  return readMarkdownLinesOutsideFencedCode(markdown).flatMap(line => {
    const match = /^- test\/([a-z][a-z0-9-]{0,63}): (pending|pass|fail|blocked): (.+)$/.exec(line.replace(/\r$/, ''));
    if (!match) return [];
    const record = parseOriginalRecord(line.replace(`: ${match[2]}: `, ': pending: '));
    return record ? [{ ...record, status: match[2], text: line.replace(/\r$/, '').slice(2) }] : [];
  });
}

function retirementLine(receipt) {
  const original = receipt.originalRecord;
  const suffix = `; retiredBy=doc-retire-acceptance; retirementRef=${receipt.retirementRef}; retirementId=${receipt.retirementId}`;
  return original.endsWith('\r') ? `${original.slice(0, -1)}${suffix}\r` : `${original}${suffix}`;
}

function materializeRetiredPlan(receipt) {
  const lines = receipt.beforeSnapshot.split('\n');
  if (lines[receipt.recordLineIndex] !== receipt.originalRecord
    || lines.filter(line => line === receipt.originalRecord).length !== 1) return null;
  lines[receipt.recordLineIndex] = retirementLine(receipt);
  return lines.join('\n');
}

function validateRetirementDependencies(context, receipt) {
  const original = parseOriginalRecord(receipt.originalRecord);
  if (!original || original.id !== receipt.recordId || original.evidence.commandId !== receipt.commandId
    || original.evidence.commandSpecHash !== receipt.commandSpecHash || original.evidence.scope !== receipt.scope
    || hashRawDocumentContent(receipt.beforeSnapshot) !== receipt.planBeforeHash) return failure('E_ACCEPTANCE_RETIREMENT_BINDING', '退役凭证未绑定原记录及Plan原始字节。');
  const after = materializeRetiredPlan(receipt);
  if (after === null || hashRawDocumentContent(after) !== receipt.planAfterHash) return failure('E_ACCEPTANCE_RETIREMENT_DELTA', '退役delta不是精确保留原文并追加三个标记。');
  const originals = verifyRetirementOriginals(context, receipt.targetPlan, original, receipt.beforeSnapshot);
  if (!originals.ok) return originals;
  if (stableStringify(originals.originals) !== stableStringify(receipt.originals)) return failure('E_ACCEPTANCE_RETIREMENT_ORIGINAL_DRIFT', '旧receipt/proof原始字节漂移。');
  const authority = readRetirementAuthority(context, receipt.authority.ref, receipt);
  if (!authority.ok) return authority;
  if (stableStringify(authority.authority) !== stableStringify(receipt.authority)) return failure('E_ACCEPTANCE_RETIREMENT_AUTHORITY_DRIFT', '退役Decision原始字节或精确声明漂移。');
  return { ok: true, after };
}

function validateAcceptanceRetirementHistoryEdge(context, file, op, opRef) {
  if (!OP_REF.test(opRef || '') || op?.operation !== 'doc.retire-acceptance.apply' || op.phase !== 'apply'
    || op.file !== file || `${op.opId}.json` !== opRef.split('/').at(-1) || op.sessionId !== ''
    || op.notAuditDecision !== true || op.command?.subcommand !== 'retire-acceptance' || op.command.phase !== 'apply') return failure('E_ACCEPTANCE_RETIREMENT_DOCOP', '退役doc-op身份或正式apply合同不匹配。');
  const loaded = readAcceptanceRetirementReceipt({ repoRoot: context.root, retirementRef: op.command.retirementRef });
  if (!loaded.ok) return loaded;
  const receipt = loaded.receipt;
  if (receipt.targetPlan !== file || receipt.opRef !== opRef || receipt.retirementId !== op.command.retirementId
    || receipt.recordId !== op.command.recordId || receipt.commandId !== op.command.commandId
    || receipt.commandSpecHash !== op.command.commandSpecHash || receipt.scope !== op.command.scope
    || receipt.authority.ref !== op.command.authority || receipt.reason !== op.reason
    || receipt.planBeforeHash !== op.beforeHash || receipt.planAfterHash !== op.afterHash
    || receipt.previewHash !== op.previewHash || receipt.previewHash !== op.inputHash) return failure('E_ACCEPTANCE_RETIREMENT_DOCOP', '退役doc-op与凭证绑定不匹配。');
  // 这里只验证边依赖；目标Plan原始链由外层回溯，避免重新进入同一退役边。
  const original = parseOriginalRecord(receipt.originalRecord);
  const originals = readCloseoutReceipt({ repoRoot: context.root, receiptRef: receipt.originals.receiptRef });
  if (!originals.ok) return originals;
  const history = validateCloseoutReceiptHistory({ repoRoot: context.root, targetPlan: file, evidence: original?.evidence, receipt: originals.receipt });
  if (!history.ok || originals.rawHash !== receipt.originals.receiptRawHash || history.proofRawHash !== receipt.originals.proofRawHash) return failure('E_ACCEPTANCE_RETIREMENT_ORIGINAL_DRIFT', '退役边原始receipt/proof不能验证。');
  const authority = readRetirementAuthority(context, receipt.authority.ref, receipt);
  if (!authority.ok) return authority;
  const after = materializeRetiredPlan(receipt);
  if (!original || original.id !== receipt.recordId || original.evidence.invalidatedBy !== 'doc-update'
    || ['retiredBy', 'retirementRef', 'retirementId'].some(key => Object.hasOwn(original.evidence, key))
    || original.id !== `closeout-${originals.receipt.receiptId.slice(7, 23)}`
    || original.evidence.commandId !== receipt.commandId || original.evidence.commandSpecHash !== receipt.commandSpecHash
    || original.evidence.scope !== receipt.scope || stableStringify(authority.authority) !== stableStringify(receipt.authority)
    || stableStringify({ receiptRef: originals.receipt.receiptRef, receiptId: originals.receipt.receiptId,
      receiptRawHash: originals.rawHash, proofRef: originals.receipt.proofRef, proofHash: originals.receipt.proofHash,
      proofRawHash: history.proofRawHash }) !== stableStringify(receipt.originals)
    || hashRawDocumentContent(receipt.beforeSnapshot) !== receipt.planBeforeHash || after === null
    || hashRawDocumentContent(after) !== receipt.planAfterHash) return failure('E_ACCEPTANCE_RETIREMENT_DELTA', '退役边原文、authority或精确delta不匹配。');
  return { ok: true, receipt, retirementRawHash: loaded.rawHash };
}

function validateAcceptanceRetirementReceipt(options = {}) {
  const { context, targetPlan, record, receipt } = options;
  const shape = validateShape(receipt);
  if (!shape.ok) return shape;
  if (!context?.root || receipt.targetPlan !== targetPlan || record?.id !== receipt.recordId || record.status !== 'pending'
    || record.evidence?.retiredBy !== 'doc-retire-acceptance' || record.evidence?.retirementRef !== receipt.retirementRef
    || record.evidence?.retirementId !== receipt.retirementId || record.text !== retirementLine(receipt).replace(/\r$/, '').slice(2)) return failure('E_ACCEPTANCE_RETIREMENT_BINDING', '当前Plan旧记录未精确绑定正式退役标记及原身份。');
  const dependencies = validateRetirementDependencies(context, receipt);
  if (!dependencies.ok) return dependencies;
  const opBytes = readSafeRetirementBytes(context.root, receipt.opRef);
  if (!opBytes.ok) return opBytes;
  let op;
  try { op = parseBoundedJson(opBytes.text); } catch { return failure('E_ACCEPTANCE_RETIREMENT_DOCOP', '退役doc-op不能解析。'); }
  const edge = validateAcceptanceRetirementHistoryEdge(context, targetPlan, op, receipt.opRef);
  if (!edge.ok || edge.receipt?.contentHash !== receipt.contentHash) return edge.ok ? failure('E_ACCEPTANCE_RETIREMENT_DOCOP', 'doc-op引用不同退役凭证。') : edge;
  const current = options.markdown === undefined ? readSafeRetirementBytes(context.root, targetPlan) : { ok: true, text: options.markdown, rawHash: hashRawDocumentContent(options.markdown) };
  if (!current.ok) return current;
  if (current.text.split('\n').filter(line => line === retirementLine(receipt)).length !== 1) return failure('E_ACCEPTANCE_RETIREMENT_BINDING', '当前Plan缺精确唯一退役记录。');
  const lifecycle = require('../DocUpdateReceiptLifecycle.js');
  if (current.rawHash !== receipt.planAfterHash && !lifecycle.hasManagedRawChain?.(context, targetPlan, receipt.planAfterHash, current.rawHash,
    options.acceptanceItems || snapshotRecords(current.text))) return failure('E_ACCEPTANCE_RETIREMENT_ORIGIN', '当前Plan与退役后原始字节缺完整受管链。');
  return { ok: true, retired: true, accepted: false, receipt, authorityRawHash: receipt.authority.rawHash,
    originalRawHashes: receipt.originals, retirementRawHash: edge.retirementRawHash, docOpRawHash: opBytes.rawHash };
}

module.exports = { RETIREMENT_DIRECTORY, buildAcceptanceRetirementReceipt, computeAcceptanceRetirementId,
  computeAcceptanceRetirementContentHash, persistAcceptanceRetirementReceipt, readAcceptanceRetirementReceipt,
  validateAcceptanceRetirementReceipt, validateAcceptanceRetirementHistoryEdge, validateRetirementDependencies,
  readRetirementAuthority, verifyRetirementOriginals, isTrustedRawBaseline, readSafeRetirementBytes,
  materializeRetiredPlan, retirementLine, stableStringify, safePath, isValidRetirementReason, failure };
