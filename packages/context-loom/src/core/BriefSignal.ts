import type { CoreDocument, CoreProposal, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import { authorityMap, key, type Authorization } from "./Contracts.js";

/** For inbox attention only. Delivery, command snapshots and decisions still use exact
 * request IDs, source versions, references and matter revisions. A workspace file's
 * timestamp, inode and offsets can all change when saving an unrelated paragraph. */
export function briefSignal(auth: Authorization) {
  const spaces = authorityMap(auth.bindings.filter((b) => b.category === "workspace"));
  const material = (e: EvidenceView) => key(e.type, e.quote, e.value, e.subject, e.effective, e.actor);
  const workspace = (e: EvidenceView) => {
    const space = spaces.get(e.source);
    return space && e.locator && e.quote && e.value ? key(space, e.locator, material(e)) : undefined;
  };
  return (doc: CoreDocument, proposals: CoreProposal[]) => {
    const signals = proposals.map((p) => {
      const refs = doc.evidence.filter((e) => p.refs.includes(e.id));
      const target = refs.find((e) => e.id === p.targetRef);
      const requests = refs.filter((e) => e.type === "request");
      // If several requests are present we cannot infer which wording may
      // replace the bound request ID. Keep the strict key in ambiguous cases.
      const ask = requests.length === 1 && workspace(requests[0]);
      const identity = ask && requests[0].subject ? ask : p.request;
      const destination = (target && workspace(target)) || p.targetRef;
      const proofs = refs.map((e) => workspace(e) || material(e)).sort();
      return key(p.kind, p.priority, p.due, identity, destination, proofs, !!p.risk);
    });
    return key("signal", doc.id, doc.domain, auth.selection.name, !!doc.risk, [...new Set(signals)].sort());
  };
}
