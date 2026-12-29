#!/usr/bin/env node
// @aiep m1-workspace-skeleton-plan#feature/migrate-apply-hooks

/**
 * CI 专用：PR 若改动了 AIAudit 敏感核心路径，PR 标题或正文须含 [CORE_CHANGE]（治理，无运行时）。
 * 本地可设 GITHUB_EVENT_NAME=pull_request + PR_BODY + PR_TITLE + PR_COMPARE_BASE/HEAD 做演练。
 * `*.tpl.json` 仍只受 [TEMPLATE_CHANGE] 约束（见 check-pr-tpl-declaration.js）。
 */

const { execFileSync } = require('child_process');
const { touchesSensitiveCoreAuditPath } = require('./Shared/CoreAuditPaths.js');

function main() {
  const event = process.env.GITHUB_EVENT_NAME || '';
  if (event !== 'pull_request') {
    process.exit(0);
  }

  const body = process.env.PR_BODY || '';
  const title = process.env.PR_TITLE || '';
  const text = `${title}\n${body}`;
  const base = process.env.PR_COMPARE_BASE || '';
  const head = process.env.PR_COMPARE_HEAD || '';

  if (!base || !head) {
    console.warn('[check-pr-core] missing PR_COMPARE_BASE or PR_COMPARE_HEAD, skip');
    process.exit(0);
  }

  let out;
  try {
    out = execFileSync('git', ['diff', '--name-only', `${base}...${head}`], { encoding: 'utf8' });
  } catch (e) {
    console.error(`[check-pr-core] git diff failed: ${/** @type {Error} */ (e).message}`);
    process.exit(1);
  }

  const touched = out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .some((f) => touchesSensitiveCoreAuditPath(f));

  if (touched && !text.includes('[CORE_CHANGE]')) {
    console.error('[check-pr-core] 本 PR 修改了 AIAudit 敏感核心路径（DocumentGate / TrustLoop / RuleRunner* /');
    console.error('  Audit/Template/ 下除 Templates/*.tpl.json 以外的文件），');
    console.error(
      '请在 PR 标题或描述中加入 [CORE_CHANGE] 并简述动机与风险判断（可与 [TEMPLATE_CHANGE] 同 PR 并存）。',
    );
    if (text.includes('[MIGRATE_APPLY]')) {
      console.error(
        '[check-pr-core] 含 [MIGRATE_APPLY] 的迁移 PR 仍须 [CORE_CHANGE]；可附 _migration/verify 摘要。',
      );
    }
    process.exit(1);
  }

  process.exit(0);
}

main();
