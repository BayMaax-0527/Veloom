import { z } from "zod";
import {
  DEFAULT_DOMAIN_PRESET,
  DEFAULT_LOCALE,
  type DomainPresetId,
  getCompiledPolicyRule,
  type LocaleCode,
  type LoomSignature,
  runSignature,
  type SignatureIO,
} from "../ldce/Index.js";
import {
  type FactRow,
  type Namespace,
  type OriginalRow,
  PRINCIPAL_BASIS_KIND,
  PRINCIPAL_ORIGIN_CLASS,
} from "../storage/MemoryPrimitives.js";
import { type EvidenceScope, isExternalClipOriginal } from "./EvidenceScope.js";

const wireId = z.string().min(1).max(128);
const wireText = z.string().trim().min(1).max(3000);
const wireInstant = z.iso
  .datetime({ offset: true })
  .describe("ISO-8601 datetime with timezone offset, e.g. 2026-08-01T14:00:00Z");

const wireMoment = z
  .union([wireInstant, z.iso.date().transform((s) => new Date(`${s}T09:00:00Z`).toISOString())])
  .nullish();

const wireEffective = z
  .union([wireInstant, z.iso.date().transform((s) => new Date(`${s}T00:00:00Z`).toISOString())])
  .nullish();

export const memoryCitationWireSchema = z.object({
  originalId: wireId,
  quote: z.string().max(1000).nullish(),
});

export const memoryOpWireSchema = z.object({
  op: z.enum(["assert", "supersede", "retract", "add", "update", "correct", "withdraw"]).default("assert"),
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
  citations: z.array(memoryCitationWireSchema).max(24).default([]),
});

export const memoryExtractWireSchema = z.object({
  memoryOps: z.array(memoryOpWireSchema).max(40).default([]),
});

export type MemoryOpWire = z.infer<typeof memoryOpWireSchema>;
export type CanonicalMemoryOpKind = "assert" | "supersede" | "retract" | "correct";

export interface MemoryExtractOutcome {
  memoryOps: MemoryOpWire[];
}

export interface MemoryCandidateKey {
  factId: string;
  topicKey: string;
  supersessionKey: string | null;
  scopeTarget: string;
  hasOwnerCorrection: boolean;
}

export interface MemoryExtractContext {
  namespace: Namespace;
  now: number;
  originals: readonly OriginalRow[];
  facts: readonly FactRow[];
  shownOriginals?: number;
  shownFacts?: number;
  shownText?: ReadonlyArray<readonly string[]>;
  evidenceScope?: EvidenceScope;
  candidateKeys?: readonly MemoryCandidateKey[];
  /** Present when the current turn comes directly from the authoritative principal. */
  principalTurnText?: string;
  locale?: LocaleCode;
  domainPreset?: DomainPresetId;
}

export interface MemoryOpFailure {
  code: string;
  item: MemoryOpWire;
  reason: string;
  expectedPreviousFactId?: string;
  expectedSupersessionKey?: string | null;
  silentOnExhausted?: boolean;
}

export interface RepairMemoryOptions {
  reserve?: number;
  remainingCalls?: () => number;
  candidateKeys?: readonly MemoryCandidateKey[];
  signal?: AbortSignal;
  /** Optional pre-retry live check (e.g. verifying originals/facts did not mutate before repair). */
  verifyLiveState?: () => boolean;
}

export interface RepairMemoryResult {
  memoryOps: MemoryOpWire[];
  repaired: boolean;
  repairedCount: number;
  remainingFailures: MemoryOpFailure[];
  evidenceIssue?: string;
}

export function canonicalizeMemoryOp(op: MemoryOpWire["op"]): CanonicalMemoryOpKind {
  if (op === "add" || op === "assert") return "assert";
  if (op === "update" || op === "supersede") return "supersede";
  if (op === "withdraw" || op === "retract") return "retract";
  return "correct";
}

const overlapSegmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
const DIGIT_RUN_RE = /\d+(?:[.,]\d+)*/g;

