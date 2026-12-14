import { check, hash } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import type { Observation } from "./Evidence.js";
import type { LibraryDraft } from "./LibraryDraft.js";
import { headers, type Entry } from "./LibraryStorage.js";

export type WriteUnit = {
  slots: Set<string>;
  drafts: LibraryDraft[];
  facts: Observation[];
  guard: () => void;
};

/** Keep a topic and any other outputs of the same evidence atomic. A failure on
 * another topic in the same mailbox cannot invalidate this one. No title matching. */
export function writeUnits(
  db: CoreDatabase,
  scope: string,
  drafts: LibraryDraft[],
  facts: Observation[],
  prior: Entry[]
) {
  const parent = new Map<string, string>();
  function root(value: string) {
    let top = value;
    while (parent.has(top)) top = parent.get(top)!;
    while (value !== top) {
      const next = parent.get(value)!;
      parent.set(value, top);
      value = next;
    }
    return top;
  }
  function join(a: string, b: string) {
    const x = root(a),
      y = root(b);
    if (x !== y) parent.set(y, x);
  }
  const touched = new Set<string>();
  for (const draft of drafts)
    for (const p of draft.parts)
      for (const r of p.refs) {
        const slot = "s" + draft.slot;
        join(slot, "f" + r.ref);
        join(slot, "r" + r.record);
        touched.add(r.ref);
      }
  // An existing page or a sealed backup may still own several of these inputs.
  // Its member checks and paragraph indices must change in the same savepoint.
  const valid = new Set(prior.map((h) => h.id));
  for (const row of db.sql
    .prepare(`SELECT h.id,h.slot,i.ref,h.held FROM library_index i JOIN library_heads h ON i.document=h.id
    WHERE i.scope=? AND i.ref IN (SELECT value FROM json_each(?))`)
    .iterate(scope, JSON.stringify([...touched]))) {
    if (valid.has(String(row.id)) || row.held) join("s" + row.slot, "f" + row.ref);
  }
  for (const row of db.sql
    .prepare(`SELECT json_extract(d.data,'$.slot') slot,json_extract(r.value,'$.ref') ref
    FROM library_recovery d,json_each(d.data,'$.references') r WHERE json_extract(d.data,'$.scope')=?`)
    .iterate(scope)) {
    if (touched.has(String(row.ref))) join("s" + row.slot, "f" + row.ref);
  }
  const start = headers(db).filter((h) => h.scope === scope);
  const version = (rows: Entry[], slots: Set<string>) =>
    hash(
      rows
        .filter((h) => h.scope === scope && slots.has(h.slot))
        .map((h) => [h.id, h.revision, h.held, h.state])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    );
  const groups = new Map<string, WriteUnit>();
  function group(value: string) {
    const id = root(value);
    const previous = groups.get(id);
    if (previous) return previous;
    const slots = new Set<string>();
    const unit: WriteUnit = {
      slots,
      drafts: [],
      facts: [],
      guard: () =>
        check(
          version(start, slots) === version(headers(db), slots),
          "归纳期间文档已编辑，已保留本人修改，请继续更新"
        ),
    };
    groups.set(id, unit);
    return unit;
  }
  for (const d of drafts) {
    const entry = group("s" + d.slot);
    entry.slots.add(d.slot);
    entry.drafts.push(d);
  }
  for (const f of facts) group("f" + f.view.id).facts.push(f);
  for (const h of prior) group("s" + h.slot).slots.add(h.slot);
  return [...groups.values()];
}
