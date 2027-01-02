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
    const scope = normalizePathList(scopeFiles, 'scopeFiles', root.real, { allowMissing: true, rootContext: root });
    if (!scope.ok) return scope;
    const art = normalizePathList(artifacts, 'artifacts', root.real, { allowMissing: true, rootContext: root });
    if (!art.ok) return art;
    if (scope.paths.length + art.paths.length > MAX_FRESHNESS_ENTRIES) return fail('E_ACCEPTANCE_ENTRY_LIMIT', 'scopeFiles 与 artifacts 超过条目上限。');
    const overlap = new Set(scope.identities || []);
    if ((art.identities || []).some((item) => overlap.has(item))) return invalidPathResult('scopeFiles 与 artifacts 不得重叠。');
    if (!isRootUnchanged(root)) return invalidPathResult('repoRoot 在路径校验期间发生变化。');
    return { ok: true, scopeFiles: scopeFiles === undefined ? null : scope.paths, artifacts: art.paths };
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

function sameGitSnapshot(left, right) {
  return left.treeHash === right?.treeHash && left.changedSetHash === right?.changedSetHash
    && left.artifactExclusionsHash === right?.artifactExclusionsHash;
}

function completeAcceptanceProofFreshness(options) {
  const stable = captureStableSnapshot(options);
  if (!stable.ok) return stable;
  const pre = options.preSnapshot;
  const post = stable.snapshot;
  if (pre.engineBuildId !== post.engineBuildId || !sameGitSnapshot(pre.git, post.git) || pre.scopeFiles.hash !== post.scopeFiles.hash) {
    return { ...fail('E_ACCEPTANCE_STATE_CHANGED', '命令执行期间非 artifact 状态发生变化。'), postSnapshot: post };
  }
  if (post.artifacts.entries.some((item) => item.exists !== true)) {
    return { ...fail('E_ACCEPTANCE_ARTIFACT_MISSING', '声明的 artifact 在执行后不存在。'), postSnapshot: post };
  }
  if (post.artifacts.entries.some((item, index) => stableStringify(item) === stableStringify(pre.artifacts.entries[index]))) {
    return { ...fail('E_ACCEPTANCE_ARTIFACT_UNCHANGED', '声明的 artifact 未由本次执行生成或改变。'), postSnapshot: post };
  }
  const proof = { ...options.proof, finishedAt: new Date().toISOString(), freshness: buildFreshnessRecord(post, pre) };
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
  return verifyAcceptanceProofsFreshness([options])[0];
}

