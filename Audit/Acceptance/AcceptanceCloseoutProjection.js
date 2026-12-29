// @aiep trusted-template-migration-recovery-plan#feature/shared-scope-freshness
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { splitNul, parseNameStatus } = require('../GitUtils.js');
const { isDocOpProofReference } = require('../DocEvidence.js');
const { readMarkdownLinesOutsideFencedCode } = require('../DocumentGate/DocumentTemplateQuality.js');
const { parseFrontMatter } = require('../DocumentGate/MarkdownDocumentParser.js');
const { collectMetadataProjection, metadataProjectionRecord } = require('./AcceptanceMetadataCompatibility.js');
const { getCloseoutProposalView } = require('./AcceptanceCloseoutProposal.js');
const { prepareTestedRenames } = require('./AcceptanceTestedRename.js');

const MAX_ENTRIES = 4096;
const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_GIT_BYTES = 16 * 1024 * 1024;
const MAX_BLOBS_PER_BATCH = 15;
const MAX_WORKTREE_BATCH_CHARS = 8192;

function captureCloseoutProjection(options, support) {
  support = { ...support, sourceCache: new Map(), sourceBytes: 0 };
  let current;
  try {
    const expected = options.proof?.freshness;
    validateBaseline(expected, options.command, support);
    const captured = support.captureSnapshot(options);
    if (!captured.ok) return captured;
    current = captured.snapshot;
    if (options.metadataOnly === true && current.snapshotHash !== options.metadataObservedHash) fail('metadata复核期间原始快照已变化。', 'E_ACCEPTANCE_SNAPSHOT_UNSTABLE');
    if (current.engineBuildId !== expected.engineBuildId) fail('engineBuildId 已变化。', 'E_ACCEPTANCE_ENGINE_STALE');
    if (current.artifacts.hash !== expected.artifacts?.hash) fail('artifact 原始状态已变化。', 'E_ACCEPTANCE_ARTIFACT_STALE');
    if (current.git.artifactExclusionsHash !== expected.git.artifactExclusionsHash) fail('artifact 路径合同已变化。');
    const allowed = options.metadataOnly === true ? { ok: true, paths: [] } : support.resolveAllowedPaths(options);
    if (!allowed.ok) return allowed;
    const readDocumentLock = () => require('../DocManagedWriteLock.js').getOwnedDocumentLock(
      options.documentLockCapability, options.repoRoot, allowed.paths[0]);
    const documentLockRef = options.documentLockCapability === undefined ? null : readDocumentLock();
    if (options.documentLockCapability !== undefined && (!documentLockRef || !allowed.paths.includes(documentLockRef))) {
      fail('收口持锁能力无效或未绑定本次锁路径。');
    }
    support.proposal = getCloseoutProposalView(options.closeoutProposal, options.repoRoot);
    if (support.proposal && support.proposal.file !== allowed.paths[0]) fail('closeout提案目标不匹配。');
    const excluded = new Set(allowed.paths);
    const peerResult = support.normalizePeerTargetPlans(options.metadataOnly === true ? [] : options.peerTargetPlans, excluded);
    if (!peerResult.ok) return peerResult;
    const peers = new Set(peerResult.paths);
    const tested = new Set(options.command.scopeFiles);
    const originalGit = new Map(expected.git.entries.map((entry) => [entry.path, entry]));
    const original = new Map([...expected.git.entries, ...expected.scopeFiles.entries].map((entry) => [entry.path, entry]));
    const observed = new Map([...current.git.entries, ...current.scopeFiles.entries].map((entry) => [entry.path, entry]));
    const hashBudget = { remaining: 64 * 1024 * 1024 - [...current.git.entries, ...current.scopeFiles.entries,
      ...current.artifacts.entries].reduce((bytes, entry) => bytes + entry.bytes, 0) };
    const capturedGitInputs = [];
    for (const file of originalGit.keys()) {
      if (observed.has(file)) continue;
      const capturedInput = support.captureFileEntry(options.repoRoot, file, { allowMissing: true, hashBudget });
      if (!capturedInput.ok) return capturedInput;
      const actual = { path: file, ...capturedInput.entry };
      observed.set(file, actual);
      capturedGitInputs.push(actual);
    }
    const projections = new Map();
    const generatedOps = new Map();
    const sources = new Map();
    const context = { root: options.repoRoot, hostRoot: path.join(options.repoRoot, '.openfsn', 'aiaudit'),
      closeoutProposal: options.closeoutProposal };
    const oldTree = readTree(options.repoRoot, expected.git.head, support);
    const newTree = current.git.head === expected.git.head ? oldTree : readTree(options.repoRoot, current.git.head, support);
    const index = readIndex(options.repoRoot, support);
    const caseReplacements = [];
    const renames = prepareTestedRenames(options, support, {
      originalGit, original, observed, oldTree, newTree, index, excluded, peers, capturedGitInputs, hashBudget, caseReplacements,
      sameRaw, rawHash, readSafeSource, readGitBlob, fail,
    });
    const renameSources = new Set(renames.map((entry) => entry.oldPath));
    const metadata = collectMetadataProjection(options, { original, observed, oldTree, excluded, peers,
      readOriginal: (oid) => readGitBlob(options.repoRoot, oid, support) });
    const officialPeers = new Set();
    const peerHeadSources = [];
    for (const file of peers) {
      if (!/\.md$/i.test(file)) continue;
      let actual = observed.get(file);
      if (actual?.exists === false || (!actual && !oldTree.has(file))) continue;
      const header = readSafeSource(options.repoRoot, file, support, true);
      if (parseFrontMatter(header.bytes.toString('utf8')).data?.template !== 'PlanV1') continue;
      const source = readSafeSource(options.repoRoot, file, support);
      if (!actual) {
        actual = { path: file, exists: true, sha256: source.rawHash, bytes: source.bytes.length, mode: source.mode };
        observed.set(file, actual);
      }
      if (source.rawHash !== actual.sha256) fail('peer Plan在快照后发生变化。');
      if (!original.has(file) && oldTree.has(file)) {
        peerHeadSources.push({ file, oid: oldTree.get(file).oid, mode: actual.mode });
      }
    }
    readGitBlobs(options.repoRoot, peerHeadSources.map(({ oid }) => oid), support);
    for (const { file, oid, mode } of peerHeadSources) {
      const bytes = readGitBlob(options.repoRoot, oid, support);
      original.set(file, { path: file, exists: true, sha256: rawHash(bytes), bytes: bytes.length, mode, modeFromHead: true });
    }
    const ownPlan = allowed.paths[0];
    const receipt = options.closeoutReceipt;
    const ownHashes = new Set([original.get(ownPlan)?.sha256]);
    if (receipt) { ownHashes.add(receipt.planBeforeHash); ownHashes.add(receipt.planAfterHash); }
    if (receipt && options.currentPlanHash !== receipt.planAfterHash) {
      try {
        const source = readSafeSource(options.repoRoot, ownPlan, support);
        if (source.rawHash !== options.currentPlanHash || receipt.allowedDelta.environment.schemaVersion !== 3) throw new Error('target');
        const chain = inspectPeerCloseouts(context, ownPlan, { exists: true, sha256: receipt.planAfterHash },
          { exists: true, sha256: source.rawHash }, support);
        if (!chain.edges.length) throw new Error('empty-chain');
        for (const edge of chain.edges) {
          ownHashes.add(edge.op.beforeHash); ownHashes.add(edge.op.afterHash);
          generatedOps.set(edge.opRef, chain.sourceByRef.get(edge.opRef));
        }
        for (const item of chain.sources) sources.set(item.ref, item);
      } catch { fail('当前Plan无法沿完整官方增量closeout原始字节链回到原receipt。', 'E_CLOSEOUT_RECEIPT_PLAN_DRIFT'); }
    }
    const currentOwn = observed.get(ownPlan);
    const preparing = receipt && currentOwn?.sha256 === receipt.planBeforeHash
      && options.currentPlanHash === receipt.planAfterHash && receipt.planBeforeHash !== receipt.planAfterHash;
    for (const file of allowed.paths.slice(1)) {
      if (file === documentLockRef) continue;
      const exists = fs.existsSync(path.join(options.repoRoot, ...file.split('/')));
      if (!exists) { if (receipt && !preparing) fail('当前closeout的正式doc-op缺失。'); continue; }
      if (!receipt || file !== receipt.allowedDelta.docOpProofRef) fail('closeout doc-op没有本次receipt绑定。');
      const source = readSafeSource(options.repoRoot, file, support);
      if (source.rawHash !== receipt.allowedDelta.docOpRawHash) fail('当前closeout的doc-op原始字节已变化。');
      generatedOps.set(file, source);
      sources.set(file, source);
      if (!observed.has(file)) observed.set(file, { path: file, exists: true, sha256: source.rawHash, bytes: source.bytes.length, mode: source.mode });
    }
    for (const [file, entry] of original) {
      if (excluded.has(file)) {
        if (options.verifyAllowedPlanBaseline && file === allowed.paths[0] && !sameRaw(entry, observed.get(file))) fail('目标Plan已偏离被测原始字节。');
        continue;
      }
      const actual = observed.get(file);
      if (peers.has(file) && !renameSources.has(file) && /\.md$/i.test(file)
        && parseFrontMatter(readSafeSource(options.repoRoot, file, support, true).bytes.toString('utf8')).data?.template === 'PlanV1') {
        const chain = inspectPeerCloseouts(context, file, entry, actual, support);
        if (chain.terminal.length) officialPeers.add(file);
        if (entry.modeFromHead && !chain.edges.length && current.git.entries.some((item) => item.path === file
          && item.modeWorktree !== oldTree.get(file)?.mode)) fail('HEAD基线peer出现未验证的工作树mode变化。');
        for (const source of chain.sources) sources.set(source.ref, source);
        if (!sameRaw(entry, actual)) {
          if (!chain.edges.length) fail(`peer ${file} 不存在闭合的官方closeout原始字节链。`);
          if (options.expectedPeerProofRefs) {
            const expectedRefs = options.expectedPeerProofRefs[file];
            if (!Array.isArray(expectedRefs) || chain.edges.length !== 1
              || JSON.stringify(chain.edges[0].receipts.map(item => item.proofRef).sort()) !== JSON.stringify([...expectedRefs].sort())) {
              fail(`peer ${file} 的收口证据不属于本次复验批次。`);
            }
          }
          projections.set(file, chain);
          for (const edge of chain.edges) generatedOps.set(edge.opRef, chain.sourceByRef.get(edge.opRef));
        }
      } else if (!sameRaw(entry, actual) && !metadata.paths.has(file)) fail(`被测输入 ${file} 的原始内容已变化。`);
    }
    const priorSources = options.projectionEnvironment?.peerSources;
    if (priorSources !== undefined) {
      if (!Array.isArray(priorSources) || priorSources.length > MAX_ENTRIES) fail('peer来源绑定结构无效。', 'E_ACCEPTANCE_PROJECTION_INVALID');
      for (const source of priorSources) {
        if (!source || !support.validateRelativePath(source.ref).ok || !isHash(source.rawHash)) fail('peer来源绑定无效。', 'E_ACCEPTANCE_PROJECTION_INVALID');
        const actual = readSafeSource(options.repoRoot, source.ref, support);
        if (actual.rawHash !== source.rawHash) fail('既存peer来源原始字节已变化。');
        sources.set(source.ref, actual);
      }
    }
    for (const entry of current.git.entries) {
      if (entry.oldPath && !expected.git.entries.some((item) => item.path === entry.path && item.oldPath === entry.oldPath)) fail('出现未测rename。');
      if (excluded.has(entry.path) || original.has(entry.path)) continue;
      const generated = generatedOps.get(entry.path);
      if (!generated || entry.sha256 !== generated.rawHash) fail(`出现未测changed-set路径：${entry.path}。`);
    }
    if (current.git.head !== expected.git.head) {
      const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', expected.git.head, current.git.head], {
        cwd: options.repoRoot, encoding: 'utf8', shell: false, windowsHide: true, timeout: 30000, maxBuffer: MAX_GIT_BYTES,
      });
      if (ancestor.error || ancestor.status !== 0) fail('当前HEAD不是被测HEAD的后续提交。');
    }
    const blobCache = new Map();
    // 只预取本拍已经验证的已测变更路径；每个投影独立核对，不跨两拍或事务复用结果。
    const pendingBlobOids = new Map([...originalGit].filter(([file, entry]) => file !== ownPlan
      && entry.xy?.[1] === '.' && entry.xy?.[0] !== '.' && entry.indexOid && !/^0+$/.test(entry.indexOid)
      && observed.get(file)?.exists && sameRaw(original.get(file), observed.get(file)))
      .map(([file, entry]) => [file, entry.indexOid]));
    const pendingBlobs = [...pendingBlobOids.keys()];
    let nextPendingBlob = 0;
    const workBlob = (file, entry, length) => {
      const key = `${file}:${length}`;
      if (blobCache.has(key)) return blobCache.get(key);
      if (!entry?.exists) return '';
      const files = [file];
      let argumentChars = 2 * file.length + 3;
      while (files.length < MAX_BLOBS_PER_BATCH && nextPendingBlob < pendingBlobs.length) {
        const next = pendingBlobs[nextPendingBlob];
        if (files.includes(next) || blobCache.has(`${next}:${length}`)) { nextPendingBlob++; continue; }
        const addedChars = 2 * next.length + 3;
        if (argumentChars + addedChars > MAX_WORKTREE_BATCH_CHARS) break;
        files.push(next);
        argumentChars += addedChars;
        nextPendingBlob++;
      }
      const result = support.runGit(options.repoRoot, ['hash-object', '--no-filters', '--', ...files]);
      if (!result.ok) fail('无法核对工作树blob。');
      const hashes = result.stdout.toString('utf8').trim().split(/\r?\n/);
      const validHash = new RegExp(`^[a-f0-9]{${length}}$`);
      if (hashes.length !== files.length || hashes.some((oid, index) => !validHash.test(oid)
        || (pendingBlobOids.has(files[index]) && pendingBlobOids.get(files[index]) !== oid))) fail('工作树blob身份无效。');
      for (let index = 0; index < files.length; index++) blobCache.set(`${files[index]}:${length}`, hashes[index]);
      return blobCache.get(key);
    };
    let committedRelations;
    for (const entry of renames) {
      const before = oldTree.get(entry.oldPath);
      const target = { oid: entry.indexOid, mode: entry.modeIndex };
      const unchangedHead = sameGitBlob(before, newTree.get(entry.oldPath)) && !newTree.has(entry.path);
      const committedRename = !newTree.has(entry.oldPath) && sameGitBlob(target, newTree.get(entry.path));
      if ((!unchangedHead && !committedRename) || index.has(entry.oldPath)
        || !sameGitBlob(target, index.get(entry.path))
        || entry.indexOid !== workBlob(entry.path, observed.get(entry.path), entry.indexOid.length)) {
        fail('已测rename的HEAD端点、index或工作树blob身份已变化。');
      }
      if (unchangedHead) {
        const actual = current.git.entries.find((item) => item.path === entry.path);
        if (!actual || ['path', 'oldPath', 'xy', 'submodule', 'headOid', 'indexOid', 'modeHead', 'modeIndex', 'modeWorktree', 'renameScore']
          .some((key) => actual[key] !== entry[key])) fail('当前Git记录不再是原被测rename关系。');
      } else {
        if (!committedRelations) {
          const diff = support.runGit(options.repoRoot, ['diff', '--name-status', '-z', '--find-renames', '--no-ext-diff',
            '--no-textconv', expected.git.head, current.git.head, '--'], { maxOutputBytes: MAX_GIT_BYTES });
          if (!diff.ok) fail('无法核对已提交rename的全体Git配对关系。');
          committedRelations = parseNameStatus(diff.stdout);
        }
        const actual = committedRelations.filter((item) => item.path === entry.path);
        if (actual.length !== 1 || actual[0].oldPath !== entry.oldPath || !/^R\d{1,3}$/.test(actual[0].status)
          || Number(actual[0].status.slice(1)) !== Number(entry.renameScore.slice(1))) {
          fail('HEAD变化不是原被测rename的真实Git配对关系。');
        }
      }
    }
    const legalWorkingModes = (file) => {
      const captured = original.get(file);
      const modes = new Set([oldTree.get(file)?.mode].filter(Boolean));
      if (captured && !captured.modeFromHead) {
        const rawMode = Number.parseInt(captured.mode || '100644', 8);
        modes.add((rawMode & 0o111) ? '100755' : '100644');
      }
      const rename = renames.find((entry) => entry.path === file);
      if (rename) modes.add(rename.modeIndex);
      if (generatedOps.has(file) || !modes.size) modes.add('100644');
      return modes;
    };
    const legalCurrentBlob = (file, item) => {
      if (!tested.has(file) && !originalGit.has(file) && !generatedOps.has(file) && !officialPeers.has(file) && !metadata.paths.has(file)) return false;
      const actual = observed.get(file);
      if (!item) return original.get(file)?.exists === false;
      if (!actual?.exists) return false;
      if (!legalWorkingModes(file).has(item.mode)) return false;
      if (file === ownPlan) return ownHashes.has(rawHash(readGitBlob(options.repoRoot, item.oid, support)));
      if (item.oid === workBlob(file, actual, item.oid.length)) return true;
      const chain = projections.get(file);
      if (!chain) return false;
      const hash = rawHash(readGitBlob(options.repoRoot, item.oid, support));
      return chain.edges.some((edge) => edge.op.beforeHash === hash || edge.op.afterHash === hash);
    };
    for (const file of new Set([...oldTree.keys(), ...newTree.keys()])) {
      const before = oldTree.get(file);
      const after = newTree.get(file);
      if (sameGitBlob(before, after)) continue;
      if (!original.has(file) && !generatedOps.has(file)) fail(`HEAD引入未测路径：${file}。`);
      if (generatedOps.has(file)) {
        const actual = readSafeSource(options.repoRoot, file, support);
        observed.set(file, { path: file, exists: true, sha256: actual.rawHash, bytes: actual.bytes.length });
      }
      if (!legalCurrentBlob(file, after)) fail(`HEAD的 ${file} blob不是被测字节或官方closeout端点。`);
    }
    for (const file of new Set([...oldTree.keys(), ...originalGit.keys(), ...index.keys()])) {
      const before = originalGit.get(file);
      const baseline = before
        ? (/^0+$/.test(before.indexOid || '') || !before.indexOid ? null : { oid: before.indexOid, mode: before.modeIndex })
        : oldTree.get(file);
      if (before && !baseline && oldTree.has(file) && original.get(file)?.exists === true) fail(`原proof的 ${file} 存在staged删除。`);
      if (before && baseline && !sameGitBlob(baseline, oldTree.get(file))
        && !legalCurrentBlob(file, baseline)
        && (!legalWorkingModes(file).has(baseline.mode)
          || rawHash(readGitBlob(options.repoRoot, baseline.oid, support)) !== original.get(file)?.sha256)) {
        fail(`原proof的 ${file} index不是原HEAD、被测字节或官方端点。`);
      }
      const actual = index.get(file);
      if (sameGitBlob(baseline, actual)) continue;
      if (!original.has(file) && !generatedOps.has(file)) fail(`index出现未测路径：${file}。`);
      if (generatedOps.has(file) && !observed.has(file)) {
        const source = readSafeSource(options.repoRoot, file, support);
        observed.set(file, { path: file, exists: true, sha256: source.rawHash, bytes: source.bytes.length });
      }
      if (!legalCurrentBlob(file, actual)) fail(`index的 ${file} 与被测字节不同或存在staged删除。`);
    }
    const treeEntries = [...oldTree].filter(([file]) => !excluded.has(file)).map(([file, item]) => ({ path: file, metadata: `${item.mode} ${item.kind} ${item.oid}` }));
    const changed = expected.git.entries.filter((entry) => !excluded.has(entry.path));
    const scoped = expected.scopeFiles.entries.filter((entry) => !excluded.has(entry.path));
    const peerSources = priorSources === undefined ? [...sources.values()].map(({ ref, rawHash: hash }) => ({ ref, rawHash: hash })).sort(byRef) : priorSources;
    const snapshot = {
      schemaVersion: 3, allowedPath: allowed.paths[0], ...(allowed.paths.length > 1 ? { allowedPaths: allowed.paths } : {}),
      git: { head: current.git.head, treeHash: support.sha256Stable(treeEntries), treeFileCount: treeEntries.length,
        changedSetHash: support.sha256Stable(changed), changedFileCount: changed.length,
        artifactExclusionsHash: current.git.artifactExclusionsHash },
      scopeFiles: { hash: support.sha256Stable(scoped), count: scoped.length },
      artifacts: { hash: current.artifacts.hash, count: current.artifacts.count },
      peerTargetPlans: { hash: support.sha256Stable(peerResult.paths), count: peerResult.paths.length },
      peerSources, engineBuildId: current.engineBuildId,
    };
    const compatibility = metadataProjectionRecord(metadata, observed);
    if (compatibility) snapshot.metadataCompatibility = compatibility;
    if (options.projectionEnvironment?.metadataCompatibility !== undefined
      && support.sha256Stable(options.projectionEnvironment.metadataCompatibility) !== support.sha256Stable(compatibility)) {
      fail('metadata兼容集合的当前原始字节已变化。');
    }
    if (documentLockRef && readDocumentLock() !== documentLockRef) fail('收口持锁能力在快照期间失效。');
    snapshot.snapshotHash = support.computeContentSnapshotHash(snapshot);
    return { ok: true, snapshot, observationHash: support.sha256Stable({ current: current.snapshotHash, capturedGitInputs, caseReplacements, index: [...index],
      peerSources: [...sources.values()].map(({ ref, rawHash: hash }) => ({ ref, rawHash: hash })).sort(byRef) }) };
  } catch (error) {
    const expected = options.proof?.freshness;
    const dimensions = [];
    if (current) {
      for (const key of ['head', 'treeHash', 'changedSetHash', 'artifactExclusionsHash']) if (current.git[key] !== expected?.git?.[key]) dimensions.push(`git.${key}`);
      if (current.scopeFiles.hash !== expected?.scopeFiles?.hash) dimensions.push('scopeFiles.hash');
      if (current.artifacts.hash !== expected?.artifacts?.hash) dimensions.push('artifacts.hash');
      if (current.engineBuildId !== expected?.engineBuildId) dimensions.push('engineBuildId');
    }
    return { ok: false, status: error.status || 'failed', code: error.code || 'E_ACCEPTANCE_CHANGED_SET_STALE',
      message: error.projectionMessage || '无法证明closeout仅有已测同字节迁移与官方delta。', changedDimensions: dimensions };
  }
}

