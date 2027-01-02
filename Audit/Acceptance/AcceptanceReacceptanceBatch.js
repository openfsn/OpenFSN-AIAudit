// @aiep multi-command-reacceptance-batch-plan#feature/reacceptance-batch
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { buildEngineSnapshot } = require('../EngineSnapshot.js');
const { hashRawDocumentContent } = require('../DocOperationProof.js');
const { getDocumentGateConfig } = require('../DocumentGate/DocumentGateConfig.js');
const { readAcceptanceProof } = require('./AcceptanceProofStore.js');
const { readCloseoutReceipt } = require('./AcceptanceCloseoutReceipt.js');
const { readSafeRetirementBytes } = require('./AcceptanceRetirementReceipt.js');
const { verifyAcceptanceProofsFreshness, verifyAcceptanceProofsAndCaptureDeltas } = require('./AcceptanceProofFreshness.js');
const { withAcceptanceEvidenceDecodeScope } = require('./AcceptanceEvidenceDecodeScope.js');
const { MAX_REACCEPTANCE_BATCH_BYTES } = require('./AcceptanceProofCapacity.js');

const MAX_MEMBERS = 16;
const MAX_RECORDS = 256;
const BATCH_CODE = 'E_ACCEPTANCE_REACCEPTANCE_BATCH';

function failure(message, causeCode = '') {
  return { ok: false, code: BATCH_CODE, message, ...(causeCode ? { causeCode } : {}) };
}

function parseMembers(value, emptyAllowed) {
  if (emptyAllowed && (value === undefined || value === null || value === '')) return [];
  if (typeof value !== 'string' || value.length > 16384) return null;
  const items = value.split(',').map(item => item.trim());
  if (items.some(item => !item) || new Set(items).size !== items.length) return null;
  return items.sort();
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

function localIdentity(context) {
  const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: context.root, encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 65536,
  });
  const engine = buildEngineSnapshot(context.engineRoot, { entryFile: context.entryFile });
  const value = String(head.stdout || '').trim();
  if (head.status !== 0 || !/^[a-f0-9]{40,64}$/.test(value) || !engine?.ok) return null;
  return { head: value, engineBuildId: engine.engineBuildId };
}

function resolveCommand(context, commandId) {
  return require('./AcceptanceProofRunner.js').resolveAcceptanceCommand({
    repoRoot: context.root, gateConfig: getDocumentGateConfig(context.config), commandId,
  });
}

function selfAudit(context, command, validate) {
  if (validate) return validate(command);
  // 运行时解析仍由唯一 CLI 负责，不能只凭 executable 名称放行同名 wrapper。
  const resolve = require(context.entryFile).resolveAcceptanceAuditOptions;
  return typeof resolve === 'function' && Boolean(resolve(command, { repoRoot: context.root, configPath: context.configPath }));
}

function recordIdentity(item, receipt) {
  const evidence = item.evidence || {};
  return { recordId: item.id, commandId: evidence.commandId, commandSpecHash: evidence.commandSpecHash,
    scope: evidence.scope, receiptRef: evidence.receiptRef, receiptId: evidence.receiptId,
    proofRef: evidence.proofRef, proofHash: evidence.proofHash,
    receiptRawHash: receipt.receiptRawHash, proofRawHash: receipt.proofRawHash };
}

