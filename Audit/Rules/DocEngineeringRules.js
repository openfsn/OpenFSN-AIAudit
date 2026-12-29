// @aiep aiep-implementation-plan#feature/pr17-core
const fs = require('fs');
const path = require('path');
const { failure, warning, info, pass } = require('../RuleRunner.js');
const { normalizePath } = require('../FileUtils.js');

/**
 * 文档工程化规则（aiep-doc-engineering Profile）。
 * 仅在 projectProfiles 加载本 Profile 时执行。
 */
function checkDocEngineeringRules(context) {
  const cfg = context.config?.docEngineering;
  if (!cfg) return null;

  const documentMap = context.documentMap || {};
  const files = Object.keys(documentMap);
  if (files.length === 0) return null;

  const results = [];
  for (const file of files) {
    const doc = documentMap[file] || {};
    if (doc.parseError || doc.gateBlocksStructuredRules) continue;
    if (String(doc.metadata?.protocol || '').trim() !== 'aiep@1.0') continue;

    checkDocStale(context, file, doc, cfg, results);
    checkDocTooLarge(context, file, doc, cfg, results);
    checkTooManySections(context, file, doc, cfg, results);
    checkTooManyItems(context, file, doc, cfg, results);
    checkFieldValueLength(context, file, doc, cfg, results);
    checkOutboundRefs(context, file, doc, cfg, results);
    checkInboundRefs(context, file, doc, cfg, results);
    checkCochangeEdges(context, file, doc, cfg, results);
    checkSingleResponsibility(context, file, doc, cfg, results);
    checkItemIdReuse(context, file, doc, results);
  }

  return results.length > 0 ? results : null;
}

/** document-rules.doc-stale：文档 datetime 距 referenceDatetime 超过 maxStaleDays */
function checkDocStale(context, file, doc, cfg, results) {
  const refStr = cfg.referenceDatetime;
  if (!refStr) return;
  const maxDays = Number(cfg.maxStaleDays);
  if (!Number.isFinite(maxDays) || maxDays <= 0) return;

  const docDt = String(doc.metadata?.datetime || '');
  if (!docDt) return;

  const refMs = Date.parse(refStr);
  const docMs = Date.parse(docDt);
  if (Number.isNaN(refMs) || Number.isNaN(docMs)) return;

  const diffDays = (refMs - docMs) / (1000 * 60 * 60 * 24);
  if (diffDays > maxDays) {
    results.push(warning({
      id: 'document-rules.doc-stale',
      message: `${file}: 文档已过期（距基准时间 ${Math.round(diffDays)} 天，上限 ${maxDays} 天）`,
      files: [file],
      source: source(context),
      suggestion: `请更新文档内容与 datetime。基准时间：${refStr}`,
    }));
  }
}

/** document-rules.doc-too-large：原始字节数超过 maxBytes */
function checkDocTooLarge(context, file, doc, cfg, results) {
  const maxBytes = Number(cfg.maxBytes);
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return;

  const raw = String(doc.raw || '');
  const byteLength = Buffer.byteLength(raw, 'utf8');
  if (byteLength > maxBytes) {
    results.push(warning({
      id: 'document-rules.doc-too-large',
      message: `${file}: 文档过大（${byteLength} 字节，上限 ${maxBytes} 字节）`,
      files: [file],
      source: source(context),
      suggestion: '请拆分文档或精简内容。',
    }));
  }
}

/** document-rules.too-many-sections：二级标题数量超过 maxSections */
function checkTooManySections(context, file, doc, cfg, results) {
  const maxSections = Number(cfg.maxSections);
  if (!Number.isFinite(maxSections) || maxSections <= 0) return;

  const count = Array.isArray(doc.sections) ? doc.sections.length : 0;
  if (count > maxSections) {
    results.push(warning({
      id: 'document-rules.too-many-sections',
      message: `${file}: section 数量过多（${count}，上限 ${maxSections}）`,
      files: [file],
      source: source(context),
      suggestion: '请合并或拆分文档。',
    }));
  }
}

