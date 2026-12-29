// @aiep managed-state-index-recovery-and-anchored-update-plan#feature/state-index-explicit-recovery
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { sameDocFileIdentity } = require('./DocFileIdentity.js');
const { resolveSafeDocWriteTarget } = require('./DocTargetResolver.js');
const { renderDocCreateContent } = require('./DocCreateRendering.js');
const { resolveCreateTemplateSupport } = require('./Template/TemplateFieldSchema.js');
const { parseMarkdownDocument } = require('./DocumentGate/MarkdownDocumentParser.js');
const { validateManagedDocumentContent } = require('./DocumentGate/DocumentGate.js');
const { STATE_DOC_SHARDS, validateStateDocIndex } = require('./StateDocSharding.js');
const { createDocSourceCapsule } = require('./DocIndexRecoveryOrigin.js');
const { checkDocumentNaming } = require('./Rules/ProjectPolicyRules.js');

async function renderStateIndexRecovery(context, options = {}) {
  const { targetPath, templateId, targetBytes, recordMap, records, prefixSpan, prefixBytes, manifestRawSha256, recoveryAt = '' } = options;
  const config = STATE_DOC_SHARDS[templateId];
  if (!config || !Buffer.isBuffer(targetBytes) || !Array.isArray(recordMap) || !Array.isArray(records)) {
    return { ok: false, code: 'recovery-render-input-invalid' };
  }
  if (!prefixSpan || !Number.isSafeInteger(prefixSpan.byteStart) || !Number.isSafeInteger(prefixSpan.byteEnd)
    || prefixSpan.byteStart < 0 || prefixSpan.byteEnd < prefixSpan.byteStart || prefixSpan.byteEnd > targetBytes.length
    || !Buffer.isBuffer(prefixBytes)
    || !targetBytes.subarray(prefixSpan.byteStart, prefixSpan.byteEnd).equals(prefixBytes)) {
    return { ok: false, code: 'recovery-render-preamble-span-invalid' };
  }
  const decoded = decodeUtf8(targetBytes);
  if (!decoded.ok) return decoded;
  const sourceDocument = await parseMarkdownDocument(decoded.text);
  const binding = resolveCreateTemplateSupport(context, templateId);
  if (!binding.ok) return { ok: false, code: 'recovery-template-unavailable', causeCode: binding.code };
  const fieldSchema = binding.fieldSchema;
  const dateTime = stableDateTime(sourceDocument.frontMatter?.data?.datetime);
  const grouped = groupRecords(recordMap, records);
  if (!grouped.ok || grouped.groups.length > config.maxRecentEntries) return { ok: false, code: 'recovery-render-shard-count-invalid' };
  if (grouped.groups[0].file !== recordMap[0]?.destination?.shardPath) return { ok: false, code: 'recovery-render-preamble-target-invalid' };
  grouped.groups[0].prefixBytes = prefixBytes;
  const shardTargets = [];
  const shardHashes = new Map();
  for (const group of grouped.groups) {
    const built = await renderShard(context, templateId, targetPath, group, fieldSchema, dateTime, sourceDocument.frontMatter?.data || {}, recoveryAt);
    if (!built.ok) return built;
    shardTargets.push({ file: group.file, operation: 'doc.create.apply', beforeHash: null, afterHash: hashBytes(built.bytes), beforeBytes: null, afterBytes: built.bytes });
    shardHashes.set(group.file, hashBytes(built.bytes));
  }
  const root = await renderRoot(context, templateId, targetPath, grouped.groups, shardHashes, fieldSchema, dateTime, sourceDocument.frontMatter?.data || {}, manifestRawSha256, recoveryAt);
  if (!root.ok) return root;
  const capsule = createDocSourceCapsule(targetBytes);
  if (!capsule.ok) return capsule;
  const indexTarget = {
    file: targetPath,
    operation: 'doc.update.apply',
    beforeHash: `sha256:${hashBytes(targetBytes)}`,
    afterHash: `sha256:${hashBytes(root.bytes)}`,
    beforeBytes: targetBytes,
    afterBytes: root.bytes,
  };
  const targets = [indexTarget, ...shardTargets.map((target) => ({
    ...target,
    beforeHash: null,
    afterHash: `sha256:${target.afterHash}`,
  }))];
  const gate = await validateRecoveryCandidates(context, targetPath, templateId, root.bytes, shardTargets, root.document);
  if (!gate.ok) return gate;
  return { ok: true, targets, sourceCapsule: capsule.value, fieldSchema, templateHash: binding.templateHash || '' };
}

