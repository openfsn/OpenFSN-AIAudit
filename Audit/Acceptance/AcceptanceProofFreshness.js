// @aiep verifiable-completion-and-test-effectiveness-plan#feature/proof-freshness-gate
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { buildEngineSnapshot } = require('../EngineSnapshot.js');
const { normalizePath } = require('../FileUtils.js');
const { isDocOpProofReference } = require('../DocEvidence.js');
const { assertGitPathsRepresentable, splitNul } = require('../GitUtils.js');
const { captureAcceptanceBatch } = require('./AcceptanceCaptureBatch.js');

const FRESHNESS_SCHEMA_VERSION = 1;
const MAX_HASH_FILE_BYTES = 512 * 1024 * 1024;
const MAX_TOTAL_HASH_BYTES = 64 * 1024 * 1024;
const MAX_FRESHNESS_ENTRIES = 4096;
const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_GIT_TIMEOUT_MS = 30 * 1000;
const PROOF_HASH_DOMAIN = 'openfsn:AcceptanceProofV1:proof-hash:v1\0';

function normalizeAcceptancePathLists({ repoRoot, scope, scopeFiles, artifacts }) {
  try {
    const root = realDirectory(repoRoot);
    if (!root.ok) return invalidPathResult('repoRoot 不可用于路径校验。');
    const scopeResult = normalizePathList(scopeFiles, 'scopeFiles', root.real, { allowMissing: true, rootContext: root });
    if (!scopeResult.ok) return scopeResult;
    const artifactResult = normalizePathList(artifacts, 'artifacts', root.real, { allowMissing: true, rootContext: root });
    if (!artifactResult.ok) return artifactResult;
    if (scopeResult.paths.length + artifactResult.paths.length > MAX_FRESHNESS_ENTRIES) {
      return freshnessFailure('failed', 'E_ACCEPTANCE_ENTRY_LIMIT', 'scopeFiles 与 artifacts 超过条目上限。');
    }
    const overlap = new Set(scopeResult.identities || []);
    if ((artifactResult.identities || []).some((item) => overlap.has(item))) {
      return invalidPathResult('scopeFiles 与 artifacts 不得重叠。');
    }
    if (!isRootUnchanged(root)) return invalidPathResult('repoRoot 在路径校验期间发生变化。');
    return {
      ok: true,
      scopeFiles: scopeFiles === undefined ? null : scopeResult.paths,
      artifacts: artifactResult.paths,
    };
  } catch {
    return invalidPathResult('freshness 路径配置校验失败。');
  }
}

function beginAcceptanceProofFreshness(options) {
  if (options.command?.scope !== 'changed-set' && options.command?.scopeFiles === null) {
    return invalidPathResult('非 changed-set scope 必须显式声明 scopeFiles。');
  }
  const stable = captureStableSnapshot(options);
  if (!stable.ok) return stable;
  return { ok: true, preSnapshot: stable.snapshot };
}

function completeAcceptanceProofFreshness(options) {
  const stable = captureStableSnapshot(options);
  if (!stable.ok) return stable;
  const pre = options.preSnapshot;
  const post = stable.snapshot;
  if (
    pre.engineBuildId !== post.engineBuildId ||
    pre.git.treeHash !== post.git.treeHash ||
    pre.git.changedSetHash !== post.git.changedSetHash ||
    pre.git.artifactExclusionsHash !== post.git.artifactExclusionsHash ||
    pre.scopeFiles.hash !== post.scopeFiles.hash
  ) {
    return {
      ...freshnessFailure('failed', 'E_ACCEPTANCE_STATE_CHANGED', '命令执行期间非 artifact 状态发生变化。'),
      postSnapshot: post,
    };
  }
  if (post.artifacts.entries.some((item) => item.exists !== true)) {
    return {
      ...freshnessFailure('failed', 'E_ACCEPTANCE_ARTIFACT_MISSING', '声明的 artifact 在执行后不存在。'),
      postSnapshot: post,
    };
  }
  if (post.artifacts.entries.some((item, index) => stableStringify(item) === stableStringify(pre.artifacts.entries[index]))) {
    return {
      ...freshnessFailure('failed', 'E_ACCEPTANCE_ARTIFACT_UNCHANGED', '声明的 artifact 未由本次执行生成或改变。'),
      postSnapshot: post,
    };
  }
  const proof = {
    ...options.proof,
    finishedAt: new Date().toISOString(),
    freshness: buildFreshnessRecord(post, pre),
  };
  proof.durationMs = Math.max(0, Date.parse(proof.finishedAt) - Date.parse(proof.startedAt));
  proof.proofHash = computeAcceptanceProofHash(proof);
  return { ok: true, proof, postSnapshot: post };
}

function finalizeAcceptanceProofFreshness(proof, preSnapshot = null, postResult = null) {
  const finalized = {
    ...proof,
    freshness: preSnapshot
      ? postResult?.postSnapshot
        ? buildFreshnessRecord(postResult.postSnapshot, preSnapshot)
        : buildPostSnapshotFailureRecord(preSnapshot, postResult)
      : { schemaVersion: FRESHNESS_SCHEMA_VERSION },
  };
  finalized.proofHash = computeAcceptanceProofHash(finalized);
  return finalized;
}