/** document-rules.too-many-items：条目总数超过 maxItems */
function checkTooManyItems(context, file, doc, cfg, results) {
  const maxItems = Number(cfg.maxItems);
  if (!Number.isFinite(maxItems) || maxItems <= 0) return;

  const fCount = Array.isArray(doc.features) ? doc.features.length : 0;
  const aCount = Array.isArray(doc.acceptances) ? doc.acceptances.length : 0;
  const rCount = Array.isArray(doc.rules) ? doc.rules.length : 0;
  const total = fCount + aCount + rCount;
  if (total > maxItems) {
    results.push(warning({
      id: 'document-rules.too-many-items',
      message: `${file}: Item 总数过多（${total}，上限 ${maxItems}）`,
      files: [file],
      source: source(context),
      suggestion: '请精简条目或拆分文档。',
    }));
  }
}

/** document-rules.field-value-too-long：字段值长度超标 */
function checkFieldValueLength(context, file, doc, cfg, results) {
  const maxLen = Number(cfg.maxFieldValueLength);
  if (!Number.isFinite(maxLen) || maxLen <= 0) return;

  const items = [
    ...(Array.isArray(doc.features) ? doc.features : []),
    ...(Array.isArray(doc.acceptances) ? doc.acceptances : []),
    ...(Array.isArray(doc.rules) ? doc.rules : []),
  ];
  for (const item of items) {
    const content = String(item.content || '');
    if ([...content].length > maxLen) {
      results.push(warning({
        id: 'document-rules.field-value-too-long',
        message: `${file}: ${item.id || 'item'} 内容过长（${[...content].length} 字符，上限 ${maxLen}）`,
        files: [file],
        source: source(context),
        suggestion: '请精简条目内容。',
      }));
    }
  }
}

/** document-rules.too-many-outbound-refs：出边引用数超标 */
function checkOutboundRefs(context, file, doc, cfg, results) {
  const maxRefs = Number(cfg.maxOutboundRefs);
  if (!Number.isFinite(maxRefs) || maxRefs <= 0) return;

  let count = 0;
  for (const r of Array.isArray(doc.rules) ? doc.rules : []) {
    const bind = String(r.evidence?.bind || '');
    count += bind.split(',').filter(Boolean).length;
  }
  for (const a of Array.isArray(doc.acceptances) ? doc.acceptances : []) {
    const covers = String(a.evidence?.covers || '');
    count += covers.split(',').filter(Boolean).length;
  }
  if (count > maxRefs) {
    results.push(warning({
      id: 'document-rules.too-many-outbound-refs',
      message: `${file}: 出边引用数过多（${count}，上限 ${maxRefs}）`,
      files: [file],
      source: source(context),
      suggestion: '请精简 bind=/covers= 引用。',
    }));
  }
}

/** document-rules.too-many-inbound-refs：入边引用数超标 */
function checkInboundRefs(context, file, doc, cfg, results) {
  const maxRefs = Number(cfg.maxInboundRefs);
  if (!Number.isFinite(maxRefs) || maxRefs <= 0) return;

  const targetSet = new Set();
  // 收集本文档所有 item 被引用的次数
  const allDocs = context.documentMap || {};
  for (const [otherFile, otherDoc] of Object.entries(allDocs)) {
    if (!otherDoc || otherDoc.parseError) continue;
    const rules = Array.isArray(otherDoc.rules) ? otherDoc.rules : [];
    for (const r of rules) {
      const bind = String(r.evidence?.bind || '');
      for (const t of bind.split(',').map(s => s.trim()).filter(Boolean)) {
        targetSet.add(`${otherFile}→${t}`);
      }
    }
  }
  const inboundCount = targetSet.size;
  if (inboundCount > maxRefs) {
    results.push(warning({
      id: 'document-rules.too-many-inbound-refs',
      message: `${file}: 入边引用数过多（${inboundCount}，上限 ${maxRefs}）`,
      files: [file],
      source: source(context),
      suggestion: '请考虑拆分文档以降低耦合。',
    }));
  }
}

