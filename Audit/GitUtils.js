// @aiep m1-workspace-skeleton-plan#feature/cli-audit-all-flag
const fs = require('fs');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const MAX_PATHSPEC_ARGUMENT_CHARS = 6000;
const MAX_STREAM_CHUNK_BYTES = 1024 * 1024;

/**
 * 将工作区路径解析为 HEAD 树中存在的路径（大小写/重命名过渡期：HEAD 仍为 tests/ 时，请求 Tests/ 可回落）。
 * @param {string} root
 * @param {string} filePath
 * @returns {string}
 */
function resolveHeadObjectPath(root, filePath) {
  const n = normalizeGitPath(filePath);
  if (!n) return n;
  try {
    git(root, ['cat-file', '-e', `HEAD:${n}`]);
    return n;
  } catch (error) {
    if (isPotentialMissingHeadError(error)) {
      try {
        git(root, ['rev-parse', '--verify', 'HEAD']);
      } catch (verifyError) {
        if (isExplicitUnbornHeadError(verifyError)) return n;
        throw verifyError;
      }
      throw error;
    } else if (!isMissingHeadPathError(error)) {
      throw error;
    }

    const tree = git(root, ['ls-tree', '-r', '--name-only', '-z', 'HEAD'], { encoding: 'buffer' });
    const paths = splitNul(tree);
    assertGitPathsRepresentable(paths.map((file) => ({ path: file })), 'Git HEAD tree');
    const exact = paths.find((file) => normalizeGitPath(file).toLowerCase() === n.toLowerCase());
    if (exact) return normalizeGitPath(exact);
    const loose = (value) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
    const nLoose = loose(n);
    for (const file of paths) {
      const candidate = normalizeGitPath(file);
      if (candidate && loose(candidate) === nLoose) return candidate;
    }
    return n;
  }
}

function isMissingHeadPathError(error) {
  return /fatal:\s*path ['"].*['"] (?:does not exist in ['"]HEAD['"]|exists on disk, but not in ['"]HEAD['"])/i.test(gitErrorText(error));
}

