import React from "react";
import { ArrowUpRight, BookOpen, CircleCheck, FileText, Focus, Layers } from "lucide-react";
import type { CoreDocument, EvidenceView, LibraryDocument, TrackedMatter } from "../../../shared/src/LoomCoreTypes.js";
import { analysisLabel, targetFor, type LoomCatalog, type OpenLoomItem, type Task } from "./LoomCatalog.js";
import type { projectLoomStars } from "./LoomStarProjection.js";
import { memoryExcerpt, pendingJudgment, priorityLabel } from "./CoreOverview.js";
import { LOOM_ROLE_LABEL } from "./LoomSidebarV2.js";

interface Props {
  catalog: LoomCatalog;
  open: OpenLoomItem;
  graph: ReturnType<typeof projectLoomStars>;
  focus(id: string | null): void;
  focused?: string | null;
  inspect(doc: CoreDocument, ref: EvidenceView, trigger: HTMLElement): void;
}

// Use the projection itself, including the exact paragraph versions, for the list
// below a focused star. An output may use a small subset of its parent's evidence.
function selected(graph: Props["graph"]) {
  const ids = (kind: string) => new Set(graph.nodes.filter(n => n.kind === kind).map(n => n.entityId));
  const proofs = new Set(graph.nodes.filter(n => n.kind === "evidence").map(n => JSON.stringify([n.openId, n.anchor])));
  return { documents: ids("document"), tasks: ids("task"), matters: ids("matter"), proofs,
    parts: new Set(graph.nodes.filter(n => n.kind === "paragraph").map(n => n.id)),
    center: graph.nodes.find(n => n.id === graph.focusId) };
}

function story(catalog: LoomCatalog, doc: LibraryDocument, only?: ReturnType<typeof selected>) {
  const tasks = new Map<string, Task>();
  const matters = new Map<string, TrackedMatter>();
  const contexts = new Map<string, CoreDocument>();
  const sections = doc.paragraphs.flatMap(paragraph => {
    const target = targetFor(doc.id, paragraph);
    const entry = catalog.paragraphs.get(target);
    if (!entry || only && !only.parts.has(target)) return [];
    for (const { task } of entry.tasks.values()) {
      if (!only || only.tasks.has(task.item.actionId)) tasks.set(task.item.actionId, task);
    }
    for (const m of entry.matters) if (!only || only.matters.has(m.id)) matters.set(m.id, m);
    for (const c of entry.contexts) if (!only || only.center?.id === doc.id) contexts.set(c.id, c);
    return [{ entry, target }];
  });
  const sources = new Map<string, EvidenceView>();
  for (const e of doc.evidence) {
    if (only && !only.proofs.has(JSON.stringify([doc.id, e.id]))) continue;
    const key = JSON.stringify([e.source, e.origin || e.id, e.version]);
    if (!sources.has(key)) sources.set(key, e);
  }
  const analyses = [...contexts.values()].flatMap(context => {
    const label = analysisLabel(context);
    return label ? [{ context, label }] : [];
  });
  const urgency = { critical: 0, high: 1, normal: 2 };
  const priority = [...tasks.values()].reduce((n, task) => Math.min(n, urgency[task.primary.priority]),
    doc.status === "history" ? 5 : matters.size || analyses.length ? 3 : 4);
  return { doc, tasks, matters, contexts, analyses, sections, sources, priority };
}

/** A source can yield a document on its own. Only actual tracked matters
 * and grouped duties appear to its right. The map never creates either. */
