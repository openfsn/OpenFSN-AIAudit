// @aiep protected-docop-classification-plan#feature/changed-docop-proof-validation
const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');
const { hashRawDocumentContent } = require('../DocOperationProof.js');
const { readRecoveryOutputBytes } = require('../DocIndexRecoveryRender.js');
const { resolveSafeDocWriteTarget, normalizeRepoRelativePath } = require('../DocTargetResolver.js');
const {
  readStrictDocOperationEntry,
  readGitHeadDocumentBytes,
  isSha256Hash,
  normalizeOperation,
} = require('./DocWriteProofRules.js');
const {
  HOST_DIR_REL,
  FACTORY_DOC_SOURCES,
  SHARED_STATE_INDEX_SEEDS,
  PROJECT_PROMPT_FILE,
  PROJECT_PROMPT_SEED_SOURCE,
  isAiepManagedDoc,
  buildAiauditGeneratedBlock,
  insertAiauditGeneratedBlock,
} = require('../HostBootstrap.js');

function hasExactKeys(value, expected) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && isDeepStrictEqual(Object.keys(value).sort(), [...expected].sort()));
}

function isCanonicalDateTime(value) {
  const date = new Date(String(value || ''));
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function decodeUtf8DocumentBytes(bytes) {
  if (!Buffer.isBuffer(bytes)) return null;
  const text = bytes.toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes) ? text : null;
}

function hasValidSeedPayloadShape(payload, deleted = false) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || deleted) return false;
  const seedKeys = ['opId', 'operation', 'file', 'beforeHash', 'afterHash', 'reason', 'datetime'];
  const hasBeforeText = Object.hasOwn(payload, 'beforeText');
  const file = normalizeRepoRelativePath(payload.file);
  if (file.error || payload.file !== file.value || payload.operation !== 'doc.seed') return false;
  if (!hasExactKeys(payload, hasBeforeText ? [...seedKeys, 'beforeText'] : seedKeys)) return false;
  if (hasBeforeText && (payload.reason !== 'project-prompt-aiaudit-block' || typeof payload.beforeText !== 'string'
    || Buffer.byteLength(payload.beforeText, 'utf8') > 1024 * 1024)) return false;
  return isCanonicalDateTime(payload.datetime) && isSha256Hash(payload.afterHash);
}

function isAiepManagedText(text) {
  if (typeof text !== 'string') return false;
  const normalized = text.replace(/^\uFEFF/, '');
  const m = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/);
  if (!m) return false;
  const fm = m[1];
  return /^protocol:\s*['"]?aiep@\d+\.\d+['"]?\s*$/m.test(fm) && /^template:\s*\S+/m.test(fm);
}

