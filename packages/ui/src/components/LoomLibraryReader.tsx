import React, { useEffect, useRef } from "react";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import type { Nodes } from "mdast";
import { ArrowUpRight, Link2, FileSearch } from "lucide-react";
import type { LibraryDocument } from "../../../shared/src/LoomCoreTypes.js";
import { safeCaption } from "../../../shared/src/LibraryAccess.js";
import { sharedPassages } from "./LoomStarMapCanvas.js";
import { pendingJudgment } from "./CoreOverview.js";
import { analysisLabel, selectedParagraph, targetFor, type Adoption, type LoomCatalog, type OpenLoomItem } from "./LoomCatalog.js";
import { MatterLinks, TaskLinks } from "./LoomCatalogViews.js";
import { observationsByParagraph, ParagraphObservations } from "./LoomLibraryObservations.js";

// Memory comes from outside the renderer. Markdown has no live links, remote
// images, embedded HTML, actions, or paths relative to the user's workspace.
function renderNode(node: Nodes, key: number): React.ReactNode {
  const children = "children" in node ? node.children.map(renderNode) : undefined;
  switch (node.type) {
    case "root": return children;
    case "text": case "html": return node.value;
    case "paragraph": return <p key={key}>{children}</p>;
    case "heading": return node.depth < 3 ? <h2 key={key}>{children}</h2> : <h3 key={key}>{children}</h3>;
    case "strong": return <strong key={key}>{children}</strong>;
    case "emphasis": return <em key={key}>{children}</em>;
    case "delete": return <del key={key}>{children}</del>;
    case "break": return <br key={key}/>;
    case "inlineCode": return <code key={key}>{node.value}</code>;
    case "code": return <pre key={key}>{node.value}</pre>;
    case "blockquote": return <blockquote key={key}>{children}</blockquote>;
    case "list": return node.ordered ? <ol key={key} start={node.start ?? 1}>{children}</ol> : <ul key={key}>{children}</ul>;
    case "listItem": return <li key={key}>{typeof node.checked === "boolean" && (node.checked ? "[x] " : "[ ] ")}{children}</li>;
    case "link": return <span key={key}>{children}{node.children[0]?.type === "text" && node.children[0].value === node.url
      ? "" : " (" + node.url + ")"}</span>;
    case "image": return <span key={key}>[图片] {node.alt || node.url}</span>;
    case "thematicBreak": return <hr key={key}/>;
    case "table": return <div key={key} className="lc-memory-table"><table><tbody>{children}</tbody></table></div>;
    case "tableRow": return <tr key={key}>{children}</tr>;
    case "tableCell": return <td key={key}>{children}</td>;
    case "definition": return <span key={key}>[{node.label}] {node.url}</span>;
    case "imageReference": return <span key={key}>[图片] {node.alt || node.label}</span>;
    case "footnoteReference": return <sup key={key}>{node.label}</sup>;
    default: return <React.Fragment key={key}>{children}</React.Fragment>;
  }
}

