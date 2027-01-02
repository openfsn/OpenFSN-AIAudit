/**
 * OFSL-FILE: Scripts/AuditScript/Audit/Rules/ConfigurableRules.js
 * MODULE: repo-tooling
 * IDL: N/A
 * LAYER: audit-rules
 * OFSL-LEGAL-ANCHOR:
 *
 * 可配置审计规则集合；含 cochangeRules（跨项目：由 ai-audit.config.js 声明触发路径与伴随变更路径）。
 * @aiep managed-markdown-evidence-plan#feature/f1
 * @aiep managed-markdown-evidence-plan#feature/f2
 * @aiep managed-markdown-evidence-plan#feature/f4
 * @aiep managed-markdown-evidence-plan#feature/f5
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  fileExists,
  formatBytes,
  isAddedFile,
  isInAnyDir,
  isMarkdown,
  isTextFile,
  normalizePath,
  safeReadFile,
} = require('../FileUtils.js');
const { git, gitOrEmpty } = require('../GitUtils.js');
const { failure, info, pass, warning } = require('../RuleRunner.js');
const { evaluateDangerousShellSnapshot } = require('../SecurityRawSnapshot.js');
const { checkDocumentGate } = require('../DocumentGate/DocumentGate.js');
const { isDocOpProofReference } = require('../DocEvidence.js');
const { isCanonicalStateDocShardPath } = require('../StateDocSharding.js');
const {
  getDocumentGateConfig,
  getDocumentTypeTaxonomyConfig,
  isManagedMarkdown,
} = require('../DocumentGate/DocumentGateConfig.js');
const { checkTemplateBinding } = require('./TemplateBindingRule.js');
const { classifyRandomness, defaultRandomnessPattern } = require('./RandomnessSecurity.js');
const { evaluateAllowlist, securityDetails } = require('../RuleAllowlistPolicy.js');
const p1Rules = require('./P1Rules.js');
const { checkDocumentStructuredRules } = require('./DocumentRules.js');
const { prepareChangedDocOpProofs, validatePreparedChangedDocOps, validateChangedDocOpIds } = require('./ChangedDocOpProofRules.js');
const { checkDocAnchorRules } = require('./DocAnchorRules.js');
const { checkDocEngineeringRules } = require('./DocEngineeringRules.js');
const { checkConfigGovernance } = require('./ConfigGovernanceRules.js');
const { resolveRuleLevel } = require('../RuleLevelPolicy.js');
const { computeConfigHealth } = require('../AuditContext.js');
const { checkManagedPackages } = require('./ManagedPackagesRule.js');
const { checkEncodingValidity } = require('./EncodingValidityRule.js');
const {
  checkDocumentFileNaming,
  checkDocumentNaming,
  checkHostProjectRules,
  checkLargeFiles,
  checkRequiredPaths,
  checkRootStructure,
  checkScriptPlacement,
  checkSourceCodeSize,
  checkSourceFileNaming,
  checkSourceStructureLimits,
  getFileConfig,
  resultForExplicitLevel,
  resultForLevel,
  source,
} = require('./ProjectPolicyRules.js');

async function checkDocumentStructuredAndChangedDocOps(context) {
  const changedResults = [];
  const prepared = prepareChangedDocOpProofs(context, changedResults, source(context));
  const structuredResults = checkDocumentStructuredRules(context, prepared.byTarget, validateChangedDocOpIds);
  await validatePreparedChangedDocOps(context, prepared, changedResults, source(context));
  if (structuredResults === null && changedResults.length === 0) return null;
  return [...(structuredResults || []), ...changedResults];
}

// F-05：changeDriven 规则把全部跟踪文件当变更集，在 --audit-all 全量模式下必然对存量文件误报，
// 故全量模式下声明式豁免（RuleRunner 短路 skipped/AUDIT_ALL_MODE）。深度规则（document-gate /
// template-binding / document-structured-rules）消费全量 documentMap，是全量合规验收的正道，不豁免。
const configurableRules = [
  { name: 'protected-changes', check: checkProtectedChanges, changeDriven: true },
  { name: 'change-size-requires-plan', check: checkChangeSizeRequiresPlan, changeDriven: true },
  { name: 'plan-presence', check: checkPlanPresence, changeDriven: true },
  { name: 'migration-keywords', check: checkMigrationKeywords },
  { name: 'security-critical-keywords', check: checkSecurityCriticalKeywords },
  { name: 'rule-allowlist-expiry', check: checkRuleAllowlistExpiry },
  { name: 'discouraged-keywords', check: checkDiscouragedKeywords },
  { name: 'risky-file-names', check: checkRiskyFileNames },
  { name: 'document-gate', check: checkDocumentGate },
  { name: 'aiaudit.template-binding', check: checkTemplateBinding },
  { name: 'document-structured-rules', check: checkDocumentStructuredAndChangedDocOps },
  { name: 'code-anchor-rules', check: checkDocAnchorRules, changeDriven: true },
  { name: 'forbidden-paths', check: checkForbiddenPaths },
  { name: 'sensitive-files', check: checkSensitiveFiles },
  { name: 'large-files', check: checkLargeFiles },
  { name: 'source-code-size', check: checkSourceCodeSize, changeDriven: true },
  { name: 'source-structure-limits', check: checkSourceStructureLimits, changeDriven: true },
  { name: 'root-structure', check: checkRootStructure },
  { name: 'config-governance', check: checkConfigGovernance },
  { name: 'managed-packages', check: checkManagedPackages, runOnNoChanges: true },
  {
    name: 'host-project-rules',
    check: checkHostProjectRules,
    runOnNoChanges: (context) => context.config.ruleLevels?.['host-project-rules.missing'] === 'failure',
  },
  { name: 'required-paths', check: checkRequiredPaths },
  { name: 'script-placement', check: checkScriptPlacement },
  { name: 'source-file-naming', check: checkSourceFileNaming },
  { name: 'document-file-naming', check: checkDocumentFileNaming },
  { name: 'document-naming', check: checkDocumentNaming },
  { name: 'document-type-taxonomy', check: checkDocumentTypeTaxonomy },
  { name: 'tool-script-header', check: checkToolScriptHeader },
  { name: 'protected-document-sync', check: checkProtectedDocumentSync, changeDriven: true },
  { name: 'cochange-rules', check: checkCochangeRules, changeDriven: true },
  { name: 'constants-usage', check: checkConstantsUsage },
  { name: 'stale-references', check: checkStaleReferences, profileRequired: 'aiep-doc-engineering' },
  { name: 'doc-engineering-rules', check: checkDocEngineeringRules, profileRequired: 'aiep-doc-engineering' },
  { name: 'direct-dependency-boundary', check: checkDirectDependencyBoundary },
  { name: 'event-boundary', check: checkEventBoundary },
  { name: 'eslint-configured', check: checkEslintConfigured },
  { name: 'commit-message', check: checkCommitMessage },
  { name: 'external-tools', check: checkExternalTools },
  { name: 'audit-only', check: checkAuditOnlyChange },
  // encoding-validity：仅查新增文本文件的 UTF-8 有效性 + BOM（一律 error）。changeDriven → 全量模式短路豁免，
  // 避免扫存量遗留编码文件误报（沿用 F-05 成例）。实现见 EncodingValidityRule.js。
  { name: 'encoding-validity', check: checkEncodingValidity, changeDriven: true },
  ...p1Rules,
];

/**
 * 将 cochangeRules 中的模式项规范为 RegExp（支持 RegExp 实例或正则源码字符串）。
 *
 * @param {unknown} patterns
 * @param {string} ruleId
 * @param {(msg: string) => void} [onInvalid]
 * @returns {RegExp[]}
 */
