import * as pdfjsLib from "pdfjs-dist";
import type { PdfRegionRect } from "../../../shared/src/Types.js";

export interface PdfAnchor {
  pageNumber: number;
  regionRect?: PdfRegionRect;
  regionRects?: PdfRegionRect[];
  extractedText: string;
}

export interface PdfTextSpan {
  start: number;
  end: number;
  rect: PdfRegionRect;
}

export interface CachedPageText {
  fullText: string;
  lowerText: string;
  spans: PdfTextSpan[];
}

export interface PdfSearchHit {
  id: string;
  pageNumber: number;
  rects: PdfRegionRect[];
  snippet: string;
}

export function base64ToUint8Array(base64: string | ArrayBuffer): Uint8Array {
  // PDF.js transfers its input to the worker. Keep the original usable for
  // reopening the tab and for a second effect mount.
  if (typeof base64 !== "string") return new Uint8Array(base64.slice(0));
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function formatRectPct(rect: PdfRegionRect): string {
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  return `(${pct(rect.x)}, ${pct(rect.y)}, ${pct(rect.w)}×${pct(rect.h)})`;
}

export function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

export async function extractPageSearchIndex(
  doc: pdfjsLib.PDFDocumentProxy,
  pageNo: number
): Promise<CachedPageText> {
  const page = await doc.getPage(pageNo);
  const viewport = page.getViewport({ scale: 1 });
  const textContent = await page.getTextContent();

  let fullText = "";
  const spans: PdfTextSpan[] = [];

  for (const rawItem of textContent.items) {
    if (!("str" in rawItem) || !rawItem.str) continue;
    const str = rawItem.str;
    const start = fullText.length;
    fullText += str;
    const end = fullText.length;

    const tx = pdfjsLib.Util.transform(viewport.transform, rawItem.transform);
    const fontHeight = Math.max(6, Math.hypot(tx[2], tx[3]) || rawItem.height || 10);
    const boxW = Math.max(4, rawItem.width || fontHeight * str.length * 0.55);
    const x = clamp01(tx[4] / viewport.width);
    const y = clamp01((tx[5] - fontHeight * 0.85) / viewport.height);
    const w = clamp01(boxW / viewport.width);
    const h = clamp01((fontHeight * 1.15) / viewport.height);

    spans.push({
      start,
      end,
      rect: { x, y, w: Math.max(0.01, Math.min(1 - x, w)), h: Math.max(0.012, Math.min(1 - y, h)) },
    });

    if ("hasEOL" in rawItem && rawItem.hasEOL) {
      fullText += " ";
    }
  }

  return {
    fullText,
    lowerText: fullText.toLowerCase(),
    spans,
  };
}

export function computeMatchRects(
  pageText: CachedPageText,
  matchStart: number,
  matchEnd: number
): PdfRegionRect[] {
  const rects: PdfRegionRect[] = [];
  for (const span of pageText.spans) {
    if (span.end <= matchStart) continue;
    if (span.start >= matchEnd) break;
    const spanLen = Math.max(1, span.end - span.start);
    const overlapStart = Math.max(span.start, matchStart);
    const overlapEnd = Math.min(span.end, matchEnd);
    const leftRatio = (overlapStart - span.start) / spanLen;
    const widthRatio = Math.max(0.08, (overlapEnd - overlapStart) / spanLen);
    rects.push({
      x: clamp01(span.rect.x + span.rect.w * leftRatio),
      y: span.rect.y,
      w: Math.max(0.01, Math.min(1, span.rect.w * widthRatio)),
      h: span.rect.h,
    });
  }
  return rects;
}

/**
 * Matches a review quote excerpt against a page's extracted text index, tolerating
 * whitespace/line-wrap differences and returning normalized bounding rectangles.
 */
export function findQuoteMatchRects(pageText: CachedPageText, quote: string): PdfRegionRect[] {
  const rawQuote = quote.trim();
  if (!rawQuote) return [];
  const lowerQuote = rawQuote.toLowerCase();

  // 1. Direct substring match
  const directIdx = pageText.lowerText.indexOf(lowerQuote);
  if (directIdx !== -1) {
    return computeMatchRects(pageText, directIdx, directIdx + lowerQuote.length);
  }

  // 2. Whitespace-collapsed match mapping back to original character offsets
  const compactChars: string[] = [];
  const origOffsets: number[] = [];
  for (let i = 0; i < pageText.lowerText.length; i += 1) {
    const ch = pageText.lowerText[i]!;
    if (!/\s/.test(ch)) {
      compactChars.push(ch);
      origOffsets.push(i);
    }
  }
  const compactHaystack = compactChars.join("");
  const compactNeedle = lowerQuote.replace(/\s+/g, "");
  if (!compactNeedle) return [];

  let foundCompact = compactHaystack.indexOf(compactNeedle);
  let matchedLen = compactNeedle.length;
  // 3. If a long quote slightly diverges near punctuation/tail, match its leading 24 chars
  if (foundCompact === -1 && compactNeedle.length > 24) {
    const prefix = compactNeedle.slice(0, 24);
    foundCompact = compactHaystack.indexOf(prefix);
    matchedLen = prefix.length;
  }
  if (foundCompact === -1) return [];

  const origStart = origOffsets[foundCompact] ?? 0;
  const origEnd =
    (origOffsets[Math.min(origOffsets.length - 1, foundCompact + matchedLen - 1)] ?? origStart) + 1;
  return computeMatchRects(pageText, origStart, origEnd);
}

export function buildHitSnippet(fullText: string, start: number, len: number): string {
  const from = Math.max(0, start - 36);
  const to = Math.min(fullText.length, start + len + 48);
  const piece = fullText.slice(from, to).replace(/\s+/g, " ").trim();
  return `${from > 0 ? "…" : ""}${piece}${to < fullText.length ? "…" : ""}`;
}

/**
 * Parses PDF review link fragments such as `#p12`, `#page=12`, `#p12&quote=违约金`,
 * or `#page=5&q=termination%20clause`.
 */
export function parsePdfAnchorHash(rawHash: string): { page: number; quote?: string } | null {
  const hash = rawHash.replace(/^#/, "").trim();
  if (!hash) return null;
  const pageMatch = /^(?:p(?:age)?=?)(\d+)(?:&(.*))?$/i.exec(hash);
  if (!pageMatch) return null;
  const page = Number.parseInt(pageMatch[1]!, 10);
  if (!Number.isFinite(page) || page < 1) return null;
  let quote: string | undefined;
  const rest = pageMatch[2];
  if (rest) {
    // Parse manually with decodeURIComponent (not URLSearchParams) so literal '+' in quotes is preserved.
    for (const part of rest.split("&")) {
      const eq = part.indexOf("=");
      if (eq < 0) continue;
      const key = part.slice(0, eq).trim().toLowerCase();
      if (key !== "quote" && key !== "q") continue;
      const rawVal = part.slice(eq + 1);
      let decoded = rawVal;
      try {
        decoded = decodeURIComponent(rawVal);
      } catch {
        // keep raw if malformed percent-encoding
      }
      const q = decoded.trim();
      if (q) {
        quote = q.slice(0, 240);
        break;
      }
    }
  }
  return quote ? { page, quote } : { page };
}

export function resolveBrowserPdfJsAssetOptions(baseHrefOverride?: string): {
  cMapUrl: string;
  cMapPacked: true;
  standardFontDataUrl: string;
} {
  const baseHref =
    baseHrefOverride ??
    (typeof window !== "undefined" && window.location?.href && window.location.href !== "about:blank"
      ? window.location.href
      : "http://localhost/");
  const resolveDir = (rel: string): string => {
    try {
      const href = new URL(rel, baseHref).href;
      return href.endsWith("/") ? href : `${href}/`;
    } catch {
      return rel.endsWith("/") ? rel : `${rel}/`;
    }
  };
  return {
    cMapUrl: resolveDir("./pdfjs/cmaps/"),
    cMapPacked: true,
    standardFontDataUrl: resolveDir("./pdfjs/standard_fonts/"),
  };
}

export function isEditablePdfKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}
