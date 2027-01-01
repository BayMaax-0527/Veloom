import { createRequire } from "node:module";

export type SqlValue = null | number | bigint | string | Uint8Array;
export type SqlRow = Record<string, unknown>;

export interface SqlRunResult {
  changes: number | bigint;
  lastInsertRowid?: number | bigint;
}

export interface SqlScalarFunctionOptions {
  deterministic?: boolean;
  directOnly?: boolean;
  varargs?: boolean;
}

export type SqlScalarFunction = (...args: SqlValue[]) => SqlValue;

/**
 * Minimal 4-method prepared statement interface shared across Node, better-sqlite3, and Bun drivers.
 */
export interface SyncSqliteStatement {
  run(...params: SqlValue[]): SqlRunResult;
  get<T = SqlRow>(...params: SqlValue[]): T | undefined;
  all<T = SqlRow>(...params: SqlValue[]): T[];
  iterate<T = SqlRow>(...params: SqlValue[]): IterableIterator<T>;
}

/**
 * Minimal 10-member cross-runtime synchronous SQLite driver contract:
 * 6 driver members (`exec`, `prepare`, `function?`, `close`, `isOpen`, `isTransaction`)
 * plus 4 statement methods (`run`, `get`, `all`, `iterate`), augmented by the
 * `supportsScalarFunctions` capability bit for adaptive UDF vs app-layer indexing.
 */
export interface SyncSqliteDriver {
  exec(sql: string): void;
  prepare(sql: string): SyncSqliteStatement;
  function?: {
    (name: string, options: SqlScalarFunctionOptions, fn: SqlScalarFunction): void;
    (name: string, fn: SqlScalarFunction): void;
    (name: string, optionsOrFn: SqlScalarFunctionOptions | SqlScalarFunction, fn?: SqlScalarFunction): void;
  };
  close(): void;
  readonly isOpen: boolean;
  readonly isTransaction: boolean;
  readonly supportsScalarFunctions: boolean;
  readonly runtime?: "node:sqlite" | "better-sqlite3" | "bun:sqlite" | "custom";
}

/**
 * Host-injected file disposal port so core libraries never invoke permanent delete primitives directly.
 */
export interface FileDisposalPort {
  dispose(path: string): Promise<void>;
}

export type OriginalMutationEvent = "insert" | "update" | "retire" | "delete";

/**
 * Pluggable storage extension port allowing host runtimes (e.g., proactive engines or desktop hosts)
 * to register extra tables, backup/restore hooks, and mutation observers without coupling core memory.
 */
export interface StorageExtensionPort {
  id: string;
  initSchema(db: SyncSqliteDriver): void;
  snapshotTables?(db: SyncSqliteDriver): Record<string, unknown[]>;
  restoreTables?(
    db: SyncSqliteDriver,
    tables: Record<string, unknown[]>,
    options?: { merging?: boolean }
  ): void;
  onOriginalMutated?(
    db: SyncSqliteDriver,
    originalId: string,
    event: OriginalMutationEvent,
    now: number
  ): void;
  onFactsInvalidated?(
    db: SyncSqliteDriver,
    factIds: string[],
    originalIds: string[],
    now: number,
    replacement?: string
  ): void;
  onOriginalsCleared?(db: SyncSqliteDriver, originalIds: string[], factIds: string[], now: number): void;
  getProtectedOriginalIds?(db: SyncSqliteDriver): string[];
}

export interface NodeSqliteOpenOptions {
  open?: boolean;
  readOnly?: boolean;
  enableForeignKeyConstraints?: boolean;
  enableDoubleQuotedStringLiterals?: boolean;
  timeout?: number;
}

export interface NodeStatementSyncLike {
  run(...params: SqlValue[]): { changes: number | bigint; lastInsertRowid?: number | bigint };
  get(...params: SqlValue[]): unknown;
  all(...params: SqlValue[]): unknown[];
  iterate(...params: SqlValue[]): IterableIterator<unknown>;
}

export interface NodeDatabaseSyncLike {
  exec(sql: string): void;
  prepare(sql: string): NodeStatementSyncLike;
  function?: (
    name: string,
    optionsOrFn: SqlScalarFunctionOptions | SqlScalarFunction,
    fn?: SqlScalarFunction
  ) => void;
  close(): void;
  readonly isOpen?: boolean;
  readonly isTransaction?: boolean;
}

