const { DOC_EDIT_EXAMPLES } = require('./Audit/DocEditingCliText.js');
// @aiep m1-workspace-skeleton-plan#feature/workspace-skeleton
// @aiep m1-workspace-skeleton-plan#feature/pkg-bin-win-linux
// @aiep m1-workspace-skeleton-plan#feature/interactive-repl
const ACCEPTANCE_CLI_TEXT = require('./Audit/DocAcceptanceCliText.js');

/**
 * AIAudit CLI 展示文案（裸跑横幅 + `help` 命令索引 + 命令详情）的单一真源。
 *
 * ## 想改 CLI 给用户看的中文提示？只改这个文件。
 *
 * - 各区块的小标题、提示句改 `LABELS`；
 * - 命令列表改 `COMMANDS`，示例改 `EXAMPLES`，选项说明改 `OPTIONS`；
 *   每一项是 `[左侧命令/选项（保持英文原样，用户要照敲）, 右侧中文说明]`。
 *   列对齐由 `AIAudit.js` 的渲染逻辑自动完成（padEnd），**你不用数空格**，
 *   只管把说明文字写清楚即可。
 *
 * ## 注意：改完要重新打包才会反映到 exe
 *
 * CLI 以 pkg 打包成独立 exe 分发。改完本文件后，源码（node 直跑）立即生效，
 * 但已安装的 exe 不会变，需要重新打包并安装：
 *
 *   npm run build:all
 *   dist/bin/win-x64/OpenFSN-AIAudit.exe
 *   # 进入 aiaudit> 后输入：install --global
 *
 * ## 不要在这里硬编码动态值
 *
 * 包名、版本号、当前目录等动态值由 `AIAudit.js` 在渲染时注入，本文件只放静态文案。
 */

// 品牌名（横幅首行、help 标题首行）。
const BRAND = 'OpenFSN AIAudit';

// 横幅副标题：一句话介绍。
const TAGLINE = 'OpenFSN AIAudit 引擎（M1 工作区包）';

// 各区块小标题与提示句。
const LABELS = {
  cwd: '当前目录',
  quickstart: '首次上手（按顺序敲，4 步即可使用）：',
  // 上手收尾行：装好后日常只需这一条。
  quickstartFooter: '装好后随时审计当前改动：aiaudit audit',
  commands: '命令：',
  examples: '示例：',
  usage: '用法：',
  options: '选项：',
  helpHint: '运行 `aiaudit help` 查看命令列表；运行 `aiaudit help <command>` 查看具体用法。',
};

// 轻量 help 入口（`aiaudit help`），只列命令索引；具体用法必须指定命令。
const HELP_ENTRIES = [
  ['aiaudit help <command>', '显示单个命令的用法、示例和相关选项，例如 aiaudit help init。'],
];

// 首次上手引导。新用户从 0 到能用的最短路径：
// 拿到 exe → 在 exe 交互模式里装进 PATH → 进项目 → 初始化（建库+装钩子）→ 改配置。
// 每项：{ text: 这步做什么（中文）, cmd: 照敲的命令, note?: 该步的补充提示 }。
// 渲染为「  N. {text}：{cmd}」单行（不做列对齐——中文全角字符按字符数 padEnd 会错位），
// note 另起一行缩进展示。第 1 步直接运行 exe；进入交互模式后再输入 install --global。
const QUICKSTART = [
  {
    text: '打开交互模式（首次，直接运行 exe）',
    cmd: 'OpenFSN-AIAudit.exe',
    note: '出现 aiaudit> 后输入 install --global。Windows 自动更新用户 PATH，重开终端生效。Linux 请自行把 ~/.openfsn/aiaudit/bin 加入 PATH。',
  },
  { text: '进入你的项目目录', cmd: 'cd <你的项目>' },
  {
    text: '初始化工作区（建 Git 仓库 + 装提交钩子 + 生成配置与文档）',
    cmd: 'aiaudit init --git',
    note: '已是 Git 仓库则跳过建库。会安装提交钩子，为已有的 Codex、Claude、Cursor、Antigravity 和 OpenFSN-AI 用户目录补齐提示词和缺失技能，保留同名内容。Cursor 全局参考稿需手动启用。可用 aiaudit doctor --json 检查差异。',
  },
  { text: '按需改规则（可选）', cmd: '编辑 .openfsn/aiaudit/AiAudit.config.js' },
];

// 裸跑横幅只展示核心常用命令，避免零参数首屏刷出完整命令矩阵。
const CORE_COMMANDS = [
  ['aiaudit audit [--baseline changed|head] [options]', '审计当前暂存 / 变更文件。'],
  ['aiaudit help [command]', '列出命令；指定 command 时显示具体用法。'],
  ['aiaudit init [--git] [--with-gates] [--upgrade] [--overwrite-skills] [--json]', '初始化宿主配置与可选 Git 钩子。'],
  ['aiaudit doctor [--json]', '检查当前宿主配置和运行环境。'],
  ['aiaudit doc task-init|close [--json]', '开始或收口受管文档任务。'],
  ['aiaudit verify --fast [--json]', '按 changed-set 输出快速验证建议。'],
  ['aiaudit security staged-secrets --json', '低噪声扫描 staged diff 新增行中的疑似密钥。'],
];

