import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { History, X } from "lucide-react";
import * as Dialog from "@radix-ui/react-dialog";
import { diffLines } from "diff";
import { planReview } from "../../../shared/src/PlanChanges.js";
import { recheckSaved } from "./CoreRecheck.js";
import { pushFloatingToast } from "./FloatingToast.js";
import type { CoreDocument, CoreProposal, CoreRevision } from "../../../shared/src/LoomCoreTypes.js";
import { useT } from "../app/UseLocale.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { previewChange, requestFor, type RequestTicket } from "./CoreOverview.js";

interface Props {
  doc: CoreDocument;
  proposal: CoreProposal;
  disabled: boolean;
  standalone?: boolean;
  run(): Promise<void>;
  onRefresh?(): Promise<void>;
  onWriting?(writing: boolean): void;
}

function DraftDiff({ before, after, reversing }: { before: string; after: string; reversing?: boolean }) {
  const { t } = useT();
  const parts = useMemo(
    () =>
      diffLines(before + "\n", after + "\n", { timeout: 80 }) ?? [
        { value: before + "\n", removed: true, added: false },
        { value: after, added: true, removed: false },
      ],
    [before, after]
  );
  return (
    <>
      <small>
        {reversing
          ? t("cm.reprepare.diffReversing")
          : before === after
            ? t("cm.reprepare.diffSame")
            : t("cm.reprepare.diffDefault")}
      </small>
      <div className="lc-diff" aria-label={t("cm.reprepare.diffAria")}>
        {parts.map((part, i) => {
          if (part.added)
            return (
              <ins key={i} className="tl-diff-line is-add lc-add">
                {part.value}
              </ins>
            );
          if (part.removed)
            return (
              <del key={i} className="tl-diff-line is-del lc-del">
                {part.value}
              </del>
            );
          return <span key={i}>{part.value}</span>;
        })}
      </div>
    </>
  );
}

export function matchingEdits(doc: CoreDocument, p: CoreProposal, history: CoreRevision[]) {
  if (doc.status === "restricted" || !p.previousRevision) return [];
  const entries = history.filter(
    (v) =>
      v.id === doc.id &&
      v.author === "human" &&
      v.revision <= doc.revision &&
      v.editedPreview?.id === p.id &&
      v.editedPreview.target === p.target
  );
  if (!entries.some((v) => v.revision === p.previousRevision)) return [];
  return entries
    .map((v, index) => ({
      revision: v.revision,
      preview: previewChange(entries, index)!,
    }))
    .reverse();
}

/** A preview is scoped to one request and target, even when a host keeps the old card mounted. */
export function sameProposal(doc: CoreDocument, p: CoreProposal) {
  const list = doc.proposals.filter((item) => item.id === p.id);
  const current = list[0];
  return (
    list.length === 1 &&
    current.request === p.request &&
    current.kind === p.kind &&
    current.target === p.target &&
    current.targetRef === p.targetRef &&
    current.title === p.title &&
    current.state === p.state &&
    current.edited === p.edited &&
    current.body === p.body &&
    current.previousRevision === p.previousRevision &&
    current.risk === p.risk &&
    current.refs.length === p.refs.length &&
    current.refs.every((ref, i) => ref === p.refs[i])
  );
}

function supportsUndo(doc: CoreDocument, p: CoreProposal) {
  if (
    doc.status !== "current" ||
    doc.pendingStage ||
    p.state !== "preview" ||
    !p.edited ||
    !p.previousRevision ||
    !["draft", "plan", "document"].includes(p.kind) ||
    !p.request ||
    p.replacement !== undefined ||
    !p.refs.length ||
    !p.refs.every((ref) => doc.evidence.some((e) => e.id === ref))
  )
    return false;
  if (p.kind === "draft") return !!p.target && !!p.targetRef && p.refs.includes(p.targetRef);
  return (
    (!p.target && !p.targetRef) ||
    (p.kind === "plan" && !!p.target && !!p.targetRef && p.refs.includes(p.targetRef))
  );
}

