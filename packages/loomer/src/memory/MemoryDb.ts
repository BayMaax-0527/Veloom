import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_LOCALE, type LocaleCode } from "../ldce/LocalePolicies.js";
import { check } from "../ldce/Primitives.js";
import {
  deleteShortTokens,
  prepareShortFts,
  type ShortFtsOptions,
  syncFactShortTokens,
  syncOriginalShortTokens,
} from "../storage/AdaptiveShortFts.js";
import {
  DEFAULT_NAMESPACE,
  type FactRow,
  initMemoryCoreSchema,
  MEMORY_CORE_SCHEMA_VERSION,
  type Namespace,
  normalizeNamespace,
  type OriginalRow,
  type SourceCursorRow,
} from "../storage/MemoryPrimitives.js";
import {
  createNodeSqliteDriver,
  type FileDisposalPort,
  isSyncSqliteDriver,
  type SqlValue,
  type StorageExtensionPort,
  type SyncSqliteDriver,
} from "../storage/SyncSqliteDriver.js";
import {
  activateFactTransition,
  correctFactByPrincipal,
  type FactMutationHost,
  type MemoryFactInput,
  type MemorySourceInput,
  nextFactReview,
  recordFactRow,
  recoverFoldedFactsOnRetire,
  undoPrincipalCorrection,
  withdrawFactById,
} from "./FactMutations.js";
import {
  backupMemory,
  clearMemoryOriginals,
  type MemoryBackup,
  type MemoryBackupFormat,
  type MemoryStorageUsage,
  memoryStorageUsage,
  pruneMemory,
  restoreMemory,
  rotateBackupFiles,
} from "./MemoryRetention.js";
import {
  type MemoryOriginalInput,
  normalizeRetirements,
  resolveVersion,
  type VersionEvidence,
} from "./OriginalVersions.js";

export { nextFactReview };

export interface MemoryDbOptions {
  /** Optional injected SQLite driver (`createNodeSqliteDriver`, `createBunSqliteDriver`, `createBetterSqlite3Driver`). */
  driver?: SyncSqliteDriver;
  /** Optional host storage extensions (e.g. proactive engines mounting additional tables/hooks). */
  extensions?: readonly StorageExtensionPort[];
  /** Optional host file disposal port (e.g. OS Trash) for pre-migration backup rotation. */
  fileDisposal?: FileDisposalPort;
  /** Short-token FTS options (defaults to `{ namespace: "loomer" }`). */
  shortFtsOptions?: ShortFtsOptions;
  /** Default namespace when omitted in `source()`/`fact()` (defaults to `"work"`). */
  defaultNamespace?: Namespace;
  /** Locale for validation messages (defaults to `"en"`). */
  locale?: LocaleCode;
}

function assertValidJson(raw?: string | null): void {
  if (raw != null) JSON.parse(raw);
}

/**
 * Pure 3-table bi-temporal SQLite memory store (`sources_cursor`, `originals` + `originals_fts`,
 * `narrative_facts` + `facts_fts`).
 *
 * - Runs on any `SyncSqliteDriver` (Node `node:sqlite`, `better-sqlite3`, `bun:sqlite`, WASM).
 * - Adapts short-token 2-char FTS5 automatically: UDF `TEMP TRIGGER`s when `supportsScalarFunctions`
 *   is true, or synchronous app-layer write hooks when `false`.
 * - Supports arbitrary multi-tenant `Namespace` partitions and generalized `Principal` semantics.
 * - Zero proactive/card/UI tables unless explicitly mounted via `StorageExtensionPort`.
 */
export class MemoryDb {
  readonly driver: SyncSqliteDriver;
  readonly defaultNamespace: Namespace;
  readonly shortFtsOptions: ShortFtsOptions;
  readonly locale: LocaleCode;
  private readonly extensions: readonly StorageExtensionPort[];
  private readonly fileDisposal?: FileDisposalPort;
  private readonly mutationHost: FactMutationHost;
  private _mutationVersion = 0;