function normalizeCochangePatternList(patterns, ruleId, onInvalid) {
  if (!Array.isArray(patterns)) return [];
  const out = [];
  for (const p of patterns) {
    if (p instanceof RegExp) {
      out.push(p);
      continue;
    }
    if (typeof p === 'string' && p.trim()) {
      try {
        out.push(new RegExp(p.trim()));
      } catch {
        if (typeof onInvalid === 'function') {
          onInvalid(`cochangeRules「${ruleId}」存在无效正则字符串：${p.trim()}`);
        }
      }
    }
  }
  return out;
}

/**
 * 若变更命中 whenAnyChanged 而未命中 requireAnyChanged，则按 rule.level 输出结果（默认 warning）。
 *
 * @param {import('../AuditContext.js').AuditContext} context
 * @returns {import('../RuleRunner.js').Result[]|null}
 */
function checkCochangeRules(context) {
  const rules = context.config.cochangeRules;
  if (!Array.isArray(rules) || rules.length === 0) return null;

  const results = [];
  const paths = context.filePaths;

  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index];
    if (!rule || typeof rule !== 'object') continue;

    const ruleId = typeof rule.id === 'string' && rule.id.trim() ? rule.id.trim() : `rule-${index}`;
    const invalidMsgs = [];
    const when = normalizeCochangePatternList(rule.whenAnyChanged, ruleId, (m) => invalidMsgs.push(m));
    const requirePatterns = normalizeCochangePatternList(rule.requireAnyChanged, ruleId, (m) => invalidMsgs.push(m));

    for (const m of invalidMsgs) {
      results.push(warning(m, source(context, 'audit')));
    }

    if (when.length === 0 || requirePatterns.length === 0) {
      if (invalidMsgs.length === 0) {
        results.push(
          warning(
            `cochangeRules「${ruleId}」缺少有效的 whenAnyChanged 或 requireAnyChanged（须为非空数组，每项为 RegExp 或非空正则字符串）。`,
            source(context, 'audit'),
          ),
        );
      }
      continue;
    }

    const triggered = paths.some((f) => when.some((re) => re.test(f)));
    if (!triggered) continue;

    const satisfied = paths.some((f) => isValidCochangeRequiredPath(context, f, requirePatterns));
    if (satisfied) continue;

    let level = 'warning';
    if (rule.level === 'failure') level = 'failure';
    else if (rule.level === 'info') level = 'info';

    const defaultMessage = `本次变更命中 cochange 规则「${ruleId}」的触发路径，但未检测到要求的伴随变更（requireAnyChanged），请同步相关文档或代码后再提交。`;
    const message = typeof rule.message === 'string' && rule.message.trim() ? rule.message.trim() : defaultMessage;

    results.push(
      resultForExplicitLevel(level, {
        id: `aiep-cochange.${ruleId}`,
        message,
        source: source(context, 'audit'),
        suggestion: typeof rule.suggestion === 'string' ? rule.suggestion : '',
      }),
    );
  }

  if (results.length === 0) return null;
  return results;
}

