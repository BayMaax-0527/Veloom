import { buildHostWindowCsp } from "@veloom/shared/HtmlPreviewCsp.js";
import { t } from "@veloom/shared/I18nRuntime.js";
import { app, type BrowserWindow, session } from "electron";
import {
  ALLOWED_BROWSER_BRIDGE_PARTITION,
  GuestPopupGuard,
  sanitizeBrowserDownloadFilename,
} from "./BrowserBridgePolicy.js";
import { isBlockedBrowserSubresourceUrl } from "./BrowserDownloadGuard.js";
import { resolveTrustedDevUrl } from "./CrashGuardPolicy.js";
import {
  buildLocalHtmlPreviewPartition,
  extractActiveLocalHtmlPreviewToken,
  extractLocalHtmlPreviewToken,
  LOCAL_HTML_PREVIEW_PARTITION_PREFIX,
} from "./LocalHtmlPreviewServer.js";
import type { MainRuntime } from "./MainRuntime.js";
import { sendEvent } from "./MainRuntimeWorkspace.js";
import { isAllowedGuestUrl } from "./MediaSession.js";
import { guardSurfaceNavigation } from "./SurfaceSandbox.js";

const ALLOWED_WEBVIEW_PARTITIONS = new Set(["persist:veloom-browser"]);
const LOCAL_HTML_PREVIEW_PARTITION_RE = /^veloom-html-preview-[a-f0-9]{32}$/;
const GUEST_POPUP_GESTURE_INPUT_TYPES = new Set([
  "mouseDown",
  "pointerDown",
  "touchStart",
  "keyDown",
  "rawKeyDown",
]);

const hardenedWebviewPartitions = new Set<string>();
const localPreviewSessionPartitions = new WeakMap<Electron.Session, string>();
const localPreviewPartitionRefCounts = new Map<string, number>();
const attachedWebviewHosts = new WeakSet<Electron.WebContents>();
const guardedSurfaceContents = new WeakSet<Electron.WebContents>();
const runtimeWebviewStates = new WeakMap<
  MainRuntime,
  {
    guestPopupGuard: GuestPopupGuard;
    activeBrowserGuests: Set<number>;
  }
>();

let hostSessionCspInstalled = false;

export interface AttachHardenedWebviewHostOptions {
  /**
   * Optional callback invoked when a browser guest requests opening a permitted popup URL.
   * Defaults to `sendEvent(rt, { type: "browser_open_url", url })`.
   */
  onOpenBrowserUrl?: (url: string) => void;
}

function getRuntimeWebviewState(rt: MainRuntime): {
  guestPopupGuard: GuestPopupGuard;
  activeBrowserGuests: Set<number>;
} {
  let state = runtimeWebviewStates.get(rt);
  if (!state) {
    state = {
      guestPopupGuard: new GuestPopupGuard(),
      activeBrowserGuests: new Set<number>(),
    };
    runtimeWebviewStates.set(rt, state);
  }
  return state;
}

export function installHostSessionCsp(): void {
  if (hostSessionCspInstalled) return;
  hostSessionCspInstalled = true;
  const devUrl = resolveTrustedDevUrl(app.isPackaged);
  const cspHeader = buildHostWindowCsp({ devUrl });
  let devOrigin: string | null = null;
  if (devUrl) {
    try {
      devOrigin = new URL(devUrl).origin;
    } catch {
      devOrigin = null;
    }
  }
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    let matchesDevOrigin = false;
    if (devOrigin !== null) {
      try {
        matchesDevOrigin = new URL(details.url).origin === devOrigin;
      } catch {
        matchesDevOrigin = false;
      }
    }
    const isHostAsset = details.url.startsWith("file://") || matchesDevOrigin;
    if (!isHostAsset) {
      callback({ responseHeaders: details.responseHeaders });
      return;
    }
    const headers: Record<string, string | string[]> = { ...(details.responseHeaders ?? {}) };
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "content-security-policy") delete headers[key];
    }
    headers["Content-Security-Policy"] = [cspHeader];
    callback({ responseHeaders: headers });
  });
}

