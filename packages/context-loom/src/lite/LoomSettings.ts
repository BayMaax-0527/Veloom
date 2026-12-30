import { z } from "zod";
import { eventBatchLimits } from "@veloom/shared/LoomCoreTypes.js";
import { delegationSetting } from "./ActionDelegation.js";
import { verifySettingMutationSignature } from "./LoomCoreSignatures.js";
import { runSignature, SignatureExecutionError } from "./LoomSignature.js";
import { temporarySetting } from "./LoomTemporary.js";
import type { LiteIO } from "./LoomWork.js";

const name = z.string().trim().min(1).max(256);
export const setting = z.discriminatedUnion("op", [
  delegationSetting,
  temporarySetting,
  z.strictObject({
    op: z.literal("inspect"),
    topic: z.enum(["help", "sources", "timing", "models", "profile", "all"]),
  }),
  z.strictObject({
    op: z.literal("timing"),
    digestTime: z.iso.time({ precision: -1 }).nullable().optional(),
    cadence: z.enum(["daily", "weekly", "manual"]).optional(),
    events: z.boolean().optional(),
    crossDomain: z.boolean().optional(),
    eventBatchLimit: z.literal(eventBatchLimits).optional(),
    notifications: z.boolean().optional(),
  }),
  z.strictObject({ op: z.literal("background"), action: z.enum(["pause", "resume"]) }),
  z.strictObject({
    op: z.literal("profile"),
    blockOutbound: z.literal(true).optional(),
    name: z.string().trim().min(1).max(80).optional(),
    role: z.string().trim().min(1).max(180).optional(),
    rule: z.string().trim().min(1).max(500).optional(),
  }),
  z.strictObject({
    op: z.literal("source"),
    kind: z.enum(["workspace", "chat", "calendar", "mail", "capture", "plugin"]),
    label: name.optional(),
    action: z.enum(["pause", "resume", "allow", "remove", "clear"]),
  }),
  z.strictObject({
    op: z.literal("model"),
    use: z.enum(["screen", "organize"]),
    model: name,
    provider: name.optional(),
  }),
  z.strictObject({ op: z.literal("undo") }),
]);
export type LoomiSetting = z.infer<typeof setting>;
export type ConfigureLoomi = (action: LoomiSetting) => Promise<string>;

/** Check an actual mutation separately from untrusted content. No files, previous messages,
 * owner profile or connected accounts are included in this small verification call. */
export async function resolveSetting(io: LiteIO, text: string, action: LoomiSetting, apply: ConfigureLoomi) {
  if (action.op !== "inspect" && !(action.op === "delegation" && action.action === "list")) {
    try {
      const review = await runSignature(
        { ...io, owner: "", role: "", rules: "" },
        verifySettingMutationSignature,
        { op: action.op },
        { text, proposed: action }
      );
      if (review.value !== true) return "我没能确认具体要怎么改，保留了原设置。";
    } catch (err) {
      io.signal?.throwIfAborted();
      if (err instanceof SignatureExecutionError) return "我没能确认具体要怎么改，保留了原设置。";
      throw err;
    }
  }
  io.signal?.throwIfAborted();
  return apply(action);
}
