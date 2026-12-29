// @aiep single-document-logical-transaction-plan#feature/proof
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { hashRawDocumentContent } = require('./DocOperationProof.js');
const { matchesDocFilePath } = require('./DocProofFileIdentity.js');
const { validateCloseoutReceiptHistory } = require('./Acceptance/AcceptanceCloseoutReceipt.js');
const { getCloseoutProposalView, readCloseoutReceiptForProposal } = require('./Acceptance/AcceptanceCloseoutProposal.js');
const { readAcceptanceProof } = require('./Acceptance/AcceptanceProofStore.js');
const { validateAcceptanceRetirementHistoryEdge } = require('./Acceptance/AcceptanceRetirementReceipt.js');
const { validatePruningReceiptBinding } = require('./Acceptance/AcceptanceHistoryPruning.js');
const { createDocSessionBindingResolver, verifyResolvedDocTerminal } = require('./DocPortableSessionBinding.js');
const { sameDocFileIdentity } = require('./DocFileIdentity.js');
const { verifyDocSplitSectionProof } = require('./DocSplitContract.js');

function acceptanceRecordId(receiptId) {
  return `closeout-${String(receiptId || '').slice('sha256:'.length, 'sha256:'.length + 16)}`;
}

function matchesGitPlan(root, file, hash, ref = 'HEAD') {
  const result = spawnSync('git', ['show', `${ref}:${file}`], { cwd: root, encoding: null, maxBuffer: 1024 * 1024 });
  return result.status === 0 && hashRawDocumentContent(result.stdout) === hash;
}

function hasHeadBoundRefreshContinuationInRound(context, file, headHash, beforeHash, currentHash, items, snapshot, resolver, requiredOpId = '') {
  if (!isRawSha256Hash(headHash) || !isRawSha256Hash(beforeHash) || !isRawSha256Hash(currentHash)) return false;
  if (!hasManagedRawChainInRound(context, file, beforeHash, currentHash, items, snapshot, resolver)) return false;
  const anchors = new Set();
  for (const entry of snapshot.entries) {
    const { name, op } = entry;
    if (op?.operation !== 'doc.proof.refresh' || op.file !== file || op.beforeHash !== headHash
      || (requiredOpId && op.opId !== requiredOpId)
      || !isRawSha256Hash(op.afterHash)) continue;
    const reachesCurrent = hasManagedRawChainInRound(context, file, op.afterHash, currentHash, items, snapshot, resolver);
    if (!reachesCurrent) continue;
    if (!isHeadBoundRefreshPayload(context, file, headHash, name, op)
      || !hasManagedRawChainInRound(context, file, op.afterHash, beforeHash, items, snapshot, resolver, null, undefined, '', currentHash)) return false;
    anchors.add(op.opId || op.afterHash);
  }
  return requiredOpId ? anchors.has(requiredOpId) : anchors.size > 0;
}

function isHeadBoundRefreshPayload(context, file, headHash, name, op) {
  const command = op.command;
  return /^docop_[A-Za-z0-9_-]{1,160}$/.test(String(op.opId || '')) && `${op.opId}.json` === name
    && op.operation === 'doc.proof.refresh' && op.phase === 'refresh-proof' && op.file === file
    && matchesDocFilePath(context.root, op.file, file) && op.beforeHash === headHash && isRawSha256Hash(op.afterHash)
    && op.inputHash === '' && op.previewHash === '' && op.sessionId === ''
    && command && typeof command === 'object' && command.subcommand === 'update'
    && command.phase === 'refresh-proof' && typeof command.section === 'string'
    && (!Object.hasOwn(command, 'source') || typeof command.source === 'string')
    && typeof op.reason === 'string' && op.reason.trim().length > 0
    && typeof op.datetime === 'string' && Number.isFinite(Date.parse(op.datetime))
    && typeof op.engineSnapshot === 'object' && op.engineSnapshot !== null
    && Number.isSafeInteger(op.warningsCount) && op.warningsCount >= 0 && op.notAuditDecision === true;
}

