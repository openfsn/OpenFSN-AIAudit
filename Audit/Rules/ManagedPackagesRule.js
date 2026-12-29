// @aiep managed-packages-rule-plan#feature/rule
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { failure, info, pass, warning } = require('../RuleRunner.js');

const HASH_RE = /^sha256:[a-f0-9]{64}$/;
const MANAGED_PACKAGE_PATH_COLLATOR = new Intl.Collator('zh-CN', {
  numeric: false,
  sensitivity: 'variant',
});
const MANAGED_PACKAGE_PATH_ORDER_SUPPORTED =
  compareManagedPackagePath('治理规则.md', 'adr/0001-Commons通用包抽取.md') <= 0 &&
  compareManagedPackagePath('standards/adr/标准ADR总览.md', 'standards/adr/ADR模板.md') <= 0;

function compareManagedPackagePath(left, right) {
  return MANAGED_PACKAGE_PATH_COLLATOR.compare(left, right);
}

function isAsciiPath(value) {
  return /^[\x00-\x7f]*$/.test(value);
}

function isManagedPackagePathOutOfOrder(previous, current) {
  if (MANAGED_PACKAGE_PATH_ORDER_SUPPORTED) return compareManagedPackagePath(previous, current) > 0;
  if (isAsciiPath(previous) && isAsciiPath(current)) return previous.localeCompare(current) > 0;
  return false;
}

function checkManagedPackages(context) {
  const items = context.config.managedPackages;
  if (!Array.isArray(items) || items.length === 0) return null;
  const results = [];
  items.forEach((item, index) => {
    const errors = validateManagedPackage(context, item, index);
    const id = safeId(item, index);
    if (errors.length > 0) {
      results.push(resultForLevel(item?.level || 'failure', {
        id: `managed-packages.${id}`,
        message: `受管包 ${id} 校验失败：${errors.map((error) => error.message || String(error)).join('；')}`,
        files: [...new Set(errors.flatMap((error) => error.files || []))],
        source: source(context),
        suggestion: '确认 packageRoot、exposeAs、manifest、lockFile 和 requiredFiles 均存在且与包内 manifest/hash 一致。',
        tags: ['audit', 'managed-packages'],
        details: { errors: errors.map((error) => error.message || String(error)) },
      }));
    } else {
      results.push(pass({
        id: `managed-packages.${id}.pass`,
        message: `受管包 ${id} 校验通过。`,
        source: source(context),
        tags: ['audit', 'managed-packages'],
      }));
    }
  });
  return results.length > 0 ? results : null;
}

