# Contributing to Veloom / 参与贡献

感谢你对 **Veloom** 的关注与支持！本文档说明本地开发环境搭建、强制工程铁则与 Pull Request 提交规范。

Thank you for your interest in contributing to **Veloom**! This guide covers local setup, mandatory engineering guardrails, and pull request guidelines.

---

## 1. Prerequisites & Local Setup / 环境准备与本地启动

- **Node.js `>= 24.0.0`** (required for built-in `node:sqlite`) and `npm`
- **OS**: macOS, Windows, or Linux

```bash
git clone https://github.com/BayMaax-0527/Veloom.git
cd Veloom
npm install

# If npm 11 skipped Electron's install script:
npm run electron:install

# Recommended: activate local pre-commit guardrail hook
npm run prepare

# Build main process, workers, preload, and UI, then start Electron
npm start
```

---

## 2. Mandatory Engineering Iron Rules / 三大强制工程铁则

Every contributor (human or AI agent) MUST follow [AGENTS.md](AGENTS.md) — enforced automatically by `npm run check:rules`:

1. **Single code file ≤ 950 lines** (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.css`). Split cleanly by domain responsibility before reaching ~850 lines; never use mechanical `*Part2` / `*Refined` / `*Polish` patch layers.
2. **PascalCase code filenames without hyphens (`-`)**. Base names before standard extensions (`.test.ts`, `.d.ts`, `.module.css`) must match `^[A-Z][A-Za-z0-9]*$`.
3. **OS Trash only — zero permanent deletion**. Never use `rm`, `rm -rf`, or `unlink` on user data or local cleanup; product code must route deletions through `SafeTrash` / Electron `shell.trashItem`.

Additional enforced boundaries:
- **Visual Design Tokens**: Use Veloom's three-tier token system (`packages/ui/src/styles/tokens/`), zero raw `#hex` / `rgba()` in component styles, and full light/dark WCAG AA contrast (`≥ 4.5:1`). See [docs/FrontendConventions.md](docs/FrontendConventions.md).
- **100% Bilingual UI (`zh-CN` / `en-US`)**: Never hardcode user-facing CJK strings directly in `packages/ui/src/`; add matching keys to both `packages/shared/src/i18n/zh/` and `packages/shared/src/i18n/en/`.
- **Architecture & IPC Boundaries**: Never call raw `ipcMain.handle`/`on` outside `SecureIpc.ts`; always declare Zod-validated channels in `IpcContract.ts` + `IpcSchemas.ts` and call via `VeloomClient.ts`.
- **Supply Chain & Licensing**: Third-party dependencies must remain permissively licensed (`npm run check:supply-chain`).
- **Project Provider Policy**: Respect `packages/shared/src/BlockedProviders.ts` and root repository access rules.

---

## 3. Verification Checklist Before Opening a PR / 提交前必跑校验

Create a feature branch off the latest `main` branch and run the verification suite before submitting a pull request:

```bash
npm run check:rules        # Iron rules, visual WCAG/tokens, arch boundaries, i18n & docs sync
npm run check:supply-chain # Offline lockfile integrity, license compliance & workflow least-privilege
npm run format:check       # Biome formatting
npm run lint               # Biome static analysis (zero errors)
npm run typecheck          # Full & per-workspace isolated tsconfig checks
npm run build              # Main process, workers, preload & UI production build
npm run check:bundle       # Startup & bundle size budget guard
npm run test:ui            # UI unit & component tests (Vitest + Testing Library)
npm run test:audit         # Full regression test suite
```

For UI layout, Electron runtime, or multi-window changes, also run:

```bash
npm run test:e2e           # Headless Electron E2E (IPC / SQLite / sandbox / 0 CSP violations)
npm run visual:baseline    # Light & dark geometry/overflow visual baseline (34 scenes × 2 themes = 68 captures)
```

---

## 4. Pull Request & Issue Guidelines / PR 与 Issue 建议

- **Keep changes focused**: One coherent feature, fix, or refactor per pull request.
- **Describe intent & verification**: State the problem solved, design trade-offs, and exact commands verified.
- **Screenshots for UI changes**: Include light and dark mode screenshots (and `en-US` when adding or modifying labels).
- **Security vulnerabilities**: Please do **not** open a public issue for security reports — see [SECURITY.md](SECURITY.md).

---

## 5. License / 开源协议

Veloom is licensed under **[Apache-2.0](LICENSE)**. By submitting a contribution, you agree that your work will be licensed under the same `Apache-2.0` license.
