#!/usr/bin/env node
// @aiep m1-workspace-skeleton-plan#feature/hook-path-messages
// @aiep m1-workspace-skeleton-plan#feature/migrate-apply-hooks

/**
 * CI 专用：PR 若改动了 *.tpl.json，PR 正文须含 [TEMPLATE_CHANGE]（治理审计，无运行时）。
 * 本地可设 GITHUB_EVENT_NAME=pull_request + PR_BODY + PR_COMPARE_BASE/HEAD 做演练。
 */

const { execFileSync } = require('child_process');
const { isTemplateContractFile } = require('./Shared/TemplateContractPaths.js');

function main() {
  const event = process.env.GITHUB_EVENT_NAME || '';
  if (event !== 'pull_request') {
    process.exit(0);
  }

  const body = process.env.PR_BODY || '';
  const base = process.env.PR_COMPARE_BASE || '';
  const head = process.env.PR_COMPARE_HEAD || '';

  if (!base || !head) {
    console.warn('[check-pr-tpl] missing PR_COMPARE_BASE or PR_COMPARE_HEAD, skip');
    process.exit(0);
  }

  let out;
  try {
    out = execFileSync('git', ['diff', '--name-only', `${base}...${head}`], { encoding: 'utf8' });
  } catch (e) {
    console.error(`[check-pr-tpl] git diff failed: ${/** @type {Error} */ (e).message}`);
    process.exit(1);
  }

  const touched = out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .some((f) => isTemplateContractFile(f));

  if (touched && !body.includes('[TEMPLATE_CHANGE]')) {
    console.error(
      '[check-pr-tpl] 本 PR 修改了 packages/aiaudit/Templates/**/*.tpl.json，',
    );
    console.error(
      '请在 PR 描述中加入 [TEMPLATE_CHANGE] 块（含 template / type / reason）。',
    );
    if (body.includes('[MIGRATE_APPLY]')) {
      console.error(
        '[check-pr-tpl] 含 [MIGRATE_APPLY] 的迁移 PR 仍须 [TEMPLATE_CHANGE]（纯搬家可写 type: move-only）。',
      );
    }
    process.exit(1);
  }

  process.exit(0);
}

main();
