// @aiep ofsui-acceptance-capacity-security-fix-plan#feature/security-precision
/**
 * 项目结构、源码大小与命名规则实现；规则仍由 ConfigurableRules 统一注册。
 */
const fs = require('fs');
const path = require('path');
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
const { gitOrEmpty } = require('../GitUtils.js');
const { failure, info, pass, warning } = require('../RuleRunner.js');
const { isCanonicalStateDocShardPath } = require('../StateDocSharding.js');
const { resolveRuleLevel } = require('../RuleLevelPolicy.js');
const { computeConfigHealth } = require('../AuditContext.js');
const { evaluateAllowlist } = require('../RuleAllowlistPolicy.js');

function checkLargeFiles(context) {
  const largeFiles = [];

  for (const file of context.changedFiles) {
    const absolute = path.join(context.root, file.path);
    if (!fs.existsSync(absolute)) continue;
    const stats = fs.statSync(absolute);
    const fileConfig = getFileConfig(context, file.path);
    if (stats.isFile() && stats.size > fileConfig.maxFileSizeBytes) {
      largeFiles.push(`${file.path} (${formatBytes(stats.size)})`);
    }
  }

  if (largeFiles.length === 0) return null;
  return resultForLevel(
    context,
    'largeFiles',
    `检测到大文件，请确认是否应提交或改用资源管理方案：${largeFiles.join(', ')}`,
    source(context, 'git'),
  );
}

function checkSourceCodeSize(context) {
  const cfg = context.config.sourceCodeSize || {};
  if (cfg.enabled !== true) return null;

  const results = [];
  const baselines = buildLegacyBaselineMap(cfg.legacyBaseline);

  for (const file of context.changedFiles) {
    const normalized = normalizePath(file.path);
    const fileConfig = getFileConfig(context, normalized);
    const effectiveCfg = fileConfig.sourceCodeSize || cfg;
    const profile = findConfiguredSourceProfile(normalized, effectiveCfg);
    if (!profile) continue;

    const absolute = path.join(context.root, normalized);
    if (!fs.existsSync(absolute)) continue;
    const stats = fs.statSync(absolute);
    if (!stats.isFile()) continue;

    const warningBytes = resolveConfiguredNumber(profile.warningBytes, effectiveCfg.warningBytes, Infinity);
    const failureBytes = resolveConfiguredNumber(profile.failureBytes, effectiveCfg.failureBytes, Infinity);
    const baseline = baselines.get(normalized);
    const sizeText = formatBytes(stats.size);

    if (stats.size > failureBytes) {
      if (baseline && !isAddedFile(file)) {
        const validation = validateLegacyBaselineEntry(baseline);
        if (!validation.ok) {
          results.push(failure({
            id: 'source-code-size.legacy-baseline-invalid',
            message: `源码超限文件的 legacyBaseline 无效：${normalized}（${validation.reason}）。`,
            files: [normalized],
            source: source(context, 'coding'),
            suggestion: 'baseline 条目必须包含 reason，并包含未过期 expires 或 targetPlan；否则不能豁免超过 failureBytes 的源码文件。',
            tags: ['coding', 'source-size'],
          }));
          continue;
        }
        results.push(warning({
          id: 'source-code-size.legacy-baseline',
          message: `存量超限源码被触碰：${normalized}（${sizeText}），legacyBaseline 仅临时放行，请按拆分计划处理。`,
          files: [normalized],
          source: source(context, 'coding'),
          suggestion: '拆分该文件并移出 sourceCodeSize.legacyBaseline；新增或未登记超限源码不会被豁免。',
          tags: ['coding', 'source-size', 'legacy-baseline'],
        }));
        continue;
      }
      results.push(failure({
        id: 'source-code-size.failure',
        message: `源码文件超过 failureBytes：${normalized}（${sizeText} > ${failureBytes} bytes）。`,
        files: [normalized],
        source: source(context, 'coding'),
        suggestion: '拆分源码文件，或仅对已存在的存量大文件登记带 reason/expires 或 targetPlan 的 legacyBaseline。',
        tags: ['coding', 'source-size'],
      }));
      continue;
    }

    if (stats.size > warningBytes) {
      results.push(resultForExplicitLevel(resolveSourceCodeSizeWarningLevel(context, effectiveCfg), {
        id: 'source-code-size.warning',
        message: `源码文件超过 warningBytes：${normalized}（${sizeText} > ${warningBytes} bytes）。`,
        files: [normalized],
        source: source(context, 'coding'),
        suggestion: '优先拆分职责较多的源码文件，避免继续增长到 failureBytes。',
        tags: ['coding', 'source-size'],
      }));
      continue;
    }

    if (baseline && !isAddedFile(file)) {
      results.push(warning({
        id: 'source-code-size.legacy-baseline',
        message: `legacyBaseline 登记文件被触碰：${normalized}（${sizeText}），如已拆分到阈值内请移除 baseline。`,
        files: [normalized],
        source: source(context, 'coding'),
        suggestion: '确认该文件是否仍需临时迁移基线；不需要时删除 sourceCodeSize.legacyBaseline 条目。',
        tags: ['coding', 'source-size', 'legacy-baseline'],
      }));
    }
  }

  if (results.length === 0) return null;
  return results;
}

