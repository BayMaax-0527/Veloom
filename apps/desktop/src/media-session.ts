import { createReadStream, existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { BrowserWindow, protocol, session, shell, webContents, type WebContents } from "electron";
import {
  findMediaPortalById,
  isImageMediaExt,
  isVideoMediaExt,
  MEDIA_ARCHIVE_SUBDIRS,
  MEDIA_PORTAL_PARTITION,
  type MediaDownloadNotice,
  type MediaPortalContextPayload,
  type MediaPortalKind,
} from "../../../packages/shared/src/media-portals.js";

const MEDIA_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".ogv": "video/ogg",
};

const EXT_BY_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "video/x-m4v": ".m4v",
  "video/ogg": ".ogv",
};

const OAUTH_EXACT_HOSTS = new Set([
  "accounts.google.com",
  "accounts.youtube.com",
  "myaccount.google.com",
  "auth.openai.com",
  "auth0.openai.com",
  "appleid.apple.com",
  "login.microsoftonline.com",
  "login.live.com",
]);

export function buildStandardChromeUserAgent(fallbackUa: string): string {
  const chromeVer = process.versions.chrome || "134.0.0.0";
  if (process.platform === "darwin") {
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`;
  }
  if (process.platform === "win32") {
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`;
  }
  return fallbackUa.replace(/\sElectron\/[^\s]+/g, "").replace(/\sveloom\/[^\s]+/gi, "");
}

export function isAllowedGuestUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return ["http:", "https:", "about:", "data:", "blob:"].includes(parsed.protocol);
  } catch {
    return false;
  }
}

export function shouldAllowMediaAuthPopup(rawUrl: string, disposition: string): boolean {
  if (!rawUrl || rawUrl === "about:blank") return true;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (disposition === "new-window") return true;
    const lowerHost = parsed.hostname.toLowerCase();
    if (OAUTH_EXACT_HOSTS.has(lowerHost)) return true;
    if (lowerHost.endsWith(".auth0.com") || lowerHost.startsWith("auth.")) return true;
    return false;
  } catch {
    return false;
  }
}

export function classifyDownloadMediaKind(
  filename: string,
  mimeType: string,
  fallbackKind: MediaPortalKind
): MediaPortalKind {
  const ext = extname(filename).toLowerCase();
  if (isVideoMediaExt(ext)) return "video";
  if (isImageMediaExt(ext)) return "image";
  const cleanMime = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (cleanMime.startsWith("video/")) return "video";
  if (cleanMime.startsWith("image/")) return "image";
  return fallbackKind;
}

export function sanitizeDownloadFilename(
  rawFilename: string,
  mimeType: string,
  kind: MediaPortalKind
): string {
  const cleanMime = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  const inferredExt = EXT_BY_MIME[cleanMime] ?? (kind === "video" ? ".mp4" : ".png");
  const base = basename(rawFilename || "")
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, "-")
    .replace(/\s+/g, " ")
    .trim();

  if (!base || base === "." || base === "..") {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    return `veloom-${kind}-${stamp}${inferredExt}`;
  }

  const ext = extname(base).toLowerCase();
  if (!ext || ext === ".bin" || ext === ".download") {
    const stem = ext ? base.slice(0, -ext.length) : base;
    return `${stem || `veloom-${kind}`}${inferredExt}`;
  }
  return base;
}

/**
 * Synchronously ensure a non-symlink archive directory exists inside a registered project root
 * and allocate a non-colliding file path (required synchronously during Electron's `will-download`).
 */
export function resolveSyncMediaArchiveTarget(
  projectRoot: string,
  kind: MediaPortalKind,
  filename: string,
  reserved?: ReadonlySet<string>
): { fullPath: string; relativePath: string } | null {
  try {
    const root = resolve(projectRoot);
    if (realpathSync(root) !== root || !lstatSync(root).isDirectory()) {
      return null;
    }

    const subdir = MEDIA_ARCHIVE_SUBDIRS[kind];
    const parts = subdir.split("/").filter(Boolean);
    let current = root;
    for (const part of parts) {
      current = join(current, part);
      if (existsSync(current)) {
        const info = lstatSync(current);
        if (info.isSymbolicLink() || !info.isDirectory()) {
          return null;
        }
      } else {
        mkdirSync(current);
      }
    }

    const ext = extname(filename);
    const stem = ext ? filename.slice(0, -ext.length) : filename;
    let candidate = join(current, filename);
    let suffix = 1;
    while (reserved?.has(reservationKey(candidate)) || lstatSync(candidate, { throwIfNoEntry: false }) !== undefined) {
      candidate = join(current, `${stem}-${suffix}${ext}`);
      suffix += 1;
    }

    const rel = relative(root, candidate).split(sep).join("/");
    if (rel.startsWith("..")) return null;
    return { fullPath: candidate, relativePath: rel };
  } catch {
    return null;
  }
}

