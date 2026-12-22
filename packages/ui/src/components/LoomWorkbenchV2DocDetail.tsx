import { getVeloomClient } from "../services/VeloomClient.js";
import { CoreExport } from "./CoreExport.js";
import React, { useLayoutEffect, useEffect, useRef, useState } from "react";
import { History, Pencil, Save } from "lucide-react";
import type { CoreDocument, CoreProposal, CoreRevision } from "../../../shared/src/LoomCoreTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { flushAllAutoSaves, useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import { CoreEvidenceDialog, EvidenceList, shortTime } from "./LoomStarMapCanvas.js";
import {
  changedPreview,
  verifiedSummary,
  pendingJudgment,
  requestFor,
  type RequestTicket,
} from "./CoreOverview.js";
import { CoreContextNotes } from "./CoreContextNotes.js";
import { CoreLearning } from "./CoreLearning.js";
import { CoreDeliveryReview } from "./CoreDeliveryReview.js";
import { CoreProposalCard } from "./CoreProposalCard.js";
import { CoreDocumentConflict } from "./CoreDocumentConflict.js";
import { HeldDocumentInput, noteReadText, unavailableDocument } from "./CoreDocumentAccess.js";
import { confirmAction } from "./ConfirmDialog.js";
import { afterDocumentSave, sameText, type DocumentText } from "./CoreDocumentMerge.js";
import { taskOutputs } from "./LoomCatalogViews.js";
import type { LoomCatalog, OpenLoomItem } from "./LoomCatalog.js";
import { MarkdownBlocks } from "./MarkdownView.js";

interface Props {
  doc: CoreDocument;
  catalog?: LoomCatalog;
  onOpen?: OpenLoomItem;
  scopeRevision?: number;
  highlight?: string | null;
  highlightSeq?: number;
  goBack?: () => void;
  run?: () => Promise<void>;
  compact?: boolean;
  navigation?: React.ReactNode;
  maximize?(): void;
  onDirtyChange?: (dirty: boolean) => void;
  onSaved?: () => Promise<void> | void;
  onWritten?(revision: number): void;
  retryRead?: () => Promise<void>;
  busy?: boolean;
}

import { AUTHOR_LABELS, LoomLibraryDocArticle, Versions } from "./LoomWorkbenchV2DocVersions.js";
export { Versions };

