import { CoreExport } from "./CoreExport.js";
import React, { useLayoutEffect, useEffect, useMemo, useRef, useState } from "react";
import { diffLines } from "diff";
import * as Dialog from "@radix-ui/react-dialog";
import { Download, FileSearch, History, Maximize2, Pencil, RotateCcw, Save, X } from "lucide-react";
import type { CoreDocument, CoreProposal, CoreRevision } from "../../../shared/src/LoomCoreTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { flushAllAutoSaves, useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import { CoreEvidenceDialog, EvidenceList, shortTime } from "./LoomStarMapCanvas.js";
import { changedPreview, verifiedSummary, pendingJudgment, previewChange, requestFor, type RequestTicket } from "./CoreOverview.js";
import { CoreContextNotes } from "./CoreContextNotes.js";
import { CoreLearning } from "./CoreLearning.js";
import { CoreDeliveryReview } from "./CoreDeliveryReview.js";
import { CoreProposalCard } from "./CoreProposalCard.js";
import { CoreDocumentConflict } from "./CoreDocumentConflict.js";
import { HeldDocumentInput, noteReadText, unavailableDocument } from "./CoreDocumentAccess.js";
import { confirmAction } from "./ConfirmDialog.js";
import { afterDocumentSave, sameText, type DocumentText } from "./CoreDocumentMerge.js";
import { taskOutputs } from "./LoomCatalogViews.js";
import { LoomLibraryReader, MemoryParagraph } from "./LoomLibraryReader.js";
import { selectedParagraph, type LoomCatalog, type OpenLoomItem } from "./LoomCatalog.js";
import { MarkdownEditor } from "./LazyMarkdownEditor.js";
import { librarySensitive } from "../../../shared/src/LibraryAccess.js";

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

function comparison(before: string, after: string) {
  const parts = diffLines(before + "\n", after + "\n", { timeout: 80 }) ?? [{ value: before, removed: true, added: false },
    { value: after, added: true, removed: false }];
  return <div className="lc-diff" aria-label="版本差异">{parts.map((part,i) => {
    if (part.added) return <ins key={i} className="tl-diff-line is-add lc-add">{part.value}</ins>;
    if (part.removed) return <del key={i} className="tl-diff-line is-del lc-del">{part.value}</del>;
    return <span key={i}>{part.value}</span>;
  })}</div>;
}

const label = { human: "本人编辑", decision: "本人拍板", model: "AI 归纳" };
const versionText = (v: Pick<CoreRevision, "title" | "body">) => v.title + "\n\n" + v.body;
export function Versions({ entries, head, onClose, restore, disabled }: {
  entries: CoreRevision[];
  head: Pick<CoreRevision,"body" | "title">;
  onClose(): void;
  restore?(entry: CoreRevision): void;
  disabled?: boolean;
}) {
  const [index, setIndex] = useState(() => Math.max(0, entries.length - (entries.at(-1)?.editedPreview ? 1 : 2)));
  const preview = previewChange(entries, index);
  const entry = entries[index];
  const changes = useMemo(() => entry && comparison(versionText(entry), versionText(head)), [entry, head.title, head.body]);
  const section = useRef<HTMLElement>(null);
  useEffect(() => { section.current?.scrollIntoView({ block: "start" }); }, []);
  return <section className="lc-versions" ref={section}>
    <div className="lc-bar"><b>历史版本与当前内容</b>{!restore && <button type="button" className="vl-modal-text-btn" onClick={onClose}>收起</button>}</div>
    <select className="vl-settings-select" value={index} aria-label="选择历史版本" disabled={disabled}
      onChange={e => setIndex(Number(e.target.value))}>
      {entries.map((v,i) => <option key={v.revision} value={i}>v{v.revision} · {label[v.author]} · {shortTime(v.createdAt)}{v.unresolvedDelivery ? " · 签发结果待核实" : ""} · {v.note}</option>)}
    </select>
    {entry?.unresolvedDelivery && <p className="lc-alert" role="status">
      当时的签发结果仍待核实，请以原邮箱或文件记录为准。旧签发已失效，不会重新执行。
    </p>}
    <small>红色为旧内容，绿色为新增内容</small>
    {preview && <div className="lc-history-preview">
      <h3>待审内容 · {preview.title}</h3>
      {!!preview.target && <small>{preview.target}</small>}
      <p className="lc-alert">历史预览可能含敏感信息，请核对外发范围</p>
      {preview.before !== undefined ? <>
        <small>本次手改前后 · 仅供回看</small>
        {comparison(preview.before, preview.body)}
      </> : <>
        <small>当时保存的版本 · 未保留修改前原稿</small>
        <div className="lc-draft">{preview.body}</div>
      </>}
    </div>}
    {entry && (!sameText(entry, head)
      ? <><h3>{restore ? "文档正文" : "事项正文"} · 对比当前内容</h3>{changes}
        {restore && <div className="lc-footer">
          <button type="button" className="vl-modal-pill-btn" disabled={disabled} onClick={() => restore(entry)}>
            <RotateCcw size={14}/>恢复为新版本
          </button>
        </div>}</>
      : <p className="lc-secondary">{restore ? "文档标题和正文未变化" : "事项标题和正文未变化"}</p>)}
    {!entry && <p className="lc-secondary">当前没有可读取的历史版本。</p>}
  </section>;
}

