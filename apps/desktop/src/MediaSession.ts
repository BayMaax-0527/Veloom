import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname } from "node:path";
import { Readable } from "node:stream";
import { isHeicImageExt } from "@veloom/shared/AttachmentTypes.js";
import { protocol } from "electron";
import { assertSafeBrowserNavigationUrl } from "./BrowserBridgePolicy.js";
import { transcodeHeicFileToJpegBuffer } from "./HeicImageIntake.js";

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
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
};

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
  const trimmed = rawUrl.trim();
  if (trimmed === "about:blank") return true;
  try {
    assertSafeBrowserNavigationUrl(trimmed);
    return true;
  } catch {
    return false;
  }
}

export function registerVeloomMediaSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: "veloom-app", privileges: { standard: true, secure: true } },
    { scheme: "veloom-export", privileges: { standard: true, secure: true } },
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

const BLOCKED_MEDIA_FETCH_DESTS = new Set([
  "document",
  "iframe",
  "frame",
  "fencedframe",
  "object",
  "embed",
  "script",
  "worker",
  "sharedworker",
  "serviceworker",
]);

function isSandboxedMediaOriginHeader(raw: string | null): boolean {
  if (!raw) return false;
  const lower = raw.trim().toLowerCase();
  return lower.startsWith("veloom-app:") || lower.startsWith("about:srcdoc") || lower.startsWith("data:");
}

export function isBlockedVeloomMediaRequest(headers: Pick<Headers, "get">): boolean {
  const dest = (headers.get("sec-fetch-dest") ?? "").trim().toLowerCase();
  if (dest && BLOCKED_MEDIA_FETCH_DESTS.has(dest)) {
    return true;
  }
  const originRaw = headers.get("origin");
  if (isSandboxedMediaOriginHeader(headers.get("referer")) || isSandboxedMediaOriginHeader(originRaw)) {
    return true;
  }
  if (originRaw && originRaw.trim().toLowerCase() === "null") {
    const fetchSite = (headers.get("sec-fetch-site") ?? "").trim().toLowerCase();
    if (!fetchSite || fetchSite === "cross-site") {
      return true;
    }
  }
  return false;
}

export function registerVeloomMediaProtocol(params: {
  registeredRoot: (projectRoot: string) => string;
  assertInsideProject: (targetPath: string, projectRoot: string, allowMissing?: boolean) => Promise<string>;
  handlePluginIcon?: (request: Request) => Promise<Response>;
}): void {
  protocol.handle("veloom-media", async (request) => {
    try {
      const method = (request.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405 });
      }
      if (isBlockedVeloomMediaRequest(request.headers)) {
        return new Response("Forbidden", { status: 403 });
      }
      const url = new URL(request.url);
      if (url.hostname === "plugin-icon" && params.handlePluginIcon) {
        return await params.handlePluginIcon(request);
      }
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
      if (isHeicImageExt(ext)) {
        const transcoded = await transcodeHeicFileToJpegBuffer(safeFile, { signal: request.signal });
        const headers = {
          "Content-Type": transcoded.mimeType,
          "Content-Length": String(transcoded.buffer.byteLength),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        };
        if (method === "HEAD") {
          return new Response(null, { status: 200, headers });
        }
        return new Response(new Uint8Array(transcoded.buffer), { status: 200, headers });
      }
      const contentType = MEDIA_MIME_BY_EXT[ext];
      if (!contentType) {
        return new Response("Unsupported Media Type", { status: 415 });
      }

      const fileInfo = await stat(safeFile);
      if (!fileInfo.isFile()) {
        return new Response("Not Found", { status: 404 });
      }

      const totalSize = fileInfo.size;
      const isHead = method === "HEAD";
      const extraSecurityHeaders: Record<string, string> = {
        "X-Content-Type-Options": "nosniff",
        ...(ext === ".svg" ? { "Content-Security-Policy": "default-src 'none'; sandbox" } : {}),
      };
      const bindStreamLifecycle = (nodeStream: ReturnType<typeof createReadStream>) => {
        const onAbort = () => nodeStream.destroy();
        request.signal?.addEventListener("abort", onAbort, { once: true });
        nodeStream.once("close", () => request.signal?.removeEventListener("abort", onAbort));
        nodeStream.on("error", () => nodeStream.destroy());
        return Readable.toWeb(nodeStream) as ReadableStream;
      };

      const rangeHeader = request.headers.get("range");
      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
        if (!match || (!match[1] && !match[2])) {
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
          if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
            return new Response("Range Not Satisfiable", {
              status: 416,
              headers: { "Content-Range": `bytes */${totalSize}` },
            });
          }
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
        const headers = {
          "Content-Type": contentType,
          "Content-Length": String(chunkSize),
          "Content-Range": `bytes ${start}-${end}/${totalSize}`,
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
          ...extraSecurityHeaders,
        };
        if (isHead) {
          return new Response(null, { status: 206, headers });
        }
        const nodeStream = createReadStream(safeFile, { start, end });
        return new Response(bindStreamLifecycle(nodeStream), { status: 206, headers });
      }

      const headers = {
        "Content-Type": contentType,
        "Content-Length": String(totalSize),
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        ...extraSecurityHeaders,
      };
      if (isHead) {
        return new Response(null, { status: 200, headers });
      }
      const nodeStream = createReadStream(safeFile);
      return new Response(bindStreamLifecycle(nodeStream), { status: 200, headers });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return new Response("Not Found", { status: 404 });
      }
      return new Response("Forbidden", { status: 403 });
    }
  });
}
