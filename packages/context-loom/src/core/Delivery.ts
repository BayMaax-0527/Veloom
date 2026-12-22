import { randomUUID } from "node:crypto";
import type { DeliveryReceipt, DeliverySelection, DeliveryStatus } from "../../../shared/src/LoomDelivery.js";
import { check, date, hash, iso, requireItem, type StoredRevision } from "./Contracts.js";
import type { Journal } from "./Journal.js";
import { amendedRevision, markStopped, textDigest, type AmendmentAttempt } from "./DeliveryAmendment.js";
import { readableRevision } from "./RevisionAccess.js";
import { receiptCutoff, retainUnresolved, signedVersion, unresolvedCopy } from "./DeliveryTrail.js";
import { guardedDelivery, retainVerifiedDeliveries } from "./DeliveryGuards.js";
import { captureDeliveryBasis, deliveryImpacts, type DeliveryBasis } from "./DeliveryImpact.js";
import {
  checkDeliveryAccess,
  checkedDelivery,
  checkWindow,
  deliveryMaterial,
  ticketId,
  timeWindow,
  type DeliveryMaterial,
  type WindowSpec,
} from "./DeliveryMaterial.js";

export type DeliveryOutcome = "accepted" | "verified" | "unknown" | "rejected";
export type DeliveryCommand =
  | { op: "review"; item: DeliverySelection }
  | { op: "authorize"; item: DeliverySelection; seal: string; route: string; window: WindowSpec }
  | { op: "claim"; ticket: string; seal: string; route: string }
  | { op: "permit"; ticket: string; nonce: string; seal: string; route: string }
  | {
      op: "finish";
      ticket: string;
      nonce: string;
      status: DeliveryOutcome;
      result?: string;
      calendarEventId?: string;
    }
  | { op: "verified"; ticket: string; route: string; result: string }
  | { op: "prepare"; ticket: string }
  | { op: "changed"; ticket: string }
  | { op: "revoke"; ticket: string }
  | { op: "verification"; ticket: string }
  | { op: "list" | "invalidate" };

export type Verification = {
  ticket: string;
  source: string;
  sources: string[];
  kind: DeliveryReceipt["kind"];
  route: string;
  output: string;
  locator?: string;
  calendar?: boolean;
  calendarIdentifier?: string;
  calendarEventId?: string;
  calendarTimezone?: string;
  calendarRange?: { startIso: string; endIso: string };
};

export interface DeliveryResult {
  material?: DeliveryMaterial;
  receipt?: DeliveryReceipt;
  list?: DeliveryReceipt[];
  verification?: Verification;
  nonce?: string;
  route?: string;
}
export interface DeliveryWire {
  delivery(command: DeliveryCommand): Promise<DeliveryResult>;
}

// Persist opaque references and hashes only. Rebuild the entire payload from authorized,
// current evidence before every use. The ordinary snapshot format excludes meta records.
type Entry = Omit<DeliveryReceipt, "detail" | "impact" | "amendment"> &
  AmendmentAttempt & {
    route: string;
    seal: string;
    grant: number;
    onlyIfPending?: true;
    pluginDispatch?: true;
    signedVersion?: string;
    basis?: DeliveryBasis;
  };

function detail(e: Entry) {
  switch (e.status) {
    case "authorized":
      return "已签发，在约定时段内复核版本、对象和依据后仅执行一次。";
    case "attempting":
      return "正在执行，请勿重复操作。";
    case "accepted":
      return e.pluginDispatch
        ? "已取得插件响应，未核实最终送达。请在目标平台核对，不会自动重发。"
        : "发信服务器已接受，尚未核对已发送邮件。不能据此认定对方已收到。";
    case "verified":
      return e.kind === "patch"
        ? "重新读取文件，内容与签发的修改一致。原件已保留。"
        : e.pluginDispatch
          ? "插件外发已执行并取得远端回执。"
          : "已核对同一邮箱的已发送原文、收件人和原线程。尚无法确认对方收件。";
    case "unknown":
      return e.pluginDispatch
        ? "插件外发结果未知。请在目标平台核实，不会自动重试。"
        : e.kind === "draft"
          ? "发送结果未知。请核实原邮箱的已发送邮件，不会自动重发。"
          : "文件结果待核对。请查看原目录的 .veloom-original-" + e.ticket + " 备份或废纸篓，不会再次写入。";
    case "rejected":
      return "本次尝试未获接受，不会重试。请检查目标及设置后自行处理。";
    case "expired":
      return "授权已过期，请重新核对。";
    case "revoked":
      return "授权已撤回，未提交。";
    case "changed":
      return "内容、账户、版本或依据未通过复核，未提交。请更新后重新审阅。";
  }
}

