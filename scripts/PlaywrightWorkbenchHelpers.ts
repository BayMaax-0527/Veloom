import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import type { UiFlowContext } from "./PlaywrightUiHarness.js";

export interface DetachedTelemetry {
  consoleErrors: string[];
  pageErrors: string[];
  failedMediaRequests: Array<{ url: string; status: number }>;
  cspViolations: number;
}

export interface SpawnedDetached {
  page: Page;
  windowId: string;
  tracker: DetachedTelemetry;
}

export interface HubWindowSummary {
  windowId: string;
  tabCount: number;
  title: string;
  projectRoot?: string | null;
  openFilePaths?: string[];
}

export interface HubWindowState {
  windowId: string;
  group: {
    tabs: Array<{ id: string; kind: string; title: string; ptySessionId?: string }>;
    activeTabId: string;
  };
  windows: HubWindowSummary[];
}

export const MAIN_PANE_SEL = 'aside.right-pane[data-workbench-window-id="main"]';
export const MAIN_STRIP_SEL = `${MAIN_PANE_SEL} [data-testid="workbench-tab-strip"]`;

export function attachDetachedTelemetry(detachedPage: Page): DetachedTelemetry {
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

export async function assertDetachedTelemetryClean(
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

export async function waitForPageClosed(targetPage: Page, timeoutMs = 10_000): Promise<void> {
  if (targetPage.isClosed()) return;
  await new Promise<void>((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`Timed out ${timeoutMs}ms waiting for close`)), timeoutMs);
    targetPage.once("close", () => {
      clearTimeout(timer);
      res();
    });
  });
}

export async function waitUntil(
  check: () => Promise<boolean>,
  timeoutMs: number,
  desc: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${desc}`);
}

export async function callWorkbench<T>(targetPage: Page, method: string, arg?: unknown): Promise<T> {
  return targetPage.evaluate(
    async ({ m, a }) => {
      const wb = (
        window as unknown as {
          veloom: { workbench: Record<string, (...args: unknown[]) => Promise<unknown>> };
        }
      ).veloom.workbench;
      const fn = wb[m];
      if (typeof fn !== "function") throw new Error(`window.veloom.workbench.${m} missing`);
      return a === undefined ? fn() : fn(a);
    },
    { m: method, a: arg }
  ) as Promise<T>;
}

export async function waitForDetachedWindow(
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
  await detachedPage.waitForTimeout(260);
  return { page: detachedPage, windowId, tracker };
}

export async function getStripTabIds(targetPage: Page, inMain = false): Promise<string[]> {
  const sel = inMain ? `${MAIN_STRIP_SEL} .rp-tab-slot` : '[data-testid="workbench-tab-strip"] .rp-tab-slot';
  return targetPage
    .locator(sel)
    .evaluateAll((ns) => ns.map((n) => n.getAttribute("data-tab-id") ?? "").filter(Boolean));
}

export async function closeAllDetachedWindows(ctx: UiFlowContext): Promise<void> {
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