function isRawSha256Hash(value) {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
}

function hasManagedRawChain(context, file, fromHash, toHash, acceptanceItems = [], suppliedSnapshot, requiredOpId = '') {
  const snapshot = suppliedSnapshot === undefined ? readRawProofSnapshot(context) : suppliedSnapshot;
  if (!snapshot) return false;
  const resolver = createDocSessionBindingResolver(context, snapshot.entries.map(({ name, op }) => ({ filePath: path.join(context.hostRoot, 'doc-ops', name), payload: op })), { file });
  const matched = hasManagedRawChainInRound(context, file, fromHash, toHash, acceptanceItems, snapshot, resolver, null, undefined, requiredOpId);
  return resolver.finish().ok && matched;
}

function hasFreshLossReceiptChain(context, file, fromHash, receipt, acceptanceItems = [], currentPlanHash) {
  try {
    const view = getCloseoutProposalView(context.closeoutProposal, context.root);
    const source = view?.file === file ? view.readSource(file) : null;
    const disk = source ? null : require('./Acceptance/AcceptanceRetirementReceipt.js').readSafeRetirementBytes(context.root, file);
    if (!source && !disk?.ok) return false;
    const bytes = source ? source.bytes : disk.bytes;
    const actualHash = hashRawDocumentContent(bytes);
    if (currentPlanHash && currentPlanHash !== actualHash) return false;
    const snapshot = readRawProofSnapshot(context);
    if (!snapshot) return false;
    if (view?.file === file) {
      const name = view.opRef.slice('.openfsn/aiaudit/doc-ops/'.length);
      const proposed = view.readSource(view.opRef);
      if (!/^docop_[a-zA-Z0-9_-]+\.json$/.test(name) || snapshot.names.includes(name) || !proposed) return false;
      const op = JSON.parse(proposed.bytes.toString('utf8'));
      if (!op || typeof op !== 'object' || Array.isArray(op) || op.file !== file
        || `${op.opId}.json` !== name || op.beforeHash !== view.beforeHash || op.afterHash !== view.afterHash) return false;
      snapshot.entries.push({ name, op, rawHash: proposed.rawHash });
    }
    const resolver = createDocSessionBindingResolver(context, snapshot.entries.map(({ name, op }) => ({ filePath: path.join(context.hostRoot, 'doc-ops', name), payload: op })), { file });
    const matched = hasManagedRawChainInRound(context, file, fromHash, actualHash, acceptanceItems, snapshot, resolver, receipt, bytes);
    if (!resolver.finish().ok || !matched || !rawProofSnapshotUnchanged(snapshot)) return false;
    const finalView = getCloseoutProposalView(context.closeoutProposal, context.root);
    const finalSource = finalView?.file === file ? finalView.readSource(file) : null;
    const finalDisk = finalSource ? null : require('./Acceptance/AcceptanceRetirementReceipt.js').readSafeRetirementBytes(context.root, file);
    const finalBytes = finalSource ? finalSource.bytes : finalDisk?.ok ? finalDisk.bytes : null;
    return !!finalBytes && finalBytes.equals(bytes) && hashRawDocumentContent(finalBytes) === actualHash;
  } catch { return false; }
}

