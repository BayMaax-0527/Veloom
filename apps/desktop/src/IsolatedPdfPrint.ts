import { randomUUID } from "node:crypto";
import { BrowserWindow, session } from "electron";

export const ISOLATED_PDF_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:;";

/**
 * Injects strict offline CSP into HTML so isolated PDF printing can never fetch remote
 * stylesheets, scripts, fonts, or images.
 */
export function buildIsolatedPdfHtml(rawHtml: string): string {
  const cspTag = `<meta http-equiv="Content-Security-Policy" content="${ISOLATED_PDF_CSP}">`;
  const source = String(rawHtml ?? "");
  let injectedHead = false;
  const isolatedHtml = source.replace(/<!--[\s\S]*?-->|<head\b[^>]*>/gi, (match) => {
    if (injectedHead || match.startsWith("<!--")) return match;
    injectedHead = true;
    return `${match}${cspTag}`;
  });
  return injectedHead
    ? isolatedHtml
    : `<!doctype html><html><head><meta charset="utf-8">${cspTag}</head><body>${source}</body></html>`;
}

/**
 * Renders self-contained HTML to PDF bytes inside a zero-JS, zero-network ephemeral
 * BrowserWindow partition. Waits for load and inline data-URI asset decode before printing.
 */
export async function printHtmlToPdfBuffer(rawHtml: string): Promise<Buffer> {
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
    width: 960,
    height: 1200,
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
    const pdfBytes = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: "A4",
      margins: { top: 0.6, bottom: 0.6, left: 0.6, right: 0.6 },
    });
    return Buffer.from(pdfBytes);
  } finally {
    if (!win.isDestroyed()) win.destroy();
    await pdfSession.clearStorageData().catch(() => {});
  }
}