function isValidCochangeRequiredPath(context, file, requirePatterns) {
  if (!requirePatterns.some((re) => re.test(file))) return false;
  return canUseAsChangedEvidencePath(context, file);
}

function canUseAsChangedEvidencePath(context, file) {
  if (!isMarkdown(file)) return true;
  const gateConfig = getDocumentGateConfig(context.config);
  if (gateConfig.requireManagedMarkdown !== true) return true;
  return isManagedMarkdown(file, gateConfig);
}

function checkProtectedChanges(context) {
  const protectedChanges = context.filePaths.filter((file) => isProtectedChange(file, context));
  if (protectedChanges.length === 0) {
    return pass('未检测到受保护目录源码变更。', source(context, 'audit'));
  }

  // 受保护区内若本次仅有 Markdown 变更：不要求命中 protectedChangeApprovals 的代码-文档伴生规则。
  // 含已纳入 Document Gate 的 `Scripts/AuditScript/README.md`（AuditConfigGuideV1）；其结构由 Gate + document-rules 约束，
  // 与「是否出现 Decs 路径变更」正交。真正非 Markdown 源码变更仍走下方 approvals / 方案文档逻辑；
  // 与 protected-document-sync（仅对非 Markdown 强绑 Decs）语义一致。
  const protectedNonMarkdown = protectedChanges.filter((file) => !isMarkdown(file));
  if (protectedNonMarkdown.length === 0) {
    return pass('受保护目录本次变更为 Markdown 路径，不强制要求同步 Decs 目录变更。', source(context, 'audit'));
  }

  const approvals = getProtectedChangeApprovals(protectedChanges, context);
  if (approvals.length > 0) {
    const covered = new Set(approvals.flatMap((approval) => approval.files));
    const uncovered = protectedChanges.filter((file) => !covered.has(file));
    if (uncovered.length === 0) {
      const names = approvals.map((approval) => approval.name).join(', ');
      return pass(`受保护目录变更已满足自动核对规则：${names}`, source(context, 'audit'));
    }
    if (context.hasPlanDoc) {
      return warning(`部分受保护目录变更未命中自动核对规则：${uncovered.join(', ')}`, source(context, 'audit'));
    }
  }

  if (context.hasPlanDoc) {
    return warning(`检测到受保护目录变更，但本次包含方案/文档，请人工确认：${protectedChanges.join(', ')}`, source(context, 'audit'));
  }

  return failure(`检测到受保护目录变更，且没有方案文档：${protectedChanges.join(', ')}`, source(context, 'audit'));
}

function checkChangeSizeRequiresPlan(context) {
  const results = [];
  if (isDocsOrAuditInfrastructureChange(context)) {
    return results;
  }

  if (context.filePaths.length > context.config.maxChangedFilesWithoutPlan && !context.hasPlanDoc) {
    results.push(failure(`本次变更文件数为 ${context.filePaths.length}，超过 ${context.config.maxChangedFilesWithoutPlan} 个，但没有方案文档。`, source(context, 'git')));
  }

  if (context.topLevelDirs.length > context.config.maxTopLevelDirsWithoutPlan && !context.hasPlanDoc) {
    results.push(failure(`本次变更涉及多个顶层目录：${context.topLevelDirs.join(', ')}，但没有方案文档。`, source(context, 'git')));
  }

  return results;
}

function checkPlanPresence(context) {
  if (context.hasPlanDoc) {
    return pass('检测到方案或文档变更。', source(context, 'git'));
  }

  if (isDocsOrAuditInfrastructureChange(context)) {
    return null;
  }

  if (context.nonDocFiles.length > 0) {
    // 级别可配：默认 warning（基线行为不变）；strict 档预设把 ruleLevels['plan-presence'] 设为 failure 且
    // fallbackRuleLevel:'failure'，使「复杂变更缺方案文档」从提示升为阻断。沿用 host-project-rules.missing 同款
    // 解析：显式 ruleLevels 配置优先（绕开 strictCore 变更下 resolveRuleLevel 回落 fallback 的语义），否则走默认。
    const configuredLevel = context.config.ruleLevels?.['plan-presence'];
    const level = ['failure', 'warning', 'info', 'pass'].includes(configuredLevel)
      ? configuredLevel
      : resolveRuleLevel(context, 'plan-presence', 'warning');
    return resultForExplicitLevel(level, {
      message: '未检测到方案文档；如本次是复杂功能，请先写开发方案。',
      source: source(context, 'audit'),
    });
  }

  return null;
}

