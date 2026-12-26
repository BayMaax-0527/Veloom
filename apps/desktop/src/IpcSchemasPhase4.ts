import { z } from "zod";

export const PHASE4_IPC_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  "veloom:core:listAttachableFiles": z.tuple([z.enum(["work", "personal"]).optional()]),
  "veloom:ext:resolvePersonalSkillReview": z.tuple([
    z.string().min(1).max(128),
    z.strictObject({
      approved: z.boolean(),
      name: z.string().max(120).optional(),
      description: z.string().max(400).optional(),
      body: z.string().max(65536).optional(),
    }),
  ]),
};
