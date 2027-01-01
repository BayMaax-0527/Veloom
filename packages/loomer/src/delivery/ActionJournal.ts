import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_LOCALE, type LocaleCode } from "../ldce/LocalePolicies.js";
import { check, date, hash, iso, requireItem } from "../ldce/Primitives.js";
import type { Namespace } from "../storage/MemoryPrimitives.js";
import {
  createNodeSqliteDriver,
  type FileDisposalPort,
  type SyncSqliteDriver,
} from "../storage/SyncSqliteDriver.js";
import { ActionMandates } from "./ActionMandates.js";
import { deliveryKeys } from "./DeliveryGuards.js";
import {
  checkWindow,
  type DeliveryAuthorization,
  type DeliveryCommand,
  type DeliveryMaterial,
  type DeliveryReceipt,
  type DeliveryResult,
  type DeliverySelection,
  type DeliverySqliteInput,
  type DeliveryStatus,
  ensureDeliverySqliteDriver,
  receiptCutoff,
  ticketId,
  timeWindow,
  type Verification,
} from "./DeliveryPrimitives.js";

// Deliberately separate from memory history tables. Restoring, editing, or deleting a
// record must never restore an approval, erase the replay fence, or resend an unknown action.
type Entry = Omit<DeliveryReceipt, "detail"> & {
  nonce?: string;
  submitted?: boolean;
  seal: string;
  action: string;
  destination: string;
  source: string;
  sources: string[];
  output: string;
  route: string;
  plugin?: boolean;
  calendar?: boolean;
  calendarIdentifier?: string;
  calendarEventId?: string;
  calendarTimezone?: string;
  calendarRange?: { startIso: string; endIso: string };
  namespace?: Namespace;
};

export type MaterialResolver = (item: DeliverySelection) => DeliveryMaterial;
export type ActionJournalResult = DeliveryResult & { applied?: boolean };

export interface ActionJournalOptions {
  history?: DeliverySqliteInput;
  now?: () => number;
  disposal?: FileDisposalPort;
  locale?: LocaleCode;
  /** SQLite file name created inside a directory path (default: `"actions.sqlite"`). */
  filename?: string;
}

const active = (entry: Entry) => entry.status === "authorized" || entry.status === "attempting";

const JOURNAL_TEXT: Record<
  LocaleCode,
  {
    unsafeDir: string;
    unsafeFile: string;
    duplicate: string;
    invalidGuards: string;
    checkOrigin: string;
    authExpired: string;
    fileLocatorMissing: string;
    pendingSubjectMissing: string;
    materialOrRouteChanged: string;
    tooManyPending: string;
    invalidRecord: string;
    recordNotFound: string;
    recordExpired: string;
    permitInvalid: string;
    receiptMismatch: string;
    calendarVerified: string;
    calendarAccepted: string;
    pluginAccepted: string;
    mandateInterrupted: string;
    detail: Record<DeliveryStatus, string>;
  }
