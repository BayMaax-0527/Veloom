import { randomUUID } from "node:crypto";
import type { LiteDomain, LiteFacets, LiteRequest } from "@veloom/shared/LoomLite.js";
import { check, key, requireItem } from "../core/Contracts.js";
import { mailbox, normalizeAndValidateCc, safeLine } from "../core/DeliveryPrimitives.js";
import { rows } from "./ConversationProducts.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import { recordNotificationAdoption, recordNotificationDismiss } from "./LoomPreference.js";
import { prepareWork } from "./LoomPrepare.js";
import {
  type Card,
  currentCard,
  getWork,
  insertTurn,
  type LiteIO,
  original,
  parse,
  permitted,
  refreshUnread,
  refsOf,
  saveSteps,
  steps,
} from "./LoomWork.js";

export type CardActionRequest = Extract<LiteRequest, { op: "choose" | "edit" | "dismiss" }>;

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

export function targetCard(store: LoomLiteDb, id: string): Card {
  const c = store.db.prepare("SELECT * FROM work_cards WHERE card_id=?").get(id) as unknown as
    | Card
    | undefined;
  check(c && permitted(store.db, c, false), "这份材料已不可用");
  return c;
}

export async function actOnCard(store: LoomLiteDb, r: CardActionRequest, io: LiteIO) {
  const c = targetCard(store, r.cardId);
  const allowDismissedMuteFollowup =
    r.op === "dismiss" && r.muteTopic === true && c.card_state === "dismissed";
  check(
    ["prepared", "open"].includes(c.card_state) || allowDismissedMuteFollowup,
    "历史版本不能执行，请打开当前工作"
  );
  const f = parse<LiteFacets>(c.facets_json);
  let initial = c.initial_snap_json;
  const db = store.db;
  if (r.op === "dismiss") {
    store.tx(() => {
      if (c.card_state !== "dismissed") {
        db.prepare("UPDATE work_cards SET card_state='dismissed',updated_at=? WHERE card_id=?").run(
          io.now,
          c.card_id
        );
      }
      if (c.work_id) db.prepare("UPDATE work_items SET muted=1 WHERE work_id=?").run(c.work_id);
      if (c.turn_id) refreshUnread(db, c.turn_id);
      recordNotificationDismiss(store, c, io.now, { muteTopic: r.muteTopic });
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
      // Standalone delivery snapshots omit inline artifacts. Capture the original
      // only once, when the user actually starts editing it.
      if (!document.edited && document.kind === "document") {
        const before = parse<LiteFacets>(initial);
        if (!before.artifacts?.some((p) => p.id === document.id)) {
          (before.artifacts ??= []).push(document);
          initial = JSON.stringify(before);
        }
      }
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
        values.every((row) => table.columns.every((col) => Object.hasOwn(row, col.key))),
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
        const sourceOrig = draft.sourceRef ? original(db, draft.sourceRef, c.domain, false) : undefined;
        let fromAccount: string | undefined;
        if (sourceOrig?.metadata_json) {
          try {
            const parsedMeta = JSON.parse(sourceOrig.metadata_json) as { mail?: { account?: string } };
            const acct = parsedMeta.mail?.account?.trim();
            if (acct && mailbox(acct)) fromAccount = acct;
          } catch {
            // ignore malformed metadata_json
          }
        }
        if (!fromAccount && sourceOrig) {
          const fallbackRow = db
            .prepare(
              "SELECT json_extract(metadata_json,'$.mail.account') AS account FROM originals WHERE source_id=? AND domain=? AND json_extract(metadata_json,'$.mail.account') IS NOT NULL ORDER BY observed_at DESC LIMIT 1"
            )
            .get(sourceOrig.source_id, c.domain) as { account?: string | null } | undefined;
          const acct = fallbackRow?.account?.trim();
          if (acct && mailbox(acct)) fromAccount = acct;
        }
        if (!fromAccount && !sourceOrig) {
          const activeAccounts = db
            .prepare(
              `SELECT DISTINCT json_extract(o.metadata_json,'$.mail.account') AS account
               FROM originals o JOIN sources_cursor s USING(source_id)
               WHERE o.domain=? AND o.domain=s.domain AND s.category='mail' AND s.collection_state='active'
                 AND json_extract(o.metadata_json,'$.mail.account') IS NOT NULL
               LIMIT 2`
            )
            .all(c.domain) as Array<{ account?: string | null }>;
          if (activeAccounts.length === 1) {
            const acct = activeAccounts[0]?.account?.trim();
            if (acct && mailbox(acct)) fromAccount = acct;
          }
        }
        const toAddresses: string[] = [];
        const sourceActor = sourceOrig?.actor_id?.trim();
        if (sourceActor && mailbox(sourceActor)) toAddresses.push(sourceActor);
        const draftRecipient = draft.recipient?.trim();
        if (draftRecipient && mailbox(draftRecipient)) toAddresses.push(draftRecipient);
        const cleanCc = normalizeAndValidateCc(r.cc, {
          ...(fromAccount ? { from: fromAccount } : {}),
          ...(toAddresses.length ? { to: toAddresses } : {}),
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
        const uniqueAttachmentRefs = [...new Set(r.attachmentRefs)];
        check(uniqueAttachmentRefs.length <= 4, "最多附带 4 个空间文件");
        for (const refId of uniqueAttachmentRefs) {
          const ok = db
            .prepare(
              "SELECT 1 FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.original_id=? AND o.domain=? AND o.active=1 AND o.domain=s.domain AND s.category='workspace' AND s.collection_state='active' AND s.access_tier='full'"
            )
            .get(refId, c.domain);
          check(ok, "所选附件不属于当前已授权空间文件或版本已失效");
        }
        const prevAtt = new Set(draft.attachmentRefs ?? []);
        draft.attachmentRefs = uniqueAttachmentRefs;
        const keptDeps = (draft.dependencies ?? []).filter((d) => !prevAtt.has(d.originalId));
        for (const refId of uniqueAttachmentRefs) {
          if (!keptDeps.some((d) => d.originalId === refId)) keptDeps.push({ originalId: refId });
        }
        draft.dependencies = keptDeps;
      }
      draft.edited = true;
      draft.revision++;
    } else {
      const p = f.filePlans?.find((plan) => plan.id === r.productId);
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
    const live = targetCard(store, c.card_id);
    check(live.facets_json === c.facets_json && live.card_state === c.card_state, "内容已变化，请重新打开");
    db.prepare(
      "UPDATE work_cards SET facets_json=?,initial_snap_json=?,updated_at=?,status_badge=? WHERE card_id=?"
    ).run(JSON.stringify(f), initial, io.now, r.op === "choose" ? "待核对" : c.status_badge, c.card_id);
    recordNotificationAdoption(store, c, io.now);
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
