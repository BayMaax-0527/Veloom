import { PDFArray, PDFName, PDFNumber, type PDFDict, type PDFPage } from "pdf-lib";
import type { PdfAnnotationColor, PdfMarkupKind, PdfRegionRect } from "@veloom/shared";

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

export function normalizedAngle(page: PDFPage): 0 | 90 | 180 | 270 {
  const raw = ((page.getRotation().angle % 360) + 360) % 360;
  if (raw === 90 || raw === 180 || raw === 270) return raw;
  return 0;
}

function pdfPointToScreenNormalized(
  px: number,
  py: number,
  box: { x: number; y: number; width: number; height: number },
  rot: 0 | 90 | 180 | 270
): { sx: number; sy: number } {
  const u = box.width > 0 ? (px - box.x) / box.width : 0;
  const v = box.height > 0 ? (py - box.y) / box.height : 0;
  if (rot === 90) return { sx: v, sy: u };
  if (rot === 180) return { sx: 1 - u, sy: v };
  if (rot === 270) return { sx: 1 - v, sy: 1 - u };
  return { sx: u, sy: 1 - v };
}

export function screenNormalizedToPdfPoint(
  sx: number,
  sy: number,
  box: { x: number; y: number; width: number; height: number },
  rot: 0 | 90 | 180 | 270
): { px: number; py: number } {
  let u = sx;
  let v = 1 - sy;
  if (rot === 90) {
    u = sy;
    v = sx;
  } else if (rot === 180) {
    u = 1 - sx;
    v = sy;
  } else if (rot === 270) {
    u = 1 - sy;
    v = 1 - sx;
  }
  return {
    px: box.x + u * box.width,
    py: box.y + v * box.height,
  };
}

export function pdfRectToNormalizedRect(
  page: PDFPage,
  rect: [number, number, number, number]
): PdfRegionRect {
  const box = page.getCropBox();
  const rot = normalizedAngle(page);
  const p1 = pdfPointToScreenNormalized(rect[0], rect[1], box, rot);
  const p2 = pdfPointToScreenNormalized(rect[2], rect[3], box, rot);
  const x1 = clamp01(Math.min(p1.sx, p2.sx));
  const y1 = clamp01(Math.min(p1.sy, p2.sy));
  const x2 = clamp01(Math.max(p1.sx, p2.sx));
  const y2 = clamp01(Math.max(p1.sy, p2.sy));
  return {
    x: Number(x1.toFixed(5)),
    y: Number(y1.toFixed(5)),
    w: Number(Math.max(0.012, x2 - x1).toFixed(5)),
    h: Number(Math.max(0.012, y2 - y1).toFixed(5)),
  };
}

export function normalizedRectToPdfRect(
  page: PDFPage,
  rect: PdfRegionRect
): [number, number, number, number] {
  const box = page.getCropBox();
  const rot = normalizedAngle(page);
  const sx1 = clamp01(rect.x);
  const sy1 = clamp01(rect.y);
  const sx2 = clamp01(rect.x + Math.max(0.008, rect.w));
  const sy2 = clamp01(rect.y + Math.max(0.008, rect.h));
  const p1 = screenNormalizedToPdfPoint(sx1, sy1, box, rot);
  const p2 = screenNormalizedToPdfPoint(sx2, sy2, box, rot);
  return [Math.min(p1.px, p2.px), Math.min(p1.py, p2.py), Math.max(p1.px, p2.px), Math.max(p1.py, p2.py)];
}

export const PDF_ANNOTATION_RGB: Record<PdfAnnotationColor, [number, number, number]> = {
  yellow: [1, 0.9, 0.32],
  green: [0.35, 0.78, 0.45],
  red: [0.92, 0.35, 0.35],
  blue: [0.32, 0.58, 0.95],
};

export function resolveAnnotationRgb(
  kind: PdfMarkupKind,
  color?: PdfAnnotationColor
): [number, number, number] {
  if (color && PDF_ANNOTATION_RGB[color]) return PDF_ANNOTATION_RGB[color];
  if (kind === "note") return [1, 0.85, 0.3];
  return PDF_ANNOTATION_RGB.yellow;
}

export function inferAnnotationColor(dict: PDFDict): PdfAnnotationColor | undefined {
  const cArr = dict.lookupMaybe(PDFName.of("C"), PDFArray);
  if (!cArr || cArr.size() < 3) return undefined;
  const rObj = cArr.lookup(0);
  const gObj = cArr.lookup(1);
  const bObj = cArr.lookup(2);
  if (!(rObj instanceof PDFNumber) || !(gObj instanceof PDFNumber) || !(bObj instanceof PDFNumber)) {
    return undefined;
  }
  const r = rObj.asNumber();
  const g = gObj.asNumber();
  const b = bObj.asNumber();
  let best: PdfAnnotationColor = "yellow";
  let bestDist = Number.POSITIVE_INFINITY;
  for (const [name, target] of Object.entries(PDF_ANNOTATION_RGB) as Array<
    [PdfAnnotationColor, [number, number, number]]
  >) {
    const dist = (r - target[0]) ** 2 + (g - target[1]) ** 2 + (b - target[2]) ** 2;
    if (dist < bestDist) {
      bestDist = dist;
      best = name;
    }
  }
  return bestDist <= 0.36 ? best : undefined;
}

export function parseQuadPointsToNormalizedRects(page: PDFPage, dict: PDFDict): PdfRegionRect[] | undefined {
  const qp = dict.lookupMaybe(PDFName.of("QuadPoints"), PDFArray);
  if (!qp || qp.size() < 8) return undefined;
  const rects: PdfRegionRect[] = [];
  for (let i = 0; i + 7 < qp.size(); i += 8) {
    const xs: number[] = [];
    const ys: number[] = [];
    let valid = true;
    for (let j = 0; j < 8; j += 2) {
      const xo = qp.lookup(i + j);
      const yo = qp.lookup(i + j + 1);
      if (!(xo instanceof PDFNumber) || !(yo instanceof PDFNumber)) {
        valid = false;
        break;
      }
      xs.push(xo.asNumber());
      ys.push(yo.asNumber());
    }
    if (!valid) continue;
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    if (maxX > minX && maxY > minY) {
      rects.push(pdfRectToNormalizedRect(page, [minX, minY, maxX, maxY]));
    }
  }
  return rects.length > 0 ? rects : undefined;
}
