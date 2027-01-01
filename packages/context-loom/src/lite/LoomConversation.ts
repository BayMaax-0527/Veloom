import { randomUUID } from "node:crypto";
import type { LiteDomain, LiteFacets, LiteRequest, LiteState } from "@veloom/shared/LoomLite.js";
import {
  computeQuoteVersionDigest,
  isValidQuoteSelectionText,
  normalizeQuoteSourceText,
} from "@veloom/shared/SelectionQuote.js";
import { check, key, requireItem } from "../core/Contracts.js";
import { type ConversationExecution, savePresentation, verifyFocus } from "./ConversationProducts.js";
import { ownerOriginal, targetCard } from "./LoomCardActions.js";
import { collectRefs, commitBrief, commitDecisions, uniqueRefs } from "./LoomDecisions.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import { recordNotificationAdoption } from "./LoomPreference.js";
import { prepareWork, saveCard } from "./LoomPrepare.js";
import { isVisible, searchLoom, searchLoomDetailed } from "./LoomSearch.js";
import { isStructuredSearchPayload } from "./LoomSearchQuery.js";
import { type ConfigureLoomi, resolveSetting } from "./LoomSettings.js";
import { evaluate, makeContext } from "./LoomUnderstand.js";
import {
  type Card,
  currentCard,
  getWork,
  insertTurn,
  type LiteIO,
  materials,
  nextCheck,
  original,
  parse,
  permitted,
  refsOf,
  type Steps,
  steps,
} from "./LoomWork.js";
import { scheduleDownstreamRecheck, validateWaitingLink } from "./LoomWorkWaiting.js";

export { actOnCard, type CardActionRequest, ownerOriginal } from "./LoomCardActions.js";

export {
  foregroundOptions,
  liteCommand,
  parseCommand,
  popupForegroundOptions,
} from "./LoomCommandSchema.js";

function normalizeQuoteCompare(raw: string): string {
  return normalizeQuoteSourceText(raw).replace(/[ \t]+/g, " ");
}

