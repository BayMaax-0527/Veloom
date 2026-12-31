import { z } from "zod";

const boundedId = z.string().min(1).max(512);
const optionalBoundedId = z.string().min(1).max(512).optional();
const boundedText = z.string().trim().min(1).max(200_000);
const optionalQuery = z.string().max(512).optional();

const goalStatusSchema = z.enum(["active", "paused", "waiting_user", "blocked", "complete"]);

const goalUpdatePatchSchema = z.strictObject({
  expectedRevision: z.number().int().min(1).optional(),
  objective: z.string().trim().min(1).max(4000).optional(),
  status: goalStatusSchema.optional(),
  maxRounds: z.number().int().min(1).max(50).optional(),
  progressSummary: z.string().max(2000).optional(),
  blockedReason: z.string().max(1000).optional(),
});

export const AGENT_COLLAB_IPC_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  "veloom:agent:listSubagents": z.tuple([boundedId]),
  "veloom:agent:interruptSubagent": z.tuple([boundedId]),
  "veloom:agent:sendSubagentMessage": z.tuple([boundedId, boundedText]),
  "veloom:agent:setTeamMode": z.tuple([boundedId, z.boolean()]),
  "veloom:agent:getTeamBoard": z.tuple([boundedId]),
  "veloom:agent:listSessionCandidates": z.union([
    z.tuple([]),
    z.tuple([optionalQuery]),
    z.tuple([optionalQuery, optionalBoundedId]),
  ]),
  "veloom:agent:getGoal": z.tuple([boundedId]),
  "veloom:agent:createGoal": z.union([
    z.tuple([boundedId, z.string().trim().min(1).max(4000)]),
    z.tuple([boundedId, z.string().trim().min(1).max(4000), z.number().int().min(1).max(50).optional()]),
  ]),
  "veloom:agent:updateGoal": z.tuple([boundedId, goalUpdatePatchSchema]),
  "veloom:agent:pauseGoal": z.tuple([boundedId]),
  "veloom:agent:resumeGoal": z.tuple([boundedId]),
  "veloom:agent:clearGoal": z.tuple([boundedId]),
};
