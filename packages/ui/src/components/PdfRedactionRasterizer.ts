import type { PdfRegionRect } from "@veloom/shared";
import type * as pdfjsLib from "pdfjs-dist";

const MAX_RASTER_DIM = 3200;
const DEFAULT_REDACT_SCALE = 3;

/**
 * Rasterizes a PDF page into a PNG image with opaque black redaction boxes burned in,
 * so the underlying text/vector streams are irreversibly eliminated on redacted pages.
 */
export async function rasterizeRedactedPdfPage(
  pdfDoc: pdfjsLib.PDFDocumentProxy,
  pageNumber: number,
  rects: readonly PdfRegionRect[]
): Promise<string> {
  const page = await pdfDoc.getPage(pageNumber);
  const baseVp = page.getViewport({ scale: 1 });
  const maxBase = Math.max(1, baseVp.width, baseVp.height);
  const scale = Math.min(DEFAULT_REDACT_SCALE, MAX_RASTER_DIM / maxBase);
  const vp = page.getViewport({ scale });

  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(vp.width));
  canvas.height = Math.max(1, Math.round(vp.height));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context unavailable");

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  await page.render({ canvasContext: ctx, viewport: vp, canvas }).promise;

  // Burn opaque solid black rectangles directly into the rasterized pixels
  ctx.fillStyle = "#000000";
  for (const rect of rects) {
    const x = Math.floor(rect.x * canvas.width);
    const y = Math.floor(rect.y * canvas.height);
    const w = Math.max(1, Math.ceil(rect.w * canvas.width));
    const h = Math.max(1, Math.ceil(rect.h * canvas.height));
    ctx.fillRect(x, y, w, h);
  }

  const dataUrl = canvas.toDataURL("image/png");
  const comma = dataUrl.indexOf(",");
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}
