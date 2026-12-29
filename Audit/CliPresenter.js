// @aiep cli-visual-presentation-and-action-ledger-plan#feature/presenter
// @aiep cli-visual-presentation-and-action-ledger-plan#feature/ledger
// @aiep cli-visual-presentation-and-action-ledger-plan#feature/audit-view
/**
 * 统一零依赖终端视觉呈现引擎。
 * 职责：为 init、install --global、doctor 与 audit 提供一致的终端排版、语义配色、
 * 非 TTY / NO_COLOR 纯文本降级与 --quiet 极简模式，仅使用 Node.js 内置能力与原生 ANSI。
 */

const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

// 已知编辑器目录到人类可读名称的统一映射（供未安装编辑器末尾一行汇总使用）。
const EDITOR_DIR_LABELS = {
  '~/.codex/skills': 'Codex',
  '~/.cursor/skills': 'Cursor',
  '~/.claude/skills': 'Claude Code',
  '~/.gemini/config/skills': 'Antigravity',
  '~/.openfsn-ai/skills': 'OpenFSN-AI',
};

/**
 * 判定当前终端输出是否允许使用 ANSI 颜色。
 * 优先级：NO_COLOR（禁用） > FORCE_COLOR（启用） > stream.isTTY && TERM !== 'dumb'。
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ isTTY?: boolean }|null} [stream]
 * @returns {boolean}
 */
function shouldUseColor(env = process.env, stream = process.stdout) {
  const sourceEnv = env && typeof env === 'object' ? env : {};
  if (Object.prototype.hasOwnProperty.call(sourceEnv, 'NO_COLOR') && String(sourceEnv.NO_COLOR) !== '') {
    return false;
  }
  if (Object.prototype.hasOwnProperty.call(sourceEnv, 'FORCE_COLOR')) {
    const forced = String(sourceEnv.FORCE_COLOR ?? '').trim().toLowerCase();
    if (forced === '0' || forced === 'false' || forced === '') return false;
    return true;
  }
  if (!stream || !stream.isTTY) return false;
  if (String(sourceEnv.TERM || '').trim().toLowerCase() === 'dumb') return false;
  return true;
}

/**
 * 去除字符串中的 ANSI 转义序列，供宽度计算与测试断言复用。
 * @param {string} text
 * @returns {string}
 */
function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_PATTERN, '');
}

/**
 * 估算终端等宽字体的可见列宽（覆盖 CJK 全角字符与 ASCII 字符）。
 * @param {string} text
 * @returns {number}
 */
function displayWidth(text) {
  const plain = stripAnsi(text);
  let width = 0;
  for (const ch of plain) {
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    if (isWideCodePoint(code)) width += 2;
    else width += 1;
  }
  return width;
}

function isWideCodePoint(code) {
  return (
    (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0x303e)
    || (code >= 0x3041 && code <= 0x33ff)
    || (code >= 0x3400 && code <= 0x4dbf)
    || (code >= 0x4e00 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe10 && code <= 0xfe19)
    || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff01 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x20000 && code <= 0x3fffd)
  );
}

/**
 * 构造原生 ANSI 语义主题；关闭颜色时所有函数均原样透传纯文本，保证零转义码。
 * @param {boolean} useColor
 */
function createAnsiTheme(useColor) {
  const wrap = (open) => (useColor ? (text) => `\x1b[${open}m${String(text ?? '')}\x1b[0m` : (text) => String(text ?? ''));
  const bold = wrap('1');
  const dim = wrap('2');
  const red = wrap('31');
  const green = wrap('32');
  const yellow = wrap('33');
  const blue = wrap('34');
  const magenta = wrap('35');
  const cyan = wrap('36');
  const gray = wrap('90');
  const brightRed = wrap('1;31');
  const brightGreen = wrap('1;32');
  const brightYellow = wrap('1;33');
  const brightCyan = wrap('1;36');
  const brightMagenta = wrap('1;35');

  const badges = {
    write: brightGreen('+ WRITE '),
    update: brightCyan('↻ UPDATE'),
    skip: gray('· SKIP  '),
    keep: yellow('↺ KEEP  '),
    hook: brightMagenta('◆ HOOK  '),
    blocked: brightRed('✖ BLOCK '),
    pass: brightGreen('✓ PASS  '),
    warn: brightYellow('⚠ WARN  '),
    fail: brightRed('✖ FAIL  '),
  };

  return {
    useColor: Boolean(useColor),
    bold,
    dim,
    red,
    green,
    yellow,
    blue,
    magenta,
    cyan,
    gray,
    brightRed,
    brightGreen,
    brightYellow,
    brightCyan,
    brightMagenta,
    brand: brightCyan,
    accent: cyan,
    path: cyan,
    muted: gray,
    ok: brightGreen,
    warn: yellow,
    fail: brightRed,
    border: gray,
    badge(status) {
      return badges[status] || gray(String(status || 'info').toUpperCase().padEnd(8));
    },
  };
}

