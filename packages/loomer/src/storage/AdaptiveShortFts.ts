import type { SyncSqliteDriver } from "./SyncSqliteDriver.js";

export interface ShortFtsOptions {
  /** Prefix used to derive `${namespace}_short_tokens` (defaults to `"loomer"`). */
  namespace?: string;
  /** Explicit SQL scalar UDF name (overrides `namespace` when provided). */
  functionName?: string;
}

export interface OriginalShortTokenRow {
  rowid?: number | bigint;
  original_id?: string;
  title?: string | null;
  actor_name?: string | null;
  raw_text?: string | null;
  active?: number | boolean | null;
  external_object?: string | null;
  origin_class?: string | null;
}

export interface FactShortTokenRow {
  rowid?: number | bigint;
  fact_id?: string;
  topic_key?: string | null;
  tags_text?: string | null;
  narrative?: string | null;
}

export type ShortFtsKind = "original" | "fact" | 0 | 1;

interface ShortFtsState {
  functionName: string;
  committedVersion: number | undefined;
  committedFunctionName: string | undefined;
  registeredUdfNames: Set<string>;
}

const SQL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DEFAULT_SHORT_FTS_NAMESPACE = "loomer";
const shortFtsStates = new WeakMap<SyncSqliteDriver, ShortFtsState>();

function isIdeographicCodePoint(cp: number): boolean {
  return (
    (cp >= 0x3040 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x2fa1f)
  );
}

function isAsciiAlnum(cp: number): boolean {
  return (cp >= 48 && cp <= 57) || (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122);
}

/**
 * Resolve and validate the SQLite scalar UDF name (`${namespace}_short_tokens`).
 */
export function resolveShortTokensFunctionName(options?: ShortFtsOptions): string {
  const name = options?.functionName ?? `${options?.namespace ?? DEFAULT_SHORT_FTS_NAMESPACE}_short_tokens`;
  if (!SQL_IDENTIFIER_RE.test(name)) {
    throw new Error(`Invalid short-token SQL function identifier: "${name}"`);
  }
  return name;
}

function isAsciiDigit(cp: number): boolean {
  return cp >= 48 && cp <= 57;
}

/**
 * Extract 2-character ideographic bigrams, mixed CJK+digit bigrams (e.g. "3月", "第2"),
 * and 2-character standalone ASCII alphanumeric tokens.
 */
export function extractShortTokens(parts: readonly string[]): string {
  const tokens = new Set<string>();
  for (const part of parts) {
    if (!part) continue;
    const chars = [...part];
    let asciiRun = "";
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i]!;
      const cp = ch.codePointAt(0) ?? 0;
      const ideo = isIdeographicCodePoint(cp);
      const digit = isAsciiDigit(cp);
      if (i > 0) {
        const prev = chars[i - 1]!;
        const prevCp = prev.codePointAt(0) ?? 0;
        const prevIdeo = isIdeographicCodePoint(prevCp);
        const prevDigit = isAsciiDigit(prevCp);
        if ((ideo && prevIdeo) || (ideo && prevDigit) || (digit && prevIdeo)) {
          tokens.add(prev + ch);
        }
      }
      if (isAsciiAlnum(cp)) {
        if (asciiRun.length <= 2) asciiRun += ch;
      } else {
        if (asciiRun.length === 2) tokens.add(asciiRun.toLowerCase());
        asciiRun = "";
      }
    }
    if (asciiRun.length === 2) tokens.add(asciiRun.toLowerCase());
  }
  return [...tokens].join(" ");
}

/**
 * Normalize a 2-character query term into its indexed short-token form, or `null` if ineligible.
 */
export function twoCharQueryToken(term: string): string | null {
  const chars = [...term];
  if (chars.length !== 2) return null;
  const cp0 = chars[0]!.codePointAt(0) ?? 0;
  const cp1 = chars[1]!.codePointAt(0) ?? 0;
  if (isIdeographicCodePoint(cp0) && isIdeographicCodePoint(cp1)) return term;
  if (
    (isIdeographicCodePoint(cp0) && isAsciiDigit(cp1)) ||
    (isAsciiDigit(cp0) && isIdeographicCodePoint(cp1))
  ) {
    return term;
  }
  if (isAsciiAlnum(cp0) && isAsciiAlnum(cp1)) return term.toLowerCase();
  return null;
}

