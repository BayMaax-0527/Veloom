import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { surfaceRequest } from "@veloom/shared/surface/SurfaceStorage.js";
import { check, hash } from "../core/Contracts.js";
import { normalizeRetirements } from "./LoomOriginalVersions.js";
import { sanitizePreferenceMetaForBackup } from "./LoomPreference.js";
import { isVisible, type LiteCitation, visibility } from "./LoomSearch.js";
import { rebuildTurnCardSearchIndex, syncTurnCardSearchIndex } from "./LoomTurnSearchIndex.js";
import { rebuildReport } from "./LoomWork.js";

const tables = [
  "sources_cursor",
  "originals",
  "narrative_facts",
  "work_items",
  "agent_turns",
  "work_cards",
  "surface_states",
] as const;
type Table = (typeof tables)[number];
type RecordRow = Record<string, number | string | null>;
type Payload = { [K in Table]: RecordRow[] };
export interface LiteBackup {
  format: "veloom.loom-lite.1";
  data: Omit<Payload, "surface_states"> & Partial<Pick<Payload, "surface_states">>;
  digest: string;
}

function snapshotRow(table: Table, row: RecordRow) {
  // Restore references, never the live cursor, connector plan, executable grants or scheduled actions.
  if (table === "sources_cursor") {
    try {
      const { physical, fingerprint, cleared, calendar } = JSON.parse(String(row.cursor_token));
      row.cursor_token = JSON.stringify({ physical, fingerprint, cleared, calendar });
    } catch {
      row.cursor_token = "";
    }
    row.last_synced_at = 0;
    row.plan_cache_json = null;
    row.last_gap_note = "";
    if (row.collection_state !== "removed") row.collection_state = "restored";
  }
  if (table === "originals") {
    if (row.ingest_status === "pending") row.ingest_status = "processed";
    const {
      stamp,
      mail,
      audience,
      taskState,
      calendar,
      origin,
      compacted,
      fullDigest,
      fullLength,
      captureRole,
      question,
      publicEvidence,
      retiredAt,
      legacyRetirement,
      retiredReason,
      occurrenceNonce,
    } = JSON.parse(String(row.metadata_json));
    // Whitelist addressing information, without exporting transport parameters.
    const safeMail =
      mail &&
      typeof mail === "object" &&
      !Array.isArray(mail) &&
      Object.fromEntries(
        Object.entries(mail as Record<string, unknown>).filter(([key, val]) => {
          if (key === "cc") {
            return Array.isArray(val) && val.every((item) => typeof item === "string");
          }
          if (key === "senderName") {
            return typeof val === "string";
          }
          return [
            "message",
            "replyTo",
            "recipient",
            "direct",
            "sentBySelf",
            "standalone",
            "account",
            "threadRoot",
            "autoSubmitted",
          ].includes(key);
        })
      );
    const safeAudienceEntries =
      audience && typeof audience === "object" && !Array.isArray(audience)
        ? Object.entries(audience as Record<string, unknown>).filter(
            ([key, val]) =>
              (key === "email" && typeof val === "string") ||
              (key === "thread" && typeof val === "string") ||
              (key === "actorId" && typeof val === "string") ||
              ((key === "direct" || key === "sentBySelf") && typeof val === "boolean")
          )
        : [];
    row.metadata_json = JSON.stringify({
      stamp,
      mail: safeMail,
      ...(safeAudienceEntries.length ? { audience: Object.fromEntries(safeAudienceEntries) } : {}),
      retiredReason: ["unavailable", "withdrawn", "superseded", "unverified"].includes(retiredReason)
        ? retiredReason
        : undefined,
      legacyRetirement: legacyRetirement === 1 ? 1 : undefined,
      retiredAt: Number.isSafeInteger(retiredAt) ? retiredAt : undefined,
      occurrenceNonce:
        typeof occurrenceNonce === "string" && /^[a-f0-9]{32}$/.test(occurrenceNonce)
          ? occurrenceNonce
          : undefined,
      taskState,
      calendar,
      origin,
      compacted,
      fullDigest:
        typeof fullDigest === "string" && /^[a-f0-9]{64}$/.test(fullDigest) ? fullDigest : undefined,
      fullLength:
        typeof fullLength === "number" && Number.isSafeInteger(fullLength) && fullLength >= 0
          ? fullLength
          : undefined,
      captureRole: captureRole === "owner_note" || captureRole === "external_clip" ? captureRole : undefined,
      publicEvidence,
      question,
    });
  }
  if (table === "narrative_facts") {
    row.review_at = null;
    if (row.review_json) {
      const { outcome, since } = JSON.parse(String(row.review_json));
      row.review_json = outcome || since ? JSON.stringify({ outcome, since }) : null;
    }
    if ("preference_json" in row) {
      row.preference_json = sanitizePreferenceMetaForBackup(
        typeof row.preference_json === "string" ? row.preference_json : null
      );
    }
  }
  if (table === "work_items") {
    const { paths, sensitive, waitingOnWorkId, waitingCondition } = JSON.parse(String(row.next_steps_json));
    row.next_steps_json = JSON.stringify({
      paths,
      sensitive,
      ...(typeof waitingOnWorkId === "string" && waitingOnWorkId ? { waitingOnWorkId } : {}),
      ...(typeof waitingCondition === "string" && waitingCondition ? { waitingCondition } : {}),
    });
    row.next_check_at = null;
  }
  if (table === "agent_turns") {
    row.unread = 0;
    if (row.execution_json) {
      const { requestId, attachments, replyId, fingerprint, status } = JSON.parse(String(row.execution_json));
      row.execution_json = JSON.stringify({
        requestId,
        attachments,
        replyId,
        fingerprint,
        status: status === "running" ? "interrupted" : status,
      });
    }
  }
  if (table === "work_cards") {
    if (row.card_state === "prepared" || row.card_state === "open") row.card_state = "superseded";
    for (const field of ["facets_json", "initial_snap_json"]) {
      row[field] = JSON.stringify(JSON.parse(String(row[field])), (key, value) => {
        if (
          [
            "seal",
            "verified",
            "dispatch",
            "nonce",
            "grant",
            "ticket",
            "permit",
            "deliveryTicket",
            "delivery",
            "scope",
            "workspace",
          ].includes(key)
        )
          return undefined;
        return value;
      });
    }
  }
  return row;
}
export function backupLite(db: DatabaseSync, includePanels = false): LiteBackup {
  const data = {} as LiteBackup["data"];
  for (const table of tables) {
    if (table === "surface_states") {
      if (!includePanels) continue;
      // Portable archives may include independent form fields, but a linked
      // reply inherits every source restriction, including nested citations.
      const allowed = new Set<string>();
      for (const domain of ["personal", "work"] as const) {
        const grants = visibility(db, { domain });
        for (const turn of db
          .prepare(
            "SELECT turn_id,citations_json FROM agent_turns WHERE role IN ('assistant_reply','assistant_proactive') AND domain=? AND turn_id IN (SELECT owner_id FROM surface_states)"
          )
          .iterate(domain)) {
          if (
            grants(String(turn.citations_json))?.every(
              (s) => s.access_tier === "full" && s.collection_state !== "restored"
            )
          )
            allowed.add(String(turn.turn_id));
        }
      }
      if (allowed.size)
        data.surface_states = db
          .prepare("SELECT * FROM surface_states ORDER BY rowid")
          .all()
          .filter((row) => allowed.has(String(row.owner_id))) as RecordRow[];
      continue;
    }
    data[table] = db
      .prepare("SELECT * FROM " + table + " ORDER BY rowid")
      .all()
      .map((row) => snapshotRow(table, row as RecordRow));
  }
  return { format: "veloom.loom-lite.1", data, digest: hash(data) };
}