// 批量复核多个 proof 的 freshness；同一拍共享只读 Git/引擎基线，绝不跨两拍复用。
function verifyAcceptanceProofsFreshness(optionsList = []) {
  if (!Array.isArray(optionsList) || !optionsList.length) return [];
  const results = new Array(optionsList.length);
  const pending = [];
  for (let i = 0; i < optionsList.length; i += 1) {
    const opts = optionsList[i] || {};
    const p = opts.proof;
    let err = null;
    if (!p) err = freshnessFailure('unverified', 'E_ACCEPTANCE_PROOF_MISSING', '缺少 acceptance proof。');
    else if (p.proofVersion !== 'AcceptanceProofV1' || p.freshness?.schemaVersion !== FRESHNESS_SCHEMA_VERSION) err = freshnessFailure('unverified', 'E_ACCEPTANCE_PROOF_LEGACY', 'proof 不含可验证 freshness 契约。');
    else if (!isHash(p.proofHash) || computeAcceptanceProofHash(p) !== p.proofHash) err = fail('E_ACCEPTANCE_PROOF_TAMPERED', 'proofHash 不匹配。');
    else if (p.ok !== true || p.status !== 'passed' || p.exitCode !== 0) err = freshnessFailure(p.status === 'blocked' ? 'blocked' : 'failed', p.error?.code || 'E_ACCEPTANCE_RESULT_NOT_PASS', p.error?.message || 'proof 结果不是成功执行。');
    else if (!opts.resolvedCommand || opts.resolvedCommand.commandSpecHash !== p.commandSpecHash) err = fail('E_ACCEPTANCE_COMMAND_STALE', 'commandSpecHash 与当前命令规格不一致。');
    if (err) { results[i] = err; continue; }
    pending.push({ i, opts, p, cmd: opts.resolvedCommand, arg: { repoRoot: opts.repoRoot, engineRoot: opts.engineRoot, entryFile: opts.entryFile, command: opts.resolvedCommand } });
  }
  if (!pending.length) return results;
  const snaps = captureStableSnapshots(pending.map((x) => x.arg));
  for (let pos = 0; pos < pending.length; pos += 1) {
    const { i, opts, p, cmd } = pending[pos];
    const res = snaps[pos];
    if (!res.ok) { results[i] = res; continue; }
    const cur = res.snapshot;
    const exp = p.freshness;
    if (cur.engineBuildId !== exp.engineBuildId) { results[i] = fail('E_ACCEPTANCE_ENGINE_STALE', 'engineBuildId 已变化。'); continue; }
    if (cmd.metadataIndependent && cur.invariantHash !== exp.postStateHash) {
      const meta = captureAcceptanceDeltaSnapshot({ ...opts, command: cmd, metadataOnly: true, metadataObservedHash: cur.snapshotHash, deltaSchemaVersion: 3 });
      if (meta.ok && meta.snapshot.metadataCompatibility) {
        results[i] = { ok: true, status: 'verified', code: '', message: 'acceptance proof通过已审核metadata兼容校验，未重新执行命令。', currentStateHash: cur.invariantHash, metadataCompatibility: meta.snapshot.metadataCompatibility };
        continue;
      }
    }
    if (!sameGitSnapshot(cur.git, exp.git)) results[i] = fail('E_ACCEPTANCE_CHANGED_SET_STALE', '内容状态或 changed-set 已变化。');
    else if (cur.scopeFiles.hash !== exp.scopeFiles?.hash) results[i] = fail('E_ACCEPTANCE_SCOPE_STALE', 'scope 文件已变化。');
    else if (cur.artifacts.entries.some((x) => x.exists !== true) || cur.artifacts.hash !== exp.artifacts?.hash) {
      results[i] = fail('E_ACCEPTANCE_ARTIFACT_STALE', cur.artifacts.entries.some((x) => x.exists !== true) ? 'artifact 已缺失。' : 'artifact 已变化。');
    } else if (cur.invariantHash !== exp.postStateHash) results[i] = fail('E_ACCEPTANCE_STATE_HASH_STALE', 'proof postStateHash 与当前状态不一致。');
    else results[i] = { ok: true, status: 'verified', code: '', message: 'acceptance proof freshness 验证通过。', currentStateHash: cur.invariantHash };
  }
  return results;
}

function verifyAcceptanceProofAndCaptureDelta(options = {}) {
  return verifyAcceptanceProofsAndCaptureDeltas([options])[0];
}

// 批量核对多个 proof freshness 并采集对应 closeout delta 桥接快照，两拍严格隔离。
function verifyAcceptanceProofsAndCaptureDeltas(optionsList = []) {
  if (!Array.isArray(optionsList) || !optionsList.length) return [];
  const bridge = optionsList.map((o) => ({ ...o, verifyAllowedPlanBaseline: true }));
  const preList = captureAcceptanceDeltaSnapshots(bridge);
  const freshIdx = [];
  for (let i = 0; i < bridge.length; i += 1) if (preList[i].ok) freshIdx.push(i);
  const vList = freshIdx.length ? verifyAcceptanceProofsFreshness(freshIdx.map((i) => ({
    proof: bridge[i].proof, repoRoot: bridge[i].repoRoot, engineRoot: bridge[i].engineRoot, entryFile: bridge[i].entryFile, resolvedCommand: bridge[i].command,
  }))) : [];
  const vMap = new Map();
  const projMap = new Map();
  const postIdx = [];
  for (let p = 0; p < freshIdx.length; p += 1) {
    const i = freshIdx[p];
    const v = vList[p];
    vMap.set(i, v);
    const proj = preList[i].snapshot.schemaVersion === 3 && !v.ok && ['E_ACCEPTANCE_CHANGED_SET_STALE', 'E_ACCEPTANCE_SCOPE_STALE', 'E_ACCEPTANCE_STATE_HASH_STALE'].includes(v.code);
    projMap.set(i, proj);
    if (v.ok || proj) postIdx.push(i);
  }
  const postList = postIdx.length ? captureAcceptanceDeltaSnapshots(postIdx.map((i) => bridge[i])) : [];
  const postMap = new Map(postIdx.map((i, p) => [i, postList[p]]));
  return bridge.map((o, i) => {
    if (!preList[i].ok) return preList[i];
    const v = vMap.get(i);
    const proj = projMap.get(i) === true;
    if (!v.ok && !proj) return v;
    const post = postMap.get(i);
    if (!post.ok) return post;
    if (preList[i].snapshot.snapshotHash !== post.snapshot.snapshotHash || preList[i].observationHash !== post.observationHash) {
      return fail('E_ACCEPTANCE_CLOSEOUT_BRIDGE_CHANGED', 'proof freshness 验证前后的 closeout delta 环境不一致。');
    }
    if (!proj && !v.metadataCompatibility && v.currentStateHash !== o.proof?.freshness?.postStateHash) {
      return fail('E_ACCEPTANCE_CLOSEOUT_BRIDGE_UNBOUND', 'closeout delta 未绑定 proof 的已验证当前状态。');
    }
    return { ok: true, status: 'verified', snapshot: post.snapshot, proofPostStateHash: o.proof.freshness.postStateHash };
  });
}

