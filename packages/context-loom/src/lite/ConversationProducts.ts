import { randomUUID } from "node:crypto";
import { followUpExpectationSchema } from "@veloom/shared/LoomFollowUp.js";
import type {
  LiteArtifactView,
  LiteCitation,
  LiteDomain,
  LiteFacets,
  LiteRequest,
} from "@veloom/shared/LoomLite.js";
import { normalizePresentTables } from "@veloom/shared/LoomTools.js";
import { z } from "zod";
import { type Authorization, check, key } from "../core/Contracts.js";
import { mailbox, normalizeAndValidateCc, safeLine } from "../core/DeliveryPrimitives.js";
import { ownerProhibitsMail } from "../core/Disclosure.js";
import { mailAddress } from "./ActionAddress.js";
import { standaloneRecipient, standaloneSender, standaloneSnapshot } from "./ActionScope.js";
import {
  type Context,
  collectRefs,
  decisions,
  type Outcome,
  shownOriginalByRef,
  uniqueRefs,
} from "./LoomDecisions.js";
import { verifyDraftAmountsAgainstWorkbook } from "./LoomDraftAmountAudit.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import { type Card, type LiteIO, type Original, parse, permitted, refsOf } from "./LoomWork.js";

const title = z.string().trim().min(1),
  id = title.optional();
export const rows = z.array(z.record(z.string(), z.union([z.string(), z.number().finite()])));
const table = z
  .object({
    id,
    title,
    columns: z
      .array(z.object({ key: title, label: title, align: z.enum(["left", "right"]).optional() }))
      .min(1),
    rows,
    summary: z.string().optional(),
  })
  .refine(
    (t) =>
      new Set(t.columns.map((c) => c.key)).size === t.columns.length &&
      t.rows.every((r) => t.columns.every((c) => Object.hasOwn(r, c.key))),
    "表头与行数据不符"
  );
const document = z.object({
  id,
  title,
  kind: z.enum(["document", "mindmap", "html"]).default("document"),
  summary: z.string().optional(),
  content: title,
});
const reply = z.object({
  id,
  subject: z.string().default(""),
  bodyText: title,
  recipient: id,
  cc: z.array(z.string()).max(10).nullish(),
  sourceRef: z.string().optional(),
  attachmentRefs: z.array(title).optional(),
  followUpExpectation: followUpExpectationSchema.optional(),
});
const date = z.union([
  z.iso.datetime({ offset: true }).transform((s) => Date.parse(s)),
  z.number().int().positive().max(8640000000000000),
]);
const event = z
  .object({
    id,
    title,
    startAt: date,
    endAt: date,
    allDay: z.boolean().optional(),
    timezone: id,
    location: id,
    notes: z.string().max(4000).optional(),
    attendees: z.array(title).optional(),
  })
  .refine((e) => e.startAt < e.endAt, "结束应晚于开始");