function checkMigrationKeywords(context) {
  const matches = matchPatternsInChangedText(context, context.config.migrationPatterns, (file) => {
    return context.shouldScanContent(file) && !isAuditInfrastructureFile(file, context);
  });
  if (matches.length === 0) return null;
  return failure(`检测到语言或构建工具迁移相关内容：${matches.join(', ')}`, source(context, 'mvp'));
}

function randomnessSnapshots(context, file, currentSource) {
  const absolutePath = path.join(context.root, file.path);
  const stat = fs.existsSync(absolutePath) ? fs.lstatSync(absolutePath) : null;
  const readable = !stat || (stat.isFile() && !stat.isSymbolicLink() && stat.size <= context.config.maxReadableBytes);
  const snapshots = [{ source: 'worktree', text: currentSource || '', available: readable }];
  if (file.status === '??') return snapshots;
  const entries = git(context.root, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', file.path])
    .split('\0').filter(Boolean);
  const entry = entries.length === 1 && /^(100644|100755) [0-9a-f]+ 0\t/u.test(entries[0]);
  if (!entry) return [...snapshots, { source: 'index', text: '', available: false }];
  const indexPath = `:${file.path}`;
  const bytes = Number(git(context.root, ['cat-file', '-s', indexPath]).trim());
  if (!Number.isSafeInteger(bytes) || bytes > context.config.maxReadableBytes) {
    return [...snapshots, { source: 'index', text: '', available: false }];
  }
  return [...snapshots, { source: 'index', text: git(context.root, ['show', indexPath]), available: true }];
}

function checkSecurityCriticalKeywords(context) {
  const matches = [];
  const allowed = [];
  const randomnessWarnings = [];
  const randomnessFailures = [];
  const decisions = [];
  const evaluateDecision = (item, file, snapshot = {}) => evaluateAllowlist(context.config.ruleAllowlist, {
    id: item.id || 'security-critical-keywords', file, pattern: item, root: context.root,
    ...snapshot,
  });
  const decide = (item, file, snapshot = {}) => {
    const result = evaluateDecision(item, file, snapshot);
    decisions.push(result.trace);
    return result.allowed;
  };

  for (const file of context.changedFiles) {
    if (!context.shouldScanContent(file.path) || isMarkdown(file.path) || isAuditInfrastructureFile(file.path, context)) {
      continue;
    }
    // 纯无新增行的删除项直接跳过，避免抓取已删文件无效快照；有新增/??/重命名/二进制仍保留完整校验。
    if (typeof context.hasAddedLines === 'function' && !context.hasAddedLines(file)) {
      continue;
    }
    const content = context.getChangedText(file);
    let currentSource;
    for (const item of context.config.securityCriticalPatterns) {
      if (item === defaultRandomnessPattern) {
        if (!item.pattern.test(content)) continue;
        if (currentSource === undefined) {
          const absolutePath = path.join(context.root, file.path);
          currentSource = fs.existsSync(absolutePath)
            ? safeReadFile(absolutePath, context.config.maxReadableBytes)
            : '';
        }
        const classified = classifyRandomness(content, randomnessSnapshots(context, file, currentSource), file.path);
        const isAllowed = classified.hasSensitive && decide(item, file.path);
        if (classified.hasUnknown && !classified.hasSensitive) {
          decisions.push({ path: file.path, pattern: 'default-other', subtype: null, entries: [], decision: 'not-applicable', reason: 'unknown-randomness' });
        }
        if (classified.hasUnknown) randomnessWarnings.push({ file: file.path, locations: classified.unknown });
        if (classified.hasSensitive) {
          if (isAllowed) {
            allowed.push(`${file.path} (${item.label})`);
          } else {
            randomnessFailures.push({ file: file.path, locations: classified.sensitive });
          }
        }
        continue;
      }
      if (item.label === '危险 shell 执行') {
        if (item.pattern.global || item.pattern.sticky) item.pattern.lastIndex = 0;
        if (!item.pattern.test(content)) continue;
        if (item.pattern.global || item.pattern.sticky) item.pattern.lastIndex = 0;
        const shellResult = evaluateDangerousShellSnapshot({
          context,
          file,
          item,
          content,
          decide: (snapshot) => evaluateDecision(item, file.path, snapshot),
        });
        if (shellResult.decision?.trace) decisions.push(shellResult.decision.trace);
        if (shellResult.matched) {
          if (shellResult.safe) continue;
          if (shellResult.allowed) allowed.push(`${file.path} (${item.label})`);
          else matches.push(`${file.path} (${item.label})`);
          continue;
        }
      }
      if (!item.pattern.test(content)) continue;
      const match = `${file.path} (${item.label})`;
      if (decide(item, file.path)) {
        allowed.push(match);
      } else {
        matches.push(match);
      }
    }
  }

  const results = [];
  if (randomnessWarnings.length > 0) {
    const locations = randomnessWarnings.flatMap((item) => item.locations);
    results.push(warning({
      id: 'security-critical-keywords',
      message: `非密码学随机源，尚未确认用途：${randomnessWarnings.map((item) => item.file).join(', ')}`,
      files: randomnessWarnings.map((item) => item.file),
      source: source(context, 'security') || source(context, 'coding'),
      suggestion: '核实实际用途；用于安全用途时改用密码学安全随机源。',
      tags: ['randomness'],
      details: securityDetails(decisions, locations, context.config.securityCriticalPatterns),
    }));
  }
  if (randomnessFailures.length > 0) {
    const locations = randomnessFailures.flatMap((item) => item.locations);
    results.push(failure({
      id: 'security-critical-keywords',
      message: `安全敏感命名目标使用非密码学随机源，命中静态策略：${randomnessFailures.map((item) => item.file).join(', ')}`,
      files: randomnessFailures.map((item) => item.file),
      source: source(context, 'security') || source(context, 'coding'),
      suggestion: '核实目标用途；用于安全用途时改用密码学安全随机源。',
      tags: ['security', 'randomness'],
      details: securityDetails(decisions, locations, context.config.securityCriticalPatterns),
    }));
  }
  if (allowed.length > 0) {
    results.push(warning({
      id: 'security-critical-keywords',
      message: `安全红线命中 allowlist，请人工复核：${allowed.join(', ')}`,
      files: allowed.map((match) => match.split(' ')[0]),
      source: source(context, 'security') || source(context, 'coding'),
      suggestion: '确认 allowlist 仅用于测试夹具或明确的非生产样例，禁止放行真实密钥或生产配置。',
      tags: ['security', 'allowlist'],
      details: securityDetails(decisions, null, context.config.securityCriticalPatterns),
    }));
  }
  if (matches.length > 0) {
    results.push(failure({
      id: 'security-critical-keywords',
      message: `检测到企业级安全红线内容：${matches.join(', ')}`,
      files: matches.map((match) => match.split(' ')[0]),
      source: source(context, 'security') || source(context, 'coding'),
      suggestion: '删除真实凭据、禁用危险执行或改用受控测试夹具；确需例外时配置窄范围 ruleAllowlist。',
      tags: ['security'],
      details: securityDetails(decisions, null, context.config.securityCriticalPatterns),
    }));
  }
  return results;
}

function checkDiscouragedKeywords(context) {
  const matches = matchPatternsInChangedText(context, context.config.discouragedPatterns, (file) => {
    return context.shouldScanCodeContent(file) && !isAuditInfrastructureFile(file, context);
  });
  if (matches.length === 0) return null;
  return warning(`检测到当前阶段不建议优先开发的内容：${matches.join(', ')}`, source(context, 'mvp'));
}

function checkRiskyFileNames(context) {
  const riskyFiles = context.changedFiles
    .filter(isAddedFile)
    .map((file) => file.path)
    .filter((file) => context.config.riskyFileNamePatterns.some((pattern) => pattern.test(file)));

  if (riskyFiles.length === 0) return null;
  return warning(`新增文件名看起来像框架/管理器/系统抽象，请确认不是过度设计：${riskyFiles.join(', ')}`, source(context, 'mvp'));
}

function checkRuleAllowlistExpiry(context) {
  const expired = [];
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);

  for (const [index, rule] of (Array.isArray(context.config.ruleAllowlist) ? context.config.ruleAllowlist : []).entries()) {
    if (!rule || typeof rule !== 'object' || !rule.expires) continue;
    const raw = String(rule.expires).trim();
    const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) continue;
    const expiry = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
    if (Number.isNaN(expiry.getTime()) || expiry >= today) continue;
    expired.push(`${rule.id || `rule-${index}`} expires=${raw}`);
  }

  if (expired.length === 0) return null;
  return warning({
    id: 'rule-allowlist-expiry',
    message: `ruleAllowlist 存在已过期条目：${expired.join(', ')}`,
    source: source(context, 'audit'),
    suggestion: '删除过期豁免，或在重新评审后更新 expires 日期并保留 reason。',
    tags: ['audit', 'allowlist'],
  });
}

