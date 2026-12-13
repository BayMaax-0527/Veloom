import React from "react";
import { ArrowLeft, ArrowUpRight, BookOpen, ChevronRight, CircleCheck, FilePenLine, FileText, Layers, ListTree } from "lucide-react";
import type {
  CoreDocument, CoreProposal, DocumentReference, TrackedMatter,
} from "../../../shared/src/LoomCoreTypes.js";
import { isSensitiveMatter, judgmentText, memoryExcerpt, pendingJudgment } from "./CoreOverview.js";
import { librarySensitive, libraryTitle, safeCaption } from "../../../shared/src/LibraryAccess.js";
import {
  findDocuments, findMatters, isOutput, paragraphTarget, statusLabel, targetFor,
  type Adoption, type LoomCatalog, type OpenLoomItem, type Task,
} from "./LoomCatalog.js";
import { LOOM_ROLE_LABEL } from "./LoomSidebarV2.js";
import { shortTime } from "./LoomStarMapCanvas.js";

type Links = { catalog: LoomCatalog; open: OpenLoomItem };
const domainLabel = (domain: string) => domain === "personal" ? "个人" : "工作";
const outputLabel = { draft: "草稿", document: "文稿", patch: "修改预览", plan: "方案", decision: "决定", todo: "待办" };
const privacy = <span className="lc-urgent">可能含敏感信息</span>;

function EmptyList({ searching, children }: { searching: boolean; children: React.ReactNode }) {
  return <p className="lc-secondary" role="status">{searching ? "没有匹配的内容，请换个关键词。" : children}</p>;
}

export function DocumentList({ items, open, searching }: {
  items: ReturnType<typeof findDocuments>; open: OpenLoomItem; searching: boolean;
}) {
  if (!items.length) return <EmptyList searching={searching}>更新脉络后，可在这里查阅和修改已归纳的文档。</EmptyList>;
  return <div className="lc-list lc-matters lc-library-list lc-index" aria-label="脉络文档">
    <div className="lc-list-labels"><span>文档与内容摘要</span><span>类型</span><span>归属</span><span>最近更新</span></div>
    {items.map(({ doc, masked, snippet, anchor }) => {
      return <button key={doc.id} type="button" onClick={() => open(doc.id, anchor)}>
        <span className="lc-index-name"><BookOpen aria-hidden size={16}/>
          <span><b>{libraryTitle(doc)}</b>
            {doc.status !== "current" && <em>{doc.status === "history" ? "历史" : "待核实"}</em>}
            {doc.compactReview && <em>待精简</em>}
            <small>{masked ? privacy : [doc.period, snippet || doc.paragraphs.length + " 段"].filter(Boolean).join(" · ")}</small>
          </span>
        </span>
        <small>{LOOM_ROLE_LABEL[doc.role]}</small><small>{domainLabel(doc.domain)}</small>
        <small><time dateTime={doc.createdAt}>{shortTime(doc.createdAt)}</time></small><ChevronRight size={15}/>
      </button>;
    })}
  </div>;
}

export function MatterList({ catalog, open, search }: Links & { search: string }) {
  const items = findMatters(catalog, search);
  if (!items.length) return <EmptyList searching={!!search.trim()}>
    暂无持续跟进的事项。临时安排可在待办中查看，已归纳的资料保存在文档中。
  </EmptyList>;
  return <div className="lc-list lc-matters lc-index" aria-label="持续跟进的事项">
    <div className="lc-list-labels"><span>事项与进展</span><span>状态</span><span>待办</span><span>最近更新</span></div>
    {items.map(m => {
      const masked = catalog.privateMatter(m);
      const count = catalog.matterTasks(m).length;
      return <button key={m.id} type="button" onClick={() => open(m.id)}>
        <span className="lc-index-name"><Layers aria-hidden size={16}/><span>
          <b>{safeCaption(m.title, "敏感事项")}</b>
          <small>{masked ? privacy : [m.group, m.summary].filter(Boolean).join(" · ")}</small>
        </span></span>
        <small>{statusLabel[m.status]}</small><small>{count ? count + " 项" : "无"}</small>
        <small><time dateTime={m.updatedAt}>{shortTime(m.updatedAt)}</time></small><ChevronRight size={15}/>
      </button>;
    })}
  </div>;
}

export function CitationLink({ entry, open }: { entry: Adoption; open: OpenLoomItem }) {
  const { doc, paragraph, number } = entry;
  const masked = entry.masked || librarySensitive(doc);
  return <button type="button" className="lc-citation" onClick={() => open(doc.id, targetFor(doc.id, paragraph))}>
    <FileText size={15}/><span>
      <b>{libraryTitle(doc)} · 第 {number} 段</b>
      <small>{masked ? privacy : memoryExcerpt(paragraph.text, 130)}</small>
    </span><ArrowUpRight size={14}/>
  </button>;
}

