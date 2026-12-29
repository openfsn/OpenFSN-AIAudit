// @aiep tested-rename-closeout-projection-fix-plan#feature/canonical-case-closeout
const fs = require('fs');
const path = require('path');
const { parseFrontMatter } = require('../DocumentGate/MarkdownDocumentParser.js');
const { captureCaseReplacement } = require('../GitCaseReplacement.js');

function prepareTestedRenames(options, support, state) {
  const { originalGit, original, observed, oldTree, newTree, index, excluded, peers, capturedGitInputs, hashBudget,
    caseReplacements, sameRaw, rawHash, readSafeSource, readGitBlob, fail } = state;
  const renames = [...originalGit.values()].filter((entry) => entry.oldPath);
  if (!renames.length) return renames;
  const identity = (file) => process.platform === 'win32' ? file.toLowerCase() : file;
  const renamePaths = new Set(renames.flatMap((entry) => [entry.path, entry.oldPath]).map(identity));
  const blocked = new Set([...excluded].map(identity));
  for (const file of peers) {
    if (!renamePaths.has(identity(file)) || !/\.md$/i.test(file)) continue;
    const headers = [];
    if (observed.get(file)?.exists || fs.existsSync(path.join(options.repoRoot, ...file.split('/')))) {
      headers.push(readSafeSource(options.repoRoot, file, support, true).bytes);
    }
    if (oldTree.get(file)?.kind === 'blob') headers.push(readGitBlob(options.repoRoot, oldTree.get(file).oid, support));
    if (headers.some((bytes) => parseFrontMatter(bytes.toString('utf8')).data?.template === 'PlanV1')) blocked.add(identity(file));
  }
  const missing = { exists: false, sha256: rawHash(Buffer.alloc(0)), bytes: 0 };
  const treePaths = new Map();
  for (const file of oldTree.keys()) {
    const key = identity(file);
    treePaths.set(key, treePaths.has(key) ? null : file);
  }
  const sources = new Set();
  const targets = new Set();
  const replacements = new Map();
  for (const entry of renames) {
    const source = support.validateRelativePath(entry.oldPath);
    const before = oldTree.get(entry.oldPath);
    const rawMode = Number.parseInt(entry.mode || '', 8);
    const aliases = [...originalGit.values()].filter((item) => item.path !== entry.oldPath && identity(item.path) === identity(entry.oldPath));
    const canonical = process.platform === 'win32' && aliases.length === 1 ? aliases[0] : null;
    if (canonical) {
      const rawMode = Number.parseInt(canonical.mode || '', 8);
      const matching = (tree) => [...tree.keys()].filter((file) => identity(file) === identity(entry.oldPath));
      const oldMatches = matching(oldTree);
      const newMatches = matching(newTree);
      const indexMatches = matching(index);
      const currentCanonical = observed.get(canonical.path);
      if (canonical.xy !== 'A.' || canonical.oldPath || canonical.submodule !== 'N...'
        || !/^0{40}(?:0{24})?$/.test(canonical.headOid || '') || canonical.modeHead !== '000000' || canonical.renameScore
        || !canonical.exists || !sameRaw(canonical, original.get(canonical.path)) || !sameRaw(canonical, currentCanonical)
        || !Number.isInteger(rawMode) || (rawMode & 0o170000) !== 0o100000
        || !/^100(?:644|755)$/.test(canonical.modeIndex || '') || canonical.modeIndex !== canonical.modeWorktree
        || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(canonical.indexOid || '') || /^0+$/.test(canonical.indexOid)
        || oldMatches.length !== 1 || oldMatches[0] !== entry.oldPath
        || newMatches.length !== 1 || ![entry.oldPath, canonical.path].includes(newMatches[0])
        || indexMatches.length !== 1 || indexMatches[0] !== canonical.path
        || index.get(canonical.path).oid !== canonical.indexOid || index.get(canonical.path).mode !== canonical.modeIndex
        || (newTree.has(canonical.path) && (newTree.get(canonical.path).oid !== canonical.indexOid || newTree.get(canonical.path).mode !== canonical.modeIndex))
        || blocked.has(identity(canonical.path))) {
        fail('已测rename源的canonical新增缺少唯一、完整的proof、HEAD和index身份。', 'E_ACCEPTANCE_PROJECTION_INVALID');
      }
      replacements.set(entry.oldPath, canonical);
    }
    const sourceConflict = [...original.keys()].some((file) => identity(file) === identity(entry.oldPath) && file !== canonical?.path
      && (file !== entry.oldPath || originalGit.has(file) || !sameRaw(original.get(file), missing)));
    const targetConflict = [...original.keys()].some((file) => identity(file) === identity(entry.path) && file !== entry.path);
    if (!source.ok || source.path !== entry.oldPath || sourceConflict || targetConflict
      || sources.has(identity(entry.oldPath)) || targets.has(identity(entry.path))
      || blocked.has(identity(entry.path)) || blocked.has(identity(entry.oldPath))
      || entry.xy !== 'R.' || entry.submodule !== 'N...' || !/^R(?:100|[1-9]?\d)$/.test(entry.renameScore || '')
      || !before || before.kind !== 'blob' || before.oid !== entry.headOid || before.mode !== entry.modeHead
      || treePaths.get(identity(entry.oldPath)) !== entry.oldPath || treePaths.has(identity(entry.path))
      || !/^100(?:644|755)$/.test(entry.modeIndex || '')
      || !/^100(?:644|755)$/.test(entry.modeHead || '') || entry.modeIndex !== entry.modeWorktree
      || !Number.isInteger(rawMode) || (rawMode & 0o170000) !== 0o100000
      || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(entry.indexOid || '')
      || /^0+$/.test(entry.indexOid) || !entry.exists || !sameRaw(entry, original.get(entry.path))) {
      fail('已测rename缺少唯一、完整且与被测HEAD相符的路径和blob身份。', 'E_ACCEPTANCE_PROJECTION_INVALID');
    }
    sources.add(identity(entry.oldPath));
    targets.add(identity(entry.path));
  }
  for (const entry of renames) {
    const canonical = replacements.get(entry.oldPath);
    if (canonical) {
      let physical;
      try {
        physical = captureCaseReplacement(options.repoRoot, { file: entry.oldPath },
          { file: canonical.path, mode: canonical.modeIndex, oid: canonical.indexOid }, new Set());
      } catch { fail('已测rename源与canonical不是同一个稳定的单链接普通文件。', 'E_ACCEPTANCE_PROJECTION_INVALID'); }
      if (`sha256:${physical.rawHash}` !== canonical.sha256 || Number(physical.identity.size) !== canonical.bytes) {
        fail('canonical原始字节已偏离同一proof。', 'E_ACCEPTANCE_PROJECTION_INVALID');
      }
      caseReplacements.push(physical);
      const projected = { path: entry.oldPath, ...missing };
      observed.set(entry.oldPath, projected);
      capturedGitInputs.push(projected);
      original.set(entry.oldPath, projected);
      originalGit.set(entry.oldPath, { ...projected, indexOid: '0'.repeat(entry.indexOid.length), modeIndex: '000000' });
      continue;
    }
    // status不包含被忽略源路径；lstat同时阻止悬空链接、目录或链接祖先伪装成缺失。
    assertMissingRenameSource(options.repoRoot, entry.oldPath, fail);
    const captured = support.captureFileEntry(options.repoRoot, entry.oldPath, { allowMissing: true, hashBudget });
    if (!captured.ok || captured.entry.exists !== false) fail('已测rename源路径重新出现或无法证明缺失。');
    assertMissingRenameSource(options.repoRoot, entry.oldPath, fail);
    const capturedMissing = { path: entry.oldPath, ...captured.entry };
    observed.set(entry.oldPath, capturedMissing);
    capturedGitInputs.push(capturedMissing);
    original.set(entry.oldPath, capturedMissing);
    originalGit.set(entry.oldPath, { ...capturedMissing, indexOid: '0'.repeat(entry.indexOid.length), modeIndex: '000000' });
  }
  return renames;
}

function assertMissingRenameSource(repo, file, fail) {
  let current = repo;
  for (const segment of file.split('/')) {
    current = path.join(current, segment);
    let stat;
    try { stat = fs.lstatSync(current); }
    catch (error) {
      if (error.code === 'ENOENT') return;
      fail('无法确认已测rename源路径缺失。');
    }
    if (stat.isSymbolicLink() || current === path.join(repo, ...file.split('/')) || !stat.isDirectory()) {
      fail('已测rename源路径或其链接身份重新出现。');
    }
  }
}

module.exports = { prepareTestedRenames };