async function renderShard(context, templateId, indexPath, group, fieldSchema, dateTime, sourceMetadata, recoveryAt) {
  const recordText = Buffer.concat([...(group.prefixBytes?.length ? [group.prefixBytes] : []), ...group.records.map((record) => record.bytes)]);
  const placeholder = `__AIAUDIT_RECOVERY_${hashBytes(recordText).slice(0, 24)}__`;
  if (recordText.includes(Buffer.from(placeholder, 'utf8'))) return { ok: false, code: 'recovery-render-placeholder-collision' };
  const title = templateId === 'ProgressV1'
    ? 'OpenFSN 进度历史分片，保存完整工作项原文、执行状态细节与来源线索（受管恢复）'
    : templateId === 'TaskListV1'
      ? 'OpenFSN 待办任务历史分片，保存完整任务原文、验收细节与状态变化依据（受管恢复）'
      : 'OpenFSN 根日志恢复分片，逐字节保存完整历史记录与原始内容（受管恢复）';
  const answers = commonAnswers(templateId, sourceMetadata, title, false, group.file, dateTime, recoveryAt);
  if (templateId === 'TaskListV1') answers.parent = `[根任务索引](${path.posix.relative(path.posix.dirname(group.file), indexPath)})`;
  if (templateId === 'LogV1') {
    answers.parent = `[根日志索引](${path.posix.relative(path.posix.dirname(group.file), indexPath)})`;
    answers.recordFormat = logRecordFormat();
  }
  answers[recentSectionId(templateId)] = placeholder;
  const rendered = await renderDocCreateContent(context, { file: group.file, answers, createdAt: dateTime }, fieldSchema);
  if (!rendered.validation?.ok) return { ok: false, code: 'recovery-render-template-invalid', diagnostics: rendered.validation?.missingSections || [] };
  const markdown = Buffer.from(rendered.markdown, 'utf8');
  const marker = Buffer.from(placeholder, 'utf8');
  const at = markdown.indexOf(marker);
  if (at < 0 || markdown.indexOf(marker, at + marker.length) >= 0) return { ok: false, code: 'recovery-render-placeholder-invalid' };
  const bytes = Buffer.concat([markdown.subarray(0, at), recordText, markdown.subarray(at + marker.length)]);
  return { ok: true, bytes };
}