function checkSourceStructureLimits(context) {
  const cfg = context.config.sourceStructureLimits || {};
  if (cfg.enabled !== true) return null;

  const results = [];
  const maxScanBytes = resolveConfiguredNumber(cfg.maxScanBytes, undefined, 64 * 1024);

  for (const file of context.changedFiles) {
    const normalized = normalizePath(file.path);
    const fileConfig = getFileConfig(context, normalized);
    const effectiveCfg = fileConfig.sourceStructureLimits || cfg;
    const profile = findConfiguredSourceProfile(normalized, effectiveCfg);
    if (!profile) continue;

    const absolute = path.join(context.root, normalized);
    if (!fs.existsSync(absolute)) continue;
    const stats = fs.statSync(absolute);
    if (!stats.isFile()) continue;
    if (stats.size > maxScanBytes) {
      results.push(info({
        id: 'source-structure-limits.scan-skipped',
        message: `源码结构扫描跳过超过 maxScanBytes 的文件：${normalized}（${formatBytes(stats.size)}）。`,
        files: [normalized],
        source: source(context, 'coding'),
        suggestion: '先拆分大文件或提高 sourceStructureLimits.maxScanBytes；规则不会对大文件做无限制深扫。',
        tags: ['coding', 'source-structure'],
      }));
      continue;
    }

    const content = fs.readFileSync(absolute, 'utf8');
    const lines = content.split(/\r?\n/);
    for (const finding of collectStructureFindings(lines, profile)) {
      const level = resolveStructureLevel(finding.structure, profile, effectiveCfg);
      results.push(resultForExplicitLevel(level, {
        id: `source-structure-limits.${finding.id}`,
        message: `源码结构超过配置阈值：${normalized}:${finding.line} ${finding.label} 为 ${finding.lines} 行，超过 maxLines=${finding.maxLines}。`,
        files: [normalized],
        source: source(context, 'coding'),
        suggestion: '按配置 profile 拆分函数/类或调整结构阈值；本规则只做文本扫描，不使用 AST。',
        tags: ['coding', 'source-structure'],
      }));
    }
  }

  if (results.length === 0) return null;
  return results;
}

function buildLegacyBaselineMap(entries) {
  const out = new Map();
  if (!Array.isArray(entries)) return out;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const file = normalizePath(String(entry.path || '').trim());
    if (!file) continue;
    out.set(file, entry);
  }
  return out;
}

function validateLegacyBaselineEntry(entry) {
  if (!entry || typeof entry !== 'object') return { ok: false, reason: '条目不是对象' };
  if (typeof entry.reason !== 'string' || !entry.reason.trim()) return { ok: false, reason: '缺少 reason' };
  const expires = typeof entry.expires === 'string' ? entry.expires.trim() : '';
  const targetPlan = typeof entry.targetPlan === 'string' ? entry.targetPlan.trim() : '';
  if (!expires && !targetPlan) return { ok: false, reason: '缺少 expires 或 targetPlan' };
  if (expires) {
    const match = expires.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return { ok: false, reason: `expires 格式非法：${expires}` };
    const expiry = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
    if (Number.isNaN(expiry.getTime())) return { ok: false, reason: `expires 日期非法：${expires}` };
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    if (expiry < today) return { ok: false, reason: `expires 已过期：${expires}` };
  }
  return { ok: true, reason: '' };
}

function findConfiguredSourceProfile(file, cfg) {
  if (!cfg || typeof cfg !== 'object') return null;
  if (!matchesConfiguredScope(file, cfg)) return null;
  const profiles = Array.isArray(cfg.profiles) ? cfg.profiles : [];
  for (const profile of profiles) {
    if (!profile || typeof profile !== 'object') continue;
    if (!matchesConfiguredScope(file, profile)) continue;
    const extensions = Array.isArray(profile.extensions)
      ? new Set(profile.extensions.map((item) => String(item).toLowerCase()))
      : null;
    if (extensions && !extensions.has(path.extname(file).toLowerCase())) continue;
    return profile;
  }
  return null;
}

function matchesConfiguredScope(file, cfg) {
  const include = Array.isArray(cfg.include) ? cfg.include : [];
  const exclude = Array.isArray(cfg.exclude) ? cfg.exclude : [];
  if (include.length > 0 && !matchesAnyConfiguredPattern(file, include)) return false;
  if (exclude.length > 0 && matchesAnyConfiguredPattern(file, exclude)) return false;
  return true;
}