async function prepareReacceptanceBatch(context, command, options, validateSelfAudit) {
  if (options.reacceptBatch !== undefined && options.reacceptBatch !== null) return prepareCrossPlanBatch(context, command, options.reacceptBatch, validateSelfAudit);
  try {
    const ids = parseMembers(options.reacceptCommandIds, false);
    const refs = parseMembers(options.proofRef, true);
    const file = String(options.file || '');
    if (!ids || !refs || !ids.length || ids.length + refs.length > MAX_MEMBERS
      || !ids.includes(command.commandId) || !/^[^\\:\0]+\.md$/.test(file)
      || file.split('/').some(part => !part || part === '.' || part === '..')) {
      return failure('重新验收批次必须显式绑定 Plan、包含当前命令的精确审计成员及最多 16 个不重复成员。');
    }
    const plan = readSafeRetirementBytes(context.root, file);
    if (!plan.ok) return failure('重新验收目标 Plan 原始字节无法安全读取。', plan.code);
    const lifecycle = require('../DocUpdateReceiptLifecycle.js');
    const inspected = await lifecycle.inspectUpdateAcceptance(context, file, plan.text);
    if (!inspected.ok || !inspected.receipts || inspected.rawHash !== plan.rawHash) {
      return failure('重新验收目标必须具有完整且 anchored 的受管 receipt 历史。', inspected.code);
    }
    const identity = options._sharedIdentity || localIdentity(context);
    if (!identity) return failure('无法核实重新验收批次当前 HEAD 或引擎身份。');
    const configuration = options._sharedConfiguration || lifecycle.captureAcceptanceConfigurationDependency(context);
    if (!configuration) return failure('重新验收批次必须绑定当前配置原始字节。');
    const seeds = [];
    const seedProofs = [];
    const pendingSeeds = [];
    const commands = [];
    const records = [];
    const history = [];
    const seen = new Set(ids);
    for (const proofRef of refs) {
      const loaded = readAcceptanceProof({ repoRoot: context.root, proofRef });
      if (!loaded.ok) return failure('重新验收 seed proof 无法验证。', loaded.code);
      const proof = loaded.proof;
      if (Object.hasOwn(proof, 'reacceptanceBatch')) return failure('重新验收 seed 不能嵌套另一批次的 audit proof。');
      const resolution = resolveCommand(context, proof.commandId);
      if (!resolution.ok || seen.has(proof.commandId)) return failure('重新验收 seed 命令未知或与批次成员身份冲突。', resolution.code);
      const seedCommand = resolution.command;
      if (!seedCommand.scopeFiles?.includes(file) || seedCommand.scope !== proof.scope?.semanticId) {
        return failure('重新验收 seed 未绑定当前目标 Plan 或 scope。');
      }
      seen.add(proof.commandId);
      commands.push(seedCommand);
      seedProofs.push({ command: seedCommand, proof });
      pendingSeeds.push({ proofRef, rawHash: loaded.rawHash, proof, command: seedCommand });
      seeds.push({ proofRef, rawHash: loaded.rawHash, commandId: proof.commandId,
        commandSpecHash: proof.commandSpecHash, scope: seedCommand.scope, proofHash: proof.proofHash, records: [] });
    }
    if (pendingSeeds.length > 0 && !options._deferSeedVerification) {
      const freshResults = verifySeedsBatch(context, pendingSeeds, options.projection);
      for (let index = 0; index < pendingSeeds.length; index += 1) {
        const { proof } = pendingSeeds[index];
        const fresh = freshResults[index];
        if (!fresh.ok || proof.freshness.git?.head !== identity.head || proof.freshness.engineBuildId !== identity.engineBuildId) {
          return failure('重新验收 seed 必须 passed、fresh 且与当前 HEAD/engine 完全一致。', fresh.code);
        }
      }
    }
    const audits = [];
    for (const commandId of ids) {
      const resolution = resolveCommand(context, commandId);
      if (!resolution.ok || !resolution.command.scopeFiles?.includes(file)
        || resolution.command.resultContract || !selfAudit(context, resolution.command, validateSelfAudit)) {
        return failure('重新验收 audit 成员必须是同一 repo/config/当前入口的自身审计命令。', resolution.code);
      }
      commands.push(resolution.command);
      audits.push({ commandId, commandSpecHash: resolution.command.commandSpecHash, scope: resolution.command.scope, records: [] });
    }
    const current = commands.find(item => item.commandId === command.commandId);
    if (current.commandSpecHash !== command.commandSpecHash || current.scope !== command.scope) return failure('当前审计命令与批次解析结果不一致。');
    for (const member of commands) {
      const pending = inspected.records.filter(item => item.evidence?.commandId === member.commandId);
      if (!pending.length) return failure(`重新验收成员缺少精确失效的旧 receipt 记录：${member.commandId}。`);
      for (const item of pending) {
        const evidence = item.evidence || {};
        const receipt = inspected.receipts.get(item.id);
        if (item.status !== 'pending' || evidence.invalidatedBy !== 'doc-update' || !receipt?.anchored
          || ['commandId', 'commandSpecHash', 'scope', 'receiptRef', 'receiptId', 'proofRef', 'proofHash'].some(key => !evidence[key])
          || !receipt.receiptRawHash || !receipt.proofRawHash) return failure('重新验收仅允许完整历史绑定的 doc-update pending 记录。');
        const old = recordIdentity(item, receipt);
        const loadedReceipt = readCloseoutReceipt({ repoRoot: context.root, receiptRef: old.receiptRef });
        if (!loadedReceipt.ok || loadedReceipt.rawHash !== old.receiptRawHash) return failure('旧 receipt 在批次准备期间变化。');
        records.push({ ...evidence, recordId: item.id });
        history.push({ ...old, planAfterHash: loadedReceipt.receipt.planAfterHash });
        audits.find(audit => audit.commandId === member.commandId)?.records.push(old);
        seeds.find(seed => seed.commandId === member.commandId)?.records.push(old);
        if (records.length > MAX_RECORDS) return failure('重新验收旧记录超过有界批次上限。');
      }
    }
    for (const audit of audits) audit.records.sort((a, b) => a.recordId.localeCompare(b.recordId));
    for (const seed of seeds) seed.records.sort((a, b) => a.recordId.localeCompare(b.recordId));
    const descriptor = { schemaVersion: 1, targetPlan: file, planRawHash: plan.rawHash, ...identity,
      configuration: { ref: configuration.ref, rawHash: configuration.rawHash }, seeds, audits };
    if (Buffer.byteLength(JSON.stringify(descriptor)) > MAX_REACCEPTANCE_BATCH_BYTES) return failure('重新验收批次描述超过收口可消费的字节上限。');
    const acceptanceItems = (await require('../DocumentGate/MarkdownDocumentParser.js').parseMarkdownDocument(plan.text)).acceptanceItems || [];
    if (options.requireCoveredPending && hasUncoveredCrossPlanPending(
      acceptanceItems, records, inspected.obligations?.retiredRecordIds || [])) {
      return failure('跨 Plan 存在未由本 Plan 精确 audit 或 fresh seed 覆盖的待验记录。');
    }
    const batch = { descriptor, planBytes: plan.bytes, records, history, commands, configuration, seedProofs,
      projection: options.projection, acceptanceItems };
    // 本函数同次调用中 seeds 刚刚完成验证（或由外层批处理合并验证），仅复核非 seed 的其余依赖避免重复扫描。
    const verified = verifyReacceptanceBatchDependencies(context, batch, undefined, { skipSeedVerification: true, sharedIdentity: identity });
    if (!verified.ok) return verified;
    return options._deferSeedVerification ? { ok: true, batch, pendingSeeds } : { ok: true, batch };
  } catch { return failure('重新验收批次预检无法完成，拒绝执行。'); }
}