export function registerVeloomMediaSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: "veloom-media",
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: false,
      },
    },
  ]);
}

export function registerVeloomMediaProtocol(params: {
  registeredRoot: (projectRoot: string) => string;
  assertInsideProject: (targetPath: string, projectRoot: string, allowMissing?: boolean) => Promise<string>;
}): void {
  protocol.handle("veloom-media", async (request) => {
    try {
      const url = new URL(request.url);
      if (url.hostname !== "asset") {
        return new Response("Not Found", { status: 404 });
      }
      const rawRoot = url.searchParams.get("root") ?? "";
      const rawPath = url.searchParams.get("path") ?? "";
      if (!rawRoot || !rawPath) {
        return new Response("Bad Request", { status: 400 });
      }

      const root = params.registeredRoot(rawRoot);
      const safeFile = await params.assertInsideProject(rawPath, root, false);
      const ext = extname(safeFile).toLowerCase();
      const contentType = MEDIA_MIME_BY_EXT[ext];
      if (!contentType) {
        return new Response("Unsupported Media Type", { status: 415 });
      }

      const fileInfo = await stat(safeFile);
      if (!fileInfo.isFile()) {
        return new Response("Not Found", { status: 404 });
      }

      const totalSize = fileInfo.size;
      const rangeHeader = request.headers.get("range");
      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
        if (!match) {
          return new Response("Range Not Satisfiable", {
            status: 416,
            headers: { "Content-Range": `bytes */${totalSize}` },
          });
        }
        const startRaw = match[1];
        const endRaw = match[2];
        let start = startRaw ? Number.parseInt(startRaw, 10) : 0;
        let end = endRaw ? Number.parseInt(endRaw, 10) : totalSize - 1;
        if (!startRaw && endRaw) {
          const suffixLength = Number.parseInt(endRaw, 10);
          start = Math.max(0, totalSize - suffixLength);
          end = totalSize - 1;
        }
        if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          start < 0 ||
          start >= totalSize ||
          end < start
        ) {
          return new Response("Range Not Satisfiable", {
            status: 416,
            headers: { "Content-Range": `bytes */${totalSize}` },
          });
        }
        end = Math.min(end, totalSize - 1);
        const chunkSize = end - start + 1;
        const nodeStream = createReadStream(safeFile, { start, end });
        return new Response(Readable.toWeb(nodeStream) as ReadableStream, {
          status: 206,
          headers: {
            "Content-Type": contentType,
            "Content-Length": String(chunkSize),
            "Content-Range": `bytes ${start}-${end}/${totalSize}`,
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store",
          },
        });
      }

      const nodeStream = createReadStream(safeFile);
      return new Response(Readable.toWeb(nodeStream) as ReadableStream, {
        status: 200,
        headers: {
          "Content-Type": contentType,
          "Content-Length": String(totalSize),
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
        },
      });
    } catch {
      return new Response("Forbidden", { status: 403 });
    }
  });
}

let mediaSessionConfigured = false;

function reservationKey(filePath: string): string {
  // Overlapping downloads must also be distinct on case-insensitive and Unicode-normalizing volumes.
  return filePath.normalize("NFC").toLowerCase();
}

interface GuestMediaContext {
  projectRoot: string | null;
  kind: MediaPortalKind;
  providerId: string;
  providerLabel: string;
}

const guestMediaContexts = new WeakMap<WebContents, GuestMediaContext>();

export function bindMediaPortalGuest(
  host: WebContents,
  binding: MediaPortalContextPayload,
  registeredRoot: (projectRoot: string) => string
): boolean {
  if (!binding || !Number.isSafeInteger(binding.guestId)) return false;
  const guest = webContents.fromId(binding.guestId);
  const provider = findMediaPortalById(binding.providerId);
  if (!guest || !provider || guest.hostWebContents !== host || guest.getType() !== "webview" ||
      guest.session !== session.fromPartition(MEDIA_PORTAL_PARTITION)) return false;
  if (binding.projectRoot !== null && (typeof binding.projectRoot !== "string" || !binding.projectRoot)) return false;
  const projectRoot = binding.projectRoot === null ? null : registeredRoot(binding.projectRoot);
  const previous = guestMediaContexts.get(guest);
  if (previous) return previous.projectRoot === projectRoot && previous.providerId === provider.id;
  guestMediaContexts.set(guest, { projectRoot, providerId: provider.id, providerLabel: provider.name, kind: provider.kind });
  return true;
}

