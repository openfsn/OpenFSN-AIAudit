// @aiep aiep-implementation-plan#feature/trial-markdown-links
/**
 * OFSL-FILE: Scripts/AuditScript/Audit/Rules/P1Rules.js
 * MODULE: repo-tooling
 * IDL: N/A
 * LAYER: audit-rules
 * OFSL-LEGAL-ANCHOR:
 *
 * P1 quality rules: Markdown structure, local links, terminology, DSL/IDL hint, package notes.
 *
 * @module
 */

const fs = require('fs');
const path = require('path');
const { failure, info, warning } = require('../RuleRunner.js');
const { isMarkdown, normalizePath, safeReadFile } = require('../FileUtils.js');

function checkMarkdownHeadingStructure(context) {
  const cfg = context.config.markdownHeadingStructure;
  if (!cfg?.enabled) return null;

  const prefixes = cfg.pathPrefixes || [];
  const maxJump = typeof cfg.maxLevelJump === 'number' ? cfg.maxLevelJump : 1;
  const results = [];

  for (const file of context.filePaths) {
    if (!isMarkdown(file)) continue;
    if (!prefixes.some((p) => file.startsWith(p))) continue;

    const headings = context.getMarkdownHeadings(file);
    if (headings.length === 0) continue;

    const h1 = headings.filter((h) => h.level === 1);
    if (h1.length > 1) {
      results.push(
        resultP1(context, cfg, {
          id: 'doc.heading.multiple-h1',
          level: 'warning',
          message: `文档 ${file} 存在多个一级标题（#），建议只保留一个主标题。`,
          files: [file],
          suggestion: '合并或降级多余的一级标题，保持单一文档主题入口。',
          tags: ['docs', 'markdown'],
        }),
      );
    }

    let prev = headings[0].level;
    for (let i = 1; i < headings.length; i += 1) {
      const level = headings[i].level;
      if (level - prev > maxJump) {
        results.push(
          resultP1(context, cfg, {
            id: 'doc.heading.level-skip',
            level: 'warning',
            message: `文档 ${file} 标题层级跳变（约 ${prev} 级后直接出现 ${level} 级），可能影响目录结构可读性。`,
            files: [file],
            suggestion: '在缺失层级补充中间标题，或调整标题级别避免跨级跳变。',
            tags: ['docs', 'markdown'],
          }),
        );
        break;
      }
      prev = level;
    }
  }

  if (results.length === 0) return null;
  return results;
}

