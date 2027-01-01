import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { check, hash } from "../ldce/Primitives.js";
import {
  deleteShortTokens,
  prepareShortFts,
  type ShortFtsOptions,
  syncFactShortTokens,
  syncOriginalShortTokens,
} from "../storage/AdaptiveShortFts.js";
import { type CitationRef, MEMORY_CORE_TABLES, type Namespace } from "../storage/MemoryPrimitives.js";
import type {
  FileDisposalPort,
  SqlValue,
  StorageExtensionPort,
  SyncSqliteDriver,
} from "../storage/SyncSqliteDriver.js";
import { isVisible } from "./EvidenceScope.js";
import { nextFactReview } from "./FactReview.js";
import { normalizeRetirements } from "./OriginalVersions.js";
import { sanitizePreferenceMetaForBackup } from "./Preferences.js";

export const MEMORY_BACKUP_FORMAT = "loomer.backup.v1" as const;
export const LEGACY_VELOOM_BACKUP_FORMAT = "veloom.loom-lite.1" as const;

export type MemoryBackupFormat = typeof MEMORY_BACKUP_FORMAT | typeof LEGACY_VELOOM_BACKUP_FORMAT;
export type MemoryCoreTableName = (typeof MEMORY_CORE_TABLES)[number];
export type RecordRow = Record<string, number | string | null>;

export interface MemoryBackupData {
  sources_cursor: RecordRow[];
  originals: RecordRow[];
  narrative_facts: RecordRow[];
  [extraTable: string]: RecordRow[];
}

export interface MemoryBackup {
  format: MemoryBackupFormat;
  data: MemoryBackupData;
  digest: string;
}

export interface MemoryStorageUsage {
  databaseBytes: number;
  indexBytes: number | undefined;
  rawBytes: number;
  archivedFactBytes: number;
  activeOriginals: number;
  activeFacts: number;
}

function sanitizeCoreSnapshotRow(table: MemoryCoreTableName, row: RecordRow): RecordRow {
  if (table === "sources_cursor") {
    try {
      const parsed = JSON.parse(String(row.cursor_token ?? "")) as Record<string, unknown>;
      row.cursor_token = JSON.stringify({
        physical: parsed.physical,
        fingerprint: parsed.fingerprint,
        cleared: parsed.cleared,
        calendar: parsed.calendar,
      });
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
    const parsed = JSON.parse(String(row.metadata_json ?? "{}")) as Record<string, unknown>;
    const mail = parsed.mail;
    const audience = parsed.audience;
    const safeMail =
      mail &&
      typeof mail === "object" &&
      !Array.isArray(mail) &&
      Object.fromEntries(
        Object.entries(mail as Record<string, unknown>).filter(([k, val]) => {
          if (k === "cc") return Array.isArray(val) && val.every((item) => typeof item === "string");
          if (k === "senderName") return typeof val === "string";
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
          ].includes(k);
        })
      );
    const safeAudienceEntries =
      audience && typeof audience === "object" && !Array.isArray(audience)
        ? Object.entries(audience as Record<string, unknown>).filter(
            ([k, val]) =>
              (k === "email" && typeof val === "string") ||
              (k === "thread" && typeof val === "string") ||
              (k === "actorId" && typeof val === "string") ||
              ((k === "direct" || k === "sentBySelf") && typeof val === "boolean")
          )
        : [];
    const retiredReason = parsed.retiredReason;
    const occurrenceNonce = parsed.occurrenceNonce;
    const fullDigest = parsed.fullDigest;
    const fullLength = parsed.fullLength;
    const captureRole = parsed.captureRole;
    row.metadata_json = JSON.stringify({
      stamp: parsed.stamp,
      mail: safeMail,
      ...(safeAudienceEntries.length ? { audience: Object.fromEntries(safeAudienceEntries) } : {}),
      retiredReason:
        typeof retiredReason === "string" &&
        ["unavailable", "withdrawn", "superseded", "unverified"].includes(retiredReason)
          ? retiredReason
          : undefined,
      legacyRetirement: parsed.legacyRetirement === 1 ? 1 : undefined,
      retiredAt:
        typeof parsed.retiredAt === "number" && Number.isSafeInteger(parsed.retiredAt)
          ? parsed.retiredAt
          : undefined,
      occurrenceNonce:
        typeof occurrenceNonce === "string" && /^[a-f0-9]{32}$/.test(occurrenceNonce)
          ? occurrenceNonce
          : undefined,
      taskState: parsed.taskState,
      calendar: parsed.calendar,
      origin: parsed.origin,
      compacted: parsed.compacted,
      fullDigest:
        typeof fullDigest === "string" && /^[a-f0-9]{64}$/.test(fullDigest) ? fullDigest : undefined,
      fullLength:
        typeof fullLength === "number" && Number.isSafeInteger(fullLength) && fullLength >= 0
          ? fullLength
          : undefined,
      captureRole: captureRole === "owner_note" || captureRole === "external_clip" ? captureRole : undefined,
      publicEvidence: parsed.publicEvidence,
      question: parsed.question,
    });
  }

  if (table === "narrative_facts") {
    row.review_at = null;
    if (row.review_json) {
      const parsed = JSON.parse(String(row.review_json)) as { outcome?: unknown; since?: unknown };
      row.review_json =
        parsed.outcome || parsed.since
          ? JSON.stringify({ outcome: parsed.outcome, since: parsed.since })
          : null;
    }
    if ("preference_json" in row) {
      row.preference_json = sanitizePreferenceMetaForBackup(
        typeof row.preference_json === "string" ? row.preference_json : null
      );
    }
  }
  return row;
}

