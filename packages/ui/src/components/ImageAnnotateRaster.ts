import {
  getBrushPreset,
  type ImageAnnotateOp,
  MAX_CHAT_IMAGE_BYTES,
  MIN_REDACT_MOSAIC_BLOCK_PX,
  type NormalizedRect,
  type RasterizedImageResult,
  type RedactStyle,
} from "./ImageAnnotateTypes.js";

export interface PixelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PixelBufferLike {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

const SOLID_DARK_RGBA: readonly [number, number, number, number] = [17, 24, 39, 255];
const SOLID_LIGHT_RGBA: readonly [number, number, number, number] = [248, 250, 252, 255];
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;

export function estimateBase64Bytes(dataBase64: string): number {
  const clean = dataBase64.replace(/\s+/g, "");
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

export function computeCropPixelRect(
  naturalWidth: number,
  naturalHeight: number,
  crop: NormalizedRect | null
): PixelRect {
  const w = Math.max(1, Math.round(naturalWidth));
  const h = Math.max(1, Math.round(naturalHeight));
  if (!crop) return { x: 0, y: 0, w, h };
  const x0 = Math.max(0, Math.min(w - 1, Math.round(crop.x * w)));
  const y0 = Math.max(0, Math.min(h - 1, Math.round(crop.y * h)));
  const x1 = Math.max(x0 + 1, Math.min(w, Math.round((crop.x + crop.w) * w)));
  const y1 = Math.max(y0 + 1, Math.min(h, Math.round((crop.y + crop.h) * h)));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Computes an adaptive coarse mosaic block size (>= 16px) based on the image short edge.
 * Coarse block-mean averaging destroys fine text and QR structures irreversibly (never Gaussian blur).
 */
export function computeAdaptiveMosaicBlockSize(fullWidth: number, fullHeight: number): number {
  const shortEdge = Math.min(Math.max(1, fullWidth), Math.max(1, fullHeight));
  return Math.max(MIN_REDACT_MOSAIC_BLOCK_PX, Math.round(shortEdge / 28));
}

function partitionMosaicAxis(start: number, end: number, blockSize: number): Array<[number, number]> {
  const span = end - start;
  if (span <= 0) return [];
  if (span <= blockSize) return [[start, end]];
  const segments: Array<[number, number]> = [];
  for (let pos = start; pos < end; pos += blockSize) {
    segments.push([pos, Math.min(end, pos + blockSize)]);
  }
  const minTrailing = Math.max(4, Math.floor(blockSize / 2));
  if (segments.length >= 2) {
    const last = segments[segments.length - 1]!;
    if (last[1] - last[0] < minTrailing) {
      segments[segments.length - 2]![1] = last[1];
      segments.pop();
    }
  }
  return segments;
}

/**
 * Directly overwrites pixels inside each redacted rectangle in an RGBA ImageData buffer.
 * Operates in-place so the original pixels within redacted bounds are irreversibly destroyed.
 */
export function applyRedactionsToImageData(
  buffer: PixelBufferLike,
  redactions: ReadonlyArray<{ style: RedactStyle; rect: NormalizedRect }>,
  fullWidth: number,
  fullHeight: number,
  cropPx: PixelRect
): void {
  if (redactions.length === 0 || buffer.width <= 0 || buffer.height <= 0) return;
  const blockSize = computeAdaptiveMosaicBlockSize(fullWidth, fullHeight);
  const { width, height, data } = buffer;

  for (const item of redactions) {
    const absX0 = Math.floor(item.rect.x * fullWidth);
    const absY0 = Math.floor(item.rect.y * fullHeight);
    const absX1 = Math.ceil((item.rect.x + item.rect.w) * fullWidth);
    const absY1 = Math.ceil((item.rect.y + item.rect.h) * fullHeight);

    const rx0 = Math.max(0, Math.min(width, absX0 - cropPx.x));
    const ry0 = Math.max(0, Math.min(height, absY0 - cropPx.y));
    const rx1 = Math.max(0, Math.min(width, absX1 - cropPx.x));
    const ry1 = Math.max(0, Math.min(height, absY1 - cropPx.y));
    if (rx1 <= rx0 || ry1 <= ry0) continue;

    if (item.style === "solid_dark" || item.style === "solid_light") {
      const [r, g, b, a] = item.style === "solid_dark" ? SOLID_DARK_RGBA : SOLID_LIGHT_RGBA;
      for (let py = ry0; py < ry1; py += 1) {
        const rowOffset = py * width * 4;
        for (let px = rx0; px < rx1; px += 1) {
          const idx = rowOffset + px * 4;
          data[idx] = r;
          data[idx + 1] = g;
          data[idx + 2] = b;
          data[idx + 3] = a;
        }
      }
      continue;
    }

    // Coarse block-mean mosaic anchored to (rx0, ry0) with trailing narrow slivers merged
    const yRanges = partitionMosaicAxis(ry0, ry1, blockSize);
    const xRanges = partitionMosaicAxis(rx0, rx1, blockSize);

    for (const [yStart, yEnd] of yRanges) {
      for (const [xStart, xEnd] of xRanges) {
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let count = 0;

        for (let py = yStart; py < yEnd; py += 1) {
          const rowOffset = py * width * 4;
          for (let px = xStart; px < xEnd; px += 1) {
            const idx = rowOffset + px * 4;
            sumR += data[idx] ?? 0;
            sumG += data[idx + 1] ?? 0;
            sumB += data[idx + 2] ?? 0;
            count += 1;
          }
        }
        if (count === 0) continue;
        // A single source pixel has no neighbours to average.
        const avgR = count === 1 ? SOLID_DARK_RGBA[0] : Math.round(sumR / count);
        const avgG = count === 1 ? SOLID_DARK_RGBA[1] : Math.round(sumG / count);
        const avgB = count === 1 ? SOLID_DARK_RGBA[2] : Math.round(sumB / count);

        for (let py = yStart; py < yEnd; py += 1) {
          const rowOffset = py * width * 4;
          for (let px = xStart; px < xEnd; px += 1) {
            const idx = rowOffset + px * 4;
            data[idx] = avgR;
            data[idx + 1] = avgG;
            data[idx + 2] = avgB;
            data[idx + 3] = 255;
          }
        }
      }
    }
  }
}

export function drawAnnotationsOnCanvas(
  ctx: CanvasRenderingContext2D,
  ops: ReadonlyArray<ImageAnnotateOp>,
  fullWidth: number,
  fullHeight: number,
  cropPx: PixelRect
): void {
  const shortEdge = Math.min(fullWidth, fullHeight);
  const scale = Math.max(1, shortEdge / 640);
  const strokeWidth = Math.max(2.5, 3 * scale);
  const haloWidth = strokeWidth + 2 * scale;

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  for (const op of ops) {
    if (op.kind === "redact") continue;
    const brush = getBrushPreset(op.colorId);

    if (op.kind === "rect") {
      const x = op.rect.x * fullWidth - cropPx.x;
      const y = op.rect.y * fullHeight - cropPx.y;
      const w = op.rect.w * fullWidth;
      const h = op.rect.h * fullHeight;
      if (w < 1 || h < 1) continue;
      ctx.strokeStyle = brush.halo;
      ctx.lineWidth = haloWidth;
      ctx.strokeRect(x, y, w, h);
      ctx.strokeStyle = brush.stroke;
      ctx.lineWidth = strokeWidth;
      ctx.strokeRect(x, y, w, h);
      continue;
    }

    if (op.kind === "arrow") {
      const x1 = op.x1 * fullWidth - cropPx.x;
      const y1 = op.y1 * fullHeight - cropPx.y;
      const x2 = op.x2 * fullWidth - cropPx.x;
      const y2 = op.y2 * fullHeight - cropPx.y;
      const dx = x2 - x1;
      const dy = y2 - y1;
      const len = Math.hypot(dx, dy);
      if (len < 2) continue;
      const angle = Math.atan2(dy, dx);
      const headLen = Math.min(len * 0.45, Math.max(14, 16 * scale));
      const headAngle = Math.PI / 6;
      const shaftEndX = x2 - Math.cos(angle) * headLen * 0.6;
      const shaftEndY = y2 - Math.sin(angle) * headLen * 0.6;

      // White halo shaft
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(shaftEndX, shaftEndY);
      ctx.strokeStyle = brush.halo;
      ctx.lineWidth = haloWidth;
      ctx.stroke();

      // Colored shaft
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(shaftEndX, shaftEndY);
      ctx.strokeStyle = brush.stroke;
      ctx.lineWidth = strokeWidth;
      ctx.stroke();

      // Filled arrowhead
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - headLen * Math.cos(angle - headAngle), y2 - headLen * Math.sin(angle - headAngle));
      ctx.lineTo(x2 - headLen * Math.cos(angle + headAngle), y2 - headLen * Math.sin(angle + headAngle));
      ctx.closePath();
      ctx.fillStyle = brush.stroke;
      ctx.fill();
      ctx.strokeStyle = brush.halo;
      ctx.lineWidth = Math.max(1.2, 1.5 * scale);
      ctx.stroke();
      continue;
    }

    if (op.kind === "step") {
      const cx = op.x * fullWidth - cropPx.x;
      const cy = op.y * fullHeight - cropPx.y;
      const radius = Math.max(13, 14 * scale);

      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fillStyle = brush.stroke;
      ctx.fill();
      ctx.strokeStyle = brush.halo;
      ctx.lineWidth = Math.max(2, 2.2 * scale);
      ctx.stroke();

      const fontSize = Math.round(radius * 1.15);
      ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
      ctx.fillStyle = brush.ink;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(op.index), cx, cy + 0.5);
      continue;
    }

    if (op.kind === "text") {
      const text = op.text.trim();
      if (!text) continue;
      const tx = op.x * fullWidth - cropPx.x;
      const ty = op.y * fullHeight - cropPx.y;
      const fontSize = Math.max(14, Math.round(16 * scale));
      const padX = Math.round(8 * scale);
      const padY = Math.round(4 * scale);
      ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
      const metrics = ctx.measureText(text);
      const boxW = metrics.width + padX * 2;
      const boxH = fontSize + padY * 2;

      ctx.fillStyle = brush.stroke;
      ctx.beginPath();
      if (typeof ctx.roundRect === "function") {
        ctx.roundRect(tx, ty - boxH / 2, boxW, boxH, Math.max(4, 6 * scale));
      } else {
        ctx.rect(tx, ty - boxH / 2, boxW, boxH);
      }
      ctx.fill();
      ctx.strokeStyle = brush.halo;
      ctx.lineWidth = Math.max(1.5, 1.8 * scale);
      ctx.stroke();

      ctx.fillStyle = brush.ink;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(text, tx + padX, ty + 0.5);
    }
  }

  ctx.restore();
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to load image for rasterization"));
    img.src = src;
  });
}

