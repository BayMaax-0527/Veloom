import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  closeAnyOpenModal,
  ensureShowcaseProjectOpen,
  runFlow,
  selectProjectInSidebar,
  type FlowCheckResult,
  type UiFlowContext,
} from "./PlaywrightUiHarness.js";

const DETACHED_OMITTED_NAMESPACES =
  "providers projects sessions schedules extensions usage search loom2 loomiPopup quickInbox speech portableRuntime computerUse webSearch".split(
    " "
  );

const DETACHED_PRUNED_METHODS: Readonly<Record<string, readonly string[]>> = {
  workbench: ["restoreLayout", "onForwardedToMainChat"],
  settings:
    "setPreferences setThemeSource getPermissionPolicy setPermissionPolicy clearSessionApprovals pickCliExecutable pickDirectory openDataDir openBackupDir pickBackupDir listBackups inspectBackup exportBackup restoreBackup exportDiagnostics getRuntimeEnvCheck getStorageBreakdown cleanupStorage runAutoBackupNow getBudgetStatus listEgressLedger getUpdaterStatus checkForUpdates downloadUpdate".split(
      " "
    ),
  chat: "send retryFromMessage previewModelRetry retryWithModel rewindFiles createContinuationSession cancel respondPermission respondElicitation".split(
    " "
  ),
  files: "pickExternalPaths pickLocalAttachments inspectLocalPaths resolveDroppedFiles generateOffice".split(
    " "
  ),
  agent:
    "steer queueFollowup editQueued promoteQueued removeQueued clearQueue getQueue listInterrupted resumeInterrupted dismissInterrupted getWorkflowState listSessionStatuses answerQuestion setPlanMode resolvePlanReview resolveActionCard listJobs getJobOutput killJob getTrajectory setTeamMode getTeamBoard getGoal createGoal updateGoal pauseGoal resumeGoal clearGoal".split(
      " "
    ),
};

interface DetachedTelemetry {
  consoleErrors: string[];
  pageErrors: string[];
  failedMediaRequests: Array<{ url: string; status: number }>;
  cspViolations: number;
}

interface SpawnedDetached {
  page: Page;
  windowId: string;
  tracker: DetachedTelemetry;
}

interface HubWindowState {
  windowId: string;
  group: {
    tabs: Array<{ id: string; kind: string; title: string; ptySessionId?: string }>;
    activeTabId: string;
  };
  windows: Array<{ windowId: string; tabCount: number; title: string }>;
}

type RendererVeloom = {
  workbench: Record<string, (...args: unknown[]) => Promise<unknown>>;
  browserBridge: { getState: () => Promise<{ phase: string }>; cancel: () => Promise<{ phase: string }> };
  sessions: {
    create: (p: string, prov: string, t: string, m: "fresh") => Promise<{ id: string }>;
    delete: (id: string) => Promise<unknown>;
  };
  files: {
    createText: (p: string, r: string, c: string) => Promise<unknown>;
    serveHtmlPreview: (p: string, r: string) => Promise<{ url: string }>;
  };
};

const MAIN_PANE_SEL = 'aside.right-pane[data-workbench-window-id="main"]';
const MAIN_STRIP_SEL = `${MAIN_PANE_SEL} [data-testid="workbench-tab-strip"]`;

function attachDetachedTelemetry(detachedPage: Page): DetachedTelemetry {
  const tracker: DetachedTelemetry = {
    consoleErrors: [],
    pageErrors: [],
    failedMediaRequests: [],
    cspViolations: 0,
  };
  detachedPage.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text().slice(0, 320);
    if (text.startsWith("__VL_CSP_VIOLATION__:")) tracker.cspViolations += 1;
    else tracker.consoleErrors.push(text);
  });
  detachedPage.on("pageerror", (err) => {
    tracker.pageErrors.push(
      `${err.message} | ${(err.stack ?? "").split("\n").slice(0, 3).join(" <- ")}`.slice(0, 360)
    );
  });
  detachedPage.on("response", (res) => {
    if (res.status() >= 400)
      tracker.failedMediaRequests.push({ url: res.url().slice(0, 200), status: res.status() });
  });
  return tracker;
}

async function assertDetachedTelemetryClean(
  detachedPage: Page,
  tracker: DetachedTelemetry,
  label: string
): Promise<void> {
  if (!detachedPage.isClosed()) {
    const domCsp = await detachedPage
      .evaluate(() => (window as unknown as { __vlCspCount?: number }).__vlCspCount ?? 0)
      .catch(() => 0);
    tracker.cspViolations = Math.max(tracker.cspViolations, domCsp);
  }
  assert.deepEqual(
    tracker.consoleErrors,
    [],
    `[${label}] Detached console errors: ${tracker.consoleErrors.join(" | ")}`
  );
  assert.deepEqual(
    tracker.pageErrors,
    [],
    `[${label}] Detached page errors: ${tracker.pageErrors.join(" | ")}`
  );
  assert.deepEqual(
    tracker.failedMediaRequests,
    [],
    `[${label}] Detached 4xx/5xx: ${JSON.stringify(tracker.failedMediaRequests)}`
  );
  assert.equal(tracker.cspViolations, 0, `[${label}] Detached CSP violations: ${tracker.cspViolations}`);
}

