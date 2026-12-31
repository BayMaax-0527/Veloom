/**
 * Pure zero-dependency raster image magic-byte sniffer (PNG / JPEG / GIF / WebP).
 * Kept in a standalone leaf module so lightweight bundles (e.g. MediaSession / OAuth window)
 * never transitively pull in `DocumentVisual` / `pdfjs-dist` / `zod`.
 */
export function detectImageMime(bytes: Buffer): "image/png" | "image/jpeg" | "image/gif" | "image/webp" {
  if (bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "image/png";
  if (bytes.subarray(0, 3).toString("hex") === "ffd8ff") return "image/jpeg";
  if (/^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
    return "image/webp";
  }
  throw new Error("图片格式不支持或签名无效");
}
