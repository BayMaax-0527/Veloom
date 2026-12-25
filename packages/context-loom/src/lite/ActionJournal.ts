import { ActionMandates } from "./ActionMandates.js";
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DeliveryReceipt, DeliverySelection, DeliveryStatus } from "@veloom/shared/LoomDelivery.js";
import { check, date, hash, iso, requireItem, type Authorization } from "../core/Contracts.js";
import type { DeliveryCommand, DeliveryResult, Verification } from "../core/Delivery.js";
import { deliveryKeys } from "../core/DeliveryGuards.js";
import { receiptCutoff } from "../core/DeliveryTrail.js";
import { checkWindow, ticketId, timeWindow, type DeliveryMaterial } from "../core/DeliveryPrimitives.js";

// Deliberately separate from the six history tables. Restoring, editing or deleting a
// card must never restore an approval, erase the replay fence or resend an unknown action.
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
};
type Material = (item: DeliverySelection) => DeliveryMaterial;
type Result = DeliveryResult & { applied?: boolean };
const active = (entry: Entry) => entry.status === "authorized" || entry.status === "attempting";
const duplicate = "该动作已签发或已提交，请核对原回执，不能重复执行。";
const detail: Record<DeliveryStatus, string> = {
  authorized: "已预约，执行前会再次核对内容与目标。",
  attempting: "正在执行，请勿重复操作。",
  verified: "已核实成品与签发内容一致。",
  accepted: "发信服务已受理，尚未核对已发送邮件。",
  revoked: "已在提交前撤销。",
  expired: "预约的授权已到期。",
  unknown: "结果未知，请在原位置核对，不会自动重试。",
  changed: "依据、内容、权限或目标已变更，请重新审阅。",
  rejected: "未获接受，不会自动重试。",
};
function publicEntry(e: Entry): DeliveryReceipt {
  const { ticket, item, kind, status, notBefore, expiresAt, updatedAt, proof } = e;
  return {
    ticket,
    item,
    kind,
    status,
    notBefore,
    expiresAt,
    updatedAt,
    ...(proof ? { proof } : {}),
    ...(e.plugin && (status === "accepted" || status === "unknown") ? { readback: "manual" as const } : {}),
    detail:
      e.calendar && status === "verified"
        ? "已写入系统日历并通过回读核实一致，未发送任何参会邀请。"
        : e.calendar && status === "accepted"
          ? "已提交写入系统日历，尚未完成回读核对，不会自动重试。"
          : e.plugin && (status === "accepted" || status === "verified")
            ? "已取得插件响应，未核实最终送达。请在目标平台核对，不会自动重发。"
            : status === "rejected" && !e.submitted && item.id.startsWith("mandate:")
              ? "本次在提交前中断。后续执行须按有效委托重新核验。"
              : detail[status],
  };
}