function buildFreshnessRecord(snapshot, preSnapshot) {
  return {
    schemaVersion: FRESHNESS_SCHEMA_VERSION,
    preStateHash: preSnapshot.invariantHash,
    postStateHash: snapshot.invariantHash,
    git: snapshot.git,
    scopeFiles: snapshot.scopeFiles,
    artifacts: snapshot.artifacts,
    engineBuildId: snapshot.engineBuildId,
  };
}

function buildPostSnapshotFailureRecord(preSnapshot, result) {
  return {
    schemaVersion: FRESHNESS_SCHEMA_VERSION,
    preStateHash: preSnapshot.invariantHash,
    postSnapshotError: {
      status: result?.status || 'failed',
      code: result?.code || 'E_ACCEPTANCE_POST_SNAPSHOT_UNAVAILABLE',
      message: result?.message || 'post snapshot 未采集。',
    },
  };
}

function verifyAcceptanceProofFreshness(options = {}) {
  const proof = options.proof;
  if (!proof) return freshnessFailure('unverified', 'E_ACCEPTANCE_PROOF_MISSING', '缺少 acceptance proof。');
  if (proof.proofVersion !== 'AcceptanceProofV1' || proof.freshness?.schemaVersion !== FRESHNESS_SCHEMA_VERSION) {
    return freshnessFailure('unverified', 'E_ACCEPTANCE_PROOF_LEGACY', 'proof 不含可验证 freshness 契约。');
  }
  if (!isHash(proof.proofHash) || computeAcceptanceProofHash(proof) !== proof.proofHash) {
    return freshnessFailure('failed', 'E_ACCEPTANCE_PROOF_TAMPERED', 'proofHash 不匹配。');
  }
  if (proof.ok !== true || proof.status !== 'passed' || proof.exitCode !== 0) {
    return freshnessFailure(
      proof.status === 'blocked' ? 'blocked' : 'failed',
      proof.error?.code || 'E_ACCEPTANCE_RESULT_NOT_PASS',
      proof.error?.message || 'proof 结果不是成功执行。',
    );
  }
  const command = options.resolvedCommand;
  if (!command || command.commandSpecHash !== proof.commandSpecHash) {
    return freshnessFailure('failed', 'E_ACCEPTANCE_COMMAND_STALE', 'commandSpecHash 与当前命令规格不一致。');
  }

  const currentResult = captureStableSnapshot({
    repoRoot: options.repoRoot,
    engineRoot: options.engineRoot,
    entryFile: options.entryFile,
    command,
  });
  if (!currentResult.ok) return currentResult;
  const current = currentResult.snapshot;
  const expected = proof.freshness;
  if (current.engineBuildId !== expected.engineBuildId) {
    return freshnessFailure('failed', 'E_ACCEPTANCE_ENGINE_STALE', 'engineBuildId 已变化。');
  }
  if (command.metadataIndependent && current.invariantHash !== expected.postStateHash) {
    const metadata = captureAcceptanceDeltaSnapshot({ ...options, command, metadataOnly: true,
      metadataObservedHash: current.snapshotHash, deltaSchemaVersion: 3 });
    if (metadata.ok && metadata.snapshot.metadataCompatibility) return { ok: true, status: 'verified', code: '',
      message: 'acceptance proof通过已审核metadata兼容校验，未重新执行命令。', currentStateHash: current.invariantHash,
      metadataCompatibility: metadata.snapshot.metadataCompatibility };
  }
  if (
    current.git.treeHash !== expected.git?.treeHash ||
    current.git.changedSetHash !== expected.git?.changedSetHash ||
    current.git.artifactExclusionsHash !== expected.git?.artifactExclusionsHash
  ) {
    return freshnessFailure('failed', 'E_ACCEPTANCE_CHANGED_SET_STALE', '内容状态或 changed-set 已变化。');
  }
  if (current.scopeFiles.hash !== expected.scopeFiles?.hash) {
    return freshnessFailure('failed', 'E_ACCEPTANCE_SCOPE_STALE', 'scope 文件已变化。');
  }
  if (current.artifacts.entries.some((item) => item.exists !== true)) {
    return freshnessFailure('failed', 'E_ACCEPTANCE_ARTIFACT_STALE', 'artifact 已缺失。');
  }
  if (current.artifacts.hash !== expected.artifacts?.hash) {
    return freshnessFailure('failed', 'E_ACCEPTANCE_ARTIFACT_STALE', 'artifact 已变化。');
  }
  if (current.invariantHash !== expected.postStateHash) {
    return freshnessFailure('failed', 'E_ACCEPTANCE_STATE_HASH_STALE', 'proof postStateHash 与当前状态不一致。');
  }
  return {
    ok: true,
    status: 'verified',
    code: '',
    message: 'acceptance proof freshness 验证通过。',
    currentStateHash: current.invariantHash,
  };
}

