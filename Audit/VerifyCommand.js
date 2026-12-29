// @aiep fast-verify-proof-closeout-plan#feature/fast-verify
const fs = require('fs');
const path = require('path');
const { assertGitPathsRepresentable, getChangedFiles, isGitRepo } = require('./GitUtils.js');
const { filterHostUpgradeArtifacts } = require('./HostUpgradeArtifacts.js');

const MAX_FAST_COMMANDS = 5;

const FAST_VERIFY_LIMITS = [
  'verify fast 只生成建议命令，不执行测试。',
  '结果 verified=false，不替代 aiaudit audit、npm run ci 或人工验收。',
  `默认最多输出 ${MAX_FAST_COMMANDS} 条建议命令。`,
  'doc-op/trust-loop/dist/build/coverage/node_modules 默认只计数，不暴露路径。',
];

const FOCUSED_TEST_MAPPINGS = [
  {
    id: 'test.fast-verify',
    command: 'node Tests/AuditIntegration/CheckFastVerifyCommand.mjs',
    reason: 'verify fast 输出契约或映射逻辑被修改。',
    matches: (file) => file === 'packages/aiaudit/Audit/VerifyCommand.js',
  },
  {
    id: 'test.cli-usability',
    command: 'node Tests/AuditIntegration/CheckCliUsability.mjs',
    reason: 'CLI 入口或帮助文案被修改。',
    matches: (file) => file === 'packages/aiaudit/AIAudit.js' || file === 'packages/aiaudit/CliText.js',
  },
  {
    id: 'test.doc-command',
    command: 'node Tests/AuditIntegration/CheckDocCommandParsing.mjs',
    reason: '文档命令解析或交互入口被修改。',
    matches: (file) => /^packages\/aiaudit\/Audit\/Doc(?:Command|UpdateCommand|ReadArchiveCommand|SearchCommand|DiagnoseCommand)\.js$/.test(file),
  },
  {
    id: 'test.doc-closeout',
    command: 'node Tests/AuditIntegration/CheckDocCloseoutCommand.mjs',
    reason: '文档 closeout 证据写入链路被修改。',
    matches: (file) => /^packages\/aiaudit\/Audit\/Doc(?:CloseoutCommand|Evidence)\.js$/.test(file),
  },
  {
    id: 'test.host-bootstrap',
    command: 'node Tests/AuditIntegration/CheckHostBootstrap.mjs',
    reason: '宿主初始化或升级脚手架被修改。',
    matches: (file) => file === 'packages/aiaudit/Audit/HostBootstrap.js',
  },
  {
    id: 'test.report-output',
    command: 'node Tests/AuditIntegration/CheckAgentOutputEfficiency.mjs',
    reason: '审计报告输出或代理摘要被修改。',
    matches: (file) => file === 'packages/aiaudit/Audit/ReportPrinter.js',
  },
];

function runFastVerifyCommand(options = {}) {
  const repoRoot = options.repoRoot || process.cwd();
  const plan = readFastVerifyPlan(repoRoot, options.planFile || '');
  if (!plan.ok) return plan;
  const rawChangedFiles = isGitRepo(repoRoot) ? getChangedFiles(repoRoot) : [];
  assertGitPathsRepresentable(rawChangedFiles, 'verify fast changed-set');
  const upgradeArtifacts = filterHostUpgradeArtifacts(rawChangedFiles);
  const classified = classifyFastVerifyFiles(upgradeArtifacts.files, upgradeArtifacts.ignored);
  const changedPaths = classified.relevant.map((item) => item.path);
  const modules = summarizeModules(changedPaths);
  const selected = buildSelectedCommands(changedPaths, plan.testPaths);

  return {
    command: 'verify fast',
    ok: true,
    mode: 'fast',
    status: 'advice',
    verified: false,
    planFile: options.planFile || '',
    counts: {
      changed: rawChangedFiles.length,
      relevant: changedPaths.length,
      ignored: classified.ignored.length,
    },
    selectedCommands: selected.commands,
    modules,
    fallback: selected.fallback,
    decision: {
      acceptance: 'not-verified',
      reason: 'verify fast 只建议下一步验证命令，不执行测试、不替代 audit/CI。',
    },
    limits: FAST_VERIFY_LIMITS,
    skippedRepoWideCommands: ['npm run test', 'npm run ci'],
    notAuditDecision: true,
    exitCode: 0,
  };
}

function readFastVerifyPlan(repoRoot, planFile) {
  if (!planFile) return { ok: true, testPaths: [] };
  const root = path.resolve(repoRoot);
  const absoluteFile = path.resolve(root, planFile);
  if (!isWithinRoot(root, absoluteFile) || !fs.existsSync(absoluteFile)) {
    return buildFailure(`verify plan --file 必须指向存在的 PlanV1：${planFile}`, planFile);
  }
  const markdown = fs.readFileSync(absoluteFile, 'utf8');
  if (!/^---[\s\S]*?^template:\s*PlanV1\s*$[\s\S]*?^---/m.test(markdown)) {
    return buildFailure(`verify plan --file 仅支持 PlanV1：${planFile}`, planFile);
  }
  const testPaths = [...markdown.matchAll(/;\s*tests=([^\r\n]+)/g)]
    .flatMap((match) => match[1].split(','))
    .map((item) => item.trim().replace(/\\/g, '/'))
    .filter((item) => item && item !== 'manual' && /\.(?:c?js|mjs)$/i.test(item))
    .filter((item) => isWithinRoot(root, path.resolve(root, item)) && fs.existsSync(path.resolve(root, item)));
  return { ok: true, testPaths: [...new Set(testPaths)] };
}