function resolveTheme(opts = {}) {
  if (opts.theme) return opts.theme;
  const useColor = typeof opts.useColor === 'boolean'
    ? opts.useColor
    : shouldUseColor(opts.env || process.env, opts.stream || process.stdout);
  return createAnsiTheme(useColor);
}

function padRightVisible(text, targetWidth) {
  const pad = Math.max(0, targetWidth - displayWidth(text));
  return `${text}${' '.repeat(pad)}`;
}

/**
 * 解析当前终端可安全容纳的边框最大可见总宽（含左右边框与内边距 4 列）。
 * @param {{ columns?: number, stream?: { columns?: number } }} [opts]
 * @returns {number}
 */
function resolveMaxBoxWidth(opts = {}) {
  const rawColumns = Number(opts.columns ?? opts.stream?.columns ?? process.stdout?.columns ?? 0);
  if (Number.isFinite(rawColumns) && rawColumns > 0) {
    return Math.max(40, Math.min(Math.floor(rawColumns) - 2, 96));
  }
  return 92;
}

/**
 * 中段省略过长纯文本（优先用于超长文件路径，保留盘符/根与末尾文件名）。
 */
function truncateMiddle(text, maxWidth) {
  const raw = String(text ?? '');
  if (displayWidth(raw) <= maxWidth) return raw;
  if (maxWidth <= 3) return '.'.repeat(Math.max(0, maxWidth));
  const chars = Array.from(raw);
  const ellipsis = '...';
  const budget = maxWidth - 3;
  const tailBudget = Math.max(8, Math.floor(budget * 0.55));
  const headBudget = Math.max(4, budget - tailBudget);
  let head = '';
  let headW = 0;
  for (const ch of chars) {
    const w = isWideCodePoint(ch.codePointAt(0)) ? 2 : 1;
    if (headW + w > headBudget) break;
    head += ch;
    headW += w;
  }
  let tail = '';
  let tailW = 0;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const ch = chars[i];
    const w = isWideCodePoint(ch.codePointAt(0)) ? 2 : 1;
    if (tailW + w > maxWidth - 3 - headW) break;
    tail = ch + tail;
    tailW += w;
  }
  return `${head}${ellipsis}${tail}`;
}

/**
 * ANSI 安全的单行可见宽度裁剪：保证不切断转义序列、不错位且结果严格 <= maxWidth。
 */
function truncateAnsi(text, maxWidth) {
  const raw = String(text ?? '');
  if (displayWidth(raw) <= maxWidth) return raw;
  if (maxWidth <= 3) return '.'.repeat(Math.max(0, maxWidth));
  const limit = maxWidth - 3;
  let width = 0;
  let out = '';
  let hasOpenAnsi = false;
  let index = 0;
  while (index < raw.length) {
    if (raw[index] === '\x1b' && raw[index + 1] === '[') {
      const end = raw.indexOf('m', index + 2);
      if (end !== -1) {
        const seq = raw.slice(index, end + 1);
        out += seq;
        hasOpenAnsi = seq !== '\x1b[0m';
        index = end + 1;
        continue;
      }
    }
    const code = raw.codePointAt(index);
    const ch = String.fromCodePoint(code);
    const w = isWideCodePoint(code) ? 2 : 1;
    if (width + w > limit) break;
    out += ch;
    width += w;
    index += ch.length;
  }
  out += '...';
  if (hasOpenAnsi) out += '\x1b[0m';
  return out;
}

function formatMetaPathLine(label, value, innerMaxWidth, theme) {
  if (!value) return '';
  const available = Math.max(12, innerMaxWidth - displayWidth(label));
  return `${theme.muted(label)}${theme.path(truncateMiddle(value, available))}`;
}

/**
 * 渲染统一圆角标题框（约束最大宽并对超长行安全截断，保证窄终端不折行撕裂）。
 */
function renderHeaderBox({ title, subtitle = '', metaLines = [], theme, maxBoxWidth = 92 }) {
  const maxInner = Math.max(36, maxBoxWidth - 4);
  const contentLines = [
    theme.brand(title),
    ...(subtitle ? [theme.muted(subtitle)] : []),
    ...metaLines.filter(Boolean),
  ].map((line) => truncateAnsi(line, maxInner));
  const minInner = Math.min(60, maxInner);
  const innerWidth = Math.min(maxInner, Math.max(minInner, ...contentLines.map((line) => displayWidth(line))));
  const top = theme.border(`╭${'─'.repeat(innerWidth + 2)}╮`);
  const bottom = theme.border(`╰${'─'.repeat(innerWidth + 2)}╯`);
  const body = contentLines.map((line) => `${theme.border('│')} ${padRightVisible(line, innerWidth)} ${theme.border('│')}`);
  return [top, ...body, bottom];
}

function renderPhaseHeader(index, total, title, theme) {
  const step = theme.brand(`[${index}/${total}]`);
  return `${step} ${theme.bold(title)}`;
}