export function DocumentCitations({ catalog, refs, domain, open, title = "采用的文档段落" }: Links & {
  refs?: DocumentReference[]; domain: CoreDocument["domain"]; title?: string;
}) {
  if (!refs?.length) return null;
  const matched = catalog.citations(refs, domain);
  const missing = refs.some(ref => !catalog.lookup(ref, domain));
  return <section className="lc-cited" aria-label={title}>
    <h3>{title}</h3>
    {matched.map(entry => <CitationLink key={targetFor(entry.doc.id, entry.paragraph)} entry={entry} open={open}/>)}
    {missing && <p role="status" className="lc-warn">部分段落已更新或暂时无法读取，请核对引用版本。</p>}
  </section>;
}

export function taskOutputs(task: Task) {
  return task.proposals.filter(p => isOutput(p) && p.state !== "changed");
}

/** Each card links only to its own inputs. A related manuscript may use a
 * different paragraph, even when both belong to the same obligation. */
export function ProposalCitations({ catalog, proposal, open, domain, selected }: Links & {
  proposal: CoreProposal; domain: CoreDocument["domain"]; selected: boolean;
}) {
  const refs = proposal.documentRefs;
  if (!refs?.length || proposal.state === "changed") return null;
  const title = isOutput(proposal) ? "这份稿件采用的段落" : "这项待办采用的段落";
  if (selected) return <DocumentCitations {...{ catalog, refs, open, domain, title }}/>;
  const entry = refs.length === 1 && catalog.lookup(refs[0], domain);
  if (entry) return <button type="button" className="lc-adopter lc-source-link" onClick={() => open(entry.doc.id, paragraphTarget(refs[0]))}>
    <FileText size={13}/>{libraryTitle(entry.doc)} · 第 {entry.number} 段<ArrowUpRight size={13}/>
  </button>;
  return <details className="lc-source-links"><summary>{title}</summary>
    <DocumentCitations {...{ catalog, refs, open, domain, title }}/>
  </details>;
}

export function TaskCitations({ catalog, task, open }: Links & { task: Task }) {
  const own = task.primary.documentRefs;
  const refs = own?.length ? own : taskOutputs(task).flatMap(p => p.documentRefs ?? []);
  return <DocumentCitations {...{ catalog, open, refs }} domain={task.context.domain}
    title={own?.length ? "这项待办采用的段落" : "关联稿件采用的段落"}/>;
}

function OutputButtons({ task, outputs, open, highlight }: {
  task: Task; outputs: CoreProposal[]; open: OpenLoomItem; highlight?: string | null;
}) {
  return outputs.map(p => <button key={p.id} type="button" aria-current={p.id === highlight ? "true" : undefined}
    onClick={() => open(task.context.id, p.id)}>
    {p.kind === "plan" ? <ListTree aria-hidden size={14}/> : <FilePenLine aria-hidden size={14}/>}<b>{outputLabel[p.kind]}</b>{safeCaption(p.title, "查看内容")}{p.state === "pending" && " · 待准备"}<ArrowUpRight size={13}/>
  </button>);
}

/** A deep link may open hundreds of lines below the header. Keep sibling
 * manuscripts within reach while reviewing the selected duty or draft. */
export function RelatedOutputs({ catalog, open, doc, proposal }: Links & { doc: CoreDocument; proposal: CoreProposal }) {
  const task = catalog.relatedTasks.get(doc.id)?.find(t => t.proposals.includes(proposal));
  if (!task) return null;
  const outputs = taskOutputs(task).filter(p => p.id !== proposal.id);
  if (!outputs.length) return null;
  return <div className="lc-row lc-outputs lc-siblings">
    <small>{task.primary.id === proposal.id ? "关联稿件" : "同一待办的其他稿件"}</small>
    <OutputButtons task={task} outputs={outputs} open={open}/>
    {outputs.some(p => p.risk) && privacy}
  </div>;
}

/** A proposal is a shortcut into its own saved review, never a second task. */
export function TaskLinks({ task, open, outputs = taskOutputs(task), highlight }: {
  task: Task; open: OpenLoomItem; outputs?: CoreProposal[]; highlight?: string | null;
}) {
  const { item, context, primary } = task;
  return <div className="lc-task-links">
    <div className="lc-row">
      <button type="button" className="lc-adopter" aria-current={primary.id === highlight ? "true" : undefined}
        onClick={() => open(context.id, primary.id)}>
        <CircleCheck aria-hidden size={14}/><b>待办</b>{safeCaption(item.title, "敏感待办")}<ChevronRight size={14}/>
      </button>
      {(isSensitiveMatter(context) || item.reasoningView.risks.length > 0) && privacy}
    </div>
    {!!outputs.length && <div className="lc-row lc-outputs" aria-label="关联稿件">
      <OutputButtons task={task} outputs={outputs} open={open} highlight={highlight}/>
    </div>}
  </div>;
}