function checkForbiddenPaths(context) {
  return collectPatternPathResults(
    context,
    context.config.forbiddenPathPatterns,
    '检测到禁止或不建议提交的路径',
    source(context, 'git'),
  );
}

function checkSensitiveFiles(context) {
  const matches = context.filePaths.filter((file) => {
    const fileConfig = getFileConfig(context, file);
    return fileConfig.sensitiveFilePatterns.some((pattern) => pattern.test(file));
  });
  if (matches.length === 0) return null;
  return failure(`检测到疑似敏感文件，禁止提交：${matches.join(', ')}`, source(context, 'git'));
}

function checkToolScriptHeader(context) {
  const config = context.config.toolScriptHeader || {};
  if (!config.enabled) return null;

  const rootDirs = config.rootDirs || [];
  const extensions = new Set((config.extensions || []).map((ext) => ext.toLowerCase()));
  const badScripts = context.changedFiles
    .filter(isAddedFile)
    .map((file) => file.path)
    .filter((file) => rootDirs.some((dir) => file.startsWith(dir)))
    .filter((file) => extensions.has(path.extname(file).toLowerCase()))
    .filter((file) => {
      const absolute = path.join(context.root, file);
      if (!fs.existsSync(absolute)) return false;
      const content = safeReadFile(absolute, context.config.maxReadableBytes);
      return !content.startsWith('#!') && !content.trimStart().startsWith('/**');
    });

  if (badScripts.length === 0) return null;
  return config.level === 'failure'
    ? failure(`新增工具脚本缺少文件头用途说明：${badScripts.join(', ')}`, source(context, 'coding'))
    : warning(`新增工具脚本缺少文件头用途说明：${badScripts.join(', ')}`, source(context, 'coding'));
}