const adviceOption = z.object({
  id: title,
  title,
  pros: title.optional(),
  risk: title.optional(),
  recommended: z.boolean().optional(),
});
const advice = z.object({
  summary: id,
  steps: z.array(title).optional(),
  unknowns: z.array(title).max(12).optional(),
  options: z.array(adviceOption).optional(),
});
const cellScalar = z.union([z.string().max(2000), z.number().finite(), z.boolean(), z.null()]);
const change = z.object({
  id,
  title,
  fileRef: title,
  optionId: id,
  intent: z.discriminatedUnion("op", [
    z.object({ op: z.literal("replace_text"), before: title, after: z.string().max(4000) }),
    z.object({
      op: z.literal("replace_hunks"),
      hunks: z
        .array(z.object({ before: title, after: z.string().max(4000) }))
        .min(1)
        .max(8),
    }),
    z.object({ op: z.literal("move_detail"), rowRef: title, destinationSheet: title }),
    z.object({
      op: z.literal("update_cells"),
      sheet: title,
      rowRef: title,
      edits: z
        .array(
          z.object({
            columnHeader: title,
            beforeValue: cellScalar,
            afterValue: cellScalar,
          })
        )
        .min(1)
        .max(16),
    }),
    z.object({
      op: z.literal("append_detail_row"),
      sheet: title,
      values: z.array(cellScalar).min(1).max(256),
    }),
  ]),
});
const normalizedTables = z.preprocess((value) => {
  try {
    return normalizePresentTables(value);
  } catch {
    return value;
  }
}, z.array(table));
const products = z.object({
  tables: normalizedTables.optional(),
  artifacts: z.array(document).optional(),
  replyDrafts: z.array(reply).optional(),
  events: z.array(event).optional(),
  advice: advice.optional(),
  sensitive: id,
  filePlans: z.array(change).optional(),
});
export const presentation = decisions.extend({
  answer: z.string().optional(),
  title: id,
  facets: products.optional(),
});
export type Presentation = z.infer<typeof presentation>;
export type ChatRequest = Extract<LiteRequest, { op: "chat" }>;
export type Preparation = {
  ctx: Context;
  links: unknown[];
  history: { turn_id?: string; role: string; content_md: string }[];
  selected: Card[];
  standalone: boolean;
  work?: string;
};
export interface ConversationExecution {
  userId: string;
  replyId: string;
  finish: (id: string) => void;
  auth: Authorization;
  execute: (input: Preparation) => Promise<{
    outcome: Outcome;
    facets?: LiteFacets;
    title?: string;
    references?: LiteCitation[];
    explicitCitations?: LiteCitation[];
    previous?: Card;
    localOnly?: boolean;
  }>;
}

export function allProducts(f: LiteFacets) {
  return [
    ...(f.tables ?? []),
    ...(f.artifacts ?? []),
    ...(f.events ?? []),
    ...(f.replyDrafts ?? []),
    ...(f.filePlans ?? []),
  ];
}
export function verifyFocus(card: Card | undefined, r: ChatRequest) {
  const f = card ? parse<LiteFacets>(card.facets_json) : undefined;
  if (r.productId || r.productRevision) {
    const item = f && allProducts(f).find((p) => p.id === r.productId);
    check(
      item && (!r.productRevision || r.productRevision === item.revision),
      "选中的成果已更新，请重新打开"
    );
  }
  return f;
}

export function collision(store: LoomLiteDb, domain: LiteDomain, start: number, end: number) {
  const entries = store.db
    .prepare(`SELECT o.metadata_json FROM originals o JOIN sources_cursor s USING(source_id)
 WHERE o.domain=? AND o.domain=s.domain AND o.external_object<>'' AND s.category='calendar' AND o.active=1 AND s.collection_state='active'
 AND json_type(o.metadata_json,'$.calendar')='object'`)
    .all(domain);
  for (const row of entries) {
    const c = JSON.parse(String(row.metadata_json)).calendar;
    const a = Date.parse(c.start),
      b = Date.parse(c.end);
    if (!c.cancelled && !c.free && !c.allDay && !c.tentative && a < end && b > start)
      return {
        title: "已有安排",
        startAt: a,
        endAt: b,
        overlapMinutes: Math.ceil((Math.min(b, end) - Math.max(a, start)) / 60000),
      };
  }
}

const QUOTED_FORWARD_HEADERS = [
  "-----原始邮件",
  "--- 原始邮件",
  "发件人:",
  "发件人：",
  "抄送:",
  "抄送：",
  "收件人:",
  "收件人：",
  "from:",
  "cc:",
  "to:",
  "-----original message",
  "--- original message",
  "---------- forwarded message",
];
const NEGATED_RECIPIENT_CUES = [
  "不要抄送",
  "别抄送",
  "切勿抄送",
  "禁止抄送",
  "不得抄送",
  "不准抄送",
  "不允许抄送",
  "不抄送",
  "勿抄送",
  "不要cc",
  "别cc",
  "切勿cc",
  "禁止cc",
  "不得cc",
  "不准cc",
  "不允许cc",
  "不要发给",
  "别发给",
  "切勿发给",
  "禁止发给",
  "不得发给",
  "不准发给",
  "不允许发给",
  "不发给",
  "不要给",
  "别给",
  "切勿给",
  "禁止给",
  "不得给",
  "不准给",
  "不允许给",
  "不要发送给",
  "切勿发送给",
  "禁止发送给",
  "不得发送给",
  "do not cc",
  "don't cc",
  "never cc",
  "no cc",
  "do not copy",
  "don't copy",
  "do not send to",
  "don't send to",
  "never send to",
];

