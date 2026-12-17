import { restoreArchive, savedEntries } from "./LibraryArchive.js";
import { deliveryGuards, restoreDeliveryGuards } from "./DeliveryGuards.js";
import { checkLibraryPayload, libraryPayload, packLibrary, stageLibraryRestore } from "./LibraryBackup.js";
import { z } from "zod";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import {
  authorityMap,
  authorizedRevision,
  check,
  clearIdentity,
  editSchema,
  hash,
  selectionSchema,
  type StoredRevision,
  unique,
} from "./Contracts.js";
import { type CoreDatabase, FORMAT } from "./Database.js";
import type { Journal } from "./Journal.js";
import { readableRevision } from "./RevisionAccess.js";

const id = z.string().min(1).max(256);
const line = z.string().max(2000);
const body = editSchema.shape.body;
const ids = z.array(id).max(5000);
const domain = z.enum(["work", "personal"]);
const revision = z.strictObject({
  id,
  revision: z.number().int().positive(),
  title: line,
  body,
  author: z.enum(["model", "human", "decision"]),
  createdAt: z.iso.datetime(),
  note: line,
  sections: z.array(z.strictObject({ id, text: body, human: z.boolean(), refs: ids })),
  sources: ids,
  authorities: z.array(z.string().regex(/^[a-f0-9]{32}$/)).max(5000),
  decision: z
    .strictObject({
      proposal: id,
      text: line,
      basis: ids,
      request: id,
      owner: line,
      memory: z
        .strictObject({
          id: id.regex(/^doc:[a-f0-9]{32}$/),
          anchor: id.regex(/^[a-f0-9]{32}$/),
          revision: z.number().int().positive(),
          digest: id.regex(/^[a-f0-9]{64}$/),
          refs: ids,
        })
        .optional(),
    })
    .optional(),
  editedPreview: z.strictObject({ id, title: line, target: line, body, before: body.optional() }).optional(),
});
// Restores can unlock after a newer local edit. Its revision number is already visible to
// callers and idempotency records, so imported versions are appended, never renumbered in place.
type LedgerRevision = StoredRevision & { fromSnapshot?: true };
export function logicalHistory(rows: LedgerRevision[]) {
  return [...rows.filter((v) => v.fromSnapshot), ...rows.filter((v) => !v.fromSnapshot)];
}

export function checkStoredRevision({ fromSnapshot, ...v }: LedgerRevision) {
  check(body.safeParse(v.body).success, "合并后的正文超过长度上限，已保留上一版本，请精简正文后重试");
  check(revision.safeParse(v).success, "版本无法完整备份，已保留上一版本");
}

const date = z
  .string()
  .max(80)
  .refine((value) => Number.isFinite(Date.parse(value)))
  .nullable();
