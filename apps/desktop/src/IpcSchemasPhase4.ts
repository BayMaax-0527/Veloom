import { personalSkillReview } from "@veloom/shared/PersonalSkillSchemas.js";
import { z } from "zod";

export const PHASE4_IPC_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  "veloom:core:listAttachableFiles": z.tuple([z.enum(["work", "personal"]).optional()]),
  "veloom:ext:resolvePersonalSkillReview": z.tuple([z.string().min(1).max(128), personalSkillReview]),
  "veloom:settings:getStartupRecoveryNotice": z.tuple([]),
  "veloom:settings:dismissStartupRecoveryNotice": z.tuple([]),
  "veloom:lifecycle:rendererReady": z.tuple([]),
};
