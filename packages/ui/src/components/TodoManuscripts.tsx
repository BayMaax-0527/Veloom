import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  Check,
  Download,
  FileText,
  History,
  MessageSquare,
  Network,
  Pencil,
  SpellCheck,
  X,
} from "lucide-react";
import type { CoreDocument, CoreProposal, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import { GLOBAL_LOOM_ID } from "../../../shared/src/LoomTypes.js";
import { isOpenStatus } from "./TodoReviewHubHelpers.js";
import { exportableProposal } from "../../../shared/src/LoomExport.js";
import { redactionPreview, redactionSummary } from "../../../shared/src/LoomRedaction.js";
import { unavailableDocument } from "./CoreDocumentAccess.js";
import { CoreDeliveryReview } from "./CoreDeliveryReview.js";
import { PinProposalButton } from "./CoreDraftRevisionBar.js";
import { CorePlanReview } from "./CorePlanReview.js";
import { CoreExport } from "./CoreExport.js";
import { CoreLearning } from "./CoreLearning.js";
import { priorityLabel } from "./CoreOverview.js";
import { CoreProposalCard, type PreviewReview } from "./CoreProposalCard.js";
import { FileMenuButton, type FileMenuItem } from "./FileActionMenu.js";
import { useFloatingToast } from "./FloatingToast.js";
import { isOutput, targetFor, type LoomCatalog, type Task } from "./LoomCatalog.js";
import { CoreEvidenceDialog, sharedPassages } from "./LoomStarMapCanvas.js";
import { useTodoCorrection } from "./MatterCorrection.js";
import { todoDueLabel, todoOverdue, type TodoReviewHubViewProps } from "./TodoReviewHubHelpers.js";

type View = Pick<
  TodoReviewHubViewProps,
  | "catalog"
  | "selectedProposalId"
  | "onSelectProposal"
  | "loadError"
  | "runningCycle"
  | "onRefresh"
  | "onRunFastCycle"
  | "nowMs"
>;
type Open = TodoReviewHubViewProps["onOpenLoomDoc"];
type Reading = { task: Task; catalog: LoomCatalog; p: CoreProposal; open: Open };
const KIND_LABEL_KEYS = {
  draft: "lt.manuscripts.kindDraft",
  document: "lt.manuscripts.kindDocument",
  plan: "lt.manuscripts.kindPlan",
  patch: "lt.manuscripts.kindPatch",
  decision: "lt.manuscripts.kindDecision",
  todo: "lt.manuscripts.kindTodo",
} as const;

export function manuscripts(task: Task) {
  const items = task.proposals.filter(
    (p) =>
      (p.state !== "changed" || p.edited || p.kind === "patch") &&
      (isOutput(p) || p.kind === "decision" || p.body.trim())
  );
  if (!items.length) return [task.primary];
  return items.sort((a, b) => {
    const rank = (p: CoreProposal) =>
      p === task.primary ? 0 : p.kind === "decision" ? 1 : p.kind === "plan" ? 2 : 3;
    return rank(a) - rank(b);
  });
}

function Tabs({
  items,
  active,
  select,
}: {
  items: CoreProposal[];
  active: string;
  select(id: string): void;
}) {
  const { t } = useT();
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  if (items.length < 2) return null;
  return (
    <div className="vl-capsule-seg lc-manuscripts">
      <div className="vl-capsule-seg-track" role="tablist" aria-label={t("lt.manuscripts.tabsAria")}>
        {items.map((item, index) => {
          const current = item.id === active;
          const single = items.filter((i) => i.kind === item.kind).length === 1;
          return (
            <button
              type="button"
              className="vl-capsule-seg-btn"
              key={item.id}
              role="tab"
              data-manuscript={item.id}
              ref={(button) => {
                if (button) buttons.current.set(item.id, button);
                else buttons.current.delete(item.id);
              }}
              aria-selected={current}
              tabIndex={current ? 0 : -1}
              title={item.title}
              onClick={() => select(item.id)}
              onKeyDown={(e) => {
                const i =
                  e.key === "ArrowRight"
                    ? index + 1
                    : e.key === "ArrowLeft"
                      ? index - 1
                      : e.key === "Home"
                        ? 0
                        : e.key === "End"
                          ? items.length - 1
                          : null;
                if (i === null) return;
                e.preventDefault();
                const id = items[(i + items.length) % items.length].id;
                select(id);
                buttons.current.get(id)?.focus();
              }}
            >
              <span>{single && item.kind === "plan" ? t(KIND_LABEL_KEYS.plan) : item.title}</span>
              {item.state === "changed" && (
                <AlertTriangle
                  size={13}
                  className="lc-warn"
                  aria-label={t("lt.manuscripts.evidenceChanged")}
                />
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

type ProofSelection = { doc: CoreDocument; evidence: EvidenceView };
function Proof({ task, p, catalog, open, inspect }: Reading & { inspect(selection: ProofSelection): void }) {
  const { t } = useT();
  const doc = task.context;
  const citations = catalog.citations(p.documentRefs, doc.domain);
  // Fact IDs can collide across independent source projections. Read the passage
  // through the very document and paragraph selected by this manuscript.
  const evidence = p.documentRefs?.length
    ? p.documentRefs.flatMap((ref) => {
        const entry = catalog.lookup(ref, doc.domain);
        if (!entry || entry.masked) return [];
        return entry.doc.evidence
          .filter((e) => ref.refs.includes(e.id) && p.refs.includes(e.id))
          .map((e) => ({ doc: entry.doc, evidence: e }));
      })
    : doc.evidence.filter((e) => p.refs.includes(e.id)).map((e) => ({ doc, evidence: e }));
  return (
    <div className="lc-task-proof">
      {p.why && <p>{p.why}</p>}
      {citations.map(({ doc: memory, paragraph, number, masked }) => {
        const key = targetFor(memory.id, paragraph);
        return (
          <button key={key} type="button" className="lc-citation" onClick={() => open(memory.id, key)}>
            <BookOpen size={15} />
            <span>
              <b>{masked ? t("lt.common.sensitiveDoc") : memory.title}</b> ·{" "}
              {t("lt.common.paragraphNum", { number })}
            </span>
            <ArrowRight size={14} />
          </button>
        );
      })}
      {!!p.documentRefs?.some((ref) => !catalog.lookup(ref, doc.domain)) && (
        <p className="lc-warn">{t("lt.manuscripts.partialCitationsChanged")}</p>
      )}
      {sharedPassages(evidence.map((item) => item.evidence)).map(({ first: e }) => (
        <button
          type="button"
          className="lc-ref-line"
          key={JSON.stringify([e.id, e.origin, e.start])}
          onClick={() => inspect(evidence.find((item) => item.evidence === e)!)}
        >
          <b>{e.title}</b>
          <span>{e.quote}</span>
        </button>
      ))}
    </div>
  );
}

type Pane = "proof" | "history" | "feedback" | "mask";
const PANE_TITLE_KEYS = {
  proof: "lt.common.viewEvidence",
  history: "lt.manuscripts.paneHistory",
  feedback: "lt.manuscripts.paneFeedback",
  mask: "lt.common.previewRedaction",
} as const;

function ReviewTools({
  task,
  p,
  catalog,
  open,
  onRefresh,
  controls,
  map,
  toggleMap,
}: Reading & {
  onRefresh: View["onRefresh"];
  controls: PreviewReview;
  map: boolean;
  toggleMap(): void;
}) {
  const { t } = useT();
  const [pane, setPane] = useState<Pane>();
  const [source, inspect] = useState<ProofSelection>();
  const [togglingTodo, setTogglingTodo] = useState(false);
  const toast = useFloatingToast();
  const group = useRef<HTMLDivElement>(null);
  const doc = task.context;
  const isPureAiReminder =
    task.item.origin === "ai" &&
    task.item.actionKind === "todo" &&
    !task.proposals.some((prop) => prop.kind !== "todo");
  const correct = useTodoCorrection(task.item, p.id);
  const blocked = controls.busy || controls.saving;
  const disabled = blocked || controls.dirty;
  const mask = useMemo(
    () => controls.redaction && redactionPreview(controls.redaction.body),
    [controls.redaction?.body]
  );
  const ids = useMemo(
    () => task.proposals.filter((x) => x.kind === "draft" || x.kind === "patch").map((x) => x.id),
    [task]
  );
  const companions = useMemo(() => catalog.companionDeliveries(task), [catalog, task]);
  const history =
    isOutput(p) &&
    (p.previousRevision ||
      p.state === "pending" ||
      (p.state === "changed" && (p.edited || p.kind === "patch")));
  const pinned =
    source &&
    (source.doc.id === doc.id ||
      p.documentRefs?.some((ref) => {
        const entry = catalog.lookup(ref, doc.domain);
        return (
          entry &&
          !entry.masked &&
          entry.doc.id === source.doc.id &&
          entry.doc.revision === source.doc.revision &&
          ref.refs.includes(source.evidence.id)
        );
      }));
  useLayoutEffect(() => {
    setPane(undefined);
    inspect(undefined);
  }, [doc.revision]);
  const trigger = () => group.current?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]');
  function more(download?: () => void, noExport?: boolean) {
    const items: FileMenuItem[] = [];
    if (p.why || p.refs.length || p.documentRefs?.length)
      items.push({
        label: t("lt.common.viewEvidence"),
        icon: <BookOpen size={15} />,
        run: () => setPane("proof"),
      });
    if (correct)
      items.push({
        label: t("lt.manuscripts.correctFacts"),
        icon: <SpellCheck size={15} />,
        disabled,
        run: () => {
          const button = trigger();
          if (button) correct(button);
        },
      });
    if (history)
      items.push({
        label:
          p.state === "changed" || p.state === "pending"
            ? t("lt.manuscripts.reprepare")
            : t("lt.manuscripts.editHistory"),
        icon: <History size={15} />,
        disabled,
        run: () => setPane("history"),
      });
    items.push({
      label: t("lt.manuscripts.paneFeedback"),
      icon: <MessageSquare size={15} />,
      disabled,
      run: () => setPane("feedback"),
    });
    if (download)
      items.push(null, {
        label: t("lt.manuscripts.exportMd"),
        icon: <Download size={15} />,
        run: download,
        disabled: noExport,
      });
    return (
      <FileMenuButton
        className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
        label={t("lt.common.moreActions")}
        items={items}
      />
    );
  }
  return (
    <div className="vl-catalog-actions lc-manuscript-actions" ref={group}>
      {controls.editing ? (
        <>
          <small role="status">
            {controls.saving
              ? t("lt.common.saving")
              : controls.dirty
                ? t("lt.manuscripts.unsavedChanges")
                : t("lt.common.saved")}
          </small>
          {mask && (
            <button
              className="vl-capsule-pill vl-capsule-neutral"
              type="button"
              disabled={disabled}
              onClick={() => setPane("mask")}
            >
              {t("lt.manuscripts.redactionAdvice")}
            </button>
          )}
          {controls.edit && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-primary"
              disabled={blocked || controls.changed}
              onClick={controls.edit}
            >
              <Check size={15} />
              {t("lt.manuscripts.finishEdit")}
            </button>
          )}
        </>
      ) : (
        <>
          {controls.map && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral"
              aria-label={map ? t("lt.manuscripts.viewBodyAria") : t("lt.manuscripts.viewMapAria")}
              onClick={toggleMap}
            >
              {map ? <FileText size={15} /> : <Network size={15} />}
              {map ? t("lt.manuscripts.bodyTab") : t("lt.manuscripts.mapTab")}
            </button>
          )}
          {controls.edit && (
            <button
              type="button"
              aria-label={t("lt.manuscripts.editBody")}
              title={t("lt.manuscripts.editBody")}
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              disabled={blocked}
              onClick={controls.edit}
            >
              <Pencil size={15} />
            </button>
          )}
          {isPureAiReminder && (
            <PinProposalButton proposal={p} disabled={disabled || togglingTodo} onRefresh={onRefresh} />
          )}
          {isPureAiReminder && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-primary"
              disabled={disabled || togglingTodo}
              aria-busy={togglingTodo}
              onClick={() => {
                if (togglingTodo) return;
                setTogglingTodo(true);
                void (async () => {
                  try {
                    const client = tryGetVeloomClient();
                    if (!client) throw new Error(t("lt.manuscripts.localServiceUnavailable"));
                    const openState = isOpenStatus(task.item.status);
                    if (openState) {
                      await client.loom2.completeActionManually(GLOBAL_LOOM_ID, task.item.actionId);
                    } else {
                      await client.loom2.reopenAction(task.item.actionId);
                    }
                    await onRefresh();
                  } catch (err) {
                    toast.error(formatIpcError(err, t("lt.manuscripts.updateStatusFailed")));
                  } finally {
                    setTogglingTodo(false);
                  }
                })();
              }}
            >
              <Check size={15} />
              {togglingTodo
                ? t("lt.manuscripts.updating")
                : isOpenStatus(task.item.status)
                  ? t("lt.manuscripts.iHandledIt")
                  : t("lt.common.reopen")}
            </button>
          )}
          {catalog.canMakeReport(doc, p) && (
            <CorePlanReview
              key={doc.id + ":" + doc.revision + ":" + p.id}
              doc={doc}
              p={p}
              disabled={disabled}
            />
          )}
          <CoreDeliveryReview
            doc={doc}
            proposalIds={ids}
            companionIds={companions}
            activeId={p.targetRef ? p.id : undefined}
            disabled={disabled}
            onRefresh={onRefresh}
          />
          {controls.canExport && exportableProposal(doc, p.id) ? (
            <CoreExport documents={[doc]} proposal={p} disabled={disabled} renderTrigger={more} />
          ) : (
            more()
          )}
        </>
      )}
      {pane && !pinned && (
        <Dialog.Root
          open
          onOpenChange={(next) => {
            if (!next && !controls.busy) setPane(undefined);
          }}
        >
          <Dialog.Portal>
            <Dialog.Overlay className="vl-dialog-overlay" />
            <Dialog.Content
              className="vl-dialog-content lc lc-modal lc-task-modal"
              aria-describedby={undefined}
            >
              <div className="lc-bar lc-modal-head">
                <Dialog.Title className="vl-dialog-title">{t(PANE_TITLE_KEYS[pane])}</Dialog.Title>
                <Dialog.Close asChild>
                  <button
                    type="button"
                    aria-label={t("lt.common.close")}
                    className="vl-settings-close"
                    disabled={controls.busy}
                  >
                    <X size={16} />
                  </button>
                </Dialog.Close>
              </div>
              <div className="lc-scroll">
                {pane === "proof" && (
                  <Proof task={task} p={p} catalog={catalog} open={open} inspect={inspect} />
                )}
                {pane === "history" && <div className="lc-row lc-proposal-actions">{controls.reprepare}</div>}
                {pane === "feedback" && (
                  <CoreLearning expanded feedbackOnly doc={doc} disabled={disabled} onRefresh={onRefresh} />
                )}
                {pane === "mask" && mask && (
                  <>
                    <div className="lc-alert">
                      <span>
                        <b>{t("lt.common.checkOutboundScope")}</b> · {redactionSummary(mask.locations)}
                        <br />
                        {t("lt.manuscripts.maskWarning")}
                      </span>
                    </div>
                    <div className="lc-diff">{mask.masked}</div>
                    <button
                      type="button"
                      className="vl-modal-pill-btn is-primary lc-primary"
                      disabled={disabled}
                      onClick={() => {
                        controls.redaction?.apply(mask.masked);
                        setPane(undefined);
                      }}
                    >
                      {t("lt.common.applyRedaction")}
                    </button>
                  </>
                )}
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
      {source && pinned && pane === "proof" && (
        <CoreEvidenceDialog {...source} close={() => inspect(undefined)} />
      )}
    </div>
  );
}

export function TodoManuscripts({
  id,
  view,
  hold,
  open,
}: {
  id: string;
  view: View;
  open: Open;
  hold(id: string | null): void;
}) {
  const { t } = useT();
  const { catalog } = view;
  const task = catalog?.tasks.get(id);
  const items = task ? manuscripts(task) : [];
  const [selection, select] = useState(view.selectedProposalId);
  const [editing, setEditor] = useState<CoreProposal>();
  const [map, setMap] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const tabs = useRef<HTMLDivElement>(null);
  const focusTab = useRef(false);
  const wanted = editing?.id ?? view.selectedProposalId ?? selection;
  const active = items.find((p) => p.id === wanted);
  const selected = active ?? editing ?? items[0];
  const doc = task?.context;
  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (!editing && selected && view.selectedProposalId == null) view.onSelectProposal?.(selected.id);
  }, [selected?.id, editing, view.selectedProposalId, view.onSelectProposal]);
  useLayoutEffect(() => {
    if (focusTab.current) tabs.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
    focusTab.current = false;
  }, [selected?.id]);
  function choose(next: string) {
    if (editing || next === selected?.id) return;
    focusTab.current = true;
    setMap(false);
    select(next);
    view.onSelectProposal?.(next);
  }
  if (!selected)
    return (
      <div className="lv2-page lc lc-center">
        <p role="status">{view.loadError || t("lt.manuscripts.withdrawn")}</p>
        {view.loadError && (
          <button type="button" className="vl-modal-pill-btn" onClick={() => void view.onRefresh()}>
            {t("lt.manuscripts.reload")}
          </button>
        )}
      </div>
    );
  return (
    <div className="lv2-page vl-management-page lc lc-screen lc-task-review">
      <CoreProposalCard
        key={selected.id}
        doc={doc ?? unavailableDocument(id)}
        proposal={selected}
        scopeRevision={catalog?.scopeRevision}
        editing={!!editing}
        hidden={!task}
        withdrawn={!!editing && !active}
        onDirtyChange={(dirty) => hold(dirty ? id : null)}
        setEditor={(p) => {
          setEditor(p);
          setMap(false);
          if (!p) hold(null);
        }}
        busy={view.runningCycle}
        onRefresh={view.onRefresh}
        run={view.onRunFastCycle}
        retryRead={() => void view.onRefresh()}
        open={() => {}}
        showMap={map}
        review={(controls) => {
          if (!task || !catalog || !doc) return controls.content;
          const { item, primary } = task;
          const p = selected;
          const priority = priorityLabel[primary.priority];
          const due = item.dueAt ? todoDueLabel(item.dueAt) : p.due || primary.due;
          const late = item.dueAt && todoOverdue(item.dueAt, view.nowMs);
          const warnings = new Set(
            [doc.risk, ...item.reasoningView.risks].filter((risk) => risk && risk !== p.risk)
          );
          const conflict = doc.links.filter(
            (link) =>
              link.relation === "conflict" && (p.refs.includes(link.left) || p.refs.includes(link.right))
          );
          return (
            <>
              <div className="vl-catalog-toolbar" role="toolbar" aria-label={t("lt.common.todoActions")}>
                <div className="vl-catalog-start" ref={tabs}>
                  {!controls.editing && <Tabs items={items} active={p.id} select={choose} />}
                </div>
                <ReviewTools
                  key={JSON.stringify([doc.id, catalog.scopeRevision, p.id])}
                  task={task}
                  p={p}
                  catalog={catalog}
                  open={open}
                  onRefresh={view.onRefresh}
                  controls={controls}
                  map={map}
                  toggleMap={() => setMap(!map)}
                />
              </div>
              <div className="lc-scroll">
                <div className="lc-wrap is-reading">
                  <h1 tabIndex={-1} ref={heading}>
                    {controls.editing ? p.title : item.title}
                  </h1>
                  <div className="lc-row lc-task-meta">
                    {priority && <span className="lc-urgent">{priority}</span>}
                    {[doc.group, doc.period].filter(Boolean).join(" · ")}
                    {due && (
                      <span className={late ? "lc-warn" : ""}>
                        {late ? t("lt.common.overdue") : t("lt.common.due")} {due}
                      </span>
                    )}
                  </div>
                  {p.state === "changed" && (
                    <div role="alert" className="lc-alert">
                      {t("lt.manuscripts.staleDraftAlert")}
                    </div>
                  )}
                  {!p.risk && (warnings.size || catalog.privateTask(task)) ? (
                    <div role="alert" className="lc-alert">
                      <AlertTriangle size={16} />
                      <b>{t("lt.common.maybeSensitiveCheck")}</b>
                      {[...warnings].join(" ")}
                    </div>
                  ) : null}
                  {conflict.map((link, index) => (
                    <div className="lc-alert" key={index}>
                      {t("lt.manuscripts.conflictEvidence", { why: link.why })}
                    </div>
                  ))}
                  <div className="lc-task-author">
                    {p.edited
                      ? t("lt.common.userEdited")
                      : t("lt.manuscripts.aiKind", { kind: t(KIND_LABEL_KEYS[p.kind]) })}
                    {p.kind === "draft" && !p.targetRef && ` · ${t("lt.manuscripts.unsent")}`}
                  </div>
                  {controls.content}
                </div>
              </div>
            </>
          );
        }}
      />
    </div>
  );
}
