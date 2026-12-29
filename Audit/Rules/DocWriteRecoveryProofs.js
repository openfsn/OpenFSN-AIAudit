// @aiep ofsl-docop-split-section-and-raw-snapshot-fix-plan#feature/legacy-01x-docop-compat
const path = require('path');
const { normalizePath } = require('../FileUtils.js');
const { hashRawDocumentContent } = require('../DocOperationProof.js');
const { verifyDocIndexRecoveryRootProof } = require('../DocIndexRecoveryOrigin.js');
const { readRecoveryOutputBytes } = require('../DocIndexRecoveryRender.js');
const { STATE_DOC_SHARDS } = require('../StateDocSharding.js');
const { verifyRecoveryIdentityGroup } = require('../DocRecoveryIdentityProof.js');

const DOC_OPS_ROOT = path.join('.openfsn', 'aiaudit', 'doc-ops');

function normalizeHash(value) {
  return String(value || '').trim();
}

function resolveIndexRecoveryProofChain(context, file, matches, proofEntries, currentHash, deps) {
  const rootIds = [...new Set(matches
    .map((entry) => String(entry.payload?.recoveryRootOpId || '').trim())
    .filter(Boolean))];
  if (rootIds.some((opId) => !/^docop_[A-Za-z0-9_-]{1,160}$/.test(opId))) {
    return { ok: false, code: 'recovery-root-id-invalid' };
  }
  const valid = [];
  let lastCode = 'recovery-root-proof-unverified';
  for (const rootOpId of rootIds) {
    const group = verifyIndexRecoveryProofGroup(context, rootOpId, proofEntries, undefined, deps);
    if (!group.ok) {
      lastCode = group.code;
      continue;
    }
    const target = group.targets.find((item) => normalizePath(item.file) === normalizePath(file));
    if (!target) continue;
    const continuation = verifyRecoveryProofContinuation(context, file, target, matches, currentHash, deps);
    if (!continuation.ok) {
      lastCode = continuation.code;
      continue;
    }
    const identityProofIds = (group.identity?.identityInputs || [])
      .map((item) => String(item?.file || '').match(/(?:^|\/)doc-ops\/(docop_[A-Za-z0-9_-]+)\.json$/)?.[1] || '')
      .filter(Boolean);
    valid.push({ rootOpId, opIds: [...new Set([...group.opIds, rootOpId,
      ...continuation.entries.map((entry) => entry.payload?.opId || ''), ...identityProofIds].filter(Boolean))] });
  }
  if (valid.length !== 1) return { ok: false, code: valid.length > 1 ? 'recovery-root-proof-ambiguous' : lastCode };
  return { ok: true, ...valid[0] };
}