function extractSubjectTokens(narrative: string): Set<string> {
  const stripped = narrative.replace(DIGIT_RUN_RE, " ").toLowerCase();
  const tokens = new Set<string>();
  for (const { segment, isWordLike } of overlapSegmenter.segment(stripped)) {
    if (!isWordLike) continue;
    const clean = segment.trim();
    if ([...clean].length >= 2) tokens.add(clean);
  }
  let prevCjk = "";
  for (const ch of stripped) {
    const cp = ch.codePointAt(0) ?? 0;
    const isCjk = cp >= 0x3400 && cp <= 0x9fff;
    if (isCjk) {
      if (prevCjk) tokens.add(prevCjk + ch);
      prevCjk = ch;
    } else {
      prevCjk = "";
    }
  }
  return tokens;
}

export function hasHighNarrativeSubjectOverlap(left: string, right: string): boolean {
  if (left.trim() === right.trim()) return true;
  const a = extractSubjectTokens(left);
  const b = extractSubjectTokens(right);
  const minSize = Math.min(a.size, b.size);
  if (minSize < 2) return false;
  let shared = 0;
  for (const tok of a) {
    if (b.has(tok)) shared += 1;
  }
  return shared >= 2 && shared / minSize >= 0.4;
}

function resolveShownByPrefix<T>(
  rows: readonly T[],
  count: number | undefined,
  prefix: string,
  ref: string
): T | undefined {
  const n = Number(ref.slice(1));
  return prefix + n === ref && Number.isInteger(n) && n >= 1 && n <= (count ?? rows.length)
    ? rows[n - 1]
    : undefined;
}

export function resolveShownOriginal(ctx: MemoryExtractContext, ref: string): OriginalRow | undefined {
  if (ctx.evidenceScope && !ctx.evidenceScope.hasOriginal(ref)) return undefined;
  return resolveShownByPrefix(ctx.originals, ctx.shownOriginals, "O", ref);
}

export function resolveShownFact(ctx: MemoryExtractContext, ref: string): FactRow | undefined {
  if (ctx.evidenceScope && !ctx.evidenceScope.hasFact(ref)) return undefined;
  return resolveShownByPrefix(ctx.facts, ctx.shownFacts, "F", ref);
}

export function isCurrentPrincipalUtterance(ctx: MemoryExtractContext, o: OriginalRow): boolean {
  return (
    Boolean(ctx.principalTurnText) &&
    ctx.originals[0] === o &&
    o.active === 1 &&
    o.origin_class === PRINCIPAL_ORIGIN_CLASS &&
    !isExternalClipOriginal(o) &&
    o.raw_text === ctx.principalTurnText
  );
}

function isShownQuote(ctx: MemoryExtractContext, o: OriginalRow, quote: string, ref?: string): boolean {
  if (ctx.evidenceScope && ref) {
    return ctx.evidenceScope.isQuoteInShownOriginal(ref, o, quote);
  }
  const idx = ctx.originals.indexOf(o);
  const shownTexts = idx >= 0 ? ctx.shownText?.[idx] : undefined;
  if (shownTexts?.some((text) => text.includes(quote))) return true;
  return o.title.includes(quote) || (o.raw_text.includes(quote) && !shownTexts);
}

function isLocatableQuote(ctx: MemoryExtractContext, o: OriginalRow, quote: string): boolean {
  if ([...quote].length < 2) return false;
  const idx = ctx.originals.indexOf(o);
  const candidates = [o.title, o.raw_text, ...(idx >= 0 ? (ctx.shownText?.[idx] ?? []) : [])];
  return candidates.some((text) => text.includes(quote) && text.indexOf(quote) === text.lastIndexOf(quote));
}

function factCitationRefs(fact: Pick<FactRow, "citations_json">): Array<{ originalId?: string }> {
  try {
    const parsed = JSON.parse(fact.citations_json);
    return Array.isArray(parsed) ? (parsed as Array<{ originalId?: string }>) : [];
  } catch {
    return [];
  }
}

