// @aiep single-document-logical-transaction-plan#feature/integration
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { writeTextAtomically } = require('./DocSessionStore.js');
const { compareCiInputs, assertNativeIdentity } = require('./CiInputCompatibility.js');
const { compareObservedStepInputs, verifyObservedDirSnapshots, getTrackerSha256, validateStepDependenciesStructure } = require('./CiStepDependencyCompatibility.js');

const SCHEMA = 'aiaudit-ci-run-v1';
const LEGACY_SCHEMA = 'aiaudit-ci-legacy-reviewed-v1';
const versionCache = new Map();
const DYNAMIC_INPUT_STEPS = new Map([
  ['npm run audit', '依赖当前 Git 变更、受管文档和运行产物'],
  ['npm run check:p4-git-imports', '依赖当前 Git tracked/untracked 集合'],
  ['npm run test:template-diff -- --all', '依赖 Git 模板基线与引用解析'],
  ['npm run verify:trust-loop:latest', '依赖按时间选择的动态 Trust Loop manifest'],
  ['npm run verify:pkg-bin', '依赖构建产物与本轮打包 smoke 状态'],
  ['node Tests/AuditIntegration/CheckCliUsability.mjs', '依赖 dist 中实际 EXE 及其时间戳'],
  ['node Tests/AuditIntegration/CheckCliProductization.mjs', '依赖 dist 中实际 EXE'],
  ['node Tests/AuditIntegration/CheckCliVerifyCommand.mjs', '可执行 dist 中实际 EXE 的 verify 分支'],
  ['node Tests/AuditIntegration/CheckDocumentTemplateQuality.mjs', '依赖当前受管 Plan 正文'],
  ['node Tests/AuditIntegration/CheckTemplateContractSpecSnippet.mjs', '依赖未纳入静态快照的受管 spec 文档'],
  ['node Tests/AuditIntegration/CheckTemplateContractArchitectureSnippet.mjs', '依赖未纳入静态快照的受管 spec 文档'],
  ['node Tests/AuditIntegration/CheckDocLogicalConvenience.mjs', '依赖实际文档、doc-op 和 session 规模'],
]);
const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const digest = (value) => hash(JSON.stringify(value));
function fail(message) { throw new Error(`CI 续跑：${message}`); }
function rawFile(file) {
  const realPath = fs.realpathSync.native(file);
  const bytes = fs.readFileSync(realPath);
  return { path: realPath, size: bytes.length, sha256: hash(bytes) };
}
function executeCommand(command, args, cwd, env, options = {}) {
  return spawnSync(command, args, { cwd, env, shell: process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command), encoding: 'utf8', windowsHide: true, ...options });
}
function commandOutput(command, args, cwd, env) {
  const result = executeCommand(command, args, cwd, env, { timeout: 15000 });
  if (result.status !== 0) fail(`无法核实命令身份：${command}`);
  return result.stdout.trim();
}
function versionOf(entry, cwd, env) {
  const key = `${entry.path}:${entry.sha256}`;
  if (!versionCache.has(key)) versionCache.set(key, commandOutput(entry.path, ['--version'], cwd, { ...env, AIAUDIT_DISABLE_EVENT_LOG: '1' }));
  return versionCache.get(key);
}
function resolveCommand(command, cwd, env, { pathOnly = false, acceptFile = () => true } = {}) {
  if (path.isAbsolute(command)) return rawFile(command);
  const suffixes = process.platform === 'win32' && !path.extname(command) ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : [''];
  const directories = (process.platform === 'win32' && !pathOnly ? [cwd] : []).concat(String(env.PATH || env.Path || '').split(path.delimiter).filter((directory) => !pathOnly || directory.trim()));
  for (const directory of directories) for (const suffix of suffixes) {
    const file = path.resolve(directory || cwd, command + suffix);
    try { if (fs.statSync(file).isFile() && acceptFile(file)) return rawFile(file); } catch {}
  }
  return { command, missing: true };
}
function isInstalledNativeEntry(file) {
  const realPath = fs.realpathSync.native(file);
  if ([file, realPath].some((entry) => /(?:^|[/\\])node_modules(?:[/\\]|$)/i.test(entry))) return false;
  fs.accessSync(realPath, fs.constants.X_OK);
  const descriptor = fs.openSync(realPath, 'r');
  const header = Buffer.alloc(4);
  try { fs.readSync(descriptor, header, 0, 4, 0); } finally { fs.closeSync(descriptor); }
  if (process.platform === 'win32') return header.subarray(0, 2).toString() === 'MZ';
  return ['7f454c46', 'feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca'].includes(header.toString('hex'));
}
function resolveInstalledAiaudit(cwd = process.cwd(), env = process.env) {
  return resolveCommand(process.platform === 'win32' ? 'aiaudit.exe' : 'aiaudit', cwd, env, { pathOnly: true, acceptFile: isInstalledNativeEntry });
}
function runInstalledAiaudit(args, { cwd = process.cwd(), env = process.env, stdio = 'inherit' } = {}) {
  const entry = resolveInstalledAiaudit(cwd, env);
  if (entry.missing) throw new Error('当前 PATH 中未找到全局安装的 AIAudit 原生入口，请按正式安装流程检查。');
  return executeCommand(entry.path, args, cwd, env, { shell: false, stdio });
}
function stepSpec(step) {
  return { id: step.id, command: step.command, args: step.args || [], commandText: step.commandText || [step.command, ...(step.args || [])].join(' '), parallelGroup: step.parallelGroup || '' };
}
function validateSteps(steps) {
  if (!Array.isArray(steps) || !steps.length) fail('步骤清单无效');
  const ids = new Set();
  for (const step of steps) {
    if (!step || typeof step.id !== 'string' || !step.id || ids.has(step.id) || typeof step.command !== 'string' || !Array.isArray(step.args) || step.args.some((arg) => typeof arg !== 'string')) fail('步骤身份无效或重复');
    ids.add(step.id);
  }
}
function inputFiles(cwd) {
  const files = new Set();
  const visit = (relative) => {
    const normalized = relative.replace(/\\/g, '/');
    if (/^(?:packages\/aiaudit\/(?:docs|Artifacts)|Tests\/AuditIntegration\/\.tmp|\.openfsn\/aiaudit\/(?:temp|logs|docs|doc-ops|doc-sessions|doc-transactions|doc-archive|TrustLoop))(?:\/|$)/.test(normalized)) return;
    const target = path.join(cwd, relative);
    if (!fs.existsSync(target)) return;
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() && fs.statSync(target).isDirectory()) return;
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(target)) {
        if (/^(node_modules|temp|dist|build|\.git|\.cache)$/i.test(entry)) continue;
        visit(path.join(relative, entry));
      }
    } else if (/\.(?:[cm]?js|md|json|ya?ml|tpl|sh|ps1)$/.test(relative) || /(?:^|[/\\])Fixtures[/\\]/.test(relative) || /^\.(?:gitattributes|gitignore|npmrc)$/.test(path.basename(relative))) files.add(normalized);
  };
  for (const directory of ['packages/aiaudit', 'Tests', 'scripts', '.openfsn/aiaudit']) visit(directory);
  for (const entry of fs.readdirSync(cwd)) if (/\.(?:md|json|[cm]?js|ya?ml)$/.test(entry) || ['.gitattributes', '.gitignore', '.npmrc'].includes(entry)) visit(entry);
  return [...files].sort();
}
function captureCiIdentity({ cwd, steps, env = process.env, candidateExe, previous, final = false }) {
  cwd = fs.realpathSync.native(cwd);
  const files = inputFiles(cwd);
  const previousInputs = new Map((previous?.inputs || []).map((item) => [item.file, item]));
  const inputs = files.map((file) => {
    const absolute = path.join(cwd, file);
    const stat = fs.statSync(absolute);
    const old = previousInputs.get(file);
    const realPath = fs.realpathSync.native(absolute);
    const stamp = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${realPath}`;
    return { file, realPath, stamp, sha256: !final && old?.stamp === stamp ? old.sha256 : hash(fs.readFileSync(absolute)) };
  });
  const stableInputs = inputs.map(({ file, realPath, sha256 }) => ({ file, realPath, sha256 }));
  let runtime = previous?.runtime;
  if (!runtime || final) {
    const git = resolveCommand('git', cwd, env);
    const npm = resolveCommand('npm', cwd, env);
    const aiaudit = resolveInstalledAiaudit(cwd, env);
    const candidate = candidateExe ? rawFile(candidateExe) : null;
    runtime = {
      cwd, head: commandOutput('git', ['rev-parse', 'HEAD'], cwd, env),
      gitDir: commandOutput('git', ['rev-parse', '--absolute-git-dir'], cwd, env),
      commonDir: path.resolve(cwd, commandOutput('git', ['rev-parse', '--git-common-dir'], cwd, env)),
      node: { ...rawFile(process.execPath), version: process.version, platform: process.platform, arch: process.arch },
      git: { ...git, version: git.missing ? null : versionOf(git, cwd, env) }, npm: { ...npm, version: npm.missing ? null : versionOf(npm, cwd, env) }, aiaudit,
      candidate: candidate && { ...candidate, version: versionOf(candidate, cwd, env) },
      aiauditVersion: aiaudit.missing ? null : versionOf(aiaudit, cwd, env),
      environment: Object.fromEntries(Object.keys(env).filter((key) => /^(?:PATH|PATHEXT|NODE_OPTIONS|NODE_PATH|CI|TZ|LANG|LC_ALL|COMSPEC|HOME|USERPROFILE|TEMP|TMP|SYSTEMROOT|APPDATA|TEMPLATE_DIFF_BASE)$/i.test(key) || /^(?:npm_config_|OFSL_)/i.test(key) || /^AIAUDIT_/.test(key) && !/^AIAUDIT_(?:STATE_DIR|EVENT_SOURCE|CI_TEMP_ROOT|CI_JOBS|CI_PKG_BIN_CANDIDATE|CI_DEP_[A-Z0-9_]+)$/.test(key)).sort().map((key) => [key, hash(String(env[key]))])),
      commands: [...new Set(steps.map((step) => step.command))].map((command) => ({ command, entry: resolveCommand(command === 'node' ? process.execPath : command, cwd, env) })),
    };
  }
  const specs = steps.map(stepSpec);
  return { digest: digest({ runtime, inputs: stableInputs, steps: specs }), runtime, inputs, steps: specs };
}
function writeJson(file, payload) {
  const written = writeTextAtomically(file, `${JSON.stringify(payload, null, 2)}\n`);
  if (!written.ok) fail(`持久化失败：${written.code} ${file}`);
}
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function parseHeader(text) {
  const lines = text.split('\n');
  const prefixes = ['step=', 'command=', 'exitCode=', 'signal=', 'durationMs='];
  if (!prefixes.every((prefix, index) => lines[index]?.startsWith(prefix))) fail('原日志 header 无效');
  return { step: lines[0].slice(5), command: lines[1].slice(8), exitCode: Number(lines[2].slice(9)), signal: lines[3].slice(7), durationMs: Number(lines[4].slice(11)) };
}
function readHeader(file) { return parseHeader(fs.readFileSync(file, 'utf8')); }
function verifiedLog(record, step) {
  try {
    const bytes = fs.readFileSync(record.logPath);
    const text = bytes.toString('utf8');
    const header = parseHeader(text);
    return Buffer.from(text, 'utf8').equals(bytes) && hash(bytes) === record.logHash && header.step === step.id && header.command === step.commandText && header.exitCode === 0 && header.signal === '' && Number.isFinite(header.durationMs) && header.durationMs >= 0 && header.durationMs === record.durationMs ? text : null;
  } catch { return null; }
}
function validateNativeSummary(parent) {
  if (parent.status === 'running') {
    if (parent.summary || parent.completedAt) fail('原生 running manifest 含终态汇总');
    return;
  }
  const summary = parent.summary;
  const selection = new Set(parent.selection.map((step) => step.id));
  const planned = parent.status === 'planned';
  if (!['passed', 'failed', 'planned'].includes(parent.status) || !Number.isFinite(Date.parse(parent.completedAt)) || !summary || !Number.isInteger(summary.exitCode) || summary.exitCode < 0 || (!planned && (parent.status === 'passed') !== (summary.exitCode === 0)) || planned && (summary.planned !== true || summary.executed?.length !== 0) || !planned && summary.planned === true || summary.scope !== parent.scope || typeof summary.inputDrift !== 'boolean' || !Array.isArray(summary.invalidated)) fail('原生终态 manifest 无效');
  for (const name of ['executed', 'reused', 'pending']) {
    if (!Array.isArray(summary[name]) || summary[name].some((id) => typeof id !== 'string') || new Set(summary[name]).size !== summary[name].length) fail('原生汇总集合无效或重复');
  }
  if ([...summary.executed, ...summary.reused].some((id) => !selection.has(id)) || summary.executed.some((id) => summary.reused.includes(id))) fail('原生执行汇总与 selection 不符');
  if (!Array.isArray(summary.reconciliation) || summary.reconciliation.length !== parent.steps.length) fail('原生 reconciliation 无效');
  for (let index = 0; index < parent.steps.length; index++) {
    const item = summary.reconciliation[index];
    if (!item || item.id !== parent.steps[index].id || !['executed', 'reused', 'pending'].includes(item.state) || item.invalidated !== (summary.inputDrift || summary.invalidated.some((entry) => entry?.id === item.id))) fail('原生 reconciliation 身份或状态无效');
    if (summary.inputDrift && item.state !== 'pending' || item.state === 'executed' && !summary.executed.includes(item.id) || item.state === 'reused' && !summary.reused.includes(item.id) || !summary.inputDrift && item.state === 'pending' && summary.reused.includes(item.id)) fail('原生 reconciliation 与执行汇总不符');
  }
  if (digest(summary.pending) !== digest(summary.reconciliation.filter((item) => item.state === 'pending').map((item) => item.id)) || summary.fullSuitePassed !== (!planned && parent.scope === 'full' && summary.exitCode === 0 && summary.pending.length === 0)) fail('原生 pending 或全量结果汇总不符');
}
function unexecutedPending(parent, id, location) {
  if (!['passed', 'failed', 'planned'].includes(parent.status) || parent.summary?.inputDrift !== false || !parent.summary.pending.includes(id) || parent.summary.executed.includes(id) || parent.summary.reused.includes(id)) return false;
  try { fs.lstatSync(location); return false; } catch (error) { return error.code === 'ENOENT'; }
}
function validateParent(parent, identity, steps, source) {
  if (![SCHEMA, LEGACY_SCHEMA].includes(parent?.schema)) fail('输入 schema 无效');
  const entries = parent.schema === SCHEMA ? parent.results : parent.entries;
  if (!Array.isArray(entries) || new Set(entries.map((entry) => entry.id)).size !== entries.length) fail('结果身份重复或缺失');
  if (parent.schema === SCHEMA) {
    assertNativeIdentity(parent.identity);
    validateSteps(parent.steps);
    validateSteps(parent.selection);
    if (digest(parent.steps.map(stepSpec)) !== digest(parent.identity.steps)) fail('原生步骤清单与输入身份不符');
    if (!parent.identity?.digest || !parent.runId || !['full', 'subset'].includes(parent.scope) || entries.length !== parent.selection.length || entries.some((entry, index) => entry.id !== parent.selection[index].id || entry.file !== `step-results/${String(index + 1).padStart(3, '0')}.json`)) fail('原生 manifest 无效');
    if (parent.scope === 'full' && digest(parent.selection.map(stepSpec)) !== digest(parent.steps.map(stepSpec))) fail('原生 full selection 与完整步骤清单不符');
    validateNativeSummary(parent);
  } else {
    if (!parent.baseline?.digest || !parent.review?.reviewer || !parent.review?.basis || !Array.isArray(parent.review.unknownHistoricalFields) || !Array.isArray(parent.forceRerun)) fail('legacy 审查字段缺失');
    if (parent.baseline.digest !== identity.digest) fail('legacy 当前 baseline 已漂移');
    for (const entry of entries) {
      if (!entry.id || !entry.commandText || !entry.basis || !Array.isArray(entry.unknownHistoricalFields) || !entry.sources?.length || !entry.header || !entry.logPath || !entry.logHash) fail('legacy 逐项审查字段缺失');
      if (digest(readHeader(entry.logPath)) !== digest({ step: entry.header.step, command: entry.header.command, exitCode: entry.header.exitCode, signal: entry.header.signal, durationMs: entry.header.durationMs })) fail(`legacy 原 header 不符：${entry.id}`);
      for (const evidence of entry.sources) if (!evidence.path || rawFile(evidence.path).sha256 !== evidence.sha256) fail(`legacy 来源证据不符：${entry.id}`);
    }
  }
  return { parent, entries, source };
}
function resumeSources(value, cwd) {
  if (value === undefined || value === null) return [];
  const values = Array.isArray(value) ? value : [value];
  if (!values.length || values.length > 32 || values.some((item) => typeof item !== 'string' || !item.trim())) fail('resumeFrom 必须是 JSON 路径或最多 32 个路径的数组');
  try { return [...new Set(values.map((item) => fs.realpathSync.native(path.resolve(cwd, item))))]; }
  catch (error) { fail(`不能读取或接受输入：${error.message}`); }
}
function loadParents(sources, identity, steps) {
  const nodes = new Map(), active = new Set();
  function visit(file, depth, root = false) {
    file = fs.realpathSync.native(file);
    if (active.has(file)) fail('原生父链循环');
    if (nodes.has(file)) return nodes.get(file);
    if (depth > 32 || nodes.size >= 32) fail('原生父链超过 32 个节点或 32 层');
    const candidate = readJson(file);
    if (!root && candidate.schema === LEGACY_SCHEMA) return null;
    const loaded = validateParent(candidate, identity, steps, file);
    loaded.ancestors = [];
    loaded.incoming = 0;
    loaded.order = nodes.size;
    nodes.set(file, loaded);
    active.add(file);
    if (candidate.schema === SCHEMA) {
      let references = candidate.parent ? [candidate.parent] : [];
      if (Object.hasOwn(candidate, 'parents')) {
        if (!Array.isArray(candidate.parents) || candidate.parents.length > 32 || candidate.parents.some((item) => typeof item !== 'string' || !item.trim()) || (candidate.parents[0] || null) !== (candidate.parent || null)) fail('原生 parents 与 parent 不符或无效');
        references = candidate.parents;
      }
      if (references.some((item) => typeof item !== 'string' || !item.trim()) || !Number.isFinite(Date.parse(candidate.createdAt))) fail('原生父链路径或创建时间无效');
      for (const reference of references) {
        const ancestor = visit(path.resolve(path.dirname(file), reference), depth + 1);
        if (ancestor && !loaded.ancestors.includes(ancestor)) {
          loaded.ancestors.push(ancestor);
          ancestor.incoming++;
        }
      }
    }
    active.delete(file);
    return loaded;
  }
  try { for (const source of sources) visit(source, 1, true); }
  catch (error) { fail(`不能读取或接受输入：${error.message}`); }
  // 后代先于祖先；无父子关系时优先较新来源，避免旧成功掩盖新失败。
  const ready = [...nodes.values()].filter((node) => node.incoming === 0), ordered = [];
  while (ready.length) {
    ready.sort((left, right) => (Date.parse(right.parent.createdAt) || 0) - (Date.parse(left.parent.createdAt) || 0) || right.order - left.order);
    const current = ready.shift(); ordered.push(current);
    for (const ancestor of current.ancestors) if (--ancestor.incoming === 0) ready.push(ancestor);
  }
  return ordered;
}
function createCiRunState({ cwd, steps, allSteps, env, candidateExe, logDir, resumeFrom, scope }) {
  steps = steps.map(stepSpec); allSteps = allSteps.map(stepSpec);
  validateSteps(steps); validateSteps(allSteps);
  const identity = captureCiIdentity({ cwd, steps: allSteps, env, candidateExe });
  const sources = resumeSources(resumeFrom, cwd);
  const source = sources[0] || null;
  const parents = loadParents(sources, identity, steps);
  const runId = crypto.randomUUID();
  const manifestPath = path.join(logDir, 'run.json');
  const results = steps.map((step, index) => ({ id: step.id, file: `step-results/${String(index + 1).padStart(3, '0')}.json` }));
  const manifest = { schema: SCHEMA, runId, scope, createdAt: new Date().toISOString(), parent: source, parents: sources, identity, steps: allSteps, selection: steps, results, status: 'running' };
  const executed = [], reused = [], invalidated = [], records = new Map(), startedInputs = new Map();
  writeJson(manifestPath, manifest);
  const currentIdentity = (final = false) => captureCiIdentity({ cwd, steps: allSteps, env, candidateExe, previous: identity, final });
  const destination = (step) => path.join(logDir, results.find((item) => item.id === step.id).file);
  const store = (step, record) => { writeJson(destination(step), record); records.set(step.id, record); };
  function reuse(step) {
    step = stepSpec(step);
    if (!parents.length) return null;
    if (DYNAMIC_INPUT_STEPS.has(step.commandText)) {
      invalidated.push({ id: step.id, reason: `未绑定动态输入，必须真实执行：${DYNAMIC_INPUT_STEPS.get(step.commandText)}` });
      return null;
    }
    let record;
    let basis;
    let usedObservedDependencies = false;
    let hadCandidate = false;
    const failures = [];
    for (const ancestor of parents) {
      const entry = ancestor.entries.find((item) => item.id === step.id);
      if (!entry) continue;
      hadCandidate = true;
      try {
        if (ancestor.parent.schema === SCHEMA) {
          const location = path.resolve(path.dirname(ancestor.source), entry.file);
          if (unexecutedPending(ancestor.parent, step.id, location)) continue;
          if (!fs.realpathSync.native(location).startsWith(`${path.dirname(ancestor.source)}${path.sep}step-results${path.sep}`)) fail('结果路径越界');
          record = readJson(location);
          if (record.status !== 'passed' || ancestor.parent.summary?.inputDrift) throw new Error('较新记录未成功或运行内输入漂移，不得回退旧成功');
          if (!fs.realpathSync.native(record.logPath).startsWith(`${path.dirname(ancestor.source)}${path.sep}`)) throw new Error('原生日志路径越界');
          const completionKnown = Number.isFinite(Date.parse(record.completedAt)) || record.assurance === 'legacy-reviewed' && Number.isFinite(Date.parse(record.reusedAt)) && Array.isArray(record.unknownHistoricalFields) && record.basis;
          const selected = ancestor.parent.selection.find((item) => item.id === step.id);
          if (record.identityDigest !== ancestor.parent.identity.digest || record.runId !== ancestor.parent.runId || record.step.id !== step.id || digest(record.step) !== digest(selected) || digest(record.step) !== digest(step) || !completionKnown || record.exitCode !== 0 || record.signal) throw new Error('身份或完成记录无效');
          if (ancestor.parent.summary) {
            const summary = ancestor.parent.summary;
            const reconciled = summary.reconciliation.find((item) => item.id === step.id);
            if (![...summary.executed, ...summary.reused].includes(step.id) || reconciled && reconciled.state === 'pending') throw new Error('终态汇总与成功记录不符');
          }
          if (record.dependencies !== undefined && !validateStepDependenciesStructure(record.dependencies)) {
            throw new Error('步骤依赖记录结构无效');
          }
          if (record.dependencies) {
            // 若依赖记录与所属父运行快照中的 tracker sha256 不一致，说明 step-results 被篡改，立即阻断，禁止穿透到更早父节点。
            const parentTrackerInput = (ancestor.parent.identity?.inputs || []).find(
              (item) => item.file === 'packages/aiaudit/Audit/CiStepDependencyTracker.js',
            );
            if (parentTrackerInput && record.dependencies.trackerSha256 !== parentTrackerInput.sha256) {
              throw new Error('步骤依赖记录 trackerSha256 与父运行快照不符');
            }
          }
          if (record.dependencies?.complete === true && record.dependencies.trackerSha256 !== getTrackerSha256()) {
            failures.push('步骤观测追踪器已变更或记录哈希漂移');
            continue;
          }
          usedObservedDependencies = false;
          const compatibility = compareCiInputs(ancestor.parent.identity, identity, step, { steps: [...allSteps, ...steps, ...ancestor.parent.steps, ...ancestor.parent.selection] });
          if (compatibility.compatible) {
            if (record.dependencies?.complete === true && record.dependencies.observedDirs?.length > 0) {
              const liveDirCheck = verifyObservedDirSnapshots(identity.runtime.cwd, record.dependencies);
              if (!liveDirCheck.compatible) {
                failures.push(liveDirCheck.reason);
                continue;
              }
            }
            basis = compatibility.basis;
          } else if (record.dependencies) {
            const observed = compareObservedStepInputs(ancestor.parent.identity, identity, step, record.dependencies);
            if (!observed.compatible) {
              failures.push(observed.fallback ? compatibility.reason : observed.reason);
              continue;
            }
            basis = observed.basis;
            usedObservedDependencies = true;
          } else {
            failures.push(compatibility.reason);
            continue;
          }
        } else {
          if (ancestor.parent.forceRerun.includes(step.id) || entry.commandText !== step.commandText) throw new Error('显式重跑或命令漂移');
          record = { ...entry, step, identityDigest: identity.digest, status: 'passed', exitCode: 0, signal: '', durationMs: entry.header.durationMs, completedAt: null, assurance: 'legacy-reviewed' };
          basis = { policy: 'legacy-reviewed-v1', basis: entry.basis };
        }
        const logText = verifiedLog(record, step);
        if (logText === null) throw new Error('日志无效');
        const localLog = path.join(logDir, `reused-${steps.findIndex((item) => item.id === step.id) + 1}.log`);
        const copied = writeTextAtomically(localLog, logText);
        if (!copied.ok) fail(`复用日志持久化失败：${copied.code}`);
        const preserveDependencies = ancestor.parent.schema === SCHEMA
          && (ancestor.parent.identity.digest === identity.digest || usedObservedDependencies);
        const saved = { ...record, runId, identityDigest: identity.digest, logPath: localLog, reusedAt: new Date().toISOString(), origin: { manifest: ancestor.source, logPath: record.logPath, id: step.id, identityDigest: record.identityDigest, assurance: record.assurance || 'native', basis } };
        if (!preserveDependencies) delete saved.dependencies;
        store(step, saved); reused.push(step.id);
        return saved;
      } catch (error) { invalidated.push({ id: step.id, reason: error.message }); return null; }
    }
    if (hadCandidate) invalidated.push({ id: step.id, reason: [...new Set(failures)].join('；') || '父链没有有效成功证据' });
    return null;
  }
  function start(step) {
    const beforeDigest = currentIdentity().digest;
    startedInputs.set(step.id, beforeDigest);
    store(step, { runId, step: stepSpec(step), status: 'running', identityDigest: beforeDigest, startedAt: new Date().toISOString() });
  }
  function complete(result) {
    const unchanged = startedInputs.get(result.step.id) === identity.digest && currentIdentity().digest === identity.digest;
    if ((!unchanged || result.outcome.signal) && result.outcome.exitCode === 0) { result.outcome.exitCode = 1; result.outcome.stderr += '\nCI 相关输入漂移或进程被中断。\n'; }
    const record = { runId, step: stepSpec(result.step), status: result.outcome.exitCode === 0 && !result.outcome.signal && unchanged ? 'passed' : 'failed', identityDigest: identity.digest, logPath: result.logPath, logHash: rawFile(result.logPath).sha256, exitCode: result.outcome.exitCode, signal: result.outcome.signal, pid: result.outcome.pid, completedAt: new Date().toISOString(), durationMs: result.durationMs, ...(result.dependencies ? { dependencies: result.dependencies } : {}) };
    store(result.step, record); executed.push(result.step.id);
  }
  function failedStepIds() {
    const seen = new Set();
    const failed = new Set();
    for (const ancestor of parents) {
      if (ancestor.parent.schema !== SCHEMA) {
        for (const entry of ancestor.entries) {
          if (!seen.has(entry.id)) seen.add(entry.id);
        }
        continue;
      }
      const parentDir = path.dirname(ancestor.source);
      const stepResultsPrefix = `${parentDir}${path.sep}step-results${path.sep}`;
      for (const entry of ancestor.entries) {
        if (seen.has(entry.id)) continue;
        const location = path.resolve(parentDir, entry.file);
        if (unexecutedPending(ancestor.parent, entry.id, location)) continue;
        try {
          if (!fs.realpathSync.native(location).startsWith(stepResultsPrefix)) continue;
          const record = readJson(location);
          if (record?.status === 'failed' || record?.status === 'running') {
            failed.add(entry.id);
            seen.add(entry.id);
          } else if (record?.status === 'passed' && ancestor.parent.summary?.inputDrift !== true) {
            seen.add(entry.id);
          }
        } catch (error) {
          if (ancestor.parent.status === 'running' && error?.code === 'ENOENT') continue;
          seen.add(entry.id);
        }
      }
    }
    return failed;
  }
  function finish(exitCode, { planned = false } = {}) {
    const inputDrift = currentIdentity(true).digest !== identity.digest;
    if (inputDrift) exitCode = exitCode || 1;
    const reconciliation = allSteps.map((step) => ({ id: step.id, state: !inputDrift && records.get(step.id)?.status === 'passed' ? reused.includes(step.id) ? 'reused' : 'executed' : 'pending', invalidated: inputDrift || invalidated.some((item) => item.id === step.id) }));
    const pending = reconciliation.filter((item) => item.state === 'pending').map((item) => item.id);
    if (planned && executed.length) fail('预检不得包含真实执行记录');
    const fullSuitePassed = !planned && scope === 'full' && exitCode === 0 && pending.length === 0;
    const summary = { exitCode, scope, fullSuitePassed, inputDrift, manifestPath, executed, reused, invalidated, pending, reconciliation, ...(planned ? { planned: true } : {}) };
    writeJson(manifestPath, { ...manifest, status: planned ? 'planned' : exitCode === 0 ? 'passed' : 'failed', completedAt: new Date().toISOString(), summary });
    return summary;
  }
  return { identity, manifestPath, reuse, start, complete, finish, failedStepIds };
}
module.exports = { captureCiIdentity, createCiRunState, resolveInstalledAiaudit, runInstalledAiaudit, stepSpec, SCHEMA, LEGACY_SCHEMA };