function validateManagedPackage(context, item, index) {
  const errors = [];
  const root = context.root;
  const id = safeId(item, index);
  if (!item || typeof item !== 'object' || Array.isArray(item)) return [err(`第 ${index + 1} 个 managedPackages 项必须是对象。`)];
  for (const key of ['name', 'packageRoot', 'exposeAs', 'manifest', 'lockFile']) {
    if (typeof item[key] !== 'string' || !item[key].trim()) errors.push(err(`${id}.${key} 缺失或不是非空字符串。`));
  }
  if (!Array.isArray(item.requiredFiles)) errors.push(err(`${id}.requiredFiles 必须是数组。`));
  if (errors.length > 0) return errors;
  const paths = {};
  for (const key of ['packageRoot', 'exposeAs', 'lockFile']) {
    const safe = safeRelativePath(item[key], key);
    if (!safe.ok) errors.push(err(`${id}.${key}: ${safe.message}`));
    else paths[key] = safe.value;
  }
  const manifestSafe = safeRelativePath(item.manifest, 'manifest');
  if (!manifestSafe.ok) errors.push(err(`${id}.manifest: ${manifestSafe.message}`));
  const requiredFiles = [];
  for (const file of item.requiredFiles) {
    const safe = safeRelativePath(file, 'requiredFiles[]');
    if (!safe.ok) errors.push(err(`${id}.requiredFiles[]: ${safe.message}`));
    else requiredFiles.push(safe.value);
  }
  if (errors.length > 0) return errors;
  const packageLiteral = path.resolve(root, paths.packageRoot);
  const exposeLiteral = path.resolve(root, paths.exposeAs);
  const lockLiteral = path.resolve(root, paths.lockFile);
  if (!isInside(root, packageLiteral)) errors.push(err(`${id}.packageRoot 字面路径逃出仓库：${paths.packageRoot}`, [paths.packageRoot]));
  if (!isInside(root, exposeLiteral)) errors.push(err(`${id}.exposeAs 字面路径逃出仓库：${paths.exposeAs}`, [paths.exposeAs]));
  if (!isInside(root, lockLiteral)) errors.push(err(`${id}.lockFile 字面路径逃出仓库：${paths.lockFile}`, [paths.lockFile]));
  if (errors.length > 0) return errors;
  if (!tryLstat(packageLiteral)) return [err(`${id}.packageRoot 不存在：${paths.packageRoot}`, [paths.packageRoot])];
  const canonicalPackageRoot = tryRealpath(packageLiteral);
  if (!canonicalPackageRoot) return [err(`${id}.packageRoot 无法解析真实路径：${paths.packageRoot}`, [paths.packageRoot])];
  const packageJson = readJson(path.join(canonicalPackageRoot, 'package.json'), `${id}.packageRoot/package.json`, errors, ['package.json']);
  if (!packageJson) return errors;
  if (packageJson.name !== item.name) errors.push(err(`${id}.package.json name 与配置不匹配：${packageJson.name} != ${item.name}`, ['package.json']));
  if (!packageJson.version) errors.push(err(`${id}.package.json 缺少 version。`, ['package.json']));
  const manifestLiteral = path.resolve(packageLiteral, manifestSafe.value);
  if (!isInside(packageLiteral, manifestLiteral)) errors.push(err(`${id}.manifest 字面路径逃出 packageRoot：${manifestSafe.value}`, [paths.packageRoot]));
  const manifestReal = tryRealpath(manifestLiteral);
  if (!manifestReal) errors.push(err(`${id}.manifest 不存在或无法解析：${manifestSafe.value}`, [paths.packageRoot]));
  else if (!isInside(canonicalPackageRoot, manifestReal)) errors.push(err(`${id}.manifest 真实路径逃出 canonical package root：${manifestSafe.value}`, [paths.packageRoot]));
  if (errors.length > 0) return errors;
  const manifest = readJson(manifestReal, `${id}.manifest`, errors, [paths.packageRoot]);
  if (!manifest) return errors;
  validateManifest(id, manifest, packageJson, canonicalPackageRoot, requiredFiles, errors);
  const exposeStats = tryLstat(exposeLiteral);
  if (!exposeStats) errors.push(err(`${id}.exposeAs 不存在：${paths.exposeAs}`, [paths.exposeAs]));
  const exposeReal = exposeStats ? tryRealpath(exposeLiteral) : null;
  const lock = readJson(lockLiteral, `${id}.lockFile`, errors, [paths.lockFile]);
  if (!lock) return errors;
  validateLock(id, lock, item, packageJson, manifestReal, paths, errors);
  if (lock.mode === 'copy') {
    validateCopyMirror(id, exposeLiteral, manifest, errors, [paths.exposeAs]);
  } else if (lock.mode === 'symlink' || lock.mode === 'junction') {
    if (!exposeStats) errors.push(err(`${id}.exposeAs 不存在，无法验证 ${lock.mode} 模式。`, [paths.exposeAs]));
    else if (!exposeReal || !(samePath(exposeReal, canonicalPackageRoot) || isInside(canonicalPackageRoot, exposeReal))) {
      errors.push(err(`${id}.exposeAs 真实目标不是 canonical package root 或其内部：${paths.exposeAs}`, [paths.exposeAs]));
    }
  } else {
    errors.push(err(`${id}.lockFile mode 非法：${lock.mode}`, [paths.lockFile]));
  }
  validateEntryReferences(id, item, root, paths.exposeAs, errors);
  return errors;
}

