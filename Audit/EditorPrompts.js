// @aiep skill-alignment-and-editor-prompts-plan#feature/editor-prompts
const fs = require('fs');
const path = require('path');
const { TextDecoder } = require('util');
const { PROJECT_PROMPT_FILE } = require('./HostBootstrap.js');
const { getEditorRoots, getUserHomeDir, inspectPathWithoutLinks } = require('./EditorSkills.js');
const { parseFrontMatter, parseMarkdownDocument } = require('./DocumentGate/MarkdownDocumentParser.js');
const { validateManagedDocumentContent } = require('./DocumentGate/DocumentGate.js');

// 每组第一个文件是缺失时的写入位置。发现已有入口时只检查，不在旁边创建副本。
const GLOBAL_FILES = {
  codex: ['AGENTS.md'],
  claude: ['CLAUDE.md'],
  cursor: ['AGENTS.md'],
  antigravity: ['GEMINI.md', 'AGENTS.md', 'config/GEMINI.md', 'config/AGENTS.md'],
  openfsn: ['AGENTS.md'],
};
const PROJECT_ENTRIES = {
  codex: ['AGENTS.override.md'],
  claude: ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md'],
  cursor: ['.cursorrules'],
  antigravity: ['GEMINI.md'],
};

function readPrompt(file) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file));
}

// 个人稿只给结构建议。直接从出厂稿取得标准章节，不将个人规则交给项目门禁。
async function globalIssues(content, expected) {
  const parsed = await parseMarkdownDocument(content.replace(/^\uFEFF/, ''));
  const ids = new Set();
  const keys = new Set();
  const issues = new Set();
  if (parsed.invalidHeadings.length || parsed.titleCount > 1) issues.add('heading-format');
  for (const { depth, canonical, bracket } of parsed.bracketHeadings) {
    if (!canonical || !bracket.trim()) issues.add('heading-format');
    if (ids.has(canonical)) issues.add('duplicate-id');
    ids.add(canonical);
    keys.add(depth + '/' + canonical);
  }
  for (const { depth } of parsed.nonBracketHeadings) issues.add('heading-format:H' + depth);
  for (const { depth, canonical } of expected) {
    if (depth <= 2 && !keys.has(depth + '/' + canonical)) issues.add('missing:' + canonical);
  }
  return [...issues];
}

async function inspectProject(repoRoot, config, file, status) {
  const record = { file, status, template: null, valid: null, issues: [] };
  if (status === 'blocked' || status === 'missing') return record;
  if (!config) return { ...record, issues: ['config-unavailable'] };
  try {
    const content = readPrompt(path.join(repoRoot, file));
    const template = parseFrontMatter(content).data?.template;
    if (template && Object.hasOwn(config.documentTemplates || {}, template)) record.template = template;
    const result = await validateManagedDocumentContent({ root: repoRoot, config }, file, content);
    record.valid = result.ok;
    record.issues = [...new Set(result.diagnostics.map((d) => d.id))];
  } catch {
    record.issues.push('validation-unavailable');
  }
  return record;
}

function statusOf(file) {
  const { safe, exists } = inspectPathWithoutLinks(file, 'file');
  if (!safe) return 'blocked';
  return exists ? 'existing' : 'missing';
}