/** Import history without overwriting local work or carrying live grants into the archive. */
export function combineHistory(current: LiteBackup, incoming: LiteBackup): LiteBackup {
  const data = {} as Payload;
  const ids = {
    sources_cursor: "source_id",
    originals: "original_id",
    narrative_facts: "fact_id",
    work_items: "work_id",
    agent_turns: "turn_id",
    work_cards: "card_id",
    surface_states: "owner_id",
  };
  const currentData: Payload = {
    sources_cursor: current.data.sources_cursor.map((r) => ({ ...r })),
    originals: current.data.originals.map((r) => ({ ...r })),
    narrative_facts: current.data.narrative_facts.map((r) => ({ ...r })),
    work_items: current.data.work_items.map((r) => ({ ...r })),
    agent_turns: current.data.agent_turns.map((r) => ({ ...r })),
    work_cards: current.data.work_cards.map((r) => ({ ...r })),
    surface_states: (current.data.surface_states ?? []).map((r) => ({ ...r })),
  };
  const incomingData: Payload = {
    sources_cursor: incoming.data.sources_cursor.map((r) => ({ ...r })),
    originals: incoming.data.originals.map((r) => ({ ...r })),
    narrative_facts: incoming.data.narrative_facts.map((r) => ({ ...r })),
    work_items: incoming.data.work_items.map((r) => ({ ...r })),
    agent_turns: incoming.data.agent_turns.map((r) => ({ ...r })),
    work_cards: incoming.data.work_cards.map((r) => ({ ...r })),
    surface_states: (incoming.data.surface_states ?? []).map((r) => ({ ...r })),
  };
  // Only incoming restored owner records move under `restored:owner:*` so they can never be
  // implicitly reactivated for external sends, while local `owner:*` stays cleanly addressable.
  for (const row of [...incomingData.sources_cursor, ...incomingData.originals]) {
    if (String(row.source_id).startsWith("owner:")) row.source_id = "restored:" + row.source_id;
  }
  const rewriteOwnerCitationsJson = (row: RecordRow) => {
    if (typeof row.citations_json !== "string") return;
    try {
      const parsed = JSON.parse(row.citations_json);
      if (!Array.isArray(parsed)) return;
      let changed = false;
      const next = parsed.map((c) => {
        if (c && typeof c === "object" && typeof c.sourceId === "string" && c.sourceId.startsWith("owner:")) {
          changed = true;
          return { ...c, sourceId: "restored:" + c.sourceId };
        }
        return c;
      });
      if (changed) row.citations_json = JSON.stringify(next);
    } catch {
      // malformed JSON validated on restore
    }
  };
  for (const row of [
    ...incomingData.narrative_facts,
    ...incomingData.work_items,
    ...incomingData.work_cards,
    ...incomingData.agent_turns,
  ]) {
    rewriteOwnerCitationsJson(row);
  }
  const cardRemap = new Map<string, string>();
  for (const table of tables) {
    if (table === "surface_states") {
      const panes = new Map<string, RecordRow>();
      for (const pane of [...currentData[table], ...incomingData[table]]) {
        const key = JSON.stringify([pane.owner_id, pane.block_id, pane.slot]);
        const prior = panes.get(key);
        if (!prior || (pane.digest === prior.digest && Number(pane.revision) > Number(prior.revision)))
          panes.set(key, pane);
      }
      data.surface_states = [...panes.values()];
      continue;
    }
    const id = ids[table];
    const keep = new Map(currentData[table].map((row) => [row[id], row]));
    if (table === "work_cards") {
      const seenDedupe = new Map<string, string>(
        [...keep.values()].map((row) => [String(row.dedupe_key), String(row.card_id)])
      );
      for (const item of incomingData.work_cards) {
        if (keep.has(item.card_id)) continue;
        const dupId = seenDedupe.get(String(item.dedupe_key));
        if (dupId) {
          cardRemap.set(String(item.card_id), dupId);
          continue;
        }
        keep.set(item.card_id, item);
        seenDedupe.set(String(item.dedupe_key), String(item.card_id));
      }
      data.work_cards = [...keep.values()];
      continue;
    }
    for (const item of incomingData[table]) {
      const prior = keep.get(item[id]);
      if (!prior || (table === "originals" && !prior.external_object && item.external_object))
        keep.set(item[id], item);
      if (prior && table === "sources_cursor") {
        check(
          prior.domain === item.domain &&
            prior.category === item.category &&
            prior.project_scope_id === item.project_scope_id,
          "备份来源与本机范围冲突"
        );
        if (item.access_tier === "local_only") prior.access_tier = "local_only";
        if (item.collection_state === "restored") prior.collection_state = "restored";
      }
    }
    data[table] = [...keep.values()];
  }
  if (cardRemap.size) {
    for (const turn of data.agent_turns) {
      if (typeof turn.focused_card_id === "string" && cardRemap.has(turn.focused_card_id)) {
        turn.focused_card_id = cardRemap.get(turn.focused_card_id)!;
      }
    }
  }
  return { format: "veloom.loom-lite.1", data, digest: hash(data) };
}

