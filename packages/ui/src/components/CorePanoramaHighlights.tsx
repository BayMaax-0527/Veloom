import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
import { ArrowUpRight, ChevronRight, CalendarDays } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import type {
  CoreDocument,
  CoreLink,
  CoreProposal,
  EvidenceView,
} from "../../../shared/src/LoomCoreTypes.js";
import {
  comparisonText,
  insightLabel,
  matterName,
  periodOf,
  sourceLabel,
  type Observation,
  type Panorama,
  type SourceLine,
} from "./CorePanorama.js";

interface Props {
  view: Panorama;
  labels: Record<CoreLink["relation"], string>;
  open(id: string, anchor?: string): void;
  inspect(doc: CoreDocument, ref: EvidenceView, trigger: HTMLElement): void;
}
const verbKeys = {
  decision: "cm.panorama.verb.decision",
  draft: "cm.panorama.verb.draft",
  document: "cm.panorama.verb.document",
  plan: "cm.panorama.verb.plan",
  patch: "cm.panorama.verb.patch",
  todo: "cm.panorama.verb.todo",
} as const satisfies Record<CoreProposal["kind"], string>;
const day = {
  format: (value: Date | number) => formatLocaleDateTime(value, { month: "numeric", day: "numeric" }),
};
const date = {
  format: (value: Date | number) =>
    formatLocaleDateTime(value, {
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }),
};

export function AsOf({ view }: { view: Panorama }) {
  const { t } = useT();
  if (!view.ready) return null;
  return (
    <small className="lc-as-of">
      {t(view.incomplete ? "cm.panorama.asOfPartial" : "cm.panorama.asOfFull")}{" "}
      <time dateTime={new Date(view.at).toISOString()}>{date.format(view.at)}</time>
    </small>
  );
}

function Citations({ view, entry, inspect }: Pick<Props, "view" | "inspect"> & { entry: SourceLine }) {
  const { t } = useT();
  const { doc, evidence } = entry;
  const labels = evidence.map((e) => {
    const scope = view.sourceMap.get(e.source)!;
    const background = periodOf(e.when, view.at) === "background" ? t("cm.panorama.backgroundPrefix") : "";
    return background + sourceLabel[scope.category] + " " + day.format(Date.parse(e.when));
  });
  const button = (e: EvidenceView, i: number) => {
    const duplicate = labels.indexOf(labels[i]) !== labels.lastIndexOf(labels[i]);
    const label = labels[i] + (duplicate ? " · " + (i + 1) : "");
    return (
      <button
        key={e.id}
        type="button"
        aria-label={t("cm.panorama.viewSourceAria", { name: matterName(doc), label })}
        onClick={(event) => inspect(doc, e, event.currentTarget)}
      >
        {label}
        <ArrowUpRight aria-hidden size={13} />
      </button>
    );
  };
  return (
    <div className="lc-citations">
      {evidence.slice(0, 2).map(button)}
      {evidence.length > 2 && (
        <details>
          <summary>{t("cm.panorama.moreSources", { count: evidence.length - 2 })}</summary>
          {evidence.slice(2).map((e, i) => button(e, i + 2))}
        </details>
      )}
    </div>
  );
}

function ObservationLine({
  view,
  inspect,
  open,
  entry,
}: Pick<Props, "view" | "inspect" | "open"> & { entry: Observation }) {
  useT();
  const { doc, insight } = entry;
  return (
    <div className="lc-highlight" data-insight={insight.kind}>
      <b className="lc-highlight-label">{insightLabel[insight.kind]}</b>
      <div className="lc-highlight-copy">
        <button type="button" onClick={() => open(doc.id, entry.evidence[0].id)}>
          {[doc.group, matterName(doc)].filter(Boolean).join(" · ")}
          <ChevronRight aria-hidden size={13} />
        </button>{" "}
        {insight.note}
      </div>
      <Citations view={view} entry={entry} inspect={inspect} />
    </div>
  );
}

export function CorePanoramaHighlights({ view, labels, open, inspect }: Props) {
  const { t } = useT();
  const { mine, compared, notes } = view;
  if (!mine.length && !compared && !notes.length) return null;
  const observation = (entry: Observation) => (
    <ObservationLine
      key={JSON.stringify([entry.doc.id, entry.insight.note])}
      entry={entry}
      view={view}
      inspect={inspect}
      open={open}
    />
  );
  const brief = !!mine.length && !compared && !notes.length;
  return (
    <section
      className={"lc-highlights" + (brief ? " is-brief" : "")}
      aria-label={t("cm.panorama.highlightsAria")}
    >
      <div className="lc-bar">
        <h2>
          <CalendarDays size={15} aria-hidden />
          {t("cm.panorama.recent7Days")}
        </h2>
        <AsOf view={view} />
      </div>
      {!!mine.length && (
        <div className="lc-highlight lc-mine">
          <b className="lc-highlight-label">{t("cm.panorama.relatedToYou")}</b>
          <div className="lc-personal-lines">
            {mine.map(({ matter: { doc }, proposal }) => (
              <button key={doc.id} type="button" onClick={() => open(doc.id, proposal.id)}>
                <strong>{matterName(doc)}</strong>
                <span>{[t(verbKeys[proposal.kind]), proposal.due].filter(Boolean).join(" · ")}</span>
                <ChevronRight aria-hidden size={14} />
              </button>
            ))}
          </div>
        </div>
      )}
      {compared && (
        <div className="lc-highlight lc-compared">
          <b className="lc-highlight-label">{labels[compared.link.relation]}</b>
          <div className="lc-highlight-copy">
            <button type="button" onClick={() => open(compared.doc.id, compared.link.left)}>
              {matterName(compared.doc)}
              <ChevronRight aria-hidden size={13} />
            </button>{" "}
            {comparisonText(compared, view.sourceMap)}
          </div>
          <Citations view={view} entry={compared} inspect={inspect} />
        </div>
      )}
      {!!notes.length && (
        <section className="lc-observations" aria-label={t("cm.panorama.orgTrends")}>
          <div className="lc-row">
            <h3>{t("cm.panorama.orgTrends")}</h3>
            <small>{t("cm.panorama.forInfoOnly")}</small>
          </div>
          {notes.slice(0, 2).map(observation)}
          {notes.length > 2 && (
            <details className="lc-additional">
              <summary>{t("cm.panorama.moreTrends", { count: notes.length - 2 })}</summary>
              {notes.slice(2).map(observation)}
            </details>
          )}
        </section>
      )}
    </section>
  );
}
