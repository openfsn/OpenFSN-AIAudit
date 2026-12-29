// @aiep managed-update-receipt-lifecycle-plan#feature/lifecycle-repair
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseMarkdownDocument, parseHeadingBracketSuffix } = require('./DocumentGate/MarkdownDocumentParser.js');
const { readMarkdownLinesOutsideFencedCode } = require('./DocumentGate/DocumentTemplateQuality.js');
const { getDocumentGateConfig, getTemplateConfig, getMarkdownLengthGovernanceConfig } = require('./DocumentGate/DocumentGateConfig.js');
const { scanHeadings } = require('./DocSectionLocator.js');
const { hashRawDocumentContent } = require('./DocOperationProof.js');
const { readCloseoutReceipt, classifyCloseoutReceiptFailure, inspectCloseoutReceipt } = require('./Acceptance/AcceptanceCloseoutReceipt.js');
const { readAcceptanceProof } = require('./Acceptance/AcceptanceProofStore.js');
const { withAcceptanceEvidenceDecodeScope } = require('./Acceptance/AcceptanceEvidenceDecodeScope.js');
const { resolveAcceptanceCommand, listApplicableAcceptanceCommandIds, listAcceptanceCommandTargetFiles } = require('./Acceptance/AcceptanceProofRunner.js');
const { captureAcceptanceDeltaSnapshots } = require('./Acceptance/AcceptanceProofFreshness.js');
const { checkPlanCodeTestProofsBatch } = require('./Rules/PlanAcceptanceRules.js');
const { normalizeTrackingItem } = require('./DocumentGate/DocumentGate.js');
const { getAcceptanceObligations, collectAcceptanceRetirementDependencies, createAcceptanceRetirementDependencyGuard } = require('./Acceptance/AcceptanceObligations.js');
const { readSafeRetirementBytes } = require('./Acceptance/AcceptanceRetirementReceipt.js');
const { createDocRawChainReader, acceptanceRecordId, matchesGitPlan, hasManagedRawChain, matchesManagedCreate,
  readCloseoutHistoryEdge, isTrustedCloseoutHistoryEdge, isTrustedReplacementWitness } = require('./DocManagedRawChain.js');

function failure(code, message) { return { ok: false, code, message }; }

class AcceptanceDependencyCaptureError extends Error {
  constructor(code, commandId, stage) {
    super('验收事务依赖捕获失败。');
    this.causeCode = /^E_ACCEPTANCE_[A-Z_]{1,80}$/.test(code) ? code : 'E_ACCEPTANCE_DEPENDENCY_CAPTURE';
    this.causeCommandId = commandId;
    this.causeStage = stage;
  }
}

function acceptanceDependencyFailureDetails(error) {
  // 只公开本模块构造的协议字段，未知异常不得回显 message、stack 或任意 code。
  if (!(error instanceof AcceptanceDependencyCaptureError)) {
    return { causeCode: 'E_ACCEPTANCE_DEPENDENCY_CAPTURE', causeStage: 'dependency-capture' };
  }
  return { causeCode: error.causeCode, causeCommandId: error.causeCommandId, causeStage: error.causeStage };
}

async function inspectUpdateAcceptance(context, file, markdown) {
  const parsed = await parseMarkdownDocument(markdown);
  return withAcceptanceEvidenceDecodeScope(() => inspectParsedUpdateAcceptance(context, file, markdown, parsed));
}

