const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { isCodeFile, normalizePath, safeReadFile } = require('../FileUtils.js');
const { git, isExplicitUnbornHeadError, splitNul } = require('../GitUtils.js');
const { failure, warning } = require('../RuleRunner.js');
const { extractCodeAnchors } = require('../DocAnchor/CodeAnnotationParser.js');
const { resolveRuleLevel } = require('../RuleLevelPolicy.js');
const { evaluateAllowlist } = require('../RuleAllowlistPolicy.js');
// @aiep doc-anchor-system-plan#feature/f12

function checkDocAnchorRules(context) {
  const anchorsByFile = context.codeAnchors || {};
  const files = Object.keys(anchorsByFile);
  const managedChangedCodeFiles = getManagedChangedCodeFiles(context);

  const results = [];
  const activeAnchors = [];
  const sharedAnchors = [];
  const itemRefs = new Set();
  const itemFailurePriority = new Map();
  const changedFilesWithoutAnchors = [];

  for (const file of managedChangedCodeFiles) {
    const payload = normalizeAnchorPayload(anchorsByFile[file]);
    if (payload.anchors.length === 0) {
      changedFilesWithoutAnchors.push(file);
    }
  }

  if (getDocAnchorPolicy(context).enforceEachFileHasAnchor && changedFilesWithoutAnchors.length > 0) {
    results.push(failure({
      id: 'code-anchor.missing-anchor-in-changed-file',
      message: `检测到代码变更文件缺少 @aiep 锚点：${changedFilesWithoutAnchors.join(', ')}`,
      files: changedFilesWithoutAnchors,
      source: source(context),
      suggestion: '请在实现附近补充格式为 @aiep <docId>#<role>/<id> 的注解。',
      tags: ['docs', 'code-anchor'],
    }));
  }

  for (const file of files) {
    const payload = normalizeAnchorPayload(anchorsByFile[file]);
    const anchors = payload.anchors;
    const invalidAnnotations = payload.invalidAnnotations;

    for (const invalid of invalidAnnotations) {
      results.push(failure({
        id: 'code-anchor.invalid-annotation',
        message: `${file}:${invalid.line} 的 @aiep 注解格式非法。`,
        files: [file],
        source: source(context),
        suggestion: '请使用格式：@aiep <docId>#<role>/<id>。',
        tags: ['docs', 'code-anchor'],
      }));
    }

    applyUsageRules(context, file, anchors, results);
    for (const anchor of anchors) {
      const key = toItemKey(anchor.docId, anchor.itemId);
      const docRef = resolveDocRef(context, anchor.docId);
      if (!docRef || !docRef.doc) {
        results.push(failure({
          id: 'code-anchor.unknown-doc',
          message: `${file}:${anchor.line} 引用了不存在的文档 id「${anchor.docId}」。`,
          files: [file],
          source: source(context),
          suggestion: '请在受管 Markdown front matter 中声明对应 id，或修正注解 docId。',
          tags: ['docs', 'code-anchor'],
        }));
        continue;
      }

      // Track shared-form anchors (type=shared) for the unilateral-claim check
      if (anchor.type === 'shared') {
        sharedAnchors.push({ file, line: anchor.line, docId: anchor.docId, docRef });
      }

      if (!anchor.itemId) {
        itemRefs.add(anchor.docId);
        continue;
      }

      const features = Array.isArray(docRef.doc.features) ? docRef.doc.features : [];
      const feature = features.find((item) => item.id === anchor.itemId);
      if (!feature) {
        results.push(failure({
          id: 'code-anchor.unknown-item',
          message: `${file}:${anchor.line} 引用的 ${anchor.docId} 中不存在功能项 ${anchor.itemId}。`,
          files: [file, docRef.filePath],
          source: source(context),
          suggestion: '请在文档功能清单中补齐对应 feature 条目，或修正注解 itemId。',
          tags: ['docs', 'code-anchor'],
        }));
        itemRefs.add(anchor.docId);
        continue;
      }

      itemRefs.add(anchor.docId);
      activeAnchors.push({
        file,
        line: anchor.line,
        key,
        docId: anchor.docId,
        itemId: anchor.itemId,
      });
    }
  }

      // §11.3 AIEP-A-04: 检查 aiep-shared 形式锚点的单向声明
  applyUnilateralClaimCheck(context, sharedAnchors, results);

  const changedAnchorKeySet = new Set(activeAnchors.map((item) => item.key));
  const workspaceAnchorKeySet = collectWorkspaceAnchorKeySet(context);
  const regressionKeys = getRegressionKeys(context, workspaceAnchorKeySet);
  for (const key of regressionKeys) {
    const [docId, itemId] = key.split('#');
    if (isItemRuleAllowed(context, 'code-anchor.anchor-regression', key)) {
      results.push(warning({
        id: 'code-anchor.anchor-regression',
        message: `基线存在的锚点 ${key} 在当前工作区全局缺失，已按 ruleAllowlist 记录为 intentional removal。`,
        files: [],
        source: source(context),
        suggestion: '请确认对应功能已由新计划接管，且不是误删锚点。',
        tags: ['docs', 'code-anchor', 'regression', 'allowlist'],
      }));
      itemRefs.add(docId);
      itemFailurePriority.set(key, itemFailureRank('code-anchor.anchor-regression'));
      continue;
    }
    if (!shouldEmitItemFailure(key, 'code-anchor.anchor-regression', 'failure', itemFailurePriority)) {
      continue;
    }
    results.push(failure({
      id: 'code-anchor.anchor-regression',
      message: `基线存在的锚点 ${key} 在当前工作区全局缺失。`,
      files: [],
      source: source(context),
      suggestion: '请恢复对应 @aiep 锚点或更新文档功能项状态。',
      tags: ['docs', 'code-anchor', 'regression'],
    }));
    itemRefs.add(docId);
  }

  const inconsistentKeys = regressionKeys.filter((key) => workspaceAnchorKeySet.has(key));
  if (inconsistentKeys.length > 0) {
    results.push(failure({
      id: 'code-anchor.inconsistent-regression-state',
      message: `检测到不一致状态：以下锚点同时存在于当前工作区且被判定为 regression：${inconsistentKeys.join(', ')}`,
      files: [],
      source: source(context),
      suggestion: '请检查回归比对输入是否包含全部受管代码文件，确保 regression 仅针对全局缺失项。',
      tags: ['docs', 'code-anchor', 'regression'],
    }));
  }

  applyItemCoverageRules(
    context,
    itemRefs,
    workspaceAnchorKeySet,
    changedAnchorKeySet,
    results,
    itemFailurePriority,
  );
  applyCodeDocSyncRules(context, activeAnchors, results);
  return results.length > 0 ? dedupeResults(results) : null;
}

