import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname, extname, relative, resolve } from "node:path";
import {
  isBlockedSensitiveHostPath,
  isContainedPath,
  isProtectedSensitiveFile,
} from "@veloom/shared/SecurityRules.js";

interface PreviewGrant {
  projectRoot: string;
  requestedProjectRoot: string;
  baseDir: string;
  entryFile: string;
  dataDir?: string | null;
  protectedFilePatterns?: string[];
  expiresAt: number;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

const MAX_SERVED_BYTES = 16 * 1024 * 1024;
const MAX_GRANTS = 24;
const GRANT_TTL_MS = 30 * 60 * 1000;

export const LOCAL_HTML_PREVIEW_PARTITION_PREFIX = "veloom-html-preview-";
export const LOCAL_HTML_PREVIEW_CSP =
  "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline' data: blob:; img-src 'self' data: blob:; font-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self' data: blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

const LOCAL_HTML_PREVIEW_URL_RE = /^http:\/\/127\.0\.0\.1:(\d+)\/([a-f0-9]{32})(?:\/|$)/i;

export function getActiveLocalHtmlPreviewPort(): number {
  return boundPort;
}

export function extractLocalHtmlPreviewToken(rawUrl: string, expectedPort?: number): string | null {
  const m = LOCAL_HTML_PREVIEW_URL_RE.exec(rawUrl.trim());
  if (!m?.[1] || !m?.[2]) return null;
  const port = Number(m[1]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  if (expectedPort !== undefined && (expectedPort <= 0 || port !== expectedPort)) {
    return null;
  }
  return m[2].toLowerCase();
}

export function extractActiveLocalHtmlPreviewToken(rawUrl: string): string | null {
  if (boundPort <= 0) return null;
  return extractLocalHtmlPreviewToken(rawUrl, boundPort);
}

export function buildLocalHtmlPreviewPartition(token: string): string {
  return `${LOCAL_HTML_PREVIEW_PARTITION_PREFIX}${token.trim().toLowerCase()}`;
}

export function isLocalHtmlPreviewUrl(rawUrl: string): boolean {
  return extractLocalHtmlPreviewToken(rawUrl) !== null;
}

let server: Server | null = null;
let startingServer: Server | null = null;
let boundPort = 0;
let lifecycleGeneration = 0;
let serverStartPromise: Promise<number> | null = null;
const grants = new Map<string, PreviewGrant>();

function safeCloseServer(target: Server | null): void {
  if (!target) return;
  try {
    target.closeAllConnections?.();
    target.close();
  } catch {
    // ignore
  }
}

function pruneExpiredGrants(now = Date.now()): void {
  for (const [token, grant] of grants.entries()) {
    if (grant.expiresAt <= now) grants.delete(token);
  }
}

function isSafeRelativeSegment(seg: string): boolean {
  if (!seg || seg === "." || seg === "..") return false;
  if (seg.startsWith(".")) return false; // block dotfiles (.env, .git, .npmrc, etc.)
  if (seg.includes("/") || seg.includes("\\") || seg.includes("\0") || seg.includes(":")) return false;
  return true;
}

async function ensureServer(): Promise<number> {
  if (server && boundPort > 0) return boundPort;
  if (serverStartPromise) return serverStartPromise;

  const myGeneration = lifecycleGeneration;
  let localPort = 0;
  let localServer: Server | null = null;

  const startPromise = (async () => {
    const s = createServer((req, res) => {
      void (async () => {
        if (req.method !== "GET" && req.method !== "HEAD") {
          res.writeHead(405).end();
          return;
        }
        const hostHeader = (req.headers.host ?? "").trim().toLowerCase();
        if (localPort <= 0 || hostHeader !== `127.0.0.1:${localPort}`) {
          res.writeHead(403).end("Forbidden");
          return;
        }
        try {
          pruneExpiredGrants();
          const parsed = new URL(req.url || "/", `http://127.0.0.1:${localPort}`);
          const segments = parsed.pathname.split("/").filter(Boolean);
          const token = segments[0] ?? "";
          const grant = grants.get(token);
          if (!grant) {
            res.writeHead(404).end("Not Found");
            return;
          }
          grant.expiresAt = Date.now() + GRANT_TTL_MS;

          let requested: string;
          if (segments.length <= 1) {
            requested = grant.entryFile;
          } else {
            const decodedParts: string[] = [];
            for (const rawSeg of segments.slice(1)) {
              let dec: string;
              try {
                dec = decodeURIComponent(rawSeg);
              } catch {
                res.writeHead(404).end("Not Found");
                return;
              }
              if (!isSafeRelativeSegment(dec)) {
                res.writeHead(404).end("Not Found");
                return;
              }
              decodedParts.push(dec);
            }
            requested = resolve(grant.baseDir, ...decodedParts);
            if (!isContainedPath(requested, grant.baseDir)) {
              res.writeHead(404).end("Not Found");
              return;
            }
          }

          const realTarget = await realpath(requested);
          if (
            !isContainedPath(realTarget, grant.baseDir) ||
            !isContainedPath(realTarget, grant.projectRoot)
          ) {
            res.writeHead(404).end("Not Found");
            return;
          }
          const sensitive = isBlockedSensitiveHostPath({
            realTargetPath: realTarget,
            dataDir: grant.dataDir ?? undefined,
          });
          if (sensitive.blocked) {
            res.writeHead(404).end("Not Found");
            return;
          }
          if (grant.protectedFilePatterns?.length) {
            const relToProject = relative(grant.projectRoot, realTarget);
            if (
              isProtectedSensitiveFile(relToProject, grant.protectedFilePatterns).protected ||
              isProtectedSensitiveFile(realTarget, grant.protectedFilePatterns).protected
            ) {
              res.writeHead(404).end("Not Found");
              return;
            }
          }
          const mime = MIME_BY_EXT[extname(realTarget).toLowerCase()];
          if (!mime) {
            res.writeHead(403).end("Forbidden");
            return;
          }
          const st = await stat(realTarget);
          if (!st.isFile() || st.size > MAX_SERVED_BYTES) {
            res.writeHead(404).end("Not Found");
            return;
          }
          const buf = req.method === "HEAD" ? null : await readFile(realTarget);
          if (buf && buf.byteLength > MAX_SERVED_BYTES) {
            res.writeHead(404).end("Not Found");
            return;
          }
          res.writeHead(200, {
            "Content-Type": mime,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": LOCAL_HTML_PREVIEW_CSP,
            "Referrer-Policy": "no-referrer",
            "X-Frame-Options": "DENY",
            "Cross-Origin-Resource-Policy": "same-origin",
          });
          if (req.method === "HEAD") {
            res.end();
            return;
          }
          res.end(buf);
        } catch {
          if (!res.headersSent) {
            res.writeHead(404).end("Not Found");
          } else if (!res.writableEnded) {
            res.destroy();
          }
        }
      })();
    });
    localServer = s;
    startingServer = s;

    await new Promise<void>((resolvePromise, rejectPromise) => {
      const onStartupError = (err: Error) => {
        if (startingServer === s) startingServer = null;
        safeCloseServer(s);
        rejectPromise(err);
      };
      s.once("error", onStartupError);
      s.listen(0, "127.0.0.1", () => {
        s.off("error", onStartupError);
        if (myGeneration !== lifecycleGeneration) {
          if (startingServer === s) startingServer = null;
          safeCloseServer(s);
          rejectPromise(new Error("Local HTML preview server closed during startup"));
          return;
        }
        const addr = s.address();
        if (addr && typeof addr === "object") {
          localPort = addr.port;
          boundPort = addr.port;
          server = s;
          if (startingServer === s) startingServer = null;
          s.on("error", () => {
            if (server === s) {
              server = null;
              boundPort = 0;
            }
            safeCloseServer(s);
          });
          resolvePromise();
        } else {
          if (startingServer === s) startingServer = null;
          safeCloseServer(s);
          rejectPromise(new Error("Failed to bind local HTML preview server"));
        }
      });
    });
    return localPort;
  })();

  serverStartPromise = startPromise;
  try {
    return await startPromise;
  } finally {
    if (serverStartPromise === startPromise) {
      serverStartPromise = null;
    }
    if (localServer && startingServer === localServer) {
      startingServer = null;
    }
  }
}

/**
 * Serves a verified workspace HTML file on an ephemeral 127.0.0.1 loopback URL
 * guarded by a 128-bit random token, baseDir + realpath boundary checks, allowlisted
 * web asset MIME types, dotfile/sensitive-file blocking, and sliding TTL expiry.
 */
export async function serveLocalHtmlPreview(
  verifiedFilePath: string,
  verifiedProjectRoot: string,
  options?: { dataDir?: string | null; protectedFilePatterns?: string[] }
): Promise<{ url: string }> {
  const requestedRoot = resolve(verifiedProjectRoot);
  const realRoot = await realpath(verifiedProjectRoot);
  const realFile = await realpath(verifiedFilePath);
  if (!isContainedPath(realFile, realRoot)) {
    throw new Error("文件路径超出当前项目范围");
  }
  const ext = extname(realFile).toLowerCase();
  if (ext !== ".html" && ext !== ".htm") {
    throw new Error("仅支持在浏览器中打开 HTML 文件");
  }
  const port = await ensureServer();
  const baseDir = dirname(realFile);
  pruneExpiredGrants();
  let token = "";
  for (const [existingToken, g] of grants) {
    if (g.entryFile === realFile && g.projectRoot === realRoot) {
      g.expiresAt = Date.now() + GRANT_TTL_MS;
      g.dataDir = options?.dataDir;
      g.protectedFilePatterns = options?.protectedFilePatterns;
      token = existingToken;
      break;
    }
  }
  if (!token) {
    if (grants.size >= MAX_GRANTS) {
      const oldest = grants.keys().next().value;
      if (oldest) grants.delete(oldest);
    }
    token = randomBytes(16).toString("hex");
    grants.set(token, {
      projectRoot: realRoot,
      requestedProjectRoot: requestedRoot,
      baseDir,
      entryFile: realFile,
      dataDir: options?.dataDir,
      protectedFilePatterns: options?.protectedFilePatterns,
      expiresAt: Date.now() + GRANT_TTL_MS,
    });
  }
  const fileName = encodeURIComponent(relative(baseDir, realFile));
  return { url: `http://127.0.0.1:${port}/${token}/${fileName}` };
}

function resolveWithAncestorRealpath(rawPath: string): string {
  let cursor = resolve(rawPath);
  const tail: string[] = [];
  while (true) {
    try {
      const real = realpathSync(cursor);
      return tail.length > 0 ? resolve(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return resolve(rawPath);
      const seg = relative(parent, cursor);
      if (seg) tail.push(seg);
      cursor = parent;
    }
  }
}

export function revokeProjectHtmlPreviewGrants(projectRoot: string): void {
  const candidates = [resolve(projectRoot)];
  const ancestorReal = resolveWithAncestorRealpath(projectRoot);
  if (!candidates.includes(ancestorReal)) candidates.push(ancestorReal);
  for (const [token, grant] of grants.entries()) {
    if (
      candidates.some(
        (root) =>
          isContainedPath(grant.projectRoot, root) || isContainedPath(grant.requestedProjectRoot, root)
      )
    ) {
      grants.delete(token);
    }
  }
}

export function closeLocalHtmlPreviewServer(): void {
  lifecycleGeneration += 1;
  grants.clear();
  boundPort = 0;
  serverStartPromise = null;
  const active = server;
  const pending = startingServer;
  server = null;
  startingServer = null;
  safeCloseServer(active);
  if (pending && pending !== active) {
    safeCloseServer(pending);
  }
}