/**
 * Deterministic verbatim quote & provenance verification for a single `memoryOp`.
 */
export function validateMemoryOpEvidence(ctx: MemoryExtractContext, op: MemoryOpWire): string | undefined {
  const zh = (ctx.locale ?? DEFAULT_LOCALE) === "zh-CN";
  const canonical = canonicalizeMemoryOp(op.op);
  const prev = op.previousFactId ? resolveShownFact(ctx, op.previousFactId) : undefined;
  if (canonical === "retract" && !op.previousFactId) {
    return zh
      ? "撤回记忆（retract/withdraw）必须提供已展示的 previousFactId"
      : "Retract/withdraw memory op requires an active shown previousFactId";
  }
  if (op.previousFactId && !prev) {
    return zh ? "未展示该记忆" : `Referenced previous fact ${op.previousFactId} was not shown in this turn`;
  }
  if (
    prev &&
    ((op.scopeTarget && op.scopeTarget !== prev.scope_target) ||
      (prev.supersession_key && op.supersessionKey && op.supersessionKey !== prev.supersession_key))
  ) {
    return zh
      ? "变更的适用对象或维度与原记录不同"
      : "Target scope or supersessionKey does not match the referenced previous fact";
  }

  let hasPrincipalUtterance = false;
  let hasNewLocatableEvidence = false;

  const requiresVerbatimQuote = op.basisKind !== PRINCIPAL_BASIS_KIND && canonical !== "retract";
  for (const r of op.citations) {
    const o = resolveShownOriginal(ctx, r.originalId);
    if (!o) {
      return zh ? "未展示该原件" : `Referenced original ${r.originalId} was not shown in this turn`;
    }
    const quote = r.quote?.trim();
    if (requiresVerbatimQuote && !quote) {
      return zh
        ? `引用原件 ${r.originalId} 必须附带非空逐字引文`
        : `Citation for ${r.originalId} requires a non-empty verbatim quote`;
    }
    if (r.quote != null && (!quote || !isShownQuote(ctx, o, quote, r.originalId))) {
      return zh ? "引文与原件不符" : `Verbatim quote does not match displayed original ${r.originalId}`;
    }
    if (isCurrentPrincipalUtterance(ctx, o)) hasPrincipalUtterance = true;
    if (
      prev &&
      o.active === 1 &&
      o.observed_at > prev.created_at &&
      o.observed_at <= ctx.now &&
      !factCitationRefs(prev).some((item) => item.originalId === o.original_id) &&
      quote &&
      isLocatableQuote(ctx, o, quote)
    ) {
      hasNewLocatableEvidence = true;
    }
  }

  if (
    !hasPrincipalUtterance &&
    prev?.basis_kind === PRINCIPAL_BASIS_KIND &&
    !hasNewLocatableEvidence &&
    op.changeNotice &&
    op.basisKind !== "inferred" &&
    op.factKind !== "hypothesis" &&
    prev.fact_kind !== "preference" &&
    prev.fact_kind !== "decision"
  ) {
    return zh
      ? "变更本人记录需要本次展示的有效新原件和逐字引文"
      : "Superseding a principal-locked fact requires a newly observed active original and a unique verbatim quote";
  }
  return undefined;
}