function checkProtectedDocumentSync(context) {
  const protectedSourceChanges = context.filePaths.filter((file) =>
    classifyProtectedChange(file, context) === 'source' && !isMarkdown(file));
  if (protectedSourceChanges.length === 0) return null;

  const hasDocChange = context.filePaths.some((file) => {
    const fileConfig = getFileConfig(context, file);
    return fileConfig.protectedDocDirs.some((dir) => file.startsWith(dir))
      && canUseAsChangedEvidencePath(context, file);
  });
  if (hasDocChange) {
    return pass('检测到受保护源码变更并包含对应文档变更。', source(context, 'audit'));
  }

  return resultForLevel(
    context,
    'protectedDocumentSync',
    context.config.protectedSourceDocMessage,
    source(context, 'audit'),
  );
}

function checkConstantsUsage(context) {
  const matches = [];
  const hints = Array.isArray(context.config.constantsIdentifierHints)
    ? context.config.constantsIdentifierHints.filter((item) => typeof item === 'string' && item.trim())
    : [];
  for (const file of context.changedFiles) {
    const fileConfig = getFileConfig(context, file.path);
    if (!fileConfig.magicNumberPattern) continue;
    if (!fileConfig.protectedDirs.some((dir) => file.path.startsWith(dir))) continue;
    if (fileConfig.protectedDocDirs.some((dir) => file.path.startsWith(dir))) continue;
    if (!context.shouldScanCodeContent(file.path)) continue;
    const content = context.getChangedText(file);
    const hasConfiguredConstantsHint = hints.some((hint) => content.includes(hint));
    if (fileConfig.magicNumberPattern.test(content) && !hasConfiguredConstantsHint) {
      matches.push(file.path);
    }
  }

  if (matches.length === 0) return null;
  return warning(`检测到疑似硬编码数值阈值，请优先使用配置常量：${matches.join(', ')}`, source(context, 'coding'));
}

function checkStaleReferences(context) {
  const matches = matchPatternsInChangedText(context, context.config.staleReferencePatterns, (file) => {
    return context.shouldScanContent(file) && !isAuditInfrastructureFile(file, context);
  });
  if (matches.length === 0) return null;
  return failure(`检测到过期路径或旧命令引用：${matches.join(', ')}`, source(context, 'directory'));
}

function checkDirectDependencyBoundary(context) {
  const results = [];

  for (const rule of context.config.directDependencyRules) {
    const invalidFiles = [];
    for (const file of context.changedFiles) {
      const fileConfig = getFileConfig(context, file.path);
      if (!context.shouldScanCodeContent(file.path)) continue;
      if (!rule.scopeDirs.some((dir) => file.path.startsWith(dir))) continue;
      if (rule.allowedDirs.some((dir) => file.path.startsWith(dir))) continue;
      if (fileConfig.directDependencyRules.length === 0) continue;
      const content = context.getChangedText(file);
      if (rule.pattern.test(content)) {
        invalidFiles.push(file.path);
      }
    }

    if (invalidFiles.length > 0) {
      results.push(failure(`${rule.message}：${invalidFiles.join(', ')}`, rule.source || source(context, 'architecture')));
    }
  }

  return results;
}

function checkEventBoundary(context) {
  const matches = [];
  for (const file of context.changedFiles) {
    const fileConfig = getFileConfig(context, file.path);
    if (!fileConfig.eventBoundaryPattern) continue;
    if (!context.shouldScanCodeContent(file.path)) continue;
    const content = context.getChangedText(file);
    if (fileConfig.eventBoundaryPattern.test(content) && !content.includes(fileConfig.eventBoundaryRequiredText)) {
      matches.push(file.path);
    }
  }

  if (matches.length === 0) return null;
  return resultForLevel(
    context,
    'eventBoundary',
    `检测到疑似绕过事件系统的用法，请确认是否符合事件规范：${matches.join(', ')}`,
    source(context, 'event'),
  );
}