// 完整命令索引（`aiaudit help` 使用；具体用法由命令级 help 渲染）。
// 每项：[命令（英文照敲）, 中文说明]。
const COMMANDS = [
  ['aiaudit', '只显示本概览，不执行审计（裸跑，不带任何参数时）。'],
  ['aiaudit help [command]', '列出命令；指定 command 时显示具体用法。'],
  ['aiaudit audit [--baseline changed|head] [options]', '执行审计；默认低成本 changed 分类，--baseline head 才额外比对 HEAD。'],
  ['aiaudit install --global [--json]', '安装单文件与模板库。Windows 自动更新用户 PATH，Linux 需自行配置。'],
  ['aiaudit init [--git] [--with-gates] [--upgrade] [--overwrite-skills] [--json]', '初始化宿主与项目提示词，为检测到的编辑器补齐全局提示词或参考稿和缺失技能，默认保留同名内容并提示差异。'],
  ['aiaudit doctor [--json]', '自检当前环境与配置是否就绪。'],
  ['aiaudit config explain [--json]', '解释当前配置的来源层级与摘要。'],
  ['aiaudit config allow-root --add <dir> --preview|--apply [--json]', '安全预览或写入宿主 allowedRootDirs 完整覆盖列表。'],
  ['aiaudit explain <rule-id> <path> [--json]', '解释某条审计规则在指定文件上的匹配细节。'],
  ['aiaudit doc task-init|close|closeout|stage-closeout|retire-acceptance|recover-acceptance|create|update|refresh-proofs|split-section|repair-index|adopt-history|adopt-sessions|list|show|archive|search|diagnose [--json]', '生成文档任务计划、校验证据，以文本或 JSON 查询、创建、更新、正式退役验收、恢复索引摘要、接管历史来源与会话、刷新 proof、拆分、归档或诊断文档。'],
  ACCEPTANCE_CLI_TEXT.runCommand,
  ['aiaudit report [--json|--format json|--full|--content] [--out <path>]', '默认输出摘要并把完整 JSON 落盘；显式参数输出机器可读报告。'],
  ['aiaudit verify --latest|--manifest <path> [--json]', '验证 Trust Loop proof/manifest 证据链。'],
  ['aiaudit verify --fast [--json]', '按模块归并 changed-set，输出有上限的 focused 验证建议；verified=false，不执行测试或 CI。'],
  ['aiaudit verify plan --file <PlanV1> --fast [--json]', '从 PlanV1 的安全 tests= 路径选择 focused Node 测试；不执行任意文档命令。'],
  ['aiaudit diagnostics fields|projects|stats|search [--json] [--out <path>]', '通过字段目录、项目摘要、聚合统计和有界精确检索查询统一事件流；stdout JSON 默认 20KB 上限，文本摘要目标 4KB，不返回日志路径或原始行。'],
  ['aiaudit security staged-secrets [--json]', '只扫描 staged diff 新增行中的疑似密钥；默认低噪声，命中时不输出密钥原文。'],
  ['aiaudit hierarchy [--json] [--out <path>]', '只读导出受管文档 parent 层级树（不执行审计规则）。'],
  ['aiaudit gate install|status [--json]', '安装或查询 Git 提交门禁钩子。'],
  ['aiaudit gate pre-commit', '执行 pre-commit 门禁（hook 入口，不支持 --json）。'],
  ['aiaudit gate commit-msg <file>', '校验提交信息文件（hook 入口，不支持 --json）。'],
  ['aiaudit version', '显示包版本号。'],
];

