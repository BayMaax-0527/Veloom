import type {
  CoreRevision,
  DocumentReference,
  EvidenceView,
  LibraryDocument,
} from "../../../shared/src/LoomCoreTypes.js";
import { authorityMap, check, date, hash, iso, key, requireItem, unique } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { markDisclosures } from "./Disclosure.js";
import type { LibraryHistory } from "./LibraryDraft.js";

export type Paragraph = LibraryDocument["paragraphs"][number];
export type Content = Omit<Paragraph, "revision" | "digest">;
export type Pointer = Pick<Paragraph, "id" | "revision" | "digest">;
export type CatalogHeader = Pick<LibraryDocument, "id" | "title" | "role" | "group" | "topic" | "domain">;
export interface Manifest extends CatalogHeader, Omit<CoreRevision, "body"> {
  parts: Pointer[];
}
export interface Entry {
  id: string;
  scope: string;
  source: string;
  physical: string;
  slot: string;
  volume: number;
  revision: number;
  chars: number;
  updated: number;
  priority: number;
  state: "current" | "history";
  held: number;
}
export interface BackupMark {
  asOf: string;
  owner: string;
}
export const backupKey = (id: string) => "backupDocument:" + id;
export const backupMark = (db: CoreDatabase, id: string) =>
  db.get<BackupMark>("SELECT value data FROM meta WHERE id=?", backupKey(id));
export interface StoredClaim {
  archiveProof?: { seal: string; source?: string; when?: string };
  authority: string;
  physical: string;
  label: Omit<LibraryHistory["record"], "evidence">;
  evidence: EvidenceView;
}
export const limits = { active: 300, total: 1_000_000, volume: 50_000, simplify: 35_000 };
export const documentId = (scope: string, slot: string, volume: number) =>
  "doc:" + key("memory", scope, slot, volume);
export const paragraphText = (p: readonly Pick<Content, "text">[]) => p.map((s) => s.text).join("\n\n");
export const pointer = ({ id, revision, digest }: Paragraph): Pointer => ({ id, revision, digest });
export const asReference = (id: string, part: Paragraph, refs = part.refs): DocumentReference => ({
  id,
  anchor: part.id,
  revision: part.revision,
  digest: part.digest,
  refs: unique(refs).sort(),
});
export function content(p: Content): Content {
  return {
    id: p.id,
    text: p.text,
    human: p.human,
    refs: unique(p.refs).sort(),
    ...(p.period ? { period: p.period } : {}),
    ...(p.topic ? { topic: p.topic } : {}),
    ...(p.pattern ? { pattern: true } : {}),
    ...(p.members?.length ? { members: p.members } : {}),
  };
}
export const signature = (p: Content) => hash(content(p));
// Deletion belongs to the evidence version, even when the last text was
// edited by hand or a later synthesis would choose slightly different words.
export const suppression = (p: Content) => hash("deleted", p.id, unique(p.refs).sort());

