const fs = require('fs');
const path = require('path');
const { failure } = require('../RuleRunner.js');
const { normalizePath } = require('../FileUtils.js');
const { findPlanAcceptanceOrderViolation } = require('./PlanAcceptanceOrder.js');
const { resolveAcceptanceCommand } = require('../Acceptance/AcceptanceProofRunner.js');
const { withAcceptanceEvidenceDecodeScope } = require('../Acceptance/AcceptanceEvidenceDecodeScope.js');
const { isAcceptanceAuditCodeTestCovered } = require('../Acceptance/AcceptanceAuditContext.js');
const { resolveVitestTestInvocation } = require('../Acceptance/VitestTestInvocation.js');
const {
  decodePlanContent,
  hashPlanContent,
  readCloseoutReceipt,
  validateCloseoutReceipt,
} = require('../Acceptance/AcceptanceCloseoutReceipt.js');

// @aiep aiep-implementation-plan#feature/plan-acceptance-descending
/**
 * PlanV1 contract: acceptanceRecords 必须按 evidence.datetime 倒序（最近在上）。
 * 同 datetime 行允许保留出现顺序（非严格倒序）。仅对 template === 'PlanV1' 的文档启用。
 */
function checkPlanAcceptanceRecordsDescending(context, file, doc, acceptances, results) {
  if (String(doc?.metadata?.template || '') !== 'PlanV1') return;
  const violation = findPlanAcceptanceOrderViolation(acceptances);
  if (!violation) return;
  const datetimeStr = String(violation.item?.evidence?.datetime || '').trim();
  results.push(failure({
    id: 'document-rules.acceptance-records-not-descending',
    message: `${file}: acceptanceRecords 必须按 datetime 倒序排列；${violation.item?.id || 'test/?'} (datetime=${datetimeStr}) 晚于上一行 ${violation.previousItem?.id || 'test/?'}`,
    files: [file],
    source: source(context),
    suggestion: '请将最新 test/<id> 行排在上方，旧记录在下；同 datetime 行可保留出现顺序。',
    tags: ['docs', 'document-rules'],
  }));
}

function checkPlanAcceptanceRecordsEvidence(context, file, doc, acceptances, results) {
  if (String(doc?.metadata?.template || '') !== 'PlanV1') return;
  if (!Array.isArray(acceptances) || acceptances.length === 0) return;
  const policyIds = new Set(
    (Array.isArray(doc?.rules) ? doc.rules : [])
      .map((rule) => String(rule?.id || '').trim())
      .filter(Boolean)
      .map((id) => `policy/${id}`),
  );
  for (const item of acceptances) {
    const evidence = item?.evidence && typeof item.evidence === 'object' ? item.evidence : {};
    const missing = ['covers', 'reviewed', 'datetime'].filter((field) => !String(evidence[field] || '').trim());
    if (missing.length > 0) {
      results.push(failure({
        id: 'document-rules.acceptance-records-missing-evidence',
        message: `${file}: ${item?.id || 'test/?'} 缺少 acceptanceRecords evidence 字段：${missing.join(', ')}`,
        files: [file],
        source: source(context),
        suggestion: 'PlanV1 的 test/<id> 行必须包含 covers=policy/<id>[,...]; reviewed=<who>; datetime=<RFC3339>。',
        tags: ['docs', 'document-rules'],
      }));
      continue;
    }
    const invalidReason = validateAcceptanceEvidenceSemantics(evidence, policyIds);
    if (!invalidReason) continue;
    results.push(failure({
      id: 'document-rules.acceptance-records-invalid-evidence',
      message: `${file}: ${item?.id || 'test/?'} acceptanceRecords evidence 语义无效：${invalidReason}`,
      files: [file],
      source: source(context),
      suggestion: 'covers 需为 policy/<slug>[,policy/<slug>...] 且都存在于当前文档 rules；reviewed 需非空；datetime 需为带时区 RFC3339 时间。',
      tags: ['docs', 'document-rules'],
    }));
  }
}

function checkPlanCodeTestProofs(context, file, feature, testPaths, acceptances, results, _cache = new Map(), document = null) {
  return checkPlanCodeTestProofsBatch(context, file, [{ feature, testPaths }], acceptances, results, document);
}

function checkPlanCodeTestProofsBatch(context, file, checks, acceptances, results, document = null, codeProjection = null) {
  return withAcceptanceEvidenceDecodeScope(() => checkPlanCodeTestProofsInScope(context, file, checks, acceptances, results, document, codeProjection));
}

