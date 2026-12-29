// @aiep host-openfsn-aiaudit-plan#feature/host-bootstrap
/**
 * 宿主目录引导：`.openfsn/aiaudit` 零配置 bootstrap（引擎开发仓豁免）。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// @aiep host-openfsn-aiaudit-plan#feature/editor-skills-distribution
// 保留宿主引导的对外分发入口，目录解析与 doctor 复用同一实现。
const {
  ensureEditorSkills, diagnoseEditorSkills, DEFAULT_EDITOR_SKILL_DIRS,
  getUserHomeDir, getEditorRoots, getEditorSkillDirectories, inspectPathWithoutLinks,
} = require('./EditorSkills.js');
const { canonicalizeTextBytes } = require('./Template/CanonicalHash.js');
const { createDocOperationId, hashRawDocumentContent } = require('./DocOperationProof.js');
const {
  HOST_CONFIG_FILE, DEFAULT_HOST_CONFIG_CONTENT, HOST_CONFIG_SCAFFOLD_VERSION,
  FORBIDDEN_HOST_DEFAULT_KEYS, readHostConfigScaffoldVersion, writeHostConfigUpgradeSidecar, escapeRegExp,
} = require('./HostConfigScaffold.js');
const {
  getGlobalStoreRoot,
  GLOBAL_STORE_ALLOWLIST_FILE,
  collectRootCustomTplJsonFiles,
} = require('./Template/TemplateContractPaths.js');

const HOST_DIR_REL = '.openfsn/aiaudit';
const HOST_TEMPLATES_DIR = 'Templates';
const HOST_SYSTEM_TEMPLATES_SUBDIR = 'System';
const HOST_ALLOWLIST_FILE = 'TemplateAllowlist.json';
const HOST_TRUST_LOOP_REL = `${HOST_DIR_REL}/TrustLoop`;
const GITIGNORE_TRUST_LOOP_LINE = '.openfsn/aiaudit/TrustLoop/';
const GITIGNORE_MANAGED_LINES = [GITIGNORE_TRUST_LOOP_LINE];
const GLOBAL_INSTALL_REPAIR_HINT = process.platform === 'linux'
  ? '请运行 Linux 单文件的 `install --global` 来恢复模板库'
  : '直接运行拿到的 OpenFSN-AIAudit.exe 进入 `aiaudit>` 后输入 `install --global`（已在 PATH 时也可运行 `aiaudit install --global`）';
const SHARED_STATE_INDEX_SEEDS = [
  { path: 'docs/root/log/0000-index-log.md', source: 'docs/root/log/0000-index-log.md' },
  { path: 'docs/root/progress/0000-index-progress.md', source: 'docs/root/progress/0000-index-progress.md' },
  { path: 'docs/root/tasklist/0000-index-tasklist.md', source: 'docs/root/tasklist/0000-index-tasklist.md' },
  { path: 'docs/root/lessons/0000-index-lessons.md', source: 'docs/root/lessons/0000-index-lessons.md' },
];

const BOOTSTRAP_TEMPLATE_IDS = [
  'AgentV1',
  'ApiV1',
  'ArchitectureV1',
  'DecisionV1',
  'DesignV1',
  'GuideV1',
  'LessonsV1',
  'LogV1',
  'PlanV1',
  'PolicyV1',
  'ProgressV1',
  'ProjectPromptV1',
  'PromptV1',
  'ReportV1',
  'SkillV1',
  'SpecV1',
  'TaskListV1',
  'UniversalV1',
  'WorkflowV1',
];

/**
 * 引擎模板目录：Templates/（与 Audit/Template 区分）。
 * @param {string} engineRoot
 * @returns {string}
 */
function resolveEngineTemplatesDir(engineRoot) {
  const abs = path.resolve(engineRoot);
  const root = path.join(abs, HOST_TEMPLATES_DIR);
  const probe = path.join(root, `${BOOTSTRAP_TEMPLATE_IDS[0]}.tpl.json`);
  if (fs.existsSync(probe)) {
    return root;
  }
  return root;
}

// 出厂文档：宿主相对路径 → 引擎 bootstrap/ 真源相对路径。
// 升级三分支见 ensureFactoryDocs；历代+当前出厂指纹登记于 bootstrap/FactoryDocHashes.json。
const FACTORY_DOC_SOURCES = {
  'README.md': 'README.host.md',
  'docs/Commands.md': 'docs/Commands.md',
  'docs/Rules.md': 'docs/Rules.md',
  'docs/Protocol.md': 'docs/Protocol.md',
  'docs/Architecture.md': 'docs/Architecture.md',
};

function sha256File(absPath) {
  const buf = fs.readFileSync(absPath);
  const hex = crypto.createHash('sha256').update(canonicalizeTextBytes(buf)).digest('hex');
  return `sha256:${hex}`;
}

function findTemplateSource(engineTemplates, id) {
  const fileName = `${id}.tpl.json`;
  const direct = path.join(engineTemplates, fileName);
  if (fs.existsSync(direct)) return direct;

  const stack = [engineTemplates];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(abs);
      } else if (entry.isFile() && entry.name === fileName) {
        return abs;
      }
    }
  }
  return direct;
}

function pushBootstrapLedger(ledger, entry) {
  if (!Array.isArray(ledger)) return;
  ledger.push(entry);
  if (typeof ledger.onEntry === 'function') {
    ledger.onEntry(entry);
  }
}

/**
 * 把内置系统模板与 host allowlist 复制到全局库（install --global 调用，0036）。
 * 系统模板落 `<storeRoot>/Templates/System/`，host allowlist（无 _integrity/_constants）落 `<storeRoot>/`。
 * 每次重装先清空 System 目录，避免已删模板 id 的残留文件。
 * @param {string} engineRoot 引擎根（含内置 Templates/）
 * @param {string} storeRoot 全局库根（缺省 getGlobalStoreRoot()）
 * @returns {{ storeRoot: string, count: number, actions: string[] }}
 */
