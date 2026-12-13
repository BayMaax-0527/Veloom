import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import { History } from "lucide-react";
import { diffLines } from "diff";
import type { CoreDocument, CoreProposal, CoreRevision } from "../../../shared/src/LoomCoreTypes.js";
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
  const parts = useMemo(() => diffLines(before + "\n", after + "\n", { timeout: 80 }) ?? [
    { value: before + "\n", removed: true, added: false }, { value: after, added: true, removed: false },
  ], [before, after]);
  return <>
    <small>{reversing ? "红色是当前文字，绿色是撤销后将恢复的文字。" :
      before === after ? "两版文字相同，仍需核对本次依据。" : "红色为旧稿，绿色为新内容。"}</small>
    <div className="lc-diff" aria-label="稿件差异">{parts.map((part, i) => {
      if (part.added) return <ins key={i} className="tl-diff-line is-add lc-add">{part.value}</ins>;
      if (part.removed) return <del key={i} className="tl-diff-line is-del lc-del">{part.value}</del>;
      return <span key={i}>{part.value}</span>;
    })}</div>
  </>;
}

export function matchingEdits(doc: CoreDocument, p: CoreProposal, history: CoreRevision[]) {
  if (doc.status === "restricted" || !p.previousRevision) return [];
  const entries = history.filter(v => v.id === doc.id && v.author === "human" && v.revision <= doc.revision &&
    v.editedPreview?.id === p.id && v.editedPreview.target === p.target);
  if (!entries.some(v => v.revision === p.previousRevision)) return [];
  return entries.map((v, index) => ({
    revision: v.revision,
    preview: previewChange(entries, index)!,
  })).reverse();
}

/** A preview is scoped to one request and target, even when a host keeps the old card mounted. */
export function sameProposal(doc: CoreDocument, p: CoreProposal) {
  const list = doc.proposals.filter(item => item.id === p.id);
  const current = list[0];
  return list.length === 1 && current.request === p.request && current.kind === p.kind &&
    current.target === p.target && current.targetRef === p.targetRef && current.title === p.title &&
    current.state === p.state && current.edited === p.edited && current.body === p.body &&
    current.previousRevision === p.previousRevision && current.risk === p.risk &&
    current.refs.length === p.refs.length && current.refs.every((ref, i) => ref === p.refs[i]);
}

function supportsUndo(doc: CoreDocument, p: CoreProposal) {
  if (doc.status !== "current" || doc.pendingStage || p.state !== "preview" || !p.edited || !p.previousRevision ||
      !["draft", "plan", "document"].includes(p.kind) || !p.request || p.replacement !== undefined ||
      !p.refs.length || !p.refs.every(ref => doc.evidence.some(e => e.id === ref))) return false;
  if (p.kind === "draft") return !!p.target && !!p.targetRef && p.refs.includes(p.targetRef);
  return !p.target && !p.targetRef || p.kind === "plan" && !!p.target && !!p.targetRef && p.refs.includes(p.targetRef);
}

// The previousRevision projection names the latest readable manual edit. Old snapshots
// can be out of logical order or lack "before". Inferred text is for comparison only.
export function previewUndo(doc: CoreDocument, p: CoreProposal, entries: CoreRevision[]) {
  if (!sameProposal(doc, p) || !supportsUndo(doc, p)) return;
  if (entries.some((v, i) => v.id !== doc.id || i > 0 && v.revision <= entries[i - 1].revision)) return;
  const latest = entries.at(-1);
  if (!latest || latest.revision !== doc.revision || latest.title !== doc.title ||
      latest.body !== doc.body || latest.author !== doc.author) return;
  const index = entries.findIndex(v => v.revision === p.previousRevision);
  const change = entries[index];
  const edit = change?.editedPreview;
  if (!edit || change.author !== "human" || edit.id !== p.id || edit.target !== p.target ||
      edit.title !== p.title || edit.body !== p.body || typeof edit.before !== "string" ||
      edit.before === edit.body || edit.before.length > 30000) return;
  // Do not jump a withdrawn revision, a later edit of this preview, or a changed basis.
  const tail = entries.slice(index);
  if (tail.some((item, i) => item.revision !== change.revision + i ||
      i > 0 && (item.author !== "human" || item.editedPreview?.id === p.id))) return;
  return { revision: change.revision, before: edit.before };
}

