import type { IncomingMessage } from "node:http";
import { constants as zlibConstants, createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

export const BLOCKED_PUBLIC_WEB_PORTS = new Set([
  21, 22, 23, 25, 53, 69, 110, 111, 135, 137, 138, 139, 143, 389, 445, 465, 587, 636, 993, 995, 1433, 1521,
  2049, 2375, 2376, 2379, 3306, 3389, 5432, 5900, 6379, 9200, 11211, 27017,
]);

export function assertAllowedPublicWebPort(rawPort: string): void {
  if (!rawPort) return;
  const portNum = Number(rawPort);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error(`无效端口号：${rawPort}`);
  }
  if (BLOCKED_PUBLIC_WEB_PORTS.has(portNum) || (portNum < 1024 && portNum !== 80 && portNum !== 443)) {
    throw new Error(`出于安全限制，拒绝访问受限端口：${portNum}`);
  }
}

export function isAllowedWebFetchContentType(rawContentType: string | null | undefined): {
  ok: boolean;
  mime: string;
} {
  const mime = (rawContentType || "text/plain").split(";")[0]!.trim().toLowerCase();
  const ok = /^(text\/|application\/(json|xml|xhtml\+xml|javascript|ld\+json|rss\+xml|atom\+xml))/.test(mime);
  return { ok, mime };
}

export function readBoundedNodeHttpResponse(
  res: IncomingMessage,
  maxBytes: number,
  onHeaders?: (status: number, headers: Headers) => void
): Promise<{ status: number; headers: Headers; bodyText: string }> {
  return new Promise((resolve, reject) => {
    const status = res.statusCode ?? 0;
    const respHeaders = new Headers();
    for (const [k, v] of Object.entries(res.headers)) {
      if (Array.isArray(v)) respHeaders.set(k, v.join(", "));
      else if (typeof v === "string") respHeaders.set(k, v);
    }

    if (status >= 300 && status < 400) {
      res.resume();
      resolve({ status, headers: respHeaders, bodyText: "" });
      return;
    }

    if (onHeaders) {
      try {
        onHeaders(status, respHeaders);
      } catch (err) {
        res.destroy();
        reject(err);
        return;
      }
    }

    const cap = status >= 400 ? Math.min(maxBytes, 16_384) : maxBytes;
    const rawEnc = (respHeaders.get("content-encoding") ?? "").trim().toLowerCase();
    let sourceStream: NodeJS.ReadableStream = res;
    const decoders: Array<{ destroy: () => void }> = [];

    if (rawEnc && rawEnc !== "identity") {
      const encodings = rawEnc
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .reverse();
      for (const enc of encodings) {
        if (enc === "identity") continue;
        const decoder =
          enc === "gzip" || enc === "x-gzip"
            ? createGunzip({ finishFlush: zlibConstants.Z_SYNC_FLUSH })
            : enc === "deflate"
              ? createInflate({ finishFlush: zlibConstants.Z_SYNC_FLUSH })
              : enc === "br"
                ? createBrotliDecompress()
                : null;
        if (!decoder) {
          for (const d of decoders) d.destroy();
          res.destroy();
          reject(new Error(`不支持的响应压缩编码：${enc}`));
          return;
        }
        sourceStream = sourceStream.pipe(decoder);
        decoders.push(decoder);
      }
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const destroyStreams = () => {
      for (const d of decoders) d.destroy();
      res.destroy();
    };

    sourceStream.on("data", (chunk: Buffer | Uint8Array) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (total + buf.byteLength > cap) {
        const slice = buf.subarray(0, Math.max(0, cap - total));
        if (slice.byteLength > 0) chunks.push(slice);
        total = cap;
        settled = true;
        destroyStreams();
        resolve({ status, headers: respHeaders, bodyText: Buffer.concat(chunks).toString("utf8") });
        return;
      }
      chunks.push(buf);
      total += buf.byteLength;
    });
    sourceStream.on("end", () => {
      if (settled) return;
      settled = true;
      resolve({ status, headers: respHeaders, bodyText: Buffer.concat(chunks).toString("utf8") });
    });
    const onStreamError = (err: Error) => {
      if (settled || total >= cap) return;
      settled = true;
      destroyStreams();
      reject(err);
    };
    sourceStream.on("error", onStreamError);
    if (sourceStream !== res) {
      res.on("error", onStreamError);
    }
  });
}