function materializeTemplateStore(engineRoot, storeRoot = getGlobalStoreRoot(), { seedOnly = false, ledger = null } = {}) {
  const engineTemplates = resolveEngineTemplatesDir(engineRoot);
  const storeSystem = path.join(storeRoot, HOST_TEMPLATES_DIR, HOST_SYSTEM_TEMPLATES_SUBDIR);
  const prevHashes = new Map();
  if (Array.isArray(ledger) && fs.existsSync(storeSystem)) {
    for (const id of BOOTSTRAP_TEMPLATE_IDS) {
      const oldDest = path.join(storeSystem, `${id}.tpl.json`);
      if (fs.existsSync(oldDest)) {
        try { prevHashes.set(id, sha256File(oldDest)); } catch { /* 忽略旧文件读取异常 */ }
      }
    }
  }
  const allowlistPath = path.join(storeRoot, GLOBAL_STORE_ALLOWLIST_FILE);
  const prevAllowlistHash = Array.isArray(ledger) && fs.existsSync(allowlistPath)
    ? (() => { try { return sha256File(allowlistPath); } catch { return ''; } })()
    : '';
  if (!seedOnly) fs.rmSync(storeSystem, { recursive: true, force: true });
  fs.mkdirSync(storeSystem, { recursive: true });
  const allowlist = {};
  const actions = [];
  for (const id of BOOTSTRAP_TEMPLATE_IDS) {
    const src = findTemplateSource(engineTemplates, id);
    if (!fs.existsSync(src)) {
      throw new Error(`materializeTemplateStore: 内置模板缺失 ${id}（${src}）`);
    }
    const dest = path.join(storeSystem, `${id}.tpl.json`);
    fs.copyFileSync(src, dest, seedOnly ? fs.constants.COPYFILE_EXCL : 0);
    allowlist[id] = sha256File(dest);
    actions.push(`复制模板 ${id}（${allowlist[id]}）`);
    const prevHash = prevHashes.get(id);
    const status = !prevHash ? 'write' : prevHash === allowlist[id] ? 'skip' : 'update';
    pushBootstrapLedger(ledger, {
      phase: 'templates',
      status,
      target: `${HOST_TEMPLATES_DIR}/${HOST_SYSTEM_TEMPLATES_SUBDIR}/${id}.tpl.json`,
      detail: status === 'write' ? '写入系统模板' : status === 'update' ? '更新系统模板' : '模板指纹一致，已同步校验',
    });
  }
  fs.writeFileSync(
    allowlistPath,
    `${JSON.stringify(allowlist, null, 2)}\n`,
    { encoding: 'utf8', flag: seedOnly ? 'wx' : 'w' },
  );
  actions.push(`生成全局库 allowlist（${GLOBAL_STORE_ALLOWLIST_FILE}，${BOOTSTRAP_TEMPLATE_IDS.length} 条）`);
  const nextAllowlistHash = Array.isArray(ledger) ? sha256File(allowlistPath) : '';
  const allowlistStatus = !prevAllowlistHash ? 'write' : prevAllowlistHash === nextAllowlistHash ? 'skip' : 'update';
  pushBootstrapLedger(ledger, {
    phase: 'templates',
    status: allowlistStatus,
    target: GLOBAL_STORE_ALLOWLIST_FILE,
    detail: allowlistStatus === 'write'
      ? `生成全局模板清单（${BOOTSTRAP_TEMPLATE_IDS.length} 项）`
      : allowlistStatus === 'update'
        ? `更新全局模板清单（${BOOTSTRAP_TEMPLATE_IDS.length} 项）`
        : `全局模板清单一致（${BOOTSTRAP_TEMPLATE_IDS.length} 项）`,
  });
  return { storeRoot, count: BOOTSTRAP_TEMPLATE_IDS.length, actions };
}

/**
 * 清理项目内历史系统模板副本（0036 旧模型遗留）：仅删 BOOTSTRAP_TEMPLATE_IDS 系统模板与项目级
 * allowlist，**保留用户放在 Templates/ 根的自定义模板**。仅在 init（写命令）调用，audit 只读不触发。
 * @param {string} hostRoot
 * @param {string[]} warnings
 * @returns {string[]} actions
 */
function cleanupLegacyPerProjectTemplates(hostRoot, warnings, ledger = null) {
  const actions = [];
  const templatesDir = path.join(hostRoot, HOST_TEMPLATES_DIR);
  const systemDir = path.join(templatesDir, HOST_SYSTEM_TEMPLATES_SUBDIR);
  for (const id of BOOTSTRAP_TEMPLATE_IDS) {
    const fileName = `${id}.tpl.json`;
    // System/ 下的副本，以及曾摊平在 Templates/ 根的同名系统模板。
    for (const candidate of [path.join(systemDir, fileName), path.join(templatesDir, fileName)]) {
      if (!fs.existsSync(candidate)) continue;
      try {
        fs.rmSync(candidate);
        actions.push(`清理项目内旧系统模板副本 ${id}`);
        pushBootstrapLedger(ledger, { phase: 'templates', status: 'update', target: `${HOST_DIR_REL}/${HOST_TEMPLATES_DIR}/${fileName}`, detail: '清理项目内旧系统模板副本' });
      } catch (e) {
        const relCandidate = candidate.startsWith(systemDir)
          ? `${HOST_DIR_REL}/${HOST_TEMPLATES_DIR}/${HOST_SYSTEM_TEMPLATES_SUBDIR}/${fileName}`
          : `${HOST_DIR_REL}/${HOST_TEMPLATES_DIR}/${fileName}`;
        warnings.push(`HostBootstrap: 无法删除旧系统模板副本 ${relCandidate}（${e.message}）`);
      }
    }
  }
  // System/ 目录空了就删（用户模板在 Templates/ 根，不受影响）。
  try {
    if (fs.existsSync(systemDir) && fs.readdirSync(systemDir).length === 0) {
      fs.rmdirSync(systemDir);
    }
  } catch {
    // 非空或权限问题：保留目录，不阻断 init。
  }
  // 项目级 allowlist（全局库模型下不再需要）。
  const allowlistPath = path.join(hostRoot, HOST_ALLOWLIST_FILE);
  if (fs.existsSync(allowlistPath)) {
    try {
      fs.rmSync(allowlistPath);
      actions.push(`清理项目级 ${HOST_ALLOWLIST_FILE}`);
      pushBootstrapLedger(ledger, { phase: 'templates', status: 'update', target: `${HOST_DIR_REL}/${HOST_ALLOWLIST_FILE}`, detail: '清理旧项目级模板清单' });
    } catch (e) {
      warnings.push(`HostBootstrap: 无法删除项目级 ${HOST_DIR_REL}/${HOST_ALLOWLIST_FILE}（${e.message}）`);
    }
  }
  return actions;
}

