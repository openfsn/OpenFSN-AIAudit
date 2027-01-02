const fs = require('fs');
const path = require('path');
const { failure, warning } = require('../RuleRunner.js');
const { normalizePath } = require('../FileUtils.js');
const { parseHeadingBracketSuffix } = require('../DocumentGate/MarkdownDocumentParser.js');
const { hasVisibleMarkdownContent } = require('../DocumentGate/DocumentTemplateQuality.js');
const { STATE_DOC_SHARDS } = require('../StateDocSharding.js');
const { takeAcceptanceAuditDocDone, takeAcceptanceAuditCodeDone,
  isAcceptanceAuditCodeTestCovered, isAcceptanceAuditConfigCovered } = require('../Acceptance/AcceptanceAuditContext.js');
const {
  checkPlanAcceptanceRecordsDescending,
  checkPlanAcceptanceRecordsEvidence,
  checkPlanCodeTestProofsBatch,
} = require('./PlanAcceptanceRules.js');
const { resolveAcceptanceCommand } = require('../Acceptance/AcceptanceProofRunner.js');
const {
  commandScopeCoversTest,
  resolveTestInvocation,
  sameRepoFilePath,
} = require('../Acceptance/TestInvocationMapping.js');
const { collectDocWriteProofWarnings } = require('./DocWriteProofRules.js');
// @aiep aiep-implementation-plan#feature/pr01-17-archive

const PROJECT_PROMPT_REQUIRED_INDEX_PATHS = Object.values(STATE_DOC_SHARDS).map((item) => item.indexPath);
const VALID_FEATURE_TYPES = new Set(['code', 'doc', 'config']);

