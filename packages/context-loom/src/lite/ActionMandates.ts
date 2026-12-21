import type { DatabaseSync } from "node:sqlite";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import type { Grant } from "./ActionDelegation.js";
import { check, hash, type Authorization } from "../core/Contracts.js";
import { backgroundAllowed } from "../core/Pulse.js";

export const mailOccurrenceAction = (id: string, occurrence: string) => hash("mandate-mail", id, occurrence);

function grantBoundary(auth: Authorization) {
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

export type Mandate = {
  id: string;
  domain: LiteDomain;
  userId: string;
  requestHash: string;
  sources: string[];
  permission: string;
  route: string;
  registeredAt: number;
  grant: Grant;
};

const resultNames = {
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
};
export type MandateStatus = keyof typeof resultNames;
export type Checkpoint = {
  result?: MandateStatus;
  checked?: string;
  domain?: LiteDomain;
  until?: number;
  notify?: boolean;
  completed: boolean;
  retryAt?: number;
  context?: string;
};

// Lives only in actions.sqlite. No permit, delegation text, or checkpoint is restored
// from history. An interrupted send remains fenced by the ordinary action journal.
export class ActionMandates {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mandates (
        id TEXT PRIMARY KEY, expires INTEGER NOT NULL, data TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS mandate_checks (
        id TEXT NOT NULL, occurrence TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(id, occurrence)
      ) STRICT;`);
  }
  active(now: number) {
    return this.db
      .prepare("SELECT data FROM mandates WHERE expires>? AND data<>''")
      .all(now)
      .map((r) => JSON.parse(String(r.data)) as Mandate);
  }
  hasUnrevoked(id: string) {
    return Boolean(this.db.prepare("SELECT 1 FROM mandates WHERE id=? AND data<>''").get(id));
  }
  register(m: Mandate) {
    this.db
      .prepare("INSERT INTO mandates VALUES (?,?,?)")
      .run(m.id, Date.parse(m.grant.expiresAt), JSON.stringify(m));
  }
  earlierMailActions(itemId: string, action: string, now: number) {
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
  revoke(id: string) {
    this.db.prepare("UPDATE mandates SET data='' WHERE id=?").run(id);
    this.db.prepare("DELETE FROM mandate_checks WHERE id=?").run(id);
  }
  invalidate() {
    this.db.exec("UPDATE mandates SET data='' WHERE data<>''; DELETE FROM mandate_checks");
  }
  // Only a known transition between adjacent host revisions may carry an
  // existing mandate over a delivery or batch preference change.
  reconfigure(now: number, previous?: Authorization, next?: Authorization) {
    const carry =
      previous &&
      next &&
      next.revision === previous.revision + 1 &&
      backgroundAllowed(previous) &&
      backgroundAllowed(next) &&
      hash(previous.selection.automation) !== hash(next.selection.automation) &&
      grantBoundary(previous) === grantBoundary(next);
    const revoked: Pick<Mandate, "domain" | "id">[] = [];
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
  // A server acknowledgement takes precedence over an interrupted local checkpoint.
  delivery(m: Mandate, key: string): MandateStatus | undefined {
    const action =
      m.grant.operation === "compose_and_send_mail"
        ? mailOccurrenceAction(m.id, key)
        : hash("mandate-file", m.id, key);
    const row = this.db
      .prepare(
        "SELECT json_extract(data,'$.status') status FROM actions WHERE json_extract(data,'$.action')=? AND (json_extract(data,'$.submitted')=1 OR json_extract(data,'$.status')='unknown') ORDER BY rowid DESC LIMIT 1"
      )
      .get(action);
    if (!row) return;
    const status = String(row.status);
    return status === "verified" || status === "accepted" || status === "rejected" ? status : "unknown";
  }
  results(domain: LiteDomain, noticeAt?: number) {
    return this.db
      .prepare(
        "SELECT id,occurrence,data FROM mandate_checks WHERE json_extract(data,'$.domain')=? AND json_extract(data,'$.completed')=1 AND (? IS NULL OR (json_extract(data,'$.notify')=1 AND coalesce(json_extract(data,'$.retryAt'),0)<=?)) ORDER BY json_extract(data,'$.until') DESC,rowid DESC"
      )
      .all(domain, noticeAt ?? null, noticeAt ?? null)
      .map((row) => {
        const c = JSON.parse(String(row.data)) as Checkpoint;
        return {
          id: String(row.id),
          key: String(row.occurrence),
          until: new Date(c.until!).toISOString(),
          summary: resultNames[c.result!],
        };
      });
  }
  pendingNotice(now: number) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM mandate_checks WHERE json_extract(data,'$.notify')=1 AND coalesce(json_extract(data,'$.retryAt'),0)<=? LIMIT 1"
      )
      .get(now);
  }
  delayNotice(id: string, key: string, now: number) {
    this.db
      .prepare("UPDATE mandate_checks SET data=json_set(data,'$.retryAt',?) WHERE id=? AND occurrence=?")
      .run(now + 30 * 60000, id, key);
  }
  acknowledge(id: string, key: string) {
    this.db
      .prepare("UPDATE mandate_checks SET data=json_remove(data,'$.notify') WHERE id=? AND occurrence=?")
      .run(id, key);
  }
  expire(now: number) {
    for (const row of this.db.prepare("SELECT data FROM mandates WHERE data<>''").all()) {
      const m = JSON.parse(String(row.data)) as Mandate;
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
          .all(m.id);
        for (const row of rows) {
          const occurrence = String(row.occurrence);
          const prior: Checkpoint = JSON.parse(String(row.data));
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
      .prepare("DELETE FROM mandate_checks WHERE id IN (SELECT id FROM mandates WHERE expires<?) ")
      .run(now - 30 * 86400000);
    this.db.prepare("DELETE FROM mandates WHERE expires<?").run(now - 30 * 86400000);

    this.db.prepare("UPDATE mandates SET data='' WHERE data<>'' AND expires<=?").run(now);
  }
  progress(id: string, occurrence: string): Checkpoint | undefined {
    const row = this.db
      .prepare("SELECT data FROM mandate_checks WHERE id=? AND occurrence=?")
      .get(id, occurrence);
    return row && JSON.parse(String(row.data));
  }
  save(id: string, occurrence: string, checkpoint: Checkpoint) {
    check(!this.progress(id, occurrence)?.completed, "本次委托已经处理");
    this.db
      .prepare(
        "INSERT INTO mandate_checks VALUES (?,?,?) ON CONFLICT(id,occurrence) DO UPDATE SET data=excluded.data"
      )
      .run(id, occurrence, JSON.stringify(checkpoint));
  }
}
