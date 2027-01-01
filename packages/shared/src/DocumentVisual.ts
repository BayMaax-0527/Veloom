import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { toUnpackedAsarPath } from "./AsarPath.js";
import { isHeicImageExt } from "./AttachmentTypes.js";
import {
  selectPages,
  type DocumentReadOptions,
  type DocumentContent,
  type DocumentFigure,
  type DocumentImage,
} from "./DocumentReadContract.js";
import { isHeicBuffer, MAX_HEIC_SOURCE_BYTES, transcodeHeicFileToJpegBufferShared } from "./HeicTranscode.js";
import { pdfTextInBox } from "./ScopedAttachmentHelpers.js";
import { detectImageMime } from "./ImageMimeSniff.js";

export { detectImageMime };

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_CANVAS_PIXELS = 32 * 1024 * 1024;
const pdfPackage = () => createRequire(import.meta.url).resolve("pdfjs-dist/package.json");
// Resolve PDF.js's optional native renderer in the same package context as PDF.js.
function renderer() {
  return createRequire(pdfPackage())("@napi-rs/canvas") as typeof import("@napi-rs/canvas");
}

function localImagePath(opts: DocumentReadOptions, target: string) {
  try {
    if (
      !target ||
      target.startsWith("//") ||
      (/^[a-z][\w+.-]*:/i.test(target) && !/^file:\/\//i.test(target) && !/^[a-z]:[\\/]/i.test(target))
    ) {
      return undefined;
    }
    const raw = target.split(/[?#]/)[0];
    return /^file:\/\//i.test(raw)
      ? fileURLToPath(raw)
      : resolve(dirname(opts.filePath), decodeURIComponent(raw));
  } catch {
    return undefined;
  }
}
export function linkedFigure(
  opts: DocumentReadOptions,
  number: number,
  target: string,
  label: string
): DocumentFigure {
  const path = localImagePath(opts, target);
  if (path) opts.onImageReference?.(path);
  return {
    number,
    label,
    load: async () => {
      const data = /^data:image\/[\w.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(target);
      if (data) {
        if (Buffer.byteLength(data[1], "base64") > MAX_IMAGE_BYTES)
          throw new Error("内嵌图片超出安全解码范围");
        return Buffer.from(data[1], "base64");
      }
      if (!path || !opts.authorizeImage) throw new Error("图片未单独授权或为外链");
      const authorized = await opts.authorizeImage(path);
      const bytes = await loadImageFile(authorized, opts.signal);
      if (
        opts.imageRevisions &&
        opts.imageRevisions[authorized] !== createHash("sha256").update(bytes).digest("hex")
      )
        throw new Error("引用图片版本或授权已变更");
      return bytes;
    },
  };
}

export async function loadImageFile(path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const ext = extname(path).toLowerCase();
  const isHeicExt = isHeicImageExt(ext);
  const maxRawBytes = isHeicExt ? MAX_HEIC_SOURCE_BYTES : MAX_IMAGE_BYTES;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > maxRawBytes) {
      throw new Error("图片文件无效或超出安全解码范围");
    }
    bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, info.size - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error("图片文件在读取过程中发生变化");
  } finally {
    await handle.close();
  }
  if (isHeicExt || isHeicBuffer(bytes)) {
    const transcoded = await transcodeHeicFileToJpegBufferShared(path, {
      maxSourceBytes: MAX_HEIC_SOURCE_BYTES,
      maxOutputBytes: MAX_IMAGE_BYTES,
      signal,
    });
    return transcoded.buffer;
  }
  return bytes;
}
function readHeaderDimensions(bytes: Buffer, mime: string): { width: number; height: number } | null {
  if (mime === "image/png" && bytes.length >= 24) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (mime === "image/gif" && bytes.length >= 10) {
    return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  }
  if (mime === "image/webp" && bytes.length >= 30) {
    const chunk = bytes.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      return {
        width: 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)),
        height: 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)),
      };
    }
    if (chunk === "VP8L" && bytes.length >= 25) {
      const bits = bytes.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8 " && bytes.length >= 30) {
      return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
    }
  }
  if (mime === "image/jpeg") {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) break;
      const marker = bytes[i + 1]!;
      if (marker === 0xd9 || marker === 0xda) break;
      const len = bytes.readUInt16BE(i + 2);
      if (len < 2 || i + 2 + len > bytes.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        return { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
  }
  return null;
}
function validateSize(width: number, height: number) {
  if (!Number.isFinite(width * height) || width <= 0 || height <= 0 || width * height > MAX_CANVAS_PIXELS)
    throw new Error("图像像素超出安全解码范围");
}
async function crop(bytes: Buffer, mime: string, region: NonNullable<DocumentReadOptions["region"]>) {
  const headerDims = readHeaderDimensions(bytes, mime);
  if (headerDims) validateSize(headerDims.width, headerDims.height);
  const { createCanvas, loadImage } = renderer();
  const image = await loadImage(bytes);
  validateSize(image.width, image.height);
  const w = Math.max(1, Math.ceil(image.width * region.width)),
    h = Math.max(1, Math.ceil(image.height * region.height));
  validateSize(w, h);
  const canvas = createCanvas(w, h);
  canvas
    .getContext("2d")
    .drawImage(image, -Math.floor(image.width * region.x), -Math.floor(image.height * region.y));
  const out = canvas.toBuffer("image/png");
  if (out.byteLength > MAX_IMAGE_BYTES) throw new Error("裁剪后图片超出安全大小上限");
  return out;
}

