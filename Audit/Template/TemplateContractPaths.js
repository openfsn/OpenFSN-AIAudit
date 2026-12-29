// @aiep host-openfsn-aiaudit-plan#feature/dual-allowlist
/**
 * 机器模板契约目录约定（SSOT）：packages/aiaudit/Templates/ 下任意层级的 .tpl.json
 * 支持子目录；template id 仍须与文件名 <id>.tpl.json 一致（与目录名无关）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const AUDIT_SCRIPT_REL = 'packages/aiaudit';
const TEMPLATES_DIR_NAME = 'Templates';
const TEMPLATES_REL_PREFIX = `${AUDIT_SCRIPT_REL}/${TEMPLATES_DIR_NAME}`;
const ALLOWLIST_REL = `${AUDIT_SCRIPT_REL}/Audit/Template/TemplateAllowlist.json`;
// 全局库（用户级）：打包 exe（pkg）形态下宿主系统模板的单一落点；与 install --global 的 bin 同根。
const GLOBAL_STORE_ALLOWLIST_FILE = 'TemplateAllowlist.json';

const TPL_REL = new RegExp(
  `^${TEMPLATES_REL_PREFIX.replace(/\//g, '\\/')}\\/(?:[^/]+\\/)*[^/]+\\.tpl\\.json$`,
);

function normalizePath(p) {
  return String(p).replace(/\\/g, '/').trim();
}

/**
 * @param {string} auditScriptRoot `Scripts/AuditScript` 绝对或相对路径
 */
function getTemplatesDirAbs(auditScriptRoot) {
  const base = path.isAbsolute(auditScriptRoot)
    ? auditScriptRoot
    : path.resolve(auditScriptRoot);
  return path.join(base, TEMPLATES_DIR_NAME);
}

/**
 * @param {string} auditScriptRoot
 */
function getRepoRootFromAuditScriptRoot(auditScriptRoot) {
  const base = path.isAbsolute(auditScriptRoot)
    ? auditScriptRoot
    : path.resolve(auditScriptRoot);
  return path.join(base, '..', '..');
}

function isTemplateContractFile(p) {
  return TPL_REL.test(normalizePath(p));
}

function isAllowlistFile(p) {
  return normalizePath(p) === ALLOWLIST_REL;
}

/**
 * 递归收集 `Templates/` 下全部 `*.tpl.json`。
 * @param {string} templatesDirAbs
 * @param {string} [repoRoot]
 * @returns {{ abs: string, relPosix: string, fileName: string }[]}
 */
function collectTplJsonFiles(templatesDirAbs, repoRoot) {
  if (!repoRoot || !String(repoRoot).trim()) {
    throw new Error('collectTplJsonFiles: repoRoot is required (do not infer from templatesDir)');
  }
  const root = path.resolve(repoRoot);
  const out = [];

  function walk(dirAbs) {
    if (!fs.existsSync(dirAbs)) return;
    const entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const ent of entries) {
      const full = path.join(dirAbs, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
        walk(full);
      } else if (ent.isFile() && ent.name.endsWith('.tpl.json')) {
        out.push({
          abs: full,
          relPosix: path.relative(root, full).split(path.sep).join('/'),
          fileName: ent.name,
        });
      }
    }
  }

  walk(templatesDirAbs);
  return out;
}

/**
 * 仅收集 `Templates/` 根级（直接子项）的 `*.tpl.json`，不递归子目录——据此排除 `System/`
 * 下的系统模板副本，只取宿主放在 Templates/ 根的自定义模板（0040：宿主自定义模板加载）。
 * @param {string} templatesDirAbs
 * @param {string} repoRoot
 * @returns {{ abs: string, relPosix: string, fileName: string }[]}
 */
function collectRootCustomTplJsonFiles(templatesDirAbs, repoRoot) {
  if (!repoRoot || !String(repoRoot).trim()) {
    throw new Error('collectRootCustomTplJsonFiles: repoRoot is required (do not infer from templatesDir)');
  }
  const root = path.resolve(repoRoot);
  if (!fs.existsSync(templatesDirAbs)) return [];
  const out = [];
  const entries = fs.readdirSync(templatesDirAbs, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.tpl.json')) continue;
    const full = path.join(templatesDirAbs, ent.name);
    out.push({
      abs: full,
      relPosix: path.relative(root, full).split(path.sep).join('/'),
      fileName: ent.name,
    });
  }
  return out;
}

/**
 * 用户全局模板库根：`<home>/.openfsn/aiaudit`。home 取 AIAUDIT_INSTALL_HOME（与 install --global 同源，
 * 供测试覆写），否则 os.homedir()。pkg 形态下宿主系统模板与 host allowlist 从此根加载。
 * @returns {string}
 */
function getGlobalStoreRoot() {
  const override = process.env.AIAUDIT_INSTALL_HOME;
  const home = override && String(override).trim() ? path.resolve(override) : os.homedir();
  return path.join(home, '.openfsn', 'aiaudit');
}

module.exports = {
  AUDIT_SCRIPT_REL,
  TEMPLATES_DIR_NAME,
  TEMPLATES_REL_PREFIX,
  ALLOWLIST_REL,
  GLOBAL_STORE_ALLOWLIST_FILE,
  TPL_REL,
  normalizePath,
  isTemplateContractFile,
  isAllowlistFile,
  getTemplatesDirAbs,
  getRepoRootFromAuditScriptRoot,
  collectTplJsonFiles,
  collectRootCustomTplJsonFiles,
  getGlobalStoreRoot,
};