/**
 * Create a sanitized, SHA-256-sealed memory snapshot in `"loomer.backup.v1"` (default)
 * or legacy `"veloom.loom-lite.1"` format, optionally including extension tables registered
 * via `StorageExtensionPort`.
 */
export function backupMemory(
  driver: SyncSqliteDriver,
  options?: {
    format?: MemoryBackupFormat;
    extensions?: readonly StorageExtensionPort[];
  }
): MemoryBackup {
  const format = options?.format ?? MEMORY_BACKUP_FORMAT;
  const data: MemoryBackupData = {
    sources_cursor: [],
    originals: [],
    narrative_facts: [],
  };

  for (const table of MEMORY_CORE_TABLES) {
    data[table] = driver
      .prepare(`SELECT * FROM ${table} ORDER BY rowid`)
      .all<RecordRow>()
      .map((row) => sanitizeCoreSnapshotRow(table, { ...row }));
  }

  for (const ext of options?.extensions ?? []) {
    if (!ext.snapshotTables) continue;
    const extTables = ext.snapshotTables(driver);
    for (const [tableName, rows] of Object.entries(extTables)) {
      if (tableName === "sources_cursor" || tableName === "originals" || tableName === "narrative_facts") {
        continue;
      }
      data[tableName] = rows as RecordRow[];
    }
  }

  return { format, data, digest: hash(data) };
}

function rewriteOwnerCitationsJson(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return raw;
    let changed = false;
    const rewritten = parsed.map((entry) => {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const obj = entry as Record<string, unknown>;
        if (typeof obj.sourceId === "string" && obj.sourceId.startsWith("owner:")) {
          changed = true;
          return { ...obj, sourceId: `restored:${obj.sourceId}` };
        }
      }
      return entry;
    });
    return changed ? JSON.stringify(rewritten) : raw;
  } catch {
    return raw;
  }
}

const EXTENSION_PK_CANDIDATES: Readonly<Record<string, string>> = {
  work_items: "work_id",
  work_cards: "card_id",
  work_turns: "turn_id",
  agent_turns: "turn_id",
  conversations: "conversation_id",
  conversation_turns: "turn_id",
};

/**
 * Merge two memory snapshots without overwriting local sources or silently reactivating
 * imported owner records on external channels.
 */
