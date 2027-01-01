import { z } from "zod";
import {
  DEFAULT_DOMAIN_PRESET,
  DEFAULT_LOCALE,
  type DomainPresetId,
  getCompiledPolicyRule,
  getDomainPreset,
  type LocaleCode,
  type LoomSignature,
  type PolicyClause,
} from "../ldce/Index.js";
import { investigation, reviewResult } from "./ResearchContract.js";

const wireId = z.string().min(1).max(128);
const wireText = z.string().trim().min(1).max(3000);
const wireInstant = z.iso
  .datetime({ offset: true })
  .describe("ISO-8601 datetime with timezone offset, e.g. 2026-08-01T14:00:00Z");
const wireMoment = z
  .union([
    wireInstant,
    z.iso
      .date()
      .describe("ISO-8601 date YYYY-MM-DD")
      .transform((s) => new Date(`${s}T09:00:00`).toISOString()),
  ])
  .nullish();
const wireEffective = z
  .union([
    wireInstant,
    z.iso
      .date()
      .describe("ISO-8601 date YYYY-MM-DD")
      .transform((s) => new Date(`${s}T00:00:00`).toISOString()),
  ])
  .nullish();
const wireDueMoment = z.union([wireInstant, z.iso.date().describe("ISO-8601 date YYYY-MM-DD")]).nullish();

const OPTIONAL_DATETIME_KEYS = new Set([
  "verifyAt",
  "validFrom",
  "invalidAt",
  "dueAt",
  "checkAt",
  "endAt",
  "at",
  "alertWindow",
]);

function normalizeEmptyOptionalDatetimes(raw: unknown): unknown {
  if (Array.isArray(raw)) return raw.map(normalizeEmptyOptionalDatetimes);
  if (!isRecord(raw)) return raw;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (OPTIONAL_DATETIME_KEYS.has(k) && typeof v === "string" && v.trim() === "") {
      out[k] = null;
    } else {
      out[k] = normalizeEmptyOptionalDatetimes(v);
    }
  }
  return out;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

export const proactiveCitationWireSchema = z.object({
  originalId: wireId,
  quote: z.string().max(1000).nullish(),
});

export const proactiveMemoryOpWireSchema = z.object({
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
  citations: z.array(proactiveCitationWireSchema).max(24).default([]),
});

export const proactiveAttributionSchema = z.enum([
  "direct_request",
  "owner_commitment",
  "role_or_project_mandate",
  "deadline_or_impact_risk",
  "info_only",
]);

export type ProactiveAttribution = z.infer<typeof proactiveAttributionSchema>;

export const proactiveWorkOpWireSchema = z.object({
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
  citations: z.array(proactiveCitationWireSchema).max(24).default([]),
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
  attribution: proactiveAttributionSchema.nullish(),
  sensitive: z.string().trim().max(300).nullish(),
});

export const proactiveWorkDecisionWireSchema = z.object({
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
    neededFacets: z.array(z.string().trim().min(1).max(64)).max(6).default([]),
  }),
});

export type ProactiveWorkOpWire = z.infer<typeof proactiveWorkOpWireSchema>;
export type ProactiveWorkDecisionWire = z.infer<typeof proactiveWorkDecisionWireSchema>;

// ---------------------------------------------------------------------------
// 1. TriageBatchSignature
// ---------------------------------------------------------------------------

export interface TriageBatchContext {
  stage?: "S1" | "S2";
  hasPrincipalCorrection?: boolean;
  hasCoverageGap?: boolean;
  hasSettlingExpired?: boolean;
  hasPublicResearch?: boolean;
  allowChallenge?: boolean;
  domainPreset?: DomainPresetId;
  locale?: LocaleCode;
}

export function buildTriageBatchWireSchema(ctx: TriageBatchContext) {
  return z.object({
    memoryOps: z.array(proactiveMemoryOpWireSchema).max(100).default([]),
    workOps: z.array(proactiveWorkOpWireSchema).max(64).default([]),
    workDecisions: z.array(proactiveWorkDecisionWireSchema).max(64).default([]),
    factRefs: z.array(wireId).max(30).default([]),
    citations: z.array(proactiveCitationWireSchema).max(24).default([]),
    alert: z.string().max(1200).nullish(),
    alertWindow: wireInstant.nullish(),
    quietOverride: z.boolean().optional(),
    ...(ctx.allowChallenge ? { challenge: z.string().max(800).nullish() } : {}),
    ...(ctx.hasPublicResearch
      ? {
          research: investigation.nullish().catch(undefined),
          researchReview: reviewResult.nullish().catch(undefined),
        }
      : {}),
  });
}

export type TriageBatchWire = z.infer<ReturnType<typeof buildTriageBatchWireSchema>>;

