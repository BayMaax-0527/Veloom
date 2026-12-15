import type { CoreDatabase } from "./Database.js";
import { groupObservations, type Observation } from "./Evidence.js";
import { key } from "./Contracts.js";
import { normal } from "./LibraryClaims.js";
import { manifest, readableHeads } from "./LibraryStorage.js";

const asName = (v: string) => normal(v).replace(/\s/g, "");
const name = (v: string) =>
  asName(v).replace(/(?:管理办法|实施细则|通知|规则|制度|政策|规定|办法|细则|标准|补充|说明)$/, "");

/** An amendment and its earlier rule have one reading if a saved paragraph
 * cites both versions or the amendment explicitly names the subject of its
 * existing page. Do not conflate requests or an incidental mention elsewhere. */
export function libraryReadings(db: CoreDatabase, facts: Observation[], only?: string, run?: number) {
  if (!facts.length) return [];
  const ready = new Map(
    readableHeads(db, undefined, true, run)
      .filter((h) => h.state === "current")
      .map((h) => [h.id, h])
  );
  const present = new Map(facts.map((f) => [f.view.id, f]));
  const pages = new Map<string, Set<string>>();
  const byAnchor = new Map<string, Observation[]>();
  for (const r of db.sql
    .prepare("SELECT document,anchor,ref FROM library_index WHERE ref IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify([...present.keys()]))) {
    const id = String(r.document);
    if (!ready.has(id)) continue;
    const anchor = key(id, r.anchor);
    const list = byAnchor.get(anchor) ?? [];
    list.push(present.get(String(r.ref))!);
    byAnchor.set(anchor, list);
    const refs = pages.get(id) ?? new Set<string>();
    refs.add(anchor);
    pages.set(id, refs);
  }
  const roots = new Map<string, Set<string>>();
  for (const [id, anchors] of pages) {
    const page = manifest(db, ready.get(id)!);
    if (page.role !== "domain" || !page.group || name(page.topic).length < 2) continue;
    const grouped = [...anchors].map((a) => byAnchor.get(a)!);
    const main = new Set(
      grouped
        .flat()
        .filter((f) => f.claim.topic === page.topic)
        .map((f) => f.claim.period)
    );
    if (!main.size) continue;
    for (const list of grouped)
      for (const f of list) {
        const { claim: c, original: o } = f;
        if (
          !c.period ||
          !main.has(c.period) ||
          c.topic === page.topic ||
          c.group !== page.group ||
          o.domain !== page.domain ||
          !["fact", "correction", "decision", "change", "result"].includes(c.kind)
        )
          continue;
        const amended = list.some(
          (a) =>
            a !== f &&
            a.claim.period === c.period &&
            a.claim.topic === page.topic &&
            a.original.id !== o.id &&
            ["change", "correction"].includes(c.kind)
        );
        const named =
          name(c.topic) === name(page.topic) &&
          (c.quote.includes("《" + page.topic + "》") ||
            /实施细则|规定|办法|细则|补充|调整|修订/.test(c.topic));
        if (!amended && !named) continue;
        const pool = roots.get(f.view.id) ?? new Set<string>();
        pool.add(page.topic);
        roots.set(f.view.id, pool);
      }
  }
  return groupObservations(
    facts.map((f) => {
      const pool = roots.get(f.view.id);
      if (pool?.size !== 1) return f;
      return { ...f, claim: { ...f.claim, topic: [...pool][0] } };
    }),
    only
  );
}
