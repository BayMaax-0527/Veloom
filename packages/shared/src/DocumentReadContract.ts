import { z } from "zod";

const index = z.int().positive();
const box = z.object({
  x: z.number().min(0).lt(1),
  y: z.number().min(0).lt(1),
  width: z.number().positive().max(1),
  height: z.number().positive().max(1),
});
export const documentToolDescription =
  "Read authorized files at source coordinates. Use catalog for a map, search to locate (not read) hits, read for text or actual images, aggregate for local spreadsheet totals. All positions are 1-based except offset. Keep revision for later reads. For pagination repeat the same selectors with nextCursor as cursor. Check unavailable and remaining. A local selection does not prove whole-file coverage.";
export const documentReadSchema = z.object({
  path: z.string().min(1).describe("Project-relative or explicitly attached absolute file path"),
  mode: z.enum(["catalog", "read", "search", "aggregate"]).optional(),
  layer: z
    .enum(["text", "image", "both", "auto"])
    .optional()
    .describe(
      "PDF: auto returns text and renders scanned or illustrated pages, image renders requested pages. Other files: auto includes all illustrations."
    ),
  revision: z.string().min(1).optional(),
  cursor: z.string().min(1).optional(),
  offset: z.int().nonnegative().optional().describe("UTF-16 offset in selected content"),
  maxChars: index.optional().describe("Requested text chunk length. Omit for full selection."),
  startLine: index.optional(),
  endLine: index.optional(),
  startPage: index.optional().describe("PDF page or PowerPoint slide (includes notes)"),
  endPage: index.optional(),
  startParagraph: index.optional().describe("Word paragraph, including paragraphs in tables"),
  endParagraph: index.optional(),
  heading: z.string().min(1).optional().describe("Exact Word heading through the next peer heading"),
  table: index.optional().describe("Word table number"),
  sheet: z.string().min(1).optional(),
  range: z.string().min(1).optional().describe("Spreadsheet A1 range, e.g. BI1, A2:A4001 or Data!D2:D4001"),
  filter: z
    .object({ column: z.string().regex(/^[a-z]+$/i), equals: z.string() })
    .optional()
    .describe("Spreadsheet row filter by column letter and exact value"),
  query: z.string().min(1).optional().describe("Literal text to locate inside selection in search mode"),
  nodeIds: z
    .array(z.string().min(1))
    .nonempty()
    .optional()
    .describe("Mind map subtree roots within authorized selection"),
  imageNumbers: z
    .array(index)
    .nonempty()
    .optional()
    .describe("Source image numbers, or PDF page numbers, in desired order"),
  region: box.optional().describe("Image/PDF crop in normalized coordinates, origin at top left"),
});
export type DocumentScope = {
  revision: string;
  allowedNodeIds?: string[];
  sourceId?: string;
  imageRevisions?: Record<string, string>;
};
export type DocumentReadOptions = Omit<z.infer<typeof documentReadSchema>, "path"> & {
  filePath: string;
  selectedRows?: number[];
  selectedPages?: number[];
  textRegion?: { x: number; y: number; w: number; h: number };
  allowedNodeIds?: string[];
  imageRevisions?: Record<string, string>;
  onImageReference?: (absolutePath: string) => void;
  authorizeImage?: (absolute: string) => Promise<string>;
  signal?: AbortSignal;
};
export interface DocumentImage {
  mimeType: string;
  dataBase64: string;
  label: string;
  imageNumber: number;
  imageId: string;
  sourceId: string;
  revision: string;
  source: "document";
  page?: number;
}
export interface DocumentFigure {
  number: number;
  label: string;
  page?: number;
  auto?: boolean;
  load: () => Promise<Buffer>;
}
export interface DocumentContent {
  kind: "pdf" | "word" | "ppt" | "spreadsheet" | "mindmap" | "chart" | "text" | "image";
  text: string;
  location: string;
  catalog: string[];
  unavailable: string[];
  figures: DocumentFigure[];
  totalPages?: number;
  pageRange?: [number, number];
  sheets?: string[];
  totalLines?: number;
  totalChars?: number;
  offset?: number;
}

export function selectPages(opts: DocumentReadOptions, total: number): [number, number] {
  const start = opts.startPage ?? 1;
  const end = opts.endPage ?? total;
  if (start > end || end > total) throw new Error(`请求页码不在源文件范围内（共 ${total} 页）`);
  return [start, end];
}
