import { ArrowUpRight, ShieldAlert } from "lucide-react";
import type { LibraryDocument } from "../../../shared/src/LoomCoreTypes.js";
import { useT } from "../app/UseLocale.js";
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
  const { t } = useT();
  if (!notes?.length) return null;
  function links(label: string, entries: Adoption[], peers: LibraryDocument[]) {
    if (!entries.length) return null;
    const name = (source: LibraryDocument) =>
      source === doc
        ? t("lt.obs.thisDoc")
        : catalog.privateDocs.has(source.id)
          ? t("lt.common.sensitiveDoc")
          : source.title;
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
                {index} · {t("lt.common.paragraphNum", { number })}
                <ArrowUpRight size={12} aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </div>
    );
  }
  return notes.map(({ item, support, counter, sensitive }) => {
    const title = item.status === "reduced" ? t("lt.obs.riskReduced") : t("lt.obs.possibleImpact");
    const peers = [...new Set([...support, ...counter].map((entry) => entry.doc))];
    return (
      <aside
        className="lc-observation"
        key={item.id}
        aria-label={t("lt.obs.aria", { title })}
        data-status={item.status}
      >
        <div className="lc-observation-heading">
          <strong>{title}</strong>
          <span>{t("lt.obs.inferredByLoom")}</span>
          {sensitive && (
            <b className="lc-warn">
              <ShieldAlert size={14} aria-hidden="true" />
              {t("lt.common.maybeSensitiveCheck")}
            </b>
          )}
        </div>
        <div>{item.note}</div>
        <div className="lc-secondary">{t("lt.obs.limit", { limit: item.limit })}</div>
        {links(t("lt.obs.support"), support, peers)}
        {links(t("lt.obs.counter"), counter, peers)}
      </aside>
    );
  });
}