function encodeCanvasWithinBudget(
  sourceCanvas: HTMLCanvasElement,
  maxBytes: number
): { dataUrl: string; dataBase64: string; mimeType: string; size: number; width: number; height: number } {
  const extract = (dataUrl: string, mimeType: string, width: number, height: number) => {
    const commaIdx = dataUrl.indexOf(",");
    const dataBase64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : "";
    return {
      dataUrl,
      dataBase64,
      mimeType,
      size: estimateBase64Bytes(dataBase64),
      width,
      height,
    };
  };

  // 1. Default lossless PNG re-encode (naturally strips all EXIF/GPS/IPTC/XMP chunks)
  const pngUrl = sourceCanvas.toDataURL("image/png");
  const png = extract(pngUrl, "image/png", sourceCanvas.width, sourceCanvas.height);
  if (png.size <= maxBytes) return png;

  // 2. High-quality JPEG fallback if PNG exceeds MAX_CHAT_IMAGE_BYTES
  for (const quality of [0.92, 0.84]) {
    const jpgUrl = sourceCanvas.toDataURL("image/jpeg", quality);
    const jpg = extract(jpgUrl, "image/jpeg", sourceCanvas.width, sourceCanvas.height);
    if (jpg.size <= maxBytes) return jpg;
  }

  // 3. Proportional downscale loop if still above budget
  let curCanvas = sourceCanvas;
  let lastResult = png;
  for (let pass = 0; pass < 4; pass += 1) {
    const nextW = Math.max(1, Math.round(curCanvas.width * 0.75));
    const nextH = Math.max(1, Math.round(curCanvas.height * 0.75));
    const scaled = document.createElement("canvas");
    scaled.width = nextW;
    scaled.height = nextH;
    const sctx = scaled.getContext("2d");
    if (!sctx) break;
    sctx.drawImage(curCanvas, 0, 0, nextW, nextH);
    const jpgUrl = scaled.toDataURL("image/jpeg", 0.86);
    lastResult = extract(jpgUrl, "image/jpeg", nextW, nextH);
    if (lastResult.size <= maxBytes) return lastResult;
    curCanvas = scaled;
  }
  return lastResult;
}