function checkMarkdownLocalLinks(context) {
  const cfg = context.config.markdownLocalLinks;
  if (!cfg?.enabled) return null;

  const prefixes = cfg.pathPrefixes || [];
  const strictPrefixes = cfg.strictMarkdownDocPrefixes || [];
  const validateFragments = cfg.validateBracketHeadingFragments === true;
  const detectCycles = cfg.detectMarkdownLinkCycles === true;
  const cycleScanRoots = Array.isArray(cfg.linkCycleScanRoots) && cfg.linkCycleScanRoots.length > 0
    ? cfg.linkCycleScanRoots
    : strictPrefixes;
  const looseLevel = cfg.level || 'warning';
  const strictLevel = cfg.strictViolationLevel || 'failure';

  const ignoreRes = (cfg.ignorePatterns || []).map((p) => (p instanceof RegExp ? p : new RegExp(p, 'i')));
  const linkRe = /!?\[[^\]]*]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
  const results = [];
  const missing = [];
  const fragmentMismatch = [];
  const maxBytes = context.config.maxReadableBytes || (1024 * 1024);

  /** 试验田 strict 前缀下全文扫描；其余仍仅限 Git 变更集（pathPrefixes 过滤）。 */
  const linkScanFiles = new Set();
  for (const file of context.filePaths) {
    if (!isMarkdown(file)) continue;
    if (!prefixes.some((p) => file.startsWith(p))) continue;
    linkScanFiles.add(file);
  }
  if (strictPrefixes.length > 0) {
    for (const rootRelRaw of strictPrefixes) {
      const rootRel = normalizeRepoRelativeSlashes(rootRelRaw).replace(/\/+$/, '');
      const absDir = path.join(context.root, rootRel);
      if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) continue;
      const found = [];
      walkMarkdownFilesRecursive(absDir, rootRel, found);
      for (const f of found) linkScanFiles.add(f);
    }
  }

  function pushMissing(sourceFile, rawLink, expectedRel) {
    missing.push({
      file: sourceFile,
      link: rawLink,
      target: expectedRel,
      level: fileStrictViolationLevel(sourceFile, strictPrefixes, strictLevel, looseLevel),
    });
  }

  for (const file of linkScanFiles) {
    const absolute = path.join(context.root, file);
    if (!fs.existsSync(absolute)) continue;

    const content = safeReadFile(absolute, maxBytes);
    if (!content) continue;

    let m;
    linkRe.lastIndex = 0;
    for (;;) {
      m = linkRe.exec(content);
      if (m == null) break;
      const raw = m[1].trim();
      if (!raw || raw === '#') continue;
      if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) continue;
      if (raw.startsWith('//')) continue;
      if (ignoreRes.some((re) => re.test(raw))) continue;

      const hashIdx = raw.indexOf('#');
      const pathPart = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
      const rawFragment = hashIdx >= 0 ? raw.slice(hashIdx + 1) : '';
      const fragment = decodeUriFragment(rawFragment);

      if (!pathPart && fragment && validateFragments && isStrictMarkdownDoc(file, strictPrefixes)) {
        const idsHere = extractBracketCanonicalHeadingIds(content);
        if (idsHere.size > 0 && !idsHere.has(fragment)) {
          fragmentMismatch.push({
            file,
            link: raw,
            fragment,
            level: fileStrictViolationLevel(file, strictPrefixes, strictLevel, looseLevel),
          });
        }
        continue;
      }

      if (!pathPart) continue;

      const resolved = resolveLocalMarkdownTarget(context.root, file, pathPart);
      if (resolved == null) {
        if (isStrictMarkdownDoc(file, strictPrefixes)) {
          pushMissing(file, raw, `(无法解析到仓库内路径) ${pathPart}`);
        }
        continue;
      }

      if (!fs.existsSync(resolved)) {
        pushMissing(file, raw, normalizePath(path.relative(context.root, resolved)));
        continue;
      }

      if (
        fragment
        && validateFragments
        && /\.md$/i.test(resolved)
        && isStrictMarkdownDoc(file, strictPrefixes)
      ) {
        const targetContent = safeReadFile(resolved, maxBytes);
        const idsThere = extractBracketCanonicalHeadingIds(targetContent || '');
        if (idsThere.size > 0 && !idsThere.has(fragment)) {
          fragmentMismatch.push({
            file,
            link: raw,
            fragment,
            level: fileStrictViolationLevel(file, strictPrefixes, strictLevel, looseLevel),
          });
        }
      }
    }
  }

  if (detectCycles && cycleScanRoots.length > 0) {
    const adj = buildMarkdownLinkAdjacency(
      context.root,
      cycleScanRoots,
      maxBytes,
      cfg.excludeReadmeMdFromLinkCycle === true,
    );
    const cycle = findDirectedCycleInAdjacency(adj);
    if (cycle && cycle.length > 0) {
      results.push(
        resultP1(context, cfg, {
          id: 'doc.link.markdown-cycle',
          level: strictLevel,
          message: `检测到 Markdown 本地链接依赖环（${cycleScanRoots.join(', ')}）：${cycle.join(' → ')}`,
          files: cycle.map((p) => p).slice(0, Math.min(cycle.length, 12)),
          suggestion: '改为 hub-and-spoke：子文档只指向 hub 或协议 SSOT，避免文档间互链成环。',
          tags: ['docs', 'link', 'dependency'],
        }),
      );
    }
  }

  if (missing.length > 0) {
    const byLevel = { failure: [], warning: [] };
    for (const item of missing) {
      const lv = item.level === 'failure' ? 'failure' : 'warning';
      byLevel[lv].push(item);
    }
    for (const lv of ['failure', 'warning']) {
      const arr = byLevel[lv];
      if (arr.length === 0) continue;
      const sample = arr
        .slice(0, 8)
        .map((item) => `${item.file} -> ${item.link}（期望：${item.target}）`)
        .join('；');
      const more = arr.length > 8 ? ` 等共 ${arr.length} 处` : '';
      results.push(
        resultP1(context, cfg, {
          id: 'doc.link.local-broken',
          level: lv,
          message: `检测到可能失效的本地 Markdown 链接：${sample}${more}`,
          files: [...new Set(arr.map((i) => i.file))],
          suggestion: '修正相对路径、补全被引用文件，或将链接改为权威 URL。',
          tags: ['docs', 'link'],
        }),
      );
    }
  }

  if (fragmentMismatch.length > 0) {
    const byLevel = { failure: [], warning: [] };
    for (const item of fragmentMismatch) {
      const lv = item.level === 'failure' ? 'failure' : 'warning';
      byLevel[lv].push(item);
    }
    for (const lv of ['failure', 'warning']) {
      const arr = byLevel[lv];
      if (arr.length === 0) continue;
      const sample = arr
        .slice(0, 8)
        .map((item) => `${item.file} -> ${item.link}（fragment「${item.fragment}」与附录形标题左段 id 不匹配）`)
        .join('；');
      const more = arr.length > 8 ? ` 等共 ${arr.length} 处` : '';
      results.push(
        resultP1(context, cfg, {
          id: 'doc.link.fragment-heading-mismatch',
          level: lv,
          message: `本地链接 #fragment 无法对齐目标文档的附录形标题 id：${sample}${more}`,
          suggestion: '使用 path.md#headingId，其中 headingId 须等于目标文档某标题「## id […]」左段 id（与 HTML 锚点同一稳定标识）。',
          tags: ['docs', 'link'],
        }),
      );
    }
  }

  if (results.length > 0) return results;
  return null;
}

