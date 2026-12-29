// @aiep portable-session-binding-and-worktree-recovery-plan#feature/portable-capsule
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { isDeepStrictEqual } = require('util');
const { hashRawDocumentContent } = require('./DocOperationProof.js');
const { hashDocInput, verifyDocSessionBinding } = require('./DocOperationBinding.js');
const { createDocSessionStore } = require('./DocSessionStore.js');
const { parseStrictJson } = require('./DocMigrationOrigin.js');
const { sameDocFileIdentity, sameDocRepoRootIdentity } = require('./DocFileIdentity.js');
const { matchesDocFilePath } = require('./DocProofFileIdentity.js');

const ADOPTION_OPERATION = 'doc.sessions.adopt.apply';
const ADOPTION_SCHEMA = 'DocSessionBindingAdoptionV1';
const CAPSULE_SCHEMA = 'DocSessionBindingCapsuleV1';
const HISTORY_ONLY_MAX_PATCH = 37;
// 8cfd24b (0.1.53) 为最后一个未在 doc.create 会话写入 previewRawHash/afterRawHash 的版本，0.1.54+ 已写 raw 哈希。
const LEGACY_PRE_RAW_CREATE_MAX_PATCH = 53;
function parseZeroOnePatch(version) {
  if (typeof version !== 'string') return null;
  const match = /^0\.1\.(0|[1-9]\d*)$/.exec(version);
  return match ? Number(match[1]) : null;
}
function isHistoryOnlyVersion(version) {
  const patch = parseZeroOnePatch(version);
  return patch !== null && patch <= HISTORY_ONLY_MAX_PATCH;
}
function isLegacyPreRawCreateHistory(proof) {
  const patch = parseZeroOnePatch(proof?.engineSnapshot?.engineVersion);
  return patch !== null && patch > HISTORY_ONLY_MAX_PATCH && patch <= LEGACY_PRE_RAW_CREATE_MAX_PATCH
    && proof?.operation === 'doc.create.apply';
}
const HASH = /^sha256:[a-f0-9]{64}$/;
const OID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const OPID = /^docop_[A-Za-z0-9_-]{1,160}$/;
const SESSIONID = /^[a-z][a-z0-9]{2,31}_[a-z0-9_]{8,80}$/;
const PROOF_ROOT = '.openfsn/aiaudit/doc-ops';
const invalid = (code) => ({ ok: false, code });
function object(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function keys(value, expected) { return object(value) && isDeepStrictEqual(Object.keys(value).sort(), [...expected].sort()); }
function localPath(a, b) { return process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b); }
function safePath(value) { return typeof value === 'string' && value && !/[\\\u0000-\u001f\u007f:]/.test(value) && !value.startsWith('/') && value.split('/').every(part => part && part !== '.' && part !== '..'); }
function git(root, args, encoding = 'utf8') { return spawnSync('git', args, { cwd: root, encoding, maxBuffer: 2 * 1024 * 1024, windowsHide: true, shell: false }); }
function identity(stat) { return Object.fromEntries(['dev','ino','size','nlink','mtimeNs','ctimeNs'].map(key => [key, String(stat[key])])); }