async function renderRoot(context, templateId, targetPath, groups, shardHashes, fieldSchema, dateTime, sourceMetadata, manifestRawSha256, recoveryAt) {
  const title = templateId === 'ProgressV1'
    ? 'OpenFSN 根进度索引、近期摘要与受管历史分片恢复入口（长期维护版）'
    : templateId === 'TaskListV1'
      ? 'OpenFSN 根任务索引、近期摘要与受管任务分片恢复入口（长期维护版）'
      : 'OpenFSN 根日志索引，保留近期摘要并链接到逐字节恢复的历史分片';
  const answers = commonAnswers(templateId, sourceMetadata, title, true, targetPath, dateTime, recoveryAt);
  answers['metadata.id'] = String(sourceMetadata.id || path.posix.basename(targetPath, '.md'));
  answers['metadata.module'] = 'root';
  answers['metadata.status'] = String(sourceMetadata.status || 'active');
  answers['metadata.version'] = String(sourceMetadata.version || '1.0.2');
  const noun = { LogV1: '日志', ProgressV1: '进度', TaskListV1: '任务' }[templateId];
  answers['overview.purpose'] = `本索引保留 OpenFSN ${noun}的近期摘要，并以受管分片链接访问完整原始记录。恢复输入 SHA-256：${manifestRawSha256}。`;
  answers['overview.background'] = '历史索引曾缺少完整受管来源映射；本次恢复逐项绑定原始 UTF-8 字节跨度，并将完整记录写入新建分片。';
  answers['overview.targetAudience'] = '供 OpenFSN 维护者、审计者与后续协作者定位近期状态和完整历史记录。';
  answers['overview.scopeBoundary'] = '索引只保存紧凑入口；每个历史工作项的原始 H3 块及其表格行、列表项均保存在对应分片。';
  if (templateId !== 'LogV1') {
    answers.reconciliation = recoveryReconciliation(dateTime, recoveryAt);
    answers.statusLegend = '✅ 已落地；🟡 简化形态；❌ 未实现；📋 后续项。';
  } else {
    answers.recordFormat = logRecordFormat();
  }
  const currentGroup = templateId === 'LogV1' ? groups[0] : groups.at(-1);
  const recentSection = recentSectionId(templateId);
  const shardingPolicyLines = [
    `- index: summary=overview.purpose; recentEntries=${recentSection}; currentShard=shardingPolicy; rawSHA256=shardingPolicy`,
    `- currentShard: ${makeShardLink(targetPath, currentGroup.file, shardHashes.get(currentGroup.file))}`,
  ];
  if (templateId === 'LogV1') {
    for (const group of groups) {
      if (group.file === currentGroup.file) continue;
      shardingPolicyLines.push(`- 历史分片：${makeShardLink(targetPath, group.file, shardHashes.get(group.file))}`);
    }
  }
  answers.shardingPolicy = shardingPolicyLines.join('\n');
  const summaries = buildRecentSummaries(templateId, targetPath, groups, shardHashes);
  if (!summaries.ok) return summaries;
  answers[recentSection] = summaries.markdown;
  const rendered = await renderDocCreateContent(context, { file: targetPath, answers, createdAt: dateTime }, fieldSchema);
  if (!rendered.validation?.ok) return { ok: false, code: 'recovery-render-root-template-invalid', diagnostics: rendered.validation?.missingSections || [] };
  const bytes = Buffer.from(rendered.markdown, 'utf8');
  const document = await parseMarkdownDocument(rendered.markdown);
  return { ok: true, bytes, document };
}

function commonAnswers(templateId, sourceMetadata, title, isRoot, file, dateTime, recoveryAt) {
  const nouns = { LogV1: '日志', ProgressV1: '进度', TaskListV1: '任务' };
  const id = isRoot
    ? String(sourceMetadata.id || path.posix.basename(file, '.md'))
    : `recovery-${templateId === 'LogV1' ? 'log' : templateId === 'ProgressV1' ? 'progress' : 'tasklist'}-${hashBytes(Buffer.from(file)).slice(0, 12)}`;
  return {
    'metadata.id': id,
    'metadata.status': String(sourceMetadata.status || 'active'),
    'metadata.module': isRoot ? 'root' : 'recovery',
    'metadata.version': String(sourceMetadata.version || '1.0.2'),
    title,
    titleBody: `保存 OpenFSN ${nouns[templateId]}记录，供维护者核对来源并延续工作。`,
    'overview.purpose': `本文件保存 OpenFSN ${nouns[templateId]}记录，并保留可核验的原始内容。`,
    'overview.background': '历史记录经受管索引恢复流程迁入新分片，记录正文按原始 UTF-8 字节保留。',
    'overview.targetAudience': '供 OpenFSN 维护者与后续协作者阅读、核对和延续工作。',
    'overview.scopeBoundary': '本文只收录来源索引明确映射到此分片的完整 H3 工作项，不推断或补写记录内容。',
    ...(templateId === 'LogV1' ? { parent: isRoot ? '[项目协作入口](../../../AGENTS.md)' : '', recordFormat: logRecordFormat() } : {}),
    ...(templateId === 'TaskListV1' ? { parent: isRoot ? '[项目协作入口](../../../AGENTS.md)' : '' } : {}),
    ...(templateId !== 'LogV1' ? { reconciliation: recoveryReconciliation(dateTime, recoveryAt), statusLegend: '✅ 已落地；🟡 简化形态；❌ 未实现；📋 后续项。' } : {}),
  };
}

