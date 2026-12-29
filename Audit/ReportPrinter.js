// @aiep aiep-implementation-plan#feature/audit-preflight-visibility
const { shouldUseColor, createAnsiTheme } = require('./CliPresenter.js');

/**
 * 构造审计报告文本行；TTY 启用语义配色，非 TTY / NO_COLOR 零 ANSI、零多余装饰行以严控 token。
 */
function formatReportLines({
  failures = [],
  warnings = [],
  infos = [],
  passes = [],
  changedFiles = [],
  runtime = null,
  auditClassification = null,
  quiet = false,
  color,
  env = process.env,
  stream = process.stdout,
}) {
  const useColor = typeof color === 'boolean' ? color : shouldUseColor(env, stream);
  const theme = createAnsiTheme(useColor);
  const lines = [];

  if (quiet) {
    appendQuietReport(lines, { failures, warnings, auditClassification }, theme);
    return lines;
  }

  lines.push('');
  lines.push(theme.brand(useColor ? '◆ AI 开发审计结果' : 'AI 开发审计结果'));
  lines.push('');

  if (changedFiles.length > 0) {
    lines.push(theme.bold(`变更文件数：${changedFiles.length}`));
    for (const file of changedFiles) {
      lines.push(`- ${theme.accent(file.status)} ${theme.path(file.path)}`);
    }
    lines.push('');
  }

  appendRuntimeBlock(lines, runtime, theme);
  appendAuditClassification(lines, auditClassification, { itemLimit: 5 }, theme);

  appendGroup(lines, '失败', failures, 'fail', theme);
  appendGroup(lines, '警告', warnings, 'warn', theme);
  appendGroup(lines, '信息', infos, 'info', theme);
  appendGroup(lines, '通过', passes, 'pass', theme);

  appendConclusion(lines, failures, warnings, theme);
  return lines;
}

function printReport(params) {
  for (const line of formatReportLines(params)) {
    console.log(line);
  }
}

function appendQuietReport(lines, { failures, warnings, auditClassification }, theme) {
  appendGroup(lines, '失败', failures, 'fail', theme);
  appendAuditClassification(lines, auditClassification, { itemLimit: 3 }, theme);
  if (warnings.length > 0) {
    lines.push(theme.warn(`警告：${warnings.length} 条（已按 changed-set / pre-existing 折叠；运行 aiaudit audit --full 查看详情）。`));
    lines.push('');
  }
  appendConclusion(lines, failures, warnings, theme);
}

function appendAuditClassification(lines, classification, { itemLimit }, theme) {
  if (!classification || typeof classification !== 'object') return;
  const counts = classification.counts || {};
  appendAuditStatuses(lines, classification.statuses, theme);
  lines.push(theme.bold('审计分类：'));
  const blockCount = Number.isFinite(counts.changedSetBlocking) ? counts.changedSetBlocking : 0;
  const warnCount = Number.isFinite(counts.changedSetWarning) ? counts.changedSetWarning : 0;
  const debtCount = Number.isFinite(counts.preExistingWarning) ? counts.preExistingWarning : 0;
  lines.push(blockCount > 0 ? theme.fail(`changed-set blocking: ${blockCount}`) : theme.muted(`changed-set blocking: ${blockCount}`));
  appendLimitedItems(lines, classification.changedSetBlocking || [], itemLimit, 'fail', theme);
  lines.push(warnCount > 0 ? theme.warn(`changed-set warning: ${warnCount}`) : theme.muted(`changed-set warning: ${warnCount}`));
  appendLimitedItems(lines, classification.changedSetWarning || [], itemLimit, 'warn', theme);
  lines.push(debtCount > 0 ? theme.warn(`pre-existing warning: ${debtCount}`) : theme.muted(`pre-existing warning: ${debtCount}`));
  appendLimitedItems(lines, classification.preExistingWarning || [], itemLimit, 'warn', theme);
  lines.push('');
}

function styleStatusLine(text, status, theme) {
  if (status === 'passed') return theme.ok(text);
  if (status === 'blocked' || status === 'failed') return theme.fail(text);
  return theme.muted(text);
}

