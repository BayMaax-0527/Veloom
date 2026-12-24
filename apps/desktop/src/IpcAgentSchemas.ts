import { z } from "zod";

const boundedId = z.string().min(1).max(512);
const boundedPromptText = z.string().trim().min(1).max(200_000);
const emptyTuple = z.tuple([]);

export const agentRuntimePreferencesSchema = z
  .looseObject({
    busyEnterBehavior: z.enum(["steer", "queue"]).optional(),
    maxParallelToolCalls: z.number().int().min(1).max(16).optional(),
  })
  .optional();

export const AGENT_IPC_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  "veloom:agent:steer": z.tuple([boundedId, boundedPromptText]),
  "veloom:agent:queueFollowup": z.tuple([boundedId, boundedPromptText]),
  "veloom:agent:removeQueued": z.tuple([boundedId, boundedId]),
  "veloom:agent:clearQueue": z.tuple([boundedId]),
  "veloom:agent:getQueue": z.tuple([boundedId]),
  "veloom:agent:listInterrupted": emptyTuple,
  "veloom:agent:resumeInterrupted": z.tuple([boundedId]),
  "veloom:agent:dismissInterrupted": z.tuple([boundedId]),
};