function renderLedgerLine(entry, theme, indent = '  ') {
  const badge = theme.badge(entry.status);
  const target = entry.target ? theme.path(entry.target) : '';
  const detailText = entry.detail ? String(entry.detail) : '';
  const styledDetail = entry.status === 'blocked'
    ? theme.red(detailText)
    : entry.status === 'keep'
      ? theme.yellow(detailText)
      : entry.status === 'skip'
        ? theme.muted(detailText)
        : theme.dim(detailText);
  if (target && detailText) {
    return `${indent}${badge}  ${target}  ${theme.muted('—')} ${styledDetail}`;
  }
  return `${indent}${badge}  ${target || styledDetail}`;
}

function countLedgerStatuses(entries) {
  const counts = { write: 0, update: 0, skip: 0, keep: 0, hook: 0, blocked: 0 };
  for (const item of entries || []) {
    if (item && Object.prototype.hasOwnProperty.call(counts, item.status)) {
      counts[item.status] += 1;
    }
  }
  return counts;
}

function formatDurationSeconds(durationMs) {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '';
  return `${(durationMs / 1000).toFixed(2)}s`;
}

function formatStatusCountsText(counts, { includeHooks = false } = {}) {
  const parts = [
    `写入 ${counts.write}`,
    `更新 ${counts.update}`,
    `跳过 ${counts.skip}`,
    `保留 ${counts.keep}`,
  ];
  if (includeHooks && counts.hook > 0) parts.push(`门禁 ${counts.hook}`);
  if (counts.blocked > 0) parts.push(`受阻 ${counts.blocked}`);
  return parts.join(' · ');
}

function formatSkillGroupLabel(group) {
  return EDITOR_DIR_LABELS[group] ? `${EDITOR_DIR_LABELS[group]} (${group})` : group;
}

/**
 * 渲染技能分发阶段：按编辑器目录分组；默认全量逐条列出，--quiet 时仅输出每目录统计行。
 */