> = {
  en: {
    unsafeDir: "Delivery journal directory is unsafe",
    unsafeFile: "Delivery journal file cannot be opened safely",
    duplicate:
      "This action is already authorized or submitted; check the existing receipt to avoid duplicate execution.",
    invalidGuards: "Invalid delivery replay guard data",
    checkOrigin: "Verify this action directly at the destination.",
    authExpired: "Original source authorization is no longer valid",
    fileLocatorMissing: "Unable to resolve original file location for verification.",
    pendingSubjectMissing: "Cannot verify pending subject or condition",
    materialOrRouteChanged: "Reviewed material or execution target has changed",
    tooManyPending: "Review existing pending scheduled deliveries before authorizing more",
    invalidRecord: "Invalid execution command",
    recordNotFound: "Execution receipt not found",
    recordExpired: "Execution record has expired",
    permitInvalid: "Delivery authorization nonce is invalid or expired",
    receiptMismatch: "Verification result does not match the reviewed artifact",
    calendarVerified: "Written to calendar and verified by read-back; no invitations were sent.",
    calendarAccepted: "Submitted calendar write; read-back verification pending and will not auto-retry.",
    pluginAccepted:
      "Plugin response received without independent delivery read-back; check destination manually.",
    mandateInterrupted: "Interrupted before submission. Future runs must re-verify against active mandate.",
    detail: {
      authorized: "Scheduled; content and target will be re-verified before execution.",
      attempting: "Execution in progress; do not repeat.",
      verified: "Verified that the delivered output matches the authorized material.",
      accepted: "Accepted by transport service; independent read-back verification pending.",
      revoked: "Revoked before submission.",
      expired: "Scheduled authorization window expired.",
      unknown: "Outcome unknown; check destination directly. Will not auto-retry.",
      changed: "Evidence, content, permissions, or target changed; please review again.",
      rejected: "Rejected; will not auto-retry.",
    },
  },
  "zh-CN": {
    unsafeDir: "交付记录目录不安全",
    unsafeFile: "交付记录无法安全打开",
    duplicate: "该动作已签发或已提交，请核对原回执，不能重复执行。",
    invalidGuards: "执行防重数据无效",
    checkOrigin: "请在原位置核对该动作。",
    authExpired: "原授权已失效",
    fileLocatorMissing: "无法核对文件原位置。",
    pendingSubjectMissing: "无法核实等待对象或条件",
    materialOrRouteChanged: "预览内容或执行目标已变化",
    tooManyPending: "请先核对未执行的预约",
    invalidRecord: "无效的执行记录",
    recordNotFound: "未找到执行记录",
    recordExpired: "执行记录已过期",
    permitInvalid: "授权已失效",
    receiptMismatch: "回执与已审版本不符",
    calendarVerified: "已写入系统日历并通过回读核实一致，未发送任何参会邀请。",
    calendarAccepted: "已提交写入系统日历，尚未完成回读核对，不会自动重试。",
    pluginAccepted: "已取得插件响应，未核实最终送达。请在目标平台核对，不会自动重发。",
    mandateInterrupted: "本次在提交前中断。后续执行须按有效委托重新核验。",
    detail: {
      authorized: "已预约，执行前会再次核对内容与目标。",
      attempting: "正在执行，请勿重复操作。",
      verified: "已核实成品与签发内容一致。",
      accepted: "发信服务已受理，尚未核对已发送邮件。",
      revoked: "已在提交前撤销。",
      expired: "预约的授权已到期。",
      unknown: "结果未知，请在原位置核对，不会自动重试。",
      changed: "依据、内容、权限或目标已变更，请重新审阅。",
      rejected: "未获接受，不会自动重试。",
    },
  },
};

function publicEntry(e: Entry, locale: LocaleCode, statusOverride?: DeliveryStatus): DeliveryReceipt {
  const msgs = JOURNAL_TEXT[locale];
  const { ticket, item, kind, notBefore, expiresAt, updatedAt, proof, namespace } = e;
  const status = statusOverride ?? e.status;
  return {
    ticket,
    item,
    kind,
    status,
    ...(namespace ? { namespace } : {}),
    notBefore,
    expiresAt,
    updatedAt,
    ...(proof ? { proof } : {}),
    ...(e.plugin && (status === "accepted" || status === "unknown") ? { readback: "manual" as const } : {}),
    detail:
      e.calendar && status === "verified"
        ? msgs.calendarVerified
        : e.calendar && status === "accepted"
          ? msgs.calendarAccepted
          : e.plugin && (status === "accepted" || status === "verified")
            ? msgs.pluginAccepted
            : status === "rejected" && !e.submitted && item.id.startsWith("mandate:")
              ? msgs.mandateInterrupted
              : msgs.detail[status],
  };
}

function isSqliteLike(value: unknown): value is DeliverySqliteInput {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    typeof (value as { exec?: unknown }).exec === "function" &&
    typeof (value as { prepare?: unknown }).prepare === "function"
  );
}

