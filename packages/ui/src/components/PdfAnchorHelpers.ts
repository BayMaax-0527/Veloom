import type { PdfRegionRect } from "@veloom/shared";

export interface PdfAnchor {
  pageNumber: number;
  regionRect?: PdfRegionRect;
  regionRects?: PdfRegionRect[];
  extractedText: string;
}

export const PDF_MAIN_WINDOW_RADIUS = 3;
export const PDF_THUMB_WINDOW_RADIUS = 12;

export function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

export function isPageInSlidingWindow(pageNumber: number, currentPage: number, radius: number): boolean {
  return Math.abs(pageNumber - currentPage) <= radius;
}

/**
 * Parses PDF review link fragments such as `#p12`, `#page=12`, `#p12&quote=违约金`,
 * or `#page=5&q=termination%20clause`.
 * Kept in a zero-`pdfjs-dist` module so eager Markdown renderers never pull `vendor-pdf`
 * into the startup import graph.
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