// 用法示例（命令详情使用）。
// 每项：[示例命令, 中文说明]。
const EXAMPLES = [
  ['aiaudit audit', '审计当前仓库的暂存 / 变更文件，默认只打印失败项、折叠警告与结论。'],
  ['aiaudit audit --full', '打印完整审计报告，包含 runtime / infos / passes 与 warning 明细。'],
  ['aiaudit audit --for-agent --new-only', '输出固定字段代理摘要，并只展示与 changed-set 文件相关的 warning。'],
  ['aiaudit audit --quiet', '显式使用默认 quiet 摘要输出。'],
  ['aiaudit audit --audit-all', '审计所有被跟踪的文件（绕过 git diff）。'],
  ['aiaudit install --global', '安装当前单文件和用户模板库。Linux 需自行配置 PATH。'],
  ['aiaudit install --global --json', '安装并输出机器可读结果，便于脚本或验收记录引用。'],
  ['aiaudit doctor', '以人类可读摘要检查当前宿主配置、项目提示词和运行环境。'],
  ['aiaudit doctor --json', '输出机器可读自检结果。'],
  ['aiaudit config explain', '解释当前配置合并来源、关键治理开关和宿主覆盖情况。'],
  ['aiaudit config explain --json', '输出机器可读配置解释结果。'],
  ['aiaudit config allow-root --add tools --preview', '预览将 tools 加入完整根目录白名单，不写入配置。'],
  ['aiaudit config allow-root --add tools --apply --json', '显式原子写入宿主完整根目录白名单。'],
  ['aiaudit explain <rule-id> packages/aiaudit/AIAudit.js --json', '解释指定规则在指定文件上的匹配细节，规则 ID 来自审计 finding。'],
  ['aiaudit verify --latest --json', '验证最近一次 Trust Loop 证据，输出机器可读结果。'],
  ['aiaudit verify --fast --json', '输出精简 changed-set 快速验证建议；只建议命令，verified=false。'],
  ['aiaudit verify plan --file docs/plan/0001-example.md --fast --json', '输出指定 PlanV1 的快速验证建议。'],
  ['aiaudit diagnostics fields --json', '列出可过滤、可投影及敏感字段属性；字段目录与事件 schema 同源。'],
  ['aiaudit diagnostics projects --json', '跨项目按最近活跃和事件数列出默认 Top 20，并通过 nextCursor 分页；不返回仓库或日志路径。'],
  ['aiaudit diagnostics stats --project all --days 7 --json', '跨项目流式统计命令使用、解析、完成、错误、性能（含 audit/gate/hierarchy 维度）和 usage_error 噪声分组聚合；公开公式分子分母。'],
  ['aiaudit diagnostics search --project all --filter output.totalChars:gte:500 --select timestamp,eventId,command.name,output.totalChars,output.estimatedTokens --limit 20 --json', '跨项目流式精确检索安全字段；`estimatedTokens` 仅为近似排序指标，默认 limit=10，最大 50，默认最近 7 天。'],
  ['aiaudit diagnostics projects --out .openfsn/aiaudit/temp/reports/diagnostics-projects.json --json', '完整 diagnostics 结果写入文件，stdout 只输出导出路径、记录数、字节数和 sha256。'],
  ['aiaudit security staged-secrets --json', '提交前低噪声扫描 staged diff 新增行中的疑似密钥；命中时只输出脱敏摘要。'],
  ['aiaudit hierarchy', '只读打印受管文档 parent 层级树。'],
  ['aiaudit doc task-init --json', '按当前 changed-set 输出 commandPlan，简单改动默认建议定向审计。'],
  ['aiaudit doc close --json', '校验当前文档任务是否具备可收口的 doc-op 证据。'],
  ['aiaudit doc closeout --file docs/plan/0001-example.md --proof <proofRef[,proofRef...]> --json', '同一 Plan 可用逗号分隔一次验证最多 16 个 AcceptanceProofV1；每个 proof 独立生成 CloseoutReceiptV1，并一次写入 PlanV1 和对应 doc-op。'],
  ['aiaudit doc stage-closeout --file docs/plan/0001-example.md', '按 closeout receipt 的 allowedDelta 自动暂存目标 Plan 和本次 closeout doc-op，并恢复同一 Plan 的旧 doc-op 暂存噪音。'],
  ...ACCEPTANCE_CLI_TEXT.examples,
  ...ACCEPTANCE_CLI_TEXT.runExamples,
  ...DOC_EDIT_EXAMPLES,
  ['aiaudit doc list [--template <id>]', '以低噪声文本列出当前仓库的受管 Markdown 文档清单。'],
  ['aiaudit doc list --json', '显式输出当前仓库受管 Markdown 文档清单的机器 JSON。'],
  ['aiaudit doc search --query <text>', '以低噪声文本定位下一步要读取的受管文档和 section 片段。'],
  ['aiaudit doc search --query <text> --json', '显式输出受管文档搜索结果的机器 JSON。'],
  ['aiaudit doc diagnose --file docs/plan/0001-example.md', '诊断单个 Markdown 的受管性、模板合法性和 section 可定位性；退出 0 只代表诊断完成，仍须检查 valid，不改写文件。'],
  ['aiaudit doc diagnose --file docs/plan/0001-example.md --section acceptanceRecords --json', '显式输出单文档诊断的机器 JSON。'],
  ['aiaudit doc show --file <managed-doc.md> --section <section-id> --limit 1200', '分页精读 doc list/doc show 索引中已确认的受管 section；不确定受管性时先运行 doc diagnose。'],
  ['aiaudit doc show --file <managed-doc.md> --json', '查看受管文档的 metadata 与章节索引；非法受管文档先用 doc diagnose 定位原因，需要全文时显式加 --full 或 --content。'],
  ['aiaudit doc split-section --file docs/plan/0001-example.md --section featureList --from-line 120 --new-section batch-2 --title "第二批" --json', '默认预览：在 AI 指定行前插入下一级标题，不压缩、不改写、不写文件。'],
  ['aiaudit doc split-section --file docs/plan/0001-example.md --section featureList --from-line 120 --new-section batch-2 --title "第二批" --apply --json', '应用机械拆分并写入 doc-op proof；--title 必填。'],
  ['aiaudit doc repair-index --file <index> [--manifest <map.json>] [--apply --preview-hash <sha>] [--json]', '默认修复 LogV1 rawSHA；显式 manifest 按完整映射恢复 ProgressV1/TaskListV1。'],
  ['aiaudit doc adopt-history --file temp/history-mapping.json --json', '预览同仓不可变 Git 来源及历史 LogV1 分卷完整映射；真实 apply 生成独立接管 proof。'],
  ['aiaudit doc adopt-sessions --file docs/plan/0001-example.md --manifest temp/session-map.json --json', '预览同仓原工作树会话的显式接管。'],
  ['aiaudit doc refresh-proofs --only docs/plan/0001-example.md', '对 changed-set 中匹配路径的合法受管 Markdown 批量刷新 doc-op proof；失败时先用 doc diagnose 查看目标文档原因，并默认只保留同一目标的最新 refresh-proof proof。'],
  ['aiaudit doc refresh-proofs --only docs/plan/0001-example.md --replace-latest', '兼容写法；默认已按同一目标文件/section/operation 替换旧 refresh-proof proof。'],
  ['aiaudit doc archive --file docs/old.md --reason obsolete --json', '归档文档并写入 doc-op 证据，不直接硬删除。'],
  ['aiaudit report', '输出审计报告摘要，并把完整 JSON 落到默认报告路径。'],
  ['aiaudit report --json', '直接输出机器可读审计报告 JSON。'],
  ['aiaudit report --out .openfsn/aiaudit/temp/reports/audit-report.json', '把完整报告写到指定路径。'],
  ['aiaudit init --git --with-gates', '初始化宿主配置并安装 git 钩子。'],
  ['aiaudit help init', '显示 init 命令的用法、示例和相关选项。'],
  ['aiaudit gate install --json', '安装 Git 提交门禁钩子并输出机器可读结果。'],
  ['aiaudit gate status --json', '查询当前 Git 门禁安装状态。'],
  ['aiaudit gate pre-commit', '执行 pre-commit 门禁，供 Git hook 调用。'],
  ['aiaudit gate commit-msg .git/COMMIT_EDITMSG', '校验一个提交信息文件。'],
  ['aiaudit version', '显示包版本号。'],
  ['aiaudit --version', '显示包版本号。'],
];