// The previousRevision projection names the latest readable manual edit. Old snapshots
// can be out of logical order or lack "before". Inferred text is for comparison only.
export function previewUndo(doc: CoreDocument, p: CoreProposal, entries: CoreRevision[]) {
  if (!sameProposal(doc, p) || !supportsUndo(doc, p)) return;
  if (entries.some((v, i) => v.id !== doc.id || (i > 0 && v.revision <= entries[i - 1].revision))) return;
  const latest = entries.at(-1);
  if (
    !latest ||
    latest.revision !== doc.revision ||
    latest.title !== doc.title ||
    latest.body !== doc.body ||
    latest.author !== doc.author
  )
    return;
  const index = entries.findIndex((v) => v.revision === p.previousRevision);
  const change = entries[index];
  const edit = change?.editedPreview;
  if (
    !edit ||
    change.author !== "human" ||
    edit.id !== p.id ||
    edit.target !== p.target ||
    edit.title !== p.title ||
    edit.body !== p.body ||
    typeof edit.before !== "string" ||
    edit.before === edit.body ||
    edit.before.length > 30000
  )
    return;
  // Do not jump a withdrawn revision, a later edit of this preview, or a changed basis.
  const tail = entries.slice(index);
  if (
    tail.some(
      (item, i) =>
        item.revision !== change.revision + i ||
        (i > 0 && (item.author !== "human" || item.editedPreview?.id === p.id))
    )
  )
    return;
  return { revision: change.revision, before: edit.before };
}

function PlanReview({
  p,
  locked,
  save,
}: {
  p: CoreProposal;
  locked: boolean;
  save: (accept: number[]) => void;
}) {
  const { t } = useT();
  const review = useMemo(() => planReview(p.body, p.replacement!), [p.body, p.replacement]);
  const [choices, setChoices] = useState<Map<number, boolean>>(() => new Map());
  const { changes } = review;
  const accept = changes.filter((c) => choices.get(c.index)).map((c) => c.index);
  const complete = choices.size === changes.length;
  const valid = review.select(accept);
  const all = (value: boolean) => setChoices(new Map(changes.map((c) => [c.index, value])));
  const set = (index: number, value?: boolean) =>
    setChoices((old) => {
      const next = new Map(old);
      if (value === undefined) next.delete(index);
      else next.set(index, value);
      return next;
    });
  return (
    <>
      <div className="lc-bar lc-plan-decisions">
        <small role="status">
          {t("cm.reprepare.reviewedCount", { done: choices.size, total: changes.length })}
        </small>
        <div className="lc-row">
          <button type="button" className="vl-modal-pill-btn" disabled={locked} onClick={() => all(true)}>
            {t("cm.reprepare.acceptAll")}
          </button>
          <button type="button" className="vl-modal-pill-btn" disabled={locked} onClick={() => all(false)}>
            {t("cm.reprepare.keepAll")}
          </button>
        </div>
      </div>
      {changes.map(({ index, section, before, after }) => {
        const choice = choices.get(index);
        const same = section === changes[index - 1]?.section;
        const why = !same && p.planReasons?.find((r) => r.section === section)?.why;
        return (
          <section
            className="lc-plan-change"
            aria-label={t("cm.reprepare.sectionChangeAria", { section, num: index + 1 })}
            key={index}
          >
            <div className="lc-bar">
              <b>
                {section}
                {changes.filter((c) => c.section === section).length > 1 &&
                  " · " + changes.slice(0, index + 1).filter((c) => c.section === section).length}
              </b>
              <div className="lc-row">
                {choice === undefined ? (
                  <>
                    <button
                      type="button"
                      className="vl-modal-pill-btn"
                      disabled={locked}
                      onClick={() => set(index, true)}
                    >
                      {t("cm.reprepare.accept")}
                    </button>
                    <button
                      type="button"
                      className="vl-modal-pill-btn"
                      disabled={locked}
                      onClick={() => set(index, false)}
                    >
                      {t("cm.reprepare.keepOriginal")}
                    </button>
                  </>
                ) : (
                  <>
                    <small>{choice ? t("cm.reprepare.accepted") : t("cm.reprepare.kept")}</small>
                    <button
                      type="button"
                      className="vl-modal-pill-btn"
                      disabled={locked}
                      onClick={() => set(index)}
                    >
                      {t("cm.common.undo")}
                    </button>
                  </>
                )}
              </div>
            </div>
            <div className="lc-diff">
              {before && (
                <del className="tl-diff-line is-del lc-del" aria-label={t("cm.reprepare.myOriginal")}>
                  {before}
                </del>
              )}
              {after && (
                <ins className="tl-diff-line is-add lc-add" aria-label={t("cm.reprepare.aiSuggestion")}>
                  {after}
                </ins>
              )}
            </div>
            {why && <small>{why}</small>}
          </section>
        );
      })}
      <div className="lc-bar">
        <small>
          {!valid
            ? t("cm.reprepare.emptySectionHint")
            : complete
              ? t("cm.reprepare.savePlanReadyHint")
              : t("cm.reprepare.savePlanPendingHint")}
        </small>
        <button
          type="button"
          className="vl-modal-pill-btn is-primary lc-primary"
          disabled={locked || !complete || !valid}
          onClick={() => save(accept)}
        >
          {t("cm.reprepare.savePlan")}
        </button>
      </div>
    </>
  );
}

