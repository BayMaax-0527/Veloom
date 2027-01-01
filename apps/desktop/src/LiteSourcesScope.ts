import {
  type Binding,
  check,
  clearIdentity,
  date,
  iso,
  key,
  type Original,
} from "@veloom/context-loom/core/Contracts";
import { windowStart } from "@veloom/context-loom/core/WindowAging";
import type { LiteSource, LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import type { CoreState } from "@veloom/shared/LoomCoreTypes.js";
import type { Access } from "./CoreAccess.js";
import { forgetTemporaryBuffer } from "./LiteTemporaryBuffer.js";

/** The cursor contains coverage and erasure metadata only. It never authorizes a source. */
export interface SourceCursor {
  physical: string;
  fingerprint: string;
  cleared?: number;
  calendar?: string[];
  through?: number;
  at?: number;
  received?: number;
  skipped?: number;
  next?: string;
  temporaryTarget?: string;
  temporaryProject?: string;
  temporaryAccount?: string;
  temporaryTool?: string;
  temporaryKind?: string;
}

const previousClears = new WeakMap<
  LoomLiteDb,
  { values: Record<string, number>; events: Map<string, string[]> }
>();

export function importLiteClear(store: LoomLiteDb, values: Record<string, number>) {
  const events = new Map<string, string[]>();
  const now = Date.now();
  for (const [id, expires] of Object.entries(values)) {
    if (!id.startsWith("event:") || expires < now) continue;
    const [, physical, signature] = id.split(":");
    const list = events.get(physical) ?? [];
    if (list.length < 4096) list.push(signature);
    events.set(physical, list);
  }
  previousClears.set(store, { values, events });
}

function cursor(value: unknown): Partial<SourceCursor> {
  if (!value) return {};
  const parsed = JSON.parse(String(value));
  check(parsed && typeof parsed === "object" && !Array.isArray(parsed), "来源进度不可用");
  return parsed;
}

function storedSources(store: LoomLiteDb) {
  return store.db
    .prepare(
      "SELECT source_id,category,domain,collection_state,access_tier,project_scope_id,cursor_token,last_synced_at,last_gap_note FROM sources_cursor WHERE category NOT IN ('agent_decision','supplement','owner_override') AND source_id NOT LIKE 'owner:%'"
    )
    .all() as unknown as Omit<Required<LiteSource>, "plan_cache_json">[];
}

export function expireSupplements(store: LoomLiteDb) {
  store.db
    .prepare(`
      UPDATE sources_cursor SET plan_cache_json=NULL
      WHERE category='supplement' AND plan_cache_json IS NOT NULL AND (
        json_extract(plan_cache_json,'$.until') IS NULL OR
        unixepoch(json_extract(plan_cache_json,'$.until'),'subsec')*1000<=? OR
        NOT EXISTS (SELECT 1 FROM originals o JOIN sources_cursor s USING(source_id)
          WHERE o.original_id=json_extract(sources_cursor.plan_cache_json,'$.evidence') AND o.active=1 AND
            s.collection_state='active' AND s.access_tier='full'))
    `)
    .run(Date.now());
}

export function sourceCursor(store: LoomLiteDb, b: Binding) {
  const row = store.db
    .prepare("SELECT cursor_token FROM sources_cursor WHERE source_id=? AND collection_state='active'")
    .get(b.source);
  const marker = cursor(row?.cursor_token);
  check(marker.fingerprint === b.fingerprint && marker.physical === clearIdentity(b), "来源暂停或授权已更改");
  return marker as SourceCursor;
}

/** Retain the old clear boundary across renamed accounts, changes of reading scope and restarts. */
export function syncLiteSources(store: LoomLiteDb, access: Access) {
  const { bindings, selection } = access.auth;
  const prior = previousClears.get(store)?.values;
  store.tx(() => {
    const rows = storedSources(store);
    const active = new Set(bindings.map((b) => b.source));
    const marks = new Map<string, Partial<SourceCursor>>();
    const revoked = new Set(
      rows
        .filter(
          (row) =>
            row.category !== "temporary" &&
            !active.has(row.source_id) &&
            (row.collection_state === "active" || row.collection_state === "paused")
        )
        .map((row) => cursor(row.cursor_token).physical)
        .filter(Boolean)
    );
    for (const row of rows) {
      const mark = cursor(row.cursor_token);
      if (row.category === "temporary") {
        if (mark.physical && revoked.has(mark.physical) && row.collection_state === "active") {
          forgetTemporaryBuffer(store, row.source_id);
          store.remove(row.source_id);
          store.db
            .prepare("UPDATE sources_cursor SET cursor_token=? WHERE source_id=?")
            .run(row.cursor_token, row.source_id);
        }
        continue;
      }
      if (mark.physical && mark.cleared && (marks.get(mark.physical)?.cleared ?? 0) < mark.cleared)
        marks.set(mark.physical, mark);
      if (
        !active.has(row.source_id) &&
        (row.collection_state === "active" || row.collection_state === "paused")
      ) {
        store.remove(row.source_id);
        // Retain just opaque erasure scope and boundaries for aliases and later reauthorization.
        const { physical, fingerprint, cleared, calendar } = mark;
        store.db
          .prepare("UPDATE sources_cursor SET cursor_token=? WHERE source_id=?")
          .run(JSON.stringify({ physical, fingerprint, cleared, calendar }), row.source_id);
      }
    }
    for (const b of bindings) {
      const physical = clearIdentity(b);
      const row = rows.find((r) => r.source_id === b.source);
      // Restored sources stay readable locally until their external authority is explicitly renewed.
      if (!access.enabled && row?.collection_state === "restored") continue;
      const before = cursor(row?.cursor_token);
      const same = before.fingerprint === b.fingerprint;
      const marker = marks.get(physical);
      const cleared = Math.max(
        marker?.cleared ?? 0,
        prior?.["clear:v1:" + physical] ?? 0,
        prior?.["forget:" + key(b.source, b.fingerprint)] ?? 0,
        prior?.["taskClearedAt:" + physical] ?? 0,
        b.category === "capture" ? (prior?.captureClearedAt ?? 0) : 0
      );
      const next: SourceCursor = {
        ...(same ? before : {}),
        physical,
        fingerprint: b.fingerprint,
        ...(cleared
          ? { cleared, calendar: marker?.calendar ?? previousClears.get(store)?.events.get(physical) }
          : {}),
      };
      const projectId =
        b.category === "workspace"
          ? b.account
          : b.category === "chat"
            ? access.options.chats?.find((c) => c.id === b.account)?.projectId
            : undefined;
      const input: LiteSource = {
        source_id: b.source,
        category: b.category,
        domain: b.domain,
        access_tier: b.localOnly ? "local_only" : "full",
        collection_state: !access.enabled || selection.paused?.includes(b.source) ? "paused" : "active",
        project_scope_id: projectId ?? null,
        cursor_token: JSON.stringify(next),
      };
      if (row && Object.entries(input).every(([k, v]) => row[k as keyof typeof row] === v)) continue;
      // Attachment consent changes the capture fingerprint without changing the source ID.
      if (row && !same) {
        check(b.category === "capture" || !before.fingerprint, "来源身份已改变");
        const obsolete = store.db
          .prepare("SELECT original_id FROM originals WHERE source_id=? AND external_object LIKE 'asset:%'")
          .all(b.source);
        if (obsolete.length)
          store.clearOriginals(
            obsolete.map((r) => String(r.original_id)),
            false
          );
        input.last_synced_at = 0;
        input.last_gap_note = "";
      }
      store.source(input);
    }
    expireSupplements(store);
  });
}

export function readingsLite(store: LoomLiteDb, access: Access): CoreState["coverage"] {
  if (!access.enabled) return [];
  const rows = storedSources(store);
  const totals = store.db.prepare(
    "SELECT COUNT(*) AS total,COUNT(*) FILTER(WHERE ingest_status<>'pending') AS done FROM originals WHERE source_id=? AND active=1 AND occurred_at>=?"
  );
  return access.auth.bindings.map(({ source, label, category }) => {
    const row = rows.find((r) => r.source_id === source);
    const mark = cursor(row?.cursor_token);
    const paused = row?.collection_state === "paused";
    const gaps = row?.last_gap_note ? row.last_gap_note.split("\n") : [];
    const until = mark.at ? iso(mark.at) : "",
      from = until ? windowStart(until) : "";
    const counts = totals.get(source, from ? date(from) : 0);
    const received = mark.received ?? 0;
    return {
      source,
      label,
      category,
      paused,
      received,
      from,
      until,
      gaps,
      blocks: Number(counts?.total ?? 0),
      processed: Number(counts?.done ?? 0),
      status:
        !row || row.collection_state === "removed"
          ? "disabled"
          : !until
            ? "pending"
            : gaps.length || mark.next
              ? received
                ? "partial"
                : "failed"
              : "complete",
      next: mark.next,
      clearedAt: mark.cleared ? iso(mark.cleared) : undefined,
      clearedSkipped: mark.skipped,
    };
  });
}

const eventKey = (object: string, calendar: Original["calendar"], stamp?: string) =>
  key(object, calendar, stamp?.split(":")[1]);

export function skippedAfterClear(item: Original, mark: SourceCursor) {
  if (!mark.cleared) return false;
  if (date(item.when) <= mark.cleared) return true;
  if (item.taskState && (!item.taskState.updated || date(item.taskState.updated) <= mark.cleared))
    return true;
  if (!item.calendar) return false;
  const modified = Number(item.stamp?.split(":")[2]);
  return (
    (modified > 0 && modified <= mark.cleared) ||
    !!mark.calendar?.includes(eventKey(item.object, item.calendar, item.stamp))
  );
}

function aliases(store: LoomLiteDb, physical: string) {
  return storedSources(store).filter((row) => cursor(row.cursor_token).physical === physical);
}

// A temporary grant cannot override an earlier erasure, even when its parent is no longer selected.
export function lastLiteClear(store: LoomLiteDb, b: Binding) {
  const physical = clearIdentity(b);
  const prior = previousClears.get(store)?.values;
  return Math.max(
    prior?.["clear:v1:" + physical] ?? 0,
    prior?.["forget:" + key(b.source, b.fingerprint)] ?? 0,
    ...aliases(store, physical).map((row) => cursor(row.cursor_token).cleared ?? 0)
  );
}

export function clearLiteImpact(store: LoomLiteDb, b: Binding) {
  const rows = aliases(store, clearIdentity(b));
  const ids = JSON.stringify(rows.map((r) => r.source_id));
  const values = store.db
    .prepare(
      "SELECT original_id FROM originals WHERE source_id IN (SELECT value FROM json_each(?)) AND external_object<>'' ORDER BY original_id"
    )
    .all(ids);
  return { count: values.length, seal: key(ids, values) };
}

export function clearLiteScope(store: LoomLiteDb, b: Binding, reset = false) {
  const physical = clearIdentity(b);
  const at = Date.now();
  store.tx(() => {
    const rows = aliases(store, physical);
    const events = new Set<string>();
    if (!reset && b.category === "calendar") {
      for (const row of rows) {
        for (const id of cursor(row.cursor_token).calendar ?? []) events.add(id);
        const records = store.db
          .prepare("SELECT external_object,metadata_json FROM originals WHERE source_id=? AND active=1")
          .all(row.source_id);
        for (const record of records) {
          const { calendar, stamp } = JSON.parse(String(record.metadata_json));
          if (calendar) events.add(eventKey(String(record.external_object), calendar, stamp));
        }
      }
    }
    for (const row of rows) {
      const marker = cursor(row.cursor_token);
      const next: Partial<SourceCursor> = { physical, fingerprint: marker.fingerprint };
      if (reset) store.resetClear(row.source_id);
      else {
        if (row.category === "temporary") forgetTemporaryBuffer(store, row.source_id);
        store.clear(row.source_id);
        next.cleared = at;
        if (events.size) next.calendar = [...events].slice(-4096);
      }
      store.db
        .prepare(
          "UPDATE sources_cursor SET cursor_token=?, last_gap_note='',last_synced_at=0 WHERE source_id=?"
        )
        .run(JSON.stringify(next), row.source_id);
    }
    expireSupplements(store);
    const old = previousClears.get(store);
    if (reset && old) {
      delete old.values["clear:v1:" + physical];
      delete old.values["taskClearedAt:" + physical];
      for (const row of rows)
        delete old.values["forget:" + key(row.source_id, cursor(row.cursor_token).fingerprint)];
      old.events.delete(physical);
      if (b.category === "capture") delete old.values.captureClearedAt;
    }
  });
}
