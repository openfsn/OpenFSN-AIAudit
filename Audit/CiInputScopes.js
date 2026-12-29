// @aiep single-document-logical-transaction-plan#feature/integration
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { reviewedMetadataInput } = require('./MetadataInputCompatibility.js');
const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const AUDIT = 'packages/aiaudit/Audit/';
const TEST = 'Tests/AuditIntegration/';
const ANCHOR_CARRIER_PATHS = ['packages/aiaudit/StateRecoveryContinuationAnchors.js'];
// 这些命令只消费固定文档、模板或模块执行结果，不读取源码注释。
const METADATA_INDEPENDENT_COMMANDS = new Set([
  'node Tests/AuditIntegration/CheckEnforcementBaselineDoc.mjs',
  'node Tests/AuditIntegration/AcceptanceRunnerSafeArgs.mjs',
  'node Tests/AuditIntegration/CheckTemplateSemanticDiffPromote.mjs',
  'node Tests/AuditIntegration/CheckTemplateContractSpecSnippet.mjs',
  'node Tests/AuditIntegration/CheckTemplateContractArchitectureSnippet.mjs',
]);
// 已核实这些精确入口及其间接夹具仅启动当前Node与PATH中的Git，不执行npm/global入口。
const METADATA_GIT_PATH_COMMANDS = new Set([
  ...['CheckAcceptanceRetirement', 'CheckDocCloseoutFreshnessReplaceStale', 'CheckDocSessionBindingAdoption',
    'CheckDocUpdateMetadata', 'CheckDocStageCloseoutIgnoredDocOp', 'CheckDocTitleBodyContract',
    'CheckDocUpdateAcceptanceActions', 'CheckDocCreateAllTemplatesCommand', 'CheckDocCreateGuidance',
    'CheckDocLegacyStateMigrationCli', 'CheckDocCloseoutTrustedProofCore', 'CheckAcceptanceLargeCloseout',
    'CheckDocRecoveryIdentityTampering'].map((name) => 'node ' + TEST + name + '.mjs'),
]);
const METADATA_DEFAULT_PATH_COMMANDS = new Set([...METADATA_INDEPENDENT_COMMANDS, ...METADATA_GIT_PATH_COMMANDS]);
const METADATA_PRODUCER_TRANSITIONS = {
  'CiInputCompatibility.js': ['d9bccd25a9d600ea2bc84424b443824cb562b79646c7f14cbc4a23915d20f645', '4a273e4e4cdb4b983a571bc095089c6fb0e94627b186c3b2cdf3ca84d6d12406'],
  'CiInputScopes.js': ['d939050f4fa945015ace00fd6b4914f49aedabda255b9d1416a0c73e1860c5d7', null],
  'Acceptance/AcceptanceProofFreshness.js': ['8b2d41a30704bdaaa18a5cd3821959056108ad806df4cb86d8080e4d48f9a8d3', '69cdfeaa6cb3c3f602d7ee0b24aed29fe04ce7c232d72bd02ece5cd0428c32f2'],
  'Acceptance/AcceptanceCloseoutProjection.js': ['b03f1419b434df57862052f5266b2f3ff06aa0a2c48f352cb7a7fef5782aa4fd', '0f1272ec1dcc42a9249b273a0f70e241e458b3d6748a718ed5e05afc9e75fe15'],
  'Acceptance/AcceptanceCloseoutReceipt.js': ['494554e47f39380cbb4d75cde339f9e869e379a5db8b037bb60a9a030f5f737b', 'bac97209e360667b8a29b98b8f858d43b494dc3987b6dd30cf940795717b1e31'],
  'Acceptance/AcceptanceProofRunner.js': ['cd604107c3f7ba8315bce27f125849d164b7bace85d19c7c9d2fc33450bc06cb', '144a4094407b3c62e9f9d82a60ac1be3b4356bbc52d7f93ee35daf93d1722eb7'],
  'Acceptance/EngineRecoveryPlanProfiles.js': ['6004f883cebafd82e35c311632f531e774cab3801642121755e0be9d0e0f9b95', 'e8bff070588f2b3c60d47dd81e967150be6c20e4f7d4b5e9a5446e71b89e9a37'],
  'MetadataInputCompatibility.js': [null, '44b4b9347e417fbec000951163a528a11ea60b2efac72131d2c292a9b6ff509c'],
  'Acceptance/AcceptanceMetadataCompatibility.js': [null, '038754fc69d480b8144f24b8e6e96f0e4212120e4a64885f970d30bbba9737b0'],
};
const LOADED_SCOPE_HASH = (() => {
  if (process.pkg) return null;
  try { return hash(fs.readFileSync(__filename)); } catch { return null; }
})();
const SOURCE_ONLY_COMMANDS = new Set([
  "npm run test:immutable-rules",
  "node Tests/AuditIntegration/CheckAuditRulesNoProcessExit.mjs",
  "node Tests/AuditIntegration/AcceptanceRunnerSafeArgs.mjs",
  "node Tests/AuditIntegration/CheckEnforcementBaselineDoc.mjs",
  "node Tests/AuditIntegration/CheckIntegrityCanonicalHashing.mjs",
  "node Tests/AuditIntegration/CheckAuditRootResolver.mjs",
  "node Tests/AuditIntegration/CheckGitErrorAndPathContracts.mjs",
  "node Tests/AuditIntegration/CheckHostBootstrap.mjs",
  "node Tests/AuditIntegration/CheckSkillDescriptions.mjs",
  "node Tests/AuditIntegration/CheckConfigUpgradeAdvisory.mjs",
  "node Tests/AuditIntegration/CheckProjectPromptBootstrap.mjs",
  "npm run test:template-diff -- --all",
  "npm run test:template-contract",
  "node Tests/AuditIntegration/CheckTemplateSemanticDiffPromote.mjs",
  "node Tests/AuditIntegration/CheckSystemTemplatesCommonIsolation.mjs",
  "node Tests/AuditIntegration/CheckTemplateContractSpecSnippet.mjs",
  "node Tests/AuditIntegration/CheckTemplateContractArchitectureSnippet.mjs",
  "node Tests/AuditIntegration/CheckDocumentTemplateQuality.mjs",
  "node Tests/AuditIntegration/CheckPlanAcceptanceDescending.mjs",
  "node Tests/AuditIntegration/CheckDocCloseoutBatchProof.mjs",
  "node Tests/AuditIntegration/CheckParentLeadBudget.mjs",
  "node Tests/AuditIntegration/CheckAuditQuietOutput.mjs",
  "node Tests/AuditIntegration/RunScenarios.mjs --group document-gate --jobs 2",
  "node Tests/AuditIntegration/RunScenarios.mjs --group cochange --jobs 2",
  "node Tests/AuditIntegration/RunScenarios.mjs --group document-naming --jobs 2",
  "node Tests/AuditIntegration/RunScenarios.mjs --group document-meta --jobs 2",
  "node Tests/AuditIntegration/RunScenarios.mjs --group source-file-naming --jobs 2",
  "node Tests/AuditIntegration/RunScenarios.mjs --group misc --jobs 2",
  "npm run test:security-attacks",
  "npm run test:trust-loop",
  "node Tests/AuditIntegration/CheckPreCommitChangedSetAudit.mjs"
]);
const NODE_ONLY_COMMANDS = new Set([
  'node Tests/AuditIntegration/CheckAuditRulesNoProcessExit.mjs',
  'node Tests/AuditIntegration/AcceptanceRunnerSafeArgs.mjs',
  'node Tests/AuditIntegration/CheckEnforcementBaselineDoc.mjs',
  'node Tests/AuditIntegration/CheckIntegrityCanonicalHashing.mjs',
  'node Tests/AuditIntegration/CheckTemplateSemanticDiffPromote.mjs',
]);
const RUNNER_AFTER_HASHES = {
  "packages/aiaudit/Audit/CiCommand.js": "a844e93df29844cd7bf1520cd3424c60de586c0157af47ba359f2e17a569cf7e",
  "packages/aiaudit/Audit/CiRunState.js": "4d27eacb78b693d1ebecf1a82f2011abd04e7936dc81049e1f9728ca60df3008",
  "packages/aiaudit/Audit/CiInputCompatibility.js": "d9bccd25a9d600ea2bc84424b443824cb562b79646c7f14cbc4a23915d20f645",
  "packages/aiaudit/Audit/Acceptance/EngineRecoveryPlanProfiles.js": "6004f883cebafd82e35c311632f531e774cab3801642121755e0be9d0e0f9b95"
};
const RUNNER_BEFORE_HASHES = {
  [AUDIT + 'CiRunState.js']: ['2b2381f2e68464054c2e92a2fd3dcd6bb3a5a440b29d6ea3a1e64aad6cb8aebb'],
  [AUDIT + 'CiCommand.js']: ['09f7dd0f6dc06d281b92c4a2245592ecade64b49a33a8f83a90d5f48dd6a39b8', '7dcfef3f3d49d3dc1f5c90f695eb2d53581d18c67cf5ad278a9c40adf37f1a10'],
};
const PROFILE_METADATA_BEFORE_HASH = "ecc7497b2b369e28937680c753db5f0aacb50090baa0fc07e0d05ebdd45ba929";
const PRIVATE_CI_TESTS = new Set(['CiResumeCases.mjs', 'CiResumeAdmissionCases.mjs', 'CiInputScopeCases.mjs', 'CheckDocDecisionUpdate.mjs'].map((file) => TEST + file));
const METADATA_PRIVATE_TESTS = new Set([...PRIVATE_CI_TESTS,
  TEST + 'CheckAcceptanceProofFreshness.mjs', TEST + 'AcceptanceMetadataCompatibilityCases.mjs']);