async function waitForPageClosed(targetPage: Page, timeoutMs = 10_000): Promise<void> {
  if (targetPage.isClosed()) return;
  await new Promise<void>((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`Timed out ${timeoutMs}ms waiting for close`)), timeoutMs);
    targetPage.once("close", () => {
      clearTimeout(timer);
      res();
    });
  });
}

async function waitUntil(check: () => Promise<boolean>, timeoutMs: number, desc: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${desc}`);
}

async function callWorkbench<T>(targetPage: Page, method: string, arg?: unknown): Promise<T> {
  return targetPage.evaluate(
    async ({ m, a }) => {
      const fn = (window as unknown as { veloom: RendererVeloom }).veloom.workbench[m];
      if (typeof fn !== "function") throw new Error(`window.veloom.workbench.${m} missing`);
      return a === undefined ? fn() : fn(a);
    },
    { m: method, a: arg }
  ) as Promise<T>;
}

async function waitForDetachedWindow(
  ctx: UiFlowContext,
  trigger: () => Promise<void>
): Promise<SpawnedDetached> {
  const existing = new Set(ctx.app.windows());
  const nextWin = ctx.app.waitForEvent("window", { predicate: (w) => !existing.has(w), timeout: 15_000 });
  nextWin.catch(() => undefined);

  await trigger();
  const detachedPage = await nextWin;
  detachedPage.setDefaultTimeout(12_000);
  const tracker = attachDetachedTelemetry(detachedPage);
  await detachedPage.waitForLoadState("domcontentloaded", { timeout: 15_000 });

  const shell = detachedPage.locator('[data-testid="detached-workbench-window"]');
  await shell.waitFor({ state: "visible", timeout: 15_000 });
  await detachedPage.evaluate(() => {
    const w = window as unknown as { __vlCspCount?: number; __vlCspInstalled?: boolean };
    if (w.__vlCspInstalled) return;
    w.__vlCspInstalled = true;
    w.__vlCspCount = w.__vlCspCount ?? 0;
    document.addEventListener("securitypolicyviolation", (ev) => {
      w.__vlCspCount = (w.__vlCspCount ?? 0) + 1;
      console.error(`__VL_CSP_VIOLATION__:${ev.violatedDirective || "unknown"}:${ev.blockedURI || ""}`);
    });
  });

  const windowId = (await shell.getAttribute("data-window-id")) ?? "";
  assert.ok(windowId.startsWith("det-"), `Expected det-* windowId, got "${windowId}"`);
  assert.ok(detachedPage.url().includes(`#workbench?windowId=${encodeURIComponent(windowId)}`));
  await detachedPage
    .locator('[data-testid="workbench-tab-strip"] .rp-tab-slot')
    .first()
    .waitFor({ state: "visible", timeout: 10_000 });
  await detachedPage.waitForTimeout(240);
  return { page: detachedPage, windowId, tracker };
}

async function getStripTabIds(targetPage: Page, inMain = false): Promise<string[]> {
  const sel = inMain ? `${MAIN_STRIP_SEL} .rp-tab-slot` : '[data-testid="workbench-tab-strip"] .rp-tab-slot';
  return targetPage
    .locator(sel)
    .evaluateAll((ns) => ns.map((n) => n.getAttribute("data-tab-id") ?? "").filter(Boolean));
}

async function waitMainCollapsed(page: Page, expected: boolean): Promise<void> {
  await waitUntil(
    async () =>
      ((await page
        .locator(MAIN_PANE_SEL)
        .getAttribute("data-collapsed")
        .catch(() => "true")) ===
        "true") ===
      expected,
    8_000,
    expected ? "main right pane collapse" : "main right pane expand"
  );
}

async function expandMainRightPane(page: Page): Promise<void> {
  await closeAnyOpenModal(page);
  if (
    (await page
      .locator(MAIN_PANE_SEL)
      .getAttribute("data-collapsed")
      .catch(() => "true")) === "true"
  ) {
    const btn = page.getByRole("button", { name: /展开右侧栏|Expand right/i }).first();
    await btn.waitFor({ state: "visible", timeout: 8_000 });
    await btn.click();
  }
  await waitMainCollapsed(page, false);
  await page.waitForTimeout(160);
}

async function ensureGuideVisible(targetPage: Page, inMain = false): Promise<void> {
  const scope = targetPage.locator(inMain ? MAIN_PANE_SEL : '[data-testid="detached-workbench-window"]');
  const grid = scope.locator(".rp-guide-grid").first();
  if (await grid.isVisible().catch(() => false)) return;
  const guideTab = scope.locator('.rp-tab-slot[data-tab-id^="guide"] button[role="tab"]').first();
  if (await guideTab.isVisible().catch(() => false)) await guideTab.click();
  else {
    const addBtn = scope.locator("button.rp-add-btn").first();
    await addBtn.waitFor({ state: "visible", timeout: 6_000 });
    await addBtn.click();
  }
  await grid.waitFor({ state: "visible", timeout: 6_000 });
}