  get mutationVersion(): number {
    return this._mutationVersion;
  }

  constructor(fileOrDriver: string | SyncSqliteDriver = ":memory:", options: MemoryDbOptions = {}) {
    this.defaultNamespace = normalizeNamespace(options.defaultNamespace ?? DEFAULT_NAMESPACE);
    this.shortFtsOptions = options.shortFtsOptions ?? { namespace: "loomer" };
    this.locale = options.locale ?? DEFAULT_LOCALE;
    this.extensions = options.extensions ?? [];
    this.fileDisposal = options.fileDisposal;

    const usingInjectedDriver =
      options.driver !== undefined || (typeof fileOrDriver !== "string" && isSyncSqliteDriver(fileOrDriver));
    const filePath = typeof fileOrDriver === "string" ? fileOrDriver : undefined;
    const isMemory = !filePath || filePath === ":memory:";

    if (!usingInjectedDriver && filePath && !isMemory) {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      check(lstatSync(dirname(filePath)).isDirectory(), "Memory database directory is not a safe directory");
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        const info = lstatSync(filePath + suffix, { throwIfNoEntry: false });
        check(
          !info || (info.isFile() && info.nlink === 1),
          "Memory database path failed link/type safety check"
        );
      }
    }

    this.driver =
      options.driver ??
      (typeof fileOrDriver === "string" ? createNodeSqliteDriver(fileOrDriver) : fileOrDriver);

    this.mutationHost = {
      driver: this.driver,
      shortFtsOptions: this.shortFtsOptions,
      locale: this.locale,
      tx: (fn) => this.tx(fn),
      source: (input) => this.source(input),
      ingest: (input) => this.ingest(input),
      insertFactRow: (row) => this.insert("narrative_facts", row),
      bumpMutationVersion: () => {
        this._mutationVersion += 1;
      },
      onFactsInvalidated: (factIds, originalIds, now, replacement) => {
        const replacementId = replacement?.factId ?? replacement?.originalId;
        for (const ext of this.extensions) {
          ext.onFactsInvalidated?.(this.driver, factIds, originalIds, now, replacementId);
        }
      },
    };