const LIFECYCLE_TEST_INPUTS = new Set([
  'CheckManagedUpdateReceiptLifecycle.mjs', 'ManagedUpdateCommandDriftCases.mjs',
  'DocUpdateFeatureStatusBatchCases.mjs', 'ManagedCloseoutHistoryChainCases.mjs',
  'ManagedSuccessiveCloseoutReplacementCases.mjs', 'ManagedUpdateLifecycleGroups.mjs',
  'Helpers/ManagedUpdateLifecycleAssertions.mjs', 'CheckPlanReceiptValidationReuse.mjs',
  'PlanReceiptInspectionReuseCases.mjs', 'AcceptanceEvidenceDecodeReuseCases.mjs',
  'CheckManagedUpdateLifecycleDrift.mjs', 'CheckManagedUpdateLifecycleBatch.mjs',
  'CheckManagedUpdateLifecycleUpdate.mjs', 'CheckManagedUpdateLifecycleLegacy.mjs',
  'CheckManagedUpdateLifecycleHistory.mjs',
].map((file) => TEST + file));
const LIFECYCLE_TRANSITIONS = {
  'DocAnswerValidation.js': ['08a7aa65472986ee7d0d4e79aad6f3ab2b7901c16d9c037f6ca2045d2cb7ba30', '065b25b6727044aa7e3eed68ae4db4cb2703e3b72be87d64eb3eeb5adc35a132'],
  'DocLogicalRendering.js': ['e79215a6602019664f33db8b45e12fa74ab6f4aeefabe22bd7c9a57f01a185dd', 'ba0b794bd0efc72e7d12f6380d29cce6d7d7fe8899872031528d36d6570a94ee'],
  'DocUpdateAcceptanceRecords.js': ['f3eb8464555e362e8d9db2e3d8659d46451e809ef311a0da00c4bf858bdabc16', '4b969043b0076ce73e675ce67b8f222770c87681ecee4dcc63e7332b20016e66'],
  'DocUpdateCommand.js': ['ebe6cfd5a350b2ee56c2c44a055e3b3609d3e915c6bedc7477f416d742d3b858', '7488941523cd61e983758c42a7825865d39cf57c38696b9a41ab8c50b6b02098'],
  'DocUpdateMetadata.js': ['66785851a83ef4667f63578a9300dd55e423c553f9aca6d8bb184f570fcadade', 'da7621ec7b16517a4b498a28b1a8f3c33df7d0e2a4775467c85bbb605964e832'],
  'DocUpdateSingleRendering.js': ['1df45bd63fa8e9ab6cb9f2d3bd207ffef1f86a8133741131111a7303dcaaffb4', 'b303367e46b6d139317f0ebb064779217ba3d2ddff297e246b3f64e5b6bec89f'],
  'DocEditingCliText.js': ['f9e34aee58b7f8685179493bf9b79997141d84ac94f960810bc5086c869c5b38', '1c57a1fe7558d29843fc1f30f5cc6f0518d08766d5806cf81dbaa8d210226b42'],
};

