// @aiep skill-alignment-and-editor-prompts-plan#feature/discovery
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// Antigravity 2.0+ App/IDE/CLI 全局主目录使用 config/skills。旧 CLI 目录不能替代此入口。
const EDITORS = {
  codex: { dir: '.codex', env: 'CODEX_HOME', label: 'Codex' },
  cursor: { dir: '.cursor', label: 'Cursor' },
  claude: { dir: '.claude', env: 'CLAUDE_CONFIG_DIR', label: 'Claude Code' },
  antigravity: { dir: '.gemini', skills: 'config/skills', label: 'Antigravity' },
  openfsn: { dir: '.openfsn-ai', label: 'OpenFSN-AI' },
};
const DEFAULT_EDITOR_SKILL_DIRS = Object.values(EDITORS)
  .map(({ dir, skills = 'skills' }) => '~/' + dir + '/' + skills);

function getUserHomeDir() {
  const override = process.env.AIAUDIT_TEST_USER_HOME;
  if (override && String(override).trim()) return path.resolve(override);
  return os.homedir();
}

function canUseEditorRootEnvironment(userHome) {
  const testHomeOverride = String(process.env.AIAUDIT_TEST_USER_HOME || '').trim();
  const operatingSystemHome = path.resolve(os.homedir());
  const home = path.resolve(userHome);
  return !testHomeOverride && (process.platform === 'win32'
    ? home.toLowerCase() === operatingSystemHome.toLowerCase()
    : home === operatingSystemHome);
}

function normalizePathKey(target) {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSamePath(left, right) {
  return normalizePathKey(left) === normalizePathKey(right);
}

function getEditorRoots(userHome = getUserHomeDir()) {
  const home = path.resolve(userHome);
  const allowEnvironmentRoots = canUseEditorRootEnvironment(home);
  return Object.fromEntries(Object.entries(EDITORS).map(([editor, { dir, env }]) => {
    const rawRoot = allowEnvironmentRoots && env ? String(process.env[env] || '').trim() : '';
    if (rawRoot) return [editor, path.resolve(expandHomePath(rawRoot, home))];
    return [editor, path.join(home, dir)];
  }));
}

function expandHomePath(value, home = getUserHomeDir()) {
  const raw = String(value || '').trim();
  if (raw === '~') return home;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.join(home, raw.slice(2));
  }
  return raw;
}

function resolveEditorSkillDir(repoRoot, relDir, home) {
  const expanded = expandHomePath(relDir, home);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(repoRoot, expanded);
}

function inspectPathWithoutLinks(target, expectedType = 'directory') {
  const absolute = path.resolve(target);
  const parsedRoot = path.parse(absolute).root;
  const components = absolute.slice(parsedRoot.length).split(/[\\/]+/).filter(Boolean);
  let current = parsedRoot;
  for (let index = 0; index < components.length; index += 1) {
    current = path.join(current, components[index]);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error.code === 'ENOENT') return { exists: false, safe: true, linked: false };
      return { exists: false, safe: false, linked: false };
    }
    if (stat.isSymbolicLink()) return { exists: true, safe: false, linked: true };
    const last = index === components.length - 1;
    if (!last && !stat.isDirectory()) return { exists: true, safe: false, linked: false };
    if (last && expectedType === 'directory' && !stat.isDirectory()) {
      return { exists: true, safe: false, linked: false };
    }
    if (last && expectedType === 'file' && stat.nlink > 1) return { exists: true, safe: false, linked: true };
    if (last && expectedType === 'file' && !stat.isFile()) {
      return { exists: true, safe: false, linked: false };
    }
  }
  return { exists: true, safe: true, linked: false };
}