function renderSkillsLedgerLines(skillEntries, { quiet = false, theme }) {
  const lines = [];
  if (!Array.isArray(skillEntries) || skillEntries.length === 0) {
    lines.push(`  ${theme.badge('skip')}  ${theme.muted('未检测到已安装的编辑器目录，跳过出厂技能分发')}`);
    return lines;
  }
  const groups = new Map();
  for (const item of skillEntries) {
    const key = item.group || 'default';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  for (const [group, items] of groups.entries()) {
    const counts = countLedgerStatuses(items);
    const label = formatSkillGroupLabel(group);
    const summary = formatStatusCountsText(counts);
    lines.push(`  ${theme.accent('▸')} ${theme.bold(label)}  ${theme.muted(`[${summary}]`)}`);
    const visibleItems = quiet ? items.filter((item) => item.status === 'blocked') : items;
    for (const item of visibleItems) {
      lines.push(renderLedgerLine(item, theme, '    '));
    }
  }
  return lines;
}

function buildInitEmptyHookLine(gates = {}, theme) {
  if (gates.installed) {
    return `  ${theme.badge('skip')}  ${theme.muted('pre-commit / commit-msg 门禁钩子已就位')}`;
  }
  if (gates.hooksPathTakenOver) {
    return `  ${theme.badge('keep')}  ${theme.yellow(`core.hooksPath 已被接管（${gates.hooksPath || ''}），请手动接入`)}`;
  }
  return `  ${theme.badge('skip')}  ${theme.muted('未安装提交钩子（运行 aiaudit gate install 启用）')}`;
}

function buildInitSummaryRows(payload, ledger, theme) {
  const totalCounts = countLedgerStatuses(ledger);
  const missingEditors = Array.isArray(payload.missingEditors) ? payload.missingEditors : [];
  const gateText = payload.gates?.installed
    ? theme.ok('已安装（pre-commit + commit-msg）')
    : payload.gates?.hooksPathTakenOver
      ? theme.warn(`已被 core.hooksPath 接管${payload.gates?.hooksPath ? `（${payload.gates.hooksPath}）` : ''}`)
      : (payload.gates?.preCommit || payload.gates?.commitMsg)
        ? theme.warn(`部分安装（${payload.gates.preCommit ? 'pre-commit' : 'commit-msg'} 已就位，缺失 ${payload.gates.preCommit ? 'commit-msg' : 'pre-commit'}）`)
        : theme.muted('未安装');
  const durationText = formatDurationSeconds(payload.durationMs);
  const summaryRows = [
    `${theme.ok('✓ 初始化完成')}  ${formatStatusCountsText(totalCounts, { includeHooks: true })}${durationText ? ` · 耗时 ${durationText}` : ''}`,
    `门禁状态：${gateText}`,
  ];
  if (missingEditors.length > 0) {
    summaryRows.push(`${theme.muted('未检测编辑器（未建目录）：')}${missingEditors.join('、')}`);
  }
  return summaryRows;
}

function buildInstallGlobalSummaryRows(payload, ledger, versionTag, theme) {
  const totalCounts = countLedgerStatuses(ledger);
  const missingEditors = Array.isArray(payload.missingEditors) ? payload.missingEditors : [];
  const tplCount = Number.isFinite(payload.templatesInstalled) ? payload.templatesInstalled : 0;
  const durationText = formatDurationSeconds(payload.durationMs);
  const pathSummary = payload.pathUpdated
    ? theme.ok('已置顶写入用户 PATH（重开终端生效）')
    : payload.pathMethod === 'already-present'
      ? theme.ok('已在用户 PATH 首位')
      : theme.yellow('需手动将 bin 目录加入 PATH');
  const summaryRows = [
    `${theme.ok('✓ 全局安装完成')}${versionTag ? ` (${versionTag.trim()})` : ''}  ${formatStatusCountsText(totalCounts)}${durationText ? ` · 耗时 ${durationText}` : ''}`,
    `模板库：${tplCount} 个系统模板 · PATH：${pathSummary}`,
  ];
  if (missingEditors.length > 0) {
    summaryRows.push(`${theme.muted('未检测编辑器（未建目录）：')}${missingEditors.join('、')}`);
  }
  return summaryRows;
}

function renderSummaryPanel({ title, rows, theme, maxBoxWidth = 92 }) {
  const maxInner = Math.max(36, maxBoxWidth - 4);
  const titleLine = truncateAnsi(theme.bold(title), maxInner);
  const cleanRows = (rows || []).filter(Boolean).map((line) => truncateAnsi(line, maxInner));
  const minInner = Math.min(60, maxInner);
  const innerWidth = Math.min(maxInner, Math.max(minInner, displayWidth(titleLine), ...cleanRows.map((line) => displayWidth(line))));
  const rule = theme.border(`├${'─'.repeat(innerWidth + 2)}┤`);
  return [
    theme.border(`╭${'─'.repeat(innerWidth + 2)}╮`),
    `${theme.border('│')} ${padRightVisible(titleLine, innerWidth)} ${theme.border('│')}`,
    rule,
    ...cleanRows.map((line) => `${theme.border('│')} ${padRightVisible(line, innerWidth)} ${theme.border('│')}`),
    theme.border(`╰${'─'.repeat(innerWidth + 2)}╯`),
  ];
}

function renderWarningsAndHints({ warnings = [], hints = [], nextSteps = [], quiet = false, theme }) {
  const lines = [];
  if (warnings.length > 0) {
    lines.push('');
    lines.push(theme.brightYellow(`警告（${warnings.length}）：`));
    for (const warning of warnings) {
      lines.push(`  ${theme.warn('⚠')} warning: ${warning}`);
    }
  }
  if (hints.length > 0) {
    lines.push('');
    if (quiet) {
      lines.push(theme.muted(`提示：${hints.length} 条（移除 --quiet 查看完整提示）`));
    } else {
      lines.push(theme.bold(`提示（${hints.length}）：`));
      for (const hint of hints) {
        lines.push(`  ${theme.accent('·')} ${hint}`);
      }
    }
  }
  if (nextSteps.length > 0) {
    lines.push('');
    lines.push(theme.bold('下一步：'));
    const shown = quiet ? nextSteps.slice(0, 2) : nextSteps;
    shown.forEach((step, index) => {
      lines.push(`  ${theme.accent(`${index + 1}.`)} ${step}`);
    });
    if (quiet && nextSteps.length > shown.length) {
      lines.push(theme.muted(`  ... 另有 ${nextSteps.length - shown.length} 步（移除 --quiet 查看完整引导）`));
    }
  }
  return lines;
}

/**
 * 渲染 `aiaudit init` / `aiaudit init --git` 的人类可读终端输出。
 */
function formatInitText(payload, opts = {}) {
  const theme = resolveTheme(opts);
  const maxBoxWidth = resolveMaxBoxWidth(opts);
  const maxInner = Math.max(36, maxBoxWidth - 4);
  const quiet = Boolean(opts.quiet);
  const version = payload.version || opts.version || '';
  const versionTag = version ? ` v${version}` : '';
  const ledger = Array.isArray(payload.ledger) ? payload.ledger : [];
  const missingEditors = Array.isArray(payload.missingEditors) ? payload.missingEditors : [];
  const lines = [];

  lines.push(...renderHeaderBox({
    title: `OpenFSN AIAudit${versionTag} · AI Engineering Governance Engine`,
    subtitle: 'init · 宿主治理工作区初始化与文件操作台账',
    metaLines: [
      formatMetaPathLine('仓库：', payload.repoRoot, maxInner, theme),
      formatMetaPathLine('治理：', payload.hostRoot, maxInner, theme),
    ],
    theme,
    maxBoxWidth,
  }));

  lines.push('');
  // 保留既有集成测试锚点“执行动作：”（不得改名为“初始化动作：”）。
  lines.push(theme.bold('执行动作：'));

  if (ledger.length > 0) {
    const gitItems = ledger.filter((item) => item.phase === 'git');
    const hostItems = ledger.filter((item) => item.phase === 'host' || item.phase === 'templates');
    const promptItems = ledger.filter((item) => item.phase === 'prompts');
    const skillItems = ledger.filter((item) => item.phase === 'skills');
    const hookItems = ledger.filter((item) => item.phase === 'hooks');

    const phases = [
      { title: 'Git 仓库与工作区锚定', items: gitItems, kind: 'standard' },
      { title: '宿主治理基线与受管脚手架', items: hostItems, kind: 'standard' },
      { title: 'AI 协作提示词入口', items: promptItems, kind: 'standard' },
      { title: '多编辑器出厂技能分发', items: skillItems, kind: 'skills' },
      { title: 'Git 提交门禁钩子', items: hookItems, kind: 'hooks' },
    ];
    const total = phases.length;

    phases.forEach((phase, idx) => {
      lines.push('');
      lines.push(renderPhaseHeader(idx + 1, total, phase.title, theme));
      if (phase.kind === 'skills') {
        lines.push(...renderSkillsLedgerLines(phase.items, { quiet, theme }));
        return;
      }
      if (phase.kind === 'hooks' && phase.items.length === 0) {
        lines.push(buildInitEmptyHookLine(payload.gates, theme));
        return;
      }
      if (phase.items.length === 0) {
        lines.push(`  ${theme.badge('skip')}  ${theme.muted('无变更')}`);
        return;
      }
      if (quiet) {
        const counts = countLedgerStatuses(phase.items);
        lines.push(`  ${theme.muted(formatStatusCountsText(counts, { includeHooks: true }))}`);
        for (const item of phase.items.filter((entry) => entry.status === 'blocked')) {
          lines.push(renderLedgerLine(item, theme));
        }
        return;
      }
      for (const item of phase.items) {
        lines.push(renderLedgerLine(item, theme));
      }
    });
  } else if (Array.isArray(payload.actions) && payload.actions.length > 0) {
    for (const action of payload.actions) {
      lines.push(`  - ${action}`);
    }
  } else {
    lines.push(`  ${theme.muted('· 无新增写盘动作')}`);
  }

  const summaryRows = buildInitSummaryRows(payload, ledger, theme);

  lines.push('');
  lines.push(...renderSummaryPanel({ title: '初始化总览', rows: summaryRows, theme, maxBoxWidth }));
  lines.push(...renderWarningsAndHints({
    warnings: payload.warnings || [],
    hints: payload.hints || [],
    nextSteps: payload.nextSteps || [],
    quiet,
    theme,
  }));

  return lines.join('\n');
}

/**
 * 渲染 `aiaudit install --global` 的人类可读终端输出。
 */
function formatInstallGlobalText(payload, opts = {}) {
  const theme = resolveTheme(opts);
  const maxBoxWidth = resolveMaxBoxWidth(opts);
  const maxInner = Math.max(36, maxBoxWidth - 4);
  const quiet = Boolean(opts.quiet);
  const version = payload.version || opts.version || '';
  const versionTag = version ? ` v${version}` : '';
  const ledger = Array.isArray(payload.ledger) ? payload.ledger : [];
  const missingEditors = Array.isArray(payload.missingEditors) ? payload.missingEditors : [];
  const lines = [];

  lines.push(...renderHeaderBox({
    title: `OpenFSN AIAudit${versionTag} · AI Engineering Governance Engine`,
    subtitle: 'install --global · 全局单文件、系统模板库与编辑器技能安装',
    metaLines: [
      formatMetaPathLine('目标：', payload.installedPath, maxInner, theme),
      formatMetaPathLine('模板：', payload.storeRoot, maxInner, theme),
    ],
    theme,
    maxBoxWidth,
  }));

  lines.push('');
  lines.push(theme.bold('执行动作：'));

  const binaryItems = ledger.filter((item) => item.phase === 'binary');
  const pathItems = ledger.filter((item) => item.phase === 'path');
  const templateItems = ledger.filter((item) => item.phase === 'templates');
  const skillItems = ledger.filter((item) => item.phase === 'skills');

  // [1/4] 可执行文件安装
  lines.push('');
  lines.push(renderPhaseHeader(1, 4, '可执行文件安装', theme));
  if (binaryItems.length > 0) {
    for (const item of binaryItems) lines.push(renderLedgerLine(item, theme));
  } else {
    lines.push(renderLedgerLine({
      status: payload.copied ? 'write' : 'skip',
      target: payload.installedPath || '',
      detail: payload.copied ? '已安装全局可执行文件' : '源与目标相同，跳过复制',
    }, theme));
  }

  // [2/4] 用户 PATH 绑定
  lines.push('');
  lines.push(renderPhaseHeader(2, 4, '用户 PATH 绑定', theme));
  if (pathItems.length > 0) {
    for (const item of pathItems) lines.push(renderLedgerLine(item, theme));
  } else {
    lines.push(renderLedgerLine({
      status: payload.pathUpdated ? 'update' : payload.pathMethod === 'manual' ? 'keep' : 'skip',
      target: payload.binDir || '',
      detail: payload.pathUpdated
        ? '已置顶写入用户 PATH（重开终端生效）'
        : payload.pathMethod === 'manual'
          ? 'Linux 未修改 PATH，请手动加入'
          : '已在用户 PATH 首位，跳过',
    }, theme));
  }

  // [3/4] 系统模板库入库
  const tplCount = Number.isFinite(payload.templatesInstalled) ? payload.templatesInstalled : 0;
  lines.push('');
  lines.push(renderPhaseHeader(3, 4, `系统模板库入库（${tplCount} 项）`, theme));
  if (templateItems.length > 0) {
    if (quiet) {
      const counts = countLedgerStatuses(templateItems);
      lines.push(`  ${theme.muted(`模板库已同步（${formatStatusCountsText(counts)}）`)}`);
    } else {
      for (const item of templateItems) lines.push(renderLedgerLine(item, theme));
    }
  } else {
    lines.push(`  ${theme.badge('write')}  ${theme.path(payload.storeRoot || '')}  ${theme.muted(`— 已入库 ${tplCount} 个系统模板`)}`);
  }

  // [4/4] 多编辑器出厂技能分发
  lines.push('');
  lines.push(renderPhaseHeader(4, 4, '多编辑器出厂技能分发', theme));
  lines.push(...renderSkillsLedgerLines(skillItems, { quiet, theme }));

  const summaryRows = buildInstallGlobalSummaryRows(payload, ledger, versionTag, theme);

  lines.push('');
  lines.push(...renderSummaryPanel({ title: '安装总览', rows: summaryRows, theme, maxBoxWidth }));
  lines.push(...renderWarningsAndHints({
    warnings: payload.warnings || [],
    hints: [],
    nextSteps: [],
    quiet,
    theme,
  }));

  return lines.join('\n');
}

function getEditorLabelFromTarget(target) {
  if (!target) return '';
  const dir = String(target.dir || '').replace(/\\/g, '/');
  return EDITOR_DIR_LABELS[dir] || dir;
}

/**
 * 渲染 `aiaudit doctor` 的人类可读终端输出。
 */
function formatDoctorText(payload, opts = {}) {
  const theme = resolveTheme(opts);
  const maxBoxWidth = resolveMaxBoxWidth(opts);
  const maxInner = Math.max(36, maxBoxWidth - 4);
  const quiet = Boolean(opts.quiet);
  const snapshot = payload.engineSnapshot || {};
  const version = payload.version || snapshot.engineVersion || snapshot.version || opts.version || '';
  const versionTag = version ? ` v${version}` : '';
  const issues = Array.isArray(payload.issues) ? payload.issues : [];
  const hints = Array.isArray(payload.hints) ? payload.hints : [];
  const lines = [];

  lines.push(...renderHeaderBox({
    title: `OpenFSN AIAudit${versionTag} · AI Engineering Governance Engine`,
    subtitle: 'doctor · 只读环境健康与治理基线自检',
    metaLines: [
      formatMetaPathLine('仓库：', payload.paths?.repoRoot, maxInner, theme),
      formatMetaPathLine('配置：', payload.paths?.configPath, maxInner, theme),
    ],
    theme,
    maxBoxWidth,
  }));

  // 1. 引擎与完整性快照
  const integrityLevel = payload.systemIntegrity?.level || 'unknown';
  const isPackaged = snapshot.engineMode === 'pkg' || snapshot.packaged === true;
  const modeText = isPackaged ? '单文件二进制 (pkg)' : '源码开发模式 (node)';
  const shimShadow = payload.cliResolution?.npmShimShadow === true;
  lines.push('');
  lines.push(renderPhaseHeader(1, 4, '引擎快照与完整性状态', theme));
  lines.push(`  ${theme.badge(issues.length === 0 ? 'pass' : 'warn')}  版本 ${theme.bold(version || 'unknown')} · 运行形态 ${modeText} · 完整性 ${theme.accent(integrityLevel)}`);
  if (shimShadow) {
    lines.push(`  ${theme.badge('warn')}  ${theme.yellow('检测到 PATH 中 npm shim 优先于 aiaudit.exe 解析')}`);
  } else {
    lines.push(`  ${theme.badge('pass')}  ${theme.muted('CLI 路径解析正常（无 npm shim 遮蔽）')}`);
  }

  // 2. 宿主配置与 Git 门禁状态
  const gates = payload.gates || null;
  const paths = payload.paths || null;
  lines.push('');
  lines.push(renderPhaseHeader(2, 4, '宿主治理与 Git 提交门禁', theme));
  if (paths && paths.repoRoot) {
    lines.push(`  ${theme.muted('repoRoot:')} ${theme.path(paths.repoRoot)}`);
    if (!quiet && paths.configPath) {
      lines.push(`  ${theme.muted('configPath:')} ${theme.path(paths.configPath)}`);
    }
  }
  if (gates) {
    const gateBadge = gates.installed ? 'pass' : gates.hooksPathTakenOver ? 'warn' : 'skip';
    const gateDetail = gates.installed
      ? 'pre-commit 与 commit-msg 均已生效'
      : gates.hooksPathTakenOver
        ? `core.hooksPath 已被接管（${gates.hooksPath || ''}）`
        : '门禁钩子未安装（运行 aiaudit gate install 启用）';
    lines.push(`  ${theme.badge(gateBadge)}  Git 门禁  ${theme.muted('—')} ${gateDetail}`);
  } else {
    lines.push(`  ${theme.badge('fail')}  ${theme.red('无法读取 Git 门禁状态')}`);
  }

  // 3. 项目与全局提示词诊断（严禁输出正文内容）
  const ep = payload.editorPrompts || null;
  lines.push('');
  lines.push(renderPhaseHeader(3, 4, '项目与全局提示词诊断', theme));
  if (ep && ep.project) {
    const proj = ep.project;
    const projBadge = proj.status === 'blocked' ? 'blocked' : proj.valid === true ? 'pass' : proj.status === 'missing' ? 'warn' : 'keep';
    const projDetail = proj.status === 'missing'
      ? '项目提示词缺失（运行 aiaudit init 播种）'
      : proj.valid === true
        ? `受管合规（${proj.template || 'ProjectPromptV1'}）`
        : proj.status === 'blocked'
          ? '不可安全读取'
          : `已存在但需核对（${(proj.issues || []).join('、') || '格式待确认'}）`;
    lines.push(`  ${theme.badge(projBadge)}  ${theme.path(proj.file || 'AGENTS.md')}  ${theme.muted('—')} ${projDetail}`);
    const globals = Array.isArray(ep.globals) ? ep.globals : [];
    const entries = Array.isArray(ep.entries) ? ep.entries : [];
    if (!quiet) {
      for (const entry of entries) {
        const badge = entry.status === 'blocked' ? 'blocked' : entry.valid === true ? 'pass' : 'keep';
        lines.push(`  ${theme.badge(badge)}  ${theme.path(entry.file)}  ${theme.muted(`— 原生覆盖 (${entry.editor}/${entry.mode || 'native'})`)}`);
      }
      for (const item of globals) {
        const badge = item.status === 'blocked' ? 'blocked' : item.valid === true ? 'pass' : item.status === 'missing' ? 'warn' : 'keep';
        const statusDesc = item.status === 'blocked'
          ? '不可安全读写'
          : item.status === 'missing'
            ? '缺失'
            : item.valid === true
              ? '结构合规'
              : `已保留（建议核对：${(item.issues || []).slice(0, 3).join('、') || '章节格式'}）`;
        lines.push(`  ${theme.badge(badge)}  ${theme.path(item.file)}  ${theme.muted(`— 全局 (${item.editor}) ${statusDesc}`)}`);
      }
    } else if (globals.length > 0 || entries.length > 0) {
      lines.push(`  ${theme.muted(`· 已检出 ${entries.length} 个项目覆盖入口与 ${globals.length} 个全局提示词（移除 --quiet 查看明细）`)}`);
    }
  } else {
    lines.push(`  ${theme.muted('· 无提示词诊断信息')}`);
  }

  // 4. 多编辑器技能覆盖矩阵
  const skillsDoctor = payload.skillsDoctor || null;
  const missingEditorLabels = [];
  lines.push('');
  lines.push(renderPhaseHeader(4, 4, '多编辑器技能覆盖矩阵', theme));
  if (skillsDoctor && Array.isArray(skillsDoctor.targets)) {
    const totalSlugs = Array.isArray(skillsDoctor.source?.slugs) ? skillsDoctor.source.slugs.length : 0;
    // 只要技能目录存在、或编辑器根目录已存在（例如已装编辑器尚缺 skills/ 子目录）、或自定义目录，均如实展示在矩阵中。
    const presentTargets = skillsDoctor.targets.filter((t) => t.exists || t.rootExists === true);
    if (Array.isArray(skillsDoctor.missingEditors)) {
      for (const label of skillsDoctor.missingEditors) {
        if (label && !missingEditorLabels.includes(label)) missingEditorLabels.push(label);
      }
    } else {
      const absentTargets = skillsDoctor.targets.filter((t) => !t.exists && t.rootExists !== true);
      for (const absent of absentTargets) {
        const label = absent.editorLabel || getEditorLabelFromTarget(absent);
        if (label && !missingEditorLabels.includes(label)) missingEditorLabels.push(label);
      }
    }
    if (presentTargets.length === 0) {
      lines.push(`  ${theme.badge('skip')}  ${theme.muted('当前未检测到已安装的编辑器技能目录')}`);
    } else if (quiet) {
      const totalCurrent = presentTargets.reduce((sum, t) => sum + (t.current?.length || 0), 0);
      const totalDiff = presentTargets.reduce((sum, t) => sum + (t.different?.length || 0), 0);
      const totalMissing = presentTargets.reduce((sum, t) => sum + (t.missing?.length || 0), 0);
      lines.push(`  ${theme.muted(`已检测 ${presentTargets.length} 个目录 · 一致 ${totalCurrent} · 差异 ${totalDiff} · 缺失 ${totalMissing}（移除 --quiet 查看矩阵）`)}`);
    } else {
      for (const target of presentTargets) {
        const installed = target.installed?.length || 0;
        const current = target.current?.length || 0;
        const different = target.different?.length || 0;
        const missing = target.missing?.length || 0;
        const rootUnsafe = target.rootSafe === false;
        const problemCount = (target.unreadable?.length || 0) + (target.linked?.length || 0) + (rootUnsafe ? 1 : 0);
        const badge = problemCount > 0 ? 'blocked' : missing > 0 ? 'warn' : different > 0 ? 'keep' : 'pass';
        const label = target.editorLabel || getEditorLabelFromTarget(target);
        const extras = [];
        if (rootUnsafe) extras.push('根目录不可安全访问');
        else if (!target.exists) extras.push('缺 skills 子目录');
        if (target.unreadable?.length) extras.push(`不可读 ${target.unreadable.length}`);
        if (target.linked?.length) extras.push(`链接跳过 ${target.linked.length}`);
        const detail = `已装 ${installed}/${totalSlugs} · 最新 ${current} · 差异 ${different} · 缺失 ${missing}${extras.length ? ` · ${extras.join(' · ')}` : ''}`;
        lines.push(`  ${theme.badge(badge)}  ${theme.path(target.dir)} ${theme.muted(`(${label})`)}  ${theme.muted('—')} ${detail}`);
      }
    }
    if (missingEditorLabels.length > 0) {
      lines.push(`  ${theme.muted(`未检测编辑器（未建目录）：${missingEditorLabels.join('、')}`)}`);
    }
  } else {
    lines.push(`  ${theme.muted('· 无技能诊断信息')}`);
  }

  // 总结面板
  const ok = payload.ok !== false && issues.length === 0;
  const durationText = formatDurationSeconds(payload.durationMs);
  const verdict = ok
    ? theme.ok(`✓ 诊断通过（环境与宿主治理基线就绪）`)
    : theme.fail(`✖ 诊断未通过（发现 ${issues.length} 个阻塞问题）`);
  const summaryRows = [
    `${verdict}${durationText ? ` · 耗时 ${durationText}` : ''}`,
    `提示数：${hints.length} · 完整性：${integrityLevel}`,
  ];
  lines.push('');
  lines.push(...renderSummaryPanel({ title: '诊断总览', rows: summaryRows, theme, maxBoxWidth }));

  if (issues.length > 0) {
    lines.push('');
    lines.push(theme.brightRed(`阻塞问题（${issues.length}）：`));
    for (const issue of issues) {
      lines.push(`  ${theme.fail('✖')} ${issue}`);
    }
  }

  if (hints.length > 0) {
    lines.push('');
    if (quiet) {
      // --quiet 时仅输出缺失/错误相关的高优先级提示，其余折叠。
      const criticalHints = hints.filter((h) => /缺失|未初始化|不可用|失败|遮蔽|npm shim/.test(String(h)));
      if (criticalHints.length > 0) {
        lines.push(theme.brightYellow(`关键提示（${criticalHints.length}/${hints.length}）：`));
        for (const hint of criticalHints) {
          lines.push(`  ${theme.warn('⚠')} ${hint}`);
        }
      } else {
        lines.push(theme.muted(`提示：${hints.length} 条（移除 --quiet 查看完整提示）`));
      }
    } else {
      lines.push(theme.bold(`诊断提示（${hints.length}）：`));
      for (const hint of hints) {
        lines.push(`  ${theme.accent('·')} ${hint}`);
      }
    }
  }

  return lines.join('\n');
}

const { createStreamPresenterFactories } = require('./CliStreamPresenter.js');

const {
  createInitStreamPresenter,
  createInstallGlobalStreamPresenter,
} = createStreamPresenterFactories({
  resolveTheme,
  resolveMaxBoxWidth,
  renderHeaderBox,
  renderPhaseHeader,
  renderLedgerLine,
  countLedgerStatuses,
  formatStatusCountsText,
  formatSkillGroupLabel,
  formatMetaPathLine,
  buildInitEmptyHookLine,
  buildInitSummaryRows,
  buildInstallGlobalSummaryRows,
  renderSummaryPanel,
  renderWarningsAndHints,
});

module.exports = {
  EDITOR_DIR_LABELS,
  shouldUseColor,
  stripAnsi,
  displayWidth,
  createAnsiTheme,
  formatInitText,
  formatInstallGlobalText,
  formatDoctorText,
  createInitStreamPresenter,
  createInstallGlobalStreamPresenter,
};