function buildFailure(message, planFile) {
  return {
    command: 'verify fast',
    ok: false,
    mode: 'fast',
    status: 'advice',
    verified: false,
    planFile,
    counts: { changed: 0, relevant: 0, ignored: 0 },
    selectedCommands: [],
    modules: [],
    fallback: '',
    decision: {
      acceptance: 'not-verified',
      reason: 'verify fast 参数无效，未执行测试、不替代 audit/CI。',
    },
    limits: FAST_VERIFY_LIMITS,
    skippedRepoWideCommands: ['npm run test', 'npm run ci'],
    notAuditDecision: true,
    exitCode: 2,
    message,
  };
}

function buildSelectedCommands(changedPaths, testPaths) {
  const normalizedTests = [...new Set(Array.isArray(testPaths) ? testPaths : [])];
  const normalizedChangedPaths = [...new Set(Array.isArray(changedPaths) ? changedPaths : [])];
  const commands = [];
  for (const file of normalizedTests) {
    commands.push({
      id: `plan.test.${commands.length + 1}`,
      command: `node ${quoteCliArg(file)}`,
      required: true,
      reason: 'PlanV1 featureList tests= 声明的 focused Node 测试。',
    });
  }
  for (const mapping of FOCUSED_TEST_MAPPINGS) {
    if (!normalizedChangedPaths.some((file) => mapping.matches(file))) continue;
    commands.push({
      id: mapping.id,
      command: mapping.command,
      required: true,
      reason: mapping.reason,
    });
  }
  const hasAuditAdvice = normalizedChangedPaths.length > 0;
  const auditCommand = {
    id: 'audit.changed',
    command: 'aiaudit audit',
    required: true,
    reason: '审计当前 changed-set；verify fast 不拼接长 --only 列表。',
  };
  const deduped = dedupeCommands(commands);
  const budget = hasAuditAdvice ? MAX_FAST_COMMANDS - 1 : MAX_FAST_COMMANDS;
  const selected = deduped.slice(0, Math.max(0, budget));
  if (hasAuditAdvice) selected.push(auditCommand);
  const hasFocused = selected.some((item) => item.id !== 'audit.changed');
  return {
    commands: selected.slice(0, MAX_FAST_COMMANDS),
    fallback: hasFocused
      ? ''
      : (hasAuditAdvice
        ? '无可靠 focused 映射；已降级为短命令 aiaudit audit，未推断或执行 repo-wide 测试。'
        : '当前无相关 changed-set；未推断或执行 repo-wide 测试。'),
  };
}

function dedupeCommands(commands) {
  const seen = new Set();
  const out = [];
  for (const item of commands) {
    const key = item.command;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function classifyFastVerifyFiles(files, preIgnored = []) {
  const relevant = [];
  const ignored = Array.isArray(preIgnored) ? [...preIgnored] : [];
  for (const item of Array.isArray(files) ? files : []) {
    const file = normalizeGitPath(item && item.path);
    if (!file) continue;
    const ignoredReason = getIgnoredFastVerifyReason(file);
    if (ignoredReason) {
      ignored.push({ status: String(item.status || ''), reason: ignoredReason });
      continue;
    }
    relevant.push({ status: String(item.status || ''), path: file });
  }
  return { relevant, ignored };
}

function getIgnoredFastVerifyReason(file) {
  if (!file) return 'empty-path';
  if (file.startsWith('.openfsn/aiaudit/doc-ops/')) return 'doc-op-proof';
  if (file.startsWith('.openfsn/aiaudit/trust-loop/')) return 'trust-loop-artifact';
  if (/(?:^|\/)(?:dist|build|coverage|node_modules)(?:\/|$)/.test(file)) return 'generated-or-dependency';
  return '';
}

function normalizeGitPath(value) {
  return String(value || '').replace(/^\.\//, '');
}

function summarizeModules(paths) {
  const grouped = new Map();
  for (const file of paths) {
    const id = getFastVerifyModuleId(file);
    const bucket = grouped.get(id) || [];
    bucket.push(file);
    grouped.set(id, bucket);
  }
  return [...grouped.entries()]
    .map(([id, files]) => ({ id, changedCount: files.length }))
    .sort((left, right) => left.id.localeCompare(right.id));
}

function getFastVerifyModuleId(file) {
  const parts = String(file || '').split('/').filter(Boolean);
  if (parts.length === 0) return 'root';
  if (parts[0] === 'packages' && parts[1] === 'aiaudit') {
    if (parts[2] === 'Audit') return 'packages/aiaudit/Audit';
    return 'packages/aiaudit';
  }
  if (parts[0] === 'Tests' && parts[1]) return parts.slice(0, 2).join('/');
  if ((parts[0] === 'docs' || parts[0] === 'packages') && parts[1]) return parts.slice(0, 2).join('/');
  return parts[0];
}

function isWithinRoot(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function quoteCliArg(value) {
  const raw = String(value || '');
  if (/^[A-Za-z0-9_./:@-]+$/.test(raw)) return raw;
  return `"${raw.replace(/"/g, '\\"')}"`;
}

module.exports = {
  runFastVerifyCommand,
};