function stripQuotedLines(raw: string): string {
  const kept: string[] = [];
  for (const line of raw.normalize("NFKC").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      kept.push("");
      continue;
    }
    if (trimmed.startsWith(">")) continue;
    const lower = trimmed.toLowerCase();
    if (QUOTED_FORWARD_HEADERS.some((hdr) => lower.startsWith(hdr))) break;
    if (/^on\s+.+\s+wrote:\s*$/i.test(trimmed)) break;
    kept.push(line);
  }
  return kept.join("\n");
}

function splitDirectiveClauses(raw: string): string[] {
  const out: string[] = [];
  let buf = "";
  for (const ch of raw) {
    if (
      ch === "\n" ||
      ch === "。" ||
      ch === "；" ||
      ch === "！" ||
      ch === ";" ||
      ch === "!" ||
      ch === "，" ||
      ch === ","
    ) {
      const part = buf.trim();
      if (part) out.push(part);
      buf = "";
    } else {
      buf += ch;
    }
  }
  const tail = buf.trim();
  if (tail) out.push(tail);
  return out;
}

function isNegatedRecipientClause(clause: string): boolean {
  const lower = clause.toLowerCase();
  const compact = lower.replace(/\s+/g, "");
  return NEGATED_RECIPIENT_CUES.some(
    (cue) => lower.includes(cue) || compact.includes(cue.replace(/\s+/g, ""))
  );
}

export function extractSanitizedOwnerDirectiveClauses(ownerTexts: readonly string[]): {
  allowedClauses: string[];
  negatedClauses: string[];
} {
  const allowedClauses: string[] = [];
  const negatedClauses: string[] = [];
  for (const txt of ownerTexts) {
    const cleaned = stripQuotedLines(txt);
    for (const clause of splitDirectiveClauses(cleaned)) {
      if (isNegatedRecipientClause(clause)) negatedClauses.push(clause);
      else allowedClauses.push(clause);
    }
  }
  return { allowedClauses, negatedClauses };
}

export function filterAuthorizedDraftCc(opts: {
  rawCc: readonly string[] | null | undefined;
  source?: Original;
  ownerAccount?: string;
  primaryRecipient?: string;
  ownerTexts: readonly string[];
  rules: string;
  subject: string;
  bodyText: string;
}): string[] | undefined {
  if (!opts.rawCc?.length) return undefined;
  const envelopeAllowed = new Set<string>();
  let accountLower = opts.ownerAccount?.trim().toLowerCase() ?? "";
  if (opts.source?.category === "mail") {
    const meta = parse<{
      mail?: { account?: string; recipient?: string; cc?: string[] };
    }>(opts.source.metadata_json || "{}");
    if (!accountLower && typeof meta.mail?.account === "string") {
      accountLower = meta.mail.account.trim().toLowerCase();
    }
    const candidates = [
      opts.source.actor_id,
      ...(meta.mail?.recipient ? meta.mail.recipient.split(",") : []),
      ...(Array.isArray(meta.mail?.cc) ? meta.mail.cc : []),
    ];
    for (const raw of candidates) {
      const trimmed = String(raw ?? "").trim();
      if (!trimmed || !mailbox(trimmed)) continue;
      const lower = trimmed.toLowerCase();
      if (lower !== accountLower) envelopeAllowed.add(lower);
    }
  }
  const primaryLower = opts.primaryRecipient?.trim().toLowerCase() ?? "";
  const { allowedClauses, negatedClauses } = extractSanitizedOwnerDirectiveClauses(opts.ownerTexts);
  const authorized: string[] = [];
  for (const item of opts.rawCc) {
    const stripped =
      item
        .trim()
        .match(/^[^<>@]*<([^<>]+)>$/)?.[1]
        ?.trim() ?? item.trim();
    if (!stripped || !safeLine(stripped) || !mailbox(stripped)) continue;
    const canon = mailAddress(stripped);
    const lower = canon.toLowerCase();
    if ((accountLower && lower === accountLower) || (primaryLower && lower === primaryLower)) continue;
    if (negatedClauses.some((clause) => standaloneRecipient(clause, canon))) continue;
    const inEnvelope = envelopeAllowed.has(lower);
    const inOwnerPrompt = allowedClauses.some((clause) => standaloneRecipient(clause, canon));
    if (!inEnvelope && !inOwnerPrompt) continue;
    if (ownerProhibitsMail(opts.rules, canon, opts.subject, opts.bodyText)) continue;
    authorized.push(canon);
  }
  if (!authorized.length) return undefined;
  const clean = normalizeAndValidateCc(authorized, {
    from: accountLower || undefined,
    to: opts.primaryRecipient && mailbox(opts.primaryRecipient) ? [opts.primaryRecipient] : undefined,
    normalize: mailAddress,
  });
  return clean.length ? clean : undefined;
}