// 解析 docId 对应的文档引用：变更集索引（documentIndex）优先，全仓索引（repoDocumentIndex）回退。
// 使「文档真实存在于仓库」即视为已知，消除「不在本轮变更集即判不存在」的 unknown-doc 误判。
function resolveDocRef(context, docId) {
  if (!docId) return null;
  const direct = context.documentIndex?.[docId];
  if (direct && direct.doc) return direct;
  const repo = context.repoDocumentIndex?.[docId];
  if (repo && repo.doc) return repo;
  return direct || repo || null;
}

// 判定 docId 对应文档是否在本轮变更集内（documentIndex 仅含变更集扫描的受管 Markdown）。
function isDocInChangedSet(context, docId) {
  return Boolean(docId && context.documentIndex?.[docId]);
}

function normalizeAnchorPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return { anchors: [], invalidAnnotations: [] };
  }
  const anchors = Array.isArray(payload.anchors) ? payload.anchors : [];
  const invalidAnnotations = Array.isArray(payload.invalidAnnotations) ? payload.invalidAnnotations : [];
  return { anchors, invalidAnnotations };
}

function applyUsageRules(context, file, anchors, results) {
  const policy = getDocAnchorPolicy(context);
  const docIds = [...new Set(anchors.map((anchor) => anchor.docId).filter(Boolean))];
  if (docIds.length > 1 && policy.enforceSingleDocIdPerFile) {
    results.push(withLevel(context, 'code-anchor.ambiguous-doc-binding', 'failure', {
      message: `${file} 同时绑定了多个 docId：${docIds.join(', ')}`,
      files: [file],
      source: source(context),
      suggestion: '同一文件可绑定多个 Feature，但必须归属于同一个文档 id。',
      tags: ['docs', 'code-anchor'],
    }));
  }

  if (anchors.length > policy.maxAnchorsPerFile) {
    results.push(withLevel(context, 'code-anchor.too-many-anchors', 'warning', {
      message: `${file} 的 @aiep 锚点数量为 ${anchors.length}，超过上限 ${policy.maxAnchorsPerFile}。`,
      files: [file],
      source: source(context),
      suggestion: '请合并或删除冗余锚点，避免单文件过度绑定多个功能项。',
      tags: ['docs', 'code-anchor'],
    }));
  }

  const byFeature = new Map();
  const byLine = new Map();
  for (const anchor of anchors) {
    const itemKey = toItemKey(anchor.docId, anchor.itemId);
    byFeature.set(itemKey, (byFeature.get(itemKey) || 0) + 1);
    byLine.set(anchor.line, (byLine.get(anchor.line) || 0) + 1);
  }

  for (const [itemKey, count] of byFeature.entries()) {
    if (count <= 1) continue;
    results.push(withLevel(context, 'code-anchor.duplicate-feature', 'warning', {
      message: `${file} 对 ${itemKey} 存在重复锚点（${count} 次）。`,
      files: [file],
      source: source(context),
      suggestion: '同一文件建议仅保留一个指向同一 docId#FeatureId 的锚点。',
      tags: ['docs', 'code-anchor'],
    }));
  }

  for (const [line, count] of byLine.entries()) {
    if (count <= 1) continue;
    results.push(withLevel(context, 'code-anchor.same-line-multiple', 'warning', {
      message: `${file}:${line} 存在同行多锚点（${count} 个）。`,
      files: [file],
      source: source(context),
      suggestion: '请将锚点拆到不同语义块，避免同行聚集导致可读性下降。',
      tags: ['docs', 'code-anchor'],
    }));
  }

  const nonEmptyLines = getNonEmptyLineCount(context, file);
  if (anchors.length > 0 && nonEmptyLines < 5) {
    results.push(withLevel(context, 'code-anchor.low-context', 'warning', {
      message: `${file} 有锚点但有效代码上下文不足（非空行 ${nonEmptyLines} < 5）。`,
      files: [file],
      source: source(context),
      suggestion: '请将锚点放在更稳定的实现片段附近，或补充最小上下文。',
      tags: ['docs', 'code-anchor'],
    }));
  }
}

