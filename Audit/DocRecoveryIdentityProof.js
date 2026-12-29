// @aiep state-recovery-naming-and-identity-continuation-plan#feature/identity-rebind
const path = require('path');
const fs = require('fs');
const { isDeepStrictEqual } = require('util');
const { hashRawDocumentContent } = require('./DocOperationProof.js');
const { hashStableRecoveryMaterial, createDocSourceCapsule, decodeDocSourceCapsule } = require('./DocIndexRecoveryOrigin.js');
const { readRecoveryOutputBytes, readRecoveryProofBytes } = require('./DocIndexRecoveryRender.js');
const { createDocSessionStore } = require('./DocSessionStore.js');
const { sameDocFileIdentity, sameDocRepoRootIdentity } = require('./DocFileIdentity.js');
const { parseStrictJson } = require('./DocMigrationOrigin.js');
const { canonicalizeTextBytes } = require('./Template/CanonicalHash.js');
const { parseFrontMatter, skipGuidanceAndBlanks } = require('./DocumentGate/MarkdownDocumentParser.js');
const { locateSectionBounds, listTopLevelSectionIds } = require('./DocSectionLocator.js');
const { STATE_DOC_SHARDS, analyzeRecentEntries, validateStateDocIndex, projectStateDocIndexHashSpans, readStateDocShardReference, parseShardReference, isCanonicalStateDocShardPath } = require('./StateDocSharding.js');

const IDENTITY_SCHEMA = 'StateIndexIdentityRebindManifestV1';
const IDENTITY_OPERATION = 'doc.index.identity-rebind.apply';
const PROOF_SCHEMA = 'DocIndexIdentityRebindProofV1';
const SHA = /^sha256:[a-f0-9]{64}$/;
const OPID = /^docop_[A-Za-z0-9_-]{1,160}$/;

function exact(value, keys) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort()));
}

function validateIdentityManifest(manifest, root, targets) {
  if (!exact(manifest, ['schema', 'recoveryRootOpId', 'indexFile', 'template', 'rebindings'])
    || manifest.schema !== IDENTITY_SCHEMA || manifest.recoveryRootOpId !== root.opId
    || manifest.indexFile !== root.indexFile || manifest.template !== root.template
    || !Array.isArray(manifest.rebindings) || !manifest.rebindings.length
    || manifest.rebindings.length > targets.length - 1) return { ok: false, code: 'identity-manifest-invalid' };
  let previous = 0;
  const used = new Set();
  for (const item of manifest.rebindings) {
    const ordinal = targets.findIndex((target) => target.file === item?.file);
    if (!exact(item, ['file', 'archiveOpId', 'createOpId']) || ordinal < 1 || ordinal <= previous
      || !OPID.test(item.archiveOpId) || !OPID.test(item.createOpId)
      || used.has(item.archiveOpId) || used.has(item.createOpId) || item.archiveOpId === item.createOpId) {
      return { ok: false, code: 'identity-manifest-rebinding-invalid' };
    }
    used.add(item.archiveOpId); used.add(item.createOpId); previous = ordinal;
  }
  return { ok: true };
}

function identityPreviewHash(manifest, manifestRawHash, templateHash, templateRawHash, inputs, liveInputs, capsules, indexCapsule, referenceCapsules) {
  return hashStableRecoveryMaterial({ schema: PROOF_SCHEMA, manifest, manifestRawHash, templateHash, templateRawHash, inputs, liveInputs, capsules, indexCapsule, referenceCapsules });
}

