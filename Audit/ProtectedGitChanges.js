'use strict';

// @aiep protected-git-stat-diff-guard-plan#feature/protected-stat-diff

const {
  assertGitPathsRepresentable,
  collectUnstagedChangedPaths,
  git,
  readPathspecBatches,
  splitNul,
} = require('./GitUtils.js');
const { normalizePath } = require('./FileUtils.js');

const DIFF_CANDIDATE_FLAGS = ['--no-renames', '--no-ext-diff', '--no-textconv'];

function collectProtectedGitChanges(repoRoot, options = {}) {
  const {
    hostRel,
    isProtectedPath,
  } = options;
  if (typeof hostRel !== 'string' || !hostRel || typeof isProtectedPath !== 'function') {
    throw new TypeError('受保护 Git 差异查询需要宿主路径和保护路径判定函数。');
  }

  const staged = readPaths(repoRoot, [
    'diff', '--cached', '--name-only', '-z', ...DIFF_CANDIDATE_FLAGS,
  ], 'Git staged 路径列表');
  const unstagedCandidates = readPaths(repoRoot, [
    'diff', '--name-only', '-z', ...DIFF_CANDIDATE_FLAGS,
  ], 'Git unstaged 路径列表');
  const untrackedHost = readPaths(repoRoot, [
    '--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', hostRel,
  ], 'Git 宿主未跟踪路径列表');

  const relevantUnstaged = unstagedCandidates.filter(isProtectedPath);
  const unstaged = confirmUnstagedPaths(repoRoot, relevantUnstaged);

  return {
    staged: normalizeUniquePaths(staged),
    unstaged: normalizeUniquePaths(unstaged),
    untracked: normalizeUniquePaths(untrackedHost),
    unstagedCandidates,
  };
}

function collectRelatedGovernanceChanges(repoRoot, options = {}) {
  const {
    gitChanges,
    relatedPaths = [],
    isProtectedPath = () => false,
  } = options;
  if (!gitChanges || typeof isProtectedPath !== 'function') {
    throw new TypeError('纯治理差异查询需要既有 Git 变更集和保护路径判定函数。');
  }

  const related = new Set([...relatedPaths].filter((file) => !isProtectedPath(file)));
  const unstaged = new Set(gitChanges.unstaged);
  const untracked = new Set(gitChanges.untracked);
  if (related.size === 0) return { unstaged, untracked };

  const relatedUnstaged = confirmUnstagedPaths(
    repoRoot,
    gitChanges.unstagedCandidates.filter((file) => related.has(file)),
  );
  const stagedRelated = gitChanges.staged.filter((file) => related.has(file));
  const relatedUntracked = stagedRelated.length > 0
    ? readPathspecBatches(repoRoot, [
      'ls-files', '--others', '--exclude-standard', '-z',
    ], stagedRelated, splitNul, 'Git staged 基线残留列表')
    : [];

  for (const file of normalizeUniquePaths(relatedUnstaged)) unstaged.add(file);
  for (const file of normalizeUniquePaths([...relatedUntracked])) untracked.add(file);
  return { unstaged, untracked };
}

function confirmUnstagedPaths(repoRoot, candidates) {
  if (candidates.length === 0) return [];
  const changed = collectUnstagedChangedPaths(repoRoot, candidates);
  return candidates.filter((file) => changed.has(file));
}

function readPaths(repoRoot, args, scope) {
  const paths = splitNul(git(repoRoot, args, { encoding: 'buffer' }));
  assertGitPathsRepresentable(paths.map((file) => ({ path: file })), scope);
  return [...new Set(paths)];
}

function normalizeUniquePaths(paths) {
  return [...new Set(paths.map((file) => normalizePath(String(file || '')).replace(/^\.\//u, '')))];
}

module.exports = { collectProtectedGitChanges, collectRelatedGovernanceChanges };
