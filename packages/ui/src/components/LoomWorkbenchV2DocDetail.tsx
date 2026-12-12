import React, { useEffect, useMemo, useRef, useState } from "react";
import { diffLines } from "diff";
import { ArrowLeft, History, Pencil, Save } from "lucide-react";
import type { CoreDocument, CoreProposal, CoreRevision } from "../../../shared/src/LoomCoreTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { flushAllAutoSaves, useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import { CoreEvidenceDialog, EvidenceList, shortTime } from "./LoomStarMapCanvas.js";
import { changedPreview, pendingJudgment, previewChange, requestFor, type RequestTicket } from "./CoreOverview.js";
import { CoreProposalCard } from "./CoreProposalCard.js";

interface Props {
  doc: CoreDocument;
  highlight?: string | null;
  goBack?: () => void;
  run?: () => Promise<void>;
  compact?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onSaved?: () => Promise<void> | void;
  busy?: boolean;
}

function comparison(before: string, after: string) {
  const parts = diffLines(before + "\n", after + "\n", { timeout: 80 }) ?? [{ value: before, removed: true, added: false },
    { value: after, added: true, removed: false }];
  return <div className="lc-diff" aria-label="版本差异">{parts.map((part,i) => {
    if (part.added) return <ins key={i} className="lc-add">{part.value}</ins>;
    if (part.removed) return <del key={i} className="lc-del">{part.value}</del>;
    return <span key={i}>{part.value}</span>;
  })}</div>;
}

const label = { human: "本人编辑", decision: "本人拍板", model: "AI 归纳" };
const versionText = (v: Pick<CoreRevision, "title" | "body">) => v.title + "\n\n" + v.body;
export function Versions({ entries, head, onClose }: {
  entries: CoreRevision[];
  head: Pick<CoreRevision,"body" | "title">;
  onClose(): void;
}) {
  const [index, setIndex] = useState(() => Math.max(0, entries.length - (entries.at(-1)?.editedPreview ? 1 : 2)));
  const preview = previewChange(entries, index);
  const entry = entries[index];
  const changes = useMemo(() => entry && comparison(versionText(entry), versionText(head)), [entry, head.title, head.body]);
  const section = useRef<HTMLElement>(null);
  useEffect(() => { section.current?.scrollIntoView({ block: "start" }); }, []);
  return <section className="lc-versions" ref={section}>
    <div className="lc-bar"><b>历史版本与当前内容</b><button onClick={onClose}>收起</button></div>
    <select value={index} aria-label="选择历史版本" onChange={e => setIndex(Number(e.target.value))}>
      {entries.map((v,i) => <option key={v.revision} value={i}>v{v.revision} · {label[v.author]} · {shortTime(v.createdAt)} · {v.note}</option>)}
    </select>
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
    {entry && (versionText(entry) !== versionText(head)
      ? <><h3>事项正文 · 对比当前内容</h3>{changes}</>
      : <p className="lc-secondary">事项标题和正文未变化</p>)}
  </section>;
}

