const fs = require('fs');
const path = require('path');
const { LEVELS } = require('./Constants.js');
const { canonicalJsonV1, TrustLoopCanonicalError } = require('./TrustLoop/CanonicalJsonV1.js');
const { buildConfigTrustSnapshot } = require('./TrustLoop/ConfigSnapshot.js');
const {
  INPUT_SCHEMA_HASH_V1_CORE,
  computeConfigHashFromSnapshot,
  computeDcfAnchorHash,
  computeExecutionHash,
  computeInputHash,
  computeOutputHash,
  computeRuleSetHash,
  sortChangedFilesForInput,
} = require('./TrustLoop/Hashes.js');
const { levelToTrustStatus, worstLevelAmongItems, worstTrustStatus } = require('./TrustLoop/LevelMap.js');
const { buildOutputPayload } = require('./TrustLoop/OutputPayload.js');
const { runDcf } = require('./TrustLoop/Dcf.js');
const { writeTrustArtifacts } = require('./TrustLoop/WriteArtifacts.js');
const { resolveNumericId } = require('./TrustLoop/NumericIdRegistry.js');
// @aiep aiep-implementation-plan#feature/next06-constraints-fallback

// Closed-form core order: these stages are fixed and cannot be reconfigured.
const LOCKED_CORE_PRIORITIES = Object.freeze({
  'document-gate': 900,
  'aiaudit.template-binding': 880,
  'document-structured-rules': 850,
  'code-anchor-rules': 800,
  'cochange-rules': 750,
});

// §15.3.2 Rule Toggle 白名单：仅这两个 ruleId 可被禁用
const DISABLEABLE_RULE_IDS = Object.freeze(new Set([
  'document-rules.policy-must-bind-feature',
  'document-rules.policy-not-bound-by-feature',
]));

/**
 * §15.3.2: 从 config.rules 解析已禁用的 ruleId 集合。
 * @param {object} config
 * @returns {string[]}
 */
function resolveDisabledRuleIds(config) {
  const rules = config && config.rules;
  if (!rules || typeof rules !== 'object') return [];
  return Object.entries(rules)
    .filter(([, v]) => String(v).toLowerCase() === 'off')
    .map(([ruleId]) => String(ruleId).trim())
    .filter(Boolean);
}

/**
 * §15.3.2: 校验已禁用的 ruleId 是否都在白名单内。
 * @param {string[]} disabledRuleIds
 * @returns {string[]} 不在白名单内的非法 toggle
 */
function validateRuleToggleWhitelist(disabledRuleIds) {
  if (disabledRuleIds.length === 0) return [];
  return disabledRuleIds.filter((id) => !DISABLEABLE_RULE_IDS.has(id));
}

function resolveRulePriority(ruleName, configuredPriorities) {
  if (Object.prototype.hasOwnProperty.call(LOCKED_CORE_PRIORITIES, ruleName)) {
    return LOCKED_CORE_PRIORITIES[ruleName];
  }
  return typeof configuredPriorities[ruleName] === 'number' ? configuredPriorities[ruleName] : 50;
}

function readImplVersion(root) {
  try {
    const raw = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
    const j = JSON.parse(raw);
    if (j && typeof j.version === 'string' && j.version) return j.version;
  } catch (_) {
    /* ignore */
  }
  return '0.0.0';
}

async function checkTrustEnvironment(context) {
  if (!context.gitRepo) {
    return failure('当前目录不是 Git 仓库，无法执行 AI 开发审计。');
  }
  if (context.changedFiles.length === 0) {
    return pass('当前工作区没有可审计的 Git 变更。');
  }
  return undefined;
}

function participatesInAggregateWorst(trustStatus, aggregateStatus) {
  if (trustStatus === 'skipped') return false;
  if (aggregateStatus === 'fail') return trustStatus === 'fail';
  if (aggregateStatus === 'warning') return trustStatus === 'warning';
  return false;
}

function assignDecisionRoles(work, aggregateStatus, primaryRuleId) {
  for (const row of work) {
    if (row.status === 'skipped') {
      row.decisionRole = 'suppressed';
      continue;
    }
    if (row.ruleId === primaryRuleId) {
      row.decisionRole = 'primary';
      continue;
    }
    const participates = participatesInAggregateWorst(row.status, aggregateStatus);
    if (row.status === 'fail' && participates) {
      row.decisionRole = 'contributing';
      continue;
    }
    row.decisionRole = 'suppressed';
  }
  return [];
}