function verifyIndexRecoveryProofGroup(context, rootOpId, proofEntries, identityCandidate, deps) {
  const { readStrictDocOperationEntry, isSha256Hash, verifyVersionedInput, isLegacyBaselineEntry, matchesDocPath } = deps;
  const rootCandidates = proofEntries.filter((entry) => entry.payload?.opId === rootOpId);
  if (rootCandidates.length !== 1) return { ok: false, code: 'recovery-root-proof-missing-or-duplicate' };
  const rootLoaded = readStrictDocOperationEntry(context.root, rootCandidates[0]);
  if (!rootLoaded.ok) return { ok: false, code: `recovery-root-${rootLoaded.code}` };
  const root = rootLoaded.payload;
  const verified = verifyDocIndexRecoveryRootProof(root, context.root);
  if (!verified.ok) return { ok: false, code: `recovery-origin-${verified.code}` };
  const config = STATE_DOC_SHARDS[root.template];
  const currentTemplateHash = String(context.config?._templateBindings?.byId?.[root.template]?.templateHash || '');
  if (!config || root.indexFile !== config.indexPath || !currentTemplateHash || root.templateHash !== currentTemplateHash
    || !isSha256Hash(root.inputHash) || !isSha256Hash(root.previewHash)
    || root.command?.subcommand !== 'repair-index' || root.command?.file !== root.indexFile
    || root.command?.apply !== true || root.command?.previewHash !== root.previewHash
    || root.beforeHash !== root.targets[0].beforeHash || root.afterHash !== root.targets[0].afterHash) {
    return { ok: false, code: 'recovery-root-binding-invalid' };
  }
  const files = new Set();
  const memberIds = new Set();
  const proofPaths = new Set();
  for (const target of root.targets) {
    const normalizedFile = normalizePath(target.file).toLowerCase();
    const memberId = String(target.memberOpId || '').toLowerCase();
    const proofPath = String(target.proofFile || '').toLowerCase();
    if (files.has(normalizedFile) || memberIds.has(memberId) || proofPaths.has(proofPath)) {
      return { ok: false, code: 'recovery-root-target-duplicate' };
    }
    files.add(normalizedFile);
    memberIds.add(memberId);
    proofPaths.add(proofPath);
  }
  const members = proofEntries.filter((entry) => entry.payload?.recoveryRootOpId === rootOpId);
  if (members.length !== root.targets.length) return { ok: false, code: 'recovery-member-count-mismatch' };
  const validatedTargets = [];
  for (let ordinal = 0; ordinal < root.targets.length; ordinal += 1) {
    const target = root.targets[ordinal];
    const candidates = members.filter((entry) => entry.payload?.opId === target.memberOpId);
    if (candidates.length !== 1) return { ok: false, code: 'recovery-member-missing-or-duplicate' };
    const loaded = readStrictDocOperationEntry(context.root, candidates[0]);
    if (!loaded.ok) return { ok: false, code: `recovery-member-${loaded.code}` };
    const member = loaded.payload;
    const expectedProofFile = `${DOC_OPS_ROOT.split(path.sep).join('/')}/${target.memberOpId}.json`;
    const expectedOperation = target.operation;
    if (target.proofFile !== expectedProofFile || member.opId !== target.memberOpId
      || member.recoveryRootOpId !== rootOpId || member.targetOrdinal !== ordinal
      || normalizePath(member.file) !== normalizePath(target.file) || member.operation !== expectedOperation
      || member.phase !== 'apply' || member.template !== root.template || member.templateHash !== root.templateHash
      || member.beforeHash !== target.beforeHash || normalizeHash(member.afterHash) !== normalizeHash(target.afterHash)
      || member.inputHash !== root.inputHash || member.previewHash !== root.previewHash
      || member.command?.subcommand !== 'repair-index' || member.command?.file !== root.indexFile
      || member.command?.targetFile !== target.file || member.command?.apply !== true
      || member.command?.previewHash !== root.previewHash
      || target.created !== (expectedOperation === 'doc.create.apply')) {
      return { ok: false, code: 'recovery-member-binding-invalid' };
    }
    validatedTargets.push({ ...target, member });
  }
  const verifyContinuation = (ctx, targetFile, anchor, targetMatches, liveHash) =>
    verifyRecoveryProofContinuation(ctx, targetFile, anchor, targetMatches, liveHash, deps);
  const identity = verifyRecoveryIdentityGroup(context, root, validatedTargets, proofEntries, {
    readStrict: readStrictDocOperationEntry,
    verifyVersioned: verifyVersionedInput,
    verifyContinuation,
    origin: verified,
  }, identityCandidate);
  if (!identity.ok) return identity;
  for (const target of identity.targets) {
    const live = readRecoveryOutputBytes(context.root, target.file);
    if (!live.ok) {
      return { ok: false, code: 'recovery-target-live-hash-mismatch' };
    }
    const targetMatches = proofEntries.filter((entry) => !isLegacyBaselineEntry(entry) && matchesDocPath(entry.payload, target.file, context.root));
    const continuation = verifyContinuation(
      context, target.file, target, targetMatches, hashRawDocumentContent(live.bytes),
    );
    if (!continuation.ok) return { ok: false, code: `recovery-target-${continuation.code}` };
  }
  const identityOpIds = proofEntries.filter((entry) => entry.payload?.identityManifest?.recoveryRootOpId === rootOpId)
    .map((entry) => entry.payload?.opId || '');
  const identityInputOpIds = (identity.identityInputs || [])
    .map((item) => String(item?.file || '').match(/(?:^|\/)doc-ops\/(docop_[A-Za-z0-9_-]+)\.json$/)?.[1] || '');
  const opIds = [...new Set([root.opId, ...identity.targets.map((item) => item.member?.opId || item.memberOpId),
    ...identityOpIds, ...identityInputOpIds].filter(Boolean))];
  return { ok: true, root, targets: identity.targets, identity, opIds };
}

function verifyRecoveryProofContinuation(context, file, anchor, matches, currentHash, deps) {
  const { readStrictDocOperationEntry, verifyVersionedInput, isSha256Hash, isWriteProofEntry } = deps;
  let hash = normalizeHash(anchor.afterHash);
  const targetHash = normalizeHash(currentHash);
  if (!isSha256Hash(hash) || !isSha256Hash(targetHash)) return { ok: false, code: 'recovery-continuation-hash-invalid' };
  const updates = matches.filter((entry) => !entry.payload?.recoveryRootOpId && isWriteProofEntry(entry));
  const used = new Set();
  const entries = [];
  while (hash !== targetHash) {
    const next = updates.filter((entry) => normalizeHash(entry.payload?.beforeHash) === hash);
    if (next.length !== 1) return { ok: false, code: next.length ? 'recovery-continuation-ambiguous' : 'recovery-continuation-gap' };
    const loaded = readStrictDocOperationEntry(context.root, next[0]);
    if (!loaded.ok) return { ok: false, code: `recovery-continuation-${loaded.code}` };
    if (!verifyVersionedInput(context, next[0])) return { ok: false, code: 'recovery-continuation-session-invalid' };
    const payload = loaded.payload;
    const beforeHash = normalizeHash(payload.beforeHash);
    const afterHash = normalizeHash(payload.afterHash);
    if (!['doc.update.apply', 'doc.closeout.apply'].includes(payload.operation) || payload.phase !== 'apply'
      || normalizePath(payload.file) !== normalizePath(file) || beforeHash !== hash
      || !isSha256Hash(afterHash) || payload.template !== anchor.member.template
      || payload.templateHash !== anchor.member.templateHash) {
      return { ok: false, code: 'recovery-continuation-entry-invalid' };
    }
    if (used.has(payload.opId)) return { ok: false, code: 'recovery-continuation-cycle' };
    used.add(payload.opId);
    entries.push(next[0]);
    hash = afterHash;
    if (used.size > updates.length) return { ok: false, code: 'recovery-continuation-cycle' };
  }
  return { ok: true, entries };
}

module.exports = {
  resolveIndexRecoveryProofChain,
  verifyIndexRecoveryProofGroup,
};
