# OpenFSN-AIAudit

[简体中文](README.md) | English

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)

OpenFSN-AIAudit is a zero-runtime-dependency JavaScript audit CLI for Git repositories and AI-assisted software engineering. It provides managed document gating, configurable audit rules, template contract validation, and verifiable Trust Loop evidence tracking.

[Quick Start](#installation--quick-start) · [Interactive Demo HTML](docs/index.html) · [Mobile Vertical Demo HTML](docs/short.html) · [Usage Guide](GUIDE.md)

Open `docs/index.html` locally after cloning to explore the offline interactive walkthrough.

![TaskFlow pre-commit check catching missing API documentation](docs/gate.png)

## Key Features

- **Managed Document Gate**: Validates structured Markdown documents (`PlanV1`, `ArchitectureV1`, `SpecV1`, `GuideV1`, etc.) against JSON template contracts, required sections, code anchors, and lifecycle rules.
- **Configurable Repository Rules**: Audits Git diffs for root allowlists, source file size governance, co-change requirements, staged secret scanning (`aiaudit security staged-secrets`), and custom host rules.
- **Verifiable Trust Loop**: Emits per-rule proofs, read-only DCF consistency anchors, and deterministic exit codes (`0` pass, `1` rule failure, `2` document-gate or host-not-ready block, `3` internal consistency violation).
- **Zero Runtime Dependencies**: Pure JavaScript targeting Node.js `>=20`. Runs directly from source via Node.js, installs globally from the cloned repository, or builds into standalone Windows / Linux binaries via `@yao-pkg/pkg`.
- **Fast Host Onboarding**: Run `aiaudit init` in any Git repository to scaffold `.openfsn/aiaudit/` configuration and optional local Git commit hooks.

## Installation & Quick Start

Prerequisites: **Node.js >= 20** (Node.js 22 LTS recommended) and **Git**.

### Install From Source

Clone this repository and install globally from the repository root:

```bash
git clone https://github.com/openfsn/OpenFSN-AIAudit.git
cd OpenFSN-AIAudit
npm install --global . --install-links
```

Or run directly with Node.js without global installation:

```bash
node AIAudit.js --version
node AIAudit.js help
```

> Prebuilt GitHub Releases binaries and npm registry distribution (`@openfsn/aiaudit`) are planned for follow-up milestones. You can also build standalone executables from source with `npm run build:all` once devDependencies are available locally.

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
├── docs/                   # Interactive demo homepage & visual assets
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
- [GitHub Issues](https://github.com/openfsn/OpenFSN-AIAudit/issues)

## License

Licensed under the [Apache-2.0 License](LICENSE). Third-party adaptations and vendored component notices are listed in [THIRD_PARTY_NOTICES.md](Templates/skills/THIRD_PARTY_NOTICES.md) and [MARKED-LICENSE.md](Vendor/marked/MARKED-LICENSE.md).
