/**
 * Template Contract v1.0 — 单点校验入口（与 docs/audit/architecture/0002-template-contract.md 对齐）。
 * 完整合法性以仓库内契约 JSON 形状为准；此处为 Fail-Fast 固定校验（无第二套 SSOT）。
 * 语义常量统一从 TemplateContractConstants.json 读取，禁止各自硬编码。
 * @aiep aiep-implementation-plan#feature/pr17-core
 */

const C = require('./TemplateContractConstants.json');

const VALID_BODY_FORMATS = new Set(Object.keys(C.validBodyFormats));
const SECTION_SEARCH_KEYS = new Set(C.sectionSearchKeys || []);
const SECTION_SEARCH_ROLES = new Set(C.sectionSearchRoles || []);

function isLowerCamelIdentifier(s) {
  return typeof s === 'string' && /^[a-z][a-zA-Z0-9]*$/.test(s.trim());
}

function isAppendixContractShape(tpl) {
  return tpl.sections?.documentTitle != null && typeof tpl.sections.documentTitle === 'object';
}

function sectionSlotInvalid(s, profile) {
  if (!s || typeof s.id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(String(s.id).trim())) return true;
  if (profile === 'specIdentifier') {
    if (typeof s.title !== 'string' || !isLowerCamelIdentifier(s.title)) return true;
  } else if (profile === 'freeTitle') {
    if (typeof s.title !== 'string' || !String(s.title).trim()) return true;
  } else return true;
  if (s.note != null && typeof s.note !== 'string') return true;
  if (Object.prototype.hasOwnProperty.call(s, 'aliases')) return true;
  if (sectionSearchInvalid(s.search)) return true;
  return false;
}

function sectionSearchInvalid(search) {
  if (search === undefined) return false;
  if (!search || typeof search !== 'object' || Array.isArray(search)) return true;
  const keys = Object.keys(search);
  if (keys.length !== SECTION_SEARCH_KEYS.size) return true;
  for (const key of keys) {
    if (!SECTION_SEARCH_KEYS.has(key)) return true;
  }
  if (!SECTION_SEARCH_ROLES.has(search.role)) return true;
  if (!Number.isInteger(search.weight) || search.weight < 1 || search.weight > 5) return true;
  return false;
}

/** 附录形文首槽位：`id` **必须**字面量为 **`title`**（Document Gate 与 `#` 左段对拍；禁止改为其它 camelCase）。 */
function appendixDocumentTitleSlotInvalid(s) {
  if (!s || typeof s.id !== 'string' || String(s.id).trim() !== 'title') return true;
  if (typeof s.title !== 'string' || !String(s.title).trim()) return true;
  if (s.note != null && String(s.note).trim() !== '') return true;
  if (s.guidanceRequired != null && typeof s.guidanceRequired !== 'boolean') return true;
  if (s.guidanceRequired === false) {
    if (s.guidance != null && typeof s.guidance !== 'string') return true;
  } else if (typeof s.guidance !== 'string' || !s.guidance.trim()) {
    return true;
  }
  if (!VALID_BODY_FORMATS.has(s.bodyFormat)) return true;
  if (!Number.isInteger(s.maxLength) || s.maxLength < 1) return true;
  if (s.regexp != null && typeof s.regexp !== 'string') return true;
  if (Object.prototype.hasOwnProperty.call(s, 'aliases')) return true;
  if (sectionSearchInvalid(s.search)) return true;
  return false;
}

/** 附录形 **`##` / `###`** 槽位：**`id`** 为 **`lowerCamelCase`**（与标题左段一致） */
function appendixSectionSlotInvalid(s) {
  if (!s || typeof s.id !== 'string' || !isLowerCamelIdentifier(s.id)) return true;
  if (typeof s.title !== 'string' || !String(s.title).trim()) return true;
  if (s.note != null && String(s.note).trim() !== '') return true;
  if (s.guidanceRequired != null && typeof s.guidanceRequired !== 'boolean') return true;
  if (s.guidanceRequired === false) {
    if (s.guidance != null && typeof s.guidance !== 'string') return true;
  } else if (typeof s.guidance !== 'string' || !s.guidance.trim()) {
    return true;
  }
  if (!VALID_BODY_FORMATS.has(s.bodyFormat)) return true;
  if (!Number.isInteger(s.maxLength) || s.maxLength < 1) return true;
  if (s.regexp != null && typeof s.regexp !== 'string') return true;
  if (Object.prototype.hasOwnProperty.call(s, 'aliases')) return true;
  if (sectionSearchInvalid(s.search)) return true;
  return false;
}