/** document-rules.too-many-cochange-edges：协同变更边数超标 */
function checkCochangeEdges(context, file, doc, cfg, results) {
  const maxEdges = Number(cfg.maxCochangeEdges);
  if (!Number.isFinite(maxEdges) || maxEdges <= 0) return;

  const rules = Array.isArray(context.config?.cochangeRules) ? context.config.cochangeRules : [];
  const fileNorm = normalizePath(file);
  let edgeCount = 0;
  for (const rule of rules) {
    const whenAny = Array.isArray(rule.whenAnyChanged) ? rule.whenAnyChanged : [];
    const requireAny = Array.isArray(rule.requireAnyChanged) ? rule.requireAnyChanged : [];
    const matchesWhen = whenAny.some((re) => re.test(fileNorm));
    if (matchesWhen) edgeCount += requireAny.length;
  }
  if (edgeCount > maxEdges) {
    results.push(warning({
      id: 'document-rules.too-many-cochange-edges',
      message: `${file}: 协同变更边数过多（${edgeCount}，上限 ${maxEdges}）`,
      files: [file],
      source: source(context),
      suggestion: '请审查并精简 cochangeRules。',
    }));
  }
}

/** document-rules.single-responsibility-violation：文档承载过多职责类型 */
function checkSingleResponsibility(context, file, doc, cfg, results) {
  // 通过 type + template + items 判定文档职责类型数量
  const roles = new Set();
  const fCount = Array.isArray(doc.features) ? doc.features.length : 0;
  const aCount = Array.isArray(doc.acceptances) ? doc.acceptances.length : 0;
  const rCount = Array.isArray(doc.rules) ? doc.rules.length : 0;

  if (fCount > 0) roles.add('feature');
  if (aCount > 0) roles.add('test');
  if (rCount > 0) roles.add('policy');
  if (String(doc.metadata?.type || '').startsWith('doc.spec')) roles.add('spec');
  if (String(doc.metadata?.type || '').startsWith('doc.plan')) roles.add('plan');
  if (String(doc.metadata?.type || '').startsWith('doc.guide')) roles.add('guide');

  if (roles.size > 2) {
    results.push(warning({
      id: 'document-rules.single-responsibility-violation',
      message: `${file}: 文档承载了过多职责类型（${[...roles].join(', ')}）`,
      files: [file],
      source: source(context),
      suggestion: '请考虑拆分文档，每个文档聚焦一种职责。',
    }));
  }
}

/** document-rules.item-id-reuse：同一文档历史内复用已删除的 Item ID（需要 git 上下文） */
function checkItemIdReuse(context, file, doc, results) {
  const oldDoc = context.oldDocumentMap?.[file];
  if (!oldDoc || oldDoc.parseError) return;

  const newIds = new Set();
  for (const arr of [doc.features, doc.acceptances, doc.rules]) {
    for (const item of Array.isArray(arr) ? arr : []) {
      if (item && item.id) newIds.add(String(item.id));
    }
  }
  const oldIds = new Set();
  for (const arr of [oldDoc.features, oldDoc.acceptances, oldDoc.rules]) {
    for (const item of Array.isArray(arr) ? arr : []) {
      if (item && item.id) oldIds.add(String(item.id));
    }
  }

  // 检查是否存在新 ID 曾出现在旧文档中但当前文档中间版本删除过
  // 简化检测：比较所有当前 Item ID 与旧文档 Item ID 的交集，如果交集为空但文档结构相同，可能发生了删除+重建
  const intersection = [...newIds].filter((id) => oldIds.has(id));
  // 更精确的检测需要 git log，这里做基础检测：如果有些 ID 在旧文档中存在但新文档中完全改了名字
  const allOldDeleted = [...oldIds].filter((id) => !newIds.has(id));
  const allNewAdded = [...newIds].filter((id) => !oldIds.has(id));

  // 仅在有大量 ID 被替换且数量相当时发出警告（可能是重排而非复用）
  if (allOldDeleted.length > 0 && allNewAdded.length > 0
      && allOldDeleted.length === allNewAdded.length
      && oldIds.size === newIds.size) {
    results.push(warning({
      id: 'document-rules.item-id-reuse',
      message: `${file}: 检测到 Item ID 大量替换（${allOldDeleted.length} 个移除 + ${allNewAdded.length} 个新增），可能存在 ID 复用`,
      files: [file],
      source: source(context),
      suggestion: 'Item ID 删除后不得在新条目上复用，请使用新 ID。',
    }));
  }
}

function source(context) {
  return context.config.sources?.audit || '';
}

module.exports = {
  checkDocEngineeringRules,
};
