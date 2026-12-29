#!/usr/bin/env node
// @aiep git-hooks-worktree-resolution-plan#feature/hooks-installation

const fs = require('fs');
const path = require('path');
const { resolveGitHookPaths } = require('./Shared/GitHookPaths.js');

const repoRoot = process.cwd();
let hooksDir;

function writeHook(name, content) {
  const target = path.join(hooksDir, name);
  fs.writeFileSync(target, content, 'utf8');
  fs.chmodSync(target, 0o755);
  console.log(`[hooks] installed ${name}`);
}

function main() {
  if (!fs.existsSync(path.join(repoRoot, '.git'))) {
    throw new Error('not a git repository root');
  }
  ({ hooksDir } = resolveGitHookPaths(repoRoot));
  fs.mkdirSync(hooksDir, { recursive: true });

  const preCommit = `#!/bin/sh
node packages/aiaudit/GitHooks/PreCommit.js
`;
  const commitMsg = `#!/bin/sh
node packages/aiaudit/GitHooks/CommitMsg.js "$1"
`;

  writeHook('pre-commit', preCommit);
  writeHook('commit-msg', commitMsg);
}

try {
  main();
} catch (error) {
  console.error(`[hooks] install failed: ${error.message}`);
  process.exit(1);
}
