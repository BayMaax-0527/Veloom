import { randomUUID } from "node:crypto";
import { check, key } from "../core/Contracts.js";
import type { Context, collectRefs, Outcome } from "./LoomDecisions.js";
import { type LoomLiteDb, nextFactReview } from "./LoomLiteDb.js";
import { type Fact, getWork, type Original, original, permitted, refsOf } from "./LoomWork.js";
import { validateWaitingLink } from "./LoomWorkWaiting.js";

type Memory = Outcome["memoryOps"][number];
const time = (s?: string | null) => (s == null ? undefined : Date.parse(s));
const overlapSegmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
const DIGIT_RUN_RE = /\d+(?:[.,]\d+)*/g;

function shown<T>(rows: T[], count: number | undefined, prefix: string, ref: string) {
  const n = Number(ref.slice(1));
  return prefix + n === ref && Number.isInteger(n) && n <= (count ?? rows.length) ? rows[n - 1] : undefined;
}

function isExternalClipOriginal(o: Pick<Original, "metadata_json">): boolean {
  if (!o.metadata_json || o.metadata_json === "{}") return false;
  try {
    return (JSON.parse(o.metadata_json) as { captureRole?: unknown })?.captureRole === "external_clip";
  } catch {
    return false;
  }
}

function currentOwner(ctx: Context, o: Original) {
  return (
    !!ctx.user &&
    ctx.os[0] === o &&
    o.active &&
    o.origin_class === "owner" &&
    !isExternalClipOriginal(o) &&
    o.raw_text === ctx.user
  );
}

function shownQuote(ctx: Context, o: Original, quote: string, ref?: string) {
  if (ctx.evidenceScope && ref) {
    return ctx.evidenceScope.isQuoteInShownOriginal(ref, o, quote);
  }
  const shownTexts = ctx.shownText?.[ctx.os.indexOf(o)];
  if (shownTexts?.some((text) => text.includes(quote))) return true;
  return o.title.includes(quote) || (o.raw_text.includes(quote) && !shownTexts);
}

// A lone symbol or an ambiguous substring cannot locate the passage that
// changes a user correction. The model must judge the passage's significance.
function locatable(ctx: Context, o: Original, quote: string) {
  if ([...quote].length < 2) return false;
  const candidates = [o.title, o.raw_text, ...(ctx.shownText?.[ctx.os.indexOf(o)] ?? [])];
  return candidates.some((text) => text.includes(quote) && text.indexOf(quote) === text.lastIndexOf(quote));
}