/** Scoped to doc.id by both main and right-side hosts. An in-flight save retains its original base. */
export function LoomWorkbenchV2DocDetail({
  doc,
  catalog,
  onOpen,
  scopeRevision,
  goBack,
  run,
  compact,
  navigation,
  maximize,
  busy,
  highlight,
  highlightSeq,
  onSaved,
  onDirtyChange,
  retryRead,
  onWritten,
}: Props) {
  const { t } = useT();
  const core = getVeloomClient().loom2.core;
  const library = catalog?.library.get(doc.id);
  const historicalJudgment = doc.status === "history" && doc.id.startsWith("backup:");
  const isContext = catalog && !catalog.legacy && !library;
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(doc.title);
  const [body, setBody] = useState(doc.body);
  const [head, setHead] = useState<CoreRevision>(doc);
  const [error, setError] = useState("");
  const [history, setHistory] = useState<CoreRevision[] | null>(null);
  const [sources, setSources] = useState(false);
  const [inspecting, setInspecting] = useState<string>();
  const inspectTrigger = useRef<HTMLElement | undefined>(undefined);
  function inspect(id: string) {
    inspectTrigger.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    setInspecting(id);
  }
  const [conflict, setConflict] = useState<DocumentText>();
  const [review, setReview] = useState(0);
  const [resolving, setResolving] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [mergedRevision, setMergedRevision] = useState<number>();
  const [unavailable, setUnavailable] = useState(false);
  const [checkedScope, setCheckedScope] = useState(scopeRevision);
  const [retry, setRetry] = useState(0);
  const blocked = useRef(false);
  const submitting = useRef(false);
  const scopeSeq = useRef(0);
  const activeDocIdRef = useRef(doc.id);
  const revisionRef = useRef(doc.revision);
  const historySeq = useRef(0);
  const pendingRequest = useRef<RequestTicket | null>(null);
  const [draft, setDraft] = useState<CoreProposal>();
  const [draftDirty, setDraftDirty] = useState(false);
  const editingDraft = draft ? doc.proposals.find((p) => p.id === draft.id) : undefined;
  // An answered request disappears. Keep a detached editor only while the user has unsaved text.
  const detached = draft && (!editingDraft || draft.target !== editingDraft.target) ? draft : undefined;
  const proposals = detached
    ? [
        ...doc.proposals.filter((p) => p.id !== detached.id),
        {
          ...detached,
          state: "changed" as const,
          title: t("lc.doc.unsavedInput"),
          target: "",
          refs: [],
          risk: t("lc.doc.checkTextRisk"),
        },
      ]
    : doc.proposals;
  // A direct citation must not expand unrelated sibling manuscripts.
  // Keep pending, changed and in-flight content mounted, including any editor.
  const reviewTask =
    isContext && onOpen && !compact && doc.status === "current" && !doc.pendingStage && !detached && highlight
      ? catalog.relatedTasks
          .get(doc.id)
          ?.find((t) => t.proposals.some((p) => p.id === highlight && p.state === "preview"))
      : undefined;
  const siblings = reviewTask
    ? taskOutputs(reviewTask).filter(
        (p) => p.id !== highlight && p.state === "preview" && p.kind !== "patch" && !p.replacement && !p.risk
      )
    : [];
  const inFlight = useRef<Pick<CoreRevision, "title" | "body"> | null>(null);
  const currentInput = useRef({ title, body });
  const seen = useRef(new Set<string>());
  const reportedDirty = useRef<boolean | undefined>(undefined);
  const committed = useRef<CoreRevision>(doc);
  const dirty =
    !!conflict ||
    head.title !== title ||
    head.body !== body ||
    !!(inFlight.current && (inFlight.current.title !== title || inFlight.current.body !== body));
  const pendingInput = dirty || (!!draft && draftDirty);
  const restricted = doc.status === "restricted";
  const hidden = restricted || unavailable || (dirty && scopeRevision !== checkedScope);
  const pending = library ? "" : pendingJudgment(doc);
  const selected = doc.evidence.find((e) => e.id === inspecting);
  const area = useRef<HTMLTextAreaElement>(null);
  const panel = useRef<HTMLElement>(null);
  const restoreTicket = useRef<RequestTicket | null>(null);
  const readyLibrary =
    library && head.revision === library.revision && sameText(head, library) ? library : undefined;

  function updateInput(text: DocumentText) {
    currentInput.current = { title: text.title, body: text.body };
    setTitle(text.title);
    setBody(text.body);
  }
  function accept(v: CoreRevision, next: DocumentText) {
    pendingRequest.current = null;
    revisionRef.current = v.revision;
    committed.current = v;
    setHead(v);
    updateInput(next);
    blocked.current = false;
    setConflict(undefined);
    setError("");
  }
  function compare(base: DocumentText) {
    blocked.current = true;
    setConflict(base);
    setHistory(null);
    historySeq.current++;
  }
  async function refreshAfterSave() {
    try {
      await onSaved?.();
    } catch {
      if (activeDocIdRef.current === doc.id) setError(t("lc.doc.savedRefreshFailed"));
    }
  }

  useEffect(() => {
    activeDocIdRef.current = doc.id;
    return () => {
      activeDocIdRef.current = "";
      historySeq.current++;
    };
  }, [doc.id]);
  useLayoutEffect(() => {
    scopeSeq.current++;
  }, [doc.id, scopeRevision, restricted]);
  useLayoutEffect(() => {
    if (!dirty) seen.current.clear();
    else if (!restricted && doc.revision > head.revision) noteReadText(seen.current, doc);
  }, [dirty, restricted, doc.id, doc.revision, head.revision]);
  useLayoutEffect(() => {
    historySeq.current++;
    setHistory(null);
    setInspecting(undefined);
  }, [doc.id, doc.revision, doc.status, scopeRevision]);
  useLayoutEffect(() => {
    if (restricted) {
      setUnavailable(true);
      return;
    }
    if (!hidden) {
      setCheckedScope(scopeRevision);
      return;
    }
    let active = true;
    const original = committed.current;
    // A reselected source is not permission to reuse an old draft. The exact
    // baseline must reappear in authorized history before showing the editor.
    void core
      .history(doc.id)
      .then((items) => {
        const latest = items.at(-1);
        if (
          !active ||
          committed.current !== original ||
          latest?.id !== doc.id ||
          latest.revision < doc.revision
        )
          return;
        if (dirty) {
          if (
            !items.some((v) => v.id === doc.id && v.revision === original.revision && sameText(v, original))
          )
            return;
          if (latest.revision > original.revision && !blocked.current) compare(original);
        } else accept(latest, latest);
        setCheckedScope(scopeRevision);
        setUnavailable(false);
      })
      .catch(() => {
        if (active) setUnavailable(true);
      });
    return () => {
      active = false;
    };
  }, [doc.id, doc.status, doc.revision, scopeRevision, retry]);
  useLayoutEffect(() => {
    if (dirty || hidden || doc.revision <= revisionRef.current) return;
    accept(doc, doc);
  }, [doc, dirty, hidden]);
  useLayoutEffect(() => {
    if (reportedDirty.current === pendingInput) return;
    reportedDirty.current = pendingInput;
    onDirtyChange?.(pendingInput);
  }, [pendingInput, onDirtyChange]);
  useEffect(() => {
    setSources(false);
    setInspecting(library && doc.evidence.some((e) => e.id === highlight) ? highlight! : undefined);
  }, [doc.id, doc.revision, highlight, highlightSeq, scopeRevision]);

  function scrollToAnchor(anchor: string) {
    const target = [...(panel.current?.querySelectorAll<HTMLElement>("[id]") ?? [])].find(
      (n) => n.id === "lc-" + anchor
    );
    if (!target) return;
    const toolbar = panel.current?.querySelector(".lc-toolbar");
    if (toolbar && target.classList.contains("lc-proposal")) {
      target.style.scrollMarginTop = toolbar.getBoundingClientRect().height + 12 + "px";
    }
    target.scrollIntoView({ block: "start" });
    if (target.classList.contains("lc-proposal")) {
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      target.dataset.selected = "true";
    }
    return target;
  }
  useEffect(() => {
    if (!highlight || compact || hidden || editing) return;
    let selected: HTMLElement | undefined;
    const frame = requestAnimationFrame(() => {
      selected = scrollToAnchor(highlight);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (selected) delete selected.dataset.selected;
    };
  }, [doc.id, highlight, compact, editing, hidden]);
  useLayoutEffect(() => {
    if (!editing || !area.current) return;
    area.current.style.height = "auto";
    area.current.style.height = Math.max(230, area.current.scrollHeight + 10) + "px";
  }, [editing, body, hidden]);

  const save = useDebouncedAutoSave({
    scope: compact ? "loomPane" : "loom",
    dirty,
    autoEnabled: !!title.trim() && !conflict && !hidden,
    changeKey: JSON.stringify([doc.id, title, body]),
    onSave: async () => {
      if (hidden) throw new Error(t("lc.doc.scopePausedSave"));
      if (blocked.current || submitting.current) throw new Error(t("lc.doc.mergeRequired"));
      const sent = currentInput.current;
      if (sameText(sent, committed.current)) return;
      if (!sent.title.trim()) throw new Error(t("lc.doc.titleRequired"));
      const targetDocId = doc.id;
      const scope = scopeSeq.current;
      const revision = revisionRef.current;
      const change = requestFor(pendingRequest, { id: targetDocId, revision, ...sent });
      inFlight.current = sent;
      const v = await core.edit(change).finally(() => {
        inFlight.current = null;
      });
      if (activeDocIdRef.current !== targetDocId) return;
      pendingRequest.current = null;
      const next = scope === scopeSeq.current && afterDocumentSave(sent, currentInput.current, v);
      if (!next) {
        compare(sent);
        throw new Error(t("lc.doc.concurrentEdit"));
      }
      accept(v, next);
      if (sameText(v, sent)) onWritten?.(v.revision);
      await refreshAfterSave();
    },
    onError: (e) => {
      const msg = formatIpcError(e, t("lc.doc.saveFailedKept"));
      setError(msg);
      if (/基线|无权|撤回|授权变更|已停用/.test(msg)) setUnavailable(true);
      else if (!blocked.current && /同一段|顺序或插入位置/.test(msg)) compare(committed.current);
    },
  });

  const flushHere = () => (compact ? save.flushNow() : flushAllAutoSaves("loom"));
  async function toggleHistory() {
    if (history) {
      setHistory(null);
      return;
    }
    if (!(await flushHere())) return;
    const seq = ++historySeq.current;
    try {
      const items = await core.history(doc.id);
      if (historySeq.current === seq && activeDocIdRef.current === doc.id) {
        if (items.some((entry) => entry.id !== doc.id)) throw new Error(t("lc.doc.historyVerifyFailed"));
        setHistory(items);
      }
    } catch (e) {
      if (historySeq.current === seq) setError(formatIpcError(e, t("lc.doc.historyLoadFailed")));
    }
  }
  async function restore(entry: CoreRevision) {
    if (
      !readyLibrary ||
      hidden ||
      dirty ||
      busy ||
      submitting.current ||
      entry.id !== doc.id ||
      entry.revision >= head.revision ||
      sameText(entry, head)
    )
      return;
    const seq = historySeq.current;
    const scope = scopeSeq.current;
    const valid = () =>
      activeDocIdRef.current === doc.id &&
      scope === scopeSeq.current &&
      seq === historySeq.current &&
      committed.current.revision === head.revision &&
      sameText(currentInput.current, head);
    submitting.current = true;
    setRestoring(true);
    try {
      const ok = await confirmAction({
        title: t("lc.doc.restoreTitle", { revision: entry.revision }),
        description: t("lc.doc.restoreDesc"),
        confirmLabel: t("lc.doc.restoreConfirm"),
        cancelLabel: t("common.cancel"),
      });
      if (!ok || !valid()) return;
      const fresh = await core.history(doc.id);
      if (!valid()) return;
      const previous = fresh.filter((v) => v.id === doc.id && v.revision === entry.revision);
      const latest = fresh.at(-1);
      if (
        previous.length !== 1 ||
        !sameText(previous[0], entry) ||
        !latest ||
        latest.id !== doc.id ||
        latest.revision !== head.revision ||
        !sameText(latest, head)
      ) {
        setHistory(null);
        setError(t("lc.doc.restoreStale"));
        await retryRead?.();
        return;
      }
      const v = await core.edit(
        requestFor(restoreTicket, {
          id: doc.id,
          revision: head.revision,
          resolutionBase: entry.revision,
          title: entry.title,
          body: entry.body,
        })
      );
      if (!valid()) return;
      restoreTicket.current = null;
      accept(v, v);
      setHistory(null);
      setEditing(false);
      setMergedRevision(v.revision);
      await refreshAfterSave();
      panel.current?.scrollIntoView({ block: "start" });
    } catch (e) {
      if (!valid()) return;
      const message = formatIpcError(e, t("lc.doc.restoreFailed"));
      setHistory(null);
      setError(message);
      if (/基线|无权|授权|撤回|权限|停用/.test(message)) setUnavailable(true);
    } finally {
      submitting.current = false;
      setRestoring(false);
    }
  }
  async function saveMerge(latest: CoreRevision, merged: DocumentText) {
    if (
      hidden ||
      !blocked.current ||
      submitting.current ||
      latest.id !== doc.id ||
      latest.revision < doc.revision ||
      !sameText(currentInput.current, { title, body })
    )
      return;
    const scope = scopeSeq.current;
    const current = () => activeDocIdRef.current === doc.id && scope === scopeSeq.current;
    submitting.current = true;
    setResolving(true);
    try {
      const change = requestFor(pendingRequest, {
        id: doc.id,
        revision: latest.revision,
        resolutionBase: head.revision,
        ...merged,
      });
      const v = await core.edit(change);
      if (!current()) return;
      accept(v, v);
      setMergedRevision(v.revision);
    } catch (e) {
      if (current()) {
        const message = formatIpcError(e, t("lc.doc.mergeFailedKept"));
        setError(message);
        if (/基线|无权|撤回|授权变更|已停用/.test(message)) setUnavailable(true);
        setReview((n) => n + 1);
      }
      return;
    } finally {
      submitting.current = false;
      setResolving(false);
    }
    await refreshAfterSave();
  }
  async function discardInput() {
    const seq = historySeq.current;
    const snapshot = currentInput.current;
    const valid = () =>
      seq === historySeq.current && activeDocIdRef.current === doc.id && snapshot === currentInput.current;
    const ok = await confirmAction({
      title: t("lc.doc.discardTitle"),
      description: t("lc.doc.discardDesc"),
      confirmLabel: t("lc.doc.discardConfirm"),
      cancelLabel: t("lc.doc.keepInput"),
      tone: "danger",
    });
    if (!ok || !valid() || submitting.current) return;
    submitting.current = true;
    setResolving(true);
    try {
      const latest =
        !hidden &&
        (await core
          .history(doc.id)
          .then((items) => items.at(-1))
          .catch(() => undefined));
      if (!valid()) return;
      if (latest && latest.id === doc.id && latest.revision >= doc.revision) accept(latest, latest);
      else {
        setUnavailable(true);
        const empty = unavailableDocument(doc.id);
        accept(empty, empty);
      }
      setEditing(false);
    } finally {
      submitting.current = false;
      setResolving(false);
    }
  }
  async function retryAccess() {
    try {
      await retryRead?.();
    } catch {
      setUnavailable(true);
    } finally {
      setRetry((n) => n + 1);
    }
  }
  async function toggleEditor() {
    if (!(await flushHere())) return;
    setDraft(undefined);
    setHistory(null);
    setEditing(!editing);
    panel.current?.scrollIntoView({ block: "start" });
  }
  if (hidden && !draft)
    return (
      <HeldDocumentInput
        base={head}
        input={{ title, body }}
        seen={seen.current}
        dirty={dirty}
        busy={save.saving || resolving}
        back={goBack}
        retry={retryAccess}
        discard={discardInput}
      />
    );
  const conflictPanel = conflict && (
    <CoreDocumentConflict
      key={JSON.stringify([doc.id, doc.revision, doc.status, scopeRevision, review])}
      original={head}
      minimum={doc.revision}
      base={conflict}
      mine={{ title, body }}
      disabled={resolving || save.saving}
      onSave={saveMerge}
      onRead={(v) => noteReadText(seen.current, v)}
      onUnavailable={() => setUnavailable(true)}
    />
  );
  if (library && !hidden) {
    return (
      <LoomLibraryDocArticle
        panel={panel}
        doc={doc}
        head={head}
        library={library}
        readyLibrary={readyLibrary}
        catalog={catalog}
        onOpen={onOpen}
        highlight={highlight}
        highlightSeq={highlightSeq}
        compact={compact}
        navigation={navigation}
        maximize={maximize}
        title={title}
        body={body}
        dirty={dirty}
        saving={save.saving}
        resolving={resolving}
        restoring={restoring}
        busy={busy}
        error={error}
        conflict={conflict}
        conflictPanel={conflictPanel}
        sources={sources}
        setSources={setSources}
        history={history}
        setHistory={setHistory}
        selected={selected}
        inspectTrigger={inspectTrigger}
        setInspecting={setInspecting}
        inspect={inspect}
        currentInput={currentInput}
        updateInput={updateInput}
        flushNow={save.flushNow}
        toggleHistory={toggleHistory}
        restore={restore}
        discardInput={discardInput}
        deliveryPanel={
          <CoreDeliveryReview
            key={scopeRevision}
            open={inspect}
            doc={doc}
            disabled={dirty || save.saving || resolving || restoring || !!busy}
            onRefresh={async () => {
              await onSaved?.();
            }}
          />
        }
      />
    );
  }
  return (
    <article
      ref={panel}
      className={"lc-detail" + (compact ? " is-compact" : "")}
      onKeyDown={(e) => {
        if (editing && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          void save.flushNow();
        }
      }}
    >
      {!hidden && (
        <>
          <div className="lc-bar lc-toolbar">
            <small aria-live="polite">
              {t("lc.judgment")} · v{head.revision} ·{" "}
              {save.saving || resolving || restoring
                ? t("lc.doc.statusSaving")
                : conflict
                  ? t("lc.doc.statusNeedsCheck")
                  : dirty
                    ? t("lc.doc.statusUnsaved")
                    : save.lastSavedAt || head.revision === mergedRevision
                      ? t("lc.doc.statusSaved")
                      : AUTHOR_LABELS[head.author]}
            </small>
            <div className="lc-row">
              <CoreExport
                contextLabel={isContext ? t("lc.judgment") : undefined}
                documents={[{ ...doc, ...head }]}
                disabled={dirty || save.saving || !!draft || !!busy || restoring}
              />
              {conflict ? (
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  onClick={discardInput}
                  disabled={save.saving || resolving}
                >
                  {t("lc.discardInput")}
                </button>
              ) : (
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  disabled={restoring}
                  onClick={toggleHistory}
                  aria-pressed={!!history}
                >
                  <History size={14} />
                  {t("lc.historyDiff")}
                </button>
              )}
              {editing && !conflict && (
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  disabled={save.saving || !dirty}
                  onClick={() => save.flushNow()}
                >
                  <Save size={14} />
                  {t("common.save")}
                </button>
              )}
              {!historicalJudgment && (
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  onClick={toggleEditor}
                  disabled={!!conflict || restoring}
                  aria-pressed={editing}
                >
                  <Pencil size={14} />
                  {editing
                    ? t("lc.reading")
                    : isContext && run && proposals.length
                      ? t("lc.doc.editJudgment")
                      : t("lc.edit")}
                </button>
              )}
            </div>
            {error && (
              <div className="lc-alert" role="alert">
                {error}
              </div>
            )}
          </div>
          {conflictPanel}
          {history && (
            <Versions
              entries={history}
              head={{ title, body }}
              onClose={() => setHistory(null)}
              disabled={dirty}
            />
          )}
          <div className="lc-secondary">
            {doc.domain === "personal" ? t("common.personal") : t("common.work")}
            {doc.period && " · " + doc.period} · {shortTime(head.createdAt)}
          </div>
          {!library && doc.risk && !compact && (editing || !run || !proposals.some((p) => p.risk)) && (
            <p className="lc-alert">
              <b>{t("lc.sensitiveOutbound")}</b> {doc.risk}
            </p>
          )}
          {doc.status !== "current" && (
            <p className="lc-alert">
              {doc.status === "history"
                ? historicalJudgment
                  ? doc.note
                  : t("lc.noUnresolvedHistory")
                : doc.recheck
                  ? t("lc.doc.recheckBanner")
                  : t("lc.doc.withdrawnBanner")}
            </p>
          )}
          {editing ? (
            <div className="lc-editor">
              <input
                aria-label={t("lc.doc.matterTitleAria")}
                value={title}
                maxLength={200}
                readOnly={resolving || restoring}
                onChange={(e) => updateInput({ ...currentInput.current, title: e.target.value })}
              />
              <textarea
                aria-label={t("lc.doc.matterBodyAria")}
                ref={area}
                value={body}
                maxLength={120000}
                readOnly={resolving || restoring}
                onChange={(e) => updateInput({ ...currentInput.current, body: e.target.value })}
              />
            </div>
          ) : (
            <>
              <h1>{title}</h1>
              {!library && doc.conclusion && (
                <div className="lc-summary">
                  <b>
                    {changedPreview(doc)
                      ? t("lc.doc.prevUpdateJudgment")
                      : verifiedSummary(doc)
                        ? t("lc.doc.preSignJudgment", { summary: verifiedSummary(doc) })
                        : t("lc.doc.currentJudgment")}
                  </b>
                  <p>{doc.conclusion}</p>
                </div>
              )}
              {!library && doc.status === "current" && !pending && !compact && (
                <CoreContextNotes doc={doc} open={inspect} />
              )}
              {doc.status === "current" && pending && (
                <p role="status" className="lc-alert">
                  {doc.proposals.some((p) => p.replacement)
                    ? t("lc.doc.newPreviewReady")
                    : t("lc.doc.pendingRecheck", { pending })}
                </p>
              )}
            </>
          )}
        </>
      )}
      {/* A missing projection must not unmount the only copy of a pending preview edit. */}
      {!library &&
        !editing &&
        run &&
        proposals
          .filter((p) => draft?.id === p.id || (!hidden && !siblings.includes(p)))
          .map((p) => (
            <React.Fragment key={p.id}>
              <CoreProposalCard
                doc={doc}
                proposal={p}
                run={run}
                onRefresh={async () => {
                  await onSaved?.();
                }}
                scopeRevision={scopeRevision}
                hidden={hidden}
                onUnavailable={() => setUnavailable(true)}
                retryRead={retryAccess}
                onDirtyChange={setDraftDirty}
                editing={draft?.id === p.id}
                withdrawn={detached?.id === p.id}
                setEditor={setDraft}
                busy={!!busy}
                open={(e) => inspect(e.id)}
              />
            </React.Fragment>
          ))}
      {!hidden && !editing && (
        <>
          {!library && run && (
            <CoreDeliveryReview
              key={scopeRevision}
              open={inspect}
              doc={doc}
              disabled={!!busy || !!draft || dirty || save.saving}
              onRefresh={async () => {
                await onSaved?.();
              }}
            />
          )}
          {!library && (
            <CoreLearning
              doc={doc}
              disabled={!!busy || !!draft || dirty || save.saving}
              onRefresh={async () => {
                await onSaved?.();
              }}
            />
          )}
          <div className="lc-body lc-memory">
            <MarkdownBlocks content={body} passive />
          </div>
          {!library && !!doc.reasons.length && (
            <details>
              <summary>{t("lc.doc.whyJudgment")}</summary>
              {doc.reasons.map((r, i) => (
                <p key={i}>{r}</p>
              ))}
            </details>
          )}
          {!library && !!doc.evidence.length && !compact && (
            <EvidenceList doc={doc} open={(e) => inspect(e.id)} />
          )}
          {selected && (
            <CoreEvidenceDialog
              doc={doc}
              evidence={selected}
              returnFocus={inspectTrigger.current}
              close={() => setInspecting(undefined)}
            />
          )}
        </>
      )}
    </article>
  );
}