export function restoreLite(db: DatabaseSync, snapshot: unknown, merging = false) {
  const b = snapshot as LiteBackup;
  check(b?.format === "veloom.loom-lite.1" && b.data && b.digest === hash(b.data), "备份无效");
  // Called inside a transaction. Any malformed value rolls back both the replacement and FTS changes.
  db.exec("PRAGMA defer_foreign_keys=ON");
  if (!merging) for (const table of tables.toReversed()) db.exec("DELETE FROM " + table);
  for (const table of tables) {
    const columns = db.prepare("PRAGMA table_info(" + table + ")").all();
    const colNames = new Set(columns.map((c) => String(c.name)));
    if (table === "surface_states" && !Object.hasOwn(b.data, table)) continue;
    const rows = b.data[table];
    check(Array.isArray(rows), "备份无效");
    // Source selection resets on restore. Keep existing owner-created reminders,
    // unread turns and active cards live, without reactivating any imported action.
    const conflict = !merging
      ? ""
      : table === "surface_states"
        ? " ON CONFLICT(owner_id,block_id,slot) DO UPDATE SET changes=excluded.changes,revision=excluded.revision WHERE excluded.digest=surface_states.digest AND excluded.revision>surface_states.revision"
        : table === "originals"
          ? " ON CONFLICT(original_id) DO UPDATE SET " +
            columns
              .filter((c) => !c.pk)
              .map((c) => `${String(c.name)}=excluded.${String(c.name)}`)
              .join(",") +
            " WHERE originals.external_object='' AND excluded.external_object<>''"
          : table === "sources_cursor"
            ? ` ON CONFLICT(source_id) DO UPDATE SET
              collection_state=CASE WHEN sources_cursor.collection_state='restored' OR excluded.collection_state='restored' THEN 'restored' ELSE excluded.collection_state END,
              access_tier=CASE WHEN sources_cursor.access_tier='local_only' OR excluded.access_tier='local_only' THEN 'local_only' ELSE 'full' END,
              cursor_token=excluded.cursor_token,
              last_synced_at=0,plan_cache_json=NULL,last_gap_note=''
              WHERE sources_cursor.category!='agent_decision' AND sources_cursor.collection_state!='removed'
                AND sources_cursor.domain=excluded.domain AND sources_cursor.category=excluded.category
                AND sources_cursor.project_scope_id IS excluded.project_scope_id`
            : table === "work_cards"
              ? " ON CONFLICT DO NOTHING"
              : " ON CONFLICT(" +
                columns
                  .filter((c) => c.pk)
                  .map((c) => c.name)
                  .join(",") +
                ") DO NOTHING";
    const insert = db.prepare(
      "INSERT INTO " + table + " VALUES(" + columns.map(() => "?").join(",") + ")" + conflict
    );
    for (const raw of rows) {
      check(
        raw &&
          typeof raw === "object" &&
          !Array.isArray(raw) &&
          Object.keys(raw).every((k) => colNames.has(k)),
        "备份无效"
      );
      const rawRow = { ...raw } as RecordRow;
      for (const c of columns) {
        const key = String(c.name),
          v = key in rawRow ? rawRow[key] : null;
        check(
          v === null
            ? !c.notnull
            : c.type === "TEXT"
              ? typeof v === "string"
              : typeof v === "number" && Number.isFinite(v),
          "备份无效"
        );
        if (
          (key.endsWith("_json") || key === "watch_keywords" || key === "changes") &&
          typeof v === "string"
        ) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(v);
          } catch {
            throw new Error("备份无效");
          }
          check(
            key === "citations_json" || key === "watch_keywords"
              ? Array.isArray(parsed)
              : parsed && typeof parsed === "object" && !Array.isArray(parsed),
            "备份无效"
          );
        }
      }
      if (table === "surface_states") {
        check(
          rawRow.block_id === "" &&
            Number(rawRow.revision) > 0 &&
            surfaceRequest.safeParse({
              owner: { kind: "loomi", turnId: rawRow.owner_id, domain: "work" },
              slot: rawRow.slot,
              digest: rawRow.digest,
              save: { revision: rawRow.revision, changes: JSON.parse(String(rawRow.changes)) },
            }).success,
          "面板备份无效"
        );
      }
      const row = snapshotRow(table, rawRow);
      if (merging && table === "sources_cursor") {
        const existingSrc = db
          .prepare("SELECT domain, category, project_scope_id FROM sources_cursor WHERE source_id=?")
          .get(String(row.source_id)) as
          | { domain?: string; category?: string; project_scope_id?: string | null }
          | undefined;
        if (existingSrc) {
          check(
            existingSrc.domain === row.domain &&
              existingSrc.category === row.category &&
              (existingSrc.project_scope_id ?? null) === (row.project_scope_id ?? null),
            "备份来源与本机范围冲突"
          );
        }
      }
      const values = columns.map((c) => {
        const key = String(c.name);
        return key in row ? row[key] : null;
      });
      insert.run(...values);
    }
  }
  const retired = normalizeRetirements(db);
  if (retired?.facts.length) {
    recoverFoldedChildrenDirectly(db, retired.facts, retired.now);
  }
  check(!db.prepare("PRAGMA foreign_key_check").get(), "备份缺少引用");
  for (const table of ["originals_fts", "facts_fts"]) {
    db.exec(
      "INSERT INTO " +
        table +
        "(" +
        table +
        ") VALUES('rebuild');INSERT INTO " +
        table +
        "(" +
        table +
        ",rank) VALUES('integrity-check',1)"
    );
  }
  rebuildTurnCardSearchIndex(db);
}

