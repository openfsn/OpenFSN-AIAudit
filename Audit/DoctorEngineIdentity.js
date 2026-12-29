// @aiep cross-project-audit-contract-improvement-plan#feature/identity
const crypto = require('node:crypto');
const fs = require('node:fs');

function buildDoctorEngineIdentity(snapshot) {
  const mode = snapshot?.engineMode === 'pkg' ? 'pkg' : 'source';
  const executablePath = String(snapshot?.engineExecutable || '');
  const entryPath = String(snapshot?.engineEntry || '');
  return {
    mode,
    executable: {
      kind: mode === 'pkg' ? 'cli' : 'runtime',
      path: executablePath,
      rawSha256: sha256RawFile(executablePath),
    },
    entry: {
      kind: mode === 'pkg' ? 'embedded' : 'source',
      path: entryPath,
      rawSha256: mode === 'source' ? sha256RawFile(entryPath) : '',
    },
  };
}

function buildDoctorAcceptanceCommands(config) {
  const acceptance = config?.documentGate?.acceptanceCommands || {};
  const profile = config?.documentGate?.commandProfile || {};
  const commands = profile.commands && typeof profile.commands === 'object' && !Array.isArray(profile.commands)
    ? profile.commands
    : {};
  const requiredCommandIds = Array.isArray(acceptance.requiredCommandIds)
    ? acceptance.requiredCommandIds.map((id) => String(id))
    : [];
  return {
    enabled: acceptance.enabled === true,
    requiredCommandIds,
    profileEnabled: profile.enabled === true,
    registeredCommandCount: Object.keys(commands).length,
    requiredCommandCoverage: requiredCommandIds.map((id) => ({ id, registered: profile.enabled === true && Object.hasOwn(commands, id) })),
  };
}
function sha256RawFile(filePath) {
  if (!filePath) return '';
  try {
    return `sha256:${crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')}`;
  } catch {
    return '';
  }
}

module.exports = { buildDoctorAcceptanceCommands, buildDoctorEngineIdentity };