/**
 * 宿主 Templates/ 根级自定义模板须登记在 host allowlist（0040）；全局库模型下系统模板不再占项目级
 * allowlist，但 cleanupLegacyPerProjectTemplates 会删掉旧 allowlist——此处仅为仍存在的自定义模板重建。
 * @param {string} hostRoot
 * @param {string} repoRoot
 * @param {string[]} actions
 */
function ensureHostCustomTemplateAllowlist(hostRoot, repoRoot, actions, ledger = null) {
  const templatesDir = path.join(hostRoot, HOST_TEMPLATES_DIR);
  const files = collectRootCustomTplJsonFiles(templatesDir, repoRoot);
  if (files.length === 0) return;
  const allowlist = {};
  for (const file of files) {
    allowlist[path.basename(file.fileName, '.tpl.json')] = sha256File(file.abs);
  }
  fs.writeFileSync(
    path.join(hostRoot, HOST_ALLOWLIST_FILE),
    `${JSON.stringify(allowlist, null, 2)}\n`,
    'utf8',
  );
  actions.push(`生成宿主自定义模板 ${HOST_ALLOWLIST_FILE}（${files.length} 条）`);
  pushBootstrapLedger(ledger, { phase: 'templates', status: 'write', target: `${HOST_DIR_REL}/${HOST_ALLOWLIST_FILE}`, detail: `登记宿主自定义模板（${files.length} 项）` });
}

/**
 * @param {string} startDir
 * @param {string} [explicit]
 * @returns {string}
 */
function resolveRepoRoot(startDir, explicit, opts = {}) {
  if (explicit && String(explicit).trim()) {
    return path.isAbsolute(explicit) ? path.resolve(explicit) : path.resolve(startDir, explicit);
  }
  const start = path.resolve(startDir);
  // anchorCwd：init --git 显式表达「当前目录还不是 Git 仓库，请在此建库」。此时锚定 cwd、
  // 不向上回溯祖先 .git，避免嵌套于已有仓库时 repoRoot 漂移到父级、--git 被静默吞掉、
  // 初始化（.git/.openfsn/aiaudit/钩子）落到祖先仓库。无显式 --repo-root 时本分支生效。
  if (opts.anchorCwd) {
    return start;
  }
  let dir = start;
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return path.resolve(startDir);
    }
    dir = parent;
  }
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
function getHostRoot(repoRoot) {
  const override = process.env.AIAUDIT_HOST_DIR;
  if (override && String(override).trim()) {
    return path.isAbsolute(override) ? path.resolve(override) : path.resolve(repoRoot, override);
  }
  return path.join(repoRoot, HOST_DIR_REL);
}

/**
 * @param {string} repoRoot
 * @returns {boolean}
 */
function isEngineDevRepo(repoRoot) {
  const pkg = path.join(repoRoot, 'packages', 'aiaudit');
  return (
    fs.existsSync(path.join(pkg, 'AIAudit.js')) &&
    fs.existsSync(path.join(pkg, HOST_TEMPLATES_DIR))
  );
}

/**
 * @param {string} repoRoot
 * @param {string} hostRoot
 * @param {string} [cliConfig]
 * @returns {string}
 */
function resolveConfigPath(repoRoot, hostRoot, cliConfig) {
  if (cliConfig && String(cliConfig).trim()) {
    return path.isAbsolute(cliConfig) ? path.resolve(cliConfig) : path.resolve(repoRoot, cliConfig);
  }
  const envConfig = process.env.AIAUDIT_CONFIG;
  if (envConfig && String(envConfig).trim()) {
    return path.isAbsolute(envConfig) ? path.resolve(envConfig) : path.resolve(repoRoot, envConfig);
  }
  if (isEngineDevRepo(repoRoot)) {
    return path.join(repoRoot, 'packages', 'aiaudit', HOST_CONFIG_FILE);
  }
  return path.join(hostRoot, HOST_CONFIG_FILE);
}

/**
 * @param {string} repoRoot
 * @returns {string[]} warnings
 */
function ensureTrustLoopGitignore(repoRoot, ledger = null) {
  const warnings = [];
  const gitignorePath = path.join(repoRoot, '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    try {
      fs.writeFileSync(gitignorePath, `${GITIGNORE_MANAGED_LINES.join('\n')}\n`, 'utf8');
      pushBootstrapLedger(ledger, { phase: 'host', status: 'write', target: '.gitignore', detail: '新建并写入 TrustLoop 忽略规则' });
    } catch (e) {
      warnings.push(
        `HostBootstrap: could not create 仓库根 .gitignore (${e.message}); rely on forbiddenPathPatterns for trust-loop`,
      );
      pushBootstrapLedger(ledger, { phase: 'host', status: 'blocked', target: '.gitignore', detail: '无法创建，已跳过' });
    }
    return warnings;
  }
  let content;
  try {
    content = fs.readFileSync(gitignorePath, 'utf8');
  } catch (e) {
    warnings.push(`HostBootstrap: could not read 仓库根 .gitignore (${e.message})`);
    pushBootstrapLedger(ledger, { phase: 'host', status: 'blocked', target: '.gitignore', detail: '无法读取，已跳过' });
    return warnings;
  }
  // 逐行检查追加：既有宿主可能只含 TrustLoop 行（历史版本），缺哪行补哪行。
  const lines = content.split(/\r?\n/).map((line) => line.trim());
  const missing = GITIGNORE_MANAGED_LINES.filter((managed) => !lines.includes(managed));
  if (missing.length === 0) {
    pushBootstrapLedger(ledger, { phase: 'host', status: 'skip', target: '.gitignore', detail: '已包含 TrustLoop 忽略规则，跳过' });
    return warnings;
  }
  const suffix = content.endsWith('\n') ? '' : '\n';
  try {
    fs.appendFileSync(gitignorePath, `${suffix}${missing.join('\n')}\n`, 'utf8');
    pushBootstrapLedger(ledger, { phase: 'host', status: 'update', target: '.gitignore', detail: '追加 TrustLoop 忽略规则' });
  } catch (e) {
    warnings.push(
      `HostBootstrap: could not append trust-loop to 仓库根 .gitignore (${e.message}); rely on forbiddenPathPatterns`,
    );
    pushBootstrapLedger(ledger, { phase: 'host', status: 'blocked', target: '.gitignore', detail: '无法追加规则，已跳过' });
  }
  return warnings;
}

