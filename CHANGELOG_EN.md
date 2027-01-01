# Changelog

[简体中文](CHANGELOG.md) · **English**

This file documents major releases and core capability milestones of **Veloom** (focused on product capabilities and architectural evolution, excluding minor color tweaks, button placements, or trivial styling adjustments).

---

## [Unreleased] - 2027-01-01

> Milestone Theme: **Apache-2.0 Relicense, `@loomer/core` Extraction, Core-Loop Deepening (`VEL-DEEP-01..06`), Office Foundations (`VEL-OFFICE-*`), Full-Repo Audit Waves 1–8, Detachable Multi-Window Workbench & Encrypted Backup**

### 0. 2026-12-30 – 2027-01-01 Major Milestones
- **Apache-2.0 Relicense & `@loomer/core` Extraction**: Migrated repository licensing (including landing site JSON-LD and docs-sync enforcement) to `Apache-2.0`; extracted `@loomer/core` into `packages/loomer/` with clean-room standalone tests.
- **Core-Loop Deepening (`VEL-DEEP-01` – `VEL-DEEP-06`)**: Shipped global/Loomi Privacy Mode toggle with reversible PII shielding, post-send follow-up tracking & writing style cards, explicit audio/video transcript ingestion, proactive pre-meeting Surface briefings & memory list, in-app image zoom/annotation/pre-send pixel-burned redaction (with disk-path detachment), and periodic Office **Replication Mode** (`veloom_document_render`, `/replicate` & `/replay`, and reconciliation sign-off).
- **Office Foundations Waves 1–6 (`VEL-OFFICE-*`)**: Landed rich dual-channel clipboard copy & chat table TSV/`.xlsx` export, unified scoped-reference chips across previewers, `.xls`/`.heic`/`.zip` intake support (standalone `.eml` preview retired in favor of the built-in Mail connector), Office pending-revision diffing integrated into `RightChangesTab`, and zero-Token Space multi-select PDF merge / clean `.zip` packing.
- **Full-Repo Audit Hardening (Waves 1–8)**: Completed multi-wave hardening across security, packaging, guard scripts, honest per-platform sandbox docs, visual baseline expansion (34 scenes × 2 themes = 68 captures), starter showcase fixes, and bilingual docs truthfulness.

### 1. Chrome-Style Detachable Multi-Window Workbench & Space Integration
- **Single-Tab / Whole-Pane Tear-Out & Cross-Window Merge**: Introduced main-process `WorkbenchWindowHub` managing the main right pane alongside independent workbench windows with a clean single-row tab strip (adapting to macOS traffic lights), dual-mode pointer drag previews (thumbnail outside strips ↔ compact insertion tab inside strips), and lossless preservation of terminal PTYs, browser views, and editor drafts.
- **Clear Space ↔ Chat Routing**: Open Space files directly in detached windows (with live *In Window* status badges that focus the existing window on repeat click); added explicit *Back to Space* vs. *Move to Chat Pane ▾* routing, a targeted bottom-left *Send to AI* session selector, and fail-closed project/session window pinning.

### 2. Decoupled Local Storage & AES-256-GCM Lossless Backup / Restore
- **Project Folders Strictly Decoupled from App Data**: User project folders are never affected by app uninstall or reset. Added visual storage breakdown, configurable external auto-backup directories (or saving into the active project), and full/single-project lossless `.zip` & password-encrypted AES-256-GCM `.vbackup` atomic restore—backed by quiesced backup concurrency guards and zip-bomb archive caps.

### 3. First-Run Polish, Human-Readable Errors & Release-Readiness Hardening
- **Opt-In Starter Showcase & Bilingual Error Translation**: Added a quiet, strictly user-clicked **Try Starter Showcase** entry in Onboarding Step 2 and the empty sidebar (never auto-created), plus comprehensive bilingual error translation mapping `EACCES`, `ENOENT`, `SQLITE_BUSY`, HTTP `401`/`429`, and network errors into actionable guidance.
- **Architecture, Startup Bundle & OSS Polish**: Burned down 631 cross-package relative imports and 81 raw `window.veloom` calls to 0 (ratcheted permanently), split 16 oversized production files and 7 test files (0 runtime cycles, 0 A11y warnings), evicted 688 KB of MDXEditor/Lexical from initial startup chunks, expanded the visual geometry baseline to 52 captures (including `en-US`), and added `CONTRIBUTING.md`, `SECURITY.md`, and GitHub issue/PR templates.

