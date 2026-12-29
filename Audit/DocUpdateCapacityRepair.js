// @aiep trusted-template-migration-recovery-plan#feature/trusted-template-repair
const fs = require('fs');
const path = require('path');
const { locateSectionBounds, scanHeadings } = require('./DocSectionLocator.js');
const { hashRawDocumentContent } = require('./DocOperationProof.js');
const { getMarkdownLengthGovernanceConfig, hasValidRawByteErrorLimit } = require('./DocumentGate/DocumentGateConfig.js');
const { validateDocFieldSize } = require('./LargeFieldPolicy.js');
const { parseStrictJson } = require('./DocMigrationOrigin.js');
const { sameDocRepoRootIdentity } = require('./DocFileIdentity.js');

const PROTECTED = new Set(['title', 'frontMatter', 'parent', 'tableOfContents', 'featureList', 'structuredRules',
  'acceptanceRecords', 'currentStatus', 'versionHistory']);

function hasCapacityFailure(target) {
  return (target?.diagnostics || []).some((item) => (item.level || 'failure') === 'failure'
    && /(?:^|\.)markdown-raw-byte-capacity$/.test(item.id || ''));
}

function invalid(message) { return { ok: false, code: 'doc-update-capacity-input-invalid', message }; }
function isCapacitySection(section) { return !PROTECTED.has(section) && section !== 'overview'; }

function validateCapacityBodies(context, session, rawValue, markdown) {
  if (session.repairMode !== 'trusted-capacity' || session.templateId !== 'PlanV1' || session.action !== 'replace-section'
    || !sameDocRepoRootIdentity(session.repoRoot, context.root) || !isCapacitySection(session.section)) return invalid('多节输入仅允许可信容量恢复的普通正文替换会话。');
  const binding = context.config?._templateBindings?.byId?.PlanV1;
  if (!binding?.templateHash || binding.templateHash !== session.templateHash) return invalid('容量恢复模板绑定已变化。');
  let original;
  try {
    const bytes = fs.readFileSync(path.resolve(context.root, session.file));
    original = bytes.toString('utf8');
    const governance = getMarkdownLengthGovernanceConfig(context.config);
    if (!Buffer.from(original, 'utf8').equals(bytes) || (markdown !== undefined && markdown !== original)
      || hashRawDocumentContent(bytes) !== session.baseRawHash || !governance.enabled
      || !hasValidRawByteErrorLimit(governance) || bytes.length <= governance.rawByteError
      || !require('./DocUpdateReceiptLifecycle.js').matchesGitPlan(context.root, session.file, session.baseRawHash)) return invalid('容量恢复必须绑定超限的真实Git HEAD原始字节，拒绝漂移或dirty。');
  } catch { return invalid('容量恢复原始字节不可读取或没有可信Git原件。'); }
  const decoded = parseStrictJson(rawValue);
  if (!decoded.ok) return invalid('sectionBodies 必须是无重复键的有效 JSON 数组。');
  const values = decoded.value;
  if (!Array.isArray(values) || values.length < 1 || values.length > 32) return invalid('sectionBodies 必须包含1至32项。');
  const slots = [...(binding.contract?.sections?.required || []), ...(binding.contract?.sections?.allowedExtra || [])];
  const seen = new Set();
  for (const item of values) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).sort().join(',') !== 'body,section'
      || typeof item.section !== 'string' || typeof item.body !== 'string' || !item.body.trim()) return invalid('每项只能包含非空字符串 section 和 body。');
    const slot = slots.find((entry) => entry.id === item.section);
    const located = locateSectionBounds(original, item.section);
    if (seen.has(item.section) || !isCapacitySection(item.section) || (slot && slot.bodyFormat !== 'markdown')
      || slot?.subsections?.length || located.status !== 'found') return invalid('目标必须是唯一、已存在且无结构子槽的普通正文节，不能修改关键槽。');
    if (scanHeadings(item.body).some((heading) => heading.level <= 2)
      || /(?:^|\n) {0,3}(?:#{1,2}(?:[ \t]|$)|(?:={3,}|-{3,})[ \t]*\r?$)/m.test(item.body)) return invalid('多节正文不得注入H1/H2标题。');
    const size = validateDocFieldSize('body', item.body.trim());
    if (!size.ok) return invalid(size.message);
    seen.add(item.section);
  }
  return { ok: true, bodies: values };
}

function renderCapacityBodies(context, session, markdown, renderBody) {
  const checked = validateCapacityBodies(context, session, session.answers.sectionBodies, markdown);
  if (!checked.ok) return checked;
  let next = markdown;
  for (const item of checked.bodies) next = renderBody(next, item.section, item.body, 'replace-section');
  return { ok: true, markdown: next };
}

function changedBodySections(session) {
  return session.answers?.sectionBodies ? JSON.parse(session.answers.sectionBodies).map((item) => item.section) : [session.section];
}

function stripRepeatedGuidance(body, guidance) {
  const normalizedGuidance = String(guidance || '').trim();
  if (!normalizedGuidance) return body;
  const trimmed = String(body || '').trimStart();
  if (!trimmed.startsWith(normalizedGuidance)) return body;
  return trimmed.slice(normalizedGuidance.length).replace(/^\s*\n/, '');
}

function createBodyRenderer({ prependToSection, appendToSection, findInsertOffsetAfterGuidance }) {
  return (markdown, sectionId, body, action) => {
    if (action === 'prepend') return prependToSection(markdown, sectionId, body);
    if (action === 'append') return appendToSection(markdown, sectionId, body);
    const located = locateSectionBounds(markdown, sectionId);
    if (located.status !== 'found') return '';
    const bounds = located.bounds;
    const start = findInsertOffsetAfterGuidance(markdown, bounds.bodyStart, bounds.end);
    const guidance = markdown.slice(bounds.bodyStart, start);
    const normalizedBody = stripRepeatedGuidance(String(body || ''), guidance);
    const suffix = String(body || '').trim().endsWith('\n') ? '' : '\n';
    return `${markdown.slice(0, start)}${normalizedBody.trim()}${suffix}${markdown.slice(bounds.end)}`;
  };
}

module.exports = { hasCapacityFailure, isCapacitySection, validateCapacityBodies, renderCapacityBodies, changedBodySections, stripRepeatedGuidance, createBodyRenderer };