export function ensureHardenedGuestPartition(partitionName: string, rt: MainRuntime): void {
  if (hardenedWebviewPartitions.has(partitionName)) return;
  hardenedWebviewPartitions.add(partitionName);
  const isLocalPreviewPartition = LOCAL_HTML_PREVIEW_PARTITION_RE.test(partitionName);
  const guestSession = isLocalPreviewPartition
    ? session.fromPartition(partitionName, { cache: false })
    : session.fromPartition(partitionName);
  guestSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  guestSession.setPermissionCheckHandler(() => false);
  if (isLocalPreviewPartition) {
    localPreviewSessionPartitions.set(guestSession, partitionName);
    const allowedToken = partitionName.slice(LOCAL_HTML_PREVIEW_PARTITION_PREFIX.length);
    guestSession.on("will-download", (event) => {
      event.preventDefault();
    });
    guestSession.webRequest.onBeforeRequest((details, callback) => {
      const reqUrl = details.url;
      if (
        reqUrl === "about:blank" ||
        reqUrl.startsWith("data:") ||
        reqUrl.startsWith("blob:") ||
        extractActiveLocalHtmlPreviewToken(reqUrl) === allowedToken
      ) {
        callback({ cancel: false });
        return;
      }
      callback({ cancel: true });
    });
    return;
  }
  guestSession.webRequest.onBeforeRequest((details, callback) => {
    const guestId =
      typeof details.webContentsId === "number" && details.webContentsId > 0 ? details.webContentsId : null;
    const approvedHosts =
      guestId !== null && rt.browserBridge
        ? rt.browserBridge.getApprovedPrivateHostsForGuest(guestId)
        : undefined;
    if (isBlockedBrowserSubresourceUrl(details.url, approvedHosts)) {
      callback({ cancel: true });
      return;
    }
    callback({ cancel: false });
  });
  guestSession.on("will-download", (_event, item, webContents) => {
    const id = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const rawFileName = item.getFilename() || t("rt.download.fallbackName");
    const safeFileName = sanitizeBrowserDownloadFilename(rawFileName);
    const guestId = webContents && !webContents.isDestroyed() ? webContents.id : null;
    const emit = (state: "progressing" | "completed" | "cancelled" | "interrupted") => {
      const savePath = item.getSavePath() || undefined;
      sendEvent(rt, {
        type: "browser_download_updated",
        id,
        fileName: safeFileName,
        savePath,
        receivedBytes: item.getReceivedBytes(),
        totalBytes: item.getTotalBytes(),
        state,
      });
    };
    const managedRes =
      guestId !== null && rt.browserBridge
        ? rt.browserBridge.handleManagedDownload(guestId, item)
        : { managed: false, blocked: false };
    if (managedRes.blocked) {
      emit("cancelled");
      return;
    }
    if (!managedRes.managed && typeof item.setSaveDialogOptions === "function") {
      try {
        item.setSaveDialogOptions({ defaultPath: safeFileName });
      } catch {
        // ignore if save path is already configured
      }
    }
    emit("progressing");
    item.on("updated", (_e, state) => {
      emit(state === "interrupted" ? "interrupted" : "progressing");
    });
    item.once("done", (_e, state) => {
      emit(state === "completed" ? "completed" : state === "cancelled" ? "cancelled" : "interrupted");
    });
  });
}

/**
 * Hardens embedded `<webview>` guests attached to a trusted Veloom host BrowserWindow
 * (main window or detached workbench window): enforces URL allowlisting, partition
 * isolation, SSRF/download guards, BrowserBridge guest registration, and popup gating.
 */
