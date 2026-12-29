// @aiep cli-visual-presentation-and-action-ledger-plan#feature/presenter
// @aiep cli-visual-presentation-and-action-ledger-plan#feature/ledger
/**
 * 初始化与全局安装实时流式终端呈现器。
 * 职责：复用 CliPresenter 视觉原语，在 init / install --global 执行过程中
 * 边执行边同步输出阶段头、逐条台账与分组统计，结束时输出总览面板与提示。
 */

/**
 * 创建通用流式台账渲染器：每完成一个阶段或文件操作即同步写入 stream。
 */
function createLedgerStreamPresenter(primitives, {
  opts = {},
  buildHeader,
  summaryTitle,
  buildSummaryRows,
  includeHintsAndNextSteps = false,
}) {
  const {
    resolveTheme,
    resolveMaxBoxWidth,
    renderHeaderBox,
    renderPhaseHeader,
    renderLedgerLine,
    countLedgerStatuses,
    formatStatusCountsText,
    formatSkillGroupLabel,
    buildInitEmptyHookLine,
    renderSummaryPanel,
    renderWarningsAndHints,
  } = primitives;

  const stream = opts.stream || process.stdout;
  const theme = resolveTheme({ ...opts, stream });
  const maxBoxWidth = resolveMaxBoxWidth({ ...opts, stream });
  const maxInner = Math.max(36, maxBoxWidth - 4);
  const quiet = Boolean(opts.quiet);
  const writeLine = (line) => { stream.write(`${line}\n`); };
  const writeLines = (lines) => { for (const line of lines) writeLine(line); };

  let started = false;
  let finished = false;
  let currentPhase = null;
  let currentSkillGroup = null;
  const allEntries = [];

  function inferPhaseKind(title, explicitKind) {
    if (explicitKind) return explicitKind;
    const text = String(title || '');
    if (text.includes('技能')) return 'skills';
    if (text.includes('模板库')) return 'templates';
    if (text.includes('钩子')) return 'hooks';
    return 'standard';
  }

  function flushSkillGroup() {
    if (!currentSkillGroup || currentSkillGroup.entries.length === 0) {
      currentSkillGroup = null;
      return;
    }
    const counts = countLedgerStatuses(currentSkillGroup.entries);
    const label = formatSkillGroupLabel(currentSkillGroup.key);
    writeLine(`  ${theme.accent('▸')} ${theme.bold(label)}  ${theme.muted(`[${formatStatusCountsText(counts)}]`)}`);
    writeBlockedEntries(currentSkillGroup.entries, '    ');
    currentSkillGroup = null;
  }

  function writeBlockedEntries(entries, indent = '  ') {
    for (const item of entries.filter((entry) => entry.status === 'blocked')) {
      writeLine(renderLedgerLine(item, theme, indent));
    }
  }

  function flushCurrentPhase(payload = null) {
    if (!currentPhase) return;
    const phase = currentPhase;
    currentPhase = null;
    if (phase.kind === 'skills') {
      if (phase.entries.length === 0) {
        writeLine(`  ${theme.badge('skip')}  ${theme.muted('未检测到已安装的编辑器目录，跳过出厂技能分发')}`);
      } else if (quiet && currentSkillGroup) {
        flushSkillGroup();
      }
      currentSkillGroup = null;
      return;
    }
    if (phase.kind === 'templates') {
      if (phase.entries.length === 0) {
        writeLine(`  ${theme.badge('skip')}  ${theme.muted('无变更')}`);
      } else if (quiet) {
        const counts = countLedgerStatuses(phase.entries);
        writeLine(`  ${theme.muted(`模板库已同步（${formatStatusCountsText(counts)}）`)}`);
        writeBlockedEntries(phase.entries);
      }
      return;
    }
    if (phase.kind === 'hooks') {
      if (phase.entries.length === 0) {
        writeLine(buildInitEmptyHookLine(payload?.gates, theme));
      } else if (quiet) {
        const counts = countLedgerStatuses(phase.entries);
        writeLine(`  ${theme.muted(formatStatusCountsText(counts, { includeHooks: true }))}`);
        writeBlockedEntries(phase.entries);
      }
      return;
    }
    if (phase.entries.length === 0) {
      writeLine(`  ${theme.badge('skip')}  ${theme.muted('无变更')}`);
    } else if (phase.kind === 'standard' && quiet) {
      const counts = countLedgerStatuses(phase.entries);
      writeLine(`  ${theme.muted(formatStatusCountsText(counts, { includeHooks: true }))}`);
      writeBlockedEntries(phase.entries);
    }
  }

  return {
    start(meta = {}) {
      if (started) return;
      started = true;
      const header = buildHeader(meta, { opts, theme, maxInner, maxBoxWidth });
      writeLines(renderHeaderBox({ ...header, theme, maxBoxWidth }));
      writeLine('');
      writeLine(theme.bold('执行动作：'));
    },
    phase(index, total, title, phaseOpts = {}) {
      flushCurrentPhase(null);
      currentPhase = {
        index,
        total,
        title,
        kind: inferPhaseKind(title, phaseOpts.kind),
        entries: [],
      };
      currentSkillGroup = null;
      writeLine('');
      writeLine(renderPhaseHeader(index, total, title, theme));
    },
    entry(item) {
      if (!item || typeof item !== 'object') return;
      allEntries.push(item);
      if (!currentPhase) {
        writeLine(renderLedgerLine(item, theme));
        return;
      }
      currentPhase.entries.push(item);
      if (currentPhase.kind === 'skills') {
        const groupKey = item.group || 'default';
        if (quiet) {
          if (currentSkillGroup && currentSkillGroup.key !== groupKey) {
            flushSkillGroup();
          }
          if (!currentSkillGroup || currentSkillGroup.key !== groupKey) {
            currentSkillGroup = { key: groupKey, entries: [] };
          }
          currentSkillGroup.entries.push(item);
          return;
        }
        if (!currentSkillGroup || currentSkillGroup.key !== groupKey) {
          currentSkillGroup = { key: groupKey, entries: [] };
          writeLine(`  ${theme.accent('▸')} ${theme.bold(formatSkillGroupLabel(groupKey))}`);
        }
        currentSkillGroup.entries.push(item);
        writeLine(renderLedgerLine(item, theme, '    '));
        return;
      }
      if (currentPhase.kind === 'direct' || !quiet) {
        writeLine(renderLedgerLine(item, theme));
      }
    },
    finish(payload = {}) {
      if (finished) return;
      finished = true;
      flushCurrentPhase(payload);
      const effectiveLedger = Array.isArray(payload.ledger) ? payload.ledger : allEntries;
      const summaryRows = buildSummaryRows(payload, effectiveLedger, theme);
      writeLine('');
      writeLines(renderSummaryPanel({ title: summaryTitle, rows: summaryRows, theme, maxBoxWidth }));
      writeLines(renderWarningsAndHints({
        warnings: payload.warnings || [],
        hints: includeHintsAndNextSteps ? (payload.hints || []) : [],
        nextSteps: includeHintsAndNextSteps ? (payload.nextSteps || []) : [],
        quiet,
        theme,
      }));
    },
  };
}

