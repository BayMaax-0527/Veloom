import { CoreNavigation, CoreToolbar } from "./CoreToolbar.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, LoaderCircle } from "lucide-react";
import type { ProjectRecord } from "../../../shared/src/Types.js";
import type { CoreProgress } from "../../../shared/src/LoomCoreTypes.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import {
  continuableSources,
  isSensitiveMatter,
  judgmentText,
  MAX_AUTO_CONTINUATION_ROUNDS,
  pendingJudgment,
  progressText,
  progressWarning,
  shouldAutoContinueBacklog,
  type LoomWorkspaceSnapshot,
} from "./CoreOverview.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import { LoomCoverageCard } from "./LoomCoverageCard.js";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import { LoomSidebarV2, type LoomDocCategoryFilter, type LoomSidebarV2Props } from "./LoomSidebarV2.js";
import { LoomStarMapCanvas, shortTime } from "./LoomStarMapCanvas.js";
import { LoomWorkbenchV2DocDetail } from "./LoomWorkbenchV2DocDetail.js";
import { unavailableDocument } from "./CoreDocumentAccess.js";
import { buildLoomCatalog, findDocuments, type LoomCatalog } from "./LoomCatalog.js";
import { DocumentList, MatterDetail, MatterHistory, MatterList } from "./LoomCatalogViews.js";
import { LoomReadingSheet } from "./LoomReadingSheet.js";
type LoomSettingsSubTab = "sources" | "records";

export { LoomSidebarV2 };
export type { LoomDocCategoryFilter, LoomSidebarV2Props, LoomWorkspaceSnapshot };
export type LoomSubView = "graph" | "situation" | "matters" | "docs";

export interface LoomWorkbenchV2ViewProps {
  project: ProjectRecord | null;
  snapshot: LoomWorkspaceSnapshot | null;
  catalog?: LoomCatalog;
  subView: LoomSubView;
  activeRoleFilter: LoomDocCategoryFilter;
  searchQuery: string;
  docReturnTarget: "graph" | "list";
  starMapMode: "panorama" | "focus";
  focusedCoreId: string | null;
  selectedDocId: string | null;
  highlightedAnchorId: string | null;
  refreshSignal: number;
  loading?: boolean;
  runningCycle: boolean;
  cycleFeedback?: { tone: "info" | "error"; text: string } | null;
  onClearCycleFeedback?: () => void;
  onSearchQueryChange: (query: string) => void;
  onPickProject: () => void;
  onOpenPlugins?: () => void;
  onOpenLoomSettings?: (tab?: LoomSettingsSubTab, date?: string) => void;
  onSubViewChange: (view: LoomSubView) => void;
  onOpenStarMap?: () => void;
  onSelectRoleFilter?: (role: LoomDocCategoryFilter) => void;
  onStarMapModeChange: (mode: "panorama" | "focus", coreId?: string | null) => void;
  onSelectDoc: (docId: string | null, anchorId?: string | null, returnTarget?: "graph" | "list") => void;
  onOpenTodoAction: (actionId: string) => void;
  onReview?: (id: string, anchor: string) => void;
  onBack?: () => void;
  onRefreshAll: () => Promise<void>;
  onRunFastCycle: () => Promise<void>;
  loadError?: string;
  onAskHere?: (prompt: string, label?: string) => void;
  inboxRequest?: { date: string } | null;
  onInboxRequestHandled?: () => void;
}