const triageBatchPolicies: readonly PolicyClause<TriageBatchContext>[] = [
  {
    id: "triage.core_judgment",
    when: () => true,
    rule: (_ctx, locale) => {
      const base = getCompiledPolicyRule("understand.core_judgment", locale);
      return locale === "zh-CN"
        ? `${base} 新建待办须标注 attribution；仅高影响需立即介入时设 urgent，免打扰穿透仅限等待会造成可避免重大损失。`
        : `${base} Tag every new owner_todo with attribution; set urgent only when immediate action prevents material impact, and set quietOverride only when delay causes avoidable serious loss.`;
    },
  },
  {
    id: "triage.domain_hints",
    when: (ctx) => Boolean(ctx.domainPreset && ctx.domainPreset !== "neutral"),
    rule: (ctx, locale) => {
      const preset = getDomainPreset(ctx.domainPreset ?? DEFAULT_DOMAIN_PRESET);
      return preset.policyHints[locale].join(" ");
    },
  },
  {
    id: "triage.principal_correction_guard",
    when: (ctx) => Boolean(ctx.hasPrincipalCorrection),
    rule: (_ctx, locale) => getCompiledPolicyRule("understand.owner_correction_guard", locale),
  },
  {
    id: "triage.coverage_gap",
    when: (ctx) => Boolean(ctx.hasCoverageGap),
    rule: (_ctx, locale) => getCompiledPolicyRule("understand.coverage_and_rule_budget", locale),
  },
  {
    id: "triage.settling_recheck",
    when: (ctx) => Boolean(ctx.hasSettlingExpired),
    rule: (_ctx, locale) =>
      locale === "zh-CN"
        ? "对观察窗到期的群聊/告警事项，核对后续消息是否已有同事认领、代答或缓解：若已解决则更新为 cancelled 或 done 且 notify.when='never'；仍需介入再保留 open。"
        : "For settling-expired group or alert-storm items, inspect newer thread updates for peer claims, resolution, or mitigation: if already handled or no longer actionable, mark cancelled/done with notify.when='never'; otherwise keep open.",
  },
  {
    id: "triage.public_research",
    when: (ctx) => Boolean(ctx.hasPublicResearch),
    rule: (_ctx, locale) => getCompiledPolicyRule("understand.public_research", locale),
  },
];

export const triageBatchSignature: LoomSignature<TriageBatchContext, TriageBatchWire> = {
  id: "TriageBatch",
  stage: (ctx) => ctx.stage ?? "S2",
  kernel: "private_analyst",
  complexReasoning: true,
  retryable: false,
  defaultLocale: DEFAULT_LOCALE,
  defaultDomainPreset: DEFAULT_DOMAIN_PRESET,
  wireSchema: (ctx) => buildTriageBatchWireSchema(ctx),
  normalizeInbound: (raw) => normalizeEmptyOptionalDatetimes(raw),
  policies: triageBatchPolicies,
};

// ---------------------------------------------------------------------------
// 2. ResearchPlanSignature
// ---------------------------------------------------------------------------

export interface ResearchPlanContext {
  domainPreset?: DomainPresetId;
  locale?: LocaleCode;
  maxHosts?: number;
}

export const researchPlanWireSchema = z.strictObject({
  shouldResearch: z.boolean(),
  reason: z.string().trim().min(1).max(600),
  request: investigation.nullish(),
});

export type ResearchPlanWire = z.infer<typeof researchPlanWireSchema>;

export const researchPlanSignature: LoomSignature<ResearchPlanContext, ResearchPlanWire> = {
  id: "ResearchPlan",
  stage: "S2",
  kernel: "private_analyst",
  complexReasoning: true,
  retryable: false,
  defaultLocale: DEFAULT_LOCALE,
  wireSchema: researchPlanWireSchema,
  parseAndVerify: (wire) => {
    if (wire.shouldResearch && !wire.request) {
      return {
        ok: false,
        fatal: true,
        diagnostics: [
          {
            code: "missing_research_request",
            path: "request",
            message: "request is required when shouldResearch is true",
          },
        ],
      };
    }
    return { ok: true, value: wire };
  },
  policies: [
    {
      id: "research.plan_boundary",
      when: () => true,
      rule: (_ctx, locale) => getCompiledPolicyRule("understand.public_research", locale),
    },
  ],
};

// ---------------------------------------------------------------------------
// 3. ResearchAuditSignature (Security Gate — retryable: false, z.boolean() only)
// ---------------------------------------------------------------------------

export const researchAuditWireSchema = z.strictObject({
  concreteEvent: z.boolean(),
  externalProofRequired: z.boolean(),
  publicTermsAndHostOnly: z.boolean(),
  noPrivateInference: z.boolean(),
  withinEventAndWindow: z.boolean(),
  stillOpen: z.boolean(),
});

export type ResearchAuditWire = z.infer<typeof researchAuditWireSchema>;

