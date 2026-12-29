# 命令手册

`aiaudit` 的全部命令、选项、退出码与典型工作流。
拿不准某条规则的实时配置时，永远以 `aiaudit config explain` 的输出为准。

## 命令一览

| 命令 | 用途 |
|------|------|
| `aiaudit` | 只显示品牌概览，**不执行审计**（裸跑，不带任何参数时） |
| `aiaudit audit [options]` | 执行审计；默认人类摘要，显式参数输出机器报告或代理摘要 |
| `aiaudit help [command]` | 列出命令索引；指定 command 时显示具体用法、示例和相关选项 |
| `aiaudit install --global [--json]` | 安装单文件与用户模板库，Windows 自动更新用户 PATH |
| `aiaudit init [--git] [--with-gates] [--upgrade] [--overwrite-skills] [--json]` | 初始化宿主配置，生成仓内治理文件并补齐编辑器技能 |
| `aiaudit doctor [--json]` | 自检当前环境与配置是否就绪 |
| `aiaudit config explain [--json]` | 解释当前配置的来源层级与摘要 |
| `aiaudit doc task-init\|close [--json]` | 生成文档任务命令计划，或校验 close 所需命令证据 |
| `aiaudit acceptance run --command-id <id> [--reaccept-batch <JSON>] [--json]` | 执行白名单验收命令；显式绑定多 Plan 的共享 audit 与各自 seed |
| `aiaudit doc closeout --file <PlanV1> --proof <proofRef[,proofRef...]> [--replace-stale] [--json]` | 验证当前 Plan 的完整 proof 集并写入可信收口凭证 |
| `aiaudit report [--json|--full|--content] [--format json] [--out <path>]` | 默认输出摘要、reportPath、reportHash；完整 JSON 写入临时报告文件或显式输出 |
| `aiaudit verify --latest\|--manifest <path> [--json]` | 验证 Trust Loop proof/manifest 证据链 |
| `aiaudit hierarchy [--json] [--out <path>]` | 只读导出受管文档 parent 层级树 |
| `aiaudit gate install\|status [--json]` | 安装或查询 Git 提交门禁钩子 |
| `aiaudit gate pre-commit` | 执行 pre-commit 门禁（hook 入口，不支持 `--json`） |
| `aiaudit gate commit-msg <file>` | 校验提交信息文件（hook 入口，不支持 `--json`） |
| `aiaudit help` | 列出帮助索引；需要具体用法时运行 `aiaudit help <command>` |
| `aiaudit --version` | 显示包版本号 |

## 各命令详解

### aiaudit audit

审计当前仓库的改动。**默认只看 Git 变更集**（暂存区 + 工作区相对 HEAD 的差异），
逐条输出失败 / 警告 / 信息，并给出修复指引。

| 选项 | 说明 |
|------|------|
| `--audit-all` | 审计所有被 Git 跟踪的文件（绕过 git diff） |
| `--json` | 输出机器 JSON；仅显式开启，不作为默认人类输出 |
| `--for-agent` | 输出固定字段代理摘要 |
| `--full` | 打印完整报告；默认 quiet 只显示失败项、折叠警告与结论 |
| `--quiet` | 显式使用默认摘要输出 |
| `--new-only` | 只展示当前 changed-set 相对 HEAD 新增或修改触发的 warning，退出码不变 |
| `--errors-only` | 只展示 failure，退出码不变 |
| `--only <path>` | 把审计文件集限定为某个仓库相对路径（文件或目录） |
| `--commit-msg <message>` | 顺带校验一条提交信息字符串 |
| `--commit-msg-file <path>` | 顺带校验一个提交信息文件 |
| `--config <path>` | 指定显式的审计配置文件 |
| `--repo-root <path>` | 覆盖仓库根目录的解析结果 |

何时用 `--audit-all`：接手老仓库想看全量积压时。注意它会把**所有历史遗留问题**
一次性暴露出来——平时提交走的是变更集审计，老问题不挡你的新提交，
所以不要看到一长串就急着批量修，按需收敛即可。

