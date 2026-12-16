import type React from "react";
import { History, ArrowUpRight, BookOpen, ChevronRight, FileText, Layers } from "lucide-react";
import type { CoreDocument, DocumentReference, TrackedMatter } from "../../../shared/src/LoomCoreTypes.js";
import { memoryExcerpt } from "./CoreOverview.js";
import { librarySensitive, libraryTitle } from "../../../shared/src/LibraryAccess.js";
import {
  type findDocuments,
  findMatters,
  isOutput,
  paragraphTarget,
  statusLabel,
  targetFor,
  type Adoption,
  type LoomCatalog,
  type OpenLoomItem,
  type Task,
} from "./LoomCatalog.js";
import { LoomReadingSheet } from "./LoomReadingSheet.js";
import { LOOM_ROLE_LABEL } from "./LoomSidebarV2.js";
import { shortTime } from "./LoomStarMapCanvas.js";
import { MarkdownBlocks } from "./MarkdownView.js";

const INSIGHT_LABELS = { risk: "风险", opportunity: "机会", problem: "问题", goal: "目标" } as const;

type Links = { catalog: LoomCatalog; open: OpenLoomItem };
const domainLabel = (domain: string) => (domain === "personal" ? "个人" : "工作");
const privacy = <span className="lc-urgent">可能含敏感信息</span>;

function EmptyList({ searching, children }: { searching: boolean; children: React.ReactNode }) {
  return (
    <p className="lc-secondary" role="status">
      {searching ? "没有匹配的内容，请换个关键词。" : children}
    </p>
  );
}

export function DocumentList({
  items,
  open,
  searching,
}: {
  items: ReturnType<typeof findDocuments>;
  open: OpenLoomItem;
  searching: boolean;
}) {
  if (!items.length)
    return <EmptyList searching={searching}>更新脉络后，可在这里查阅和修改已归纳的文档。</EmptyList>;
  return (
    <div className="lc-list lc-matters lc-library-list lc-index" aria-label="脉络文档">
      <div className="lc-list-labels">
        <span>文档与内容摘要</span>
        <span>类型</span>
        <span>归属</span>
        <span>最近更新</span>
      </div>
      {items.map(({ doc, masked, snippet, anchor }) => {
        return (
          <button key={doc.id} type="button" onClick={() => open(doc.id, anchor)}>
            <span className="lc-index-name">
              <BookOpen aria-hidden size={16} />
              <span>
                <b>{libraryTitle(doc)}</b>
                {doc.status !== "current" && <em>{doc.status === "history" ? "历史" : "待核实"}</em>}
                {doc.compactReview && <em>待精简</em>}
                <small>
                  {masked
                    ? privacy
                    : [doc.period, snippet || doc.paragraphs.length + " 段"].filter(Boolean).join(" · ")}
                </small>
              </span>
            </span>
            <small>{LOOM_ROLE_LABEL[doc.role]}</small>
            <small>{domainLabel(doc.domain)}</small>
            <small>
              <time dateTime={doc.createdAt}>{shortTime(doc.createdAt)}</time>
            </small>
            <ChevronRight size={15} />
          </button>
        );
      })}
    </div>
  );
}