function checkDocumentTerminology(context) {
  const list = context.config.documentTerminology;
  if (!Array.isArray(list) || list.length === 0) return null;

  const prefixes = (context.config.documentTerminologyPathPrefixes
    && context.config.documentTerminologyPathPrefixes.length > 0)
    ? context.config.documentTerminologyPathPrefixes
    : [];
  const hits = [];

  for (const file of context.filePaths) {
    if (!isMarkdown(file)) continue;
    if (!prefixes.some((p) => file.startsWith(p))) continue;
    const absolute = path.join(context.root, file);
    if (!fs.existsSync(absolute)) continue;
    const content = safeReadFile(absolute, context.config.maxReadableBytes);
    if (!content) continue;

    for (const rule of list) {
      if (!rule?.pattern) continue;
      const re = rule.pattern instanceof RegExp
        ? rule.pattern
        : new RegExp(rule.pattern, 'g');
      if (re.test(content)) {
        hits.push({ file, message: rule.message || '术语/表述不符合项目约定' });
        re.lastIndex = 0;
        break;
      }
    }
  }

  if (hits.length === 0) return null;

  return hits.map((h) =>
    resultP1(
      context,
      { level: 'warning' },
      {
        id: 'doc.terminology',
        level: 'warning',
        message: `${h.message}：${h.file}`,
        files: [h.file],
        suggestion: `按 ${context.config.sources?.coding || '项目文档'} 与项目命名约定调整用语。`,
        tags: ['docs', 'terminology'],
      },
    ),
  );
}

function checkDslIdlLinkage(context) {
  const cfg = context.config.dslIdlLinkage;
  if (!cfg?.enabled) return null;

  if (!cfg.dslPathPattern || !cfg.idlPathPattern) {
    return info({
      id: 'chain.dsl-idl-skip-unconfigured',
      level: 'info',
      message: 'dslIdlLinkage 已启用但未配置 dslPathPattern/idlPathPattern，已跳过检查。',
      files: [],
      source: source(context),
      suggestion: '请在审计配置中设置 dslIdlLinkage.dslPathPattern 与 dslIdlLinkage.idlPathPattern。',
      tags: ['dsl', 'idl', 'config'],
    });
  }

  const dslRe = toRegExp(cfg.dslPathPattern);
  const idlRe = toRegExp(cfg.idlPathPattern);

  const hasDsl = context.filePaths.some((f) => dslRe.test(f));
  const hasIdl = context.filePaths.some((f) => idlRe.test(f));

  if (hasDsl && hasIdl) return null;
  if (!hasDsl && !hasIdl) return null;

  if (hasDsl && !hasIdl) {
    return resultP1(context, cfg, {
      id: 'chain.dsl-idl-missing-idl',
      level: 'warning',
      message: '本次变更包含 DSL 契约，但未同时出现配置要求的 IDL/生成物相关变更，请确认已发射并提交对应产物。',
      files: context.filePaths.filter((f) => dslRe.test(f)),
      suggestion: '运行宿主项目配置的 DSL 到 IDL 生成流程后，将配置要求的 IDL/生成物变更一并纳入提交。',
      tags: ['dsl', 'idl'],
    });
  }

  if (!hasDsl && hasIdl) {
    return info({
      id: 'chain.idl-without-dsl',
      level: 'info',
      message: '本次变更改动了配置中的 IDL/生成物路径但未改 DSL 契约，若为手工或迁移改动请说明；否则应来自生成流程。',
      files: context.filePaths.filter((f) => idlRe.test(f)),
      source: source(context),
      suggestion: '确认是否由 DSL 编译链生成，避免绕过契约源的长久分叉。',
      tags: ['idl'],
    });
  }

  return null;
}