async function openGuideToolTab(
  targetPage: Page,
  kind: "files" | "changes" | "terminal",
  inMain = true
): Promise<void> {
  await ensureGuideVisible(targetPage, inMain);
  const scope = targetPage.locator(inMain ? MAIN_PANE_SEL : '[data-testid="detached-workbench-window"]');
  const re =
    kind === "files" ? /本地文件|Local Files/i : kind === "changes" ? /变更|Changes/i : /终端|Terminal/i;
  const tile = scope.locator(".rp-guide-tile").filter({ hasText: re }).first();
  await tile.waitFor({ state: "visible", timeout: 6_000 });
  await tile.click();
  await targetPage.waitForTimeout(240);
}

async function openGuideFilePreview(page: Page, fileName: string): Promise<void> {
  await ensureGuideVisible(page, true);
  const omnibox = page
    .locator(`${MAIN_PANE_SEL} input[placeholder*="网址"], ${MAIN_PANE_SEL} input[placeholder*="URL" i]`)
    .first();
  await omnibox.waitFor({ state: "visible", timeout: 6_000 });
  await omnibox.click();
  await omnibox.fill(fileName);
  const opt = page.locator("#rp-guide-suggest-listbox [role='option']").filter({ hasText: fileName }).first();
  await opt.waitFor({ state: "visible", timeout: 6_000 });
  await opt.click();
  await page.waitForTimeout(480);
}

async function openTabContextMenu(targetPage: Page, tabId: string, inMain = false): Promise<void> {
  const prefix = inMain ? `${MAIN_PANE_SEL} ` : "";
  await targetPage.locator(`${prefix}.rp-tab-slot[data-tab-id="${tabId}"]`).click({ button: "right" });
  await targetPage
    .locator('[data-testid="workbench-tab-context-menu"]')
    .waitFor({ state: "visible", timeout: 5_000 });
}

async function dockDetachedAndAssertClean(spawned: SpawnedDetached, label: string): Promise<void> {
  await assertDetachedTelemetryClean(spawned.page, spawned.tracker, label);
  await spawned.page.locator('[data-testid="detached-dock-to-main-btn"]').click();
  await waitForPageClosed(spawned.page);
  await assertDetachedTelemetryClean(spawned.page, spawned.tracker, `${label}-post-dock`);
}

async function assertDropIndicatorRendered(strip: Locator, expectedIndex: number): Promise<void> {
  const indicator = strip.locator('[data-testid="workbench-drop-indicator"]');
  await indicator.waitFor({ state: "attached", timeout: 5_000 });
  const m = await indicator.evaluate((el) => {
    const before = getComputedStyle(el, "::before");
    return {
      idx: el.getAttribute("data-insert-index"),
      h: el.getBoundingClientRect().height,
      w: before.width,
      bg: before.backgroundColor,
    };
  });
  assert.equal(m.idx, String(expectedIndex), `Expected drop indicator index ${expectedIndex}, got ${m.idx}`);
  assert.ok(
    m.h >= 16 && m.w === "2px" && m.bg !== "rgba(0, 0, 0, 0)",
    `Unexpected indicator style: ${JSON.stringify(m)}`
  );
}

async function closeAllDetachedWindows(ctx: UiFlowContext): Promise<void> {
  for (const win of ctx.app.windows()) {
    if (win === ctx.page || win.isClosed() || !win.url().includes("#workbench")) continue;
    const wid = await win
      .locator('[data-testid="detached-workbench-window"]')
      .getAttribute("data-window-id")
      .catch(() => null);
    if (wid) await callWorkbench(win, "dockWindow", { windowId: wid }).catch(() => {});
    else await win.close().catch(() => {});
    await waitForPageClosed(win, 5_000).catch(() => {});
  }
}

async function resetMainWorkbenchTabs(ctx: UiFlowContext): Promise<void> {
  await closeAllDetachedWindows(ctx);
  await expandMainRightPane(ctx.page);
  const strip = ctx.page.locator(MAIN_STRIP_SEL);
  for (let i = 0; i < 12; i += 1) {
    const closeable = strip.locator(".rp-tab-slot").filter({ has: ctx.page.locator(".rp-tab-close") });
    if ((await closeable.count()) === 0) break;
    const slot = closeable.last();
    await slot.locator('button[role="tab"]').click();
    await slot.locator(".rp-tab-close").click();
    await ctx.page.waitForTimeout(140);
    const discard = ctx.page
      .locator('[role="dialog"], [role="alertdialog"]')
      .getByRole("button", { name: /放弃并关闭|放弃|Discard/i })
      .first();
    if (await discard.isVisible({ timeout: 200 }).catch(() => false)) {
      await discard.click();
      await ctx.page.waitForTimeout(140);
    }
  }
  await expandMainRightPane(ctx.page);
  await waitUntil(
    async () => {
      const s = await callWorkbench<HubWindowState>(ctx.page, "getState", "main");
      return s.windows.length === 1 && s.group.tabs.every((t) => t.kind === "guide");
    },
    6_000,
    "main workbench reset to guide"
  );
}

async function waitForMainHubSync(page: Page, expectedIds: readonly string[]): Promise<void> {
  await waitUntil(
    async () => {
      const s = await callWorkbench<HubWindowState>(page, "getState", "main");
      return expectedIds.every((id) => s.group.tabs.some((t) => t.id === id));
    },
    8_000,
    `main hub sync [${expectedIds.join(", ")}]`
  );
}