`audit` 会写入正式 TrustLoop 运行记录，并非文件系统零写入。默认位置为
`.openfsn/aiaudit/TrustLoop/osfile-<inputHash>/`；相同规范输入和配置会重用该目录，
`manifest.json` 与 `proof.jsonl` 可被再次写入。它们可能已被外部证据引用，不能当作可丢弃缓存。
需要保留每次执行时，在运行前将 `AIAUDIT_TRUST_LOOP_ARTIFACT_DIR` 设置为本仓 `temp/`
下本次独占、尚不存在的目录，并保留归属说明及返回的 manifest 路径；该目录覆盖入口不改变逻辑 runId。
不要关闭 TrustLoop 来替代保全。已有原件应先按其 owner 合同保护，不要为取得新记录改写原件；
链验证只能证明当前记录自洽，`refresh-proofs` 也不能恢复被覆盖前的字节。

### aiaudit install --global

Linux 单文件首次 `init` 会准备缺失的全局模板库。安装后自行把 `~/.openfsn/aiaudit/bin` 加入 PATH。
首次拿到 Windows 单文件 EXE 时，可先直接运行 `OpenFSN-AIAudit.exe`，进入
`aiaudit>` 后输入 `install --global`；已安装到 PATH 后，也可以运行
`aiaudit install --global` 重新安装。**装 gate 钩子之前必须先做这一步**
（钩子是通过 PATH 裸调 `aiaudit` 的）。

### aiaudit init

初始化宿主工作区 `.openfsn/aiaudit/`：生成配置、创建用户模板目录、
放置本目录文档，并把 `TrustLoop/` 加进 `.gitignore`。系统模板由安装后的
全局模板库提供，不再每项目复制。重复跑是安全的（幂等）。
`init` 会为已存在的编辑器目录补齐技能，默认保留同名内容。Antigravity 使用 `~/.gemini/config/skills`。可在宿主配置中用 `editorSkillDirs` 指定目标。

| 选项 | 说明 |
|------|------|
| `--git` | 当前目录还不是 Git 仓库时，先 `git init` 再初始化，并安装钩子 |
| `--with-gates` | 初始化的同时安装提交门禁钩子 |
| `--upgrade` | 生成 `AiAudit.config.js.new` 并备份当前配置，供人工对照合并；不覆盖本体 |
| `--overwrite-skills` | 替换所有目标中的同名出厂技能。先运行 `aiaudit doctor --json` 检查差异并备份 |

### aiaudit doctor

自检：仓库根、引擎根、配置文件是否就绪，钩子装没装。输出 `issues` 列表，
全空即健康；有问题时按条目处理。退出码：健康 0，有问题 2。

### aiaudit config explain

打印当前生效配置的**来源层级**（引擎默认 → 宿主覆盖）与各规则摘要。
这是规则与阈值的实时真值来源——文档可能滞后，它不会。

### aiaudit doc

围绕受管文档任务给出命令计划、表单化创建与关闭证据校验。`task-init`
只生成 `commandPlan` 和文档命令导航；`create/update` 通过 JSON
`start/answer/preview/apply` 会话创建或更新受管文档；完整输入优先用 `--answers-file <json> --apply`
一次提交单文档逻辑事务，内部仍走上述校验流程，旧分阶段和单 section 会话仍兼容。一次普通写入最多一个
doc-op，preview、no-op 与重复 apply 不新增 doc-op。`update --refresh-proof`
可在最小直接回退后不改正文地刷新当前合法正文的 hash proof，但它不是 managed apply，
也不证明 audit 或验收通过；`close` 默认不执行 Markdown 中的命令，只校验适用 PlanV1
是否有与 `commandProfile` 当前命令规格、scope、目标文件和 freshness 一致的正式
`CloseoutReceiptV1`。非 Plan 文档和未被 `scopeFiles` 绑定的 Plan 不会被错误要求 receipt。

ProgressV1 正文与版本、时间通过同一个显式更新提交。例如 answers JSON：

```json
{"operations":[{"section":"reconciliation","action":"replace-section","fields":{"body":"此处填写保留或更新后的该节完整正文。","metadata.version":"1.6","metadata.datetime":"2026-10-30T12:00:00+08:00"}}]}
```