function hasUncoveredCrossPlanPending(items, records, retiredRecordIds) {
  const retired = new Set(retiredRecordIds);
  const covered = new Set(records.map(record => record.recordId));
  return items.some(item => {
    if (item.status !== 'pending' || retired.has(item.id) || covered.has(item.id)) return false;
    const evidence = item.evidence || {};
    if (['invalidatedBy', 'receiptId', 'receiptRef', 'proofHash', 'proofRef']
      .some(field => Object.hasOwn(evidence, field))) return true;
    if (!evidence.commandId) return false;
    return !records.some(record => record.commandId === evidence.commandId
      && (!Object.hasOwn(evidence, 'scope') || evidence.scope === record.scope)
      && (!Object.hasOwn(evidence, 'commandSpecHash') || evidence.commandSpecHash === record.commandSpecHash));
  });
}

function verifyReacceptanceBatchDependencies(context, batch, gateConfig = getDocumentGateConfig(context.config), runtimeScope = null) {
  return withAcceptanceEvidenceDecodeScope(() => {
    try {
      if (batch.crossCloseout) return verifyCrossCloseout(context, batch, gateConfig, runtimeScope);
      if (batch.descriptor.schemaVersion === 2) return verifyCrossPlanBatch(context, batch, gateConfig);
      const descriptor = batch.descriptor;
      const current = runtimeScope?.sharedIdentity || localIdentity(context);
      const plan = readSafeRetirementBytes(context.root, descriptor.targetPlan);
      const config = readSafeRetirementBytes(context.root, batch.configuration.ref);
      if (!current || stable(current) !== stable({ head: descriptor.head, engineBuildId: descriptor.engineBuildId })
        || !plan.ok || !plan.bytes.equals(batch.planBytes) || !config.ok || config.rawHash !== batch.configuration.rawHash) {
        return failure('重新验收批次的 Plan、配置、HEAD 或引擎已漂移。');
      }
      const { resolveAcceptanceCommand } = require('./AcceptanceProofRunner.js');
      for (const command of batch.commands) {
        const currentCommand = resolveAcceptanceCommand({ repoRoot: context.root, gateConfig, commandId: command.commandId });
        if (!currentCommand.ok || currentCommand.command.commandSpecHash !== command.commandSpecHash
          || currentCommand.command.scope !== command.scope || !currentCommand.command.scopeFiles?.includes(descriptor.targetPlan)) {
          return failure('重新验收成员当前 commandSpec/scope 已漂移。');
        }
      }
      const pendingSeeds = [];
      for (const seed of descriptor.seeds) {
        const loaded = readAcceptanceProof({ repoRoot: context.root, proofRef: seed.proofRef });
        if (!loaded.ok || loaded.rawHash !== seed.rawHash) return failure('重新验收 seed 原件已漂移。');
        const resolution = resolveAcceptanceCommand({ repoRoot: context.root, gateConfig, commandId: seed.commandId });
        if (!resolution.ok) return failure('重新验收 seed 消费前的当前 freshness 已失效。', resolution.code);
        if (loaded.proof.freshness.git?.head !== descriptor.head
          || loaded.proof.freshness.engineBuildId !== descriptor.engineBuildId) {
          return failure('重新验收 seed 消费前的当前 freshness 已失效。');
        }
        if (!runtimeScope?.skipSeedVerification) {
          pendingSeeds.push({ proof: loaded.proof, command: resolution.command });
        }
      }
      if (runtimeScope?.collectSeedsInto) runtimeScope.collectSeedsInto.push(...pendingSeeds);
      else if (pendingSeeds.length > 0) {
        const freshResults = verifySeedsBatch(context, pendingSeeds, batch.projection);
        for (const fresh of freshResults) {
          if (!fresh?.ok) return failure('重新验收 seed 消费前的当前 freshness 已失效。', fresh?.code);
        }
      }
      const { hasManagedRawChain } = require('../DocManagedRawChain.js');
      const checkedChains = new Set();
      for (const old of batch.history) {
        const receipt = readCloseoutReceipt({ repoRoot: context.root, receiptRef: old.receiptRef });
        const proof = readAcceptanceProof({ repoRoot: context.root, proofRef: old.proofRef });
        if (!receipt.ok || receipt.rawHash !== old.receiptRawHash || !proof.ok || proof.rawHash !== old.proofRawHash
          || (!checkedChains.has(old.planAfterHash)
            && !hasManagedRawChain(context, descriptor.targetPlan, old.planAfterHash, descriptor.planRawHash, batch.acceptanceItems))) {
          return failure('重新验收旧 receipt/proof 或受管 raw chain 已漂移。');
        }
        checkedChains.add(old.planAfterHash);
      }
      return { ok: true };
    } catch { return failure('重新验收消费前依赖无法安全复核。'); }
  });
}

