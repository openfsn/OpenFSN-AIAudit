// @aiep portable-session-binding-and-worktree-recovery-plan#feature/session-adoption
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { isDeepStrictEqual } = require('util');
const { parseStrictJson } = require('./DocMigrationOrigin.js');
const { sameDocFileIdentity } = require('./DocFileIdentity.js');
const { matchesDocFilePath } = require('./DocProofFileIdentity.js');
const { resolveManagedDocTarget } = require('./DocTargetResolver.js');
const { hashDocInput } = require('./DocOperationBinding.js');
const { buildDocOperationProof, createDocOperationId, hashRawDocumentContent, writeDocOperation } = require('./DocOperationProof.js');
const { withManagedLock } = require('./DocManagedWriteLock.js');
const { buildLegacySessionBinding, readPortableProofEntry, verifyDocSessionAdoptionRecord } = require('./DocPortableSessionBinding.js');

const SCHEMA = 'DocSessionBindingAdoptionV1';
const OPERATION = 'doc.sessions.adopt.apply';
const STORE = '.openfsn/aiaudit/doc-ops';
const OPID = /^docop_[A-Za-z0-9_-]{1,160}$/;
const SHA = /^sha256:[a-f0-9]{64}$/;

async function runDocSessionBindingAdoptionCommand(context, options = {}) {
  const phase = options.apply === true ? 'apply' : 'preview';
  try {
    const snapshot = collectSnapshot(context, options);
    const managed = await resolveManagedDocTarget({ context, file: options.file, mode: 'read' });
    if (!managed.managed || !managed.valid) return failure(phase, 'session-adoption-target-invalid');
    const checked = collectSnapshot(context, options);
    if (!isDeepStrictEqual(snapshot, checked)) return failure(phase, 'session-adoption-input-changed');
    const previewHash = hashDocInput(snapshot);
    if (phase === 'apply' && (!SHA.test(options.previewHash || '') || options.previewHash !== previewHash)) {
      return failure(phase, 'session-adoption-preview-hash-mismatch');
    }
    if (snapshot.noOp || phase === 'preview') return success(phase, {
      file: options.file, previewHash, noOp: snapshot.noOp, applied: false,
      bindingCount: snapshot.entries.length, writeMode: 'proof-only',
    });
    const opId = createDocOperationId();
    const operation = {
      opId, operation: OPERATION, phase: 'apply', file: options.file,
      schema: SCHEMA, entries: snapshot.entries, manifest: snapshot.manifest,
      manifestRawHash: snapshot.manifestRawHash, targetDocRawHash: snapshot.targetDocRawHash,
      inputHash: hashDocInput(snapshot.manifest), previewHash,
      command: { subcommand: 'adopt-sessions', file: options.file, apply: true, previewHash },
      reason: '显式接管同仓历史完整会话的只含元数据与摘要的持久绑定。',
    };
    const serialized = `${JSON.stringify(buildDocOperationProof(operation), null, 2)}\n`;
    if (Buffer.byteLength(serialized) > 1024 * 1024 || !parseStrictJson(serialized).ok) {
      return failure(phase, 'session-adoption-proof-budget-exceeded');
    }
    const written = withManagedLock(path.join(context.root, STORE), `adopt_sessions_${hashDocInput(options.file).slice(7)}`, () => {
      writeDocOperation(path.join(context.root, '.openfsn/aiaudit'), opId, operation, {
        create: true,
        beforeCommit() {
          try {
            return isDeepStrictEqual(snapshot, collectSnapshot(context, options))
              ? { ok: true } : { ok: false, code: 'doc-transaction-cas-conflict' };
          } catch { return { ok: false, code: 'doc-transaction-cas-conflict' }; }
        },
      });
      return { ok: true };
    });
    if (!written.ok) return failure(phase, written.code || 'session-adoption-write-failed');
    return success(phase, { file: options.file, previewHash, opId, applied: true,
      noOp: false, bindingCount: snapshot.entries.length, writeMode: 'proof-only' });
  } catch (error) { return failure(phase, error.code || 'session-adoption-input-invalid'); }
}