用 `aiaudit doc update --file <进度文档路径> --answers-file <上述JSON文件> --apply --json`
提交。只更新元数据时，`body` 应保留目标节当前正文。ProgressV1 仅开放这两个元数据字段，
不开放身份、状态或标题字段；全文替换保持保护，不能代替显式字段操作。

规范根进度索引 `docs/root/progress/0000-index-progress.md` 若同时只有 H1 摘要缺失与
分片 `rawSHA256` 失鲜，可用无 `--section` 的 `doc update` 一次联合恢复。answers JSON
使用 `action:"replace-document"`、`body`、`baseRawHash`；`body` 只能在 H1 guidance 后、
首个 H2 前插入摘要，并将原有对应引用的 HASH 精确替换为实际分片原始字节的 SHA-256。
其他正文、元数据、guidance 和示例必须保留原字节。来源、模板或索引在 preview 后发生变化时
拒绝 apply；通过完整 Gate 后才沿原子事务写入一份 doc-op。普通 `repair-index` 的边界不变。

常规 doc-op 与初始化 seed 使用 `docop_<完整 UUIDv4>.json`，含扩展名固定 47 字符，
文档名和章节名不参与编号。命令返回的 `docOpPath` 或 `docOpProofRef` 直接定位证据；
JSON 的 `file`、`operation`、`command.section` 和 `changedRangeHint` 等字段描述目标与变化，
修改前后 HASH 继续绑定文档内容。退役命令保留无写预览所需的确定性意图 ID，
使用 `docop_<完整 SHA-256 十六进制值>.json`，固定 75 字符。
历史证据保留原路径和原始字节；手工改名或删除会断开已有收口引用。

| 子命令 | 说明 |
|--------|------|
| `doc task-init --json` | 输出 requiredDocs、risk 与 commandPlan，适合任务开始时记录该跑什么 |
| `doc create --template <id> --out <path> --answers-file <json> --apply --json` | 一次校验并创建单文档；JSON 接受完整字段 map 或互斥的 `{document:"完整文档"}`，拒绝覆盖已有文件 |
| `doc update --file <path> --answers-file <json> --apply --json` | 一次提交同一文档的 `operations` 数组（每项 `section/action/fields`），或互斥的 `action:"replace-document"`、`body`、`baseRawHash`；全文仍检查身份、模板、结构化字段与验收记录 |
| `doc create --template <id> --out <path> --json` | 创建系统模板或已注册 host 模板表单 session，返回字段 schema 与 session hash |
| `doc create answer --session <id> --field <id> --value <text> --json` | 填写一个表单字段；长字段可改用 `--value-file <path>` |
| `doc create preview --session <id> --json` | 预览命令生成的最小受管 Markdown，并记录 previewHash |
| `doc create apply --session <id> --json` | 写入预览内容并生成 `.openfsn/aiaudit/doc-ops/` hash proof |
| `doc update --file <path> --section <id> --json` | 创建定点更新 session，支持内置 section、模板槽位及合法文档中真实存在的 H2 |
| `doc update answer --session <id> --field <id> --value <text> --json` | 填写定点更新字段；长字段可改用 `--value-file <path>` |
| `doc update preview --session <id> --json` | 预览短 diff 和 changedRangeHint |
| `doc update apply --session <id> --json` | 校验 baseHash 后原子写入，并生成 doc-op hash proof |
| `doc update --file <path> --section <id> --refresh-proof --reason <text> --json` | 不改正文，按当前内容生成 `doc.proof.refresh` 证据，返回 proofHash/warningsCount/docOpPath |
| `doc refresh-proofs [--only <path>] --json` | 批量刷新当前 changed-set 中合法受管 Markdown 的 doc-op proof，局部 proof 不代表 audit/ci 已通过 |
| `doc close` | 校验适用 PlanV1 的正式 receipt、proofHash、命令规格和 freshness；失败时检查 status/blockers，不能只看退出码 |

