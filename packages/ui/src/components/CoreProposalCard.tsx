import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, FilePenLine } from "lucide-react";
import type { CoreDocument, CoreProposal, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { flushAllAutoSaves, useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import { editablePreview, priorityLabel, requestFor, type RequestTicket } from "./CoreOverview.js";
import { kindLabel } from "./LoomStarMapCanvas.js";

export function CoreProposalCard({ doc, proposal: p, run, busy, open, editing, setEditor, withdrawn }: {
  doc: CoreDocument;
  proposal: CoreProposal;
  run(): Promise<void>;
  busy: boolean;
  open(e: EvidenceView): void;
  editing: boolean;
  withdrawn?: boolean;
  setEditor(proposal?: CoreProposal): void;
}) {
  const [working, setWorking] = useState(false);
  const [body, setBody] = useState(p.body);
  const [error, setError] = useState("");
  const [verified, setVerified] = useState<number>();
  const [notice, setNotice] = useState("");
  const failure = useRef<HTMLDivElement>(null);
  const version = useRef(doc.revision);
  const saved = useRef(p.body);
  const writing = useRef<string | undefined>(undefined);
  const ticket = useRef<RequestTicket | null>(null);
  const decisionTicket = useRef<RequestTicket | null>(null);
  const dirty = editing && (body !== saved.current || (writing.current !== undefined && body !== writing.current));
  const isPatch = p.kind === "patch";
  const obsolete = p.state === "changed" || doc.status !== "current";
  const allowEdit = !obsolete && editablePreview(p);
  const changed = dirty && doc.revision > version.current;
  const core = window.veloom.loom2.core;
  const refs = doc.evidence.filter(e => p.refs.includes(e.id));
  useEffect(() => {
    if (!dirty && doc.revision >= version.current) {
      saved.current = p.body;
      version.current = doc.revision;
      setBody(p.body);
    }
  }, [doc.revision, p.body, dirty]);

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
      } catch { if (seq === index) setNotice("无法核实当前文件版本，预览已隐藏"); }
    };
    void verify();
    window.addEventListener("focus", verify);
    return () => { seq++; window.removeEventListener("focus", verify); };
  }, [doc.id, doc.revision, p.id, isPatch, p.state, obsolete]);

  const { saving, flushNow, lastSavedAt } = useDebouncedAutoSave({
    scope: "loom", dirty, autoEnabled: allowEdit && !changed, changeKey: body,
    onSave: async () => {
      if (body === saved.current) return;
      if (!allowEdit) throw new Error("已停止使用这份预览，未保存的输入仍可复制");
      const input = requestFor(ticket, { id: doc.id, revision: version.current, proposal: p.id, body });
      writing.current = body;
      try {
        const v = await core.editPreview(input);
        version.current = v.revision;
        saved.current = body;
        ticket.current = null;
        setError("");
      } finally { writing.current = undefined; }
    },
    onError: e => setError(formatIpcError(e, "预览未保存，已保留输入")),
  });

  useEffect(() => {
    if (error) failure.current?.scrollIntoView({ block: "center" });
  }, [error]);
  useEffect(() => {
    if (withdrawn && !dirty && !saving) setEditor(undefined);
  }, [withdrawn, dirty, saving, setEditor]);
  async function choose(choice: number) {
    if (working || busy) return;
    setWorking(true);
    setError("");
    try {
      if (!(await flushAllAutoSaves("loom"))) return;
      await core.decide(requestFor(decisionTicket, { id: doc.id, revision: doc.revision, proposal: p.id, choice }));
      decisionTicket.current = null;
      await run();
    } catch (e) { setError(formatIpcError(e, "未能记录决定")); }
    finally { setWorking(false); }
  }
  async function toggleEditor() {
    if (editing) {
      if (await flushNow()) setEditor(undefined);
    } else if (await flushAllAutoSaves("loom")) {
      setEditor(p);
    }
  }
  function discardInput() {
    saved.current = p.body;
    version.current = doc.revision;
    ticket.current = null;
    setBody(p.body);
    setError("");
    setEditor(undefined);
  }
  const priority = priorityLabel[p.priority];
  if (withdrawn && !dirty && !saving) return null;

  return <section id={"lc-" + p.id} className="lc-proposal">
    <div className="lc-row">
      <b className="lc-kicker">{obsolete ? "旧稿 · 依据已变" : kindLabel[p.kind]}</b>
      {!obsolete && priority && <span className="lc-urgent">{priority}</span>}
      {!obsolete && p.due && <span>{p.due}</span>}
      <small>{p.edited ? "本人已修改" : "AI 建议"} · 仅供审阅</small>
    </div>
    <h3>{p.title}</h3>
    {p.risk && <div className="lc-alert"><AlertTriangle size={16}/><span><b>可能含敏感信息，请核对外发范围</b><br/>{p.risk}</span></div>}
    {!obsolete && <p>{p.why}</p>}
    {!!p.target && <p className="lc-secondary">{isPatch ? "原文件" : "原邮件"} · {p.target}</p>}
    {p.kind === "decision" && !obsolete && <div className="lc-choices">
      {p.options.map((option, index) => <div key={index}>
        <b>{option.text}</b><p>{option.impact}</p>
        <button disabled={working || busy} onClick={() => choose(index)}><Check size={14}/>按此口径准备预览</button>
      </div>)}
    </div>}
    {p.state === "pending" && ["patch","draft","plan"].includes(p.kind) && <p>预览尚未通过核对，请在下次更新时继续。</p>}
    {isPatch && <small>{obsolete ? "文件或依据已变，预览已隐藏" : notice}</small>}
    {!editing && !!body && (!isPatch || (!obsolete && verified === doc.revision)) &&
      <div className="lc-draft">{isPatch ? p.body.split("\n").map((s,i) =>
        <div key={i} className={s.startsWith("+") ? "lc-add" : "lc-del"}>{s}</div>) : body}</div>}
    {editing && <textarea aria-label="待审正文" rows={6} maxLength={30000} value={body}
      onChange={e => setBody(e.target.value)} onKeyDown={e => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void flushNow(); }
      }}/>}
    {editing && (changed || !allowEdit) && !saving && <div className="lc-versions">
      {allowEdit ? <>
        <b>库中已有新版本</b>
        <div className="lc-draft">{p.body}</div>
        <p>请核对上方依据和当前输入。只有保留输入才会覆盖上面的库中版本。</p>
        <button onClick={() => {
          version.current = doc.revision;
          ticket.current = null;
          void flushNow();
        }}>保留输入并保存</button>
      </> : <p>这项建议已失效，无法继续保存。你可以先复制仍需要的文字。</p>}
      <button onClick={discardInput}>放弃本次输入</button>
    </div>}
    {allowEdit && <div className="lc-row">
      <button disabled={working || (busy && !editing)} onClick={toggleEditor}>
        <FilePenLine size={14}/>{editing ? "保存并预览" : "编辑预览"}
      </button>
      <small aria-live="polite">{saving ? "保存中" : dirty ? "有未保存的更改" : lastSavedAt ? "已保存" : "不会发送或写入文件"}</small>
    </div>}
    {error && <div role="alert" ref={failure} className="lc-alert">{error}</div>}
    {!obsolete && !!refs.length && <details>
      <summary>这项判断的依据 · {refs.length}</summary>
      {refs.map(e => <button className="lc-ref-line" key={e.id} onClick={() => open(e)}>{e.title} · {e.quote}</button>)}
    </details>}
  </section>;
}
