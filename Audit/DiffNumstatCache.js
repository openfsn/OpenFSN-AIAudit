// @aiep ts-native-test-mapping-and-delete-perf-plan#feature/large-delete-and-doc-anchor-perf
/**
 * 职责：提供单次审计上下文级 Git numstat 批量索引、单侧 diff 文本缓存与统一/合并 hunk 新增行提取。
 * 边界：只缓存 diff 文本与 numstat 行统计，严禁缓存 SecurityRawSnapshot 原字节或 TOCTOU areStable 判定。
 */
const { normalizePath } = require('./FileUtils.js');
const { git, splitNul } = require('./GitUtils.js');

function createDiffNumstatState({ root, gitRepo, allowNumstatShortcut = true }) {
  return {
    root,
    gitRepo: Boolean(gitRepo),
    allowNumstatShortcut: Boolean(allowNumstatShortcut),
    numstatIndex: null,
    changedTextCache: new Map(),
    diffSideCache: new Map(),
  };
}

function ensureNumstatIndex(diffState) {
  if (diffState.numstatIndex !== null) return diffState.numstatIndex;
  if (!diffState.gitRepo || !diffState.allowNumstatShortcut) {
    diffState.numstatIndex = { available: false, worktree: new Map(), cached: new Map() };
    return diffState.numstatIndex;
  }
  const worktree = collectNumstatAddedMap(diffState.root, false);
  const cached = collectNumstatAddedMap(diffState.root, true);
  diffState.numstatIndex = { available: true, worktree, cached };
  return diffState.numstatIndex;
}

function collectNumstatAddedMap(root, cached) {
  // 必须使用 --no-renames：单文件 git diff -- <newPath> 会将重命名新路径全量视为新增行，
  // 若不禁用 rename 检测，100% 重命名在 numstat 中显示 added=0 会导致安全/关键词漏检。
  const args = [
    'diff',
    ...(cached ? ['--cached'] : []),
    '--numstat',
    '-z',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
  ];
  const output = git(root, args, { encoding: 'buffer' });
  return parseNumstatAddedMap(output);
}

function parseNumstatAddedMap(output) {
  const tokens = splitNul(output);
  const map = new Map();
  for (let index = 0; index < tokens.length;) {
    const entry = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/u.exec(tokens[index++]);
    if (!entry) throw new Error('Git numstat -z 输出格式无效。');
    const added = entry[1];
    const file = entry[3];
    if (!file) {
      const oldPath = tokens[index++];
      const newPath = tokens[index++];
      if (oldPath === undefined || newPath === undefined) {
        throw new Error('Git numstat -z 重命名路径不完整。');
      }
      // 防御分支：即便上游未生效 --no-renames 出现双路径条目，对新路径保守标记 '-' 以避免跳过扫描。
      recordNumstatAdded(map, normalizePath(oldPath), '0');
      recordNumstatAdded(map, normalizePath(newPath), added === '0' ? '-' : added);
      continue;
    }
    recordNumstatAdded(map, normalizePath(file), added);
  }
  return map;
}

function recordNumstatAdded(map, filePath, addedValue) {
  if (!filePath) return;
  const prev = map.get(filePath);
  if (prev === undefined) {
    map.set(filePath, addedValue);
    return;
  }
  // 同一路径重复条目（如未合并冲突 UU）合并：仅当全部记录均为纯文本 '0' 时才保留 '0'。
  map.set(filePath, prev === '0' && addedValue === '0' ? '0' : '-');
}

function hasAddedLinesForState(file, diffState) {
  if (!file || typeof file.path !== 'string' || !file.path) return false;
  if (file.status === '??') return true;
  const index = ensureNumstatIndex(diffState);
  if (!index.available) return true;
  const filePath = normalizePath(file.path);
  const worktreeAdded = index.worktree.get(filePath);
  const cachedAdded = index.cached.get(filePath);
  if (worktreeAdded === undefined && cachedAdded === undefined) {
    return true;
  }
  if (worktreeAdded !== undefined && worktreeAdded !== '0') return true;
  if (cachedAdded !== undefined && cachedAdded !== '0') return true;
  return false;
}

