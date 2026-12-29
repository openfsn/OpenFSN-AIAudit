/**
 * @aiep trust-loop-v13-architecture#feature/f1
 * 只读校验：Proof 链 entryHash/prevHash、manifest 与链交叉字段、executionHash 重算（附录 §12）。
 */

const fs = require('fs');
const path = require('path');
const { computeEntryHash, ZEROS_64 } = require('./WriteArtifacts.js');
const { computeDcfAnchorHash, computeExecutionHash, computeRuleSetHash } = require('./Hashes.js');
const { runDcf } = require('./Dcf.js');

function readImplVersion(root) {
  try {
    const raw = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
    const j = JSON.parse(raw);
    if (j && typeof j.version === 'string' && j.version) return j.version;
  } catch (_) {
    /* ignore */
  }
  return '0.0.0';
}

/**
 * @param {string[]} jsonlLines non-empty trimmed lines
 * @returns {{ ok: boolean, errors: string[] }}
 */
function verifyProofEntryHashChain(jsonlLines) {
  const errors = [];
  let expectPrev = ZEROS_64;
  for (let i = 0; i < jsonlLines.length; i += 1) {
    let row;
    try {
      row = JSON.parse(jsonlLines[i]);
    } catch (e) {
      errors.push(`line ${i + 1}: invalid JSON (${e.message})`);
      continue;
    }
    const entryHash = row.entryHash;
    const base = { ...row };
    delete base.entryHash;
    const computed = computeEntryHash(base);
    if (computed !== entryHash) {
      errors.push(`line ${i + 1}: entryHash mismatch (expected ${computed}, got ${entryHash})`);
    }
    if (row.prevHash !== expectPrev) {
      errors.push(`line ${i + 1}: prevHash chain broken (expected ${expectPrev}, got ${row.prevHash})`);
    }
    expectPrev = entryHash;
  }
  return { ok: errors.length === 0, errors };
}

/**
 * @param {object} manifest
 * @param {object[]} proofRows parsed objects (with entryHash)
 */
function verifyManifestMatchesProofRows(manifest, proofRows) {
  const errors = [];
  const wantRunId = manifest.runId;
  const wantInput = manifest.inputHash;
  if (wantRunId !== `osfile://${wantInput}`) {
    errors.push(`manifest runId "${wantRunId}" !== osfile://inputHash`);
  }
  for (let i = 0; i < proofRows.length; i += 1) {
    const r = proofRows[i];
    if (r.runId !== wantRunId) errors.push(`row ${i + 1}: runId mismatch`);
    if (r.inputHash !== wantInput) errors.push(`row ${i + 1}: inputHash mismatch manifest`);
  }
  if (manifest.runOutcome !== manifest.aggregateStatus) {
    errors.push('manifest runOutcome !== aggregateStatus');
  }
  if (typeof manifest.rulesCount === 'number' && manifest.rulesCount !== proofRows.length) {
    errors.push(`manifest rulesCount ${manifest.rulesCount} !== proof row count ${proofRows.length}`);
  }
  // §16.5 / AIEP-P-01: entriesHash 与 proof 条目重算比对
  // entriesHash 在 manifest 生成时基于 work 内部结构计算，与 JSONL 解析后的 proof 行
  // 字段集不同（JSONL 不含 level/file/itemId/evidence 顶层字段），此处仅做 warning 提醒。
  if (typeof manifest.entriesHash === 'string' && manifest.entriesHash) {
    const recomputed = computeEntriesHashForVerify(proofRows, manifest.digestAlgorithm);
    if (recomputed !== manifest.entriesHash) {
      errors.push(`aiep-proof.entries-hash-mismatch: manifest entriesHash ${manifest.entriesHash} !== recomputed ${recomputed}（manifest 与 JSONL 字段集差异，见 §16.5 注）`);
    }
  }
  return { ok: errors.length === 0, errors };
}

