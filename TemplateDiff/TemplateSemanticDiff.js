// @aiep projectprompt-entry-strictness-plan#feature/semanticdiff-promote-rule
/**
 * 语义化模板差异分析（仅开发/CLI/CI）。
 * 不加载 AIAudit、不改运行时；只做结构化对比与风险分级。
 * 语义常量统一从 TemplateContractConstants.json 读取。
 */

const path = require('path');
const C = require(path.join(__dirname, '..', 'Audit', 'Template', 'TemplateContractConstants.json'));

/**
 * @typedef {{ level: 'error'|'warn', code: string, msg: string }} TemplateDiffIssue
 */

/**
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const ak = Object.keys(a).sort();
  const bk = Object.keys(b).sort();
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i++) {
    const k = ak[i];
    if (k !== bk[i]) return false;
    if (!deepEqual(a[k], b[k])) return false;
  }
  return true;
}

/**
 * @param {unknown} v
 */
function coerceBoolLike(v) {
  if (v === true) return true;
  if (v === false || v === undefined || v === null) return false;
  return Boolean(v);
}

/**
 * 仅允许进化块「纯新增字段」：不得删键、不得改已有键取值。
 * @param {unknown} oldE
 * @param {unknown} newE
 * @returns {TemplateDiffIssue[]}
 */
function diffEvolution(oldE, newE) {
  /** @type {TemplateDiffIssue[]} */
  const out = [];
  if (oldE === undefined || oldE === null) {
    if (newE !== undefined && newE !== null && typeof newE === 'object' && !Array.isArray(newE)) {
      out.push({
        level: 'warn',
        code: 'evolution-added',
        msg: '进化配置 evolution 从无到有：请在 PR 中说明演进路线',
      });
    }
    return out;
  }
  if (typeof oldE !== 'object' || oldE === null || Array.isArray(oldE)) {
    out.push({
      level: 'error',
      code: 'evolution-invalid-old',
      msg: '基线模板 evolution 块类型无效，无法用语义 diff 收口',
    });
    return out;
  }
  if (newE === undefined || newE === null || typeof newE !== 'object' || Array.isArray(newE)) {
    out.push({
      level: 'error',
      code: 'evolution-removed-or-corrupt',
      msg: '破坏性变更：evolution 块被移除或不再是对象',
    });
    return out;
  }

  /** @type {Record<string, unknown>} */
  const o = /** @type {Record<string, unknown>} */ (oldE);
  /** @type {Record<string, unknown>} */
  const n = /** @type {Record<string, unknown>} */ (newE);
  const oldKeys = new Set(Object.keys(o));
  for (const key of Object.keys(o)) {
    if (!(key in n)) {
      out.push({
        level: 'error',
        code: `evolution-key-removed:${key}`,
        msg: `破坏性变更：删除 evolution.${key}`,
      });
      continue;
    }
    let oldVal = o[key];
    let newVal = n[key];
    if (key === 'mode') {
      const norm = (v) => C.evolutionModeValues[v] || v;
      oldVal = norm(oldVal);
      newVal = norm(newVal);
    }
    if (!deepEqual(oldVal, newVal)) {
      out.push({
        level: 'error',
        code: `evolution-value-changed:${key}`,
        msg: `破坏性变更：evolution.${key} 取值被修改`,
      });
    }
  }
  /** 仅新增 evolution 键视为 add-only 安全扩展（不记入 warn/error） */

  return out;
}

/**
 * @param {unknown} md
 */
function normalizeRequired(md) {
  if (!md || typeof md !== 'object' || Array.isArray(md)) return [];
  const r = /** @type {{ required?: unknown }} */ (md).required;
  return Array.isArray(r) ? r.filter((x) => typeof x === 'string') : [];
}

/**
 * @param {{ required?: unknown } | null | undefined} sec
 */
function sectionsRequiredEntries(sec) {
  if (!sec || typeof sec !== 'object') return {};
  /** @type {Record<string, Record<string, unknown>>} */
  const byId = {};
  const req = /** @type {{ required?: unknown }} */ (sec).required;
  if (!Array.isArray(req)) return byId;
  for (const e of req) {
    if (e && typeof e === 'object' && !Array.isArray(e)) {
      /** @type {{ id?: unknown }} */
      const o = /** @type {{ id?: unknown }} */ (e);
      const id = o.id != null ? String(o.id) : '';
      if (id) byId[id] = o;
    }
  }
  return byId;
}

