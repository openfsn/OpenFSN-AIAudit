// @aiep acceptance-audit-self-reference-plan#feature/self-audit-recovery
const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { parseMarkdownDocument } = require('../DocumentGate/MarkdownDocumentParser.js');
const { prepareReacceptanceBatch, verifyReacceptanceBatchDependencies } = require('./AcceptanceReacceptanceBatch.js');
const { normalizePath } = require('../FileUtils.js');

const handles = new WeakMap();
const contexts = new WeakMap();
const codeProjections = new WeakMap();

function samePath(left, right) {
  try {
    const normalize = (value) => {
      const real = fs.realpathSync(value);
      return process.platform === 'win32' ? real.toLowerCase() : real;
    };
    return normalize(left) === normalize(right);
  } catch { return false; }
}

function getSelfAuditArgs(command, entryFile) {
  if (!samePath(command.cwdAbsolute, process.cwd())) return null;
  let args = [...command.args];
  const executable = command.executable;
  if (process.pkg) {
    const bare = process.platform === 'win32' ? /^(?:aiaudit|aiaudit\.exe)$/i : /^aiaudit$/;
    if (!bare.test(executable) && !samePath(executable, process.execPath)) return null;
  } else {
    if (!samePath(executable, process.execPath) || !samePath(args.shift(), entryFile)) return null;
  }
  return args[0] === 'audit' ? args : null;
}

async function prepareAcceptanceAuditContext(context, command, options = {}, validateSelfAudit) {
  const gateConfig = require('../DocumentGate/DocumentGateConfig.js').getDocumentGateConfig(context.config);
  const { resolveAcceptanceCommand } = require('./AcceptanceProofRunner.js');
  const resolution = resolveAcceptanceCommand({ repoRoot: context.root, gateConfig, commandId: command.commandId });
  if (!resolution.ok || resolution.command.commandSpecHash !== command.commandSpecHash) {
    return (options.reacceptCommandIds !== undefined && options.reacceptCommandIds !== null) || options.reacceptBatch != null
      ? { error: { ok: false, code: 'E_ACCEPTANCE_REACCEPTANCE_BATCH', message: '重新验收当前命令在 worker 准备期间变化。' } }
      : null;
  }
  const plans = new Map();
  const rulePlans = new Map();
  const codePlans = new Map();
  let batch;
  if ((options.reacceptCommandIds !== undefined && options.reacceptCommandIds !== null) || options.reacceptBatch != null) {
    const prepared = await prepareReacceptanceBatch(context, command, options, validateSelfAudit);
    if (!prepared.ok) return { error: prepared };
    batch = prepared.batch;
    for (const part of batch.parts || [batch]) plans.set(part.descriptor.targetPlan, { bytes: part.planBytes, records: part.records });
  }
  for (const file of command.scopeFiles || []) {
    if (!file.endsWith('.md')) continue;
    const absolute = path.resolve(context.root, file);
    let bytes;
    try { bytes = fs.readFileSync(absolute); } catch { continue; }
    const parsed = await parseMarkdownDocument(bytes.toString('utf8'));
    if (parsed.frontMatter?.data?.template !== 'PlanV1') continue;
    // 延迟加载复用既有凭证/受管链校验，避免 DocumentGate 与 lifecycle 的初始化环。
    const inspected = await require('../DocUpdateReceiptLifecycle.js').inspectUpdateAcceptance(context, file, bytes.toString('utf8'));
    if (!inspected.ok) continue;
    const legacyApplicable = [...(inspected.obligations?.effectiveRequiredIds || []),
      ...(inspected.obligations?.effectiveApplicableIds || [])].includes(command.commandId);
    const records = inspected.records.filter((item) => {
      const evidence = item.evidence || {};
      const receiptBound = evidence.commandId === command.commandId && evidence.commandSpecHash
        && inspected.receipts?.get(item.id)?.anchored === true
        && evidence.scope === command.scope && evidence.receiptRef && evidence.receiptId
        && evidence.proofRef && evidence.proofHash;
      const legacy = !batch && legacyApplicable && ['commandId', 'commandSpecHash', 'scope', 'receiptRef', 'receiptId', 'proofRef', 'proofHash']
        .every((field) => !evidence[field]);
      return item.status === 'pending' && evidence.invalidatedBy === 'doc-update' && (receiptBound || legacy);
    }).map((item) => ({ ...item.evidence, recordId: item.id }));
    // 已绑定批次的 Plan 只使用自身完整受管记录。
    const part = batch && (batch.parts || [batch]).find(item => item.descriptor.targetPlan === file);
    if (records.length && !part && batch?.descriptor.schemaVersion !== 2) plans.set(file, { bytes, records });
    const done = (parsed.featureItems || []).filter((item) => item.status === 'done');
    if (part && done.some((item) => ['code', 'config'].includes(featureType(item)))) {
      const { normalizeTrackingItem } = require('../DocumentGate/DocumentGate.js');
      const features = done.map(normalizeTrackingItem);
      codePlans.set(file, { bytes, coverage: collectCodeSeedCoverage(context.root, features, part.seedProofs),
        configCoverage: collectConfigSeedCoverage(features, part.seedProofs) });
    }
    const initialPending = (parsed.acceptanceItems || []).some((item) => {
      const evidence = item.evidence || {};
      return item.status === 'pending' && !evidence.invalidatedBy && evidence.commandId === command.commandId
        && (!evidence.commandSpecHash || evidence.commandSpecHash === command.commandSpecHash)
        && (!evidence.scope || evidence.scope === command.scope)
        && ['receiptRef', 'receiptId', 'proofRef', 'proofHash'].every((field) => !evidence[field]);
    });
    if ((batch?.descriptor.schemaVersion !== 2 || part) && legacyApplicable && (records.length || initialPending) && done.length
      && done.every((item) => String(item.evidence?.type || '').trim().toLowerCase() === 'doc')) {
      rulePlans.set(file, { bytes });
    }
  }
  const handle = Object.freeze({});
  handles.set(handle, { root: context.root, command, plans, rulePlans, codePlans, batch, preparationContext: context });
  return handle;
}