export interface BetterSqlite3StatementLike {
  run(...params: SqlValue[]): { changes: number | bigint; lastInsertRowid?: number | bigint };
  get(...params: SqlValue[]): unknown;
  all(...params: SqlValue[]): unknown[];
  iterate(...params: SqlValue[]): IterableIterator<unknown>;
}

export interface BetterSqlite3DatabaseLike {
  exec(sql: string): unknown;
  prepare(sql: string): BetterSqlite3StatementLike;
  function?: (
    name: string,
    optionsOrFn: SqlScalarFunctionOptions | SqlScalarFunction,
    fn?: SqlScalarFunction
  ) => unknown;
  close(): unknown;
  readonly open: boolean;
  readonly inTransaction: boolean;
}

export interface BunSqliteStatementLike {
  run(...params: SqlValue[]): { changes?: number | bigint; lastInsertRowid?: number | bigint } | undefined;
  get(...params: SqlValue[]): unknown;
  all(...params: SqlValue[]): unknown[];
  iterate?: (...params: SqlValue[]) => IterableIterator<unknown>;
}

export interface BunSqliteDatabaseLike {
  exec?(sql: string): unknown;
  run?(sql: string, ...params: SqlValue[]): unknown;
  prepare?(sql: string): BunSqliteStatementLike;
  query?(sql: string): BunSqliteStatementLike;
  close(throwOnError?: boolean): void;
  readonly closed?: boolean;
  readonly inTransaction?: boolean;
}

interface NodeSqliteModuleLike {
  DatabaseSync: new (path: string, options?: NodeSqliteOpenOptions) => NodeDatabaseSyncLike;
}

function loadNodeSqliteModule(): NodeSqliteModuleLike {
  const requireFn = createRequire(import.meta.url);
  return requireFn("node:sqlite") as NodeSqliteModuleLike;
}