async function validateReacceptanceCloseout(context, options) {
  const entries = options.proofEntries;
  const bound = entries.filter(item => Object.hasOwn(item.proof, 'reacceptanceBatch'));
  if (!bound.length) return { ok: true };
  try {
    const descriptor = bound[0].proof.reacceptanceBatch;
    if (descriptor?.schemaVersion === 2) return validateCrossPlanCloseout(context, options, descriptor, bound);
    if (!descriptor || descriptor.schemaVersion !== 1 || descriptor.targetPlan !== options.file
      || descriptor.planRawHash !== options.beforeRawHash || !Array.isArray(descriptor.audits)
      || !descriptor.audits.length || !Array.isArray(descriptor.seeds)
      || descriptor.audits.length + descriptor.seeds.length > MAX_MEMBERS
      || Buffer.byteLength(JSON.stringify(descriptor)) > MAX_REACCEPTANCE_BATCH_BYTES
      || bound.some(item => stable(item.proof.reacceptanceBatch) !== stable(descriptor))) return failure('closeout 的重新验收批次描述不一致或不合法。');
    const ids = descriptor.audits.map(item => item.commandId);
    const seedRefs = descriptor.seeds.map(item => item.proofRef);
    if (bound.length !== ids.length || entries.length !== ids.length + seedRefs.length
      || ids.some(id => bound.filter(item => item.proof.commandId === id).length !== 1)
      || seedRefs.some(ref => entries.filter(item => item.proofRef === ref && !Object.hasOwn(item.proof, 'reacceptanceBatch')).length !== 1)) {
      return failure('closeout 必须一次包含同批全部 audit 与精确 seed proof，不能缺项或混入其他成员。');
    }
    const command = resolveCommand(context, ids[0]);
    if (!command.ok) return failure('closeout 重新验收命令已变化。', command.code);
    const expected = await prepareReacceptanceBatch(context, command.command, {
      file: options.file, reacceptCommandIds: ids.join(','), proofRef: seedRefs.join(','),
    });
    if (!expected.ok) return expected;
    if (stable(expected.batch.descriptor) !== stable(descriptor)
      || bound.some(item => item.proof.freshness?.git?.head !== descriptor.head
        || item.proof.freshness?.engineBuildId !== descriptor.engineBuildId)
      || descriptor.seeds.some(seed => entries.find(item => item.proofRef === seed.proofRef)?.rawHash !== seed.rawHash)) {
      return failure('closeout 的重新验收 descriptor、原始证据或当前身份不匹配。');
    }
    return { ok: true, batch: expected.batch };
  } catch { return failure('closeout 无法核实完整重新验收批次。'); }
}


function verifySeed(context, proof, command, projection) {
  return verifySeedsBatch(context, [{ proof, command }], projection)[0];
}

function verifySeedsBatch(context, items, projection) {
  if (!Array.isArray(items) || items.length === 0) return [];
  if (!projection) {
    return verifyAcceptanceProofsFreshness(items.map(({ proof, command }) => ({
      proof, repoRoot: context.root, engineRoot: context.engineRoot, entryFile: context.entryFile, resolvedCommand: command,
    })));
  }
  const lockRef = projection.lockCapability === undefined ? null
    : require('../DocManagedWriteLock.js').getOwnedDocumentLock(projection.lockCapability, context.root, projection.file);
  if (projection.lockCapability !== undefined && !lockRef) return items.map(() => failure('跨 Plan 收口持锁能力无效。'));
  return verifyAcceptanceProofsAndCaptureDeltas(items.map((item) => buildProjectionBridgeOption(context, item, projection, lockRef)));
}

