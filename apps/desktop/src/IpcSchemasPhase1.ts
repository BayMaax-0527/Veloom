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