/**
 * Offscreen physical-resolution burn-in pipeline:
 * base image -> pixel-level redactions (ImageData) -> crop -> vector annotations -> flat PNG/JPEG (0 EXIF).
 */
export async function rasterizeAnnotatedImage(input: {
  src: string;
  ops: ReadonlyArray<ImageAnnotateOp>;
  crop: NormalizedRect | null;
  maxBytes?: number;
}): Promise<RasterizedImageResult> {
  if (!SAFE_DATA_IMAGE_RE.test(input.src.trim()) && !input.src.startsWith("blob:")) {
    throw new Error("Unsupported image source");
  }
  const img = await loadImageElement(input.src);
  const fullW = Math.max(1, img.naturalWidth || img.width);
  const fullH = Math.max(1, img.naturalHeight || img.height);
  const cropPx = computeCropPixelRect(fullW, fullH, input.crop);

  const redactions = input.ops.filter(
    (op): op is Extract<ImageAnnotateOp, { kind: "redact" }> => op.kind === "redact"
  );
  // Preserve each mosaic's original block grid and samples, including pixels just
  // outside the crop. A cropped sliver must never form a new one-pixel block.
  const work = { ...cropPx };
  for (const { style, rect } of redactions) {
    if (style !== "mosaic") continue;
    const right = Math.max(work.x + work.w, Math.min(fullW, Math.ceil((rect.x + rect.w) * fullW)));
    const bottom = Math.max(work.y + work.h, Math.min(fullH, Math.ceil((rect.y + rect.h) * fullH)));
    work.x = Math.min(work.x, Math.max(0, Math.floor(rect.x * fullW)));
    work.y = Math.min(work.y, Math.max(0, Math.floor(rect.y * fullH)));
    work.w = right - work.x;
    work.h = bottom - work.y;
  }
  const canvas = document.createElement("canvas");
  canvas.width = work.w;
  canvas.height = work.h;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Canvas 2D context unavailable");
  }
  ctx.drawImage(img, work.x, work.y, work.w, work.h, 0, 0, work.w, work.h);
  if (redactions.length > 0) {
    const imgData = ctx.getImageData(0, 0, work.w, work.h);
    applyRedactionsToImageData(imgData, redactions, fullW, fullH, work);
    if (work.w !== cropPx.w || work.h !== cropPx.h) {
      canvas.width = cropPx.w;
      canvas.height = cropPx.h;
    }
    ctx.putImageData(imgData, work.x - cropPx.x, work.y - cropPx.y);
  }

  drawAnnotationsOnCanvas(ctx, input.ops, fullW, fullH, cropPx);
  return encodeCanvasWithinBudget(canvas, input.maxBytes ?? MAX_CHAT_IMAGE_BYTES);
}

export async function copyImageDataUrlToClipboard(dataUrl: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard) return false;
  const ClipboardItemCtor = globalThis.ClipboardItem;
  if (typeof ClipboardItemCtor !== "function" || typeof navigator.clipboard.write !== "function") {
    return false;
  }
  try {
    let pngDataUrl = dataUrl;
    if (!/^data:image\/png;base64,/i.test(dataUrl)) {
      const rendered = await rasterizeAnnotatedImage({ src: dataUrl, ops: [], crop: null });
      pngDataUrl = rendered.dataUrl;
    }
    const commaIdx = pngDataUrl.indexOf(",");
    const base64 = commaIdx >= 0 ? pngDataUrl.slice(commaIdx + 1) : "";
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: "image/png" });
    await navigator.clipboard.write([new ClipboardItemCtor({ "image/png": blob })]);
    return true;
  } catch {
    return false;
  }
}
