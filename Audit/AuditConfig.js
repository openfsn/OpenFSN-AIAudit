// @aiep m1-workspace-skeleton-plan#feature/audit-root-resolver
const fs = require('fs');
const path = require('path');
const Module = require('module');
const auditDefaults = require('../AuditDefaults.config.js');
const hostDefaults = require('../bootstrap/AiAudit.host.defaults.js');
const {
  mergeTemplateContractsIntoDocumentTemplates,
  mergeHostCustomTemplatesIntoDocumentTemplates,
} = require('./Template/TemplateLoader.js');
const { getGlobalStoreRoot } = require('./Template/TemplateContractPaths.js');
const { loadProfiles } = require('./Profiles/ProfileLoader.js');
const { STRICT_PRESET, isStrictnessStrict } = require('./StrictPreset.js');
const {
  getHostRoot,
  isEngineDevRepo,
  resolveConfigPath,
  ensureHostReady,
  HOST_CONFIG_FILE,
} = require('./HostBootstrap.js');

function isExplicitExternalConfig(configPath, hostRoot) {
  const resolved = path.resolve(configPath);
  const hostConfig = path.join(path.resolve(hostRoot), HOST_CONFIG_FILE);
  return resolved !== hostConfig;
}

const CONFIG_FILE = 'AiAudit.config.js';
const PROTECTED_ROOT_DIRS = new Set(['.git', 'node_modules']);

/**
 * safe allow-root 只接受仓库根的一层目录。该限制避免把路径穿越、绝对路径或工具内部目录写入宿主白名单。
 * @param {unknown} value
 * @returns {{ok: true, value: string} | {ok: false, message: string}}
 */
function normalizeAllowedRootDir(value) {
  const raw = String(value || '').trim();
  if (!raw) return { ok: false, message: '--add 需要非空的根目录名。' };
  if (path.isAbsolute(raw) || path.win32.isAbsolute(raw)) {
    return { ok: false, message: '--add 只能使用相对根目录，不能使用绝对路径。' };
  }
  if (raw === '.' || raw === '..' || raw.includes('/') || raw.includes('\\')) {
    return { ok: false, message: '--add 只能使用单层根目录名，不能包含 ./、../ 或路径分隔符。' };
  }
  if (PROTECTED_ROOT_DIRS.has(raw.toLowerCase())) {
    return { ok: false, message: `--add 不允许修改受保护目录：${raw}。` };
  }
  return { ok: true, value: raw };
}