function checkDocumentStructuredRules(context, requiredChangedDocOpIdsByFile = new Map(), validateChangedDocOpIds = null) {
  const results = [];
  const documentMap = context.documentMap || {};
  const documentFiles = Object.keys(documentMap);
  if (documentFiles.length === 0) return null;

  for (const file of documentFiles) {
    const doc = documentMap[file] || {};
    if (doc.parseError || doc.gateBlocksStructuredRules) {
      continue;
    }
    if (String(doc.metadata?.protocol || '').trim() !== 'aiep@1.0') {
      continue;
    }

    const features = Array.isArray(doc.features) ? doc.features : [];
    const acceptances = Array.isArray(doc.acceptances) ? doc.acceptances : [];
    const rules = Array.isArray(doc.rules) ? doc.rules : [];
    const templateRules = getTemplateRulesOrThrow(context, doc);

    enforceTemplateRuleExistence(context, file, features, acceptances, rules, templateRules, results);
    enforceTemplateConstraints(context, file, features, acceptances, rules, templateRules, results);
    checkPlanReadiness(context, file, doc, results);
    checkItemReferenceDag(context, file, features, acceptances, rules, results);
    validateStatusTransition(context, file, doc, results);
    validateDocStatusItemConflict(context, file, doc, results);
    checkProjectPromptIndexReferences(context, file, doc, results);

    if (isTrackingManagedDocument(context, doc) && (features.length === 0 || acceptances.length === 0)) {
      results.push(failure({
        id: 'document-rules.missing-feature-or-acceptance',
        message: `${file}: 受管文档必须同时包含非空功能清单(F)与验收记录(T)`,
        files: [file],
        source: source(context),
        tags: ['docs', 'document-rules'],
      }));
    }
    const hasDoneFeature = features.some((feature) => feature.status === 'done');
    const hasPassAcceptance = acceptances.some((item) => item.status === 'pass');
    const codeTestProofChecks = [];
    const codeProjection = takeAcceptanceAuditCodeDone(context, file);
    const projectedDonePass = codeProjection && features.filter((feature) => feature.status === 'done').every((feature) => {
      const type = String(feature.evidence?.type || 'code').trim().toLowerCase() || 'code';
      if (type === 'doc') return true;
      if (type === 'config') return isAcceptanceAuditConfigCovered(context, file, codeProjection, feature);
      const tests = feature.evidence?.tests;
      return type === 'code' && Array.isArray(tests) && tests.length > 0
        && tests.every((test) => isAcceptanceAuditCodeTestCovered(context, file, codeProjection, feature, test));
    });

    if (hasDoneFeature && !hasPassAcceptance && !projectedDonePass && !takeAcceptanceAuditDocDone(context, file)) {
      results.push(failure({
        id: 'document-rules.done-without-pass',
        message: `${file}: 存在 done 功能但没有 pass 验收记录`,
        files: [file],
        source: source(context),
        tags: ['docs', 'document-rules'],
      }));
    }

    for (const feature of features) {
      if (feature.status !== 'done') continue;
      const evidence = feature.evidence || {};
      // §12.1: closure 档位（默认 standard）
      const closure = normalizeClosure(evidence.closure);
      // §12.4: Feature.type（默认 code）
      const featureType = String(evidence.type || 'code').trim().toLowerCase() || 'code';
      if (!VALID_FEATURE_TYPES.has(featureType)) {
        results.push(failure({
          id: 'document-rules.invalid-feature-type',
          message: `${file}: ${feature.id || 'feature'} 的 type=${featureType} 非法；只允许 code、doc、config。`,
          files: [file],
          source: source(context),
          tags: ['docs', 'document-rules'],
        }));
        continue;
      }

      const testsCommandText = detectTestsCommandMisuse(evidence);
      if (testsCommandText) {
        results.push(failure({
          id: 'document-rules.evidence-tests-command-misuse',
          message: `${file}: ${feature.id || 'feature'} 的 tests= 只用于仓库相对 evidence path，不能写 shell 命令：${testsCommandText}`,
          files: [file],
          source: source(context),
          suggestion: '请把 shell 命令移到 command= 或 commands=，或写入验收记录的命令字段；tests= 只保留实际存在的仓库相对测试/证据文件路径。',
          tags: ['docs', 'document-rules'],
        }));
        continue;
      }

      const evidenceEntries = parseEvidenceFiles(evidence);
      if (evidenceEntries.length === 0) {
        results.push(failure({
          id: 'document-rules.done-missing-evidence-files',
          message: `${file}: ${feature.id || 'feature'} 标记为 done 但没有 files/tests 证据`,
          files: [file],
          source: source(context),
          tags: ['docs', 'document-rules'],
        }));
        continue;
      }

      for (const evidenceFile of evidenceEntries) {
        const pathCheck = evidencePathCheck(context.root, evidenceFile);
        if (pathCheck === 'out-of-tree') {
          results.push(failure({
            id: 'document-rules.evidence-path-out-of-tree',
            message: `${file}: ${feature.id || 'feature'} 证据路径越出仓库根：${evidenceFile}`,
            files: [file],
            source: source(context),
            tags: ['docs', 'document-rules'],
          }));
        } else if (pathCheck === 'not-found') {
          results.push(failure({
            id: 'document-rules.evidence-path-not-found',
            message: `${file}: ${feature.id || 'feature'} 证据路径不存在于仓库内：${evidenceFile}`,
            files: [file],
            source: source(context),
            tags: ['docs', 'document-rules'],
          }));
        }
      }

      // §12.4: 按 Feature.type 校验必备 evidence 字段（仅在显式声明 type 时逐字段校验）
      const hasFiles = Array.isArray(evidence.files) && evidence.files.length > 0;
      const hasTests = Array.isArray(evidence.tests) && evidence.tests.length > 0;
      const explicitType = typeof evidence.type === 'string' && evidence.type.trim();
      const requiresTests = featureType === 'code';

      if ((explicitType || featureType === 'code') && !hasFiles) {
        results.push(failure({
          id: 'document-rules.done-missing-evidence-files',
          message: `${file}: ${feature.id || 'feature'} (type=${featureType}) 标记为 done 但缺少 files= 证据（§12.4）`,
          files: [file],
          source: source(context),
          tags: ['docs', 'document-rules'],
        }));
      }
      if (requiresTests && !hasTests) {
        results.push(failure({
          id: 'document-rules.done-missing-evidence-files',
          message: `${file}: ${feature.id || 'feature'} (type=${featureType}, closure=${closure}) 标记为 done 但缺少 tests= 证据（§12.4）`,
          files: [file],
          source: source(context),
          tags: ['docs', 'document-rules'],
        }));
      }
      if (requiresTests && hasTests) {
        codeTestProofChecks.push({ feature, testPaths: evidence.tests });
      }

    }

    checkPlanCodeTestProofsBatch(context, file, codeTestProofChecks, acceptances, results, doc, codeProjection);
    checkItemIdLength(context, file, doc, results);
    checkInvalidItemIdFormat(context, file, doc, results);
    checkPlanAcceptanceRecordsEvidence(context, file, doc, acceptances, results);
    checkPlanAcceptanceRecordsDescending(context, file, doc, acceptances, results);
    collectDocWriteProofWarnings(context, file, doc, results, source(context),
      requiredChangedDocOpIdsByFile.get(file) || [], validateChangedDocOpIds);
    collectDocumentVersionWarnings(context, file, doc, results);
  }

  // F-03：有受管文档（documentFiles 非空，line 14 已对空集返回 null=不适用）即视为执行；
  // 零发现返回空数组 → RuleRunner 标 ran（pass），区别于「无受管文档」的 skipped。
  return results;
}