function hasManagedRawChainInRound(context, file, fromHash, toHash, acceptanceItems, snapshot, resolver, requiredReceipt = null, planBytes, requiredOpId = '', anchorCurrentHash = toHash) {
  const edges = [];
  const updateWitnesses = [];
  const closeoutCandidates = [];
  let registeredRecoveries = null;
  const hasSnapshotRecovery = snapshot.entries.some(({ op }) => op.file === file && op.operation === 'doc.recover-acceptance.apply');
  let markdown;
  try {
    const view = getCloseoutProposalView(context.closeoutProposal, context.root);
    const source = view?.file === file ? view.readSource(file) : null;
    markdown = planBytes ? planBytes.toString('utf8') : source ? source.bytes.toString('utf8') : fs.readFileSync(path.join(context.root, ...file.split('/')), 'utf8');
  } catch { if (hasSnapshotRecovery) return false; }
  try {
    if (markdown !== undefined) {
      const markers = require('./Acceptance/AcceptanceObligations.js').findLossRecoveryMarkers(markdown);
      if (markers.length) {
        registeredRecoveries = require('./Acceptance/AcceptanceEvidenceLossRecovery.js').readAcceptanceEvidenceLossRecoveries(context, file);
        if (!registeredRecoveries.ok || markers.some((item) => !registeredRecoveries.recoveries.some((entry) => entry.op.opId === item.id))) return false;
        if (registeredRecoveries.recoveries.some((entry) => !snapshot.entries.some(({ name, rawHash }) =>
          `.openfsn/aiaudit/doc-ops/${name}` === entry.opRef && rawHash === entry.rawHash))) return false;
      }
    }
  } catch { return false; }
  for (const { name, op } of snapshot.entries) {
    try {
      if (typeof op.file !== 'string' || !matchesDocFilePath(context.root, op.file, file)
        || op.operation !== 'doc.update.apply' || op.phase !== 'apply' || `${op.opId}.json` !== name) continue;
      const resolved = resolver(op, { filePath: path.join(context.hostRoot, 'doc-ops', name), payload: op });
      if (!resolved.ok && (op.proofVersion === 2 || op.sessionBindingCapsule)) return false;
      if (!verifyResolvedDocTerminal(op, resolved, context.root)) continue;
      const session = resolved.session;
      const edge = {
        before: op.beforeHash, after: op.afterHash, opId: op.opId,
        baselineCommit: session.acceptanceMigration?.baselineCommit,
        acceptanceMigration: session.acceptanceMigration,
        migrationConsistent: JSON.stringify(op.acceptanceMigration || null) === JSON.stringify(session.acceptanceMigration || null),
      };
      edges.push(edge);
      updateWitnesses.push(edge);
    } catch { continue; }
  }
  for (const { name, op, rawHash } of snapshot.entries) {
    try {
      const opRef = `.openfsn/aiaudit/doc-ops/${name}`;
      if (typeof op.file === 'string' && matchesDocFilePath(context.root, op.file, file)
        && op.operation === 'doc.split-section' && op.phase === 'apply' && `${op.opId}.json` === name) {
        if (verifyDocSplitSectionProof(op, file, context.root)) {
          edges.push({ before: op.beforeHash, after: op.afterHash, opId: op.opId });
        }
        continue;
      }
      if (op.file === file && op.operation === 'doc.recover-acceptance.apply') {
        const registered = registeredRecoveries?.recoveries.find((entry) => entry.opRef === opRef && entry.rawHash === rawHash);
        if (registeredRecoveries && !registered) return false;
        const recovered = registeredRecoveries ? registered : require('./Acceptance/AcceptanceEvidenceLossRecovery.js').validateAcceptanceEvidenceLossOperation(context, file, op, opRef);
        if (recovered.ok && op.beforeHash !== op.afterHash) edges.push({ before: op.beforeHash, after: op.afterHash, opId: op.opId });
        continue;
      }
      if (op.file === file && op.operation === 'doc.retire-acceptance.apply') {
        const retired = validateAcceptanceRetirementHistoryEdge(context, file, op, opRef);
        if (retired.ok) edges.push({ before: op.beforeHash, after: op.afterHash, opId: op.opId });
        continue;
      }
      const candidate = readCloseoutHistoryEdge(context, file, name, op, opRef);
      if (registeredRecoveries?.recoveryByOldRef.has(opRef)) {
        const loss = require('./Acceptance/AcceptanceEvidenceLossRecovery.js');
        const members = Array.isArray(op.command?.batch) ? op.command.batch : [op.command];
        const verified = members.map((member) => loss.verifyMember(context, file, op, opRef, member));
        if (verified.some((item) => !item.ok)) return false;
        const isolated = registeredRecoveries.recoveryByOldRef.get(opRef);
        for (let index = 0; index < members.length; index++) {
          const member = members[index], state = verified[index];
          if ((!state.receipt.present || !state.proof.present) && !isolated.some((item) => item.commandId === member.commandId
            && item.receiptRef === member.receiptRef && item.proofRef === member.proofRef)) return false;
        }
        if (verified.every((item) => item.receipt.present && item.proof.present) && !candidate) return false;
        continue;
      }
      if (candidate && candidate.receipts.every((item) => {
        const isSchema3 = item.allowedDelta?.environment?.schemaVersion === 3;
        return requiredReceipt ? (isSchema3 && item.allowedDelta.docOpRawHash === rawHash)
          : (!isSchema3 || item.allowedDelta.docOpRawHash === rawHash);
      })) {
        closeoutCandidates.push(candidate);
      }
    } catch {
      if (registeredRecoveries?.recoveryByOldRef.has(`.openfsn/aiaudit/doc-ops/${name}`)) return false;
      continue;
    }
  }
  const trusted = new Set(closeoutCandidates.filter((candidate) =>
    isTrustedCloseoutHistoryEdge(context, file, candidate, updateWitnesses, acceptanceItems, anchorCurrentHash)));
  const predecessors = new Map();
  for (const candidate of closeoutCandidates) {
    const adjacent = predecessors.get(candidate.op.afterHash) || [];
    adjacent.push(candidate);
    predecessors.set(candidate.op.afterHash, adjacent);
  }
  const queue = [...trusted].map((candidate) => ({ candidate, depth: 0 }));
  // 仅从当前pass或官方update见证反向传播，未锚定的replacement和append不能互相自证。
  for (let index = 0; index < queue.length; index++) {
    const { candidate: next, depth } = queue[index];
    if (depth >= 128) continue;
    for (const candidate of predecessors.get(next.op.beforeHash) || []) {
      if (trusted.has(candidate) || (!isTrustedReplacementWitness(candidate, next)
        && !isTrustedCloseoutAppendWitness(context, file, candidate, next, acceptanceItems, updateWitnesses))) continue;
      trusted.add(candidate);
      queue.push({ candidate, depth: depth + 1 });
    }
  }
  for (const candidate of trusted) edges.push({ before: candidate.op.beforeHash, after: candidate.op.afterHash, opId: candidate.op.opId, candidate });
  const visited = new Set([toHash]);
  const visitedOpIds = new Set();
  let current = toHash;
  let foundReceipt = !requiredReceipt;
  for (let count = 0; count < Math.min(edges.length + 1, 128); count++) {
    if (fromHash && current === fromHash) return foundReceipt && (!requiredOpId || visitedOpIds.has(requiredOpId));
    const candidates = edges.filter((item) => item.after === current);
    if (candidates.length !== 1) return false;
    const edge = candidates[0];
    if (edge.opId) visitedOpIds.add(edge.opId);
    if (requiredReceipt && edge.candidate?.receipts.some((item) => item.receiptId === requiredReceipt.receiptId
      && item.receiptHash === requiredReceipt.receiptHash
      && item.receiptRef === requiredReceipt.receiptRef && item.proofRef === requiredReceipt.proofRef
      && item.commandId === requiredReceipt.commandId && item.planBeforeHash === requiredReceipt.planBeforeHash
      && item.planAfterHash === requiredReceipt.planAfterHash)) foundReceipt = true;
    if (!fromHash) {
      const gitAnchor = snapshotMatchesGit(context, snapshot, file, edge.before)
        || (/^[a-f0-9]{40,64}$/.test(edge.baselineCommit || '') && snapshotMatchesGit(context, snapshot, file, edge.before, edge.baselineCommit));
      const createAnchor = matchesManagedCreate(context, file, edge.before, snapshot, resolver);
      const requiredCreateAnchor = requiredOpId
        ? matchesManagedCreate(context, file, edge.before, snapshot, resolver, requiredOpId) : false;
      if ((gitAnchor || createAnchor)
        && (!requiredOpId || visitedOpIds.has(requiredOpId) || requiredCreateAnchor)) return true;
    }
    current = edge.before;
    if (visited.has(current)) return false;
    visited.add(current);
  }
  return false;
}