function verifyRecoveryIdentityGroup(context, root, targets, proofEntries, api, candidate) {
  const existing = proofEntries.filter((entry) => entry.payload?.identityManifest?.recoveryRootOpId === root.opId);
  if (existing.length > 1 || (candidate && existing.length)) return { ok: false, code: 'identity-proof-ambiguous-or-already-applied' };
  if (!candidate && !existing.length) return { ok: true, targets };
  let bridge;
  if (!candidate) {
    const loaded = api.readStrict(context.root, existing[0]);
    if (!loaded.ok) return { ok: false, code: `identity-${loaded.code}` };
    bridge = loaded.payload;
    if (bridge.operation !== IDENTITY_OPERATION || bridge.phase !== 'apply' || bridge.file !== ''
      || bridge.identitySchema !== PROOF_SCHEMA || bridge.template !== root.template || bridge.templateHash !== root.templateHash
      || bridge.command?.subcommand !== 'repair-index' || bridge.command?.file !== root.indexFile
      || bridge.command?.apply !== true || bridge.command?.previewHash !== bridge.previewHash
      || !Array.isArray(bridge.identityInputs) || !Array.isArray(bridge.identityLiveInputs)
      || !Array.isArray(bridge.identityCapsules)) return { ok: false, code: 'identity-proof-binding-invalid' };
    const seen = new Set();
    if (bridge.identityLiveInputs.some((entry) => !exact(entry, ['file', 'rawHash']) || !SHA.test(entry.rawHash)
      || typeof entry.file !== 'string' || seen.has(entry.file) || !seen.add(entry.file))) return { ok: false, code: 'identity-live-binding-invalid' };
  }
  const manifest = candidate?.manifest || bridge.identityManifest;
  const manifestRawHash = candidate?.manifestRawHash || bridge.manifestRawHash;
  if (!SHA.test(manifestRawHash)) return { ok: false, code: 'identity-manifest-hash-invalid' };
  const valid = validateIdentityManifest(manifest, root, targets);
  if (!valid.ok) return valid;
  const inputMap = new Map();
  const liveMap = new Map();
  const capsules = [];
  const fail = (code) => ({ ok: false, code });
  function capture(file, bytes) {
    const rawHash = hashRawDocumentContent(bytes);
    if (inputMap.has(file) && inputMap.get(file).rawHash !== rawHash) throw new Error('identity-input-unstable');
    inputMap.set(file, { file, rawHash });
  }
  function readProof(opId) {
    const matches = proofEntries.filter((entry) => entry.payload?.opId === opId);
    if (matches.length !== 1) throw new Error('identity-proof-missing-or-duplicate');
    const loaded = api.readStrict(context.root, matches[0]);
    if (!loaded.ok || !api.verifyVersioned(context, matches[0])) throw new Error('identity-proof-or-session-invalid');
    const file = `.openfsn/aiaudit/doc-ops/${opId}.json`;
    const bytes = readRecoveryProofBytes(context.root, file);
    if (!bytes.ok || !isDeepStrictEqual(parseStrictJson(bytes.bytes.toString('utf8')).value, loaded.payload)) throw new Error('identity-proof-unreadable');
    capture(file, bytes.bytes);
    if (loaded.payload.sessionId) {
      const store = createDocSessionStore(path.join(context.root, '.openfsn/aiaudit'));
      const session = store.load(loaded.payload.sessionId, { allowExpiredRecovery: true });
      if (!session.ok) throw new Error('identity-session-invalid');
      if (!verifyIdentitySession(loaded.payload, session.session, context.root)) throw new Error('identity-session-binding-invalid');
      const relative = path.relative(context.root, store.pathFor(loaded.payload.sessionId)).split(path.sep).join('/');
      const raw = readIdentityInputBytes(context.root, relative);
      if (!raw.ok || !isDeepStrictEqual(parseStrictJson(raw.bytes.toString('utf8')).value, session.session)) throw new Error('identity-session-unreadable');
      capture(relative, raw.bytes);
      return { ...loaded.payload, originalSession: session.session };
    }
    return loaded.payload;
  }
  function chain(file, anchor, hash) {
    const matches = proofEntries.filter((entry) => entry.payload?.file === file);
    const result = api.verifyContinuation(context, file, anchor, matches, hash);
    if (!result.ok) throw new Error(`identity-${result.code}`);
    for (const entry of result.entries) readProof(entry.payload.opId);
  }
  try {
    const template = readIdentityTemplate(context, root.template);
    if (!template.ok) return template;
    readProof(root.opId);
    for (const target of targets) readProof(target.memberOpId);
    const outputTargets = targets.map((target) => ({ ...target }));
    for (const item of manifest.rebindings) {
      const target = outputTargets.find((entry) => entry.file === item.file);
      const archive = readProof(item.archiveOpId);
      const expectedArchive = new RegExp(`^\\.openfsn/aiaudit/doc-archive/\\d{4}-\\d{2}-\\d{2}/${escapeRegexp(item.file)}$`);
      if (archive.operation !== 'doc.archive' || archive.phase !== 'archive' || archive.sourceFile !== item.file
        || !expectedArchive.test(archive.file) || archive.beforeHash !== null || !SHA.test(archive.afterHash)) return fail('identity-archive-binding-invalid');
      const old = readRecoveryOutputBytes(context.root, archive.file);
      if (!old.ok || hashRawDocumentContent(old.bytes) !== archive.afterHash) return fail('identity-archive-bytes-invalid');
      capture(archive.file, old.bytes);
      chain(item.file, target, archive.afterHash);
      const created = readProof(item.createOpId);
      if (created.operation !== 'doc.create.apply' || created.phase !== 'apply' || created.file !== item.file
        || created.beforeHash !== null || !SHA.test(created.afterHash) || created.template !== root.template
        || created.templateHash !== root.templateHash || !created.sessionId
        || !Number.isFinite(Date.parse(archive.datetime)) || !Number.isFinite(Date.parse(created.datetime))
        || Date.parse(created.datetime) <= Date.parse(archive.datetime)) return fail('identity-create-binding-invalid');
      let newBytes;
      if (candidate) {
        const input = created.originalSession?.answers?.document;
        const current = readRecoveryOutputBytes(context.root, item.file);
        newBytes = typeof input === 'string' && hashRawDocumentContent(input) === created.afterHash ? Buffer.from(input)
          : current.ok && hashRawDocumentContent(current.bytes) === created.afterHash ? current.bytes : null;
      } else {
        const matches = bridge.identityCapsules.filter((entry) => entry.file === item.file);
        if (matches.length !== 1 || !exact(matches[0], ['file', 'capsule'])) return fail('identity-create-capsule-invalid');
        const decoded = decodeDocSourceCapsule(matches[0].capsule);
        if (!decoded.ok) return decoded;
        newBytes = decoded.bytes;
      }
      if (!newBytes || hashRawDocumentContent(newBytes) !== created.afterHash) return fail('identity-create-bytes-unavailable');
      const comparison = verifyIdentityBytes(old.bytes, newBytes, root.template);
      if (!comparison.ok) return comparison;
      const records = verifyOriginalRecords(root, api.origin.mapping, item.file, old.bytes);
      if (!records.ok) return records;
      const capsule = createDocSourceCapsule(newBytes);
      if (!capsule.ok) return capsule;
      capsules.push({ file: item.file, capsule: capsule.value });
      target.afterHash = created.afterHash;
      target.member = { ...target.member, afterHash: created.afterHash };
    }
    const rootLive = readRecoveryOutputBytes(context.root, root.indexFile);
    if (!rootLive.ok) return fail('identity-index-unreadable');
    const indexValidation = verifyCurrentIndex(context, root, rootLive.bytes);
    if (!indexValidation.ok) return indexValidation;
    for (const [file, bytes] of indexValidation.inputs) liveMap.set(file, { file, rawHash: hashRawDocumentContent(bytes) });
    liveMap.set(root.indexFile, { file: root.indexFile, rawHash: hashRawDocumentContent(rootLive.bytes) });
    for (const target of outputTargets) {
      const current = readRecoveryOutputBytes(context.root, target.file);
      if (!current.ok) return fail('identity-live-target-unreadable');
      const hash = hashRawDocumentContent(current.bytes);
      liveMap.set(target.file, { file: target.file, rawHash: hash });
      const stored = candidate ? hash : bridge.identityLiveInputs.find((entry) => entry.file === target.file)?.rawHash;
      if (!SHA.test(stored)) return fail('identity-live-binding-invalid');
      chain(target.file, target, stored);
    }
    const inputs = [...inputMap.values()].sort((a, b) => a.file.localeCompare(b.file));
    const liveInputs = candidate ? [...liveMap.values()].sort((a, b) => a.file.localeCompare(b.file)) : bridge.identityLiveInputs;
    const migrationIndex = candidate ? { ok: true, bytes: rootLive.bytes } : decodeDocSourceCapsule(bridge.identityIndexCapsule);
    if (!migrationIndex.ok || hashRawDocumentContent(migrationIndex.bytes) !== liveInputs.find((entry) => entry.file === root.indexFile)?.rawHash) return fail('identity-migration-index-snapshot-invalid');
    const migrationReferences = collectIndexReferences(context, root, migrationIndex.bytes.toString('utf8'));
    if (!migrationReferences.ok) return migrationReferences;
    const referenced = new Set();
    for (const reference of migrationReferences.references) {
      const file = path.relative(context.root, path.resolve(context.root, path.dirname(root.indexFile), reference.path)).split(path.sep).join('/');
      if (!isCanonicalStateDocShardPath(root.template, file) || !liveInputs.some((entry) => entry.file === file && entry.rawHash === `sha256:${reference.expectedHash}`)) {
        return { ok: false, code: 'identity-migration-index-reference-invalid', file: root.indexFile, reference: reference.path };
      }
      referenced.add(file);
    }
    if (root.targets.slice(1).some((target) => !referenced.has(target.file))) return fail('identity-migration-index-target-missing');
    const referenceCapsules = [];
    for (const file of [...referenced].sort()) {
      let bytes;
      if (candidate) bytes = indexValidation.inputs.get(file);
      else {
        const matches = (bridge.identityReferenceCapsules || []).filter((entry) => entry.file === file);
        if (matches.length !== 1 || !exact(matches[0], ['file', 'capsule'])) return fail('identity-migration-reference-capsule-invalid');
        const decoded = decodeDocSourceCapsule(matches[0].capsule);
        if (!decoded.ok) return decoded;
        bytes = decoded.bytes;
      }
      if (!bytes || hashRawDocumentContent(bytes) !== liveInputs.find((entry) => entry.file === file)?.rawHash) return fail('identity-migration-reference-snapshot-invalid');
      const capsule = createDocSourceCapsule(bytes);
      if (!capsule.ok) return capsule;
      referenceCapsules.push({ file, capsule: capsule.value });
    }
    const indexCapsule = createDocSourceCapsule(migrationIndex.bytes);
    if (!indexCapsule.ok) return indexCapsule;
    const inputHash = hashStableRecoveryMaterial({ manifest, manifestRawHash });
    const previewHash = identityPreviewHash(manifest, manifestRawHash, root.templateHash, template.rawHash, inputs, liveInputs, capsules, indexCapsule.value, referenceCapsules);
    if (bridge && (!isDeepStrictEqual(bridge.identityInputs, inputs) || !isDeepStrictEqual(bridge.identityCapsules, capsules)
      || !isDeepStrictEqual(bridge.identityIndexCapsule, indexCapsule.value) || !isDeepStrictEqual(bridge.identityReferenceCapsules, referenceCapsules)
      || bridge.identityTemplateRawHash !== template.rawHash
      || bridge.inputHash !== inputHash || bridge.previewHash !== previewHash
      || bridge.beforeHash !== root.afterHash || bridge.afterHash !== liveInputs.find((entry) => entry.file === root.indexFile)?.rawHash)) {
      return fail('identity-proof-input-or-preview-mismatch');
    }
    return { ok: true, targets: outputTargets, identityManifest: manifest, identityInputs: inputs,
      identityLiveInputs: liveInputs, currentLiveInputs: [...liveMap.values()].sort((a, b) => a.file.localeCompare(b.file)),
      identityCapsules: capsules, identityIndexCapsule: indexCapsule.value, identityReferenceCapsules: referenceCapsules,
      identityTemplateRawHash: template.rawHash, manifestRawHash, inputHash, previewHash };
  } catch (error) { return fail(error.message?.startsWith('identity-') ? error.message : 'identity-validation-failed'); }
}