function buildProjectionBridgeOption(context, { proof, command }, projection, precomputedLockRef = undefined) {
  const lockRef = precomputedLockRef !== undefined ? precomputedLockRef
    : (projection.lockCapability === undefined ? null
      : require('../DocManagedWriteLock.js').getOwnedDocumentLock(projection.lockCapability, context.root, projection.file));
  return {
    proof,
    repoRoot: context.root,
    engineRoot: context.engineRoot,
    entryFile: context.entryFile,
    command,
    allowedPath: projection.file,
    ...(lockRef ? { allowedPaths: [projection.file, lockRef], documentLockCapability: projection.lockCapability } : {}),
    peerTargetPlans: projection.peers,
    expectedPeerProofRefs: projection.expectedPeerProofRefs,
    verifyAllowedPlanBaseline: true,
  };
}

function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && stable(Object.keys(value).sort()) === stable([...keys].sort());
}

function parseCrossPlanInput(input, commandId) {
  if (typeof input !== 'string' || Buffer.byteLength(input, 'utf8') > 32768) return null;
  const parsed = require('../DocMigrationOrigin.js').parseStrictJson(input);
  const value = parsed.ok && parsed.value;
  if (!exactKeys(value, ['plans']) || !Array.isArray(value.plans) || value.plans.length < 2 || value.plans.length > 15) return null;
  const files = new Set(); const refs = new Set(); let shared;
  const plans = [];
  for (const item of value.plans) {
    if (!exactKeys(item, ['file', 'auditCommandIds', 'seedProofRefs']) || typeof item.file !== 'string'
      || !/^[^\\:\0]+\.md$/.test(item.file) || item.file.split('/').some(part => !part || part === '.' || part === '..')
      || files.has(item.file) || !Array.isArray(item.auditCommandIds) || !item.auditCommandIds.length
      || !Array.isArray(item.seedProofRefs)) return null;
    const ids = item.auditCommandIds; const seeds = item.seedProofRefs;
    if ([...ids, ...seeds].some(v => typeof v !== 'string' || !v || v !== v.trim() || v.includes(','))
      || new Set(ids).size !== ids.length || new Set(seeds).size !== seeds.length || !ids.includes(commandId)
      || seeds.some(ref => refs.has(ref))) return null;
    const sorted = [...ids].sort();
    if (shared && stable(shared) !== stable(sorted)) return null;
    shared = sorted; files.add(item.file); for (const ref of seeds) refs.add(ref);
    plans.push({ file: item.file, auditCommandIds: sorted, seedProofRefs: [...seeds].sort() });
  }
  if (shared.length + refs.size > MAX_MEMBERS) return null;
  return plans.sort((a, b) => a.file.localeCompare(b.file));
}

async function prepareCrossPlanBatch(context, command, input, validateSelfAudit) {
  const plans = parseCrossPlanInput(input, command.commandId);
  if (!plans) return failure('跨 Plan 批次 JSON、成员或边界无效。');
  const sharedIdentity = localIdentity(context);
  if (!sharedIdentity) return failure('无法核实重新验收批次当前 HEAD 或引擎身份。');
  const sharedConfiguration = require('../DocUpdateReceiptLifecycle.js').captureAcceptanceConfigurationDependency(context);
  if (!sharedConfiguration) return failure('重新验收批次必须绑定当前配置原始字节。');
  const parts = [];
  const deferredSeeds = [];
  const flushDeferredSeeds = () => {
    if (!deferredSeeds.length) return null;
    const freshResults = verifySeedsBatch(context, deferredSeeds);
    for (let i = 0; i < deferredSeeds.length; i += 1) {
      const { proof } = deferredSeeds[i];
      const fresh = freshResults[i];
      if (!fresh?.ok || proof.freshness.git?.head !== sharedIdentity.head || proof.freshness.engineBuildId !== sharedIdentity.engineBuildId) {
        return failure('重新验收 seed 必须 passed、fresh 且与当前 HEAD/engine 完全一致。', fresh?.code);
      }
    }
    return null;
  };
  for (const plan of plans) {
    const result = await prepareReacceptanceBatch(context, command, { file: plan.file,
      reacceptCommandIds: plan.auditCommandIds.join(','), proofRef: plan.seedProofRefs.join(','), requireCoveredPending: true,
      _deferSeedVerification: true, _sharedIdentity: sharedIdentity, _sharedConfiguration: sharedConfiguration }, validateSelfAudit);
    if (!result.ok) return flushDeferredSeeds() || result;
    parts.push(result.batch);
    deferredSeeds.push(...result.pendingSeeds);
  }
  const seedFailure = flushDeferredSeeds();
  if (seedFailure) return seedFailure;
  const canonicalRefs = parts.flatMap(part => part.descriptor.seeds.map(seed => seed.proofRef));
  if (new Set(canonicalRefs).size !== canonicalRefs.length) return failure('跨 Plan seed proof 归属重复。');
  const auditIds = new Set(plans[0].auditCommandIds);
  const seedIds = parts.flatMap(part => part.descriptor.seeds.map(seed => seed.commandId));
  if (seedIds.some(id => auditIds.has(id))) return failure('跨 Plan seed 命令身份与 audit 冲突。');
  const first = parts[0].descriptor;
  if (parts.some(part => stable({ head: part.descriptor.head, engineBuildId: part.descriptor.engineBuildId,
    configuration: part.descriptor.configuration }) !== stable({ head: first.head, engineBuildId: first.engineBuildId,
    configuration: first.configuration })) || parts.reduce((n, part) => n + part.records.length, 0) > MAX_RECORDS) {
    return failure('跨 Plan 批次身份不一致或旧记录超过上限。');
  }
  const descriptor = { schemaVersion: 2, head: first.head, engineBuildId: first.engineBuildId,
    configuration: first.configuration, plans: parts.map(part => ({ file: part.descriptor.targetPlan,
      planRawHash: part.descriptor.planRawHash, seeds: part.descriptor.seeds, audits: part.descriptor.audits })) };
  if (Buffer.byteLength(JSON.stringify(descriptor)) > MAX_REACCEPTANCE_BATCH_BYTES) return failure('跨 Plan 描述超过字节上限。');
  return { ok: true, batch: { descriptor, parts } };
}

