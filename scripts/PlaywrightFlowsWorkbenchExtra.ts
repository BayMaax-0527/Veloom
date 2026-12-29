import assert from "node:assert/strict";
import { join } from "node:path";
import type { Page } from "playwright-core";
import {
  clickSidebarNav,
  closeAnyOpenModal,
  ensureShowcaseProjectOpen,
  exitSpaceFileEditor,
  getHorizontalOverflowPx,
  openSpaceFile,
  returnToSpaceRoot,
  runFlow,
  selectProjectInSidebar,
  type FlowCheckResult,
  type UiFlowContext,
} from "./PlaywrightUiHarness.js";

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

interface HubWindowSummary {
  windowId: string;
  tabCount: number;
  title: string;
  projectRoot?: string | null;
  openFilePaths?: string[];
}

interface HubWindowState {
  windowId: string;
  group: {
    tabs: Array<{ id: string; kind: string; title: string }>;
    activeTabId: string;
  };
  windows: HubWindowSummary[];
}

type RendererVeloom = {
  workbench: Record<string, (...args: unknown[]) => Promise<unknown>>;
  sessions: {
    create: (p: string, prov: string, t: string, m: "fresh") => Promise<{ id: string }>;
    delete: (id: string) => Promise<unknown>;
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
    if (res.status() >= 400) {
      tracker.failedMediaRequests.push({ url: res.url().slice(0, 200), status: res.status() });
    }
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
  await detachedPage
    .locator('[data-testid="workbench-tab-strip"] .rp-tab-slot')
    .first()
    .waitFor({ state: "visible", timeout: 10_000 });
  await detachedPage.waitForTimeout(320);
  return { page: detachedPage, windowId, tracker };
}

async function getStripTabIds(targetPage: Page, inMain = false): Promise<string[]> {
  const sel = inMain ? `${MAIN_STRIP_SEL} .rp-tab-slot` : '[data-testid="workbench-tab-strip"] .rp-tab-slot';
  return targetPage
    .locator(sel)
    .evaluateAll((ns) => ns.map((n) => n.getAttribute("data-tab-id") ?? "").filter(Boolean));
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
  await waitUntil(
    async () =>
      (await page
        .locator(MAIN_PANE_SEL)
        .getAttribute("data-collapsed")
        .catch(() => "true")) !== "true",
    8_000,
    "main right pane expand"
  );
  await page.waitForTimeout(160);
}

async function ensureGuideVisible(targetPage: Page): Promise<void> {
  const scope = targetPage.locator(MAIN_PANE_SEL);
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

async function openGuideToolTab(targetPage: Page, kind: "files" | "changes"): Promise<void> {
  await ensureGuideVisible(targetPage);
  const scope = targetPage.locator(MAIN_PANE_SEL);
  const re = kind === "files" ? /本地文件|Local Files/i : /变更|Changes/i;
  const tile = scope.locator(".rp-guide-tile").filter({ hasText: re }).first();
  await tile.waitFor({ state: "visible", timeout: 6_000 });
  await tile.click();
  await targetPage.waitForTimeout(240);
}

async function openGuideFilePreview(page: Page, fileName: string): Promise<void> {
  await ensureGuideVisible(page);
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

async function setThemeExplicitly(page: Page, desired: "light" | "dark"): Promise<void> {
  const current = await page.evaluate(() => document.documentElement.dataset.theme ?? "light");
  if (current === desired) return;
  const themeBtn = page
    .locator("aside")
    .locator('button[aria-label*="主题"], button[title*="主题"], button[aria-label*="theme" i]')
    .first();
  await themeBtn.click();
  await waitUntil(
    async () => (await page.evaluate(() => document.documentElement.dataset.theme ?? "light")) === desired,
    5_000,
    `main theme=${desired}`
  );
  await page.waitForTimeout(260);
}

async function assertSingleRowDetachedHeader(
  detachedPage: Page,
  label: string,
  opts?: { expectedTheme?: "light" | "dark"; expectBadgeHidden?: boolean }
): Promise<void> {
  if (opts?.expectedTheme) {
    await waitUntil(
      async () =>
        (await detachedPage.evaluate(() => document.documentElement.dataset.theme)) === opts.expectedTheme,
      6_000,
      `${label} data-theme=${opts.expectedTheme}`
    );
    await detachedPage.waitForTimeout(260);
  }
  const overflowPx = await getHorizontalOverflowPx(detachedPage);
  assert.ok(overflowPx <= 2, `[${label}] Detached window horizontal overflow: ${overflowPx}px`);

  const m = await detachedPage.evaluate(() => {
    const shell = document.querySelector<HTMLElement>('[data-testid="detached-workbench-window"]');
    const chromeHeaders = shell
      ? Array.from(shell.querySelectorAll("header")).filter((el) => !el.closest(".rp-body"))
      : [];
    const strips = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="workbench-tab-strip"]'));
    const strip = strips[0] ?? null;
    const stripRect = strip?.getBoundingClientRect() ?? null;
    const slots = strip ? Array.from(strip.querySelectorAll<HTMLElement>(".rp-tab-slot")) : [];
    const firstTabRect = slots[0]?.getBoundingClientRect() ?? null;
    const lastTabRect = slots[slots.length - 1]?.getBoundingClientRect() ?? null;
    const dragEl = strip?.querySelector<HTMLElement>('[data-testid="detached-window-drag-handle"]') ?? null;
    const dragRect = dragEl?.getBoundingClientRect() ?? null;
    const badgeEl = strip?.querySelector<HTMLElement>('[data-testid="detached-project-badge"]') ?? null;
    const badgeVisible = Boolean(badgeEl && getComputedStyle(badgeEl).display !== "none");
    const badgeRect = badgeVisible && badgeEl ? badgeEl.getBoundingClientRect() : null;
    const dockEl = strip?.querySelector<HTMLElement>('[data-testid="detached-dock-to-main-btn"]') ?? null;
    const dockRect = dockEl?.getBoundingClientRect() ?? null;
    const dupDockCount = document.querySelectorAll('[data-testid="workbench-dock-main-btn"]').length;
    const clippedButtons: string[] = [];
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("button"))) {
      const r = btn.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (btn.closest(".rp-tabs-scroll, .sheet-tabs")) continue;
      if (r.right > window.innerWidth + 2) {
        clippedButtons.push(
          `${btn.getAttribute("aria-label") || btn.textContent?.trim() || "button"} (${Math.round(r.right)}>${window.innerWidth})`
        );
      }
    }
    return {
      theme: document.documentElement.dataset.theme ?? "",
      platform: shell?.getAttribute("data-platform") ?? "",
      viewportWidth: window.innerWidth,
      headerCount: chromeHeaders.length,
      stripCount: strips.length,
      stripDetached: strip?.getAttribute("data-detached") ?? "",
      stripTop: stripRect?.top ?? -1,
      stripBottom: stripRect?.bottom ?? -1,
      stripHeight: stripRect?.height ?? 0,
      tabCount: slots.length,
      firstTabRect: firstTabRect
        ? {
            top: firstTabRect.top,
            bottom: firstTabRect.bottom,
            left: firstTabRect.left,
            right: firstTabRect.right,
            height: firstTabRect.height,
          }
        : null,
      lastTabRight: lastTabRect?.right ?? -1,
      dragRect: dragRect
        ? {
            top: dragRect.top,
            bottom: dragRect.bottom,
            left: dragRect.left,
            right: dragRect.right,
            width: dragRect.width,
          }
        : null,
      badgeVisible,
      badgeRect: badgeRect
        ? {
            top: badgeRect.top,
            bottom: badgeRect.bottom,
            left: badgeRect.left,
            right: badgeRect.right,
            height: badgeRect.height,
          }
        : null,
      dockRect: dockRect
        ? {
            top: dockRect.top,
            bottom: dockRect.bottom,
            left: dockRect.left,
            right: dockRect.right,
            width: dockRect.width,
            height: dockRect.height,
          }
        : null,
      dupDockCount,
      clippedButtons,
    };
  });

  assert.equal(
    m.headerCount,
    0,
    `[${label}] Detached window must have 0 <header> rows, got ${m.headerCount}`
  );
  assert.equal(m.stripCount, 1, `[${label}] Expected exactly 1 workbench-tab-strip, got ${m.stripCount}`);
  assert.equal(m.stripDetached, "true", `[${label}] Strip missing data-detached="true"`);
  assert.ok(m.stripTop <= 2, `[${label}] Single-row strip must start at top of viewport (top=${m.stripTop})`);
  assert.ok(
    m.stripHeight >= 34 && m.stripHeight <= 46,
    `[${label}] Strip height must match single titlebar row (34-46px), got ${m.stripHeight}px`
  );
  assert.ok(m.tabCount >= 1 && m.firstTabRect, `[${label}] Detached strip missing visible tabs`);
  assert.ok(
    m.dockRect && m.dockRect.width >= 24 && m.dockRect.height >= 24,
    `[${label}] Missing right-side dock button`
  );
  assert.ok(m.dragRect && m.dragRect.width >= 16, `[${label}] Missing detached window drag handle spacer`);
  assert.equal(m.dupDockCount, 0, `[${label}] Found duplicate workbench-dock-main-btn`);
  assert.deepEqual(m.clippedButtons, [], `[${label}] Clipped buttons: ${m.clippedButtons.join("; ")}`);

  // Tabs, drag spacer, and right-side dock button share the EXACT same single row
  const tabMidY = m.firstTabRect.top + m.firstTabRect.height / 2;
  const dockMidY = m.dockRect.top + m.dockRect.height / 2;
  assert.ok(
    Math.abs(tabMidY - dockMidY) <= 4,
    `[${label}] Tabs (midY=${tabMidY.toFixed(1)}) and dock button (midY=${dockMidY.toFixed(1)}) are not on the same row`
  );
  assert.ok(
    m.firstTabRect.top >= m.stripTop - 1 &&
      m.firstTabRect.bottom <= m.stripBottom + 1 &&
      m.dockRect.top >= m.stripTop - 1 &&
      m.dockRect.bottom <= m.stripBottom + 1 &&
      m.dragRect.top >= m.stripTop - 1 &&
      m.dragRect.bottom <= m.stripBottom + 1,
    `[${label}] Header controls overflowed single strip bounds: ${JSON.stringify(m)}`
  );

  // macOS left traffic lights clearance (traffic lights occupy x=16..70, inset=90px)
  if (m.platform === "darwin") {
    assert.ok(
      m.firstTabRect.left >= 82,
      `[${label}] First tab (left=${m.firstTabRect.left}px) collides with macOS traffic lights (< 82px)`
    );
  }
  assert.ok(
    m.lastTabRight <= m.dockRect.left + 1,
    `[${label}] Tabs (right=${m.lastTabRight}) overlap dock button (left=${m.dockRect.left})`
  );
  assert.ok(
    m.dockRect.right <= m.viewportWidth + 1,
    `[${label}] Dock button clipped past viewport right (${m.dockRect.right} > ${m.viewportWidth})`
  );
  if (opts?.expectBadgeHidden) {
    assert.equal(m.badgeVisible, false, `[${label}] Project badge should auto-hide at narrow width`);
  } else if (m.badgeVisible && m.badgeRect) {
    const badgeMidY = m.badgeRect.top + m.badgeRect.height / 2;
    assert.ok(
      Math.abs(badgeMidY - dockMidY) <= 4,
      `[${label}] Project badge not vertically aligned with dock button`
    );
    assert.ok(m.badgeRect.right <= m.dockRect.left + 1, `[${label}] Project badge overlaps dock button`);
  }
}

