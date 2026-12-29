// @aiep encoding-validity-governance-plan#feature/encoding-rule
/**
 * encoding-validity 规则：对「新增文本文件」做纯字节级 UTF-8 有效性检测。
 *
 * 判据（一律 error）：无效 UTF-8 字节序列、UTF-8 BOM、UTF-16/UTF-32 BOM。
 * 范围：仅 isAddedFile（存量改动文件不查，旧项目存量任意编码零影响）+ isTextFile 扩展名白名单。
 * 二进制排除：扩展名白名单先筛 + 读原始 Buffer 后含 NUL 字节（0x00）判二进制跳过（BOM 探测先于 NUL，
 *   以免 UTF-16/UTF-32 BOM 文件的 NUL 字节把它们误当二进制放过）。
 * 零依赖：纯 JS 字节状态机校验 UTF-8，不引入第三方解析器、不建并行执行链。
 * audit-all 豁免：规则在 ConfigurableRules 标 changeDriven:true，RuleRunner 全量模式短路 skipped。
 * 不做：mojibake 启发式（误报高，本次不做）；非 UTF-8 字符集合法性识别（纯 JS 做不到，遗留项目靠 enabled:false）。
 */
const fs = require('fs');
const path = require('path');
const { isAddedFile, isTextFile } = require('../FileUtils.js');
const { failure, info, pass, warning } = require('../RuleRunner.js');

const VALID_LEVELS = ['failure', 'warning', 'info', 'pass'];

/**
 * 字节级判定单个文件的编码合法性。
 * @param {Buffer} buffer 原始字节
 * @returns {{ kind: 'ok'|'binary'|'bom'|'invalid-utf8', label?: string }}
 */
function inspectEncoding(buffer) {
  const bomLabel = detectBom(buffer);
  if (bomLabel) return { kind: 'bom', label: bomLabel };
  // BOM 探测后再判二进制：UTF-16/UTF-32 正文含 NUL，须先被 BOM 拦截，避免误当二进制放过。
  if (buffer.includes(0x00)) return { kind: 'binary' };
  if (!isValidUtf8(buffer)) return { kind: 'invalid-utf8' };
  return { kind: 'ok' };
}

/**
 * 探测字节序标记（BOM）。UTF-32 须先于 UTF-16 判定（FF FE 前缀重叠）。
 * @param {Buffer} buffer
 * @returns {string|null} 命中的 BOM 名称，未命中返回 null
 */
function detectBom(buffer) {
  const len = buffer.length;
  if (len >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return 'UTF-8 BOM (EF BB BF)';
  }
  if (len >= 4 && buffer[0] === 0xff && buffer[1] === 0xfe && buffer[2] === 0x00 && buffer[3] === 0x00) {
    return 'UTF-32 LE BOM (FF FE 00 00)';
  }
  if (len >= 4 && buffer[0] === 0x00 && buffer[1] === 0x00 && buffer[2] === 0xfe && buffer[3] === 0xff) {
    return 'UTF-32 BE BOM (00 00 FE FF)';
  }
  if (len >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return 'UTF-16 LE BOM (FF FE)';
  }
  if (len >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return 'UTF-16 BE BOM (FE FF)';
  }
  return null;
}

/**
 * 纯 JS UTF-8 字节序列有效性校验：拒绝非法前导字节、截断序列、非法续字节、过长编码、
 * 代理区码点（U+D800–U+DFFF）与超出 U+10FFFF 的码点。
 * @param {Buffer} buffer
 * @returns {boolean}
 */