/** Scoped to doc.id by both main and right-side hosts. An in-flight save retains its original base. */
export function LoomWorkbenchV2DocDetail({ doc, goBack, run, compact, busy, highlight, onSaved, onDirtyChange }: Props) {
  const core = window.veloom.loom2.core;
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(doc.title);
  const [body, setBody] = useState(doc.body);
  const [head, setHead] = useState<CoreRevision>(doc);
  const [error, setError] = useState("");
  const [history, setHistory] = useState<CoreRevision[] | null>(null);
  const [inspecting, setInspecting] = useState<string>();
  const [conflict, setConflict] = useState(false);
  const activeDocIdRef = useRef(doc.id);
  const revisionRef = useRef(doc.revision);
  const historySeq = useRef(0);
  const pendingRequest = useRef<RequestTicket | null>(null);
  const [draft, setDraft] = useState<CoreProposal>();
  const editingDraft = draft ? doc.proposals.find(p => p.id === draft.id) : undefined;
  // An answered request disappears. Keep a detached editor only while the user has unsaved text.
  const detached = draft && (!editingDraft || draft.target !== editingDraft.target) ? draft : undefined;
  const proposals = detached ? [...doc.proposals.filter(p => p.id !== detached.id), {
    ...detached, state: "changed" as const, title: "未保存的输入", target: "", refs: [], risk: "请先核对文字和披露范围。",
  }] : doc.proposals;
  const inFlight = useRef<Pick<CoreRevision, "title" | "body"> | null>(null);
  const currentInput = useRef({ title, body });
  const committed = useRef<CoreRevision>(doc);
  currentInput.current = { title, body };
  const dirty = head.title !== title || head.body !== body ||
    !!(inFlight.current && (inFlight.current.title !== title || inFlight.current.body !== body));
  const pending = pendingJudgment(doc);
  const selected = doc.evidence.find(e => e.id === inspecting);
  const area = useRef<HTMLTextAreaElement>(null);
  const panel = useRef<HTMLElement>(null);

  useEffect(() => {
    activeDocIdRef.current = doc.id;
    return () => { activeDocIdRef.current = ""; historySeq.current++; };
  }, [doc.id]);
  useEffect(() => {
    if (dirty || doc.revision <= revisionRef.current) return;
    revisionRef.current = doc.revision;
    setTitle(doc.title);
    setBody(doc.body);
    committed.current = doc;
    setHead(doc);
  }, [doc, dirty]);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => {
    if (!highlight || compact) return;
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById("lc-" + highlight);
      if (target && panel.current?.contains(target)) target.scrollIntoView({ block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [doc.id, highlight, compact]);
  useEffect(() => {
    if (editing && area.current) {
      area.current.style.height = "auto";
      area.current.style.height = Math.max(230, area.current.scrollHeight + 10) + "px";
    }
  }, [editing, body]);

  const save = useDebouncedAutoSave({
    scope: compact ? "loomPane" : "loom", dirty, autoEnabled: !!title.trim() && !conflict,
    changeKey: JSON.stringify([doc.id, title, body]),
    onSave: async () => {
      if (title === committed.current.title && body === committed.current.body) return;
      if (!title.trim()) throw new Error("标题不能为空，输入已保留");
      if (conflict) throw new Error("请先核对两个版本");
      const targetDocId = doc.id;
      const revision = revisionRef.current;
      const change = requestFor(pendingRequest, { id: targetDocId, revision, title, body });
      inFlight.current = { title, body };
      const v = await core.edit(change).finally(() => { inFlight.current = null; });
      if (activeDocIdRef.current !== targetDocId) return;
      pendingRequest.current = null;
      revisionRef.current = v.revision;
      committed.current = v;
      setHead(v);
      if (currentInput.current.title === title) setTitle(v.title);
      if (currentInput.current.body === body) setBody(v.body);
      setError("");
      await onSaved?.();
    },
    onError: e => {
      const msg = formatIpcError(e, "保存失败，输入已保留");
      setError(msg);
      if (msg.includes("同一段") || msg.includes("基线")) setConflict(true);
    },
  });

  const flushHere = () => compact ? save.flushNow() : flushAllAutoSaves("loom");
  async function toggleHistory() {
    if (history) { setHistory(null); return; }
    if (!await flushHere()) return;
    const seq = ++historySeq.current;
    try {
      const items = await core.history(doc.id);
      if (historySeq.current === seq && activeDocIdRef.current === doc.id) setHistory(items);
    } catch (e) { if (historySeq.current === seq) setError(formatIpcError(e, "读取历史版本失败")); }
  }
  function useLatest(keep: boolean) {
    if (doc.revision <= revisionRef.current) return;
    revisionRef.current = doc.revision;
    committed.current = doc;
    setHead(doc);
    if (!keep) { setTitle(doc.title); setBody(doc.body); }
    setError("");
    setConflict(false);
  }
  async function toggleEditor() {
    if (!await flushHere()) return;
    setDraft(undefined);
    setHistory(null);
    setEditing(!editing);
    panel.current?.scrollIntoView({ block: "start" });
  }
  return <article ref={panel} className={"lc-detail" + (compact ? " is-compact" : "")}
    onKeyDown={e => { if (editing && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault(); void save.flushNow();
    } }}>
    <div className="lc-bar lc-toolbar">
      {goBack && <button aria-label="返回" onClick={goBack}><ArrowLeft size={15}/>返回</button>}
      <small aria-live="polite">v{head.revision} · {save.saving ? "保存中" : dirty ? "待保存" : save.lastSavedAt ? "已保存" : label[head.author]}</small>
      <div className="lc-row">
        <button onClick={toggleHistory} aria-pressed={!!history}><History size={14}/>历史差异</button>
        {editing && <button disabled={save.saving || !dirty} onClick={() => save.flushNow()}><Save size={14}/>保存</button>}
        <button onClick={toggleEditor} aria-pressed={editing}><Pencil size={14}/>{editing ? "阅读" : "编辑"}</button>
      </div>
      {error && <div className="lc-alert" role="alert">{error}</div>}
    </div>
    {conflict && <div className="lc-versions">
      {comparison(versionText(doc), versionText({ title, body }))}
      <p>红色是库中版本，绿色是当前输入。选择保留输入会将这份修改保存为新版本。</p>
      <button onClick={() => useLatest(false)}>载入库中版本</button>
      <button onClick={() => useLatest(true)}>保留当前输入</button>
    </div>}
    {history && <Versions entries={history} head={{ title, body }} onClose={() => setHistory(null)}/>}
    <div className="lc-secondary">{doc.domain === "personal" ? "个人" : "工作"} · {doc.period || "期次待核实"} · {shortTime(head.createdAt)}</div>
    {doc.risk && !compact && (editing || !run || !proposals.some(p => p.risk)) &&
      <p className="lc-alert"><b>可能含敏感信息，请核对外发范围</b> {doc.risk}</p>}
    {doc.status !== "current" && <p className="lc-alert">{doc.status === "history" ? "历史记录，已不参与当前判断" :
      "依据或决定已变化，相关判断已撤下。更新后重新核对。"}</p>}
    {editing ? <div className="lc-editor">
      <input aria-label="事项标题" value={title} maxLength={200} onChange={e => setTitle(e.target.value)}/>
      <textarea aria-label="事项正文" ref={area} value={body} maxLength={120000} onChange={e => setBody(e.target.value)}/>
    </div> : <>
      <h1>{title}</h1>
      {doc.conclusion && <div className="lc-summary"><b>{changedPreview(doc) ? "上次更新时的判断" : "当前判断"}</b><p>{doc.conclusion}</p></div>}
      {doc.status === "current" && pending && <p role="status" className="lc-alert">{pending}，更新后继续核对。</p>}
      {run && proposals.map(p => <CoreProposalCard key={p.id} doc={doc} proposal={p} run={run}
        editing={draft?.id === p.id} withdrawn={detached?.id === p.id} setEditor={setDraft} busy={!!busy} open={e => setInspecting(e.id)}/>)}
      <div className="lc-body">{body.split("\n\n").map((block,i) => {
        const [first, ...rest] = block.split("\n");
        return first.startsWith("## ") ? <section key={i}><h3>{first.slice(3)}</h3>{rest.join("\n")}</section>
          : <p key={i}>{block}</p>;
      })}</div>
      {!!doc.reasons.length && <details><summary>为什么这样判断</summary>{doc.reasons.map((r,i) => <p key={i}>{r}</p>)}</details>}
      {!!doc.evidence.length && !compact && <EvidenceList doc={doc} open={e => setInspecting(e.id)}/>}
      {selected && <CoreEvidenceDialog doc={doc} evidence={selected} close={() => setInspecting(undefined)}/>}
    </>}
  </article>;
}