function verifyCrossPlanBatch(context, batch, gateConfig) {
  if (!Array.isArray(batch.parts) || batch.parts.length !== batch.descriptor.plans.length) return failure('跨 Plan 批次内部状态无效。');
  const sharedIdentity = localIdentity(context);
  const collectedSeeds = [];
  const flushSeeds = () => {
    if (!collectedSeeds.length) return null;
    const freshResults = verifySeedsBatch(context, collectedSeeds);
    for (const fresh of freshResults) {
      if (!fresh?.ok) return failure('重新验收 seed 消费前的当前 freshness 已失效。', fresh?.code);
    }
    return null;
  };
  for (const part of batch.parts) {
    const checked = verifyReacceptanceBatchDependencies(context, part, gateConfig, {
      collectSeedsInto: collectedSeeds,
      sharedIdentity,
    });
    if (!checked.ok) return flushSeeds() || checked;
  }
  return flushSeeds() || { ok: true };
}

async function validateCrossPlanCloseout(context, options, descriptor, bound) {
  try {
    if (!exactKeys(descriptor, ['schemaVersion', 'head', 'engineBuildId', 'configuration', 'plans'])
      || !Array.isArray(descriptor.plans) || descriptor.plans.length < 2 || descriptor.plans.length > 15
      || Buffer.byteLength(JSON.stringify(descriptor)) > MAX_REACCEPTANCE_BATCH_BYTES
      || bound.some(item => stable(item.proof.reacceptanceBatch) !== stable(descriptor))) return failure('跨 Plan 描述不一致。');
    const target = descriptor.plans.find(item => item.file === options.file);
    if (!target || target.planRawHash !== options.beforeRawHash) return failure('跨 Plan 收口目标或原始字节不匹配。');
    const ids = target.audits.map(item => item.commandId);
    const auditRefs = bound.map(item => item.proofRef).sort();
    const seedRefs = target.seeds.map(item => item.proofRef);
    if (bound.length !== ids.length || options.proofEntries.length !== ids.length + seedRefs.length
      || ids.some(id => bound.filter(item => item.proof.commandId === id).length !== 1)
      || seedRefs.some(ref => options.proofEntries.filter(item => item.proofRef === ref && !Object.hasOwn(item.proof, 'reacceptanceBatch')).length !== 1)) return failure('跨 Plan 收口必须包含本 Plan 全部 seed 和共享 audit proof。');
    const input = JSON.stringify({ plans: descriptor.plans.map(plan => ({ file: plan.file,
      auditCommandIds: plan.audits.map(audit => audit.commandId), seedProofRefs: plan.seeds.map(seed => seed.proofRef) })) });
    const parsed = parseCrossPlanInput(input, ids[0]);
    if (!parsed || stable(parsed.map(item => item.file)) !== stable(descriptor.plans.map(item => item.file))) return failure('跨 Plan 描述结构无效。');
    const expectedPeerProofRefs = Object.fromEntries(descriptor.plans.filter(plan => plan.file !== options.file)
      .map(plan => [plan.file, [...auditRefs, ...plan.seeds.map(seed => seed.proofRef)].sort()]));
    const projection = { file: options.file, peers: Object.keys(expectedPeerProofRefs), expectedPeerProofRefs };
    const command = resolveCommand(context, ids[0]);
    if (!command.ok) return failure('跨 Plan audit 命令已变化。');
    const prepared = await prepareReacceptanceBatch(context, command.command, { file: options.file,
      reacceptCommandIds: ids.join(','), proofRef: seedRefs.join(','), projection, requireCoveredPending: true,
      _deferSeedVerification: true });
    if (!prepared.ok) return prepared;
    const actual = prepared.batch.descriptor;
    if (stable({ file: actual.targetPlan, planRawHash: actual.planRawHash, seeds: actual.seeds, audits: actual.audits }) !== stable(target)
      || stable({ head: actual.head, engineBuildId: actual.engineBuildId, configuration: actual.configuration })
        !== stable({ head: descriptor.head, engineBuildId: descriptor.engineBuildId, configuration: descriptor.configuration })) return failure('跨 Plan 当前目标与批次证据不匹配。');
    return withAcceptanceEvidenceDecodeScope(() => {
      for (const plan of descriptor.plans) {
        for (const seed of plan.seeds) {
          const loaded = readAcceptanceProof({ repoRoot: context.root, proofRef: seed.proofRef });
          if (!loaded.ok || loaded.rawHash !== seed.rawHash || loaded.proof.proofHash !== seed.proofHash) return failure('跨 Plan seed 原件已漂移。');
        }
        for (const member of [...plan.seeds, ...plan.audits]) for (const old of member.records) {
          const receipt = readCloseoutReceipt({ repoRoot: context.root, receiptRef: old.receiptRef });
          const proof = readAcceptanceProof({ repoRoot: context.root, proofRef: old.proofRef });
          if (!receipt.ok || receipt.rawHash !== old.receiptRawHash || !proof.ok || proof.rawHash !== old.proofRawHash
            || receipt.receipt.targetPlan !== plan.file) return failure('跨 Plan 旧证据原件或 owner 已漂移。');
        }
      }
      const batch = { crossCloseout: true, descriptor, targetBatch: prepared.batch, projection,
        auditProofRefs: auditRefs };
      // validateCrossPlanCloseout 中紧接着由 verifyCrossCloseout 统一批量核验 target 与全部跨 Plan seeds，跳过重复预检。
      const verified = verifyCrossCloseout(context, batch);
      return verified.ok ? { ok: true, batch } : verified;
    });
  } catch { return failure('跨 Plan 收口验证无法完成。'); }
}


