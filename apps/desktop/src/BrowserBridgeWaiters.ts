import type { WebContents } from "electron";
import { safeOrigin, safeWcMeta } from "./BrowserBridgeDomOps.js";

export interface PendingOpenRequest {
  sessionId: string;
  url: string;
  origin: string;
  resolve: (guestId: number) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

export interface PendingHumanHandoff {
  sessionId: string;
  resolve: (decision: "resumed" | "cancelled") => void;
}

export async function sleepAbortable(
  ms: number,
  wakeups: Set<() => void>,
  signal?: AbortSignal
): Promise<void> {
  if (ms <= 0 || signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      wakeups.delete(done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    wakeups.add(done);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export async function waitForGuestLoadSettle(
  wc: WebContents,
  wakeups: Set<() => void>,
  timeoutMs = 15_000,
  signal?: AbortSignal
): Promise<void> {
  if (wc.isDestroyed() || signal?.aborted) return;
  const initialUrl = safeWcMeta(wc).url;
  if (!wc.isLoadingMainFrame() && initialUrl && initialUrl !== "about:blank") return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(blankWaitTimer);
      wakeups.delete(done);
      signal?.removeEventListener("abort", done);
      if (!wc.isDestroyed()) {
        wc.off("destroyed", done);
        wc.off("did-stop-loading", done);
        wc.off("did-fail-load", done);
        wc.off("did-start-loading", onStart);
      }
      resolve();
    };
    const onStart = () => clearTimeout(blankWaitTimer);
    const timer = setTimeout(done, timeoutMs);
    const blankWaitTimer = setTimeout(() => {
      if (wc.isDestroyed() || !wc.isLoadingMainFrame()) done();
    }, 1500);
    wakeups.add(done);
    wc.once("destroyed", done);
    wc.once("did-stop-loading", done);
    wc.once("did-fail-load", done);
    wc.once("did-start-loading", onStart);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function waitForPendingTabOpen(params: {
  pendingOpens: PendingOpenRequest[];
  sessionId: string;
  url: string;
  openBrowserTab: (url: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    if (params.signal?.aborted) {
      reject(new Error("导航已中止。"));
      return;
    }
    const onAbort = () => {
      const idx = params.pendingOpens.indexOf(entry);
      if (idx >= 0) params.pendingOpens.splice(idx, 1);
      entry.cleanup();
      reject(new Error("等待浏览器标签页已中止。"));
    };
    const timer = setTimeout(() => {
      const idx = params.pendingOpens.indexOf(entry);
      if (idx >= 0) params.pendingOpens.splice(idx, 1);
      entry.cleanup();
      reject(new Error("等待右栏新浏览器标签页就绪超时，请确认主窗口处于打开状态。"));
    }, params.timeoutMs ?? 12_000);
    const entry: PendingOpenRequest = {
      sessionId: params.sessionId,
      url: params.url,
      origin: safeOrigin(params.url),
      resolve,
      reject,
      cleanup: () => {
        clearTimeout(timer);
        params.signal?.removeEventListener("abort", onAbort);
      },
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });
    params.pendingOpens.push(entry);
    params.openBrowserTab(params.url);
  });
}

export function resolveMatchingPendingOpen(
  pendingOpens: PendingOpenRequest[],
  guestId: number,
  guestUrl: string
): boolean {
  const guestOrigin = safeOrigin(guestUrl);
  let matchIdx = pendingOpens.findIndex(
    (p) => guestUrl && (p.url === guestUrl || (guestOrigin && p.origin === guestOrigin))
  );
  if (matchIdx === -1 && (!guestUrl || guestUrl === "about:blank") && pendingOpens.length > 0) {
    matchIdx = 0;
  }
  if (matchIdx < 0) return false;
  const [pending] = pendingOpens.splice(matchIdx, 1);
  if (!pending) return false;
  pending.cleanup();
  pending.resolve(guestId);
  return true;
}

export function rejectPendingOpensForSession(
  pendingOpens: PendingOpenRequest[],
  sessionId: string,
  reason: string
): void {
  for (let i = pendingOpens.length - 1; i >= 0; i -= 1) {
    if (pendingOpens[i]?.sessionId === sessionId) {
      const [p] = pendingOpens.splice(i, 1);
      if (p) {
        p.cleanup();
        p.reject(new Error(reason));
      }
    }
  }
}
