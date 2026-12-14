import type {
  DocumentReference,
  LibraryDocument,
  LibraryObservation,
} from "../../../shared/src/LoomCoreTypes.js";
import { findRedactions } from "../../../shared/src/LoomRedaction.js";
import type { Adoption, LoomCatalog, Paragraph } from "./LoomCatalog.js";

export interface LinkedObservation {
  item: LibraryObservation;
  support: Adoption[];
  counter: Adoption[];
  sensitive: boolean;
}

const text = (value: unknown) => typeof value === "string" && !!value.trim();

function validReference(ref: DocumentReference) {
  return (
    ref &&
    text(ref.id) &&
    text(ref.anchor) &&
    text(ref.digest) &&
    Number.isSafeInteger(ref.revision) &&
    ref.revision > 0 &&
    Array.isArray(ref.refs) &&
    ref.refs.length > 0 &&
    [...ref.refs].every(text) &&
    ref.refs.length === new Set(ref.refs).size
  );
}

// A retraction or a new counterexample must not leave a copy of the earlier
// conclusion readable on just one of the cited pages.
function signature(item: LibraryObservation) {
  if (
    !item ||
    !text(item.id) ||
    !text(item.note) ||
    !text(item.limit) ||
    (item.risk !== undefined && typeof item.risk !== "string") ||
    !["risk", "reduced"].includes(item.status) ||
    !Array.isArray(item.refs) ||
    !item.refs.length ||
    !Array.isArray(item.counter) ||
    (item.status === "reduced" && !item.counter.length) ||
    ![...item.refs, ...item.counter].every(validReference)
  )
    return;
  const key = (ref: DocumentReference) => [ref.id, ref.anchor, ref.revision, ref.digest, ref.refs];
  return JSON.stringify([
    item.status,
    item.note,
    item.limit,
    item.risk,
    item.refs.map(key),
    item.counter.map(key),
  ]);
}

/** Keep the note outside the saved text. Resolve the whole chain or show nothing,
 * including when only a counterexample has expired. Never search by title or quote. */
export function observationsByParagraph(doc: LibraryDocument, catalog: LoomCatalog, active?: Paragraph) {
  const result = new Map<Paragraph, LinkedObservation[]>();
  if (
    doc.domain !== "work" ||
    !Array.isArray(doc.observations) ||
    !doc.observations.length ||
    catalog.library.get(doc.id) !== doc
  )
    return result;
  const seen = new Set<string>();
  for (const item of doc.observations) {
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    const expected = signature(item);
    if (!expected) continue;
    if (
      [...catalog.library.values()].some(
        (peer) =>
          peer.domain === doc.domain &&
          Array.isArray(peer.observations) &&
          peer.observations.some((other) => other?.id === item.id && signature(other) !== expected)
      )
    )
      continue;
    const refs = [...item.refs, ...item.counter];
    const entries: Adoption[] = [];
    for (const ref of refs) {
      const entry = catalog.lookup(ref, doc.domain);
      // The catalog's current, complete, unpaused set also excludes material
      // retained solely for local reading. A note never adds a chat reference.
      if (!entry || !catalog.chatDocuments.has(ref.id) || !entry.paragraph.text.trim()) break;
      entries.push(entry);
    }
    if (entries.length !== refs.length) continue;
    const support = [...new Set(entries.slice(0, item.refs.length))];
    const counter = [...new Set(entries.slice(item.refs.length))];
    if (counter.some((entry) => support.includes(entry))) continue;
    const peers = [...new Set(entries.map((entry) => entry.doc))];
    if (
      !peers.includes(doc) ||
      peers.some((peer) => {
        if (!Array.isArray(peer.observations)) return true;
        const copies = peer.observations.filter((other) => other?.id === item.id);
        return !copies.length || copies.some((other) => signature(other) !== expected);
      })
    )
      continue;
    const local = entries.filter((entry) => entry.doc === doc);
    const anchor = local.find((entry) => entry.paragraph === active)?.paragraph ?? local[0].paragraph;
    const group = result.get(anchor) ?? [];
    group.push({
      item,
      support,
      counter,
      sensitive:
        !!item.risk ||
        peers.some((peer) => catalog.privateDocs.has(peer.id)) ||
        !!findRedactions(item.note + "\n" + item.limit).length,
    });
    result.set(anchor, group);
  }
  return result;
}
