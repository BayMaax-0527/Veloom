import { GLOBAL_LOOM_ID } from "../../../shared/src/LoomTypes.js";
import {
  captureFingerprint,
  check,
  clearIdentity,
  date,
  key,
  type Binding,
  type Grant,
  type Original,
  type ReadIndex,
  type ReadPage,
} from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { windowStart } from "./WindowAging.js";

const marker = (b: Binding) => "captureThrough:" + key(b.source, b.fingerprint);
const get = (db: CoreDatabase, id: string) => db.get<number>("SELECT value AS data FROM meta WHERE id=?", id);

/** Content-free bounds, scoped to the effective reading permission. The erasure
 * boundary deliberately spans both domains and every attachment permission. */
export function captureBounds(db: CoreDatabase, b: Binding): ReadIndex["capture"] {
  if (
    b.category !== "capture" ||
    b.account !== GLOBAL_LOOM_ID ||
    b.source !== "capture:" + b.domain ||
    !db.auth.selection.captures ||
    b.fingerprint !== captureFingerprint(b.account, b.domain, db.auth.selection.captureAttachments)
  )
    return;
  const cleared = Math.max(
    get(db, "captureClearedAt") ?? 0,
    db.get<{ at: number }>("SELECT value AS data FROM meta WHERE id=?", "clear:v1:" + clearIdentity(b))?.at ??
      0
  );
  const through = Math.max(cleared, get(db, marker(b)) ?? 0);
  check(Number.isSafeInteger(cleared) && Number.isSafeInteger(through), "速记归纳进度无效");
  return { cleared, through };
}

export function checkCapturePage(db: CoreDatabase, b: Binding, page: ReadPage) {
  const end = page.captureThrough;
  if (end === undefined) return (_o: Original) => false;
  const bounds = captureBounds(db, b);
  check(
    bounds && Number.isSafeInteger(end) && end >= bounds.through && end <= date(page.until),
    "速记补录范围无效"
  );
  return (o: Original) =>
    date(o.when) > bounds.through &&
    date(o.when) <= end &&
    /^(cap_[a-f0-9]{12}|asset:[a-f0-9]{32})$/.test(o.object) &&
    /^\d{4}-\d\d-\d\d#cap_[a-f0-9]{12}$/.test(o.locator) &&
    o.origin === key(b.source, o.object) &&
    !o.calendar &&
    !o.mail;
}

/** Advance only after the source's last page and the memory write have both
 * completed. The original date remains untouched, including on a later retry. */
export function settleCaptures(db: CoreDatabase, grant: Grant) {
  let more = false;
  for (const b of db.auth.bindings) {
    if (b.category !== "capture" || !captureBounds(db, b)) continue;
    const row = db.sql
      .prepare(
        "SELECT json_extract(data,'$.captureThrough') AS until FROM receipts " +
          "WHERE source=? AND json_extract(data,'$.run')=? AND json_extract(data,'$.next')=''"
      )
      .get(b.source, grant.runId);
    if (typeof row?.until !== "number") continue;
    const unfinished = db.sql
      .prepare(
        "SELECT 1 FROM blocks b JOIN originals o ON o.id=b.parent " +
          "WHERE o.source=? AND o.active=1 AND o.seen=? AND b.result IS NULL LIMIT 1"
      )
      .get(b.source, grant.generation);
    if (unfinished) continue;
    db.set(marker(b), row.until);
    more ||= row.until < date(windowStart(grant.asOf));
  }
  return more;
}