function validateBaseline(expected, command, support) {
  if (expected?.git?.entriesVersion !== 1 || !/^[a-f0-9]{40,64}$/.test(expected.git.head || '')
    || !Array.isArray(expected.git.entries) || !Array.isArray(expected.scopeFiles?.entries)
    || expected.git.entries.length > MAX_ENTRIES || expected.scopeFiles.entries.length > MAX_ENTRIES
    || support.sha256Stable(expected.git.entries) !== expected.git.changedSetHash
    || support.sha256Stable(expected.scopeFiles.entries) !== expected.scopeFiles.hash) fail('proof没有自洽的有界已测输入。', 'E_ACCEPTANCE_PROJECTION_INVALID');
  for (const entries of [expected.git.entries, expected.scopeFiles.entries]) {
    const paths = new Set();
    let bytes = 0;
    for (const entry of entries) {
      const normalized = support.validateRelativePath(entry?.path);
      if (!normalized.ok || normalized.path !== entry.path || paths.has(entry.path)
        || !isHash(entry.sha256) || typeof entry.exists !== 'boolean' || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0
        || (entry.oldPath && !support.validateRelativePath(entry.oldPath).ok)) fail('proof输入条目无效。', 'E_ACCEPTANCE_PROJECTION_INVALID');
      paths.add(entry.path);
      bytes += entry.bytes;
      if (bytes > 64 * 1024 * 1024) fail('proof输入超过既有哈希预算。', 'E_ACCEPTANCE_PROJECTION_INVALID');
    }
  }
  if (!Array.isArray(command?.scopeFiles) || command.scopeFiles.length !== expected.scopeFiles.entries.length
    || command.scopeFiles.some((file) => !expected.scopeFiles.entries.some((entry) => entry.path === file))) fail('proof scope条目与当前命令不一致。', 'E_ACCEPTANCE_PROJECTION_INVALID');
}