function verifyIdentityBytes(oldBytes, newBytes, template) {
  const oldText = oldBytes.toString('utf8'); const newText = newBytes.toString('utf8');
  if (!Buffer.from(oldText).equals(oldBytes) || !Buffer.from(newText).equals(newBytes)) return { ok: false, code: 'identity-encoding-invalid' };
  const old = parseFrontMatter(oldText); const current = parseFrontMatter(newText);
  const expectedType = `doc.${template === 'LogV1' ? 'log' : template === 'ProgressV1' ? 'progress' : 'tasklist'}`;
  if (!old.hasTopMatter || old.error || !current.hasTopMatter || current.error
    || old.data.template !== template || current.data.template !== template || old.data.type !== expectedType
    || current.data.type !== expectedType || old.data.module !== 'recovery' || current.data.module !== 'root'
    || !/^[a-z0-9][a-z0-9._-]*$/.test(current.data.id || '') || current.data.id === old.data.id
    || !Number.isFinite(Date.parse(current.data.datetime))) return { ok: false, code: 'identity-metadata-invalid' };
  // 只替换 front matter 内明确允许修正的身份字段，正文与其他元数据按原字节守恒。
  const strip = (text) => text.replace(/^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/, (_, start, body, end) =>
    start + body.replace(/^(id|module|datetime):[^\r\n]*/gm, '$1: __IDENTITY__') + end);
  return strip(oldText) === strip(newText) ? { ok: true } : { ok: false, code: 'identity-content-not-conserved' };
}

