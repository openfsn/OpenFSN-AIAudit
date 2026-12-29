// @aiep m1-workspace-skeleton-plan#feature/migrate-apply-hooks
// @aiep m1-workspace-skeleton-plan#feature/cli-commit-msg-shared-hook

const fs = require('fs');
const { spawnSync } = require('child_process');
const { isTemplateContractFile } = require('./Shared/TemplateContractPaths.js');
const { touchesSensitiveCoreAuditPath } = require('./Shared/CoreAuditPaths.js');

function validateCommitMessageFile(commitMsgFile, options = {}) {
  const repoRoot = options.repoRoot || process.cwd();
  const logError = options.logError || ((message) => console.error(message));
  if (!commitMsgFile) {
    logError('[hook:commit-msg] 未提供提交信息文件路径');
    return 1;
  }

  let msg = '';
  try {
    msg = fs.readFileSync(commitMsgFile, 'utf8').trim();
  } catch (e) {
    logError(`[hook:commit-msg] 无法读取提交信息文件：${commitMsgFile}`);
    logError(`[hook:commit-msg] ${/** @type {Error} */ (e).message}`);
    return 1;
  }
  const firstLine = msg.split(/\r?\n/)[0] || '';
  const conventional = /^(feat|fix|docs|test|refactor|chore|ci|build|style|perf|revert)(\([^)]+\))?: .+/;

  if (!conventional.test(firstLine)) {
    logError('[hook:commit-msg] 提交信息格式不符合规范');
    logError('[hook:commit-msg] 格式要求：type(scope): message（如：feat(auth): 添加登录功能）');
    return 1;
  }

  try {
    const diff = spawnSync('git', ['diff', '--cached', '--name-only'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    if ((diff.status ?? 1) !== 0) {
      throw new Error((diff.stderr || diff.stdout || 'git diff --cached --name-only failed').trim());
    }
    const names = diff.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const migrateApply = msg.includes('[MIGRATE_APPLY]');
    const tplTouched = names.some(isTemplateContractFile);
    if (tplTouched && !msg.includes('[TEMPLATE_CHANGE]')) {
      logError(
        '[hook:commit-msg] 本次提交含 packages/aiaudit/Templates/**/*.tpl.json，',
      );
      logError(
        '提交说明正文须包含 [TEMPLATE_CHANGE] 块（建议含 - template / - type / - reason）。',
      );
      if (migrateApply) {
        logError(
          '[hook:commit-msg] 含 [MIGRATE_APPLY] 的迁移提交仍须 [TEMPLATE_CHANGE]（move-only 亦须声明），不得跳过。',
        );
      }
      return 1;
    }
    const coreTouched = names.some(touchesSensitiveCoreAuditPath);
    if (coreTouched && !msg.includes('[CORE_CHANGE]')) {
      logError(
        '[hook:commit-msg] 本次提交含 AIAudit 敏感核心路径（DocumentGate / TrustLoop / RuleRunner* / Audit/Template/），',
      );
      logError(
        '提交说明正文须包含 [CORE_CHANGE]（可与 [TEMPLATE_CHANGE] 并存）。',
      );
      if (migrateApply) {
        logError(
          '[hook:commit-msg] 含 [MIGRATE_APPLY] 的迁移提交仍须 [CORE_CHANGE]，不得跳过。',
        );
      }
      return 1;
    }
  } catch (e) {
    logError(`[hook:commit-msg] ${/** @type {Error} */ (e).message}`);
    return 1;
  }
  return 0;
}

module.exports = {
  validateCommitMessageFile,
};
