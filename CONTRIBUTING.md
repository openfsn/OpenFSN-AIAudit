# 贡献指南 / Contributing to OpenFSN-AIAudit

感谢你对 OpenFSN-AIAudit 的关注与支持！本仓库公开完整可运行、可修改、可打包的产品源码与演示主页；内部研发测试全集、自审工程 CI 与历史研发文档保留在内部研发仓。

## 运行与开发环境要求

- **Node.js**：`>=20`（推荐 Node.js 22 LTS）
- **Git**：支持标准 `git diff` / `git ls-files` / `git worktree`
- **零第三方运行时依赖原则**：核心运行时（`AIAudit.js`、`Audit/`、`GitHooks/` 等）保持零外部 npm 运行时依赖，不引入重型解析器作为运行必选链。

## 本地使用与源码验证

```bash
git clone https://github.com/openfsn/OpenFSN-AIAudit.git
cd OpenFSN-AIAudit

# 直接运行源码入口
node AIAudit.js --version
node AIAudit.js help

# 或从本地克隆目录全局安装 CLI
npm install --global . --install-links
aiaudit --version
```

### 根布局可用脚本

| 命令 | 用途 |
|---|---|
| `npm run tpl:generate-allowlist` | 修改 `Audit/`、`Templates/`、`TemplateDiff/` 或 `GitHooks/` 后重新生成 `Audit/Template/TemplateAllowlist.json` 完整性哈希 |
| `npm run build:windows` | 在已就绪构建依赖环境下构建 Windows x64 单文件（`dist/bin/win-x64/OpenFSN-AIAudit.exe`） |
| `npm run build:linux` | 在已就绪构建依赖环境下构建 Linux x64 单文件（`dist/bin/linux-x64/OpenFSN-AIAudit`） |
| `npm run build:all` | 构建 Windows / Linux 单文件可执行程序 |

## 变更治理与 PR 约定

1. **先讨论重大变更**：新增审计规则、修改系统模板契约（`Templates/**/*.tpl.json`）或调整 Trust Loop 行为前，建议先在 [GitHub Issues](https://github.com/openfsn/OpenFSN-AIAudit/issues) 发起讨论说明动机与影响边界。
2. **核心与模板完整性**：
   - 修改 `Templates/**/*.tpl.json` 时，请在 PR 描述中标明 `[TEMPLATE_CHANGE]` 并同步更新 `Audit/Template/TemplateAllowlist.json`；
   - 修改 `Audit/`、`GitHooks/`、`TemplateDiff/` 或核心入口 JS 时，请在 PR 描述中标明 `[CORE_CHANGE]` 并运行 `npm run tpl:generate-allowlist`。
3. **验证与说明**：提交 PR 时请写明改动范围、本地手工复现命令及实际输出；若你在外部宿主仓库做了隔离消费测试，请附带匿名化后的验证结果。
4. **隐私与凭据红线**：严禁提交真实密钥、Token、私钥、`.env` 或含本机个人隐私路径的临时日志；提交前可运行 `aiaudit security staged-secrets --json` 自检。

## 许可协议

向本仓库提交贡献即表示你同意你的贡献遵循本项目的 [Apache-2.0](LICENSE) 开源许可协议。