function checkPackageDependencyNote(context) {
  const cfg = context.config.packageDependencyNote;
  if (!cfg?.enabled) return null;

  const trigger = new Set(cfg.triggerFiles || ['package.json', 'package-lock.json']);
  const touched = context.filePaths.filter((f) => trigger.has(f));
  if (touched.length === 0) return null;

  const docPaths = cfg.companionDocPaths || [];
  const hasDoc = docPaths.length > 0 && docPaths.some((d) => context.filePaths.includes(d));

  if (hasDoc) return null;

  return resultP1(context, cfg, {
    id: 'deps.change-doc-missing',
    level: 'warning',
    message: docPaths.length > 0
      ? `变更包含 ${touched.join(', ')}，但未同时修改${docPaths.join(' 或 ')}。请在 PR/说明中记录新增/升级依赖的用途、许可证与供应链风险。`
      : `变更包含 ${touched.join(', ')}。请在 PR/说明中记录新增/升级依赖的用途、许可证与供应链风险。`,
    files: touched,
    suggestion: docPaths.length > 0
      ? `更新 ${docPaths.join(' 或 ')} 的依赖说明，或在 PR 描述中显式写清并链接到治理要求。`
      : '在宿主项目配置 packageDependencyNote.companionDocPaths，或在 PR 描述中显式写清依赖变更治理要求。',
    tags: ['dependencies', 'supply-chain'],
  });
}

function checkDocumentChecklist(context) {
  const cfg = context.config.documentChecklist;
  if (!cfg?.enabled) return null;

  const targets = normalizeChecklistTargetFields(cfg.targetFields);
  if (targets.length === 0) return null;

  const documentMap = context.documentMap || {};
  const results = [];
  for (const [file, doc] of Object.entries(documentMap)) {
    const templateId = String(doc?.metadata?.template || '').trim();
    if (!templateId) continue;
    for (const target of targets) {
      if (target.templateId && target.templateId !== templateId) continue;
      const section = findDocumentSection(doc, target.sectionId);
      if (!section) continue;
      const progress = countGfmCheckboxes(section.bodyText || '');
      if (progress.total === 0) continue;
      results.push(
        resultP1(context, cfg, {
          id: 'doc.checklist.progress',
          level: cfg.level || 'info',
          message: `${file}#${target.sectionId} 复选框进度：${progress.done}/${progress.total} 已勾。`,
          files: [file],
          suggestion: '复选框仅作过程进度提示，不替代 feature/test/status 真源。',
          tags: ['docs', 'checklist'],
          details: {
            templateId,
            sectionId: target.sectionId,
            checked: progress.done,
            total: progress.total,
          },
        }),
      );
    }
  }

  return results.length > 0 ? results : null;
}

