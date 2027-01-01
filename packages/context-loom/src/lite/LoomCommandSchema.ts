import type { LiteRequest } from "@veloom/shared/LoomLite.js";
import { validPageRanges } from "@veloom/shared/ScopedAttachmentHelpers.js";
import { taskAccessSchema } from "@veloom/shared/TaskAccess.js";
import { z } from "zod";

const token = z.string().min(1).max(512);
const title = z.string().trim().min(1).max(500);
const date = z.number().int().nonnegative().max(8640000000000000);
const domain = z.enum(["work", "personal"]).optional();

const selectionQuoteSchema = z.strictObject({
  sourceKind: z.enum(["chat_message", "loomi_turn"]),
  sourceId: token,
  sessionId: token.optional(),
  domain: z.enum(["work", "personal"]).optional(),
  sourceTitle: z.string().max(256).optional(),
  startOffset: z.number().int().nonnegative().max(2_000_000),
  endOffset: z.number().int().nonnegative().max(2_000_000),
  text: z.string().min(1).max(4000),
  versionDigest: z.string().min(4).max(128),
  truncated: z.boolean().optional(),
});

const docScopeRegionRectSchema = z
  .strictObject({
    x: z.number().finite().min(0).max(1),
    y: z.number().finite().min(0).max(1),
    w: z.number().finite().gt(0).max(1),
    h: z.number().finite().gt(0).max(1),
  })
  .refine((r) => r.x + r.w <= 1.0001 && r.y + r.h <= 1.0001);

const pageNumber = z.number().int().min(1).max(100_000);
const docScopeSchema = z
  .strictObject({
    kind: z.enum(["pdf", "word", "ppt", "spreadsheet", "text"]),
    startPage: z.number().int().min(1).max(100_000).optional(),
    endPage: z.number().int().min(1).max(100_000).optional(),
    pageRanges: z
      .array(z.tuple([pageNumber, pageNumber]))
      .min(1)
      .max(50_000)
      .refine(validPageRanges)
      .optional(),
    selectedRows: z.array(z.number().int().min(1).max(10_000_000)).min(1).max(1_048_576).optional(),
    pages: z.array(pageNumber).min(1).max(64).optional(),
    sheet: z.string().min(1).max(256).optional(),
    range: z.string().min(1).max(128).optional(),
    startParagraph: z.number().int().min(1).max(10_000_000).optional(),
    endParagraph: z.number().int().min(1).max(10_000_000).optional(),
    startLine: z.number().int().min(1).max(10_000_000).optional(),
    endLine: z.number().int().min(1).max(10_000_000).optional(),
    regionRect: docScopeRegionRectSchema.optional(),
    excerpt: z.string().max(4000).optional(),
    label: z.string().trim().min(1).max(256),
  })
  .superRefine((val, ctx) => {
    if (val.startPage !== undefined && val.endPage !== undefined && val.endPage < val.startPage) {
      ctx.addIssue({ code: "custom", path: ["endPage"], message: "endPage must be >= startPage" });
    }
    if (
      val.startParagraph !== undefined &&
      val.endParagraph !== undefined &&
      val.endParagraph < val.startParagraph
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["endParagraph"],
        message: "endParagraph must be >= startParagraph",
      });
    }
    if (val.startLine !== undefined && val.endLine !== undefined && val.endLine < val.startLine) {
      ctx.addIssue({ code: "custom", path: ["endLine"], message: "endLine must be >= startLine" });
    }
  });

const foregroundAttachmentSchema = z.strictObject({
  replicationRole: z.enum(["source", "target"]).optional(),
  replicationSingle: z.boolean().optional(),
  id: z.string().min(1).max(8192),
  name: z.string().min(1).max(1024),
  kind: z.enum(["file", "image", "pasted_text", "quote"]),
  path: z.string().min(1).max(4096).optional(),
  mimeType: z.string().max(256).optional(),
  size: z.number().nonnegative().optional(),
  dataBase64: z.string().max(21_000_000).optional(),
  previewText: z.string().max(256_000).optional(),
  quote: selectionQuoteSchema.optional(),
  docScope: docScopeSchema.optional(),
  nodeIds: z.array(token).max(256).optional(),
  relativePath: z.string().max(4096).optional(),
  isExternal: z.boolean().optional(),
  isDirectory: z.boolean().optional(),
  fileIdentity: token.optional(),
});

const webSearchTurnRequestSchema = z.strictObject({
  enabled: z.boolean(),
  approvalMode: z.enum(["per_call", "session"]).optional(),
  preferredServiceId: token.optional(),
  allowFallback: z.boolean().optional(),
  confirmedLocalOnlyPublicQuery: z.boolean().optional(),
});

export const popupForegroundOptions = z.strictObject({
  selectedSkillId: token.optional(),
  requestId: token.optional(),
  projectId: token.optional(),
  providerId: token.optional(),
  modelId: token.optional(),
  attachments: z
    .array(foregroundAttachmentSchema)
    .refine((items) => items.filter((item) => item.kind !== "file" || !item.path).length <= 20)
    .optional(),
  access: taskAccessSchema.optional(),
  modeId: token.optional(),
  webSearch: webSearchTurnRequestSchema.optional(),
  privacyProtected: z.boolean().optional(),
});

export const foregroundOptions = z.strictObject({
  ...popupForegroundOptions.shape,
  productId: token.optional(),
  productRevision: z.number().int().positive().optional(),
  focusedCardId: token.optional(),
  focusedTurnId: token.optional(),
  focusedCardIds: z.array(token).max(128).optional(),
  workId: token.optional(),
});

