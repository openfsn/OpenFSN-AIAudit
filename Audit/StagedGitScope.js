// @aiep engineering-quality-evidence-closed-loop-plan#feature/git-precommit-truth
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { captureCaseReplacement, assertOrdinaryParents } = require('./GitCaseReplacement.js');
const {
  assertGitPathsRepresentable,
  collectUnstagedChangedPaths,
  decodeGitPathToken,
  git,
  hashRegularFileStream,
  splitNul,
} = require('./GitUtils.js');

function getStagedFiles(root) {
  return captureStagedScope(root).files;
}

function captureStagedScope(root) {
  const staged = splitNul(git(root, ['diff', '--cached', '--name-only', '-z', '--no-renames'], { encoding: 'buffer' }));
  const unmerged = splitNul(git(root, ['ls-files', '--unmerged', '-z'], { encoding: 'buffer' }))
    .map((record) => record.slice(record.indexOf('\t') + 1))
    .filter(Boolean);
  if (unmerged.length > 0) {
    throw new Error(`Git 暂存区存在未合并路径，提交审计无法确定索引内容：${[...new Set(unmerged)].join(', ')}`);
  }

  const indexMetadata = git(root, [
    'diff', '--cached', '--raw', '--no-abbrev', '-z', '--no-renames',
  ], { encoding: 'buffer' });
  const indexEntries = parseStagedIndexEntries(indexMetadata);
  assertGitPathsRepresentable(indexEntries.map((entry) => ({ path: entry.file })), 'Git staged index');
  const metadataPaths = [...new Set(indexEntries.map((entry) => entry.file))].sort();
  const stagedPaths = [...new Set(staged)].sort();
  if (!sameStrings(stagedPaths, metadataPaths)) {
    throw new Error('读取 staged 路径与 index NUL 元数据期间暂存区发生变化，拒绝审计。');
  }

  const { retainedFiles, caseReplacements } = assertWorktreeMatchesIndex(root, indexEntries);
  return { files: staged, indexMetadata, retainedFiles, caseReplacements };
}

function assertStagedScopeUnchanged(root, snapshot) {
  if (!snapshot || !Array.isArray(snapshot.files) || !Buffer.isBuffer(snapshot.indexMetadata)) {
    throw new Error('staged scope 快照无效，拒绝审计。');
  }
  const current = captureStagedScope(root);
  if (!sameStrings(snapshot.files, current.files)) {
    throw new Error(`hook 执行期间 staged changed-set 路径集合变化，拒绝审计：原=${snapshot.files.join(', ')}；现=${current.files.join(', ')}`);
  }
  if (!snapshot.indexMetadata.equals(current.indexMetadata)) {
    throw new Error('hook 执行期间 staged index mode/OID/NUL 路径元数据变化，拒绝审计。');
  }
  if (JSON.stringify(snapshot.retainedFiles || []) !== JSON.stringify(current.retainedFiles)) {
    throw new Error('hook 执行期间缓存撤管理保留文件的原始字节、身份或有效 ignore 规则变化，拒绝审计。');
  }
  if (JSON.stringify(snapshot.caseReplacements || []) !== JSON.stringify(current.caseReplacements)) {
    throw new Error('hook 执行期间大小写替换文件的原始字节或物理身份变化，拒绝审计。');
  }
}

function parseStagedIndexEntries(output) {
  const tokens = splitNulBuffer(output);
  if (tokens.length % 2 !== 0) throw new Error('Git raw index NUL 元数据记录不完整，拒绝审计。');
  const entries = [];
  for (let index = 0; index < tokens.length; index += 2) {
    const header = tokens[index].toString('ascii');
    const match = header.match(/^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([A-Z]\d*)$/i);
    if (!match) throw new Error(`Git raw index 元数据格式无效：${header}`);
    entries.push({
      oldMode: match[1],
      mode: match[2],
      oldOid: match[3],
      oid: match[4],
      status: match[5],
      file: decodeGitPathToken(tokens[index + 1]),
    });
  }
  return entries;
}

function splitNulBuffer(output) {
  const data = Buffer.isBuffer(output) ? output : Buffer.from(output || '');
  const tokens = [];
  let start = 0;
  for (let index = 0; index < data.length; index++) {
    if (data[index] !== 0) continue;
    tokens.push(data.subarray(start, index));
    start = index + 1;
  }
  if (start < data.length) tokens.push(data.subarray(start));
  return tokens;
}

