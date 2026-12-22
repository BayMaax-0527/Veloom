import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CalendarDays,
  ChevronRight,
  FileText,
  Inbox,
  Mail,
  MessageSquare,
  Plug,
  Send,
} from "lucide-react";
import type {
  CoreDocument,
  EvidenceView,
  SourceCoverage,
  SourceKind,
} from "../../../shared/src/LoomCoreTypes.js";
import {
  CoreEvidenceDialog,
  EvidenceList,
  kindLabel,
  relationLabel,
  sharedPassages,
  shortTime,
} from "./CoreEvidenceDialog.js";
import { judgmentText, memoryExcerpt, priorityLabel, verifiedSummary } from "./CoreOverview.js";
import {
  comparisonText,
  matterName,
  panorama,
  periodOf,
  sourceLabel,
  verifiedEvidence,
  type Panorama,
  type PanoramaContext,
} from "./CorePanorama.js";
import { AsOf, CorePanoramaHighlights } from "./CorePanoramaHighlights.js";
import { targetFor, type LoomCatalog } from "./LoomCatalog.js";
import { projectLoomStars } from "./LoomStarProjection.js";
import { LoomLibraryStars } from "./LoomLibraryStars.js";
import { LoomReadingSheet } from "./LoomReadingSheet.js";
import { librarySensitive } from "../../../shared/src/LibraryAccess.js";
import { useT } from "../app/UseLocale.js";

export { CoreEvidenceDialog, EvidenceList, kindLabel, relationLabel, sharedPassages, shortTime };

interface Props extends PanoramaContext {
  documents: CoreDocument[];
  catalog?: LoomCatalog;
  sources: SourceCoverage[];
  open(id: string, ref?: string): void;
  focused?: string | null;
  focus(id: string | null): void;
}

const sourceIcon: Record<SourceKind, typeof Mail> = {
  workspace: FileText,
  capture: Inbox,
  chat: MessageSquare,
  cli: Plug,
  mcp: Plug,
  mail: Mail,
  calendar: CalendarDays,
  sent: Send,
};

// Use the same reading window and authorization as the highlights. An edit
// or a historical import alone is not evidence of an event in the past week.
function recentDocuments(catalog: LoomCatalog, view: Panorama) {
  if (!view.ready) return [];
  return [...catalog.library.values()]
    .flatMap((doc) => {
      if (doc.status !== "current" || doc.localReadingOnly || catalog.privateDocs.has(doc.id)) return [];
      const facts = verifiedEvidence(doc, view.sourceMap, view.at);
      if (!facts) return [];
      const recent = doc.paragraphs.flatMap((p) => {
        const anchor = targetFor(doc.id, p);
        if (
          catalog.paragraphs.get(anchor)?.paragraph !== p ||
          !p.refs.length ||
          p.refs.some((id) => !facts.has(id))
        )
          return [];
        const when = p.refs.map((id) => facts.get(id)!.when).sort((a, b) => Date.parse(b) - Date.parse(a))[0];
        return periodOf(when, view.at) === "recent" ? [{ doc, anchor, when, text: p.text }] : [];
      });
      return recent.sort((a, b) => Date.parse(b.when) - Date.parse(a.when)).slice(0, 1);
    })
    .sort((a, b) => Date.parse(b.when) - Date.parse(a.when))
    .slice(0, 7);
}

