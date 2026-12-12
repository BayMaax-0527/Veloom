import React, { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { AlertTriangle, ArrowRight, FileText, Inbox, Mail, X } from "lucide-react";
import type { CoreDocument, CoreLink, CoreProposal, EvidenceView, SourceCoverage } from "../../../shared/src/LoomCoreTypes.js";
import { changedPreview, currentSuggestions, panoramaOrder, pendingJudgment, priorityLabel } from "./CoreOverview.js";
import { formatIpcError } from "../app/ErrorMessages.js";

export const relationLabel: Record<CoreLink["relation"], string> = {
  support: "印证", detail: "补充", conflict: "口径不同", revision: "后续变化",
  correction: "原值纠正", dependency: "依赖", sequence: "不同节点",
};
export const kindLabel: Record<CoreProposal["kind"], string> = {
  decision: "需要拍板", draft: "回复草稿", patch: "修改预览", todo: "本人处理", plan: "建议方案",
};
export function shortTime(iso: string) {
  return iso ? new Date(iso).toLocaleString("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  }) : "尚未读取";
}
export function CoreEvidenceDialog({ doc, evidence, close }: {
  doc: CoreDocument;
  evidence: EvidenceView;
  close(): void;
}) {
  const [result, setResult] = useState<{ content: string; start: number; end: number }>();
  const [error, setError] = useState("");
  const mark = useRef<HTMLElement>(null);
  useEffect(() => {
    let active = true;
    setResult(undefined);
    setError("");
    void window.veloom.loom2.core.inspect(doc.id, evidence.id).then(value => {
      if (active) setResult(value);
    }, e => { if (active) setError(formatIpcError(e, "原件已变化")); });
    return () => { active = false; };
  }, [doc.id, doc.revision, evidence.id]);
  useEffect(() => { if (result) mark.current?.scrollIntoView({ block: "center" }); }, [result]);

  return <Dialog.Root open onOpenChange={open => !open && close()}>
    <Dialog.Portal>
      <Dialog.Overlay className="lc-shade"/>
      <Dialog.Content className="lc lc-modal" aria-describedby={undefined}>
        <div className="lc-bar">
          <Dialog.Title>{evidence.title}</Dialog.Title>
          <Dialog.Close asChild><button aria-label="关闭原件" className="lc-icon"><X size={16}/></button></Dialog.Close>
        </div>
        <div className="lc-secondary">{evidence.actor && evidence.actor + " · "}{shortTime(evidence.when)} · 已读版本 {evidence.version.slice(0, 8)}</div>
        <small>{evidence.positions.join(" · ")}</small>
        <div className="lc-scroll lc-source">
          {error ? <p role="alert">{error}</p> : !result ? "正在定位…" : <>
            {result.content.slice(0, result.start)}<mark ref={mark}>{result.content.slice(result.start, result.end)}</mark>
            {result.content.slice(result.end)}
          </>}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

interface Props {
  documents: CoreDocument[];
  sources: SourceCoverage[];
  open(id: string, ref?: string): void;
  focused?: string | null;
  focus(id: string | null): void;
}
export function LoomStarMapCanvas({ documents, sources, open, focused, focus }: Props) {
  const [inspection, setInspection] = useState<{ id: string; ref: string }>();
  const selected = documents.find(d => d.id === inspection?.id);
  const evidence = selected?.evidence.find(e => e.id === inspection?.ref);
  const current = useMemo(() => {
    const entries = documents.filter(d => d.status === "current");
    const weights = new Map(entries.map(d => [d.id, panoramaOrder(d)]));
    return entries.sort((a, b) => weights.get(a.id)! - weights.get(b.id)!);
  }, [documents]);
  const focusDoc = current.find(d => d.id === focused || d.proposals.some(p => p.id === focused));
  const rows = focusDoc ? [focusDoc] : current;
  const names = new Map(sources.map(s => [s.source, s]));
  const counts = useMemo(() => ({
    active: current.length,
    changes: current.filter(d => d.links.some(l => ["correction", "revision"].includes(l.relation))).length,
    decisions: current.flatMap(d => d.proposals).filter(p => p.kind === "decision" && p.state !== "changed").length,
  }), [current]);

  return <div className="lc-map" aria-label="脉络全景">
    <div className="lc-bar lc-map-head">
      <div><h2>{focusDoc ? "聚焦事项" : "近期进展"}</h2>
        <small>{counts.active} 个当前事项{counts.changes > 0 && " · " + counts.changes + " 个有更正或变动"} · {counts.decisions} 个需要拍板</small>
      </div>
      {focusDoc && <button onClick={() => focus(null)}>回到全景</button>}
    </div>
    {!rows.length && <div className="lc-summary">还没有可核实的当前事项。已读范围和未读原因可以在下方查看。</div>}
    {rows.map(d => {
      const suggestions = currentSuggestions(d);
      const pending = pendingJudgment(d);
      const groups = new Map<string, EvidenceView[]>();
      for (const item of d.evidence) {
        if (!groups.has(item.origin)) groups.set(item.origin, []);
        groups.get(item.origin)!.push(item);
      }
      return <article key={d.id} className="lc-lane">
        <div className="lc-track">
          {[...groups.values()].map(group => {
            const e = group[0];
            const src = names.get(e.source);
            const Icon = src?.category === "workspace" ? FileText : src?.category === "capture" ? Inbox : Mail;
            return <button key={e.origin} title={e.title + " · 查看原件"} onClick={() => setInspection({ id: d.id, ref: e.id })}>
              <Icon size={15}/><span>{src?.category === "sent" ? "已发送" : e.title}</span><small>{group.length}</small>
            </button>;
          })}
        </div>
        <div className="lc-pivot">
          <div className="lc-row lc-secondary">
            <span>{d.domain === "work" ? "工作" : "个人"} · {d.group || "未指定团队"}{d.period && " · " + d.period}</span>
            <time>{shortTime(d.createdAt)}</time>
          </div>
          <button className="lc-link-title" onClick={() => open(d.id)}>
            {d.title === [d.group, d.period, d.topic].filter(Boolean).join(" · ") ? d.topic : d.title}<ArrowRight size={15}/>
          </button>
          <p>{changedPreview(d) && "上次更新时的判断 · "}{d.conclusion || "判断待核实"}</p>
          <div className="lc-row lc-minor">
            <button onClick={() => open(d.id, d.evidence[0]?.id)}>{d.evidence.length} 条依据 · {d.links.length} 处关联</button>
            {current.length > 1 && !focusDoc && <button onClick={() => focus(d.id)}>聚焦</button>}
          </div>
        </div>
        <div className="lc-outcome">
          {suggestions.map(p => <button key={p.id} onClick={() => open(d.id, p.id)}>
            <b>{priorityLabel[p.priority] && <span className="lc-urgent">{priorityLabel[p.priority]} · </span>}{kindLabel[p.kind]}</b>
            {p.title}
            {p.due && <small>{p.due}</small>}
            {p.risk && <span className="lc-risk" title={p.risk}><AlertTriangle size={13}/>可能含敏感信息</span>}
          </button>)}
          {pending ? <span className="lc-warn">{pending}</span> :
            !suggestions.length && <span>暂无行动建议</span>}
          {d.risk && !suggestions.some(p => p.risk) &&
            <span className="lc-risk" title={d.risk}><AlertTriangle size={13}/>可能含敏感信息</span>}
        </div>
      </article>;
    })}
    {selected && evidence && <CoreEvidenceDialog key={evidence.id} doc={selected} evidence={evidence} close={() => setInspection(undefined)}/>}
  </div>;
}

export function EvidenceList({ doc, open }: { doc: CoreDocument; open(e: EvidenceView): void }) {
  const lookup = new Map(doc.evidence.map((f,i) => [f.id, { e: f, i: i + 1 }]));
  const tag = (id: string) => {
    const entry = lookup.get(id);
    return entry && <button onClick={() => open(entry.e)} title={entry.e.quote}>
      {entry.i} · {entry.e.attribute} {entry.e.value}
    </button>;
  };
  return <section className="lc-proof" id="lc-proof">
    <h3>判断依据 <small>{doc.evidence.length} 条</small></h3>
    {doc.links.map(l => <div key={[l.left,l.right,l.relation].join(".")} className="lc-link-row">
      <div className="lc-row">{tag(l.left)}<span>{relationLabel[l.relation]} →</span>{tag(l.right)}</div>
      <p>{l.why}</p>
    </div>)}
    <div className="lc-list">
      {doc.evidence.map((e,i) => <button key={e.id} id={"lc-" + e.id} onClick={() => open(e)}>
        <span className="lc-count">{i+1}</span>
        <span><b>{e.title}</b>　<small>{shortTime(e.when)} · {e.actor || e.locator}</small><br/>{e.quote}</span>
        <ArrowRight size={15}/>
      </button>)}
    </div>
  </section>;
}
