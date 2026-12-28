import { degrees, PDFDocument, rgb } from "pdf-lib";
import type {
  PdfFreeTextDraftItem,
  PdfInkColor,
  PdfRedactedPagePayload,
  PdfStampDraftItem,
} from "@veloom/shared";
import {
  normalizedAngle,
  normalizedRectToPdfRect,
  screenNormalizedToPdfPoint,
} from "./PdfGeometryHelpers.js";
export {
  inferAnnotationColor,
  parseQuadPointsToNormalizedRects,
  PDF_ANNOTATION_RGB,
  resolveAnnotationRgb,
} from "./PdfGeometryHelpers.js";
import {
  CJK_FONT_EMBED_UNAVAILABLE_ERROR,
  embedFontForText,
  sanitizeAsciiFallback,
  type EmbedFontOptions,
} from "./PdfLibHelpers.js";

const MAX_STAMP_BYTES = 4 * 1024 * 1024;
const MAX_REDACT_PAGE_BYTES = 12 * 1024 * 1024;
const MAX_REDACT_TOTAL_BYTES = 60 * 1024 * 1024;

const INK_RGB: Record<PdfInkColor, [number, number, number]> = {
  black: [0.09, 0.09, 0.11],
  blue: [0.15, 0.39, 0.92],
  red: [0.86, 0.15, 0.15],
};

function verifyPngMagic(buf: Buffer): boolean {
  return (
    buf.byteLength >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

function verifyJpegMagic(buf: Buffer): boolean {
  return buf.byteLength >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

export async function applyPdfFreeTextItems(
  doc: PDFDocument,
  items: readonly PdfFreeTextDraftItem[],
  options?: EmbedFontOptions
): Promise<number> {
  if (items.length === 0) return 0;
  const allText = items.map((it) => it.text).join("\n");
  const { font, isStandardFont, unicodeFallbackUsed } = await embedFontForText(doc, allText, options);
  if (unicodeFallbackUsed) {
    throw new Error(CJK_FONT_EMBED_UNAVAILABLE_ERROR);
  }
  const pages = doc.getPages();
  let drawn = 0;

  for (const item of items) {
    if (item.page < 1 || item.page > pages.length) continue;
    const rawText = sanitizeAsciiFallback(item.text.replace(/\r\n?/g, "\n"), isStandardFont);
    if (!rawText.trim()) continue;
    const page = pages[item.page - 1]!;
    const box = page.getCropBox();
    const rot = normalizedAngle(page);
    const visualH = rot === 90 || rot === 270 ? box.width : box.height;
    const size = item.fontSizePt;
    const lineHeightPt = size * 1.28;
    const [r, g, b] = INK_RGB[item.color] ?? INK_RGB.black;
    const lines = rawText.split("\n");

    lines.forEach((line, lineIdx) => {
      if (!line) return;
      const lineSy = item.y + ((lineIdx + 0.85) * lineHeightPt) / Math.max(1, visualH);
      const { px, py } = screenNormalizedToPdfPoint(item.x, Math.min(0.99, lineSy), box, rot);
      page.drawText(line, {
        x: px,
        y: py,
        size,
        font,
        color: rgb(r, g, b),
        rotate: rot !== 0 ? degrees(rot) : undefined,
      });
    });
    drawn += 1;
  }
  return drawn;
}

export async function applyPdfStampItems(
  doc: PDFDocument,
  items: readonly PdfStampDraftItem[]
): Promise<number> {
  if (items.length === 0) return 0;
  const pages = doc.getPages();
  let drawn = 0;

  for (const item of items) {
    if (item.page < 1 || item.page > pages.length) continue;
    const cleanB64 = item.dataBase64.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
    const buf = Buffer.from(cleanB64, "base64");
    if (buf.byteLength === 0 || buf.byteLength > MAX_STAMP_BYTES) {
      throw new Error("签名/印章图片体积无效或超出 4 MB 上限");
    }
    const image =
      item.mimeType === "image/png"
        ? verifyPngMagic(buf)
          ? await doc.embedPng(buf)
          : (() => {
              throw new Error("无效的 PNG 签名图片数据");
            })()
        : verifyJpegMagic(buf)
          ? await doc.embedJpg(buf)
          : (() => {
              throw new Error("无效的 JPEG 签名图片数据");
            })();

    const page = pages[item.page - 1]!;
    const rot = normalizedAngle(page);
    const [x1, y1, x2, y2] = normalizedRectToPdfRect(page, item.rect);
    const w = Math.max(8, x2 - x1);
    const h = Math.max(8, y2 - y1);

    if (rot === 0) {
      page.drawImage(image, { x: x1, y: y1, width: w, height: h });
    } else if (rot === 90) {
      page.drawImage(image, { x: x2, y: y1, width: h, height: w, rotate: degrees(90) });
    } else if (rot === 180) {
      page.drawImage(image, { x: x2, y: y2, width: w, height: h, rotate: degrees(180) });
    } else {
      page.drawImage(image, { x: x1, y: y2, width: h, height: w, rotate: degrees(270) });
    }
    drawn += 1;
  }
  return drawn;
}

/**
 * Replaces ONLY the specified pages with freshly synthesized image-only pages
 * sized to the original visual dimensions, eliminating all underlying text streams,
 * annotations, and hidden objects while preserving untouched pages verbatim as vectors.
 */
export async function applyPdfRedactedPages(
  loadedDoc: PDFDocument,
  redactedPages: readonly PdfRedactedPagePayload[]
): Promise<PDFDocument> {
  if (redactedPages.length === 0) {
    throw new Error("请至少框选一处需要涂黑脱敏的区域");
  }
  const total = loadedDoc.getPageCount();
  const replacementMap = new Map<number, Buffer>();
  let totalBytes = 0;

  for (const entry of redactedPages) {
    if (entry.page < 1 || entry.page > total) {
      throw new Error(`脱敏页码超出范围：${entry.page}`);
    }
    const cleanB64 = entry.pngBase64.replace(/^data:image\/png;base64,/i, "").replace(/\s+/g, "");
    const buf = Buffer.from(cleanB64, "base64");
    if (buf.byteLength === 0 || buf.byteLength > MAX_REDACT_PAGE_BYTES || !verifyPngMagic(buf)) {
      throw new Error(`第 ${entry.page} 页脱敏栅格数据无效或超出 12 MB 上限`);
    }
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_REDACT_TOTAL_BYTES) {
      throw new Error("脱敏页面图像总大小超出 60 MB 安全上限");
    }
    replacementMap.set(entry.page, buf);
  }

  const nextDoc = await PDFDocument.create();
  for (let p = 1; p <= total; p += 1) {
    const pngBuf = replacementMap.get(p);
    if (!pngBuf) {
      const [copied] = await nextDoc.copyPages(loadedDoc, [p - 1]);
      nextDoc.addPage(copied!);
      continue;
    }
    const origPage = loadedDoc.getPage(p - 1);
    const crop = origPage.getCropBox();
    const rot = normalizedAngle(origPage);
    const visW = rot === 90 || rot === 270 ? crop.height : crop.width;
    const visH = rot === 90 || rot === 270 ? crop.width : crop.height;
    const embedded = await nextDoc.embedPng(pngBuf);
    const cleanPage = nextDoc.addPage([Math.max(1, visW), Math.max(1, visH)]);
    cleanPage.drawImage(embedded, { x: 0, y: 0, width: visW, height: visH });
  }
  return nextDoc;
}
