import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  Focus,
  Lock,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  X,
  XCircle,
} from "lucide-react";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import type {
  LoomStarMapGroup,
  LoomStarMapNode,
  LoomStarMapProjection,
} from "../../../shared/src/Types.js";
import {
  DOC_ROLE_LABEL,
  GROUP_META,
  createInitialStarMapSimState,
  drawStarMapCanvas,
  getGroupColor,
  hitTestStarMapNode,
  isDarkMode,
  seedStarMapPositions,
  stepStarMapPhysics,
} from "./LoomStarMapRenderer.js";

export interface LoomStarMapCanvasProps {
  projectId: string;
  mode: "panorama" | "focus";
  focusedCoreId: string | null;
  refreshSignal: number;
  onModeChange: (mode: "panorama" | "focus", coreId?: string | null) => void;
  onOpenTodoAction: (actionId: string) => void;
  onOpenDoc: (docId: string, anchorId?: string | null) => void;
  onInferenceRejected?: () => void;
  onRunFastCycle?: () => void;
  onOpenSourcesConfig?: () => void;
  runningCycle?: boolean;
}

function StarMapConstellationMark() {
  return (
    <span className="lv2-empty-constellation" aria-hidden="true">
      <svg viewBox="0 0 64 64" width="52" height="52" fill="none">
        <circle cx="32" cy="32" r="24" stroke="currentColor" strokeOpacity="0.16" strokeWidth="1" strokeDasharray="3 4" />
        <circle cx="32" cy="32" r="14" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1" />
        <path d="M19 23L32 32L47 21M32 32L42 46M32 32L17 42" stroke="currentColor" strokeOpacity="0.34" strokeWidth="1.3" strokeLinecap="round" />
        <circle cx="32" cy="32" r="4.5" fill="var(--vl-accent-blue)" />
        <circle cx="19" cy="23" r="3" fill="currentColor" fillOpacity="0.55" />
        <circle cx="47" cy="21" r="3.2" fill="var(--vl-accent-blue)" fillOpacity="0.72" />
        <circle cx="42" cy="46" r="2.6" fill="currentColor" fillOpacity="0.45" />
        <circle cx="17" cy="42" r="2.4" fill="currentColor" fillOpacity="0.38" />
      </svg>
    </span>
  );
}

