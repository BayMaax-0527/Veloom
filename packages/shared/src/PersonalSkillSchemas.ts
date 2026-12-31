import { z } from "zod";
import {
  MAX_SKILL_BODY_BYTES,
  MAX_SKILL_SHARD_BYTES,
  MAX_SKILL_SHARDS,
  SKILL_SHARD_NAME,
} from "./PersonalSkillShards.js";

const markdown = (max: number) =>
  z.string().refine((text) => new TextEncoder().encode(text).byteLength <= max, {
    message: `Markdown 超过 ${max / 1024} KiB`,
  });
const shardName = z.string().regex(SKILL_SHARD_NAME);
const changes = {
  shards: z
    .array(
      z.strictObject({
        name: shardName,
        contentMarkdown: markdown(MAX_SKILL_SHARD_BYTES),
        title: z.string().optional(),
      })
    )
    .max(MAX_SKILL_SHARDS)
    .optional(),
  removeShards: z.array(shardName).max(MAX_SKILL_SHARDS).optional(),
};
const fields = {
  name: z.string().trim().min(1).max(64),
  description: z.string().trim().min(1).max(220),
  body: markdown(MAX_SKILL_BODY_BYTES).refine((text) => Boolean(text.trim())),
  kind: z.enum(["general", "replication"]).optional(),
  targetFormat: z.enum(["xlsx", "xlsm", "pptx", "docx"]).optional(),
  overwriteManagedId: z.string().trim().min(1).optional(),
  ...changes,
};
export const personalSkillSave = z.strictObject(fields);
export const personalSkillReview = z.strictObject({
  approved: z.boolean(),
  name: z.string().max(120).optional(),
  description: z.string().max(400).optional(),
  body: fields.body.optional(),
  ...changes,
});
export const personalSkillChange = personalSkillSave
  .partial()
  .extend({ mode: z.enum(["create", "update"]).optional() });
export const personalSkillToolInput = personalSkillChange.omit({ body: true }).extend({
  stepsMarkdown: fields.body.optional(),
  stageOnly: z.boolean().optional(),
});