function checkDocumentHierarchy(context) {
  const cfg = context.config.documentHierarchy;
  if (!cfg?.enabled) return null;

  const documentMap = context.documentMap || {};
  const docs = Object.entries(documentMap)
    .filter(([, doc]) => doc && typeof doc === 'object');
  if (docs.length === 0) return null;

  const exemptTemplates = new Set((cfg.exemptTemplates || []).map((item) => String(item || '').trim()).filter(Boolean));
  const level = cfg.level || 'warning';
  const results = [];
  const edges = new Map();
  const docFiles = new Set(docs.map(([file]) => file));

  for (const [file, doc] of docs) {
    const templateId = String(doc?.metadata?.template || '').trim();
    const parentSection = findDocumentSection(doc, 'parent');
    if (!parentSection) {
      if (!exemptTemplates.has(templateId)) {
        results.push(
          resultP1(context, cfg, {
            id: 'doc.hierarchy.parent-missing',
            level,
            message: `${file} 缺少 parent [父级文档] 节。`,
            files: [file],
            suggestion: '为非根受管文档补充单行父级 Markdown 链接；根文档可写“无（根文档）”。',
            tags: ['docs', 'hierarchy'],
          }),
        );
      }
      continue;
    }

    const parent = parseParentSection(parentSection.bodyText || '');
    if (parent.kind === 'root') continue;

    if (parent.kind !== 'link') {
      results.push(
        resultP1(context, cfg, {
          id: 'doc.hierarchy.parent-broken',
          level,
          message: `${file} 的 parent 节未提供可解析的单行 Markdown 链接。`,
          files: [file],
          suggestion: 'parent 节正文写一个指向上级受管 Markdown 的链接，例如 [上级](../plan.md)。',
          tags: ['docs', 'hierarchy'],
        }),
      );
      continue;
    }

    const resolved = resolveLocalMarkdownTarget(context.root, file, parent.href);
    if (resolved == null || !fs.existsSync(resolved) || !/\.md$/i.test(resolved)) {
      results.push(
        resultP1(context, cfg, {
          id: 'doc.hierarchy.parent-broken',
          level,
          message: `${file} 的 parent 链接不可用：${parent.href}`,
          files: [file],
          suggestion: '修正 parent 相对路径，确保目标为仓库内存在的 Markdown 文档。',
          tags: ['docs', 'hierarchy'],
        }),
      );
      continue;
    }

    const targetRel = normalizePath(path.relative(context.root, resolved)).replace(/\\/g, '/');
    edges.set(file, new Set([targetRel]));
    if (!docFiles.has(targetRel)) {
      continue;
    }
  }

  const cycle = findDirectedCycleInAdjacency(edges);
  if (cycle && cycle.length > 0) {
    results.push(
      resultP1(context, cfg, {
        id: 'doc.hierarchy.parent-cycle',
        level,
        message: `检测到 parent 父级链路成环：${cycle.join(' → ')}`,
        files: cycle.slice(0, Math.min(cycle.length, 12)),
        suggestion: 'parent 必须是单向上级关系；移除环路中的其中一条父级声明。',
        tags: ['docs', 'hierarchy'],
      }),
    );
  }

  return results.length > 0 ? results : null;
}

/**
 * @param {object} _context
 * @param {string | RegExp} p
 */
function toRegExp(p) {
  if (p instanceof RegExp) return p;
  return new RegExp(p);
}

function normalizeChecklistTargetFields(targetFields) {
  const raw = Array.isArray(targetFields) ? targetFields : [];
  return raw
    .map((item) => {
      if (typeof item === 'string') {
        const [templateId, sectionId] = item.split(':').map((part) => String(part || '').trim());
        return { templateId, sectionId };
      }
      return {
        templateId: String(item?.templateId || '').trim(),
        sectionId: String(item?.sectionId || '').trim(),
      };
    })
    .filter((item) => item.sectionId);
}

function findDocumentSection(doc, sectionId) {
  const wanted = String(sectionId || '').trim();
  if (!wanted || !Array.isArray(doc?.sections)) return null;
  return doc.sections.find((section) => {
    if (String(section?.id || '').trim() === wanted) return true;
    return extractSectionCanonicalId(section?.title) === wanted;
  }) || null;
}

function extractSectionCanonicalId(title) {
  const text = String(title || '').trim();
  const m = text.match(/^([^\[]+?)\s+\[[^\]]*]\s*$/);
  return m ? m[1].trim() : text;
}

function countGfmCheckboxes(markdown) {
  let done = 0;
  let total = 0;
  const re = /^[ \t]*[-*][ \t]+\[([ xX])\][ \t]+/gm;
  let m;
  for (;;) {
    m = re.exec(String(markdown || ''));
    if (m == null) break;
    total += 1;
    if (String(m[1]).toLowerCase() === 'x') done += 1;
  }
  return { done, total };
}

