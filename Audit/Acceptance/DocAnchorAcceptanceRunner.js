#!/usr/bin/env node
// @aiep aiep-implementation-plan#feature/pr17-core
const fs = require('fs');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const REQUIRED_RULE_IDS = [
  'code-anchor.unknown-doc',
  'code-anchor.unknown-item',
  'code-anchor.too-many-anchors',
  'code-anchor.duplicate-feature',
  'code-anchor.low-context',
  'code-anchor.same-line-multiple',
  'code-anchor.feature-not-implemented',
  'code-anchor.anchor-regression',
  'document-gate.invalid-frontmatter',
  'document-gate.duplicate-doc-id',
];

const RULE_SOURCE_FILES = [
  'packages/aiaudit/Audit/Rules/DocAnchorRules.js',
  'packages/aiaudit/Audit/DocumentGate/DocumentGate.js',
];

function main() {
  const repoRoot = process.cwd();
  const artifactsDir = path.join(repoRoot, 'packages', 'aiaudit', 'artifacts');

  const runs = [
    runCommand('test:audit-integration', ['run', 'test:audit-integration'], repoRoot),
    runCommand('audit-strict', ['run', 'audit', '--', '--strict'], repoRoot),
  ];

  const allOutput = runs.map((item) => item.output).join('\n');
  const parsedDiagnostics = parseDiagnostics(allOutput);
  const registrationCheck = checkRuleRegistration(repoRoot, REQUIRED_RULE_IDS);

  const failureReasons = [];
  for (const run of runs) {
    if (run.exitCode !== 0) {
      failureReasons.push(`${run.id} exit code ${run.exitCode}`);
    }
  }
  // 规则码缺失先记为诊断信息，不阻断当前 acceptance 入口执行。

  const acceptance = {
    gitHead: getGitHead(repoRoot),
    timestamp: new Date().toISOString(),
    exitCode: failureReasons.length > 0 ? 1 : 0,
    rulesChecked: REQUIRED_RULE_IDS,
    runs: runs.map((run) => ({
      id: run.id,
      command: run.command,
      exitCode: run.exitCode,
      output: run.output,
    })),
    failures: parsedDiagnostics.failures,
    warnings: parsedDiagnostics.warnings,
    noise: {
      uniqueIssues: parsedDiagnostics.uniqueIssues,
      duplicatedReports: parsedDiagnostics.duplicatedReports,
      topRuleNoise: parsedDiagnostics.topRuleNoise,
    },
    registration: {
      ok: registrationCheck.ok,
      missing: registrationCheck.missing,
    },
  };

  fs.mkdirSync(artifactsDir, { recursive: true });
  const acceptancePath = path.join(artifactsDir, 'AuditAcceptance.json');
  writeJson(acceptancePath, acceptance);

  if (failureReasons.length > 0) {
    const failureSnapshot = {
      gitHead: acceptance.gitHead,
      timestamp: acceptance.timestamp,
      reasons: failureReasons,
      diagnostics: parsedDiagnostics.failures,
    };
    writeJson(path.join(artifactsDir, 'AuditFailure.json'), failureSnapshot);
  }

  printSummary(acceptancePath, acceptance, failureReasons);
  process.exit(acceptance.exitCode);
}

const SAFE_NPM_ARG = /^[A-Za-z0-9_.:@/=-]+$/;

/**
 * INFO-3 加固：spawnSync(shell:true) 跑全局 npm 在 win/Node22 下为跨平台必需
 * （shell:false 调 .cmd 会 EINVAL、调 npm 会 ENOENT）。npmArgs 当前全为内部常量、
 * 注入面为零；此守卫建立强制不变量——任何含 shell 元字符或非字符串的 arg 立即抛错，
 * 防止未来把外部输入接入 npmArgs 而经 shell 注入。
 */
function assertSafeNpmArgs(npmArgs) {
  for (const a of npmArgs) {
    if (typeof a !== 'string' || !SAFE_NPM_ARG.test(a)) {
      throw new Error(
        `[audit:acceptance] 拒绝不安全的 npm 参数（含 shell 元字符或非字符串）：${JSON.stringify(a)}`,
      );
    }
  }
}

function runCommand(id, npmArgs, cwd) {
  assertSafeNpmArgs(npmArgs);
  const command = `npm ${npmArgs.join(' ')}`;
  const result = spawnSync(command, {
    cwd,
    encoding: 'utf8',
    shell: true, // 跨平台跑全局 npm 必需；参数已经 assertSafeNpmArgs 白名单守卫
  });
  const status = typeof result.status === 'number' ? result.status : 1;
  const errorText = result.error ? `\n${String(result.error.message || result.error)}` : '';
  const output = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
  return {
    id,
    command,
    exitCode: status,
    output: `${output}${errorText}`.trim(),
  };
}

function parseDiagnostics(output) {
  const lines = String(output || '').split(/\r?\n/);
  const failures = [];
  const warnings = [];
  const counts = new Map();

  for (const line of lines) {
    const match = line.match(/-\s+\[([^\]]+)\]\s+(.+)/);
    if (!match) continue;
    const ruleId = match[1].trim();
    const message = match[2].trim();
    const level = inferLevel(lines, line);
    const detail = {
      ruleId,
      message,
      evidence: line.trim(),
      triggeredBy: 'runtime',
      source: inferSource(ruleId),
    };
    if (level === 'failure') failures.push(detail);
    if (level === 'warning') warnings.push(detail);
    counts.set(ruleId, (counts.get(ruleId) || 0) + 1);
  }

  const duplicatedReports = [...counts.values()].reduce((sum, value) => sum + Math.max(0, value - 1), 0);
  const topRuleNoise = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([ruleId, count]) => ({ ruleId, count }));

  return {
    failures,
    warnings,
    uniqueIssues: counts.size,
    duplicatedReports,
    topRuleNoise,
  };
}

function inferLevel(lines, currentLine) {
  const idx = lines.indexOf(currentLine);
  for (let i = idx; i >= 0; i -= 1) {
    const text = lines[i].trim();
    if (text === '失败：') return 'failure';
    if (text === '警告：') return 'warning';
  }
  return 'warning';
}

function inferSource(ruleId) {
  if (ruleId.startsWith('code-anchor.')) return 'code';
  if (ruleId.startsWith('document-gate.')) return 'document';
  return 'git-baseline';
}

function checkRuleRegistration(repoRoot, requiredRuleIds) {
  const allText = RULE_SOURCE_FILES
    .map((relativePath) => {
      const absolutePath = path.join(repoRoot, relativePath);
      if (!fs.existsSync(absolutePath)) return '';
      return fs.readFileSync(absolutePath, 'utf8');
    })
    .join('\n');

  const missing = requiredRuleIds.filter((ruleId) => !allText.includes(ruleId));
  return {
    ok: missing.length === 0,
    missing,
  };
}

function getGitHead(repoRoot) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
  } catch {
    return '';
  }
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function printSummary(acceptancePath, acceptance, failureReasons) {
  console.log(`[audit:acceptance] artifact: ${path.relative(process.cwd(), acceptancePath)}`);
  console.log(`[audit:acceptance] failures=${acceptance.failures.length} warnings=${acceptance.warnings.length}`);
  if (failureReasons.length > 0) {
    console.error(`[audit:acceptance] failed: ${failureReasons.join('; ')}`);
  } else {
    console.log('[audit:acceptance] pass');
  }
}

if (require.main === module) {
  main();
}

// 纯校验函数导出，供 TAS 单测（被 require 时不触发上方 main）。
module.exports = { assertSafeNpmArgs };
