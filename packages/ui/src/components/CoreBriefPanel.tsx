import { formatLocaleDateTime, t as translate } from "@veloom/shared/I18n.js";
import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ArrowRight, ChevronRight, Clock3, CornerDownLeft, Newspaper, X } from "lucide-react";
import {
  briefSnapshot,
  type BriefItem,
  type BriefReply,
  type BriefSnapshot,
  type CoreBrief,
} from "../../../shared/src/LoomBrief.js";
import type { PromptAttachment } from "../../../shared/src/CoreTypes.js";
import type { AppState } from "../app/UseAppState.js";
import { useT } from "../app/UseLocale.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { BriefAsideLine } from "./BriefAsideLine.js";
import { priorityLabel } from "./CoreOverview.js";

type OpenBrief = { brief?: CoreBrief; open(): void };
export const BriefContext = createContext<OpenBrief | null>(null);
export function CoreBriefStrip({ home = false }: { home?: boolean }) {
  const { t } = useT();
  const context = useContext(BriefContext);
  const b = context?.brief;
  if (!b) return null;
  const fresh = [...b.items, ...b.conflicts, ...b.changes].filter((i) => i.unread).length;
  const reviews = b.changes.filter((c) => c.deadlineReview).length;
  const changed = b.changes.length - reviews;
  const conflict = b.conflicts.filter((c) => c.kind === "time").length;
  const capacity = b.conflicts.length - conflict;
  const pending = b.items.length;
  const counts = [
    pending && t("cc.brief.pendingCount", { count: pending }),
    conflict && t("cc.brief.conflictCount", { count: conflict }),
    capacity && t("cc.brief.capacityCount", { count: capacity }),
    changed && t("cc.brief.changedCount", { count: changed }),
    reviews && t("cc.brief.reviewCount", { count: reviews }),
    b.later.length && t("cc.brief.laterCount", { count: b.later.length }),
  ]
    .filter(Boolean)
    .join(" · ");
  if (!counts) return null;
  return (
    <button type="button" className={"lb-strip" + (home ? " is-home" : "")} onClick={context.open}>
      <Newspaper size={16} />
      <strong>{t("cc.brief.title")}</strong>
      {!!fresh && <span className="lb-fresh" aria-label={t("cc.brief.unreadCount", { count: fresh })} />}
      <span className="lb-counts">{counts}</span>
      {!home && !!pending && <span className="lb-tip">{t("cc.brief.quickArrangeTip")}</span>}
      <ChevronRight size={14} />
    </button>
  );
}

const match = (items: BriefItem[], i: BriefSnapshot["items"][number]) =>
  items.find((row) => row.matter === i.matter && row.revision === i.revision && row.id === i.id);
export function currentBriefReply(brief: CoreBrief, reply: BriefReply): BriefReply {
  const skipped = new Set(reply.skipped);
  const references = reply.references.filter((ref) => {
    if (match(brief.items, ref)) return true;
    skipped.add(ref.position);
    return false;
  });
  return { ...reply, references, skipped: [...skipped].sort((a, b) => a - b) };
}
export function stageBrief(brief: CoreBrief, reply: BriefReply, instruction: string) {
  const references: PromptAttachment[] = [];
  for (const ref of reply.references) {
    const item = match(brief.items, ref);
    if (!item) continue;
    references.push({
      kind: "loom_note",
      id: "loom2:" + ref.matter,
      name: item.title,
      brief: { scope: brief.scope, signal: ref.id, revision: ref.revision, position: ref.position },
    });
  }
  if (!references.length) throw new Error(translate("cc.brief.selectionChanged"));
  // Keep system guidance out of the user's message and automatic session title.
  return { prompt: instruction.trim(), references };
}