function ciStepInputProfile(step) {
  const command = /(?:^|[/\\])node(?:\.exe)?$/i.test(step.command) ? 'node' : step.command;
  const commandText = [command, ...(step.args || [])].join(' ');
  if (step.id === 'CheckManagedUpdateReceiptLifecycle' && commandText === 'node ' + TEST + step.id + '.mjs') return {
    sourceOnly: true, versionIndependent: true, runnerIndependent: true,
    testInputs: LIFECYCLE_TEST_INPUTS, lifecycleExistingSections: true, pathCommands: ['node', 'git'],
    metadataDefaultPaths: true, privateTests: METADATA_PRIVATE_TESTS,
    metadataIndependent: { anchorCarrierPaths: ANCHOR_CARRIER_PATHS, carrierOutsideIntegrity: true },
  };
  const metadataDefaultPaths = METADATA_DEFAULT_PATH_COMMANDS.has(commandText);
  return SOURCE_ONLY_COMMANDS.has(commandText) || metadataDefaultPaths
    ? { sourceOnly: true, versionIndependent: true, runnerIndependent: true,
      privateTests: metadataDefaultPaths ? METADATA_PRIVATE_TESTS : PRIVATE_CI_TESTS,
      ...(metadataDefaultPaths ? { metadataDefaultPaths: true } : {}),
      ...(METADATA_INDEPENDENT_COMMANDS.has(commandText)
        ? { metadataIndependent: { leadingComments: true, anchorCarrierPaths: ANCHOR_CARRIER_PATHS } }
        : metadataDefaultPaths
          ? { metadataIndependent: { anchorCarrierPaths: ANCHOR_CARRIER_PATHS, carrierOutsideIntegrity: true } }
          : commandText === 'node Tests/AuditIntegration/CheckAuditRulesNoProcessExit.mjs'
            ? { metadataIndependent: { anchorCarrierPaths: ANCHOR_CARRIER_PATHS } } : {}),
      ...(METADATA_GIT_PATH_COMMANDS.has(commandText) ? { pathCommands: ['node', 'git'] }
        : NODE_ONLY_COMMANDS.has(commandText) ? { pathCommands: ['node'] } : {}) }
    : null;
}