function inspectPeerCloseouts(context, file, baseline, current, support) {
  if (!current?.exists || !baseline?.exists) {
    if (!sameRaw(baseline, current)) fail('peer Plan出现未测增删。');
    return { edges: [], terminal: [], sources: [], sourceByRef: new Map() };
  }
  const lifecycle = require('../DocManagedRawChain.js');
  const markdown = readSafeSource(context.root, file, support).bytes.toString('utf8');
  const rows = readCurrentPassRows(markdown);
  const candidates = [];
  const recoveryRefs = new Set();
  const checkedRecoveryAnchors = new Set();
  const directory = path.join(context.hostRoot, 'doc-ops');
  let names;
  try {
    if (fs.lstatSync(directory).isSymbolicLink()) fail('doc-op目录不可为链接。');
    names = fs.readdirSync(directory);
    const proposed = support.proposal?.file === file ? path.basename(support.proposal.opRef) : '';
    if (proposed && !names.includes(proposed)) names.push(proposed);
  } catch { if (sameRaw(baseline, current)) return { edges: [], terminal: [], sources: [], sourceByRef: new Map() }; fail('peer缺少官方doc-op来源。'); }
  if (names.length > MAX_ENTRIES) fail('doc-op数量超过既有上限。');
  const lossHelpers = require('./AcceptanceObligations.js');
  const visibleRecovery = lossHelpers.findLossRecoveryMarkers(markdown);
  let recoveryState;
  if (visibleRecovery.length) {
    recoveryState = require('./AcceptanceEvidenceLossRecovery.js').readAcceptanceEvidenceLossRecoveries(context, file);
    if (!recoveryState.ok || visibleRecovery.some((item) => !recoveryState.recoveries.some((entry) => entry.op.opId === item.id))) fail('恢复见证无效。');
  }
  for (const name of names) {
    const ref = `.openfsn/aiaudit/doc-ops/${name}`;
    if (!isDocOpProofReference(ref)) continue;
    const source = readSafeSource(context.root, ref, support);
    if (!Object.hasOwn(source, 'operation')) {
      try { source.operation = JSON.parse(source.bytes.toString('utf8')); } catch { source.operation = null; }
    }
    const op = source.operation;
    if (!op || op.operation !== 'doc.closeout.apply') continue;
    if (op.file !== file) continue;
    const members = Array.isArray(op.command?.batch) ? op.command.batch : [op.command];
    if (!members.length || members.length > 16 || members.some((member) =>
      !/^\.openfsn\/aiaudit\/TrustLoop\/AcceptanceCloseoutReceipts\/[a-f0-9]{64}\.json$/.test(member?.receiptRef || '')
      || !/^\.openfsn\/aiaudit\/TrustLoop\/AcceptanceProofs\/[a-f0-9]{64}\.json$/.test(member?.proofRef || ''))) continue;
    let missingSource = false;
    for (const member of members) {
      for (const memberRef of [member.receiptRef, member.proofRef]) {
        try { readSafeSource(context.root, memberRef, support); }
        catch (error) {
          if (error.code !== 'ENOENT') throw error;
          missingSource = true;
        }
      }
    }
    if (missingSource) {
      const loss = require('./AcceptanceEvidenceLossRecovery.js');
      const states = members.map((member) => ({ receipt: loss.readEvidenceState(context.root, member.receiptRef),
        proof: loss.readEvidenceState(context.root, member.proofRef) }));
      if (states.some((state) => !state.receipt.ok || !state.proof.ok)) fail('旧 closeout 原件状态无法确认。');
      const missing = members.filter((member, index) => !states[index].receipt.present || !states[index].proof.present);
      if (!missing.length || members.some((member) => support.proposal?.readSource(member.receiptRef)
        || support.proposal?.readSource(member.proofRef))) fail('旧 closeout 原件状态在读取期间变化。');
      recoveryState ||= loss.readAcceptanceEvidenceLossRecoveries(context, file);
      if (!recoveryState.ok) fail('恢复见证无效。');
      if (members.some((member) => !loss.verifyMember(context, file, op, ref, member).ok)) fail('旧 closeout 原件无效。');
      const isolated = recoveryState.recoveryByOldRef.get(ref) || [];
      for (let index = 0; index < members.length; index++) {
        const member = members[index];
        const match = isolated.find((item) => item.commandId === member.commandId
          && item.receiptRef === member.receiptRef && item.proofRef === member.proofRef);
        if (missing.includes(member) && !match) {
          const missingRefs = [
            !states[index].receipt.present && `receiptRef=${member.receiptRef}`,
            !states[index].proof.present && `proofRef=${member.proofRef}`,
          ].filter(Boolean);
          fail(`旧 closeout 存在未声明的缺失原件：docOpRef=${ref}; commandId=${member.commandId}; ${missingRefs.join('; ')}`,
            'E_ACCEPTANCE_EVIDENCE_LOSS_UNDECLARED');
        }
        if (states[index].receipt.present) recoveryRefs.add(member.receiptRef);
        if (states[index].proof.present) recoveryRefs.add(member.proofRef);
      }
      recoveryRefs.add(ref);
      for (const recovery of recoveryState.recoveries.filter((item) => item.recoveryByOldRef.has(ref))) {
        if (!checkedRecoveryAnchors.has(recovery.opRef)) {
          checkRecoveryAnchor(context, file, recovery, markdown, current, rows, lifecycle);
          checkedRecoveryAnchors.add(recovery.opRef);
        }
        recoveryRefs.add(recovery.opRef);
        for (const member of recovery.recovery.members) {
          recoveryRefs.add(member.docOpRef);
          if (member.receipt.present) recoveryRefs.add(member.receiptRef);
          if (member.proof.present) recoveryRefs.add(member.proofRef);
        }
      }
      continue;
    }
    const candidate = lifecycle.readCloseoutHistoryEdge(context, file, name, op, ref);
    const registered = recoveryState?.recoveryByOldRef.has(ref);
    if (registered && !candidate) fail('已登记旧 closeout 原件未通过完整历史验证。');
    if (candidate) {
      if (candidate.receipts.some((receipt) => receipt.allowedDelta.environment.schemaVersion === 3
        && receipt.allowedDelta.docOpRawHash !== source.rawHash)) fail('peer官方doc-op原始字节已变化。');
      if (registered) {
        recoveryRefs.add(ref);
        for (const receipt of candidate.receipts) { recoveryRefs.add(receipt.receiptRef); recoveryRefs.add(receipt.proofRef); }
        for (const recovery of recoveryState.recoveries.filter((item) => item.recoveryByOldRef.has(ref))) {
          if (!checkedRecoveryAnchors.has(recovery.opRef)) {
            checkRecoveryAnchor(context, file, recovery, markdown, current, rows, lifecycle);
            checkedRecoveryAnchors.add(recovery.opRef);
          }
          recoveryRefs.add(recovery.opRef);
        }
      } else candidates.push(candidate);
    }
  }
  const terminal = candidates.filter((candidate) => lifecycle.isTrustedCloseoutHistoryEdge(context, file, candidate, [], rows, current.sha256));
  const trusted = new Set(terminal);
  const queue = [...terminal];
  for (let offset = 0; offset < queue.length && offset < MAX_ENTRIES; offset++) {
    for (const candidate of candidates) if (!trusted.has(candidate)
      && (lifecycle.isTrustedReplacementWitness(candidate, queue[offset])
        || lifecycle.isTrustedCloseoutAppendWitness(context, file, candidate, queue[offset], rows))) {
      trusted.add(candidate); queue.push(candidate);
    }
  }
  const edges = [];
  let cursor = current.sha256;
  const seen = new Set();
  while (cursor !== baseline.sha256) {
    if (edges.length >= 128 || seen.has(cursor)) fail('peer closeout链不闭合或超限。');
    seen.add(cursor);
    const next = [...trusted].filter((candidate) => candidate.op.afterHash === cursor);
    if (next.length !== 1) fail('peer closeout链缺失或存在歧义。');
    if (next[0].receipts.some((receipt) => receipt.allowedDelta.environment.schemaVersion !== 3)) fail('旧schema边不能成为新增前向投影。');
    edges.push(next[0]); cursor = next[0].op.beforeHash;
  }
  const refs = new Set(recoveryRefs);
  for (const candidate of [...terminal, ...edges]) {
    refs.add(candidate.opRef);
    for (const receipt of candidate.receipts) { refs.add(receipt.receiptRef); refs.add(receipt.proofRef); }
  }
  const sources = [...refs].map((ref) => readSafeSource(context.root, ref, support));
  return { edges, terminal, sources, sourceByRef: new Map(sources.map((source) => [source.ref, source])) };
}