function inspectParsedUpdateAcceptance(context, file, markdown, parsed) {
  const gateConfig = getDocumentGateConfig(context.config);
  if (parsed.frontMatter?.data?.template !== 'PlanV1' || !gateConfig.acceptanceCommands?.enabled) return { ok: true, records: [] };
  const obligations = getAcceptanceObligations(context, file, parsed, { gateConfig, markdown });
  if (!obligations.ok) return obligations;
  const retiredRecords = new Set(obligations.retiredRecordIds);
  const applicable = obligations.effectiveApplicableIds;
  const required = obligations.effectiveRequiredIds;
  const requiresCloseout = applicable.length > 0 || required.length > 0;
  const records = (parsed.acceptanceItems || []).filter((item) => item.evidence?.invalidatedBy === 'doc-update'
    || (item.status === 'pass' && (requiresCloseout || item.evidence?.commandId || item.evidence?.receiptRef || item.evidence?.proofRef)))
    .filter((item) => !retiredRecords.has(item.id));
  const rawHash = hashRawDocumentContent(markdown);
  const rawChain = createDocRawChainReader(context, file);
  // 仅在解析后的本次同步检查内复用，下一次检查重新核验原件。
  const chainResults = new Map();
  const matchesRawChain = (fromHash) => {
    const key = JSON.stringify([fromHash, rawHash, parsed.acceptanceItems]);
    if (!chainResults.has(key)) chainResults.set(key, rawChain.hasManagedRawChain(fromHash, rawHash, parsed.acceptanceItems));
    return chainResults.get(key);
  };
  const receipts = new Map();
  const proofHashes = new Map();
  const anchoredCommands = new Set();
  const freshCommands = new Set();
  if (records.length === 0 && applicable.length > 0
    && !rawChain.matchesGitPlan(rawHash) && !matchesRawChain('')
    && !rawChain.matchesManagedCreate(rawHash)) return failure('doc-update-acceptance-baseline-unverified', '验收目标原始字节没有可信 Git/create/apply 基线，拒绝通过删除验收记录隐藏直接编辑。');
  for (const item of records) {
    const evidence = item.evidence || {};
    if (evidence.receiptRef || evidence.receiptId) {
      const loaded = readCloseoutReceipt({ repoRoot: context.root, receiptRef: evidence.receiptRef });
      if (!loaded.ok) return loaded;
      const receipt = loaded.receipt;
      const inspected = inspectCloseoutReceipt({ repoRoot: context.root, engineRoot: context.engineRoot, entryFile: context.entryFile,
        gateConfig, targetPlan: file, currentPlanHash: receipt.planAfterHash, evidence, receipt });
      const history = inspected.history;
      if (!history.ok) return history;
      if (item.id !== acceptanceRecordId(receipt.receiptId)) return failure('E_CLOSEOUT_RECEIPT_EVIDENCE', '验收记录 ID 与 receipt 不匹配。');
      const anchored = rawHash === receipt.planAfterHash || matchesRawChain(receipt.planAfterHash);
      const validated = inspected.validation;
      const staleReason = validated.ok
        ? (rawHash !== receipt.planAfterHash ? 'FRESHNESS' : '')
        : classifyCloseoutReceiptFailure(validated.code);
      if (!validated.ok && !staleReason) return validated;
      receipts.set(item.id, {
        hash: receipt.planAfterHash,
        fresh: validated.ok && rawHash === receipt.planAfterHash,
        anchored,
        staleReason,
        staleCode: validated.ok && rawHash !== receipt.planAfterHash ? 'E_CLOSEOUT_RECEIPT_FRESHNESS' : (validated.code || ''),
        receiptRawHash: loaded.rawHash,
        proofRawHash: history.proofRawHash,
      });
      if (item.status === 'pass' && validated.ok && rawHash === receipt.planAfterHash) freshCommands.add(evidence.commandId);
      if (anchored && (item.status === 'pass' || evidence.invalidatedBy === 'doc-update')) anchoredCommands.add(evidence.commandId);
    } else if (evidence.proofRef) {
      const proof = readAcceptanceProof({ repoRoot: context.root, proofRef: evidence.proofRef });
      if (!proof.ok || !evidence.proofHash || evidence.proofHash !== proof.proof.proofHash
        || !evidence.commandId || evidence.commandId !== proof.proof.commandId
        || !evidence.commandSpecHash || evidence.commandSpecHash !== proof.proof.commandSpecHash
        || !evidence.scope || evidence.scope !== proof.proof.scope?.semanticId
        || proof.proof.ok !== true || proof.proof.status !== 'passed' || proof.proof.exitCode !== 0) {
        return failure('E_ACCEPTANCE_PROOF_BINDING', '旧验收记录与其 proof 引用不匹配，拒绝迁移。');
      }
      proofHashes.set(item.id, proof.rawHash);
    }
  }
  const activeRecords = records.filter((item) => {
    const commands = item.evidence.commandId ? [item.evidence.commandId] : (required.length ? required : applicable);
    const coverage = receipts.has(item.id) ? freshCommands : anchoredCommands;
    return !(item.status !== 'pass' && item.evidence.invalidatedBy === 'doc-update' && commands.length > 0 && commands.every((id) => coverage.has(id)));
  });
  let promotionAllowed = activeRecords.length > 0;
  for (const item of activeRecords) {
    const receipt = receipts.get(item.id);
    if (receipt) {
      promotionAllowed &&= item.status === 'pass' && receipt.fresh;
      if (!receipt.anchored) {
        return failure('E_CLOSEOUT_RECEIPT_PLAN_DRIFT', '当前原始字节既不匹配旧 receipt，也没有完整受管 apply 原始哈希链，拒绝更新。');
      }
    } else {
      promotionAllowed = false;
      if (!rawChain.matchesGitPlan(rawHash) && !matchesRawChain('')) return failure('doc-update-acceptance-baseline-unverified', '缺凭证的旧验收仅允许从 Git 原始字节基线或其受管 apply 链撤销，拒绝洗白直接编辑。');
    }
  }
  return { ok: true, records: activeRecords, rawHash, promotionAllowed, receipts, proofHashes, obligations };
}

