import type { EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import { key } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { projectDocument, readableHeads } from "./LibraryStorage.js";
import type { Entry } from "./MemoryStore.js";

export const methodSlot = (id: string) => key("verified-method", id);
export const isMethod = (item: Entry) => item.kind === "case" && item.slot === methodSlot(item.matter);

// Retain just the published, scoped check. A personal rewrite, missing source,
// withdrawn method or missing counterexample invalidates the automated use.
export function publishedMethod(db: CoreDatabase, proof: string) {
  const rows = db.sql
    .prepare(`SELECT DISTINCT h.id FROM library_index i JOIN library_heads h ON i.document=h.id
    JOIN library_versions v ON v.document=h.id AND v.revision=h.revision
    WHERE i.ref=? AND h.state='current' AND json_extract(v.data,'$.role')='playbook' ORDER BY h.id`)
    .all(proof);
  for (const row of rows) {
    const [head] = readableHeads(db, String(row.id), true);
    if (!head) continue;
    const doc = projectDocument(db, head);
    const step = doc.paragraphs.find((p) => p.id === key(head.slot, "step"));
    if (
      !step ||
      !step.refs.includes(proof) ||
      step.refs.length < 2 ||
      doc.paragraphs.some((p) => p.human) ||
      !["when", "limits"].every((k) => doc.paragraphs.some((p) => p.id === key(head.slot, k))) ||
      !doc.evidence.some((e) => e.type === "decision" && step.refs.includes(e.id)) ||
      !doc.evidence.some((e) => e.id === proof && ["result", "fact"].includes(e.type)) ||
      step.text.length > 180
    )
      continue;
    return step.text;
  }
}

export function methodDisputed(item: Entry, fact: EvidenceView) {
  if (!isMethod(item) || Date.parse(fact.when) <= Date.parse(item.supportedAt)) return false;
  const term = item.text.replace(/^如果条件相同，可以先/, "").replace(/。$/, "");
  return (
    term.split("，").some((t) => t && fact.quote.includes(t)) &&
    (fact.type === "correction" ||
      /作废|撤回|取消|不再|停用|变更|改为|修订|调整|未通过|退回|驳回|失效/.test(fact.quote))
  );
}