function checkProjectPromptIndexReferences(context, file, doc, results) {
  if (String(doc.metadata?.template || '').trim() !== 'ProjectPromptV1') return;
  const sections = Array.isArray(doc.sections) ? doc.sections : [];
  const documentIndexSection = sections.find(
    (section) => parseHeadingBracketSuffix(String(section.title || '').trim()).canonical === 'documentIndex',
  );
  if (!documentIndexSection) return;
  const bodyText = String(documentIndexSection.bodyText || '');
  const missing = PROJECT_PROMPT_REQUIRED_INDEX_PATHS.filter((requiredPath) => !bodyText.includes(requiredPath));
  if (missing.length === 0) return;
  results.push(warning({
    id: 'document-rules.project-prompt-missing-index-reference',
    message: `${file}: ProjectPromptV1 的 documentIndex 未列出共享状态导航入口：${missing.join(', ')}`,
    files: [file],
    source: source(context),
    suggestion: `如需跨会话共享状态导航，可在 documentIndex 槽位补充：${PROJECT_PROMPT_REQUIRED_INDEX_PATHS.join(', ')}；不得为了普通任务状态强制改 AGENTS.md。`,
    tags: ['docs', 'document-rules'],
  }));
}

function checkPlanReadiness(context, file, doc, results) {
  if (String(doc.metadata?.template || '').trim() !== 'PlanV1') return;
  const metadataStatus = normalizeDocStatus(doc.metadata?.status);
  const currentStage = getPlanCurrentStage(doc);
  const claimsReady = ['ready', 'execution-ready', 'execution ready', 'executionready', '就绪', '执行就绪', '可执行']
    .includes(currentStage.toLowerCase());
  if (metadataStatus === 'draft' && claimsReady) {
    results.push(failure({
      id: 'document-rules.draft-plan-claims-ready',
      message: `${file}: draft PlanV1 不能声明 execution-ready；先将计划转为 active 并补齐可执行映射。`,
      files: [file],
      source: source(context),
      tags: ['docs', 'document-rules'],
    }));
    return;
  }
  const features = Array.isArray(doc.features) ? doc.features : [];
  if (metadataStatus !== 'active') return;
  const changedCodePaths = new Set((Array.isArray(context.changedFiles) ? context.changedFiles : [])
    .map((item) => normalizePath(String(item?.path || item || '')).toLowerCase())
    .filter((item) => item && !item.endsWith('.md')));
  const affectedFeatures = features.filter((feature) => normalizePlanPaths(feature?.evidence?.files)
    .some((item) => [...changedCodePaths].some((changedPath) => pathMatchesMapping(changedPath, item.toLowerCase()))));
  if (!claimsReady && affectedFeatures.length === 0) return;
  const featuresToValidate = claimsReady ? features : affectedFeatures;
  const problems = [];
  if (featuresToValidate.length === 0) problems.push('缺少 feature 清单');
  for (const feature of featuresToValidate) {
    const evidence = feature?.evidence && typeof feature.evidence === 'object' ? feature.evidence : {};
    const status = normalizeDocStatus(feature?.status);
    const type = String(evidence.type || '').trim().toLowerCase();
    const owner = String(evidence.owner || extractFeatureOwner(feature?.content || feature?.text) || '').trim();
    const files = normalizePlanPaths(evidence.files);
    const tests = normalizePlanPaths(evidence.tests);
    const missing = [];

    if (!['pending', 'partial', 'done', 'blocked'].includes(status)) missing.push(`status=${status || 'missing'}`);
    if (!VALID_FEATURE_TYPES.has(type)) missing.push(`type=${type || 'missing'}`);
    if (isPlaceholder(owner) || !hasVisibleMarkdownContent(owner)) missing.push('owner');
    if (!isUsablePlanPaths(files)) missing.push('files');
    const testProblem = type === 'code' ? getExecutableTestProblem(tests, context)
      : isUsablePlanPaths(tests) ? '' : '缺少有效映射：tests/命令映射';
    if (hasKnownPlaceholder(feature?.content)) missing.push('已知占位文本');
    if (missing.length > 0) problems.push(`${feature?.id || 'feature'} 缺少有效映射：${missing.join(', ')}`);
    if (testProblem) problems.push(`${feature?.id || 'feature'} ${testProblem}`);
  }
  if (problems.length === 0) return;
  results.push(failure({
    id: 'document-rules.active-plan-not-executable',
    message: `${file}: active PlanV1 尚不可执行：${problems.join('；')}`,
    files: [file],
    source: source(context),
    suggestion: '为每个 feature 补齐非占位 owner、type、仓库相对 files= 与 tests=；.js/.mjs/.cjs 可直接运行，.ts/.mts/.cts/.tsx 等路径须在已启用的 commandProfile.commands 中登记安全 Node（含 --experimental-strip-types）或 Vitest 单次 run / vitest-json 命令并由 scopeFiles 精确覆盖。future 路径可尚不存在。',
    tags: ['docs', 'document-rules'],
  }));
}

