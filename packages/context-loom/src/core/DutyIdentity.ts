import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import { key, unique } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";

const normalize = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[。.!]+$/, "");

const kindOrder = (kind: CoreProposal["kind"]) =>
  kind === "decision" ? 0 : kind === "plan" ? 1 : kind === "todo" ? 4 : kind === "patch" ? 2 : 3;

const proposalOrder = (a: CoreProposal, b: CoreProposal) =>
  kindOrder(a.kind) - kindOrder(b.kind) ||
  (a.state === "changed" ? 1 : 0) - (b.state === "changed" ? 1 : 0) ||
  a.id.localeCompare(b.id);

export function dutyGroups(proposals: readonly CoreProposal[]): CoreProposal[][] {
  const groups = new Map<string, CoreProposal[]>();
  for (const p of proposals) {
    const id = p.taskId || p.request || p.id;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(p);
  }
  return Array.from(groups.values(), (items) => items.sort(proposalOrder));
}

export function dutyTitle(_doc: Pick<CoreDocument, "evidence">, group: readonly CoreProposal[]) {
  return group[0]!.title;
}

// A matching personal entry suppresses duplicate attention, never the underlying
// proof or the owner's own record.
export function manualMatches(db: CoreDatabase, docs: readonly CoreDocument[]) {
  const hidden = new Set<string>();
  const rows = db.sql
    .prepare(
      "SELECT json_extract(data,'$.title') title,json_extract(data,'$.domain') domain," +
        "json_extract(data,'$.dueAt') due FROM personal WHERE json_extract(data,'$.status')='pending'"
    )
    .all();
  if (!rows.length) return hidden;
  const indexed = new Map<string, CoreProposal[][]>();
  for (const doc of docs) {
    if (doc.status !== "current") continue;
    for (const group of dutyGroups(doc.proposals.filter((p) => p.state !== "changed"))) {
      for (const title of unique(group.map((p) => normalize(p.title)))) {
        if (title.length < 4) continue;
        const identity = key(doc.domain, title);
        if (!indexed.has(identity)) indexed.set(identity, []);
        indexed.get(identity)!.push(group);
      }
    }
  }
  for (const row of rows) {
    const groups = indexed.get(key(row.domain, normalize(String(row.title))));
    if (
      groups?.length !== 1 ||
      groups[0].some((p) => p.due && row.due && Date.parse(p.due) !== Date.parse(String(row.due)))
    )
      continue;
    for (const p of groups[0]) hidden.add(p.id);
  }
  return hidden;
}