function collectSnapshot(context, options) {
  const root = path.resolve(context.root);
  const file = options.file;
  if (!safeRelative(file) || !file.endsWith('.md')) fail('session-adoption-file-invalid');
  const target = readStable(root, file, 8 * 1024 * 1024);
  const manifestFile = options.manifestPath;
  if (!safeRelative(manifestFile) || !manifestFile.endsWith('.json')) fail('session-adoption-manifest-path-invalid');
  const manifestInput = readStable(root, manifestFile, 1024 * 1024);
  const decoded = parseStrictJson(manifestInput.bytes.toString('utf8'));
  if (!Buffer.from(manifestInput.bytes.toString('utf8'), 'utf8').equals(manifestInput.bytes)
    || !decoded.ok) fail('session-adoption-manifest-json-invalid');
  const manifest = decoded.value;
  if (!exact(manifest, ['schema', 'file', 'bindings']) || manifest.schema !== 'DocSessionBindingAdoptionManifestV1'
    || manifest.file !== file || !Array.isArray(manifest.bindings) || !manifest.bindings.length
    || manifest.bindings.length > 256) fail('session-adoption-manifest-invalid');
  const used = new Set();
  for (const item of manifest.bindings) {
    if (!exact(item, ['opId', 'sourceRepoRoot']) || !OPID.test(item.opId)
      || used.has(item.opId) || !used.add(item.opId) || typeof item.sourceRepoRoot !== 'string'
      || !path.isAbsolute(item.sourceRepoRoot)) fail('session-adoption-manifest-binding-invalid');
  }
  assertDirectory(root, STORE);
  const proofNames = fs.readdirSync(path.join(root, STORE)).filter((name) => name.endsWith('.json')).sort();
  if (proofNames.length > 10000) fail('session-adoption-proof-budget-exceeded');
  const proofs = proofNames.map((name) => {
    const filePath = path.join(root, STORE, name);
    const raw = readStable(root, `${STORE}/${name}`, 1024 * 1024);
    const text = raw.bytes.toString('utf8');
    if (text.startsWith('\uFEFF') || !Buffer.from(text, 'utf8').equals(raw.bytes)) fail('portable-utf8-invalid');
    const parsed = parseStrictJson(text);
    if (!parsed.ok) fail('session-adoption-proof-json-invalid');
    if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) fail('portable-json-invalid');
    return { filePath, payload: parsed.value, input: fingerprint(raw) };
  });
  const matchesTarget = (candidate) => typeof candidate === 'string' && matchesDocFilePath(root, candidate, file);
  const relatedIds = new Set([...used, ...proofs.filter((entry) => matchesTarget(entry.payload.file)).map((entry) => entry.payload.opId)]);
  const relevant = proofs.filter((entry) => entry.payload.operation === OPERATION && (matchesTarget(entry.payload.file)
    || [entry.payload.entries, entry.payload.manifest?.bindings].some((bindings) => Array.isArray(bindings)
      && bindings.some((binding) => relatedIds.has(binding?.opId)))));
  const relatedAdoptions = new Set(relevant);
  // 全部输入仍参与快照；旧文档的独立凭证不承担本次接管的 portable 合同。
  for (const entry of proofs) {
    if (!matchesTarget(entry.payload.file) && !used.has(entry.payload.opId) && !relatedAdoptions.has(entry)) continue;
    const loaded = readPortableProofEntry(root, entry);
    if (!loaded.ok) fail(loaded.code || 'session-adoption-proof-invalid');
  }
  const entries = [];
  for (const item of manifest.bindings) {
    const matching = proofs.filter((entry) => entry.payload.opId === item.opId);
    if (matching.length !== 1 || matching[0].payload.file !== file) fail('session-adoption-proof-missing-or-ambiguous');
    const binding = buildLegacySessionBinding(context, matching[0], item.sourceRepoRoot);
    if (!binding.ok) fail(binding.code || 'session-adoption-source-invalid');
    entries.push(binding.binding);
  }
  let noOp = false;
  const matchedIds = new Set();
  const adoptedIds = new Set();
  for (const existing of relevant) {
    const value = existing.payload;
    const verified = verifyDocSessionAdoptionRecord(context, existing);
    if (!verified.ok) fail(verified.code || 'session-adoption-existing-invalid');
    if (value.schema !== SCHEMA || value.phase !== 'apply' || !Array.isArray(value.entries) || !value.entries.length
      || value.command?.subcommand !== 'adopt-sessions' || value.command?.apply !== true
      || value.command?.file !== file || value.command?.previewHash !== value.previewHash || !SHA.test(value.previewHash)) {
      fail('session-adoption-existing-invalid');
    }
    const groupSeen = new Set();
    for (const adopted of value.entries) {
      if (!adopted || groupSeen.has(adopted.opId) || !groupSeen.add(adopted.opId)
        || adoptedIds.has(adopted.opId) || !adoptedIds.add(adopted.opId)) fail('session-adoption-existing-duplicate');
      const requested = entries.find((entry) => entry.opId === adopted.opId);
      if (!requested) continue;
      if (matchedIds.has(adopted.opId) || !sameBinding(context, requested, adopted)) fail('session-adoption-existing-conflict');
      matchedIds.add(adopted.opId);
    }
  }
  if (matchedIds.size && matchedIds.size !== entries.length) fail('session-adoption-partial-existing-group');
  noOp = matchedIds.size === entries.length;
  const gitRoots = [...new Set([root, ...manifest.bindings.map((entry) => entry.sourceRepoRoot)])].sort();
  return {
    schema: SCHEMA, file, manifest, manifestRawHash: manifestInput.rawHash,
    manifestIdentity: manifestInput.identity, targetDocRawHash: target.rawHash, targetDocIdentity: target.identity,
    proofs: proofs.map((entry) => ({ path: path.relative(root, entry.filePath).split(path.sep).join('/'), ...entry.input })),
    git: gitRoots.map((repoRoot) => gitSnapshot(repoRoot)), entries, noOp,
  };
}