/** DocumentGate / Loader 对拍用槽位键（其余视为试验田扩展元数据）。 */
const SECTION_GATE_KEYS = C.sectionGateKeys;

/** 允许在必选 section 上「纯新增」的键（不得改既有键值语义）。 */
const SECTION_ADDITIVE_KEYS = new Set(C.sectionAdditiveKeys);

/** GovernancePlanV1：legacy freeTitle 槽位 id → 附录形 canonical id（括号中文 title 不变）。 */
const GOVERNANCE_PLAN_V1_LEGACY_TO_APPENDIX = new Map([
  ['bg', 'background'],
  ['goals', 'currentGoals'],
  ['plan', 'implementationPlan'],
  ['accept-criteria', 'acceptanceCriteria'],
  ['impl-status', 'implementationStatus'],
  ['features', 'featureList'],
  ['accept-rec', 'acceptanceRecords'],
  ['risk', 'risks'],
  ['tests', 'testPlan'],
  ['security', 'securityImpact'],
  ['docs-sync', 'documentationSync'],
]);

/**
 * GovernancePlanV1：`scope` 等同 id，自 note+title 收敛为附录形 guidance（title 中文不变）。
 * @param {Record<string, unknown>} oldSlot
 * @param {Record<string, unknown>} newSlot
 */
function isGovernancePlanV1AppendixSameIdSlot(oldSlot, newSlot) {
  const id = oldSlot.id != null ? String(oldSlot.id) : '';
  if (!id || String(newSlot.id) !== id) return false;
  const ot = oldSlot.title != null ? String(oldSlot.title).trim() : '';
  const nt = newSlot.title != null ? String(newSlot.title).trim() : '';
  if (ot !== nt || ot === '') return false;
  const oldNote = oldSlot.note != null ? String(oldSlot.note).trim() : '';
  const newNote = newSlot.note != null ? String(newSlot.note).trim() : '';
  if (oldNote === '' || newNote !== '') return false;
  const g = newSlot.guidance != null ? String(newSlot.guidance).trim() : '';
  if (g === '') return false;
  return true;
}

/**
 * @param {Record<string, unknown>} slot
 */
function pickGateSection(slot) {
  /** @type {Record<string, unknown>} */
  const o = {};
  for (const k of SECTION_GATE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(slot, k)) o[k] = slot[k];
  }
  return o;
}

/**
 * Gate 形状不变，且仅新增 SECTION_ADDITIVE_KEYS 中的键（或全文不变）。
 * @param {Record<string, unknown>} oldSlot
 * @param {Record<string, unknown>} newSlot
 */
function isSectionAdditiveExtension(oldSlot, newSlot) {
  if (!deepEqual(pickGateSection(oldSlot), pickGateSection(newSlot))) return false;
  const oldKeys = Object.keys(oldSlot);
  for (const k of oldKeys) {
    if (!Object.prototype.hasOwnProperty.call(newSlot, k)) return false;
    if (!deepEqual(oldSlot[k], newSlot[k])) return false;
  }
  for (const k of Object.keys(newSlot)) {
    if (Object.prototype.hasOwnProperty.call(oldSlot, k)) continue;
    if (!SECTION_ADDITIVE_KEYS.has(k)) return false;
  }
  return true;
}

/**
 * `title` 收敛为与 `id` 同形（Markdown `##` 左段即 slot id）；`note` 与其它键不变。
 * @param {Record<string, unknown>} oldSlot
 * @param {Record<string, unknown>} newSlot
 */