function matchesAnyConfiguredPattern(file, patterns) {
  return patterns.some((pattern) => matchesConfiguredPattern(file, pattern));
}

function matchesConfiguredPattern(file, pattern) {
  if (pattern instanceof RegExp) {
    pattern.lastIndex = 0;
    return pattern.test(file);
  }
  if (typeof pattern !== 'string') return false;
  const normalized = normalizePath(pattern.trim());
  if (!normalized) return false;
  if (normalized.endsWith('/')) return file.startsWith(normalized);
  return file === normalized || file.startsWith(`${normalized}/`);
}

function resolveConfiguredNumber(primary, secondary, fallback) {
  if (typeof primary === 'number' && Number.isFinite(primary) && primary >= 0) return primary;
  if (typeof secondary === 'number' && Number.isFinite(secondary) && secondary >= 0) return secondary;
  return fallback;
}

function collectStructureFindings(lines, profile) {
  const structures = Array.isArray(profile.structures) ? profile.structures : [];
  const findings = [];
  for (const structure of structures) {
    if (!structure || typeof structure !== 'object') continue;
    const startPattern = toConfiguredRegExp(structure.startPattern);
    if (!startPattern) continue;
    const endPattern = toConfiguredRegExp(structure.endPattern);
    const maxLines = resolveConfiguredNumber(structure.maxLines, profile.maxLines, Infinity);
    for (let index = 0; index < lines.length; index += 1) {
      startPattern.lastIndex = 0;
      if (!startPattern.test(lines[index])) continue;
      const endIndex = findStructureEndLine(lines, index, endPattern, startPattern);
      const lineCount = endIndex - index + 1;
      if (lineCount <= maxLines) continue;
      findings.push({
        id: String(structure.id || structure.kind || 'structure'),
        label: String(structure.label || structure.id || structure.kind || 'structure'),
        line: index + 1,
        lines: lineCount,
        maxLines,
        structure,
      });
    }
  }
  return findings;
}

function findStructureEndLine(lines, startIndex, endPattern, startPattern) {
  if (endPattern) {
    for (let index = startIndex + 1; index < lines.length; index += 1) {
      endPattern.lastIndex = 0;
      if (endPattern.test(lines[index])) return index;
    }
    return lines.length - 1;
  }
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    startPattern.lastIndex = 0;
    if (startPattern.test(lines[index])) return index - 1;
  }
  return lines.length - 1;
}

function toConfiguredRegExp(value) {
  if (value instanceof RegExp) return value;
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    return new RegExp(value);
  } catch {
    return null;
  }
}

function resolveStructureLevel(structure, profile, cfg) {
  const level = structure.level || profile.level || cfg.level || 'warning';
  return ['failure', 'warning', 'info', 'pass'].includes(level) ? level : 'warning';
}

function resolveSourceCodeSizeWarningLevel(context, cfg) {
  const level = context.config.ruleLevels?.['source-code-size'] || cfg.level || 'warning';
  return ['failure', 'warning', 'info', 'pass'].includes(level) ? level : 'warning';
}

function checkRootStructure(context) {
  const invalidRoots = context.changedFiles
    .filter(isAddedFile)
    .map((file) => file.path.split('/')[0])
    .filter(Boolean)
    .filter((rootName) => !context.config.allowedRootDirs.includes(rootName))
    .filter((rootName) => !context.config.allowedRootFiles.includes(rootName));

  const uniqueInvalidRoots = [...new Set(invalidRoots)].sort();
  if (uniqueInvalidRoots.length === 0) return null;
  const currentDirs = (context.config.allowedRootDirs || []).join(', ');
  const currentFiles = (context.config.allowedRootFiles || []).join(', ');
  return failure({
    id: 'root-structure',
    message: `新增根目录或根文件不符合目录结构规范：${uniqueInvalidRoots.join(', ')}`,
    source: source(context, 'directory'),
    suggestion: `如确需新增根项，请在 .openfsn/aiaudit/AiAudit.config.js 声明 allowedRootDirs（目录）或 allowedRootFiles（文件）。注意这两个字段为「覆盖」语义（非追加）：须基于当前生效值整体重写，漏项会使其它根项失效。当前生效 allowedRootDirs=[${currentDirs}]；allowedRootFiles=[${currentFiles}]。`,
    tags: ['directory'],
    details: { explain: { effectiveConfig: { allowedRootDirs: context.config.allowedRootDirs || [], allowedRootFiles: context.config.allowedRootFiles || [] }, trace: { invalidRoots: uniqueInvalidRoots } } },
  });
}

