const fs = require('fs');
const path = require('path');
const { DEFAULT_CODE_EXTENSIONS, DEFAULT_TEXT_EXTENSIONS } = require('./Constants.js');
const {
  getTopLevelDirs,
  isCodeFile,
  isMarkdown,
  isTextFile,
  normalizePath,
  safeReadFile,
} = require('./FileUtils.js');
const { assertGitPathsRepresentable, getAllTrackedFiles, getChangedFiles, git, isGitRepo } = require('./GitUtils.js');
const {
  createDiffNumstatState,
  extractAddedDiffLines,
  getRawSideDiff,
  hasAddedLinesForState,
} = require('./DiffNumstatCache.js');
const { mergeAuditConfig } = require('./AuditConfig.js');
const { parseFrontMatter } = require('./DocumentGate/MarkdownDocumentParser.js');
const { getDocumentGateConfig } = require('./DocumentGate/DocumentGateConfig.js');
const { extractCodeAnchors } = require('./DocAnchor/CodeAnnotationParser.js');
const { filterHostUpgradeArtifacts } = require('./HostUpgradeArtifacts.js');
// @aiep m1-workspace-skeleton-plan#feature/cli-audit-all-flag

const ENGINE_DEFAULT_CONFIG = {
  codeExtensions: DEFAULT_CODE_EXTENSIONS,
  textExtensions: DEFAULT_TEXT_EXTENSIONS,
  projectProfiles: [],
  maxReadableBytes: 1024 * 1024,
  maxFileSizeBytes: Infinity,
  maxChangedFilesWithoutPlan: Infinity,
  maxTopLevelDirsWithoutPlan: Infinity,
  protectedDirs: [],
  protectedChangeApprovals: [],
  cochangeRules: [],
  managedPackages: [],
  documentMarkerKeys: {
    type: 'AUDIT-DOC-TYPE',
    template: 'AUDIT-DOC-TEMPLATE',
    status: 'AUDIT-DOC-STATUS',
  },
  documentProfiles: [],
  documentTemplates: {},
  templateDirs: [],
  forbiddenPathPatterns: [],
  staleReferencePatterns: [],
  requiredPaths: [],
  allowedRootDirs: [],
  allowedRootFiles: [],
  commitMessagePattern: null,
  planDocPatterns: [],
  sources: {},
  migrationPatterns: [],
  discouragedPatterns: [],
  securityCriticalPatterns: [],
  riskyFileNamePatterns: [],
  sensitiveFilePatterns: [],
  badSourceFileNamePattern: /$a/,
  badDocumentFileNamePattern: /$a/,
  magicNumberPattern: null,
  requiredPlanSections: [],
  projectSourceFilePattern: /$a/,
  protectedDocDirs: [],
  protectedSourceDocMessage: '检测到受保护源码变更但没有对应文档变更，请确认是否需要同步。',
  directDependencyRules: [],
  ruleAllowlist: [],
  externalTools: {},
  eventBoundaryPattern: null,
  eventBoundaryRequiredText: '',
  sourceFileNaming: {
    enabled: false,
  },
  scriptPlacement: {
    enabled: false,
  },
  toolScriptHeader: {
    enabled: false,
  },
  eslintCheck: {
    enabled: false,
  },
  ruleLevels: {},
  strictCorePaths: [],
  fallbackRuleLevel: 'warning',
  docAnchor: {
    enabled: false,
    includePatterns: [],
    excludePatterns: [],
  },
  docAnchorPolicy: {
    maxAnchorsPerFile: 3,
    enforceDoneFeatureHasAnchor: true,
  },
  documentQualityPolicy: {
    enforceDoneCodeFeatureTests: false,
    minDoneCodeTests: 1,
    doneCodeTestPatterns: [],
    enforceReviewForRequiresReviewFeature: false,
    passReviewTokenPattern: /(?:^|[;\s])review(?:ed)?\s*=\s*[^;\s]+/i,
  },
  auditInfrastructureFiles: [],
  auditInfrastructureDirs: [],
};