function refs(row: Record<string, unknown>): LiteCitation[] {
  return JSON.parse(String(row.citations_json));
}

function nextReviewForRecovered(
  from: number,
  until: number | null,
  now: number,
  json: string | null
): number | null {
  let at: unknown = null;
  if (json) {
    try {
      at = (JSON.parse(json) as { verifyAt?: unknown }).verifyAt;
    } catch {
      at = null;
    }
  }
  return (
    [from, until, at]
      .filter(
        (t): t is number =>
          typeof t === "number" && Number.isSafeInteger(t) && t > now && (until === null || t <= until)
      )
      .sort((a, b) => a - b)[0] ?? null
  );
}

function recoverFoldedChildrenDirectly(
  db: DatabaseSync,
  retiredFactIds: readonly string[],
  now: number,
  excludeOriginalIds?: ReadonlySet<string>,
  excludeFactIds?: ReadonlySet<string>
): void {
  if (!retiredFactIds.length) return;
  const consolidatedParents = db
    .prepare(
      `SELECT fact_id FROM narrative_facts
       WHERE fact_id IN (SELECT value FROM json_each(?))
         AND supersession_key LIKE 'consolidated:%'`
    )
    .all(JSON.stringify(retiredFactIds)) as Array<{ fact_id: string }>;
  if (!consolidatedParents.length) return;

  const hasInactiveOrigStmt = db.prepare(
    `SELECT 1 FROM json_each(?) j
     JOIN originals o ON o.original_id=json_extract(j.value,'$.originalId')
     WHERE o.active=0 LIMIT 1`
  );
  const childrenStmt = db.prepare("SELECT * FROM narrative_facts WHERE superseded_by=?");
  const insertStmt = db.prepare(
    `INSERT INTO narrative_facts(
      fact_id, domain, fact_kind, basis_kind, confidence, topic_key, scope_target, supersession_key,
      narrative, tags_text, valid_from, invalid_at, superseded_by, correction_note, citations_json,
      created_at, recorded_until, review_at, review_json, preference_json
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,NULL,?,?,?)`
  );

  for (const parent of consolidatedParents) {
    const children = childrenStmt.all(parent.fact_id) as Array<Record<string, unknown>>;
    for (const child of children) {
      const childId = String(child.fact_id);
      if (excludeFactIds?.has(childId)) continue;
      const citesJson = String(child.citations_json);
      if (excludeOriginalIds && excludeOriginalIds.size > 0) {
        const childCites = JSON.parse(citesJson) as LiteCitation[];
        if (childCites.some((c) => c.originalId && excludeOriginalIds.has(c.originalId))) continue;
      }
      if (hasInactiveOrigStmt.get(citesJson)) continue;
      const domain = String(child.domain) as "work" | "personal";
      if (!isVisible(db, citesJson, { domain })) continue;
      const validFrom = Number(child.valid_from);
      const invalidAt = child.invalid_at == null ? null : Number(child.invalid_at);
      const rawReviewJson = typeof child.review_json === "string" ? child.review_json : null;
      let nextReviewJson = rawReviewJson;
      if (String(child.fact_kind) === "hypothesis") {
        const revObj = rawReviewJson ? (JSON.parse(rawReviewJson) as Record<string, unknown>) : {};
        revObj.since ??= Number(child.created_at);
        nextReviewJson = JSON.stringify(revObj);
      }
      insertStmt.run(
        randomUUID(),
        domain,
        String(child.fact_kind),
        String(child.basis_kind),
        child.confidence == null ? null : Number(child.confidence),
        String(child.topic_key),
        String(child.scope_target),
        child.supersession_key == null ? null : String(child.supersession_key),
        String(child.narrative),
        String(child.tags_text ?? ""),
        validFrom,
        invalidAt,
        String(child.correction_note ?? ""),
        citesJson,
        now,
        nextReviewForRecovered(validFrom, invalidAt, now, rawReviewJson),
        nextReviewJson,
        child.preference_json == null ? null : String(child.preference_json)
      );
    }
  }
}