export const personalSchema = z.strictObject({
  id: id.regex(/^manual:[a-f0-9-]{36}$/),
  title: z.string().trim().min(1).max(500),
  notes: body,
  dueAt: date,
  domain,
  status: z.enum(["pending", "done", "deleted", "dismissed"]),
  snooze: date,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Personal = z.infer<typeof personalSchema>;
const entry = z.strictObject({
  id,
  domain,
  period: line,
  group: line,
  topic: line,
  // Unkeyed, erasure-only hints can remove this sealed entry. Never use them to open it or delete local records.
  clearScopes: z
    .array(z.string().regex(/^[a-f0-9]{32}$/))
    .max(160)
    .optional(),
  history: z.array(revision).min(1),
  references: z.array(
    z.strictObject({
      id,
      origin: id,
      source: id,
      version: id,
      start: z.number().int().nonnegative(),
      end: z.number().int().positive(),
      locator: line,
    })
  ),
  links: z.array(z.strictObject({ left: id, right: id, relation: line, why: line })),
  edits: z.array(z.strictObject({ id, title: line, body, target: line })),
});
const omittedLibrary = z
  .strictObject({
    documents: z.number().int().positive(),
    versions: z.number().int().positive(),
  })
  .refine((c) => c.documents <= c.versions);
const payload = z.strictObject({
  lite: z.record(z.string(), z.unknown()).optional(),
  library: libraryPayload.optional(),
  takenAt: z.iso.datetime().optional(),
  archivedEntries: z
    .array(z.strictObject({ asOf: z.iso.datetime(), owner: z.string().regex(/^[a-f0-9]{32}$/), entry }))
    .optional(),
  deliveryGuards: z.array(z.string().regex(/^[a-f0-9]{64}$/)).optional(),
  format: z.literal(FORMAT),
  entries: z.array(entry),
  personal: z.array(personalSchema),
  profile: selectionSchema.pick({ name: true, role: true, rules: true }),
  // Counts only. Do not export source identifiers, matter names or bodies from withheld data.
  withheld: z
    .strictObject({
      sealed: z.number().int().nonnegative(),
      restricted: z.number().int().nonnegative(),
      library: omittedLibrary.optional(),
    })
    .optional(),
});
export type SnapshotBody = z.infer<typeof payload>;
export interface CoreBackup {
  data: SnapshotBody;
  digest: string;
}
export interface SnapshotPort {
  snapshot(): Promise<CoreBackup>;
  restore(data: CoreBackup): Promise<string>;
}

export function parseSnapshot(raw: unknown): CoreBackup {
  const value = z.strictObject({ data: payload, digest: z.string() }).parse(raw);
  check(value.digest === hash(value.data), "脉络快照校验失败");
  checkLibraryPayload(value.data.library ?? []);
  check(unique(value.data.entries.map((x) => x.id)).length === value.data.entries.length, "事项重复");
  check(unique(value.data.personal.map((x) => x.id)).length === value.data.personal.length, "待办重复");
  for (const e of [...value.data.entries, ...(value.data.archivedEntries ?? []).map((v) => v.entry)]) {
    check(e.references.length > 0, "事项缺少来源定位");
    const refs = new Set(e.references.map((r) => r.id));
    const latest = e.history.at(-1)!;
    check(
      e.references.every(
        (r) => r.start < r.end && r.end <= 256000 && r.locator && latest.sources.includes(r.source)
      ) && refs.size === e.references.length,
      "快照包含无效引用或来源"
    );
    check(unique(e.edits.map((v) => v.id)).length === e.edits.length, "快照中的手改预览重复");
    for (const edit of e.edits) {
      const prior = e.history.findLast(
        (v) => v.editedPreview?.id === edit.id && v.editedPreview.target === edit.target
      );
      check(prior?.editedPreview?.body === edit.body, "快照预览与手改记录不一致");
    }
    check(
      e.links.every((l) => refs.has(l.left) && refs.has(l.right) && l.left !== l.right),
      "快照缺少关系端点"
    );
    e.history.forEach((v, i) => {
      check(
        v.id === e.id && v.revision === i + 1 && v.sections.map((p) => p.text).join("\n\n") === v.body,
        "快照的事项版本缺失或正文不一致"
      );
      check(
        v.sources.length &&
          unique(v.sources).length === v.sources.length &&
          v.authorities.length === v.sources.length &&
          unique(v.authorities).length === v.authorities.length,
        "快照的授权标签缺失或重复"
      );
      check(unique(v.sections.map((s) => s.id)).length === v.sections.length, "快照的段落标识重复");
      check((v.author === "decision") === !!v.decision, "快照决定缺失或作者不符");
      if (v.decision) check(v.decision.basis.length > 0 && v.decision.owner.trim(), "快照决定依据无效");
      if (v.editedPreview) check(v.author === "human", "快照编辑记录无效");
    });
  }
  return value;
}

// The same revision can still be sealed while another copy is readable locally.
// Limit the two sources independently. A recovery record never selects a local
// document for deletion. Only numbers leave this accounting step.
export function libraryVersionImpact(
  db: CoreDatabase,
  copied: string[],
  affected?: { local: string[]; sealed: string[] }
) {
  const local = affected ? JSON.stringify(affected.local) : null;
  const sealed = affected ? JSON.stringify(affected.sealed) : null;
  const rows = db.sql
    .prepare(
      "WITH affected(document,revision,readable) AS (" +
        "SELECT document,revision,document IN (SELECT value FROM json_each(?)) FROM library_versions " +
        "WHERE ? IS NULL OR document IN (SELECT value FROM json_each(?)) UNION ALL " +
        "SELECT r.id,json_extract(v.value,'$.revision'),0 FROM library_recovery r,json_each(r.data,'$.versions') v " +
        "WHERE ? IS NULL OR r.id IN (SELECT value FROM json_each(?))) " +
        "SELECT document,revision,max(readable) AS copied FROM affected GROUP BY document,revision ORDER BY document,revision"
    )
    .all(JSON.stringify(copied), local, local, sealed, sealed);
  const skipped = rows.filter((r) => !r.copied);
  const counts = {
    documents: new Set(rows.map((r) => r.document)).size,
    versions: rows.length,
    withheld: { documents: new Set(skipped.map((r) => r.document)).size, versions: skipped.length },
  };
  // Restoring a historical revision need not advance the head. Bind the exact
  // revision set and copy eligibility to the pending clear confirmation as well.
  return { counts, seal: affected ? hash(rows) : undefined };
}

/** All reads are from one transaction. No origin text, sessions, caches, queue, lease, or permissions. */
export function makeSnapshot(db: CoreDatabase, takenAt?: string): CoreBackup {
  const raw = db.tx(() => {
    const { name, role, rules } = db.auth.selection;
    const bindings = db.auth.bindings;
    const allowed = authorityMap(bindings);
    const readable = readableRevision(db);
    const personal = db
      .items<Personal>("SELECT data FROM personal ORDER BY id")
      .filter((item) => item.status !== "deleted");
    const totalRevisions = Number(db.sql.prepare("SELECT count(*) AS n FROM revisions").get()!.n);
    const sealed = sealedItems(db).length;
    const entries = db
      .items<CoreDocument>("SELECT data FROM matters WHERE state!='restricted' ORDER BY id")
      .map((d) => ({
        id: d.id,
        domain: d.domain,
        period: d.period,
        group: d.group,
        topic: d.topic,
        history: logicalHistory(
          db.items<LedgerRevision>("SELECT data FROM revisions WHERE matter=? ORDER BY revision", d.id)
        )
          .filter(readable)
          .map(({ fromSnapshot, ...v }, i) => ({ ...v, revision: i + 1 })),
        references: d.evidence.map(({ id, origin, source, version, start, end, locator }) => ({
          id,
          origin,
          source,
          version,
          start,
          end,
          locator,
        })),
        links: d.links,
        edits: d.proposals
          .filter((p) => p.edited)
          .map(({ id, title, body, target }) => ({ id, title, body, target })),
      }));
    // Never launder restricted history through a new, visible head or an unverified earlier restore.
    check(
      entries.every((e) => e.history.length && e.references.every((r) => allowed.has(r.source))),
      "脉络备份存在未经授权的来源"
    );
    const restricted = totalRevisions - entries.reduce((n, e) => n + e.history.length, 0);
    const portable = entries.map((e) => {
      const included = new Set(e.history.flatMap((v) => v.sources));
      return { ...e, clearScopes: unique(bindings.filter((b) => included.has(b.source)).map(clearIdentity)) };
    });
    const library = packLibrary(db);
    const missing = libraryVersionImpact(
      db,
      library.map((d) => d.id)
    ).counts.withheld;
    const guards = deliveryGuards(db);
    const archivedEntries = savedEntries(db);
    return {
      format: FORMAT,
      entries: portable,
      personal,
      ...(library.length ? { library } : {}),
      ...(takenAt ? { takenAt } : {}),
      ...(archivedEntries.length ? { archivedEntries } : {}),
      ...(guards.length ? { deliveryGuards: guards } : {}),
      profile: { name, role, rules },
      ...(sealed || restricted || missing.versions
        ? {
            withheld: { sealed, restricted, ...(missing.versions ? { library: missing } : {}) },
          }
        : {}),
    };
  });
  const data = payload.parse(raw);
  return parseSnapshot({ data, digest: hash(data) });
}

// Only the host's explicit restore command may make backup history visible.
// Passive staging keeps the exact original authorization and proof gates.
export function restoreSnapshot(
  db: CoreDatabase,
  backup: CoreBackup,
  mode: "explicit" | "sealed" = "sealed"
): string {
  const { data } = parseSnapshot(backup);
  return db.tx(() => {
    const used = db.sql
      .prepare(
        "SELECT 1 FROM matters UNION ALL SELECT 1 FROM personal UNION ALL SELECT 1 FROM library_heads " +
          "UNION ALL SELECT 1 FROM library_recovery UNION ALL SELECT 1 FROM meta WHERE id='sealed' LIMIT 1"
      )
      .get();
    if (mode === "explicit") {
      const auth = db.auth;
      restoreArchive(db, data);
      restoreDeliveryGuards(db, data.deliveryGuards ?? []);
      for (const item of data.personal) {
        if (item.status !== "deleted")
          db.run("INSERT OR IGNORE INTO personal VALUES(?,?)", item.id, JSON.stringify(item));
      }
      if (!used && !auth.revision)
        db.set("auth", { ...auth, selection: { ...auth.selection, ...data.profile }, revision: 1 });
      return "已恢复备份中的记忆，保留本机已有记录。历史内容可检索、供推演参考。外部访问和执行仍需有效授权。";
    }
    if (used || db.auth.revision) return "保留本机已有的脉络和授权，未覆盖本机数据";
    for (const item of data.personal) {
      if (item.status !== "deleted")
        db.run("INSERT INTO personal VALUES(?,?)", item.id, JSON.stringify(item));
    }
    // Source scopes are *not* restored. The host must grant them again and refresh the same evidence.
    stageLibraryRestore(db, data.library ?? []);
    restoreDeliveryGuards(db, data.deliveryGuards ?? []);
    if (data.entries.length)
      db.set("sealed", { format: FORMAT, entries: data.entries, profile: data.profile, personal: [] });
    const auth = db.auth;
    db.set("auth", { ...auth, selection: { ...auth.selection, ...data.profile }, revision: 1 });
    return data.entries.length || data.library?.length
      ? "已恢复版本记录。请重新选择原来源并更新，逐版核实依据后解锁对应内容"
      : "";
  });
}

export function sealedItems(db: CoreDatabase) {
  return db.get<SnapshotBody>("SELECT value AS data FROM meta WHERE id='sealed'")?.entries ?? [];
}

type References = SnapshotBody["entries"][number]["references"];
function matchingEntry(db: CoreDatabase, id: string, references: References) {
  const match = sealedItems(db).find((e) => e.id === id);
  if (!match) return;
  const { bindings, selection } = db.auth;
  const sources = authorityMap(
    bindings.filter((b) => !selection.paused?.includes(b.source) && !b.localOnly && b.domain === match.domain)
  );
  if (!match.history.every((v) => authorizedRevision(v, sources))) return;
  const verified = new Map(references.map((ref) => [ref.id, ref]));
  if (
    verified.size !== references.length ||
    !match.references.every((ref) => {
      const next = verified.get(ref.id);
      return (
        next &&
        ref.source === next.source &&
        next.origin === ref.origin &&
        next.version === ref.version &&
        next.locator === ref.locator &&
        next.start === ref.start &&
        next.end === ref.end
      );
    })
  )
    return;
  return match;
}

/** A candidate match is not a grant. Never return any sealed text from this check. */
export function recoverable(db: CoreDatabase, id: string, references: References) {
  return !!matchingEntry(db, id, references);
}

export function verifiedRecovery(journal: Journal, id: string, references: References) {
  const match = matchingEntry(journal.db, id, references);
  if (!match) return;
  // Old revisions may still depend on a source outside the current references.
  const confirmed = journal.verifiedSources();
  if (match.history.every((v) => v.sources.every((source) => confirmed.has(source)))) return match;
}

/** Called within the first matching matter transaction after fresh authorization and S0. */
export function recoverHistory(
  journal: Journal,
  doc: CoreDocument,
  local: StoredRevision[]
): LedgerRevision[] {
  const { db } = journal;
  const sealed = db.get<SnapshotBody>("SELECT value AS data FROM meta WHERE id='sealed'");
  const match = verifiedRecovery(journal, doc.id, doc.evidence);
  if (
    !sealed ||
    !match ||
    match.domain !== doc.domain ||
    match.period !== doc.period ||
    match.group !== doc.group ||
    match.topic !== doc.topic
  )
    return [];
  for (const edit of match.edits) {
    const prior = doc.proposals.find((p) => p.id === edit.id && p.target === edit.target);
    if (!prior) continue;
    if (prior.edited) prior.state = "changed";
    else if (!local.some((v) => v.editedPreview?.id === edit.id && v.editedPreview.target === edit.target)) {
      Object.assign(prior, { edited: true, body: edit.body, state: "changed" });
    }
  }
  sealed.entries = sealed.entries.filter((e) => e.id !== doc.id);
  db.set("sealed", sealed);
  const base = Number(db.sql.prepare("SELECT revision FROM matters WHERE id=?").get(doc.id)?.revision ?? 0);
  return match.history.map((v) => ({ ...v, revision: base + v.revision, fromSnapshot: true }));
}