async function openFileFromWorkspaceTreeToDetached(
  ctx: UiFlowContext,
  fileName: string,
  expectNewWindow: boolean
): Promise<SpawnedDetached | null> {
  const { page } = ctx;
  const searchInput = page.locator(`${MAIN_PANE_SEL} .rft-search-input`).first();
  await searchInput.waitFor({ state: "visible", timeout: 8_000 });
  await searchInput.fill(fileName);
  const row = page
    .locator(`${MAIN_PANE_SEL} .rft-scroll .rft-row-wrap`)
    .filter({ hasText: fileName })
    .first();
  await row.waitFor({ state: "visible", timeout: 8_000 });

  const triggerOpen = async () => {
    await row.click({ button: "right" });
    const menuItem = page
      .getByRole("menuitem", { name: /在独立窗口打开|Open in independent window/i })
      .first();
    await menuItem.waitFor({ state: "visible", timeout: 5_000 });
    await menuItem.click();
  };

  let spawned: SpawnedDetached | null = null;
  if (expectNewWindow) {
    spawned = await waitForDetachedWindow(ctx, triggerOpen);
  } else {
    await triggerOpen();
    await page.waitForTimeout(450);
  }
  await searchInput.fill("");
  await page.waitForTimeout(180);
  return spawned;
}