function captureStableSnapshot(options) {
  return captureStableSnapshots([options])[0];
}

function captureStableSnapshots(optionsList = []) {
  return captureAcceptanceBatch(optionsList, captureSnapshot, () => fail('E_ACCEPTANCE_SNAPSHOT_UNSTABLE', '连续 freshness 快照不一致。'));
}
function captureAcceptanceDeltaSnapshot(options = {}) { return captureAcceptanceDeltaSnapshots([options])[0]; }
function captureAcceptanceDeltaSnapshots(optionsList = []) {
  return captureAcceptanceBatch(optionsList, captureDeltaSnapshot, () => fail('E_ACCEPTANCE_SNAPSHOT_UNSTABLE', '连续 closeout delta 快照不一致。'));
}

function captureDeltaSnapshot(options, inputs) {
  if (options.deltaSchemaVersion === 3
    || (options.deltaSchemaVersion === undefined && options.proof?.freshness?.git?.entriesVersion === 1)) {
    return require('./AcceptanceCloseoutProjection.js').captureCloseoutProjection(options, {
      captureSnapshot: inputs ? (opts) => captureSnapshot(opts, inputs) : captureSnapshot,
      captureFileEntry, resolveAllowedPaths, normalizePeerTargetPlans, validateRelativePath,
      runGit: inputs ? (repoRoot, args, gitOptions) => runGitWithBatchInputs(repoRoot, args, gitOptions, inputs) : runGit,
      sha256Stable, computeContentSnapshotHash,
    });
  }
  try {
    const base = initSnapshotContext(options);
    if (!base.ok) return base;
    const { root, command, hashBudget } = base;
    const allowed = resolveAllowedPaths(options);
    if (!allowed.ok) return allowed;
    const allowedSet = new Set(allowed.paths);
    const peerTargets = normalizePeerTargetPlans(options.peerTargetPlans, allowedSet);
    if (!peerTargets.ok) return peerTargets;
    const deltaSchemaVersion = options.deltaSchemaVersion === undefined ? 2 : options.deltaSchemaVersion;
    if (![1, 2].includes(deltaSchemaVersion)) return invalidPathResult('closeout delta schemaVersion 不受支持。');
    const shared = deltaSchemaVersion === 2 ? inputs : undefined;
    const gitResult = captureGitState(root.real, command.artifacts, hashBudget, root, shared?.git);
    if (!gitResult.ok) return gitResult;
    const scopePaths = command.scopeFiles === null ? changedScopePaths(gitResult.entries) : command.scopeFiles;
    const headContent = captureHeadContentHash(root.real, allowedSet, command.scopeFiles === null ? null : new Set(scopePaths), root, shared?.head);
    if (!headContent.ok) return headContent;
    const collected = collectScopeArtifactsAndEngine(options, base, gitResult, scopePaths, shared?.engine);
    if (!collected.ok) return collected;
    const { scopeResult, artifactResult, engineSnapshot } = collected;
    if (gitResult.entries.some((item) => Boolean(item.oldPath) && (allowedSet.has(item.path) !== allowedSet.has(item.oldPath)))) {
      return fail('E_ACCEPTANCE_ALLOWED_DELTA_BOUNDARY', '目标 Plan 不得在 closeout delta 中跨路径 rename。');
    }
    const nonAllowedEntries = gitResult.entries.filter((item) =>
      !allowedSet.has(item.path) && !allowedSet.has(item.oldPath) && !isPeerCloseoutDeltaEntry(root.real, item, peerTargets.paths));
    const nonAllowedScopeEntries = scopeResult.collection.entries.filter((item) => !allowedSet.has(item.path));
    const snapshot = {
      schemaVersion: deltaSchemaVersion, allowedPath: allowed.paths[0],
      ...(allowed.paths.length > 1 ? { allowedPaths: allowed.paths } : {}),
      git: { head: gitResult.git.head, treeHash: headContent.hash, treeFileCount: headContent.count,
        changedSetHash: sha256Stable(nonAllowedEntries), changedFileCount: nonAllowedEntries.length, artifactExclusionsHash: gitResult.git.artifactExclusionsHash },
      scopeFiles: { hash: sha256Stable(nonAllowedScopeEntries), count: nonAllowedScopeEntries.length },
      artifacts: { hash: artifactResult.collection.hash, count: artifactResult.collection.count },
      peerTargetPlans: deltaSchemaVersion === 1 ? peerTargets.paths : { hash: sha256Stable(peerTargets.paths), count: peerTargets.paths.length },
      engineBuildId: engineSnapshot.engineBuildId,
    };
    snapshot.snapshotHash = computeContentSnapshotHash(snapshot);
    if (!isRootUnchanged(root)) return fail('E_ACCEPTANCE_SNAPSHOT_UNSTABLE', 'repoRoot 在快照期间发生变化。');
    return { ok: true, snapshot };
  } catch {
    return freshnessFailure('blocked', 'E_ACCEPTANCE_FRESHNESS_ENVIRONMENT', 'closeout delta 快照环境不可用。');
  }
}