export async function selectImages(
  opts: DocumentReadOptions,
  content: DocumentContent,
  identity: { sourceId: string; revision: string }
) {
  const result: DocumentImage[] = [];
  if (opts.mode !== "read" || opts.layer === "text") return result;
  const byNumber = new Map(content.figures.map((f) => [f.number, f]));
  const selected =
    opts.imageNumbers ??
    content.figures.filter((f) => opts.layer !== "auto" || f.auto !== false).map((f) => f.number);
  if (!selected.length && opts.layer === "image") content.unavailable.push("指定范围无可读取图片");
  for (const imageNumber of new Set(selected)) {
    opts.signal?.throwIfAborted();
    try {
      const item = byNumber.get(imageNumber);
      if (!item) throw new Error("图号不在所选范围");
      const raw = await item.load();
      if (!raw.length || raw.byteLength > MAX_IMAGE_BYTES) throw new Error("图片超出安全解码范围或为空");
      const detected = detectImageMime(raw);
      const bytes = opts.region ? await crop(raw, detected, opts.region) : raw;
      const label = `${basename(opts.filePath)} #${imageNumber} · ${item.label}${opts.region ? " crop=" + JSON.stringify(opts.region) : ""}`;
      const digest = createHash("sha256").update(bytes).digest("hex");
      result.push({
        ...identity,
        label,
        source: "document",
        imageNumber,
        imageId: `${identity.sourceId}:${imageNumber}:${digest}`,
        mimeType: opts.region ? "image/png" : detected,
        dataBase64: bytes.toString("base64"),
        page: item.page,
      });
    } catch (e) {
      opts.signal?.throwIfAborted();
      content.unavailable.push(`image:${imageNumber}: ${e instanceof Error ? e.message : "图片读取失败"}`);
    }
  }
  return result;
}

