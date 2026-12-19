<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/desktop/assets/icons/veloom-icon-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="apps/desktop/assets/icons/veloom-icon-light.svg" />
  <img alt="Veloom" src="apps/desktop/assets/icons/veloom-icon-light.svg" width="84" />
</picture>

# Veloom

**`Vela` (catch the wind) + `Loom` (weave context) — A local-first desktop Agent workspace built around Context Loom**

[简体中文](README.md) · **English**

[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0--only-blue.svg)](LICENSE)
![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24.0-339933.svg)
![TypeScript 100%](https://img.shields.io/badge/TypeScript-100%25%20ESM-3178C6.svg)
![Protocols](https://img.shields.io/badge/Protocols-ACP%20%C2%B7%20MCP%20%C2%B7%20Agent%20Skills-555555.svg)

</div>

---

While model vendors compete on raw reasoning, **Veloom** is your neutral, local-first personal Agent workbench.

Veloom brings together the proactive **Loomi** assistant (Context Loom), **multi-engine deep chat**, a **multi-format file Space & Canvas**, a **unified Plugin Workbench**, and **Cron Schedules** inside one Electron desktop app. All memory and workspace context stay in local SQLite databases; every external write, email, or connector mutation stays **read-only by default** until you review and explicitly authorize delivery.

---

## Screenshots

All screenshots below are captured directly from the live Electron desktop build using an isolated synthetic demo workspace (UI shown in Chinese; the codebase includes a bilingual `zh-CN` / `en-US` dictionary foundation):

### 1. Loomi Proactive Assistant & Card-Canvas Inspector (Light Mode)
Loomi continuously monitors authorized sources in read-only mode, speaks up concisely only when meaningful changes happen, and consolidates everything around a single matter into one composite card. Clicking a card opens the right-pane Card-Canvas Inspector with decision options, independently verified workbook/document diffs, email reply drafts, and traceable source citations—nothing is written or sent until you approve.

![Loomi proactive assistant and right-pane Card-Canvas Inspector](docs/assets/screenshots/01-loomi-workbench-light.png)

### 2. Multi-Engine Project Chat + Right Document Workbench (Dark Mode)
Use official CLI agents over **ACP** (Antigravity, Codex, Claude Code, Qwen Code, Kimi Code, GitHub Copilot CLI, OpenCode) side-by-side with direct **API** providers (OpenAI-compatible, Anthropic, Gemini). Inspect collapsible multi-step tool executions, toggle Loomi context recall on demand, and read or edit local project documents right alongside the conversation.

![Multi-engine project chat with right-pane Markdown workbench in Dark Mode](docs/assets/screenshots/02-chat-workspace-dark.png)

### 3. Space & Multi-Format Canvas: Interactive MindMap & Office Preview (Light Mode)
**Space** treats your local project directory as the single source of truth for Markdown, interactive MindMaps (`.vmap` with rainbow branches, multiple layouts, and inline AI *Ask / Create from here* actions), code files, PDFs, and `.docx` / `.xlsx` / `.pptx` preview & in-place editing (with optional local LibreOffice rendering).

![Interactive MindMap canvas in Veloom Space](docs/assets/screenshots/03-space-mindmap-light.png)

### 4. Unified Plugin Workbench (Agent Skills · MCP · Official CLIs)
Discover and manage standard **Agent Skills** (`SKILL.md`, compatible with `~/.agents`, `~/.claude`, `~/.codex`, `~/.gemini`, and project directories), local stdio or remote **MCP** servers (with a dedicated PKCE OAuth window), and curated productivity/dev plugins (Notion, Context7, Markitdown, LibreOffice, GitHub, Gitee, Playwright, Chrome DevTools MCP, DingTalk, Feishu/Lark, WeCom, and more).

![Unified Plugin Workbench and curated marketplace](docs/assets/screenshots/04-plugins-workbench-light.png)

### 5. Project-Level Cron Schedules (Dark Mode)
Run unattended recurring inspections, weekly digests, or archiving jobs on strict Cron schedules across both ACP and direct API channels—backed by explicit permission policies, global concurrency limits, cost tracking, and auditable run history.

![Project-level Cron Schedules in Dark Mode](docs/assets/screenshots/05-schedules-dark.png)

---

## Core Loop

```mermaid
flowchart LR
  SENSE["1. Multi-Source Read-Only Sensing<br/>Workspace · Office/PDF · Mail · Calendar<br/>Chat · Loomi Captures · CLI/Skills · MCP"]
  SYNTH["2. Context Loom Synthesis<br/>Incremental originals → SQLite + FTS5 memory<br/>Recalled by time, source & 3-tier access"]
  PREP["3. Reasoning & Preparation<br/>Decide memory, progress, alerts & prep<br/>Draft advice, file diffs & reply previews"]
  DELIVER["4. Review & Controlled Delivery<br/>Verify content, revision & disclosure scope<br/>Execute via permit() & feed receipts back"]

  SENSE --> SYNTH --> PREP --> DELIVER
  DELIVER -.->|"Receipts & manual edits"| SYNTH
```

---

## Key Capabilities

### 1. Loomi Proactive Assistant & Lightweight Context Loom (Loom Lite v2)
- **Dedicated Continuous Stream + Global Quick Popup**: Keep proactive updates cleanly separated from project coding/writing chats; summon the floating Loomi window via global shortcut to jot notes, drop files, or hand off tasks, with customizable companion avatar, custom naming, and optional background persistence after closing the main window.
- **One Matter, One Composite Card**: High-signal updates collapse into a composite work card wired directly into the right-pane workbench for inspecting evidence, file diffs, multi-recipient drafts, and versioned revisions with one-line conversational follow-ups.
- **Shared Execution Engine & Adaptive Material Reading**: Foreground Loomi tasks and regular project chats share the exact same model runtime, tools, skills, and demand-driven range reading—free of arbitrary fixed character or image caps, supporting cross-turn and cross-window iteration.
- **Traceable, Correctable Local Memory**: Backed by local `SQLite (WAL + trigram FTS5)` anchored to original excerpts; ask *"why do you think this?"* or correct outdated facts conversationally at any time.

### 2. Multi-Engine Chat (ACP + Direct API)
- **Official Native CLIs via ACP**: Auto-discovers installed official CLIs including **Antigravity, Codex, Claude Code, Qwen Code, Kimi Code, GitHub Copilot CLI, and OpenCode** with isolated process-group cleanup. Strictly official interfaces only—no reverse proxies, traffic sniffing, or credential scraping.
- **Direct Model APIs**: First-class support for **OpenAI-compatible, Anthropic, and Gemini** endpoints with streaming, multi-turn tool calling, exponential backoff & endpoint circuit breakers, conversation branching/forking, auto-titling, on-demand Loomi citations, and multi-currency spend budgets.

### 3. Local Space & Office Canvas
- **High-Fidelity Multi-Format Editing**: Project file tree, full-text search across formats, dual-mode Markdown editor, interactive MindMaps (`.vmap`), CodeMirror 6 code editor, PDF viewer, and `.docx` / `.xlsx` / `.pptx` preview, targeted diffs, and safe in-place editing (with Zip Bomb archive limits).
- **Optional Local LibreOffice Engine**: Connects to a user-installed official **LibreOffice (`soffice`)** binary as an isolated child process for pixel-accurate PPTX/DOCX layout rendering and conversion (Veloom never bundles or redistributes LibreOffice binaries).

### 4. Unified Plugin Workbench (Agent Skills · MCP · CLI Connectors)
- **Standard Agent Skills**: Discovers and manages `SKILL.md` directories across `~/.agents`, `~/.claude`, `~/.codex`, `~/.gemini`, symlinks, and project-local folders.
- **Local & Remote MCP**: Supports stdio MCP servers, remote HTTP/SSE MCP with PKCE OAuth authorization windows, plus a built-in local Workspace MCP server.
- **Built-in & Official CLI Connectors**: Ships with read-only Mail (IMAP/SMTP) and system Calendar connectors, alongside verified templates for **DingTalk (`dws`), Feishu/Lark (`lark-cli`), WeCom (`wecom-cli`), Volcengine (`ve`), and LibreOffice (`soffice`)**. Collection is off by default until explicitly enabled per source.

### 5. Automation & Desktop Foundations
- **Cron Schedules**: Project-scoped recurring automation on ACP or direct API engines with concurrency caps, permission policies, budget metering, and read-only Loomi retrieval.
- **Speech Input & Redacted Local Backups**: On-demand offline/cloud speech-to-text downloaded exclusively from official sources (enforcing HTTPS, checksum verification, and symlink-safe extraction), light/dark themes, proxy support, and automatic secret-scrubbed local backups.

---

## Security Boundaries & Design Restraint

- **Local-First, No Cloud Lock-In**: No cloud accounts, no closed app store, no silent telemetry or data uploads. Credentials are encrypted via Electron `safeStorage` (OS keychain), and sensitive sources support a `local_only` fence that blocks external cloud model access.
- **Zero Silent External Writes**: Sending emails/messages, mutating external services, or writing protected locations requires human review, native confirmation, and a single-use cryptographic `permit()`.
- **System Trash Only (Zero Permanent Delete)**: Every user-facing file/folder cleanup routes through OS Trash (`SafeTrash` / `shell.trashItem` / `/usr/bin/trash`), enforced repo-wide by an AST static guardrail.
- **Defense in Depth**: Strict project root containment (`O_NOFOLLOW` + protected file patterns), shell command injection defense, `web_fetch` DNS-rebinding SSRF pinning, and a 100% typed Zod IPC gateway (`IpcContract.ts` + `SecureIpc.ts`).

---

## Architecture & Repository Layout

Built as a **100% TypeScript (ESM)** monorepo with zero native C++ build dependencies in the core bundle:

- **Desktop Runtime**: Electron + Node.js 24 (built-in `node:sqlite`)
- **Frontend UI**: React 19 + Vite 8 + Radix UI + CodeMirror 6 + `@xyflow/react` + Lucide
- **Quality Guardrails**: Biome 2.6 + Vitest + Headless Electron E2E + Visual Geometry Baselines + Offline Supply-Chain Audits

```text
Veloom/
├── apps/
│   └── desktop/                  # Electron main process, preload, SecureIpc, Loomi host, scheduler & Office tools
├── packages/
│   ├── acp-gateway/              # Unified engine gateway (ACP CLI process pool + OpenAI/Anthropic/Gemini APIs)
│   ├── config-store/             # Atomic serialized config, OS keychain codec, Skills/MCP/CLI registry
│   ├── context-loom/             # Lightweight Context Loom kernel (SQLite WAL + FTS5, synthesis, prep & delivery)
│   ├── shared/                   # Shared contracts, IpcContract, SafeTrash, LLM resilience, redacted logger & I18n
│   ├── ui/                       # React 19 desktop interface & 3-tier visual design token system
│   └── workspace-mcp/            # Built-in local Workspace MCP server (canvas drafts & guarded Office tools)
├── plugins/
│   ├── connectors/               # Bundled read-only Mail & Calendar connectors
│   └── templates/                # Official CLI templates (DingTalk, Feishu, WeCom, Volcengine, LibreOffice)
├── scripts/                      # Build, packaging, iron/arch/visual/supply-chain guardrails, E2E & regression suites
└── docs/                         # Architecture, Loomi design specs, frontend conventions, replay spec & roadmap
```

---

## Quick Start

### Prerequisites

- **Node.js `>= 24.0.0`** (required for built-in `node:sqlite`) and `npm`
- **OS**: macOS (primary development and local packaging target), Windows, or Linux (all validated in CI)
- At least one inference backend: an installed official CLI (`codex`, `claude`, `agy`, etc.) or an OpenAI-compatible / Anthropic / Gemini API key

### Run Locally

```bash
# 1. Clone the repository
git clone https://github.com/BayMaax-0527/Veloom.git
cd Veloom

# 2. Install dependencies
npm install

# 3. (Recommended) Enable local pre-commit guardrails
npm run prepare

# 4. Build backend & frontend and launch Electron
npm start
```

### Common Development & Verification Commands

```bash
npm run build              # Build main process, workers, preload & frontend UI
npm run dev:ui             # Start Vite frontend dev server
npm run check:rules        # Iron rules + visual token/WCAG + arch boundaries + regex/warning + docs sync gates
npm run check:supply-chain # Offline lockfile integrity, 3rd-party license compliance & workflow least-privilege checks
npm run format:check       # Biome formatting check
npm run lint               # Biome static analysis (zero errors)
npm run typecheck          # Full & per-workspace isolated tsconfig typechecking
npm run test:ui            # UI primitives & component Vitest + Testing Library suite
npm run test:e2e           # Headless Electron E2E on real built bundles (IPC / SQLite / sandbox / 0 CSP violations)
npm run visual:baseline    # 18-scene light/dark overflow, BoundingBox geometry & pixel baseline verification
npm run test:loom-eval     # Context Loom offline recording & history replay evaluation
npm run test:audit         # Full automated regression test suite
npm run bench:scale        # 10,000-message + 2,000-Loom-record SQLite P95 latency & memory benchmark
npm run check:bundle       # Main process & UI bundle size budget gate
```

---

## Project Status

Current version: **`0.1.0-alpha.1`**. The core Sense → Synthesize → Prepare → Deliver loop, Loomi / Loom Lite v2 architecture, full security hardening, and automated quality gates are complete. Ongoing milestones focus on 30-day real-world holdout replay verification and signed/notarized cross-platform installers—see [docs/TODO.md](docs/TODO.md).

---

## Documentation

> Note: Most in-depth engineering design docs are currently written in Chinese.

- [AGENTS.md](AGENTS.md) — Mandatory engineering iron rules (≤ 950 lines/file, PascalCase without `-`, OS Trash only) & pre-commit gates
- [docs/architecture.md](docs/architecture.md) — System architecture, module boundaries & defense-in-depth overview
- [docs/LoomProactiveArchitecture.md](docs/LoomProactiveArchitecture.md) — Proactive Loom Lite v2 architecture & SQLite schema
- [docs/LoomiAgentArchitecture.md](docs/LoomiAgentArchitecture.md) — Shared Loomi/Chat execution & adaptive material reading design
- [docs/FrontendConventions.md](docs/FrontendConventions.md) — Three-tier design tokens, WCAG AA contrast & CSS rules
- [docs/LoomReplay.md](docs/LoomReplay.md) — Continuous history replay evaluation protocol
- [docs/LoomDesign.md](docs/LoomDesign.md) — Historical Context Loom design evolution & migration notes
- [docs/TODO.md](docs/TODO.md) — Roadmap & release readiness checklist

---

## Contributing

Issues, feedback, and pull requests are welcome:

1. Read [AGENTS.md](AGENTS.md) first for mandatory code & architecture rules.
2. Branch off `main` and ensure `check:rules`, `check:supply-chain`, `format:check`, `lint`, `typecheck`, `build`, and relevant tests pass before opening a PR.
3. Third-party dependencies must remain permissively licensed (enforced automatically by `npm run check:supply-chain`).

---

## License & Copyright

Copyright © 2026 [BayMaax-0527](https://github.com/BayMaax-0527)

Veloom's source code is licensed under the **[GNU Affero General Public License v3.0 (`AGPL-3.0-only`)](LICENSE)**:

- **Free to Use & Independent Plugins**: Individuals and organizations may freely download and use Veloom. External tools, MCP servers, CLIs, and Agent Skills communicating over standard open protocols do not become derivative works of Veloom.
- **Copyleft & Network Use**: If you modify Veloom and distribute it—or offer a modified version as a network service—you must make your corresponding source code available under AGPL-3.0.
- **Commercial Licensing & Trademarks**: If you need a commercial license (dual licensing) to use Veloom in closed-source products or proprietary enterprise deployments without AGPL-3.0 obligations, or require trademark permission for the `Veloom` / `Loomi` names and visual brand assets, please contact [@BayMaax-0527](https://github.com/BayMaax-0527) via GitHub.