export async function runWorkbenchExtraFlows(ctx: UiFlowContext): Promise<FlowCheckResult[]> {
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

  const pid = await ensureShowcaseProjectOpen(ctx);
  const sessionTitle = "L2单行顶栏与空间独立窗实测";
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

    // 102: Single-row detached workbench window header in Light & Dark themes (+ narrow width check)
    await pushFlow(
      "102-workbench-detached-single-row-header-light-dark",
      "独立工作台单行顶部栏（0 双层 header、标签与合并按钮同行、macOS 红绿灯避让、亮暗主题零溢出）",
      async () => {
        const initialTheme = (await page.evaluate(() => document.documentElement.dataset.theme ?? "light")) as
          | "light"
          | "dark";
        try {
          await setThemeExplicitly(page, "light");
          await resetMainWorkbenchTabs(ctx);
          await openGuideFilePreview(page, "00-从这里开始学习.md");
          await openGuideToolTab(page, "files");
          await page
            .locator(`${MAIN_PANE_SEL} .rp-tab-slot button[role="tab"]`)
            .filter({ hasText: "00-从这里开始学习.md" })
            .first()
            .click();
          await page.waitForTimeout(360);

          const spawned = await waitForDetachedWindow(ctx, () =>
            page.locator('[data-testid="workbench-popout-pane-btn"]').click()
          );

          // Light theme full single-row assertion + full-window screenshot
          await assertSingleRowDetachedHeader(spawned.page, "102-light", { expectedTheme: "light" });
          await spawned.page.screenshot({
            path: join(ctx.outDir, "workbench-detached-single-row-light.png"),
          });

          // Live switch main theme to dark -> detached window live-syncs to dark -> re-assert + screenshot
          await setThemeExplicitly(page, "dark");
          await assertSingleRowDetachedHeader(spawned.page, "102-dark", { expectedTheme: "dark" });
          await spawned.page.screenshot({
            path: join(ctx.outDir, "workbench-detached-single-row-dark.png"),
          });

          // Narrow width (440px) responsiveness: badge hides, dock button stays crisp & unclipped on same row
          await callWorkbench(spawned.page, "moveWindow", {
            windowId: spawned.windowId,
            x: 120,
            y: 120,
            width: 440,
            height: 520,
          });
          await spawned.page.waitForTimeout(300);
          await assertSingleRowDetachedHeader(spawned.page, "102-dark-narrow-440", {
            expectedTheme: "dark",
            expectBadgeHidden: true,
          });

          await assertDetachedTelemetryClean(spawned.page, spawned.tracker, "102-single-row-header");
          await spawned.page.locator('[data-testid="detached-dock-to-main-btn"]').click();
          await waitForPageClosed(spawned.page);
          await assertDetachedTelemetryClean(spawned.page, spawned.tracker, "102-single-row-post-dock");
          return "Verified 0 <header> rows, single-row tab+dock alignment, macOS inset clearance, and 0 overflow in Light, Dark, and 440px narrow mode";
        } finally {
          await setThemeExplicitly(page, initialTheme).catch(() => {});
        }
      }
    );

    // 103: Space catalog, Space editor ("move to independent window"), WorkspaceFileTree + dedupe + 4-window cap
    await pushFlow(
      "103-workbench-space-and-filetree-detached-open-dedupe-cap",
      "空间目录/空间编辑器移出/文件树独立窗打开、聚焦去重与 4 窗口上限新标签合并兜底",
      async () => {
        const spawnedList: SpawnedDetached[] = [];
        const initialTheme = (await page.evaluate(() => document.documentElement.dataset.theme ?? "light")) as
          | "light"
          | "dark";
        try {
          await setThemeExplicitly(page, "light");
          await resetMainWorkbenchTabs(ctx);

          // 1. Space catalog: directory must NOT expose "在独立窗口打开"; file DOES open win1
          await returnToSpaceRoot(page, true);
          const dirRow = page.locator("main .space-row").filter({ hasText: "文档" }).first();
          await dirRow.waitFor({ state: "visible", timeout: 8_000 });
          await dirRow.click({ button: "right" });
          await page.locator('[role="menu"]').first().waitFor({ state: "visible", timeout: 5_000 });
          assert.equal(
            await page.getByRole("menuitem", { name: /在独立窗口打开|Open in independent window/i }).count(),
            0,
            "Directory context menu must NOT offer '在独立窗口打开'"
          );
          await page.keyboard.press("Escape");
          await page.waitForTimeout(160);

          const mdRow = page.locator("main .space-row").filter({ hasText: "00-从这里开始学习.md" }).first();
          await mdRow.waitFor({ state: "visible", timeout: 8_000 });
          await mdRow.hover();
          const win1 = await waitForDetachedWindow(ctx, async () => {
            await mdRow.click({ button: "right" });
            const item = page
              .getByRole("menuitem", { name: /在独立窗口打开|Open in independent window/i })
              .first();
            await item.waitFor({ state: "visible", timeout: 5_000 });
            await item.click();
          });
          spawnedList.push(win1);
          await assertSingleRowDetachedHeader(win1.page, "103-space-catalog-win1-light", {
            expectedTheme: "light",
          });
          const win1Tabs = await getStripTabIds(win1.page, false);
          assert.ok(
            win1Tabs.some((id) => id.startsWith("preview:") && id.includes("00-从这里开始学习.md")),
            `Expected 00-从这里开始学习.md preview tab in win1, got ${JSON.stringify(win1Tabs)}`
          );
          await win1.page.screenshot({
            path: join(ctx.outDir, "workbench-space-detached-light.png"),
          });

          // Anti-dual-open & focus-existing dedupe from Space catalog click + right-click
          await page.locator("main").getByText("00-从这里开始学习.md", { exact: false }).first().click();
          await page.waitForTimeout(450);
          assert.equal(
            await page.locator('main [role="toolbar"][aria-label*="文件目录"]').isVisible(),
            true,
            "Clicking a file already open in a detached window must NOT mount duplicate Space editor"
          );
          const afterDedupeClick = await callWorkbench<HubWindowState>(page, "getState", "main");
          assert.equal(
            afterDedupeClick.windows.length,
            2,
            `Expected focus-existing dedupe (2 windows total), got ${afterDedupeClick.windows.length}`
          );

          await mdRow.click({ button: "right" });
          const dupItem = page
            .getByRole("menuitem", { name: /在独立窗口打开|Open in independent window/i })
            .first();
          await dupItem.waitFor({ state: "visible", timeout: 5_000 });
          await dupItem.click();
          await page.waitForTimeout(400);
          const afterDedupeMenu = await callWorkbench<HubWindowState>(page, "getState", "main");
          assert.equal(
            afterDedupeMenu.windows.length,
            2,
            `Duplicate 'Open in independent window' must reuse win1, got ${afterDedupeMenu.windows.length}`
          );

          // 2. Space Editor: open Word report in Space, then "移到独立窗口打开" -> opens win2 & exits Space editor!
          await openSpaceFile(page, "文档", "云帆3.0企业版项目验收与复盘报告.docx");
          assert.equal(
            await page
              .locator('main [role="toolbar"][aria-label*="文件目录"]')
              .isVisible()
              .catch(() => false),
            false,
            "Space editor must be active before moving to detached window"
          );
          const editorMoreBtn = page
            .locator("main")
            .getByRole("button", { name: /更多文档操作|更多操作|更多|More/i })
            .first();
          await editorMoreBtn.waitFor({ state: "visible", timeout: 8_000 });
          const win2 = await waitForDetachedWindow(ctx, async () => {
            await editorMoreBtn.click();
            const moveItem = page
              .getByRole("menuitem", { name: /移到独立窗口打开|Move to independent window/i })
              .first();
            await moveItem.waitFor({ state: "visible", timeout: 5_000 });
            await moveItem.click();
          });
          spawnedList.push(win2);
          await assertSingleRowDetachedHeader(win2.page, "103-space-editor-win2");
          const win2Tabs = await getStripTabIds(win2.page, false);
          assert.ok(
            win2Tabs.some(
              (id) => id.startsWith("preview:") && id.includes("云帆3.0企业版项目验收与复盘报告.docx")
            ),
            `Expected docx preview tab in win2, got ${JSON.stringify(win2Tabs)}`
          );
          // Space editor MUST have exited cleanly back to Space catalog!
          await page
            .locator('main [role="toolbar"][aria-label*="文件目录"]')
            .waitFor({ state: "visible", timeout: 8_000 });

          // 3. WorkspaceFileTree: switch to Chat, open files tab, check dedupe + open win3 & win4 + 4-window cap fallback
          await clickSidebarNav(page, /^新对话$|^New Chat$/i);
          await selectProjectInSidebar(page, "云帆科技");
          await page.locator("aside .vl-session-open").filter({ hasText: sessionTitle }).first().click();
          await page.waitForTimeout(350);
          await expandMainRightPane(page);
          await openGuideToolTab(page, "files");
          await page.locator(`${MAIN_PANE_SEL} .rft-root`).waitFor({ state: "visible", timeout: 8_000 });

          // Clicking already-detached 00-从这里开始学习.md in WorkspaceFileTree must NOT open duplicate tab in main
          const treeMdRow = page
            .locator(`${MAIN_PANE_SEL} .rft-scroll .rft-row`)
            .filter({ hasText: "00-从这里开始学习.md" })
            .first();
          await treeMdRow.waitFor({ state: "visible", timeout: 8_000 });
          await treeMdRow.click();
          await page.waitForTimeout(400);
          const mainTabsAfterTreeClick = await getStripTabIds(page, true);
          assert.equal(
            mainTabsAfterTreeClick.some((id) => id.includes("00-从这里开始学习.md")),
            false,
            `WorkspaceFileTree click on detached file must focus win1 instead of opening duplicate main tab: ${JSON.stringify(mainTabsAfterTreeClick)}`
          );

          // Open win3 (JSON) & win4 (PNG) via WorkspaceFileTree -> reaches 4-window cap
          const win3 = await openFileFromWorkspaceTreeToDetached(ctx, "试点客户配置.json", true);
          assert.ok(win3, "Expected win3 to spawn for 试点客户配置.json");
          spawnedList.push(win3);
          const win3Tabs = await getStripTabIds(win3.page, false);
          assert.ok(
            win3Tabs.some((id) => id.startsWith("preview:") && id.includes("试点客户配置.json")),
            `Expected JSON preview tab in win3, got ${JSON.stringify(win3Tabs)}`
          );

          const win4 = await openFileFromWorkspaceTreeToDetached(ctx, "数据看板预览.png", true);
          assert.ok(win4, "Expected win4 to spawn for 数据看板预览.png");
          spawnedList.push(win4);
          const capStateBefore = await callWorkbench<HubWindowState>(page, "getState", "main");
          assert.equal(
            capStateBefore.windows.length,
            5,
            `Expected 1 main + 4 detached windows (cap=4), got ${capStateBefore.windows.length}`
          );

          // 5th distinct file at 4-window cap -> MUST merge into most recently active detached window (win4) as a new tab!
          await openFileFromWorkspaceTreeToDetached(ctx, "季度架构示意图.svg", false);
          await waitUntil(
            async () => {
              const tabs4 = await getStripTabIds(win4.page, false);
              return tabs4.some((id) => id.startsWith("preview:") && id.includes("季度架构示意图.svg"));
            },
            8_000,
            "5th file merged into active detached window win4 at 4-window cap"
          );
          const capStateAfter = await callWorkbench<HubWindowState>(page, "getState", "main");
          assert.equal(
            capStateAfter.windows.length,
            5,
            `4-window cap violated: expected 5 total windows, got ${capStateAfter.windows.length}`
          );
          const win4TabsAfterCap = await getStripTabIds(win4.page, false);
          assert.ok(
            win4TabsAfterCap.some((id) => id.includes("数据看板预览.png")) &&
              win4TabsAfterCap.some((id) => id.includes("季度架构示意图.svg")),
            `Expected win4 to hold both PNG and merged SVG tab, got ${JSON.stringify(win4TabsAfterCap)}`
          );

          // Assert telemetry clean on all 4 detached windows
          for (let i = 0; i < spawnedList.length; i += 1) {
            await assertDetachedTelemetryClean(
              spawnedList[i].page,
              spawnedList[i].tracker,
              `103-win${i + 1}`
            );
          }

          // Dock win2, win3, win4; then verify docking win1 while Main is on Space switches Main to Chat & expands right pane!
          for (const extraWin of [win4, win3, win2]) {
            await extraWin.page.locator('[data-testid="detached-dock-to-main-btn"]').click();
            await waitForPageClosed(extraWin.page);
          }
          await returnToSpaceRoot(page, true);
          await win1.page.locator('[data-testid="detached-dock-to-main-btn"]').click();
          await waitForPageClosed(win1.page);
          await waitUntil(
            async () => {
              const collapsed = await page
                .locator(MAIN_PANE_SEL)
                .getAttribute("data-collapsed")
                .catch(() => "true");
              const ids = await getStripTabIds(page, true).catch(() => [] as string[]);
              return collapsed !== "true" && ids.some((id) => id.includes("00-从这里开始学习.md"));
            },
            8_000,
            "docking from detached window while Main is on Space switches to Chat & expands right pane"
          );

          for (let i = 0; i < spawnedList.length; i += 1) {
            await assertDetachedTelemetryClean(
              spawnedList[i].page,
              spawnedList[i].tracker,
              `103-win${i + 1}-post-close`
            );
          }

          return "Verified Space catalog (files only + dedupe), Space editor move-out exit, WorkspaceFileTree detached open + dedupe, 4-window cap merge into win4, and Space->Chat dock expansion";
        } finally {
          await exitSpaceFileEditor(page).catch(() => {});
          await setThemeExplicitly(page, initialTheme).catch(() => {});
        }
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