function parseParentSection(markdown) {
  const lines = String(markdown || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('>'));
  const body = lines.join('\n').trim();
  if (/^无\s*[（(]根文档[）)]$/.test(body)) return { kind: 'root' };
  const linkMatches = [...body.matchAll(/!?\[[^\]]+]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g)];
  if (linkMatches.length !== 1) return { kind: 'invalid' };
  return { kind: 'link', href: linkMatches[0][1].trim() };
}

/**
 * @param {string} root
 * @param {string} fromFile
 * @param {string} pathPart
 */
function safeDecodePathSegment(segment) {
  try {
    return decodeURI(segment);
  } catch {
    return segment;
  }
}

/**
 * 解析 Markdown 内相对/仓根相对链接目标；`pathPart` 不含 fragment，可为 URL 编码。
 * @param {string} root
 * @param {string} fromFile
 * @param {string} pathPart
 * @returns {string | null}
 */
function resolveLocalMarkdownTarget(root, fromFile, pathPart) {
  const noHash = pathPart.split('#')[0].trim();
  if (!noHash) return null;
  const decoded = safeDecodePathSegment(noHash);
  const normRoot = path.resolve(root);
  if (decoded.startsWith('/')) {
    const r = path.join(root, decoded.slice(1).replace(/\\/g, '/'));
    return r.startsWith(normRoot) ? r : null;
  }
  const fromDir = path.dirname(path.join(root, fromFile));
  const relResolved = path.resolve(fromDir, decoded);
  if (relResolved.startsWith(normRoot) && fs.existsSync(relResolved)) {
    return relResolved;
  }
  if (!path.isAbsolute(decoded) && !decoded.startsWith('..')) {
    const fromRoot = path.join(root, decoded.replace(/\\/g, '/'));
    if (fromRoot.startsWith(normRoot) && fs.existsSync(fromRoot)) {
      return fromRoot;
    }
  }
  if (relResolved.startsWith(normRoot)) {
    return relResolved;
  }
  return null;
}

/**
 * 附录形标题：`## id [本地化]` → 收集左段 `id`（与 DocumentGate bracket 标题一致）。
 * @param {string} markdown
 * @returns {Set<string>}
 */
