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
      title="近期变化"
      trigger={
        <button ref={trigger} className="lc-recent-change" type="button">
          <CalendarDays size={15} />
          <b>近 7 天</b>
          <span>{memoryExcerpt(headline, 160)}</span>
          {view.incomplete && <small>仅据已读部分</small>}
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
    () => (catalog && !catalog.legacy ? projectLoomStars(catalog, focused) : undefined),
    [catalog, focused]
  );
  if (catalog && graph)
    return (
      <div className="lc-map" aria-label="脉络全景">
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
    <div className="lc-map" aria-label="脉络全景">
      {focusDoc && (
        <div className="lc-bar lc-map-head">
          <h2>聚焦事项</h2>
          <button type="button" onClick={() => focus(null)}>
            回到全景
          </button>
        </div>
      )}
      <CorePanoramaHighlights view={view} labels={relationLabel} open={open} inspect={inspect} />
      {(!focusDoc || !highlights) && (
        <div className="lc-bar lc-map-head">
          {!focusDoc && <h2>{highlights ? "事项脉络" : hasRecent ? "近期进展" : "当前事项"}</h2>}
          {!highlights && !!view.matters.length && <AsOf view={view} />}
        </div>
      )}
      {!view.matters.length && (
        <div className="lc-summary">
          {progress
            ? "还没有可核实的当前事项。可在脉络设置中查看已读范围和未读原因。"
            : "首次更新将从近 7 天的工作开始。可在脉络设置中核对读取范围。"}
        </div>
      )}
      {view.matters.map(({ doc: d, suggestions, pending, latest, period, masked }) => {
        const groups = new Map<string, EvidenceView[]>();
        for (const item of d.evidence) {
          if (!groups.has(item.origin)) groups.set(item.origin, []);
          groups.get(item.origin)!.push(item);
        }
        const periodName =
          period === "recent" ? "近 7 天" : period === "background" ? "第 8 至 30 天 · 背景" : "原件";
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
                  ? (src ? sourceLabel[src.category] : "原件") + " " + (i + 1)
                  : src?.category === "sent"
                    ? "已发送"
                    : e.title;
                return (
                  <button
                    type="button"
                    key={e.origin}
                    title={label + (masked ? " · 在事项内查看" : " · 查看原件")}
                    onClick={(event) => (masked ? open(d.id, e.id) : inspect(d, e, event.currentTarget))}
                  >
                    <Icon size={15} />
                    <span>{label}</span>
                    {background && <small>背景</small>}
                    <small>{group.length}</small>
                  </button>
                );
              })}
            </div>
            <div className="lc-pivot">
              <div className="lc-row lc-secondary">
                <span>
                  {personal ? "个人" : "工作"}
                  {!masked && (
                    <>
                      {" · "}
                      {d.group || "未指定团队"}
                      {d.period && " · " + d.period}
                    </>
                  )}
                </span>
                {latest ? (
                  <time dateTime={latest}>
                    {periodName} · {shortTime(latest)}
                  </time>
                ) : (
                  <span>原件时间待核实</span>
                )}
              </div>
              <button type="button" className="lc-link-title" onClick={() => open(d.id)}>
                {masked ? (personal ? "查看个人事项" : "查看敏感事项") : matterName(d)}
                <ArrowRight size={15} />
              </button>
              {!masked && <p>{judgmentText(d) || "判断待核实"}</p>}
              <div className="lc-row lc-minor">
                <button type="button" onClick={() => open(d.id, d.evidence[0]?.id)}>
                  {d.evidence.length} 条依据 · {d.links.length} 处关联
                </button>
                {d.lookback && !masked && (
                  <button type="button" onClick={() => open(d.id, "lookback")}>
                    {d.lookback.status === "matched" ? "历史原件已核对" : "历史原件未核实"}
                  </button>
                )}
                {current.length > 1 && !focusDoc && (
                  <button type="button" onClick={() => focus(d.id)}>
                    聚焦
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
                  {masked ? "在事项内查看" : p.title}
                  {!masked && p.due && <small>{p.due}</small>}
                  {p.risk && (
                    <span className="lc-risk">
                      <AlertTriangle size={13} />
                      可能含敏感信息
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
                      ? "暂无其他建议"
                      : !masked && d.insights?.length
                        ? "仅供了解"
                        : "暂无行动建议"}
                  </span>
                )
              )}
              {sensitive && !suggestions.some((p) => p.risk) && (
                <span className="lc-risk">
                  <AlertTriangle size={13} />
                  可能含敏感信息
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