function createAcceptanceMigrationGuard(context, session, records, commandIds, proofFile, expectedCommandStates = [], retirementDependencies = [], configurationDependency = null, options = {}) {
  const gateConfig = getDocumentGateConfig(context.config);
  const retirementGuard = createAcceptanceRetirementDependencyGuard(context, [...retirementDependencies, ...(configurationDependency ? [configurationDependency] : [])]);
  const refs = new Map();
  for (const item of records) {
    for (const [ref, expectedHash] of [[item.receiptRef, item.receiptRawHash], [item.proofRef, item.proofRawHash]]) {
      if (!ref) continue;
      if (!/^\.openfsn\/aiaudit\/TrustLoop\/(?:AcceptanceCloseoutReceipts|AcceptanceProofs)\/[a-f0-9]{64}\.json$/.test(ref)
        || !/^sha256:[a-f0-9]{64}$/.test(String(expectedHash || ''))) throw new AcceptanceDependencyCaptureError('E_ACCEPTANCE_EVIDENCE_UNBOUND', '', 'evidence-binding');
      if (refs.has(ref) && refs.get(ref) !== expectedHash) throw new AcceptanceDependencyCaptureError('E_ACCEPTANCE_EVIDENCE_AMBIGUOUS', '', 'evidence-binding');
      refs.set(ref, expectedHash);
    }
  }
  const bytes = [...refs].map(([ref, hash]) => ({ ref, hash }));
  const commandRequirements = [...new Set(commandIds)].map((commandId) => ({
    commandId, expected: expectedCommandStates.find((item) => item.commandId === commandId),
  }));
  const readCommandStates = () => commandRequirements.map(({ commandId, expected }) => {
    const { resolution, captured: current } = captureAcceptanceCommandInput(context, commandId, session.file);
    return { commandId, expected, resolution, current, drifted: !expected || !current.ok || JSON.stringify(current.state) !== JSON.stringify(expected) };
  });
  const commandStates = readCommandStates();
  if (commandStates.some((item) => item.drifted)) {
    return () => failure('doc-update-acceptance-dependency-drift', '验收命令解析状态或相关配置在预览后变化。');
  }
  const capture = (states, journalRef, temporaryRef, additionalPaths = []) => {
    const commands = states.map(({ commandId, resolution: command, current }) => {
      if (!command.ok && command.code === 'E_ACCEPTANCE_COMMAND_UNKNOWN') return { value: `unknown:${current.state.relatedConfigHash}` };
      if (!command.ok) throw new AcceptanceDependencyCaptureError(command.code, commandId, 'command-resolution');
      return { commandId, command: command.command, options: { repoRoot: context.root, engineRoot: context.engineRoot, entryFile: context.entryFile,
        command: command.command, allowedPath: session.file, allowedPaths: [session.file, proofFile, ...(journalRef ? [journalRef] : []), ...(temporaryRef ? [temporaryRef] : []), ...additionalPaths],
        peerTargetPlans: options.peerTargetPlans === undefined
          ? listAcceptanceCommandTargetFiles(gateConfig).filter((item) => item !== session.file) : options.peerTargetPlans } };
    });
    const results = captureAcceptanceDeltaSnapshots(commands.filter((item) => item.command).map((item) => item.options));
    let index = 0;
    return commands.map((item) => {
      if (!item.command) return item.value;
      const result = results[index++];
      if (!result.ok) throw new AcceptanceDependencyCaptureError(result.code, item.commandId, 'snapshot');
      const { allowedPath, allowedPaths, snapshotHash, ...environment } = result.snapshot;
      return JSON.stringify({ commandSpecHash: item.command.commandSpecHash, environment });
    });
  };
  const snapshots = capture(commandStates);
  return (transaction) => {
    try {
      const retired = retirementGuard();
      if (!retired.ok) return retired;
      for (const item of bytes) {
        const loaded = item.ref.includes('/AcceptanceCloseoutReceipts/')
          ? readCloseoutReceipt({ repoRoot: context.root, receiptRef: item.ref })
          : readAcceptanceProof({ repoRoot: context.root, proofRef: item.ref });
        if (!loaded.ok || loaded.rawHash !== item.hash) return failure('doc-update-acceptance-dependency-drift', '验收原件在预览后或事务提交期间变化。');
      }
      const currentCommandStates = readCommandStates();
      if (currentCommandStates.some((item) => item.drifted)) return failure('doc-update-acceptance-dependency-drift', '验收命令解析状态或相关配置在预览后或事务期间变化。');
      if (!/^\.openfsn\/aiaudit\/doc-transactions\/doctx_[a-f0-9]{16}\.json$/.test(transaction.journalRef || '')) return failure('doc-update-acceptance-dependency-drift', '无法定位本事务journal。');
      if (!String(transaction.temporaryRef || '').startsWith(`${session.file}.tmp-`) || !/\.tmp-\d+-\d+-[a-f0-9]{8}$/.test(transaction.temporaryRef)) return failure('doc-update-acceptance-dependency-drift', '无法定位本事务目标临时文件。');
      const additionalPaths = [];
      if (Object.hasOwn(transaction, 'proofTemporaryRef') || Object.hasOwn(transaction, 'rollbackTemporaryRef')) {
        const journalId = transaction.journalRef.split('/').pop().slice(0, -'.json'.length);
        if (!/^\.openfsn\/aiaudit\/doc-ops\/docop_[a-zA-Z0-9_-]+\.json$/.test(proofFile)
          || transaction.proofTemporaryRef !== `${proofFile}.${journalId}.candidate`
          || transaction.rollbackTemporaryRef !== transaction.journalRef.replace(/\.json$/, '.before')) {
          return failure('doc-update-acceptance-dependency-drift', '本事务 proof 候选与回滚临时路径缺失或绑定不一致。');
        }
        additionalPaths.push(transaction.proofTemporaryRef, transaction.rollbackTemporaryRef);
      }
      const current = capture(currentCommandStates, transaction.journalRef, transaction.temporaryRef, additionalPaths);
      if (current.some((item, index) => item !== snapshots[index])) return failure('doc-update-acceptance-dependency-drift', '验收源码、scope 或引擎依赖在事务期间变化。');
      return { ok: true };
    } catch { return failure('doc-update-acceptance-dependency-drift', '验收依赖无法安全复核。'); }
  };
}