function validatePrincipalCorrectionLock(
  ctx: MemoryExtractContext,
  op: MemoryOpWire,
  candidateKeys: readonly MemoryCandidateKey[] | undefined
): Omit<MemoryOpFailure, "item"> | undefined {
  const canonical = canonicalizeMemoryOp(op.op);
  if (
    ctx.principalTurnText ||
    !candidateKeys?.length ||
    canonical === "retract" ||
    op.basisKind === "inferred" ||
    op.factKind === "hypothesis"
  ) {
    return undefined;
  }
  const zh = (ctx.locale ?? DEFAULT_LOCALE) === "zh-CN";
  const itemScope = op.scopeTarget || "*";
  for (const ck of candidateKeys) {
    if (!ck.hasOwnerCorrection || (ck.scopeTarget || "*") !== itemScope) continue;
    const ckFact = resolveShownFact(ctx, ck.factId);
    if (!ckFact || ckFact.fact_kind === "preference" || ckFact.fact_kind === "decision") continue;
    const matches =
      op.previousFactId === ck.factId ||
      Boolean(ck.supersessionKey && op.supersessionKey && op.supersessionKey === ck.supersessionKey) ||
      (op.topicKey === ck.topicKey && hasHighNarrativeSubjectOverlap(op.narrative, ckFact.narrative));
    if (!matches) continue;

    if (!op.previousFactId || op.previousFactId !== ck.factId) {
      return {
        code: "missing_principal_correction_prev_id",
        reason: zh
          ? `更新本人纠正记录必须填写 previousFactId=${ck.factId}${ck.supersessionKey ? ` 并复用 supersessionKey=${ck.supersessionKey}` : ""}，且提供 changeNotice 与本轮新原件逐字引文`
          : `Updating principal-corrected fact requires previousFactId=${ck.factId}${ck.supersessionKey ? ` and supersessionKey=${ck.supersessionKey}` : ""} plus changeNotice and a verbatim quote from a new original`,
        expectedPreviousFactId: ck.factId,
        expectedSupersessionKey: ck.supersessionKey,
        silentOnExhausted: true,
      };
    }
    if (!op.changeNotice) {
      return {
        code: "missing_principal_correction_notice",
        reason: zh
          ? `更新本人纠正记录 ${ck.factId} 必须提供 changeNotice 与新原件逐字引文`
          : `Updating principal-corrected fact ${ck.factId} requires changeNotice and a verbatim quote from a new original`,
        expectedPreviousFactId: ck.factId,
        expectedSupersessionKey: ck.supersessionKey,
        silentOnExhausted: true,
      };
    }
  }
  return undefined;
}

/**
 * Budget-guarded 1-shot verbatim-quote & provenance self-healing for extracted `memoryOps`.
 * Isolates unfixed bad ops without discarding valid sibling ops, and spends 0 calls when
 * `(remainingCalls?.() ?? Infinity) <= (reserve ?? 0)`.
 */
