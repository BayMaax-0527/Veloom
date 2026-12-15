import type { CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import { authorityMap, check, key } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import {
  content,
  type Entry,
  limits,
  loadParts,
  manifest,
  paragraphText,
  readableHeads,
  type StoredClaim,
  writeVersion,
} from "./LibraryStorage.js";
import { expires } from "./MemoryRecall.js";
import { day, entries, fadedPrefix, protectedIds } from "./MemoryStore.js";

// All times are host-supplied. A read, a model's priority, a replay or a clock
// rollback cannot turn the signed 30-day input window into eviction candidates.
const recent = 30 * day;
const ideaLife = 90 * day;
const ordinaryLife = 180 * day;
const longLife = 365 * day;
const choices = "libraryChoices:";
const pair = (a: string, b: string) => a + "\0" + b;
const writableAuthorities = (db: CoreDatabase) => {
  const { bindings, selection } = db.auth;
  return authorityMap(bindings.filter((b) => !b.localOnly && !selection.paused?.includes(b.source)));
};

// A previous edition, including a title-only edit, still belongs to the user.
// Keep the suppression ledger, decision records and staged restore independent
// of the authorship of the latest version.
function protectedPages(db: CoreDatabase, now: number, maintaining?: Set<string>) {
  const locked = new Set(
    db.sql
      .prepare(`SELECT document FROM library_requests
    UNION SELECT document FROM library_hidden
    UNION SELECT id FROM library_recovery
    UNION SELECT document FROM library_versions WHERE json_extract(data,'$.author') IS NOT 'model'
    UNION SELECT document FROM library_nodes WHERE json_extract(data,'$.human') IS NOT 0`)
      .all()
      .map((r) => String(r.document))
  );
  const hot = new Set<string>();
  const linked = new Set<string>();
  const pinned = new Set<string>();
  const retired = new Set<string>();
  const ideas = new Set<string>();
  const faded = new Set<string>();
  const suspended = new Set<string>();
  const contexts = protectedIds(db);
  const memory = entries(db);
  for (const m of memory) {
    if (m.retiredAt || expires(m, memory, now) <= now) continue;
    if (m.kind === "idea" && m.proof) ideas.add(m.proof);
    if (["idea", "goal", "preference", "correction"].includes(m.kind)) contexts.add(m.matter);
  }
  for (const row of db.sql
    .prepare(`SELECT DISTINCT matter FROM requests
    UNION SELECT context FROM duties UNION SELECT context FROM duty_queue
    UNION SELECT matter FROM revisions WHERE json_extract(data,'$.author') IS NOT 'model'
      OR json_extract(data,'$.fromSnapshot')=1
    UNION SELECT json_extract(e.value,'$.id') FROM meta,json_each(meta.value,'$.entries') e WHERE meta.id='sealed'`)
    .iterate()) {
    contexts.add(String(row.matter));
  }
  // A staged judgment can have a duty and paragraph pins before it has a
  // published matter. Do not rely on library_uses alone in this transaction.
  for (const r of db.sql
    .prepare(`SELECT json_extract(p.value,'$.id') AS id FROM
    (SELECT data FROM duties UNION ALL SELECT data FROM duty_queue UNION ALL SELECT data FROM duty_outputs) d,
    json_each(d.data,'$.documentRefs') p`)
    .iterate())
    locked.add(String(r.id));
  const expired = db.sql.prepare("SELECT 1 FROM meta WHERE id=? AND CAST(value AS INTEGER)>?");
  const links = db.sql
    .prepare(`SELECT u.context,u.document,u.anchor,m.state,m.basis
    FROM library_uses u LEFT JOIN matters m ON m.id=u.context`)
    .all();
  for (const r of links) {
    const id = String(r.document),
      context = String(r.context);
    if (maintaining && !maintaining.has(id)) suspended.add(context);
    if (maintaining?.has(id) && !r.state && !contexts.has(context) && !locked.has(id)) {
      // Carry forward the actual expiry of a retired idea. Rewording the same
      // original must not reset its clock. Never persist a second ledger.
      if (expired.get(fadedPrefix + key(context), now)) faded.add(pair(id, String(r.anchor)));
      db.run("DELETE FROM library_uses WHERE context=? AND document=? AND anchor=?", context, id, r.anchor);
      continue;
    }
    linked.add(id);
    pinned.add(pair(id, String(r.anchor)));
    if (r.state !== "history" || r.basis || contexts.has(context)) hot.add(id);
  }
  // A concluded question releases only its own claims. A later question
  // in the same document has no such link and remains protected.
  for (const r of db.sql
    .prepare(`SELECT u.document,ref.value AS ref
      FROM library_uses u JOIN matters m ON m.id=u.context
      JOIN library_current p ON p.document=u.document AND p.anchor=u.anchor
        AND p.revision=u.revision AND p.digest=u.digest,
      json_each(m.data,'$.documentRefs') pin, json_each(pin.value,'$.refs') ref
      WHERE m.state='history' AND m.basis='' AND json_extract(pin.value,'$.id')=u.document
        AND json_extract(pin.value,'$.anchor')=u.anchor AND json_extract(pin.value,'$.revision')=u.revision
        AND json_extract(pin.value,'$.digest')=u.digest`)
    .iterate())
    retired.add(pair(String(r.document), String(r.ref)));
  return { locked, hot, linked, pinned, ideas, contexts, faded, suspended, retired };
}
type Protection = ReturnType<typeof protectedPages>;

// Preserve operative norms and ongoing work regardless of age. The writer
// assigns priority 74 to formal rules/requirements. A later paragraph can raise
// the page priority, so also check the exact supporting language.
const rule =
  /制度|管理办法|规范|规程|规则|细则|职责|术语表|指标字典|准则|正式(?:生效|执行|实施|发布|规定)|统一(?:规定|要求)|(?:定义|口径|流程|标准|公式)(?:是|按|为|指|须|不得|应当|必须|采用)/;
const revoked = /已(?:经)?(?:取消|撤销|废止|停止执行|失效|作废|撤回)|不再适用/;
function ongoing(c: StoredClaim, retired: boolean) {
  const e = c.evidence;
  if (["decision", "appointment"].includes(e.type) || (!retired && ["request", "open"].includes(e.type)))
    return true;
  if (e.type === "idea" || revoked.test(e.quote)) return false;
  return !!e.effective || rule.test(e.title) || rule.test(e.quote);
}

interface Page {
  h: Entry;
  at: number;
  score: number;
  protected: boolean;
  linked: boolean;
  stale: Set<string>;
}
function examine(
  db: CoreDatabase,
  h: Entry,
  p: Protection,
  now: number,
  allowed: ReadonlyMap<string, string>
): Page | undefined {
  if (p.locked.has(h.id) || h.updated > now) return;
  const v = manifest(db, h);
  if (
    v.author !== "model" ||
    !(Date.parse(v.createdAt) <= now) ||
    v.role === "entity" ||
    v.role === "playbook" ||
    v.role === "matter"
  )
    return;
  const parts = loadParts(db, v);
  if (
    !parts.length ||
    parts.some((part) => part.human || !part.refs.length) ||
    paragraphText(parts).length !== h.chars
  )
    return;
  const facts = new Map<string, StoredClaim>();
  let at = h.updated;
  let protect = p.hot.has(h.id) || h.priority === 74;
  for (const row of db.sql
    .prepare(`SELECT c.ref,c.occurred,c.data FROM library_claims c
    WHERE c.scope=? AND c.ref IN (SELECT ref FROM library_index WHERE document=? AND scope=?)`)
    .iterate(h.scope, h.id, h.scope)) {
    const c: StoredClaim = JSON.parse(String(row.data));
    if (
      allowed.get(c.evidence.source) !== c.authority ||
      c.evidence.id !== row.ref ||
      Date.parse(c.evidence.when) !== row.occurred ||
      Number(row.occurred) > now
    )
      return;
    facts.set(String(row.ref), c);
    at = Math.max(at, Number(row.occurred));
    protect ||= ongoing(c, p.retired.has(pair(h.id, c.evidence.id))) || p.ideas.has(c.evidence.id);
  }
  const stale = new Set<string>();
  for (const part of parts) {
    if (!part.refs.every((ref) => facts.has(ref))) return;
    const anchor = pair(h.id, part.id);
    if (
      !part.pattern &&
      !p.pinned.has(anchor) &&
      part.refs.every((ref) => {
        const e = facts.get(ref)!.evidence;
        return (
          e.type === "idea" &&
          !p.ideas.has(ref) &&
          (p.faded.has(anchor) || Date.parse(e.when) <= now - ideaLife)
        );
      })
    )
      stale.add(part.id);
  }
  // At most two dozen points of age decay. Under equal pressure an older,
  // less consequential account yields first. No frequency/read-count bonus.
  const score = h.priority - Math.min(24, Math.floor((now - at) / recent));
  return { h, at, score, protected: protect, linked: p.linked.has(h.id), stale };
}
const byValue = (a: Page, b: Page) => a.score - b.score || a.at - b.at || a.h.id.localeCompare(b.h.id);

function archive(db: CoreDatabase, h: Entry, now: number) {
  // Only the head changes. Its timestamp starts the cold interval. The
  // original occurrence, version, evidence pins and audit history do not move.
  const result = db.run(
    "UPDATE library_heads SET state='history',updated=? WHERE id=? AND revision=? AND held=0 AND state='current'",
    now,
    h.id,
    h.revision
  );
  check(result.changes === 1, "待归档的文档已变化");
}

/** Call in the same transaction as the write, before its normal available()
 * check. Never displace even a single article unless the whole write fits.
 * An impossible reservation leaves the caller's capacity error unchanged. */
export function reserveLibrary(db: CoreDatabase, head: Entry, chars: number, now: number) {
  check(db.sql.isTransaction && Number.isSafeInteger(now), "文库容量调整须与文档写入一起提交");
  if (
    head.state !== "current" ||
    head.held ||
    !Number.isSafeInteger(chars) ||
    chars <= 0 ||
    chars > limits.volume
  )
    return;
  const totals = db.sql
    .prepare(`SELECT count(*) AS n,coalesce(sum(chars),0) AS total FROM library_heads
    WHERE state='current' AND held=0 AND id!=?`)
    .get(head.id)!;
  let pages = Number(totals.n) + 1 - limits.active,
    space = Number(totals.total) + chars - limits.total;
  if (pages <= 0 && space <= 0) return;
  const allowed = writableAuthorities(db);
  if (allowed.get(head.source) !== head.scope) return;
  const protectedSet = protectedPages(db, now);
  const list: Page[] = [];
  for (const h of readableHeads(db, undefined, true)) {
    if (h.id === head.id || h.state !== "current" || h.updated >= now - recent || protectedSet.hot.has(h.id))
      continue;
    const entry = examine(db, h, protectedSet, now, allowed);
    if (entry && !entry.protected && entry.at < now - recent) list.push(entry);
  }
  const victims: Page[] = [];
  for (const item of list.sort(byValue)) {
    victims.push(item);
    pages--;
    space -= item.h.chars;
    if (pages <= 0 && space <= 0) {
      for (const { h } of victims) archive(db, h, now);
      return;
    }
  }
}

function removeStaleChoices(db: CoreDatabase, protectedSet: Protection) {
  const owner = db.auth.selection.name;
  const rows = db.sql
    .prepare(`SELECT t.id,t.value,m.state,
    (SELECT json_group_array(json_extract(e.value,'$.id')) FROM json_each(m.data,'$.evidence') e) AS ids FROM meta t
    LEFT JOIN matters m ON m.id=substr(t.id,?) WHERE t.id GLOB 'libraryChoices:*'`)
    .all(choices.length + 1);
  for (const r of rows) {
    const id = String(r.id).slice(choices.length);
    if (
      r.state === "restricted" ||
      protectedSet.suspended.has(id) ||
      (!r.state && protectedSet.contexts.has(id))
    )
      continue;
    const previous: { owner: string; choices: CoreProposal[] } = JSON.parse(String(r.value));
    // A matching option may be needed again after editing a paragraph. Keep
    // the cache while its cited facts remain in the same current reading.
    const ids = new Set<string>(JSON.parse(String(r.ids)));
    const keep =
      r.state &&
      r.state !== "history" &&
      previous?.owner === owner &&
      Array.isArray(previous.choices) &&
      previous.choices.some(
        (p) => p.kind === "decision" && p.refs?.length && p.refs.every((ref) => ids.has(ref))
      );
    if (!keep) db.run("DELETE FROM meta WHERE id=?", r.id);
  }
}

function releaseClaims(db: CoreDatabase, allowed: ReadonlyMap<string, string>) {
  const unused = new Map<string, [string, string]>();
  const scopes = new Set(allowed.values());
  for (const r of db.sql
    .prepare(`SELECT c.scope,c.ref,json_extract(c.data,'$.authority') authority,
    json_extract(c.data,'$.evidence.source') source
    FROM library_claims c WHERE NOT EXISTS (SELECT 1 FROM library_index i WHERE i.scope=c.scope AND i.ref=c.ref)
    AND NOT EXISTS (SELECT 1 FROM originals o WHERE o.id=c.origin AND o.active=1)`)
    .iterate()) {
    if (!scopes.has(String(r.scope)) || allowed.get(String(r.source)) !== r.authority) continue;
    const scope = String(r.scope),
      ref = String(r.ref);
    unused.set(pair(scope, ref), [scope, ref]);
  }
  if (!unused.size) return;
  // Every retained node counts, not just the current index. Backups validate
  // historical edits against their original claims, including hidden text.
  for (const r of db.sql
    .prepare(`SELECT h.scope,j.value AS ref FROM library_nodes n
    JOIN library_heads h ON h.id=n.document, json_each(n.data,'$.refs') j
    UNION ALL SELECT json_extract(r.data,'$.scope'),json_extract(i.value,'$.ref')
    FROM library_recovery r,json_each(r.data,'$.references') i`)
    .iterate()) {
    unused.delete(pair(String(r.scope), String(r.ref)));
  }
  const discard = db.sql.prepare("DELETE FROM library_claims WHERE scope=? AND ref=?");
  for (const [scope, ref] of unused.values()) discard.run(scope, ref);
}

function forgetMachinePage(db: CoreDatabase, h: Entry) {
  check(
    db.run(
      "DELETE FROM library_heads WHERE id=? AND held=0 AND revision=? AND state=?",
      h.id,
      h.revision,
      h.state
    ).changes === 1,
    "待清理的文档已变化"
  );
}

/** Run only at successful full completion, after maintainMemory. No raw
 * original, user file, approval, duty or independent matter is deleted here. */
export function maintainLibrary(db: CoreDatabase, now: number) {
  check(db.sql.isTransaction && Number.isSafeInteger(now), "文库维护须与完整更新一起提交");
  const heads = readableHeads(db, undefined, true);
  const protection = protectedPages(db, now, new Set(heads.map((h) => h.id)));
  const allowed = writableAuthorities(db);
  const cold: Page[] = [];
  for (const h of heads) {
    const entry = examine(db, h, protection, now, allowed);
    if (!entry) continue;
    if (entry.stale.size) {
      const v = manifest(db, h);
      const kept = loadParts(db, v).filter((p) => !entry.stale.has(p.id));
      if (!kept.length) {
        if (!entry.protected && !entry.linked) forgetMachinePage(db, h);
        continue;
      }
      const { id, topic, title, group, domain, role } = v;
      writeVersion(
        db,
        h,
        { id, topic, title, group, domain, role },
        kept.map(content),
        "model",
        now,
        "未获新依据的设想已淡出"
      );
      entry.at = now;
    }
    if (entry.protected) continue;
    if (h.state === "current") {
      if (entry.at > now - (h.priority <= 62 ? ordinaryLife : longLife)) continue;
      archive(db, h, now);
      h.state = "history";
      entry.at = now;
    }
    if (!entry.linked) cold.push(entry);
  }
  // Keep an independent, bounded cold budget for expendable machine pages.
  // References, manual edits and authority holds never consume live capacity
  // once cold and cannot be displaced by this budget.
  let count = cold.length,
    chars = cold.reduce((total, page) => total + page.h.chars, 0);
  // Count this pass's reservations too. Retire an older cold page before
  // sacrificing the opportunity to review a freshly archived article.
  const order = (page: Page) => (page.at <= now - longLife ? 0 : page.at === now ? 2 : 1);
  for (const page of cold.sort((a, b) => order(a) - order(b) || byValue(a, b))) {
    if (page.at > now - longLife && count <= limits.active && chars <= limits.total) continue;
    forgetMachinePage(db, page.h);
    count--;
    chars -= page.h.chars;
  }
  removeStaleChoices(db, protection);
  releaseClaims(db, allowed);
}
