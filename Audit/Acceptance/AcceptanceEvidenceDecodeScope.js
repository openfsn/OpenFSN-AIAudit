// @aiep closeout-receipt-validation-cost-plan#feature/validation-cost
const MAX_DECODE_ENTRIES = 128;
const MAX_DECODE_BYTES = 16 * 1024 * 1024;
let activeScope = null;

function withAcceptanceEvidenceDecodeScope(callback) {
  const previous = activeScope;
  const scope = { entries: new Map(), bytes: 0 };
  activeScope = scope;
  try {
    const result = callback();
    if (result && typeof result.then === 'function') throw new TypeError('证据解码作用域只允许同步检查。');
    return result;
  } finally {
    scope.entries.clear();
    activeScope = previous;
  }
}

function decodeAcceptanceEvidence(input, decode) {
  const scope = activeScope;
  if (!scope) return decode();
  const key = JSON.stringify([input.root, input.ref, input.kind, input.rawHash]);
  const cached = scope.entries.get(key);
  // 调用方必须先重新安全读取；摘要相同仍核对本次原始字节。
  if (cached && cached.bytes.equals(input.bytes)) return structuredClone(cached.result);
  const result = decode();
  if (result?.ok !== true || scope.entries.size >= MAX_DECODE_ENTRIES
    || scope.bytes + input.bytes.length > MAX_DECODE_BYTES) return result;
  const entry = { bytes: Buffer.from(input.bytes), result: structuredClone(result) };
  if (cached) scope.bytes -= cached.bytes.length;
  scope.entries.set(key, entry);
  scope.bytes += entry.bytes.length;
  return result;
}

module.exports = { withAcceptanceEvidenceDecodeScope, decodeAcceptanceEvidence };