function Review({ doc, proposal: p, disabled, run, onRefresh, onWriting, standalone }: Props) {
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
  const canUpdate = !ready && doc.status !== "history" && (held || p.state === "pending" || p.kind === "patch" && p.state === "changed");
  const viewed = history.find(v => v.revision === version);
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

  async function act(action: "history" | "update" | "apply" | "refresh" | "undo") {
    if (working.current || disabled || !active.current || mustRefresh && action !== "refresh") return;
    if (action === "undo" && (!reversing || !undo)) return;
    working.current = true;
    let writing = false;
    setPending(true);
    setError("");
    setNotice("");
    const seq = ++sequence.current;
    try {
      if (action === "history") {
        if (history.length) { setHistory([]); setUndo(undefined); return; }
        const entries = await window.veloom.loom2.core.history(doc.id);
        if (seq !== sequence.current || !active.current) return;
        const edits = matchingEdits(doc, p, entries);
        if (!edits.length) throw new Error("这份手改记录已不可用，请刷新事项。");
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
      if (!await flushAllAutoSaves(standalone ? "todo" : "loom")) throw new Error("请先处理未保存的修改。");
      if (seq !== sequence.current || !active.current) return;
      if (action === "update") {
        await run();
        if (active.current) setNotice("如仍无新稿，请核对来源及更新结果。");
        return;
      }
      const core = window.veloom.loom2.core;
      const base = { id: doc.id, revision: doc.revision, proposal: p.id };
      if (action === "undo") {
        const latest = previewUndo(doc, p, await core.history(doc.id));
        if (!active.current || seq !== sequence.current) return;
        if (!latest || latest.revision !== undo?.revision || latest.before !== undo.before) {
          throw new Error("版本或授权已变化，请刷新后重新核对手改记录。");
        }
      } else if (!ready || !compare) return;
      const input = action === "undo" && undo
        ? requestFor(ticket, { ...base, body: undo.before })
        : requestFor(ticket, { ...base, reprepare: true as const });
      writing = true;
      onWriting?.(true);
      const saved = await core.editPreview(input);
      if (!active.current) return;
      setApplied(true);
      setHistory([]);
      setUndo(undefined);
      setNotice("已保存 v" + saved.revision + "，旧稿仍在历史中。");
      try { await onRefresh?.(); }
      catch { if (active.current) setError("已保存，暂未能刷新事项。"); }
    } catch (e) {
      if (!active.current) return;
      const message = formatIpcError(e, "操作失败，请重试。");
      if (/已变化|已更新|无权|权限|已撤回|已失效|授权|基线|停用|已不可用/.test(message)) {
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

  return <>
    {ready && (!standalone || !compare) && !mustRefresh && <button className="vl-modal-pill-btn" type="button" disabled={locked} aria-expanded={compare} onClick={() => {
      setHistory([]);
      setUndo(undefined);
      setCompare(!compare);
    }}>{compare ? "收起对比" : "比较并重新准备"}</button>}
    {canUpdate && !mustRefresh && <button className="vl-modal-pill-btn" type="button" disabled={locked} onClick={() => void act("update")}>
      更新依据并重新准备
    </button>}
    {!!p.previousRevision && (!standalone || !viewed && !pending) && !mustRefresh && <button className="vl-modal-pill-btn" type="button" aria-expanded={!!viewed} disabled={locked} onClick={() => {
      setCompare(false);
      void act("history");
    }}><History size={14}/>{viewed ? "收起手改记录" : supportsUndo(doc, p) ? "对比手改记录与撤销" : "对比手改记录"}</button>}
    {mustRefresh && onRefresh && <button className="vl-modal-pill-btn" type="button" disabled={locked} onClick={() => void act("refresh")}>刷新事项</button>}
    {ready && !mustRefresh && compare && <div className="lc-reprepare-review">
      <b>手改旧稿与新预览 · v{doc.revision}</b>
      <small className="lc-reprepare-risk">按当前依据准备。旧稿可能含敏感信息，请核对外发范围。</small>
      <DraftDiff before={p.body} after={p.replacement!}/>
      <div className="lc-row">
        <button className="vl-modal-pill-btn is-primary lc-primary" type="button" disabled={locked} onClick={() => void act("apply")}>使用新预览</button>
        <small>手改旧稿保留在历史中。新稿可继续编辑，不会发送或沿用旧签发。</small>
      </div>
    </div>}
    {viewed && !mustRefresh && <div className="lc-reprepare-review">
      <select className="vl-settings-select" aria-label="选择手改稿" value={version} disabled={locked} onChange={e => setVersion(Number(e.target.value))}>
        {history.map(item => <option key={item.revision} value={item.revision}>v{item.revision} · {item.preview.title}</option>)}
      </select>
      <div className="lc-alert">历史稿可能含敏感信息，请核对外发范围</div>
      {!reversing && supportsUndo(doc, p) && viewed.revision === p.previousRevision &&
        <small>无法核对最新一次手改前的原文和版本，仅供回看。</small>}
      {reversing ? <>
        <b>撤销 v{undo.revision} 手改后的变化</b>
        <DraftDiff before={p.body} after={undo.before} reversing/>
        {!undo.before.trim() && <div className="lc-alert">撤销后正文为空。</div>}
        <div className="lc-row">
          <button className="vl-modal-pill-btn" type="button" disabled={locked} onClick={() => void act("undo")}>撤销这次手改并存为新版</button>
          <small>只改这份待审正文。不会发送、写入文件或恢复旧签发。</small>
        </div>
      </> : changed ? <>
        <b>手改稿与上方稿件对比</b>
        <DraftDiff before={viewed.preview.body} after={p.body}/>
      </> : viewed.preview.before !== undefined ? <>
        <b>本次手改前后</b>
        <DraftDiff before={viewed.preview.before} after={viewed.preview.body}/>
      </> : <div className="lc-draft">{viewed.preview.body}</div>}
    </div>}
    {(pending || notice) && <small role="status">{pending ? "处理中…" : notice}</small>}
    {error && <div className="lc-alert" role="alert">{error}</div>}
  </>;
}

export function CoreReprepare(props: Props) {
  const { doc, proposal: p } = props;
  if (doc.status === "restricted" || !["draft", "plan", "document", "patch"].includes(p.kind) ||
      p.state === "preview" && !p.previousRevision || p.state === "changed" && !p.edited && p.kind !== "patch") return null;
  if (!sameProposal(doc, p)) return null;
  const current = doc.proposals.find(item => item.id === p.id)!;
  // Lose all expanded text and ignore late history reads when the host replaces a version or a target.
  return <Review key={JSON.stringify([doc.id, doc.revision, doc.status, p.id, p.kind, p.state, p.edited,
    p.request, p.target, p.targetRef, p.refs, current.previousRevision])}
    {...props} proposal={current}/>;
}