function collectUniqueRelativePaths(values, skipSet = null) {
  const paths = [];
  const seen = new Set();
  for (const item of values) {
    const normalized = validateRelativePath(item);
    if (!normalized.ok) return normalized;
    if (skipSet?.has(normalized.path) || seen.has(normalized.path)) continue;
    seen.add(normalized.path);
    paths.push(normalized.path);
  }
  return { ok: true, paths };
}

function resolveAllowedPaths(options = {}) {
  const raw = Array.isArray(options.allowedPaths) && options.allowedPaths.length > 0 ? options.allowedPaths : [options.allowedPath];
  const res = collectUniqueRelativePaths(raw);
  if (!res.ok) return res;
  return res.paths.length ? res : invalidPathResult('closeout delta 必须声明允许变更路径。');
}

function normalizePeerTargetPlans(values, allowedSet) {
  if (values === undefined || values === null) return { ok: true, paths: [] };
  if (!Array.isArray(values)) return invalidPathResult('peerTargetPlans 必须是路径数组。');
  const res = collectUniqueRelativePaths(values, allowedSet);
  if (res.ok) res.paths.sort();
  return res;
}

function isPeerCloseoutDeltaEntry(repoRoot, item, peerTargets) {
  const peers = new Set(peerTargets);
  if (peers.has(item.path) || (item.oldPath && peers.has(item.oldPath))) return true;
  if (!isDocOpProofReference(item.path)) return false;
  try {
    const absolute = path.join(repoRoot, ...String(item.path).split('/'));
    const stat = fs.statSync(absolute);
    if (!stat.isFile() || stat.size > 256 * 1024) return false;
    const proof = JSON.parse(fs.readFileSync(absolute, 'utf8'));
    return proof?.operation === 'doc.closeout.apply' && peers.has(String(proof.file || ''));
  } catch { return false; }
}

function initSnapshotContext(options) {
  const root = realDirectory(options.repoRoot);
  if (!root.ok) return freshnessFailure('blocked', 'E_ACCEPTANCE_REPO_UNAVAILABLE', 'repoRoot 不可访问。');
  const command = options.command;
  if (!command || !Array.isArray(command.artifacts)) {
    return freshnessFailure('failed', 'E_ACCEPTANCE_COMMAND_INVALID', 'resolved command 缺少 freshness 路径合同。');
  }
  return { ok: true, root, command, hashBudget: { remaining: MAX_TOTAL_HASH_BYTES } };
}