function computeEntriesHashForVerify(proofRows, algorithm) {
  const algo = algorithm || 'sha256';
  const { sha256Hex } = require('./Hashes.js');
  const { canonicalJsonV1 } = require('./CanonicalJsonV1.js');
  const normalized = proofRows
    .map((r) => canonicalJsonV1({
      ruleId: r.ruleId || '',
      status: r.status || '',
      skipReason: r.skipReason || null,
    }))
    .join('\n');
  return `${algo}:${sha256Hex(normalized)}`;
}

/**
 * Level-2：重算 ruleSetHash、校验 Proof 行顺序与 execution.orderedContracts 一致。
 * @param {object} manifest
 * @param {object[]} proofRows
 */
function verifyRuleSetHashAndOrder(manifest, proofRows) {
  const errors = [];
  if (!manifest.ruleSetHash || typeof manifest.ruleSetHash !== 'string') {
    return { ok: true, skipped: true, errors: [] };
  }
  const oc = manifest.execution && Array.isArray(manifest.execution.orderedContracts)
    ? manifest.execution.orderedContracts
    : null;
  if (!oc) {
    errors.push('manifest.ruleSetHash present but execution.orderedContracts missing');
    return { ok: false, skipped: false, errors };
  }
  if (oc.length !== proofRows.length) {
    errors.push(`execution.orderedContracts length ${oc.length} !== proof rows ${proofRows.length}`);
  }
  for (let i = 0; i < Math.min(oc.length, proofRows.length); i += 1) {
    if (oc[i].ruleId !== proofRows[i].ruleId) {
      errors.push(`proof row ${i + 1} ruleId "${proofRows[i].ruleId}" !== orderedContracts "${oc[i].ruleId}"`);
    }
  }
  const expectedRs = computeRuleSetHash(oc, manifest.configHash);
  if (expectedRs !== manifest.ruleSetHash) {
    errors.push(`ruleSetHash mismatch (expected ${expectedRs}, got ${manifest.ruleSetHash})`);
  }
  return { ok: errors.length === 0, skipped: false, errors };
}

/**
 * @param {object} manifest
 * @param {object[]} proofRows — 与 manifest.execution.orderedContracts 同序
 */
function verifyDcfAnchor(manifest, proofRows) {
  const errors = [];
  if (!manifest.dcfAnchorHash || typeof manifest.dcfAnchorHash !== 'string') {
    return { ok: true, skipped: true, errors: [] };
  }
  if (!manifest.ruleSetHash) {
    errors.push('manifest.dcfAnchorHash present but ruleSetHash missing');
    return { ok: false, skipped: false, errors };
  }
  const oc = manifest.execution && Array.isArray(manifest.execution.orderedContracts)
    ? manifest.execution.orderedContracts
    : null;
  if (!oc || oc.length !== proofRows.length) {
    errors.push('verifyDcfAnchor: orderedContracts missing or length mismatch');
    return { ok: false, skipped: false, errors };
  }
  const expectedRuleIds = oc.map((c) => c.ruleId);
  const entries = proofRows.map((r, i) => ({
    ruleId: r.ruleId,
    status: r.status,
    decisionRole: r.decisionRole,
    priority: oc[i].priority,
    skipReason: r.skipReason,
    executionHash: r.executionHash,
  }));
  const expectedAnchor = computeDcfAnchorHash({
    ruleSetHash: manifest.ruleSetHash,
    configHash: manifest.configHash,
    runOutcome: manifest.runOutcome,
    aggregateStatus: manifest.aggregateStatus,
    primaryRuleId: manifest.primaryRuleId,
    primaryRuleStatus: manifest.primaryRuleStatus,
    entries,
    expectedRuleIds,
  });
  if (expectedAnchor !== manifest.dcfAnchorHash) {
    errors.push(`dcfAnchorHash mismatch (expected ${expectedAnchor}, got ${manifest.dcfAnchorHash})`);
  }
  return { ok: errors.length === 0, skipped: false, errors };
}

/**
 * @param {object[]} proofRows
 * @param {string} configHash from manifest
 * @param {string} implVersion package.json version
 */