function getOrCreateState(driver: SyncSqliteDriver, options?: ShortFtsOptions): ShortFtsState {
  const existing = shortFtsStates.get(driver);
  if (existing) {
    if (options?.functionName || options?.namespace) {
      const nextName = resolveShortTokensFunctionName(options);
      if (nextName !== existing.functionName) {
        existing.functionName = nextName;
        existing.committedVersion = undefined;
        existing.committedFunctionName = undefined;
      }
    }
    return existing;
  }
  const created: ShortFtsState = {
    functionName: resolveShortTokensFunctionName(options),
    committedVersion: undefined,
    committedFunctionName: undefined,
    registeredUdfNames: new Set(),
  };
  shortFtsStates.set(driver, created);
  return created;
}

function hasTempShortTables(driver: SyncSqliteDriver): boolean {
  return Boolean(
    driver.prepare("SELECT 1 FROM sqlite_temp_master WHERE type='table' AND name='originals_bi_fts'").get()
  );
}

function readTempMetaState(driver: SyncSqliteDriver): {
  dataVersion: string | undefined;
  functionName: string | undefined;
} | null {
  const hasMeta = Boolean(
    driver.prepare("SELECT 1 FROM sqlite_temp_master WHERE type='table' AND name='lite_bi_meta'").get()
  );
  if (!hasMeta) return null;
  const rows = driver
    .prepare("SELECT key, value FROM temp.lite_bi_meta")
    .all<{ key: string; value: string }>();
  let dataVersion: string | undefined;
  let functionName: string | undefined;
  for (const row of rows) {
    if (row.key === "data_version") dataVersion = row.value;
    else if (row.key === "function_name") functionName = row.value;
  }
  return { dataVersion, functionName };
}

function isOriginalEligibleForShortFts(row: {
  active?: number | boolean | null;
  external_object?: string | null;
  origin_class?: string | null;
}): boolean {
  const active = row.active === undefined || row.active === null ? true : Number(row.active) === 1;
  return active && (row.external_object ?? "") !== "" && row.origin_class !== "system";
}

function buildDropTempObjectsSql(): string {
  return `
    DROP TRIGGER IF EXISTS temp.originals_bi_ai;
    DROP TRIGGER IF EXISTS temp.originals_bi_au;
    DROP TRIGGER IF EXISTS temp.originals_bi_ad;
    DROP TRIGGER IF EXISTS temp.facts_bi_ai;
    DROP TRIGGER IF EXISTS temp.facts_bi_au;
    DROP TRIGGER IF EXISTS temp.facts_bi_ad;
    DROP TABLE IF EXISTS temp.originals_bi_fts;
    DROP TABLE IF EXISTS temp.facts_bi_fts;
  `;
}

function buildTempBaseTablesSql(): string {
  return `
    CREATE TEMP TABLE IF NOT EXISTS lite_bi_meta (
      key   TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TEMP TABLE IF NOT EXISTS lite_bi_covered(token TEXT PRIMARY KEY) WITHOUT ROWID;
    DELETE FROM temp.lite_bi_covered;
    CREATE TEMP TABLE IF NOT EXISTS lite_bi_dirty (
      kind   INTEGER NOT NULL,
      row_id INTEGER NOT NULL,
      PRIMARY KEY (kind, row_id)
    ) WITHOUT ROWID;
    CREATE VIRTUAL TABLE IF NOT EXISTS temp.originals_bi_fts USING fts5(tokens, tokenize='unicode61');
    CREATE VIRTUAL TABLE IF NOT EXISTS temp.facts_bi_fts USING fts5(tokens, tokenize='unicode61');
    INSERT INTO temp.originals_bi_fts(originals_bi_fts, rank) VALUES('secure-delete', 1);
    INSERT INTO temp.facts_bi_fts(facts_bi_fts, rank) VALUES('secure-delete', 1);
  `;
}