function matchingCurrentBytes(input) {
  try {
    const bytes = fs.readFileSync(input.realPath);
    return hash(bytes) === input.sha256 ? bytes : null;
  } catch { return null; }
}

function loadedScopeInput(input, repoRoot) {
  return Boolean(!process.pkg && LOADED_SCOPE_HASH && input && typeof repoRoot === 'string'
    && path.isAbsolute(repoRoot) && input.realPath === __filename
    && input.realPath === path.resolve(repoRoot, AUDIT + 'CiInputScopes.js')
    && input.sha256 === LOADED_SCOPE_HASH && matchingCurrentBytes(input));
}

function reviewedMetadataProducerInput(file, before, after, previousInputs, currentInputs, profile, repoRoot) {
  if (!profile?.runnerIndependent || !profile.metadataDefaultPaths || typeof repoRoot !== 'string'
    || !path.isAbsolute(repoRoot) || !file.startsWith(AUDIT)
    || !Object.prototype.hasOwnProperty.call(METADATA_PRODUCER_TRANSITIONS, file.slice(AUDIT.length))) return null;
  for (const [relative, [oldHash, newHash]] of Object.entries(METADATA_PRODUCER_TRANSITIONS)) {
    const key = AUDIT + relative, old = previousInputs.get(key), current = currentInputs.get(key);
    const expectedPath = path.resolve(repoRoot, key);
    if (oldHash ? !old || old.sha256 !== oldHash || old.realPath !== expectedPath : previousInputs.has(key)) return null;
    if (!current || current.realPath !== expectedPath) return null;
    if (relative === 'CiInputScopes.js') {
      // 当前源码准入器是信任入口；只绑定本次已加载字节，pkg 与加载后磁盘漂移均拒绝。
      if (!loadedScopeInput(current, repoRoot)) return null;
    } else {
      try { if (fs.realpathSync.native(current.realPath) !== expectedPath) return null; } catch { return null; }
      if (current.sha256 !== newHash || !matchingCurrentBytes(current)) return null;
    }
  }
  return { policy: 'reviewed-metadata-default-paths-v1', beforeRawHash: before ? 'sha256:' + before.sha256 : null,
    afterRawHash: 'sha256:' + after.sha256,
    reason: '本批九项生产者前后raw向量已审查；该精确消费者不启用metadata策略，默认执行分支、命令与断言不变' };
}