function formatPromptDisplayPath(file, userHome) {
  const resolved = path.resolve(file);
  const home = path.resolve(userHome);
  const rel = path.relative(home, resolved);
  if (rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`)) {
    return `~/${rel.replace(/\\/g, '/')}`;
  }
  return resolved.replace(/\\/g, '/');
}

function pushPromptLedger(ledger, entry) {
  if (!Array.isArray(ledger)) return;
  const item = { phase: 'prompts', ...entry };
  ledger.push(item);
  if (typeof ledger.onEntry === 'function') {
    ledger.onEntry(item);
  }
}

async function inspectEditorPrompts(runtime, config, { promptSeed, actions = [], editorRoots, ledger = null } = {}) {
  const { repoRoot, engineRoot } = runtime;
  const userHome = getUserHomeDir();
  const hints = [];
  const globals = [];
  const entries = [];
  const project = await inspectProject(repoRoot, config, PROJECT_PROMPT_FILE,
    promptSeed?.seeded ? 'created' : statusOf(path.join(repoRoot, PROJECT_PROMPT_FILE)));
  project.editors = Object.keys(GLOBAL_FILES);
  hints.push('Codex、Claude Code、Cursor、Antigravity 和 OpenFSN-AI 共用项目根 AGENTS.md。请核对各工具实际加载的原生规则和覆盖入口。');
  if (project.valid !== true || project.status === 'existing') {
    const state = project.valid === true ? '已保留' : '需核对';
    const guidance = project.template && project.template !== 'ProjectPromptV1'
      ? '按已绑定的 ' + project.template + ' 模板扩展，保留自定义结构。'
      : '请参考 ProjectPromptV1。自定义规则放在原节或 appendix 下的 ### id [标题]。';
    hints.push('项目根 ' + PROJECT_PROMPT_FILE + ' ' + state + '，' + guidance + '用 aiaudit doc diagnose --file AGENTS.md --json 核对 valid。');
  }

  // 支持直接读取仓库 AGENTS.md 的客户端共享一个正文。原生覆盖文件可采用编辑器语法。
  for (const [editor, files] of Object.entries(PROJECT_ENTRIES)) {
    for (const file of files) {
      const full = path.join(repoRoot, file);
      const status = statusOf(full);
      if (status === 'missing') continue;
      const entry = { editor, file, status, mode: 'native', valid: null };
      if (status === 'existing') {
        try {
          const content = readPrompt(full);
          const metadata = parseFrontMatter(content).data;
          if (metadata?.protocol && metadata.template) {
            Object.assign(entry, await inspectProject(repoRoot, config, file, status));
            entry.mode = 'managed';
          } else if (editor === 'claude' && content.split(/\r?\n/).some((line) => {
            const ref = line.trim().match(/^@((?:\.\.?\/)?AGENTS\.md)$/);
            return ref && path.resolve(path.dirname(full), ref[1]) === path.join(repoRoot, PROJECT_PROMPT_FILE);
          })) {
            entry.mode = 'import';
            entry.valid = project.valid;
          } else {
            const parsed = await parseMarkdownDocument(content);
            entry.issues = [...new Set(parsed.nonBracketHeadings.map(({ depth }) => 'heading-format:H' + depth))];
            if (!content.replace(/^\uFEFF/, '').trim()) {
              entry.issues.push('empty');
              entry.valid = false;
            }
          }
        } catch {
          entry.status = 'blocked';
        }
      }
      entries.push(entry);
      const projectEntryLoc = file.includes('/') ? `项目内 ${file}` : `项目根 ${file}`;
      if (entry.status === 'blocked') {
        hints.push(projectEntryLoc + ' 无法安全读取，已跳过。');
        pushPromptLedger(ledger, { status: 'blocked', target: file, detail: '项目原生规则不可安全读取，已跳过' });
      } else {
        pushPromptLedger(ledger, {
          status: 'keep',
          target: file,
          detail: entry.mode === 'import' ? '引用项目根 AGENTS.md，已保留' : '项目原生覆盖规则，已保护保留',
        });
        if (entry.valid !== true) hints.push(projectEntryLoc + ' 已保留，请按原生语法核对与项目根 ' + PROJECT_PROMPT_FILE + ' 的加载顺序及差异。');
      }
    }
  }

  let seed;
  let expected;
  try {
    seed = fs.readFileSync(path.join(engineRoot, 'bootstrap', 'AGENTS.global.md'), 'utf8');
    expected = (await parseMarkdownDocument(seed)).bracketHeadings;
  } catch {
    hints.push('无法读取 GlobalPromptV1 出厂稿，本次不创建全局文件。请检查引擎安装。');
  }
  const roots = editorRoots || getEditorRoots();
  for (const [editor, files] of Object.entries(GLOBAL_FILES)) {
    const root = roots[editor];
    const dir = inspectPathWithoutLinks(root);
    if (dir.safe && !dir.exists) continue;
    if (!dir.safe) {
      globals.push({ editor, file: root, status: 'blocked', valid: null, issues: ['unsafe-directory'] });
      hints.push(formatPromptDisplayPath(root, userHome) + ' 无法安全访问，已跳过该编辑器目录。');
      pushPromptLedger(ledger, { status: 'blocked', target: formatPromptDisplayPath(root, userHome), detail: '编辑器目录不可安全访问，已跳过' });
      continue;
    }
    const candidates = editor === 'codex' ? ['AGENTS.override.md', ...files] : files;
    const present = candidates.filter((name) => statusOf(path.join(root, name)) !== 'missing');
    for (const name of present.length ? present : [files[0]]) {
      const file = path.join(root, name);
      const mode = editor === 'cursor' ? 'reference' : 'native';
      const record = { editor, file, mode, template: 'GlobalPromptV1', status: statusOf(file), valid: null, issues: [] };
      globals.push(record);
      try {
        if (record.status === 'missing' && promptSeed && expected) {
          fs.writeFileSync(file, seed, { encoding: 'utf8', flag: 'wx' });
          record.status = 'created';
          actions.push('创建' + (mode === 'reference' ? '全局参考稿 ' : '全局提示词 ') + formatPromptDisplayPath(file, userHome));
        }
        if (expected && ['created', 'existing'].includes(record.status)) {
          record.issues = await globalIssues(readPrompt(file), expected);
          record.valid = record.issues.length === 0;
        }
      } catch (error) {
        if (error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA' || error.syscall) {
          record.status = 'blocked';
        } else {
          throw error;
        }
      }
      const displayTarget = formatPromptDisplayPath(file, userHome);
      if (record.status === 'created') {
        pushPromptLedger(ledger, {
          status: 'write',
          target: displayTarget,
          detail: mode === 'reference' ? '新建全局参考稿（GlobalPromptV1）' : '新建全局提示词（GlobalPromptV1）',
        });
      } else if (record.status === 'existing') {
        pushPromptLedger(ledger, { status: 'keep', target: displayTarget, detail: '全局个人规则已存在，已保护保留' });
      } else if (record.status === 'blocked') {
        pushPromptLedger(ledger, { status: 'blocked', target: displayTarget, detail: '不可安全读写，已跳过' });
      } else if (record.status === 'missing') {
        pushPromptLedger(ledger, { status: 'skip', target: displayTarget, detail: '全局提示词缺失，未写入' });
      }
      if (record.status === 'blocked') hints.push(displayTarget + ' 不可安全读写，已跳过，请核对权限、链接及 UTF-8 编码。');
      if (record.status === 'missing') hints.push(displayTarget + ' 缺失，请核对安装后使用 aiaudit init 创建。');
      if (record.valid === false) hints.push(displayTarget + ' 建议优化 ' + record.issues.join('、'));
      if (editor === 'cursor') hints.push('Cursor 全局文件（' + displayTarget + '）仅作参考，请自行核对设置中的 User Rules 并按需复制，未自动启用。');
      if (editor === 'claude') hints.push('Claude Code 默认可在没有项目根 CLAUDE.md 时读取项目根 AGENTS.md（v2.1.277 起）。不支持时可在项目根 CLAUDE.md 引用 @AGENTS.md。');
    }
  }
  if (globals.some((item) => item.status === 'existing')) {
    hints.push('全局提示词保留原文。GlobalPromptV1 仅建议使用唯一的 ## id [标题] 和 ### id [标题]，可增补个人规则。');
  }
  if (project.status === 'existing' || entries.length || globals.some((item) => item.status === 'existing')) {
    hints.push('请 AI 先列出格式差异、保留的自定义规则与调整建议，由用户确认后再优化。格式检查不能证明编辑器已加载。');
  }
  return { editorPrompts: { advisory: true, project, entries, globals }, hints };
}

module.exports = { inspectEditorPrompts };