function getEditorSkillDirectories({ editorSkillDirs, userHome = getUserHomeDir(), includeMissing = false } = {}) {
  if (Array.isArray(editorSkillDirs) && editorSkillDirs.length > 0) return [...editorSkillDirs];
  const home = path.resolve(userHome);
  const roots = getEditorRoots(home);
  const dirs = [];
  const seen = new Set();
  for (const [editor, { dir, skills = 'skills' }] of Object.entries(EDITORS)) {
    const root = roots[editor];
    const status = inspectPathWithoutLinks(root);
    if (!includeMissing && (!status.exists || !status.safe)) continue;
    const resolvedSkillDir = path.join(root, skills);
    const key = normalizePathKey(resolvedSkillDir);
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(isSamePath(root, path.join(home, dir)) ? '~/' + dir + '/' + skills : resolvedSkillDir);
  }
  return dirs;
}

/**
 * 收集当前用户目录下尚未创建根目录的编辑器名称（用于末尾单行汇总，不自动建目录）。
 * @param {{ editorSkillDirs?: string[], userHome?: string }} [options]
 * @returns {string[]}
 */
function getMissingEditorLabels({ editorSkillDirs, userHome = getUserHomeDir() } = {}) {
  if (Array.isArray(editorSkillDirs) && editorSkillDirs.length > 0) return [];
  const roots = getEditorRoots(path.resolve(userHome));
  const labels = [];
  for (const [editor, meta] of Object.entries(EDITORS)) {
    const status = inspectPathWithoutLinks(roots[editor]);
    if (!status.exists && !labels.includes(meta.label)) {
      labels.push(meta.label);
    }
  }
  return labels;
}

function pushSkillLedger(ledger, entry) {
  if (!Array.isArray(ledger)) return;
  const item = { phase: 'skills', ...entry };
  ledger.push(item);
  if (typeof ledger.onEntry === 'function') {
    ledger.onEntry(item);
  }
}

/**
 * 把 Templates/skills/ 下每个 <slug>/SKILL.md 逐字复制到各编辑器目录（保持 <slug>/SKILL.md 结构）。
 * skills 内容对所有编辑器通用，不转格式。缺省只分发到已存在的用户级编辑器目录；
 * 宿主显式 editorSkillDirs 覆盖时按给定目录创建/同步。
 * @param {string} repoRoot   宿主仓库根（相对路径仍相对此根）
 * @param {string} engineRoot 引擎根（技能源 Templates/skills/）
 * @param {string[]|undefined} editorSkillDirs 宿主 AiAudit.config.js 可覆盖；缺省由 getEditorSkillDirectories 发现
 * @param {string[]} warnings
 * @param {string[]} actions
 * @param {{ userHome?: string, preserveExisting?: boolean, ledger?: Array<object>, missingEditors?: string[] }} [options] 默认保护同名本地技能；显式关闭后才覆盖。
 */