function isGateTitleAlignedToId(oldSlot, newSlot) {
  const id = oldSlot.id != null ? String(oldSlot.id) : '';
  if (!id || String(newSlot.id) !== id) return false;
  if (!deepEqual(oldSlot.note, newSlot.note)) return false;
  const nt = newSlot.title != null ? String(newSlot.title) : '';
  const ot = oldSlot.title != null ? String(oldSlot.title) : '';
  if (nt !== id) return false;
  if (ot.toLowerCase() !== id.toLowerCase()) return false;
  const keys = new Set([...Object.keys(oldSlot), ...Object.keys(newSlot)]);
  for (const k of keys) {
    if (k === 'title') continue;
    if (!deepEqual(oldSlot[k], newSlot[k])) return false;
  }
  return true;
}

/**
 * ArchitectureV1：legacy（title 与 id 同形 + note 为括号）→ 附录形（缺省 note + title 为括号短标题）。
 * Loader 对 Gate 仍产出相同 canonical/slotNote 时，Markdown 标题行可逐字不变。
 */
function isBracketTitleEncodingMigration(oldSlot, newSlot) {
  const id = oldSlot.id != null ? String(oldSlot.id) : '';
  if (!id || String(newSlot.id) !== id) return false;
  const oldNote = oldSlot.note != null ? String(oldSlot.note).trim() : '';
  const oldTitle = oldSlot.title != null ? String(oldSlot.title).trim() : '';
  if (oldNote === '' || oldTitle.toLowerCase() !== id.toLowerCase()) return false;
  const newNote = newSlot.note != null ? String(newSlot.note).trim() : '';
  if (newNote !== '') return false;
  const newTitle = newSlot.title != null ? String(newSlot.title).trim() : '';
  if (newTitle === '' || newTitle === id) return false;
  return true;
}

/**
 * bodyFormat 从有效枚举值变为 ""（跳过校验），其它键不变 → 安全放松。
 */
function isBodyFormatRelaxation(oldSlot, newSlot) {
  const ob = oldSlot.bodyFormat;
  const nb = newSlot.bodyFormat;
  if (typeof ob !== 'string' || !ob) return false;
  if (nb !== '') return false;
  const filteredNew = { ...newSlot };
  delete filteredNew.bodyFormat;
  const filteredOld = { ...oldSlot };
  delete filteredOld.bodyFormat;
  return deepEqual(filteredOld, filteredNew);
}

function isBodyFormatOnlyChange(oldSlot, newSlot) {
  const ob = oldSlot.bodyFormat;
  const nb = newSlot.bodyFormat;
  if (ob === nb) return false;
  const filteredNew = { ...newSlot };
  delete filteredNew.bodyFormat;
  const filteredOld = { ...oldSlot };
  delete filteredOld.bodyFormat;
  return deepEqual(filteredOld, filteredNew);
}

/**
 * @param {unknown} sec
 */
function normalizeAllowedExtra(sec) {
  if (!sec || typeof sec !== 'object') return [];
  const a = /** @type {{ allowedExtra?: unknown }} */ (sec).allowedExtra;
  if (!Array.isArray(a)) return [];
  // allowedExtra 既支持字符串形（节名）也支持对象形（{ id, title, ... }，系统模板实际形态）。
  // 对象形必须提取 id，否则 String(obj) 退化为 "[object Object]"，使移除/提升判定整体失效。
  return a
    .map((entry) => {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const id = /** @type {{ id?: unknown }} */ (entry).id;
        return id != null ? String(id) : '';
      }
      return String(entry);
    })
    .filter(Boolean)
    .slice()
    .sort();
}

/**
 * 单对模板语义 diff（不涉及 Git）。
 * oldTpl=null 视为全新模板文件。
 *
 * @param {Record<string, unknown> | null} oldTpl
 * @param {Record<string, unknown>} newTpl
 * @returns {TemplateDiffIssue[]}
 */