export function combineMemoryBackups(
  current: MemoryBackup,
  incoming: MemoryBackup,
  format: MemoryBackupFormat = MEMORY_BACKUP_FORMAT
): MemoryBackup {
  const ids: Record<MemoryCoreTableName, string> = {
    sources_cursor: "source_id",
    originals: "original_id",
    narrative_facts: "fact_id",
  };
  const currentData: MemoryBackupData = {
    sources_cursor: current.data.sources_cursor.map((r) => ({ ...r })),
    originals: current.data.originals.map((r) => ({ ...r })),
    narrative_facts: current.data.narrative_facts.map((r) => ({ ...r })),
  };
  const incomingData: MemoryBackupData = {
    sources_cursor: incoming.data.sources_cursor.map((r) => ({ ...r })),
    originals: incoming.data.originals.map((r) => ({ ...r })),
    narrative_facts: incoming.data.narrative_facts.map((r) => ({ ...r })),
  };

  for (const row of [...incomingData.sources_cursor, ...incomingData.originals]) {
    if (String(row.source_id).startsWith("owner:")) {
      row.source_id = `restored:${String(row.source_id)}`;
    }
  }
  for (const row of incomingData.narrative_facts) {
    if ("citations_json" in row) {
      row.citations_json = rewriteOwnerCitationsJson(row.citations_json) as number | string | null;
    }
  }

  const merged: MemoryBackupData = {
    sources_cursor: [],
    originals: [],
    narrative_facts: [],
  };

  for (const table of MEMORY_CORE_TABLES) {
    const idCol = ids[table];
    const keep = new Map<unknown, RecordRow>(currentData[table].map((row) => [row[idCol], row]));
    for (const item of incomingData[table]) {
      const prior = keep.get(item[idCol]);
      if (!prior || (table === "originals" && !prior.external_object && item.external_object)) {
        keep.set(item[idCol], item);
      }
      if (prior && table === "sources_cursor") {
        check(
          prior.domain === item.domain &&
            prior.category === item.category &&
            prior.project_scope_id === item.project_scope_id,
          "Backup source conflicts with local namespace or project scope"
        );
        if (item.access_tier === "local_only") prior.access_tier = "local_only";
        if (item.collection_state === "restored") prior.collection_state = "restored";
      }
    }
    merged[table] = [...keep.values()];
  }

  const coreSet = new Set<string>(MEMORY_CORE_TABLES);
  const extraTables = new Set<string>([
    ...Object.keys(current.data).filter((k) => !coreSet.has(k)),
    ...Object.keys(incoming.data).filter((k) => !coreSet.has(k)),
  ]);
  const cardRemap = new Map<string, string>();
  for (const table of extraTables) {
    const curRows = Array.isArray(current.data[table]) ? current.data[table]!.map((r) => ({ ...r })) : [];
    const incRows = Array.isArray(incoming.data[table])
      ? incoming.data[table]!.map((r) => {
          const copy = { ...r };
          if ("citations_json" in copy) {
            copy.citations_json = rewriteOwnerCitationsJson(copy.citations_json) as number | string | null;
          }
          return copy;
        })
      : [];
    const pkCol = EXTENSION_PK_CANDIDATES[table];
    if (pkCol) {
      const keep = new Map<unknown, RecordRow>(curRows.map((row) => [row[pkCol], row]));
      const dedupeToCardId =
        table === "work_cards"
          ? new Map<string, string>(
              curRows
                .filter((row) => row.dedupe_key != null && row[pkCol] != null)
                .map((row) => [String(row.dedupe_key), String(row[pkCol])])
            )
          : null;
      for (const item of incRows) {
        const keyVal = item[pkCol];
        if (keep.has(keyVal)) continue;
        if (dedupeToCardId && item.dedupe_key != null) {
          const existingCardId = dedupeToCardId.get(String(item.dedupe_key));
          if (existingCardId) {
            if (keyVal != null) cardRemap.set(String(keyVal), existingCardId);
            continue;
          }
        }
        keep.set(keyVal, item);
        if (dedupeToCardId && item.dedupe_key != null && keyVal != null) {
          dedupeToCardId.set(String(item.dedupe_key), String(keyVal));
        }
      }
      merged[table] = [...keep.values()];
    } else {
      const seen = new Set(curRows.map((r) => JSON.stringify(r)));
      const combined = [...curRows];
      for (const item of incRows) {
        const sig = JSON.stringify(item);
        if (!seen.has(sig)) {
          seen.add(sig);
          combined.push(item);
        }
      }
      merged[table] = combined;
    }
  }
  if (cardRemap.size > 0) {
    for (const turnTable of ["work_turns", "agent_turns"] as const) {
      const turns = merged[turnTable];
      if (!Array.isArray(turns)) continue;
      for (const turn of turns) {
        if (typeof turn.focused_card_id === "string" && cardRemap.has(turn.focused_card_id)) {
          turn.focused_card_id = cardRemap.get(turn.focused_card_id)!;
        }
      }
    }
  }

  return { format, data: merged, digest: hash(merged) };
}

