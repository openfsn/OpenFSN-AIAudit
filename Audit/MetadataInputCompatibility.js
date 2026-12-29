// @aiep closeout-receipt-validation-cost-plan#feature/validation-cost
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const RAW_HASH = /^[a-f0-9]{64}$/;
const ANCHOR = /^\/\/[ \t]+@aiep[ \t]+[a-zA-Z0-9._-]+#(?:feature|policy)\/[a-zA-Z0-9._/-]+[ \t]*$/;

function independentComment(line) {
  if (!/^\/\/(?:[ \t].*)?$/.test(line)) return false;
  if (ANCHOR.test(line)) return true;
  const body = line.slice(2).trim();
  return !/^[#@]|^\/\s*<reference\b|source(?:Mapping)?URL|\b(?:eslint|tslint|jshint|jscs|istanbul|c8|prettier|coverage|v8|deno-lint|flowlint|webpack|rollup|vite|parcel|swc|babel)\b/i.test(body);
}

function currentBytes(file, input, repoRoot) {
  if (typeof file !== 'string' || !input || !RAW_HASH.test(input.sha256 || '') || typeof input.realPath !== 'string'
    || typeof repoRoot !== 'string' || !path.isAbsolute(repoRoot) || !path.isAbsolute(input.realPath)
    || !/\.[cm]?js$/.test(file) || path.isAbsolute(file) || /^[a-z]:/i.test(file) || file.includes('\\') || file !== path.posix.normalize(file)
    || file.startsWith('/') || file.startsWith('../')) return null;
  const root = path.resolve(repoRoot), target = path.resolve(root, file);
  if (target !== path.resolve(input.realPath)) return null;
  try {
    let cursor = root;
    const rootInfo = fs.lstatSync(root);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return null;
    const parts = file.split('/');
    for (const [index, part] of parts.entries()) {
      cursor = path.join(cursor, part);
      const info = fs.lstatSync(cursor);
      if (info.isSymbolicLink() || (index === parts.length - 1 ? !info.isFile() : !info.isDirectory())) return null;
    }
    const bytes = fs.readFileSync(target);
    if (hash(bytes) !== input.sha256) return null;
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes) || /[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029\ufeff]/.test(text)) return null;
    return bytes;
  } catch { return null; }
}

function reviewedMetadataInput(file, before, after, options = {}) {
  if (before && options.allowLeadingComments !== true) return null;
  if (!before && (options.allowAnchorCarrier !== true
    || !Array.isArray(options.anchorCarrierPaths) || !options.anchorCarrierPaths.includes(file))) return null;
  if (before && (before.realPath !== after?.realPath || !RAW_HASH.test(before.sha256 || ''))) return null;
  const bytes = currentBytes(file, after, options.repoRoot);
  if (!bytes) return null;
  const basis = { beforeRawHash: before ? 'sha256:' + before.sha256 : null, afterRawHash: 'sha256:' + after.sha256 };
  if (!before) {
    const text = bytes.toString('utf8');
    if (!text.endsWith('\n')) return null;
    const lines = text.slice(0, -1).split('\n');
    if (!lines.length || lines.length > 64 || !lines.every(independentComment) || !lines.some((line) => ANCHOR.test(line))) return null;
    return { ...basis, policy: 'verified-comment-anchor-carrier-v1', removedPrefixLines: lines.length,
      reason: '已登记的新载体仅含独立行注释与合法锚点；调用方已声明不消费该载体' };
  }
  let offset = 0;
  for (let count = 1; count <= 64; count++) {
    const newline = bytes.indexOf(0x0a, offset);
    if (newline < 0 || !independentComment(bytes.subarray(offset, newline).toString('utf8'))) return null;
    offset = newline + 1;
    const previous = bytes.subarray(offset);
    if (previous.subarray(0, 2).toString('ascii') === '#!') return null;
    // 只移除完整前缀行并对剩余原字节验证旧身份，不解析或重写旧文件。
    if (hash(previous) === before.sha256) return { ...basis, policy: 'verified-leading-line-comments-v1', removedPrefixLines: count,
      reason: '当前原字节仅增加独立文件头注释；精确移除前缀后重建旧raw身份，调用方已声明不读取注释' };
  }
  return null;
}

module.exports = { reviewedMetadataInput };
