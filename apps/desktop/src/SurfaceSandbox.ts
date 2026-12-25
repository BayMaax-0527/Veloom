import { randomUUID } from "node:crypto";
import { protocol, session, type WebContents } from "electron";
import {
  buildSandboxHtmlDocument,
  SRC_DOC_PREVIEW_CSP,
  type SurfaceAppOptions,
} from "@veloom/shared/HtmlPreviewCsp.js";

const prefix = "veloom-app://sandbox/";
const APP_MAX_BYTES = 256 * 1024;
const RAW_MAX_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_ENTRIES = 64;

interface PendingSandboxEntry {
  html: string;
  senderId: number;
  mode: "app" | "raw";
  inlineStage: boolean;
}

const pending = new Map<string, PendingSandboxEntry>();

export { buildSandboxHtmlDocument };

export function prepareSurfaceApp(senderId: number, html: string, options?: SurfaceAppOptions) {
  const mode: "app" | "raw" = options?.mode === "raw" ? "raw" : "app";
  const inlineStage = Boolean(options?.inlineStage);
  const maxBytes = mode === "raw" ? RAW_MAX_BYTES : APP_MAX_BYTES;
  if (Buffer.byteLength(html, "utf8") > maxBytes || pending.size >= MAX_PENDING_ENTRIES) {
    throw Error("离线应用过大或待加载的页面过多");
  }
  installRequestGuard();
  const url = prefix + randomUUID();
  pending.set(url, { html, senderId, mode, inlineStage });
  setTimeout(() => pending.delete(url), 15000).unref();
  return url;
}

export function installSurfaceSandbox() {
  protocol.handle("veloom-app", (request) => {
    const entry = pending.get(request.url);
    if (!entry || request.method !== "GET") return new Response(null, { status: 404 });
    pending.delete(request.url);
    return new Response(buildSandboxHtmlDocument(entry), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          SRC_DOC_PREVIEW_CSP +
          " sandbox allow-scripts allow-forms; frame-src 'none'; worker-src 'none'; object-src 'none';",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-DNS-Prefetch-Control": "off",
        "Permissions-Policy":
          "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), display-capture=(), usb=(), serial=(), payment=()",
      },
    });
  });
}

// Electron allows only one onBeforeRequest handler on a session. Keep the
// default session untouched until a user actually starts an offline app.
let guarding = false;
function installRequestGuard() {
  if (guarding) return;
  session.defaultSession.webRequest.onBeforeRequest((d, respond) => {
    if (d.url.startsWith("veloom-app:")) {
      const item = pending.get(d.url);
      respond({ cancel: !item || item.senderId !== d.webContentsId || d.resourceType !== "subFrame" });
      return;
    }
    let fromApp = true;
    try {
      fromApp = !!d.frame?.url.startsWith(prefix) || d.referrer.startsWith(prefix);
    } catch {
      // A detached frame has no valid network authority.
    }
    respond({ cancel: fromApp && !d.url.startsWith("data:") && !d.url.startsWith("blob:") });
  });
  guarding = true;
}

export function guardSurfaceNavigation(contents: WebContents) {
  contents.on("will-frame-navigate", (event) => {
    if (
      event.frame?.url.startsWith(prefix) ||
      event.initiator?.url.startsWith(prefix) ||
      (event.isMainFrame && event.url.startsWith("veloom-app:"))
    )
      event.preventDefault();
  });
}