function verifyAcceptanceProofAndCaptureDelta(options = {}) {
  const bridgeOptions = { ...options, verifyAllowedPlanBaseline: true };
  const deltaPre = captureAcceptanceDeltaSnapshot(bridgeOptions);
  if (!deltaPre.ok) return deltaPre;
  const verified = verifyAcceptanceProofFreshness({
    proof: options.proof,
    repoRoot: options.repoRoot,
    engineRoot: options.engineRoot,
    entryFile: options.entryFile,
    resolvedCommand: options.command,
  });
  const projected = deltaPre.snapshot.schemaVersion === 3 && !verified.ok
    && ['E_ACCEPTANCE_CHANGED_SET_STALE', 'E_ACCEPTANCE_SCOPE_STALE', 'E_ACCEPTANCE_STATE_HASH_STALE'].includes(verified.code);
  if (!verified.ok && !projected) return verified;
  const deltaPost = captureAcceptanceDeltaSnapshot(bridgeOptions);
  if (!deltaPost.ok) return deltaPost;
  if (deltaPre.snapshot.snapshotHash !== deltaPost.snapshot.snapshotHash
    || deltaPre.observationHash !== deltaPost.observationHash) {
    return freshnessFailure('failed', 'E_ACCEPTANCE_CLOSEOUT_BRIDGE_CHANGED', 'proof freshness 验证前后的 closeout delta 环境不一致。');
  }
  if (!projected && !verified.metadataCompatibility && verified.currentStateHash !== options.proof?.freshness?.postStateHash) {
    return freshnessFailure('failed', 'E_ACCEPTANCE_CLOSEOUT_BRIDGE_UNBOUND', 'closeout delta 未绑定 proof 的已验证当前状态。');
  }
  return {
    ok: true,
    status: 'verified',
    snapshot: deltaPost.snapshot,
    proofPostStateHash: options.proof.freshness.postStateHash,
  };
}

function captureStableSnapshot(options) {
  const first = captureSnapshot(options);
  if (!first.ok) return first;
  const second = captureSnapshot(options);
  if (!second.ok) return second;
  if (first.snapshot.snapshotHash !== second.snapshot.snapshotHash) {
    return freshnessFailure('failed', 'E_ACCEPTANCE_SNAPSHOT_UNSTABLE', '连续 freshness 快照不一致。');
  }
  return { ok: true, snapshot: second.snapshot };
}

function captureAcceptanceDeltaSnapshot(options = {}) {
  return captureAcceptanceDeltaSnapshots([options])[0];
}

function captureAcceptanceDeltaSnapshots(optionsList = []) {
  return captureAcceptanceBatch(optionsList, captureDeltaSnapshot, () =>
    freshnessFailure('failed', 'E_ACCEPTANCE_SNAPSHOT_UNSTABLE', '连续 closeout delta 快照不一致。'));
}

function captureDeltaSnapshot(options, inputs) {
  if (options.deltaSchemaVersion === 3
    || (options.deltaSchemaVersion === undefined && options.proof?.freshness?.git?.entriesVersion === 1)) {
    return require('./AcceptanceCloseoutProjection.js').captureCloseoutProjection(options, {
      captureSnapshot, captureFileEntry, resolveAllowedPaths, normalizePeerTargetPlans, validateRelativePath, runGit, sha256Stable, computeContentSnapshotHash,
    });
  }
  try {
    const root = realDirectory(options.repoRoot);
    if (!root.ok) return freshnessFailure('blocked', 'E_ACCEPTANCE_REPO_UNAVAILABLE', 'repoRoot 不可访问。');
    const command = options.command;
    if (!command || !Array.isArray(command.artifacts)) {
      return freshnessFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'resolved command 缺少 freshness 路径合同。');
    }
    const allowed = resolveAllowedPaths(options);
    if (!allowed.ok) return allowed;
    const allowedSet = new Set(allowed.paths);
    const peerTargets = normalizePeerTargetPlans(options.peerTargetPlans, allowedSet);
    if (!peerTargets.ok) return peerTargets;
    const deltaSchemaVersion = options.deltaSchemaVersion === undefined ? 2 : options.deltaSchemaVersion;
    if (![1, 2].includes(deltaSchemaVersion)) return invalidPathResult('closeout delta schemaVersion 不受支持。');
    const shared = deltaSchemaVersion === 2 ? inputs : undefined;
    const hashBudget = { remaining: MAX_TOTAL_HASH_BYTES };
    const gitResult = captureGitState(root.real, command.artifacts, hashBudget, root, shared?.git);
    if (!gitResult.ok) return gitResult;
    const scopePaths = command.scopeFiles === null
      ? changedScopePaths(gitResult.entries)
      : command.scopeFiles;
    const explicitScopeSet = command.scopeFiles === null ? null : new Set(scopePaths);
    const headContent = captureHeadContentHash(root.real, allowedSet, explicitScopeSet, root, shared?.head);
    if (!headContent.ok) return headContent;
    const scopeResult = captureEntries(root.real, scopePaths, gitResult.entries, { allowMissing: true, hashBudget, rootContext: root });
    if (!scopeResult.ok) return scopeResult;
    const artifactResult = captureEntries(root.real, command.artifacts, [], { allowMissing: true, hashBudget, rootContext: root });
    if (!artifactResult.ok) return artifactResult;
    const crossesAllowedBoundary = gitResult.entries.some((item) =>
      Boolean(item.oldPath) &&
      (allowedSet.has(item.path) !== allowedSet.has(item.oldPath)));
    if (crossesAllowedBoundary) {
      return freshnessFailure('failed', 'E_ACCEPTANCE_ALLOWED_DELTA_BOUNDARY', '目标 Plan 不得在 closeout delta 中跨路径 rename。');
    }
    const nonAllowedEntries = gitResult.entries.filter((item) =>
      !allowedSet.has(item.path)
      && !allowedSet.has(item.oldPath)
      && !isPeerCloseoutDeltaEntry(root.real, item, peerTargets.paths));
    const nonAllowedScopeEntries = scopeResult.collection.entries.filter((item) => !allowedSet.has(item.path));
    const engineSnapshot = captureDeltaEngineSnapshot(options, shared?.engine);
    if (!engineSnapshot?.ok || !isHash(engineSnapshot.engineBuildId)) {
      return freshnessFailure('blocked', 'E_ACCEPTANCE_ENGINE_UNAVAILABLE', 'engine snapshot 不可用。');
    }
    const snapshot = {
      schemaVersion: deltaSchemaVersion,
      allowedPath: allowed.paths[0],
      ...(allowed.paths.length > 1 ? { allowedPaths: allowed.paths } : {}),
      git: {
        head: gitResult.git.head,
        treeHash: headContent.hash,
        treeFileCount: headContent.count,
        changedSetHash: sha256Stable(nonAllowedEntries),
        changedFileCount: nonAllowedEntries.length,
        artifactExclusionsHash: gitResult.git.artifactExclusionsHash,
      },
      scopeFiles: {
        hash: sha256Stable(nonAllowedScopeEntries),
        count: nonAllowedScopeEntries.length,
      },
      artifacts: {
        hash: artifactResult.collection.hash,
        count: artifactResult.collection.count,
      },
      peerTargetPlans: deltaSchemaVersion === 1 ? peerTargets.paths
        : { hash: sha256Stable(peerTargets.paths), count: peerTargets.paths.length },
      engineBuildId: engineSnapshot.engineBuildId,
    };
    snapshot.snapshotHash = computeContentSnapshotHash(snapshot);
    if (!isRootUnchanged(root)) return freshnessFailure('failed', 'E_ACCEPTANCE_SNAPSHOT_UNSTABLE', 'repoRoot 在快照期间发生变化。');
    return { ok: true, snapshot };
  } catch {
    return freshnessFailure('blocked', 'E_ACCEPTANCE_FRESHNESS_ENVIRONMENT', 'closeout delta 快照环境不可用。');
  }
}