function buildUdfTriggersSql(fnName: string): string {
  return `
    CREATE TEMP TRIGGER IF NOT EXISTS originals_bi_ai AFTER INSERT ON main.originals BEGIN
      INSERT OR REPLACE INTO originals_bi_fts(rowid, tokens)
        SELECT new.rowid, ${fnName}(new.title, new.actor_name, new.raw_text)
        WHERE new.active = 1 AND new.external_object <> '' AND new.origin_class <> 'system';
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS originals_bi_au AFTER UPDATE OF title, actor_name, raw_text, active, external_object, origin_class ON main.originals BEGIN
      DELETE FROM originals_bi_fts WHERE rowid = old.rowid;
      DELETE FROM lite_bi_dirty WHERE kind = 0 AND row_id = old.rowid;
      DELETE FROM lite_bi_dirty WHERE kind = 0 AND row_id = new.rowid;
      INSERT OR REPLACE INTO originals_bi_fts(rowid, tokens)
        SELECT new.rowid, ${fnName}(new.title, new.actor_name, new.raw_text)
        WHERE new.active = 1 AND new.external_object <> '' AND new.origin_class <> 'system';
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS originals_bi_ad AFTER DELETE ON main.originals BEGIN
      DELETE FROM originals_bi_fts WHERE rowid = old.rowid;
      DELETE FROM lite_bi_dirty WHERE kind = 0 AND row_id = old.rowid;
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS facts_bi_ai AFTER INSERT ON main.narrative_facts BEGIN
      INSERT OR REPLACE INTO facts_bi_fts(rowid, tokens)
        VALUES (new.rowid, ${fnName}(new.topic_key, new.tags_text, new.narrative));
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS facts_bi_au AFTER UPDATE OF topic_key, tags_text, narrative ON main.narrative_facts BEGIN
      DELETE FROM facts_bi_fts WHERE rowid = old.rowid;
      DELETE FROM lite_bi_dirty WHERE kind = 1 AND row_id = old.rowid;
      DELETE FROM lite_bi_dirty WHERE kind = 1 AND row_id = new.rowid;
      INSERT OR REPLACE INTO facts_bi_fts(rowid, tokens)
        VALUES (new.rowid, ${fnName}(new.topic_key, new.tags_text, new.narrative));
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS facts_bi_ad AFTER DELETE ON main.narrative_facts BEGIN
      DELETE FROM facts_bi_fts WHERE rowid = old.rowid;
      DELETE FROM lite_bi_dirty WHERE kind = 1 AND row_id = old.rowid;
    END;
  `;
}

function buildSeedDirtyRowsSql(): string {
  return `
    DELETE FROM temp.originals_bi_fts;
    DELETE FROM temp.facts_bi_fts;
    DELETE FROM temp.lite_bi_dirty;
    INSERT INTO temp.lite_bi_dirty(kind, row_id)
      SELECT 0, rowid FROM main.originals WHERE active = 1 AND external_object <> '' AND origin_class <> 'system';
    INSERT INTO temp.lite_bi_dirty(kind, row_id)
      SELECT 1, rowid FROM main.narrative_facts;
  `;
}

/**
 * Initialize connection-local temporary 2-char short-token FTS5 tables.
 *
 * Dual-path cross-runtime adaptation:
 * - When `driver.supportsScalarFunctions === true`: registers `${namespace}_short_tokens`
 *   and installs O(1) `TEMP TRIGGER`s preserving the `new.active = 0` fast-path.
 * - When `driver.supportsScalarFunctions === false` (e.g. `bun:sqlite` / WASM): creates
 *   `temp.originals_bi_fts` and `temp.facts_bi_fts` WITHOUT SQL UDF triggers, relying on
 *   application-layer write hooks (`syncOriginalShortTokens`, `syncFactShortTokens`,
 *   `deleteShortTokens`) and app-layer `ensureShortFts` backfill.
 */