function recoverFoldedChildrenDirectly(
  driver: SyncSqliteDriver,
  retiredFactIds: readonly string[],
  now: number,
  excludeOriginalIds?: ReadonlySet<string>,
  excludeFactIds?: ReadonlySet<string>,
  shortFtsOptions?: ShortFtsOptions
): void {
  if (!retiredFactIds.length) return;
  const consolidatedParents = driver
    .prepare(
      `SELECT fact_id FROM narrative_facts
       WHERE fact_id IN (SELECT value FROM json_each(?))
         AND supersession_key LIKE 'consolidated:%'`
    )
    .all<{ fact_id: string }>(JSON.stringify(retiredFactIds));
  if (!consolidatedParents.length) return;

  const hasInactiveOrigStmt = driver.prepare(
    `SELECT 1 FROM json_each(?) j
     JOIN originals o ON o.original_id=json_extract(j.value,'$.originalId')
     WHERE o.active=0 LIMIT 1`
  );
  const childrenStmt = driver.prepare("SELECT * FROM narrative_facts WHERE superseded_by=?");
  const insertStmt = driver.prepare(
    `INSERT INTO narrative_facts(
      fact_id, domain, fact_kind, basis_kind, confidence, topic_key, scope_target, supersession_key,
      narrative, tags_text, valid_from, invalid_at, superseded_by, correction_note, citations_json,
      created_at, recorded_until, review_at, review_json, preference_json
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,NULL,?,?,?)`
  );

  for (const parent of consolidatedParents) {
    const children = childrenStmt.all<Record<string, unknown>>(parent.fact_id);
    for (const child of children) {
      const childId = String(child.fact_id);
      if (excludeFactIds?.has(childId)) continue;
      const citesJson = String(child.citations_json);
      if (excludeOriginalIds && excludeOriginalIds.size > 0) {
        const childCites = JSON.parse(citesJson) as CitationRef[];
        if (childCites.some((c) => c.originalId && excludeOriginalIds.has(c.originalId))) continue;
      }
      if (hasInactiveOrigStmt.get(citesJson)) continue;
      const domain = String(child.domain) as Namespace;
      if (!isVisible(driver, citesJson, { domain })) continue;
      const validFrom = Number(child.valid_from);
      const invalidAt = child.invalid_at == null ? null : Number(child.invalid_at);
      const rawReviewJson = typeof child.review_json === "string" ? child.review_json : null;
      let nextReviewJson = rawReviewJson;
      if (String(child.fact_kind) === "hypothesis") {
        const revObj = rawReviewJson ? (JSON.parse(rawReviewJson) as Record<string, unknown>) : {};
        revObj.since ??= Number(child.created_at);
        nextReviewJson = JSON.stringify(revObj);
      }
      const newFactId = randomUUID();
      const runRes = insertStmt.run(
        newFactId,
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
        nextFactReview(validFrom, invalidAt, now, rawReviewJson),
        nextReviewJson,
        child.preference_json == null ? null : String(child.preference_json)
      );
      syncFactShortTokens(
        driver,
        {
          rowid: runRes.lastInsertRowid,
          fact_id: newFactId,
          topic_key: String(child.topic_key),
          tags_text: String(child.tags_text ?? ""),
          narrative: String(child.narrative),
        },
        shortFtsOptions
      );
    }
  }
}

/**
 * Restore either a `"loomer.backup.v1"` or legacy `"veloom.loom-lite.1"` snapshot into
 * the 3 core memory tables (and any mounted `StorageExtensionPort` tables).
 * Must be invoked inside an active transaction so any validation error rolls back atomically.
 */