function isPotentialMissingHeadError(error) {
  const detail = gitErrorText(error);
  return /fatal:\s*needed a single revision/i.test(detail)
    || /fatal:\s*invalid object name ['"]HEAD(?::[^'"]*)?['"]/i.test(detail)
    || /fatal:\s*not a valid object name HEAD(?::[^\r\n]*)?(?:\s|$)/i.test(detail)
    || /fatal:\s*ambiguous argument ['"]HEAD(?:[:'" ]|$).*unknown revision/i.test(detail);
}

function isExplicitUnbornHeadError(error) {
  const detail = gitErrorText(error);
  return /fatal:\s*needed a single revision/i.test(detail)
    || /fatal:\s*invalid object name ['"]HEAD['"]/i.test(detail)
    || /fatal:\s*not a valid object name HEAD(?:\s|$)/i.test(detail)
    || /fatal:\s*ambiguous argument ['"]HEAD['"].*unknown revision/i.test(detail);
}

function gitErrorText(error) {
  const stderr = error && error.stderr;
  return `${Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr || '')}\n${error?.message || ''}`;
}

function normalizeGitPath(file) {
  return String(file || '');
}

function assertGitPathsRepresentable(files, scope = 'Git 路径') {
  if (process.platform !== 'win32') return;
  const unsupported = [...new Set((Array.isArray(files) ? files : [])
    .flatMap((item) => [item?.path, item?.oldPath])
    .filter((value) => typeof value === 'string' && value.includes('\\')))];
  if (unsupported.length > 0) {
    throw new Error(`${scope} 包含 Windows 无法表达的字面反斜杠路径，拒绝继续：${unsupported.join(', ')}`);
  }
}

function splitNul(output) {
  const data = Buffer.isBuffer(output) ? output : Buffer.from(String(output || ''), 'utf8');
  const tokens = [];
  let start = 0;
  for (let index = 0; index < data.length; index += 1) {
    if (data[index] !== 0) continue;
    if (index > start) tokens.push(decodeGitPathToken(data.subarray(start, index)));
    start = index + 1;
  }
  if (start < data.length) tokens.push(decodeGitPathToken(data.subarray(start)));
  return tokens;
}

function decodeGitPathToken(token) {
  const raw = Buffer.isBuffer(token) ? token : Buffer.from(String(token || ''), 'utf8');
  const decoded = raw.toString('utf8');
  if (!Buffer.from(decoded, 'utf8').equals(raw)) {
    throw new Error('Git -z 路径 token 不是有效 UTF-8，拒绝审计。');
  }
  return decoded;
}

function formatGitCommand(args) {
  return ['git', '-c', 'core.quotepath=false', '-c', 'diff.autoRefreshIndex=false', ...args].map(String).join(' ');
}

function wrapGitError(args, error) {
  const stderr = error && error.stderr;
  const detail = (Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr || '')).trim()
    || String(error?.message || error || '未知错误');
  const wrapped = new Error(`Git 命令失败：${formatGitCommand(args)}；${detail}`, { cause: error });
  if (error?.code !== undefined) wrapped.code = error.code;
  if (error?.status !== undefined) wrapped.status = error.status;
  if (error?.stderr !== undefined) wrapped.stderr = error.stderr;
  return wrapped;
}

function git(root, args, options = {}) {
  const encoding = options.encoding === 'buffer' ? null : (options.encoding || 'utf8');
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', '-c', 'diff.autoRefreshIndex=false', ...args], {
      cwd: root,
      encoding,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    throw wrapGitError(args, error);
  }
}

function gitOrEmpty(root, args) {
  try {
    return git(root, args);
  } catch (error) {
    if (isMissingHeadPathError(error) || isExplicitUnbornHeadError(error)) return '';
    throw error;
  }
}

function isGitRepo(root) {
  try {
    git(root, ['rev-parse', '--show-toplevel']);
    return true;
  } catch (error) {
    if (/fatal:\s*not a git repository\b/i.test(gitErrorText(error))) return false;
    throw error;
  }
}

function getChangedFiles(root) {
  const unstaged = parseNameStatus(git(root, ['diff', '--name-status', '-z'], { encoding: 'buffer' }));
  const staged = parseNameStatus(git(root, ['diff', '--cached', '--name-status', '-z'], { encoding: 'buffer' }));
  assertGitPathsRepresentable([...unstaged, ...staged], 'Git changed-set path list');

  // 多个 M 共用批量复核；单个 M 保留原查询，避免小编辑增加 Git 启动成本。
  const confirmedPaths = unstaged.filter((file) => file.status === 'M').length > 1
    ? new Set([
      ...parseNumstatPaths(git(root, ['diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv'], { encoding: 'buffer' })),
      ...parseModeChangePaths(git(root, ['diff', '--raw', '-z', '--no-ext-diff', '--no-textconv'], { encoding: 'buffer' })),
    ])
    : null;

  // 禁止刷新 index 时 name-status 会因 stat 失鲜误报 M；只保留真实内容或 mode 变更。
  const tracked = [
    ...unstaged.filter((file) => file.status !== 'M' || (confirmedPaths
      ? confirmedPaths.has(file.path)
      : git(root, [
        '--literal-pathspecs', 'diff', '--numstat', '--summary', '--no-ext-diff', '--no-textconv', '--', file.path,
      ]).length > 0)),
    ...staged,
  ];

  const untrackedPaths = splitNul(git(root, ['ls-files', '--others', '--exclude-standard', '-z'], { encoding: 'buffer' }));
  assertGitPathsRepresentable(untrackedPaths.map((file) => ({ path: file })), 'Git untracked path list');
  const untracked = untrackedPaths
    .map((file) => ({ status: '??', path: normalizeGitPath(file) }));

  const byPath = new Map();
  for (const item of [...tracked, ...untracked]) {
    if (!item.path) continue;
    byPath.set(item.path, item);
  }

  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function collectUnstagedChangedPaths(root, paths) {
  if (!Array.isArray(paths) || paths.some((file) => typeof file !== 'string' || !file)) {
    throw new TypeError('Git 工作树差异查询需要路径字符串数组。');
  }
  const candidates = [...new Set(paths)];
  assertGitPathsRepresentable(candidates.map((file) => ({ path: file })), 'Git 工作树差异候选');
  if (candidates.length === 0) return new Set();

  // 仅内容 numstat 与 raw mode/type 记录构成真实差异，避免 stat-only M 被当作变化。
  const diffFlags = ['--no-renames', '--no-ext-diff', '--no-textconv'];
  const contentChanges = readPathspecBatches(root, [
    'diff', '--numstat', '-z', ...diffFlags,
  ], candidates, parseNumstatPaths, 'Git 工作树内容差异');
  const modeChanges = readPathspecBatches(root, [
    'diff', '--raw', '-z', ...diffFlags,
  ], candidates, parseModeChangePaths, 'Git 工作树模式差异');
  const changed = new Set([...contentChanges, ...modeChanges]);
  const requested = new Set(candidates);
  const unexpected = [...changed].filter((file) => !requested.has(file));
  if (unexpected.length > 0) {
    throw new Error(`Git 工作树差异查询返回候选范围外路径，拒绝审计：${unexpected.join(', ')}`);
  }
  return changed;
}

function readPathspecBatches(root, args, paths, parsePaths, scope) {
  if (!Array.isArray(args) || !Array.isArray(paths) || typeof parsePaths !== 'function') {
    throw new TypeError('Git pathspec 批量查询参数无效。');
  }
  if (paths.some((file) => typeof file !== 'string' || !file)) {
    throw new TypeError('Git pathspec 批量查询需要路径字符串。');
  }
  const requested = [...new Set(paths)];
  if (requested.length === 0) return new Set();
  assertGitPathsRepresentable(requested.map((file) => ({ path: file })), scope);

  const changed = new Set();
  const literalArgs = ['--literal-pathspecs', ...args.filter((arg) => arg !== '--literal-pathspecs')];
  for (const batch of splitPathBatches(requested)) {
    const output = git(root, [...literalArgs, '--', ...batch], { encoding: 'buffer' });
    const parsed = parsePaths(output);
    const parsedPaths = parsed instanceof Set ? [...parsed] : parsed;
    if (!Array.isArray(parsedPaths) || parsedPaths.some((file) => typeof file !== 'string' || !file)) {
      throw new Error(`${scope} Git 输出解析结果无效。`);
    }
    assertGitPathsRepresentable(parsedPaths.map((file) => ({ path: file })), scope);
    for (const file of parsedPaths) changed.add(file);
  }
  return changed;
}

function splitPathBatches(paths) {
  const batches = [];
  let batch = [];
  let size = 0;
  for (const file of paths) {
    const length = file.length + 1;
    if (batch.length > 0 && size + length > MAX_PATHSPEC_ARGUMENT_CHARS) {
      batches.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(file);
    size += length;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

function parseNumstatPaths(output) {
  const tokens = splitNul(output);
  const paths = new Set();
  for (let index = 0; index < tokens.length;) {
    const entry = /^(?:\d+|-)\t(?:\d+|-)\t([\s\S]*)$/.exec(tokens[index++]);
    if (!entry) throw new Error('Git numstat -z 输出格式无效。');
    let file = entry[1];
    if (!file) {
      const oldPath = tokens[index++];
      file = tokens[index++];
      if (oldPath === undefined || file === undefined) throw new Error('Git numstat -z 重命名路径不完整。');
    }
    paths.add(file);
  }
  return paths;
}

function parseModeChangePaths(output) {
  const tokens = splitNul(output);
  const paths = new Set();
  for (let index = 0; index < tokens.length;) {
    const entry = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z][0-9]*)$/.exec(tokens[index++]);
    if (!entry) throw new Error('Git raw -z 输出格式无效。');
    let file = tokens[index++];
    if (entry[3].startsWith('R') || entry[3].startsWith('C')) {
      if (file === undefined) throw new Error('Git raw -z 原路径不完整。');
      file = tokens[index++];
    }
    if (file === undefined) throw new Error('Git raw -z 路径不完整。');
    if (entry[1] !== entry[2]) paths.add(file);
  }
  return paths;
}

// --audit-all：枚举仓库内全部受管文件（tracked + untracked-未忽略），
// 用于不依赖 git diff 的全量审计。tracked 文件状态置为 'M'（视作当前内容），
// untracked 沿用 '??'，与 getChangedFiles 的语义保持一致。
function getAllTrackedFiles(root) {
  const trackedPaths = splitNul(git(root, ['ls-files', '-z'], { encoding: 'buffer' }));
  const untrackedPaths = splitNul(git(root, ['ls-files', '--others', '--exclude-standard', '-z'], { encoding: 'buffer' }));
  assertGitPathsRepresentable(trackedPaths.map((file) => ({ path: file })), 'Git tracked path list');
  assertGitPathsRepresentable(untrackedPaths.map((file) => ({ path: file })), 'Git untracked path list');
  const tracked = trackedPaths
    .map((file) => ({ status: 'M', path: normalizeGitPath(file) }));
  const untracked = untrackedPaths
    .map((file) => ({ status: '??', path: normalizeGitPath(file) }));
  const byPath = new Map();
  for (const item of [...tracked, ...untracked]) {
    if (!item.path) continue;
    byPath.set(item.path, item);
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function parseNameStatus(output) {
  const tokens = splitNul(output);
  const entries = [];
  for (let index = 0; index < tokens.length;) {
    const status = tokens[index++];
    if (!status) continue;
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = tokens[index++];
      const file = tokens[index++];
      if (file === undefined) throw new Error(`Git name-status -z 输出不完整：${status}`);
      entries.push({ status, path: normalizeGitPath(file), oldPath: normalizeGitPath(oldPath) });
      continue;
    }
    const file = tokens[index++];
    if (file === undefined) throw new Error(`Git name-status -z 输出不完整：${status}`);
    entries.push({ status, path: normalizeGitPath(file) });
  }
  return entries;
}

function sameLstatAndFstatIdentity(lstatResult, fstatResult) {
  if (!fstatResult.isFile() || fstatResult.isSymbolicLink()) return false;
  if (fstatResult.ino !== lstatResult.ino || fstatResult.size !== lstatResult.size) return false;
  // Windows 下 Node.js 的 lstatSync 常返回 dev=0，而 fstatSync 返回卷序列号；此时仍校验 ino 与 size 一致性。
  if (process.platform === 'win32' && (lstatResult.dev === 0 || lstatResult.dev === 0n)) {
    return true;
  }
  return fstatResult.dev === lstatResult.dev;
}

/**
 * 分块流式校验并计算常规文件哈希，避免整文件读入或 git cat-file blob 触发 64 MiB ENOBUFS。
 * @param {string} absolutePath
 * @param {{ gitBlobAlgorithm?: 'sha1'|'sha256', includeSha256?: boolean, bigintStat?: boolean, chunkSize?: number }} [options]
 * @returns {{ beforeLstat: fs.Stats|fs.BigIntStats, afterLstat: fs.Stats|fs.BigIntStats, totalBytes: bigint, gitBlobOid: string|null, sha256: string|null }}
 */
function hashRegularFileStream(absolutePath, options = {}) {
  const {
    gitBlobAlgorithm = '',
    includeSha256 = false,
    bigintStat = false,
    chunkSize = MAX_STREAM_CHUNK_BYTES,
  } = options;
  if (gitBlobAlgorithm && gitBlobAlgorithm !== 'sha1' && gitBlobAlgorithm !== 'sha256') {
    throw new TypeError(`不支持的 Git blob 哈希算法：${gitBlobAlgorithm}`);
  }
  if (!Number.isInteger(chunkSize) || chunkSize <= 0 || chunkSize > MAX_STREAM_CHUNK_BYTES) {
    throw new RangeError(`流式分块大小必须在 1 至 ${MAX_STREAM_CHUNK_BYTES} 字节之间：${chunkSize}`);
  }

  const statOptions = bigintStat ? { bigint: true } : undefined;
  const beforeLstat = fs.lstatSync(absolutePath, statOptions);
  if (!beforeLstat.isFile() || beforeLstat.isSymbolicLink()) {
    throw new Error(`路径不是常规文件或包含符号链接：${absolutePath}`);
  }

  const blobHash = gitBlobAlgorithm ? crypto.createHash(gitBlobAlgorithm) : null;
  const rawHash = includeSha256 ? crypto.createHash('sha256') : null;
  let totalBytes = 0n;
  const fd = fs.openSync(absolutePath, 'r');
  try {
    const startFstat = fs.fstatSync(fd, statOptions);
    if (!sameLstatAndFstatIdentity(beforeLstat, startFstat)) {
      throw new Error(`打开文件期间文件身份或大小变化：${absolutePath}`);
    }
    const expectedBytes = BigInt(startFstat.size);
    if (blobHash) blobHash.update(`blob ${expectedBytes.toString()}\0`, 'utf8');

    const bufferSize = expectedBytes > 0n
      ? Number(expectedBytes < BigInt(chunkSize) ? expectedBytes : BigInt(chunkSize))
      : 0;
    if (bufferSize > 0) {
      const buffer = Buffer.allocUnsafe(bufferSize);
      while (true) {
        const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        const slice = buffer.subarray(0, bytesRead);
        if (blobHash) blobHash.update(slice);
        if (rawHash) rawHash.update(slice);
        totalBytes += BigInt(bytesRead);
      }
    }

    const endFstat = fs.fstatSync(fd, statOptions);
    if (totalBytes !== expectedBytes
      || endFstat.dev !== startFstat.dev || endFstat.ino !== startFstat.ino || endFstat.size !== startFstat.size) {
      throw new Error(`流式读取期间文件大小或描述符身份变化：${absolutePath}`);
    }
  } finally {
    fs.closeSync(fd);
  }

  const afterLstat = fs.lstatSync(absolutePath, statOptions);
  if (!afterLstat.isFile() || afterLstat.isSymbolicLink()
    || afterLstat.dev !== beforeLstat.dev || afterLstat.ino !== beforeLstat.ino || afterLstat.size !== beforeLstat.size) {
    throw new Error(`流式读取完成后路径身份变化：${absolutePath}`);
  }

  return {
    beforeLstat,
    afterLstat,
    totalBytes,
    gitBlobOid: blobHash ? blobHash.digest('hex') : null,
    sha256: rawHash ? rawHash.digest('hex') : null,
  };
}

module.exports = {
  assertGitPathsRepresentable,
  collectUnstagedChangedPaths,
  decodeGitPathToken,
  getAllTrackedFiles,
  getChangedFiles,
  git,
  gitOrEmpty,
  hashRegularFileStream,
  isExplicitUnbornHeadError,
  isGitRepo,
  parseModeChangePaths,
  parseNameStatus,
  parseNumstatPaths,
  readPathspecBatches,
  resolveHeadObjectPath,
  splitNul,
};