function computeConsistencyState(dcfResult, primaryRuleStatus, aggregateStatus) {
  if (dcfResult.status === 'fail') return 'inconsistent';
  if (
    primaryRuleStatus === 'pass'
    && aggregateStatus === 'fail'
    && dcfResult.status === 'pass'
  ) {
    return 'weak-consistent';
  }
  return 'consistent';
}

async function runRules(rules, context) {
  const isNoGit = !context.gitRepo;
  const isNoChanges = context.gitRepo && context.changedFiles.length === 0;

  let configCanonStr;
  let configHash;
  try {
    const snapshot = buildConfigTrustSnapshot(context.config);
    configCanonStr = canonicalJsonV1(snapshot);
    configHash = computeConfigHashFromSnapshot(snapshot);
  } catch (e) {
    if (e instanceof TrustLoopCanonicalError) {
      const msg = `Trust Loop 配置规范化失败（${e.reasonCode}）：${e.message}`;
      const report = createReport(context, [failure(msg)]);
      return {
        ...report,
        runtime: computeRuntimeBlock(context, []),
        trustLoop: {
          trustLoopProfile: 'v1.3-core',
          runOutcome: 'fail',
          aggregateStatus: 'fail',
          dcf: { status: 'fail', reasonCode: e.reasonCode, violations: [msg] },
          consistencyState: 'inconsistent',
          exitCodePolicy: 'fail-only-v1',
          scopeBreakdown: { 'document-gate': { worst: 'fail', count: 1 } },
        },
      };
    }
    throw e;
  }

  const changedSorted = sortChangedFilesForInput(context.changedFiles);
  const inputHash = computeInputHash(changedSorted, configCanonStr);
  const runId = `osfile://${inputHash}`;
  const implVersion = readImplVersion(context.root);
  const priorities = context.config.trustLoopRulePriorities || {};

  const trustContracts = [
    { name: '__trust_environment', priority: 1000, check: checkTrustEnvironment },
    ...rules.map((r) => ({
      name: r.name,
      priority: resolveRulePriority(r.name, priorities),
      check: r.check,
      runOnNoChanges: r.runOnNoChanges,
      changeDriven: r.changeDriven,
    })),
  ].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  const orderedContracts = trustContracts.map((c) => ({ ruleId: c.name, priority: c.priority }));
  const ruleSetHash = computeRuleSetHash(orderedContracts, configHash);
  const rulesCount = orderedContracts.length;

  const allResults = [];
  const work = [];

  // §15.3.2: 统一 Rule Toggle — 白名单校验
  const disabledRuleIds = resolveDisabledRuleIds(context.config);
  const invalidToggles = validateRuleToggleWhitelist(disabledRuleIds);
  let hasInvalidToggle = false;
  if (invalidToggles.length > 0) {
    for (const invalidId of invalidToggles) {
      const msg = `尝试禁用不在白名单内的 ruleId「${invalidId}」；§15.3.2 仅允许禁用 policy-must-bind-feature / policy-not-bound-by-feature。`;
      allResults.push(normalizeResult(failure({
        id: 'document-gate.invalid-rule-toggle',
        message: msg,
        source: 'aiep-core',
        tags: ['docs', 'document-gate'],
      })));
      // 从禁用列表中移除非法项，防止其被实际禁用
      disabledRuleIds.splice(disabledRuleIds.indexOf(invalidId), 1);
    }
    hasInvalidToggle = true;
  }

  for (const rule of trustContracts) {
    const ruleStartMs = Date.now();
    const ruleId = rule.name;
    const implementationRef = `ConfigurableRules:${ruleId}`;
    const executionHash = computeExecutionHash(ruleId, implVersion, configHash, implementationRef);

    let normalizedItems = [];
    let trustStatus;
    let skipReason = null;

    if (ruleId !== '__trust_environment' && isNoGit) {
      trustStatus = 'skipped';
      skipReason = 'NOT_GIT_REPO';
    } else if (ruleId !== '__trust_environment' && isNoChanges && !shouldRunOnNoChanges(rule, context)) {
      trustStatus = 'skipped';
      skipReason = 'NO_CHANGED_FILES';
    } else if (rule.changeDriven === true && context.options?.auditAll) {
      // F-05：变更驱动规则在全量模式必然误报（全部跟踪文件被视为变更集），声明式豁免。
      trustStatus = 'skipped';
      skipReason = 'AUDIT_ALL_MODE';
    } else {
      let output;
      try {
        const ruleContext = getRuleContext(context, ruleId);
        output = await rule.check(ruleContext);
      } catch (err) {
        const text = err && err.message ? String(err.message) : String(err);
        normalizedItems = [normalizeResult(withRuleId(failure(`规则执行异常：${text}`), ruleId))];
        trustStatus = levelToTrustStatus(LEVELS.FAILURE);
      }

      if (trustStatus === undefined) {
        if (output === undefined || output === null) {
          if (ruleId === '__trust_environment') {
            trustStatus = 'skipped';
            skipReason = 'TRUST_PIPELINE_ACTIVE';
          } else {
            trustStatus = 'skipped';
            skipReason = 'NO_OUTPUT';
          }
        } else if (Array.isArray(output)) {
          const arr = output.filter(Boolean).map((item) => normalizeResult(withRuleId(item, ruleId)));
          if (arr.length === 0) {
            // F-03：空数组 = 规则执行了但零发现（ran），与 null = 不适用（skipped/NO_OUTPUT）区分。
            trustStatus = 'pass';
          } else {
            normalizedItems = arr;
            trustStatus = levelToTrustStatus(worstLevelAmongItems(normalizedItems));
          }
        } else {
          normalizedItems = [normalizeResult(withRuleId(output, ruleId))];
          trustStatus = levelToTrustStatus(worstLevelAmongItems(normalizedItems));
        }
      }

      if (trustStatus !== 'skipped') {
        // §15.3.2: 替换被禁用的 ruleId 条目为 skipped
        if (disabledRuleIds.length > 0 && normalizedItems.length > 0) {
          normalizedItems = applyRuleToggle(normalizedItems, disabledRuleIds);
          // 重新计算 trustStatus（因为禁用的条目被移除了）
          if (normalizedItems.every((it) => it.level === 'skipped')) {
            trustStatus = 'skipped';
          } else if (normalizedItems.length === 0) {
            trustStatus = 'skipped';
            skipReason = 'disabled-by-config';
          }
        }
        allResults.push(...normalizedItems);
      }
    }

    if (trustStatus === 'skipped') {
      normalizedItems = [];
    }

    let templateBindingForProof;
    if (ruleId === 'aiaudit.template-binding' && trustStatus !== 'skipped' && context._proofTemplateBinding) {
      templateBindingForProof = context._proofTemplateBinding;
    }

    context._commandTelemetry?.recordRule({
      ruleId,
      durationMs: trustStatus === 'skipped' ? 0 : Date.now() - ruleStartMs,
      status: trustStatus,
      skipReasonCode: skipReason || '',
    });

    work.push({
      ruleId,
      priority: rule.priority,
      status: trustStatus,
      skipReason,
      items: normalizedItems,
      executionHash,
      inputHash,
      runId,
      implementationRef,
      inputSchemaHash: INPUT_SCHEMA_HASH_V1_CORE,
      configHash,
      version: implVersion,
      templateBinding: templateBindingForProof,
    });
  }

  let aggregateStatus = 'pass';
  for (const row of work) {
    if (row.status === 'skipped') continue;
    aggregateStatus = worstTrustStatus(aggregateStatus, row.status);
  }

  const nonSkipped = work.filter((w) => w.status !== 'skipped');
  const sortedNonSkipped = [...nonSkipped].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0;
  });
  const primaryRow = sortedNonSkipped[0];
  const primaryRuleId = primaryRow ? primaryRow.ruleId : '';
  const primaryRuleStatus = primaryRow ? primaryRow.status : '';

  const roleViolations = assignDecisionRoles(work, aggregateStatus, primaryRuleId);
  const runOutcome = aggregateStatus;

  const dcfEntries = work.map((w) => ({
    ruleId: w.ruleId,
    status: w.status,
    decisionRole: w.decisionRole,
    priority: w.priority,
    skipReason: w.skipReason,
    executionHash: w.executionHash,
  }));

  const expectedRuleIds = trustContracts.map((c) => c.name);
  const orderedExecutionHashes = work.map((w) => w.executionHash);

  const dcf = runDcf({
    runOutcome,
    aggregateStatus,
    primaryRuleId,
    primaryRuleStatus,
    entries: dcfEntries,
    roleViolations,
    expectedRuleIds,
    orderedExecutionHashes,
  });

  const dcfAnchorHash = computeDcfAnchorHash({
    ruleSetHash,
    configHash,
    runOutcome,
    aggregateStatus,
    primaryRuleId,
    primaryRuleStatus,
    entries: dcfEntries,
    expectedRuleIds,
  });

  const consistencyState = computeConsistencyState(dcf, primaryRuleStatus, aggregateStatus);
  const scopeBreakdown = computeScopeBreakdown(work);

  // §17: Profile 加载错误处理（archived / conflicting profiles → 结构级 failure）
  const profileErrors = Array.isArray(context.config._profileErrors) ? context.config._profileErrors : [];
  for (const errMsg of profileErrors) {
    if (errMsg.startsWith('document-gate.archived-profile')) {
      allResults.push(normalizeResult(failure({
        id: 'document-gate.archived-profile',
        message: errMsg,
        source: 'aiep-core',
        tags: ['docs', 'document-gate'],
      })));
      aggregateStatus = 'fail';
      if (!scopeBreakdown['document-gate']) scopeBreakdown['document-gate'] = { worst: 'pass', count: 0 };
      scopeBreakdown['document-gate'].worst = 'fail';
      scopeBreakdown['document-gate'].count += 1;
    } else if (errMsg.startsWith('[deprecation]')) {
      allResults.push(normalizeResult({
        level: 'warning',
        id: 'document-gate.deprecated-profile',
        message: errMsg,
        source: 'aiep-core',
        tags: ['docs', 'document-gate'],
      }));
    } else if (errMsg.includes('互斥')) {
      allResults.push(normalizeResult(failure({
        id: 'document-gate.conflicting-profiles',
        message: errMsg,
        source: 'aiep-core',
        tags: ['docs', 'document-gate'],
      })));
      aggregateStatus = 'fail';
      if (!scopeBreakdown['document-gate']) scopeBreakdown['document-gate'] = { worst: 'pass', count: 0 };
      scopeBreakdown['document-gate'].worst = 'fail';
      scopeBreakdown['document-gate'].count += 1;
    }
  }

  // §15.3.2: 非法 toggle 视为 document-gate 结构级失败
  if (hasInvalidToggle) {
    if (!scopeBreakdown['document-gate']) scopeBreakdown['document-gate'] = { worst: 'pass', count: 0 };
    scopeBreakdown['document-gate'].worst = 'fail';
    scopeBreakdown['document-gate'].count += 1;
    aggregateStatus = 'fail';
  }

  // §26.3 / AIEP-G-11: cross-MAJOR coexistence → 结构级 failure（须在 createReport 前）
  const multiProtocolResult = checkMultiProtocol(context);
  const multiProtocol = multiProtocolResult ? multiProtocolResult.multiProtocol || true : false;
  const crossMajor = multiProtocolResult && multiProtocolResult.crossMajor;
  if (crossMajor) {
    allResults.push(normalizeResult(failure({
      id: 'document-gate.cross-major-coexistence',
      message: `同一次 run 内检测到不同 protocol MAJOR 版本的受管文档共存：${(multiProtocolResult.majors || []).join(', ')}`,
      source: 'aiep-core',
      tags: ['docs', 'document-gate'],
    })));
    aggregateStatus = 'fail';
    if (!scopeBreakdown['document-gate']) scopeBreakdown['document-gate'] = { worst: 'pass', count: 0 };
    scopeBreakdown['document-gate'].worst = 'fail';
    scopeBreakdown['document-gate'].count += 1;
  }

  const proofRows = work.map((w) => {
    const outputPayload = buildOutputPayload(w.ruleId, w.status, w.skipReason, w.items, {
      templateBinding: w.templateBinding,
    });
    const outputHash = computeOutputHash(outputPayload);
    return {
      runId: w.runId,
      ruleId: w.ruleId,
      numericId: resolveNumericId(w.ruleId),
      inputHash: w.inputHash,
      outputHash,
      status: w.status,
      executionHash: w.executionHash,
      decisionRole: w.decisionRole,
      skipReason: w.status === 'skipped' ? w.skipReason : null,
    };
  });

  const report = createReport(context, allResults);
  const trustLoopEmptyContracts = trustContracts.length === 0;

  const entriesHash = computeEntriesHashForManifest(proofRows);

  const manifest = {
    protocol: 'aiep@1.0',
    version: '1.0.0',
    runId,
    gitHead: context.gitHead || undefined,
    configHash,
    digestAlgorithm: 'sha256',
    rulesCount,
    decision: aggregateStatus === 'fail' ? 'FAIL' : (aggregateStatus === 'warning' ? 'WARN' : 'PASS'),
    primaryRuleId,
    datetime: new Date().toISOString(),
    entriesHash,
    multiProtocol,
    // 保留兼容字段
    trustLoopProfile: 'v1.3-core',
    trustLoopLockLevel: 2,
    inputHash,
    ruleSetHash,
    dcfAnchorHash,
    execution: { orderedContracts },
    aggregateStatus,
    runOutcome,
    primaryRuleStatus,
    consistencyState,
    dcf,
    exitCodePolicy: 'fail-only-v1',
    trustLoopEmptyContracts,
    scopeBreakdown,
  };

  let artifactPaths = null;
  const { isTrustLoopArtifactsDisabled } = require('./TrustLoop/TrustLoopEnv.js');
  if (!isTrustLoopArtifactsDisabled()) {
    context._commandTelemetry?.phaseStart('artifacts');
    artifactPaths = writeTrustArtifacts({
      repoRoot: context.root,
      inputHash,
      runId,
      proofRows,
      manifest,
      digestAlgorithm: 'sha256',
    });
    context._commandTelemetry?.phaseEnd('artifacts');
  }

  return {
    ...report,
    runtime: computeRuntimeBlock(context, work),
    trustLoop: {
      trustLoopProfile: 'v1.3-core',
      trustLoopLockLevel: 2,
      runId,
      inputHash,
      configHash,
      ruleSetHash,
      rulesCount,
      dcfAnchorHash,
      execution: { orderedContracts },
      aggregateStatus,
      runOutcome,
      primaryRuleId,
      primaryRuleStatus,
      consistencyState,
      dcf,
      exitCodePolicy: 'fail-only-v1',
      trustLoopEmptyContracts,
      artifactPaths,
      scopeBreakdown,
    },
  };
}