export function publicEntry(e: Entry, journal?: Journal): DeliveryReceipt {
  const { ticket, item, kind, status, notBefore, expiresAt, updatedAt, proof } = e;
  const receipt: DeliveryReceipt = {
    ticket,
    item,
    kind,
    status,
    notBefore,
    expiresAt,
    updatedAt,
    detail: detail(e),
    ...(proof ? { proof } : {}),
    ...(e.pluginDispatch && (status === "accepted" || status === "unknown")
      ? { readback: "manual" as const }
      : {}),
  };
  if (e.onlyIfPending && e.pendingSubject) {
    receipt.pendingSubject = e.pendingSubject;
    if (e.status === "changed") receipt.detail = "未能确认仍未交，或审阅依据已变化。未发送。";
  }
  // Called with the journal only after checkWindow has proved this active
  // signature against the head. Bind the label without exposing a new target.
  if (journal && e.status === "authorized" && e.kind === "draft") {
    const head = journal.db.sql
      .prepare("SELECT revision FROM matters WHERE id=? AND state='current'")
      .get(e.item.id);
    if (Number(head?.revision) > e.item.revision) receipt.matchingRevision = Number(head?.revision);
  }
  if (e.stopped && e.submitted === false && e.kind === "draft") {
    const reviewRevision = journal && amendedRevision(journal, e);
    receipt.amendment = reviewRevision ? { reviewRevision } : {};
    receipt.detail = reviewRevision
      ? "原稿未提交。修改后的回信需重新审阅和签发。"
      : "原稿未提交，不会重试。需要继续时，请修改回信正文后重新审阅。";
  }
  return receipt;
}

const prefix = "delivery:";
const active = (e: Entry) => e.status === "authorized" || e.status === "attempting";
const outputStates = new Set(["unknown", "accepted"]);
const validDigest = (value: string) => /^[a-f0-9]{64}$/.test(value);
const limit = 1024;
const maxPending = 64;

/** Internal writer RPC only. No network, dialogs or filesystem work inside a transaction.
 * A crash never restarts a claim, even when no bytes may have left the process. */
export class DeliveryJournal {
  private get db() {
    return this.journal.db;
  }
  private get now() {
    return this.journal.now();
  }

  constructor(private readonly journal: Journal) {
    this.db.tx(() => {
      for (const e of this.pending()) {
        if (e.status === "attempting") this.set(e, "unknown");
        else this.checkWindow(e);
      }
      this.trim();
    });
  }

  private pending() {
    return this.db.items<Entry>(
      "SELECT value AS data FROM meta WHERE id GLOB 'delivery:*' " +
        "AND json_extract(value,'$.status') IN ('authorized','attempting')"
    );
  }

  private set(e: Entry, status: DeliveryStatus) {
    const claimed = e.status === "attempting";
    e.status = status;
    if (claimed) markStopped(this.journal, e);
    e.updatedAt = iso(this.now);
    if (status === "verified") e.proof = hash("checked", e.ticket, e.output, e.route);
    this.db.set(prefix + e.ticket, e);
    if (!e.nonce && !active(e)) this.trimRetired();
    return { receipt: publicEntry(e) };
  }

  private get(ticket: string) {
    ticketId.parse(ticket);
    const e = this.db.get<Entry>("SELECT value AS data FROM meta WHERE id=?", prefix + ticket);
    check(e && e.ticket === ticket, "没有对应的执行记录");
    if (!active(e) && e.updatedAt < receiptCutoff(this.now)) {
      this.trim();
      return;
    }
    return e;
  }

  private checkWindow(e: Entry) {
    if (active(e) && !e.submitted) {
      if (date(e.expiresAt) <= this.now) this.set(e, "expired");
      else {
        const m =
          e.grant === this.db.auth.revision &&
          this.now >= date(e.updatedAt) &&
          checkedDelivery(this.journal, e.item, e.seal);
        if (
          m &&
          (!e.onlyIfPending || (!!e.pendingSubject && m.pendingSubject === e.pendingSubject)) &&
          m.action === e.action &&
          m.output === e.output &&
          m.destination === e.destination &&
          m.origin === e.origin &&
          m.source === e.source &&
          m.kind === e.kind &&
          !guardedDelivery(this.db, m)
        )
          return m;
        this.set(e, "changed");
      }
    }
  }