function sameBinding(context, left, right) {
  // 原件在接管后允许提交；幂等比较仍绑定同一份源字节、DTO 和旧 proof。
  const fields = ['opId', 'sessionId', 'proofPath', 'sourceRepoRoot', 'sourceSessionRawHash', 'sourceProofRawHash',
    'sourceProofIdentity', 'sourceSessionIdentity'];
  if (!fields.every((key) => isDeepStrictEqual(left[key], right[key]))) return false;
  if (isDeepStrictEqual(left.portableBinding, right.portableBinding)) return true;
  const origin = right.portableBinding?.originCommit;
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(origin || '')) return false;
  for (const root of [context.root, right.sourceRepoRoot]) {
    const result = spawnSync('git', ['merge-base', '--is-ancestor', origin, 'HEAD'], { cwd: root, windowsHide: true });
    if (result.error || result.status !== 0) return false;
  }
  return isDeepStrictEqual({ ...left.portableBinding, originCommit: origin }, right.portableBinding);
}

function gitSnapshot(root) {
  function git(args) {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 });
    if (result.error || result.status !== 0) fail('session-adoption-git-invalid');
    return result.stdout;
  }
  return { root, head: git(['rev-parse', 'HEAD']).trim(), commonDir: git(['rev-parse', '--path-format=absolute', '--git-common-dir']).trim(),
    worktrees: git(['worktree', 'list', '--porcelain']) };
}

function fingerprint(value) {
  return { rawHash: value.rawHash || hashRawDocumentContent(value.bytes), identity: value.identity };
}

function safeRelative(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
    && !/[\\\u0000-\u001f\u007f:]/.test(value) && !path.isAbsolute(value)
    && value.split('/').every((part) => part && part !== '.' && part !== '..');
}

function assertDirectory(root, relative) {
  let current = path.resolve(root);
  const rootStat = fs.lstatSync(current);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !samePath(fs.realpathSync.native(current), current)) fail('session-adoption-path-unsafe');
  for (const part of relative.split('/').filter(Boolean)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(fs.realpathSync.native(current), current)) fail('session-adoption-path-unsafe');
  }
}

function readStable(root, relative, maxBytes) {
  assertDirectory(root, path.posix.dirname(relative) === '.' ? '' : path.posix.dirname(relative));
  const absolute = path.join(root, relative);
  const pre = fs.lstatSync(absolute, { bigint: true });
  if (!pre.isFile() || pre.isSymbolicLink() || pre.nlink !== 1n || pre.size > BigInt(maxBytes)) fail('session-adoption-input-unsafe');
  let fd;
  try {
    fd = fs.openSync(absolute, fs.constants.O_RDONLY | Number(fs.constants.O_NOFOLLOW || 0));
    const opened = fs.fstatSync(fd, { bigint: true });
    const bytes = fs.readFileSync(fd);
    const after = fs.fstatSync(fd, { bigint: true });
    const post = fs.lstatSync(absolute, { bigint: true });
    if (bytes.length > maxBytes || !sameDocFileIdentity(pre, post) || !sameDocFileIdentity(opened, after)
      || !sameDocFileIdentity(after, post, { crossStatApis: true })) fail('session-adoption-input-race');
    return { bytes, rawHash: hashRawDocumentContent(bytes), identity: Object.fromEntries(
      ['dev', 'ino', 'size', 'nlink', 'mtimeNs', 'ctimeNs'].map((key) => [key, String(post[key])])) };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function exact(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && isDeepStrictEqual(Object.keys(value).sort(), keys.slice().sort());
}
function samePath(left, right) { return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right; }
function fail(code) { throw Object.assign(new Error(code), { code }); }
function failure(phase, code) { return { command: 'doc adopt-sessions', phase, ok: false, code, message: '历史会话接管校验失败；未写入接管凭证。' }; }
function success(phase, extra) { return { command: 'doc adopt-sessions', phase, ok: true, ...extra }; }

module.exports = { runDocSessionBindingAdoptionCommand };