function checkPlanCodeTestProofsInScope(context, file, checks, acceptances, results, document, codeProjection) {
  // 仅在本次同步逐项核验内共享，禁止把 freshness 成功状态带到下一阶段。
  const stage = { receipts: new Map(), currentPlanHash: undefined, codeProjection };
  for (const { feature, testPaths } of checks) {
    checkFeatureCodeTestProofs(context, file, feature, testPaths, acceptances, results, stage, document);
  }
}

function checkFeatureCodeTestProofs(context, file, feature, testPaths, acceptances, results, stage, document) {
  const sourceFiles = Array.isArray(feature?.evidence?.files) ? feature.evidence.files : [];
  const requirePlanCloseout = requiresPlanCloseoutReceipt(context, document);
  for (const testPath of testPaths) {
    const wantedTest = normalizePath(String(testPath || '').trim());
    if (isAcceptanceAuditCodeTestCovered(context, file, stage.codeProjection, feature, wantedTest)) continue;
    const matching = (Array.isArray(acceptances) ? acceptances : []).filter((item) => {
      if (item?.status !== 'pass') return false;
      const tests = Array.isArray(item?.evidence?.tests) ? item.evidence.tests : [];
      return tests.some((candidate) => normalizePath(String(candidate || '').trim()) === wantedTest);
    });
    if (matching.length === 0) {
      results.push(failure({
        id: 'document-rules.done-code-test-not-accepted',
        message: `${file}: ${feature?.id || 'feature'} (type=code) 的 tests= 未被 pass 验收记录精确对应：${wantedTest}`,
        files: [file],
        source: source(context),
        suggestion: `请在 acceptanceRecords 的 pass 记录中加入精确 tests= 路径：${wantedTest}；泛化描述不能替代逐路径绑定。`,
        tags: ['docs', 'document-rules'],
      }));
      continue;
    }

    if (!requirePlanCloseout) continue;
    const verified = matching.some((item) => isFreshAcceptanceForTest(context, file, item, wantedTest, sourceFiles, stage));
    if (verified) continue;
    results.push(failure({
      id: 'document-rules.done-code-test-proof-unverified',
      message: `${file}: ${feature?.id || 'feature'} 的测试 ${wantedTest} 只有 pass 文本或 proof 未通过当前命令、代码范围与 freshness 核验。`,
      files: [file],
      source: source(context),
        suggestion: `请使用 Acceptance runner 执行实际测试命令，再用 doc closeout 写入并验证对应 CloseoutReceiptV1；receipt scope 需覆盖 files= 源码与 tests= 测试路径。`,
      tags: ['docs', 'document-rules'],
    }));
  }
}

function requiresPlanCloseoutReceipt(context, document) {
  const metadata = document?.metadata || {};
  const templateId = String(metadata.template || '').trim();
  const binding = context.config?._templateBindings?.byId?.[templateId];
  const contract = binding?.contract;
  const actualType = String(metadata.type || '').trim();
  const registeredType = String(contract?.documentType || context.config?.documentTemplates?.[templateId]?.type || '').trim();

  // 未知、未固定或与当前 front matter 不一致时保留 fail-closed；receipt 只覆盖唯一 PlanV1 closeout writer 域。
  if (!templateId || !contract?.rules || !registeredType || registeredType !== actualType) return true;
  return templateId === 'PlanV1' || actualType === 'doc.plan';
}

function isFreshAcceptanceForTest(context, file, acceptance, testPath, sourceFiles, stage) {
  const evidence = acceptance?.evidence || {};
  const commandId = String(evidence.commandId || '').trim();
  const receiptRef = String(evidence.receiptRef || '').trim();
  if (!commandId || !receiptRef) return false;

  const key = JSON.stringify(['commandId', 'receiptRef', 'receiptId', 'proofRef', 'proofHash', 'commandSpecHash', 'scope']
    .map((field) => String(evidence[field] || '')));
  const gateConfig = context.config?.documentGate || {};
  if (!stage.receipts.has(key)) {
    const resolution = resolveAcceptanceCommand({ repoRoot: context.root, commandId, gateConfig });
    stage.receipts.set(key, resolution.ok ? { command: resolution.command, scoped: undefined } : null);
  }
  const shared = stage.receipts.get(key);
  if (!shared || !commandInvokesTest(shared.command, context.root, testPath)) return false;
  if (shared.scoped === undefined) {
    shared.scoped = null;
    const loaded = readCloseoutReceipt({ repoRoot: context.root, receiptRef });
    if (!loaded.ok || loaded.receipt.commandId !== commandId) return false;
    if (stage.currentPlanHash === undefined) stage.currentPlanHash = readCurrentPlanHash(context.root, file);
    if (!stage.currentPlanHash) return false;
    const verifiedReceipt = validateCloseoutReceipt({
      repoRoot: context.root,
      engineRoot: context.engineRoot,
      entryFile: context.entryFile,
      gateConfig,
      targetPlan: file,
      currentPlanHash: stage.currentPlanHash,
      evidence,
      receipt: loaded.receipt,
    });
    if (!verifiedReceipt.ok) return false;
    const scopedPaths = Array.isArray(shared.command.scopeFiles)
      ? shared.command.scopeFiles
      : (Array.isArray(verifiedReceipt.proof.freshness?.scopeFiles?.entries)
        ? verifiedReceipt.proof.freshness.scopeFiles.entries.map((item) => item?.path)
        : []);
    shared.scoped = new Set(scopedPaths.map((item) => normalizePath(String(item || '').trim())));
  }
  return Boolean(shared.scoped) && [...sourceFiles, testPath]
    .every((item) => shared.scoped.has(normalizePath(String(item || '').trim())));
}

