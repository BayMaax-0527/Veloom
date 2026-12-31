import type { PdfRegionRect } from "./WorkspaceTypes.js";
export type { PdfRegionRect };

export type PdfAnnotationColor = "yellow" | "green" | "red" | "blue";
export type PdfMarkupKind = "highlight" | "underline" | "strikeout" | "note";
export type PdfInkColor = "black" | "blue" | "red";
export type PdfFreeTextSize = 11 | 14 | 18;

export interface PdfAnnotationItem {
  id: string;
  page: number;
  indexOnPage: number;
  kind: PdfMarkupKind | "other";
  color?: PdfAnnotationColor;
  contents: string;
  author: string;
  rect: PdfRegionRect;
  rects?: PdfRegionRect[];
}

export interface PdfFreeTextDraftItem {
  page: number;
  x: number;
  y: number;
  text: string;
  fontSizePt: PdfFreeTextSize;
  color: PdfInkColor;
}

export interface PdfStampDraftItem {
  page: number;
  rect: PdfRegionRect;
  dataBase64: string;
  mimeType: "image/png" | "image/jpeg";
}

export interface PdfRedactedPagePayload {
  page: number;
  pngBase64: string;
}

export interface PdfFormFieldItem {
  name: string;
  type: "text" | "checkbox" | "dropdown" | "optionList" | "radio" | "other";
  value: string | boolean | string[] | null;
  options?: string[];
}

export interface PdfInspectResult {
  ok: boolean;
  pageCount: number;
  revision?: string;
  canUndo?: boolean;
  metadata: {
    title: string | null;
    author: string | null;
    subject: string | null;
  };
  formFields: PdfFormFieldItem[];
  annotations: PdfAnnotationItem[];
  error?: string;
}

export type PdfWorkbenchEditAction =
  | "annotate"
  | "update_annotation"
  | "delete_annotation"
  | "fill_form"
  | "reorder_rotate_delete"
  | "extract_pages"
  | "merge"
  | "watermark_header_footer"
  | "add_text"
  | "add_stamp"
  | "redact"
  | "undo_last";

export interface PdfWorkbenchEditInput {
  action: PdfWorkbenchEditAction;
  filePath: string;
  projectRoot: string;
  expectedRevision?: string;
  saveAsCopy?: boolean;
  outputRelativePath?: string;
  annotation?: {
    page: number;
    kind: PdfMarkupKind;
    color?: PdfAnnotationColor;
    rect: PdfRegionRect;
    rects?: PdfRegionRect[];
    note?: string;
    author?: string;
  };
  updateAnnotation?: { page: number; indexOnPage: number; note: string };
  deleteAnnotation?: {
    page: number;
    indexOnPage: number;
  };
  fields?: Record<string, string | boolean | string[]>;
  flatten?: boolean;
  order?: number[];
  deletePages?: number[];
  rotations?: Record<string, number>;
  pages?: number[];
  mergePaths?: string[];
  watermark?: string;
  header?: string;
  footer?: string;
  pageNumbers?: boolean;
  opacity?: number;
  textItems?: PdfFreeTextDraftItem[];
  stampItems?: PdfStampDraftItem[];
  redactedPages?: PdfRedactedPagePayload[];
}

export interface PdfWorkbenchEditResult {
  ok: boolean;
  savedPath?: string;
  relativePath?: string;
  pageCount?: number;
  revision?: string;
  canUndo?: boolean;
  conflict?: boolean;
  warning?: string;
  error?: string;
}