function readCloseoutHistoryEdge(context, file, name, op, opRef) {
  const command = op.command;
  if ((Object.hasOwn(op, 'proofVersion') && op.proofVersion !== 1)
    || op.opId !== name.slice(0, -'.json'.length) || op.operation !== 'doc.closeout.apply' || op.phase !== 'apply'
    || op.file !== file || op.sessionId !== '' || op.notAuditDecision !== true
    || !/^sha256:[a-f0-9]{64}$/.test(String(op.beforeHash || ''))
    || !/^sha256:[a-f0-9]{64}$/.test(String(op.afterHash || ''))
    || command?.subcommand !== 'closeout' || command.phase !== 'apply') return null;
  const batch = Array.isArray(command.batch) ? command.batch : null;
  const members = batch || [command];
  if (!members.length || (batch && batch.length < 2)
    || new Set(members.map((item) => item?.receiptRef)).size !== members.length
    || new Set(members.map((item) => item?.proofRef)).size !== members.length
    || new Set(members.map((item) => item?.commandId)).size !== members.length) return null;
  const additional = command.additionalProofRefs;
  if (batch) {
    if (!Array.isArray(additional) || additional.length !== batch.length - 1
      || additional.some((ref, index) => ref !== batch[index + 1].proofRef)) return null;
  } else if (additional !== undefined && (!Array.isArray(additional) || additional.length !== 0)) return null;
  const first = members[0];
  if (command.receiptRef !== first.receiptRef || command.receiptId !== first.receiptId
    || command.proofRef !== first.proofRef || command.proofHash !== first.proofHash
    || command.commandId !== first.commandId || op.inputHash !== first.proofHash) return null;
  const declaredMembers = [];
  const receipts = [];
  for (const member of members) {
    if (!member || typeof member.receiptRef !== 'string' || typeof member.proofRef !== 'string'
      || typeof member.commandId !== 'string' || typeof member.receiptId !== 'string'
      || typeof member.proofHash !== 'string') return null;
    const loaded = readCloseoutReceiptForProposal({ repoRoot: context.root, targetPlan: file,
      receiptRef: member.receiptRef, closeoutProposal: context.closeoutProposal });
    if (!loaded.ok) return null;
    const receipt = loaded.receipt;
    const evidence = {
      receiptId: member.receiptId, receiptRef: member.receiptRef, proofRef: member.proofRef,
      proofHash: member.proofHash, commandId: member.commandId,
      commandSpecHash: receipt.commandSpecHash, scope: receipt.scope?.semanticId,
    };
    const history = validateCloseoutReceiptHistory({ repoRoot: context.root, targetPlan: file, evidence, receipt });
    if (!history.ok || receipt.receiptId !== member.receiptId || receipt.receiptRef !== member.receiptRef
      || receipt.proofRef !== member.proofRef || receipt.proofHash !== member.proofHash
      || receipt.commandId !== member.commandId || receipt.targetPlan !== file
      || receipt.planBeforeHash !== op.beforeHash || receipt.planAfterHash !== op.afterHash
      || receipt.allowedDelta.docOpProofRef !== opRef) return null;
    if (!validatePruningReceiptBinding({ repoRoot: context.root, receipt, operation: op,
      closeoutProposal: context.closeoutProposal }).ok) return null;
    declaredMembers.push(closeoutHistoryTuple(receipt));
    receipts.push(receipt);
  }
  const declared = new Set(declaredMembers);
  if (declared.size !== members.length) return null;
  return { op, opRef, members, receipts, declared };
}