function getRuleContext(context, ruleId) {
  const session = context?.auditSession;
  if (session && typeof session.getRuleContext === 'function') {
    return session.getRuleContext(ruleId, context);
  }
  return context;
}

function shouldRunOnNoChanges(rule, context) {
  if (!rule || !rule.runOnNoChanges) return false;
  if (typeof rule.runOnNoChanges === 'function') {
    return Boolean(rule.runOnNoChanges(context));
  }
  return Boolean(rule.runOnNoChanges);
}

/**
 * AIEP §14.1 / §14.3: 按 ruleId 前缀解析 scope。
 * structural → exit code 2; business → exit code 1; engine → exit code 3.
 */
function resolveScope(ruleId) {
  const id = String(ruleId || '');
  // document-gate: both 'document-gate' (rule group) and 'document-gate.xxx' (diagnostic)
  if (id === 'document-gate' || id.startsWith('document-gate.') || id === 'aiaudit.template-binding' || id === '__trust_environment') {
    return 'document-gate';
  }
  // document-rules: both 'document-structured-rules' (rule group) and 'document-rules.xxx' (diagnostic)
  if (id === 'document-structured-rules' || id.startsWith('document-rules.')) return 'document-rules';
  // code-anchor: both 'code-anchor-rules' (rule group) and 'code-anchor.xxx' (diagnostic)
  if (id === 'code-anchor-rules' || id.startsWith('code-anchor.')) return 'code-anchor';
  // cochange: both 'cochange-rules' (rule group) and 'cochange.xxx' / 'aiep-cochange.xxx' (diagnostic)
  if (id === 'cochange-rules' || id.startsWith('cochange.') || id.startsWith('aiep-cochange.')) return 'cochange';
  return 'project';
}