export class ActionJournal {
  private readonly db: DatabaseSync;
  readonly mandates: ActionMandates;
  constructor(
    directory: string,
    private readonly history: DatabaseSync,
    private readonly now = Date.now
  ) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, "actions.sqlite");
    check(lstatSync(directory).isDirectory(), "交付记录目录不安全");
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const st = lstatSync(path + suffix, { throwIfNoEntry: false });
      check(!st || (st.isFile() && st.nlink === 1), "交付记录无法安全打开");
    }
    this.db = new DatabaseSync(path);
    try {
      chmodSync(path, 0o600);
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000;");
      this.db.exec(
        "CREATE TABLE IF NOT EXISTS actions(ticket TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data))) STRICT;" +
          "CREATE INDEX IF NOT EXISTS idx_approval ON actions(json_extract(data,'$.action'));" +
          "CREATE INDEX IF NOT EXISTS idx_destination ON actions(json_extract(data,'$.destination'));"
      );
      this.mandates = new ActionMandates(this.db);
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
  close() {
    if (this.db.isOpen) this.db.close();
  }
  private transaction<T>(fn: () => T) {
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
      .all(...args)
      .map((r) => JSON.parse(String(r.data)));
  }
  private pending() {
    return this.rows("WHERE json_extract(data,'$.status') IN ('authorized','attempting')");
  }
  private set(entry: Entry, status: DeliveryStatus): Result {
    const applied = status === "accepted" || (status === "verified" && entry.status !== "accepted");
    entry.status = status;
    entry.updatedAt = iso(this.now());
    if (status === "verified") entry.proof = hash("checked", entry.ticket, entry.output, entry.route);
    this.db
      .prepare(
        "INSERT INTO actions(ticket,data) VALUES(?,?) ON CONFLICT(ticket) DO UPDATE SET data=excluded.data"
      )
      .run(entry.ticket, JSON.stringify(entry));
    return { receipt: publicEntry(entry), applied };
  }
  private current(e: Entry, material: Material) {
    if (!active(e) || e.submitted) return;
    if (this.now() >= date(e.expiresAt)) {
      this.set(e, "expired");
      return;
    }
    try {
      const m = material(e.item);
      if (this.now() >= date(e.updatedAt) && m.seal === e.seal && m.action === e.action) return m;
    } catch {
      // Revocation, removal and supersession invalidate only the affected approval.
    }
    this.set(e, "changed");
  }
  // A backup carries only irreversible denials. It cannot be used to restore an execution permit.
  guards() {
    const result = new Set<string>();
    for (const entry of this.rows(
      "WHERE json_extract(data,'$.submitted')=1 OR json_extract(data,'$.status') IN ('attempting','unknown','accepted','verified')"
    ))
      for (const id of deliveryKeys(entry.action, hash(entry.output, entry.destination))) result.add(id);
    for (const row of this.db.prepare("SELECT ticket FROM actions WHERE ticket GLOB 'guard:*'").iterate())
      result.add(String(row.ticket).slice(6));
    return [...result].sort();
  }
  importGuards(guards: readonly string[]) {
    this.transaction(() => {
      const put = this.db.prepare("INSERT OR IGNORE INTO actions(ticket,data) VALUES(?,'{}')");
      for (const id of guards) {
        check(/^[0-9a-f]{64}$/.test(id), "执行防重数据无效");
        put.run("guard:" + id);
      }
    });
  }
  private available(m: DeliveryMaterial, material: Material) {
    const guards = deliveryKeys(m.action, hash(m.output, m.destination));
    guards.push(hash("prior-unresolved", m.destination));
    check(
      !this.db
        .prepare("SELECT 1 FROM actions WHERE ticket IN (?,?,?) LIMIT 1")
        .get(...guards.map((k) => "guard:" + k)),
      duplicate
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
      check(!active(entry) && !entry.submitted && entry.status !== "unknown", duplicate);
    }
  }
  private verification(e: Entry): Verification {
    check(
      (e.status === "unknown" || e.status === "accepted") && e.submitted && !e.plugin,
      "请在原位置核对该动作。"
    );
    const { ticket, source, sources, kind, route, output } = e;
    for (const id of sources) {
      const allowLocalOnly = kind === "patch" || (Boolean(e.calendar) && id !== source);
      check(
        this.history
          .prepare(
            "SELECT 1 FROM sources_cursor WHERE source_id=? AND collection_state='active' AND (access_tier='full' OR ?=1)"
          )
          .get(id, allowLocalOnly ? 1 : 0),
        "原授权已失效"
      );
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
    if (kind === "draft") return { ticket, source, sources, kind, route, output };
    // Only an opaque destination hash is retained beyond the life of a work card.
    for (const row of this.history
      .prepare("SELECT external_object FROM originals WHERE source_id=? AND external_object<>''")
      .iterate(source)) {
      if (hash(source, row.external_object) === e.destination)
        return { ticket, source, sources, kind, route, output, locator: String(row.external_object) };
    }
    throw new Error("无法核对文件原位置。");
  }
  private revokePending() {
    for (const e of this.pending()) this.set(e, e.submitted ? "unknown" : "revoked");
  }
  reconfigure(previous?: Authorization, next?: Authorization) {
    return this.transaction(() => {
      this.revokePending();
      return this.mandates.reconfigure(this.now(), previous, next);
    });
  }
  handle(command: DeliveryCommand, material: Material, attachmentOutput?: string): Result {
    return this.transaction(() => {
      if (command.op === "list" || command.op === "invalidate") {
        if (command.op === "invalidate") {
          this.mandates.invalidate();
          this.revokePending();
        } else for (const e of this.pending()) this.current(e, material);
        // Discard retired, unused grants. Receipts which prevent replay survive.
        this.db.exec(
          "DELETE FROM actions WHERE ticket IN (SELECT ticket FROM actions WHERE json_extract(data,'$.status') IN ('expired','changed','revoked','rejected') AND json_extract(data,'$.submitted') IS NOT 1 ORDER BY rowid DESC LIMIT -1 OFFSET 128)"
        );
        // Once final, the duplicate guard needs neither account nor submission tokens.
        this.db
          .prepare(
            "UPDATE actions SET data=json_object('action',json_extract(data,'$.action'),'destination',json_extract(data,'$.destination'),'output',json_extract(data,'$.output'),'submitted',1) WHERE json_extract(data,'$.status') IN ('verified','rejected') AND json_extract(data,'$.submitted')=1 AND json_extract(data,'$.updatedAt')<?"
          )
          .run(receiptCutoff(this.now()));
        const rows = this.rows(
          "WHERE json_extract(data,'$.status') IS NOT NULL ORDER BY json_extract(data,'$.status') IN ('authorized','attempting') DESC,json_extract(data,'$.updatedAt') DESC,rowid DESC LIMIT 1024"
        );
        return { list: rows.map(publicEntry) };
      }
      if (command.op === "authorize" || command.op === "review") {
        const m = material(command.item);
        const effectiveOutput = attachmentOutput ?? m.output;
        this.available({ ...m, output: effectiveOutput }, material);
        if (command.op === "review") return { material: m };
        const window = timeWindow.parse(command.window);
        checkWindow(window, this.now());
        check(!window.onlyIfPending || m.pendingSubject, "无法核实等待对象或条件");
        check(m.seal === command.seal && /^[a-f0-9]{64}$/.test(command.route), "预览内容或执行目标已变化");
        check(this.pending().length < 64, "请先核对未执行的预约");
        const sources = Array.from(new Set([m.source, ...m.refs.map((r) => r.source)]));
        const sent = m.mail?.sentSource ?? m.standaloneMail?.sentSource;
        if (sent && !sources.includes(sent)) sources.push(sent);
        return this.set(
          {
            ticket: randomUUID(),
            item: m.item,
            kind: m.kind,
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
      check("ticket" in command, "无效的执行记录");
      const e = requireItem(this.rows("WHERE ticket=?", ticketId.parse(command.ticket))[0], "未找到执行记录");
      check(e.item, "执行记录已过期");
      const unchanged = () => ({ receipt: publicEntry(e) });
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
            check(!e.nonce, duplicate);
            e.nonce = randomUUID();
          } else {
            check(e.nonce && command.nonce === e.nonce, "授权已失效");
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
            // A plugin response proves acceptance only. Keep the reviewed output
            // for replay prevention even if the returned identifier changes.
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
            "回执与已审版本不符"
          );
          return this.set(e, "verified");
        }
      }
    });
  }
}