function isValidHeadingBracketNotePolicy(policy) {
  return policy == null || Object.prototype.hasOwnProperty.call(C.headingBracketNotePolicyValues, policy);
}

function isValidEvolutionMode(mode) {
  return Object.prototype.hasOwnProperty.call(C.evolutionModeValues, mode);
}

/**
 * @param {object} tpl parsed JSON object
 * @returns {{ valid: boolean, errors: string[] }}
 */
function validateTemplate(tpl) {
  const errors = [];
  if (!tpl || typeof tpl !== 'object') {
    return { valid: false, errors: ['invalid-root'] };
  }
  const profile = tpl.sectionTitleProfile;
  const appendix = isAppendixContractShape(tpl);
  if (profile && appendix) errors.push('invalid-appendix-with-sectionTitleProfile');
  if (!profile && !appendix) errors.push('missing-sectionTitleProfile-or-appendix-shape');
  if (!tpl.id) errors.push('missing-id');
  if (!tpl.version) errors.push('missing-version');
  if (!tpl.metadata || !Array.isArray(tpl.metadata.required)) errors.push('missing-metadata.required');
  if (!Array.isArray(tpl.sections?.required) || tpl.sections.required.length === 0) {
    errors.push('missing-sections.required');
  } else if (appendix) {
    if (appendixDocumentTitleSlotInvalid(tpl.sections.documentTitle)) errors.push('invalid-sections.documentTitle');
    let appendixSlotsBad = false;
    for (const s of tpl.sections.required) {
      if (appendixSectionSlotInvalid(s)) {
        appendixSlotsBad = true;
        break;
      }
      const subs = s.subsections;
      if (subs === undefined) continue;
      if (!Array.isArray(subs) || subs.some((sub) => appendixSectionSlotInvalid(sub))) {
        appendixSlotsBad = true;
        break;
      }
    }
    if (appendixSlotsBad) errors.push('invalid-sections.required-entry-appendix');
  } else if (profile && tpl.sections.required.some((s) => sectionSlotInvalid(s, profile))) {
    errors.push('invalid-sections.required-entry');
  }
  if (!tpl.rules?.constraints || typeof tpl.rules.constraints !== 'object') {
    errors.push('missing-rules.constraints');
  }
  if (tpl.rules) {
    for (const k of C.forbiddenChainRuleKeys) {
      if (Object.prototype.hasOwnProperty.call(tpl.rules, k)) {
        errors.push(`forbidden-chain-rule-key:${k}`);
      }
    }
  }
  if (!tpl.audit || tpl.audit.templateBindingRequired !== true) {
    errors.push('missing-audit.templateBindingRequired');
  }
  if (!isValidHeadingBracketNotePolicy(tpl.headingBracketNotePolicy)) {
    errors.push('invalid-headingBracketNotePolicy');
  }
  if (tpl.audit) {
    const allowedAudit = new Set(C.allowedAuditKeys);
    for (const k of Object.keys(tpl.audit)) {
      if (!allowedAudit.has(k)) errors.push(`invalid-audit-key:${k}`);
    }
  }
  if (tpl.evolution) {
    if (!isValidEvolutionMode(tpl.evolution.mode)) errors.push('evolution.mode-invalid');
    if (tpl.evolution.breakingChange !== 'forbidden') {
      errors.push('evolution.breakingChange-must-be-forbidden');
    }
  } else {
    errors.push('missing-evolution');
  }
  return { valid: errors.length === 0, errors };
}

module.exports = {
  VALID_BODY_FORMATS,
  validateTemplate,
  sectionSlotInvalid,
  isLowerCamelIdentifier,
  isAppendixContractShape,
};
