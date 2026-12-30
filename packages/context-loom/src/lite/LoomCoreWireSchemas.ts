import { eventBatchLimits } from "@veloom/shared/LoomCoreTypes.js";
import { z } from "zod";

export const wireId = z.string().min(1).max(128);
export const wireText = z.string().trim().min(1).max(3000);
export const wireLabel = z.string().trim().min(1).max(512);
export const wireInstant = z.iso
  .datetime({ offset: true })
  .describe("ISO-8601 datetime with offset, e.g. 2026-08-01T14:00:00+08:00");

export const wireRefsSchema = z
  .array(z.object({ originalId: wireId, quote: z.string().max(1000).nullish() }))
  .max(24)
  .default([]);

const wireMoment = z
  .union([wireInstant, z.iso.date().transform((s) => new Date(`${s}T09:00:00`).toISOString())])
  .nullish();

const wireDueMoment = z.union([wireInstant, z.iso.date()]).nullish();

const wireEffective = z
  .union([wireInstant, z.iso.date().transform((s) => new Date(`${s}T00:00:00`).toISOString())])
  .nullish();

export const wireSensitivity = (limit: number) =>
  z
    .union([
      z.string().trim().max(limit),
      z.boolean().transform((v) => (v ? "可能包含敏感信息，请核对外发范围。" : undefined)),
    ])
    .nullish();

export const wireMemoryOpSchema = z.object({
  op: z.enum(["add", "update", "correct", "withdraw"]).default("add"),
  factKind: z.enum(["constraint", "decision", "event", "preference", "hypothesis"]),
  basisKind: z.enum(["owner", "evidence", "inferred"]).default("evidence"),
  topicKey: wireText,
  narrative: wireText,
  tagsText: z.string().max(500).nullish(),
  scopeTarget: wireId.nullish(),
  supersessionKey: z.string().max(300).nullish(),
  previousFactId: wireId.nullish(),
  verifyAt: wireMoment,
  outcome: z.enum(["supported", "mistake", "changed", "prevented", "unknown", "missed"]).nullish(),
  changeNotice: wireText.nullish(),
  validFrom: wireEffective,
  invalidAt: wireEffective,
  citations: wireRefsSchema,
});

export const wireWorkOpSchema = z.object({
  op: z.enum(["upsert", "update", "add"]).default("upsert"),
  existingWorkId: wireId.nullish(),
  itemKind: z.enum(["owner_todo", "awaiting_other", "standing_watch"]),
  progressState: z.enum(["open", "acknowledged", "in_progress", "done", "cancelled"]),
  topicKey: z.string().max(300).nullish(),
  counterpartyRef: wireId.nullish(),
  fileRef: wireId.nullish(),
  title: wireText,
  progressNote: z.string().max(1600).nullish(),
  dueAt: wireDueMoment,
  dueText: z.string().max(200).nullish(),
  timeZone: z.string().max(100).nullish(),
  citations: wireRefsSchema,
  factRefs: z.array(wireId).max(16).nullish(),
  checkAt: wireMoment,
  endAt: wireMoment,
  watch: z
    .object({
      originalId: wireId,
      by: z.enum(["object", "thread", "source"]),
      until: wireInstant,
    })
    .nullish(),
  condition: z.string().max(500).nullish(),
  waitingOnWorkId: wireId.nullish(),
  waitingCondition: z.string().trim().max(300).nullish(),
  attribution: z
    .enum([
      "direct_request",
      "owner_commitment",
      "role_or_project_mandate",
      "deadline_or_impact_risk",
      "info_only",
    ])
    .nullish(),
  sensitive: wireSensitivity(300),
});

export const wireWorkDecisionSchema = z.object({
  workIndex: z.number().int().min(0),
  notify: z.object({
    when: z.enum(["now", "next_digest", "later", "never"]),
    at: wireMoment,
    quietOverride: z.boolean().optional(),
    urgency: z.enum(["normal", "urgent"]).default("normal"),
    reason: z.string().max(800).nullish(),
  }),
  prepare: z.object({
    when: z.enum(["now", "later", "never"]),
    at: wireMoment,
    neededFacets: z
      .array(z.enum(["advice", "filePlans", "replyDrafts"]))
      .max(3)
      .default([]),
  }),
});