function parseTestChangedFilesOverride() {
  if (process.env.OFSL_AUDIT_TEST_MODE !== '1') return null;
  const raw = process.env.OFSL_AUDIT_TEST_CHANGED_FILES;
  if (raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed
      .filter((item) => item && typeof item.path === 'string' && item.path.trim())
      .map((item) => ({
        status: typeof item.status === 'string' && item.status.trim() ? item.status.trim() : '??',
        path: normalizePath(item.path.trim()),
      }));
  } catch {
    return null;
  }
}

function createAuditContext({ root, entryFile, options = {}, config = {}, rawUserConfig = null, configMeta = {}, auditSession = null }) {
  const mergedConfig = normalizeConfig(mergeAuditConfig(ENGINE_DEFAULT_CONFIG, config));
  const normalizedRoot = root;
  const self = normalizePath(path.relative(normalizedRoot, entryFile));
  const gitRepo = isGitRepo(normalizedRoot);
  const testOverride = parseTestChangedFilesOverride();
  const auditAll = Boolean(options && options.auditAll);
  const allChangedFiles = resolveChangedFiles({
    root: normalizedRoot,
    gitRepo,
    auditAll,
    testOverride,
    auditSession,
  });
  assertGitPathsRepresentable(allChangedFiles, 'Audit changed-set');
  const upgradeArtifacts = filterHostUpgradeArtifacts(allChangedFiles);
  const onlyPaths = normalizeOnlyPaths(options.onlyPaths || []);
  const changedFiles = applyOnlyPaths(upgradeArtifacts.files, onlyPaths);
  const filePaths = changedFiles.map((item) => item.path);
  const docMetaCache = new Map();
  const markdownHeadingCache = new Map();
  const hasPlanDoc = filePaths.some((file) => isPlanDocument(normalizedRoot, file, mergedConfig, docMetaCache));
  const nonDocFiles = filePaths.filter((file) => !isMarkdown(file) && file !== self);
  const topLevelDirs = getTopLevelDirs(nonDocFiles);
  const codeAnchors = collectCodeAnchors(normalizedRoot, changedFiles, mergedConfig);
  const strictCoreActive = isStrictCoreActive(filePaths, mergedConfig.strictCorePaths);
  // 单次审计上下文级 diff/numstat 缓存委托给 DiffNumstatCache，
  // SecurityRawSnapshot 的实时磁盘/index 原字节捕获与 TOCTOU areStable 复核绝不在此缓存。
  const diffState = createDiffNumstatState({
    root: normalizedRoot,
    gitRepo,
    allowNumstatShortcut: testOverride === null,
  });

  return {
    root: normalizedRoot,
    self,
    options,
    coverage: {
      mode: auditAll ? 'audit-all' : 'changed-set',
      only: onlyPaths,
      totalFilesBeforeOnly: upgradeArtifacts.files.length,
      filesAfterOnly: changedFiles.length,
      ignoredGeneratedFiles: upgradeArtifacts.ignored,
    },
    config: mergedConfig,
    // 配置治理（Tier1）：未合并宿主 raw config + 来源元信息，供 config-governance 规则消费。
    rawUserConfig,
    configMeta,
    auditSession,
    gitRepo,
    changedFiles,
    filePaths,
    hasPlanDoc,
    nonDocFiles,
    topLevelDirs,
    hasAddedLines: (file) => hasAddedLinesForState(file, diffState),
    getChangedText(file) {
      return getChangedTextWithState.call(this, file, diffState);
    },
    getSecurityChangedSources(file, snapshotManager) {
      return getSecurityChangedSources.call(this, file, snapshotManager, diffState);
    },
    getCommitMessage,
    getConfigForFile: (file) => getConfigForFile(file, mergedConfig),
    getDocumentMeta,
    getMarkdownHeadings,
    isPlanDocument: (file) => isPlanDocument(normalizedRoot, file, mergedConfig, docMetaCache),
    shouldScanContent,
    shouldScanCodeContent,
    docMetaCache,
    markdownHeadingCache,
    documentMap: {},
    oldDocumentMap: {},
    documentIndex: {},
    codeAnchors,
    strictCoreActive,
  };
}

