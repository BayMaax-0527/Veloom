import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { CoreDocument, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import type { LoomCatalog, OpenLoomItem } from "./LoomCatalog.js";
import type { projectLoomStars, StarNode } from "./LoomStarProjection.js";

interface Props {
  catalog: LoomCatalog;
  open: OpenLoomItem;
  graph: ReturnType<typeof projectLoomStars>;
  focus(id: string | null): void;
  focused?: string | null;
  inspect(doc: CoreDocument, ref: EvidenceView, trigger: HTMLElement): void;
  query?: string;
  active?: string;
  choose?(node: StarNode): void;
}

export const starLabels = {
  document: "文档",
  paragraph: "段落",
  evidence: "原件",
  matter: "事项",
  task: "待办",
  draft: "草稿",
  plan: "方案",
  observation: "推断",
} satisfies Record<StarNode["kind"], string>;

const pageSize = 80;

/** Search only the authorized projection, never raw titles, private text or ids.
 * Page the rendered rows independently from the (bounded) canvas layout. */
export function LoomDocumentMap({ graph, active, choose, open, query = "" }: Props) {
  const term = query.trim().toLowerCase();
  const matches = useMemo(
    () =>
      term
        ? graph.nodes.filter((n) =>
            [starLabels[n.kind], n.label, n.summary, n.status].some((s) => s?.toLowerCase().includes(term))
          )
        : graph.nodes,
    [graph.nodes, term]
  );
  const [limit, setLimit] = useState(pageSize);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    setLimit(pageSize);
    if (list.current) list.current.scrollTop = 0;
  }, [term, graph.focusId]);
  const activeIndex = active ? matches.findIndex((n) => n.id === active) : -1;
  const visibleCount = Math.max(limit, activeIndex + 1);
  useLayoutEffect(() => {
    if (activeIndex < 0) return;
    list.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);
  return (
    <div className="lc-star-list lc-list" ref={list} aria-label="星图节点">
      {matches.slice(0, visibleCount).map((n) => (
        <button
          type="button"
          key={n.id}
          data-kind={n.kind}
          aria-pressed={active === n.id}
          onClick={() => (choose ? choose(n) : open(n.openId, n.anchor))}
        >
          <small>{starLabels[n.kind]}</small>
          <span>{n.masked ? "查看" + starLabels[n.kind] : n.label}</span>
          {n.masked && <small>可能含敏感信息</small>}
          <ChevronRight size={14} />
        </button>
      ))}
      {!matches.length && <p role="status">{term ? "没有匹配的节点。" : "暂无可显示的节点。"}</p>}
      {visibleCount < matches.length && (
        <button type="button" onClick={() => setLimit(visibleCount + pageSize)}>
          显示更多
        </button>
      )}
    </div>
  );
}