function firstBodySection(body: string): string {
  const first = body.split("\n\n")[0]?.trim() ?? "";
  return first.replace(/^## 当前情况\n/, "").trim();
}

function progress(m: TrackedMatter, catalog: LoomCatalog) {
  const latest = m.timeline.at(-1);
  const entry = latest && catalog.lookup(latest.ref, m.domain);
  const summary = m.summary.trim();
  if (entry?.paragraph.human || !summary || summary === m.title) return entry?.paragraph.text || "";
  const current = catalog
    .linkedContexts(m)
    .filter(
      (c) =>
        c.status === "current" &&
        c.documentRefs?.length &&
        c.documentRefs.every((ref) => !!catalog.lookup(ref, c.domain))
    );
  const last = current.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  if (last && last.conclusion.trim() === summary && !last.pendingStage && !last.decisions.length) {
    const account = firstBodySection(last.body);
    if (account && account.length > summary.length) return account;
  }
  return summary;
}

export function MatterList({ catalog, open, search }: Links & { search: string }) {
  const items = findMatters(catalog, search);
  if (!items.length) return <EmptyList searching={!!search.trim()}>暂无持续跟进的事项。</EmptyList>;
  return (
    <div className="lc-list lc-matters lc-index lc-progress-list" aria-label="持续跟进的事项">
      <div className="lc-list-labels">
        <span>事项与进展</span>
        <span>最近更新</span>
      </div>
      {items.map((m) => {
        const masked = catalog.privateMatter(m);
        const brief = !masked && progress(m, catalog);
        return (
          <button key={m.id} type="button" onClick={() => open(m.id)}>
            <span className="lc-index-name">
              <Layers aria-hidden size={16} />
              <span>
                <b>{masked ? "敏感事项" : m.title}</b>
                {m.status !== "active" && <em>{statusLabel[m.status]}</em>}
                {masked ? <small>{privacy}</small> : brief && <small>{memoryExcerpt(brief, 140)}</small>}
              </span>
            </span>
            <small>
              <time dateTime={m.updatedAt}>{shortTime(m.updatedAt)}</time>
            </small>
            <ChevronRight size={15} />
          </button>
        );
      })}
    </div>
  );
}

export function CitationLink({ entry, open }: { entry: Adoption; open: OpenLoomItem }) {
  const { doc, paragraph, number } = entry;
  const masked = entry.masked || librarySensitive(doc);
  return (
    <button type="button" className="lc-citation" onClick={() => open(doc.id, targetFor(doc.id, paragraph))}>
      <FileText size={15} />
      <span>
        <b>
          {libraryTitle(doc)} · 第 {number} 段
        </b>
        <small>{masked ? privacy : memoryExcerpt(paragraph.text, 130)}</small>
      </span>
      <ArrowUpRight size={14} />
    </button>
  );
}

export function DocumentCitations({
  catalog,
  refs,
  domain,
  open,
  title = "采用的文档段落",
}: Links & {
  refs?: DocumentReference[];
  domain: CoreDocument["domain"];
  title?: string;
}) {
  if (!refs?.length) return null;
  const matched = catalog.citations(refs, domain);
  const missing = refs.some((ref) => !catalog.lookup(ref, domain));
  return (
    <section className="lc-cited" aria-label={title}>
      <h3>{title}</h3>
      {matched.map((entry) => (
        <CitationLink key={targetFor(entry.doc.id, entry.paragraph)} entry={entry} open={open} />
      ))}
      {missing && (
        <p role="status" className="lc-warn">
          部分段落已更新或暂时无法读取，请核对引用版本。
        </p>
      )}
    </section>
  );
}

export function taskOutputs(task: Task) {
  return task.proposals.filter((p) => isOutput(p) && p.state !== "changed");
}

export function TaskCitations({ catalog, task, open }: Links & { task: Task }) {
  const own = task.primary.documentRefs;
  const refs = own?.length ? own : taskOutputs(task).flatMap((p) => p.documentRefs ?? []);
  return (
    <DocumentCitations
      {...{ catalog, open, refs }}
      domain={task.context.domain}
      title={own?.length ? "这项待办采用的段落" : "关联稿件采用的段落"}
    />
  );
}

function historyRows(m: TrackedMatter, catalog: LoomCatalog) {
  const rows = new Map<string, { when: string; text: string; entry: Adoption }>();
  for (const { ref, when, text } of m.timeline) {
    const entry = catalog.lookup(ref, m.domain);
    if (!entry) continue;
    rows.set(paragraphTarget(ref), {
      when,
      text: entry.paragraph.human ? entry.paragraph.text : text,
      entry,
    });
  }
  for (const ref of m.documentRefs) {
    const key = paragraphTarget(ref);
    const entry = catalog.lookup(ref, m.domain);
    if (rows.has(key) || !entry) continue;
    const when =
      entry.doc.evidence
        .filter((e) => ref.refs.includes(e.id))
        .map((e) => e.when)
        .sort((a, b) => Date.parse(b) - Date.parse(a))[0] || "";
    rows.set(key, { when, text: entry.paragraph.text, entry });
  }
  return [...rows].sort(([, a], [, b]) => (Date.parse(b.when) || 0) - (Date.parse(a.when) || 0));
}

export function MatterHistory({ catalog, matter: m, open }: Links & { matter: TrackedMatter }) {
  if (!m.timeline.length && !m.documentRefs.length) return null;
  return (
    <LoomReadingSheet
      key={m.id + catalog.scopeRevision}
      title={m.title + " · 经过"}
      trigger={
        <button type="button" className="vl-capsule-pill vl-capsule-neutral">
          <History size={15} />
          查看经过
        </button>
      }
    >
      {(leave) => {
        const rows = historyRows(m, catalog);
        return (
          <ol className="lc-matter-history">
            {!rows.length && <li role="status">引用段落已变化或暂时无法读取。</li>}
            {rows.map(([target, { when, text, entry }]) => (
              <li key={target}>
                {Number.isFinite(Date.parse(when)) && <time dateTime={when}>{shortTime(when)}</time>}
                <div className="lc-memory">
                  <MarkdownBlocks content={text} passive />
                </div>
                <button
                  type="button"
                  className="lc-citation"
                  onClick={() => {
                    leave();
                    open(entry.doc.id, target);
                  }}
                >
                  <BookOpen size={13} />
                  {libraryTitle(entry.doc)} · 第 {entry.number} 段<ArrowUpRight size={13} />
                </button>
              </li>
            ))}
          </ol>
        );
      }}
    </LoomReadingSheet>
  );
}

export function MatterDetail({
  catalog,
  matter: m,
  open,
  compact,
}: Links & {
  matter: TrackedMatter;
  compact?: boolean;
}) {
  const current = catalog
    .linkedContexts(m)
    .filter((c) => c.status === "current" && c.documentRefs?.every((ref) => !!catalog.lookup(ref, c.domain)));
  const lastCurrent = [...current].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  const summary = progress(m, catalog);
  const conclusion = lastCurrent?.conclusion.trim() || "";
  const showConclusion = !!conclusion && conclusion !== summary && conclusion !== m.title;
  const facts = new Set([summary, conclusion, m.title, ""]);
  const unique = (value: string) => {
    if (!value.trim() || facts.has(value)) return false;
    facts.add(value);
    return true;
  };
  const insights = current
    .flatMap((c) => (c.pendingStage ? [] : (c.insights ?? [])))
    .filter((item) => unique(item.note));
  const concerns = current
    .flatMap((c) => [...c.links.filter((l) => l.relation === "conflict").map((l) => l.why), ...c.unknowns])
    .filter(unique);
  const decisions = current.flatMap((c) => c.decisions).filter(unique);
  const period = current.find((c) => c.period)?.period;
  const group = m.group && m.title.includes(m.group) ? "" : m.group || domainLabel(m.domain);
  return (
    <article className={"lc-detail lc-tracked" + (compact ? " is-compact" : "")}>
      <div className="lc-secondary">
        {[group, period, m.status !== "active" && statusLabel[m.status]].filter(Boolean).join(" · ")}
      </div>
      <h1>{m.title}</h1>
      {catalog.privateMatter(m) && (
        <p className="lc-alert">
          <b>可能含敏感信息，请核对外发范围</b> {m.risk}
        </p>
      )}
      {showConclusion && (
        <div className="lc-summary">
          <b>核心判断</b>
          <p>{conclusion}</p>
        </div>
      )}
      {summary && (
        <div className="lc-memory">
          <MarkdownBlocks content={summary} passive />
        </div>
      )}
      {insights.map((item, idx) => (
        <section className="lc-summary" key={item.kind + ":" + idx}>
          <b>{INSIGHT_LABELS[item.kind]}</b>
          <p>{item.note}</p>
        </section>
      ))}
      {decisions.map((text) => (
        <p key={text}>{text}</p>
      ))}
      {concerns.length > 0 && (
        <section className="lc-matter-concerns" aria-label="待核实">
          <h3>待核实</h3>
          <ul>
            {concerns.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        </section>
      )}
      {compact && <MatterHistory catalog={catalog} matter={m} open={open} />}
    </article>
  );
}