function quoteConfigString(value) {
  return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function findMatchingDelimiter(source, start, open, close) {
  let depth = 0;
  let quote = '';
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (lineComment) {
      if (char === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = '';
      }
      continue;
    }
    if (char === '/' && next === '/') {
      lineComment = true;
      index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      blockComment = true;
      index += 1;
      continue;
    }
    if (char === '\'' || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === open) depth += 1;
    if (char === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * 只改 CommonJS 宿主 config 的 allowedRootDirs 数组文字；无法可靠定位时拒绝写入，避免破坏用户配置。
 * @param {string} source
 * @param {string[]} allowedRootDirs
 * @returns {{ok: true, source: string} | {ok: false, message: string}}
 */
function rewriteAllowedRootDirsConfigSource(source, allowedRootDirs) {
  const serialized = `[${allowedRootDirs.map(quoteConfigString).join(', ')}]`;
  const propertyPattern = /(?:^|[,{]\s*)allowedRootDirs\s*:\s*\[/gm;
  const match = propertyPattern.exec(source);
  if (match) {
    const arrayStart = propertyPattern.lastIndex - 1;
    const arrayEnd = findMatchingDelimiter(source, arrayStart, '[', ']');
    if (arrayEnd < 0) {
      return { ok: false, message: '无法安全解析 AiAudit.config.js 中的 allowedRootDirs 数组。' };
    }
    return {
      ok: true,
      source: `${source.slice(0, arrayStart)}${serialized}${source.slice(arrayEnd + 1)}`,
    };
  }

  const exportMatch = /module\.exports\s*=\s*\{/.exec(source);
  if (!exportMatch) {
    return { ok: false, message: 'AiAudit.config.js 必须使用 module.exports = { ... }，才能由 allow-root 安全编辑。' };
  }
  const objectStart = source.indexOf('{', exportMatch.index);
  const objectEnd = findMatchingDelimiter(source, objectStart, '{', '}');
  if (objectEnd < 0) {
    return { ok: false, message: '无法安全解析 AiAudit.config.js 的 module.exports 对象。' };
  }
  const beforeClose = source.slice(0, objectEnd);
  const last = beforeClose.trimEnd().slice(-1);
  const separator = last === '{' || last === ',' ? '' : ',';
  const insertion = `${separator}\n  allowedRootDirs: ${serialized},\n`;
  return {
    ok: true,
    source: `${beforeClose}${insertion}${source.slice(objectEnd)}`,
  };
}

function writeFileAtomically(filePath, content) {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // 清理失败不掩盖原写入错误。
    }
    throw error;
  }
}

function isAuditPackageRoot(dir) {
  const abs = path.resolve(dir);
  return (
    fs.existsSync(path.join(abs, 'AIAudit.js')) &&
    fs.existsSync(path.join(abs, 'Templates'))
  );
}

/**
 * 解析 AIAudit 包根（模板、allowlist、内置 Profile 等资源根），与宿主 repoRoot 分离。
 * @param {{ root?: string, entryFile?: string, auditRoot?: string }} opts
 * @returns {string} 绝对路径
 */
function resolveAuditRoot({ root, entryFile, auditRoot } = {}) {
  const normalizedRoot = root ? path.resolve(root) : process.cwd();

  if (auditRoot && String(auditRoot).trim()) {
    return path.isAbsolute(auditRoot)
      ? path.resolve(auditRoot)
      : path.resolve(normalizedRoot, auditRoot);
  }

  if (entryFile) {
    const entryDir = path.dirname(path.resolve(entryFile));
    if (isAuditPackageRoot(entryDir)) {
      return entryDir;
    }
  }

  const pkg = path.join(normalizedRoot, 'packages', 'aiaudit');
  if (isAuditPackageRoot(pkg)) {
    return pkg;
  }

  const legacy = path.join(normalizedRoot, 'Scripts', 'AuditScript');
  if (isAuditPackageRoot(legacy)) {
    return legacy;
  }

  if (entryFile) {
    return path.dirname(path.resolve(entryFile));
  }

  return pkg;
}
const CONCAT_CONFIG_FIELDS = [
  'auditInfrastructureDirs',
  'auditInfrastructureFiles',
  'cochangeRules',
  'documentProfiles',
  'directDependencyRules',
  'discouragedPatterns',
  'ruleAllowlist',
  'forbiddenPathPatterns',
  'managedPackages',
  'migrationPatterns',
  'protectedChangeApprovals',
  'requiredPaths',
  'riskyFileNamePatterns',
  'securityCriticalPatterns',
  'sensitiveFilePatterns',
  'staleReferencePatterns',
  'templateDirs',
  'documentTerminology',
];

function loadAuditConfig(root, configFile = CONFIG_FILE) {
  const targetConfigFile = configFile || CONFIG_FILE;
  const configPath = path.isAbsolute(targetConfigFile)
    ? targetConfigFile
    : path.join(root, targetConfigFile);
  if (!fs.existsSync(configPath)) {
    return {};
  }

  return loadCommonJsModuleFromFile(configPath);
}

function loadCommonJsModuleFromFile(filePath) {
  const absPath = path.resolve(filePath);
  const source = fs.readFileSync(absPath, 'utf8');
  const loadedModule = new Module(absPath, module.parent || module);
  loadedModule.filename = absPath;
  loadedModule.paths = Module._nodeModulePaths(path.dirname(absPath));
  loadedModule._compile(source, absPath);
  return loadedModule.exports;
}

function loadMergedAuditConfig(root, configFile = CONFIG_FILE, baseConfig = {}, resolveOpts = {}) {
  const repoRoot = path.resolve(root);
  const engineRoot = resolveAuditRoot({
    root: repoRoot,
    entryFile: resolveOpts.entryFile,
    auditRoot: resolveOpts.auditRoot,
  });
  const devRepo = resolveOpts.isEngineDevRepo ?? isEngineDevRepo(repoRoot);
  const hostRoot = resolveOpts.hostRoot || getHostRoot(repoRoot);
  const explicitCli = resolveOpts.explicitCliConfig === true;
  const externalConfig = explicitCli && isExplicitExternalConfig(configFile, hostRoot);
  const layers = [auditDefaults];
  if (!devRepo && !externalConfig) {
    layers.push(hostDefaults);
  }
  const userConfig = resolveOpts.session && typeof resolveOpts.session.getRawUserConfig === 'function'
    ? resolveOpts.session.getRawUserConfig(() => loadAuditConfig(repoRoot, configFile))
    : loadAuditConfig(repoRoot, configFile);

  // strict 档位：先做「不含预设」的合并以探测 strictness（userConfig 胜出，hostDefaults 兜底——后者按设计
  // 不带 strictness）。探测到 'strict' 时，把内置 STRICT_PRESET 作为「插在 userConfig 之前」的一层注入，
  // 使宿主显式配置仍能逐条覆盖放宽，同时默认走严格基线。引擎基线（auditDefaults/hostDefaults）保持 balanced。
  const mergedWithoutStrict = mergeAuditConfig(baseConfig, ...layers, userConfig);
  const strictActive = isStrictnessStrict(mergedWithoutStrict);
  const effectiveLayers = strictActive ? [...layers, STRICT_PRESET] : layers;
  const merged = strictActive
    ? mergeAuditConfig(baseConfig, ...effectiveLayers, userConfig)
    : mergedWithoutStrict;

  // F-01：关键策略键来源层探测（按合并序逐层记录显式定义者）。userConfig 层名按解析模式区分。
  const userLayerName = devRepo ? 'engine-dev' : (externalConfig ? 'explicit-config' : 'host');
  const layeredConfigs = [{ name: 'audit-defaults', config: auditDefaults }];
  if (!devRepo && !externalConfig) {
    layeredConfigs.push({ name: 'host-defaults', config: hostDefaults });
  }
  if (strictActive) {
    layeredConfigs.push({ name: 'strict-preset', config: STRICT_PRESET });
  }
  layeredConfigs.push({ name: userLayerName, config: userConfig });
  merged._criticalPolicySources = computeCriticalPolicySources(layeredConfigs, merged);
  // 宿主系统模板根按引擎运行形态分流（0036）：
  //   dev / 显式外部 config → 引擎包内（engineRoot，自审计同源）；
  //   pkg（打包 exe）宿主 → 用户全局库 ~/.openfsn/aiaudit/Templates/（缺库硬报错引导 install --global）；
  //   源码 / NPM 宿主 → 引擎包内（与 dev 同根，使用引擎 allowlist，不依赖每项目副本）。
  let templateRoot;
  if (devRepo || externalConfig) {
    templateRoot = engineRoot;
  } else if (process.pkg) {
    // pkg 宿主：模板取自用户全局库。缺库不在此硬抛（init / doctor 等无需模板）——audit 语义命令由
    // checkHostReady 前置只读探测产出结构化 global-store-missing（exit 2 + 指引 install --global）；
    // 此处缺库时由下方 existsSync 守卫自动跳过模板合并。
    templateRoot = getGlobalStoreRoot();
  } else {
    templateRoot = engineRoot;
  }
  if (fs.existsSync(templateRoot) && fs.existsSync(engineRoot)) {
    mergeTemplateContractsIntoDocumentTemplates(merged, templateRoot, {
      engineRoot,
      repoRoot,
      session: resolveOpts.session,
    });
  }
  // 0040：真实宿主（hostRoot != engineRoot）恢复加载其 Templates/ 根级自定义模板（排除 System/）。
  // 系统模板仍单源（上行的 templateRoot）；自审计同根不触发。源码与 pkg 形态对称——自定义模板恒从
  // 宿主仓库目录加载，与系统模板的分发形态无关。
  if (fs.existsSync(engineRoot) && path.resolve(hostRoot) !== path.resolve(engineRoot)) {
    mergeHostCustomTemplatesIntoDocumentTemplates(merged, hostRoot, {
      engineRoot,
      repoRoot,
      session: resolveOpts.session,
    });
  }

  // §17: 加载 Profile manifest 并生成 tightens 映射
  const profileIds = Array.isArray(merged.projectProfiles) ? merged.projectProfiles : [];
  if (profileIds.length > 0) {
    const { profiles, tightens, errors } = loadProfiles(repoRoot, profileIds, engineRoot);
    merged._loadedProfiles = profiles;
    merged._profileTightens = Object.fromEntries(tightens);
    merged._profileErrors = errors;
  } else {
    merged._loadedProfiles = [];
    merged._profileTightens = {};
    merged._profileErrors = [];
  }

  return merged;
}

function mergeAuditConfig(...configs) {
  const merged = {};

  for (const current of configs) {
    if (!current || typeof current !== 'object') continue;
    for (const [key, value] of Object.entries(current)) {
      if (CONCAT_CONFIG_FIELDS.includes(key)) {
        merged[key] = [
          ...(Array.isArray(merged[key]) ? merged[key] : []),
          ...(Array.isArray(value) ? value : []),
        ];
      } else if (isPlainObject(merged[key]) && isPlainObject(value)) {
        merged[key] = { ...merged[key], ...value };
        if (key === 'sourceFileNaming'
          && Object.prototype.hasOwnProperty.call(value, 'extensions')
          && !Object.prototype.hasOwnProperty.call(value, 'groups')) {
          delete merged[key].groups;
        }
      } else {
        merged[key] = value;
      }
    }
  }

  return merged;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.getPrototypeOf(value) === Object.prototype;
}

// F-01：审计治理关键策略键——其生效值与来源层对宿主须可见，避免「曾经显式 ON、清空 config 后
// 静默回落默认」无感知。仅做来源层标注（无状态引擎无法检测时序退化），不做「OFF 即告警」。
const CRITICAL_POLICY_KEYS = [
  'documentGate.requireManagedMarkdown',
  'documentGate.includePatterns',
  'protectedDirs',
  'cochangeRules',
  'managedPackages',
  'docAnchor.enabled',
  'documentNaming.roots',
  // ISSUE-005：文件名字符集档位（生效值 + 来源层可见）；unicode 档在 config explain 标注高风险（形态 A，不进 audit 主流程）。
  'documentNaming.filenameCharset',
];

function getKeyPath(obj, keyPath) {
  let cur = obj;
  for (const seg of keyPath.split('.')) {
    if (!cur || typeof cur !== 'object' || !(seg in cur)) return { defined: false };
    cur = cur[seg];
  }
  return { defined: true, value: cur };
}

/**
 * 计算关键策略键的生效值与来源层。
 * - 来源层 = 合并序中最后一个显式定义该键路径的层；CONCAT 键列出全部非空贡献层（a+b）；都未定义 → unset。
 * - value：数组→长度，对象→'(object)'，原始值原样（null 归一为 null）。
 *
 * @param {Array<{name: string, config: object}>} layeredConfigs 按合并序（低→高）
 * @param {object} mergedConfig
 * @returns {Record<string, {value: unknown, source: string}>}
 */
function computeCriticalPolicySources(layeredConfigs, mergedConfig) {
  const out = {};
  for (const keyPath of CRITICAL_POLICY_KEYS) {
    const topKey = keyPath.split('.')[0];
    const isConcat = CONCAT_CONFIG_FIELDS.includes(topKey);
    const contributors = [];
    for (const { name, config } of layeredConfigs) {
      const probe = getKeyPath(config, keyPath);
      if (!probe.defined) continue;
      if (isConcat) {
        // CONCAT 键：仅非空贡献计入来源（空数组不算声明）。
        if (Array.isArray(probe.value) && probe.value.length === 0) continue;
      }
      contributors.push(name);
    }
    const source = contributors.length === 0
      ? 'unset'
      : (isConcat ? contributors.join('+') : contributors[contributors.length - 1]);
    const effective = getKeyPath(mergedConfig, keyPath);
    const raw = effective.defined ? effective.value : undefined;
    let value;
    if (Array.isArray(raw)) value = raw.length;
    else if (raw !== null && typeof raw === 'object') value = '(object)';
    else value = raw === undefined ? null : raw;
    out[keyPath] = { value, source };
  }
  return out;
}

module.exports = {
  CONFIG_FILE,
  normalizeAllowedRootDir,
  rewriteAllowedRootDirsConfigSource,
  writeFileAtomically,
  resolveAuditRoot,
  resolveConfigPath,
  isEngineDevRepo,
  getHostRoot,
  ensureHostReady,
  loadAuditConfig,
  loadMergedAuditConfig,
  mergeAuditConfig,
  computeCriticalPolicySources,
};
