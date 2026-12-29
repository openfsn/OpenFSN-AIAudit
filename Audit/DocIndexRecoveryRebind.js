// @aiep state-recovery-naming-and-identity-continuation-plan#feature/identity-rebind
const path = require('path');
const { isDeepStrictEqual } = require('util');
const { normalizeRepoRelativePath, resolveManagedDocTarget } = require('./DocTargetResolver.js');
const { parseStrictJson } = require('./DocMigrationOrigin.js');
const { hashRawDocumentContent, createDocOperationId, buildDocOperationProof, writeDocOperation } = require('./DocOperationProof.js');
const { withDocWriteLock } = require('./DocManagedWriteLock.js');
const { IDENTITY_SCHEMA, IDENTITY_OPERATION, PROOF_SCHEMA, readIdentityInputBytes } = require('./DocRecoveryIdentityProof.js');
const { verifyIndexRecoveryProofGroup, readDocProofEntries } = require('./Rules/DocWriteProofRules.js');

function readIdentityManifest(context, input) {
  const normalized = normalizeRepoRelativePath(input);
  if (normalized.error || !/\.json$/i.test(normalized.value || '')) return { handled: false };
  try {
    const raw = readIdentityInputBytes(context.root, normalized.value);
    if (!raw.ok) return { handled: false };
    const text = raw.bytes.toString('utf8');
    const parsed = parseStrictJson(text);
    if (!parsed.ok || !Buffer.from(text).equals(raw.bytes) || parsed.value?.schema !== IDENTITY_SCHEMA) return { handled: false };
    return { handled: true, manifest: parsed.value, manifestPath: normalized.value, manifestRawHash: hashRawDocumentContent(raw.bytes) };
  } catch { return { handled: false }; }
}

function reject(phase, code, extra = {}) {
  return { command: 'doc repair-index', operation: 'index-repair', phase, ok: false, code,
    message: '显式状态恢复身份重绑定验证失败；保留原正文、归档和 proof，拒绝追加迁移证明。',
    failureKind: 'validation-failed', exitCode: 2, ...extra };
}

async function runIdentityRebind(context, options, manifestInput) {
  const phase = options.apply === true ? 'apply' : 'preview';
  const normalized = normalizeRepoRelativePath(options.file);
  const manifest = manifestInput.manifest;
  if (normalized.error || normalized.value !== manifest.indexFile) return reject(phase, 'identity-index-file-invalid');
  if (!context.hostRoot || path.resolve(context.hostRoot) !== path.resolve(context.root, '.openfsn/aiaudit')) return reject(phase, 'identity-host-root-invalid');
  if (phase === 'apply' && !options.previewHash) return reject(phase, 'identity-preview-hash-required');
  const entries = readDocProofEntries(context.root);
  const group = verifyIndexRecoveryProofGroup(context, manifest.recoveryRootOpId, entries, manifestInput);
  if (!group.ok) return reject(phase, group.code, { file: String(group.file || manifest.indexFile).slice(0, 240),
    ...(group.reference ? { reference: String(group.reference).slice(0, 240) } : {}), ...(group.causeCode ? { causeCode: group.causeCode } : {}) });
  const identity = group.identity;
  for (const target of group.targets) {
    const managed = await resolveManagedDocTarget({ context, file: target.file, mode: 'read' });
    if (!managed.managed || !managed.valid || managed.template !== manifest.template) return reject(phase, 'identity-target-gate-invalid', { file: target.file });
  }
  const summary = { command: 'doc repair-index', operation: 'index-repair', phase, ok: true, file: manifest.indexFile,
    template: manifest.template, previewHash: identity.previewHash, manifestRawHash: identity.manifestRawHash,
    beforeHash: group.root.afterHash, afterHash: identity.identityLiveInputs.find((entry) => entry.file === manifest.indexFile).rawHash,
    rebindings: manifest.rebindings, applied: false };
  if (phase === 'preview') return { ...summary, message: '显式身份重绑定预览已验证完整原恢复组、归档、新建及记录字节守恒；当前未写入。' };
  if (options.previewHash !== identity.previewHash) return reject(phase, 'identity-preview-stale', { expectedPreviewHash: identity.previewHash });
  return withDocWriteLock({ repoRoot: context.root, hostRoot: context.hostRoot, file: manifest.indexFile }, () => {
    const opId = createDocOperationId();
    const proof = buildDocOperationProof({ opId, operation: IDENTITY_OPERATION, phase: 'apply', file: '',
      template: manifest.template, templateHash: group.root.templateHash, beforeHash: summary.beforeHash, afterHash: summary.afterHash,
      inputHash: identity.inputHash, previewHash: identity.previewHash, sessionId: '', reason: '显式保留旧恢复身份及归档，按完整记录字节守恒桥接合法新根身份。',
      command: { subcommand: 'repair-index', file: manifest.indexFile, apply: true, previewHash: identity.previewHash, manifest: manifestInput.manifestPath },
      identitySchema: PROOF_SCHEMA, identityManifest: manifest, manifestRawHash: identity.manifestRawHash,
      identityInputs: identity.identityInputs, identityLiveInputs: identity.identityLiveInputs, identityCapsules: identity.identityCapsules,
      identityIndexCapsule: identity.identityIndexCapsule, identityReferenceCapsules: identity.identityReferenceCapsules, identityTemplateRawHash: identity.identityTemplateRawHash });
    let conflictCode = '';
    function beforeCommit() {
      const currentManifest = readIdentityManifest(context, manifestInput.manifestPath);
      if (!currentManifest.handled || currentManifest.manifestRawHash !== manifestInput.manifestRawHash) {
        conflictCode = 'identity-manifest-changed'; return { ok: false, code: conflictCode };
      }
      const current = verifyIndexRecoveryProofGroup(context, manifest.recoveryRootOpId, readDocProofEntries(context.root), currentManifest);
      if (!current.ok || current.root.templateHash !== group.root.templateHash
        || current.identity.previewHash !== identity.previewHash
        || !isDeepStrictEqual(current.identity.currentLiveInputs, identity.currentLiveInputs)) {
        conflictCode = current.code || 'identity-inputs-changed'; return { ok: false, code: conflictCode };
      }
      return { ok: true };
    }
    try { writeDocOperation(context.hostRoot, opId, proof, { create: true, beforeCommit }); }
    catch (error) { return reject(phase, conflictCode || error.code || 'identity-proof-write-failed', { recoveryRequired: Boolean(error.createdIdentity), opId }); }
    return { ...summary, applied: true, opId, message: '已独占追加一个显式身份重绑定 proof；旧 proof、归档和全部文档原字节保持。' };
  });
}

module.exports = { readIdentityManifest, runIdentityRebind };