export function prepareShortFts(driver: SyncSqliteDriver, options?: ShortFtsOptions): boolean {
  try {
    const state = getOrCreateState(driver, options);
    const versionRow = driver.prepare("PRAGMA main.data_version").get<{ data_version?: number }>();
    const version = Number(versionRow?.data_version);
    const versionText = String(version);
    const nested = driver.isTransaction;

    if (!nested && state.committedVersion === version && state.committedFunctionName === state.functionName) {
      return true;
    }

    // Check transactional temp.lite_bi_meta so ROLLBACK atomically invalidates stale nested rebuilds.
    const meta = readTempMetaState(driver);
    if (
      meta &&
      meta.dataVersion === versionText &&
      meta.functionName === state.functionName &&
      hasTempShortTables(driver)
    ) {
      if (!nested) {
        state.committedVersion = version;
        state.committedFunctionName = state.functionName;
      }
      return true;
    }

    const useUdf = driver.supportsScalarFunctions && typeof driver.function === "function";
    if (useUdf && !state.registeredUdfNames.has(state.functionName)) {
      driver.function!(state.functionName, { deterministic: true, directOnly: true }, (title, actor, body) =>
        extractShortTokens([String(title ?? ""), String(actor ?? ""), String(body ?? "")])
      );
      state.registeredUdfNames.add(state.functionName);
    }

    driver.exec("SAVEPOINT lite_bi_setup");
    try {
      driver.exec(buildDropTempObjectsSql());
      driver.exec(buildTempBaseTablesSql());
      if (useUdf) {
        driver.exec(buildUdfTriggersSql(state.functionName));
      }
      driver.exec(buildSeedDirtyRowsSql());
      driver
        .prepare(
          "INSERT OR REPLACE INTO temp.lite_bi_meta(key, value) VALUES ('data_version', ?), ('function_name', ?)"
        )
        .run(versionText, state.functionName);
      driver.exec("RELEASE lite_bi_setup");
      if (!nested) {
        state.committedVersion = version;
        state.committedFunctionName = state.functionName;
      } else {
        state.committedVersion = undefined;
        state.committedFunctionName = undefined;
      }
    } catch (err) {
      driver.exec("ROLLBACK TO lite_bi_setup; RELEASE lite_bi_setup");
      throw err;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Lazily tokenize pre-existing dirty rows for requested 2-character query terms.
 * Runs via SQL UDF on UDF-capable drivers or via application-layer tokenization on Bun/WASM.
 */
export function ensureShortFts(
  driver: SyncSqliteDriver,
  terms: readonly string[],
  options?: ShortFtsOptions
): boolean {
  if (!prepareShortFts(driver, options)) return false;
  try {
    if (!driver.prepare("SELECT 1 FROM temp.lite_bi_dirty LIMIT 1").get()) return true;
    const state = getOrCreateState(driver, options);
    const useUdf = driver.supportsScalarFunctions && typeof driver.function === "function";

    const covered = driver.prepare("SELECT 1 FROM temp.lite_bi_covered WHERE token=?");
    const tokens = [...new Set(terms.map(twoCharQueryToken))].filter(
      (t): t is string => Boolean(t) && !covered.get(t)
    );
    if (!tokens.length) return true;

    driver.exec("SAVEPOINT lite_bi_sync");
    try {
      for (const token of tokens) {
        const ascii = /^[a-z0-9]{2}$/.test(token);
        for (const kind of [0, 1] as const) {
          const src = kind === 1 ? "narrative_facts" : "originals";
          const dst = kind === 1 ? "facts_bi_fts" : "originals_bi_fts";
          const fields =
            kind === 1
              ? (["topic_key", "tags_text", "narrative"] as const)
              : (["title", "actor_name", "raw_text"] as const);
          const values = fields.map((f) => "r." + f);
          const match = values.map((v) => "instr(" + (ascii ? "lower(" + v + ")" : v) + ",?)>0").join(" OR ");
          const activeFilter =
            kind === 1 ? "" : "AND r.active=1 AND r.external_object<>'' AND r.origin_class<>'system'";

          if (useUdf) {
            driver
              .prepare(
                `INSERT OR REPLACE INTO temp.${dst}(rowid,tokens)
                 SELECT r.rowid,${state.functionName}(${values.join(",")})
                 FROM temp.lite_bi_dirty d CROSS JOIN main.${src} r ON r.rowid=d.row_id
                 WHERE d.kind=? AND (${match}) ${activeFilter}`
              )
              .run(kind, token, token, token);
            driver
              .prepare(
                `DELETE FROM temp.lite_bi_dirty WHERE kind=? AND row_id IN (SELECT rowid FROM temp.${dst})`
              )
              .run(kind);
          } else {
            const candidates = driver
              .prepare(
                `SELECT r.rowid AS rowid, ${fields[0]} AS f0, ${fields[1]} AS f1, ${fields[2]} AS f2
                 FROM temp.lite_bi_dirty d CROSS JOIN main.${src} r ON r.rowid=d.row_id
                 WHERE d.kind=? AND (${match}) ${activeFilter}`
              )
              .all<{ rowid: number | bigint; f0: string | null; f1: string | null; f2: string | null }>(
                kind,
                token,
                token,
                token
              );
            if (candidates.length > 0) {
              const insertStmt = driver.prepare(
                `INSERT OR REPLACE INTO temp.${dst}(rowid, tokens) VALUES (?, ?)`
              );
              const clearDirtyStmt = driver.prepare(
                "DELETE FROM temp.lite_bi_dirty WHERE kind=? AND row_id=?"
              );
              for (const row of candidates) {
                const shortTokens = extractShortTokens([row.f0 ?? "", row.f1 ?? "", row.f2 ?? ""]);
                insertStmt.run(row.rowid, shortTokens);
                clearDirtyStmt.run(kind, row.rowid);
              }
            }
          }
        }
        driver.prepare("INSERT INTO temp.lite_bi_covered VALUES(?)").run(token);
      }
      driver.exec("RELEASE lite_bi_sync");
    } catch (err) {
      driver.exec("ROLLBACK TO lite_bi_sync; RELEASE lite_bi_sync");
      throw err;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Application-layer write hook for `originals` inserts/updates/retirements on drivers
 * where `supportsScalarFunctions === false`. No-op on UDF-trigger drivers where SQLite
 * triggers already keep `temp.originals_bi_fts` synchronized.
 *
 * Preserves the O(1) `active = 0` retirement fast-path without wiping `temp.lite_bi_covered`.
 */
export function syncOriginalShortTokens(
  driver: SyncSqliteDriver,
  row: OriginalShortTokenRow,
  options?: ShortFtsOptions
): boolean {
  if (driver.supportsScalarFunctions && typeof driver.function === "function") {
    return true;
  }
  if (!prepareShortFts(driver, options)) return false;

  let rowid = row.rowid;
  let title = row.title;
  let actorName = row.actor_name;
  let rawText = row.raw_text;
  let active = row.active;
  let externalObject = row.external_object;
  let originClass = row.origin_class;

  const explicitInactive = active !== undefined && active !== null && Number(active) === 0;
  const needsLookup =
    rowid === undefined ||
    (!explicitInactive &&
      (active === undefined ||
        title === undefined ||
        actorName === undefined ||
        rawText === undefined ||
        externalObject === undefined ||
        originClass === undefined));

  if (needsLookup) {
    const dbRow =
      rowid !== undefined
        ? driver
            .prepare(
              "SELECT rowid, title, actor_name, raw_text, active, external_object, origin_class FROM main.originals WHERE rowid=?"
            )
            .get<Required<OriginalShortTokenRow>>(rowid)
        : row.original_id
          ? driver
              .prepare(
                "SELECT rowid, title, actor_name, raw_text, active, external_object, origin_class FROM main.originals WHERE original_id=?"
              )
              .get<Required<OriginalShortTokenRow>>(row.original_id)
          : undefined;
    if (!dbRow) {
      if (rowid !== undefined) {
        deleteShortTokens(driver, 0, rowid);
      }
      return true;
    }
    rowid = dbRow.rowid;
    title ??= dbRow.title;
    actorName ??= dbRow.actor_name;
    rawText ??= dbRow.raw_text;
    active ??= dbRow.active;
    externalObject ??= dbRow.external_object;
    originClass ??= dbRow.origin_class;
  }

  if (rowid === undefined) return false;

  driver.prepare("DELETE FROM temp.originals_bi_fts WHERE rowid=?").run(rowid);
  driver.prepare("DELETE FROM temp.lite_bi_dirty WHERE kind=0 AND row_id=?").run(rowid);

  // O(1) active=0 / system / cleared retirement fast-path: never tokenize retired rows, never wipe lite_bi_covered.
  if (
    !isOriginalEligibleForShortFts({
      active,
      external_object: externalObject,
      origin_class: originClass,
    })
  ) {
    return true;
  }

  const tokens = extractShortTokens([title ?? "", actorName ?? "", rawText ?? ""]);
  driver
    .prepare("INSERT OR REPLACE INTO temp.originals_bi_fts(rowid, tokens) VALUES (?, ?)")
    .run(rowid, tokens);
  return true;
}

/**
 * Application-layer write hook for `narrative_facts` inserts/updates on drivers
 * where `supportsScalarFunctions === false`. No-op on UDF-trigger drivers.
 */
export function syncFactShortTokens(
  driver: SyncSqliteDriver,
  row: FactShortTokenRow,
  options?: ShortFtsOptions
): boolean {
  if (driver.supportsScalarFunctions && typeof driver.function === "function") {
    return true;
  }
  if (!prepareShortFts(driver, options)) return false;

  let rowid = row.rowid;
  let topicKey = row.topic_key;
  let tagsText = row.tags_text;
  let narrative = row.narrative;

  const needsLookup =
    rowid === undefined || topicKey === undefined || tagsText === undefined || narrative === undefined;

  if (needsLookup) {
    const dbRow =
      rowid !== undefined
        ? driver
            .prepare("SELECT rowid, topic_key, tags_text, narrative FROM main.narrative_facts WHERE rowid=?")
            .get<Required<FactShortTokenRow>>(rowid)
        : row.fact_id
          ? driver
              .prepare(
                "SELECT rowid, topic_key, tags_text, narrative FROM main.narrative_facts WHERE fact_id=?"
              )
              .get<Required<FactShortTokenRow>>(row.fact_id)
          : undefined;
    if (!dbRow) {
      if (rowid !== undefined) {
        deleteShortTokens(driver, 1, rowid);
      }
      return true;
    }
    rowid = dbRow.rowid;
    topicKey ??= dbRow.topic_key;
    tagsText ??= dbRow.tags_text;
    narrative ??= dbRow.narrative;
  }

  if (rowid === undefined) return false;

  driver.prepare("DELETE FROM temp.facts_bi_fts WHERE rowid=?").run(rowid);
  driver.prepare("DELETE FROM temp.lite_bi_dirty WHERE kind=1 AND row_id=?").run(rowid);

  const tokens = extractShortTokens([topicKey ?? "", tagsText ?? "", narrative ?? ""]);
  driver.prepare("INSERT OR REPLACE INTO temp.facts_bi_fts(rowid, tokens) VALUES (?, ?)").run(rowid, tokens);
  return true;
}

/**
 * Application-layer delete hook for removing a deleted row from short-token FTS5 and dirty queue
 * on drivers where `supportsScalarFunctions === false`. No-op on UDF-trigger drivers.
 */
export function deleteShortTokens(
  driver: SyncSqliteDriver,
  kind: ShortFtsKind,
  rowid: number | bigint
): boolean {
  if (driver.supportsScalarFunctions && typeof driver.function === "function") {
    return true;
  }
  if (!hasTempShortTables(driver)) return true;
  const kindCode = kind === "fact" || kind === 1 ? 1 : 0;
  const table = kindCode === 1 ? "facts_bi_fts" : "originals_bi_fts";
  driver.prepare(`DELETE FROM temp.${table} WHERE rowid=?`).run(rowid);
  driver.prepare("DELETE FROM temp.lite_bi_dirty WHERE kind=? AND row_id=?").run(kindCode, rowid);
  return true;
}