export function LoomDocumentMap({ catalog, open, focus, focused, inspect, graph }: Props) {
  const only = React.useMemo(() => focused ? selected(graph) : undefined, [focused, graph]);
  const rows = React.useMemo(() => [...catalog.library.values()]
    .filter(doc => !only || only.documents.has(doc.id))
    .map(doc => story(catalog, doc, only))
    .sort((a, b) => a.priority - b.priority || Date.parse(b.doc.createdAt) - Date.parse(a.doc.createdAt)), [catalog, only]);
  if (!focused && !rows.length) return null;
  return <>
    <div className="lc-bar lc-map-head lc-records">
      <h2>{focused ? "关联文档" : "文档与进展"}</h2>
      {focused && <button type="button" onClick={() => focus(null)}>回到全景</button>}
    </div>
    {!rows.length && <p className="lc-secondary">暂时无法定位相关段落。</p>}
    {rows.map(({ doc, sources, sections, contexts, analyses, tasks, matters }) => {
      const masked = catalog.privateDocs.has(doc.id);
      const target = only && only.center?.id !== doc.id ? sections[0]?.target : undefined;
      const excerpt = only ? sections.map(s => s.entry.paragraph.text).join("\n\n") : doc.body;
      const note = only?.center?.kind === "observation" ? only.center : undefined;
      const links = only ? sections : sections.filter(({ entry }) => entry.tasks.size || entry.matters.length || entry.contexts.length);
      const originals = [...sources.values()];
      const source = (e: EvidenceView, i: number) => <button key={e.id} type="button"
        onClick={event => masked ? open(doc.id, e.id) : inspect(doc, e, event.currentTarget)}>
        <FileText size={15}/><span>{masked ? "原件 " + (i + 1) : e.title}</span>
      </button>;
      return <article className="lc-lane lc-doc-lane" key={doc.id}>
        <div className="lc-pivot">
          <div className="lc-row lc-secondary">
            <BookOpen size={15} aria-hidden/>
            <span>{masked ? "可能含敏感信息" : [LOOM_ROLE_LABEL[doc.role], doc.period].filter(Boolean).join(" · ")}</span>
            {doc.status === "pending" && <span className="lc-warn">待核实</span>}
            {doc.status === "history" && <span>历史</span>}
          </div>
          <button className="lc-link-title" type="button" onClick={() => open(doc.id)}>
            {masked ? doc.domain === "personal" ? "查看个人文档" : "查看敏感文档" : doc.title}
          </button>
          {!masked && <p>{memoryExcerpt(excerpt, 125)}</p>}
          {[...contexts.values()].map(c => {
            const pending = pendingJudgment(c);
            if (!pending || masked || catalog.privateContext(c)) return null;
            return <button key={c.id} className="lc-warn" type="button" onClick={() => open(c.id)}>{pending}</button>;
          })}
          <div className="lc-row lc-minor">
            {links.slice(0, 3).map(({ entry, target }) => <button type="button" key={target} onClick={() => open(doc.id, target)}>
              第 {entry.number} 段<ArrowUpRight size={12}/>
            </button>)}
            {links.length > 3 && <button type="button" onClick={() => open(doc.id)}>全部 {links.length} 段</button>}
            {!links.length && !only && <small>{doc.paragraphs.length} 段</small>}
            {!focused && catalog.library.size > 1 && <button type="button" onClick={() => focus(doc.id)}><Focus size={13}/>聚焦</button>}
          </div>
        </div>
        <div className="lc-track">
          <small>原件 · {originals.length}</small>
          {originals.slice(0, 3).map(source)}
          {originals.length > 3 && <details>
            <summary>另有 {originals.length - 3} 份原件</summary>
            {originals.slice(3).map((e, i) => source(e, i + 3))}
          </details>}
          {!originals.length && <small>暂无可查看的原件</small>}
        </div>
        <div className="lc-outcome">
          {note && <button type="button" onClick={() => open(doc.id, target)}><b>脉络推断</b>
            {note.masked ? "查看依据" : note.status}</button>}
          {[...tasks.values()].map(task => {
            const { item, context, primary } = task;
            const hidden = masked || catalog.privateTask(task);
            return <button type="button" key={item.actionId} onClick={() => open(context.id, primary.id)}>
            <b><CircleCheck size={14}/>{priorityLabel[primary.priority] && <span className="lc-urgent">{priorityLabel[primary.priority]} · </span>}待办</b>
            {hidden ? "查看待办" : item.title}
            {hidden &&
              <span className="lc-risk">可能含敏感信息</span>}
            {!!primary.due && !hidden && <small>{primary.due}</small>}
          </button>;
          })}
          {[...matters.values()].map(m => <button className="lc-map-matter" type="button" key={m.id} onClick={() => open(m.id)}>
            <b><Layers size={14}/>事项</b>{masked || catalog.privateMatter(m) ? "查看事项" : m.title}
          </button>)}
          {!tasks.size && !matters.size && analyses.map(({ context: c, label }) =>
            <button type="button" key={c.id} onClick={() => open(c.id)}>
              <b>{label}</b>{masked || catalog.privateContext(c) ? "查看判断" : c.title}
            </button>)}
          {!tasks.size && !matters.size && !note && !analyses.length && <span>仅供查阅</span>}
        </div>
      </article>;
    })}
  </>;
}
