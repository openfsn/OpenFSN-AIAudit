// @aiep host-openfsn-aiaudit-plan#feature/trust-loop-path
/**
 * Trust Loop 环境变量解析（AIAUDIT_* 优先，OFSL_* 只读兼容）。
 */

let dualEnvWarned = false;

function warnDualEnvOnce(message) {
  if (dualEnvWarned) return;
  dualEnvWarned = true;
  console.warn(`WARN ${message}`);
}

/**
 * @returns {string | undefined} 相对或绝对目录；未设置时 undefined
 */
function resolveTrustLoopArtifactDirOverride() {
  const aiaudit = process.env.AIAUDIT_TRUST_LOOP_ARTIFACT_DIR;
  const ofsl = process.env.OFSL_TRUST_LOOP_ARTIFACT_DIR;
  const hasA = aiaudit && String(aiaudit).trim();
  const hasO = ofsl && String(ofsl).trim();
  if (hasA && hasO && String(aiaudit).trim() !== String(ofsl).trim()) {
    warnDualEnvOnce(
      'AIAUDIT_TRUST_LOOP_ARTIFACT_DIR and OFSL_TRUST_LOOP_ARTIFACT_DIR differ; using AIAUDIT_*',
    );
  }
  if (hasA) return String(aiaudit).trim();
  if (hasO) return String(ofsl).trim();
  return undefined;
}

/**
 * @returns {boolean}
 */
function isTrustLoopArtifactsDisabled() {
  const aiaudit = process.env.AIAUDIT_TRUST_LOOP_DISABLE_ARTIFACTS;
  const ofsl = process.env.OFSL_TRUST_LOOP_DISABLE_ARTIFACTS;
  const hasA = aiaudit != null && String(aiaudit).trim() !== '';
  const hasO = ofsl != null && String(ofsl).trim() !== '';
  if (hasA && hasO && String(aiaudit).trim() !== String(ofsl).trim()) {
    warnDualEnvOnce(
      'AIAUDIT_TRUST_LOOP_DISABLE_ARTIFACTS and OFSL_TRUST_LOOP_DISABLE_ARTIFACTS differ; using AIAUDIT_*',
    );
  }
  if (hasA) return String(aiaudit).trim() === '1';
  if (hasO) return String(ofsl).trim() === '1';
  return false;
}

module.exports = {
  resolveTrustLoopArtifactDirOverride,
  isTrustLoopArtifactsDisabled,
};