function verifyCrossCloseout(context, batch, gateConfig = getDocumentGateConfig(context.config), runtimeScope = null) {
  return withAcceptanceEvidenceDecodeScope(() => {
    try {
      // targetBatch 的非 seed 基线优先校验；其全部 seeds 与全批其他 seeds/audit proof 在本次同步校验内统一去重批量核验。
      const target = verifyReacceptanceBatchDependencies(context, batch.targetBatch, gateConfig, { skipSeedVerification: true });
      if (!target.ok) return target;
      const descriptor = batch.descriptor;
      const identity = localIdentity(context);
      if (!identity || identity.head !== descriptor.head || identity.engineBuildId !== descriptor.engineBuildId) return failure('跨 Plan 收口身份已漂移。');

      const orderedChecks = [];
      for (const seed of batch.targetBatch.descriptor.seeds) {
        const loaded = readAcceptanceProof({ repoRoot: context.root, proofRef: seed.proofRef });
        if (!loaded.ok || loaded.rawHash !== seed.rawHash) return failure('重新验收 seed 原件已漂移。');
        const resolution = resolveCommand(context, seed.commandId);
        if (!resolution.ok || loaded.proof.freshness.git?.head !== batch.targetBatch.descriptor.head
          || loaded.proof.freshness.engineBuildId !== batch.targetBatch.descriptor.engineBuildId) {
          return failure('重新验收 seed 消费前的当前 freshness 已失效。', resolution.code);
        }
        orderedChecks.push({
          key: JSON.stringify([seed.proofRef, loaded.rawHash, resolution.command.commandSpecHash]),
          proof: loaded.proof,
          command: resolution.command,
          wrapFailure: (res) => failure('重新验收 seed 消费前的当前 freshness 已失效。', res?.code),
        });
      }

      for (const plan of descriptor.plans) {
        for (const member of [...plan.seeds, ...plan.audits]) {
          const resolved = resolveCommand(context, member.commandId);
          if (!resolved.ok || resolved.command.commandSpecHash !== member.commandSpecHash
            || resolved.command.scope !== member.scope || !resolved.command.scopeFiles?.includes(plan.file)) return failure('跨 Plan 成员规格或 scope 已漂移。');
          for (const old of member.records) {
            const receipt = readCloseoutReceipt({ repoRoot: context.root, receiptRef: old.receiptRef });
            const proof = readAcceptanceProof({ repoRoot: context.root, proofRef: old.proofRef });
            if (!receipt.ok || receipt.rawHash !== old.receiptRawHash || !proof.ok || proof.rawHash !== old.proofRawHash
              || receipt.receipt.targetPlan !== plan.file) return failure('跨 Plan 旧证据原件或 owner 已漂移。');
          }
        }
        for (const seed of plan.seeds) {
          const loaded = readAcceptanceProof({ repoRoot: context.root, proofRef: seed.proofRef });
          if (!loaded.ok || loaded.rawHash !== seed.rawHash || loaded.proof.proofHash !== seed.proofHash
            || loaded.proof.commandId !== seed.commandId || loaded.proof.commandSpecHash !== seed.commandSpecHash
            || loaded.proof.scope?.semanticId !== seed.scope || loaded.proof.freshness?.git?.head !== descriptor.head
            || loaded.proof.freshness?.engineBuildId !== descriptor.engineBuildId) return failure('跨 Plan seed 原件或身份已漂移。');
          const resolution = resolveCommand(context, seed.commandId);
          if (!resolution.ok) return failure('跨 Plan seed 命令已变化。');
          orderedChecks.push({
            key: JSON.stringify([seed.proofRef, loaded.rawHash, resolution.command.commandSpecHash]),
            proof: loaded.proof,
            command: resolution.command,
          });
        }
      }

      for (const ref of batch.auditProofRefs) {
        const loaded = readAcceptanceProof({ repoRoot: context.root, proofRef: ref });
        const resolution = loaded.ok && resolveCommand(context, loaded.proof.commandId);
        if (!loaded.ok || !resolution?.ok || stable(loaded.proof.reacceptanceBatch) !== stable(descriptor)) return failure('跨 Plan audit proof 已漂移。');
        orderedChecks.push({
          key: JSON.stringify([ref, loaded.rawHash, resolution.command.commandSpecHash]),
          proof: loaded.proof,
          command: resolution.command,
          auditRef: ref,
          auditRawHash: loaded.rawHash,
        });
      }

      const uniqueItems = [];
      const resultByKey = new Map();
      for (const check of orderedChecks) {
        if (resultByKey.has(check.key)) continue;
        if (runtimeScope?.verifiedSeeds?.has(check.key)) {
          resultByKey.set(check.key, runtimeScope.verifiedSeeds.get(check.key));
          continue;
        }
        resultByKey.set(check.key, null);
        uniqueItems.push(check);
      }
      if (uniqueItems.length > 0) {
        const batchResults = verifySeedsBatch(context, uniqueItems, batch.projection);
        for (let index = 0; index < uniqueItems.length; index += 1) {
          resultByKey.set(uniqueItems[index].key, batchResults[index]);
        }
      }

      for (const check of orderedChecks) {
        const result = resultByKey.get(check.key);
        if (!result?.ok) return check.wrapFailure ? check.wrapFailure(result) : result;
        if (check.auditRef && runtimeScope?.auditSnapshots) {
          runtimeScope.auditSnapshots.set(check.auditRef, { rawHash: check.auditRawHash, projected: result });
        }
      }
      return { ok: true };
    } catch { return failure('跨 Plan 收口消费前依赖无法安全复核。'); }
  });
}