export function headers(db: CoreDatabase, id?: string): Entry[] {
  return db.sql
    .prepare("SELECT * FROM library_heads WHERE (? IS NULL OR id=?) ORDER BY updated DESC,id")
    .all(id ?? null, id ?? null) as unknown as Entry[];
}
export function readableHeads(db: CoreDatabase, id?: string, forReasoning = false, run?: number) {
  const auth = db.auth;
  const allowed = authorityMap(
    auth.bindings.filter((b) => !b.localOnly && (!forReasoning || !auth.selection.paused?.includes(b.source)))
  );
  const restricted = new Set(
    db.sql
      .prepare("SELECT document,source,authority FROM library_members WHERE (? IS NULL OR document=?)")
      .all(id ?? null, id ?? null)
      .filter((r) => allowed.get(String(r.source)) !== r.authority)
      .map((r) => String(r.document))
  );
  return headers(db, id).filter((h) => {
    if (h.id !== documentId(h.scope, h.slot, h.volume)) return false;
    if (h.source === "backup:" + h.scope)
      return !forReasoning && !h.held && h.state === "history" && !!backupMark(db, h.id);
    return (
      !restricted.has(h.id) && (!h.held || (!!run && h.held === run)) && allowed.get(h.source) === h.scope
    );
  });
}
export function manifest(db: CoreDatabase, h: Entry, revision = h.revision) {
  const v = requireItem(
    db.get<Manifest>("SELECT data FROM library_versions WHERE document=? AND revision=?", h.id, revision),
    "文档版本已失效，请刷新后核对"
  );
  check(v.id === h.id && v.revision === revision, "文档索引不一致");
  return v;
}
export function loadParts(db: CoreDatabase, v: Manifest): Paragraph[] {
  const parts = db.items<Paragraph>(
    `SELECT n.data FROM json_each(?) j JOIN library_nodes n ON n.document=?
    AND n.anchor=json_extract(j.value,'$.id') AND n.revision=json_extract(j.value,'$.revision') ORDER BY j.key`,
    JSON.stringify(v.parts),
    v.id
  );
  check(
    parts.length === v.parts.length &&
      parts.every(
        (p, i) =>
          p.id === v.parts[i].id &&
          p.revision === v.parts[i].revision &&
          p.digest === v.parts[i].digest &&
          signature(p) === p.digest
      ),
    "文档段落与索引不一致，请从历史核对"
  );
  return parts;
}
export function asRevision(v: Manifest, parts: Paragraph[]): CoreRevision {
  const { id, title, author, revision, createdAt, note } = v;
  return { id, title, author, revision, createdAt, note, body: paragraphText(parts) };
}
export function libraryHistory(db: CoreDatabase, id: string) {
  const h = requireItem(readableHeads(db, id)[0], "文档已撤回或无权读取");
  return db
    .items<Manifest>("SELECT data FROM library_versions WHERE document=? ORDER BY revision", id)
    .map((v) => asRevision(v, loadParts(db, v)));
}

export function projectDocument(db: CoreDatabase, h: Entry): LibraryDocument {
  const v = manifest(db, h);
  const paragraphs = loadParts(db, v);
  const entries = db.items<StoredClaim>(
    `SELECT c.data FROM library_claims c WHERE c.scope=? AND c.ref IN
    (SELECT ref FROM library_index WHERE document=?) ORDER BY c.occurred,c.ref`,
    h.scope,
    h.id
  );
  const evidence = entries.map((c) => c.evidence);
  const byId = new Set(evidence.map((e) => e.id));
  check(
    paragraphs.every((p) => p.refs.every((ref) => byId.has(ref))),
    "文档依据已变化，请更新后重试"
  );
  const contextIds = db.sql
    .prepare(`SELECT DISTINCT u.context FROM library_uses u JOIN matters m ON m.id=u.context
    WHERE u.document=? AND m.state!='restricted' ORDER BY u.context`)
    .all(h.id)
    .map((r) => String(r.context));
  const doc: LibraryDocument = {
    ...asRevision(v, paragraphs),
    role: v.role,
    domain: v.domain,
    period: "",
    group: v.group,
    topic: v.topic,
    paragraphs,
    evidence,
    contextIds,
    matterIds: [],
    status: h.state,
    decisions: [],
    links: [],
    unknowns: [],
    reasons: [],
    proposals: [],
    conclusion: "",
    ...(h.chars >= limits.simplify ? { compactReview: true } : {}),
  };
  const archived = h.source === "backup:" + h.scope && backupMark(db, h.id);
  // A hash and an offset are provenance, not readable evidence. Keep them
  // with the backup and out of all paths that inspect or export originals.
  if (archived) {
    doc.archivedAt = archived.asOf;
    doc.evidence = [];
    doc.localReadingOnly = true;
    doc.note = "备份于 " + archived.asOf.slice(0, 10) + "，仅供历史参考";
  } else if (!evidence.length)
    doc.retainedSources = db.sql
      .prepare("SELECT source FROM library_members WHERE document=? ORDER BY source")
      .all(h.id)
      .map((r) => String(r.source));
  markDisclosures(doc, db.auth.selection.rules);
  return doc;
}

