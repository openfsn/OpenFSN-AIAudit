// @aiep init-existing-project-prompt-preservation-plan#feature/focused-registration
module.exports = (recoveryProfile) => ({
  'plan.0137.prompt-preservation': recoveryProfile('0137-init-existing-project-prompt-preservation-plan.md', [
    'CheckProjectPromptBootstrap.mjs',
    'CheckHostBootstrap.mjs',
  ], [
    'packages/aiaudit/Audit/HostBootstrap.js',
    'packages/aiaudit/Audit/Acceptance/InitPromptPreservationPlanProfile.js',
  ], '验证已有提示词的原始字节、真实状态与警告，以及播种、自动区块、doctor、audit 和宿主初始化边界。'),
});