export function MatterLinks({ matters, open }: { matters: TrackedMatter[]; open: OpenLoomItem }) {
  if (!matters.length) return null;
  return <div className="lc-row" aria-label="关联事项">
    {matters.map(m => <button key={m.id} type="button" className="lc-adopter" onClick={() => open(m.id)}>
      <Layers aria-hidden size={14}/><b>事项</b>{safeCaption(m.title, "敏感事项")}<ChevronRight size={14}/>
    </button>)}
  </div>;
}

export function ContextLinks({ catalog, doc, open, highlight, cards }: Links & {
  doc: CoreDocument; highlight?: string | null; cards?: boolean;
}) {
  const tasks = catalog.relatedTasks.get(doc.id) ?? [];
  const linked = catalog.relatedMatters.get(doc.id) ?? [];
  const atCard = cards && doc.proposals.some(p => p.id === highlight);
  return <div className="lc-context-links">
    <MatterLinks matters={linked} open={open}/>
    {tasks.map(task => <TaskLinks key={task.item.actionId} task={task} open={open} highlight={highlight}
      outputs={atCard && task.proposals.some(p => p.id === highlight && p.state !== "changed") ? [] : undefined}/>)}
    {!atCard && <DocumentCitations catalog={catalog} open={open} refs={doc.documentRefs} domain={doc.domain} title="判断采用的段落"/>}
  </div>;
}

export function MatterDetail({ catalog, matter: m, open, back, compact }: Links & {
  matter: TrackedMatter; back?: () => void; compact?: boolean;
}) {
  const contexts = catalog.linkedContexts(m);
  const current = contexts.filter(c => c.status === "current");
  const tasks = catalog.matterTasks(m);
  const decisions = [...new Set(current.flatMap(c => c.decisions).filter(Boolean))];
  const disputes = [...new Set(current.flatMap(c =>
    [...c.unknowns, ...c.links.filter(l => l.relation === "conflict").map(l => l.why)]).filter(Boolean))];
  return <article className={"lc-detail lc-tracked" + (compact ? " is-compact" : "")}>
    <div className="lc-bar lc-toolbar">
      {back && <button className="vl-modal-text-btn" aria-label="返回" onClick={back}><ArrowLeft size={15}/>返回</button>}
      <small>{statusLabel[m.status]} · {shortTime(m.updatedAt)}</small>
    </div>
    <div className="lc-secondary">{[domainLabel(m.domain), m.group, ...m.participants].filter(Boolean).join(" · ")}</div>
    <h1>{m.title}</h1>
    {catalog.privateMatter(m) && <p className="lc-alert"><b>可能含敏感信息，请核对外发范围</b> {m.risk}</p>}
    {m.summary && <div className="lc-summary"><b>当前进展</b><p>{m.summary}</p></div>}
    {!!decisions.length && <section><h3>已做的决定</h3>
      {decisions.map(text => <p key={text}>{text}</p>)}</section>}
    {!!disputes.length && <section><h3>分歧与待核实信息</h3>
      {disputes.map(text => <p key={text}>{text}</p>)}</section>}
    {!!tasks.length && <section><h3>相关待办</h3>
      {tasks.map(task => <TaskLinks key={task.item.actionId} task={task} open={open}/>)}</section>}
    {!!m.timeline.length && <section className="lc-timeline"><h3>进展记录</h3>
      {m.timeline.map(({ when, text, ref }, i) => {
        const entry = catalog.lookup(ref, m.domain);
        return <div key={i}>
          <time dateTime={when}>{shortTime(when)}</time>
          <div>{entry && text}
            {entry ? <button type="button" className="lc-adopter" onClick={() => open(ref.id, paragraphTarget(ref))}>
              {libraryTitle(entry.doc)} · 第 {entry.number} 段<ArrowUpRight size={13}/>
            </button> : <small>引用段落已变化或不可读</small>}
          </div>
        </div>;
      })}
    </section>}
    <DocumentCitations catalog={catalog} open={open} refs={m.documentRefs} domain={m.domain}/>
    {!!contexts.length && <section><h3>相关判断与原件</h3>
      <div className="lc-list lc-matters">{contexts.map(c =>
        <button key={c.id} type="button" onClick={() => open(c.id)}>
          <span><b>{safeCaption(c.title, "查看判断")}</b><small>{c.status === "history" ? "历史判断" :
            pendingJudgment(c) || (catalog.privateContext(c) ? "可能含敏感信息" : judgmentText(c))}</small></span>
          <ChevronRight size={14}/>
        </button>)}</div>
    </section>}
  </article>;
}