export async function present(
  store: LoomLiteDb,
  io: LiteIO,
  ctx: Context,
  auth: Authorization,
  raw: Presentation,
  written: LiteArtifactView[],
  previous?: Card
) {
  const data = raw.facets ?? {},
    prior = previous ? parse<LiteFacets>(previous.facets_json) : {};
  const next: LiteFacets = {};
  const revised = new Set<string>();
  function version<T extends { id: string; revision?: number }>(id: string | undefined, items?: T[]) {
    const old = id && items?.find((v) => v.id === id);
    if (old) {
      check(!revised.has(old.id), "成果重复");
      revised.add(old.id);
    }
    return { id: old ? old.id : randomUUID(), revision: old ? (old.revision ?? 0) + 1 : 1 };
  }
  const explicitCitations = collectRefs(ctx, raw.citations, raw.factRefs);
  const dependencies = [...explicitCitations];
  if (data.tables?.length)
    next.tables = data.tables.map((t) => ({
      ...t,
      ...version(t.id, prior.tables),
      totalRows: t.rows.length,
    }));
  if (data.artifacts?.length)
    next.artifacts = data.artifacts.map((p) => ({
      ...p,
      ...version(
        p.id,
        prior.artifacts?.filter((a) => !a.filePath)
      ),
    }));
  for (const artifact of written) {
    const old = prior.artifacts?.find((p) => p.filePath === artifact.filePath);
    (next.artifacts ??= []).push({ ...artifact, ...version(old?.id, prior.artifacts) });
  }
  if (data.events?.length)
    next.events = data.events.map((e) => {
      const priorEv = e.id ? prior.events?.find((p) => p.id === e.id) : undefined;
      return {
        ...e,
        ...version(e.id, prior.events),
        ...(priorEv?.targetCalendarId ? { targetCalendarId: priorEv.targetCalendarId } : {}),
        conflict: collision(store, ctx.domain, e.startAt, e.endAt),
        sourceLabel: priorEv?.sourceLabel || "日程提议 · 尚未预约",
      };
    });
  if (data.replyDrafts?.length)
    next.replyDrafts = data.replyDrafts.map((d) => {
      const source = d.sourceRef ? shownOriginalByRef(ctx, d.sourceRef) : undefined;
      const sourceMeta = source
        ? (JSON.parse(source.metadata_json) as {
            dispatch?: {
              pluginId?: string;
              actionName?: string;
              targetLabel?: string;
              params?: Record<string, string | number | boolean>;
            };
          })
        : undefined;
      const verifiedDispatch =
        sourceMeta?.dispatch &&
        typeof sourceMeta.dispatch.pluginId === "string" &&
        sourceMeta.dispatch.pluginId.trim() &&
        typeof sourceMeta.dispatch.actionName === "string" &&
        sourceMeta.dispatch.actionName.trim()
          ? sourceMeta.dispatch
          : undefined;
      const address = source
        ? verifiedDispatch?.targetLabel ||
          (source.category !== "mail" ? source.locator : "") ||
          source.actor_name ||
          source.actor_id
        : d.recipient
          ? mailAddress(d.recipient.trim())
          : undefined;
      const attachments = (d.attachmentRefs ?? []).map((id) => {
        const o = shownOriginalByRef(ctx, id);
        check(o.category === "workspace", "附件未核实");
        return o.original_id;
      });
      const sourceRef = source?.original_id ?? "";
      const old = prior.replyDrafts?.find((p) => p.id === d.id);
      if (old) check(old.recipient === address && old.sourceRef === sourceRef, "回信对象已变化，请另拟一份");
      const links = [...attachments, sourceRef].filter(Boolean).map((originalId) => ({ originalId }));
      dependencies.push(...links);
      const isPluginSource = Boolean(source && source.category !== "mail");
      const senderAccount = source
        ? auth.bindings.find((b) => b.source === source.source_id)?.account
        : standaloneSender(auth, ctx.domain)?.account;
      const ownerPromptTexts = ctx.os[0]?.origin_class === "owner" ? [ctx.os[0].raw_text] : [];
      const authorizedCc = !isPluginSource
        ? filterAuthorizedDraftCc({
            rawCc: d.cc,
            source,
            ownerAccount: senderAccount,
            primaryRecipient: source?.category === "mail" ? source.actor_id : address,
            ownerTexts: ownerPromptTexts,
            rules: auth.selection.rules,
            subject: d.subject,
            bodyText: d.bodyText,
          })
        : undefined;
      const initialTaskMeta =
        verifiedDispatch &&
        (verifiedDispatch.actionName === "create_task" || verifiedDispatch.actionName === "create_todo")
          ? {
              ...(typeof verifiedDispatch.params?.assignee === "string" &&
              verifiedDispatch.params.assignee.trim()
                ? { assignee: verifiedDispatch.params.assignee.trim() }
                : {}),
              ...(typeof verifiedDispatch.params?.dueAt === "string" && verifiedDispatch.params.dueAt.trim()
                ? { dueAt: verifiedDispatch.params.dueAt.trim() }
                : {}),
              ...(typeof verifiedDispatch.params?.tasklist === "string" &&
              verifiedDispatch.params.tasklist.trim()
                ? { tasklist: verifiedDispatch.params.tasklist.trim() }
                : {}),
            }
          : undefined;
      return {
        ...version(d.id, prior.replyDrafts),
        sourceRef,
        recipient: address,
        bodyText: d.bodyText,
        subject: d.subject,
        ...(d.followUpExpectation ? { followUpExpectation: d.followUpExpectation } : {}),
        ...(authorizedCc ? { cc: authorizedCc } : {}),
        attachmentRefs: attachments,
        channel: isPluginSource ? "plugin" : "email",
        ...(isPluginSource && verifiedDispatch?.actionName
          ? { pluginActionName: verifiedDispatch.actionName }
          : {}),
        ...(initialTaskMeta && Object.keys(initialTaskMeta).length ? { taskMeta: initialTaskMeta } : {}),
        deliveryAvailable:
          (ctx.omittedRuleCount ?? 0) > 0
            ? false
            : source
              ? source.category === "mail" ||
                (["cli", "mcp"].includes(source.category) && Boolean(verifiedDispatch))
              : Boolean(
                  address &&
                    standaloneRecipient(ctx.os[0].raw_text, address) &&
                    standaloneSender(auth, ctx.domain)
                ),
      };
    });
  for (const p of data.filePlans ?? []) {
    const file = shownOriginalByRef(ctx, p.fileRef);
    check(file.category === "workspace" && io.verifyPlan, "修改对象未获授权");
    const verified = await io.verifyPlan({
      ...p,
      ...version(p.id, prior.filePlans),
      fileRef: file.original_id,
    });
    if ((ctx.omittedRuleCount ?? 0) > 0 && !verified.error) {
      verified.error = "存在超出当前预算的本人硬约束未核实，暂不可直接应用该修改";
    }
    (next.filePlans ??= []).push(verified);
    dependencies.push({ originalId: file.original_id });
  }
  if (data.advice) next.advice = data.advice;
  if (data.sensitive) next.sensitive = data.sensitive;
  if (next.replyDrafts?.length && next.filePlans?.some((fp) => fp.verified && fp.workbook?.totals?.length)) {
    const sourceTextsForAmountCheck = ctx.os.filter((o) => o.active).map((o) => o.raw_text);
    for (const draft of next.replyDrafts) {
      if (
        !verifyDraftAmountsAgainstWorkbook(
          draft.bodyText,
          next.filePlans,
          next.chosenOptionId,
          sourceTextsForAmountCheck
        )
      ) {
        draft.deliveryAvailable = false;
      }
    }
  }
  const linked =
    previous && revised.size > 0 && !previous.work_id && previous.card_state === "open"
      ? previous
      : undefined;
  if (linked) {
    const merge = <T extends { id: string }>(items: T[] | undefined, old: T[] | undefined) => [
      ...(items ?? []),
      ...(old ?? []).filter((p) => !revised.has(p.id)),
    ];
    next.artifacts = merge(next.artifacts, prior.artifacts);
    next.tables = merge(next.tables, prior.tables);
    next.events = merge(next.events, prior.events);
    next.replyDrafts = merge(
      next.replyDrafts,
      prior.replyDrafts?.map((d) => (d.sourceRef ? d : { ...d, deliveryAvailable: false }))
    );
    next.filePlans = merge(next.filePlans, prior.filePlans);
    next.advice ??= prior.advice;
    if (prior.chosenOptionId && next.advice?.options?.some((o) => o.id === prior.chosenOptionId)) {
      next.chosenOptionId ??= prior.chosenOptionId;
    }
    next.sensitive ??= prior.sensitive;
    dependencies.push(...refsOf(linked));
  }
  return {
    facets: Object.keys(next).length ? next : undefined,
    previous: linked,
    explicitCitations: uniqueRefs(explicitCitations),
    references: uniqueRefs(dependencies),
  };
}