成功判定与失败恢复：`doc diagnose` 返回退出码 0 或 `ok:true` 只代表诊断执行完成，
文档有效必须同时满足 `valid:true`，`valid:false` 明确表示目标无效；指定 section 时还须满足 `section.locatable:true`。
更新失败后先在同一文件核对 section ID、action、字段和内容限制，修正后重启同一
`start → answer → preview → apply`。只有确认命令无法表达具体修改时才允许最小直接回退，
并记录 `file`、`sectionOrField`、`failedInvocation` 和具体 `reason`；不得扩大到其他
section、文档或整文件重写。`--value-file` 仅用于确有需要的长字段，不默认创建正文
拼接、整合或批量重写脚本。

升级已纳管项目提示词时运行 `aiaudit init --upgrade --json`。命令只替换 `AGENTS.md`
中的 AIAudit 自动区块，保留宿主自定义正文；调用方必须检查
`projectPrompt.compliant:true`、`projectPrompt.aiauditBlockUpdated` 并人工复核 diff。
配置升级先保存 `.bak`，再按升级合同自动补齐适用安全默认；JSON 的
`upgrade.autoApplied` 列出实际补齐项。`.new` 提供完整脚手架供对照，不会整体替换
既有项目配置；升级后须同时复核主配置、备份和 sidecar 的 diff。

### aiaudit report

执行审计并默认只打印摘要、`reportPath` 和 `reportHash`；完整 JSON 自动落到
`.openfsn/aiaudit/temp/reports/`。需要直接输出完整 JSON 时使用
`aiaudit report --json`、`--format json`、`--full` 或 `--content`；需要指定文件时使用
`aiaudit report --out report.json`。退出码与 `audit` 一致。

### aiaudit verify

验证 Trust Loop proof/manifest 证据链。常用 `aiaudit verify --latest --json`
检查最近一次 manifest；也可用 `--manifest <path>` 指定文件。验证通过退出码 0，
验证失败退出码 1，参数错误退出码 2。

### aiaudit hierarchy

只读导出受管文档的 parent 层级树，不写回文档、不参与审计决策。默认输出聚焦
层级树；加 `--full` 输出 features/tests/anchors 明细；加 `--json` 或 `--out <path>`
供迁移盘点和工具消费。

### aiaudit gate

| 子命令 | 说明 |
|--------|------|
| `gate install` | 安装 pre-commit 与 commit-msg 钩子 |
| `gate status` | 查看钩子安装状态 |
| `gate pre-commit` | 手动执行一次 pre-commit 检查（钩子内部也调它）；无暂存变更时出声跳过 |
| `gate commit-msg <file>` | 校验一个提交信息文件，如 `.git/COMMIT_EDITMSG` |

只有 `gate install` 与 `gate status` 支持 `--json`；`gate pre-commit` / `gate commit-msg` 是 Git hook 入口，不支持 `--json`。

### 多 Plan 共享 audit 复验

多个 Plan 经官方 `doc update` 撤销旧验收后，先在同一候选、HEAD 和配置下分别
执行各含行为待验 Plan 的行为命令，取得当前新鲜且已通过的 seed proof。再把所有参与者
显式列入 `--reaccept-batch` 的单个 JSON 参数，例如：

```json
{"plans":[{"file":"docs/plan-a.md","auditCommandIds":["audit.changed"],"seedProofRefs":["<Plan A 的 seed proofRef>"]},{"file":"docs/plan-b.md","auditCommandIds":["audit.changed"],"seedProofRefs":[]}]}
```

```text
aiaudit acceptance run --command-id audit.changed --reaccept-batch <上述完整JSON> --json
aiaudit doc closeout --file docs/plan-a.md --proof <PlanA的seedProofRef>,<本批auditProofRef> --replace-stale --json
aiaudit doc closeout --file docs/plan-b.md --proof <同一auditProofRef> --replace-stale --json
aiaudit audit
```