function isTrustedCloseoutHistoryEdge(context, file, candidate, updateWitnesses, acceptanceItems, currentRawHash) {
  const { op, opRef, declared } = candidate;
  if (currentRawHash === op.afterHash) {
    const currentMembers = collectCloseoutWitnessMembers(context, file, op, opRef, acceptanceItems, false, 'pass');
    if (currentMembers && sameCloseoutHistoryMembers(declared, currentMembers)) return true;
  }
  const witnesses = updateWitnesses.filter((edge) => edge.before === op.afterHash
    && edge.migrationConsistent && edge.acceptanceMigration?.finalAcceptanceRequired === true
    && edge.acceptanceMigration.baseRawHash === op.afterHash
    && Array.isArray(edge.acceptanceMigration.invalidatedReceipts));
  return witnesses.some((edge) => {
    const snapshotMembers = collectCloseoutWitnessMembers(context, file, op, opRef, edge.acceptanceMigration.invalidatedReceipts, true);
    return snapshotMembers !== null && sameCloseoutHistoryMembers(declared, snapshotMembers);
  });
}

function isTrustedReplacementWitness(previous, next) {
  const command = next.op.command;
  if (next.op.beforeHash !== previous.op.afterHash || command.replaceStale !== true) return false;
  const replaced = new Set();
  let first = null;
  for (const member of next.members) {
    if (member.replacedReceiptRef === '') continue;
    if (typeof member.replacedReceiptRef !== 'string') return false;
    const receipt = previous.receipts.find((item) => item.receiptRef === member.replacedReceiptRef);
    if (!receipt || receipt.commandId !== member.commandId) return false;
    const tuple = closeoutHistoryTuple(receipt);
    if (replaced.has(tuple)) return false;
    replaced.add(tuple);
    first ||= receipt;
  }
  return first !== null && command.replacedReceiptId === first.receiptId
    && command.replacedReceiptRef === first.receiptRef
    && sameCloseoutHistoryMembers(previous.declared, replaced);
}