export const liteCommand = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("previewProduct"),
    cardId: token,
    productId: token,
    revision: z.number().int().positive(),
    target: z
      .strictObject({
        kind: z.literal("spreadsheet"),
        sheet: token,
        row: z.number().int().positive(),
        column: z.number().int().positive(),
      })
      .optional(),
  }),
  z.strictObject({
    op: z.enum(["openProduct", "saveProduct"]),
    cardId: token,
    productId: token,
    revision: z.number().int().positive(),
  }),
  z.strictObject({ op: z.literal("stop"), requestId: token }),
  z.strictObject({
    op: z.literal("revokeGrant"),
    kind: z.enum(["temporary", "delegation"]),
    domain: z.enum(["work", "personal"]),
    id: token,
  }),
  z.strictObject({
    op: z.literal("view"),
    limit: z.number().int().positive().max(5000).optional(),
    aroundTurnId: token.optional(),
    before: z.number().int().nonnegative().max(200).optional(),
    after: z.number().int().nonnegative().max(200).optional(),
  }),
  z.strictObject({
    op: z.literal("search"),
    query: z.string().max(256).optional(),
    domain: z.enum(["work", "personal", "all"]).optional(),
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    deliverablesOnly: z.boolean().optional(),
    limit: z.number().int().positive().max(100).optional(),
    cursor: z
      .strictObject({
        createdAt: date,
        id: token,
      })
      .optional(),
  }),
  z.strictObject({ op: z.literal("read"), turnIds: z.array(token).max(5000) }),
  z.strictObject({
    op: z.literal("create"),
    title,
    requestId: token,
    domain,
    dueAt: date.optional(),
    paths: z.array(z.string().max(4096)).max(40).optional(),
  }),
  z.strictObject({
    op: z.literal("update"),
    workId: token,
    revision: z.number().int().positive(),
    progress: z.enum(["open", "acknowledged", "in_progress", "done", "cancelled"]).optional(),
    title: title.optional(),
    muted: z.boolean().optional(),
    dueAt: date.nullish(),
    waitingOnWorkId: token.nullish(),
    waitingCondition: z.string().trim().max(300).nullish(),
  }),
  z
    .strictObject({
      op: z.literal("chat"),
      domain,
      text: z.string().trim().max(100_000),
      ...foregroundOptions.shape,
    })
    .refine((r) => Boolean(r.text || r.attachments?.length), "消息不能为空"),
  z.strictObject({ op: z.literal("choose"), cardId: token, optionId: token }),
  z.strictObject({
    op: z.literal("edit"),
    cardId: token,
    productId: token,
    revision: z.number().int().positive(),
    bodyText: z.string().max(30_000),
    subject: z.string().max(500).optional(),
    cc: z.array(z.string().trim().min(3).max(254)).max(10).optional(),
    attachmentRefs: z.array(token).max(4).optional(),
    targetCalendarId: token.optional(),
    taskMeta: z
      .strictObject({
        assignee: z.string().trim().max(128).optional(),
        dueAt: z.string().trim().max(64).optional(),
        tasklist: z.string().trim().max(128).optional(),
      })
      .optional(),
  }),
  z.strictObject({ op: z.literal("dismiss"), cardId: token, muteTopic: z.boolean().optional() }),
  z
    .strictObject({
      op: z.literal("approve_supplement"),
      id: token.optional(),
      code: token.optional(),
      candidateId: token.optional(),
      fileIdentity: token.optional(),
      cardId: token.optional(),
      projectId: token.optional(),
      relativePath: z.string().trim().min(1).max(4096).optional(),
      purpose: z.string().trim().min(1).max(512).optional(),
      until: z.string().trim().min(1).max(128).optional(),
      domain,
      retain: z.boolean().optional(),
      decline: z.boolean().optional(),
    })
    .refine((r) => Boolean(r.id || r.candidateId || r.code), "缺少补证候选项标识"),
  z.strictObject({
    op: z.literal("correct"),
    factId: token,
    text: z.string().trim().min(1).max(16000),
    validFrom: date.optional(),
  }),
  z.strictObject({ op: z.literal("undo"), factId: token }),
  z.strictObject({ op: z.literal("stopPreference"), factId: token }),
  z.strictObject({ op: z.literal("memoryDrawer"), domain: domain.optional() }),
  z.strictObject({ op: z.literal("withdrawFact"), factId: token, domain: domain.optional() }),
  z.strictObject({
    op: z.literal("unbindAlias"),
    domain: domain.optional(),
    left: z.string().trim().min(1).max(256),
    right: z.string().trim().min(1).max(256),
  }),
  z.strictObject({ op: z.literal("rebindAlias"), factId: token, domain: domain.optional() }),
  z.strictObject({ op: z.literal("upcomingMeetings"), domain: domain.optional() }),
  z.strictObject({
    op: z.literal("preMeetingBrief"),
    domain: domain.optional(),
    meetingOriginalId: token.optional(),
    personQuery: z.string().trim().max(256).optional(),
  }),
  z.strictObject({
    op: z.literal("publishPreMeetingBrief"),
    domain: domain.optional(),
    meetingOriginalId: token.optional(),
    personQuery: z.string().trim().max(256).optional(),
  }),
  z.strictObject({
    op: z.literal("addStyleRule"),
    domain: domain.optional(),
    scopeTarget: z.string().trim().max(256).optional(),
    styleCategory: z.enum(["tone", "salutation", "structure", "reporting"]).optional(),
    text: z.string().trim().min(2).max(2000),
  }),
  z.strictObject({
    op: z.literal("recordDraftAdopted"),
    cardId: token,
    productId: token,
    revision: z.number().int().positive(),
  }),
]);

export const parseExtendedCommand = (data: unknown): LiteRequest => liteCommand.parse(data);
export const parseCommand = (data: unknown): LiteRequest => liteCommand.parse(data);
