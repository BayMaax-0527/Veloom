import { askDraft } from "./LoomDraftReading.js";
import { extractTargetHints, selectApplicableFacts, serializeBudgetedFacts } from "./LoomContextSelection.js";
import { isPreferenceStopped } from "./LoomPreference.js";
import { reviewable } from "./LoomFactReview.js";
import { z } from "zod";
import { check, key } from "../core/Contracts.js";
import type { LiteCitation, LiteFacets, LiteFilePlan, LiteReplyDraft } from "@veloom/shared/LoomLite.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import { byRef, sensitivity, uniqueRefs } from "./LoomDecisions.js";
import {
  active,
  currentCard,
  displayState,
  dueLabel,
  getWork,
  handEdits,
  sensitivityNotes,
  inputOriginal,
  inputWork,
  materials,
  parse,
  permitted,
  productSnapshot,
  refsOf,
  saveSteps,
  steps,
  type Card,
  type Fact,
  type LiteIO,
  type Original,
  type Work,
} from "./LoomWork.js";

const text = z.string().trim().min(1).max(6000);
const tiny = z.string().min(1).max(150);
const advice = z.object({
  summary: text.nullish(),
  steps: z.array(text).max(15).nullish(),
  options: z
    .array(z.object({ id: tiny, title: text }))
    .max(8)
    .nullish(),
});
const file = z.object({
  id: tiny.nullish(),
  title: tiny.nullish(),
  optionId: tiny.nullish(),
  fileRef: tiny,
  intent: z.discriminatedUnion("op", [
    z.object({ op: z.literal("move_detail"), rowRef: tiny, destinationSheet: tiny }),
    z.object({
      op: z.literal("replace_text"),
      before: z.string().min(1).max(4000),
      after: z.string().max(4000),
    }),
  ]),
});
const reply = z.object({
  id: tiny.nullish(),
  sourceRef: tiny,
  bodyText: text,
  subject: z.string().max(400).nullish(),
  attachmentRefs: z.array(tiny).max(10).nullish(),
});
const proposed = z.object({
  proactiveMessageMd: text.nullish(),
  card: z.object({
    title: text,
    statusBadge: tiny.nullish(),
    facets: z.object({
      advice: advice.nullish(),
      filePlans: z.array(z.unknown()).max(10).nullish(),
      replyDrafts: z.array(z.unknown()).max(12).nullish(),
      sensitive: sensitivity(400),
    }),
  }),
});
const instruction =
  "基于当前工作，准备可供本人审阅的内容。只处理本卡所列的一项具体责任，即使同一线程含其他工作，也不要代替其他工作表态。仅做 neededFacets 所需部分。没有能力核实的内容说明缺口。高返工成本只给简短提纲、利弊和待决定项。没有拍板时回信仅询问或中性陈述，不写已执行、已附文件或替用户承诺。对每位收件人分别拟稿，sourceRef 只能选择 replyTargets 所列的来件 O 编号，缺少对象时跳过对应回信并说明缺口，voice 仅供措辞参考。涉及敏感信息在 sensitive 填写醒目范围提示，不混进正文。含 sheets 的工作簿只允许 move_detail（引用行内原样 rowRef 及全新目标工作表名），禁止 replace_text。含 text 的文档才允许 replace_text，before 必须是原文非空且唯一的片段。若不需修改则忽略对应计划。文件只能引用已读 files 中的 O 编号与该版本 rowRef，禁止填路径、执行参数或核验状态。对有选项的修改必须填写 optionId，与 advice.options 对应。用 JSON 返回 {proactiveMessageMd,card:{title,statusBadge,facets:{sensitive?,advice?:{summary,steps?:string[],options?:[{id,title}]},filePlans?:[{title,optionId?,fileRef,intent:{op:'move_detail',rowRef,destinationSheet}或{op:'replace_text',before,after}}],replyDrafts?:[{sourceRef,subject,bodyText,attachmentRefs:[]}]}}}。尽量简短，数字按原文币种单位复算。用户要求修改时以之前版本为基础，勿丢其他产物。";