function getRawSideDiff(diffState, side, filePath) {
  const normalized = normalizePath(filePath);
  const cacheKey = `${side}\0${normalized}`;
  if (diffState.diffSideCache.has(cacheKey)) {
    return diffState.diffSideCache.get(cacheKey);
  }
  const index = ensureNumstatIndex(diffState);
  if (index.available) {
    const added = side === 'cached' ? index.cached.get(normalized) : index.worktree.get(normalized);
    const otherAdded = side === 'cached' ? index.worktree.get(normalized) : index.cached.get(normalized);
    // 该侧明确无新增（added === '0'），或对侧明确存在于 numstat 而本侧不存在时，本侧无新增 diff。
    if (added === '0' || (added === undefined && otherAdded !== undefined)) {
      diffState.diffSideCache.set(cacheKey, '');
      return '';
    }
  }
  const args = side === 'cached'
    ? ['--literal-pathspecs', 'diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '--', normalized]
    : ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--', normalized];
  const diff = git(diffState.root, args);
  diffState.diffSideCache.set(cacheKey, diff);
  return diff;
}

function extractAddedDiffLines(diff) {
  if (!diff) return '';
  const added = [];
  let hunk = null;
  let combinedCols = 0;
  for (const line of String(diff).split(/\r?\n/u)) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
    if (header) {
      combinedCols = 0;
      const oldCount = header[2] === undefined ? 1 : Number(header[2]);
      const newCount = header[4] === undefined ? 1 : Number(header[4]);
      hunk = (oldCount > 0 || newCount > 0) ? { oldCount, newCount, oldSeen: 0, newSeen: 0 } : null;
      continue;
    }
    const combinedHeader = /^(@{3,}) /u.exec(line);
    if (combinedHeader) {
      hunk = null;
      combinedCols = combinedHeader[1].length - 1;
      continue;
    }
    if (combinedCols > 0) {
      // 仅在下一个 diff 文件头退出合并冲突 hunk，避免两父均新增 `+ ...` 渲染为 `+++ ...` 时误退出。
      if (line.startsWith('diff --git ') || line.startsWith('diff --cc ') || line.startsWith('diff --combined ')) {
        combinedCols = 0;
        continue;
      }
      if (line === '\\ No newline at end of file') continue;
      const prefix = line.slice(0, combinedCols);
      if (prefix.includes('+') && /^[ +-]+$/u.test(prefix)) {
        added.push(line.slice(combinedCols));
      }
      continue;
    }
    if (!hunk) continue;
    if (line === '\\ No newline at end of file') continue;
    if (line.startsWith('+')) {
      if (hunk.newSeen < hunk.newCount) {
        added.push(line.slice(1));
        hunk.newSeen += 1;
        if (hunk.oldSeen >= hunk.oldCount && hunk.newSeen >= hunk.newCount) hunk = null;
        continue;
      }
    } else if (line.startsWith('-')) {
      if (hunk.oldSeen < hunk.oldCount) {
        hunk.oldSeen += 1;
        if (hunk.oldSeen >= hunk.oldCount && hunk.newSeen >= hunk.newCount) hunk = null;
        continue;
      }
    } else if (line.startsWith(' ')) {
      if (hunk.oldSeen < hunk.oldCount && hunk.newSeen < hunk.newCount) {
        hunk.oldSeen += 1;
        hunk.newSeen += 1;
        if (hunk.oldSeen >= hunk.oldCount && hunk.newSeen >= hunk.newCount) hunk = null;
        continue;
      }
    }
    hunk = null;
  }
  return added.join('\n');
}

module.exports = {
  collectNumstatAddedMap,
  createDiffNumstatState,
  ensureNumstatIndex,
  extractAddedDiffLines,
  getRawSideDiff,
  hasAddedLinesForState,
  parseNumstatAddedMap,
  recordNumstatAdded,
};
