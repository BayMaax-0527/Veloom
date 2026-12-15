import { survivingEdition } from "./LibrarySurvivors.js";
import { memberSources } from "./LibraryAffinity.js";
import { z } from "zod";
import {
  authorityMap,
  check,
  clearIdentity,
  date,
  hash,
  key,
  unique,
  type Binding,
  type Grant,
} from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import type { Observation } from "./Evidence.js";
import type { Journal } from "./Journal.js";
import {
  available,
  backupKey,
  backupMark,
  bindClaim,
  type Entry,
  documentId,
  headers,
  limits,
  paragraphText,
  type Paragraph,
  type Manifest,
  readableHeads,
  signature,
  trimVersions,
  type StoredClaim,
} from "./LibraryStorage.js";

const tag = z.string().regex(/^[0-9a-f]{32}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const id = z.string().regex(/^doc:[0-9a-f]{32}$/);
const label = z.string().max(256);
const positive = z.number().int().positive();
const pointer = z.strictObject({ id: tag, revision: positive, digest });
const paragraph = pointer.extend({
  text: z.string().max(limits.volume),
  refs: z.array(tag).max(5000),
  human: z.boolean(),
  period: label.optional(),
  topic: label.optional(),
  pattern: z.boolean().optional(),
  members: z.array(tag).max(5000).optional(),
});
const version = z.strictObject({
  id,
  title: label.min(1).max(200),
  domain: z.enum(["work", "personal"]),
  group: label,
  topic: label,
  role: z.enum(["domain", "entity", "case", "matter", "playbook"]),
  note: label,
  author: z.enum(["model", "human", "decision"]),
  createdAt: z.iso.datetime(),
  revision: positive,
  parts: z.array(pointer).max(25001),
});
const record = z.strictObject({
  ref: tag,
  origin: tag,
  start: z.number().int().nonnegative(),
  end: positive.max(256000),
  seal: digest,
  source: label.min(1).optional(),
  when: z.iso.datetime().optional(),
});
const packed = z.strictObject({
  archived: z.strictObject({ asOf: z.iso.datetime(), owner: tag }).optional(),
  id,
  slot: tag,
  scope: tag,
  physical: tag,
  source: label.min(1),
  volume: positive,
  members: z
    .array(z.strictObject({ source: label.min(1), authority: tag, physical: tag }))
    .min(1)
    .max(160),
  priority: z.number().int().min(0).max(100),
  state: z.enum(["current", "history"]),
  versions: z.array(version).min(1).max(105),
  nodes: z.array(paragraph),
  references: z.array(record).min(1),
  suppressed: z.array(z.strictObject({ anchor: tag, signature: digest })),
});
export const libraryPayload = z.array(packed);
export type Packed = z.infer<typeof packed>;
const pin = (p: { id: string; revision: number }) => key(p.id, p.revision);
type LiveProof = Pick<StoredClaim, "evidence" | "authority" | "physical" | "archiveProof">;
function proof({ evidence: e, archiveProof }: LiveProof) {
  return {
    ref: e.id,
    origin: e.origin,
    start: e.start,
    end: e.end,
    ...(archiveProof ?? {
      source: e.source,
      when: e.when,
      seal: hash(e.source, e.origin, e.version, e.locator, e.when, e.quote),
    }),
  };
}

// Export only the manifests and the paragraphs they actually use. Never embed the raw
// quotation, account credentials, a grant, an active task or an unsealed recovery record.
export function packLibrary(db: CoreDatabase, subset?: ReadonlySet<string>): Packed[] {
  return readableHeads(db)
    .filter((h) => !subset || subset.has(h.id))
    .map((h) => packRecord(db, h));
}

// Only packLibrary is an export path. This private snapshot also lets the
// reauthorization path check a sealed local page without exposing any text.
function packRecord(db: CoreDatabase, h: Entry): Packed {
  const { id, slot, scope, physical, source, volume, priority, state } = h;
  const versions = db.items<Manifest>(
    "SELECT data FROM library_versions WHERE document=? ORDER BY revision",
    id
  );
  const keys = new Set(versions.flatMap((v) => v.parts.map(pin)));
  const nodes = db
    .items<Paragraph>("SELECT data FROM library_nodes WHERE document=? ORDER BY anchor,revision", id)
    .filter((p) => keys.has(pin(p)));
  const refs = unique(nodes.flatMap((p) => p.refs));
  const references = db
    .items<StoredClaim>(
      "SELECT data FROM library_claims WHERE scope=? AND ref IN " +
        "(SELECT value FROM json_each(?)) ORDER BY ref",
      scope,
      JSON.stringify(refs)
    )
    .map(proof);
  const suppressed = db.sql
    .prepare("SELECT anchor,signature FROM library_hidden WHERE document=? ORDER BY anchor")
    .all(id)
    .map((r) => ({ anchor: String(r.anchor), signature: String(r.signature) }));
  check(references.length === refs.length && references.length, "缺少文档恢复所需的验证信息");
  const archived = backupMark(db, id);
  return {
    id,
    slot,
    scope,
    physical,
    source,
    volume,
    priority,
    state,
    versions,
    nodes,
    references,
    suppressed,
    members: memberSources(db, id),
    ...(archived ? { archived } : {}),
  };
}

export function checkLibraryPayload(items: Packed[]) {
  check(unique(items.map((h) => h.id)).length === items.length, "记忆文档标识重复");
  for (const h of items) {
    check(
      h.id === documentId(h.scope, h.slot, h.volume) &&
        unique(h.members.map((m) => m.source)).length === h.members.length,
      "文档恢复身份无效"
    );
    check(
      h.references.every((r) => !r.source || h.members.some((m) => m.source === r.source)) &&
        (!h.archived || (h.state === "history" && h.source === "backup:" + h.scope)),
      "备份来源与文档归属不一致"
    );
    const nodes = new Map(h.nodes.map((p) => [pin(p), p]));
    const sources = new Set(h.references.map((r) => r.ref));
    const used = new Set<string>();
    check(
      nodes.size === h.nodes.length &&
        sources.size === h.references.length &&
        h.references.every((r) => r.end > r.start),
      "文档段落或引文重复"
    );
    for (const p of nodes.values())
      check(
        signature(p) === p.digest &&
          (p.human || p.refs.length > 0) &&
          p.refs.length === unique(p.refs).length &&
          p.refs.every((r) => sources.has(r)),
        "段落校验或来源定位不匹配"
      );
    const first = h.versions[0];
    for (const [i, v] of h.versions.entries()) {
      check(
        v.id === h.id &&
          v.domain === first.domain &&
          (!i || v.revision > h.versions[i - 1].revision) &&
          unique(v.parts.map((p) => p.id)).length === v.parts.length,
        "文档修订号或归属不一致"
      );
      const parts = v.parts.map((r) => {
        const p = nodes.get(pin(r));
        check(p && r.revision <= v.revision && p.digest === r.digest, "缺少文档段落版本");
        used.add(pin(p));
        return p;
      });
      check(paragraphText(parts).length <= limits.volume, "恢复文档超过单篇上限");
    }
    check(used.size === nodes.size, "存在无法定位的文档片段");
  }
}
export function stageLibraryRestore(db: CoreDatabase, items: Packed[]) {
  for (const h of items)
    db.run("INSERT INTO library_recovery VALUES(?,?,?)", h.id, h.physical, JSON.stringify(h));
}

export function withholdLibrary(db: CoreDatabase, withdrawn: Binding[]) {
  for (const scope of authorityMap(withdrawn).values()) {
    db.run(
      "UPDATE library_heads SET held=-1 WHERE source!='backup:'||scope AND (scope=? OR id IN (SELECT document FROM library_members WHERE authority=?))",
      scope,
      scope
    );
    db.run("DELETE FROM library_coverage WHERE scope=?", scope);
  }
}
// Revision validation is independent. A replaced version of the same source
// cannot be active at the same time as its successor. Require every proof of
// each restored version, keep all other versions sealed and never splice a
// subset of paragraphs into a user's edition.
function revisionSubset(h: Packed, versions: Packed["versions"]): Packed {
  const keys = new Set(versions.flatMap((v) => v.parts.map(pin)));
  const nodes = h.nodes.filter((p) => keys.has(pin(p)));
  const refs = new Set(nodes.flatMap((p) => p.refs));
  // A version with no current quotes is gated on every retained proof.
  // A sealed subset must never weaken that condition when split off.
  const anchored = new Set(nodes.filter((n) => n.refs.length).map(pin));
  const empty = versions.some((v) => !v.parts.some((p) => anchored.has(pin(p))));
  return {
    ...h,
    versions,
    nodes,
    references: empty ? h.references : h.references.filter((r) => refs.has(r.ref)),
  };
}
function verifiedEditions(h: Packed, live: ReadonlyMap<string, LiveProof>) {
  const checked = new Set(
    h.references
      .filter((r) => {
        const c = live.get(r.ref);
        return (
          c &&
          h.members.some(
            (m) => m.source === c.evidence.source && m.authority === c.authority && m.physical === c.physical
          ) &&
          !c.archiveProof &&
          (!r.source || r.source === c.evidence.source) &&
          (!r.when || r.when === c.evidence.when) &&
          r.origin === c.evidence.origin &&
          r.start === c.evidence.start &&
          r.end === c.evidence.end &&
          r.seal === proof(c).seal
        );
      })
      .map((r) => r.ref)
  );
  if (!checked.size) return [];
  const nodes = new Map(h.nodes.map((p) => [pin(p), p]));
  return h.versions.filter((v) => {
    const refs = v.parts.flatMap((p) => nodes.get(pin(p))!.refs);
    return refs.length ? refs.every((r) => checked.has(r)) : checked.size === h.references.length;
  });
}
function releaseHistory(
  db: CoreDatabase,
  grant: Grant,
  confirmed: ReadonlySet<string>,
  item: Packed,
  h: Entry
) {
  if (
    item.scope !== h.scope ||
    h.physical !== item.physical ||
    h.held ||
    item.source !== h.source ||
    !item.members.every(
      (m) => confirmed.has(m.source) && authorityMap(db.auth.bindings).get(m.source) === m.authority
    )
  )
    return;
  const live = new Map<string, StoredClaim>();
  for (const c of db.items<StoredClaim>(
    "SELECT c.data FROM library_claims c JOIN originals o ON o.id=c.origin " +
      "WHERE c.scope=? AND o.active=1 AND o.seen=? AND c.ref IN (SELECT value FROM json_each(?))",
    h.scope,
    grant.generation,
    JSON.stringify(item.references.map((r) => r.ref))
  ))
    live.set(c.evidence.id, c);
  const found = new Set(
    db.sql
      .prepare("SELECT revision FROM library_versions WHERE document=?")
      .all(h.id)
      .map((r) => Number(r.revision))
  );
  const saved = verifiedEditions(item, live).filter((v) => v.revision < h.revision && !found.has(v.revision));
  if (saved.length) {
    for (const p of revisionSubset(item, saved).nodes) {
      const row = db.sql
        .prepare("SELECT digest FROM library_nodes WHERE document=? AND anchor=? AND revision=?")
        .get(h.id, p.id, p.revision);
      check(!row || row.digest === p.digest, "历史段落身份发生冲突");
      if (!row)
        db.run(
          "INSERT INTO library_nodes VALUES(?,?,?,?,?)",
          h.id,
          p.id,
          p.revision,
          p.digest,
          JSON.stringify(p)
        );
    }
    for (const v of saved) {
      db.run("INSERT INTO library_versions VALUES(?,?,?)", h.id, v.revision, JSON.stringify(v));
      found.add(v.revision);
    }
  }
  // An edition leaves the sealed store once. Do not let a backup repopulate
  // revisions that the live retention policy subsequently trimmed.
  const pending = item.versions.filter((v) => !found.has(v.revision));
  if (!pending.length) db.run("DELETE FROM library_recovery WHERE id=?", h.id);
  else if (pending.length !== item.versions.length)
    db.run(
      "UPDATE library_recovery SET data=? WHERE id=?",
      JSON.stringify(revisionSubset(item, pending)),
      h.id
    );
  if (saved.length) trimVersions(db, h.id);
}
export function releaseLibrary(db: CoreDatabase, grant: Grant, confirmed: ReadonlySet<string>) {
  const staged = headers(db).filter((h) => h.held === grant.generation);
  for (const h of staged) {
    const allowed = authorityMap(db.auth.bindings);
    check(
      allowed.get(h.source) === h.scope &&
        memberSources(db, h.id).every(
          (m) => confirmed.has(m.source) && allowed.get(m.source) === m.authority
        ) &&
        (h.state === "history" || h.chars <= available(db, h)),
      "重新授权的文档超过容量或已失效"
    );
    db.run("UPDATE library_heads SET held=0 WHERE id=?", h.id);
  }
  // Older revisions unlock only at successful signed publication. They never
  // replace the head or become a source of a task, even after a later edit.
  for (const item of db.items<Packed>("SELECT data FROM library_recovery")) {
    const h = readableHeads(db, item.id, true)[0];
    if (h) releaseHistory(db, grant, confirmed, item, h);
  }
}
export function importRecord(db: CoreDatabase, h: Packed, generation: number) {
  if (h.archived) {
    check(!generation && h.source === "backup:" + h.scope && h.state === "history", "备份不能成为实时依据");
    db.set(backupKey(h.id), h.archived);
  }
  const v = h.versions.at(-1)!;
  const nodes = new Map(h.nodes.map((p) => [pin(p), p]));
  const current = v.parts.map((p) => nodes.get(pin(p))!);
  const chars = paragraphText(current).length;
  check(h.state === "history" || chars <= available(db), "待恢复文档超过活跃容量，已保持封存");
  db.run(
    `INSERT INTO library_heads(id,scope,source,physical,slot,volume,revision,chars,updated,priority,state,held)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    h.id,
    h.scope,
    h.source,
    h.physical,
    h.slot,
    h.volume,
    v.revision,
    chars,
    date(v.createdAt),
    h.priority,
    h.state,
    generation
  );
  for (const m of h.members)
    db.run("INSERT INTO library_members VALUES(?,?,?,?)", h.id, m.source, m.authority, m.physical);
  for (const p of h.nodes)
    db.run(
      "INSERT INTO library_nodes VALUES(?,?,?,?,?)",
      h.id,
      p.id,
      p.revision,
      p.digest,
      JSON.stringify(p)
    );
  for (const p of current) {
    db.run("INSERT INTO library_current VALUES(?,?,?,?)", h.id, p.id, p.revision, p.digest);
    for (const ref of p.refs) db.run("INSERT INTO library_index VALUES(?,?,?,?)", h.id, p.id, h.scope, ref);
  }
  for (const version of h.versions)
    db.run("INSERT INTO library_versions VALUES(?,?,?)", h.id, version.revision, JSON.stringify(version));
  for (const item of h.suppressed)
    db.run("INSERT INTO library_hidden VALUES(?,?,?)", h.id, item.anchor, item.signature);
}

// Re-enter the exact home of a verified edition even if its current
// paragraphs no longer cite its primary channel. No match on title or topic.
export function recoveryHomes(journal: Journal, facts: Observation[], assignment: Map<Observation, string>) {
  const { db } = journal;
  const held = headers(db).filter((h) => h.held);
  const staged = db.items<Packed>(
    "SELECT data FROM library_recovery WHERE id NOT IN (SELECT id FROM library_heads)"
  );
  if (!held.length && !staged.length) return;
  const auth = db.auth;
  const confirmed = journal.verifiedSources();
  const bindings = new Map(auth.bindings.map((b) => [b.source, b]));
  const allowed = authorityMap(
    auth.bindings.filter(
      (b) => confirmed.has(b.source) && !b.localOnly && !auth.selection.paused?.includes(b.source)
    )
  );
  const live = new Map<string, LiveProof>();
  for (const f of facts) {
    const b = bindings.get(f.original.source),
      authority = allowed.get(f.original.source);
    if (b && authority) live.set(f.view.id, { authority, physical: clearIdentity(b), evidence: f.view });
  }
  const targets = new Map<string, Set<string>>();
  for (const h of held)
    if (
      allowed.get(h.source) === h.scope &&
      memberSources(db, h.id).every((m) => allowed.get(m.source) === m.authority)
    )
      staged.push(packRecord(db, h));
  for (const item of staged) {
    const b = bindings.get(item.source);
    if (
      !b ||
      allowed.get(b.source) !== item.scope ||
      clearIdentity(b) !== item.physical ||
      item.versions[0].domain !== b.domain ||
      !item.members.every((m) => allowed.get(m.source) === m.authority)
    )
      continue;
    const editions = verifiedEditions(item, live);
    if (editions.at(-1)?.revision !== item.versions.at(-1)?.revision) continue;
    for (const { ref } of revisionSubset(item, editions).references) {
      const group = targets.get(ref) ?? new Set<string>();
      group.add(item.source);
      targets.set(ref, group);
    }
  }
  for (const f of facts) {
    const target = targets.get(f.view.id);
    if (target?.size === 1) assignment.set(f, [...target][0]);
  }
}

function mergeVerifiedParts<T>(rows: T[], identify: (row: T) => string | number): T[] {
  const entries = new Map<string | number, T>();
  for (const r of rows) {
    const id = identify(r);
    const prior = entries.get(id);
    check(!prior || hash(prior) === hash(r), "文档恢复版本发生冲突");
    entries.set(id, r);
  }
  return [...entries.values()];
}

// Imports interrupted before publication and locally withdrawn pages are
// equally untrusted. Keep only verified versions on the visible side.
function sealOlderEditions(db: CoreDatabase, local: Packed, verified: Packed["versions"]) {
  const known = new Set(verified.map((v) => v.revision));
  const missing = local.versions.filter((v) => !known.has(v.revision));
  if (!missing.length) return;
  const rest = revisionSubset(local, missing);
  const prior = db.get<Packed>("SELECT data FROM library_recovery WHERE id=?", local.id);
  if (prior) {
    check(
      prior.scope === rest.scope && prior.physical === rest.physical && prior.source === rest.source,
      "历史版本所属来源不一致"
    );
    rest.versions = mergeVerifiedParts([...prior.versions, ...rest.versions], (v) => v.revision).sort(
      (a, b) => a.revision - b.revision
    );
    rest.nodes = mergeVerifiedParts([...prior.nodes, ...rest.nodes], pin);
    rest.references = mergeVerifiedParts([...prior.references, ...rest.references], (r) => r.ref);
    rest.members = mergeVerifiedParts([...prior.members, ...rest.members], (m) => m.source);
  }
  db.run(
    "INSERT INTO library_recovery VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
    local.id,
    local.physical,
    JSON.stringify(rest)
  );
  db.run(
    "DELETE FROM library_versions WHERE document=? AND revision IN (SELECT value FROM json_each(?))",
    local.id,
    JSON.stringify(missing.map((v) => v.revision))
  );
  trimVersions(db, local.id);
}

// The current run may use reverified paragraphs, but observers, snapshots and exports
// must not see them until the final signed read commits. A cancelled grant never unlocks a page.
export function verifyLibraryRestore(
  journal: Journal,
  grant: Grant,
  b: Binding,
  scope: string,
  live: ReadonlyMap<string, StoredClaim>
) {
  const { db } = journal;
  if (!journal.verifiedSources().has(b.source)) return;
  const physical = clearIdentity(b);
  const allowed = authorityMap(db.auth.bindings);
  const valid = (m: Packed["members"][number]) =>
    allowed.get(m.source) === m.authority && journal.verifiedSources().has(m.source);
  const held = headers(db).filter((h) => h.held && h.scope === scope && h.physical === physical);
  for (const h of held) {
    if (!memberSources(db, h.id).every(valid)) continue;
    const local = packRecord(db, h);
    const versions = verifiedEditions(local, live);
    if (versions.at(-1)?.revision !== h.revision) continue;
    sealOlderEditions(db, local, versions);
    db.run("UPDATE library_heads SET held=? WHERE id=?", grant.generation, h.id);
  }
  const items = db.items<Packed>("SELECT data FROM library_recovery WHERE physical=?", physical);
  for (const h of items) {
    if (
      h.source !== b.source ||
      h.scope !== scope ||
      h.versions[0].domain !== b.domain ||
      !h.members.every(valid) ||
      headers(db, h.id).length
    )
      continue;
    const versions = verifiedEditions(h, live);
    if (versions.at(-1)?.revision !== h.versions.at(-1)?.revision) continue;
    const verified = revisionSubset(h, versions);
    if (verified.references.length) importRecord(db, verified, grant.generation);
  }
}

export function libraryClearSet(db: CoreDatabase, bindings: Binding[]) {
  const physical = unique(bindings.map(clearIdentity));
  const scopes = unique([
    ...authorityMap(bindings).values(),
    ...headers(db)
      .filter((h) => physical.includes(h.physical))
      .map((h) => h.scope),
  ]);
  const matched = headers(db).filter(
    (h) => scopes.includes(h.scope) || memberSources(db, h.id).some((m) => physical.includes(m.physical))
  );
  const sealed = db.sql
    .prepare(
      "SELECT id,data FROM library_recovery WHERE physical IN (SELECT value FROM json_each(?)) " +
        "OR EXISTS(SELECT 1 FROM json_each(data,'$.members') m WHERE json_extract(m.value,'$.physical') IN (SELECT value FROM json_each(?)))"
    )
    .all(JSON.stringify(physical), JSON.stringify(physical));
  const copy = readableHeads(db)
    .filter((h) => matched.some((m) => m.id === h.id))
    .map((h) => h.id);
  return { matched, scopes, sealed, copy, physical };
}

export function eraseLibrary(db: CoreDatabase, selection: ReturnType<typeof libraryClearSet>) {
  const removed = new Set(selection.physical);
  const occupied = new Set([
    ...headers(db)
      .filter((h) => !selection.copy.includes(h.id))
      .map((h) => h.id),
    ...db.sql
      .prepare("SELECT id FROM library_recovery")
      .all()
      .map((r) => String(r.id)),
  ]);
  const keep = selection.matched
    .filter((h) => selection.copy.includes(h.id))
    .map((h) => survivingEdition(db, packRecord(db, h), removed, occupied));
  for (const item of selection.sealed) db.run("DELETE FROM library_recovery WHERE id=?", item.id);
  for (const h of selection.matched) {
    db.run("DELETE FROM library_heads WHERE id=?", h.id);
    db.run("DELETE FROM meta WHERE id=?", backupKey(h.id));
    if (h.source === "backup:" + h.scope) db.run("DELETE FROM library_claims WHERE scope=?", h.scope);
  }
  db.run(
    "DELETE FROM library_claims WHERE json_extract(data,'$.physical') IN (SELECT value FROM json_each(?))",
    JSON.stringify(selection.physical)
  );
  for (const scope of selection.scopes) {
    db.run("DELETE FROM library_heads WHERE scope=?", scope);
    db.run("DELETE FROM library_claims WHERE scope=?", scope);
    db.run("DELETE FROM library_coverage WHERE scope=?", scope);
  }
  for (const edition of keep)
    if (edition) {
      const { item, claims, uses, promises } = edition;
      for (const claim of claims) bindClaim(db, item.scope, claim);
      importRecord(db, item, 0);
      for (const p of promises)
        db.run(
          "INSERT INTO hand_commitments VALUES(?,?,?,?,?,?,?)",
          item.id,
          p.anchor,
          p.revision,
          p.digest,
          p.owner,
          p.authored,
          p.sentences
        );
      for (const u of uses)
        db.run(
          "INSERT INTO library_uses VALUES(?,?,?,?,?)",
          u.context,
          item.id,
          u.anchor,
          u.revision,
          u.digest
        );
    }
}
