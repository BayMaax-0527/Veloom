import { randomUUID } from "node:crypto";
import { buildIsolatedPdfHtml, ISOLATED_PDF_CSP } from "@veloom/shared/HtmlPreviewCsp.js";
import { BrowserWindow, session } from "electron";

export { buildIsolatedPdfHtml, ISOLATED_PDF_CSP };

const EXPORT_PARTITION_NAME = "veloom-isolated-export";
const EXPORT_SCHEME = "veloom-export";
const EXPORT_URL_PREFIX = `${EXPORT_SCHEME}://render/`;
const LOAD_TIMEOUT_MS = 30_000;
const MAX_PNG_TEXTURE_DIM = 16_000;

let exportSessionConfigured = false;
const pendingExportDocs = new Map<string, string>();
let exportQueue: Promise<unknown> = Promise.resolve();

function ensureExportSession(): Electron.Session {
  const exportSession = session.fromPartition(EXPORT_PARTITION_NAME);
  if (!exportSessionConfigured) {
    exportSessionConfigured = true;
    exportSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    exportSession.setPermissionCheckHandler(() => false);
    exportSession.webRequest.onBeforeRequest((details, callback) => {
      const url = details.url || "";
      const allowed = url.startsWith(EXPORT_URL_PREFIX) || url.startsWith("data:") || url === "about:blank";
      callback({ cancel: !allowed });
    });
    exportSession.protocol.handle(EXPORT_SCHEME, (request) => {
      if (request.method !== "GET") return new Response(null, { status: 405 });
      const html = pendingExportDocs.get(request.url);
      if (html === undefined) return new Response(null, { status: 404 });
      pendingExportDocs.delete(request.url);
      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": ISOLATED_PDF_CSP,
          "Cache-Control": "no-store",
        },
      });
    });
  }
  return exportSession;
}

async function withIsolatedStaticWindow<T>(
  rawHtml: string,
  width: number,
  height: number,
  fn: (win: BrowserWindow) => Promise<T>,
  signal?: AbortSignal,
  snapshot = false
): Promise<T> {
  const run = async (): Promise<T> => {
    signal?.throwIfAborted();
    const exportSession = ensureExportSession();
    const docUrl = `${EXPORT_URL_PREFIX}${randomUUID()}`;
    const finalHtml = buildIsolatedPdfHtml(rawHtml);
    pendingExportDocs.set(docUrl, finalHtml);

    const win = new BrowserWindow({
      show: false,
      ...(snapshot ? { frame: false, enableLargerThanScreen: true, useContentSize: true } : {}),
      width,
      height,
      backgroundColor: "#ffffff",
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        partition: EXPORT_PARTITION_NAME,
      },
    });
    const cancel = () => {
      if (!win.isDestroyed()) win.destroy();
    };
    signal?.addEventListener("abort", cancel, { once: true });
    let cleanupLoad: (() => void) | undefined;
    try {
      signal?.throwIfAborted();
      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      win.webContents.on("will-navigate", (event, url) => {
        if (url !== docUrl) event.preventDefault();
      });
      win.webContents.on("will-redirect", (event) => event.preventDefault());

      const loaded = new Promise<void>((resolveLoad, rejectLoad) => {
        const timer = setTimeout(() => {
          cleanup();
          rejectLoad(new Error("导出渲染超时"));
        }, LOAD_TIMEOUT_MS);
        timer.unref?.();
        const cleanup = () => {
          clearTimeout(timer);
          if (!win.isDestroyed()) {
            win.webContents.off("did-finish-load", onFinish);
            win.webContents.off("did-fail-load", onFail);
            win.webContents.off("render-process-gone", onGone);
          }
        };
        cleanupLoad = cleanup;
        const onFinish = () => {
          cleanup();
          resolveLoad();
        };
        const onFail = (
          _e: Electron.Event,
          code: number,
          desc: string,
          _url: string,
          isMainFrame: boolean
        ) => {
          if (!isMainFrame) return;
          cleanup();
          rejectLoad(new Error(`导出页面加载失败 (${code}: ${desc})`));
        };
        const onGone = () => {
          cleanup();
          rejectLoad(new Error("导出渲染进程异常退出"));
        };
        win.webContents.once("did-finish-load", onFinish);
        win.webContents.on("did-fail-load", onFail);
        win.webContents.once("render-process-gone", onGone);
      });

      const loadUrlPromise = win.loadURL(docUrl);
      loaded.catch(() => {});
      loadUrlPromise.catch(() => {});
      await Promise.all([loadUrlPromise, loaded]);
      signal?.throwIfAborted();
      // Allow Chromium compositor one frame to decode inline data: images & embedded fonts.
      if (!snapshot) await new Promise((resolve) => setTimeout(resolve, 60));
      signal?.throwIfAborted();
      return await fn(win);
    } finally {
      signal?.removeEventListener("abort", cancel);
      cleanupLoad?.();
      pendingExportDocs.delete(docUrl);
      if (!win.isDestroyed()) win.destroy();
      await exportSession.clearStorageData().catch(() => {});
    }
  };

  const next = exportQueue.then(run, run);
  exportQueue = next.catch(() => {});
  return next;
}

/**
 * Renders self-contained HTML to PDF bytes inside a zero-JS, zero-network ephemeral
 * BrowserWindow on a shared non-persistent export partition.
 */
