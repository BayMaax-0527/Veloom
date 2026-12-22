import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
import { ArrowUpRight, ChevronRight, CalendarDays } from "lucide-react";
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
const verbs: Record<CoreProposal["kind"], string> = {
  decision: "待你拍板",
  draft: "回复待审",
  document: "文稿待审",
  plan: "方案待审",
  patch: "修改待审",
  todo: "由你处理",
};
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
  if (!view.ready) return null;
  return (
    <small className="lc-as-of">
      {view.incomplete ? "仅据已读部分" : "依据已读原件"} · 截至{" "}
      <time dateTime={new Date(view.at).toISOString()}>{date.format(view.at)}</time>
    </small>
  );
}

function Citations({ view, entry, inspect }: Pick<Props, "view" | "inspect"> & { entry: SourceLine }) {
  const { doc, evidence } = entry;
  const labels = evidence.map((e) => {
    const scope = view.sourceMap.get(e.source)!;
    const background = periodOf(e.when, view.at) === "background" ? "背景 · " : "";
    return background + sourceLabel[scope.category] + " " + day.format(Date.parse(e.when));
  });
  const button = (e: EvidenceView, i: number) => {
    const duplicate = labels.indexOf(labels[i]) !== labels.lastIndexOf(labels[i]);
    const label = labels[i] + (duplicate ? " · " + (i + 1) : "");
    return (
      <button
        key={e.id}
        type="button"
        aria-label={"查看" + matterName(doc) + "的原文 · " + label}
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
          <summary>另有 {evidence.length - 2} 条原文</summary>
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
    <section className={"lc-highlights" + (brief ? " is-brief" : "")} aria-label="近 7 天要点">
      <div className="lc-bar">
        <h2>
          <CalendarDays size={15} aria-hidden />近 7 天
        </h2>
        <AsOf view={view} />
      </div>
      {!!mine.length && (
        <div className="lc-highlight lc-mine">
          <b className="lc-highlight-label">与你有关</b>
          <div className="lc-personal-lines">
            {mine.map(({ matter: { doc }, proposal }) => (
              <button key={doc.id} type="button" onClick={() => open(doc.id, proposal.id)}>
                <strong>{matterName(doc)}</strong>
                <span>{[verbs[proposal.kind], proposal.due].filter(Boolean).join(" · ")}</span>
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
        <section className="lc-observations" aria-label="组织动向">
          <div className="lc-row">
            <h3>组织动向</h3>
            <small>仅供了解</small>
          </div>
          {notes.slice(0, 2).map(observation)}
          {notes.length > 2 && (
            <details className="lc-additional">
              <summary>其他 {notes.length - 2} 条动向</summary>
              {notes.slice(2).map(observation)}
            </details>
          )}
        </section>
      )}
    </section>
  );
}
