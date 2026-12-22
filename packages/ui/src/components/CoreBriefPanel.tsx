import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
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
import { formatIpcError } from "../app/ErrorMessages.js";
import { BriefAsideLine } from "./BriefAsideLine.js";
import { priorityLabel } from "./CoreOverview.js";

type OpenBrief = { brief?: CoreBrief; open(): void };
export const BriefContext = createContext<OpenBrief | null>(null);
export function CoreBriefStrip({ home = false }: { home?: boolean }) {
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
    pending && pending + " 项待看",
    conflict && conflict + " 处时间冲突",
    capacity && capacity + " 条安排提醒",
    changed && changed + " 项进展",
    reviews && reviews + " 项临期复核",
    b.later.length && b.later.length + " 项已搁置",
  ]
    .filter(Boolean)
    .join(" · ");
  if (!counts) return null;
  return (
    <button type="button" className={"lb-strip" + (home ? " is-home" : "")} onClick={context.open}>
      <Newspaper size={16} />
      <strong>脉络简报</strong>
      {!!fresh && <span className="lb-fresh" aria-label={fresh + " 项未读"} />}
      <span className="lb-counts">{counts}</span>
      {!home && !!pending && <span className="lb-tip">一句话安排</span>}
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
  if (!references.length) throw new Error("所选内容已变化，请按最新简报核对");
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
  return risk ? <strong className="lb-private">可能含敏感信息，请核对外发范围</strong> : null;
}
function resultText(r: BriefReply) {
  return [
    r.held.length && "第 " + r.held.join("、") + " 项已搁置",
    r.skipped.length && "第 " + r.skipped.join("、") + " 项已变化，跳过",
    r.note,
    !!r.references.length &&
      "可把第 " +
        r.references.map((i) => i.position).join("、") +
        " 项的正文和建议带到新对话。仅整理供审阅的内容，不调用工具",
  ]
    .filter(Boolean)
    .join("。");
}

/** Match the existing send route. Merely opening the brief must not select or create a project. */
export function briefDestination(
  app: Pick<AppState, "activeProject" | "activeProjectId" | "projects" | "nav">
) {
  if (app.activeProject && app.activeProject.id === app.activeProjectId) {
    return "发送后，新对话将保存在当前项目「" + app.activeProject.name + "」。";
  }
  if (app.activeProjectId || !app.nav.quickAvailable) return "发送前请确认新对话所在的项目。";
  const recent = app.projects.reduce(
    (latest, project) => (project.lastOpenedAt > latest.lastOpenedAt ? project : latest),
    app.projects[0]
  );
  return recent
    ? "当前未选项目。发送时默认使用最近打开的项目「" + recent.name + "」。"
    : "当前没有项目。发送时将在「个人工作区」新建对话。";
}

export function CoreBriefPanel({ app, close }: { app: AppState; close: () => void }) {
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
      ? "近期进展与临期复核"
      : "临期复核"
    : "近期进展";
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
      setError("待办已变化，请查看最新简报。");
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
      if (sequence.current === token) setError(formatIpcError(e, "未能安排，指令已保留"));
    } finally {
      lock.current = false;
      if (sequence.current === token) setBusy(false);
    }
  }
  function prepare() {
    if (!reply || !current || !sameScope || busy) return;
    if (app.isStreaming) {
      setError("当前对话还在回复。请等回复结束后再带入简报。");
      return;
    }
    const quick = nav.quickAvailable;
    if (
      quick
        ? !!(app.quickInput || app.quickAttachments.length || app.quickSources.length)
        : !!(app.input || app.attachments.length)
    ) {
      setError("对话中已有未发送内容。请先保留或处理草稿，再带入简报。");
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
      setError(formatIpcError(e, "简报有变化，请核对"));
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
              脉络简报
            </Dialog.Title>
            <Dialog.Close className="vl-settings-close" aria-label="关闭简报" disabled={busy}>
              <X size={17} />
            </Dialog.Close>
          </div>
          <Dialog.Description className="vl-dialog-desc lb-desc">
            {refs.length
              ? refs.length === 1
                ? "收起不改变待办，执行仍需单独签发。"
                : "按编号一起安排，执行仍需单独签发。"
              : hasReviews
                ? "临期复核仅供查看，未核实的旧安排不会重新加入待办。"
                : "查看近期变化和已搁置的事项。"}
          </Dialog.Description>
          <div className="lb-body">
            {!sameScope || !current ? (
              <p className="lc-alert">读取范围已变化，请重新打开简报。</p>
            ) : (
              <>
                {current.conflicts.map((c) => (
                  <section className="lb-conflict" key={c.id}>
                    <b>
                      <Clock3 size={14} />
                      {c.title}
                    </b>{" "}
                    · {stamp(c.start)} 至 {stamp(c.end)}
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
                          <span className="lc-secondary">{held ? "已搁置" : "内容已变化，不再沿用"}</span>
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
                        .catch(() => setError("简报已展开，未能更新已读状态"));
                    }}
                  >
                    <summary>
                      {heading} · {current.changes.length}
                      {newChanges ? " · " + newChanges + " 项未读" : ""}
                    </summary>
                    {current.changes.map((c) => (
                      <button type="button" key={c.id} className="lb-item" onClick={() => inspect(c.matter)}>
                        <b>
                          {c.deadlineReview && "临期复核 · "}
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
                    <summary>已搁置 · {current.later.length}</summary>
                    {current.later.map((item) => (
                      <div key={item.id} className="lb-line">
                        <button
                          type="button"
                          className="lb-item"
                          onClick={() => inspect(item.matter, item.proposal)}
                        >
                          <b>{item.detail}</b>
                          <small>
                            {item.until ? "暂缓至 " + stamp(item.until) : "本次忽略"} · {item.title}
                          </small>
                          <Caution risk={item.risk} />
                        </button>
                        <button
                          type="button"
                          className="vl-modal-pill-btn"
                          disabled={busy}
                          onClick={() => dispatch(item)}
                        >
                          恢复
                        </button>
                      </div>
                    ))}
                  </details>
                )}
                {!refs.length && !current.conflicts.length && !current.changes.length && (
                  <p className="lc-secondary">暂时没有需要你处理的新变化。</p>
                )}
              </>
            )}
          </div>
          {sameScope && !!refs.length && (
            <div className="lb-instruction">
              {frozen && frozen.id !== current?.id && !reply && (
                <p className="lc-secondary">简报已更新。沿用原编号，跳过已改变的事项。</p>
              )}
              {!reply ? (
                <>
                  <textarea
                    aria-label="一句话安排简报"
                    ref={ref}
                    value={input}
                    maxLength={4000}
                    rows={2}
                    disabled={busy}
                    placeholder={
                      refs.length === 1 ? "例如，第一项暂缓一天" : "例如，第二项暂缓，其余按建议处理"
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
                    <small>暂缓一天或忽略本次。其他安排可带到对话。</small>
                    <button
                      type="button"
                      className="vl-modal-pill-btn is-primary lc-primary"
                      disabled={!input.trim() || busy}
                      onClick={() => dispatch()}
                    >
                      安排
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
                      查看最新简报
                    </button>
                    {!!reply.references.length && (
                      <button
                        type="button"
                        disabled={busy}
                        className="vl-modal-pill-btn is-primary lc-primary"
                        onClick={prepare}
                      >
                        带到新对话审核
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