export function LoomStarMapCanvas({
  projectId,
  mode,
  focusedCoreId,
  refreshSignal,
  onModeChange,
  onOpenTodoAction,
  onOpenDoc,
  onInferenceRejected,
  onRunFastCycle,
  onOpenSourcesConfig,
  runningCycle,
}: LoomStarMapCanvasProps) {
  const [projection, setProjection] = useState<LoomStarMapProjection | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showComets, setShowComets] = useState(true);
  const [hiddenGroups, setHiddenGroups] = useState<Set<LoomStarMapGroup>>(() => new Set());
  const [legendOpen, setLegendOpen] = useState(false);
  const [zoomPct, setZoomPct] = useState(100);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [rejecting, setRejecting] = useState(false);
  const [rejectFeedback, setRejectFeedback] = useState<{ text: string; rootDoc?: { docId: string; anchorId: string } } | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const legendRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!legendOpen) return;
    const onMouseDown = (ev: MouseEvent) => {
      if (legendRef.current && !legendRef.current.contains(ev.target as Node)) {
        setLegendOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setLegendOpen(false);
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [legendOpen]);

  const simRef = useRef(createInitialStarMapSimState());
  const loadSeqRef = useRef(0);

  const loadProjection = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await window.veloom.loom2.projectStarMap(projectId, mode, focusedCoreId, showComets);
      if (loadSeqRef.current !== seq) return;
      setProjection(data);
    } catch (reason) {
      if (loadSeqRef.current !== seq) return;
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (loadSeqRef.current === seq) setLoading(false);
    }
  }, [projectId, mode, focusedCoreId, showComets]);

  useEffect(() => {
    void loadProjection();
  }, [loadProjection, refreshSignal]);

  const visibleGraph = useMemo(() => {
    if (!projection) return { nodes: [] as LoomStarMapNode[], edges: [] as LoomStarMapProjection["edges"] };
    const nodes = projection.nodes.filter((n) => !hiddenGroups.has(n.group));
    const visIds = new Set(nodes.map((n) => n.id));
    const edges = projection.edges.filter((e) => visIds.has(e.source) && visIds.has(e.target));
    return { nodes, edges };
  }, [projection, hiddenGroups]);

  const visibleGraphRef = useRef(visibleGraph);
  visibleGraphRef.current = visibleGraph;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const focusedCoreIdRef = useRef(focusedCoreId);
  focusedCoreIdRef.current = focusedCoreId;
  const selectedNodeIdRef = useRef(selectedNodeId);
  selectedNodeIdRef.current = selectedNodeId;
  const showCometsRef = useRef(showComets);
  showCometsRef.current = showComets;

  const selectedNode = useMemo(
    () => visibleGraph.nodes.find((n) => n.id === selectedNodeId) ?? null,
    [visibleGraph.nodes, selectedNodeId]
  );

  // Seed initial force positions when projection or mode changes
  const seedPositions = useCallback(
    (nodes: LoomStarMapNode[], currentMode: "panorama" | "focus") => {
      seedStarMapPositions(simRef.current, nodes, currentMode, showComets);
    },
    [showComets]
  );

  useEffect(() => {
    seedPositions(visibleGraph.nodes, mode);
    setZoomPct(Math.round(simRef.current.zoom * 100));
    if (selectedNodeId && !visibleGraph.nodes.some((n) => n.id === selectedNodeId)) {
      setSelectedNodeId(null);
    }
  }, [projection, mode, focusedCoreId, showComets, seedPositions]);

  // Physics + 60fps Canvas Render Loop
  useEffect(() => {
    let rafId = 0;

    const tick = () => {
      stepStarMapPhysics(simRef.current, visibleGraphRef.current, modeRef.current, focusedCoreIdRef.current);
      const canvas = canvasRef.current;
      if (canvas) {
        drawStarMapCanvas(canvas, simRef.current, visibleGraphRef.current, {
          mode: modeRef.current,
          selectedNodeId: selectedNodeIdRef.current,
          showComets: showCometsRef.current,
        });
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);

    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, []);

  // Pointer hit-testing helper
  const hitTest = useCallback((clientX: number, clientY: number): LoomStarMapNode | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    return hitTestStarMapNode(canvas, simRef.current, visibleGraphRef.current.nodes, clientX, clientY);
  }, []);

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const sim = simRef.current;
    const hit = hitTest(e.clientX, e.clientY);
    sim.dragMoved = false;
    if (hit) {
      sim.draggingId = hit.id;
      sim.alpha = Math.max(sim.alpha, 0.3);
    } else {
      sim.panning = true;
      sim.panStart = { x: e.clientX, y: e.clientY, ox: sim.panX, oy: sim.panY };
    }
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const sim = simRef.current;
    if (sim.draggingId) {
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const wx = (sx - sim.width / 2 - sim.panX) / sim.zoom;
      const wy = (sy - sim.height / 2 - sim.panY) / sim.zoom;
      const p = sim.positions.get(sim.draggingId);
      if (p) {
        p.x = wx;
        p.y = wy;
        p.vx = 0;
        p.vy = 0;
      }
      sim.dragMoved = true;
      sim.alpha = Math.max(sim.alpha, 0.25);
      return;
    }
    if (sim.panning) {
      const dx = e.clientX - sim.panStart.x;
      const dy = e.clientY - sim.panStart.y;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) sim.dragMoved = true;
      sim.panX = sim.panStart.ox + dx;
      sim.panY = sim.panStart.oy + dy;
      return;
    }
    const hit = hitTest(e.clientX, e.clientY);
    sim.hoveredId = hit ? hit.id : null;
    canvas.style.cursor = hit ? "pointer" : "grab";
  };

  const handleMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const sim = simRef.current;
    const wasDragging = sim.draggingId;
    sim.draggingId = null;
    sim.panning = false;
    if (!sim.dragMoved) {
      const hit = hitTest(e.clientX, e.clientY);
      if (hit) {
        const now = Date.now();
        if (sim.lastClickId === hit.id && now - sim.lastClickTime < 320 && hit.effectiveTier === "core") {
          onModeChange("focus", hit.entityId);
        } else {
          setSelectedNodeId(hit.id);
        }
        sim.lastClickId = hit.id;
        sim.lastClickTime = now;
      } else if (!wasDragging) {
        setSelectedNodeId(null);
      }
    }
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const sim = simRef.current;
      const factor = e.deltaY < 0 ? 1.09 : 0.92;
      sim.zoom = Math.max(0.38, Math.min(2.4, sim.zoom * factor));
      setZoomPct(Math.round(sim.zoom * 100));
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [projection]);

  useEffect(() => {
    setRejectOpen(false);
    setRejectReason("");
    setRejectFeedback(null);
  }, [selectedNodeId]);

  const handleRejectSelectedInference = async () => {
    if (!selectedNode || selectedNode.entityKind !== "inference" || !rejectReason.trim()) return;
    setRejecting(true);
    try {
      const res = await window.veloom.loom2.rejectInference(projectId, {
        inferenceId: selectedNode.entityId,
        reason: rejectReason.trim(),
      });
      setRejectOpen(false);
      setRejectReason("");
      setRejectFeedback({
        text: `已标记该推演有误，联动失效 ${res.affectedActionIds.length} 条关联待办。`,
        rootDoc: res.rootDocAnchorRefs[0],
      });
      await loadProjection();
      onInferenceRejected?.();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setRejecting(false);
    }
  };

  const toggleGroup = (g: LoomStarMapGroup) => {
    setHiddenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g);
      else next.add(g);
      return next;
    });
  };

  const zoomBy = (factor: number) => {
    const sim = simRef.current;
    sim.zoom = Math.max(0.38, Math.min(2.4, sim.zoom * factor));
    setZoomPct(Math.round(sim.zoom * 100));
  };

  const resetView = () => {
    const sim = simRef.current;
    sim.panX = 0;
    sim.panY = 0;
    sim.zoom = mode === "focus" ? (showComets ? 0.82 : 0.96) : 1.0;
    sim.alpha = 0.7;
    setZoomPct(Math.round(sim.zoom * 100));
  };

  const groupCounts = useMemo(() => {
    const counts = new Map<LoomStarMapGroup, number>();
    for (const n of projection?.nodes ?? []) {
      counts.set(n.group, (counts.get(n.group) ?? 0) + 1);
    }
    return counts;
  }, [projection]);

  const legendSections = useMemo(() => {
    const actionAndReasoning: LoomStarMapGroup[] = [
      "decision",
      "plan",
      "output",
      "inference",
      "conflict",
      "experience",
    ];
    const docAndEvidence: LoomStarMapGroup[] =
      mode === "panorama"
        ? [...(showComets ? (["comet"] as const) : [])]
        : ["doc", "evidence", ...(showComets ? (["comet"] as const) : [])];
    return [
      { key: "reasoning", title: "行动与结论", groups: actionAndReasoning },
      ...(docAndEvidence.length > 0
        ? [{ key: "sources", title: "文档与依据", groups: docAndEvidence }]
        : []),
    ];
  }, [mode, showComets]);

  const activeLegendGroups = useMemo(
    () => new Set(legendSections.flatMap((s) => s.groups)),
    [legendSections]
  );
  const hiddenActiveCount = useMemo(
    () => [...hiddenGroups].filter((g) => activeLegendGroups.has(g)).length,
    [hiddenGroups, activeLegendGroups]
  );

  const dark = isDarkMode();
  const hasNodes = Boolean(projection && projection.nodes.length > 0);

  return (
    <>
      <div className="lv2-starmap-stage">
      <div className={`lv2-starmap-canvas-wrap${hasNodes ? " has-nodes" : " is-empty"}`} ref={wrapRef}>
        {/* Top-left canvas viewport mode indicator (only inside populated canvas) */}
        {hasNodes && (
          <div className="lv2-starmap-hud-top">
            <div className="lv2-starmap-pill">
              {mode === "focus" ? (
                <>
                  <button
                    type="button"
                    className="lv2-btn sm subtle"
                    onClick={() => onModeChange("panorama", null)}
                  >
                    <ArrowLeft size={13} />
                    返回全景
                  </button>
                  <span className="lv2-starmap-divider" aria-hidden="true" />
                  <Focus size={13} />
                  <strong>事项来龙去脉</strong>
                </>
              ) : (
                <>
                  <LoomGraphIcon size={13} />
                  <strong>脉络全景</strong>
                  <span className="lv2-starmap-count">{visibleGraph.nodes.length} 节点</span>
                </>
              )}
            </div>
          </div>
        )}

        {/* Empty / Error / Canvas */}
        {error ? (
          <div className="lv2-empty-stage">
            <AlertTriangle size={24} />
            <h3>星图加载失败</h3>
            <p>{error}</p>
            <button type="button" className="lv2-btn" onClick={() => void loadProjection()}>
              重试
            </button>
          </div>
        ) : projection && projection.nodes.length === 0 ? (
          <div className="lv2-empty-stage">
            <StarMapConstellationMark />
            <h3>还没有脉络内容</h3>
            <p>
              在对话中开启「脉络」开关并结束会话，或在「信息来源」勾选工作区、邮箱与日历后点击扫描，系统会自动沉淀文档并在此绘制关联星图。
            </p>
            <div className="lv2-empty-actions">
              {onRunFastCycle && (
                <button
                  type="button"
                  className="vl-capsule-pill vl-capsule-primary"
                  disabled={runningCycle}
                  onClick={onRunFastCycle}
                >
                  <Sparkles size={14} />
                  <span>{runningCycle ? "正在扫描更新…" : "立即扫描生成"}</span>
                </button>
              )}
              {onOpenSourcesConfig && (
                <button
                  type="button"
                  className="vl-capsule-pill vl-capsule-neutral"
                  onClick={onOpenSourcesConfig}
                >
                  <SlidersHorizontal size={14} />
                  <span>配置信息来源</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          <canvas
            ref={canvasRef}
            className="lv2-starmap-canvas"
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            onMouseLeave={() => {
              simRef.current.hoveredId = null;
              simRef.current.draggingId = null;
              simRef.current.panning = false;
            }}
          />
        )}

        {/* Bottom Canvas Controls: Legend on left, View & Zoom dock on right */}
        {hasNodes && (
          <>
            <div className="lv2-starmap-legend-anchor" ref={legendRef}>
              {legendOpen && (
                <div className="lv2-starmap-legend-popover" role="dialog" aria-label="图例与筛选">
                  <div className="lv2-legend-popover-head">
                    <span>图例与筛选</span>
                    {hiddenActiveCount > 0 ? (
                      <button
                        type="button"
                        className="lv2-legend-reset"
                        onClick={() => setHiddenGroups(new Set())}
                      >
                        恢复全部
                      </button>
                    ) : (
                      <span className="lv2-legend-hint">点击切换显隐</span>
                    )}
                  </div>
                  <div className="lv2-legend-sections">
                    {legendSections.map((section) => (
                      <div key={section.key} className="lv2-legend-section">
                        <div className="lv2-legend-section-title">{section.title}</div>
                        <div className="lv2-legend-grid">
                          {section.groups.map((group) => {
                            const meta = GROUP_META[group];
                            const isHidden = hiddenGroups.has(group);
                            const count = groupCounts.get(group) ?? 0;
                            return (
                              <button
                                key={group}
                                type="button"
                                className={`lv2-legend-item${isHidden ? " is-hidden" : ""}${count === 0 ? " is-zero" : ""}`}
                                aria-pressed={!isHidden}
                                onClick={() => toggleGroup(group)}
                              >
                                <span
                                  className="lv2-legend-dot"
                                  style={{ background: getGroupColor(group, dark) }}
                                />
                                <span className="lv2-legend-label">{meta.name}</span>
                                {count > 0 && <span className="lv2-legend-count">{count}</span>}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              <button
                type="button"
                className={`lv2-starmap-pill lv2-starmap-legend-trigger${legendOpen ? " is-open" : ""}${hiddenActiveCount > 0 ? " has-filter" : ""}`}
                aria-expanded={legendOpen}
                aria-haspopup="dialog"
                onClick={() => setLegendOpen((v) => !v)}
              >
                <span className="lv2-legend-swatches" aria-hidden="true">
                  <i style={{ background: getGroupColor("decision", dark) }} />
                  <i style={{ background: getGroupColor("inference", dark) }} />
                  <i style={{ background: getGroupColor("output", dark) }} />
                </span>
                <span>图例</span>
                {hiddenActiveCount > 0 && (
                  <span className="lv2-legend-filter-badge">已隐 {hiddenActiveCount}</span>
                )}
                {legendOpen ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
              </button>
            </div>

            <div className="lv2-starmap-hud-top-right" aria-label="星图画布控制">
              <div className="lv2-starmap-pill">
                <button
                  type="button"
                  className="lv2-btn sm subtle"
                  onClick={() => setShowComets((v) => !v)}
                  title={
                    mode === "panorama"
                      ? "展示脉络库中的全部文档及其线索关系网"
                      : "未采纳段落同样来自已总结的脉络文档，只是在当前视角下未被采纳为依据来源"
                  }
                >
                  {showComets ? <Eye size={13} /> : <EyeOff size={13} />}
                  {mode === "panorama"
                    ? showComets ? "隐藏外围线索文档" : "显示外围线索文档"
                    : showComets ? "隐藏未采纳段落" : "显示未采纳段落"}
                </button>
                <span className="lv2-starmap-divider" aria-hidden="true" />
                <button type="button" className="vl-capsule-view-btn" title="缩小" aria-label="缩小星图" onClick={() => zoomBy(0.85)}>
                  <Minus size={13} />
                </button>
                <button
                  type="button"
                  className="lv2-starmap-zoom-pct"
                  title="重置视图与缩放"
                  aria-label="重置视图与缩放"
                  onClick={resetView}
                >
                  {zoomPct}%
                </button>
                <button type="button" className="vl-capsule-view-btn" title="放大" aria-label="放大星图" onClick={() => zoomBy(1.18)}>
                  <Plus size={13} />
                </button>
                <button type="button" className="vl-capsule-view-btn" title="适应画布" aria-label="重置视图" onClick={resetView}>
                  <RotateCcw size={13} />
                </button>
                <button
                  type="button"
                  className="vl-capsule-view-btn"
                  title="刷新星图"
                  aria-label="刷新星图"
                  onClick={() => void loadProjection()}
                >
                  <RefreshCw size={13} className={loading ? "spin" : undefined} />
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Right Inspector Drawer */}
      {selectedNode && (
        <aside className="lv2-inspector" aria-label="节点溯源详情">
          <header className="lv2-inspector-header">
            <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span className="lv2-badge">
                  <span
                    className="lv2-legend-dot"
                    style={{ background: getGroupColor(selectedNode.group, dark) }}
                  />
                  {GROUP_META[selectedNode.group]?.name ?? selectedNode.group}
                </span>
                {selectedNode.isHardRule && (
                  <span className="lv2-badge tone-warn">
                    <Lock size={11} />
                    亲定规则（不可改）
                  </span>
                )}
                {selectedNode.docRole && (
                  <span className="lv2-badge">{DOC_ROLE_LABEL[selectedNode.docRole]}</span>
                )}
                {selectedNode.staleNeedsRefresh && (
                  <span className="lv2-badge tone-warn">依据已变动</span>
                )}
              </div>
              <strong style={{ fontSize: 14, lineHeight: 1.4 }}>{selectedNode.label}</strong>
            </div>
            <button
              type="button"
              className="vl-icon-button"
              title="关闭详情"
              onClick={() => setSelectedNodeId(null)}
            >
              <X size={15} />
            </button>
          </header>

          <div className="lv2-inspector-body">
            {selectedNode.humanEditConflictNote && (
              <div className="lv2-callout warn">
                <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
                <div className="lv2-callout-body">
                  <strong>与你之前的文档改写存在冲突</strong>
                  <span>{selectedNode.humanEditConflictNote}</span>
                </div>
              </div>
            )}

            {selectedNode.summary && (
              <div className="lv2-thought-block">
                <span className="lv2-thought-label">核心摘要</span>
                <div className="lv2-thought-text">{selectedNode.summary}</div>
              </div>
            )}

            {/* Direct Star Rejection & Root Doc Jump */}
            {selectedNode.entityKind === "inference" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {rejectFeedback && (
                  <div className="lv2-callout info">
                    <div className="lv2-callout-body">
                      <span>{rejectFeedback.text}</span>
                      {rejectFeedback.rootDoc && (
                        <button
                          type="button"
                          className="lv2-btn sm primary"
                          onClick={() => onOpenDoc(rejectFeedback.rootDoc!.docId, rejectFeedback.rootDoc!.anchorId)}
                        >
                          <BookOpen size={12} />
                          打开根因脉络文档修订
                        </button>
                      )}
                    </div>
                  </div>
                )}
                {selectedNode.rejectedByHuman ? (
                  <span className="lv2-badge tone-danger">已由你标记为推演有误（禁止同证据重演）</span>
                ) : !rejectOpen ? (
                  <button
                    type="button"
                    className="lv2-btn sm danger"
                    onClick={() => setRejectOpen(true)}
                  >
                    <XCircle size={13} />
                    标记此推演有误
                  </button>
                ) : (
                  <div className="lv2-thought-block" style={{ gap: 8 }}>
                    <input
                      className="lv2-input"
                      placeholder="说明为何有误（将冻结同证据重演并使相关待办失效）"
                      value={rejectReason}
                      onChange={(e) => setRejectReason(e.target.value)}
                    />
                    <div className="lv2-action-group" style={{ justifyContent: "flex-end" }}>
                      <button type="button" className="lv2-btn sm" onClick={() => setRejectOpen(false)}>
                        取消
                      </button>
                      <button
                        type="button"
                        className="lv2-btn sm danger"
                        disabled={rejecting || !rejectReason.trim()}
                        onClick={() => void handleRejectSelectedInference()}
                      >
                        {rejecting ? "提交中…" : "确认推演有误"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Panorama document-level clue node details */}
            {selectedNode.entityKind === "doc" && (
              <>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {selectedNode.docRhythmLabel && (
                    <span className="lv2-badge tone-blue">周期：{selectedNode.docRhythmLabel}</span>
                  )}
                  {selectedNode.docCadence === "evergreen" && (
                    <span className="lv2-badge">常青滚动</span>
                  )}
                  {selectedNode.docSensitivity === "confidential" && (
                    <span className="lv2-badge tone-warn">
                      <Lock size={11} />
                      高敏 · 禁外发引用
                    </span>
                  )}
                </div>

                {(() => {
                  const connectedEdges = (projection?.edges ?? []).filter(
                    (e) =>
                      (e.source === selectedNode.id || e.target === selectedNode.id) &&
                      (e.source.startsWith("doc:") && e.target.startsWith("doc:"))
                  );
                  if (connectedEdges.length === 0) return null;
                  const nodeById = new Map((projection?.nodes ?? []).map((n) => [n.id, n]));
                  return (
                    <div className="lv2-thought-block">
                      <span className="lv2-thought-label">关联线索（{connectedEdges.length} 条）</span>
                      <div style={{ display: "flex", flexDirection: "column", gap: 5, marginTop: 4 }}>
                        {connectedEdges.slice(0, 8).map((edge, idx) => {
                          const outgoing = edge.source === selectedNode.id;
                          const other = nodeById.get(outgoing ? edge.target : edge.source);
                          if (!other?.docId) return null;
                          return (
                            <button
                              key={`${edge.source}-${edge.target}-${idx}`}
                              type="button"
                              className="lv2-btn sm subtle"
                              style={{ justifyContent: "flex-start", textAlign: "left" }}
                              onClick={() => setSelectedNodeId(other.id)}
                            >
                              <span style={{ color: "var(--vl-muted)" }}>
                                {outgoing ? `${edge.relation} →` : `← ${edge.relation}`}
                              </span>
                              <strong>{other.label}</strong>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}

                {selectedNode.adoptedByCoreIds && selectedNode.adoptedByCoreIds.length > 0 && (
                  <div className="lv2-callout info">
                    <div className="lv2-callout-body">
                      <strong>正支撑 {selectedNode.adoptedByCoreIds.length} 条活跃待办</strong>
                      <div className="lv2-chip-row" style={{ marginTop: 4 }}>
                        {selectedNode.adoptedByCoreIds.map((coreId) => (
                          <button
                            key={coreId}
                            type="button"
                            className="lv2-btn sm"
                            onClick={() => onModeChange("focus", coreId)}
                          >
                            <Focus size={12} />
                            查看该事项溯源
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {selectedNode.docId && (
                  <button
                    type="button"
                    className="lv2-btn primary"
                    onClick={() => onOpenDoc(selectedNode.docId!, null)}
                  >
                    <BookOpen size={14} />
                    打开此脉络文档
                  </button>
                )}
              </>
            )}

            {/* Planet / Comet unified doc paragraph details */}
            {selectedNode.entityKind === "doc_anchor" && (
              <>
                <div className="lv2-thought-block">
                  <span className="lv2-thought-label">所属脉络文档与段落</span>
                  <div className="lv2-thought-text">
                    <strong>{selectedNode.docTitle || selectedNode.docId}</strong>
                    {selectedNode.sectionHeading ? ` · ${selectedNode.sectionHeading}` : ""}
                  </div>
                  {selectedNode.paragraphQuote && (
                    <div className="lv2-option-quote" style={{ marginTop: 6 }}>
                      {selectedNode.paragraphQuote}
                    </div>
                  )}
                </div>

                {selectedNode.effectiveTier === "comet" ? (
                  <div className="lv2-callout info">
                    <div className="lv2-callout-body">
                      <strong>为何未被采纳？</strong>
                      <span>
                        该段落同样是本空间已总结的脉络文档内容，只是在当前视角 / 当前事项推演中未被采纳为依据来源。
                      </span>
                      {selectedNode.adoptedByCoreIds && selectedNode.adoptedByCoreIds.length > 0 && (
                        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 4 }}>
                          <span style={{ fontSize: 11.5, color: "var(--vl-muted)" }}>
                            但在其他活跃事项中被采纳为依据来源：
                          </span>
                          <div className="lv2-chip-row">
                            {selectedNode.adoptedByCoreIds.map((coreId) => (
                              <button
                                key={coreId}
                                type="button"
                                className="lv2-btn sm"
                                onClick={() => onModeChange("focus", coreId)}
                              >
                                <Focus size={12} />
                                跳转查看该事项星图
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="lv2-callout">
                    <div className="lv2-callout-body">
                      <span>该段落已被本次推演正式采纳为证据来源。</span>
                    </div>
                  </div>
                )}

                {selectedNode.docId && (
                  <button
                    type="button"
                    className="lv2-btn primary"
                    onClick={() => onOpenDoc(selectedNode.docId!, selectedNode.entityId)}
                  >
                    <BookOpen size={14} />
                    打开所属文档
                  </button>
                )}
              </>
            )}

            {/* Evidence satellite verbatim quote */}
            {selectedNode.entityKind === "evidence" && (
              <div className="lv2-thought-block">
                <span className="lv2-thought-label">原始事实切片（不可篡改）</span>
                {selectedNode.locator && (
                  <div style={{ fontSize: 11.5, color: "var(--vl-muted)", wordBreak: "break-all" }}>
                    来源：{selectedNode.locator}
                  </div>
                )}
                {selectedNode.quote && (
                  <div className="lv2-option-quote" style={{ marginTop: 6 }}>
                    {selectedNode.quote}
                  </div>
                )}
              </div>
            )}

            {/* Core action buttons */}
            {selectedNode.entityKind === "action" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <button
                  type="button"
                  className="lv2-btn primary"
                  onClick={() => onOpenTodoAction(selectedNode.entityId)}
                >
                  前往「待办」拍板或执行
                </button>
                {mode === "panorama" && (
                  <button
                    type="button"
                    className="lv2-btn"
                    onClick={() => onModeChange("focus", selectedNode.entityId)}
                  >
                    <Focus size={14} />
                    查看此事项来龙去脉
                  </button>
                )}
              </div>
            )}
          </div>
        </aside>
      )}
      </div>
      <footer className="vl-viewer-statusbar">
        <span className="vl-viewer-statusbar-left">
          <LoomGraphIcon size={12} />
          <span>
            脉络星图 · {visibleGraph.nodes.length} 节点 · {visibleGraph.edges.length} 关联 · {zoomPct}%
          </span>
        </span>
        <span className="vl-viewer-statusbar-right">{mode === "focus" ? "聚焦视图" : "全景视图"}</span>
      </footer>
    </>
  );
}
