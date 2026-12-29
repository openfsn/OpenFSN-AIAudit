// @aiep acceptance-obligation-retirement-plan#feature/local-delivery
const runCommand = ['aiaudit acceptance run --command-id <id> [--file <PlanV1> --reaccept-command-ids <id[,id...]> [--proof <proofRef[,proofRef...]>] | --reaccept-batch <JSON>] [--json] [--full]', '显式执行 commandProfile 白名单命令并持久化 AcceptanceProofV1；默认 JSON 为紧凑摘要，--full 展示有界脱敏失败明细，配合 --json 输出完整 proof 响应。旧 --file 复验模式绑定同一 Plan 和精确 audit 成员，仅含 audit 的批次可不提供 --proof；同一 audit 在 scope 内其他 Plan 的完整凭证绑定旧待验项可按原合同暂缓。跨 Plan --reaccept-batch 使用 JSON 的 seedProofRefs 提供各 Plan 的 seed；仅当全部未退役待验均是本批完整凭证绑定的自身 audit 时，可显式提供空数组。仅暂缓 JSON 列举并经证明覆盖的 peer。每份 Plan 使用对应的新 proof 独立 closeout，未覆盖的其他待验项继续阻断。--full 保留中文或 JSON 失败规则与文档位置。'];
const runOptionPrefixes = ['--command-id', '--file', '--proof', '--reaccept-command-ids', '--reaccept-batch', '--json', '--full', '--config', '--repo-root', '--audit-root'];

module.exports = {
  runCommand,
  runExamples: [
    ['aiaudit acceptance run --command-id audit.changed --json', '执行 commandProfile.commands 中的 audit.changed，并输出持久化 proofRef。'],
    ['aiaudit acceptance run --command-id audit.changed --file <PlanV1> --reaccept-command-ids audit.changed,plan.audit --proof <behaviorProofRef[,behaviorProofRef...]> --json', '仅用于已受管撤销的同 Plan 复验；两个 ID 必须都是当前配置的自身 audit，对每个 ID 分别执行后，将全部行为及 audit proof 一次 closeout --replace-stale。'],
    ['aiaudit acceptance run --command-id audit.changed --reaccept-batch \'{"plans":[{"file":"docs/a.md","auditCommandIds":["audit.changed"],"seedProofRefs":["<proof-a>"]},{"file":"docs/b.md","auditCommandIds":["audit.changed"],"seedProofRefs":["<proof-b>"]}]}\' --json', '以实际仓库相对 proofRef 替换占位符；每个 Plan 独立 closeout。'],
  ],
  fileOption: ['--file <path>', '指定仓库相对文档路径；acceptance run 旧 --file 复验模式显式绑定一个 PlanV1，跨 Plan 使用 --reaccept-batch；doc adopt-history 使用严格来源映射 JSON。'],
  proofOption: ['--proof <proofRef[,proofRef...]>', 'doc closeout 接受同一 Plan 的 1 至 16 个 proof，各自产生 receipt，与 Plan/doc-op 一次原子提交；acceptance run 旧 --file 复验模式使用 --proof 提供 seed，跨 Plan 模式通过 JSON 的 seedProofRefs 提供各 Plan 当前新鲜、已通过的 seed；仅有本批已绑定 audit 待验的 Plan 可显式使用空数组。'],
  runOptions: [
    ['--reaccept-batch <JSON>', '仅用于 acceptance run：显式指定 2–15 个 Plan、相同 audit 集合和各自唯一 seed；仅有本批已绑定 audit 待验的 Plan 可显式使用空 seed 数组；audit 与 seed 合计最多 16 项；不得与 --file、--proof、--reaccept-command-ids 混用。'],
    ['--command-id <id>', '（用于 acceptance run）指定 documentGate.commandProfile.commands 中已声明的命令 ID。'],
    ['--reaccept-command-ids <id[,id...]>', '仅用于 acceptance run：显式列出同 Plan 本批待重新验收的自身 audit ID，必须包含当前 commandId；与行为 proof 合计最多 16 项，普通 audit 和其他 pending 仍然阻断。'],
  ],
  runHelp: {
    usageRows: [runCommand],
    commandPrefixes: ['aiaudit acceptance run'],
    examplePrefixes: ['aiaudit acceptance run'],
    optionPrefixes: runOptionPrefixes,
  },
  examples: [
    ['aiaudit doc recover-acceptance --file <PlanV1> --manifest <JSON> --reason <text> --json', '只读检查并预览缺失成员；按返回 previewHash 确认后才能应用。'],
    ['aiaudit doc retire-acceptance --file <PlanV1> --record-id <id> --reason <text> --authority <DecisionV1#section> --json', '默认预览；accepted Decision 必须精确撤销旧 Plan/record/command/spec/scope。退役不算验收通过，旧 proof/receipt 保留。'],
    ['aiaudit doc retire-acceptance --file <PlanV1> --record-id <id> --reason <text> --authority <DecisionV1#section> --apply --preview-hash <sha256> --json', '按同一预览哈希应用正式退役；目标、授权或原件漂移时拒绝。'],
    ['aiaudit doc closeout --file <PlanV1> --proof <proofRef[,proofRef...]> --replace-stale --prune-covered-history --json', '全部非空现行命令的本批 proof 验证通过后，精确清理无身份的 invalidated 历史；原文绑定在新 receipt 和 doc-op。'],
  ],
  options: [
    ['--authority <DecisionV1#section>', '仅用于 doc retire-acceptance；引用本仓 accepted Decision 的精确退役声明。'],
    ['--prune-covered-history', '仅用于 doc closeout；完整现行验收覆盖后精确清理已失效的无身份历史，并保存原文。'],
  ],
  recoveryHelp: {
    usageRows: [['aiaudit doc recover-acceptance --file <PlanV1> --manifest <JSON> --reason <text> [--apply --preview-hash <sha256>] [--json]', '预览或登记严格核实的历史验收原件缺失；登记保持待验，不产生 pass。']],
    commandPrefixes: ['aiaudit doc recover-acceptance'],
    examplePrefixes: ['aiaudit doc recover-acceptance'],
    optionPrefixes: ['--file', '--manifest', '--reason', '--apply', '--preview-hash', '--json', '--config', '--repo-root', '--audit-root'],
  },
  retirementHelp: {
    usageRows: [['aiaudit doc retire-acceptance --file <PlanV1> --record-id <id> --reason <text> --authority <DecisionV1#section> [--apply --preview-hash <sha256>] [--json]', '预览或正式退出指定 Plan 的旧验收义务；保留历史凭证，不产生 pass。']],
    examplePrefixes: ['aiaudit doc retire-acceptance'],
    optionPrefixes: ['--file', '--record-id', '--reason', '--authority', '--apply', '--preview-hash', '--json', '--config', '--repo-root', '--audit-root'],
  },
};