function applyItemCoverageRules(
  context,
  referencedDocIds,
  workspaceAnchorKeySet,
  changedAnchorKeySet,
  results,
  featureFailurePriority,
) {
  for (const docId of referencedDocIds) {
    const docRef = resolveDocRef(context, docId);
    if (!docRef || !docRef.doc) continue;
    const features = Array.isArray(docRef.doc.features) ? docRef.doc.features : [];
    for (const feature of features) {
      if (!feature || !feature.id) continue;
      const key = toItemKey(docId, feature.id);
      const hasAnchor = workspaceAnchorKeySet.has(key);
      if (hasAnchor) continue;

      const status = String(feature.status || '').toLowerCase();
      const shouldEnforceDoneAnchor = shouldEnforceDoneItemAnchor(
        context,
        docRef,
        feature,
        key,
        changedAnchorKeySet,
      );
      if (
        status === 'done'
        && isCodeFeature(feature)
        && getDocAnchorPolicy(context).enforceDoneItemHasAnchor
        && shouldEnforceDoneAnchor
      ) {
        const doneFailure = failure({
          id: 'code-anchor.feature-not-implemented',
          message: `${docRef.filePath} 的 ${key} 已标记 done，但当前无有效代码锚点。`,
          files: [docRef.filePath],
          source: source(context),
          suggestion: '请补充 @aiep 锚点，或将功能状态调整为未完成。',
          tags: ['docs', 'code-anchor'],
        });
        if (shouldEmitItemFailure(key, doneFailure.id, doneFailure.level, featureFailurePriority)) {
          results.push(doneFailure);
        }
        continue;
      }

      const unreferencedResult = withLevel(context, 'code-anchor.feature-unreferenced', 'warning', {
        message: `${docRef.filePath} 的 ${key} 缺少代码侧引用锚点。`,
        files: [docRef.filePath],
        source: source(context),
        suggestion: '建议在对应实现附近补充 @aiep 锚点。',
        tags: ['docs', 'code-anchor'],
      });
      const unreferencedLevel = unreferencedResult.level || 'warning';
      if (unreferencedLevel === 'failure'
        && !shouldEmitItemFailure(key, unreferencedResult.id, unreferencedLevel, featureFailurePriority)) {
        continue;
      }
      // 仅在当前变更引用到该文档时保留 unreferenced，避免噪音扩散到整个仓库。
      // type=doc/config 的功能项不要求代码侧锚点；仅 type=code（或未标注 type，视为 code）才提示未引用。
      if (changedAnchorKeySet.size > 0 && shouldEnforceDoneAnchor && isCodeFeature(feature)) {
        results.push(unreferencedResult);
      }
    }
  }
}

