# Changelog

[简体中文](CHANGELOG.md) · **English**

This file documents major releases and core capability milestones of **Veloom** (focused on product capabilities and architectural evolution, excluding minor color tweaks, button placements, or trivial styling adjustments).

---

## [Unreleased] - 2026-12-26

> Milestone Theme: **4-Phase Infrastructure Overhaul, Live Mid-Turn Steering & PDF / PPT Workbench Upgrade**

### 1. Deep Infrastructure Overhaul (Phases 1–4)
- **Execution Core, Context & Light-Coding Loop**: Added streaming retry/circuit-breaker resilience, MCP tool-catalog caching with on-demand connection, smart context compaction & output windowing, a closed-loop light-coding toolset (edit / search / Git / diff), and unified task identity with crash recovery.
- **File Checkpoints & 3-Platform OS Sandbox**: Introduced file-level snapshot/rewind checkpoints, native cross-platform sandboxing (macOS Seatbelt / Linux Bubblewrap / Windows Job Object + ConPTY) with clean process-tree teardown, SQLite WAL hot-backup hydration, and automated storage retention hygiene.
- **Zero-Trust Security, Local FTS5 Catalog & Artifact Lineage**: Implemented prompt-injection taint tracking and outbound PII redaction shielding, a cloud-safe local FTS5 material catalog, and end-to-end version & source lineage from source materials to generated artifacts.
- **Seamless Cross-Model Continuity, Desktop Platform & Windows Parity**: Added mid-conversation cross-provider handoff and automatic model failover routing, desktop auto-updater & `veloom://` deep links, `veloom` CLI parity, and Windows global selection & UX parity.

### 2. Live Mid-Turn Steering & Separate Queue
- **Live Steer Across Direct API & ACP**: Separated real-time mid-turn steering from queued follow-up messages across both Direct API and ACP runtimes, letting users redirect active long-running turns without cancelling work in progress.

### 3. Office & PDF Document Workbench Upgrade
- **Enhanced PDF Viewing & Editing**: Upgraded the thumbnail rail to lazy-rendered real PDF.js page previews with rotation scaling and unapplied-change exit protection; added continuous scroll / single-page reading, dual native `TextLayer` selection/copy and translucent box selection modes, an annotations review drawer with inline note editing, live watermark opacity control, keyboard/wheel navigation, and mutually exclusive narrow-pane overlay drawers.
- **Real 16:9 PPT Thumbnails & In-Canvas WYSIWYG Editing**: Replaced text-card thumbnails with live scaled 16:9 slide canvases (with drag-and-drop reordering); upgraded PPT editing to in-canvas WYSIWYG preserving original themes, layouts, images, and tables with one-click Canvas/Outline switching, plus a dedicated non-overlapping bottom speaker-notes rail, keyboard navigation, and Focus presentation mode.
- **Unified Cross-Format Editing Architecture**: Aligned Word, Excel, PPT, and PDF on Markdown's centered `EditorToolStrip`, nearby selection floating bar, and floating bottom `CanvasPageDock`.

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
