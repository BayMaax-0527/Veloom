import type { CoreDocument, CoreRevision } from "../../../shared/src/LoomCoreTypes.js";
import { authorityMap, date, key } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { markDisclosures } from "./Disclosure.js";
import type { Matter } from "./Evidence.js";
import type { Journal } from "./Journal.js";
import { importRecord, type Packed } from "./LibraryBackup.js";
import { backupMark, bindClaim, documentId, loadParts, manifest, type Entry } from "./LibraryStorage.js";
import { matchesOwnerKey, normalize } from "./MemoryStore.js";
import type { SnapshotBody } from "./Snapshot.js";

type Saved = NonNullable<SnapshotBody["archivedEntries"]>[number];
const ledgerId = (v: Saved) => "backup:" + key("judgment", v.owner, v.entry);
const versions = (id: string, items: Packed["versions"]) => items.map((v) => ({ ...v, id }));

// An explicit restore imports memories, never an external source or a live
// materialization of the old action. A new scope guarantees that an original,
// even if it returns later with the same ref, cannot satisfy an archive pin.
function restorePage(db: CoreDatabase, page: Packed, owner: string, time?: string) {
  const last = page.versions.at(-1)!;
  const archived = page.archived ?? { owner, asOf: time ?? last.createdAt };
  const scope = key(
    "archive",
    archived.owner,
    page.slot,
    page.volume,
    page.members,
    versions("", page.versions),
    page.references,
    page.suppressed
  );
  const id = documentId(scope, page.slot, page.volume);
  // An existing, possibly edited, local copy wins over the same imported
  // edition. Restoring an archive of an archive does not nest it.
  if (backupMark(db, id)) return;
  const h: Packed = {
    ...page,
    id,
    scope,
    archived,
    source: "backup:" + scope,
    state: "history",
    versions: versions(id, page.versions),
  };
  for (const r of h.references) {
    // Older backups kept only the proof hash and byte range. An unknown
    // contributor is never treated as independent on a later source clear.
    const member = h.members.find((m) => m.source === r.source) ?? h.members[0];
    const { group, topic, domain } = last;
    const { ref, origin, start, end, ...archiveProof } = r;
    bindClaim(db, scope, {
      authority: member.authority,
      physical: member.physical,
      archiveProof,
      label: { domain, group, topic, id: key(scope, ref), period: "" },
      evidence: {
        id: ref,
        source: member.source,
        origin,
        start,
        end,
        when: r.when ?? last.createdAt,
        type: "archive",
        version: "",
        locator: "",
        positions: [],
        actor: "",
        title: "",
        quote: "",
        subject: "",
        attribute: "",
        value: "",
        effective: "",
      },
    });
  }
  importRecord(db, h, 0);
}

export function savedEntries(db: CoreDatabase) {
  return db.items<Saved>("SELECT value data FROM meta WHERE id GLOB 'backup:*' ORDER BY id");
}
export function restoreArchive(db: CoreDatabase, data: SnapshotBody) {
  const owner = key(normalize(data.profile.name));
  for (const page of data.library ?? []) restorePage(db, page, owner, data.takenAt);
  const current = data.entries.map((entry) => ({
    entry,
    owner,
    asOf: data.takenAt ?? entry.history.at(-1)!.createdAt,
  }));
  for (const saved of [...(data.archivedEntries ?? []), ...current]) {
    db.run("INSERT OR IGNORE INTO meta VALUES(?,?)", ledgerId(saved), JSON.stringify(saved));
  }
}

export function archivedImpact(db: CoreDatabase, physical: ReadonlySet<string>, tags: ReadonlySet<string>) {
  return savedEntries(db)
    .filter(
      ({ entry: e }) =>
        e.clearScopes?.some((s) => physical.has(s)) ||
        e.history.some((v) => v.authorities.some((t) => tags.has(t)))
    )
    .map((item) => ({ id: ledgerId(item), item }));
}

// This local history is projected *after* calculating actions, notices, briefs,
// live document links and the longitudinal view. No attempt ID or execution
// hint is reconstructed, even if a backup contains an edited preview.
export function historyEntries(db: CoreDatabase): CoreDocument[] {
  return savedEntries(db).map((item) => {
    const { domain, period, group, topic, history } = item.entry;
    const { revision, title, body, createdAt, author } = history.at(-1)!;
    const doc: CoreDocument = {
      id: ledgerId(item),
      domain,
      period,
      group,
      topic,
      revision,
      title,
      body,
      createdAt,
      author,
      note: "备份于 " + item.asOf.slice(0, 10) + "，仅供历史参考",
      status: "history",
      evidence: [],
      links: [],
      proposals: [],
      decisions: [],
      unknowns: [],
      conclusion: "",
      reasons: [],
    };
    markDisclosures(doc, db.auth.selection.rules);
    return doc;
  });
}

