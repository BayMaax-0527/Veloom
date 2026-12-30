import { DEFAULT_LOCALE, type LocaleCode } from "../ldce/LocalePolicies.js";
import { check, hash } from "../ldce/Primitives.js";
import type { Namespace } from "../storage/MemoryPrimitives.js";
import type { SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";
import type { Grant } from "./ActionDelegation.js";
import {
  type DeliveryAuthorization,
  type DeliverySqliteInput,
  deliveryBackgroundAllowed,
  ensureDeliverySqliteDriver,
} from "./DeliveryPrimitives.js";

export const mailOccurrenceAction = (id: string, occurrence: string): string =>
  hash("mandate-mail", id, occurrence);

function grantBoundary(auth: DeliveryAuthorization): string {
  const automation = auth.selection.automation;
  return hash({
    ...auth,
    revision: undefined,
    selection: {
      ...auth.selection,
      automation: automation && {
        ...automation,
        eventBatchLimit: undefined,
        digestTime: undefined,
        notifications: undefined,
        allowQuietOverride: undefined,
      },
    },
  });
}

export type Mandate<TNamespace extends Namespace = Namespace> = {
  id: string;
  domain: TNamespace;
  userId: string;
  requestHash: string;
  sources: string[];
  permission: string;
  route: string;
  registeredAt: number;
  grant: Grant;
};

export type MandateStatus =
  | "missed"
  | "condition"
  | "evidence"
  | "interrupted"
  | "ask"
  | "accepted"
  | "verified"
  | "unknown"
  | "rejected"
  | "changed";

const MANDATE_RESULT_NAMES: Record<LocaleCode, Record<MandateStatus, string>> = {
  en: {
    missed: "Execution window missed",
    condition: "Condition not met",
    evidence: "Required evidence incomplete",
    interrupted: "Verification interrupted",
    ask: "Requires separate confirmation",
    accepted: "Submitted",
    verified: "Verified",
    unknown: "Outcome unknown; check original receipt",
    rejected: "Not accepted",
    changed: "Authorization or material changed",
  },
  "zh-CN": {
    missed: "已错过执行时段",
    condition: "条件未成立",
    evidence: "必要证据未齐",
    interrupted: "核验中断",
    ask: "需要另行确认",
    accepted: "已提交",
    verified: "已核实",
    unknown: "执行结果未知，请核对原回执",
    rejected: "未获接受",
    changed: "授权或材料已变更",
  },
};

const ALREADY_HANDLED_ERROR: Record<LocaleCode, string> = {
  en: "This mandate occurrence has already been completed",
  "zh-CN": "本次委托已经处理",
};

export type Checkpoint<TNamespace extends Namespace = Namespace> = {
  result?: MandateStatus;
  checked?: string;
  domain?: TNamespace;
  until?: number;
  notify?: boolean;
  completed: boolean;
  retryAt?: number;
  context?: string;
};

export interface ActionMandatesOptions {
  locale?: LocaleCode;
}

/**
 * Standing mandate store residing strictly inside `actions.sqlite`.
 * No permit, delegation text, or checkpoint is restored from memory history backups;
 * an interrupted send remains replay-fenced by the surrounding `ActionJournal`.
 */
export class ActionMandates<TNamespace extends Namespace = Namespace> {
  private readonly db: SyncSqliteDriver;
  private readonly locale: LocaleCode;

  constructor(db: DeliverySqliteInput, options?: ActionMandatesOptions) {
    this.db = ensureDeliverySqliteDriver(db);
    this.locale = options?.locale ?? DEFAULT_LOCALE;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mandates (
        id TEXT PRIMARY KEY, expires INTEGER NOT NULL, data TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS mandate_checks (
        id TEXT NOT NULL, occurrence TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(id, occurrence)
      ) STRICT;`);
  }

  active(now: number): Mandate<TNamespace>[] {
    return this.db
      .prepare("SELECT data FROM mandates WHERE expires>? AND data<>''")
      .all<{ data: unknown }>(now)
      .map((r) => JSON.parse(String(r.data)) as Mandate<TNamespace>);
  }

  hasUnrevoked(id: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM mandates WHERE id=? AND data<>''").get(id));
  }

  register(m: Mandate<TNamespace>): void {
    this.db
      .prepare("INSERT INTO mandates VALUES (?,?,?)")
      .run(m.id, Date.parse(m.grant.expiresAt), JSON.stringify(m));
  }

  earlierMailActions(itemId: string, action: string, now: number): Set<string> {
    const earlier = new Set<string>();
    if (!itemId.startsWith("mandate:")) return earlier;
    const m = this.active(now).find((v) => "mandate:" + v.id === itemId);
    if (!m || m.grant.operation !== "compose_and_send_mail") return earlier;
    for (const w of m.grant.windows) {
      const key = mailOccurrenceAction(m.id, hash("window", w));
      if (Date.parse(w.start) <= now && now < Date.parse(w.end) && key === action) return earlier;
      if (Date.parse(w.end) <= now) earlier.add(key);
    }
    return new Set<string>();
  }

  revoke(id: string): void {
    this.db.prepare("UPDATE mandates SET data='' WHERE id=?").run(id);
    this.db.prepare("DELETE FROM mandate_checks WHERE id=?").run(id);
  }

  invalidate(): void {
    this.db.exec("UPDATE mandates SET data='' WHERE data<>''; DELETE FROM mandate_checks");
  }

  /**
   * Only a known transition between adjacent host revisions may carry an existing
   * mandate across a delivery-batch or notification preference change.
   */
  reconfigure(
    now: number,
    previous?: DeliveryAuthorization,
    next?: DeliveryAuthorization
  ): Pick<Mandate<TNamespace>, "domain" | "id">[] {
    const carry =
      previous &&
      next &&
      next.revision === previous.revision + 1 &&
      deliveryBackgroundAllowed(previous) &&
      deliveryBackgroundAllowed(next) &&
      hash(previous.selection.automation) !== hash(next.selection.automation) &&
      grantBoundary(previous) === grantBoundary(next);
    const revoked: Pick<Mandate<TNamespace>, "domain" | "id">[] = [];
    for (const m of this.active(now)) {
      if (carry && m.permission === hash(previous)) {
        this.db
          .prepare("UPDATE mandates SET data=json_set(data,'$.permission',?) WHERE id=? AND data<>''")
          .run(hash(next), m.id);
      } else {
        this.revoke(m.id);
        revoked.push({ id: m.id, domain: m.domain });
      }
    }
    return revoked;
  }

  /** A durable server acknowledgement takes precedence over an interrupted local checkpoint. */
  delivery(m: Mandate<TNamespace>, key: string): MandateStatus | undefined {
    const action =
      m.grant.operation === "compose_and_send_mail"
        ? mailOccurrenceAction(m.id, key)
        : hash("mandate-file", m.id, key);
    const row = this.db
      .prepare(
        "SELECT json_extract(data,'$.status') status FROM actions WHERE json_extract(data,'$.action')=? AND (json_extract(data,'$.submitted')=1 OR json_extract(data,'$.status')='unknown') ORDER BY rowid DESC LIMIT 1"
      )
      .get<{ status: unknown }>(action);
    if (!row) return;
    const status = String(row.status);
    return status === "verified" || status === "accepted" || status === "rejected" ? status : "unknown";
  }

  results(namespace: TNamespace, noticeAt?: number) {
    const names = MANDATE_RESULT_NAMES[this.locale];
    return this.db
      .prepare(
        "SELECT id,occurrence,data FROM mandate_checks WHERE json_extract(data,'$.domain')=? AND json_extract(data,'$.completed')=1 AND (? IS NULL OR (json_extract(data,'$.notify')=1 AND coalesce(json_extract(data,'$.retryAt'),0)<=?)) ORDER BY json_extract(data,'$.until') DESC,rowid DESC"
      )
      .all<{ id: unknown; occurrence: unknown; data: unknown }>(namespace, noticeAt ?? null, noticeAt ?? null)
      .map((row) => {
        const c = JSON.parse(String(row.data)) as Checkpoint<TNamespace>;
        return {
          id: String(row.id),
          key: String(row.occurrence),
          until: new Date(c.until!).toISOString(),
          summary: names[c.result!],
        };
      });
  }

  pendingNotice(now: number): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM mandate_checks WHERE json_extract(data,'$.notify')=1 AND coalesce(json_extract(data,'$.retryAt'),0)<=? LIMIT 1"
      )
      .get(now);
  }

  delayNotice(id: string, key: string, now: number): void {
    this.db
      .prepare("UPDATE mandate_checks SET data=json_set(data,'$.retryAt',?) WHERE id=? AND occurrence=?")
      .run(now + 30 * 60000, id, key);
  }

  acknowledge(id: string, key: string): void {
    this.db
      .prepare("UPDATE mandate_checks SET data=json_remove(data,'$.notify') WHERE id=? AND occurrence=?")
      .run(id, key);
  }

  expire(now: number): void {
    for (const row of this.db.prepare("SELECT data FROM mandates WHERE data<>''").all<{ data: unknown }>()) {
      const m = JSON.parse(String(row.data)) as Mandate<TNamespace>;
      for (const w of m.grant.windows) {
        const until = Date.parse(w.end);
        if (until > now) break;
        if (until <= m.registeredAt) continue;
        const key = hash("window", w);
        const c = this.progress(m.id, key);
        if (c?.completed) continue;
        const result = this.delivery(m, key) ?? c?.result ?? "missed";
        this.save(m.id, key, {
          completed: true,
          domain: m.domain,
          until,
          result,
          notify: !m.grant.quiet && !["condition", "verified", "accepted"].includes(result),
        });
      }
      if (m.grant.trigger === "event" && Date.parse(m.grant.expiresAt) <= now) {
        const rows = this.db
          .prepare(
            "SELECT occurrence,data FROM mandate_checks WHERE id=? AND json_extract(data,'$.completed')=0"
          )
          .all<{ occurrence: unknown; data: unknown }>(m.id);
        for (const r of rows) {
          const occurrence = String(r.occurrence);
          const prior = JSON.parse(String(r.data)) as Checkpoint<TNamespace>;
          const result = this.delivery(m, occurrence) ?? prior.result ?? "interrupted";
          this.save(m.id, occurrence, {
            domain: m.domain,
            completed: true,
            until: Date.parse(m.grant.expiresAt),
            result,
            notify: !m.grant.quiet && !["condition", "accepted", "verified"].includes(result),
          });
        }
      }
    }
    this.db
      .prepare("DELETE FROM mandate_checks WHERE id IN (SELECT id FROM mandates WHERE expires<?)")
      .run(now - 30 * 86400000);
    this.db.prepare("DELETE FROM mandates WHERE expires<?").run(now - 30 * 86400000);
    this.db.prepare("UPDATE mandates SET data='' WHERE data<>'' AND expires<=?").run(now);
  }

  progress(id: string, occurrence: string): Checkpoint<TNamespace> | undefined {
    const row = this.db
      .prepare("SELECT data FROM mandate_checks WHERE id=? AND occurrence=?")
      .get<{ data: unknown }>(id, occurrence);
    return row ? (JSON.parse(String(row.data)) as Checkpoint<TNamespace>) : undefined;
  }

  save(id: string, occurrence: string, checkpoint: Checkpoint<TNamespace>): void {
    check(!this.progress(id, occurrence)?.completed, ALREADY_HANDLED_ERROR[this.locale]);
    this.db
      .prepare(
        "INSERT INTO mandate_checks VALUES (?,?,?) ON CONFLICT(id,occurrence) DO UPDATE SET data=excluded.data"
      )
      .run(id, occurrence, JSON.stringify(checkpoint));
  }
}
