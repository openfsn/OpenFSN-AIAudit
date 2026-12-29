#!/usr/bin/env node
// @aiep m1-workspace-skeleton-plan#feature/migrate-apply-hooks

const path = require('path');
const { execSync } = require('child_process');
const {
  assertStagedScopeUnchanged,
  captureStagedScope,
} = require(path.join(__dirname, '..', 'Audit', 'StagedGitScope.js'));
const {
  isTemplateContractFile,
  ALLOWLIST_REL,
} = require(path.join(__dirname, 'Shared', 'TemplateContractPaths.js'));

function run(cmd) {
  execSync(cmd, { stdio: 'inherit' });
}

async function runPreCommit() {
  try {
    const root = process.cwd();
    const stagedScope = captureStagedScope(root);
    const stagedFiles = stagedScope.files;
    if (stagedFiles.length === 0) {
      process.exit(0);
    }

    if (stagedFiles.some(isTemplateContractFile)) {
      console.log('[hook:pre-commit] 检测到 tpl 契约变更 — 校验 allowlist 与工作区一致...');
      run('npm run tpl:generate-allowlist');
      const diff = execSync(`git diff -- ${ALLOWLIST_REL}`, { encoding: 'utf8' });
      if (diff.trim()) {
        console.error('[hook:pre-commit] TemplateAllowlist.json 已与 *.tpl.json 脱同步。请执行：');
        console.error('  npm run tpl:generate-allowlist');
        console.error(`  git add ${ALLOWLIST_REL}`);
        console.error('[hook:pre-commit] （不在 Hook 内自动 git add，避免隐式暂存）');
        process.exit(1);
      }
    }

    console.log('[hook:pre-commit] 执行 AIAudit 检查...');
    run('npm run test:template-diff -- --all');
    run('npm run test:template-contract');
    run('npm run test:security-attacks');
    run('npm run test');

    assertStagedScopeUnchanged(root, stagedScope);
    console.log('[hook:pre-commit] 执行 staged changed-set AIAudit...');
    let auditExitCode = null;
    let auditError = null;
    try {
      const { main } = require(path.join(__dirname, '..', 'AIAudit.js'));
      const auditArgs = ['audit', ...process.argv.slice(2)];
      for (const stagedFile of stagedFiles) auditArgs.push('--only', stagedFile);
      auditExitCode = await main(auditArgs);
    } catch (error) {
      auditError = error;
    }

    let scopeError = null;
    try {
      assertStagedScopeUnchanged(root, stagedScope);
    } catch (error) {
      scopeError = error;
    }
    if (auditError) throw auditError;
    if (scopeError) throw scopeError;
    if (!Number.isInteger(auditExitCode)) {
      process.exitCode = 1;
      throw new Error(`staged changed-set AIAudit 返回非整数退出码：${String(auditExitCode)}`);
    }
    if (auditExitCode !== 0) {
      process.exitCode = auditExitCode;
      throw new Error(`staged changed-set AIAudit 失败，退出码 ${auditExitCode}`);
    }
    console.log('[hook:pre-commit] 检查通过');
  } catch (error) {
    console.error(`[hook:pre-commit] 检查失败，提交已阻断：${error.message || error}`);
    process.exit(1);
  }
}

runPreCommit();
