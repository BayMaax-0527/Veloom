import { check } from "../core/Contracts.js";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import {
  ask,
  inputFacts,
  inputOriginal,
  inputWork,
  materials,
  permitted,
  refsOf,
  type Fact,
  type LiteIO,
  type Original,
  type Work,
} from "./LoomWork.js";
import { commitDecisions, collectRefs, decisions, byRef, type Context } from "./LoomDecisions.js";
import { publishObservation, runSchedule } from "./LoomSchedule.js";
import { searchLoom } from "./LoomSearch.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
export type { LiteIO } from "./LoomWork.js";

const understand = [
  "读完这批新增资料，结合背景独立判断要记住什么、判断有何改变、推进哪些具体工作、何时告知、可提前准备什么。默认静默。所有承诺分开判断，群发要求结合本人角色，办公通知看实质。核对同一组织、职责、生效时点、反证和本人纠偏。核实完成要求，知悉、准备、已提交、对方签收不能混淆。一个线程可有多项独立责任，更新原工作用 W 编号，避免重复登记。同主题不等于同责任。仅有制度、背景或旁观信息时只记忆，禁止给用户编造检查制度、确认信息或跟进他人的责任。工作变为等对方时改为 awaiting_other。非本人责任或假设不凭空创建工作。发现切实重大风险可只给 alert。偏好限对象和场景。时间按资料时点和时区理解，只有日期保留 dueText，不推测具体时刻。涉及潜在泄密明确 sensitive。",
  "只返回有实质增量的 JSON，格式 {memoryOps:[],workOps:[],workDecisions:[],alert?:string,citations?:[],factRefs?:[],lookup?:[] }。资料编号仅用本次 O1 等，citations 必须为 [{originalId:'O1',quote:'逐字原文短句'}]。如有结论需核实、且可能改变本轮判断，lookup 可填最多3个明确的 O 编号请求补原文，否则省略。",
  "memoryOps 各项 {op:'add'|'update'|'correct'|'withdraw',factKind:'event'|'decision'|'constraint'|'preference'|'hypothesis',basisKind:'evidence'|'owner'|'inferred',topicKey,narrative,tagsText,scopeTarget?,supersessionKey?,previousFactId?,validFrom?,invalidAt?,citations}。factRefs 和 previousFactId 只能引用输入 facts 中已有的 F 编号，没有输入事实就留空，不能引用本次新建记忆。同一维度在不同时段生效的制度要分别输出为独立事实并使用相同 supersessionKey，不能合写。区分申请与批复。只有真正替代的同一维度使用同一 supersessionKey。validFrom 为实际生效时间。撤销旧推测用 withdraw 指明 previousFactId:'F1' 和新证据。保留值得跟进的进展，聚合重复信息。",
  "workOps 各项 {existingWorkId:'W1'或null,itemKind:'owner_todo'|'awaiting_other'|'standing_watch',progressState:'open'|'acknowledged'|'in_progress'|'done'|'cancelled',title,topicKey,progressNote,dueText?,dueAt?,timeZone?,checkAt?,condition?,counterpartyRef?,fileRef?,sensitive?,citations,factRefs?:['F1']}。counterpartyRef 指明对方发来的 O 编号，fileRef 指工作区文件的 O 编号。不要填地址或路径。条件提醒给出 condition 和 checkAt。所有时间为含时区的 ISO 8601，timeZone 用 IANA。记忆和工作分别提供原件引用。引用制度、职责判断时添加 factRefs，只能使用输入 facts 已列出的 F 编号。新提取的记忆尚无编号，直接引用原件。",
  "每个需准备或提醒的工作给一条 workDecisions {workIndex:从0开始的workOps下标,notify:{when:'now'|'next_digest'|'later'|'never',at?,urgency:'urgent'|'normal',reason:给本人看的简明变化和需要决定的内容},prepare:{when:'now'|'later'|'never',at?,neededFacets:['advice','filePlans','replyDrafts']}}。按实际需要选择切面。当有真实文件且能低成本具体修订时，主动选 filePlans 和 fileRef，为每个可行方向做可核实的隔离预览，尚未拍板也可准备，不代表应用。later 必须含 at。只有当天截止或线上故障可 urgent。准备与告知独立。紧急缺件先通知，常规材料可静默先做。不要为展示通知制造工作。alert 时附顶层 citations 或 factRefs。",
].join("\n");

