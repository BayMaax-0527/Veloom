import { coordinateDomains, queueUpdates, watching } from "./LoomCoordination.js";
import { key } from "../core/Contracts.js";
import {
  activateChanges,
  commitEvaluation,
  pendingDirectory,
  pendingWhere,
  versionChanges,
  reviewChanges,
  reviewInstructions,
} from "./LoomReview.js";
import { reviewable } from "./LoomFactReview.js";
import { EvidenceReader, ReadingProgress, ReadingStalled, readingFields } from "./LoomReading.js";
import { supplementInstruction } from "./LoomTemporary.js";
import { researchInstruction, researchEvent, runResearchChecks, judgeResearch } from "./LoomResearch.js";
import { check } from "../core/Contracts.js";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import {
  ask,
  inputFacts,
  inputOriginal,
  inputWork,
  materials,
  refsOf,
  type Fact,
  type LiteIO,
  type Original,
  type Work,
} from "./LoomWork.js";
import {
  buildSourceCoverageSummary,
  extractTargetHints,
  selectApplicableFacts,
  serializeBudgetedFacts,
} from "./LoomContextSelection.js";
import { LoomEvidenceScope } from "./LoomEvidenceScope.js";
import { decisions, repairMemoryEvidence, type Context } from "./LoomDecisions.js";
import { runSchedule } from "./LoomSchedule.js";
import { z } from "zod";
import { isVisible, searchLoomDetailed, type LiteSearchDetailedResult } from "./LoomSearch.js";
import { LoomTurnSearchCache } from "./LoomSearchQuery.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
export type { LiteIO } from "./LoomWork.js";

const judgment = decisions.extend(readingFields);
const reviewAnswer = judgment.pick({ lookup: true, readMore: true, readingNote: true }).extend({
  assessment: z.string().trim().min(1).max(6000).optional(),
});
class ReadingBudget extends Error {}
const available = (io: LiteIO) => io.remainingCalls?.() ?? Infinity;
const understand = [
  "同一证据出现实质不同的干预时机时，alert 可附 alertWindow（新阶段开始时刻，带时区 ISO）。同一阶段复用相同时刻，不能跟着检查时间变更。用户已处理或明确不再提醒时停止。推翻用户纠正必须引用本轮可见的新原件原文。",
  "读完这批新增资料，结合背景独立判断要记住什么、判断有何改变、推进哪些具体工作、何时告知、可提前准备什么。默认静默。所有承诺分开判断，群发要求结合本人角色，办公通知看实质。核对同一组织、职责、生效时点、反证和本人纠偏。核实完成要求，知悉、准备、已提交、对方签收不能混淆。一个线程可有多项独立责任，更新原工作用 W 编号，避免重复登记。同主题不等于同责任。仅有制度、背景或旁观信息时只记忆，禁止给用户编造检查制度、确认信息或跟进他人的责任。工作变为等对方时改为 awaiting_other。非本人责任或假设不凭空创建工作。发现切实重大风险可只给 alert。偏好限对象和场景。时间按资料时点和时区理解，只有日期保留 dueText，不推测具体时刻。涉及潜在泄密时，sensitive 填写给本人的简短外发范围提示，不涉及则省略。",
  "原件、事实和工作的内部编号只放在引用字段中，不写入提醒和记忆正文。同一份材料不同版本的风险用一条通知说清，已在工作中通知的内容不重复发 alert。只返回有实质增量的 JSON，格式 {memoryOps:[],workOps:[],workDecisions:[],alert?:string,citations?:[],factRefs?:[],lookup?:[] }。资料编号仅用本次 O1 等，citations 必须为 [{originalId:'O1',quote:'逐字原文短句'}]。如有结论需核实、且可能改变本轮判断，lookup 可填明确的 O 编号请求补原文，否则省略。",
  "memoryOps 各项 {op:'add'|'update'|'correct'|'withdraw',factKind:'event'|'decision'|'constraint'|'preference'|'hypothesis',basisKind:'evidence'|'owner'|'inferred',topicKey,narrative,tagsText,scopeTarget?,supersessionKey?,previousFactId?,validFrom?,invalidAt?,citations}。factRefs 和 previousFactId 只能引用输入 facts 中已有的 F 编号，没有输入事实就留空，不能引用本次新建记忆。同一维度在不同时段生效的制度要分别输出为独立事实并使用相同 supersessionKey，不能合写。区分申请与批复。只有真正替代的同一维度使用同一 supersessionKey。validFrom 为实际生效时间。撤销旧推测用 withdraw 指明 previousFactId:'F1' 和新证据。保留值得跟进的进展，聚合重复信息。",
  "workOps 各项 {existingWorkId:'W1'或null,itemKind:'owner_todo'|'awaiting_other'|'standing_watch',progressState:'open'|'acknowledged'|'in_progress'|'done'|'cancelled',title,topicKey,progressNote,dueText?,dueAt?,timeZone?,checkAt?,condition?,waitingOnWorkId?:'W1'|null,waitingCondition?,counterpartyRef?,fileRef?,sensitive?,citations,factRefs?:['F1']}。counterpartyRef 指明对方发来的 O 编号，fileRef 指工作区文件的 O 编号。不要填地址或路径。单层前置等待填本轮已展示的同域 W 编号及简明 waitingCondition，解除填 null。条件提醒给出 condition 和 checkAt。所有时间为含时区的 ISO 8601，timeZone 用 IANA。记忆和工作分别提供原件引用。引用制度、职责判断时添加 factRefs，只能使用输入 facts 已列出的 F 编号。新提取的记忆尚无编号，直接引用原件。",
  "每个需准备或提醒的工作给一条 workDecisions {workIndex:从0开始的workOps下标,notify:{when:'now'|'next_digest'|'later'|'never',at?,urgency:'urgent'|'normal',reason:给本人看的简明变化和需要决定的内容},prepare:{when:'now'|'later'|'never',at?,neededFacets:['advice','filePlans','replyDrafts']}}。按实际需要选择切面。当有真实文件且能低成本具体修订时，主动选 filePlans 和 fileRef，为每个可行方向做可核实的隔离预览，尚未拍板也可准备，不代表应用。later 必须含 at。准备与告知独立。紧急缺件先通知，常规材料可静默先做。不要为展示通知制造工作。alert 时附顶层 citations 或 factRefs。",
].join("\n");