export function restoreMemory(
  driver: SyncSqliteDriver,
  snapshot: unknown,
  options?: {
    merging?: boolean;
    extensions?: readonly StorageExtensionPort[];
    shortFtsOptions?: ShortFtsOptions;
  }
): void {
  const b = snapshot as MemoryBackup;
  const merging = Boolean(options?.merging);
  check(
    b &&
      (b.format === MEMORY_BACKUP_FORMAT || b.format === LEGACY_VELOOM_BACKUP_FORMAT) &&
      b.data &&
      b.digest === hash(b.data),
    "Invalid or corrupted memory backup snapshot"
  );

  driver.exec("PRAGMA defer_foreign_keys=ON");
  if (!merging) {
    for (const table of [...MEMORY_CORE_TABLES].reverse()) {
      driver.exec(`DELETE FROM ${table}`);
    }
  }

  for (const table of MEMORY_CORE_TABLES) {
    const columns = driver.prepare(`PRAGMA table_info(${table})`).all<{
      name: string;
      type: string;
      notnull: number;
      pk: number;
    }>();
    const colNames = new Set(columns.map((c) => String(c.name)));
    const rows = b.data[table];
    check(Array.isArray(rows), `Invalid backup table: ${table}`);

    const conflict = !merging
      ? ""
      : table === "originals"
        ? ` ON CONFLICT(original_id) DO UPDATE SET ${columns
            .filter((c) => !c.pk)
            .map((c) => `${String(c.name)}=excluded.${String(c.name)}`)
            .join(",")} WHERE originals.external_object='' AND excluded.external_object<>''`
        : table === "sources_cursor"
          ? ` ON CONFLICT(source_id) DO UPDATE SET
              collection_state=CASE WHEN sources_cursor.collection_state='restored' OR excluded.collection_state='restored' THEN 'restored' ELSE excluded.collection_state END,
              access_tier=CASE WHEN sources_cursor.access_tier='local_only' OR excluded.access_tier='local_only' THEN 'local_only' ELSE 'full' END,
              cursor_token=excluded.cursor_token,
              last_synced_at=0,plan_cache_json=NULL,last_gap_note=''
              WHERE sources_cursor.category!='agent_decision' AND sources_cursor.collection_state!='removed'`
          : ` ON CONFLICT(${columns
              .filter((c) => c.pk)
              .map((c) => c.name)
              .join(",")}) DO NOTHING`;

    const insert = driver.prepare(
      `INSERT INTO ${table} VALUES(${columns.map(() => "?").join(",")})${conflict}`
    );

    for (const raw of rows) {
      check(
        raw &&
          typeof raw === "object" &&
          !Array.isArray(raw) &&
          Object.keys(raw).every((k) => colNames.has(k)),
        `Invalid backup row schema in ${table}`
      );
      const rawRow = { ...raw } as RecordRow;
      for (const c of columns) {
        const colName = String(c.name);
        const v = colName in rawRow ? rawRow[colName] : null;
        check(
          v === null
            ? !c.notnull
            : c.type === "TEXT"
              ? typeof v === "string"
              : typeof v === "number" && Number.isFinite(v),
          `Invalid column value for ${table}.${colName}`
        );
        if (colName.endsWith("_json") && typeof v === "string") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(v);
          } catch {
            throw new Error(`Invalid JSON in ${table}.${colName}`);
          }
          check(
            colName === "citations_json"
              ? Array.isArray(parsed)
              : parsed && typeof parsed === "object" && !Array.isArray(parsed),
            `Unexpected JSON structure in ${table}.${colName}`
          );
        }
      }
      const sanitized = sanitizeCoreSnapshotRow(table, rawRow);
      if (merging && table === "sources_cursor") {
        const existingSource = driver
          .prepare("SELECT domain, category, project_scope_id FROM sources_cursor WHERE source_id=?")
          .get<{ domain: string; category: string; project_scope_id: string | null }>(
            String(sanitized.source_id)
          );
        if (existingSource) {
          check(
            existingSource.domain === sanitized.domain &&
              existingSource.category === sanitized.category &&
              existingSource.project_scope_id === (sanitized.project_scope_id ?? null),
            "Backup source conflicts with local namespace or project scope"
          );
        }
      }
      const values: SqlValue[] = columns.map((c) => {
        const colName = String(c.name);
        const val = colName in sanitized ? sanitized[colName] : null;
        return val === undefined ? null : val;
      });
      insert.run(...values);
    }
  }

  for (const ext of options?.extensions ?? []) {
    if (!ext.restoreTables) continue;
    ext.restoreTables(driver, b.data as Record<string, unknown[]>, { merging });
  }

  const retired = normalizeRetirements(driver);
  if (retired?.facts.length) {
    recoverFoldedChildrenDirectly(
      driver,
      retired.facts,
      retired.now,
      undefined,
      undefined,
      options?.shortFtsOptions
    );
  }

  check(!driver.prepare("PRAGMA foreign_key_check").get(), "Backup failed foreign key integrity check");

  for (const ftsTable of ["originals_fts", "facts_fts"]) {
    driver.exec(
      `INSERT INTO ${ftsTable}(${ftsTable}) VALUES('rebuild');INSERT INTO ${ftsTable}(${ftsTable},rank) VALUES('integrity-check',1)`
    );
  }
  if (prepareShortFts(driver, options?.shortFtsOptions) && !driver.supportsScalarFunctions) {
    driver.exec(`
      DELETE FROM temp.originals_bi_fts;
      DELETE FROM temp.facts_bi_fts;
      DELETE FROM temp.lite_bi_covered;
      DELETE FROM temp.lite_bi_dirty;
      INSERT INTO temp.lite_bi_dirty(kind, row_id)
        SELECT 0, rowid FROM main.originals WHERE active = 1 AND external_object <> '' AND origin_class <> 'system';
      INSERT INTO temp.lite_bi_dirty(kind, row_id)
        SELECT 1, rowid FROM main.narrative_facts;
    `);
  }
}

