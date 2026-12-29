// @aiep aiep-implementation-plan#feature/pr17-core
/**
 * Trust Loop：契约模板绑定证明（docs/audit/architecture/0002-template-contract.md / outputPayload.templateBinding）。
 */

const { pass } = require('../RuleRunner.js');

function source(context) {
  return context.config.sources?.audit || '';
}

/**
 * 对本轮变更且已进入 documentMap 的受管文档，若契约要求 templateBinding，则写入 context._proofTemplateBinding（供 RuleRunner 生成 trust-loop-output-v2）。
 */
async function checkTemplateBinding(context) {
  delete context._proofTemplateBinding;
  const map = context.documentMap || {};
  const changed = new Set(
    (context.changedFiles || []).map((item) => String(item.path || '').replace(/\\/g, '/')),
  );
  const byId = context.config._templateBindings?.byId;
  if (!byId || typeof byId !== 'object') {
    return pass({
      id: 'aiaudit.template-binding.skip',
      message: '未加载模板契约绑定表，跳过 templateBinding 证明',
      files: [],
      source: source(context),
      tags: ['audit', 'template-binding'],
    });
  }

  const candidates = [];
  const templateBindingFiles = [];
  for (const [file, doc] of Object.entries(map)) {
    if (!changed.has(String(file).replace(/\\/g, '/'))) continue;
    const row = {
      file,
      templateId: '',
      templateVersion: '',
      templateHash: '',
      matchBy: '',
      status: 'skipped',
      reason: '',
    };
    if (!doc) {
      row.reason = 'document-not-loaded';
      templateBindingFiles.push(row);
      continue;
    }
    if (doc.parseError) {
      row.reason = 'parse-error';
      templateBindingFiles.push(row);
      continue;
    }
    if (String(doc.metadata?.protocol || '').trim() !== 'aiep@1.0') {
      row.reason = 'protocol-not-aiep';
      templateBindingFiles.push(row);
      continue;
    }
    const tid = String(doc.metadata?.template || '').trim();
    row.templateId = tid;
    row.matchBy = tid ? 'frontMatter.template' : '';
    if (!tid) {
      row.reason = 'template-missing';
      templateBindingFiles.push(row);
      continue;
    }
    const entry = byId[tid];
    if (!entry) {
      row.reason = 'template-not-registered';
      templateBindingFiles.push(row);
      continue;
    }
    row.templateVersion = String(entry.contract?.version || '');
    row.templateHash = entry.templateHash;
    if (!entry.contract?.audit?.templateBindingRequired) {
      row.reason = 'template-binding-not-required';
      templateBindingFiles.push(row);
      continue;
    }
    row.status = 'bound';
    row.reason = '';
    templateBindingFiles.push(row);
    candidates.push({ file, tid, entry });
  }

  if (candidates.length === 0) {
    return pass({
      id: 'aiaudit.template-binding.noop',
      message: '本轮变更中无带契约绑定要求的受管文档（不产生 templateBinding 负载）',
      files: [],
      source: source(context),
      details: {
        templateBindingFiles,
      },
      tags: ['audit', 'template-binding'],
    });
  }

  candidates.sort((a, b) => a.file.localeCompare(b.file));
  const primary = candidates[0];
  const templateBindings = candidates.map((candidate) => ({
    file: candidate.file,
    templateId: candidate.tid,
    templateVersion: String(candidate.entry.contract.version || ''),
    templateHash: candidate.entry.templateHash,
    matchBy: 'frontMatter.template',
  }));
  context._proofTemplateBinding = {
    templateId: primary.tid,
    templateVersion: String(primary.entry.contract.version || ''),
    templateHash: primary.entry.templateHash,
  };

  // 摘要头行如实聚合所有绑定（templateId×数量），避免只显示单一"主绑定"掩盖混合文档的真实分布。
  const distribution = new Map();
  for (const candidate of candidates) {
    distribution.set(candidate.tid, (distribution.get(candidate.tid) || 0) + 1);
  }
  const distributionText = [...distribution.keys()]
    .sort()
    .map((tid) => `${tid}×${distribution.get(tid)}`)
    .join(', ');

  return pass({
    id: 'aiaudit.template-binding.ok',
    message: `模板契约绑定：${templateBindings.length} 个文档；绑定分布 ${distributionText}`,
    files: candidates.map((c) => c.file),
    source: source(context),
    details: {
      templateBindings,
      templateBindingFiles,
    },
    tags: ['audit', 'template-binding'],
  });
}

module.exports = {
  checkTemplateBinding,
};
