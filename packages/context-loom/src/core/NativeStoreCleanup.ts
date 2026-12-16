import type { LoomDomain } from "../../../shared/src/LoomCoreTypes.js";
import { unique, type Grant } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import type { Journal } from "./Journal.js";
import {
  loadParts,
  manifest,
  projectDocument,
  readableHeads,
  writeVersion,
  type Content,
  type Entry,
  type StoredClaim,
} from "./LibraryStorage.js";

/**
 * Remove stale model-only paragraphs whose origins were explicitly relegated to `ignoredOrigins`
 * in the current S1 batch. Always preserves `human=true` user edits verbatim.
 */
export function pruneIgnoredOriginParagraphs(params: {
  db: CoreDatabase;
  scope: string;
  domain: LoomDomain;
  now: number;
  currentHeads: readonly Entry[];
  writtenDocIds: readonly string[];
  ignoredOriginIds: ReadonlySet<string>;
}) {
  const { db, scope, domain, now, currentHeads, writtenDocIds, ignoredOriginIds } = params;
  if (ignoredOriginIds.size === 0) return;
  const writtenSet = new Set(writtenDocIds);
  for (const h of currentHeads) {
    if (writtenSet.has(h.id)) continue;
    const priorManifest = h.revision ? manifest(db, h) : undefined;
    if (!priorManifest || priorManifest.domain !== domain) continue;
    const priorParts = loadParts(db, priorManifest);
    const claimOrigin = new Map<string, string>();
    for (const c of db.items<StoredClaim>(
      `SELECT c.data FROM library_claims c WHERE c.scope=? AND c.ref IN
       (SELECT ref FROM library_index WHERE document=?)`,
      scope,
      h.id
    )) {
      claimOrigin.set(c.evidence.id, c.evidence.origin);
    }
    let changed = false;
    const retained: Content[] = [];
    for (const p of priorParts) {
      if (p.human) {
        retained.push({
          id: p.id,
          text: p.text,
          human: true,
          refs: p.refs,
          ...(p.period ? { period: p.period } : {}),
          ...(p.topic ? { topic: p.topic } : {}),
        });
        continue;
      }
      const keptRefs = p.refs.filter((r) => !ignoredOriginIds.has(claimOrigin.get(r) ?? ""));
      if (keptRefs.length === 0 && p.refs.length > 0) {
        changed = true;
        continue;
      }
      if (keptRefs.length !== p.refs.length) changed = true;
      retained.push({
        id: p.id,
        text: p.text,
        human: false,
        refs: keptRefs,
        ...(p.period ? { period: p.period } : {}),
        ...(p.topic ? { topic: p.topic } : {}),
      });
    }
    if (!changed) continue;
    if (retained.length === 0) {
      db.run("UPDATE library_heads SET state='history',updated=? WHERE id=?", now, h.id);
    } else {
      writeVersion(
        db,
        h,
        {
          id: h.id,
          title: priorManifest.title,
          role: priorManifest.role,
          group: priorManifest.group,
          topic: priorManifest.topic,
          domain: priorManifest.domain,
        },
        retained,
        "model",
        now,
        "忽略无关原件后同步清理旧段落"
      );
    }
  }
}

/**
 * Prune model-only paragraphs whose source originals have been deleted or removed from completely-read
 * sources. Preserves `human=true` paragraphs and aged historical captures (>30d).
 */
export function pruneRetiredDocuments(journal: Journal, grant: Grant): boolean {
  const { db } = journal;
  const now = journal.now();
  const completeSources = new Set(
    journal
      .coverage()
      .filter((c) => c.status === "complete" && !c.gaps.length && !c.next)
      .map((c) => c.source)
  );
  if (completeSources.size === 0) return false;

  let prunedAny = false;
  db.tx(() => {
    journal.assert(grant, "S2");
    const heads = readableHeads(db, undefined, true).filter((h) => h.state === "current");
    for (const head of heads) {
      if (!completeSources.has(head.source)) continue;
      const doc = projectDocument(db, head);
      const evById = new Map(doc.evidence.map((e) => [e.id, e]));
      const originIds = unique(doc.evidence.map((e) => e.origin));
      if (originIds.length === 0) continue;
      const activeSet = new Set(
        db.sql
          .prepare("SELECT id FROM originals WHERE active=1 AND id IN (SELECT value FROM json_each(?))")
          .all(JSON.stringify(originIds))
          .map((r) => String(r.id))
      );
      const retained: Content[] = [];
      let changed = false;
      for (const p of doc.paragraphs) {
        if (p.human) {
          retained.push({
            id: p.id,
            text: p.text,
            human: true,
            refs: p.refs,
            ...(p.period ? { period: p.period } : {}),
            ...(p.topic ? { topic: p.topic } : {}),
          });
          continue;
        }
        const liveRefs = p.refs.filter((r) => {
          const ev = evById.get(r);
          if (!ev) return false;
          if (!completeSources.has(ev.source)) return true;
          if (activeSet.has(ev.origin)) return true;
          const isOldCapture =
            ev.source.startsWith("capture:") &&
            Date.parse(ev.when) < Date.parse(grant.asOf) - 30 * 86_400_000;
          return isOldCapture;
        });
        if (liveRefs.length === 0) {
          changed = true;
          continue;
        }
        if (liveRefs.length !== p.refs.length) changed = true;
        retained.push({
          id: p.id,
          text: p.text,
          human: false,
          refs: liveRefs,
          ...(p.period ? { period: p.period } : {}),
          ...(p.topic ? { topic: p.topic } : {}),
        });
      }
      if (!changed) continue;
      prunedAny = true;
      if (retained.length === 0) {
        db.run("UPDATE library_heads SET state='history',updated=? WHERE id=?", now, head.id);
      } else {
        const m = manifest(db, head);
        writeVersion(
          db,
          head,
          { id: head.id, title: m.title, role: m.role, group: m.group, topic: m.topic, domain: m.domain },
          retained,
          "model",
          now,
          "部分来源原件已移除，同步更新记忆"
        );
      }
    }
  });
  return prunedAny;
}