export async function printHtmlToPdfBuffer(rawHtml: string): Promise<Buffer> {
  return withIsolatedStaticWindow(rawHtml, 960, 1200, async (win) => {
    const pdfBytes = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: "A4",
      margins: { top: 0.6, bottom: 0.6, left: 0.6, right: 0.6 },
    });
    return Buffer.from(pdfBytes);
  });
}

/**
 * Renders self-contained HTML to a crisp full-length PNG image inside the exact same
 * zero-JS, zero-network ephemeral BrowserWindow. Automatically scales DPR to keep
 * output strictly under Chromium's 16,384 px GPU texture limit.
 */
export async function captureHtmlToPngBuffer(
  rawHtml: string,
  options?: { width?: number; maxHeight?: number }
): Promise<Buffer> {
  const width = Math.max(480, Math.min(1600, Math.round(options?.width ?? 960)));
  const maxHeight = Math.max(800, Math.min(12000, Math.round(options?.maxHeight ?? 10000)));
  return withIsolatedStaticWindow(rawHtml, width, 1200, async (win) => {
    const dbg = win.webContents.debugger;
    try {
      dbg.attach("1.3");
      const metrics = (await dbg.sendCommand("Page.getLayoutMetrics")) as {
        cssContentSize?: { width?: number; height?: number };
        contentSize?: { width?: number; height?: number };
      };
      const content = metrics.cssContentSize ?? metrics.contentSize;
      const clipWidth = Math.max(width, Math.min(1600, Math.ceil(content?.width ?? width)));
      const clipHeight = Math.max(240, Math.min(maxHeight, Math.ceil(content?.height ?? 1200)));
      const scale = clipHeight * 2 <= MAX_PNG_TEXTURE_DIM && clipWidth * 2 <= MAX_PNG_TEXTURE_DIM ? 2 : 1;
      const shot = (await dbg.sendCommand("Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: clipWidth, height: clipHeight, scale },
      })) as { data: string };
      return Buffer.from(shot.data, "base64");
    } catch {
      const image = await win.webContents.capturePage();
      return image.toPNG();
    } finally {
      try {
        if (dbg.isAttached()) dbg.detach();
      } catch {
        // ignore
      }
    }
  });
}

// Static documents have no page scripts. DevTools only waits for layout and
// decodes local resources, without executing any document-supplied code.
async function withSnapshotWindow<T>(
  html: string,
  width: number,
  height: number,
  signal: AbortSignal | undefined,
  read: (win: BrowserWindow) => Promise<T>
) {
  signal?.throwIfAborted();
  return withIsolatedStaticWindow(
    html,
    Math.ceil(width),
    Math.ceil(height),
    async (win) => {
      const dbg = win.webContents.debugger;
      dbg.attach("1.3");
      try {
        signal?.throwIfAborted();
        await dbg.sendCommand("Runtime.evaluate", {
          expression:
            "Promise.all([document.fonts.ready, ...Array.from(document.images, img => img.decode().catch(() => undefined))]).then(()=>document.documentElement.getBoundingClientRect().width)",
          awaitPromise: true,
          returnByValue: true,
        });
        signal?.throwIfAborted();
        return await read(win);
      } finally {
        if (!win.isDestroyed() && dbg.isAttached()) dbg.detach();
      }
    },
    signal,
    true
  );
}

export async function measureSnapshotWidth(
  rawHtml: string,
  width: number,
  height: number,
  signal?: AbortSignal
): Promise<number> {
  return withSnapshotWindow(rawHtml, width, height, signal, async (win) => {
    const metrics = await win.webContents.debugger.sendCommand("Page.getLayoutMetrics");
    return (metrics.cssContentSize ?? metrics.contentSize).width;
  });
}

export async function captureSnapshotPage(
  page: { width: number; height: number; html: string },
  dpi: number,
  signal?: AbortSignal
): Promise<Buffer> {
  const { width, height, html } = page;
  const scale = Math.min(dpi / 96, MAX_PNG_TEXTURE_DIM / Math.max(width, height));
  return withSnapshotWindow(html, width, height, signal, async (win) => {
    const contents = win.webContents;
    const physicalWidth = Math.round(width * scale);
    const physicalHeight = Math.round(height * scale);
    const ratio = await contents.debugger.sendCommand("Runtime.evaluate", {
      expression: "window.devicePixelRatio",
      returnByValue: true,
    });
    const density = Number(ratio.result.value);
    const [visibleWidth, visibleHeight] = win.getContentSize();
    signal?.throwIfAborted();
    if (
      visibleWidth >= width &&
      visibleHeight >= height &&
      density >= scale &&
      Math.max(width, height) * density < MAX_PNG_TEXTURE_DIM
    ) {
      const image = await contents.capturePage();
      signal?.throwIfAborted();
      if (!image.isEmpty()) {
        return image.resize({ width: physicalWidth, height: physicalHeight, quality: "best" }).toPNG();
      }
    }
    // A display with lower density than the requested DPI needs a new raster,
    // as does a page beyond the platform window bounds.
    const shot = await contents.debugger.sendCommand("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width, height, scale: scale / density },
    });
    signal?.throwIfAborted();
    return Buffer.from(shot.data, "base64");
  });
}
