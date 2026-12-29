#!/usr/bin/env node
// @aiep aiep-implementation-plan#feature/next06-constraints-fallback

const fs = require('fs');
const path = require('path');
const {
  getTemplatesDirAbs,
  collectTplJsonFiles,
  ALLOWLIST_REL,
} = require('./TemplateContractPaths.js');
const { sha256CanonicalTextHex } = require('./CanonicalHash.js');

const AUDIT_SCRIPT_ROOT = path.join(__dirname, '..', '..');
const TEMPLATE_DIR = getTemplatesDirAbs(AUDIT_SCRIPT_ROOT);
const AUDIT_DIR = path.join(AUDIT_SCRIPT_ROOT, 'Audit');
const OUT_PATH = path.join(__dirname, 'TemplateAllowlist.json');
const SYSTEM_TEMPLATES_COMMON_REL = path.join('Templates', 'System', 'SystemTemplatesCommon.json');

function hashFile(absPath) {
  return `sha256:${sha256CanonicalTextHex(absPath)}`;
}

/** 递归收集目录下所有 .js 文件（相对 auditScriptRoot） */
function collectJsFiles(dir, baseDir, out, skipDirNames) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (skipDirNames.has(ent.name)) continue;
      collectJsFiles(full, baseDir, out, skipDirNames);
    } else if (ent.name.endsWith('.js')) {
      const rel = path.relative(baseDir, full).split(path.sep).join('/');
      out[rel] = hashFile(full);
    }
  }
}

function main() {
  if (!fs.existsSync(TEMPLATE_DIR)) {
    console.error(`[GenerateAllowlist] missing directory: ${TEMPLATE_DIR}`);
    process.exit(1);
  }
  const out = {};

  const repoRoot = path.join(AUDIT_SCRIPT_ROOT, '..', '..');
  const tplFiles = collectTplJsonFiles(TEMPLATE_DIR, repoRoot);
  for (const { abs, relPosix, fileName } of tplFiles) {
    const id = fileName.replace(/\.tpl\.json$/i, '');
    if (Object.prototype.hasOwnProperty.call(out, id)) {
      console.error(`[GenerateAllowlist] duplicate template id "${id}" under Templates/`);
      process.exit(1);
    }
    out[id] = hashFile(abs);
    void relPosix;
  }

  const constantsPath = path.join(__dirname, 'TemplateContractConstants.json');
  if (fs.existsSync(constantsPath)) {
    out['_constants'] = hashFile(constantsPath);
  }

  const integrity = {};
  const skip = new Set(['node_modules', 'Templates', 'Vendor']);
  if (fs.existsSync(AUDIT_DIR)) {
    collectJsFiles(AUDIT_DIR, AUDIT_SCRIPT_ROOT, integrity, skip);
  }
  const diffDir = path.join(AUDIT_SCRIPT_ROOT, 'TemplateDiff');
  if (fs.existsSync(diffDir)) {
    collectJsFiles(diffDir, AUDIT_SCRIPT_ROOT, integrity, skip);
  }
  const hooksDir = path.join(AUDIT_SCRIPT_ROOT, 'GitHooks');
  if (fs.existsSync(hooksDir)) {
    collectJsFiles(hooksDir, AUDIT_SCRIPT_ROOT, integrity, new Set(['node_modules']));
  }
  const commonPath = path.join(AUDIT_SCRIPT_ROOT, SYSTEM_TEMPLATES_COMMON_REL);
  if (fs.existsSync(commonPath)) {
    integrity[SYSTEM_TEMPLATES_COMMON_REL.split(path.sep).join('/')] = hashFile(commonPath);
  }
  if (Object.keys(integrity).length > 0) {
    out['_integrity'] = integrity;
  }

  const outputBytes = Buffer.from(`${JSON.stringify(out, null, 2)}\n`, 'utf8');
  const outputUnchanged = fs.existsSync(OUT_PATH)
    && fs.readFileSync(OUT_PATH).equals(outputBytes);
  if (!outputUnchanged) fs.writeFileSync(OUT_PATH, outputBytes);

  const fileCount = Object.keys(integrity).length;
  console.log(
    `[GenerateAllowlist] ${outputUnchanged ? '未变更' : '已写入'} ${OUT_PATH}（${tplFiles.length} 个模板 + 常量 + ${fileCount} 个完整性文件）`,
  );
  console.log(`[GenerateAllowlist] allowlist rel: ${ALLOWLIST_REL}`);
}

try {
  main();
} catch (err) {
  console.error(`[GenerateAllowlist] ${err.message}`);
  process.exit(1);
}