function ensureEditorSkills(repoRoot, engineRoot, editorSkillDirs, warnings, actions, options = {}) {
  const { userHome = getUserHomeDir(), preserveExisting = true, ledger = null, missingEditors: missingSink = null } = options;
  const configured = Array.isArray(editorSkillDirs) && editorSkillDirs.length > 0;
  const dirs = getEditorSkillDirectories({ editorSkillDirs, userHome });
  const missingEditors = getMissingEditorLabels({ editorSkillDirs, userHome });
  if (Array.isArray(missingSink)) {
    for (const label of missingEditors) {
      if (!missingSink.includes(label)) missingSink.push(label);
    }
  }
  // 根目录已存在但不安全（如符号链接 / Junction / 非目录）时如实写入 blocked 台账，绝不穿透链接写入。
  if (!configured && Array.isArray(ledger)) {
    const home = path.resolve(userHome);
    const roots = getEditorRoots(home);
    const seenBlocked = new Set();
    for (const [editor, { dir, skills = 'skills' }] of Object.entries(EDITORS)) {
      const root = roots[editor];
      const status = inspectPathWithoutLinks(root);
      if (!status.exists || status.safe) continue;
      const resolvedSkillDir = path.join(root, skills);
      const key = normalizePathKey(resolvedSkillDir);
      if (seenBlocked.has(key)) continue;
      seenBlocked.add(key);
      const group = isSamePath(root, path.join(home, dir)) ? '~/' + dir + '/' + skills : resolvedSkillDir.replace(/\\/g, '/');
      pushSkillLedger(ledger, {
        status: 'blocked',
        target: group,
        detail: status.linked ? '编辑器根目录为符号链接/联接点，已跳过' : '编辑器根目录不可安全访问，已跳过',
        group,
      });
    }
  }
  if (dirs.length === 0) {
    actions.push('未发现已存在的用户级编辑器目录，跳过编辑器技能分发');
    return { missingEditors, dirs, skillCount: 0 };
  }
  const skillsSrcRoot = path.join(engineRoot, 'Templates', 'skills');
  let slugs;
  try {
    slugs = fs.readdirSync(skillsSrcRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(skillsSrcRoot, e.name, 'SKILL.md')))
      .map((e) => e.name)
      .sort();
  } catch (e) {
    warnings.push(`HostBootstrap: 技能源目录不可读 Templates/skills/（${e.message}），跳过编辑器技能分发`);
    return { missingEditors, dirs, skillCount: 0 };
  }
  if (slugs.length === 0) {
    warnings.push('HostBootstrap: Templates/skills/ 下无 <slug>/SKILL.md，跳过编辑器技能分发');
    return { missingEditors, dirs, skillCount: 0 };
  }
  for (const relDir of dirs) {
    const group = String(relDir).replace(/\\/g, '/');
    const baseDir = resolveEditorSkillDir(repoRoot, relDir, userHome);
    const allowedRoots = preserveExisting && !configured
      ? [userHome, ...Object.values(getEditorRoots(userHome))]
      : null;
    if (allowedRoots && !allowedRoots.some((root) => isPathWithin(root, baseDir))) {
      warnings.push(`HostBootstrap: 技能目标不在允许的用户目录，已跳过 ${relDir}`);
      pushSkillLedger(ledger, {
        status: 'blocked',
        target: group,
        detail: '目标不在允许的用户目录，已跳过',
        group,
      });
      continue;
    }
    for (const slug of slugs) {
      const src = path.join(skillsSrcRoot, slug, 'SKILL.md');
      const destDir = path.join(baseDir, slug);
      const dest = path.join(destDir, 'SKILL.md');
      const target = path.posix.join(group, slug, 'SKILL.md');
      try {
        const destinationStatus = inspectPathWithoutLinks(dest, 'file');
        if (!destinationStatus.safe) {
          const reason = inspectPathWithoutLinks(destDir).safe
            ? '技能目标不可读、包含链接或非普通文件'
            : '技能目标不是普通目录，路径含链接或不可访问';
          warnings.push(`HostBootstrap: ${reason}，已跳过写入 ${slug} → ${target}`);
          pushSkillLedger(ledger, {
            status: 'blocked',
            target,
            detail: '路径含链接或不可安全访问，已跳过',
            group,
          });
          continue;
        }
        let overwriteStatus = 'write';
        if (!preserveExisting && destinationStatus.exists) {
          if (!configured && !warnSkillOverwrite(src, dest, slug, relDir, warnings)) {
            pushSkillLedger(ledger, {
              status: 'blocked',
              target,
              detail: '无法核对目标技能，未尝试覆盖',
              group,
            });
            continue;
          }
          try {
            overwriteStatus = fs.readFileSync(dest).equals(fs.readFileSync(src)) ? 'skip' : 'update';
          } catch {
            overwriteStatus = 'update';
          }
        }
        fs.mkdirSync(destDir, { recursive: true });
        if (preserveExisting) {
          writeEditorSkillExclusive(src, dest);
          actions.push(`分发编辑器技能：${target}`);
          pushSkillLedger(ledger, { status: 'write', target, detail: '写入出厂技能', group });
        } else if (overwriteStatus === 'skip') {
          pushSkillLedger(ledger, { status: 'skip', target, detail: '已存在且一致，跳过', group });
        } else {
          fs.copyFileSync(src, dest);
          actions.push(`分发编辑器技能：${target}`);
          pushSkillLedger(ledger, {
            status: overwriteStatus,
            target,
            detail: overwriteStatus === 'update' ? '覆盖更新为出厂版本' : '写入出厂技能',
            group,
          });
        }
      } catch (e) {
        if (preserveExisting && e.code === 'EEXIST') {
          try {
            fs.lstatSync(dest);
            const outcome = reportExistingEditorSkill(src, dest, slug, relDir, warnings);
            pushSkillLedger(ledger, {
              status: outcome,
              target,
              detail: outcome === 'skip'
                ? '已存在且一致，跳过'
                : outcome === 'keep'
                  ? '本地自定义，已保护保留'
                  : '无法复核同名技能，已跳过',
              group,
            });
            continue;
          } catch (targetError) {
            if (targetError.code !== 'ENOENT') {
              warnings.push(`HostBootstrap: 复核同名技能失败 ${slug} → ${target}（${targetError.message}）`);
              pushSkillLedger(ledger, {
                status: 'blocked',
                target,
                detail: '复核同名技能失败，已跳过',
                group,
              });
              continue;
            }
          }
        }
        warnings.push(`HostBootstrap: 分发技能失败 ${slug} → ${target}（${e.message}）`);
        pushSkillLedger(ledger, {
          status: 'blocked',
          target,
          detail: '分发失败，已跳过',
          group,
        });
      }
    }
  }
  return { missingEditors, dirs, skillCount: slugs.length };
}