export function makeContext(
  store: LoomLiteDb,
  io: LiteIO,
  domain: LiteDomain,
  pending: Original[],
  question?: string
): Context {
  const db = store.db;
  const dedicatedSourceId =
    pending.length > 0 &&
    pending.every((o) => o.source_id === pending[0].source_id) &&
    io.readerSources?.has(pending[0].source_id)
      ? pending[0].source_id
      : undefined;
  const scope = { domain, external: true, sourceIds: dedicatedSourceId ? [dedicatedSourceId] : undefined };
  // Scheduled model calls cannot inherit a paused source through background
  // context. The user-initiated conversation retains its own visibility rules.
  const background = question === undefined;
  const visible = (row: Work | Fact) =>
    background ? reviewable(db, row, scope.sourceIds) : isVisible(db, row.citations_json, scope);
  const activeSource = db.prepare(
    "SELECT 1 FROM sources_cursor WHERE source_id=? AND collection_state='active' AND access_tier='full' AND domain=?"
  );
  const works = (
    db
      .prepare(
        "SELECT * FROM work_items WHERE domain=? ORDER BY (progress_state NOT IN ('done','cancelled')) DESC,updated_at DESC LIMIT 160"
      )
      .all(domain) as unknown as Work[]
  ).filter(visible);
  const topics = [...new Set(pending.flatMap((p) => [p.title, p.actor_name]).filter(Boolean))];
  const q = question || topics.slice(0, 5).join(" ");
  const searchCache = new LoomTurnSearchCache<LiteSearchDetailedResult>();
  const dataVersion = String(store.mutationVersion);
  let hits: LiteSearchDetailedResult["hits"] = [];
  if (q) {
    const cacheKey = {
      query: q,
      domain,
      external: true,
      sourceIds: scope.sourceIds,
      at: io.now,
      knownAt: io.now,
      dataVersion,
    };
    const res = searchLoomDetailed(db, q, { ...scope, at: io.now, knownAt: io.now, limit: 20 });
    searchCache.set(cacheKey, 20, res);
    hits = res.hits;
  }
  if (pending.some((o) => o.category === "agent_decision" && o.ingest_status === "pending")) {
    // A correction has already invalidated the old plan. Revisit only work linked to that correction.
    const ids = new Set(pending.map((o) => o.original_id));
    works.splice(0, works.length, ...works.filter((w) => refsOf(w).some((r) => ids.has(r.originalId))));
  }
  const related = (w: Work) =>
    pending.some(
      (o) =>
        (o.thread_key && o.thread_key === w.thread_key) ||
        (o.actor_id && o.actor_id === w.counterparty_id) ||
        refsOf(w).some((r) => r.originalId === o.original_id)
    );
  const chosen = works.sort((a, b) => Number(related(b)) - Number(related(a))).slice(0, 40);
  const targets = extractTargetHints(pending, chosen.filter(related));
  const selectedFacts = selectApplicableFacts(db, {
    domain,
    now: io.now,
    visible,
    hits,
    targets,
  });
  const picked = selectedFacts.facts;
  const survivors = pending.flatMap((o) =>
    o.active
      ? []
      : store.db
          .prepare(
            `SELECT f.citations_json FROM narrative_facts f WHERE f.domain=? AND f.recorded_until IS NOT NULL AND EXISTS(SELECT 1 FROM json_each(f.citations_json) WHERE json_extract(value,'$.originalId')=?) ORDER BY f.recorded_until DESC LIMIT 12`
          )
          .all(domain, o.original_id)
          .flatMap((row) => refsOf({ citations_json: String(row.citations_json) }))
  );
  const refs = hits
    .flatMap((h) => (h.kind === "original" ? [{ originalId: h.id }] : []))
    .concat(
      chosen.filter(related).flatMap((w) => refsOf(w)),
      picked.flatMap((f) => refsOf(f))
    );
  const context = materials(db, domain, [...survivors, ...refs])
    .filter(
      (o) =>
        o.active &&
        !pending.some((p) => p.original_id === o.original_id) &&
        o.ingest_status !== "pending" &&
        o.observed_at <= io.now &&
        (!background || activeSource.get(o.source_id, domain)) &&
        (!dedicatedSourceId || o.source_id === dedicatedSourceId)
    )
    .slice(0, 18);
  return {
    domain,
    now: io.now,
    digestTime: io.digestTime,
    pending,
    os: [...pending, ...context],
    works: chosen,
    facts: picked,
    searchCache,
    priorityRuleCount: selectedFacts.priorityRuleCount,
    omittedRuleCount: selectedFacts.omittedRuleCount,
    omittedRuleTopics: selectedFacts.omittedRuleTopics,
  };
}