function resolveAllowedPaths(options = {}) {
  const raw = Array.isArray(options.allowedPaths) && options.allowedPaths.length > 0
    ? options.allowedPaths
    : [options.allowedPath];
  const paths = [];
  const seen = new Set();
  for (const item of raw) {
    const normalized = validateRelativePath(item);
    if (!normalized.ok) return normalized;
    if (seen.has(normalized.path)) continue;
    seen.add(normalized.path);
    paths.push(normalized.path);
  }
  if (paths.length === 0) return invalidPathResult('closeout delta 必须声明允许变更路径。');
  return { ok: true, paths };
}

function normalizePeerTargetPlans(values, allowedSet) {
  if (values === undefined || values === null) return { ok: true, paths: [] };
  if (!Array.isArray(values)) return invalidPathResult('peerTargetPlans 必须是路径数组。');
  const paths = [];
  const seen = new Set();
  for (const item of values) {
    const normalized = validateRelativePath(item);
    if (!normalized.ok) return normalized;
    if (allowedSet.has(normalized.path) || seen.has(normalized.path)) continue;
    seen.add(normalized.path);
    paths.push(normalized.path);
  }
  paths.sort();
  return { ok: true, paths };
}

function isPeerCloseoutDeltaEntry(repoRoot, item, peerTargets) {
  const peers = new Set(peerTargets);
  if (peers.has(item.path) || (item.oldPath && peers.has(item.oldPath))) return true;
  if (!isDocOpProofReference(item.path)) {
    return false;
  }
  try {
    const absolute = path.join(repoRoot, ...String(item.path).split('/'));
    const stat = fs.statSync(absolute);
    if (!stat.isFile() || stat.size > 256 * 1024) return false;
    const proof = JSON.parse(fs.readFileSync(absolute, 'utf8'));
    return proof?.operation === 'doc.closeout.apply' && peers.has(String(proof.file || ''));
  } catch {
    return false;
  }
}

function captureSnapshot(options) {
  try {
    const root = realDirectory(options.repoRoot);
    if (!root.ok) return freshnessFailure('blocked', 'E_ACCEPTANCE_REPO_UNAVAILABLE', 'repoRoot 不可访问。');
    const command = options.command;
    if (!command || !Array.isArray(command.artifacts)) {
      return freshnessFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'resolved command 缺少 freshness 路径合同。');
    }
    const hashBudget = { remaining: MAX_TOTAL_HASH_BYTES };
    const gitResult = captureGitState(root.real, command.artifacts, hashBudget, root);
    if (!gitResult.ok) return gitResult;
    const scopePaths = command.scopeFiles === null
      ? changedScopePaths(gitResult.entries)
      : command.scopeFiles;
    const scopeResult = captureEntries(root.real, scopePaths, gitResult.entries, { allowMissing: true, hashBudget, rootContext: root });
    if (!scopeResult.ok) return scopeResult;
    const artifactResult = captureEntries(root.real, command.artifacts, [], { allowMissing: true, hashBudget, rootContext: root });
    if (!artifactResult.ok) return artifactResult;

    const engineSnapshot = buildEngineSnapshot(options.engineRoot, { entryFile: options.entryFile || '' });
    if (!engineSnapshot?.ok || !isHash(engineSnapshot.engineBuildId)) {
      return freshnessFailure('blocked', 'E_ACCEPTANCE_ENGINE_UNAVAILABLE', 'engine snapshot 不可用。');
    }
    const snapshot = {
      git: gitResult.git,
      scopeFiles: scopeResult.collection,
      artifacts: artifactResult.collection,
      engineBuildId: engineSnapshot.engineBuildId,
    };
    snapshot.invariantHash = sha256Stable({
      git: contentGitState(snapshot.git),
      scopeFiles: snapshot.scopeFiles,
      engineBuildId: snapshot.engineBuildId,
    });
    snapshot.snapshotHash = computeContentSnapshotHash(snapshot);
    if (!isRootUnchanged(root)) return freshnessFailure('failed', 'E_ACCEPTANCE_SNAPSHOT_UNSTABLE', 'repoRoot 在快照期间发生变化。');
    return { ok: true, snapshot };
  } catch {
    return freshnessFailure('blocked', 'E_ACCEPTANCE_FRESHNESS_ENVIRONMENT', 'freshness 快照环境不可用。');
  }
}