// entryReferences（可选）：宿主入口文件（如 AGENTS.md）必须引用 exposeAs，确保读者被导向受管包。
// 通用能力：仅按 item 配置的相对路径与 exposeAs 字面子串校验，不含任何生态语义。
function validateEntryReferences(id, item, root, exposePosix, errors) {
  if (item.entryReferences === undefined) return;
  if (!Array.isArray(item.entryReferences)) {
    errors.push(err(`${id}.entryReferences 必须是数组。`));
    return;
  }
  for (const ref of item.entryReferences) {
    const safe = safeRelativePath(ref, 'entryReferences[]');
    if (!safe.ok) { errors.push(err(`${id}.entryReferences[]: ${safe.message}`)); continue; }
    const literal = path.resolve(root, safe.value);
    if (!isInside(root, literal)) { errors.push(err(`${id}.entryReferences 字面路径逃出仓库：${safe.value}`, [safe.value])); continue; }
    if (!fs.existsSync(literal)) { errors.push(err(`${id}.entryReferences 入口文件不存在：${safe.value}`, [safe.value])); continue; }
    let content;
    try { content = fs.readFileSync(literal, 'utf8'); } catch (error) { errors.push(err(`${id}.entryReferences 入口文件读取失败：${safe.value}（${error.message}）`, [safe.value])); continue; }
    if (!content.includes(exposePosix)) {
      errors.push(err(`${id}.entryReferences 入口未引用 exposeAs（${exposePosix}）：${safe.value}`, [safe.value]));
    }
  }
}

function validateManifest(id, manifest, packageJson, packageRoot, requiredFiles, errors) {
  if (manifest.schemaVersion !== 1) errors.push(err(`${id}.manifest schemaVersion 必须为 1。`));
  if (manifest.name !== packageJson.name) errors.push(err(`${id}.manifest name 与 package.json 不匹配。`));
  if (manifest.version !== packageJson.version) errors.push(err(`${id}.manifest version 与 package.json 不匹配。`));
  if (manifest.hashAlgorithm !== 'sha256') errors.push(err(`${id}.manifest hashAlgorithm 必须为 sha256。`));
  if (manifest.textCanonicalization !== 'utf8-no-bom-lf') errors.push(err(`${id}.manifest textCanonicalization 必须为 utf8-no-bom-lf。`));
  if (!Array.isArray(manifest.files)) { errors.push(err(`${id}.manifest files 必须是数组。`)); return; }
  const seen = new Set();
  let previous = '';
  const byPath = new Map();
  for (const file of manifest.files) {
    if (!file || typeof file !== 'object') { errors.push(err(`${id}.manifest files[] 必须是对象。`)); continue; }
    const safe = safeRelativePath(file.path, 'manifest.files[].path');
    if (!safe.ok) { errors.push(err(`${id}.manifest ${safe.message}`)); continue; }
    if (seen.has(safe.value)) errors.push(err(`${id}.manifest files[] 路径重复：${safe.value}`));
    seen.add(safe.value);
    if (previous && isManagedPackagePathOutOfOrder(previous, safe.value)) errors.push(err(`${id}.manifest files[] 未按 path 升序。`));
    previous = safe.value;
    byPath.set(safe.value, file);
    if (file.kind !== 'text') errors.push(err(`${id}.manifest 仅支持 kind=text：${safe.value}`));
    if (!HASH_RE.test(file.sha256 || '')) errors.push(err(`${id}.manifest hash 格式非法：${safe.value}`));
    const full = path.resolve(packageRoot, safe.value);
    const real = tryRealpath(full);
    if (!real || !isInside(packageRoot, real)) { errors.push(err(`${id}.manifest 文件不存在或真实路径逃出 package root：${safe.value}`)); continue; }
    const currentHash = sha256Text(fs.readFileSync(real, 'utf8'));
    if (currentHash !== file.sha256) errors.push(err(`${id}.manifest 文件 hash 不匹配：${safe.value}`));
  }
  for (const required of requiredFiles) if (!byPath.has(required)) errors.push(err(`${id}.requiredFiles 未出现在 manifest：${required}`));
}