function extractSubjectTokens(narrative: string): Set<string> {
  const stripped = narrative.replace(DIGIT_RUN_RE, " ").toLowerCase();
  const tokens = new Set<string>();
  for (const { segment, isWordLike } of overlapSegmenter.segment(stripped)) {
    if (!isWordLike) continue;
    const clean = segment.trim();
    const chars = [...clean];
    if (chars.length >= 2) tokens.add(clean);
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

// Verify identity, chronology and literal provenance. Authority and the meaning of
// a change are judgments for the model, never inferred from the wording here.
function evidenceError(ctx: Context, f: Memory) {
  if ((f.op === "withdraw" || (f.op as string) === "retract") && !f.previousFactId) {
    return "撤回记忆需要指定原记忆编号";
  }
  const prev = f.previousFactId
    ? !ctx.evidenceScope || ctx.evidenceScope.hasFact(f.previousFactId)
      ? shown(ctx.facts, ctx.shownFacts, "F", f.previousFactId)
      : undefined
    : undefined;
  if (f.previousFactId && !prev) return "未展示该记忆";
  if ((f.op === "withdraw" || (f.op as string) === "retract") && prev && prev.recorded_until != null) {
    return "待撤回的记忆版本无效";
  }
  if (
    prev &&
    ((f.scopeTarget && f.scopeTarget !== prev.scope_target) ||
      (prev.supersession_key && f.supersessionKey && f.supersessionKey !== prev.supersession_key))
  )
    return "变更的适用对象或维度与原记录不同";
  let owner = false,
    newEvidence = false;
  for (const r of f.citations) {
    const o =
      !ctx.evidenceScope || ctx.evidenceScope.hasOriginal(r.originalId)
        ? shown(ctx.os, ctx.shownOriginals, "O", r.originalId)
        : undefined;
    if (!o) return "未展示该原件";
    const isOwnerOrig = currentOwner(ctx, o);
    const quote = r.quote?.trim();
    if (r.quote != null && (!quote || !shownQuote(ctx, o, quote, r.originalId))) return "引文与原件不符";
    if (isOwnerOrig) owner = true;
    if (
      prev &&
      o.active &&
      o.observed_at > prev.created_at &&
      o.observed_at <= ctx.now &&
      !refsOf(prev).some((item) => item.originalId === o.original_id) &&
      quote &&
      locatable(ctx, o, quote)
    )
      newEvidence = true;
  }
  if (
    !owner &&
    prev?.basis_kind === "owner" &&
    !newEvidence &&
    f.changeNotice &&
    f.basisKind !== "inferred" &&
    f.factKind !== "hypothesis" &&
    prev.fact_kind !== "preference" &&
    prev.fact_kind !== "decision"
  )
    return "变更本人记录需要本次展示的有效新原件和逐字引文";
}

export interface RepairCandidateKey {
  factId: string;
  topicKey: string;
  supersessionKey: string | null;
  scopeTarget: string;
  hasOwnerCorrection: boolean;
}

export interface RepairBatchOptions {
  reserve?: number;
  remainingCalls?: () => number;
  candidateKeys?: readonly RepairCandidateKey[];
  signal?: AbortSignal;
}

type WorkOp = Outcome["workOps"][number];
type WorkDecision = Outcome["workDecisions"][number];

interface MemoryFailure {
  kind: "memory";
  code: string;
  item: Memory;
  reason: string;
  expectedPreviousFactId?: string;
  expectedSupersessionKey?: string | null;
  silentOnExhausted?: boolean;
}

interface WorkFailure {
  kind: "work";
  code: string;
  origIndex: number;
  item: WorkOp;
  reason: string;
}

interface DecisionFailure {
  kind: "workDecision";
  code: string;
  item: WorkDecision;
  reason: string;
}

function shownOrig(ctx: Context, ref: string): Original | undefined {
  return !ctx.evidenceScope || ctx.evidenceScope.hasOriginal(ref)
    ? shown(ctx.os, ctx.shownOriginals, "O", ref)
    : undefined;
}
function shownFact(ctx: Context, ref: string): Fact | undefined {
  return !ctx.evidenceScope || ctx.evidenceScope.hasFact(ref)
    ? shown(ctx.facts, ctx.shownFacts, "F", ref)
    : undefined;
}
function shownWork(ctx: Context, ref: string) {
  return !ctx.evidenceScope || ctx.evidenceScope.hasWork(ref)
    ? shown(ctx.works, ctx.shownWorks, "W", ref)
    : undefined;
}

function ownerCorrectionError(
  ctx: Context,
  f: Memory,
  candidateKeys: readonly RepairCandidateKey[] | undefined
): Omit<MemoryFailure, "kind" | "item"> | undefined {
  if (
    ctx.user ||
    !candidateKeys?.length ||
    f.op === "withdraw" ||
    f.basisKind === "inferred" ||
    f.factKind === "hypothesis"
  )
    return undefined;
  const itemScope = f.scopeTarget || "*";
  for (const ck of candidateKeys) {
    if (!ck.hasOwnerCorrection || (ck.scopeTarget || "*") !== itemScope) continue;
    const ckFact = shownFact(ctx, ck.factId);
    if (!ckFact || ckFact.fact_kind === "preference" || ckFact.fact_kind === "decision") continue;
    const matches =
      f.previousFactId === ck.factId ||
      Boolean(ck.supersessionKey && f.supersessionKey && f.supersessionKey === ck.supersessionKey) ||
      (f.topicKey === ck.topicKey && hasHighNarrativeSubjectOverlap(f.narrative, ckFact.narrative));
    if (!matches) continue;
    if (!f.previousFactId || f.previousFactId !== ck.factId) {
      return {
        code: "missing_owner_correction_prev_id",
        reason: `更新本人纠正记录必须填写 previousFactId=${ck.factId}${ck.supersessionKey ? ` 并复用 supersessionKey=${ck.supersessionKey}` : ""}，且提供 changeNotice 与本轮新原件逐字引文`,
        expectedPreviousFactId: ck.factId,
        expectedSupersessionKey: ck.supersessionKey,
        silentOnExhausted: true,
      };
    }
    if (!f.changeNotice) {
      return {
        code: "missing_owner_correction_notice",
        reason: `更新本人纠正记录 ${ck.factId} 必须提供 changeNotice 与新原件逐字引文`,
        expectedPreviousFactId: ck.factId,
        expectedSupersessionKey: ck.supersessionKey,
        silentOnExhausted: true,
      };
    }
  }
  return undefined;
}

function workOpError(
  store: LoomLiteDb,
  ctx: Context,
  item: WorkOp,
  slotIndex: number
): { code: string; reason: string } | undefined {
  let referencedWork: ReturnType<typeof getWork>;
  if (item.existingWorkId) {
    const w = shownWork(ctx, item.existingWorkId);
    if (!w) return { code: "invalid_work_ref", reason: "模型引用的编号不在本次材料中" };
    const live = getWork(store.db, w.work_id);
    if (!live || !permitted(store.db, live))
      return { code: "stale_work_ref", reason: "工作已变更或超出本次授权" };
    referencedWork = live;
  }
  const citedOrigIds: string[] = [];
  for (const r of item.citations) {
    const o = shownOrig(ctx, r.originalId);
    if (!o) return { code: "invalid_work_original_ref", reason: "模型引用的编号不在本次材料中" };
    citedOrigIds.push(o.original_id);
  }
  for (const fRef of item.factRefs ?? []) {
    const f = shownFact(ctx, fRef);
    if (!f) return { code: "invalid_work_fact_ref", reason: "模型引用的编号不在本次材料中" };
    for (const r of refsOf(f)) if (r.originalId) citedOrigIds.push(r.originalId);
  }
  if (!citedOrigIds.length) return { code: "missing_work_evidence", reason: "工作缺少可核对的依据" };
  if (
    !["done", "cancelled"].includes(item.progressState) &&
    !citedOrigIds.some((oid) => {
      const allowLocal = Boolean(ctx.os[0] && currentOwner(ctx, ctx.os[0]) && ctx.os[0].original_id === oid);
      return original(store.db, oid, ctx.domain, allowLocal ? false : undefined)?.active;
    })
  )
    return { code: "inactive_work_evidence", reason: "不能仅根据失效版本执行工作" };
  if (item.counterpartyRef && !shownOrig(ctx, item.counterpartyRef)?.active)
    return { code: "invalid_counterparty_ref", reason: "沟通对象的依据已失效" };
  if (item.fileRef) {
    const file = shownOrig(ctx, item.fileRef);
    if (!file?.active || file.category !== "workspace")
      return { code: "invalid_file_ref", reason: "文件版本已失效" };
  }
  if (item.watch && !shownOrig(ctx, item.watch.originalId))
    return { code: "invalid_watch_ref", reason: "模型引用的编号不在本次材料中" };
  if (typeof item.waitingOnWorkId === "string") {
    const upstream = shownWork(ctx, item.waitingOnWorkId);
    if (!upstream) return { code: "invalid_waiting_on_work_id", reason: "模型引用的编号不在本次材料中" };
    const candidateWorkId =
      referencedWork?.work_id ?? key(ctx.domain, "work", [...new Set(citedOrigIds)].sort(), slotIndex);
    try {
      validateWaitingLink(store.db, { work_id: candidateWorkId, domain: ctx.domain }, upstream.work_id, true);
    } catch (err) {
      return {
        code: "invalid_waiting_on_work_id",
        reason: err instanceof Error ? err.message : "waitingOnWorkId 引用的前置工作无效",
      };
    }
  }
  return undefined;
}

/**
 * Unified budget-guarded 1-shot diagnostic self-healing for `memoryOps`, `workOps`,
 * and `workDecisions`. Isolates unfixed bad items without rolling back valid sibling ops,
 * and spends strictly 0 calls when `(remainingCalls?.() ?? Infinity) <= reserve`.
 */
export async function repairBatchAssertions(
  store: LoomLiteDb,
  ctx: Context,
  out: Outcome,
  request: (extra: unknown) => Promise<Outcome>,
  opts: RepairBatchOptions = {}
) {
  const memoryFailures: MemoryFailure[] = [];
  const survivingMemoryOps: Memory[] = [];
  for (const item of out.memoryOps) {
    const baseErr = evidenceError(ctx, item);
    if (baseErr) {
      memoryFailures.push({ kind: "memory", code: "memory_evidence_error", item, reason: baseErr });
      continue;
    }
    if (!item.citations.length) {
      memoryFailures.push({ kind: "memory", code: "missing_memory_citations", item, reason: "缺少记忆原件" });
      continue;
    }
    const ownerErr = ownerCorrectionError(ctx, item, opts.candidateKeys);
    if (ownerErr) {
      memoryFailures.push({ kind: "memory", item, ...ownerErr });
      continue;
    }
    survivingMemoryOps.push(item);
  }
  const workFailures: WorkFailure[] = [];
  const survivingWorkOps: WorkOp[] = [];
  const oldToNewWorkIndex = new Map<number, number>();
  for (const [idx, item] of out.workOps.entries()) {
    const err = workOpError(store, ctx, item, idx);
    if (err) {
      workFailures.push({ kind: "work", origIndex: idx, item, ...err });
      continue;
    }
    oldToNewWorkIndex.set(idx, survivingWorkOps.length);
    survivingWorkOps.push(item);
  }
  const decisionFailures: DecisionFailure[] = [];
  const survivingDecisions: WorkDecision[] = [];
  const failedWorkDecisionsByOrigIdx = new Map<number, WorkDecision[]>();
  for (const d of out.workDecisions) {
    if (d.workIndex < 0 || d.workIndex >= out.workOps.length) {
      decisionFailures.push({
        kind: "workDecision",
        code: "invalid_work_decision_index",
        item: d,
        reason: "准备或提醒指向不存在的工作",
      });
      continue;
    }
    const mapped = oldToNewWorkIndex.get(d.workIndex);
    if (mapped !== undefined) survivingDecisions.push({ ...d, workIndex: mapped });
    else {
      const list = failedWorkDecisionsByOrigIdx.get(d.workIndex) ?? [];
      list.push(d);
      failedWorkDecisionsByOrigIdx.set(d.workIndex, list);
    }
  }
  if (!memoryFailures.length && !workFailures.length && !decisionFailures.length) return;
  out.memoryOps = survivingMemoryOps;
  out.workOps = survivingWorkOps;
  out.workDecisions = survivingDecisions;

  const remainingMemory = [...memoryFailures];
  const remainingWork = [...workFailures];
  const remainingDecisions = [...decisionFailures];
  let retryThrew = false;

  if ((opts.remainingCalls?.() ?? Infinity) > (opts.reserve ?? 0)) {
    const valid =
      ctx.os.every((o) => {
        const live = original(store.db, o.original_id, ctx.domain, currentOwner(ctx, o) ? false : undefined);
        return live && live.active === o.active && live.version_stamp === o.version_stamp;
      }) && [...ctx.facts, ...ctx.works].every((row) => permitted(store.db, row));
    check(valid, "核对引文时材料或授权已变化");
    const failures = [
      ...memoryFailures.map(
        ({ kind, code, item, reason, expectedPreviousFactId, expectedSupersessionKey }) => ({
          kind,
          code,
          item,
          reason,
          ...(expectedPreviousFactId ? { expectedPreviousFactId } : {}),
          ...(expectedSupersessionKey !== undefined ? { expectedSupersessionKey } : {}),
        })
      ),
      ...workFailures.map(({ kind, code, origIndex, item, reason }) => ({
        kind,
        code,
        origIndex,
        item,
        reason,
      })),
      ...decisionFailures.map(({ kind, code, item, reason }) => ({ kind, code, item, reason })),
    ];
    const scopeParts = [
      ...(memoryFailures.length
        ? [
            "未通过的 memoryOps 按已展示原件逐字引用，适用对象、维度和 previousFactId 须一致，变更本人纠正须附 changeNotice 与可唯一定位新依据",
          ]
        : []),
      ...(workFailures.length || decisionFailures.length
        ? ["未通过的 workOps/workDecisions 仅用已展示 O/F/W 编号，修正无效 waitingOnWorkId 或 workIndex"]
        : []),
    ];
    const returnHint =
      memoryFailures.length && !workFailures.length && !decisionFailures.length
        ? "仅返回 memoryOps，不重复工作和提醒。"
        : !memoryFailures.length
          ? "仅返回修正后的 workOps 与对应 workDecisions，不重复记忆和提醒。"
          : "仅返回需修正项，不重复已通过项或新增提醒。";
    try {
      const retry = await request({
        instruction: `只定向修正以下未通过核验项：${scopeParts.join("；")}。证据不足则放弃该项。${returnHint}`,
        failures,
      });
      if (memoryFailures.length > 0) {
        for (const item of retry.memoryOps) {
          const index = remainingMemory.findIndex(
            (f) =>
              (f.item.previousFactId === item.previousFactId ||
                (f.expectedPreviousFactId != null && f.expectedPreviousFactId === item.previousFactId)) &&
              f.item.factKind === item.factKind &&
              f.item.topicKey === item.topicKey &&
              f.item.op === item.op &&
              f.item.scopeTarget === item.scopeTarget &&
              (f.item.supersessionKey === item.supersessionKey ||
                (f.expectedSupersessionKey != null && f.expectedSupersessionKey === item.supersessionKey))
          );
          if (
            index >= 0 &&
            item.citations.length &&
            item.citations.some((r) => r.quote?.trim()) &&
            !evidenceError(ctx, item) &&
            !ownerCorrectionError(ctx, item, opts.candidateKeys)
          ) {
            out.memoryOps.push(item);
            const failed = remainingMemory[index]!.item;
            if (out.alert && failed.narrative === item.narrative) {
              const refersToFailure = (r: Outcome["citations"][number]) =>
                failed.citations.some(
                  (bad) => r.originalId === bad.originalId && (!r.quote || r.quote === bad.quote)
                );
              if (out.citations.some(refersToFailure)) {
                out.citations = [...out.citations.filter((r) => !refersToFailure(r)), ...item.citations];
              }
            }
            remainingMemory.splice(index, 1);
          }
        }
      }
      if (workFailures.length > 0) {
        for (const [retryIdx, item] of retry.workOps.entries()) {
          if (!remainingWork.length) break;
          let matchIdx = remainingWork.findIndex(
            (f) =>
              (f.item.existingWorkId && f.item.existingWorkId === item.existingWorkId) ||
              f.item.title === item.title
          );
          if (matchIdx < 0) matchIdx = 0;
          const newSlot = out.workOps.length;
          if (workOpError(store, ctx, item, newSlot)) continue;
          const [resolved] = remainingWork.splice(matchIdx, 1);
          out.workOps.push(item);
          const repairedDecisions = retry.workDecisions.filter((d) => d.workIndex === retryIdx);
          for (const d of repairedDecisions.length
            ? repairedDecisions
            : (failedWorkDecisionsByOrigIdx.get(resolved!.origIndex) ?? [])) {
            out.workDecisions.push({ ...d, workIndex: newSlot });
          }
        }
      }
      if (decisionFailures.length > 0 && remainingDecisions.length > 0) {
        for (const d of retry.workDecisions) {
          if (
            d.workIndex >= 0 &&
            d.workIndex < out.workOps.length &&
            !out.workDecisions.some((existing) => existing.workIndex === d.workIndex)
          ) {
            out.workDecisions.push(d);
          }
        }
        remainingDecisions.length = 0;
      }
    } catch {
      opts.signal?.throwIfAborted();
      retryThrew = true;
    }
  }
  if (retryThrew && remainingWork.length > 0 && survivingWorkOps.length === 0) {
    throw new Error(remainingWork[0]!.reason);
  }
  if (remainingMemory.length) {
    const dependent = remainingMemory.some(
      ({ item }) =>
        (item.changeNotice && out.alert?.includes(item.changeNotice)) ||
        out.citations.some((r) =>
          item.citations.some(
            (bad) =>
              r.originalId === bad.originalId &&
              (!r.quote ||
                r.quote === bad.quote ||
                !ctx.os.some(
                  (o, i) => r.originalId === "O" + (i + 1) && shownQuote(ctx, o, r.quote!, r.originalId)
                ))
          )
        )
    );
    if (out.alert && dependent) {
      out.alert = undefined;
      out.citations = [];
      out.factRefs = [];
      out.quietOverride = false;
    }
  }
  const nonSilentMemoryRemaining = remainingMemory.some((f) => !f.silentOnExhausted);
  if (nonSilentMemoryRemaining || remainingWork.length > 0 || remainingDecisions.length > 0) {
    ctx.evidenceIssue = nonSilentMemoryRemaining
      ? "部分记忆的引文或适用范围未通过核对，已保留原件和原记录"
      : "部分工作的引用编号未通过核对，已隔离异常项并保留其余有效产出";
    if (ctx.user) out.answer = ctx.evidenceIssue;
  }
}

// Backward-compatible wrapper preserving the legacy 5-argument export signature.
export async function repairMemoryEvidence(
  store: LoomLiteDb,
  ctx: Context,
  out: Outcome,
  request: (extra: unknown) => Promise<Outcome>,
  signal?: AbortSignal
) {
  await repairBatchAssertions(store, ctx, out, request, { signal });
}

export function commitMemory(store: LoomLiteDb, ctx: Context, out: Outcome, collect: typeof collectRefs) {
  const { db } = store;
  const { now, domain } = ctx;
  const external = ctx.evidenceScope?.external ?? ctx.external ?? true;
  for (const f of out.memoryOps) {
    if (evidenceError(ctx, f)) {
      ctx.evidenceIssue = "部分记忆的引文或适用范围未通过核对，已保留原件和原记录";
      continue;
    }
    const citations = collect(ctx, f.citations);
    check(citations.length, "缺少记忆原件");
    const prev = f.previousFactId ? shown(ctx.facts, ctx.shownFacts, "F", f.previousFactId) : undefined;
    if (
      prev &&
      (!permitted(db, prev, external) ||
        !db
          .prepare("SELECT 1 FROM narrative_facts WHERE fact_id=? AND domain=? AND recorded_until IS NULL")
          .get(prev.fact_id, domain))
    )
      continue;
    const basis = ctx.os.filter((o) => citations.some((r) => r.originalId === o.original_id));
    const hasExternalClip = basis.some((o) => isExternalClipOriginal(o));
    const owner = !hasExternalClip && basis.some((o) => o.active && o.origin_class === "owner");
    const user = !hasExternalClip && basis.some((o) => currentOwner(ctx, o));
    const since = time(f.validFrom) ?? Math.max(...basis.map((o) => o.occurred_at));
    const rawUntil = time(f.invalidAt);
    const until = rawUntil !== undefined && rawUntil > since ? rawUntil : undefined;
    const scope = prev?.scope_target || f.scopeTarget || "*";
    const dimension =
      prev?.supersession_key || f.supersessionKey || (prev ? key("replaces", prev.fact_id) : null);
    const inferred =
      f.factKind === "hypothesis" || f.basisKind === "inferred" || (f.factKind === "preference" && !owner);
    const effectiveBasisKind: Fact["basis_kind"] = inferred
      ? "inferred"
      : owner && f.basisKind === "owner"
        ? "owner"
        : "evidence";
    const serialized = JSON.stringify(citations);
    const factId = key(domain, f.factKind, f.topicKey, scope, dimension, f.narrative, since, citations);
    if (f.op !== "withdraw" && !basis.some((o) => o.active)) {
      if (
        f.factKind === "event" &&
        !db.prepare("SELECT 1 FROM narrative_facts WHERE fact_id=?").get(factId)
      ) {
        store.fact(
          {
            fact_id: factId,
            domain,
            fact_kind: f.factKind,
            basis_kind: inferred ? "inferred" : "evidence",
            topic_key: f.topicKey,
            scope_target: scope,
            narrative: f.narrative,
            valid_from: since,
            invalid_at: until,
            citations_json: serialized,
          },
          now
        );
        db.prepare(
          "UPDATE narrative_facts SET recorded_until=max(created_at,?),review_at=NULL WHERE fact_id=?"
        ).run(now, factId);
      }
      continue;
    }
    const protectedRows = dimension
      ? (db
          .prepare(
            "SELECT * FROM narrative_facts WHERE domain=? AND supersession_key=? AND scope_target=? AND recorded_until IS NULL AND basis_kind='owner' AND (invalid_at IS NULL OR invalid_at>?)"
          )
          .all(domain, dimension, scope, since) as unknown as Fact[])
      : [];
    if (prev?.basis_kind === "owner") protectedRows.push(prev);
    const notice = !user && protectedRows.length > 0;
    if (
      notice &&
      (inferred ||
        hasExternalClip ||
        !f.changeNotice ||
        !prev ||
        protectedRows.some(
          (row) =>
            row.fact_id !== prev.fact_id ||
            row.fact_kind === "preference" ||
            row.fact_kind === "decision" ||
            !permitted(db, row, external)
        ))
    )
      continue;
    const announce = () => {
      if (!notice || !f.changeNotice) return;
      if (!out.alert?.includes(f.changeNotice))
        out.alert = [out.alert, f.changeNotice].filter(Boolean).join("\n");
      out.citations.push(...f.citations);
    };
    if (f.op === "withdraw") {
      check(prev && prev.recorded_until == null, "待撤回的记忆版本无效");
      store.withdrawFact(prev.fact_id, now);
      announce();
      continue;
    }
    if (f.op === "correct" && prev && user) {
      store.correct(prev.fact_id, f.narrative, since, now);
      continue;
    }
    const reused =
      prev &&
      inferred &&
      !user &&
      basis.every((o) => refsOf(prev).some((r) => r.originalId === o.original_id));
    const prior =
      prev &&
      prev.narrative === f.narrative &&
      prev.fact_kind === f.factKind &&
      prev.valid_from === since &&
      prev.citations_json === serialized &&
      prev.topic_key === f.topicKey
        ? prev
        : (db
            .prepare(`SELECT * FROM narrative_facts WHERE domain=? AND fact_kind=? AND topic_key=?
      AND scope_target=? AND supersession_key IS ? AND valid_from=? AND narrative=? AND citations_json=?
      AND recorded_until IS NULL LIMIT 1`)
            .get(
              domain,
              f.factKind,
              f.topicKey,
              scope,
              dimension,
              since,
              f.narrative,
              serialized
            ) as unknown as Fact | undefined);
    const review = JSON.parse(prior?.review_json ?? "{}");
    if (f.verifyAt !== undefined) review.verifyAt = time(f.verifyAt);
    if (f.outcome !== undefined) review.outcome = f.outcome ?? undefined;
    if (reused) review.since = JSON.parse(prev.review_json ?? "{}").since ?? prev.created_at;
    const json = Object.keys(review).length ? JSON.stringify(review) : null;
    const reinstated =
      prior &&
      prior.invalid_at != null &&
      prior.invalid_at <= now &&
      dimension &&
      f.invalidAt === undefined &&
      db
        .prepare(`SELECT 1 FROM narrative_facts old
      JOIN narrative_facts replacement ON replacement.fact_id=old.superseded_by
      WHERE old.domain=? AND old.supersession_key=? AND old.scope_target=? AND old.narrative=?
        AND old.citations_json=? AND old.valid_from=? AND (old.invalid_at IS NULL OR old.invalid_at>?)
        AND replacement.valid_from=? AND replacement.recorded_until IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM narrative_facts cur WHERE cur.domain=old.domain
          AND cur.supersession_key=old.supersession_key AND cur.scope_target=old.scope_target
          AND cur.recorded_until IS NULL AND cur.valid_from<=? AND (cur.invalid_at IS NULL OR cur.invalid_at>?))
        LIMIT 1`)
        .get(domain, dimension, scope, f.narrative, serialized, since, now, prior.invalid_at, now, now);
    const changingEnd =
      prior &&
      (f.invalidAt !== undefined || reinstated) &&
      (until != null || f.invalidAt === null || reinstated) &&
      (until ?? null) !== prior.invalid_at;
    if (prior && !changingEnd) {
      if ((f.verifyAt !== undefined || f.outcome !== undefined) && json !== prior.review_json)
        db.prepare(
          "UPDATE narrative_facts SET review_json=?,review_at=? WHERE fact_id=? AND recorded_until IS NULL"
        ).run(json, nextFactReview(since, prior.invalid_at, now, json), prior.fact_id);
      continue;
    }
    const existing = db.prepare("SELECT recorded_until FROM narrative_facts WHERE fact_id=?").get(factId);
    if (existing?.recorded_until === null && !changingEnd) continue;
    const id = changingEnd || existing ? randomUUID() : factId;
    if (
      prev &&
      !prev.supersession_key &&
      dimension &&
      (!inferred || prev.basis_kind === "inferred") &&
      prev.fact_kind === f.factKind
    )
      db.prepare(
        "UPDATE narrative_facts SET supersession_key=? WHERE fact_id=? AND recorded_until IS NULL"
      ).run(dimension, prev.fact_id);
    if (changingEnd) {
      store.withdrawFact(prior.fact_id, now);
      if (inferred && !user) review.since ??= prior.created_at;
    }
    const saved = store.fact(
      {
        fact_id: id,
        domain,
        fact_kind: f.factKind,
        basis_kind: effectiveBasisKind,
        topic_key: f.topicKey,
        scope_target: scope,
        supersession_key: dimension,
        narrative: f.narrative,
        tags_text: [f.tagsText, scope === "*" ? undefined : scope].filter(Boolean).join(" "),
        valid_from: since,
        invalid_at: until,
        review_json: Object.keys(review).length ? JSON.stringify(review) : null,
        ...(f.factKind === "preference" && effectiveBasisKind === "owner"
          ? {
              preference_json: JSON.stringify({
                v: 1,
                applicability: scope === "*" ? "global" : "target",
                status: "active",
                evidenceKeys: [],
              }),
            }
          : {}),
        citations_json: serialized,
      },
      now
    );
    if (changingEnd)
      db.prepare("UPDATE narrative_facts SET superseded_by=? WHERE fact_id=?").run(saved, prior.fact_id);
    if (saved === id) {
      announce();
      // Flag high-overlap conflicting sibling under same (domain, topic_key, fact_kind, scope_target) with a drifting supersession_key
      if (f.factKind !== "event") {
        const siblings = db
          .prepare(
            `SELECT fact_id, supersession_key, narrative, citations_json
             FROM narrative_facts
             WHERE domain=? AND topic_key=? AND fact_kind=? AND scope_target=?
               AND fact_id<>? AND recorded_until IS NULL
               AND created_at<=? AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?)`
          )
          .all(domain, f.topicKey, f.factKind, scope, saved, now, now, now) as Array<{
          fact_id: string;
          supersession_key: string | null;
          narrative: string;
          citations_json: string;
        }>;
        const hasConflictingDrift = siblings.some((sib) => {
          if ((sib.supersession_key ?? null) === (dimension ?? null)) return false;
          if (!sib.supersession_key && !dimension) return false;
          if (!permitted(db, { domain, citations_json: sib.citations_json }, external)) return false;
          return hasHighNarrativeSubjectOverlap(sib.narrative, f.narrative);
        });
        if (hasConflictingDrift) {
          const driftReview = { ...review, conflictDrift: true };
          db.prepare(
            "UPDATE narrative_facts SET review_json=?, review_at=coalesce(review_at,?) WHERE fact_id=? AND recorded_until IS NULL"
          ).run(JSON.stringify(driftReview), now, saved);
        }
      }
    }
  }
}
