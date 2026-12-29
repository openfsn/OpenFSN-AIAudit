#!/usr/bin/env node
// @aiep aiep-implementation-plan#feature/npm-package-layout

/**
 * 对已跟踪的 *.tpl.json 对比「基线 ref」与工作区文件的语义差异。
 *
 * CLI:
 *   node Scripts/AuditScript/TemplateDiff/RunDiff.js [--base <git-ref>] [--all]
 *
 * 环境变量：
 *   TEMPLATE_DIFF_BASE  优先级高于 CLI --base（供 CI 注入 PR base SHA）
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { analyzeTemplatePair } = require('./TemplateSemanticDiff.js');
const {
  TEMPLATES_REL_PREFIX,
  collectTplJsonFiles,
} = require('../Audit/Template/TemplateContractPaths.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const TEMPLATES_REL = TEMPLATES_REL_PREFIX;

function parseArgs(argv) {
  let baseCli;
  let all = false;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base' && argv[i + 1]) {
      baseCli = argv[++i];
    } else if (a === '--all') {
      all = true;
    }
  }
  return { baseCli, all };
}

function sh(cmd) {
  return execSync(cmd, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/**
 * @param {string} ref
 */
function refExists(ref) {
  try {
    sh(`git rev-parse --verify ${ref}`);
    return true;
  } catch {
    return false;
  }
}

function resolveDefaultBase(cliBase) {
  const envBase = typeof process.env.TEMPLATE_DIFF_BASE === 'string' ? process.env.TEMPLATE_DIFF_BASE.trim() : '';
  if (envBase) return envBase;
  if (cliBase) return cliBase;
  if (refExists('HEAD')) return 'HEAD';
  return 'HEAD';
}

/**
 * Push 场景的 before SHA 若为全 0 则无效。
 * @param {string} raw
 */
function isInvalidSha(raw) {
  if (!raw || /^0+$/.test(raw.trim())) return true;
  return false;
}

/**
 * @returns {string}
 */
function coerceBase(cliBase) {
  let b = resolveDefaultBase(cliBase);
  if (isInvalidSha(b)) {
    console.warn('[template-diff] TEMPLATE_DIFF_BASE 无效或未设置，改用 HEAD');
    b = 'HEAD';
  }
  if (!refExists(b)) {
    console.warn(`[template-diff] 无法解析 base「${b}」，回退 HEAD`);
    return 'HEAD';
  }
  return b;
}

/**
 * @param {string} base
 */
function listChangedTplRelativePaths(base) {
  try {
    const out = sh(`git diff --name-only ${base} -- ${TEMPLATES_REL}`).trim();
    if (!out) return [];
    return out
      .split(/\r?\n/)
      .map((s) => s.trim().replace(/\\/g, '/'))
      .filter((p) => p.endsWith('.tpl.json'));
  } catch {
    return [];
  }
}

function listAllTplRelativePaths() {
  const dir = path.join(REPO_ROOT, ...TEMPLATES_REL.split('/'));
  if (!fs.existsSync(dir)) {
    console.error(`[template-diff] 目录不存在: ${dir}`);
    process.exit(1);
  }
  return collectTplJsonFiles(dir, REPO_ROOT)
    .map((f) => f.relPosix)
    .sort();
}

/**
 * @param {string} relPosix
 * @param {string} base
 */
function readBaseJson(relPosix, base) {
  try {
    const raw = sh(`git show ${base}:${relPosix}`);
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function printReport(relPosix, base, issues) {
  const name = path.basename(relPosix);
  console.log(`\n===== Template Semantic Diff: ${name} (base=${base}) =====`);
  if (issues.length === 0) {
    console.log('  (无语义级变更或仅安全扩展)');
    return;
  }
  for (const it of issues) {
    const tag = it.level === 'error' ? '[ERROR]' : '[WARN]';
    console.log(`  ${tag} [${it.code}] ${it.msg}`);
  }
}

function main() {
  const { baseCli, all } = parseArgs(process.argv);
  const base = coerceBase(baseCli);
  const relPaths = all ? listAllTplRelativePaths() : listChangedTplRelativePaths(base);

  if (relPaths.length === 0) {
    console.log(
      `[template-diff] 无模板变更（相对 base=${base}）。使用 --all 可扫描全部 *.tpl.json。`,
    );
    return;
  }

  let errorCount = 0;
  let warnCount = 0;

  for (const rel of relPaths) {
    const abs = path.join(REPO_ROOT, ...rel.split('/'));
    if (!fs.existsSync(abs)) {
      console.log(`\n===== ${rel} =====\n  [ERROR] 工作区缺少该文件（可能已删除）`);
      errorCount += 1;
      continue;
    }
    let newTpl;
    try {
      newTpl = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (e) {
      console.log(`\n===== ${rel} =====\n  [ERROR] 当前文件 JSON 解析失败: ${/** @type {Error} */ (e).message}`);
      errorCount += 1;
      continue;
    }

    const oldTpl = readBaseJson(rel, base);
    const issues = analyzeTemplatePair(oldTpl, newTpl);
    printReport(rel, base, issues);
    for (const it of issues) {
      if (it.level === 'error') errorCount += 1;
      else warnCount += 1;
    }
  }

  console.log(`\n[template-diff] 汇总: error=${errorCount}, warn=${warnCount}（warn 不阻断 CI）`);

  if (errorCount > 0) {
    console.error(
      '\n[template-diff] 存在破坏性语义变更，请审阅报告后调整模板或走显式迁移；通过后再更新 allowlist。',
    );
    process.exit(1);
  }
}

try {
  main();
} catch (e) {
  console.error(`[template-diff] ${/** @type {Error} */ (e).message}`);
  process.exit(1);
}
