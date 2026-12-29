// @aiep config-upgrade-path-plan#feature/scaffold-deshadow
// @aiep config-upgrade-path-plan#feature/scaffold-version-stamp
// @aiep config-upgrade-path-plan#feature/doctor-drift-hint
// @aiep config-upgrade-path-plan#feature/init-upgrade-command
/**
 * Static code-anchor carrier for the host config upgrade path.
 *
 * The implementation spans AIAudit.js and HostBootstrap.js, both of which
 * already carry historical anchors to older governed plans. Code-anchor policy
 * requires one document id per source file, so this tiny module keeps the 0031
 * feature anchors explicit without rewriting legacy anchors.
 */
module.exports = Object.freeze({
  planId: 'config-upgrade-path-plan',
});