function captureGitState(repoRoot, artifactPaths, hashBudget, rootContext, gitMemo) {
  const key = gitMemo && JSON.stringify([
    rootContext.real, String(rootContext.dev), String(rootContext.ino), [...new Set(artifactPaths)].sort(),
  ]);
  const cached = gitMemo?.get(key);
  if (cached) {
    if (!isRootUnchanged(rootContext)) return freshnessFailure('failed', 'E_ACCEPTANCE_SNAPSHOT_UNSTABLE', 'repoRoot 在快照期间发生变化。');
    if (!consumeHashBudget(hashBudget, cached.chargedBytes)) {
      return freshnessFailure('failed', 'E_ACCEPTANCE_HASH_BUDGET', 'freshness 文件超过跨文件总哈希预算。');
    }
    return cached.result;
  }
  const initialBudget = hashBudget.remaining;
  const identity = runGit(repoRoot, ['rev-parse', '--show-toplevel', 'HEAD', 'HEAD^{tree}']);
  if (!identity.ok) return identity;
  const parsedIdentity = parseGitIdentity(identity.stdout.toString('utf8'));
  if (!parsedIdentity.ok) return parsedIdentity;
  try {
    const discoveredRoot = realpath(parsedIdentity.topLevel);
    if (discoveredRoot !== realpath(repoRoot)) {
      return freshnessFailure('blocked', 'E_ACCEPTANCE_GIT_UNAVAILABLE', 'repoRoot 不是当前 Git 工作树根目录。');
    }
  } catch {
    return freshnessFailure('blocked', 'E_ACCEPTANCE_GIT_UNAVAILABLE', 'Git 工作树根目录不可验证。');
  }
  const status = runGit(repoRoot, ['status', '--porcelain=v2', '-z', '--untracked-files=all']);
  if (!status.ok) return status;
  const parsed = parsePorcelainV2(status.stdout);
  if (!parsed.ok) return parsed;
  if (parsed.entries.length > MAX_FRESHNESS_ENTRIES) {
    return freshnessFailure('failed', 'E_ACCEPTANCE_ENTRY_LIMIT', 'Git changed-set 超过条目上限。');
  }
  const exclusions = new Set(artifactPaths);
  const entries = [];
  for (const item of parsed.entries) {
    const currentIsArtifact = exclusions.has(item.path);
    const previousIsArtifact = Boolean(item.oldPath && exclusions.has(item.oldPath));
    if (item.oldPath && currentIsArtifact !== previousIsArtifact) {
      return freshnessFailure('failed', 'E_ACCEPTANCE_ARTIFACT_BOUNDARY', 'rename 不得跨越 artifact 与非 artifact 边界。');
    }
    if (currentIsArtifact || previousIsArtifact) continue;
    const file = captureFileEntry(repoRoot, item.path, { allowMissing: true, hashBudget, rootContext });
    if (!file.ok) return file;
    const { path: itemPath, oldPath, ...gitMetadata } = item;
    entries.push({
      path: itemPath,
      ...(oldPath ? { oldPath } : {}),
      ...gitMetadata,
      ...file.entry,
    });
  }
  entries.sort(compareEntries);
  const artifactExclusionsHash = sha256Stable([...exclusions].sort());
  const result = {
    ok: true,
    entries,
    git: {
      head: parsedIdentity.head,
      treeHash: sha256Stable({ tree: parsedIdentity.tree }),
      dirty: entries.length > 0,
      changedSetHash: sha256Stable(entries),
      changedFileCount: entries.length,
      artifactExclusionsHash,
      entriesVersion: 1,
      entries,
    },
  };
  if (gitMemo && isRootUnchanged(rootContext)) {
    gitMemo.set(key, { result, chargedBytes: initialBudget - hashBudget.remaining });
  }
  return result;
}

function captureDeltaEngineSnapshot(options, engineMemo) {
  const root = engineMemo && realDirectory(path.resolve(options.engineRoot || ''));
  const key = root?.ok && JSON.stringify([root.absolute, root.real, String(root.dev), String(root.ino),
    options.entryFile ? path.resolve(options.entryFile) : '']);
  const cached = key && engineMemo.get(key);
  if (cached && isRootUnchanged(root)) return cached;
  const snapshot = buildEngineSnapshot(options.engineRoot, { entryFile: options.entryFile || '' });
  if (key && snapshot?.ok && isHash(snapshot.engineBuildId) && isRootUnchanged(root)) engineMemo.set(key, snapshot);
  return snapshot;
}

