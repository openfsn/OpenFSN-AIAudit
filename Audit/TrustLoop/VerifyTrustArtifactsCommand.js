/**
 * @aiep aiaudit-cli-verify-trust-artifacts-plan#feature/verify-command
 * @aiep aiaudit-cli-verify-trust-artifacts-plan#feature/verify-module-api
 * @aiep aiaudit-cli-verify-trust-artifacts-plan#feature/no-manifest-fails
 * Trust Loop proof/manifest 只读验证命令实现：供 `aiaudit verify` 与旧 CLI 脚本共用。
 */

const path = require('path');
const fs = require('fs');
const { verifyTrustLoopRun } = require('./VerifyArtifacts.js');
const { resolveArtifactDir } = require('./WriteArtifacts.js');

const USAGE = 'Usage: VerifyTrustArtifactsCli.js --manifest <run-manifest-o__*.json> [--repo-root <dir>] [--latest] [--skip-execution-hash]';

function parseVerifyTrustArtifactsArgs(argv, defaults = {}) {
  let manifestPath = '';
  let repoRoot = defaults.repoRoot || process.cwd();
  let skipExecutionHash = false;
  let useLatest = false;
  let json = false;
  let error = '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--manifest' && argv[i + 1]) {
      manifestPath = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--repo-root' && argv[i + 1]) {
      repoRoot = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--skip-execution-hash') {
      skipExecutionHash = true;
    } else if (argv[i] === '--latest') {
      useLatest = true;
    } else if (argv[i] === '--json') {
      json = true;
    } else if (argv[i].startsWith('-')) {
      error = `未知选项：${argv[i]}`;
      break;
    } else {
      error = `无法识别的参数：${argv[i]}`;
      break;
    }
  }
  return {
    manifestPath,
    repoRoot,
    skipExecutionHash,
    useLatest,
    json,
    error,
  };
}

function verifyTrustArtifactsCommand(opts = {}) {
  const repoRoot = path.resolve(opts.repoRoot || process.cwd());
  const useLatest = Boolean(opts.useLatest);
  const requireManifest = Boolean(opts.requireManifest);
  let manifestPath = opts.manifestPath || '';

  if (!manifestPath && useLatest) {
    manifestPath = findLatestManifest(repoRoot);
  }
  if (!manifestPath) {
    if (useLatest) {
      const message = '未找到 Trust Loop manifest：artifact 目录下没有可验证证据';
      const exitCode = requireManifest ? 1 : 0;
      return {
        exitCode,
        payload: {
          command: opts.command || 'verify:trust-loop',
          ok: !requireManifest,
          status: requireManifest ? 'fail' : 'skip',
          reason: 'no-manifest',
          repoRoot,
          manifestPath: '',
          warnings: [],
          errors: requireManifest ? [message] : [],
        },
      };
    }
    return {
      exitCode: 2,
      payload: {
        command: opts.command || 'verify:trust-loop',
        ok: false,
        status: 'error',
        reason: 'missing-manifest-arg',
        repoRoot,
        manifestPath: '',
        warnings: [],
        errors: [USAGE],
      },
    };
  }
  const result = verifyTrustLoopRun({
    repoRoot,
    manifestPath: path.resolve(manifestPath),
    flags: { skipExecutionHash: Boolean(opts.skipExecutionHash), skipDcfReplay: true },
  });
  return {
    exitCode: result.ok ? 0 : 1,
    payload: {
      command: opts.command || 'verify:trust-loop',
      ok: result.ok,
      status: result.ok ? 'pass' : 'fail',
      reason: result.ok ? '' : 'verification-failed',
      repoRoot,
      manifestPath: path.resolve(manifestPath),
      warnings: result.warnings,
      errors: result.errors,
    },
  };
}

function printVerifyTrustArtifactsResult(result, opts = {}) {
  const stdout = opts.stdout || process.stdout;
  const stderr = opts.stderr || process.stderr;
  const payload = result.payload || {};
  if (opts.json) {
    stdout.write(`${JSON.stringify({ ...payload, exitCode: result.exitCode }, null, 2)}\n`);
    return;
  }
  for (const w of payload.warnings || []) {
    stderr.write(`WARN ${w}\n`);
  }
  if (payload.status === 'skip') {
    stdout.write('SKIP: no Trust Loop manifest found under artifact directory (nothing to verify)\n');
    return;
  }
  if (payload.status === 'error') {
    for (const e of payload.errors || []) stderr.write(`${e}\n`);
    return;
  }
  if (!payload.ok) {
    for (const e of payload.errors || []) stderr.write(`ERR ${e}\n`);
    return;
  }
  stdout.write('OK trust-loop artifacts verified\n');
}

function findLatestManifest(repoRoot) {
  const artifactDir = resolveArtifactDir(repoRoot);
  if (!fs.existsSync(artifactDir)) return '';
  /** @type {{ fullPath: string, mtimeMs: number }[]} */
  const candidates = [];

  try {
    const entries = fs.readdirSync(artifactDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && /^run-manifest-o__.*\.json$/i.test(entry.name)) {
        const fullPath = path.join(artifactDir, entry.name);
        candidates.push({ fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs });
      }
      if (entry.isDirectory()) {
        const nested = path.join(artifactDir, entry.name, 'manifest.json');
        if (fs.existsSync(nested)) {
          candidates.push({ fullPath: nested, mtimeMs: fs.statSync(nested).mtimeMs });
        }
      }
    }
  } catch (_) {
    return '';
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.length > 0 ? candidates[0].fullPath : '';
}

module.exports = {
  findLatestManifest,
  parseVerifyTrustArtifactsArgs,
  printVerifyTrustArtifactsResult,
  verifyTrustArtifactsCommand,
};