  private available(m: DeliveryMaterial) {
    const duplicate = "该事项已签发或尝试过，请核实原回执，不会重复提交";
    check(!guardedDelivery(this.db, m) && !unresolvedCopy(this.db, m), duplicate);
    const prior = this.db.items<Entry>(
      "SELECT value AS data FROM meta WHERE id GLOB 'delivery:*' " +
        "AND (json_extract(value,'$.action')=? OR (json_extract(value,'$.output')=? AND json_extract(value,'$.destination')=?))",
      m.action,
      m.output,
      m.destination
    );
    for (const e of prior) {
      this.checkWindow(e);
      check(!active(e) && (!e.nonce || amendedRevision(this.journal, e, m) === m.item.revision), duplicate);
    }
  }

  private trimRetired() {
    this.db.run(
      "DELETE FROM meta WHERE id IN (SELECT id FROM meta WHERE id GLOB 'delivery:*' " +
        "AND json_extract(value,'$.status') IN ('revoked','changed','expired') AND json_extract(value,'$.nonce') IS NULL " +
        "ORDER BY json_extract(value,'$.updatedAt') DESC,rowid DESC LIMIT -1 OFFSET 128)"
    );
  }

  private trim() {
    const cutoff = receiptCutoff(this.now);
    retainUnresolved(this.db, cutoff);
    retainVerifiedDeliveries(this.db, cutoff);
    this.db.run(
      "DELETE FROM meta WHERE id GLOB 'delivery:*' AND json_extract(value,'$.updatedAt') < ? " +
        "AND json_extract(value,'$.status') NOT IN ('authorized','attempting')",
      cutoff
    );
    this.trimRetired();
  }

  private authorize(input: Extract<DeliveryCommand, { op: "authorize" }>) {
    const window = timeWindow.parse(input.window);
    checkWindow(window, this.now);
    const m = deliveryMaterial(this.journal, input.item);
    check(!window.onlyIfPending || (m.kind === "draft" && !!m.pendingSubject), "没有对应收件人的待交依据");
    check(m.seal === input.seal && validDigest(input.route), "签发时预览或目标已失效");
    this.available(m);
    for (const pending of this.pending()) this.checkWindow(pending);
    check(this.pending().length < maxPending, "待执行授权过多，请先撤回不再需要的授权");
    this.trim();
    const total = Number(
      this.db.sql.prepare("SELECT count(*) AS n FROM meta WHERE id GLOB 'delivery:*'").get()?.n
    );
    check(total < limit, "近期签发记录已达安全上限，暂不接受新授权");
    const { item, kind, grant, action, source, origin, destination, seal, output } = m;
    const e: Entry = {
      ticket: randomUUID(),
      item,
      kind,
      status: "authorized",
      ...window,
      updatedAt: iso(this.now),
      grant,
      action,
      source,
      origin,
      destination,
      seal,
      output,
      route: input.route,
      ...(window.onlyIfPending ? { pendingSubject: m.pendingSubject } : {}),
      ...(m.pluginDispatch ? { pluginDispatch: true as const } : {}),
      signedVersion: signedVersion(this.db, m),
      ...(kind === "draft" && { signedText: textDigest(m.body) }),
    };
    return this.set(e, "authorized");
  }

  private verification(e: Entry): Verification {
    check(outputStates.has(e.status) && e.nonce && !e.pluginDispatch, "当前状态不需要复查");
    const binding = this.db.auth.bindings.find((b) => b.source === e.source);
    const version = this.db.get<StoredRevision>(
      "SELECT data FROM revisions WHERE matter=? AND revision=?",
      e.item.id,
      e.item.revision
    );
    check(binding && version && readableRevision(this.db)(version), "原授权已失效，不能读取执行目标");
    const { ticket, kind, source, output, route } = e;
    const sources = [...version.sources, source];
    if (kind === "draft")
      sources.push(
        requireItem(
          this.db.auth.bindings.find(
            (b) =>
              b.category === "sent" &&
              b.fingerprint === binding.fingerprint &&
              b.account === binding.account &&
              b.domain === binding.domain
          ),
          "原邮箱已发送范围已变化"
        ).source
      );
    checkDeliveryAccess(this.db.auth, sources);
    if (kind === "draft") return { ticket, kind, source, sources, output, route };
    // A successful write naturally retires its own input on the next read. Match only the
    // exact signed destination among this source's local object keys. No directory traversal,
    // receipt paths or lookup by similar content. The host must still check route and bytes.
    check(binding.category === "workspace", "原工作区已变化");
    const prior = this.db.sql
      .prepare("SELECT object FROM originals WHERE source=? AND id=?")
      .get(e.source, e.origin);
    const candidates = prior
      ? [prior]
      : this.db.sql.prepare("SELECT object FROM originals WHERE source=? AND active=1").iterate(e.source);
    for (const row of candidates) {
      if (typeof row.object === "string" && hash(e.source, row.object) === e.destination) {
        return { ticket, kind, source, sources, output, route, locator: row.object };
      }
    }
    throw new Error("文件定位已不可用，请核实原件");
  }