function checkEslintConfigured(context) {
  if (!context.config.eslintCheck?.enabled) {
    return null;
  }

  const hasPackage = fileExists(context.root, 'package.json');
  const candidates = Array.isArray(context.config.eslintCheck?.configFileCandidates)
    && context.config.eslintCheck.configFileCandidates.length > 0
    ? context.config.eslintCheck.configFileCandidates
    : [
      'eslint.config.js',
      'eslint.config.cjs',
      'eslint.config.mjs',
      '.eslintrc',
      '.eslintrc.js',
      '.eslintrc.cjs',
      '.eslintrc.json',
      '.eslintrc.yaml',
      '.eslintrc.yml',
    ];
  const hasConfig = candidates.some((file) => fileExists(context.root, file));

  if (hasPackage && hasConfig) {
    return pass('检测到 ESLint 工程配置，可使用 npm run lint 执行通用 JS 检查。', source(context, 'coding'));
  }

  return warning('未检测到完整 ESLint 配置，建议保留轻量 lint 脚本用于通用 JS 检查。', source(context, 'coding'));
}

function checkCommitMessage(context) {
  if (!context.config.commitMessagePattern) return null;

  const message = context.getCommitMessage();
  if (!message) return null;

  const firstLine = message.split(/\r?\n/).find((line) => line.trim()) || '';
  if (!context.config.commitMessagePattern.test(firstLine.trim())) {
    return failure(`提交信息格式不符合规范：${firstLine}`, source(context, 'git'));
  }

  return pass(`提交信息格式符合规范：${firstLine}`, source(context, 'git'));
}

function checkExternalTools(context) {
  const tools = context.config.externalTools || {};
  const results = [];

  for (const [name, tool] of Object.entries(tools)) {
    if (!tool?.enabled) continue;
    const availability = checkToolAvailability(context, tool);
    if (!availability.available) {
      results.push(resultForExplicitLevel(
        tool.missingToolLevel || 'warning',
        {
          id: `external-tool.${name}.missing`,
          message: `外部工具 ${name} 未安装或不可用：${availability.reason}`,
          source: source(context, 'audit'),
          suggestion: '安装对应工具，或在本地关闭该 externalTools 配置；默认轻量审计不应依赖外部工具。',
          tags: ['external-tool'],
        },
      ));
      continue;
    }

    const outcome = spawnSync(tool.command, tool.args || [], {
      cwd: context.root,
      encoding: 'utf8',
      shell: false,
      timeout: tool.timeoutMs || 30000,
    });
    const output = [outcome.stdout, outcome.stderr].filter(Boolean).join('\n').trim();
    if (outcome.status === 0) {
      results.push(pass({
        id: `external-tool.${name}`,
        message: `外部工具 ${name} 检查通过。`,
        source: source(context, 'audit'),
        suggestion: output ? truncate(output) : '',
        tags: ['external-tool'],
      }));
    } else {
      results.push(resultForExplicitLevel(
        tool.level || 'warning',
        {
          id: `external-tool.${name}`,
          message: `外部工具 ${name} 检查未通过，退出码：${outcome.status ?? 'unknown'}`,
          source: source(context, 'audit'),
          suggestion: output ? truncate(output) : '查看工具输出并修复对应问题。',
          tags: ['external-tool'],
        },
      ));
    }
  }

  return results;
}

function checkAuditOnlyChange(context) {
  if (!isDocsOrAuditInfrastructureChange(context)) return null;
  return pass('本次仅修改文档或审计脚本。', source(context, 'git'));
}

function matchPatternsInChangedText(context, patterns, shouldScan) {
  if (!Array.isArray(patterns) || patterns.length === 0) return [];
  const matches = [];

  for (const file of context.changedFiles) {
    if (!shouldScan(file.path)) continue;
    if (typeof context.hasAddedLines === 'function' && !context.hasAddedLines(file)) continue;
    const content = context.getChangedText(file);
    if (!content) continue;
    for (const item of patterns) {
      if (item.pattern.test(content)) {
        matches.push(`${file.path} (${item.label})`);
      }
    }
  }

  return matches;
}

function collectPatternPathResults(context, patterns, messagePrefix, resultSource) {
  const failures = [];
  const warnings = [];

  for (const file of context.filePaths) {
    for (const item of patterns || []) {
      if (!item.pattern?.test(file)) continue;
      const match = `${file} (${item.label || item.pattern})`;
      if (item.level === 'warning') warnings.push(match);
      else failures.push(match);
    }
  }

  const results = [];
  if (failures.length > 0) {
    results.push(failure(`${messagePrefix}：${failures.join(', ')}`, resultSource));
  }
  if (warnings.length > 0) {
    results.push(warning(`${messagePrefix}：${warnings.join(', ')}`, resultSource));
  }
  return results;
}