function isOverflowError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return (
    msg.includes("上下文上限") ||
    /context_length_exceeded|maximum context length|too many tokens|prompt is too long|input is too long|request too large|\b413\b/i.test(
      msg
    )
  );
}

function isValidationOrModelOutputError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return (
    msg.includes("独立复核未完成") ||
    msg.includes("模型输出不符合约定") ||
    msg.includes("模型没有返回判断") ||
    msg.includes("模型未返回完整 JSON") ||
    msg.includes("模型引用的编号") ||
    msg.includes("缺少记忆原件") ||
    msg.includes("补查未前进") ||
    msg.includes("补查位置超出原件") ||
    msg.includes("工作缺少可核对的依据")
  );
}

// Keep a common page width while returning unused space from short messages to longer ones.
function previewWidth(pending: Original[], compact: boolean) {
  let left = compact ? 20000 : 48000;
  const lengths = pending.map((o) => o.raw_text.length).sort((a, b) => a - b);
  for (const [i, n] of lengths.entries()) {
    const width = Math.floor(left / (lengths.length - i));
    if (n >= width) return width;
    left -= n;
  }
  return lengths.at(-1) ?? 0;
}

export async function evaluate(
  store: LoomLiteDb,
  io: LiteIO,
  ctx: Context,
  additional?: { instruction: string; body: unknown },
  progress?: ReadingProgress,
  reserve = 0
) {
  const one = ctx.pending[0];
  const dedicatedReader =
    !additional &&
    !!one &&
    one.category !== "agent_decision" &&
    Boolean(io.readerSources?.has(one.source_id)) &&
    ctx.pending.every((o) => o.source_id === one.source_id);
  const directory = ctx.user
    ? undefined
    : pendingDirectory(store, ctx, io, dedicatedReader ? one.source_id : undefined);
  const light =
    dedicatedReader ||
    (!additional &&
      !io.review &&
      !!one &&
      one.category !== "agent_decision" &&
      ctx.os.every((o) => o.source_id === one.source_id) &&
      !ctx.directory?.some((o) => o.source_id !== one.source_id) &&
      ((!ctx.facts.length && !ctx.works.length) || Boolean(io.hasLightModel)));
  const foreground = !ctx.user && ctx.pending.length > 0 && watching(store, io, ctx.domain).length > 0;
  const coordination =
    !dedicatedReader && !additional
      ? await coordinateDomains(store, io, ctx).catch(() => {
          io.signal?.throwIfAborted();
          return undefined;
        })
      : undefined;
  const reader = new EvidenceReader(ctx, io, progress);
  const validateScope = () => {
    const current = store.db.prepare(`SELECT 1 FROM originals o JOIN sources_cursor s USING(source_id)
      WHERE o.original_id=? AND o.domain=? AND o.domain=s.domain AND o.source_id=? AND o.version_stamp=?
      AND o.active=? AND o.external_object<>'' AND s.access_tier='full'
      AND (s.collection_state='active' OR (? AND s.collection_state='paused'))`);
    for (const o of [...ctx.os, ...(ctx.directory ?? [])]) {
      check(
        current.get(
          o.original_id,
          ctx.domain,
          o.source_id,
          o.version_stamp,
          Number(o.active),
          Number(!!ctx.user)
        ),
        "补读期间原件或权限已变化"
      );
    }
  };
  const budget = () => {
    if (available(io) <= reserve) throw new ReadingBudget("本次判断预算不足，已保留待处理材料");
  };
  const request = async (extra?: unknown, compact = false) => {
    budget();
    if (reader.note || ctx.shownOriginals != null) validateScope();
    const fetched = reader.visible(compact);
    const previewLength = previewWidth(ctx.pending, compact);
    const contextCap = compact ? 500 : 1000;
    const maxContextCount = compact ? 6 + reader.expanded : 18;
    const osSlice = compact
      ? [...ctx.pending, ...ctx.os.slice(ctx.pending.length, ctx.pending.length + maxContextCount)]
      : ctx.os;
    const budgetedFacts = serializeBudgetedFacts(
      compact ? ctx.facts.slice(0, Math.max(16, ctx.priorityRuleCount ?? 0)) : ctx.facts,
      {
        maxNarrative: compact ? 400 : 1200,
        maxTotalChars: compact ? 10000 : 32000,
        priorityCount: ctx.priorityRuleCount ?? 0,
      }
    );
    const factsSlice = budgetedFacts.items.map((item) => item.payload);
    const worksSlice = compact ? ctx.works.slice(0, 20) : ctx.works;
    const workRefMap = new Map(worksSlice.map((w, i) => [w.work_id, "W" + (i + 1)]));
    const sourceCoverage = buildSourceCoverageSummary(store.db, {
      domain: ctx.domain,
      external: true,
      now: io.now,
      checkedSources: io.checkedSources,
      sourceIds: dedicatedReader && one ? [one.source_id] : undefined,
    });
    const omittedRulesTotal = (ctx.omittedRuleCount ?? 0) + budgetedFacts.omittedPriorityCount;
    const shown = osSlice.map((o, i) =>
      progress && i < ctx.pending.length
        ? progress.preview(i, previewLength)
        : inputOriginal(o, "O" + (i + 1), i < ctx.pending.length ? previewLength : contextCap)
    );
    const changes = versionChanges(osSlice.slice(0, ctx.pending.length));
    const result = await ask(
      io,
      light ? "S1" : "S2",
      understand +
        "\n" +
        reviewInstructions +
        "\nreadRanges 为本次已见区间。resume 是上次中断的请求位置和已展示的补读区间，尚未完成判断。继续按疑点核实，勿将位置记录当作原文。仅当 sourceCoverage.complete 为 true 时才可下全称否定结论，若存在暂停、积压、缺口或 ruleBudgetGap，必须如实说明范围限制并暂停受未读约束影响的交付。" +
        (foreground
          ? "\n有同域 Loomi 任务正在进行。只在出现可能实质影响当前成果的重大新变化时，将相应新增原件编号放入 foregroundRefs 数组，供前台自行判断。"
          : "") +
        (coordination
          ? "\ncoordination 是另一个范围内的关联线索，仅供本人协调时间、精力或查找同次活动资料。不能用于确认事实、扩权、外发或将私事写入工作成果。"
          : "") +
        "\n" +
        supplementInstruction +
        "\n" +
        (!additional && io.publicResearch ? researchInstruction + "\n" : "") +
        (additional?.instruction ?? "") +
        (io.review && !dedicatedReader
          ? "\n合并回顾近期不同主题的变化。检查跨来源累积的机会、风险和反证，避免跨部门误连。证据不足只保留假设。"
          : ""),
      {
        newCount: ctx.pending.length,
        directory,
        versionChanges: changes,
        remainingCalls: io.remainingCalls ? Math.max(0, available(io) - reserve) : undefined,
        readRanges: reader.ranges,
        coordination,
        remainingBudget: io.eventQuota,
        quiet: io.quiet,
        quietEnd: io.quietEnd,
        allowQuietOverride: io.allowQuietOverride === true,
        sourceEvents: io.sourceEvents
          ?.filter((e) => ctx.pending.some((o) => o.source_id === e.source))
          .map((e) => ({ source: key(e.source), at: e.at, kind: e.kind })),
        gaps: io.gaps?.(ctx.domain, dedicatedReader ? one.source_id : undefined),
        sourceCoverage,
        ...(omittedRulesTotal > 0
          ? {
              ruleBudgetGap: {
                omittedCount: omittedRulesTotal,
                topics: ctx.omittedRuleTopics ?? [],
                note: "存在超出当前上下文预算的本人硬约束，涉及该范围的交付须先核实或暂停。",
              },
            }
          : {}),
        materials: shown,
        facts: factsSlice,
        works: worksSlice.map((w, i) => inputWork(w, "W" + (i + 1), workRefMap)),
        conversation: additional?.body,
        readingNote: reader.note,
        extra: extra ?? (fetched.length ? fetched : undefined),
        relatedReads: extra && fetched.length ? fetched : undefined,
      },
      light ? one.source_id : undefined
    );
    const emptyNoop =
      !extra &&
      !additional &&
      result &&
      typeof result === "object" &&
      !Array.isArray(result) &&
      Object.keys(result).length === 0;
    check(
      emptyNoop ||
        (result &&
          typeof result === "object" &&
          ("memoryOps" in result ||
            "workOps" in result ||
            "lookup" in result ||
            "readMore" in result ||
            "stopReading" in result ||
            "research" in result ||
            "researchReview" in result ||
            "challenge" in result ||
            "foregroundRefs" in result ||
            "alert" in result ||
            (additional && ("answer" in result || "setting" in result)))),
      "模型没有返回判断，原件保留待处理"
    );
    const checked = judgment.safeParse(result);
    if (!checked.success)
      throw new Error(
        "模型输出不符合约定 " +
          checked.error.issues
            .slice(0, 3)
            .map((i) => i.path.join(".") + " " + i.message)
            .join("，")
      );
    ctx.shownFacts = factsSlice.length;
    ctx.shownWorks = worksSlice.length;
    ctx.shownOriginals = osSlice.length;
    const scope = (ctx.evidenceScope ??= new LoomEvidenceScope(ctx.domain, true));
    scope.resetForRetry();
    for (let i = 0; i < osSlice.length; i += 1) {
      scope.markOriginalShown(`O${i + 1}`, i, osSlice[i]!, shown[i]?.text);
    }
    for (const c of changes ?? []) {
      const fromIdx = Number(c.from.slice(1)) - 1;
      const toIdx = Number(c.to.slice(1)) - 1;
      if (osSlice[fromIdx]) scope.markOriginalShown(c.from, fromIdx, osSlice[fromIdx]!, c.before.excerpt);
      if (osSlice[toIdx]) scope.markOriginalShown(c.to, toIdx, osSlice[toIdx]!, c.after.excerpt);
    }
    for (const frag of fetched) {
      if (frag.gap) continue;
      const idx = Number(frag.id.slice(1)) - 1;
      if (ctx.os[idx]) scope.markOriginalShown(frag.id, idx, ctx.os[idx]!, frag.text);
    }
    for (const item of budgetedFacts.items) {
      const f = ctx.facts[item.index];
      if (f) scope.markFactShown(`F${item.index + 1}`, item.index, f);
    }
    for (let i = 0; i < worksSlice.length; i += 1) {
      scope.markWorkShown(`W${i + 1}`, i, worksSlice[i]!);
    }
    reader.displayed(shown, fetched, changes);
    return checked.data;
  };
  let compact = false;
  let outcome: Awaited<ReturnType<typeof request>>;
  try {
    outcome = await request(undefined, false);
  } catch (err) {
    if (!isOverflowError(err)) throw err;
    compact = true;
    outcome = await request(undefined, true);
  }
  const complete = async (initial: typeof outcome, extra?: unknown) => {
    let out = initial;
    while (out.lookup.length || out.readMore.length) {
      validateScope();
      await reader.read(out, compact);
      out = await request(extra, compact);
    }
    return out;
  };
  outcome = await complete(outcome);
  if (outcome.challenge != null && !ctx.user) {
    const challenge = outcome.challenge.trim();
    try {
      check(challenge, "独立复核未完成");
      let assessment: string | undefined;
      while (!assessment) {
        budget();
        validateScope();
        const shown = ctx.os.slice(0, compact ? ctx.pending.length + 6 + reader.expanded : ctx.os.length);
        const previewLength = previewWidth(ctx.pending, compact);
        const materials = shown.map((o, i) =>
          progress && i < ctx.pending.length
            ? progress.preview(i, previewLength)
            : inputOriginal(o, "O" + (i + 1), compact ? 500 : 1000)
        );
        const reads = reader.visible(compact);
        const answer = reviewAnswer.parse(
          await ask(
            io,
            "S2",
            "独立核对这个问题，先看原始证据，给出最有力的反例、可能误连和关键缺口。可按疑点返回 {readMore:[{id:'O1'或'D1',offset:UTF16位置}]}，最后必须返回 {assessment:非空字符串}，不要下指令或提出执行动作。",
            {
              challenge,
              materials,
              directory,
              facts: inputFacts(ctx.facts.slice(0, ctx.shownFacts)),
              coverage: io.gaps?.(ctx.domain, dedicatedReader ? one.source_id : undefined),
              reads,
              readRanges: reader.ranges,
            }
          )
        );
        validateScope();
        ctx.shownOriginals = materials.length;
        reader.displayed(materials, reads);
        if (answer.lookup.length || answer.readMore.length) await reader.read(answer, compact);
        else {
          check(answer.assessment, "独立复核未完成");
          assessment = answer.assessment;
        }
      }
      const extra = {
        independentAssessment: assessment,
        instruction: "请权衡独立反证后给出最终判断，不再请求复核。",
      };
      const verdict = await complete(await request(extra, compact), extra);
      check(verdict.challenge == null, "独立复核未完成");
      outcome = verdict;
    } catch (error) {
      io.signal?.throwIfAborted();
      const urgent = outcome.workDecisions.find(
        (d) => d.notify.urgency === "urgent" && d.notify.when === "now" && outcome.workOps[d.workIndex]
      );
      const work = urgent && outcome.workOps[urgent.workIndex];
      if (!outcome.alert && !work) {
        if (error instanceof ReadingBudget) throw error;
        throw new Error("独立复核未完成，保留判断进度");
      }
      // A missed intervention is irreversible. Issue the warning alone without
      // accepting the disputed facts, work changes or completion markers.
      ctx.reviewIncomplete = true;
      ctx.evidenceIssue = "独立复核未完成，已保留原件待核对";
      outcome = judgment.parse({
        alert: outcome.alert || urgent?.notify.reason || work?.title,
        quietOverride: outcome.alert ? outcome.quietOverride : urgent?.notify.quietOverride,
        citations: outcome.alert ? outcome.citations : work?.citations,
        factRefs: outcome.alert ? outcome.factRefs : (work?.factRefs ?? []),
        alertWindow: outcome.alertWindow,
      });
    }
  }
  await repairMemoryEvidence(
    store,
    ctx,
    outcome,
    async (extra) => complete(await request(extra, compact), extra),
    io.signal
  );
  let finishResearch: (() => void) | undefined;
  if (!additional && outcome.research) {
    const request = outcome.research;
    outcome = await researchEvent(
      store,
      io,
      ctx,
      outcome,
      async (extra) =>
        judgment.parse(
          await judgeResearch(store, io, ctx, { instruction: "", body: extra }, request.originalId)
        ),
      (finish) => {
        finishResearch = finish;
      }
    );
  }
  io.signal?.throwIfAborted();
  for (const f of ctx.facts.slice(0, ctx.shownFacts))
    check(
      store.db
        .prepare("SELECT 1 FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
        .get(f.fact_id),
      "判断依据已变化"
    );
  return { ...outcome, ...(finishResearch ? { finishResearch } : {}) };
}
function inputs(store: LoomLiteDb, io: LiteIO, domain: LiteDomain) {
  const limit = io.focus ? JSON.stringify(io.focus) : null;
  const scoped = io.watch ? JSON.stringify(io.watch.sources) : null;
  const rows = store.db
    .prepare(
      "SELECT o.*,s.category" +
        pendingWhere +
        " AND (? IS NULL OR o.source_id IN (SELECT value FROM json_each(?)) OR o.original_id IN (SELECT value FROM json_each(?))) AND (? IS NULL OR o.source_id IN (SELECT value FROM json_each(?))) AND (? IS NOT NULL OR COALESCE(json_extract(o.metadata_json,'$.deferredUntil'),0)<=?) ORDER BY COALESCE(json_extract(o.metadata_json,'$.failCount'),0) ASC,o.observed_at,o.rowid LIMIT 256"
    )
    .all(
      domain,
      io.now,
      scoped,
      scoped,
      JSON.stringify(io.watch?.ids ?? []),
      limit,
      limit,
      io.focus && !io.batched ? limit : null,
      io.now
    ) as unknown as Original[];
  if (
    io.batched &&
    !rows.some(
      (o) =>
        io.now - (JSON.parse(o.metadata_json).queuedAt ?? o.observed_at) >= (o.fast_wake ? 90000 : 300000)
    )
  )
    return [];
  return rows;
}
const MAX_ORIGINAL_FAILURES = 3;
const DEFER_FAILED_ORIGINAL_MS = 6 * 3600000;
function recordOriginalFailure(store: LoomLiteDb, originalId: string, now: number, automatic = true) {
  const row = store.db.prepare("SELECT metadata_json FROM originals WHERE original_id=?").get(originalId);
  if (!row) return;
  let prev = 0;
  try {
    prev = Number(JSON.parse(String(row.metadata_json))?.failCount ?? 0);
  } catch {
    prev = 0;
  }
  const next = prev + 1;
  const delay = next >= MAX_ORIGINAL_FAILURES ? DEFER_FAILED_ORIGINAL_MS : automatic ? 60000 : 0;
  store.db
    .prepare(
      "UPDATE originals SET metadata_json=json_set(metadata_json,'$.failCount',?,'$.deferredUntil',?) WHERE original_id=? AND ingest_status='pending'"
    )
    .run(next, now + delay, originalId);
}
export async function runLoom(store: LoomLiteDb, io: LiteIO) {
  const issues: string[] = [];
  let published = 0;
  const isDedicated = (o: Original) => Boolean(io.readerSources?.has(o.source_id));
  for (const domain of ["work", "personal"] as const) {
    const transitions = activateChanges(store, io, domain);
    const pending = inputs(store, io, domain);
    let incomplete = false;
    const cursor = "review:" + domain;
    const since = Number(
      store.db.prepare("SELECT last_synced_at FROM sources_cursor WHERE source_id=?").get(cursor)
        ?.last_synced_at ?? 0
    );
    const reviewedSources = new Set<string>();
    let batches = 0;
    let maxBatchLen = 28;
    while (pending.length && available(io) > 0 && batches++ < 16) {
      io.refreshNow?.();
      let size = 0;
      const take: Original[] = [];
      while (
        pending.length &&
        take.length < maxBatchLen &&
        (!take.length ||
          ((take[0].category === "agent_decision") === (pending[0].category === "agent_decision") &&
            isDedicated(take[0]) === isDedicated(pending[0]) &&
            (!isDedicated(take[0]) || take[0].source_id === pending[0].source_id))) &&
        (size + pending[0].raw_text.length <= 48000 ||
          !take.length ||
          take.some(
            (o) => o.source_id === pending[0].source_id && o.external_object === pending[0].external_object
          ))
      ) {
        const o = pending.shift()!;
        take.push(o);
        size += o.raw_text.length;
      }
      maxBatchLen = 28;
      const ctx = makeContext(store, io, domain, take);
      const correction = take.some((o) => o.category === "agent_decision");
      if (correction && !ctx.works.length) {
        store.db
          .prepare(
            "UPDATE originals SET ingest_status='processed' WHERE original_id IN (SELECT value FROM json_each(?))"
          )
          .run(JSON.stringify(take.map((o) => o.original_id)));
        continue;
      }
      const progress = correction ? undefined : new ReadingProgress(take);
      try {
        const out = await evaluate(
          store,
          { ...io, sourceEvents: io.sourceEvents?.filter((e) => !reviewedSources.has(e.source)) },
          ctx,
          correction
            ? {
                instruction:
                  "本人已更正记忆或撤销更正，依据当前有效记录只重核关联工作。不要再提取记忆、创建其他工作或重复提醒。",
                body: {},
              }
            : undefined,
          progress,
          (pending.length || take.length > 1) && available(io) > 1 ? 1 : 0
        );
        if (correction) {
          out.memoryOps = [];
          out.alert = undefined;
        }
        store.tx(() => {
          out.finishResearch?.();
          if (ctx.reviewIncomplete) {
            commitEvaluation(store, { ...ctx, pending: [] }, io, out);
            progress?.resume(store.db);
            for (const o of take) recordOriginalFailure(store, o.original_id, io.now);
            return;
          }
          commitEvaluation(store, ctx, io, out);
          if (progress) {
            const unfinished = progress.save(store.db, io.now, out.stopReading);
            const ids = take.map((o) => o.original_id).filter((id) => !unfinished.has(id));
            if (!ids.length) return;
            store.db
              .prepare(
                "UPDATE originals SET metadata_json=json_set(metadata_json,'$.reviewPending',?) WHERE active=1 AND original_id IN (SELECT value FROM json_each(?))"
              )
              .run(io.review && !isDedicated(take[0]) ? key("review", ids) : 1, JSON.stringify(ids));
            store.source({
              source_id: cursor,
              domain,
              category: "agent_decision",
              collection_state: "paused",
              last_synced_at: since || io.now,
            });
          }
        });
        if (ctx.evidenceIssue) issues.push(ctx.evidenceIssue);
        if (ctx.reviewIncomplete) {
          incomplete = true;
          continue;
        }
        if (!correction) {
          queueUpdates(store, io, ctx, out);
          for (const o of take) {
            reviewedSources.add(o.source_id);
            io.onReviewed?.(o.source_id);
          }
        }

        if (out.workOps.length) io.onChange?.();
      } catch (e) {
        io.signal?.throwIfAborted();
        progress?.resume(store.db);
        const isolated =
          e instanceof ReadingBudget || e instanceof ReadingStalled
            ? take.filter((o) => progress?.requestedDuringRead(o))
            : [];
        if (isolated.length) pending.unshift(...take.filter((o) => !isolated.includes(o)));
        else if (take.length > 1 && (isOverflowError(e) || isValidationOrModelOutputError(e))) {
          const half = Math.ceil(take.length / 2);
          pending.unshift(...take);
          maxBatchLen = half;
          continue;
        }
        incomplete = true;
        if (e instanceof ReadingBudget) {
          // Let the remaining batch use its reserved budget. Rotate these
          // unfinished inputs behind it on the next wake without counting a fault.
          for (const o of isolated.length ? isolated : take)
            store.db
              .prepare(
                "UPDATE originals SET metadata_json=json_set(metadata_json,'$.deferredUntil',?) WHERE original_id=? AND ingest_status='pending'"
              )
              .run(io.now + 60000, o.original_id);
        } else {
          const automatic = !!(io.batched || io.clock || io.review || io.localAlarmClock);
          for (const o of isolated.length ? isolated : take)
            recordOriginalFailure(store, o.original_id, io.now, automatic);
        }
        issues.push(e instanceof Error ? e.message : "本批分析未完成");
      }
    }
    if (pending.length) issues.push("仍有原件待处理，已保留进度");
    if (!incomplete && !pending.length && available(io) > 0) {
      try {
        const reviewIO = {
          ...io,
          sourceEvents: io.sourceEvents?.filter((e) => !reviewedSources.has(e.source)),
          review: io.review && since > 0,
        };
        const problem = await reviewChanges(store, reviewIO, domain, transitions, makeContext, evaluate);
        if (problem) issues.push(problem);
      } catch (err) {
        io.signal?.throwIfAborted();
        issues.push(err instanceof Error ? err.message : "复核未完成");
      }
    }
  }
  io.signal?.throwIfAborted();
  if (available(io) > 0) await runResearchChecks(store, io, issues, judgeResearch);
  let urgent = false,
    quietOverride = false;
  published += await runSchedule(
    store,
    {
      ...io,
      onUrgentPublished: (override) => {
        urgent = true;
        quietOverride ||= override;
      },
    },
    issues
  );
  return { issues, published, ...(urgent ? { urgent: true, quietOverride } : {}) };
}