// 选项说明（命令详情的「选项」区块）。
// 每项：[选项, 中文说明]。
const OPTIONS = [
  ['-v, --version', '显示包版本号。'],
  ['--json', '以 JSON 输出命令结果（适用 install/init/doctor/config explain/allow-root/audit/report/doc/acceptance/gate install/status/hierarchy/verify/diagnostics/security staged-secrets）。'],
  ['--add <dir>', '（用于 config allow-root）加入一个合法的仓库根目录。'],
  ['--preview', '（用于 config allow-root）仅预览完整白名单和 diff，不写入配置。'],
  ['--global', '安装当前单文件和用户模板库。Windows 自动更新用户 PATH。'],
  ['--config <path>', '指定显式的审计配置文件。'],
  ['--repo-root <path>', '覆盖仓库根目录的解析结果。'],
  ['--audit-root <path>', '覆盖审计引擎根目录的解析结果。'],
  ['--latest', '（用于 verify）验证 Trust Loop artifact 目录中最新的 manifest。'],
  ['--manifest <path>', '指定要验证的 Trust Loop manifest，或 doc repair-index / recover-acceptance 使用的受限映射文件。'],
  ['--fast', '（用于 verify）只生成 changed-set 快速验证建议，verified=false，不执行命令。'],
  ['--skip-execution-hash', '（用于 verify）跳过 executionHash 重算，保留旧验证脚本兼容选项。'],
  ['--commit-msg <message>', '审计一条提交信息字符串。'],
  ['--commit-msg-file <path>', '审计一个提交信息文件。'],
  ['--git', '（用于 init）目录无 Git 仓库时自动初始化并安装钩子。'],
  ['--with-gates', '在 init 时一并安装 git 钩子。'],
  ['--upgrade', '（用于 init）备份配置、生成 AiAudit.config.js.new，并按合同补齐安全默认，不整体替换配置本体。'],
  ['--overwrite-skills', '仅用于 init。替换所有目标目录中的同名出厂技能，请先用 doctor 核对差异并备份。'],
  ['--audit-all', '审计所有被跟踪的文件（绕过 git diff）。'],
  ['--full', '（用于 audit/report/hierarchy/doc show/doc refresh-proofs/acceptance run）显式输出完整报告、明细或完整 proof 响应；acceptance run 失败时附有界脱敏诊断，不改变持久 proof。'],
  ['--content', '（用于 report/doc show/doc create preview/doc update preview）显式输出完整正文、完整 JSON 或 preview 内容。'],
  ['--for-agent', '（用于 audit/report/doc refresh-proofs）输出固定字段代理摘要。'],
  ['--new-only', '（用于 audit）只展示当前 changed-set 相对 HEAD 新增或修改触发的 warning，退出码不变。'],
  ['--errors-only', '（用于 audit）只展示 failure，退出码不变。'],
  ['--quiet', '（用于 audit/init/install/doctor）输出极简摘要，折叠明细列表。'],
  ['--only <path>', '将审计文件集限定为某个仓库相对的文件或目录路径；只过滤当前 changed-set，不代表全仓扫描。'],
  ['--format <json>', '报告输出格式（仅 report 支持；可选，默认 json，当前仅支持 json）。'],
  ['--out <path>', '将 report/diagnostics 结果输出写入文件，或指定 doc create 的新文档路径；diagnostics stdout 只返回导出摘要。'],
  ACCEPTANCE_CLI_TEXT.fileOption,
  ['--template <id>', '（用于 doc create/list）指定要创建的模板 id，或按模板过滤列表。'],
  ['--section <id>', '（用于 doc show/update/diagnose/split-section）指定要读取、更新、诊断或拆分的文档 section。'],
  ['--from-line <n>', '（用于 doc split-section）指定文件绝对起始行；命令会在该行前插入新的下级标题。'],
  ['--new-section <id>', '（用于 doc split-section）指定新下级 section id。'],
  ['--id <text>', '（用于 doc create 快速路径）指定新文档 front matter id；无 answers-file 时仅 PlanV1 支持。'],
  ['--module <text>', '（用于 doc create 快速路径）指定新文档 front matter module；无 answers-file 时仅 PlanV1 支持。'],
  ['--parent <markdown-link>', '（用于 doc create 快速路径）指定父级受管文档 Markdown 链接；无 answers-file 时仅 PlanV1 支持。'],
  ['--title <text>', '（用于 doc create 快速路径或 doc split-section）指定文档标题，或机械拆分时的新下级 section 标题。'],
  ['--summary <text>', '（用于 doc create 快速路径）同时填写 H1 title 指导语下的正文摘要及 overview.purpose 或 overview；doc closeout 仍沿用原有 --summary 语义。'],
  ['--apply', '显式应用 doc create/update、split-section、repair-index、adopt-history、adopt-sessions、retire-acceptance、recover-acceptance 或 config allow-root。'],
  ['--action <replace-section|prepend|append|replace-line|set-status|replace-subsection|replace-record|move-record>', '（用于 doc update start）指定 section 更新动作；featureList 用 set-status，currentStatus 用 replace-subsection，acceptanceRecords 用 replace-record 或仅修复倒序的 move-record，普通正文可用 replace-section/prepend/append/replace-line（按H2中的唯一完整行替换）。'],
  ['--record-id <id>', '（用于 doc update --action replace-record 或 doc retire-acceptance）指定 acceptanceRecords 中的精确 test 条目 ID。'],
  ['--offset <n>', '（用于 doc show --section/doc list/doc search）指定分页起点，默认 0。'],
  ['--limit <n>', '（用于 doc show --section/doc list/doc search，或 diagnostics projects/search）指定分页长度；doc search 默认 8、diagnostics search 默认 10，最大 50。'],
  ['--preview-hash <sha256>', '绑定 doc split-section、repair-index、adopt-history、adopt-sessions 或 retire-acceptance、recover-acceptance 的预览结果；基线变化时拒绝 apply。'],
  ...ACCEPTANCE_CLI_TEXT.options,
  ['--session <id>', '（用于 doc create/update answer/preview/apply）指定表单会话 id。'],
  ['--field <id>', '（用于 doc create/update answer）指定要写入的字段 id。'],
  ['--value <text>', '（用于 doc create/update answer）指定字段值。'],
  ['--value-file <path>', '（用于 doc create/update answer）从仓库内 UTF-8 文件读取多行字段值，避免 shell 转义。'],
  ['--answers-file <path>', '（用于 doc create/update start 或 answer）从仓库内 JSON 文件批量读取字段答案。'],
  ['--query <text>', '（用于 doc search）指定受管文档搜索词。'],
  ['--filter <field:op:value>', '（用于 diagnostics search，可重复）按字段过滤；op 仅 eq/in/gte/lte/prefix。'],
  ['--select <field,...>', '（用于 diagnostics search）只投影 fields 目录标记为 selectable 的安全字段。'],
  ['--cursor <token>', '（用于 diagnostics projects/search）继续有界分页；游标与原查询绑定，篡改或过期会拒绝。'],
  ['--project <current|all|project-id>', '（用于 diagnostics stats/search）查询当前项目、全部项目或指定安全项目 ID。'],
  ['--days <1-30>', '（用于 diagnostics projects/stats/search）硬性最近时间窗，默认 7；search 的显式 timestamp 过滤只能收窄，不能扩大。'],
  ['--baseline changed|head', '（用于 audit）默认 changed 只按 changed-set 分类；head 才执行额外 HEAD 基线比对。'],
  ['--dry-run', '（用于 doc closeout/doc stage-closeout）预览 receipt/Plan 精确变更，或预览 closeout 暂存范围，不写 receipt、文档或 Git index。'],
  ['--replace-stale', '（用于 doc closeout）显式替换同 commandId 且当前已失鲜的 closeout receipt。'],
  ['--reason <text>', '（用于 doc archive、doc update --refresh-proof 或 doc retire-acceptance、doc recover-acceptance）说明操作原因，写入 doc-op 证据。'],
  ACCEPTANCE_CLI_TEXT.proofOption,
  ...ACCEPTANCE_CLI_TEXT.runOptions,
  ['--refresh-proof', '（用于 doc update）不改正文，只按当前合法内容生成 proof-only 证据；不是 managed apply，也不证明 audit 或验收通过。'],
  ['--replace-latest', '（用于 doc refresh-proofs）兼容选项；默认已同一目标文件/section/operation 只保留最新 refresh-proof proof。'],
];

