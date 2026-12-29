#!/usr/bin/env node
/**
 * @aiep aiep-implementation-plan#feature/pr17-core
 * CLI：校验 run manifest 与 Proof 链（entryHash 链、manifest 交叉字段、executionHash 重算）。
 *
 * Usage:
 *   node Scripts/AuditScript/Audit/TrustLoop/VerifyTrustArtifactsCli.js --manifest <path> [--repo-root <dir>]
 *   node ... --skip-execution-hash
 */

const {
  parseVerifyTrustArtifactsArgs,
  printVerifyTrustArtifactsResult,
  verifyTrustArtifactsCommand,
} = require('./VerifyTrustArtifactsCommand.js');

function main() {
  const parsed = parseVerifyTrustArtifactsArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(parsed.error);
    console.error('Usage: VerifyTrustArtifactsCli.js --manifest <run-manifest-o__*.json> [--repo-root <dir>] [--latest] [--skip-execution-hash]');
    process.exit(2);
  }
  const result = verifyTrustArtifactsCommand({
    command: 'verify:trust-loop',
    repoRoot: parsed.repoRoot,
    manifestPath: parsed.manifestPath,
    useLatest: parsed.useLatest,
    skipExecutionHash: parsed.skipExecutionHash,
    requireManifest: false,
  });
  printVerifyTrustArtifactsResult(result, { json: parsed.json });
  process.exit(result.exitCode);
}

if (require.main === module) {
  main();
}

module.exports = require('./VerifyTrustArtifactsCommand.js');