function bindAcceptanceAuditContext(context, handle) {
  const binding = handles.get(handle);
  if (!binding) return false;
  handles.delete(handle);
  if (!samePath(context.root, binding.root)) return false;
  contexts.set(context, binding);
  return true;
}

function getAcceptanceAuditBatch(handle) {
  const binding = handles.get(handle);
  if (!binding?.batch) return null;
  return { descriptor: binding.batch.descriptor,
    verify: () => verifyReacceptanceBatchDependencies(binding.preparationContext, binding.batch) };
}

function consumeAcceptanceAuditPlan(context, file, capability, gateConfig) {
  const binding = contexts.get(context);
  const plans = binding?.[capability];
  const plan = plans?.get(file);
  if (!plan) return null;
  plans.delete(file);
  if (binding.batch && !verifyReacceptanceBatchDependencies(context, binding.batch, gateConfig).ok) return null;
  const { resolveAcceptanceCommand } = require('./AcceptanceProofRunner.js');
  const resolution = resolveAcceptanceCommand({ repoRoot: context.root, gateConfig, commandId: binding.command.commandId });
  if (!samePath(context.root, binding.root) || !resolution.ok
    || resolution.command.commandSpecHash !== binding.command.commandSpecHash
    || resolution.command.scope !== binding.command.scope
    || !resolution.command.scopeFiles.includes(file)) return null;
  try {
    if (!fs.readFileSync(path.resolve(context.root, file)).equals(plan.bytes)) return null;
  } catch { return null; }
  return plan;
}

function takeAcceptanceAuditPending(context, file, gateConfig) {
  return consumeAcceptanceAuditPlan(context, file, 'plans', gateConfig)?.records || [];
}

function takeAcceptanceAuditDocDone(context, file) {
  const gateConfig = require('../DocumentGate/DocumentGateConfig.js').getDocumentGateConfig(context.config);
  return Boolean(consumeAcceptanceAuditPlan(context, file, 'rulePlans', gateConfig));
}

function takeAcceptanceAuditCodeDone(context, file) {
  if (!contexts.has(context)) return null;
  const gateConfig = require('../DocumentGate/DocumentGateConfig.js').getDocumentGateConfig(context.config);
  const plan = consumeAcceptanceAuditPlan(context, file, 'codePlans', gateConfig);
  if (!plan) return null;
  const token = Object.freeze({});
  codeProjections.set(token, { context, file, coverage: plan.coverage, configCoverage: plan.configCoverage });
  return token;
}

function isAcceptanceAuditCodeTestCovered(context, file, token, feature, testPath) {
  const projection = codeProjections.get(token);
  return Boolean(projection && projection.context === context && projection.file === file
    && projection.coverage.get(featureSourceKey(feature))?.has(normalizePath(String(testPath || '').trim())));
}

function isAcceptanceAuditConfigCovered(context, file, token, feature) {
  const projection = codeProjections.get(token);
  return Boolean(projection && projection.context === context && projection.file === file
    && featureType(feature) === 'config' && projection.configCoverage.has(configFeatureKey(feature)));
}

function featureType(feature) {
  return String(feature.evidence?.type || 'code').trim().toLowerCase() || 'code';
}

function featureSourceKey(feature) {
  const files = Array.isArray(feature.evidence?.files) ? feature.evidence.files : [];
  return JSON.stringify([feature.id, files.map((file) => normalizePath(String(file).trim())).sort()]);
}