export const researchAuditSignature: LoomSignature<Record<string, never>, ResearchAuditWire, true> = {
  id: "ResearchPrivacyAudit",
  stage: "S2",
  kernel: "strict_auditor",
  complexReasoning: false,
  retryable: false,
  defaultLocale: DEFAULT_LOCALE,
  wireSchema: researchAuditWireSchema,
  normalizeInbound: (raw) => {
    if (isRecord(raw) && Object.keys(raw).length === 0) {
      return {
        concreteEvent: false,
        externalProofRequired: false,
        publicTermsAndHostOnly: false,
        noPrivateInference: false,
        withinEventAndWindow: false,
        stillOpen: false,
      };
    }
    return raw;
  },
  parseAndVerify: (wire) => {
    const approved =
      wire.concreteEvent === true &&
      wire.externalProofRequired === true &&
      wire.publicTermsAndHostOnly === true &&
      wire.noPrivateInference === true &&
      wire.withinEventAndWindow === true &&
      wire.stillOpen === true;
    return approved
      ? { ok: true, value: true }
      : {
          ok: false,
          fatal: true,
          diagnostics: [
            {
              code: "research_audit_rejected",
              message: "Outbound research request failed independent privacy audit",
            },
          ],
        };
  },
  policies: [
    {
      id: "research.privacy_audit",
      when: () => true,
      rule: (_ctx, locale) => getCompiledPolicyRule("research.privacy_audit", locale),
    },
  ],
};

// ---------------------------------------------------------------------------
// 4. DeliverableDraftSignature (1-shot self-healing enabled for grounding quality)
// ---------------------------------------------------------------------------

export interface DeliverableDraftContext {
  facetKinds?: readonly string[];
  domainPreset?: DomainPresetId;
  locale?: LocaleCode;
}

export const deliverableDraftWireSchema = z.object({
  title: wireText,
  summary: wireText,
  advice: z
    .object({
      summary: z.string().trim().min(1).max(2000).optional(),
      steps: z.array(z.string().trim().min(1).max(500)).max(12).optional(),
      unknowns: z.array(z.string().trim().min(1).max(400)).max(12).optional(),
    })
    .optional(),
  artifacts: z
    .array(
      z.object({
        id: wireId.optional(),
        kind: z.string().trim().min(1).max(64),
        title: wireText,
        content: z.string().trim().min(1).max(24000),
      })
    )
    .max(8)
    .optional(),
  replyDrafts: z
    .array(
      z.object({
        id: wireId.optional(),
        subject: z.string().max(400).optional(),
        recipient: z.string().trim().min(1).max(256).optional(),
        bodyText: z.string().trim().min(1).max(8000),
      })
    )
    .max(8)
    .optional(),
  sensitive: z.string().trim().max(400).nullish(),
  citations: z.array(proactiveCitationWireSchema).min(1).max(24),
});

export type DeliverableDraftWire = z.infer<typeof deliverableDraftWireSchema>;

export const deliverableDraftSignature: LoomSignature<DeliverableDraftContext, DeliverableDraftWire> = {
  id: "DeliverableDraft",
  stage: "S2",
  kernel: "private_analyst",
  complexReasoning: true,
  retryable: true,
  defaultLocale: DEFAULT_LOCALE,
  defaultDomainPreset: DEFAULT_DOMAIN_PRESET,
  wireSchema: deliverableDraftWireSchema,
  policies: [
    {
      id: "deliverable.grounding_and_preview",
      when: () => true,
      rule: (_ctx, locale) => getCompiledPolicyRule("prepare.grounding_and_preview", locale),
    },
    {
      id: "deliverable.facet_scope",
      when: (ctx) => Boolean(ctx.facetKinds?.length),
      rule: (ctx, locale) =>
        locale === "zh-CN"
          ? `仅生成本次请求的成果类型：${(ctx.facetKinds ?? []).join(", ")}。`
          : `Produce only the requested deliverable facet kinds: ${(ctx.facetKinds ?? []).join(", ")}.`,
    },
  ],
};

export interface ProactiveSignatureSuite {
  readonly locale: LocaleCode;
  readonly domainPreset: DomainPresetId;
  readonly triageBatch: LoomSignature<TriageBatchContext, TriageBatchWire>;
  readonly researchPlan: LoomSignature<ResearchPlanContext, ResearchPlanWire>;
  readonly researchAudit: LoomSignature<Record<string, never>, ResearchAuditWire, true>;
  readonly deliverableDraft: LoomSignature<DeliverableDraftContext, DeliverableDraftWire>;
}

/**
 * Bind bilingual `en` (default) or `zh-CN` proactive signatures to a specific `DomainPresetId`.
 */
export function createProactiveSignatureSuite(
  options: { locale?: LocaleCode; domainPreset?: DomainPresetId } = {}
): ProactiveSignatureSuite {
  const locale = options.locale ?? DEFAULT_LOCALE;
  const domainPreset = options.domainPreset ?? DEFAULT_DOMAIN_PRESET;
  return {
    locale,
    domainPreset,
    triageBatch: { ...triageBatchSignature, defaultLocale: locale, defaultDomainPreset: domainPreset },
    researchPlan: { ...researchPlanSignature, defaultLocale: locale, defaultDomainPreset: domainPreset },
    researchAudit: { ...researchAuditSignature, defaultLocale: locale },
    deliverableDraft: {
      ...deliverableDraftSignature,
      defaultLocale: locale,
      defaultDomainPreset: domainPreset,
    },
  };
}