function getPlanCurrentStage(doc) {
  const sections = Array.isArray(doc.sections) ? doc.sections : [];
  const section = sections.find((item) => parseHeadingBracketSuffix(String(item?.title || '').trim()).canonical === 'currentStatus');
  const stage = (Array.isArray(section?.subsections) ? section.subsections : [])
    .find((item) => parseHeadingBracketSuffix(String(item?.title || '').trim()).canonical === 'stage');
  return String(stage?.bodyText || '').trim().toLowerCase();
}

function normalizePlanPaths(value) {
  const values = Array.isArray(value) ? value : String(value || '').split(',');
  return values.map((item) => normalizePath(String(item || '').trim())).filter(Boolean);
}

function isUsablePlanPaths(values) {
  if (values.length === 0) return false;
  return values.every((value) => isSafeRepositoryPath(value) && !isPlaceholder(value) && !hasKnownPlaceholder(value));
}

function getExecutableTestProblem(values, context) {
  if (!isUsablePlanPaths(values)) return '缺少有效映射：tests/命令映射';
  const gateConfig = context.config?.documentGate || {};
  const profileEnabled = gateConfig.commandProfile?.enabled === true;
  let resolvedCommands;
  const problems = [];
  for (const value of values) {
    if (['.js', '.mjs', '.cjs'].includes(path.posix.extname(value).toLowerCase())) continue;
    if (!profileEnabled) {
      problems.push(`${value} 未登记覆盖该目标的测试命令映射`);
      continue;
    }
    if (!resolvedCommands) {
      resolvedCommands = Object.keys(gateConfig.commandProfile?.commands || {}).map((commandId) => ({
        commandId,
        resolved: resolveAcceptanceCommand({ repoRoot: context.root, gateConfig, commandId }),
      }));
    }
    const expected = path.resolve(context.root, value);
    const matches = [];
    for (const { resolved } of resolvedCommands) {
      if (resolved.vitestInvocation) {
        if (!resolved.vitestInvocation.files.some((file) => sameRepoFilePath(file, expected))) continue;
        matches.push(resolved.ok ? { ok: true } : { ok: false, reason: resolved.message });
        continue;
      }
      if (!resolved.ok || !resolved.command) continue;
      // 复用单一映射真源识别安全的直接 Node 脚本与 node --test 命令，防止 argv 提及或危险选项绕过。
      const invocation = resolveTestInvocation(resolved.command, context.root);
      if (!invocation || !invocation.files.some((file) => sameRepoFilePath(file, expected))) continue;
      if (!commandScopeCoversTest(resolved.command, context.root, value)) {
        matches.push({ ok: false, reason: `scopeFiles 未覆盖 ${value}` });
        continue;
      }
      matches.push({ ok: true });
    }
    if (matches.some((item) => item.ok)) continue;
    const reasons = [...new Set(matches.map((item) => item.reason).filter(Boolean))];
    problems.push(reasons.length > 0
      ? `${value} 已登记测试命令映射，但不可用：${reasons.join('；')}`
      : `${value} 未登记覆盖该目标的测试命令映射`);
  }
  return problems.join('；');
}

function isSafeRepositoryPath(value) {
  return Boolean(value)
    && !value.includes('\0')
    && !/^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(value)
    && !path.isAbsolute(value)
    && !/[*?\[\]{}]/.test(value)
    && !value.split('/').some((part) => part === '..' || part === '.');
}

function pathMatchesMapping(changedPath, declaredPath) {
  return changedPath === declaredPath || changedPath.startsWith(`${declaredPath.replace(/\/$/, '')}/`);
}

function extractFeatureOwner(value) {
  return String(value || '').match(/(?:^|[;；])\s*owner\s*=\s*([^;；]+)/i)?.[1] || '';
}

function isPlaceholder(value) {
  const text = String(value || '').trim();
  return !text || /^(?:todo|tbd|placeholder|unassigned|unknown|待补|待填写|占位|待定|未分配|无)$/i.test(text);
}

function hasKnownPlaceholder(value) {
  return /\b(?:TODO|TBD|PLACEHOLDER)\b|待补|待填写|占位符/i.test(String(value || ''));
}


/**
 * @aiep aiep-implementation-plan#feature/next07-gate-split
 * @aiep aiep-implementation-plan#feature/next03-fail-fast
 * §8.4: 文档 status 合法转换图（仅 Core status：active/deprecated/archived）。
 * active ↔ deprecated (双向), deprecated → archived (单向), archived 为终态。
 */
const CORE_STATUSES = new Set(['active', 'deprecated', 'archived']);
const LEGAL_STATUS_TRANSITIONS = new Set([
  'active->active',
  'deprecated->deprecated',
  'archived->archived',
  'active->deprecated',
  'deprecated->active',
  'deprecated->archived',
]);