function computeScopeBreakdown(work) {
  const breakdown = {};
  for (const row of work) {
    const scope = resolveScope(row.ruleId);
    if (!breakdown[scope]) breakdown[scope] = { worst: 'pass', count: 0 };
    breakdown[scope].count += 1;
    if (row.status === 'fail') breakdown[scope].worst = 'fail';
    else if (row.status === 'warning' && breakdown[scope].worst !== 'fail') breakdown[scope].worst = 'warning';
  }
  return breakdown;
}

// MetaAudit P0-2/P0-3/P1-8：在 audit 输出顶部声明 effective 配置与 scope 运行状态，
// 避免 includePatterns 收窄、requireManagedMarkdown=OFF、scope 全部被 skip 时静默通过。
function computeRuntimeBlock(context, work) {
  const docGateConfig = (context && context.config && context.config.documentGate) || {};
  const includePatternsRaw = Array.isArray(docGateConfig.includePatterns) ? docGateConfig.includePatterns : [];
  const includePatterns = {
    count: includePatternsRaw.length,
    narrowed: includePatternsRaw.length > 0,
    patterns: includePatternsRaw.map((p) => (p instanceof RegExp ? p.toString() : String(p))),
  };
  const requireManagedMarkdownEnabled = docGateConfig.requireManagedMarkdown === true;
  const filePaths = (context && Array.isArray(context.filePaths)) ? context.filePaths : [];
  const markdownInChangeSet = filePaths.filter((f) => /\.md$/i.test(f)).length;
  // F-01：关键策略键来源层（来自 AuditConfig 合并探测），让宿主看清 ON/OFF 来自哪一层。
  const criticalSources = (context && context.config && context.config._criticalPolicySources) || {};
  const rmmSource = criticalSources['documentGate.requireManagedMarkdown']
    ? criticalSources['documentGate.requireManagedMarkdown'].source
    : null;
  const requireManagedMarkdown = {
    enabled: requireManagedMarkdownEnabled,
    markdownInChangeSet,
    source: rmmSource,
  };
  const coverage = context.coverage || {
    mode: context.options?.auditAll ? 'audit-all' : 'changed-set',
    only: [],
    totalFilesBeforeOnly: filePaths.length,
    filesAfterOnly: filePaths.length,
  };
  const configHealth = context.configHealth || null;

  const scopeRollup = {};
  for (const row of (Array.isArray(work) ? work : [])) {
    const scope = resolveScope(row.ruleId);
    if (!scopeRollup[scope]) {
      scopeRollup[scope] = { status: 'skipped', ranCount: 0, skippedCount: 0, skipReasons: new Set() };
    }
    if (row.status === 'skipped') {
      scopeRollup[scope].skippedCount += 1;
      if (row.skipReason) scopeRollup[scope].skipReasons.add(String(row.skipReason));
    } else {
      scopeRollup[scope].ranCount += 1;
      scopeRollup[scope].status = 'ran';
    }
  }
  const scopeStatus = {};
  for (const [scope, info] of Object.entries(scopeRollup)) {
    scopeStatus[scope] = {
      status: info.status,
      ranCount: info.ranCount,
      skippedCount: info.skippedCount,
      skipReasons: Array.from(info.skipReasons).sort(),
    };
  }

  return { coverage, includePatterns, requireManagedMarkdown, configHealth, scopeStatus };
}