function tokenizeSqlStatements(sql: string): string[][] {
  const statements: string[][] = [];
  let current: string[] = [];
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i]!;
    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f") {
      i++;
      continue;
    }
    // Line comment -- ...
    if (ch === "-" && i + 1 < n && sql[i + 1] === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    // Block comment /* ... */
    if (ch === "/" && i + 1 < n && sql[i + 1] === "*") {
      i += 2;
      while (i + 1 < n && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i = i + 1 < n ? i + 2 : n;
      continue;
    }
    // Single-quoted string literal, double-quoted or backticked identifier
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      while (i < n) {
        if (sql[i] === quote) {
          if (i + 1 < n && sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    // Bracketed identifier [...]
    if (ch === "[") {
      i++;
      while (i < n && sql[i] !== "]") i++;
      if (i < n) i++;
      continue;
    }
    // Statement delimiter
    if (ch === ";") {
      if (current.length > 0) {
        statements.push(current);
        current = [];
      }
      i++;
      continue;
    }
    // Identifier / keyword
    const code = ch.charCodeAt(0);
    const isWordStart = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
    if (isWordStart) {
      const start = i;
      i++;
      while (i < n) {
        const c = sql.charCodeAt(i);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95) {
          i++;
        } else {
          break;
        }
      }
      current.push(sql.slice(start, i).toUpperCase());
      continue;
    }
    i++;
  }

  if (current.length > 0) {
    statements.push(current);
  }
  return statements;
}

function isCreateTriggerHeader(tokens: readonly string[]): boolean {
  if (tokens[0] !== "CREATE") return false;
  if (tokens[1] === "TRIGGER") return true;
  return (tokens[1] === "TEMP" || tokens[1] === "TEMPORARY") && tokens[2] === "TRIGGER";
}

function updateTrackedTransactionState(current: boolean, sql: string): boolean {
  let inTx = current;
  let insideTriggerBlock = false;

  for (const tokens of tokenizeSqlStatements(sql)) {
    const first = tokens[0];
    if (!first) continue;

    if (insideTriggerBlock) {
      if (tokens.length === 1 && first === "END") {
        insideTriggerBlock = false;
      }
      continue;
    }

    if (isCreateTriggerHeader(tokens)) {
      if (tokens.includes("BEGIN")) {
        insideTriggerBlock = true;
      }
      continue;
    }

    if (first === "BEGIN") {
      inTx = true;
    } else if (
      first === "COMMIT" ||
      (first === "END" && (tokens.length === 1 || tokens[1] === "TRANSACTION"))
    ) {
      inTx = false;
    } else if (first === "ROLLBACK") {
      const isSavepointRollback = tokens[1] === "TO" || (tokens[1] === "TRANSACTION" && tokens[2] === "TO");
      if (!isSavepointRollback) {
        inTx = false;
      }
    }
  }

  return inTx;
}

function wrapStatement(stmt: {
  run(...params: SqlValue[]): { changes?: number | bigint; lastInsertRowid?: number | bigint } | undefined;
  get(...params: SqlValue[]): unknown;
  all(...params: SqlValue[]): unknown[];
  iterate?: (...params: SqlValue[]) => IterableIterator<unknown>;
}): SyncSqliteStatement {
  return {
    run(...params: SqlValue[]): SqlRunResult {
      const res = stmt.run(...params);
      return {
        changes: res?.changes ?? 0,
        ...(res?.lastInsertRowid !== undefined ? { lastInsertRowid: res.lastInsertRowid } : {}),
      };
    },
    get<T = SqlRow>(...params: SqlValue[]): T | undefined {
      const row = stmt.get(...params);
      return row === null || row === undefined ? undefined : (row as T);
    },
    all<T = SqlRow>(...params: SqlValue[]): T[] {
      return stmt.all(...params) as T[];
    },
    iterate<T = SqlRow>(...params: SqlValue[]): IterableIterator<T> {
      if (typeof stmt.iterate === "function") {
        return stmt.iterate(...params) as IterableIterator<T>;
      }
      const rows = stmt.all(...params) as T[];
      return (function* iterateRows(): IterableIterator<T> {
        for (const row of rows) {
          yield row;
        }
      })();
    },
  };
}

function normalizeScalarArgs(
  optionsOrFn: SqlScalarFunctionOptions | SqlScalarFunction,
  maybeFn?: SqlScalarFunction
): { options: SqlScalarFunctionOptions; fn: SqlScalarFunction } {
  if (typeof optionsOrFn === "function") {
    return { options: {}, fn: optionsOrFn };
  }
  if (typeof maybeFn !== "function") {
    throw new TypeError("SQL scalar function callback must be a function");
  }
  return { options: optionsOrFn, fn: maybeFn };
}

/**
 * Create a `SyncSqliteDriver` backed by Node.js built-in `node:sqlite` (`DatabaseSync` >= 22.13 / 24).
 */
export function createNodeSqliteDriver(
  dbPathOrInstance: string | NodeDatabaseSyncLike,
  options?: NodeSqliteOpenOptions
): SyncSqliteDriver {
  const db: NodeDatabaseSyncLike =
    typeof dbPathOrInstance === "string"
      ? options
        ? new (loadNodeSqliteModule().DatabaseSync)(dbPathOrInstance, options)
        : new (loadNodeSqliteModule().DatabaseSync)(dbPathOrInstance)
      : dbPathOrInstance;

  let closed = false;
  let trackedTx = false;
  const hasScalarFn = typeof db.function === "function";

  const driver: SyncSqliteDriver = {
    runtime: "node:sqlite",
    supportsScalarFunctions: hasScalarFn,
    get isOpen(): boolean {
      return typeof db.isOpen === "boolean" ? db.isOpen : !closed;
    },
    get isTransaction(): boolean {
      return typeof db.isTransaction === "boolean" ? db.isTransaction : trackedTx;
    },
    exec(sql: string): void {
      db.exec(sql);
      if (typeof db.isTransaction !== "boolean") {
        trackedTx = updateTrackedTransactionState(trackedTx, sql);
      }
    },
    prepare(sql: string): SyncSqliteStatement {
      return wrapStatement(db.prepare(sql));
    },
    close(): void {
      if (!closed) {
        closed = true;
        trackedTx = false;
        db.close();
      }
    },
  };

  if (hasScalarFn && db.function) {
    const registerFn = db.function.bind(db);
    driver.function = (
      name: string,
      optionsOrFn: SqlScalarFunctionOptions | SqlScalarFunction,
      maybeFn?: SqlScalarFunction
    ): void => {
      const { options: fnOpts, fn } = normalizeScalarArgs(optionsOrFn, maybeFn);
      registerFn(name, fnOpts, fn);
    };
  }

  return driver;
}

/**
 * Create a `SyncSqliteDriver` backed by `better-sqlite3` (Node 20 LTS compatible).
 */
export function createBetterSqlite3Driver(dbInstance: BetterSqlite3DatabaseLike): SyncSqliteDriver {
  const hasScalarFn = typeof dbInstance.function === "function";

  const driver: SyncSqliteDriver = {
    runtime: "better-sqlite3",
    supportsScalarFunctions: hasScalarFn,
    get isOpen(): boolean {
      return Boolean(dbInstance.open);
    },
    get isTransaction(): boolean {
      return Boolean(dbInstance.inTransaction);
    },
    exec(sql: string): void {
      dbInstance.exec(sql);
    },
    prepare(sql: string): SyncSqliteStatement {
      return wrapStatement(dbInstance.prepare(sql));
    },
    close(): void {
      if (dbInstance.open) {
        dbInstance.close();
      }
    },
  };

  if (hasScalarFn && dbInstance.function) {
    const registerFn = dbInstance.function.bind(dbInstance);
    driver.function = (
      name: string,
      optionsOrFn: SqlScalarFunctionOptions | SqlScalarFunction,
      maybeFn?: SqlScalarFunction
    ): void => {
      const { options: fnOpts, fn } = normalizeScalarArgs(optionsOrFn, maybeFn);
      registerFn(name, fnOpts, fn);
    };
  }

  return driver;
}

/**
 * Create a `SyncSqliteDriver` backed by `bun:sqlite` (or WASM SQLite without custom scalar UDFs).
 * Sets `supportsScalarFunctions = false` cleanly so short-token indexing switches to app-layer hooks.
 */
export function createBunSqliteDriver(dbInstance: BunSqliteDatabaseLike): SyncSqliteDriver {
  let closed = false;
  let trackedTx = false;

  const execRaw = (sql: string): void => {
    if (typeof dbInstance.exec === "function") {
      dbInstance.exec(sql);
    } else if (typeof dbInstance.run === "function") {
      dbInstance.run(sql);
    } else {
      throw new TypeError("bun:sqlite database instance must provide exec() or run()");
    }
  };

  const prepareRaw = (sql: string): BunSqliteStatementLike => {
    if (typeof dbInstance.prepare === "function") {
      return dbInstance.prepare(sql);
    }
    if (typeof dbInstance.query === "function") {
      return dbInstance.query(sql);
    }
    throw new TypeError("bun:sqlite database instance must provide prepare() or query()");
  };

  return {
    runtime: "bun:sqlite",
    supportsScalarFunctions: false,
    get isOpen(): boolean {
      return typeof dbInstance.closed === "boolean" ? !dbInstance.closed : !closed;
    },
    get isTransaction(): boolean {
      return typeof dbInstance.inTransaction === "boolean" ? dbInstance.inTransaction : trackedTx;
    },
    exec(sql: string): void {
      execRaw(sql);
      if (typeof dbInstance.inTransaction !== "boolean") {
        trackedTx = updateTrackedTransactionState(trackedTx, sql);
      }
    },
    prepare(sql: string): SyncSqliteStatement {
      return wrapStatement(prepareRaw(sql));
    },
    close(): void {
      if (!closed) {
        closed = true;
        trackedTx = false;
        dbInstance.close();
      }
    },
  };
}

export function isSyncSqliteDriver(
  driverOrDb: SyncSqliteDriver | NodeDatabaseSyncLike
): driverOrDb is SyncSqliteDriver {
  return "supportsScalarFunctions" in driverOrDb && typeof driverOrDb.supportsScalarFunctions === "boolean";
}

/**
 * Pass through an existing `SyncSqliteDriver` or wrap a raw `node:sqlite` `DatabaseSync` instance.
 */
export function ensureSyncSqliteDriver(
  driverOrDb: SyncSqliteDriver | NodeDatabaseSyncLike
): SyncSqliteDriver {
  if (isSyncSqliteDriver(driverOrDb)) {
    return driverOrDb;
  }
  return createNodeSqliteDriver(driverOrDb);
}
