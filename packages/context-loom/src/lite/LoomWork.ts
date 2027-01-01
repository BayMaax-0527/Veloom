import type { DatabaseSync } from "node:sqlite";
import type {
  LiteCitation,
  LiteDomain,
  LiteFacets,
  LiteFilePlan,
  LiteState,
  LiteWorkView,
} from "@veloom/shared/LoomLite.js";
import { check, key, type Request } from "../core/Contracts.js";
import type { LiteCard, LiteFact, LiteOriginal } from "./LoomLiteDb.js";
import { isVisible, visibility } from "./LoomSearch.js";

export interface LiteIO {
  now: number;
  refreshNow?: () => void;
  owner: string;
  role: string;
  rules?: string;
  infer: (request: Request) => Promise<string>;
  remainingCalls?: () => number;
  readFile?: (id: string, offset?: number) => Promise<unknown>;
  verifyPlan?: (plan: LiteFilePlan) => Promise<LiteFilePlan>;
  lookup?: (ids: string[]) => Promise<Array<{ originalId: string; text?: string; gap?: string }>>;
  eventQuota?: import("@veloom/shared/LoomCoreTypes.js").EventQuota;
  allowQuietOverride?: boolean;
  quietEnd?: string;
  sourceEvents?: import("@veloom/shared/LoomCoreTypes.js").SourceEvent[];
  crossDomain?: boolean;
  authRevision?: number;
  onUrgentPublished?: (override: boolean) => void;
  publicResearch?: import("./LoomResearch.js").PublicResearch;
  review?: boolean;
  quiet?: boolean;
  digestTime?: string;
  signal?: AbortSignal;
  /** Limit a source retry to the selected inputs. It never grants additional read rights. */
  focus?: string[];
  checkedSources?: string[];
  onReviewed?: (source: string) => void;
  watch?: {
    sources: string[];
    ids: string[];
    threads: string[];
    checked: string[];
    gaps: { domain: string; note: string }[];
  };
  /** Sources with explicit per-source S1 reader overrides from SettingsLoomiReaders. */
  readerSources?: ReadonlySet<string>;
  /** Optional paired sources allowed within a dedicated reader's boundary (e.g. same-account sent mail). */
  pairedReaderSources?: ReadonlyMap<string, string[]>;
  /** Dedicated reader sources that share laneIdentity with the primary S2 model. */
  primaryLaneReaderSources?: ReadonlySet<string>;
  /** True when a dedicated global S1 screening model is configured separately from S2. */
  hasLightModel?: boolean;
  gaps?: (domain: LiteDomain, source?: string) => string[];
  clock?: boolean;
  localAlarmClock?: boolean;
  batched?: boolean;
  onChange?: () => void;
}
export type Original = Required<LiteOriginal> & { category: string };
export type Fact = Required<LiteFact>;
export type Card = Required<LiteCard>;
export interface Work {
  work_id: string;
  domain: LiteDomain;
  item_kind: LiteWorkView["kind"];
  origin: "manual" | "inferred";
  revision: number;
  progress_state: LiteState;
  muted: number;
  title: string;
  topic_key: string;
  counterparty_id: string;
  counterparty_name: string;
  thread_key: string;
  target_file_path: string;
  due_at: number | null;
  due_text: string;
  time_zone: string | null;
  next_check_at: number | null;
  next_steps_json: string;
  progress_note: string;
  last_notified_at: number | null;
  notify_count: number;
  citations_json: string;
  created_at: number;
  updated_at: number;
}
export interface Steps {
  paths?: string[];
  sensitive?: string;
  notifyAt?: number;
  alarmAt?: number;
  prepareAt?: number;
  checkAt?: number;
  condition?: string;
  urgent?: boolean;
  quietOverride?: boolean;
  invalidated?: boolean;
  userSchedule?: boolean;
  endAt?: number;
  interim?: boolean;
  ownerTitle?: boolean;
  ownerDue?: boolean;
  ownerNote?: boolean;
  watch?: { source: string; object?: string; thread?: string; until: number };
  settling?: { source: string; thread?: string; until: number };
  facets?: string[];
  reason?: string;
  requested?: string;
  retry?: number;
  deferred?: number;
  preference?: string;
  pin?: boolean;
  waitingOnWorkId?: string;
  waitingCondition?: string;
  waitingRef?: LiteCitation;
  outboundFollowUp?: {
    cardId: string;
    productId: string;
    revision: number;
    channel: "email" | "plugin";
    recipient?: string;
    subject?: string;
    messageId?: string;
    sentAt: number;
    expectedBy: number;
    sourceId?: string;
    threadKey?: string;
    sourceRef?: string;
    resolvedOriginalId?: string;
    overdueCardId?: string;
  };
}
export const parse = <T>(s: string): T => JSON.parse(s);
export const steps = (w: Work) => parse<Steps>(w.next_steps_json);
export function mergeSteps(prev: Steps, patch: Partial<Steps>): Steps {
  return { ...prev, ...patch };
}
export const nextCheck = (s: Steps) =>
  [s.notifyAt, s.prepareAt, s.checkAt].filter((n): n is number => n != null).sort((a, b) => a - b)[0] ?? null;