async function readXtermText(targetPage: Page): Promise<string> {
  return targetPage.evaluate(() =>
    Array.from(document.querySelectorAll(".vl-xterm-host .xterm-rows > div"))
      .map((el) => el.textContent ?? "")
      .join("\n")
  );
}

async function runTerminalEcho(targetPage: Page, leftPart: string, rightPart: string): Promise<void> {
  const expected = `${leftPart}${rightPart}`;
  await targetPage.locator(".vl-xterm-host").first().click();
  await targetPage.keyboard.type(`echo "${leftPart}"${rightPart}`);
  await targetPage.keyboard.press("Enter");
  await waitUntil(
    async () => (await readXtermText(targetPage)).includes(expected),
    10_000,
    `PTY stdout ${expected}`
  );
}

async function waitForLiveTerminalPty(page: Page): Promise<{ tabId: string; ptySessionId: string }> {
  let found: { tabId: string; ptySessionId: string } | null = null;
  await page.locator(".vl-term-dot.is-live").first().waitFor({ state: "visible", timeout: 12_000 });
  await waitUntil(
    async () => {
      const s = await callWorkbench<HubWindowState>(page, "getState", "main");
      const tab = s.group.tabs.find((t) => t.kind === "terminal" && Boolean(t.ptySessionId));
      if (!tab?.ptySessionId) return false;
      found = { tabId: tab.id, ptySessionId: tab.ptySessionId };
      return true;
    },
    12_000,
    "terminal PTY registration"
  );
  await page.waitForTimeout(360);
  return found!;
}

async function waitForTerminalReplay(
  targetPage: Page,
  tokens: readonly string[],
  desc: string
): Promise<void> {
  await targetPage.locator(".vl-term-dot.is-live").first().waitFor({ state: "visible", timeout: 10_000 });
  await waitUntil(
    async () => {
      const text = await readXtermText(targetPage);
      return tokens.every((tok) => text.includes(tok));
    },
    10_000,
    desc
  );
}