/**
 * Standalone SQLite safe action ledger (`actions.sqlite`) built on `SyncSqliteDriver`.
 * Enforces:
 * - CAS version sealing (`seal` + `route` checked across `authorize`, `prepare`, `claim`, `permit`)
 * - One-time `permit()` issuance (`nonce` + atomic `submitted = true`)
 * - Idempotent resend lock (`deliveryKeys` + durable `guard:` denial snapshots)
 * - Crash `unknown` suspension guard (in-flight `attempting` entries transition to `unknown` on restart and never auto-retry)
 * - Scheduled recall window (`notBefore` / `expiresAt` with pre-submission `revoke`)
 */
export class ActionJournal<TNamespace extends Namespace = Namespace> {
  private readonly db: SyncSqliteDriver;
  private readonly history?: SyncSqliteDriver;
  private readonly now: () => number;
  private readonly disposal?: FileDisposalPort;
  private readonly locale: LocaleCode;
  private readonly dbPath?: string;
  readonly mandates: ActionMandates<TNamespace>;

  constructor(
    directoryOrDriver: string | DeliverySqliteInput,
    historyOrOptions?: DeliverySqliteInput | ActionJournalOptions,
    now?: () => number
  ) {
    const opts: ActionJournalOptions = isSqliteLike(historyOrOptions)
      ? { history: historyOrOptions, now }
      : (historyOrOptions ?? {});
    this.history = opts.history ? ensureDeliverySqliteDriver(opts.history) : undefined;
    this.now = opts.now ?? now ?? Date.now;
    this.disposal = opts.disposal;
    this.locale = opts.locale ?? DEFAULT_LOCALE;
    const msgs = JOURNAL_TEXT[this.locale];

    if (typeof directoryOrDriver === "string") {
      if (directoryOrDriver === ":memory:") {
        this.db = createNodeSqliteDriver(":memory:");
      } else {
        mkdirSync(directoryOrDriver, { recursive: true, mode: 0o700 });
        const dbPath = join(directoryOrDriver, opts.filename ?? "actions.sqlite");
        check(lstatSync(directoryOrDriver).isDirectory(), msgs.unsafeDir);
        for (const suffix of ["", "-wal", "-shm", "-journal"]) {
          const st = lstatSync(dbPath + suffix, { throwIfNoEntry: false });
          check(!st || (st.isFile() && st.nlink === 1), msgs.unsafeFile);
        }
        this.dbPath = dbPath;
        this.db = createNodeSqliteDriver(dbPath);
      }
    } else {
      this.db = ensureDeliverySqliteDriver(directoryOrDriver);
    }

    try {
      if (this.dbPath && process.platform !== "win32") {
        try {
          chmodSync(this.dbPath, 0o600);
        } catch {
          // Non-fatal on filesystems without POSIX chmod support
        }
      }
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000;");
      this.db.exec(
        "CREATE TABLE IF NOT EXISTS actions(ticket TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data))) STRICT;" +
          "CREATE INDEX IF NOT EXISTS idx_approval ON actions(json_extract(data,'$.action'));" +
          "CREATE INDEX IF NOT EXISTS idx_destination ON actions(json_extract(data,'$.destination'));"
      );
      this.mandates = new ActionMandates<TNamespace>(this.db, { locale: this.locale });
      this.transaction(() => {
        for (const entry of this.pending()) {
          // A mandate cannot reuse a stale draft after restart. Only a durable
          // permit can have crossed the transport's submission boundary.
          if (entry.item.id.startsWith("mandate:") && !entry.submitted) this.set(entry, "revoked");
          else if (entry.status === "attempting") this.set(entry, "unknown");
        }
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  /**
   * Close the ledger and safely dispose of `actions.sqlite` (+ WAL/SHM/journal sidecars)
   * exclusively via the host-injected `FileDisposalPort`.
   */
  async disposeStorage(): Promise<void> {
    this.close();
    if (!this.dbPath || !this.disposal) return;
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const target = this.dbPath + suffix;
      if (existsSync(target)) {
        await this.disposal.dispose(target);
      }
    }
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private rows(sql: string, ...args: string[]): Entry[] {
    return this.db
      .prepare("SELECT data FROM actions " + sql)
      .all<{ data: unknown }>(...args)
      .map((r) => JSON.parse(String(r.data)) as Entry);
  }

  private pending(): Entry[] {
    return this.rows("WHERE json_extract(data,'$.status') IN ('authorized','attempting')");
  }

  private set(entry: Entry, status: DeliveryStatus): ActionJournalResult {
    const applied = status === "accepted" || (status === "verified" && entry.status !== "accepted");
    entry.status = status;
    entry.updatedAt = iso(this.now());
    if (status === "verified") entry.proof = hash("checked", entry.ticket, entry.output, entry.route);
    this.db
      .prepare(
        "INSERT INTO actions(ticket,data) VALUES(?,?) ON CONFLICT(ticket) DO UPDATE SET data=excluded.data"
      )
      .run(entry.ticket, JSON.stringify(entry));
    return { receipt: publicEntry(entry, this.locale), applied };
  }

  private current(e: Entry, material: MaterialResolver): DeliveryMaterial | undefined {
    if (!active(e) || e.submitted) return;
    if (this.now() >= date(e.expiresAt)) {
      this.set(e, "expired");
      return;
    }
    try {
      const m = material(e.item);
      if (this.now() >= date(e.updatedAt) && m.seal === e.seal && m.action === e.action) return m;
    } catch {
      // Revocation, removal, and supersession invalidate only the affected approval.
    }
    this.set(e, "changed");
  }

  /** Backup carries irreversible replay-denial digests only; never usable to restore a permit. */
  guards(): string[] {
    const result = new Set<string>();
    for (const entry of this.rows(
      "WHERE json_extract(data,'$.submitted')=1 OR json_extract(data,'$.status') IN ('attempting','unknown','accepted','verified')"
    )) {
      const [actionGuard, copyGuard] = deliveryKeys(
        entry.action,
        hash(entry.output, entry.destination),
        this.locale
      );
      result.add(actionGuard);
      // Standing mail mandates allow identical template copy across distinct explicit windows;
      // only the occurrence-specific action guard is exported so restore never blocks future runs.
      const isMandateMail = Boolean(
        entry.item?.id?.startsWith("mandate:") && !entry.calendar && !entry.plugin
      );
      if (!isMandateMail) {
        result.add(copyGuard);
      }
    }
    for (const row of this.db
      .prepare("SELECT ticket FROM actions WHERE ticket GLOB 'guard:*'")
      .iterate<{ ticket: unknown }>()) {
      result.add(String(row.ticket).slice(6));
    }
    return [...result].sort();
  }

  private resolveEntryNamespace(e: Entry): Namespace | undefined {
    if (e.namespace) return e.namespace;
    if (this.history && e.source) {
      try {
        const row = this.history
          .prepare("SELECT domain FROM sources_cursor WHERE source_id=? LIMIT 1")
          .get<{ domain?: string }>(e.source);
        if (typeof row?.domain === "string" && row.domain.trim()) return row.domain.trim();
      } catch {
        // Ignore lookup failures on closed or incompatible history handle
      }
    }
    return undefined;
  }

  /**
   * Genuine read-only receipt inspection: NEVER calls `material()`, NEVER mutates any row to
   * `"changed"` or compacts/deletes entries, and enforces optional namespace scoping.
   */
  listReceipts(options?: {
    namespace?: Namespace;
    allowedNamespaces?: ReadonlySet<string> | readonly string[];
  }): DeliveryReceipt[] {
    const allowedSet =
      options?.allowedNamespaces !== undefined
        ? options.allowedNamespaces instanceof Set
          ? options.allowedNamespaces
          : new Set(options.allowedNamespaces)
        : undefined;
    const nowMs = this.now();
    const rows = this.rows(
      "WHERE json_extract(data,'$.status') IS NOT NULL ORDER BY json_extract(data,'$.status') IN ('authorized','attempting') DESC,json_extract(data,'$.updatedAt') DESC,rowid DESC LIMIT 1024"
    );
    const out: DeliveryReceipt[] = [];
    for (const entry of rows) {
      const ns = this.resolveEntryNamespace(entry);
      if (allowedSet && (!ns || !allowedSet.has(ns))) continue;
      if (options?.namespace !== undefined && ns !== options.namespace) continue;
      const isExpiredNow = active(entry) && !entry.submitted && nowMs >= date(entry.expiresAt);
      const effectiveEntry = ns && !entry.namespace ? { ...entry, namespace: ns } : entry;
      out.push(publicEntry(effectiveEntry, this.locale, isExpiredNow ? "expired" : undefined));
    }
    return out;
  }

  importGuards(guards: readonly string[]): void {
    const msgs = JOURNAL_TEXT[this.locale];
    this.transaction(() => {
      const put = this.db.prepare("INSERT OR IGNORE INTO actions(ticket,data) VALUES(?,'{}')");
      for (const id of guards) {
        check(/^[0-9a-f]{64}$/.test(id), msgs.invalidGuards);
        put.run("guard:" + id);
      }
    });
  }

  private available(m: DeliveryMaterial, material: MaterialResolver): void {
    const msgs = JOURNAL_TEXT[this.locale];
    const [actionGuard, copyGuard] = deliveryKeys(m.action, hash(m.output, m.destination), this.locale);
    const isActiveMandateMail = Boolean(
      m.item.id.startsWith("mandate:") &&
        m.standaloneMail &&
        this.mandates.active(this.now()).some((v) => "mandate:" + v.id === m.item.id)
    );
    const guards = isActiveMandateMail
      ? [actionGuard, hash("prior-unresolved", m.destination)]
      : [actionGuard, copyGuard, hash("prior-unresolved", m.destination)];
    const placeholders = guards.map(() => "?").join(",");
    check(
      !this.db
        .prepare(`SELECT 1 FROM actions WHERE ticket IN (${placeholders}) LIMIT 1`)
        .get(...guards.map((k) => "guard:" + k)),
      msgs.duplicate
    );
    const prior = this.rows(
      "WHERE json_extract(data,'$.action')=? OR (json_extract(data,'$.destination')=? AND json_extract(data,'$.output')=?)",
      m.action,
      m.destination,
      m.output
    );
    // Identical text can be authorized again in another explicit time window.
    // Only a different, closed occurrence of this very mandate is exempt.
    const earlier =
      prior.length && m.standaloneMail
        ? this.mandates.earlierMailActions(m.item.id, m.action, this.now())
        : undefined;
    for (const entry of prior) {
      if (earlier?.has(entry.action) && !active(entry) && entry.status !== "unknown") continue;
      if (active(entry)) this.current(entry, material);
      check(!active(entry) && !entry.submitted && entry.status !== "unknown", msgs.duplicate);
    }
  }

  private verification(e: Entry): Verification {
    const msgs = JOURNAL_TEXT[this.locale];
    check((e.status === "unknown" || e.status === "accepted") && e.submitted && !e.plugin, msgs.checkOrigin);
    const { ticket, source, sources, kind, route, output } = e;
    if (this.history) {
      for (const id of sources) {
        const allowLocalOnly = kind === "patch" || (Boolean(e.calendar) && id !== source);
        check(
          this.history
            .prepare(
              "SELECT 1 FROM sources_cursor WHERE source_id=? AND collection_state='active' AND (access_tier='full' OR ?=1)"
            )
            .get(id, allowLocalOnly ? 1 : 0),
          msgs.authExpired
        );
      }
    }
    if (e.calendar) {
      return {
        ticket,
        source,
        sources,
        kind,
        route,
        output,
        calendar: true,
        calendarIdentifier: e.calendarIdentifier,
        calendarEventId: e.calendarEventId,
        calendarTimezone: e.calendarTimezone,
        calendarRange: e.calendarRange,
      };
    }
    if (kind === "draft" || !this.history) {
      return { ticket, source, sources, kind, route, output };
    }
    // Only an opaque destination hash is retained beyond the life of a work card.
    for (const row of this.history
      .prepare("SELECT external_object FROM originals WHERE source_id=? AND external_object<>''")
      .iterate<{ external_object: unknown }>(source)) {
      if (hash(source, row.external_object) === e.destination) {
        return { ticket, source, sources, kind, route, output, locator: String(row.external_object) };
      }
    }
    throw new Error(msgs.fileLocatorMissing);
  }

  private revokePending(): void {
    for (const e of this.pending()) this.set(e, e.submitted ? "unknown" : "revoked");
  }

  reconfigure(previous?: DeliveryAuthorization, next?: DeliveryAuthorization) {
    return this.transaction(() => {
      this.revokePending();
      return this.mandates.reconfigure(this.now(), previous, next);
    });
  }

  handle(
    command: DeliveryCommand,
    material: MaterialResolver,
    attachmentOutput?: string
  ): ActionJournalResult {
    const msgs = JOURNAL_TEXT[this.locale];
    return this.transaction(() => {
      if (command.op === "list" && command.revalidate === false) {
        return { list: this.listReceipts() };
      }
      if (command.op === "list" || command.op === "invalidate") {
        if (command.op === "invalidate") {
          this.mandates.invalidate();
          this.revokePending();
        } else {
          for (const e of this.pending()) this.current(e, material);
        }
        // Discard retired, unused grants. Receipts which prevent replay survive.
        this.db.exec(
          "DELETE FROM actions WHERE ticket IN (SELECT ticket FROM actions WHERE json_extract(data,'$.status') IN ('expired','changed','revoked','rejected') AND json_extract(data,'$.submitted') IS NOT 1 ORDER BY rowid DESC LIMIT -1 OFFSET 128)"
        );
        // Once final, the duplicate guard needs neither account nor submission tokens,
        // but retains minimal { status, action } so ActionMandates.delivery() stays accurate.
        this.db
          .prepare(
            "UPDATE actions SET data=json_object('status',json_extract(data,'$.status'),'action',json_extract(data,'$.action'),'destination',json_extract(data,'$.destination'),'output',json_extract(data,'$.output'),'submitted',1) WHERE json_extract(data,'$.status') IN ('verified','rejected') AND json_extract(data,'$.submitted')=1 AND json_extract(data,'$.updatedAt')<?"
          )
          .run(receiptCutoff(this.now()));
        const rows = this.rows(
          "WHERE json_extract(data,'$.status') IS NOT NULL ORDER BY json_extract(data,'$.status') IN ('authorized','attempting') DESC,json_extract(data,'$.updatedAt') DESC,rowid DESC LIMIT 1024"
        );
        return { list: rows.map((entry) => publicEntry(entry, this.locale)) };
      }
      if (command.op === "authorize" || command.op === "review") {
        const m = material(command.item);
        const effectiveOutput = attachmentOutput ?? m.output;
        this.available({ ...m, output: effectiveOutput }, material);
        if (command.op === "review") return { material: m };
        const window = timeWindow.parse(command.window);
        checkWindow(window, this.now(), this.locale);
        check(!window.onlyIfPending || m.pendingSubject, msgs.pendingSubjectMissing);
        check(m.seal === command.seal && /^[a-f0-9]{64}$/.test(command.route), msgs.materialOrRouteChanged);
        check(this.pending().length < 64, msgs.tooManyPending);
        const sources = Array.from(new Set([m.source, ...m.refs.map((r) => r.source)]));
        const sent = m.mail?.sentSource ?? m.standaloneMail?.sentSource;
        if (sent && !sources.includes(sent)) sources.push(sent);
        let namespace: Namespace | undefined;
        if (this.history && m.source) {
          try {
            const nsRow = this.history
              .prepare("SELECT domain FROM sources_cursor WHERE source_id=? LIMIT 1")
              .get<{ domain?: string }>(m.source);
            if (typeof nsRow?.domain === "string" && nsRow.domain.trim()) {
              namespace = nsRow.domain.trim();
            }
          } catch {
            // Optional namespace tag
          }
        }
        return this.set(
          {
            ticket: randomUUID(),
            item: m.item,
            kind: m.kind,
            ...(namespace ? { namespace } : {}),
            ...window,
            updatedAt: iso(this.now()),
            status: "authorized",
            route: command.route,
            seal: m.seal,
            action: m.action,
            source: m.source,
            sources,
            plugin: !!m.pluginDispatch,
            ...(m.calendarWrite
              ? {
                  calendar: true,
                  calendarIdentifier: m.calendarWrite.calendarIdentifier || undefined,
                  calendarTimezone: m.calendarWrite.timezone || undefined,
                  calendarRange: {
                    startIso: m.calendarWrite.startIso,
                    endIso: m.calendarWrite.endIso,
                  },
                }
              : {}),
            destination: m.destination,
            output: effectiveOutput,
          },
          "authorized"
        );
      }
      check("ticket" in command, msgs.invalidRecord);
      const e = requireItem(
        this.rows("WHERE ticket=?", ticketId.parse(command.ticket))[0],
        msgs.recordNotFound
      );
      check(e.item, msgs.recordExpired);
      const unchanged = () => ({ receipt: publicEntry(e, this.locale) });
      switch (command.op) {
        case "revoke":
          return active(e) && !e.submitted ? this.set(e, "revoked") : unchanged();
        case "changed":
          return e.status === "authorized" ? this.set(e, "changed") : unchanged();
        case "prepare":
        case "claim":
        case "permit": {
          if (
            e.status !== (command.op === "permit" ? "attempting" : "authorized") ||
            e.submitted ||
            date(e.notBefore) > this.now()
          )
            return unchanged();
          const m = this.current(e, material);
          if (!m) return unchanged();
          if (command.op === "prepare") return { material: { ...m, output: e.output }, route: e.route };
          if (e.seal !== command.seal || e.route !== command.route) return this.set(e, "changed");
          if (command.op === "claim") {
            check(!e.nonce, msgs.duplicate);
            e.nonce = randomUUID();
          } else {
            check(e.nonce && command.nonce === e.nonce, msgs.permitInvalid);
            e.submitted = true;
          }
          return { ...this.set(e, "attempting"), nonce: e.nonce };
        }
        case "finish": {
          if (e.status !== "attempting" || !e.nonce || command.nonce !== e.nonce) return unchanged();
          if (command.status === "rejected") return this.set(e, "rejected");
          if (!e.submitted) return this.set(e, "unknown");
          if (command.calendarEventId) {
            e.calendarEventId = command.calendarEventId;
          }
          if (
            e.plugin &&
            command.status === "accepted" &&
            command.result &&
            /^[a-f0-9]{64}$/.test(command.result)
          ) {
            e.proof = hash("plugin-accepted", e.ticket, e.output, e.route, command.result);
            return this.set(e, "accepted");
          }
          if (command.result !== e.output) return this.set(e, "unknown");
          if (e.calendar && command.status === "verified") return this.set(e, "verified");
          if (command.status === "accepted" && e.kind === "draft") return this.set(e, "accepted");
          if (command.status === "verified" && e.kind === "patch") return this.set(e, "verified");
          return this.set(e, "unknown");
        }
        case "verification":
          return { verification: this.verification(e) };
        case "verified": {
          const checkable = this.verification(e);
          check(
            command.result === checkable.output && command.route === checkable.route,
            msgs.receiptMismatch
          );
          return this.set(e, "verified");
        }
      }
    });
  }
}