export function entryHistory(db: CoreDatabase, id: string): CoreRevision[] | undefined {
  if (!/^backup:[0-9a-f]{32}$/.test(id)) return;
  const item = db.get<Saved>("SELECT value data FROM meta WHERE id=?", id);
  if (!item || ledgerId(item) !== id) return;
  return item.entry.history.map(({ title, body, author, createdAt, revision, note, editedPreview }) => ({
    id,
    title,
    body,
    author,
    createdAt,
    revision,
    note,
    ...(editedPreview ? { editedPreview } : {}),
  }));
}

// Only augment an already-authorized inference about a new, verified fact.
// This is an unnumbered historical hint, never evidence, an owner's note,
// a duty or a basis for delivery. Keep the prompt small and scene-specific.
export function backupHistory(journal: Journal, matter: Matter, at: string) {
  const hints: Array<{ asOf: string; recordedAt: string; text: string }> = [];
  const { db } = journal;
  const auth = db.auth;
  const domain = matter.facts[0]?.original.domain;
  if (!auth.engine || !domain || !matter.topic.trim()) return hints;
  const run = journal.visibleProgress();
  const isRecheckAt = Boolean(run && !run.sources?.length && journal.lastRead()?.startedAt === at);
  if (
    !run ||
    run.status !== "running" ||
    run.scopeRevision !== auth.revision ||
    (run.startedAt !== at && !isRecheckAt)
  )
    return hints;
  const verified = journal.verifiedSources();
  const paused = new Set(auth.selection.paused);
  const authorized = authorityMap(
    auth.bindings.filter(
      (b) => !b.localOnly && b.domain === domain && !paused.has(b.source) && verified.has(b.source)
    )
  );
  if (!matter.facts.every((f) => authorized.has(f.original.source) && f.original.domain === domain))
    return hints;
  const expected = normalize(matter.topic);
  const org = normalize(matter.group);
  const now = date(at);
  const seen = new Set<string>();
  function add(asOf: string, recordedAt: string, text: string) {
    if (hints.length >= 3 || !text.trim() || date(asOf) > now || date(recordedAt) > now || seen.has(text))
      return;
    seen.add(text);
    hints.push({ asOf, recordedAt, text: text.slice(0, 360) });
  }
  const rows = db.sql
    .prepare(`SELECT h.* FROM library_heads h JOIN library_versions v
    ON h.id=v.document AND v.revision=h.revision
    WHERE h.source='backup:'||h.scope AND h.held=0 AND h.state='history'
      AND json_extract(v.data,'$.domain')=? ORDER BY h.updated DESC,h.id`)
    .all(domain) as unknown as Entry[];
  for (const h of rows) {
    const mark = backupMark(db, h.id);
    if (!mark || !matchesOwnerKey(mark.owner, auth) || date(mark.asOf) > now) continue;
    const v = manifest(db, h);
    if (normalize(v.group) !== org || normalize(v.topic) !== expected) continue;
    if (
      db.sql
        .prepare(
          "SELECT 1 FROM library_members WHERE document=? AND source IN (SELECT value FROM json_each(?))"
        )
        .get(h.id, JSON.stringify([...paused]))
    )
      continue;
    for (const p of loadParts(db, v)) {
      if (p.topic && normalize(p.topic) !== expected) continue;
      if (!p.human && p.refs.every((r) => matter.facts.some((f) => f.view.id === r))) continue;
      add(mark.asOf, v.createdAt, p.text);
    }
    if (hints.length >= 3) break;
  }
  // Earlier archives may only have a saved judgment, with no library page.
  if (!hints.length)
    for (const { entry, owner: author, asOf } of savedEntries(db)) {
      if (
        !matchesOwnerKey(author, auth) ||
        entry.domain !== domain ||
        normalize(entry.group) !== org ||
        normalize(entry.topic) !== expected ||
        entry.history.some((v) => v.sources.some((s) => paused.has(s)))
      )
        continue;
      const last = entry.history.at(-1)!;
      add(asOf, last.createdAt, last.body);
    }
  return hints;
}