function isTrustedCloseoutAppendWitness(context, file, previous, next, rows, updateWitnesses = []) {
  if (next.op.beforeHash !== previous.op.afterHash || next.op.command.replaceStale !== false
    || next.op.command.replacedReceiptRef || next.op.command.replacedReceiptId || next.op.command.prunedHistory
    || next.members.some((member) => member.replacedReceiptRef)
    || next.receipts.some((receipt) => receipt.allowedDelta.prunedHistory)
    || previous.members.some((member) => next.members.some((item) => item.commandId === member.commandId))) return false;
  try {
    const view = getCloseoutProposalView(context.closeoutProposal, context.root);
    for (const candidate of [previous, next]) {
      const source = view?.readSource(candidate.opRef)
        || require('./Acceptance/AcceptanceRetirementReceipt.js').readSafeRetirementBytes(context.root, candidate.opRef);
      if (!source?.rawHash || candidate.receipts.some((receipt) => receipt.allowedDelta.environment.schemaVersion !== 3
        || receipt.allowedDelta.docOpRawHash !== source.rawHash)) return false;
    }
    const current = collectCloseoutWitnessMembers(context, file, previous.op, previous.opRef, rows, false, 'pass');
    if (current && sameCloseoutHistoryMembers(previous.declared, current)) return true;
    return updateWitnesses.some((edge) => {
      if (!edge.migrationConsistent || edge.acceptanceMigration?.finalAcceptanceRequired !== true
        || edge.acceptanceMigration.baseRawHash !== edge.before) return false;
      const prior = collectCloseoutWitnessMembers(context, file, previous.op, previous.opRef,
        edge.acceptanceMigration.invalidatedReceipts, true);
      return prior && sameCloseoutHistoryMembers(previous.declared, prior);
    });
  } catch { return false; }
}