### 4. Infrastructure Overhaul (Phases 1–4), Live Steer & Office / PDF Workbench
- **Execution Core, 3-Platform Command Isolation & Live Steer**: Landed streaming retry/circuit-breaker resilience, file checkpoints & rewind, per-platform command execution isolation (macOS Seatbelt filesystem isolation; Linux Bubblewrap when `bwrap` + unprivileged userns are available, otherwise degrading to env scrubbing + process-group teardown with fail-closed only when portable Python requests network isolation; Windows Job Object process-tree teardown + env scrubbing, with ConPTY strictly for interactive terminal PTYs), prompt-injection taint tracking & PII shielding, local FTS5 material catalog, artifact lineage, cross-model handoff/failover, and separated mid-turn Live Steer + follow-up Queue across Direct API and ACP.
- **PDF & PPT Workbench Upgrade**: Upgraded PDF thumbnails to lazy PDF.js page rendering with dual `TextLayer` highlight/box selection, cross-page annotations, and live watermark opacity; upgraded PPT to real 16:9 draggable thumbnails and in-canvas WYSIWYG editing, unifying all formats on `EditorToolStrip` and `CanvasPageDock`.

---

## [v0.2.0-alpha.2] - 2026-12-26

> Milestone Theme: **Lightweight In-Place Office Editing, Settings Regrouping & Full-Repo Cross-Platform Hardening**

### 1. Lossless Lightweight In-Place Office Editing (Excel / Word / PPT)
- **Excel (`.xlsx`)**: Added double-click inline cell editing, sheet add/rename/delete, and row/column insertion & deletion with lossless OOXML write-back preserving formulas and >15-digit numeric precision.
- **Word (`.docx`)**: Added inline paragraph editing plus paragraph insertion and deletion while preserving original styling, comments, tracked changes, and headers/footers.
- **PowerPoint (`.pptx`)**: Added inline text-block editing in outline mode plus slide add, duplicate, reorder, and delete while preserving layouts, decorative shapes, and embedded charts.

### 2. Settings Architecture Regrouping & OS Proxy Adoption
- **4-Group, 13-Section Settings Layout**: Reorganized Settings into 4 clear groups with Loomi promoted to its own dedicated section group; removed built-in manual proxy configuration in favor of dynamic OS system proxy detection across Windows, macOS, and Linux.

### 3. Cross-Platform Parity, Sandbox Security & Runtime Hardening
- **Windows / macOS / Linux Parity**: Unified cross-platform path normalization across desktop and UI, added Windows process-tree teardown and shell-free launchers, harmonized local media/CLI tool resolution, and standardized CJK IME composition guards across inputs and modals.
- **Full-Repo Security & Stability**: Hardened offline HTML / Surface / sandboxed PDF printing and `veloom-media://` icon proxying, sealed `Plan Mode` read-only boundaries, strengthened approval provenance and sensitive draft scrubbing, optimized SQLite scale indexing, and achieved full light/dark WCAG AA contrast and WAI-ARIA compliance.

---

## [v0.2.0-alpha.1] - 2026-12-25

> Milestone Theme: **Native Agent Execution Core, Five Foundational Capabilities & Unified Document Workbench**

### 1. Native Agent Execution Core & Multi-Agent Collaboration
- **Native Execution Scheduling & Crash Recovery**: Rebuilt the core execution kernel with busy-turn steering and follow-up queuing (`TurnInbox`), parallel tool batch scheduling (`ToolBatchScheduler`), execution guardrails, and automatic SQLite v7 crash recovery.
- **Native Structured Workflows**: Built-in task progress tracking (`todo`), interactive decision prompts (`ask_user`), actionable follow-up cards (`action_card`), deliverable presentation cards (`present_files`), and a native `Plan Mode` review flow.
- **Multi-Agent & Cross-Session Collaboration**: Added concurrent subagent delegation (Subagents), a multi-agent task dependency board (DAG), `@` session references with cross-session task dispatch and result collection, and continuous goal execution via `/goal`.
- **Sidechat & Execution Review**: Introduced independent Sidechat (`/side` and right-pane quick entry), a background job queue, execution trajectory inspection & metrics (Trajectory), and on-demand MCP tool loading.