function appendAuditStatuses(lines, statuses, theme) {
  if (!statuses || typeof statuses !== 'object') return;
  lines.push(theme.bold('审计状态：'));
  const changed = statuses.changedSet?.status || 'not-run';
  const debt = statuses.preExistingDebt?.status || 'not-run';
  const validation = statuses.validation?.status || 'not-run';
  const external = statuses.externalEnvironment?.status || 'not-run';
  lines.push(styleStatusLine(`本次变更阻断: ${changed}`, changed, theme));
  lines.push(debt === 'blocked' ? theme.warn(`既有债务: ${debt}`) : styleStatusLine(`既有债务: ${debt}`, debt, theme));
  lines.push(theme.muted(`未运行验证: ${validation}`));
  lines.push(external === 'blocked' ? theme.warn(`外部环境阻塞: ${external}`) : styleStatusLine(`外部环境阻塞: ${external}`, external, theme));
  if (statuses.validation?.message) lines.push(theme.muted(`说明：${statuses.validation.message}`));
  lines.push('');
}

function appendLimitedItems(lines, items, limit, kind, theme) {
  const list = Array.isArray(items) ? items.slice(0, limit) : [];
  for (const item of list) {
    const ruleTag = item.id ? (kind === 'fail' ? theme.fail(`[${item.id}]`) : theme.warn(`[${item.id}]`)) : '';
    const prefix = ruleTag ? `${ruleTag} ` : '';
    const fileText = Array.isArray(item.files) && item.files.length > 0
      ? ` ${theme.path(`文件：${item.files.join(', ')}`)}`
      : '';
    lines.push(`- ${prefix}${item.message || ''}${fileText}`);
  }
  if (Array.isArray(items) && items.length > list.length) {
    lines.push(theme.muted(`- 另有 ${items.length - list.length} 条；运行 aiaudit audit --full 查看全部。`));
  }
}

function appendRuntimeBlock(lines, runtime, theme) {
  if (!runtime || typeof runtime !== 'object') return;
  lines.push(theme.bold('运行环境'));
  const ip = runtime.includePatterns || {};
  const coverage = runtime.coverage || {};
  if (coverage.mode) {
    const only = Array.isArray(coverage.only) && coverage.only.length > 0
      ? `；only: ${coverage.only.join(', ')}`
      : '';
    const beforeOnly = Number.isFinite(coverage.totalFilesBeforeOnly)
      ? `；过滤前 ${coverage.totalFilesBeforeOnly} 个文件`
      : '';
    lines.push(`coverage: ${coverage.mode}${beforeOnly}${only}`);
  }
  if (ip.narrowed) {
    const list = Array.isArray(ip.patterns) ? ip.patterns.join(', ') : '';
    lines.push(theme.warn(`includePatterns: ${ip.count} 条 — ⚠ 收窄扫描面（${list}）`));
  } else {
    lines.push('includePatterns: (无限制)');
  }
  const rmm = runtime.requireManagedMarkdown || {};
  const rmmSrc = rmm.source ? `（来源：${rmm.source}）` : '';
  if (rmm.enabled) {
    lines.push(`requireManagedMarkdown: ON${rmmSrc}`);
  } else if (rmm.markdownInChangeSet > 0) {
    lines.push(theme.warn(`requireManagedMarkdown: OFF — ${rmm.markdownInChangeSet} 个 markdown 在变更集中但未受 managed gate 校验${rmmSrc}`));
  } else {
    lines.push(`requireManagedMarkdown: OFF（变更集内无 markdown）${rmmSrc}`);
  }
  const scopes = runtime.scopeStatus || {};
  const scopeNames = Object.keys(scopes).sort();
  if (scopeNames.length > 0) {
    lines.push('scope 状态:');
    for (const name of scopeNames) {
      const s = scopes[name];
      if (s.status === 'ran') {
        const skipNote = s.skippedCount > 0 ? `，${s.skippedCount} 条 skipped` : '';
        lines.push(`  ${name}: ran (${s.ranCount} 条${skipNote})`);
      } else {
        const reasons = Array.isArray(s.skipReasons) && s.skipReasons.length > 0 ? s.skipReasons.join('|') : 'unknown';
        lines.push(theme.muted(`  ${name}: skipped (${reasons})`));
      }
    }
  }
  // 全量模式（--audit-all）下，变更驱动规则（code-anchor / cochange / plan-presence 等）被声明式豁免
  // （skipReason=AUDIT_ALL_MODE）。显式列出被豁免范围与跳过计数，避免给出无条件通过的假象。
  appendAuditAllExemptions(lines, coverage, scopes, scopeNames, theme);
  const configHealth = runtime.configHealth || {};
  if (configHealth.projectRulesConfigured === false) {
    lines.push(theme.warn('hostProjectRules: MISSING — 宿主配置未声明项目相关规则'));
  } else if (configHealth.projectRulesConfigured === true) {
    const signals = Array.isArray(configHealth.signals) ? configHealth.signals.join(', ') : '';
    lines.push(`hostProjectRules: configured${signals ? ` (${signals})` : ''}`);
  }
  lines.push('');
}

