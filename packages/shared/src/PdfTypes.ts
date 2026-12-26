import type { PdfRegionRect } from "./WorkspaceTypes.js";

export interface PdfAnnotationItem {
  id: string;
  page: number;
  indexOnPage: number;
  kind: "highlight" | "note" | "other";
  contents: string;
  author: string;
  rect: PdfRegionRect;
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
  | "watermark_header_footer";

export interface PdfWorkbenchEditInput {
  action: PdfWorkbenchEditAction;
  filePath: string;
  projectRoot: string;
  expectedRevision?: string;
  saveAsCopy?: boolean;
  outputRelativePath?: string;
  annotation?: {
    page: number;
    kind: "highlight" | "note";
    rect: PdfRegionRect;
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
}

export interface PdfWorkbenchEditResult {
  ok: boolean;
  savedPath?: string;
  relativePath?: string;
  pageCount?: number;
  revision?: string;
  conflict?: boolean;
  warning?: string;
  error?: string;
}