function verifyIdentitySession(proof, session, repoRoot) {
  if (session.id !== proof.sessionId || !sameDocRepoRootIdentity(session.repoRoot, repoRoot) || session.opId !== proof.opId
    || session.status !== 'applied' || session.phase !== 'apply' || `${session.operation}.apply` !== proof.operation
    || session.file !== proof.file || session.templateId !== proof.template || session.templateHash !== proof.templateHash
    || session.inputHash !== proof.inputHash || session.previewHash !== proof.previewHash
    || !isDeepStrictEqual(session.engineSnapshot || null, proof.engineSnapshot || null)) return false;
  if (proof.proofVersion === 2) return true;
  const after = session.afterRawHash || session.afterHash;
  return proof.afterHash === after && (session.operation === 'doc.create' ? proof.beforeHash === null
    : proof.beforeHash === (session.baseRawHash || session.baseHash));
}

function verifyOriginalRecords(root, mapping, file, bytes) {
  const config = STATE_DOC_SHARDS[root.template];
  const text = bytes.toString('utf8');
  const section = locateSectionBounds(text, config.recentEntriesSection, 2);
  if (section.status !== 'found') return { ok: false, code: 'identity-record-section-invalid' };
  const body = text.slice(section.bounds.bodyStart, section.bounds.end);
  const shape = analyzeRecentEntries(body, root.template);
  const expected = mapping.records.filter((entry) => entry.shardPath === file);
  if (shape.hasFencedCode || shape.headings.length !== expected.length || !expected.length) return { ok: false, code: 'identity-record-coverage-invalid' };
  const lines = body.split('\n');
  const recordStart = lines.slice(0, shape.headings[0].startLine).join('\n').length + (shape.headings[0].startLine ? 1 : 0);
  const actual = Buffer.from(body.slice(recordStart));
  const original = Buffer.concat(expected.map((entry) => entry.bytes));
  if (!actual.subarray(0, original.length).equals(original) || !/^\s*$/.test(actual.subarray(original.length).toString('utf8'))) {
    return { ok: false, code: 'identity-record-byte-order-invalid' };
  }
  const prefix = mapping.prefixBytes;
  if (file === root.recordMap[0]?.destination?.shardPath && prefix?.length
    && !body.slice(0, recordStart).endsWith(prefix.toString('utf8'))) return { ok: false, code: 'identity-record-prefix-invalid' };
  return { ok: true };
}