function reviewedRunnerInput(file, before, after, previousInputs, profile, repoRoot) {
  if (!profile?.runnerIndependent || !after) return null;
  const knownProducer = Object.entries(RUNNER_BEFORE_HASHES).every(([key, values]) => values.includes(previousInputs.get(key)?.sha256));
  if (!knownProducer) return null;
  if (file === AUDIT + 'CiInputScopes.js' && !before) return profile.metadataDefaultPaths && loadedScopeInput(after, repoRoot)
    ? { policy: 'reviewed-native-producer-v1', reason: '新增的本链私有输入声明绑定当前已加载准入器；该精确消费者不执行CI功能' } : null;
  const expected = RUNNER_AFTER_HASHES[file];
  if (!expected || expected !== after.sha256 || !matchingCurrentBytes(after)) return null;
  if (RUNNER_BEFORE_HASHES[file]?.includes(before?.sha256)
    || !before && [AUDIT + 'CiInputCompatibility.js'].includes(file)) {
    return { policy: 'reviewed-native-producer-v1', reason: '旧生产者raw已核验，旧调用/日志/终态合同保留；本项不消费CI实现' };
  }
  if (file === AUDIT + 'Acceptance/EngineRecoveryPlanProfiles.js' && before?.sha256 === PROFILE_METADATA_BEFORE_HASH) {
    return { policy: 'reviewed-private-ci-scope-addition-v1', reason: '仅为既有CI专属验收补齐新增私有模块/用例的scope，原命令、参数、断言与时限保持' };
  }
  return null;
}

function versionOnlyInput(file, before, after) {
  if (!before || !after || before.realPath !== after.realPath) return null;
  const bytes = matchingCurrentBytes(after);
  if (!bytes) return null;
  let document;
  try { document = JSON.parse(bytes.toString('utf8')); } catch { return null; }
  const target = file === 'packages/aiaudit/package.json' ? document : document.packages?.['packages/aiaudit'];
  const match = target?.name && target.name !== '@openfsn/aiaudit' ? null : /^(\d+)\.(\d+)\.(\d+)$/.exec(target?.version || '');
  if (!match || Number(match[3]) > 1000) return null;
  const currentVersion = target.version;
  for (let patch = 0; patch < Number(match[3]); patch++) {
    target.version = `${match[1]}.${match[2]}.${patch}`;
    // 这是候选历史字节的精确验证，不归一化或改写任何历史原件。
    if (hash(Buffer.from(JSON.stringify(document, null, 2) + '\n')) === before.sha256) {
      return { policy: 'verified-version-only-v1', beforeVersion: target.version, afterVersion: currentVersion };
    }
  }
  return null;
}