function readStrictFile(root, relative) {
  if (!safePath(relative)) return invalid('portable-path-invalid');
  let fd;
  try {
    const absolute = path.resolve(root, relative);
    let current = path.resolve(root);
    if (!localPath(fs.realpathSync(current), current) || fs.lstatSync(current).isSymbolicLink()) return invalid('portable-path-unsafe');
    for (const segment of relative.split('/')) {
      current = path.join(current, segment);
      if (fs.lstatSync(current).isSymbolicLink() || !localPath(fs.realpathSync(current), current)) return invalid('portable-path-unsafe');
    }
    const pre = fs.lstatSync(absolute, { bigint: true });
    if (!pre.isFile() || pre.nlink !== 1n || pre.size > 1024n * 1024n) return invalid('portable-path-unsafe');
    fd = fs.openSync(absolute, fs.constants.O_RDONLY | Number(fs.constants.O_NOFOLLOW || 0));
    const before = fs.fstatSync(fd, { bigint: true });
    const bytes = fs.readFileSync(fd);
    const after = fs.fstatSync(fd, { bigint: true });
    const post = fs.lstatSync(absolute, { bigint: true });
    if (!sameDocFileIdentity(pre, post) || !sameDocFileIdentity(before, after) || !sameDocFileIdentity(after, post, { crossStatApis: true })) return invalid('portable-read-race');
    const text = bytes.toString('utf8');
    if (text.startsWith('\uFEFF') || !Buffer.from(text).equals(bytes)) return invalid('portable-utf8-invalid');
    const parsed = parseStrictJson(text);
    if (!parsed.ok || !object(parsed.value)) return invalid('portable-json-invalid');
    return { ok: true, payload: parsed.value, bytes, rawHash: hashRawDocumentContent(bytes), identity: identity(post) };
  } catch (error) { return invalid(error?.code === 'ENOENT' ? 'portable-missing' : 'portable-path-unsafe'); }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

function readPortableProofEntry(root, entry) {
  const opId = entry?.payload?.opId;
  if (!OPID.test(opId || '')) return invalid('portable-proof-id-invalid');
  const proofPath = `${PROOF_ROOT}/${opId}.json`;
  if (!localPath(path.resolve(root, proofPath), path.resolve(entry.filePath || ''))) return invalid('portable-proof-path-invalid');
  const read = readStrictFile(root, proofPath);
  if (!read.ok || !isDeepStrictEqual(read.payload, entry.payload)) return invalid(read.ok ? 'portable-proof-payload-mismatch' : read.code);
  return { ...read, proofPath };
}

function gitAnchor(root, proofPath, bytes) {
  const commit = git(root, ['rev-parse','--verify','HEAD']);
  const blob = git(root, ['rev-parse','--verify',`HEAD:${proofPath}`]);
  const content = git(root, ['show',`HEAD:${proofPath}`], null);
  if (commit.status !== 0 || blob.status !== 0 || content.status !== 0 || !content.stdout.equals(bytes)
    || !OID.test(commit.stdout.trim()) || !OID.test(blob.stdout.trim())) return invalid('portable-head-blob-mismatch');
  return { ok: true, anchor: { commit: commit.stdout.trim(), blobOid: blob.stdout.trim(), proofPath } };
}
function originCommit(root) {
  const commit=git(root,['rev-parse','--verify','HEAD']);
  return commit.status === 0 && OID.test(commit.stdout.trim()) ? commit.stdout.trim() : null;
}
function hasOriginAncestor(root,commit) {
  return typeof commit === 'string' && OID.test(commit)
    && git(root,['merge-base','--is-ancestor',commit,'HEAD']).status === 0;
}

function matchesTerminalMetadata(proof, session, { allowLegacyCommand = true } = {}) {
  const subcommand = session.operation === 'doc.update' ? 'update' : 'create';
  const fixtureLegacyCommand = allowLegacyCommand && proof.proofVersion === 2 && !Object.hasOwn(proof, 'sessionBindingCapsule')
    && !Object.hasOwn(proof.command || {}, 'subcommand') && !HASH.test(proof.templateHash || '');
  if (!['doc.create.apply','doc.update.apply'].includes(proof.operation) || proof.phase !== 'apply'
    || session.operation !== proof.operation.slice(0,-6) || session.status !== 'applied' || session.phase !== 'apply'
    || proof.sessionId !== session.id || proof.opId !== session.opId
    || proof.file !== session.file || proof.template !== session.templateId || proof.templateHash !== session.templateHash
    || !isDeepStrictEqual(proof.engineSnapshot || null, session.engineSnapshot || null)
    || proof.previewHash !== session.previewHash || proof.inputHash !== session.inputHash
    || proof.command?.sessionId !== session.id || proof.command?.phase !== 'apply'
    || (proof.command?.subcommand !== subcommand && !fixtureLegacyCommand)
    || !isDeepStrictEqual(proof.acceptanceMigration || null,session.acceptanceMigration || null)) return false;
  return session.operation !== 'doc.update' || (proof.command.section === session.section && proof.command.action === session.action);
}

function strictTerminalFields(proof, session, options) {
  if (isHistoryOnlyVersion(proof.engineSnapshot?.engineVersion) || isLegacyPreRawCreateHistory(proof)
    || !matchesTerminalMetadata(proof, session, options)) return false;
  return matchesRawHashes(proof, session);
}

function matchesRawHashes(proof, session) {
  if (session.operation === 'doc.update') return HASH.test(proof.beforeHash || '') && HASH.test(proof.afterHash || '')
    && proof.beforeHash === session.baseRawHash
    && proof.afterHash === session.previewRawHash && proof.afterHash === session.afterRawHash;
  return HASH.test(proof.afterHash || '') && proof.beforeHash === null
    && proof.afterHash === session.previewRawHash && proof.afterHash === session.afterRawHash;
}

function strictTerminal(proof, session, root) {
  if (!session || !sameDocRepoRootIdentity(session.repoRoot, root) || !verifyDocSessionBinding(proof, session, root)) return false;
  return strictTerminalFields(proof, session);
}

function matchesCanonicalInputHash(proof, session) {
  if (proof.inputHash === hashDocInput(session.answers)) return true;
  // 0.1.33/0.1.34 replace-record 会话将 recordId 与 answers 一并计入 inputHash。
  return session.action === 'replace-record' && typeof session.recordId === 'string' && session.recordId.length > 0
    && proof.inputHash === hashDocInput({ recordId: session.recordId, answers: session.answers });
}

function matchesLocalHistory(proof, session, root) {
  const version = proof.engineSnapshot?.engineVersion;
  // 仅放行 <=0.1.37 历史证明，或 0.1.38–0.1.53 冻结 doc.create.apply，防止 0.1.38+ update 与 0.1.54+ create 降级绕过。
  if (!session || (!isHistoryOnlyVersion(version) && !isLegacyPreRawCreateHistory(proof))
    || Object.hasOwn(proof, 'proofVersion')
    || Object.hasOwn(proof, 'sessionBindingCapsule') || !validProofMetadata(proof)
    || !sameDocRepoRootIdentity(session.repoRoot, root) || !matchesTerminalMetadata(proof, session)
    || !object(session.answers)) return false;
  // 3c08430 中只有 update 同时保存原始和归一化摘要，缺少 raw 字段也不能回退。
  if (version === '0.1.36' && session.operation === 'doc.update') {
    if (!matchesRawHashes(proof, session) || !HASH.test(session.baseHash || '')
      || session.previewHash !== session.afterHash || !session.section || !session.action) return false;
    if (session.action !== 'replace-record') return proof.inputHash === hashDocInput(session.answers);
    const { recordId, answers, oldLineHash } = session;
    return session.section === 'acceptanceRecords' && typeof recordId === 'string' && recordId.length > 0
      && proof.command.recordId === recordId
      && HASH.test(oldLineHash || '') && proof.command.oldLineHash === oldLineHash
      && typeof answers.record === 'string' && !/[\r\n]/.test(answers.record)
      && /^-\s+test\/([a-z0-9][a-z0-9-]*):\s+/i.exec(answers.record)?.[1] === recordId
      && proof.command.newLineHash === hashRawDocumentContent(answers.record)
      && proof.inputHash === hashDocInput({ recordId, answers });
  }
  if (['baseRawHash', 'previewRawHash', 'afterRawHash'].some((key) => Object.hasOwn(session, key))
    || !matchesCanonicalInputHash(proof, session)) return false;
  // 0.1.38–0.1.53 doc.create 含 fast-explicit 路径，严格区分省略键与 fast-explicit，禁止 '' 与省略混用。
  if (session.operation === 'doc.create') {
    const hasMode = Object.hasOwn(session, 'applyMode');
    const validMode = hasMode
      ? session.applyMode === 'fast-explicit' && proof.applyMode === 'fast-explicit' && proof.command?.applyMode === 'fast-explicit'
      : !Object.hasOwn(proof, 'applyMode') && !Object.hasOwn(proof.command || {}, 'applyMode');
    if (!validMode) return false;
  }
  return proof.beforeHash === session.baseHash && proof.afterHash === session.previewHash
    && proof.afterHash === session.afterHash;
}

function proofMetadata(proof) {
  return { proofVersion: Object.hasOwn(proof,'proofVersion') ? proof.proofVersion : null,
    operations: Object.hasOwn(proof,'operations') ? proof.operations : null,
    operationsHash: Object.hasOwn(proof,'operationsHash') ? proof.operationsHash : null,
    engineSnapshotHash: hashDocInput({ value:proof.engineSnapshot || null }), acceptanceMigrationHash: hashDocInput({ value:proof.acceptanceMigration || null }),
    commandHash: hashDocInput({ value:proof.command || null }) };
}
function sessionMetadata(proof, root) {
  return { id: proof.sessionId, operation: proof.operation.slice(0,-6), repoRoot: root, status:'applied', phase:'apply',
    opId:proof.opId,file:proof.file,templateId:proof.template,templateHash:proof.templateHash,previewHash:proof.previewHash,
    baseRawHash:proof.beforeHash,previewRawHash:proof.afterHash,afterRawHash:proof.afterHash,inputHash:proof.inputHash,
    section:proof.operation === 'doc.update.apply' ? proof.command?.section : '', action:proof.operation === 'doc.update.apply' ? proof.command?.action : '' };
}

function validProofMetadata(proof) {
  if (!object(proof) || !['doc.create.apply','doc.update.apply'].includes(proof.operation) || proof.phase !== 'apply'
    || !OPID.test(proof.opId || '') || !SESSIONID.test(proof.sessionId || '') || !safePath(proof.file)
    || typeof proof.template !== 'string' || !proof.template || !HASH.test(proof.templateHash || '')
    || !HASH.test(proof.inputHash || '') || !HASH.test(proof.previewHash || '') || !HASH.test(proof.afterHash || '')
    || !object(proof.command) || proof.command.sessionId !== proof.sessionId || proof.command.phase !== 'apply'
    || proof.command.subcommand !== (proof.operation === 'doc.update.apply' ? 'update' : 'create')) return false;
  if (proof.operation === 'doc.create.apply' ? proof.beforeHash !== null : !HASH.test(proof.beforeHash || '')) return false;
  if (proof.operation === 'doc.update.apply' && (typeof proof.command.section !== 'string' || typeof proof.command.action !== 'string')) return false;
  if (Object.hasOwn(proof,'proofVersion') && ![1,2].includes(proof.proofVersion)) return false;
  if (proof.proofVersion !== 2) return !Object.hasOwn(proof,'operations') && !Object.hasOwn(proof,'operationsHash');
  if (!Array.isArray(proof.operations) || !proof.operations.length || proof.operations.length > 32
    || proof.operationsHash !== hashDocInput(proof.operations)) return false;
  return proof.operations.every((op,index) => keys(op,['ordinal','section','action','fields','inputHash',...(Object.hasOwn(op || {},'selector') ? ['selector'] : [])])
    && op.ordinal === index && typeof op.section === 'string' && typeof op.action === 'string' && HASH.test(op.inputHash || '')
    && Array.isArray(op.fields) && op.fields.every(field => typeof field === 'string')
    && isDeepStrictEqual(op.fields,[...new Set(op.fields)].sort())
    && (!Object.hasOwn(op,'selector') || (keys(op.selector,['recordId']) && typeof op.selector.recordId === 'string')));
}

function buildDocSessionBindingCapsule(proof, terminalSession) {
  if (!validProofMetadata(proof) || !strictTerminal(proof, terminalSession, terminalSession?.repoRoot)) throw new Error('doc-session-capsule-binding-invalid');
  return { schema:CAPSULE_SCHEMA,originCommit:originCommit(terminalSession.repoRoot),session:sessionMetadata(proof,terminalSession.repoRoot),binding:proofMetadata(proof) };
}
function validateCapsule(proof, capsule) {
  return validProofMetadata(proof) && keys(capsule,['schema','originCommit','session','binding']) && capsule.schema === CAPSULE_SCHEMA
    && (capsule.originCommit === null || (typeof capsule.originCommit === 'string' && OID.test(capsule.originCommit)))
    && typeof capsule.session?.repoRoot === 'string' && path.isAbsolute(capsule.session.repoRoot)
    && isDeepStrictEqual(capsule.session,sessionMetadata(proof,capsule.session.repoRoot))
    && isDeepStrictEqual(capsule.binding,proofMetadata(proof));
}
function portableSession(proof, capsule, root) {
  return { ...capsule.session, repoRoot:root, engineSnapshot:proof.engineSnapshot || null,
    acceptanceMigration:proof.acceptanceMigration || null, afterHash:proof.afterHash };
}

function registeredSource(root, sourceRoot) {
  try {
    if (typeof sourceRoot !== 'string' || !path.isAbsolute(sourceRoot) || !localPath(fs.realpathSync(sourceRoot),sourceRoot)) return false;
    const currentCommon = git(root,['rev-parse','--path-format=absolute','--git-common-dir']);
    const sourceCommon = git(sourceRoot,['rev-parse','--path-format=absolute','--git-common-dir']);
    const top = git(sourceRoot,['rev-parse','--show-toplevel']);
    const list = git(root,['worktree','list','--porcelain','-z']);
    return currentCommon.status === 0 && sourceCommon.status === 0 && top.status === 0 && list.status === 0
      && localPath(fs.realpathSync(currentCommon.stdout.trim()),fs.realpathSync(sourceCommon.stdout.trim()))
      && localPath(top.stdout.trim(),sourceRoot)
      && list.stdout.split('\0').some(line => line.startsWith('worktree ') && localPath(line.slice(9),sourceRoot));
  } catch { return false; }
}
function sourceBinding(context, proofEntry, sourceRoot) {
  const target = readPortableProofEntry(context.root,proofEntry);
  if (!target.ok) return target;
  const anchor = gitAnchor(context.root,target.proofPath,target.bytes);
  if ((!anchor.ok && (!localPath(context.root,sourceRoot) || target.payload.proofVersion !== 2))
    || !registeredSource(context.root,sourceRoot)) return invalid(!anchor.ok ? anchor.code : 'session-adoption-source-not-registered');
  const source = readStrictFile(sourceRoot,target.proofPath);
  if (!source.ok || !source.bytes.equals(target.bytes)) return invalid('session-adoption-source-proof-mismatch');
  const proof = target.payload;
  if (!SESSIONID.test(proof.sessionId || '')) return invalid('session-adoption-session-id-invalid');
  const sessionRead = readStrictFile(sourceRoot,`.openfsn/aiaudit/doc-sessions/${proof.sessionId}.json`);
  if (!sessionRead.ok) return sessionRead;
  let loaded;
  try { loaded = createDocSessionStore(path.join(sourceRoot,'.openfsn/aiaudit')).load(proof.sessionId,{allowExpiredRecovery:true}); }
  catch { return invalid('session-adoption-source-session-invalid'); }
  if (!loaded.ok || !isDeepStrictEqual(loaded.session,sessionRead.payload) || !strictTerminal(proof,loaded.session,sourceRoot)) return invalid('session-adoption-source-session-invalid');
  let portableBinding;
  try { portableBinding = buildDocSessionBindingCapsule(proof,loaded.session); } catch { return invalid('session-adoption-capsule-invalid'); }
  return { ok:true,session:loaded.session,binding:{opId:proof.opId,sessionId:proof.sessionId,proofPath:target.proofPath,
    sourceRepoRoot:sourceRoot,sourceSessionRawHash:sessionRead.rawHash,sourceProofRawHash:source.rawHash,
    sourceProofIdentity:source.identity,sourceSessionIdentity:sessionRead.identity,gitAnchor:anchor.ok ? anchor.anchor : null,portableBinding} };
}
function buildLegacySessionBinding(context,proofEntry,sourceRepoRoot) { return sourceBinding(context,proofEntry,sourceRepoRoot); }
function verifyLegacySessionBinding(context,proofEntry,binding,{frozen=false}={}) {
  const expected=['opId','sessionId','proofPath','sourceRepoRoot','sourceSessionRawHash','sourceProofRawHash','sourceProofIdentity','sourceSessionIdentity','gitAnchor','portableBinding'];
  if (!keys(binding,expected) || !HASH.test(binding.sourceSessionRawHash || '') || !HASH.test(binding.sourceProofRawHash || '')
    || (binding.gitAnchor !== null && (!keys(binding.gitAnchor,['commit','blobOid','proofPath']) || !OID.test(binding.gitAnchor.commit || '') || !OID.test(binding.gitAnchor.blobOid || '')))
    || ![binding.sourceProofIdentity,binding.sourceSessionIdentity].every(value => keys(value,['dev','ino','size','nlink','mtimeNs','ctimeNs'])
      && Object.values(value).every(item => typeof item === 'string' && /^-?\d+$/.test(item)) && value.nlink === '1')
    || !validateCapsule(proofEntry.payload,binding.portableBinding) || binding.portableBinding.session.repoRoot !== binding.sourceRepoRoot) return invalid('session-adoption-binding-invalid');
  const target=readPortableProofEntry(context.root,proofEntry);
  if (!target.ok) return target;
  if (binding.opId !== target.payload.opId || binding.sessionId !== target.payload.sessionId || binding.proofPath !== target.proofPath
    || (binding.gitAnchor && binding.gitAnchor.proofPath !== target.proofPath) || binding.sourceProofRawHash !== target.rawHash) return invalid('session-adoption-binding-mismatch');
  const anchor=gitAnchor(context.root,target.proofPath,target.bytes);
  if ((frozen || binding.gitAnchor || !localPath(context.root,binding.sourceRepoRoot)) && !anchor.ok) return invalid('session-adoption-head-mismatch');
  if (binding.gitAnchor) {
    if (anchor.anchor.blobOid !== binding.gitAnchor.blobOid) return invalid('session-adoption-head-mismatch');
    if (!hasOriginAncestor(context.root,binding.gitAnchor.commit)) return invalid('session-adoption-origin-ancestor-missing');
    const oldBlob=git(context.root,['show',`${binding.gitAnchor.commit}:${target.proofPath}`],null);
    if (oldBlob.status !== 0 || !oldBlob.stdout.equals(target.bytes)) return invalid('session-adoption-git-anchor-invalid');
  } else if (!frozen && !localPath(context.root,binding.sourceRepoRoot)) return invalid('session-adoption-unanchored-source');
  else if (frozen && !hasOriginAncestor(context.root,binding.portableBinding.originCommit)) return invalid('session-adoption-origin-ancestor-missing');
  if (!frozen) {
    const live=sourceBinding(context,proofEntry,binding.sourceRepoRoot);
    if (!live.ok) return live;
    // HEAD 可向前推进，来源原始字节和文件身份必须始终等于预览。
    const comparable={...live.binding,gitAnchor:binding.gitAnchor};
    const previousOrigin=binding.portableBinding.originCommit;
    if (previousOrigin !== null && hasOriginAncestor(binding.sourceRepoRoot,previousOrigin)
      && hasOriginAncestor(context.root,previousOrigin)) comparable.portableBinding={...comparable.portableBinding,originCommit:previousOrigin};
    if (!isDeepStrictEqual(comparable,binding)) return invalid('session-adoption-source-changed');
  }
  return {ok:true,session:portableSession(target.payload,binding.portableBinding,context.root),source:'adopted'};
}

function verifyDocSessionAdoptionRecord(context,adoptionEntry) {
  const read=readPortableProofEntry(context.root,adoptionEntry);
  if (!read.ok) return read;
  const adoption=read.payload;
  if (adoption.operation !== ADOPTION_OPERATION || adoption.schema !== ADOPTION_SCHEMA || adoption.phase !== 'apply'
    || (Object.hasOwn(adoption,'proofVersion') && adoption.proofVersion !== 1)
    || !safePath(adoption.file) || !Array.isArray(adoption.entries) || !adoption.entries.length || adoption.entries.length > 4096
    || new Set(adoption.entries.map(item=>item?.opId)).size !== adoption.entries.length
    || !HASH.test(adoption.previewHash || '') || !HASH.test(adoption.inputHash || '')
    || !HASH.test(adoption.manifestRawHash || '') || !HASH.test(adoption.targetDocRawHash || '')
    || !keys(adoption.command,['subcommand','file','apply','previewHash']) || adoption.command.subcommand !== 'adopt-sessions'
    || adoption.command.file !== adoption.file || adoption.command.apply !== true || adoption.command.previewHash !== adoption.previewHash
    || !keys(adoption.manifest,['schema','file','bindings']) || adoption.manifest.schema !== 'DocSessionBindingAdoptionManifestV1'
    || adoption.manifest.file !== adoption.file || adoption.inputHash !== hashDocInput(adoption.manifest)
    || !Array.isArray(adoption.manifest.bindings) || adoption.manifest.bindings.length !== adoption.entries.length) return invalid('session-adoption-proof-invalid');
  const frozen=gitAnchor(context.root,read.proofPath,read.bytes).ok;
  const bindings=[];
  for (const binding of adoption.entries) {
    if (!OPID.test(binding?.opId || '') || !adoption.manifest.bindings.some(item => keys(item,['opId','sourceRepoRoot'])
      && item.opId === binding.opId && item.sourceRepoRoot === binding.sourceRepoRoot)) return invalid('session-adoption-binding-invalid');
    const original=readStrictFile(context.root,`${PROOF_ROOT}/${binding.opId}.json`);
    if (!original.ok || original.payload.file !== adoption.file) return invalid('session-adoption-original-proof-invalid');
    const proofEntry={filePath:path.join(context.root,PROOF_ROOT,`${binding.opId}.json`),payload:original.payload};
    const resolved=verifyLegacySessionBinding(context,proofEntry,binding,{frozen});
    if (!resolved.ok) return resolved;
    bindings.push({binding,resolved});
  }
  return {ok:true,bindings,frozen};
}

function adoptedBinding(context,entry,round) {
  let candidates=round?.adoptions;
  if (!candidates) {
    let names;
    try { names=fs.readdirSync(path.join(context.root,PROOF_ROOT)); } catch { return {ok:true,found:false}; }
    if (names.length>4096) return invalid('session-adoption-store-too-large');
    candidates=[];
    for (const name of names) {
      if (!/^docop_[A-Za-z0-9_-]+\.json$/.test(name)) continue;
      const read=readStrictFile(context.root,`${PROOF_ROOT}/${name}`);
      if (read.ok && read.payload.operation === ADOPTION_OPERATION) candidates.push({filePath:path.join(context.root,PROOF_ROOT,name),payload:read.payload});
    }
  }
  const matches=[];
  for (const candidate of candidates) {
    const adoption=candidate.payload;
    if (adoption.file !== entry.payload.file && !adoption.entries?.some?.(item=>item?.opId === entry.payload.opId)) continue;
    if (adoption.file !== entry.payload.file) return invalid('session-adoption-proof-invalid');
    if (round && round.head === undefined) round.head=originCommit(context.root);
    let verified=round?.groups.get(candidate.filePath)?.verified;
    if (!verified) {
      verified=verifyDocSessionAdoptionRecord(context,candidate);
      if (round) cacheGroup(context,round,candidate,verified);
    }
    if (!verified.ok) return verified;
    for (const {binding,resolved} of verified.bindings) if (binding.opId === entry.payload.opId) matches.push(resolved);
  }
  return matches.length===1 ? {...matches[0],found:true} : matches.length ? invalid('session-adoption-ambiguous') : {ok:true,found:false};
}

function resolveDocSessionBinding(context,proof,proofEntry,round) {
  if (Object.hasOwn(proof || {},'proofVersion') && ![1,2].includes(proof.proofVersion)) return invalid('portable-proof-version-invalid');
  if (!SESSIONID.test(proof?.sessionId || '')) return invalid('portable-session-id-invalid');
  if (Object.hasOwn(proof,'sessionBindingCapsule') && !validateCapsule(proof,proof.sessionBindingCapsule)) return invalid('portable-capsule-invalid');
  const adopted=adoptedBinding(context,proofEntry,round);
  if (!adopted.ok) return adopted;
  const local=readStrictFile(context.root,`.openfsn/aiaudit/doc-sessions/${proof.sessionId}.json`);
  if (round && (local.ok || local.code === 'portable-missing')) round.dependencies.set(`.openfsn/aiaudit/doc-sessions/${proof.sessionId}.json`,local.ok ? local : {missing:true});
  if (!local.ok && local.code !== 'portable-missing') return invalid('portable-local-session-invalid');
  let loaded=invalid('session-missing');
  if (local.ok) {
    try { loaded=createDocSessionStore(path.join(context.root,'.openfsn/aiaudit')).load(proof.sessionId,{allowExpiredRecovery:true}); }
    catch { return invalid('portable-local-session-invalid'); }
    if (!loaded.ok || !isDeepStrictEqual(local.payload,loaded.session)) return invalid('portable-local-session-invalid');
  }
  // 旧本地 proof 保持原绑定合同；新胶囊仍需完整生产元数据校验。
  if (loaded.ok) return (Object.hasOwn(proof,'sessionBindingCapsule')
    ? strictTerminal(proof,loaded.session,context.root) : verifyDocSessionBinding(proof,loaded.session,context.root))
    ? {ok:true,session:loaded.session,source:'local'} : invalid('portable-local-session-binding-invalid');
  // 只有真正缺失可使用冻结证据，路径错误和损坏会话不得降级。
  const sessionPath=path.join(context.root,'.openfsn/aiaudit/doc-sessions',`${proof.sessionId}.json`);
  try { fs.lstatSync(sessionPath); return invalid('portable-local-session-invalid'); }
  catch (error) { if (error.code!=='ENOENT') return invalid('portable-local-session-invalid'); }
  if (!['session-missing','portable-missing'].includes(loaded.code)) return invalid('portable-local-session-invalid');
  const strict=readPortableProofEntry(context.root,proofEntry);
  if (!strict.ok || !isDeepStrictEqual(strict.payload,proof)) return invalid(strict.code || 'portable-proof-mismatch');
  if (adopted.found) return adopted;
  if (Object.hasOwn(proof,'sessionBindingCapsule')) {
    if (!validateCapsule(proof,proof.sessionBindingCapsule)) return invalid('portable-capsule-invalid');
    if (round && round.head === undefined) round.head=originCommit(context.root);
    if (!hasOriginAncestor(context.root,proof.sessionBindingCapsule.originCommit)) return invalid('portable-origin-ancestor-missing');
    const anchor=gitAnchor(context.root,strict.proofPath,strict.bytes);
    return anchor.ok ? {ok:true,source:'portable',session:portableSession(proof,proof.sessionBindingCapsule,context.root)} : anchor;
  }
  return adopted.found ? adopted : invalid('portable-session-missing');
}

function directoryIdentity(context) {
  try {
    const directory=path.join(context.root,PROOF_ROOT);
    const stat=fs.lstatSync(directory,{bigint:true});
    return stat.isDirectory() && !stat.isSymbolicLink() && localPath(fs.realpathSync(directory),directory) ? identity(stat) : null;
  } catch { return null; }
}
function cacheGroup(context,round,candidate,verified) {
  round.groups.set(candidate.filePath,{candidate,verified});
  if (verified.ok && !verified.frozen) for (const {binding} of verified.bindings) {
    if (!round.sourceHeads.has(binding.sourceRepoRoot)) round.sourceHeads.set(binding.sourceRepoRoot,originCommit(binding.sourceRepoRoot));
  }
}
function createDocSessionBindingResolver(context,proofEntries,options={}) {
  const sameFile=(file)=>typeof file === 'string' && (!options.file || matchesDocFilePath(context.root,file,options.file));
  const relatedIds=new Set(proofEntries.filter(entry=>sameFile(entry.payload?.file)).map(entry=>entry.payload.opId));
  const adoptions=proofEntries.filter(entry=>entry.payload?.operation === ADOPTION_OPERATION
    && (sameFile(entry.payload.file) || entry.payload.entries?.some?.(binding=>relatedIds.has(binding?.opId))));
  const round={adoptions,groups:new Map(),sourceHeads:new Map(),
    dependencies:new Map(),head:undefined,directory:directoryIdentity(context),finished:false};
  const resolve=(proof,entry)=>{
    if (round.finished) return invalid('portable-round-already-finished');
    const strict=readPortableProofEntry(context.root,entry);
    if (!strict.ok) return strict;
    round.dependencies.set(strict.proofPath,strict);
    return resolveDocSessionBinding(context,proof,entry,round);
  };
  const loadRoundGitSets = () => {
    if (round.head === undefined) round.head = originCommit(context.root);
    if (!round.head) return null;
    if (!round.headProofPaths) {
      const tree = git(context.root, ['ls-tree', '-r', '--name-only', '-z', '--full-tree', round.head, '--', PROOF_ROOT]);
      const index = git(context.root, ['ls-files', '-z', '--', PROOF_ROOT]);
      if (tree.status !== 0 || index.status !== 0) return null;
      round.headProofPaths = new Set(tree.stdout.split('\0').filter(Boolean));
      round.indexProofPaths = new Set(index.stdout.split('\0').filter(Boolean));
      round.headTargets = new Map();
      round.proofRootIgnored = git(context.root, ['check-ignore', '-q', '--', PROOF_ROOT]).status === 0;
    }
    return round;
  };
  resolve.verifyFrozenHistory = (entry, { allowGitIgnoredExistingDoc = false } = {}) => {
    const proof = entry.payload;
    if (!isHistoryOnlyVersion(proof.engineSnapshot?.engineVersion) && !isLegacyPreRawCreateHistory(proof)) return false;
    const binding = resolve(proof, entry);
    if (!binding.ok || binding.source !== 'local' || !matchesLocalHistory(proof, binding.session, context.root)) return false;
    const proofPath = `${PROOF_ROOT}/${proof.opId}.json`;
    const sets = loadRoundGitSets();
    if (!sets) return false;
    if (sets.headProofPaths.has(proofPath)) {
      const frozen = git(context.root, ['show', `${sets.head}:${proofPath}`], null);
      return frozen.status === 0 && frozen.stdout.equals(round.dependencies.get(proofPath).bytes);
    }
    if (!allowGitIgnoredExistingDoc) return false;
    // 若消费仓 .gitignore 忽略 doc-ops，历史 0.1.x proof 未入 HEAD；仅当目标文档在 HEAD 已存在且 proof 被忽略且未入索引时允许通过。
    const ignored = sets.proofRootIgnored || git(context.root, ['check-ignore', '-q', '--', proofPath]).status === 0;
    const trackedInIndex = sets.indexProofPaths.has(proofPath);
    if (!sets.headTargets.has(proof.file)) {
      sets.headTargets.set(proof.file, git(context.root, ['cat-file', '-e', `${sets.head}:${proof.file}`]).status === 0);
    }
    return ignored && !trackedInIndex && sets.headTargets.get(proof.file);
  };
  resolve.finish=()=>{
    if (round.finished) return invalid('portable-round-already-finished');
    round.finished=true;
    for (const candidate of round.adoptions) {
      if (round.groups.has(candidate.filePath)) continue;
      if (round.head === undefined) round.head=originCommit(context.root);
      const verified=verifyDocSessionAdoptionRecord(context,candidate);
      if (!verified.ok) return verified;
      cacheGroup(context,round,candidate,verified);
    }
    if (!isDeepStrictEqual(round.directory,directoryIdentity(context))) return invalid('portable-round-store-changed');
    if (round.head !== undefined && round.head !== originCommit(context.root)) return invalid('portable-round-head-changed');
    for (const [source,head] of round.sourceHeads) if (head !== originCommit(source)) return invalid('portable-round-source-head-changed');
    for (const [relative,expected] of round.dependencies) {
      const current=readStrictFile(context.root,relative);
      if (expected.missing) {
        if (current.code !== 'portable-missing') return invalid('portable-round-dependency-changed');
        continue;
      }
      if (!current.ok || current.rawHash !== expected.rawHash || !isDeepStrictEqual(current.identity,expected.identity)) return invalid('portable-round-dependency-changed');
    }
    const adoptedIds=new Set();
    for (const {candidate,verified} of round.groups.values()) {
      if (!verified.ok) return verified;
      for (const {binding} of verified.bindings) {
        if (adoptedIds.has(binding.opId)) return invalid('session-adoption-ambiguous');
        adoptedIds.add(binding.opId);
      }
      const current=verifyDocSessionAdoptionRecord(context,candidate);
      if (!current.ok || !isDeepStrictEqual(current,verified)) return invalid('portable-round-adoption-changed');
    }
    if (!isDeepStrictEqual(round.directory,directoryIdentity(context))) return invalid('portable-round-store-changed');
    if (round.head !== undefined && round.head !== originCommit(context.root)) return invalid('portable-round-head-changed');
    for (const [source,head] of round.sourceHeads) if (head !== originCommit(source)) return invalid('portable-round-source-head-changed');
    return {ok:true};
  };
  return resolve;
}

// 兼容无 rawHash 字段的历史 pre-raw-hash create 单元测试夹具，禁止真实或带版本/胶囊的 proof 走此分支。
function isLegacyPreRawHashCreate(proof, session, root) {
  if (!session || Object.hasOwn(proof, 'proofVersion') || Object.hasOwn(proof, 'sessionBindingCapsule')) return false;
  if (proof.operation !== 'doc.create.apply' || proof.phase !== 'apply') return false;
  if (['beforeHash', 'template', 'templateHash', 'inputHash', 'previewHash', 'command'].some((key) => Object.hasOwn(proof, key))) return false;
  if (['afterRawHash', 'previewRawHash', 'inputHash', 'previewHash'].some((key) => Object.hasOwn(session, key))) return false;
  return sameDocRepoRootIdentity(session.repoRoot, root) && verifyDocSessionBinding(proof, session, root)
    && session.operation === 'doc.create' && session.status === 'applied' && session.phase === 'apply'
    && proof.sessionId === session.id && proof.opId === session.opId && proof.file === session.file
    && HASH.test(proof.afterHash || '') && proof.afterHash === session.afterHash;
}
// portable/adopted 已由解析器完成胶囊元数据校验并剥离 answers，不再走要求本地 session.answers 的 strictTerminal。
function verifyResolvedDocTerminal(proof, binding, root, { allowLegacyCreate = false } = {}) {
  if (!binding?.ok || !binding.session) return false;
  if (binding.source === 'portable' || binding.source === 'adopted') {
    if (binding.source === 'portable' && (!Object.hasOwn(proof, 'sessionBindingCapsule') || !validateCapsule(proof, proof.sessionBindingCapsule))) return false;
    return validProofMetadata(proof)
      && sameDocRepoRootIdentity(binding.session.repoRoot, root)
      && strictTerminalFields(proof, binding.session, { allowLegacyCommand: false });
  }
  return strictTerminal(proof, binding.session, root)
    || (allowLegacyCreate && isLegacyPreRawHashCreate(proof, binding.session, root));
}
function verifyStrictDocProofSession(context, entry, strictPayload) {
  const binding = context.portableSessionResolver
    ? context.portableSessionResolver(strictPayload, entry)
    : resolveDocSessionBinding(context, strictPayload, entry);
  return verifyResolvedDocTerminal(strictPayload, binding, context.root, { allowLegacyCreate: true });
}
module.exports={ADOPTION_OPERATION,ADOPTION_SCHEMA,CAPSULE_SCHEMA,buildDocSessionBindingCapsule,validateCapsule,
  resolveDocSessionBinding,createDocSessionBindingResolver,readPortableProofEntry,buildLegacySessionBinding,verifyLegacySessionBinding,
  verifyDocSessionAdoptionRecord,strictTerminal,isLegacyPreRawHashCreate,verifyStrictDocProofSession,verifyResolvedDocTerminal};