function stamp(value: string) {
  return formatLocaleDateTime(new Date(value), {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
function Caution({ risk }: { risk: boolean }) {
  const { t } = useT();
  return risk ? <strong className="lb-private">{t("cc.common.sensitiveCaution")}</strong> : null;
}
function resultText(r: BriefReply) {
  const listSep = translate("cc.common.listSep");
  const sentenceSep = translate("cc.common.sentenceSep");
  return [
    r.held.length && translate("cc.brief.resultHeld", { items: r.held.join(listSep) }),
    r.skipped.length && translate("cc.brief.resultSkipped", { items: r.skipped.join(listSep) }),
    r.note,
    !!r.references.length &&
      translate("cc.brief.resultRefs", { items: r.references.map((i) => i.position).join(listSep) }),
  ]
    .filter(Boolean)
    .join(sentenceSep);
}

/** Match the existing send route. Merely opening the brief must not select or create a project. */
export function briefDestination(
  app: Pick<AppState, "activeProject" | "activeProjectId" | "projects" | "nav">
) {
  if (app.activeProject && app.activeProject.id === app.activeProjectId) {
    return translate("cc.brief.destActive", { name: app.activeProject.name });
  }
  if (app.activeProjectId || !app.nav.quickAvailable) return translate("cc.brief.destConfirm");
  const recent = app.projects.reduce(
    (latest, project) => (project.lastOpenedAt > latest.lastOpenedAt ? project : latest),
    app.projects[0]
  );
  return recent
    ? translate("cc.brief.destRecent", { name: recent.name })
    : translate("cc.brief.destPersonal");
}

export function CoreBriefPanel({ app, close }: { app: AppState; close: () => void }) {
  const { t } = useT();
  const { loom, nav } = app;
  const state = loom.loom2Snapshot;
  const current = state?.options.enabled ? state.brief : undefined;
  const [offered, setOffered] = useState<{ id: string; scope: number }>();
  const [frozen, setFrozen] = useState<BriefSnapshot>();
  const [input, setInput] = useState("");
  const [arranged, setReply] = useState<BriefReply>();
  const reply = arranged && current ? currentBriefReply(current, arranged) : arranged;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const sequence = useRef(0);
  const lock = useRef(false);
  const opened = useRef<string | undefined>(undefined);
  const refresh = () => loom.refreshLoom2State();
  const snapshot = frozen ?? (current && briefSnapshot(current));
  const sameScope = !!current && current.scope === snapshot?.scope;
  const newChanges = current?.changes.filter((c) => c.unread).length ?? 0;
  const hasReviews = current?.changes.some((c) => c.deadlineReview);
  const heading = hasReviews
    ? current?.changes.some((c) => !c.deadlineReview)
      ? t("cc.brief.headingMixed")
      : t("cc.brief.headingReview")
    : t("cc.brief.headingChanges");
  useEffect(() => {
    if (
      !current ||
      opened.current === current.readId ||
      frozen ||
      ![...current.items, ...current.conflicts].some((i) => i.unread)
    )
      return;
    opened.current = current.readId;
    const aside = current.aside?.id;
    void window.veloom.loom2.core
      .arrange({ op: "seen", id: current.readId, section: "visible", ...(aside && { aside }) })
      .then((result) => {
        if (aside && result.offered === aside && opened.current === current.readId)
          setOffered({ id: aside, scope: current.scope });
      })
      .catch(() => {
        opened.current = undefined;
      });
  }, [current, frozen]);
  useEffect(
    () => () => {
      sequence.current++;
    },
    []
  );
  function reset() {
    setReply(undefined);
    setInput("");
    setError("");
    setFrozen(undefined);
  }
  async function review(item: BriefItem) {
    if (lock.current) return;
    const task = loom.loomCatalog?.tasks.get(item.proposal);
    if (!task || task.context.id !== item.matter || task.context.revision !== item.revision) {
      setError(t("cc.brief.todoChanged"));
      return;
    }
    if (!(await nav.setNavTab("todo"))) return;
    loom.focusTodoAction(item.proposal);
    close();
  }
  async function inspect(id: string, proposal?: string) {
    if (busy || !(await nav.setNavTab("loom"))) return;
    loom.setLoomDocReturnTarget("list");
    loom.setLoomSelectedDocId(id);
    loom.setLoomHighlightedAnchorId(proposal ?? null);
    loom.setLoomSubView("docs");
    close();
  }
  async function dispatch(restore?: BriefItem) {
    if (!snapshot || !sameScope || lock.current || (!restore && !input.trim())) return;
    const token = ++sequence.current;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await window.veloom.loom2.core.arrange(
        restore
          ? { op: "restore", item: { id: restore.id, matter: restore.matter, revision: restore.revision } }
          : { op: "arrange", snapshot, instruction: input }
      );
      if (sequence.current !== token) return;
      if (!restore) {
        setFrozen(snapshot);
        setReply(result);
      }
      await refresh();
    } catch (e) {
      if (sequence.current === token) setError(formatIpcError(e, t("cc.brief.arrangeFailed")));
    } finally {
      lock.current = false;
      if (sequence.current === token) setBusy(false);
    }
  }
  function prepare() {
    if (!reply || !current || !sameScope || busy) return;
    if (app.isStreaming) {
      setError(t("cc.brief.chatStreaming"));
      return;
    }
    const quick = nav.quickAvailable;
    if (
      quick
        ? !!(app.quickInput || app.quickAttachments.length || app.quickSources.length)
        : !!(app.input || app.attachments.length)
    ) {
      setError(t("cc.brief.draftExists"));
      return;
    }
    try {
      const { references, prompt } = stageBrief(current, reply, input);
      if (quick) {
        app.setQuickAttachments(references, prompt);
        app.setQuickOpen(true);
      } else app.setAttachments(references, prompt);
      close();
    } catch (e) {
      setError(formatIpcError(e, t("cc.brief.briefChanged")));
    }
  }
  const refs = snapshot?.items ?? [];
  const hasRisk = reply?.references.some((r) => current && match(current.items, r)?.risk);
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !lock.current) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="vl-dialog-overlay lb-shade" />
        <Dialog.Content
          className="vl-dialog-content lc lb-panel"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            ref.current?.focus();
          }}
        >
          <div className="lc-bar lb-heading">
            <Dialog.Title className="vl-dialog-title">
              <Newspaper size={19} />
              {t("cc.brief.title")}
            </Dialog.Title>
            <Dialog.Close className="vl-settings-close" aria-label={t("cc.brief.closeAria")} disabled={busy}>
              <X size={17} />
            </Dialog.Close>
          </div>
          <Dialog.Description className="vl-dialog-desc lb-desc">
            {refs.length
              ? refs.length === 1
                ? t("cc.brief.descSingle")
                : t("cc.brief.descMulti")
              : hasReviews
                ? t("cc.brief.descReviews")
                : t("cc.brief.descDefault")}
          </Dialog.Description>
          <div className="lb-body">
            {!sameScope || !current ? (
              <p className="lc-alert">{t("cc.brief.scopeChanged")}</p>
            ) : (
              <>
                {current.conflicts.map((c) => (
                  <section className="lb-conflict" key={c.id}>
                    <b>
                      <Clock3 size={14} />
                      {c.title}
                    </b>{" "}
                    · {t("cc.brief.timeRange", { start: stamp(c.start), end: stamp(c.end) })}
                    <div>{c.detail}</div>
                  </section>
                ))}
                {refs.map((original, index) => {
                  const item = match(current.items, original);
                  const held = reply?.held.includes(index + 1);
                  return (
                    <React.Fragment key={original.id}>
                      <div className="lb-line">
                        <span className="lb-index">{index + 1}</span>
                        {item ? (
                          <button
                            type="button"
                            className="lb-item"
                            disabled={busy}
                            onClick={() => review(item)}
                          >
                            <b>{item.detail}</b>
                            <small>
                              {[
                                priorityLabel[item.priority],
                                item.title !== item.detail && item.title,
                                item.due,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </small>
                            <Caution risk={item.risk} />
                          </button>
                        ) : (
                          <span className="lc-secondary">
                            {held ? t("cc.brief.heldLabel") : t("cc.brief.itemChanged")}
                          </span>
                        )}
                      </div>
                      {item &&
                        state &&
                        current.aside &&
                        current.aside.id === offered?.id &&
                        current.scope === offered.scope &&
                        current.aside.item === item.id && (
                          <BriefAsideLine
                            state={state}
                            item={item}
                            aside={current.aside}
                            refresh={refresh}
                            busy={busy}
                            dismiss={() => setOffered(undefined)}
                          />
                        )}
                    </React.Fragment>
                  );
                })}
                {!!current.changes.length && (
                  <details
                    className="lb-group"
                    key={current.readId}
                    onToggle={(e) => {
                      if (!e.currentTarget.open || !newChanges || frozen) return;
                      void window.veloom.loom2.core
                        .arrange({ op: "seen", id: current.readId, section: "changes" })
                        .catch(() => setError(t("cc.brief.seenUpdateFailed")));
                    }}
                  >
                    <summary>
                      {heading} · {current.changes.length}
                      {newChanges ? ` · ${t("cc.brief.unreadCount", { count: newChanges })}` : ""}
                    </summary>
                    {current.changes.map((c) => (
                      <button type="button" key={c.id} className="lb-item" onClick={() => inspect(c.matter)}>
                        <b>
                          {c.deadlineReview && t("cc.brief.reviewPrefix")}
                          {c.title}
                        </b>
                        <small>{c.detail}</small>
                        <Caution risk={c.risk} />
                      </button>
                    ))}
                  </details>
                )}
                {!!current.later.length && (
                  <details className="lb-group">
                    <summary>{t("cc.brief.heldHeading", { count: current.later.length })}</summary>
                    {current.later.map((item) => (
                      <div key={item.id} className="lb-line">
                        <button
                          type="button"
                          className="lb-item"
                          onClick={() => inspect(item.matter, item.proposal)}
                        >
                          <b>{item.detail}</b>
                          <small>
                            {item.until
                              ? t("cc.brief.deferredUntil", { time: stamp(item.until) })
                              : t("cc.brief.ignoredThisTime")}{" "}
                            · {item.title}
                          </small>
                          <Caution risk={item.risk} />
                        </button>
                        <button
                          type="button"
                          className="vl-modal-pill-btn"
                          disabled={busy}
                          onClick={() => dispatch(item)}
                        >
                          {t("cc.brief.restore")}
                        </button>
                      </div>
                    ))}
                  </details>
                )}
                {!refs.length && !current.conflicts.length && !current.changes.length && (
                  <p className="lc-secondary">{t("cc.brief.empty")}</p>
                )}
              </>
            )}
          </div>
          {sameScope && !!refs.length && (
            <div className="lb-instruction">
              {frozen && frozen.id !== current?.id && !reply && (
                <p className="lc-secondary">{t("cc.brief.updatedBanner")}</p>
              )}
              {!reply ? (
                <>
                  <textarea
                    aria-label={t("cc.brief.inputAria")}
                    ref={ref}
                    value={input}
                    maxLength={4000}
                    rows={2}
                    disabled={busy}
                    placeholder={
                      refs.length === 1 ? t("cc.brief.placeholderSingle") : t("cc.brief.placeholderMulti")
                    }
                    onChange={(e) => {
                      if (!e.target.value.trim()) setFrozen(undefined);
                      else if (!frozen) setFrozen(snapshot);
                      setInput(e.target.value);
                      setError("");
                    }}
                    onKeyDown={(e) => {
                      if (!e.nativeEvent.isComposing && e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                        e.preventDefault();
                        void dispatch();
                      }
                    }}
                  />
                  <div className="lc-bar">
                    <small>{t("cc.brief.inputHint")}</small>
                    <button
                      type="button"
                      className="vl-modal-pill-btn is-primary lc-primary"
                      disabled={!input.trim() || busy}
                      onClick={() => dispatch()}
                    >
                      {t("cc.brief.arrangeBtn")}
                      <CornerDownLeft size={13} />
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <p role="status">
                    {resultText(reply)}
                    {!!reply.references.length && (
                      <strong style={{ display: "block" }}>{briefDestination(app)}</strong>
                    )}
                  </p>
                  <Caution risk={!!hasRisk} />
                  <div className="lc-bar">
                    <button type="button" className="vl-modal-text-btn" disabled={busy} onClick={reset}>
                      {t("cc.brief.viewLatest")}
                    </button>
                    {!!reply.references.length && (
                      <button
                        type="button"
                        disabled={busy}
                        className="vl-modal-pill-btn is-primary lc-primary"
                        onClick={prepare}
                      >
                        {t("cc.brief.bringToChat")}
                        <ArrowRight size={14} />
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
          {error && (
            <p role="alert" className="lc-alert">
              {error}
            </p>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