function captureHeadContentHash(repoRoot, excludedPaths, includedPaths = null, rootContext, headMemo) {
  const key = headMemo && JSON.stringify([rootContext.real, String(rootContext.dev), String(rootContext.ino)]);
  const cached = headMemo?.get(key);
  if (cached && !isRootUnchanged(rootContext)) {
    return freshnessFailure('failed', 'E_ACCEPTANCE_SNAPSHOT_UNSTABLE', 'repoRoot 在快照期间发生变化。');
  }
  const tree = cached || runGit(repoRoot, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD']);
  if (!tree.ok) return tree;
  try {
    const entries = [];
    for (const record of splitNul(tree.stdout)) {
      const tab = record.indexOf('\t');
      if (tab < 0) return freshnessFailure('failed', 'E_ACCEPTANCE_GIT_PARSE', '无法解析 Git tree 记录。');
      const filePath = normalizeGitPath(record.slice(tab + 1));
      if (excludedPaths.has(filePath)) continue;
      if (includedPaths && !includedPaths.has(filePath)) continue;
      entries.push({ path: filePath, metadata: record.slice(0, tab) });
    }
    const result = { ok: true, hash: sha256Stable(entries), count: entries.length };
    if (!cached && headMemo && isRootUnchanged(rootContext)) headMemo.set(key, tree);
    return result;
  } catch {
    return freshnessFailure('failed', 'E_ACCEPTANCE_GIT_PARSE', 'Git tree 解析失败。');
  }
}

function parseGitIdentity(text) {
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const objectIdPattern = /^[a-f0-9]{40,64}$/;
  if (
    lines.length < 3 ||
    !objectIdPattern.test(lines[lines.length - 2]) ||
    !objectIdPattern.test(lines[lines.length - 1])
  ) {
    return freshnessFailure('blocked', 'E_ACCEPTANCE_GIT_UNAVAILABLE', 'Git HEAD 不可用。');
  }
  return {
    ok: true,
    topLevel: lines.slice(0, -2).join('\n'),
    head: lines[lines.length - 2],
    tree: lines[lines.length - 1],
  };
}

function computeContentSnapshotHash(snapshot) {
  const material = {
    ...snapshot,
    git: contentGitState(snapshot.git),
  };
  delete material.snapshotHash;
  return sha256Stable(material);
}

function contentGitState(git = {}) {
  return {
    treeHash: git.treeHash || '',
    dirty: git.dirty === true,
    changedSetHash: git.changedSetHash || '',
    changedFileCount: git.changedFileCount || 0,
    artifactExclusionsHash: git.artifactExclusionsHash || '',
  };
}

function parsePorcelainV2(output) {
  try {
    const records = splitNul(output);
    const entries = [];
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      if (!record) continue;
      if (record.startsWith('? ')) {
        entries.push({
          xy: '??',
          submodule: '',
          modeHead: '',
          modeIndex: '',
          modeWorktree: '',
          headOid: '',
          indexOid: '',
          renameScore: '',
          path: normalizeGitPath(record.slice(2)),
        });
        continue;
      }
      if (record.startsWith('1 ')) {
        const match = /^1 ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) (.*)$/.exec(record);
        if (!match) return freshnessFailure('failed', 'E_ACCEPTANCE_GIT_PARSE', '无法解析 Git ordinary 记录。');
        entries.push({
          xy: match[1],
          submodule: match[2],
          modeHead: match[3],
          modeIndex: match[4],
          modeWorktree: match[5],
          headOid: match[6],
          indexOid: match[7],
          renameScore: '',
          path: normalizeGitPath(match[8]),
        });
        continue;
      }
      if (record.startsWith('2 ')) {
        const match = /^2 ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) (.*)$/.exec(record);
        const oldPath = records[index + 1];
        if (!match || oldPath === undefined) return freshnessFailure('failed', 'E_ACCEPTANCE_GIT_PARSE', '无法解析 Git rename 记录。');
        entries.push({
          xy: match[1],
          submodule: match[2],
          modeHead: match[3],
          modeIndex: match[4],
          modeWorktree: match[5],
          headOid: match[6],
          indexOid: match[7],
          renameScore: match[8],
          path: normalizeGitPath(match[9]),
          oldPath: normalizeGitPath(oldPath),
        });
        index += 1;
        continue;
      }
      if (record.startsWith('u ')) {
        return freshnessFailure('failed', 'E_ACCEPTANCE_GIT_UNMERGED', 'changed-set 含未合并文件。');
      }
      if (!record.startsWith('! ')) {
        return freshnessFailure('failed', 'E_ACCEPTANCE_GIT_PARSE', '出现未知 Git porcelain v2 记录。');
      }
    }
    return { ok: true, entries };
  } catch {
    return freshnessFailure('failed', 'E_ACCEPTANCE_GIT_PARSE', 'Git porcelain v2 解析失败。');
  }
}

function captureEntries(repoRoot, paths, gitEntries, options) {
  const statusByPath = new Map(gitEntries.map((item) => [item.path, item]));
  const entries = [];
  for (const relativePath of paths || []) {
    const file = captureFileEntry(repoRoot, relativePath, options);
    if (!file.ok) return file;
    const gitItem = statusByPath.get(relativePath);
    const { path: ignoredPath, ...gitMetadata } = gitItem || {};
    entries.push({
      path: relativePath,
      ...gitMetadata,
      ...file.entry,
    });
  }
  entries.sort(compareEntries);
  return {
    ok: true,
    collection: {
      hash: sha256Stable(entries),
      count: entries.length,
      entries,
    },
  };
}