function validateStatusTransition(context, file, doc, results) {
  const oldDoc = context.oldDocumentMap?.[file];
  if (!oldDoc) return;
  const oldStatus = normalizeDocStatus(oldDoc.metadata?.status);
  const newStatus = normalizeDocStatus(doc.metadata?.status);
  if (!oldStatus || !newStatus) return;
  if (!CORE_STATUSES.has(oldStatus) || !CORE_STATUSES.has(newStatus)) return;
  const transition = `${oldStatus}->${newStatus}`;
  if (!LEGAL_STATUS_TRANSITIONS.has(transition)) {
    results.push(failure({
      id: 'document-rules.invalid-status-transition',
      message: `${file}: 文档 status 非法转换：${oldStatus} → ${newStatus}（§8.4：active↔deprecated, deprecated→archived, archived 终态不可回退）`,
      files: [file],
      source: source(context),
      tags: ['docs', 'document-rules'],
    }));
  }
}

/**
 * §8.5: 文档级 workflow status 与 Item.status 集合冲突。
 * 仅当 Profile 提供 workflowStatusMatrix 时启用。
 */
function validateDocStatusItemConflict(context, file, doc, results) {
  const matrix = context.config?._profileTightens?.workflowStatusMatrix;
  if (!matrix || typeof matrix !== 'object') return;
  const docWorkflowStatus = normalizeDocStatus(doc.metadata?.status);
  const itemStatuses = new Set();
  const features = Array.isArray(doc.features) ? doc.features : [];
  const acceptances = Array.isArray(doc.acceptances) ? doc.acceptances : [];
  for (const item of [...features, ...acceptances]) {
    const s = normalizeDocStatus(item.status);
    if (s) itemStatuses.add(s);
  }
  if (itemStatuses.size === 0) return;
  const allowedItemStatuses = matrix[docWorkflowStatus];
  if (!Array.isArray(allowedItemStatuses)) return;
  const conflicting = [...itemStatuses].filter((s) => !allowedItemStatuses.includes(s));
  if (conflicting.length > 0) {
    results.push(failure({
      id: 'document-rules.doc-status-item-conflict',
      message: `${file}: 文档 workflow status「${docWorkflowStatus}」与 Item status「${conflicting.join(', ')}」冲突（矩阵允许：${allowedItemStatuses.join(', ')}）`,
      files: [file],
      source: source(context),
      tags: ['docs', 'document-rules'],
    }));
  }
}

function normalizeDocStatus(value) {
  return String(value || '').trim().toLowerCase();
}

/**
 * §10.6: Item slug ID 长度上限 64 字符（Core MUST）。
 */
function checkItemIdLength(context, file, doc, results) {
  const items = [
    ...(Array.isArray(doc.features) ? doc.features : []),
    ...(Array.isArray(doc.acceptances) ? doc.acceptances : []),
    ...(Array.isArray(doc.rules) ? doc.rules : []),
  ];
  for (const item of items) {
    const id = String(item.id || '');
    if (id.length > 64) {
      results.push(warning({
        id: 'document-rules.item-id-too-long',
        message: `${file}: ${id} 的 slug ID 过长（${id.length} 字符，上限 64）`,
        files: [file],
        source: source(context),
        suggestion: '请缩短 ID，使用有意义的简短标识。',
        tags: ['docs', 'document-rules'],
      }));
    }
  }
}

/**
 * §10.4: Item ID 必须使用 role/<id> 格式（feature/<slug> / policy/<slug> / test/<slug>）。
 * 检测 malformed 项与格式不合规的 ID。
 */
const VALID_ITEM_SLUG_RE = /^[a-z][a-z0-9-]{0,63}$/;

function checkInvalidItemIdFormat(context, file, doc, results) {
  const malformed = Array.isArray(doc.malformedItems) ? doc.malformedItems : [];
  for (const item of malformed) {
    const text = String(item.text || '').trim();
    if (!text) continue;
    const reason = String(item.reason || '');
    const idMatch = text.match(/^(feature|policy|test)\/([a-zA-Z0-9-]+)/);
    if (idMatch) {
      const slug = idMatch[2];
      if (!VALID_ITEM_SLUG_RE.test(slug)) {
        results.push(failure({
          id: 'document-rules.invalid-item-id-format',
          message: `${file}: Item「${text.slice(0, 60)}」的 slug「${slug}」格式无效（§10.4：须为 [a-z][a-z0-9-]{0,63}，禁止大写字母）`,
          files: [file],
          source: source(context),
          tags: ['docs', 'document-rules'],
        }));
      } else if (reason) {
        // slug 有效但格式不符（缺状态、正则不匹配、多行、缺 section 等）→ Fail-Fast
        results.push(failure({
          id: 'document-rules.invalid-item-id-format',
          message: `${file}: Item「${text.slice(0, 60)}」格式不符：${reason}`,
          files: [file],
          source: source(context),
          tags: ['docs', 'document-rules'],
        }));
      }
    } else if (reason) {
      // 无法识别 role/ 前缀的列表项出现在受管槽位中
      results.push(failure({
        id: 'document-rules.invalid-item-id-format',
        message: `${file}: 列表项格式不符合 role/id 规范：${reason} —「${text.slice(0, 60)}」`,
        files: [file],
        source: source(context),
        tags: ['docs', 'document-rules'],
      }));
    }
  }
}