function recentSectionId(templateId) {
  return { LogV1: 'records', ProgressV1: 'itemStatus', TaskListV1: 'tasks' }[templateId];
}

function logRecordFormat() {
  return ['```markdown', '### YYYY-MM-DD-N [一句话标题]', '', '- 类型：feat', '- 摘要：一句话说明发生了什么。', '- 涉及：可选路径', '- 备注：可选补充。', '```'].join('\n');
}

function recoveryReconciliation(dateTime, recoveryAt) {
  return recoveryAt
    ? `${recoveryAt.slice(0, 10)}：恢复候选核对时点（Manifest recoveryAt）；按原始索引字节跨度逐项恢复记录，候选通过完整 Document Gate。`
    : `${dateTime.slice(0, 10)}：来源 metadata.datetime（历史索引时间）；恢复候选核对时点未由 manifest 声明。按原始索引字节跨度逐项恢复记录，候选通过完整 Document Gate。`;
}

function buildRecentSummaries(templateId, indexPath, groups, hashes) {
  if (templateId === 'LogV1') return buildLogRecentSummaries(indexPath, groups, hashes);
  const entries = [];
  for (const group of groups) {
    const first = group.records[0];
    const rawLines = first?.bytes?.toString('utf8').split(/\r?\n/) || [];
    const heading = rawLines[0] || '';
    if (!/^###\s+\S/.test(heading)) return { ok: false, code: 'recovery-summary-source-heading-missing' };
    const link = makeShardLink(indexPath, group.file, hashes.get(group.file));
    if (templateId === 'TaskListV1') {
      const fields = new Map();
      for (const line of rawLines.slice(1)) {
        const match = /^\s*-\s+(优先级|状态|关联项|验收)\s*[:：]\s*(.*?)\s*$/.exec(line);
        if (!match) continue;
        const values = fields.get(match[1]) || [];
        values.push(line.trim());
        fields.set(match[1], values);
      }
      for (const required of ['优先级', '状态', '验收']) {
        if ((fields.get(required) || []).length !== 1 || !fields.get(required)[0].replace(/^.*?[:：]\s*/, '').trim()) {
          return { ok: false, code: `recovery-summary-task-field-invalid-${required}` };
        }
      }
      if ((fields.get('关联项') || []).length > 1) return { ok: false, code: 'recovery-summary-task-field-duplicate-关联项' };
      const association = (fields.get('关联项') || []).filter((line) => line.replace(/^.*?[:：]\s*/, '').trim());
      entries.push([
        heading,
        ...(fields.get('优先级') || []),
        ...(fields.get('状态') || []),
        ...association,
        ...(fields.get('验收') || []),
        `- 分片：${link}`,
      ].join('\n'));
    } else {
      entries.push([heading, `- 分片：${link}`].join('\n'));
    }
  }
  return entries.length ? { ok: true, markdown: entries.join('\n\n') } : { ok: false, code: 'recovery-summary-empty' };
}

function buildLogRecentSummaries(indexPath, groups, hashes) {
  const entries = [];
  const records = groups.flatMap((group) => group.records);
  for (const record of records) {
    if (entries.length >= 10) break;
    const rawLines = record.bytes.toString('utf8').split(/\r?\n/);
    const heading = String(rawLines[0] || '').replace(/\r$/, '').trim();
    if (!/^###\s+\S/.test(heading)) return { ok: false, code: 'recovery-summary-source-heading-missing' };
    const fields = new Map();
    for (const line of rawLines.slice(1)) {
      const match = /^\s*-\s+(类型|摘要)\s*[:：]\s*(.*?)\s*$/.exec(line);
      if (!match) continue;
      const values = fields.get(match[1]) || [];
      values.push(match[2].trim());
      fields.set(match[1], values);
    }
    const types = fields.get('类型') || [];
    const summaries = fields.get('摘要') || [];
    if (types.length > 1 || (types.length === 1 && Array.from(types[0]).length > 40)) return { ok: false, code: 'recovery-summary-log-type-invalid' };
    if (summaries.length > 1) return { ok: false, code: 'recovery-summary-log-summary-invalid' };
    const type = types[0] || '恢复导航元数据';
    const summarySource = summaries[0] || '';
    const summary = summarySource
      ? truncateText(summarySource, 180)
      : '恢复导航元数据；历史原文未提供类型/摘要，原文见分片';
    const shardLink = makeShardLink(indexPath, record.shardPath, hashes.get(record.shardPath));
    const entry = [heading, `- 类型：${type}`, `- 摘要：${summary}`, `- 分片：${shardLink}`].join('\n');
    const next = [...entries, entry].join('\n\n');
    if (next.length > 1800) break;
    entries.push(entry);
  }
  return entries.length ? { ok: true, markdown: entries.join('\n\n') } : { ok: false, code: 'recovery-summary-empty' };
}

function truncateText(value, maximum) {
  const characters = Array.from(String(value || ''));
  return characters.length <= maximum ? characters.join('') : `${characters.slice(0, maximum - 1).join('')}…`;
}

function groupRecords(recordMap, records) {
  const fileOrder = [...new Set(recordMap.map((entry) => entry.destination.shardPath))];
  if (fileOrder.length === 0) return { ok: false, code: 'recovery-render-no-targets' };
  const groups = fileOrder.map((file) => ({
    file,
    records: records.filter((record) => record.shardPath === file).sort((left, right) => left.recordOrdinal - right.recordOrdinal),
  }));
  if (groups.some((group) => group.records.length === 0
    || group.records.some((record, index) => record.recordOrdinal !== index))) return { ok: false, code: 'recovery-render-order-invalid' };
  return { ok: true, groups };
}

async function validateRecoveryCandidates(context, targetPath, templateId, indexBytes, shardTargets, document) {
  const parsedIndex = document || await parseMarkdownDocument(indexBytes.toString('utf8'));
  const errors = [];
  const documentMap = { [targetPath]: { metadata: parsedIndex.frontMatter?.data || {} } };
  for (const target of shardTargets) {
    const gate = await validateManagedDocumentContent(context, target.file, target.afterBytes.toString('utf8'));
    if (!gate.ok) errors.push(...(gate.diagnostics || []));
    const parsed = await parseMarkdownDocument(target.afterBytes.toString('utf8'));
    documentMap[target.file] = { metadata: parsed.frontMatter?.data || {} };
  }
  const naming = checkDocumentNaming({ ...context, documentMap,
    changedFiles: [{ path: targetPath, status: 'M' }, ...shardTargets.map((target) => ({ path: target.file, status: 'A' }))] });
  errors.push(...(naming || []).filter((item) => item.level === 'failure'));
  const validationRoot = createValidationRoot(context.root);
  if (!validationRoot.ok) return validationRoot;
  try {
    for (const target of shardTargets) {
      const absolute = path.join(validationRoot.path, ...target.file.split('/'));
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, target.afterBytes, { flag: 'wx' });
    }
    const stateFailures = validateStateDocIndex({
      repoRoot: validationRoot.path,
      indexFile: path.join(validationRoot.path, ...targetPath.split('/')),
      templateId,
      document: parsedIndex,
      gateConfig: context.config,
    });
    errors.push(...stateFailures.map((item) => ({ id: `document-gate.${item.code}`, message: item.message })));
    const virtualFile = path.relative(path.resolve(context.root), path.join(validationRoot.path, 'recovery-index-preview.md'))
      .split(path.sep).join('/');
    const indexGate = await validateManagedDocumentContent(context, virtualFile, indexBytes.toString('utf8'));
    if (!indexGate.ok) errors.push(...(indexGate.diagnostics || []));
  } catch (error) {
    errors.push({ id: 'document-gate.recovery-validation-failed', message: `候选隔离校验失败：${error.code || error.message}` });
  } finally {
    removeValidationRoot(validationRoot);
  }
  return errors.length ? { ok: false, code: 'recovery-candidate-gate-failed', diagnostics: errors } : { ok: true };
}

function createValidationRoot(repoRoot) {
  const root = path.resolve(repoRoot);
  const temp = path.join(root, 'temp');
  try {
    const stat = fs.lstatSync(temp);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return { ok: false, code: 'recovery-validation-temp-unsafe' };
    const created = fs.mkdtempSync(path.join(temp, 'aiaudit-state-index-recovery-'));
    const identity = captureDirectoryIdentity(created);
    if (!identity) return { ok: false, code: 'recovery-validation-temp-unsafe' };
    return { ok: true, path: created, temp, identity, root };
  } catch (error) {
    return { ok: false, code: 'recovery-validation-temp-unavailable', causeCode: error?.code || '' };
  }
}

function removeValidationRoot(value) {
  if (!value?.ok) return;
  const current = captureDirectoryIdentity(value.path);
  if (current && sameDirectoryIdentity(current, value.identity) && isInside(value.temp, value.path)) {
    fs.rmSync(value.path, { recursive: true, force: true });
  }
}

function inspectRecoveryDestinations(repoRoot, shardFiles, indexFile) {
  const rootReal = fs.realpathSync.native ? fs.realpathSync.native(path.resolve(repoRoot)) : fs.realpathSync(path.resolve(repoRoot));
  const statesByPath = new Map();
  const directories = new Set();
  for (const file of shardFiles) {
    const target = resolveSafeDocWriteTarget({ root: rootReal, file, create: false });
    if (target.ok) return { ok: false, code: 'recovery-destination-exists' };
    if (!['doc-parent-missing', 'doc-target-missing'].includes(target.code)) return { ok: false, code: 'recovery-destination-unsafe', causeCode: target.code };
  }
  for (const file of [indexFile, ...shardFiles]) {
    const parts = path.posix.dirname(file).split('/');
    for (let length = 1; length <= parts.length; length += 1) directories.add(parts.slice(0, length).join('/'));
  }
  for (const length of [1, 2, 3]) directories.add(['.openfsn', '.openfsn/aiaudit', '.openfsn/aiaudit/doc-ops'][length - 1]);
  const ordered = [...directories].sort((left, right) => left.split('/').length - right.split('/').length || left.localeCompare(right));
  for (const relative of ordered) {
    const parent = path.posix.dirname(relative);
    if (parent !== '.' && statesByPath.get(parent)?.exists === false) {
      statesByPath.set(relative, { path: relative, exists: false, identity: null });
      continue;
    }
    const absolute = path.join(rootReal, ...relative.split('/'));
    try {
      const stat = fs.lstatSync(absolute, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink()) return { ok: false, code: 'recovery-directory-unsafe' };
      const actual = fs.realpathSync.native ? fs.realpathSync.native(absolute) : fs.realpathSync(absolute);
      if (!isInside(rootReal, actual)) return { ok: false, code: 'recovery-directory-unsafe' };
      statesByPath.set(relative, { path: relative, exists: true, identity: directoryIdentity(stat) });
    } catch (error) {
      if (error?.code !== 'ENOENT') return { ok: false, code: 'recovery-directory-unreadable', causeCode: error?.code || '' };
      statesByPath.set(relative, { path: relative, exists: false, identity: null });
    }
  }
  const states = ordered.map((relative) => statesByPath.get(relative));
  const parents = states.map((item) => ({
    path: item.path,
    expectedExists: item.exists,
    expectedIdentity: item.exists ? item.identity : null,
  }));
  return { ok: true, parents, states };
}

function readRecoveryOutputBytes(repoRoot, file) {
  const safe = resolveSafeDocWriteTarget({ root: repoRoot, file, create: false });
  if (!safe.ok) return { ok: false, code: safe.code };
  let descriptor;
  try {
    // 同一文件的路径与句柄身份须保留 inode 精度。
    const before = fs.lstatSync(safe.absolute, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) return { ok: false, code: 'recovery-output-unsafe' };
    descriptor = fs.openSync(safe.absolute, fs.constants.O_RDONLY | Number(fs.constants.O_NOFOLLOW || 0));
    const opened = fs.fstatSync(descriptor, { bigint: true });
    const bytes = fs.readFileSync(descriptor);
    const closed = fs.fstatSync(descriptor, { bigint: true });
    const after = fs.lstatSync(safe.absolute, { bigint: true });
    if (!sameDocFileIdentity(before, after) || !sameDocFileIdentity(opened, closed)
      || !sameDocFileIdentity(closed, after, { crossStatApis: true }) || BigInt(bytes.length) !== opened.size) {
      return { ok: false, code: 'recovery-output-unstable' };
    }
    return { ok: true, bytes };
  } catch (error) { return { ok: false, code: 'recovery-output-unreadable', causeCode: error?.code || '' }; }
  finally { if (descriptor !== undefined) try { fs.closeSync(descriptor); } catch {} }
}
function readRecoveryProofBytes(repoRoot, file) {
  if (!/^\.openfsn\/aiaudit\/doc-ops\/docop_[A-Za-z0-9_-]{8,160}\.json$/.test(file)) return { ok: false, code: 'recovery-proof-path-invalid' };
  const root = fs.realpathSync.native ? fs.realpathSync.native(path.resolve(repoRoot)) : fs.realpathSync(path.resolve(repoRoot));
  const absolute = path.join(root, ...file.split('/'));
  let descriptor;
  try {
    let cursor = root;
    for (const part of file.split('/').slice(0, -1)) {
      cursor = path.join(cursor, part);
      const stat = fs.lstatSync(cursor, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink()) return { ok: false, code: 'recovery-proof-path-unsafe' };
    }
    const before = fs.lstatSync(absolute, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > 1024n * 1024n) {
      return { ok: false, code: 'recovery-proof-path-unsafe' };
    }
    descriptor = fs.openSync(absolute, fs.constants.O_RDONLY | Number(fs.constants.O_NOFOLLOW || 0));
    const opened = fs.fstatSync(descriptor, { bigint: true });
    const bytes = fs.readFileSync(descriptor);
    const closed = fs.fstatSync(descriptor, { bigint: true });
    const after = fs.lstatSync(absolute, { bigint: true });
    if (!sameDocFileIdentity(before, after) || !sameDocFileIdentity(opened, closed)
      || !sameDocFileIdentity(closed, after, { crossStatApis: true }) || BigInt(bytes.length) !== opened.size) {
      return { ok: false, code: 'recovery-proof-read-unstable' };
    }
    return { ok: true, bytes };
  } catch (error) { return { ok: false, code: 'recovery-proof-unreadable', causeCode: error?.code || '' }; }
  finally { if (descriptor !== undefined) try { fs.closeSync(descriptor); } catch {} }
}
function captureDirectoryIdentity(file) {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    return { dev: String(stat.dev), ino: String(stat.ino), nlink: String(stat.nlink) };
  } catch { return null; }
}

function sameDirectoryIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.nlink === right.nlink;
}

function directoryIdentity(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

function makeShardLink(indexPath, shardPath, rawHash) {
  const relative = path.posix.relative(path.posix.dirname(indexPath), shardPath);
  return `[恢复分片](${relative}); rawSHA256=${rawHash}`;
}

function decodeUtf8(bytes) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return Buffer.from(text, 'utf8').equals(bytes) ? { ok: true, text } : { ok: false, code: 'recovery-target-encoding-invalid' };
  } catch { return { ok: false, code: 'recovery-target-encoding-invalid' }; }
}

function stableDateTime(value) {
  const text = String(value || '');
  return Number.isFinite(Date.parse(text)) ? new Date(text).toISOString() : '2000-01-01T00:00:00.000Z';
}

function hashBytes(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function isInside(root, value) {
  const relative = path.relative(root, value);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

module.exports = {
  inspectRecoveryDestinations,
  readRecoveryOutputBytes,
  readRecoveryProofBytes,
  renderStateIndexRecovery,
};
