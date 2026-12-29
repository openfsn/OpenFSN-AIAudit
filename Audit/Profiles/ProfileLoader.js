// @aiep m1-workspace-skeleton-plan#feature/audit-root-resolver
/**
 * AIEP §17 Profile 加载器。
 *
 * 职责：
 * 1. 加载并校验 Profile manifest JSON（§17.1）
 * 2. 生命周期检查（active/deprecated/archived — §17.4）
 * 3. 多 Profile 冲突仲裁（§17.2C）
 * 4. 生成 tightens 映射供 RuleLevelPolicy 消费
 */

const fs = require('fs');
const path = require('path');

// §17.1: Profile manifest 必填字段
const REQUIRED_MANIFEST_FIELDS = [
  'id',
  'version',
  'coreVersion',
  'target',
  'status',
];

const VALID_TARGETS = new Set([
  'language',
  'workflow',
  'compliance',
  'editor',
  'ci',
  'template-contract',
]);

const VALID_STATUSES = new Set(['active', 'deprecated', 'archived']);

/**
 * 从 JSON 文件加载单个 Profile manifest。
 * @param {string} manifestPath — 绝对路径
 * @returns {{ profile: object, errors: string[] }}
 */
function loadProfileManifest(manifestPath) {
  const errors = [];
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    return { profile: null, errors: [`Profile manifest 解析失败：${e.message}`] };
  }

  if (!raw || typeof raw !== 'object') {
    return { profile: null, errors: ['Profile manifest 必须是 JSON 对象'] };
  }

  // 必填字段校验
  for (const field of REQUIRED_MANIFEST_FIELDS) {
    if (!Object.hasOwn(raw, field) || raw[field] === undefined || raw[field] === null) {
      errors.push(`缺少必填字段：${field}`);
    }
  }

  if (raw.target && !VALID_TARGETS.has(raw.target)) {
    errors.push(`target 取值非法：「${raw.target}」（合法值：${[...VALID_TARGETS].join(', ')}）`);
  }

  if (raw.status && !VALID_STATUSES.has(raw.status)) {
    errors.push(`status 取值非法：「${raw.status}」（合法值：active / deprecated / archived）`);
  }

  if (raw.status === 'deprecated') {
    if (!raw.deprecatedSince) errors.push('status=deprecated 时 MUST 提供 deprecatedSince');
    if (!raw.plannedRemovalVersion) errors.push('status=deprecated 时 MUST 提供 plannedRemovalVersion');
  }

  if (errors.length > 0) {
    return { profile: null, errors };
  }

  return {
    profile: normalizeProfile(raw),
    errors: [],
  };
}

function normalizeProfile(raw) {
  return {
    id: String(raw.id || ''),
    version: String(raw.version || ''),
    coreVersion: String(raw.coreVersion || ''),
    target: String(raw.target || ''),
    status: String(raw.status || 'active'),
    deprecatedSince: raw.deprecatedSince ? String(raw.deprecatedSince) : undefined,
    plannedRemovalVersion: raw.plannedRemovalVersion ? String(raw.plannedRemovalVersion) : undefined,
    addsRoles: Array.isArray(raw.addsRoles) ? raw.addsRoles.map(String) : [],
    addsRules: Array.isArray(raw.addsRules) ? raw.addsRules.map(String) : [],
    tightens: Array.isArray(raw.tightens) ? raw.tightens.map(String) : [],
    extends: Array.isArray(raw.extends) ? raw.extends.map(String) : [],
    conflictsWith: Array.isArray(raw.conflictsWith) ? raw.conflictsWith.map(String) : [],
  };
}

/**
 * 从配置的 profile id 列表加载所有 Profile。
 * 搜索目录：`<auditScriptRoot>/Audit/Profiles/<id>.profile.json`
 *
 * @param {string} repoRoot 宿主仓库根（保留参数，兼容调用方）
 * @param {string[]} profileIds — 如 ['aiep-doc-engineering']
 * @param {string} [auditScriptRoot] AIAudit 包根（绝对路径）
 * @returns {{ profiles: object[], tightens: Map<string, string>, errors: string[] }}
 */
