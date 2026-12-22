import React, { useEffect, useRef } from "react";
import { useT } from "../app/UseLocale.js";
import { MarkdownBlocks } from "./MarkdownView.js";
import type { LibraryDocument } from "../../../shared/src/LoomCoreTypes.js";
import { selectedParagraph, type LoomCatalog, type OpenLoomItem } from "./LoomCatalog.js";
import { observationsByParagraph, ParagraphObservations } from "./LoomLibraryObservations.js";

export const MemoryParagraph = React.memo(function MemoryParagraph({ text }: { text: string }) {
  return <MarkdownBlocks content={text} passive />;
});

export function LoomLibraryReader({
  doc,
  catalog,
  open,
  target,
}: {
  doc: LibraryDocument;
  catalog: LoomCatalog;
  open: OpenLoomItem;
  inspect(id: string): void;
  target?: string | null;
}) {
  const { t } = useT();
  const active = selectedParagraph(doc, target);
  const selected = useRef<HTMLElement>(null);
  const stale = useRef<HTMLParagraphElement>(null);
  const aligned = doc.paragraphs.map((p) => p.text).join("\n\n") === doc.body;
  const notes = React.useMemo(() => observationsByParagraph(doc, catalog, active), [doc, catalog, active]);
  function follow(id: string, anchor?: string) {
    if (id !== doc.id || !active || anchor !== target) return open(id, anchor);
    selected.current?.focus({ preventScroll: true });
    selected.current?.scrollIntoView({ block: "start" });
  }
  useEffect(() => {
    if (!target) return;
    if (!active) {
      const scroll = stale.current?.closest(".mde-preview, .lc-scroll");
      if (scroll) scroll.scrollTop = 0;
      return;
    }
    const frame = requestAnimationFrame(() => {
      const node = selected.current;
      if (!node) return;
      node.focus({ preventScroll: true });
      const area = node.getBoundingClientRect();
      const top = node.closest(".mde-preview")?.getBoundingClientRect().top ?? 0;
      const bottom =
        node.closest(".mde-preview, .lc-scroll")?.getBoundingClientRect().bottom ?? window.innerHeight;
      if (area.top < top || area.bottom > bottom) node.scrollIntoView({ block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [doc.id, target, active?.id]);
  if (!aligned)
    return (
      <div className="lc-memory">
        <p role="status" className="lc-warn">
          {t("lt.reader.unaligned")}
        </p>
        <MemoryParagraph text={doc.body} />
      </div>
    );
  return (
    <div className="lc-memory" aria-label={t("lt.reader.docBodyAria")}>
      {target && !active && !doc.evidence.some((e) => e.id === target) && (
        <p ref={stale} role="status" className="lc-alert">
          {t("lt.reader.staleAnchor")}
        </p>
      )}
      {doc.paragraphs.map((p, i) => {
        const picked = active === p;
        return (
          <section
            key={p.id + ":" + i}
            aria-label={t("lt.common.paragraphNum", { number: i + 1 })}
            aria-current={picked || undefined}
            tabIndex={picked ? -1 : undefined}
            ref={picked ? selected : undefined}
          >
            <MemoryParagraph text={p.text} />
            {notes.has(p) && (
              <ParagraphObservations notes={notes.get(p)} doc={doc} catalog={catalog} open={follow} />
            )}
          </section>
        );
      })}
      {!doc.paragraphs.length && <p className="lc-secondary">{t("lt.reader.emptyBody")}</p>}
    </div>
  );
}
