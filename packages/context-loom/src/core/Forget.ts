import { check, clearIdentity, hash, key, type Binding } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";

export type ClearImpact = {
  revision: number;
  sources: string[];
  seal: string;
};

const prefix = "clear:v1:";
const recentCalendar = "clearedCalendarCandidates:";
const day = 86_400_000;

type EventMarker = [signature: string, content: string, busy: boolean, expires: number];
type Watermark = { at: number; until: number; events?: EventMarker[] };

const watermark = (db: CoreDatabase, b: Binding) =>
  db.get<Watermark>("SELECT value data FROM meta WHERE id=?", prefix + clearIdentity(b));
const calendarCandidates = (db: CoreDatabase, b: Binding) =>
  db.get<{ events: EventMarker[] }>(
    "SELECT value data FROM meta WHERE id=?",
    recentCalendar + clearIdentity(b)
  )?.events ?? [];

function validateScope(db: CoreDatabase, sources: string[], revision: number) {
  const auth = db.auth;
  const bindings = auth.bindings.filter((b) => sources.includes(b.source));
  check(
    auth.revision === revision && sources.length && bindings.length === sources.length,
    "该来源的授权已改变"
  );
  const scopes = new Set(bindings.map(clearIdentity));
  check(
    scopes.size === 1 &&
      !auth.bindings.some((b) => scopes.has(clearIdentity(b)) && !sources.includes(b.source)),
    "请同时核对同一来源的其他名称和读取范围"
  );
  return { auth, bindings };
}

export function sourceImpact(db: CoreDatabase, sources: string[], revision: number): ClearImpact {
  const { auth } = validateScope(db, sources, revision);
  return {
    revision,
    sources: [...sources],
    seal: hash(auth, sources),
  };
}

function saveWatermark(db: CoreDatabase, bindings: Binding[], now: number) {
  const first = bindings[0];
  const prior = watermark(db, first);
  const at = Math.max(now, prior?.at ?? now);
  const next: Watermark = { at, until: at + 30 * day };
  if (first.category === "calendar") {
    const events = [...(prior?.events ?? []), ...calendarCandidates(db, first)].filter((row) => row[3] >= at);
    if (events.length) {
      next.events = events;
      next.until = Math.max(at + 37 * day, events[0]?.[3] ?? 0);
    }
    db.run("DELETE FROM meta WHERE id=?", recentCalendar + clearIdentity(first));
  }
  if (first.category === "cli" || first.category === "mcp")
    db.set("taskClearedAt:" + clearIdentity(first), at);
  if (first.category === "capture") db.set("captureClearedAt", at);
  db.set(prefix + clearIdentity(first), next);
}

export function resetClearWatermark(db: CoreDatabase, source: string, revision: number) {
  db.tx(() => {
    const auth = db.auth;
    check(auth.revision === revision, "该来源的授权已改变，请刷新后再试");
    const target = auth.bindings.find((b) => b.source === source);
    check(target, "该来源尚未授权，无法重置清除记录");
    const cid = clearIdentity(target);
    const matched = auth.bindings.filter((b) => clearIdentity(b) === cid);
    db.run("DELETE FROM meta WHERE id=?", prefix + cid);
    db.run("DELETE FROM meta WHERE id=?", recentCalendar + cid);
    db.run("DELETE FROM meta WHERE id=?", "taskClearedAt:" + cid);
    for (const b of matched) {
      db.run("DELETE FROM meta WHERE id=?", "forget:" + key(b.source, b.fingerprint));
      if (b.category === "capture") db.run("DELETE FROM meta WHERE id=?", "captureClearedAt");
    }
  });
}

export function forgetInTransaction(
  db: CoreDatabase,
  removed: Binding[],
  expected: ClearImpact,
  now: number
) {
  check(
    db.sql.isTransaction &&
      expected.sources.length === removed.length &&
      expected.sources.every((s) => removed.some((b) => b.source === s)),
    "清除范围不匹配"
  );
  const current = sourceImpact(db, expected.sources, expected.revision);
  check(current.seal === expected.seal, "确认期间资料已有变化，请重新检查");
  saveWatermark(db, removed, now);
}