// Called only inside the clearing transaction. Incompatible mixed summaries are discarded.
// Reprocess the surviving originals instead of trying to separate their text by guessing.
export function clearOriginals(
  db: DatabaseSync,
  ids: string[],
  keepMarker: boolean,
  onRecoverFolded?: (factIds: string[], removedOriginalIds: ReadonlySet<string>, now: number) => void
) {
  const removed = new Set(ids),
    facts = new Set<string>(),
    remaining = new Set<string>();
  const affected = (refs: LiteCitation[]) =>
    refs.some((c) => (c.originalId && removed.has(c.originalId)) || (c.factId && facts.has(c.factId)));
  const remember = (refs: LiteCitation[]) => {
    for (const c of refs) if (c.originalId && !removed.has(c.originalId)) remaining.add(c.originalId);
  };
  const factRows = db
    .prepare("SELECT fact_id,citations_json,recorded_until FROM narrative_facts")
    .all()
    .map((r) => ({ id: String(r.fact_id), refs: refs(r), active: r.recorded_until == null }));
  const activeBeforeClear = new Set(factRows.filter((r) => r.active).map((r) => r.id));
  let before = 0;
  do {
    before = facts.size;
    for (const r of factRows)
      if (!facts.has(r.id) && affected(r.refs)) {
        remember(r.refs);
        facts.add(r.id);
      }
  } while (facts.size !== before);

  const workIds = new Set<string>(),
    now = Date.now();
  const resetManual = db.prepare(
    "UPDATE work_items SET revision=revision+1, topic_key='', counterparty_id='',counterparty_name='',thread_key='',target_file_path='',progress_note='',next_check_at=NULL,next_steps_json=?,citations_json=?,evidence_orig_id=NULL,updated_at=? WHERE work_id=?"
  );
  const manual = new Set<string>();
  for (const w of db
    .prepare("SELECT work_id,evidence_orig_id,origin,citations_json,next_steps_json FROM work_items")
    .all()) {
    const c = refs(w);
    if (!affected(c) && !removed.has(String(w.evidence_orig_id))) continue;
    const id = String(w.work_id);
    workIds.add(id);
    remember(c);
    if (w.origin === "manual") {
      manual.add(id);
      const { paths } = JSON.parse(String(w.next_steps_json));
      resetManual.run(JSON.stringify({ paths }), JSON.stringify(c.filter((r) => !affected([r]))), now, id);
    }
  }
  const cardIds = new Set<string>(),
    turnIds = new Set<string>();
  for (const c of db.prepare("SELECT card_id,turn_id,work_id,citations_json FROM work_cards").all()) {
    const links = refs(c);
    if (!affected(links) && !workIds.has(String(c.work_id))) continue;
    remember(links);
    cardIds.add(String(c.card_id));
    if (c.turn_id) turnIds.add(String(c.turn_id));
  }
  const detach = db.prepare("UPDATE agent_turns SET focused_card_id=NULL WHERE turn_id=?");
  for (const t of db.prepare("SELECT turn_id,focused_card_id,citations_json,role FROM agent_turns").all()) {
    const links = refs(t);
    if (!affected(links)) {
      if (!cardIds.has(String(t.focused_card_id))) continue;
      if (t.role === "user") {
        detach.run(t.turn_id);
        continue;
      }
    }
    remember(links);
    turnIds.add(String(t.turn_id));
  }
  db.prepare("DELETE FROM work_cards WHERE card_id IN (SELECT value FROM json_each(?))").run(
    JSON.stringify([...cardIds])
  );
  db.prepare("DELETE FROM agent_turns WHERE turn_id IN (SELECT value FROM json_each(?))").run(
    JSON.stringify([...turnIds])
  );
  const deletedWorkIds = new Set([...workIds].filter((id) => !manual.has(id)));
  db.prepare("DELETE FROM work_items WHERE work_id IN (SELECT value FROM json_each(?))").run(
    JSON.stringify([...deletedWorkIds])
  );
  // Strip dangling waiting links whose upstream work or waitingRef was deleted/cleared
  const clearWaitingStmt = db.prepare(
    "UPDATE work_items SET revision=revision+1, next_steps_json=?, next_check_at=?, updated_at=? WHERE work_id=?"
  );
  for (const row of db
    .prepare(
      "SELECT work_id, next_steps_json FROM work_items WHERE json_extract(next_steps_json,'$.waitingOnWorkId') IS NOT NULL"
    )
    .all()) {
    try {
      const plan = JSON.parse(String(row.next_steps_json)) as Record<string, unknown>;
      const targetId = typeof plan.waitingOnWorkId === "string" ? plan.waitingOnWorkId : undefined;
      const wRef =
        plan.waitingRef && typeof plan.waitingRef === "object"
          ? (plan.waitingRef as LiteCitation)
          : undefined;
      if ((targetId && deletedWorkIds.has(targetId)) || (wRef && affected([wRef]))) {
        delete plan.waitingOnWorkId;
        delete plan.waitingCondition;
        delete plan.waitingRef;
        const alarmAt = typeof plan.alarmAt === "number" ? plan.alarmAt : undefined;
        if (alarmAt != null) {
          plan.notifyAt = alarmAt;
        } else {
          delete plan.notifyAt;
        }
        delete plan.prepareAt;
        delete plan.checkAt;
        clearWaitingStmt.run(JSON.stringify(plan), alarmAt ?? null, now, String(row.work_id));
      }
    } catch {
      // ignore malformed JSON
    }
  }
  if (facts.size > 0) {
    // Only pass previously ACTIVE consolidated parents to folded recovery so clearing an already-retired
    // parent's original never clones duplicate recovered child rows.
    const activeFactsToRecover = [...facts].filter((id) => activeBeforeClear.has(id));
    if (activeFactsToRecover.length > 0) {
      if (onRecoverFolded) {
        onRecoverFolded(activeFactsToRecover, removed, now);
      } else {
        recoverFoldedChildrenDirectly(db, activeFactsToRecover, now, removed, facts);
      }
    }
  }
  db.prepare("DELETE FROM narrative_facts WHERE fact_id IN (SELECT value FROM json_each(?))").run(
    JSON.stringify([...facts])
  );
  db.prepare(
    "UPDATE originals SET ingest_status='pending' WHERE original_id IN (SELECT value FROM json_each(?)) AND active=1 AND ingest_status='processed' AND source_id IN (SELECT source_id FROM sources_cursor WHERE collection_state='active')"
  ).run(JSON.stringify([...remaining]));
  if (keepMarker) {
    db.prepare(
      `UPDATE originals SET external_object='',version_stamp='',origin_class='system',channel_kind='human',actor_id='',actor_name='',recipient_scope='',thread_key='',title='',locator='',raw_text='',metadata_json='{}',est_tokens=0,fast_wake=0,ingest_status='system_ignored',occurred_at=0,observed_at=0,active=0 WHERE original_id IN (SELECT value FROM json_each(?))`
    ).run(JSON.stringify(ids));
  } else
    db.prepare("DELETE FROM originals WHERE original_id IN (SELECT value FROM json_each(?))").run(
      JSON.stringify(ids)
    );
  syncTurnCardSearchIndex(db, { batchSize: 4000 });
}