/**
 * §12.1: closure 档位归一化（未声明时默认 standard）。
 */
const VALID_CLOSURE_TIERS = new Set(['lite', 'standard', 'enterprise']);
function normalizeClosure(value) {
  const v = String(value || '').trim().toLowerCase();
  return VALID_CLOSURE_TIERS.has(v) ? v : 'standard';
}

function parseEvidenceFiles(evidence) {
  if (!evidence || typeof evidence !== 'object') return [];
  const values = [];
  if (Array.isArray(evidence.files)) values.push(...evidence.files);
  if (Array.isArray(evidence.tests)) values.push(...evidence.tests);
  return [...new Set(values.map((item) => normalizePath(String(item || '').trim())).filter(Boolean))];
}

function detectTestsCommandMisuse(evidence) {
  const raw = String(evidence?.testsRaw || '').trim();
  if (!raw) return '';
  if (looksLikeShellCommand(raw)) return raw;
  return '';
}

function looksLikeShellCommand(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  if (/[;&|]/.test(text)) return true;
  return /^(?:node|npm(?:\.cmd)?|npx|pnpm|yarn|git|aiaudit|python(?:3)?|pwsh|powershell|cmd)\b/i.test(text);
}

function collectDocumentVersionWarnings(context, file, doc, results) {
  const oldDoc = context.oldDocumentMap?.[file];
  if (!oldDoc) return;
  const oldComparable = buildComparableDocument(oldDoc);
  const newComparable = buildComparableDocument(doc);
  if (oldComparable === newComparable) return;

  const oldVersion = String(oldDoc.metadata?.version || '');
  const newVersion = String(doc.metadata?.version || '');
  if (oldVersion === newVersion) {
    results.push(warning({
      id: 'document-rules.version-not-updated',
      message: `${file}: 文档内容变更但 version 未更新`,
      files: [file],
      source: source(context),
      tags: ['docs', 'document-rules'],
    }));
  }

  const oldDatetime = String(oldDoc.metadata?.datetime || '');
  const newDatetime = String(doc.metadata?.datetime || '');
  if (oldDatetime === newDatetime) {
    results.push(warning({
      id: 'document-rules.datetime-not-updated',
      message: `${file}: 文档内容变更但 datetime 未更新`,
      files: [file],
      source: source(context),
      tags: ['docs', 'document-rules'],
    }));
  }
}

function buildComparableDocument(doc) {
  return JSON.stringify({
    id: doc.metadata?.id || '',
    type: doc.metadata?.type || '',
    template: doc.metadata?.template || '',
    module: doc.metadata?.module || '',
    status: doc.metadata?.status || '',
    format: doc.metadata?.format || '',
    body: doc.body || '',
    title: doc.title || '',
    sections: doc.sections || [],
    features: doc.features || [],
    acceptances: doc.acceptances || [],
    rules: doc.rules || [],
  });
}

function source(context) {
  return context.config.sources?.audit || '';
}

/**
 * 检查证据路径状态。
 * @returns {'ok' | 'not-found' | 'out-of-tree'}
 */
function evidencePathCheck(root, relPath) {
  const abs = path.resolve(root, relPath);
  const rootAbs = path.resolve(root);
  if (abs !== rootAbs && !abs.startsWith(`${rootAbs}${path.sep}`)) {
    return 'out-of-tree';
  }
  try {
    return fs.existsSync(abs) ? 'ok' : 'not-found';
  } catch {
    return 'not-found';
  }
}

function evidencePathUnderRepoExists(root, relPath) {
  return evidencePathCheck(root, relPath) === 'ok';
}

function extractEvidenceRefs(value, role) {
  const wanted = String(role || '').trim();
  if (!wanted) return [];
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const prefix = `${wanted}/`;
      return item.startsWith(prefix) ? item.slice(prefix.length) : '';
    })
    .filter(Boolean);
}

