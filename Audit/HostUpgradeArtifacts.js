// @aiep low-friction-default-workflow-plan#feature/verify-fast-focused-mapping
// `init --upgrade` 的 sidecar/backup 是可重建的迁移辅助物，不是宿主运行时配置。
const HOST_UPGRADE_ARTIFACT = /^\.openfsn\/aiaudit\/AiAudit\.config\.js\.(?:new|bak)$/;

function filterHostUpgradeArtifacts(files) {
  const kept = [];
  const ignored = [];
  for (const item of Array.isArray(files) ? files : []) {
    const path = String(item?.path || '');
    if (HOST_UPGRADE_ARTIFACT.test(path)) {
      ignored.push({ path, status: String(item?.status || ''), reason: 'host-upgrade-sidecar' });
      continue;
    }
    kept.push(item);
  }
  return { files: kept, ignored };
}

module.exports = { filterHostUpgradeArtifacts };