function assertWorktreeMatchesIndex(root, entries) {
  const rootPath = path.resolve(root);
  const mismatched = [];
  const unsupported = [];
  const retainedFiles = [];
  const caseReplacements = [];
  const { candidates: replacements, metadata: caseIndexMetadata } = readCaseReplacementCandidates(root, entries);
  const ignored = readIgnoreRules(root, entries.filter((entry) => entry.mode === '000000').map((entry) => entry.file));
  const checkedParents = new Set();
  for (const entry of entries) {
    const absolute = path.resolve(rootPath, ...entry.file.split('/'));
    const relative = path.relative(rootPath, absolute);
    if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`staged 路径越出仓库根目录，拒绝审计：${entry.file}`);
    }

    if (entry.mode === '000000') {
      let existed = false;
      try {
        const stat = fs.lstatSync(absolute);
        existed = true;
        const replacement = replacements.get(entry.file);
        if (replacement) {
          caseReplacements.push(captureCaseReplacement(rootPath, entry, replacement, checkedParents));
          continue;
        }
        const rule = ignored.get(entry.file);
        if (entry.status !== 'D' || !/^100(?:644|755)$/.test(entry.oldMode)
          || /^0+$/.test(entry.oldOid) || !stat.isFile() || stat.isSymbolicLink() || !rule) {
          throw new Error('index 标记删除，但 worktree 同路径仍存在且不满足 ignored 缓存撤管理边界');
        }
        assertOrdinaryParents(rootPath, absolute, checkedParents);
        const { afterLstat, totalBytes, sha256 } = hashRegularFileStream(absolute, { includeSha256: true });
        const identity = fileIdentity(stat);
        if (JSON.stringify(identity) !== JSON.stringify(fileIdentity(afterLstat)) || totalBytes !== BigInt(stat.size)) {
          throw new Error('读取缓存撤管理保留文件期间身份变化');
        }
        retainedFiles.push({ file: entry.file, rule, identity, rawHash: sha256 });
      } catch (error) {
        if (existed || error.code !== 'ENOENT') mismatched.push(`${entry.file} (${error.message || error})`);
      }
      continue;
    }
    if (entry.mode === '160000') {
      unsupported.push(`${entry.file} (staged gitlink 暂不支持 changed-set 内容审计)`);
      continue;
    }

    if (entry.mode === '120000') {
      try {
        if (!fs.lstatSync(absolute).isSymbolicLink()) {
          mismatched.push(`${entry.file} (index 是 symlink，但 worktree 不是 symlink)`);
        } else {
          unsupported.push(`${entry.file} (staged symlink 暂不支持 changed-set 内容审计)`);
        }
      } catch (error) {
        mismatched.push(`${entry.file} (${error.message || error})`);
      }
      continue;
    }

    if (!entry.mode.startsWith('100')) {
      mismatched.push(`${entry.file} (index mode ${entry.mode} 与 worktree 文件类型不一致)`);
      continue;
    }
    const oidHex = String(entry.oid || '').toLowerCase();
    if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(oidHex)) {
      mismatched.push(`${entry.file} (index blob OID 长度或格式无效：${entry.oid})`);
      continue;
    }
    const gitBlobAlgorithm = oidHex.length === 64 ? 'sha256' : 'sha1';
    let hashed;
    try {
      const stat = fs.lstatSync(absolute);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error(`index mode ${entry.mode} 与 worktree 文件类型不一致`);
      }
      hashed = hashRegularFileStream(absolute, { gitBlobAlgorithm });
      if (JSON.stringify(fileIdentity(stat)) !== JSON.stringify(fileIdentity(hashed.afterLstat))) {
        throw new Error('读取 worktree 文件期间身份变化');
      }
    } catch (error) {
      mismatched.push(`${entry.file} (${error.message || error})`);
      continue;
    }

    if (hashed.gitBlobOid !== oidHex) {
      mismatched.push(`${entry.file} (worktree 原始字节与 index blob 不一致)`);
    }
  }

  const worktreeChanges = collectUnstagedChangedPaths(root,
    entries.filter((entry) => entry.mode !== '000000').map((entry) => entry.file));
  for (const entry of entries) {
    if (entry.mode !== '000000' && worktreeChanges.has(entry.file)) {
      mismatched.push(`${entry.file} (Git 判定 staged 与 worktree 不一致)`);
    }
  }

  if (unsupported.length > 0) {
    throw new Error(`暂存区包含当前不支持内容审计的路径，拒绝审计：${[...new Set(unsupported)].join(', ')}`);
  }
  if (mismatched.length > 0) {
    throw new Error(`暂存区 index 与 worktree 原始字节不一致，拒绝审计：${[...new Set(mismatched)].join(', ')}`);
  }
  if (caseIndexMetadata && !caseIndexMetadata.equals(git(root, ['ls-files', '--stage', '-z'], { encoding: 'buffer' }))) {
    throw new Error('核对大小写替换期间完整 index 元数据变化，拒绝审计。');
  }
  return { retainedFiles, caseReplacements };
}