export async function repairMemoryAssertions(
  ctx: MemoryExtractContext,
  ops: readonly MemoryOpWire[],
  requestRepair: (extra: { instruction: string; failures: unknown[] }) => Promise<MemoryExtractOutcome>,
  opts: RepairMemoryOptions = {}
): Promise<RepairMemoryResult> {
  const zh = (ctx.locale ?? DEFAULT_LOCALE) === "zh-CN";
  const candidateKeys = opts.candidateKeys ?? ctx.candidateKeys;
  const failures: MemoryOpFailure[] = [];
  const surviving: MemoryOpWire[] = [];

  for (const item of ops) {
    const baseErr = validateMemoryOpEvidence(ctx, item);
    if (baseErr) {
      failures.push({ code: "memory_evidence_error", item, reason: baseErr });
      continue;
    }
    if (!item.citations.length) {
      failures.push({
        code: "missing_memory_citations",
        item,
        reason: zh ? "缺少记忆原件" : "Memory op requires at least one verified original citation",
      });
      continue;
    }
    const lockErr = validatePrincipalCorrectionLock(ctx, item, candidateKeys);
    if (lockErr) {
      failures.push({ item, ...lockErr });
      continue;
    }
    surviving.push(item);
  }

  if (failures.length === 0) {
    return {
      memoryOps: surviving,
      repaired: false,
      repairedCount: 0,
      remainingFailures: [],
    };
  }

  const remaining = [...failures];
  let repaired = false;
  let repairedCount = 0;

  if ((opts.remainingCalls?.() ?? Infinity) > (opts.reserve ?? 0)) {
    if (opts.verifyLiveState && !opts.verifyLiveState()) {
      throw new Error(
        zh ? "核对引文时材料或授权已变化" : "Materials or authorization changed while verifying citations"
      );
    }

    const instruction = zh
      ? "只定向修正以下未通过核验的 memoryOps：按已展示原件逐字引用，适用对象、维度和 previousFactId 须一致，变更本人纠正须附 changeNotice 与可唯一定位新依据；证据不足则放弃该项。仅返回修正后的 memoryOps。"
      : "Fix ONLY the failed memoryOps below: cite verbatim substrings from displayed O identifiers, preserve matching scopeTarget/supersessionKey/previousFactId, and include changeNotice + unique verbatim quote when updating principal corrections. Drop any item lacking verifiable evidence and return only repaired memoryOps.";

    try {
      const retry = await requestRepair({
        instruction,
        failures: failures.map(({ code, item, reason, expectedPreviousFactId, expectedSupersessionKey }) => ({
          code,
          item,
          reason,
          ...(expectedPreviousFactId ? { expectedPreviousFactId } : {}),
          ...(expectedSupersessionKey !== undefined ? { expectedSupersessionKey } : {}),
        })),
      });
      repaired = true;

      for (const item of retry.memoryOps) {
        const idx = remaining.findIndex(
          (f) =>
            (f.item.previousFactId === item.previousFactId ||
              (f.expectedPreviousFactId != null && f.expectedPreviousFactId === item.previousFactId)) &&
            f.item.factKind === item.factKind &&
            f.item.topicKey === item.topicKey &&
            canonicalizeMemoryOp(f.item.op) === canonicalizeMemoryOp(item.op) &&
            f.item.scopeTarget === item.scopeTarget &&
            (f.item.supersessionKey === item.supersessionKey ||
              (f.expectedSupersessionKey != null && f.expectedSupersessionKey === item.supersessionKey))
        );
        if (
          idx >= 0 &&
          item.citations.length > 0 &&
          item.citations.some((r) => r.quote?.trim()) &&
          !validateMemoryOpEvidence(ctx, item) &&
          !validatePrincipalCorrectionLock(ctx, item, candidateKeys)
        ) {
          surviving.push(item);
          remaining.splice(idx, 1);
          repairedCount += 1;
        }
      }
    } catch {
      opts.signal?.throwIfAborted();
    }
  }

  const nonSilentRemaining = remaining.some((f) => !f.silentOnExhausted);
  return {
    memoryOps: surviving,
    repaired,
    repairedCount,
    remainingFailures: remaining,
    ...(nonSilentRemaining
      ? {
          evidenceIssue: zh
            ? "部分记忆的引文或适用范围未通过核对，已保留原件和原记录"
            : "Some memory assertions failed verbatim citation or scope verification and were isolated",
        }
      : {}),
  };
}

/**
 * Standalone LDCE declarative signature for extracting bi-temporal evidence-grounded facts
 * (`assert`, `supersede`, `retract`) without requiring `@loomer/core/proactive`.
 *
 * Supports bilingual `en` (OSS default) + `zh-CN` policies and all 5 `DomainPreset` framings.
 */
export const memoryExtractSignature: LoomSignature<
  MemoryExtractContext,
  z.infer<typeof memoryExtractWireSchema>,
  MemoryExtractOutcome
