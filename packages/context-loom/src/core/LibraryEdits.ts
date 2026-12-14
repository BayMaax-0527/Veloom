import { recordPromises } from "./HandCommitments.js";
import { reserveLibrary } from "./LibraryRetention.js";
import type { CoreEdit } from "../../../shared/src/LoomCoreTypes.js";
import { check, hash, key, requireItem } from "./Contracts.js";
import type { Journal } from "./Journal.js";
import { invalidateContexts, invalidatedBy } from "./LibraryLinks.js";
import { noteDependents } from "./LibraryUnderstanding.js";
import {
  asRevision,
  content,
  type Content,
  limits,
  loadParts,
  manifest,
  paragraphText,
  readableHeads,
  suppression,
  writeVersion,
} from "./LibraryStorage.js";
import { merge } from "./ParagraphEdits.js";

export function editDocument(journal: Journal, edit: CoreEdit, affected?: Set<string>) {
  const { db } = journal;
  return db.tx(() => {
    const h = requireItem(readableHeads(db, edit.id)[0], "文档已撤回或无权读取");
    const digest = hash("edit", edit);
    const previous = db.sql.prepare("SELECT * FROM library_requests WHERE id=?").get(edit.requestId);
    check(
      !db.sql.prepare("SELECT 1 FROM requests WHERE id=?").get(edit.requestId),
      "请求编号已被其他内容使用"
    );
    if (previous) {
      check(previous.hash === digest && previous.document === edit.id, "请求编号已被其他内容使用");
      const v = manifest(db, h, Number(previous.revision));
      return asRevision(v, loadParts(db, v));
    }
    check(edit.body.length <= limits.volume, "单篇记忆文档最多 5 万字，输入已保留");
    const v = manifest(db, h);
    const starting = manifest(db, h, edit.revision);
    const sections = loadParts(db, v);
    const before = starting.revision === v.revision ? sections : loadParts(db, starting);
    let restored: Content[] | undefined;
    if (edit.resolutionBase !== undefined) {
      check(v.revision === edit.revision, "库中版本再次更新，请重新核对。输入已保留");
      const base = manifest(db, h, edit.resolutionBase);
      check(base.revision < edit.revision && base.id === h.id, "编辑基线不存在或已撤回");
      const prior = loadParts(db, base);
      // Only an exact, reviewed edition may recover deleted anchors. A
      // three-way conflict resolution still follows the normal edit path.
      if (base.title === edit.title && paragraphText(prior) === edit.body) restored = prior.map(content);
    }
    const combined = merge(
      { ...asRevision(starting, before), sections: before },
      { ...asRevision(v, sections), sections },
      edit
    );
    const saved = new Map(sections.map((p) => [p.id, p]));
    const parts: Content[] =
      restored ??
      combined.sections.map((p, i) => {
        const old = saved.get(p.id);
        if (old?.text === p.text) return content(old);
        return {
          id: old?.id ?? key(h.id, "manual", edit.requestId, i),
          human: true,
          text: p.text,
          refs: old?.refs ?? [],
          topic: old?.topic,
          period: old?.period,
          members: old?.members,
        };
      });
    check(parts.map((p) => p.text).join("\n\n").length <= limits.volume, "合并后超过单篇 5 万字，输入已保留");
    for (const p of sections)
      if (!parts.some((n) => n.id === p.id)) {
        // A replay of the same statement cannot silently undo the owner's deletion.
        db.run("INSERT OR REPLACE INTO library_hidden VALUES(?,?,?)", h.id, p.id, suppression(p));
        // A synthesized paragraph can be regrouped under different anchors after
        // editing. Suppress the exact contributing evidence versions as well.
        if (p.members)
          for (const ref of p.refs)
            db.run(
              "INSERT OR REPLACE INTO library_hidden VALUES(?,?,?)",
              h.id,
              key("removed", ref),
              hash(ref)
            );
      }
    if (restored)
      db.run(
        "DELETE FROM library_hidden WHERE document=? AND anchor IN (SELECT value FROM json_each(?))",
        h.id,
        JSON.stringify(restored.flatMap((p) => [p.id, ...p.refs.map((r) => key("removed", r))]))
      );
    const { id, topic, group, domain, role } = v;
    reserveLibrary(db, h, paragraphText(parts).length, journal.now());
    const update = writeVersion(
      db,
      h,
      { id, topic, group, domain, role, title: combined.title },
      parts,
      "human",
      journal.now(),
      "本人编辑"
    );
    const current = loadParts(db, update.v);
    recordPromises(db, id, sections, current, update.changes, update.v.createdAt, !!restored);
    const extra = current.filter((p) => update.changes.has(p.id) && p.human && !p.refs.length);
    const impacted = [...invalidatedBy(db, h.id, update.changes), ...noteDependents(db, h.id, extra)];
    invalidateContexts(journal, impacted, true);
    if (affected) for (const context of impacted) affected.add(context);
    db.run("INSERT INTO library_requests VALUES(?,?,?,?)", edit.requestId, digest, h.id, update.v.revision);
    return asRevision(update.v, current);
  });
}