/**
 * 工厂函数：绑定 CliPresenter 共享原语，生成 init 与 install --global 的流式呈现器构造器。
 */
function createStreamPresenterFactories(primitives) {
  const {
    formatMetaPathLine,
    buildInitSummaryRows,
    buildInstallGlobalSummaryRows,
  } = primitives;

  function createInitStreamPresenter(opts = {}) {
    return createLedgerStreamPresenter(primitives, {
      opts,
      summaryTitle: '初始化总览',
      includeHintsAndNextSteps: true,
      buildHeader(meta, { opts: baseOpts, theme, maxInner }) {
        const version = meta.version || baseOpts.version || '';
        const versionTag = version ? ` v${version}` : '';
        return {
          title: `OpenFSN AIAudit${versionTag} · AI Engineering Governance Engine`,
          subtitle: 'init · 宿主治理工作区初始化与文件操作台账',
          metaLines: [
            formatMetaPathLine('仓库：', meta.repoRoot || baseOpts.repoRoot, maxInner, theme),
            formatMetaPathLine('治理：', meta.hostRoot || baseOpts.hostRoot, maxInner, theme),
          ],
        };
      },
      buildSummaryRows(payload, ledger, theme) {
        return buildInitSummaryRows(payload, ledger, theme);
      },
    });
  }

  function createInstallGlobalStreamPresenter(opts = {}) {
    return createLedgerStreamPresenter(primitives, {
      opts,
      summaryTitle: '安装总览',
      includeHintsAndNextSteps: false,
      buildHeader(meta, { opts: baseOpts, theme, maxInner }) {
        const version = meta.version || baseOpts.version || '';
        const versionTag = version ? ` v${version}` : '';
        return {
          title: `OpenFSN AIAudit${versionTag} · AI Engineering Governance Engine`,
          subtitle: 'install --global · 全局单文件、系统模板库与编辑器技能安装',
          metaLines: [
            formatMetaPathLine('目标：', meta.installedPath || baseOpts.installedPath, maxInner, theme),
            formatMetaPathLine('模板：', meta.storeRoot || baseOpts.storeRoot, maxInner, theme),
          ],
        };
      },
      buildSummaryRows(payload, ledger, theme) {
        const version = payload.version || opts.version || '';
        const versionTag = version ? ` v${version}` : '';
        return buildInstallGlobalSummaryRows(payload, ledger, versionTag, theme);
      },
    });
  }

  return {
    createInitStreamPresenter,
    createInstallGlobalStreamPresenter,
  };
}

module.exports = {
  createStreamPresenterFactories,
};
