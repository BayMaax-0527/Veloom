import { resolve } from "node:path";
import type {
  BrowserBridgeActionResult,
  BrowserBridgeControlState,
  BrowserSnapshotResult,
} from "@veloom/shared/BrowserBridgeTypes.js";
import {
  type ActLiveVerificationExpectation,
  captureAxSnapshotOnGuest,
  dispatchGuestDomAction,
  evaluateInIsolatedWorld,
  extractGuestContent,
  type ManagedGuestRecord,
  safeWcMeta,
  verifyLiveElementBeforeAct,
} from "./BrowserBridgeDomOps.js";
import { assertSafeBrowserNavigationUrl } from "./BrowserBridgePolicy.js";
import {
  type PendingOpenRequest,
  sleepAbortable,
  waitForGuestLoadSettle,
  waitForPendingTabOpen,
} from "./BrowserBridgeWaiters.js";

export interface BrowserBridgeActionContext {
  getState: () => BrowserBridgeControlState;
  updateState: (patch: Partial<BrowserBridgeControlState>) => void;
  resetToIdle: (decision?: "cancelled") => void;
  assertSessionOwnership: (sessionId: string) => string | null;
  assertSessionUrlAllowed: (sessionId: string, rawUrl: string) => string | null;
  assertSessionUrlAllowedAsync: (
    sessionId: string,
    rawUrl: string,
    guestId?: number
  ) => Promise<string | null>;
  clearGuestSsrfBlock?: (guestId: number) => void;
  waitIfPaused: (sessionId: string, signal?: AbortSignal) => Promise<boolean>;
  checkPostAwait: (
    sessionId: string,
    rec: ManagedGuestRecord,
    signal?: AbortSignal
  ) => Promise<BrowserBridgeActionResult | null>;
  setSessionProjectRoot: (sessionId: string, projectRoot: string) => void;
  getSessionTabId: (sessionId: string) => number | undefined;
  getGuest: (tabId: number) => ManagedGuestRecord | undefined;
  bindSessionTab: (sessionId: string, tabId: number) => void;
  resolveActiveGuest: (sessionId: string) => ManagedGuestRecord | null;
  openBrowserTab: (url: string, meta?: { sessionId?: string; projectRoot?: string }) => void;
  pendingOpens: PendingOpenRequest[];
  settleWakeups: Set<() => void>;
}