export function saveSteps(db: DatabaseSync, w: Work, s: Steps) {
  const result = db
    .prepare("UPDATE work_items SET next_steps_json=?, next_check_at=? WHERE work_id=? AND revision=?")
    .run(JSON.stringify(s), nextCheck(s), w.work_id, w.revision);
  check(result.changes === 1, "工作已变化");
}
export const active = (w: Work) => w.progress_state !== "done" && w.progress_state !== "cancelled";
export function getWork(db: DatabaseSync, id: string) {
  return db.prepare("SELECT * FROM work_items WHERE work_id=?").get(id) as unknown as Work | undefined;
}
export function currentCard(db: DatabaseSync, id: string) {
  return db
    .prepare("SELECT * FROM work_cards WHERE work_id=? AND card_state IN ('prepared','open')")
    .get(id) as unknown as Card | undefined;
}
export const dueLabel = (w: Work) =>
  w.due_at == null
    ? w.due_text
    : new Intl.DateTimeFormat("zh-CN", {
        timeZone: w.time_zone ?? undefined,
        month: "numeric",
        day: "numeric",
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).format(w.due_at);
export const displayState = (w: Work) =>
  w.item_kind === "awaiting_other"
    ? "等待回复"
    : w.item_kind === "standing_watch"
      ? "关注中"
      : w.progress_state === "in_progress"
        ? "进行中"
        : "待处理";
export function insertTurn(
  db: DatabaseSync,
  id: string,
  domain: LiteDomain,
  role: "user" | "assistant_reply" | "assistant_proactive",
  text: string,
  now: number,
  citations: LiteCitation[],
  focus?: string
) {
  db.prepare(
    "INSERT INTO agent_turns(turn_id,domain,role,content_md,focused_card_id,citations_json,unread,created_at) VALUES (?,?,?,?,?,?,?,?)"
  ).run(
    id,
    domain,
    role,
    text,
    focus ?? null,
    JSON.stringify(citations),
    Number(role === "assistant_proactive"),
    now
  );
}
export function original(db: DatabaseSync, id: string, domain: LiteDomain, external = true) {
  return db
    .prepare(
      "SELECT o.*,s.category FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.original_id=? AND o.external_object<>'' AND o.domain=? AND s.domain=o.domain AND s.collection_state!='removed' AND (?=0 OR (s.access_tier='full' AND s.collection_state!='restored'))"
    )
    .get(id, domain, Number(external)) as unknown as Original | undefined;
}
export const refsOf = (o: { citations_json: string }) => parse<LiteCitation[]>(o.citations_json);
export type PermittedChecker = (row: { domain: LiteDomain; citations_json: string }) => boolean;

/**
 * Creates a read-scoped visibility checker that reuses prepared SQLite statements
 * and the `grants` Map per domain across an entire projection or view hydration pass.
 */
export function createPermittedChecker(db: DatabaseSync, external = true): PermittedChecker {
  const byDomain = new Map<LiteDomain, ReturnType<typeof visibility>>();
  return (row) => {
    let checker = byDomain.get(row.domain);
    if (!checker) {
      checker = visibility(db, { domain: row.domain, external });
      byDomain.set(row.domain, checker);
    }
    return checker(row.citations_json) !== undefined;
  };
}

export function permitted(
  db: DatabaseSync,
  row: { domain: LiteDomain; citations_json: string },
  external = true,
  checker?: PermittedChecker
) {
  if (checker) return checker(row);
  return isVisible(db, row.citations_json, { domain: row.domain, external });
}
export function materials(db: DatabaseSync, domain: LiteDomain, refs: LiteCitation[]) {
  const found = new Map<string, Original>();
  for (const r of refs) {
    if (!r.originalId || found.has(r.originalId)) continue;
    const o = original(db, r.originalId, domain);
    if (o) found.set(o.original_id, o);
  }
  return [...found.values()];
}
function localStamp(t: number) {
  const offset = -new Date(t).getTimezoneOffset();
  const hm = (v: number) => String(Math.floor(v)).padStart(2, "0");
  return (
    new Date(t + offset * 60000).toISOString().slice(0, -1) +
    (offset < 0 ? "-" : "+") +
    hm(Math.abs(offset) / 60) +
    ":" +
    hm(Math.abs(offset) % 60)
  );
}
const channelNames: Record<Original["channel_kind"], string> = {
  human: "普通消息",
  system_notice: "系统通知",
  bulk_marketing: "营销群发标记",
};
export function inputOriginal(o: Original, id: string, max = 4800) {
  const meta = JSON.parse(o.metadata_json || "{}");
  return {
    object: key(o.source_id, o.external_object),
    version: key(o.version_stamp),
    active: Boolean(o.active),
    change: o.active ? undefined : (meta.retiredReason ?? "unavailable"),
    changedAt: meta.retiredAt ? localStamp(meta.retiredAt) : undefined,
    observedAt: localStamp(o.observed_at),
    length: o.raw_text.length,
    id,
    kind: o.category,
    origin: o.origin_class,
    channel: channelNames[o.channel_kind],
    title: o.title,
    actor: o.actor_name || o.actor_id,
    recipient: o.recipient_scope,
    thread: o.thread_key ? key(o.thread_key) : undefined,
    at: localStamp(o.occurred_at),
    text: o.raw_text.slice(0, max),
    truncated: o.raw_text.length > max,
  };
}
export function inputWork(w: Work, id: string, visibleWorkRefById?: ReadonlyMap<string, string>) {
  const s = steps(w);
  const waitingRef = s.waitingOnWorkId ? visibleWorkRefById?.get(s.waitingOnWorkId) : undefined;
  return {
    id,
    kind: w.item_kind,
    progress: w.progress_state,
    title: w.title,
    topic: w.topic_key,
    other: w.counterparty_name,
    thread: w.thread_key ? key(w.thread_key) : undefined,
    due: dueLabel(w),
    note: w.progress_note,
    condition: s.condition,
    ownerScheduled: w.origin === "manual" || s.userSchedule,
    muted: !!w.muted,
    ownerEdited: { title: s.ownerTitle, due: s.ownerDue, note: s.ownerNote },
    watchUntil: s.watch ? localStamp(s.watch!.until) : undefined,
    evidenceChanged: !!s.invalidated,
    checkAt: s.checkAt ? localStamp(s.checkAt!) : undefined,
    endAt: s.endAt ? localStamp(s.endAt!) : undefined,
    lastNotified: w.last_notified_at ? localStamp(w.last_notified_at) : undefined,
    notificationCount: w.notify_count,
    ...(s.waitingOnWorkId
      ? waitingRef
        ? { waitingOnWorkId: waitingRef, waitingCondition: s.waitingCondition }
        : {
            waitingStatus: "unverified",
            ...(s.waitingCondition ? { waitingCondition: s.waitingCondition } : {}),
          }
      : {}),
    updated: new Date(w.updated_at).toISOString(),
  };
}
export function inputFacts(rows: Fact[], maxNarrative = 1200, maxTotalChars = 32000) {
  let used = 0;
  const out: Array<Record<string, unknown>> = [];
  for (let i = 0; i < rows.length; i++) {
    const f = rows[i];
    const remaining = Math.max(200, maxTotalChars - used);
    if (used >= maxTotalChars && out.length >= 8) break;
    const cap = Math.min(maxNarrative, remaining);
    const text = f.narrative.length > cap ? f.narrative.slice(0, cap) + "…" : f.narrative;
    used += text.length + f.topic_key.length;
    out.push({
      id: "F" + (i + 1),
      kind: f.fact_kind,
      basis: f.basis_kind,
      ownerCorrection: !!f.correction_note,
      review: f.review_json ? JSON.parse(f.review_json) : undefined,
      topic: f.topic_key,
      target: f.scope_target,
      dimension: f.supersession_key,
      text,
      from: localStamp(f.valid_from),
      until: f.invalid_at == null ? undefined : localStamp(f.invalid_at),
    });
  }
  return out;
}
// A new work revision has no grant to reuse an earlier product. Retain
// the user's exact text and original routing references for inspection only.
export function handEdits(facets: LiteFacets): LiteFacets | undefined {
  const replyDrafts = facets.replyDrafts
    ?.filter((d) => d.edited)
    .map((d) => ({
      ...d,
      revision: d.revision + 1,
      deliveryAvailable: false,
    }));
  const filePlans = facets.filePlans
    ?.filter((p) => p.edited)
    .map((p) => ({
      ...p,
      revision: p.revision + 1,
      seal: undefined,
      verified: undefined,
      error: "依据已变化，请重新核验手改方案",
    }));
  const artifacts = facets.artifacts
    ?.filter((a) => a.edited)
    .map((a) => ({
      ...a,
      revision: (a.revision ?? 1) + 1,
    }));
  if (!replyDrafts?.length && !filePlans?.length && !artifacts?.length) return;
  return {
    replyDrafts,
    filePlans,
    ...(artifacts?.length ? { artifacts } : {}),
    sensitive: facets.sensitive,
  };
}

export function sensitivityNotes(...notes: Array<string | undefined | null>) {
  return [...new Set(notes.flatMap((s) => s?.split("\n").filter(Boolean) ?? []))].join("\n") || undefined;
}

export function productSnapshot(facets: LiteFacets) {
  return {
    filePlans: facets.filePlans,
    replyDrafts: facets.replyDrafts,
    ...(facets.artifacts ? { artifacts: facets.artifacts } : {}),
  };
}
export function dayStart(at: number) {
  const d = new Date(at);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
export function scheduleDue(due: number | null, now: number) {
  if (!due || due <= now) return;
  const early = due - 24 * 3600000;
  return early > now ? early : due;
}

// Refresh an unread report in place. Keep every other card and the order used by
// numbered replies. Read messages are history and may require a separate correction.
export function refreshUnread(db: DatabaseSync, turnId: string) {
  rebuildReport(db, turnId, false);
}

export function rebuildReport(db: DatabaseSync, turnId: string, pruning: boolean) {
  const turn = db
    .prepare(
      "SELECT content_md,unread FROM agent_turns WHERE turn_id=? AND (unread=1 OR ?) AND role='assistant_proactive'"
    )
    .get(turnId, Number(pruning));
  if (!turn) return;
  const rows = db
    .prepare(`SELECT c.work_id,c.card_state,c.title,c.prepared_summary,c.citations_json,w.next_steps_json
    FROM work_cards c LEFT JOIN work_items w USING(work_id)
    WHERE c.turn_id=? AND c.card_state NOT IN ('dismissed','prepared')
    AND (c.card_state!='superseded' OR c.work_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM work_cards n WHERE n.work_id=c.work_id AND n.turn_id=c.turn_id AND n.card_state='open'))
    ORDER BY c.created_at,c.rowid`)
    .all(turnId);
  if (!rows.length && pruning) {
    db.prepare("DELETE FROM agent_turns WHERE turn_id=? AND role='assistant_proactive'").run(turnId);
    return;
  }
  const labels = rows.map((c, i) => {
    const s: Steps = JSON.parse(String(c.next_steps_json ?? "{}"));
    const text =
      c.card_state === "open"
        ? c.work_id
          ? (s.reason || c.prepared_summary || c.title) + (s.sensitive ? "（含敏感信息）" : "")
          : c.prepared_summary
        : c.card_state === "handled"
          ? "已处理"
          : "依据已变化，原提醒已撤回。";
    return (rows.length > 1 ? i + 1 + ". " : "") + text;
  });
  const prefix = String(turn.content_md).startsWith("每日汇总\n") ? "每日汇总\n" : "";
  db.prepare("UPDATE agent_turns SET unread=?,content_md=?,citations_json=? WHERE turn_id=?").run(
    Number(turn.unread && rows.some((c) => c.card_state === "open")),
    prefix + labels.join("\n"),
    JSON.stringify(rows.flatMap((c) => JSON.parse(String(c.citations_json)))),
    turnId
  );
}