function inheritPopupContext(parent: WebContents): void {
  parent.on("did-create-window", (childWindow) => {
    const context = guestMediaContexts.get(parent);
    if (!context) return;
    guestMediaContexts.set(childWindow.webContents, context);
    inheritPopupContext(childWindow.webContents);
  });
}

export function configureMediaPortalSession(params: {
  registeredRoot: (projectRoot: string) => string;
  onDownloadCompleted: (notice: MediaDownloadNotice) => void;
  onFileChanged: (filePath: string) => void;
}): { chromeUserAgent: string } {
  const mediaSession = session.fromPartition(MEDIA_PORTAL_PARTITION);
  const chromeUserAgent = buildStandardChromeUserAgent(mediaSession.getUserAgent());
  mediaSession.setUserAgent(chromeUserAgent);

  if (!mediaSessionConfigured) {
    mediaSessionConfigured = true;
    const reserved = new Set<string>();
    mediaSession.on("will-download", (_event, item, source) => {
      const ctx = guestMediaContexts.get(source);
      if (!ctx) return;
      const mimeType = item.getMimeType() || "";
      const mediaKind = classifyDownloadMediaKind(item.getFilename(), mimeType, ctx.kind);
      const safeName = sanitizeDownloadFilename(item.getFilename(), mimeType, mediaKind);

      let targetRelPath: string | null = null;
      let reservation: string | null = null;
      if (ctx.projectRoot) {
        try {
          const validRoot = params.registeredRoot(ctx.projectRoot);
          const resolved = resolveSyncMediaArchiveTarget(validRoot, mediaKind, safeName, reserved);
          if (resolved) {
            item.setSavePath(resolved.fullPath);
            reservation = reservationKey(resolved.fullPath);
            reserved.add(reservation);
            targetRelPath = resolved.relativePath;
          }
        } catch {
          // Project root not registered; fall back to Electron default save dialog
        }
      }

      item.once("done", (_doneEvent, state) => {
        if (reservation !== null) reserved.delete(reservation);
        if (state !== "completed") return;
        const savedPath = item.getSavePath();
        if (!savedPath) return;
        params.onDownloadCompleted({
          projectRoot: ctx.projectRoot,
          filePath: savedPath,
          relativePath: targetRelPath,
          fileName: basename(savedPath),
          mediaKind,
          providerId: ctx.providerId,
          providerLabel: ctx.providerLabel,
          size: item.getReceivedBytes() || item.getTotalBytes() || 0,
          archivedToProject: targetRelPath !== null,
        });
        if (targetRelPath !== null) {
          params.onFileChanged(savedPath);
        }
      });
    });
  }

  return { chromeUserAgent };
}

export function attachMediaPortalGuestHandlers(params: {
  guest: WebContents;
  chromeUserAgent: string;
  getParentWindow: () => BrowserWindow | null;
}): void {
  const { guest, chromeUserAgent, getParentWindow } = params;
  guest.setUserAgent(chromeUserAgent);
  inheritPopupContext(guest);

  guest.setWindowOpenHandler(({ url, disposition }) => {
    if (shouldAllowMediaAuthPopup(url, disposition)) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 540,
          height: 700,
          parent: getParentWindow() ?? undefined,
          autoHideMenuBar: true,
          title: "官方账号授权",
          webPreferences: {
            partition: MEDIA_PORTAL_PARTITION,
            contextIsolation: true,
            nodeIntegration: false,
            nodeIntegrationInWorker: false,
            nodeIntegrationInSubFrames: false,
            sandbox: true,
            webSecurity: true,
            webviewTag: false,
            plugins: false,
          },
        },
      };
    }

    try {
      const parsed = new URL(url);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        void shell.openExternal(parsed.href);
      }
    } catch {
      // ignore malformed URL
    }
    return { action: "deny" };
  });

  guest.on("did-create-window", (childWindow) => {
    childWindow.webContents.setUserAgent(chromeUserAgent);
    childWindow.webContents.on("will-attach-webview", (e) => e.preventDefault());
    childWindow.webContents.on("will-navigate", (e, targetUrl) => {
      if (!isAllowedGuestUrl(targetUrl)) e.preventDefault();
    });
    childWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (shouldAllowMediaAuthPopup(url, "new-window")) {
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            width: 520,
            height: 680,
            autoHideMenuBar: true,
            webPreferences: {
              partition: MEDIA_PORTAL_PARTITION,
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
              webviewTag: false,
            },
          },
        };
      }
      return { action: "deny" };
    });
  });
}
