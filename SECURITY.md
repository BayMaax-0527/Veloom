# Security Policy / 安全策略

Veloom is a **local-first desktop AI Agent workbench** with access to local project folders, credentials, external tools, and optional desktop automation. We take security boundaries seriously and appreciate responsible disclosure.

---

## Supported Versions / 支持版本

| Version | Supported |
| :--- | :--- |
| `main` / latest `0.2.x` pre-release | Yes |
| Older pre-release snapshots | No (please upgrade to latest) |

---

## Reporting a Vulnerability / 漏洞上报方式

**Please do NOT report security vulnerabilities via public GitHub Issues or Pull Requests.**

Instead, please report them privately using **[GitHub Security Advisories](https://github.com/BayMaax-0527/Veloom/security/advisories/new)** on this repository.

To help us reproduce and fix the issue quickly, please include:
1. Affected version / commit hash and OS (`macOS`, `Windows`, or `Linux`).
2. Clear reproduction steps or a minimal proof of concept.
3. Security boundary impacted (e.g., IPC trust gate, sandbox escape, SSRF, path traversal, credential leak, or Computer Use approval bypass).
4. Suggested mitigation if you have one.

We aim to acknowledge private reports within **72 hours** and coordinate remediation before public disclosure.

---

## Veloom Local-First Security Model / 本地优先安全边界

Veloom enforces defense-in-depth across the following trust boundaries (audited by automated gates in `npm run check:rules`, `npm run check:supply-chain`, `npm run test:e2e`, and `npm run test:audit`):

- **IPC Trust & Schema Validation (`SecureIpc.ts` + `IpcContract.ts` + `IpcSchemas.ts`)**: Every renderer-to-main IPC channel enforces explicit sender frame trust (`main-only`, `loomi-only`, `main-or-loomi`, `workbench-only`, `main-or-workbench`, or `all-windows`) and Zod runtime schema validation.
- **Project Root Containment & OS Trash Only**: Workspace file tools validate real paths (`O_NOFOLLOW` / symlink escape protection), enforce protected-file rules, and route all user deletions to OS Trash (`SafeTrash` / `shell.trashItem`).
- **OS Execution Sandbox**: Per-platform enforcement boundaries:
  - **macOS**: Seatbelt (`sandbox-exec`) filesystem isolation (+ network isolation for the portable Python runtime).
  - **Linux**: Bubblewrap (`bwrap`) when installed and unprivileged user namespaces are available, degrading to environment scrubbing + process-group teardown otherwise (fail-closed only when `requireNetworkIsolation` is requested by the portable Python runtime).
  - **Windows**: Job Object (`KILL_ON_JOB_CLOSE`) for reliable process-tree teardown + environment scrubbing (no OS-level filesystem/network sandbox yet; ConPTY is used solely for interactive terminal PTY support).
- **Credential & Privacy Isolation**: Secrets are encrypted with OS keychain (`safeStorage`) and never written to plain-text logs or standard `.zip` backups; encrypted `.vbackup` archives use AES-256-GCM + scrypt. Whenever **Privacy Mode** is enabled (default `true` in Settings → Chat & Models), `local_only` blocking and reversible PII shielding (`ReversiblePiiShield`) are enforced; disabling Privacy Mode intentionally suspends the `local_only` fence and PII shielding for users operating exclusively on trusted private/local endpoints.
- **Read-Only Default & Single-Use Delivery Permits**: External writes, emails, and team chat messages require explicit human review and a single-use cryptographic `permit()`.
- **Offline CSP Sandboxes & SSRF Pinning**: `veloom-app://sandbox/` HTML apps run in opaque-origin offline CSP iframes (zero network/file access); outbound fetches enforce DNS/IP first-hop SSRF pinning.
- **Computer Use Guardrails**: Protocol-level per-app approval (`elicitation/create`), hard isolation from Veloom itself and password managers / Apple Passwords, hard block in unattended Cron schedules, and `⌘⇧Esc` / `Ctrl+Shift+Esc` instant kill switch.
- **Zero Telemetry**: Veloom has no cloud backend, no vendor account lock-in, and collects zero usage telemetry.

---

## Out of Scope / 非安全漏洞范围

- Actions explicitly confirmed by the user through an approval dialog or native OS permission prompt.
- Behavior of third-party MCP servers, CLIs, or model providers explicitly installed and configured by the user.
- Running the application with `--no-sandbox` explicitly passed for local debugging.
