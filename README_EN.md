<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/desktop/assets/icons/veloom-icon-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="apps/desktop/assets/icons/veloom-icon-light.svg" />
  <img alt="Veloom" src="apps/desktop/assets/icons/veloom-icon-light.svg" width="84" />
</picture>

# Veloom

**Open-Source Local-First Multi-Source AI Agent Workbench**

*`Vela` (catch the wind) + `Loom` (weave context) — Gather context from plugins, MCP, local folders, email, and calendar to organize, connect, infer todos, and pre-draft proposals & replies locally.*

[简体中文](README.md) · **English** · [Changelog](CHANGELOG_EN.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [llms.txt](llms.txt)

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/BayMaax-0527/Veloom?style=flat&logo=github)](https://github.com/BayMaax-0527/Veloom/stargazers)
[![GitHub Issues](https://img.shields.io/github/issues/BayMaax-0527/Veloom?style=flat)](https://github.com/BayMaax-0527/Veloom/issues)
![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24.0-339933.svg)
![TypeScript 100%](https://img.shields.io/badge/TypeScript-100%25%20ESM-3178C6.svg)
![Protocols](https://img.shields.io/badge/Protocols-ACP%20%C2%B7%20MCP%20%C2%B7%20Skills%20%C2%B7%20Computer%20Use-555555.svg)

</div>

---

While model vendors compete on raw reasoning, **Veloom** is your vendor-neutral, open-source, local-first desktop AI Agent workbench.

If you are looking for an **open-source AI Agent that ingests information from multiple sources (local folders, Office/PDF documents, MCP servers, plugins/CLIs, email, and calendar), organizes, synthesizes, and connects cross-source context, infers action items and todos, and proactively drafts proposals, file diffs, reply drafts, and recommendations**, Veloom is built specifically for that workflow.

Veloom unifies the **proactive personal assistant Loomi (multi-source synthesis, todo inference & pre-drafted deliverables)**, **Veloom Surface / LoomSurface (inline interactive panels & offline sandboxed apps across Chat and Loomi)**, **multi-engine deep chat (ACP official CLIs + Direct APIs)**, **safe visually monitored Computer Use**, a **multi-format local Space & Office Canvas**, a **unified Plugin Workbench (MCP / Agent Skills / DingTalk / Feishu / WeCom)**, and **project-level Cron Schedules** inside one local Electron desktop app. All memory and context stay in local SQLite databases; every file write, outbound message, or desktop control action stays **read-only by default** until you review, explicitly authorize, and can stop instantly at any time.

---

## What Veloom Does End-to-End

Information is scattered across local project folders, email threads, team chats, calendars, and external tools. Veloom connects them into one local-first loop:

1. **Multi-Source Read-Only Ingestion**: Connect **local project folders** (Markdown, code, PDF, `.docx`, `.xlsx`, `.pptx`), **local & remote MCP servers**, **standard Agent Skills**, **official workspace CLIs & plugins** (DingTalk, Feishu/Lark, WeCom), **bundled read-only Mail (IMAP/SMTP) & system Calendar connectors**, plus conversations and global quick captures (`⌥Space`). Collection is off by default and requires explicit per-source opt-in.
2. **Unified Organization, Synthesis & Cross-Source Correlation**: Incrementally stores original evidence excerpts in local `SQLite (WAL + trigram FTS5)`, deduplicating and linking updates by source, timeline, thread, and 3-tier privacy boundaries. Every conclusion links back to original excerpts and can be questioned or corrected anytime.
3. **Progress Inference, Action Items & Todos**: Proactive assistant **Loomi** evaluates whether incoming updates should be remembered, change current status, create or advance work, or surface deadline/budget risks—filtering out noise and consolidating each matter into a single composite work card and todo status instead of spamming notifications.
4. **Pre-Drafted Proposals, Document Diffs & Replies**: Before mutating any file or sending any message, Veloom prepares **structured decision options and recommendations**, **independently verified `.md` / `.docx` / `.xlsx` / `.pptx` file diffs**, and **recipient-specific email or message reply drafts**. Open any work card to inspect everything side-by-side in the right workbench and refine with one follow-up sentence.
5. **Human-in-the-Loop Review & Controlled Execution**: Once approved, changes execute via single-use `permit()` authorization through the original channel with full audit receipts. For heavy coding or cross-app execution, hand off seamlessly to **ACP official CLIs (Codex, Antigravity, OpenCode, etc.)**, direct APIs, or guarded **Computer Use**.

### Why Veloom?

| Pillar | What Veloom Does Differently |
| :--- | :--- |
| **Multi-Source Synthesis & Pre-Drafting** | More than a chat client: proactive assistant **Loomi** connects local folders, MCP, plugins, email, and calendar to organize context, infer todos, and pre-draft proposals, verified file diffs, and reply drafts—paired with FTS5 history search and zero-LLM offline exports |
| **Veloom Surface (LoomSurface)** | Inline declarative interactive panels (`veloom-ui`: sliders, checklists, parameter-linked charts & 7 structured Loomi suggestion cards) plus offline CSP sandboxed apps (`veloom-app`) across Chat & Loomi, with local SQLite state persistence, bidirectional right-pane sync, and permission-checked follow-up references |
| **Vendor-Neutral Multi-Engine** | Run official native CLIs via **ACP** (Antigravity, Codex, Qwen Code, Kimi Code, Copilot CLI, OpenCode) alongside direct **APIs** (DeepSeek, OpenAI-compatible, Gemini)—no reverse proxies, traffic sniffing, or credential scraping; Claude CLI and Anthropic / Claude models are explicitly disabled by project policy |
| **Safe Visual Computer Use** | Standalone **0 MB core-bloat** plugin powered by open-source `@deepseek-ai/dsh` (MIT) with no desktop client prerequisite; background Accessibility/UIA first, real-time PiP live monitor, protocol-level per-app approval, and `⌘⇧Esc` instant kill switch |
| **Detachable Multi-Window Workbench** | Chrome-style single-tab or whole-pane tear-out and cross-window merge across displays; open Space files directly in independent windows with clear *Back to Space* / *Move to Chat Pane* and targeted *Send to AI* session routing |
| **Local-First Restraint & Backup** | Zero cloud account lock-in, decoupled project folders that survive app uninstall, lossless `.zip` & AES-256-GCM encrypted `.vbackup` export/restore, OS keychain encryption (`safeStorage`), default-on Privacy Mode (`local_only` fence + reversible PII shielding), single-use `permit()` delivery gates, and AST-enforced OS-Trash-only deletion |

---

## Real-World Workflows

- **Cross-Reference Email & Local Spreadsheets into Proposals, Diffs, and Reply Drafts**: When an incoming email changes a project procurement or budget scope, Loomi correlates it against local `.xlsx` workbooks and Markdown roadmaps, detects threshold violations and deadlines, and prepares side-by-side options (e.g., phased order vs. full approval), an independently verified spreadsheet diff, and a reply draft ready for one-click review.
- **Turn Fragmented Multi-Channel Updates into Traceable Local Memory**: Consolidate meeting notes, specs, emails, calendar events, and DingTalk/Feishu/WeCom threads into a local SQLite evidence store—then ask *"what are the open blockers and unclosed todos from last week?"* with direct citations back to original excerpts.
- **Automated Recurring Briefings & Workspace Audits**: Schedule project-level Cron jobs that pull fresh cross-source memory increments to write weekly digests, risk checklists, or updated Markdown drafts directly into local folders.
- **Multi-Engine Local Editing & Guarded Desktop Automation**: Collaborate across Markdown, interactive MindMaps (`.vmap`), code, PDFs, and Office documents using Codex, Antigravity, Gemini, or DeepSeek side-by-side, invoking guarded Computer Use only when native desktop UI control is required.

---

## Screenshots

All screenshots below are captured directly from the live Electron desktop build using an isolated synthetic demo workspace (screenshots shown in Chinese; Veloom supports 100% bilingual `zh-CN` and `en-US` UI switching in **Settings → General**):

### 1. Loomi Proactive Assistant: Multi-Source Correlation, Todos & Right-Pane Proposal/Draft Review (Light Mode)
Loomi continuously monitors authorized emails, local spreadsheets, and multi-source updates in read-only mode, speaks up concisely only when meaningful changes happen, and consolidates everything around one matter into a single composite work card. Clicking a card opens the right-pane inspector with recommended options, independently verified workbook/document diffs, email reply drafts, related todos, and traceable source citations—nothing is written or sent until you approve.

![Loomi proactive assistant and right-pane Card-Canvas Inspector](docs/assets/screenshots/01-loomi-workbench-light.png)

### 2. Multi-Engine Project Chat + Right Document Workbench (Dark Mode)
Use official CLI agents over **ACP** side-by-side with direct **API** providers. Inspect single-line collapsible multi-step reasoning and tool calls (expandable on demand), toggle cross-source Loomi memory recall per prompt, and read or edit local project documents right alongside the conversation.

![Multi-engine project chat with right-pane Markdown workbench in Dark Mode](docs/assets/screenshots/02-chat-workspace-dark.png)

### 3. Space & Multi-Format Canvas: Interactive MindMap & Office Preview (Light Mode)
**Space** treats your local project directory as the single source of truth for Markdown, interactive MindMaps (`.vmap` with rainbow branches, multiple layouts, and inline AI *Ask / Create from here* actions), code files, PDFs, and `.docx` / `.xlsx` / `.pptx` lossless in-place editing (with optional local LibreOffice layout rendering).

![Interactive MindMap canvas in Veloom Space](docs/assets/screenshots/03-space-mindmap-light.png)

### 4. Chrome-Style Detachable Multi-Window Workbench (Light Mode)
Tear out any right-pane tab or open Space files directly in independent desktop windows with a clean single-row tab strip (adapting to macOS traffic lights), multi-monitor layout support, dual-mode drag previews (thumbnail outside tab strips ↔ compact insertion tab inside strips), live *Back to Space* / *Move to Chat Pane* routing, and a bottom-left targeted *Send to AI* session picker.

![Detachable multi-window workbench in independent window](docs/assets/screenshots/07-detached-workbench-light.png)

### 5. Computer Use Desktop Automation: Live PiP Monitor & Per-App Approval (Dark Mode)
Powered by the standalone open-source `@deepseek-ai/dsh` (MIT) plugin (no separate DSH desktop client required), Veloom prioritizes background Accessibility/UIA control so active work isn't interrupted. A compact bottom-right Picture-in-Picture monitor displays multi-window tabs, live frames, a cobalt-blue simulated cursor with dual-ring click ripples, keycap badges, an expandable step drawer, one-click *Bring to Front*, and *Stop*—paired with protocol-level per-app approval cards right inside the conversation stream.

![Computer Use live PiP monitor and protocol-level per-app authorization card in Dark Mode](docs/assets/screenshots/06-computer-use-live-monitor-dark.png)

### 6. Unified Plugin Workbench & Recommended Essentials (Light Mode)
A dedicated **Recommended** shelf puts essential desktop capabilities up front (offline SenseVoice speech-to-text, Computer Use, LibreOffice layout engine, DingTalk, Feishu/Lark, WeCom), unified with standard **Agent Skills** (`SKILL.md`, compatible with `~/.agents`, `~/.codex`, `~/.gemini`, and project folders), local/remote **MCP** servers (with PKCE OAuth), and the curated marketplace.

![Unified Plugin Workbench and Recommended Essentials marketplace](docs/assets/screenshots/04-plugins-workbench-light.png)

### 7. Decoupled Local Storage & Lossless Encrypted Backup / Restore (Light Mode)
User project directories remain strictly independent of app data storage—uninstalling or reinstalling Veloom never touches your project files. Application databases and Loomi memory support configurable external auto-backup directories plus full or single-project lossless `.zip` and password-encrypted AES-256-GCM `.vbackup` export and atomic restore.

![Local storage breakdown and lossless encrypted backup/restore settings](docs/assets/screenshots/08-storage-backup-light.png)

### 8. Project-Level Cron Schedules (Dark Mode)
Run unattended recurring inspections, weekly digests, or archiving jobs on strict Cron schedules across both ACP and direct API channels—backed by explicit permission policies, global concurrency limits, cost tracking, and auditable run history (unattended Computer Use is hard-blocked in schedules).

![Project-level Cron Schedules in Dark Mode](docs/assets/screenshots/05-schedules-dark.png)

---

## Core Loop

```mermaid
flowchart LR
  SENSE["1. Multi-Source Read-Only Ingestion<br/>Local Folders · Office/PDF · Mail · Calendar<br/>Chat · Captures · Plugins/CLIs · Skills · MCP"]
  SYNTH["2. Organize, Synthesize & Connect<br/>Incremental originals → SQLite + FTS5 memory<br/>Correlated by time, thread & 3-tier access"]
  PREP["3. Infer Todos & Pre-Draft Deliverables<br/>Surface progress, risks & action items<br/>Draft proposals, file diffs & reply previews"]
  DELIVER["4. Human Review & Controlled Delivery<br/>Verify content, revision & disclosure scope<br/>Execute via permit() & feed receipts back"]

  SENSE --> SYNTH --> PREP --> DELIVER
  DELIVER -.->|"Receipts & manual edits"| SYNTH
```

---

## Key Capabilities

### 1. Loomi Proactive Assistant & Cross-Source Synthesis (Loom Lite v2)
- **Multi-Source Aggregation, Synthesis & Todo Inference**: Incrementally ingests authorized local folders, Office/PDF files, emails, calendar events, MCP servers, and workspace plugins into local SQLite memory, correlating updates across sources to surface action items, deadline risks, and concrete recommendations.
- **One Matter, One Composite Card with Pre-Drafted Deliverables**: High-signal updates collapse into a composite work card wired directly into the right-pane workbench for inspecting proposals, source evidence, verified file diffs, multi-recipient reply drafts, and versioned revisions with one-line conversational follow-ups.
- **Dedicated Continuous Stream + Global Quick Popup**: Keep proactive updates cleanly separated from project coding/writing chats; summon the floating Loomi window via global shortcut (`⌥Space`) to jot notes, drop files, or hand off tasks, with customizable companion avatars, inline renaming, and optional background persistence.
- **Full Capability Parity with Regular Chat**: Foreground Loomi tasks and project chats share the exact same execution kernel, active workspace/canvas awareness, `@` file mentions, `/` skill completion, warm-keepalive ACP session pool (`loomi-scope:<scope>`), and adaptive range reading (no fixed truncation caps on long documents or > 8 images). All permission prompts appear as inline cards without stealing OS focus.
- **Traceable Memory & Instant History Positioning**: Backed by local `SQLite (WAL + trigram FTS5)` indexing original excerpts, turns, and cards; jump directly to past turns via `⌘K` global search or `⌘F` in-timeline search (keyword, date, work/personal scope, deliverables-only filters, cursor pagination, and jump-back / return-to-latest banners) and correct facts conversationally anytime.
- **Zero-LLM Offline Multi-Format Export**: Export single turns or daily briefs offline to **Markdown (with portable 2x PNG charts)**, **Word (`.docx`)**, and **PDF (isolated offline printing)**—rendering validated saved interactive panel snapshots while stripping private text inputs and unchecked reply drafts, with zero model calls, automatic credential redaction, and anti-reingest tracking.

### 2. Veloom Surface (LoomSurface): Inline Interactive Panels & Offline Sandboxed Apps
- **Declarative Interactive Panels (`veloom-ui`)**: Render native interactive calculators, checklists, live parameter-linked 18-type charts, and 7 structured Loomi suggestion widgets (todo, data table, event, reply draft, confirmation, memory, artifact) inside both Chat and Loomi using Veloom's three-tier token system and Loomi 3-zone card grammar, with streaming outline previews and bidirectional right-workbench sync.
- **Local State Persistence & Safe Parameter References**: Control edits debounce-save locally into SQLite (`surface_states`) without losing state across restarts; shareable changes stage automatically in `SurfaceReferenceBar` (filtering private free-text fields and surfacing overflow notices) and re-verify `canShare` (`local_only` privacy fence) plus work/personal domain boundaries before dispatch.
- **Offline CSP Sandboxed Apps (`veloom-app`)**: Run custom Canvas, visualization, or mini-tool HTML on demand inside an opaque-origin `veloom-app://sandbox/` iframe with strict offline CSP (zero network or local file access), live light/dark theme token sync, and zero-specificity default UI styling. Any `ask` / `copy` / workbench request requires explicit host confirmation and fail-closed permission verification before prefilling a draft.

### 3. Multi-Engine Chat & Everyday Workflow Upgrades (ACP + Direct APIs)
- **Official Native CLIs via ACP**: Auto-discovers installed official CLIs including **Antigravity, Codex, Qwen Code, Kimi Code, GitHub Copilot CLI, and OpenCode** with isolated process-group cleanup. Strictly official interfaces only—no reverse proxies, traffic sniffing, or credential scraping.
- **Direct Model APIs**: First-class support for **DeepSeek (including `deepseek-flash` vision), OpenAI-compatible, and Gemini** endpoints with streaming, single-line collapsible reasoning/tool progress bars, warm-reused MCP session pools, exponential backoff & endpoint circuit breakers, conversation branching/forking, auto-titling, on-demand cross-source memory recall, and multi-currency spend budgets.
- **Selection Quote Follow-Up & Prompt Templates**: Highlight text in completed Chat or Loomi replies to trigger an inline popover for **Quote Follow-Up**, **Create Todo**, or **Save to Loomi** with verified provenance and version checks; manage reusable personal prompt templates with CRUD settings and `/tpl` quick expansion.

### 4. Safe, Visually Monitored Computer Use
- **Standalone Plugin, Zero Core Bloat**: Ships as an optional installable plugin (`veloom.tool.computer-use`, **0 MB** added to the core installer). Automatically reuses an existing `dsh` binary or installs the standalone open-source MIT `@deepseek-ai/dsh` runtime (including pre-signed macOS/Windows native helpers) into an isolated directory—**no DeepSeek Harness desktop app required**. The approval bridge is decoupled from the backend for future AX/UIA engine support.
- **Background-First Accessibility Control**: Prioritizes non-intrusive background Accessibility (macOS) / UIA (Windows) inspection and actions on authorized windows without hijacking foreground focus, falling back to single-window screenshots only when visual grounding is required.
- **Live Picture-in-Picture Monitor & Instant Takeover**: Compact `312 px` floating PiP monitor with multi-window switching, simulated cobalt-blue cursor & dual-ring click ripples, keycap badges, expandable step drawer, drag/resize, and auto-dismissal; *Bring to Front* highlights the target window with a cobalt-blue outer glow, accompanied by a non-focus-stealing top authorization (with live revocation) & emergency-stop bar.
- **Four Hard Safety Guardrails + Native CUA Backoff**: Protocol-level MCP `elicitation/create` per-app approval (`Allow Once` / `Remember for Session` / `Deny`), hard self-approval immunity (never controls Veloom itself), hard blocks on password managers & Apple Passwords, once-only high-risk confirmation for System Settings/payments, `⌘⇧Esc` / `Ctrl+Shift+Esc` global kill switch, hard block in unattended Cron schedules, and 4-layer live probing that automatically yields when an ACP CLI has native Computer Use enabled.

### 5. Local Space, Office Canvas & Detachable Multi-Window Workbench
- **High-Fidelity Multi-Format Editing**: Project file tree, full-text search across formats, dual-mode Markdown editor, interactive MindMaps (`.vmap`), CodeMirror 6 code editor, PDF viewer & editor, and `.docx` / `.xlsx` / `.pptx` preview, targeted diffs, and safe lossless in-place editing (with Zip Bomb archive limits).
- **Chrome-Style Detachable Multi-Window Workbench**: Detach any workbench tab or open Space files straight into independent desktop windows across monitors, drag tabs between windows with dual-mode preview feedback, preserve terminal PTYs, browser sessions, and editor drafts across moves, and route files cleanly via *Back to Space*, *Move to Chat Pane*, and targeted *Send to AI*.
- **Optional Local LibreOffice Engine & Opt-In Starter Showcase**: Connects via plugin to a user-installed official **LibreOffice (`soffice`)** binary for pixel-accurate layout rendering; first-run onboarding and the empty sidebar offer a quiet, strictly opt-in **Try Starter Showcase** entry (never auto-created) to explore multi-format workflows in three minutes.

### 6. Unified Plugin Workbench (Agent Skills · MCP · Official CLIs)
- **Recommended Essentials Shelf**: Highlights high-impact desktop extensions right at the top of the marketplace—**Offline Speech Input (SenseVoice)**, **Computer Use**, **LibreOffice Layout Engine**, **DingTalk (`dws`)**, **Feishu/Lark (`@larksuite/cli`)**, and **WeCom (`@wecom/cli`)**—installable on demand with zero core bloat.
- **Standard Agent Skills**: Discovers and manages `SKILL.md` directories across `~/.agents`, `~/.codex`, `~/.gemini`, symlinks, and project-local folders (explicitly excluding `~/.claude`).
- **Local & Remote MCP + Built-in Connectors**: Supports stdio MCP servers, remote HTTP/SSE MCP with PKCE OAuth authorization windows, a built-in local Workspace MCP server, plus bundled read-only Mail (IMAP/SMTP) and system Calendar connectors. Collection is off by default until explicitly enabled per source.

### 7. Automation & Desktop Foundations
- **Cron Schedules**: Project-scoped recurring automation on ACP or direct API engines with concurrency caps, permission policies, budget metering, and read-only cross-source memory retrieval.
- **Decoupled Storage, Lossless Encrypted Backups & Full Bilingual UI**: Project folders stay completely decoupled from app data (uninstalling Veloom never removes project files); back up databases and memory to any external folder or project directory in redacted `.zip` or password-encrypted AES-256-GCM `.vbackup` format with atomic lossless restore. Ships with 100% bilingual `zh-CN` / `en-US` UI and human-readable localized error guidance.
- **Offline Speech Input & Desktop Essentials**: Persistent microphone buttons across every input with lightweight setup guidance to **Settings → Voice Input** or the Marketplace to install the local offline **`sherpa-onnx`** (Paraformer / SenseVoice) runtime on demand (HTTPS + SHA-256 + symlink-safe extraction, zero audio uploads), light/dark themes, compact sidebar usage popover, and automatic OS network proxy inheritance.

---

## Security Boundaries & Design Restraint

- **Local-First, No Cloud Lock-In**: No cloud accounts, no closed app store, no silent telemetry or data uploads. Credentials are encrypted via Electron `safeStorage` (OS keychain); when Privacy Mode is enabled (default on), `local_only` sources are fenced from external cloud model access (disabling Privacy Mode suspends the fence for trusted private/local endpoints).
- **Zero Silent External Writes**: Sending emails/messages, mutating external services, or writing protected locations requires human review, explicit confirmation, and a single-use cryptographic `permit()`.
- **Least-Privilege Computer Use & Global Kill Switch**: Non-bypassable protocol-level per-app approval, hard isolation from Veloom itself and password managers / Apple Passwords, once-only confirmation for high-risk system settings, `⌘⇧Esc` / `Ctrl+Shift+Esc` instant abort, and strict prohibition in unattended Cron schedules.
- **System Trash Only (Zero Permanent Delete)**: Every user-facing file/folder cleanup routes through OS Trash (`SafeTrash` / `shell.trashItem` / `/usr/bin/trash`), enforced repo-wide by an AST static guardrail.
- **Defense in Depth**: Strict project root containment (`O_NOFOLLOW` + protected file patterns), shell command injection defense, `web_fetch` DNS-rebinding SSRF pinning, and a 100% typed Zod IPC gateway (`IpcContract.ts` + `SecureIpc.ts`).
- **Claude / Anthropic Prohibition Policy**: This repository prohibits reading or crawling by Claude / Anthropic via `CLAUDE.md`, `.claude/settings.json`, and `site/robots.txt`, and hard-blocks Claude CLI, the Anthropic API protocol, Anthropic domains, `claude` / `anthropic/` model invocations, `~/.claude` scanning, and the Claude official plugin marketplace in application code.

---

## FAQ

**What kind of tool is Veloom?**  
Veloom is an open-source, local-first desktop AI Agent workbench. It pulls read-only context from local folders, Office/PDF files, MCP servers, Agent Skills, workspace CLIs (DingTalk/Feishu/WeCom), email, and calendar—then organizes and connects that information in local SQLite, infers action items/todos, and proactively drafts proposals, document diffs, and reply drafts for human review.

**How is Veloom different from chat wrappers, cloud proactive agents, or visual workflow builders?**  
Unlike plain chat UIs, Veloom maintains persistent cross-source local memory and proactively prepares actionable cards before you ask. Unlike visual node builders, you do not have to hand-wire fragile pipelines for every task. Unlike cloud-hosted proactive agents, Veloom keeps all data local in SQLite with `local_only` fences, connects directly to local project folders and CLIs, and supports multiple model vendors neutrally.

**Which AI models and local CLIs does Veloom support?**  
Veloom natively connects to installed official CLIs via ACP (Antigravity, Codex, Qwen Code, Kimi Code, GitHub Copilot CLI, OpenCode) as well as direct model APIs (DeepSeek, OpenAI-compatible endpoints, and Gemini). By project policy, Claude CLI and Anthropic / Claude models are explicitly blocked.

**Does Veloom upload my local folders or emails to a cloud server?**  
No. Veloom runs completely locally with zero vendor cloud accounts. All memory, original evidence slices, and settings remain in local SQLite and your OS keychain. Every ingestion source is opt-in, and sources marked `local_only` are blocked from being sent to external cloud models.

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
│   ├── acp-gateway/              # Unified engine gateway (ACP CLI process pool + DeepSeek/OpenAI-compatible/Gemini APIs)
│   ├── config-store/             # Atomic serialized config, OS keychain codec, Skills/MCP/CLI registry
│   ├── context-loom/             # Lightweight Context Loom kernel (SQLite WAL + FTS5, synthesis, todo inference, prep & delivery)
│   ├── loomer/                   # `@loomer/core` standalone context & privacy redaction core package
│   ├── shared/                   # Shared contracts, IpcContract, ComputerUseTypes, SafeTrash, LLM resilience, redacted logger & I18n
│   ├── ui/                       # React 19 desktop interface, Computer Use live PiP overlay & 3-tier design token system
│   └── workspace-mcp/            # Built-in local Workspace MCP server (canvas drafts & guarded Office tools)
├── plugins/
│   ├── connectors/               # Bundled read-only Mail & Calendar connectors
│   ├── intelligent-ui/           # Built-in Veloom Surface (LoomSurface) interactive panel & sandbox skill guide
│   └── templates/                # Official plugin templates (charts, computeruse, dingtalk, feishu, libreoffice, volcengine, wecom)
├── site/                         # Bilingual GitHub Pages landing site (+ JSON-LD & sitemap)
├── scripts/                      # Build, packaging, iron/arch/visual/supply-chain guardrails, E2E & regression suites
└── docs/                         # Architecture, Loomi & Computer Use specs, frontend conventions, replay spec & roadmap
```

---

## Quick Start

### Prerequisites

- **Node.js `>= 24.0.0`** (required for built-in `node:sqlite`) and `npm`
- **OS**: macOS (primary development and local verification target), Windows, or Linux (all validated in CI)
- At least one inference backend: an installed official CLI (`codex`, `agy`, `opencode`, etc.) or a DeepSeek / OpenAI-compatible / Gemini API key

### Run Locally

```bash
# 1. Clone the repository
git clone https://github.com/BayMaax-0527/Veloom.git
cd Veloom

# 2. Install dependencies
npm install

# 2.1 If npm 11 skipped install scripts and did not download Electron automatically (also checked by npm start)
node node_modules/electron/install.js
# or: npm run electron:install (or allow electron install scripts via allow-scripts / --foreground-scripts)

# 3. (Recommended) Enable local pre-commit guardrails
npm run prepare

# 4. Build backend & frontend and launch Electron (includes Electron binary & Linux sandbox preflight)
npm start
```

> **Linux Source-Launch Sandbox Note**: On Ubuntu 24.04 (`kernel.apparmor_restrict_unprivileged_userns=1`) or Linux hosts restricting unprivileged user namespaces, `node_modules/electron/dist/chrome-sandbox` lacks `setuid` ownership/permissions by default, which causes Chromium to abort on launch. `npm start` automatically detects this and prints exact instructions. **Recommended** (keeps the OS sandbox enabled):
> ```bash
> sudo chown root:root node_modules/electron/dist/chrome-sandbox
> sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
> ```
> For local development troubleshooting only, you may explicitly run `npm start -- --no-sandbox` (disables the Chromium OS sandbox; do not use with untrusted content).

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
npm run test:surface       # Real Electron desktop acceptance for interactive panels, offline sandbox & Loomi search
npm run test:e2e           # Headless Electron E2E on real built bundles (IPC / SQLite / sandbox / 0 CSP violations)
npm run test:ui-flow       # 103 real-app headless Playwright user-flow assertions across 15 suites
npm run visual:baseline    # 34-scene × light/dark (68 captures) overflow, BoundingBox geometry & pixel baseline verification
npm run test:loom-eval     # Context Loom offline recording & history replay evaluation
npm run test:audit         # Full automated regression test suite
npm run bench:scale        # 10,000-message + 2,000-Loom-record SQLite P95 latency & memory benchmark
npm run check:bundle       # Main process & UI bundle size budget gate
```

---

## Project Status

Veloom is now publicly open-sourced under **`Apache-2.0`** at version **`0.2.0-alpha.2`**.

The core Sense → Synthesize → Prepare → Deliver loop, Loomi ↔ Chat capability parity, **Veloom Surface (LoomSurface) inline interactive panels & offline sandboxed apps**, **Phase-1 Desktop Experience Upgrades (FTS5 timeline search, selection quote follow-up, zero-LLM offline Markdown/Word/PDF export, prompt templates)**, standalone Computer Use with live PiP monitoring, full security hardening, and automated quality gates are complete. Pre-release milestones ahead of packaged builds include:
- Upgrading the Computer Use PiP frame source to a native **15 fps live window video stream** (ScreenCaptureKit / WGC, requesting Screen Recording permission strictly during Computer Use plugin setup)
- 30-day real-world holdout replay verification
- Signed and notarized cross-platform installers

See [docs/TODO.md](docs/TODO.md) for the full roadmap and release checklist.

---

## Documentation

> Note: Most in-depth engineering design docs are currently written in Chinese.

- [CONTRIBUTING.md](CONTRIBUTING.md) / [SECURITY.md](SECURITY.md) — Contributor guide & private security disclosure policy
- [CHANGELOG_EN.md](CHANGELOG_EN.md) / [CHANGELOG.md](CHANGELOG.md) — Major releases & core capability changelog (EN / ZH)
- [AGENTS.md](AGENTS.md) — Mandatory engineering iron rules (≤ 950 lines/file, PascalCase without `-`, OS Trash only) & pre-commit gates
- [llms.txt](llms.txt) — Structured project overview for LLM agents and search crawlers
- [docs/architecture.md](docs/architecture.md) — System architecture, module boundaries & defense-in-depth overview
- [docs/LoomProactiveArchitecture.md](docs/LoomProactiveArchitecture.md) — Proactive Loom Lite v2 architecture & SQLite schema
- [docs/LoomMemoryPlan.md](docs/LoomMemoryPlan.md) — Loomi memory reliability, work dependencies, lightweight retrieval & personal skill upgrade plan (implemented)
- [docs/LoomiAgentArchitecture.md](docs/LoomiAgentArchitecture.md) — Shared Loomi/Chat execution & adaptive material reading design
- [docs/LoomiParityAndComputerUse.md](docs/LoomiParityAndComputerUse.md) — Loomi ↔ Chat capability parity, standalone Computer Use plugin & live visual monitoring architecture
- [docs/DesktopExperienceRoadmap.md](docs/DesktopExperienceRoadmap.md) — Desktop experience upgrade roadmap (history search, selection quotes, zero-LLM offline exports & prompt templates)
- [docs/FrontendConventions.md](docs/FrontendConventions.md) — Three-tier design tokens, WCAG AA contrast & CSS rules
- [docs/LoomReplay.md](docs/LoomReplay.md) — Continuous history replay evaluation protocol
- [docs/LoomDesign.md](docs/LoomDesign.md) — Historical Context Loom design evolution & migration notes
- [docs/TODO.md](docs/TODO.md) — Roadmap & release readiness checklist

---

## Contributing

Now that Veloom is open source, bug reports, workflow ideas, plugin suggestions, and pull requests are warmly welcome via [GitHub Issues](https://github.com/BayMaax-0527/Veloom/issues):

1. Read [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) first for mandatory code & architecture rules (≤ 950 lines/file, PascalCase without `-`, OS Trash only).
2. For security vulnerabilities, please follow [SECURITY.md](SECURITY.md) to report privately via GitHub Security Advisories instead of public issues.
3. Branch off `main` and ensure `check:rules`, `check:supply-chain`, `format:check`, `lint`, `typecheck`, `build`, `check:bundle`, and relevant tests pass before opening a PR.
4. Third-party dependencies must remain permissively licensed (enforced automatically by `npm run check:supply-chain`).

---

## License & Copyright

Copyright © 2026 [BayMaax-0527](https://github.com/BayMaax-0527)

Veloom's source code is licensed under the **[Apache License 2.0 (`Apache-2.0`)](LICENSE)**:

- **Permissive Use & Modification**: Individuals and organizations may freely use, modify, and distribute Veloom (including in commercial products), provided you retain copyright notices, a copy of the license, and the [NOTICE](NOTICE) file. External tools, MCP servers, CLIs, and Agent Skills communicating over standard open protocols remain independent.
- **Patents & Trademarks**: Apache-2.0 includes an express patent grant from contributors and does not grant trademark permission for the `Veloom` / `Loomi` names or visual brand assets; please contact [@BayMaax-0527](https://github.com/BayMaax-0527) via GitHub for trademark inquiries.
- **Project Provider Policy**: Repository access rules in [CLAUDE.md](CLAUDE.md) and runtime provider blocks in [BlockedProviders.ts](packages/shared/src/BlockedProviders.ts) remain strictly enforced.