function writeFileIfMissing(absPath, content) {
  if (fs.existsSync(absPath)) return false;
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, 'utf8');
  return true;
}

function loadFactoryDocHashes(engineRoot, warnings) {
  const listPath = path.join(engineRoot, 'bootstrap', 'FactoryDocHashes.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(listPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    warnings.push('内置文档哈希表（bootstrap/FactoryDocHashes.json）格式无效，跳过自动升级（现有出厂文档保持原样）。');
  } catch (e) {
    warnings.push(`内置文档哈希表（bootstrap/FactoryDocHashes.json）不可用（${e.message}），跳过自动升级（现有出厂文档保持原样）。`);
  }
  return {};
}

/**
 * 出厂文档三分支（镜像系统模板升级循环）：
 * 1. 宿主缺失 → 复制；2. 宿主指纹 ∈ 出厂集合且 ≠ 当前出厂版 → 覆盖升级；
 * 3. 宿主指纹 ∉ 出厂集合（用户改过）→ 保留 + warning。
 * 逐文件容错：单文件失败只记 warning，不让 init 整体失败。
 */
function ensureFactoryDocs(hostRoot, engineRoot, warnings, repoRoot = '', ledger = null) {
  const factoryHashes = loadFactoryDocHashes(engineRoot, warnings);
  for (const [hostRel, srcRel] of Object.entries(FACTORY_DOC_SOURCES)) {
    const target = `${HOST_DIR_REL}/${hostRel}`;
    try {
      const src = path.join(engineRoot, 'bootstrap', ...srcRel.split('/'));
      if (!fs.existsSync(src)) continue;
      const dest = path.join(hostRoot, ...hostRel.split('/'));
      if (!fs.existsSync(dest)) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        if (repoRoot) writeSeedDocOperation(repoRoot, path.relative(repoRoot, dest).replace(/\\/g, '/'), fs.readFileSync(dest, 'utf8'), 'factory-doc-seed');
        pushBootstrapLedger(ledger, { phase: 'host', status: 'write', target, detail: '生成出厂指南文档' });
        continue;
      }
      const destHash = sha256File(dest);
      if (destHash === sha256File(src)) {
        pushBootstrapLedger(ledger, { phase: 'host', status: 'skip', target, detail: '已存在且为最新，跳过' });
        continue;
      }
      const known = Array.isArray(factoryHashes[hostRel]) ? factoryHashes[hostRel] : [];
      if (known.includes(destHash)) {
        fs.copyFileSync(src, dest);
        if (repoRoot) writeSeedDocOperation(repoRoot, path.relative(repoRoot, dest).replace(/\\/g, '/'), fs.readFileSync(dest, 'utf8'), 'factory-doc-upgrade');
        pushBootstrapLedger(ledger, { phase: 'host', status: 'update', target, detail: '升级为最新出厂版本' });
      } else {
        warnings.push(`HostBootstrap: ${target} 已被本地修改，未自动升级；删除该文件后重跑 init 可取最新版`);
        pushBootstrapLedger(ledger, { phase: 'host', status: 'keep', target, detail: '本地自定义，已保护保留' });
      }
    } catch (e) {
      warnings.push(`出厂文档 ${target} 更新失败（${e.message}）。`);
      pushBootstrapLedger(ledger, { phase: 'host', status: 'blocked', target, detail: '更新失败，已跳过' });
    }
  }
}

// @aiep host-openfsn-aiaudit-plan#feature/project-prompt-seed
// 项目提示词种子：仅 init 路径播种（ensureHostReady 不调用——audit 不复活已删除的 AGENTS.md，
// 尊重宿主删除权）；播种后宿主完全拥有，不进 FactoryDocHashes 指纹升级（提示词被深度定制是
// 目标状态，三分支"已被本地修改"警告会成永续噪声）。
const PROJECT_PROMPT_FILE = 'AGENTS.md';
const PROJECT_PROMPT_SEED_SOURCE = 'AGENTS.host.md';
const AIAUDIT_BLOCK_START = '<!-- aiaudit:auto-generated:start -->';
const AIAUDIT_BLOCK_END = '<!-- aiaudit:auto-generated:end -->';

/**
 * AIEP 遵守最小机械判定：front matter 可解析且含 protocol: aiep@主.次 + template 非空。
 * 不限定 ProjectPromptV1——宿主用自有受管结构（纳管任意已装模板）即合规。
 * @param {string} absPath
 * @returns {boolean}
 */
function isAiepManagedDoc(absPath) {
  try {
    if (!fs.lstatSync(absPath).isFile()) return false;
    const text = fs.readFileSync(absPath, 'utf8').replace(/^﻿/, '');
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/);
    if (!m) return false;
    const fm = m[1];
    return /^protocol:\s*['"]?aiep@\d+\.\d+['"]?\s*$/m.test(fm) && /^template:\s*\S+/m.test(fm);
  } catch {
    return false;
  }
}

/**
 * 种子三态：缺失 → 播种；存在且 AIEP 纳管 → 更新自动区块；存在且未纳管 → 保全原文并告知宿主。
 * @param {string} repoRoot
 * @param {string} engineRoot
 * @param {string[]} warnings
 * @param {string} aiauditBannerText
 * @param {string[]} actions
 * @returns {{ seeded: boolean, compliant: boolean, aiauditBlockUpdated: boolean }}
 */
