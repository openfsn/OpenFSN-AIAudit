// @aiep index-title-hash-repair-plan#feature/joint-repair
const path = require('path');
const { canRepairIndexTitle, inspectIndexTitleRepairCandidate, validateIndexRepairSources } = require('./DocIndexRepairCommand.js');

async function inspectTitleIndexReplacement(context, session, before, after) {
  if (!context) return invalid('联合恢复缺少当前仓库上下文。');
  const inspected = await inspectIndexTitleRepairCandidate(context, session.file, after);
  if (!inspected.ok) return { ok: false, code: inspected.payload.code, message: inspected.payload.message };
  if (inspected.beforeText !== before) return invalid('联合恢复索引原始字节基线已变化。');
  return { ok: true, changedSections: inspected.changedSections, metadataChanges: null,
    indexTitleRepair: { binding: inspected.previewHash, templateHash: inspected.templateHash, shardSnapshots: inspected.shardSnapshots } };
}

function validateTitleIndexBinding(session, rendered, applying = false) {
  if (session.repairMode !== 'title-index-hash') return { ok: true };
  if (!rendered.indexTitleRepair || rendered.markdown !== session.answers.body) return invalid('联合恢复不得隐式改变已确认全文或验收记录。');
  if (applying && session.indexTitleRepairBinding !== rendered.indexTitleRepair.binding) {
    return invalid('preview 后分片原始字节或 identity 已变化，请重新 preview。', 'doc-update-title-index-source-drift');
  }
  return { ok: true };
}

function validateTitleIndexSources(context, session, rendered) {
  if (session.repairMode !== 'title-index-hash') return { ok: true };
  if (!rendered.indexTitleRepair) return invalid('联合恢复来源快照缺失。');
  const { templateHash, shardSnapshots } = rendered.indexTitleRepair;
  // 索引自身由既有文档CAS事务保护；此处在写入前后复核独立分片与模板。
  const result = validateIndexRepairSources(context, path.join(context.root, session.file), 'ProgressV1', templateHash, shardSnapshots);
  return result.ok ? result : { ...result, message: '联合恢复分片或模板来源已变化，拒绝发布。' };
}

function invalid(message, code = 'doc-update-title-index-delta-invalid') { return { ok: false, code, message }; }

module.exports = { canRepairIndexTitle, inspectTitleIndexReplacement, validateTitleIndexBinding, validateTitleIndexSources };