function captureAcceptanceCommandState(context, commandId, file) {
  return captureAcceptanceCommandInput(context, commandId, file).captured;
}

function captureAcceptanceCommandInput(context, commandId, file) {
  const gateConfig = getDocumentGateConfig(context.config);
  const resolution = resolveAcceptanceCommand({ repoRoot: context.root, commandId, gateConfig });
  return { resolution, captured: describeAcceptanceCommandState(gateConfig, commandId, file, resolution) };
}

function describeAcceptanceCommandState(gateConfig, commandId, file, resolution) {
  if (resolution.ok) return { ok: true, state: { commandId, resolution: 'resolved', commandSpecHash: resolution.command.commandSpecHash } };
  if (resolution.code !== 'E_ACCEPTANCE_COMMAND_UNKNOWN') return { ok: false, code: resolution.code };
  const profile = gateConfig.commandProfile || {};
  const commands = profile.commands && typeof profile.commands === 'object' ? profile.commands : {};
  const acceptance = gateConfig.acceptanceCommands || {};
  const legacyCommands = acceptance.commands && typeof acceptance.commands === 'object' ? acceptance.commands : {};
  const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const relatedConfig = {
    profileEnabled: profile.enabled === true,
    commandPresent: has(commands, commandId),
    command: has(commands, commandId) ? commands[commandId] : null,
    acceptanceEnabled: acceptance.enabled === true,
    required: Array.isArray(acceptance.requiredCommandIds) && acceptance.requiredCommandIds.includes(commandId),
    legacyPresent: has(legacyCommands, commandId),
    legacyCommand: has(legacyCommands, commandId) ? legacyCommands[commandId] : null,
    applicable: listApplicableAcceptanceCommandIds(gateConfig, file).includes(commandId),
  };
  return {
    ok: true,
    state: {
      commandId,
      resolution: 'unknown',
      code: resolution.code,
      relatedConfigHash: hashRawDocumentContent(JSON.stringify(relatedConfig)),
    },
  };
}

