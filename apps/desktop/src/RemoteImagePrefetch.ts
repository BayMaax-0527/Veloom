import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { extname } from "node:path";
import { resolveSafePublicHttpTarget, type LookupAddressesFn } from "./WorkspaceToolsExtra.js";

const REMOTE_IMAGE_TIMEOUT_MS = 12_000;
const REMOTE_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const REMOTE_IMAGE_MAX_REDIRECTS = 3;

const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/bmp",
  "image/svg+xml",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/avif",
]);

const EXT_TO_IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
};

function sniffImageMime(bytes: Buffer, urlPathname: string, rawContentType: string): string | null {
  const ct = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (ALLOWED_IMAGE_MIMES.has(ct)) {
    return ct === "image/jpg" ? "image/jpeg" : ct === "image/vnd.microsoft.icon" ? "image/x-icon" : ct;
  }
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6 && bytes.subarray(0, 4).toString("ascii") === "GIF8") {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  const headText = bytes.subarray(0, Math.min(bytes.length, 512)).toString("utf8").trimStart();
  if (headText.startsWith("<svg") || (headText.startsWith("<?xml") && headText.includes("<svg"))) {
    return "image/svg+xml";
  }
  if (!ct || ct === "application/octet-stream") {
    return EXT_TO_IMAGE_MIME[extname(urlPathname).toLowerCase()] ?? null;
  }
  return null;
}

async function pinnedDirectBinaryGet(
  targetUrl: URL,
  pinnedAddress: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  maxBytes: number
): Promise<{ status: number; headers: Headers; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const isHttps = targetUrl.protocol === "https:";
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const family = isIP(pinnedAddress) === 6 ? 6 : 4;
    const req = reqFn(
      targetUrl,
      {
        method: "GET",
        headers,
        ...(isHttps ? { servername: targetUrl.hostname.replace(/^\[|\]$/g, "") } : {}),
        lookup: (_hostname, _opts, cb) => cb(null, pinnedAddress, family),
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) respHeaders.set(k, v.join(", "));
          else if (typeof v === "string") respHeaders.set(k, v);
        }
        if (status >= 300 && status < 400) {
          res.resume();
          resolve({ status, headers: respHeaders, body: Buffer.alloc(0) });
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer | Uint8Array) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.byteLength;
          if (total > maxBytes) {
            res.destroy();
            reject(new Error("远程图片体积超过 10 MB 安全上限"));
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          resolve({ status, headers: respHeaders, body: Buffer.concat(chunks) });
        });
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    req.end();
  });
}

async function readBoundedBinaryResponse(res: Response, maxBytes: number): Promise<Buffer> {
  if (!res.body) {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) throw new Error("远程图片体积超过 10 MB 安全上限");
    return Buffer.from(ab);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("远程图片体积超过 10 MB 安全上限");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

/**
 * SSRF-guarded remote public image fetcher for Markdown & MindMap export pipelines.
 * Blocks private/loopback/link-local IPs across redirects and returns a verified data:image/... URI.
 */
export async function fetchPublicImageDataUrl(params: {
  url: string;
  fetchImpl?: typeof fetch;
  lookupImpl?: LookupAddressesFn;
  pinResolvedIp?: boolean;
  allowProxyDnsFallback?: boolean;
  maxBytes?: number;
  signal?: AbortSignal;
}): Promise<{ dataUrl: string; size: number; mimeType: string } | null> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const maxBytes = Math.max(
    1024,
    Math.min(REMOTE_IMAGE_MAX_BYTES, params.maxBytes ?? REMOTE_IMAGE_MAX_BYTES)
  );
  const reqHeaders = {
    "User-Agent": "Veloom/1.0 (Document Export Image Prefetch)",
    Accept: "image/png,image/jpeg,image/webp,image/gif,image/svg+xml,image/*;q=0.9,*/*;q=0.1",
  };

  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(new Error("图片下载超时")), REMOTE_IMAGE_TIMEOUT_MS);
  const combinedSignal = params.signal
    ? AbortSignal.any([params.signal, timeoutController.signal])
    : timeoutController.signal;

  try {
    let target = await resolveSafePublicHttpTarget(
      params.url,
      params.lookupImpl,
      Boolean(params.allowProxyDnsFallback)
    );
    const usePinnedSocket = Boolean(params.pinResolvedIp && !params.allowProxyDnsFallback);
    let status = 0;
    let respHeaders: Headers | null = null;
    let body: Buffer = Buffer.alloc(0);

    for (let hop = 0; hop <= REMOTE_IMAGE_MAX_REDIRECTS; hop += 1) {
      if (usePinnedSocket && target.pinnedAddress) {
        const pinnedRes = await pinnedDirectBinaryGet(
          target.url,
          target.pinnedAddress,
          reqHeaders,
          combinedSignal,
          maxBytes
        );
        status = pinnedRes.status;
        respHeaders = pinnedRes.headers;
        if (status >= 300 && status < 400) {
          const location = respHeaders.get("location");
          if (!location || hop === REMOTE_IMAGE_MAX_REDIRECTS) return null;
          target = await resolveSafePublicHttpTarget(
            new URL(location, target.url).href,
            params.lookupImpl,
            Boolean(params.allowProxyDnsFallback)
          );
          continue;
        }
        body = pinnedRes.body;
        break;
      }

      const res = await fetchImpl(target.url.href, {
        method: "GET",
        redirect: "manual",
        headers: reqHeaders,
        signal: combinedSignal,
      });
      status = res.status;
      respHeaders = res.headers;
      if (status >= 300 && status < 400) {
        const location = res.headers.get("location");
        await res.body?.cancel?.().catch(() => {});
        if (!location || hop === REMOTE_IMAGE_MAX_REDIRECTS) return null;
        target = await resolveSafePublicHttpTarget(
          new URL(location, target.url).href,
          params.lookupImpl,
          Boolean(params.allowProxyDnsFallback)
        );
        continue;
      }
      if (res.ok) {
        body = await readBoundedBinaryResponse(res, maxBytes);
      } else {
        await res.body?.cancel?.().catch(() => {});
      }
      break;
    }

    if (!respHeaders || status < 200 || status >= 300 || body.byteLength === 0) {
      return null;
    }
    const mimeType = sniffImageMime(body, target.url.pathname, respHeaders.get("content-type") || "");
    if (!mimeType) return null;

    return {
      dataUrl: `data:${mimeType};base64,${body.toString("base64")}`,
      size: body.byteLength,
      mimeType,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