export async function runWorkbenchMultiWindowFlows(ctx: UiFlowContext): Promise<FlowCheckResult[]> {
  const { page } = ctx;
  const results: FlowCheckResult[] = [];
  const pushFlow = async (id: string, title: string, fn: () => Promise<string>) => {
    results.push(
      await runFlow("workbench_multi_window", id, title, ctx, async () => {
        try {
          return await fn();
        } finally {
          await closeAllDetachedWindows(ctx);
        }
      })
    );
  };
  const popOutPane = () =>
    waitForDetachedWindow(ctx, () => page.locator('[data-testid="workbench-popout-pane-btn"]').click());
  const popOutTab = (tabId: string) =>
    waitForDetachedWindow(ctx, async () => {
      await openTabContextMenu(page, tabId, true);
      await page.locator('[data-testid="workbench-tab-menu-popout"]').click();
    });

  const pid = await ensureShowcaseProjectOpen(ctx);
  const sessionTitle = "L2多窗口工作台实测";
  const sid = await page.evaluate(
    async ({ projectId, title }) =>
      (
        await (window as unknown as { veloom: RendererVeloom }).veloom.sessions.create(
          projectId,
          "opencode",
          title,
          "fresh"
        )
      ).id,
    { projectId: pid, title: sessionTitle }
  );

  try {
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
    await closeAnyOpenModal(page);
    await selectProjectInSidebar(page, "云帆科技");
    await page.locator("aside .vl-session-open").filter({ hasText: sessionTitle }).first().click();
    await page.waitForTimeout(450);

    // 95: Detached Window Preload Isolation (negative security assertion)
    await pushFlow(
      "95-workbench-detached-preload-isolation",
      "独立工作台窗口（--veloom-workbench-window）Preload 最小权限负向隔离与 0 CSP 校验",
      async () => {
        await resetMainWorkbenchTabs(ctx);
        await openGuideToolTab(page, "files", true);
        await waitForMainHubSync(page, ["files"]);
        const spawned = await popOutPane();
        const audit = await spawned.page.evaluate(
          async ({ omittedNamespaces, prunedMethods }) => {
            const v = (window as unknown as { veloom?: Record<string, unknown> }).veloom ?? {};
            const req =
              "workbench files git terminal surface browserBridge agent chat settings diagnostics".split(" ");
            const missingRequired = req.filter((ns) => !v[ns] || typeof v[ns] !== "object");
            const leakedMainApis: string[] = [];
            for (const ns of omittedNamespaces) if (v[ns] !== undefined) leakedMainApis.push(ns);
            for (const [ns, methods] of Object.entries(prunedMethods)) {
              const obj = v[ns] as Record<string, unknown> | undefined;
              if (!obj) continue;
              for (const m of methods) if (obj[m] !== undefined) leakedMainApis.push(`${ns}.${m}`);
            }
            const wb = v.workbench as {
              getState: () => Promise<{ windowId: string }>;
              listWindows: () => Promise<unknown[]>;
            };
            const settings = v.settings as { getPreferences: () => Promise<{ theme?: string }> };
            const [state, windows, prefs] = await Promise.all([
              wb.getState(),
              wb.listWindows(),
              settings.getPreferences(),
            ]);
            return {
              missingRequired,
              leakedMainApis,
              hasTerminalAttach: typeof (v.terminal as { attach?: unknown })?.attach === "function",
              stateWindowId: state.windowId,
              windowCount: windows.length,
              hasValidTheme: prefs?.theme === "light" || prefs?.theme === "dark" || prefs?.theme === "system",
            };
          },
          { omittedNamespaces: DETACHED_OMITTED_NAMESPACES, prunedMethods: DETACHED_PRUNED_METHODS }
        );
        assert.deepEqual(
          audit.missingRequired,
          [],
          `Missing namespaces: ${audit.missingRequired.join(", ")}`
        );
        assert.deepEqual(audit.leakedMainApis, [], `Leaked main APIs: ${audit.leakedMainApis.join(", ")}`);
        assert.equal(audit.hasTerminalAttach, true);
        assert.equal(audit.stateWindowId, spawned.windowId);
        assert.equal(audit.windowCount, 2);
        assert.equal(audit.hasValidTheme, true);
        await dockDetachedAndAssertClean(spawned, "95-preload-isolation");
        return `Verified ${DETACHED_OMITTED_NAMESPACES.length} omitted namespaces + pruned methods strictly undefined (leakedMainApis=[]), 0 errors/CSP`;
      }
    );

    // 96: Whole-Pane Pop-Out & Merge Back to Main Window + full-window screenshots
    await pushFlow(
      "96-workbench-pane-popout-and-merge-back",
      "整栏弹出独立工作台窗口、项目胶囊校验、全窗截图与一键合并回主窗口",
      async () => {
        await resetMainWorkbenchTabs(ctx);
        await openGuideFilePreview(page, "00-从这里开始学习.md");
        await openGuideToolTab(page, "files", true);
        await page
          .locator(`${MAIN_PANE_SEL} .rp-tab-slot button[role="tab"]`)
          .filter({ hasText: "00-从这里开始学习.md" })
          .first()
          .click();
        await page.waitForTimeout(500);

        const previewTabId = (await getStripTabIds(page, true)).find((id) => id.startsWith("preview:"));
        assert.ok(previewTabId, "Expected preview tab in main strip");
        await waitForMainHubSync(page, ["files", previewTabId]);
        await page.screenshot({ path: join(ctx.outDir, "workbench-docked.png") });

        const spawned = await popOutPane();
        await waitMainCollapsed(page, true);
        const badgeText = (
          await spawned.page.locator('[data-testid="detached-project-badge"]').innerText()
        ).trim();
        assert.match(badgeText, /云帆科技/);
        const detachedTabs = await getStripTabIds(spawned.page, false);
        assert.ok(detachedTabs.includes("files") && detachedTabs.includes(previewTabId));
        assert.equal(await spawned.page.locator('[data-testid="detached-dock-to-main-btn"]').count(), 1);
        assert.equal(await spawned.page.locator('[data-testid="workbench-dock-main-btn"]').count(), 0);

        await spawned.page.waitForTimeout(500);
        await spawned.page.screenshot({ path: join(ctx.outDir, "workbench-detached.png") });
        await dockDetachedAndAssertClean(spawned, "96-pane-popout");
        await waitMainCollapsed(page, false);

        const mainTabsAfter = await getStripTabIds(page, true);
        assert.ok(mainTabsAfter.includes("files") && mainTabsAfter.includes(previewTabId));
        assert.equal((await callWorkbench<HubWindowState>(page, "getState", "main")).windows.length, 1);
        return `Popped out 2 tabs (badge="${badgeText}"), collapsed main pane, captured docked+detached shots, and merged back cleanly`;
      }
    );

    // 97: Single-Tab Pop-Out via Tab Context Menu & Cross-Window Move
    await pushFlow(
      "97-workbench-single-tab-context-menu-popout-and-move",
      "标签右键菜单单标签弹出、跨窗口移动与合回主窗口自动销毁空副窗",
      async () => {
        await resetMainWorkbenchTabs(ctx);
        await openGuideToolTab(page, "files", true);
        await openGuideToolTab(page, "changes", true);
        await waitForMainHubSync(page, ["files", "changes"]);

        const spawned = await popOutTab("changes");
        await waitUntil(
          async () => {
            const [m, d] = await Promise.all([
              getStripTabIds(page, true),
              getStripTabIds(spawned.page, false),
            ]);
            return (
              m.includes("files") && !m.includes("changes") && d.includes("changes") && !d.includes("files")
            );
          },
          8_000,
          "single-tab pop-out split"
        );
        assert.notEqual(await page.locator(MAIN_PANE_SEL).getAttribute("data-collapsed"), "true");

        await openTabContextMenu(page, "files", true);
        const moveItem = page.locator(`[data-testid="workbench-tab-menu-move-${spawned.windowId}"]`);
        await moveItem.waitFor({ state: "visible", timeout: 5_000 });
        await moveItem.click();
        await waitUntil(
          async () => {
            const d = await getStripTabIds(spawned.page, false);
            return d.includes("changes") && d.includes("files");
          },
          8_000,
          "files moved into detached window"
        );

        await openTabContextMenu(spawned.page, "files", false);
        await spawned.page.locator('[data-testid="workbench-tab-menu-dock-main"]').click();
        await waitUntil(
          async () => {
            const [m, d] = await Promise.all([
              getStripTabIds(page, true),
              getStripTabIds(spawned.page, false),
            ]);
            return m.includes("files") && d.includes("changes") && !d.includes("files");
          },
          8_000,
          "files merged back while changes stays detached"
        );
        await assertDetachedTelemetryClean(spawned.page, spawned.tracker, "97-single-tab-move");

        await openTabContextMenu(spawned.page, "changes", false);
        await spawned.page.locator('[data-testid="workbench-tab-menu-dock-main"]').click();
        await waitForPageClosed(spawned.page);
        await waitUntil(
          async () => {
            const m = await getStripTabIds(page, true);
            return m.includes("files") && m.includes("changes");
          },
          8_000,
          "all tabs returned to main"
        );
        await assertDetachedTelemetryClean(spawned.page, spawned.tracker, "97-single-tab-move-post-close");
        return `Verified single-tab context-menu pop-out, cross-window move -> ${spawned.windowId}, merge-back, and auto-destroy`;
      }
    );

    // 98: Lossless Terminal PTY Across Detach & Dock
    await pushFlow(
      "98-workbench-terminal-pty-lossless-detach-and-dock",
      "终端 PTY 拆出独立窗口与合回主窗口无损重放（128KB 环形缓冲）与双向持续交互",
      async () => {
        await resetMainWorkbenchTabs(ctx);
        await openGuideToolTab(page, "terminal", true);
        const { tabId, ptySessionId } = await waitForLiveTerminalPty(page);
        await runTerminalEcho(page, "VELOOM_MULTIWIN_", "PTY_OK");

        const spawned = await popOutTab(tabId);
        await waitForTerminalReplay(spawned.page, ["VELOOM_MULTIWIN_PTY_OK"], "detached terminal replay");
        const detState = await callWorkbench<HubWindowState>(spawned.page, "getState", spawned.windowId);
        assert.equal(detState.group.tabs.find((t) => t.id === tabId)?.ptySessionId, ptySessionId);

        await runTerminalEcho(spawned.page, "VELOOM_DETACHED_", "ALIVE");
        await dockDetachedAndAssertClean(spawned, "98-terminal-pty");

        await waitForTerminalReplay(
          page,
          ["VELOOM_MULTIWIN_PTY_OK", "VELOOM_DETACHED_ALIVE"],
          "re-docked terminal replay"
        );
        const mainState = await callWorkbench<HubWindowState>(page, "getState", "main");
        assert.equal(mainState.group.tabs.find((t) => t.id === tabId)?.ptySessionId, ptySessionId);
        await runTerminalEcho(page, "VELOOM_REDOCKED_", "OK");
        return `Preserved single PTY (${ptySessionId.slice(0, 8)}) across detach -> live input -> dock -> live input with full replay`;
      }
    );

    // 99: Close Detached Window Defaults to Dock-to-Main
    await pushFlow(
      "99-workbench-detached-close-defaults-to-dock-to-main",
      "关闭独立工作台窗口默认合回主窗口且不丢失终端状态与标签页",
      async () => {
        await resetMainWorkbenchTabs(ctx);
        await openGuideToolTab(page, "files", true);
        await openGuideToolTab(page, "terminal", true);
        const { tabId, ptySessionId } = await waitForLiveTerminalPty(page);
        await runTerminalEcho(page, "VELOOM_CLOSE_DOCK_", "SAFE");

        const spawned = await popOutPane();
        await waitForTerminalReplay(spawned.page, ["VELOOM_CLOSE_DOCK_SAFE"], "detached terminal replay");
        await assertDetachedTelemetryClean(spawned.page, spawned.tracker, "99-close-to-dock");

        await ctx.app.evaluate(({ BrowserWindow }, wid: string) => {
          const target = BrowserWindow.getAllWindows().find(
            (w) => !w.isDestroyed() && w.webContents.getURL().includes(`windowId=${encodeURIComponent(wid)}`)
          );
          if (!target) throw new Error(`Detached BrowserWindow not found for ${wid}`);
          target.close();
        }, spawned.windowId);
        await waitForPageClosed(spawned.page);

        await waitUntil(
          async () => {
            const ids = await getStripTabIds(page, true);
            return (
              (await page.locator(MAIN_PANE_SEL).getAttribute("data-collapsed")) !== "true" &&
              ids.includes("files") &&
              ids.includes(tabId)
            );
          },
          10_000,
          "detached tabs merged back on close"
        );
        await page
          .locator(`${MAIN_PANE_SEL} .rp-tab-slot[data-tab-id="${tabId}"] button[role="tab"]`)
          .click();
        await waitForTerminalReplay(page, ["VELOOM_CLOSE_DOCK_SAFE"], "terminal replay after close-to-dock");

        const mainState = await callWorkbench<HubWindowState>(page, "getState", "main");
        assert.equal(mainState.group.tabs.find((t) => t.id === tabId)?.ptySessionId, ptySessionId);
        assert.equal(mainState.windows.length, 1);
        await assertDetachedTelemetryClean(spawned.page, spawned.tracker, "99-close-to-dock-post-close");
        return `Closing detached window ${spawned.windowId} cleanly docked files + live terminal (${ptySessionId.slice(0, 8)}) back to main`;
      }
    );

    // 100: Detached Window <webview> Hardening (SSRF Loopback Block + Authorized Preview DOM)
    await pushFlow(
      "100-workbench-detached-webview-ssrf-hardening",
      "独立工作台窗口内置浏览器 <webview> SSRF 回环拦截与受控本地预览 DOM 校验",
      async () => {
        await resetMainWorkbenchTabs(ctx);
        let unapprovedLoopbackHits = 0;
        const ssrfServer = createServer((_req, res) => {
          unapprovedLoopbackHits += 1;
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<html><body>DETACHED_SHOULD_BE_BLOCKED</body></html>");
        });
        await new Promise<void>((r) => ssrfServer.listen(0, "127.0.0.1", () => r()));
        const addr = ssrfServer.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const htmlFile = join(ctx.showcaseDir, "待整理文件", "L2-Detached-Browser-Test.html");

        try {
          await openGuideToolTab(page, "files", true);
          await waitForMainHubSync(page, ["files"]);
          const spawned = await popOutPane();

          await ensureGuideVisible(spawned.page, false);
          const omnibox = spawned.page
            .locator('input[placeholder*="网址"], input[placeholder*="URL" i]')
            .first();
          await omnibox.waitFor({ state: "visible", timeout: 6_000 });
          await omnibox.fill(`http://127.0.0.1:${port}/detached-ssrf-probe`);
          await omnibox.press("Enter");

          const webview = spawned.page.locator("webview").first();
          await webview.waitFor({ state: "attached", timeout: 10_000 });
          await spawned.page.waitForTimeout(900);
          assert.equal(
            unapprovedLoopbackHits,
            0,
            `Detached <webview> failed SSRF block (hits=${unapprovedLoopbackHits})`
          );
          const partition = await webview.getAttribute("partition");
          assert.equal(partition, "persist:veloom-browser");

          const previewUrl = await spawned.page.evaluate(
            async ({ root, abs }) => {
              const { files } = (window as unknown as { veloom: RendererVeloom }).veloom;
              const doc =
                "<!doctype html><html><head><title>Detached Preview</title></head><body><input id='note' value='' /><button id='apply' onclick='document.getElementById(\"out\").textContent=\"OK:\"+document.getElementById(\"note\").value'>Apply</button><div id='out'>IDLE</div></body></html>";
              await files.createText(abs, root, doc);
              return (await files.serveHtmlPreview(abs, root)).url;
            },
            { root: ctx.showcaseDir, abs: htmlFile }
          );
          const addrInput = spawned.page.locator(".rb-address-input").first();
          await addrInput.waitFor({ state: "visible", timeout: 5_000 });
          await addrInput.fill(previewUrl);
          await addrInput.press("Enter");
          await spawned.page.waitForTimeout(1200);

          const domOutput = await spawned.page.evaluate(async () => {
            const wv = document.querySelector("webview") as
              | (HTMLElement & { executeJavaScript?: (c: string) => Promise<unknown> })
              | null;
            if (!wv?.executeJavaScript) return "";
            const res = await wv
              .executeJavaScript(
                '(() => { const i = document.getElementById("note"); const b = document.getElementById("apply"); if (!i || !b) return "MISSING"; i.value = "DETACHED-VERIFIED"; b.click(); return document.getElementById("out")?.textContent || ""; })()'
              )
              .catch(() => "");
            return String(res ?? "");
          });
          assert.equal(
            domOutput,
            "OK:DETACHED-VERIFIED",
            `Detached <webview> DOM click failed: "${domOutput}"`
          );

          await dockDetachedAndAssertClean(spawned, "100-detached-webview");
          return `Verified detached <webview> SSRF block (0 hits, partition=${partition}), preview DOM ("${domOutput}"), 0 CSP`;
        } finally {
          await moveToSystemTrash(htmlFile).catch(() => {});
          ssrfServer.close();
        }
      }
    );

    // 101: Pointer Tab Reorder, Cross-Window Drop Indicator & BrowserBridge IPC Guard Check
    await pushFlow(
      "101-workbench-pointer-reorder-drop-indicator-and-bridge-guard",
      "标签栏水平拖拽排序（<=28px）、跨窗插入指示线渲染与 BrowserBridge 守卫校验",
      async () => {
        await resetMainWorkbenchTabs(ctx);
        await openGuideToolTab(page, "files", true);
        await openGuideToolTab(page, "changes", true);
        await waitForMainHubSync(page, ["files", "changes"]);
        assert.deepEqual(await getStripTabIds(page, true), ["files", "changes"]);

        // Part A: Local horizontal Pointer reorder (|dy| <= 28px) in main tab strip
        const mainStrip = page.locator(MAIN_STRIP_SEL);
        const boxFirst = await page
          .locator(`${MAIN_PANE_SEL} .rp-tab-slot[data-tab-id="files"]`)
          .boundingBox();
        const boxSecond = await page
          .locator(`${MAIN_PANE_SEL} .rp-tab-slot[data-tab-id="changes"]`)
          .boundingBox();
        assert.ok(boxFirst && boxSecond, "Tab slots missing bounding boxes");

        await page.mouse.move(boxFirst.x + boxFirst.width / 2, boxFirst.y + boxFirst.height / 2);
        await page.mouse.down();
        await page.mouse.move(boxSecond.x + boxSecond.width - 4, boxFirst.y + boxFirst.height / 2, {
          steps: 10,
        });
        await assertDropIndicatorRendered(mainStrip, 2);
        await page.mouse.up();
        await page.waitForTimeout(220);
        assert.deepEqual(await getStripTabIds(page, true), ["changes", "files"]);

        // Part B: Cross-window drag session -> dropTarget indicator + cancel + commit merge
        const spawned = await popOutTab("changes");
        const mainBounds = await ctx.app.evaluate(({ BrowserWindow }) => {
          const w = BrowserWindow.getAllWindows().find((win) => {
            if (win.isDestroyed()) return false;
            const url = win.webContents.getURL();
            return !url.includes("#workbench") && !url.includes("#loomi") && !url.startsWith("data:");
          });
          if (!w) throw new Error("Main BrowserWindow not found");
          return w.getContentBounds();
        });
        await callWorkbench(spawned.page, "moveWindow", {
          windowId: spawned.windowId,
          x: mainBounds.x + 12,
          y: mainBounds.y + 120,
          width: 460,
          height: 520,
        });
        await waitUntil(
          async () => (await getStripTabIds(page, true)).length === 1,
          6_000,
          "main stripped to 1 tab"
        );
        await page.waitForTimeout(180);

        const mainFirstBox = await page.locator(`${MAIN_PANE_SEL} .rp-tab-slot`).first().boundingBox();
        assert.ok(mainFirstBox, "Main first tab slot missing bounding box");
        const targetPoint = {
          x: Math.round(mainBounds.x + mainFirstBox.x + 6),
          y: Math.round(mainBounds.y + mainFirstBox.y + mainFirstBox.height / 2),
        };
        const dragReq = {
          sourceWindowId: spawned.windowId,
          mode: "tab",
          tabIds: ["changes"],
          label: "Changes",
          cursorScreenPoint: targetPoint,
        };
        const startRes = await callWorkbench<{
          ok: boolean;
          dropTarget?: { targetWindowId: string | null; mode: string; insertIndex?: number };
        }>(spawned.page, "dragStart", dragReq);
        assert.equal(startRes.ok, true);
        assert.equal(startRes.dropTarget?.targetWindowId, "main");
        assert.equal(startRes.dropTarget?.mode, "tabstrip");
        await waitUntil(
          async () => (await mainStrip.getAttribute("data-drop-active")) === "true",
          5_000,
          "data-drop-active=true"
        );
        await assertDropIndicatorRendered(mainStrip, 0);

        await callWorkbench(spawned.page, "dragEnd", { sourceWindowId: spawned.windowId, cancelled: true });
        await mainStrip
          .locator('[data-testid="workbench-drop-indicator"]')
          .waitFor({ state: "detached", timeout: 5_000 });

        // Part C: Verify BrowserBridge IPC state & cancel parity on main + detached windows
        const [mainBridge, detBridge, detCancel] = await Promise.all([
          page.evaluate(() =>
            (window as unknown as { veloom: RendererVeloom }).veloom.browserBridge.getState()
          ),
          spawned.page.evaluate(() =>
            (window as unknown as { veloom: RendererVeloom }).veloom.browserBridge.getState()
          ),
          spawned.page.evaluate(() =>
            (window as unknown as { veloom: RendererVeloom }).veloom.browserBridge.cancel()
          ),
        ]);
        assert.equal(mainBridge.phase, "idle");
        assert.equal(detBridge.phase, "idle");
        assert.equal(detCancel.phase, "idle");
        await assertDetachedTelemetryClean(spawned.page, spawned.tracker, "101-drag-and-bridge");

        // Commit cross-window drop at index 0 (dragEnd synchronously auto-destroys emptied detached window)
        await callWorkbench(spawned.page, "dragStart", dragReq);
        await spawned.page
          .evaluate(
            ({ wid, cursor }) => {
              const wb = (window as unknown as { veloom: RendererVeloom }).veloom.workbench;
              void wb
                .dragEnd({ sourceWindowId: wid, cancelled: false, cursorScreenPoint: cursor })
                .catch(() => {});
            },
            { wid: spawned.windowId, cursor: targetPoint }
          )
          .catch(() => {});
        await waitForPageClosed(spawned.page);
        await waitUntil(
          async () => {
            const ids = await getStripTabIds(page, true);
            return ids[0] === "changes" && ids.includes("files");
          },
          8_000,
          "changes inserted at index 0 in main"
        );
        assert.equal((await callWorkbench<HubWindowState>(page, "getState", "main")).windows.length, 1);
        await assertDetachedTelemetryClean(spawned.page, spawned.tracker, "101-drag-and-bridge-post-drop");

        return "Verified local pointer reorder (files <-> changes), cross-window dropTarget indicator (idx=0) cancel+commit merge, and BrowserBridge IPC parity";
      }
    );
  } finally {
    await closeAllDetachedWindows(ctx);
    await page
      .evaluate(
        (id: string) =>
          (window as unknown as { veloom: RendererVeloom }).veloom.sessions.delete(id).catch(() => {}),
        sid
      )
      .catch(() => {});
  }

  return results;
}
