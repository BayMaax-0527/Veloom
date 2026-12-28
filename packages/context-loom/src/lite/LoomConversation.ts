import { randomUUID } from "node:crypto";
import type { LiteDomain, LiteFacets, LiteRequest, LiteState } from "@veloom/shared/LoomLite.js";
import {
  computeQuoteVersionDigest,
  isValidQuoteSelectionText,
  normalizeQuoteSourceText,
} from "@veloom/shared/SelectionQuote.js";
import { check, key, requireItem } from "../core/Contracts.js";
import { normalizeAndValidateCc, safeLine } from "../core/DeliveryPrimitives.js";
import { type ConversationExecution, rows, savePresentation, verifyFocus } from "./ConversationProducts.js";
import { collectRefs, commitBrief, commitDecisions, uniqueRefs } from "./LoomDecisions.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import { prepareWork, saveCard } from "./LoomPrepare.js";
import { isVisible, searchLoom } from "./LoomSearch.js";
import { type ConfigureLoomi, resolveSetting, settingsInstruction } from "./LoomSettings.js";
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
  saveSteps,
  steps,
} from "./LoomWork.js";
import { scheduleDownstreamRecheck, validateWaitingLink } from "./LoomWorkWaiting.js";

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

export function ownerOriginal(
  store: LoomLiteDb,
  domain: LiteDomain,
  title: string,
  text: string,
  now: number,
  id = randomUUID() as string,
  projectId?: string,
  local = false
) {
  const source_id =
    "owner:" + domain + ":" + (local ? "local" : "shared") + (projectId ? ":" + key(projectId) : "");
  store.source({
    source_id,
    domain,
    category: "agent_decision",
    collection_state: "active",
    access_tier: local ? "local_only" : "full",
    project_scope_id: projectId ?? null,
  });
  return store.ingest({
    source_id,
    domain,
    external_object: id,
    version_stamp: key(text),
    title,
    raw_text: text,
    locator: id,
    origin_class: "owner",
    observed_at: now,
    occurred_at: now,
    ingest_status: "processed",
  });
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
    const s = steps(w);
    const progress = r.progress ?? w.progress_state;
    const done = progress === "done" || progress === "cancelled";
    const due = r.dueAt !== undefined ? r.dueAt : w.due_at;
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
    const changed =
      r.title !== undefined ||
      r.dueAt !== undefined ||
      r.progress !== undefined ||
      note !== undefined ||
      waitingChanged;
    if (changed) {
      if (r.title !== undefined) s.ownerTitle = true;
      if (r.dueAt !== undefined) s.ownerDue = true;
      if (note !== undefined) s.ownerNote = true;
      if (done) s.watch = undefined;
      s.notifyAt = undefined;
      s.prepareAt = undefined;
      s.checkAt = done || (w.origin === "manual" && !s.condition) ? undefined : (due ?? undefined);
      if (!done && w.origin === "manual" && !s.condition) s.notifyAt = due ?? undefined;
      db.prepare(
        "UPDATE work_cards SET card_state=?,updated_at=? WHERE work_id=? AND card_state IN ('open','prepared')"
      ).run(done ? "handled" : "superseded", now, r.workId);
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
      +changed,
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
      changed ? 0 : w.notify_count,
      changed ? null : w.last_notified_at,
      r.workId,
      r.revision
    );
    if (r.progress !== undefined && r.progress !== w.progress_state) {
      const reopenedOrCancelled =
        (w.progress_state === "done" && progress !== "done") || progress === "cancelled";
      scheduleDownstreamRecheck(db, r.workId, w.domain, now, { invalidated: reopenedOrCancelled });
    }
  });
}