  handle(command: DeliveryCommand): DeliveryResult {
    const result = this.db.tx((): DeliveryResult | undefined => {
      if (command.op === "list" || command.op === "invalidate") {
        this.trim();
        for (const e of this.pending()) {
          this.checkWindow(e);
          if (command.op === "invalidate" && active(e)) this.set(e, e.submitted ? "unknown" : "revoked");
        }
        const rows = this.db.items<Entry>(
          "SELECT value AS data FROM meta WHERE id GLOB 'delivery:*' " +
            "ORDER BY json_extract(value,'$.updatedAt') DESC, rowid DESC LIMIT 1024"
        );
        const impact = command.op === "list" ? deliveryImpacts(this.journal, rows) : undefined;
        return {
          list: rows.map((e) => {
            const receipt = publicEntry(e, this.journal);
            const changes = impact?.(e);
            if (changes) receipt.impact = changes;
            return receipt;
          }),
        };
      }
      if (command.op === "review") {
        const m = deliveryMaterial(this.journal, command.item);
        this.available(m);
        return { material: m };
      }
      if (command.op === "authorize") return this.authorize(command);
      check("ticket" in command, "无效的内部执行操作");
      const e = this.get(command.ticket);
      if (!e) return;
      const m = this.checkWindow(e);
      switch (command.op) {
        case "revoke":
          return active(e) && !e.submitted ? this.set(e, "revoked") : { receipt: publicEntry(e) };
        case "changed":
          return e.status === "authorized" ? this.set(e, "changed") : { receipt: publicEntry(e) };
        case "prepare":
        case "claim":
        case "permit": {
          const state = command.op === "permit" ? "attempting" : "authorized";
          if (e.status !== state || date(e.notBefore) > this.now || e.submitted)
            return { receipt: publicEntry(e) };
          if (command.op === "permit")
            check(ticketId.safeParse(e.nonce).success && command.nonce === e.nonce, "执行尝试已失效");
          if (!m) return this.set(e, "changed");
          if (command.op === "prepare") return { material: m, route: e.route };
          if (command.seal !== e.seal || command.route !== e.route) return this.set(e, "changed");
          if (command.op === "claim") {
            check(!e.nonce, "本次授权已使用");
            e.nonce = randomUUID();
            e.submitted = false;
            return { ...this.set(e, "attempting"), nonce: e.nonce };
          }
          // The irreversible boundary. After this ACK even a lost connection means
          // 'unknown', never 'not sent'. Only this exact nonce may finish the attempt.
          e.basis = captureDeliveryBasis(this.journal, e, m);
          e.submitted = true;
          return { ...this.set(e, "attempting"), nonce: e.nonce };
        }
        case "finish": {
          if (e.status !== "attempting" || !e.nonce || command.nonce !== e.nonce)
            return { receipt: publicEntry(e) };
          if (command.status === "rejected") return this.set(e, "rejected");
          if (!e.submitted || e.grant !== this.db.auth.revision) return this.set(e, "unknown");
          if (e.pluginDispatch) {
            if (command.status === "accepted" && command.result && validDigest(command.result)) {
              e.proof = hash("plugin-accepted", e.ticket, e.output, e.route, command.result);
              return this.set(e, "accepted");
            }
            return this.set(e, "unknown");
          }
          if (command.result !== e.output) return this.set(e, "unknown");
          if (command.status === "accepted" && e.kind === "draft") return this.set(e, "accepted");
          if (command.status === "verified" && e.kind === "patch") return this.set(e, "verified");
          return this.set(e, "unknown");
        }
        case "verification":
          return { verification: this.verification(e) };
        case "verified": {
          const v = this.verification(e);
          check(command.result === v.output && command.route === v.route, "目标或成品与签发版本不符");
          return this.set(e, "verified");
        }
      }
      throw new Error("未知执行请求");
    });
    // A stale direct request must commit retirement before reporting its refusal.
    return requireItem(result, "执行记录已超期，请核对原位置，不会重复提交");
  }
}