function shouldEnforceDoneItemAnchor(context, docRef, feature, itemKey, changedAnchorKeySet) {
  if (changedAnchorKeySet.has(itemKey)) return true;
  return isItemChangedInDocument(context, docRef.filePath, feature.id);
}

function isItemChangedInDocument(context, filePath, itemId) {
  const normalizedFile = normalizePath(filePath || '');
  if (!normalizedFile || !itemId) return false;
  const oldDoc = context.oldDocumentMap?.[normalizedFile];
  const newDoc = context.documentMap?.[normalizedFile];
  if (!newDoc) return false;
  if (!oldDoc) return true;
  const oldFeature = findItemById(oldDoc.features, itemId);
  const newFeature = findItemById(newDoc.features, itemId);
  return toStableJson(oldFeature) !== toStableJson(newFeature);
}

function getRegressionKeys(context, currentAnchorKeySet) {
  const previous = collectHeadAnchorKeySet(context);
  const regressions = [];
  for (const key of previous) {
    if (!currentAnchorKeySet.has(key)) {
      regressions.push(key);
    }
  }
  return regressions;
}

const MAX_HEAD_BLOB_BATCH_COUNT = 256;
const MAX_HEAD_BLOB_BATCH_BYTES = 8 * 1024 * 1024;
const DEFAULT_HEAD_READ_LIMIT = 1024 * 1024;

function resolveHeadMaxReadableBytes(config) {
  const configured = Number(config?.maxReadableBytes);
  if (Number.isSafeInteger(configured) && configured >= 0) return configured;
  if (configured === Infinity) return 8 * 1024 * 1024;
  return DEFAULT_HEAD_READ_LIMIT;
}

function listHeadCodeBlobs(root, config, policy) {
  let treeOutput;
  try {
    treeOutput = git(root, ['ls-tree', '-r', '-l', '-z', 'HEAD'], { encoding: 'buffer' });
  } catch (error) {
    // unborn HEAD（尚未产生首个提交）或空 HEAD 安全返回空列表，其余 Git 错误向上传播。
    if (isExplicitUnbornHeadError(error)) return [];
    throw error;
  }
  const maxReadableBytes = resolveHeadMaxReadableBytes(config);
  const blobs = [];
  for (const row of splitNul(treeOutput)) {
    const match = /^(100644|100755) blob ([0-9a-f]{40}|[0-9a-f]{64})\s+(\d+)\t([\s\S]+)$/u.exec(row);
    if (!match) continue;
    const oid = match[2];
    const size = Number(match[3]);
    const filePath = normalizePath(match[4]);
    if (!Number.isSafeInteger(size) || size <= 0 || size > maxReadableBytes) continue;
    if (!isCodeFile(filePath, config.codeExtensions)) continue;
    if (!isDocAnchorManagedFile(filePath, policy)) continue;
    blobs.push({ oid, size, filePath });
  }
  return blobs;
}