function captureFileEntry(repoRoot, relativePath, options) {
  const resolved = resolveSafePath(repoRoot, relativePath, options);
  if (!resolved.ok) return resolved;
  if (!resolved.exists) {
    return { ok: true, entry: { exists: false, sha256: sha256Buffer(Buffer.alloc(0)), bytes: 0 } };
  }
  try {
    const before = fs.statSync(resolved.absolute, { bigint: true });
    if (!before.isFile()) return invalidPathResult('freshness 路径必须是文件。');
    if (before.size > BigInt(MAX_HASH_FILE_BYTES)) {
      return freshnessFailure('failed', 'E_ACCEPTANCE_FILE_TOO_LARGE', 'freshness 文件超过流式哈希大小上限。');
    }
    if (!consumeHashBudget(options.hashBudget, Number(before.size))) {
      return freshnessFailure('failed', 'E_ACCEPTANCE_HASH_BUDGET', 'freshness 文件超过跨文件总哈希预算。');
    }
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const fd = fs.openSync(resolved.absolute, 'r');
    let bytes = 0;
    try {
      while (true) {
        const read = fs.readSync(fd, buffer, 0, buffer.length, null);
        if (read === 0) break;
        bytes += read;
        if (bytes > MAX_HASH_FILE_BYTES) {
          return freshnessFailure('failed', 'E_ACCEPTANCE_FILE_TOO_LARGE', 'freshness 文件超过流式哈希大小上限。');
        }
        hash.update(buffer.subarray(0, read));
      }
    } finally {
      fs.closeSync(fd);
    }
    const after = fs.statSync(resolved.absolute, { bigint: true });
    if (
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      before.ino !== after.ino
    ) {
      return freshnessFailure('failed', 'E_ACCEPTANCE_SNAPSHOT_UNSTABLE', '文件在哈希期间发生变化。');
    }
    return {
      ok: true,
      entry: {
        exists: true,
        sha256: `sha256:${hash.digest('hex')}`,
        bytes,
        mode: Number(before.mode).toString(8),
        mtimeNs: String(before.mtimeNs),
      },
    };
  } catch {
    return freshnessFailure('blocked', 'E_ACCEPTANCE_FILE_UNAVAILABLE', 'freshness 文件不可访问。');
  }
}

function normalizePathList(value, field, repoRoot, options) {
  if (value === undefined) return { ok: true, paths: [], identities: [] };
  if (!Array.isArray(value)) return invalidPathResult(`${field} 必须是字符串数组。`);
  if (value.length > MAX_FRESHNESS_ENTRIES) {
    return freshnessFailure('failed', 'E_ACCEPTANCE_ENTRY_LIMIT', `${field} 超过条目上限。`);
  }
  const paths = [];
  const identities = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') return invalidPathResult(`${field} 必须是字符串数组。`);
    const normalized = validateRelativePath(item);
    if (!normalized.ok) return normalized;
    if (seen.has(normalized.path)) return invalidPathResult(`${field} 不得包含重复路径。`);
    seen.add(normalized.path);
    const safe = resolveSafePath(repoRoot, normalized.path, options);
    if (!safe.ok) return safe;
    paths.push(normalized.path);
    identities.push(safe.identity);
  }
  const ordered = paths.map((item, index) => ({ path: item, identity: identities[index] }))
    .sort((left, right) => left.path.localeCompare(right.path));
  return {
    ok: true,
    paths: ordered.map((item) => item.path),
    identities: ordered.map((item) => item.identity),
  };
}

function resolveSafePath(repoRoot, relativePath, options = {}) {
  const normalized = validateRelativePath(relativePath);
  if (!normalized.ok) return normalized;
  const root = options.rootContext || realDirectory(repoRoot);
  if (!root.ok) return invalidPathResult('repoRoot 不可用于路径校验。');
  const absolute = path.resolve(root.real, ...normalized.path.split('/'));
  if (!isInside(root.real, absolute)) return invalidPathResult('freshness 路径超出 repoRoot。');
  try {
    const stat = fs.statSync(absolute, { bigint: true });
    if (stat.isDirectory()) return invalidPathResult('freshness 路径不得是目录。');
    const actual = realpath(absolute);
    if (!isInside(root.real, actual)) return invalidPathResult('freshness 路径 realpath 超出 repoRoot。');
    return {
      ok: true,
      exists: true,
      absolute: actual,
      identity: `file:${String(stat.dev)}:${String(stat.ino)}`,
      path: normalized.path,
    };
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      return freshnessFailure('blocked', 'E_ACCEPTANCE_FILE_UNAVAILABLE', 'freshness 路径不可访问。');
    }
    if (!options.allowMissing) return invalidPathResult('freshness 路径不存在。');
    const ancestor = nearestExistingAncestor(path.dirname(absolute));
    if (!ancestor.ok || !isInside(root.real, ancestor.real)) {
      return invalidPathResult('缺失路径的父目录 realpath 超出 repoRoot。');
    }
    const suffix = path.relative(ancestor.absolute, absolute);
    const identity = pathIdentity(path.resolve(ancestor.real, suffix));
    return { ok: true, exists: false, absolute, identity, path: normalized.path };
  }
}

