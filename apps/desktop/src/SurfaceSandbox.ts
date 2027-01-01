import { randomUUID } from "node:crypto";
import {
  buildSandboxHtmlDocument,
  buildSandboxResponseCsp,
  parseSandboxRequestUrl,
  type SurfaceAppOptions,
} from "@veloom/shared/HtmlPreviewCsp.js";
import { protocol, session, type WebContents } from "electron";

const prefix = "veloom-app://sandbox/";
const APP_MAX_BYTES = 256 * 1024;
const RAW_MAX_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_ENTRIES = 64;
const MAX_PENDING_BYTES = 64 * 1024 * 1024;

interface PendingSandboxEntry {
  html: string;
  bytes: number;
  senderId: number;
  mode: "app" | "raw";
  inlineStage: boolean;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, PendingSandboxEntry>();
let pendingTotalBytes = 0;

function deletePending(url: string): PendingSandboxEntry | undefined {
  const entry = pending.get(url);
  if (!entry) return undefined;
  clearTimeout(entry.timer);
  pending.delete(url);
  pendingTotalBytes = Math.max(0, pendingTotalBytes - entry.bytes);
  return entry;
}

export { buildSandboxHtmlDocument, buildSandboxResponseCsp, parseSandboxRequestUrl };

export function prepareSurfaceApp(senderId: number, html: string, options?: SurfaceAppOptions) {
  const mode: "app" | "raw" = options?.mode === "raw" ? "raw" : "app";
  const inlineStage = Boolean(options?.inlineStage);
  const maxBytes = mode === "raw" ? RAW_MAX_BYTES : APP_MAX_BYTES;
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > maxBytes) {
    throw Error("离线应用体积超过安全上限");
  }
  while (pending.size >= MAX_PENDING_ENTRIES || pendingTotalBytes + bytes > MAX_PENDING_BYTES) {
    const oldestKey = pending.keys().next().value;
    if (!oldestKey) break;
    deletePending(oldestKey);
  }
  installRequestGuard();
  const url = prefix + randomUUID();
  const timer = setTimeout(() => {
    deletePending(url);
  }, 15_000);
  timer.unref();
  pending.set(url, { html, bytes, senderId, mode, inlineStage, timer });
  pendingTotalBytes += bytes;
  return url;
}

function isSandboxFrameUrl(url: string | undefined): boolean {
  if (!url) return false;
  const lower = url.trim().toLowerCase();
  return lower.startsWith(prefix) || lower.startsWith("about:srcdoc") || lower.startsWith("data:");
}

function isFromSandboxFrame(frame: Electron.WebFrameMain | null | undefined, referrer?: string): boolean {
  if (isSandboxFrameUrl(referrer)) return true;
  let cur = frame;
  let depth = 0;
  while (cur && depth < 16) {
    if (isSandboxFrameUrl(cur.url) || cur.parent) return true;
    cur = cur.parent;
    depth += 1;
  }
  return false;
}

export function installSurfaceSandbox() {
  installRequestGuard();
  protocol.handle("veloom-app", (request) => {
    if (request.method !== "GET") return new Response(null, { status: 404 });
    const parsed = parseSandboxRequestUrl(request.url);
    if (!parsed) return new Response(null, { status: 404 });
    const entry = deletePending(parsed.baseUrl);
    if (!entry) return new Response(null, { status: 404 });
    return new Response(buildSandboxHtmlDocument({ ...entry, noscript: parsed.noscript }), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": buildSandboxResponseCsp(parsed.noscript),
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-DNS-Prefetch-Control": "off",
        "Permissions-Policy":
          "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), display-capture=(), usb=(), serial=(), payment=()",
      },
    });
  });
}

// Electron allows only one onBeforeRequest handler on a session.
let guarding = false;
let mediaRequestGuard: ((rawUrl: string, webContentsId: number) => boolean) | null = null;

export function setVeloomMediaRequestGuard(
  guard: ((rawUrl: string, webContentsId: number) => boolean) | null
): void {
  mediaRequestGuard = guard;
  installRequestGuard();
}

function installRequestGuard() {
  if (guarding) return;
  session.defaultSession.webRequest.onBeforeRequest((d, respond) => {
    const urlLower = d.url.trim().toLowerCase();
    if (urlLower.startsWith("veloom-app:")) {
      const parsed = parseSandboxRequestUrl(d.url);
      const item = parsed ? pending.get(parsed.baseUrl) : undefined;
      respond({ cancel: !item || item.senderId !== d.webContentsId || d.resourceType !== "subFrame" });
      return;
    }
    // Block about:srcdoc, data:, veloom-media:, and any external/non-allowed protocol subframe navigations.
    if (d.resourceType === "subFrame") {
      respond({ cancel: urlLower !== "about:blank" });
      return;
    }
    let fromApp = true;
    try {
      fromApp = isFromSandboxFrame(d.frame, d.referrer);
    } catch {
      // A detached frame has no valid network authority.
    }
    if (fromApp) {
      // Sandboxed offline apps may only access inline data: or blob: subresources
      // (blocking veloom-media://, file://, http(s)://, and all other external/custom protocols).
      respond({ cancel: !urlLower.startsWith("data:") && !urlLower.startsWith("blob:") });
      return;
    }
    if (urlLower.startsWith("veloom-media:") && mediaRequestGuard) {
      let allowed = false;
      if (typeof d.webContentsId === "number") {
        try {
          allowed = mediaRequestGuard(d.url, d.webContentsId);
        } catch {
          allowed = false;
        }
      }
      respond({ cancel: !allowed });
      return;
    }
    respond({ cancel: false });
  });
  guarding = true;
}

export function guardSurfaceNavigation(contents: WebContents) {
  contents.on("will-frame-navigate", (event) => {
    const urlLower = event.url.trim().toLowerCase();
    if (event.isMainFrame) {
      if (
        urlLower.startsWith("veloom-app:") ||
        urlLower.startsWith("veloom-media:") ||
        urlLower.startsWith("about:srcdoc") ||
        urlLower.startsWith("data:")
      ) {
        event.preventDefault();
      }
      return;
    }
    const initiatorIsSandbox = isSandboxFrameUrl(event.initiator?.url);
    if (initiatorIsSandbox) {
      event.preventDefault();
      return;
    }
    if (urlLower === "about:blank") {
      return;
    }
    if (
      urlLower.startsWith("about:srcdoc") ||
      urlLower.startsWith("data:") ||
      urlLower.startsWith("veloom-media:")
    ) {
      event.preventDefault();
      return;
    }
    if (urlLower.startsWith(prefix)) {
      // Allow host-initiated iframe.src live updates only when targeting a fresh pending token owned by this host.
      const parsed = parseSandboxRequestUrl(event.url);
      const nextPending = parsed ? pending.get(parsed.baseUrl) : undefined;
      if (!nextPending || nextPending.senderId !== contents.id) {
        event.preventDefault();
      }
      return;
    }
    // Block any other external or non-allowed protocol subframe navigations inside host windows.
    event.preventDefault();
  });
}