function resolveChangedFiles({ root, gitRepo, auditAll, testOverride, auditSession }) {
  const mode = testOverride !== null ? 'test-override' : (auditAll ? 'audit-all' : 'changed-set');
  const overrideKey = testOverride !== null ? JSON.stringify(testOverride) : '';
  const cacheKey = `${path.resolve(root)}|${mode}|${overrideKey}`;
  const factory = () => {
    if (testOverride !== null) return testOverride;
    if (!gitRepo) return [];
    return auditAll ? getAllTrackedFiles(root) : getChangedFiles(root);
  };
  if (auditSession && typeof auditSession.getChangedFiles === 'function') {
    return auditSession.getChangedFiles(cacheKey, factory);
  }
  return factory();
}

function isStrictCoreActive(filePaths, strictCorePaths) {
  if (!Array.isArray(strictCorePaths) || strictCorePaths.length === 0) return false;
  const patterns = strictCorePaths.filter((item) => item instanceof RegExp);
  if (patterns.length === 0) return false;
  return filePaths.some((file) => patterns.some((pattern) => pattern.test(file)));
}

function collectCodeAnchors(root, changedFiles, config) {
  const docAnchorConfig = getDocAnchorConfig(config);
  if (!docAnchorConfig.enabled) return {};
  const out = {};
  for (const file of changedFiles) {
    if (!isCodeFile(file.path, config.codeExtensions)) continue;
    if (!isDocAnchorManagedFile(file.path, docAnchorConfig)) continue;
    const absolute = path.join(root, file.path);
    if (!fs.existsSync(absolute)) continue;
    const content = safeReadFile(absolute, config.maxReadableBytes);
    const parsed = extractCodeAnchors(content);
    if (parsed.anchors.length > 0 || parsed.invalidAnnotations.length > 0) {
      out[file.path] = parsed;
    }
  }
  return out;
}

function getDocAnchorConfig(config) {
  const configured = config.docAnchor || {};
  return {
    enabled: configured.enabled === true,
    includePatterns: Array.isArray(configured.includePatterns) ? configured.includePatterns : [],
    excludePatterns: Array.isArray(configured.excludePatterns) ? configured.excludePatterns : [],
  };
}

function isDocAnchorManagedFile(file, docAnchorConfig) {
  const included = docAnchorConfig.includePatterns.length === 0
    || docAnchorConfig.includePatterns.some((pattern) => pattern.test(file));
  if (!included) return false;
  return !docAnchorConfig.excludePatterns.some((pattern) => pattern.test(file));
}

function getChangedTextWithState(file, diffState) {
  if (!file || typeof file.path !== 'string' || !file.path) return '';
  const status = typeof file.status === 'string' ? file.status : '';
  const filePath = normalizePath(file.path);
  const cacheKey = `${status}\0${filePath}`;
  if (diffState && this.root === diffState.root && diffState.changedTextCache.has(cacheKey)) {
    return diffState.changedTextCache.get(cacheKey);
  }

  let text = '';
  if (status === '??') {
    const absolute = path.join(this.root, filePath);
    const fileConfig = this.getConfigForFile(filePath);
    if (fs.existsSync(absolute) && isTextFile(filePath, fileConfig.textExtensions)) {
      text = safeReadFile(absolute, fileConfig.maxReadableBytes);
    }
  } else if (diffState && this.root === diffState.root) {
    if (hasAddedLinesForState(file, diffState)) {
      const worktreeAdded = extractAddedDiffLines(getRawSideDiff(diffState, 'worktree', filePath));
      const cachedAdded = extractAddedDiffLines(getRawSideDiff(diffState, 'cached', filePath));
      text = [worktreeAdded, cachedAdded].filter(Boolean).join('\n');
    }
  } else {
    text = getChangedText.call(this, file);
  }

  if (diffState && this.root === diffState.root) {
    diffState.changedTextCache.set(cacheKey, text);
  }
  return text;
}