export function LoomWorkbenchV2View(props: LoomWorkbenchV2ViewProps) {
  const { t } = useT();
  const {
    snapshot: s,
    selectedDocId,
    subView,
    onRefreshAll,
    runningCycle,
    onRunFastCycle,
    searchQuery,
  } = props;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [live, setLive] = useState<CoreProgress>();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [editingId, setEditingId] = useState<string>();
  const scroll = useRef<HTMLDivElement>(null);
  const catalog = useMemo(() => (s ? (props.catalog ?? buildLoomCatalog(s)) : undefined), [s, props.catalog]);
  const files = useMemo(
    () =>
      catalog && subView === "docs" && !selectedDocId
        ? findDocuments(catalog, searchQuery).filter(
            ({ doc }) =>
              !props.activeRoleFilter ||
              props.activeRoleFilter === "all" ||
              doc.role === props.activeRoleFilter
          )
        : [],
    [catalog, searchQuery, props.activeRoleFilter, subView, selectedDocId]
  );
  const visibleActions = useMemo(() => new Set(catalog?.tasks.keys()), [catalog]);
  useEffect(() => window.veloom.loom2.onProgress((p) => setLive(p.status === "running" ? p : undefined)), []);
  useEffect(() => {
    if (!runningCycle) setLive(undefined);
  }, [runningCycle, s?.progress?.status, s?.progress?.runId]);
  useEffect(() => {
    if (subView === "situation") {
      props.onOpenLoomSettings?.("sources");
      props.onSubViewChange("graph");
    }
    if (props.inboxRequest) {
      props.onOpenLoomSettings?.("records", props.inboxRequest.date);
      props.onInboxRequestHandled?.();
    }
  }, [subView, props.inboxRequest]);
  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [subView, selectedDocId, props.focusedCoreId]);

  // Losing access between typing and autosave must not unmount the only copy
  // of the owner's input. Never retain an old snapshot to achieve this.
  const busy = runningCycle || live?.status === "running" || s?.progress?.status === "running";
  useEffect(() => {
    if (!busy) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [busy]);
  const id = editingId ?? (subView === "docs" || subView === "matters" ? selectedDocId : null);
  const library = id && catalog?.library.get(id);
  const matter = id && catalog?.matters.get(id);
  const visible = id ? library || catalog?.contexts.get(id) : undefined;
  const detail = visible ?? (editingId ? unavailableDocument(editingId) : undefined);
  const back = () =>
    props.onBack
      ? props.onBack()
      : navigate(
          props.docReturnTarget === "graph"
            ? "graph"
            : matter || catalog?.legacy
              ? "matters"
              : library
                ? "docs"
                : "graph"
        );
  const editor =
    matter && catalog ? (
      <MatterDetail catalog={catalog} matter={matter} open={inspect} />
    ) : (
      detail && (
        <LoomWorkbenchV2DocDetail
          key={detail.id}
          doc={detail}
          scopeRevision={s?.options.revision}
          catalog={catalog}
          onOpen={inspect}
          navigation={
            library && (
              <CoreNavigation
                view="docs"
                matterCount={catalog!.matters.size}
                libraryCount={catalog!.library.size}
                navigate={navigate}
              />
            )
          }
          highlight={props.highlightedAnchorId}
          busy={busy}
          run={onRunFastCycle}
          onSaved={onRefreshAll}
          retryRead={onRefreshAll}
          onDirtyChange={(dirty) => setEditingId(dirty ? detail.id : undefined)}
          goBack={back}
        />
      )
    );
  if (!s && editor)
    return (
      <div className="lv2-page vl-management-page lc lc-screen">
        <div key="content" className="lc-scroll" ref={scroll}>
          <div className="lc-wrap">{editor}</div>
        </div>
      </div>
    );
  if (!s || !catalog)
    return (
      <div className="lc lc-center">
        {props.loadError || t("lc.wb.loading")}
        {props.loadError && (
          <button type="button" className="vl-modal-pill-btn" onClick={onRefreshAll}>
            {t("lc.retry")}
          </button>
        )}
      </div>
    );
  const { options, coverage } = s;
  const documents = [...catalog.contexts.values()];
  const enabled = options.enabled;
  const progress = live || s.progress;
  const inList = (subView === "docs" || subView === "matters") && !id;
  const hasContent = !!(coverage.length || catalog.library.size || catalog.matters.size || documents.length);
  const view = library
    ? "docs"
    : matter
      ? "matters"
      : detail && !catalog.legacy
        ? catalog.relatedMatters.has(detail.id)
          ? "matters"
          : "graph"
        : subView === "docs" && !catalog.legacy
          ? "docs"
          : subView === "docs" || subView === "matters"
            ? "matters"
            : "graph";
  const q = searchQuery.trim().toLowerCase();
  const items = catalog.legacy
    ? documents.filter(
        (d) => !q || [d.title, d.body, d.conclusion, d.group].join(" ").toLowerCase().includes(q)
      )
    : [];
  const attention =
    !busy && enabled
      ? coverage.length
        ? progressWarning(s, catalog.legacy ? "matter" : "judgment")
        : options.scopeIssue
      : "";
  async function stop() {
    try {
      await window.veloom.loom2.core.cancel();
    } catch (e) {
      setError(formatIpcError(e, t("lc.wb.stopFailed")));
    } finally {
      await onRefreshAll();
    }
  }
  const canRun = enabled && !options.unavailable && coverage.some((c) => !c.paused);
  const gapSources = continuableSources(s);
  async function retry(sources: string[]) {
    if (pending || busy || !(await flushAllAutoSaves("loom"))) return;
    setPending(true);
    setError("");
    try {
      let report = await window.veloom.loom2.core.retry(sources);
      let round = 1;
      while (round < MAX_AUTO_CONTINUATION_ROUNDS && shouldAutoContinueBacklog(report)) {
        await onRefreshAll();
        round += 1;
        const next = await window.veloom.loom2.core.retry(sources);
        if (next.runId === report.runId) break;
        report = next;
      }
    } catch (e) {
      setError(formatIpcError(e, t("lc.wb.retryFailed")));
    } finally {
      setPending(false);
      setLive(undefined);
      await onRefreshAll();
    }
  }
  async function inspect(target: string, anchor?: string) {
    if (!(await flushAllAutoSaves("loom"))) return;
    if (
      anchor &&
      props.onReview &&
      catalog?.relatedTasks
        .get(target)
        ?.some((task) => task.proposals.some((p) => p.id === anchor && p.state !== "changed"))
    ) {
      props.onReview(target, anchor);
      return;
    }
    props.onSelectDoc(target, anchor ?? null, id ? props.docReturnTarget : inList ? "list" : "graph");
    props.onSubViewChange(catalog?.matters.has(target) ? "matters" : "docs");
  }
  async function navigate(nextView: LoomSubView) {
    if (!(await flushAllAutoSaves("loom"))) return;
    if (subView !== nextView) props.onSearchQueryChange("");
    props.onSelectDoc(null);
    props.onSubViewChange(nextView);
    if (nextView === "graph") props.onStarMapModeChange("panorama");
  }
  async function toggle() {
    setPending(true);
    setError("");
    try {
      if (enabled && !(await saveBeforeLoomScopeChange())) return;
      await window.veloom.loom2.core.setEnabled(!enabled);
      await onRefreshAll();
    } catch (e) {
      setError(formatIpcError(e, t("lc.wb.toggleFailed")));
    } finally {
      setPending(false);
    }
  }
  const openSettings = async (targetTab: LoomSettingsSubTab = "sources") => {
    if (await flushAllAutoSaves("loom")) {
      props.onOpenLoomSettings?.(targetTab);
    }
  };
  const retryGaps = !pending && canRun && !busy ? retry : undefined;
  return (
    <div className="lv2-page vl-management-page lc lc-screen">
      {!library && (
        <CoreToolbar
          actions={matter && <MatterHistory catalog={catalog} matter={matter} open={inspect} />}
          documents={catalog.legacy ? items : view === "docs" ? files.map((item) => item.doc) : []}
          view={view}
          matterCount={catalog.legacy ? documents.length : catalog.matters.size}
          libraryCount={catalog.library.size}
          list={inList && enabled && hasContent}
          search={searchQuery}
          setSearch={props.onSearchQueryChange}
          busy={busy}
          canRun={canRun}
          navigate={navigate}
          settings={() => void openSettings("sources")}
          refresh={onRunFastCycle}
          stop={stop}
        />
      )}
      {busy && (
        <div className="lc-status" role="status">
          <LoaderCircle size={15} className="lc-rotate" />
          {progress?.status === "running" ? progressText(progress, nowMs) : t("lc.wb.preparing")}
        </div>
      )}
      {attention ? (
        <div className="lc-status lc-gap" role="status">
          <span>{attention}</span>
          {options.scopeIssue && (
            <button type="button" onClick={() => void openSettings("sources")}>
              {t("lc.wb.checkScope")}
            </button>
          )}
          {retryGaps && gapSources.length > 0 && (
            <button type="button" onClick={() => void retryGaps(gapSources)}>
              {t("lc.wb.continueRemaining")}
            </button>
          )}
          {(coverage.length > 0 || Boolean(s.progress)) && (
            <LoomReadingSheet
              title={t("lc.wb.coverageSheetTitle")}
              trigger={<button type="button">{t("lc.viewDetails")}</button>}
            >
              {(leave) => (
                <LoomCoverageCard
                  state={s}
                  retry={
                    retryGaps &&
                    ((sources) => {
                      leave();
                      void retryGaps(sources);
                    })
                  }
                />
              )}
            </LoomReadingSheet>
          )}
        </div>
      ) : (
        !busy &&
        enabled &&
        (coverage.length > 0 || Boolean(progress)) && (
          <div className="lc-status" role="status">
            <span>
              {progress && progress.status !== "completed"
                ? progressText(progress)
                : (() => {
                    const receivedTotal = coverage.reduce((n, c) => n + c.received, 0);
                    const clearedSkippedTotal = coverage.reduce((n, c) => n + (c.clearedSkipped ?? 0), 0);
                    return clearedSkippedTotal > 0
                      ? t("lc.wb.verifiedWithSkipped", {
                          count: receivedTotal,
                          skipped: clearedSkippedTotal,
                        })
                      : t("lc.wb.verifiedOriginals", { count: receivedTotal });
                  })()}
            </span>
            <LoomReadingSheet
              title={t("lc.wb.coverageSheetTitle")}
              trigger={<button type="button">{t("lc.viewDetails")}</button>}
            >
              {(leave) => (
                <LoomCoverageCard
                  state={s}
                  retry={
                    retryGaps &&
                    ((sources) => {
                      leave();
                      void retryGaps(sources);
                    })
                  }
                />
              )}
            </LoomReadingSheet>
          </div>
        )
      )}
      <div key="content" className="lc-scroll" ref={scroll}>
        <div className={"lc-wrap" + (id ? " is-reading" : "")}>
          {error && (
            <div role="alert" className="lc-alert">
              {error}
            </div>
          )}
          {enabled && options.unavailable && <div className="lc-alert">{options.unavailable}</div>}
          {editor}
          {!enabled || !hasContent ? (
            !editor && (
              <div className="lc-empty">
                <LoomGraphIcon size={40} />
                <h1>{enabled ? t("lc.wb.emptyTitleEnabled") : t("lc.wb.emptyTitleDisabled")}</h1>
                <p>{t("lc.wb.emptyDesc1")}</p>
                <p>{t("lc.wb.emptyDesc2")}</p>
                <button
                  type="button"
                  className="vl-capsule-pill vl-capsule-primary"
                  disabled={pending}
                  onClick={() => (enabled ? void openSettings("sources") : void toggle())}
                >
                  {enabled ? t("loomi.chooseSources") : t("lc.wb.enableLoom")}
                  <ChevronRight size={15} />
                </button>
              </div>
            )
          ) : (
            <>
              {id && !editor && (
                <div className="lc-empty">
                  <p role="status">{t("lc.wb.notInScope")}</p>
                  <button type="button" className="vl-modal-pill-btn" onClick={back}>
                    {t("lc.back")}
                  </button>
                </div>
              )}
              {!id && (
                <>
                  {progress && !busy && !attention && progress.status !== "completed" && (
                    <div className="lc-status" role="status">
                      {progressText(progress)}
                    </div>
                  )}
                  {inList && !catalog.legacy ? (
                    view === "docs" ? (
                      <DocumentList items={files} open={inspect} searching={!!q} />
                    ) : (
                      <MatterList catalog={catalog} open={inspect} search={q} />
                    )
                  ) : inList ? (
                    <div>
                      <div className="lc-list lc-matters">
                        {!!items.length && (
                          <div className="lc-list-labels">
                            <span>{t("lc.wb.colMatterJudgment")}</span>
                            <span>{t("sidebar.sortUpdated")}</span>
                          </div>
                        )}
                        {items.map((d) => (
                          <button type="button" key={d.id} onClick={() => inspect(d.id)}>
                            <span>
                              <b>{d.title}</b>
                              <small>
                                {isSensitiveMatter(d) && (
                                  <span className="lc-urgent">{t("lc.wb.sensitivePrefix")}</span>
                                )}
                                {d.status === "history"
                                  ? t("lc.history")
                                  : pendingJudgment(d) || judgmentText(d)}
                              </small>
                            </span>
                            <small>{shortTime(d.createdAt)}</small>
                            <ChevronRight size={15} />
                          </button>
                        ))}
                      </div>
                      {!items.length && (
                        <p className="lc-secondary">
                          {q ? t("lc.wb.noMatchMatters") : t("lc.wb.emptyMatters")}
                        </p>
                      )}
                    </div>
                  ) : (
                    <LoomStarMapCanvas
                      documents={documents}
                      sources={coverage}
                      open={inspect}
                      catalog={catalog}
                      progress={s.progress}
                      scopeRevision={options.revision}
                      owner={options.selection.name}
                      visibleActions={visibleActions}
                      focused={props.starMapMode === "focus" ? props.focusedCoreId : null}
                      focus={(nextId) => props.onStarMapModeChange(nextId ? "focus" : "panorama", nextId)}
                    />
                  )}
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