function ensureProjectPromptSeed(repoRoot, engineRoot, warnings, aiauditBannerText = '', actions = [], ledger = null) {
  const dest = path.join(repoRoot, PROJECT_PROMPT_FILE);
  const src = path.join(engineRoot, 'bootstrap', PROJECT_PROMPT_SEED_SOURCE);
  try {
    const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (!stat) {
      if (!fs.existsSync(src)) {
        warnings.push(`HostBootstrap: 种子真源 bootstrap/${PROJECT_PROMPT_SEED_SOURCE} 缺失，未播种项目根 ${PROJECT_PROMPT_FILE}`);
        pushBootstrapLedger(ledger, { phase: 'prompts', status: 'blocked', target: PROJECT_PROMPT_FILE, detail: '出厂种子缺失，未播种' });
        return { seeded: false, compliant: false, aiauditBlockUpdated: false };
      }
      fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
      const block = ensureAiauditGeneratedBlock(dest, aiauditBannerText);
      writeSeedDocOperation(repoRoot, PROJECT_PROMPT_FILE, fs.readFileSync(dest, 'utf8'), 'project-prompt-seed');
      pushBootstrapLedger(ledger, { phase: 'prompts', status: 'write', target: PROJECT_PROMPT_FILE, detail: '播种项目提示词（ProjectPromptV1）' });
      return { seeded: true, compliant: true, aiauditBlockUpdated: block.updated };
    }
    if (!stat.isFile() || stat.nlink !== 1) {
      warnings.push(`项目根 ${PROJECT_PROMPT_FILE} 并非独立普通文件，已跳过写入，请核对链接或目录。`);
      pushBootstrapLedger(ledger, { phase: 'prompts', status: 'blocked', target: PROJECT_PROMPT_FILE, detail: '非独立普通文件，已跳过' });
      return { seeded: false, compliant: false, aiauditBlockUpdated: false };
    }
    if (isAiepManagedDoc(dest)) {
      const before = fs.readFileSync(dest, 'utf8');
      // 仅维护完整且唯一的自动区块，不能从任意已有正文推断可写区域。
      const start = before.indexOf(AIAUDIT_BLOCK_START);
      const end = before.indexOf(AIAUDIT_BLOCK_END);
      if (start < 0 || end < start || start !== before.lastIndexOf(AIAUDIT_BLOCK_START)
        || end !== before.lastIndexOf(AIAUDIT_BLOCK_END) || before.includes('\uFFFD')) {
        pushBootstrapLedger(ledger, { phase: 'prompts', status: 'keep', target: PROJECT_PROMPT_FILE, detail: '已纳管且保留自定义正文' });
        return { seeded: false, compliant: true, aiauditBlockUpdated: false };
      }
      const block = ensureAiauditGeneratedBlock(dest, aiauditBannerText);
      if (block.updated) {
        writeSeedDocOperation(repoRoot, PROJECT_PROMPT_FILE, block.afterText, 'project-prompt-aiaudit-block', before);
        pushBootstrapLedger(ledger, { phase: 'prompts', status: 'update', target: PROJECT_PROMPT_FILE, detail: '刷新自动区块（保留自定义正文）' });
      } else {
        pushBootstrapLedger(ledger, { phase: 'prompts', status: 'skip', target: PROJECT_PROMPT_FILE, detail: '已纳管且为最新，跳过' });
      }
      return { seeded: false, compliant: true, aiauditBlockUpdated: block.updated };
    }
    warnings.push(`HostBootstrap: 项目根 ${PROJECT_PROMPT_FILE} 已保留，但未纳入 AIEP 管制；请由宿主维护者审阅后按正式流程纳管。`);
    pushBootstrapLedger(ledger, { phase: 'prompts', status: 'keep', target: PROJECT_PROMPT_FILE, detail: '本地非受管版本，已保护保留' });
    return { seeded: false, compliant: false, aiauditBlockUpdated: false };
  } catch (e) {
    warnings.push(`HostBootstrap: could not seed 项目根 ${PROJECT_PROMPT_FILE} (${e.message})`);
    pushBootstrapLedger(ledger, { phase: 'prompts', status: 'blocked', target: PROJECT_PROMPT_FILE, detail: '处理失败，已跳过' });
    return { seeded: false, compliant: false, aiauditBlockUpdated: false };
  }
}

function ensureAiauditGeneratedBlock(absPath, aiauditBannerText) {
  const before = fs.readFileSync(absPath, 'utf8');
  const nextBlock = buildAiauditGeneratedBlock(aiauditBannerText);
  const blockPattern = new RegExp(`${escapeRegExp(AIAUDIT_BLOCK_START)}[\\s\\S]*?${escapeRegExp(AIAUDIT_BLOCK_END)}`);
  const after = blockPattern.test(before)
    ? before.replace(blockPattern, () => nextBlock)
    : insertAiauditGeneratedBlock(before, nextBlock);
  if (after !== before) {
    fs.writeFileSync(absPath, after, 'utf8');
    return { updated: true, afterText: after };
  }
  return { updated: false, afterText: before };
}