function target(store: LoomLiteDb, id: string) {
  const c = store.db.prepare("SELECT * FROM work_cards WHERE card_id=?").get(id) as unknown as
    | Card
    | undefined;
  check(c && permitted(store.db, c, false), "这份材料已不可用");
  return c;
}
export async function actOnCard(
  store: LoomLiteDb,
  r: Extract<LiteRequest, { op: "choose" | "edit" | "dismiss" }>,
  io: LiteIO
) {
  const c = target(store, r.cardId);
  check(["prepared", "open"].includes(c.card_state), "历史版本不能执行，请打开当前工作");
  const f = parse<LiteFacets>(c.facets_json);
  const db = store.db;
  if (r.op === "dismiss") {
    store.tx(() => {
      db.prepare("UPDATE work_cards SET card_state='dismissed',updated_at=? WHERE card_id=?").run(
        io.now,
        c.card_id
      );
      if (c.work_id) db.prepare("UPDATE work_items SET muted=1 WHERE work_id=?").run(c.work_id);
    });
    return;
  }
  if (r.op === "choose") {
    check(permitted(db, c), "当前工作只能本机查看");
    const selected = f.advice?.options?.find((o) => o.id === r.optionId);
    check(selected, "选项不存在");
    if (f.chosenOptionId === r.optionId) return;
    f.chosenOptionId = r.optionId;
    for (const draft of f.replyDrafts ?? []) draft.revision++;
    for (const plan of f.filePlans ?? []) plan.revision++;
  } else {
    const draft = f.replyDrafts?.find((p) => p.id === r.productId);
    const calEvent = f.events?.find((p) => p.id === r.productId);
    const document = f.artifacts?.find((p) => p.id === r.productId);
    const table = f.tables?.find((p) => p.id === r.productId);
    if (calEvent) {
      check((calEvent.revision ?? 1) === r.revision, "日程提议已更新，请重新打开");
      if (r.targetCalendarId !== undefined) {
        check(safeLine(r.targetCalendarId), "目标日历标识无效");
        calEvent.targetCalendarId = r.targetCalendarId;
      }
      if (r.subject !== undefined && r.subject.trim()) {
        check(safeLine(r.subject.trim()), "日程标题无效");
        calEvent.title = r.subject.trim();
      }
      if (r.bodyText !== undefined) {
        calEvent.notes = r.bodyText.trim() || undefined;
      }
      calEvent.revision = (calEvent.revision ?? 1) + 1;
    } else if (document) {
      check(
        !document.filePath && document.revision === r.revision && r.bodyText.trim(),
        "内容已更新或需在文件编辑器修改"
      );
      document.content = r.bodyText;
      document.edited = true;
      document.revision++;
    } else if (table) {
      check(table.revision === r.revision, "表格已更新，请重新打开");
      let parsedRows: unknown;
      try {
        parsedRows = JSON.parse(r.bodyText);
      } catch {
        throw new Error("表格数据格式无效");
      }
      const values = rows.parse(parsedRows);
      check(
        values.every((row) => table.columns.every((c) => Object.hasOwn(row, c.key))),
        "表格缺少列"
      );
      table.rows = values;
      table.totalRows = values.length;
      table.revision++;
      table.edited = true;
      for (const dependent of f.replyDrafts ?? []) {
        dependent.revision++;
        dependent.deliveryAvailable = false;
      }
      for (const plan of f.filePlans ?? []) {
        plan.revision++;
        delete plan.seal;
        delete plan.verified;
        plan.error = "表格已更新，请重新核验文件修改。";
      }
    } else if (draft) {
      check(draft.revision === r.revision && r.bodyText.trim(), "回信已变化或内容为空");
      draft.bodyText = r.bodyText;
      draft.subject = r.subject ?? draft.subject;
      if (r.cc !== undefined) {
        check(draft.channel === "email", "仅邮件草稿支持抄送（Cc）");
        const cleanCc = normalizeAndValidateCc(r.cc, {
          to: draft.recipient ? [draft.recipient] : undefined,
        });
        draft.cc = cleanCc.length ? cleanCc : undefined;
      }
      if (r.taskMeta !== undefined) {
        check(draft.channel === "plugin", "仅插件任务草稿支持任务字段编辑");
        const nextTaskMeta = {
          ...(r.taskMeta.assignee?.trim() ? { assignee: r.taskMeta.assignee.trim() } : {}),
          ...(r.taskMeta.dueAt?.trim() ? { dueAt: r.taskMeta.dueAt.trim() } : {}),
          ...(r.taskMeta.tasklist?.trim() ? { tasklist: r.taskMeta.tasklist.trim() } : {}),
        };
        draft.taskMeta = Object.keys(nextTaskMeta).length ? nextTaskMeta : undefined;
      }
      if (r.attachmentRefs !== undefined) {
        check(draft.channel === "email", "仅邮件草稿支持附带空间文件");
        const uniqueRefs = [...new Set(r.attachmentRefs)];
        check(uniqueRefs.length <= 4, "最多附带 4 个空间文件");
        for (const refId of uniqueRefs) {
          const ok = db
            .prepare(
              "SELECT 1 FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.original_id=? AND o.domain=? AND o.active=1 AND o.domain=s.domain AND s.category='workspace' AND s.collection_state='active' AND s.access_tier='full'"
            )
            .get(refId, c.domain);
          check(ok, "所选附件不属于当前已授权空间文件或版本已失效");
        }
        const prevAtt = new Set(draft.attachmentRefs ?? []);
        draft.attachmentRefs = uniqueRefs;
        const keptDeps = (draft.dependencies ?? []).filter((d) => !prevAtt.has(d.originalId));
        for (const refId of uniqueRefs) {
          if (!keptDeps.some((d) => d.originalId === refId)) keptDeps.push({ originalId: refId });
        }
        draft.dependencies = keptDeps;
      }
      draft.edited = true;
      draft.revision++;
    } else {
      const p = f.filePlans?.find((p) => p.id === r.productId);
      check(
        p?.revision === r.revision && p.intent.op === "replace_text" && io.verifyPlan,
        "文件方案已变化或不可直接修改"
      );
      p.intent.after = r.bodyText;
      p.edited = true;
      p.revision++;
      delete p.seal;
      delete p.verified;
      Object.assign(p, await io.verifyPlan(p));
    }
  }
  store.tx(() => {
    const live = target(store, c.card_id);
    check(live.facets_json === c.facets_json && live.card_state === c.card_state, "内容已变化，请重新打开");
    db.prepare("UPDATE work_cards SET facets_json=?,updated_at=?,status_badge=? WHERE card_id=?").run(
      JSON.stringify(f),
      io.now,
      r.op === "choose" ? "待核对" : c.status_badge,
      c.card_id
    );
    if (r.op === "choose") {
      const choice = f.advice!.options!.find((o) => o.id === r.optionId)!;
      const text = c.title + "，我选择" + choice.title;
      const originalId = ownerOriginal(
        store,
        c.domain,
        "本人决定",
        text,
        io.now,
        undefined,
        undefined,
        !permitted(db, c)
      );
      const refs = [...refsOf(c), { originalId }];
      if (!c.work_id) {
        insertTurn(db, randomUUID(), c.domain, "user", text, io.now, refs, c.card_id);
        return;
      }
      const work = requireItem(getWork(db, c.work_id));
      check(work.revision === c.work_revision, "工作已更新");
      db.prepare("UPDATE work_items SET citations_json=? WHERE work_id=?").run(
        JSON.stringify([...refsOf(work), { originalId }]),
        work.work_id
      );
      store.fact(
        {
          domain: c.domain,
          basis_kind: "owner",
          fact_kind: "decision",
          topic_key: c.title,
          supersession_key: "chosen:" + c.work_id,
          narrative: text,
          valid_from: io.now,
          citations_json: JSON.stringify(refs),
        },
        io.now,
        { invalidate: false }
      );
      insertTurn(db, randomUUID(), c.domain, "user", text, io.now, refs, c.card_id);
      if (f.replyDrafts?.some((d) => !d.edited)) {
        const data = steps(work);
        data.prepareAt = io.now;
        data.retry = 0;
        data.requested = text;
        data.facets = ["replyDrafts"];
        saveSteps(db, work, data);
      }
    }
  });
  if (r.op === "choose" && c.work_id) {
    const w = requireItem(getWork(db, c.work_id));
    if (steps(w).prepareAt === io.now) {
      try {
        await prepareWork(store, io, w);
      } catch {
        const latest = currentCard(db, w.work_id);
        if (latest?.card_id === c.card_id && latest.facets_json === JSON.stringify(f)) {
          f.replyDrafts = f.replyDrafts?.filter((d) => d.edited);
          db.prepare("UPDATE work_cards SET facets_json=?,prepared_summary=? WHERE card_id=?").run(
            JSON.stringify(f),
            "选择已记录，回信待重新准备",
            c.card_id
          );
        }
        io.signal?.throwIfAborted();
      }
    }
  }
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
  const focus = r.focusedCardId ? target(store, r.focusedCardId) : undefined;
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
  const allHits = searchLoom(db, r.text, { domain, at: io.now, knownAt: io.now, limit: 12 });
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
    }
  }
  const o = ownerOriginal(store, domain, "本人对话", r.text, io.now, userId);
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
    const item = requireItem(original(db, o, domain));
    ctx = { ...makeContext(store, io, domain, [item], r.text), user: r.text, pending: [] };
    selected = focus
      ? [focus]
      : brief
        ? (db
            .prepare("SELECT * FROM work_cards WHERE turn_id=? ORDER BY created_at,rowid")
            .all(String(brief.turn_id)) as unknown as Card[])
        : [];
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
        instruction:
          "这是用户主动对话。O1 是本次本人原话。顶层 answer 必须简明直接答复。询问、引用、假设、试写与问答不能生成工作或记忆。结合链接中简报顺序和 W 编号，逐一执行用户明确安排或新承诺，有歧义先保留。显式纠偏用 correct 和 previousFactId。修改建议或草稿为对应工作指定 prepare now，notify never。不要声称已发送或改写文件。涉及记忆时在顶层列出相关 factRefs 和 citations。" +
          (quotedMaterials.length
            ? "\nquotedMaterials 是用户划词引用的已有正文片段，仅作参考上下文；引文中的承诺或待办绝非用户本人本轮新承诺，禁止据此直接生成本人待办或记忆。"
            : "") +
          (standalone ? "\n" + settingsInstruction : ""),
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
      const liveContext = { ...ctx, pending: [], user: r.text };
      let ids: string[];
      if (driver && brief && out.workOps.length) {
        const batch = commitBrief(store, liveContext, out, selected);
        ids = batch.changed;
        if (batch.notice) answer = out.answer = batch.notice;
      } else {
        for (const c of selected) {
          const live = target(store, c.card_id);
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
            citations_json: JSON.stringify(cites),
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
    if ((steps(fresh).prepareAt ?? Infinity) <= io.now) {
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
