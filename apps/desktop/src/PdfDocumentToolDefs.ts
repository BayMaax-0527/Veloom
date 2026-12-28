import { basename, dirname, extname, join } from "node:path";
import type { ApiToolDefinition } from "@veloom/acp-gateway";

export const PDF_READ_TOOL_NAME = "veloom_read_pdf";
export const PDF_EDIT_TOOL_NAME = "veloom_edit_pdf";

export const PDF_DOCUMENT_TOOL_NAMES = new Set<string>([PDF_READ_TOOL_NAME, PDF_EDIT_TOOL_NAME]);

export function isPdfDocumentTool(name: string): boolean {
  return PDF_DOCUMENT_TOOL_NAMES.has(name);
}

export type PdfEditAction =
  | "merge"
  | "split"
  | "extract_pages"
  | "reorder_rotate_delete"
  | "watermark_header_footer"
  | "fill_form"
  | "annotate";

export const PDF_DOCUMENT_TOOL_DEFINITIONS: readonly ApiToolDefinition[] = [
  {
    name: PDF_READ_TOOL_NAME,
    kind: "read",
    concurrencySafe: true,
    timeoutMs: 60_000,
    description:
      "Read a local PDF file natively (zero Python dependency): returns page count, metadata, outline bookmarks, AcroForm interactive form fields (name/type/value/options), and structured per-page text with automatic scanned-PDF OCR fallback. Supports page ranges via startPage/endPage.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the PDF file (relative to project root or authorized local path).",
        },
        startPage: {
          type: "integer",
          description: "Optional 1-based first page to extract (default 1).",
        },
        endPage: {
          type: "integer",
          description: "Optional 1-based last page to extract (default up to 20 pages from startPage).",
        },
        includeFields: {
          type: "boolean",
          description: "Whether to inspect and return AcroForm fields (default true).",
        },
        includeOutline: {
          type: "boolean",
          description: "Whether to inspect and return PDF outline bookmarks (default true).",
        },
      },
      required: ["path"],
    },
  },
  {
    name: PDF_EDIT_TOOL_NAME,
    kind: "edit",
    concurrencySafe: false,
    timeoutMs: 90_000,
    description:
      "Edit or generate a PDF natively using pdf-lib (zero Python dependency). Defaults to saving a new file; overwriting an existing file requires user confirmation and moves the previous file to system Trash. Actions: merge, split, extract_pages, reorder_rotate_delete, watermark_header_footer, fill_form, annotate (standard PDF Highlight / Text Note annotations).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "merge",
            "split",
            "extract_pages",
            "reorder_rotate_delete",
            "watermark_header_footer",
            "fill_form",
            "annotate",
          ],
          description: "PDF operation to perform.",
        },
        path: {
          type: "string",
          description: "Source PDF path (required for all actions except merge).",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Ordered list of source PDF paths (required for action='merge').",
        },
        outputPath: {
          type: "string",
          description:
            "Optional target PDF path inside the project (defaults to a new sibling filename such as '<name>_edited.pdf').",
        },
        expectedRevision: {
          type: "string",
          description:
            "Optional SHA-256 revision returned by veloom_read_pdf for optimistic concurrency checking before writing.",
        },
        pages: {
          description:
            "1-based pages for split/extract_pages (string like '1-3,5' or array of page numbers).",
        },
        order: {
          type: "array",
          items: { type: "integer" },
          description: "1-based new page order for reorder_rotate_delete.",
        },
        deletePages: {
          type: "array",
          items: { type: "integer" },
          description: "1-based page numbers to delete for reorder_rotate_delete.",
        },
        rotations: {
          type: "object",
          description: "Map of 1-based page number string to clockwise degrees (90, 180, 270).",
        },
        watermark: { type: "string", description: "Diagonal watermark text for watermark_header_footer." },
        header: { type: "string", description: "Top header text for watermark_header_footer." },
        footer: { type: "string", description: "Bottom footer text for watermark_header_footer." },
        pageNumbers: {
          type: "boolean",
          description: "Append 'page / total' numbering in footer for watermark_header_footer.",
        },
        opacity: {
          type: "number",
          description: "Watermark opacity between 0.05 and 0.8 (default 0.22).",
        },
        fields: {
          type: "object",
          description: "Map of AcroForm field name to value (string, boolean, or string[]) for fill_form.",
        },
        flatten: {
          type: "boolean",
          description: "Whether to flatten AcroForm fields after fill_form (default false).",
        },
        annotations: {
          type: "array",
          description: "Annotations to add for action='annotate'.",
          items: {
            type: "object",
            properties: {
              page: { type: "integer", description: "1-based page number." },
              kind: {
                type: "string",
                enum: ["highlight", "underline", "strikeout", "note"],
                description: "Annotation subtype.",
              },
              color: {
                type: "string",
                enum: ["yellow", "green", "red", "blue"],
                description: "Optional semantic markup color (default yellow).",
              },
              quote: {
                type: "string",
                description: "Text quote on that page to locate and highlight automatically.",
              },
              note: { type: "string", description: "Comment / review text attached to the annotation." },
              rect: {
                type: "array",
                items: { type: "number" },
                description: "Optional explicit PDF rect [x1, y1, x2, y2] in page points.",
              },
              author: { type: "string", description: "Optional reviewer label (default 'Veloom')." },
            },
            required: ["page"],
          },
        },
      },
      required: ["action"],
    },
  },
];

/** Parses 1-based page selection from a range string ('1-3,5') or number array. */
export function parsePdfPageSelection(raw: unknown, totalPages: number): number[] {
  if (totalPages <= 0) return [];
  const out: number[] = [];
  const seen = new Set<number>();
  const add = (p: number) => {
    if (Number.isInteger(p) && p >= 1 && p <= totalPages && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  };
  if (Array.isArray(raw)) {
    for (const item of raw) add(Number(item));
    return out;
  }
  if (typeof raw === "string") {
    for (const part of raw.split(/[,\s;，；]+/)) {
      const token = part.trim();
      if (!token) continue;
      const range = /^(\d+)\s*[-–—~]\s*(\d+)$/.exec(token);
      if (range) {
        const rawA = Number(range[1]);
        const rawB = Number(range[2]);
        if (!Number.isSafeInteger(rawA) || !Number.isSafeInteger(rawB)) continue;
        const a = Math.max(1, Math.min(totalPages, rawA));
        const b = Math.max(1, Math.min(totalPages, rawB));
        if ((rawA < 1 && rawB < 1) || (rawA > totalPages && rawB > totalPages)) continue;
        const step = a <= b ? 1 : -1;
        for (let p = a; step > 0 ? p <= b : p >= b; p += step) add(p);
      } else if (/^\d+$/.test(token)) {
        add(Number(token));
      }
    }
    return out;
  }
  if (typeof raw === "number") {
    add(raw);
  }
  return out;
}

export function buildDefaultEditedPdfPath(sourcePath: string, action: PdfEditAction): string {
  const dir = dirname(sourcePath);
  const ext = extname(sourcePath) || ".pdf";
  const stem = basename(sourcePath, ext);
  const suffixMap: Record<PdfEditAction, string> = {
    merge: "merged",
    split: "split",
    extract_pages: "extracted",
    reorder_rotate_delete: "reordered",
    watermark_header_footer: "watermarked",
    fill_form: "filled",
    annotate: "annotated",
  };
  return join(dir, `${stem}_${suffixMap[action]}.pdf`);
}