    try {
      if (!usingInjectedDriver && filePath && !isMemory && process.platform !== "win32") {
        try {
          chmodSync(filePath, 0o600);
        } catch {
          // Non-fatal on filesystems without POSIX chmod support
        }
      }
      this.driver.exec(
        "PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=4000; PRAGMA foreign_keys=ON; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA journal_size_limit=33554432; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON;"
      );

      if (!usingInjectedDriver && filePath && !isMemory) {
        const qc = this.driver.prepare("PRAGMA quick_check(1)").get<Record<string, unknown>>();
        const status = String(Object.values(qc ?? {})[0] ?? "ok").toLowerCase();
        check(status === "ok", `Memory database integrity check failed: ${status}`);
        const curVer = Number(
          this.driver.prepare("PRAGMA user_version").get<{ user_version?: number }>()?.user_version ?? 0
        );
        const hasTables = Boolean(
          this.driver
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1")
            .get()
        );
        if (hasTables && curVer < MEMORY_CORE_SCHEMA_VERSION && existsSync(filePath)) {
          try {
            const backupDir = join(dirname(filePath), "backups");
            mkdirSync(backupDir, { recursive: true, mode: 0o700 });
            const stamp = new Date().toISOString().replace(/[:.]/g, "-");
            const bakPath = join(backupDir, `loomer-pre-v${MEMORY_CORE_SCHEMA_VERSION}-${stamp}.sqlite`);
            this.driver.exec(`VACUUM INTO '${bakPath.replaceAll("'", "''")}';`);
            void rotateBackupFiles(backupDir, /^loomer-pre-v\d+-.+\.sqlite$/, 3, this.fileDisposal).catch(
              () => {}
            );
          } catch (err) {
            console.warn(
              `[MemoryDb] Pre-v${MEMORY_CORE_SCHEMA_VERSION} VACUUM INTO backup failed: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          }
        }
      }

      this.tx(() => {
        // Pre-v3 migrations MUST run before initMemoryCoreSchema creates idx_facts_review on review_at.
        const hasFactsTable = Boolean(
          this.driver
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='narrative_facts' LIMIT 1")
            .get()
        );
        if (hasFactsTable) {
          if (
            !this.driver
              .prepare("SELECT 1 FROM pragma_table_info('narrative_facts') WHERE name='review_at'")
              .get()
          ) {
            this.driver.exec(`
              ALTER TABLE narrative_facts ADD COLUMN review_at INTEGER;
              ALTER TABLE narrative_facts ADD COLUMN review_json TEXT;
              UPDATE narrative_facts SET review_at=CASE WHEN valid_from>created_at THEN valid_from ELSE invalid_at END WHERE recorded_until IS NULL;
            `);
          }
          if (
            !this.driver
              .prepare("SELECT 1 FROM pragma_table_info('narrative_facts') WHERE name='preference_json'")
              .get()
          ) {
            this.driver.exec("ALTER TABLE narrative_facts ADD COLUMN preference_json TEXT;");
          }
        }
        initMemoryCoreSchema(this.driver);
        this.driver.exec(
          "UPDATE sources_cursor SET category='agent_decision' WHERE source_id LIKE 'owner:%' AND category='owner_override';"
        );
        for (const ext of this.extensions) {
          ext.initSchema(this.driver);
        }
        const retired = normalizeRetirements(this.driver);
        if (retired) {
          recoverFoldedFactsOnRetire(this.mutationHost, retired.facts, retired.now);
          this.mutationHost.onFactsInvalidated?.(
            retired.facts,
            retired.originals,
            retired.now,
            undefined,
            true
          );
        }
        this.driver.exec(`PRAGMA user_version = ${MEMORY_CORE_SCHEMA_VERSION};`);
      });

      prepareShortFts(this.driver, this.shortFtsOptions);
    } catch (err) {
      this.driver.close();
      throw err;
    }
  }

  close(): void {
    if (this.driver.isOpen) {
      try {
        this.driver.exec("PRAGMA wal_checkpoint(PASSIVE);");
      } catch {
        // Ignore checkpoint failures on read-only or busy handles
      }
      this.driver.close();
    }
  }

  tx<T>(fn: () => T): T {
    const nested = this.driver.isTransaction;
    this.driver.exec(nested ? "SAVEPOINT loomer_mem" : "BEGIN IMMEDIATE");
    try {
      const result = fn();
      check(!(result instanceof Promise), "Transactions in MemoryDb must be synchronous");
      this.driver.exec(nested ? "RELEASE loomer_mem" : "COMMIT");
      if (!nested) this._mutationVersion += 1;
      return result;
    } catch (err) {
      if (this.driver.isTransaction) {
        this.driver.exec(nested ? "ROLLBACK TO loomer_mem; RELEASE loomer_mem" : "ROLLBACK");
      }
      throw err;
    }
  }

  private insert(
    table: "sources_cursor" | "originals" | "narrative_facts",
    row: Record<string, unknown>
  ): void {
    const entries = Object.entries(row).filter(([, value]) => value !== undefined);
    const columns = entries.map(([col]) => col);
    check(
      columns.every((col) => /^[a-z_]+$/.test(col)),
      "Invalid SQL column identifier"
    );
    const update =
      table === "sources_cursor"
        ? ` ON CONFLICT(source_id) DO UPDATE SET ${columns
            .filter((c) => c !== "source_id")
            .map((c) => `${c}=excluded.${c}`)
            .join(",")}`
        : "";
    const sql = `INSERT INTO ${table}(${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})${update}`;
    const res = this.driver.prepare(sql).run(...(entries.map(([, v]) => v) as SqlValue[]));

    if (table === "originals") {
      syncOriginalShortTokens(
        this.driver,
        {
          rowid: res.lastInsertRowid,
          original_id: typeof row.original_id === "string" ? row.original_id : undefined,
          title: typeof row.title === "string" ? row.title : "",
          actor_name: typeof row.actor_name === "string" ? row.actor_name : "",
          raw_text: typeof row.raw_text === "string" ? row.raw_text : "",
          active: row.active === undefined ? 1 : Number(row.active),
          external_object: typeof row.external_object === "string" ? row.external_object : "",
          origin_class: typeof row.origin_class === "string" ? row.origin_class : "",
        },
        this.shortFtsOptions
      );
    } else if (table === "narrative_facts") {
      syncFactShortTokens(
        this.driver,
        {
          rowid: res.lastInsertRowid,
          fact_id: typeof row.fact_id === "string" ? row.fact_id : undefined,
          topic_key: typeof row.topic_key === "string" ? row.topic_key : "",
          tags_text: typeof row.tags_text === "string" ? row.tags_text : "",
          narrative: typeof row.narrative === "string" ? row.narrative : "",
        },
        this.shortFtsOptions
      );
    }
  }

  source(input: MemorySourceInput): void {
    check(input.source_id && input.category, "Source requires non-empty source_id and category");
    if (input.plan_cache_json) assertValidJson(input.plan_cache_json);
    const domain = normalizeNamespace(input.domain ?? this.defaultNamespace);
    this.insert("sources_cursor", { ...input, domain });
    this._mutationVersion += 1;
  }

  getSource(sourceId: string): SourceCursorRow | undefined {
    return this.driver
      .prepare("SELECT * FROM sources_cursor WHERE source_id=?")
      .get<SourceCursorRow>(sourceId);
  }

  listSources(namespace?: Namespace): SourceCursorRow[] {
    if (namespace !== undefined) {
      return this.driver
        .prepare("SELECT * FROM sources_cursor WHERE domain=? ORDER BY source_id")
        .all<SourceCursorRow>(normalizeNamespace(namespace));
    }
    return this.driver
      .prepare("SELECT * FROM sources_cursor ORDER BY domain, source_id")
      .all<SourceCursorRow>();
  }

  ingest(input: MemoryOriginalInput): string {
    return this.ingestVersion(input, "direct").id;
  }

  ingestVersion(
    original: MemoryOriginalInput,
    evidence: VersionEvidence
  ): { id: string; added: boolean; gap?: string; cleared?: boolean } {
    return this.tx(() => {
      const source = this.driver
        .prepare("SELECT * FROM sources_cursor WHERE source_id=?")
        .get<SourceCursorRow>(original.source_id);
      check(
        source?.collection_state === "active" &&
          (!original.domain || normalizeNamespace(original.domain) === source.domain),
        "Source is paused, unauthorized, or mismatched with target namespace"
      );
      check(
        original.external_object && original.version_stamp,
        "Original requires external_object and version_stamp"
      );
      assertValidJson(original.metadata_json);

      const {
        id,
        insert: input,
        gap,
        cleared,
      } = resolveVersion(
        this.driver,
        original,
        evidence,
        source.category === "cli" || source.category === "mcp",
        this.locale
      );

      if (gap && evidence !== "current" && !String(source.last_gap_note).split("\n").includes(gap)) {
        this.driver
          .prepare("UPDATE sources_cursor SET last_gap_note=? WHERE source_id=?")
          .run([source.last_gap_note, gap].filter(Boolean).join("\n"), original.source_id);
      }

      const result = { id, added: Boolean(input), gap, cleared };
      if (!input) return result;

      if (input.active !== 0) {
        for (const old of this.driver
          .prepare("SELECT original_id FROM originals WHERE source_id=? AND external_object=? AND active=1")
          .all<{ original_id: string }>(input.source_id, input.external_object)) {
          this.retire(String(old.original_id), input.observed_at, "superseded");
        }
      }

      const ingestStatus =
        input.ingest_status === "system_ignored" || input.ingest_status === "processed"
          ? input.ingest_status
          : "pending";

      this.insert("originals", {
        ...input,
        original_id: id,
        domain: source.domain,
        ingest_status: ingestStatus,
      });

      for (const ext of this.extensions) {
        ext.onOriginalMutated?.(this.driver, id, "insert", input.observed_at);
      }
      return result;
    });
  }

  getOriginal(originalId: string): OriginalRow | undefined {
    return this.driver.prepare("SELECT * FROM originals WHERE original_id=?").get<OriginalRow>(originalId);
  }

  retire(
    originalId: string,
    now = Date.now(),
    reason: "unavailable" | "withdrawn" | "superseded" = "unavailable"
  ): void {
    this.tx(() => {
      const target = this.driver
        .prepare("SELECT rowid FROM originals WHERE original_id=? AND active=1")
        .get<{ rowid: number | bigint }>(originalId);
      if (!target) return;

      const changed = this.driver
        .prepare(
          `UPDATE originals SET active=0,
           metadata_json=json_set(metadata_json,'$.queuedAt',CASE WHEN ingest_status='pending' THEN observed_at ELSE ? END,'$.retiredAt',?,'$.retiredReason',?),
           ingest_status=CASE WHEN ingest_status='system_ignored' THEN ingest_status ELSE 'pending' END
           WHERE original_id=? AND active=1`
        )
        .run(now, now, reason, originalId).changes;
      if (!changed) return;

      syncOriginalShortTokens(
        this.driver,
        { rowid: target.rowid, original_id: originalId, active: 0 },
        this.shortFtsOptions
      );

      const ids = this.driver
        .prepare(
          `UPDATE narrative_facts SET recorded_until=max(created_at,?),review_at=NULL
           WHERE recorded_until IS NULL AND EXISTS(SELECT 1 FROM json_each(citations_json)
             WHERE json_extract(value,'$.originalId')=?) RETURNING fact_id`
        )
        .all<{ fact_id: string }>(now, originalId);
      const retiredFactIds = ids.map((r) => String(r.fact_id));
      recoverFoldedFactsOnRetire(this.mutationHost, retiredFactIds, now);

      for (const ext of this.extensions) {
        ext.onOriginalMutated?.(this.driver, originalId, "retire", now);
        ext.onFactsInvalidated?.(this.driver, retiredFactIds, [originalId], now);
      }
    });
  }

  fact(
    input: MemoryFactInput,
    now = input.created_at ?? Date.now(),
    opts?: { invalidate?: boolean }
  ): string {
    return this.tx(() =>
      recordFactRow(
        this.mutationHost,
        { ...input, domain: normalizeNamespace(input.domain ?? this.defaultNamespace) },
        now,
        undefined,
        undefined,
        opts?.invalidate ?? true
      )
    );
  }

  getFact(factId: string): FactRow | undefined {
    return this.driver.prepare("SELECT * FROM narrative_facts WHERE fact_id=?").get<FactRow>(factId);
  }

  withdrawFact(id: string, now = Date.now()): void {
    this.tx(() => withdrawFactById(this.mutationHost, id, now));
  }

  activateFact(row: FactRow, now = Date.now()): void {
    this.tx(() => activateFactTransition(this.mutationHost, row, now));
  }

  correct(
    factId: string,
    narrative: string,
    validFrom?: number,
    now = Date.now(),
    options?: { title?: string; actorId?: string; actorName?: string }
  ): string {
    return correctFactByPrincipal(this.mutationHost, factId, narrative, validFrom, now, options);
  }

  undoCorrection(factId: string, now = Date.now()): string[] {
    return undoPrincipalCorrection(this.mutationHost, factId, now);
  }

  remove(sourceId: string): void {
    this.tx(() => {
      const now = Date.now();
      this.driver
        .prepare(
          "UPDATE sources_cursor SET collection_state='removed',cursor_token='',last_gap_note='',plan_cache_json=NULL,last_synced_at=0 WHERE source_id=?"
        )
        .run(sourceId);
      const ids = this.driver
        .prepare("SELECT original_id FROM originals WHERE source_id=? AND external_object<>''")
        .all<{ original_id: string }>(sourceId)
        .map((row) => String(row.original_id));
      if (ids.length > 0) {
        this.mutationHost.onFactsInvalidated?.([], ids, now);
      }
    });
  }

  clear(sourceId: string): void {
    this.tx(() => {
      this.remove(sourceId);
      const ids = this.driver
        .prepare("SELECT original_id FROM originals WHERE source_id=? AND external_object<>''")
        .all<{ original_id: string }>(sourceId)
        .map((row) => String(row.original_id));
      if (ids.length > 0) {
        clearMemoryOriginals(this.driver, ids, true, {
          shortFtsOptions: this.shortFtsOptions,
          extensions: this.extensions,
          onRecoverFolded: (factIds, removedOrigs, now) =>
            recoverFoldedFactsOnRetire(this.mutationHost, factIds, now, removedOrigs, new Set(factIds)),
        });
      }
    });
  }

  clearOriginals(ids: string[], keepMarker = true): void {
    if (!ids.length) return;
    this.tx(() => {
      const copies = keepMarker
        ? this.driver
            .prepare(
              `SELECT DISTINCT copy.original_id FROM json_each(?) j
               JOIN originals o ON o.original_id=j.value
               JOIN originals copy ON copy.source_id=o.source_id
                 AND copy.external_object=o.external_object AND copy.version_stamp=o.version_stamp
               WHERE o.external_object<>''`
            )
            .all<{ original_id: string }>(JSON.stringify(ids))
        : [];
      const expanded = [...new Set([...ids, ...copies.map((r) => String(r.original_id))])];
      clearMemoryOriginals(this.driver, expanded, keepMarker, {
        shortFtsOptions: this.shortFtsOptions,
        extensions: this.extensions,
        onRecoverFolded: (factIds, removedOrigs, now) =>
          recoverFoldedFactsOnRetire(this.mutationHost, factIds, now, removedOrigs, new Set(factIds)),
      });
    });
  }

  resetClear(sourceId: string): void {
    this.tx(() => {
      const rows = this.driver
        .prepare("SELECT rowid FROM originals WHERE source_id=? AND external_object='' AND active=0")
        .all<{ rowid: number | bigint }>(sourceId);
      for (const row of rows) {
        deleteShortTokens(this.driver, "original", row.rowid);
      }
      this.driver
        .prepare("DELETE FROM originals WHERE source_id=? AND external_object='' AND active=0")
        .run(sourceId);
    });
  }

  backup(options?: { format?: MemoryBackupFormat }): MemoryBackup {
    return this.tx(() =>
      backupMemory(this.driver, {
        format: options?.format,
        extensions: this.extensions,
      })
    );
  }

  restore(snapshot: unknown, options?: { merging?: boolean }): void {
    this.tx(() =>
      restoreMemory(this.driver, snapshot, {
        merging: options?.merging,
        extensions: this.extensions,
        shortFtsOptions: this.shortFtsOptions,
      })
    );
  }

  usage(): MemoryStorageUsage {
    return memoryStorageUsage(this.driver);
  }

  notifyFactsInvalidated(
    factIds: string[],
    originalIds: string[],
    now = Date.now(),
    replacement?: string
  ): void {
    if (factIds.length === 0 && originalIds.length === 0) return;
    for (const ext of this.extensions) {
      ext.onFactsInvalidated?.(this.driver, factIds, originalIds, now, replacement);
    }
  }

  prune(now = Date.now()): { prunedHypotheses: number; compactedOriginals: number } {
    const res = this.tx(() =>
      pruneMemory(this.driver, now, { shortFtsOptions: this.shortFtsOptions, extensions: this.extensions })
    );
    if (!this.driver.isTransaction) {
      this.driver.exec("PRAGMA incremental_vacuum(512)");
    }
    return res;
  }
}