function buildAiauditGeneratedBlock(aiauditBannerText) {
  const banner = String(aiauditBannerText || '').replace(/\r\n/g, '\n').trimEnd();
  return [
    AIAUDIT_BLOCK_START,
    '## aiaudit [AI审计系统]',
    '> 要求：由 AIAudit 自动维护，包含 Mermaid 流程图和当前 aiaudit 空命令输出；不要手工编辑本节。',
    '',
    '```mermaid',
    'flowchart TD',
    '  taskType{"任务类型"} --> docinit["aiaudit doc task-init --json"]',
    '  taskType --> implement["实现"]',
    '  taskType --> fast["aiaudit verify --fast"]',
    '  docinit --> implement',
    '  implement --> fast',
    '  fast --> focused["focused checks"]',
    '  focused --> audit["aiaudit audit"]',
    '  audit --> passed{"是否通过"}',
    '  passed -- "否" --> implement',
    '  passed -- "是" --> closeout["aiaudit doc closeout / doc close"]',
    '  closeout --> done["提交或交付"]',
    '```',
    '',
    '### managedDocumentWorkflow [受管文档失败恢复]',
    '',
    '- 同一文档的相关修改优先一次提交：`aiaudit doc update --file <path> --answers-file <json> --apply --json`；JSON 使用 `operations` 数组（每项 `section/action/fields`），或互斥的 `action:"replace-document"`、`body`、`baseRawHash`。',
    '- 完整创建输入可用 `aiaudit doc create --template <id> --out <path> --answers-file <json> --apply --json`；JSON 接受完整字段 map 或互斥的 `{document:"完整文档"}`。',
    '- 快捷入口内部仍走 answer → preview → apply；一次普通写入最多一个 doc-op，preview、no-op 与重复 apply 不新增 doc-op；旧分阶段和单 section 会话仍兼容。',
    '- 受管正文统一走 `doc update → answer → preview → apply`；失败后先核对同一文件的 section ID、action、字段和内容限制。',
    '- `doc diagnose` 的 exit 0 或 `ok:true` 只表示命令完成；文档有效还必须 `valid:true`，指定 section 时还必须 `section.locatable:true`。',
    '- 参数、action 或内容错误必须修正后重试原命令；只有确认命令无法表达具体修改时才允许最小直接回退，并记录 `file`、`sectionOrField`、`failedInvocation` 和具体 `reason`，不得扩大到其他 section、文档或整文件。',
    '- 回退后必须重新 diagnose；`refresh-proof` 不是 managed apply，也不证明 audit、验收或受管正文写入过程已完成。',
    '- 调用方必须按命令契约检查 `ok`、`valid`、`section.locatable`、`blocking` 和 closeout receipt 等业务字段，不能统一简化为 exit 0。',
    '',
    '### scanScopeWorkflow [扫描范围配置]',
    '',
    '- 首次接入、出现误扫或 `EPERM`、目录结构变化、`.gitignore` 变化时，AI 必须结合根 `.gitignore`、`git check-ignore -v`、`git ls-files`、`git worktree list` 和链接元数据，自主维护 `documentGate.includePatterns` / `documentGate.excludePatterns`。',
    '- 被 `.gitignore` 忽略且不含当前 checkout tracked 内容的目录，一般应加入 `excludePatterns`，包括依赖、构建、缓存、临时目录及 ignored 的独立 worktree / Junction 根；不得机械复制普通文件 glob，遇到 `!` 重新纳入、tracked 内容或 AIAudit 明确必读路径时，应保留或收窄规则。',
    '- 独立 worktree 由其自身 checkout 的提交审计负责，主仓不递归代审；合并到主分支时由合并门禁或 CI 再审计引入差异。',
    '',
    '```text',
    banner,
    '```',
    AIAUDIT_BLOCK_END,
  ].join('\n');
}

function insertAiauditGeneratedBlock(text, block) {
  const normalized = String(text || '').replace(/\s*$/, '');
  const docsMarker = '<!-- openfsn-docs:begin -->';
  const markerIndex = normalized.indexOf(`\n${docsMarker}`);
  if (markerIndex >= 0) {
    return `${normalized.slice(0, markerIndex)}\n\n${block}\n\n${normalized.slice(markerIndex + 1)}\n`;
  }
  return `${normalized}\n\n${block}\n`;
}