function checkToolAvailability(context, tool) {
  if (tool.requiredDependency && !hasPackageDependency(context.root, tool.requiredDependency)) {
    return { available: false, reason: `缺少依赖 ${tool.requiredDependency}` };
  }
  if (tool.requiredBinary && !canRunCommand(tool.requiredBinary, ['--version'], context.root)) {
    return { available: false, reason: `缺少可执行文件 ${tool.requiredBinary}` };
  }
  if (!tool.requiredBinary && tool.command && !canRunCommand(tool.command, ['--version'], context.root)) {
    return { available: false, reason: `命令不可执行 ${tool.command}` };
  }
  return { available: true, reason: '' };
}

function hasPackageDependency(root, dependency) {
  const packageFile = path.join(root, 'package.json');
  if (!fs.existsSync(packageFile)) return false;
  const packageJson = JSON.parse(safeReadFile(packageFile));
  return Boolean(packageJson.dependencies?.[dependency] || packageJson.devDependencies?.[dependency]);
}

function canRunCommand(command, args, cwd) {
  const outcome = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    shell: false,
    timeout: 10000,
    stdio: 'ignore',
  });
  return !outcome.error;
}

function truncate(text, maxLength = 1000) {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}...`;
}

function isProtectedChange(file, context) {
  return classifyProtectedChange(file, context) === 'source';
}

function classifyProtectedChange(file, context) {
  const normalized = normalizePath(String(file || ''));
  if (isDocOpProofReference(normalized)) return 'doc-op';

  const fileConfig = getFileConfig(context, normalized);
  if (!isInAnyDir(normalized, fileConfig.protectedDirs)) return 'other';
  if (fileConfig.protectedDocDirs.some((dir) => normalized.startsWith(dir))) return 'document';
  return 'source';
}

function getProtectedChangeApprovals(protectedChanges, context) {
  const rules = Array.isArray(context.config.protectedChangeApprovals)
    ? context.config.protectedChangeApprovals
    : [];
  const approvals = [];

  for (const rule of rules) {
    const changedInScope = protectedChanges.filter((file) => {
      return (rule.scopeDirs || []).some((dir) => file.startsWith(dir));
    });
    if (changedInScope.length === 0) continue;

    const hasRequiredCompanion = (rule.requiredChangedFiles || []).some((file) => {
      return context.filePaths.includes(file);
    });
    const hasRequiredCompanionDir = (rule.requiredChangedDirs || []).some((dir) => {
      return context.filePaths.some((file) => file.startsWith(dir));
    });

    if (hasRequiredCompanion || hasRequiredCompanionDir) {
      approvals.push({
        name: rule.name || changedInScope.join(', '),
        files: changedInScope,
      });
    }
  }

  return approvals;
}

function isDocsOrAuditInfrastructureChange(context) {
  return context.filePaths.every((file) => {
    return isMarkdown(file) || isAuditInfrastructureFile(file, context);
  });
}

function isAuditInfrastructureFile(file, context) {
  return context.config.auditInfrastructureFiles.includes(file)
    || context.config.auditInfrastructureDirs.some((dir) => file.startsWith(dir));
}


/**
 * document-type-taxonomy（0021）：受管文档 front matter `type` 须属内置 30 封闭枚举或宿主
 * documentTypeTaxonomy.extraTypes 扩展集。仅消费 documentMap（document-gate 产出）、diff-scoped；
 * 迁移期 level=warning，现存偏差迁移完成后转 failure。内置枚举与 AIEP Core schema 解耦
 * （不改 aiep.front-matter.schema.json）。
 *
 * @param {import('../AuditContext.js').AuditContext} context
 * @returns {import('../RuleRunner.js').Result[]|null}
 */
function checkDocumentTypeTaxonomy(context) {
  const cfg = getDocumentTypeTaxonomyConfig(context.config);
  if (!cfg.enabled) return null;
  const documentMap = context.documentMap || {};
  const changedManaged = context.changedFiles
    .map((file) => ({ ...file, path: normalizePath(file.path) }))
    .filter((file) => documentMap[file.path]);
  if (changedManaged.length === 0) return null;

  const results = [];
  for (const file of changedManaged) {
    const meta = documentMap[file.path].metadata || {};
    const type = String(meta.type || '').trim();
    // 缺 type 由 document-gate.missing-required-field 管，本规则不重复报。
    if (!type || cfg.allowedTypes.has(type)) continue;
    results.push(resultForExplicitLevel(cfg.level, {
      id: 'document-type-taxonomy.unknown-type',
      message: `front matter type「${type}」不在封闭枚举内：${file.path}`,
      files: [file.path],
      source: source(context, 'directory'),
      suggestion: '取内置 30 枚举之一（doc.<x>），或在 AiAudit.config.js 的 documentTypeTaxonomy.extraTypes 登记新领域 type；type 定领域分类、与 template 结构松绑。',
      tags: ['docs', 'document-type-taxonomy'],
    }));
  }
  return results.length > 0 ? results : null;
}

module.exports = {
  configurableRules,
};
