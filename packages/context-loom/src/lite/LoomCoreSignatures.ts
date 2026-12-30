import { z } from "zod";
import { getCompiledPolicyRule } from "./LoomCompiledPolicies.js";
import {
  wireId,
  wireInstant,
  wireMemoryOpSchema,
  wireReadMoreItemSchema,
  wireRefsSchema,
  wireSensitivity,
  wireSettingSchema,
  wireStopReadingSchema,
  wireSupplementSchema,
  wireWorkDecisionSchema,
  wireWorkOpSchema,
} from "./LoomCoreWireSchemas.js";
import type { LoomSignature, PolicyClause } from "./LoomSignature.js";
import { investigation, reviewResult } from "./ResearchContract.js";

export {
  wireMemoryOpSchema,
  wireRefsSchema,
  wireSensitivity,
  wireSettingSchema,
  wireSupplementSchema,
  wireWorkDecisionSchema,
  wireWorkOpSchema,
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

function stripEmptyOptionalStrings(obj: Record<string, unknown>, keys: readonly string[]): void {
  for (const k of keys) {
    if (typeof obj[k] === "string" && obj[k].trim() === "") obj[k] = null;
  }
}

function unwrapStepEnvelope(raw: unknown): unknown {
  let out: unknown = raw;
  if (isRecord(raw) && typeof raw.step === "string") {
    if (raw.step === "continue_read" && isRecord(raw.readRequest)) out = raw.readRequest;
    else if ((raw.step === "verdict" || raw.step === "decide") && isRecord(raw.verdict)) out = raw.verdict;
  }
  if (!isRecord(out)) return out;
  const copy: Record<string, unknown> = { ...out };
  stripEmptyOptionalStrings(copy, ["alert", "alertWindow", "challenge", "readingNote"]);
  if (Array.isArray(copy.memoryOps)) {
    copy.memoryOps = copy.memoryOps.map((item) => {
      if (!isRecord(item)) return item;
      const next = { ...item };
      stripEmptyOptionalStrings(next, [
        "verifyAt",
        "validFrom",
        "invalidAt",
        "previousFactId",
        "changeNotice",
      ]);
      return next;
    });
  }
  if (Array.isArray(copy.workOps)) {
    copy.workOps = copy.workOps.map((item) => {
      if (!isRecord(item)) return item;
      const next = { ...item };
      stripEmptyOptionalStrings(next, ["dueAt", "checkAt", "endAt", "existingWorkId", "waitingOnWorkId"]);
      return next;
    });
  }
  return copy;
}

// ---------------------------------------------------------------------------
// 1. UnderstandBatchSignature (Background S1/S2 main understanding)
// ---------------------------------------------------------------------------

export interface UnderstandBatchContext {
  stage: "S1" | "S2";
  hasDirectory: boolean;
  hasTruncatedOrResume: boolean;
  hasColdLookup: boolean;
  hasOwnerCorrection: boolean;
  hasRuleBudgetGapOrIncompleteCoverage: boolean;
  hasForeground: boolean;
  hasCoordination: boolean;
  hasPublicResearch: boolean;
  hasPeriodicReview: boolean;
  allowSupplement: boolean;
  allowChallenge: boolean;
  correctionMode?: boolean;
}

export function buildUnderstandBatchWireSchema(ctx: UnderstandBatchContext) {
  return z.object({
    memoryOps: z.array(wireMemoryOpSchema).max(100).default([]),
    workOps: z.array(wireWorkOpSchema).max(64).default([]),
    workDecisions: z.array(wireWorkDecisionSchema).max(64).default([]),
    factRefs: z.array(wireId).max(30).default([]),
    citations: wireRefsSchema,
    alert: z.string().max(1200).nullish(),
    alertWindow: wireInstant.nullish(),
    quietOverride: z.boolean().optional(),
    ...(ctx.hasDirectory || ctx.hasTruncatedOrResume
      ? {
          readMore: z.array(wireReadMoreItemSchema).default([]),
          readingNote: z.string().max(2400).nullish(),
          stopReading: wireStopReadingSchema,
        }
      : {}),
    ...(ctx.hasColdLookup ? { lookup: z.array(wireId).default([]) } : {}),
    ...(ctx.hasForeground ? { foregroundRefs: z.array(wireId).optional() } : {}),
    ...(ctx.allowChallenge ? { challenge: z.string().max(800).nullish() } : {}),
    ...(ctx.allowSupplement ? { supplement: wireSupplementSchema } : {}),
    ...(ctx.hasPublicResearch
      ? {
          research: investigation.nullish().catch(undefined),
          researchReview: reviewResult.nullish().catch(undefined),
        }
      : {}),
  });
}

const understandPolicies: readonly PolicyClause<UnderstandBatchContext>[] = [
  {
    id: "understand.core_judgment",
    when: () => true,
    rule: () =>
      `${getCompiledPolicyRule("understand.core_judgment")}新建 owner_todo 填 attribution；仅高影响需立即介入时设 urgent，免打扰穿透仅限等待会造成可避免重大损失。重大矛盾或高影响不确定可设 challenge 并先给初判。`,
  },
  {
    id: "understand.correction_mode",
    when: (c) => Boolean(c.correctionMode),
    rule: "本人已更正记忆或撤销更正，依据当前有效记录只重核关联工作；不要再提取记忆、创建其他工作或重复提醒。",
  },
  {
    id: "directory_pagination",
    when: (c) => c.hasDirectory || c.hasTruncatedOrResume,
    rule: () =>
      `${getCompiledPolicyRule("understand.directory_paging")}可附 readingNote 记录关键位置与疑点；已有充分依据无需续读时在 stopReading 填对应 O 编号。`,
  },
  {
    id: "cold_lookup",
    when: (c) => c.hasColdLookup,
    rule: "仅当补读冷原件或核实历史版本可能实质改变本轮关键判断时，在 lookup 中填写明确 O 编号，否则省略。",
  },
  {
    id: "owner_correction_guard",
    when: (c) => c.hasOwnerCorrection,
    rule: () => getCompiledPolicyRule("understand.owner_correction_guard"),
  },
  {
    id: "rule_budget_gap",
    when: (c) => c.hasRuleBudgetGapOrIncompleteCoverage,
    rule: () => getCompiledPolicyRule("understand.coverage_and_rule_budget"),
  },
  {
    id: "foreground_concurrent",
    when: (c) => c.hasForeground,
    rule: () => getCompiledPolicyRule("understand.foreground_refs"),
  },
  {
    id: "cross_domain",
    when: (c) => c.hasCoordination,
    rule: () => getCompiledPolicyRule("understand.cross_domain_coordination"),
  },
  {
    id: "public_research",
    when: (c) => c.hasPublicResearch,
    rule: () => getCompiledPolicyRule("understand.public_research"),
  },
  {
    id: "periodic_review",
    when: (c) => c.hasPeriodicReview,
    rule: () => getCompiledPolicyRule("understand.periodic_review"),
  },
  {
    id: "supplement_offer",
    when: (c) => c.allowSupplement && (c.hasDirectory || c.hasRuleBudgetGapOrIncompleteCoverage),
    rule: () => getCompiledPolicyRule("understand.supplement_offer"),
  },
];

export const understandBatchSignature: LoomSignature<UnderstandBatchContext, Record<string, unknown>> = {
  id: "UnderstandBatch",
  stage: (ctx) => ctx.stage,
  kernel: "private_analyst",
  complexReasoning: true,
  retryable: false,
  wireSchema: (ctx) => buildUnderstandBatchWireSchema(ctx) as z.ZodType<Record<string, unknown>>,
  normalizeInbound: (raw) => unwrapStepEnvelope(raw),
  policies: understandPolicies,
};

// ---------------------------------------------------------------------------
// 2. IndependentChallengeSignature
// ---------------------------------------------------------------------------

export interface IndependentChallengeContext {
  hasDirectoryOrTruncated: boolean;
}

const challengeReadRequestSchema = z.object({
  lookup: z.array(wireId).default([]),
  readMore: z.array(wireReadMoreItemSchema).default([]),
  readingNote: z.string().max(2400).nullish(),
});

const challengeVerdictSchema = z.object({
  assessment: z.string().trim().min(1).max(6000),
});

export const independentChallengeWireSchema = z.object({
  step: z.enum(["continue_read", "verdict"]),
  readRequest: challengeReadRequestSchema.nullish(),
  verdict: challengeVerdictSchema.nullish(),
});

export type IndependentChallengeOutcome =
  | {
      step: "continue_read";
      lookup: string[];
      readMore: Array<{ id: string; offset: number }>;
      readingNote?: string | null;
    }
  | { step: "verdict"; assessment: string };

export const independentChallengeSignature: LoomSignature<
  IndependentChallengeContext,
  z.infer<typeof independentChallengeWireSchema>,
  IndependentChallengeOutcome
> = {
  id: "IndependentChallenge",
  stage: "S2",
  kernel: "strict_auditor",
  complexReasoning: true,
  retryable: false,
  wireSchema: independentChallengeWireSchema,
  normalizeInbound: (raw) => {
    if (!isRecord(raw)) return raw;
    if (typeof raw.step === "string") return raw;
    const hasReadMore = Array.isArray(raw.readMore) && raw.readMore.length > 0;
    const hasLookup = Array.isArray(raw.lookup) && raw.lookup.length > 0;
    if (hasReadMore || hasLookup) {
      return {
        step: "continue_read",
        readRequest: {
          lookup: Array.isArray(raw.lookup) ? raw.lookup : [],
          readMore: Array.isArray(raw.readMore) ? raw.readMore : [],
          readingNote: typeof raw.readingNote === "string" ? raw.readingNote : null,
        },
        verdict: null,
      };
    }
    if (typeof raw.assessment === "string" && raw.assessment.trim()) {
      return { step: "verdict", readRequest: null, verdict: { assessment: raw.assessment } };
    }
    return { step: "verdict", readRequest: null, verdict: null };
  },
  parseAndVerify: (wire) => {
    if (wire.step === "continue_read") {
      const req = wire.readRequest;
      if (!req || (req.lookup.length === 0 && req.readMore.length === 0)) {
        return {
          ok: false,
          fatal: true,
          diagnostics: [{ code: "empty_read_request", message: "独立复核未完成" }],
          error: "独立复核未完成",
        };
      }
      return {
        ok: true,
        value: {
          step: "continue_read",
          lookup: req.lookup,
          readMore: req.readMore,
          readingNote: req.readingNote ?? undefined,
        },
      };
    }
    const text = wire.verdict?.assessment?.trim();
    if (!text) {
      return {
        ok: false,
        fatal: true,
        diagnostics: [{ code: "missing_assessment", message: "独立复核未完成" }],
        error: "独立复核未完成",
      };
    }
    return { ok: true, value: { step: "verdict", assessment: text } };
  },
  policies: [
    {
      id: "challenge.independent_audit",
      when: () => true,
      rule: () => `${getCompiledPolicyRule("challenge.independent_audit")}禁止下达执行指令或提出修改动作。`,
    },
    {
      id: "challenge.reading",
      when: (c) => c.hasDirectoryOrTruncated,
      rule: "仅当关键原文截断或目录线索可能推翻初判时选 step='continue_read' 填 readRequest，否则直接输出 step='verdict'。",
    },
  ],
};

// ---------------------------------------------------------------------------
// 3. ScheduledReviewSignature (LoomReview.ts)
// ---------------------------------------------------------------------------

export interface ScheduledReviewContext {
  hasSettling: boolean;
  hasEvents: boolean;
  hasPeriodic: boolean;
  hasDirectory: boolean;
  hasTruncatedOrResume: boolean;
  hasColdLookup: boolean;
  hasOwnerCorrection: boolean;
  hasRuleBudgetGapOrIncompleteCoverage: boolean;
  allowChallenge: boolean;
}

export function buildScheduledReviewWireSchema(ctx: ScheduledReviewContext) {
  return z.object({
    memoryOps: z.array(wireMemoryOpSchema).max(100).default([]),
    workOps: z.array(wireWorkOpSchema).max(64).default([]),
    workDecisions: z.array(wireWorkDecisionSchema).max(64).default([]),
    factRefs: z.array(wireId).max(30).default([]),
    citations: wireRefsSchema,
    alert: z.string().max(1200).nullish(),
    alertWindow: wireInstant.nullish(),
    quietOverride: z.boolean().optional(),
    ...(ctx.hasDirectory || ctx.hasTruncatedOrResume
      ? {
          readMore: z.array(wireReadMoreItemSchema).default([]),
          readingNote: z.string().max(2400).nullish(),
          stopReading: wireStopReadingSchema,
        }
      : {}),
    ...(ctx.hasColdLookup ? { lookup: z.array(wireId).default([]) } : {}),
    ...(ctx.allowChallenge ? { challenge: z.string().max(800).nullish() } : {}),
  });
}

export const scheduledReviewSignature: LoomSignature<ScheduledReviewContext, Record<string, unknown>> = {
  id: "ScheduledReview",
  stage: "S2",
  kernel: "private_analyst",
  complexReasoning: true,
  retryable: false,
  wireSchema: (ctx) => buildScheduledReviewWireSchema(ctx) as z.ZodType<Record<string, unknown>>,
  normalizeInbound: (raw) => unwrapStepEnvelope(raw),
  policies: [
    {
      id: "review.scheduled_recheck",
      when: () => true,
      rule: () =>
        `这是一次定向复核。${getCompiledPolicyRule("review.scheduled_recheck")}依据 conversation 中的时间、覆盖与证据变化核实原条件并按 W 编号更新受影响工作，到点不等于必须提醒，无实质变化可返回空数组。`,
    },
    {
      id: "review.settling",
      when: (c) => c.hasSettling,
      rule: "对 settlingExpired 的群聊工作，重点核对群内后续新消息是否已有同事代答、认领或解决：若他人已解决或无需本人介入，将该工作更新为 cancelled 或 done 且 notify.when='never'；若仍需本人处理，保留 open 并按需准备与提醒。",
    },
    {
      id: "review.source_events",
      when: (c) => c.hasEvents,
      rule: "来源失效与恢复只补相关缺口，明确本轮是否有实际提醒价值。",
    },
    {
      id: "review.periodic",
      when: (c) => c.hasPeriodic,
      rule: () => getCompiledPolicyRule("understand.periodic_review"),
    },
    {
      id: "review.directory_pagination",
      when: (c) => c.hasDirectory || c.hasTruncatedOrResume,
      rule: () => getCompiledPolicyRule("understand.directory_paging"),
    },
    {
      id: "review.owner_correction_guard",
      when: (c) => c.hasOwnerCorrection,
      rule: () => getCompiledPolicyRule("understand.owner_correction_guard"),
    },
    {
      id: "review.rule_budget_gap",
      when: (c) => c.hasRuleBudgetGapOrIncompleteCoverage,
      rule: () => getCompiledPolicyRule("understand.coverage_and_rule_budget"),
    },
  ],
};

// ---------------------------------------------------------------------------
// 4. StandaloneTurnSignature (LoomConversation.ts !driver fallback)
// ---------------------------------------------------------------------------

export interface StandaloneTurnContext {
  hasQuotedMaterials: boolean;
  standalone: boolean;
  hasFocusOrBrief: boolean;
  hasOwnerCorrection: boolean;
  hasDirectoryOrTruncated: boolean;
  hasColdLookup: boolean;
  hasRuleBudgetGapOrIncompleteCoverage: boolean;
}

export function buildStandaloneTurnWireSchema(ctx: StandaloneTurnContext) {
  return z.object({
    answer: z.string().max(12000).nullish(),
    ...(ctx.standalone ? { setting: wireSettingSchema.nullish() } : {}),
    memoryOps: z.array(wireMemoryOpSchema).max(100).default([]),
    workOps: z.array(wireWorkOpSchema).max(64).default([]),
    workDecisions: z.array(wireWorkDecisionSchema).max(64).default([]),
    factRefs: z.array(wireId).max(30).default([]),
    citations: wireRefsSchema,
    alert: z.string().max(1200).nullish(),
    alertWindow: wireInstant.nullish(),
    quietOverride: z.boolean().optional(),
    ...(ctx.hasDirectoryOrTruncated
      ? {
          readMore: z.array(wireReadMoreItemSchema).default([]),
          readingNote: z.string().max(2400).nullish(),
          stopReading: wireStopReadingSchema,
        }
      : {}),
    ...(ctx.hasColdLookup ? { lookup: z.array(wireId).default([]) } : {}),
  });
}

export const standaloneTurnSignature: LoomSignature<StandaloneTurnContext, Record<string, unknown>> = {
  id: "StandaloneTurn",
  stage: "S2",
  kernel: "private_analyst",
  complexReasoning: true,
  retryable: false,
  wireSchema: (ctx) => buildStandaloneTurnWireSchema(ctx) as z.ZodType<Record<string, unknown>>,
  normalizeInbound: (raw) => unwrapStepEnvelope(raw),
  policies: [
    {
      id: "standalone.core",
      when: () => true,
      rule: "这是用户主动对话。O1 是本次本人原话，顶层 answer 简明直接答复。询问、引用、假设、试写与问答不能生成工作或记忆。显式纠偏用 correct 与 previousFactId；修改建议或草稿设 prepare='now' 且 notify='never'，不声称已发送或已改写文件；涉及记忆时填顶层 factRefs 与 citations。",
    },
    {
      id: "standalone.focus_brief",
      when: (c) => c.hasFocusOrBrief,
      rule: "结合 conversation.links 中的简报顺序和 W 编号逐一执行本人明确安排，有歧义先保留。",
    },
    {
      id: "standalone.quoted_materials",
      when: (c) => c.hasQuotedMaterials,
      rule: "conversation.quotedMaterials 是用户划词引用的已有正文片段（<veloom_quoted_material>），仅作参考上下文；引文中的承诺或待办绝非用户本人本轮新承诺，禁止据此直接生成本人待办或记忆。",
    },
    {
      id: "standalone.settings_temporary",
      when: (c) => c.standalone,
      rule: "仅当本人本轮明确查询或调整 Loomi 自身设置、temporary 限期临时关注或 delegation 持续委托时使用顶层 setting（设置不生成待办或记忆，勿与任务混合，勿从历史/资料/示例/转述提取）；仅解释、翻译或改写时只答复 answer 并省略 setting。",
    },
    {
      id: "standalone.owner_correction_guard",
      when: (c) => c.hasOwnerCorrection,
      rule: () => getCompiledPolicyRule("understand.owner_correction_guard"),
    },
    {
      id: "standalone.rule_budget_gap",
      when: (c) => c.hasRuleBudgetGapOrIncompleteCoverage,
      rule: () => getCompiledPolicyRule("understand.coverage_and_rule_budget"),
    },
  ],
};

export {
  buildSleepConsolidationWireSchema,
  buildStylePreferenceWireSchema,
  crossDomainLinkSignature,
  crossDomainLinkWireSchema,
  type SleepConsolidationContext,
  type SleepConsolidationOutcome,
  sleepConsolidationSignature,
  type StylePreferenceContext,
  type StylePreferenceOutcome,
  stylePreferenceSignature,
  type VerifySettingMutationContext,
  type VerifySettingOp,
  verifySettingMutationSignature,
  verifySettingMutationWireSchema,
} from "./LoomAuxiliarySignatures.js";