function verifyCurrentIndex(context, root, bytes) {
  const raw = bytes.toString('utf8');
  const frontMatter = parseFrontMatter(raw);
  const section = (id, level = 2) => {
    const found = locateSectionBounds(raw, id, level);
    return found.status === 'found' ? { title: id, bodyText: raw.slice(skipGuidanceAndBlanks(raw, found.bounds.bodyStart), found.bounds.end).replace(/^\n+|\n+$/g, '') } : null;
  };
  const sections = listTopLevelSectionIds(raw).map((id) => section(id)).filter(Boolean);
  const overview = sections.find((entry) => entry.title === 'overview');
  if (overview) overview.subsections = [section('purpose', 3)].filter(Boolean);
  const diagnostics = validateStateDocIndex({ repoRoot: context.root, indexFile: root.indexFile, templateId: root.template, document: { frontMatter, sections }, gateConfig: context.config });
  if (frontMatter.error || diagnostics.length) return { ok: false, code: 'identity-current-index-invalid', file: root.indexFile, causeCode: diagnostics[0]?.code || 'front-matter-invalid' };
  const collected = collectIndexReferences(context, root, raw);
  if (!collected.ok) return collected;
  const inputs = new Map();
  for (const span of collected.references) {
    const read = readStateDocShardReference({ repoRoot: context.root, indexFile: path.join(context.root, root.indexFile), templateId: root.template,
      reference: { path: span.path, hash: span.expectedHash }, gateConfig: context.config, kind: span.kind });
    if (!read.ok || read.actualHash !== span.expectedHash) return { ok: false, code: 'identity-current-index-reference-invalid', file: root.indexFile, reference: span.path, causeCode: read.diagnostic?.code || 'rawsha-mismatch' };
    inputs.set(read.normalizedTarget, read.bytes);
  }
  return { ok: true, inputs };
}

