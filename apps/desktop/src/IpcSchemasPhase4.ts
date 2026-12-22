import { z } from "zod";

export const PHASE4_IPC_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  "veloom:core:listAttachableFiles": z.tuple([z.enum(["work", "personal"]).optional()]),
};
