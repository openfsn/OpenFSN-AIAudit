// @aiep fast-verify-proof-closeout-plan#feature/fast-verify
const fs = require('fs');
const path = require('path');
const auditDefaults = require('../AuditDefaults.config.js');
const hostDefaults = require('../bootstrap/AiAudit.host.defaults.js');
const { loadAuditConfig, mergeAuditConfig, resolveConfigPath } = require('./AuditConfig.js');
const { resolveAcceptanceCommand } = require('./Acceptance/AcceptanceProofRunner.js');
const {
  commandScopeCoversTest,
  resolveTestInvocation,
  sameRepoFilePath,
} = require('./Acceptance/TestInvocationMapping.js');
const { assertGitPathsRepresentable, getChangedFiles, isGitRepo } = require('./GitUtils.js');
const { getHostRoot, isEngineDevRepo } = require('./HostBootstrap.js');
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
  // 仅当 PlanV1 含非 .js/.mjs/.cjs 测试路径时惰性加载目标仓库配置，保持普通 verify --fast 轻量零配置加载边界。
  const needsCommandProfile = plan.testPaths.some((item) => !/\.(?:c?js|mjs)$/i.test(item));
  const gateConfig = options.gateConfig || (needsCommandProfile ? loadFastVerifyGateConfig(repoRoot, options) : {});
  const selected = buildSelectedCommands(changedPaths, plan.testPaths, { repoRoot, gateConfig });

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
  // 在分号处截断，避免吞掉紧随其后的 ; owner=... 等元数据字段，并保留安全的非 JS 测试路径。
  const testPaths = [...markdown.matchAll(/;\s*tests=([^;\r\n]+)/g)]
    .flatMap((match) => match[1].split(','))
    .map((item) => item.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter((item) => isSafeExistingPlanTestPath(root, item));
  return { ok: true, testPaths: [...new Set(testPaths)] };
}

function isSafeExistingPlanTestPath(root, normalized) {
  if (!normalized || normalized === 'manual' || normalized.includes('\0')) return false;
  if (/^[a-z]:|^\//i.test(normalized) || path.isAbsolute(normalized) || path.win32.isAbsolute(normalized)) return false;
  if (/[*?\[\]{}]/.test(normalized)) return false;
  if (normalized.split('/').some((part) => !part || part === '.' || part === '..')) return false;
  const absolute = path.resolve(root, normalized);
  if (!isWithinRoot(root, absolute) || path.relative(root, absolute) === '') return false;
  try {
    return fs.existsSync(absolute) && fs.statSync(absolute).isFile();
  } catch {
    return false;
  }
}

function loadFastVerifyGateConfig(repoRoot, options = {}) {
  try {
    const devRepo = isEngineDevRepo(repoRoot);
    const hostRoot = getHostRoot(repoRoot);
    const configPath = resolveConfigPath(repoRoot, hostRoot, options.configFile);
    const explicitCliConfig = Boolean(options.configFile && String(options.configFile).trim());
    const externalConfig = explicitCliConfig
      && path.resolve(configPath) !== path.join(path.resolve(hostRoot), 'AiAudit.config.js');
    const layers = [auditDefaults];
    if (!devRepo && !externalConfig) layers.push(hostDefaults);
    const userConfig = loadAuditConfig(repoRoot, configPath);
    const merged = mergeAuditConfig({}, ...layers, userConfig);
    return merged?.documentGate || {};
  } catch {
    return {};
  }
}

function collectRegisteredTestMappings(repoRoot, gateConfig) {
  if (gateConfig?.commandProfile?.enabled !== true) return [];
  const registry = gateConfig.commandProfile.commands;
  if (!registry || typeof registry !== 'object') return [];
  const resolved = [];
  for (const commandId of Object.keys(registry)) {
    const result = resolveAcceptanceCommand({ repoRoot, gateConfig, commandId });
    if (!result.ok || !result.command) continue;
    const invocation = resolveTestInvocation(result.command, repoRoot);
    if (!invocation) continue;
    resolved.push({ commandId, command: result.command, invocation });
  }
  return resolved;
}

function hasControlChars(value) {
  return /[\r\n\0]/.test(String(value ?? ''));
}

function formatSuggestedCommand(command, commandId = '') {
  const cwdRelative = String(command?.cwdRelative || '').trim();
  if (cwdRelative && cwdRelative !== '.') {
    const id = String(commandId || command?.commandId || '').trim();
    if (!id || hasControlChars(id)) return '';
    const quotedId = quoteCliArg(id);
    // 非根目录工作目录命令直接在仓库根执行会丢失相对路径上下文，改用带 --command-id 的 acceptance run。
    return quotedId ? `aiaudit acceptance run --command-id ${quotedId}` : '';
  }
  const parts = [command?.executable, ...(Array.isArray(command?.args) ? command.args : [])];
  if (!parts[0] || parts.some((part) => typeof part !== 'string' || !part || hasControlChars(part))) {
    return '';
  }
  const quoted = parts.map(quoteCliArg);
  if (quoted.some((part) => !part)) return '';
  return quoted.join(' ');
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

function buildSelectedCommands(changedPaths, testPaths, context = {}) {
  const normalizedTests = [...new Set(Array.isArray(testPaths) ? testPaths : [])];
  const normalizedChangedPaths = [...new Set(Array.isArray(changedPaths) ? changedPaths : [])];
  const commands = [];
  let registeredMappings = null;
  for (const file of normalizedTests) {
    if (/\.(?:c?js|mjs)$/i.test(file)) {
      commands.push({
        id: `plan.test.${commands.length + 1}`,
        command: `node ${quoteCliArg(file)}`,
        required: true,
        reason: 'PlanV1 featureList tests= 声明的 focused Node 测试。',
      });
      continue;
    }
    if (!context.repoRoot) continue;
    if (registeredMappings === null) {
      registeredMappings = collectRegisteredTestMappings(context.repoRoot, context.gateConfig);
    }
    const expected = path.resolve(context.repoRoot, file);
    const matched = registeredMappings.find((entry) =>
      entry.invocation.files.some((target) => sameRepoFilePath(target, expected))
      && commandScopeCoversTest(entry.command, context.repoRoot, file));
    if (!matched) continue;
    const commandText = formatSuggestedCommand(matched.command, matched.commandId);
    if (!commandText) continue;
    commands.push({
      id: `plan.test.${commands.length + 1}`,
      command: commandText,
      required: true,
      reason: `PlanV1 featureList tests= 声明且已在 commandProfile (${matched.commandId}) 登记的 focused 测试命令。`,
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
  if (hasControlChars(raw)) return '';
  if (/^[A-Za-z0-9_./:@=-]+$/.test(raw)) return raw;
  return `"${raw.replace(/([\\"])/g, '\\$1')}"`;
}

module.exports = {
  formatSuggestedCommand,
  quoteCliArg,
  runFastVerifyCommand,
};