/**
 * §15.3.2: 将被禁用的 ruleId 条目替换为 skipped（每文档至少一条留痕）。
 */
function applyRuleToggle(items, disabledRuleIds) {
  const disabledSet = new Set(disabledRuleIds);
  const kept = [];
  const disabledByFile = new Map(); // ruleId → Set<file>

  for (const item of items) {
    const id = item && item.id ? String(item.id) : '';
    if (disabledSet.has(id)) {
      const file = item && item.file ? String(item.file) : '';
      if (!disabledByFile.has(id)) disabledByFile.set(id, new Set());
      if (file) disabledByFile.get(id).add(file);
    } else {
      kept.push(item);
    }
  }

  // 为被禁用的 ruleId 生成 skipped 条目（每文件一条）
  const skipped = [];
  for (const [ruleId, files] of disabledByFile) {
    for (const file of files) {
      skipped.push({
        level: 'skipped',
        id: ruleId,
        reason: 'disabled-by-config',
        file,
        message: `ruleId ${ruleId} 已通过 config.rules 禁用。`,
        source: 'aiep-core',
        tags: ['docs', 'rule-toggle'],
      });
    }
    // 如果没有任何文件关联，至少生成一条无文件条目
    if (files.size === 0) {
      skipped.push({
        level: 'skipped',
        id: ruleId,
        reason: 'disabled-by-config',
        message: `ruleId ${ruleId} 已通过 config.rules 禁用。`,
        source: 'aiep-core',
        tags: ['docs', 'rule-toggle'],
      });
    }
  }

  return [...kept, ...skipped];
}