// 全量模式下被声明式豁免（AUDIT_ALL_MODE）的变更驱动规则范围与计数显式登记，消除「无条件通过」假象。
function appendAuditAllExemptions(lines, coverage, scopes, scopeNames, theme) {
  if (!coverage || coverage.mode !== 'audit-all') return;
  const exempted = scopeNames
    .map((name) => ({ name, info: scopes[name] }))
    .filter(({ info }) =>
      info && info.status === 'skipped'
      && Array.isArray(info.skipReasons)
      && info.skipReasons.includes('AUDIT_ALL_MODE'));
  if (exempted.length === 0) return;
  lines.push(theme.warn('全量模式豁免（变更驱动规则未执行，非通过）:'));
  for (const { name, info } of exempted) {
    lines.push(theme.warn(`  ${name}: skipped ${info.skippedCount} 条（AUDIT_ALL_MODE：全量模式按变更集语义会对存量文件误报，已声明式豁免，本轮未对其裁决）`));
  }
}

function appendGroup(lines, title, items, kind, theme) {
  const header = `${title}：`;
  const styledHeader = kind === 'fail'
    ? (items.length > 0 ? theme.fail(header) : theme.bold(header))
    : kind === 'warn'
      ? (items.length > 0 ? theme.warn(header) : theme.bold(header))
      : kind === 'pass'
        ? theme.ok(header)
        : theme.accent(header);
  lines.push(styledHeader);
  if (items.length === 0) {
    lines.push(theme.muted('- 无'));
  } else {
    for (const item of items) {
      appendItem(lines, item, kind, theme);
    }
  }
  lines.push('');
}

function appendItem(lines, item, kind, theme) {
  const rawRuleId = item.id ? `[${item.id}]` : '';
  const styledRuleId = !rawRuleId
    ? ''
    : kind === 'fail'
      ? `${theme.fail(rawRuleId)} `
      : kind === 'warn'
        ? `${theme.warn(rawRuleId)} `
        : kind === 'pass'
          ? `${theme.green(rawRuleId)} `
          : `${theme.accent(rawRuleId)} `;
  const source = item.source ? theme.muted(`（参考：${item.source}）`) : '';
  lines.push(`- ${styledRuleId}${item.message}${source}`);
  if (Array.isArray(item.files) && item.files.length > 0) {
    lines.push(`  ${theme.path(`文件：${item.files.join(', ')}`)}`);
  }
  if (item.suggestion) {
    lines.push(`  ${theme.accent(`建议：${item.suggestion}`)}`);
  }
}

function appendConclusion(lines, failures, warnings, theme) {
  if (failures.length > 0) {
    const prefix = theme.useColor ? '✖ ' : '';
    lines.push(theme.fail(`${prefix}结论：审计未通过。请先处理失败项，或补充方案文档后再继续。`));
    return;
  }

  if (warnings.length > 0) {
    const prefix = theme.useColor ? '⚠ ' : '';
    lines.push(theme.warn(`${prefix}结论：审计通过，但存在需要人工确认的风险。`));
    return;
  }

  const prefix = theme.useColor ? '✓ ' : '';
  lines.push(theme.ok(`${prefix}结论：审计通过。`));
}

module.exports = {
  printReport,
  formatReportLines,
};
