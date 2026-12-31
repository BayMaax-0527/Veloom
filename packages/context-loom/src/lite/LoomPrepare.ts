import type {
  LiteCitation,
  LiteEventProposal,
  LiteFacets,
  LiteFilePlan,
  LiteReplyDraft,
} from "@veloom/shared/LoomLite.js";
import { check, key } from "../core/Contracts.js";
import {
  collision,
  extractSanitizedOwnerDirectiveClauses,
  filterAuthorizedDraftCc,
} from "./ConversationProducts.js";
import { extractTargetHints, selectApplicableFacts, serializeBudgetedFacts } from "./LoomContextSelection.js";
import { byRef, uniqueRefs } from "./LoomDecisions.js";
import {
  extractExplicitCurrencyAmountsInYuan,
  verifyDraftAmountsAgainstWorkbook,
} from "./LoomDraftAmountAudit.js";
import { askDraft } from "./LoomDraftReading.js";
import { queryVerifiedVoiceSamples } from "./LoomEntityAliases.js";
import { reviewable } from "./LoomFactReview.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import { isPreferenceStopped } from "./LoomPreference.js";
import {
  formatPrepareSelfHealInstruction,
  type PrepareSelfHealDiagnostic,
  type PrepareWorkContext,
  parsePreparedEventItem,
  parsePreparedFilePlanItem,
  parsePreparedReplyItem,
  parseProposedCardTolerant,
} from "./LoomPrepareSignatures.js";
import {
  active,
  type Card,
  currentCard,
  displayState,
  dueLabel,
  type Fact,
  getWork,
  handEdits,
  inputOriginal,
  inputWork,
  type LiteIO,
  materials,
  type Original,
  parse,
  permitted,
  productSnapshot,
  refsOf,
  saveSteps,
  sensitivityNotes,
  steps,
  type Work,
} from "./LoomWork.js";

export { extractExplicitCurrencyAmountsInYuan };

const OWNER_CC_DIRECTIVE_CUES = ["抄送", "cc", "发给", "发送给", "通知", "copy"];