// 命令级帮助只声明过滤规则，实际文案仍来自 COMMANDS / EXAMPLES / OPTIONS。
const DOC_COMMAND_PREFIX = 'aiaudit doc task-init|close|closeout|stage-closeout|retire-acceptance|recover-acceptance|create|update|refresh-proofs|split-section|repair-index|adopt-history|adopt-sessions|list|show|archive|search|diagnose';

const COMMAND_HELP = {
  audit: {
    commandPrefixes: ['aiaudit audit'],
    examplePrefixes: ['aiaudit audit'],
    optionPrefixes: ['--config', '--repo-root', '--audit-root', '--commit-msg', '--commit-msg-file', '--audit-all', '--json', '--full', '--quiet', '--only', '--for-agent', '--new-only', '--errors-only'],
  },
  install: {
    commandPrefixes: ['aiaudit install'],
    examplePrefixes: ['aiaudit install'],
    optionPrefixes: ['--global', '--quiet', '--json'],
  },
  help: {
    commandPrefixes: ['aiaudit help'],
    examplePrefixes: ['aiaudit help'],
    optionPrefixes: [],
  },
  version: {
    commandPrefixes: ['aiaudit version'],
    examplePrefixes: ['aiaudit version', 'aiaudit --version'],
    optionPrefixes: ['-v, --version'],
  },
  init: {
    commandPrefixes: ['aiaudit init'],
    examplePrefixes: ['aiaudit init'],
    optionPrefixes: ['--git', '--with-gates', '--upgrade', '--overwrite-skills', '--quiet', '--json'],
  },
  doctor: {
    commandPrefixes: ['aiaudit doctor'],
    examplePrefixes: ['aiaudit doctor'],
    optionPrefixes: ['--quiet', '--json', '--config', '--repo-root', '--audit-root'],
  },
  config: {
    commandPrefixes: ['aiaudit config'],
    examplePrefixes: ['aiaudit config'],
    optionPrefixes: ['--json', '--config', '--repo-root', '--audit-root'],
  },
  explain: {
    commandPrefixes: ['aiaudit explain'],
    examplePrefixes: ['aiaudit explain'],
    optionPrefixes: ['--json', '--config', '--repo-root', '--audit-root'],
  },
  security: {
    commandPrefixes: ['aiaudit security'],
    examplePrefixes: ['aiaudit security'],
    optionPrefixes: ['--json', '--repo-root'],
  },
  'security staged-secrets': {
    usageRows: [['aiaudit security staged-secrets [--json]', '低噪声扫描 staged diff 新增行中的疑似密钥。']],
    commandPrefixes: ['aiaudit security staged-secrets'],
    examplePrefixes: ['aiaudit security staged-secrets'],
    optionPrefixes: ['--json', '--repo-root'],
  },
  report: {
    commandPrefixes: ['aiaudit report'],
    examplePrefixes: ['aiaudit report'],
    optionPrefixes: ['--json', '--format', '--out', '--full', '--content', '--for-agent', '--config', '--repo-root', '--audit-root'],
  },
  verify: {
    commandPrefixes: ['aiaudit verify'],
    examplePrefixes: ['aiaudit verify'],
    optionPrefixes: ['--latest', '--manifest', '--fast', '--file', '--skip-execution-hash', '--json'],
  },
  'verify plan': {
    usageRows: [['aiaudit verify plan --file <PlanV1> --fast [--json]', '从 PlanV1 的安全 tests= 路径选择 focused Node 测试。']],
    commandPrefixes: ['aiaudit verify plan'],
    examplePrefixes: ['aiaudit verify plan'],
    optionPrefixes: ['--file', '--fast', '--json', '--config', '--repo-root', '--audit-root'],
  },
  diagnostics: {
    commandPrefixes: ['aiaudit diagnostics'],
    examplePrefixes: ['aiaudit diagnostics'],
    optionPrefixes: ['--json', '--out', '--repo-root', '--filter', '--select', '--cursor', '--project', '--days', '--limit'],
  },
  'diagnostics fields': {
    usageRows: [['aiaudit diagnostics fields [--json] [--out <path>]', '列出可过滤、可投影及敏感字段属性。']],
    commandPrefixes: ['aiaudit diagnostics fields'],
    examplePrefixes: ['aiaudit diagnostics fields'],
    optionPrefixes: ['--json', '--out', '--repo-root', '--audit-root'],
  },
  'diagnostics projects': {
    usageRows: [['aiaudit diagnostics projects [--json] [--out <path>] [--limit <n>] [--cursor <token>]', '按最近活跃和事件数列出项目摘要。']],
    commandPrefixes: ['aiaudit diagnostics projects'],
    examplePrefixes: ['aiaudit diagnostics projects'],
    optionPrefixes: ['--json', '--out', '--repo-root', '--audit-root', '--limit', '--cursor', '--days'],
  },
  'diagnostics stats': {
    usageRows: [['aiaudit diagnostics stats [--project <current|all|project-id>] [--days <1-30>] [--json] [--out <path>]', '统计命令使用、完成、错误、性能和输出预算。']],
    commandPrefixes: ['aiaudit diagnostics stats'],
    examplePrefixes: ['aiaudit diagnostics stats'],
    optionPrefixes: ['--json', '--out', '--repo-root', '--audit-root', '--project', '--days'],
  },
  'diagnostics search': {
    usageRows: [['aiaudit diagnostics search [--filter <field:op:value>] [--select <field,...>] [--limit <n>] [--json] [--out <path>]', '跨项目流式精确检索安全字段。']],
    commandPrefixes: ['aiaudit diagnostics search'],
    examplePrefixes: ['aiaudit diagnostics search'],
    optionPrefixes: ['--json', '--out', '--repo-root', '--audit-root', '--filter', '--select', '--cursor', '--project', '--days', '--limit'],
  },
  hierarchy: {
    commandPrefixes: ['aiaudit hierarchy'],
    examplePrefixes: ['aiaudit hierarchy'],
    optionPrefixes: ['--json', '--out', '--full', '--config', '--repo-root', '--audit-root'],
  },
  'doc task-init': {
    usageRows: [['aiaudit doc task-init [--json]', '按当前 changed-set 输出文档任务 commandPlan。']],
    commandPrefixes: [DOC_COMMAND_PREFIX],
    examplePrefixes: ['aiaudit doc task-init'],
    optionPrefixes: ['--json', '--for-agent', '--config', '--repo-root', '--audit-root'],
  },
  'doc close': {
    usageRows: [['aiaudit doc close [--json]', '校验当前文档任务是否具备可收口的 doc-op 证据。']],
    commandPrefixes: [DOC_COMMAND_PREFIX],
    examplePrefixes: ['aiaudit doc close'],
    optionPrefixes: ['--json', '--config', '--repo-root', '--audit-root'],
  },
  'doc closeout': {
    usageRows: [['aiaudit doc closeout --file <PlanV1> --proof <proofRef[,proofRef...]> [--dry-run|--replace-stale] [--prune-covered-history] [--json]', '验证同一 Plan 的 1 至 16 个 AcceptanceProofV1，原子写入 Plan/doc-op；孤立 receipt 无效。非 Plan 普通审查用 doc update。']],
    commandPrefixes: [DOC_COMMAND_PREFIX],
    examplePrefixes: ['aiaudit doc closeout'],
    optionPrefixes: ['--file', '--proof', '--dry-run', '--replace-stale', '--prune-covered-history', '--json', '--config', '--repo-root', '--audit-root'],
  },
  'doc retire-acceptance': ACCEPTANCE_CLI_TEXT.retirementHelp,
  'doc recover-acceptance': ACCEPTANCE_CLI_TEXT.recoveryHelp,
  'doc stage-closeout': {
    usageRows: [['aiaudit doc stage-closeout --file <PlanV1> [--dry-run] [--json]', '按 closeout receipt allowedDelta 自动收敛 Git 暂存范围。']],
    commandPrefixes: [DOC_COMMAND_PREFIX],
    examplePrefixes: ['aiaudit doc stage-closeout'],
    optionPrefixes: ['--file', '--dry-run', '--json', '--config', '--repo-root', '--audit-root'],
  },
  acceptance: {
    commandPrefixes: ['aiaudit acceptance'],
    examplePrefixes: ['aiaudit acceptance'],
    optionPrefixes: ACCEPTANCE_CLI_TEXT.runHelp.optionPrefixes,
  },
  'acceptance run': ACCEPTANCE_CLI_TEXT.runHelp,
  'doc create': {
    usageRows: [['aiaudit doc create --template <id> --out <path> [--answers-file <json>] [--apply] [--json]', '启动受管文档 create 会话；字段 map 的 title 是方括号标题，titleBody 是指导语下的必填正文；带 answers-file 和 apply 时一条命令写入。']],
    commandPrefixes: [DOC_COMMAND_PREFIX],
    examplePrefixes: ['aiaudit doc create'],
    optionPrefixes: ['--template', '--out', '--id', '--module', '--parent', '--title', '--summary', '--apply', '--session', '--field', '--value', '--value-file', '--answers-file', '--content', '--json', '--config', '--repo-root', '--audit-root'],
  },
  'doc update': {
    usageRows: [
      ['aiaudit doc update --file <path> --answers-file <json> [--apply] [--json]', '同一文档多项 operations 或全文替换；一次最终预览、一次提交、至多一份 doc-op。'],
      ['aiaudit doc update --file <path> --section <id> [--action <mode>] [--json]', '兼容单节调用；新增节、目录和 doc-op 同次写入。'],
    ],
    commandPrefixes: [DOC_COMMAND_PREFIX],
    examplePrefixes: ['aiaudit doc update'],
    optionPrefixes: ['--file', '--section', '--action', '--record-id', '--session', '--field', '--value', '--value-file', '--answers-file', '--apply', '--content', '--reason', '--refresh-proof', '--json', '--config', '--repo-root', '--audit-root'],
  },
  'doc refresh-proofs': {
    usageRows: [['aiaudit doc refresh-proofs --only <path> [--replace-latest] [--json]', '批量刷新 changed-set 中匹配文档的 doc-op proof。']],
    commandPrefixes: [DOC_COMMAND_PREFIX],
    examplePrefixes: ['aiaudit doc refresh-proofs'],
    optionPrefixes: ['--only', '--replace-latest', '--full', '--for-agent', '--json', '--config', '--repo-root', '--audit-root'],
  },
  'doc split-section': {
    usageRows: [['aiaudit doc split-section --file <path> --section <id> --from-line <n> --new-section <id> --title <text> [--apply] [--json]', '预览或应用机械 section 拆分。']],
    commandPrefixes: [DOC_COMMAND_PREFIX],
    examplePrefixes: ['aiaudit doc split-section'],
    optionPrefixes: ['--file', '--section', '--from-line', '--new-section', '--title', '--preview-hash', '--apply', '--json', '--config', '--repo-root', '--audit-root'],
  },
  'doc repair-index': {
    usageRows: [
      ['aiaudit doc repair-index --file <index> [--apply --preview-hash <sha256>] [--json]', '修复结构有效的规范 LogV1、ProgressV1 或 TaskListV1 根索引分片 rawSHA。'],
      ['aiaudit doc repair-index --file <index> --manifest <map.json> [--apply --preview-hash <sha256>] [--json]', '显式恢复 manifest 按完整映射恢复失效状态根索引；显式身份迁移 manifest 严格核验原恢复组、归档与新建身份后只追加延续 proof。'],
      ['aiaudit doc repair-index --file <index> --manifest <identity.json> [--apply --preview-hash <sha256>] [--json]', '身份输入 schema=StateIndexIdentityRebindManifestV1，包含 recoveryRootOpId、indexFile、template、rebindings；每项 rebindings 指定 file、archiveOpId、createOpId。'],
    ],
    commandPrefixes: [DOC_COMMAND_PREFIX],
    examplePrefixes: ['aiaudit doc repair-index'],
    optionPrefixes: ['--file', '--manifest', '--preview-hash', '--apply', '--json', '--config', '--repo-root', '--audit-root'],
  },
  'doc adopt-history': {
    usageRows: [
      ['aiaudit doc adopt-history --file <mapping.json> [--apply --preview-hash <sha256>] [--json]', '验证 Git 来源、全部分卷摘要与完整有序映射，仅写独立来源 proof。'],
      ['{"schema":"DocHistoryAdoptionManifestV1","source":{"commit":"<OID>","path":"<原件.md>","blobOid":"<OID>","rawSha256":"<64位摘要>"},"targets":[{"file":"<分卷.md>","rawSha256":"<64位摘要>"}],"recordMap":[{"recordId":"<记录ID>","targetFile":"<分卷.md>"}]}', '映射文件结构；同仓完整 commit OID 必须属于 HEAD 历史。摘要为小写十六进制，记录须按原件顺序完整映射，拒绝未知字段。'],
    ],
    commandPrefixes: [DOC_COMMAND_PREFIX],
    examplePrefixes: ['aiaudit doc adopt-history'],
    optionPrefixes: ['--file', '--preview-hash', '--apply', '--json', '--config', '--repo-root', '--audit-root'],
  },
  'doc adopt-sessions': {
    usageRows: [
      ['aiaudit doc adopt-sessions --file <doc.md> --manifest <map.json> [--apply --preview-hash <sha256>] [--json]', '严格验证同仓原会话，仅追加可迁移绑定证明；不改旧原件。'],
      ['{"schema":"DocSessionBindingAdoptionManifestV1","file":"<doc.md>","bindings":[{"opId":"<docop ID>","sourceRepoRoot":"<原工作树绝对路径>"}]}', '完整组映射；会话 ID 从原 proof 推导，拒绝未知字段与来源漂移。'],
    ],
    commandPrefixes: [DOC_COMMAND_PREFIX],
    examplePrefixes: ['aiaudit doc adopt-sessions'],
    optionPrefixes: ['--file', '--manifest', '--preview-hash', '--apply', '--json', '--config', '--repo-root', '--audit-root'],
  },
  'doc list': {
    usageRows: [['aiaudit doc list [--template <id>] [--json]', '列出当前仓库的受管 Markdown 文档清单。']],
    commandPrefixes: [DOC_COMMAND_PREFIX],
    examplePrefixes: ['aiaudit doc list'],
    optionPrefixes: ['--template', '--offset', '--limit', '--for-agent', '--json', '--config', '--repo-root', '--audit-root'],
  },
  'doc show': {
    usageRows: [['aiaudit doc show --file <managed-doc.md> [--section <section-id>] [--limit <n>] [--json]', '读取受管文档 metadata、章节索引或指定 section。']],
    commandPrefixes: [DOC_COMMAND_PREFIX],
    examplePrefixes: ['aiaudit doc show'],
    optionPrefixes: ['--json', '--file', '--full', '--content', '--section', '--offset', '--limit', '--config', '--repo-root', '--audit-root'],
  },
  'doc archive': {
    usageRows: [['aiaudit doc archive --file <path> --reason <text> [--json]', '归档受管文档并写入 doc-op 证据。']],
    commandPrefixes: [DOC_COMMAND_PREFIX],
    examplePrefixes: ['aiaudit doc archive'],
    optionPrefixes: ['--file', '--reason', '--json', '--config', '--repo-root', '--audit-root'],
  },
  'doc search': {
    usageRows: [['aiaudit doc search --query <text> [--limit <n>] [--json]', '搜索受管文档和 section 片段。']],
    commandPrefixes: [DOC_COMMAND_PREFIX],
    examplePrefixes: ['aiaudit doc search'],
    optionPrefixes: ['--query', '--offset', '--limit', '--json', '--config', '--repo-root', '--audit-root'],
  },
  'doc diagnose': {
    usageRows: [['aiaudit doc diagnose --file <path> [--section <id>] [--json]', '诊断受管性、模板与 section；退出 0/ok:true 只表示命令完成，业务有效仍须检查 valid/section.locatable。']],
    commandPrefixes: [DOC_COMMAND_PREFIX],
    examplePrefixes: ['aiaudit doc diagnose'],
    optionPrefixes: ['--json', '--file', '--section', '--config', '--repo-root', '--audit-root'],
  },
  'config explain': {
    commandPrefixes: ['aiaudit config explain'],
    examplePrefixes: ['aiaudit config explain'],
    optionPrefixes: ['--json', '--config', '--repo-root', '--audit-root'],
  },
  'config allow-root': {
    commandPrefixes: ['aiaudit config allow-root'],
    examplePrefixes: ['aiaudit config allow-root'],
    optionPrefixes: ['--add', '--preview', '--apply', '--json', '--repo-root', '--audit-root'],
  },
  doc: {
    commandPrefixes: ['aiaudit doc'],
    examplePrefixes: ['aiaudit doc'],
    optionPrefixes: ['--json', '--file', '--content', '--template', '--session', '--field', '--value', '--reason', '--proof', '--dry-run', '--replace-stale', '--refresh-proof', '--replace-latest', '--from-line', '--new-section', '--title', '--apply', '--only', '--full', '--for-agent', '--out', '--config', '--repo-root', '--audit-root'],
  },
  gate: {
    commandPrefixes: ['aiaudit gate'],
    examplePrefixes: ['aiaudit gate'],
    optionPrefixes: ['--json'],
  },
  'gate install': {
    usageRows: [['aiaudit gate install [--json]', '安装 Git 提交门禁钩子。']],
    commandPrefixes: ['aiaudit gate install'],
    examplePrefixes: ['aiaudit gate install'],
    optionPrefixes: ['--json'],
  },
  'gate status': {
    usageRows: [['aiaudit gate status [--json]', '查询当前 Git 门禁安装状态。']],
    commandPrefixes: ['aiaudit gate status'],
    examplePrefixes: ['aiaudit gate status'],
    optionPrefixes: ['--json'],
  },
  'gate pre-commit': {
    usageRows: [['aiaudit gate pre-commit', '执行 pre-commit 门禁（hook 入口，不支持 --json）。']],
    commandPrefixes: ['aiaudit gate pre-commit'],
    examplePrefixes: ['aiaudit gate pre-commit'],
    optionPrefixes: [],
  },
  'gate commit-msg': {
    usageRows: [['aiaudit gate commit-msg <file>', '校验提交信息文件（hook 入口，不支持 --json）。']],
    commandPrefixes: ['aiaudit gate commit-msg'],
    examplePrefixes: ['aiaudit gate commit-msg'],
    optionPrefixes: [],
  },
};

module.exports = { BRAND, TAGLINE, LABELS, HELP_ENTRIES, CORE_COMMANDS, QUICKSTART, COMMANDS, EXAMPLES, OPTIONS, COMMAND_HELP };
