import { ArrowUpRight, ShieldAlert } from "lucide-react";
import type { LibraryDocument } from "../../../shared/src/LoomCoreTypes.js";
import { targetFor, type Adoption, type LoomCatalog, type OpenLoomItem } from "./LoomCatalog.js";
import type { LinkedObservation } from "./LoomObservationLinks.js";
export { observationsByParagraph } from "./LoomObservationLinks.js";

export function ParagraphObservations({
  notes,
  doc,
  catalog,
  open,
}: {
  notes?: LinkedObservation[];
  doc: LibraryDocument;
  catalog: LoomCatalog;
  open: OpenLoomItem;
}) {
  if (!notes?.length) return null;
  function links(label: string, entries: Adoption[], peers: LibraryDocument[]) {
    if (!entries.length) return null;
    const name = (source: LibraryDocument) =>
      source === doc ? "本文" : catalog.privateDocs.has(source.id) ? "敏感文档" : source.title;
    return (
      <div className="lc-observation-refs" role="group" aria-label={label}>
        <span>{label}</span>
        <div>
          {entries.map(({ doc: source, paragraph, number }) => {
            const target = targetFor(source.id, paragraph);
            const title = name(source);
            const same = peers.filter((peer) => name(peer) === title);
            const index = same.length > 1 ? " " + (same.indexOf(source) + 1) : "";
            return (
              <button
                type="button"
                key={target}
                onClick={() => open(source.id, target)}
                title={title + index}
              >
                <span>{title}</span>
                {index} · 第 {number} 段<ArrowUpRight size={12} aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </div>
    );
  }
  return notes.map(({ item, support, counter, sensitive }) => {
    const title = item.status === "reduced" ? "风险已缓解" : "可能的影响";
    const peers = [...new Set([...support, ...counter].map((entry) => entry.doc))];
    return (
      <aside
        className="lc-observation"
        key={item.id}
        aria-label={title + " · 脉络推断"}
        data-status={item.status}
      >
        <div className="lc-observation-heading">
          <strong>{title}</strong>
          <span>脉络推断</span>
          {sensitive && (
            <b className="lc-warn">
              <ShieldAlert size={14} aria-hidden="true" />
              可能含敏感信息，请核对外发范围
            </b>
          )}
        </div>
        <div>{item.note}</div>
        <div className="lc-secondary">限制 · {item.limit}</div>
        {links("依据", support, peers)}
        {links("反证", counter, peers)}
      </aside>
    );
  });
}