export function saveCard(
  store: LoomLiteDb,
  w: Work,
  now: number,
  facets: LiteFacets,
  refs: LiteCitation[],
  summary: string,
  badge?: string,
  title?: string
) {
  const { db } = store;
  const live = getWork(db, w.work_id);
  check(
    live?.revision === w.revision && active(live) && permitted(db, live, false),
    "这件工作已更新，请重新查看"
  );
  const card = currentCard(db, w.work_id);
  check(!card || card.work_revision === w.revision, "卡片版本已变化");
  const data = JSON.stringify(facets);
  const snap = JSON.stringify(productSnapshot(facets));
  if (card) {
    const saved = parse<LiteFacets>(card.initial_snap_json);
    for (const k of ["replyDrafts", "filePlans"] as const) {
      const prev = saved[k] ?? [];
      Object.assign(saved, { [k]: facets[k]?.map((p) => prev.find((x) => x.id === p.id) ?? p) ?? prev });
    }
    db.prepare(
      "UPDATE work_cards SET facets_json=?,initial_snap_json=?,citations_json=?,prepared_summary=?,title=?,status_badge=?,updated_at=? WHERE card_id=?"
    ).run(
      data,
      JSON.stringify(saved),
      JSON.stringify(refs),
      summary,
      title || card.title,
      badge || card.status_badge,
      now,
      card.card_id
    );
    return card.card_id;
  }
  return store.card(
    {
      domain: w.domain,
      work_id: w.work_id,
      work_revision: w.revision,
      dedupe_key: key(w.domain, w.work_id, w.revision),
      title: title || w.title,
      status_badge: badge || displayState(w),
      due_label: dueLabel(w),
      prepared_summary: summary,
      facets_json: data,
      initial_snap_json: snap,
      citations_json: JSON.stringify(refs),
    },
    now
  );
}
export async function prepareWork(store: LoomLiteDb, io: LiteIO, w: Work) {
  const db = store.db;
  check(active(w) && reviewable(db, w), "工作材料仅本机可用或已失效");
  const refs = refsOf(w);
  const originals = materials(db, w.domain, refs);
  const s = steps(w);
  const needs = new Set(s.facets);
  const files: Record<string, unknown> = {};
  const gaps: string[] = [];
  if (needs.has("filePlans") && io.readFile) {
    for (const [i, o] of originals.entries()) {
      if (o.category !== "workspace" || !o.active || Object.keys(files).length >= 5) continue;
      if (w.target_file_path && o.locator !== w.target_file_path) continue;
      const ref = "O" + (i + 1);
      try {
        const file = (await io.readFile(o.original_id)) as Record<string, unknown>;
        files[ref] = { ...file, fileRef: ref, allowedIntent: file.sheets ? "move_detail" : "replace_text" };
      } catch {
        gaps.push(o.title + " 当前无法核实，未生成修改操作");
      }
    }
  }
  const current = currentCard(db, w.work_id);
  const previous =
    current && current.facets_json !== "{}" && current.initial_snap_json && current.initial_snap_json !== "{}"
      ? current
      : (db
          .prepare(
            "SELECT * FROM work_cards WHERE work_id=? AND card_id<>? ORDER BY created_at DESC,rowid DESC LIMIT 1"
          )
          .get(w.work_id, current?.card_id ?? "") as unknown as Card | undefined);
  if (current && !reviewable(db, current)) {
    const edited = handEdits(parse<LiteFacets>(current.facets_json));
    check(!edited, "手稿依赖的来源暂不可用，已保留原稿");
  }
  const previousFacets =
    previous && reviewable(db, previous) ? parse<LiteFacets>(previous.facets_json) : undefined;
  const prior = previous === current || !previousFacets ? previousFacets : handEdits(previousFacets);
  const edits = prior?.replyDrafts?.some((d) => d.edited) || prior?.filePlans?.some((p) => p.edited);
  const replyTargets = originals.flatMap((o, i) => {
    if (!o.active || o.origin_class === "owner") return [];
    if (o.category === "mail") {
      return o.actor_id || o.actor_name ? ["O" + (i + 1)] : [];
    }
    if (o.category === "cli" || o.category === "mcp") {
      const dispatch = JSON.parse(o.metadata_json).dispatch as
        | { pluginId?: string; actionName?: string; targetLabel?: string }
        | undefined;
      return dispatch?.pluginId?.trim() && dispatch?.actionName?.trim() ? ["O" + (i + 1)] : [];
    }
    return [];
  });
  const people = originals
    .filter((o) => ["mail", "cli", "mcp"].includes(o.category) && o.actor_id)
    .map((o) => o.actor_id);
  const voice: Original[] = [];
  if (needs.has("replyDrafts"))
    for (const who of new Set(people)) {
      if (voice.length >= 9) break;
      const person = originals.find((o) => o.actor_id === who)!;
      const target = db
        .prepare(
          "SELECT json_extract(metadata_json,'$.mail.account') account FROM originals WHERE original_id=?"
        )
        .get(person.original_id);
      const same = String(target?.account ?? "");
      const rows = db
        .prepare(
          "SELECT o.*,s.category FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.domain=? AND s.access_tier='full' AND s.collection_state='active' AND o.domain=s.domain AND o.origin_class='owner' AND o.recipient_scope=? AND o.active=1 AND (o.source_id=? OR (?<>'' AND json_extract(o.metadata_json,'$.mail.account')=?)) ORDER BY occurred_at DESC LIMIT 3"
        )
        .all(w.domain, who, person.source_id, same, same);
      voice.push(...(rows as unknown as Original[]));
    }
  const applicable = selectApplicableFacts(db, {
    domain: w.domain,
    now: io.now,
    visible: (f) => reviewable(db, f),
    hits: [],
    targets: extractTargetHints(originals, [w], people),
    maxGeneralFacts: 16,
  });
  const topicAndCited = (
    db
      .prepare(
        "SELECT * FROM narrative_facts WHERE domain=? AND recorded_until IS NULL AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?) AND (topic_key=? OR fact_id IN (SELECT value FROM json_each(?))) ORDER BY (topic_key=?) DESC,(basis_kind='owner') DESC, created_at DESC LIMIT 32"
      )
      .all(
        w.domain,
        io.now,
        io.now,
        w.topic_key,
        JSON.stringify(refs.map((r) => r.factId).filter(Boolean)),
        w.topic_key
      ) as unknown as Fact[]
  ).filter((f) => reviewable(db, f) && !isPreferenceStopped(f));
  const factMap = new Map<string, Fact>();
  for (const f of [...applicable.facts.slice(0, applicable.priorityRuleCount), ...topicAndCited]) {
    if (!factMap.has(f.fact_id)) factMap.set(f.fact_id, f);
  }
  const facts = [...factMap.values()];
  const budgetedFacts = serializeBudgetedFacts(facts, {
    priorityCount: applicable.priorityRuleCount,
  });
  const omittedRuleCount = applicable.omittedRuleCount + budgetedFacts.omittedPriorityCount;
  if (omittedRuleCount > 0) {
    gaps.push(
      `存在 ${omittedRuleCount} 条超出预算的本人硬约束未纳入本轮拟稿${
        applicable.omittedRuleTopics.length ? `（${applicable.omittedRuleTopics.join("、")}）` : ""
      }，已暂停自动生成可直接交付的草稿，请先核实`
    );
  }
  // Re-check after asynchronous file reads and before every continuation.
  const checkInputs = () => {
    check(getWork(db, w.work_id)?.revision === w.revision && reviewable(db, w), "工作依据已变化");
    if (previous && previousFacets) check(reviewable(db, previous), "旧稿权限已变化");
    check(
      facts.every(
        (f) =>
          reviewable(db, f) &&
          db
            .prepare("SELECT 1 FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
            .get(f.fact_id)
      ),
      "记忆依据已变化"
    );
    check(
      voice.every((o) =>
        db
          .prepare(
            "SELECT 1 FROM originals o JOIN sources_cursor s USING(source_id) WHERE original_id=? AND o.active=1 AND o.domain=s.domain AND o.domain=? AND s.access_tier='full' AND s.collection_state='active'"
          )
          .get(o.original_id, w.domain)
      ),
      "口吻样本的权限已变化"
    );
  };
  const model = proposed.parse(
    await askDraft(
      {
        ...io,
        infer: (request) => {
          checkInputs();
          return io.infer(request);
        },
      },
      instruction,
      {
        work: inputWork(w, "W1"),
        neededFacets: [...needs],
        replyTargets,
        originals: originals.map((o, i) => inputOriginal(o, "O" + (i + 1))),
        files,
        gaps,
        voice: voice.map((o) => ({ to: o.recipient_scope, text: o.raw_text.slice(0, 650) })),
        facts: budgetedFacts.items.map((item) => item.payload),
        ...(omittedRuleCount > 0
          ? {
              ruleBudgetGap: {
                omittedCount: omittedRuleCount,
                topics: applicable.omittedRuleTopics,
                note: "存在超出预算的本人硬约束，暂停自动生成可执行交付稿。",
              },
            }
          : {}),
        requested: s.requested,
        previous: prior && {
          advice: prior.advice,
          replies: prior.replyDrafts
            ?.filter((d) => d.deliveryAvailable !== false)
            .map((d) => ({
              recipient: d.recipient,
              bodyText: d.bodyText,
              manual: d.edited,
            })),
          files: prior.filePlans?.filter((p) => !p.error).map((p) => p.preview),
          choice: prior.chosenOptionId,
        },
      },
      originals
    )
  );
  const { advice: a, sensitive } = model.card.facets;
  const filePlans = (model.card.facets.filePlans ?? []).flatMap((v) => {
    const checked = file.safeParse(v);
    if (!checked.success) {
      gaps.push("文件操作缺少有效定位，保留文字建议");
      return [];
    }
    return [checked.data];
  });
  const replyDrafts = (model.card.facets.replyDrafts ?? []).flatMap((v) => {
    const checked = reply.safeParse(v);
    if (!checked.success || !originals.some((_, i) => checked.data.sourceRef === "O" + (i + 1))) {
      gaps.push("回信缺少可靠依据");
      return [];
    }
    return [checked.data];
  });
  const activeFacts = facts.flatMap((f) => refsOf(f).map((r) => ({ ...r, factId: f.fact_id })));
  const common = uniqueRefs([
    ...refs.filter(
      (r) =>
        r.factId ||
        ["agent_decision", "workspace"].includes(
          originals.find((o) => o.original_id === r.originalId)?.category ?? ""
        )
    ),
    ...activeFacts,
  ]);
  const result: LiteFacets = {
    sensitive:
      sensitive ||
      s.sensitive ||
      (needs.has("replyDrafts") && Object.keys(files).length
        ? "回信参考了本机文件，外发前请核对收件人和可披露范围"
        : undefined),
    chosenOptionId: prior?.chosenOptionId,
    advice: a
      ? {
          summary: a.summary ?? undefined,
          options: a.options ?? undefined,
          steps: a.steps ?? undefined,
          evidence: refs,
        }
      : undefined,
    replyDrafts: [],
    filePlans: [],
  };
  if (edits) result.sensitive = sensitivityNotes(prior?.sensitive, s.sensitive, result.sensitive);
  if (!needs.has("filePlans") && current === previous) result.filePlans = prior?.filePlans;
  if (!needs.has("replyDrafts") && current === previous) result.replyDrafts = prior?.replyDrafts;
  if ((!a || !needs.has("advice")) && current === previous) result.advice = prior?.advice;
  if (current === previous && prior?.sensitive && !result.sensitive) result.sensitive = prior.sensitive;
  if (needs.has("filePlans") && omittedRuleCount === 0)
    for (const p of filePlans ?? []) {
      if (!files[p.fileRef] || !io.verifyPlan) {
        gaps.push("没有可核实的文件版本");
        continue;
      }
      const target = byRef(originals, "O", p.fileRef);
      const id = key(w.work_id, "file", target.original_id, p.optionId);
      if (result.filePlans!.some((plan) => plan.id === id)) {
        gaps.push("同一目标的多处修改需合并后重新核对");
        continue;
      }
      const old = prior?.filePlans?.find((x) => x.id === id);
      if (old?.edited) {
        result.filePlans!.push(old);
        gaps.push("已保留手工文件修改，请核对依据");
        continue;
      }
      const plan: LiteFilePlan = {
        id,
        revision: (old?.revision ?? 0) + 1,
        title: p.title || target.title,
        optionId: p.optionId ?? undefined,
        fileRef: target.original_id,
        intent: p.intent,
        dependencies: uniqueRefs([...common, { originalId: target.original_id }]),
      };
      try {
        check(!a?.options?.length || a.options.some((o) => o.id === plan.optionId), "尚未关联选项");
        result.filePlans!.push(await io.verifyPlan(plan));
      } catch {
        gaps.push(target.title + " 修改预览未通过核验，请核对原件");
      }
    }
  if (needs.has("replyDrafts") && omittedRuleCount === 0)
    for (const d of replyDrafts ?? []) {
      const source = byRef(originals, "O", d.sourceRef);
      if (!replyTargets.includes(d.sourceRef)) {
        gaps.push("回信对象尚未核实");
        continue;
      }
      const id = key(w.work_id, "draft", source.original_id);
      if (result.replyDrafts!.some((p) => p.id === id)) continue;
      const old = prior?.replyDrafts?.find((x) => x.id === id);
      const next: LiteReplyDraft = {
        id,
        revision: (old?.revision ?? 0) + 1,
        sourceRef: source.original_id,
        recipient:
          JSON.parse(source.metadata_json).dispatch?.targetLabel || source.actor_name || source.actor_id,
        dependencies: uniqueRefs([...common, { originalId: source.original_id }]),
        subject: d.subject ?? source.title,
        bodyText: d.bodyText,
        channel: source.category === "mail" ? "email" : "plugin",
        attachmentRefs: [],
      };
      if (d.attachmentRefs?.length) {
        if (d.attachmentRefs.some((id) => !files[id] || filePlans?.some((p) => p.fileRef === id))) {
          gaps.push("请先核实附件版本，再确认回信");
          continue;
        }
        next.attachmentRefs = d.attachmentRefs.map((id) => byRef(originals, "O", id).original_id);
        next.dependencies?.push(...next.attachmentRefs.map((originalId) => ({ originalId })));
      }
      if (old?.edited) {
        result.replyDrafts!.push(old);
        gaps.push("保留了您手改的回信，请核对新依据");
      } else result.replyDrafts!.push(next);
    }
  for (const draft of prior?.replyDrafts ?? [])
    if (draft.edited && !result.replyDrafts?.some((n) => n.id === draft.id)) {
      (result.replyDrafts ??= []).push(draft);
      if (draft.deliveryAvailable === false) gaps.push("已保留手稿，请先核对新依据和收件人");
    }
  for (const plan of prior?.filePlans ?? [])
    if (plan.edited && !result.filePlans?.some((p) => p.id === plan.id)) (result.filePlans ??= []).push(plan);
  if (needs.has("replyDrafts") && !result.replyDrafts?.length) gaps.push("暂未生成可核实的回信");
  io.signal?.throwIfAborted();
  const all = uniqueRefs([
    ...refs,
    ...(edits && previous ? refsOf(previous) : []),
    ...voice.map((o) => ({ originalId: o.original_id, use: "voice" })),
    ...activeFacts,
  ]);
  const summary = [
    result.advice ? "建议与依据" : "",
    result.filePlans?.length
      ? result.filePlans.map((p) => p.preview?.slice(0, 160) || p.title).join("、")
      : "",
    result.replyDrafts?.length ? result.replyDrafts.length + " 份回信草稿" : "",
    ...gaps,
  ]
    .filter(Boolean)
    .join(" · ");
  store.tx(() => {
    const live = currentCard(db, w.work_id);
    check(
      live?.updated_at === current?.updated_at &&
        live?.card_id === current?.card_id &&
        live?.facets_json === current?.facets_json,
      "工作卡已被修改"
    );
    checkInputs();
    check(reviewable(db, { domain: w.domain, citations_json: JSON.stringify(all) }), "材料权限已变化");
    const fresh = getWork(db, w.work_id)!;
    const data = steps(fresh);
    data.prepareAt = undefined;
    data.requested = undefined;
    if (gaps.length && (data.retry ?? 0) < 1) {
      data.retry = 1;
      data.prepareAt = io.now + 1800000;
    }
    if (!data.reason && data.notifyAt != null) data.reason = model.proactiveMessageMd ?? undefined;
    saveCard(
      store,
      w,
      io.now,
      result,
      all,
      summary || "资料不足，需核对",
      gaps.length ? "待核对" : model.card.statusBadge || undefined,
      model.card.title
    );
    saveSteps(db, fresh, data);
  });
  return gaps;
}
