import { popupForegroundOptions } from "@veloom/context-loom/lite/LoomConversation";
import { surfacePromotion, surfaceRequest } from "@veloom/shared/surface/SurfaceStorage.js";
import { z } from "zod";
import { userQuestionSubmitSchema } from "./IpcAgentSchemas.js";
import { promptAttachmentSchema } from "./IpcAttachmentSchema.js";

const nonEmptyStr = z.string().min(1);
const boundedId = z.string().min(1).max(512);
const nullableStr = z.string().nullish();
const emptyTuple = z.tuple([]);
const domainScopeEnum = z.enum(["work", "personal"]);

const quickInboxSubmitSchema = z.strictObject({
  projectId: z.string().max(256).optional(),
  domainScope: domainScopeEnum.optional(),
  text: z.string().max(100_000).optional(),
  images: z
    .array(
      z.strictObject({
        fileName: z.string().max(512).optional(),
        name: z.string().max(512).optional(),
        mimeType: z.string().max(128),
        dataBase64: z.string().max(21_000_000),
      })
    )
    .max(6)
    .optional(),
  files: z
    .array(
      z.strictObject({
        path: z.string().min(1).max(4096),
        copyToProject: z.boolean().optional(),
      })
    )
    .max(8)
    .optional(),
});

export const LOOMI_USABILITY_IPC_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  "veloom:loomi:hide": emptyTuple,
  "veloom:loomi:setPinned": z.tuple([z.boolean()]),
  "veloom:loomi:context": emptyTuple,
  "veloom:loomi:drop": z.tuple([z.array(z.string().min(1).max(4096)).max(64)]),
  "veloom:loomi:stop": z.tuple([boundedId]),
  "veloom:surface:app": z.union([
    z.tuple([
      z
        .string()
        .min(1)
        .max(4 * 1024 * 1024),
    ]),
    z.tuple([
      z
        .string()
        .min(1)
        .max(4 * 1024 * 1024),
      z
        .strictObject({
          mode: z.enum(["app", "raw"]).optional(),
          inlineStage: z.boolean().optional(),
        })
        .optional(),
    ]),
  ]),
  "veloom:surface:promote": z.tuple([surfacePromotion]),
  "veloom:surface:state": z.tuple([surfaceRequest]),
  "veloom:loomi:getReplication": z.tuple([
    z.strictObject({
      projectId: boundedId.optional(),
      domain: domainScopeEnum.optional(),
      focusedCardId: boundedId.optional(),
      focusedCardIds: z.array(boundedId).optional(),
      workId: boundedId.optional(),
      focusedTurnId: boundedId.optional(),
      productId: boundedId.optional(),
    }),
  ]),
  "veloom:loomi:controlReplication": z.tuple([
    boundedId,
    z.union([
      z.enum(["pause", "resume", "clear"]),
      z.strictObject({
        action: z.literal("resume"),
        providerId: boundedId.optional(),
        modelId: boundedId.optional(),
        modeId: boundedId.optional(),
      }),
      userQuestionSubmitSchema.extend({
        providerId: boundedId.optional(),
        modelId: boundedId.optional(),
        modeId: boundedId.optional(),
      }),
      z
        .strictObject({
          text: z.string().max(200_000),
          attachments: z.array(promptAttachmentSchema).optional(),
          privacyProtected: z.boolean().optional(),
          providerId: boundedId.optional(),
          modelId: boundedId.optional(),
          modeId: boundedId.optional(),
        })
        .refine((value) => Boolean(value.text.trim() || value.attachments?.length)),
    ]),
  ]),
  "veloom:loomi:chat": z.tuple([
    z.string().trim().max(100_000),
    domainScopeEnum,
    popupForegroundOptions.optional(),
  ]),
  "veloom:loomi:createTodo": z.tuple([
    z.strictObject({
      requestId: boundedId,
      title: z.string().trim().min(1).max(500),
      domain: domainScopeEnum,
      paths: z.array(z.string().max(4096)).max(40).optional(),
    }),
  ]),
  "veloom:loomi:open": z.tuple([
    z
      .strictObject({
        cardId: boundedId.optional(),
        workId: boundedId.optional(),
        productId: boundedId.optional(),
        openScope: z.boolean().optional(),
      })
      .optional(),
  ]),
  "veloom:loomi:respondPermission": z.tuple([boundedId, z.string().nullable(), boundedId.optional()]),
  "veloom:loomi:respondElicitation": z.tuple([
    boundedId,
    z.looseObject({
      action: z.enum(["accept", "decline", "cancel"]),
      content: z.record(z.string(), z.unknown()).nullish(),
    }),
    boundedId.optional(),
  ]),
  "veloom:loomi:inspectReplication": z.tuple([
    z.array(z.string().min(1).max(4096)).max(64),
    boundedId.optional(),
    z.enum(["replicate", "replay"]).optional(),
  ]),
  "veloom:loomi:listProjectFiles": emptyTuple,
  "veloom:quickInbox:pickFiles": emptyTuple,
  "veloom:sessions:exportDocx": z.tuple([
    z.looseObject({
      sessionId: nonEmptyStr,
      messageId: z.string().optional(),
      saveToSpace: z.boolean().optional(),
    }),
  ]),
  "veloom:quickInbox:submit": z.tuple([quickInboxSubmitSchema]),
  "veloom:quickInbox:listDays": z.tuple([nullableStr]),
  "veloom:quickInbox:revealLocalPath": z.tuple([z.string(), nonEmptyStr, z.string().optional()]),
  "veloom:quickInbox:promoteDayToProject": z.tuple([
    nonEmptyStr,
    nonEmptyStr,
    z.strictObject({ domain: z.enum(["work", "personal"]), revision: z.string().length(64) }),
  ]),
};