const wireExactSupplementSchema = z.strictObject({
  project: wireLabel,
  target: wireLabel,
  purpose: wireLabel,
  until: wireInstant,
  originalId: wireLabel,
  quote: z.string().trim().min(1).max(1000),
});

const wireFuzzySupplementSchema = z.strictObject({
  projectHint: wireLabel.optional(),
  fileKeywords: z.array(z.string().trim().min(2).max(120)).min(1).max(6),
  purpose: wireLabel,
  until: wireInstant,
  originalId: wireLabel,
  quote: z.string().trim().min(1).max(1000),
});

export const wireSupplementSchema = z
  .union([wireExactSupplementSchema, wireFuzzySupplementSchema])
  .nullish()
  .catch(undefined);

export const wireReadMoreItemSchema = z.object({
  id: wireId,
  offset: z.number().int().nonnegative().default(0),
});

export const wireStopReadingSchema = z
  .array(z.string().regex(/^O[1-9]\d*$/))
  .max(28)
  .nullish();

// Wire-safe setting schema: uses z.boolean().optional() instead of z.literal(true)
// for blockOutbound and delegation.grant.quiet; post-parse gate enforces literal true semantics.
const wireDelegationCommon = {
  quiet: z.boolean().optional(),
  scope: wireLabel,
  condition: wireLabel,
  startsAt: wireInstant,
  expiresAt: wireInstant,
  trigger: z.enum(["time", "event", "combined"]),
  standingEvidence: wireLabel.optional(),
  windows: z.array(z.strictObject({ start: wireInstant, end: wireInstant })).max(366),
};

export const wireSettingSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("delegation"),
    action: z.enum(["grant", "revoke", "list"]),
    id: z.uuid().optional(),
    grant: z
      .discriminatedUnion("operation", [
        z.strictObject({
          operation: z.literal("compose_and_send_mail"),
          from: wireLabel,
          to: wireLabel,
          checkSenders: z.array(wireLabel).optional(),
          checkRecipients: z.array(wireLabel).min(1).optional(),
          ...wireDelegationCommon,
        }),
        z.strictObject({
          operation: z.literal("replace_file_text"),
          project: wireLabel,
          path: wireLabel,
          ...wireDelegationCommon,
        }),
      ])
      .optional(),
  }),
  z.strictObject({
    op: z.literal("temporary"),
    action: z.enum(["grant", "revoke", "clear", "accept", "decline"]),
    kind: z.enum(["file", "chat", "sender", "thread", "plugin"]).optional(),
    account: wireLabel.optional(),
    tool: wireLabel.optional(),
    project: wireLabel.optional(),
    target: wireLabel.optional(),
    purpose: wireLabel.optional(),
    deadline: wireLabel.optional(),
    until: wireInstant.optional(),
    retain: z.boolean().optional(),
    code: wireLabel.optional(),
  }),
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
    blockOutbound: z.boolean().optional(),
    name: z.string().trim().min(1).max(80).optional(),
    role: z.string().trim().min(1).max(180).optional(),
    rule: z.string().trim().min(1).max(500).optional(),
  }),
  z.strictObject({
    op: z.literal("source"),
    kind: z.enum(["workspace", "chat", "calendar", "mail", "capture", "plugin"]),
    label: z.string().trim().min(1).max(256).optional(),
    action: z.enum(["pause", "resume", "allow", "remove", "clear"]),
  }),
  z.strictObject({
    op: z.literal("model"),
    use: z.enum(["screen", "organize"]),
    model: z.string().trim().min(1).max(256),
    provider: z.string().trim().min(1).max(256).optional(),
  }),
  z.strictObject({ op: z.literal("undo") }),
]);
