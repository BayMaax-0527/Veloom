import { z } from "zod";

const boundedId = z.string().min(1).max(256);

export const selectionQuoteSchema = z.strictObject({
  sourceKind: z.enum(["chat_message", "loomi_turn"]),
  sourceId: boundedId,
  sessionId: boundedId.optional(),
  domain: z.enum(["work", "personal"]).optional(),
  sourceTitle: z.string().max(256).optional(),
  startOffset: z.number().int().nonnegative().max(2_000_000),
  endOffset: z.number().int().nonnegative().max(2_000_000),
  text: z.string().min(1).max(4000),
  versionDigest: z.string().min(4).max(128),
  truncated: z.boolean().optional(),
});

export const selectionQuoteSaveRequestSchema = z.strictObject({
  requestId: boundedId,
  target: z.enum(["todo", "loomi"]),
  domain: z.enum(["work", "personal"]),
  projectId: boundedId.optional(),
  quote: selectionQuoteSchema,
});

const loomBriefExportScopeSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("turn"),
    turnId: boundedId,
  }),
  z.strictObject({
    mode: z.literal("brief"),
    turnId: boundedId,
  }),
  z.strictObject({
    mode: z.literal("compiled_daily"),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    domain: z.enum(["work", "personal", "all"]).optional(),
    turnIds: z.array(boundedId).max(200).optional(),
  }),
]);

const loomBriefExportIncludeSchema = z.strictObject({
  body: z.boolean(),
  tables: z.boolean(),
  artifacts: z.boolean(),
  charts: z.boolean(),
  events: z.boolean(),
  sources: z.boolean(),
  replyDrafts: z.boolean(),
});

export const loomBriefExportPreviewRequestSchema = z.strictObject({
  scope: loomBriefExportScopeSchema,
});

export const loomBriefExportRequestSchema = z.strictObject({
  scope: loomBriefExportScopeSchema,
  versionDigest: z.string().min(4).max(128),
  format: z.enum(["markdown", "docx", "pdf"]),
  include: loomBriefExportIncludeSchema,
  selectedItemIds: z.array(boundedId).max(500).optional(),
});

export const promptTemplateItemSchema = z.strictObject({
  id: boundedId,
  trigger: z.string().min(1).max(64),
  title: z.string().min(1).max(120),
  description: z.string().max(400),
  body: z.string().min(1).max(8000),
  builtInId: z.enum(["weekly", "polish_email", "contract_review"]).optional(),
  updatedAt: z.string().max(64),
});

export const saveExportFileSchema = z.strictObject({
  defaultFileName: z.string().min(1).max(255),
  filters: z
    .array(z.strictObject({ name: z.string().max(120), extensions: z.array(z.string().max(32)).max(20) }))
    .max(20)
    .optional(),
  dataBase64: z.string().max(80_000_000).optional(),
  textContent: z.string().max(60_000_000).optional(),
});
