// @aiep git-hooks-worktree-resolution-plan#feature/hooks-resolution
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

function git(repoRoot, args, allowMissing = false) {
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0 && !(allowMissing && result.status === 1)) {
    throw new Error(`Git 路径查询失败: ${(result.stderr || '').trim() || args.join(' ')}`);
  }
  return result.status === 1 ? null : result.stdout.trim();
}

function resolveGitHookPaths(repoRoot) {
  if (!fs.existsSync(path.join(repoRoot, '.git'))) throw new Error('需要 Git 仓库根目录');
  const commonDir = git(repoRoot, ['rev-parse', '--git-common-dir']);
  if (!commonDir) throw new Error('Git 公共目录为空');
  const hooksDir = path.resolve(repoRoot, commonDir, 'hooks');
  const hooksPath = git(repoRoot, ['config', '--get', 'core.hooksPath'], true);
  const configured = git(repoRoot, ['rev-parse', '--git-path', 'hooks/pre-commit']);
  if (!configured) throw new Error('Git 生效钩子路径为空');
  const normalize = (value) => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);
  return { hooksDir, hooksPath, takenOver: normalize(path.resolve(repoRoot, configured)) !== normalize(path.join(hooksDir, 'pre-commit')) };
}

module.exports = { resolveGitHookPaths };