function readHeadBlobsBatch(root, entries, maxReadableBytes, onBlobContent) {
  const uniqueOids = new Map();
  for (const entry of entries) {
    if (!uniqueOids.has(entry.oid)) uniqueOids.set(entry.oid, entry.size);
  }
  const requests = [...uniqueOids.entries()].map(([oid, size]) => ({ oid, size }));
  for (let offset = 0; offset < requests.length;) {
    const batch = [];
    let batchBytes = 0;
    while (offset < requests.length && batch.length < MAX_HEAD_BLOB_BATCH_COUNT) {
      const next = requests[offset];
      if (batch.length > 0 && batchBytes + next.size > MAX_HEAD_BLOB_BATCH_BYTES) break;
      batch.push(next);
      batchBytes += next.size;
      offset += 1;
    }
    const output = execFileSync('git', ['-c', 'core.quotepath=false', 'cat-file', '--batch'], {
      cwd: root,
      input: Buffer.from(`${batch.map((item) => item.oid).join('\n')}\n`, 'utf8'),
      encoding: null,
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: Math.max(1024 * 1024, batchBytes + batch.length * 128 + 4096),
    });
    if (!Buffer.isBuffer(output)) {
      throw new Error('git cat-file --batch 未返回 Buffer。');
    }
    let cursor = 0;
    for (const item of batch) {
      const headerEnd = output.indexOf(10, cursor);
      if (headerEnd < cursor || headerEnd - cursor > 128) {
        throw new Error('git cat-file --batch 响应头无效。');
      }
      const headerLine = output.subarray(cursor, headerEnd).toString('utf8').replace(/\r$/, '');
      const header = /^([0-9a-f]{40}|[0-9a-f]{64}) blob (0|[1-9][0-9]*)$/u.exec(headerLine);
      if (!header || header[1] !== item.oid) {
        throw new Error(`git cat-file --batch 返回非预期头信息：${headerLine}`);
      }
      const size = Number(header[2]);
      if (!Number.isSafeInteger(size) || size < 0 || size > maxReadableBytes) {
        throw new Error(`git cat-file --batch blob 大小越界：${headerLine}`);
      }
      const bodyStart = headerEnd + 1;
      const bodyEnd = bodyStart + size;
      if (bodyEnd >= output.length || output[bodyEnd] !== 10) {
        throw new Error('git cat-file --batch 响应体长度与尾部换行不匹配。');
      }
      onBlobContent(item.oid, output.subarray(bodyStart, bodyEnd).toString('utf8'));
      cursor = bodyEnd + 1;
    }
    if (cursor !== output.length) {
      throw new Error('git cat-file --batch 存在未解析的尾部字节。');
    }
  }
}

function collectHeadAnchorKeySet(context) {
  if (!context.gitRepo) return new Set();
  const policy = getDocAnchorConfig(context.config);
  if (!policy.enabled) return new Set();

  const maxReadableBytes = resolveHeadMaxReadableBytes(context.config);
  const blobs = listHeadCodeBlobs(context.root, context.config, policy);
  const keys = new Set();
  if (blobs.length === 0) return keys;

  readHeadBlobsBatch(context.root, blobs, maxReadableBytes, (_oid, content) => {
    if (!content) return;
    const parsed = extractCodeAnchors(content);
    for (const anchor of parsed.anchors || []) {
      keys.add(toItemKey(anchor.docId, anchor.itemId));
    }
  });
  return keys;
}

function collectWorkspaceAnchorKeySet(context) {
  const policy = getDocAnchorConfig(context.config);
  if (!policy.enabled) return new Set();

  const fileSet = new Set(listTrackedFiles(context.root));
  for (const item of context.changedFiles || []) {
    if (!item || !item.path) continue;
    fileSet.add(normalizePath(item.path));
  }

  const keys = new Set();
  for (const file of fileSet) {
    if (!isCodeFile(file, context.config.codeExtensions)) continue;
    if (!isDocAnchorManagedFile(file, policy)) continue;
    const absolute = path.join(context.root, file);
    if (!fs.existsSync(absolute)) continue;
    const parsed = extractCodeAnchors(safeReadFile(absolute, context.config.maxReadableBytes));
    for (const anchor of parsed.anchors || []) {
      keys.add(toItemKey(anchor.docId, anchor.itemId));
    }
  }
  return keys;
}

function listTrackedFiles(root) {
  try {
    const output = git(root, ['ls-files', '-z'], { encoding: 'buffer' });
    return splitNul(output)
      .map((item) => normalizePath(item.trim()))
      .filter(Boolean);
  } catch (error) {
    // 非 Git 仓优雅返回空集；真实 Git 错误（如 ENOBUFS/索引损坏）向上传播，避免静默误报回归。
    const detail = `${Buffer.isBuffer(error?.stderr) ? error.stderr.toString('utf8') : String(error?.stderr || '')}\n${error?.message || ''}`;
    if (/fatal:\s*not a git repository\b/i.test(detail)) {
      return [];
    }
    throw error;
  }
}

function getNonEmptyLineCount(context, file) {
  const absolute = path.join(context.root, file);
  if (!fs.existsSync(absolute)) return 0;
  const content = safeReadFile(absolute, context.config.maxReadableBytes);
  return String(content)
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .length;
}

