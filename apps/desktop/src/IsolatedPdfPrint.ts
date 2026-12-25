import { randomUUID } from "node:crypto";
import { BrowserWindow, session } from "electron";
import { buildIsolatedPdfHtml, ISOLATED_PDF_CSP } from "@veloom/shared/HtmlPreviewCsp.js";

export { buildIsolatedPdfHtml, ISOLATED_PDF_CSP };

async function withIsolatedStaticWindow<T>(
  rawHtml: string,
  width: number,
  height: number,
  fn: (win: BrowserWindow) => Promise<T>
): Promise<T> {
  const partitionName = `veloom-pdf-export-${randomUUID()}`;
  const pdfSession = session.fromPartition(partitionName);
  pdfSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  pdfSession.setPermissionCheckHandler(() => false);
  pdfSession.webRequest.onBeforeRequest((details, callback) => {
    const url = details.url || "";
    callback({ cancel: !(url.startsWith("data:") || url === "about:blank") });
  });
  const win = new BrowserWindow({
    show: false,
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
      partition: partitionName,
    },
  });
  try {
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    win.webContents.on("will-redirect", (event) => event.preventDefault());
    const finalHtml = buildIsolatedPdfHtml(rawHtml);
    const loaded = new Promise<void>((resolve) => {
      win.webContents.once("did-finish-load", () => resolve());
    });
    await win.loadURL(
      `data:text/html;charset=utf-8;base64,${Buffer.from(finalHtml, "utf8").toString("base64")}`
    );
    await loaded;
    // Allow Chromium compositor one frame to decode inline data: images & embedded fonts.
    await new Promise((resolve) => setTimeout(resolve, 60));
    return await fn(win);
  } finally {
    if (!win.isDestroyed()) win.destroy();
    await pdfSession.clearStorageData().catch(() => {});
  }
}

/**
 * Renders self-contained HTML to PDF bytes inside a zero-JS, zero-network ephemeral
 * BrowserWindow partition. Waits for load and inline data-URI asset decode before printing.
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
 * zero-JS, zero-network ephemeral BrowserWindow. Uses CDP captureBeyondViewport so tall
 * Markdown / HTML documents capture cleanly without running page JavaScript.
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
      const shot = (await dbg.sendCommand("Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: clipWidth, height: clipHeight, scale: 2 },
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
