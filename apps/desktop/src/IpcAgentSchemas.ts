import { z } from "zod";
import { AGENT_COLLAB_IPC_SCHEMAS } from "./IpcAgentCollabSchemas.js";
import { AGENT_POWER_IPC_SCHEMAS } from "./IpcAgentPowerSchemas.js";
import { promptAttachmentSchema } from "./IpcAttachmentSchema.js";

const boundedId = z.string().min(1).max(512);
const boundedPromptText = z.string().trim().min(1).max(200_000);
const optionalPromptText = z.string().max(200_000);
const optionalPromptAttachments = z
  .array(promptAttachmentSchema)
  .refine(
    (items) =>
      items.filter((item) => item.kind !== "file" || !item.path || item.dataBase64 || item.previewText)
        .length <= 64
  )
  .optional();
export const replaySelectionSchema = z
  .strictObject({ selectedSkillId: boundedId, name: boundedId })
  .optional();
const busySubmitFields = [boundedId, optionalPromptText, optionalPromptAttachments] as const;
const hasInput = ([, text, attachments]: [string, string, unknown[]?, unknown?]) =>
  text.trim().length > 0 || Boolean(attachments?.length);
const missingInput = { message: "消息内容或附件不能同时为空" };
const emptyTuple = z.tuple([]);

export const userQuestionSubmitSchema = z.strictObject({
  requestId: boundedId.optional(),
  selectedOptions: z.array(z.string().max(2000)).max(64).optional(),
  customText: z.string().max(40_000).optional(),
  skipped: z.boolean().optional(),
  cancelled: z.boolean().optional(),
});

const planReviewDecisionSchema = z.strictObject({
  reviewId: boundedId.optional(),
  action: z.enum(["approve", "revise", "dismiss"]),
  feedback: z.string().max(40_000).optional(),
});

const actionCardResolutionSchema = z.strictObject({
  status: z.enum(["applied", "dismissed"]),
  actionId: boundedId.optional(),
});

export const agentRuntimePreferencesSchema = z
  .looseObject({
    busyEnterBehavior: z.enum(["steer", "queue"]).optional(),
    maxParallelToolCalls: z.number().int().min(1).max(16).optional(),
    subagentMaxConcurrent: z.number().int().min(1).max(16).optional(),
    subagentAllowedModels: z.array(z.string().max(256)).max(64).optional(),
  })
  .optional();

export const AGENT_IPC_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  "veloom:agent:steer": z.tuple(busySubmitFields).refine(hasInput, missingInput),
  "veloom:agent:queueFollowup": z
    .tuple([...busySubmitFields, replaySelectionSchema])
    .refine(hasInput, missingInput),
  "veloom:agent:editQueued": z.tuple([boundedId, boundedId, boundedPromptText]),
  "veloom:agent:promoteQueued": z.tuple([boundedId, boundedId]),
  "veloom:agent:removeQueued": z.tuple([boundedId, boundedId]),
  "veloom:agent:clearQueue": z.tuple([boundedId]),
  "veloom:agent:getQueue": z.tuple([boundedId]),
  "veloom:agent:listInterrupted": emptyTuple,
  "veloom:agent:resumeInterrupted": z.tuple([boundedId]),
  "veloom:agent:dismissInterrupted": z.tuple([boundedId]),
  "veloom:agent:getWorkflowState": z.tuple([boundedId]),
  "veloom:agent:listSessionStatuses": emptyTuple,
  "veloom:agent:markSessionSeen": z.tuple([boundedId]),
  "veloom:agent:answerQuestion": z.tuple([boundedId, userQuestionSubmitSchema]),
  "veloom:agent:setPlanMode": z.tuple([boundedId, z.boolean()]),
  "veloom:agent:resolvePlanReview": z.tuple([boundedId, planReviewDecisionSchema]),
  "veloom:agent:resolveActionCard": z.tuple([boundedId, boundedId, actionCardResolutionSchema]),
  ...AGENT_POWER_IPC_SCHEMAS,
  ...AGENT_COLLAB_IPC_SCHEMAS,
};
