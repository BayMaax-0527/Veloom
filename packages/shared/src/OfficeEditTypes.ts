export const DOCUMENT_CONVERT_TARGET_FORMATS = [
  "pdf",
  "docx",
  "xlsx",
  "pptx",
  "html",
  "txt",
  "odt",
  "ods",
  "odp",
  "csv",
] as const;

export type DocumentConvertTargetFormat = (typeof DOCUMENT_CONVERT_TARGET_FORMATS)[number];

export type XlsxCellScalar = string | number | boolean | null;

export type XlsxEditOp =
  | {
      op: "set_cell";
      sheet?: string;
      cell: string;
      value?: XlsxCellScalar;
      formula?: string;
    }
  | {
      op: "append_rows";
      sheet?: string;
      rows: XlsxCellScalar[][];
    }
  | {
      op: "insert_rows";
      sheet?: string;
      beforeRow?: number;
      startRow?: number;
      rows?: XlsxCellScalar[][];
      count?: number;
    }
  | {
      op: "add_sheet";
      sheet?: string;
      name?: string;
      headers?: string[];
      rows?: XlsxCellScalar[][];
    }
  | {
      op: "rename_sheet";
      sheet?: string;
      from?: string;
      newName?: string;
      to?: string;
    }
  | {
      op: "delete_rows";
      sheet?: string;
      startRow: number;
      count?: number;
    }
  | {
      op: "delete_sheet";
      sheet?: string;
      name?: string;
    }
  | {
      op: "insert_cols";
      sheet?: string;
      beforeCol: number;
      count?: number;
    }
  | {
      op: "delete_cols";
      sheet?: string;
      startCol: number;
      count?: number;
    };

export const DOCX_EDIT_OP_NAMES = [
  "replace_text",
  "append_paragraph",
  "replace_block_text",
  "insert_paragraph_after",
  "delete_paragraph",
  "update_table_cell",
  "insert_table_row",
  "delete_table_row",
  "move_paragraph",
] as const;

export type DocxEditOp =
  | {
      op: "replace_text";
      find: string;
      replace: string;
      replaceAll?: boolean;
      includeHeadersFooters?: boolean;
    }
  | {
      op: "append_paragraph";
      text: string;
      headingLevel?: 1 | 2 | 3;
      heading?: 1 | 2 | 3 | "h1" | "h2" | "h3" | "H1" | "H2" | "H3" | "Heading1" | "Heading2" | "Heading3";
    }
  | {
      op: "replace_block_text";
      matchText: string;
      newText: string;
      occurrence?: number;
      headingLevel?: 0 | 1 | 2 | 3;
    }
  | {
      op: "insert_paragraph_after";
      afterMatchText?: string;
      occurrence?: number;
      afterTableIndex?: number;
      atStart?: boolean;
      text: string;
      headingLevel?: 1 | 2 | 3;
    }
  | {
      op: "delete_paragraph";
      matchText: string;
      occurrence?: number;
    }
  | {
      op: "update_table_cell";
      tableIndex: number;
      rowIndex: number;
      colIndex: number;
      text: string;
    }
  | {
      op: "insert_table_row";
      tableIndex: number;
      afterRowIndex?: number;
      beforeRowIndex?: number;
      cells?: string[];
    }
  | {
      op: "delete_table_row";
      tableIndex: number;
      rowIndex: number;
    }
  | {
      op: "move_paragraph";
      matchText: string;
      occurrence?: number;
      direction: "up" | "down";
    };

export const PPTX_EDIT_OP_NAMES = [
  "replace_text",
  "update_slide",
  "add_slide",
  "delete_slide",
  "update_shape_text",
  "update_notes",
  "move_slide",
  "duplicate_slide",
  "update_table_cell",
  "replace_image",
] as const;

export type PptxEditOp =
  | {
      op: "replace_text";
      slideNumber?: number;
      slideNumbers?: number[];
      find: string;
      replace: string;
      replaceAll?: boolean;
      includeNotes?: boolean;
    }
  | {
      op: "update_slide";
      slideNumber: number;
      title?: string;
      bullets?: string[];
      notes?: string;
    }
  | {
      op: "add_slide";
      afterSlide?: number;
      afterSlideNumber?: number;
      title: string;
      subtitle?: string;
      bullets?: string[];
      notes?: string;
    }
  | {
      op: "delete_slide";
      slideNumber: number;
    }
  | {
      op: "update_shape_text";
      slideNumber: number;
      matchText: string;
      newText: string;
      occurrence?: number;
    }
  | {
      op: "update_notes";
      slideNumber: number;
      notes: string;
    }
  | {
      op: "move_slide";
      fromSlide: number;
      toSlide: number;
    }
  | {
      op: "duplicate_slide";
      slideNumber: number;
    }
  | {
      op: "update_table_cell";
      slideNumber: number;
      tableIndex: number;
      rowIndex: number;
      colIndex: number;
      text: string;
    }
  | {
      op: "replace_image";
      slideNumber: number;
      imageIndex: number;
      dataBase64: string;
      mimeType: "image/png" | "image/jpeg" | "image/webp";
    };

export type OfficeWorkbenchEditInput =
  | {
      kind: "xlsx";
      filePath: string;
      projectRoot: string;
      expectedRevision?: string;
      saveAsCopy?: boolean;
      ops: XlsxEditOp[];
    }
  | {
      kind: "delimited";
      filePath: string;
      projectRoot: string;
      expectedRevision?: string;
      saveAsCopy?: boolean;
      ops: XlsxEditOp[];
    }
  | {
      kind: "docx";
      filePath: string;
      projectRoot: string;
      expectedRevision?: string;
      saveAsCopy?: boolean;
      ops: DocxEditOp[];
    }
  | {
      kind: "pptx";
      filePath: string;
      projectRoot: string;
      expectedRevision?: string;
      saveAsCopy?: boolean;
      ops: PptxEditOp[];
    };

export interface OfficeWorkbenchEditResult {
  ok: boolean;
  path?: string;
  relativePath?: string;
  appliedOps?: number;
  summary?: string;
  warnings?: string[];
  revision?: string;
  conflict?: boolean;
  error?: string;
}