function readCaseReplacementCandidates(root, entries) {
  const candidates = new Map();
  if (process.platform !== 'win32') return { candidates };
  const changed = new Map();
  for (const entry of entries) {
    const key = entry.file.toLowerCase();
    if (!changed.has(key)) changed.set(key, []);
    changed.get(key).push(entry);
  }
  const pairs = [...changed.values()].filter((group) => group.some((entry) => entry.status === 'D')
    && group.some((entry) => entry.status === 'A'));
  if (!pairs.length) return { candidates };
  // 完整索引的唯一性不能从 changed-set 推断：未变更的第三个别名同样会使恢复产生歧义。
  const indexed = new Map();
  const metadata = git(root, ['ls-files', '--stage', '-z'], { encoding: 'buffer' });
  for (const token of splitNulBuffer(metadata)) {
    const separator = token.indexOf(9);
    const header = token.subarray(0, separator).toString('ascii').match(/^(\d{6}) ([0-9a-f]{40,64}) ([0-3])$/);
    if (separator < 0 || !header) throw new Error('Git 完整 index 元数据格式无效，拒绝审计。');
    const file = decodeGitPathToken(token.subarray(separator + 1));
    const key = file.toLowerCase();
    if (!indexed.has(key)) indexed.set(key, []);
    indexed.get(key).push({ file, mode: header[1], oid: header[2], stage: header[3] });
  }
  for (const group of pairs) {
    const deleted = group.find((entry) => entry.status === 'D');
    const added = group.find((entry) => entry.status === 'A');
    const current = indexed.get(added.file.toLowerCase()) || [];
    if (group.length !== 2 || deleted.file === added.file || deleted.mode !== '000000' || !/^100(?:644|755)$/.test(deleted.oldMode)
      || /^0+$/.test(deleted.oldOid) || !/^0+$/.test(deleted.oid)
      || added.oldMode !== '000000' || !/^0+$/.test(added.oldOid) || !/^100(?:644|755)$/.test(added.mode)
      || /^0+$/.test(added.oid) || current.length !== 1 || current[0].file !== added.file
      || current[0].stage !== '0' || current[0].mode !== added.mode || current[0].oid !== added.oid) {
      throw new Error('大小写替换的 D/A 与完整 index 身份不唯一或不一致，拒绝审计。');
    }
    candidates.set(deleted.file, added);
  }
  return { candidates, metadata };
}

function readIgnoreRules(root, files) {
  const rules = new Map();
  if (!files.length) return rules;
  let output;
  try {
    // stdin 避免批量生成物超出 Windows 命令行长度限制。
    output = execFileSync('git', ['check-ignore', '--no-index', '--verbose', '-z', '--stdin'], {
      cwd: root, encoding: null, input: Buffer.from(`${files.join('\0')}\0`, 'utf8'),
      maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
  } catch (error) {
    if (error.status !== 1) throw new Error('读取缓存撤管理有效 ignore 规则失败，拒绝审计。', { cause: error });
    output = error.stdout;
  }
  const tokens = splitNulBuffer(output);
  if (tokens.length % 4 !== 0) throw new Error('Git ignore NUL 元数据不完整，拒绝审计。');
  const requested = new Set(files);
  for (let index = 0; index < tokens.length; index += 4) {
    const rule = tokens.slice(index, index + 3).map(decodeGitPathToken);
    const file = decodeGitPathToken(tokens[index + 3]);
    if (!requested.has(file) || rules.has(file)) throw new Error('Git ignore 返回非预期路径，拒绝审计。');
    if (rule[2] && !rule[2].startsWith('!')) rules.set(file, rule);
  }
  return rules;
}

function fileIdentity(stat) {
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mode: stat.mode, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}

function sameStrings(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

module.exports = {
  assertStagedScopeUnchanged,
  captureStagedScope,
  getStagedFiles,
};