export async function runBrowserNavigate(
  ctx: BrowserBridgeActionContext,
  sessionId: string,
  projectRoot: string,
  rawUrl: string,
  opts?: { newTab?: boolean; signal?: AbortSignal }
): Promise<BrowserBridgeActionResult> {
  const ownerErr = ctx.assertSessionOwnership(sessionId);
  if (ownerErr) return { ok: false, paused: true, error: ownerErr };

  const safeUrl = assertSafeBrowserNavigationUrl(rawUrl);
  const urlGuardErr = await ctx.assertSessionUrlAllowedAsync(sessionId, safeUrl);
  if (urlGuardErr) return { ok: false, error: urlGuardErr };
  ctx.setSessionProjectRoot(sessionId, resolve(projectRoot));
  if (!(await ctx.waitIfPaused(sessionId, opts?.signal))) {
    return { ok: false, paused: true, error: "浏览器操控已由用户取消或暂停。" };
  }
  const postEntryOwner = ctx.assertSessionOwnership(sessionId);
  if (postEntryOwner) return { ok: false, paused: true, error: postEntryOwner };

  const existingId = ctx.getSessionTabId(sessionId);
  const existing = existingId !== undefined ? ctx.getGuest(existingId) : undefined;
  const shouldOpenNew = Boolean(opts?.newTab) || !existing || existing.webContents.isDestroyed();

  let rec: ManagedGuestRecord;
  try {
    if (shouldOpenNew) {
      ctx.updateState({
        phase: "controlling",
        sessionId,
        tabWebContentsId: null,
        url: safeUrl,
        activeAction: "正在打开页面",
        reason: null,
      });
      const openedId = await waitForPendingTabOpen({
        pendingOpens: ctx.pendingOpens,
        sessionId,
        url: safeUrl,
        openBrowserTab: (url) => ctx.openBrowserTab(url, { sessionId, projectRoot: resolve(projectRoot) }),
        signal: opts?.signal,
      });
      const found = ctx.getGuest(openedId);
      if (!found || found.webContents.isDestroyed()) {
        return { ok: false, error: "新建浏览器标签页未注册成功或已关闭。" };
      }
      rec = found;
      const postOpenErr = await ctx.checkPostAwait(sessionId, rec, opts?.signal);
      if (postOpenErr) return postOpenErr;
      ctx.bindSessionTab(sessionId, openedId);
    } else {
      rec = existing!;
      rec.refMap.clear();
      rec.snapshotUrl = "";
      ctx.clearGuestSsrfBlock?.(rec.webContents.id);
      ctx.updateState({
        phase: "controlling",
        sessionId,
        tabWebContentsId: rec.webContents.id,
        url: safeUrl,
        activeAction: "正在打开页面",
        reason: null,
      });
      try {
        await rec.webContents.loadURL(safeUrl);
      } catch (err) {
        const code = (err as { errno?: number })?.errno;
        if (code !== -3 && !String(err).includes("ERR_ABORTED")) throw err;
      }
      const postLoadErr = await ctx.checkPostAwait(sessionId, rec, opts?.signal);
      if (postLoadErr) return postLoadErr;
    }

    ctx.updateState({
      phase: "controlling",
      sessionId,
      tabWebContentsId: rec.webContents.id,
      url: safeUrl,
      activeAction: "等待页面加载",
      reason: null,
    });
    await waitForGuestLoadSettle(rec.webContents, ctx.settleWakeups, 15_000, opts?.signal);
    const postSettleErr = await ctx.checkPostAwait(sessionId, rec, opts?.signal);
    if (postSettleErr) return postSettleErr;

    const { url, title } = safeWcMeta(rec.webContents);
    const landedErr = await ctx.assertSessionUrlAllowedAsync(sessionId, url, rec.webContents.id);
    if (landedErr) {
      if (ctx.getState().sessionId === sessionId) ctx.updateState({ activeAction: null });
      return { ok: false, error: landedErr };
    }
    if (ctx.getState().sessionId === sessionId) ctx.updateState({ url, title, activeAction: null });
    return {
      ok: true,
      tabId: rec.webContents.id,
      url,
      title,
      recentDownloads: [...rec.recentDownloads],
    };
  } catch (err) {
    const state = ctx.getState();
    if (state.sessionId === sessionId) {
      if (state.tabWebContentsId === null) ctx.resetToIdle("cancelled");
      else ctx.updateState({ activeAction: null });
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function runBrowserSnapshot(
  ctx: BrowserBridgeActionContext,
  sessionId: string,
  projectRoot: string,
  opts?: { maxElements?: number; signal?: AbortSignal }
): Promise<BrowserSnapshotResult> {
  const ownerErr = ctx.assertSessionOwnership(sessionId);
  if (ownerErr) return { ok: false, error: ownerErr };

  ctx.setSessionProjectRoot(sessionId, resolve(projectRoot));
  if (!(await ctx.waitIfPaused(sessionId, opts?.signal))) {
    return { ok: false, error: "浏览器操控已由用户取消或暂停。" };
  }
  const rec = ctx.resolveActiveGuest(sessionId);
  if (!rec) {
    return {
      ok: false,
      error: "当前没有已打开的右栏浏览器标签页，请先调用 veloom_browser_navigate 打开网址。",
    };
  }
  ctx.bindSessionTab(sessionId, rec.webContents.id);
  const metaStart = safeWcMeta(rec.webContents);
  const snapUrlErr = await ctx.assertSessionUrlAllowedAsync(sessionId, metaStart.url, rec.webContents.id);
  if (snapUrlErr) return { ok: false, error: snapUrlErr };
  ctx.updateState({
    phase: "controlling",
    sessionId,
    tabWebContentsId: rec.webContents.id,
    url: metaStart.url,
    title: metaStart.title,
    activeAction: "读取页面交互结构",
  });

  try {
    const { elements, summaryText, metrics } = await captureAxSnapshotOnGuest(rec, opts);
    const { url, title } = safeWcMeta(rec.webContents);
    const snapEndErr = await ctx.assertSessionUrlAllowedAsync(sessionId, url, rec.webContents.id);
    if (snapEndErr) {
      ctx.updateState({ activeAction: null });
      return { ok: false, error: snapEndErr };
    }
    rec.snapshotUrl = url;
    ctx.updateState({ url, title, activeAction: null });
    return {
      ok: true,
      tabId: rec.webContents.id,
      url,
      title,
      scrollY: metrics.scrollY,
      scrollHeight: metrics.scrollHeight,
      viewportHeight: metrics.viewportHeight,
      elements,
      summaryText,
      recentDownloads: [...rec.recentDownloads],
    };
  } catch (err) {
    ctx.updateState({ activeAction: null });
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function runBrowserAct(
  ctx: BrowserBridgeActionContext,
  sessionId: string,
  projectRoot: string,
  params: {
    action: "click" | "fill" | "select";
    ref: string;
    value?: string;
    signal?: AbortSignal;
    verification?: ActLiveVerificationExpectation;
  }
): Promise<BrowserBridgeActionResult> {
  const ownerErr = ctx.assertSessionOwnership(sessionId);
  if (ownerErr) return { ok: false, paused: true, error: ownerErr };

  ctx.setSessionProjectRoot(sessionId, resolve(projectRoot));
  if (!(await ctx.waitIfPaused(sessionId, params.signal))) {
    return { ok: false, paused: true, error: "浏览器操控已由用户取消或暂停。" };
  }
  const rec = ctx.resolveActiveGuest(sessionId);
  if (!rec) return { ok: false, error: "没有可用的右栏浏览器标签页。" };
  ctx.bindSessionTab(sessionId, rec.webContents.id);
  const el = rec.refMap.get(params.ref.trim());
  if (!el) {
    return {
      ok: false,
      error: `未找到元素引用 ${params.ref}，请先调用 veloom_browser_snapshot 刷新页面编号。`,
    };
  }

  const verified = await verifyLiveElementBeforeAct(rec, el, params);
  if (!verified.ok) return { ok: false, error: verified.error };
  const postVerifyErr = await ctx.checkPostAwait(sessionId, rec, params.signal);
  if (postVerifyErr) return postVerifyErr;
  const liveUrlErr = await ctx.assertSessionUrlAllowedAsync(sessionId, verified.url, rec.webContents.id);
  if (liveUrlErr) return { ok: false, error: liveUrlErr };

  ctx.updateState({
    phase: "controlling",
    sessionId,
    tabWebContentsId: rec.webContents.id,
    activeAction:
      params.action === "click"
        ? `点击 ${el.name || el.ref}`
        : params.action === "fill"
          ? `输入 ${el.name || el.ref}`
          : `选择 ${el.name || el.ref}`,
  });

  try {
    await dispatchGuestDomAction(rec, el, params);
    const { url, title } = safeWcMeta(rec.webContents);
    ctx.updateState({ url, title, activeAction: null });
    return {
      ok: true,
      tabId: rec.webContents.id,
      url,
      title,
      recentDownloads: [...rec.recentDownloads],
    };
  } catch (err) {
    rec.dispatchingCdpInput = false;
    const { url, title } = safeWcMeta(rec.webContents);
    ctx.updateState({ url, title, activeAction: null });
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function runBrowserScrollOrWait(
  ctx: BrowserBridgeActionContext,
  sessionId: string,
  projectRoot: string,
  params: {
    direction?: "down" | "up";
    amount?: number;
    waitForText?: string;
    waitMs?: number;
    signal?: AbortSignal;
  }
): Promise<BrowserBridgeActionResult> {
  const ownerErr = ctx.assertSessionOwnership(sessionId);
  if (ownerErr) return { ok: false, paused: true, error: ownerErr };

  ctx.setSessionProjectRoot(sessionId, resolve(projectRoot));
  if (!(await ctx.waitIfPaused(sessionId, params.signal))) {
    return { ok: false, paused: true, error: "浏览器操控已由用户取消或暂停。" };
  }
  const rec = ctx.resolveActiveGuest(sessionId);
  if (!rec) return { ok: false, error: "没有可用的右栏浏览器标签页。" };
  const scrollUrlErr = await ctx.assertSessionUrlAllowedAsync(
    sessionId,
    safeWcMeta(rec.webContents).url,
    rec.webContents.id
  );
  if (scrollUrlErr) return { ok: false, error: scrollUrlErr };
  ctx.bindSessionTab(sessionId, rec.webContents.id);

  if (params.direction) {
    const delta = Math.max(120, Math.min(2400, Math.round(params.amount ?? 600)));
    const signed = params.direction === "up" ? -delta : delta;
    await evaluateInIsolatedWorld(rec, `window.scrollBy(0, ${signed})`, "VeloomAction").catch(() => {});
  }

  if (params.waitForText?.trim()) {
    const needle = params.waitForText.trim();
    const timeoutMs = Math.min(15_000, Math.max(1000, params.waitMs ?? 8000));
    let matched = false;
    let elapsedMs = 0;
    while (elapsedMs < timeoutMs) {
      const prePollErr = await ctx.checkPostAwait(sessionId, rec, params.signal);
      if (prePollErr) return prePollErr;
      const stepStart = Date.now();
      const found = await evaluateInIsolatedWorld<boolean>(
        rec,
        `(document.body?.innerText || "").includes(${JSON.stringify(needle)})`,
        "VeloomAction"
      ).catch(() => false);
      if (found) {
        matched = true;
        break;
      }
      const postPollErr = await ctx.checkPostAwait(sessionId, rec, params.signal);
      if (postPollErr) return postPollErr;
      const remain = timeoutMs - (elapsedMs + (Date.now() - stepStart));
      if (remain <= 0) break;
      await sleepAbortable(Math.min(300, remain), ctx.settleWakeups, params.signal);
      elapsedMs += Date.now() - stepStart;
    }
    if (!matched) {
      const finalErr = await ctx.checkPostAwait(sessionId, rec, params.signal);
      if (finalErr) return finalErr;
      const { url, title } = safeWcMeta(rec.webContents);
      return {
        ok: false,
        tabId: rec.webContents.id,
        url,
        title,
        error: `等待页面出现文本「${needle.slice(0, 60)}」超时（${Math.round(timeoutMs / 1000)}s）。`,
      };
    }
  } else if (params.waitMs && params.waitMs > 0) {
    await sleepAbortable(Math.min(10_000, params.waitMs), ctx.settleWakeups, params.signal);
    const postWaitErr = await ctx.checkPostAwait(sessionId, rec, params.signal);
    if (postWaitErr) return postWaitErr;
  }

  const { url, title } = safeWcMeta(rec.webContents);
  const postScrollErr = await ctx.assertSessionUrlAllowedAsync(sessionId, url, rec.webContents.id);
  if (postScrollErr) return { ok: false, error: postScrollErr };
  return { ok: true, tabId: rec.webContents.id, url, title, recentDownloads: [...rec.recentDownloads] };
}

export async function runBrowserExtract(
  ctx: BrowserBridgeActionContext,
  sessionId: string,
  mode: "text" | "tables" | "console",
  signal?: AbortSignal
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  const ownerErr = ctx.assertSessionOwnership(sessionId);
  if (ownerErr) return { ok: false, error: ownerErr };
  if (!(await ctx.waitIfPaused(sessionId, signal))) {
    return { ok: false, error: "浏览器操控已由用户暂停或取消，已阻止读取页面内容。" };
  }
  const rec = ctx.resolveActiveGuest(sessionId);
  if (!rec) return { ok: false, error: "没有可用的右栏浏览器标签页。" };
  const { url, title } = safeWcMeta(rec.webContents);
  const extractUrlErr = await ctx.assertSessionUrlAllowedAsync(sessionId, url, rec.webContents.id);
  if (extractUrlErr) return { ok: false, error: extractUrlErr };
  ctx.bindSessionTab(sessionId, rec.webContents.id);
  if (mode === "console") {
    return {
      ok: true,
      data: {
        url,
        title,
        errors: [...rec.consoleErrors],
        recentDownloads: [...rec.recentDownloads],
      },
    };
  }
  try {
    const data = await extractGuestContent(rec, mode);
    const postExtractErr = await ctx.assertSessionUrlAllowedAsync(
      sessionId,
      safeWcMeta(rec.webContents).url,
      rec.webContents.id
    );
    if (postExtractErr) return { ok: false, error: postExtractErr };
    return {
      ok: true,
      data: {
        ...(typeof data === "object" && data ? data : { value: data }),
        recentDownloads: [...rec.recentDownloads],
      },
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function runBrowserScreenshot(
  ctx: BrowserBridgeActionContext,
  sessionId: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; dataBase64?: string; url?: string; title?: string; error?: string }> {
  const ownerErr = ctx.assertSessionOwnership(sessionId);
  if (ownerErr) return { ok: false, error: ownerErr };
  if (!(await ctx.waitIfPaused(sessionId, signal))) {
    return { ok: false, error: "浏览器操控已由用户暂停或取消，已阻止截取页面画面。" };
  }
  const rec = ctx.resolveActiveGuest(sessionId);
  if (!rec) return { ok: false, error: "没有可用的右栏浏览器标签页。" };
  const shotUrlErr = await ctx.assertSessionUrlAllowedAsync(
    sessionId,
    safeWcMeta(rec.webContents).url,
    rec.webContents.id
  );
  if (shotUrlErr) return { ok: false, error: shotUrlErr };
  ctx.bindSessionTab(sessionId, rec.webContents.id);
  try {
    const image = await rec.webContents.capturePage();
    const { url, title } = safeWcMeta(rec.webContents);
    const postShotErr = await ctx.assertSessionUrlAllowedAsync(sessionId, url, rec.webContents.id);
    if (postShotErr) return { ok: false, error: postShotErr };
    const png = image.toPNG();
    return { ok: true, dataBase64: png.toString("base64"), url, title };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