function collectScopeArtifactsAndEngine(options, base, gitResult, scopePaths, engineMemo) {
  const { root, command, hashBudget } = base;
  const scopeResult = captureEntries(root.real, scopePaths, gitResult.entries, { allowMissing: true, hashBudget, rootContext: root });
  if (!scopeResult.ok) return scopeResult;
  const artifactResult = captureEntries(root.real, command.artifacts, [], { allowMissing: true, hashBudget, rootContext: root });
  if (!artifactResult.ok) return artifactResult;
  const engineSnapshot = captureDeltaEngineSnapshot(options, engineMemo);
  if (!engineSnapshot?.ok || !isHash(engineSnapshot.engineBuildId)) {
    return freshnessFailure('blocked', 'E_ACCEPTANCE_ENGINE_UNAVAILABLE', 'engine snapshot 不可用。');
  }
  return { ok: true, scopeResult, artifactResult, engineSnapshot };
}

function captureSnapshot(options, inputs) {
  try {
    const base = initSnapshotContext(options);
    if (!base.ok) return base;
    const { root, command, hashBudget } = base;
    const gitResult = captureGitState(root.real, command.artifacts, hashBudget, root, inputs?.git);
    if (!gitResult.ok) return gitResult;
    const scopePaths = command.scopeFiles === null ? changedScopePaths(gitResult.entries) : command.scopeFiles;
    const collected = collectScopeArtifactsAndEngine(options, base, gitResult, scopePaths, inputs?.engine);
    if (!collected.ok) return collected;
    const { scopeResult, artifactResult, engineSnapshot } = collected;
    const snapshot = {
      git: gitResult.git, scopeFiles: scopeResult.collection, artifacts: artifactResult.collection, engineBuildId: engineSnapshot.engineBuildId,
    };
    snapshot.invariantHash = sha256Stable({ git: contentGitState(snapshot.git), scopeFiles: snapshot.scopeFiles, engineBuildId: snapshot.engineBuildId });
    snapshot.snapshotHash = computeContentSnapshotHash(snapshot);
    if (!isRootUnchanged(root)) return freshnessFailure('failed', 'E_ACCEPTANCE_SNAPSHOT_UNSTABLE', 'repoRoot 在快照期间发生变化。');
    return { ok: true, snapshot };
  } catch {
    return freshnessFailure('blocked', 'E_ACCEPTANCE_FRESHNESS_ENVIRONMENT', 'freshness 快照环境不可用。');
  }
}

// 仅在同一拍（inputs 生命周期内）复用只读 Git tree/index 枚举，两拍之间自动隔离重置（不跨 artifact 排除组复用 status）。
function runGitWithBatchInputs(repoRoot, args, gitOptions, inputs) {
  if (!inputs || gitOptions?.input !== undefined || gitOptions?.maxOutputBytes !== undefined || !Array.isArray(args)) {
    return runGit(repoRoot, args, gitOptions);
  }
  const isTree = args.length === 5 && args[0] === 'ls-tree' && args[1] === '-r' && args[2] === '-z' && args[3] === '--full-tree';
  const isIndex = args.length === 3 && args[0] === 'ls-files' && args[1] === '--stage' && args[2] === '-z';
  if (!isTree && !isIndex) return runGit(repoRoot, args, gitOptions);
  const root = realDirectory(repoRoot);
  if (!root.ok) return runGit(repoRoot, args, gitOptions);
  const memo = isTree ? (inputs.tree ||= new Map()) : (inputs.index ||= new Map());
  const key = JSON.stringify([root.real, String(root.dev), String(root.ino), ...(isTree ? [args[4]] : [])]);
  const cached = memo.get(key);
  if (cached) return isRootUnchanged(root) ? cached : fail('E_ACCEPTANCE_SNAPSHOT_UNSTABLE', 'repoRoot 在快照期间发生变化。');
  const result = runGit(repoRoot, args, gitOptions);
  if (result.ok && isRootUnchanged(root)) memo.set(key, result);
  return result;
}