function writeEditorSkillExclusive(src, dest) {
  const bytes = fs.readFileSync(src);
  const temporary = path.join(
    path.dirname(dest),
    `.${path.basename(dest)}.aiaudit-${process.pid}-${crypto.randomUUID()}.tmp`,
  );
  let fd;
  let ownsTemporary = false;
  try {
    fd = fs.openSync(temporary, 'wx');
    ownsTemporary = true;
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    // A same-directory hard link publishes the complete file atomically and fails if a user file won the race.
    fs.linkSync(temporary, dest);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* keep the original install result */ }
    }
    if (ownsTemporary) {
      try { fs.unlinkSync(temporary); } catch { /* an interrupted or failed install must not mask its cause */ }
    }
  }
}

function isPathWithin(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' || (!path.isAbsolute(relative)
    && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function warnSkillOverwrite(src, dest, slug, relDir, warnings) {
  const target = path.posix.join(String(relDir).replace(/\\/g, '/'), slug, 'SKILL.md');
  try {
    if (!fs.readFileSync(dest).equals(fs.readFileSync(src))) {
      warnings.push(`HostBootstrap: 显式覆盖将替换不同内容的技能 ${slug} → ${target}；已按明确的覆盖请求继续。`);
    }
    return true;
  } catch (error) {
    warnings.push(`HostBootstrap: 默认技能目标无法核对 ${slug} → ${target}（${error.message}），未尝试覆盖。`);
    return false;
  }
}

function reportExistingEditorSkill(src, dest, slug, relDir, warnings) {
  const target = path.posix.join(String(relDir).replace(/\\/g, '/'), slug, 'SKILL.md');
  try {
    const existing = fs.lstatSync(dest);
    if (existing.isFile() && fs.readFileSync(dest).equals(fs.readFileSync(src))) return 'skip';
    warnings.push(`HostBootstrap: 已保留同名本地技能 ${slug} → ${target}（与出厂版本不同，未覆盖）；请核对后选择性合并。`);
    return 'keep';
  } catch (e) {
    warnings.push(`HostBootstrap: 无法复核同名技能 ${slug} → ${target}（${e.message}）`);
    return 'blocked';
  }
}

function diagnoseEditorSkills(repoRoot, engineRoot, editorSkillDirs) {
  const configured = Array.isArray(editorSkillDirs) && editorSkillDirs.length > 0;
  const userHome = getUserHomeDir();
  const home = path.resolve(userHome);
  const editorRoots = getEditorRoots(home);
  const editorRootBySkillDir = new Map();
  if (!configured) {
    for (const [editor, { dir, skills = 'skills', label }] of Object.entries(EDITORS)) {
      const root = editorRoots[editor];
      const resolvedSkillDir = path.join(root, skills);
      const key = normalizePathKey(resolvedSkillDir);
      if (!editorRootBySkillDir.has(key)) {
        editorRootBySkillDir.set(key, { root, label, dir: '~/' + dir + '/' + skills });
      }
    }
  }
  const dirs = getEditorSkillDirectories({
    editorSkillDirs,
    userHome,
    includeMissing: true,
  });
  const missingEditors = getMissingEditorLabels({ editorSkillDirs, userHome });
  const skillsSrcRoot = path.join(engineRoot, 'Templates', 'skills');
  let slugs = [];
  let sourceReadable = true;
  const sourceBytes = new Map();
  try {
    slugs = fs.readdirSync(skillsSrcRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(skillsSrcRoot, e.name, 'SKILL.md')))
      .map((e) => e.name)
      .sort();
    for (const slug of slugs) {
      const source = path.join(skillsSrcRoot, slug, 'SKILL.md');
      const status = inspectPathWithoutLinks(source, 'file');
      if (!status.exists || !status.safe) {
        sourceReadable = false;
        continue;
      }
      try {
        sourceBytes.set(slug, fs.readFileSync(source));
      } catch {
        sourceReadable = false;
      }
    }
  } catch {
    sourceReadable = false;
  }
  const targets = dirs.map((relDir) => {
    const baseDir = resolveEditorSkillDir(repoRoot, relDir, userHome);
    const exists = inspectPathWithoutLinks(baseDir).exists;
    const editorMeta = configured ? null : editorRootBySkillDir.get(normalizePathKey(baseDir));
    const rootStatus = editorMeta ? inspectPathWithoutLinks(editorMeta.root) : null;
    const rootExists = configured ? true : Boolean(rootStatus?.exists);
    const rootSafe = configured ? true : Boolean(rootStatus?.safe);
    const installed = [];
    const missing = [];
    const current = [];
    const different = [];
    const unreadable = [];
    const linked = [];
    for (const slug of slugs) {
      const dest = path.join(baseDir, slug, 'SKILL.md');
      const status = inspectPathWithoutLinks(dest, 'file');
      if (exists && status.exists && status.safe) installed.push(slug);
      else missing.push(slug);
      if (!status.exists && status.safe) continue;
      if (status.linked) linked.push(slug);
      if (!status.exists || !status.safe || !sourceBytes.has(slug)) {
        unreadable.push(slug);
        continue;
      }
      try {
        if (fs.readFileSync(dest).equals(sourceBytes.get(slug))) current.push(slug);
        else different.push(slug);
      } catch {
        unreadable.push(slug);
      }
    }
    return {
      dir: String(relDir).replace(/\\/g, '/'),
      path: baseDir,
      exists,
      rootExists,
      rootSafe,
      ...(editorMeta?.label ? { editorLabel: editorMeta.label } : {}),
      installed,
      missing,
      current,
      different,
      unreadable,
      linked,
    };
  });
  return {
    advisory: true,
    boundary: '只诊断技能文件分发与可发现状态；不声称控制 Codex、Claude、Cursor、Antigravity 或 OpenFSN-AI 编辑器运行时触发。',
    source: {
      root: skillsSrcRoot,
      readable: sourceReadable,
      slugs,
    },
    missingEditors,
    targets,
  };
}

module.exports = {
  ensureEditorSkills,
  diagnoseEditorSkills,
  DEFAULT_EDITOR_SKILL_DIRS,
  getUserHomeDir,
  getEditorRoots,
  getEditorSkillDirectories,
  getMissingEditorLabels,
  inspectPathWithoutLinks,
  isSamePath,
};