function isTrackingManagedDocument(context, doc) {
  const tracking = context?.config?.documentGate?.implementationTracking;
  if (!tracking?.enabled) return false;
  const applies = Array.isArray(tracking.appliesToTemplates) ? tracking.appliesToTemplates : [];
  if (applies.length === 0) return true;
  return applies.includes(String(doc.metadata?.template || ''));
}

function enforceTemplateRuleExistence(context, file, features, acceptances, rules, templateRules, results) {
  if (templateRules.requireP && rules.length === 0) {
    results.push(failure({
      id: 'document-rules.require-p',
      message: `${file}: 模板契约要求至少包含 1 条 P 规则`,
      files: [file],
      source: source(context),
      tags: ['docs', 'document-rules'],
    }));
  }
  if (templateRules.requireF && features.length === 0) {
    results.push(failure({
      id: 'document-rules.require-f',
      message: `${file}: 模板契约要求至少包含 1 条 F 功能项`,
      files: [file],
      source: source(context),
      tags: ['docs', 'document-rules'],
    }));
  }
  if (templateRules.requireT && acceptances.length === 0) {
    results.push(failure({
      id: 'document-rules.require-t',
      message: `${file}: 模板契约要求至少包含 1 条 T 验收项`,
      files: [file],
      source: source(context),
      tags: ['docs', 'document-rules'],
    }));
  }
}

function enforceTemplateConstraints(context, file, features, acceptances, rules, templateRules, results) {
  const constraints = templateRules.constraints || {};
  const featureIds = new Set(features.map((item) => item?.id).filter(Boolean));
  const ruleIds = new Set(rules.map((item) => item?.id).filter(Boolean));
  const referencedFeatureIds = new Set();
  if (constraints.pMustReferenceF) {
    for (const rule of rules) {
      const refs = extractFeatureRefs(rule?.content || '');
      if (refs.length === 0) {
        results.push(failure({
          id: 'document-rules.policy-must-bind-feature',
          message: `${file}: ${rule?.id || 'policy/?'} 未引用任何 Feature（正文须含词边界 feature/<slug>，如 feature/impl）`,
          files: [file],
          source: source(context),
          tags: ['docs', 'document-rules'],
        }));
        continue;
      }
      for (const ref of refs) {
        referencedFeatureIds.add(ref);
        if (featureIds.has(ref)) continue;
        results.push(failure({
          id: 'document-rules.policy-references-unknown-feature',
          message: `${file}: ${rule?.id || 'policy/?'} 引用了不存在的 Feature ${ref}`,
          files: [file],
          source: source(context),
          tags: ['docs', 'document-rules'],
        }));
      }
    }
  }
  if (constraints.fMustBeReferencedByP) {
    if (referencedFeatureIds.size === 0) {
      for (const rule of rules) {
        for (const ref of extractFeatureRefs(rule?.content || '')) referencedFeatureIds.add(ref);
      }
    }
    for (const featureId of featureIds) {
      if (referencedFeatureIds.has(featureId)) continue;
      results.push(failure({
        id: 'document-rules.policy-not-bound-by-feature',
        message: `${file}: ${featureId} 未被任何 P 规则覆盖`,
        files: [file],
        source: source(context),
        tags: ['docs', 'document-rules'],
      }));
    }
  }
  if (constraints.tMustReferenceP) {
    for (const acceptance of acceptances) {
      const refs = extractPolicyRefs(acceptance?.content || acceptance?.raw || '');
      if (refs.length === 0) {
        results.push(failure({
          id: 'document-rules.acceptance-must-reference-p',
          message: `${file}: ${acceptance?.id || 'test/?'} 未引用任何 policy 规则（正文须含词边界 policy/<slug>，如 policy/main）`,
          files: [file],
          source: source(context),
          tags: ['docs', 'document-rules'],
        }));
        continue;
      }
      for (const ref of refs) {
        if (ruleIds.has(ref)) continue;
        results.push(failure({
          id: 'document-rules.acceptance-references-unknown-p',
          message: `${file}: ${acceptance?.id || 'test/?'} 引用了不存在的 policy 规则 ${ref}（须为正文中的词边界 policy/<slug>）`,
          files: [file],
          source: source(context),
          tags: ['docs', 'document-rules'],
        }));
      }
    }
  }
}

/**
 * 从 P 规则正文中提取 Feature 引用，供 P↔F 绑定与覆盖校验。
 * 识别词边界 feature/<slug>（大小写不敏感）；紧接在井号后的 feature/<slug> 不计入（避免与 code-anchor 片段混淆）。
 */
function extractFeatureRefs(content) {
  const text = String(content || '');
  const out = new Set();
  const re = /\bfeature\/([a-z][a-z0-9-]{0,63})\b/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    out.add(match[1]);
  }
  return [...out];
}