### 2. Five Foundational Capabilities
- **Interactive HTML Preview & Export**: Supports running HTML apps inside a production-hardened offline CSP sandbox, inline interactive HTML stages in chat (with dynamic zoom and two-axis scrolling), and exporting HTML to PDF / PNG.
- **Bidirectional PDF Editing Workbench**: Added native `veloom_read_pdf` / `veloom_edit_pdf` tools and an interactive editor panel supporting page reordering, rotation, deletion, extraction, and merging, highlights & annotations, AcroForm filling, watermarks, headers/footers, and source-quote highlight navigation.
- **High-Accuracy Offline Speech Transcription & Document Dictation**: Upgraded the offline speech engine to `sherpa-onnx` (two fully local tiers: high-accuracy bilingual Paraformer and lightweight multilingual SenseVoice, with China mirror acceleration and SHA-256 verification). Added live voice dictation in Markdown edit mode, automatically saving `.assets` audio recordings with timestamped jump-to-play and line-by-line highlight tracking.
- **Portable Local Python Data Runtime**: Supports one-click on-demand installation of an isolated `uv` + Python 3.12 environment, paired with the new `veloom_run_python` tool for local data processing and script execution.
- **Built-In Right-Pane Browser Bridge (CDP)**: Enables bidirectional interaction between AI agents and the built-in right-pane browser, featuring compact page snapshots, tiered approval for high-risk actions, human takeover for login/verification, isolated session partitions, and automatic routing of downloads into the workspace inbox.

### 3. Document Workbench Collaboration & Architecture Consolidation
- **Cross-Format Selection to AI**: Unified selection-to-context capture across Excel (drag ranges, full rows/columns, select all), MindMaps (single, multi, and marquee node selection), Word (text highlights), PDF (region selection), and Markdown / code—routed through a single **Send to AI** action.
- **Unified Canvas Zoom Controls**: Standardized zoom in, zoom out, `100%` reset, fit-to-canvas, and collapsible control bar actions across PPT (layout / outline / PDF layout), image / SVG, HTML, and PDF preview canvases.
- **Legacy Architecture Consolidation**: Removed legacy Context Loom v1, the standalone Todo center, and the redundant right-pane content catalog now fully superseded by Loomi, unifying capability boundaries between Space and Loomi.

---

## [v0.1.0-alpha.2] - 2026-12-23

> Milestone Theme: **Veloom Surface, Workspace Connectors & Full Bilingual Support**

### 1. Veloom Surface Interactive Panels & Offline Apps
- **Inline Interactive Canvas in Chat & Loomi**: Renders declarative interactive panels and isolated offline apps (Surface) directly inside Chat and Loomi, automatically referencing active panel parameters for streaming previews and multi-turn follow-ups.

### 2. Web Search & Multi-Model Branching Retry
- **Native Web Search & Citations**: Built-in multi-engine web search protocol with an SSRF-hardened transport layer, per-chat search toggles, inline source citations, and explicit network authorization for scheduled jobs.
- **Model-Switching Branch Retry**: Retry any response in place or on a new branch using a different model, with bidirectional navigation between source and branch sessions; unified conversation continuity, task authorization, and web-access approval policies.

### 3. External Desktop Connectors & Controlled Delivery
- **Mail Connector**: Supports Gmail and Microsoft 365 OAuth 2.0 PKCE authentication with token rotation, explicit Cc fields, and validated workspace file attachments.
- **Calendar Connector**: Supports native macOS EventKit calendar binding, guarded event creation, and standard `.ics` (RFC 5545) export.
- **Team Chat Connectors**: Supports multi-group discovery and isolated sync for Feishu/Lark and WeCom, guarded group message delivery, and Feishu task creation.

### 4. Global Productivity Tools, Space Inbox & Bilingual System
- **External Selection Capture**: Captures selected text from external apps via macOS Accessibility and sends it directly into Chat or Loomi with a single shortcut.
- **Prompt Templates & Offline Exports**: Added `/tpl` prompt template management and expansion, inline quote follow-ups, Loomi FTS5 full-text search with timeline jumping, and zero-LLM offline export (Markdown, Word, PDF, and daily briefs).
- **Space Inbox & Organizer**: Redesigned Space into a folder inbox paired with a right-pane smart organizer; added the official Exa Remote MCP server to the marketplace; added the OpenCode Go preset; and enforced the repo-wide Claude / Anthropic protocol and directory-scan prohibition policy.
- **100% Bilingual Support (`zh-CN` / `en-US`)**: Achieved complete Chinese and English coverage across the UI and desktop runtime messages.

---

## [v0.1.0-alpha.1] - 2026-12-18

> Milestone Theme: **Initial Public Baseline**

- Established the vendor-neutral, open-source, local-first desktop AI Agent workbench core architecture: proactive personal assistant Loomi, multi-engine deep chat (ACP CLIs + Direct APIs), local multi-format document & MindMap canvas, guarded Computer Use desktop automation, unified Plugin / MCP / Skills workbench, and project-level Cron schedules.
