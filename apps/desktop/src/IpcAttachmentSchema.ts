import { z } from "zod";
import { selectionQuoteSchema } from "./IpcSchemasPhase1.js";

const boundedId = z.string().min(1).max(512);

export const promptAttachmentSchema = z.looseObject({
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
});