function captureReacceptanceTransactionDependencies(context, batch) {
  return withAcceptanceEvidenceDecodeScope(() => {
    try {
      if (!batch?.crossCloseout) return failure('事务依赖只能绑定跨 Plan 收口批次。');
      const runtimeScope = { auditSnapshots: new Map() };
      const verified = verifyCrossCloseout(context, batch, undefined, runtimeScope);
      if (!verified.ok) return verified;
      const rawRefs = []; const commandIds = new Set();
      for (const plan of batch.descriptor.plans) {
        for (const member of [...plan.seeds, ...plan.audits]) {
          commandIds.add(member.commandId);
          for (const old of member.records) {
            rawRefs.push({ ref: old.receiptRef, rawHash: old.receiptRawHash }, { ref: old.proofRef, rawHash: old.proofRawHash });
          }
        }
        for (const seed of plan.seeds) rawRefs.push({ ref: seed.proofRef, rawHash: seed.rawHash });
      }
      for (const ref of batch.auditProofRefs) {
        const entry = runtimeScope.auditSnapshots.get(ref);
        const projected = entry?.projected;
        if (!entry || !projected?.ok || !Array.isArray(projected.snapshot?.peerSources)) return failure('事务无法绑定已验证的 peer 原始证据。');
        rawRefs.push({ ref, rawHash: entry.rawHash }, ...projected.snapshot.peerSources);
      }
      return { ok: true, rawRefs, commandIds: [...commandIds], configuration: batch.targetBatch.configuration };
    } catch { return failure('跨 Plan 事务依赖无法安全绑定。'); }
  });
}

module.exports = { prepareReacceptanceBatch, verifyReacceptanceBatchDependencies, validateReacceptanceCloseout,
  captureReacceptanceTransactionDependencies };