export async function readPdf<T>(
  opts: DocumentReadOptions,
  consume: (content: DocumentContent) => Promise<T>
): Promise<T> {
  const pdf = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const rawAssets = dirname(pdfPackage());
  const assets = toUnpackedAsarPath(join(rawAssets, "cmaps")).endsWith("cmaps")
    ? dirname(toUnpackedAsarPath(join(rawAssets, "cmaps")))
    : rawAssets;
  const job = pdf.getDocument({
    url: pathToFileURL(opts.filePath).href,
    cMapUrl: join(assets, "cmaps") + "/",
    cMapPacked: true,
    standardFontDataUrl: join(assets, "standard_fonts") + "/",
    useSystemFonts: false,
    disableFontFace: true,
    useWorkerFetch: false,
    useWasm: false,
    enableXfa: false,
    disableAutoFetch: true,
    disableStream: true,
    stopAtErrors: true,
    verbosity: 0,
    maxImageSize: MAX_CANVAS_PIXELS,
  });
  const abortJob = () => {
    void job.destroy().catch(() => {});
  };
  opts.signal?.addEventListener("abort", abortJob, { once: true });
  try {
    opts.signal?.throwIfAborted();
    const doc = await job.promise;
    const [from, to] = selectPages(opts, doc.numPages);
    const content: DocumentContent = {
      kind: "pdf",
      totalPages: doc.numPages,
      pageRange: [from, to],
      text: "",
      location: `pages:${from}-${to}`,
      figures: [],
      catalog: [`PDF: ${doc.numPages} pages. imageNumbers = page numbers`],
      unavailable: [],
    };
    const blocks: string[] = [];
    const requested = new Set(opts.imageNumbers);
    const selectedPages = opts.selectedPages ? new Set(opts.selectedPages) : null;
    for (let n = from; n <= to; n++) {
      if (selectedPages && !selectedPages.has(n)) continue;
      opts.signal?.throwIfAborted();
      if (opts.mode === "catalog") break;
      if (opts.layer === "image" && requested.size && !requested.has(n)) continue;
      const page = n;
      const item: DocumentFigure = {
        number: n,
        page: n,
        label: `第 ${n} 页`,
        load: async () => {
          const pg = await doc.getPage(page);
          try {
            const viewport = pg.getViewport({ scale: 2 });
            const w = Math.ceil(viewport.width),
              h = Math.ceil(viewport.height);
            validateSize(w, h);
            const canvas = renderer().createCanvas(w, h);
            const task = pg.render({ canvas: canvas as never, viewport });
            const cancel = () => task.cancel();
            opts.signal?.addEventListener("abort", cancel, { once: true });
            try {
              await task.promise;
            } finally {
              opts.signal?.removeEventListener("abort", cancel);
            }
            return canvas.toBuffer("image/png");
          } finally {
            pg.cleanup();
          }
        },
      };
      content.figures.push(item);
      if (opts.layer === "image") continue;
      try {
        const pg = await doc.getPage(n);
        try {
          const layer = await pg.getTextContent();
          const rect = opts.textRegion;
          const viewport = rect ? pg.getViewport({ scale: 1 }) : null;
          const text = layer.items
            .map((i) => {
              if (!("str" in i)) return "";
              const value =
                rect && viewport
                  ? pdfTextInBox(i, pdf.Util.transform(viewport.transform, i.transform), viewport, rect)
                  : i.str;
              if (rect && !value) return "";
              return value + (i.hasEOL ? "\n" : " ");
            })
            .join("")
            .trim();
          blocks.push(`[第 ${page} 页 / 共 ${doc.numPages} 页]\n${text || "（本页无内嵌文字层）"}`);
          if (!text && opts.layer === "text")
            content.unavailable.push(`page:${page} 无文字层，请以 layer=image 读取`);
          if (opts.layer === "auto" && text) {
            const ops = await pg.getOperatorList();
            item.auto = ops.fnArray.some((code) =>
              [
                pdf.OPS.paintImageXObject,
                pdf.OPS.paintInlineImageXObject,
                pdf.OPS.paintImageMaskXObject,
                pdf.OPS.paintImageXObjectRepeat,
                pdf.OPS.paintImageMaskXObjectRepeat,
                pdf.OPS.paintImageMaskXObjectGroup,
                pdf.OPS.paintInlineImageXObjectGroup,
                pdf.OPS.beginAnnotation,
              ].includes(code)
            );
          }
        } finally {
          pg.cleanup();
        }
      } catch (e) {
        content.unavailable.push(`page:${page}: ${e instanceof Error ? e.message : "页面解析失败"}`);
      }
    }
    content.text = blocks.join("\n\n");
    return await consume(content);
  } finally {
    opts.signal?.removeEventListener("abort", abortJob);
    await job.destroy().catch(() => {});
  }
}
