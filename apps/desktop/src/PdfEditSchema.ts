import { z } from "zod";

const nonEmptyStr = z.string().min(1);

const regionRectSchema = z.strictObject({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().min(0).max(1),
  h: z.number().min(0).max(1),
});

export const editPdfArgsSchema = z.tuple([
  z.strictObject({
    action: z.enum([
      "annotate",
      "update_annotation",
      "delete_annotation",
      "fill_form",
      "reorder_rotate_delete",
      "extract_pages",
      "merge",
      "watermark_header_footer",
      "add_text",
      "add_stamp",
      "redact",
      "undo_last",
    ]),
    filePath: nonEmptyStr.max(4096),
    projectRoot: nonEmptyStr.max(4096),
    expectedRevision: z.string().max(128).optional(),
    saveAsCopy: z.boolean().optional(),
    outputRelativePath: z.string().max(4096).optional(),
    annotation: z
      .strictObject({
        page: z.number().int().min(1).max(100_000),
        kind: z.enum(["highlight", "underline", "strikeout", "note"]),
        color: z.enum(["yellow", "green", "red", "blue"]).optional(),
        rect: regionRectSchema,
        rects: z.array(regionRectSchema).min(1).max(80).optional(),
        note: z.string().max(20_000).optional(),
        author: z.string().max(256).optional(),
      })
      .optional(),
    updateAnnotation: z
      .strictObject({
        page: z.number().int().min(1).max(100_000),
        indexOnPage: z.number().int().min(0).max(10_000),
        note: z.string().max(20_000),
      })
      .optional(),
    deleteAnnotation: z
      .strictObject({
        page: z.number().int().min(1).max(100_000),
        indexOnPage: z.number().int().min(0).max(10_000),
      })
      .optional(),
    fields: z
      .record(
        z.string().max(512),
        z.union([z.string().max(20_000), z.boolean(), z.array(z.string().max(2000))])
      )
      .optional(),
    flatten: z.boolean().optional(),
    order: z.array(z.number().int().min(1).max(100_000)).max(2000).optional(),
    deletePages: z.array(z.number().int().min(1).max(100_000)).max(2000).optional(),
    rotations: z.record(z.string().max(16), z.number().int().min(-360).max(360)).optional(),
    pages: z.array(z.number().int().min(1).max(100_000)).max(2000).optional(),
    mergePaths: z.array(nonEmptyStr.max(4096)).max(50).optional(),
    watermark: z.string().max(256).optional(),
    header: z.string().max(256).optional(),
    footer: z.string().max(256).optional(),
    pageNumbers: z.boolean().optional(),
    opacity: z.number().min(0.05).max(0.8).optional(),
    textItems: z
      .array(
        z.strictObject({
          page: z.number().int().min(1).max(100_000),
          x: z.number().min(0).max(1),
          y: z.number().min(0).max(1),
          text: nonEmptyStr.max(4000),
          fontSizePt: z.union([z.literal(11), z.literal(14), z.literal(18)]),
          color: z.enum(["black", "blue", "red"]),
        })
      )
      .max(100)
      .optional(),
    stampItems: z
      .array(
        z.strictObject({
          page: z.number().int().min(1).max(100_000),
          rect: regionRectSchema,
          dataBase64: nonEmptyStr.max(6_000_000),
          mimeType: z.enum(["image/png", "image/jpeg"]),
        })
      )
      .max(30)
      .optional(),
    redactedPages: z
      .array(
        z.strictObject({
          page: z.number().int().min(1).max(100_000),
          pngBase64: nonEmptyStr.max(18_000_000),
        })
      )
      .max(100)
      .optional(),
  }),
]);