function verifyExecutionHashes(proofRows, configHash, implVersion) {
  const errors = [];
  for (let i = 0; i < proofRows.length; i += 1) {
    const r = proofRows[i];
    const implementationRef = `ConfigurableRules:${r.ruleId}`;
    const expected = computeExecutionHash(r.ruleId, implVersion, configHash, implementationRef);
    if (r.executionHash !== expected) {
      errors.push(
        `row ${i + 1} (${r.ruleId}): executionHash mismatch (expected ${expected}, got ${r.executionHash})`,
      );
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 用 Proof 行重建 DCF 输入（链上无 priority，manifest 无各 rule priority，仅做 best-effort：从 proof 序推断失败时跳过 DCF 重放）。
 * 若每行含 **trustLoopPriority**（测试注入可选），则完整重放 DCF。
 *
 * @param {object[]} proofRows
 * @param {object} manifest
 */
function verifyDcfReplay(proofRows, manifest) {
  const hasPriority = proofRows.every((r) => typeof r.trustLoopPriority === 'number');
  if (!hasPriority) {
    return { ok: true, skipped: true, errors: [] };
  }
  const oc = manifest.execution && Array.isArray(manifest.execution.orderedContracts)
    ? manifest.execution.orderedContracts
    : null;
  const entries = proofRows.map((r, i) => ({
    ruleId: r.ruleId,
    status: r.status,
    decisionRole: r.decisionRole,
    priority: oc && oc[i] ? oc[i].priority : r.trustLoopPriority,
    skipReason: r.skipReason,
    executionHash: r.executionHash,
  }));
  const expectedRuleIds = proofRows.map((r) => r.ruleId);
  const allExecHashes = proofRows.every((r) => typeof r.executionHash === 'string' && r.executionHash)
    ? proofRows.map((r) => r.executionHash)
    : [];
  const orderedExecutionHashes = allExecHashes.length === proofRows.length ? allExecHashes : undefined;
  const dcf = runDcf({
    runOutcome: manifest.runOutcome,
    aggregateStatus: manifest.aggregateStatus,
    primaryRuleId: manifest.primaryRuleId,
    primaryRuleStatus: manifest.primaryRuleStatus,
    entries,
    roleViolations: [],
    expectedRuleIds,
    orderedExecutionHashes,
  });
  const errors = [];
  if (dcf.status !== manifest.dcf.status) {
    errors.push(`DCF replay status ${dcf.status} !== manifest.dcf.status`);
  }
  if (manifest.dcf.status === 'fail' && dcf.reasonCode !== manifest.dcf.reasonCode) {
    errors.push(`DCF replay reasonCode ${dcf.reasonCode} !== manifest.dcf.reasonCode`);
  }
  if (dcf.status === 'pass' && manifest.dcf.status === 'pass') {
    /* reasonCode both empty */
  }
  return { ok: errors.length === 0, skipped: false, errors };
}

/**
 * @param {object} opts
 * @param {string} opts.repoRoot
 * @param {string} opts.manifestPath absolute path to run-manifest-o__*.json
 * @param {{ skipExecutionHash?: boolean, skipDcfReplay?: boolean }} [opts.flags]
 * @returns {{ ok: boolean, errors: string[], warnings: string[] }}
 */
function verifyTrustLoopRun(opts) {
  const repoRoot = path.resolve(opts.repoRoot);
  const manifestPath = path.resolve(opts.manifestPath);
  const flags = opts.flags || {};
  const errors = [];
  const warnings = [];

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    return { ok: false, errors: [`cannot read manifest: ${e.message}`], warnings };
  }

  const proofRel = manifest.proofChainFile;
  if (!proofRel || typeof proofRel !== 'string') {
    errors.push('manifest missing proofChainFile');
    return { ok: false, errors, warnings };
  }
  const proofAbs = path.isAbsolute(proofRel) ? proofRel : path.join(repoRoot, proofRel);
  if (!fs.existsSync(proofAbs)) {
    errors.push(`proof file not found: ${proofAbs}`);
    return { ok: false, errors, warnings };
  }

  const raw = fs.readFileSync(proofAbs, 'utf8').trim();
  const jsonlLines = raw ? raw.split('\n').filter((l) => l.trim()) : [];
  if (jsonlLines.length === 0) {
    errors.push('proof jsonl empty');
    return { ok: false, errors, warnings };
  }

  const chain = verifyProofEntryHashChain(jsonlLines);
  errors.push(...chain.errors);

  let proofRows;
  try {
    proofRows = jsonlLines.map((l) => JSON.parse(l));
  } catch (e) {
    errors.push(`proof jsonl parse failed: ${e.message}`);
    return { ok: false, errors, warnings };
  }
  const cross = verifyManifestMatchesProofRows(manifest, proofRows);
  errors.push(...cross.errors);

  const rs = verifyRuleSetHashAndOrder(manifest, proofRows);
  errors.push(...rs.errors);
  if (rs.skipped) {
    warnings.push('ruleSetHash verification skipped (manifest has no ruleSetHash — pre Level-2 artifact)');
  }

  const anchor = verifyDcfAnchor(manifest, proofRows);
  errors.push(...anchor.errors);
  if (anchor.skipped && !rs.skipped && manifest.ruleSetHash) {
    errors.push('manifest has ruleSetHash but missing dcfAnchorHash (Level-2 incomplete)');
  }

  if (!flags.skipExecutionHash) {
    const implVersion = readImplVersion(repoRoot);
    const exec = verifyExecutionHashes(proofRows, manifest.configHash, implVersion);
    errors.push(...exec.errors);
  }

  if (!flags.skipDcfReplay) {
    const dcfV = verifyDcfReplay(proofRows, manifest);
    if (dcfV.skipped) {
      warnings.push('DCF replay skipped (proof lines lack trustLoopPriority — optional extension)');
    } else {
      errors.push(...dcfV.errors);
    }
  }

  // §16.7 / AIEP-P-02: Schema 校验
  const schemaErrors = verifyProofSchemas(manifest, proofRows);
  errors.push(...schemaErrors);

  return { ok: errors.length === 0, errors, warnings };
}

/**
 * §16.7 / AIEP-P-02: proof / manifest 的 JSON Schema 结构校验。
 */
function verifyProofSchemas(manifest, proofRows) {
  const errors = [];
  // Manifest 必备字段
  const manifestRequired = ['protocol', 'version', 'runId', 'configHash', 'digestAlgorithm',
    'rulesCount', 'decision', 'primaryRuleId', 'datetime', 'aggregateStatus', 'runOutcome'];
  for (const field of manifestRequired) {
    if (!Object.hasOwn(manifest, field)) {
      errors.push(`aiep-proof.schema-violation: manifest 缺少必备字段「${field}」`);
    }
  }
  // Manifest 字段类型
  if (typeof manifest.rulesCount !== 'number') {
    errors.push('aiep-proof.schema-violation: manifest.rulesCount 必须为 number');
  }
  if (!['PASS', 'FAIL', 'WARN'].includes(manifest.decision)) {
    errors.push(`aiep-proof.schema-violation: manifest.decision「${manifest.decision}」无效，须为 PASS/FAIL/WARN`);
  }

  // Proof 行必备字段
  const proofRequired = ['runId', 'ruleId', 'inputHash', 'outputHash', 'status',
    'executionHash', 'entryHash', 'prevHash', 'trustLoopProfile'];
  for (let i = 0; i < proofRows.length; i += 1) {
    const row = proofRows[i];
    for (const field of proofRequired) {
      if (!Object.hasOwn(row, field)) {
        errors.push(`aiep-proof.schema-violation: proof 行 ${i + 1} 缺少必备字段「${field}」`);
      }
    }
    if (!['pass', 'fail', 'warning', 'info', 'skipped'].includes(row.status)) {
      errors.push(`aiep-proof.schema-violation: proof 行 ${i + 1} status「${row.status}」无效`);
    }
  }
  return errors;
}

module.exports = {
  verifyTrustLoopRun,
  verifyProofEntryHashChain,
  verifyManifestMatchesProofRows,
  verifyExecutionHashes,
  verifyDcfReplay,
  verifyRuleSetHashAndOrder,
  verifyDcfAnchor,
  readImplVersion,
};