function writeSeedDocOperation(repoRoot, file, text, reason, beforeText = null) {
  const opId = createDocOperationId();
  const dir = path.join(repoRoot, '.openfsn', 'aiaudit', 'doc-ops');
  fs.mkdirSync(dir, { recursive: true });
  const operation = {
    opId,
    operation: 'doc.seed',
    file,
    beforeHash: beforeText == null ? null : sha256Text(beforeText),
    afterHash: sha256Text(text),
    reason,
    datetime: new Date().toISOString(),
  };
  if (reason === 'project-prompt-aiaudit-block' && typeof beforeText === 'string'
    && Buffer.byteLength(beforeText, 'utf8') <= 1024 * 1024) {
    const withBeforeText = { ...operation, beforeText };
    if (Buffer.byteLength(`${JSON.stringify(withBeforeText, null, 2)}\n`, 'utf8') <= 1024 * 1024) operation.beforeText = beforeText;
  }
  fs.writeFileSync(path.join(dir, `${opId}.json`), `${JSON.stringify(operation, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
}

function sha256Text(text) {
  return hashRawDocumentContent(text);
}

function ensureSharedStateIndexSeeds(repoRoot, engineRoot, warnings, actions, ledger = null) {
  for (const seed of SHARED_STATE_INDEX_SEEDS) {
    const dest = path.join(repoRoot, ...seed.path.split('/'));
    if (fs.existsSync(dest)) {
      pushBootstrapLedger(ledger, { phase: 'host', status: 'skip', target: seed.path, detail: '共享状态索引已存在，跳过' });
      continue;
    }
    const src = path.join(engineRoot, 'bootstrap', ...seed.source.split('/'));
    if (!fs.existsSync(src)) {
      warnings.push(`HostBootstrap: 共享状态索引种子缺失 bootstrap/${seed.source}，未播种 ${seed.path}`);
      pushBootstrapLedger(ledger, { phase: 'host', status: 'blocked', target: seed.path, detail: '索引种子缺失，未播种' });
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
      writeSeedDocOperation(repoRoot, seed.path, fs.readFileSync(dest, 'utf8'), 'shared-state-index-seed');
      actions.push(`播种 ${seed.path}`);
      pushBootstrapLedger(ledger, { phase: 'host', status: 'write', target: seed.path, detail: '播种共享状态索引' });
    } catch (e) {
      warnings.push(`HostBootstrap: 共享状态索引播种失败 ${seed.path}（${e.message}）`);
      pushBootstrapLedger(ledger, { phase: 'host', status: 'blocked', target: seed.path, detail: '播种失败，已跳过' });
    }
  }
}

/**
 * @param {string} repoRoot
 * @param {string} engineRoot
 * @param {{ ledger?: Array<object> }} [options]
 * @returns {{ warnings: string[], hostRoot: string, actions: string[], ledger: Array<object> }}
 */
function ensureHostReady(repoRoot, engineRoot, options = {}) {
  const warnings = [];
  // init 出声清单（ISSUE-006）：清理 / 生成动作必须可见。
  const actions = [];
  const ledger = Array.isArray(options?.ledger) ? options.ledger : [];
  // Linux 发布的独立文件可直接使用。只播种全新库，已有库仍由安装入口维护。
  if (process.pkg && process.platform === 'linux') {
    const store = getGlobalStoreRoot();
    const templates = inspectPathWithoutLinks(path.join(store, HOST_TEMPLATES_DIR));
    const allowlist = inspectPathWithoutLinks(path.join(store, GLOBAL_STORE_ALLOWLIST_FILE), 'file');
    if (templates.safe && allowlist.safe && !templates.exists && !allowlist.exists) {
      const seeded = materializeTemplateStore(path.resolve(__dirname, '..'), store, { seedOnly: true, ledger });
      actions.push(`初始化用户模板库 ${store}（${seeded.count} 个模板）`);
    }
  }
  const hostRoot = getHostRoot(repoRoot);
  fs.mkdirSync(hostRoot, { recursive: true });
  // Templates/ 根仍保留：作为用户自定义模板落点。系统模板已迁全局库（pkg）/ 引擎包内（源码），
  // 不再每项目复制（0036）；此处仅清理旧模型遗留的项目内系统模板副本与项目级 allowlist。
  fs.mkdirSync(path.join(hostRoot, HOST_TEMPLATES_DIR), { recursive: true });
  actions.push(...cleanupLegacyPerProjectTemplates(hostRoot, warnings, ledger));
  ensureHostCustomTemplateAllowlist(hostRoot, repoRoot, actions, ledger);

  const hostConfigPath = path.join(hostRoot, HOST_CONFIG_FILE);
  if (writeFileIfMissing(hostConfigPath, DEFAULT_HOST_CONFIG_CONTENT)) {
    actions.push(`生成 ${HOST_CONFIG_FILE}`);
    pushBootstrapLedger(ledger, { phase: 'host', status: 'write', target: `${HOST_DIR_REL}/${HOST_CONFIG_FILE}`, detail: '新建宿主治理配置' });
  } else {
    pushBootstrapLedger(ledger, { phase: 'host', status: 'keep', target: `${HOST_DIR_REL}/${HOST_CONFIG_FILE}`, detail: '已存在，已保护保留' });
  }

  ensureFactoryDocs(hostRoot, engineRoot, warnings, repoRoot, ledger);
  ensureSharedStateIndexSeeds(repoRoot, engineRoot, warnings, actions, ledger);

  warnings.push(...ensureTrustLoopGitignore(repoRoot, ledger));
  return { warnings, hostRoot, actions, ledger };
}

function collectHostTemplateFiles(templatesDir) {
  const out = [];
  const stack = [templatesDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(abs);
      } else if (entry.isFile() && entry.name.endsWith('.tpl.json')) {
        out.push(abs);
      }
    }
  }
  return out;
}

/**
 * @aiep host-openfsn-aiaudit-plan#feature/host-ready-read-probe
 * 只读探测宿主治理基线（ISSUE-006 / F-07）：审计语义命令（audit / report / gate pre-commit /
 * doctor / config explain）一律走本探测，零写入；写操作仅属显式 `aiaudit init`（ensureHostReady）。
 * errors（阻断，exit 2）：not-initialized / incomplete / invalid-allowlist / duplicate-template-id /
 * unregistered-template / template-hash-mismatch / missing-template。
 * warnings（提示不阻断）：出厂文档缺失/旧版/本地修改、.gitignore 管控行缺失。
 * @param {string} repoRoot
 * @param {string} engineRoot
 * @returns {{ ready: boolean, errors: Array<{id: string, message: string}>, warnings: string[], hostRoot: string }}
 */
/**
 * 只读校验用户全局模板库（pkg 形态，0036）：缺库 / allowlist 非法 / 模板未登记 / 指纹不符 / 缺失，
 * 全部产出结构化 error（指引 install --global），由审计层转 exit 2，取代加载期裸 throw → exit 3。
 * @param {string} storeRoot getGlobalStoreRoot() 返回值
 * @param {Array<{id: string, message: string}>} errors
 */
function validateGlobalTemplateStore(storeRoot, errors) {
  const templatesDir = path.join(storeRoot, HOST_TEMPLATES_DIR);
  const allowlistPath = path.join(storeRoot, GLOBAL_STORE_ALLOWLIST_FILE);
  if (!fs.existsSync(templatesDir) || !fs.existsSync(allowlistPath)) {
    errors.push({
      id: 'host-bootstrap.global-store-missing',
      message: `全局模板库不可用（${storeRoot} 缺 Templates/ 或 ${GLOBAL_STORE_ALLOWLIST_FILE}），${GLOBAL_INSTALL_REPAIR_HINT}`,
    });
    return;
  }
  let allowlist = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(allowlistPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push({ id: 'host-bootstrap.invalid-allowlist', message: `全局库 ${GLOBAL_STORE_ALLOWLIST_FILE} 形态非法（须为对象），${GLOBAL_INSTALL_REPAIR_HINT}` });
    } else if (parsed._integrity != null || parsed._constants != null) {
      errors.push({ id: 'host-bootstrap.invalid-allowlist', message: `全局库 ${GLOBAL_STORE_ALLOWLIST_FILE} 含 engine-only 键（_integrity/_constants），${GLOBAL_INSTALL_REPAIR_HINT}` });
    } else {
      allowlist = parsed;
    }
  } catch (e) {
    errors.push({ id: 'host-bootstrap.invalid-allowlist', message: `全局库 ${GLOBAL_STORE_ALLOWLIST_FILE} JSON 解析失败（${e.message}），${GLOBAL_INSTALL_REPAIR_HINT}` });
  }
  if (!allowlist) return;

  const byId = new Map();
  for (const file of collectHostTemplateFiles(templatesDir)) {
    const id = path.basename(file, '.tpl.json');
    if (byId.has(id)) {
      errors.push({ id: 'host-bootstrap.duplicate-template-id', message: `全局库模板 id 重复：${id}，${GLOBAL_INSTALL_REPAIR_HINT}` });
      continue;
    }
    byId.set(id, file);
  }
  for (const [id, file] of byId) {
    const recordedHash = typeof allowlist[id] === 'string' ? allowlist[id].trim() : '';
    if (!recordedHash) {
      errors.push({ id: 'host-bootstrap.unregistered-template', message: `全局库模板未登记：${id}.tpl.json，${GLOBAL_INSTALL_REPAIR_HINT}` });
      continue;
    }
    const actualHash = sha256File(file);
    if (actualHash !== recordedHash) {
      errors.push({ id: 'host-bootstrap.template-hash-mismatch', message: `全局库模板指纹与登记不符：${id}（登记 ${recordedHash}，实际 ${actualHash}），${GLOBAL_INSTALL_REPAIR_HINT}` });
    }
  }
  for (const id of Object.keys(allowlist)) {
    if (!byId.has(id)) {
      errors.push({ id: 'host-bootstrap.missing-template', message: `全局库登记的模板文件缺失：${id}.tpl.json，${GLOBAL_INSTALL_REPAIR_HINT}` });
    }
  }
  for (const id of BOOTSTRAP_TEMPLATE_IDS) {
    if (!byId.has(id) && allowlist[id] == null) {
      errors.push({ id: 'host-bootstrap.missing-template', message: `全局库系统模板缺失：${id}，${GLOBAL_INSTALL_REPAIR_HINT}` });
    }
  }
}

function checkHostReady(repoRoot, engineRoot) {
  const errors = [];
  const warnings = [];
  const hostRoot = getHostRoot(repoRoot);
  const configPath = path.join(hostRoot, HOST_CONFIG_FILE);

  // 就绪判定（0036）：系统模板已迁全局库（pkg）/ 引擎包内（源码），项目内不再要求 Templates/ + allowlist；
  // 基线仅判 hostRoot 与 host config 是否存在。
  if (!fs.existsSync(hostRoot) || !fs.existsSync(configPath)) {
    errors.push({
      id: 'host-bootstrap.not-initialized',
      message: `宿主未初始化（${HOST_DIR_REL}/ 治理基线缺失），运行 \`aiaudit init\` 初始化`,
    });
    return { ready: false, errors, warnings, hostRoot };
  }

  // 模板库校验：pkg 形态校验用户全局库；源码 / NPM 形态由引擎包内 allowlist 在加载期做完整性校验，此处跳过。
  if (process.pkg) {
    validateGlobalTemplateStore(getGlobalStoreRoot(), errors);
    if (errors.length > 0) {
      return { ready: false, errors, warnings, hostRoot };
    }
  }

  // 出厂文档（warning 级，不阻断审计）：三分支只读镜像 ensureFactoryDocs。
  const factoryHashes = loadFactoryDocHashes(engineRoot, warnings);
  for (const [hostRel, srcRel] of Object.entries(FACTORY_DOC_SOURCES)) {
    const target = `${HOST_DIR_REL}/${hostRel}`;
    const src = path.join(engineRoot, 'bootstrap', ...srcRel.split('/'));
    if (!fs.existsSync(src)) continue;
    const dest = path.join(hostRoot, ...hostRel.split('/'));
    if (!fs.existsSync(dest)) {
      warnings.push(`HostBootstrap: 出厂文档缺失 ${target}，运行 \`aiaudit init\` 补齐`);
      continue;
    }
    const destHash = sha256File(dest);
    if (destHash === sha256File(src)) continue;
    const known = Array.isArray(factoryHashes[hostRel]) ? factoryHashes[hostRel] : [];
    if (known.includes(destHash)) {
      warnings.push(`HostBootstrap: 出厂文档 ${target} 有新版，运行 \`aiaudit init\` 升级`);
    } else {
      warnings.push(`HostBootstrap: ${target} 已被本地修改，未自动升级；删除该文件后重跑 init 可取最新版`);
    }
  }

  // .gitignore 管控行（warning 级）。
  let gitignoreLines = [];
  try {
    gitignoreLines = fs.readFileSync(path.join(repoRoot, '.gitignore'), 'utf8').split(/\r?\n/).map((line) => line.trim());
  } catch {
    gitignoreLines = [];
  }
  const missingManaged = GITIGNORE_MANAGED_LINES.filter((managed) => !gitignoreLines.includes(managed));
  if (missingManaged.length > 0) {
    warnings.push(`HostBootstrap: 仓库根 .gitignore 缺管控行（${missingManaged.join('、')}），运行 \`aiaudit init\` 补齐`);
  }

  return { ready: errors.length === 0, errors, warnings, hostRoot };
}