function captureGitState(repoRoot, artifactPaths, hashBudget, rootContext, gitMemo) {
  const key = gitMemo && JSON.stringify([
    rootContext.real, String(rootContext.dev), String(rootContext.ino), [...new Set(artifactPaths)].sort(),
  ]);
  const cached = gitMemo?.get(key);
  if (cached) {
    if (!isRootUnchanged(rootContext)) return fail('E_ACCEPTANCE_SNAPSHOT_UNSTABLE', 'repoRoot 在快照期间发生变化。');
    if (!consumeHashBudget(hashBudget, cached.chargedBytes)) {
      return fail('E_ACCEPTANCE_HASH_BUDGET', 'freshness 文件超过跨文件总哈希预算。');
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
    if (parsed.entries.length > MAX_FRESHNESS_ENTRIES) return fail('E_ACCEPTANCE_ENTRY_LIMIT', 'Git changed-set 超过条目上限。');
    const exclusions = new Set(artifactPaths);
    const entries = [];
    for (const item of parsed.entries) {
      const curArt = exclusions.has(item.path), prevArt = Boolean(item.oldPath && exclusions.has(item.oldPath));
      if (item.oldPath && curArt !== prevArt) return fail('E_ACCEPTANCE_ARTIFACT_BOUNDARY', 'rename 不得跨越 artifact 与非 artifact 边界。');
      if (curArt || prevArt) continue;
      const file = captureFileEntry(repoRoot, item.path, { allowMissing: true, hashBudget, rootContext });
      if (!file.ok) return file;
      const { path: itemPath, oldPath, ...gitMetadata } = item;
      entries.push({ path: itemPath, ...(oldPath ? { oldPath } : {}), ...gitMetadata, ...file.entry });
    }
    entries.sort(compareEntries);
    const result = {
      ok: true, entries,
      git: { head: parsedIdentity.head, treeHash: sha256Stable({ tree: parsedIdentity.tree }), dirty: entries.length > 0,
        changedSetHash: sha256Stable(entries), changedFileCount: entries.length, artifactExclusionsHash: sha256Stable([...exclusions].sort()),
        entriesVersion: 1, entries },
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
  if (lines.length < 3 || !objectIdPattern.test(lines[lines.length - 2]) || !objectIdPattern.test(lines[lines.length - 1])) {
    return freshnessFailure('blocked', 'E_ACCEPTANCE_GIT_UNAVAILABLE', 'Git HEAD 不可用。');
  }
  return { ok: true, topLevel: lines.slice(0, -2).join('\n'), head: lines[lines.length - 2], tree: lines[lines.length - 1] };
}

function computeContentSnapshotHash(snapshot) {
  const material = { ...snapshot, git: contentGitState(snapshot.git) };
  delete material.snapshotHash;
  return sha256Stable(material);
}

function contentGitState(git = {}) {
  return { treeHash: git.treeHash || '', dirty: git.dirty === true, changedSetHash: git.changedSetHash || '',
    changedFileCount: git.changedFileCount || 0, artifactExclusionsHash: git.artifactExclusionsHash || '' };
}

function makeGitEntry(xy, filePath, match = [], renameScore = '') {
  return {
    xy, submodule: match[2] || '', modeHead: match[3] || '', modeIndex: match[4] || '',
    modeWorktree: match[5] || '', headOid: match[6] || '', indexOid: match[7] || '',
    renameScore, path: normalizeGitPath(filePath),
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
        entries.push(makeGitEntry('??', record.slice(2)));
        continue;
      }
      if (record.startsWith('1 ')) {
        const m = /^1 ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) (.*)$/.exec(record);
        if (!m) return fail('E_ACCEPTANCE_GIT_PARSE', '无法解析 Git ordinary 记录。');
        entries.push(makeGitEntry(m[1], m[8], m));
        continue;
      }
      if (record.startsWith('2 ')) {
        const m = /^2 ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) (.*)$/.exec(record);
        const oldPath = records[index + 1];
        if (!m || oldPath === undefined) return fail('E_ACCEPTANCE_GIT_PARSE', '无法解析 Git rename 记录。');
        entries.push({ ...makeGitEntry(m[1], m[9], m, m[8]), oldPath: normalizeGitPath(oldPath) });
        index += 1;
        continue;
      }
      if (record.startsWith('u ')) return fail('E_ACCEPTANCE_GIT_UNMERGED', 'changed-set 含未合并文件。');
      if (!record.startsWith('! ')) return fail('E_ACCEPTANCE_GIT_PARSE', '出现未知 Git porcelain v2 记录。');
    }
    return { ok: true, entries };
  } catch { return fail('E_ACCEPTANCE_GIT_PARSE', 'Git porcelain v2 解析失败。'); }
}

