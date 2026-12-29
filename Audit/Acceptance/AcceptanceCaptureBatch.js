// @aiep closeout-receipt-validation-cost-plan#feature/validation-cost
const CAPTURE_BATCH_SIZE = 16;
const { withAcceptanceEvidenceDecodeScope } = require('./AcceptanceEvidenceDecodeScope.js');

function captureAcceptanceBatch(optionsList, captureDeltaSnapshot, unstableResult) {
  const results = [];
  // 分块只限制同拍缓存规模，不限制命令总量。
  for (let start = 0; start < optionsList.length; start += CAPTURE_BATCH_SIZE) {
    const chunk = optionsList.slice(start, start + CAPTURE_BATCH_SIZE);
    let inputs = createCaptureInputs(chunk.length);
    const first = withAcceptanceEvidenceDecodeScope(() => chunk.map((options) => captureDeltaSnapshot(options, inputs)));
    inputs = createCaptureInputs(chunk.length);
    results.push(...withAcceptanceEvidenceDecodeScope(() => first.map((before, index) => {
      if (!before.ok) return before;
      const second = captureDeltaSnapshot(chunk[index], inputs);
      if (!second.ok) return second;
      if (before.snapshot.snapshotHash !== second.snapshot.snapshotHash || before.observationHash !== second.observationHash) {
        return unstableResult();
      }
      return { ok: true, status: 'verified', snapshot: second.snapshot,
        ...(second.observationHash ? { observationHash: second.observationHash } : {}) };
    })));
  }
  return results;
}

function createCaptureInputs(commandCount) {
  if (commandCount < 2) return undefined;
  return { git: new Map(), head: new Map(), engine: new Map() };
}

module.exports = { captureAcceptanceBatch };