async function migrateUpdateAcceptance(context, session, original, markdown) {
  const inspected = await inspectUpdateAcceptance(context, session.file, original);
  if (!inspected.ok) return { ...inspected, markdown };
  const parsed = await parseMarkdownDocument(markdown);
  const oldFeatures = await parseMarkdownDocument(original);
  for (const retired of inspected.obligations?.retirements || []) {
    const previous = oldFeatures.acceptanceItems.find((item) => item.id === retired.recordId);
    const next = parsed.acceptanceItems.filter((item) => item.id === retired.recordId);
    if (!previous || next.length !== 1 || next[0].text !== previous.text || next[0].status !== previous.status) {
      return failure('E_ACCEPTANCE_RETIREMENT_BINDING', '普通受管更新不得移除或改写已正式退役的历史凭证记录。');
    }
  }
  const retirementDependencies = collectAcceptanceRetirementDependencies(context, inspected.obligations?.retirements || []);
  if (!retirementDependencies.ok) return { ...retirementDependencies, markdown };
  if (inspected.records.length === 0 && retirementDependencies.rawRefs.length === 0) return { ...inspected, markdown };
  const configurationDependency = retirementDependencies.rawRefs.length ? captureAcceptanceConfigurationDependency(context) : null;
  const promotions = (parsed.featureItems || []).filter((item) => item.status === 'done' && !(oldFeatures.featureItems || []).some((old) => old.id === item.id && old.status === 'done'));
  if (promotions.length > 0) {
    const diagnostics = [];
    const codeTestProofChecks = [];
    for (const feature of promotions) {
      const normalized = normalizeTrackingItem(feature);
      const tests = normalized.evidence.tests;
      const type = String(normalized.evidence.type || 'code').trim().toLowerCase() || 'code';
      if (type === 'code' && (!tests.length || !normalized.evidence.files.length)) diagnostics.push({ id: 'document-rules.done-code-binding-missing' });
      if (type === 'code') codeTestProofChecks.push({ feature: normalized, testPaths: tests });
    }
    checkPlanCodeTestProofsBatch(context, session.file, codeTestProofChecks, oldFeatures.acceptanceItems.map(normalizeTrackingItem), diagnostics);
    if (!inspected.promotionAllowed || diagnostics.length > 0) return failure('doc-update-acceptance-promotion-forbidden', '新增 done 必须已有精确绑定当前原始字节、代码与测试的 fresh receipt；变更后仍需重跑收口。');
  }
  if ((parsed.acceptanceItems || []).some((item) => item.status === 'pass' && !inspected.records.some((old) => old.id === item.id && old.text === item.text))) {
    return failure('doc-update-acceptance-promotion-forbidden', '待重验收迁移不能新增或改写 pass 声明。');
  }
  const visible = readMarkdownLinesOutsideFencedCode(markdown);
  const lines = markdown.split('\n');
  const expandedLines = new Set();
  for (const item of inspected.records) {
    const updated = (parsed.acceptanceItems || []).find((candidate) => candidate.id === item.id);
    if (!updated) return failure('doc-update-acceptance-record-missing', '未重新收口前不得移除撤销中的验收记录。');
    for (const field of item.evidence.receiptRef || item.evidence.receiptId ? ['receiptRef', 'receiptId', 'proofRef', 'proofHash', 'commandSpecHash', 'commandId', 'scope'] : []) {
      if (item.evidence[field] && updated.evidence[field] !== item.evidence[field]) return failure('E_CLOSEOUT_RECEIPT_EVIDENCE', '迁移不得删除或改写旧验收的凭证绑定。');
    }
    const matches = visible.flatMap((line, index) => line.trim() === `- ${updated.text}` ? [index] : []);
    if (matches.length > 1) return failure('doc-update-acceptance-record-ambiguous', '验收记录位置重复，拒绝迁移。');
    if (matches.length === 1 && updated.evidence.invalidatedBy !== 'doc-update') {
      lines[matches[0]] = lines[matches[0]].replace(/(:\s*)pass:/, '$1pending:').replace(/;\s*datetime=/, '; invalidatedBy=doc-update; datetime=');
      expandedLines.add(lines[matches[0]].trim());
    }
  }
  let migrated = lines.join('\n');
  let after = await parseMarkdownDocument(migrated);
  const organized = organizeMigratedAcceptance(context, parsed, after, lines, expandedLines);
  if (organized !== migrated) {
    migrated = organized;
    after = await parseMarkdownDocument(migrated);
  }
  const retiredIds = new Set(inspected.obligations?.retiredRecordIds || []);
  const pendingRecords = (after.acceptanceItems || []).filter((item) => item.evidence?.invalidatedBy === 'doc-update' && !retiredIds.has(item.id));
  if (inspected.records.some((old) => !pendingRecords.some((item) => item.id === old.id && item.status !== 'pass'))) return failure('doc-update-acceptance-invalidation-incomplete', '旧验收未形成完整非pass撤销标记，拒绝迁移。');
  const commit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: context.root, encoding: 'utf8' });
  const rerunCommandIds = [...new Set([
    ...inspected.records.map((item) => item.evidence?.commandId).filter(Boolean),
    ...(inspected.obligations?.effectiveRequiredIds || []),
    ...(inspected.obligations?.effectiveApplicableIds || []),
  ].filter(Boolean))];
  const commandStates = [];
  for (const commandId of rerunCommandIds) {
    const captured = captureAcceptanceCommandState(context, commandId, session.file);
    if (!captured.ok) return failure('doc-update-acceptance-dependency-invalid', `无法安全绑定 commandId=${commandId} 的当前配置解析状态。`);
    commandStates.push(captured.state);
  }
  const invalidatedReceipts = inspected.records.map((item) => {
    const receipt = inspected.receipts.get(item.id) || {};
    return {
      recordId: item.id,
      ...item.evidence,
      staleReason: receipt.staleReason || 'FRESHNESS',
      staleCode: receipt.staleCode || '',
      ...(receipt.receiptRawHash ? { receiptRawHash: receipt.receiptRawHash } : {}),
      ...((receipt.proofRawHash || inspected.proofHashes.get(item.id)) ? { proofRawHash: receipt.proofRawHash || inspected.proofHashes.get(item.id) } : {}),
    };
  });
  const migration = {
    finalAcceptanceRequired: true,
    baseRawHash: inspected.rawHash,
    baselineCommit: commit.status === 0 ? commit.stdout.trim() : '',
    invalidatedReceipts,
    rerunCommandIds,
    commandStates,
    ...(retirementDependencies.rawRefs.length ? { retirementDependencies: retirementDependencies.rawRefs, configurationDependency } : {}),
    pendingRecords: pendingRecords.map((item) => {
      const invalidated = invalidatedReceipts.find((record) => record.recordId === item.id) || {};
      return {
        ...invalidated,
        ...item.evidence,
        recordId: item.id,
        staleReason: invalidated.staleReason || 'FRESHNESS',
        staleCode: invalidated.staleCode || '',
        ...(invalidated.receiptRawHash ? { receiptRawHash: invalidated.receiptRawHash } : {}),
        ...(invalidated.proofRawHash ? { proofRawHash: invalidated.proofRawHash } : {}),
      };
    }),
  };
  return { ok: true, markdown: migrated, acceptanceMigration: migration };
}