/** 从验收正文中提取 policy 规则引用：词边界 **`policy/<id>`**。 */
function extractPolicyRefs(content) {
  const text = String(content || '');
  const out = new Set();
  const re = /\bpolicy\/([a-z][a-z0-9-]{0,63})\b/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    out.add(match[1]);
  }
  return [...out];
}

/**
 * HCR-5: Item 引用图 MUST 是无环的（DAG）。
 * 边集 = policy→feature (bind=) ∪ test→policy (covers=) ∪ 正文中嵌入的 feature/<id> 与 policy/<id> 引用。
 * 使用 Kahn 拓扑排序检测环；检测到环时触发 document-rules.item-reference-cycle (failure)。
 */
function checkItemReferenceDag(context, file, features, acceptances, rules, results) {
  const nodeIds = new Set();
  const edges = []; // [from, to][]

  // 收集中所有节点
  for (const f of features) nodeIds.add(`feature/${f.id}`);
  for (const a of acceptances) nodeIds.add(`test/${a.id}`);
  for (const r of rules) nodeIds.add(`policy/${r.id}`);
  if (nodeIds.size === 0) return;

  // policy → feature: bind= 字段
  for (const r of rules) {
    const fromId = `policy/${r.id}`;
    const bindRaw = (r.evidence && r.evidence.bind) ? String(r.evidence.bind) : '';
    for (const target of bindRaw.split(',').map((s) => s.trim()).filter(Boolean)) {
      edges.push([fromId, target]);
    }
    // 正文中的 feature/<slug> 引用
    for (const ref of extractFeatureRefs(r.content || '')) {
      const toId = `feature/${ref}`;
      if (nodeIds.has(toId)) edges.push([fromId, toId]);
    }
  }

  // test → policy: covers= 字段
  for (const a of acceptances) {
    const fromId = `test/${a.id}`;
    const coversRaw = (a.evidence && a.evidence.covers) ? String(a.evidence.covers) : '';
    for (const target of coversRaw.split(',').map((s) => s.trim()).filter(Boolean)) {
      edges.push([fromId, target]);
    }
    // 正文中的 policy/<slug> 引用
    for (const ref of extractPolicyRefs(a.content || '')) {
      const toId = `policy/${ref}`;
      if (nodeIds.has(toId)) edges.push([fromId, toId]);
    }
  }

  // feature → policy: 正文中引用 policy/<slug>（如 "实现 policy/auth"）
  for (const f of features) {
    const fromId = `feature/${f.id}`;
    for (const ref of extractPolicyRefs(f.content || '')) {
      const toId = `policy/${ref}`;
      if (nodeIds.has(toId)) edges.push([fromId, toId]);
    }
  }

  if (edges.length === 0) return;

  // 去重边
  const edgeSet = new Set(edges.map((e) => `${e[0]}→${e[1]}`));
  const uniqueEdges = [...edgeSet].map((s) => s.split('→'));

  // Kahn 拓扑排序
  const adj = new Map();  // from → Set<to>
  const inDegree = new Map();
  for (const id of nodeIds) {
    adj.set(id, new Set());
    inDegree.set(id, 0);
  }
  for (const [from, to] of uniqueEdges) {
    if (!nodeIds.has(to)) continue; // 跨文档引用暂不参与 DAG
    adj.get(from).add(to);
    inDegree.set(to, (inDegree.get(to) || 0) + 1);
  }

  const queue = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }
  const sorted = [];
  while (queue.length > 0) {
    const node = queue.shift();
    sorted.push(node);
    for (const neighbor of adj.get(node) || []) {
      const newDeg = (inDegree.get(neighbor) || 1) - 1;
      inDegree.set(neighbor, newDeg);
      if (newDeg === 0) queue.push(neighbor);
    }
  }

  if (sorted.length < nodeIds.size) {
    // 存在环 — 找出环中节点
    const inCycle = new Set(nodeIds);
    for (const id of sorted) inCycle.delete(id);
    const cycleNodes = [...inCycle].slice(0, 8).join(', ');
    results.push(failure({
      id: 'document-rules.item-reference-cycle',
      message: `${file}: Item 引用图存在环，涉及节点：${cycleNodes}${inCycle.size > 8 ? '...' : ''}`,
      files: [file],
      source: source(context),
      suggestion: '请检查 bind=/covers= 引用链是否形成环路，断开任一引用即可消除。',
      tags: ['docs', 'document-rules'],
    }));
  }
}

function getTemplateRulesOrThrow(context, doc) {
  const templateId = String(doc?.metadata?.template || '');
  const binding = context?.config?._templateBindings?.byId?.[templateId];
  const rules = binding?.contract?.rules;
  if (!rules || typeof rules !== 'object') {
    throw new Error(`Missing tpl.rules: ${templateId || '(empty-template-id)'}`);
  }
  return rules;
}

module.exports = {
  checkDocumentStructuredRules,
};