function withRuleId(item, id) {
  if (typeof item === 'object' && item !== null && item.id) return item;
  if (typeof item === 'object' && item !== null) return { ...item, id };
  return item;
}

function createReport(context, results) {
  const normalizedResults = results.map(normalizeResult);
  return {
    changedFiles: context.changedFiles,
    failures: filterResults(normalizedResults, LEVELS.FAILURE),
    warnings: filterResults(normalizedResults, LEVELS.WARNING),
    infos: filterResults(normalizedResults, LEVELS.INFO),
    passes: filterResults(normalizedResults, LEVELS.PASS),
  };
}

function filterResults(results, level) {
  return results.filter((result) => result.level === level);
}

function failure(message, source = '', details = {}) {
  return result(LEVELS.FAILURE, message, source, details);
}

function warning(message, source = '', details = {}) {
  return result(LEVELS.WARNING, message, source, details);
}

function info(message, source = '', details = {}) {
  return result(LEVELS.INFO, message, source, details);
}

function pass(message, source = '', details = {}) {
  return result(LEVELS.PASS, message, source, details);
}

function result(level, message, source = '', details = {}) {
  if (typeof message === 'object' && message !== null) {
    return normalizeResult({ ...message, level: message.level || level });
  }
  return normalizeResult({ level, message, source, ...details });
}

