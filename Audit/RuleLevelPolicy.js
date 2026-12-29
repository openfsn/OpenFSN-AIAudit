// @aiep doc-anchor-system-plan#feature/f13
function normalizeLevel(level, fallback = 'warning') {
  if (level === 'failure' || level === 'warning' || level === 'info' || level === 'pass') {
    return level;
  }
  return fallback;
}

/**
 * 规则等级解析（含 §17 Profile tightens）。
 * 优先级：ruleLevels 显式配置 > Profile tightens > 默认等级
 */
function resolveRuleLevel(context, ruleId, defaultLevel = 'warning') {
  // 1. 项目级显式 ruleLevels 配置
  const configured = context.config.ruleLevels?.[ruleId];
  const configuredLevel = normalizeLevel(configured, '');
  if (configuredLevel) {
    if (context.strictCoreActive) return configuredLevel;
    const fallbackLevel = normalizeLevel(context.config.fallbackRuleLevel, defaultLevel);
    return fallbackLevel;
  }

  // 2. Profile tightens（§17.2C：多 Profile 取最高级已由 mergeTightens 完成）
  const tightens = context.config._profileTightens;
  if (tightens && tightens[ruleId]) {
    return normalizeLevel(tightens[ruleId], defaultLevel);
  }

  // 3. 默认等级
  return normalizeLevel(defaultLevel, 'warning');
}

module.exports = {
  resolveRuleLevel,
};