function loadProfiles(repoRoot, profileIds, auditScriptRoot) {
  if (!Array.isArray(profileIds) || profileIds.length === 0) {
    return { profiles: [], tightens: new Map(), errors: [] };
  }

  const root =
    auditScriptRoot && String(auditScriptRoot).trim()
      ? path.resolve(auditScriptRoot)
      : path.join(repoRoot, 'packages', 'aiaudit');
  const profilesDir = path.join(root, 'Audit', 'Profiles');
  const loaded = [];
  const errors = [];

  for (const profileId of profileIds) {
    const manifestPath = path.join(profilesDir, `${profileId}.profile.json`);
    if (!fs.existsSync(manifestPath)) {
      errors.push(`Profile「${profileId}」的 manifest 文件不存在：${manifestPath}`);
      continue;
    }

    const { profile, errors: loadErrors } = loadProfileManifest(manifestPath);
    if (loadErrors.length > 0) {
      errors.push(...loadErrors.map((e) => `Profile「${profileId}」: ${e}`));
      continue;
    }

    loaded.push(profile);
  }

  if (errors.length > 0) {
    return { profiles: [], tightens: new Map(), errors };
  }

  return finalizeProfileLoading(loaded);
}

/**
 * 生命周期过滤 + 冲突仲裁 + tightens 合并。
 */
function finalizeProfileLoading(profiles) {
  const errors = [];
  const active = [];

  for (const p of profiles) {
    if (p.status === 'archived') {
      errors.push(`document-gate.archived-profile: Profile「${p.id}」已归档，MUST NOT 加载执行`);
      continue;
    }
    if (p.status === 'deprecated') {
      // MUST 加载并执行，但输出弃用提示
      errors.push(`[deprecation] Profile「${p.id}」已弃用（since ${p.deprecatedSince}，planned removal ${p.plannedRemovalVersion}）`);
    }
    active.push(p);
  }

  // §17.2C: 互斥 Profile 检查
  const conflictErrors = checkProfileConflicts(active);
  errors.push(...conflictErrors);
  if (conflictErrors.length > 0) {
    return { profiles: [], tightens: new Map(), errors };
  }

  // §17.2C: tightens 合并（多 Profile 收紧同一 ruleId → 取最高级）
  const tightens = mergeTightens(active);

  return { profiles: active, tightens, errors };
}

/**
 * §17.2C: 互斥 Profile 同时加载 → 拒绝执行。
 */
function checkProfileConflicts(profiles) {
  const errors = [];
  const loadedIds = new Set(profiles.map((p) => p.id));

  for (const p of profiles) {
    for (const conflictId of p.conflictsWith) {
      if (loadedIds.has(conflictId)) {
        errors.push(
          `互斥 Profile 同时加载：「${p.id}」与「${conflictId}」互斥（conflictsWith），MUST 退出码 2 拒绝执行`,
        );
      }
    }
  }

  return errors;
}

/**
 * §17.2C: 将多个 Profile 的 tightens 合并为单层映射。
 * 多 Profile 收紧同一 ruleId 时取最高等级（failure > warning > pass > skipped）。
 */
const TIGHTEN_LEVEL_RANK = { failure: 4, warning: 3, pass: 2, skipped: 1 };

function mergeTightens(profiles) {
  const merged = new Map(); // ruleId → level

  for (const p of profiles) {
    for (const entry of p.tightens) {
      // tightens 条目格式: "ruleId:level" 如 "document-rules.doc-stale:failure"
      const colonIdx = entry.lastIndexOf(':');
      if (colonIdx < 0) continue;
      const ruleId = entry.slice(0, colonIdx).trim();
      const level = entry.slice(colonIdx + 1).trim();
      if (!ruleId || !TIGHTEN_LEVEL_RANK[level]) continue;

      const existingRank = TIGHTEN_LEVEL_RANK[merged.get(ruleId)] || 0;
      const newRank = TIGHTEN_LEVEL_RANK[level];
      if (newRank > existingRank) {
        merged.set(ruleId, level);
      }
    }
  }

  return merged;
}

module.exports = {
  REQUIRED_MANIFEST_FIELDS,
  loadProfileManifest,
  loadProfiles,
  mergeTightens,
};
