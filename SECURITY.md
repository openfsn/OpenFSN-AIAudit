# 安全策略 / Security Policy

## 支持的版本 / Supported Versions

| Version | Supported |
|---|---|
| `0.2.x` | :white_check_mark: |
| `< 0.2.0` | :x: |

## 报告安全漏洞 / Reporting a Vulnerability

如果你在 OpenFSN-AIAudit 中发现安全漏洞（例如路径遍历、命令注入、审计门禁绕过、Trust Loop 证据伪造或凭据泄露风险），**请勿通过公开 GitHub Issue 披露细节**。

请通过以下私密渠道反馈：

1. 若仓库已开启 GitHub **Security → Advisories → Report a vulnerability**（Private Vulnerability Reporting），请优先通过该入口提交私密报告；
2. 若当前仓库尚未开启 Private Vulnerability Reporting，请通过仓库或组织主页公开列出的维护者联系方式私密反馈，不要在公开 Issue 或讨论区张贴复现载荷。
3. 报告中请尽量提供：受影响版本号、操作系统与 Node.js 版本、最小复现步骤及影响评估。

## 响应预期

- 维护团队通常会在 **5 个工作日内** 确认收到报告并评估影响范围；
- 确认有效后，我们将优先准备修复补丁与回归验证，并在发布安全更新后说明修复内容（如报告者同意，可公开致谢）。

## 安全边界说明

- `@openfsn/aiaudit` 核心 CLI **零第三方运行时依赖**，不向外部服务器上传代码或遥测数据；
- 内置 `aiaudit security staged-secrets --json` 用于在提交前检测暂存区新增行中的常见疑似密钥与私钥块，但不替代专用凭据轮换或仓库历史扫描。