export function makeContext(
  store: LoomLiteDb,
  io: LiteIO,
  domain: LiteDomain,
  pending: Original[],
  question?: string
) {
  const db = store.db;
  const works = (
    db
      .prepare(
        "SELECT * FROM work_items WHERE domain=? ORDER BY (progress_state NOT IN ('done','cancelled')) DESC,updated_at DESC LIMIT 160"
      )
      .all(domain) as unknown as Work[]
  ).filter((w) => permitted(db, w));
  const topics = [...new Set(pending.flatMap((p) => [p.title, p.actor_name]).filter(Boolean))];
  const q = question || topics.slice(0, 5).join(" ");
  const hits = q ? searchLoom(db, q, { domain, at: io.now, knownAt: io.now, external: true, limit: 20 }) : [];
  const facts = (
    db
      .prepare(
        "SELECT * FROM narrative_facts WHERE domain=? AND created_at<=? AND (recorded_until IS NULL OR recorded_until>?) AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?) ORDER BY (basis_kind='owner') DESC,(fact_kind IN ('constraint','decision')) DESC,created_at DESC LIMIT 200"
      )
      .all(domain, io.now, io.now, io.now, io.now) as unknown as Fact[]
  ).filter((f) => permitted(db, f));
  if (pending.some((o) => o.category === "agent_decision" && o.ingest_status === "pending")) {
    // A correction has already invalidated the old plan. Revisit only work linked to that correction.
    const ids = new Set(pending.map((o) => o.original_id));
    works.splice(0, works.length, ...works.filter((w) => refsOf(w).some((r) => ids.has(r.originalId))));
  }
  const rank = new Set(hits.map((h) => h.id));
  const picked = facts.sort((a, b) => Number(rank.has(b.fact_id)) - Number(rank.has(a.fact_id))).slice(0, 32);
  const last = (
    db
      .prepare(
        "SELECT * FROM narrative_facts WHERE domain=? AND recorded_until IS NULL AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?) AND created_at<=? ORDER BY created_at DESC LIMIT 24"
      )
      .all(domain, io.now, io.now, io.now) as unknown as Fact[]
  ).filter((f) => permitted(db, f));
  for (const f of last) if (!picked.some((v) => v.fact_id === f.fact_id)) picked.push(f);
  const related = (w: Work) =>
    pending.some(
      (o) =>
        (o.thread_key && o.thread_key === w.thread_key) ||
        (o.actor_id && o.actor_id === w.counterparty_id) ||
        refsOf(w).some((r) => r.originalId === o.original_id)
    );
  const chosen = works.sort((a, b) => Number(related(b)) - Number(related(a))).slice(0, 40);
  for (const hit of hits.filter((h) => h.kind === "fact" && !picked.some((f) => f.fact_id === h.id))) {
    const f = db.prepare("SELECT * FROM narrative_facts WHERE fact_id=?").get(hit.id) as unknown as Fact;
    if (f) picked.push(f);
  }
  const refs = hits
    .flatMap((h) => (h.kind === "original" ? [{ originalId: h.id }] : []))
    .concat(
      chosen.filter(related).flatMap((w) => refsOf(w)),
      picked.flatMap((f) => refsOf(f))
    );
  const dedicatedSourceId =
    pending.length > 0 &&
    pending.every((o) => o.source_id === pending[0].source_id) &&
    io.readerSources?.has(pending[0].source_id)
      ? pending[0].source_id
      : undefined;
  const context = materials(db, domain, refs)
    .filter(
      (o) =>
        o.active &&
        !pending.some((p) => p.original_id === o.original_id) &&
        o.ingest_status !== "pending" &&
        o.observed_at <= io.now &&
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
  } satisfies Context;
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
    msg.includes("模型输出不符合约定") ||
    msg.includes("模型没有返回判断") ||
    msg.includes("模型未返回完整 JSON") ||
    msg.includes("模型引用的编号") ||
    msg.includes("缺少记忆原件") ||
    msg.includes("工作缺少可核对的依据")
  );
}