function analyzeTemplatePair(oldTpl, newTpl) {
  /** @type {TemplateDiffIssue[]} */
  const issues = [];

  if (!newTpl || typeof newTpl !== 'object' || Array.isArray(newTpl)) {
    issues.push({
      level: 'error',
      code: 'new-invalid',
      msg: '当前模板 JSON 不是对象',
    });
    return issues;
  }

  if (oldTpl === null) {
    issues.push({
      level: 'warn',
      code: 'file-new',
      msg: '基线不存在该 tpl：视作新增契约，请完成集成测试与白名单哈希更新',
    });
    return issues;
  }

  if (!oldTpl || typeof oldTpl !== 'object') {
    issues.push({
      level: 'error',
      code: 'old-invalid',
      msg: '基线模板不可用',
    });
    return issues;
  }

  const oldId = oldTpl.id != null ? String(oldTpl.id) : '';
  const newId = newTpl.id != null ? String(newTpl.id) : '';
  if (oldId && newId && oldId !== newId) {
    issues.push({
      level: 'error',
      code: 'id-changed',
      msg: `破坏性变更：契约 id 「${oldId}」→「${newId}」（路径内应保持稳定 id）`,
    });
    return issues;
  }

  if (
    typeof oldTpl.version === 'string' &&
    typeof newTpl.version === 'string' &&
    oldTpl.version !== newTpl.version
  ) {
    issues.push({
      level: 'warn',
      code: 'version-bump',
      msg: `模板 version 字符串变更：${oldTpl.version} → ${newTpl.version}（请同步文档与 allowlist 流程）`,
    });
  }

  const oldProfile = oldTpl.sectionTitleProfile;
  const newProfile = newTpl.sectionTitleProfile;
  const appendixMigration = oldProfile === 'freeTitle'
    && newProfile === undefined
    && newTpl.sections?.documentTitle != null
    && typeof newTpl.sections.documentTitle === 'object';
  if (oldProfile !== newProfile) {
    if (!appendixMigration) {
      issues.push({
        level: 'error',
        code: 'sectionTitleProfile-changed',
        msg: '破坏性变更：sectionTitleProfile 变化会影响标题/Gate 匹配语义',
      });
    }
  }

  issues.push(...diffEvolution(oldTpl.evolution, newTpl.evolution));

  const oldAudit = oldTpl.audit;
  const newAudit = newTpl.audit;
  if (!deepEqual(oldAudit, newAudit)) {
    issues.push({
      level: 'error',
      code: 'audit-changed',
      msg: '破坏性变更：audit.* 任一键值变化（templateBinding / lockVersion 等安全核心）',
    });
  }

  const oldMeta = normalizeRequired(oldTpl.metadata);
  const newMeta = normalizeRequired(newTpl.metadata);
  for (const f of oldMeta) {
    if (!newMeta.includes(f)) {
      issues.push({
        level: 'error',
        code: `metadata-required-removed:${f}`,
        msg: `破坏性变更：metadata.required 删除字段「${f}」`,
      });
    }
  }
  for (const f of newMeta) {
    if (!oldMeta.includes(f)) {
      issues.push({
        level: 'warn',
        code: `metadata-required-added:${f}`,
        msg: `风险：metadata.required 新增「${f}」——现有 front matter 可能批量不通过`,
      });
    }
  }

  const oldSec = /** @type {{ required?: unknown; strict?: unknown; allowedExtra?: unknown }} */ (oldTpl.sections);
  const newSec = /** @type {{ required?: unknown; strict?: unknown; allowedExtra?: unknown }} */ (newTpl.sections);

  const oldById = sectionsRequiredEntries(oldSec);
  const newById = sectionsRequiredEntries(newSec);

  const governancePlanV1AppendixMigration = appendixMigration
    && oldId === 'GovernancePlanV1'
    && newId === 'GovernancePlanV1';

  for (const id of Object.keys(oldById)) {
    if (!(id in newById)) {
      const successor = GOVERNANCE_PLAN_V1_LEGACY_TO_APPENDIX.get(id);
      if (governancePlanV1AppendixMigration && successor && newById[successor]) {
        issues.push({
          level: 'warn',
          code: `section-governance-plan-v1-appendix-renamed:${id}`,
          msg: `GovernancePlanV1：legacy 必选槽位「${id}」重编码为附录形「${successor}」（括号中文 title 语义保留）`,
        });
        continue;
      }
      issues.push({
        level: 'error',
        code: `section-required-removed:${id}`,
        msg: `破坏性变更：删除必选 section「${id}」`,
      });
    } else if (!deepEqual(oldById[id], newById[id])) {
      if (isSectionAdditiveExtension(oldById[id], newById[id])) {
        issues.push({
          level: 'warn',
          code: `section-required-additive-metadata:${id}`,
          msg: `必选 section「${id}」仅新增试验田元数据键（guidance/maxLength/bodyFormat/regexp）；Gate 主干 id/title/note 未变`,
        });
      } else if (isGateTitleAlignedToId(oldById[id], newById[id])) {
        issues.push({
          level: 'warn',
          code: `section-required-title-id-aligned:${id}`,
          msg: `必选 section「${id}」：Markdown ## 左段与契约 **title** 收敛为与 **id** 同形（小写主干）；括号 **note** 未改`,
        });
      } else if (isBracketTitleEncodingMigration(oldById[id], newById[id])) {
        issues.push({
          level: 'warn',
          code: `section-required-bracket-title-encoding:${id}`,
          msg: `必选 section「${id}」：括号短标题自契约 **note** 收敛到 **title**（缺省 **note**）；请确认历史文档标题行仍与 Loader 对拍`,
        });
      } else if (governancePlanV1AppendixMigration && isGovernancePlanV1AppendixSameIdSlot(oldById[id], newById[id])) {
        issues.push({
          level: 'warn',
          code: `section-governance-plan-v1-appendix-same-id:${id}`,
          msg: `GovernancePlanV1：必选「${id}」自 freeTitle（note）并入附录形 guidance；中文 title 未改`,
        });
	      } else if (isBodyFormatRelaxation(oldById[id], newById[id])) {
	        issues.push({
	          level: 'warn',
	          code: `section-required-bodyformat-relaxed:${id}`,
	          msg: `必选 section「${id}」：bodyFormat 放松（${oldById[id].bodyFormat}→${newById[id].bodyFormat}）；不影响 Gate 主干 id/title/note`,
	        });
	      } else if (isBodyFormatOnlyChange(oldById[id], newById[id])) {
	        issues.push({
	          level: 'warn',
	          code: `section-required-bodyformat-changed:${id}`,
	          msg: `必选 section「${id}」：仅 bodyFormat 变化（${oldById[id].bodyFormat}→${newById[id].bodyFormat}）；id/title/note 等 Gate 主干未变`,
	        });
	      } else if (isAdditiveMetadataChange(oldById[id], newById[id])) {
	        issues.push({
	          level: 'warn',
	          code: `section-required-additive-metadata:${id}`,
	          msg: `必选 section「${id}」：仅 guidance/regexp/maxLength 等试验田元数据变化；Gate 主干 id/title/note/bodyFormat 未变`,
	        });
	      } else {
        issues.push({
          level: 'error',
          code: `section-required-shape-changed:${id}`,
          msg: `破坏性变更：必选 section「${id}」的 title/note 等结构变化（影响 Gate 与历史文档）`,
        });
      }
    }
  }
  const oldAE = normalizeAllowedExtra(oldSec);
  const newAE = normalizeAllowedExtra(newSec);
  const oldSet = new Set(oldAE);
  const newSet = new Set(newAE);

  for (const id of Object.keys(newById)) {
    if (!(id in oldById)) {
      if (oldSet.has(id)) {
        issues.push({
          level: 'warn',
          code: `section-promoted-to-required:${id}`,
          msg: `allowedExtra「${id}」提升为必选 section：旧文档若缺该节将失败，请确认为有意加严（非破坏性删除）`,
        });
      } else {
        issues.push({
          level: 'warn',
          code: `section-required-added:${id}`,
          msg: `风险：新增必选 section「${id}」——旧文档将缺节失败`,
        });
      }
    }
  }

  const oldStrict = coerceBoolLike(oldSec && oldSec.strict);
  const newStrict = coerceBoolLike(newSec && newSec.strict);
  if (!oldStrict && newStrict) {
    const allowedExtraExpanded = (normalizeAllowedExtra(newSec).length - normalizeAllowedExtra(oldSec).length) >= 3;
    issues.push({
      level: allowedExtraExpanded ? 'warn' : 'error',
      code: 'sections-strict-tightened',
      msg: `破坏性变更：sections.strict false → true，任意二级标题超集将硬失败${allowedExtraExpanded ? '（allowedExtra 已显著扩展，视为安全迁移）' : ''}`,
    });
  } else if (oldStrict && !newStrict) {
    issues.push({
      level: 'warn',
      code: 'sections-strict-loosened',
      msg: 'sections.strict true → false：约束放宽，请确认是有意为之',
    });
  }

  for (const ex of oldAE) {
    if (!newSet.has(ex)) {
      if (ex in newById) {
        // allowedExtra → required 提升：已由 section-promoted-to-required 记录，不再判破坏性移除
        continue;
      }
      issues.push({
        level: 'error',
        code: 'allowedExtra-removed',
        msg: `破坏性变更：从 allowedExtra 移除「${ex}」——曾允许的附加节名将不再合法`,
      });
    }
  }
  for (const ex of newAE) {
    if (!oldSet.has(ex)) {
      issues.push({
        level: 'warn',
        code: 'allowedExtra-added',
        msg: `仅新增 allowedExtra「${ex}」：对既有文档通常安全（扩展白名单）`,
      });
    }
  }

  const oldRules = /** @type {Record<string, unknown>} */ (oldTpl.rules || {});
  const newRules = /** @type {Record<string, unknown>} */ (newTpl.rules || {});

  const ruleRequireKeys = ['requireP', 'requireF', 'requireT'];
  for (const key of ruleRequireKeys) {
    const ob = coerceBoolLike(oldRules[key]);
    const nb = coerceBoolLike(newRules[key]);
    if (!ob && nb) {
      issues.push({
        level: 'warn',
        code: `${key}-tightened`,
        msg: `规则收紧：${key} 由 false/缺省 → true，现有文档可能无法通过`,
      });
    } else if (ob && !nb) {
      issues.push({
        level: 'warn',
        code: `${key}-loosened`,
        msg: `规则放宽：${key} 由 true → false`,
      });
    }
  }

  const oldCons = /** @type {Record<string, unknown>} */ (
    typeof oldRules.constraints === 'object' &&
    oldRules.constraints !== null &&
    !Array.isArray(oldRules.constraints)
      ? oldRules.constraints
      : {}
  );
  const newCons = /** @type {Record<string, unknown>} */ (
    typeof newRules.constraints === 'object' &&
    newRules.constraints !== null &&
    !Array.isArray(newRules.constraints)
      ? newRules.constraints
      : {}
  );

  const oldCk = Object.keys(oldCons);
  const newCk = Object.keys(newCons);
  for (const ck of oldCk) {
    if (!(ck in newCons)) {
      issues.push({
        level: 'error',
        code: `constraint-removed:${ck}`,
        msg: `破坏性变更：删除 rules.constraints.${ck}`,
      });
    }
  }
  for (const ck of newCk) {
    if (!(ck in oldCons)) {
      issues.push({
        level: 'warn',
        code: `constraint-added:${ck}`,
        msg: `风险：新增 rules.constraints.${ck}，可能影响既有文档通过率`,
      });
      continue;
    }
    const ov = oldCons[ck];
    const nv = newCons[ck];
    if (!coerceBoolLike(ov) && coerceBoolLike(nv)) {
      issues.push({
        level: 'warn',
        code: `constraint-tightened:${ck}`,
        msg: `规则收紧：constraints.${ck} → 更严格的真值语义`,
      });
    } else if (coerceBoolLike(ov) && !coerceBoolLike(nv)) {
      issues.push({
        level: 'warn',
        code: `constraint-loosened:${ck}`,
        msg: `constraints.${ck}：由强制变为较弱/假`,
      });
    } else if (!deepEqual(ov, nv)) {
      issues.push({
        level: 'warn',
        code: `constraint-changed:${ck}`,
        msg: `constraints.${ck} 取值变化（请人工评估语义）`,
      });
    }
  }

  return issues;
}

module.exports = {
  analyzeTemplatePair,
  deepEqual,
};

function isAdditiveMetadataChange(oldSlot, newSlot) {
  const gateKeys = [...C.sectionGateKeys, 'bodyFormat'];
  for (const k of gateKeys) {
    if (!deepEqual(oldSlot[k], newSlot[k])) return false;
  }
  return true;
}