function validateRelativePath(value) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.includes('\0') ||
    path.isAbsolute(value) ||
    path.win32.isAbsolute(value)
  ) {
    return invalidPathResult('freshness 路径必须是非空仓库相对路径。');
  }
  const normalized = value.replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    return invalidPathResult('freshness 路径不得包含空段、. 或 ..。');
  }
  return { ok: true, path: parts.join('/') };
}

function changedScopePaths(entries) {
  return [...new Set(entries.map((item) => item.path))].sort();
}

function runGit(repoRoot, args, options = {}) {
  if ((options.input !== undefined && (!Buffer.isBuffer(options.input) || options.input.length > MAX_GIT_OUTPUT_BYTES))
    || (options.maxOutputBytes !== undefined && (!Number.isSafeInteger(options.maxOutputBytes)
      || options.maxOutputBytes < 1 || options.maxOutputBytes > MAX_GIT_OUTPUT_BYTES))) {
    return freshnessFailure('failed', 'E_ACCEPTANCE_GIT_RESOURCE_LIMIT', 'Git 输入或输出上限不符合资源预算。');
  }
  const result = spawnSync('git', args, {
    cwd: repoRoot,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    encoding: null,
    shell: false,
    maxBuffer: options.maxOutputBytes ?? MAX_GIT_OUTPUT_BYTES,
    ...(options.input === undefined ? {} : { input: options.input }),
    timeout: MAX_GIT_TIMEOUT_MS,
    windowsHide: true,
  });
  const classified = classifyGitSpawnFailure(result);
  if (classified) return classified;
  if (result.status !== 0) {
    return freshnessFailure('blocked', 'E_ACCEPTANCE_GIT_UNAVAILABLE', 'Git 状态不可用。');
  }
  return { ok: true, stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout || '') };
}

function classifyGitSpawnFailure(result = {}) {
  const code = String(result.error?.code || '');
  if (code === 'ETIMEDOUT') {
    return freshnessFailure('blocked', 'E_ACCEPTANCE_GIT_TIMEOUT', 'Git 状态读取超时。');
  }
  if (code === 'ENOBUFS' || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return freshnessFailure('failed', 'E_ACCEPTANCE_GIT_RESOURCE_LIMIT', 'Git 输出超过资源上限。');
  }
  return result.error
    ? freshnessFailure('blocked', 'E_ACCEPTANCE_GIT_UNAVAILABLE', 'Git 状态不可用。')
    : null;
}

function computeAcceptanceProofHash(proof) {
  const material = { ...proof };
  delete material.proofHash;
  delete material.proofRef;
  delete material.persistStatus;
  delete material.directorySync;
  return sha256Buffer(Buffer.from(`${PROOF_HASH_DOMAIN}${stableStringify(material)}`, 'utf8'));
}

function invalidPathResult(message) {
  return freshnessFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', message);
}

function freshnessFailure(status, code, message) {
  return { ok: false, status, code, message };
}

function realDirectory(value) {
  try {
    if (typeof value !== 'string' || !value || value.includes('\0')) return { ok: false };
    const absolute = path.resolve(value);
    const stat = fs.statSync(absolute, { bigint: true });
    if (!stat.isDirectory()) return { ok: false };
    return { ok: true, absolute, real: realpath(absolute), dev: stat.dev, ino: stat.ino };
  } catch {
    return { ok: false };
  }
}

function isRootUnchanged(root) {
  const current = realDirectory(root.absolute);
  return current.ok && current.real === root.real && current.dev === root.dev && current.ino === root.ino;
}

function nearestExistingAncestor(start) {
  let current = start;
  while (true) {
    try {
      return { ok: true, absolute: current, real: realpath(current) };
    } catch (error) {
      if (error?.code !== 'ENOENT') return { ok: false };
      const parent = path.dirname(current);
      if (parent === current) return { ok: false };
      current = parent;
    }
  }
}

function realpath(value) {
  return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function pathIdentity(value) {
  const normalized = path.normalize(value);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function consumeHashBudget(budget, bytes) {
  if (!budget || !Number.isSafeInteger(bytes) || bytes < 0 || budget.remaining < bytes) return false;
  budget.remaining -= bytes;
  return true;
}

function normalizeGitPath(value) {
  const raw = String(value || '');
  assertGitPathsRepresentable([{ path: raw }], 'AcceptanceProof Git path');
  return normalizePath(raw);
}

function compareEntries(left, right) {
  return `${left.path}\0${left.oldPath || ''}`.localeCompare(`${right.path}\0${right.oldPath || ''}`);
}

function isHash(value) {
  return /^sha256:[a-f0-9]{64}$/.test(String(value || ''));
}

function sha256Buffer(value) {
  return `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;
}

function sha256Stable(value) {
  return sha256Buffer(Buffer.from(stableStringify(value), 'utf8'));
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

module.exports = {
  FRESHNESS_SCHEMA_VERSION,
  beginAcceptanceProofFreshness,
  classifyGitSpawnFailure,
  completeAcceptanceProofFreshness,
  captureAcceptanceDeltaSnapshot,
  captureAcceptanceDeltaSnapshots,
  computeContentSnapshotHash,
  computeAcceptanceProofHash,
  finalizeAcceptanceProofFreshness,
  normalizeAcceptancePathLists,
  parsePorcelainV2,
  verifyAcceptanceProofAndCaptureDelta,
  verifyAcceptanceProofFreshness,
};