export function savePresentation(
  store: LoomLiteDb,
  driver: ConversationExecution,
  ctx: Context,
  result: Awaited<ReturnType<ConversationExecution["execute"]>>,
  inputs: LiteCitation[]
) {
  const { facets, previous } = result;
  if (!facets) return;
  const { db } = store;
  if (previous) {
    const live = db
      .prepare("SELECT * FROM work_cards WHERE card_id=?")
      .get(previous.card_id) as unknown as Card;
    check(
      live?.card_state === "open" &&
        live.facets_json === previous.facets_json &&
        permitted(db, live, !result.localOnly),
      "成果已更新，请从最新版本继续"
    );
    db.prepare("UPDATE work_cards SET card_state='superseded',updated_at=? WHERE card_id=?").run(
      ctx.now,
      live.card_id
    );
  }
  const { replyId, userId, auth } = driver;
  const snap = standaloneSnapshot(auth, ctx.domain, replyId, userId, facets);
  const references = uniqueRefs([...inputs, ...(result.references ?? [])]);
  const inspectSource = result.explicitCitations?.length ? result.explicitCitations : references;
  const facts = inspectSource.flatMap((r) => (r.factId ? [r.factId] : []));
  if (facts.length) facets.memoryInspect = facts;
  store.card(
    {
      domain: ctx.domain,
      turn_id: replyId,
      title:
        result.title ??
        previous?.title ??
        facets.tables?.[0]?.title ??
        facets.artifacts?.[0]?.title ??
        facets.events?.[0]?.title ??
        facets.replyDrafts?.[0]?.subject ??
        "本轮成果",
      status_badge: facets.filePlans?.length || facets.replyDrafts?.length ? "待核对" : "成果",
      prepared_summary: result.outcome.answer?.slice(0, 160) ?? "",
      facets_json: JSON.stringify(facets),
      initial_snap_json: JSON.stringify(snap),
      citations_json: JSON.stringify(references),
      card_state: "open",
      dedupe_key: key(replyId, "products"),
    },
    ctx.now
  );
}