function collectCloseoutWitnessMembers(context, file, op, opRef, rows, migrationSnapshot, expectedStatus = '') {
  const members = new Set();
  const seen = new Set();
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    if (!migrationSnapshot && expectedStatus && row?.status !== expectedStatus) continue;
    const evidence = migrationSnapshot ? row : row?.evidence;
    if (!evidence) { if (migrationSnapshot) return null; continue; }
    const receiptIdentity = ['receiptId', 'receiptRef'].some((field) => Object.hasOwn(evidence, field));
    if (!receiptIdentity) continue;
    const identityFields = ['receiptId', 'receiptRef', 'proofRef', 'proofHash'];
    if (identityFields.some((field) => typeof evidence[field] !== 'string' || !evidence[field])
      || typeof evidence.commandId !== 'string' || !evidence.commandId) return null;
    const loaded = readCloseoutReceiptForProposal({ repoRoot: context.root, targetPlan: file,
      receiptRef: evidence.receiptRef, closeoutProposal: context.closeoutProposal });
    if (!loaded.ok) return null;
    const receipt = loaded.receipt;
    const proof = readAcceptanceProof({ repoRoot: context.root, proofRef: receipt.proofRef });
    if (!proof.ok) return null;
    if (migrationSnapshot && (row.receiptRawHash !== loaded.rawHash || row.proofRawHash !== proof.rawHash)) return null;
    const history = validateCloseoutReceiptHistory({ repoRoot: context.root, targetPlan: file, evidence, receipt });
    if (!history.ok) return null;
    const tuple = closeoutHistoryTuple(receipt);
    if (seen.has(tuple)) return null;
    seen.add(tuple);
    if (receipt.targetPlan !== file || receipt.planBeforeHash !== op.beforeHash
      || receipt.planAfterHash !== op.afterHash || receipt.allowedDelta.docOpProofRef !== opRef) continue;
    if (!migrationSnapshot && expectedStatus && evidence.invalidatedBy) return null;
    members.add(tuple);
  }
  return members;
}

function closeoutHistoryTuple(receipt) {
  return JSON.stringify([receipt.receiptId, receipt.receiptRef, receipt.proofRef, receipt.proofHash, receipt.commandId]);
}

function sameCloseoutHistoryMembers(expected, actual) {
  return actual.size === expected.size && [...expected].every((item) => actual.has(item));
}

function matchesManagedCreate(context, file, hash, suppliedSnapshot, suppliedResolver, requiredOpId = '') {
  const snapshot = suppliedSnapshot === undefined ? readRawProofSnapshot(context) : suppliedSnapshot;
  if (!snapshot) return false;
  const resolver = suppliedResolver || createDocSessionBindingResolver(context, snapshot.entries.map(({ name, op }) => ({ filePath: path.join(context.hostRoot, 'doc-ops', name), payload: op })), { file });
  const matched = matchesManagedCreateInRound(context, file, hash, snapshot, resolver, requiredOpId);
  return suppliedResolver ? matched : resolver.finish().ok && matched;
}
function matchesManagedCreateInRound(context, file, hash, snapshot, resolver, requiredOpId = '') {
  for (const { name, op } of snapshot.entries) {
    if (typeof op.file !== 'string' || !matchesDocFilePath(context.root, op.file, file)
      || op.operation !== 'doc.create.apply' || op.afterHash !== hash || `${op.opId}.json` !== name
      || (requiredOpId && op.opId !== requiredOpId)) continue;
    const resolved = resolver(op, { filePath: path.join(context.hostRoot, 'doc-ops', name), payload: op });
    if (verifyResolvedDocTerminal(op, resolved, context.root, { allowLegacyCreate: true })) return true;
  }
  return false;
}