function collectExplicitOwnerDirectiveTexts(originals: readonly Original[]): string[] {
  const result: string[] = [];
  for (const o of originals) {
    if (o.origin_class !== "owner" || !o.active) continue;
    if (!["agent_decision", "chat", "capture"].includes(o.category)) continue;
    const meta = parse<{ captureRole?: string }>(o.metadata_json || "{}");
    if (meta.captureRole === "external_clip") continue;
    const { allowedClauses, negatedClauses } = extractSanitizedOwnerDirectiveClauses([o.raw_text]);
    for (const neg of negatedClauses) result.push(neg);
    for (const clause of allowedClauses) {
      const lower = clause.toLowerCase();
      if (OWNER_CC_DIRECTIVE_CUES.some((cue) => lower.includes(cue))) {
        result.push(clause);
      }
    }
  }
  return result;
}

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
    for (const k of ["replyDrafts", "filePlans", "artifacts"] as const) {
      const prev = saved[k] ?? [];
      if (facets[k]?.length || prev.length) {
        Object.assign(saved, { [k]: facets[k]?.map((p) => prev.find((x) => x.id === p.id) ?? p) ?? prev });
      }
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
        const fileData = (await io.readFile(o.original_id)) as Record<string, unknown>;
        files[ref] = {
          ...fileData,
          fileRef: ref,
          allowedIntent: fileData.sheets
            ? ["move_detail", "update_cells", "append_detail_row"]
            : ["replace_text", "replace_hunks"],
        };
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
  const edits =
    prior?.replyDrafts?.some((d) => d.edited) ||
    prior?.filePlans?.some((p) => p.edited) ||
    prior?.artifacts?.some((a) => a.edited);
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

  // Pull latest 4 active originals sharing `thread_key` for multi-turn thread continuity.
  const threadKeys = [
    ...new Set(
      [
        w.thread_key,
        ...originals
          .filter((o) => ["mail", "sent", "cli", "mcp"].includes(o.category))
          .map((o) => o.thread_key),
      ].filter(Boolean)
    ),
  ];
  const citedOriginalIds = new Set(originals.map((o) => o.original_id));
  const threadOriginals: Original[] = threadKeys.length
    ? ((db
        .prepare(
          "SELECT o.*,s.category FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.domain=? AND o.active=1 AND o.external_object<>'' AND o.thread_key<>'' AND o.thread_key IN (SELECT value FROM json_each(?)) AND s.domain=o.domain AND s.access_tier='full' AND s.collection_state='active' AND s.category IN ('mail','sent','cli','mcp') ORDER BY o.occurred_at DESC,o.observed_at DESC LIMIT 4"
        )
        .all(w.domain, JSON.stringify(threadKeys)) as unknown as Original[]) ?? [])
    : [];
  const extraThreadOriginals = threadOriginals.filter((o) => !citedOriginalIds.has(o.original_id));

  const people = originals
    .filter((o) => ["mail", "cli", "mcp"].includes(o.category) && o.actor_id)
    .map((o) => o.actor_id);
  const voiceEntries: Array<{ original: Original; genericVoice?: true }> = [];
  const seenVoiceIds = new Set<string>();
  if (needs.has("replyDrafts")) {
    for (const who of new Set(people)) {
      if (voiceEntries.length >= 9) break;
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
        .all(w.domain, who, person.source_id, same, same) as unknown as Original[];
      if (rows.length > 0) {
        for (const r of rows) {
          if (!seenVoiceIds.has(r.original_id) && voiceEntries.length < 9) {
            seenVoiceIds.add(r.original_id);
            voiceEntries.push({ original: r });
          }
        }
      } else {
        const verifiedAliasRows = queryVerifiedVoiceSamples(db, w.domain, [who], {
          maxSamples: 3,
          now: io.now,
        });
        if (verifiedAliasRows.length > 0) {
          for (const r of verifiedAliasRows) {
            if (!seenVoiceIds.has(r.original_id) && voiceEntries.length < 9) {
              seenVoiceIds.add(r.original_id);
              voiceEntries.push({ original: r });
            }
          }
        } else {
          const fallbackRows = db
            .prepare(
              "SELECT o.*,s.category FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.domain=? AND s.access_tier='full' AND s.collection_state='active' AND o.domain=s.domain AND o.origin_class='owner' AND o.active=1 AND (o.source_id=? OR (?<>'' AND json_extract(o.metadata_json,'$.mail.account')=?)) ORDER BY occurred_at DESC LIMIT 3"
            )
            .all(w.domain, person.source_id, same, same) as unknown as Original[];
          for (const r of fallbackRows) {
            if (!seenVoiceIds.has(r.original_id) && voiceEntries.length < 9) {
              seenVoiceIds.add(r.original_id);
              voiceEntries.push({ original: r, genericVoice: true });
            }
          }
        }
      }
    }
  }
  const voice = voiceEntries.map((entry) => entry.original);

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
      [...voice, ...extraThreadOriginals].every((o) =>
        db
          .prepare(
            "SELECT 1 FROM originals o JOIN sources_cursor s USING(source_id) WHERE original_id=? AND o.active=1 AND o.domain=s.domain AND o.domain=? AND s.access_tier='full' AND s.collection_state='active'"
          )
          .get(o.original_id, w.domain)
      ),
      "口吻样本或同线程记录的权限已变化"
    );
  };

  const serializeOriginalWithCc = (o: Original, id: string, max?: number) => {
    const base = inputOriginal(o, id, max);
    const meta = parse<{ mail?: { cc?: string[] } }>(o.metadata_json || "{}");
    return meta.mail?.cc?.length ? { ...base, cc: meta.mail.cc } : base;
  };

  const fileEntries = Object.values(files) as Array<Record<string, unknown>>;
  const prepareCtx: PrepareWorkContext = {
    neededFacets: needs,
    hasTextFiles: fileEntries.some((f) => !f.sheets),
    hasWorkbookFiles: fileEntries.some((f) => Boolean(f.sheets)),
    hasReplyTargets: replyTargets.length > 0,
    hasPrevious: Boolean(prior),
    hasRuleBudgetGap: omittedRuleCount > 0,
    allFilesComplete: !fileEntries.some((f) => f.next != null),
  };
  const draftBody = {
    work: inputWork(w, "W1"),
    neededFacets: [...needs],
    replyTargets,
    originals: originals.map((o, i) => serializeOriginalWithCc(o, "O" + (i + 1))),
    ...(threadOriginals.length
      ? {
          threadContext: threadOriginals
            .toReversed()
            .map((o, i) => serializeOriginalWithCc(o, "T" + (i + 1), 1600)),
        }
      : {}),
    files,
    gaps,
    voice: voiceEntries.map(({ original: o, genericVoice }) => ({
      to: o.recipient_scope,
      text: o.raw_text.slice(0, 650),
      ...(genericVoice ? { genericVoice: true as const } : {}),
    })),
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
          cc: d.cc,
          bodyText: d.bodyText,
          manual: d.edited,
        })),
      files: prior.filePlans?.filter((p) => !p.error).map((p) => p.preview),
      events: prior.events,
      choice: prior.chosenOptionId,
    },
  };
  const checkedIo: LiteIO = {
    ...io,
    infer: (request) => {
      checkInputs();
      return io.infer(request);
    },
  };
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
  const ownerOriginalTexts = collectExplicitOwnerDirectiveTexts(originals);
  const sourceTextsForAmountCheck = [...originals.map((o) => o.raw_text), ...facts.map((f) => f.narrative)];

  const evaluateDraftModel = async (rawCard: unknown) => {
    const attemptGaps = [...gaps];
    const diagnostics: PrepareSelfHealDiagnostic[] = [];
    const model = parseProposedCardTolerant(rawCard);
    const { advice: a, sensitive } = model.card.facets;
    const filePlans = (model.card.facets.filePlans ?? []).flatMap((v) => {
      const checked = parsePreparedFilePlanItem(v);
      if (!checked.success) {
        attemptGaps.push("文件操作缺少有效定位，保留文字建议");
        return [];
      }
      return [checked.data];
    });
    const replyDrafts = (model.card.facets.replyDrafts ?? []).flatMap((v) => {
      const checked = parsePreparedReplyItem(v);
      if (!checked.success || !originals.some((_, i) => checked.data.sourceRef === "O" + (i + 1))) {
        attemptGaps.push("回信缺少可靠依据");
        return [];
      }
      return [checked.data];
    });
    const proposedEvents = (model.card.facets.events ?? []).flatMap((v) => {
      const checked = parsePreparedEventItem(v);
      if (!checked.success) {
        attemptGaps.push("日程提议起止时间无效，已跳过");
        return [];
      }
      return [checked.data];
    });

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
            options: a.options?.map((o) => ({
              id: o.id,
              title: o.title,
              ...(o.pros ? { pros: o.pros } : {}),
              ...(o.risk ? { risk: o.risk } : {}),
              ...(o.recommended != null ? { recommended: o.recommended } : {}),
            })),
            steps: a.steps ?? undefined,
            ...(a.unknowns?.length ? { unknowns: a.unknowns } : {}),
            evidence: refs,
          }
        : undefined,
      replyDrafts: [],
      filePlans: [],
    };
    if (edits) result.sensitive = sensitivityNotes(prior?.sensitive, s.sensitive, result.sensitive);
    if (!needs.has("filePlans") && current === previous) result.filePlans = prior?.filePlans;
    if (!needs.has("replyDrafts") && current === previous) result.replyDrafts = prior?.replyDrafts;
    if (!needs.has("events") && current === previous && prior?.events?.length) result.events = prior.events;
    if (current === previous && prior?.artifacts?.length) result.artifacts = prior.artifacts;
    if ((!a || !needs.has("advice")) && current === previous) result.advice = prior?.advice;
    if (current === previous && prior?.sensitive && !result.sensitive) result.sensitive = prior.sensitive;

    if (
      (needs.has("events") || proposedEvents.length > 0) &&
      omittedRuleCount === 0 &&
      proposedEvents.length
    ) {
      const builtEvents: LiteEventProposal[] = [];
      for (const [idx, ev] of proposedEvents.entries()) {
        const oldEv = ev.id ? prior?.events?.find((p) => p.id === ev.id) : undefined;
        const evId = oldEv?.id ?? key(w.work_id, "event", idx, ev.title, ev.startAt);
        if (builtEvents.some((x) => x.id === evId)) continue;
        builtEvents.push({
          id: evId,
          revision: (oldEv?.revision ?? 0) + 1,
          title: ev.title,
          startAt: ev.startAt,
          endAt: ev.endAt,
          ...(ev.allDay != null ? { allDay: ev.allDay } : {}),
          ...(ev.timezone ? { timezone: ev.timezone } : {}),
          ...(ev.location ? { location: ev.location } : {}),
          ...(ev.notes ? { notes: ev.notes } : {}),
          ...(ev.attendees?.length ? { attendees: ev.attendees } : {}),
          ...(oldEv?.targetCalendarId ? { targetCalendarId: oldEv.targetCalendarId } : {}),
          conflict: collision(store, w.domain, ev.startAt, ev.endAt),
          sourceLabel: oldEv?.sourceLabel || "日程提议 · 尚未预约",
        });
      }
      if (builtEvents.length) result.events = builtEvents;
    }

    if (needs.has("filePlans") && omittedRuleCount === 0)
      for (const p of filePlans ?? []) {
        if (!files[p.fileRef] || !io.verifyPlan) {
          attemptGaps.push("没有可核实的文件版本");
          continue;
        }
        const target = byRef(originals, "O", p.fileRef);
        const id = key(w.work_id, "file", target.original_id, p.optionId);
        if (result.filePlans!.some((plan) => plan.id === id)) {
          attemptGaps.push("同一目标的多处修改需合并后重新核对");
          continue;
        }
        const old = prior?.filePlans?.find((x) => x.id === id);
        if (old?.edited) {
          result.filePlans!.push(old);
          attemptGaps.push("已保留手工文件修改，请核对依据");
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
          check(
            !result.advice?.options?.length || result.advice.options.some((o) => o.id === plan.optionId),
            "尚未关联选项"
          );
          result.filePlans!.push(await io.verifyPlan(plan));
        } catch (err) {
          attemptGaps.push(target.title + " 修改预览未通过核验，请核对原件");
          diagnostics.push({
            code: "verify_plan_mismatch",
            ref: p.fileRef,
            message: `${target.title} (${p.intent.op}) 核验失败：${err instanceof Error ? err.message : "锚点或单元格不匹配"}`,
            detail: { op: p.intent.op, optionId: p.optionId ?? undefined },
          });
        }
      }

    const hasUnchosenOptions = Boolean(
      result.advice?.options?.length &&
        (!result.chosenOptionId || !result.advice.options.some((o) => o.id === result.chosenOptionId))
    );
    let needsDecisionBadge = hasUnchosenOptions;

    if (needs.has("replyDrafts") && omittedRuleCount === 0)
      for (const d of replyDrafts ?? []) {
        const source = byRef(originals, "O", d.sourceRef);
        if (!replyTargets.includes(d.sourceRef)) {
          attemptGaps.push("回信对象尚未核实");
          continue;
        }
        const id = key(w.work_id, "draft", source.original_id);
        if (result.replyDrafts!.some((p) => p.id === id)) continue;
        const old = prior?.replyDrafts?.find((x) => x.id === id);

        const sourceMeta = parse<{
          mail?: { account?: string };
          dispatch?: {
            pluginId?: string;
            actionName?: string;
            targetLabel?: string;
            params?: Record<string, string | number | boolean>;
          };
        }>(source.metadata_json || "{}");
        const isPlugin = source.category !== "mail";
        const verifiedDispatch =
          isPlugin && sourceMeta.dispatch?.pluginId?.trim() && sourceMeta.dispatch?.actionName?.trim()
            ? sourceMeta.dispatch
            : undefined;
        const isTaskAction =
          verifiedDispatch?.actionName === "create_task" || verifiedDispatch?.actionName === "create_todo";
        const baseParams = verifiedDispatch?.params ?? {};
        const resolvedTaskMeta = isTaskAction
          ? {
              ...(d.taskMeta?.assignee?.trim()
                ? { assignee: d.taskMeta.assignee.trim() }
                : typeof baseParams.assignee === "string" && baseParams.assignee.trim()
                  ? { assignee: baseParams.assignee.trim() }
                  : typeof baseParams.executors === "string" && baseParams.executors.trim()
                    ? { assignee: baseParams.executors.trim() }
                    : {}),
              ...(d.taskMeta?.dueAt?.trim()
                ? { dueAt: d.taskMeta.dueAt.trim() }
                : typeof baseParams.dueAt === "string" && baseParams.dueAt.trim()
                  ? { dueAt: baseParams.dueAt.trim() }
                  : {}),
              ...(d.taskMeta?.tasklist?.trim()
                ? { tasklist: d.taskMeta.tasklist.trim() }
                : typeof baseParams.tasklist === "string" && baseParams.tasklist.trim()
                  ? { tasklist: baseParams.tasklist.trim() }
                  : {}),
            }
          : undefined;

        const finalSubject = d.subject ?? source.title;
        const authorizedCc = !isPlugin
          ? filterAuthorizedDraftCc({
              rawCc: d.cc,
              source,
              ownerAccount: sourceMeta.mail?.account,
              primaryRecipient: source.actor_id,
              ownerTexts: ownerOriginalTexts,
              rules: io.rules ?? "",
              subject: finalSubject,
              bodyText: d.bodyText,
            })
          : undefined;

        const next: LiteReplyDraft = {
          id,
          revision: (old?.revision ?? 0) + 1,
          sourceRef: source.original_id,
          recipient: verifiedDispatch?.targetLabel || source.actor_name || source.actor_id,
          dependencies: uniqueRefs([...common, { originalId: source.original_id }]),
          subject: finalSubject,
          bodyText: d.bodyText,
          ...(d.followUpExpectation ? { followUpExpectation: d.followUpExpectation } : {}),
          channel: isPlugin ? "plugin" : "email",
          ...(authorizedCc ? { cc: authorizedCc } : {}),
          ...(isPlugin && verifiedDispatch?.actionName
            ? { pluginActionName: verifiedDispatch.actionName }
            : {}),
          ...(resolvedTaskMeta && Object.keys(resolvedTaskMeta).length ? { taskMeta: resolvedTaskMeta } : {}),
          attachmentRefs: [],
        };
        if (d.attachmentRefs?.length) {
          const hasPendingFilePlan = d.attachmentRefs.some(
            (refId) =>
              filePlans.some((p) => p.fileRef === refId) ||
              (result.filePlans ?? []).some(
                (p) => p.fileRef === (files[refId] ? byRef(originals, "O", refId).original_id : "")
              )
          );
          const hasUnreadableAttachment = d.attachmentRefs.some((refId) => !files[refId]);
          if (hasUnchosenOptions || hasPendingFilePlan || hasUnreadableAttachment) {
            next.attachmentRefs = [];
            next.deliveryAvailable = false;
            if (hasUnchosenOptions || hasPendingFilePlan) {
              needsDecisionBadge = true;
            }
            attemptGaps.push("请先核实附件版本，再确认回信");
          } else {
            next.attachmentRefs = d.attachmentRefs.map((refId) => byRef(originals, "O", refId).original_id);
            next.dependencies?.push(...next.attachmentRefs.map((originalId) => ({ originalId })));
          }
        }
        if (
          !verifyDraftAmountsAgainstWorkbook(
            next.bodyText,
            result.filePlans ?? [],
            result.chosenOptionId,
            sourceTextsForAmountCheck
          )
        ) {
          next.deliveryAvailable = false;
          attemptGaps.push("回信金额与工作簿独立复算合计不一致，请先核对金额");
          diagnostics.push({
            code: "amount_mismatch",
            ref: d.sourceRef,
            message: "回信正文金额与工作簿复算合计（remaining/moved）不一致，请按工作簿核算结果修正金额",
            detail: { totals: (result.filePlans ?? []).flatMap((fp) => fp.workbook?.totals ?? []) },
          });
        }
        if (old?.edited) {
          result.replyDrafts!.push(old);
          attemptGaps.push("保留了您手改的回信，请核对新依据");
        } else {
          result.replyDrafts!.push(next);
        }
      }
    for (const draft of prior?.replyDrafts ?? [])
      if (draft.edited && !result.replyDrafts?.some((n) => n.id === draft.id)) {
        (result.replyDrafts ??= []).push(draft);
        if (draft.deliveryAvailable === false) attemptGaps.push("已保留手稿，请先核对新依据和收件人");
      }
    for (const plan of prior?.filePlans ?? [])
      if (plan.edited && !result.filePlans?.some((p) => p.id === plan.id))
        (result.filePlans ??= []).push(plan);
    for (const artifact of prior?.artifacts ?? [])
      if (artifact.edited && !result.artifacts?.some((a) => a.id === artifact.id))
        (result.artifacts ??= []).push(artifact);
    if (needs.has("replyDrafts") && !result.replyDrafts?.length) attemptGaps.push("暂未生成可核实的回信");
    return { model, result, attemptGaps, diagnostics, needsDecisionBadge };
  };

  const firstRaw = await askDraft(checkedIo, prepareCtx, draftBody, originals);
  let evaluated = await evaluateDraftModel(firstRaw);
  if (evaluated.diagnostics.length > 0 && (io.remainingCalls?.() ?? Infinity) > 0) {
    try {
      const healRaw = await askDraft(
        checkedIo,
        prepareCtx,
        { ...draftBody, repairDiagnostics: evaluated.diagnostics },
        originals,
        formatPrepareSelfHealInstruction(evaluated.diagnostics)
      );
      const healed = await evaluateDraftModel(healRaw);
      if (healed.diagnostics.length <= evaluated.diagnostics.length) {
        evaluated = healed;
      }
    } catch {
      io.signal?.throwIfAborted();
    }
  }
  const { model, result, attemptGaps: finalGaps, needsDecisionBadge } = evaluated;
  gaps.splice(0, gaps.length, ...finalGaps);
  io.signal?.throwIfAborted();
  const all = uniqueRefs([
    ...refs,
    ...(edits && previous ? refsOf(previous) : []),
    ...voice.map((o) => ({ originalId: o.original_id, use: "voice" })),
    ...extraThreadOriginals.map((o) => ({ originalId: o.original_id, use: "voice" })),
    ...activeFacts,
  ]);
  const summary = [
    result.advice ? "建议与依据" : "",
    result.filePlans?.length
      ? result.filePlans.map((p) => p.preview?.slice(0, 160) || p.title).join("、")
      : "",
    result.replyDrafts?.length ? result.replyDrafts.length + " 份回信草稿" : "",
    result.events?.length ? result.events.length + " 项日程提议" : "",
    ...gaps,
  ]
    .filter(Boolean)
    .join(" · ");
  const resolvedBadge = needsDecisionBadge
    ? "待拍板"
    : gaps.length
      ? "待核对"
      : model.card.statusBadge || undefined;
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
    saveCard(store, w, io.now, result, all, summary || "资料不足，需核对", resolvedBadge, model.card.title);
    saveSteps(db, fresh, data);
  });
  return gaps;
}