function organizeMigratedAcceptance(context, before, after, lines, expandedLines) {
  if (expandedLines.size === 0) return lines.join('\n');
  const contract = getTemplateConfig(context.config, before.frontMatter?.data?.template)?.templateContract;
  const slot = [...(contract?.sections?.required || []), ...(contract?.sections?.allowedExtra || [])]
    .find((item) => item.id === 'acceptanceRecords');
  if (!slot || !Array.isArray(slot.subsections) || slot.subsections.length !== 0) return lines.join('\n');
  const section = (document) => document.sections.find((item) => parseHeadingBracketSuffix(item.title).canonical === 'acceptanceRecords');
  const previous = section(before);
  const current = section(after);
  if (!previous || !current) return lines.join('\n');
  const governance = getMarkdownLengthGovernanceConfig(context.config);
  const subsectionMax = governance.enabled ? governance.freeformDefaultMax : Infinity;
  const blocks = [[previous.leadBodyText ?? previous.bodyText, current.leadBodyText ?? current.bodyText, slot.maxLength, 3],
    ...(current.freeformSubsections || []).map((item, index) => [previous.freeformSubsections?.[index]?.leadBodyText, item.leadBodyText, subsectionMax, item.depth])];
  const recordLines = new Set((after.acceptanceItems || []).map((item) => `- ${item.text}`));
  const positions = new Map();
  for (const [index, line] of readMarkdownLinesOutsideFencedCode(lines.join('\n')).entries()) {
    const text = line.trim();
    if (recordLines.has(text)) positions.set(text, positions.has(text) ? -1 : index);
  }
  const count = (text) => [...String(text ?? '')].length;
  const insertions = new Map();
  for (const [oldText, text, maximum, depth] of blocks) {
    if (!Number.isInteger(maximum) || oldText === undefined || count(oldText) > maximum || count(text) <= maximum) continue;
    const body = String(text).split('\n');
    if (!body.some((line) => expandedLines.has(line.trim()))) continue;
    const boundaries = body.flatMap((line, index) => recordLines.has(line.trim()) && positions.get(line.trim()) >= 0 ? [index] : []);
    const size = (start, end) => count(body.slice(start, end).join('\n').replace(/^\n+|\n+$/g, ''));
    let start = 0;
    let limit = maximum;
    const boundariesToInsert = [];
    while (size(start) > limit) {
      const boundary = boundaries.filter((index) => index > start && size(start, index) <= limit).pop();
      if (boundary === undefined) break;
      const index = positions.get(body[boundary].trim());
      boundariesToInsert.push(index);
      start = boundary;
      limit = subsectionMax;
    }
    if (size(start) > limit) continue;
    for (const index of boundariesToInsert) insertions.set(index, Math.min(insertions.get(index) || depth, depth));
  }
  const ids = new Set(scanHeadings(lines.join('\n')).map((heading) => heading.id));
  let number = 0;
  for (const [index, depth] of [...insertions].sort((a, b) => b[0] - a[0])) {
    let id;
    do { id = `doc-update-migrated-${++number}`; } while (ids.has(id));
    ids.add(id);
    lines.splice(index, 0, `${'#'.repeat(depth)} ${id} [待重新验收记录]`, '');
  }
  return lines.join('\n');
}

function isAcceptanceLifecycleDiagnostics(diagnostics) {
  const failures = (diagnostics || []).filter((item) => (item.level || 'failure') === 'failure');
  return failures.length > 0 && failures.every((item) => /(?:^|\.)acceptance-command-(?:unverified|invalid|missing|unknown|pending)$/.test(item.id || ''));
}

function captureAcceptanceConfigurationDependency(context) {
  if (!context.configPath) return null;
  const ref = path.relative(context.root, path.resolve(context.root, context.configPath)).split(path.sep).join('/');
  const loaded = readSafeRetirementBytes(context.root, ref);
  if (!loaded.ok) throw new Error(loaded.code);
  return { ref, rawHash: loaded.rawHash };
}

module.exports = { inspectUpdateAcceptance, migrateUpdateAcceptance, isAcceptanceLifecycleDiagnostics, createAcceptanceMigrationGuard, acceptanceDependencyFailureDetails,
  captureAcceptanceCommandState, captureAcceptanceConfigurationDependency, hasManagedRawChain, matchesManagedCreate, matchesGitPlan,
  readCloseoutHistoryEdge, isTrustedCloseoutHistoryEdge, isTrustedReplacementWitness };