function collectIndexReferences(context, root, raw) {
  const projection = projectStateDocIndexHashSpans({ repoRoot: context.root, indexFile: path.join(context.root, root.indexFile), templateId: root.template, rawContent: raw });
  if (!projection.ok) return { ok: false, code: 'identity-current-index-reference-invalid', file: root.indexFile, causeCode: projection.code };
  const references = projection.spans.map((span) => ({ path: span.path, expectedHash: span.expectedHash, kind: span.kind }));
  const policy = locateSectionBounds(raw, 'shardingPolicy', 2);
  if (policy.status !== 'found') return { ok: false, code: 'identity-current-index-reference-invalid', file: root.indexFile };
  for (const line of raw.slice(policy.bounds.bodyStart, policy.bounds.end).split(/\r?\n/)) {
    if (!/\[[^\]]+\]\([^)]+\)/.test(line) || !/rawSHA256\s*=/i.test(line)) continue;
    const reference = parseShardReference(line);
    if (!reference || (line.match(/\[[^\]]+\]\([^)]+\)/g) || []).length !== 1
      || (line.match(/rawSHA256\s*=/gi) || []).length !== 1) return { ok: false, code: 'identity-current-index-reference-invalid' };
    references.push({ path: reference.path, expectedHash: reference.hash, kind: 'currentShard' });
  }
  return { ok: true, references };
}

function escapeRegexp(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function readIdentityInputBytes(repoRoot, file) {
  if (typeof file !== 'string' || file.includes('\\') || file.includes('\0') || !/\.json$/.test(file)
    || file.split('/').some((part) => !part || part === '.' || part === '..') || path.isAbsolute(file) || /^[A-Za-z]:/.test(file)) return { ok: false, code: 'identity-input-path-invalid' };
  try {
    const root = path.resolve(repoRoot);
    return readStableIdentityFile(path.join(root, file));
  } catch { return { ok: false, code: 'identity-input-unreadable' }; }
}

function readStableIdentityFile(absolute) {
  let fd;
  try {
    const root = path.parse(absolute).root;
    const realpath = (value) => fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
    const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
    let current = root;
    for (const part of path.relative(root, absolute).split(path.sep).slice(0, -1)) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink() || !same(realpath(current), current)) return { ok: false, code: 'identity-input-path-unsafe' };
    }
    const before = fs.lstatSync(absolute, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > 1024n * 1024n) return { ok: false, code: 'identity-input-file-invalid' };
    fd = fs.openSync(absolute, fs.constants.O_RDONLY | Number(fs.constants.O_NOFOLLOW || 0));
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.size > 1024n * 1024n) return { ok: false, code: 'identity-input-file-invalid' };
    const bytes = fs.readFileSync(fd);
    const closed = fs.fstatSync(fd, { bigint: true });
    const after = fs.lstatSync(absolute, { bigint: true });
    if (BigInt(bytes.length) !== opened.size || !sameDocFileIdentity(before, after) || !sameDocFileIdentity(opened, closed)
      || !sameDocFileIdentity(closed, after, { crossStatApis: true })) return { ok: false, code: 'identity-input-read-race' };
    return { ok: true, bytes };
  } catch { return { ok: false, code: 'identity-input-unreadable' }; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

function readIdentityTemplate(context, templateId) {
  const binding = context.config?._templateBindings?.byId?.[templateId];
  if (!binding || typeof binding.relPath !== 'string' || !binding.relPath) return { ok: false, code: 'identity-template-source-missing' };
  const source = path.resolve(context.root, binding.relPath);
  const raw = readStableIdentityFile(source);
  if (!raw.ok) return { ok: false, code: 'identity-template-source-unreadable' };
  const parsed = parseStrictJson(raw.bytes.toString('utf8'));
  if (!parsed.ok || parsed.value.id !== templateId || hashRawDocumentContent(canonicalizeTextBytes(raw.bytes)) !== binding.templateHash) {
    return { ok: false, code: 'identity-template-source-changed' };
  }
  return { ok: true, rawHash: hashRawDocumentContent(raw.bytes) };
}

module.exports = { IDENTITY_SCHEMA, IDENTITY_OPERATION, PROOF_SCHEMA, validateIdentityManifest, verifyRecoveryIdentityGroup, readIdentityInputBytes };