function checkRecoveryAnchor(context, file, recovery, markdown, current, rows, lifecycle) {
  const helpers = require('./AcceptanceObligations.js');
  const markers = recovery.recovery.members.filter((item) => item.marker !== null);
  const lines = helpers.readLossAcceptanceLines(markdown);
  const anchor = helpers.lossRecoveryAnchor(recovery.op.opId);
  const anchored = lines.filter((line) => line === anchor).length === 1;
  const complete = markers.length > 0 && markers.every((item) => lines.filter((line) => line === item.marker.replace(/\r$/, '')).length === 1);
  const compressed = anchored && markers.length > 0 && markers.every((item) => !lines.includes(item.marker.replace(/\r$/, '')));
  if ((!complete || anchored) && !compressed) fail('恢复标记不完整。');
  if ((compressed && recovery.op.afterHash === current.sha256)
    || (recovery.op.afterHash !== current.sha256 && !lifecycle.hasManagedRawChain(context, file,
      recovery.op.afterHash, current.sha256, rows))) fail('恢复见证未锚定当前 Plan。');
}

function readCurrentPassRows(markdown) {
  const rows = [];
  let inside = false;
  for (const line of readMarkdownLinesOutsideFencedCode(markdown)) {
    if (/^## /.test(line)) { inside = /^## acceptanceRecords(?:\s+\[.*\])?\s*$/.test(line); continue; }
    if (!inside) continue;
    const match = /^- test\/([^:]+): (pass|pending|fail|blocked): /.exec(line);
    if (!match) continue;
    const evidence = {};
    for (const part of line.split(';').slice(1)) {
      const field = /^([A-Za-z][A-Za-z0-9_-]*)=(.+)$/.exec(part.trim());
      if (field) { if (Object.hasOwn(evidence, field[1])) fail('peer receipt见证字段重复。'); evidence[field[1]] = field[2].trim(); }
    }
    if (evidence.receiptId && match[1] !== `closeout-${evidence.receiptId.slice(7, 23)}`) fail('peer receipt记录身份不匹配。');
    rows.push({ id: match[1], status: match[2], evidence });
  }
  return rows;
}

function readTree(repo, ref, support) {
  const result = support.runGit(repo, ['ls-tree', '-r', '-z', '--full-tree', ref]);
  if (!result.ok) fail('无法读取被测或当前HEAD tree。');
  const entries = new Map();
  for (const record of splitNul(result.stdout)) {
    const match = /^([0-7]{6}) ([a-z]+) ([a-f0-9]{40,64})\t([\s\S]+)$/.exec(record);
    if (!match || !support.validateRelativePath(match[4]).ok) fail('HEAD tree路径或记录无效。');
    entries.set(match[4], { mode: match[1], kind: match[2], oid: match[3] });
  }
  return entries;
}

function readIndex(repo, support) {
  const result = support.runGit(repo, ['ls-files', '--stage', '-z']);
  if (!result.ok) fail('无法读取真实Git index。');
  const entries = new Map();
  for (const record of splitNul(result.stdout)) {
    const match = /^([0-7]{6}) ([a-f0-9]{40,64}) ([0-3])\t([\s\S]+)$/.exec(record);
    if (!match || match[3] !== '0' || !support.validateRelativePath(match[4]).ok || entries.has(match[4])) fail('index路径、stage或记录无效。');
    entries.set(match[4], { mode: match[1], oid: match[2] });
  }
  return entries;
}

function readSafeSource(repo, ref, support, headerOnly = false) {
  const cacheKey = `${headerOnly ? 'header:' : 'file:'}${ref}`;
  if (support.sourceCache.has(cacheKey)) return support.sourceCache.get(cacheKey);
  if (!support.validateRelativePath(ref).ok) fail('peer来源路径无效。');
  const proposed = support.proposal?.readSource(ref);
  if (proposed) {
    consumeSourceBytes(support, proposed.bytes.length);
    support.sourceCache.set(cacheKey, proposed);
    return proposed;
  }
  const root = fs.realpathSync(repo);
  const absolute = path.join(root, ...ref.split('/'));
  const relative = path.relative(root, fs.realpathSync(absolute));
  const stat = fs.lstatSync(absolute, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || (!headerOnly && stat.size > BigInt(MAX_SOURCE_BYTES))
    || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) fail('peer来源越界、链接或超限。');
  const size = headerOnly ? Number(stat.size < 8192n ? stat.size : 8192n) : Number(stat.size);
  consumeSourceBytes(support, size);
  const bytes = Buffer.alloc(size);
  const fd = fs.openSync(absolute, 'r');
  try {
    let offset = 0;
    while (offset < size) {
      const count = fs.readSync(fd, bytes, offset, size - offset, offset);
      if (!count) fail('peer来源读取不完整。');
      offset += count;
    }
  } finally { fs.closeSync(fd); }
  const after = fs.lstatSync(absolute, { bigint: true });
  if (stat.ino !== after.ino || stat.size !== after.size || stat.mtimeNs !== after.mtimeNs || stat.ctimeNs !== after.ctimeNs) fail('peer来源在读取期间变化。');
  const source = { ref, rawHash: rawHash(bytes), bytes, mode: Number(stat.mode).toString(8) };
  support.sourceCache.set(cacheKey, source);
  return source;
}

function readGitBlob(repo, oid, support) {
  const key = `blob:${oid}`;
  if (!support.sourceCache.has(key)) readGitBlobs(repo, [oid], support);
  return support.sourceCache.get(key);
}
function readGitBlobs(repo, oids, support) {
  const requested = [...new Set(oids)].filter((oid) => !support.sourceCache.has(`blob:${oid}`));
  const pending = new Map();
  for (let offset = 0; offset < requested.length; offset += MAX_BLOBS_PER_BATCH) {
    const batch = requested.slice(offset, offset + MAX_BLOBS_PER_BATCH);
    const result = support.runGit(repo, ['cat-file', '--batch'], {
      input: Buffer.from(`${batch.join('\n')}\n`, 'utf8'),
      maxOutputBytes: batch.length * (MAX_SOURCE_BYTES + 128),
    });
    if (!result.ok) throw Object.assign(new Error('git-blob'), {
      status: result.status, code: result.code, projectionMessage: result.message,
    });
    const output = result.stdout;
    if (!Buffer.isBuffer(output)) fail('无法核对官方blob原始字节。');
    let cursor = 0;
    for (const oid of batch) {
      const headerEnd = output.indexOf(10, cursor);
      if (headerEnd < cursor || headerEnd - cursor > 96) fail('无法核对官方blob原始字节。');
      const header = /^([a-f0-9]{40}|[a-f0-9]{64}) blob (0|[1-9][0-9]*)$/.exec(output.subarray(cursor, headerEnd).toString('utf8'));
      if (!header || header[1] !== oid) fail('无法核对官方blob原始字节。');
      const size = Number(header[2]);
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_SOURCE_BYTES) fail('官方Plan或doc-op blob超限。');
      const bodyStart = headerEnd + 1;
      const bodyEnd = bodyStart + size;
      if (bodyEnd >= output.length || output[bodyEnd] !== 10) fail('无法核对官方blob原始字节。');
      // 逐帧扣除预算，避免越界后继续读取批次并积累尚未入缓存的正文。
      consumeSourceBytes(support, size);
      pending.set(`blob:${oid}`, output.subarray(bodyStart, bodyEnd));
      cursor = bodyEnd + 1;
    }
    if (cursor !== output.length) fail('无法核对官方blob原始字节。');
  }
  for (const [key, bytes] of pending) support.sourceCache.set(key, bytes);
}
function consumeSourceBytes(support, bytes) {
  support.sourceBytes += bytes;
  if (support.sourceBytes > 64 * 1024 * 1024) fail('closeout来源超过既有64MiB总预算。', 'E_ACCEPTANCE_HASH_BUDGET');
}

function sameRaw(left, right) {
  return Boolean(left && right && left.exists === right.exists && left.sha256 === right.sha256
    && left.bytes === right.bytes && left.mode === right.mode);
}
function sameGitBlob(left, right) { return (!left && !right) || Boolean(left && right && left.oid === right.oid && left.mode === right.mode); }
function byRef(left, right) { return left.ref < right.ref ? -1 : left.ref > right.ref ? 1 : 0; }
function rawHash(bytes) { return `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`; }
function isHash(value) { return /^sha256:[a-f0-9]{64}$/.test(String(value || '')); }
function fail(message, code = 'E_ACCEPTANCE_CHANGED_SET_STALE') { throw Object.assign(new Error(message), { code, projectionMessage: message }); }

module.exports = { captureCloseoutProjection };