function collectCodeSeedCoverage(repoRoot, features, seeds) {
  const { commandInvokesTest } = require('../Rules/PlanAcceptanceRules.js');
  const coverage = new Map();
  for (const feature of features) {
    if (featureType(feature) !== 'code' || !Array.isArray(feature.evidence?.files) || !feature.evidence.files.length) continue;
    const covered = new Set();
    for (const test of feature.evidence.tests || []) {
      const wanted = normalizePath(String(test).trim());
      if (seeds.some(({ command, proof }) => {
        if (!commandInvokesTest(command, repoRoot, wanted)) return false;
        const scoped = new Set((proof.freshness?.scopeFiles?.entries || [])
          .filter((entry) => entry.exists === true).map((entry) => entry.path));
        return [...feature.evidence.files, wanted].every((file) => {
          const normalized = normalizePath(String(file).trim());
          return command.scopeFiles?.includes(normalized) && scoped.has(normalized);
        });
      })) covered.add(wanted);
    }
    coverage.set(featureSourceKey(feature), covered);
  }
  return coverage;
}

function configFeatureKey(feature) {
  const normalized = (paths) => (Array.isArray(paths) ? paths : []).map((file) => normalizePath(String(file).trim())).sort();
  return JSON.stringify([feature.id, normalized(feature.evidence?.files), normalized(feature.evidence?.tests)]);
}

function collectConfigSeedCoverage(features, seeds) {
  const coverage = new Set();
  for (const feature of features) {
    const files = feature.evidence?.files;
    const tests = feature.evidence?.tests || [];
    if (featureType(feature) !== 'config' || !Array.isArray(files) || !files.length || !Array.isArray(tests)) continue;
    const required = [...files, ...tests].map((file) => normalizePath(String(file).trim()));
    if (required.some((file) => !file)) continue;
    // 配置证据沿用路径合同；同一个已验证 seed 必须完整覆盖 files 和全部声明 tests。
    if (seeds.some(({ command, proof }) => {
      const scoped = new Set((proof.freshness?.scopeFiles?.entries || [])
        .filter((entry) => entry.exists === true).map((entry) => normalizePath(String(entry.path).trim())));
      return required.every((file) => command.scopeFiles?.includes(file) && scoped.has(file));
    })) coverage.add(configFeatureKey(feature));
  }
  return coverage;
}

function executeAcceptanceAuditInWorker(command, options, entryFile) {
  return new Promise((resolve) => {
    const stdout = [];
    const stderr = [];
    let bytes = 0;
    let error;
    let result;
    let worker;
    let timer;
    const finish = () => {
      clearTimeout(timer);
      resolve({ status: result?.status ?? null, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr),
        ...(result?.reacceptanceBatch ? { reacceptanceBatch: result.reacceptanceBatch } : {}),
        ...(result?.acceptanceError ? { acceptanceError: result.acceptanceError } : {}),
        ...(error ? { error: { code: error } } : {}) });
    };
    const stop = (code) => {
      if (error) return;
      error = code;
      worker.terminate().catch(() => {});
    };
    try {
      worker = new Worker(__filename, { workerData: { task: 'acceptance-audit', command, options, entryFile },
        stdout: true, stderr: true });
      timer = setTimeout(() => stop('ETIMEDOUT'), command.timeoutMs);
      const capture = (chunks) => (chunk) => {
        const remaining = Math.max(0, 1024 * 1024 - bytes);
        if (remaining) chunks.push(Buffer.from(chunk).subarray(0, remaining));
        bytes += chunk.length;
        if (bytes > 1024 * 1024) stop('ENOBUFS');
      };
      worker.stdout.on('data', capture(stdout));
      worker.stderr.on('data', capture(stderr));
      worker.on('message', (message) => {
        if (message?.type === 'audit-result' && Number.isInteger(message.status)) result = message;
      });
      worker.on('error', () => { error ||= 'EIO'; });
      // 退出后才交回 runner，超时/超量不能遗留后台审计或晚到输出。
      worker.on('exit', (code) => {
        if (!error && (code !== 0 || !result)) error = 'EIO';
        finish();
      });
    } catch {
      error = 'EIO';
      finish();
    }
  });
}

module.exports = { getSelfAuditArgs, prepareAcceptanceAuditContext, bindAcceptanceAuditContext,
  takeAcceptanceAuditPending, takeAcceptanceAuditDocDone, takeAcceptanceAuditCodeDone, isAcceptanceAuditCodeTestCovered,
  isAcceptanceAuditConfigCovered,
  executeAcceptanceAuditInWorker, getAcceptanceAuditBatch };

if (!isMainThread && workerData?.task === 'acceptance-audit') {
  Promise.resolve().then(async () => {
    const result = await require(workerData.entryFile).executeAcceptanceAudit(workerData.command, workerData.options);
    parentPort.postMessage({ type: 'audit-result', status: result.exitCode,
      ...(result.reacceptanceBatch ? { reacceptanceBatch: result.reacceptanceBatch } : {}),
      ...(result.acceptanceError ? { acceptanceError: result.acceptanceError } : {}) });
    parentPort.close();
  }).catch((error) => {
    console.error(String(error?.stack || error));
    process.exitCode = 3;
    parentPort.close();
  });
}
