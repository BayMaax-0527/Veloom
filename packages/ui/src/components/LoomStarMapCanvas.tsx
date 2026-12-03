import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Compass,
  Eye,
  EyeOff,
  Focus,
  Lock,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  X,
  XCircle,
} from "lucide-react";
import type {
  LoomDocRole,
  LoomStarMapEffectiveTier,
  LoomStarMapGroup,
  LoomStarMapNode,
  LoomStarMapProjection,
} from "../../../shared/src/types.js";

const DOC_ROLE_LABEL: Record<LoomDocRole, string> = {
  entity: "人物与组织",
  matter: "事项与项目",
  domain: "领域与知识",
  case: "案例与复盘",
  playbook: "方法与套路",
};

const GROUP_META: Record<
  LoomStarMapGroup,
  { name: string; light: string; dark: string; tierHint: LoomStarMapEffectiveTier }
> = {
  decision: { name: "决策建议", light: "#6d4aff", dark: "#9b82ff", tierHint: "core" },
  plan: { name: "执行方案", light: "#0d9488", dark: "#2dd4bf", tierHint: "core" },
  output: { name: "预制草稿", light: "#109469", dark: "#34d399", tierHint: "core" },
  inference: { name: "推断结论", light: "#3b6fe0", dark: "#6fa0ff", tierHint: "star" },
  conflict: { name: "冲突与风险", light: "#dc3b3b", dark: "#f87171", tierHint: "star" },
  experience: { name: "规则与经验", light: "#c97b18", dark: "#fbbf24", tierHint: "star" },
  doc: { name: "已采纳段落（行星）", light: "#64748b", dark: "#94a3b8", tierHint: "planet" },
  evidence: { name: "事实来源（卫星）", light: "#9ca3af", dark: "#6b7280", tierHint: "satellite" },
  comet: { name: "未采纳段落（彗星）", light: "#94a3b8", dark: "#64748b", tierHint: "comet" },
};

const TIER_RADIUS: Record<LoomStarMapEffectiveTier, number> = {
  core: 15,
  star: 9.5,
  planet: 6.5,
  satellite: 4.5,
  comet: 5.5,
};

interface NodePos {
  x: number;
  y: number;
  vx: number;
  vy: number;
}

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
  runningCycle?: boolean;
}

function isDarkMode(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute("data-theme") === "dark";
}

