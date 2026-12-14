import type React from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  CircleCheck,
  FileText,
  FilePenLine,
  Layers,
  Lightbulb,
  List,
  ListTree,
  Network,
  Search,
  Pilcrow,
  Waypoints,
  ArrowLeft,
  ArrowUpRight,
  ChevronRight,
  Focus,
  Maximize2,
  Minimize2,
  Minus,
  Plus,
  Scan,
  X,
} from "lucide-react";
import type { CoreDocument, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import { analysisLabel, targetFor, type LoomCatalog, type OpenLoomItem } from "./LoomCatalog.js";
import { pendingJudgment } from "./CoreOverview.js";
import { LoomDocumentMap, starLabels as labels } from "./LoomDocumentMap.js";
import { projectLoomStars, type StarNode } from "./LoomStarProjection.js";
import { drawStarMapCanvas } from "./LoomStarMapRenderer.js";
import {
  type Camera,
  emptyCamera,
  nodePositions,
  primaryConnections,
  screenGraph,
  starLayout,
  zoomAt,
} from "./LoomStarLayout.js";

type Graph = ReturnType<typeof projectLoomStars>;
type Kind = StarNode["kind"];
const kinds = Object.keys(labels) as Kind[];
type Pointer = {
  x: number;
  y: number;
  camera: Camera;
  node?: string;
  origin?: { x: number; y: number };
  moved: boolean;
  id: number;
};

const icons = {
  document: BookOpen,
  paragraph: Pilcrow,
  evidence: FileText,
  matter: Layers,
  task: CircleCheck,
  draft: FilePenLine,
  plan: ListTree,
  observation: Lightbulb,
};
function SymbolIcon({ node, size = 15 }: { node: StarNode; size?: number }) {
  const Icon = icons[node.kind];
  return <Icon data-symbol={node.kind} aria-hidden size={size} strokeWidth={1.8} />;
}

interface Props {
  graph: Graph;
  catalog: LoomCatalog;
  open: OpenLoomItem;
  focus: (id: string | null) => void;
  focused?: string | null;
  inspect: (doc: CoreDocument, ref: EvidenceView, trigger: HTMLElement) => void;
}

// An independent analysis or a recheck notice may exist without any task.
// Expose it only on the owning document, never on another selection's preview.
function documentAnalyses(catalog: LoomCatalog, node: StarNode, focused?: string | null) {
  if (node.kind !== "document" || node.masked || (focused && node.id !== focused)) return [];
  const doc = catalog.library.get(node.id);
  if (!doc) return [];
  const related = new Set(
    doc.paragraphs.flatMap((p) => catalog.paragraphs.get(targetFor(doc.id, p))?.contexts ?? [])
  );
  return [...related].flatMap((c) => {
    if (catalog.privateContext(c) || !c.documentRefs?.every((r) => !!catalog.lookup(r, c.domain))) return [];
    const warning = pendingJudgment(c);
    const label =
      warning ||
      (!catalog.relatedTasks.has(c.id) &&
        (c.verifiedActions?.length ? "执行记录" : !catalog.relatedMatters.has(c.id) && analysisLabel(c)));
    return label ? [{ id: c.id, label, warning }] : [];
  });
}

export function LoomLibraryStars({ graph: canvasGraph, catalog, open, focus, inspect, focused }: Props) {
  const [list, setList] = useState(false);
  const [query, setQuery] = useState("");
  const [relations, setRelations] = useState(false);
  const graph = useMemo(
    () => (list ? projectLoomStars(catalog, focused, true) : canvasGraph),
    [canvasGraph, list, catalog, focused]
  );
  const frame = useRef<HTMLElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLCanvasElement>(null);
  const drag = useRef<Pointer | null>(null);
  const suppressClick = useRef(false);
  const openTimer = useRef<number | undefined>(undefined);
  const cancelPending = () => {
    window.clearTimeout(openTimer.current);
    openTimer.current = undefined;
  };
  const [size, setSize] = useState({ width: 760, height: 400 });
  const [selected, setSelected] = useState<string | null>(null);
  const [passage, setPassage] = useState<string>();
  const [hover, setHover] = useState<string | null>(null);
  const [large, expand] = useState(false);
  const [allLinks, showAllLinks] = useState(false);
  const [hidden, setHidden] = useState<Set<Kind>>(() => new Set());
  const [camera, setCamera] = useState(emptyCamera);
  const [points, setPoints] = useState(() => new Map<string, { x: number; y: number }>());
  const types = useMemo(
    () =>
      kinds.flatMap((kind) => {
        const entries = graph.nodes.filter((n) => n.kind === kind);
        return entries.length ? [{ kind, node: entries[0] }] : [];
      }),
    [graph]
  );
  const shown = useMemo(() => {
    const nodes = graph.nodes.filter((n) => !hidden.has(n.kind) || n.id === graph.focusId);
    const index = new Map(nodes.map((n) => [n.id, n]));
    const edges = graph.edges.filter((e) => index.has(e.source) && index.has(e.target));
    return { nodes, edges, index, focusId: graph.focusId, omitted: graph.omitted };
  }, [graph, hidden]);
  const center = shown.index.get(graph.focusId ?? "");
  const current = (selected && shown.index.get(selected)) || undefined;
  // Legend filters affect drawing only. Keep the exact passage selected from a
  // paragraph. If the authorized graph loses that citation, drop the selection.
  const active =
    current?.kind === "evidence" && passage
      ? graph.edges.some((e) => e.source === current.id && e.passages?.includes(passage))
        ? { ...current, anchor: passage }
        : undefined
      : current;
  useLayoutEffect(() => {
    if (selected && !active) {
      setSelected(null);
      setPassage(undefined);
    }
  }, [selected, active?.id]);
  const spot = hover && shown.index.has(hover) ? hover : (active?.id ?? null);
  const near = (id: string) =>
    shown.edges.flatMap((e) => {
      const node = shown.index.get(e.source === id ? e.target : e.target === id ? e.source : "");
      return node ? [{ node, relation: e.relation, passages: e.passages }] : [];
    });
  const linked = new Set(spot ? near(spot).map((x) => x.node.id) : []);
  const canvas = useMemo(() => (list ? { nodes: [], edges: [], focusId: null } : shown), [list, shown]);
  const layout = useMemo(
    () => starLayout(canvas, size.width, size.height),
    [canvas, size.width, size.height]
  );
  const paths = useMemo(() => primaryConnections(canvas, layout.positions), [canvas, layout]);
  const sim = screenGraph(layout, camera, hover, points);
  const positions = nodePositions(canvas.nodes, sim, spot);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const reset = () => {
    cancelPending();
    setCamera(emptyCamera);
    setPoints(new Map());
    setHover(null);
    drag.current = null;
  };
  const dismiss = () => {
    cancelPending();
    if (active) {
      const row = list
        ? frame.current?.querySelector<HTMLElement>(".lc-star-list [aria-pressed=true]")
        : buttons.current.get(active.id);
      row?.focus({ preventScroll: true });
    }
    setRelations(false);
    setSelected(null);
    setHover(null);
  };
  function citedPassage(n: StarNode) {
    if (n.kind !== "evidence") return;
    if (active?.id === n.id) return active.anchor;
    if (active?.kind === "paragraph")
      return shown.edges.find((e) => e.source === n.id && e.target === active.id)?.passages?.[0];
  }
  function choose(n: StarNode, anchor?: string) {
    cancelPending();
    setPassage(anchor ?? citedPassage(n) ?? (n.kind === "evidence" ? n.anchor : undefined));
    setSelected(n.id);
    setHover(null);
    setRelations(false);
  }
  // Keep the target stationary for the second click. Keyboard and inspector
  // navigation do not compete with a double-click and can activate immediately.
  function pick(n: StarNode, clicks: number) {
    cancelPending();
    if (!clicks || active) {
      choose(n);
      return;
    }
    if (clicks === 1) openTimer.current = window.setTimeout(() => choose(n), 320);
  }
  function go(n: StarNode, trigger: HTMLElement) {
    const doc = catalog.library.get(n.openId);
    if (n.kind === "evidence" && !n.masked && doc && !catalog.privateDocs.has(doc.id)) {
      const ref = doc.evidence.find((e) => e.id === n.anchor);
      if (ref) {
        inspect(doc, ref, trigger);
        return;
      }
    }
    open(n.openId, n.anchor);
  }
  useLayoutEffect(() => {
    reset();
    setSelected(null);
    setPassage(undefined);
    setHidden(new Set());
    setQuery("");
    setRelations(false);
    return cancelPending;
  }, [focused, catalog.scopeRevision]);
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const resize = () => {
      const width = el.clientWidth,
        height = el.clientHeight;
      if (width > 0 && height > 0)
        setSize((s) => (s.width === width && s.height === height ? s : { width, height }));
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [!!graph.nodes.length, list, large]);
  useLayoutEffect(() => {
    const canvas = surface.current;
    if (!canvas) return;
    const paint = () =>
      drawStarMapCanvas(canvas, sim, shown, {
        selectedNodeId: active?.id ?? null,
        mode: graph.focusId ? "focus" : "panorama",
        showComets: false,
        library: true,
        paths: allLinks ? undefined : paths,
      });
    paint();
    const observer = new MutationObserver(paint);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, [sim, shown, active?.id, graph.focusId, allLinks, paths]);
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const bounds = el.getBoundingClientRect();
      setCamera((c) =>
        zoomAt(
          c,
          c.zoom * Math.exp(-event.deltaY * 0.012),
          event.clientX - bounds.left - bounds.width / 2,
          event.clientY - bounds.top - bounds.height / 2
        )
      );
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [!!graph.nodes.length, list]);
  if (!graph.nodes.length && !focused)
    return (
      <section className="lc-stars" aria-label="脉络星图">
        <header className="lc-bar">
          <h2>脉络星图</h2>
        </header>
        <div className="lc-sky lc-sky-empty">
          <p role="status">更新脉络后，星图会显示已归纳的文档、段落和依据。</p>
        </div>
      </section>
    );
  function press(e: React.PointerEvent<HTMLDivElement>) {
    if (!e.isPrimary || e.button !== 0) return;
    suppressClick.current = false;
    const target = e.target as HTMLElement;
    const node = target.closest<HTMLElement>("[data-star]")?.dataset.star;
    drag.current = {
      x: e.clientX,
      y: e.clientY,
      camera,
      id: e.pointerId,
      moved: false,
      node,
      origin: node ? sim.positions.get(node) : undefined,
    };
  }
  function move(e: React.PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId || !e.buttons) return;
    const dx = e.clientX - d.x,
      dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    if (!d.moved) {
      cancelPending();
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    d.moved = true;
    if (d.node && d.origin) {
      const id = d.node;
      const point = { x: d.origin.x + dx / sim.zoom, y: d.origin.y + dy / sim.zoom };
      setPoints((prior) => new Map(prior).set(id, point));
    } else setCamera({ ...d.camera, x: d.camera.x + dx, y: d.camera.y + dy });
  }
  function key(e: React.KeyboardEvent<HTMLElement>) {
    if (e.key === "Escape") {
      e.stopPropagation();
      cancelPending();
      if (relations) setRelations(false);
      else if (active) dismiss();
      else if (list && query) setQuery("");
      else if (list) setList(false);
      else if (large) expand(false);
      else if (focused) focus(null);
      return;
    }
    if (!area.current?.contains(e.target as Node)) return;
    if (["+", "=", "-", "0"].includes(e.key)) {
      e.preventDefault();
      if (e.key === "0") reset();
      else setCamera((c) => zoomAt(c, c.zoom * (e.key === "-" ? 0.8 : 1.25)));
      return;
    }
    if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"].includes(e.key)) return;
    const current = positions.find((p) => p.node.id === (e.target as HTMLElement).dataset.star);
    if (!current) return;
    e.preventDefault();
    const horizontal = ["ArrowRight", "ArrowLeft"].includes(e.key);
    const sign = ["ArrowRight", "ArrowDown"].includes(e.key) ? 1 : -1;
    const target = positions
      .flatMap((p) => {
        const dx = p.x - current.x,
          dy = p.y - current.y;
        const ahead = sign * (horizontal ? dx : dy);
        return ahead > 0 ? [{ p, cost: ahead + 2 * Math.abs(horizontal ? dy : dx) }] : [];
      })
      .sort((a, b) => a.cost - b.cost)[0]?.p;
    if (target) buttons.current.get(target.node.id)?.focus({ preventScroll: true });
  }
  function toggle(kind: Kind) {
    const next = new Set(hidden);
    if (next.has(kind)) next.delete(kind);
    else next.add(kind);
    setHidden(next);
    reset();
    if (active?.kind === kind) setSelected(null);
  }
  const neighbors = active ? near(active.id) : [];
  const analyses = active ? documentAnalyses(catalog, active, focused) : [];
  const left = !list && (positions.find((p) => p.node.id === active?.id)?.x ?? 0) > size.width / 2;
  function toggleList() {
    if (list && active && !canvasGraph.nodes.some((n) => n.id === active.id)) focus(active.id);
    setRelations(false);
    setQuery("");
    setList(!list);
    setHover(null);
    cancelPending();
  }
  const multiplePassages =
    active?.kind === "evidence" && new Set(neighbors.flatMap((item) => item.passages ?? [])).size > 1;
  const zoom = (factor: number) => setCamera((c) => zoomAt(c, c.zoom * factor));
  return (
    <section
      ref={frame}
      className={"lc-stars" + (large ? " is-expanded" : "")}
      aria-label="脉络星图"
      onKeyDown={key}
    >
      <header className="lc-bar">
        <div className="lc-row lc-star-heading">
          {focused ? (
            <button type="button" className="lc-star-back" onClick={() => focus(null)}>
              <ArrowLeft size={14} />
              回到全景
            </button>
          ) : (
            <h2>脉络星图</h2>
          )}
          {center && (
            <h2 className="lc-star-focus" title={center.label} aria-live="polite">
              {center.label}
            </h2>
          )}
          {list && (
            <div className="vl-capsule-search">
              <Search className="vl-capsule-search-icon" size={14} />
              <input
                type="search"
                className="vl-matter-search"
                placeholder="搜索节点"
                aria-label="搜索节点"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setSelected(null);
                  setRelations(false);
                }}
              />
            </div>
          )}
        </div>
        <div className="lc-row lc-star-tools">
          {!list && (
            <>
              {paths.size < shown.edges.length && (
                <button
                  type="button"
                  className="lc-icon lc-star-paths"
                  aria-label="显示全部连线"
                  title={allLinks ? "只显示主要连线" : "显示全部连线"}
                  aria-pressed={allLinks}
                  onClick={() => showAllLinks(!allLinks)}
                >
                  <Waypoints aria-hidden size={16} />
                  <span>全部连线</span>
                </button>
              )}
              <button
                type="button"
                className="lc-icon"
                title="缩小"
                aria-label="缩小星图"
                onClick={() => zoom(0.8)}
                disabled={camera.zoom <= 0.45}
              >
                <Minus size={15} />
              </button>
              <button type="button" className="lc-star-scale" onClick={reset} title="复位星图">
                {Math.round(camera.zoom * 100)}%
              </button>
              <button
                type="button"
                className="lc-icon"
                title="放大"
                aria-label="放大星图"
                onClick={() => zoom(1.25)}
                disabled={camera.zoom >= 3.5}
              >
                <Plus size={15} />
              </button>
              <button
                type="button"
                className="lc-icon"
                title="适应画布"
                aria-label="复位星图"
                onClick={reset}
              >
                <Scan size={15} />
              </button>
              <button
                type="button"
                className="lc-icon"
                title={large ? "还原" : "展开星图"}
                aria-label={large ? "还原星图" : "展开星图"}
                onClick={() => {
                  expand(!large);
                  reset();
                  if (!large) frame.current?.scrollIntoView({ block: "start" });
                }}
              >
                {large ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
              </button>
            </>
          )}
          <button type="button" aria-label={list ? "以星图查看" : "以列表查看"} onClick={toggleList}>
            {list ? (
              <>
                <Network size={14} />
                星图
              </>
            ) : (
              <>
                <List size={14} />
                列表
              </>
            )}
          </button>
        </div>
      </header>
      <div className="lc-stars-stage">
        {list ? (
          <LoomDocumentMap
            catalog={catalog}
            graph={shown}
            open={open}
            focus={focus}
            focused={focused}
            inspect={inspect}
            active={active?.id}
            choose={choose}
            query={query}
          />
        ) : (
          <div
            ref={area}
            className="lc-sky"
            role="group"
            aria-label="文档及相关工作"
            onPointerDown={press}
            onPointerMove={move}
            onPointerCancel={() => {
              drag.current = null;
            }}
            onPointerUp={(e) => {
              suppressClick.current = !!drag.current?.moved;
              drag.current = null;
              if (e.currentTarget.hasPointerCapture(e.pointerId))
                e.currentTarget.releasePointerCapture(e.pointerId);
            }}
            onClick={(e) => {
              if (!suppressClick.current && e.target === surface.current) dismiss();
            }}
          >
            <canvas ref={surface} aria-hidden="true" />
            {!shown.nodes.length && (
              <p role="status">{focused ? "关联已变化，当前无法聚焦。" : "未选择任何节点类型。"}</p>
            )}
            {positions.map(({ node: n, x, y, radius, label, w, left, offset }) => (
              <button
                type="button"
                key={n.id}
                data-star={n.id}
                data-kind={n.kind}
                className="lc-star"
                ref={(el) => {
                  if (el) buttons.current.set(n.id, el);
                  else buttons.current.delete(n.id);
                }}
                style={{ left: x, top: y, "--size": radius * 2 + "px" } as React.CSSProperties}
                aria-pressed={active?.id === n.id}
                data-dim={!!spot && spot !== n.id && !linked.has(n.id)}
                data-main={n.effectiveTier === "core" || n.kind === "document"}
                data-core={n.effectiveTier === "core"}
                aria-label={labels[n.kind] + " · " + n.label}
                title={n.label}
                onMouseEnter={() => {
                  if (!drag.current?.moved) setHover(n.id);
                }}
                onMouseLeave={() => setHover(null)}
                onFocus={(event) => {
                  if (event.currentTarget.matches(":focus-visible")) setHover(n.id);
                }}
                onBlur={() => setHover(null)}
                onClick={(e) => {
                  if (!e.detail || !suppressClick.current) pick(n, e.detail);
                }}
                onDoubleClick={(e) => {
                  cancelPending();
                  if (!suppressClick.current)
                    go({ ...n, anchor: citedPassage(n) ?? n.anchor }, e.currentTarget);
                }}
              >
                <i aria-hidden="true">
                  {radius >= 10 && <SymbolIcon node={n} size={Math.round(radius * 1.05)} />}
                </i>
                {offset !== undefined && (
                  <span
                    style={{
                      width: w,
                      left: "calc(50% + " + left + "px)",
                      top: "calc(50% + " + offset + "px)",
                    }}
                  >
                    {label}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
        {active && (
          <aside
            key={active.id + relations}
            className="lc-star-inspector"
            data-left={left}
            aria-label="节点详情"
          >
            <div className="lc-bar">
              {relations ? (
                <button type="button" className="lc-star-back" onClick={() => setRelations(false)}>
                  <ArrowLeft size={14} />
                  返回
                </button>
              ) : (
                <small>
                  <SymbolIcon node={active} />
                  {labels[active.kind]}
                  {active.status && active.status !== labels[active.kind] ? " · " + active.status : ""}
                </small>
              )}
              <button type="button" className="lc-icon" aria-label="关闭节点详情" onClick={dismiss}>
                <X size={15} />
              </button>
            </div>
            <h3>{active.label}</h3>
            {!relations && (
              <>
                {active.masked ? (
                  <p className="lc-warn">可能含敏感信息，打开后查看。</p>
                ) : (
                  active.summary && active.summary !== active.label && <p>{active.summary}</p>
                )}
                <div className="lc-row lc-star-actions">
                  <button
                    type="button"
                    className="vl-modal-pill-btn is-primary"
                    onClick={(e) => go(active, e.currentTarget)}
                  >
                    {active.kind === "observation" ? "查看依据" : "查看" + labels[active.kind]}
                    <ArrowUpRight size={13} />
                  </button>
                  {active.focusId && active.id !== graph.focusId && (
                    <button
                      type="button"
                      onClick={() => {
                        setList(false);
                        focus(active.focusId!);
                      }}
                    >
                      <Focus size={14} />
                      聚焦
                    </button>
                  )}
                </div>
                {analyses.map(({ id, label, warning }) => (
                  <button
                    type="button"
                    key={id}
                    className={"lc-star-analysis" + (warning ? " lc-warn" : "")}
                    onClick={() => open(id)}
                  >
                    {label}
                    <ArrowUpRight size={13} />
                  </button>
                ))}
                {multiplePassages &&
                  neighbors.flatMap(
                    ({ node, passages }) =>
                      passages?.map((anchor, i) => (
                        <button
                          type="button"
                          className="lc-star-neighbor"
                          key={node.id + anchor}
                          onClick={(e) => go({ ...active, anchor }, e.currentTarget)}
                        >
                          <ArrowUpRight size={13} />
                          <span>
                            查看{node.masked ? "对应段落" : node.label.split(" · ")[0]}的原文
                            {passages.length > 1 ? " " + (i + 1) : ""}
                          </span>
                        </button>
                      )) ?? []
                  )}
                {neighbors.length > 0 && (
                  <button
                    type="button"
                    className="lc-star-neighbor lc-star-show-links"
                    onClick={() => setRelations(true)}
                  >
                    <Network size={15} />
                    <span>查看关联（{neighbors.length}）</span>
                    <ChevronRight size={14} />
                  </button>
                )}
              </>
            )}
            {relations &&
              neighbors.map(({ node, relation, passages }, i) => (
                <button
                  type="button"
                  key={node.id + i}
                  className="lc-star-neighbor"
                  onClick={() => choose(node, node.kind === "evidence" ? passages?.[0] : undefined)}
                >
                  <SymbolIcon node={node} />
                  <span>
                    <small>{relation || labels[node.kind]}</small>
                    {node.label}
                  </span>
                  <ChevronRight size={14} />
                </button>
              ))}
          </aside>
        )}
      </div>
      <footer className="lc-row" aria-label="星图图例与筛选">
        {types.map(({ kind, node }) => (
          <button
            type="button"
            aria-pressed={!hidden.has(kind)}
            key={kind}
            disabled={node.kind === center?.kind}
            onClick={() => toggle(kind)}
          >
            <SymbolIcon node={node} />
            {labels[kind]}
          </button>
        ))}
        {graph.omitted > 0 && (
          <small className="lc-star-hint">另有 {graph.omitted} 个节点可在列表中查看</small>
        )}
        {!!hidden.size && (
          <button
            type="button"
            onClick={() => {
              setHidden(new Set());
              reset();
            }}
          >
            显示全部
          </button>
        )}
      </footer>
    </section>
  );
}
