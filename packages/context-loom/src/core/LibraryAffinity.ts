import { authorityMap, type Authorization, key, unique } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import type { Observation } from "./Evidence.js";
import { normal } from "./LibraryClaims.js";
import { loadParts, manifest, readableHeads } from "./LibraryStorage.js";

const contextKey = (domain: string, group: string, topic: string) =>
  key(domain, normal(group), normal(topic));

// Choose a home for complementary evidence, never merge two accounts of one kind
// on prose alone. Preserve its identity when a second channel starts corroborating it.
export function homes(db: CoreDatabase, auth: Authorization, facts: Observation[]) {
  const allowed = authorityMap(auth.bindings);
  const conflict = db.sql.prepare(
    "SELECT 1 FROM library_claims WHERE scope=? AND ref=? " +
      "AND (origin!=? OR json_extract(data,'$.authority')!=?)"
  );
  const prior = new Map<string, Set<string>>();
  const cycles = new Map<string, Set<string>>();
  const members = new Map<string, Set<string>>();
  const bySource = new Map(auth.bindings.map((b) => [b.source, b]));
  for (const h of readableHeads(db, undefined, true)) {
    if (h.state !== "current") continue;
    const v = manifest(db, h);
    if (v.role !== "domain" || !v.group) continue;
    const id = contextKey(v.domain, v.group, v.topic);
    const list = prior.get(id) ?? new Set<string>();
    list.add(h.source);
    prior.set(id, list);
    const periods = cycles.get(id) ?? new Set<string>();
    for (const p of loadParts(db, v)) if (p.period && !p.pattern) periods.add(normal(p.period));
    cycles.set(id, periods);
    const contributing = members.get(id) ?? new Set<string>();
    for (const m of memberSources(db, h.id)) contributing.add(m.source);
    contributing.add(h.source);
    members.set(id, contributing);
  }
  const index = new Map<string, Observation[]>();
  const assignment = new Map<Observation, string>();
  for (const f of facts) {
    const m = f.claim;
    const id = contextKey(f.original.domain, m.group, m.topic);
    assignment.set(f, f.original.source);
    if (
      !m.group ||
      m.topic.length < 2 ||
      !m.period ||
      ["chat", "capture", "calendar"].includes(f.original.category)
    )
      continue;
    const group = index.get(id) ?? [];
    group.push(f);
    index.set(id, group);
  }
  for (const [id, group] of index) {
    const sources = unique(group.map((f) => f.original.source));
    const old = prior.get(id);
    if ((old && old.size > 1) || (!old && sources.length < 2)) continue;
    const all = unique([...sources, ...(members.get(id) ?? [])]);
    const bindings = all.map((s) => bySource.get(s)!);
    if (
      bindings.some((b) => !b) ||
      new Set(bindings.map((b) => b.category)).size !== bindings.length ||
      new Set(bindings.filter((b) => b.category === "mail" || b.category === "sent").map((b) => b.account))
        .size > 1
    )
      continue;
    const primary =
      (old && [...old][0]) ||
      bindings.find((b) => b.category === "workspace")?.source ||
      bindings.find((b) => b.category === "mail")?.source ||
      sources.toSorted()[0];
    // A later channel can update an existing page after its first source has
    // rolled out of the reader's 30-day window. Require a unique same-period
    // home, still authorized, with no competing account of that category.
    const periods = new Set(
      group.filter((f) => f.original.source === primary).map((f) => normal(f.claim.period))
    );
    for (const p of cycles.get(id) ?? []) periods.add(p);
    // A held document may pin the same evidence under a previous account.
    // Keep the newly authorized source separate instead of inheriting its predecessor.
    for (const f of group)
      if (
        periods.has(normal(f.claim.period)) &&
        !conflict.get(allowed.get(primary)!, f.view.id, f.original.id, allowed.get(f.original.source)!)
      )
        assignment.set(f, primary);
  }
  return assignment;
}

export function memberSources(db: CoreDatabase, id: string) {
  return db.sql
    .prepare("SELECT source,authority,physical FROM library_members WHERE document=? ORDER BY source")
    .all(id)
    .map((r) => ({ source: String(r.source), authority: String(r.authority), physical: String(r.physical) }));
}