function normalizeResult(item) {
  const out = {
    id: item.id || '',
    level: item.level,
    message: item.message || '',
    files: Array.isArray(item.files) ? item.files : [],
    source: item.source || '',
    suggestion: item.suggestion || '',
    tags: Array.isArray(item.tags) ? item.tags : [],
  };
  if (item.details && typeof item.details === 'object' && !Array.isArray(item.details)) {
    out.details = item.details;
  }
  return out;
}

function computeEntriesHashForManifest(proofRows) {
  if (!proofRows || proofRows.length === 0) return undefined;
  const { sha256Hex } = require('./TrustLoop/Hashes.js');
  const { canonicalJsonV1 } = require('./TrustLoop/CanonicalJsonV1.js');
  const normalized = proofRows
    .map((r) => canonicalJsonV1({
      ruleId: r.ruleId || '',
      status: r.status || '',
      skipReason: r.skipReason || null,
    }))
    .join('\n');
  return `sha256:${sha256Hex(normalized)}`;
}

function checkMultiProtocol(context) {
  const docs = Object.values(context.documentMap || {});
  if (docs.length === 0) return false;
  const protocols = new Set();
  const majors = new Set();
  for (const doc of docs) {
    const p = String(doc?.metadata?.protocol || '');
    if (!p) continue;
    protocols.add(p);
    const m = p.match(/^aiep@(\d+)\.\d+$/);
    if (m) majors.add(Number(m[1]));
  }
  // §26.3: cross-MAJOR coexistence → failure
  if (majors.size > 1) {
    return { multiProtocol: true, crossMajor: true, majors: [...majors] };
  }
  return protocols.size > 1 ? { multiProtocol: true, crossMajor: false } : false;
}

module.exports = {
  DISABLEABLE_RULE_IDS,
  applyRuleToggle,
  failure,
  info,
  normalizeResult,
  pass,
  resolveDisabledRuleIds,
  resolveScope,
  runRules,
  validateRuleToggleWhitelist,
  warning,
};