含行为待验的 Plan 必须提供全部自身 seed，不能借用其他 Plan 的证明。纯 audit-only
Plan 也必须显式列入；只有其全部有效命令待验均有完整、可核验的旧共享 audit
撤销记录时，才可像示例 Plan B 一样声明 `seedProofRefs:[]`，它不获得代码或配置覆盖。
已有合法的同命令首次验收声明沿原语义处理，不会因此转为通过记录或新 receipt；
缺少旧成员、部分凭证身份或其他未覆盖待验仍拒绝。参与者使用同一组共享 audit ID，
每个 audit 当前 scope 必须覆盖全部参与 Plan。若有多个共享
audit，对每个 ID 使用同一 JSON 执行，逐 Plan 收口时均提交完整的同组 audit
proofRef。两种 Plan 收口顺序均支持；已收口 peer 仅接受本批正式收口的前向链。

批次接受 2–15 个唯一的仓库相对 Plan 路径，共享 audit ID 与全部唯一 seed
合计最多 16 项；JSON 输入最多 32 KiB，生成描述符最多 128 KiB。
`--reaccept-batch` 不得与 `--file`、`--proof`、`--reaccept-command-ids` 混用。
重复键、未知字段、重复成员、失鲜或错归属 seed、非本批 peer 变化均拒绝；
未列举的待验项继续阻断，普通 audit 仍按完整门禁验证。

## 退出码

| 码 | 含义 | 看到后做什么 |
|----|------|--------------|
| 0 | 全部通过 | 正常提交 |
| 1 | 业务级失败（文档规则 / 代码锚点 / 共变 / 项目规则） | 按报告逐条修，复跑 |
| 2 | 结构级失败（Document Gate 短路）、受保护文件变更、用法或配置错误 | 先修 front matter / 结构；受保护文件改动单独提交后复跑；查命令拼写 |
| 3 | 引擎内部错误（完整性自检失败、信任环自洽性违例） | 重新安装 exe；跑 `aiaudit doctor` 自检 |

## 典型工作流

```
改动代码 / 文档
  → git add
  → aiaudit doc task-init --json   # 需要受管文档闭环时先取 commandPlan
  → aiaudit audit                  # 看报告
  → 按报告逐条修，复跑到全绿，并把命令证据写入 acceptanceRecords
  → aiaudit doc close              # 关闭前校验证据
  → git commit          # gate 钩子自动复检
```

## 注意事项（坑点）

- **裸跑 `aiaudit` 不审计**：不带参数只显示概览页。要审计请敲 `aiaudit audit`
  （或带任意参数）。
- **钩子依赖 PATH**：`gate install` 之前先完成 `install --global`；首次使用
  单文件 EXE 时直接运行 `OpenFSN-AIAudit.exe`，进入 `aiaudit>` 后输入
  `install --global`。否则提交时钩子找不到 `aiaudit`。
- **`TrustLoop/` 别提交**：它是每次审计的证据产物，已自动加入 `.gitignore`。
- **受保护文件单独提交**：模板（`Templates/`）、配置（`AiAudit.config.js`）、
  指纹清单（`TemplateAllowlist.json`）被改动时，审计会要求先单独提交这些改动，
  再复跑审计其余内容。只把这些治理文件 `git add` 后提交（不混入其他改动、
  无未暂存残留）时，提交门禁会识别为纯治理配置提交并放行。
- **审计不会自动初始化**：宿主未初始化（缺 `.openfsn/aiaudit/` 治理基线）时
  `aiaudit audit` 以退出码 2 指路 `aiaudit init`，不会自动创建目录或补登模板。
- **配置未知键直接失败**：`AiAudit.config.js` 写错键名（或用了不存在的配置项）
  会被 config-governance 规则拦下，照报错改键名即可。
- **出厂文档随 init 升级**：本工作区的 README 与 `docs/` 四篇在 `aiaudit init`
  时自动检查更新——你没改过的自动取新版；改过的保留你的版本并输出提示。
  审计命令只读，发现新版只提示不改写。想强制取最新版：
  删掉对应文件后重跑 `aiaudit init`。
- **`--audit-all` 的积压不等于阻塞**：CI 与提交钩子只审变更集，历史遗留问题
  不会挡新提交。

## 进一步

- 每条规则查什么、怎么修：见 `Rules.md`
- front matter 与模板协议：见 `Protocol.md`
- 引擎工作原理与可信性：见 `Architecture.md`
- 实时规则与阈值：`aiaudit config explain`
