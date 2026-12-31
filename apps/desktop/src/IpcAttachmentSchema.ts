import {
  validPageRanges,
  MAX_SCOPED_ATTACHMENT_EXCERPT_CHARS,
  MAX_SCOPED_ATTACHMENT_LABEL_CHARS,
  MAX_SCOPED_ATTACHMENT_PAGES,
  MAX_SCOPED_ATTACHMENT_RANGE_CHARS,
  MAX_SCOPED_ATTACHMENT_SHEET_CHARS,
} from "@veloom/shared/ScopedAttachmentHelpers.js";
import { z } from "zod";
import { selectionQuoteSchema } from "./IpcSchemasPhase1.js";

const boundedId = z.string().min(1).max(512);
const positivePageInt = z.number().int().min(1).max(100_000);
const positiveBoundedInt = z.number().int().min(1).max(10_000_000);

export const pdfRegionRectSchema = z
  .strictObject({
    x: z.number().finite().min(0).max(1),
    y: z.number().finite().min(0).max(1),
    w: z.number().finite().gt(0).max(1),
    h: z.number().finite().gt(0).max(1),
  })
  .refine((r) => r.x + r.w <= 1.0001 && r.y + r.h <= 1.0001, {
    message: "regionRect must stay within normalized [0, 1] bounds",
  });

export const promptAttachmentDocScopeSchema = z
  .strictObject({
    kind: z.enum(["pdf", "word", "ppt", "spreadsheet", "text"]),
    startPage: positivePageInt.optional(),
    endPage: positivePageInt.optional(),
    pageRanges: z
      .array(z.tuple([positivePageInt, positivePageInt]))
      .min(1)
      .max(50_000)
      .refine(validPageRanges)
      .optional(),
    pages: z.array(positivePageInt).min(1).max(MAX_SCOPED_ATTACHMENT_PAGES).optional(),
    sheet: z.string().min(1).max(MAX_SCOPED_ATTACHMENT_SHEET_CHARS).optional(),
    range: z.string().min(1).max(MAX_SCOPED_ATTACHMENT_RANGE_CHARS).optional(),
    selectedRows: z.array(positiveBoundedInt).min(1).max(1_048_576).optional(),
    startParagraph: positiveBoundedInt.optional(),
    endParagraph: positiveBoundedInt.optional(),
    startLine: positiveBoundedInt.optional(),
    endLine: positiveBoundedInt.optional(),
    regionRect: pdfRegionRectSchema.optional(),
    excerpt: z.string().max(MAX_SCOPED_ATTACHMENT_EXCERPT_CHARS).optional(),
    label: z.string().trim().min(1).max(MAX_SCOPED_ATTACHMENT_LABEL_CHARS),
  })
  .superRefine((val, ctx) => {
    if (val.startPage !== undefined && val.endPage !== undefined && val.endPage < val.startPage) {
      ctx.addIssue({ code: "custom", path: ["endPage"], message: "endPage must be >= startPage" });
    }
    if (
      val.startParagraph !== undefined &&
      val.endParagraph !== undefined &&
      val.endParagraph < val.startParagraph
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["endParagraph"],
        message: "endParagraph must be >= startParagraph",
      });
    }
    if (val.startLine !== undefined && val.endLine !== undefined && val.endLine < val.startLine) {
      ctx.addIssue({ code: "custom", path: ["endLine"], message: "endLine must be >= startLine" });
    }
  });

export const promptAttachmentSchema = z.looseObject({
  replicationRole: z.enum(["source", "target"]).optional(),
  replicationSingle: z.boolean().optional(),
  replicationStructure: z
    .object({
      linkedSheets: z.boolean(),
      reportObjects: z.boolean(),
      multipleSheets: z.boolean(),
      summaryFormulas: z.boolean().optional(),
    })
    .nullish(),
  fileIdentity: z.string().max(64).optional(),
  id: boundedId,
  kind: z.enum([
    "image",
    "file",
    "loom_note",
    "rule",
    "conversation",
    "plugin",
    "pasted_text",
    "schedule_run",
    "quote",
  ]),
  name: z.string().max(1024).optional(),
  path: z.string().max(4096).optional(),
  relativePath: z.string().max(4096).optional(),
  sessionId: z.string().max(256).optional(),
  pluginId: z.string().max(256).optional(),
  sourceLabel: z.string().max(512).optional(),
  mimeType: z.string().max(256).optional(),
  size: z.number().nonnegative().optional(),
  quote: selectionQuoteSchema.optional(),
  docScope: promptAttachmentDocScopeSchema.optional(),
});
