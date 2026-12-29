// @aiep aiep-implementation-plan#feature/integrity-canonical-hash
//
// Integrity 哈希的 EOL-不变规范化。
// 直接对磁盘字节 sha256 会让 Windows CRLF / fresh-checkout LF 的同一文件产出
// 不同 hash，导致 allowlist 在不同工作树之间不可移植。这里把 CRLF 字节序列
// 归一为 LF 再 hash，确保 GenerateAllowlist / TemplateLoader 在任意 EOL 状态
// 下都得到相同结果，孤立的 0x0d 保留以避免破坏二进制内容或 CR-only 行尾。

const fs = require('fs');
const crypto = require('crypto');

function canonicalizeTextBytes(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.indexOf(0x0d) === -1) return buf;
  const out = Buffer.allocUnsafe(buf.length);
  let j = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) continue;
    out[j++] = buf[i];
  }
  return out.subarray(0, j);
}

function sha256CanonicalTextHex(absPath) {
  const buf = fs.readFileSync(absPath);
  const norm = canonicalizeTextBytes(buf);
  return crypto.createHash('sha256').update(norm).digest('hex');
}

module.exports = { canonicalizeTextBytes, sha256CanonicalTextHex };