/**
 * Clear originals and cascade deletion to derived `narrative_facts`, recovering any
 * folded consolidated children whose own cited originals remain active.
 */
export function clearMemoryOriginals(
  driver: SyncSqliteDriver,
  ids: string[],
  keepMarker: boolean,
  options?: {
    shortFtsOptions?: ShortFtsOptions;
    onRecoverFolded?: (factIds: string[], removedOriginalIds: ReadonlySet<string>, now: number) => void;
    extensions?: readonly StorageExtensionPort[];
  }
): { clearedOriginalIds: string[]; deletedFactIds: string[] } {
  const removed = new Set(ids);
  const facts = new Set<string>();
  const remaining = new Set<string>();
  const now = Date.now();

  const affected = (refs: CitationRef[]) =>
    refs.some((c) => (c.originalId && removed.has(c.originalId)) || (c.factId && facts.has(c.factId)));
  const remember = (refs: CitationRef[]) => {
    for (const c of refs) {
      if (c.originalId && !removed.has(c.originalId)) remaining.add(c.originalId);
    }
  };

  const factRows = driver
    .prepare("SELECT rowid, fact_id, citations_json, recorded_until FROM narrative_facts")
    .all<{ rowid: number | bigint; fact_id: string; citations_json: string; recorded_until: number | null }>()
    .map((r) => ({
      rowid: r.rowid,
      id: String(r.fact_id),
      refs: JSON.parse(String(r.citations_json)) as CitationRef[],
      activeBeforeClear: r.recorded_until == null,
    }));

  let before = 0;
  do {
    before = facts.size;
    for (const r of factRows) {
      if (!facts.has(r.id) && affected(r.refs)) {
        remember(r.refs);
        facts.add(r.id);
      }
    }
  } while (facts.size !== before);

  const factIdList = [...facts];
  // Only previously active consolidated parents may trigger folded-child recovery;
  // passing already-retired parents duplicates recovered children on retire->clear sequences.
  const activeFactIdList = factRows.filter((r) => r.activeBeforeClear && facts.has(r.id)).map((r) => r.id);
  if (factIdList.length > 0) {
    if (options?.onRecoverFolded) {
      options.onRecoverFolded(activeFactIdList, removed, now);
    } else {
      recoverFoldedChildrenDirectly(driver, activeFactIdList, now, removed, facts, options?.shortFtsOptions);
    }
    for (const r of factRows) {
      if (facts.has(r.id)) {
        deleteShortTokens(driver, "fact", r.rowid);
      }
    }
    driver
      .prepare("DELETE FROM narrative_facts WHERE fact_id IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(factIdList));
  }

  if (remaining.size > 0) {
    driver
      .prepare(
        "UPDATE originals SET ingest_status='pending' WHERE original_id IN (SELECT value FROM json_each(?)) AND active=1 AND ingest_status='processed' AND source_id IN (SELECT source_id FROM sources_cursor WHERE collection_state='active')"
      )
      .run(JSON.stringify([...remaining]));
  }

  const origRowIds = driver
    .prepare("SELECT rowid, original_id FROM originals WHERE original_id IN (SELECT value FROM json_each(?))")
    .all<{ rowid: number | bigint; original_id: string }>(JSON.stringify(ids));

  if (keepMarker) {
    driver
      .prepare(
        `UPDATE originals SET external_object='',version_stamp='',origin_class='system',channel_kind='human',actor_id='',actor_name='',recipient_scope='',thread_key='',title='',locator='',raw_text='',metadata_json='{}',est_tokens=0,fast_wake=0,ingest_status='system_ignored',occurred_at=0,observed_at=0,active=0 WHERE original_id IN (SELECT value FROM json_each(?))`
      )
      .run(JSON.stringify(ids));
    for (const row of origRowIds) {
      syncOriginalShortTokens(driver, { rowid: row.rowid, active: 0 }, options?.shortFtsOptions);
    }
  } else {
    for (const row of origRowIds) {
      deleteShortTokens(driver, "original", row.rowid);
    }
    driver
      .prepare("DELETE FROM originals WHERE original_id IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(ids));
  }

  for (const ext of options?.extensions ?? []) {
    ext.onOriginalsCleared?.(driver, ids, factIdList, now);
    for (const origId of ids) {
      ext.onOriginalMutated?.(driver, origId, keepMarker ? "retire" : "delete", now);
    }
    if (factIdList.length > 0 || ids.length > 0) {
      ext.onFactsInvalidated?.(driver, factIdList, ids, now);
    }
  }

  return { clearedOriginalIds: ids, deletedFactIds: factIdList };
}

export function memoryStorageUsage(driver: SyncSqliteDriver): MemoryStorageUsage {
  const n = (sql: string) => Number(driver.prepare(sql).get<{ n?: number }>()?.n ?? 0);
  const databaseBytes = n("SELECT page_count*page_size AS n FROM pragma_page_count,pragma_page_size");
  let indexBytes: number | undefined;
  try {
    indexBytes = n(
      "SELECT sum(pgsize) AS n FROM dbstat WHERE name GLOB 'originals_fts*' OR name GLOB 'facts_fts*'"
    );
  } catch {
    indexBytes = undefined;
  }
  return {
    databaseBytes,
    indexBytes,
    rawBytes: n("SELECT sum(octet_length(raw_text)) AS n FROM originals"),
    archivedFactBytes: n(
      "SELECT sum(octet_length(narrative)+octet_length(tags_text)+octet_length(citations_json)) AS n FROM narrative_facts WHERE recorded_until IS NOT NULL"
    ),
    activeOriginals: n("SELECT COUNT(*) AS n FROM originals WHERE active=1 AND external_object<>''"),
    activeFacts: n("SELECT COUNT(*) AS n FROM narrative_facts WHERE recorded_until IS NULL"),
  };
}

const DAY_MS = 86400000;

/**
 * Pure 3-table retention pass:
 * 1) Removes unreferenced non-principal hypotheses older than 90 days;
 * 2) Compacts unreferenced cold originals older than 180 days (saving `fullDigest` and `fullLength`).
 */
export function pruneMemory(
  driver: SyncSqliteDriver,
  now = Date.now(),
  options?: { shortFtsOptions?: ShortFtsOptions; extensions?: readonly StorageExtensionPort[] }
): { prunedHypotheses: number; compactedOriginals: number } {
  const protectedIds = new Set<string>();
  for (const ext of options?.extensions ?? []) {
    for (const oid of ext.getProtectedOriginalIds?.(driver) ?? []) {
      if (oid) protectedIds.add(oid);
    }
  }
  const protectedJson = JSON.stringify([...protectedIds]);
  const stale = driver
    .prepare(
      `SELECT rowid, fact_id FROM narrative_facts AS f
       WHERE fact_kind='hypothesis' AND basis_kind!='owner'
         AND coalesce(json_extract(review_json,'$.since'),created_at)<=?
         AND NOT EXISTS(SELECT 1 FROM narrative_facts nf, json_each(nf.citations_json) j WHERE json_extract(j.value,'$.factId')=f.fact_id)
         AND NOT EXISTS(SELECT 1 FROM json_each(f.citations_json) j JOIN originals o ON o.original_id=json_extract(j.value,'$.originalId') WHERE o.observed_at>?)
       LIMIT 256`
    )
    .all<{ rowid: number | bigint; fact_id: string }>(now - 90 * DAY_MS, now - 90 * DAY_MS);

  if (stale.length > 0) {
    for (const row of stale) {
      deleteShortTokens(driver, "fact", row.rowid);
    }
    driver
      .prepare("DELETE FROM narrative_facts WHERE fact_id IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(stale.map((r) => r.fact_id)));
  }

  const coldCutoff = now - 180 * DAY_MS;
  let compactedOriginals = 0;

  driver.exec("SAVEPOINT prune_cold");
  try {
    const coldCandidates = driver
      .prepare(
        `WITH cold AS (
           SELECT o.rowid, o.original_id, o.title, o.actor_name, o.raw_text, o.metadata_json,
                  o.active, o.external_object, o.origin_class,
                  octet_length(o.raw_text) AS bytes, o.observed_at
           FROM originals o JOIN sources_cursor s USING(source_id)
           WHERE s.category IN ('mail','sent','workspace','cli','mcp') AND s.collection_state='active'
             AND o.observed_at<? AND o.origin_class NOT IN ('owner','system')
             AND o.ingest_status!='pending' AND length(o.raw_text)>420
             AND o.original_id NOT IN (
               SELECT json_extract(value,'$.originalId')
               FROM narrative_facts, json_each(citations_json)
               WHERE json_type(value,'$.originalId')='text'
             )
             AND o.original_id NOT IN (SELECT value FROM json_each(?))
           ORDER BY o.observed_at LIMIT 256
         ),
         batch AS (
           SELECT *, sum(bytes) OVER(ORDER BY observed_at, original_id) - bytes AS processed FROM cold
         )
         SELECT rowid, original_id, title, actor_name, raw_text, metadata_json, active, external_object, origin_class
         FROM batch WHERE processed < 4194304`
      )
      .all<{
        rowid: number | bigint;
        original_id: string;
        title: string;
        actor_name: string;
        raw_text: string;
        metadata_json: string;
        active: number;
        external_object: string;
        origin_class: string;
      }>(coldCutoff, protectedJson);

    if (coldCandidates.length > 0) {
      const compactStmt = driver.prepare(
        "UPDATE originals SET raw_text=substr(raw_text,1,420),metadata_json=? WHERE original_id=?"
      );
      for (const cand of coldCandidates) {
        const rawText = String(cand.raw_text);
        const prevMeta = JSON.parse(String(cand.metadata_json || "{}")) as Record<string, unknown>;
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
        compactStmt.run(nextMeta, cand.original_id);
        syncOriginalShortTokens(
          driver,
          {
            rowid: cand.rowid,
            original_id: cand.original_id,
            title: cand.title,
            actor_name: cand.actor_name,
            raw_text: rawText.slice(0, 420),
            active: cand.active,
            external_object: cand.external_object,
            origin_class: cand.origin_class,
          },
          options?.shortFtsOptions
        );
        compactedOriginals += 1;
      }
    }
    driver.exec("RELEASE prune_cold");
  } catch (err) {
    driver.exec("ROLLBACK TO prune_cold; RELEASE prune_cold");
    throw err;
  }

  return { prunedHypotheses: stale.length, compactedOriginals };
}

/**
 * Dispose of old pre-migration backup files strictly through `FileDisposalPort`
 * (never calling permanent filesystem deletion APIs).
 */
export async function rotateBackupFiles(
  backupDir: string,
  filePattern: RegExp,
  keepCount: number,
  fileDisposal?: FileDisposalPort
): Promise<string[]> {
  if (!fileDisposal || !existsSync(backupDir)) return [];
  const matches = readdirSync(backupDir)
    .filter((name) => filePattern.test(name))
    .sort();
  const disposed: string[] = [];
  while (matches.length > keepCount) {
    const oldest = matches.shift()!;
    const fullPath = join(backupDir, oldest);
    await fileDisposal.dispose(fullPath);
    disposed.push(fullPath);
  }
  return disposed;
}