function getGroupColor(group: LoomStarMapGroup, dark: boolean): string {
  const meta = GROUP_META[group] ?? GROUP_META.inference;
  return dark ? meta.dark : meta.light;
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
  runningCycle,
}: LoomStarMapCanvasProps) {
  const [projection, setProjection] = useState<LoomStarMapProjection | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showComets, setShowComets] = useState(true);
  const [hiddenGroups, setHiddenGroups] = useState<Set<LoomStarMapGroup>>(() => new Set());
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [rejecting, setRejecting] = useState(false);
  const [rejectFeedback, setRejectFeedback] = useState<{ text: string; rootDoc?: { docId: string; anchorId: string } } | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const simRef = useRef({
    width: 800,
    height: 540,
    panX: 0,
    panY: 0,
    zoom: 1,
    alpha: 1,
    positions: new Map<string, NodePos>(),
    hoveredId: null as string | null,
    draggingId: null as string | null,
    panning: false,
    panStart: { x: 0, y: 0, ox: 0, oy: 0 },
    dragMoved: false,
    lastClickTime: 0,
    lastClickId: null as string | null,
  });

  const loadProjection = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await window.veloom.loom2.projectStarMap(projectId, mode, focusedCoreId, showComets);
      setProjection(data);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setLoading(false);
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
      const sim = simRef.current;
      const nextPos = new Map<string, NodePos>();

      if (currentMode === "panorama") {
        const cores = nodes.filter((n) => n.effectiveTier === "core");
        const stars = nodes.filter((n) => n.effectiveTier === "star");
        const others = nodes.filter((n) => n.effectiveTier !== "core" && n.effectiveTier !== "star");

        cores.forEach((n, i) => {
          const angle = (i / Math.max(1, cores.length)) * Math.PI * 2 - Math.PI / 2;
          const r = cores.length === 1 ? 0 : 150;
          nextPos.set(n.id, { x: Math.cos(angle) * r, y: Math.sin(angle) * r * 0.8, vx: 0, vy: 0 });
        });
        stars.forEach((n, i) => {
          const angle = (i / Math.max(1, stars.length)) * Math.PI * 2 + 0.35;
          const r = 78 + (i % 2) * 52;
          nextPos.set(n.id, { x: Math.cos(angle) * r, y: Math.sin(angle) * r * 0.85, vx: 0, vy: 0 });
        });
        others.forEach((n, i) => {
          const angle = (i / Math.max(1, others.length)) * Math.PI * 2 + 0.7;
          const r = 265;
          nextPos.set(n.id, { x: Math.cos(angle) * r, y: Math.sin(angle) * r * 0.68, vx: 0, vy: 0 });
        });
      } else {
        const byTier: Record<LoomStarMapEffectiveTier, LoomStarMapNode[]> = {
          core: [],
          star: [],
          planet: [],
          satellite: [],
          comet: [],
        };
        for (const n of nodes) byTier[n.effectiveTier].push(n);
        const ringR: Record<LoomStarMapEffectiveTier, number> = {
          core: 0,
          star: 105,
          planet: 185,
          satellite: 255,
          comet: 325,
        };
        const offsets: Record<LoomStarMapEffectiveTier, number> = {
          core: 0,
          star: 0,
          planet: 0.35,
          satellite: 0.18,
          comet: 0.55,
        };
        (["core", "star", "planet", "satellite", "comet"] as LoomStarMapEffectiveTier[]).forEach((tier) => {
          const arr = byTier[tier];
          arr.forEach((n, i) => {
            const angle = (i / Math.max(1, arr.length)) * Math.PI * 2 - Math.PI / 2 + offsets[tier];
            const r = ringR[tier];
            nextPos.set(n.id, { x: Math.cos(angle) * r, y: Math.sin(angle) * r, vx: 0, vy: 0 });
          });
        });
      }

      sim.positions = nextPos;
      sim.panX = 0;
      sim.panY = 0;
      sim.zoom = currentMode === "focus" ? (showComets ? 0.82 : 0.96) : 1.0;
      sim.alpha = 1.0;
    },
    [showComets]
  );

  useEffect(() => {
    seedPositions(visibleGraph.nodes, mode);
    if (selectedNodeId && !visibleGraph.nodes.some((n) => n.id === selectedNodeId)) {
      setSelectedNodeId(null);
    }
  }, [projection, mode, focusedCoreId, showComets, seedPositions]);

  // Physics + 60fps Canvas Render Loop
  useEffect(() => {
    let rafId = 0;

    const screenToWorld = (sx: number, sy: number) => {
      const sim = simRef.current;
      return {
        x: (sx - sim.width / 2 - sim.panX) / sim.zoom,
        y: (sy - sim.height / 2 - sim.panY) / sim.zoom,
      };
    };

    const worldToScreen = (wx: number, wy: number) => {
      const sim = simRef.current;
      return {
        x: wx * sim.zoom + sim.width / 2 + sim.panX,
        y: wy * sim.zoom + sim.height / 2 + sim.panY,
      };
    };

    const stepPhysics = () => {
      const sim = simRef.current;
      if (sim.alpha < 0.004 && !sim.draggingId) return;
      const { nodes, edges } = visibleGraphRef.current;
      if (nodes.length === 0) return;

      const pos = sim.positions;
      for (const n of nodes) {
        if (!pos.has(n.id)) {
          pos.set(n.id, { x: (Math.random() - 0.5) * 180, y: (Math.random() - 0.5) * 180, vx: 0, vy: 0 });
        }
      }

      const curMode = modeRef.current;
      const repStrength = curMode === "focus" ? 3800 : 6800;
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const a = pos.get(nodes[i].id)!;
          const b = pos.get(nodes[j].id)!;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const distSq = dx * dx + dy * dy + 24;
          const dist = Math.sqrt(distSq);
          const force = (repStrength / distSq) * sim.alpha;
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;
          a.vx -= fx;
          a.vy -= fy;
          b.vx += fx;
          b.vy += fy;
        }
      }

      const restLen = curMode === "focus" ? 96 : 142;
      for (const e of edges) {
        const a = pos.get(e.source);
        const b = pos.get(e.target);
        if (!a || !b) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const force = (dist - restLen) * 0.018 * sim.alpha;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }

      const targetFocusId = focusedCoreIdRef.current;
      for (const n of nodes) {
        const p = pos.get(n.id)!;
        const dist = Math.sqrt(p.x * p.x + p.y * p.y) || 1;
        if (curMode === "focus") {
          if (n.effectiveTier === "core" && (n.entityId === targetFocusId || n.id === targetFocusId)) {
            p.vx += (0 - p.x) * 0.18;
            p.vy += (0 - p.y) * 0.18;
          } else {
            const desiredR =
              n.effectiveTier === "star"
                ? 105
                : n.effectiveTier === "planet"
                ? 185
                : n.effectiveTier === "satellite"
                ? 255
                : 325;
            const pull = (desiredR - dist) * 0.025 * sim.alpha;
            p.vx += (p.x / dist) * pull;
            p.vy += (p.y / dist) * pull;
          }
        } else if (n.effectiveTier === "comet") {
          const desiredR = 255;
          const pull = (desiredR - dist) * 0.018 * sim.alpha;
          p.vx += (p.x / dist) * pull;
          p.vy += (p.y / dist) * pull;
        } else {
          p.vx += (0 - p.x) * 0.0045 * sim.alpha;
          p.vy += (0 - p.y) * 0.0045 * sim.alpha;
        }
      }

      for (const n of nodes) {
        if (n.id === sim.draggingId) continue;
        const p = pos.get(n.id)!;
        p.vx *= 0.8;
        p.vy *= 0.8;
        p.x += p.vx;
        p.y += p.vy;
      }
      sim.alpha *= 0.978;
    };

    const draw = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const sim = simRef.current;
      const rect = canvas.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) return;

      const dpr = window.devicePixelRatio || 1;
      const targetW = Math.round(rect.width * dpr);
      const targetH = Math.round(rect.height * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
        sim.width = rect.width;
        sim.height = rect.height;
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, sim.width, sim.height);

      const dark = isDarkMode();
      const fg = dark ? "#f3f4f6" : "#0f1115";
      const muted = dark ? "#a8b0bc" : "#5a6068";
      const edgeBase = dark ? "rgba(235, 240, 248, 0.24)" : "rgba(15, 17, 21, 0.16)";
      const edgeDim = dark ? "rgba(235, 240, 248, 0.05)" : "rgba(15, 17, 21, 0.04)";
      const edgeHi = dark ? "rgba(235, 240, 248, 0.65)" : "rgba(15, 17, 21, 0.48)";
      const ringStroke = dark ? "rgba(255, 255, 255, 0.08)" : "rgba(15, 17, 21, 0.06)";

      const { nodes, edges } = visibleGraphRef.current;

      // Focus mode subtle concentric reference rings
      if (modeRef.current === "focus" && nodes.length > 0) {
        const c = worldToScreen(0, 0);
        const rings = [
          { r: 105, text: "推断结论与经验（恒星）" },
          { r: 185, text: "本次采纳文档段落（行星）" },
          { r: 255, text: "底层事实来源（卫星）" },
          ...(showCometsRef.current ? [{ r: 325, text: "本次未采纳文档段落（彗星）" }] : []),
        ];
        ctx.save();
        ctx.setLineDash([3, 5]);
        ctx.strokeStyle = ringStroke;
        ctx.lineWidth = 1;
        ctx.font = '11px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        ctx.fillStyle = dark ? "rgba(156, 163, 175, 0.46)" : "rgba(97, 102, 107, 0.52)";
        ctx.textAlign = "center";
        for (const ring of rings) {
          const sr = ring.r * sim.zoom;
          ctx.beginPath();
          ctx.arc(c.x, c.y, sr, 0, Math.PI * 2);
          ctx.stroke();
          if (sim.zoom > 0.62) {
            ctx.fillText(ring.text, c.x, c.y - sr - 6);
          }
        }
        ctx.restore();
      }

      // 1-hop hover spotlight
      const focusHover = sim.hoveredId;
      const connected = new Set<string>();
      if (focusHover) {
        connected.add(focusHover);
        for (const e of edges) {
          if (e.source === focusHover) connected.add(e.target);
          if (e.target === focusHover) connected.add(e.source);
        }
      }

      // Curved edges
      for (const e of edges) {
        const pa = sim.positions.get(e.source);
        const pb = sim.positions.get(e.target);
        if (!pa || !pb) continue;
        const a = worldToScreen(pa.x, pa.y);
        const b = worldToScreen(pb.x, pb.y);
        const isHi = Boolean(focusHover && (e.source === focusHover || e.target === focusHover));
        const isDim = Boolean(focusHover && !isHi);

        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const cx = mx - dy * 0.08;
        const cy = my + dx * 0.08;

        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(cx, cy, b.x, b.y);
        ctx.strokeStyle = isHi ? edgeHi : isDim ? edgeDim : edgeBase;
        ctx.lineWidth = isHi ? 1.5 : 1;
        ctx.stroke();

        if (isHi && e.relation) {
          ctx.save();
          ctx.font = '11px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
          const tw = ctx.measureText(e.relation).width;
          ctx.fillStyle = dark ? "rgba(27, 27, 28, 0.92)" : "rgba(255, 255, 255, 0.92)";
          ctx.beginPath();
          ctx.roundRect(cx - tw / 2 - 5, cy - 9, tw + 10, 18, 6);
          ctx.fill();
          ctx.fillStyle = fg;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(e.relation, cx, cy);
          ctx.restore();
        }
      }

      // Nodes (track placed label boxes to eliminate overlapping text!)
      const selectedId = selectedNodeIdRef.current;
      const placedLabels: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
      const clipCanvasText = (raw: string, maxChars: number): string => {
        const clean = raw.trim();
        return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
      };
      for (const n of nodes) {
        const p = sim.positions.get(n.id);
        if (!p) continue;
        const s = worldToScreen(p.x, p.y);
        const r = (TIER_RADIUS[n.effectiveTier] ?? 7) * Math.max(0.76, Math.min(1.25, sim.zoom));
        const color = getGroupColor(n.group, dark);
        const isHovered = sim.hoveredId === n.id;
        const isSelected = selectedId === n.id;
        const isDim = Boolean(focusHover && !connected.has(n.id));

        ctx.save();
        ctx.globalAlpha = isDim ? 0.16 : n.effectiveTier === "comet" ? 0.68 : 1;

        // Soft ambient halo for Core / hovered / selected
        if (n.effectiveTier === "core" || isHovered || isSelected) {
          ctx.beginPath();
          ctx.arc(s.x, s.y, r + (n.effectiveTier === "core" ? 8 : 5), 0, Math.PI * 2);
          ctx.fillStyle = color;
          ctx.globalAlpha = isDim ? 0.04 : isSelected ? 0.22 : 0.13;
          ctx.fill();
          ctx.globalAlpha = isDim ? 0.16 : n.effectiveTier === "comet" ? 0.72 : 1;
        }

        // Comet outer dashed ring
        if (n.effectiveTier === "comet") {
          ctx.beginPath();
          ctx.setLineDash([2.5, 2.5]);
          ctx.arc(s.x, s.y, r + 3.5, 0, Math.PI * 2);
          ctx.strokeStyle = color;
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.setLineDash([]);
        }

        // Human-edit conflict amber ring (soft protection transparency)
        if (n.humanEditConflictNote) {
          ctx.beginPath();
          ctx.arc(s.x, s.y, r + 3.5, 0, Math.PI * 2);
          ctx.strokeStyle = "#f59e0b";
          ctx.lineWidth = 1.6;
          ctx.stroke();
        }

        // Node fill
        ctx.beginPath();
        ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();

        if (isSelected || isHovered) {
          ctx.lineWidth = 2;
          ctx.strokeStyle = dark ? "#ffffff" : "#0f1115";
          ctx.stroke();
        }

        // Label (concise truncation at rest + collision avoidance so labels never overlap)
        const showLabel =
          n.effectiveTier === "core" ||
          n.effectiveTier === "star" ||
          isHovered ||
          isSelected ||
          sim.zoom >= 0.92;
        if (showLabel) {
          const rawText = n.shortLabel || n.label;
          const restCometBase = (n.label || rawText).split(" · ")[0].replace(/[…\s]+$/, "");
          const text =
            isHovered || isSelected
              ? clipCanvasText(n.label || rawText, 26)
              : n.effectiveTier === "core"
              ? clipCanvasText(rawText, 13)
              : n.effectiveTier === "comet"
              ? clipCanvasText(restCometBase, 10)
              : clipCanvasText(rawText, 12);
          ctx.font =
            n.effectiveTier === "core"
              ? '600 12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
              : '500 11px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
          const tw = ctx.measureText(text).width;
          const lh = n.effectiveTier === "core" ? 16 : 15;
          let ly = s.y + r + 6;
          const lx1 = s.x - tw / 2 - 4;
          const lx2 = s.x + tw / 2 + 4;
          if (!isHovered && !isSelected) {
            for (let attempt = 0; attempt < 3; attempt++) {
              const hit = placedLabels.some(
                (b) => !(lx2 < b.x1 || lx1 > b.x2 || ly + lh < b.y1 || ly > b.y2)
              );
              if (!hit) break;
              ly += lh + 2;
            }
          }
          placedLabels.push({ x1: lx1, y1: ly, x2: lx2, y2: ly + lh });
          ctx.textAlign = "center";
          ctx.textBaseline = "top";
          ctx.fillStyle = isHovered || isSelected || n.effectiveTier === "core" ? fg : muted;
          ctx.fillText(text, s.x, ly);
        }

        ctx.restore();
      }

      ctx.restore();
    };

    const tick = () => {
      stepPhysics();
      draw();
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);

    // Prevent unused warning on screenToWorld (also exposed via canvas handlers below)
    void screenToWorld;

    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, []);

  // Pointer hit-testing helper
  const hitTest = useCallback((clientX: number, clientY: number): LoomStarMapNode | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const sim = simRef.current;
    const nodes = visibleGraphRef.current.nodes;

    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      const p = sim.positions.get(n.id);
      if (!p) continue;
      const nx = p.x * sim.zoom + sim.width / 2 + sim.panX;
      const ny = p.y * sim.zoom + sim.height / 2 + sim.panY;
      const hitR = (TIER_RADIUS[n.effectiveTier] ?? 7) * Math.max(0.85, sim.zoom) + 6;
      if ((sx - nx) ** 2 + (sy - ny) ** 2 <= hitR * hitR) return n;
    }
    return null;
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

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const sim = simRef.current;
    const factor = e.deltaY < 0 ? 1.09 : 0.92;
    sim.zoom = Math.max(0.38, Math.min(2.4, sim.zoom * factor));
  };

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
  };

  const resetView = () => {
    const sim = simRef.current;
    sim.panX = 0;
    sim.panY = 0;
    sim.zoom = mode === "focus" ? (showComets ? 0.82 : 0.96) : 1.0;
    sim.alpha = 0.7;
  };

  const legendGroups: LoomStarMapGroup[] =
    mode === "panorama"
      ? ["decision", "plan", "output", "inference", "conflict", "experience", ...(showComets ? (["comet"] as const) : [])]
      : [
          "decision",
          "plan",
          "output",
          "inference",
          "conflict",
          "experience",
          "doc",
          "evidence",
          ...(showComets ? (["comet"] as const) : []),
        ];

  const dark = isDarkMode();

  return (
    <div className="lv2-starmap-stage">
      <div className="lv2-starmap-canvas-wrap" ref={wrapRef}>
        {/* Top Floating HUD */}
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
                <span style={{ color: "var(--vl-muted)" }}>|</span>
                <Focus size={13} />
                <strong>事项来龙去脉</strong>
              </>
            ) : (
              <>
                <Compass size={13} />
                <strong>脉络全景</strong>
              </>
            )}
          </div>

          <div className="lv2-starmap-pill">
            <button
              type="button"
              className="lv2-btn sm subtle"
              onClick={() => setShowComets((v) => !v)}
              title="未采纳段落（彗星）同样来自已总结的脉络文档，只是在当前视角下未被采纳为来源点"
            >
              {showComets ? <Eye size={13} /> : <EyeOff size={13} />}
              {showComets ? "隐藏未采纳段落" : "显示未采纳段落"}
            </button>
            <button type="button" className="lv2-btn sm subtle" title="缩小" onClick={() => zoomBy(0.85)}>
              <Minus size={13} />
            </button>
            <button type="button" className="lv2-btn sm subtle" title="重置视图" onClick={resetView}>
              <RotateCcw size={13} />
            </button>
            <button type="button" className="lv2-btn sm subtle" title="放大" onClick={() => zoomBy(1.18)}>
              <Plus size={13} />
            </button>
            <button
              type="button"
              className="lv2-btn sm subtle"
              title="刷新星图"
              onClick={() => void loadProjection()}
            >
              <RefreshCw size={13} className={loading ? "spin" : undefined} />
            </button>
          </div>
        </div>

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
            <Sparkles size={26} />
            <h3>还没有脉络内容</h3>
            <p>
              在对话中开启「脉络引用」并结束会话，或点击下方按钮扫描当前空间的资料，系统会自动提炼文档并在此展示待办与依据之间的脉络关系。
            </p>
            {onRunFastCycle && (
              <button
                type="button"
                className="lv2-btn primary"
                disabled={runningCycle}
                onClick={onRunFastCycle}
              >
                <Sparkles size={14} />
                {runningCycle ? "正在扫描更新…" : "立即扫描生成"}
              </button>
            )}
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
            onWheel={handleWheel}
          />
        )}

        {/* Bottom Legend */}
        {projection && projection.nodes.length > 0 && (
          <div className="lv2-starmap-legend" aria-label="星图图例筛选">
            {legendGroups.map((group) => {
              const meta = GROUP_META[group];
              const isHidden = hiddenGroups.has(group);
              return (
                <button
                  key={group}
                  type="button"
                  className={`lv2-legend-chip${isHidden ? " is-hidden" : ""}`}
                  onClick={() => toggleGroup(group)}
                >
                  <span className="lv2-legend-dot" style={{ background: getGroupColor(group, dark) }} />
                  {meta.name}
                </button>
              );
            })}
          </div>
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
                      <strong>为何显示为彗星？</strong>
                      <span>
                        该段落同样是本空间已总结的脉络文档内容，只是在当前视角 / 当前事项推演中未被采纳为来源点。
                      </span>
                      {selectedNode.adoptedByCoreIds && selectedNode.adoptedByCoreIds.length > 0 && (
                        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 4 }}>
                          <span style={{ fontSize: 11.5, color: "var(--vl-muted)" }}>
                            但在其他活跃事项中被采纳为行星来源：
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
                      <span>该段落已被本次推演正式采纳为证据来源（行星）。</span>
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
  );
}