function readRawProofSnapshot(context) {
  const directory = path.join(context.hostRoot, 'doc-ops');
  try {
    const directoryStat = fs.lstatSync(directory, { bigint: true });
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return null;
    const names = fs.readdirSync(directory);
    if (names.length > 4096) return null;
    const entries = [];
    const identities = new Map();
    for (const name of names) {
      if (!/^docop_[a-zA-Z0-9_-]+\.json$/.test(name)) continue;
      try {
        const target = path.join(directory, name);
        const stat = fs.lstatSync(target, { bigint: true });
        identities.set(target, stat);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > 1024n * 1024n) continue;
        const bytes = fs.readFileSync(target);
        const op = JSON.parse(bytes.toString('utf8'));
        if (!op || typeof op !== 'object' || Array.isArray(op)) continue;
        entries.push({ name, op, rawHash: hashRawDocumentContent(bytes) });
      } catch { continue; }
    }
    return { entries, names, sessions: new Map(), git: new Map(), directory, directoryStat, identities };
  } catch { return null; }
}

function snapshotMatchesGit(context, snapshot, file, hash, ref = 'HEAD') {
  const key = JSON.stringify([file, hash, ref]);
  if (!snapshot.git.has(key)) snapshot.git.set(key, matchesGitPlan(context.root, file, hash, ref));
  return snapshot.git.get(key);
}

function createDocRawChainReader(context, file) {
  const git = new Map();
  let snapshot;
  let scheduled = false;
  const beginRound = () => {
    if (scheduled) return;
    scheduled = true;
    // 只共享同步调用栈的候选快照，await 后重读；验证结果不进入缓存。
    queueMicrotask(() => { snapshot = undefined; git.clear(); scheduled = false; });
  };
  const read = () => {
    beginRound();
    if (snapshot && !rawProofSnapshotUnchanged(snapshot)) { snapshot = undefined; git.clear(); }
    if (!snapshot) snapshot = readRawProofSnapshot(context);
    return snapshot;
  };
  return {
    hasManagedRawChain: (fromHash, toHash, items, requiredOpId = '') => hasManagedRawChain(context, file, fromHash, toHash, items, read(), requiredOpId),
    hasHeadBoundRefreshContinuation: (headHash, beforeHash, currentHash, items, requiredOpId = '') => {
      try {
        const currentSnapshot = read();
        if (!currentSnapshot) return false;
        const resolver = createDocSessionBindingResolver(context, currentSnapshot.entries.map(({ name, op }) => ({
          filePath: path.join(context.hostRoot, 'doc-ops', name), payload: op,
        })), { file });
        const matched = hasHeadBoundRefreshContinuationInRound(context, file, headHash, beforeHash, currentHash, items,
          currentSnapshot, resolver, requiredOpId);
        return resolver.finish().ok && matched && rawProofSnapshotUnchanged(currentSnapshot);
      } catch { return false; }
    },
    matchesManagedCreate: (hash, requiredOpId = '') => matchesManagedCreate(context, file, hash, read(), undefined, requiredOpId),
    matchesGitPlan: (hash, ref) => {
      beginRound();
      const key = JSON.stringify([hash, ref]);
      if (!git.has(key)) git.set(key, matchesGitPlan(context.root, file, hash, ref));
      return git.get(key);
    },
  };
}

function rawProofSnapshotUnchanged(snapshot) {
  try {
    if (!sameDocFileIdentity(snapshot.directoryStat, fs.lstatSync(snapshot.directory, { bigint: true }))) return false;
    for (const [target, stat] of snapshot.identities) {
      if (!sameDocFileIdentity(stat, fs.lstatSync(target, { bigint: true }))) return false;
    }
    return true;
  } catch { return false; }
}

module.exports = { createDocRawChainReader, acceptanceRecordId, matchesGitPlan, hasManagedRawChain, hasFreshLossReceiptChain, matchesManagedCreate,
  readCloseoutHistoryEdge, isTrustedCloseoutHistoryEdge, isTrustedReplacementWitness, isTrustedCloseoutAppendWitness,
  isHeadBoundRefreshPayload };