function readCurrentPlanHash(repoRoot, file) {
  if (!file) return '';
  const root = path.resolve(repoRoot);
  const target = path.resolve(root, file);
  const relative = path.relative(root, target);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return '';
  try {
    const bytes = fs.readFileSync(target);
    decodePlanContent(bytes);
    return hashPlanContent(bytes);
  } catch {
    return '';
  }
}

function commandInvokesTest(command, repoRoot, testPath) {
  const vitest = resolveVitestTestInvocation(command, repoRoot);
  if (vitest) {
    const expected = path.resolve(repoRoot, testPath);
    return vitest.files.some((file) => process.platform === 'win32'
      ? file.toLowerCase() === expected.toLowerCase() : file === expected);
  }
  if (command?.resultContract === 'vitest-json') return false;
  const executable = path.basename(String(command?.executable || '')).toLowerCase();
  if (!['node', 'node.exe'].includes(executable) || !Array.isArray(command?.args)) return false;
  const expected = path.resolve(repoRoot, testPath);
  if (command.args[0] !== '--test') {
    const script = String(command.args[0] || '').trim();
    return Boolean(script) && !script.startsWith('-') && path.resolve(command.cwdAbsolute || repoRoot, script) === expected;
  }
  const scripts = [];
  let reporterSeen = false;
  let concurrencySeen = false;
  let readingOptions = true;
  for (const raw of command.args.slice(1)) {
    const item = String(raw || '').trim();
    if (!item) return false;
    if (readingOptions && item.startsWith('-')) {
      if (item === '--test-reporter=tap' && !reporterSeen) reporterSeen = true;
      else if (item === '--test-concurrency=1' && !concurrencySeen) concurrencySeen = true;
      else return false;
      continue;
    }
    readingOptions = false;
    scripts.push(item);
  }
  if (scripts.length === 0 || scripts.some((script) => !script || script.startsWith('-'))) return false;
  return scripts.some((script) => {
    const absolute = path.isAbsolute(script) ? path.resolve(script) : path.resolve(command.cwdAbsolute || repoRoot, script);
    return absolute === expected;
  });
}

function source(context) {
  return context.config.sources?.audit || '';
}

function validateAcceptanceEvidenceSemantics(evidence, policyIds) {
  const reviewed = String(evidence.reviewed || '').trim();
  if (!reviewed) return 'reviewed 不能为空';

  const datetime = String(evidence.datetime || '').trim();
  if (!isRfc3339WithTimezone(datetime)) {
    return 'datetime 必须是可解析且带时区的 RFC3339 时间';
  }

  const coversRaw = String(evidence.covers || '').trim();
  const covers = coversRaw.split(',').map((part) => part.trim()).filter(Boolean);
  if (covers.length === 0) return 'covers 不能为空';
  for (const cover of covers) {
    if (!/^policy\/[a-z][a-z0-9-]{0,63}$/.test(cover)) {
      return `covers 包含非法项 ${cover}`;
    }
    if (!policyIds.has(cover)) {
      return `covers 引用了当前文档不存在的 policy ${cover}`;
    }
  }
  return '';
}

function isRfc3339WithTimezone(value) {
  // 带时区：Z 或 ±HH:MM；并要求 Date.parse 可解析。
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  return !Number.isNaN(Date.parse(value));
}

module.exports = {
  checkPlanAcceptanceRecordsDescending,
  checkPlanAcceptanceRecordsEvidence,
  checkPlanCodeTestProofs,
  checkPlanCodeTestProofsBatch,
  commandInvokesTest,
};
