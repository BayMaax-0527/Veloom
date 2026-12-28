import { z } from "zod";

const nonEmptyStr = z.string().min(1);
const scalarCellSchema = z.union([z.string().max(100_000), z.number().finite(), z.boolean(), z.null()]);
const headingLevelSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);
const optionalHeadingResetSchema = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]);

const xlsxEditOpSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("set_cell"),
    sheet: z.string().max(128).optional(),
    cell: nonEmptyStr.max(32),
    value: scalarCellSchema.optional(),
    formula: z.string().max(20_000).optional(),
  }),
  z.strictObject({
    op: z.literal("append_rows"),
    sheet: z.string().max(128).optional(),
    rows: z.array(z.array(scalarCellSchema).max(256)).min(1).max(2000),
  }),
  z.strictObject({
    op: z.literal("insert_rows"),
    sheet: z.string().max(128).optional(),
    beforeRow: z.number().int().min(1).max(1_048_576).optional(),
    startRow: z.number().int().min(1).max(1_048_576).optional(),
    rows: z.array(z.array(scalarCellSchema).max(256)).max(2000).optional(),
    count: z.number().int().min(1).max(1000).optional(),
  }),
  z.strictObject({
    op: z.literal("delete_rows"),
    sheet: z.string().max(128).optional(),
    startRow: z.number().int().min(1).max(1_048_576),
    count: z.number().int().min(1).max(1000).optional(),
  }),
  z.strictObject({
    op: z.literal("add_sheet"),
    sheet: z.string().max(128).optional(),
    name: z.string().max(128).optional(),
    headers: z.array(z.string().max(512)).max(256).optional(),
    rows: z.array(z.array(scalarCellSchema).max(256)).max(2000).optional(),
  }),
  z.strictObject({
    op: z.literal("rename_sheet"),
    sheet: z.string().max(128).optional(),
    from: z.string().max(128).optional(),
    newName: z.string().max(128).optional(),
    to: z.string().max(128).optional(),
  }),
  z.strictObject({
    op: z.literal("delete_sheet"),
    sheet: z.string().max(128).optional(),
    name: z.string().max(128).optional(),
  }),
  z.strictObject({
    op: z.literal("insert_cols"),
    sheet: z.string().max(128).optional(),
    beforeCol: z.number().int().min(1).max(16_384),
    count: z.number().int().min(1).max(500).optional(),
  }),
  z.strictObject({
    op: z.literal("delete_cols"),
    sheet: z.string().max(128).optional(),
    startCol: z.number().int().min(1).max(16_384),
    count: z.number().int().min(1).max(500).optional(),
  }),
]);

const docxEditOpSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("replace_text"),
    find: nonEmptyStr.max(50_000),
    replace: z.string().max(100_000),
    replaceAll: z.boolean().optional(),
    includeHeadersFooters: z.boolean().optional(),
  }),
  z.strictObject({
    op: z.literal("append_paragraph"),
    text: z.string().max(100_000),
    headingLevel: headingLevelSchema.optional(),
  }),
  z.strictObject({
    op: z.literal("replace_block_text"),
    matchText: nonEmptyStr.max(100_000),
    newText: z.string().max(100_000),
    occurrence: z.number().int().min(0).max(50_000).optional(),
    headingLevel: optionalHeadingResetSchema.optional(),
  }),
  z.strictObject({
    op: z.literal("insert_paragraph_after"),
    afterMatchText: z.string().max(100_000).optional(),
    occurrence: z.number().int().min(0).max(50_000).optional(),
    afterTableIndex: z.number().int().min(0).max(10_000).optional(),
    atStart: z.boolean().optional(),
    text: z.string().max(100_000),
    headingLevel: headingLevelSchema.optional(),
  }),
  z.strictObject({
    op: z.literal("delete_paragraph"),
    matchText: nonEmptyStr.max(100_000),
    occurrence: z.number().int().min(0).max(50_000).optional(),
  }),
  z.strictObject({
    op: z.literal("update_table_cell"),
    tableIndex: z.number().int().min(0).max(10_000),
    rowIndex: z.number().int().min(0).max(50_000),
    colIndex: z.number().int().min(0).max(1000),
    text: z.string().max(100_000),
  }),
  z.strictObject({
    op: z.literal("insert_table_row"),
    tableIndex: z.number().int().min(0).max(10_000),
    afterRowIndex: z.number().int().min(0).max(50_000).optional(),
    beforeRowIndex: z.number().int().min(0).max(50_000).optional(),
    cells: z.array(z.string().max(100_000)).max(256).optional(),
  }),
  z.strictObject({
    op: z.literal("delete_table_row"),
    tableIndex: z.number().int().min(0).max(10_000),
    rowIndex: z.number().int().min(0).max(50_000),
  }),
  z.strictObject({
    op: z.literal("move_paragraph"),
    matchText: nonEmptyStr.max(100_000),
    occurrence: z.number().int().min(0).max(50_000).optional(),
    direction: z.enum(["up", "down"]),
  }),
]);

const pptxEditOpSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("replace_text"),
    slideNumber: z.number().int().min(1).max(10_000).optional(),
    slideNumbers: z.array(z.number().int().min(1).max(10_000)).max(500).optional(),
    find: nonEmptyStr.max(50_000),
    replace: z.string().max(100_000),
    replaceAll: z.boolean().optional(),
    includeNotes: z.boolean().optional(),
  }),
  z.strictObject({
    op: z.literal("update_slide"),
    slideNumber: z.number().int().min(1).max(10_000),
    title: z.string().max(10_000).optional(),
    bullets: z.array(z.string().max(20_000)).max(200).optional(),
    notes: z.string().max(100_000).optional(),
  }),
  z.strictObject({
    op: z.literal("add_slide"),
    afterSlide: z.number().int().min(0).max(10_000).optional(),
    afterSlideNumber: z.number().int().min(0).max(10_000).optional(),
    title: z.string().max(10_000),
    subtitle: z.string().max(10_000).optional(),
    bullets: z.array(z.string().max(20_000)).max(200).optional(),
    notes: z.string().max(100_000).optional(),
  }),
  z.strictObject({
    op: z.literal("delete_slide"),
    slideNumber: z.number().int().min(1).max(10_000),
  }),
  z.strictObject({
    op: z.literal("update_shape_text"),
    slideNumber: z.number().int().min(1).max(10_000),
    matchText: nonEmptyStr.max(100_000),
    newText: z.string().max(100_000),
    occurrence: z.number().int().min(0).max(10_000).optional(),
  }),
  z.strictObject({
    op: z.literal("update_notes"),
    slideNumber: z.number().int().min(1).max(10_000),
    notes: z.string().max(100_000),
  }),
  z.strictObject({
    op: z.literal("move_slide"),
    fromSlide: z.number().int().min(1).max(10_000),
    toSlide: z.number().int().min(1).max(10_000),
  }),
  z.strictObject({
    op: z.literal("duplicate_slide"),
    slideNumber: z.number().int().min(1).max(10_000),
  }),
  z.strictObject({
    op: z.literal("update_table_cell"),
    slideNumber: z.number().int().min(1).max(10_000),
    tableIndex: z.number().int().min(0).max(1000),
    rowIndex: z.number().int().min(0).max(5000),
    colIndex: z.number().int().min(0).max(1000),
    text: z.string().max(100_000),
  }),
  z.strictObject({
    op: z.literal("replace_image"),
    slideNumber: z.number().int().min(1).max(10_000),
    imageIndex: z.number().int().min(0).max(1000),
    dataBase64: nonEmptyStr.max(12_000_000),
    mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
  }),
]);

export const editOfficeArgsSchema = z.tuple([
  z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("xlsx"),
      filePath: nonEmptyStr.max(4096),
      projectRoot: nonEmptyStr.max(4096),
      expectedRevision: z.string().max(128).optional(),
      saveAsCopy: z.boolean().optional(),
      ops: z.array(xlsxEditOpSchema).min(1).max(1000),
    }),
    z.strictObject({
      kind: z.literal("delimited"),
      filePath: nonEmptyStr.max(4096),
      projectRoot: nonEmptyStr.max(4096),
      expectedRevision: z.string().max(128).optional(),
      saveAsCopy: z.boolean().optional(),
      ops: z.array(xlsxEditOpSchema).min(1).max(1000),
    }),
    z.strictObject({
      kind: z.literal("docx"),
      filePath: nonEmptyStr.max(4096),
      projectRoot: nonEmptyStr.max(4096),
      expectedRevision: z.string().max(128).optional(),
      saveAsCopy: z.boolean().optional(),
      ops: z.array(docxEditOpSchema).min(1).max(1000),
    }),
    z.strictObject({
      kind: z.literal("pptx"),
      filePath: nonEmptyStr.max(4096),
      projectRoot: nonEmptyStr.max(4096),
      expectedRevision: z.string().max(128).optional(),
      saveAsCopy: z.boolean().optional(),
      ops: z.array(pptxEditOpSchema).min(1).max(1000),
    }),
  ]),
]);
