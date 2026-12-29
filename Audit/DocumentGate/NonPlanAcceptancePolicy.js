// @aiep managed-optional-section-and-proof-lineage-recovery-plan#feature/nonplan-acceptance
function isTrustedNonPlanTemplate(config, metadata = {}) {
  const templateId = String(metadata.template || '').trim();
  const contract = config?._templateBindings?.byId?.[templateId]?.contract;
  const actualType = String(metadata.type || '').trim();
  const registeredType = String(contract?.documentType || config?.documentTemplates?.[templateId]?.type || '').trim();
  return Boolean(templateId && contract?.rules && registeredType && registeredType === actualType
    && templateId !== 'PlanV1' && actualType !== 'doc.plan');
}

module.exports = { isTrustedNonPlanTemplate };