function validateLock(id, lock, item, packageJson, manifestReal, paths, errors) {
  if (lock.schemaVersion !== 1) errors.push(err(`${id}.lockFile schemaVersion 必须为 1。`, [paths.lockFile]));
  for (const key of ['name', 'packageRoot', 'exposeAs', 'manifest']) if (lock[key] !== item[key]) errors.push(err(`${id}.lockFile ${key} 与配置不匹配。`, [paths.lockFile]));
  if (lock.version !== packageJson.version) errors.push(err(`${id}.lockFile version 与 package.json 不匹配。`, [paths.lockFile]));
  if (lock.manifestSha256 !== sha256Bytes(fs.readFileSync(manifestReal))) errors.push(err(`${id}.lockFile manifestSha256 不匹配。`, [paths.lockFile]));
  if (!['copy', 'symlink', 'junction'].includes(lock.mode)) errors.push(err(`${id}.lockFile mode 必须为 copy/symlink/junction。`, [paths.lockFile]));
}

function validateCopyMirror(id, exposeRoot, manifest, errors, files) {
  const expected = new Set(manifest.files.map((file) => file.path));
  const actual = new Set(listFiles(exposeRoot));
  for (const rel of expected) {
    const target = path.join(exposeRoot, rel);
    if (!fs.existsSync(target)) { errors.push(err(`${id}.copy 镜像缺文件：${rel}`, files)); continue; }
    const manifestFile = manifest.files.find((file) => file.path === rel);
    if (sha256Text(fs.readFileSync(target, 'utf8')) !== manifestFile.sha256) errors.push(err(`${id}.copy 镜像 hash 不匹配：${rel}`, files));
  }
  for (const rel of actual) if (!expected.has(rel)) errors.push(err(`${id}.copy 镜像存在 manifest 外额外文件：${rel}`, files));
}

function listFiles(root) {
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) for (const child of listFiles(full)) out.push(`${entry.name}/${child}`);
    else if (entry.isFile()) out.push(entry.name);
  }
  return out.sort();
}
function safeRelativePath(value, label) {
  if (typeof value !== 'string' || !value.trim()) return { ok: false, message: `${label} 必须是非空相对路径。` };
  const raw = value.trim();
  if (/\0|[\u0000-\u001f]/u.test(raw)) return { ok: false, message: `${label} 包含控制字符。` };
  if (/^[A-Za-z]:/.test(raw) || raw.startsWith('\\\\') || raw.startsWith('//') || path.isAbsolute(raw)) return { ok: false, message: `${label} 禁止绝对路径、drive 前缀或 UNC。` };
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized === '.' || normalized === '..' || normalized.split('/').includes('..')) return { ok: false, message: `${label} 禁止空路径、.、.. 或父级逃逸。` };
  return { ok: true, value: normalized };
}
function readJson(filePath, label, errors, files = []) { if (!fs.existsSync(filePath)) { errors.push(err(`${label} 不存在。`, files)); return null; } try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (error) { errors.push(err(`${label} JSON 解析失败：${error.message}`, files)); return null; } }
function tryLstat(filePath) { try { return fs.lstatSync(filePath); } catch { return null; } }
function tryRealpath(filePath) { try { return fs.realpathSync.native(filePath); } catch { return null; } }
function canonicalizeText(text) { const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; return withoutBom.replace(/\r\n?/g, '\n'); }
function sha256Text(text) { return `sha256:${crypto.createHash('sha256').update(canonicalizeText(text), 'utf8').digest('hex')}`; }
function sha256Bytes(buffer) { return `sha256:${crypto.createHash('sha256').update(buffer).digest('hex')}`; }
function isInside(parent, child) { const rel = path.relative(path.resolve(parent), path.resolve(child)); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); }
function samePath(a, b) { return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase(); }
function safeId(item, index) { return (item && typeof item.id === 'string' && item.id.trim()) || (item && typeof item.name === 'string' && item.name.trim()) || `item-${index + 1}`; }
function source(context) { return context.config.sources?.audit || ''; }
function err(message, files = []) { const error = new Error(message); error.files = files; return error; }
function resultForLevel(level, payload) { if (level === 'warning') return warning(payload); if (level === 'info') return info(payload); if (level === 'pass') return pass(payload); return failure(payload); }
module.exports = { checkManagedPackages, compareManagedPackagePath, isManagedPackagePathOutOfOrder };