> = {
  id: "MemoryExtract",
  stage: "S2",
  kernel: "private_analyst",
  complexReasoning: true,
  retryable: true,
  defaultLocale: DEFAULT_LOCALE,
  defaultDomainPreset: DEFAULT_DOMAIN_PRESET,
  wireSchema: memoryExtractWireSchema,
  parseAndVerify: (wire) => ({
    ok: true,
    value: { memoryOps: wire.memoryOps },
  }),
  policies: [
    {
      id: "memory.extract_core",
      when: () => true,
      rule: (_ctx, locale) =>
        locale === "zh-CN"
          ? "从本次展示的原件（O1..On）中独立提取值得长期沉淀的双时态事实（constraint/decision/preference/event/hypothesis）。每条 memoryOp 必须引用至少一个已展示 O 编号并附带可逐字核对的 quote；不要编造未展示编号、时间或承诺。"
          : "Independently extract durable bi-temporal facts (constraint, decision, preference, event, hypothesis) from the displayed originals (O1..On). Every memoryOp MUST cite at least one displayed O identifier with a verbatim substring quote; never fabricate unseen IDs, timestamps, or claims.",
    },
    {
      id: "memory.candidate_keys_and_principal_lock",
      when: (ctx) => Boolean(ctx.candidateKeys && ctx.candidateKeys.length > 0),
      rule: (_ctx, locale) => getCompiledPolicyRule("understand.owner_correction_guard", locale),
    },
    {
      id: "memory.bitemporal_supersession",
      when: (ctx) => ctx.facts.length > 0,
      rule: (_ctx, locale) =>
        locale === "zh-CN"
          ? "当新原件更新、推翻或撤回已有记忆（F1..Fm）时，使用 op='supersede'（或 'retract'）并填写 previousFactId 与一致的 supersessionKey/scopeTarget，标注生效时间 validFrom；不同时间窗的独立政策拆分为多条事实。"
          : "When a new original updates, supersedes, or retracts an existing fact (F1..Fm), emit op='supersede' (or 'retract') with previousFactId, matching supersessionKey/scopeTarget, and validFrom. Split distinct effective time windows into separate facts.",
    },
  ],
};

export interface ExtractMemoryWithRepairResult {
  memoryOps: MemoryOpWire[];
  rationale?: string;
  repaired: boolean;
  attempts: number;
  remainingFailures: MemoryOpFailure[];
  evidenceIssue?: string;
  requestHash: string;
  schemaDigest: string;
  activePolicyIds: string[];
}

/**
 * Execute `memoryExtractSignature` end-to-end with automatic verbatim-quote verification
 * and budget-guarded 1-shot `repairMemoryAssertions` self-healing.
 */
export async function extractMemoryFacts(
  io: SignatureIO,
  ctx: MemoryExtractContext,
  inputBody: unknown,
  options?: RepairMemoryOptions
): Promise<ExtractMemoryWithRepairResult> {
  const locale = ctx.locale ?? io.locale ?? DEFAULT_LOCALE;
  const domainPreset = ctx.domainPreset ?? io.domainPreset ?? DEFAULT_DOMAIN_PRESET;
  const reserve = options?.reserve ?? 0;

  let totalInferCalls = 0;
  const trackedIo: SignatureIO = {
    ...io,
    infer: async (req) => {
      totalInferCalls += 1;
      return io.infer(req);
    },
  };

  const first = await runSignature(trackedIo, memoryExtractSignature, ctx, inputBody, {
    locale,
    domainPreset,
    reserve,
  });

  const singleShotRepairSignature: LoomSignature<
    MemoryExtractContext,
    z.infer<typeof memoryExtractWireSchema>,
    MemoryExtractOutcome
  > = {
    ...memoryExtractSignature,
    retryable: false,
  };

  const repairRes = await repairMemoryAssertions(
    ctx,
    first.value.memoryOps,
    async (repairExtra) => {
      const retryRun = await runSignature(
        trackedIo,
        singleShotRepairSignature,
        ctx,
        {
          ...(typeof inputBody === "object" && inputBody !== null
            ? (inputBody as Record<string, unknown>)
            : { context: inputBody }),
          repair: repairExtra,
        },
        {
          locale,
          domainPreset,
          reserve,
        }
      );
      return retryRun.value;
    },
    {
      ...options,
      remainingCalls: options?.remainingCalls ?? io.remainingCalls,
      signal: options?.signal ?? io.signal,
    }
  );

  return {
    memoryOps: repairRes.memoryOps,
    ...(first.rationale !== undefined ? { rationale: first.rationale } : {}),
    repaired: first.repaired || repairRes.repaired,
    attempts: totalInferCalls,
    remainingFailures: repairRes.remainingFailures,
    ...(repairRes.evidenceIssue ? { evidenceIssue: repairRes.evidenceIssue } : {}),
    requestHash: first.requestHash,
    schemaDigest: first.schemaDigest,
    activePolicyIds: first.activePolicyIds,
  };
}