function captureEntries(repoRoot, paths, gitEntries, options) {
  const statusByPath = new Map(gitEntries.map((item) => [item.path, item]));
  const entries = [];
  for (const relativePath of paths || []) {
    const file = captureFileEntry(repoRoot, relativePath, options);
    if (!file.ok) return file;
    const { path: ignoredPath, ...gitMetadata } = statusByPath.get(relativePath) || {};
    entries.push({ path: relativePath, ...gitMetadata, ...file.entry });
  }
  entries.sort(compareEntries);
  return { ok: true, collection: { hash: sha256Stable(entries), count: entries.length, entries } };
}

function captureFileEntry(repoRoot, relativePath, options) {
  const resolved = resolveSafePath(repoRoot, relativePath, options);
  if (!resolved.ok) return resolved;
  if (!resolved.exists) return { ok: true, entry: { exists: false, sha256: sha256Buffer(Buffer.alloc(0)), bytes: 0 } };
  try {
    const before = fs.statSync(resolved.absolute, { bigint: true });
    if (!before.isFile()) return invalidPathResult('freshness 路径必须是文件。');
    if (before.size > BigInt(MAX_HASH_FILE_BYTES)) return fail('E_ACCEPTANCE_FILE_TOO_LARGE', 'freshness 文件超过流式哈希大小上限。');
    if (!consumeHashBudget(options.hashBudget, Number(before.size))) return fail('E_ACCEPTANCE_HASH_BUDGET', 'freshness 文件超过跨文件总哈希预算。');
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const fd = fs.openSync(resolved.absolute, 'r');
    let bytes = 0;
    try {
      while (true) {
        const read = fs.readSync(fd, buffer, 0, buffer.length, null);
        if (read === 0) break;
        bytes += read;
        if (bytes > MAX_HASH_FILE_BYTES) return fail('E_ACCEPTANCE_FILE_TOO_LARGE', 'freshness 文件超过流式哈希大小上限。');
        hash.update(buffer.subarray(0, read));
      }
    } finally { fs.closeSync(fd); }
    const after = fs.statSync(resolved.absolute, { bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || before.ino !== after.ino) {
      return fail('E_ACCEPTANCE_SNAPSHOT_UNSTABLE', '文件在哈希期间发生变化。');
    }
    return { ok: true, entry: { exists: true, sha256: `sha256:${hash.digest('hex')}`, bytes, mode: Number(before.mode).toString(8), mtimeNs: String(before.mtimeNs) } };
  } catch { return freshnessFailure('blocked', 'E_ACCEPTANCE_FILE_UNAVAILABLE', 'freshness 文件不可访问。'); }
}

function normalizePathList(value, field, repoRoot, options) {
  if (value === undefined) return { ok: true, paths: [], identities: [] };
  if (!Array.isArray(value)) return invalidPathResult(`${field} 必须是字符串数组。`);
  if (value.length > MAX_FRESHNESS_ENTRIES) return fail('E_ACCEPTANCE_ENTRY_LIMIT', `${field} 超过条目上限。`);
  const paths = [], identities = [], seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') return invalidPathResult(`${field} 必须是字符串数组。`);
    const normalized = validateRelativePath(item);
    if (!normalized.ok) return normalized;
    if (seen.has(normalized.path)) return invalidPathResult(`${field} 不得包含重复路径。`);
    seen.add(normalized.path);
    const safe = resolveSafePath(repoRoot, normalized.path, options);
    if (!safe.ok) return safe;
    paths.push(normalized.path); identities.push(safe.identity);
  }
  const ordered = paths.map((item, index) => ({ path: item, identity: identities[index] })).sort((left, right) => left.path.localeCompare(right.path));
  return { ok: true, paths: ordered.map((item) => item.path), identities: ordered.map((item) => item.identity) };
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
    return { ok: true, exists: true, absolute: actual, identity: `file:${String(stat.dev)}:${String(stat.ino)}`, path: normalized.path };
  } catch (error) {
    if (error?.code !== 'ENOENT') return freshnessFailure('blocked', 'E_ACCEPTANCE_FILE_UNAVAILABLE', 'freshness 路径不可访问。');
    if (!options.allowMissing) return invalidPathResult('freshness 路径不存在。');
    const ancestor = nearestExistingAncestor(path.dirname(absolute));
    if (!ancestor.ok || !isInside(root.real, ancestor.real)) return invalidPathResult('缺失路径的父目录 realpath 超出 repoRoot。');
    return { ok: true, exists: false, absolute, identity: pathIdentity(path.resolve(ancestor.real, path.relative(ancestor.absolute, absolute))), path: normalized.path };
  }
}

