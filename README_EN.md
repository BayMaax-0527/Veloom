<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/desktop/assets/icons/veloom-icon-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="apps/desktop/assets/icons/veloom-icon-light.svg" />
  <img alt="Veloom" src="apps/desktop/assets/icons/veloom-icon-light.svg" width="84" />
</picture>

# Veloom

**`Vela` (catch the wind) + `Loom` (weave context) — An open-source, local-first desktop Agent workspace built around Context Loom**

[简体中文](README.md) · **English**

[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0--only-blue.svg)](LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/BayMaax-0527/Veloom?style=flat&logo=github)](https://github.com/BayMaax-0527/Veloom/stargazers)
[![GitHub Issues](https://img.shields.io/github/issues/BayMaax-0527/Veloom?style=flat)](https://github.com/BayMaax-0527/Veloom/issues)
![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24.0-339933.svg)
![TypeScript 100%](https://img.shields.io/badge/TypeScript-100%25%20ESM-3178C6.svg)
![Protocols](https://img.shields.io/badge/Protocols-ACP%20%C2%B7%20MCP%20%C2%B7%20Skills%20%C2%B7%20Computer%20Use-555555.svg)

</div>

---

While model vendors compete on raw reasoning, **Veloom** is your neutral, open-source, local-first personal Agent workbench.

Veloom brings together the proactive **Loomi** assistant (Context Loom), **multi-engine deep chat (ACP + Direct APIs)**, **safe, visually monitored Computer Use**, a **multi-format file Space & Canvas**, a **unified Plugin Workbench**, and **project-level Cron Schedules** inside one Electron desktop app. All memory and workspace context stay in local SQLite databases; every external write, email, or desktop control action stays **read-only by default** until you review, explicitly authorize, and can stop instantly at any time.

### Why Veloom?

| Pillar | What Veloom Does Differently |
| :--- | :--- |
| **Vendor-Neutral Multi-Engine** | Run official native CLIs via **ACP** (Antigravity, Codex, Claude Code, Qwen Code, Kimi Code, Copilot CLI, OpenCode) alongside direct **APIs** (DeepSeek, OpenAI-compatible, Anthropic, Gemini)—no proxies, traffic sniffing, or credential scraping |
| **Context Loom First** | Proactive assistant **Loomi** builds evidence-backed local memory, consolidates each matter into one composite card wired to the right-pane inspector, and shares the full toolset & adaptive un-truncated file reading with regular chat |
| **Safe Visual Computer Use** | Standalone **0 MB core-bloat** plugin powered by open-source `@deepseek-ai/dsh` (MIT) with no desktop client prerequisite; background Accessibility/UIA first, real-time PiP live monitor, protocol-level per-app approval, and `⌘⇧Esc` instant kill switch |
| **Local-First Restraint** | Zero cloud account lock-in, OS keychain encryption (`safeStorage`), `local_only` privacy fence, single-use `permit()` delivery gates, and AST-enforced OS-Trash-only deletion |

---

## Screenshots

All screenshots below are captured directly from the live Electron desktop build using an isolated synthetic demo workspace (UI shown in Chinese; the codebase includes a bilingual `zh-CN` / `en-US` dictionary foundation):

### 1. Loomi Proactive Assistant & Card-Canvas Inspector (Light Mode)
Loomi continuously monitors authorized sources in read-only mode, speaks up concisely only when meaningful changes happen, and consolidates everything around a single matter into one composite card. Clicking a card opens the right-pane Card-Canvas Inspector with decision options, independently verified workbook/document diffs, email reply drafts, and traceable source citations—nothing is written or sent until you approve.

![Loomi proactive assistant and right-pane Card-Canvas Inspector](docs/assets/screenshots/01-loomi-workbench-light.png)

### 2. Multi-Engine Project Chat + Right Document Workbench (Dark Mode)
Use official CLI agents over **ACP** side-by-side with direct **API** providers. Inspect single-line collapsible multi-step reasoning and tool calls (expandable on demand), toggle Loomi context recall per prompt, and read or edit local project documents right alongside the conversation.

![Multi-engine project chat with right-pane Markdown workbench in Dark Mode](docs/assets/screenshots/02-chat-workspace-dark.png)

### 3. Space & Multi-Format Canvas: Interactive MindMap & Office Preview (Light Mode)
**Space** treats your local project directory as the single source of truth for Markdown, interactive MindMaps (`.vmap` with rainbow branches, multiple layouts, and inline AI *Ask / Create from here* actions), code files, PDFs, and `.docx` / `.xlsx` / `.pptx` lossless in-place editing (with optional local LibreOffice layout rendering).

![Interactive MindMap canvas in Veloom Space](docs/assets/screenshots/03-space-mindmap-light.png)

### 4. Computer Use Desktop Automation: Live PiP Monitor & Per-App Approval (Dark Mode)
Powered by the standalone open-source `@deepseek-ai/dsh` (MIT) plugin (no separate DSH desktop client required), Veloom prioritizes background Accessibility/UIA control so active work isn't interrupted. A compact bottom-right Picture-in-Picture monitor displays multi-window tabs, live frames, a cobalt-blue simulated cursor with dual-ring click ripples, keycap badges, an expandable step drawer, one-click *Bring to Front*, and *Stop*—paired with protocol-level per-app approval cards right inside the conversation stream.

![Computer Use live PiP monitor and protocol-level per-app authorization card in Dark Mode](docs/assets/screenshots/06-computer-use-live-monitor-dark.png)

### 5. Unified Plugin Workbench & Recommended Essentials (Light Mode)
A dedicated **Recommended** shelf puts essential desktop capabilities up front (offline SenseVoice speech-to-text, Computer Use, LibreOffice layout engine, DingTalk, Feishu/Lark, WeCom), unified with standard **Agent Skills** (`SKILL.md`, compatible with `~/.agents`, `~/.claude`, `~/.codex`, `~/.gemini`, and project folders), local/remote **MCP** servers (with PKCE OAuth), and the curated marketplace.

![Unified Plugin Workbench and Recommended Essentials marketplace](docs/assets/screenshots/04-plugins-workbench-light.png)

### 6. Project-Level Cron Schedules (Dark Mode)
Run unattended recurring inspections, weekly digests, or archiving jobs on strict Cron schedules across both ACP and direct API channels—backed by explicit permission policies, global concurrency limits, cost tracking, and auditable run history (unattended Computer Use is hard-blocked in schedules).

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
- **Dedicated Continuous Stream + Global Quick Popup**: Keep proactive updates cleanly separated from project coding/writing chats; summon the floating Loomi window via global shortcut (`⌥Space`) to jot notes, drop files, or hand off tasks, with customizable companion spirit avatars, inline custom naming, and optional background persistence after closing the main window.
- **One Matter, One Composite Card**: High-signal updates collapse into a composite work card wired directly into the right-pane workbench for inspecting evidence, file diffs, multi-recipient drafts, and versioned revisions with one-line conversational follow-ups.
- **Full Capability Parity with Regular Chat**: Foreground Loomi tasks and project chats share the exact same execution kernel, active workspace/canvas awareness, `@` file mentions, `/` skill completion, warm-keepalive ACP session pool (`loomi-scope:<scope>`), and adaptive range reading (no fixed truncation caps on long documents or > 8 images), while preserving Loomi's concise digest and card UX. All permission prompts appear as inline cards without stealing OS focus.
- **Traceable, Correctable Local Memory**: Backed by local `SQLite (WAL + trigram FTS5)` anchored to original excerpts; ask *"why do you think this?"* or correct outdated facts conversationally at any time.

### 2. Multi-Engine Chat (ACP + Direct APIs)
- **Official Native CLIs via ACP**: Auto-discovers installed official CLIs including **Antigravity, Codex, Claude Code, Qwen Code, Kimi Code, GitHub Copilot CLI, and OpenCode** with isolated process-group cleanup. Strictly official interfaces only—no reverse proxies, traffic sniffing, or credential scraping.
- **Direct Model APIs**: First-class support for **DeepSeek (including `deepseek-flash` vision), OpenAI-compatible, Anthropic, and Gemini** endpoints with streaming, single-line collapsible reasoning/tool progress bars, warm-reused MCP session pools, exponential backoff & endpoint circuit breakers, conversation branching/forking, auto-titling, on-demand Loomi citations, and multi-currency spend budgets.

### 3. Safe, Visually Monitored Computer Use
- **Standalone Plugin, Zero Core Bloat**: Ships as an optional installable plugin (`veloom.tool.computer-use`, **0 MB** added to the core installer). Automatically reuses an existing `dsh` binary or installs the standalone open-source MIT `@deepseek-ai/dsh` runtime (including pre-signed macOS/Windows native helpers) into an isolated directory—**no DeepSeek Harness desktop app required**. The approval bridge is decoupled from the backend for future AX/UIA engine support.
- **Background-First Accessibility Control**: Prioritizes non-intrusive background Accessibility (macOS) / UIA (Windows) inspection and actions on authorized windows without hijacking foreground focus, falling back to single-window screenshots only when visual grounding is required.
- **Live Picture-in-Picture Monitor & Instant Takeover**: Compact `312 px` floating PiP monitor with multi-window switching, simulated cobalt-blue cursor & dual-ring click ripples, keycap badges, expandable step drawer, drag/resize, and auto-dismissal; *Bring to Front* highlights the target window with a cobalt-blue outer glow, accompanied by a non-focus-stealing top authorization (with live revocation) & emergency-stop bar.
- **Four Hard Safety Guardrails + Native CUA Backoff**: Protocol-level MCP `elicitation/create` per-app approval (`Allow Once` / `Remember for Session` / `Deny`), hard self-approval immunity (never controls Veloom itself), hard blocks on password managers & Apple Passwords, once-only high-risk confirmation for System Settings/payments, `⌘⇧Esc` / `Ctrl+Shift+Esc` global kill switch, hard block in unattended Cron schedules, and 4-layer live probing that automatically yields when an ACP CLI has native Computer Use enabled.

### 4. Local Space & Office Canvas
- **High-Fidelity Multi-Format Editing**: Project file tree, full-text search across formats, dual-mode Markdown editor, interactive MindMaps (`.vmap`), CodeMirror 6 code editor, PDF viewer, and `.docx` / `.xlsx` / `.pptx` preview, targeted diffs, and safe lossless in-place editing (with Zip Bomb archive limits).
- **Optional Local LibreOffice Engine**: Connects via plugin to a user-installed official **LibreOffice (`soffice`)** binary as an isolated child process for pixel-accurate PPTX/DOCX layout rendering and conversion (Veloom never bundles or redistributes LibreOffice binaries).

### 5. Unified Plugin Workbench (Agent Skills · MCP · Official CLIs)
- **Recommended Essentials Shelf**: Highlights high-impact desktop extensions right at the top of the marketplace—**Offline Speech Input (SenseVoice)**, **Computer Use**, **LibreOffice Layout Engine**, **DingTalk (`dws`)**, **Feishu/Lark (`@larksuite/cli`)**, and **WeCom (`@wecom/cli`)**—installable on demand with zero core bloat.
- **Standard Agent Skills**: Discovers and manages `SKILL.md` directories across `~/.agents`, `~/.claude`, `~/.codex`, `~/.gemini`, symlinks, and project-local folders.
- **Local & Remote MCP + Built-in Connectors**: Supports stdio MCP servers, remote HTTP/SSE MCP with PKCE OAuth authorization windows, a built-in local Workspace MCP server, plus bundled read-only Mail (IMAP/SMTP) and system Calendar connectors. Collection is off by default until explicitly enabled per source.

### 6. Automation & Desktop Foundations
- **Cron Schedules**: Project-scoped recurring automation on ACP or direct API engines with concurrency caps, permission policies, budget metering, and read-only Loomi retrieval.
- **Speech Input & Redacted Local Backups**: Persistent microphone buttons across every input with lightweight setup guidance to **Settings → Speech Input** or the Marketplace to install the offline **SenseVoice** runtime on demand (enforcing HTTPS, checksum verification, and symlink-safe extraction with zero audio uploads), light/dark themes, proxy support, and automatic secret-scrubbed local backups.

---

## Security Boundaries & Design Restraint

- **Local-First, No Cloud Lock-In**: No cloud accounts, no closed app store, no silent telemetry or data uploads. Credentials are encrypted via Electron `safeStorage` (OS keychain), and sensitive sources support a `local_only` fence that blocks external cloud model access.
- **Zero Silent External Writes**: Sending emails/messages, mutating external services, or writing protected locations requires human review, explicit confirmation, and a single-use cryptographic `permit()`.
- **Least-Privilege Computer Use & Global Kill Switch**: Non-bypassable protocol-level per-app approval, hard isolation from Veloom itself and password managers / Apple Passwords, once-only confirmation for high-risk system settings, `⌘⇧Esc` / `Ctrl+Shift+Esc` instant abort, and strict prohibition in unattended Cron schedules.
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
│   └── desktop/                  # Electron main process, preload, SecureIpc, Loomi host, Computer Use monitor/approval bridge, scheduler & Office tools
├── packages/
│   ├── acp-gateway/              # Unified engine gateway (ACP CLI process pool + DeepSeek/OpenAI/Anthropic/Gemini APIs)
│   ├── config-store/             # Atomic serialized config, OS keychain codec, Skills/MCP/CLI registry
│   ├── context-loom/             # Lightweight Context Loom kernel (SQLite WAL + FTS5, synthesis, prep & delivery)
│   ├── shared/                   # Shared contracts, IpcContract, ComputerUseTypes, SafeTrash, LLM resilience, redacted logger & I18n
│   ├── ui/                       # React 19 desktop interface, Computer Use live PiP overlay & 3-tier design token system
│   └── workspace-mcp/            # Built-in local Workspace MCP server (canvas drafts & guarded Office tools)
├── plugins/
│   ├── connectors/               # Bundled read-only Mail & Calendar connectors
│   └── templates/                # Official plugin templates (Computer Use, DingTalk, Feishu, WeCom, Volcengine, LibreOffice)
├── scripts/                      # Build, packaging, iron/arch/visual/supply-chain guardrails, E2E & regression suites
└── docs/                         # Architecture, Loomi & Computer Use specs, frontend conventions, replay spec & roadmap
```

---

## Quick Start

### Prerequisites

- **Node.js `>= 24.0.0`** (required for built-in `node:sqlite`) and `npm`
- **OS**: macOS (primary development and local verification target), Windows, or Linux (all validated in CI)
- At least one inference backend: an installed official CLI (`codex`, `claude`, `agy`, `opencode`, etc.) or a DeepSeek / OpenAI-compatible / Anthropic / Gemini API key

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

> **Optional Recommended Extensions**: Once running, open **Plugins → Recommended** to install **Offline Speech Input (SenseVoice)**, **Computer Use**, **LibreOffice Layout Engine**, and **DingTalk / Feishu / WeCom** connectors on demand. Computer Use requires no separate DSH desktop client—just grant OS Accessibility permission when guided after installation.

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

Veloom is now publicly open-sourced under **`AGPL-3.0-only`** at version **`0.1.0-alpha.1`**.

The core Sense → Synthesize → Prepare → Deliver loop, Loomi ↔ Chat capability parity, standalone Computer Use with live PiP monitoring, full security hardening, and automated quality gates are complete. Pre-release milestones ahead of packaged builds include:
- Upgrading the Computer Use PiP frame source to a native **15 fps live window video stream** (ScreenCaptureKit / WGC, requesting Screen Recording permission strictly during Computer Use plugin setup)
- 30-day real-world holdout replay verification
- Signed and notarized cross-platform installers

See [docs/TODO.md](docs/TODO.md) for the full roadmap and release checklist.

---

## Documentation

> Note: Most in-depth engineering design docs are currently written in Chinese.

- [AGENTS.md](AGENTS.md) — Mandatory engineering iron rules (≤ 950 lines/file, PascalCase without `-`, OS Trash only) & pre-commit gates
- [docs/architecture.md](docs/architecture.md) — System architecture, module boundaries & defense-in-depth overview
- [docs/LoomProactiveArchitecture.md](docs/LoomProactiveArchitecture.md) — Proactive Loom Lite v2 architecture & SQLite schema
- [docs/LoomiAgentArchitecture.md](docs/LoomiAgentArchitecture.md) — Shared Loomi/Chat execution & adaptive material reading design
- [docs/LoomiParityAndComputerUse.md](docs/LoomiParityAndComputerUse.md) — Loomi ↔ Chat capability parity, standalone Computer Use plugin & live visual monitoring architecture
- [docs/FrontendConventions.md](docs/FrontendConventions.md) — Three-tier design tokens, WCAG AA contrast & CSS rules
- [docs/LoomReplay.md](docs/LoomReplay.md) — Continuous history replay evaluation protocol
- [docs/LoomDesign.md](docs/LoomDesign.md) — Historical Context Loom design evolution & migration notes
- [docs/TODO.md](docs/TODO.md) — Roadmap & release readiness checklist

---

## Contributing

Now that Veloom is open source, bug reports, workflow ideas, plugin suggestions, and pull requests are warmly welcome via [GitHub Issues](https://github.com/BayMaax-0527/Veloom/issues):

1. Read [AGENTS.md](AGENTS.md) first for mandatory code & architecture rules (≤ 950 lines/file, PascalCase without `-`, OS Trash only).
2. Branch off `main` and ensure `check:rules`, `check:supply-chain`, `format:check`, `lint`, `typecheck`, `build`, and relevant tests pass before opening a PR.
3. Third-party dependencies must remain permissively licensed (enforced automatically by `npm run check:supply-chain`).

---

## License & Copyright

Copyright © 2026 [BayMaax-0527](https://github.com/BayMaax-0527)

Veloom's source code is licensed under the **[GNU Affero General Public License v3.0 (`AGPL-3.0-only`)](LICENSE)**:

- **Free to Use & Independent Plugins**: Individuals and organizations may freely download and use Veloom. External tools, MCP servers, CLIs, and Agent Skills communicating over standard open protocols (including independently installed `@deepseek-ai/dsh`, `soffice`, etc.) do not become derivative works of Veloom.
- **Copyleft & Network Use**: If you modify Veloom and distribute it—or offer a modified version as a network service—you must make your corresponding source code available under AGPL-3.0.
- **Commercial Licensing & Trademarks**: If you need a commercial license (dual licensing) to use Veloom in closed-source products or proprietary enterprise deployments without AGPL-3.0 obligations, or require trademark permission for the `Veloom` / `Loomi` names and visual brand assets, please contact [@BayMaax-0527](https://github.com/BayMaax-0527) via GitHub.
