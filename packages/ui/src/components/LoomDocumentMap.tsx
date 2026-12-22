import { t as translate, type I18nKey } from "@veloom/shared/I18n.js";
import { ChevronRight } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CoreDocument, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import { useT } from "../app/UseLocale.js";
import type { LoomCatalog, OpenLoomItem } from "./LoomCatalog.js";
import type { projectLoomStars, StarNode } from "./LoomStarProjection.js";

interface Props {
  catalog: LoomCatalog;
  open: OpenLoomItem;
  graph: ReturnType<typeof projectLoomStars>;
  focus(id: string | null): void;
  focused?: string | null;
  inspect(doc: CoreDocument, ref: EvidenceView, trigger: HTMLElement): void;
  query?: string;
  active?: string;
  choose?(node: StarNode): void;
}

const STAR_LABEL_KEYS: Record<StarNode["kind"], I18nKey> = {
  document: "lc.document",
  paragraph: "lc.star.kind.paragraph",
  evidence: "lc.original",
  matter: "lc.matter",
  task: "nav.todo",
  draft: "lc.draft",
  plan: "lc.plan",
  observation: "lc.star.kind.observation",
};

export const starLabels: Record<StarNode["kind"], string> = {
  get document() {
    return translate(STAR_LABEL_KEYS.document);
  },
  get paragraph() {
    return translate(STAR_LABEL_KEYS.paragraph);
  },
  get evidence() {
    return translate(STAR_LABEL_KEYS.evidence);
  },
  get matter() {
    return translate(STAR_LABEL_KEYS.matter);
  },
  get task() {
    return translate(STAR_LABEL_KEYS.task);
  },
  get draft() {
    return translate(STAR_LABEL_KEYS.draft);
  },
  get plan() {
    return translate(STAR_LABEL_KEYS.plan);
  },
  get observation() {
    return translate(STAR_LABEL_KEYS.observation);
  },
};

const pageSize = 80;

/** Search only the authorized projection, never raw titles, private text or ids.
 * Page the rendered rows independently from the (bounded) canvas layout. */
export function LoomDocumentMap({ graph, active, choose, open, query = "" }: Props) {
  const { t } = useT();
  const term = query.trim().toLowerCase();
  const matches = useMemo(
    () =>
      term
        ? graph.nodes.filter((n) =>
            [t(STAR_LABEL_KEYS[n.kind]), n.label, n.summary, n.status].some((s) =>
              s?.toLowerCase().includes(term)
            )
          )
        : graph.nodes,
    [graph.nodes, term, t]
  );
  const [limit, setLimit] = useState(pageSize);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    setLimit(pageSize);
    if (list.current) list.current.scrollTop = 0;
  }, [term, graph.focusId]);
  const activeIndex = active ? matches.findIndex((n) => n.id === active) : -1;
  const visibleCount = Math.max(limit, activeIndex + 1);
  useLayoutEffect(() => {
    if (activeIndex < 0) return;
    list.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);
  return (
    <div className="lc-star-list lc-list" ref={list} aria-label={t("lc.star.nodesAria")}>
      {matches.slice(0, visibleCount).map((n) => (
        <button
          type="button"
          key={n.id}
          data-kind={n.kind}
          aria-pressed={active === n.id}
          onClick={() => (choose ? choose(n) : open(n.openId, n.anchor))}
        >
          <small>{starLabels[n.kind]}</small>
          <span>{n.masked ? t("lc.star.viewKind", { kind: starLabels[n.kind] }) : n.label}</span>
          {n.masked && <small>{t("lc.sensitiveHint")}</small>}
          <ChevronRight size={14} />
        </button>
      ))}
      {!matches.length && <p role="status">{term ? t("lc.star.noMatch") : t("lc.star.noNodes")}</p>}
      {visibleCount < matches.length && (
        <button type="button" onClick={() => setLimit(visibleCount + pageSize)}>
          {t("lc.star.showMore")}
        </button>
      )}
    </div>
  );
}