function validateRelativePath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || path.isAbsolute(value) || path.win32.isAbsolute(value)) {
    return invalidPathResult('freshness 路径必须是非空仓库相对路径。');
  }
  const parts = value.replace(/\\/g, '/').split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return invalidPathResult('freshness 路径不得包含空段、. 或 ..。');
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
  if (result.status !== 0) return freshnessFailure('blocked', 'E_ACCEPTANCE_GIT_UNAVAILABLE', 'Git 状态不可用。');
  return { ok: true, stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout || '') };
}

function classifyGitSpawnFailure(result = {}) {
  const code = String(result.error?.code || '');
  if (code === 'ETIMEDOUT') return freshnessFailure('blocked', 'E_ACCEPTANCE_GIT_TIMEOUT', 'Git 状态读取超时。');
  if (code === 'ENOBUFS' || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return freshnessFailure('failed', 'E_ACCEPTANCE_GIT_RESOURCE_LIMIT', 'Git 输出超过资源上限。');
  return result.error ? freshnessFailure('blocked', 'E_ACCEPTANCE_GIT_UNAVAILABLE', 'Git 状态不可用。') : null;
}

function computeAcceptanceProofHash(proof) {
  const material = { ...proof };
  delete material.proofHash; delete material.proofRef; delete material.persistStatus; delete material.directorySync;
  return sha256Buffer(Buffer.from(`${PROOF_HASH_DOMAIN}${stableStringify(material)}`, 'utf8'));
}

function fail(code, message) { return freshnessFailure('failed', code, message); }
function invalidPathResult(message) { return fail('E_ACCEPTANCE_COMMAND_INVALID', message); }
function freshnessFailure(status, code, message) { return { ok: false, status, code, message }; }

function realDirectory(value) {
  try {
    if (typeof value !== 'string' || !value || value.includes('\0')) return { ok: false };
    const absolute = path.resolve(value);
    const stat = fs.statSync(absolute, { bigint: true });
    if (!stat.isDirectory()) return { ok: false };
    return { ok: true, absolute, real: realpath(absolute), dev: stat.dev, ino: stat.ino };
  } catch { return { ok: false }; }
}

function isRootUnchanged(root) {
  const current = realDirectory(root.absolute);
  return current.ok && current.real === root.real && current.dev === root.dev && current.ino === root.ino;
}

function nearestExistingAncestor(start) {
  let current = start;
  while (true) {
    try { return { ok: true, absolute: current, real: realpath(current) }; }
    catch (error) {
      if (error?.code !== 'ENOENT') return { ok: false };
      const parent = path.dirname(current);
      if (parent === current) return { ok: false };
      current = parent;
    }
  }
}

function realpath(value) { return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value); }
function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}
function pathIdentity(value) { const n = path.normalize(value); return process.platform === 'win32' ? n.toLowerCase() : n; }
function consumeHashBudget(budget, bytes) { if (!budget || !Number.isSafeInteger(bytes) || bytes < 0 || budget.remaining < bytes) return false; budget.remaining -= bytes; return true; }
function normalizeGitPath(value) { const raw = String(value || ''); assertGitPathsRepresentable([{ path: raw }], 'AcceptanceProof Git path'); return normalizePath(raw); }
function compareEntries(left, right) { return `${left.path}\0${left.oldPath || ''}`.localeCompare(`${right.path}\0${right.oldPath || ''}`); }
function isHash(value) { return /^sha256:[a-f0-9]{64}$/.test(String(value || '')); }
function sha256Buffer(value) { return `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`; }
function sha256Stable(value) { return sha256Buffer(Buffer.from(stableStringify(value), 'utf8')); }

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
  verifyAcceptanceProofsAndCaptureDeltas,
  verifyAcceptanceProofFreshness,
  verifyAcceptanceProofsFreshness,
};