function checkHostProjectRules(context) {
  if (context.isEngineDevRepo === true) return null;
  const health = context.configHealth || computeConfigHealth(context.config, { isEngineDevRepo: false });
  if (health.projectRulesConfigured) {
    return pass({
      id: 'host-project-rules.configured',
      message: `宿主项目规则已声明：${health.signals.join(', ')}`,
      source: source(context, 'audit'),
      tags: ['audit', 'host-config'],
    });
  }
  const payload = {
    id: 'host-project-rules.missing',
    message: '宿主配置未声明项目相关规则（空集合声明不计入）；当前只能依赖 AIAudit 通用默认，无法证明项目语义覆盖充分。',
    source: source(context, 'audit'),
    suggestion: '请在 .openfsn/aiaudit/AiAudit.config.js 中至少声明非空的 cochangeRules、protectedDirs、managedPackages、docAnchor、documentGate.includePatterns 或项目 profile（脚手架默认的空数组不计入覆盖判定）；需要强约束时配置 ruleLevels["host-project-rules.missing"]="failure"。文档型或前期项目若暂不具备项目规则，可显式配置 ruleLevels["host-project-rules.missing"]="warning" 降级并保留评审痕迹。',
    tags: ['audit', 'host-config'],
  };
  const configuredLevel = context.config.ruleLevels?.['host-project-rules.missing'];
  const level = ['failure', 'warning', 'info', 'pass'].includes(configuredLevel)
    ? configuredLevel
    : resolveRuleLevel(context, 'host-project-rules.missing', 'warning');
  if (level === 'failure') return failure(payload);
  if (level === 'info') return info(payload);
  if (level === 'pass') return pass(payload);
  return warning(payload);
}

function checkRequiredPaths(context) {
  const missing = [];
  for (const item of context.config.requiredPaths) {
    const target = typeof item === 'string' ? item : item.path;
    if (!target) continue;
    if (!fileExists(context.root, target)) {
      missing.push(typeof item === 'string' ? item : `${item.path} (${item.label || 'required'})`);
    }
  }

  if (missing.length === 0) return null;
  return failure(`缺少项目必备路径：${missing.join(', ')}`, source(context, 'directory'));
}

function checkScriptPlacement(context) {
  const config = context.config.scriptPlacement || {};
  if (!config.enabled) return null;

  const allowedRootFiles = new Set(config.allowedRootFiles || []);
  const allowedRootDirs = config.allowedRootDirs || [];
  const extensions = new Set((config.extensions || []).map((ext) => ext.toLowerCase()));
  const badFiles = context.changedFiles
    .filter(isAddedFile)
    .map((file) => file.path)
    .filter((file) => {
      const rootDir = (config.rootDirs || []).find((dir) => file.startsWith(dir));
      if (!rootDir) return false;
      const rest = file.slice(rootDir.length);
      if (!rest || rest.includes('/')) return false;
      if (allowedRootFiles.has(rest)) return false;
      if (allowedRootDirs.some((dir) => rest.startsWith(dir))) return false;
      return extensions.has(path.extname(rest).toLowerCase());
    });

  if (badFiles.length === 0) return null;
  const message = `新增脚本不应散落在脚本根目录，请放入职责子目录：${badFiles.join(', ')}`;
  return config.level === 'failure'
    ? failure(message, source(context, 'directory'))
    : warning(message, source(context, 'directory'));
}

