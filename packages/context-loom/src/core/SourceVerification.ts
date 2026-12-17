import { dayMs, remainingOriginals, windowStart, type StoredCoverage } from "./WindowAging.js";
import { date, type Binding } from "./Contracts.js";
import type { Journal } from "./Journal.js";

class UnverifiedSource extends Error {}
function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new UnverifiedSource(reason);
}

const ISOLATED_WORKSPACE_GAP =
  /^(.+?) · (?:此格式暂未读取|不跟随链接|文件过大、链接或非常规文件|只读取了可提取的正文.*)$/;
const ISOLATED_MAIL_GAP =
  /^UID (\d+) (?:邮件过大，正文未读取|附件较大，已仅核实邮件正文部分|日期或正文不完整)$/;

export function allowsIsolatedNonTargetGaps(
  binding: Binding,
  gaps: readonly string[],
  citedObjects?: ReadonlySet<string>
): boolean {
  if (!gaps.length) return false;
  if (binding.category === "workspace") {
    return gaps.every((gap) => {
      const m = ISOLATED_WORKSPACE_GAP.exec(gap);
      return !!m && !citedObjects?.has(m[1]);
    });
  }
  if (binding.category === "mail") {
    return gaps.every((gap) => {
      const m = ISOLATED_MAIL_GAP.exec(gap);
      if (!m) return false;
      const uid = m[1];
      if (!citedObjects) return true;
      for (const obj of citedObjects) {
        if (obj === uid || obj.endsWith("/" + uid)) return false;
      }
      return true;
    });
  }
  return false;
}

/** The latest run touching this source must itself have finished successfully for this
 * source. Filtering by success in SQL would silently skip a newer interrupted read.
 * Item-isolated non-target gaps (e.g. an unrelated binary/symlink in workspace or an
 * unrelated >512KB attachment email in inbox) do not lock out verified siblings,
 * while sent-folder checks, unclosed pagination, and structural scan errors always fail closed. */
export function sourceRead(
  journal: Journal,
  revision: number,
  binding: Binding,
  citedObjects?: ReadonlySet<string>
) {
  const { db } = journal;
  const { source } = binding;
  const incomplete = "相关来源未完整读取或核对，请先更新该来源";
  const last = db.sql
    .prepare(`SELECT r.generation, r.id, json_extract(r.data,'$.scopeRevision') AS scope,
      json_extract(r.data,'$.startedAt') AS started, json_extract(r.data,'$.status') AS outcome,
      json_extract(r.data,'$.stage') AS stage, json_extract(s.value,'$.status') AS status,
      json_extract(s.value,'$.pages') AS pages
    FROM runs r, json_each(r.data,'$.sources') s WHERE json_extract(s.value,'$.source')=?
    ORDER BY r.generation DESC LIMIT 1`)
    .get(source);
  const read = db.get<StoredCoverage>("SELECT data FROM coverage WHERE id=?", source);
  const cleanComplete = Boolean(
    last && last.status === "complete" && read && read.status === "complete" && !read.gaps.length
  );
  const isolatedPartial = Boolean(
    !cleanComplete &&
      last &&
      last.status === "partial" &&
      read &&
      read.status === "partial" &&
      allowsIsolatedNonTargetGaps(binding, read.gaps, citedObjects)
  );
  check(
    !db.auth.selection.paused?.includes(source) &&
      last &&
      last.scope === revision &&
      last.stage === "S4" &&
      (last.outcome === "completed" || last.outcome === "partial") &&
      Number(last.pages) > 0 &&
      read &&
      read.source === source &&
      read.category === binding.category &&
      (cleanComplete || isolatedPartial) &&
      !read.next &&
      read.fingerprint &&
      /^[a-f0-9]{64}$/.test(read.fingerprint) &&
      read.until === last.started,
    incomplete
  );
  const now = journal.now();
  const from = date(read.from),
    until = date(read.until);
  check(
    from === date(windowStart(read.until)) && until <= now && until > now - 30 * dayMs,
    "相关来源的核验时窗不完整或已过期，请更新后重试"
  );
  const generation = Number(last.generation);
  // Page details rotate after ten generations. Never borrow an older receipt simply
  // because the clock, endpoint or last page content happens to match.
  const newest = Number(db.sql.prepare("SELECT max(generation) AS n FROM runs").get()?.n);
  if (generation >= newest - 9) {
    const proof = isolatedPartial
      ? db.sql
          .prepare(`SELECT count(*) AS pages, count(*) FILTER (
          WHERE json_extract(data,'$.next')=''
            AND json_extract(data,'$.from')=? AND json_extract(data,'$.until')=?
            AND json_extract(data,'$.fingerprint')=? AND json_array_length(data,'$.gaps')>0
          ) AS closed FROM receipts WHERE source=? AND json_extract(data,'$.run')=?`)
          .get(read.from, read.until, read.fingerprint, source, last.id)
      : db.sql
          .prepare(`SELECT count(*) AS pages, count(*) FILTER (
          WHERE json_extract(data,'$.complete')=1 AND json_extract(data,'$.next')=''
            AND json_extract(data,'$.from')=? AND json_extract(data,'$.until')=?
            AND json_extract(data,'$.fingerprint')=? AND json_array_length(data,'$.gaps')=0
          ) AS closed FROM receipts WHERE source=? AND json_extract(data,'$.run')=?`)
          .get(read.from, read.until, read.fingerprint, source, last.id);
    check(proof?.pages === last.pages && proof.closed === 1, incomplete);
  }
  // A retained listing must still describe every active original, including an empty sent folder.
  const rows = db.sql
    .prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE o.seen!=?
      OR NOT EXISTS (SELECT 1 FROM blocks b WHERE b.parent=o.id)
      OR EXISTS (SELECT 1 FROM blocks b WHERE b.parent=o.id AND b.result IS NULL)) AS pending
    FROM originals o WHERE o.source=? AND o.active=1`)
    .get(generation, source);
  check(rows?.total === remainingOriginals(read, generation, now) && rows.pending === 0, incomplete);
  return { generation, from, until };
}

// Projections suppress unverified alternatives. Never turn a storage failure into a missing draft.
export function checkedSource(
  journal: Journal,
  revision: number,
  binding: Binding,
  citedObjects?: ReadonlySet<string>
) {
  try {
    return sourceRead(journal, revision, binding, citedObjects);
  } catch (error) {
    if (!(error instanceof UnverifiedSource)) throw error;
    return undefined;
  }
}