// The budget covers live text only. Retired volumes retain their own evidence and provenance.
// Never turn an active human paragraph into collateral damage to make space for another article.
export function available(db: CoreDatabase, existing?: Entry) {
  const totals = db.sql
    .prepare(`SELECT count(*) AS n,coalesce(sum(chars),0) AS total FROM library_heads
    WHERE state='current' AND held=0 AND id!=?`)
    .get(existing?.id ?? "")!;
  if (Number(totals.n) >= limits.active) return 0;
  return Math.min(limits.volume, limits.total - Number(totals.total));
}
export function trimVersions(db: CoreDatabase, id: string) {
  // The first verified edition can be later than version 1 after partial
  // recovery. A page cleared by its owner still needs one proof to back up.
  // Immutable nodes make unchanged paragraphs across title edits cost one copy.
  db.run(
    `DELETE FROM library_versions WHERE document=? AND revision NOT IN
    (SELECT revision FROM library_versions WHERE document=? ORDER BY revision DESC LIMIT 24)
    AND revision NOT IN (SELECT revision FROM library_versions WHERE document=? AND json_extract(data,'$.author')!='model'
      ORDER BY revision DESC LIMIT 80)
    AND revision!=coalesce((SELECT v.revision FROM library_versions v WHERE v.document=? AND EXISTS(
      SELECT 1 FROM json_each(v.data,'$.parts') p JOIN library_nodes n ON n.document=v.document
      AND n.anchor=json_extract(p.value,'$.id') AND n.revision=json_extract(p.value,'$.revision')
      WHERE json_array_length(n.data,'$.refs')>0) ORDER BY v.revision LIMIT 1),1)`,
    id,
    id,
    id,
    id
  );
  db.run(
    `DELETE FROM library_nodes AS n WHERE document=? AND NOT EXISTS(
    SELECT 1 FROM library_versions v,json_each(v.data,'$.parts') p WHERE v.document=n.document
      AND json_extract(p.value,'$.id')=n.anchor AND json_extract(p.value,'$.revision')=n.revision)
    AND NOT EXISTS(SELECT 1 FROM library_uses u WHERE u.document=n.document AND u.anchor=n.anchor AND u.revision=n.revision)`,
    id
  );
}
export function writeVersion(
  db: CoreDatabase,
  h: Entry,
  header: CatalogHeader,
  sections: Content[],
  author: Manifest["author"],
  now: number,
  note: string
) {
  check(
    db.sql.isTransaction && h.id === header.id && h.id === documentId(h.scope, h.slot, h.volume),
    "文档写入范围错误"
  );
  const prior = h.revision ? manifest(db, h) : undefined;
  const old = new Map(prior?.parts.map((p) => [p.id, p]));
  const changes = new Set<string>();
  const parts: Pointer[] = sections.map((part) => {
    const digest = signature(part);
    const previous = old.get(part.id);
    if (previous?.digest === digest) return previous;
    changes.add(part.id);
    // A restored paragraph must never revive an old approval, even if its text is identical.
    const revision = previous ? previous.revision + 1 : h.revision + 1;
    return { id: part.id, digest, revision };
  });
  check(
    header.title.trim() &&
      header.title.length <= 200 &&
      unique(parts.map((p) => p.id)).length === parts.length &&
      sections.every((s) => /^[a-f0-9]{32}$/.test(s.id) && (s.human || !!s.refs.length)),
    "段落编号重复或来源缺失"
  );
  const keep = new Set(parts.map((p) => p.id));
  for (const id of old.keys()) if (!keep.has(id)) changes.add(id);
  if (prior && header.title === prior.title && hash(prior.parts) === hash(parts))
    return { v: prior, changes };
  const chars = paragraphText(sections).length;
  check(
    chars <= limits.volume && (h.state === "history" || h.held || chars <= available(db, h)),
    "活跃文档容量不足，已保留原文和处理断点"
  );
  const v: Manifest = { ...header, revision: h.revision + 1, author, createdAt: iso(now), note, parts };
  if (!h.revision)
    db.run(
      `INSERT INTO library_heads
    (id,scope,source,physical,slot,volume,revision,chars,updated,priority,state,held) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      h.id,
      h.scope,
      h.source,
      h.physical,
      h.slot,
      h.volume,
      v.revision,
      chars,
      now,
      h.priority,
      h.state,
      h.held
    );
  else {
    const row = db.run(
      "UPDATE library_heads SET revision=?,chars=?,updated=?,priority=?,state=? WHERE id=? AND revision=?",
      v.revision,
      chars,
      now,
      h.priority,
      h.state,
      h.id,
      h.revision
    );
    check(row.changes === 1, "文档已由其他窗口更新");
  }
  for (const id of changes) db.run("DELETE FROM library_current WHERE document=? AND anchor=?", v.id, id);
  for (const [i, point] of parts.entries()) {
    if (!changes.has(point.id)) continue;
    const p: Paragraph = { ...content(sections[i]), ...point };
    db.run(
      "INSERT INTO library_nodes VALUES(?,?,?,?,?)",
      v.id,
      p.id,
      p.revision,
      p.digest,
      JSON.stringify(p)
    );
    db.run("INSERT INTO library_current VALUES(?,?,?,?)", v.id, p.id, p.revision, p.digest);
    for (const ref of p.refs) {
      db.run("INSERT INTO library_index VALUES(?,?,?,?)", v.id, p.id, h.scope, ref);
      const c = requireItem(
        db.get<StoredClaim>("SELECT data FROM library_claims WHERE scope=? AND ref=?", h.scope, ref)
      );
      db.run(
        "INSERT OR IGNORE INTO library_members VALUES(?,?,?,?)",
        v.id,
        c.evidence.source,
        c.authority,
        c.physical
      );
      check(
        db.sql
          .prepare("SELECT 1 FROM library_members WHERE document=? AND source=? AND authority=?")
          .get(v.id, c.evidence.source, c.authority),
        "文档不能继承另一个账号的原文或修订"
      );
    }
  }
  db.run("INSERT INTO library_versions VALUES(?,?,?)", v.id, v.revision, JSON.stringify(v));
  if (v.revision > 24) trimVersions(db, h.id);
  Object.assign(h, { revision: v.revision, chars, updated: now });
  return { v, changes };
}

export function libraryScopeProof(db: CoreDatabase, scope: string) {
  const allowed = readableHeads(db, undefined, true)
    .filter((h) => h.scope === scope && h.state === "current")
    .map((h) => h.id);
  return db.items<StoredClaim>(
    `SELECT data FROM library_claims WHERE scope=? AND ref IN
    (SELECT ref FROM library_index WHERE scope=? AND document IN (SELECT value FROM json_each(?)))
    ORDER BY occurred,ref`,
    scope,
    scope,
    JSON.stringify(allowed)
  );
}
export function bindClaim(db: CoreDatabase, scope: string, c: StoredClaim) {
  const { label, evidence: e } = c;
  const saved = db.get<StoredClaim>("SELECT data FROM library_claims WHERE scope=? AND ref=?", scope, e.id);
  if (saved) {
    check(
      saved.authority === c.authority &&
        saved.evidence.origin === e.origin &&
        saved.evidence.version === e.version &&
        saved.evidence.quote === e.quote &&
        saved.evidence.start === e.start &&
        saved.evidence.end === e.end &&
        saved.evidence.source === e.source,
      "文档引文定位发生冲突"
    );
    if (hash(saved) === hash(c)) return;
  }
  db.run(
    `INSERT INTO library_claims VALUES(?,?,?,?,?,?) ON CONFLICT(scope,ref) DO UPDATE SET
    record=excluded.record,data=excluded.data`,
    scope,
    e.id,
    label.id,
    e.origin,
    date(e.when),
    JSON.stringify(c)
  );
}