export function invalidateWaitingDownstreams(
  db: DatabaseSync,
  upstreamIds: readonly string[],
  now: number
): string[] {
  if (!upstreamIds.length) return [];
  const dsRows = db
    .prepare(
      "SELECT work_id FROM work_items WHERE progress_state IN ('open','acknowledged','in_progress') AND json_extract(next_steps_json,'$.waitingOnWorkId') IN (SELECT value FROM json_each(?))"
    )
    .all(JSON.stringify([...new Set(upstreamIds)]));
  const dsUpdate = db.prepare(
    "UPDATE work_items SET revision=revision+1,next_check_at=min(coalesce(next_check_at,?),?),next_steps_json=json_set(json_remove(next_steps_json,'$.prepareAt','$.reason','$.retry'),'$.checkAt',?,'$.invalidated',1),updated_at=? WHERE work_id=?"
  );
  const ids: string[] = [];
  for (const row of dsRows) {
    const id = String(row.work_id);
    ids.push(id);
    dsUpdate.run(now, now, now, now, id);
  }
  return ids;
}

const day = 86400000;
export function storageUsage(db: DatabaseSync) {
  const n = (sql: string) => Number(db.prepare(sql).get()?.n ?? 0);
  const live = n("SELECT page_count*page_size AS n FROM pragma_page_count,pragma_page_size");
  let indexBytes: number | undefined;
  try {
    indexBytes = n(
      "SELECT sum(pgsize) AS n FROM dbstat WHERE name GLOB 'originals_fts*' OR name GLOB 'facts_fts*' OR name GLOB 'turns_fts*' OR name GLOB 'cards_fts*' OR name GLOB 'turns_short_fts*' OR name GLOB 'cards_short_fts*'"
    );
  } catch {
    // Some host SQLite builds omit the optional dbstat virtual table. Do not report a guessed value.
  }
  return {
    databaseBytes: live,
    indexBytes,
    rawBytes: n("SELECT sum(octet_length(raw_text)) AS n FROM originals"),
    messageBytes: n("SELECT sum(octet_length(content_md)) AS n FROM agent_turns"),
    archivedFactBytes: n(
      "SELECT sum(octet_length(narrative)+octet_length(tags_text)+octet_length(citations_json)) AS n FROM narrative_facts WHERE recorded_until IS NOT NULL"
    ),
    terminalCardBytes: n(
      "SELECT sum(octet_length(facets_json)+octet_length(citations_json)+octet_length(prepared_summary)) AS n FROM work_cards WHERE card_state IN ('handled','superseded','dismissed')"
    ),
    snapshotBytes: n("SELECT sum(octet_length(initial_snap_json)) AS n FROM work_cards"),
  };
}

