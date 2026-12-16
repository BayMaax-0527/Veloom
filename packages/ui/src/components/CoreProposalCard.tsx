import { getVeloomClient, tryGetVeloomClient } from "../services/VeloomClient.js";
import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, FilePenLine } from "lucide-react";
import type { CoreDocument, CoreProposal, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { flushAllAutoSaves, useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import { editablePreview, priorityLabel, requestFor, type RequestTicket } from "./CoreOverview.js";
import { CorePlanMap, editorText, replaceEditorText, type PlanRange } from "./CoreLearningMap.js";
import { CoreRedaction, DisclosureNotice } from "./CoreRedaction.js";
import { HeldDocumentInput } from "./CoreDocumentAccess.js";
import { previewIdentity, usePreviewAccess } from "./CorePreviewAccess.js";
import { confirmAction } from "./ConfirmDialog.js";
import { CoreDraftRevisionBar, PinProposalButton } from "./CoreDraftRevisionBar.js";
import { CoreExport } from "./CoreExport.js";
import { recheckSaved } from "./CoreRecheck.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { CoreReprepare, sameProposal } from "./CoreReprepare.js";
import { kindLabel, sharedPassages } from "./LoomStarMapCanvas.js";
import { MarkdownBlocks } from "./MarkdownView.js";

const viewedProposalsSent = new Set<string>();

function hasRichMarkdown(text: string): boolean {
  return /(?:^|\n)(?:#{1,6}\s|[-*•]\s|\d+\.\s|\|)/m.test(text) || /\*\*[^*\n]+\*\*/.test(text);
}

function selectRange(editor: HTMLTextAreaElement | null, range: PlanRange) {
  if (!editor || editor.readOnly || editor.value.slice(range.start, range.end) !== range.text) return;
  editor.focus({ preventScroll: true });
  editor.setSelectionRange(range.start, range.end, "backward");
  if (editor.scrollHeight > editor.clientHeight) {
    // Chromium selects the range without scrolling inside the textarea. Measure
    // soft wraps at the real text width without changing the input or its undo stack.
    const probe = editor.cloneNode(false) as HTMLTextAreaElement;
    probe.setAttribute("aria-hidden", "true");
    Object.assign(probe.style, {
      position: "fixed",
      visibility: "hidden",
      height: "1px",
      minHeight: "0",
      width: editor.offsetWidth + "px",
    });
    probe.value = editor.value.slice(0, range.start) + "\u200b";
    editor.after(probe);
    editor.scrollTop = probe.scrollHeight - editor.clientHeight / 2;
    probe.remove();
  }
  editor.scrollIntoView({ block: "center" });
}

export type PreviewReview = {
  content: React.ReactNode;
  busy: boolean;
  editing: boolean;
  dirty: boolean;
  saving: boolean;
  changed: boolean;
  edit?: () => void;
  canExport: boolean;
  reprepare: React.ReactNode;
  redaction?: { body: string; apply(value: string): void };
  map?: React.ReactNode;
};

export function CoreProposalCard({
  doc,
  proposal: p,
  run,
  busy,
  open,
  editing,
  setEditor,
  withdrawn,
  onRefresh,
  scopeRevision,
  review,
  showMap,
  hidden = false,
  onDirtyChange,
  onUnavailable,
  retryRead,
}: {
  doc: CoreDocument;
  proposal: CoreProposal;
  run(): Promise<void>;
  onRefresh?(): Promise<void>;
  busy: boolean;
  open(e: EvidenceView): void;
  editing: boolean;
  withdrawn?: boolean;
  hidden?: boolean;
  scopeRevision?: number;
  review?(state: PreviewReview): React.ReactNode;
  showMap?: boolean;
  onDirtyChange?(pending: boolean): void;
  onUnavailable?(): void;
  retryRead?(): void;
  setEditor(proposal?: CoreProposal): void;
}) {
  const scope = review ? "todo" : "loom";
  const [working, setWorking] = useState(false);
  const [body, setBody] = useState(p.body);
  const [error, setError] = useState("");
  const [verified, setVerified] = useState<number>();
  const [notice, setNotice] = useState("");
  const failure = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const opening = useRef(0);
  const selection = useRef<{ revision: number; range: PlanRange } | null>(null);
  const identity = previewIdentity(doc, p);
  const original = useRef(identity);
  const version = useRef(doc.revision);
  const saved = useRef(p.body);
  const writing = useRef<string | undefined>(undefined);
  const ticket = useRef<RequestTicket | null>(null);
  const decisionTicket = useRef<RequestTicket | null>(null);
  const dirty =
    editing && (body !== saved.current || (writing.current !== undefined && body !== writing.current));
  const restricted = hidden || doc.status === "restricted";
  const access = usePreviewAccess(doc, p, scopeRevision, dirty, restricted);
  const isPatch = p.kind === "patch";
  const manuscript = p.kind === "document" || p.kind === "plan";
  const attached = !withdrawn && sameProposal(doc, p);
  const obsolete = !attached || p.state === "changed" || doc.status !== "current";
  const allowEdit =
    !obsolete && !doc.pendingStage && editablePreview(p) && (!dirty || original.current === identity);
  const showEditor = editing && (allowEdit || dirty || writing.current !== undefined);
  const changed = dirty && doc.revision > version.current;
  const repeatsTitle =
    p.kind === "document" &&
    !showEditor &&
    p.body
      .split(/[\r\n]/, 1)[0]
      .trim()
      .replace(/^#{1,6}\s+/, "") === p.title.trim();
  const mapRevision = dirty || body !== p.body ? version.current : doc.revision;
  const core = getVeloomClient().loom2.core;
  const refs = doc.evidence.filter((e) => p.refs.includes(e.id));
  useEffect(() => {
    if (restricted || obsolete || p.viewedAt || p.edited || viewedProposalsSent.has(p.id)) return;
    const timer = window.setTimeout(() => {
      viewedProposalsSent.add(p.id);
      void tryGetVeloomClient()?.loom2?.markProposalViewed?.(p.id);
    }, 800);
    return () => window.clearTimeout(timer);
  }, [p.id, p.viewedAt, p.edited, restricted, obsolete]);
  useLayoutEffect(() => {
    if (restricted) {
      selection.current = null;
      ticket.current = null;
      decisionTicket.current = null;
      if (dirty || writing.current !== undefined) return;
      version.current = -1;
      original.current = "";
      saved.current = "";
      setBody("");
      setError("");
      if (editing) setEditor(undefined);
    } else if (!dirty && doc.revision >= version.current) {
      saved.current = p.body;
      original.current = identity;
      version.current = doc.revision;
      setBody(p.body);
    }
  }, [restricted, doc.revision, p.body, dirty, identity, editing, setEditor]);
  // A flush may refresh this or another card. Do not open an editor or replay
  // an offset from the previous revision after that asynchronous boundary.
  useLayoutEffect(
    () => () => {
      opening.current++;
    },
    [identity, doc.revision, p.body, busy, working, allowEdit, editing]
  );
  useLayoutEffect(() => {
    const pending = selection.current;
    if (!pending) return;
    selection.current = null;
    if (editing && allowEdit && !changed && pending.revision === doc.revision && body === p.body) {
      selectRange(editor.current, pending.range);
    }
  }, [editing, allowEdit, changed, doc.revision, body, p.body]);

  useEffect(() => {
    if (!isPatch || obsolete || p.state !== "preview") return;
    let seq = 0;
    const verify = async () => {
      const index = ++seq;
      setVerified(undefined);
      setNotice("正在核对文件版本…");
      try {
        const result = await core.checkPreview(doc.id, doc.revision, p.id);
        if (seq === index) {
          setVerified(result.valid ? doc.revision : undefined);
          setNotice(result.message);
        }
      } catch {
        if (seq === index) setNotice("无法核实当前文件版本，预览已隐藏");
      }
    };
    void verify();
    window.addEventListener("focus", verify);
    return () => {
      seq++;
      window.removeEventListener("focus", verify);
    };
  }, [doc.id, doc.revision, p.id, isPatch, p.state, obsolete]);

  const { saving, flushNow, lastSavedAt } = useDebouncedAutoSave({
    scope,
    dirty,
    autoEnabled: allowEdit && !changed && !access.paused,
    changeKey: body,
    onSave: async () => {
      if (access.paused || restricted) throw new Error("读取权限待核对，已暂停保存");
      if (body === saved.current) return;
      if (!allowEdit) throw new Error("已停止使用这份预览，未保存的输入仍可复制");
      if (doc.revision > version.current) throw new Error("请先核对库中的新版本");
      if (body.length > 30000) throw new Error("待审正文过长，请缩短后再保存");
      const input = requestFor(ticket, { id: doc.id, revision: version.current, proposal: p.id, body });
      writing.current = body;
      try {
        const v = await core.editPreview(input);
        version.current = v.revision;
        saved.current = body;
        ticket.current = null;
        setError("");
      } finally {
        writing.current = undefined;
      }
    },
    onError: (e) => {
      const message = formatIpcError(e, "预览未保存，已保留输入");
      setError(message);
      if (access.paused) return;
      if (/无权|授权|读取权限|停用/.test(message)) {
        access.hold();
        onUnavailable?.();
      }
      if (/已变化|已更新|已撤回|已失效|无权|授权|读取权限|基线|停用/.test(message))
        void onRefresh?.().catch(() => {});
    },
  });

  useLayoutEffect(() => {
    if (editing) onDirtyChange?.(dirty || saving);
  }, [editing, onDirtyChange, dirty, saving]);
  useEffect(() => {
    if (error) failure.current?.scrollIntoView({ block: "center" });
  }, [error]);
  useEffect(() => {
    if (editing && !allowEdit && !dirty && !saving) setEditor(undefined);
  }, [editing, allowEdit, dirty, saving, setEditor]);
  async function choose(choice: number) {
    if (working || busy) return;
    setWorking(true);
    setError("");
    try {
      if (!(await flushAllAutoSaves(scope))) return;
      const saved = await core.decide(
        requestFor(decisionTicket, { id: doc.id, revision: doc.revision, proposal: p.id, choice })
      );
      decisionTicket.current = null;
      try {
        const next = (await core.overview()).documents.find((d) => d.id === doc.id);
        if (!next || next.revision !== saved.revision || !next.recheck) {
          pushFloatingToast("已记录决定。请更新脉络以核实来源并准备预览。");
          return;
        }
        await recheckSaved(next.recheck);
      } catch (e) {
        pushFloatingToast("已记录决定。" + formatIpcError(e, "尚未完成核对，请更新脉络。"), {
          tone: "error",
        });
      } finally {
        try {
          await onRefresh?.();
        } catch {
          pushFloatingToast("决定已记录，未能刷新事项。", { tone: "error" });
        }
      }
    } catch (e) {
      setError(formatIpcError(e, "未能记录决定"));
    } finally {
      setWorking(false);
    }
  }
  async function toggleEditor(range?: PlanRange) {
    if (!allowEdit || working || (busy && !editing)) return;
    if (editing) {
      if (range && !changed) selectRange(editor.current, range);
      else if (!range && (await flushNow())) {
        if (review) {
          setWorking(true);
          try {
            await onRefresh?.();
          } catch (e) {
            setError(formatIpcError(e, "已保存，未能刷新待办"));
            return;
          } finally {
            setWorking(false);
          }
        }
        setEditor(undefined);
      }
      return;
    }
    const seq = ++opening.current;
    if (!(await flushAllAutoSaves(scope)) || seq !== opening.current) return;
    if (range) selection.current = { revision: doc.revision, range };
    setEditor(p);
  }
  const discardRevision = useRef(0);
  useLayoutEffect(
    () => () => {
      discardRevision.current++;
    },
    [doc.revision, identity, scopeRevision, restricted, editing, body, saving]
  );
  async function discardInput() {
    const current = discardRevision.current;
    if (
      saving ||
      writing.current !== undefined ||
      !(await confirmAction({
        title: "放弃本次未保存的输入？",
        description: "未保存的待审文字会丢失。库中原稿保持不变。",
        confirmLabel: "确认放弃",
        cancelLabel: "保留输入",
        tone: "danger",
      })) ||
      current !== discardRevision.current ||
      writing.current !== undefined
    )
      return;
    saved.current = restricted ? "" : p.body;
    version.current = doc.revision;
    ticket.current = null;
    setBody(saved.current);
    setError("");
    onDirtyChange?.(false);
    setEditor(undefined);
  }
  const priority = priorityLabel[p.priority];
  const passages = sharedPassages(refs);
  if (access.paused) {
    const canResume =
      !restricted &&
      allowEdit &&
      !saving &&
      original.current === identity &&
      p.body === saved.current &&
      doc.revision >= version.current &&
      !!refs.length &&
      refs.length === p.refs.length;
    return (
      <HeldDocumentInput
        base={{ title: "", body: saved.current }}
        input={{ title: "", body }}
        seen={access.seen}
        dirty={dirty}
        busy={saving}
        retry={() => retryRead?.()}
        discard={discardInput}
        resume={
          canResume
            ? () => {
                ticket.current = null;
                setError("");
                access.resume();
              }
            : undefined
        }
      />
    );
  }
  if (restricted || (!attached && !dirty && !saving)) return null;

  const planMap =
    allowEdit && !changed && p.kind === "plan" && (editing || body === p.body) ? (
      <CorePlanMap
        key={editing ? "editor" : "preview"}
        doc={doc}
        proposal={p}
        standalone={!!review}
        draft={editing ? { revision: mapRevision, body } : undefined}
        disabled={busy || working || saving}
        locate={(range) => void toggleEditor(range)}
      />
    ) : undefined;
  const redaction =
    showEditor && allowEdit && !changed ? (
      <CoreRedaction body={body} disabled={busy || working || saving || dirty} onApply={setBody} />
    ) : undefined;
  const reprepare = !editing && !withdrawn && (
    <CoreReprepare
      doc={doc}
      proposal={p}
      disabled={working || saving || busy}
      run={run}
      onRefresh={onRefresh}
      onWriting={setWorking}
      standalone={!!review}
    />
  );
  const content = (
    <section id={"lc-" + p.id} className="lc-proposal" data-selected={review ? true : undefined}>
      {!review && (
        <div className="lc-row lc-proposal-head">
          {!repeatsTitle && <h3>{p.title}</h3>}
          <span className="lc-kind" data-kind={p.kind}>
            {obsolete ? "旧稿 · 依据已变" : kindLabel[p.kind]}
          </span>
          {!obsolete && priority && <span className="lc-urgent">{priority}</span>}
          {!obsolete && p.due && <span>{p.due}</span>}
          <small>
            {p.edited ? "本人已修改" : p.locked ? "已固定" : p.viewedAt ? "已阅" : "AI 建议"} · 仅供审阅
          </small>
        </div>
      )}
      <DisclosureNotice
        body={showEditor ? body : p.body}
        risk={p.risk}
        file={p.kind === "patch"}
        recipient={p.kind === "draft" && p.targetRef ? p.target.split(" · ")[0] : undefined}
      />
      {!obsolete && p.why && (!review || p.kind === "todo" || !p.body) && <p>{p.why}</p>}
      {!!p.target && (
        <p className="lc-secondary">
          {isPatch ? "原文件" : p.kind === "draft" ? "原邮件" : "相关材料"} · {p.target}
        </p>
      )}
      {p.kind === "decision" && !obsolete && (
        <div className="lc-choices">
          {p.options.map((option, index) => (
            <div key={index}>
              <b>{option.text}</b>
              <p>{option.impact}</p>
              <button
                type="button"
                className="vl-modal-pill-btn"
                aria-label={"按此口径准备预览 · " + option.text}
                disabled={working || busy}
                onClick={() => choose(index)}
              >
                <Check size={14} />
                按此口径准备预览
              </button>
            </div>
          ))}
        </div>
      )}
      {p.state === "pending" && ["patch", "draft", "plan", "document"].includes(p.kind) && (
        <p>预览尚未通过核对，请在下次更新时继续。</p>
      )}
      {isPatch && <small>{obsolete ? "文件或依据已变，预览已隐藏" : notice}</small>}
      {(!review || (showMap && !showEditor)) && planMap}
      {!(review && showMap && planMap) &&
        !showEditor &&
        !!p.body &&
        (!isPatch || (!obsolete && verified === doc.revision)) &&
        (() => {
          const renderMarkdown = !isPatch && (p.kind === "todo" || (manuscript && hasRichMarkdown(p.body)));
          return (
            <div
              className={
                "lc-draft" +
                (repeatsTitle ? " is-titled" : "") +
                (renderMarkdown ? " lc-draft-md lc-memory" : "")
              }
            >
              {isPatch ? (
                p.body.split("\n").map((s, i) => (
                  <div
                    key={i}
                    className={
                      s.startsWith("+") ? "tl-diff-line is-add lc-add" : "tl-diff-line is-del lc-del"
                    }
                  >
                    {s}
                  </div>
                ))
              ) : renderMarkdown ? (
                <MarkdownBlocks content={p.body} passive />
              ) : (
                p.body
              )}
            </div>
          );
        })()}
      {showEditor && (
        <textarea
          autoFocus={!!review}
          ref={editor}
          aria-label="待审正文"
          rows={6}
          readOnly={!allowEdit}
          maxLength={30000}
          value={editorText(body)}
          onChange={(e) => setBody(replaceEditorText(body, e.target.value))}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              void flushNow();
            }
          }}
        />
      )}
      {!review && redaction}
      {showEditor && (changed || !allowEdit) && !saving && (
        <div className="lc-versions">
          {allowEdit ? (
            <>
              <b>库中已有新版本</b>
              <div className="lc-draft">{p.body}</div>
              <p>请核对上方依据和当前输入。只有保留输入才会覆盖上面的库中版本。</p>
              <button
                type="button"
                className="vl-modal-pill-btn"
                onClick={() => {
                  version.current = doc.revision;
                  ticket.current = null;
                  void flushNow();
                }}
              >
                保留输入并保存
              </button>
            </>
          ) : (
            <p>这项建议已失效，无法继续保存。你可以先复制仍需要的文字。</p>
          )}
          <button type="button" className="vl-modal-text-btn" onClick={discardInput}>
            放弃本次输入
          </button>
        </div>
      )}
      {!showEditor && !obsolete && (
        <CoreDraftRevisionBar
          doc={doc}
          proposal={p}
          disabled={working || saving || busy}
          onRefresh={onRefresh}
        />
      )}
      {!review && (
        <div className="lc-row lc-proposal-actions">
          {!obsolete && (
            <PinProposalButton proposal={p} disabled={working || saving || busy} onRefresh={onRefresh} />
          )}
          {allowEdit && (
            <>
              <button
                type="button"
                className="vl-modal-pill-btn"
                disabled={working || (busy && !editing) || changed}
                onClick={() => void toggleEditor()}
              >
                <FilePenLine size={14} />
                {editing ? "保存并预览" : "编辑预览"}
              </button>
              {manuscript && !editing && !withdrawn && body === p.body && (
                <CoreExport documents={[doc]} proposal={p} disabled={working || saving || busy || dirty} />
              )}
            </>
          )}
          {reprepare}
          {allowEdit && (
            <small aria-live="polite">
              {saving
                ? "保存中"
                : dirty
                  ? "有未保存的更改"
                  : lastSavedAt
                    ? "已保存"
                    : manuscript
                      ? "导出只另存副本"
                      : "不会发送或写入文件"}
            </small>
          )}
        </div>
      )}
      {error && (
        <div role="alert" ref={failure} className="lc-alert">
          {error}
        </div>
      )}
      {!review && (!obsolete || !!p.replacement) && !!refs.length && (
        <details>
          <summary>
            {p.replacement ? "新预览的依据" : "这项判断的依据"} · {passages.length} 段原文
          </summary>
          {passages.map(({ first: e }) => (
            <button type="button" className="lc-ref-line" key={e.id} onClick={() => open(e)}>
              {e.title} · {e.quote}
            </button>
          ))}
        </details>
      )}
    </section>
  );
  return review
    ? review({
        content,
        editing: showEditor,
        busy: working || busy,
        saving,
        dirty,
        changed,
        redaction: redaction ? { body, apply: setBody } : undefined,
        reprepare,
        map: planMap,
        edit: allowEdit ? () => void toggleEditor() : undefined,
        canExport: allowEdit && manuscript && !editing && !withdrawn && body === p.body,
      })
    : content;
}
