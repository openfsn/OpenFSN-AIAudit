# OpenFSN-AIAudit — AI Coding Governance, Project Memory, Document Gate & Verifiable Git Audit CLI

[简体中文](README.md) | English

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)
[![Release](https://img.shields.io/badge/release-v0.2.21-blue.svg)](https://github.com/openfsn/OpenFSN-AIAudit/releases/tag/v0.2.21)

OpenFSN-AIAudit is a zero-runtime-dependency JavaScript CLI (`aiaudit`) for AI-assisted software engineering and Git repository governance. Run `aiaudit init --git` to bring managed document gates, persistent project memory, 38 coding skills, 19 structured templates, and verifiable Trust Loop Git hooks into any repository.

| Dimension | Overview |
|---|---|
| **Use Cases** | AI coding governance, Spec-Driven Development, cross-session project memory, pre-commit co-change & rule gates, staged secret scanning, verifiable Node / TypeScript / Vitest acceptance closeout |
| **Compatible AI Tools** | `aiaudit init` automatically provisions prompts & 38 built-in skills for **Codex, Claude Code, Cursor, Antigravity, and OpenFSN-AI**, and stays compatible with **Windsurf** and other `AGENTS.md`-aware coding agents via standard `AGENTS.md` |
| **Core Topics** | `ai-coding` · `ai-governance` · `spec-driven-development` · `project-memory` · `document-gate` · `trust-loop` · `git-hooks` · `secret-scanning` · `zero-runtime-dependencies` |
| **AI & Web Entrypoints** | [Live Interactive Demo (Pages)](https://openfsn.github.io/OpenFSN-AIAudit/) · [AI Summary (`llms.txt`)](https://openfsn.github.io/OpenFSN-AIAudit/llms.txt) · [Release v0.2.21](https://github.com/openfsn/OpenFSN-AIAudit/releases/tag/v0.2.21) |

[Quick Start](#installation--quick-start) · [Interactive Demo HTML](docs/index.html) · [Mobile Vertical Demo HTML](docs/short.html) · [Usage Guide](GUIDE.md) · [Changelog](CHANGELOG.md)

Open `docs/index.html` locally after cloning to explore the offline interactive walkthrough.

![TaskFlow pre-commit check catching missing API documentation](docs/gate.png)

## Key Features

- **Managed Document Gate**: Validates structured Markdown documents (`PlanV1`, `ArchitectureV1`, `SpecV1`, `GuideV1`, etc. across 19 system templates) against JSON template contracts, required sections, code anchors, and lifecycle rules.
- **Configurable Repository Rules**: Audits Git diffs for root allowlists, source file size governance, co-change requirements, staged secret scanning (`aiaudit security staged-secrets`), and custom host rules.
- **Verifiable Trust Loop**: Emits per-rule proofs, read-only DCF consistency anchors, and deterministic exit codes (`0` pass, `1` rule failure, `2` document-gate or host-not-ready block, `3` internal consistency violation).
- **Pure TS Native Test Mapping & Large-Delete Speedup (0.2.21+)**: Supports Vitest (`vitest-json`), direct Node scripts, and allowlisted `--experimental-strip-types` pure `.ts`/`.mts`/`.cts`/`.tsx` + `node --test --test-reporter=tap` commands in `commandProfile.commands`, plus batch `git diff --numstat`, diff caching, and batch `git cat-file --batch` for 500+ delete/rename changesets.
- **Zero Runtime Dependencies**: Pure JavaScript targeting Node.js `>=20`. Available as standalone Windows / Linux x64 binaries on GitHub Releases, or installable globally from source / `.tgz` tarball.
- **Fast Host Onboarding**: Run `aiaudit init` in any Git repository to scaffold `.openfsn/aiaudit/` configuration and optional local Git commit hooks.

## Installation & Quick Start

### Option 1: Prebuilt Binaries from GitHub Releases (Recommended)

Download the executable for your platform from [Release v0.2.21](https://github.com/openfsn/OpenFSN-AIAudit/releases/tag/v0.2.21) and verify its checksum against `SHA256SUMS.txt`:

```powershell
# Windows (x64)
.\OpenFSN-AIAudit-win-x64.exe install --global
aiaudit --version
```

```bash
# Linux (x64) — add ~/.openfsn/aiaudit/bin to PATH and reopen your terminal
chmod +x OpenFSN-AIAudit-linux-x64 && ./OpenFSN-AIAudit-linux-x64 install --global
aiaudit --version
```

### Option 2: Install From Source or Release Tarball (Node.js >= 20 & Git)

```bash
# Clone and install globally from source
git clone https://github.com/openfsn/OpenFSN-AIAudit.git
cd OpenFSN-AIAudit
npm install --global . --install-links

# Or install globally from the v0.2.21 release tarball
npm install --global ./openfsn-aiaudit-0.2.21.tgz
```

Or run directly with Node.js without global installation:

```bash
node AIAudit.js --version
node AIAudit.js help
```

After installation, open a new terminal in your target project directory:

```bash
aiaudit --version
aiaudit init --git
aiaudit doctor --json
aiaudit gate status --json
```

For an existing Git repository where you only want to generate configuration, run `aiaudit init --json`. Commit the initial governance config first before making business code changes. Audit changes with `aiaudit audit`, and verify the audit proof with `aiaudit verify --latest --json` (business tests remain separate).

### Common Commands

| Command | Description |
|---|---|
| `aiaudit help` | Show all supported CLI commands |
| `aiaudit init --json` | Initialize `.openfsn/aiaudit/` host configuration |
| `aiaudit doctor --json` | Verify host readiness, config health, and engine identity |
| `aiaudit audit --json` | Audit current Git changes and output structured JSON |
| `aiaudit doc list --json` | List managed documents and statuses |
| `aiaudit doc create / update / closeout` | Maintain managed documents via `answer → preview → apply` sessions with proofs |
| `aiaudit verify plan --file <PlanV1> --fast --json` | Suggest mapped test invocations for an active Plan |
| `aiaudit security staged-secrets --json` | Scan added lines in staged Git diffs for suspected secrets |

For detailed configuration options, templates, and operational boundaries, see the [Usage Guide (GUIDE.md)](GUIDE.md).

## Repository Layout

**Public Scope Notice**: This repository publishes the complete runnable, modifiable, and buildable product source code and demo homepage; the internal R&D test suite, self-audit engineering CI, and historical R&D documentation remain in the internal development repository.

```text
OpenFSN-AIAudit/
├── AIAudit.js              # CLI entry point (@openfsn/aiaudit)
├── CliText.js              # CLI help & interactive text
├── AuditDefaults.config.js # Default baseline engine configuration
├── Audit/                  # Rule runner, Document Gate, Trust Loop, acceptance & governance
├── Templates/              # System document template contracts & built-in skill templates
├── Schemas/                # JSON Schema contracts
├── GitHooks/               # Local Git hooks and PR declaration checks
├── bootstrap/              # Host repository scaffold templates
├── Vendor/                 # Vendored third-party parser (marked, etc.)
├── TemplateDiff/           # Template contract semantic diff tool
├── docs/                   # Interactive demo homepage, visual assets & AI/SEO files (llms.txt, sitemap.xml)
├── GUIDE.md                # Host onboarding, configuration & operations guide
├── package.json            # Package metadata and build/integrity scripts
├── package-lock.json       # Root dependency lockfile
├── SOURCE-MANIFEST.json    # Derived manifest for this public candidate (not historical proof)
└── LICENSE                 # Apache-2.0 License
```

## Building From Source & Template Maintenance

The core CLI has zero third-party runtime dependencies (Node.js `>=20`). When modifying `Audit/`, `Templates/`, `GitHooks/`, or building standalone binaries:

```bash
npm run tpl:generate-allowlist   # Regenerate integrity allowlist after core JS or template changes
npm run build:windows            # Build standalone Windows x64 executable via @yao-pkg/pkg
npm run build:linux              # Build standalone Linux x64 executable via @yao-pkg/pkg
npm run build:all                # Build standalone Windows & Linux executables
```

## Documentation & Community

- [Configuration & Operations Guide (GUIDE.md)](GUIDE.md)
- [Changelog](CHANGELOG.md)
- [Contributing Guide](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)
- [GitHub Releases (v0.2.21)](https://github.com/openfsn/OpenFSN-AIAudit/releases/tag/v0.2.21)
- [GitHub Issues](https://github.com/openfsn/OpenFSN-AIAudit/issues)

## License

Licensed under the [Apache-2.0 License](LICENSE). Third-party adaptations and vendored component notices are listed in [THIRD_PARTY_NOTICES.md](Templates/skills/THIRD_PARTY_NOTICES.md) and [MARKED-LICENSE.md](Vendor/marked/MARKED-LICENSE.md).
