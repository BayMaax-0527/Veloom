import { randomBytes } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname, extname, relative, resolve, sep } from "node:path";

interface PreviewGrant {
  projectRoot: string;
  baseDir: string;
  entryFile: string;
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

let server: Server | null = null;
let boundPort = 0;
const grants = new Map<string, PreviewGrant>();

function isPathInside(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep));
}

async function ensureServer(): Promise<number> {
  if (server && boundPort > 0) return boundPort;
  const s = createServer(async (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405).end();
      return;
    }
    try {
      const parsed = new URL(req.url || "/", "http://127.0.0.1");
      const segments = parsed.pathname.split("/").filter(Boolean);
      const token = segments[0] ?? "";
      const grant = grants.get(token);
      if (!grant) {
        res.writeHead(404).end("Not Found");
        return;
      }
      const relParts = segments.slice(1).map((seg) => decodeURIComponent(seg));
      const requested = relParts.length > 0 ? resolve(grant.baseDir, ...relParts) : grant.entryFile;
      const realTarget = await realpath(requested);
      if (!isPathInside(realTarget, grant.projectRoot)) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      const st = await stat(realTarget);
      if (!st.isFile() || st.size > MAX_SERVED_BYTES) {
        res.writeHead(404).end("Not Found");
        return;
      }
      const mime = MIME_BY_EXT[extname(realTarget).toLowerCase()] ?? "application/octet-stream";
      res.writeHead(200, {
        "Content-Type": mime,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      const buf = await readFile(realTarget);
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
}

/**
 * Serves a verified workspace HTML file on an ephemeral 127.0.0.1 loopback URL
 * guarded by a 128-bit random token and realpath boundary check so the right-pane
 * browser can render pages that intentionally depend on external CDNs or DevTools.
 */
export async function serveLocalHtmlPreview(
  verifiedFilePath: string,
  verifiedProjectRoot: string
): Promise<{ url: string }> {
  const realRoot = await realpath(verifiedProjectRoot);
  const realFile = await realpath(verifiedFilePath);
  if (!isPathInside(realFile, realRoot)) {
    throw new Error("文件路径超出当前项目范围");
  }
  const ext = extname(realFile).toLowerCase();
  if (ext !== ".html" && ext !== ".htm") {
    throw new Error("仅支持在浏览器中打开 HTML 文件");
  }
  const port = await ensureServer();
  const baseDir = dirname(realFile);
  let token = "";
  for (const [existingToken, g] of grants) {
    if (g.entryFile === realFile && g.projectRoot === realRoot) {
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
    grants.set(token, { projectRoot: realRoot, baseDir, entryFile: realFile });
  }
  const fileName = encodeURIComponent(relative(baseDir, realFile));
  return { url: `http://127.0.0.1:${port}/${token}/${fileName}` };
}

export function closeLocalHtmlPreviewServer(): void {
  grants.clear();
  boundPort = 0;
  if (server) {
    try {
      server.close();
    } catch {
      // ignore
    }
    server = null;
  }
}