export async function evaluate(
  store: LoomLiteDb,
  io: LiteIO,
  ctx: Context,
  additional?: { instruction: string; body: unknown }
) {
  const one = ctx.pending[0];
  const dedicatedReader =
    !additional &&
    !!one &&
    one.category !== "agent_decision" &&
    Boolean(io.readerSources?.has(one.source_id)) &&
    ctx.pending.every((o) => o.source_id === one.source_id);
  const light =
    dedicatedReader ||
    (!additional &&
      !io.review &&
      !!one &&
      one.category !== "agent_decision" &&
      ctx.os.every((o) => o.source_id === one.source_id) &&
      ((!ctx.facts.length && !ctx.works.length) || Boolean(io.hasLightModel)));
  const request = async (extra?: unknown, compact = false) => {
    const pendingTotal = compact ? 20000 : 48000;
    const contextCap = compact ? 500 : 1000;
    const maxContextCount = compact ? 6 : 18;
    const osSlice = compact
      ? [...ctx.pending, ...ctx.os.slice(ctx.pending.length, ctx.pending.length + maxContextCount)]
      : ctx.os;
    const factsSlice = compact ? inputFacts(ctx.facts.slice(0, 16), 400, 10000) : inputFacts(ctx.facts);
    const worksSlice = compact ? ctx.works.slice(0, 20) : ctx.works;
    const result = await ask(
      io,
      light ? "S1" : "S2",
      understand +
        "\n" +
        (additional?.instruction ?? "") +
        (io.review && !dedicatedReader
          ? "\n合并回顾近期不同主题的变化。检查跨来源累积的机会、风险和反证，避免跨部门误连。证据不足只保留假设。"
          : ""),
      {
        newCount: ctx.pending.length,
        gaps: io.gaps?.(ctx.domain),
        materials: osSlice.map((o, i) =>
          inputOriginal(
            o,
            "O" + (i + 1),
            i < ctx.pending.length
              ? Math.min(pendingTotal, Math.max(2400, Math.floor(pendingTotal / ctx.pending.length)))
              : contextCap
          )
        ),
        facts: factsSlice,
        works: worksSlice.map((w, i) => inputWork(w, "W" + (i + 1))),
        conversation: additional?.body,
        extra,
      },
      light ? one.source_id : undefined
    );
    const emptyNoop =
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
            "alert" in result ||
            (additional && ("answer" in result || "setting" in result)))),
      "模型没有返回判断，原件保留待处理"
    );
    const checked = decisions.safeParse(result);
    if (!checked.success)
      throw new Error(
        "模型输出不符合约定 " +
          checked.error.issues
            .slice(0, 3)
            .map((i) => i.path.join(".") + " " + i.message)
            .join("，")
      );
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
  if (outcome.lookup.length) {
    const selected = outcome.lookup.map((id) => byRef(ctx.os, "O", id));
    const ids = selected.map((o) => o.original_id);
    const fresh = (await io.lookup?.(ids)) ?? [];
    const extra = selected.map((o, i) => ({
      id: outcome.lookup[i],
      text: (fresh.find((x) => x.originalId === o.original_id)?.text ?? o.raw_text).slice(
        0,
        compact ? 8000 : 16000
      ),
      gap: fresh.find((x) => x.originalId === o.original_id)?.gap,
    }));
    outcome = await request(extra, compact);
  }
  io.signal?.throwIfAborted();
  for (const f of ctx.facts)
    check(
      store.db
        .prepare("SELECT 1 FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
        .get(f.fact_id),
      "判断依据已变化"
    );
  return outcome;
}
function inputs(store: LoomLiteDb, io: LiteIO, domain: LiteDomain) {
  const limit = io.focus ? JSON.stringify(io.focus) : null;
  const rows = store.db
    .prepare(
      "SELECT o.*,s.category FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.domain=? AND o.active=1 AND o.ingest_status='pending' AND o.observed_at<=? AND s.collection_state='active' AND s.access_tier='full' AND (? IS NULL OR o.source_id IN (SELECT value FROM json_each(?))) AND (? IS NOT NULL OR COALESCE(json_extract(o.metadata_json,'$.deferredUntil'),0)<=?) ORDER BY COALESCE(json_extract(o.metadata_json,'$.failCount'),0) ASC,o.fast_wake DESC,o.observed_at,o.rowid LIMIT 256"
    )
    .all(domain, io.now, limit, limit, limit, io.now) as unknown as Original[];
  if (
    io.batched &&
    rows.reduce((n, o) => n + o.est_tokens, 0) < 1500 &&
    !rows.some((o) => io.now - o.observed_at >= (o.fast_wake ? 90000 : 1500000))
  )
    return [];
  return rows;
}
const MAX_ORIGINAL_FAILURES = 3;
const DEFER_FAILED_ORIGINAL_MS = 6 * 3600000;
function recordOriginalFailure(store: LoomLiteDb, originalId: string, now: number) {
  const row = store.db.prepare("SELECT metadata_json FROM originals WHERE original_id=?").get(originalId);
  if (!row) return;
  let prev = 0;
  try {
    prev = Number(JSON.parse(String(row.metadata_json))?.failCount ?? 0);
  } catch {
    prev = 0;
  }
  const next = prev + 1;
  if (next >= MAX_ORIGINAL_FAILURES) {
    store.db
      .prepare(
        "UPDATE originals SET fast_wake=0, metadata_json=json_set(metadata_json,'$.failCount',?,'$.deferredUntil',?) WHERE original_id=?"
      )
      .run(next, now + DEFER_FAILED_ORIGINAL_MS, originalId);
  } else {
    store.db
      .prepare(
        "UPDATE originals SET metadata_json=json_set(metadata_json,'$.failCount',?) WHERE original_id=?"
      )
      .run(next, originalId);
  }
}
export async function runLoom(store: LoomLiteDb, io: LiteIO) {
  const issues: string[] = [];
  let published = 0;
  const isDedicated = (o: Original) => Boolean(io.readerSources?.has(o.source_id));
  for (const domain of ["work", "personal"] as const) {
    const pending = inputs(store, io, domain);
    const cursor = "review:" + domain;
    const since = Number(
      store.db.prepare("SELECT last_synced_at FROM sources_cursor WHERE source_id=?").get(cursor)
        ?.last_synced_at ?? 0
    );
    const reviewOnly = !!io.review && !pending.length && since > 0;
    let batches = 0;
    let maxBatchLen = 28;
    while ((pending.length || (reviewOnly && !batches)) && batches++ < 16) {
      let size = 0;
      const take: Original[] = [];
      while (
        pending.length &&
        take.length < maxBatchLen &&
        (!take.length ||
          ((take[0].category === "agent_decision") === (pending[0].category === "agent_decision") &&
            isDedicated(take[0]) === isDedicated(pending[0]) &&
            (!isDedicated(take[0]) || take[0].source_id === pending[0].source_id))) &&
        (size + pending[0].raw_text.length <= 48000 || !take.length)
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
      if (reviewOnly && !ctx.facts.length && !ctx.works.length) {
        store.db.prepare("UPDATE sources_cursor SET last_synced_at=0 WHERE source_id=?").run(cursor);
        break;
      }
      try {
        const out = await evaluate(
          store,
          io,
          ctx,
          correction
            ? {
                instruction:
                  "本人已更正记忆或撤销更正，依据当前有效记录只重核关联工作。不要再提取记忆、创建其他工作或重复提醒。",
                body: {},
              }
            : reviewOnly
              ? {
                  instruction: "没有新原件，仅回顾上次以来已发生变化的事实和工作。不要重复建工作或重复汇报。",
                  body: { since: new Date(since).toISOString() },
                }
              : undefined
        );
        if (correction) {
          out.memoryOps = [];
          out.alert = undefined;
        }
        if (reviewOnly)
          check(
            out.workOps.every((w) => w.existingWorkId),
            "复核结果缺少原工作编号"
          );
        const refs = collectRefs(ctx, out.citations, out.factRefs);
        store.tx(() => {
          commitDecisions(store, ctx, out);
          if (io.review || out.memoryOps.length || out.workOps.length)
            store.source({
              source_id: cursor,
              domain,
              category: "agent_decision",
              collection_state: "paused",
              last_synced_at: io.review ? 0 : since || io.now,
            });
          const linkedWork = new Set(
            out.workOps.flatMap((w) =>
              collectRefs(ctx, w.citations, w.factRefs ?? []).map((c) => c.originalId)
            )
          );
          if (out.alert && (!linkedWork.size || refs.some((c) => !linkedWork.has(c.originalId)))) {
            const linked = store.db
              .prepare(
                "SELECT fact_id FROM narrative_facts WHERE domain=? AND created_at=? AND fact_kind='hypothesis'"
              )
              .all(domain, io.now);
            const related = linked.map((r) => String(r.fact_id));
            const evidence = refs.length
              ? refs
              : out.memoryOps
                  .filter((f) => f.factKind === "hypothesis")
                  .flatMap((f) => collectRefs(ctx, f.citations));
            publishObservation(
              store,
              io,
              domain,
              out.alert,
              evidence.map((r) => (related.length === 1 ? { ...r, factId: related[0] } : r))
            );
          }
        });
        if (
          take.some(
            (o) => o.raw_text.length > Math.min(48000, Math.max(4800, Math.floor(48000 / take.length)))
          )
        )
          issues.push("长原件只处理了部分正文，已保留原件供核对");
        if (out.workOps.length) io.onChange?.();
      } catch (e) {
        io.signal?.throwIfAborted();
        if (take.length > 1 && (isOverflowError(e) || isValidationOrModelOutputError(e))) {
          const half = Math.ceil(take.length / 2);
          pending.unshift(...take);
          maxBatchLen = half;
          continue;
        }
        if (take.length === 1 && (isOverflowError(e) || isValidationOrModelOutputError(e))) {
          recordOriginalFailure(store, take[0].original_id, io.now);
          issues.push(e instanceof Error ? e.message : "本批分析未完成");
          continue;
        }
        issues.push(e instanceof Error ? e.message : "本批分析未完成");
        break;
      }
    }
    if (pending.length) issues.push("仍有原件待处理，已保留进度");
  }
  io.signal?.throwIfAborted();
  published += await runSchedule(store, io, issues);
  return { issues, published };
}