function getChangedText(file) {
  if (file.status === '??') {
    const absolute = path.join(this.root, file.path);
    const fileConfig = this.getConfigForFile(file.path);
    if (!fs.existsSync(absolute) || !isTextFile(file.path, fileConfig.textExtensions)) return '';
    return safeReadFile(absolute, fileConfig.maxReadableBytes);
  }

  const worktreeDiff = git(this.root, ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--', file.path]);
  const cachedDiff = git(this.root, ['--literal-pathspecs', 'diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '--', file.path]);
  return [extractAddedDiffLines(worktreeDiff), extractAddedDiffLines(cachedDiff)].filter(Boolean).join('\n');
}

function getSecurityChangedSources(file, snapshotManager, diffState = null) {
  const fileConfig = file ? this.getConfigForFile(file.path) : this.config;
  if (!file || !snapshotManager || !isTextFile(file.path, fileConfig.textExtensions)) {
    return { content: '', sources: [], snapshots: [], available: false };
  }

  const worktreeSnapshot = snapshotManager.capture(file.path, 'worktree', fileConfig.maxReadableBytes);
  if (file.status === '??') {
    const text = worktreeSnapshot.ok ? worktreeSnapshot.text : '';
    return {
      content: text,
      sources: text ? [{ source: 'worktree', text, snapshot: worktreeSnapshot }] : [],
      snapshots: [worktreeSnapshot],
      worktreeSnapshot,
      available: worktreeSnapshot.ok,
    };
  }

  const indexSnapshot = snapshotManager.capture(file.path, 'index', fileConfig.maxReadableBytes);
  const useCache = diffState && this.root === diffState.root;
  const worktreeDiff = useCache
    ? getRawSideDiff(diffState, 'worktree', file.path)
    : git(this.root, [
      '--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--', file.path,
    ]);
  const indexDiff = useCache
    ? getRawSideDiff(diffState, 'cached', file.path)
    : git(this.root, [
      '--literal-pathspecs', 'diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '--', file.path,
    ]);
  const extract = typeof snapshotManager.extractAddedLines === 'function'
    ? snapshotManager.extractAddedLines.bind(snapshotManager)
    : () => ({ ok: false, text: '' });
  const worktreeExtraction = extract(worktreeSnapshot, worktreeDiff);
  const indexExtraction = extract(indexSnapshot, indexDiff);
  const worktreeText = worktreeExtraction.ok ? worktreeExtraction.text : '';
  const indexText = indexExtraction.ok ? indexExtraction.text : '';
  const sources = [];
  if (worktreeText) sources.push({ source: 'worktree', text: worktreeText, snapshot: worktreeSnapshot });
  if (indexText) sources.push({ source: 'index', text: indexText, snapshot: indexSnapshot });
  return {
    content: [worktreeText, indexText].join('\n'),
    sources,
    snapshots: [worktreeSnapshot, indexSnapshot],
    worktreeSnapshot,
    available: worktreeSnapshot.ok && indexSnapshot.ok && worktreeExtraction.ok && indexExtraction.ok
      && sources.every((item) => item.snapshot?.ok === true),
  };
}

function getCommitMessage() {
  if (this.options.commitMessage) {
    return this.options.commitMessage;
  }

  if (this.options.commitMessageFile) {
    const absolute = path.isAbsolute(this.options.commitMessageFile)
      ? this.options.commitMessageFile
      : path.join(this.root, this.options.commitMessageFile);

    if (fs.existsSync(absolute)) {
      return safeReadFile(absolute, this.config.maxReadableBytes);
    }
  }

  return '';
}

function shouldScanContent(file) {
  if (file === this.self) return false;
  const fileConfig = this.getConfigForFile(file);
  return isTextFile(file, fileConfig.textExtensions);
}

function shouldScanCodeContent(file) {
  if (file === this.self) return false;
  if (isMarkdown(file)) return false;
  const fileConfig = this.getConfigForFile(file);
  return isCodeFile(file, fileConfig.codeExtensions);
}

function getDocumentMeta(file) {
  if (!isMarkdown(file)) return false;
  if (this.docMetaCache.has(file)) return this.docMetaCache.get(file);

  const absolute = path.join(this.root, file);
  const fileConfig = this.getConfigForFile(file);
  const meta = readDocumentMeta(absolute, fileConfig);
  const profile = matchDocumentProfile(file, meta, fileConfig);
  const template = meta.template ? fileConfig.documentTemplates?.[meta.template] : null;
  const resolved = {
    ...meta,
    profile,
    templateConfig: template || null,
    type: meta.type || template?.type || profile?.typeValue || '',
    template: meta.template || profile?.template || '',
    hasAnyMarker: Object.values(meta.rawMarkers).some(Boolean),
  };

  this.docMetaCache.set(file, resolved);
  return resolved;
}

function getMarkdownHeadings(file) {
  if (!isMarkdown(file)) return [];
  if (this.markdownHeadingCache.has(file)) return this.markdownHeadingCache.get(file);

  const absolute = path.join(this.root, file);
  if (!fs.existsSync(absolute)) {
    this.markdownHeadingCache.set(file, []);
    return [];
  }

  const fileConfig = this.getConfigForFile(file);
  const content = safeReadFile(absolute, fileConfig.maxReadableBytes);
  const headings = extractMarkdownHeadings(content);
  this.markdownHeadingCache.set(file, headings);
  return headings;
}

function isPlanDocument(root, file, config, docMetaCache) {
  if (!isMarkdown(file)) return false;
  const fileConfig = getConfigForFile(file, config);
  const gateConfig = getDocumentGateConfig(fileConfig);
  const cacheKey = file;
  const meta = docMetaCache.has(cacheKey)
    ? docMetaCache.get(cacheKey)
    : readAndResolveDocumentMeta(root, file, fileConfig);
  docMetaCache.set(cacheKey, meta);
  if (isPlanType(meta.type)) return true;
  const templateConfig = meta.template ? fileConfig.documentTemplates?.[meta.template] : null;
  if (isPlanType(templateConfig?.type) || isPlanTemplateId(meta.template, templateConfig)) return true;
  if (gateConfig.profileFallbackEnabled && isPlanType(meta.profile?.typeValue)) return true;
  if (gateConfig.planPatternFallbackEnabled) {
    return fileConfig.planDocPatterns.some((pattern) => pattern.test(file));
  }
  return false;
}

function normalizeOnlyPaths(paths) {
  if (!Array.isArray(paths)) return [];
  return [...new Set(paths
    .map((item) => normalizePath(String(item ?? '')).replace(/^\.\//, ''))
    .filter(Boolean)
    .filter((item) => !path.isAbsolute(item) && !item.split('/').includes('..')))]
    .sort();
}

function applyOnlyPaths(files, onlyPaths) {
  if (!Array.isArray(onlyPaths) || onlyPaths.length === 0) return files;
  return files.filter((item) => onlyPaths.some((only) => matchesOnlyPath(item.path, only)));
}

function matchesOnlyPath(file, only) {
  const normalizedFile = normalizePath(file || '');
  const normalizedOnly = normalizePath(only || '').replace(/^\.\//, '');
  if (!normalizedFile || !normalizedOnly) return false;
  const prefix = normalizedOnly.endsWith('/') ? normalizedOnly : `${normalizedOnly}/`;
  return normalizedFile === normalizedOnly || normalizedFile.startsWith(prefix);
}

function isPlanType(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return normalized === 'doc.plan' || normalized === 'plan';
}

function isPlanTemplateId(templateId, templateConfig) {
  const id = String(templateConfig?.templateId || templateId || '').trim();
  return id === 'PlanV1';
}

function computeConfigHealth(config, options = {}) {
  const signals = [];
  const addArraySignal = (key, label = key) => {
    if (Array.isArray(config?.[key]) && config[key].length > 0) signals.push(label);
  };
  addArraySignal('protectedDirs');
  addArraySignal('protectedChangeApprovals');
  addArraySignal('cochangeRules');
  addArraySignal('managedPackages');
  addArraySignal('projectProfiles');
  addArraySignal('directDependencyRules');
  addArraySignal('requiredPaths');
  addArraySignal('migrationPatterns');
  addArraySignal('discouragedPatterns');
  addArraySignal('securityCriticalPatterns');
  addArraySignal('staleReferencePatterns');
  const gate = config?.documentGate || {};
  if (Array.isArray(gate.includePatterns) && gate.includePatterns.length > 0) signals.push('documentGate.includePatterns');
  if (config?.docAnchor?.enabled === true) signals.push('docAnchor');
  // documentNaming.roots 是「引擎结构性默认」（host.defaults 默认 ['docs/']，描述文档命名规范而非项目语义治理），
  // 不构成「宿主已声明项目相关规则」。曾把它计入 signals 会让 projectRulesConfigured 恒真、host-project-rules.missing
  // 永不触发，安全网被引擎自身默认架空。仅真实项目语义治理（cochangeRules / protectedDirs / managedPackages /
  // docAnchor / documentGate.includePatterns / projectProfiles 等，上方 addArraySignal 与本段已涵盖）计入。
  const projectRulesConfigured = options.isEngineDevRepo === true || signals.length > 0;
  const issues = [];
  if (!projectRulesConfigured) {
    issues.push('宿主配置未声明项目相关规则；当前只能依赖 AIAudit 通用默认，无法证明项目语义覆盖充分。');
  }
  return {
    projectRulesConfigured,
    signals: [...new Set(signals)].sort(),
    issues,
  };
}

function normalizeConfig(config) {
  const normalized = { ...config };
  normalized.codeExtensions = toExtensionSet(config.codeExtensions, DEFAULT_CODE_EXTENSIONS);
  normalized.textExtensions = toExtensionSet(config.textExtensions, DEFAULT_TEXT_EXTENSIONS);
  normalized.projectProfiles = normalizeProfiles(config.projectProfiles || []);
  normalized.documentMarkerKeys = normalizeDocumentMarkerKeys(config.documentMarkerKeys || {});
  return normalized;
}

function normalizeProfiles(profiles) {
  return profiles
    .filter((profile) => profile && Array.isArray(profile.pathPrefixes) && profile.pathPrefixes.length > 0)
    .map((profile) => {
      const normalizedPrefixes = profile.pathPrefixes
        .map((prefix) => normalizePath(prefix))
        .filter(Boolean)
        .map((prefix) => (prefix.endsWith('/') ? prefix : `${prefix}/`));

      return {
        ...profile,
        pathPrefixes: normalizedPrefixes.sort((a, b) => b.length - a.length),
        codeExtensions: toExtensionSet(profile.codeExtensions, null),
        textExtensions: toExtensionSet(profile.textExtensions, null),
      };
    });
}

function getConfigForFile(file, rootConfig) {
  const normalizedFile = normalizePath(file || '');
  const profile = matchProfile(normalizedFile, rootConfig.projectProfiles || []);
  if (!profile) return rootConfig;

  const merged = {
    ...rootConfig,
    ...profile,
  };
  merged.codeExtensions = profile.codeExtensions || rootConfig.codeExtensions;
  merged.textExtensions = profile.textExtensions || rootConfig.textExtensions;
  merged.sourceCodeSize = mergeNestedProfileConfig(rootConfig.sourceCodeSize, profile.sourceCodeSize);
  merged.sourceStructureLimits = mergeNestedProfileConfig(rootConfig.sourceStructureLimits, profile.sourceStructureLimits);
  return merged;
}

function mergeNestedProfileConfig(rootValue, profileValue) {
  if (!isPlainObject(rootValue) || !isPlainObject(profileValue)) {
    return profileValue || rootValue;
  }
  return {
    ...rootValue,
    ...profileValue,
  };
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.getPrototypeOf(value) === Object.prototype;
}

function matchProfile(file, profiles) {
  for (const profile of profiles) {
    if (profile.pathPrefixes.some((prefix) => file.startsWith(prefix))) {
      return profile;
    }
  }
  return null;
}

function readAndResolveDocumentMeta(root, file, fileConfig) {
  const absolute = path.join(root, file);
  const meta = readDocumentMeta(absolute, fileConfig);
  const profile = matchDocumentProfile(file, meta, fileConfig);
  const template = meta.template ? fileConfig.documentTemplates?.[meta.template] : null;
  return {
    ...meta,
    profile,
    templateConfig: template || null,
    type: meta.type || template?.type || profile?.typeValue || '',
    template: meta.template || profile?.template || '',
    hasAnyMarker: Object.values(meta.rawMarkers).some(Boolean),
  };
}

function readDocumentMeta(absolute, config) {
  const empty = {
    rawMarkers: {
      type: '',
      template: '',
      status: '',
    },
    type: '',
    template: '',
    status: '',
  };
  if (!fs.existsSync(absolute)) return empty;

  const content = safeReadFile(absolute, config.maxReadableBytes);
  const frontMatter = parseFrontMatter(content);
  if (frontMatter.hasTopMatter && !frontMatter.error) {
    const metadata = frontMatter.data || {};
    return {
      rawMarkers: {
        type: metadata.type || '',
        template: metadata.template || '',
        status: metadata.status || '',
      },
      type: metadata.type || '',
      template: metadata.template || '',
      status: metadata.status || '',
    };
  }

  const gateConfig = getDocumentGateConfig(config);
  if (!gateConfig.profileFallbackEnabled && !gateConfig.planPatternFallbackEnabled) {
    return empty;
  }

  const keys = normalizeDocumentMarkerKeys(config.documentMarkerKeys || {});
  const header = content.split(/\r?\n/).slice(0, 80);
  const rawMarkers = {
    type: readMarkerValue(header, keys.type),
    template: readMarkerValue(header, keys.template),
    status: readMarkerValue(header, keys.status),
  };
  return {
    rawMarkers,
    type: rawMarkers.type,
    template: rawMarkers.template,
    status: rawMarkers.status,
  };
}

function normalizeDocumentMarkerKeys(keys) {
  return {
    type: keys.type || 'AUDIT-DOC-TYPE',
    template: keys.template || 'AUDIT-DOC-TEMPLATE',
    status: keys.status || 'AUDIT-DOC-STATUS',
  };
}

function readMarkerValue(lines, key) {
  if (!key) return '';
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^\\s*${escaped}\\s*:\\s*(.+?)\\s*$`);
  for (const line of lines) {
    const match = line.match(pattern);
    if (match) return match[1].trim();
  }
  return '';
}

function matchDocumentProfile(file, meta, config) {
  const profiles = Array.isArray(config.documentProfiles) ? config.documentProfiles : [];
  const gateConfig = getDocumentGateConfig(config);
  return profiles.find((profile) => {
    if (meta.type && profile.typeValue === meta.type) return true;
    if (meta.template && profile.template === meta.template) return true;
    if (!gateConfig.profileFallbackEnabled) return false;
    return (profile.patterns || []).some((pattern) => pattern.test(file));
  }) || null;
}

function extractMarkdownHeadings(content) {
  const lines = String(content).split(/\r?\n/);
  const out = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    out.push(line);
  }
  return out
    .map((line) => line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/))
    .filter(Boolean)
    .map((match) => ({
      level: match[1].length,
      text: normalizeHeadingText(match[2]),
      raw: match[2].trim(),
    }));
}

function normalizeHeadingText(text) {
  return text
    .replace(/^\d+(?:\.\d+)*[.、\s]+/, '')
    .replace(/[（(].*?[）)]/g, '')
    .trim();
}

function toExtensionSet(value, fallback) {
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value.map((item) => String(item).toLowerCase()));
  return fallback;
}

module.exports = {
  ENGINE_DEFAULT_CONFIG,
  computeConfigHealth,
  createAuditContext,
  filterHostUpgradeArtifacts,
};