function isValidUtf8(buffer) {
  const len = buffer.length;
  let i = 0;
  while (i < len) {
    const b = buffer[i];
    if (b <= 0x7f) {
      i += 1;
      continue;
    }
    let extra;
    let min;
    if (b >= 0xc2 && b <= 0xdf) {
      extra = 1;
      min = 0x80;
    } else if (b >= 0xe0 && b <= 0xef) {
      extra = 2;
      min = 0x800;
    } else if (b >= 0xf0 && b <= 0xf4) {
      extra = 3;
      min = 0x10000;
    } else {
      // 0x80–0xC1（续字节作前导 / C0·C1 过长前导）与 0xF5–0xFF 均非法。
      return false;
    }
    if (i + extra >= len) return false; // 序列被截断
    let cp = b & (0x7f >> (extra + 1));
    for (let j = 1; j <= extra; j += 1) {
      const cont = buffer[i + j];
      if (cont < 0x80 || cont > 0xbf) return false; // 非法续字节
      cp = (cp << 6) | (cont & 0x3f);
    }
    if (cp < min) return false; // 过长编码
    if (cp > 0x10ffff) return false; // 超出 Unicode 范围
    if (cp >= 0xd800 && cp <= 0xdfff) return false; // UTF-16 代理区码点
    i += extra + 1;
  }
  return true;
}

/**
 * 解析本规则的严重度：显式 ruleLevels['encoding-validity'] > 结构化字段 encodingValidity.level > 默认 failure。
 * @param {import('../AuditContext.js').AuditContext} context
 * @param {{ level?: string }} cfg
 * @returns {string}
 */
function resolveEncodingLevel(context, cfg) {
  const configuredLevel = context.config.ruleLevels?.['encoding-validity'];
  if (VALID_LEVELS.includes(configuredLevel)) return configuredLevel;
  if (VALID_LEVELS.includes(cfg.level)) return cfg.level;
  return 'failure';
}

function resultForLevel(level, payload) {
  if (level === 'warning') return warning(payload);
  if (level === 'info') return info(payload);
  if (level === 'pass') return pass(payload);
  return failure(payload);
}

/**
 * encoding-validity 规则入口。
 * @param {import('../AuditContext.js').AuditContext} context
 * @returns {import('../RuleRunner.js').Result[]|null}
 */
function checkEncodingValidity(context) {
  const cfg = context.config.encodingValidity || {};
  if (cfg.enabled !== true) return null;

  const level = resolveEncodingLevel(context, cfg);
  const maxBytes = Number.isInteger(context.config.maxReadableBytes) ? context.config.maxReadableBytes : 1024 * 1024;
  const source = context.config.sources?.audit || '';
  const results = [];

  for (const file of context.changedFiles) {
    if (!isAddedFile(file)) continue;
    if (!isTextFile(file.path, context.config.textExtensions)) continue;
    const absolute = path.join(context.root, file.path);
    let stats;
    try {
      stats = fs.statSync(absolute);
    } catch {
      continue; // 文件不存在（如已删除）跳过
    }
    if (!stats.isFile() || stats.size > maxBytes) continue; // 超限文件按既有约定不校验内容
    let buffer;
    try {
      buffer = fs.readFileSync(absolute);
    } catch {
      continue;
    }

    const verdict = inspectEncoding(buffer);
    if (verdict.kind === 'ok' || verdict.kind === 'binary') continue;

    if (verdict.kind === 'bom') {
      results.push(resultForLevel(level, {
        id: 'encoding-validity.bom',
        message: `新增文本文件含字节序标记（BOM），受管仓库要求无 BOM 的 UTF-8：${file.path}（${verdict.label}）`,
        files: [file.path],
        source,
        suggestion: '以「UTF-8（无 BOM）」重新保存该文件；多数编辑器可在编码菜单切换。遗留非 UTF-8 项目可在 AiAudit.config.js 设 encodingValidity.enabled=false。',
        tags: ['encoding'],
      }));
      continue;
    }

    results.push(resultForLevel(level, {
      id: 'encoding-validity.invalid-utf8',
      message: `新增文本文件含无效 UTF-8 字节序列：${file.path}`,
      files: [file.path],
      source,
      suggestion: '该文件不是合法 UTF-8（可能为 GBK/Shift-JIS 等遗留编码或已损坏）。请转存为 UTF-8；本规则仅查新增文件，遗留项目可在 AiAudit.config.js 设 encodingValidity.enabled=false。',
      tags: ['encoding'],
    }));
  }

  return results.length > 0 ? results : null;
}

module.exports = {
  checkEncodingValidity,
  inspectEncoding,
  isValidUtf8,
};