function RecentChanges({
  catalog,
  view,
  open,
  inspect,
}: {
  catalog: LoomCatalog;
  view: Panorama;
  open: Props["open"];
  inspect(doc: CoreDocument, evidence: EvidenceView, trigger: HTMLElement): void;
}) {
  const { t } = useT();
  const trigger = useRef<HTMLButtonElement>(null);
  const recent = useMemo(() => recentDocuments(catalog, view), [catalog, view]);
  const headline =
    view.notes[0]?.insight.note ||
    (view.compared && comparisonText(view.compared, view.sourceMap)) ||
    recent[0]?.text ||
    view.mine[0]?.proposal.title;
  if (!headline) return null;
  return (
    <LoomReadingSheet
      title={t("lc.map.recentChanges")}
      trigger={
        <button ref={trigger} className="lc-recent-change" type="button">
          <CalendarDays size={15} />
          <b>{t("lc.recent7d")}</b>
          <span>{memoryExcerpt(headline, 160)}</span>
          {view.incomplete && <small>{t("lc.map.partialRead")}</small>}
          <ChevronRight size={14} />
        </button>
      }
    >
      {(leave) => (
        <>
          <CorePanoramaHighlights
            view={view}
            labels={relationLabel}
            open={(id, anchor) => {
              leave();
              open(id, anchor);
            }}
            inspect={(doc, evidence) => {
              const button = trigger.current;
              leave();
              if (button) inspect(doc, evidence, button);
            }}
          />
          {!!recent.length && (
            <div className="lc-list lc-recent-docs">
              {!view.notes.length && !view.compared && !view.mine.length && <AsOf view={view} />}
              {recent.map(({ doc, anchor, text, when }) => (
                <button
                  type="button"
                  key={doc.id}
                  onClick={() => {
                    leave();
                    open(doc.id, anchor);
                  }}
                >
                  <span>
                    <small>
                      {doc.title} · {shortTime(when)}
                    </small>
                    {memoryExcerpt(text, 160)}
                  </span>
                  <ChevronRight size={14} />
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </LoomReadingSheet>
  );
}

export function LoomStarMapCanvas({
  documents,
  sources,
  open,
  focused,
  focus,
  progress,
  scopeRevision,
  owner,
  visibleActions,
  catalog,
}: Props) {
  const { t } = useT();
  const [inspection, setInspection] = useState<{
    id: string;
    ref: string;
    revision: number;
    scope?: number;
    trigger: HTMLElement;
  }>();
  const current = useMemo(
    () =>
      documents.filter(
        (d) =>
          d.status === "current" &&
          (!catalog ||
            catalog.legacy ||
            (catalog.contexts.has(d.id) &&
              !catalog.privateContext(d) &&
              !!d.documentRefs?.length &&
              d.documentRefs.every((r) => !!catalog.lookup(r, d.domain))))
      ),
    [documents, catalog]
  );
  const focusDoc = current.find((d) => d.id === focused || d.proposals.some((p) => p.id === focused));
  const view = useMemo(
    () =>
      panorama(focusDoc ? [focusDoc] : current, sources, { progress, owner, scopeRevision, visibleActions }),
    [current, focusDoc, sources, progress, owner, scopeRevision, visibleActions]
  );
  const inspect = (d: CoreDocument, e: EvidenceView, trigger: HTMLElement) =>
    setInspection({ id: d.id, ref: e.id, revision: d.revision, scope: scopeRevision, trigger });
  const libraryDoc = inspection && catalog?.library.get(inspection.id);
  const selected =
    inspection && inspection.scope === scopeRevision
      ? libraryDoc &&
        !catalog?.privateDocs.has(libraryDoc.id) &&
        !librarySensitive(libraryDoc) &&
        libraryDoc.revision === inspection.revision
        ? libraryDoc
        : view.matters.find(
            (m) => !m.masked && m.doc.id === inspection.id && m.doc.revision === inspection.revision
          )?.doc
      : undefined;
  const evidence = selected?.evidence.find((e) => e.id === inspection?.ref);
  // A hidden dialog should not reopen itself after permissions or sensitivity
  // change again. Require a fresh click to request the original.
  useEffect(() => {
    if (inspection && !evidence) setInspection(undefined);
  }, [inspection, evidence]);
  const highlights = !!(view.mine.length || view.compared || view.notes.length);
  const hasRecent = view.matters.some((m) => m.period === "recent");

  const graph = useMemo(
    () => (catalog && !catalog.legacy ? projectLoomStars(catalog, focused, false, t) : undefined),
    [catalog, focused, t]
  );
  if (catalog && graph)
    return (
      <div className="lc-map" aria-label={t("lc.map.panoramaAria")}>
        {!focused && (
          <RecentChanges
            key={catalog.scopeRevision}
            view={view}
            catalog={catalog}
            open={open}
            inspect={inspect}
          />
        )}
        <LoomLibraryStars
          graph={graph}
          catalog={catalog}
          open={open}
          focused={focused}
          focus={focus}
          inspect={inspect}
        />
        {selected && evidence && (
          <CoreEvidenceDialog
            key={evidence.id}
            doc={selected}
            evidence={evidence}
            returnFocus={inspection?.trigger}
            close={() => setInspection(undefined)}
          />
        )}
      </div>
    );

  return (
    <div className="lc-map" aria-label={t("lc.map.panoramaAria")}>
      {focusDoc && (
        <div className="lc-bar lc-map-head">
          <h2>{t("lc.map.focusedMatter")}</h2>
          <button type="button" onClick={() => focus(null)}>
            {t("lc.map.backToPanorama")}
          </button>
        </div>
      )}
      <CorePanoramaHighlights view={view} labels={relationLabel} open={open} inspect={inspect} />
      {(!focusDoc || !highlights) && (
        <div className="lc-bar lc-map-head">
          {!focusDoc && (
            <h2>
              {highlights
                ? t("lc.map.matterLoom")
                : hasRecent
                  ? t("lc.map.recentProgress")
                  : t("lc.map.currentMatters")}
            </h2>
          )}
          {!highlights && !!view.matters.length && <AsOf view={view} />}
        </div>
      )}
      {!view.matters.length && (
        <div className="lc-summary">
          {progress ? t("lc.map.emptyWithProgress") : t("lc.map.emptyInitial")}
        </div>
      )}
      {view.matters.map(({ doc: d, suggestions, pending, latest, period, masked }) => {
        const groups = new Map<string, EvidenceView[]>();
        for (const item of d.evidence) {
          if (!groups.has(item.origin)) groups.set(item.origin, []);
          groups.get(item.origin)!.push(item);
        }
        const periodName =
          period === "recent"
            ? t("lc.recent7d")
            : period === "background"
              ? t("lc.map.periodBackground")
              : t("lc.original");
        const personal = d.domain === "personal";
        const sensitive = !!d.risk || !!d.lookback?.risk || d.proposals.some((p) => !!p.risk);
        return (
          <article key={d.id} className="lc-lane" data-period={period}>
            <div className="lc-track">
              {[...groups.values()].map((group, i) => {
                const e = group[0];
                const src = view.sourceMap.get(e.source);
                const Icon = src ? sourceIcon[src.category] : FileText;
                const background = period === "recent" && periodOf(e.when, view.at) === "background";
                const label = masked
                  ? (src ? sourceLabel[src.category] : t("lc.original")) + " " + (i + 1)
                  : src?.category === "sent"
                    ? t("lc.map.sent")
                    : e.title;
                return (
                  <button
                    type="button"
                    key={e.origin}
                    title={
                      masked
                        ? t("lc.map.sourceTitleInMatter", { label })
                        : t("lc.map.sourceTitleOriginal", { label })
                    }
                    onClick={(event) => (masked ? open(d.id, e.id) : inspect(d, e, event.currentTarget))}
                  >
                    <Icon size={15} />
                    <span>{label}</span>
                    {background && <small>{t("lc.map.backgroundBadge")}</small>}
                    <small>{group.length}</small>
                  </button>
                );
              })}
            </div>
            <div className="lc-pivot">
              <div className="lc-row lc-secondary">
                <span>
                  {personal ? t("common.personal") : t("common.work")}
                  {!masked && (
                    <>
                      {" · "}
                      {d.group || t("lc.map.unspecifiedTeam")}
                      {d.period && " · " + d.period}
                    </>
                  )}
                </span>
                {latest ? (
                  <time dateTime={latest}>
                    {periodName} · {shortTime(latest)}
                  </time>
                ) : (
                  <span>{t("lc.map.timePending")}</span>
                )}
              </div>
              <button type="button" className="lc-link-title" onClick={() => open(d.id)}>
                {masked
                  ? personal
                    ? t("lc.map.viewPersonalMatter")
                    : t("lc.map.viewSensitiveMatter")
                  : matterName(d)}
                <ArrowRight size={15} />
              </button>
              {!masked && <p>{judgmentText(d) || t("lc.map.judgmentPending")}</p>}
              <div className="lc-row lc-minor">
                <button type="button" onClick={() => open(d.id, d.evidence[0]?.id)}>
                  {t("lc.map.evidenceLinks", { evidence: d.evidence.length, links: d.links.length })}
                </button>
                {d.lookback && !masked && (
                  <button type="button" onClick={() => open(d.id, "lookback")}>
                    {d.lookback.status === "matched"
                      ? t("lc.map.lookbackMatched")
                      : t("lc.map.lookbackUnverified")}
                  </button>
                )}
                {current.length > 1 && !focusDoc && (
                  <button type="button" onClick={() => focus(d.id)}>
                    {t("lc.map.focus")}
                  </button>
                )}
              </div>
            </div>
            <div className="lc-outcome">
              {suggestions.map((p) => (
                <button type="button" key={p.id} onClick={() => open(d.id, p.id)}>
                  <b>
                    {priorityLabel[p.priority] && (
                      <span className="lc-urgent">{priorityLabel[p.priority]} · </span>
                    )}
                    {kindLabel[p.kind]}
                  </b>
                  {masked ? t("lc.viewInMatter") : p.title}
                  {!masked && p.due && <small>{p.due}</small>}
                  {p.risk && (
                    <span className="lc-risk">
                      <AlertTriangle size={13} />
                      {t("lc.sensitiveHint")}
                    </span>
                  )}
                </button>
              ))}
              {pending ? (
                <span className="lc-warn">{pending}</span>
              ) : (
                !suggestions.length && (
                  <span>
                    {!masked && verifiedSummary(d)
                      ? t("lc.map.noMoreSuggestions")
                      : !masked && d.insights?.length
                        ? t("lc.map.fyiOnly")
                        : t("lc.map.noActionSuggestions")}
                  </span>
                )
              )}
              {sensitive && !suggestions.some((p) => p.risk) && (
                <span className="lc-risk">
                  <AlertTriangle size={13} />
                  {t("lc.sensitiveHint")}
                </span>
              )}
            </div>
          </article>
        );
      })}
      {selected && evidence && (
        <CoreEvidenceDialog
          key={evidence.id}
          doc={selected}
          evidence={evidence}
          returnFocus={inspection?.trigger}
          close={() => setInspection(undefined)}
        />
      )}
    </div>
  );
}