function loadBootstrapFactoryDocHashes() {
  const hashFile = path.resolve(__dirname, '../..', 'bootstrap', 'FactoryDocHashes.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(hashFile, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function extractGeneratedBlock(text) {
  const start = '<!-- aiaudit:auto-generated:start -->';
  const end = '<!-- aiaudit:auto-generated:end -->';
  const startIndex = text.indexOf(start);
  const endIndex = text.indexOf(end);
  if (startIndex < 0 || endIndex < startIndex || text.indexOf(start, startIndex + start.length) >= 0
    || text.indexOf(end, endIndex + end.length) >= 0) return '';
  return text.slice(startIndex, endIndex + end.length);
}

function isCanonicalGeneratedBlock(block) {
  const fence = '\n```text\n';
  const start = block.lastIndexOf(fence);
  const end = block.lastIndexOf('\n```');
  if (start < 0 || end <= start + fence.length || block.slice(end) !== '\n```\n<!-- aiaudit:auto-generated:end -->') return false;
  const banner = block.slice(start + fence.length, end);
  // 禁止在 banner 内插入闭合围栏或自动区注释标记逃逸出 ```text 代码块。
  return Boolean(banner.trim()) && !/^\s*```/m.test(banner)
    && !banner.includes('<!-- aiaudit:auto-generated:') && buildAiauditGeneratedBlock(banner) === block;
}

function renderSeedPrompt(sourceText, block) {
  const pattern = /<!-- aiaudit:auto-generated:start -->[\s\S]*?<!-- aiaudit:auto-generated:end -->/u;
  if (pattern.test(sourceText)) return sourceText.replace(pattern, () => block);
  return insertAiauditGeneratedBlock(sourceText, block);
}

function extractSeedPayloadsFromOptions(context, target, options = {}, currentPayload = null) {
  const payloads = [];
  let hasNonSeedWriteContinuation = false;
  if (Array.isArray(options.siblingSeeds)) {
    for (const item of options.siblingSeeds) {
      if (item?.loaded && !item.loaded.deleted && item.loaded.payload) payloads.push(item.loaded.payload);
    }
  }
  if (Array.isArray(options.siblingEntries)) {
    for (const entry of options.siblingEntries) {
      const op = normalizeOperation(entry?.payload?.operation);
      if (op === 'doc.seed') {
        const strict = readStrictDocOperationEntry(context.root, entry);
        if (strict.ok && isDeepStrictEqual(strict.payload, entry.payload)) payloads.push(strict.payload);
      } else if (['doc.update.apply', 'doc.closeout.apply', 'doc.split-section'].includes(op)) {
        hasNonSeedWriteContinuation = true;
      }
    }
  }
  if (currentPayload && !payloads.includes(currentPayload)) payloads.push(currentPayload);
  return {
    seedPayloads: payloads.filter((item) => normalizeRepoRelativePath(item?.file).value === target),
    hasNonSeedWriteContinuation,
  };
}

// 从当前磁盘字节逆向校验连续的 project-prompt-aiaudit-block 自动区替换，构建经验证的历史快照映射。
function buildVerifiedPromptSeedSnapshots(context, target, currentBytes, seedPayloads) {
  const currentHash = hashRawDocumentContent(currentBytes);
  const bytesByHash = new Map([[currentHash, currentBytes]]);
  const payloads = Array.isArray(seedPayloads) ? seedPayloads : [];
  let changed = true;
  while (changed) {
    changed = false;
    for (const payload of payloads) {
      if (!hasValidSeedPayloadShape(payload) || payload.file !== target) continue;
      if (String(payload.reason || '') !== 'project-prompt-aiaudit-block') continue;
      if (!isSha256Hash(payload.afterHash) || !bytesByHash.has(payload.afterHash)) continue;
      if (!isSha256Hash(payload.beforeHash) || bytesByHash.has(payload.beforeHash)) continue;

      const afterBytes = bytesByHash.get(payload.afterHash);
      const afterText = decodeUtf8DocumentBytes(afterBytes);
      if (afterText === null || !isAiepManagedText(afterText)) continue;
      const afterBlock = extractGeneratedBlock(afterText);
      if (!afterBlock || !isCanonicalGeneratedBlock(afterBlock)) continue;

      let beforeText = payload.beforeText;
      let beforeBytes;
      if (typeof beforeText === 'string') {
        beforeBytes = Buffer.from(beforeText, 'utf8');
        if (decodeUtf8DocumentBytes(beforeBytes) !== beforeText || hashRawDocumentContent(beforeBytes) !== payload.beforeHash) {
          continue;
        }
      } else {
        const head = readGitHeadDocumentBytes(context, target);
        if (!head.ok || hashRawDocumentContent(head.bytes) !== payload.beforeHash) continue;
        beforeBytes = head.bytes;
        beforeText = decodeUtf8DocumentBytes(beforeBytes);
        if (beforeText === null) continue;
      }

      const oldBlock = extractGeneratedBlock(beforeText);
      const expectedText = oldBlock
        ? beforeText.replace(oldBlock, () => afterBlock)
        : insertAiauditGeneratedBlock(beforeText, afterBlock);
      if (!Buffer.from(expectedText, 'utf8').equals(afterBytes)) continue;

      bytesByHash.set(payload.beforeHash, beforeBytes);
      changed = true;
    }
  }
  return bytesByHash;
}

function hasVerifiedPromptBlockChainToAncestor(context, target, entries, currentHash, oldHash, matchAncestor) {
  if (target !== PROJECT_PROMPT_FILE || !isSha256Hash(currentHash) || !isSha256Hash(oldHash)) return false;
  const safe = resolveSafeDocWriteTarget({ root: context.root, file: target, create: false });
  if (!safe.ok) return false;
  const current = readRecoveryOutputBytes(context.root, target);
  if (!current.ok || hashRawDocumentContent(current.bytes) !== currentHash) return false;
  const { seedPayloads } = extractSeedPayloadsFromOptions(context, target, { siblingEntries: entries });
  const snapshots = buildVerifiedPromptSeedSnapshots(context, target, current.bytes, seedPayloads);
  if (snapshots.has(oldHash)) return true;
  if (typeof matchAncestor !== 'function') return false;
  for (const hash of snapshots.keys()) {
    if (hash !== currentHash && matchAncestor(hash)) return true;
  }
  return false;
}

function checkDocSeedAuthenticity(context, loaded, options = {}) {
  const payload = loaded.payload || {};
  const file = normalizeRepoRelativePath(payload.file);
  const target = file.value || '';
  const fail = (message) => ({ ok: false, target, message });
  if (!hasValidSeedPayloadShape(payload, loaded.deleted)) {
    return fail('doc.seed 字段无效或规范证明已删除。');
  }

  const safe = resolveSafeDocWriteTarget({ root: context.root, file: target, create: false });
  if (!safe.ok) return fail(`doc.seed 目标不可安全读取：${safe.code}。`);
  const current = readRecoveryOutputBytes(context.root, target);
  if (!current.ok) {
    return fail('doc.seed afterHash 与安全读取的目标原始字节不一致。');
  }
  const currentHash = hashRawDocumentContent(current.bytes);

  const reason = String(payload.reason || '');
  const factory = Object.entries(FACTORY_DOC_SOURCES).find(([hostRel]) => target === `${HOST_DIR_REL}/${hostRel}`);
  const sharedIndex = SHARED_STATE_INDEX_SEEDS.find((item) => target === item.path);
  if (factory && ['factory-doc-seed', 'factory-doc-upgrade'].includes(reason) && payload.beforeHash === null) {
    const sourceFile = path.resolve(__dirname, '../..', 'bootstrap', ...factory[1].split('/'));
    if (!fs.existsSync(sourceFile)) return fail('出厂 doc.seed 未绑定当前 HostBootstrap 出厂真源字节。');
    const sourceBytes = fs.readFileSync(sourceFile);
    if (options.allowHistoricalCreate) {
      return hashRawDocumentContent(sourceBytes) === payload.afterHash
        ? { ok: true, target }
        : fail('出厂 doc.seed 未绑定当前 HostBootstrap 出厂真源字节。');
    }
    if (payload.afterHash === currentHash && sourceBytes.equals(current.bytes)) return { ok: true, target };

    // 同一批中旧出厂 doc.seed 已被当前有效出厂种子取代时，仅当同时满足两个硬条件才放行：
    // 1) 同目标存在另一条严格通过当前校验的当前 doc.seed（且磁盘字节等于当前出厂真源）；
    // 2) 本条旧种子的 afterHash 属于内置 FactoryDocHashes.json 登记的合法历史指纹。
    const hasVerifiedCurrentSibling = sourceBytes.equals(current.bytes) && Array.isArray(options.siblingSeeds)
      && options.siblingSeeds.some((item) => {
        const sibling = item?.loaded;
        const siblingPayload = sibling?.payload;
        return sibling && sibling !== loaded && hasValidSeedPayloadShape(siblingPayload, sibling.deleted)
          && siblingPayload.file === target
          && ['factory-doc-seed', 'factory-doc-upgrade'].includes(String(siblingPayload.reason || ''))
          && siblingPayload.beforeHash === null
          && siblingPayload.afterHash === currentHash;
      });
    const knownHashes = loadBootstrapFactoryDocHashes()[factory[0]];
    const isKnownHistoricalFactoryHash = Array.isArray(knownHashes) && knownHashes.includes(payload.afterHash);
    if (hasVerifiedCurrentSibling && isKnownHistoricalFactoryHash) return { ok: true, target };
    return fail('出厂 doc.seed 未绑定当前 HostBootstrap 出厂真源字节。');
  }
  if (sharedIndex && reason === 'shared-state-index-seed' && payload.beforeHash === null) {
    if (!options.allowHistoricalCreate && currentHash !== payload.afterHash) {
      return fail('doc.seed afterHash 与安全读取的目标原始字节不一致。');
    }
    const sourceFile = path.resolve(__dirname, '../..', 'bootstrap', ...sharedIndex.source.split('/'));
    if (fs.existsSync(sourceFile) && (options.allowHistoricalCreate
      ? hashRawDocumentContent(fs.readFileSync(sourceFile)) === payload.afterHash
      : fs.readFileSync(sourceFile).equals(current.bytes))) return { ok: true, target };
    return fail('共享状态索引 doc.seed 未绑定当前 bootstrap 真源字节。');
  }
  if (target !== PROJECT_PROMPT_FILE) return fail('doc.seed 目标或 reason 不属于 HostBootstrap 正式种子合同。');

  const text = decodeUtf8DocumentBytes(current.bytes);
  const absTarget = path.join(context.root, ...target.split('/'));
  if (text === null || !isAiepManagedDoc(absTarget)) return fail('Project Prompt doc.seed 目标不是严格 UTF-8 的 AIEP 文档。');
  const block = extractGeneratedBlock(text);
  if (!block || !isCanonicalGeneratedBlock(block)) return fail('Project Prompt doc.seed 自动维护区不符合 HostBootstrap 生成合同。');

  const { seedPayloads, hasNonSeedWriteContinuation } = extractSeedPayloadsFromOptions(context, target, options, payload);
  const verifiedSnapshots = options.verifiedSnapshots instanceof Map
    ? options.verifiedSnapshots
    : buildVerifiedPromptSeedSnapshots(context, target, current.bytes, seedPayloads);

  if (reason === 'project-prompt-seed' && payload.beforeHash === null) {
    const sourceFile = path.resolve(__dirname, '../..', 'bootstrap', PROJECT_PROMPT_SEED_SOURCE);
    if (!fs.existsSync(sourceFile)) return fail('Project Prompt bootstrap 真源缺失。');
    const sourceText = decodeUtf8DocumentBytes(fs.readFileSync(sourceFile));
    if (sourceText === null) return fail('Project Prompt doc.seed 正文与 bootstrap 真源及正式自动区不一致。');
    if (verifiedSnapshots.has(payload.afterHash)) {
      const snapshotBytes = verifiedSnapshots.get(payload.afterHash);
      const snapshotText = decodeUtf8DocumentBytes(snapshotBytes);
      const snapshotBlock = snapshotText === null ? '' : extractGeneratedBlock(snapshotText);
      if (snapshotText === null || !isAiepManagedText(snapshotText) || !snapshotBlock || !isCanonicalGeneratedBlock(snapshotBlock)) {
        return fail('Project Prompt doc.seed 历史快照不是合法 UTF-8 AIEP 文档或自动维护区不规范。');
      }
      const rendered = renderSeedPrompt(sourceText, snapshotBlock);
      if (rendered === null || !Buffer.from(rendered, 'utf8').equals(snapshotBytes)) {
        return fail('Project Prompt doc.seed 正文与 bootstrap 真源及正式自动区不一致。');
      }
      return { ok: true, target };
    }
    if (options.allowHistoricalCreate && hasNonSeedWriteContinuation) {
      const rendered = renderSeedPrompt(sourceText, block);
      if (rendered !== null && hashRawDocumentContent(Buffer.from(rendered, 'utf8')) === payload.afterHash) {
        return { ok: true, target };
      }
    }
    return fail('Project Prompt doc.seed 正文与 bootstrap 真源及正式自动区不一致。');
  }
  if (options.allowHistoricalCreate) return fail('历史 create doc.seed 仅允许官方初始化种子 reason 且 beforeHash 必须为 null。');
  if (reason === 'project-prompt-aiaudit-block' && isSha256Hash(payload.beforeHash)) {
    const targetBytes = verifiedSnapshots.get(payload.afterHash);
    if (!targetBytes) {
      return fail('Project Prompt doc.seed afterHash 无法沿已验证的自动区链到达当前文档。');
    }
    const targetText = decodeUtf8DocumentBytes(targetBytes);
    const targetBlock = targetText === null ? '' : extractGeneratedBlock(targetText);
    if (targetText === null || !isAiepManagedText(targetText) || !targetBlock || !isCanonicalGeneratedBlock(targetBlock)) {
      return fail('Project Prompt doc.seed 目标快照自动维护区不符合 HostBootstrap 生成合同。');
    }
    let beforeText = payload.beforeText;
    if (typeof beforeText !== 'string') {
      const head = readGitHeadDocumentBytes(context, target);
      if (!head.ok || hashRawDocumentContent(head.bytes) !== payload.beforeHash) {
        return fail('Project Prompt doc.seed 历史 before 原文不可验证：无 beforeText，且 HEAD 原始字节无法匹配 beforeHash。');
      }
      beforeText = decodeUtf8DocumentBytes(head.bytes);
    }
    if (beforeText === null) return fail('Project Prompt doc.seed before 原文不是严格 UTF-8，无法验证自动维护区变更。');
    const beforeBytes = Buffer.from(beforeText, 'utf8');
    if (beforeBytes.toString('utf8') !== beforeText || hashRawDocumentContent(beforeBytes) !== payload.beforeHash) {
      return fail('Project Prompt doc.seed beforeText 未能按原始 UTF-8 字节匹配 beforeHash。');
    }
    const oldBlock = extractGeneratedBlock(beforeText);
    const expectedText = oldBlock
      ? beforeText.replace(oldBlock, () => targetBlock)
      : insertAiauditGeneratedBlock(beforeText, targetBlock);
    if (!Buffer.from(expectedText, 'utf8').equals(targetBytes)) {
      return fail('Project Prompt doc.seed 改动了自动维护区之外的原始内容，或不符合 HostBootstrap 自动区生成结果。');
    }
    return { ok: true, target };
  }
  return fail('Project Prompt doc.seed reason 或 beforeHash 不符合 HostBootstrap 正式合同。');
}

function verifyDocSeedCandidate(context, entry, options = {}) {
  const strict = readStrictDocOperationEntry(context.root, entry);
  return strict.ok && checkDocSeedAuthenticity(context, strict, options).ok;
}

function validateChangedDocSeeds(context, seeds, onFailure) {
  const seedsByTarget = new Map();
  for (const item of seeds) {
    const file = normalizeRepoRelativePath(item.loaded.payload?.file);
    const groupKey = !file.error && file.value ? file.value : `invalid:${item.proofFile}`;
    if (!seedsByTarget.has(groupKey)) seedsByTarget.set(groupKey, []);
    seedsByTarget.get(groupKey).push(item);
  }
  for (const [target, group] of seedsByTarget) {
    let verifiedSnapshots = null;
    if (target === PROJECT_PROMPT_FILE) {
      const safe = resolveSafeDocWriteTarget({ root: context.root, file: target, create: false });
      const current = safe.ok ? readRecoveryOutputBytes(context.root, target) : { ok: false };
      if (current.ok) {
        verifiedSnapshots = buildVerifiedPromptSeedSnapshots(
          context,
          target,
          current.bytes,
          group.map((entry) => entry.loaded.payload),
        );
      }
    }
    for (const { proofFile, loaded } of group) {
      const checked = checkDocSeedAuthenticity(context, loaded, {
        siblingSeeds: group,
        verifiedSnapshots,
      });
      if (!checked.ok) onFailure(proofFile, checked.message, checked.target);
    }
  }
}

module.exports = {
  hasExactKeys,
  isCanonicalDateTime,
  decodeUtf8DocumentBytes,
  hasValidSeedPayloadShape,
  isAiepManagedText,
  loadBootstrapFactoryDocHashes,
  extractGeneratedBlock,
  isCanonicalGeneratedBlock,
  renderSeedPrompt,
  extractSeedPayloadsFromOptions,
  buildVerifiedPromptSeedSnapshots,
  hasVerifiedPromptBlockChainToAncestor,
  checkDocSeedAuthenticity,
  verifyDocSeedCandidate,
  validateChangedDocSeeds,
};
