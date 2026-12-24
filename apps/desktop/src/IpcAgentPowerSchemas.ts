import { z } from "zod";

const boundedId = z.string().min(1).max(512);
const optionalBoundedId = z.string().min(1).max(512).optional();
const boundedText = z.string().trim().min(1).max(200_000);

const sidechatCreateInputSchema = z.strictObject({
  parentSessionId: boundedId,
  title: z.string().max(200).optional(),
  quoteText: z.string().max(40_000).optional(),
  sourceMessageId: boundedId.optional(),
  initialPrompt: z.string().max(200_000).optional(),
});

export const AGENT_POWER_IPC_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  "veloom:agent:listJobs": z.union([z.tuple([]), z.tuple([optionalBoundedId])]),
  "veloom:agent:getJobOutput": z.union([
    z.tuple([boundedId]),
    z.tuple([boundedId, z.number().int().min(0).optional()]),
    z.tuple([
      boundedId,
      z.number().int().min(0).optional(),
      z.number().int().min(64).max(262_144).optional(),
    ]),
  ]),
  "veloom:agent:killJob": z.tuple([boundedId]),
  "veloom:agent:createSidechat": z.tuple([sidechatCreateInputSchema]),
  "veloom:agent:sendSidechatMessage": z.tuple([boundedId, boundedText]),
  "veloom:agent:stopSidechat": z.tuple([boundedId]),
  "veloom:agent:listSidechats": z.tuple([boundedId]),
  "veloom:agent:closeSidechat": z.tuple([boundedId]),
  "veloom:agent:getTrajectory": z.tuple([boundedId]),
};