function stripQuoteMarkdownTokens(raw: string): string {
  return raw
    .replace(/[*_`~#>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function matchesQuotedSourceExcerpt(
  currentText: string,
  quote: { text: string; startOffset: number; endOffset: number; truncated?: boolean }
): boolean {
  const normSource = normalizeQuoteSourceText(currentText);
  const normQuote = normalizeQuoteSourceText(quote.text);
  if (!normQuote) return false;
  if (
    Number.isInteger(quote.startOffset) &&
    Number.isInteger(quote.endOffset) &&
    quote.startOffset >= 0 &&
    quote.endOffset >= quote.startOffset &&
    quote.endOffset <= normSource.length
  ) {
    const slice = normalizeQuoteSourceText(normSource.slice(quote.startOffset, quote.endOffset));
    if (slice === normQuote || (quote.truncated && slice.startsWith(normQuote))) return true;
    const flatSlice = normalizeQuoteCompare(slice);
    const flatQuote = normalizeQuoteCompare(normQuote);
    if (flatSlice === flatQuote || (quote.truncated && flatSlice.startsWith(flatQuote))) return true;
  }
  if (normSource.includes(normQuote)) return true;
  if (normalizeQuoteCompare(normSource).includes(normalizeQuoteCompare(normQuote))) return true;
  const strippedQuote = stripQuoteMarkdownTokens(normQuote);
  return strippedQuote.length >= 2 && stripQuoteMarkdownTokens(normSource).includes(strippedQuote);
}

export function createManual(
  store: LoomLiteDb,
  r: Extract<LiteRequest, { op: "create" }>,
  now: number,
  opts: {
    id?: string;
    note?: string;
    state?: LiteState;
    watch?: boolean;
    projectId?: string;
    local?: boolean;
  } = {}
) {
  return store.tx(() => {
    const id = opts.id ?? "manual:" + key(r.requestId);
    if (getWork(store.db, id)) return id;
    const d = r.domain ?? "work";
    const ref = ownerOriginal(store, d, r.title, opts.note || r.title, now, id, opts.projectId, opts.local);
    const s: Steps = {
      paths: r.paths,
      notifyAt: r.dueAt,
      userSchedule: true,
      ownerDue: r.dueAt != null,
      ownerNote: !!opts.note,
    };
    const done = opts.state === "done" || opts.state === "cancelled";
    store.db
      .prepare(
        "INSERT INTO work_items(work_id,domain,item_kind,origin,progress_state,title,due_at,next_check_at,next_steps_json,progress_note,citations_json,evidence_orig_id,created_at,updated_at) VALUES (?,?,?,'manual',?,?,?,?,?,?,?,?,?,?)"
      )
      .run(
        id,
        d,
        opts.watch ? "standing_watch" : "owner_todo",
        opts.state ?? "open",
        r.title,
        r.dueAt ?? null,
        done ? null : (r.dueAt ?? null),
        JSON.stringify(s),
        opts.note ?? "",
        JSON.stringify([{ originalId: ref }]),
        ref,
        now,
        now
      );
    return id;
  });
}
export function updateWork(
  store: LoomLiteDb,
  r: Extract<LiteRequest, { op: "update" }>,
  now: number,
  enabled: boolean,
  note?: string
) {
  const { db } = store;
  store.tx(() => {
    const w = getWork(db, r.workId);
    check(
      w && w.revision === r.revision && permitted(db, w, false) && (enabled || w.origin === "manual"),
      "工作已更新，请刷新"
    );
    const s = steps(w) as Steps & { settling?: unknown };
    const progress = r.progress ?? w.progress_state;
    const done = progress === "done" || progress === "cancelled";
    const due = r.dueAt !== undefined ? r.dueAt : w.due_at;
    if (r.progress !== undefined || r.title !== undefined || r.dueAt !== undefined) {
      delete s.settling;
    }
    const waitingChanged = r.waitingOnWorkId !== undefined || r.waitingCondition !== undefined;
    if (r.waitingOnWorkId === null) {
      s.waitingOnWorkId = undefined;
      s.waitingCondition = undefined;
      s.waitingRef = undefined;
    } else if (typeof r.waitingOnWorkId === "string") {
      const upstream = validateWaitingLink(db, w, r.waitingOnWorkId, false);
      s.waitingOnWorkId = upstream.work_id;
      if (r.waitingCondition !== undefined) s.waitingCondition = r.waitingCondition ?? undefined;
    } else if (r.waitingCondition !== undefined && s.waitingOnWorkId) {
      s.waitingCondition = r.waitingCondition ?? undefined;
    }
    const muteChanged = r.muted !== undefined && Boolean(r.muted) !== Boolean(w.muted);
    const unmutedActive =
      r.muted === false &&
      Boolean(w.muted) &&
      !done &&
      w.progress_state !== "done" &&
      w.progress_state !== "cancelled";
    const changed =
      r.title !== undefined ||
      r.dueAt !== undefined ||
      r.progress !== undefined ||
      note !== undefined ||
      waitingChanged;
    const keepAlarm =
      w.origin === "manual" &&
      !s.condition &&
      !done &&
      w.progress_state !== "done" &&
      w.progress_state !== "cancelled" &&
      due === w.due_at;
    if (changed) {
      if (r.title !== undefined) s.ownerTitle = true;
      if (r.dueAt !== undefined) s.ownerDue = true;
      if (note !== undefined) s.ownerNote = true;
      if (done) s.watch = undefined;
      if (!keepAlarm) {
        s.notifyAt = undefined;
        s.prepareAt = undefined;
        s.checkAt = done || (w.origin === "manual" && !s.condition) ? undefined : (due ?? undefined);
        if (!done && w.origin === "manual" && !s.condition) s.notifyAt = due ?? undefined;
      }
      db.prepare(
        "UPDATE work_cards SET card_state=?,updated_at=? WHERE work_id=? AND card_state IN ('open','prepared')"
      ).run(done ? "handled" : "superseded", now, r.workId);
    } else if (unmutedActive) {
      s.checkAt = Math.min(s.checkAt ?? now, now);
      const hasOpenCard = db
        .prepare("SELECT 1 FROM work_cards WHERE work_id=? AND card_state IN ('open','prepared') LIMIT 1")
        .get(r.workId);
      if (!hasOpenCard) {
        const latestDismissed = db
          .prepare(
            "SELECT card_id FROM work_cards WHERE work_id=? AND card_state='dismissed' ORDER BY updated_at DESC, rowid DESC LIMIT 1"
          )
          .get(r.workId) as { card_id?: string } | undefined;
        if (latestDismissed?.card_id) {
          db.prepare("UPDATE work_cards SET card_state='open', updated_at=? WHERE card_id=?").run(
            now,
            latestDismissed.card_id
          );
        }
      }
    }
    const refs = refsOf(w);
    if (changed) {
      const text = [
        r.title ?? w.title,
        note ?? w.progress_note,
        progress,
        due ? new Date(due).toISOString() : "",
      ].join("\n");
      refs.push({
        originalId: ownerOriginal(
          store,
          w.domain,
          "本人更新工作",
          text,
          now,
          undefined,
          undefined,
          !permitted(db, w)
        ),
      });
    }
    db.prepare(
      "UPDATE work_items SET revision=revision+?,progress_state=?,title=?,progress_note=?,muted=?,due_at=?,due_text=?,next_check_at=?,next_steps_json=?,updated_at=?,citations_json=?,notify_count=?,last_notified_at=? WHERE work_id=? AND revision=?"
    ).run(
      +(changed || muteChanged),
      progress,
      r.title ?? w.title,
      note ?? w.progress_note,
      Number(r.muted ?? w.muted),
      due,
      r.dueAt === undefined ? w.due_text : "",
      done ? null : nextCheck(s),
      JSON.stringify(s),
      now,
      JSON.stringify(refs),
      changed && !keepAlarm ? 0 : w.notify_count,
      changed && !keepAlarm ? null : w.last_notified_at,
      r.workId,
      r.revision
    );
    if (progress === "done" || progress === "in_progress") {
      recordNotificationAdoption(store, w, now);
    }
    if (r.progress !== undefined && r.progress !== w.progress_state) {
      const reopenedOrCancelled =
        (w.progress_state === "done" && progress !== "done") || progress === "cancelled";
      scheduleDownstreamRecheck(db, r.workId, w.domain, now, { invalidated: reopenedOrCancelled });
    }
  });
}

function buildConversationInitialSearchQuery(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed || isStructuredSearchPayload(trimmed)) return rawText;
  return JSON.stringify({
    v: 1,
    text: trimmed.slice(0, 256),
    detail: "overview",
    related: true,
  });
}

export async function chat(
  store: LoomLiteDb,
  io: LiteIO,
  r: Extract<LiteRequest, { op: "chat" }>,
  offline = false,
  configure?: ConfigureLoomi,
  driver?: ConversationExecution
) {
  const { db } = store;
  const focus = r.focusedCardId ? targetCard(store, r.focusedCardId) : undefined;
  const w = r.workId ? getWork(db, r.workId) : undefined;
  const brief = r.focusedTurnId
    ? db.prepare("SELECT * FROM agent_turns WHERE turn_id=?").get(r.focusedTurnId)
    : undefined;
  const domain = focus?.domain ?? w?.domain ?? (brief?.domain as LiteDomain) ?? r.domain ?? "work";
  check(!r.domain || r.domain === domain, "请切回该材料所属范围");
  verifyFocus(focus, r);
  const userId = driver?.userId ?? randomUUID();
  const replyAt = () => (driver ? Math.max(io.now, Date.now()) : io.now);
  const record = (refs: ReturnType<typeof uniqueRefs>, focused?: string) => {
    if (driver) {
      check(
        db
          .prepare(
            "UPDATE agent_turns SET citations_json=?,domain=?,focused_card_id=? WHERE turn_id=? AND role='user'"
          )
          .run(JSON.stringify(refs), domain, focused ?? null, userId).changes === 1,
        "本轮请求已取消"
      );
    } else insertTurn(db, userId, domain, "user", r.text, io.now, refs, focused);
  };
  const initialSearchQuery = buildConversationInitialSearchQuery(r.text);
  const allHits = searchLoom(db, initialSearchQuery, { domain, at: io.now, knownAt: io.now, limit: 12 });
  const local = allHits.filter(
    (h) => offline || !isVisible(db, JSON.stringify(h.citations), { domain, external: true })
  );
  const externalHits = offline ? [] : allHits.filter((h) => !local.includes(h));
  const hasActiveExternalSource =
    !offline &&
    Boolean(
      db
        .prepare(
          "SELECT 1 FROM sources_cursor WHERE domain=? AND access_tier='full' AND collection_state='active' AND category!='agent_decision' LIMIT 1"
        )
        .get(domain)
    );
  // A restored archive has no active grants. Its matches must stay local,
  // even when the host also provides a conversational settings handler.
  const mayConfigure =
    Boolean(configure) &&
    local.some((h) =>
      h.sourceIds.some((id) =>
        db.prepare("SELECT 1 FROM sources_cursor WHERE source_id=? AND collection_state='active'").get(id)
      )
    );
  const localRefs = uniqueRefs(
    local.flatMap((h) =>
      h.citations.flatMap((c) =>
        c.originalId ? [{ originalId: c.originalId, factId: h.kind === "fact" ? h.id : c.factId }] : []
      )
    )
  );
  const localOnlyShortCircuit =
    offline ||
    (focus && !permitted(db, focus)) ||
    (w && permitted(db, w, false) && !permitted(db, w)) ||
    (!focus &&
      !brief &&
      !w &&
      local.length > 0 &&
      !hasActiveExternalSource &&
      externalHits.length === 0 &&
      !mayConfigure &&
      !r.attachments?.length);
  if (localOnlyShortCircuit) {
    const refs = uniqueRefs([
      ...(focus ? refsOf(focus) : []),
      ...(w && permitted(db, w, false) ? refsOf(w) : []),
      ...localRefs,
    ]);
    const id = driver?.replyId ?? randomUUID();
    const text = refs.length
      ? "找到本机记录，可在右栏核对原文。此次未调用外部模型。"
      : "本机没有找到相关记录，模型暂不可用。";
    store.tx(() => {
      record(refs);
      driver?.finish(id);
      insertTurn(db, id, domain, "assistant_reply", text, replyAt(), refs);
      if (refs.length)
        store.card(
          {
            turn_id: id,
            domain,
            title: "本机记忆",
            status_badge: "仅本机",
            dedupe_key: key(id),
            prepared_summary: local[0]?.text.slice(0, 160) ?? text,
            facets_json: JSON.stringify({
              memoryInspect: local.filter((h) => h.kind === "fact").map((h) => h.id),
            }),
            citations_json: JSON.stringify(refs),
            card_state: "open",
          },
          io.now
        );
    });
    return id;
  }
  check(!r.workId || (w && permitted(db, w)), "工作仅本机可用或已失效");
  check(
    !r.focusedTurnId ||
      (brief &&
        brief.domain === domain &&
        permitted(db, { domain, citations_json: String(brief.citations_json) })),
    "简报仅本机可用或已失效"
  );
  check(!focus || permitted(db, focus), "当前卡片的材料不能发给所选模型");
  const quotedMaterials = (r.attachments ?? []).flatMap((att) =>
    att.kind === "quote" && att.quote ? [att.quote] : []
  );
  for (const quote of quotedMaterials) {
    check(isValidQuoteSelectionText(quote.text), "引用片段无效或长度不足，请重新划词选择");
    check(
      Number.isFinite(quote.startOffset) &&
        Number.isFinite(quote.endOffset) &&
        quote.startOffset >= 0 &&
        quote.endOffset >= quote.startOffset,
      "引用选区范围无效，请重新划词选择"
    );
    if (quote.sourceKind === "loomi_turn") {
      const sourceTurn = db
        .prepare("SELECT turn_id, domain, role, content_md, citations_json FROM agent_turns WHERE turn_id=?")
        .get(quote.sourceId) as
        | { turn_id: string; domain: LiteDomain; role: string; content_md: string; citations_json: string }
        | undefined;
      check(
        sourceTurn && sourceTurn.domain === domain && permitted(db, sourceTurn, false),
        "所引用内容的来源权限已撤回、已清除或不属于当前域，请移除引用后重试"
      );
      check(!quote.domain || quote.domain === sourceTurn.domain, "所引用内容不属于当前域，请移除引用后重试");
      check(offline || permitted(db, sourceTurn, true), "所引用内容仅限本机查看，无法随消息发给所选模型");
      const currentText = normalizeQuoteSourceText(String(sourceTurn.content_md ?? ""));
      check(
        computeQuoteVersionDigest(currentText) === quote.versionDigest,
        "所引用原文已变更，请重新划词选择"
      );
      check(matchesQuotedSourceExcerpt(currentText, quote), "所引用文本与原文不匹配，请重新划词选择");
    } else if (quote.sourceKind === "chat_message") {
      const chatSessionId = quote.sessionId?.trim();
      check(Boolean(chatSessionId), "所引用对话已不可用，请移除引用后重试");
      check(!quote.domain || quote.domain === domain, "所引用内容不属于当前域，请移除引用后重试");
      const physical = key("clear-v1", "chat", key(chatSessionId!));
      const chatRows = db
        .prepare(
          `SELECT domain, access_tier, collection_state
           FROM sources_cursor
           WHERE category='chat'
             AND (source_id IN (?,?) OR json_extract(cursor_token,'$.physical')=?)`
        )
        .all(`chat:${chatSessionId}`, `chat:personal:${chatSessionId}`, physical) as Array<{
        domain: LiteDomain;
        access_tier: string;
        collection_state: string;
      }>;
      if (chatRows.length > 0) {
        check(
          !chatRows.some((row) => row.collection_state === "removed"),
          "所引用对话的来源权限已撤回或已清除，请移除引用后重试"
        );
        check(
          chatRows.some((row) => row.domain === domain),
          "所引用内容不属于当前域，请移除引用后重试"
        );
        if (!offline) {
          check(
            chatRows.every((row) => row.access_tier === "full" && row.collection_state !== "restored"),
            "所引用内容仅限本机查看，无法随消息发给所选模型"
          );
        }
      }
    }
  }
  // Stage the user prompt under local_only while execution is in flight so crashes or concurrent
  // cloud runs can never observe a localOnly prompt on owner:${domain}:shared.
  const o = ownerOriginal(store, domain, "本人对话", r.text, io.now, userId, undefined, true);
  const dropOrphanOwnerOriginal = () => {
    db.prepare("DELETE FROM originals WHERE original_id=?").run(o);
  };
  let ctx: ReturnType<typeof makeContext>;
  let selected: Card[];
  let history: {
    turn_id: string;
    domain: LiteDomain;
    role: string;
    content_md: string;
    citations_json: string;
  }[];
  let links: {
    title: string;
    work: string | null;
    options: NonNullable<LiteFacets["advice"]>["options"];
    selected: string | undefined;
    summary: string;
  }[];
  try {
    db.prepare(
      "UPDATE originals SET metadata_json=json_set(metadata_json,'$.question',1) WHERE original_id=?"
    ).run(o);
    selected = focus
      ? [focus]
      : brief
        ? (db
            .prepare("SELECT * FROM work_cards WHERE turn_id=? ORDER BY created_at,rowid")
            .all(String(brief.turn_id)) as unknown as Card[])
        : [];
    const focusWorkMap = new Map<string, NonNullable<typeof w>>();
    if (w) focusWorkMap.set(w.work_id, w);
    const extraTargets: string[] = [r.text];
    for (const att of r.attachments ?? []) {
      if (att.path) extraTargets.push(att.path);
      if (att.name) extraTargets.push(att.name);
    }
    for (const card of selected) {
      if (card.work_id && !focusWorkMap.has(card.work_id)) {
        const cw = getWork(db, card.work_id);
        if (cw && permitted(db, cw)) focusWorkMap.set(cw.work_id, cw);
      }
      const cardFacets = parse<LiteFacets>(card.facets_json);
      for (const draft of cardFacets.replyDrafts ?? []) {
        if (draft.recipient) extraTargets.push(draft.recipient);
        if (draft.sourceRef) {
          const srcOrig = original(db, draft.sourceRef, domain);
          if (srcOrig?.actor_id) extraTargets.push(srcOrig.actor_id);
          if (srcOrig?.actor_name) extraTargets.push(srcOrig.actor_name);
        }
      }
      for (const plan of cardFacets.filePlans ?? []) {
        if (plan.fileRef) {
          const fileOrig = original(db, plan.fileRef, domain);
          if (fileOrig?.locator) extraTargets.push(fileOrig.locator);
        }
      }
      for (const art of cardFacets.artifacts ?? []) {
        if (art.filePath) extraTargets.push(art.filePath);
        else if (art.title) extraTargets.push(art.title);
      }
      for (const citeOrig of materials(db, domain, refsOf(card))) {
        if (citeOrig.origin_class !== "owner") {
          if (citeOrig.actor_id) extraTargets.push(citeOrig.actor_id);
          if (citeOrig.actor_name) extraTargets.push(citeOrig.actor_name);
        }
        if (citeOrig.category === "workspace" && citeOrig.locator) {
          extraTargets.push(citeOrig.locator);
        }
      }
    }
    const item = requireItem(original(db, o, domain, false));
    ctx = {
      ...makeContext(store, io, domain, [item], r.text, {
        relatedWorks: [...focusWorkMap.values()],
        extraTargets,
      }),
      user: r.text,
      pending: [],
    };
    if (r.text.trim() && initialSearchQuery !== r.text && ctx.searchCache) {
      const relatedExternal = searchLoomDetailed(db, initialSearchQuery, {
        domain,
        external: true,
        at: io.now,
        knownAt: io.now,
        limit: 20,
        checkedSources: io.checkedSources,
      });
      if (!relatedExternal.error) {
        ctx.searchCache.set(
          {
            query: r.text,
            domain,
            external: true,
            at: io.now,
            knownAt: io.now,
            dataVersion: String(store.mutationVersion),
          },
          20,
          relatedExternal
        );
        const extraOriginalRefs = relatedExternal.hits
          .filter((h) => h.kind === "original")
          .map((h) => ({ originalId: h.id }));
        for (const extraOrig of materials(db, domain, extraOriginalRefs)) {
          if (ctx.os.length >= 20) break;
          if (!ctx.os.some((v) => v.original_id === extraOrig.original_id) && extraOrig.active) {
            ctx.os.push(extraOrig);
          }
        }
        for (const hit of relatedExternal.hits) {
          if (hit.kind !== "fact" || ctx.facts.some((f) => f.fact_id === hit.id)) continue;
          const factRow = db
            .prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
            .get(hit.id) as unknown as (typeof ctx.facts)[number] | undefined;
          if (factRow && permitted(db, factRow)) ctx.facts.push(factRow);
        }
      }
    }
    if (brief) {
      const listed = selected.filter(
        (c) =>
          c.card_state !== "dismissed" &&
          c.card_state !== "prepared" &&
          !(
            c.work_id &&
            c.card_state === "superseded" &&
            currentCard(db, c.work_id)?.turn_id === c.turn_id
          ) &&
          permitted(db, c, false)
      );
      check(
        r.focusedCardIds &&
          listed.length === r.focusedCardIds.length &&
          listed.every((c, i) => c.card_id === r.focusedCardIds?.[i]),
        "简报顺序已变化，请重新确认编号"
      );
      selected.splice(0, selected.length, ...listed);
    }
    const ordered = selected.map((c) => c.work_id ?? "");
    if (r.workId) ordered.unshift(r.workId);
    const scoped = ordered
      .map((id) => getWork(db, id))
      .filter((v) => v && v.domain === domain && permitted(db, v));
    for (const row of scoped)
      if (row && !ctx.works.some((v) => v.work_id === row.work_id)) ctx.works.push(row);
    const add = materials(db, domain, [...selected.flatMap(refsOf), ...(w ? refsOf(w) : [])]);
    for (const a of add) if (!ctx.os.some((v) => v.original_id === a.original_id)) ctx.os.push(a);
    history = (
      db
        .prepare(
          "SELECT turn_id,domain,role,content_md,citations_json FROM agent_turns WHERE domain=? AND turn_id<>? ORDER BY created_at DESC,rowid DESC LIMIT 10"
        )
        .all(domain, userId) as unknown as typeof history
    )
      .filter((t) => permitted(db, t))
      .reverse();
    links = selected.map((c) => {
      check(c.domain === domain && permitted(db, c), "卡片权限已改变");
      const f = parse<LiteFacets>(c.facets_json);
      const idx = ctx.works.findIndex((w) => w.work_id === c.work_id);
      return {
        title: c.title,
        work: idx < 0 ? null : "W" + (idx + 1),
        options: f.advice?.options,
        selected: f.chosenOptionId,
        summary: c.prepared_summary,
      };
    });
  } catch (err) {
    dropOrphanOwnerOriginal();
    throw err;
  }
  const standalone = configure && !focus && !brief && !w && !r.attachments?.length;
  let out: Awaited<ReturnType<typeof evaluate>>;
  let result: Awaited<ReturnType<ConversationExecution["execute"]>> | undefined;
  try {
    if (driver) {
      result = await driver.execute({
        ctx,
        selected,
        links,
        history,
        standalone: !!standalone,
        work: w ? "W" + (ctx.works.findIndex((row) => row.work_id === w.work_id) + 1) : undefined,
      });
      io.signal?.throwIfAborted();
      out = result.outcome;
    } else
      out = await evaluate(store, io, ctx, {
        instruction: "",
        mode: "standalone",
        standaloneMeta: {
          standalone: Boolean(standalone),
          hasQuotedMaterials: quotedMaterials.length > 0,
          hasFocusOrBrief: Boolean(focus || brief || w),
        },
        body: {
          text: r.text,
          ...(quotedMaterials.length
            ? {
                quotedMaterials: quotedMaterials.map((q) => ({
                  sourceKind: q.sourceKind,
                  sourceId: q.sourceId,
                  range: [q.startOffset, q.endOffset],
                  version: q.versionDigest,
                  text: q.text,
                })),
              }
            : {}),
          links,
          work: w ? "W" + (ctx.works.findIndex((row) => row.work_id === w.work_id) + 1) : undefined,
          history: history.map((h) => ({ role: h.role, text: h.content_md.slice(0, 1600) })),
        },
      });
  } catch (err) {
    dropOrphanOwnerOriginal();
    throw err;
  }
  if (out.setting) {
    const mixed = out.memoryOps.length || out.workOps.length || out.workDecisions.length || out.alert;
    let answer: string;
    try {
      answer =
        !standalone || mixed
          ? "请单独告诉我需要调整的设置。本次没有改动。"
          : await resolveSetting(io, r.text, out.setting, configure);
    } catch (err) {
      dropOrphanOwnerOriginal();
      throw err;
    }
    const id = driver?.replyId ?? randomUUID();
    // Keep locally generated settings answers out of model history and memory retrieval.
    store.tx(() => {
      dropOrphanOwnerOriginal();
      record([]);
      driver?.finish(id);
      insertTurn(db, id, domain, "assistant_reply", answer, replyAt(), []);
    });
    return id;
  }
  let cites: ReturnType<typeof collectRefs>;
  let answer: string;
  try {
    check(out.answer, "本轮未获取到答复");
    cites = collectRefs(ctx, out.citations, out.factRefs);
    answer = out.answer;
  } catch (err) {
    dropOrphanOwnerOriginal();
    throw err;
  }
  const id = driver?.replyId ?? randomUUID();
  let changed: string[];
  try {
    changed = store.tx(() => {
      // Promote staged prompt from local_only -> full only at commit time when neither offline nor localOnly.
      if (!offline && !result?.localOnly) {
        const sharedSourceId = `owner:${domain}:shared`;
        store.source({
          source_id: sharedSourceId,
          domain,
          category: "agent_decision",
          collection_state: "active",
          access_tier: "full",
          project_scope_id: null,
        });
        db.prepare("UPDATE originals SET source_id=? WHERE original_id=?").run(sharedSourceId, o);
      }
      const liveContext = {
        ...ctx,
        pending: [],
        user: r.text,
        ...(offline || result?.localOnly ? { external: false } : {}),
      };
      let ids: string[];
      if (driver && brief && out.workOps.length) {
        const batch = commitBrief(store, liveContext, out, selected);
        ids = batch.changed;
        if (batch.notice) answer = out.answer = batch.notice;
      } else {
        for (const c of selected) {
          const live = targetCard(store, c.card_id);
          check(
            live.updated_at === c.updated_at && live.card_state === c.card_state,
            "简报已更新，请重新核对"
          );
        }
        ids = commitDecisions(store, liveContext, out);
      }
      if (ids.length || out.memoryOps.length)
        db.prepare(
          "UPDATE originals SET metadata_json=json_remove(metadata_json,'$.question') WHERE original_id=?"
        ).run(o);
      if (offline || result?.localOnly) {
        const localSourceId = `owner:${domain}:local`;
        store.source({
          source_id: localSourceId,
          domain,
          category: "agent_decision",
          collection_state: "active",
          access_tier: "local_only",
          project_scope_id: null,
        });
        db.prepare("UPDATE originals SET source_id=? WHERE original_id=?").run(localSourceId, o);
      }
      const inputs = uniqueRefs([
        { originalId: o },
        ...cites,
        ...selected.flatMap(refsOf),
        ...(result?.references ?? []),
      ]);
      record(inputs, focus?.card_id);
      driver?.finish(id);
      insertTurn(db, id, domain, "assistant_reply", answer, replyAt(), inputs);
      if (result?.facets && driver) savePresentation(store, driver, ctx, result, inputs);
      else if (cites.length && !ids.length)
        store.card(
          {
            turn_id: id,
            domain,
            title: "记忆核查",
            status_badge: "记忆核查",
            dedupe_key: key(id),
            prepared_summary: answer.slice(0, 160),
            facets_json: JSON.stringify({
              memoryInspect: cites.flatMap((r) => (r.factId ? [r.factId] : [])),
            }),
            citations_json: JSON.stringify(
              result?.localOnly ? uniqueRefs([{ originalId: o }, ...cites]) : cites
            ),
            card_state: "open",
          },
          io.now
        );
      if (!focus && !brief && !w && localRefs.length)
        store.card(
          {
            turn_id: id,
            domain,
            title: "本机记忆",
            status_badge: "仅本机",
            dedupe_key: key(id, "local"),
            prepared_summary: local[0]?.text.slice(0, 160) ?? "找到仅限本机查看的关联记录。",
            facets_json: JSON.stringify({
              memoryInspect: local.filter((h) => h.kind === "fact").map((h) => h.id),
            }),
            citations_json: JSON.stringify(localRefs),
            card_state: "open",
          },
          io.now
        );
      return ids;
    });
  } catch (err) {
    dropOrphanOwnerOriginal();
    throw err;
  }
  for (const workId of changed) {
    const fresh = getWork(db, workId);
    if (!fresh || ["done", "cancelled"].includes(fresh.progress_state)) continue;
    if (!currentCard(db, workId))
      saveCard(
        store,
        fresh,
        io.now,
        { sensitive: steps(fresh).sensitive },
        refsOf(fresh),
        fresh.progress_note
      );
    const c = currentCard(db, workId);
    if (!c) continue;
    db.prepare("UPDATE work_cards SET turn_id=?,card_state='open' WHERE card_id=?").run(id, c.card_id);
    if (!result?.localOnly && (steps(fresh).prepareAt ?? Infinity) <= io.now) {
      try {
        await prepareWork(store, io, fresh);
      } catch {
        io.signal?.throwIfAborted();
      }
    }
  }
  return id;
}
export { learnPreference, stopPreference } from "./LoomPreference.js";