export const MemoryParagraph = React.memo(function MemoryParagraph({ text }: { text: string }) {
  if (!/[#*_[\]<>\x60~|\n]/.test(text) && !/^(-\s|\d+[.)]\s|---)/.test(text)) return <p>{text}</p>;
  try {
    const ast = fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
    if (ast.children.length) return <>{renderNode(ast, 0)}</>;
  } catch { /* Preserve the literal, editable paragraph. */ }
  return <p>{text}</p>;
});

function ParagraphLinks({ entry, open, inspect, group }: {
  entry: Adoption; open: OpenLoomItem; inspect(id: string): void; group: string;
}) {
  const { doc, paragraph, number, matters, tasks, contexts } = entry;
  const originals = sharedPassages(doc.evidence.filter(e => paragraph.refs.includes(e.id))).map(p => p.first);
  const uses = [...tasks.values()];
  const drafts = uses.reduce((count, use) => count + use.proposals.length, 0);
  const other = contexts.flatMap(c => {
    if (uses.some(u => u.task.context.id === c.id) || matters.some(m => m.contextIds.includes(c.id))) return [];
    const label = pendingJudgment(c) || analysisLabel(c);
    return label ? [{ c, label }] : [];
  });
  const summary = [
    paragraph.human && "本人修改", originals.length && originals.length + " 条依据",
    matters.length && matters.length + " 个事项", uses.length && uses.length + " 项待办",
    drafts && drafts + " 份稿件", other.length && other.length + " 项判断",
  ].filter(Boolean);
  if (!originals.length && !uses.length && !matters.length && !other.length) return null;
  return <details className="lc-adoptions" name={group} onKeyDown={event => {
    if (event.key === "Escape" && event.currentTarget.open) {
      event.stopPropagation();
      event.currentTarget.open = false;
      event.currentTarget.querySelector("summary")?.focus();
    }
  }}>
    <summary aria-label={"查看第 " + number + " 段的来源与关联"} title="来源与关联">
      <Link2 size={15} aria-hidden/><span>第 {number} 段 · {summary.join(" · ")}</span>
    </summary>
    <MatterLinks matters={matters} open={open}/>
    {uses.map(({ task, proposals }) =>
      <TaskLinks key={task.item.actionId} task={task} open={open} outputs={proposals}/>)}
    {other.map(({ c, label }) => <button key={c.id} className="lc-adopter" onClick={() => open(c.id)}>
      <b>{label}</b>{safeCaption(c.title, "查看判断")}<ArrowUpRight size={13}/>
    </button>)}
    {!!originals.length && <div className="lc-row">
      {originals.map((e, i) => <button key={e.id} className="lc-adopter" type="button" onClick={() => inspect(e.id)}>
        <FileSearch size={13}/>原件 {i + 1} · {safeCaption(e.title, "敏感原件")}
      </button>)}
    </div>}
  </details>;
}

export function LoomLibraryReader({ doc, catalog, open, inspect, target }: {
  doc: LibraryDocument; catalog: LoomCatalog; open: OpenLoomItem; inspect(id: string): void; target?: string | null;
}) {
  const group = React.useId();
  const active = selectedParagraph(doc, target);
  const selected = useRef<HTMLElement>(null);
  const stale = useRef<HTMLParagraphElement>(null);
  const aligned = doc.paragraphs.map(p => p.text).join("\n\n") === doc.body;
  const notes = React.useMemo(() => observationsByParagraph(doc, catalog, active), [doc, catalog, active]);
  function follow(id: string, anchor?: string) {
    if (id !== doc.id || !active || anchor !== target) return open(id, anchor);
    selected.current?.focus({ preventScroll: true });
    selected.current?.scrollIntoView({ block: "start" });
  }
  useEffect(() => {
    if (!target) return;
    if (!active) {
      const scroll = stale.current?.closest(".lc-scroll");
      if (scroll) scroll.scrollTop = 0;
      return;
    }
    const frame = requestAnimationFrame(() => {
      const node = selected.current;
      if (!node) return;
      node.focus({ preventScroll: true });
      const area = node.getBoundingClientRect();
      const top = node.closest("article")?.querySelector(".lc-toolbar")?.getBoundingClientRect().bottom ?? 0;
      const bottom = node.closest(".lc-scroll")?.getBoundingClientRect().bottom ?? window.innerHeight;
      if (area.top < top || area.bottom > bottom) node.scrollIntoView({ block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [doc.id, target, active?.id]);
  if (!aligned) return <div className="lc-memory"><p role="status" className="lc-warn">
    段落位置待核实，暂时仅显示正文。</p><MemoryParagraph text={doc.body}/></div>;
  return <div className="lc-memory" aria-label="文档正文">
    {target && !active && !doc.evidence.some(e => e.id === target) && <p ref={stale} role="status" className="lc-alert">
      原引用的段落已更改或无法定位。下方是当前版本。
    </p>}
    {doc.paragraphs.map((p, i) => {
      const entry = catalog.paragraphs.get(targetFor(doc.id, p));
      const picked = active === p;
      return <section key={entry ? p.id : i} aria-label={"第 " + (i + 1) + " 段"}
        aria-current={picked || undefined} tabIndex={picked ? -1 : undefined} ref={picked ? selected : undefined}>
        <MemoryParagraph text={p.text}/>
        {notes.has(p) && <ParagraphObservations notes={notes.get(p)} doc={doc} catalog={catalog} open={follow}/>}
        {entry && <ParagraphLinks entry={entry} open={open} inspect={inspect} group={group}/>}
      </section>;
    })}
    {!doc.paragraphs.length && <p className="lc-secondary">文档正文为空，可点击“编辑”补充内容。</p>}
  </div>;
}