export function pruneLite(db: DatabaseSync, now: number) {
  const cold = now - 180 * day;
  const stale = db
    .prepare(`SELECT fact_id FROM narrative_facts AS f WHERE fact_kind='hypothesis' AND basis_kind!='owner' AND coalesce(json_extract(review_json,'$.since'),created_at)<=?
    AND NOT EXISTS(SELECT 1 FROM narrative_facts nf,json_each(nf.citations_json) j WHERE json_extract(j.value,'$.factId')=f.fact_id)
    AND NOT EXISTS(SELECT 1 FROM work_items w WHERE w.domain=f.domain AND (
      (w.progress_state NOT IN ('done','cancelled') AND w.topic_key=f.topic_key AND w.topic_key<>'')
      OR EXISTS (SELECT 1 FROM json_each(w.citations_json) WHERE json_extract(value,'$.factId')=f.fact_id)
    ))
    AND NOT EXISTS(SELECT 1 FROM work_cards wc WHERE wc.work_id IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(wc.citations_json) WHERE json_extract(value,'$.factId')=f.fact_id))
    AND NOT EXISTS(SELECT 1 FROM agent_turns at WHERE at.role!='assistant_proactive' AND EXISTS (SELECT 1 FROM json_each(at.citations_json) WHERE json_extract(value,'$.factId')=f.fact_id))
    AND NOT EXISTS (SELECT 1 FROM json_each(f.citations_json) j JOIN originals o ON o.original_id=json_extract(j.value,'$.originalId') WHERE o.observed_at>?)
    LIMIT 256`)
    .all(now - 90 * day, now - 90 * day);
  if (stale.length) {
    const staleIds = JSON.stringify(stale.map((r) => r.fact_id));
    const links =
      "EXISTS (SELECT 1 FROM json_each(citations_json) WHERE json_extract(value,'$.factId') IN (SELECT value FROM json_each(?)))";
    const affected = db
      .prepare(
        "SELECT turn_id FROM agent_turns WHERE role='assistant_proactive' AND " +
          links +
          " UNION SELECT turn_id FROM work_cards WHERE turn_id IS NOT NULL AND work_id IS NULL AND " +
          links
      )
      .all(staleIds, staleIds);
    db.prepare("DELETE FROM work_cards WHERE work_id IS NULL AND " + links).run(staleIds);
    for (const row of affected) rebuildReport(db, String(row.turn_id), true);
    db.prepare("DELETE FROM narrative_facts WHERE fact_id IN (SELECT value FROM json_each(?))").run(staleIds);
  }
  // Cold, independently re-readable evidence can be compacted (excluding `calendar`, which has no lookback channel).
  // Never truncate an active citation, and record `fullDigest` + `fullLength` in JS before truncating `raw_text`.
  db.exec("SAVEPOINT prune_cold");
  try {
    const coldCandidates = db
      .prepare(`WITH cold AS (SELECT o.original_id,o.raw_text,o.metadata_json,octet_length(o.raw_text) AS bytes,o.observed_at FROM originals o JOIN sources_cursor s USING(source_id)
       WHERE s.category IN ('mail','sent','workspace','cli','mcp') AND s.collection_state='active' AND o.observed_at<?
       AND o.origin_class NOT IN ('owner','system') AND o.ingest_status!='pending' AND length(o.raw_text)>420
       AND o.original_id NOT IN (SELECT evidence_orig_id FROM work_items WHERE evidence_orig_id IS NOT NULL)
       AND o.original_id NOT IN (
         SELECT json_extract(value,'$.originalId') FROM (
           SELECT citations_json FROM narrative_facts UNION ALL SELECT citations_json FROM work_items
           UNION ALL SELECT citations_json FROM agent_turns UNION ALL SELECT citations_json FROM work_cards
         ),json_each(citations_json) WHERE json_type(value,'$.originalId')='text'
       ) ORDER BY o.observed_at LIMIT 256),
       batch AS (SELECT original_id,raw_text,metadata_json, sum(bytes) OVER(ORDER BY observed_at,original_id)-bytes AS processed FROM cold)
       SELECT original_id,raw_text,metadata_json FROM batch WHERE processed<4194304`)
      .all(cold);
    if (coldCandidates.length) {
      const compactOriginal = db.prepare(
        "UPDATE originals SET raw_text=substr(raw_text,1,420),metadata_json=? WHERE original_id=?"
      );
      for (const candidate of coldCandidates) {
        const rawText = String(candidate.raw_text);
        const prevMeta = JSON.parse(String(candidate.metadata_json || "{}")) as Record<string, unknown>;
        const fullDigest =
          typeof prevMeta.fullDigest === "string" && /^[a-f0-9]{64}$/.test(prevMeta.fullDigest)
            ? prevMeta.fullDigest
            : hash(rawText);
        const fullLength =
          typeof prevMeta.fullLength === "number" && Number.isSafeInteger(prevMeta.fullLength)
            ? prevMeta.fullLength
            : rawText.length;
        const nextMeta = JSON.stringify({
          ...prevMeta,
          compacted: true,
          fullDigest,
          fullLength,
        });
        compactOriginal.run(nextMeta, String(candidate.original_id));
      }
    }
    db.exec("RELEASE prune_cold");
  } catch (err) {
    db.exec("ROLLBACK TO prune_cold; RELEASE prune_cold");
    throw err;
  }
  db.prepare(
    `UPDATE work_cards SET initial_snap_json='{}' WHERE updated_at<? AND card_state IN ('handled','superseded','dismissed') AND initial_snap_json<>'{}'
      AND NOT EXISTS(SELECT 1 FROM json_tree(facets_json) WHERE key='edited' AND value=1)`
  ).run(cold);
  db.prepare(
    "DELETE FROM agent_turns WHERE role='assistant_proactive' AND unread=0 AND created_at<? AND citations_json='[]' AND NOT EXISTS (SELECT 1 FROM work_cards WHERE work_cards.turn_id=agent_turns.turn_id)"
  ).run(cold);
  syncTurnCardSearchIndex(db, { batchSize: 4000 });
}