module.exports = {
  HOST_DIR_REL,
  HOST_CONFIG_FILE,
  HOST_TEMPLATES_DIR,
  HOST_ALLOWLIST_FILE,
  HOST_TRUST_LOOP_REL,
  GITIGNORE_TRUST_LOOP_LINE,
  DEFAULT_HOST_CONFIG_CONTENT,
  HOST_CONFIG_SCAFFOLD_VERSION,
  readHostConfigScaffoldVersion,
  writeHostConfigUpgradeSidecar,
  BOOTSTRAP_TEMPLATE_IDS,
  HOST_SYSTEM_TEMPLATES_SUBDIR,
  resolveEngineTemplatesDir,
  findTemplateSource,
  materializeTemplateStore,
  cleanupLegacyPerProjectTemplates,
  validateGlobalTemplateStore,
  sha256File,
  FACTORY_DOC_SOURCES,
  SHARED_STATE_INDEX_SEEDS,
  ensureFactoryDocs,
  FORBIDDEN_HOST_DEFAULT_KEYS,
  resolveRepoRoot,
  getHostRoot,
  isEngineDevRepo,
  resolveConfigPath,
  ensureTrustLoopGitignore,
  ensureEditorSkills,
  diagnoseEditorSkills,
  DEFAULT_EDITOR_SKILL_DIRS,
  getUserHomeDir,
  getEditorRoots,
  getEditorSkillDirectories,
  inspectPathWithoutLinks,
  ensureHostReady,
  checkHostReady,
  PROJECT_PROMPT_FILE,
  PROJECT_PROMPT_SEED_SOURCE,
  isAiepManagedDoc,
  ensureProjectPromptSeed,
  ensureAiauditGeneratedBlock,
  buildAiauditGeneratedBlock,
  insertAiauditGeneratedBlock,
  ensureSharedStateIndexSeeds,
};