function integrityProjection(before, after, previousInputs, currentInputs) {
  if (!before || !after || before.realPath !== after.realPath) return null;
  const bytes = matchingCurrentBytes(after);
  if (!bytes) return null;
  let document;
  try { document = JSON.parse(bytes.toString('utf8')); } catch { return null; }
  if (!document._integrity || typeof document._integrity !== 'object') return null;
  for (const [file, value] of Object.entries(document._integrity)) {
    const current = currentInputs.get('packages/aiaudit/' + file);
    if (!current || value !== 'sha256:' + current.sha256) return null;
  }
  for (const file of Object.keys(document._integrity)) {
    const old = previousInputs.get('packages/aiaudit/' + file);
    if (old) document._integrity[file] = 'sha256:' + old.sha256;
    else delete document._integrity[file];
  }
  return hash(Buffer.from(JSON.stringify(document, null, 2) + '\n')) === before.sha256
    ? { policy: 'verified-integrity-projection-v1', reason: '模板/常量完全相同，仅原生输入绑定的完整性投影变化；各源码仍逐项独立校验' }
    : null;
}

function reviewedCiInput(file, before, after, previousInputs, currentInputs, profile, { repoRoot } = {}) {
  const producer = reviewedMetadataProducerInput(file, before, after, previousInputs, currentInputs, profile, repoRoot);
  if (producer) return producer;
  const runner = reviewedRunnerInput(file, before, after, previousInputs, profile, repoRoot);
  if (runner) return runner;
  const metadata = profile?.metadataIndependent;
  if (metadata && after && repoRoot) {
    let allowedCarrier = metadata.anchorCarrierPaths?.includes(file) === true;
    if (allowedCarrier && metadata.carrierOutsideIntegrity) {
      const allowlist = currentInputs.get(AUDIT + 'Template/TemplateAllowlist.json');
      const bytes = allowlist && matchingCurrentBytes(allowlist);
      try {
        const manifest = bytes && JSON.parse(bytes.toString('utf8'))._integrity;
        const pathIdentity = (value) => process.platform === 'win32' ? value.toLowerCase() : value;
        allowedCarrier = Boolean(manifest && typeof manifest === 'object' && !Array.isArray(manifest)
          && !Object.keys(manifest).some((entry) => pathIdentity(path.resolve(repoRoot, 'packages/aiaudit', entry)) === pathIdentity(path.resolve(repoRoot, file))));
      } catch { allowedCarrier = false; }
    }
    const basis = reviewedMetadataInput(file, before, after, { repoRoot,
      allowLeadingComments: metadata.leadingComments === true, allowAnchorCarrier: allowedCarrier,
      anchorCarrierPaths: metadata.anchorCarrierPaths });
    if (basis) return basis;
  }
  if (!profile || !before || !after || before.realPath !== after.realPath) return null;
  const transition = file.startsWith(AUDIT) && LIFECYCLE_TRANSITIONS[file.slice(AUDIT.length)];
  if (profile.lifecycleExistingSections && transition && before.sha256 === transition[0] && after.sha256 === transition[1]) return {
    policy: 'reviewed-existing-plan-sections-v1',
    reason: '44个update用例仅PlanV1已有验收节且无metadata更新；附带Decision create不进入新增update分支，43项附加原断言保留',
  };
  if (profile.versionIndependent && ['packages/aiaudit/package.json', 'package-lock.json'].includes(file)) return versionOnlyInput(file, before, after);
  if (profile.runnerIndependent && file === AUDIT + 'Template/TemplateAllowlist.json') return integrityProjection(before, after, previousInputs, currentInputs);
  return null;
}

module.exports = { ciStepInputProfile, reviewedCiInput };