function Review({ doc, proposal: p, disabled, run, onRefresh, onWriting, standalone }: Props) {
  const { t } = useT();
  const [compare, setCompare] = useState(false);
  const [history, setHistory] = useState<ReturnType<typeof matchingEdits>>([]);
  const [undo, setUndo] = useState<ReturnType<typeof previewUndo>>();
  const [version, setVersion] = useState(p.previousRevision);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [applied, setApplied] = useState(false);
  const [outdated, setOutdated] = useState(false);
  const ticket = useRef<RequestTicket | null>(null);
  const active = useRef(true);
  const working = useRef(false);
  const sequence = useRef(0);
  const locked = disabled || pending;
  const mustRefresh = applied || outdated;
  const held = p.edited && p.state === "changed";
  const ready = held && doc.status === "current" && !doc.pendingStage && !!p.replacement?.trim();
  const canAdjust =
    p.kind === "plan" &&
    !p.target &&
    !p.targetRef &&
    !!p.body.trim() &&
    p.body.length <= 2400 &&
    supportsUndo(doc, p);
  const selecting = ready && p.kind === "plan" && !p.target && !p.targetRef && p.replacement !== p.body;
  const canUpdate =
    !ready &&
    doc.status !== "history" &&
    (held || p.state === "pending" || (p.kind === "patch" && p.state === "changed"));
  const viewed = history.find((v) => v.revision === version);
  const changed = viewed && viewed.preview.body !== p.body;

  const reversing = undo && viewed?.revision === undo.revision && !changed && supportsUndo(doc, p);
  useLayoutEffect(() => {
    active.current = true;
    const stop = window.veloom.loom2.onUpdated?.(() => {
      sequence.current++;
      setHistory([]);
      setUndo(undefined);
      setCompare(false);
    });
    return () => {
      active.current = false;
      sequence.current++;
      stop?.();
    };
  }, []);
  useLayoutEffect(() => {
    sequence.current++;
    setHistory([]);
    setUndo(undefined);
    setCompare(false);
  }, [p.body, p.title, p.replacement, p.risk, doc.pendingStage, disabled]);

  useLayoutEffect(() => {
    if (!standalone) return;
    if (ready) setCompare(true);
    else if (p.previousRevision) void act("history");
  }, [standalone, ready, p.previousRevision]);

  async function act(
    action: "history" | "update" | "apply" | "refresh" | "undo" | "adjust",
    accept?: number[]
  ) {
    if (working.current || disabled || !active.current || (mustRefresh && action !== "refresh")) return;
    if (action === "undo" && (!reversing || !undo)) return;
    working.current = true;
    let writing = false;
    setPending(true);
    setError("");
    setNotice("");
    const seq = ++sequence.current;
    try {
      if (action === "history") {
        if (history.length) {
          setHistory([]);
          setUndo(undefined);
          return;
        }
        const entries = await window.veloom.loom2.core.history(doc.id);
        if (seq !== sequence.current || !active.current) return;
        const edits = matchingEdits(doc, p, entries);
        if (!edits.length) throw new Error(t("cm.reprepare.editUnavailable"));
        setHistory(edits);
        setUndo(previewUndo(doc, p, entries));
        setVersion(p.previousRevision);
        return;
      }
      if (action === "refresh") {
        await onRefresh?.();
        if (active.current) setOutdated(false);
        return;
      }
      if (!(await flushAllAutoSaves(standalone ? "todo" : "loom"))) {
        throw new Error(t("cm.common.handleUnsavedFirst"));
      }
      if (seq !== sequence.current || !active.current) return;
      if (action === "update") {
        await run();
        if (active.current) setNotice(t("cm.reprepare.noNewDraftHint"));
        return;
      }
      const core = window.veloom.loom2.core;
      const base = { id: doc.id, revision: doc.revision, proposal: p.id };
      if (action === "adjust") {
        if (!canAdjust) return;
        writing = true;
        onWriting?.(true);
        const saved = await core.editPreview(requestFor(ticket, { ...base, adjustPlan: true as const }));
        try {
          const current = (await core.overview()).documents.find((d) => d.id === doc.id);
          if (!current?.recheck || current.revision !== saved.revision)
            throw Error(t("cm.reprepare.basisChanged"));
          await recheckSaved(current.recheck);
          pushFloatingToast(t("cm.reprepare.planCheckedToast"));
        } catch (e) {
          pushFloatingToast(formatIpcError(e, t("cm.reprepare.planCheckFailed")), { tone: "error" });
        } finally {
          await onRefresh?.();
        }
        return;
      }
      if (action === "undo") {
        const latest = previewUndo(doc, p, await core.history(doc.id));
        if (!active.current || seq !== sequence.current) return;
        if (!latest || latest.revision !== undo?.revision || latest.before !== undo.before) {
          throw new Error(t("cm.reprepare.undoChanged"));
        }
      } else if (!ready || !compare) return;
      const input =
        action === "undo" && undo
          ? requestFor(ticket, { ...base, body: undo.before })
          : requestFor(ticket, { ...base, reprepare: true as const, ...(accept ? { accept } : {}) });
      writing = true;
      onWriting?.(true);
      const saved = await core.editPreview(input);
      if (!active.current) return;
      setApplied(true);
      setHistory([]);
      setUndo(undefined);
      setNotice(t("cm.reprepare.savedVersionNotice", { revision: saved.revision }));
      try {
        await onRefresh?.();
      } catch {
        if (active.current) setError(t("cm.reprepare.savedRefreshFailed"));
      }
    } catch (e) {
      if (!active.current) return;
      const message = formatIpcError(e, t("cm.common.actionFailedDot"));
      if (
        /已变化|已更新|无权|权限|已撤回|已失效|授权|基线|停用|已不可用/.test(message) ||
        /\b(changed|updated|permission|unauthorized|revoked|expired|unavailable|disabled|outdated)\b/i.test(
          message
        )
      ) {
        setCompare(false);
        setHistory([]);
        setUndo(undefined);
        setOutdated(true);
      }
      setError(message);
    } finally {
      if (writing) onWriting?.(false);
      working.current = false;
      if (active.current) setPending(false);
    }
  }

  const reviewing = ready && !mustRefresh && compare && selecting && (
    <div className="lc-reprepare-review">
      <b>{t("cm.reprepare.originalVsAi", { revision: doc.revision })}</b>
      <small className="lc-reprepare-risk">{t("cm.reprepare.planSensitiveRisk")}</small>
      {!p.planReasons?.length && p.why && <small>{p.why}</small>}
      <PlanReview p={p} locked={locked} save={(accept) => void act("apply", accept)} />
    </div>
  );
  return (
    <>
      {canAdjust && !mustRefresh && (
        <button
          className="vl-modal-pill-btn"
          type="button"
          disabled={locked}
          title={t("cm.reprepare.adjustTitle")}
          onClick={() => void act("adjust")}
        >
          {t("cm.reprepare.adjustBtn")}
        </button>
      )}
      {ready && (!standalone || !compare) && !mustRefresh && (
        <button
          className="vl-modal-pill-btn"
          type="button"
          disabled={locked}
          aria-expanded={compare}
          onClick={() => {
            setHistory([]);
            setUndo(undefined);
            setCompare(!compare);
          }}
        >
          {compare ? t("cm.reprepare.hideCompare") : t("cm.reprepare.compareAndReprepare")}
        </button>
      )}
      {canUpdate && !mustRefresh && (
        <button
          className="vl-modal-pill-btn"
          type="button"
          disabled={locked}
          onClick={() => void act("update")}
        >
          {t("cm.reprepare.updateBasisReprepare")}
        </button>
      )}
      {!!p.previousRevision && (!standalone || (!viewed && !pending)) && !mustRefresh && (
        <button
          className="vl-modal-pill-btn"
          type="button"
          aria-expanded={!!viewed}
          disabled={locked}
          onClick={() => {
            setCompare(false);
            void act("history");
          }}
        >
          <History size={14} />
          {viewed
            ? t("cm.reprepare.hideEditHistory")
            : supportsUndo(doc, p)
              ? t("cm.reprepare.compareEditsUndo")
              : t("cm.reprepare.compareEdits")}
        </button>
      )}
      {mustRefresh && onRefresh && (
        <button
          className="vl-modal-pill-btn"
          type="button"
          disabled={locked}
          onClick={() => void act("refresh")}
        >
          {t("cm.common.refreshMatter")}
        </button>
      )}
      {standalone
        ? reviewing
        : reviewing && (
            <Dialog.Root
              open
              onOpenChange={(open) => {
                if (!locked && !open) setCompare(false);
              }}
            >
              <Dialog.Portal>
                <Dialog.Overlay className="vl-dialog-overlay" />
                <Dialog.Content
                  className="vl-dialog-content lc lc-modal lc-task-modal"
                  aria-describedby={undefined}
                >
                  <div className="lc-bar lc-modal-head">
                    <Dialog.Title className="vl-dialog-title">{p.title}</Dialog.Title>
                    <Dialog.Close asChild>
                      <button
                        className="vl-settings-close"
                        type="button"
                        aria-label={t("common.close")}
                        disabled={locked}
                      >
                        <X size={16} />
                      </button>
                    </Dialog.Close>
                  </div>
                  <div className="lc-scroll">
                    {reviewing}
                    {error && (
                      <div className="lc-alert" role="alert">
                        {error}
                      </div>
                    )}
                  </div>
                </Dialog.Content>
              </Dialog.Portal>
            </Dialog.Root>
          )}
      {ready && !mustRefresh && compare && !selecting && (
        <div className="lc-reprepare-review">
          <b>{t("cm.reprepare.oldVsNewPreview", { revision: doc.revision })}</b>
          <small className="lc-reprepare-risk">{t("cm.reprepare.newPreviewRisk")}</small>
          <DraftDiff before={p.body} after={p.replacement!} />
          <div className="lc-row">
            <button
              className="vl-modal-pill-btn is-primary lc-primary"
              type="button"
              disabled={locked}
              onClick={() => void act("apply")}
            >
              {t("cm.reprepare.useNewPreview")}
            </button>
            <small>{t("cm.reprepare.useNewPreviewNote")}</small>
          </div>
        </div>
      )}
      {viewed && !mustRefresh && (
        <div className="lc-reprepare-review">
          <select
            className="vl-settings-select"
            aria-label={t("cm.reprepare.selectEditAria")}
            value={version}
            disabled={locked}
            onChange={(e) => setVersion(Number(e.target.value))}
          >
            {history.map((item) => (
              <option key={item.revision} value={item.revision}>
                v{item.revision} · {item.preview.title}
              </option>
            ))}
          </select>
          <div className="lc-alert">{t("cm.reprepare.historySensitiveAlert")}</div>
          {!reversing && supportsUndo(doc, p) && viewed.revision === p.previousRevision && (
            <small>{t("cm.reprepare.undoReadonlyHint")}</small>
          )}
          {reversing ? (
            <>
              <b>{t("cm.reprepare.undoPreviewTitle", { revision: undo.revision })}</b>
              <DraftDiff before={p.body} after={undo.before} reversing />
              {!undo.before.trim() && <div className="lc-alert">{t("cm.reprepare.undoEmptyAlert")}</div>}
              <div className="lc-row">
                <button
                  className="vl-modal-pill-btn"
                  type="button"
                  disabled={locked}
                  onClick={() => void act("undo")}
                >
                  {t("cm.reprepare.undoSaveBtn")}
                </button>
                <small>{t("cm.reprepare.undoSaveNote")}</small>
              </div>
            </>
          ) : changed ? (
            <>
              <b>{t("cm.reprepare.compareWithAbove")}</b>
              <DraftDiff before={viewed.preview.body} after={p.body} />
            </>
          ) : viewed.preview.before !== undefined ? (
            <>
              <b>{t("cm.reprepare.beforeAfterEdit")}</b>
              <DraftDiff before={viewed.preview.before} after={viewed.preview.body} />
            </>
          ) : (
            <div className="lc-draft">{viewed.preview.body}</div>
          )}
        </div>
      )}
      {(pending || notice) && <small role="status">{pending ? t("cm.common.processing") : notice}</small>}
      {error && (
        <div className="lc-alert" role="alert">
          {error}
        </div>
      )}
    </>
  );
}

export function CoreReprepare(props: Props) {
  const { doc, proposal: p } = props;
  if (
    doc.status === "restricted" ||
    !["draft", "plan", "document", "patch"].includes(p.kind) ||
    (p.state === "preview" && !p.previousRevision) ||
    (p.state === "changed" && !p.edited && p.kind !== "patch")
  )
    return null;
  if (!sameProposal(doc, p)) return null;
  const current = doc.proposals.find((item) => item.id === p.id)!;
  // Lose all expanded text and ignore late history reads when the host replaces a version or a target.
  return (
    <Review
      key={JSON.stringify([
        doc.id,
        doc.revision,
        doc.status,
        p.id,
        p.kind,
        p.state,
        p.edited,
        p.request,
        p.target,
        p.targetRef,
        p.refs,
        current.previousRevision,
      ])}
      {...props}
      proposal={current}
    />
  );
}