function isUnderSourceRoots(filePath, roots) {
  return roots.some((root) => {
    const r = String(root || '').replace(/^\.\//, '').replace(/^\//, '');
    if (r === '' || r === '.') return true;
    const norm = r.endsWith('/') ? r : `${r}/`;
    return filePath.startsWith(norm);
  });
}

function isInExemptDir(filePath, exemptDirs) {
  if (!Array.isArray(exemptDirs) || exemptDirs.length === 0) return false;
  const dirSegments = filePath.split('/').slice(0, -1);
  const set = new Set(exemptDirs.map((dir) => String(dir).replace(/\/+$/, '').toLowerCase()));
  return dirSegments.some((segment, index) => {
    const normalized = segment.toLowerCase();
    if ((normalized === 'fixtures' || normalized === '__fixtures__') && set.has(normalized)) {
      return isExplicitTestFixturePath(dirSegments, index);
    }
    return set.has(normalized);
  });
}

function isExplicitTestFixturePath(dirSegments, fixtureIndex) {
  if (fixtureIndex <= 0) return false;
  const prior = dirSegments.slice(0, fixtureIndex).map((segment) => segment.toLowerCase());
  return prior.some((segment) => ['test', 'tests', '__tests__', 'spec', 'specs'].includes(segment));
}

function findSourceFileNamingGroup(filePath, groups) {
  const ext = path.extname(filePath).toLowerCase();
  for (const group of groups) {
    const extensions = new Set((group.extensions || []).map((item) => String(item).toLowerCase()));
    if (extensions.has(ext)) return group;
  }
  return null;
}

function getSourceFileNamingGroups(cfg) {
  if (Array.isArray(cfg.groups) && cfg.groups.length > 0) return cfg.groups;
  return [{
    id: 'legacy-flat',
    extensions: cfg.extensions || [],
    badPattern: /[-_\s]/,
  }];
}

function isBadSourceFileName(filePath, group, exemptFiles) {
  const stem = path.basename(filePath, path.extname(filePath));
  if (exemptFiles.has(stem)) return false;
  const badPattern = group?.badPattern instanceof RegExp ? group.badPattern : /[-_\s]/;
  badPattern.lastIndex = 0;
  return badPattern.test(stem);
}

function checkSourceFileNaming(context) {
  const ruleId = 'source-file-naming';
  const cfg = context.config.sourceFileNaming || {};
  if (cfg.enabled !== true) return null;
  const roots = Array.isArray(cfg.roots) && cfg.roots.length > 0 ? cfg.roots : ['./'];
  const groups = getSourceFileNamingGroups(cfg);
  const exemptDirs = cfg.exemptDirs || [];
  const exemptFiles = new Set(cfg.exemptFiles || ['index']);

  const candidates = context.changedFiles
    .filter(isAddedFile)
    .map((file) => normalizePath(file.path))
    .filter((file) => isUnderSourceRoots(file, roots))
    .map((file) => ({ file, group: findSourceFileNamingGroup(file, groups) }))
    .filter((item) => item.group)
    .filter((item) => !isInExemptDir(item.file, exemptDirs))
    .filter((item) => isBadSourceFileName(item.file, item.group, exemptFiles))
    .map((item) => item.file);

  if (candidates.length === 0) return null;

  // 与引擎自宣传的旁路一致：窄范围 ruleAllowlist 放行（降为 warning 留痕），
  // ruleLevels 可整体调级（默认 failure，保持既有行为）。
  const allowed = candidates.filter((file) => isRuleAllowed(context, ruleId, file));
  const badFiles = candidates.filter((file) => !isRuleAllowed(context, ruleId, file));

  const results = [];
  if (allowed.length > 0) {
    results.push(warning({
      id: ruleId,
      message: `源码文件名命中 ruleAllowlist，请人工复核：${allowed.join(', ')}`,
      files: allowed,
      source: source(context, 'coding'),
      suggestion: '确认 allowlist 仅用于约定内的命名例外（如脚本目录的 kebab-case），并在条目中写明 reason/expires。',
      tags: ['coding', 'allowlist'],
    }));
  }
  if (badFiles.length > 0) {
    // 级别解析优先级：显式 ruleLevels[ruleId] > 结构化字段 sourceFileNaming.level > resolveRuleLevel 默认 failure。
    // ruleLevels 与 cfg.level 均为宿主显式声明，优先于 resolveRuleLevel（沿用 plan-presence / host-project-rules.missing
    // 同款写法，绕开 strictCore 变更下回落 fallback 的语义）；二者均与引擎自宣传一致。AuditDefaults 默认 level:'failure'
    // 下基线行为不变。结构化字段 level 在此真实生效，避免「声明可配却 silent 失效」的软元数据。
    const VALID_LEVELS = ['failure', 'warning', 'info', 'pass'];
    const configuredLevel = context.config.ruleLevels?.[ruleId];
    const fieldLevel = VALID_LEVELS.includes(cfg.level) ? cfg.level : null;
    const level = VALID_LEVELS.includes(configuredLevel)
      ? configuredLevel
      : (fieldLevel || resolveRuleLevel(context, ruleId, 'failure'));
    results.push(resultForExplicitLevel(level, {
      id: ruleId,
      message: `新增源码文件名不符合命名规范（JS/TS/Java 等建议 PascalCase/camelCase；Go/Rust/Python 等允许 snake_case/小写）：${badFiles.join(', ')}`,
      files: badFiles,
      source: source(context, 'coding'),
      suggestion: '按扩展名所属语言分组调整文件名；脚本/CLI 目录可加入 sourceFileNaming.exemptDirs 豁免（按路径段匹配，任一层级命中即豁免）；或在 ruleAllowlist 追加 { id: "source-file-naming", pathPatterns: [/.../], reason, expires } 窄范围放行。',
      tags: ['coding'],
      details: { explain: { effectiveConfig: { sourceFileNaming: cfg }, trace: { candidates: badFiles } } },
    }));
  }
  return results;
}

function checkDocumentFileNaming(context) {
  const badFiles = context.changedFiles
    .filter(isAddedFile)
    .map((file) => file.path)
    .filter((file) => isMarkdown(file))
    .filter((file) => {
      const fileConfig = getFileConfig(context, file);
      return fileConfig.badDocumentFileNamePattern.test(file) || file.includes(' ');
    });

  if (badFiles.length === 0) return null;
  return resultForLevel(
    context,
    'documentFileNaming',
    `新增文档文件名疑似不符合规范：${badFiles.join(', ')}`,
    source(context, 'coding'),
  );
}

/**
 * document-naming：受 AIEP 协议管理的规范文档的目录与文件命名约束（路径 ↔ front matter 对拍）。
 * 仅消费 documentMap（document-gate 产出，已是受管结构化文档）；diff-scoped，全 failure（可配 level）。
 * 文法：<root>/<type 去前缀>/<module>/<NNNN>-<kebab>.md，详见 docs/superpowers/specs/2026-05-29-document-naming-rule-design.md。
 *
 * @param {import('../AuditContext.js').AuditContext} context
 * @returns {import('../RuleRunner.js').Result[]|null}
 */
// ISSUE-005：filenameCharset 三档——仅约束「描述段允许哪些文字字符」；结构骨架（编号-描述-.md、
// 连字符、禁空格/路径符 `/`/控制字符/多余点）三档通用，由引擎硬控、宿主配置碰不到。
// 字符类统一以 u flag 构造 filenameRe（u 下 \d 仍为 ASCII 数字、\. 仍为字面点）。
const FILENAME_CHARSET_CLASSES = {
  ascii: 'a-z0-9',
  // cjk：ASCII 小写 + 中日韩 BMP（扩展A 3400-4DBF / 统一表意 4E00-9FFF / 平假名 3040-309F /
  // 片假名 30A0-30FF / 谚文音节 AC00-D7AF）——均 BMP、无大小写、无 NFC/NFD 歧义、LTR。
  cjk: 'a-z0-9\\u3400-\\u4dbf\\u4e00-\\u9fff\\u3040-\\u309f\\u30a0-\\u30ff\\uac00-\\ud7af',
  // unicode：任意 Unicode 字母 + 数字。不含组合记号（\p{M}）→ NFD 分解形不通过；规范化/同形字/RTL 风险由宿主自担。
  unicode: '\\p{L}\\p{N}',
};
const FILENAME_CHARSET_DEFAULT = 'cjk';

function checkDocumentNaming(context) {
  const cfg = context.config.documentNaming;
  if (!cfg || cfg.enabled !== true) return null;

  // ISSUE-005 / O4：charset 合法性校验须先于 roots 空短路——既已 enabled 即校验其 charset 子配置，
  // 非法值 fail-fast invalid-charset（不因 roots 空而静默回退）。默认 cjk。
  const filenameCharset = cfg.filenameCharset === undefined ? FILENAME_CHARSET_DEFAULT : cfg.filenameCharset;
  const filenameCharClass = Object.prototype.hasOwnProperty.call(FILENAME_CHARSET_CLASSES, filenameCharset)
    ? FILENAME_CHARSET_CLASSES[filenameCharset]
    : undefined;
  if (filenameCharClass === undefined) {
    return [resultForExplicitLevel('failure', {
      id: 'document-naming.invalid-charset',
      message: `documentNaming.filenameCharset 非法值「${String(filenameCharset)}」：仅支持 'ascii' | 'cjk' | 'unicode'。`,
      files: [],
      source: source(context, 'directory'),
      suggestion: '将 documentNaming.filenameCharset 设为 \'ascii\'、\'cjk\'（默认）或 \'unicode\' 之一；引擎不接受自定义裸正则（安全基线不外包给宿主）。',
      tags: ['docs', 'document-naming'],
    })];
  }

  const roots = normalizeDocumentNamingRoots(cfg.roots);
  if (roots.length === 0) return null;

  const typeStripPrefix = typeof cfg.typeStripPrefix === 'string' ? cfg.typeStripPrefix : 'doc.';
  const seqWidth = Number.isInteger(cfg.seqWidth) && cfg.seqWidth >= 1 ? cfg.seqWidth : 4;
  const enforceAllUnderRoots = cfg.enforceAllUnderRoots === true;
  const level = cfg.level === 'warning' ? 'warning' : (cfg.level === 'info' ? 'info' : 'failure');
  const documentMap = context.documentMap || {};
  // u flag：unicode 档 \p{L}\p{N} 必需；ascii/cjk 档行为不变。编号唯一校验（见下 HEAD 对拍）复用同一 filenameRe，描述段放宽自动跟随。
  const filenameRe = new RegExp(`^(\\d{${seqWidth}})-([${filenameCharClass}]+(?:-[${filenameCharClass}]+)*)\\.md$`, 'u');
  const kebabRe = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  // bad-filename 文案反映当前档位（示例与描述段措辞随 charset 变化）。
  const charsetExample = filenameCharset === 'cjk'
    ? `${'0'.repeat(seqWidth - 1)}1-门面页设计.md`
    : (filenameCharset === 'unicode' ? `${'0'.repeat(seqWidth - 1)}1-café.md` : `${'0'.repeat(seqWidth - 1)}1-example-name.md`);
  const charsetDesc = filenameCharset === 'cjk'
    ? '小写 ASCII 或中日韩文字'
    : (filenameCharset === 'unicode' ? 'Unicode 字母/数字（风险自担）' : '小写 kebab');
  const expectedShape = `<root>/<module>/<type 去「${typeStripPrefix}」前缀>/${'N'.repeat(seqWidth)}-<kebab>.md`;

  const changedManaged = context.changedFiles
    .map((file) => ({ ...file, path: normalizePath(file.path) }))
    .filter((file) => documentMap[file.path]);
  const changedPathSet = new Set(changedManaged.map((file) => file.path));
  // 本轮将从 HEAD 移走的旧路径：删除(D)的路径 + rename(R)的源路径（getChangedFiles 仅在新路径上
  // 保留 oldPath）。HEAD 对拍编号唯一时须排除它们——它们提交后即不存在，不构成现存编号冲突
  // （否则保编号改名 / 删旧增新会把同一编号误报为重复）。
  const removedFromHead = new Set();
  for (const file of context.changedFiles) {
    const st = String(file.status || '');
    if (st.startsWith('D')) removedFromHead.add(normalizePath(file.path));
    else if (st.startsWith('R') && file.oldPath) removedFromHead.add(normalizePath(file.oldPath));
  }

  const results = [];
  // dir（含尾斜杠）→ Map(seq → 本轮变更命中的文件路径数组)，用于编号唯一校验。
  const seqByDir = new Map();
  let headTreeLines = null;

  for (const file of changedManaged) {
    const status = String(file.status || '');
    const isAdded = status.startsWith('A') || status === '??';
    const isRename = status.startsWith('R');
    const root = roots.find((item) => file.path.startsWith(item));

    const skipPrefixes = Array.isArray(cfg.skipPathPrefixes)
      ? cfg.skipPathPrefixes.map((item) => normalizePath(String(item).trim())).filter(Boolean)
      : [];
    // ISSUE-001：skipPathPrefixes 支持目录前缀与精确文件路径（解除 enforceAllUnderRoots 与受管根文件互斥）。
    if (skipPrefixes.some((prefix) => file.path === prefix
      || file.path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`))) {
      continue;
    }

    if (!root) {
      if (enforceAllUnderRoots && (isAdded || isRename)) {
        results.push(resultForExplicitLevel(level, {
          id: 'document-naming.outside-root',
          message: `受管文档不在任何 documentNaming.roots 下：${file.path}`,
          files: [file.path],
          source: source(context, 'directory'),
          suggestion: `将文档移入受管 root（${roots.join(', ')}），文法：${expectedShape}（module=front matter module；type 段=front matter type 去「${typeStripPrefix}」前缀；NNNN=同目录唯一编号）。`,
          tags: ['docs', 'document-naming'],
        }));
      }
      continue;
    }

    const meta = documentMap[file.path].metadata || {};
    const type = String(meta.type || '').trim();
    const moduleValue = String(meta.module || '').trim();
    const rel = file.path.slice(root.length);
    const segments = rel.split('/');

    const typeSegment = type.startsWith(typeStripPrefix) ? type.slice(typeStripPrefix.length) : '';
    const typeValid = Boolean(typeSegment) && !typeSegment.includes('.') && kebabRe.test(typeSegment);

    if (!type || !moduleValue || !typeValid) {
      results.push(resultForExplicitLevel(level, {
        id: 'document-naming.misplaced',
        message: `front matter type/module 缺失或 type 非 ${typeStripPrefix}<kebab> 单级形态：${file.path}（type=「${type}」, module=「${moduleValue}」）`,
        files: [file.path],
        source: source(context, 'directory'),
        suggestion: `type 须形如 ${typeStripPrefix}<kebab>（单级，无多级点号），module 非空；文法：${expectedShape}。`,
        tags: ['docs', 'document-naming'],
      }));
      continue;
    }

    const stateType = { LogV1: 'doc.log', ProgressV1: 'doc.progress', TaskListV1: 'doc.tasklist' }[meta.template];
    if (stateType === type && ['root', 'recovery'].includes(moduleValue)
      && isCanonicalStateDocShardPath(meta.template, file.path)) continue;

    if (segments.length !== 3 || segments[0] !== moduleValue || segments[1] !== typeSegment) {
      const expectedPath = `${root}${moduleValue}/${typeSegment}/${segments[segments.length - 1]}`;
      // ISSUE-004：逐段标注来源（哪一段来自哪个 front matter 字段），并点名实际错位段，防止 module/type 顺序记反。
      const annotated = `${root}<module=${moduleValue}（front matter module）>/<type 段=${typeSegment}（type=${type} 去「${typeStripPrefix}」前缀）>/<${'N'.repeat(seqWidth)}-kebab.md>`;
      const segmentNotes = [];
      if (segments.length === 3) {
        if (segments[0] !== moduleValue) segmentNotes.push(`实际第 1 段「${segments[0]}」应为 module「${moduleValue}」`);
        if (segments[1] !== typeSegment) segmentNotes.push(`实际第 2 段「${segments[1]}」应为 type 段「${typeSegment}」`);
      } else {
        segmentNotes.push(`实际 root 下共 ${segments.length} 段，应恰好 3 段（module/type 段/文件名）`);
      }
      results.push(resultForExplicitLevel(level, {
        id: 'document-naming.misplaced',
        message: `文档路径与 front matter 不对拍：${file.path}（type=${type} → 目录段「${typeSegment}」, module=${moduleValue}）`,
        files: [file.path],
        source: source(context, 'directory'),
        suggestion: `期望路径：${expectedPath}；段位：${annotated}${segmentNotes.length > 0 ? `；${segmentNotes.join('；')}` : ''}。`,
        tags: ['docs', 'document-naming'],
      }));
      continue;
    }

    const filename = segments[2];
    const match = filenameRe.exec(filename);
    if (!match) {
      results.push(resultForExplicitLevel(level, {
        id: 'document-naming.bad-filename',
        message: `文件名不符合 ${'N'.repeat(seqWidth)}-<描述段>.md（档位 filenameCharset=${filenameCharset}）：${file.path}`,
        files: [file.path],
        source: source(context, 'directory'),
        suggestion: `文件名须为 ${seqWidth} 位零填充编号 + 短横线 + ${charsetDesc}段，例如 ${charsetExample}（文件名为第 3 段；前两段 module/type 来自 front matter）。`,
        tags: ['docs', 'document-naming'],
      }));
      continue;
    }

    const dir = `${root}${moduleValue}/${typeSegment}/`;
    const seq = match[1];
    if (!seqByDir.has(dir)) seqByDir.set(dir, new Map());
    const dirSeqs = seqByDir.get(dir);
    if (!dirSeqs.has(seq)) dirSeqs.set(seq, []);
    dirSeqs.get(seq).push(file.path);
  }

  // 编号唯一：本轮变更内 + git HEAD 已提交文档（复用 GitUtils，diff-scoped，不扫工作树散文件）。
  for (const [dir, dirSeqs] of seqByDir) {
    for (const [seq, changedInDir] of dirSeqs) {
      if (headTreeLines === null) {
        headTreeLines = gitOrEmpty(context.root, ['ls-tree', '-r', '--name-only', 'HEAD'])
          .split(/\r?\n/)
          .map((line) => normalizePath(line.trim()))
          .filter(Boolean);
      }
      const headConflicts = headTreeLines.filter((headPath) => {
        if (!headPath.startsWith(dir)) return false;
        if (changedPathSet.has(headPath)) return false;
        if (removedFromHead.has(headPath)) return false;
        const rest = headPath.slice(dir.length);
        if (rest.includes('/')) return false;
        const m = filenameRe.exec(rest);
        return Boolean(m) && m[1] === seq;
      });

      if (changedInDir.length < 2 && headConflicts.length === 0) continue;

      const conflicts = [...new Set([...changedInDir, ...headConflicts])].sort();
      for (const file of changedInDir) {
        const others = conflicts.filter((item) => item !== file);
        results.push(resultForExplicitLevel(level, {
          id: 'document-naming.duplicate-seq',
          message: `编号 ${seq} 在目录「${dir}」内重复：${file}`,
          files: [file],
          source: source(context, 'directory'),
          suggestion: `同目录内编号须唯一；冲突文档：${others.join(', ')}。`,
          tags: ['docs', 'document-naming'],
        }));
      }
    }
  }

  if (results.length === 0) return null;
  return results;
}

/**
 * 规范化 documentNaming.roots：分隔符归一为 /、补尾斜杠（避免 docs/ 误命中 docs2/）。
 *
 * @param {unknown} roots
 * @returns {string[]}
 */
function normalizeDocumentNamingRoots(roots) {
  if (!Array.isArray(roots)) return [];
  return roots
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => normalizePath(item.trim()))
    .map((item) => (item.endsWith('/') ? item : `${item}/`));
}


function resultForLevel(context, key, message, resultSource, details = {}) {
  return resultForExplicitLevel(resolveRuleLevel(context, key, 'warning'), {
    message,
    source: resultSource,
    ...details,
  });
}

function resultForExplicitLevel(level, details) {
  if (level === 'failure') return failure(details);
  if (level === 'info') return info(details);
  if (level === 'pass') return pass(details);
  return warning(details);
}

function isRuleAllowed(context, id, file) {
  return evaluateAllowlist(context.config.ruleAllowlist, { id, file, root: context.root }).allowed;
}

function source(context, key) {
  return context.config.sources[key] || '';
}

function getFileConfig(context, file) {
  if (typeof context.getConfigForFile === 'function') {
    return context.getConfigForFile(file);
  }
  return context.config;
}


module.exports = {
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
  isRuleAllowed,
  resultForExplicitLevel,
  resultForLevel,
  source,
};
