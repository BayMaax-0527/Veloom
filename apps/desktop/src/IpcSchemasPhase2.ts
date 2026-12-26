import { retryAccessSchema } from "@veloom/shared/TaskAccess.js";
import { z } from "zod";

const boundedId = z.string().trim().min(1).max(256);
const nullableStr = z.string().nullish();
const matterTurnTargetSchema = z
  .looseObject({
    projectId: z.string().max(256),
    providerId: z.string().max(256),
    modelId: z.string().max(256).nullable(),
    scopeRevision: z.number().finite(),
    instanceId: z.string().max(256).optional(),
  })
  .nullish();

export const webSearchProviderIdSchema = z.enum([
  "brave",
  "tavily",
  "exa",
  "searxng",
  "duckduckgo",
  "google_cse",
]);

export const webSearchChannelKindSchema = z.enum(["auto", "native", "mcp", "host"]);

export const webSearchApprovalModeSchema = z.enum(["per_call", "session"]);

export const webSearchTurnRequestSchema = z
  .strictObject({
    enabled: z.boolean(),
    approvalMode: webSearchApprovalModeSchema.optional(),
    preferredServiceId: z.string().trim().min(1).max(256).optional(),
    allowFallback: z.boolean().optional(),
    confirmedLocalOnlyPublicQuery: z.boolean().optional(),
  })
  .nullish();

export const webSearchProviderPatchSchema = z.strictObject({
  enabled: z.boolean().optional(),
  apiKey: z.string().max(4096).optional(),
  clearApiKey: z.boolean().optional(),
  baseUrl: z.string().max(2048).optional(),
  searchEngineId: z.string().max(512).optional(),
});

export const webSearchConfigPatchSchema = z.strictObject({
  preferredChannel: webSearchChannelKindSchema.optional(),
  preferredHostProvider: webSearchProviderIdSchema.optional(),
  allowControlledFallback: z.boolean().optional(),
  providers: z.partialRecord(webSearchProviderIdSchema, webSearchProviderPatchSchema).optional(),
});

export const webSearchTestProviderSchema = z.strictObject({
  providerId: webSearchProviderIdSchema,
  apiKey: z.string().max(4096).optional(),
  baseUrl: z.string().max(2048).optional(),
  searchEngineId: z.string().max(512).optional(),
});

export const webSearchGetStatusSchema = z.strictObject({
  sessionId: boundedId,
  projectId: z.string().max(256),
  providerId: boundedId,
  modelId: nullableStr,
  localOnlyMaterial: z.boolean().optional(),
});

export const webSearchGrantSessionSchema = z.strictObject({
  sessionId: boundedId,
  projectId: z.string().max(256),
  providerId: boundedId,
  modelId: nullableStr,
  serviceId: boundedId,
  approvalMode: webSearchApprovalModeSchema.optional(),
});

export const webSearchRevokeSessionSchema = z.strictObject({
  sessionId: boundedId,
  projectId: z.string().max(256).optional(),
  providerId: z.string().max(256).optional(),
  modelId: nullableStr,
  serviceId: z.string().max(256).optional(),
});

export const modelRetryModeSchema = z.enum(["new_branch", "in_place"]);

export const modelRetryTargetSchema = z.strictObject({
  providerId: boundedId,
  modelId: z.string().max(256).nullable(),
  thoughtLevel: z.string().max(64).nullish(),
  modeId: z.string().max(128).nullish(),
});

export const modelRetryPreviewRequestSchema = z.strictObject({
  sessionId: boundedId,
  messageId: boundedId,
  target: modelRetryTargetSchema,
  mode: modelRetryModeSchema,
});

export const modelRetryExecuteRequestSchema = z.strictObject({
  sessionId: boundedId,
  messageId: boundedId,
  target: modelRetryTargetSchema,
  mode: modelRetryModeSchema,
  confirmedDisclosure: z.boolean().optional(),
  rewindWorkspaceFiles: z.boolean().optional(),
  access: retryAccessSchema.extend({ preset: z.literal("ask") }).optional(),
  expected: matterTurnTargetSchema,
  webSearch: webSearchTurnRequestSchema,
});

const emptyTuple = z.tuple([]);

export const PHASE2_IPC_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  "veloom:webSearch:getConfig": emptyTuple,
  "veloom:webSearch:setConfig": z.tuple([webSearchConfigPatchSchema]),
  "veloom:webSearch:testProvider": z.tuple([webSearchTestProviderSchema]),
  "veloom:webSearch:getStatus": z.tuple([webSearchGetStatusSchema]),
  "veloom:webSearch:grantSession": z.tuple([webSearchGrantSessionSchema]),
  "veloom:webSearch:revokeSession": z.tuple([webSearchRevokeSessionSchema]),
  "veloom:chat:previewModelRetry": z.tuple([modelRetryPreviewRequestSchema]),
  "veloom:chat:retryWithModel": z.tuple([modelRetryExecuteRequestSchema]),
  "veloom:chat:rewindFiles": z.tuple([z.strictObject({ sessionId: boundedId, messageId: boundedId })]),
  "veloom:chat:createContinuationSession": z.tuple([
    z.strictObject({
      sessionId: boundedId,
      title: z.string().trim().min(1).max(120).optional(),
      target: modelRetryTargetSchema.optional(),
    }),
  ]),
  "veloom:sessions:listBranches": z.tuple([boundedId]),
};
