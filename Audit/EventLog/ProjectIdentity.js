// @aiep unified-local-event-log-plan#feature/event-store
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function resolveProjectRoot(startDir, options = {}) {
  const platform = options.platform || process.platform;
  const flavor = platform === 'win32' ? path.win32 : path.posix;
  const unresolved = flavor.resolve(String(startDir || '.'));
  let initial = unresolved;
  try {
    initial = fs.realpathSync.native(unresolved);
  } catch {
    // 不存在的路径仍按纯路径规则生成稳定身份，便于预览和测试。
  }
  let current = initial;
  while (true) {
    if (fs.existsSync(flavor.join(current, '.git'))) return current;
    const parent = flavor.dirname(current);
    if (parent === current) return initial;
    current = parent;
  }
}

function normalizeProjectRoot(repoRoot, options = {}) {
  const platform = options.platform || process.platform;
  const flavor = platform === 'win32' ? path.win32 : path.posix;
  let normalized = flavor.resolve(String(repoRoot || '.')).replace(/\\/g, '/');
  if (platform === 'win32') normalized = normalized.toLowerCase();
  if (normalized.length > 1 && !/^[a-z]:\/$/i.test(normalized)) normalized = normalized.replace(/\/+$/, '');
  return normalized;
}

function safeProjectName(normalizedRoot) {
  const rawName = path.posix.basename(normalizedRoot) || 'project';
  const name = rawName.normalize('NFKC').replace(/[\u0000-\u001f<>:"/\\|?*]/g, '-').trim();
  return (name || 'project').slice(0, 80);
}

function projectSlug(name) {
  const slug = name
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 64);
  return slug || 'project';
}

function createProjectIdentity(repoRoot, options = {}) {
  const normalizedRoot = normalizeProjectRoot(resolveProjectRoot(repoRoot, options), options);
  const name = safeProjectName(normalizedRoot);
  const key = crypto.createHash('sha256').update(normalizedRoot).digest('hex').slice(0, 16);
  return {
    id: `${projectSlug(name)}-${key}`.slice(0, 96),
    name,
  };
}

module.exports = {
  createProjectIdentity,
  normalizeProjectRoot,
  resolveProjectRoot,
};