function extractBracketCanonicalHeadingIds(markdown) {
  const ids = new Set();
  const normalized = String(markdown || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  for (const rawLine of normalized.split('\n')) {
    const line = rawLine.trimEnd();
    const hm = line.match(/^\s{0,3}(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/);
    if (!hm) continue;
    let body = hm[2].trimEnd();
    const bm = body.match(/\s+\[([^\]]*)\]\s*$/);
    if (!bm) continue;
    const canonical = body.slice(0, bm.index).trim();
    if (canonical) ids.add(canonical);
  }
  return ids;
}

function normalizeRepoRelativeSlashes(filePath) {
  return String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function fileStrictViolationLevel(sourceFile, strictPrefixes, strictLevel, looseLevel) {
  const fp = normalizeRepoRelativeSlashes(sourceFile);
  const strict = (strictPrefixes || []).some((raw) => {
    const p = normalizeRepoRelativeSlashes(raw).replace(/\/+$/, '');
    return fp === p || fp.startsWith(`${p}/`);
  });
  return strict ? strictLevel : looseLevel;
}

function decodeUriFragment(fragment) {
  const f = String(fragment || '').trim();
  if (!f) return '';
  try {
    return decodeURIComponent(f.replace(/\+/g, '%20'));
  } catch {
    return f;
  }
}

function walkMarkdownFilesRecursive(absDir, relPrefix, acc) {
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  const prefix = relPrefix ? `${relPrefix}/` : '';
  for (const ent of entries) {
    const abs = path.join(absDir, ent.name);
    const rel = `${prefix}${ent.name}`.replace(/\\/g, '/');
    if (ent.isDirectory()) {
      walkMarkdownFilesRecursive(abs, rel, acc);
    } else if (ent.isFile() && /\.md$/i.test(ent.name)) {
      acc.push(rel);
    }
  }
}

/** @param {string} filePath 仓根相对路径 */
function isStrictMarkdownDoc(filePath, strictPrefixes) {
  const fp = normalizeRepoRelativeSlashes(filePath);
  return (strictPrefixes || []).some((raw) => {
    const p = normalizeRepoRelativeSlashes(raw).replace(/\/+$/, '');
    return fp === p || fp.startsWith(`${p}/`);
  });
}

/**
 * 在若干仓根相对目录下建立 Markdown 本地链接有向图（仅两端均在扫描集合内的 .md → .md 边）。
 * @returns {Map<string, Set<string>>}
 */
function buildMarkdownLinkAdjacency(repoRoot, scanRoots, maxReadableBytes, excludeReadmeMdFromCycle) {
  const adj = new Map();
  const nodeSet = new Set();

  for (const rootRelRaw of scanRoots || []) {
    const rootRel = normalizeRepoRelativeSlashes(rootRelRaw).replace(/\/+$/, '');
    const absDir = path.join(repoRoot, rootRel);
    if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) continue;
    const found = [];
    walkMarkdownFilesRecursive(absDir, rootRel, found);
    for (const f of found) {
      if (excludeReadmeMdFromCycle && /(^|\/)README\.md$/i.test(f)) continue;
      nodeSet.add(f);
    }
  }

  for (const node of nodeSet) {
    if (!adj.has(node)) adj.set(node, new Set());
  }

  const linkRe = /!?\[[^\]]*]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;

  for (const fromRel of nodeSet) {
    const absFrom = path.join(repoRoot, fromRel);
    const content = safeReadFile(absFrom, maxReadableBytes);
    if (!content) continue;
    let m;
    linkRe.lastIndex = 0;
    for (;;) {
      m = linkRe.exec(content);
      if (m == null) break;
      const raw = m[1].trim();
      if (!raw || raw === '#' || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) continue;
      const pathPart = raw.split('#')[0];
      if (!pathPart) continue;
      const resolved = resolveLocalMarkdownTarget(repoRoot, fromRel, pathPart);
      if (resolved == null || !fs.existsSync(resolved)) continue;
      if (!/\.md$/i.test(resolved)) continue;
      const toRel = normalizePath(path.relative(repoRoot, resolved)).replace(/\\/g, '/');
      if (nodeSet.has(toRel)) {
        adj.get(fromRel).add(toRel);
      }
    }
  }

  return adj;
}

/** @returns {string[] | null} 环上节点序列（首尾闭合） */
function findDirectedCycleInAdjacency(adj) {
  const GRAY = new Set();
  const BLACK = new Set();

  function dfs(u, stack) {
    if (GRAY.has(u)) {
      const i = stack.lastIndexOf(u);
      return stack.slice(i).concat(u);
    }
    if (BLACK.has(u)) return null;
    GRAY.add(u);
    stack.push(u);
    const outs = adj.get(u);
    if (outs) {
      for (const v of outs) {
        const cyc = dfs(v, stack);
        if (cyc) return cyc;
      }
    }
    stack.pop();
    GRAY.delete(u);
    BLACK.add(u);
    return null;
  }

  for (const n of adj.keys()) {
    if (!BLACK.has(n)) {
      const cyc = dfs(n, []);
      if (cyc) return cyc;
    }
  }
  return null;
}

/**
 * @param {import('../AuditContext.js').AuditContext} context
 */
function source(context) {
  return context.config.sources?.audit || context.config.auditDefaultSource || '';
}

function resultP1(context, cfg, body) {
  const level = body.level || cfg?.level || 'warning';
  const withSource = { ...body, source: source(context) };
  if (level === 'failure') return failure(withSource);
  if (level === 'info') return info(withSource);
  return warning(withSource);
}

module.exports = [
  { name: 'markdown-heading-structure', check: checkMarkdownHeadingStructure },
  { name: 'markdown-local-links', check: checkMarkdownLocalLinks },
  { name: 'document-checklist', check: checkDocumentChecklist },
  { name: 'document-hierarchy', check: checkDocumentHierarchy },
  { name: 'document-terminology', check: checkDocumentTerminology },
  { name: 'dsl-idl-linkage', check: checkDslIdlLinkage },
  { name: 'package-dependency-note', check: checkPackageDependencyNote },
];