export function attachHardenedWebviewHost(
  rt: MainRuntime,
  win: BrowserWindow,
  options?: AttachHardenedWebviewHostOptions
): void {
  const hostContents = win.webContents;
  if (attachedWebviewHosts.has(hostContents)) return;
  attachedWebviewHosts.add(hostContents);

  const { guestPopupGuard, activeBrowserGuests } = getRuntimeWebviewState(rt);
  const openBrowserUrl =
    options?.onOpenBrowserUrl ?? ((url: string) => sendEvent(rt, { type: "browser_open_url", url }));

  hostContents.on("will-attach-webview", (event, webPreferences, params) => {
    const src = typeof params.src === "string" ? params.src : "about:blank";
    if (src && !isAllowedGuestUrl(src)) {
      event.preventDefault();
      return;
    }
    const requestedPartition = typeof params.partition === "string" ? params.partition : "";
    const previewToken = src ? extractActiveLocalHtmlPreviewToken(src) : null;
    const resolvedPartition = previewToken
      ? buildLocalHtmlPreviewPartition(previewToken)
      : ALLOWED_WEBVIEW_PARTITIONS.has(requestedPartition)
        ? requestedPartition
        : ALLOWED_BROWSER_BRIDGE_PARTITION;
    ensureHardenedGuestPartition(resolvedPartition, rt);
    delete webPreferences.preload;
    Object.assign(webPreferences, {
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      plugins: false,
      navigateOnDragDrop: false,
      partition: resolvedPartition,
    });
  });

  hostContents.on("did-attach-webview", (_event, guest) => {
    const browserSession = session.fromPartition(ALLOWED_BROWSER_BRIDGE_PARTITION);
    // Capture guestSession eagerly before `destroyed` fires so teardown never throws synchronously.
    const guestSession = guest.session;
    const isBrowserPartition = guestSession === browserSession;
    const guestId = guest.id;
    let previewToken: string | null = null;

    if (isBrowserPartition) {
      activeBrowserGuests.add(guestId);
      rt.browserBridge?.registerGuest(guest, ALLOWED_BROWSER_BRIDGE_PARTITION);
      const recordPhysicalGesture = (inputType?: string) => {
        if (!inputType || !GUEST_POPUP_GESTURE_INPUT_TYPES.has(inputType)) return;
        if (rt.browserBridge?.isGuestDispatchingCdpInput(guestId)) return;
        guestPopupGuard.recordUserGesture(guestId);
      };
      guest.on("input-event", (_e, inputEvent) => {
        recordPhysicalGesture((inputEvent as { type?: string } | undefined)?.type);
      });
      guest.on("before-input-event", (_e, input) => {
        recordPhysicalGesture(input?.type);
      });
      guest.once("destroyed", () => {
        activeBrowserGuests.delete(guestId);
        guestPopupGuard.clearGuest(guestId);
      });
    } else {
      const partitionName = localPreviewSessionPartitions.get(guestSession);
      if (partitionName) {
        localPreviewPartitionRefCounts.set(
          partitionName,
          (localPreviewPartitionRefCounts.get(partitionName) ?? 0) + 1
        );
      }
      previewToken = extractActiveLocalHtmlPreviewToken(guest.getURL());
      guest.once("destroyed", () => {
        if (!partitionName) {
          void guestSession.clearStorageData().catch(() => {});
          return;
        }
        const remaining = (localPreviewPartitionRefCounts.get(partitionName) ?? 1) - 1;
        if (remaining > 0) {
          localPreviewPartitionRefCounts.set(partitionName, remaining);
          return;
        }
        localPreviewPartitionRefCounts.delete(partitionName);
        hardenedWebviewPartitions.delete(partitionName);
        void guestSession.clearStorageData().catch(() => {});
      });
    }

    guest.on("will-attach-webview", (e) => e.preventDefault());
    if (isBrowserPartition) {
      guest.on("render-process-gone", () => {
        try {
          if (guest.debugger.isAttached()) guest.debugger.detach();
        } catch {
          // ignore
        }
        const bridgeState = rt.browserBridge?.getState?.();
        if (
          !bridgeState ||
          bridgeState.tabWebContentsId === null ||
          bridgeState.tabWebContentsId === guestId
        ) {
          rt.browserBridge?.cancelControl?.();
        }
      });
    }

    const guardGuestNav = (e: { preventDefault: () => void }, url: string) => {
      if (!isAllowedGuestUrl(url)) {
        e.preventDefault();
        return;
      }
      if (!isBrowserPartition) {
        if (url === "about:blank") return;
        const nextToken = extractActiveLocalHtmlPreviewToken(url);
        if (!previewToken && nextToken) {
          previewToken = nextToken;
          return;
        }
        if (!nextToken || nextToken !== previewToken) {
          e.preventDefault();
        }
        return;
      }
      if (extractLocalHtmlPreviewToken(url) !== null) {
        e.preventDefault();
        return;
      }
      if (rt.browserBridge) {
        const navPolicy = rt.browserBridge.checkGuestNavigationAllowed(guestId, url);
        if (!navPolicy.allowed) {
          e.preventDefault();
        }
      }
    };

    guest.on("will-navigate", guardGuestNav);
    guest.on("will-redirect", guardGuestNav);
    guest.on("will-frame-navigate", (e) => {
      if (typeof e.url === "string") guardGuestNav(e, e.url);
    });

    guest.setWindowOpenHandler(({ url }) => {
      if (!isBrowserPartition) return { action: "deny" };
      const decision = guestPopupGuard.evaluatePopup({
        guestId,
        targetUrl: url,
        sourceUrl: guest.getURL(),
        activeBrowserTabCount: activeBrowserGuests.size,
        mainWindowActive: Boolean(!win.isDestroyed() && win.isVisible() && win.isFocused()),
        guestFocused: guest.isFocused(),
        isPreviewPartition: false,
      });
      if (decision.allowed) {
        openBrowserUrl(decision.safeUrl);
      }
      return { action: "deny" };
    });
  });
}

/**
 * Installs full host-window security (session CSP, sandboxed surface frame navigation guard,
 * and hardened `<webview>` guest guard) on a trusted Veloom BrowserWindow.
 */
export function installHostWindowSecurity(
  rt: MainRuntime,
  win: BrowserWindow,
  options?: AttachHardenedWebviewHostOptions
): void {
  installHostSessionCsp();
  const hostContents = win.webContents;
  if (!guardedSurfaceContents.has(hostContents)) {
    guardedSurfaceContents.add(hostContents);
    guardSurfaceNavigation(hostContents);
  }
  attachHardenedWebviewHost(rt, win, options);
}