/** Scoped to doc.id by both main and right-side hosts. An in-flight save retains its original base. */
export function LoomWorkbenchV2DocDetail({ doc, catalog, onOpen, scopeRevision, goBack, run, compact, navigation, maximize,
  busy, highlight, highlightSeq, onSaved, onDirtyChange, retryRead, onWritten }: Props) {
  const core = window.veloom.loom2.core;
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
  function inspect(id:string) {
    inspectTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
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
  const editingDraft = draft ? doc.proposals.find(p => p.id === draft.id) : undefined;
  // An answered request disappears. Keep a detached editor only while the user has unsaved text.
  const detached = draft && (!editingDraft || draft.target !== editingDraft.target) ? draft : undefined;
  const proposals = detached ? [...doc.proposals.filter(p => p.id !== detached.id), {
    ...detached, state: "changed" as const, title: "未保存的输入", target: "", refs: [], risk: "请先核对文字和披露范围。",
  }] : doc.proposals;
  // A direct citation must not expand unrelated sibling manuscripts.
  // Keep pending, changed and in-flight content mounted, including any editor.
  const reviewTask = isContext && onOpen && !compact && doc.status === "current" && !doc.pendingStage && !detached && highlight
    ? catalog.relatedTasks.get(doc.id)?.find(t => t.proposals.some(p => p.id === highlight && p.state === "preview"))
    : undefined;
  const siblings = reviewTask ? taskOutputs(reviewTask).filter(p =>
    p.id !== highlight && p.state === "preview" && p.kind !== "patch" && !p.replacement && !p.risk) : [];
  const inFlight = useRef<Pick<CoreRevision, "title" | "body"> | null>(null);
  const currentInput = useRef({ title, body });
  const seen = useRef(new Set<string>());
  const reportedDirty = useRef<boolean | undefined>(undefined);
  const committed = useRef<CoreRevision>(doc);
  const dirty = !!conflict || head.title !== title || head.body !== body ||
    !!(inFlight.current && (inFlight.current.title !== title || inFlight.current.body !== body));
  const pendingInput = dirty || !!draft && draftDirty;
  const restricted = doc.status === "restricted";
  const hidden = restricted || unavailable || (dirty && scopeRevision !== checkedScope);
  const pending = library ? "" : pendingJudgment(doc);
  const selected = doc.evidence.find(e => e.id === inspecting);
  const area = useRef<HTMLTextAreaElement>(null);
  const panel = useRef<HTMLElement>(null);
  const restoreTicket = useRef<RequestTicket | null>(null);
  const readyLibrary = library && head.revision === library.revision && sameText(head, library) ? library : undefined;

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
    try { await onSaved?.(); }
    catch { if (activeDocIdRef.current === doc.id) setError("修改已保存，刷新失败，请稍后重试"); }
  }

  useEffect(() => {
    activeDocIdRef.current = doc.id;
    return () => { activeDocIdRef.current = ""; historySeq.current++; };
  }, [doc.id]);
  useLayoutEffect(() => { scopeSeq.current++; }, [doc.id, scopeRevision, restricted]);
  useLayoutEffect(() => {
    if (!dirty) seen.current.clear();
    else if (!restricted && doc.revision > head.revision) noteReadText(seen.current, doc);
  }, [dirty, restricted, doc.id, doc.revision, head.revision]);
  useLayoutEffect(() => {
    historySeq.current++;
    setHistory(null);
    setInspecting(undefined);
  },[doc.id,doc.revision,doc.status,scopeRevision]);
  useLayoutEffect(() => {
    if (restricted) { setUnavailable(true); return; }
    if (!hidden) { setCheckedScope(scopeRevision); return; }
    let active = true;
    const original = committed.current;
    // A reselected source is not permission to reuse an old draft. The exact
    // baseline must reappear in authorized history before showing the editor.
    void core.history(doc.id).then(items => {
      const latest = items.at(-1);
      if (!active || committed.current !== original || latest?.id !== doc.id || latest.revision < doc.revision) return;
      if (dirty) {
        if (!items.some(v => v.id === doc.id && v.revision === original.revision && sameText(v, original))) return;
        if (latest.revision > original.revision && !blocked.current) compare(original);
      } else accept(latest, latest);
      setCheckedScope(scopeRevision);
      setUnavailable(false);
    }).catch(() => { if (active) setUnavailable(true); });
    return () => { active = false; };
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
    setInspecting(library && doc.evidence.some(e => e.id === highlight) ? highlight! : undefined);
  }, [doc.id, doc.revision, highlight, highlightSeq, scopeRevision]);

  function scrollToAnchor(anchor: string) {
    const target = [...(panel.current?.querySelectorAll<HTMLElement>("[id]") ?? [])].find(n => n.id === "lc-" + anchor);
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
    scope: compact ? "loomPane" : "loom", dirty, autoEnabled: !!title.trim() && !conflict && !hidden,
    changeKey: JSON.stringify([doc.id, title, body]),
    onSave: async () => {
      if (hidden) throw new Error("读取权限待核对，已暂停保存");
      if (blocked.current || submitting.current) throw new Error("请先核对修改并保存合并结果。输入已保留");
      const sent = currentInput.current;
      if (sameText(sent, committed.current)) return;
      if (!sent.title.trim()) throw new Error("标题不能为空，输入已保留");
      const targetDocId = doc.id;
      const scope = scopeSeq.current;
      const revision = revisionRef.current;
      const change = requestFor(pendingRequest, { id: targetDocId, revision, ...sent });
      inFlight.current = sent;
      const v = await core.edit(change).finally(() => { inFlight.current = null; });
      if (activeDocIdRef.current !== targetDocId) return;
      pendingRequest.current = null;
      const next = scope === scopeSeq.current && afterDocumentSave(sent, currentInput.current, v);
      if (!next) {
        compare(sent);
        throw new Error("保存期间又有修改，请核对后保存。输入已保留");
      }
      accept(v, next);
      if (sameText(v, sent)) onWritten?.(v.revision);
      await refreshAfterSave();
    },
    onError: e => {
      const msg = formatIpcError(e, "保存失败，输入已保留");
      setError(msg);
      if (/基线|无权|撤回|授权变更|已停用/.test(msg)) setUnavailable(true);
      else if (!blocked.current && /同一段|顺序或插入位置/.test(msg)) compare(committed.current);
    },
  });

  const flushHere = () => compact ? save.flushNow() : flushAllAutoSaves("loom");
  async function toggleHistory() {
    if (history) { setHistory(null); return; }
    if (!await flushHere()) return;
    const seq = ++historySeq.current;
    try {
      const items = await core.history(doc.id);
      if (historySeq.current === seq && activeDocIdRef.current === doc.id) {
        if (items.some(entry => entry.id !== doc.id)) throw new Error("无法核对该文档的历史版本，请刷新后重试。");
        setHistory(items);
      }
    } catch (e) { if (historySeq.current === seq) setError(formatIpcError(e, "读取历史版本失败")); }
  }
  async function restore(entry: CoreRevision) {
    if (!readyLibrary || hidden || dirty || busy || submitting.current || entry.id !== doc.id ||
        entry.revision >= head.revision || sameText(entry, head)) return;
    const seq = historySeq.current;
    const scope = scopeSeq.current;
    const valid = () => activeDocIdRef.current === doc.id && scope === scopeSeq.current &&
      seq === historySeq.current && committed.current.revision === head.revision && sameText(currentInput.current, head);
    submitting.current = true;
    setRestoring(true);
    try {
      const ok = await confirmAction({
        title: "恢复 v" + entry.revision + " 的标题和正文？",
        description: "将保存为新的文档版本，原有历史保留。采用了改动段落的判断需要重新核实。",
        confirmLabel: "确认恢复", cancelLabel: "取消",
      });
      if (!ok || !valid()) return;
      const fresh = await core.history(doc.id);
      if (!valid()) return;
      const previous = fresh.filter(v => v.id === doc.id && v.revision === entry.revision);
      const latest = fresh.at(-1);
      if (previous.length !== 1 || !sameText(previous[0], entry) || !latest || latest.id !== doc.id ||
          latest.revision !== head.revision || !sameText(latest, head)) {
        setHistory(null);
        setError("版本或读取范围已变化，请重新比较后再恢复。");
        await retryRead?.();
        return;
      }
      const v = await core.edit(requestFor(restoreTicket, {
        id: doc.id, revision: head.revision, resolutionBase: entry.revision, title: entry.title, body: entry.body,
      }));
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
      const message = formatIpcError(e, "未能恢复，请刷新并重新比较。");
      setHistory(null);
      setError(message);
      if (/基线|无权|授权|撤回|权限|停用/.test(message)) setUnavailable(true);
    } finally {
      submitting.current = false;
      setRestoring(false);
    }
  }
  async function saveMerge(latest: CoreRevision, merged: DocumentText) {
    if (hidden || !blocked.current || submitting.current || latest.id !== doc.id || latest.revision < doc.revision ||
        !sameText(currentInput.current, { title, body })) return;
    const scope = scopeSeq.current;
    const current = () => activeDocIdRef.current === doc.id && scope === scopeSeq.current;
    submitting.current = true;
    setResolving(true);
    try {
      const change = requestFor(pendingRequest, {
        id: doc.id, revision: latest.revision, resolutionBase: head.revision, ...merged,
      });
      const v = await core.edit(change);
      if (!current()) return;
      accept(v, v);
      setMergedRevision(v.revision);
    } catch (e) {
      if (current()) {
        const message = formatIpcError(e, "合并失败，输入已保留");
        setError(message);
        if (/基线|无权|撤回|授权变更|已停用/.test(message)) setUnavailable(true);
        setReview(n => n + 1);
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
    const valid = () => seq === historySeq.current && activeDocIdRef.current === doc.id && snapshot === currentInput.current;
    const ok = await confirmAction({
      title: "放弃本次未保存的输入？", description: "输入框中的未保存修改会丢失。库中版本保持不变。",
      confirmLabel: "确认放弃", cancelLabel: "保留输入", tone: "danger",
    });
    if (!ok || !valid() || submitting.current) return;
    submitting.current = true;
    setResolving(true);
    try {
      const latest = !hidden && await core.history(doc.id).then(items => items.at(-1)).catch(() => undefined);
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
    try { await retryRead?.(); }
    catch { setUnavailable(true); }
    finally { setRetry(n => n + 1); }
  }
  async function toggleEditor() {
    if (!await flushHere()) return;
    setDraft(undefined);
    setHistory(null);
    setEditing(!editing);
    panel.current?.scrollIntoView({ block: "start" });
  }
  if (hidden && !draft) return <HeldDocumentInput base={head} input={{ title, body }} seen={seen.current} dirty={dirty} busy={save.saving || resolving}
    back={goBack} retry={retryAccess} discard={discardInput}/>;
  const conflictPanel = conflict && <CoreDocumentConflict
        key={JSON.stringify([doc.id, doc.revision, doc.status, scopeRevision, review])}
        original={head} minimum={doc.revision} base={conflict} mine={{ title, body }}
        disabled={resolving || save.saving} onSave={saveMerge} onRead={v => noteReadText(seen.current, v)}
        onUnavailable={() => setUnavailable(true)}/>;
  if (library && !hidden) {
    const hit = readyLibrary && selectedParagraph(readyLibrary, highlight);
    const selection = hit && readyLibrary && !dirty && readyLibrary.paragraphs.map(p => p.text).join("\n\n") === body
      ? { offset: readyLibrary.paragraphs.slice(0, readyLibrary.paragraphs.indexOf(hit))
          .reduce((n, p) => n + p.text.length + 2, 0), length: hit.text.length, key: highlight + ":" + highlightSeq }
      : undefined;
    return <article className="lc-document" ref={panel}>
      <CoreExport documents={[{ ...doc, ...head }]} disabled={dirty || save.saving || !!busy || restoring}
        renderTrigger={(exportSaved, disabled) => <MarkdownEditor compact={compact} value={body} documentTitle={title}
          placeholder="补充这篇记忆…" managed={{
            id: doc.id, navigation, selection, dirty, saving: save.saving || resolving || restoring,
            change: next => updateInput({ ...currentInput.current, body: next }),
            flush: save.flushNow,
            titleInput: <input className="vl-capsule-pill vl-capsule-identity lc-title-input" aria-label="文档标题"
              value={title} maxLength={200} placeholder="文档标题" readOnly={resolving || restoring}
              onChange={e => updateInput({ ...currentInput.current, title: e.target.value })}/>,
            actions: [
              ...(doc.evidence.length ? [{ id: "sources", label: "文档来源", icon: <FileSearch size={15}/>,
                priority: 1, disabled: dirty || !readyLibrary, onSelect: () => setSources(true) }] : []),
              ...(maximize ? [{ id: "maximize", label: "在脉络中查看", icon: <Maximize2 size={15}/>,
                menuOnly: true, onSelect: maximize }] : []),
              { id: "history", label: "历史差异", icon: <History size={15}/>, menuOnly: true,
                disabled: !!conflict || restoring, onSelect: () => void toggleHistory() },
              { id: "export-memory", label: "导出 Markdown", icon: <Download size={15}/>,
                menuOnly: true, disabled, onSelect: exportSaved },
            ],
            preview: text => <div className="vl-markdown lc-document-text">
              <h1>{title}</h1>
              {readyLibrary && text === readyLibrary.body && catalog && onOpen ?
                <LoomLibraryReader key={highlightSeq} doc={readyLibrary} catalog={catalog}
                  open={onOpen} target={highlight} inspect={inspect}/> : <MemoryParagraph text={text}/>}
            </div>,
          }}
          headerBanner={<>
            {error && <div role="alert" className="lc-alert">{error}</div>}
            {conflict && <div className="lc-document-conflict">
              {conflictPanel}
              <button type="button" className="vl-modal-pill-btn" onClick={discardInput} disabled={save.saving || resolving}>放弃本次输入</button>
            </div>}
            {library.compactReview && <p className="lc-warn">正文较长，请在保留关键信息的前提下精简。</p>}
            {librarySensitive(library) && <p className="lc-alert"><b>可能含敏感信息，请核对外发范围</b> {doc.risk}</p>}
            {doc.status !== "current" && <p className="lc-alert">{doc.status === "history" ?
              library.archivedAt ? "备份于 " + shortTime(library.archivedAt) + "，仅供历史参考，未核对当前原件。" :
              "历史记录，已不参与当前判断" : "依据已变化，等待重新核对。"}</p>}
          </>}/>}/>
      <Dialog.Root open={sources || !!history} onOpenChange={next => {
        if (!next && !restoring) { setSources(false); setHistory(null); }
      }}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay lc-sheet-overlay"/>
          <Dialog.Content className="lc vl-dialog-content lc-reading-sheet" aria-describedby={undefined}>
            <header className="lc-bar">
              <Dialog.Title className="vl-dialog-title">{history ? "历史差异" : "文档来源"}</Dialog.Title>
              <Dialog.Close asChild><button type="button" className="vl-settings-close" disabled={restoring}
                aria-label={history ? "关闭历史" : "关闭来源"}><X size={16}/></button></Dialog.Close>
            </header>
            <div className="lc-scroll lc-reading-sources">
              {history ? <Versions entries={history} head={{ title, body }} onClose={() => setHistory(null)}
                restore={restore} disabled={restoring || dirty || !!busy || !readyLibrary}/> :
                <EvidenceList doc={doc} library open={e => inspect(e.id)}/>}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      {selected && <CoreEvidenceDialog doc={doc} evidence={selected} returnFocus={inspectTrigger.current} close={() => setInspecting(undefined)}/>}
    </article>;
  }
  return <article ref={panel} className={"lc-detail" + (compact ? " is-compact" : "")}
    onKeyDown={e => { if (editing && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault(); void save.flushNow();
    } }}>
    {!hidden && <>
      <div className="lc-bar lc-toolbar">
        <small aria-live="polite">判断 · v{head.revision} · {save.saving || resolving || restoring ? "保存中" : conflict ? "待核对" :
          dirty ? "待保存" : save.lastSavedAt || head.revision === mergedRevision ? "已保存" : label[head.author]}</small>
        <div className="lc-row">
          <CoreExport contextLabel={isContext ? "判断" : undefined} documents={[{ ...doc, ...head }]} disabled={dirty || save.saving || !!draft || !!busy || restoring}/>
          {conflict ? <button type="button" className="vl-modal-pill-btn" onClick={discardInput} disabled={save.saving || resolving}>放弃本次输入</button> :
            <button type="button" className="vl-modal-pill-btn" disabled={restoring} onClick={toggleHistory} aria-pressed={!!history}><History size={14}/>历史差异</button>}
          {editing && !conflict && <button type="button" className="vl-modal-pill-btn" disabled={save.saving || !dirty} onClick={() => save.flushNow()}><Save size={14}/>保存</button>}
          {!historicalJudgment && <button type="button" className="vl-modal-pill-btn" onClick={toggleEditor} disabled={!!conflict || restoring} aria-pressed={editing}><Pencil size={14}/>{editing ? "阅读" : isContext && run && proposals.length ? "编辑判断" : "编辑"}</button>}
        </div>
        {error && <div className="lc-alert" role="alert">{error}</div>}
      </div>
      {conflictPanel}
      {history && <Versions entries={history} head={{ title, body }} onClose={() => setHistory(null)}
        disabled={dirty}/>}
      <div className="lc-secondary">{doc.domain === "personal" ? "个人" : "工作"}{doc.period && " · " + doc.period} · {shortTime(head.createdAt)}</div>
      {!library && doc.risk && !compact && (editing || !run || !proposals.some(p => p.risk)) &&
        <p className="lc-alert"><b>可能含敏感信息，请核对外发范围</b> {doc.risk}</p>}
      {doc.status !== "current" && <p className="lc-alert">{doc.status === "history" ? historicalJudgment ? doc.note : "历史记录，已不参与当前判断" :
        doc.recheck ? "已收起原判断，可按已读材料核对这一项，也可更新脉络获取新进展。" :
        "依据或决定已变化，相关判断已撤下。更新后重新核对。"}</p>}
      {editing ? <div className="lc-editor">
        <input aria-label="事项标题" value={title} maxLength={200} readOnly={resolving || restoring}
          onChange={e => updateInput({ ...currentInput.current, title: e.target.value })}/>
        <textarea aria-label="事项正文" ref={area} value={body} maxLength={120000} readOnly={resolving || restoring}
          onChange={e => updateInput({ ...currentInput.current, body: e.target.value })}/>
      </div> : <>
        <h1>{title}</h1>
        {!library && doc.conclusion && <div className="lc-summary"><b>{changedPreview(doc) ? "上次更新时的判断" :
          verifiedSummary(doc) ? verifiedSummary(doc)+" · 签发前判断" : "当前判断"}</b><p>{doc.conclusion}</p></div>}
        {!library && doc.status === "current" && !pending && !compact && <CoreContextNotes doc={doc} open={inspect}/>}
        {doc.status === "current" && pending && <p role="status" className="lc-alert">{doc.proposals.some(p=>p.replacement)
          ? "已按当前依据准备新预览，比较后可选用。旧稿保留在历史中。" : pending+"，更新后继续核对。"}</p>}
      </>}
    </>}
    {/* A missing projection must not unmount the only copy of a pending preview edit. */}
    {!library && !editing && run && proposals.filter(p => draft?.id === p.id || !hidden && !siblings.includes(p)).map(p =>
      <React.Fragment key={p.id}>
        <CoreProposalCard doc={doc} proposal={p} run={run} onRefresh={async()=>{await onSaved?.();}}
          scopeRevision={scopeRevision} hidden={hidden} onUnavailable={() => setUnavailable(true)} retryRead={retryAccess} onDirtyChange={setDraftDirty}
          editing={draft?.id === p.id} withdrawn={detached?.id === p.id} setEditor={setDraft} busy={!!busy} open={e => inspect(e.id)}/>
      </React.Fragment>)}
    {!hidden && !editing && <>
      {!library && run && <CoreDeliveryReview key={scopeRevision} open={inspect} doc={doc} disabled={!!busy || !!draft || dirty || save.saving} onRefresh={async()=>{ await onSaved?.(); }}/> }
      {!library && <CoreLearning doc={doc} disabled={!!busy || !!draft || dirty || save.saving} onRefresh={async()=>{await onSaved?.();}}/>}
        <div className="lc-body">{body.split("\n\n").map((block,i) => {
        const [first, ...rest] = block.split("\n");
        return first.startsWith("## ") ? <section key={i}><h3>{first.slice(3)}</h3>{rest.join("\n")}</section>
          : <p key={i}>{block}</p>;
      })}</div>
      {!library && !!doc.reasons.length && <details><summary>为什么这样判断</summary>{doc.reasons.map((r,i) => <p key={i}>{r}</p>)}</details>}
      {!library && !!doc.evidence.length && !compact && <EvidenceList doc={doc} open={e => inspect(e.id)}/>}
      {selected && <CoreEvidenceDialog doc={doc} evidence={selected} returnFocus={inspectTrigger.current} close={() => setInspecting(undefined)}/>}
    </>}
  </article>;
}