function isCodeFeature(feature) {
  const text = `${feature.content || ''} ${feature.raw || ''}`;
  const match = text.match(/(?:^|[;\s])type\s*=\s*(code|doc|config)\b/i);
  if (!match) return true;
  return String(match[1]).toLowerCase() === 'code';
}

function dedupeResults(results) {
  const deduped = [];
  const seen = new Set();
  for (const item of results) {
    const key = `${item.id}|${item.message}|${(item.files || []).join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return deduped;
}

function shouldEmitItemFailure(itemKey, ruleId, level, featureFailurePriority) {
  if (level !== 'failure') return true;
  const priority = itemFailureRank(ruleId);
  if (priority === null) return true;
  const current = featureFailurePriority.get(itemKey);
  if (current !== undefined && current <= priority) {
    return false;
  }
  featureFailurePriority.set(itemKey, priority);
  return true;
}

function isItemRuleAllowed(context, ruleId, itemKey) {
  return evaluateAllowlist(context.config.ruleAllowlist, { id: ruleId, itemKey, root: context.root }).allowed;
}

function itemFailureRank(ruleId) {
  if (ruleId === 'code-anchor.anchor-regression') return 1;
  if (ruleId === 'code-anchor.feature-not-implemented') return 2;
  if (ruleId === 'code-anchor.feature-unreferenced') return 3;
  return null;
}

function toItemKey(docId, itemId) {
  return `${docId}#${itemId}`;
}

function getDocAnchorPolicy(context) {
  const policy = context.config.docAnchorPolicy || {};
  const maxAnchorsPerFile = Number.isInteger(policy.maxAnchorsPerFile)
    ? policy.maxAnchorsPerFile
    : 3;
  return {
    maxAnchorsPerFile: Math.max(1, maxAnchorsPerFile),
    enforceDoneItemHasAnchor: policy.enforceDoneItemHasAnchor !== false,
    enforceEachFileHasAnchor: policy.enforceEachFileHasAnchor === true,
    enforceSingleDocIdPerFile: policy.enforceSingleDocIdPerFile !== false,
    enforceAnchoredFeatureUpdateOnCodeChange: policy.enforceAnchoredFeatureUpdateOnCodeChange === true,
  };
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

function getManagedChangedCodeFiles(context) {
  const docAnchorConfig = getDocAnchorConfig(context.config);
  if (!docAnchorConfig.enabled) return [];
  const files = [];
  for (const item of context.changedFiles || []) {
    if (!item || !item.path) continue;
    const file = normalizePath(item.path);
    if (!isCodeFile(file, context.config.codeExtensions)) continue;
    if (!isDocAnchorManagedFile(file, docAnchorConfig)) continue;
    const absolute = path.join(context.root, file);
    if (!fs.existsSync(absolute)) continue;
    files.push(file);
  }
  return [...new Set(files)];
}

function hasSubstantiveCodeChange(context, file) {
  const item = (context.changedFiles || []).find((entry) => normalizePath(entry.path) === file);
  if (!item) return false;
  const changedText = String(context.getChangedText(item) || '');
  return changedText.trim().length > 0;
}

function loosePathSig(s) {
  return String(s || '')
    .replace(/\\/g, '/')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function evidenceLooseSig(ev) {
  const e = ev && typeof ev === 'object' ? ev : {};
  const f = (Array.isArray(e.files) ? e.files : []).map(loosePathSig).sort().join(',');
  const t = (Array.isArray(e.tests) ? e.tests : []).map(loosePathSig).sort().join(',');
  return `${f}|${t}`;
}

function featureBodySig(feature) {
  const c = String(feature?.content || '');
  const base = c
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p && !/^files=/i.test(p) && !/^tests=/i.test(p))
    .join('; ');
  return loosePathSig(base);
}

function hasAnchoredItemDocUpdate(context, docId, itemId) {
  const docRef = resolveDocRef(context, docId);
  if (!docRef || !docRef.filePath) return false;
  const docPath = normalizePath(docRef.filePath);
  const oldDoc = context.oldDocumentMap?.[docPath];
  const newDoc = context.documentMap?.[docPath];
  if (!newDoc) return false;
  if (!oldDoc) return true;

  const oldFeature = findItemById(oldDoc.features, itemId);
  const newFeature = findItemById(newDoc.features, itemId);
  const featureComparableEqual =
    String(oldFeature?.id || '') === String(newFeature?.id || '')
    && String(oldFeature?.status || '') === String(newFeature?.status || '')
    && featureBodySig(oldFeature) === featureBodySig(newFeature)
    && evidenceLooseSig(oldFeature?.evidence) === evidenceLooseSig(newFeature?.evidence);
  if (!featureComparableEqual) {
    return true;
  }

  return toStableJson(oldDoc.acceptances || []) !== toStableJson(newDoc.acceptances || []);
}

function findItemById(features, itemId) {
  if (!Array.isArray(features)) return null;
  return features.find((item) => item && item.id === itemId) || null;
}

function toStableJson(value) {
  return JSON.stringify(value ?? null);
}

function withLevel(context, id, fallbackLevel, payload) {
  const level = resolveRuleLevel(context, id, fallbackLevel);
  if (level === 'failure') return failure({ ...payload, id });
  return warning({ ...payload, id });
}

function source(context) {
  return context.config.sources?.audit || '';
}

function hasDuplicateFeatureWarningForCodeFile(results, file) {
  return results.some(
    (r) => r && r.id === 'code-anchor.duplicate-feature' && Array.isArray(r.files) && r.files.includes(file),
  );
}

function applyCodeDocSyncRules(context, activeAnchors, results) {
  const policy = getDocAnchorPolicy(context);
  if (!policy.enforceAnchoredFeatureUpdateOnCodeChange) return;

  const checked = new Set();
  for (const item of activeAnchors) {
    if (!hasSubstantiveCodeChange(context, item.file)) continue;
    // 仅当被绑 plan 也在本轮变更集内时才要求 F/T 同步：纯历史覆盖锚点指向的、本轮未改的旧 plan 不被拖动。
    if (!isDocInChangedSet(context, item.docId)) continue;
    if (hasDuplicateFeatureWarningForCodeFile(results, item.file)) continue;
    const key = `${item.file}|${item.key}`;
    if (checked.has(key)) continue;
    checked.add(key);
    if (hasAnchoredItemDocUpdate(context, item.docId, item.itemId)) continue;
    results.push(failure({
      id: 'code-anchor.feature-not-updated-for-code-change',
      message: `${item.file} 发生代码变更并绑定 ${item.key}，但未检测到对应文档 F/T 更新。`,
      files: [item.file, resolveDocRef(context, item.docId)?.filePath].filter(Boolean),
      source: source(context),
      suggestion: '请同步更新对应 Feature 条目或验收记录，保持代码与文档闭环。',
      tags: ['docs', 'code-anchor'],
    }));
  }
}

/**
 * §11.3 / AIEP-A-04: 检查 aiep-shared 形式锚点是否为单向声明。
 * 代码侧声称与某文档共享，但文档侧无任何 feature 回指该代码文件 → unilateral claim (warning)。
 */
function applyUnilateralClaimCheck(context, sharedAnchors, results) {
  if (sharedAnchors.length === 0) return;
  const checked = new Set();
  for (const sa of sharedAnchors) {
    const key = `${sa.file}|${sa.docId}`;
    if (checked.has(key)) continue;
    checked.add(key);
    const docHasBackRef = docReferencesCodeFile(sa.docRef.doc, sa.file);
    if (!docHasBackRef) {
      results.push(warning({
        id: 'code-anchor.unilateral-claim',
        message: `${sa.file}:${sa.line} 的 @aiep-shared 指向文档「${sa.docId}」，但文档侧未回指该代码文件（单向声明）`,
        files: [sa.file, sa.docRef.filePath].filter(Boolean),
        source: source(context),
        suggestion: '请在对应文档的功能项 evidence.files 中添加该代码文件路径，实现双向引用。',
        tags: ['docs', 'code-anchor'],
      }));
    }
  }
}

/**
 * 检查文档的功能项是否引用了指定的代码文件。
 */
function docReferencesCodeFile(doc, codeFile) {
  if (!doc || !codeFile) return false;
  const normalizedCodeFile = normalizePath(codeFile);
  const features = Array.isArray(doc.features) ? doc.features : [];
  for (const feature of features) {
    const files = Array.isArray(feature.evidence?.files) ? feature.evidence.files : [];
    if (files.some((f) => normalizePath(f) === normalizedCodeFile)) {
      return true;
    }
  }
  return false;
}

module.exports = {
  checkDocAnchorRules,
};
