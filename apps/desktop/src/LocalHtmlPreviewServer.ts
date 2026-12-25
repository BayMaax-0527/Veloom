import { randomBytes } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname, extname, relative, resolve } from "node:path";
import { isBlockedSensitiveHostPath, isContainedPath } from "@veloom/shared/SecurityRules.js";

interface PreviewGrant {
  projectRoot: string;
  baseDir: string;
  entryFile: string;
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

export function extractLocalHtmlPreviewToken(rawUrl: string): string | null {
  const m = LOCAL_HTML_PREVIEW_URL_RE.exec(rawUrl.trim());
  return m?.[2] ? m[2].toLowerCase() : null;
}

export function buildLocalHtmlPreviewPartition(token: string): string {
  return `${LOCAL_HTML_PREVIEW_PARTITION_PREFIX}${token.trim().toLowerCase()}`;
}

export function isLocalHtmlPreviewUrl(rawUrl: string): boolean {
  return extractLocalHtmlPreviewToken(rawUrl) !== null;
}

let server: Server | null = null;
let boundPort = 0;
let serverStartPromise: Promise<number> | null = null;
const grants = new Map<string, PreviewGrant>();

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

  serverStartPromise = (async () => {
    const s = createServer(async (req, res) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405).end();
        return;
      }
      const hostHeader = (req.headers.host ?? "").trim().toLowerCase();
      if (hostHeader !== `127.0.0.1:${boundPort}`) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      try {
        pruneExpiredGrants();
        const parsed = new URL(req.url || "/", `http://127.0.0.1:${boundPort}`);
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
        if (!isContainedPath(realTarget, grant.baseDir) || !isContainedPath(realTarget, grant.projectRoot)) {
          res.writeHead(404).end("Not Found");
          return;
        }
        const sensitive = isBlockedSensitiveHostPath({ realTargetPath: realTarget });
        if (sensitive.blocked) {
          res.writeHead(404).end("Not Found");
          return;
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
        res.writeHead(404).end("Not Found");
      }
    });

    await new Promise<void>((resolvePromise, rejectPromise) => {
      s.once("error", rejectPromise);
      s.listen(0, "127.0.0.1", () => {
        const addr = s.address();
        if (addr && typeof addr === "object") {
          boundPort = addr.port;
          server = s;
          resolvePromise();
        } else {
          rejectPromise(new Error("Failed to bind local HTML preview server"));
        }
      });
    });
    return boundPort;
  })();

  try {
    return await serverStartPromise;
  } finally {
    serverStartPromise = null;
  }
}

/**
 * Serves a verified workspace HTML file on an ephemeral 127.0.0.1 loopback URL
 * guarded by a 128-bit random token, baseDir + realpath boundary checks, allowlisted
 * web asset MIME types, dotfile/sensitive-file blocking, and sliding TTL expiry.
 */
export async function serveLocalHtmlPreview(
  verifiedFilePath: string,
  verifiedProjectRoot: string
): Promise<{ url: string }> {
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
      baseDir,
      entryFile: realFile,
      expiresAt: Date.now() + GRANT_TTL_MS,
    });
  }
  const fileName = encodeURIComponent(relative(baseDir, realFile));
  return { url: `http://127.0.0.1:${port}/${token}/${fileName}` };
}

export function revokeProjectHtmlPreviewGrants(projectRoot: string): void {
  for (const [token, grant] of grants.entries()) {
    if (isContainedPath(grant.projectRoot, projectRoot)) {
      grants.delete(token);
    }
  }
}

export function closeLocalHtmlPreviewServer(): void {
  grants.clear();
  boundPort = 0;
  serverStartPromise = null;
  if (server) {
    try {
      server.closeAllConnections?.();
      server.close();
    } catch {
      // ignore
    }
    server = null;
  }
}
